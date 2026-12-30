"""Seedance 보관함 — 로컬 가짜 KT에서만 등록과 재사용을 확인한다."""

import io
import json
from dataclasses import replace
from email.parser import BytesParser
from types import SimpleNamespace
from urllib.parse import urlencode

import pytest
from PIL import Image

from app import active_account, db
from app.services import kt_catalog, kt_library, kt_submit, kt_window
from test_kt_fill import PAGE, SPEC, api, fake_kt, _settled  # noqa: F401
from test_kt_models import SD2, _clip, _media, queue  # noqa: F401

ROOT = "/api/seedance/asset-library"
MODELS = "/api/generate/models?category=image-to-video"


def _search(page=1):
    return ROOT + "/assets?" + urlencode(dict(project_name="sha", group_type="AIGC", group_ids="base",
                                             statuses="Active,Processing,Failed", page_number=page, page_size=30))


def _picture(size, color="red"):
    out = io.BytesIO()
    Image.new("P", size, color).save(out, "PNG")
    return _media("image", out.getvalue())


@pytest.fixture
def library(fake_kt, monkeypatch, tmp_path):
    monkeypatch.setattr(kt_submit, "folder", lambda _: tmp_path / "receipts")
    sleeps = []
    monkeypatch.setattr(kt_library, "time", SimpleNamespace(monotonic=lambda: sum(sleeps), sleep=sleeps.append))
    seen = fake_kt.seen
    data = seen["api"]
    images = (_picture((300, 300)), _picture((600, 400), "blue"))
    groups = [{"Id": "other", "Name": "other"}, {"Id": "base", "Name": "base"}]
    limits = {"extensions": [".png"], "max_mb": 30}
    data[ROOT + "/status"] = {"asset_library_policy": {"default_project_name": "sha", "mode": "all"}, "asset_upload_configured": True,
                             "asset_upload_constraints": {"Image": limits, "Video": {"extensions": [".mp4", ".mov"], "max_mb": 200}}}
    data[ROOT + "/groups?project_name=sha&group_type=AIGC&page_number=1&page_size=100"] = {"Items": groups, "TotalCount": 2}
    data[MODELS] = [{"id": model, "generation_constraints": {"max_reference_images": n}} for model, n in [(SPEC["model"], 30), (SD2, 9)]]
    assets, uploads, originals = [], [], {}
    data[_search()] = {"Items": [], "TotalCount": 0}

    def add(asset, raw):
        key = asset["Id"]
        data[f"{ROOT}/assets/{key}?project_name=sha"] = asset
        originals[key] = raw
        data[f"{ROOT}/prepared-downloads/file_{key}"] = raw

    def listing(*items):
        data[_search()] = {"Items": list(items), "TotalCount": len(items)}

    for i, item in enumerate(images, 1):
        asset = dict(Id=f"id-{i}", AssetType="Image", ProjectName="sha", GroupId="base", Name="mvhub-" + item.sha256[:58],
                     Status="Active", CreateTime=f"2026-12-30T01:00:0{i}Z", UpdateTime="2026-12-30T02:00:00Z")
        assets.append(asset)
        add(asset, item.file.getvalue())
    fake = SimpleNamespace(data=data, assets=assets, uploads=uploads, groups=groups, limits=limits, images=images,
                           add=add, listing=listing, originals=originals, prepared=[], downloads=[], deleted=[], sleeps=sleeps,
                           spec=fake_kt.spec(image=None, media=images), reply=lambda n: (200, {"Id": f"id-{n}"}))

    def prepare(key):
        fake.prepared.append(key)
        raw = originals.get(key)
        if callable(raw):
            raw = raw()
        if raw is None:
            return b'{"phase":"failed","message":"missing"}\n'
        lines = [dict(phase="checking"), dict(phase="preparing", total_bytes=None), dict(phase="preparing", total_bytes=len(raw)),
                 dict(phase="ready", download_id="file_" + key, size_bytes=len(raw))]
        return b"".join(json.dumps(line).encode() + b"\n" for line in lines)

    def upload(content_type, raw):
        message = BytesParser().parsebytes(f"Content-Type: {content_type}\r\n\r\n".encode() + raw)
        uploads.append({part.get_param("name", header="content-disposition"): part.get_payload(decode=True)
                        for part in message.get_payload()})

        return fake.reply(len(uploads))

    seen.update(upload=upload, prepare=prepare, downloads=fake.downloads, deleted=fake.deleted)
    return fake


def test_upload_fields_and_reuse_in_card_order(library):
    def check():
        assert not kt_window.busy()

    got = kt_library.prepare(library.spec, check)
    assert got == kt_window.Library("sha", "base", ("id-1", "id-2"))
    for item, fields, asset in zip(library.images, library.uploads, library.assets, strict=True):
        assert fields == dict(file=item.file.getvalue(), group_id=b"base", project_name=b"sha", asset_type=b"Image",
                              name=asset["Name"].encode(), moderation_strategy=b"Skip")
    library.data[_search()] = {"Items": [dict(asset, Id="other", GroupId="other")], "TotalCount": 3}
    library.data[_search(2)] = {"Items": library.assets, "TotalCount": 3}
    reverse = replace(library.spec, media=library.images[::-1])
    assert kt_library.prepare(reverse, check).ids == ("id-2", "id-1")
    assert len(library.uploads) == 2 and kt_submit._fingerprint(reverse) != kt_submit._fingerprint(library.spec)


def test_same_name_different_bytes_or_archived_is_not_used(library):
    asset = library.assets[0]
    other = dict(asset, Id="stranger", URL="https://example.invalid/not-used")
    library.add(other, b"x" * len(library.originals["id-1"]))
    library.listing(dict(asset, Id="gone", IsArchived=True), dict(asset, Id="wrong", ProjectName="x"),
                    dict(asset, Id="clip", AssetType="Video"), dict(asset, Id="old", Status="Failed"), other)
    assert kt_library.prepare(library.spec, lambda: None).ids == ("id-1", "id-2")
    assert len(library.uploads) == 2


@pytest.mark.parametrize("change", [
    {"Status": "Failed"}, {"Status": "new"}, {"GroupId": "other"},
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


def test_lost_upload_reply_reuses_video_by_content(library, monkeypatch):
    clip = _clip()
    spec = replace(library.spec, media=(_media("video", clip),))
    video = dict(library.assets[0], Id="clip", AssetType="Video", Name="movie")
    real = kt_catalog._opener.open
    timeouts = []

    def read(request, **kwargs):
        if not isinstance(request, str) and request.full_url.endswith("/assets/upload"):
            timeouts.append(kwargs["timeout"])
        return real(request, **kwargs)

    def lost_reply(n):
        library.add(video, library.uploads[0]["file"])
        library.listing(video)

    monkeypatch.setattr(kt_catalog._opener, "open", read)
    library.reply = lost_reply
    with pytest.raises(kt_window.KtFillError, match="영상 1 · KT 보관함 올리기 실패"):
        kt_library.prepare(spec, lambda: library.sleeps.append(1))
    assert timeouts == [kt_library.SECONDS - sum(library.sleeps)]
    assert kt_library.prepare(spec, lambda: None).ids == ("clip",)
    assert len(library.uploads) == 1 and library.downloads == ["file_clip"]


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
    with pytest.raises(kt_window.KtFillError, match="보관함을 고를 수 없음"):
        kt_library.prepare(library.spec, lambda: None)
    library.limits["max_mb"] = 1
    library.images[1].file.seek(1024 * 1024)
    library.images[1].file.write(b"x")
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
        Image.new("RGB", (300, 300), (i, 0, 0)).save(out, "PNG")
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


@pytest.mark.parametrize("failure", [502, 302, TimeoutError, OSError])
def test_failed_original_read_allows_new_id_without_caching(library, monkeypatch, failure):
    real = kt_catalog._opener.open

    def read(request, **kwargs):
        if isinstance(request, str) and "/prepared-downloads/" in request and failure in (TimeoutError, OSError):
            raise failure()
        return real(request, **kwargs)

    monkeypatch.setattr(kt_catalog._opener, "open", read)
    for key in ("id-1", "id-2"):
        library.data[f"{ROOT}/prepared-downloads/file_{key}"] = (failure, "/api/redirect" if failure == 302 else "")
    library.data["/api/redirect"] = b"different"
    assert kt_library.prepare(library.spec, lambda: None).ids == ("id-1", "id-2")
    assert len(library.uploads) == 2 and not kt_library._cache_path().exists()


def test_original_timeout_cannot_extend_total_deadline(library, monkeypatch):
    first = library.assets[0]
    library.listing(first)
    clock = SimpleNamespace(now=0)
    monkeypatch.setattr(kt_library, "time", SimpleNamespace(monotonic=lambda: clock.now))
    real = kt_catalog._opener.open

    def read(request, **kwargs):
        if isinstance(request, str) and "/prepared-downloads/" in request:
            clock.now = kt_library.SECONDS
            raise TimeoutError()
        return real(request, **kwargs)

    monkeypatch.setattr(kt_catalog._opener, "open", read)
    with pytest.raises(kt_window.KtFillError, match="시간 초과"):
        kt_library.prepare(library.spec, lambda: None)
    assert not library.uploads


def test_new_asset_must_match_returned_bytes(library):
    library.originals["id-2"] = library.images[0].file.getvalue()
    with pytest.raises(kt_window.KtFillError, match="이미지 2 · KT 보관함 파일이 다름"):
        kt_library.prepare(library.spec, lambda: None)
    assert len(library.uploads) == 2


@pytest.mark.parametrize("old", [{"Status": "Failed"}, {"IsArchived": True}, {"GroupId": "other"}])
def test_post_must_not_return_any_previously_listed_id(library, old):
    asset = library.assets[0]
    library.listing(dict(asset, **old))
    with pytest.raises(kt_window.KtFillError, match="파일이 다름"):
        kt_library.prepare(library.spec, lambda: None)
    assert len(library.uploads) == 1


def test_failed_processing_candidate_is_replaced_after_relisting(library, monkeypatch):
    old = dict(library.assets[0], Id="old", Status="Processing")
    library.listing(old)
    library.add(old, library.originals["id-1"])
    monkeypatch.setattr(kt_library, "time", SimpleNamespace(monotonic=lambda: 0, sleep=lambda _: old.update(Status="Failed")))
    assert kt_library.prepare(library.spec, lambda: None).ids == ("id-1", "id-2")
    assert len(library.uploads) == 2


@pytest.mark.parametrize("status", ["Unknown", None])
def test_unknown_candidate_status_stops_before_upload(library, status):
    old = dict(library.assets[0], Status=status)
    library.listing(old)
    with pytest.raises(kt_window.KtFillError, match="KT 보관함 응답을 확인할 수 없음"):
        kt_library.prepare(library.spec, lambda: None)
    assert not library.uploads


def test_missing_project_name_stops_before_upload(library):
    del library.assets[0]["ProjectName"]
    library.listing(*library.assets)
    with pytest.raises(kt_window.KtFillError, match="응답"):
        kt_library.prepare(library.spec, lambda: None)
    assert not library.uploads


def test_unknown_policy_stops_before_upload(library):
    library.data[ROOT + "/status"]["asset_library_policy"]["mode"] = "new"
    with pytest.raises(kt_window.KtFillError, match="KT 보관함에 올릴 수 없음"):
        kt_library.prepare(library.spec, lambda: None)
    assert not library.uploads


@pytest.mark.parametrize("size", [(299, 300), (300, 299), (6001, 3000), (3000, 6001), (300, 750), (750, 300), (300, 751), (751, 300)])
def test_all_dimensions_checked_before_first_upload(api, library, size):
    files = [("a.png", item.file.getvalue()) for item in (library.images[0], _picture(size))]
    reply = api.post({**SPEC, "media": ["image", "image"]}, media=files)
    assert "이미지 2 · 크기는 300~6000px" in reply.json()["detail"] and not library.uploads
    assert api.post(SPEC, image=files[1]).status_code == 200


@pytest.mark.parametrize("size", [(300, 749), (749, 300), (6000, 3000), (3000, 6000)])
def test_valid_library_dimensions(library, size):
    kt_library._target([_picture(size)], float("inf"))


@pytest.mark.parametrize("state", ["submitting", "unknown", "accepted"])
def test_busy_window_returns_only_confirmed_receipts(library, state):
    folder = kt_submit.folder("local")
    folder.mkdir()
    path = folder / (kt_submit._fingerprint(library.spec) + "-1.json")
    path.write_text(json.dumps({"state": state, "job_id": 7}), encoding="utf-8")
    with kt_window._lock:
        if state == "accepted":
            assert kt_submit.submit(library.spec, "local", lambda: None)["job_id"] == 7
        else:
            with pytest.raises(kt_window.KtBusy):
                kt_submit.submit(library.spec, "local", lambda: None)
    assert not library.uploads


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


def test_window_taken_after_upload_is_not_asked_again(library, monkeypatch):
    def fill(*args, **more):
        raise kt_window.KtBusy("바쁨")
    monkeypatch.setattr(kt_window, "fill", fill)
    with pytest.raises(kt_window.KtFillError) as caught:
        kt_submit.submit(library.spec, "local", lambda: None)
    assert len(library.uploads) == 2 and not isinstance(caught.value, kt_window.KtBusy)  # 화면은 KtBusy 만 다시 보낸다


def test_same_request_started_elsewhere_during_upload_is_not_asked_again(library, monkeypatch):
    path = kt_submit.folder("local") / (kt_submit._fingerprint(library.spec) + "-1.json")
    turns = []

    def recheck():
        turns.append(1)
        if library.uploads and not path.exists():
            path.write_text('{"state": "submitting"}', encoding="utf-8")
            monkeypatch.setattr(kt_window, "busy", lambda: True)
    with pytest.raises(kt_window.KtFillError, match="진행 중") as caught:
        kt_submit.submit(library.spec, "local", recheck)
    assert library.uploads and not isinstance(caught.value, kt_window.KtBusy)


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


@pytest.mark.parametrize("linked", [False, True])
def test_submit_once_and_reuse_without_window_on_retry(api, library, monkeypatch, tmp_path, linked):
    context = ""
    if linked:
        monkeypatch.setattr(db, "get_db_path", lambda: tmp_path / "request.db")
        db.init_db()
        context = json.dumps(dict(scene_id="scene", card_id="card", workspace={"scope": "personal"}, shot_name="my shot"))
    monkeypatch.setenv("CONTENT_HUB_KT_SUBMIT", "1")
    monkeypatch.setattr(kt_submit, "_jobs", lambda: [])
    monkeypatch.setattr(kt_submit, "_asked", lambda _: {})
    monkeypatch.setattr(kt_submit, "_accepted", lambda *_: 6 + len(clicks))
    clicks = []
    tab = SimpleNamespace(send=lambda *a, **kw: None, left=lambda: 150, page="", run=lambda code: clicks.append(code) or "pressed 1")
    monkeypatch.setattr(kt_window, "fill", lambda *args, then, **kw: then(tab, {}))

    def send(again=""):
        return api.post({**SPEC, "media": ["image", "image"]}, path="/api/app-windows/kt-submit",
                        media=[("x.png", m.file.getvalue()) for m in library.images], again=again, context=context).json()

    models = library.data.pop(MODELS)
    library.data[MODELS] = [{"id": SPEC["model"]}]
    assert send()["state"] == "failed" and not library.uploads
    library.data[MODELS] = models
    first = send()
    assert first["state"] == "accepted"
    assert send() == {**first, "existing": True}
    assert len(library.uploads) == 2 and len(clicks) == 1
    library.listing(*library.assets)
    again = send(first["id"])
    assert again["job_id"] == 8 and again["id"] != first["id"] and not again["existing"]
    library.data.clear()
    assert send(first["id"]) == {**again, "existing": True}
    assert len(library.uploads) == 2 and len(clicks) == 2
    if linked:
        saved = kt_submit._read(kt_submit.folder("local") / (again["id"] + ".json"))["context"]
        assert saved["card_id"] == "card" and saved["params"]["shot_name"] == "my shot"
        assert "media" not in saved["params"] and "my shot" not in clicks[-1]


def test_video_reuses_uploaded_id_and_only_image_goes_to_pc(api, library, monkeypatch):
    clip = _clip()
    video = dict(library.assets[0], Id="clip", AssetType="Video", Name="movie")
    library.add(video, clip)
    library.reply = lambda n: (200, {"Id": "clip"})
    sent = []

    def fill(spec, account, *, library, then):
        kt_library.verify(spec, library)
        sent.append((kt_window.library_media(spec), library.ids))

    monkeypatch.setattr(kt_window, "fill", fill)
    monkeypatch.setattr(kt_library, "MAX_IMAGE", 10)
    folder = kt_submit.folder("local")
    folder.mkdir()
    for images in ([], [("a.png", library.originals["id-1"])]):
        spec = replace(library.spec, **SPEC, media=(*library.images[:len(images)], _media("video", clip)))
        (folder / (kt_submit._fingerprint(spec) + "-1.json")).write_text('{"state":"accepted","job_id":7}', encoding="utf-8")
        reply = api.post({**SPEC, "media": ["image"] * len(images) + ["video"]}, media=[*images, ("a.mov", clip)])
        assert reply.status_code == 200
        library.listing(video)
    assert [([m.kind for m in media], ids) for media, ids in sent] == [(["video"], ("clip",))] * 2
    assert len(library.uploads) == 1 and library.uploads[0]["asset_type"] == b"Video" and library.uploads[0]["file"] == clip
    assert library.downloads == ["file_clip"]


@pytest.mark.parametrize("clip", [_clip(1), _clip(fps=23), _clip(fps=61), _clip(size=None), _clip(size=(299, 1600)),
                                   _clip(size=(500, 500)), _clip(size=(4096, 2160)), _clip(size=(1600, 600))],
                         ids=["short", "slow", "fast", "unknown", "width", "few-pixels", "many-pixels", "ratio"])
def test_invalid_video_stops_before_images(api, library, clip):
    files = [("a.png", item.file.getvalue()) for item in library.images]
    reply = api.post({**SPEC, "media": ["image", "image", "video"]}, media=[*files, ("a.mp4", clip)])
    assert reply.status_code == 422 and "영상" in reply.text and not library.uploads


def test_video_constraints_and_duplicate_stop_before_upload(api, library):
    limits = library.data[ROOT + "/status"]["asset_upload_constraints"]["Video"]
    clip = ("a.mp4", _clip())
    limits["extensions"] = [".mov"]
    assert "영상 1" in api.post({**SPEC, "media": ["video"]}, media=[clip]).text
    assert "같은 영상" in api.post({**SPEC, "media": ["video", "video"]}, media=[clip, clip]).text
    assert not library.uploads


def test_other_names_many_assets_size_cache_and_update(library):
    first, second = library.assets
    first.update(Name="사람이 올린 그림")
    second.update(Name="mvhub-" + "f" * 58)
    others = [dict(first, Id=f"small-{i}") for i in range(35)]
    for asset in others:
        library.add(asset, b"tiny")
    library.data[_search()] = {"Items": others[:30], "TotalCount": 37}
    library.data[_search(2)] = {"Items": others[30:] + library.assets, "TotalCount": 37}
    for _ in range(2):
        assert kt_library.prepare(library.spec, lambda: None).ids == ("id-1", "id-2")
    assert len(library.prepared) == 37 and sorted(library.downloads) == ["file_id-1", "file_id-2"]
    first.update(UpdateTime="later")
    kt_library.prepare(library.spec, lambda: None)
    assert len(library.prepared) == 38 and library.downloads[-1] == "file_id-1"
    kt_library._cache_path().write_bytes(b"{")
    kt_library.prepare(library.spec, lambda: None)
    assert len(library.downloads) == 5 and not library.uploads


@pytest.mark.parametrize("change", ["duplicate", "total"])
def test_changed_pages_restart_from_first_page(library, change):
    first, second = library.assets
    library.data[_search()] = {"Items": [first], "TotalCount": 2}

    def page():
        library.listing(first, second)
        return {"Items": [first if change == "duplicate" else second], "TotalCount": 2 if change == "duplicate" else 3}

    library.data[_search(2)] = page
    assert kt_library.prepare(library.spec, lambda: None).ids == ("id-1", "id-2")
    assert not library.uploads


@pytest.mark.parametrize("retry", ["read", "deleted", "failed"])
def test_unreadable_asset_is_listed_again(library, retry):
    first, second = library.assets
    old = dict(first, Id="old")
    library.add(old, library.originals["id-1"])
    library.listing(old, second)

    def failed():
        if retry == "read":
            library.originals["old"] = library.originals["id-1"]
        elif retry == "deleted":
            library.listing(second)
        else:
            old.update(Status="Failed")

    library.originals["old"] = failed
    ids = kt_library.prepare(library.spec, lambda: None).ids
    assert ids == ("old" if retry == "read" else "id-1", "id-2")
    assert len(library.uploads) == (0 if retry == "read" else 1)


def test_unreadable_second_blocks_first_and_names_file(api, library):
    other = dict(library.assets[1], Id="old", Name="긴\r\n이름 " + "가" * 90)
    library.add(other, library.originals["id-2"])
    library.listing(other)
    library.data[ROOT + "/prepared-downloads/file_old"] = (502, "")
    reply = api.post({**SPEC, "media": ["image", "image"]}, media=[("a.png", m.file.getvalue()) for m in library.images])
    note = reply.json()["detail"]
    assert reply.status_code == 502 and note.startswith("이미지 2 · KT 보관함 원본을 읽지 못함 · 긴 이름 ")
    assert len(note.split(" · ")[-1]) == 64 and library.prepared == ["old"] * 3
    assert library.sleeps == [2, 4]
    assert not library.uploads and not api.calls


@pytest.mark.parametrize("interrupted", [False, True])
def test_unreadable_processing_stops_after_30_seconds(library, interrupted):
    asset = library.assets[0]
    asset.update(Status="Processing", Name="검수 중")
    library.originals["id-1"] = None
    library.listing(*library.assets)
    if interrupted:
        library.data[ROOT + "/assets/id-1?project_name=sha"] = lambda: (502, "") if sum(library.sleeps) == 10 else asset
    with pytest.raises(kt_window.KtFillError, match="이미지 1 · KT 보관함 원본을 읽지 못함 · 검수 중"):
        kt_library.prepare(library.spec, lambda: None)
    assert sum(library.sleeps) == 30 and library.prepared.count("id-1") == (2 if interrupted else 1)
    assert not library.uploads


def test_matching_processing_can_finish_later_with_new_update_time(library):
    first, second = library.assets
    first.update(Status="Processing")
    library.listing(first, second)
    library.data[ROOT + "/assets/id-1?project_name=sha"] = lambda: (
        first if sum(library.sleeps) < 31 else dict(first, Status="Active", UpdateTime="later"))
    assert kt_library.prepare(library.spec, lambda: None).ids == ("id-1", "id-2")
    assert sum(library.sleeps) == 31 and not library.uploads


def test_processing_original_is_read_after_review(library, monkeypatch):
    asset = library.assets[0]
    asset.update(Status="Processing")
    raw = library.originals["id-1"]
    library.originals["id-1"] = lambda: raw if asset["Status"] == "Active" else None
    library.listing(*library.assets)
    monkeypatch.setattr(kt_library, "time", SimpleNamespace(monotonic=lambda: 0, sleep=lambda _: asset.update(Status="Active")))
    assert kt_library.prepare(library.spec, lambda: None).ids == ("id-1", "id-2")
    assert library.prepared.count("id-1") == 2 and not library.uploads


def test_known_match_wins_over_unreadable_candidate(library):
    library.listing(dict(library.assets[0], Id="missing"), *library.assets)
    assert kt_library.prepare(library.spec, lambda: None).ids == ("id-1", "id-2")
    assert not library.uploads


def test_failed_listing_after_upload_keeps_confirmed_ids(library):
    def upload(n):
        library.data[_search()] = (502, "")
        return 200, {"Id": f"id-{n}"}

    library.reply = upload
    assert kt_library.prepare(library.spec, lambda: None).ids == ("id-1", "id-2")
    assert len(library.uploads) == 2


def test_unreadable_concurrent_file_does_not_hide_another_match(library):
    first, second = library.assets
    earlier = dict(second, Id="earlier", CreateTime="2026-12-29T00:00:00Z")
    library.add(earlier, library.originals["id-2"])

    def upload(n):
        library.listing(dict(first, Id="missing"), earlier)
        return 200, {"Id": f"id-{n}"}

    library.reply = upload
    assert kt_library.prepare(library.spec, lambda: None).ids == ("id-1", "earlier")
    assert len(library.uploads) == 2 and not library.deleted


def test_concurrent_uploads_converge_by_time_then_id_without_delete(library):
    first, second = library.assets
    earlier = dict(first, Id="z", CreateTime="2026-12-29T00:00:00Z")
    tie = dict(second, Id="a")
    library.add(earlier, library.originals["id-1"])
    library.add(tie, library.originals["id-2"])

    def upload(n):
        if n == 2:
            library.listing(first, second, earlier, tie)
        return 200, {"Id": f"id-{n}"}

    library.reply = upload
    for _ in range(3):
        assert kt_library.prepare(library.spec, lambda: None).ids == ("z", "a")
        kt_library._cache_path().write_bytes(b"{}")
        library.listing(tie, first, earlier, second)
    assert len(library.uploads) == 2 and not library.deleted


LIBRARY_PAGE = PAGE + """<script>
body.insertAdjacentHTML('beforeend', `<div class="seedance-model-row"><div class="form-group"><label class="form-label">Asset Project</label><select><option>other</option><option>sha</option></select></div></div>
  <div class="seedance-reference-list"></div><div class="seedance-manual-asset"><select aria-label="Asset 타입"><option>Video</option><option>Image</option></select>
  <input aria-label="Asset ID"><button type=button aria-label="Asset ID 추가">+</button></div>`);
state.assets = [];
const manual = document.querySelector('.seedance-manual-asset'), list = document.querySelector('.seedance-reference-list');
const project = document.querySelector('.seedance-model-row .form-group :is(input,select)');
state.project = project.value;
let draftProject = project.value;
project.addEventListener(project.tagName === 'SELECT' ? 'change' : 'input', () => { draftProject = project.value; });
project.onblur = () => {
  if (state.project === draftProject) return;
  state.project = draftProject;
  state.late = !!(state.prompt || document.querySelector('.seedance-local-video-row') || state.assets.length);
  state.assets = [];
  list.replaceChildren();
};
manual.querySelector('button').onclick = () => {
  const id = manual.querySelector('input').value, kind = manual.querySelector('select').value;
  if (!id || state.assets.includes(id)) return;
  state.assets.push(id);
  const number = list.querySelectorAll('[data-kind="' + kind + '"]').length + 1;
  const role = kind === 'Video' ? '<span class="seedance-role-label">참조 영상</span>'
    : `<select aria-label="${id} 역할"><option>reference_image</option><option>first_frame</option><option>last_frame</option></select>`;
  list.insertAdjacentHTML('beforeend', `<div data-kind="${kind}" class="seedance-reference-row available">
    <button type=button class="seedance-reference-token">【${kind} ${number}】</button>
    <div class="seedance-reference-name"><button class="seedance-reference-name-button">${id}</button><span>${id}</span></div>
    ${role}</div>`);
  manual.querySelector('input').value = '';
  list.querySelectorAll('select').forEach(el => { el.value = 'reference_image'; });  // KT 는 줄을 더하면 앞 줄의 역할도 되돌린다
  keepRoles();
};
const keepRoles = () => { state.roles = [...list.querySelectorAll('select')].map(el => el.value); };
list.addEventListener('change', e => {  // 한 역할은 한 줄만 갖는다
  list.querySelectorAll('select').forEach(el => { if (el !== e.target && el.value === e.target.value) el.value = 'reference_image'; });
  keepRoles();
});
go.onclick = async () => { report('generate'); await fetch('/api/generation-jobs/rating-status'); fetch('/api/generation-jobs/form', {method: 'POST', body: '{}'}); };
</script>"""


@pytest.mark.parametrize("images,videos", [(2, 0), (2, 2), (1, 2), (0, 2)])
def test_browser_library_and_mixed_video(queue, library, images, videos):
    queue.seen["page"] = LIBRARY_PAGE if videos else LIBRARY_PAGE.replace(
        "<select><option>other</option><option>sha</option></select>", '<input value="other">')
    clips = tuple(_media("video", _clip(3 + i)) for i in range(videos))
    assets = [dict(library.assets[0], AssetType="Video", Id=f"clip-{i}") for i in range(videos)]
    for asset, clip in zip(assets, clips):
        library.add(asset, clip.file.getvalue())
    library.listing(*assets[::-1], *library.assets)
    media = library.images[::-1][:images] + clips
    prompt = " ".join(f"【{kind} {i}】" for kind, n in [("Image", images), ("Video", videos)] for i in range(n, 0, -1))
    spec = queue.spec(41, model=SPEC["model"] if videos else SD2, image=None, media=media, prompt=prompt)
    assert queue.submit(spec, "image-to-video")["state"] == "accepted"
    ids = (["id-2", "id-1"] if images > 1 else []) + [a["Id"] for a in assets]
    state = _settled(queue, prompt=spec.prompt, assets=ids)
    assert state["assets"] == ids and state["project"] == "sha" and not state["late"]
    assert bool(state["file"]) == (images == 1) and state["prompt"] == prompt
    assert queue.seen["generate"] == 1 and not library.uploads


@pytest.mark.parametrize("change", ["row.querySelector('.seedance-role-label').textContent = '참조 이미지'",
                                    "row.querySelector('button').textContent = '【Video 2】'",
                                    "row.insertAdjacentHTML('afterend', '<div class=seedance-local-video-row></div>')"])
def test_browser_changed_video_stops_before_press(queue, library, monkeypatch, change):
    queue.seen["page"] = LIBRARY_PAGE
    video = dict(library.assets[0], AssetType="Video", Id="clip")
    library.add(video, _clip())
    library.listing(video)
    real = kt_submit._press_code

    def changed(tab, spec, want):
        tab.run("(() => { const row = list.firstElementChild; " + change + "; })()")
        return real(tab, spec, want)

    monkeypatch.setattr(kt_submit, "_press_code", changed)
    with pytest.raises(kt_window.KtFillError, match="누르기 직전"):
        queue.submit(queue.spec(image=None, media=(_media("video", _clip()),)), "image-to-video")
    assert queue.seen["generate"] == 0 and not queue.jobs["jobs"]


def _frames(queue, library, **change):
    library.listing(*library.assets)
    return queue.spec(image=None, media=library.images, image_role="first_frame", ratio="adaptive", **change)


@pytest.mark.parametrize("model", [SD2, SPEC["model"]])
def test_browser_start_and_end_frames(queue, library, model):
    queue.seen["page"] = LIBRARY_PAGE
    spec = replace(_frames(queue, library, model=model), media=library.images[::-1])
    assert queue.submit(spec, "image-to-video")["state"] == "accepted"
    assert queue.submit(spec, "image-to-video")["existing"]
    state = _settled(queue, prompt=spec.prompt, assets=["id-2", "id-1"], roles=["first_frame", "last_frame"])
    assert (state["assets"], state["roles"], state["ratio"]) == (["id-2", "id-1"], ["first_frame", "last_frame"], "adaptive")
    assert queue.seen["generate"] == 1 and not library.uploads


@pytest.mark.parametrize("old,new", [
    ("<option>last_frame</option>", ""),  # 끝 프레임을 못 고르는 화면
    ("  keepRoles();\n});", "  keepRoles();\n  if (e.target.value === 'last_frame') list.querySelector('select').value = 'reference_image';\n});"),
])
def test_browser_frame_role_not_kept_stops(queue, library, monkeypatch, old, new):
    assert old in LIBRARY_PAGE
    queue.seen["page"] = LIBRARY_PAGE.replace(old, new)
    real = kt_window._Tab.until
    monkeypatch.setattr(kt_window._Tab, "until", lambda self, code, seconds, done, *args: real(self, code, min(2, seconds), done, *args))
    with pytest.raises(kt_window.KtFillError, match="이미지 2 · KT 보관함"):
        queue.submit(_frames(queue, library), "image-to-video")
    assert queue.seen["generate"] == 0 and not queue.jobs["jobs"]


def test_browser_swapped_frames_before_press_are_rejected(queue, library, monkeypatch):
    queue.seen["page"] = LIBRARY_PAGE
    real = kt_submit._press_code

    def changed(tab, spec, want):
        tab.run("(() => { const [a, b] = list.querySelectorAll('select'); a.value = 'last_frame'; b.value = 'first_frame'; })()")
        return real(tab, spec, want)
    monkeypatch.setattr(kt_submit, "_press_code", changed)
    with pytest.raises(kt_window.KtFillError, match="누르기 직전"):
        queue.submit(_frames(queue, library), "image-to-video")
    assert queue.seen["generate"] == 0 and not queue.jobs["jobs"]


@pytest.mark.parametrize("limits", [{}, {"max_reference_images": 1}])
def test_frames_need_known_limit_before_upload(api, library, limits):
    library.data[MODELS] = [{"id": SPEC["model"], "generation_constraints": limits}]
    reply = api.post({**SPEC, "image_role": "first_frame", "ratio": "adaptive", "media": ["image", "image"]}, media=[("a.png", m.file.getvalue()) for m in library.images])
    assert reply.status_code == 502 and not library.uploads and not api.calls


def test_frames_with_unknown_answer_are_not_uploaded_or_pressed_again(api, library, monkeypatch):
    monkeypatch.setenv("CONTENT_HUB_KT_SUBMIT", "1")
    monkeypatch.setattr(kt_submit, "_jobs", lambda: [])
    monkeypatch.setattr(kt_submit, "_asked", lambda _: {})
    monkeypatch.setattr(kt_submit, "_accepted", lambda *_: None)  # 누른 뒤 KT 의 답이 끊김
    clicks = []
    tab = SimpleNamespace(send=lambda *a, **kw: None, left=lambda: 150, page="", run=lambda code: clicks.append(code) or "pressed 1")
    monkeypatch.setattr(kt_window, "fill", lambda *args, then, **kw: then(tab, {}))

    def send(again=""):
        return api.post({**SPEC, "image_role": "first_frame", "ratio": "adaptive", "media": ["image", "image"]}, path="/api/app-windows/kt-submit",
                        media=[("x.png", m.file.getvalue()) for m in library.images], again=again).json()
    first = send()
    assert first["state"] == "unknown"
    for again in ("", first["id"]):  # '한 번 더'로도 접수를 모르는 것은 다시 누르지 않는다
        assert send(again) == {**first, "existing": True}
    assert len(library.uploads) == 2 and len(clicks) == 1


def test_browser_library_project_reverted_on_blur(queue, library):
    queue.seen["page"] = LIBRARY_PAGE.replace("state.project = draftProject;", "project.value = 'other'; return;")
    library.listing(*library.assets)
    with pytest.raises(kt_window.KtFillError, match="프로젝트"):
        queue.submit(queue.spec(image=None, media=library.images), "image-to-video")
    assert not queue.seen["generate"] and not queue.seen["state"]["prompt"]


@pytest.mark.parametrize("change", [
    "row.remove()", "list.append(row.cloneNode(true))", "list.append(row)",
    "row.querySelector('span').textContent = 'other'", "row.querySelector('.seedance-reference-name-button').textContent = 'other'",
    "row.querySelector('.seedance-reference-token').textContent = '【Image 2】'",
    "row.querySelector('select').value = 'first_frame'", "row.className = 'seedance-reference-row checking'",
    "document.querySelector('.seedance-model-row select').value = ''",
])
def test_browser_changed_row_before_press_is_rejected(queue, library, monkeypatch, change):
    queue.seen["page"] = LIBRARY_PAGE
    library.listing(*library.assets)
    real = kt_submit._press_code

    def changed(tab, spec, want):
        tab.run("(() => { const row = list.firstElementChild; " + change + "; })()")
        return real(tab, spec, want)

    monkeypatch.setattr(kt_submit, "_press_code", changed)
    with pytest.raises(kt_window.KtFillError, match="누르기 직전"):
        queue.submit(queue.spec(image=None, media=library.images), "image-to-video")
    assert queue.seen["generate"] == 0 and not queue.jobs["jobs"]
