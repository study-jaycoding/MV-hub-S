"""Seedance 보관함 — 로컬 가짜 KT에서만 등록과 재사용을 확인한다."""

import io
from dataclasses import replace
from email.parser import BytesParser
from types import SimpleNamespace
from urllib.parse import urlencode

import pytest
from PIL import Image

from app import active_account
from app.services import kt_library, kt_submit, kt_window
from test_kt_fill import PAGE, SPEC, api, fake_kt, _settled  # noqa: F401
from test_kt_models import SD2, _clip, _media, _pictures, queue  # noqa: F401

ROOT = "/api/seedance/asset-library"
MODELS = "/api/generate/models?category=image-to-video"


def _search(name, page=1):
    return ROOT + "/assets?" + urlencode(dict(project_name="sha", group_type="AIGC", group_ids="base",
                                             name=name, statuses="Active,Processing,Failed", page_number=page, page_size=30))


@pytest.fixture
def library(fake_kt, monkeypatch, tmp_path):
    monkeypatch.setattr(kt_submit, "folder", lambda _: tmp_path / "receipts")
    seen = fake_kt.seen
    data = seen["api"]
    images = _pictures()
    groups = [{"Id": "other", "Name": "other"}, {"Id": "base", "Name": "base"}]
    limits = {"extensions": ["png"], "max_bytes": 31457280}
    data[ROOT + "/status"] = {"asset_library_policy": {"default_project_name": "sha"}, "asset_upload_configured": True,
                             "asset_upload_constraints": {"Image": limits}}
    data[ROOT + "/groups?project_name=sha&group_type=AIGC&page_number=1&page_size=100"] = {"Items": groups, "TotalCount": 2}
    data[MODELS] = [{"id": model, "generation_constraints": {"max_reference_images": n}} for model, n in [(SPEC["model"], 30), (SD2, 9)]]
    assets, uploads = [], []
    for i, item in enumerate(images, 1):
        asset_id, name = f"id-{i}", "mvhub-" + item.sha256[:58]
        asset = dict(Id=asset_id, AssetType="Image", ProjectName="sha", GroupId="base", Name=name, Status="Active")
        assets.append(asset)
        data[_search(name)] = {"Items": [], "TotalCount": 0}
        data[f"{ROOT}/assets/{asset_id}?project_name=sha"] = asset
        data[f"{ROOT}/assets/{asset_id}/annotation-media?project_name=sha"] = item.file.getvalue()
    fake = SimpleNamespace(data=data, assets=assets, uploads=uploads, groups=groups, limits=limits, images=images,
                           spec=fake_kt.spec(image=None, media=images), reply=lambda n: (200, {"Id": f"id-{n}"}))

    def upload(content_type, raw):
        message = BytesParser().parsebytes(f"Content-Type: {content_type}\r\n\r\n".encode() + raw)
        uploads.append({part.get_param("name", header="content-disposition"): part.get_payload(decode=True)
                        for part in message.get_payload()})

    seen.update(upload=upload, post=lambda path: fake.reply(len(uploads)))
    return fake


def test_upload_fields_and_reuse_in_card_order(library):
    def check():
        assert not kt_window.busy()

    got = kt_library.prepare(library.spec, check)
    assert got == kt_window.Library("sha", "base", ("id-1", "id-2"))
    for item, fields, asset in zip(library.images, library.uploads, library.assets, strict=True):
        assert fields == dict(file=item.file.getvalue(), group_id=b"base", project_name=b"sha", asset_type=b"Image",
                              name=asset["Name"].encode(), moderation_strategy=b"Skip")
        library.data[_search(asset["Name"])] = {"Items": [dict(asset, GroupId="other")], "TotalCount": 2}
        library.data[_search(asset["Name"], 2)] = {"Items": [asset], "TotalCount": 2}
    reverse = replace(library.spec, media=library.images[::-1])
    assert kt_library.prepare(reverse, check).ids == ("id-2", "id-1")
    assert len(library.uploads) == 2 and kt_submit._fingerprint(reverse) != kt_submit._fingerprint(library.spec)


def test_same_name_different_bytes_or_archived_is_not_used(library):
    for asset in library.assets:
        other = dict(asset, Id="stranger-" + asset["Id"], URL="https://example.invalid/not-used")
        path = ROOT + "/assets/" + other["Id"]
        library.data[path + "?project_name=sha"] = other
        library.data[path + "/annotation-media?project_name=sha"] = b"different"
        items = [dict(asset, IsArchived=True), dict(asset, ProjectName="x"), dict(asset, AssetType="Video"), other]
        library.data[_search(asset["Name"])] = {"Items": items, "TotalCount": len(items)}
    assert kt_library.prepare(library.spec, lambda: None).ids == ("id-1", "id-2")
    assert len(library.uploads) == 2


@pytest.mark.parametrize("change", [
    {"Status": "Failed"}, {"Status": "new"}, {"Name": "other"}, {"GroupId": "other"},
    {"ProjectName": "other"}, {"Id": "wrong"}, {"AssetType": "Video"}, {"ArchivedAt": 1},
])
def test_bad_second_asset_never_opens_window(api, library, change):
    library.assets[1].update(change)
    reply = api.post({**SPEC, "media": ["image", "image"]}, media=[("a.png", m.file.getvalue()) for m in library.images])
    assert reply.status_code == 502 and "이미지 2" in reply.json()["detail"]
    assert len(library.uploads) == 2 and not api.calls


@pytest.mark.parametrize("reply", [(500, {}), (200, {}), (200, {"Id": "../x"}), (200, {"Asset": {"Id": "x"}}), (200, [])])
def test_upload_failure_or_unexpected_response_stops(library, reply):
    library.reply = lambda n: reply
    with pytest.raises(kt_window.KtFillError, match="이미지 1"):
        kt_library.prepare(library.spec, lambda: None)
    assert len(library.uploads) == 1


def test_processing_waits_or_times_out(library, monkeypatch):
    library.assets[0]["Status"] = "Processing"
    monkeypatch.setattr(kt_library, "time", SimpleNamespace(monotonic=lambda: 0, sleep=lambda _: library.assets[0].update(Status="Active")))
    assert kt_library.prepare(library.spec, lambda: None).ids == ("id-1", "id-2")
    library.uploads.clear()
    library.assets[0]["Status"] = "Processing"
    clock = SimpleNamespace(now=0)
    monkeypatch.setattr(kt_library, "time", SimpleNamespace(monotonic=lambda: clock.now, sleep=lambda _: setattr(clock, "now", 301)))
    with pytest.raises(kt_window.KtFillError, match="이미지 1.*시간 초과"):
        kt_library.prepare(library.spec, lambda: None)


def test_bad_target_limits_duplicate_and_busy_stop_before_upload(library):
    with pytest.raises(kt_window.KtFillError, match="같은 이미지"):
        kt_library.prepare(replace(library.spec, media=library.images[:1] * 2), lambda: None)
    with kt_library._lock, pytest.raises(kt_window.KtBusy):
        kt_library.prepare(library.spec, lambda: None)
    policy = library.data[ROOT + "/status"]["asset_library_policy"]
    policy.update(mode="restricted", groups=[])
    with pytest.raises(kt_window.KtFillError, match="올릴 수 없음"):
        kt_library.prepare(library.spec, lambda: None)
    library.groups[1].update(Name="second", Id="second")
    with pytest.raises(kt_window.KtFillError, match="base"):
        kt_library.prepare(library.spec, lambda: None)
    library.limits["max_bytes"] = 1
    with pytest.raises(kt_window.KtFillError, match="크기"):
        kt_library.prepare(library.spec, lambda: None)
    library.data[ROOT + "/status"] = []
    with pytest.raises(kt_window.KtFillError, match="응답"):
        kt_library.prepare(library.spec, lambda: None)
    assert not library.uploads


def test_account_change_during_upload_stops_before_next(api, library):
    def switch(n):
        active_account.bump_account_epoch()
        return 200, {"Id": f"id-{n}"}
    library.reply = switch
    reply = api.post({**SPEC, "media": ["image", "image"]}, media=[("a.png", m.file.getvalue()) for m in library.images])
    assert reply.status_code == 409 and len(library.uploads) == 1 and not api.calls


@pytest.mark.parametrize("model,limit", [(SD2, 9), (SPEC["model"], 30)])
def test_route_accepts_limit_and_checks_kt_before_upload(api, library, monkeypatch, model, limit):
    files = []
    for i in range(limit):
        out = io.BytesIO()
        Image.new("RGB", (8, 8), (i, 0, 0)).save(out, "PNG")
        files.append(("a.png", out.getvalue()))
    spec = {**SPEC, "model": model, "media": ["image"] * limit}
    library.data[MODELS] = [{"id": model, "generation_constraints": {"max_reference_images": limit - 1}}]
    assert api.post(spec, media=files).status_code == 502 and not library.uploads
    library.data[MODELS][0]["generation_constraints"]["max_reference_images"] = limit
    monkeypatch.setattr(kt_library, "prepare", lambda spec, check: len(spec.media))
    monkeypatch.setattr(kt_window, "fill", lambda *args, library, then: api.calls.append(library))
    assert api.post(spec, media=files).status_code == 200 and api.calls == [limit]
    assert api.post({**spec, "image_role": "first_frame", "ratio": "adaptive"}, media=files).status_code == 422
    monkeypatch.setattr(kt_library, "MAX_IMAGE", 10)
    assert api.post(spec, media=files).status_code == 413


def test_existing_or_late_receipt_prevents_repeated_upload_or_press(library, monkeypatch, tmp_path):
    monkeypatch.setattr(kt_submit, "folder", lambda _: tmp_path)
    monkeypatch.setattr(kt_window, "fill", lambda *a, **kw: pytest.fail("창을 열면 안 됨"))
    path = tmp_path / (kt_submit._fingerprint(library.spec) + "-1.json")

    def taken():
        if len(library.uploads) == 2:
            path.write_text('{"state":"accepted","job_id":7}', encoding="utf-8")

    assert kt_submit.submit(library.spec, "local", taken)["existing"]
    library.data[MODELS] = []
    assert kt_submit.submit(library.spec, "local", lambda: None)["job_id"] == 7
    assert len(library.uploads) == 2


def test_fill_also_refuses_already_submitted_values(api, library):
    spec = replace(library.spec, **SPEC)
    folder = kt_submit.folder("local")
    folder.mkdir()
    (folder / (kt_submit._fingerprint(spec) + "-1.json")).write_text('{"state":"accepted","job_id":7}', encoding="utf-8")
    reply = api.post({**SPEC, "media": ["image", "image"]}, media=[("x.png", m.file.getvalue()) for m in library.images])
    assert reply.status_code == 502 and "이미 보낸" in reply.json()["detail"]
    assert not library.uploads and not api.calls


def test_library_changed_after_fill_or_submit_stops(api, library, monkeypatch):
    monkeypatch.setenv("CONTENT_HUB_KT_SUBMIT", "1")
    monkeypatch.setattr(kt_submit, "_jobs", lambda: [])
    monkeypatch.setattr(kt_submit, "_asked", lambda _: {})
    clicks = []
    tab = SimpleNamespace(send=lambda *a, **kw: None, left=lambda: 150, page="", run=lambda code: clicks.append(code))

    def fill(spec, account, *, then, library, **kwargs):
        assert library.ids == ("id-1", "id-2")
        data[ROOT + "/assets/id-2?project_name=sha"]["Status"] = "Failed"
        then(tab, {})

    data = library.data
    monkeypatch.setattr(kt_window, "fill", fill)
    for path in ("kt-fill", "kt-submit"):
        library.uploads.clear()
        library.assets[1]["Status"] = "Active"
        reply = api.post({**SPEC, "media": ["image", "image"]}, path="/api/app-windows/" + path,
                         media=[("x.png", m.file.getvalue()) for m in library.images])
        assert "이미지 2" in reply.text and "상태가 바뀜" in reply.text
        assert not clicks and not list(kt_submit.folder("local").glob("*.json"))


def test_submit_once_and_reuse_without_window_on_retry(api, library, monkeypatch):
    monkeypatch.setenv("CONTENT_HUB_KT_SUBMIT", "1")
    monkeypatch.setattr(kt_submit, "_jobs", lambda: [])
    monkeypatch.setattr(kt_submit, "_asked", lambda _: {})
    monkeypatch.setattr(kt_submit, "_accepted", lambda *_: 7)
    clicks = []
    tab = SimpleNamespace(send=lambda *a, **kw: None, left=lambda: 150, page="", run=lambda code: clicks.append(code) or "pressed 1")
    monkeypatch.setattr(kt_window, "fill", lambda *args, then, **kw: then(tab, {}))

    def send():
        return api.post({**SPEC, "media": ["image", "image"]}, path="/api/app-windows/kt-submit",
                        media=[("x.png", m.file.getvalue()) for m in library.images]).json()

    models = library.data.pop(MODELS)
    library.data[MODELS] = [{"id": SPEC["model"]}]
    assert send()["state"] == "failed" and not library.uploads
    library.data[MODELS] = models
    first = send()
    assert first["state"] == "accepted"
    library.data.clear()
    assert send() == {**first, "existing": True}
    assert len(library.uploads) == 2 and len(clicks) == 1


LIBRARY_PAGE = PAGE + """<script>
body.insertAdjacentHTML('beforeend', `<div class="seedance-model-row"><div class="form-group"><label class="form-label">Asset Project</label><select><option>sha</option></select></div></div>
  <div class="seedance-reference-list"></div><div class="seedance-manual-asset"><select aria-label="Asset 타입"><option>Video</option><option>Image</option></select>
  <input aria-label="Asset ID"><button type=button aria-label="Asset ID 추가">+</button></div>`);
state.assets = [];
const manual = document.querySelector('.seedance-manual-asset'), list = document.querySelector('.seedance-reference-list');
manual.querySelector('button').onclick = () => {
  const id = manual.querySelector('input').value;
  if (!id || manual.querySelector('select').value !== 'Image' || state.assets.includes(id)) return;
  state.assets.push(id);
  list.insertAdjacentHTML('beforeend', `<div class="seedance-reference-row available">
    <button type=button class="seedance-reference-token">【Image ${state.assets.length}】</button>
    <div class="seedance-reference-name"><button class="seedance-reference-name-button">${id}</button><span>${id}</span></div>
    <select aria-label="${id} 역할"><option>reference_image</option><option>first_frame</option></select></div>`);
  manual.querySelector('input').value = '';
};
go.onclick = async () => { report('generate'); await fetch('/api/generation-jobs/rating-status'); fetch('/api/generation-jobs/form', {method: 'POST', body: '{}'}); };
</script>"""


@pytest.mark.parametrize("model,video", [(SD2, False), (SPEC["model"], True)])
def test_browser_library_and_mixed_video(queue, library, model, video):
    queue.seen["page"] = LIBRARY_PAGE
    for asset in library.assets:
        library.data[_search(asset["Name"])] = {"Items": [asset], "TotalCount": 1}
    media = library.images[::-1] + ((_media("video", _clip()),) if video else ())
    spec = queue.spec(41, model=model, image=None, media=media, prompt="【Image 2】 【Image 1】" + (" 【Video 1】" if video else ""))
    assert queue.submit(spec, "image-to-video")["state"] == "accepted"
    assert _settled(queue, prompt=spec.prompt)["assets"] == ["id-2", "id-1"]
    assert queue.seen["generate"] == 1 and not library.uploads


@pytest.mark.parametrize("change", [
    "row.remove()", "list.append(row.cloneNode(true))", "list.append(row)",
    "row.querySelector('span').textContent = 'other'", "row.querySelector('.seedance-reference-name-button').textContent = 'other'",
    "row.querySelector('.seedance-reference-token').textContent = '【Image 2】'",
    "row.querySelector('select').value = 'first_frame'", "row.className = 'seedance-reference-row checking'",
    "document.querySelector('.seedance-model-row select').value = ''",
])
def test_browser_changed_row_before_press_is_rejected(queue, library, monkeypatch, change):
    queue.seen["page"] = LIBRARY_PAGE
    for asset in library.assets:
        library.data[_search(asset["Name"])] = {"Items": [asset], "TotalCount": 1}
    real = kt_submit._press_code

    def changed(tab, spec, want):
        tab.run("(() => { const row = list.firstElementChild; " + change + "; })()")
        return real(tab, spec, want)

    monkeypatch.setattr(kt_submit, "_press_code", changed)
    with pytest.raises(kt_window.KtFillError, match="누르기 직전"):
        queue.submit(queue.spec(image=None, media=library.images), "image-to-video")
    assert queue.seen["generate"] == 0 and not queue.jobs["jobs"]
