"""Run the console loop without Tk, PowerShell, a server, or a real clock."""
import sys
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

TOOLS = Path(__file__).resolve().parents[2] / 'tools'
if str(TOOLS) not in sys.path:
    sys.path.insert(0, str(TOOLS))

pytestmark = pytest.mark.skipif(sys.platform != 'win32', reason='Windows server console')
if sys.platform == 'win32':
    from server_console import actions, install, jobs, names, status, ui


@pytest.fixture
def console(monkeypatch, tmp_path):
    fake = SimpleNamespace(now=0, tasks=[], addresses=[], statuses=[], ticks={}, end=10,
                           server='Running', backup='Ready', fail_address=False, ready=status.Ready(200, {'status': 'ready'}, ''))

    def runner(argv, timeout):
        assert timeout == 30
        if 'Get-NetIPAddress' in argv[-1]:
            fake.addresses.append(fake.now)
            return (1, '') if fake.fail_address else (0, 'NIC\tLAN\t192.0.2.1\nDONE')
        assert 'Get-ScheduledTask' in argv[-1]
        fake.tasks.append(fake.now)
        if fake.server is None:
            return 1, ''
        states = {names.TASK_SERVER: fake.server, names.TASK_BACKUP: fake.backup}
        return 0, ''.join(f'TASK\t{name}\t{states.get(name, "Ready")}\t\n' for name in names.TASKS) + 'DONE'

    def collect(inst, tasks, match):
        return SimpleNamespace(server=status.classify_server(fake.ready, tasks, []), ready=fake.ready,
                               traces=[], tasks=tasks, task_match=match)

    def tick(delay):
        assert delay == 1
        fake.now += 1
        if fake.now in fake.ticks:
            fake.ticks[fake.now]()

    def put(message):
        if message[0] == 'status':
            fake.statuses.append((fake.now, message[1].server))
        return True

    monkeypatch.setattr(ui, 'time', SimpleNamespace(monotonic=lambda: fake.now))
    monkeypatch.setattr(ui, '_log_ui_error', pytest.fail)
    monkeypatch.setattr(ui.App, '_build', lambda self: None)
    monkeypatch.setattr(ui.server_api, 'bind', Mock())
    monkeypatch.setattr(install, 'default_runner', lambda inst: runner)
    monkeypatch.setattr(jobs, 'unresolved_jobs', lambda inst: [])
    monkeypatch.setattr(jobs, 'recent_jobs', lambda *args: [])
    monkeypatch.setattr(status, 'collect_status', collect)
    monkeypatch.setattr(ui.logs, 'LogHub', lambda inst: Mock(hidden=0, poll=Mock(return_value=[])))
    app = ui.App(None, SimpleNamespace(root=tmp_path, problems=()), autostart=False)
    app.stop = SimpleNamespace(is_set=lambda: fake.now >= fake.end, wait=tick)
    app._activity_step = app._presence_step = Mock(return_value=0)
    app._put = put
    app._area_note = app._show_area = app._show_power = Mock()
    app.pages = {key: Mock() for key in ('address', 'power', 'move')}
    app.nav_items = {key: Mock() for key in app.pages}
    monkeypatch.setattr(ui.moves, 'view', lambda inst: {})
    monkeypatch.setattr(ui.backup, 'recent_sets', lambda inst: [])
    monkeypatch.setattr(ui.backup, 'read_view', lambda *args: {})
    monkeypatch.setattr(ui.release, 'read_view', lambda *args: {})
    for name in ('release_source', 'read_state', 'read_location', 'scratch_dir'):
        monkeypatch.setattr(ui.release, name, Mock())
    fake.app = app
    return fake


def test_healthy_idle_600_seconds(console):
    console.end = 601
    console.app._worker()
    assert console.tasks == console.addresses == [0, 120, 240, 360, 480, 600]
    assert [t for t, _ in console.statuses] == list(range(0, 601, 5))
    assert console.app.hub.poll.call_count == 601


@pytest.mark.parametrize('failure', ['none', 'one_error'])
def test_failure_cadence_then_recovery(console, failure):
    if failure == 'none':
        console.server = None
    else:
        console.backup = 'Error'
    console.fail_address = True
    console.ticks[21] = lambda: vars(console).update(server='Ready', backup='Ready', fail_address=False)
    console.end = 181
    console.app._worker()
    assert console.tasks == [0, 20, 40, 160]
    assert console.addresses == [0, 60, 180]


@pytest.mark.parametrize('error,expected', [('refused', 'stopped'), ('timeout', 'no_answer')])
def test_unhealthy_refreshes_before_display_and_every_20_seconds(console, error, expected):
    console.ticks[3] = lambda: vars(console).update(server='Ready', ready=status.Ready(None, None, error))
    console.end = 46
    console.app._worker()
    assert console.tasks == [0, 5, 25, 45]
    assert console.statuses[1] == (5, expected)


def test_page_entry_and_requests_during_query_coalesce(console):
    app = console.app
    runner = app.runner

    def request_again(argv, timeout):
        if console.now == 2:
            for _ in range(10):
                app.show('move')
        return runner(argv, timeout)

    app.runner = request_again
    console.ticks = {2: lambda: app.show('move'), 5: lambda: app.show('power'), 8: lambda: app.show('address')}
    app._worker()
    assert console.tasks == [0, 2, 3, 5]
    assert console.addresses == [0, 2, 3, 8]


@pytest.mark.parametrize('result,code', [('finished', 0), ('finished', 1), ('check_needed', None),
                                         ('refused', None), ('runner_error', None)])
def test_job_completion_refreshes_next_loop(console, result, code):
    app = console.app
    state = dict(kind='server-autostart', status=result, exit_code=code)
    console.ticks[1] = lambda: app._on_area_job('power', {'status': 'running'}, '')
    console.ticks[2] = lambda: app._on_area_job('power', state, '')
    console.ticks[4] = lambda: app._on_area_job('move', {**state, 'kind': 'move-out'}, '')
    app.step_bars = app.step_labels = []
    app.result_label = app.ack_button = app._set_start_buttons = Mock()
    app.job_id = 'job'
    console.ticks[6] = console.ticks[7] = lambda: app._show_job(app.job_view, [], {**state, 'kind': 'git-update'})
    app._worker()
    assert console.tasks == [0, 2, 4, 6]


def test_plans_read_fresh_data_without_overlapping_display(console, monkeypatch):
    app = console.app
    monkeypatch.setattr(jobs, 'unresolved_jobs_or_repair', lambda *args: [])
    monkeypatch.setattr(status, 'update_traces', lambda inst: [])
    monkeypatch.setattr(install, 'untrusted_writers', lambda *args: [])
    power = Mock()
    move = Mock()
    update = Mock(return_value=actions.Refusal(('test',)))
    monkeypatch.setattr(actions, 'plan_autostart', power)
    monkeypatch.setattr(actions, 'plan_move', move)
    monkeypatch.setattr(actions, 'plan_git_update', update)
    runner = app.runner
    started = threading.Event()
    release = threading.Event()

    def blocked(argv, timeout):
        assert app._task_lock.locked()
        result = runner(argv, timeout)
        if not started.is_set():
            started.set()
            assert release.wait(3)
        return result

    app.runner = blocked
    with ThreadPoolExecutor(2) as pool:
        display = pool.submit(app._refresh_tasks)
        assert started.wait(2)
        console.server = 'Missing'
        plan = pool.submit(app._power_plan_worker, 'server-autostart')
        release.set()
        display.result(timeout=3)
        plan.result(timeout=3)
    app._move_plan_worker('move-out', None)
    app._plan_worker()
    assert len(console.tasks) == 4
    assert app.tasks[names.TASK_SERVER]['state'] == 'Running'
    assert power.call_args.args[1][names.TASK_SERVER]['state'] == 'Missing'
    assert move.call_args.args[2][names.TASK_SERVER]['state'] == 'Missing'
    assert update.call_args.args[1] == 'missing'


def test_address_notice_reads_current_revision_without_display_cache(console, monkeypatch):
    app = console.app
    app.address_view = {'location': {'ok': True, 'announcement': {'revision': 1}}}
    monkeypatch.setattr(jobs, 'unresolved_jobs_or_repair', lambda *args: [])
    ui.release.release_source.return_value = 'fake'
    ui.release.read_location.return_value = {'ok': True, 'announcement': {'revision': 2}}
    app._address_plan_worker('http://192.0.2.1:9000', 'test')
    plan = app.queue.get_nowait()[2]
    assert isinstance(plan, actions.Plan), plan
    assert plan.params['revision_seen'] == 2
    ui.release.read_location.assert_called_once()
