"""Single periodic worker; coalesced kicks never perform DB or network work."""
from __future__ import annotations

import asyncio
import contextlib
import logging
import os
import time
from urllib.parse import quote

from .. import db, repo
from . import slack_client as client, shared_connection
from .async_tools import to_thread_non_abandon

log = logging.getLogger(__name__)
# Slack's Retry-After applies to the whole deliverer (one token, one row at a time), not just the row that got 429.
_send_pause_until = 0.0
_IDLE_SECONDS = 60


def message(target):
    def escape(value):
        return str(value or '').replace('&', '&amp;').replace('<', '&lt;').replace('>', '&gt;')
    heading = '내 코멘트에 답글' if target['kind'] == 'reply' else '내 생성물에 새 코멘트'
    names = ' · '.join(escape(v) for v in (target['project_name'], target['author_name']) if v)  # 프로젝트 없으면 앞 '·' 없이
    text = f"{heading}\n{names}\n{escape(target['text'][:300])}"
    url = 'mvhub://open/' + quote(target['gen_id'], safe=':') + '?c=' + quote(target['id'], safe=':')
    # 단추(actions)는 Slack 이 대화식 응답 URL 을 찾아 ⚠ 를 붙인다(LAN 서버라 둘 수 없음) → 글자 링크(Jay 2026-11-05 시안 v4)
    blocks = [{'type': 'section', 'text': {'type': 'mrkdwn', 'text': f"{text}\n<{url}|MV hub에서 보기 →>"}}]
    return text, blocks


def _next_delay(config):
    if not client.available(config):
        return _IDLE_SECONDS
    pause = _send_pause_until - time.monotonic()
    if pause > 0:
        return min(_IDLE_SECONDS, pause)
    due = repo.slack_notifications.next_due_at(config['team_id'], config['revision'])
    return _IDLE_SECONDS if due is None else min(_IDLE_SECONDS, max(0, due - time.time()))


def run_cycle():
    """Return seconds to wait, including zero for immediately claimable backlog."""
    global _send_pause_until
    store = repo.slack_notifications
    with db.pinned_share_operation():
        config = client.read_config()
        if not client.available(config):
            return _IDLE_SECONDS
        now = time.time()
        generation, lower = store.scan_context(now)
        for comment_id, email in store.window_candidates(lower, now + 120, config.get('team_id')):
            target = store.delivery_target(comment_id, email)
            if target and target['slack_team_id'] == config.get('team_id'):
                store.enqueue(comment_id, target, generation, now)
        if time.monotonic() < _send_pause_until:
            return _next_delay(config)  # Retry-After allows queueing, never claiming.
        # Bound one run so shutdown and coalesced wakeups are not starved.
        delivery_deadline = time.monotonic() + 5
        for _ in range(100):
            if time.monotonic() >= delivery_deadline:
                break
            config = client.read_config()
            if not client.available(config):
                break
            item = store.claim(time.time(), config['team_id'], config['revision'])
            if not item:
                break
            target = store.delivery_target(item['comment_id'], item['recipient_email'])
            if not target or target['slack_team_id'] != config['team_id'] or item['db_generation'] != generation:
                store.settle(item, 'closed', 'ineligible')
                continue
            if not store.begin_send(item, time.time(), config['revision']):
                continue
            try:
                text, blocks = message(target)
                client.send_dm(config, target['slack_user_id'], text, blocks=blocks)
            except client.SlackError as exc:
                if exc.code in client.AUTH_ERRORS:
                    store.settle(item, 'auth_wait', exc.code, revision=config['revision'])
                    client.set_paused(True, revision=config['revision'])
                    break
                if exc.code in ('not_connected', 'rate_limited'):
                    delay = exc.retry_after if exc.code == 'rate_limited' else min(3600, 60 * (item['attempts'] + 1) ** 2)
                    store.settle(item, 'pending', exc.code, time.time() + delay)
                    if exc.code == 'rate_limited':
                        _send_pause_until = time.monotonic() + delay
                        break
                else:
                    store.settle(item, 'closed', exc.code)
            except Exception:
                # A response parsing/transport surprise may follow a successful send.
                store.settle(item, 'closed', 'unknown')
            else:
                store.settle(item, 'sent')
        return _next_delay(client.read_config())


class SlackNotifier:
    def __init__(self):
        self._task = None
        self._loop = None
        self._event = None

    def start(self):
        if not (shared_connection.is_shared_team_server() or os.environ.get('CONTENT_HUB_SLACK_TEST_SEND') == '1'):
            return
        if self._task is None or self._task.done():
            self._loop = asyncio.get_running_loop()
            self._event = asyncio.Event()
            self._task = asyncio.create_task(self._run(), name='slack-notifier')

    def kick(self):
        try:
            if self._loop and not self._loop.is_closed():
                self._loop.call_soon_threadsafe(self._event.set)
        except Exception:
            log.warning('Slack wakeup unavailable')

    async def _run(self):
        with client.worker_config_cache() as cache:
            while True:
                try:
                    delay = await to_thread_non_abandon(run_cycle)
                except db.DatabaseEpochChanged:
                    cache.clear()
                    continue  # Discard this cycle and capture the replacement DB.
                except Exception:
                    log.warning('Slack notification cycle unavailable')
                    delay = 5
                if delay > 0:
                    try:
                        await asyncio.wait_for(self._event.wait(), timeout=delay)
                    except TimeoutError:
                        pass
                # Consume kicks only when committed to starting the next cycle.
                self._event.clear()

    async def stop(self):
        if self._task:
            self._task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await self._task
        self._task = self._loop = None


notifier = SlackNotifier()
