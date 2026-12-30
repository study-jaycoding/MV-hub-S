"""KT 생성 큐 등록 — 한 번만 누르고, 모르면 다시 누르지 않는다. 가짜 KT 만 쓴다. 기록 docs/status/캔버스_KT노드_v2_2026-12-23.md"""

from __future__ import annotations

import json
import os
import threading
import time
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from app import active_account
from app.routers import kt as router_mod
from app.services import kt_catalog, kt_submit, kt_window
from test_kt_fill import SPEC as VIDEO
from test_kt_fill import SHOT, _png, api, fake_kt  # noqa: F401
from test_kt_image import I2I, MODEL, PAGE, SPEC, image_kt  # noqa: F401

ROUTE = "/api/generation-jobs/form"
SUBMIT_PAGE = PAGE.replace("papers.onchange", f"""q('#go').onclick = async () => {{
    if (mode === '30') confirm('비용 승인');
    if (mode === '31') return;
    if (mode !== '32') await fetch('/api/generation-jobs/rating-status');  // KT 는 이것을 먼저 물은 뒤 등록한다
    fetch('{ROUTE}', {{method: 'POST', body: '{{}}'}}); if (mode === '32') fetch('{ROUTE}', {{method: 'POST', body: '{{}}'}}); }}; papers.onchange""", 1)


def _job(number, **change):
    return {"id": number, "status": "queued", "shot_id": 1, "model_id": MODEL, "job_type": "image-to-image", "result_json": None, "result_version_ids": [], **change}


@pytest.fixture
def queue(image_kt, monkeypatch, tmp_path):  # noqa: F811
    """가짜 KT 큐 — 앞서 끝난 9번이 있고, 등록할 때마다 새 번호를 준다."""
    monkeypatch.setattr(kt_submit, "folder", lambda account: tmp_path / "attempts" / account)
    monkeypatch.setattr(kt_submit, "ANSWER_SECONDS", 4)
    jobs = image_kt.seen["api"]["/api/generation-jobs?limit=200"] = {"jobs": [], "recent_terminal_jobs": [_job(9, status="succeeded")]}
    state = SimpleNamespace(presses=0, jobs=jobs, answer=lambda number: (200, {"job": {"id": number, "shot_id": 1}}), arrive=lambda number: [_job(number)])

    def post(path):
        state.presses += 1
        number = 9 + state.presses
        jobs["jobs"] = [*jobs["jobs"], *state.arrive(number)]
        return state.answer(number)
    image_kt.seen.update(page=SUBMIT_PAGE, post=post)

    def submit(shot=1, again="", recheck=lambda: None, **change):
        values = {"url": f"{kt_window.KT_ORIGIN}/projects/{shot}/sequences/1/shots/1", "model": MODEL, "ratio": "16:9", "resolution": "1K", "format": "png",
                  "background": "auto", "prompt": "【Image 1】 노을", "image": _png(), **change}
        return kt_submit.submit(kt_window.KtImageFill(**values), "local", recheck, again, extra=("--headless=new",))
    state.submit = submit
    state.files = lambda: sorted((tmp_path / "attempts" / "local").glob("*.json"))
    return state


def test_registers_once_and_follows_only_its_own_job(queue):
    queue.arrive = lambda number: [_job(number + 50, shot_id=2), _job(number)]  # 같은 때 다른 사람의 작업도 들어온다
    first = queue.submit()
    assert (first["state"], first["job_id"], first["existing"], queue.presses) == ("accepted", 10, False, 1)
    # 같은 값은 몇 번을 눌러도, 허브를 다시 켜도 앞 기록을 돌려준다
    assert [queue.submit()[key] for key in ("id", "existing")] == [first["id"], True] and queue.presses == 1
    assert "노을" not in "".join(path.read_text("utf-8") for path in queue.files())
    # 완료는 그 번호의 결과가 확인될 때만
    assert kt_submit.look("local", first["id"])["state"] == "accepted"
    mine = next(job for job in queue.jobs["jobs"] if job["id"] == 10)
    mine.update(status="succeeded", result_json=[{"id": 5, "generation_params": {"generation_job_id": 9}}], result_version_ids=[5])
    assert kt_submit.look("local", first["id"])["state"] == "accepted"
    mine["result_json"][0]["generation_params"]["generation_job_id"] = 10
    for wrong in (dict(mine, result_version_ids=[True]), dict(mine, result_json=[{"id": True, "generation_params": {"generation_job_id": 10}}], result_version_ids=[True])):
        assert kt_submit._outcome(wrong, 10) is None
    assert kt_submit._outcome({"status": "succeeded", "result_json": {"id": 6, "generation_params": {"generation_job_id": True}}, "result_version_ids": [6]}, 1) is None
    assert kt_submit.look("local", first["id"])["state"] == "done"
    queue.jobs["jobs"] = []
    assert kt_submit.look("local", first["id"])["state"] == "done"  # 목록에서 밀려나도 남는다
    # 한 번 더는 앞 기록을 짚어 승인할 때만, 그 승인도 한 번만 통한다
    second = queue.submit(again=first["id"])
    assert (second["state"], second["existing"], queue.presses) == ("accepted", False, 2)
    assert queue.submit(again=first["id"])["id"] == second["id"] and queue.presses == 2
    assert queue.submit(prompt="【Image 1】 다른 글")["existing"] is False and queue.presses == 3


@pytest.mark.parametrize("case", ["no_answer", "refused", "not_json", "other_number", "old_number", "other_shot", "two_numbers", "late_list", "two_requests", "question", "nothing_sent"])
def test_unclear_answers_are_unknown_and_never_pressed_again(queue, case, monkeypatch):
    shot = {"question": 30, "nothing_sent": 31, "two_requests": 32}.get(case, 1)
    if case == "no_answer":
        queue.answer = lambda number: None
    elif case == "refused":
        queue.answer = lambda number: (500, {"id": number})
    elif case == "not_json":
        queue.answer = lambda number: (200, "ok")
    elif case == "other_number":
        queue.answer = lambda number: (200, {"id": number + 1})
    elif case == "old_number":
        queue.answer = lambda number: (200, {"id": 9})
    elif case == "other_shot":
        queue.arrive = lambda number: [_job(number, shot_id=2)]
    elif case == "two_numbers":
        queue.answer = lambda number: (200, {"id": number, "job": {"id": number + 1}})
    elif case == "late_list":  # 기다리는 시간이 지난 뒤에야 온 목록은 믿지 않는다
        real, calls = kt_submit._jobs, []

        def slow():
            calls.append(1)
            time.sleep(4.2 if len(calls) == 2 else 0)
            return real()
        monkeypatch.setattr(kt_submit, "_jobs", slow)
    first = queue.submit(shot)
    time.sleep(0.5)  # 두 번째 요청이 닿을 틈
    pressed = queue.presses
    assert (first["state"], first["existing"]) == ("unknown", False) and pressed == {"question": 0, "nothing_sent": 0, "two_requests": 2}.get(case, 1)
    for again in ("", first["id"]):  # '한 번 더'를 승인해도 접수를 모르면 누르지 않는다
        got = queue.submit(shot, again=again)
        assert (got["state"], got["existing"], got["id"]) == ("unknown", True, first["id"])
    assert queue.presses == pressed and kt_submit.look("local", first["id"])["state"] == "unknown"


def test_a_request_not_made_by_the_press_is_not_ours(queue, monkeypatch):
    real = kt_window._Tab.run
    ask = f"fetch('{ROUTE}', {{method: 'POST', body: '{{}}'}})"

    def run(self, body, **options):
        if "'pressed '" in body:
            self.send("Runtime.evaluate", expression=before)
            time.sleep(wait)
        return real(self, body, **options)
    monkeypatch.setattr(kt_window._Tab, "run", run)
    before = ask  # 누르기 전에 나간 요청 하나뿐이고, 누른 것은 아무것도 보내지 않았다
    for count, wait in enumerate((0.3, 0, 0), 1):
        assert queue.submit(31, prompt=f"글 {count}")["state"] == "unknown" and queue.presses == count
    before, wait = f"setTimeout(() => {ask}, 60)", 0  # 누른 뒤에 나갔지만 누름과 상관없는 요청 하나 — 시각만으로는 가릴 수 없다
    assert queue.submit(31, prompt="글 4")["state"] == "unknown" and queue.presses == 4
    # 확인하는 사이 나간 두 번째 요청 — 그때서야 첫 번호가 목록에 보인다
    before = f"setTimeout(() => {ask}, 1500)"
    queue.arrive = lambda number: [_job(14), _job(15)] if number == 15 else []
    assert queue.submit()["state"] == "unknown" and queue.presses == 6


def test_same_words_and_unknown_approval_cannot_open_a_second_press(queue):
    first = queue.submit(prompt="【Image 1】 첫째\r\n둘째", again="c" * 64 + "-7")  # 없는 기록을 짚어도 첫 번호다
    assert first["id"].endswith("-1") and queue.presses == 1
    again = kt_submit._fingerprint(kt_window.KtImageFill(url=f"{kt_window.KT_ORIGIN}/projects/1/sequences/1/shots/1", model=MODEL, ratio="16:9", resolution="1K", format="png",
                                                        background="auto", prompt="셋", image=_png())) + "-1"
    with pytest.raises(kt_window.KtFillError, match="못 찾음"):  # 아직 없는 자기 번호 — 통과시키면 같은 요청이 두 번 눌린다
        queue.submit(prompt="셋", again=again)
    assert queue.submit(prompt="【Image 1】 첫째\n둘째")["id"] == first["id"] and queue.presses == 1


def test_errors_after_pressing_do_not_say_not_sent(queue, monkeypatch):
    real_fill, real_run = kt_window.fill, kt_window._Tab.run

    def closing(*args, **more):
        real_fill(*args, **more)
        raise kt_window.KtFillError("창을 닫다 끊김")
    monkeypatch.setattr(kt_window, "fill", closing)
    assert queue.submit()["state"] == "accepted"
    monkeypatch.setattr(kt_window._Tab, "run", lambda self, body, **options: None if "'pressed '" in body else real_run(self, body, **options))
    assert queue.submit(prompt="다른 글")["state"] == "unknown" and len(queue.files()) == 2


def test_changes_before_pressing_leave_no_record(queue, monkeypatch):
    def other_account():
        raise HTTPException(409, "계정")
    with pytest.raises(HTTPException):
        queue.submit(recheck=other_account)
    turns = []

    def changed_while_reserving():
        turns.append(len(queue.files()))
        if len(turns) == 2:
            raise HTTPException(409, "계정")
    with pytest.raises(HTTPException):
        queue.submit(recheck=changed_while_reserving)
    assert turns == [0, 1] and queue.files() == []
    real = kt_window._Tab.run

    def touched(script):
        def run(self, body, **options):
            if "'pressed '" in body:
                self.send("Runtime.evaluate", expression=script)
            return real(self, body, **options)
        return run
    for script, reason in [("history.pushState(0, '', '/projects/1/sequences/1/shots/2')", "다른 화면"), ("state.background = 'opaque'; document.querySelectorAll('[data-key]').forEach(el => { el.value = state[el.dataset.key]; })", "화면이 바뀜"),
                           ("document.querySelector('.ref-images-grid').append(new Image())", "화면이 바뀜"), ("document.querySelector('#go').disabled = true", "단추를 누를 수 없음"),
                           ("document.querySelector('#go').textContent = '일괄 이미지 변환'", "단추를 누를 수 없음"),
                           ("document.querySelector('#go').hidden = true", "단추를 누를 수 없음"), ("document.querySelector('#body').hidden = true", "화면이 바뀜"), ("tabs.querySelector('[aria-selected=true]').setAttribute('aria-selected', 'false')", "화면이 바뀜")]:
        monkeypatch.setattr(kt_window._Tab, "run", touched(script))
        with pytest.raises(kt_window.KtFillError, match=reason):
            queue.submit()
    monkeypatch.setattr(kt_window._Tab, "run", real)
    assert queue.presses == 0 and queue.files() == []
    assert queue.submit()["state"] == "accepted" and queue.presses == 1  # 누르지 않은 것은 다시 할 수 있다


def test_two_windows_press_only_once(queue):
    got = []

    def go():
        try:
            got.append(queue.submit()["state"])
        except kt_window.KtBusy:
            got.append("busy")
    both = [threading.Thread(target=go) for _ in range(2)]
    [one.start() for one in both]
    [one.join() for one in both]
    assert queue.presses == 1 and sorted(got) in (["accepted", "busy"], ["accepted", "accepted"])

    # 다른 허브가 먼저 예약했다 — 누르기 직전에 알아본다
    def taken():
        path = queue.files()[0]
        path.with_name(kt_submit._fingerprint(other) + "-1.json").write_text('{"state": "submitting"}')
    other = kt_window.KtImageFill(url=f"{kt_window.KT_ORIGIN}/projects/1/sequences/1/shots/1", model=MODEL, ratio="16:9", resolution="1K", format="png", background="auto", prompt="둘", image=_png())
    late = queue.submit(prompt="둘", recheck=taken)
    assert (late["state"], late["existing"], queue.presses) == ("unknown", True, 1)


def _pages():
    ws = kt_window._connect(kt_window.profile_dir("", "local"))
    try:
        found = kt_window._Tab(ws, time.monotonic() + 5).send("Target.getTargets")["targetInfos"]
        return sorted(page["url"].rpartition("/projects/")[2] for page in found if page["type"] == "page")
    finally:
        ws.close()


def test_accepted_requests_share_one_tab(queue):
    for count, (shot, words) in enumerate([(1, "하나"), (2, "둘"), (1, "셋")], 1):
        queue.arrive = lambda number: [_job(number)]
        got = queue.submit(shot, prompt=words)
        assert (got["state"], got["existing"], queue.presses) == ("accepted", False, count)
        assert _pages() == ["about:blank"]


def test_only_our_own_accepted_tab_is_cleared(queue, monkeypatch):
    shot = "1/sequences/1/shots/1"
    values = dict(url=f"{kt_window.KT_ORIGIN}/projects/{shot}", model=MODEL, ratio="16:9", resolution="1K", format="png", background="auto", image=_png())
    kt_window.fill(kt_window.KtImageFill(**values, prompt="입력만"), "local", extra=("--headless=new",))
    assert _pages() == [shot]  # [KT 입력]으로 채운 탭
    assert queue.submit(prompt="하나")["state"] == "accepted" and _pages() == [shot, "about:blank"]
    answer, queue.answer = queue.answer, lambda number: None
    assert queue.submit(prompt="모름")["state"] == "unknown" and _pages() == [shot, shot]
    queue.answer, real = answer, kt_submit._accepted

    def then(happen):
        def accepted(tab, *args):
            job = real(tab, *args)
            happen(tab)
            return job
        monkeypatch.setattr(kt_submit, "_accepted", accepted)

    def click(tab):
        for kind in ("mousePressed", "mouseReleased"):
            tab.send("Input.dispatchMouseEvent", type=kind, x=1, y=1, button="left", clickCount=1)
    then(click)
    assert queue.submit(prompt="누름")["state"] == "accepted" and _pages() == [shot] * 3
    then(lambda tab: tab.send("Runtime.evaluate", expression="history.pushState(0, '', '/projects/1/sequences/1/shots/9')"))
    assert queue.submit(prompt="옮김")["state"] == "accepted" and _pages() == [shot] * 3 + [shot[:-1] + "9"]

    def wheel(tab):
        tab.send("Input.dispatchMouseEvent", type="mouseWheel", x=1, y=1, deltaX=0, deltaY=50)
        time.sleep(0.3)
    then(wheel)
    assert queue.submit(prompt="휠")["state"] == "accepted" and _pages() == [shot] * 4 + [shot[:-1] + "9"]
    then(lambda tab: None)
    holds = kt_window._holds

    def wheel_before(tab, want):  # 누르기 전 칸을 대조하는 사이
        wheel(tab)
        return holds(tab, want)
    monkeypatch.setattr(kt_window, "_holds", wheel_before)
    assert queue.submit(prompt="누르기 전 휠")["state"] == "accepted" and _pages() == [shot] * 5 + [shot[:-1] + "9"]
    monkeypatch.setattr(kt_window, "_holds", holds)

    def reload(tab):  # 같은 주소라도 새 문서면 누른 화면이 아니다
        tab.send("Page.reload")
        tab.until("ready", 5, lambda got: got == "")
        time.sleep(0.5)
    then(reload)
    assert queue.submit(prompt="새로 고침")["state"] == "accepted" and _pages() == [shot] * 6 + [shot[:-1] + "9"]


def test_two_hubs_never_take_the_same_blank_tab(queue):
    assert queue.submit()["state"] == "accepted" and _pages() == ["about:blank"]
    links = [kt_window._connect(kt_window.profile_dir("", "local")) for _ in range(2)]  # 허브 둘이 이동하기 전에 함께 잡는다
    try:
        one, two = [kt_window._Tab(ws, time.monotonic() + 5) for ws in links]
        kt_window._attach(one)
        one.send("Page.reload")  # 잡은 빈 탭을 사람이 새로 고쳐도 남이 못 잡는다
        time.sleep(0.5)
        kt_window._attach(two)
        assert _pages() == ["about:blank"] * 2
        assert not kt_window._claim(one, "0" * 32)  # 그사이 닫힌 탭
    finally:
        [ws.close() for ws in links]
    assert queue.submit(prompt="둘")["state"] == "accepted" and _pages() == ["about:blank"] * 3  # 남이 잡은 탭은 쓰지 않는다


def test_a_tab_that_cannot_be_cleared_does_not_change_the_result(queue, monkeypatch):
    def broken(tab):
        raise kt_window.KtFillError("끊김")
    monkeypatch.setattr(kt_window, "clear", broken)
    first = queue.submit()
    assert first["state"] == "accepted" and queue.submit()["id"] == first["id"] and queue.presses == 1


def test_clearing_cuts_a_browser_that_stopped_reading():
    cut = threading.Event()
    ws = SimpleNamespace(send=lambda raw: cut.wait(10), recv=lambda timeout: pytest.fail("끊긴 뒤에는 받지 않는다"),
                         socket=SimpleNamespace(shutdown=lambda how: cut.set()))
    start = time.monotonic()
    with pytest.raises(kt_window.KtFillError):  # 막힌 보내기는 끊어야 풀린다
        kt_window.clear(kt_window._Tab(ws, start + 300, SHOT))
    assert cut.is_set() and time.monotonic() - start < 6


def test_broken_or_interrupted_record_is_unknown_without_opening_a_window(monkeypatch, tmp_path):
    monkeypatch.setattr(kt_submit, "folder", lambda account: tmp_path)
    monkeypatch.setattr(kt_window, "fill", lambda *args, **more: pytest.fail("창을 열면 안 된다"))
    spec = kt_window.KtImageFill(url=SHOT, model=MODEL, ratio="16:9", resolution="1K", format="png", background="auto", prompt="가", image=b"x")
    path = tmp_path / f"{kt_submit._fingerprint(spec)}-1.json"
    for text in ('{"state": "submitting"}', "", "[]", '{"state": "accepted"}', '{"state": "accepted", "job_id": "9"}', '{"state": "accepted", "job_id": -1}'):
        path.write_text(text, "utf-8")
        assert kt_submit.submit(spec, "local", lambda: None, path.stem)["state"] == "unknown"
    assert kt_submit.look("local", "../" + path.stem) is None


# ── 라우터 ──
@pytest.fixture
def route(api, monkeypatch):  # noqa: F811
    calls = []
    monkeypatch.setenv("CONTENT_HUB_KT_SUBMIT", "1")
    monkeypatch.setattr(kt_submit, "os", SimpleNamespace(name="nt", environ=os.environ))
    monkeypatch.setattr(kt_catalog, "check", lambda *values: None)
    monkeypatch.setattr(kt_submit, "submit", lambda spec, account, recheck, again: calls.append((spec, account, recheck, again)) or {"id": "a", "state": "accepted"})
    return SimpleNamespace(calls=calls, post=lambda spec=SPEC, picture=True, **more: api.post(spec, path="/api/app-windows/kt-submit", image=("a", _png(), "image/png") if picture else None, **more))


def test_route_is_on_unless_the_hub_turns_it_off(route, monkeypatch):
    from app.routers import auth
    monkeypatch.setattr(auth.repo, "count_accounts", lambda: 1)
    monkeypatch.setenv("CONTENT_HUB_KT_SUBMIT", "0")
    assert route.post().status_code == 409 and route.calls == []
    assert "kt_submit_v1" not in auth.auth_config()["features"]
    monkeypatch.delenv("CONTENT_HUB_KT_SUBMIT")
    assert "kt_submit_v1" in auth.auth_config()["features"]
    assert route.post().json()["state"] == "accepted" and len(route.calls) == 1
    for module in (auth, router_mod._proxy):  # 윈도우에서 도는 팀 공유 서버
        monkeypatch.setattr(module, "is_shared_team_server", lambda: True)
    assert "kt_submit_v1" not in auth.auth_config()["features"]
    assert route.post().status_code == 409 and len(route.calls) == 1


def test_route_takes_only_this_pcs_requests(route, monkeypatch):
    assert route.post(client="192.168.1.50").status_code == 403
    assert route.post(headers={}).status_code == 409
    assert route.post(picture=False).status_code == 422
    assert route.post(again="../x").status_code == 422
    assert route.calls == []
    assert route.post(again="a" * 64 + "-1").json()["state"] == "accepted"
    assert route.post(VIDEO, picture=False).json()["state"] == "accepted"  # 영상은 글만으로도
    _spec, _account, recheck, again = route.calls[0]
    assert again == "a" * 64 + "-1"
    recheck()
    epoch = active_account.account_epoch()
    active_account.bump_account_epoch()  # A → 로그아웃 → A
    with pytest.raises(HTTPException):
        recheck()
    monkeypatch.setattr(active_account, "account_epoch", lambda: epoch)
    recheck()
    monkeypatch.setattr(router_mod, "_account", lambda request: ("other", None))
    with pytest.raises(HTTPException):
        recheck()


def test_route_says_not_sent_when_nothing_was_pressed(route, monkeypatch):
    def fail(*args):
        raise kt_window.KtFillError("까닭")
    monkeypatch.setattr(kt_submit, "submit", fail)
    assert route.post().json() == {"state": "failed", "note": "까닭"}

    def busy(*args):
        raise kt_window.KtBusy("바쁨")
    monkeypatch.setattr(kt_submit, "submit", busy)
    assert route.post().json() == {"state": "failed", "busy": True, "note": "바쁨"}


def test_attempt_route(api, monkeypatch, tmp_path):  # noqa: F811
    monkeypatch.setattr(kt_submit, "folder", lambda account: tmp_path)
    name = "b" * 64 + "-1"
    (tmp_path / f"{name}.json").write_text(json.dumps({"state": "done", "job_id": 3, "id": "남의 번호", "existing": False}), "utf-8")
    assert api.get(f"/api/app-windows/kt-attempts/{name}").json() == {"id": name, "existing": True, "state": "done", "job_id": 3}
    assert api.get(f"/api/app-windows/kt-attempts/{name}9").status_code == 404
    assert api.get(f"/api/app-windows/kt-attempts/{name}", client="192.168.1.50").status_code == 403
