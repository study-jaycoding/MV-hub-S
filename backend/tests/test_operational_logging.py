from __future__ import annotations

import json
import logging
import asyncio
import io
import threading
from datetime import datetime, timezone

import pytest

from app.services.operational_logging import JsonLineFormatter, log_event
from app.services import operational_logging as output


def _record(message: str, fields: dict | None = None) -> logging.LogRecord:
    record = logging.LogRecord("test", logging.INFO, __file__, 1, message, (), None)
    if fields is not None:
        record.event_fields = fields
    return record


def test_formatter_adds_correlation_fields_and_redacts_sensitive_values():
    formatter = JsonLineFormatter()
    payload = json.loads(
        formatter.format(
            _record(
                "login person@example.com Bearer abc.def.ghi from https://private.example/item",
                {
                    "event": "auth_test",
                    "token": "top-secret",
                    "nested": {"password": "pw", "owner": "person@example.com"},
                    "url": "https://example.test/callback?token=secret&ok=1",
                    "result_url": "https://cdn.example.test/result",
                    "prompt": "private generation description",
                },
            )
        )
    )

    assert payload["run_id"]
    assert payload["pid"] > 0
    assert payload["service"] == "mvhub-backend"
    serialized = json.dumps(payload)
    assert "person@example.com" not in serialized
    assert "top-secret" not in serialized
    assert '"pw"' not in serialized
    assert "abc.def.ghi" not in serialized
    assert "token=secret" not in serialized
    assert "private.example" not in serialized
    assert "cdn.example.test" not in serialized
    assert "private generation description" not in serialized
    assert payload["token"] == "<redacted>"


def test_log_event_uses_requested_severity(caplog):
    logger = logging.getLogger("test.operational")
    with caplog.at_level(logging.WARNING, logger=logger.name):
        log_event(logger, "warning_event", level=logging.WARNING, count=2)

    assert len(caplog.records) == 1
    assert caplog.records[0].levelno == logging.WARNING
    assert caplog.records[0].event_fields == {"event": "warning_event", "count": 2}


def test_event_fields_cannot_override_log_identity_fields():
    payload = json.loads(
        JsonLineFormatter().format(
            _record(
                "real-message",
                {"event": "identity_test", "level": "FAKE", "run_id": "fake", "pid": -1},
            )
        )
    )
    assert payload["level"] == "INFO"
    assert payload["run_id"] != "fake"
    assert payload["pid"] > 0


def test_structured_drag_trace_survives_message_truncation_and_retains_common_redaction(caplog, monkeypatch):
    from app.services import windows_drag
    monkeypatch.setenv('MVHUB_DRAG_TRACE','1')
    caplog.set_level(logging.INFO,logger=windows_drag.__name__)
    events = [{'event':'QueryContinueDrag','at_ms':1797200000000.1235,'buttons':0xffffffff,'ole_buttons':0xffffffff,
        'ole_escape':False,'physical_escape':False,'cancelled':False,'result':-2147483648} for _ in range(399)]
    events[0].update(token='fixture-secret',owner='owner@fixture.invalid',url='https://private.fixture.invalid/a')
    events.append({'event':'QueryContinueDrag','at_ms':1797200000010.1235,'buttons':0,'physical_escape':True,
                   'result':windows_drag.DRAGDROP_S_CANCEL})
    windows_drag.trace('ole',events,request_id=23,trace_dropped=50)
    record = caplog.records[-1]
    record.exc_info = (ValueError,ValueError('owner@fixture.invalid'),None)
    formatted = JsonLineFormatter().format(record)
    payload = json.loads(formatted)
    assert payload['message'].endswith('<truncated>')
    trace = payload['drag_trace']
    assert trace['stage']=='ole' and trace['request_id']==23 and trace['trace_dropped']==50
    assert len(trace['events'])==400 and trace['events'][-1]['physical_escape'] is True
    assert trace['events'][0]['token']=='<redacted>' and trace['events'][0]['owner']=='<email>'
    assert trace['events'][0]['url']=='<redacted>' and 'exception' in payload
    assert 'fixture-secret' not in formatted and 'owner@fixture.invalid' not in formatted and 'private.fixture.invalid' not in formatted
    assert len(formatted.encode('utf-8')) <= 128*1024


@pytest.fixture
def loggers(monkeypatch):
    root, access = logging.getLogger(), logging.getLogger('uvicorn.access')
    for logger in (root, access):
        monkeypatch.setattr(logger, 'handlers', [])
        monkeypatch.setattr(logger, 'level', logging.INFO)
        monkeypatch.setattr(logger, 'disabled', False)
    monkeypatch.setattr(access, 'propagate', False)
    monkeypatch.setenv('MVHUB_DRAG_TRACE', '1')
    yield root, access
    if output._QUEUED_OUTPUT is not None:
        while output._QUEUED_OUTPUT is not None:
            output.stop_queued_logging(output._QUEUED_OUTPUT)


class Sink(logging.Handler):
    def __init__(self):
        super().__init__()
        self.rows = []

    def emit(self, record):
        self.rows.append((record.getMessage(), threading.get_ident()))


@pytest.mark.parametrize('trace', [False, True])
@pytest.mark.parametrize('access_on', [False, True])
def test_only_existing_outputs_are_queued_and_restored_without_duplicates(loggers, monkeypatch, trace, access_on):
    root, access = loggers
    monkeypatch.setenv('MVHUB_DRAG_TRACE', '1' if trace else '0')
    monkeypatch.setenv('CONTENT_HUB_ACCESS_LOG', '1' if access_on else '0')
    root_sink, access_sink = Sink(), Sink()
    root.handlers = [root_sink]
    access.handlers = [access_sink] if access_on else []
    before = (list(root.handlers), list(access.handlers), access.level, access.propagate, access.disabled)
    producer = threading.get_ident()
    for index in range(2):
        state = output.start_queued_logging()
        nested = output.start_queued_logging()
        assert (state is not None) is trace
        if trace:
            assert nested is state and len(root.handlers) == 1
        output.stop_queued_logging(nested)
        root.info('stage-%s', index)
        access.info('access-%s', index)
        output.stop_queued_logging(state)
        assert (root.handlers, access.handlers, access.level, access.propagate, access.disabled) == before
    root.info('after-stop')
    assert [row[0] for row in root_sink.rows] == ['stage-0', 'stage-1', 'after-stop']
    assert [row[0] for row in access_sink.rows] == (['access-0', 'access-1'] if access_on else [])
    assert all((thread != producer) is trace for _, thread in root_sink.rows[:2])
    assert root_sink.rows[-1][1] == producer


def test_blocked_sink_does_not_block_loop_or_helper_trace_receiver_and_shutdown_drains(loggers):
    from app.services import windows_drag
    root, _ = loggers
    entered, release, receiver_done = threading.Event(), threading.Event(), threading.Event()
    sink = Sink()
    original_emit = sink.emit
    def emit(record):
        if record.getMessage() == 'block':
            entered.set()
            assert release.wait(5)
        original_emit(record)
    sink.emit = emit
    root.handlers = [sink]
    state = output.start_queued_logging()
    def receive_child():
        windows_drag.trace('child', [{'event':'ButtonChecked','at_ms':1234.5,'buttons':0}], request_id=17)
        windows_drag.trace('response', request_id=17)
        receiver_done.set()
    async def scenario():
        root.info('block')
        assert await asyncio.to_thread(entered.wait, 1)
        receiver = threading.Thread(target=receive_child)
        receiver.start()
        await asyncio.sleep(.01)
        assert receiver_done.is_set()  # The receiver can read the terminal result without sink progress.
        receiver.join(timeout=1)
        root.info('last')
        stopping = asyncio.create_task(asyncio.to_thread(output.stop_queued_logging, state))
        await asyncio.sleep(.01)
        assert not stopping.done() and sink.rows == []
        root.info('during-stop')
        release.set()
        await asyncio.wait_for(stopping, 2)
    try:
        asyncio.run(scenario())
    finally:
        release.set()
        output.stop_queued_logging(state)
    messages = [row[0] for row in sink.rows]
    assert messages[0] == 'block' and messages[-2:] == ['last', 'during-stop']
    assert len(messages) == 5 and 'request_id=17' in messages[2]


def test_queue_retains_occurrence_time_exception_field_and_redaction(loggers):
    root, _ = loggers
    records = []
    sink = Sink()
    sink.emit = lambda record: records.append(record)
    root.handlers = [sink]
    state = output.start_queued_logging()
    try:
        try:
            raise RuntimeError('fixture person@example.com Bearer abc.def')
        except RuntimeError:
            root.exception('m' * 3000, extra={'event_fields':{'token':'private'}})
    finally:
        output.stop_queued_logging(state)
    record = records[0]
    record.created = 1700000000.125
    payload = json.loads(JsonLineFormatter().format(record))
    assert payload['ts'] == datetime.fromtimestamp(record.created, timezone.utc).isoformat()
    assert 'truncated' in payload['message'] and 'Traceback' not in payload['message']
    assert 'Traceback' in payload['exception'] and 'RuntimeError' in payload['exception']
    assert 'person@example.com' not in payload['exception'] and 'abc.def' not in payload['exception']
    assert payload['token'] == '<redacted>'


def test_sink_error_does_not_kill_consumer_or_lose_subsequent_records(loggers, monkeypatch):
    root, _ = loggers
    sink = Sink()
    original_emit = sink.emit
    def emit(record):
        if record.getMessage() == 'bad':
            raise OSError('private-output-error')
        original_emit(record)
    sink.emit = emit
    root.handlers = [sink]
    errors = io.StringIO()
    monkeypatch.setattr(output.sys, 'stderr', errors)
    state = output.start_queued_logging()
    root.info('bad')
    root.info('good')
    output.stop_queued_logging(state)
    assert [row[0] for row in sink.rows] == ['good']
    assert errors.getvalue() == 'MV Hub log output failed\n'


def test_operational_handler_added_after_queue_start_is_wrapped_only_once(loggers, monkeypatch, tmp_path):
    root, _ = loggers
    root.handlers = []
    monkeypatch.setenv('CONTENT_HUB_LOG_DIR', str(tmp_path))
    state = output.start_queued_logging()
    try:
        path = output.configure_operational_logging()
        assert output.configure_operational_logging() == path
        assert len(root.handlers) == 1
        root.info('one')
    finally:
        output.stop_queued_logging(state)
    root.info('after')
    assert [json.loads(row)['message'] for row in path.read_text(encoding='utf-8').splitlines()] == ['one', 'after']
    assert len(root.handlers) == 1 and isinstance(root.handlers[0], logging.FileHandler)
    root.handlers[0].close()


def test_failed_consumer_start_keeps_original_outputs(loggers, monkeypatch):
    root, _ = loggers
    sink = Sink()
    root.handlers = [sink]
    def fail(_thread):
        raise RuntimeError('thread unavailable')
    monkeypatch.setattr(output.threading.Thread, 'start', fail)
    with pytest.raises(RuntimeError, match='thread unavailable'):
        output.start_queued_logging()
    assert root.handlers == [sink] and output._QUEUED_OUTPUT is None
    root.info('still-live')
    assert [row[0] for row in sink.rows] == ['still-live']
