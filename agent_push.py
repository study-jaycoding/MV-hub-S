#!/usr/bin/env python3
"""Content Hub — 로컬 push 에이전트.

각 팀원이 자기 PC에서 실행한다. 자기 힉스필드 CLI(로컬 로그인)로 생성한 결과물의
메타데이터만 공유 서버로 밀어 올린다. **힉스필드 토큰은 이 PC 밖으로 나가지 않는다.**

동작:
  1) 허브에 로그인(이메일/비밀번호) → 세션 토큰 획득(서버엔 힉스필드 토큰 안 보냄)
  2) 서버가 이미 가진 내 job_id 조회 → 새 것만 추림
  3) 로컬 `higgsfield generate list --json` 으로 내 생성물 읽기(내 CLI·내 계정)
  4) 새 잡 + 내 크레딧 상태를 서버 /api/ingest 로 POST
  서버는 이 결과물을 '내 계정' 작업으로 저장하고, 팀 전원이 공유 라이브러리에서 본다.

필요: 이 PC에 higgsfield CLI 설치 + `higgsfield auth login` 완료. Python 3.9+ (표준 라이브러리만).

예시:
  python agent_push.py --server http://127.0.0.1:8010 --email oz1@millionvolt.com
  python agent_push.py --server http://127.0.0.1:8010 --email oz1@millionvolt.com --watch 60
"""

from __future__ import annotations

import argparse
import contextlib
import ctypes
import getpass
import hashlib
import http.client
import io
import json
import math
import os
import random
import re
import shutil
import sqlite3
import struct
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
import webbrowser
import uuid
from collections import Counter, OrderedDict
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait as futures_wait
from ctypes import wintypes  # Windows 가 아니어도 import 은 된다 — 쓰는 곳은 os.name 으로 가린다
from datetime import datetime, timedelta, timezone
from threading import BoundedSemaphore, Event, Lock, RLock, Thread, local
from urllib.parse import quote, urlencode, urlparse


def _masked_password_input(prompt: str, *, _read_key=None, _stream=None) -> str:
    """비밀번호를 콘솔에 노출하지 않고 글자 수만 `*`로 표시한다.

    Windows의 일부 실행 환경에서 getpass가 일반 입력으로 폴백해 실제 문자를 표시하는 경우가
    있어, Windows에서는 키를 echo 없이 직접 읽는다. 주입 인자는 콘솔을 건드리지 않는 테스트용이다.
    """
    if os.name != "nt" and _read_key is None:
        return getpass.getpass(prompt)

    restore_console_mode = None
    if _read_key is None:
        import ctypes
        import msvcrt

        _read_key = msvcrt.getwch
        # 일부 CMD/호스트 조합에서 getwch 사용 중에도 콘솔 ECHO_INPUT이 남는 사례를 이중 차단한다.
        # 입력이 끝나면 원래 모드로 반드시 복구해 이후 일반 input()이 정상 동작하게 한다.
        kernel32 = ctypes.windll.kernel32
        stdin_handle = kernel32.GetStdHandle(-10)  # STD_INPUT_HANDLE
        mode = ctypes.c_ulong()
        if stdin_handle not in (0, -1) and kernel32.GetConsoleMode(stdin_handle, ctypes.byref(mode)):
            restore_console_mode = (kernel32, stdin_handle, mode.value)
            kernel32.SetConsoleMode(stdin_handle, mode.value & ~0x0004)  # ENABLE_ECHO_INPUT
    stream = _stream or sys.stdout
    chars: list[str] = []
    stream.write(prompt)
    stream.flush()
    try:
        while True:
            char = _read_key()
            if char in ("\r", "\n"):
                stream.write("\n")
                stream.flush()
                return "".join(chars)
            if char == "\x03":  # Ctrl+C
                stream.write("\n")
                stream.flush()
                raise KeyboardInterrupt
            if char == "\b":
                if chars:
                    chars.pop()
                    stream.write("\b \b")
                    stream.flush()
                continue
            if char in ("\x00", "\xe0"):  # 화살표·기능키의 2바이트 시퀀스
                _read_key()
                continue
            if not char or ord(char) < 32:
                continue
            chars.append(char)
            stream.write("*")
            stream.flush()
    finally:
        if restore_console_mode:
            kernel32, stdin_handle, original_mode = restore_console_mode
            kernel32.SetConsoleMode(stdin_handle, original_mode)


def _dominant_uid(jobs: list) -> str | None:
    """잡 목록 결과 URL의 user_<id> 중 최다 = 이 CLI 계정 본인의 힉스필드 uid."""
    c: Counter = Counter()
    for j in jobs:
        if not isinstance(j, dict):
            continue
        m = re.search(r"(user_[A-Za-z0-9]+)", j.get("result_url") or "")
        if m:
            c[m.group(1)] += 1
    return c.most_common(1)[0][0] if c else None


def _cli() -> str:
    found = shutil.which("higgsfield") or shutil.which("hf")
    if not found:
        sys.exit("[오류] higgsfield CLI 를 찾을 수 없습니다. 설치 후 `higgsfield auth login` 하세요.")
    return found


# ── Windows .CMD 셰임 우회 ─────────────────────────────────────────────
# npm 글로벌 CLI 는 `higgsfield.CMD`(배치)로 잡힌다. subprocess 가 이를 실행하면 cmd.exe 를 거치는데,
# cmd.exe 는 인자 안의 `<` `>` 를 리다이렉션으로 해석한다 → 프롬프트의 `<<<imageN>>>` 토큰이
# "<< was unexpected at this time." 로 깨진다. 셰임이 부르는 실제 `higgsfield.js` 를 찾아
# `node <js>` 로 직접 실행하면 cmd.exe 를 우회해 토큰이 그대로 전달된다.
def _shim_target_js(cmd_path):
    """`.cmd`/`.bat` 셰임이 실행하는 node .js 경로. 못 찾으면 None."""
    try:
        with open(cmd_path, "r", encoding="utf-8", errors="ignore") as fh:
            text = fh.read()
    except OSError:
        return None
    m = re.search(r'"([^"]*?\.js)"', text)
    if not m:
        return None
    dp0 = os.path.dirname(cmd_path)
    js = m.group(1).replace("%~dp0%", dp0).replace("%dp0%", dp0).replace("%~dp0", dp0)
    js = os.path.normpath(js)
    return js if os.path.exists(js) else None


_CLI_ARGV_CACHE = {}


def _cli_argv(cli):
    """subprocess 실행용 argv 접두 리스트. Windows .cmd/.bat 셰임이면 node+js 로 풀어 cmd.exe 를 우회."""
    cached = _CLI_ARGV_CACHE.get(cli)
    if cached is not None:
        return cached
    argv = [cli]
    if os.name == "nt" and cli.lower().endswith((".cmd", ".bat")):
        js = _shim_target_js(cli)
        if js:
            argv = [shutil.which("node") or "node", js]
    _CLI_ARGV_CACHE[cli] = argv
    return argv


def _parse_cli_json(stdout: str):
    """CLI stdout → 파싱값(실패 시 None). `--json` 단일 JSON 이면 그대로.
    `generate create --wait` 처럼 진행줄+최종 JSON 이 섞여 whole 파싱이 안 되면, 뒤에서부터
    마지막 JSON 을 복구한다(JSONL 이든 여러 줄 pretty-print 든). ★생성 결과 오인식 방지는
    호출측이 job.id 필수 검증을 담당 — 여기선 '파싱되는 JSON' 만 돌려준다."""
    s = stdout or ""
    if not s.strip():
        return None
    # 1) 정상 단일 JSON(배열 포함) — list/model get/upload/account status 등은 여기서 끝(영향 없음).
    try:
        return json.loads(s)
    except json.JSONDecodeError:
        pass
    # 2) JSONL/진행줄 — 뒤에서부터 한 줄씩 파싱해 마지막으로 성공하는 값을 채택.
    for line in reversed(s.splitlines()):
        t = line.strip()
        if t[:1] in ("{", "["):
            try:
                return json.loads(t)
            except json.JSONDecodeError:
                continue
    # 3) 여러 줄 pretty-print 최종 JSON — 줄머리가 여는 괄호인 위치에서 raw_decode(뒤→앞).
    dec = json.JSONDecoder()
    starts, pos = [], 0
    for line in s.splitlines(keepends=True):
        if line.lstrip()[:1] in ("{", "["):
            starts.append(pos + (len(line) - len(line.lstrip())))
        pos += len(line)
    for st in reversed(starts):
        try:
            return dec.raw_decode(s[st:])[0]
        except json.JSONDecodeError:
            continue
    return None


# exit 0 인데 --json 출력이 파싱 안 될 때의 오류 prefix. 복구(_extract_created_id)는 이 케이스에만
# 적용한다 — 진짜 CLI 실패 메시지("CLI 실패(...)") 안의 UUID 를 잘못 복구하지 않도록 게이트.
_PARSE_FAIL_PREFIX = "CLI JSON 파싱 실패(비-JSON 출력): "
_PARSE_FAIL_STDERR_PREFIX = "CLI JSON 파싱 실패(stderr): "  # stdout 이 비었다 — 진단용, 복구하지 않는다


def _as_text(v) -> str:
    """subprocess 출력(bytes|str|None)을 문자열로. TimeoutExpired.stdout 은 text 모드여도 bytes 로
    올 수 있어 방어적으로 디코드한다."""
    if v is None:
        return ""
    if isinstance(v, bytes):
        return v.decode("utf-8", "replace")
    return str(v)


# 타임아웃 오류 prefix. 이 뒤엔 '순수 CLI 출력'(우리 args 아님)만 담아, _extract_created_id 가 args 에 박힌
# 레퍼런스 업로드 UUID 가 아니라 진짜 잡 id 만 되찾게 한다. 파싱실패와 함께 '모호한 결말'로 취급한다.
_TIMEOUT_PREFIX = "CLI 타임아웃(부분출력): "
_TIMEOUT_STDERR_PREFIX = "CLI 타임아웃(stderr): "  # stdout 이 비었다 — 진단용, 복구하지 않는다
# 제출은 로컬 파일을 CLI 안에서 올린다 — 느린 회선의 큰 파일도 끝나게 둔다(200MB 를 약 0.9Mbps 로 올리는 시간). 넘기면 제출 확인으로 간다.
_SUBMIT_TIMEOUT_SECONDS = 1800


def _cli_diagnostic_body(error: str | None) -> str:
    """표시/캐시 판단 전용. 반환 오류 원문과 job_id 복구 계약은 변경하지 않는다."""
    body = (error or "")[:8192].split("제출 진단: ", 1)[-1]
    return re.split(r"\s*[—–]\s*cmd:", body, maxsplit=1)[0].strip()


def _cli_strip_error_prefix(value: str) -> str:
    return re.sub(r"^(?:(?:\[경고\]|CLI 실패:|Error:|오류:)\s*)+", "", value, flags=re.I).strip()


def _cli_error_message(error: str | None, *, for_cache: bool = False) -> str:
    body = _cli_diagnostic_body(error)
    if body.startswith(("CLI 타임아웃", "CLI JSON 파싱 실패")):
        return ""  # partial 출력의 사용자 데이터는 원인/캐시 근거로 쓰지 않는다.
    value = _cli_strip_error_prefix(body)
    if value.startswith(("{", "[")):
        try:
            parsed = json.loads(value)
        except (ValueError, TypeError):
            return ""
        if not isinstance(parsed, dict):
            return ""
        detail = parsed.get("error")
        record = detail if isinstance(detail, dict) else parsed
        message = detail if isinstance(detail, str) else record.get("message")
        if message is None:
            message = record.get("detail")
        value = message if isinstance(message, str) else ""
    lines = []
    for line in re.split(r"\r\n|[\n\r\u2028\u2029]", value):
        clean = _cli_strip_error_prefix(line.strip())
        if re.match(r"^(?:prompt|negative_prompt|display_prompt|request|body|args|command)\s*[:=]", clean, re.I):
            break
        if re.match(r"^(?:Traceback\b|at\s|File\s[\"'])", clean, re.I):
            if for_cache:
                continue  # 스택 경로는 제외하되 마지막 실제 오류의 기존 캐시 복구는 유지.
            break
        if clean.startswith(("{", "[")):
            continue
        lines.append(re.sub(r"https?://\S+", "", clean, flags=re.I))
    return "\n".join(lines)


# 단일 파일 배포를 유지한다. TS 쪽과 동일 JSON fixture를 양쪽 테스트에서 읽어 검증한다.
# 명시적 오류 구문만 허용하며 이 분류로 제출 여부/과금/재시도를 결정하지 않는다.
_CLI_ISSUE_PATTERNS = [
    ("group_credit_limit", r"^(?:you(?:['’]ve| have) reached your monthly workspace group credit limit\b|monthly workspace group credit limit (?:reached|exceeded)\b)"),
    ("insufficient_credits", r"^(?:insufficient credits\b|not enough credits\b|you (?:do not|don't) have enough credits\b|(?:your )?credit balance (?:is )?(?:insufficient|too low|exhausted)\b)"),
    ("auth", r"^(?:not authenticated\b|authentication (?:required|failed)\b|(?:your )?(?:session|access token|authentication token) (?:has )?expired\b|invalid (?:access|authentication|auth) token\b|HTTP (?:status(?: code)?\s*:?[ \t]*)?401\b)"),
    ("forbidden", r"^(?:permission denied\b|access denied\b|forbidden\b|you (?:do not|don't) have (?:access|permission)\b|HTTP (?:status(?: code)?\s*:?[ \t]*)?403\b)"),
    ("invalid_input", r"^(?:invalid (?:media UUID|input|parameter|argument|reference|image|video|audio)\b|validation (?:error|failed)\b|unsupported (?:image|video|audio|file|format)\b|missing required (?:input|parameter|argument)\b|HTTP (?:status(?: code)?\s*:?[ \t]*)?(?:400|422)\b)"),
    ("rate_limit", r"^(?:rate limit (?:exceeded|reached)\b|too many requests\b|HTTP (?:status(?: code)?\s*:?[ \t]*)?429\b)"),
    ("provider_error", r"^(?:internal server error\b|service unavailable\b|bad gateway\b|gateway timeout\b|HTTP (?:status(?: code)?\s*:?[ \t]*)?5\d\d\b)"),
    ("network_timeout", r"^(?:(?:connection|request|connect|read) (?:has )?timed out\b|connect ETIMEDOUT\b|network (?:error|unreachable)\b|connection (?:refused|reset|closed)\b|fetch failed\b)"),
]


def _classify_cli_error(error: str | None) -> str | None:
    if _cli_diagnostic_body(error).startswith("CLI 타임아웃"):
        return "network_timeout"
    messages = [_cli_strip_error_prefix(s) for s in re.split(r"\n|[.!?]\s+", _cli_error_message(error))]
    found = [code for code, pattern in _CLI_ISSUE_PATTERNS if any(re.search(pattern, s, re.I) for s in messages)]
    if "group_credit_limit" in found and "insufficient_credits" in found:
        return "credit_issue"
    return found[0] if found else None


_CLI_ISSUE_GUIDANCE = {
    "group_credit_limit": ("크레딧 한도 초과 / Credit limit reached", "워크스페이스 그룹의 월간 한도에 도달했습니다. 관리자에게 한도 조정을 요청하거나 초기화를 기다리세요."),
    "insufficient_credits": ("크레딧 부족 / Insufficient credits", "Higgsfield에서 선택한 워크스페이스의 잔액과 필요한 크레딧을 확인하세요."),
    "credit_issue": ("크레딧 제한 확인 / Check credit limits", "크레딧 잔액과 워크스페이스 그룹 한도를 함께 확인하세요."),
    "auth": ("로그인 필요 / Sign-in required", "내 PC의 Higgsfield CLI 로그인 상태와 사용 계정을 확인하세요."),
    "forbidden": ("접근 권한 확인 / Check permissions", "계정의 워크스페이스·모델·파일 접근 권한을 관리자에게 확인하세요."),
    "invalid_input": ("입력값 확인 / Check inputs", "모델 설정과 레퍼런스 파일의 형식·개수·유효성을 확인하세요."),
    "rate_limit": ("요청 한도 초과 / Too many requests", "잠시 기다린 뒤 제출 상태를 확인하세요."),
    "provider_error": ("서비스 오류 / Service error", "서비스 응답에 문제가 있습니다. 잠시 후 제출 상태를 확인하세요."),
    "network_timeout": ("통신 확인 필요 / Check connection", "네트워크와 서비스 연결을 확인하세요. 응답이 없어도 제출됐을 수 있습니다."),
}


def _print_cli_issue(error: str | None) -> None:
    guidance = _CLI_ISSUE_GUIDANCE.get(_classify_cli_error(error))
    if guidance:
        title, action = guidance
        print(f"  ⚠ {title} — {action}")


def _should_invalidate_reference_cache(error: str | None) -> bool:
    message = _cli_error_message(error, for_cache=True)
    if _classify_cli_error(message) in {"group_credit_limit", "insufficient_credits", "credit_issue", "auth", "forbidden"}:
        return False
    # 이전 media/reference/upload/uuid/input 오류 복구는 유지하되 cmd의 omni_reference는 제외.
    return any(marker in message.lower() for marker in ("media", "reference", "upload", "uuid", "input"))


# 아래 오디오 정의는 backend/app/models.py 와 같아야 한다(에이전트는 단일 파일이라 공유하지 못한다 — 정의 일치 시험이 지킨다).
MEDIA_V2_MODELS = frozenset({"draw_to_video", "text2speech_v2"})
SEED_AUDIO_MODELS = frozenset({"seed_audio", "seed_audio_1_5"})  # 목소리 없이 참고로도 만드는 음성 모델
AUDIO_MODELS_V1 = SEED_AUDIO_MODELS | {"elevenlabs_v4", "elevenlabs_v4_turbo", "qwen_audio_tts"}
TTS_MODELS = AUDIO_MODELS_V1 | {"text2speech_v2"}
SEED_AUDIO_RANGES = {"speech_rate": (-50, 100), "pitch_rate": (-12, 12), "loudness_rate": (-50, 100)}
AUDIO_PARAMS = {
    "text2speech_v2": {"variant", "voice_id", "voice_type"},
    "seed_audio": {"voice_id", "voice_type", "format", "sample_rate", "speech_rate", "pitch_rate", "loudness_rate"},
    "seed_audio_1_5": {"voice_id", "voice_type", "format", "sample_rate", "speech_rate", "pitch_rate", "loudness_rate"},
    "elevenlabs_v4": {"voice_id", "voice_type", "stability", "similarity_boost"},
    "elevenlabs_v4_turbo": {"voice_id", "voice_type", "stability", "similarity_boost"},
    "qwen_audio_tts": {"voice_id", "voice_type", "instruction", "language", "speech_rate", "pitch_rate", "volume", "format", "sample_rate", "seed"},
}


def audio_reference_error(model: str, params: dict, references: list) -> str | None:
    if model not in TTS_MODELS:
        return None
    if model not in SEED_AUDIO_MODELS:
        return "이 음성 모델에는 레퍼런스를 사용할 수 없습니다" if references else None
    if model == "seed_audio_1_5":  # 이미지 참고 없음 · 목소리와 오디오를 합쳐 6개(2026-12-29 CLI 규칙)
        if any(r.get("type") != "audio" or not r.get("file_path") for r in references):
            return "Seed Audio 1.5에는 오디오 파일만 사용할 수 있습니다"
        if len(references) > (5 if params.get("voice_id") else 6):
            return "Seed Audio 1.5의 오디오 레퍼런스는 목소리 선택 시 5개, 미선택 시 6개까지 사용할 수 있습니다"
        return None
    images = sum(r.get("type") == "image" for r in references)
    audios = sum(r.get("type") == "audio" for r in references)
    if images + audios != len(references) or any(not r.get("file_path") for r in references):
        return "Seed Audio에는 이미지 또는 오디오 파일만 사용할 수 있습니다"
    if images and audios:
        return "Seed Audio의 이미지와 오디오 레퍼런스는 함께 사용할 수 없습니다"
    if images > 1:
        return "Seed Audio의 이미지 레퍼런스는 1개까지 사용할 수 있습니다"
    if images and params.get("voice_id"):
        return "Seed Audio의 목소리와 이미지 레퍼런스는 함께 사용할 수 없습니다"
    if audios > (2 if params.get("voice_id") else 3):
        return "Seed Audio의 오디오 레퍼런스는 목소리 선택 시 2개, 미선택 시 3개까지 사용할 수 있습니다"
    return None


def audio_cli_params(model: str, prompt: str, params: dict) -> dict:
    """저장 대본/목소리를 공급자 단일 대사로 변환한다."""
    out = dict(params)
    if model in {"elevenlabs_v4", "elevenlabs_v4_turbo"}:
        out["dialogue"] = [{"text": prompt, "voice_id": out.pop("voice_id"), "voice_type": out.pop("voice_type")}]
    return out


def audio_stored_params(model: str, params: dict) -> dict:
    """단일 대사만 역변환한다. 여러 화자는 원문을 보존하고 자동 복구하지 않는다."""
    out = dict(params)
    if model in {"elevenlabs_v4", "elevenlabs_v4_turbo"} and "dialogue" in out:
        dialogue = out["dialogue"]
        if (isinstance(dialogue, list) and len(dialogue) == 1 and isinstance(dialogue[0], dict)
                and set(dialogue[0]) == {"text", "voice_id", "voice_type"}
                and all(isinstance(v, str) for v in dialogue[0].values())):
            line = out.pop("dialogue")[0]
            out.update(prompt=line["text"], voice_id=line["voice_id"], voice_type=line["voice_type"])
        else:
            out.pop("prompt", None)
    return out
def _validate_audio_request(model: str, prompt: str, params: dict, references: list) -> None:
    """새 미디어 계약만 검사한다. 기존 모델의 옵션/입력 정책은 바꾸지 않는다."""
    if model in MEDIA_V2_MODELS | AUDIO_MODELS_V1 and not prompt.strip():
        raise ValueError("수정 설명 또는 내레이션 내용을 입력하세요")
    if model in AUDIO_MODELS_V1:
        if set(params) - AUDIO_PARAMS[model]:
            raise ValueError("지원하지 않는 음성 생성 옵션입니다")
        voice = params.get("voice_id")
        voice_type = params.get("voice_type")
        if model not in SEED_AUDIO_MODELS or voice is not None or voice_type is not None:
            if not isinstance(voice, str) or not voice.strip() or voice_type != "preset":
                raise ValueError("공식 프리셋 목소리를 선택하세요")
        error = audio_reference_error(model, params, references)
        if error:
            raise ValueError(error)
        for key, value in params.items():
            if key in {"stability", "similarity_boost", "speech_rate", "pitch_rate", "loudness_rate", "volume", "seed", "sample_rate"}:
                integer = key in {"volume", "seed", "loudness_rate", "sample_rate"} or model in SEED_AUDIO_MODELS
                if (isinstance(value, bool) or not isinstance(value, (int, float)) or isinstance(value, float) and not math.isfinite(value)
                        or integer and not isinstance(value, int)):
                    raise ValueError("음성 생성 숫자 옵션을 확인하세요")
                if model == "seed_audio_1_5" and key in SEED_AUDIO_RANGES and not SEED_AUDIO_RANGES[key][0] <= value <= SEED_AUDIO_RANGES[key][1]:
                    raise ValueError("속도·높낮이·소리 크기가 고를 수 있는 범위를 벗어났습니다")
                if key in {"stability", "similarity_boost"} and not 0 <= value <= 1:
                    raise ValueError("안정성과 유사도는 0~100% 범위에서 선택하세요")
            elif not isinstance(value, str):
                raise ValueError("음성 생성 옵션의 형식이 올바르지 않습니다")
        if model == "seed_audio_1_5" and params.get("format") == "ogg_opus" and params.get("sample_rate") not in (None, 48000):
            raise ValueError("ogg_opus 는 48000Hz 로만 만들 수 있습니다")
        if "language" in params and params["language"] not in {"zh", "en", "fr", "de", "ja", "ko", "ru", "pt", "th", "id", "vi", "it", "ms"}:
            raise ValueError("지원하지 않는 음성 언어입니다")


# 업스케일(모델 → 원본 종류) — backend/app/models.py 의 같은 이름 정의와 같아야 한다. 원본 1개를 종류대로
# --image-references·--video-references 로 보내고(역할 무관 — MCP 는 @Image1·@Video1), prompt 는 보내지 않는다(CLI 1.2.2 가 거절).
UPSCALE_MODELS = {
    "bytedance_image_upscale": "image", "topaz_image": "image", "topaz_image_generative": "image",
    "bytedance_video_upscale": "video", "topaz_video": "video", "topaz_hyperion_2_5": "video",
}

# 보이스 체인지·번역(2-B) — backend/app/models.py 의 같은 이름 정의와 같아야 한다.
VIDEO_VOICE_MODELS = frozenset({"voice_change", "dubbing"})
VIDEO_VOICE_PARAMS = {"voice_change": {"voice_id", "voice_type", "cost_context"},
                      "dubbing": {"target_language", "cost_context"}}
DUBBING_LANGUAGES = frozenset({"eng", "cmn", "fra", "hin", "ita", "jpn", "kor", "por", "rus",
                               "tur", "spa", "deu", "ara", "pol", "ind", "fil", "swe", "fin"})


def video_voice_reference_error(references: list) -> str | None:
    if (len(references) != 1 or not isinstance(references[0], dict) or references[0].get("type") != "video"
            or references[0].get("role") != "input_video" or not references[0].get("file_path")):
        return "영상 1개를 넣으세요"
    return None


def _validate_video_voice_request(model: str, params: dict, references: list) -> None:
    """서버 validate_media_request 의 두 워크플로 부분과 같은 규칙(견적 문맥의 입력 대조는 서버가 생성 때 한다)."""
    if set(params) - VIDEO_VOICE_PARAMS[model]:
        raise ValueError("지원하지 않는 보이스 체인지·번역 옵션입니다")
    error = video_voice_reference_error(references)
    if error:
        raise ValueError(error)
    if model == "voice_change":
        if params.get("voice_type") != "preset" or not isinstance(params.get("voice_id"), str) or not params["voice_id"].strip():
            raise ValueError("공식 프리셋 목소리를 선택하세요")
    elif params.get("target_language") not in DUBBING_LANGUAGES:
        raise ValueError("번역할 언어를 선택하세요")


def _args_for_log(args) -> str:
    """오류 로그용 명령 인자 표기 — --prompt 원문은 agent.log 에 영속되지 않게 길이로 대체."""
    out: list[str] = []
    mask_next = False
    for a in args:
        if mask_next:
            out.append(f"<프롬프트 {len(a)}자>")
            mask_next = False
            continue
        out.append(a)
        if a in {"--prompt", "--dialogue"}:
            mask_next = True
    return " ".join(out)


# CLI 가 echo 한 응답/오류 본문 속 프롬프트 필드 마스킹 — --prompt 인자는 _args_for_log 가
# 가리지만, CLI 출력 원문을 담는 오류문구(타임아웃 partial·CLI 실패 msg·파싱실패 raw)엔
# `"prompt": "..."` 원문이 실려 agent.log 에 영속됐다. 절단으로 닫는 따옴표가 잘린 JSON 도
# 문자열 끝까지 마스킹한다(EOF-safe) — 반드시 [:600]/[:800] 절단보다 먼저 적용할 것.
_PROMPT_ECHO_RE = re.compile(
    r'("(?:negative_prompt|display_prompt|prompt|text)"\s*:\s*")((?:[^"\\]|\\.)*)("?)'
)


def _mask_prompt_echo(text: str) -> str:
    # 문자열 안에 다시 인코딩된 JSON은 절단 지점을 알 수 없어 해당 필드 뒤를 숨긴다.
    escaped = re.search(r'\\+"(?:dialogue|negative_prompt|display_prompt|prompt|text)\\+"\s*:', text)
    if escaped:
        text = text[:escaped.start()] + "<대본 포함 JSON 숨김>"
    return _PROMPT_ECHO_RE.sub(
        lambda m: m.group(0) if re.fullmatch(r"<프롬프트 [0-9]+자>", m.group(2))
        else f"{m.group(1)}<프롬프트 {len(m.group(2))}자>{m.group(3)}", text
    )


# CLI 1.1.24 실측 오류는 민감값을 포함하지 않았다. 원문 전달 확대 전의 방어선이며,
# 임의의 긴 문자열/UUID는 가리지 않는다. 반드시 정제한 뒤 호출부에서 길이를 제한한다.
_DIAGNOSTIC_ANSI_RE = re.compile(
    r"(?:\x1b\]|\x9d)[\s\S]*?(?:\x07|\x1b\\|\x9c|$)"
    r"|(?:\x1b[PX^_]|\x90|\x98|\x9e|\x9f)[\s\S]*?(?:\x1b\\|\x9c|$)"
    r"|(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|\x1b[ -/]*[@-Z\\-_]"
)
_DIAGNOSTIC_CONTROL_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]")
# 재정제 시에도 기존 가림 표식을 URL의 일부로 읽어 쿼리/fragment 표식이 쌓이지 않게 한다.
_DIAGNOSTIC_URL_RE = re.compile(
    r"""(?i)\b[a-z][a-z0-9+.-]*://(?:<URL (?:자격정보|쿼리|fragment) 숨김>|[^\s<>"'])+"""
)
_DIAGNOSTIC_QUOTED_VALUE = r""""(?:[^"\\]|\\[\s\S])*(?:"|\\?$)|'(?:[^'\\]|\\[\s\S])*(?:'|\\?$)"""
_DIAGNOSTIC_HEADER_RE = re.compile(
    r"""(?P<prefix>(?<![\w-])["']?(?P<key>(?:proxy-)?authorization|(?:set-)?cookie)["']?[ \t]*:[ \t]*)"""
    r"(?:" + _DIAGNOSTIC_QUOTED_VALUE + r"""|[^\n}]+)""", re.IGNORECASE,
)
_DIAGNOSTIC_KEY_RE = re.compile(
    r"""(?P<prefix>(?<![\w-])["']?(?P<key>authorization|[a-z0-9_-]*(?:api[ _-]?key|token|password|secret|cookie))["']?[ \t]*[=:][ \t]*)"""
    r"(?:" + _DIAGNOSTIC_QUOTED_VALUE
    + r"""|(?:Bearer|Basic)[ \t]+[^\s,;'"<>{}\[\]&]+|[^\s,;'"<>{}\[\]&]+)""",
    re.IGNORECASE,
)
_DIAGNOSTIC_AUTH_RE = re.compile(
    r"""(?i)\b(Bearer|Basic)[ \t]+[^\s,;'"<>{}\[\]&]+"""
)


def _sanitize_diagnostic(text: str | bytes | None) -> str:
    """오류 진단용 가림막. URL은 호스트/경로 보존, 쿼리 전체·fragment·userinfo는 가림.

    문자열/bytes/None을 수용하고 다른 타입은 내용을 펼치지 않는다. UUID는 민감 필드
    밖에서는 보존한다(타임아웃/파싱 실패의 잡 복구). 길이 제한은 여기서 하지 않는다.
    """
    if text is None:
        return ""
    if isinstance(text, bytes):
        text = text.decode("utf-8", "replace")
    elif not isinstance(text, str):
        return "<진단 입력 형식 숨김>"
    text = _DIAGNOSTIC_ANSI_RE.sub("", text)
    text = _DIAGNOSTIC_CONTROL_RE.sub("", text.replace("\r\n", "\n").replace("\r", "\n").replace("\t", " "))
    text = _mask_prompt_echo(text)

    def mask_url(match):
        # 파싱 불가 URL도 정제할 수 있게 URL 유효성 검사 없이 구분자만 나눈다.
        url = match.group(0).rstrip(".,;)}")
        punctuation = match.group(0)[len(url):]
        base, fragment_sep, _ = url.partition("#")
        base, query_sep, _ = base.partition("?")
        scheme, _, rest = base.partition("://")
        authority, slash, path = rest.partition("/")
        if "@" in authority:
            authority = "<URL 자격정보 숨김>@" + authority.rsplit("@", 1)[1]
        return (scheme + "://" + authority + slash + path
                + ("?<URL 쿼리 숨김>" if query_sep else "")
                + ("#<URL fragment 숨김>" if fragment_sep else "") + punctuation)

    def mask_credential(match):
        key = match.group("key").lower().replace("-", "").replace("_", "").replace(" ", "")
        if key.endswith("cookie"):
            label = "쿠키"
        elif key.endswith("apikey"):
            label = "API 키"
        elif key.endswith("token"):
            label = "토큰"
        elif key.endswith("password"):
            label = "비밀번호"
        elif key.endswith("secret"):
            label = "비밀값"
        else:
            label = "인증정보"
        return match.group("prefix") + f"<{label} 숨김>"

    text = _DIAGNOSTIC_URL_RE.sub(mask_url, text)
    text = _DIAGNOSTIC_HEADER_RE.sub(mask_credential, text)
    text = _DIAGNOSTIC_KEY_RE.sub(mask_credential, text)
    return _DIAGNOSTIC_AUTH_RE.sub(lambda m: f"{m.group(1)} <자격값 숨김>", text)


def _read_pipe(pipe, sink: list) -> None:
    with contextlib.suppress(OSError, ValueError):
        while chunk := pipe.read1(65536):
            sink.append(chunk)


def _cli_text(sink: list) -> str:
    # subprocess 의 text=True 와 같은 인코딩·줄바꿈. 끊긴 출력은 글자 중간에서 잘릴 수 있다.
    return io.TextIOWrapper(io.BytesIO(b"".join(sink)), errors="replace").read()


# ── CLI 호출 하나 = Windows Job 하나 ──────────────────────────────────────────
# taskkill /T 는 부모 pid 로 트리를 찾아 부모(node)가 먼저 끝나면 자손(hf.exe)을 못 본다 — 그 자손이 뒤늦게 접수하면
# '제출 확인 필요' 뒤 사람이 다시 실행할 때 이중 과금이 된다(docs/status/배포전_수용항목_재검토수정_2026-11-03.md).
# Job 은 자손이 어디서 생겼든 커널이 묶어 두고 한 호출로 끝낸다. 자식은 멈춘 채 띄워 Job 에 넣은 뒤 깨워 그 사이에
# 손자가 생길 틈을 없앤다. 표준 라이브러리(ctypes)뿐이다.
_CREATE_SUSPENDED = 0x00000004
_JOB_KILL_ON_CLOSE = 0x00002000
_JOB_EXTENDED_LIMIT_CLASS = 9
_JOB_BASIC_ACCOUNTING_CLASS = 1
_JOB_PROCESS_ID_LIST_CLASS = 3
_THREAD_SUSPEND_RESUME = 0x0002
_TH32CS_SNAPTHREAD = 0x00000004
_SYNCHRONIZE = 0x00100000
_WAIT_OBJECT_0 = 0
_ERROR_INVALID_PARAMETER = 87  # OpenProcess: 그 pid 의 프로세스가 이미 없다
_ERROR_MORE_DATA = 234  # QueryInformationJobObject: 목록 버퍼가 모자라다
_JOB_PID_LIST_START = 64  # 목록 버퍼의 처음 크기 — 모자라면 두 배씩 키운다
_INVALID_HANDLE = wintypes.HANDLE(-1).value


class _IO_COUNTERS(ctypes.Structure):
    _fields_ = [(name, ctypes.c_uint64) for name in ("ReadOperationCount", "WriteOperationCount", "OtherOperationCount",
                                                     "ReadTransferCount", "WriteTransferCount", "OtherTransferCount")]


class _JOBOBJECT_BASIC_LIMIT_INFORMATION(ctypes.Structure):
    _fields_ = [("PerProcessUserTimeLimit", ctypes.c_int64), ("PerJobUserTimeLimit", ctypes.c_int64), ("LimitFlags", wintypes.DWORD),
                ("MinimumWorkingSetSize", ctypes.c_size_t), ("MaximumWorkingSetSize", ctypes.c_size_t), ("ActiveProcessLimit", wintypes.DWORD),
                ("Affinity", ctypes.c_size_t), ("PriorityClass", wintypes.DWORD), ("SchedulingClass", wintypes.DWORD)]


class _JOBOBJECT_EXTENDED_LIMIT_INFORMATION(ctypes.Structure):
    _fields_ = [("BasicLimitInformation", _JOBOBJECT_BASIC_LIMIT_INFORMATION), ("IoInfo", _IO_COUNTERS),
                ("ProcessMemoryLimit", ctypes.c_size_t), ("JobMemoryLimit", ctypes.c_size_t),
                ("PeakProcessMemoryUsed", ctypes.c_size_t), ("PeakJobMemoryUsed", ctypes.c_size_t)]


class _JOBOBJECT_BASIC_ACCOUNTING_INFORMATION(ctypes.Structure):
    _fields_ = [("TotalUserTime", ctypes.c_int64), ("TotalKernelTime", ctypes.c_int64), ("ThisPeriodTotalUserTime", ctypes.c_int64),
                ("ThisPeriodTotalKernelTime", ctypes.c_int64), ("TotalPageFaultCount", wintypes.DWORD), ("TotalProcesses", wintypes.DWORD),
                ("ActiveProcesses", wintypes.DWORD), ("TotalTerminatedProcesses", wintypes.DWORD)]


class _THREADENTRY32(ctypes.Structure):
    _fields_ = [("dwSize", wintypes.DWORD), ("cntUsage", wintypes.DWORD), ("th32ThreadID", wintypes.DWORD),
                ("th32OwnerProcessID", wintypes.DWORD), ("tpBasePri", wintypes.LONG), ("tpDeltaPri", wintypes.LONG), ("dwFlags", wintypes.DWORD)]


def _pid_list_type(capacity: int):
    class _JOBOBJECT_BASIC_PROCESS_ID_LIST(ctypes.Structure):
        _fields_ = [("NumberOfAssignedProcesses", wintypes.DWORD), ("NumberOfProcessIdsInList", wintypes.DWORD),
                    ("ProcessIdList", ctypes.c_size_t * capacity)]
    return _JOBOBJECT_BASIC_PROCESS_ID_LIST


_K32 = None


def _kernel32():
    """따로 만든다 — ctypes.windll.kernel32 는 다른 곳과 공용이라 argtypes 를 건드리면 안 되고, use_last_error 로 오류 번호를 남긴다."""
    global _K32
    if _K32 is None:
        k = ctypes.WinDLL("kernel32", use_last_error=True)
        h, d, b = wintypes.HANDLE, wintypes.DWORD, wintypes.BOOL
        for name, args, res in (
            ("CreateJobObjectW", [ctypes.c_void_p, wintypes.LPCWSTR], h),
            ("SetInformationJobObject", [h, ctypes.c_int, ctypes.c_void_p, d], b),
            ("QueryInformationJobObject", [h, ctypes.c_int, ctypes.c_void_p, d, ctypes.POINTER(d)], b),
            ("AssignProcessToJobObject", [h, h], b),
            ("TerminateJobObject", [h, wintypes.UINT], b),
            ("CreateToolhelp32Snapshot", [d, d], h),
            ("Thread32First", [h, ctypes.POINTER(_THREADENTRY32)], b),
            ("Thread32Next", [h, ctypes.POINTER(_THREADENTRY32)], b),
            ("OpenThread", [d, b, d], h),
            ("ResumeThread", [h], d),
            ("OpenProcess", [d, b, d], h),
            ("WaitForSingleObject", [h, d], d),
            ("CloseHandle", [h], b),
        ):
            fn = getattr(k, name)
            fn.argtypes, fn.restype = args, res
        _K32 = k
    return _K32


def _new_cli_job():
    """호출 하나를 묶을 Job(KILL_ON_JOB_CLOSE — 손잡이가 닫히면 남은 프로세스가 끝난다). 못 만들면 None(taskkill 길)."""
    if os.name != "nt":
        return None
    try:
        k32 = _kernel32()
        job = k32.CreateJobObjectW(None, None)
    except (OSError, AttributeError, ValueError):
        return None
    if not job:
        return None
    try:  # 만든 직후부터 정리 범위 — 설정 단계가 어떻게 실패하든 손잡이를 닫는다
        limits = _JOBOBJECT_EXTENDED_LIMIT_INFORMATION()
        limits.BasicLimitInformation.LimitFlags = _JOB_KILL_ON_CLOSE
        ok = k32.SetInformationJobObject(job, _JOB_EXTENDED_LIMIT_CLASS, ctypes.byref(limits), ctypes.sizeof(limits))
    except (OSError, ValueError):
        ok = False
    except BaseException:
        k32.CloseHandle(job)
        raise
    if not ok:
        k32.CloseHandle(job)
        return None
    return job


def _join_cli_job(job, proc) -> bool:
    """멈춘 채 뜬 자식을 Job 에 넣는다. 가짜 Popen(_handle 없음)이면 False — pid 로 열면 남의 프로세스를 잡을 수 있어 쓰지 않는다."""
    handle = getattr(proc, "_handle", None)
    if not handle:
        return False
    try:
        return bool(_kernel32().AssignProcessToJobObject(job, int(handle)))
    except (OSError, ValueError, TypeError):
        return False


def _resume_main_thread(proc) -> bool:
    """CREATE_SUSPENDED 가 보장하는 것은 주 스레드의 정지뿐 — 그 pid 의 스레드가 정확히 하나일 때 깨우고,
    ResumeThread 가 1(정지 1 → 0)을 돌려줄 때만 True(2 이상은 아직 멈춘 것, 0 은 애초에 돌고 있던 것)."""
    k32 = _kernel32()
    snap = k32.CreateToolhelp32Snapshot(_TH32CS_SNAPTHREAD, 0)
    if not snap or snap == _INVALID_HANDLE:
        return False
    threads = []
    try:
        entry = _THREADENTRY32(dwSize=ctypes.sizeof(_THREADENTRY32))
        found = k32.Thread32First(snap, ctypes.byref(entry))
        while found:
            if entry.th32OwnerProcessID == proc.pid:
                threads.append(entry.th32ThreadID)
            found = k32.Thread32Next(snap, ctypes.byref(entry))
    finally:
        k32.CloseHandle(snap)
    if len(threads) != 1:
        return False
    thread = k32.OpenThread(_THREAD_SUSPEND_RESUME, False, threads[0])
    if not thread:
        return False
    try:
        return k32.ResumeThread(thread) == 1
    finally:
        k32.CloseHandle(thread)


def _wake_in_job(job, proc) -> bool:
    return _join_cli_job(job, proc) and _resume_main_thread(proc)


def _job_active(job):
    """Job 에 살아 있는 프로세스 수. 조회 실패면 None — 0 으로 읽지 않는다."""
    info = _JOBOBJECT_BASIC_ACCOUNTING_INFORMATION()
    ok = _kernel32().QueryInformationJobObject(job, _JOB_BASIC_ACCOUNTING_CLASS, ctypes.byref(info), ctypes.sizeof(info), None)
    return int(info.ActiveProcesses) if ok else None


def _job_pids(job):
    """Job 에 든 프로세스 pid 들(지금 순간). 버퍼가 모자라면 키워 다시 읽는다. 조회 실패면 None — 빈 목록으로 읽지 않는다."""
    capacity = _JOB_PID_LIST_START
    while capacity <= 4096:
        info = _pid_list_type(capacity)()
        ok = _kernel32().QueryInformationJobObject(job, _JOB_PROCESS_ID_LIST_CLASS, ctypes.byref(info), ctypes.sizeof(info), None)
        if ok and int(info.NumberOfAssignedProcesses) <= capacity:
            return [int(info.ProcessIdList[i]) for i in range(min(int(info.NumberOfProcessIdsInList), capacity))]
        if not ok and ctypes.get_last_error() != _ERROR_MORE_DATA:
            return None
        capacity *= 2  # 모자라면(ok 인데 할당 수가 더 크거나 ERROR_MORE_DATA) 키워 다시 읽는다
    return None


def _warn(text: str) -> None:
    print(f"[경고] {text} — taskkill 로 다시 시도", file=sys.stderr)  # stderr 로 — stdout 은 `--startup-version` 이 한 단어로 약속한 자리다


def _end_cli_job(job, proc) -> bool:
    """Job 의 트리를 끝내고 그 프로세스들이 실제로 끝날 때까지(손잡이 신호 + 남은 수 0) 최대 5초 본다. 남은 수가 0 이 된 뒤에도
    종료 코드가 보이기까지 몇 ms 틈이 있어, 끝내기 전에 연 손잡이로 하나씩 기다린다. 목록은 두 번 연속 같을 때까지 다시 읽어
    그 사이 생긴 자손의 손잡이도 모은다(종료 중인 프로세스는 목록에서 먼저 빠지므로 끝낸 뒤에 읽으면 늦다). 끝낸 뒤 목록을 한 번
    더 읽어 남은 pid 가 있으면 마저 기다린다. 목록·손잡이·종료·신호 어느 하나라도 확인하지 못하면 경고를 찍고 False(호출자가
    taskkill 길도 탄다). shortcut: 마지막 목록과 종료 사이에 생긴 자손은 Job 이 끝내지만 신호는 못 기다린다 — 종료는 됐고 종료 코드만
    몇 ms 늦게 보일 수 있다, 그 틈이 실측되면 멈춘 채 띄우기를 자손까지 넓힌다."""
    k32 = _kernel32()
    handles: list = []
    try:
        seen: set = set()

        def grab(pid, before_terminate: bool) -> bool:
            handle = k32.OpenProcess(_SYNCHRONIZE, False, pid)
            seen.add(pid)
            if handle:
                handles.append(handle)
                return True
            if not before_terminate and ctypes.get_last_error() == _ERROR_INVALID_PARAMETER:
                return True  # 이미 사라졌다 — 기다릴 것이 없다
            _warn(f"CLI 프로세스 손잡이를 열지 못했다(pid {pid}, 오류 {ctypes.get_last_error()})")
            return False

        def fresh_pids():
            listed = _job_pids(job)
            if listed is None:
                _warn("CLI 트리의 프로세스 목록을 읽지 못했다")
            return None if listed is None else [pid for pid in listed if pid not in seen]

        stable = False
        for _ in range(8):  # 목록이 두 번 연속 같을 때까지(트리가 몇 개뿐이라 보통 두 번)
            fresh = fresh_pids()
            if fresh is None:
                return False
            if not fresh:
                stable = True
                break
            for pid in fresh:
                if not grab(pid, True):
                    return False
        if not stable:
            k32.TerminateJobObject(job, 1)  # 계속 늘어나는 트리 — 끝내기는 하되 '다 기다렸다'고 하지 않는다
            _warn("CLI 트리의 프로세스 목록이 안정되지 않았다(8회)")
            return False
        if not k32.TerminateJobObject(job, 1):
            _warn(f"CLI 트리 종료 실패(TerminateJobObject 오류 {ctypes.get_last_error()})")
            return False
        deadline = time.monotonic() + 5
        waited = 0
        while True:
            for handle in handles[waited:]:
                left_ms = max(int((deadline - time.monotonic()) * 1000), 0)
                result = k32.WaitForSingleObject(handle, left_ms)
                if result != _WAIT_OBJECT_0:
                    _warn(f"CLI 프로세스의 종료 신호를 받지 못했다(WaitForSingleObject {result}, 오류 {ctypes.get_last_error()})")
                    return False
            waited = len(handles)
            fresh = fresh_pids()  # 끝내기 직전에 생겨 아직 목록에 남은 자손
            if fresh is None:
                return False
            if not fresh:
                break
            for pid in fresh:
                if not grab(pid, False):
                    return False
        while time.monotonic() < deadline:
            if _job_active(job) == 0:
                with contextlib.suppress(subprocess.TimeoutExpired):
                    proc.wait(timeout=5)
                return True
            time.sleep(0.05)
        _warn(f"CLI 트리에 프로세스가 남았다({_job_active(job)})")
        return False
    except OSError as exc:
        _warn(f"CLI 트리 종료 확인 중 오류({exc})")
        return False
    finally:
        for handle in handles:
            k32.CloseHandle(handle)


class _JobUnusable(Exception):
    """띄운 자식을 Job 에 넣거나 깨우지 못했다 — Job 없이 다시 띄운다."""


def _end_cli_tree(proc: subprocess.Popen, job=None) -> None:
    if job and _end_cli_job(job, proc):
        return
    left = False
    if os.name == "nt":
        with contextlib.suppress(OSError, subprocess.SubprocessError):
            killer = subprocess.Popen(
                ["taskkill", "/PID", str(proc.pid), "/T", "/F"],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
            try:
                killer.wait(timeout=5)
            except subprocess.TimeoutExpired:
                left = True  # 코어가 꽉 차면 1분 걸린다(실측). 끊거나 부모(node)를 먼저 끝내면 실제 CLI(hf.exe)를 못 찾는다
    if not left:
        proc.kill()
    with contextlib.suppress(subprocess.TimeoutExpired):
        proc.wait(timeout=5)


def _run_with_tree_kill(argv: list, timeout: float, env: dict | None = None) -> subprocess.CompletedProcess:
    """subprocess.run(capture_output=True, text=True, timeout=…) 과 같되, 시간 초과면 프로세스 트리째 끝내고
    제한 시간 안에 돌아온다(cli_bridge._terminate_cli_process 와 같은 꼴). subprocess.run 은 셰임(Node)만 죽인 뒤
    자식 CLI 가 끝날 때까지 제한 없이 기다려, hf.exe 가 멈추면 호출이 돌아오지 않았다(81회차 F-C-04 리뷰 P1).
    호출마다 Job 으로 묶어 부모가 먼저 끝나 자손이 출력을 쥐어도 그 자손까지 끝낸다(위 주석). Job 을 못 쓰면 taskkill 길 —
    코어가 꽉 차 taskkill 이 늦으면 끊지 않고 맡긴 채 돌아온다(taskkill 은 이 프로세스가 끝나도 이어진다).
    출력은 나오는 대로 모은다 — Windows 의 communicate 는 파이프가 닫혀야 내줘, 끊긴 호출의 job id 를 잃는다."""
    deadline = time.monotonic() + timeout
    job = _new_cli_job()
    if job is None and os.name == "nt":
        print("[경고] CLI 호출을 Job 으로 묶지 못했다 — taskkill 길로 돈다(부모가 먼저 끝나면 자손이 남을 수 있다)", file=sys.stderr)
    proc = None
    try:
        try:
            proc = subprocess.Popen(argv, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env,
                                    creationflags=_CREATE_SUSPENDED if job else 0)
            if job and not _wake_in_job(job, proc):
                raise _JobUnusable()
        except _JobUnusable:
            # 넣거나 깨우지 못했다 — 멈춘 자식을 끝내고 Job 없이 다시 띄운다(가짜 Popen 은 _handle 이 없어 여기로 오되 끝내지 않는다)
            print(f"[경고] CLI 호출을 Job 으로 묶지 못했다(오류 {ctypes.get_last_error()}) — taskkill 길로 돈다", file=sys.stderr)
            if getattr(proc, "_handle", None):
                with contextlib.suppress(OSError):
                    proc.kill()
                with contextlib.suppress(subprocess.TimeoutExpired):
                    proc.wait(timeout=5)
                proc = subprocess.Popen(argv, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env)
            _kernel32().CloseHandle(job)
            job = None
        except BaseException:
            # 띄운 뒤 넣기·깨우기 도중 다른 예외(KeyboardInterrupt 포함) — Job 에 들었든 아니든 자식을 직접 끝내고 회수한다
            if proc is not None and getattr(proc, "_handle", None):
                with contextlib.suppress(OSError):
                    proc.kill()
                with contextlib.suppress(subprocess.TimeoutExpired):
                    proc.wait(timeout=5)
            raise
        out: list = []
        err: list = []
        readers = [Thread(target=_read_pipe, args=pair, daemon=True) for pair in ((proc.stdout, out), (proc.stderr, err))]
        try:
            for reader in readers:
                reader.start()
            proc.wait(timeout=timeout)
            until = max(deadline, time.monotonic() + 5)  # 부모가 제한 시간 직전에 끝나도 출력이 모일 시간을 둔다
            for reader in readers:
                reader.join(timeout=max(until - time.monotonic(), 0))
        except subprocess.TimeoutExpired as exc:
            _end_cli_tree(proc, job)
            for reader in readers:
                reader.join(timeout=5)  # 읽은 출력이 모일 때까지 — 트리가 안 끝났으면 여기까지 나온 것만 쓴다
            exc.stdout, exc.stderr = _cli_text(out), _cli_text(err)
            raise
        except BaseException:  # 대기 구간(reader.join 포함) 어디서 나가든 트리를 끝낸다
            _end_cli_tree(proc, job)
            raise
        if any(reader.is_alive() for reader in readers):
            # 부모가 먼저 끝났는데 자손이 출력을 쥐었다 — Job 으로 자손까지 끝내고 덜 모은 결과를 성공으로 내지 않는다.
            _end_cli_tree(proc, job)
            for reader in readers:
                reader.join(timeout=5)
            raise subprocess.TimeoutExpired(argv, timeout, output=_cli_text(out), stderr=_cli_text(err))
        return subprocess.CompletedProcess(argv, proc.returncode, _cli_text(out), _cli_text(err))
    finally:
        if job:
            _kernel32().CloseHandle(job)  # KILL_ON_JOB_CLOSE — 어떤 경로로 나가든 잔존이 여기서 끝난다


def _run_cli_json(cli: str, *args: str, timeout: int = 120, env: dict | None = None):
    """higgsfield CLI 를 --json 으로 실행하고 (파싱 결과, 오류문구) 반환.

    env 를 주면 **이 자식 프로세스에만** 적용한다(부모 os.environ 은 건드리지 않는다 — 동시에 도는
    다른 요청의 환경을 오염시키면 그게 곧 엉뚱한 공간 과금이다). 안 주면 종전대로 부모 환경을 상속한다."""
    try:
        out = _run_with_tree_kill([*_cli_argv(cli), *args, "--json"], timeout=timeout, env=env)
    except subprocess.TimeoutExpired as e:
        # 타임아웃이어도 CLI 가 이미 찍은 부분 출력에 방금 만든 job id 가 있을 수 있다 → 버리지 않고
        # (순수 CLI 출력만) 담아, _extract_created_id 가 그 UUID 로 job_id 를 되찾게 한다(가짜 실패 방지).
        partial = _sanitize_diagnostic(_as_text(e.stdout)).strip()[:800]
        print(f"[경고] CLI 타임아웃: {_args_for_log(args)[:160]}")
        if partial:
            return None, f"{_TIMEOUT_PREFIX}{partial}"
        # stderr 의 UUID 는 참조일 수 있다 — job id 로 되찾지 않는다. 제출이면 제출 확인으로 간다.
        return None, f"{_TIMEOUT_STDERR_PREFIX}{_sanitize_diagnostic(_as_text(e.stderr)).strip()[:800]}"
    if out.returncode != 0:
        # stderr·stdout 을 **둘 다** 담는다(같으면 한 번, 빈 쪽은 건너뜀). 종전엔 `stderr or stdout`
        # 이라 stderr 에 경고 한 줄만 있어도 stdout 을 통째로 버렸다.
        # ★2026-09-14 실측(CLI 1.1.24): 이 CLI 는 rc≠0 일 때 오류를 **stderr 에만** 쓰고 stdout 은
        #  비운다(없는 잡·잘못된 id·없는 플래그 3종 확인). 그래서 지금은 병합으로 늘어나는 내용이
        #  없고, 하류(_fail → 화면)로 더 나가는 원문도 없다. CLI 가 --json 오류 본문을 stdout 에
        #  싣게 바뀌면 그때 자동으로 건진다.
        stderr = (out.stderr or "").strip()
        stdout = (out.stdout or "").strip()
        msg = _sanitize_diagnostic("\n".join(dict.fromkeys(part for part in (stderr, stdout) if part)))
        # 진짜 CLI 에러를 앞에 둔다 — 뒤에서 잘려도 원인이 남게. 긴 명령어(JSON 프롬프트·ref UUID)는
        # 짧게 뒤에 붙인다(예전엔 명령어가 앞이라 하류 500자 컷에 실제 실패 사유가 통째로 잘렸다).
        return None, f"CLI 실패: {msg[:600]} — cmd: {_args_for_log(args)[:160]}"
    parsed = _parse_cli_json(out.stdout)
    if parsed is not None:
        return parsed, None
    # exit 0 인데 파싱 불가 — 실제 출력을 담아 원인 규명이 되게 한다(예전엔 args 만 찍어 원인을 잃었다).
    # 제어문자 제거·800자 제한.
    raw = _sanitize_diagnostic((out.stdout or "").strip())[:800]
    if raw:
        return None, f"{_PARSE_FAIL_PREFIX}{raw}"
    # stderr·명령 인자의 UUID 는 job id 가 아니다 — 복구 머리글을 쓰지 않는다.
    stderr = _sanitize_diagnostic((out.stderr or "").strip())[:800]
    return None, f"{_PARSE_FAIL_STDERR_PREFIX}{stderr or _args_for_log(args)}"


def _cli_json(cli: str, *args: str, timeout: int = 120):
    """higgsfield CLI 를 --json 으로 실행하고 파싱 결과 반환(실패 시 None)."""
    data, err = _run_cli_json(cli, *args, timeout=timeout)
    if err:
        print(f"[경고] {err}")
    return data


def _run_cli_command(cli: str, *args: str, timeout: int = 120) -> str | None:
    """JSON 출력이 필요 없는 CLI 명령을 실행한다. 성공은 None, 실패는 표시용 사유를 반환한다."""
    try:
        out = _run_with_tree_kill([*_cli_argv(cli), *args], timeout=timeout)
    except subprocess.TimeoutExpired:
        return f"CLI 시간 초과: {' '.join(args)}"
    if out.returncode != 0:
        return (out.stderr or out.stdout or f"종료 코드 {out.returncode}").strip()[:700]
    return None


def _request_workspace(value) -> dict:
    """서버 요청의 워크스페이스를 에이전트가 사용할 최소 규격으로 정규화한다."""
    value = value if isinstance(value, dict) else {}
    scope = str(value.get("scope") or "unknown").strip().lower()
    workspace_id = str(value.get("id") or "").strip() or None
    name = str(value.get("name") or "").strip() or None
    if scope == "team" and workspace_id:
        return {"scope": "team", "id": workspace_id, "name": name}
    if scope == "personal":
        return {"scope": "personal", "id": None, "name": name}
    return {"scope": "unknown", "id": None, "name": None}


def _workspace_context_from_list(workspaces) -> dict:
    """CLI workspace list에서 현재 선택 컨텍스트를 생성정보용 규격으로 만든다."""
    if not isinstance(workspaces, list):
        return {"scope": "unknown", "id": None, "name": None}
    selected = next(
        (w for w in workspaces if isinstance(w, dict) and w.get("is_selected")),
        None,
    )
    if not selected:
        return {"scope": "unknown", "id": None, "name": None}
    name = str(selected.get("name") or "").strip() or None
    if name:
        workspace_id = str(selected.get("id") or "").strip() or None
        if workspace_id:
            return {"scope": "team", "id": workspace_id, "name": name}
    return {"scope": "personal", "id": None, "name": name}


def _ensure_request_workspace(cli: str, value) -> tuple[str | None, str | None]:
    """요청 워크스페이스로 CLI를 전환하고 실제 선택 상태를 다시 확인한다.

    요청 공간이 unknown이면 현재 CLI 선택값을 추측해 사용하지 않는다. CLI의 마지막 선택 공간은
    다른 요청이나 사용자의 수동 전환이 남긴 전역 상태라, 그대로 생성하면 다른 팀에 과금될 수 있다.

    반환: (검증한 실제 워크스페이스 id, 오류문구). 성공이면 id, 실패면 (None, 사유).
    ★id 를 돌려주는 이유 — 호출부가 그 값을 **생성 자식의 HIGGSFIELD_WORKSPACE_ID 로 박는다**.
     제출 직전에 `is_selected` 를 다시 읽어 정하면, 그 사이 허브가 전역을 바꾼 것을 그대로 따라가
     막으려던 경합을 다시 들여오게 된다.
    """
    target = _request_workspace(value)
    if target["scope"] == "unknown":
        return None, (
            "요청의 워크스페이스 정보가 없습니다. 허브와 에이전트를 최신 버전으로 업데이트한 뒤 "
            "워크스페이스를 다시 선택하고 생성해 주세요"
        )
    workspaces, error = _run_cli_json(cli, "workspace", "list", timeout=60)
    if error or not isinstance(workspaces, list):
        return None, error or "워크스페이스 목록을 확인할 수 없습니다"

    if target["scope"] == "team":
        candidate = next(
            (
                w
                for w in workspaces
                if isinstance(w, dict) and str(w.get("id") or "") == target["id"]
            ),
            None,
        )
    else:
        # CLI 1.x의 개인 공간도 실제 id로 set 해야 한다. API 규격에는 개인 id를 저장하지 않고,
        # 현재 계정 목록에서 name 없는 개인 항목을 찾아 그 id로 전환한다.
        candidate = next(
            (
                w
                for w in workspaces
                if isinstance(w, dict) and not str(w.get("name") or "").strip()
            ),
            None,
        )
    if not candidate or not candidate.get("id"):
        label = target.get("name") or ("개인" if target["scope"] == "personal" else target["id"])
        return None, f"이 계정에서 워크스페이스를 찾을 수 없습니다: {label}"
    if not candidate.get("is_selected"):
        error = _run_cli_command(cli, "workspace", "set", str(candidate["id"]), timeout=60)
        if error:
            return None, f"워크스페이스 전환 실패: {error}"
        _invalidate_account_cycle()  # 전환 성공 — 사이클 snapshot(크레딧·선택 공간) 폐기(3-A)
        workspaces, error = _run_cli_json(cli, "workspace", "list", timeout=60)
        if error or not isinstance(workspaces, list):
            return None, error or "전환 결과를 확인할 수 없습니다"
    selected = next(
        (w for w in workspaces if isinstance(w, dict) and w.get("is_selected")),
        None,
    )
    if not selected or str(selected.get("id") or "") != str(candidate["id"]):
        return None, "워크스페이스 전환 검증에 실패했습니다"
    return str(candidate["id"]), None


# 잡 id(UUID) 추출용 — generate create 가 --wait 조합에서 JSON 대신 평문(잡 id 또는 결과 URL)만
# 내보낸 경우를 대비해, 출력에서 잡 id 를 되찾는다.
_UUID_RE = re.compile(
    r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}"
)


def _extract_created_id(created, cli_error: str | None) -> str | None:
    """비대기 `generate create --json` 응답에서 방금 만든 job_id 를 뽑는다. 실측 응답은 ["<uuid>"] 배열
    이지만 dict{id}·평문도 방어적으로 수용한다. 파싱실패/타임아웃 오류출력에서도 UUID 를 복구한다
    (진짜 실패 메시지 "CLI 실패:" 는 제외 — args 에 박힌 레퍼런스 UUID 를 잘못 잡지 않도록 게이트)."""
    cands: list[str] = []
    if isinstance(created, list):
        for el in created:
            if isinstance(el, str):
                cands.append(el)
            elif isinstance(el, dict) and el.get("id"):
                cands.append(str(el["id"]))
    elif isinstance(created, dict):
        if created.get("id"):
            cands.append(str(created["id"]))
    elif isinstance(created, str):
        cands.append(created)
    for c in cands:
        m = _UUID_RE.search(c)
        if m:
            return m.group(0)
    if cli_error and cli_error.startswith((_PARSE_FAIL_PREFIX, _TIMEOUT_PREFIX)):
        ids = _UUID_RE.findall(cli_error)
        if ids:
            return ids[-1]
    return None


# 아직 '처리중'인 원시 상태값 — 이 상태의 잡을 (모호한 결말에서) 되찾으면 실패로 끝내지 않고 anchor 로
# job_id 만 박고 '확인중(running)' 유지한다. 재조정 패스가 done/failed 로 확정. (done/failed/nsfw 등
# 종료계열은 기존 fulfill 경로가 처리 — 서버 normalize_status 가 최종 매핑.)
_PROCESSING_RAW = {
    "queued", "in_queue", "pending", "created", "waiting", "running", "processing", "in_progress"
}


def _job_status(job: dict) -> str:
    """잡 dict 의 상태 원시값(소문자). 일부 응답은 status 대신 job_status 를 쓰므로 폴백."""
    return str(job.get("status") or job.get("job_status") or "").strip().lower()


# 생성된 잡에 실제로 붙은 입력 이미지 개수 — 모델별 스키마 차이를 모두 커버(pro=params.input_images,
# flash/lite=params.medias[role=image], 스펙명 image_references). 레퍼런스를 붙여 실행했는데 여기서 0 이면
# 힉스필드가 입력 이미지를 안 받은 것(=레퍼런스 미적용 → 엉뚱한 결과)이라, fulfill 전에 방어 실패시킨다.
# 레퍼런스 토큰 → CLI 용 <<<kindN>>>. 두 형태 모두 정규화한다:
#  · @imageN(알약 serialize 형태) — 앞뒤 경계로 foo@image1 오인 방지
#  · <<<image_1>>>/<<<IMAGE1>>>/<<< image 1 >>> 등 변형 — 언더바·대소문자·공백 정리
_MEDIA_REF_AT = re.compile(
    r"(?<![A-Za-z0-9_])@(simage|eimage|image|video|vedio|audio)_?(\d+)(?![A-Za-z0-9_])",
    re.IGNORECASE,
)
_MEDIA_REF_ANGLE = re.compile(
    r"<<<\s*(simage|eimage|image|video|vedio|audio)\s*_?\s*(\d+)\s*>>>",
    re.IGNORECASE,
)


def _canon_kind(raw: str) -> str:
    raw = raw.lower()
    return "video" if raw == "vedio" else ("image" if raw in ("simage", "eimage") else raw)


def _canon_media_ref_tokens(text: str) -> str:
    text = _MEDIA_REF_ANGLE.sub(lambda m: f"<<<{_canon_kind(m.group(1))}{m.group(2)}>>>", text)
    text = _MEDIA_REF_AT.sub(lambda m: f"<<<{_canon_kind(m.group(1))}{m.group(2)}>>>", text)
    return text


# CLI 는 --prompt 값이 통째로 유효한 JSON(object/array)이면 문자열이 아니라 '객체'로 파싱해
# "prompt should be string, got object" 로 거부한다(힉스 웹은 문자열 그대로 받아 정상 생성).
# 작업자가 JSON 형태의 지시서를 프롬프트로 넣는 경우가 있어, 그럴 때 zero-width space 한 글자를
# 맨 앞에 붙여 CLI 가 문자열로 받게 한다(zwsp 는 모델·표시에 보이지 않아 프롬프트 내용은 그대로 보존).
_ZWSP = chr(0x200B)  # zero-width space (U+200B)


def _shield_json_prompt(text: str) -> str:
    s = text.lstrip()
    if s[:1] not in ("{", "["):
        return text
    try:
        json.loads(s)
    except (ValueError, TypeError):
        return text  # 완전한 JSON 이 아니면(뒤에 텍스트 등) CLI 도 문자열로 보므로 그대로 둔다
    return _ZWSP + text


def _job_image_input_count(job: dict) -> int | None:
    """상세 응답이 입력 이미지 스키마를 실제로 제공할 때만 개수를 반환한다.

    None은 '0개'가 아니라 '이 CLI 버전 응답으로는 확인 불가'다. 확인 불가를 실패로 오판하지 않는다.
    """
    params = job.get("params") if isinstance(job, dict) else None
    if not isinstance(params, dict):
        return None
    count = 0
    recognized = False
    for key in ("input_images", "image_references"):
        if key not in params:
            continue
        recognized = True
        v = params.get(key)
        if isinstance(v, list):
            count += sum(1 for x in v if x)
        elif v:
            count += 1
    if "medias" in params:
        recognized = True
    for m in params.get("medias") or []:
        if not isinstance(m, dict):
            continue
        role = str(m.get("role") or "").lower()
        typ = str(m.get("type") or "").lower()
        if typ == "image" or role.startswith(("image", "@image", "start", "@start", "end", "@end")):
            count += 1
    return count if recognized else None


def _cli_version(cli: str) -> str | None:
    """CLI 빌드 버전 문자열(예: '0.2.3'). `higgsfield version` 은 JSON 이 아니라 평문이라 직접 파싱.
    실패해도 None — 버전 보고는 부가정보(없어도 push 진행)."""
    try:
        out = _run_with_tree_kill([*_cli_argv(cli), "version"], timeout=30)
        txt = (out.stdout or out.stderr or "").strip()
    except Exception:  # noqa: BLE001
        return None
    m = re.search(r"\d+\.\d+\.\d+", txt)
    return m.group(0) if m else (txt[:40] or None)


# 사이클 간 사실상 불변인 CLI 조회 캐시 — watch 모드에서 이벤트마다 subprocess 를 다시 띄우지 않게.
# model list 는 10분 TTL(신모델 반영 여지), version 은 프로세스 수명 동안 고정(CLI 교체=재시작).
_CLI_INFO_CACHE: dict = {}


def _cached_models(cli: str):
    ent = _CLI_INFO_CACHE.get("models")
    if ent and time.time() - ent[0] < 600:
        return ent[1]
    models = _cli_json(cli, "model", "list")
    if isinstance(models, list):
        _CLI_INFO_CACHE["models"] = (time.time(), models)
    return models


def _cached_cli_version(cli: str) -> str | None:
    if "version" not in _CLI_INFO_CACHE:
        _CLI_INFO_CACHE["version"] = _cli_version(cli)
    return _CLI_INFO_CACHE["version"]


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


_LOCAL_OPENER = urllib.request.build_opener(_NoRedirect)


def _require_loopback_server(server: str) -> None:
    try:
        parsed = urlparse(server)
        valid = (parsed.scheme in ("http", "https") and parsed.hostname in
                 ("127.0.0.1", "::1", "localhost") and not parsed.username and not parsed.password)
        parsed.port  # 잘못된 포트 문자열과 범위를 검증한다.
    except ValueError:
        valid = False
    if not valid:
        raise ValueError("--server는 이 PC의 로컬 허브(127.0.0.1, ::1, localhost)여야 합니다")


def _http(method: str, url: str, token: str | None = None, body: dict | None = None, timeout: int = 60,
          *, hf_email: str | None = None, response_headers: dict | None = None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method)
    req.add_header("Content-Type", "application/json")
    if hf_email is not None:  # 빈 값도 명시한다. 헤더 생략은 구 작업자 전용이다.
        req.add_header("X-MVHub-HF-Email", hf_email)
    if _balance_pair_secret and '/api/ingest' in url:
        req.add_header('X-MVHub-Agent-Key', _balance_pair_secret)
    if token:
        req.add_header("Authorization", f"Bearer {token}")
    try:
        with _LOCAL_OPENER.open(req, timeout=timeout) as r:
            if response_headers is not None:
                response_headers["hf_check"] = r.headers.get("X-MVHub-HF-Check")
            return r.status, json.loads(r.read().decode() or "null")
    except urllib.error.HTTPError as e:
        if response_headers is not None:
            response_headers["hf_check"] = (e.headers or {}).get("X-MVHub-HF-Check")
        detail = e.read().decode("utf-8", "replace")
        return e.code, detail
    except (urllib.error.URLError, TimeoutError, OSError, json.JSONDecodeError, UnicodeDecodeError) as e:
        # ★일시 네트워크 오류로 에이전트를 죽이지 않는다 — 롱폴(_wait_event)은 관대하게 재대기하면서
        # 정작 작업 경로(push/claim/보고)는 sys.exit 로 종료하던 비대칭이, 와이파이 순단·서버 재시작
        # 한 번에 팀원 PC 의 에이전트를 조용히 죽였다. 호출부는 전부 status!=200 을 소프트 실패로
        # 처리하므로 0 을 돌려주면 다음 사이클/롱폴에서 자동 재시도된다.
        # (read timeout 은 URLError 가 아니라 socket.timeout=OSError 로 올 수 있어 함께 잡는다 —
        #  깨진 JSON/UTF-8 응답도 서버 반영 여부를 모르므로 같은 미확인(0)으로 처리한다.)
        print(f"[경고] 서버 연결 실패({url.split('?')[0]}): {e} — 다음 사이클에 재시도")
        return 0, str(e)


# ── Hub gen-request HTTP 계약 어댑터 ────────────────────────────────────
# 실행 오케스트레이션은 URL·쿼리 형식을 직접 만들지 않는다. 서버 계약 변경 시 이 구간과
# backend/tests/test_agent_contracts.py 만 먼저 확인한다(단일 파일 배포 계약은 유지).
def _gen_request_url(
    server: str,
    rid: str | None = None,
    action: str | None = None,
    query: dict | None = None,
) -> str:
    url = f"{server.rstrip('/')}/api/gen-requests"
    if rid is not None:
        url += f"/{quote(str(rid), safe='')}"
    if action:
        url += f"/{action}"
    if query:
        url += f"?{urlencode(query)}"
    return url


def _claim_pending(server: str, token: str, limit: int, agent_id: str, account: _SubmissionAccount):
    # 목록 형식은 유지하고 응답 헤더에서만 허브의 계정 판정을 확인한다.
    query = {"limit": limit, "capability": "workspace,submission-stage,asset-content,media-v2,audio-models-v1,video-voice-v1,kling-45-v2"}
    if agent_id:
        query["agent_id"] = agent_id
    headers = {}
    status, rows = _http(
        "GET",
        _gen_request_url(server, action="pending", query=query),
        token=token,
        hf_email=account.email or "",
        response_headers=headers,
    )
    check = headers.get("hf_check")
    if status == 200 and check in ("ok", "standalone"):
        account.confirmed = True
    elif status == 200:
        # 구 허브가 이미 선점해 준 경우에도 업로드·생성 없이 반환한다.
        if check or rows:
            account.hold(check if check in ("mismatch", "unknown") else "legacy")
        for row in rows if isinstance(rows, list) else []:
            if row.get("claim_phase") == "claimed":
                _release_claim(server, token, row["id"], agent_id)
        return status, []
    return status, rows


def _pending_exists(server: str, token: str) -> bool:
    # 깨움 조회도 유료 claim 가능성을 묻는 에이전트 계약의 일부다. 신 서버는 이 선언으로
    # 구 에이전트만 차단하고, 구 서버는 모르는 query를 무시해 그대로 동작한다.
    status, body = _http(
        "GET",
        _gen_request_url(
            server,
            action="pending-exists",
            query={
                "capability": "workspace,submission-stage,asset-content,media-v2,audio-models-v1,video-voice-v1,kling-45-v2",
                "agent_id": _agent_instance_id(),
            },
        ),
        token=token,
    )
    return status == 200 and isinstance(body, dict) and body.get("pending") is True


def _retry_pause(attempt: int, base: float = 0.5, cap: float = 2.0) -> None:
    """멱등 HTTP 보고 재시도 사이의 짧은 지연(지수+jitter, 상한 소).

    종전엔 일시 장애(0/5xx)에 쉼 없이 3연속 호출했다 — 순단 중 같은 실패를 즉시 반복할 뿐이다.
    총 지연 상한을 작게 유지해(3회 기준 최대 ≈3.5초) claim lease 안에서 끝난다. 4xx 는 각
    호출부가 종전대로 즉시 중단한다. 첫 시도 전에는 부르지 않는다."""
    delay = min(cap, base * (2 ** attempt)) * (0.5 + random.random() / 2)
    time.sleep(delay)


def _begin_submission(
    server: str,
    token: str,
    rid: str,
    agent_id: str,
    submission_fingerprint: dict | None = None,
) -> bool:
    """신 서버의 staged claim을 실제 CLI 호출 직전에 submitting으로 전환한다.

    서버가 전이를 적용한 직후 응답만 유실될 수 있으므로 일시 장애는 멱등 API로 재확인한다.
    명시적인 4xx는 소유권 상실이므로 즉시 중단한다.
    """
    url = _gen_request_url(
        server,
        rid,
        "begin-submission",
        {"agent_id": agent_id, "capability": "media-v2,audio-models-v1,video-voice-v1,kling-45-v2"},
    )
    account = getattr(_submission_context, "account", None)
    for attempt in range(3):
        headers = {}
        kwargs = {"token": token, "timeout": 15, "hf_email": (account.email if account else None) or ""}
        if submission_fingerprint is not None:
            kwargs["body"] = submission_fingerprint
        status, body = _http("POST", url, response_headers=headers, **kwargs)
        if status == 200:
            return not isinstance(body, dict) or body.get("applied", True) is not False
        if status == 409 and account and headers.get("hf_check") in ("mismatch", "unknown"):
            account.hold(headers["hf_check"])
        if 400 <= status < 500:
            return False
        if attempt < 2:
            _retry_pause(attempt)
    return False


def _release_claim(
    server: str,
    token: str,
    rid: str,
    agent_id: str,
) -> bool:
    """유료 CLI를 호출하지 못한 claimed 요청을 즉시 pending으로 반환한다."""
    status, _ = _http(
        "POST",
        _gen_request_url(server, rid, "release-claim", {"agent_id": agent_id}),
        token=token,
    )
    return status == 200


def _require_submission_recovery(
    server: str, token: str, rid: str, reason: str | None = None,
) -> bool:
    """CLI 호출 뒤 job_id가 없는 모호한 결말을 자동 재생성 금지 상태로 보고한다."""
    url = _gen_request_url(server, rid, "recovery-required")
    kwargs = {"token": token, "timeout": 15}
    # CLI 오류 뒤에 붙은 명령 인자까지 전송 직전에 정제하고, 그 뒤 길이를 제한한다.
    diagnostic = _sanitize_diagnostic(reason).strip()[:700]
    if diagnostic:
        kwargs["body"] = {"reason": diagnostic}
    for attempt in range(3):
        status, body = _http("POST", url, **kwargs)
        if status == 200:
            return not isinstance(body, dict) or body.get("applied", True) is not False
        if 400 <= status < 500:
            return False
        if attempt < 2:
            _retry_pause(attempt)
    return False


def _list_reconcile_candidates(server: str, token: str):
    return _http("GET", _gen_request_url(server, action="reconcile-candidates"), token=token)


def _list_recovery_probes(server: str, token: str):
    # kling-45-v2: 새 Kling 4.5 완성 대조를 아는 에이전트만 그 복구를 조사한다(배포 1218d 리뷰 B-01 — 옛 서버는 모르는 query 를 무시)
    return _http("GET", _gen_request_url(server, action="recovery-probes", query={"capability": "kling-45-v2"}), token=token)


def _report_recovery_probe(
    server: str,
    token: str,
    rid: str,
    outcome: str,
    candidate_count: int,
    job_id: str | None = None,
    *,
    submission_token: str | None = None,
) -> dict | None:
    body = {"outcome": outcome, "candidate_count": candidate_count}
    if submission_token is not None:
        body["submission_token"] = submission_token
    if job_id:
        body["job_id"] = job_id
    status, data = _http(
        "POST",
        _gen_request_url(server, rid, "recovery-probe", {"capability": "kling-45-v2"}),
        token=token,
        body=body,
    )
    if status != 200 or not isinstance(data, dict) or data.get("applied") is False:
        return None
    return data


_GENERATE_READ_ACTIONS = frozenset({"list", "get"})


def _read_generate_json(cli: str, action: str, *args: str, timeout: int = 120):
    """자동 조사가 쓸 수 있는 HF 명령을 list/get으로 구조적으로 제한한다."""
    if action not in _GENERATE_READ_ACTIONS:
        raise ValueError(f"읽기 전용 조사에서 금지된 generate action: {action}")
    return _cli_json(cli, "generate", action, *args, timeout=timeout)


def _probe_epoch(value) -> float | None:
    if isinstance(value, (int, float)):
        number = float(value)
        return number / 1000.0 if number > 10_000_000_000 else number
    text = str(value or "").strip()
    if not text:
        return None
    try:
        number = float(text)
        return number / 1000.0 if number > 10_000_000_000 else number
    except ValueError:
        pass
    try:
        parsed = datetime.fromisoformat(text.replace("Z", "+00:00"))
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=timezone.utc)
        return parsed.timestamp()
    except ValueError:
        return None


def _probe_value(value) -> str:
    if isinstance(value, bool):
        return "true" if value else "false"
    return str(value).strip().lower()


def _job_reference_roles(medias) -> list[str]:
    roles: list[str] = []
    if not isinstance(medias, list):
        return roles
    for media in medias:
        if not isinstance(media, dict):
            continue
        data = media.get("data")
        fallback = data.get("type") if isinstance(data, dict) else ""
        roles.append(_probe_role(media.get("role"), fallback))
    return sorted(roles)


def _recovery_role(role) -> str:
    """대조용 역할 — 앱은 image1·start·imagereferences 로, HF 응답은 image·startimage 로 적는다(2026-12-29 실측 145건).
    저장 지문은 그대로 두고 비교할 때만 맞춘다. 서버 repo/generations._probe_role_kind 와 같은 규칙."""
    role = re.sub(r"(references|\d+)$", "", str(role))
    return {"start": "startimage", "end": "endimage"}.get(role, role)


# 단일 파일로 배포하므로 서버 seedance_draft.DRAFT_MODELS와 같은 값을 둔다.
_DRAFT_MODELS = {
    "seedance_2_5": {"resolution": "480p", "finishes": ("1080p", "4k"), "remote_options": False,
                     "expiry": "Seedance 2.5 draft has expired", "strict_recovery": False},
    "kling_4_5_preview": {"resolution": "480p", "finishes": ("1080p",), "remote_options": True,
                          "expiry": None, "strict_recovery": True},
}


def _uses_remote_draft_options(request: dict) -> bool:
    rule = _DRAFT_MODELS.get(request.get("model"))
    return bool(rule and rule["remote_options"] and (request.get("params") or {}).get("draft_job_id"))


def _draft_identity_match(rule: dict, options: dict, params: dict) -> bool | None:
    """충돌은 False, 식별값 누락·대소문자 차이는 None. 완성의 기본값 draft=False는 생략될 수 있다."""
    original = options.get("draft_job_id")
    candidate = params.get("draft_job_id")
    resolution = params.get("resolution")
    draft = params.get("draft")
    case_only = False
    for actual, expected in ((resolution, options.get("resolution")), (candidate, original)):
        if isinstance(actual, str) and actual.strip() and actual != expected:
            if not isinstance(expected, str) or actual.casefold() != expected.casefold():
                return False
            case_only = True
    if isinstance(draft, bool) and draft is not options.get("draft"):
        return False
    if case_only:
        return None
    if original:
        if resolution not in rule["finishes"] or candidate != original or draft not in (False, None):
            return None
    elif resolution != rule["resolution"] or draft is not True:
        return None
    return True


def _matches_submission_fingerprint(request: dict, job: dict) -> bool | None:
    """None은 대조 불충분이다. 후보 없음으로 보고하면 재큐가 열리므로 구분한다."""
    fingerprint = request.get("fingerprint")
    if not isinstance(fingerprint, dict):
        return False
    model = job.get("job_set_type") or job.get("job_type")
    if str(model or "") != str(fingerprint.get("model") or ""):
        return False
    options = fingerprint.get("params") or {}
    rule = _DRAFT_MODELS.get(model)
    strict = rule and rule["strict_recovery"]
    draft_request = strict and (options.get("draft") is True or options.get("draft_job_id"))
    if not job.get("id") and not draft_request:
        return False
    params = job.get("params")
    if isinstance(params, dict):
        params = audio_stored_params(model, params)
    if (
        isinstance(params, dict) and "prompt" not in params
        and fingerprint.get("prompt_sha256") == hashlib.sha256(b"").hexdigest()
        and (
            model in UPSCALE_MODELS or model in _PROMPT_OPTIONAL_MODELS
            or (model in _KLING_IMAGE_MODELS
                and (fingerprint.get("params") or {}).get("mode") == "image-to-video")
        )
    ):
        params = {**params, "prompt": ""}  # prompt 생략 조합만 허용해 음성 대사의 의도적 제거를 보존한다.
    created_at = _probe_epoch(job.get("created_at"))
    submitted_at = _probe_epoch(request.get("submission_started_at"))
    recovery_at = _probe_epoch(request.get("recovery_required_at"))
    # 서버 begin 직전/CLI 시계 오차 2분을 허용하되, 복구 격리 뒤 생긴 동명 작업은 후보에서 뺀다.
    if created_at is not None and submitted_at is not None and created_at < submitted_at - 120:
        return False
    if created_at is not None and recovery_at is not None and created_at > recovery_at + 120:
        return False
    if not isinstance(params, dict):
        return None if draft_request else False
    identity = _draft_identity_match(rule, options, params) if draft_request else None
    finish = draft_request and options.get("draft_job_id")
    if finish and identity is False:
        return False
    # 완성은 초안 제출 때 바뀐 글·참고 역할을 이어받을 수 있다. 같은 원본·화질이거나 식별값이 빠져 판정할 수 없으면(None)
    #  글·역할 차이로 False(no_match → 재큐)를 내지 않는다(배포 1218d 리뷰 B-02). 충돌(False)은 위에서 이미 끝났다.
    same_finish = finish and identity is not False
    if not isinstance(params.get("prompt"), str):
        return None if draft_request else False
    candidate_prompt = re.sub(r"\s+", " ", params["prompt"].lstrip(_ZWSP)).strip()
    if hashlib.sha256(candidate_prompt.encode("utf-8")).hexdigest() != fingerprint.get(
        "prompt_sha256"
    ):
        return None if same_finish else False

    for key, expected in options.items():
        if draft_request and key in ("draft", "resolution", "draft_job_id"):
            continue  # 식별값은 위에서 누락과 충돌을 구분했다.
        if key == "duration" and options.get("mode") == "video_edit":
            continue  # 수정은 넣은 영상 길이가 적힌다(Happy Wan 2초 → 3초, 2026-12-07 실측). 서버 _probe_key 도 같은 규칙.
        # HF 목록이 기본값을 생략할 수 있어 없는 키는 중립으로 둔다. 명시된 값의 충돌은 제외한다.
        if key in params and _probe_value(params[key]) != _probe_value(expected):
            return False

    expected_roles = sorted(_recovery_role(role) for role in (fingerprint.get("reference_roles") or []))
    candidate_roles = sorted(_recovery_role(role) for role in _job_reference_roles(params.get("medias")))
    if model in UPSCALE_MODELS:
        # 응답은 원본을 video·video_references 어느 쪽으로도 적을 수 있다 — 업스케일은 종류로만 맞춘다(Codex 독립 리뷰 1차 중간)
        candidate_roles = sorted(_upscale_role(role) for role in candidate_roles)
    # 공급자가 입력 메타를 통째로 누락한 검증실패 결과도 찾을 수 있게 빈 목록은 중립으로 둔다.
    if candidate_roles and candidate_roles != expected_roles:
        return None if same_finish else False
    if created_at is None or submitted_at is None or not job.get("id"):
        return None if draft_request else False
    if draft_request:
        return identity
    if strict and (params.get("draft_job_id") or params.get("draft") is True):
        return False
    return True


def recovery_probe_pass(
    server: str,
    token: str,
    cli: str,
    budget_end: float | None = None,
    account_email: str | None = None,
    prefetched: tuple | None = None,
) -> int:
    """모호한 제출을 최신 목록에서 읽기만 해 찾고, 유일 후보만 기존 placeholder에 앵커한다.
    prefetched: 같은 패스의 쉬는 판정이 이미 받은 `_list_recovery_probes` 응답 — 다시 묻지 않는다.

    ★예산이 없어도 **후보 조회와 첫 1건의 처리 시도**는 한다(2026-09-13). 종전엔 진입부에서
     통째로 돌아갔는데 그것이 **회귀**였다 — `tracking_pass` 의 직접 확인은 조회 하나에 15초를
     받으므로(`_DIRECT_CHECK_TIMEOUT_SECONDS`) 패스 예산 10초를 넘겨 돌아오는 일이 있고, 그러면
     이 경로가 **매 패스 통째로 건너뛰어진다**. 코덱스 재현(활성 64건·조회 15초·4패스):
     예산 도입 전 앵커 **1건** -> 도입 후 **0건**, 복구 요청이 그대로 남았다.
     재조정(`reconcile_pass`)은 이미 같은 이유로 '후보 조회와 첫 1건' 예외를 갖고 있다.

    ★'첫 1건' 은 성공이 아니라 **시도**다(코덱스). 성공만 세면 서버 장애 때 16건 전부를 강제
     보고하게 된다 — 단순 합산으로 CLI 120초 + 보고 16x60초.

    ★처리 순서는 **회전 순서 그대로**다. 종전처럼 저장된 unique 를 먼저 다 훑고 미조사를 뒤로
     미루면 커서를 둬도 실행 순서가 종류별로 고정돼 뒤가 굶는다(코덱스 반례: 후보
     [미조사 P, 저장된 U] 에서 U 가 예산을 다 쓰면 P 는 영영 조사되지 않는다).

    ★종전과 달라지는 것(계약 변경으로 문서화한다 — 코덱스 확인):
     · `budget_end=None`(무제한)이어도 **CLI 조회가 실패하면 그 패스를 끝낸다**. 종전에는
       저장된 unique 를 먼저 다 앵커한 뒤 CLI 를 불렀으므로 같은 패스에서 앵커가 됐다.
       지금은 회전 순서대로 처리하므로 뒤로 밀리고, **다음 패스에서 앵커된다**.
     · 첫 보고 보장(보장 2)은 예산 없는 **저장된 unique 를 만나면 거기서 멈춘다**.

    ★알려진 한계 — 이번 범위 밖이다.
     · 공정성의 범위는 **서버가 준 창(최대 16건) 안**이다. 17번째 이후는 서버 LIMIT 때문에
       조회에 아예 안 나온다(서버 질의를 바꿔야 하는 별건).
     · 커서는 **프로세스 메모리**다 — 에이전트를 다시 켜면 앞에서 다시 본다(재조정과 같다).
     · 진행 보장 + '시작한 호출은 정상 timeout' 계약 때문에 **롱폴 주기(약 25초)는 보장되지
       않는다**. 최악은 CLI 120초 + 보고 60초가 그 위에 붙는다.
    """
    status, data = prefetched or _list_recovery_probes(server, token)
    requests = data.get("requests") if status == 200 and isinstance(data, dict) else None
    if not isinstance(requests, list) or not requests:
        return 0
    scope = _reconcile_scope(server, account_email)  # (서버, 계정) — 재조정과 같은 범위 규칙
    anchored = 0
    attempted = 0  # 이번 패스에서 **처리 시도**한 요청 수. 0 이면 예산이 없어도 한 건은 한다.
    reported = 0  # 이번 패스에서 **시작한** 보고 HTTP 수(실패도 센다 — 예외를 소비해야 폭주가 없다)
    jobs: list | None = None  # CLI 목록 — 첫 미조사 요청에서 **패스당 한 번만** 늦게 부른다
    list_saturated = False
    oldest_listed: float | None = None
    for request in _rotate_after(requests, _RECOVERY_CURSOR.get(scope), key="id"):
        if not isinstance(request, dict) or not request.get("id"):
            continue  # 훑기만 한 것은 시도로 세지 않는다
        rid = str(request["id"])
        submission_token = request.get("submission_token")
        # 저장된 unique = CLI 없이 앵커만 다시 보내는 경로. **어느 보장을 받는지가 달라** 먼저 가른다.
        recorded_job_id = request.get("recovery_probe_job_id")
        saved_unique = bool(
            request.get("recovery_probe_status") == "unique" and recorded_job_id
        )
        # ★예산이 없어도 지나가는 **두 가지 보장**.
        #  1. 첫 1건의 처리 시도 — 이게 없으면 앞 단계가 예산을 넘길 때 이 경로가 영영 0회다.
        #  2. CLI 목록을 이미 샀으면 **첫 보고까지** 간다 — 그 비용(최대 120초)이 통째로
        #     버려지지 않게. 목록을 산 직후의 요청이 '창 가득참' 으로 **보류**되면 시도는 1건이
        #     되지만 보고는 0건이라, 보장 1 만으로는 그 패스가 결론을 하나도 못 남긴다.
        #     (2026-11-26 부터 시각을 읽은 '창 밖'은 보류가 아니라 unreachable 보고다 — 보류는
        #      시각을 비교할 수 없을 때만 남는다.)
        #     ★저장된 unique 앵커는 보장 2에 **들지 않는다**(코덱스 재현): 보류 사이에 낀
        #      앵커 15건이 전부 시작돼 한 패스가 912초가 됐다. 보장 2는 '첫 보고까지 가는 길'
        #      이지 앵커 허가가 아니다.
        reaching_first_report = jobs is not None and reported == 0 and not saved_unique
        if attempted and not reaching_first_report and not _budget_allows(budget_end):
            break
        # 유일 후보 기록 뒤 앵커 응답만 유실된 경우 최신 목록을 다시 추측하지 않고, ledger에
        # 저장한 같은 job_id만 재전송한다. create 계열 호출은 여전히 이 경로에 없다.
        if saved_unique:
            attempted += 1
            _RECOVERY_CURSOR[scope] = rid  # 시도 기준 — 실패해도 다음 패스는 그 다음부터
            if _anchor(server, token, rid, str(recorded_job_id), verifying=True,
                       from_probe=True, submission_token=submission_token):
                anchored += 1
                print(f"  ✓ 모호한 제출 자동 복구 재시도: {str(recorded_job_id)[:8]}")
            continue
        if jobs is None:
            # ★커서를 CLI 를 **부르기 전에** 옮긴다(코덱스 재현). `_run_cli_json` 은
            #  `TimeoutExpired` 만 잡으므로 실행 파일이 없거나 권한이 없으면 예외가 그대로
            #  올라간다 — 호출 뒤에 옮기면 그 요청이 **매 패스 앞을 막고** 뒤는 영영 못 본다.
            _RECOVERY_CURSOR[scope] = rid
            jobs = _read_generate_json(cli, "list", "--size", "100", timeout=120)
            if not isinstance(jobs, list):
                # 조회 실패 — 이 요청을 **시도한 것으로** 세고 끝낸다. 다음 패스가 이어받는다.
                attempted += 1
                break
            list_saturated = len(jobs) >= 100
            # 창(최신 100건)의 가장 오래된 생성 시각 — 창이 제출 시점까지 거슬러 올라가면, 포화여도
            # 제출 구간 전체를 본 것이라 '없음'을 확정할 수 있다.
            listed_epochs = [
                epoch
                for job in jobs
                if isinstance(job, dict)
                for epoch in (_probe_epoch(job.get("created_at")),)
                if epoch is not None
            ]
            oldest_listed = min(listed_epochs) if listed_epochs else None
            # 'unreachable' 은 받은 잡 **전부**의 시각을 읽었을 때만 — 일부만 읽으면 창이 실제보다 짧게
            # 잡혀 덮는데도 창 밖으로 판정할 수 있다(Claude 합의 검토 낮음 1). 그때는 보류로 둔다.
            all_listed_dated = len(listed_epochs) == sum(1 for job in jobs if isinstance(job, dict))
        matches_by_id = {}
        incomplete = False
        for job in jobs:
            if not isinstance(job, dict):
                continue
            match = _matches_submission_fingerprint(request, job)
            if match is None:
                incomplete = True
            elif match:
                matches_by_id[str(job["id"])] = job
        matches = list(matches_by_id.values())
        if incomplete:
            # 다른 후보의 원격 번호가 빠졌다면 일치 1건도 유일하다고 볼 수 없다.
            matches = []
            outcome = "unreachable"
        elif len(matches) == 1:
            outcome = "unique"
        elif matches:
            outcome = "multiple"
        else:
            # 최신 창이 꽉 찼어도, 창의 가장 오래된 잡이 제출 시각(시계 오차 2분 포함)보다
            # 앞서면 제출 구간 전체를 본 것이므로 '없음'을 확정한다 — 이력이 늘 100건 이상인
            # 계정에서 no_match 가 영구 보류돼 복구 카드가 안 풀리던 문제의 수정. 제출 이후
            # 100건 이상이 새로 쌓여 후보가 창 밖으로 밀렸을 수 있는 경우만 보류한다
            # (CLI list 에는 cursor 계약이 없어 더 과거는 못 본다).
            submitted_at = _probe_epoch(request.get("submission_started_at"))
            window_covers_submission = (
                submitted_at is not None
                and oldest_listed is not None
                and oldest_listed <= submitted_at - 120
            )
            # ★꽉 찬 창에서 시각을 하나라도 못 읽으면 창이 덮는지 보기 **전에** 보류한다(Codex 독립 리뷰 중간):
            #  지문 대조는 시각 없는 잡을 후보에서 빼므로(_matches_submission_fingerprint) 다른 잡이 창을
            #  덮어 보여도 '없음'을 확정할 수 없고, 창 밖이라 단정할 수도 없다(Codex 설계 검토 2).
            if list_saturated and (submitted_at is None or oldest_listed is None or not all_listed_dated):
                print("  ⚠ 모호한 제출 조사 보류 — 최신 100건 창이 가득 참(시각 비교 불가)")
                # ★보류도 이 요청을 **검토한 결과**다(코덱스) — 보고 건수를 채우려고 없는
                #  no_match 를 만들지 않는다. 커서는 옮겨 다음 패스가 뒤를 보게 한다.
                attempted += 1
                _RECOVERY_CURSOR[scope] = rid
                continue
            if list_saturated and not window_covers_submission:
                # 지금 최신 100건 창이 제출 확인 구간을 포함하지 않는다 — 'unreachable' 로 보고해 서버가
                #  자동 조사에서 뺀다. 안 그러면 결론 없이 매 패스 CLI 목록을 다시 사고 보류 줄만 찍었다
                #  (2026-11-26 dev: 2건이 약 28초마다). 보고는 no_match 와 같은 아래 공통 구간을 지난다.
                outcome = "unreachable"
            else:
                outcome = "no_match"
        # ★새 HTTP 를 시작하기 **직전에 다시 본다**(코덱스 재현). 루프 top 검사와 여기 사이에는
        #  위의 지문 대조(최대 100건)가 있어 그동안에도 시간이 흐른다 — "루프 top 한 곳이면
        #  충분하다" 는 내 판단이 틀렸다. 첫 보고는 위 보장 2가 통과시키므로 여기 안 걸린다.
        if reported and not _budget_allows(budget_end):
            break
        attempted += 1
        reported += 1  # ★HTTP **시작 전에** 올린다 — 실패해도 예외는 소비된다
        _RECOVERY_CURSOR[scope] = rid
        job_id = str(matches[0]["id"]) if len(matches) == 1 else None
        recorded = _report_recovery_probe(
            server, token, rid, outcome, len(matches), job_id, submission_token=submission_token
        )
        if not recorded:
            continue
        effective_outcome = recorded.get("outcome", outcome)
        if effective_outcome == "unreachable":
            print("  ⚠ 모호한 제출 자동 확인 불가 — 조회 범위 또는 작업 식별 정보 부족(카드 정보에서 정리)")
        effective_job_id = recorded.get("job_id") if effective_outcome == "unique" else None
        anchor_done = False
        if effective_job_id:
            # ★앵커는 **따로** 예산을 본다 — 필수 보고 예외가 앵커까지 끌고 가면 한 패스가 60초를
            #  더 쓴다. unique 는 서버에 이미 저장됐으니 다음 패스가 CLI 없이 그 id 로 앵커한다.
            if not _budget_allows(budget_end):
                print("  … 예산 소진 — 앵커는 다음 패스에서(서버에 job_id 저장됨)")
                break
            if _anchor(server, token, rid, str(effective_job_id), verifying=True,
                       from_probe=True, submission_token=submission_token):
                anchored += 1
                anchor_done = True
                print(f"  ✓ 모호한 제출 자동 복구: {str(effective_job_id)[:8]}")
        if not anchor_done and effective_outcome in {"unique", "multiple"}:
            print(
                f"  ⚠ 모호한 제출 후보 {recorded.get('candidate_count', len(matches))}개 "
                "— 자동 재실행 보류"
            )
    return anchored


def _wait_event(server: str, token: str, timeout: int = 35, wait_seconds: int | None = None):
    """롱폴 — 서버가 내 계정 이벤트(생성요청/동기화)가 생길 때까지 잡고 있다 반환.
    반환: reason('gen-request'|'sync') | None(타임아웃=idle 또는 일시 네트워크 오류 → 재대기).
    30초 고정 폴링을 대체 — 평소엔 여기서 조용히 대기하다 액션 순간 즉시 깨어난다.
    wait_seconds: 허브가 붙잡을 시간(1~25) — 추적 중인 작업의 다음 확인 시각까지만. timeout(소켓 시한)은 그대로 둔다:
    인자를 모르는 옛 허브가 25초 붙잡아도 끊지 않게."""
    url = f"{server}/api/agent/wait" + (f"?timeout={int(wait_seconds)}" if wait_seconds else "")
    req = urllib.request.Request(url, method="GET")
    req.add_header("Authorization", f"Bearer {token}")
    try:
        with _LOCAL_OPENER.open(req, timeout=timeout) as r:
            d = json.loads(r.read().decode() or "null")
            return d.get("reason") if isinstance(d, dict) and d.get("wake") else None
    except urllib.error.HTTPError as e:
        if e.code == 401:
            # 세션 만료 — 즉시 종료하지 않고 호출자(main 루프)가 자동 재로그인을 시도하게 알린다.
            # (며칠 상주하다 만료되면 수동 재시작이 필요하던 것을 자가 복구로.)
            return "__reauth__"
        # 허브 활성화 관문 503·500 은 곧바로 다시 물어도 같다 — 쉬지 않으면 바퀴마다 CLI·HTTP 가 초당 한 번꼴로 돈다.
        time.sleep(3)
        return None
    except (urllib.error.URLError, TimeoutError, OSError):
        time.sleep(3)  # 서버 일시 불가/타임아웃 → 잠깐 쉬고 재대기(폭주 방지)
        return None


def login(server: str, email: str, password: str) -> str:
    status, body = _http("POST", f"{server}/api/auth/login", body={"email": email, "password": password})
    if status != 200 or not isinstance(body, dict) or not body.get("token"):
        sys.exit(f"[오류] 허브 로그인 실패(status={status}): {body}")
    acc = body.get("account") or {}
    print(f"[로그인] {acc.get('name') or email} · {acc.get('status')} · 역할={','.join(acc.get('global_roles') or [])}")
    return body["token"]


def _request_local_pair(server: str, secret: str):
    """test_dev 브라우저 로그인 계정을 로컬 일회성 키로 교환한다."""
    return _http(
        "POST",
        f"{server}/api/agent/local-pair-token",
        body={"secret": secret},
    )


def wait_for_local_pair(server: str, secret: str) -> tuple[str, str]:
    """브라우저 로그인 완료까지 대기한 뒤 (세션 토큰, 이메일)을 반환한다."""
    print("[연결] 브라우저 로그인을 기다립니다. CMD에 이메일/비밀번호를 입력할 필요가 없습니다.")
    while True:
        status, body = _request_local_pair(server, secret)
        if status == 200 and isinstance(body, dict) and body.get("token") and body.get("email"):
            print(f"[연결] 브라우저 계정 자동 연결: {body['email']}")
            return body["token"], body["email"]
        if status in (403, 404):
            sys.exit(f"[오류] 로컬 에이전트 자동 연결 실패(status={status}): {body}")
        time.sleep(1)


# NOTE: 아래 _role_flag / _param_flags / _dominant_uid / _cli_json 은 backend cli_bridge 의
#       _media_flag(역할명 동일) / _param_args / parse_job(uid 추출) / _run_json 과 대응한다.
#       push_agent 는 표준 라이브러리만 써야 해(팀원 무설치) cli_bridge 를 import 못 한다 →
#       의도적 중복. 한쪽을 고치면 다른 쪽도 같이 맞춰라(특히 param 필터 규칙).
_ROLE_TO_FLAG = {
    "@image": "--image", "@video": "--video", "@start": "--start-image",
    "@end": "--end-image", "@audio": "--audio",
}


def _role_flag(role: str) -> str:
    key = (role or "").lower()
    if key in {"video", "audio", "image_references", "video_references", "audio_references", "input_video"}:
        return "--" + key.replace("_", "-")
    for prefix, flag in _ROLE_TO_FLAG.items():
        if key.startswith(prefix):
            return flag
    return "--image"


# CLI 1.x: Seedance 는 옛 --medias 를 제거하고 역할별 references 플래그(반복)를 받는다.
_MEDIA_ROLE_TO_REF_FLAG = {
    "image": "--image-references", "video": "--video-references", "audio": "--audio-references",
}


def _seedance_ref_args(media_ids: list) -> list:
    """[(role, upload_id)] → [--image-references, id, --video-references, id, ...].
    역할별 *-references 플래그는 upload id(또는 파일경로)를 받고, 여러 개는 반복 전달한다."""
    out: list = []
    for role, mid in media_ids:
        out += [_MEDIA_ROLE_TO_REF_FLAG.get(role, "--image-references"), mid]
    return out


def _uses_single_start_image(model: str) -> bool:
    return (model or "").startswith("seedance")


def _role_key(ref: dict) -> str:
    return (ref.get("role") or "").lower()


def _is_image_ref(ref: dict) -> bool:
    role = _role_key(ref)
    return ref.get("type") == "image" or role.startswith(("@image", "@start", "@end"))


def _is_start_ref(ref: dict) -> bool:
    return _role_key(ref).startswith("@start")


def _is_end_ref(ref: dict) -> bool:
    return _role_key(ref).startswith("@end")


def _is_omni_media_ref(ref: dict) -> bool:
    role = _role_key(ref)
    if _is_start_ref(ref) or _is_end_ref(ref):
        return False
    return role.startswith(("@image", "@video", "@audio")) or ref.get("type") in ("image", "video", "audio")


def _media_role(ref: dict) -> str:
    role = _role_key(ref)
    typ = ref.get("type")
    if role.startswith("@video") or typ == "video":
        return "video"
    if role.startswith("@audio") or typ == "audio":
        return "audio"
    return "image"


def _refs_for_cli(model: str, refs: list) -> tuple[list, str | None]:
    kind = UPSCALE_MODELS.get(model)
    if kind:
        # 원본 1개를 종류로 확인하고 역할을 CLI 인자 이름으로 바꾼다 — 화면은 image_references·video_references,
        # MCP 는 @Image1·@Video1, 동기화본은 video 로 와도 같은 플래그로 나간다(Codex 설계 확인 P1-2)
        if len(refs) != 1 or not isinstance(refs[0], dict) or refs[0].get("type") != kind or not refs[0].get("file_path"):
            return [], f"업스케일에는 원본 {'영상' if kind == 'video' else '이미지'} 1개가 필요합니다"
        return [{**refs[0], "role": f"{kind}_references"}], None
    if model in AUDIO_MODELS_V1:
        error = audio_reference_error(model, {}, refs)
        if error:
            return [], error
    if model == "draw_to_video":
        if (len(refs) != 2 or any(not isinstance(ref, dict) or not ref.get("file_path") for ref in refs)
                or {(ref.get("type"), ref.get("role")) for ref in refs} != {("video", "video"), ("image", "image_references")}):
            return [], "영상 수정에는 원본 영상 1개와 수정 그림 1장이 필요합니다"
    if model == "text2speech_v2" and refs:
        return [], "내레이션 생성에는 참조 파일을 사용할 수 없습니다"
    if model in VIDEO_VOICE_MODELS:
        error = video_voice_reference_error(refs)
        if error:
            return [], error
    if not _uses_single_start_image(model):
        return refs, None
    image_refs = [ref for ref in refs if isinstance(ref, dict) and _is_image_ref(ref)]
    start_refs = [ref for ref in image_refs if _is_start_ref(ref)]
    end_refs = [ref for ref in image_refs if _is_end_ref(ref)]
    if len(start_refs) > 1:
        return [], "Seedance 영상은 시작 이미지 1장만 지원합니다."
    if len(end_refs) > 1:
        return [], "Seedance 영상은 끝 이미지 1장만 지원합니다."
    return [ref for ref in refs if isinstance(ref, dict)], None


# mode 가 t2v·omni_reference·video_edit·video_extension 인 영상 모델(화면 seedancePrompt.OMNI_MODE_MODELS 와 같은 표).
#  네 모델 모두 2026-12-29 견적: t2v 는 참고를 거부, 길이 4~30초, extension_mode 는 video_extension 에서만·늘 필수.
_OMNI_MODE_MODELS = frozenset({"seedance_2_5", "seedance_2_6", "seedance_2_6_flash", "magi_2_5"})


# 위 모델의 mode 보정(2026-09-09 Seedance 2.5). 힉스필드 잡 기록(generate list)에는 mode 가 없고 동기화가 params 를 그 값으로
# 덮어써, 재생성·레시피→씬·모델 카드가 복사한 params 는 mode 가 빈다. CLI 기본 t2v 는 레퍼런스를 거부한다
# ("mode 't2v' does not accept reference media"). 레퍼런스가 실제로 붙는지 최종적으로 아는 곳이 여기뿐이라 제출 직전에
# 맞춘다. video_edit·video_extension 은 사용자가 고른 것이니 두고, mode enum 에 omni_reference 가 있는 모델만 —
# seedance_2_0 의 mode 는 다른 enum(fast 등)이라 건드리지 않는다. 시작·끝 프레임도 omni 입력으로 센다.
def _seedance_mode_for_refs(model: str, params: dict, refs: list, mode_enum: set) -> tuple[dict, str | None]:
    """(보정된 params, 안내문|None). 바꿀 게 없으면 원본 그대로."""
    if model not in _OMNI_MODE_MODELS or "omni_reference" not in mode_enum:
        return params, None
    has_media = any(isinstance(ref, dict) and ref.get("file_path")
                    and (_is_omni_media_ref(ref) or _is_start_ref(ref) or _is_end_ref(ref)) for ref in refs)
    mode = params.get("mode")
    if has_media and mode in (None, "", "t2v"):
        return {**params, "mode": "omni_reference"}, f"mode {mode or '없음'} → omni_reference(레퍼런스 있음)"
    if not has_media and mode == "omni_reference":
        return {**params, "mode": "t2v"}, "mode omni_reference → t2v(레퍼런스 없음)"
    return params, None


# Kling 4.0·4.0 Flash·Gemini Omni Flash 1.2 — mode 가 text-to-video 면 참조 입력을 거부하고("Text-to-video does not accept reference inputs",
# 2026-11-19 generate cost 실측) 화면은 참조 칸만 있어 시작 이미지 모드(image-to-video)는 못 쓴다. 레퍼런스 유무에 맞춰 제출 직전에 보정한다.
# text-to-video·reference-to-video 가 모두 enum 에 있는 모델만 — edit·extend·video-edit 는 사용자가 고른 것이니 그대로 둔다.
#  시작·끝 프레임(@Start·@End 역할)만 있으면 image-to-video(Kling·Gemini 모두 시작 이미지 모드), 프레임과 다른 참조가 함께면 reference-to-video
#  (Kling 4.0·Flash 는 프레임+참조를 받는다 — 2026-11-19 견적. Gemini 는 못 섞어 아래 _reference_rule_error 가 막는다).
def _reference_mode_for_refs(params: dict, refs: list, mode_enum: set) -> tuple[dict, str | None]:
    """(보정된 params, 안내문|None). 바꿀 게 없으면 원본 그대로."""
    if not {"text-to-video", "reference-to-video"} <= mode_enum:
        return params, None
    media = [ref for ref in refs if isinstance(ref, dict) and ref.get("file_path")]
    frames = [ref for ref in media if _is_start_ref(ref) or _is_end_ref(ref)]
    if not media:
        target, why = "text-to-video", "레퍼런스 없음"
    elif frames and len(frames) == len(media) and "image-to-video" in mode_enum:
        target, why = "image-to-video", "시작·끝 프레임만 있음"
    else:
        target, why = "reference-to-video", "레퍼런스 있음"
    mode = params.get("mode")
    if mode in (None, "", "text-to-video", "image-to-video", "reference-to-video") and mode != target:
        return {**params, "mode": target}, f"mode {mode or '없음'} → {target}({why})"
    return params, None


# 참조 입력 규칙 — CLI 가 제출 때 거절하는 조합을 제출 전에 막아 '제출 여부 불명확' 기록이 남지 않게 한다(2026-11-19 generate cost 실측).
#  · Kling 4.0·Flash·Gemini Omni Flash 1.2: 오디오 참조 없음 · MiniMax H3·H3 Max: 오디오는 이미지·영상 참조와 함께일 때만
#  · Gemini Omni Flash 1.2: reference-to-video·extend 는 10초까지(edit 은 15초까지)
_NO_AUDIO_REFERENCE_MODELS = frozenset({"kling4_0", "kling_4_0_flash", "gemini_omni_flash_1_2"})
_AUDIO_NEEDS_VISUAL_MODELS = frozenset({"minimax_h3", "minimax_h3_max"})
#  · 시작·끝 프레임(@Start·@End): 끝은 시작과 함께 · Kling 4.0 Flash 는 끝 프레임 없음 · Gemini·Wan·MiniMax 는 프레임을 다른 참조와 못 섞음
#    · Gemini 의 시작+끝(image-to-video)은 10초까지(시작만이면 15초까지)
_REFERENCE_MAX_SECONDS = {"gemini_omni_flash_1_2": (10, frozenset({"reference-to-video", "extend"}))}
#    · MAGI-2·2.5 도 프레임과 다른 참조를 못 섞는다(CLI `model get` 규칙, 2026-11-27 · 2.5 는 2026-12-29 견적)
#    · Kling 4.5 Preview 도 프레임과 참고 이미지를 못 섞는다(힉스필드 설명 "Cannot be combined with start_image or end_image", 2026-12-18)
_NO_FRAME_MIX_MODELS = frozenset({"gemini_omni_flash_1_2", "wan3_0", "wan3_0_prime", "minimax_h3", "minimax_h3_max", "magi_2", "magi_2_5",
                                  "happy_wan", "happy_wan_prime", "kling_4_5_preview"})
_FRAME_MODELS = _NO_FRAME_MIX_MODELS | {"kling4_0", "kling_4_0_flash"}
#    · Happy Wan·Prime 은 끝 프레임만 넣어도 된다(힉스필드 설명 "end_image can be used alone" · 2026-12-08 견적 통과) · Kling 4.5 Preview 도(2026-12-15 견적)
_END_FRAME_ALONE_MODELS = frozenset({"happy_wan", "happy_wan_prime", "kling_4_5_preview"})
#    · 이미지만 받는 영상 모델 — Kling 4.5 Preview(2026-12-18 견적: --video-references 거부). 역할 없는 그림은 --image 로 나가 CLI 가
#      image_references(최대 10장)에 넣는다(12-18 견적: --image 2·11장 통과). 화면 IMAGE_REFS_ONLY 와 같은 표.
_IMAGE_REFS_ONLY_MODELS = frozenset({"kling_4_5_preview"})


# 레퍼런스 개수 한도(2026-11-19 generate cost·create 실측 — 화면 spotlightPromptConfig.REF_COUNT_LIMITS 와 같은 값). 시작·끝 프레임은 이미지로 센다.
_REF_COUNT_LIMITS = {
    "kling4_0": {"image": 10, "video": 5}, "kling_4_0_flash": {"image": 10, "video": 5},
    "gemini_omni_flash_1_2": {"image": 7, "video": 3},
    "wan3_0": {"image": 10, "video": 5}, "wan3_0_prime": {"image": 10, "video": 5},
    "minimax_h3": {"image": 9, "video": 3, "audio": 3}, "minimax_h3_max": {"image": 9, "video": 3, "audio": 3},
    "seedance_2_0": {"image": 9, "video": 3, "audio": 3}, "seedance_2_0_mini": {"image": 9, "video": 3, "audio": 3},
    "seedance_2_5": {"image": 30, "video": 10, "audio": 10},  # 영상·오디오는 힉스필드 모델 설명 값
    # 2026-12-29 CLI 규칙·힉스필드 설명 값(2.6 이미지 31·합계 51, Flash 이미지 11·영상 6 은 견적이 거부)
    "seedance_2_6": {"image": 30, "video": 10, "audio": 10}, "seedance_2_6_flash": {"image": 10, "video": 5, "audio": 5},
    "nano_banana_2_lite": {"image": 14}, "nano_banana_pro": {"image": 14},
    "nano_banana_3": {"image": 14, "video": 10},  # 힉스필드 모델 설명 값(2026-12-09) — 경계는 재지 않았다
    "seedream_5_5": {"image": 10}, "seedream_v5_pro": {"image": 10}, "seedream_5_0_flash": {"image": 10},
    "magi_2": {"image": 10, "video": 5, "audio": 5},  # 힉스필드 모델 목록 값(2026-11-27) — 견적은 개수를 안 재 실제 경계는 미확인
    "magi_2_5": {"image": 50, "video": 10, "audio": 10},  # 힉스필드 공식 글 값(2026-12-28, 합계 70) — 견적은 영상 11 만 거부하고 이미지·오디오는 안 재 실제 경계는 미확인
    # 힉스필드 모델 정보 값 · 2026-12-08 실제 생성으로 확인: 50+10+10 을 함께 넣어도 생성됨, 이미지 51·오디오 11 은 create 가 거절
    "happy_wan": {"image": 50, "video": 10, "audio": 10}, "happy_wan_prime": {"image": 50, "video": 10, "audio": 10},
    "kling_4_5_preview": {"image": 10},  # 힉스필드 설명 "Up to 10 reference images"(2026-12-18) · 영상·오디오는 _IMAGE_REFS_ONLY_MODELS
    # Muse(Meta) 2.0 — 힉스필드 모델 설명 값(2026-12-18). 실제 거절 경계는 재지 않았다.
    "muse_image_2_0": {"image": 10}, "muse_video_2_0": {"image": 20, "video": 5, "audio": 5},
}
_REF_TOTAL_LIMITS = {"seedance_2_0": 12, "seedance_2_0_mini": 12, "minimax_h3_max": 12, "seedance_2_5": 50,
                     "seedance_2_6": 50, "seedance_2_6_flash": 50}
# 모든 모델 공통 레퍼런스 합계 상한 — 서버 제출 허가(models.MAX_SUBMITTED_REFS)와 같은 값. 넘으면 서버가 422 로 거절해 작업이 대기로 돌아간다.
_MAX_TOTAL_REFS = 70


def _ref_kind(ref: dict) -> str:
    role = _role_key(ref)
    if role.startswith(("@start", "@end")):
        return "image"
    if ref.get("type") == "video" or role.startswith("@video") or role in {"video", "video_references", "input_video"}:
        return "video"
    if ref.get("type") == "audio" or role.startswith("@audio") or role == "audio_references":
        return "audio"
    return "image"


def _reference_count_error(model: str, refs: list) -> str | None:
    limits = _REF_COUNT_LIMITS.get(model) or {}
    kinds = [_ref_kind(r) for r in refs if isinstance(r, dict)]
    for kind, label in (("image", "이미지"), ("video", "영상"), ("audio", "오디오")):
        if kind in limits and kinds.count(kind) > limits[kind]:
            return f"이 모델은 {label} 레퍼런스를 {limits[kind]}개까지 넣을 수 있습니다"
    total = _REF_TOTAL_LIMITS.get(model)
    if total is not None and len(kinds) > total:
        return f"이 모델은 레퍼런스를 모두 합쳐 {total}개까지 넣을 수 있습니다"
    if len(kinds) > _MAX_TOTAL_REFS:
        return f"레퍼런스는 모두 합쳐 {_MAX_TOTAL_REFS}개까지 넣을 수 있습니다"
    return None


_SEEDANCE_AUDIO_VISUAL = frozenset({"seedance_2_0", "seedance_2_0_mini"})
_WAN_EDIT_MODES = frozenset({"video_edit", "video_extend"})
_WAN_VIDEO_MODELS = frozenset({"happy_wan", "happy_wan_prime"})
_GPT_GIF_MODELS = frozenset({"gpt_image_2_6", "gpt_image_2_6_flare"})


def _video_mode_reference_error(model: str, params: dict, media: list, frames: int) -> str | None:
    mode = params.get("mode")
    videos = sum(_ref_kind(r) == "video" for r in media)
    wan = model in _WAN_VIDEO_MODELS
    muse = model == "muse_video_2_0"
    gemini = model == "gemini_omni_flash_1_2"
    omni = model in _OMNI_MODE_MODELS
    if omni and frames and mode != "omni_reference":
        return "첫/끝 프레임은 레퍼런스 모드에서만 쓸 수 있습니다"
    edit = ((wan or muse or omni) and mode == "video_edit") or (gemini and mode == "edit")
    extend = ((wan or muse) and mode == "video_extend") or (gemini and mode == "extend")
    if (edit or (extend and gemini)) and videos != 1:
        return "이 모드에는 영상 레퍼런스가 정확히 1개 필요합니다"
    # Muse 늘리기는 첫 영상을 이어 가고 나머지 영상·이미지·오디오를 참고로 받는다(2026-12-22 model get 규칙·힉스필드 설명)
    if extend and not muse and videos != len(media):
        return "이 모드에는 영상 레퍼런스만 넣을 수 있습니다"
    if ((extend and not gemini) or (omni and mode == "video_extension")
            or (model in _KLING_IMAGE_MODELS and mode == "video-edit")) and not videos:
        return "이 모드에는 영상 레퍼런스가 1개 이상 필요합니다"
    if frames and ((edit and (wan or gemini)) or (extend and muse)):
        return "이 모드에는 시작·끝 프레임을 넣을 수 없습니다"
    if edit and muse and any(_ref_kind(ref) == "audio" for ref in media):
        return "이 모드에는 오디오 레퍼런스를 넣을 수 없습니다"
    if omni and mode == "video_extension" and not str(params.get("extension_mode") or "").strip():
        return "이어붙일 방향(extension_mode)을 선택해 주세요"
    return None


def _duration_number(value: object) -> float | None:
    if isinstance(value, bool):
        return None
    try:
        return float(value)
    except (TypeError, ValueError, OverflowError):
        return None


def _reference_rule_error(model: str, params: dict, refs: list) -> str | None:
    count_error = _reference_count_error(model, refs)
    if count_error:
        return count_error
    media = [r for r in refs if isinstance(r, dict)]
    if model in _IMAGE_REFS_ONLY_MODELS and any(_ref_kind(r) != "image" for r in media):
        return "이 모델은 영상·오디오 레퍼런스를 받지 않습니다"
    start = sum(map(_is_start_ref, media))
    end = sum(map(_is_end_ref, media))
    mode_error = _video_mode_reference_error(model, params, media, start + end)
    if mode_error:
        return mode_error
    audio = sum(_ref_kind(r) == "audio" for r in media)
    if audio and model in _NO_AUDIO_REFERENCE_MODELS:
        return "이 모델은 오디오 레퍼런스를 받지 않습니다"
    if audio and model in (_AUDIO_NEEDS_VISUAL_MODELS | _SEEDANCE_AUDIO_VISUAL) and audio == len(media):
        return "오디오 레퍼런스는 이미지나 영상 레퍼런스와 함께 넣어야 합니다"
    if model in _FRAME_MODELS and (start or end):
        if end and not start and model not in _END_FRAME_ALONE_MODELS:
            return "끝 프레임은 시작 프레임과 함께 넣어야 합니다"
        if end and model == "kling_4_0_flash":
            return "Kling 4.0 Flash 는 끝 프레임을 받지 않습니다"
        if model in _NO_FRAME_MIX_MODELS and any(not (_is_start_ref(r) or _is_end_ref(r)) for r in media):
            return "시작·끝 프레임은 다른 레퍼런스와 함께 쓸 수 없습니다"
        # 시작·끝 칸은 스칼라라 두 번째 프레임은 CLI 에 보내지 않는다.
        if model in (_IMAGE_REFS_ONLY_MODELS | _KLING_IMAGE_MODELS | {"gemini_omni_flash_1_2", "magi_2_5"}) and (start > 1 or end > 1):
            return "시작·끝 프레임은 한 장씩만 넣을 수 있습니다"
    cap = _REFERENCE_MAX_SECONDS.get(model)
    duration = _duration_number(params.get("duration")) if cap else None
    mode = params.get("mode")
    if cap and duration is not None and duration > cap[0]:
        if mode in cap[1] or (mode == "image-to-video" and end):
            return f"레퍼런스가 있는 영상은 {cap[0]}초까지 만들 수 있습니다"
    return None


def _strip_closed_model_gates(model: str, params: dict) -> None:
    # 브라우저를 거치지 않은 요청도 닫힌 칸은 플래그와 지문에 싣지 않는다.
    if model in _OMNI_MODE_MODELS and params.get("mode") != "video_extension":
        params.pop("extension_mode", None)
    if model == "happy_wan_prime" and params.get("resolution") != "4k":
        params.pop("dynamic_range", None)
    if model in _GPT_GIF_MODELS and params.get("output_format") != "gif":
        params.pop("frame_count", None)
        params.pop("frame_duration_ms", None)


def _model_option_error(model: str, params: dict, prompt: str, refs: list) -> str | None:
    mode, resolution = params.get("mode"), params.get("resolution")
    ratio, output = params.get("aspect_ratio"), params.get("output_format")
    if model == "seedance_2_0" and mode == "fast" and resolution in ("1080p", "4k"):
        return "Fast 모드는 720p까지만 지원합니다"
    if model in _KLING_IMAGE_MODELS:
        if model == "kling4_0" and resolution == "720p" and params.get("dynamic_range") == "hdr":
            return "Kling 4.0의 720p는 SDR만 지원합니다"
        if mode in (None, "text-to-video") and ratio == "auto":
            return "글만으로 영상을 만들 때는 고정 비율을 골라야 합니다"
        if mode != "image-to-video" and not prompt.strip():
            return "이 모드에는 프롬프트 글이 필요합니다"
    if model == "happy_wan_prime":
        if ratio in ("UHD", "DCI") and resolution != "4k":
            return "UHD·DCI 비율은 4K에서만 쓸 수 있습니다"
        if resolution == "4k" and mode in _WAN_EDIT_MODES and ratio not in (None, "auto"):
            return "Happy Wan Prime의 4K 영상 고치기·이어붙이기는 비율을 auto로 설정해야 합니다"
        if resolution == "4k" and len(prompt) > 20_000:
            return "Happy Wan Prime의 4K 프롬프트는 20,000자까지 입력할 수 있습니다"
    if model == "nano_banana_3" and params.get("background") == "transparent" and output not in (None, "png", "webp"):
        return "투명 배경은 PNG·WebP에서만 쓸 수 있습니다"
    if model in _GPT_GIF_MODELS and output == "svg" and any(_ref_kind(ref) == "image" for ref in refs):
        return "SVG 는 참조 이미지와 함께 쓸 수 없습니다"
    if model == "nano_banana_2_lite" and ratio == "auto" and not any(_ref_kind(ref) == "image" for ref in refs):
        return "참고 이미지가 없으면 auto 대신 비율을 골라야 합니다"
    if model in {"wan3_0", "wan3_0_prime"} and "duration" in params:
        duration = _duration_number(params["duration"])
        if duration is None or not (duration == -1 or (2 <= duration <= 30 and duration.is_integer())):
            return "영상 길이는 -1 또는 2~30초로 설정해야 합니다"
    if model in _OMNI_MODE_MODELS:
        # 저장된 카드·MCP 는 길이 막대와 화질 칩을 거치지 않는다(예: 2.6 의 4k 를 Flash 로 옮긴 값).
        if params.get("duration") is not None:
            duration = _duration_number(params["duration"])
            if duration is None or not (4 <= duration <= 30 and duration.is_integer()):
                return "영상 길이는 4~30초로 설정해야 합니다"
        choices = _param_enum(model, "resolution")
        if resolution and choices and str(resolution) not in choices:
            return "이 모델에서 고를 수 없는 화질입니다"
    return None


# Kling 4.0·Flash 는 가로·세로가 300px 미만인 이미지를 사유 없이 실패시킨다(2026-11-19 유료 실측: 299×299 실패·300×300 성공,
# 256×256 은 4.0·Flash 모두 실패). 비율은 Kling 공식 가이드의 2:5~5:2. 크기를 못 읽으면 막지 않는다(판별 불가).
#  Wan 3.0·Prime 도 작은 이미지에서 실패한다(같은 날 유료 실측: 224×224 실패·240×240 성공, 128 도 실패). 화면(spotlightSubmit.MIN_REF_IMAGE_SIDE)이 같은 값으로 먼저 알린다.
_KLING_IMAGE_MODELS = frozenset({"kling4_0", "kling_4_0_flash"})
_KLING_IMAGE_MIN_SIDE = 300
_MIN_REF_IMAGE_SIDE = {"kling4_0": 300, "kling_4_0_flash": 300, "wan3_0": 240, "wan3_0_prime": 240}

# 화면이 빈 프롬프트에 채우는 자리표시 "(no text)" 가 글자 그대로 모델에 가면 안 된다(예: 프레임만 쓴 Kling i2v).
# CLI `model get` 이 프롬프트를 선택으로 받는 조합에서만 인자를 뺀다 — Kling·Flash 는 image-to-video 에서만(그 밖은 필수),
# MiniMax H3 는 늘 선택, Kling 4.5 Preview 는 프레임만일 때 선택(참고 이미지가 있으면 필수 — 2026-12-18). Gemini·Wan·H3 Max·Seedance 는 필수라 그대로 둔다. 미디어가 없는 글 생성도 그대로 둔다.
_NO_TEXT_PLACEHOLDER = "(no text)"
_PROMPT_OPTIONAL_MODELS = frozenset({"minimax_h3", "kling_4_5_preview"})  # 복구 대조(_matches_submission_fingerprint)도 같은 표


def _placeholder_prompt_is_optional(model: str, params: dict, refs: list) -> bool:
    if not refs:
        return False
    if model in _IMAGE_REFS_ONLY_MODELS:  # Kling 4.5 Preview — 프레임만일 때만 글 선택(참고 이미지가 있으면 필수, 2026-12-18)
        return all(_is_start_ref(r) or _is_end_ref(r) for r in refs if isinstance(r, dict))
    if model in _PROMPT_OPTIONAL_MODELS:
        return True
    return model in _KLING_IMAGE_MODELS and params.get("mode") == "image-to-video"


_PROMPT_REQUIRED_MODELS = frozenset({"muse_image_2_0", "muse_video_2_0", "magi_2_5"})  # 글이 늘 필수(화면 spotlightSubmit·서버 models 와 같은 표)


def _reference_prompt_error(model: str, prompt: str, refs: list) -> str | None:
    """Kling 4.5 Preview 는 참고 이미지(역할 없는 그림)를 쓰면 글이 필수다(힉스필드 설명) — 화면 spotlightSubmit 과 같은 검사.
    Muse 두 모델과 MAGI-2.5 는 참고만으로는 만들 수 없다 — 글이 늘 필수(배포 1218d 리뷰 F-03)."""
    if (prompt or "").strip() not in ("", _NO_TEXT_PLACEHOLDER):
        return None
    if model in _PROMPT_REQUIRED_MODELS:
        return "이 모델은 프롬프트 글이 있어야 합니다"
    if model not in _IMAGE_REFS_ONLY_MODELS:
        return None
    if any(not (_is_start_ref(r) or _is_end_ref(r)) for r in refs if isinstance(r, dict)):
        return "참고 이미지를 쓰면 프롬프트 글이 필요합니다"
    return None


def _image_size(path: str) -> tuple[int, int] | None:
    """PNG·GIF·JPEG·WebP 머리에서 (가로, 세로) — 표준 라이브러리만. 못 읽으면 None."""
    try:
        with open(path, "rb") as f:
            head = f.read(65536)
    except OSError:
        return None
    try:
        if head[:8] == b"\x89PNG\r\n\x1a\n" and len(head) >= 24:
            return struct.unpack(">II", head[16:24])
        if head[:6] in (b"GIF87a", b"GIF89a") and len(head) >= 10:
            return struct.unpack("<HH", head[6:10])
        if head[:2] == b"\xff\xd8":
            pos = 2
            while pos + 9 < len(head):
                if head[pos] != 0xFF:
                    pos += 1
                    continue
                marker = head[pos + 1]
                if marker in (0xD8, 0x01) or 0xD0 <= marker <= 0xD7 or marker == 0xFF:
                    pos += 1 if marker == 0xFF else 2
                    continue
                size = struct.unpack(">H", head[pos + 2:pos + 4])[0]
                if 0xC0 <= marker <= 0xCF and marker not in (0xC4, 0xC8, 0xCC):
                    height, width = struct.unpack(">HH", head[pos + 5:pos + 9])
                    return width, height
                pos += 2 + size
            return None
        if head[:4] == b"RIFF" and head[8:12] == b"WEBP" and len(head) >= 30:
            kind = head[12:16]
            if kind == b"VP8X":
                return 1 + int.from_bytes(head[24:27], "little"), 1 + int.from_bytes(head[27:30], "little")
            if kind == b"VP8L" and head[20] == 0x2F:
                bits = int.from_bytes(head[21:25], "little")
                return 1 + (bits & 0x3FFF), 1 + ((bits >> 14) & 0x3FFF)
            if kind == b"VP8 " and head[23:26] == b"\x9d\x01\x2a":
                return struct.unpack("<H", head[26:28])[0] & 0x3FFF, struct.unpack("<H", head[28:30])[0] & 0x3FFF
    except (struct.error, IndexError):
        return None
    return None


def _reference_image_error(model: str, path: str) -> str | None:
    """모델별 이미지 레퍼런스 한도 — 최소 변(Kling 300·Wan 240), Kling 은 비율 2:5~5:2 도. 모델이 표에 없거나 크기를 못 읽으면 None."""
    min_side = _MIN_REF_IMAGE_SIDE.get(model)
    size = _image_size(path) if min_side else None
    if not size or not size[0] or not size[1]:
        return None
    width, height = size
    if min(width, height) < min_side:
        return f"이 모델은 이미지 레퍼런스의 가로·세로가 {min_side}px 이상이어야 합니다(지금 {width}×{height})"
    if model in _KLING_IMAGE_MODELS and not 0.4 <= width / height <= 2.5:
        return f"Kling 이미지 레퍼런스의 가로세로 비율은 2:5~5:2 안이어야 합니다(지금 {width}×{height})"
    return None


def _upload_cache_path() -> str:
    base = os.environ.get("LOCALAPPDATA")
    if base:
        return os.path.join(base, "MVHub", "higgsfield_upload_cache.json")
    return os.path.join(os.path.expanduser("~"), ".mvhub", "higgsfield_upload_cache.json")


def _load_upload_cache(namespace: str | None) -> dict:
    path = _upload_cache_path()
    items = {}
    try:
        with open(path, "r", encoding="utf-8") as f:
            raw = json.load(f)
            if isinstance(raw, dict) and isinstance(raw.get("items"), dict):
                items = raw["items"]
    except (OSError, json.JSONDecodeError):
        pass
    return {"_path": path, "_namespace": namespace or "unknown", "_items": items, "_memory": {}}


def _save_upload_cache(upload_cache: dict) -> None:
    path = upload_cache.get("_path")
    items = upload_cache.get("_items")
    if not path or not isinstance(items, dict):
        return
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        ranked = sorted(
            items.items(),
            key=lambda kv: (kv[1].get("updated_at") or kv[1].get("created_at") or 0)
            if isinstance(kv[1], dict)
            else 0,
            reverse=True,
        )
        payload = {"version": 1, "items": dict(ranked[:800])}
        tmp = path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(payload, f, ensure_ascii=False, separators=(",", ":"))
        os.replace(tmp, path)
    except OSError as e:
        print(f"[경고] 업로드 캐시 저장 실패: {e}")


_SUPPRESSED_JOBS: "set[str] | None" = None  # 미부착 등으로 '카드화 금지'한 고아 job id (지연 로드)


def _suppress_path() -> str:
    base = os.environ.get("LOCALAPPDATA")
    if base:
        return os.path.join(base, "MVHub", "higgsfield_suppressed_jobs.json")
    return os.path.join(os.path.expanduser("~"), ".mvhub", "higgsfield_suppressed_jobs.json")


def _load_suppressed() -> "set[str]":
    global _SUPPRESSED_JOBS
    if _SUPPRESSED_JOBS is not None:
        return _SUPPRESSED_JOBS
    ids: set = set()
    try:
        with open(_suppress_path(), "r", encoding="utf-8") as f:
            raw = json.load(f)
            if isinstance(raw, dict) and isinstance(raw.get("job_ids"), list):
                ids = {j for j in raw["job_ids"] if isinstance(j, str)}
    except (OSError, json.JSONDecodeError):
        pass
    _SUPPRESSED_JOBS = ids
    return ids


def _suppress_job(job_id: "str | None") -> None:
    """레퍼런스 미부착으로 실패한 잡을 '원래 카드 자동 부착 금지' 목록에 넣는다.

    유료 결과 자체는 다음 push에서 서버 라이브러리에 별도 격리 저장한다. 이 로컬 목록은
    검증 실패를 기억하고 로그로 구분하기 위한 표식이며, 결과 은폐 필터로 사용하지 않는다.
    """
    if not job_id:
        return
    ids = _load_suppressed()
    if job_id in ids:
        return
    ids.add(job_id)
    try:
        path = _suppress_path()
        os.makedirs(os.path.dirname(path), exist_ok=True)
        payload = {"version": 1, "job_ids": list(ids)[-2000:]}  # 무한 증식 방지(최근 2000개)
        tmp = path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(payload, f, ensure_ascii=False, separators=(",", ":"))
        os.replace(tmp, path)
    except OSError as e:
        print(f"[경고] 억제목록 저장 실패: {e}")


def _compute_file_fingerprint(path: str) -> tuple[str, int] | None:
    """전체 읽기 SHA256 — 합치기 계층 없이 실제 계산만 한다(아래 _file_fingerprint 가 감싼다)."""
    try:
        size = os.path.getsize(path)
        h = hashlib.sha256()
        with open(path, "rb") as f:
            for chunk in iter(lambda: f.read(1024 * 1024), b""):
                h.update(chunk)
        return "sha256:" + h.hexdigest(), size
    except OSError as e:
        print(f"[경고] 레퍼런스 해시 계산 실패({path}): {e}")
        return None


# 해시 계산 in-flight 합치기(R2 이월 3-C): 업로드 자체는 digest 키 in-flight 로 합쳐지지만,
# 그 digest 를 만들 '전체 읽기 해시'는 각 제출 스레드가 락 진입 전에 따로 수행했다 — 같은
# 대형 레퍼런스(캐릭터 시트·스토리보드)를 동시 4제출하면 4번 읽는다. (정규경로·크기·mtime_ns)
# 키로 계산을 1회로 합치고, 해시 도중 파일이 바뀌었으면(stat 변화) 결과를 캐시하지 않는다
# (그 호출엔 종전과 동일하게 반환 — 재사용만 금지). 캐시는 배치 범위의 작은 상한을 둔다.
_FP_GUARD = Lock()
_FP_CACHE_MAX = 512
_fp_cache: "OrderedDict[tuple[str, int, int], tuple[str, int]]" = OrderedDict()
_fp_inflight: dict[tuple[str, int, int], Event] = {}


def _file_fingerprint(path: str) -> tuple[str, int] | None:
    while True:
        try:
            st = os.stat(path)
        except OSError as e:
            print(f"[경고] 레퍼런스 해시 계산 실패({path}): {e}")
            return None
        key = (os.path.normcase(os.path.abspath(path)), st.st_size, st.st_mtime_ns)
        wait_ev = None
        with _FP_GUARD:
            hit = _fp_cache.get(key)
            if hit is not None:
                _fp_cache.move_to_end(key)
                return hit
            ev = _fp_inflight.get(key)
            if ev is None:
                my_ev = Event()
                _fp_inflight[key] = my_ev
                break  # 내가 계산 담당
            wait_ev = ev
        wait_ev.wait(timeout=300)  # 계산 완료(또는 실패) 대기 후 재확인 — 성공이면 캐시 히트
    try:
        fp = _compute_file_fingerprint(path)
        if fp is None:
            return None
        try:
            st_after = os.stat(path)
        except OSError:
            return fp  # 직후 소실 — 결과는 종전처럼 반환하되 캐시(재사용)는 하지 않음
        if (st_after.st_size, st_after.st_mtime_ns) == (st.st_size, st.st_mtime_ns):
            with _FP_GUARD:
                _fp_cache[key] = fp
                _fp_cache.move_to_end(key)
                while len(_fp_cache) > _FP_CACHE_MAX:
                    _fp_cache.popitem(last=False)
        return fp
    finally:
        with _FP_GUARD:
            if _fp_inflight.get(key) is my_ev:
                _fp_inflight.pop(key, None)
        my_ev.set()


def _reference_digest(path: str) -> dict | None:
    """실제 CLI 입력 파일의 대장용 지문(원시 SHA-256 + bytes)."""
    try:
        before = os.stat(path)
    except OSError as e:
        print(f"[경고] 레퍼런스 해시 계산 실패({path}): {e}")
        return None
    # 제출 기록에는 캐시된 과거 값이 아닌, 지금 CLI에 넘길 파일을 다시 읽은 값만 쓴다.
    fingerprint = _compute_file_fingerprint(path)
    if not fingerprint:
        return None
    try:
        after = os.stat(path)
    except OSError as e:
        print(f"[경고] 레퍼런스 해시 계산 실패({path}): {e}")
        return None
    if (before.st_size, before.st_mtime_ns) != (after.st_size, after.st_mtime_ns):
        print(f"[경고] 레퍼런스 해시 중 파일 변경 감지({path})")
        return None
    sha256, size = fingerprint
    return {"sha256": sha256.removeprefix("sha256:"), "bytes": size}


def _upload_cache_key(upload_cache: dict, digest: str) -> str:
    return f"{upload_cache.get('_namespace') or 'unknown'}|{digest}"


def _invalidate_upload_cache(upload_cache: dict, path: str, upload_lock: Lock) -> None:
    """모호한 생성 실패에 쓰인 오래된 업로드 ID만 제거한다.

    여기서는 CLI 생성을 다시 호출하지 않는다. 사용자가 외부 미제출을 확인하고 기존 요청을
    명시적으로 재큐잉했을 때 다음 시도가 파일을 새로 업로드하게 만들기 위한 정리다.
    """
    if "_items" not in upload_cache:
        with upload_lock:
            upload_cache.pop(path, None)
        return
    fp = _file_fingerprint(path)
    if not fp:
        return
    digest, _ = fp
    key = _upload_cache_key(upload_cache, digest)
    with upload_lock:
        upload_cache.get("_memory", {}).pop(key, None)
        upload_cache.get("_items", {}).pop(key, None)
        _save_upload_cache(upload_cache)


def _upload_for_media(
    cli: str,
    path: str,
    upload_cache: dict,
    upload_lock: Lock,
) -> tuple[dict | None, bool]:
    """로컬 레퍼런스 파일을 Higgsfield media_input 으로 업로드하고 (medias[].data, 캐시사용여부) 반환.
    in-flight 잠금: 같은 파일을 여러 스레드가 동시에 올리면 한 스레드만 업로드하고 나머지는 그 결과를
    기다린다(벌크 seedance 제출에서 같은 캐릭터/스토리보드 참조가 겹쳐 중복 업로드되던 것 방지)."""
    key = None
    size = 0
    my_ev = None
    legacy = "_items" not in upload_cache
    if legacy:  # 플랫 dict 캐시 — 실사용 경로 아님(_load_upload_cache 는 항상 _items 생성). 그대로 둔다.
        with upload_lock:
            cached = upload_cache.get(path)
            if cached is not None:
                return cached, True
    else:
        fp = _file_fingerprint(path)
        if not fp:
            return None, False
        digest, size = fp
        key = _upload_cache_key(upload_cache, digest)
        while True:  # 캐시 재확인 + in-flight 조정 루프
            wait_ev = None
            with upload_lock:
                cached = upload_cache.get("_memory", {}).get(key)
                if cached is not None:
                    return cached, True
                entry = upload_cache.get("_items", {}).get(key)
                data = entry.get("data") if isinstance(entry, dict) else None
                if isinstance(data, dict) and data.get("id"):
                    upload_cache.setdefault("_memory", {})[key] = data
                    return data, True
                inflight = upload_cache.setdefault("_inflight", {})
                ev = inflight.get(key)
                if ev is None:  # 내가 업로드 담당 — 자리표로 대기자에 알림
                    my_ev = Event()
                    inflight[key] = my_ev
                    break
                wait_ev = ev  # 다른 스레드가 올리는 중 — 대기 후 처음으로(성공 시 캐시히트로 반환)
            wait_ev.wait(timeout=300)  # 업로더 완료(또는 실패)까지 대기. 실패면 재확인 후 내가 승격.
    try:
        account = getattr(_submission_context, "account", None)
        if account:
            account.check(cli)
        up = _cli_json(cli, "upload", "create", path, timeout=300)
        if isinstance(up, list):
            up = up[0] if up else None
        if not isinstance(up, dict) or not up.get("id"):
            print(f"[경고] 레퍼런스 업로드 실패: {path}")
            return None, False
        data = {"id": up.get("id"), "type": "media_input"}
        if up.get("url"):
            data["url"] = up.get("url")
        if legacy:
            with upload_lock:
                upload_cache[path] = data
            return data, False
        with upload_lock:
            upload_cache.setdefault("_memory", {})[key] = data
            upload_cache.setdefault("_items", {})[key] = {
                "data": data,
                "size": size,
                "created_at": time.time(),
                "updated_at": time.time(),
            }
            _save_upload_cache(upload_cache)
        return data, False
    finally:
        if my_ev is not None:  # 자리표 정리 + 대기자 깨우기(성공/실패 무관)
            with upload_lock:
                if upload_cache.get("_inflight", {}).get(key) is my_ev:
                    upload_cache["_inflight"].pop(key, None)
            my_ev.set()


_MODEL_PARAMS_CACHE: dict = {}  # model → `model get` 의 params 목록(성공만 영구 캐시)
_MODEL_PARAMS_SAVED_AT: dict = {}
_MODEL_PARAMS_FAIL_AT: dict = {}  # model → 마지막 조회 실패 시각(monotonic) — 짧게 기억해 재조회 폭주 방지
_MODEL_PARAMS_FAIL_TTL = 60.0  # 초. 실패 뒤 이 동안은 재조회 없이 '스키마 없음'(필터·mode 보정 없음)으로 진행
_MODEL_PARAMS_LOCKS: dict = {}  # model → Lock. 같은 모델 동시 조회는 하나로, 다른 모델끼리는 병렬(코덱스 2차: 전역 락이면
#  A·B 가 각각 60초 타임아웃일 때 직렬로 기다린 끝에 A 의 실패 TTL 이 만료돼 재조회 — 최대 240초)
_MODEL_PARAMS_LOCKS_GUARD = Lock()
_PARAM_NAMES_CACHE: dict = {}  # model → 허용 param 이름 집합(빈 집합=스키마 못 받음 → 필터 안 함)


def _model_params_lock(model: str) -> Lock:
    with _MODEL_PARAMS_LOCKS_GUARD:
        lock = _MODEL_PARAMS_LOCKS.get(model)
        if lock is None:
            lock = _MODEL_PARAMS_LOCKS[model] = Lock()
        return lock


def _model_params(cli: str, model: str) -> list:
    """`model get <model> --json` 의 params 목록(dict 만). 성공은 영구 캐시. 실패는 빈 목록이되 영구 박제하지
    않고(한 번 실패로 이 에이전트가 사는 동안 스키마 필터·mode 보정이 꺼지지 않게) _MODEL_PARAMS_FAIL_TTL 동안만
    기억한다 — 계속 실패하는 동안 배치마다·워커마다 60초 타임아웃 조회를 반복해 제출·진행 조회가 늦어지는 것 방지
    (코덱스 리뷰 P2). 조회는 모델별 락으로 묶어 같은 모델 동시 요청은 첫 조회 결과를 나눠 쓴다."""
    cached = _MODEL_PARAMS_CACHE.get(model)
    if cached is not None and time.monotonic() - _MODEL_PARAMS_SAVED_AT.get(model, time.monotonic()) < 3600:
        return cached
    with _model_params_lock(model):
        cached = _MODEL_PARAMS_CACHE.get(model)
        if cached is not None and time.monotonic() - _MODEL_PARAMS_SAVED_AT.get(model, time.monotonic()) < 3600:
            return cached
        failed_at = _MODEL_PARAMS_FAIL_AT.get(model)
        if failed_at is not None and time.monotonic() - failed_at < _MODEL_PARAMS_FAIL_TTL:
            return []
        data = _cli_json(cli, "workflow" if model == "draw_to_video" or model in VIDEO_VOICE_MODELS else "model", "get", model, timeout=60)
        if not isinstance(data, dict):
            _MODEL_PARAMS_FAIL_AT[model] = time.monotonic()
            return []
        items = [p for p in (data.get("params") or []) if isinstance(p, dict)]
        if not items:
            _MODEL_PARAMS_FAIL_AT[model] = time.monotonic()
            return cached or []
        _MODEL_PARAMS_CACHE[model] = items
        _MODEL_PARAMS_SAVED_AT[model] = time.monotonic()
        _PARAM_NAMES_CACHE[model] = {p.get("name") for p in items if p.get("name")}
        _MODEL_PARAMS_FAIL_AT.pop(model, None)
        return items


def _allowed_params(cli: str, model: str) -> set:
    """모델이 받는 param 이름 집합 — `model get <model> --json` 의 params[].name.
    cli_bridge._allowed_param_names 와 동일 규칙(조회 실패 시 빈 집합 = 전부 통과, advisor)."""
    items = _model_params(cli, model)
    if items:
        _PARAM_NAMES_CACHE[model] = {p.get("name") for p in items if p.get("name")}
    return _PARAM_NAMES_CACHE.get(model, set())


def _param_enum(model: str, name: str) -> set:
    """모델 스키마(_allowed_params → _model_params 가 채운 캐시)에서 param 의 enum 값 집합(문자열).
    캐시가 없거나(조회 실패) 그 param/enum 이 없으면 빈 집합 — 여기서 CLI 를 다시 부르지 않는다
    (제출 경로의 CLI 호출 수 불변: generate create 전 CLI 호출은 model get 한 번뿐)."""
    for p in _MODEL_PARAMS_CACHE.get(model) or []:
        if p.get("name") == name:
            return {str(v) for v in (p.get("enum") or []) if v is not None}
    return set()


def _param_flags(params: dict, allowed: set) -> list[str]:
    """params dict → CLI --플래그(스칼라만; prompt·미디어·복합타입 제외).
    모델 스키마(allowed) 밖 키는 제외 — 동기화 잔여값(width/height/batch_size 등)이 새어
    잘못된 --플래그로 가는 것 방지(cli_bridge._param_args 와 동일). allowed 비면 필터 안 함."""
    out: list[str] = []
    for k, v in (params or {}).items():
        if k == "prompt" or v is None or v == "" or isinstance(v, (list, dict)):
            continue
        if allowed and k not in allowed:  # 스키마 밖(동기화 잔여값). 스키마 못 받았으면 통과.
            continue
        # sync: cli_bridge._param_args 와 동일. CLI 1.x 는 boolean 을 소문자 true/false 로만 받는다
        # (str(True)="True" → "Invalid types: ... should be boolean, got string" 로 seedance 등 실패).
        if isinstance(v, bool):
            out += [f"--{k}", "true" if v else "false"]
        else:
            out += [f"--{k}", str(v)]
    return out


def _fingerprint_params(params: dict, allowed: set) -> dict:
    """제출 옵션 중 복구 대조에 사용할 스칼라 값만 남긴다."""
    return {
        str(key): value
        for key, value in (params or {}).items()
        if key != "prompt"
        and value not in (None, "")
        and not isinstance(value, (list, dict))
        and (not allowed or key in allowed)
    }


def _probe_role(value, fallback: str = "") -> str:
    raw = str(value or fallback or "").strip().lower()
    raw = raw.replace("simage", "startimage").replace("eimage", "endimage")
    raw = raw.replace("vedio", "video")
    return re.sub(r"[^a-z0-9]", "", raw)


def _upscale_role(role: str) -> str:
    """업스케일 원본 역할을 종류로 — videoreferences·video → video, imagereferences·image → image."""
    return "video" if role.startswith("video") else "image" if role.startswith("image") else role


def _submission_fingerprint(model: str, prompt: str, params: dict, allowed: set, refs: list) -> dict:
    """원문 프롬프트를 저장하지 않고 같은 HF 목록 항목을 대조할 안정 지문을 만든다."""
    normalized_prompt = re.sub(r"\s+", " ", prompt.lstrip(_ZWSP)).strip()
    roles = sorted(
        _probe_role(ref.get("role"), ref.get("type") or "image")
        for ref in refs
        if isinstance(ref, dict)
    )
    if model in UPSCALE_MODELS:
        roles = sorted(_upscale_role(role) for role in roles)  # 대조(_matches_submission_fingerprint)와 같은 표기
    return {
        "version": 1,
        "model": model,
        "prompt_sha256": hashlib.sha256(normalized_prompt.encode("utf-8")).hexdigest(),
        "params": _fingerprint_params(params, allowed),
        "reference_roles": roles,
    }


def _fail(server: str, token: str, rid: str, reason: str) -> None:
    """요청 실패 보고. reason 에 한글/공백/괄호가 들어가므로 반드시 URL 인코딩한다
    (urllib 은 비-ASCII URL 을 그대로 못 보냄 — 'ascii codec' 오류로 보고 자체가 실패해
    요청이 running 에 영영 멈추는 버그를 막는다)."""
    _print_cli_issue(reason)
    _http(
        "POST",
        _gen_request_url(server, rid, "fail", {"reason": reason}),
        token=token,
    )


# --- 크래시 세이프 에이전트 상태 저장소 -----------------------------------------
# JSON 한 파일을 여러 서버/에이전트가 덮어쓰던 구조를 서버+계정 스코프 SQLite(WAL)로 바꾼다.
# create 직후 앵커 미전송뿐 아니라 원격 추적 목록도 보존해 재시작 후 같은 job_id를 이어서 확인한다.
_outbox_lock = Lock()


def _agent_state_path() -> str:
    base = os.environ.get("LOCALAPPDATA")
    if base:
        return os.path.join(base, "MVHub", "agent_state.db")
    return os.path.join(os.path.expanduser("~"), ".mvhub", "agent_state.db")


def _state_scope(server: str, account_email: str | None) -> tuple[str, str]:
    return server.rstrip("/").lower(), (account_email or "unknown").strip().lower()


def _state_connect() -> sqlite3.Connection:
    """상태 DB 연결을 열고 준비까지 끝내 돌려준다.

    ★준비 도중 실패하면 **여기서 닫는다**(2026-09-13, 코덱스 재현). 호출자 `_state_db()` 는
     `conn = _state_connect()` 를 try 밖에서 부르므로, `sqlite3.connect` 성공 뒤 PRAGMA·DDL 이
     터지면(다른 프로세스가 `BEGIN EXCLUSIVE` 로 잠근 경우) 그쪽 `finally` 에 못 들어가
     **연결이 안 닫힌다** — 실패 3회에 연결 3개가 남았다. 연결을 만든 쪽이 치운다.
    ★`BaseException` 으로 받는다 — `KeyboardInterrupt` 같은 중단에도 핸들을 놓고 그대로 다시
     던진다(자원 정리이지 오류 삼킴이 아니다).
    """
    path = _agent_state_path()
    os.makedirs(os.path.dirname(path), exist_ok=True)
    conn = sqlite3.connect(path, timeout=10)
    try:
        _prepare_state_db(conn)
    except BaseException:
        conn.close()
        raise
    return conn


def _prepare_state_db(conn: sqlite3.Connection) -> None:
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA synchronous=FULL")
    conn.executescript(
        """
        CREATE TABLE IF NOT EXISTS meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS anchor_outbox (
          server_key TEXT NOT NULL,
          account_email TEXT NOT NULL,
          rid TEXT NOT NULL,
          job_id TEXT NOT NULL,
          updated_at REAL NOT NULL,
          PRIMARY KEY(server_key, account_email, rid)
        );
        CREATE TABLE IF NOT EXISTS tracked_job (
          server_key TEXT NOT NULL,
          account_email TEXT NOT NULL,
          rid TEXT NOT NULL,
          job_id TEXT NOT NULL,
          expected_image_inputs INTEGER NOT NULL DEFAULT 0,
          provider_status TEXT,
          check_failures INTEGER NOT NULL DEFAULT 0,
          next_check_at REAL NOT NULL,
          deadline_at REAL NOT NULL,
          updated_at REAL NOT NULL,
          PRIMARY KEY(server_key, account_email, job_id)
        );
        CREATE TABLE IF NOT EXISTS txn_scan (
          server_key TEXT NOT NULL,
          account_email TEXT NOT NULL,
          workspace_id TEXT NOT NULL,
          newest_seen TEXT,
          pending_cursor TEXT,
          pending_newest TEXT,
          updated_at REAL NOT NULL,
          PRIMARY KEY(server_key, account_email, workspace_id)
        );
        CREATE TABLE IF NOT EXISTS balance_observation_outbox (
          server_key TEXT NOT NULL, account_email TEXT NOT NULL, observation_id TEXT NOT NULL,
          collection_id TEXT NOT NULL, collector_id TEXT NOT NULL, collection_seq INTEGER NOT NULL,
          payload_json TEXT NOT NULL, payload_sha256 TEXT NOT NULL, created_at_ms INTEGER NOT NULL,
          state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','acked','unsupported','conflict','rejected')),
          attempts INTEGER NOT NULL DEFAULT 0, fail_streak INTEGER NOT NULL DEFAULT 0,
          last_attempt_at_ms INTEGER, next_retry_at_ms INTEGER NOT NULL DEFAULT 0,
          hub_acked_at_ms INTEGER, receiver_database_id TEXT, last_error_code TEXT,
          PRIMARY KEY(server_key,account_email,observation_id)
        );
        CREATE INDEX IF NOT EXISTS idx_agent_balance_outbox_due
        ON balance_observation_outbox(server_key,account_email,state,next_retry_at_ms,created_at_ms);
        """
    )
    balance_sql = conn.execute("SELECT sql FROM sqlite_master WHERE type='table' AND name='balance_observation_outbox'").fetchone()[0]
    if "'rejected'" not in balance_sql:
        # SQLite CHECK changes require a table copy; preserve every queued payload atomically.
        conn.execute('BEGIN IMMEDIATE')
        try:
            balance_sql = conn.execute("SELECT sql FROM sqlite_master WHERE type='table' AND name='balance_observation_outbox'").fetchone()[0]
            if "'rejected'" not in balance_sql:
                upgraded_sql = balance_sql.replace("'conflict')", "'conflict','rejected')")
                if upgraded_sql == balance_sql:
                    raise RuntimeError('unsupported_balance_outbox_schema')
                conn.execute(upgraded_sql.replace('balance_observation_outbox', '_balance_observation_outbox_upgrade', 1))
                conn.execute('INSERT INTO _balance_observation_outbox_upgrade SELECT * FROM balance_observation_outbox')
                conn.execute('DROP TABLE balance_observation_outbox')
                conn.execute('ALTER TABLE _balance_observation_outbox_upgrade RENAME TO balance_observation_outbox')
                conn.execute('CREATE INDEX idx_agent_balance_outbox_due ON balance_observation_outbox(server_key,account_email,state,next_retry_at_ms,created_at_ms)')
            conn.commit()
        except BaseException:
            conn.rollback()
            raise
    scan_columns = {row[1] for row in conn.execute("PRAGMA table_info(txn_scan)")}
    for column in ("pending_cursor", "pending_newest"):
        if column not in scan_columns:
            conn.execute(f"ALTER TABLE txn_scan ADD COLUMN {column} TEXT")
    return conn


# ── 공간별 거래 수집 ──────────────────────────────────────────────────────
# ★거래는 **공간별**이다(2026-09-11 실측, CLI 1.1.24). 전역 선택 공간 것만 읽으면 다른 공간의
#  지출이 장부에 영영 안 들어온다 — 전역=뻘뻘뻘 조회에는 그날 R&D 에서 쓴 1크레딧이 보이지 않았다
#  (뻘뻘뻘 최신 거래 09-05 vs R&D 최신 09-11). 2026-09-11 부터 허브는 CLI 전역을 안 바꾸므로,
#  전역은 '에이전트가 마지막으로 제출한 요청의 공간'에 머문다 — 그 외 공간은 영구 사각지대였다.
# 응답에는 어느 공간인지 표시가 **없다**(키는 action·created_at·credits·display_name 넷뿐) →
#  호출할 때 우리가 붙인다. `HIGGSFIELD_WORKSPACE_ID` 는 자식 프로세스에만 준다(부모 오염 금지).
# 목록은 이미 `account status` 사이클에서 받아 둔 것을 쓴다 — CLI 왕복이 늘지 않는다.
_TXN_PAGE_SIZE = 100  # CLI 최대치
# 공간당 페이지 상한. 실측상 한 사람의 100건이 7시간 치라, 5페이지면 하루를 넘게 본다.
# 상한에 걸리면 남은 구간은 다음 사이클이 이어 본다(거래 적재는 멱등이라 겹쳐 읽어도 안전).
_TXN_MAX_PAGES = 5
# 기준 시각보다 이만큼 과거까지 겹쳐 읽는다 — 거래가 뒤늦게 나타나도 놓치지 않게.
_TXN_OVERLAP_SECONDS = 6 * 3600



@contextlib.contextmanager
def _state_db():
    """에이전트 상태 DB 를 열고 **반드시 닫는다**.

    ★`with sqlite3.Connection` 은 트랜잭션만 끝내고 **연결은 닫지 않는다**(코덱스 지적).
     이 함수는 한 사이클에 여러 번 불린다(유휴 2회 이상, 추적 8건이면 10회 이상 —
     실측 `_state_connect` 1회 1.24ms) 이라 핸들이 계속 쌓인다.
     커밋/롤백 계약은 그대로 둔다(안쪽 `with conn` 이 정상이면 커밋, 예외면 롤백).
     ★연결 캐시·DDL 최적화는 하지 않는다 — 사이클당 12ms 는 작고, `synchronous=FULL`
      내구성을 유지한 채로 재는 것이 먼저다(회의록 판정: 명시적 종료만).
    """
    conn = _state_connect()
    try:
        with conn:
            yield conn
    finally:
        conn.close()

def _txn_epoch(iso) -> float | None:
    """거래 시각 → epoch. ★문자열 비교를 쓰면 안 된다 — `12:00:00.5Z` 가 `12:00:00Z` 보다
    문자열로는 **작다**('.' < 'Z'). 오프셋이 섞이면 시간 단위로도 뒤집힌다(코덱스 P2)."""
    if not iso:
        return None
    try:
        return datetime.fromisoformat(str(iso).replace("Z", "+00:00")).timestamp()
    except (ValueError, TypeError):
        return None


def _shift_iso(iso, seconds: float) -> str | None:
    """ISO 시각을 초 단위로 옮긴다(겹쳐 읽기 기준). 못 읽으면 None = 기준 없음."""
    epoch = _txn_epoch(iso)
    if epoch is None:
        return None
    moved = datetime.fromtimestamp(epoch + seconds, tz=timezone.utc)
    return moved.isoformat().replace("+00:00", "Z")


def _load_txn_marks(server: str, account_email: str | None) -> dict[str, dict]:
    """(이 서버·이 계정) 공간별 수집 상태 → {ws_id: {newest, cursor, pending_newest}}.

    `newest` 는 **끝까지 훑은** 스캔의 최신 시각이다. 상한에 걸려 중간에 끊긴 스캔은 newest 를
    올리지 않고 `cursor`·`pending_newest` 에 이어 볼 위치를 남긴다 — 안 그러면 다음 사이클이
    같은 앞부분만 되풀이하고 뒤쪽은 영영 안 읽힌다(코덱스 P1)."""
    server_key, email = _state_scope(server, account_email)
    try:
        with _outbox_lock, _state_db() as conn:
            rows = conn.execute(
                "SELECT workspace_id, newest_seen, pending_cursor, pending_newest FROM txn_scan "
                "WHERE server_key=? AND account_email=?",
                (server_key, email),
            ).fetchall()
    except sqlite3.Error:
        return {}
    return {
        r["workspace_id"]: {
            "newest": r["newest_seen"],
            "cursor": r["pending_cursor"],
            "pending_newest": r["pending_newest"],
        }
        for r in rows
    }


def _save_txn_marks(server: str, account_email: str | None, marks: dict[str, dict]) -> None:
    """★전송이 성공한 뒤에만 부른다 — 먼저 적으면 실패한 구간을 다시는 읽지 않는다."""
    if not marks:
        return
    server_key, email = _state_scope(server, account_email)
    now = time.time()
    try:
        with _outbox_lock, _state_db() as conn:
            conn.executemany(
                "INSERT INTO txn_scan(server_key, account_email, workspace_id, newest_seen, "
                "pending_cursor, pending_newest, updated_at) VALUES(?,?,?,?,?,?,?) "
                "ON CONFLICT(server_key, account_email, workspace_id) DO UPDATE SET "
                "newest_seen=excluded.newest_seen, pending_cursor=excluded.pending_cursor, "
                "pending_newest=excluded.pending_newest, updated_at=excluded.updated_at",
                [
                    (server_key, email, ws, state.get("newest"),
                     state.get("cursor"), state.get("pending_newest"), now)
                    for ws, state in marks.items()
                ],
            )
    except sqlite3.Error as e:
        print(f"[경고] 거래 수집 기준 저장 실패(다음 사이클에 겹쳐 읽습니다): {e}")


def _transaction_page(data) -> tuple[list, str | None, bool]:
    """CLI 1.x 는 `{cursor, items}`, 0.x 는 bare list. (항목, 다음 cursor, 형식이 맞나).

    형식이 어긋난 응답(오류 객체 등)을 '정상 빈 페이지'로 오인하면 스캔을 끝난 것으로 치고
    기준을 옮겨 버린다 — 그 구간은 다시 안 읽힌다(코덱스 P2)."""
    if isinstance(data, dict):
        items = data.get("items")
        if not isinstance(items, list):
            return [], None, False
        cursor = data.get("cursor")
        return items, (str(cursor) if cursor else None), True
    if isinstance(data, list):
        return data, None, True
    return [], None, False


def _marks_to_persist(txn_ack, states: dict[str, dict]) -> dict[str, dict]:
    """서버 응답을 보고 **어느 공간의 수집 상태를 저장할지** 고른다.

    · True  — 거래가 장부(프록시면 전송 대기열까지)에 안착했다. 전부 저장한다.
    · None  — 이 필드를 모르는 옛 서버. 저장 성공을 확인할 길이 없다. **끝까지 훑은 공간만**
              저장하고 **미완결 cursor 는 버린다** — 저장 안 된 페이지를 넘어가면 그 구간을
              아무도 다시 읽지 않는다. 완결분은 _TXN_OVERLAP_SECONDS 겹침이 받쳐 준다.
    · False — 서버가 못 받았다. 아무것도 옮기지 않는다(다음 사이클에 그대로 다시 보낸다)."""
    if txn_ack:
        return states
    if txn_ack is None:
        return {ws: state for ws, state in states.items() if not state.get("cursor")}
    return {}


def _collect_workspace_transactions(
    cli: str, workspaces, marks: dict[str, dict], *, reinspect: bool = False
) -> tuple[list[dict], dict[str, dict]]:
    """공간마다 거래를 걷어 `workspace_id` 를 붙인다 → (거래 목록, 공간별 새 수집 상태).

    항목은 최신순으로 온다(실측). 이미 본 시각까지 내려가면 완결로 보고 기준을 옮기고,
    페이지 상한에 걸리면 **미완결**로 두어 다음 사이클이 그 cursor 에서 이어 본다.
    한 공간이 실패해도 다른 공간 수집을 막지 않는다 — 실패한 공간은 상태를 갱신하지 않아
    다음 사이클에 그 구간을 다시 읽는다."""
    collected: list[dict] = []
    next_state: dict[str, dict] = {}
    if not isinstance(workspaces, list):
        return collected, next_state
    for workspace in workspaces:
        if not isinstance(workspace, dict):
            continue
        workspace_id = str(workspace.get("id") or "").strip()
        if not workspace_id:
            continue
        label = workspace.get("name") or workspace_id
        state = marks.get(workspace_id) or {}
        settled = None if reinspect else state.get("newest")
        stop_at = None if reinspect else _txn_epoch(_shift_iso(settled, -_TXN_OVERLAP_SECONDS))
        # ★이어 볼 위치는 재점검에서도 물려받는다 — 재점검이 '처음부터'를 뜻한다고 cursor 를
        #  버리면, 재점검을 반복할 때마다 앞부분만 되풀이하고 끝까지 못 간다(코덱스 P2).
        #  재점검이 무시하는 것은 **기준 시각**(어디서 멈출까)이지 '어디까지 읽었나'가 아니다.
        cursor = state.get("cursor")
        started_with_cursor = bool(cursor)
        # 이어 보는 중이면 지난 사이클에 본 최신값을 이어받는다(완결될 때 승격된다).
        newest = (
            (_txn_epoch(state.get("pending_newest")), state.get("pending_newest"))
            if state.get("pending_newest")
            else (None, None)
        )
        env = {**os.environ, "HIGGSFIELD_WORKSPACE_ID": workspace_id}
        complete = False
        failed = False
        for _page in range(_TXN_MAX_PAGES):
            args = ["account", "transactions", "--size", str(_TXN_PAGE_SIZE)]
            if cursor:
                args += ["--cursor", cursor]
            data, err = _run_cli_json(cli, *args, timeout=60, env=env)
            if err:
                print(f"[경고] 거래 조회 실패({label}): {err[:120]}")
                failed = True
                break
            items, next_cursor, well_formed = _transaction_page(data)
            if not well_formed:
                print(f"[경고] 거래 응답 형식이 낯섭니다({label}) — 이번 구간은 다음에 다시 읽습니다.")
                failed = True
                break
            rows = [t for t in items if isinstance(t, dict)]
            for row in rows:
                row["workspace_id"] = workspace_id
            collected += rows
            stamps = [
                (epoch, str(row.get("created_at")))
                for row in rows
                if (epoch := _txn_epoch(row.get("created_at"))) is not None
            ]
            if stamps:
                page_newest = max(stamps)
                if newest[0] is None or page_newest[0] > newest[0]:
                    newest = page_newest
                if stop_at is not None and min(stamps)[0] <= stop_at:
                    complete = True  # 이미 본 구간까지 내려왔다
                    break
            if not next_cursor:
                complete = True  # 더 볼 것이 없다 — 짧은 페이지여도 cursor 가 기준이다
                break
            cursor = next_cursor
        if failed:
            if started_with_cursor:
                # 저장해 둔 cursor 로 시작했는데 실패했다 — 그 cursor 가 만료됐을 수 있다.
                # 계속 같은 cursor 로 두드리면 그 공간은 영영 막힌다. 버리고 다음엔 처음부터
                # 읽는다(겹쳐 읽기가 늘 뿐 누락은 없다 — 적재는 멱등이다).
                next_state[workspace_id] = {
                    "newest": settled, "cursor": None, "pending_newest": None,
                }
            continue  # 그 밖에는 상태를 그대로 둔다 — 못 읽은 구간을 다음에 다시 본다
        if complete:
            best = max(
                [p for p in ((_txn_epoch(settled), settled), newest) if p[0] is not None],
                default=(None, None),
            )
            next_state[workspace_id] = {
                "newest": best[1], "cursor": None, "pending_newest": None,
            }
        else:
            # 상한 도달 — 기준은 그대로 두고 이어 볼 위치만 남긴다.
            print(
                f"[안내] 거래가 많아 {label} 는 {_TXN_MAX_PAGES}쪽까지만 읽었습니다 "
                "— 남은 구간은 다음 사이클에 이어 읽습니다."
            )
            next_state[workspace_id] = {
                "newest": settled, "cursor": cursor, "pending_newest": newest[1],
            }
    return collected, next_state


def _agent_instance_id() -> str:
    with _outbox_lock, _state_db() as conn:
        row = conn.execute("SELECT value FROM meta WHERE key='device_id'").fetchone()
        device_id = row["value"] if row else str(uuid.uuid4())
        if not row:
            conn.execute("INSERT INTO meta(key,value) VALUES('device_id',?)", (device_id,))
    return f"{device_id}:{os.getpid()}"


_ACCOUNT_MUTEX_HANDLE = None


def _acquire_account_mutex(account_email: str) -> bool:
    """같은 Windows 로그인 세션에서 동일 Higgsfield 계정의 생성 에이전트를 하나로 제한한다."""
    global _ACCOUNT_MUTEX_HANDLE
    if _ACCOUNT_MUTEX_HANDLE is not None:
        return True
    if os.name != "nt":
        return True
    import ctypes

    digest = hashlib.sha256(account_email.strip().lower().encode("utf-8")).hexdigest()[:24]
    kernel32 = ctypes.windll.kernel32
    kernel32.CreateMutexW.restype = ctypes.c_void_p
    handle = kernel32.CreateMutexW(None, False, f"Local\\MVHub_Higgsfield_{digest}")
    if not handle:
        raise OSError("에이전트 단일 실행 잠금을 만들 수 없습니다")
    if kernel32.GetLastError() == 183:  # ERROR_ALREADY_EXISTS
        kernel32.CloseHandle(handle)
        return False
    _ACCOUNT_MUTEX_HANDLE = handle
    return True


def _outbox_load(server: str, account_email: str | None) -> list[dict]:
    server_key, account = _state_scope(server, account_email)
    with _outbox_lock, _state_db() as conn:
        return [
            dict(row)
            for row in conn.execute(
                "SELECT rid, job_id FROM anchor_outbox WHERE server_key=? AND account_email=? "
                "ORDER BY updated_at",
                (server_key, account),
            ).fetchall()
        ]


def _outbox_add(server: str, account_email: str | None, rid: str, job_id: str) -> None:
    server_key, account = _state_scope(server, account_email)
    with _outbox_lock:
        with _state_db() as conn:
            conn.execute(
                "INSERT INTO anchor_outbox(server_key,account_email,rid,job_id,updated_at) "
                "VALUES(?,?,?,?,?) ON CONFLICT(server_key,account_email,rid) DO UPDATE SET "
                "job_id=excluded.job_id, updated_at=excluded.updated_at",
                (server_key, account, rid, job_id, time.time()),
            )


def _outbox_remove(server: str, account_email: str | None, rid: str) -> None:
    server_key, account = _state_scope(server, account_email)
    with _outbox_lock:
        with _state_db() as conn:
            conn.execute(
                "DELETE FROM anchor_outbox WHERE server_key=? AND account_email=? AND rid=?",
                (server_key, account, rid),
            )


def _tracked_save(server: str, account_email: str | None, tracked: dict) -> None:
    server_key, account = _state_scope(server, account_email)
    now_wall = time.time()
    mono = time.monotonic()
    next_wall = now_wall + max(0.0, tracked.get("next_direct_check", mono) - mono)
    deadline_wall = now_wall + max(1.0, tracked.get("deadline", mono + 3600) - mono)
    with _outbox_lock, _state_db() as conn:
        conn.execute(
            "INSERT INTO tracked_job(server_key,account_email,rid,job_id,expected_image_inputs,"
            "provider_status,check_failures,next_check_at,deadline_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?) "
            "ON CONFLICT(server_key,account_email,job_id) DO UPDATE SET "
            "rid=excluded.rid, expected_image_inputs=excluded.expected_image_inputs, "
            "provider_status=excluded.provider_status, check_failures=excluded.check_failures, "
            "next_check_at=excluded.next_check_at, deadline_at=excluded.deadline_at, updated_at=excluded.updated_at",
            (
                server_key,
                account,
                tracked["rid"],
                tracked["job_id"],
                int(tracked.get("expected_image_inputs", 0)),
                tracked.get("provider_status"),
                int(tracked.get("check_failures", 0)),
                next_wall,
                deadline_wall,
                now_wall,
            ),
        )


def _tracked_save_safe(server: str, account_email: str | None, tracked: dict) -> bool:
    """저장 실패는 메모리 추적을 유지하고 다음 due 패스에서 재시도한다(스키마 변경 없음)."""
    try:
        _tracked_save(server, account_email, tracked)
    except (sqlite3.Error, OSError) as exc:
        tracked["persist_pending"] = True
        print(f"  ⚠ 추적 저장 실패 — 메모리 보존·다음 패스 재시도: {tracked['job_id'][:8]} ({exc})")
        return False
    tracked.pop("persist_pending", None)
    return True


def _tracked_load(server: str, account_email: str | None) -> dict[str, dict]:
    server_key, account = _state_scope(server, account_email)
    now_wall = time.time()
    mono = time.monotonic()
    with _outbox_lock, _state_db() as conn:
        rows = conn.execute(
            "SELECT * FROM tracked_job WHERE server_key=? AND account_email=? ORDER BY next_check_at",
            (server_key, account),
        ).fetchall()
    return {
        row["job_id"]: {
            "rid": row["rid"],
            "job_id": row["job_id"],
            "expected_image_inputs": row["expected_image_inputs"],
            "provider_status": row["provider_status"],
            "check_failures": row["check_failures"],
            "next_direct_check": mono + max(0.0, row["next_check_at"] - now_wall),
            "deadline": mono + max(1.0, row["deadline_at"] - now_wall),
        }
        for row in rows
    }


def _tracked_remove(server: str, account_email: str | None, job_id: str) -> None:
    server_key, account = _state_scope(server, account_email)
    with _outbox_lock, _state_db() as conn:
        conn.execute(
            "DELETE FROM tracked_job WHERE server_key=? AND account_email=? AND job_id=?",
            (server_key, account, job_id),
        )


def _anchor_once(
    server: str, token: str, rid: str, job_id: str, verifying: bool = False,
    *, from_probe: bool = False, submission_token: str | None = None,
) -> "tuple[bool, bool]":
    """앵커 1회 전송 → (settled, retryable).

    settled=True = 서버가 앵커를 반영했거나 재전송이 무의미(요청 종결/소멸) → outbox 제거 가능.
    retryable=False = 명시적 4xx 거부 — 같은 입력 즉시 재시도는 무의미(즉시 중단, R2 3-B).
    (예전엔 HTTP 200 만 보고 성공 처리해서, 서버가 조용히 거부한 앵커가 outbox 에서
    지워져 유료 잡이 카드에 영영 안 붙었다.)"""
    st, body = _http(
        "POST",
        _gen_request_url(
            server,
            rid,
            "anchor",
            {"job_id": job_id, "verifying": "true" if verifying else "false"},
        ),
        token=token,
        **({"body": {"from_probe": True, "submission_token": submission_token}} if from_probe else {}),
    )
    if st != 200:
        return False, not (400 <= st < 500)
    if not isinstance(body, dict) or "applied" not in body:
        return True, True  # 구서버(빈 200) 호환 — 기존 동작 유지
    if body.get("applied"):
        return True, True
    # 서버가 거부 — 요청이 이미 종결/소멸이면 같은 앵커를 다시 보내도 똑같이 거부된다.
    settled = str(body.get("request_status") or "") in ("done", "canceled", "failed", "missing")
    return settled, True  # 200 거부의 재시도 여부는 종전 동작 유지(호출부 판단)


def _anchor(
    server: str, token: str, rid: str, job_id: str, verifying: bool = False,
    *, from_probe: bool = False, submission_token: str | None = None,
) -> bool:
    """placeholder 에 job_id 를 박고 running 유지 — 단일 시도 호출부(replay 등) 호환 래퍼."""
    return _anchor_once(server, token, rid, job_id, verifying=verifying,
                        from_probe=from_probe, submission_token=submission_token)[0]


def _anchor_with_retry(
    server: str,
    token: str,
    account_email: str | None,
    rid: str,
    job_id: str,
    attempts: int = 3,
) -> bool:
    """앵커 ACK(200)를 받을 때까지 몇 번 재시도. 성공하면 outbox 에서 제거(서버가 job_id 를 가졌으니
    이후 크래시는 재조정 백스톱이 덮는다). 끝내 실패하면 outbox 에 남겨 다음 사이클/재시작에 재전송."""
    total = max(1, attempts)
    for attempt in range(total):
        settled, retryable = _anchor_once(server, token, rid, job_id, verifying=False)
        if settled:
            _outbox_remove(server, account_email, rid)
            return True
        if not retryable:
            return False  # 명시적 4xx — 즉시 중단(outbox 유지, 다음 사이클/재시작 재전송)
        if attempt < total - 1:
            _retry_pause(attempt)
    return False


def _anchor_tracked_safe(
    server: str, token: str, account_email: str | None, tracked: dict, *, attempts: int = 3
) -> None:
    """이미 얻은 job_id만 재앵커한다. 디스크와 서버가 모두 실패하면 메모리에만 남는다."""
    rid, job_id = tracked["rid"], tracked["job_id"]
    tracked["anchor_pending"] = True  # 영속 표식이 아니다. 재시작 재전송은 outbox가 맡는다.
    try:
        _outbox_add(server, account_email, rid, job_id)
    except (sqlite3.Error, OSError) as exc:
        print(f"  ⚠ 앵커 저장 실패 — 서버 보고는 계속 시도: {job_id[:8]} ({exc})")
    try:
        if _anchor_with_retry(server, token, account_email, rid, job_id, attempts=attempts):
            tracked.pop("anchor_pending", None)
    except (sqlite3.Error, OSError) as exc:
        # ACK 뒤 outbox 삭제가 실패해도 유료 작업은 버리지 않는다. 동일 앵커는 멱등이다.
        print(f"  ⚠ 앵커 정리 실패 — 다음 패스 재시도: {job_id[:8]} ({exc})")
    if tracked.get("anchor_pending"):
        print(f"  ⚠ 앵커 미정착 — 메모리 추적·재전송 예정: {job_id[:8]}")


def replay_outbox(
    server: str, token: str, account_email: str | None, budget_end: float | None = None
) -> None:
    """지난번 크래시/순단으로 서버에 못 닿은 job_id 앵커를 재전송 — 재조정 패스 초에 매번 돈다(idle 포함).
    재시작 복구이므로 '확인중'으로 앵커(verifying=True). 성공분은 outbox 에서 제거.

    ★예산이 다 되면 **남은 것을 그대로 두고 멈춘다**(2026-09-12). outbox 는 원래 'ACK 못 받은 것을
     보관해 다음에 재시도' 하는 구조라, 못 보낸 항목이 남는 것이 이 경로의 정상 계약이다.
     서버도 job_id 를 잃은 요청을 자동 재큐잉하지 않고 `recovery_required` 로 격리한다 —
     제한된 지연이 곧 재생성·중복 과금이 되지 않는다(코덱스 확인).
    """
    items = _outbox_load(server, account_email)
    if not items:
        return
    print(f"[복구] 미전송 앵커 {len(items)}건 재전송")
    sent = 0
    for it in items:
        if not isinstance(it, dict):
            continue
        if not _budget_allows(budget_end):
            print(f"  … 예산 소진 — {len(items) - sent}건은 outbox 에 남겨 다음 패스에서 재전송")
            break
        rid, job_id = it.get("rid"), it.get("job_id")
        if not (rid and job_id):
            continue
        sent += 1
        if _anchor(server, token, rid, job_id, verifying=True):
            _outbox_remove(server, account_email, rid)


def _reconcile(server: str, token: str, rid: str, job: dict, force_fail_reason: str | None = None) -> int:
    """create-first 완료 확정 — 목록 조회/get 으로 확보한 최종 job 을 /reconcile 로 권위 보정한다.
    앵커는 gen_request 를 tracking/verifying 으로만 옮기며, 완료는 /reconcile ACK로만 확정한다.
    force_fail_reason 이면 레퍼런스 미부착 등 로컬 검증 실패로 '되살림 금지' failed 확정. 서버 status 반환."""
    st, _ = _report_reconcile(server, token, rid, job, force_fail_reason)
    return st


def _report_reconcile(
    server: str,
    token: str,
    rid: str,
    job: dict,
    force_fail_reason: str | None = None,
):
    query = {"force_fail_reason": force_fail_reason} if force_fail_reason else None
    return _http(
        "POST",
        _gen_request_url(server, rid, "reconcile", query),
        token=token,
        body={"job": job},
    )


def _download_ref(server: str, token: str, url: str, suffix: str, timeout: int = 180, auth: bool = True):
    """레퍼런스 파일을 받아 임시파일로 저장 → 경로 반환(실패 시 None).
    asset:/상대경로 레퍼런스는 허브 로그인이 필요해 CLI 가 직접 못 받는다 → 에이전트가 받아
    로컬 파일로 CLI 에 넘긴다(higgsfield 가 로컬 파일을 자동 업로드).
    auth=False 면 Authorization 헤더를 안 붙인다(외부 공개 CDN URL 에 허브 토큰 노출 방지)."""
    req = urllib.request.Request(url, method="GET")
    if auth:
        req.add_header("Authorization", f"Bearer {token}")
    tmp = None
    complete = False
    try:
        open_request = _LOCAL_OPENER.open if auth else urllib.request.urlopen
        with open_request(req, timeout=timeout) as r:
            if not suffix:
                suffix = {
                    "image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp",
                    "image/gif": ".gif", "video/mp4": ".mp4", "video/quicktime": ".mov",
                    "video/webm": ".webm", "audio/mpeg": ".mp3", "audio/wav": ".wav",
                    "audio/x-wav": ".wav", "audio/mp4": ".m4a", "audio/ogg": ".ogg",
                    "image/bmp": ".bmp", "video/x-matroska": ".mkv", "video/x-msvideo": ".avi",
                    "audio/flac": ".flac", "audio/aac": ".aac",
                }.get(r.headers.get("Content-Type", "").split(";", 1)[0].strip(), ".bin")
            fd, tmp = tempfile.mkstemp(prefix="chref_", suffix=suffix or ".bin")
            try:
                output = os.fdopen(fd, "wb")
            except OSError:
                os.close(fd)
                raise
            with output as f:
                shutil.copyfileobj(r, f)
            length = (r.headers.get("Content-Length") or "").strip()
            if (not r.headers.get("Transfer-Encoding")
                    and (r.headers.get("Content-Encoding") or "identity").strip().lower() == "identity"
                    and re.fullmatch(r"[0-9]+", length)
                    and str(os.path.getsize(tmp)) != (length.lstrip("0") or "0")):
                return None
        complete = True
        return tmp
    except (urllib.error.URLError, http.client.IncompleteRead, OSError) as e:
        # 서명 쿼리(CloudFront Policy/Signature 등)가 agent.log 에 영속되지 않게 경로만 기록
        print(f"[경고] 레퍼런스 다운로드 실패({_safe_ref_label(url)}): {e}")
        return None
    finally:
        if tmp and not complete:
            _cleanup([tmp])


def _preserve_reference(server: str, token: str, original: str, path: str,
                        digest: dict, request: dict, account_email: str | None = None) -> bool:
    """과금 전에 실제 제출 사본을 로컬 허브에 보관한다(서버 업로드 완료는 기다리지 않음)."""
    boundary = "mvhub-" + uuid.uuid4().hex
    fields = {"original_file_path": original,
              "target_project_id": request.get("project_id") or "",
              "target_workspace_id": (request.get("workspace") or {}).get("id") or ""}
    prefix = b"".join(
        (f"--{boundary}\r\nContent-Disposition: form-data; name=\"{key}\"\r\n\r\n{value}\r\n").encode("utf-8")
        for key, value in fields.items()
    )
    name = os.path.basename(path).replace('"', '_').replace("\r", "_").replace("\n", "_")
    prefix += (f"--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{name}\"\r\n"
               "Content-Type: application/octet-stream\r\n\r\n").encode("utf-8")
    ending = f"\r\n--{boundary}--\r\n".encode("ascii")

    def chunks():
        yield prefix
        with open(path, "rb") as source:
            for chunk in iter(lambda: source.read(1024 * 1024), b""):
                yield chunk
        yield ending

    req = urllib.request.Request(f"{server}/api/local-asset-sync/ingest", data=chunks(), method="POST")
    req.add_header("Authorization", f"Bearer {token}")
    if account_email:
        req.add_header("X-MVHub-Expect-Account", account_email)
    req.add_header("Content-Type", f"multipart/form-data; boundary={boundary}")
    req.add_header("Content-Length", str(len(prefix) + os.path.getsize(path) + len(ending)))
    try:
        with _LOCAL_OPENER.open(req, timeout=180) as response:
            receipt = json.loads(response.read(65537))
        return receipt.get("asset_content_id") == "sha256:" + digest["sha256"]
    except (OSError, ValueError, urllib.error.URLError):
        return False


def _safe_ref_label(val):
    """실패 사유·로그용 레퍼런스 표기 — http(s) URL 은 서명 쿼리를 떼고 경로만 남긴다.
    (asset:/상대경로 등 URL 아닌 값은 그대로 — 사유의 진단성을 잃지 않게)"""
    if isinstance(val, str) and val.lower().startswith(("http://", "https://")):
        try:
            return urlparse(val)._replace(query="", fragment="").geturl()
        except ValueError:
            return val.split("?", 1)[0]
    return val


def _resolve_ref(server: str, token: str, val: str):
    """레퍼런스 값 → (CLI 에 넘길 값, 정리할 임시파일경로 | None).
    · http(s) 공개 URL → 바이트로 받아 로컬 임시파일(CLI 의 --image 등은 미디어 UUID·로컬 파일만
      받고 원격 URL 은 "Media <url> is neither a UUID nor an existing file path" 로 거부한다 →
      재생성 시 원본 cloudfront URL 을 레퍼런스로 넘기면 실패. 공개 CDN 이라 토큰 없이 받는다).
    · asset:{project}|{path} → 허브 인증으로 받아 로컬 임시파일(토큰의 | 가 cmd 를 깨뜨리던 문제 해소).
    · /상대경로(/api/...,/media/...) → 서버 기준 인증 다운로드 → 로컬 임시파일.
    · 그 외(해석 불가) → (None, None) → 호출측이 잘못 생성 대신 명확히 실패시킨다."""
    if not val:
        return None, None
    low = val.lower()
    if low.startswith(("http://", "https://")):
        suffix = os.path.splitext(urlparse(val).path)[1]
        tmp = _download_ref(server, token, val, suffix, auth=False)
        return (tmp, tmp) if tmp else (None, None)
    if val.startswith("asset-sync:"):
        location = val[len("asset-sync:"):]
        if len(location) != 32 or any(c not in "0123456789abcdef" for c in location):
            return None, None
        suffix = ""
        url = f"{server}/api/asset-sync/files/{location}"
    elif val.startswith("asset:"):
        body = val[len("asset:"):]
        if "|" not in body:
            return None, None
        project, _, path = body.partition("|")
        suffix = os.path.splitext(path)[1]
        url = f"{server}/api/assets/file?" + urlencode({"project": project, "path": path})
    elif val.startswith("/"):
        suffix = os.path.splitext(val.split("?", 1)[0])[1]
        url = f"{server}{val}"
    else:
        return None, None  # 알 수 없는 형식(베어 토큰 등) — CLI 가 모름
    tmp = _download_ref(server, token, url, suffix)
    return (tmp, tmp) if tmp else (None, None)


def _cleanup(paths: list) -> None:
    for p in paths:
        try:
            os.remove(p)
        except OSError:
            pass


# 윈도우가 프로그램 실행 명령 한 줄로 받는 최대 길이(UTF-16 글자 수, 실행 파일·모든 인자 포함).
# 2026-10-07 실측: 32,766 까지 실행되고 32,767 부터 [WinError 206] 으로 시작조차 못 한다.
_WIN_CMDLINE_MAX = 32766


# ── Kling 영상 수정에 보낼 영상 ──
# 10-28 유료 실측: 앱의 Seedance 2.5 결과(HEVC 10비트 854×480)를 Kling 3.0 Omni Edit·Kling 4.0 이 받지 못하고 실패(환불),
#  H.264 yuv420p 1280×720 으로 바꾸면 성공. 입력 조건(제3자 문서) 720p~2160p. 아래 판별은 앱의 로컬 정책(휴리스틱)이지
#  Kling 이 받는다는 보장이 아니다 — profile 로 8비트 4:2:0 을 미루어 볼 뿐 SPS 는 읽지 않는다.
#  같은 값이 화면 frontend/src/lib/videoFormat.ts 에도 있다(미리 알림용). 설계·합의: docs/status/Kling_영상수정_코덱변환_2026-10-28.md
KLING_VIDEO_EDIT_MODELS = frozenset({"kling_video_edit", "kling4_0"})
_KLING_MEDIA_PARAMS = frozenset({"video", "video_references", "image_references", "image", "start_image",
                                 "end_image", "input_video", "medias"})
_KLING_H264_PROFILES = frozenset({66, 77, 88, 100})  # Baseline·Main·Extended·High
_KLING_SHORT_SIDE = (720, 2160)
_KLING_SCALE = ("scale='if(lt(iw,ih),trunc(max(720,min(2160,iw))/2)*2,-2)'"
                ":'if(lt(iw,ih),-2,trunc(max(720,min(2160,ih))/2)*2)'")
_KLING_MAX_BYTES = 200 * 1024 * 1024
_KLING_TRANSCODE_SECONDS = 300
_KLING_TRANSCODE_SLOTS = BoundedSemaphore(2)  # 제출 워커 8개가 동시에 변환하지 않게(차례 대기 상한 없음 — Jay 10-29 A안)
_MP4_MAX_BOXES = 512  # 한 단계에서 훑는 상자 수 상한 — 깨진 파일에서 끝없이 돌지 않게


def _mp4_boxes(f, start: int, end: int) -> list | None:
    """[start, end) 안의 상자 머리들 [(종류, 내용 시작, 상자 끝)] — 내용(mdat 등)은 읽지 않는다.
    크기가 부모 범위를 벗어나거나 잘렸거나 상자가 너무 많으면 None(판별 불가)."""
    out = []
    pos = start
    while pos < end:
        if len(out) >= _MP4_MAX_BOXES or pos + 8 > end:
            return None
        f.seek(pos)
        head = f.read(8)  # 머리 8바이트만 — 확장 크기일 때만 8바이트 더(내용은 한 바이트도 읽지 않는다)
        if len(head) < 8:
            return None
        size, kind = struct.unpack(">I4s", head)
        body = pos + 8
        if size == 1:
            ext = f.read(8) if pos + 16 <= end else b""
            if len(ext) < 8:
                return None
            size = struct.unpack(">Q", ext)[0]
            body = pos + 16
        elif size == 0:
            size = end - pos
        if size < body - pos or pos + size > end:
            return None
        out.append((kind.decode("latin-1"), body, pos + size))
        pos += size
    return out


def _mp4_only(f, box, kind: str):
    """box 안에서 kind 상자 하나 — 없거나 둘 이상이면 None."""
    found = [c for c in (_mp4_boxes(f, box[1], box[2]) or [] if box else []) if c[0] == kind]
    return found[0] if len(found) == 1 else None


def _probe_video_format(path: str) -> dict | None:
    """MP4/MOV 머리(moov → 영상 trak → stsd 항목)에서 코덱·크기·profile·bit depth 를 읽는다(ffmpeg 없이).
    영상 trak·stsd 항목이 정확히 하나일 때만(ffmpeg 의 0:v:0 와 같은 것) — 아니면·못 읽으면 None(판별 불가).
    어느 trak 이든 mdia·hdlr 을 못 읽으면(소리 trak 이라도) 판별 불가 — 깨진 trak 이 영상인지 모르므로."""
    try:
        with open(path, "rb") as f:
            f.seek(0, os.SEEK_END)
            moovs = [b for b in _mp4_boxes(f, 0, f.tell()) or [] if b[0] == "moov"]
            if len(moovs) != 1:
                return None
            videos = []
            for trak in [b for b in _mp4_boxes(f, moovs[0][1], moovs[0][2]) or [] if b[0] == "trak"]:
                mdia = _mp4_only(f, trak, "mdia")
                hdlr = _mp4_only(f, mdia, "hdlr")
                if not hdlr or hdlr[2] - hdlr[1] < 12:
                    return None
                f.seek(hdlr[1] + 8)
                if f.read(4) == b"vide":
                    videos.append(mdia)
            if len(videos) != 1:
                return None
            stsd = _mp4_only(f, _mp4_only(f, _mp4_only(f, videos[0], "minf"), "stbl"), "stsd")
            if not stsd or stsd[2] - stsd[1] < 8 + 86:
                return None
            f.seek(stsd[1] + 4)
            if struct.unpack(">I", f.read(4))[0] != 1:
                return None
            entry = stsd[1] + 8
            f.seek(entry)
            head = f.read(86)
            size, codec = struct.unpack(">I4s", head[:8])
            if size < 86 or entry + size > stsd[2]:
                return None
            width, height = struct.unpack(">HH", head[32:36])
            info = {"codec": codec.decode("latin-1"), "width": width, "height": height, "profile": None, "bit_depth": None}
            avc = info["codec"] in ("avc1", "avc3")
            children = _mp4_boxes(f, entry + 86, entry + size)
            if children is None:  # 표본 항목 안 상자가 깨졌으면 판별 불가(설정 상자가 없는 것과 다르다)
                return None
            config = [b for b in children if b[0] == ("avcC" if avc else "hvcC")]
            if len(config) == 1:
                f.seek(config[0][1])
                raw = f.read(min(config[0][2] - config[0][1], 32))
                if avc and len(raw) >= 2:
                    info["profile"] = raw[1]
                elif not avc and len(raw) >= 19:
                    info["profile"] = raw[1] & 0x1F
                    info["bit_depth"] = (raw[17] & 0x07) + 8
            return info
    except (OSError, struct.error, ValueError):
        return None


def _kling_video_verdict(info: dict | None) -> str:
    """로컬 정책: 'skip'(변환 생략 후보) · 'out_of_range'(변환 대상 — 해상도가 범위 밖) · 'convert'(변환 대상) · 'unknown'(판별 불가)."""
    if not info or not info.get("width") or not info.get("height"):
        return "unknown"
    if not (_KLING_SHORT_SIDE[0] <= min(info["width"], info["height"]) <= _KLING_SHORT_SIDE[1]):
        return "out_of_range"
    if info.get("codec") in ("avc1", "avc3") and info.get("profile") in _KLING_H264_PROFILES:
        return "skip"
    return "convert"


_FFMPEG_H264: dict = {}
_FFMPEG_H264_TTL_SECONDS = 600.0


def _ffmpeg_h264() -> str | None:
    """H.264(libx264)로 쓸 수 있는 ffmpeg 경로 — CONTENT_HUB_FFMPEG → PATH(백엔드 video_convert.find_ffmpeg 와 같은 순서).
    결과를 10분 기억한다(설치하면 다음 확인부터 반영)."""
    now = time.monotonic()
    if _FFMPEG_H264.get("until", 0.0) > now:
        return _FFMPEG_H264.get("path")
    env = os.environ.get("CONTENT_HUB_FFMPEG")
    ff = env if env and os.path.isfile(env) else shutil.which("ffmpeg")
    ok = False
    if ff:
        try:
            out = subprocess.run([ff, "-hide_banner", "-encoders"], capture_output=True, timeout=20,
                                 creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
            ok = out.returncode == 0 and b" libx264 " in out.stdout
        except (OSError, subprocess.SubprocessError):
            ok = False
    _FFMPEG_H264.update(path=ff if ok else None, until=now + _FFMPEG_H264_TTL_SECONDS)
    return _FFMPEG_H264["path"]


def _transcode_for_kling(ff: str, source: str) -> tuple[str | None, str | None]:
    """원본은 그대로 두고 요청마다 새 H.264 yuv420p 사본(짧은 변 720~2160 짝수·비율 유지·첫 오디오만 AAC·길이·fps 옵션 없음)을 만든다.
    (사본 경로, None) 또는 (None, 사유) — 이 단계의 오류는 밖으로 내지 않는다(제출 허가 전이라 과금 없음)."""
    dst = None
    keep = False
    reason = "알 수 없는 오류"
    _KLING_TRANSCODE_SLOTS.acquire()
    try:
        fd, dst = tempfile.mkstemp(prefix="mvhub-kling-", suffix=".mp4")
        os.close(fd)  # 윈도우 — 핸들을 닫은 뒤 ffmpeg 가 덮어쓴다(-y)
        cmd = [ff, "-nostdin", "-hide_banner", "-loglevel", "error", "-y", "-i", source,
               "-map", "0:v:0", "-map", "0:a:0?", "-vf", _KLING_SCALE,
               "-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-pix_fmt", "yuv420p", "-profile:v", "high",
               "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", dst]
        out = subprocess.run(cmd, capture_output=True, timeout=_KLING_TRANSCODE_SECONDS,
                             creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        size = os.path.getsize(dst)
        if out.returncode == 0 and 0 < size <= _KLING_MAX_BYTES:
            keep = True
            return dst, None
        if out.returncode == 0:
            reason = "변환본이 비었습니다" if size <= 0 else f"변환본이 200MB 를 넘습니다({size // (1024 * 1024)}MB)"
        else:
            detail = (out.stderr or b"").decode("utf-8", "replace").strip()  # 작업자 PC 코드 페이지와 무관하게
            reason = _sanitize_diagnostic(detail)[-300:] or f"ffmpeg 종료 코드 {out.returncode}"
    except subprocess.TimeoutExpired:  # subprocess.run 이 ffmpeg 를 끝내고 회수한 뒤 올린다
        reason = f"ffmpeg 가 {_KLING_TRANSCODE_SECONDS}초 안에 끝나지 않았습니다"
    except (OSError, subprocess.SubprocessError, ValueError) as exc:
        reason = _sanitize_diagnostic(str(exc))[:300]
    finally:
        _KLING_TRANSCODE_SLOTS.release()
        # 돌려줄 사본만 남긴다 — 예상 밖 예외(위에서 안 잡힌 것)로 빠져나갈 때도 사본을 지운다(지우기 실패는 삼킨다)
        if dst and not keep:
            try:
                os.remove(dst)
            except OSError:
                pass
    return None, reason


def _kling_video_arg(path: str, copies: list) -> tuple[str, str | None]:
    """Kling 영상 수정에 --video 로 넘길 값과 실패 사유(None = 계속). 변환 사본은 copies 에 더한다(요청이 끝날 때 지움).
    제출 허가 전 단계라 여기서 난 오류는 모두 사유로 바꾼다 — 밖으로 새면 실행 루프가 '제출 확인 필요'로 묶는다."""
    failed = "Kling 용 영상 변환에 실패해 생성하지 않았습니다({}) — Seedance 2.5 편집을 쓰세요(과금 없음)"
    try:
        info = _probe_video_format(path)
        verdict = _kling_video_verdict(info)
        if verdict == "skip":
            return path, None
        ff = _ffmpeg_h264()
        if not ff:
            if verdict == "out_of_range":
                return path, ("앱의 변환 정책상 Kling 영상 수정에는 짧은 변 720~2160px 영상을 보냅니다"
                              f"(이 영상 {info['width']}×{info['height']} · {info['codec']}). 이 PC 에 H.264 변환용 ffmpeg 가 없어 "
                              "바꿔 올리지 못해 생성하지 않았습니다 — Seedance 2.5 편집을 쓰거나 ffmpeg 를 설치하세요(과금 없음)")
            print(f"  ⚠ Kling: 영상 형식({verdict}) — H.264 변환용 ffmpeg 가 없어 원본 그대로 보냅니다")
            return path, None
        converted, error = _transcode_for_kling(ff, path)
        if not converted:
            return path, failed.format(error)
        copies.append(converted)
        shape = f"{info['width']}×{info['height']} · {info['codec']}" if info else "형식 모름"
        print(f"  ↻ Kling: 영상을 H.264 로 바꿔 올립니다(원본 {shape} · 원본 파일은 그대로)")
        return converted, None
    except Exception as exc:  # noqa: BLE001 — 변환 단계(제출 허가 전) 오류만 — create 전 실패로 끝낸다
        return path, failed.format(_sanitize_diagnostic(str(exc))[:200])


_submission_context = local()


class _AccountChanged(Exception):
    """유료 호출 전 중단. 일반 실패나 제출 결과 불명으로 보고하지 않는다."""


class _SubmissionAccount:
    """같은 자격 파일의 확인 결과만 공유한다. 파일이 없으면 매번 다시 확인한다."""

    def __init__(self, email: str | None):
        self.email = email
        self.stamp = _ACCT_CYCLE.get("credentials")
        self.lock = Lock()
        self.stop = Event()
        self.returned = Event()
        self.hold_reason: str | None = None
        self.confirmed = False

    def hold(self, reason: str) -> None:
        self.hold_reason = reason
        self.stop.set()

    def check(self, cli: str) -> None:
        with self.lock:
            if self.stop.is_set():
                raise _AccountChanged
            current = _credentials_stamp()
            if current is None or current != self.stamp:
                email = _read_account_email(cli)
                if not email or email.lower() != (self.email or "").lower():
                    self.hold("mismatch" if email else "unknown")
                    _invalidate_account_cycle()
                    raise _AccountChanged
                self.stamp = current


def _submit_one(
    server: str,
    token: str,
    cli: str,
    account_email: str | None,
    r: dict,
    ref_cache: dict,
    upload_cache: dict,
    upload_lock: Lock,
    workspace_lock: Lock,
    agent_id: str,
    account: _SubmissionAccount | None = None,
) -> dict | None:
    """대기 요청 1건을 내 로컬 CLI 로 제출하고 추적 정보를 반환한다.
    제출 워커에서 호출되므로 정상적인 입력·CLI 실패는 여기서 보고하고 None 을 반환한다.
    레퍼런스는 배치 시작 때 한 번씩만 받아둔 `ref_cache`(값→해석값) 를 조회만 한다(중복 다운로드 방지).
    Kling 영상 수정용 변환 사본은 이 요청이 끝날 때(성공·실패 어느 쪽이든) 지운다."""
    kling_copies: list[str] = []
    # workspace set은 사이클 캐시를 비운다. 제출 중인 워커는 선점 때의 신원을 끝까지 쓴다.
    _submission_context.account = account or _SubmissionAccount(account_email)
    try:
        return _submit_one_attempt(server, token, cli, account_email, r, ref_cache, upload_cache, upload_lock,
                                   workspace_lock, agent_id, kling_copies)
    except _AccountChanged:
        _release_claim(server, token, r["id"], agent_id)
        return None
    finally:
        del _submission_context.account
        _cleanup(kling_copies)  # 지우기 실패는 삼킨다 — 결과·원래 사유를 덮지 않는다


def _submit_one_attempt(
    server: str,
    token: str,
    cli: str,
    account_email: str | None,
    r: dict,
    ref_cache: dict,
    upload_cache: dict,
    upload_lock: Lock,
    workspace_lock: Lock,
    agent_id: str,
    kling_copies: list,
) -> dict | None:
    rid, model, prompt = r.get("id"), r.get("model"), r.get("prompt") or ""
    if not model:
        _fail(server, token, rid, "모델 없음")
        return None
    # ★CLI 프롬프트는 반드시 한 줄 — 개행이 있으면 Higgsfield 가 레퍼런스(입력 이미지)를 못 붙여 '엉뚱한
    #  결과물'이 나온다(실측). 프론트 신규·재사용·재생성·직접 API·옛 DB 데이터 어느 경로로 왔든 최종 관문인
    #  여기서 한 번에 접는다(display_prompt 는 서버가 별도 보관하므로 표시·재사용 줄바꿈은 영향 없음).
    if model not in TTS_MODELS:
        prompt = re.sub(r"\s+", " ", prompt).strip()
    # 레퍼런스 토큰 @imageN 은 알약이 serialize 한 형태다. CLI 는 <<<imageN>>> 를 받아야 하므로 여기서도 되돌린다
    #  (재생성·옛 데이터 등 프론트 정규화를 우회한 경로 방어). simage/eimage→image, vedio→video.
    if model not in TTS_MODELS:
        prompt = _canon_media_ref_tokens(prompt)
    # 통째 JSON 프롬프트(작업자가 지시서를 붙여넣는 경우)는 CLI 가 '객체'로 파싱해 거부한다 →
    # zero-width space 를 앞에 붙여 문자열로 받게 한다(힉스 웹과 동일 동작, 내용은 그대로).
    prompt = _shield_json_prompt(prompt)
    if model in UPSCALE_MODELS:
        # 업스케일은 CLI 가 prompt 를 거절한다 — 자리표시·동기화 '(제목 없음)'·재생성 덮어쓰기 무엇이 와도 늘 뺀다(Codex 설계 확인 P1-1).
        #  제출 지문도 빈 prompt 로 둔다(복구 대조가 prompt 없는 응답과 맞게 — _matches_submission_fingerprint).
        prompt = ""
    # ★create-first: --wait 없이 제출해 job_id 를 즉시 확보한다. 긴 대기(15~30분)를 시작하기 전에
    #  job_id 를 서버에 앵커해두어, 대기 중 프로그램이 꺼져도 재조정이 반드시 이어받아 완료시킨다.
    args = ["generate", "workflow" if model == "draw_to_video" or model in VIDEO_VOICE_MODELS else "create", model]
    remote_options = _uses_remote_draft_options(r)
    if remote_options:
        # 원본 프롬프트는 복구 지문에만 쓴다. 완성에 다시 보내면 공급자가 거절한다.
        prompt = r.get("prompt") or ""
    elif model not in {"elevenlabs_v4", "elevenlabs_v4_turbo"} and model not in VIDEO_VOICE_MODELS and model not in UPSCALE_MODELS:
        args += ["--prompt", prompt]
    # ★batch_size 는 1 로 강제 — create-first 는 잡 1개(=카드 1개)를 앵커·대기하므로, N>1 이면 나머지
    #  잡이 앵커·검증 없이 나중에 synced 독립 카드로 새어 나온다(프론트 배치는 요청 N개 복제 방식이라 무영향).
    params = dict(r.get("params") or {})
    if str(params.get("batch_size", "1")) != "1":
        print(f"  ⚠ batch_size={params.get('batch_size')} → 1 강제(카드 1개=잡 1개 원칙)")
        params["batch_size"] = 1
    allowed_params = {"resolution", "draft_job_id", "draft"} if remote_options else _allowed_params(cli, model)
    if model in AUDIO_MODELS_V1:
        try:
            _validate_audio_request(model, r.get("prompt") or "", params, r.get("references") or [])
        except ValueError as exc:
            _fail(server, token, rid, str(exc))
            return None
        if r.get("media_protocol") != "audio-models-v1" or not allowed_params:
            _fail(server, token, rid, "오디오 생성 계약 또는 모델 옵션을 확인할 수 없습니다")
            return None
        wire_params = audio_cli_params(model, r.get("prompt") or "", params)
        if set(wire_params) - allowed_params or any(
            _param_enum(model, k) and str(v) not in _param_enum(model, k)
            for k, v in wire_params.items()
        ):
            _fail(server, token, rid, "현재 모델이 지원하지 않는 음성 생성 옵션입니다")
            return None
    if model in VIDEO_VOICE_MODELS:
        try:
            _validate_video_voice_request(model, params, r.get("references") or [])
        except ValueError as exc:
            _fail(server, token, rid, str(exc))
            return None
        if r.get("media_protocol") != "video-voice-v1" or not allowed_params:
            _fail(server, token, rid, "보이스 체인지·번역 계약 또는 옵션을 확인할 수 없습니다")
            return None
        # 견적 문맥(cost_context)은 CLI 생성 인자가 아니다 — dict 라 _param_flags 도 보내지 않는다.
        wire_params = {k: v for k, v in params.items() if k != "cost_context"}
        if set(wire_params) - allowed_params or any(
            _param_enum(model, k) and str(v) not in _param_enum(model, k)
            for k, v in wire_params.items()
        ):
            _fail(server, token, rid, "현재 모델이 지원하지 않는 보이스 체인지·번역 옵션입니다")
            return None
    if model in {"draw_to_video", "text2speech_v2"}:
        if r.get("media_protocol") != "media-v2" or not allowed_params:
            _fail(server, token, rid, "미디어 생성 계약 또는 모델 옵션을 확인할 수 없습니다")
            return None
        expected_params = ({"duration", "resolution", "aspect_ratio", "enhancer", "generate_audio"}
                           if model == "draw_to_video" else {"variant", "voice_id", "voice_type"})
        if set(params) - expected_params or set(params) - allowed_params:
            _fail(server, token, rid, "지원하지 않는 미디어 생성 옵션입니다")
            return None
        if model == "text2speech_v2":
            limits = {"elevenlabs": 5000, "minimax": 10000, "seed_speech": 15000, "vibe_voice": 5000, "cozy_voice": 5000}
            limit = limits.get(params.get("variant"), 0)
            if not limit or len(r.get("prompt") or "") > limit or params.get("voice_type") != "preset" or not params.get("voice_id"):
                _fail(server, token, rid, "내레이션 모델 또는 목소리 설정을 확인하세요")
                return None
    draft_rule = _DRAFT_MODELS.get(model)
    if draft_rule and allowed_params:
        allowed_params = allowed_params | {"draft", "draft_job_id"}
    draft_flags = _fingerprint_params(params, allowed_params)
    if draft_flags.get("draft_job_id") and str(draft_flags.get("draft")).lower() == "true":
        _fail(server, token, rid, "Draft 생성과 기존 Draft 완성은 동시에 요청할 수 없습니다")
        return None
    if model in KLING_VIDEO_EDIT_MODELS and set(params) & _KLING_MEDIA_PARAMS:
        # 옵션에 넣은 미디어는 아래 레퍼런스 고리(형식 판별·변환)를 건너뛰어 --video 로 나간다 — 레퍼런스로만 받는다
        _fail(server, token, rid, "Kling 영상 수정의 영상·이미지는 레퍼런스로만 받습니다(옵션에 넣은 미디어는 보내지 않았습니다)")
        return None
    refs, ref_error = _refs_for_cli(model, [] if remote_options else r.get("references") or [])
    if ref_error:
        _fail(server, token, rid, ref_error)
        print(f"  ✗ {model}: {ref_error}")
        return None
    # ★mode 는 레퍼런스 유무에 맞춰 제출 직전에 보정(_seedance_mode_for_refs) — 플래그·제출 지문 모두 보정값 기준.
    if remote_options:
        if (not isinstance(params["draft_job_id"], str) or not params["draft_job_id"].strip()
                or params.get("resolution") not in draft_rule["finishes"]):
            _fail(server, token, rid, "드래프트를 찾을 수 없습니다")
            return None
        params = {"draft_job_id": params["draft_job_id"], "resolution": params["resolution"], "draft": False}
    elif not (draft_rule and params.get("draft_job_id")):
        mode_enum = _param_enum(model, "mode")
        if model in _OMNI_MODE_MODELS and not allowed_params and not mode_enum:
            # 일시 스키마 조회 실패에도 이 모델의 프레임이 CLI 기본 t2v 로 새지 않게 한다.
            mode_enum = {"omni_reference"}
        params, mode_note = _seedance_mode_for_refs(model, params, refs, mode_enum)
        if not mode_note and not _uses_single_start_image(model):
            params, mode_note = _reference_mode_for_refs(params, refs, mode_enum)
        if mode_note:
            print(f"  ⚠ {model}: {mode_note}")
    # 실제로 나갈 경로와 스칼라만 검사한다 — 스키마가 걸러낼 옛 카드 값은 조합에 영향을 주지 않는다.
    wire_refs = [ref for ref in refs if isinstance(ref, dict) and ref.get("file_path")]
    wire_params = _fingerprint_params(params, allowed_params)
    _strip_closed_model_gates(model, wire_params)
    for name in ("extension_mode", "dynamic_range", "frame_count", "frame_duration_ms"):
        if name not in wire_params:
            params.pop(name, None)
    rule_error = (_reference_rule_error(model, wire_params, wire_refs)
                  or _reference_prompt_error(model, prompt, wire_refs)
                  or (not remote_options and _model_option_error(model, wire_params, prompt, wire_refs)))
    if not rule_error and len(refs) > _MAX_TOTAL_REFS:
        # 전송을 건너뛴 빈 슬롯도 서버 제출 지문에는 남는다.
        rule_error = f"레퍼런스는 모두 합쳐 {_MAX_TOTAL_REFS}개까지 넣을 수 있습니다"
    # 스키마(받은 것)에서 prompt_mode 가 빠졌는데 값이 있으면 조용히 빼지도(다른 모드로 과금), 억지로 보내지도(CLI 가 begin 뒤 거절 →
    #  '제출 여부 미확인') 않고 begin 전에 끝낸다(배포 1218d 리뷰 B-04). 완성은 위에서 원본 번호·화질만 남아 해당 없음.
    if (not rule_error and model in _IMAGE_REFS_ONLY_MODELS and not remote_options and allowed_params
            and "prompt_mode" not in allowed_params and params.get("prompt_mode") not in (None, "")):
        rule_error = "이 모델이 Generation mode 를 더는 받지 않습니다 — 업데이트가 필요합니다"
    if rule_error:
        _fail(server, token, rid, rule_error)
        print(f"  ✗ {model}: {rule_error}")
        return None
    if prompt == _NO_TEXT_PLACEHOLDER and "--prompt" in args and _placeholder_prompt_is_optional(model, params, refs):
        at = args.index("--prompt")
        del args[at:at + 2]
        prompt = ""
    if remote_options:
        args += ["--draft_job_id", params["draft_job_id"], "--resolution", params["resolution"]]
    elif model in {"elevenlabs_v4", "elevenlabs_v4_turbo"}:
        wire_params = audio_cli_params(model, r.get("prompt") or "", params)
        args += ["--dialogue", json.dumps(wire_params.pop("dialogue"), ensure_ascii=False)]
        args += _param_flags(wire_params, allowed_params)
    else:
        args += _param_flags(params, allowed_params)
    # 레퍼런스 — 다운로드 없이 배치 공유 캐시 조회만(해석값=공개 URL 또는 로컬 임시파일경로).
    unresolved: list = []
    upload_failed: list = []
    seedance_media_ids: list = []  # [(role, upload_id)] — 1.x references 플래그용
    seedance_cached_paths: list[str] = []
    ref_digests: dict[str, dict] = {}
    submitted_refs: list[dict] = []
    direct_order: list[int] = []
    media_order: list[int] = []
    expected_image_inputs = 0  # 우리가 실제로 CLI 에 넣은 입력 이미지 개수(사후 부착 검증용)
    for position, ref in enumerate(refs):
        submitted = {"position": position, "type": ref.get("type"), "input_role": ref.get("role")}
        if ref.get("reference_id"):
            submitted["reference_id"] = ref["reference_id"]
        submitted_refs.append(submitted)
        val = ref.get("file_path")
        if not val:
            continue
        seedance_media = _uses_single_start_image(model) and _is_omni_media_ref(ref)
        resolved = ref_cache.get(val)
        if not resolved:
            unresolved.append(val)
            continue
        if model in _MIN_REF_IMAGE_SIDE and _is_image_ref(ref) and os.path.isfile(resolved):
            size_error = _reference_image_error(model, resolved)
            if size_error:
                _fail(server, token, rid, size_error)
                print(f"  ✗ {model}: {size_error}")
                return None
        if seedance_media:
            # Seedance 옴니 레퍼런스는 --image 로 넘기면 start_image 로 오해된다. upload create 로
            # id 를 만들어(업로드 캐시 재사용) 역할별 --*-references 플래그로 넘긴다.
            # 옛 --medias 는 CLI 1.x 에서 제거됨("Unknown params: medias").
            data, from_cache = _upload_for_media(cli, resolved, upload_cache, upload_lock)
            if not data:
                upload_failed.append(val)
                continue
            if from_cache:
                seedance_cached_paths.append(resolved)
            media_role = _media_role(ref)
            seedance_media_ids.append((media_role, data["id"]))
            submitted.update(role=media_role, upload_id=data["id"])
            media_order.append(position)
            if media_role == "image":
                expected_image_inputs += 1
            continue
        flag = ("--audio-references" if ref.get("type") == "audio" else "--image-references") if model in SEED_AUDIO_MODELS else _role_flag(ref.get("role"))
        arg = resolved
        if model in KLING_VIDEO_EDIT_MODELS and flag == "--video" and not _UUID_RE.fullmatch(resolved):
            # Kling 이 받지 못할 수 있는 영상은 H.264 사본으로(원본·지문·로컬 보관은 원본 그대로) — 제출 허가 전이라 실패해도 과금 없음.
            # 업로드 ID(UUID)는 로컬 파일이 아니라 바꿀 수 없다 — 지금처럼 그대로 보낸다(ffmpeg 유무와 무관, Codex 독립 리뷰 2차 P2)
            arg, kling_error = _kling_video_arg(resolved, kling_copies)
            if kling_error:
                _fail(server, token, rid, kling_error)
                print(f"  ✗ {model}: {kling_error}")
                return None
            if arg != resolved:
                submitted["transcoded"] = "h264"
        args += [flag, arg]
        # 서버 전달 확인은 응답의 video_references 를 'video' 로 읽는다(repo/gen_requests._reference_delivery_check) — 같은 표기로 남긴다
        submitted["role"] = "video" if flag == "--video-references" else flag.removeprefix("--").replace("-", "_")
        if _UUID_RE.fullmatch(resolved):
            submitted["upload_id"] = resolved
        direct_order.append(position)
        if flag in ("--image", "--start-image", "--end-image", "--image-references"):
            expected_image_inputs += 1
    if unresolved:
        # 레퍼런스를 못 가져오면 그대로 생성 시 입력 이미지 없이 엉뚱하게 나오고 크레딧만
        # 소모된다 → 실행하지 않고 명확한 사유로 실패시킨다.
        bad_ref = _safe_ref_label(unresolved[0])
        _fail(server, token, rid, f"레퍼런스를 가져올 수 없습니다({len(unresolved)}개): {bad_ref}")
        print(f"  ✗ 레퍼런스 해석 불가 — 실행 안 함: {bad_ref}")
        return None
    if upload_failed:
        bad_ref = _safe_ref_label(upload_failed[0])
        _fail(server, token, rid, f"레퍼런스를 업로드할 수 없습니다({len(upload_failed)}개): {bad_ref}")
        print(f"  ✗ 레퍼런스 업로드 실패 — 실행 안 함: {bad_ref}")
        return None
    seedance_ref_args = _seedance_ref_args(seedance_media_ids)
    args += seedance_ref_args
    # ★명령줄이 윈도우 한도를 넘으면 CLI 가 시작도 못 하고 OSError 가 워커 밖으로 새어, 과금이 없는데도
    #  '제출 여부 불명'(수동 복구)으로 묶였다. 서버 제출 허가·create 전인 여기서 재서 일반 실패로 끝낸다.
    #  길이는 subprocess 가 실제로 넘기는 문자열 그대로 잰다(sync: _run_cli_json 의 argv 조립).
    cmdline = subprocess.list2cmdline([*_cli_argv(cli), *args, "--json"])
    # 이모지는 두 칸이라 len() 은 모자라게 센다. surrogatepass: 깨진 글자가 섞여도 여기서 예외를 내지 않는다.
    cmdline_len = len(cmdline.encode("utf-16-le", "surrogatepass")) // 2
    if cmdline_len > _WIN_CMDLINE_MAX:
        reason = (
            f"생성 명령이 너무 깁니다(전체 {cmdline_len:,}자 · 프롬프트 {len(prompt):,}자, "
            f"한도 {_WIN_CMDLINE_MAX:,}자) — 프롬프트를 줄여 다시 생성하세요"
        )
        _fail(server, token, rid, reason)
        print(f"  ✗ {model}: {reason}")
        return None
    submission_fingerprint = _submission_fingerprint(
        model, prompt, params, (allowed_params | {"voice_id", "voice_type"}) if model in AUDIO_MODELS_V1 else allowed_params, refs
    )
    submission_fingerprint["submitted_refs"] = submitted_refs
    submission_fingerprint["arg_order"] = direct_order + media_order
    for position, ref in enumerate(refs):
        val = ref.get("file_path")
        resolved = ref_cache.get(val)
        if val and resolved:
            digest = _reference_digest(resolved)
            if digest:
                submitted_refs[position].update(digest)
                expected = ref.get("expected_asset_content_id") or ref.get("asset_content_id")
                if expected and expected != "sha256:" + digest["sha256"]:
                    name = _safe_ref_label(val).rsplit("|", 1)[-1].rsplit("/", 1)[-1]
                    _fail(server, token, rid, f"레퍼런스({name})가 예상한 내용과 달라 생성을 멈췄습니다 · 크레딧은 쓰지 않았습니다")
                    return None
                if r.get("asset_content_protocol") == 1 and not _preserve_reference(
                    server, token, val, resolved, digest, r, account_email
                ):
                    _fail(server, token, rid, "레퍼런스의 로컬 보관을 확인하지 못해 생성을 중단했습니다")
                    return None
                reference_id = ref.get("reference_id")
                if isinstance(reference_id, str) and reference_id:
                    ref_digests[reference_id] = {**digest, "reference_id": reference_id}
                else:
                    ref_digests[val] = digest
            elif r.get("asset_content_protocol") == 1:
                _fail(server, token, rid, "레퍼런스의 실제 파일 내용을 확인하지 못했습니다")
                return None
    if ref_digests:
        submission_fingerprint["ref_digests"] = ref_digests
    # 프롬프트 원문은 agent.log 에 영속하지 않는다(Host 콘솔 /summary 로도 노출되므로) — 길이만
    print(f"  → {model}: 프롬프트 {len(prompt)}자")
    # 1) 비대기 제출 → job_id 즉시 확보(create 가 과금원). 응답 실측은 ["<uuid>"] 배열.
    # workspace 선택은 CLI 전역 상태다. 전환·검증부터 generate create 반환까지 한 요청만 진입시켜,
    # 다른 제출 스레드가 중간에 공간을 바꾸는 경합을 막는다. create 반환 뒤 원격 추적은 다시 병렬이다.
    with workspace_lock:
        account = _submission_context.account
        account.check(cli)
        workspace_id, workspace_error = _ensure_request_workspace(cli, r.get("workspace"))
        account.check(cli)
        if not workspace_id:
            reason = f"워크스페이스 확인 실패 — 생성하지 않음: {workspace_error}"
            _fail(server, token, rid, reason)
            print(f"  ✗ {reason}")
            return None
        # 신 서버가 claim_phase=claimed를 보낸 경우에만 2단계 제출 계약을 적용한다. ACK가 없으면
        # generate create를 절대 호출하지 않는다. 구 서버 응답에는 이 필드가 없어 기존 흐름 유지.
        if r.get("claim_phase") == "claimed" and not _begin_submission(
            server, token, rid, agent_id, submission_fingerprint
        ):
            # 실제로 대기열에 돌려놓은 경우만 이번 사이클의 재선점을 막는다.
            if _release_claim(server, token, rid, agent_id):
                account.returned.set()
            if not account.stop.is_set():
                print("  ✗ 서버 제출 허가를 확인하지 못해 생성하지 않았습니다")
            return None
        # ★과금 공간을 **이 호출에** 박는다(전역 선택에 기대지 않는다). 위에서 검증한 그 id 를 그대로
        #  쓴다 — 여기서 다시 조회하면 그 사이 허브가 바꾼 전역을 따라가 막으려던 경합이 되살아난다.
        #  2026-09-11 실측: 전역=뻘뻘뻘 / env=R&D 로 생성했더니 **R&D 에서만** 1크레딧이 빠졌다.
        #  실패해도 env 를 빼고 재시도하지 않는다 — create 는 이미 과금됐을 수 있다(중복 생성 금지).
        create_env = {**os.environ, "HIGGSFIELD_WORKSPACE_ID": workspace_id}
        account.check(cli)
        created, cli_error = _run_cli_json(cli, *args, timeout=_SUBMIT_TIMEOUT_SECONDS, env=create_env)
    job_id = _extract_created_id(created, cli_error)
    if not job_id:
        # 직접 CLI 거절의 선두만 확정 실패로 인정한다. 인자·부분 응답은 근거가 아니다.
        error_body = (cli_error or "").partition(" — cmd:")[0]
        if error_body.startswith("CLI 실패:"):
            error_body = error_body.removeprefix("CLI 실패:").strip()
            error_body = error_body.removeprefix("Error:").strip()
            expiry = draft_rule and draft_rule["expiry"]
            if (expiry and params.get("draft_job_id")
                    and params.get("draft") is False and created is None
                    and re.match(re.escape(expiry) + r"(?:$|[\s.!?;:—])", error_body)):
                _fail(server, token, rid, _sanitize_diagnostic(cli_error).strip()[:700])
                return None
        # generate create를 호출한 뒤에는 exit code·타임아웃만으로 외부 미제출을 증명할 수 없다.
        # 자동 fail/재시도하면 이미 결제된 작업을 한 번 더 만들 수 있으므로 수동 복구 상태로 격리한다.
        reason = _sanitize_diagnostic(cli_error or "잡 id를 확인하지 못했습니다").strip()[:700]
        if cli_error:
            print(f"[경고] {cli_error}")
            _print_cli_issue(cli_error)
        if seedance_cached_paths and _should_invalidate_reference_cache(cli_error):
            for cached_path in seedance_cached_paths:
                _invalidate_upload_cache(upload_cache, cached_path, upload_lock)
            print("  ↻ 다음 명시적 재실행을 위해 실패한 레퍼런스 업로드 캐시를 비웠습니다")
        reported = _require_submission_recovery(server, token, rid, reason)
        suffix = "" if reported else " (서버 보고 실패 — lease 만료 시 자동 격리)"
        print(f"  ⚠ 제출 확인 필요 / Submission check needed — 자동 재실행하지 않습니다: {reason}{suffix}")
        return None
    # 2) job_id 확보 뒤에는 로컬 기록 실패로 작업을 실패 처리하지 않는다. 메모리 추적부터
    #    구성하고 outbox/서버 ACK를 시도한다. 둘 다 실패한 채 종료되면 서버 lease 복구 확인 대상이다.
    tracked = {
        "rid": rid,
        "job_id": job_id,
        # workflow 완료 응답의 참조 모양은 유료 실측 전이다. 실제 제출 자료는 지문에 보존하되
        # 기존 이미지 모델의 '0장' 강제 실패 규칙을 이 workflow에 적용하지 않는다.
        "expected_image_inputs": 0 if model == "draw_to_video" or model in VIDEO_VOICE_MODELS else expected_image_inputs,
        "deadline": time.monotonic() + _ACTIVE_TRACKING_TIMEOUT_SECONDS,
        "next_direct_check": 0.0,
        "provider_status": None,
        "check_failures": 0,
    }
    _anchor_tracked_safe(server, token, account_email, tracked)
    return tracked


def _env_int(name: str, default: int, minimum: int, maximum: int) -> int:
    """환경변수 정수를 안전한 범위로 읽는다(잘못된 값이면 기본값)."""
    try:
        value = int(os.environ.get(name, str(default)))
    except (TypeError, ValueError):
        value = default
    return max(minimum, min(maximum, value))


# 로컬 CLI 프로세스 수와 원격 진행 작업 수는 서로 다른 자원이다.
# 제출은 적은 워커로 차례로 밀어 넣고, 제출이 끝난 작업은 단일 조회 루프가 추적한다.
_SUBMIT_WORKERS = _env_int("MVHUB_CLI_SUBMIT_WORKERS", 8, 1, 32)
_MAX_IN_FLIGHT_JOBS = max(
    _SUBMIT_WORKERS,
    _env_int("MVHUB_CLI_MAX_IN_FLIGHT", 64, 1, 256),
)
_JOB_POLL_INTERVAL_SECONDS = 5.0
# 처리 중 작업의 다음 직접 확인(2026-11-07 속도 점검 2-A: 30→15). 대기 바퀴도 이 시각에 맞춰 깨어난다(`_next_wait_seconds`) —
# 종전엔 30초 예약이 25초 롱폴 바퀴를 건너뛰어 실제로는 약 50초마다 확인했고 끝난 생성이 그만큼 늦게 떴다.
_DIRECT_CHECK_INTERVAL_SECONDS = 15.0
# 조회·보고 실패의 재시도 간격 바탕(30·60·120초) — 정상 간격과 따로 둔다(장애 중 재시도까지 늘리지 않게, Codex).
_DIRECT_CHECK_RETRY_SECONDS = 30.0
# 한 추적 패스가 **새 확인을 시작**하는 데 쓰는 시간 상한(2026-09-12). 종전엔 고정 8건이라
# 의도한 확인 간격(_DIRECT_CHECK_INTERVAL_SECONDS=30초)을 지킬 수 없었다 — 추적이
# 롱폴 사이클당 1회(약 25초)만 돌아서, 64건이면 한 바퀴에 ceil(64/8)×25초 ≈ 200초가 걸렸다.
# 실측(generate get): p50 452ms · p95 471ms · 최대 522ms(정상 네트워크, n=20).
# ★"10초면 20건 넘게" 는 이 함수를 **단독으로** 부를 때다. `tracking_pass` 에서는 직접 확인이
#  예산의 일부(_DIRECT_CHECK_BUDGET_SHARE)만 쓰므로 그보다 적다.
# ★진행 중인 확인을 중간에 버리지는 않는다. 확정 보고를 끊으면 카드가 어중간한 상태로 남는다.
#  그래서 한 패스는 이 값을 넘길 수 있다. **얼마나 넘는지 낙관하지 말 것**(코덱스 재현):
#  직접 확인이 6초 쓰고 → 마지막 조회가 15초(누적 21초) → 재조정 강제 1건이 15초(누적 36초).
#  ACK HTTP 기본 timeout 60초는 여기 더 붙는다. '조회 시작 예산' 계약의 값이다.
# ★공짜가 아니다(코덱스 지적) — 이만큼 새 요청 처리·동기화·인증 확인이 뒤로 밀린다.
# ★하한이 최소 슬라이스보다 충분히 커야 한다(코덱스 재현): 1초로 두면 시각을 읽는 순간
#  남은 시간이 이미 1초 미만이라 **한 건도 조회하지 않고** 매 패스가 끝난다.
_DIRECT_CHECK_BUDGET_SECONDS = float(_env_int("MVHUB_CLI_TRACK_BUDGET", 10, 3, 60))
# 개별 조회 상한. ★남은 예산으로 **자르지 않는다** — 예산은 조회를 *시작할지*만 가르고,
# 시작한 조회는 이 시간을 온전히 받는다. 남은 예산으로 자르면 끝낼 수 없는 시간만 주고 실패한다.
# (종전 120초도 상한은 있었다. 문제는 그 값이 커서 순차 호출로 누적됐다는 것이다 — 실측 최대 522ms)
_DIRECT_CHECK_TIMEOUT_SECONDS = 15.0
# 이보다 적게 남았으면 새 조회를 시작하지 않는다 — 인위적인 timeout 을 만들지 않는다.
_DIRECT_CHECK_MIN_SLICE_SECONDS = 1.0


def _budget_allows(budget_end: float | None) -> bool:
    """이 예산으로 **새 호출을 시작해도 되나.**

    ★계약(이 파일 전체에 같게 적용): 예산은 **시작할지**만 가르고, 시작한 호출은 정상 timeout 을
     온전히 받는다. 남은 예산으로 timeout 을 자르면 끝낼 수 없는 시간만 주고 실패한다.
     그래서 한 패스는 예산 + **마지막으로 시작한 호출 1건**만큼 넘을 수 있다.
    """
    return budget_end is None or (budget_end - time.monotonic()) >= _DIRECT_CHECK_MIN_SLICE_SECONDS

# 재조정(서버가 준 '확인중' 후보) 재시도 간격 — **프로세스 메모리**.
# ★왜(2026-09-12): 서버는 매 사이클 같은 후보 목록을 준다. 조회가 실패하면 다음 사이클에 또
#  같은 잡을 부르고, 실패가 이어지면 그대로 낭비가 쌓인다(후보는 최대 200건). 추적 폴링에는
#  이미 check_failures 지수 백오프가 있는데 이 경로에만 없었다.
# ★영속화하지 않는다: 에이전트를 다시 켜면 한 번씩 다시 보는 편이 맞고(그사이 서버 상태가
#  바뀌었을 수 있다), 이걸 위해 스키마를 늘릴 이유가 없다.
# ★범위를 (서버, 계정)으로 나눈다(코덱스 지적): job_id 단독 전역 키면 다른 계정의 후보를
#  한 번 처리하는 것만으로 앞 계정의 백오프가 지워져 즉시 재조회한다.
_RECONCILE_RETRY: dict[str, dict[str, tuple[float, int, float]]] = {}
# scope → job_id → (다음 시도 시각, 연속 실패 수, 마지막으로 후보에서 본 시각)
_RECONCILE_RETRY_BASE_SECONDS = 60.0
_RECONCILE_RETRY_MAX_SECONDS = 900.0
# ★'이번 목록에 없음' 으로 지우지 않는다: 서버 응답은 최대 200건이라 잘려 있을 수 있다.
#  오래 안 보인 기록만 버리고, 그래도 안 줄면 개수 상한으로 자른다.
_RECONCILE_RETRY_TTL_SECONDS = 3600.0
_RECONCILE_RETRY_MAX_ENTRIES = 512

# 지난 패스가 마지막으로 본 후보의 **요청 id(rid)** — 다음 패스는 그 다음 자리부터 본다.
# ★job_id 로 기억하면 안 된다(코덱스 재현): 후보는 **요청 단위**라 같은 job_id 가 둘일 수 있고,
#  회전이 첫 번째 위치만 찾아 두 요청 사이를 오가며 뒤쪽 후보를 영영 안 본다.
# ★왜(코덱스 재현): 서버는 매번 같은 순서(오래된 순 200건)로 준다. 앞에서만 보면
#  예산이 모자랄 때 뒤쪽 후보는 **영영 0회**다(후보 30건·4패스에서 뒤 10건이 0회였다).
_RECONCILE_CURSOR: dict[str, str] = {}

# 복구 조사(`recovery_probe_pass`)가 지난 패스에서 마지막으로 **시도한** 요청 id.
# ★왜(2026-09-13, 코덱스 지적): 서버 조회는 `ORDER BY r.updated_at, r.id LIMIT 16` 인데
#  조사 결과 기록(`record_recovery_probe_result`)은 `updated_at` 을 **안 바꾼다** -> 매 패스
#  같은 앞부분이 온다. 예산 때문에 앞 몇 건만 처리하면 뒤쪽은 영영 조사되지 않는다.
# ★성공이 아니라 **시도** 기준으로 옮긴다 — 실패한 요청이 앞을 계속 막으면 안 된다.
# ★순서를 바꾸려고 서버의 `updated_at` 을 건드리면 안 된다: 그 값은 `recovery_required_at`
#  으로 돌아가 지문 매칭의 **시간 범위 판단**에도 쓰인다(코덱스).
_RECOVERY_CURSOR: dict[str, str] = {}

# 한 패스의 예산에서 직접 확인이 쓸 수 있는 최대 비율. 나머지는 재조정 몫으로 남긴다.
# ★왜(코덱스 재현): 직접 확인을 먼저 돌리면 활성 잡이 많을 때 재조정이 **0회**가 된다
#  (활성 64건이 계속 queued 인 10패스에서 직접 190회·재조정 0회).
_DIRECT_CHECK_BUDGET_SHARE = 0.7


def _reconcile_scope(server: str, account_email: str | None) -> str:
    return f"{server}|{account_email or ''}"


def _rotate_after(cands: list, cursor_rid: str | None, key: str = "rid") -> list:
    """지난 패스가 멈춘 **다음 자리**부터 보도록 목록을 회전한다(없으면 그대로).

    ★`key` 는 목록마다 id 필드 이름이 달라서 받는다 — 재조정 후보는 `rid`, 복구 조사 요청은
     `id` 다. 기본값을 `rid` 로 둬 기존 호출부는 바뀌지 않는다.
    """
    if not cursor_rid:
        return cands
    for index, candidate in enumerate(cands):
        if isinstance(candidate, dict) and str(candidate.get(key)) == cursor_rid:
            return cands[index + 1 :] + cands[: index + 1]
    return cands


def _prune_reconcile_retries(scope: str, present_job_ids: set[str], now: float) -> dict:
    """이번 목록에서 본 기록의 관측 시각을 갱신하고 오래된 것을 버린다.

    ★'이번 목록에 없음' 으로 지우지 않는다 — 서버 응답은 최대 200건이라 잘려 있을 수 있다.
    ★후보가 **비어 있어도** 만료 정리는 돈다. 안 그러면 후보가 없는 동안 기록이 영원히 남는다.
    """
    retries = _RECONCILE_RETRY.setdefault(scope, {})
    for key in present_job_ids:
        if key in retries:
            retry_at, failures, _ = retries[key]
            retries[key] = (retry_at, failures, now)
    for stale in [k for k, v in retries.items() if now - v[2] > _RECONCILE_RETRY_TTL_SECONDS]:
        retries.pop(stale, None)
    return retries


def _cap_reconcile_retries(retries: dict) -> None:
    """상한을 넘으면 오래 안 본 것부터 버린다. ★**추가가 끝난 뒤에** 부른다 —
    추가 전에만 자르면 실패가 쌓인 패스가 상한을 넘긴 채로 끝난다(코덱스 재현: 512 → 532)."""
    excess = len(retries) - _RECONCILE_RETRY_MAX_ENTRIES
    if excess > 0:
        for stale in sorted(retries, key=lambda k: retries[k][2])[:excess]:
            retries.pop(stale, None)

# 추적 패스 한 번이 쓰는 시간 — 직접 확인과 재조정이 **같은 예산을 나눠 쓴다**.
# 각자 예산을 새로 가지면 패스 전체는 제한되지 않는다(코덱스 지적).
_TRACK_PASS_BUDGET_SECONDS = _DIRECT_CHECK_BUDGET_SECONDS
_ACTIVE_TRACKING_TIMEOUT_SECONDS = 60 * 60
_SUCCESS_RAW = {"completed", "succeeded", "success", "done"}
_FAILURE_RAW = {
    "failed", "error", "canceled", "cancelled", "nsfw", "nsfw_detected", "rejected"
}
_ACTION_REQUIRED_RAW = {"needs_action", "needs_confirmation", "ip_detected", "user_action_required"}
_ACTIVE_BY_SCOPE: dict[tuple[str, str], dict[str, dict]] = {}
_ACTIVE_BY_SCOPE_LOCK = Lock()


def _provider_status_kind(job: dict) -> str:
    raw = _job_status(job)
    if raw in _PROCESSING_RAW or not raw:
        return "processing"
    if raw in _SUCCESS_RAW:
        return "success"
    if raw in _FAILURE_RAW:
        return "failure"
    if raw in _ACTION_REQUIRED_RAW:
        return "action_required"
    return "unknown"


def _runtime_active(server: str, account_email: str | None) -> dict[str, dict]:
    scope = _state_scope(server, account_email)
    with _ACTIVE_BY_SCOPE_LOCK:
        if scope not in _ACTIVE_BY_SCOPE:
            _ACTIVE_BY_SCOPE[scope] = _tracked_load(server, account_email)
        return _ACTIVE_BY_SCOPE[scope]


def _claim_capacity(submitting_count: int, active_count: int) -> int:
    """로컬 제출 워커와 원격 진행 상한을 모두 넘지 않는 다음 claim 수."""
    local_free = _SUBMIT_WORKERS - submitting_count
    remote_free = _MAX_IN_FLIGHT_JOBS - submitting_count - active_count
    return max(0, min(local_free, remote_free))


_MANAGED_ASSET_PROJECTS = ("imports", "captures", "imp/cap")


def _is_mutable_project_ref(val: str) -> bool:
    """프로젝트 폴더 원본(asset:<project>|<path>, 내장 폴더 제외) — 같은 이름으로 덮어쓸 수 있다."""
    if not val.startswith("asset:"):
        return False
    project, separator, _ = val[len("asset:"):].partition("|")
    return bool(separator and project) and project not in _MANAGED_ASSET_PROJECTS


def _resolve_refs_for(server: str, token: str, reqs: list, ref_cache: dict | None = None,
                      *, batch_cache=None, ref_locks=None) -> tuple:
    """같은 묶음은 실패까지 공유한다. 묶음 사이에는 변경되지 않는 파일의 성공만 공유한다."""
    ref_cache = ref_cache if ref_cache is not None else {}
    batch_cache = batch_cache if batch_cache is not None else {}
    ref_locks = ref_locks if ref_locks is not None else {}
    resolved_refs = {}
    ref_temps: list = []
    for val in {
        ref.get("file_path")
        for r in reqs
        if not _uses_remote_draft_options(r)
        for ref in (r.get("references") or [])
        if ref.get("file_path")
    }:
        mutable = _is_mutable_project_ref(val)
        # 파일 하나를 기다리는 동안 다른 파일이나 제출은 막지 않는다.
        with ref_locks.setdefault(val, Lock()):
            if val not in batch_cache:
                resolved = None if mutable else ref_cache.get(val)
                if not resolved:
                    try:
                        resolved, tmp = _resolve_ref(server, token, val)
                    except Exception:  # 제출 전 다운로드 실패 — 기존 미해석 처리로 보낸다.
                        resolved, tmp = None, None
                    if tmp:
                        ref_temps.append(tmp)
                    if resolved and not mutable:
                        ref_cache[val] = resolved
                batch_cache[val] = resolved
            resolved_refs[val] = batch_cache[val]
    return resolved_refs, ref_temps


def _finalize_tracked_job(
    server: str,
    token: str,
    cli: str,
    tracked: dict,
    job: dict,
    *,
    detailed: bool,
) -> bool:
    """종료된 작업을 검증하고 서버에 확정한다. 재확인이 필요하면 False."""
    rid = tracked["rid"]
    job_id = tracked["job_id"]
    expected_image_inputs = tracked.get("expected_image_inputs", 0)

    # 목록 응답은 축약될 수 있다. 입력 이미지 검증이 필요한 작업만 상세 정보를 한 번 더 받는다.
    if expected_image_inputs > 0 and not detailed:
        full, _ = _run_cli_json(cli, "generate", "get", job_id, timeout=120)
        if not (isinstance(full, dict) and full.get("id")):
            return False
        job = full
        detailed = True
    if not (isinstance(job, dict) and job.get("id")):
        return False
    if str(job.get("id")) != job_id:
        return False
    kind = _provider_status_kind(job)
    if kind not in ("success", "failure"):
        return False

    observed_image_inputs = _job_image_input_count(job)
    workflow_result = (job.get("job_type") or job.get("job_set_type") or job.get("model")) in {"draw_to_video", *VIDEO_VOICE_MODELS}
    if not workflow_result and expected_image_inputs > 0 and observed_image_inputs is not None and observed_image_inputs <= 0:
        # 상세 응답까지 확인했는데도 입력 이미지가 없으면 잘못 생성된 결과를 카드로 만들지 않는다.
        if not detailed:
            return False
        _suppress_job(job_id)
        reason = "레퍼런스가 적용되지 않았습니다(생성물에 입력 이미지 미부착) — 다시 시도하세요"
        ok = False
        for attempt in range(3):
            status, body = _report_reconcile(server, token, rid, job, force_fail_reason=reason)
            if status == 200 and isinstance(body, dict) and body.get("outcome") in {
                "applied", "already_final_same_job"
            }:
                ok = True
                break
            if 400 <= status < 500:
                break  # 명시적 거부 — 즉시 중단(다음 재조정 사이클이 재평가)
            if attempt < 2:
                _retry_pause(attempt)
        print(
            f"  ✗ 레퍼런스 미부착 — 실패 확정(되살림 금지): {job_id[:8]}"
            if ok else f"  ⚠ 레퍼런스 미부착 실패 보고 안착 실패(다음 사이클 재시도): {job_id[:8]}"
        )
        return ok

    # 성공은 실제 결과 URL과 서버 저장 ACK가 모두 있어야 완료다. 공급자 CDN 지연이면 확인중 유지한다.
    result_url = job.get("result_url")
    if not result_url:
        outputs = job.get("outputs") or job.get("results")
        if isinstance(outputs, list):
            for output in outputs:
                if isinstance(output, dict):
                    candidate = output.get("url") or output.get("rawUrl") or output.get("result_url")
                    if isinstance(candidate, str) and candidate.startswith(("https://", "http://")):
                        result_url = candidate
                        break
    usable_result = bool(
        isinstance(result_url, str) and result_url.startswith(("https://", "http://"))
    )
    report_job = job
    if kind == "success" and not usable_result:
        print(f"  ⏳ 완료 상태지만 결과 URL 대기: {job_id[:8]}")
        # 공급자가 completed를 먼저 주고 CDN URL을 나중에 붙이는 경우가 있다. 서버가 빈 완료를
        # 확정하지 못하도록 결과 URL 필드를 명시적으로 비운 사본만 보고한다.
        report_job = dict(job)
        report_job["result_url"] = None
        report_job["min_result_url"] = None
        report_job["thumbnail_url"] = None
    status, body = _report_reconcile(server, token, rid, report_job)
    outcome = body.get("outcome") if isinstance(body, dict) else None
    asset_saved = bool(body.get("asset_saved")) if isinstance(body, dict) else False
    finalized = bool(
        status == 200
        and (
            (outcome in {"applied", "already_final_same_job"} and (kind == "failure" or asset_saved))
            or (
                outcome in {"target_retired", "stale_tracker_released"}
                and body.get("released_job_id") == job_id
            )
        )
    )
    if finalized:
        print(f"  ✓ 확정 보고({outcome}): {job_id[:8]}")
    else:
        print(f"  ⏳ 확정 보류(status={status}, outcome={outcome or '응답 없음'}): {job_id[:8]}")
    return finalized


def _poll_active_jobs(
    server: str,
    token: str,
    cli: str,
    active: dict,
    account_email: str | None = None,
    budget_end: float | None = None,
) -> int:
    """기한이 된 추적 작업을 generate get으로 직접 권위 확인한다.

    한 번에 제한된 수만 확인하되 next_direct_check 순서로 골라 64개에서도 기아가 없게 한다.
    """
    if not active:
        return 0
    now = time.monotonic()
    finished: list[str] = []
    due: list[tuple[str, dict]] = []

    for job_id, tracked in sorted(
        list(active.items()), key=lambda item: item[1].get("next_direct_check", 0.0)
    ):
        if now >= tracked["deadline"]:
            # 오래 걸렸다는 이유로 추적을 버리거나 재생성하지 않는다. 확인 간격만 늘려 계속 보존한다.
            tracked["deadline"] = now + _ACTIVE_TRACKING_TIMEOUT_SECONDS
            tracked["next_direct_check"] = min(tracked.get("next_direct_check", now), now)
            print(f"  ⏳ 장시간 처리중 — 유료 작업 보존·계속 확인: {job_id[:8]}")

        # 목록 응답은 실제 상태보다 늦을 수 있어 완료 판정에는 쓰지 않는다. 예약 시각 순서로 직접
        # 조회해 앞의 작업이 매번 재선점하는 현상 없이 64개 모두 공평하게 확인한다.
        if now < tracked.get("next_direct_check", 0.0):
            continue
        due.append((job_id, tracked))

    # 몇 건을 보느냐가 아니라 **얼마 동안 보느냐**로 자른다. 기한이 이른 순서는 그대로라
    # 가장 오래 밀린 잡부터 확인하고, 못 본 잡은 다음 패스가 같은 순서로 이어서 본다.
    if budget_end is None:
        budget_end = time.monotonic() + _DIRECT_CHECK_BUDGET_SECONDS
    for job_id, tracked in due:
        if budget_end - time.monotonic() < _DIRECT_CHECK_MIN_SLICE_SECONDS:
            # ★남은 잡의 상태를 **건드리지 않는다.** check_failures 를 올리거나 next_direct_check 를
            #  미루면 '확인을 못 한 것' 이 '확인했는데 실패한 것' 으로 둔갑해, 다음 패스가 같은 잡을
            #  더 늦게 보게 된다(기아). 그대로 두면 다음 패스에서 여전히 맨 앞이다.
            break
        if tracked.get("anchor_pending"):
            _anchor_tracked_safe(server, token, account_email, tracked, attempts=1)
        if not _budget_allows(budget_end):
            break
        persist_failed = False
        if account_email is not None and tracked.get("persist_pending"):
            persist_failed = not _tracked_save_safe(server, account_email, tracked)
        if not _budget_allows(budget_end):
            break
        # 실패한 저장을 같은 due 항목의 아래 체크포인트에서 다시 시도하지 않는다.
        # ★시작을 허용했으면 **정상 timeout** 을 준다. 남은 예산으로 자르면 그 조회는
        #  끝낼 수 없는 시간만 받고 실패하고, check_failures 만 쌓인다(코덱스 재현:
        #  남은 1.0~1.2초 구간에서 1.2초짜리 응답이 매번 timeout). 예산은 **새 조회를
        #  시작할지**만 가르고, 시작한 한 건은 예산을 넘길 수 있다.
        full, cli_error = _run_cli_json(
            cli,
            "generate",
            "get",
            job_id,
            timeout=_DIRECT_CHECK_TIMEOUT_SECONDS,
        )
        if not (isinstance(full, dict) and full.get("id")):
            tracked["check_failures"] = int(tracked.get("check_failures", 0)) + 1
            delay = min(120.0, _DIRECT_CHECK_RETRY_SECONDS * (2 ** min(2, tracked["check_failures"] - 1)))
            tracked["next_direct_check"] = time.monotonic() + delay
            if account_email is not None and not persist_failed:
                _tracked_save_safe(server, account_email, tracked)
            if cli_error:
                print(f"  ⚠ 상태 조회 실패({job_id[:8]}) — {int(delay)}초 뒤 재시도")
                detail = " ".join(cli_error.split())[:300]
                print(f"    {detail}")
            continue
        if str(full.get("id")) != job_id:
            tracked["next_direct_check"] = time.monotonic() + 60.0
            if account_email is not None and not persist_failed:
                _tracked_save_safe(server, account_email, tracked)
            print(f"  ⚠ 작업 ID 불일치 — 적용하지 않음: {job_id[:8]}")
            continue
        tracked["provider_status"] = _job_status(full)
        tracked["check_failures"] = 0
        kind = _provider_status_kind(full)
        if kind in {"processing", "unknown", "action_required"}:
            # 서버에도 원시 상태·마지막 확인 시각을 기록해 UI에서 확인 가능하게 한다.
            _report_reconcile(server, token, tracked["rid"], full)
            tracked["next_direct_check"] = time.monotonic() + _DIRECT_CHECK_INTERVAL_SECONDS
            if account_email is not None and not persist_failed:
                _tracked_save_safe(server, account_email, tracked)
            continue
        if _finalize_tracked_job(server, token, cli, tracked, full, detailed=True):
            finished.append(job_id)
        else:
            tracked["next_direct_check"] = time.monotonic() + (
                15.0 if kind == "success" else _DIRECT_CHECK_RETRY_SECONDS
            )
            if account_email is not None and not persist_failed:
                _tracked_save_safe(server, account_email, tracked)

    for job_id in finished:
        active.pop(job_id, None)
        if account_email is not None:
            try:
                _tracked_remove(server, account_email, job_id)
            except (sqlite3.Error, OSError) as exc:
                # 잔존 행은 재시작 때 재보고해 already_final_same_job으로 안전하게 정리한다.
                print(f"  ⚠ 완료 추적 기록 정리 실패: {job_id[:8]} ({exc})")
    return len(finished)


_hf_retry_at = 0.0
_hf_hold_reason: str | None = None
_HF_HOLD_MESSAGES = {
    "mismatch": "힉스필드 계정이 허브 로그인과 달라 생성 요청을 보류합니다. 계정을 맞추면 이어집니다.",
    "unknown": "힉스필드 계정을 확인하지 못해 생성 요청을 보류합니다. 확인되면 이어집니다.",
    "legacy": "허브가 계정을 확인하지 못하는 옛 판입니다. 허브를 다시 시작하세요",
}


def execute_pending(server: str, token: str, cli: str) -> int:
    """제출 워커와 원격 진행 작업 추적을 분리해 대기 요청을 처리한다.
    실행은 유료(내 크레딧). 반환: 이번에 claim한 요청 수."""
    global _hf_retry_at, _hf_hold_reason
    submitting: dict = {}
    account_email = None if _ACCT_CYCLE.get("email_failed") else _cycle_account_email(cli)
    account = _SubmissionAccount(account_email)
    agent_id = _agent_instance_id()
    active = _runtime_active(server, account_email)
    ref_cache: dict = {}
    ref_locks: dict = {}
    ref_temps_all: list = []
    upload_cache: dict = _load_upload_cache(account_email)
    upload_lock = Lock()
    workspace_lock = Lock()
    total = 0
    printed = False
    next_claim_at = 0.0
    next_poll_at = 0.0

    def report_unsubmitted(request):
        # 보고 자체가 실패해도 _submit_one 진입 전이므로 과금 여부가 불명확한 상황은 아니다.
        try:
            if account.stop.is_set():
                _release_claim(server, token, request["id"], agent_id)
            else:
                _fail(server, token, request["id"], "레퍼런스를 가져올 수 없습니다")
        except Exception:
            print("  ⚠ 제출 전 요청 상태를 서버에 알리지 못했습니다")

    def prepare_and_submit(request, batch_cache):
        if account.stop.is_set():
            return report_unsubmitted(request)
        try:
            refs, temps = _resolve_refs_for(server, token, [request], ref_cache,
                                            batch_cache=batch_cache, ref_locks=ref_locks)
        except Exception:
            return report_unsubmitted(request)
        ref_temps_all.extend(temps)
        if account.stop.is_set():
            return report_unsubmitted(request)
        return _submit_one(server, token, cli, account_email, request, refs, upload_cache,
                           upload_lock, workspace_lock, agent_id, account)

    try:
        with ThreadPoolExecutor(max_workers=_SUBMIT_WORKERS) as executor:
            while True:
                # 완료된 제출만 회수한다. 생성 대기는 워커가 아니라 active 목록으로 이동한다.
                for future, request in list(submitting.items()):
                    if not future.done():
                        continue
                    submitting.pop(future, None)
                    try:
                        tracked = future.result()
                    except Exception as exc:  # noqa: BLE001
                        rid = request.get("id")
                        # 예상하지 못한 예외만으로 유료 CLI 호출 전/후를 단정할 수 없다.
                        _require_submission_recovery(server, token, rid, f"제출 처리 예외: {exc}")
                        print(f"  ⚠ 제출 처리 예외 — 자동 재실행 없이 복구 확인: {exc}")
                        continue
                    if tracked:
                        active[tracked["job_id"]] = tracked
                        _tracked_save_safe(server, account_email, tracked)

                now = time.monotonic()
                if active and now >= next_poll_at:
                    _poll_active_jobs(server, token, cli, active, account_email)
                    next_poll_at = time.monotonic() + _JOB_POLL_INTERVAL_SECONDS

                claimed: list = []
                claim_limit = 0
                if not account.stop.is_set() and not account.returned.is_set():
                    claim_limit = _claim_capacity(len(submitting), len(active))
                now = time.monotonic()
                if claim_limit > 0 and now >= next_claim_at:
                    _, pending = _claim_pending(server, token, claim_limit, agent_id, account)
                    claimed = pending if isinstance(pending, list) else []
                    if claimed and submitting:
                        # 같은 작업자가 만료된 선점을 갱신했다. 반환·실패 보고도 기존 제출을 끊는다.
                        submitting_ids = {request["id"] for request in submitting.values()}
                        claimed = [request for request in claimed if request["id"] not in submitting_ids]
                    next_claim_at = now if len(claimed) >= claim_limit else time.monotonic() + 3.0

                if claimed:
                    if not printed:
                        print("[실행] 대기 요청 처리")
                        printed = True
                    batch_ref_cache = {}
                    # 스키마(model get) 사전 조회는 하지 않는다 — 워커의 _allowed_params 가 모델별 단일 조회로 처리하고
                    #  (같은 모델 워커는 첫 결과를 나눠 씀, 실패는 TTL 동안 기억) 조회 실패의 60초 타임아웃이 메인 루프의
                    #  진행 조회를 막지 않게 한다(코덱스 리뷰 1·2차).
                    for request in claimed:
                        future = executor.submit(prepare_and_submit, request, batch_ref_cache)
                        submitting[future] = request
                        total += 1
                    continue

                # 원격 생성 대기는 지속 추적 저장소가 맡는다. 제출 함수가 완료까지 막고 있지 않는다.
                if not submitting:
                    break

                # 제출 완료·다음 목록 조회·다음 claim 중 가장 가까운 시점까지만 쉰다.
                now = time.monotonic()
                wake_times = []
                if claim_limit > 0:
                    wake_times.append(next_claim_at)
                if active:
                    wake_times.append(next_poll_at)
                timeout = 3.0 if not wake_times else max(0.05, min(3.0, min(wake_times) - now))
                if submitting:
                    futures_wait(tuple(submitting), timeout=timeout, return_when=FIRST_COMPLETED)
                else:
                    time.sleep(timeout)
    finally:
        # 대기 중 일시 통신 오류·업데이트 차단은 계정 확인 성공이 아니다.
        if account.stop.is_set() or (_hf_retry_at and not account.confirmed):
            _hf_retry_at = time.monotonic() + _DIRECT_CHECK_INTERVAL_SECONDS
            if account.hold_reason and account.hold_reason != _hf_hold_reason:
                _hf_hold_reason = account.hold_reason
                print(f"[대기] {_HF_HOLD_MESSAGES[_hf_hold_reason]}")
        else:
            _hf_retry_at = 0.0
            _hf_hold_reason = None
        _cleanup(ref_temps_all)  # 공유 임시파일은 추적 종료 뒤 한 번에 삭제
    return total


# 같은 CLI 계정에 대해 한 번 '아니오' 하면 매 사이클 재질문하지 않도록 기억(스팸 방지).
_relogin_state = {"declined_email": None}

# CLI(`hf auth logout`)는 로컬 토큰만 지운다 — 브라우저 웹 세션은 그대로라, 이어서 `hf auth login`
# 하면 device 승인 페이지가 '같은 계정'으로 자동 승인돼 계정이 안 바뀌고 409 가 반복된다(이미지1 증상).
# 그래서 계정을 정말 바꾸려면 브라우저에서도 '로그아웃(signout)' 하게 안내·유도하는 동선이 필요하다.
_HF_SITE = "https://higgsfield.ai/"


# ★이 응답을 사이클에 보관해 뒤의 `_cycle_collect_account_status` 가 재사용하고 싶어지지만,
#  **하면 안 된다**(2026-09-12 시도했다 되돌림). push 직전의 `account status` 는 중복이 아니라
#  **신원 재확인**이다 — 서버가 그 email 로 계정을 대조한다(routers/ingest.py 의 409).
#  다른 터미널에서 CLI 계정을 A→B 로 바꾸면 `generate list` 는 B 의 잡을 주는데 보고 이메일만
#  캐시된 A 로 남아, B 의 생성물이 A 에게 귀속되고 서버 검사도 통과한다(코덱스 재현).
#  CLI 1회 약 470ms 는 그 안전장치의 값이다. 줄이려면 신원 확인을 대신할 수단이 먼저 필요하다.
def _cli_account_email(cli: str) -> str | None:
    acct = _cli_json(cli, "account", "status")
    return acct.get("email") if isinstance(acct, dict) else None


# 기동 때 CLI 계정 확인 — MV_agent.bat(--startup-check)과 에이전트 첫 확인이 같은 규칙을 쓴다(81회차 F-C-04).
# 한 번의 실패(일시 통신 오류 포함)를 '워크스페이스 미선택'으로 단정해 그 실행 내내 에이전트를 끄던 것을 고친다.
# 미선택은 해석된 workspace 목록에 선택이 없을 때만, 로그인 필요는 확인된 CLI 오류 형식('auth')일 때만이다.
# 시간 초과·통신·잘못된 JSON·모르는 실패는 '확인 불가' — 최초 포함 3회, 1초·2초 쉬고 다시 묻는다. 읽기만 한다.
_STARTUP_CHECK_TIMEOUT = 20
_STARTUP_EXIT_CODES = {"ok": 0, "unselected": 3, "auth": 4, "unknown": 5}
_STARTUP_FAILURES = {
    "unselected": "[오류] Higgsfield 워크스페이스가 선택되지 않았습니다. `higgsfield workspace set [id]` 후 다시 실행하세요.",
    "auth": "[오류] Higgsfield CLI 로그인이 필요합니다. `hf auth login` 후 다시 실행하세요.",
    "unknown": "[오류] Higgsfield CLI 계정을 3번 물었지만 확인하지 못했습니다(통신·CLI 응답 문제). 연결을 확인한 뒤 다시 실행하세요.",
}


def _startup_account_status(cli: str, attempts: int = 3) -> tuple[str, dict | list | str]:
    """('ok', 계정) · ('unselected', 받은 workspace 목록) · ('auth' | 'unknown', 사유)."""
    detail = ""
    for attempt in range(attempts):
        if attempt:
            time.sleep(attempt)
        acct, err = _run_cli_json(cli, "account", "status", timeout=_STARTUP_CHECK_TIMEOUT)
        if isinstance(acct, dict) and acct.get("email"):
            return "ok", acct
        detail = err or "account status 응답에 email 이 없습니다"
        if _classify_cli_error(err) == "auth":
            return "auth", detail
        workspaces, ws_err = _run_cli_json(cli, "workspace", "list", timeout=_STARTUP_CHECK_TIMEOUT)
        if _classify_cli_error(ws_err) == "auth":
            return "auth", ws_err
        if isinstance(workspaces, list) and not any(isinstance(w, dict) and w.get("is_selected") for w in workspaces):
            return "unselected", workspaces
    return "unknown", detail


def _startup_cli(argv: list[str]) -> str:
    """MV_agent.bat 이 넘긴 CLI — 맨 이름이면 PATH 에서 .cmd 셰임까지 찾는다(그래야 _cli_argv 가 Node 로 직접 부른다)."""
    return (shutil.which(argv[0]) or argv[0]) if argv else _cli()


def _startup_autoselect(cli: str) -> None:
    """기동 때 워크스페이스 자동 선택(MV_agent.bat) — 아무것도 선택돼 있지 않을 때만, 공유 공간이 하나면 그것,
    공간이 하나뿐이면 그것(기존 규칙 그대로). 목록 조회 실패·시간 초과면 조용히 건너뛴다. 선택 쓰기는 한 번만 —
    다시 시도하지 않는다. 둘 다 제한 시간 + 트리 회수라 CLI 가 멈춰도 뒤의 계정 점검으로 넘어간다(81회차 리뷰 P1)."""
    workspaces, _err = _run_cli_json(cli, "workspace", "list", timeout=_STARTUP_CHECK_TIMEOUT)
    if not isinstance(workspaces, list) or not all(isinstance(w, dict) for w in workspaces):
        return
    if any(w.get("is_selected") for w in workspaces):
        return
    shared = [w for w in workspaces if str(w.get("plan_type") or "").lower() not in ("", "free", "private", "personal")]
    pick = shared[0] if len(shared) == 1 else (workspaces[0] if len(workspaces) == 1 else None)
    if not pick or not pick.get("id"):
        return
    with contextlib.suppress(OSError, subprocess.SubprocessError):
        _run_with_tree_kill([*_cli_argv(cli), "workspace", "set", str(pick["id"])], _STARTUP_CHECK_TIMEOUT)


def _startup_token(cli: str) -> int:
    """`auth token` 확인(MV_agent.bat) — 0 로그인됨 · 4 로그인 필요 · 5 확인 불가(배치는 로그인 창을 띄우지 않고 계정
    점검으로 넘어간다). 4 는 명시적 인증 오류(_classify_cli_error 'auth')일 때만 — 토큰 저장소 읽기 오류 같은 다른
    실패로 제한 없는 대화형 로그인에 들어가지 않게. 토큰 값은 버린다 — 화면·로그에 남기지 않는다."""
    try:
        done = _run_with_tree_kill([*_cli_argv(cli), "auth", "token"], _STARTUP_CHECK_TIMEOUT)
    except (OSError, subprocess.SubprocessError):
        return 5
    if done.returncode == 0:
        return 0
    error = "\n".join(part for part in (done.stderr, done.stdout) if part)
    return 4 if _classify_cli_error(error) == "auth" else 5


def _startup_version(cli: str) -> str:
    """`version` 출력의 판(MV_agent.bat :try_cli) — 늘 한 단어를 돌려준다(배치가 빈 값을 판 불일치로 읽지 않게).
    정상 종료한 출력에서 배치 for /f "tokens=2" 처럼 첫 '두 단어 이상' 줄의 둘째 단어가 숫자 판(예: 1.1.26)이면
    그 판 — 이것만 확인된 값이다. 비정상 종료·빈 출력·해석 불가·시간 초과·실행 실패는 모두 '?'(확인 불가)라 배치는
    제한 없는 npm install 로 넘어가지 않는다(81회차 리뷰 P1). '미설치'는 배치가 CLI 를 못 찾은 경우뿐이다."""
    try:
        done = _run_with_tree_kill([*_cli_argv(cli), "version"], _STARTUP_CHECK_TIMEOUT)
    except (OSError, subprocess.SubprocessError):
        return "?"
    if done.returncode != 0:
        return "?"
    for line in (done.stdout or "").splitlines():
        parts = line.split()
        if len(parts) >= 2 and not parts[0].startswith(";"):
            return parts[1] if re.fullmatch(r"\d+(?:\.\d+)+", parts[1]) else "?"  # 단어 전체가 숫자 판일 때만
    return "?"


def _startup_check_main(argv: list[str]) -> int:
    """MV_agent.bat 용 — 상태는 종료 코드(_STARTUP_EXIT_CODES)로, 보일 글은 stdout 으로."""
    cli = _startup_cli(argv)
    state, found = _startup_account_status(cli)
    if isinstance(found, dict):
        for key, value in found.items():
            if value is not None and not isinstance(value, (dict, list)):
                print(f"  {key}: {value}")
    elif isinstance(found, list):  # 미선택 — 점검이 이미 받은 목록으로 안내한다(배치가 다시 묻다 멈추지 않게)
        for workspace in found:
            if isinstance(workspace, dict):
                print(f"  {workspace.get('id')}  {workspace.get('name') or ''}  ({workspace.get('plan_type') or '-'})")
    else:
        print(f"  {found}")
    return _STARTUP_EXIT_CODES[state]


# ── 사이클 범위 계정 snapshot (R2 이월 3-A) ─────────────────────────────────
# 한 연속 사이클(_initial_cycle 1회, 또는 롱폴 복귀 후 한 반복) 안에서 execute/tracking/
# push/보고가 같은 CLI `account status`/`workspace list` 를 각각 다시 부르지 않게 한다.
# ★긴 TTL 캐시가 아니다: 사이클 시작(_begin_account_cycle)마다 폐기(35초 대기 경계 넘김 금지),
# CLI 재로그인·workspace set 성공 즉시 폐기 — 계정 전환 오작동 방지(코덱스 계약).
_ACCT_CYCLE: dict = {}


def _begin_account_cycle() -> None:
    _ACCT_CYCLE.clear()


def _invalidate_account_cycle() -> None:
    """계정·워크스페이스가 실제로 바뀌었을 수 있는 지점(재로그인·workspace set) 직후 호출."""
    _ACCT_CYCLE.clear()


def _credentials_stamp() -> tuple[str, int, int] | None:
    # docs/AI_CONTEXT.md §계정: HOME 기준. 내용이나 토큰은 열지 않는다.
    path = os.environ.get("HIGGSFIELD_CREDENTIALS_PATH") or os.path.join(
        os.environ.get("HOME") or os.path.expanduser("~"), ".config", "higgsfield", "credentials.json"
    )
    try:
        stat = os.stat(path)
    except OSError:
        return None
    return path, stat.st_size, stat.st_mtime_ns


def _valid_account_email(value) -> str | None:
    email = value.strip() if isinstance(value, str) else ""
    return email if re.fullmatch(r"[^@\s]+@[^@\s]+", email) and email.isascii() and email.isprintable() else None


def _read_account_email(cli: str) -> str | None:
    try:
        return _valid_account_email(_cli_account_email(cli))
    except (OSError, subprocess.SubprocessError):
        return None


def _cycle_account_email(cli: str) -> str | None:
    # 추적·복구는 실패 뒤에도 재조회한다. 다시 확인되기 전까지 제출에는 미확인으로 보낸다.
    cached = _ACCT_CYCLE.get("email")
    if cached:
        return cached
    stamp = _credentials_stamp()
    email = _read_account_email(cli)
    _ACCT_CYCLE["credentials"] = stamp
    if email:
        _ACCT_CYCLE.pop("email_failed", None)
        _ACCT_CYCLE["email"] = email
    else:
        _ACCT_CYCLE["email_failed"] = True
    return email


def _cycle_collect_account_status(cli: str):
    # 성공한 수집만 캐시(실패는 다음 호출이 재시도). 성공 email 은 덮어써 이전의 미확인
    # 상태를 복구한다.
    if "acct" not in _ACCT_CYCLE:
        stamp = _credentials_stamp()
        acct, workspace = _collect_account_status(cli)
        if not isinstance(acct, dict):
            return acct, workspace
        _ACCT_CYCLE["acct"] = acct
        _ACCT_CYCLE["workspace"] = workspace
        if email := _valid_account_email(acct.get("email")):
            _ACCT_CYCLE.pop("email_failed", None)
            _ACCT_CYCLE["email"] = email
            _ACCT_CYCLE["credentials"] = stamp
    return _ACCT_CYCLE["acct"], _ACCT_CYCLE["workspace"]


def offer_cli_relogin(cli: str, detail: str) -> bool:
    """계정 불일치(409)일 때, 이 PC 의 CLI 를 허브와 '같은 계정'으로 다시 로그인하도록 즉석 제안한다.
    별도 배치 파일 없이 MV_agent(에이전트) 창에서 바로 CLI 계정을 바꾼다.
    재로그인을 실제로 했으면 True. 비대화형(자동화·리다이렉트)에선 프롬프트 없이 False(안내만)."""
    if not (sys.stdin and sys.stdin.isatty()):
        return False
    cur = _cli_account_email(cli)
    if cur and cur == _relogin_state["declined_email"]:
        return False  # 같은 계정에 이미 '아니오' → 재질문 안 함
    print()
    print("  ------------------------------------------------------------------")
    print("  [계정 바꾸기] 이 PC 의 CLI 계정과 허브 로그인이 다릅니다.")
    if cur:
        print(f"               현재 CLI 계정: {cur}")
    print("  CLI 를 허브와 '같은 이메일'로 다시 로그인하면 push 가 자동 재개됩니다.")
    try:
        ans = input("  지금 CLI 계정을 바꿀까요? 브라우저 로그인 창이 열립니다 (y/N): ").strip().lower()
    except (EOFError, KeyboardInterrupt):
        print()
        return False
    if ans != "y":
        _relogin_state["declined_email"] = cur
        print("  유지합니다. 나중에 이 창에서 다시 묻거나, 직접 `hf auth login` 으로 바꿀 수 있습니다.")
        print("  ------------------------------------------------------------------")
        return False
    # signout 동선 — CLI 로그아웃만으론 웹 세션이 남아 같은 계정으로 재로그인된다(409 루프).
    # 브라우저 로그아웃까지 거쳐 '다른 계정'으로 갈 수 있게 한 뒤 로그인. 같은 계정으로 돌아오면
    # 이벤트를 기다릴 필요 없이 그 자리에서 '웹 로그아웃 후 재시도'를 반복(무한루프 방지 상한 5회).
    new = cur
    for _ in range(5):
        new = _signout_and_relogin(cli)
        if not new or not cur or new != cur:
            break  # 확인 실패거나 계정이 실제로 바뀜 → 종료
        print("  [경고] 계정이 그대로입니다 — 브라우저 웹 세션이 남아 같은 계정으로 로그인됐습니다.")
        print(f"         {_HF_SITE} 에서 '로그아웃' 했는지 확인하세요.")
        try:
            again = input("  브라우저 로그아웃 후 다시 시도할까요? (y/N): ").strip().lower()
        except (EOFError, KeyboardInterrupt):
            print()
            again = "n"
        if again != "y":
            break
    switched = bool(new) and new != cur
    # 바뀌었으면 거절 기억 리셋(다음 사이클 정상). 같은 계정이면 매 사이클 자동 재질문은 막되
    # (스팸 방지), 사용자가 직접 y 로 다시 부를 수 있게 둔다.
    _relogin_state["declined_email"] = None if switched else cur
    print(f"  CLI 계정: {new or '(확인 실패)'}")
    print("  ------------------------------------------------------------------")
    return switched  # 정말 바뀌었을 때만 즉시 재시도(같은 계정이면 또 409 → 무한루프 방지)


def _signout_and_relogin(cli: str) -> str | None:
    """CLI + 브라우저(웹) 양쪽 로그아웃을 거친 뒤 다시 로그인 — '다른 계정'으로 전환 가능하게.
    반환: 재로그인 후의 CLI 계정 이메일(확인 실패면 None)."""
    # ★무효화를 **시도 시작 시점**에 한다(2026-09-12). 종전엔 로그인까지 마친 뒤에야
    #  무효화해서, `auth login` 실행이 예외로 끝나면(아래 return None) **로그아웃은 이미
    #  된 상태인데** 이전 계정의 email snapshot 이 사이클에 그대로 남았다.
    _invalidate_account_cycle()
    print("  현재 CLI 계정 로그아웃...")
    try:
        subprocess.run([*_cli_argv(cli), "auth", "logout"], timeout=60)
    except Exception as e:  # noqa: BLE001 — 로그아웃 실패해도 로그인 시도는 진행
        print(f"  (로그아웃 경고: {e})")
    # 웹 세션 로그아웃 안내 — 이게 없으면 device 승인이 같은 계정으로 자동 통과돼 전환이 안 된다.
    print("  [signout] 다른 계정으로 바꾸려면 브라우저에서도 '로그아웃'이 필요합니다.")
    print(f"            브라우저로 {_HF_SITE} 를 엽니다 — 우측 상단 계정 메뉴에서 '로그아웃' 하세요.")
    try:
        webbrowser.open(_HF_SITE)
    except Exception:  # noqa: BLE001 — 브라우저 자동 오픈 실패해도 수동 안내로 진행
        pass
    try:
        input("            웹에서 로그아웃했으면 Enter — 허브와 '같은 계정'으로 로그인 창을 엽니다: ")
    except (EOFError, KeyboardInterrupt):
        print()
    print("  브라우저에서 허브와 '같은 이메일'로 로그인하세요...")
    try:
        subprocess.run([*_cli_argv(cli), "auth", "login"], timeout=300)
    except Exception as e:  # noqa: BLE001
        print(f"  [오류] CLI 로그인 실행 실패: {e}")
        return None
    _invalidate_account_cycle()  # 로그인 성공 뒤에도 한 번 더(로그인 중 채워졌을 값 폐기)
    return _cli_account_email(cli)


def _job_ids_to_sync(server: str, token: str, local_ids: list[str]) -> "set[str] | None":
    """서버에 없거나 서버에서 아직 진행중인 로컬 job id만 고른다.

    신버전 서버의 ``refresh`` 를 합치고, 구버전 서버(POST 라우트 없음 404/405)만 GET 전량
    계약으로 폴백한다. 반환 ``None`` = 판별 실패(네트워크·5xx·malformed) — 빈 차집합과
    구분되는 명시적 '이번 사이클 보류' 신호다. ★종전엔 어떤 실패든 GET 폴백으로 확대되고,
    GET 까지 실패하면 known=빈 것으로 오인해 전량을 다시 보냈다(서버 멱등이라 무해하지만
    장애 때 전량 재전송 낭비 + 서버 전체 목록 응답 강요)."""
    if not local_ids:
        return set()  # 보낼 후보 자체가 없음 — 서버 전량 목록을 받을 이유가 없다
    status, diff = _http(
        "POST", f"{server}/api/ingest/known-jobs", token=token, body={"job_ids": local_ids}
    )
    if status == 200 and isinstance(diff, dict) and isinstance(diff.get("unknown"), list):
        selected = {str(job_id) for job_id in diff["unknown"] if job_id}
        refresh = diff.get("refresh")
        if isinstance(refresh, list):
            selected.update(str(job_id) for job_id in refresh if job_id)
        return selected
    if status not in (404, 405):
        return None  # 일시 장애·malformed 200 — 판별 보류(다음 사이클 재시도)
    status, known = _http("GET", f"{server}/api/ingest/known-jobs", token=token)
    if status != 200 or not isinstance(known, dict) or not isinstance(known.get("job_ids"), list):
        return None  # 구서버 GET 도 실패 — 전량 재전송 대신 보류
    known_ids = {str(job_id) for job_id in known["job_ids"]}
    return {job_id for job_id in local_ids if job_id not in known_ids}


def _unique_model_by_display_name(models: list) -> dict[str, str]:
    """표시명 → 모델 키. **그 이름이 가리키는 모델이 하나뿐일 때만** 넣는다.

    ★왜(2026-09-12 실측): 거래에는 표시명만 있고 모델 키가 없다. 그런데 표시명은 **유일하지 않다** —
     CLI 91종에서 `Nano Banana Pro` 하나가 `nano_banana_pro`·`_ai_stylist`·`_relight`·
     `_skin_enhancer`·`_shots` **다섯**을 가리키고, `Topaz` 는 셋, `Genjutsu` 는 둘이다.
     종전 dict 컴프리헨션은 **마지막 것이 조용히 이겨** 거의 모든 `Nano Banana Pro` 거래에
     `nano_banana_2_shots` 를 붙였다. 서버 매칭은 모델을 **하드 필터**로 쓰므로
     (`transaction_model != generation_model` 이면 간선을 버린다) 그 거래는 **매칭률 0%** 가 됐다.
     로컬 6,266건 중 655건(10.5%)이 그랬다. **잘못 붙은 태그는 없는 것보다 나쁘다** —
     미태깅은 시간+소유자 폴백을 타지만 오태깅은 정상 짝을 막는다.

    ★판정은 '같은 이름의 **행 수**' 가 아니라 '서로 다른 **유효 키**의 수' 로 한다(코덱스 조건).
     같은 이름·같은 키가 중복된 것은 모호하지 않다. 목록 순서가 뒤집혀도 결과는 같다.
    ★키가 없는 항목이나 목록 조회 실패를 '유일함' 으로 보지 않는다 — 그런 이름은 아예 안 넣는다.
    ★오늘 유일하다는 것이 **과거에도 유일했다는 증거는 아니다.** 이 표는 지금 태깅할 거래에만 쓴다.
    """
    keys_by_name: dict[str, set[str]] = {}
    incomplete: set[str] = set()
    for model in models:
        if not isinstance(model, dict):
            continue
        name = model.get("display_name")
        if not name:
            continue
        name = str(name)
        key = model.get("job_set_type") or model.get("job_type")
        if not key:
            # ★키 없는 행을 그냥 건너뛰면 그 이름이 '유일' 해 보인다(코덱스 재현).
            #  목록이 불완전하다는 증거이므로 그 이름은 통째로 뺀다.
            incomplete.add(name)
            continue
        keys_by_name.setdefault(name, set()).add(str(key))
    return {
        name: next(iter(keys))
        for name, keys in keys_by_name.items()
        if len(keys) == 1 and name not in incomplete
    }


def push_once(server: str, token: str, cli: str, size: int, _allow_relogin: bool = True, reinspect: bool = False) -> None:
    # 1) 로컬 생성물(내 CLI·내 계정) + 크레딧·워크스페이스 상태
    jobs = _cli_json(cli, "generate", "list", "--size", str(size)) or []
    if not isinstance(jobs, list):
        jobs = []

    # 2) 서버에 없는 잡 판별 — 내 로컬 목록(≤size)을 보내 차집합만 받는다(POST).
    # GET(서버 보유 전량 응답)은 라이브러리가 수천 건으로 커지면 매 사이클 왕복이 무거워진다.
    # 구버전 서버(POST 미지원 404/405)면 기존 GET 전량 방식으로 폴백.
    # ★reinspect(재점검): 차집합을 건너뛰고 최신 전량을 다시 보낸다 → 서버 upsert 가 힉스필드 상태와
    #   로컬을 재대조해 어긋난 것(로컬만 실패 등)을 정정. (fresh_ids=None → 아래서 전량 채택)
    local_ids = [j["id"] for j in jobs if isinstance(j, dict) and j.get("id")]
    fresh_ids: set[str] | None = None  # None=전량 채택(reinspect 전용)
    if not reinspect:
        fresh_ids = _job_ids_to_sync(server, token, local_ids)
        if fresh_ids is None:
            # 판별 실패(빈 차집합과 다름) — 전량 재전송 대신 이번 사이클을 건너뛴다.
            print("[보류] 서버 known-jobs 판별 실패 — 이번 push 사이클을 건너뜁니다(다음 사이클 재시도).")
            return
    # account status(크레딧·플랜) + workspace list(내 워크스페이스)를 함께 보고 → 서버가 계정 메뉴에
    # '내 것'으로 표시(브라우저는 내 CLI에 직접 접근 못 하므로 이 보고값이 유일한 내 데이터).
    with _balance_collection(server):
        acct, workspace = _cycle_collect_account_status(cli)
    _drain_balance_observations(server, token, (acct or {}).get('email'))

    # PM: 실제 차감액(account transactions) — 사이클당 1회만(잡마다 호출하지 않음). 서버가
    # (소유자+시각) 매칭으로 생성물 실제 크레딧을 채운다. best-effort(실패해도 push 진행).
    # ★공간마다 걷는다(2026-09-11). 종전엔 CLI **전역 선택 공간** 하나만 읽어, 다른 공간의
    #  지출이 장부에 들어오지 않았다. 목록은 위 account status 사이클이 이미 받아 둔 것이다.
    txn_email = (acct or {}).get("email")
    txn_marks = _load_txn_marks(server, txn_email)
    txns, txn_newest = _collect_workspace_transactions(
        cli, (acct or {}).get("workspaces"), txn_marks, reinspect=reinspect
    )
    # 거래 표시명(display_name)을 모델 키(job_set_type)로 변환해 태깅 → 서버가 모델 가드로 정확 매칭.
    # best-effort: model list 실패/미태깅 거래는 서버가 시간+소유자 매칭으로 폴백(하위호환).
    # CLI 1.x model list 는 모델키를 job_set_type → job_type 로 개명. 둘 다 수용(구/신 호환).
    models = _cached_models(cli)
    if isinstance(models, list):
        dn2key = _unique_model_by_display_name(models)
        for t in txns:
            if isinstance(t, dict) and t.get("display_name") in dn2key:
                t["model"] = dn2key[t["display_name"]]

    # 3) 새 것만 추림(서버에 없거나 격리 라이브러리 행이 아직 없는 job_id).
    # suppression은 이제 결과 은폐가 아니라 원래 카드 자동 부착 금지 표식이다. 서버가 실패
    # placeholder와 별도 synced 행으로 저장하므로, suppressed 잡도 정상 적재 대상으로 보낸다.
    suppressed = _load_suppressed()
    fresh = [
        j
        for j in jobs
        if isinstance(j, dict) and j.get("id") and (reinspect or j["id"] in fresh_ids)
    ]
    n_suppressed = sum(
        1 for j in jobs
        if isinstance(j, dict) and j.get("id") in suppressed and (reinspect or j.get("id") in (fresh_ids or set()))
    )
    # 내 힉스필드 uid = 내 전체 목록의 최다 user_<id>(= 내 본인 것). fresh 만 보면 남의 레퍼런스에
    # 오염될 수 있으므로 반드시 '전체 목록' 기준으로 산출해 명시 전송 → 서버가 올바르게 연결.
    my_uid = _dominant_uid(jobs)
    skip_note = f" · 원카드 부착 금지 {n_suppressed}개(라이브러리 적재)" if n_suppressed else ""
    mode_note = "재점검(전량 재전송)" if reinspect else "새 잡"
    print(f"[로컬] 잡 {len(jobs)}개 중 {mode_note} {len(fresh)}개{skip_note} · 내 uid={my_uid}")
    if not fresh and not acct:
        print("[완료] 올릴 새 결과물이 없습니다.")
        return

    # 4) 서버로 push (메타데이터만 — 미디어는 공개 URL 그대로, 토큰 안 보냄)
    status, body = _http(
        "POST", f"{server}/api/ingest", token=token,
        body={"jobs": fresh, "creator_uid": my_uid, "workspace": workspace, "account_status": acct,
              "account_transactions": txns, "list_fetched": len(jobs)},
    )
    if status != 200 or not isinstance(body, dict):
        # 적재 실패로 watch 루프를 죽이지 않는다(소프트 보류) — 로그인 전(401·인증 필요)이나
        # 계정 불일치(409·CLI≠허브로그인)는 사용자가 올바른 계정으로 로그인하면 다음 사이클에
        # 자동 성공한다. 메시지는 그대로 보여 원인(특히 409 불일치)을 알게 한다.
        detail = body
        if isinstance(body, dict):
            detail = body.get("detail")
        elif isinstance(body, str):
            try:  # _http 는 에러 본문을 JSON 텍스트로 준다 → detail 만 깔끔히 추출
                detail = json.loads(body).get("detail", body)
            except (ValueError, AttributeError):
                detail = body
        if status == 409 and str(detail).startswith("creator_uid_link_"):
            print(f"[보류] 이 PC 의 힉스필드 계정이 이미 다른 MV Hub 계정에 연결돼 있어 동기화를 멈췄습니다 — 관리자에게 문의하세요(재로그인으로는 풀리지 않습니다) (코드: {detail})")
            return
        print(f"[보류] 적재 실패(status={status}): {detail}")
        # 계정 불일치(409) → 별도 배치 없이 이 에이전트 창에서 바로 CLI 재로그인 제안 후 즉시 재시도.
        if status == 409 and _allow_relogin and offer_cli_relogin(cli, str(detail)):
            print("[재시도] CLI 재로그인 완료 — 지금 바로 다시 push 합니다.")
            return push_once(server, token, cli, size, _allow_relogin=False, reinspect=reinspect)
        print("       올바른 계정으로 허브에 로그인하면 자동으로 다시 시도합니다.")
        return
    # 거래가 **장부에 실제로 들어간 뒤에야** 수집 기준을 옮긴다. 200 만 보고 옮기면 서버가
    # 삼킨 적재 실패 구간이 영영 다시 안 읽힌다(코덱스 P1). 옛 서버는 이 필드를 안 주므로
    # (None) 종전대로 200 을 성공으로 본다 — 그 경우 _TXN_OVERLAP_SECONDS 겹침이 안전망이다.
    txn_ack = body.get("transactions_recorded")
    _save_txn_marks(server, txn_email, _marks_to_persist(txn_ack, txn_newest))
    if txn_ack is False:
        print("[안내] 서버가 거래를 아직 장부에 넣지 못했습니다 — 다음 사이클에 다시 보냅니다.")
    print(
        f"[완료] 신규 {body.get('inserted')} · 갱신 {body.get('updated')} · "
        f"변동없음 {body.get('unchanged')} · 건너뜀 {body.get('skipped')} · "
        f"연결 uid={body.get('linked_uid')}"
    )
    if body.get("errors"):
        print(f"[경고] 서버 반영 실패 {body['errors']}건 — 서버 로그 확인 필요(다음 push 에서 재시도됨)")


def reconcile_pass(
    server: str,
    token: str,
    cli: str,
    account_email: str | None = None,
    skip_job_ids: set[str] | None = None,
    budget_end: float | None = None,
    prefetched: tuple | None = None,
) -> None:
    """서버가 준 '확인중/유실된 running'(job_id 보유) 로컬 카드를, 내 CLI 계정으로 generate get 해
    실제 상태로 보정 push 한다 — 우리 앱은 '실패/생성중'인데 힉스필드엔 실제로 완료된 카드를 자동 교정.
    조회(get)만 → 재생성·과금 없음. 실패는 조용히 넘겨 다음 사이클에 재시도(루프 유지).
    prefetched: 쉬는 판정이 이미 받은 후보 응답 — outbox 가 빈 것을 확인한 뒤에만 넘어온다(재전송 다음에 후보 조회 순서가 유지된다)."""
    # 지난번 크래시/순단으로 서버에 못 닿은 job_id 앵커를 먼저 재전송 — 앵커돼야 아래 후보에 잡힌다.
    account_email = account_email or _cycle_account_email(cli)
    replay_outbox(server, token, account_email, budget_end)
    # ★후보 조회 HTTP 는 **예산이 없어도 한 번은 한다.** 이걸 막으면 아래 '한 패스 최소 1건'
    #  보장이 무력해져 재조정이 영영 0회가 된다(직접 확인이 예산을 다 쓰는 상황이 바로 그 경우다).
    #  대신 진입부에서 여러 번 도는 `replay_outbox` 는 위에서 예산으로 자른다 — 그쪽은
    #  못 보낸 항목을 보관해 다음에 재시도하는 것이 원래 계약이라 잘라도 잃는 게 없다.
    st, data = prefetched or _list_reconcile_candidates(server, token)
    if st != 200 or not isinstance(data, dict):
        return
    cands = data.get("candidates")
    if not isinstance(cands, list):
        return
    scope = _reconcile_scope(server, account_email)
    retries = _prune_reconcile_retries(
        scope,
        {str(c["job_id"]) for c in cands if isinstance(c, dict) and c.get("job_id")},
        time.monotonic(),
    )
    if not cands:
        return  # 정리는 위에서 이미 했다 — 후보가 잠깐 비어도 기록이 영원히 남지 않는다
    print(f"[재조정] 미확정 카드 {len(cands)}건 — 실제 상태 확인")
    if budget_end is None:
        budget_end = time.monotonic() + _TRACK_PASS_BUDGET_SECONDS

    checked = 0
    last_rid: str | None = None
    for c in _rotate_after(cands, _RECONCILE_CURSOR.get(scope)):
        if not isinstance(c, dict):
            continue
        rid, job_id = c.get("rid"), c.get("job_id")
        if not rid or not job_id:
            continue
        if skip_job_ids and job_id in skip_job_ids:
            continue
        now = time.monotonic()
        # 앞서 실패한 후보는 백오프가 끝날 때까지 건너뛴다. 서버는 같은 목록을 계속 주므로
        # 이게 없으면 안 되는 조회를 매 사이클 되풀이한다.
        retry_at, failures, _ = retries.get(str(job_id), (0.0, 0, now))
        if now < retry_at:
            continue
        if budget_end - now < _DIRECT_CHECK_MIN_SLICE_SECONDS and checked:
            # 예산이 다 됐다. 남은 후보의 백오프는 **건드리지 않는다** — 확인을 못 한 것이지
            # 실패한 것이 아니다. 다음 패스는 아래 커서 덕분에 **여기 다음부터** 본다.
            # ★`and checked`: 한 패스에 최소 한 건은 본다 — 직접 확인이 예산을 다 써도
            #  재조정이 영영 0회가 되지 않게 하는 바닥이다.
            break
        checked += 1
        last_rid = str(rid)
        # ★시작을 허용했으면 **정상 timeout** 을 준다(위 직접 확인과 같은 계약).
        job = _cli_json(
            cli,
            "generate",
            "get",
            job_id,
            timeout=_DIRECT_CHECK_TIMEOUT_SECONDS,
        )
        # 조회 불가/내 계정 잡 아님(not found)·파싱실패 → 안 건드림(상태 유지, 백오프 뒤 재시도).
        if not (isinstance(job, dict) and job.get("id")):
            failures += 1
            delay = min(
                _RECONCILE_RETRY_MAX_SECONDS,
                _RECONCILE_RETRY_BASE_SECONDS * (2 ** min(4, failures - 1)),
            )
            retries[str(job_id)] = (time.monotonic() + delay, failures, time.monotonic())
            continue
        retries.pop(str(job_id), None)  # 조회 성공 — 백오프 기록을 남기지 않는다
        st2, body = _report_reconcile(server, token, rid, job)
        if st2 == 200 and isinstance(body, dict) and body.get("applied"):
            print(f"  ✓ 보정: {job_id[:8]} → {body.get('status')}")
    # ★조회 성공이 곧 '완료'는 아니다. 앞쪽 후보가 계속 queued 면 다음 패스도 앞에서
    #  시작해 뒤쪽은 영영 안 본다 — 멈춘 자리를 기억해 다음 패스가 이어 본다.
    if last_rid:
        _RECONCILE_CURSOR[scope] = last_rid
    _cap_reconcile_retries(retries)  # 이번 패스에서 늘어난 기록까지 포함해 자른다


# 직전 tracking_pass 가 실제로 처리한 (서버, CLI 계정) 범위 — 대기 시간 계산용 힌트일 뿐 신원 확인을 대신하지 않는다.
_LAST_TRACK_SCOPE: tuple[str, str] | None = None


def _next_wait_seconds() -> int | None:
    """추적 중이면 가장 이른 다음 직접 확인까지만 기다린다(1~25초). 다른 계정 범위의 남은 기한은 넣지 않는다(Codex:
    CLI 를 B 로 바꾸면 A 의 지난 기한이 계속 1초 대기를 만든다). 추적이 없으면 None = 허브 기본 25초."""
    active = _ACTIVE_BY_SCOPE.get(_LAST_TRACK_SCOPE) if _LAST_TRACK_SCOPE else None
    if not active and not _hf_retry_at:
        return None
    due = min((tracked.get("next_direct_check", 0.0) for tracked in (active or {}).values()), default=float("inf"))
    if _hf_retry_at:
        due = min(due, _hf_retry_at)
    return max(1, min(25, int(due - time.monotonic() + 0.999)))


def _state_has_work(server: str) -> bool | None:
    """이 서버의 **모든 계정·unknown 범위**에 추적·outbox 행이 있나. 조회 실패면 None(쉬는 판정을 하지 않는다)."""
    server_key = server.rstrip("/").lower()
    try:
        with _outbox_lock, _state_db() as conn:
            return any(
                conn.execute(f"SELECT 1 FROM {table} WHERE server_key=? LIMIT 1", (server_key,)).fetchone()
                for table in ("tracked_job", "anchor_outbox")
            )
    except (sqlite3.Error, OSError):
        return None


def _empty_reply(reply: tuple, field: str) -> bool:
    """200 이고 그 필드가 실제 빈 list 일 때만 '할 일 없음' — 401·404·5xx·시한 초과·필드 없음은 아니다."""
    status, data = reply
    return status == 200 and isinstance(data, dict) and data.get(field) == []


def tracking_pass(server: str, token: str, cli: str) -> int:
    """메모리/SQLite 추적 작업을 먼저 확인하고, 나머지 서버 복구 후보를 뒤이어 보정한다.

    ★쉬는 바퀴(2026-11-07 속도 점검 2-A): 메모리 추적이 모든 범위에서 비고, 상태 DB 에 이 서버의 추적·outbox 행이 없고,
     복구·재조정 후보 HTTP 가 둘 다 200·빈 list 면 CLI 계정 확인(`account status`) 없이 돌아간다 — 종전엔 할 일이 없어도
     대기 바퀴마다(약 25초) node+hf.exe 를 띄웠다. 하나라도 있거나 판정이 불확실하면 지금처럼 계정 확인부터. 후보 HTTP 결과를
     CLI 신원으로 쓰지 않는다(AUTH-off 허브는 활성 계정 기준이다). 선조회 비용(로컬 HTTP 최대 둘)은 패스 예산 밖에 붙는다."""
    global _LAST_TRACK_SCOPE
    probes = candidates = None
    with _ACTIVE_BY_SCOPE_LOCK:
        tracking_any = any(_ACTIVE_BY_SCOPE.values())
    if not tracking_any and _state_has_work(server) is False:
        probes = _list_recovery_probes(server, token)
        if _empty_reply(probes, "requests"):
            candidates = _list_reconcile_candidates(server, token)
            if _empty_reply(candidates, "candidates"):
                _LAST_TRACK_SCOPE = None
                return 0
    account_email = _cycle_account_email(cli)
    _LAST_TRACK_SCOPE = _state_scope(server, account_email)
    active = _runtime_active(server, account_email)
    # ★한 패스가 쓰는 시간을 **여기서 한 번** 정해 직접 확인과 재조정이 나눠 쓰게 한다.
    #  각자 예산을 새로 가지면 패스 전체는 제한되지 않는다(코덱스 지적).
    #  ★이제 `recovery_probe_pass`·`replay_outbox`·후보 조회 HTTP 도 **같은 예산을 나눠 쓴다**
    #   (2026-09-12). 예산은 **새 호출을 시작할지**만 가르므로, 한 패스는 예산 +
    #   마지막으로 시작한 호출 1건만큼 넘을 수 있다. ACK HTTP 기본 60초는 그 위에 붙는다.
    pass_start = time.monotonic()
    budget_end = pass_start + _TRACK_PASS_BUDGET_SECONDS
    # ★직접 확인에 예산의 일부만 준다. 전부 주면 활성 잡이 많을 때 재조정이 **0회**가 된다
    #  (코덱스 재현: 활성 64건이 계속 queued 인 10패스에서 직접 190회·재조정 0회).
    direct_end = pass_start + _TRACK_PASS_BUDGET_SECONDS * _DIRECT_CHECK_BUDGET_SHARE
    finished = (
        _poll_active_jobs(server, token, cli, active, account_email, budget_end=direct_end)
        if active
        else 0
    )
    # job_id를 잃은 제출은 create를 다시 부르지 않고 최신 list 지문 대조만 수행한다.
    recovery_probe_pass(server, token, cli, budget_end, account_email, prefetched=probes)
    reconcile_pass(
        server, token, cli, account_email, skip_job_ids=set(active), budget_end=budget_end,
        prefetched=candidates,
    )
    return finished


def _execute_pending_for_watch_cycle(
    server: str,
    token: str,
    cli: str,
    reasons: set[str],
) -> None:
    if _hf_retry_at:
        # 반환 신호가 곧바로 깨워도 다시 집지 않는다. 큐가 비어도 판정을 갱신해 안내를 푼다.
        if time.monotonic() >= _hf_retry_at:
            execute_pending(server, token, cli)
        return
    if "gen-request" in reasons:
        print("[이벤트] 허브 생성/재생성 요청 — 내 CLI로 실행")
        execute_pending(server, token, cli)
        return
    if not reasons and _pending_exists(server, token):
        # 깨움 신호는 지연 단축용일 뿐이다. 프로세스 재시작으로 신호가 사라져도 매 idle마다
        # DB의 pending을 다시 확인해 정확성 책임을 영속 큐에 둔다.
        print("[idle] 대기 요청 재확인 — 내 CLI로 실행")
        execute_pending(server, token, cli)


_balance_context = local()
_balance_pair_secret = ''


@contextlib.contextmanager
def _balance_collection(server):
    previous = getattr(_balance_context, 'server', None)
    _balance_context.server = server
    try:
        yield
    finally:
        _balance_context.server = previous


def _balance_hash(item):
    import hashlib
    return hashlib.sha256(json.dumps(item, ensure_ascii=False, sort_keys=True,
                                     separators=(',', ':'), allow_nan=False).encode('utf8')).hexdigest()


def _balance_cents(value):
    from decimal import Decimal, ROUND_HALF_UP, localcontext
    if isinstance(value, bool) or not isinstance(value, (str, float, int)) or len(str(value)) > 80:
        raise ValueError('invalid_amount')
    number = Decimal(str(value))
    if not number.is_finite() or abs(number) > Decimal(9007199254740991)/100:
        raise ValueError('invalid_amount')
    with localcontext() as context:
        context.prec = 100
        cents = int((number*100).quantize(Decimal(1), rounding=ROUND_HALF_UP))
    if abs(cents) > 9007199254740991:
        raise ValueError('invalid_amount')
    return cents


def _persist_balance_collection(server, email, workspaces, started, observed, cli_version):
    email = str(email or '').strip().lower()
    if not email or not server:
        return None
    items = []
    with _outbox_lock, _state_db() as conn:
        conn.execute('BEGIN IMMEDIATE')
        found = conn.execute("SELECT value FROM meta WHERE key='device_id'").fetchone()
        collector = found[0] if found else str(uuid.uuid4())
        conn.execute("INSERT INTO meta(key,value) VALUES('device_id',?) ON CONFLICT DO NOTHING", (collector,))
        found = conn.execute("SELECT value FROM meta WHERE key='balance_sequence'").fetchone()
        seq = int(found[0]) + 1 if found else 1
        conn.execute("INSERT INTO meta(key,value) VALUES('balance_sequence',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", (str(seq),))
        collection = str(uuid.uuid4())
        for workspace in workspaces:
            if not isinstance(workspace, dict) or not workspace.get('id'):
                continue
            try:
                cents = _balance_cents(workspace.get('credits'))
            except (ValueError, ArithmeticError):
                continue
            item = dict(observation_id=str(uuid.uuid4()), collection_id=collection, collector_id=collector,
                        collection_seq=seq, workspace_id=str(workspace['id']), source='workspace_list',
                        started_at_ms=started, observed_at_ms=observed,
                        reported_credits=str(workspace['credits']), credits_c=cents, cli_version=cli_version)
            conn.execute('INSERT INTO balance_observation_outbox(server_key,account_email,observation_id,collection_id,collector_id,collection_seq,payload_json,payload_sha256,created_at_ms) VALUES(?,?,?,?,?,?,?,?,?)',
                         (server.rstrip('/'), email, item['observation_id'], collection, collector, seq,
                          json.dumps(item, ensure_ascii=False), _balance_hash(item), observed))
            items.append(item)
    return {'version': 1, 'observations': items[:100]}


def _ack_balance_observations(server, email, receipt, expected=None):
    try:
        return _ack_balance_observations_core(server,email,receipt,expected)
    except Exception:
        print('[잔액 보고] 저장 확인을 기록하지 못했습니다 — 원문을 유지합니다')
        return False


def _ack_balance_observations_core(server, email, receipt, expected=None):
    if (not isinstance(receipt, dict) or type(receipt.get('version')) is not int or receipt['version'] != 1
            or receipt.get('receiver_kind') != 'hub' or not receipt.get('receiver_database_id')):
        return False
    email = str(email or '').strip().lower()
    with _outbox_lock, _state_db() as conn:
        seen, updates = set(), []
        for group in ('stored', 'conflicts', 'rejected'):
            if not isinstance(receipt.get(group), list):
                return False
            for entry in receipt[group]:
                if not isinstance(entry, dict):
                    return False
                key = entry.get('observation_id')
                if not isinstance(key, str) or key in seen or (expected is not None and key not in expected):
                    return False
                row = conn.execute('SELECT payload_sha256 FROM balance_observation_outbox '
                                   'WHERE server_key=? AND account_email=? AND observation_id=?',
                                   (server.rstrip('/'), email, key)).fetchone()
                if not row or entry.get('payload_sha256') != row['payload_sha256']:
                    return False
                if group == 'stored' and type(entry.get('received_at_ms')) is not int:
                    return False
                seen.add(key)
                state = ('acked' if group == 'stored' else 'conflict' if group == 'conflicts'
                         else 'pending' if entry.get('retryable') is True else 'rejected')
                code = (None if state == 'acked' else 'observation_conflict' if state == 'conflict'
                        else str(entry.get('code') or 'observation_rejected')[:128])
                updates.append((key, state, code))
        for key, state, code in updates:
            conn.execute("UPDATE balance_observation_outbox SET state=?,hub_acked_at_ms=?,receiver_database_id=?,last_error_code=? WHERE server_key=? AND account_email=? AND observation_id=? AND state IN ('pending','unsupported')",
                         (state, int(time.time()*1000) if state == 'acked' else None, receipt['receiver_database_id'],
                          code, server.rstrip('/'), email, key))
    return True


def _drain_balance_observations(server, token, email):
    try:
        return _drain_balance_observations_core(server,token,email)
    except Exception:
        print('[잔액 보고] 전달하지 못했습니다 — 원문을 유지하고 다음에 다시 시도합니다')
        return False


def _drain_balance_observations_core(server, token, email):
    if not email or not os.path.isfile(_agent_state_path()):
        return
    email = str(email).strip().lower()
    now = int(time.time()*1000)
    with _outbox_lock, _state_db() as conn:
        args = (server.rstrip('/'), email)
        gate = conn.execute("SELECT MAX(next_retry_at_ms) FROM balance_observation_outbox WHERE server_key=? AND account_email=? AND state='unsupported'", args).fetchone()[0]
        if gate and gate > now:
            return
        predicate = "server_key=? AND account_email=? AND state IN ('pending','unsupported') AND next_retry_at_ms<=?"
        recent = conn.execute(f'SELECT * FROM balance_observation_outbox WHERE {predicate} ORDER BY created_at_ms DESC,observation_id LIMIT 50', (*args, now)).fetchall()
        old = conn.execute(f'SELECT * FROM balance_observation_outbox WHERE {predicate} ORDER BY created_at_ms,observation_id LIMIT 100', (*args, now)).fetchall()
        rows = list({r['observation_id']: r for r in [*recent, *old]}.values())[:100]
        if not rows:
            return
        items = []
        selected = []
        for row in rows:
            item = json.loads(row['payload_json'])
            if len(json.dumps({'version':1,'account_email':email,'observations':[*items,item]}).encode()) > 262144:
                break
            items.append(item)
            selected.append(row)
        rows = selected
        for row in rows:
            conn.execute('UPDATE balance_observation_outbox SET attempts=attempts+1,last_attempt_at_ms=? WHERE server_key=? AND account_email=? AND observation_id=?', (now, *args, row['observation_id']))
    status, receipt = _http('POST', server.rstrip('/')+'/api/ingest/balance-observations', token=token,
                            body={'version': 1, 'account_email': email, 'observations': items})
    retry_errors = {}
    if status == 200 and _ack_balance_observations(server, email, receipt, {r['observation_id'] for r in rows}):
        acknowledged = {r['observation_id'] for group in ('stored','conflicts') for r in receipt[group]}
        acknowledged.update(r['observation_id'] for r in receipt['rejected'] if r.get('retryable') is not True)
        retry_errors = {r['observation_id']: str(r.get('code') or 'observation_rejected')[:128]
                        for r in receipt['rejected'] if r.get('retryable') is True}
        rows = [r for r in rows if r['observation_id'] not in acknowledged]
    unsupported = status in (404,405) or (status == 200 and not isinstance(receipt, dict)) or (status == 200 and receipt.get('version') != 1)
    error_code = 'unsupported' if unsupported else 'delivery_failed'
    if status != 200:
        error_body = receipt
        if isinstance(error_body, str):
            try:
                error_body = json.loads(error_body)
            except json.JSONDecodeError:
                error_body = None
        detail = error_body.get('detail') if isinstance(error_body, dict) else None
        if (isinstance(detail, dict) and detail.get('retryable') is True
                and detail.get('code') in ('hub_not_signed_in', 'account_mismatch')):
            error_code = detail['code']
    if rows:
        print(f'[잔액 보고] {len(rows)}건 전달 대기 — 다음에 다시 시도합니다')
    with _outbox_lock, _state_db() as conn:
        for row in rows:
            streak = row['fail_streak']+1
            conn.execute("UPDATE balance_observation_outbox SET state=?,fail_streak=?,next_retry_at_ms=?,last_error_code=? WHERE server_key=? AND account_email=? AND observation_id=? AND state IN ('pending','unsupported')",
                         ('unsupported' if unsupported else 'pending', streak, now+(600000 if unsupported else min(3600000,1000*2**min(streak,12))),
                          retry_errors.get(row['observation_id'], error_code), server.rstrip('/'), email, row['observation_id']))


def _collect_account_status(cli: str):
    """CLI 계정 상태 + 워크스페이스 목록 수집 — (acct dict|None, workspace 컨텍스트) 반환.

    CLI 실패(비-list)면 workspaces 키 자체를 넣지 않는다 — 빈 배열 []는 서버의
    "불완전 보고 보존" 가드를 통과해 그 계정 멤버십 전체를 unavailable 로 밀어버린다.
    push_once(전체 push)와 주기 상태 재보고가 같은 규칙을 쓰도록 공용화."""
    acct = _cli_json(cli, "account", "status", timeout=60)
    workspace = {"scope": "unknown", "id": None, "name": None}
    if isinstance(acct, dict):
        acct["cli_version"] = _cached_cli_version(cli)
        started = int(time.time()*1000)
        ws = _cli_json(cli, "workspace", "list", timeout=60)
        observed = int(time.time()*1000)
        if isinstance(ws, list):
            acct["workspaces"] = ws
            try:
                _persist_balance_collection(getattr(_balance_context, 'server', None), acct.get('email'),
                                            ws, started, observed, acct.get('cli_version'))
            except Exception:
                print('[잔액 보고] 기록을 보존하지 못했습니다 — 저장 공간을 확인하세요')
        workspace = _workspace_context_from_list(ws)
        acct["ffmpeg_h264"] = bool(_ffmpeg_h264())  # Kling 영상 변환을 할 수 있는가 — 팀 중 몇 계정에 있는지(안내·통계 전용)
    return acct, workspace


# 상주(watch) 중 계정 상태 재보고 주기 — 힉스필드 쪽 워크스페이스 멤버 추가/제거가 이벤트 없이도
# 이 주기 안에 허브에 반영된다(서버가 이 보고로 멤버 명단·프로젝트 자동 편입을 갱신).
# push 와 독립 일정으로 돈다(push 실패를 성공으로 오인해 보고가 밀리는 결합 제거). 실패는 짧게 재시도.
_STATUS_REPORT_INTERVAL_SECONDS = 600.0
_STATUS_REPORT_RETRY_SECONDS = 60.0


def _report_account_status(server: str, token: str, cli: str) -> bool:
    """경량 상태 보고 — 생성물 없이 account_status 만 서버에 올린다(jobs=[]).
    generate list·transactions 를 생략해 CLI 왕복 2회로 끝난다. 어떤 실패도 삼키고 False
    (호출자가 짧은 백오프로 재시도) — 상주 루프를 죽이지 않는다."""
    try:
        # ★주기 보고는 사이클 캐시를 쓰지 않는다(코덱스 P2) — 이 보고의 존재 이유가 '지금'
        # 상태의 최신성이고, 허브 UI 의 워크스페이스 전환은 별도 프로세스라 에이전트 캐시가
        # 감지할 수 없다. fresh 수집이면 600초 주기마다 반드시 실제 상태가 올라간다.
        with _balance_collection(server):
            acct, _workspace = _collect_account_status(cli)
        if not isinstance(acct, dict):
            return False
        status, body = _http(
            "POST", f"{server}/api/ingest", token=token,
            body={"jobs": [], "account_status": acct},
        )
    except Exception as e:  # noqa: BLE001 — 주기 보고 실패가 이벤트 루프를 멈추면 안 된다
        print(f"[상태보고] 실패(재시도 예정): {e}")
        return False
    if status != 200:
        detail = body.get("detail") if isinstance(body, dict) else body
        print(f"[상태보고] 보류(status={status}): {str(detail)[:200]}")
        return False
    _drain_balance_observations(server, token, acct.get('email'))
    return True


def _restore_update_checkpoint(server: str, token: str, account_email: str | None) -> int:
    """현재 계정의 업데이트 직전 작업만 기존 추적기에 합류시킨다. 생성 호출은 없다."""
    if not account_email:
        return 0
    try:
        status, response = _http("GET", server.rstrip("/") + "/api/gen-requests/update-recovery",
                                 token=token, timeout=15)
    except Exception:
        print("  ⚠ 업데이트 복구 목록 조회 실패 — 기존 추적 기록을 유지합니다")
        return 0
    if status != 200 or not isinstance(response, dict) or not isinstance(response.get("candidates"), list):
        return 0
    active = _runtime_active(server, account_email)
    restored = 0
    for candidate in response["candidates"]:
        if not isinstance(candidate, dict) or str(candidate.get("account_email") or "").strip().lower() != account_email.strip().lower():
            continue
        rid, job_id = candidate.get("rid"), candidate.get("job_id")
        if not all(isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9_.:-]{1,200}", value) for value in (rid, job_id)):
            continue
        if job_id in active:
            continue
        expected = candidate.get("expected_image_inputs", 0)
        tracked = {"rid": rid, "job_id": job_id,
                   "expected_image_inputs": expected if isinstance(expected, int) and not isinstance(expected, bool) and 0 <= expected <= _MAX_TOTAL_REFS else 0,
                   "deadline": time.monotonic() + _ACTIVE_TRACKING_TIMEOUT_SECONDS,
                   "next_direct_check": 0.0, "provider_status": None, "check_failures": 0}
        active[job_id] = tracked
        _tracked_save_safe(server, account_email, tracked)
        restored += 1
    return restored


def _initial_cycle(server: str, token: str, cli: str, size: int, no_push: bool) -> None:
    """에이전트 시작 시 요청 복구와 최신 상태 재대조를 한 번 수행한다."""
    _begin_account_cycle()  # 이 연속 사이클 안에서만 계정 snapshot 공유(3-A)
    _restore_update_checkpoint(server, token, _cycle_account_email(cli))
    # 저장된 이전 작업의 상태 조회가 신규 유료 제출보다 먼저다.
    tracking_pass(server, token, cli)
    # ① 허브에서 요청한 생성/재생성을 내 로컬 CLI로 실행 → 결과 보고(연속 풀로 자체 소진)
    execute_pending(server, token, cli)
    # ② '실제 상태 미확정'(확인중/유실된 running) 카드를 generate get 으로 보정 — 조회만(과금 없음).
    #    no_push 모드(생성 전용)여도 실행한다: 내가 실행한 요청의 진실을 맞추는 것이라 push 정책과 무관.
    # ③ 서버에 없거나 아직 대기/생성중인 최신 항목만 동기화한다. 이미 알려진 synced 카드가 test DB
    #    복사·에이전트 재시작 사이에 완료돼도 서버의 refresh 차집합으로 다시 받아 상태를 바로잡는다.
    #    완료된 과거 항목은 제외하므로 현재 워크스페이스 정보가 옛 카드에 잘못 붙지 않는다.
    #    로컬 허브(--no-push)는 기존대로 건너뛴다(공유는 '선택 발행'으로만).
    if not no_push:
        push_once(server, token, cli, size)


class _AgentLogSink:
    """agent.log 공유 싱크 — stdout/stderr 두 _Tee 가 같은 인스턴스를 쓴다.

    계약(코덱스 합의안, 묶음 B):
    · 파일 오류는 어떤 경우에도 콘솔(생성 동작)로 전파되지 않는다.
    · 실행 중에도 1MB 를 넘으면 .1 로 교대하되, 줄이 끝나는 write 에서만 교대한다.
    · 교대·쓰기 실패는 일시 장애로 취급 — 5초 쿨다운 후 자동 복구를 계속 시도한다.
    · 바이너리 append + 자체 UTF-8 인코딩: 바이트 카운팅 정확(한글 3바이트 포함),
      텍스트 tell() 불요. 기존 CRLF 로그와 LF 가 섞여도 리더는 splitlines 라 무해.
    · 다중 프로세스(같은 트리에서 에이전트 2개 수동 실행)는 지원하지 않는다 —
      교대 중단 또는 .1 보관분 손실 가능(정상 런처는 단일 실행 mutex 로 1개).
    · 이 클래스 내부에서 print() 금지 — _Tee 를 거쳐 자기 자신으로 재진입한다.
    """

    _RETRY_COOLDOWN = 5.0  # 초 — 교대/열기 실패 후 재시도 간격(리더의 파일 점유는 수 ms)

    def __init__(self, path: str, threshold: int = 1_000_000):
        self._path = path
        self._threshold = threshold
        self._lock = RLock()
        self._fh = None
        self._bytes = 0
        self._closed = False
        self._retry_at = 0.0  # time.monotonic() 기준 — 이 시각 전에는 열기/교대 재시도 안 함
        # 교대 마커가 핸들 확보 실패로 못 쓰였으면 여기 보관 — 다음 핸들 확보 때 먼저 쓴다.
        # (이중 장애: 교대는 됐는데 새 파일을 그 순간 못 열면 예전엔 마커가 영영 유실됐다)
        self._pending_marker: str | None = None
        self._rotate_fail_marked = False  # 교대 실패 마커는 연속 실패 첫 회만(스팸 방지)
        try:
            if os.path.exists(path) and os.path.getsize(path) > threshold:
                os.replace(path, path + ".1")  # 시작 시 교대(종전 동작 유지)
                self._pending_marker = (
                    f"----- 로그 교대(시작) {datetime.now().isoformat(timespec='seconds')} -----\n"
                )
        except OSError:
            pass  # 교대 실패 — 기존 파일에 이어 쓴다
        if self._open_handle():
            self._flush_pending_marker()

    def _open_handle(self) -> bool:
        """append 핸들 열기 + 바이트 카운터를 실제 파일 크기로 재동기화. 실패 시 쿨다운."""
        try:
            self._fh = open(self._path, "ab")
            try:
                self._bytes = os.path.getsize(self._path)
            except OSError:
                self._bytes = 0
            return True
        except Exception:
            self._fh = None
            self._retry_at = time.monotonic() + self._RETRY_COOLDOWN
            return False

    def _drop_handle(self) -> None:
        if self._fh is not None:
            try:
                self._fh.close()
            except Exception:
                pass
            self._fh = None

    def _rotate(self) -> None:
        """락 안에서만 호출. 자기 핸들을 닫아야 Windows 에서 rename 이 가능하다.
        실패 시(리더가 그 순간 파일을 열어 둠 등) 같은 파일에 이어 쓰고 5초 뒤 재시도.
        마커는 pending 에 예약 — 이 자리에서 핸들을 못 열어도 다음 확보 때 쓰인다."""
        self._drop_handle()
        ts = datetime.now().isoformat(timespec="seconds")
        try:
            os.replace(self._path, self._path + ".1")
            self._pending_marker = f"----- 로그 교대 {ts} -----\n"
            self._rotate_fail_marked = False
        except OSError:
            self._retry_at = time.monotonic() + self._RETRY_COOLDOWN
            if not self._rotate_fail_marked:
                # 연속 실패 첫 회만 흔적을 남긴다 — 5초 재시도마다 반복하면 마커가 스팸이 된다
                self._rotate_fail_marked = True
                self._pending_marker = f"----- 로그 교대 실패(파일 사용 중) — 같은 파일에 이어 씀 {ts} -----\n"
        if self._open_handle():
            self._flush_pending_marker()

    def _flush_pending_marker(self) -> bool:
        """락 안, 핸들 확보 직후 호출. 밀린 마커를 먼저 쓴다 — 성공해야 True.
        마커는 교대 판정을 거치지 않는 원시 쓰기로(self.write 를 쓰면 마커 자신이
        다시 교대를 유발할 수 있다 — 재귀 교대, 소형 threshold 테스트로 실증)."""
        if self._pending_marker is None:
            return True
        if not self._write_raw(self._pending_marker):
            return False
        self._pending_marker = None
        return True

    def _write_raw(self, s: str) -> bool:
        """락 안에서만 호출. 인코딩·기록·카운팅만 — 교대 판정 없음. 실패 시 핸들 폐기."""
        try:
            data = s.encode("utf-8", "replace")
            self._fh.write(data)
            self._fh.flush()
            self._bytes += len(data)
            return True
        except Exception:
            # 쓰기 실패 — 핸들이 죽었을 수 있으니 버리고 쿨다운 후 lazy reopen
            self._drop_handle()
            self._retry_at = time.monotonic() + self._RETRY_COOLDOWN
            return False

    def write(self, s: str) -> None:
        try:
            with self._lock:
                if self._closed:
                    return
                if self._fh is None:
                    if time.monotonic() < self._retry_at or not self._open_handle():
                        return
                # 밀린 교대 마커를 본문보다 먼저 — 실패하면 이번 payload 는 버린다(순서 보존).
                # payload 1건 유실은 기존 쓰기 실패 계약과 동일한 일시 장애로 수용(코덱스 합의).
                if not self._flush_pending_marker():
                    return
                if not self._write_raw(s):
                    return
                if (
                    self._bytes > self._threshold
                    and s.endswith("\n")  # 줄 중간 교대 금지
                    and time.monotonic() >= self._retry_at
                ):
                    self._rotate()
        except Exception:
            pass  # 어떤 실패도 콘솔로 전파하지 않는다

    def flush(self) -> None:
        try:
            with self._lock:
                if self._fh is not None:
                    try:
                        self._fh.flush()
                    except Exception:
                        # write 실패와 같은 계약 — 손상 가능 핸들 폐기 후 쿨다운 복구
                        self._drop_handle()
                        self._retry_at = time.monotonic() + self._RETRY_COOLDOWN
        except Exception:
            pass

    def close(self) -> None:
        try:
            with self._lock:
                self._closed = True
                self._drop_handle()
        except Exception:
            pass


class _Tee:
    """콘솔 출력을 공유 싱크(agent.log)에도 복사 — 앱의 '서버 콘솔' 패널이 그 파일을 읽는다.
    콘솔 write 를 먼저, 싱크는 그 다음 — 파일 쪽 실패가 콘솔 동작을 절대 깨지 않게."""

    def __init__(self, stream, sink: _AgentLogSink):
        self._stream = stream
        self._sink = sink

    def write(self, s):
        n = self._stream.write(s)
        self._sink.write(s)
        return n

    def flush(self):
        try:
            self._stream.flush()
        except Exception:
            pass
        self._sink.flush()

    def __getattr__(self, name):
        return getattr(self._stream, name)


def _open_agent_log():
    """backend/agent.log 공유 싱크 생성(UTF-8, 1MB 교대 — 실행 중에도).
    실패하면 None — 콘솔 전용으로 그대로 동작한다."""
    try:
        here = os.path.dirname(os.path.abspath(__file__))
        base = os.path.join(here, "backend")
        path = os.path.join(base if os.path.isdir(base) else here, "agent.log")
        sink = _AgentLogSink(path)
        sink.write(f"\n===== 에이전트 시작 {datetime.now().isoformat(timespec='seconds')} =====\n")
        return sink
    except Exception:
        return None


def main() -> None:
    # 로그를 콘솔에 즉시 찍어 '무엇을 했는지' 실시간으로 보이게(파이프/리다이렉트에서도).
    try:
        sys.stdout.reconfigure(line_buffering=True)
    except Exception:
        pass
    # 콘솔에 찍는 모든 줄을 backend/agent.log 에도 남긴다 — 앱 상태줄의 '서버 콘솔' 패널용.
    log_sink = _open_agent_log()
    if log_sink is not None:
        sys.stdout = _Tee(sys.stdout, log_sink)
        sys.stderr = _Tee(sys.stderr, log_sink)
    ap = argparse.ArgumentParser(description="Content Hub 로컬 push 에이전트")
    ap.add_argument("--server", required=True, help="로컬 허브 주소 (예: http://127.0.0.1:8010)")
    ap.add_argument("--email", help="내 허브 로그인 이메일(로그인 모드에서 필요)")
    ap.add_argument("--password", help="허브 비밀번호(생략 시 안전 입력 프롬프트)")
    ap.add_argument("--token", help="허브 세션 토큰 직접 사용(로그인 생략 — 자동화/테스트용)")
    ap.add_argument(
        "--pair-secret",
        help="test_dev 전용: 브라우저 로그인 세션을 로컬 일회성 키로 자동 연결",
    )
    ap.add_argument("--size", type=int, default=100, help="로컬에서 읽을 최근 잡 수(기본 100, CLI 상한)")
    ap.add_argument("--watch", type=int, metavar="SEC", help="상주(이벤트) 모드 — 롱폴로 대기하다 액션 시 즉시 작동. 값은 호환용(무시)")
    ap.add_argument(
        "--no-push", action="store_true",
        help="생성 전용 모드 — 허브의 생성/재생성 요청만 내 CLI로 실행하고, 로컬 CLI 이력을 "
             "서버로 자동 push 하지 않는다(로컬 허브용: 공유는 '선택 발행'으로만).",
    )
    args = ap.parse_args()
    global _balance_pair_secret
    _balance_pair_secret = args.pair_secret or ''

    server = args.server.rstrip("/")
    try:
        _require_loopback_server(server)
    except ValueError as exc:
        ap.error(str(exc))
    cli = _cli()
    creds: dict | None = None  # 세션 만료 시 자동 재로그인용(메모리에만 유지, 저장 안 함)
    paired_email: str | None = None
    env_token = os.environ.pop("MVHUB_SESSION_TOKEN", None)
    if args.pair_secret:
        token, paired_email = wait_for_local_pair(server, args.pair_secret)
    elif args.token or env_token:
        # 자동화/안전한 재시작은 환경변수를 사용해 세션 토큰이 프로세스 명령줄에 노출되지 않게 한다.
        token = args.token or env_token
        print(f"[토큰] 전달된 세션 토큰 사용({args.email or '로컬'})")
    else:
        if not args.email:
            sys.exit("[오류] --email 또는 --token 중 하나는 필요합니다.")
        password = args.password or _masked_password_input(f"{args.email} 허브 비밀번호: ")
        token = login(server, args.email, password)
        creds = {"email": args.email, "password": password}

    state, found = _startup_account_status(cli)
    if state != "ok":
        if isinstance(found, str):
            print(f"[경고] {found}")
        sys.exit(_STARTUP_FAILURES[state])
    cli_email = found["email"]
    if not _acquire_account_mutex(cli_email):
        sys.exit(
            f"[오류] {cli_email} 계정의 생성 에이전트가 이미 실행 중입니다. "
            "기존 에이전트 창 하나만 사용하세요."
        )

    if args.watch:
        # 이벤트 방식 — 평소엔 롱폴로 조용히 대기, 내가 허브에서 생성/재생성·동기화 할 때만 작동.
        print("[이벤트] 대기 모드 — 생성/재생성·동기화 때만 작동 (Ctrl+C 종료)")
        try:
            _initial_cycle(server, token, cli, args.size, args.no_push)
        except Exception as e:  # noqa: BLE001
            print(f"[경고] 초기 처리 오류(무시): {e}")
        next_status_report = time.monotonic() + _STATUS_REPORT_INTERVAL_SECONDS
        while True:
            # 이벤트 올 때까지 대기(폴링 없음) — 추적 중이면 다음 확인 시각까지만
            reason = _wait_event(server, token, wait_seconds=_next_wait_seconds())
            _begin_account_cycle()  # 대기 경계를 넘긴 snapshot 재사용 금지(3-A) — 반복마다 새로 시작
            if args.pair_secret:
                pair_status, pair_body = _request_local_pair(server, args.pair_secret)
                if pair_status == 200 and isinstance(pair_body, dict):
                    next_email = pair_body.get("email")
                    next_token = pair_body.get("token")
                    if next_email and next_token:
                        account_changed = next_email != paired_email
                        token, paired_email = next_token, next_email
                        if account_changed:
                            print(f"[연결] 브라우저 계정 전환: {paired_email}")
                            try:
                                _initial_cycle(server, token, cli, args.size, args.no_push)
                            except Exception as e:  # noqa: BLE001 — 계정 전환 1회 오류로 상주 종료 금지
                                print(f"[경고] 계정 전환 후 초기 처리 오류(무시): {e}")
                            continue
                elif pair_status == 409:
                    print("[연결] 브라우저 로그아웃 감지 — 다음 로그인을 기다립니다.")
                    token, paired_email = wait_for_local_pair(server, args.pair_secret)
                    try:
                        _initial_cycle(server, token, cli, args.size, args.no_push)
                    except Exception as e:  # noqa: BLE001 — 재로그인 1회 오류로 상주 종료 금지
                        print(f"[경고] 재연결 후 초기 처리 오류(무시): {e}")
                    continue
                elif pair_status in (403, 404):
                    sys.exit(
                        f"[오류] 로컬 에이전트 자동 연결 실패(status={pair_status}): {pair_body}"
                    )
            if reason == "__reauth__":
                # 세션 만료 → 자동 재로그인(자격이 메모리에 있을 때만). 실패하면 login 이 종료한다
                # (비밀번호 변경/계정 정지 등 — 무한 재시도 루프 방지).
                if args.pair_secret:
                    token, paired_email = wait_for_local_pair(server, args.pair_secret)
                    continue
                if not creds:
                    sys.exit("[오류] 세션 만료/인증 실패 — 에이전트를 다시 실행하세요.")
                print("[세션] 만료 감지 — 자동 재로그인")
                token = login(server, creds["email"], creds["password"])
                continue
            # 사유가 콤마로 합쳐 올 수 있다(gen-request 와 sync 가 함께 쌓인 경우) → 멤버십으로 검사.
            reasons = set((reason or "").split(",")) if reason else set()
            try:
                _execute_pending_for_watch_cycle(server, token, cli, reasons)
                # 매 사이클(이벤트·idle 타임아웃 모두) '실제 상태 미확정' 카드를 보정 — 확인중 카드를
                #  다음 idle(≈35초) 안에 실제 done/failed 로 확정. reason None/idle 이어도 조용히 돈다.
                #  ★push_once 보다 먼저 — 갓 생성한 카드의 PM 완료시각이 ingest 의 done 처리보다 앞서 기록되게.
                tracking_pass(server, token, cli)
                # gen-request·sync·reinspect 어느 쪽이든 결과를 서버로 올린다(no_push 모드 제외).
                if reasons & {"gen-request", "sync", "reinspect"}:
                    if args.no_push:
                        if reasons & {"sync", "reinspect"} and "gen-request" not in reasons:
                            print("[이벤트] 동기화/재점검 요청 — 생성 전용 모드라 건너뜀(공유는 '선택 발행')")
                    else:
                        reinspect = "reinspect" in reasons
                        if reinspect:
                            print("[이벤트] 생성물 재점검 요청 — 최신 전량을 재전송(상태 정정)")
                        elif "sync" in reasons and "gen-request" not in reasons:
                            print("[이벤트] 내 작업 올리기 요청")
                        push_once(server, token, cli, args.size, reinspect=reinspect)
                # 힉스필드 쪽 워크스페이스 멤버 추가/제거를 상주 중에도 반영 — 이벤트가 없으면 계정
                # 상태가 시작 시점에 박제되므로 주기마다 가볍게 재보고한다(생성물 아님, 메타만).
                # push 와 무관한 독립 일정(성공=600s, 실패=60s 재시도). no_push(생성 전용)는 기존
                # 계약대로 서버에 아무것도 올리지 않는다.
                if not args.no_push:
                    _drain_balance_observations(server, token, paired_email or cli_email)
                if not args.no_push and time.monotonic() >= next_status_report:
                    ok = _report_account_status(server, token, cli)
                    next_status_report = time.monotonic() + (
                        _STATUS_REPORT_INTERVAL_SECONDS if ok else _STATUS_REPORT_RETRY_SECONDS
                    )
            except SystemExit:
                raise
            except Exception as e:  # noqa: BLE001 — 한 번 실패해도 루프 유지
                print(f"[경고] 처리 중 오류(무시하고 계속): {e}")
    else:
        _initial_cycle(server, token, cli, args.size, args.no_push)


if __name__ == "__main__":
    if sys.argv[1:2] == ["--startup-check"]:
        sys.exit(_startup_check_main(sys.argv[2:]))
    if sys.argv[1:2] == ["--startup-autoselect"]:
        _startup_autoselect(_startup_cli(sys.argv[2:]))
        sys.exit(0)
    if sys.argv[1:2] == ["--startup-token"]:
        sys.exit(_startup_token(_startup_cli(sys.argv[2:])))
    if sys.argv[1:2] == ["--startup-version"]:
        print(_startup_version(_startup_cli(sys.argv[2:])))
        sys.exit(0)
    main()
