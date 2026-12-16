"""공유 서버 연결 정보(설정 키·기본 주소·조회 함수)의 단일 출처.

_proxy(프록시 호출)·publish(로그인/발행)·worker_backup(백업 업로드)이 같은
키·기본 주소·후행 슬래시 규칙을 제각각 정의하다 드리프트하는 것을 막는다.
라우터에 의존하지 않는 leaf 모듈 — repo 설정만 읽는다.

계약:
- 기본 주소는 **import 시점**의 CONTENT_HUB_SHARED_URL 환경변수로 확정된다
  (프로세스 수명 동안 고정 — 런타임 env 변경은 반영하지 않는다).
- base_url()·token()·elevation_token()은 **호출 시점**의 활성 계정 DB 설정을
  읽는다(로그인·계정 전환이 즉시 반영).
- base_url()은 항상 후행 슬래시를 제거해 반환한다. 빈 문자열 설정은 기본
  주소로 폴백한다(공백만 있는 설정 문자열은 종전대로 그대로 쓴다).
"""

from __future__ import annotations

import json
import os
from contextvars import ContextVar
from typing import Any, Optional
from urllib.parse import urlsplit

from .. import repo
from ..config import AUTH_ENABLED
from ..shared_server_config import DEFAULT_SHARED_URL, K_URL

# 로컬 계정 자동 연결만 생략하는 중계 표식이며 인증 증명이 아니다.
HUB_RELAY_HEADER = "X-MVHub-Relayed"

# app_setting 키 — 로컬 허브가 기억하는 공유 서버 연결 정보(이 PC 로컬 DB 에만 저장).
# 최근에 쓴 공유 서버 주소 목록(JSON 배열, 최신순). 서버 이사·IP 변경으로 로그인 화면에
# 갇혔을 때 되돌아갈 후보를 보여주는 '탈출구'용 — 주소만 담는다(토큰·이메일 금지).
K_URL_HISTORY = "shared_server_url_history"
URL_HISTORY_MAX = 5
# 이 PC 가 이미 '수락'한 서버 이사 공지 — {"revision": N, "url": "..."} JSON.
# 주소와 번호만 담는다(토큰·이메일 금지 — K_URL 과 같은 수준의 무해한 값).
K_RELOCATION_SEEN = "shared_server_relocation_seen"
# 이 PC 가 마지막으로 **발행한** 이사 공지 번호(정수 문자열).
# ★공지 파일을 지우면 다음 발행이 1 부터 다시 시작해, 이미 더 높은 번호를 받아들인 PC 들이
# 새 공지를 조용히 무시한다(리더가 '지난 번호'로 판정하기 때문). 발행할 때 파일의 번호와
# 이 값 중 큰 쪽 +1 을 쓰면, 파일이 사라져도 번호가 되감기지 않는다.
K_RELOCATION_PUBLISHED = "shared_server_relocation_published"
# 공유 '서버'의 표시 이름(관리자가 주소와 함께 등록) — 작업자 화면엔 주소 대신 이 이름이 뜬다.
# ★로그인한 '사람'의 표시 이름 키(shared_server_name, publish 소유)와 다른 키다. 그 키는
# db_scrub.SESSION_KEYS 라 로그아웃·백업 정제에서 지워지는데, 서버 이름은 로그아웃한
# 로그인 화면에서야말로 필요하다. 두 값을 한 키에 겹치면 서로를 덮어 쓴다.
K_SERVER_NAME = "shared_server_display_name"
SERVER_NAME_MAX = 64
K_TOKEN = "shared_server_token"
# 10분 슈퍼 관리자 workspace 전용 토큰 — 일반 로그인과 분리하며 로그아웃·계정전환 시 해제.
K_ELEV_TOKEN = "shared_server_elev_token"
K_ELEV_EXPIRES = "shared_server_elev_expires"

# 팀이 한 번 정해 배포하는 기본 주소(env 로 덮어쓰기). 2026-10-02 서버 이사로 .199 → .171 — 이미 주소를 저장한 PC 는
# 관리자 창 [팀에 공지](docs/SERVER_RELOCATION.md)로 옮기고, 이 값은 저장값이 없는 PC·새 설치의 첫 주소다.


def base_url() -> str:
    return (repo.get_setting(K_URL) or DEFAULT_SHARED_URL).rstrip("/")


def stored_connection() -> tuple[str, Optional[str]]:
    """Read the stored pair freshly; a request's pinned connection is not a recheck."""
    values = repo.get_settings((K_URL, K_TOKEN))
    return (values[K_URL] or DEFAULT_SHARED_URL).rstrip("/"), values[K_TOKEN]


def _shared_server_key(url: str) -> Optional[tuple[str, int, str]]:
    url = (url or "").strip()
    if any(character.isspace() or ord(character) < 32 for character in url):
        return None
    try:
        parts = urlsplit(url)
        if (parts.scheme not in ("http", "https") or not parts.hostname
                or parts.username is not None or parts.password is not None
                or parts.query or parts.fragment):
            return None
        port = parts.port
        if port == 0:
            return None
        return (parts.hostname.lower(), port if port is not None else
                (80 if parts.scheme == "http" else 443), parts.path.rstrip("/"))
    except ValueError:
        return None


def same_shared_server(left: str, right: str) -> bool:
    """전송 스킴만 바뀐 재입력이 기존 DB 신원을 바꾸지 않게 한다."""
    left, right = (left or "").strip().rstrip("/"), (right or "").strip().rstrip("/")
    if left == right:
        return True  # 기존 주소가 새 검증에 맞지 않아도 동일 주소를 이전으로 만들지 않는다.
    key = _shared_server_key(left)
    return key is not None and key == _shared_server_key(right)


def token() -> Optional[str]:
    return repo.get_setting(K_TOKEN)


def elevation_token() -> Optional[str]:
    return repo.get_setting(K_ELEV_TOKEN)


# 요청 하나가 붙잡은 (주소, 토큰) — routers/_proxy.pinned_connection 이 세운다. 서비스도 같은 고정을 보게 여기 둔다.
PINNED_CONNECTION: ContextVar[Optional[tuple[str, str]]] = ContextVar("pinned_proxy_connection", default=None)


def pinned_base_url() -> str:
    """고정 연결이 있으면 그 주소, 없으면 저장된 주소(routers/_proxy.base_url 과 같은 규칙)."""
    pin = PINNED_CONNECTION.get()
    return pin[0] if pin else base_url()


def is_shared_team_server() -> bool:
    """이 프로세스가 '공유 팀 서버 본체'인가 — AUTH 켜짐 + 격리(NO_PROXY) 아님.

    비공개 데이터(비공개 코멘트 등)는 작성자의 로컬 DB 에만 존재해야 하므로, 여기가 True 면
    비공개 저장 요청을 거절한다. test_dev(AUTH+NO_PROXY 격리 단독 실행)는 로컬 허브를 겸하므로
    False — 격리 DB 에 비공개를 저장해도 팀에 새지 않는다(operational_health 의 런타임 판별과 동일)."""
    if os.environ.get("CONTENT_HUB_NO_PROXY", "").lower() in ("1", "true", "yes", "on"):
        return False
    return AUTH_ENABLED


def server_name() -> str:
    """이 PC 가 기억하는 공유 서버 표시 이름(없으면 빈 문자열 — 화면은 주소로 폴백)."""
    return (repo.get_setting(K_SERVER_NAME) or "").strip()


def normalize_server_name(raw: Optional[str]) -> str:
    """표시 이름 정규화 — 앞뒤 공백 제거, 제어문자 제거, 길이 상한. 빈 값은 빈 문자열.

    이름은 알림·로그인 화면 한 줄에 그대로 들어가므로 줄바꿈·제어문자를 남기지 않는다.
    """
    text = (raw or "").strip()
    return "".join(character for character in text if character >= " ")[:SERVER_NAME_MAX].strip()


def relocation_seen() -> dict[str, Any]:
    """이미 수락한 이사 공지 {"revision": int, "url": str}. 없거나 깨졌으면 빈 dict.

    깨진 값을 '수락한 적 없음'으로 읽는 쪽이 안전하다 — 공지를 못 본 척하는 것보다
    한 번 더 제안하는 쪽이 낫다(전환은 어차피 사용자가 확인한다).
    """
    raw = repo.get_setting(K_RELOCATION_SEEN)
    try:
        value = json.loads(raw) if raw else None
    except (ValueError, TypeError):
        return {}
    if not isinstance(value, dict):
        return {}
    revision = value.get("revision")
    if isinstance(revision, bool) or not isinstance(revision, int) or revision < 1:
        return {}
    url = value.get("url")
    return {"revision": revision, "url": url if isinstance(url, str) else ""}


def set_relocation_seen(revision: int, url: str) -> None:
    repo.set_setting(
        K_RELOCATION_SEEN, json.dumps({"revision": int(revision), "url": url}, ensure_ascii=False)
    )


def published_revision() -> int:
    """이 PC 가 마지막으로 발행한 공지 번호(없거나 깨졌으면 0 — '기억 없음').

    0 은 '하한선 없음'이라 발행이 종전처럼 파일 번호만 보고 계산한다. 깨진 값을 0 으로
    읽는 쪽이 안전하다 — 잘못된 하한으로 번호를 크게 건너뛰는 것보다 낫다.
    """
    raw = repo.get_setting(K_RELOCATION_PUBLISHED)
    try:
        value = int(str(raw or "").strip())
    except (TypeError, ValueError):
        return 0
    return value if value > 0 else 0


def set_published_revision(revision: int) -> None:
    """방금 발행한 번호를 기억한다(발행 성공 뒤에만 호출한다).

    발행 번호는 항상 '파일과 기억 중 큰 쪽 +1' 이라 이 값은 저절로 증가한다 —
    되감기 방어를 여기서 또 하지 않는다.
    """
    repo.set_setting(K_RELOCATION_PUBLISHED, str(int(revision)))
