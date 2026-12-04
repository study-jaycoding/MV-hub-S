"""Graph notes belong to the pinned local account, never the shared server."""

from contextlib import contextmanager
from typing import Literal

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field

from .. import active_account, config, repo
from ..deps import EXPECT_ACCOUNT_HEADER, expected_account_differs
from ..repo import asset_graph_notes as store
from ..repo.restore_generation import RestoreGenerationConflict

router = APIRouter(prefix='/api/assets/graph-notes', tags=['asset-graph-notes'])


@contextmanager
def _account_scope(request):
    if config.AUTH_ENABLED:
        raise HTTPException(404, 'Not Found')
    # Switching/restoring must wait until both the identity lookup and commit finish.
    with active_account.transition_lock, active_account.pinned_account_scope() as key:
        if not (request.headers.get(EXPECT_ACCOUNT_HEADER) or '').strip() or expected_account_differs(request, key):
            raise HTTPException(409, 'account_changed')
        owner = repo.get_my_uid() or active_account.active_uid() or (f'acct:{key}' if key else config.DEFAULT_WORKER_ID)
        yield owner


class NotesIn(BaseModel):
    workspace_id: str
    project: str
    dir: str
    view: Literal['folders', 'files']
    data: dict
    base_revision: int | None = Field(default=None, strict=True, gt=0)
    restore_generation: str | None = Field(default=None, min_length=1, max_length=200)


@router.get('')
def get_notes(request: Request, workspace_id: str, project: str, dir: str, view: Literal['folders', 'files']):
    with _account_scope(request) as owner:
        return store.get_notes(owner, workspace_id, project, dir, view)


@router.put('')
def put_notes(body: NotesIn, request: Request):
    with _account_scope(request) as owner:
        try:
            return store.put_notes(owner, **body.model_dump())
        except store.RevisionConflict as exc:
            raise HTTPException(409, exc.detail) from exc
        except RestoreGenerationConflict as exc:
            raise HTTPException(409, exc.code) from exc
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc
