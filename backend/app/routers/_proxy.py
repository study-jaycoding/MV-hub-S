"""서버 직결 프록시 헬퍼 — 로컬 허브의 '데이터' 요청을 팀 공유 서버로 중계한다.

하이브리드 모델(plan): 파일 I/O·CLI 는 로컬 허브가 직접 처리하고, 순수 데이터(메타·생성물)는
이 헬퍼로 **저장된 공유 서버 토큰**을 달아 공유 서버에 위임한다. 브라우저는 계속 로컬 허브 한
곳만 호출(단일 오리진) → CORS·브라우저 토큰노출 없음.

`publish.py:_http_json` 와 같은 stdlib 방식(새 의존성 0)이되, 비-2xx 응답을 그대로
`HTTPException` 으로 재발생해 프론트가 서버의 detail 을 보게 한다(detail 객체는 그대로 전달 —
프론트 jsonFetch 가 안전 문자열화함).
"""

from __future__ import annotations

import asyncio
import gzip
import io
import json
import zlib
import os
import shutil
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from contextvars import ContextVar, copy_context
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Optional

from fastapi import HTTPException, Request
from fastapi.responses import Response
from starlette.requests import ClientDisconnect

from .. import active_account, db, repo
from ..config import AUTH_ENABLED, MEDIA_DIR
from ..mutation_notify import (
    CLIENT_ID_HEADER,
    DOMAIN_ASSETS,
    DOMAIN_LIBRARY,
    DOMAIN_MANAGE,
    MUTATION_DOMAINS_HEADER,
    MUTATION_ID_HEADER,
    notification_domains,
    parse_mutation_origin,
)

# 연결 정보(키·기본 주소·조회)는 services/shared_connection 단일 출처 — 여기 별칭은
# 기존 내부 사용명 유지용이고, base_url/token 은 테스트가 이 모듈 속성으로 패치한다.
# 고정 연결·is_shared_team_server 도 같은 객체를 다시 내보낸다(서비스가 라우터를 import 하지 않게).
from ..services.shared_connection import (  # noqa: E402
    HUB_RELAY_HEADER,
    K_TOKEN as _K_TOKEN,
    PINNED_CONNECTION as _PINNED_CONNECTION,
    base_url as _stored_base_url,
    elevation_token,
    is_shared_team_server,
    stored_connection as _stored_connection,
    token as _stored_token,
)
from ..services.async_tools import to_thread_non_abandon
from ..services.path_safety import safe_join
from ..services.request_guards import require_local_browser_context


@contextmanager
def pinned_connection(connection):
    """Keep an authenticated local request on its captured upstream connection."""
    marker = _PINNED_CONNECTION.set(connection)
    try:
        yield
    finally:
        _PINNED_CONNECTION.reset(marker)


def server_has_feature(key: str) -> bool:
    """팀 서버 기능 표시(/api/share/capabilities 의 key == 1) — 옛 서버가 모르는 칸을 400 으로 거절하기 전에 묻는다.
    404·405(그 경로가 없는 옛 서버)만 '없음', 인증 오류·연결 실패는 그대로 올린다. 고정 연결 안에서 부를 것."""
    try:
        caps = proxy_json("GET", "/api/share/capabilities")
    except HTTPException as exc:
        if exc.status_code in {404, 405}:
            return False
        raise
    return isinstance(caps, dict) and caps.get(key) == 1


def _connection_pair():
    with active_account.transition_lock:
        return base_url(), token()


def base_url():
    pin = _PINNED_CONNECTION.get()
    return pin[0] if pin else _stored_base_url()


def token():
    pin = _PINNED_CONNECTION.get()
    return pin[1] if pin else _stored_token()

# ── 공유 서버 연결: TCP 연결 단계만 짧게 ─────────────────────────────────────
# 응답 없는 주소(서버 PC 꺼짐)에 붙으면 Windows 는 연결을 21초 붙잡았다(10-02 운영·격리 재현, WinError 10060).
# 호출마다 준 timeout(5·15·60·120·300초)은 연결 뒤 전송·응답에 그대로 쓰고, **주소 하나에 대한 TCP 연결**만 3초로 끊는다.
# 이름 해석(DNS)·여러 주소 순회·TLS·프록시 CONNECT 는 기존 timeout 그대로다(Codex 2026-10-03). 전역 소켓 기본값은 안 바꾼다.
from ..services import shared_transport

_SERVER_OPENER = shared_transport.opener()


class RedirectRefused(OSError):
    """서버 응답은 받았지만 자격 증명이 있는 리다이렉트는 거절했다."""


def _open(req: urllib.request.Request, timeout: float):
    """공유 서버로 가는 요청의 단일 출구(raw_request·다운로드·중계·스트림). 시험은 이 함수를 바꿔 끼운다."""
    req.full_url = shared_transport.transport_url(req.full_url)
    try:
        return _SERVER_OPENER.open(req, timeout=timeout)
    except urllib.error.HTTPError as exc:
        if 300 <= exc.code < 400 and exc.code != 304:
            exc.close()
            raise RedirectRefused("공유 서버가 다른 주소로 보냈습니다") from exc
        raise


# 401의 의미를 브라우저까지 보존한다. `invalid`만 실제 세션 만료이며 `preserved`는
# 요청 자체가 거부됐을 뿐 저장된 로그인은 유지됐다는 뜻이다.
AUTH_STATE_HEADER = "X-MVHub-Auth-State"
AUTH_STATE_INVALID = "invalid"
AUTH_STATE_PRESERVED = "preserved"
REVIEW_FILTER_HEADER = "X-MVHub-Review-Filter"
# 공유 서버가 정해진 시간 안에 답하지 않았다(Jay 결정 10A) — 연결 실패와 달리 서버에는 들어갔을 수 있다. 허브 안의 표식(응답 헤더에도 실림).
UPSTREAM_STATE_HEADER = "X-MVHub-Upstream"
UPSTREAM_SLOW_MESSAGE = "서버가 늦습니다 — 들어갔는지 확인하는 중입니다"


def _timed_out(error: BaseException) -> bool:
    return isinstance(error, TimeoutError) or isinstance(getattr(error, "reason", None), TimeoutError)


def upstream_timed_out(error: BaseException) -> bool:
    """공유 서버가 시간 안에 답하지 않아 생긴 502 인가(연결 실패·서버 오류와 구분)."""
    return isinstance(error, HTTPException) and (error.headers or {}).get(UPSTREAM_STATE_HEADER) == "timeout"


def slow_with_refs(error: HTTPException, refs: list[dict[str, Any]]) -> HTTPException:
    """결과 불명(늦은 서버) — 화면이 원장으로 끝을 확인하게 요청별 원장 참조를 싣는다(Jay 결정 10A, Codex E12~14).
    refs = [{gen_id, intent_id, seq}] · 원장이 없으면 그대로(일반 502)."""
    if not refs:
        return error
    # 원장은 계정 DB 마다 있다 — 어느 계정의 원장인지 실어, 그사이 허브 계정이 바뀌면 남의 원장을 묻지 않게 한다(Codex 10A 리뷰)
    scope = active_account.account_key() or ""
    return HTTPException(
        status_code=502,
        detail={"code": "upstream_timeout", "message": UPSTREAM_SLOW_MESSAGE, "refs": [{**ref, "scope": scope} for ref in refs]},
        headers=error.headers,
    )

# 같은 화면의 여러 요청이 한꺼번에 401을 받아도 /api/auth/me 확인을 한 번만 수행한다.
# 네트워크 왕복은 짧은 TTL 동안만 공유하고, 판정 불가도 잠깐 캐시해 장애 중 확인 폭주를 막는다.
_AUTH_PROBE_TTL_SECONDS = 2.0
_AUTH_PROBE_TIMEOUT_SECONDS = 5
_AUTH_PROBE_LOCK = threading.Lock()
_AUTH_PROBE_CACHE: dict[tuple[str, str], tuple[float, str]] = {}
_AUTH_PROBE_IN_FLIGHT: set[tuple[str, str]] = set()

# 로컬 처리 라우터가 내부에서 proxy_json을 호출해도 원 브라우저 요청의 출처를 서버까지 보존한다.
# ContextVar라 동시 요청·FastAPI threadpool·asyncio.to_thread 사이에서 서로 섞이지 않는다.
_REQUEST_MUTATION_ORIGIN: ContextVar[Optional[tuple[str, str]]] = ContextVar(
    "proxy_request_mutation_origin", default=None
)

def is_worker_hub() -> bool:
    """이 프로세스가 워커의 로컬 허브인가 — proxying() 과 달리 **토큰을 요구하지 않는다**.

    버전 게이트(/api/cli-check)용: 아직 허브 로그인 전(토큰 없음)인 워커도 공개 /api/health 로
    서버 버전을 확인해 stale 코드가 게이트를 우회하지 못하게 한다(코덱스 리뷰). 서버 본체(AUTH on)·
    격리 테스트(NO_PROXY)면 False — 서버는 자기 자신을 조회할 필요 없고, 테스트는 운영서버에 안 닿는다."""
    if os.environ.get("CONTENT_HUB_NO_PROXY", "").lower() in ("1", "true", "yes", "on"):
        return False
    return not AUTH_ENABLED


def proxying() -> bool:
    """이 프로세스가 '로컬 허브'(데이터를 공유 서버에 위임)인가?

    서버 직결 하이브리드: 공유 서버 토큰이 있는 AUTH-off 허브면 위임 모드. 서버 본체(AUTH on)는
    토큰이 없으니 자기 repo 로 처리한다(같은 코드가 양쪽에서 돌아도 모드로 갈림).

    ★CONTENT_HUB_NO_PROXY=1: 위임을 강제 OFF — 저장된 공유서버 토큰이 있어도 모든 요청을
    로컬에서 직접 처리한다. 격리 테스트(test_push-db.bat/test_dev_server.bat)가 운영 공유서버에
    전혀 안 닿게 하는 스위치."""
    if os.environ.get("CONTENT_HUB_NO_PROXY", "").lower() in ("1", "true", "yes", "on"):
        return False
    return not AUTH_ENABLED and bool(token())


def _qs(params: Optional[dict[str, Any]]) -> str:
    if not params:
        return ""
    flat = {k: v for k, v in params.items() if v is not None}
    return ("?" + urllib.parse.urlencode(flat, doseq=True)) if flat else ""


# ── 공유 서버 응답 압축 해제 (2026-09-12, C-14 2단계) ────────────────────────
# ★왜: 로컬 허브 사용자의 가장 비싼 구간은 **허브 ↔ 공유 서버**(인터넷)다. 브라우저 구간은
#  1단계(`app/list_gzip.py`)로 줄었지만 이 구간은 `urllib` 이 `Accept-Encoding: identity` 를
#  보내 그대로였다. 실측 목록 1,664,434 B → gzip 85,501 B(5.1%).
# ★목록은 **압축 바이트를 그대로 흘려보낼 수 없다** — 허브가 개인 색·태그를 덧씌우기 때문이다
#  (`routers/library.py` 의 `_overlay_personal_meta`). 그래서 pass-through 가 아니라 허브가 푼다.
# ★스트리밍·미디어 경로(`stream_download`·`_forward_stream`)는 **identity 를 유지**한다 —
#  바이트·Range 계약을 건드리지 않는다.
_PROXY_ACCEPT_ENCODING = "gzip"
#: 받은 압축 본문의 상한. 목록 최대 2,000건이 압축 후 1MB 안쪽이라 넉넉히 잡는다.
_MAX_COMPRESSED_BYTES = 32 * 1024 * 1024
#: 푼 뒤의 상한 — 압축 폭탄 방어. 압축 전 크기로 재야 의미가 있다.
_MAX_DECOMPRESSED_BYTES = 256 * 1024 * 1024


def decode_proxy_body(raw: bytes, content_encoding: Optional[str]) -> bytes:
    """응답 본문을 `Content-Encoding` 에 따라 푼다.

    ★gzip 을 요청했어도 **무압축 응답이 정상**이다(구버전 공유 서버·압축 미적용 경로).
     그래서 요청한 것이 아니라 **응답이 말하는 것**을 보고 판단한다.
    ★해제 실패는 제어된 502 로 올린다 — 본문을 새로 노출하지 않는다.
    """
    name = (content_encoding or "").strip().lower()
    if not name or name == "identity":
        return raw
    if name != "gzip":
        raise HTTPException(
            status_code=502,
            detail=f"공유 서버가 다루지 못하는 인코딩으로 응답했습니다: {name}",
        )
    if len(raw) > _MAX_COMPRESSED_BYTES:
        raise HTTPException(status_code=502, detail="공유 서버 응답이 너무 큽니다(압축분)")
    try:
        # ★한 번에 풀되 크기를 먼저 막는다. `decompress` 는 상한을 모르므로 스트림으로 읽는다.
        stream = gzip.GzipFile(fileobj=io.BytesIO(raw))
        out = stream.read(_MAX_DECOMPRESSED_BYTES + 1)
    except (OSError, EOFError, zlib.error) as exc:
        raise HTTPException(
            status_code=502, detail="공유 서버 응답의 압축을 풀지 못했습니다"
        ) from exc
    if len(out) > _MAX_DECOMPRESSED_BYTES:
        raise HTTPException(status_code=502, detail="공유 서버 응답이 너무 큽니다(해제 후)")
    return out


def raw_request(
    method: str,
    url: str,
    *,
    token: Optional[str] = None,
    body: Optional[Any] = None,
    timeout: int = 60,
    mutation_origin: Optional[tuple[str, str]] = None,
    super_token: Optional[str] = None,
    required_review_filter: Optional[str] = None,
) -> tuple[int, Any]:
    """공유 서버로 보내는 저수준 stdlib HTTP(새 의존성 0). `(status, parsed|text)` 반환.
    연결 실패만 502 로 올리고, 4xx/5xx 는 (code, 본문)으로 돌려준다(호출자가 해석).
    proxy_json(raise 계약)과 publish._http_json(tuple 계약) 양쪽의 단일 구현."""
    db.require_share_operation_epoch()
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method.upper())
    req.add_header("Content-Type", "application/json")
    # 공유 서버가 압축을 주면 받는다 — 스트리밍·미디어 경로는 이 함수를 쓰지 않는다.
    req.add_header("Accept-Encoding", _PROXY_ACCEPT_ENCODING)
    req.add_header(HUB_RELAY_HEADER, "1")
    if token:
        req.add_header("Authorization", f"Bearer {token}")
    if super_token:
        from ..services.auth import SUPER_ADMIN_HEADER

        req.add_header(SUPER_ADMIN_HEADER, super_token)
    if mutation_origin:
        req.add_header(CLIENT_ID_HEADER, mutation_origin[0])
        req.add_header(MUTATION_ID_HEADER, mutation_origin[1])
    interrupted = False
    try:
        try:
            with _open(req, timeout=timeout) as r:
                if required_review_filter is not None and 200 <= r.status < 300:
                    if r.headers.get(REVIEW_FILTER_HEADER) != required_review_filter:
                        raise HTTPException(
                            status_code=409,
                            detail="공유 서버가 검토 상태 필터를 지원하지 않습니다. 공유 서버를 업데이트해 주세요",
                        )
                raw = decode_proxy_body(r.read(), r.headers.get("Content-Encoding"))
                try:
                    return r.status, json.loads(raw.decode() or "null")
                except (ValueError, UnicodeDecodeError) as exc:
                    # 캡티브 포털·게이트웨이가 200 + HTML 을 주는 경우 — 서버 문제인데 그대로
                    # 올리면 로컬 허브의 500(우리 버그처럼)이 됐다. 502 로 정확히 진단.
                    raise HTTPException(
                        status_code=502,
                        detail=f"공유 서버 응답이 JSON 이 아닙니다(프록시/포털 간섭 의심): {raw[:120]!r}",
                    ) from exc
        except urllib.error.HTTPError as e:
            try:
                raw_detail = e.read()
            except (TimeoutError, OSError):
                # 상태 코드는 이미 받았다 — 본문만 못 읽었을 때 원래 코드(401·503 …)를 지킨다. 여기서 새면
                # 부분 응답·보강 중단이 기대하는 HTTPException 이 아니라 날 예외로 500 이 됐다(Codex 2026-10-03).
                raw_detail = b""
            # ★오류 본문도 압축돼 올 수 있다 — 같은 해제를 거쳐야 401/403 진단이 깨지지 않는다.
            detail: Any = decode_proxy_body(
                raw_detail, e.headers.get("Content-Encoding") if e.headers else None
            ).decode("utf-8", "replace") if raw_detail else ""
            try:
                detail = json.loads(detail)
            except (ValueError, TypeError):
                pass
            return e.code, detail
        except (urllib.error.URLError, TimeoutError, OSError) as e:
            if _timed_out(e):
                raise HTTPException(
                    status_code=502,
                    detail=f"공유 서버가 {timeout}초 안에 답하지 않았습니다",
                    headers={UPSTREAM_STATE_HEADER: "timeout"},
                )
            raise HTTPException(status_code=502, detail=f"공유 서버 연결 실패: {e}")
    except BaseException as exc:
        # 취소/종료는 보존하고 HTTP/일반 오류에는 DB 문맥 검사를 유지한다.
        interrupted = not isinstance(exc, Exception)
        raise
    finally:
        if not interrupted:
            db.require_share_operation_epoch()


def _probe_token_state(tok: Optional[str], server: Optional[str] = None) -> str:
    """같은 토큰의 `/api/auth/me`로 세션 상태를 확정한다.

    401만 `invalid`다. 2xx는 `valid`, 연결 실패·5xx·예상 밖 응답은 `unknown`으로 보존한다.
    확인 중 네트워크 오류를 세션 만료로 추측하면 원래 문제(로컬 모드 오전환)가 재발한다.
    """
    if not tok:
        return AUTH_STATE_INVALID
    server = server or base_url()
    key = (server, tok)
    now = time.monotonic()
    with _AUTH_PROBE_LOCK:
        cached = _AUTH_PROBE_CACHE.get(key)
        if cached and cached[0] > now:
            return cached[1]
        if key in _AUTH_PROBE_IN_FLIGHT:
            # 첫 확인 요청만 네트워크를 사용한다. 같은 순간의 나머지 401은 기다리지 않고
            # 판정 불가로 로그인 상태를 보존해 FastAPI/asyncio threadpool 고갈을 막는다.
            return "unknown"
        _AUTH_PROBE_IN_FLIGHT.add(key)

    try:
        try:
            status, _ = raw_request(
                "GET",
                f"{server}/api/auth/me",
                token=tok,
                timeout=_AUTH_PROBE_TIMEOUT_SECONDS,
            )
            if status == 401:
                state = AUTH_STATE_INVALID
            elif 200 <= status < 300:
                state = "valid"
            else:
                state = "unknown"
        except HTTPException:
            state = "unknown"
    finally:
        with _AUTH_PROBE_LOCK:
            _AUTH_PROBE_IN_FLIGHT.discard(key)

    with _AUTH_PROBE_LOCK:
        # 현재 프로세스에는 일반·임시 관리자 토큰 몇 개만 존재한다. 그래도 테스트·계정 전환으로
        # 오래된 키가 쌓이지 않게 만료 항목을 지우고 작은 상한을 둔다.
        expired = [cache_key for cache_key, value in _AUTH_PROBE_CACHE.items() if value[0] <= now]
        for cache_key in expired:
            _AUTH_PROBE_CACHE.pop(cache_key, None)
        if len(_AUTH_PROBE_CACHE) >= 8:
            oldest = min(_AUTH_PROBE_CACHE, key=lambda cache_key: _AUTH_PROBE_CACHE[cache_key][0])
            _AUTH_PROBE_CACHE.pop(oldest, None)
        _AUTH_PROBE_CACHE[key] = (time.monotonic() + _AUTH_PROBE_TTL_SECONDS, state)
    return state


def _handle_auth_failure(setting_key: str, sent_token: Optional[str], path: str, server: Optional[str] = None) -> str:
    """401을 확정 만료와 요청별 거부로 분류하고, 확정 만료 토큰만 지운다.

    `/api/auth/me` 자체의 401은 이미 권위 확인 결과라 재조회하지 않는다. 다른 경로는 같은
    토큰으로 me를 확인한다. 확인 뒤 토큰이 바뀌었으면 늦은 응답이 새 로그인을 지우지 않는다.
    """
    state = (
        AUTH_STATE_INVALID
        if path.rstrip("/") == "/api/auth/me"
        else _probe_token_state(sent_token, server)
    )
    if state != AUTH_STATE_INVALID:
        return AUTH_STATE_PRESERVED
    if sent_token:
        try:
            with active_account.transition_lock:
                if repo.get_setting(setting_key) != sent_token:
                    # 늦은 옛 응답이 새 세션을 지우거나 UI까지 만료로 바꾸면 안 된다.
                    return AUTH_STATE_PRESERVED
                repo.set_setting(setting_key, None)
        except Exception:  # noqa: BLE001 — 판정 응답은 보존하고 다음 요청에서 다시 확인한다.
            return AUTH_STATE_PRESERVED
    return AUTH_STATE_INVALID


def proxy_json(
    method: str,
    path: str,
    *,
    body: Optional[Any] = None,
    params: Optional[dict[str, Any]] = None,
    require_token: bool = True,
    timeout: int = 60,
    raw_query: Optional[str] = None,
    use_super_admin: bool = False,
    required_review_filter: Optional[str] = None,
    base: Optional[str] = None,
) -> Any:
    """공유 서버 {base}{path} 로 위임하고 성공 본문(parsed JSON)을 반환.

    - base: 호출자가 미리 잡은 서버 주소로 보낼 때(텔레메트리 결과 지문 정산 — 기록할 주소와 실제로
      보낸 주소가 같아야 한다). 없으면 지금 설정된 주소.

    - 토큰이 없고 require_token 이면 401(로그인 유도).
    - 서버가 비-2xx 면 그 status·detail 을 그대로 HTTPException 으로 재발생.
    - 연결 실패는 502.
    - raw_query: 원 요청의 쿼리스트링을 그대로 붙일 때(다중값 colors/tags 보존). params 보다 우선.
    """
    with active_account.transition_lock:
        server, tok = base_url(), token()
        elevated = elevation_token() if use_super_admin else None
        if base and base.rstrip("/") != server.rstrip("/"):
            raise HTTPException(409, "공유 서버 연결이 바뀌었습니다")
    if require_token and not tok:
        raise HTTPException(status_code=401, detail="공유 서버 로그인이 필요합니다")

    qs = ("?" + raw_query) if raw_query else _qs(params)
    url = (base or server) + path + qs
    review_options = (
        {"required_review_filter": required_review_filter}
        if required_review_filter is not None else {}
    )
    status, parsed = raw_request(
        method,
        url,
        token=tok,
        body=body,
        timeout=timeout,
        mutation_origin=_REQUEST_MUTATION_ORIGIN.get(),
        super_token=elevated,
        **review_options,
    )
    if 200 <= status < 300:
        if required_review_filter is not None and (
            not isinstance(parsed, list) or any(
                not isinstance(row, dict) or not isinstance(row.get("is_held"), bool)
                for row in parsed
            )
        ):
            raise HTTPException(
                status_code=409,
                detail="공유 서버의 보류 상태를 확인할 수 없습니다. 공유 서버를 업데이트해 주세요",
            )
        return parsed
    detail = parsed.get("detail") if isinstance(parsed, dict) and "detail" in parsed else parsed
    if status == 401:
        auth_state = _handle_auth_failure(_K_TOKEN, tok, path, server)
        if auth_state == AUTH_STATE_INVALID:
            detail = "공유 서버 로그인이 만료됐습니다(다시 로그인)"
        raise HTTPException(
            status_code=401,
            detail=detail,
            headers={AUTH_STATE_HEADER: auth_state},
        )
    raise HTTPException(status_code=status, detail=detail)


def proxy_get(
    path: str, request: Request, *, required_review_filter: Optional[str] = None,
) -> Any:
    """현재 GET 요청을 쿼리스트링 그대로 공유 서버에 위임하고 parsed JSON 반환.
    로컬우선 모델에서 'tab=team 목록'이나 '팀(서버) 항목 상세'를 조회할 때 핸들러가 호출한다."""
    review_options = (
        {"required_review_filter": required_review_filter}
        if required_review_filter is not None else {}
    )
    return proxy_json("GET", path, raw_query=request.url.query or None, **review_options)


def stream_download(
    path: str,
    dest_tmp: "os.PathLike[str] | str",
    *,
    max_bytes: int = 2 * 1024 * 1024 * 1024,
    timeout: int = 300,
) -> int:
    """서버 {base}{path} 의 응답 본문을 1MiB 청크로 dest_tmp 파일에 저장(save-finals 위임 다운로드).

    raw_request 는 본문 전체를 read() 하므로 대용량(영상 최종본)에 금지 — 이 헬퍼가 유일한
    스트리밍 경로다. 상한·Content-Length 대조·디스크 여유 확인·실패 시 부분파일 정리까지 책임.
    동기(blocking) — 호출측이 asyncio.to_thread 로 오프로딩한다. 반환: 저장한 바이트 수."""
    server, tok = _connection_pair()
    if not tok:
        raise HTTPException(status_code=401, detail="공유 서버 로그인이 필요합니다")
    # ★`identity` 를 **명시**한다(2026-09-12, C-14). 이 경로는 바이트를 그대로 파일에 쓰므로
    #  압축된 본문을 받으면 그대로 저장돼 파일이 깨진다. urllib 기본값도 identity 지만,
    #  나중에 누가 기본값을 바꿔도 여기는 안 바뀌게 못 박는다.
    req = urllib.request.Request(
        server + path,
        headers={"Authorization": f"Bearer {tok}", "Accept-Encoding": "identity"},
    )
    dest = os.fspath(dest_tmp)
    total = 0
    try:
        with _open(req, timeout=timeout) as r:
            expected = None
            try:
                cl = int(r.headers.get("Content-Length") or 0)
                expected = cl if cl > 0 else None
            except (TypeError, ValueError):
                expected = None
            if expected is not None and expected > max_bytes:
                raise HTTPException(status_code=413, detail="원본이 너무 큼(상한 초과)")
            # 디스크 여유 — 크기를 알 때만(모르면 상한 검사와 쓰기 실패 처리에 맡긴다).
            if expected is not None:
                try:
                    free = shutil.disk_usage(os.path.dirname(dest) or ".").free
                    if free < expected + 64 * 1024 * 1024:  # 64MB 여유 마진
                        raise HTTPException(status_code=507, detail="대상 디스크 공간 부족")
                except OSError:
                    pass  # UNC 등 조회 실패 — 쓰기 오류로 잡힌다
            with open(dest, "wb") as f:
                while True:
                    chunk = r.read(1024 * 1024)
                    if not chunk:
                        break
                    total += len(chunk)
                    if total > max_bytes:
                        raise HTTPException(status_code=413, detail="원본이 너무 큼(상한 초과)")
                    f.write(chunk)
            if expected is not None and total != expected:
                raise HTTPException(status_code=502, detail="다운로드 불완전(크기 불일치)")
        return total
    except HTTPException:
        _cleanup_file(dest)
        raise
    except urllib.error.HTTPError as e:
        _cleanup_file(dest)
        if e.code == 404:
            raise HTTPException(status_code=404, detail="서버에 원본이 없습니다")
        headers = None
        if e.code == 401:
            headers = {AUTH_STATE_HEADER: _handle_auth_failure(_K_TOKEN, tok, path, server)}
        raise HTTPException(
            status_code=e.code,
            detail=f"서버 다운로드 실패({e.code})",
            headers=headers,
        )
    except (urllib.error.URLError, TimeoutError, OSError) as e:
        _cleanup_file(dest)
        raise HTTPException(status_code=502, detail=f"공유 서버 다운로드 실패: {e}")


def proxy_bytes(path: str, *, max_bytes: int = 256 * 1024, timeout: int = 30) -> tuple[bytes, str]:
    """서버 {base}{path} 의 작은 바이트 응답(코멘트 그림 미리보기 등)을 메모리로 받는다 — 성공·오류 본문 모두 상한.

    stream_download 와 같은 헤더·인증 실패 규칙. 반환: (본문, Content-Type)."""
    server, tok = _connection_pair()
    if not tok:
        raise HTTPException(status_code=401, detail="공유 서버 로그인이 필요합니다")
    req = urllib.request.Request(
        server + path,
        headers={"Authorization": f"Bearer {tok}", "Accept-Encoding": "identity"},
    )
    try:
        with _open(req, timeout=timeout) as r:
            data = r.read(max_bytes + 1)
            if len(data) > max_bytes:
                raise HTTPException(status_code=502, detail="서버 응답이 너무 큼(상한 초과)")
            return data, r.headers.get("Content-Type") or "application/octet-stream"
    except HTTPException:
        raise
    except urllib.error.HTTPError as e:
        raw = e.read(4096) if hasattr(e, "read") else b""
        try:
            parsed = json.loads(raw.decode("utf-8")) if raw else None
        except (UnicodeDecodeError, ValueError):
            parsed = None
        detail = parsed.get("detail") if isinstance(parsed, dict) and "detail" in parsed else f"서버 응답 실패({e.code})"
        headers = None
        if e.code == 401:
            headers = {AUTH_STATE_HEADER: _handle_auth_failure(_K_TOKEN, tok, path, server)}
        raise HTTPException(status_code=e.code, detail=detail, headers=headers)
    except (urllib.error.URLError, TimeoutError, OSError) as e:
        raise HTTPException(status_code=502, detail=f"공유 서버 연결 실패: {e}")


def _cleanup_file(path: str) -> None:
    try:
        os.unlink(path)
    except OSError:
        pass


# ── 중앙 데이터-프록시 미들웨어 ──────────────────────────────────────────────
# 로컬 허브(위임 모드)에서 '데이터' 요청을 통째로 공유 서버로 중계한다. 라우터 40여 개를 개별
# 수정하지 않고 한 곳에서 처리 — 로컬-전용(파일 I/O·CLI·에이전트연결·실행큐)만 allow-list 로
# 빼고 나머지 /api/* 는 전부 서버로 보낸다. 서버 본체(AUTH on)·미로그인 허브는 통과(자기 처리).

# 로컬에서 직접 처리해야 하는 경로 — 이 PC 의 자원(디스크·CLI·에이전트·실행)에 의존.
_LOCAL_PREFIXES = (
    "/api/admin/hf-org-usage",  # Server-PC administration; a local hub returns its own 404.
    "/api/slack/link",  # Explicit account-pinned relay, never generic forwarding.
    "/api/admin/slack",  # Server console only.
    "/api/open/",  # This PC's navigation/claim/ack.
    "/api/local-asset-sync/",  # 로컬 불변 파일·영속 전송 대기열
    "/api/asset-sync/files/",  # 로컬 검증 캐시 우선, 서버 원본은 제한 스트리밍
    "/api/asset-sync/uploads/",  # 전송 작업자가 원격으로 직접 스트리밍; 로컬 중계는 본문 버퍼 전 거절
    "/api/assets/",        # 파일 I/O(트리/파일/썸/업로드/zip/reveal/마운트) — assets.py 가 메타만 자체 프록시
    "/api/gen-requests",   # 로컬 실행 큐(에이전트가 폴링해 자기 CLI 로 실행)
    "/api/mcp/",          # 로컬 MCP 연결·계획은 공유 서버에 위임하지 않는다
    "/api/agent/",         # 에이전트 롱폴·상태·다운로드(이 허브에 붙음)
    "/api/agent-chat/",    # Ask Agent 칸 — 이 PC 의 Claude Code·Codex 실행과 칸 기록(서버 위임 금지 — 빠지면 공유 서버로 새어 나간다)
    "/api/models",         # CLI 모델 목록·params
    "/api/voices",         # CLI 목소리 목록·상세(모델 목록과 같은 이 PC 의 CLI)
    "/api/comfy",          # ComfyUI 연결·파싱·실행(이 PC 의 로컬/Cloud 자원 — 서버 위임 금지)
    "/api/resolve/",       # Render 원본·@davinci 기록 저장 및 Resolve 제어(이 PC 디스크/앱 대상)
    "/api/release-update/",  # 작업자 설치본·프로세스를 교체하는 이 PC 전용 업데이트
    "/api/mvboard/",  # MV Board 설치·실행은 이 PC에서만 처리한다
    "/api/console/",       # 서버 콘솔 패널(버전·CLI 경로·에이전트/허브 로그) — 이 PC 정보라 서버 위임 금지
    "/api/workspaces",     # CLI 워크스페이스
    "/api/stamp/",         # 끌어다 놓은 로컬 파일의 각인 읽기 — 파일이 이 PC 에 있으므로 로컬 처리
    "/api/shared-server/", # 공유 서버 로그인/토큰/주소(이 허브의 로컬 설정)
    "/api/share/intents/",  # 늦은 공유·최종 요청의 원장 상태(이 허브의 원장 — 서버에는 없다, Jay 결정 10A)
    "/api/registry-helper/",  # 에셋 대장 도우미 훑기 — 이 PC 가 NAS 를 읽어 서버에 올린다(서버 위임 금지)
    # 서버 백업 복사 위치 — 로컬 허브에서 직접 경로를 자동 중계하면 저장된 관리자 토큰이 붙어 출처 검사를 건너뛴다(Codex P1).
    # 로컬은 이 경로를 자기가 받아 '해당 없음/404' 로 끝내고, 중계는 출처·계정 고정을 거치는 /api/shared-server/backup-replica 로만.
    "/api/admin/backup-replica",
    "/api/admin/account-cleanup",  # 서버 관리 창 전용 — 허브는 저장된 관리자 토큰으로 중계하지 않고 자기 404 로 끝낸다
    "/api/admin/comfy-team-key",   # 서버 관리 창 전용(팀 Comfy 키 등록) — 위와 같다
    "/api/team/comfy-key",         # 팀 키 받아 가기 — 허브 백엔드만 서버에 직접 묻는다. 브라우저 요청을 중계하면 허브 주소를 부르는 누구나 키를 받는다
    # ── 로컬 우선: 내 작업 데이터는 로컬 DB가 정답. 핸들러가 tab=team/팀항목일 때만 서버로 위임.
    "/api/generations",    # 목록·상세·히스토리·코멘트·태그·컬러·소스·발행 등(내 것=로컬, 팀=핸들러가 프록시)
    "/api/generation-comments/",  # by-id 코멘트 수정/삭제/seen — 핸들러(_comment_local)가 비공개=로컬·공유=서버로 재분기.
                                  #   (프리픽스에서 빠지면 미들웨어가 먼저 서버로 보내 비공개 로컬 댓글 편집·seen 이 유실됨)
    "/api/creators",       # 생성자 목록(my=로컬, team=핸들러 프록시)
    "/api/sources",        # 내 소스 라이브러리(로컬)
    "/api/tags",           # 태그 삭제(개인 로컬 메타 — 읽기가 로컬이라 삭제도 로컬이어야 정합)
    "/api/auto-tags",      # 전역 태그(계정별 owner_uid, 로컬)
    "/api/trash",          # 내 휴지통(로컬)
    "/api/scenes",         # 캔버스 씬 DB 백업(개인 편집물 — 로컬 DB 미러. 서버 전송 금지)
    "/api/edit-docs",      # 개인 타임라인 백업·복구도 이 계정의 로컬 DB에서 처리
    # 편집 공유는 공유 서버가 권위지만 일반 중계(_forward)에 맡기지 않는다 — 핸들러가 출처·화면 계정 대조·연결 고정 뒤 직접 중계하고,
    #  서버에 로그인하지 않았으면 409(로컬 DB 에 저장하지 않는다). routers/edit_shares.
    "/api/edit-shares",
    "/api/scene-keeps",  # 명시적 보관: 출처·계정을 핸들러에서 고정한 뒤 중계
    "/api/clean-feed",     # 편집 탭 클린 피드 전용 창 — 이 PC 의 창·프로세스(서버 위임 금지). routers/clean_feed
    "/api/app-windows/",   # 별도 창(Assets·관리)을 앱 창 위로 — 이 PC 의 창(서버 위임 금지). routers/app_windows
    "/api/generation-views",  # 내가 마지막으로 본 생성물(개인 표시 — 로컬 DB. 팀 항목은 기록 안 함)
    "/api/db/",            # 내 로컬 DB 내보내기/가져오기(교차 PC 연속성, 서버 무관)
    "/api/ingest",         # 에이전트→내 로컬 DB 동기화(generate list·mcp·known-jobs). 팀크레딧만 서버로 전달
    "/api/projects",       # 목록=하이브리드(서버 정의+로컬 카운트)·assign=로컬, 생성/역할 등 관리는 핸들러가 프록시
    "/api/manage/project-folders",  # PM 폴더 트리만 로컬(이 PC/테스트 DB 기준). 나머지 manage(작업·일정·크레딧·통계)는 팀 공유라 서버로 프록시.
)
_LOCAL_EXACT = frozenset(
    {
        "/api/board/original",  # Board 전용 열쇠는 이 허브에서만 검사한다.
        "/api/manage/local-task-previews",  # 본인 미공유 컷 — 원격 폴백 금지
        "/api/health",
        "/api/ready",         # 이 허브의 준비 상태 — 업데이터가 설치 확인에 쓴다(서버 것이 아니다)
        "/api/cli-check",     # 코드핀 vs 서버 버전 게이트 — 로컬 허브가 서버를 대신 조회해 대조(프록시 금지)
        "/api/cost",          # CLI 비용 추정
        "/api/account",       # CLI 계정 상태(워크스페이스/크레딧 원천)
        "/api/sync",          # CLI 수동 동기화
        "/api/sync-status",   # 로컬 텔레메트리 outbox 상태(이 허브 자기 상태 — 서버 위임 금지)
        "/api/media-thumb",   # 로컬 보관 미디어 썸네일
        "/api/media-picture",  # 영상의 그림 트랙 길이(편집 탭) — 썸네일과 같은 원천을 읽는다
        "/api/download",      # 원격 미디어 → attachment 스트리밍(이 PC 가 직접 받아 브라우저로)
        "/api/download/names",  # 다운로드 파일 이름 — 번호의 장부가 이 PC 가 보는 렌더 폴더에 있다(서버엔 디스크 없음)
        "/api/merge",         # View 타임라인 영상 병합(로컬 ffmpeg·디스크 작업 — 서버 위임 금지)
        "/api/publish-to-shared",  # 자체적으로 서버와 통신(이중 프록시 방지)
        "/api/publish-to-shared/folder",  # 폴더 공유 — 후보(내 미공유물)는 로컬 DB 에만 있다. 서버로 넘기면 0건(코덱스 P1)
        "/api/backups",
        "/api/backup",
        "/api/facets",     # 필터 facet(컬러/태그/생성자) — my=로컬, team=핸들러 프록시
        "/api/cache-all",  # 전 generation 소스·결과물을 이 PC 디스크로 byte-cache(출처 영속화) — 로컬 실행(서버 디스크 대상 아님)
        "/api/manage/save-finals/reveal",  # 저장 대장과 탐색기는 이 PC에 있다
        "/api/manage/save-finals/mirror",  # 미러도 이 PC 의 디스크를 옮긴다 — 이 경로만
        "/api/manage/save-finals/progress",  # 저장이 이 PC 에서 도므로 진행률도 이 PC 가 안다(서버엔 없다)
        "/api/manage/save-finals/cancel",  # 그 저장을 멈추는 것도 이 PC
        "/api/manage/save-finals/compare",  # 비교도 이 PC 의 디스크를 본다 — 이 경로만(접두를 통째로 로컬로 돌리면 targets·content 위임이 깨진다)
        "/api/manage/save-finals",  # 완료본을 이 PC 렌더 폴더(Z:\…)에 저장 — 반드시 로컬 실행(서버엔 디스크 없음)
        # ★ /api/auth/config 만 로컬(게이트가 auth_enabled 로 ServerLoginScreen 판정).
        #   나머지 /api/auth/*(accounts·me·global-roles·status·password 등)는 서버 계정을
        #   다루므로 프록시 — 안 그러면 관리자탭이 빈 로컬 계정을 조회한다.
        "/api/auth/config",
    }
)


_NEVER_PROXY = frozenset({"/api/health", "/api/ready"})  # 위임 판정조차 하지 않는 자기 점검


def is_local_path(path: str) -> bool:
    """이 경로를 로컬에서 처리해야 하나(=프록시하면 안 되나)?"""
    if not path.startswith("/api/"):
        return True  # SPA·/media·/ws·정적 — 전부 로컬
    if path in _LOCAL_EXACT:
        return True
    return path.startswith(_LOCAL_PREFIXES)


_relay_pools = {}
_relay_pool_lock = threading.Lock()


def _relay_executor(*, stream=False):
    # 느린 영상의 연결·읽기가 일반 API의 작업자까지 점유하지 않게 한다.
    name = "proxy-relay-stream" if stream else "proxy-relay"
    with _relay_pool_lock:
        if name not in _relay_pools:
            _relay_pools[name] = ThreadPoolExecutor(thread_name_prefix=name)
        return _relay_pools[name]


def stop_relay_executor():
    with _relay_pool_lock:
        pools = list(_relay_pools.values())
        _relay_pools.clear()
    for pool in pools:
        pool.shutdown(wait=True, cancel_futures=True)


async def _relay_io(func, *args, stream=False):
    # to_thread처럼 취소된 대기열의 요청은 전송하지 않고 요청별 문맥을 전달한다.
    return await asyncio.get_running_loop().run_in_executor(
        _relay_executor(stream=stream), copy_context().run, func, *args
    )


async def _forward(request: Request) -> Response:
    """원 요청(메서드·경로·쿼리·바디)을 공유 서버로 그대로 중계하고 응답을 verbatim 반환."""
    server, tok = _PINNED_CONNECTION.get() or await asyncio.to_thread(_connection_pair)
    try:
        body = await request.body()
    except ClientDisconnect:
        return Response(status_code=499)  # 창이 닫혀 본문이 덜 왔다 — 보내지 않는다. 받을 쪽이 없어 응답은 버려진다
    qs = request.url.query
    # ★raw_path(퍼센트 인코딩 원본)를 쓴다. request.url.path 는 디코딩돼서 한글 태그 등이
    # 그대로 들어가면 urllib 이 URL 을 ascii 로 인코딩하다 터진다(태그 삭제 500의 원인).
    raw = request.scope.get("raw_path")
    path = raw.decode("latin-1") if raw else request.url.path
    method = request.method
    ctype = request.headers.get("content-type")
    client_id = request.headers.get(CLIENT_ID_HEADER)
    mutation_id = request.headers.get(MUTATION_ID_HEADER)
    # 조건부·압축 머리글을 오가게 한다 — 서버 작업 표의 304·gzip 이 허브 사용자에게도 듣는다(2026-11-07 2-6).
    # 본문은 바이트 그대로 돌려주므로 압축 본문은 Content-Encoding 과 함께 브라우저가 푼다.
    passed = {name: request.headers.get(name) for name in ("If-None-Match", "Accept-Encoding")}
    relayed: dict[str, str] = {}
    # 일반 API는 항상 현재 로그인 계정으로 수행한다. 슈퍼 관리자 토큰은 일반 로그인 토큰을
    # 대체하지 않으며 workspace 전용 명시 경로에서만 별도 헤더로 전달한다.

    def _relay(headers) -> None:
        for name in ("ETag", "Cache-Control", "Vary", "Content-Encoding"):
            value = headers.get(name) if headers else None
            if value:
                relayed[name] = value

    def _do() -> tuple[int, bytes, str]:
        url = server + path + (("?" + qs) if qs else "")
        req = urllib.request.Request(url, data=body if body else None, method=method)
        req.add_header(HUB_RELAY_HEADER, "1")
        if ctype:
            req.add_header("Content-Type", ctype)
        if client_id:
            req.add_header(CLIENT_ID_HEADER, client_id)
        if mutation_id:
            req.add_header(MUTATION_ID_HEADER, mutation_id)
        for name, value in passed.items():
            if value:
                req.add_header(name, value)
        if tok:
            req.add_header("Authorization", f"Bearer {tok}")
        # 머리글은 본문을 다 읽은 뒤에만 옮긴다 — 읽다 실패해 평문 502 를 만들 때 gzip 머리글이 남으면 브라우저가 못 푼다.
        try:
            with _open(req, timeout=120) as r:
                data = r.read()
                _relay(r.headers)
                return r.status, data, (r.headers.get_content_type() or "application/json")
        except urllib.error.HTTPError as e:
            ct = e.headers.get_content_type() if e.headers else "application/json"
            data = e.read()
            _relay(e.headers)  # 304 도 여기로 온다 — ETag 를 같이 돌려줘야 브라우저가 캐시를 쓴다
            return e.code, data, (ct or "application/json")
        except (urllib.error.URLError, TimeoutError, OSError) as e:
            relayed.clear()
            payload = json.dumps({"detail": f"공유 서버 연결 실패: {e}"}).encode()
            return 502, payload, "application/json"

    status, raw, resp_ctype = await _relay_io(_do)
    auth_state = None
    if status == 401:
        auth_state = await _relay_io(
            _handle_auth_failure,
            _K_TOKEN,
            tok,
            request.url.path,
            server,
        )
    response = Response(content=raw, status_code=status, media_type=resp_ctype, headers=relayed)
    if auth_state:
        response.headers[AUTH_STATE_HEADER] = auth_state
    domains = notification_domains(method, request.url.path, status)
    if domains:
        # 위임 성공한 쓰기 → 원격 서버의 WS와 별개로 이 로컬 허브의 창에도 즉시 알린다.
        try:
            from ..ws import manager

            origin = parse_mutation_origin(client_id, mutation_id)
            if DOMAIN_LIBRARY in domains:
                manager.notify_mutation(origin=origin)
            if DOMAIN_ASSETS in domains:
                manager.notify_domain("assets_changed", origin)
            if DOMAIN_MANAGE in domains:
                manager.notify_domain("manage_changed", origin)
            if origin:
                response.headers[MUTATION_ID_HEADER] = origin[1]
                response.headers[MUTATION_DOMAINS_HEADER] = ",".join(domains)
        except Exception:  # noqa: BLE001
            pass
    return response


# 대용량 바이트 경로 — 일반 _forward 는 응답 전체를 r.read() 로 메모리에 올리므로(영상 최종본
# GET 한 방에 수 GB), 이 접두사는 청크 스트리밍 중계로 우회한다(코덱스 P1).
_STREAM_PREFIX = "/api/manage/save-finals/content/"

# 공유 서버가 원본을 보존하면 generation의 file_path가 서버 기준 `/media/...`로 바뀐다.
# 작업자 PC에도 같은 URL이 있지만 파일 자체는 없을 수 있으므로, 그때만 인증된 공유 서버로
# 중계한다. 로컬 파일이 있으면 기존 로컬 우선 동작을 그대로 유지한다.
_MEDIA_PREFIX = "/media/"


def _local_media_target(path: str) -> Optional[Path]:
    """안전한 `/media/...` 경로면 이 PC의 대상 경로, 아니면 None."""
    if not isinstance(path, str) or not path.startswith(_MEDIA_PREFIX):
        return None
    rel = urllib.parse.unquote(path.removeprefix(_MEDIA_PREFIX))
    return safe_join(MEDIA_DIR, rel)


def _needs_shared_media_fallback(request: Request) -> bool:
    """로컬에 없는 서버 보존 미디어/썸네일만 공유 서버 중계 대상으로 판정한다."""
    if request.method not in ("GET", "HEAD"):
        return False
    path = request.url.path
    media_path: Optional[str] = None
    if path.startswith(_MEDIA_PREFIX):
        media_path = path
    elif path in ("/api/media-thumb", "/api/media-picture"):
        src = request.query_params.get("src")
        if isinstance(src, str) and src.startswith(_MEDIA_PREFIX):
            media_path = src
    if not media_path:
        return False
    target = _local_media_target(media_path)
    return target is not None and not target.is_file()


async def _forward_stream(request: Request) -> Response:
    """GET/HEAD 스트리밍 중계 — 서버 응답을 1MiB 청크로 그대로 흘려보낸다(허브 메모리 상주 없음).
    본문도 전용 풀에서 읽어 AnyIO의 동기 라우터 스레드를 점유하지 않는다."""
    from fastapi.responses import StreamingResponse

    raw = request.scope.get("raw_path")
    path = raw.decode("latin-1") if raw else request.url.path
    qs = request.url.query
    # 설정 DB 읽기는 스레드에서 — DB 유지보수 대기에 걸려도 이벤트 루프가 서지 않게(2026-11-07 2-13).
    base, tok = _PINNED_CONNECTION.get() or await asyncio.to_thread(_connection_pair)
    url = base + path + (("?" + qs) if qs else "")
    req = urllib.request.Request(url, method=request.method)
    if tok:
        req.add_header("Authorization", f"Bearer {tok}")
    # 영상 탐색(seek)은 브라우저가 Range 요청으로 수행한다. 이 헤더를 버리면 매번 원본 전체를
    # 처음부터 받아 재생이 끊기므로 조건부 캐시 헤더와 함께 서버까지 그대로 전달한다.
    for name in ("Range", "If-Range", "If-None-Match", "If-Modified-Since"):
        value = request.headers.get(name)
        if value:
            req.add_header(name, value)
    # ★브라우저의 `Accept-Encoding` 은 **복사하지 않는다**(2026-09-12, C-14). 이 경로는 응답
    #  바이트를 그대로 되돌려주므로, 압축된 본문을 받으면 `Content-Range`·길이와 어긋난다.
    req.add_header("Accept-Encoding", "identity")

    def _response_headers(source) -> dict[str, str]:
        headers: dict[str, str] = {}
        if not source:
            return headers
        for name in (
            "Content-Length",
            "Content-Range",
            "Accept-Ranges",
            "Cache-Control",
            "ETag",
            "Last-Modified",
            "Content-Disposition",
        ):
            value = source.get(name)
            if value:
                headers[name] = value
        return headers

    try:
        upstream = await _relay_io(lambda: _open(req, timeout=300), stream=True)
    except urllib.error.HTTPError as e:
        ct = e.headers.get_content_type() if e.headers else "application/json"
        # 오류 본문 e.read() 는 소켓 동기 읽기(timeout 300초) — 헤더 뒤 본문이 늦게 오면 이 허브의
        # 이벤트 루프가 서서 API·WS·롱폴이 함께 지연된다(코덱스 레인A P2-3). 읽기만 스레드로.
        try:
            body = await to_thread_non_abandon(e.read, executor=_relay_executor(stream=True)) if request.method != "HEAD" else b""
        finally:
            e.close()
        response = Response(
            content=body,
            status_code=e.code,
            media_type=ct or "application/json",
            headers=_response_headers(e.headers),
        )
        if e.code == 401:
            response.headers[AUTH_STATE_HEADER] = await _relay_io(
                _handle_auth_failure, _K_TOKEN, tok, request.url.path, base, stream=True
            )
        return response
    except (urllib.error.URLError, TimeoutError, OSError) as e:
        return Response(
            content=json.dumps({"detail": f"공유 서버 연결 실패: {e}"}).encode(),
            status_code=502,
            media_type="application/json",
        )

    async def _iter():
        try:
            while True:
                chunk = await to_thread_non_abandon(upstream.read, 1024 * 1024, executor=_relay_executor(stream=True))
                if not chunk:
                    break
                yield chunk
        finally:
            upstream.close()

    headers = _response_headers(upstream.headers)
    media_type = upstream.headers.get_content_type() or "application/octet-stream"
    if request.method == "HEAD":
        upstream.close()
        return Response(
            status_code=upstream.status,
            media_type=media_type,
            headers=headers,
        )
    return StreamingResponse(_iter(), status_code=upstream.status, media_type=media_type, headers=headers)


def _relay_connection(request):
    path = request.url.path
    # FastAPI가 본문을 읽은 뒤 직접 중계하는 쓰기. 로컬 판정·미러도 같은 계정이어야 한다.
    router_write = request.method in ("POST", "PUT", "PATCH", "DELETE") and path.startswith((
        "/api/projects", "/api/assets/comments", "/api/generations/", "/api/generation-comments/",
        "/api/shared-server/backup-replica",
    ))
    local = not router_write and is_local_path(path)
    before = None
    if not local and request.method not in ("GET", "HEAD", "OPTIONS"):
        # proxying()으로 토큰만 먼저 읽으면 다음 조회 직전에 계정이 바뀔 수 있다.
        # 첫 조회에서 주소·토큰을 함께 잡고 같은 토큰으로 위임 여부도 판단한다.
        if not is_worker_hub():
            return None, None
        before = _stored_connection()
        if not before[1]:
            return None, None
    elif not proxying() or local:
        return None, None
    with active_account.transition_lock:
        connection = _connection_pair() if proxying() else None
        if before is not None and before != connection:
            raise HTTPException(409, "계정이나 서버 연결이 바뀌어 보내지 않았습니다. 다시 시도하세요")
        if connection is None:
            return None, None
        return connection, active_account.capture_account_pin() if router_write else None


async def data_proxy_middleware(request: Request, call_next):
    """위임 모드 + 데이터 경로면 서버로 중계, 아니면 로컬 처리."""
    context_token = _REQUEST_MUTATION_ORIGIN.set(
        parse_mutation_origin(
            request.headers.get(CLIENT_ID_HEADER),
            request.headers.get(MUTATION_ID_HEADER),
        )
    )
    try:
        if request.method == "POST" and request.url.path in {
            "/api/assets/native-drag-generations", "/api/assets/native-drag",
        }:
            return await call_next(request)
        # 생존·준비 점검은 이 PC 허브 자신의 상태다 — 위임 판정(DB 토큰 조회)보다 먼저 로컬로 보낸다.
        # 업데이터가 설치 뒤 /api/ready 를 2초 제한으로 묻는데, 서버로 중계되면 서버가 꺼졌거나 느릴 때
        # 새 판이 멀쩡히 떠도 '업데이트 실패'가 됐다(2026-10-03). 유지보수 중에도 maintenance 응답에 닿는다.
        if request.url.path in _NEVER_PROXY:
            return await call_next(request)
        # ★위임 여부 판정을 **스레드에서** 한다(2026-09-12). `proxying()` 은 설정을 DB 에서
        #  읽는데, 그 경로가 유지보수 게이트(`db.py` 의 `_enter_connection_context`)에 닿는다.
        #  거기 `_pool_condition.wait()` 는 **시한 없는 동기 대기**라, DB 복원·이관 중이면
        #  이 요청만이 아니라 **이벤트 루프 위의 모든 요청이 선다**(코덱스 지적).
        #  정상 조회는 실측 0.189ms 로 싸다 — 여기서 옮기는 것은 그 비용 때문이 아니라
        #  **막히는 동안 서버가 응답을 이어 가게** 하기 위해서다.
        #  ★서버 본체(AUTH on)는 `proxying()` 이 DB 를 보기 전에 짧게 끝난다 — 이 스레드 왕복은
        #   사실상 로컬 허브에서만 일어난다.
        path = request.url.path
        if path.startswith(_MEDIA_PREFIX) or path in ("/api/media-thumb", "/api/media-picture"):
            # 로컬 파일은 전환 잠금을 기다리지 않는다. 서버 보존본만 스트림에서 연결을 잡는다.
            if await asyncio.to_thread(lambda: proxying() and _needs_shared_media_fallback(request)):
                return await _forward_stream(request)
            return await call_next(request)
        try:
            connection, account_pin = await asyncio.to_thread(_relay_connection, request)
        except HTTPException as exc:
            return Response(content=json.dumps({"detail": exc.detail}).encode(),
                            status_code=exc.status_code, media_type="application/json")
        if account_pin is not None:
            with active_account.pinned_account_scope(account_pin), pinned_connection(connection):
                return await call_next(request)
        if connection:
            if not is_local_path(request.url.path):
                if request.method in ("GET", "HEAD") and request.url.path.startswith(_STREAM_PREFIX):
                    with pinned_connection(connection):
                        return await _forward_stream(request)
                if request.method not in ("GET", "HEAD", "OPTIONS"):
                    # 쓰기는 저장 토큰을 붙여 중계하므로, 다른 사이트 페이지가 보낸 단순 POST(CSRF)를 여기서 막는다
                    # (2026-10-02 Codex main 검토 P1 — 본문 없는 관리자 POST 가 닿았다). 통과: 같은 출처 앱 화면·
                    # Origin 없는 비브라우저·같은 호스트에서 포트만 다른 화면(127.0.0.1:8188 → 127.0.0.1). 이름을 섞은
                    # localhost ↔ 127.0.0.1 은 브라우저가 cross-site 로 붙여 막힌다. 이 PC 이름 확인이 DNS 를 탈 수 있어
                    # 스레드에서 검사한다. 미들웨어라 HTTPException 대신 응답으로 돌려준다.
                    try:
                        await asyncio.to_thread(
                            require_local_browser_context, request, "다른 사이트에서 온 요청은 공유 서버로 중계하지 않습니다"
                        )
                    except HTTPException as exc:
                        return Response(
                            content=json.dumps({"detail": exc.detail}).encode(),
                            status_code=exc.status_code,
                            media_type="application/json",
                        )
                with pinned_connection(connection):
                    return await _forward(request)
        return await call_next(request)
    finally:
        _REQUEST_MUTATION_ORIGIN.reset(context_token)
