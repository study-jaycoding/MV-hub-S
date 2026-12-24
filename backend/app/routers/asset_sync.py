"""Authenticated project asset storage and account-local synchronization APIs."""
from __future__ import annotations

import json
import re
import hashlib
import uuid
from pathlib import Path
from typing import Literal
from typing import Annotated

from ..services import kt_result
from fastapi import APIRouter, Depends, HTTPException, Request, UploadFile, File, Form, Query
from fastapi.responses import FileResponse
from starlette.background import BackgroundTask
from pydantic import BaseModel, Field

from .. import active_account, config, db, rbac
from ..deps import account_author_uids, actor_id, require_project_role
from ..repo import asset_sync as ledger
from ..services import asset_backfill, asset_io, asset_sync as sync
from ..services import shared_connection
from ..services.async_tools import to_thread_non_abandon
from ..services.media_types import asset_content_type
from ..services.path_safety import safe_join
from ..services.request_guards import require_local_machine_request
from . import _proxy


router = APIRouter(prefix='/api/asset-sync',tags=['asset-sync'])


def local_guard(request: Request):
    require_local_machine_request(request,'로컬 Asset 보관 상태는 이 PC에서만 조회할 수 있습니다')


local_router = APIRouter(prefix='/api/local-asset-sync',tags=['local-asset-sync'],dependencies=[Depends(local_guard)])


class PrepareIn(BaseModel):
    project_id: str = Field(min_length=1,max_length=100)
    sha256: str = Field(pattern='^[a-f0-9]{64}$')
    bytes: int = Field(gt=0,le=asset_io.UPLOAD_MAX_BYTES)
    media_type: Literal['image','video','audio']
    original_name: str = Field(min_length=1,max_length=255)


class ResolveIn(BaseModel):
    project_id: str = Field(min_length=1,max_length=100)
    asset_content_ids: list[Annotated[str,Field(pattern='^sha256:[a-f0-9]{64}$')]] = Field(default_factory=list,max_length=500)
    previous_location_ids: dict[str,list[Annotated[str,Field(pattern='^[a-f0-9]{32}$')]]] = Field(default_factory=dict,max_length=500)


class VerifyIn(BaseModel):
    location_id: str = Field(pattern='^[a-f0-9]{32}$')
    asset_content_id: str = Field(pattern='^sha256:[a-f0-9]{64}$')
    project_id: str = Field(min_length=1, max_length=100)
    storage_id: str = Field(min_length=1, max_length=100)
    root_revision: str = Field(min_length=1, max_length=100)


class RegisterIn(BaseModel):
    file_path: str = Field(min_length=1,max_length=2048)
    target_project_id: str | None = Field(default=None,max_length=100)
    target_workspace_id: str | None = Field(default=None,max_length=100)
    expected_asset_content_id: str | None = Field(default=None,pattern='^sha256:[a-f0-9]{64}$')


class DestinationItem(BaseModel):
    model_config = {'extra': 'forbid'}
    sync_id: str = Field(pattern='^[a-f0-9]{32}$')
    revision: str = Field(pattern='^[a-f0-9]{64}$')


class DestinationControl(BaseModel):
    model_config = {'extra': 'forbid'}
    context: str = Field(pattern='^[a-f0-9]{64}$')
    items: list[DestinationItem] = Field(min_length=1, max_length=2000)


class DestinationRetarget(DestinationControl):
    project: str = Field(min_length=1, max_length=255)
    project_id: str | None = Field(default=None, max_length=100)
    dir: str = Field(default='', max_length=2048)


def _local_owner(request):
    return sync.local_owner(request,actor_id)


@local_router.get('/generations/{gen_id}/bundle')
def generation_bundle(gen_id: str, request: Request, allow_incomplete: bool = False):
    from ..services import asset_bundle
    from .library import get_generation
    with db.pinned_share_operation(capture_local_operation(request)):
        connection = (_proxy.base_url(), _proxy.token())
        with _proxy.pinned_connection(connection):
            generation = get_generation(gen_id, request)
            if kt_result.pending(generation):
                kt_result.ensure_saved(request, [gen_id])
                generation = get_generation(gen_id, request)
            def source(record, cid):
                with db.get_connection() as conn:
                    rows = conn.execute(
                        "SELECT path FROM asset_location WHERE kind='local' AND state='ready' "
                        "AND owner_uid=? AND asset_content_id=?",
                        (_local_owner(request), cid)).fetchall()
                for row in rows:
                    path = Path(row['path'])
                    if path.is_file() and asset_io.sha256_file(path) == cid[7:]:
                        return path
                try:
                    path, _ = _registration_source(record.get('file_path') or '', request)
                    return path
                except HTTPException as exc:
                    if exc.status_code in (401, 403):
                        raise
                    raise ValueError('asset_bytes_unavailable') from exc
            try:
                path = asset_bundle.build_bundle(generation, source, allow_incomplete=allow_incomplete)
            except asset_bundle.IncompleteBundle as exc:
                raise HTTPException(status_code=409, detail={
                    'code': 'asset_bundle_incomplete', 'missing': exc.missing}) from exc
            except ValueError as exc:
                raise HTTPException(status_code=400, detail=str(exc)) from exc
            try:
                db.require_share_operation_epoch()
                if (shared_connection.base_url(), shared_connection.token()) != connection:
                    raise HTTPException(status_code=409, detail='asset_connection_changed')
            except BaseException:
                path.unlink(missing_ok=True)
                raise
            return FileResponse(path, media_type='application/zip', filename='generation-bundle.zip',
                headers={'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'},
                background=BackgroundTask(path.unlink, missing_ok=True))


capture_local_operation=sync.capture_local_operation


def _translate(exc):
    raise HTTPException(status_code=409,detail=str(exc)) from exc


class LinkOutputIn(BaseModel):
    anchor: str = Field(min_length=1,max_length=200)
    asset_content_id: str = Field(pattern='^sha256:[a-f0-9]{64}$')
    file_path: str = Field(min_length=1,max_length=2048)


@router.post('/link-output')
def link_output(body: LinkOutputIn, request: Request):
    """옛 공유 행의 빈 내용 ID 를 채운다 — 재공유로 채우면 로컬의 낡은 위치가 서버 이동을 덮는다. 내 행의 빈 칸만, 서버 위치가 있을 때만."""
    account=getattr(request.state,'account',None)
    if not account:
        raise HTTPException(status_code=401,detail='asset_login_required')
    with db.get_connection() as conn:
        conn.execute('BEGIN IMMEDIATE')
        try:
            return ledger.link_output(conn,body.anchor,body.asset_content_id,body.file_path,account_author_uids(account))
        except PermissionError as exc:
            raise HTTPException(status_code=403,detail=str(exc)) from exc
        except LookupError as exc:
            raise HTTPException(status_code=404,detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=409,detail=str(exc)) from exc


@router.post('/verify')
def verify(body: VerifyIn, request: Request):
    require_project_role(request, body.project_id, *rbac.PROJECT_ROLES, read_only=True)
    owner = actor_id(request)
    result = {**body.model_dump(), 'owner_uid': owner, 'state': 'unknown'}
    with db.get_connection() as conn:
        row = conn.execute(
            "SELECT * FROM asset_location WHERE location_id=? AND owner_uid=? AND project_id=? "
            "AND asset_content_id=? AND storage_id=? AND root_revision=? AND kind='server'",
            (body.location_id, owner, body.project_id, body.asset_content_id, body.storage_id, body.root_revision)).fetchone()
    if row is None:
        return result
    try:
        sync.checked_server_location(row, force_hash=True)
        result['state'] = 'ready'
    except sync.SyncError as exc:
        result['state'] = {
            'asset_server_copy_missing': 'missing', 'asset_server_copy_changed': 'changed',
            'asset_storage_unavailable': 'unavailable', 'asset_deleted': 'deleted',
            'asset_context_changed': 'context_changed',
        }.get(str(exc), 'unavailable')
    return result


@router.post('/prepare')
def prepare(body: PrepareIn,request: Request):
    require_project_role(request,body.project_id,*rbac.PROJECT_ROLES)
    account = getattr(request.state,'account',None) or {}
    try:
        return sync.prepare(owner_uid=actor_id(request),display_name=account.get('name') or '',
            project_id=body.project_id,digest=body.sha256,size=body.bytes,media_type=body.media_type,original_name=body.original_name)
    except sync.SyncError as exc:
        _translate(exc)


@router.put('/uploads/{token}')
async def upload(token: str,request: Request):
    if await to_thread_non_abandon(_proxy.proxying):
        # The durable worker streams directly to its pinned server; the generic proxy buffers bodies.
        raise HTTPException(status_code=404,detail='asset_upload_server_only')
    if len(token) != 32:
        raise HTTPException(status_code=404,detail='asset_upload_expired')
    owner = actor_id(request)
    def ticket_info():
        with db.get_connection() as conn:
            row = conn.execute('SELECT * FROM asset_upload_token WHERE token=? AND owner_uid=?',(token,owner)).fetchone()
        if row:
            require_project_role(request,row['project_id'],*rbac.PROJECT_ROLES)
        return dict(row) if row else None
    ticket = await to_thread_non_abandon(ticket_info)
    if not ticket:
        raise HTTPException(status_code=404,detail='asset_upload_expired')
    length = request.headers.get('content-length')
    if length is not None and (not length.isdecimal() or int(length) != ticket['bytes']):
        raise HTTPException(status_code=400,detail='asset_size_mismatch')
    class Body:
        def __init__(self): self.iterator = request.stream().__aiter__()
        async def read(self,size=-1):
            try: return await self.iterator.__anext__()
            except StopAsyncIteration: return b''
    folder = config.DATA_DIR / 'asset-upload-staging'
    await to_thread_non_abandon(folder.mkdir,parents=True,exist_ok=True)
    try:
        tmp,size,digest = await asset_io.stream_upload_tmp(Body(),folder,max_bytes=ticket['bytes'])
    except asset_io.UploadTooLarge as exc:
        raise HTTPException(status_code=413,detail='asset_size_mismatch') from exc
    try:
        return await to_thread_non_abandon(sync.accept_upload,token,owner,tmp,digest,size)
    except (sync.SyncError, db.DatabaseEpochChanged) as exc:
        _translate(exc)
    finally:
        await to_thread_non_abandon(tmp.unlink,missing_ok=True)


@router.post('/resolve')
def resolve(body: ResolveIn,request: Request):
    if sum(map(len,body.previous_location_ids.values()))>1000:
        raise HTTPException(status_code=413,detail='too_many_asset_locations')
    require_project_role(request,body.project_id,*rbac.PROJECT_ROLES,read_only=True)
    items=[]
    # Owner scoped lookup avoids exposing the existence of another user's content.
    for cid in set(body.asset_content_ids):
        with db.get_connection() as conn:
            rows=conn.execute("SELECT * FROM asset_location WHERE asset_content_id=? AND project_id=? AND owner_uid=? AND kind='server'",(cid,body.project_id,actor_id(request))).fetchall()
        for row in rows:
            try:
                sync.checked_server_location(row)
                receipt=sync._receipt(row)
                items.append(receipt)
                with db.get_connection() as conn:
                    for previous_id in set(body.previous_location_ids.get(cid,[])):
                        previous=conn.execute("SELECT * FROM asset_location WHERE location_id=? AND owner_uid=? AND project_id=? AND asset_content_id=? AND storage_id=? AND kind='server'",(ledger.resolve_location_id(conn,previous_id),actor_id(request),body.project_id,cid,row['storage_id'])).fetchone()
                        if previous and previous_id!=receipt['location_id']:
                            items.append({**receipt,'supersedes_location_id':previous_id})
            except sync.SyncError:
                continue
    return {'items':items}


def _response(path, name=None):
    content_type = asset_content_type(path.name)
    if content_type is None:
        raise HTTPException(status_code=415,detail='unsupported_asset_type')
    return FileResponse(path,media_type=content_type,filename=name or path.name,content_disposition_type='inline',
        headers={'X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'none'; sandbox",'Cache-Control':'private, no-cache'})


def _remote_cached_file(location_id,request, *, prepare=True, check_operation=None):
    return sync.remote_cached_file(location_id,request,proxy=_proxy,owner_for=lambda req: _local_owner(req),
        prepare=prepare,check_operation=check_operation)


@router.get('/files/{location_id}')
def get_file(location_id: str,request: Request):
    if not re.fullmatch('[a-f0-9]{32}',location_id):
        raise HTTPException(status_code=404,detail='asset_not_found')
    if _proxy.proxying():
        local_guard(request)
        with db.pinned_share_operation(capture_local_operation(request)):
            with _proxy.pinned_connection((_proxy.base_url(),_proxy.token())):
                # The original owner retains its already verified local copy, including offline use.
                with db.get_connection() as conn:
                    rows=conn.execute("SELECT o.receipt_json,l.path,b.sha256,b.bytes,l.original_name FROM asset_sync_outbox o JOIN asset_location l ON l.location_id=o.local_location_id JOIN asset_blob b ON b.asset_content_id=o.asset_content_id WHERE o.owner_uid=? AND o.receipt_json IS NOT NULL AND o.server_origin=?",(_local_owner(request),_proxy.base_url())).fetchall()
                for row in rows:
                    receipt=json.loads(row['receipt_json'])
                    if location_id in (receipt.get('location_id'),receipt.get('supersedes_location_id')):
                        path=Path(row['path'])
                        if path.is_file() and path.stat().st_size==row['bytes'] and asset_io.sha256_file(path)==row['sha256']:
                            return _response(path,row['original_name'])
                path,name=_remote_cached_file(location_id,request)
                return _response(path,name)
    with db.get_connection() as conn:
        location_id=ledger.resolve_location_id(conn,location_id)
        row=conn.execute("SELECT * FROM asset_location WHERE location_id=? AND kind='server'",(location_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404,detail='asset_not_found')
        require_project_role(request,row['project_id'],*rbac.PROJECT_ROLES,read_only=True)
    try:
        path=sync.checked_server_location(row)
    except sync.SyncError as exc:
        _translate(exc)
    return _response(path,row['original_name'])


@router.get('/locations/{location_id}')
def location_info(location_id: str,request: Request):
    if not re.fullmatch('[a-f0-9]{32}',location_id):
        raise HTTPException(status_code=404,detail='asset_not_found')
    with db.get_connection() as conn:
        location_id=ledger.resolve_location_id(conn,location_id)
        row=conn.execute("SELECT l.*,b.sha256,b.bytes FROM asset_location l JOIN asset_blob b USING(asset_content_id) WHERE location_id=? AND kind='server'",(location_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404,detail='asset_not_found')
        require_project_role(request,row['project_id'],*rbac.PROJECT_ROLES,read_only=True)
    try: sync.checked_server_location(row)
    except sync.SyncError as exc: _translate(exc)
    return {**sync._receipt(row),'sha256':row['sha256'],'bytes':row['bytes'],'name':Path(row['path']).name}


@local_router.get('/receipts')
def local_receipts(request: Request, project_id: str | None = None):
    return local_status(request, project_id)


@local_router.get('/status')
def local_status(request: Request, project_id: str | None = None, view: Literal['full', 'items'] = 'full'):
    return _status(request, project_id, view)


def _status(request, project_id, view, ids=None):
    from ..services import asset_destination, generation_asset_destinations
    with db.pinned_share_operation(capture_local_operation(request)):
        owner=_local_owner(request)
        with db.get_connection() as conn:
            items = ledger.status_rows(conn, owner, project_id, asset_content_ids=ids)
            if view == 'items':
                return {'items': items}
            account_key=active_account.account_key() or ''
            return {'context': asset_destination.context(owner), 'worker': sync.destination_worker_status(),
                'items':items,
                'destinations': asset_destination.status(conn, owner),
                'generation_destinations': generation_asset_destinations.status(conn, owner),
                'summary': {**ledger.transfer_summary(conn,owner,account_key,_proxy.base_url()),
                            'unsendable': asset_backfill.skipped_count(owner,account_key,_proxy.base_url()),
                            'rescanning': asset_backfill.rescanning(owner,account_key,_proxy.base_url())}}


def _destination_control(body, request, action, workspace_id=None):
    from ..services import asset_destination, asset_destination_admission as admission, asset_paths
    from . import assets
    try:
        with db.pinned_share_operation(capture_local_operation(request)):
            owner = _local_owner(request)
            if asset_destination.context(owner) != body.context:
                raise HTTPException(409, 'asset_destination_context_changed')
            target = None
            if action == 'retarget':
                if body.project in (*asset_paths.INTERNAL_FOLDERS, asset_paths.COMBINED_INTERNAL_PROJECT):
                    target = {'kind': 'internal'}
                else:
                    normalized = admission.normalize_request(body.project, body.dir, body.project_id)
                    target = assets.folder_destination(request, normalized['project'], normalized['dir'], owner,
                        project_id=normalized.get('project_id'), strict=True,
                        workspace={'scope': 'team', 'id': workspace_id} if workspace_id else None)
            results = asset_destination.control(owner=owner, expected_context=body.context,
                items=[item.model_dump() for item in body.items], action=action, destination=target)
        if action == 'approve' and any(item['result'] == 'approved' for item in results):
            sync.wake()
        return {'results': results, 'worker': sync.destination_worker_status()}
    except db.DatabaseEpochChanged:
        raise HTTPException(409, 'asset_destination_context_changed') from None
    except admission.DestinationError as exc:
        raise HTTPException(exc.status, str(exc)) from None


@local_router.post('/destinations/approve')
def destination_approve(body: DestinationControl, request: Request):
    return _destination_control(body, request, 'approve')


@local_router.post('/destinations/retarget')
def destination_retarget(body: DestinationRetarget, request: Request,
                         workspace_id: Annotated[str | None, Query(max_length=100)] = None):
    return _destination_control(body, request, 'retarget', workspace_id)


@local_router.post('/destinations/remove')
def destination_remove(body: DestinationControl, request: Request):
    return _destination_control(body, request, 'remove')


@local_router.post('/resolve')
def local_resolve(body: ResolveIn, request: Request, view: Literal['full', 'items'] = 'full'):
    epoch = active_account.account_epoch()
    try:
        with db.pinned_share_operation(capture_local_operation(request)):
            connection = shared_connection.PINNED_CONNECTION.get() or shared_connection.stored_connection()

            def check():
                db.require_share_operation_epoch()
                if shared_connection.stored_connection() != connection or active_account.account_epoch() != epoch:
                    raise HTTPException(409, 'asset_connection_changed')

            with _proxy.pinned_connection(connection):
                check()
                data = _status(request, body.project_id, view, body.asset_content_ids)
                check()
                _resolve_missing(body, data, check)
                check()
                return data
    except db.DatabaseEpochChanged:
        raise HTTPException(409, 'asset_connection_changed') from None


def _resolve_missing(body, data, check):
    ready={r['asset_content_id'] for r in data['items'] if r['state']=='ready' and r.get('server_origin')==_proxy.base_url()}
    missing=[cid for cid in body.asset_content_ids if cid not in ready or body.previous_location_ids.get(cid)]
    if missing and _proxy.proxying():
        check()
        try:
            remote = _proxy.proxy_json('POST', '/api/asset-sync/resolve', body={
                'project_id': body.project_id, 'asset_content_ids': missing,
                'previous_location_ids': {cid: body.previous_location_ids[cid] for cid in missing if cid in body.previous_location_ids},
            })
        except HTTPException as exc:
            if exc.status_code != 401:  # 만료된 토큰은 프록시가 직접 지운다.
                check()
            raise
        check()
        for row in remote.get('items') or []:
            if row.get('asset_content_id') in missing and row.get('project_id')==body.project_id:
                data['items'].append({**row,'server_origin':_proxy.base_url(),'server_file_path':row.get('file_path'),'target_project_id':body.project_id})


@local_router.post('/register')
def local_register(body: RegisterIn,request: Request):
    with db.pinned_share_operation(capture_local_operation(request)):
        connection=(_proxy.base_url(),_proxy.token())
        with _proxy.pinned_connection(connection):
            path,cleanup=_registration_source(body.file_path,request)
            try:
                result=_snapshot_registration(body,request,path)
                if (shared_connection.base_url(),shared_connection.token()) != connection:
                    raise HTTPException(status_code=409,detail='asset_connection_changed')
                return result
            finally:
                if cleanup:
                    path.unlink(missing_ok=True)


def _registration_source(file_path,request):
    from . import assets
    owner=_local_owner(request)
    if file_path.startswith('asset-sync:'):
        location_id=file_path[len('asset-sync:'):]
        if not re.fullmatch('[a-f0-9]{32}',location_id):
            raise HTTPException(status_code=400,detail='invalid_asset_location')
        with db.get_connection() as conn:
            rows=conn.execute("SELECT o.receipt_json,l.path,b.sha256,b.bytes FROM asset_sync_outbox o JOIN asset_location l ON l.location_id=o.local_location_id JOIN asset_blob b ON b.asset_content_id=o.asset_content_id WHERE o.owner_uid=? AND o.receipt_json IS NOT NULL AND o.server_origin=?",(owner,_proxy.base_url())).fetchall()
        for row in rows:
            receipt=json.loads(row['receipt_json'])
            if location_id in (receipt.get('location_id'),receipt.get('supersedes_location_id')):
                path=Path(row['path'])
                if path.is_file() and path.stat().st_size==row['bytes'] and asset_io.sha256_file(path)==row['sha256']:
                    return path,False
        if not _proxy.proxying():
            with db.get_connection() as conn:
                canonical=ledger.resolve_location_id(conn,location_id)
                row=conn.execute("SELECT * FROM asset_location WHERE location_id=? AND kind='server'",(canonical,)).fetchone()
                if not row:
                    raise HTTPException(status_code=404,detail='asset_not_found')
                require_project_role(request,row['project_id'],*rbac.PROJECT_ROLES,read_only=True)
            try: return sync.checked_server_location(row),False
            except sync.SyncError as exc: _translate(exc)
        path,_=_remote_cached_file(location_id,request)
        return path,False
    if file_path.startswith('/media/'):
        path=safe_join(config.MEDIA_DIR,file_path[len('/media/'):])
        if path is not None:
            if not sync.owns_local_content(path,owner):
                raise HTTPException(status_code=403,detail='asset_local_ownership_required')
    elif file_path.startswith('/api/comfy/inputs/'):
        # Comfy source endpoints are account-scoped; use only this owner's registered snapshot.
        match=re.fullmatch(r'/api/comfy/inputs/([a-f0-9]{16})/([a-f0-9]{64}\.[a-z0-9]{1,8})',file_path)
        path=safe_join(config.MEDIA_DIR.parent/'comfy-inputs',match[1]+'/'+match[2]) if match else None
        if path is not None and not sync.owns_local_content(path,owner):
            raise HTTPException(status_code=403,detail='asset_local_ownership_required')
    elif file_path.startswith('asset:') and '|' in file_path:
        project,rel=file_path[6:].split('|',1)
        base=assets._safe_project_dir(project,request)
        path=assets._safe_project_resolve(project,base,rel) if base else None
    else:
        raise HTTPException(status_code=400,detail='asset_local_path_required')
    if path is None or not path.is_file():
        raise HTTPException(status_code=404,detail='asset_local_copy_missing')
    return path,False


def _wake_if_queued(result):
    if result['sync_state'] == 'queued' and not sync._stopping:
        sync.wake()


def _snapshot_registration(body,request,path):
    media_type=asset_io.media_type(path.name)
    if not media_type:
        raise HTTPException(status_code=415,detail='unsupported_asset_type')
    # Pin the actual bytes into managed local storage before queueing mutable project inputs.
    dest=(config.ASSETS_ROOT/'imports').resolve()
    dest.mkdir(parents=True,exist_ok=True)
    tmp=dest/('.snapshot-'+uuid.uuid4().hex+'.part')
    digest=hashlib.sha256()
    size=0
    try:
        with path.open('rb') as source,tmp.open('xb') as output:
            for chunk in iter(lambda:source.read(1024*1024),b''):
                size+=len(chunk)
                if size>asset_io.UPLOAD_MAX_BYTES:
                    raise HTTPException(status_code=413,detail='asset_too_large')
                digest.update(chunk)
                output.write(chunk)
        if body.expected_asset_content_id and body.expected_asset_content_id!='sha256:'+digest.hexdigest():
            raise HTTPException(status_code=409,detail='asset_content_changed')
        managed_input = any(path.resolve().is_relative_to((config.ASSETS_ROOT/folder).resolve())
                            for folder in ('captures','imports'))
        if (body.file_path.startswith(('/media/','/api/comfy/inputs/')) or managed_input) and not sync.owns_local_content(
                tmp,_local_owner(request),digest=digest.hexdigest()):
            raise HTTPException(status_code=403,detail='asset_local_ownership_required')
        saved,_=asset_io.find_or_commit_media(tmp,dest,path.name,digest.hexdigest(),media_type,size)
        result=sync.register_local(saved,body.file_path,digest.hexdigest(),size,media_type,_local_owner(request),body.target_project_id,original_name=path.name)
        _wake_if_queued(result)
        return result
    finally:
        tmp.unlink(missing_ok=True)


@local_router.post('/ingest')
async def local_ingest(request: Request,file: UploadFile=File(...),original_file_path: str=Form(...),
                       target_project_id: str=Form(''),target_workspace_id: str=Form('')):
    operation=await to_thread_non_abandon(capture_local_operation,request)
    with db.pinned_share_operation(operation):
        owner=_local_owner(request)
        return await _local_ingest(request,file,original_file_path,target_project_id,target_workspace_id,owner)


async def _local_ingest(request,file,original_file_path,target_project_id,target_workspace_id,owner):
    if len(original_file_path)>2048 or len(target_project_id)>100 or len(target_workspace_id)>100:
        raise HTTPException(status_code=400,detail='invalid_asset_context')
    name=Path((file.filename or '').replace('\\','/')).name
    media_type=asset_io.media_type(name)
    if not media_type:
        raise HTTPException(status_code=415,detail='unsupported_asset_type')
    dest=(config.ASSETS_ROOT/'imports').resolve()
    await to_thread_non_abandon(dest.mkdir,parents=True,exist_ok=True)
    try:
        tmp,size,digest=await asset_io.stream_upload_tmp(file,dest)
    except asset_io.UploadTooLarge as exc:
        raise HTTPException(status_code=413,detail='asset_too_large') from exc
    try:
        if size<=0:
            raise HTTPException(status_code=400,detail='asset_empty')
        def commit_and_register():
            saved,_=asset_io.find_or_commit_media(tmp,dest,name,digest,media_type,size)
            result=sync.register_local(saved,original_file_path,digest,size,media_type,
                owner,target_project_id or None,original_name=name)
            _wake_if_queued(result)
            return result
        return await to_thread_non_abandon(commit_and_register)
    finally:
        await to_thread_non_abandon(tmp.unlink,missing_ok=True)


@local_router.post('/retry')
def retry(request: Request):
    from ..services import generation_asset_destinations
    with db.get_connection() as conn:
        ledger.retry_failed(conn,_local_owner(request),active_account.account_key() or '',_proxy.base_url())
        generation_asset_destinations.retry(conn, _local_owner(request))
    if not sync._stopping:
        sync.wake()
    asset_backfill.request_rescan()
    return local_status(request)
