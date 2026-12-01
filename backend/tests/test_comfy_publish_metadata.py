"""D-3: public copies redact file inputs; private records remain executable."""
import asyncio
import copy
import hashlib
import json
import zipfile
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from fastapi import HTTPException

from app import db, repo
from app.services import asset_bundle, share_commands, comfy_public_params


def metadata():
    return {
        "comfy_workflow": {
            "1": {"class_type": "LoadImage", "inputs": {"image": "portrait.png"}},
            "2": {"class_type": "VHS_LoadVideoPath", "inputs": {"video": r"C:\private\take.mp4"}},
            "3": {"class_type": "Video", "inputs": {"images.ref_0": ["1", 0], "prompt": "https://example.test/story", "max_tokens": 4096, "seed": 18446744073709551615}},
            "4": {"class_type": "Custom", "inputs": {"audio": "voice.wav", "text": "https://example.test/text"}},
        },
        "1|image": "portrait.png", "2|video": r"C:\private\take.mp4",
        "4|audio": "voice.wav", "4|text": "https://example.test/text", "3|max_tokens": 4096,
        "comfy_unverified_input_slots": [{"node_id": "4", "field": "audio", "type": "audio"}, {"node_id": "4", "field": "text", "type": "text"}],
        "comfy_input_provenance": [{"type": "image", "slot": {"node_id": "1", "field": "image"}, "destination": {"node_id": "3", "field": "images.ref_0"}, "file_path": "/api/comfy/inputs/private/old.png", "original_file_path": r"C:\private\portrait.png", "source_file_path": "portrait.png", "source_url": "asset:private", "name": "portrait.png", "local_location_id": "private-location", "target_project_id": "private-project", "sha256": "a" * 64, "asset_content_id": "sha256:" + "a" * 64, "bytes": 9, "position": 0}],
        "comfy_run": {"provider": "local", "elapsed_seconds": 5},
        "api_key": "synthetic-key", "workflow_name": "My workflow",
    }


def counterexample(location):
    params = metadata()
    values = {"my_api_key": "private-alias-key", "x-auth-token": "private-alias-token", "model_path": "C:/private/model",
              "settings": {"api_key": "private-exact", "my_api_key": "private-nested-key", "cache_path": "/private/cache"}}
    params["comfy_workflow"]["7"] = {"class_type": "Node", "inputs": values if location == "workflow" else {},
        "_meta": {"title": "Kept", "comfy_api_key": "private-meta-key", "account_email": "private-meta-email"},
        "extra": "private-node-extra"}
    if location == "flat":
        params.update({"7|" + field: value for field, value in values.items()})
    if location == "descriptions":
        params["params"] = [{"key": "7|" + field, "choices": [value], "type": "text", "label": field}
                            for field, value in values.items() if field != "settings"]
    return params


def references():
    return [{"id": "ref", "type": "image", "file_path": "/api/comfy/inputs/private/old.png", "source": "portrait.png", "source_url": "asset:private", "role": "image", "position": 0, "content_sha": "a" * 64, "asset_content_id": "sha256:" + "a" * 64}]


def public(params, refs=None, **kwargs):
    from app.services.comfy_public_params import public_comfy_copy
    return public_comfy_copy(params, refs, **kwargs)


PUBLIC_VECTORS = json.loads((Path(__file__).parent / "fixtures" / "comfy_public_vectors.json").read_text(encoding="utf-8"))


@pytest.mark.parametrize("vector", PUBLIC_VECTORS, ids=lambda vector: vector["id"])
def test_shared_public_vector(vector):
    source = {**vector.get("metadata", {}), "comfy_workflow": vector["workflow"], **vector["flat"], "params": vector["descriptions"]}
    if vector["previous"]:
        source["comfy_public"] = vector["previous"]
    before = copy.deepcopy(source)
    safe, _ = public(source)
    workflow = safe.get("comfy_workflow")
    expected = copy.deepcopy(vector["expected"])
    if isinstance(workflow, str):
        workflow = json.loads(workflow)
    if isinstance(expected["workflow"], str):
        expected["workflow"] = json.loads(expected["workflow"])
    assert {"workflow": workflow, "flat": {key: value for key, value in safe.items() if "|" in key},
            "descriptions": safe.get("params"), "marker": safe.get("comfy_public"),
            **({"metadata": {key: safe.get(key) for key in vector["metadata"]}} if "metadata" in vector else {})} == expected
    if vector["integer"]:
        assert vector["integer"] in safe["comfy_workflow"]
    assert public(safe)[0] == safe
    assert source == before


def test_non_descriptor_metadata_keeps_exact_match_redaction():
    source = {"comfy_workflow": {"7": {"class_type": "Node", "inputs": {}}},
              "extra": {"other|field": {"api_key": "private-nested"}},
              "params": [{"api_key": "private-row"}, {"key": "7|count", "choices": [5], "api_key": "private-description"}]}
    safe, _ = public(source)
    assert "private-" not in json.dumps(safe)
    assert safe["params"][1]["key"] == "7|count"
    assert public(safe)[0] == safe


@pytest.mark.parametrize("choices", [1, True, {"value": "C:/private/x"}, "C:/private/x", 2.5])
def test_non_list_description_choices_drop_the_row_instead_of_crashing(choices):
    # Deploy review 01a22cb7: one corrupt/forged description row must not break public reads or bundle receives.
    source = {"comfy_workflow": {"7": {"class_type": "Node", "inputs": {"count": 3}}},
              "params": [{"key": "7|count", "choices": choices, "type": "number", "label": "count"},
                         {"key": "7|steps", "choices": [10, 20], "type": "number", "label": "steps"}]}
    before = copy.deepcopy(source)
    safe, _ = public(source)
    assert [row["key"] for row in safe["params"]] == ["7|steps"]
    assert "private" not in json.dumps(safe)
    assert public(safe)[0] == safe
    assert source == before


def test_l6_generic_metadata_partial_names_and_empty_exact_names():
    source = {"comfy_workflow": {"7": {"class_type": "Node", "inputs": {}}},
              "tokenizer": "clip", "api_key": None, "token": "", "password": False}
    safe, _ = public(source)
    assert safe["tokenizer"] == safe["password"] == "<redacted>"
    assert safe["api_key"] is None and safe["token"] == ""
    assert safe["comfy_public"]["rerun_blocked"] is False
    assert public(safe)[0] == safe


def test_h3_all_video_candidates_and_secret_inputs_block_rerun():
    source = {"comfy_workflow": {
        "1": {"class_type": "LoadVideo", "inputs": {"video": "one.mp4", "file": "two.mp4", "path": "three.mp4"}},
        "2": {"class_type": "Text", "inputs": {"api_key": "fake-private", "prompt": "http://internal.corp/story", "seed": 18446744073709551615},
              "_meta": {"token": "fake-private"}}}, "2|api_key": "fake-private"}
    before = copy.deepcopy(source)
    safe, _ = public(source)
    assert safe["comfy_workflow"]["1"]["inputs"] == dict.fromkeys(("video", "file", "path"), "")
    assert safe["comfy_workflow"]["2"]["inputs"] == {"api_key": "", "prompt": "http://internal.corp/story", "seed": 18446744073709551615}
    assert safe["2|api_key"] == ""
    assert "_meta" not in safe["comfy_workflow"]["2"]
    assert { (s["node_id"], s["field"]) for s in safe["comfy_public"]["redacted_slots"] } == {
        ("1", "video"), ("1", "file"), ("1", "path"), ("2", "api_key")}
    assert safe["comfy_public"]["rerun_blocked"] is True
    assert source == before
    assert public(safe)[0] == safe


@pytest.mark.parametrize("location", ["workflow", "flat"])
@pytest.mark.parametrize("evidence", [None, "text", "string", "int", "float", "boolean", "image"])
def test_h3_dynamic_values_need_slot_classification(evidence, location):
    source = {"comfy_workflow": {"7": {"class_type": "Dynamic", "inputs": {}}}}
    if location == "workflow":
        source["comfy_workflow"]["7"]["inputs"]["model.image_1"] = "private.png"
    else:
        source["7|model.image_1"] = "private.png"
    if evidence:
        source["comfy_unverified_input_slots"] = [{"node_id": "7", "field": "model.image_1", "type": evidence}]
    before = copy.deepcopy(source)
    safe, _ = public(source)
    if evidence == "image":
        if location == "workflow":
            assert safe["comfy_workflow"]["7"]["inputs"]["model.image_1"] == ""
        else:
            assert safe["7|model.image_1"] == ""
        assert safe["comfy_public"]["rerun_blocked"] is True
    else:
        # H3 리뷰 3: 옛 슬롯의 글·숫자 종류 표시는 공개 허용 근거가 아니다.
        assert "private.png" not in json.dumps(safe)
        assert safe["comfy_public"] == {"v": 1, "redacted": True, "rerun_blocked": True, "redacted_slots": [], "reason": "unparsed"}
    assert source == before
    assert public(safe)[0] == safe


def test_h3_upload_without_server_classification_is_blocked():
    source = {"comfy_workflow": {"7": {"class_type": "X", "inputs": {"model": "a", "model.image": "mvhub/job-0-portrait.png"}}}}
    safe, _ = public(source)
    assert "portrait.png" not in json.dumps(safe)
    assert safe["comfy_public"]["rerun_blocked"] is True


def test_h3_null_secret_and_media_inputs_do_not_block_rerun():
    source = {"comfy_workflow": {"1": {"class_type": "LoadImage", "inputs": {"image": None, "api_key": None}}},
              "1|image": None, "1|api_key": None}
    assert public(source)[0] == source


@pytest.mark.parametrize("location", ["workflow", "flat"])
@pytest.mark.parametrize("value", [0, 5, 1.5, True, False, "x", ["private.png"], {"file": "private.png"}, None])
def test_h3_dynamic_scalar_types_are_their_own_classification(location, value):
    source = {"comfy_workflow": {"7": {"class_type": "X", "inputs": {}}}}
    if location == "workflow":
        source["comfy_workflow"]["7"]["inputs"]["model.duration"] = value
    else:
        source["7|model.duration"] = value
    safe, _ = public(source)
    if type(value) in (int, float, bool):
        assert safe == source
    else:
        assert safe["comfy_public"]["reason"] == "unparsed"
        assert "comfy_workflow" not in safe and "7|model.duration" not in safe


def test_numeric_secrets_and_nested_secrets_both_block_the_top_level_input():
    source = {"comfy_workflow": {"7": {"class_type": "X", "inputs": {
        "settings": {"api_key": "fake", "rows": [{"token": "fake"}], "token_count": 5}, "seed": 18446744073709551615}}}}
    before = copy.deepcopy(source)
    safe, _ = public(source)
    assert safe["comfy_workflow"]["7"]["inputs"]["settings"] == {
        "api_key": "<redacted>", "rows": [{"token": "<redacted>"}], "token_count": 5}
    assert safe["comfy_workflow"]["7"]["inputs"]["seed"] == 18446744073709551615
    assert safe["comfy_public"]["rerun_blocked"] is True
    assert source == before and public(safe)[0] == safe
    source["comfy_workflow"]["7"]["inputs"].update(api_key=5, token=True)
    safe, _ = public(source)
    assert safe["comfy_workflow"]["7"]["inputs"]["api_key"] == safe["comfy_workflow"]["7"]["inputs"]["token"] == ""
    assert safe["comfy_public"]["rerun_blocked"] is True


def test_h3_structured_secret_named_wires_keep_their_binding():
    source = {"comfy_workflow": {"1": {"class_type": "Source", "inputs": {}},
        "7": {"class_type": "X", "inputs": {"settings": {"token": ["1", 0], "password": "fake"}}}}}
    safe, _ = public(source)
    assert safe["comfy_workflow"]["7"]["inputs"]["settings"] == {"token": ["1", 0], "password": "<redacted>"}
    assert safe["comfy_public"]["rerun_blocked"] is True


@pytest.mark.parametrize("url", ["http://workstation/a", "http://host.local/a", "https://files.private.corp/a",
                                 "https://cdn.example.com/a", "https://user:fake@8.8.8.8/a", "https://@8.8.8.8/a"])
def test_h3_unverified_hostname_locations_are_hidden_without_touching_text(url):
    source = {"comfy_workflow": {"1": {"class_type": "Text", "inputs": {"text": url}}}}
    safe, refs = public(source, [{"file_path": url, "source_url": url, "asset_content_id": "sha256:" + "a" * 64}])
    assert safe["comfy_workflow"] == source["comfy_workflow"]
    assert refs == [{"file_path": "", "source_url": "", "asset_content_id": "sha256:" + "a" * 64}]


def test_h3_verified_asset_and_global_ip_locations_survive():
    urls = ["asset-sync:" + "f" * 32, "/api/asset-sync/files/" + "f" * 32, "https://8.8.8.8/a", "https://[2606:4700:4700::1111]/a"]
    source = {"comfy_workflow": {"1": {"class_type": "Text", "inputs": {"text": "keep"}}}}
    rows = [{"file_path": url} for url in urls]
    assert public(source, rows)[1] == rows


@pytest.mark.parametrize("host", ["0.0.0.1", "10.0.0.1", "100.64.0.1", "100.127.255.255", "127.0.0.1", "169.254.1.1",
    "172.16.0.1", "192.0.0.8", "192.0.2.1", "192.168.0.1", "198.18.0.1", "198.19.255.255", "198.51.100.1",
    "203.0.113.1", "240.0.0.1", "255.255.255.255", "[::]", "[::1]", "[::ffff:100.64.0.1]", "[::ffff:10.0.0.1]",
    "[64:ff9b:1::1]", "[100::1]", "[2001:2::1]", "[2001:db8::1]", "[2002::1]", "[3fff::1]", "[fc00::1]", "[fdff::1]", "[fe80::1]", "[febf::1]"])
def test_h3_non_global_ip_location_ranges_are_hidden(host):
    source = {"comfy_workflow": {"1": {"class_type": "Text", "inputs": {"text": "keep"}}}}
    assert public(source, [{"file_path": f"https://{host}/a"}])[1] == [{"file_path": ""}]


@pytest.mark.parametrize("host", ["8.8.8.8", "100.63.255.255", "100.128.0.0", "192.0.0.9", "192.0.0.10", "198.17.255.255", "198.20.0.0",
    "223.255.255.255", "224.0.0.1", "239.255.255.255", "[2606:4700:4700::1111]", "[::ffff:8.8.8.8]", "[64:ff9b::1]",
    "[2001:1::1]", "[2001:1::2]", "[2001:3::1]", "[2001:4:112::1]", "[2001:20::1]", "[2001:30::1]", "[fec0::1]", "[ff00::1]"])
def test_h3_global_ip_exceptions_and_range_boundaries_remain_public(host):
    source = {"comfy_workflow": {"1": {"class_type": "Text", "inputs": {"text": "keep"}}}}
    rows = [{"file_path": f"https://{host}/a"}]
    assert public(source, rows)[1] == rows


def test_autogrow_public_metadata_preserves_binding_without_private_locations():
    original, refs = metadata(), references()
    before = copy.deepcopy((original, refs))
    params, rows = public(original, refs)
    text = json.dumps((params, rows))
    for private in ("portrait.png", "take.mp4", "voice.wav", "private", "synthetic-key"):
        assert private not in text
    assert (original, refs) == before
    assert public(params, rows) == (params, rows)
    wf = params["comfy_workflow"]
    assert wf["3"]["inputs"] == original["comfy_workflow"]["3"]["inputs"]
    assert wf["4"]["inputs"]["text"] == params["4|text"] == "https://example.test/text"
    assert params["3|max_tokens"] == 4096
    assert params["comfy_input_provenance"][0]["destination"] == {"node_id": "3", "field": "images.ref_0"}
    assert params["comfy_input_provenance"][0]["sha256"] == "a" * 64
    assert rows[0]["role"] == "image" and rows[0]["position"] == 0
    assert rows[0]["content_sha"] == "a" * 64
    assert params["comfy_public"]["rerun_blocked"] is True
    assert {tuple(sorted(s.items())) for s in params["comfy_public"]["redacted_slots"] if s["kind"] == "input"} == {
        tuple(sorted({"node_id": n, "field": f, "kind": "input"}.items())) for n, f in (("1", "image"), ("2", "video"), ("4", "audio"))}
    assert public({"ordinary": "C:/keep.png"}, references())[0] == {"ordinary": "C:/keep.png"}


@pytest.mark.parametrize("workflow", ["broken {", [], {"nodes": []}, {"1": {"class_type": "LoadImage", "inputs": []}}])
def test_autogrow_public_metadata_preserves_binding_without_private_locations_unparsed(workflow):
    params, refs = public({"comfy_workflow": workflow, "12|image": "private.png", "comfy_input_provenance": metadata()["comfy_input_provenance"], "prompt": "keep"}, references())
    assert "private" not in json.dumps((params, refs))
    assert "12|image" not in params and "comfy_workflow" not in params
    assert params["comfy_public"]["reason"] == "unparsed"
    assert params["comfy_public"]["rerun_blocked"] is True
    assert public(params, refs) == (params, refs)
    refs[0]["file_path"] = "/api/comfy/inputs/new-private/new.png"
    again = public(params, refs)
    assert "new-private" not in json.dumps(again)


def test_provenance_only_is_not_an_execution_block():
    params, _ = public({"comfy_input_provenance": [{"type": "image", "name": "private.png", "slot": {"node_id": "1", "field": "image"}, "sha256": "a" * 64}]})
    assert params["comfy_public"]["rerun_blocked"] is False


def test_flat_secret_names_and_verified_server_reference_locations():
    params = metadata()
    params["3|api_key"] = "synthetic-private-key"
    location = "f" * 32
    refs = [{**references()[0], "file_path": "asset-sync:" + location,
             "source_url": "/api/asset-sync/files/" + location}]
    safe, rows = public(params, refs)
    assert safe["3|api_key"] == ""  # H3: 실제 비밀 입력은 빈 값 + 입력 가림 + 재실행 차단.
    assert safe["3|max_tokens"] == 4096
    assert rows[0]["file_path"] == "asset-sync:" + location
    assert rows[0]["source_url"] == "/api/asset-sync/files/" + location


def test_string_workflow_secrets_and_safe_legacy_command_are_lossless():
    workflow = ' { "3": {"class_type": "Text", "inputs": {"text":"https://example.test", "max_tokens":4096, "seed":18446744073709551615}}} '
    params, _ = public({"comfy_workflow": workflow})
    assert params["comfy_workflow"] == workflow
    item = {"generation": {"params": params}}
    comfy_public_params.require_public_command({"command_kind": "publish_bundle", "parameters": {"item": item}})
    params, _ = public({"comfy_workflow": workflow.replace('"text":', '"api_key":"synthetic-private", "text":')})
    assert "synthetic-private" not in params["comfy_workflow"]
    assert "18446744073709551615" in params["comfy_workflow"]


def test_secret_named_node_id_is_still_a_node_id():
    params, _ = public({"comfy_workflow": {"key": {"class_type": "Text", "inputs": {"text": "keep", "api_key": "synthetic-private"}}}})
    assert params["comfy_workflow"]["key"]["inputs"]["text"] == "keep"
    assert params["comfy_workflow"]["key"]["inputs"]["api_key"] == ""  # H3: 부가 메타와 달리 실행 입력은 빈 값.


def test_secret_named_input_does_not_remove_a_wire():
    workflow = {"1": {"class_type": "Text", "inputs": {"text": "keep"}},
                "2": {"class_type": "UseToken", "inputs": {"token": ["1", 0]}}}
    params, _ = public({"comfy_workflow": workflow})
    assert params["comfy_workflow"]["2"]["inputs"]["token"] == ["1", 0]


def test_process_role_matches_shared_server_and_honors_explicit_isolation(monkeypatch):
    monkeypatch.setattr(comfy_public_params, "AUTH_ENABLED", True)
    monkeypatch.delenv("CONTENT_HUB_NO_PROXY", raising=False)
    assert comfy_public_params.shared_server_metadata()
    monkeypatch.setenv("CONTENT_HUB_NO_PROXY", "1")
    assert not comfy_public_params.shared_server_metadata()
    monkeypatch.delenv("CONTENT_HUB_NO_PROXY")
    monkeypatch.setattr(comfy_public_params, "AUTH_ENABLED", False)
    assert not comfy_public_params.shared_server_metadata()


def test_process_role_matches_shared_connection_and_reads_environment_per_call(monkeypatch):
    from app.services import shared_connection

    for auth_enabled in (False, True):
        monkeypatch.setattr(comfy_public_params, "AUTH_ENABLED", auth_enabled)
        monkeypatch.setattr(shared_connection, "AUTH_ENABLED", auth_enabled)
        for no_proxy in (None, "1"):
            if no_proxy is None:
                monkeypatch.delenv("CONTENT_HUB_NO_PROXY", raising=False)
            else:
                monkeypatch.setenv("CONTENT_HUB_NO_PROXY", no_proxy)
            expected = auth_enabled and no_proxy is None
            assert (comfy_public_params.shared_server_metadata()
                    == shared_connection.is_shared_team_server() == expected), (auth_enabled, no_proxy)


def test_stored_comfy_kind_without_parseable_metadata_closes_flat_values(storage, monkeypatch):
    gid = original({"12|image": "private.png"})
    bundle = repo.export_bundle(gen_ids=[gid])
    assert "private" not in json.dumps(bundle["generations"][0])
    assert bundle["generations"][0]["generation"]["params"]["comfy_public"]["reason"] == "unparsed"
    with db.get_connection() as conn:
        conn.execute("UPDATE generation SET is_source=1 WHERE id=?", (gid,))
    monkeypatch.setattr(comfy_public_params, "shared_server_metadata", lambda: True)
    assert "private" not in json.dumps(repo.search_sources(read_all=True)[0]["params"])


@pytest.fixture
def storage(tmp_path, monkeypatch):
    monkeypatch.setenv("CONTENT_HUB_DB", str(tmp_path / "content.db"))
    monkeypatch.setattr(comfy_public_params, "shared_server_metadata", lambda: False)
    db.init_db()
    repo.ensure_default_worker()
    yield tmp_path
    db.flush_pool()


def original(params=None):
    gid, _ = repo.create_comfy_generation(worker_id="me", creator_uid="author", prompt="prompt", display_prompt=None,
        params=metadata() if params is None else params, kind="image", file_path="https://example.test/output.png", thumbnail_path=None,
        references=[{"file_path": "/api/comfy/inputs/private/old.png", "type": "image", "name": "portrait.png", "role": "image", "_submitted_sha": "a" * 64, "_submitted_bytes": 9}])
    return gid


@pytest.mark.parametrize("location", ["workflow", "flat", "descriptions"])
def test_public_boundaries_and_legacy_replay(storage, monkeypatch, location):
    gid = original(counterexample(location))
    before = repo.get_generation(gid)
    bundle = repo.export_bundle(gen_ids=[gid])
    item = bundle["generations"][0]
    assert "private" not in json.dumps((item["generation"]["params"], item["references"]))
    assert item["references"][0]["content_sha"] == "a" * 64
    assert repo.get_generation(gid)["params"] == before["params"]
    monkeypatch.setattr(comfy_public_params, "shared_server_metadata", lambda: True)
    assert "private" not in json.dumps(repo.get_generation(gid)["params"])
    assert "private" not in json.dumps(repo.get_generation(gid)["references"])
    from app.repo.generation_rows import original_generation_metadata
    with original_generation_metadata():
        assert repo.get_generation(gid)["params"] == before["params"]
    assert repo.get_generation(gid)["params"] != before["params"]
    command = {"operation_id": "old", "command_kind": "publish_bundle", "target_id": gid,
               "parameters": {"item": {**item, "generation": {**item["generation"], "params": before["params"]}}}}
    frozen = json.dumps(command)
    proxy = SimpleNamespace(raw_request=Mock())
    with pytest.raises(HTTPException) as exc:
        share_commands.replay(proxy, {"remote_command_json": frozen}, "https://example.test", "synthetic")
    assert exc.value.detail == "comfy_public_republish_required"
    assert json.dumps(command) == frozen
    proxy.raw_request.assert_not_called()


@pytest.mark.parametrize("composite,applied", [(False, False), (False, True), (True, False), (True, True)])
def test_public_boundaries_and_legacy_replay_reconciler_keeps_frozen_body(storage, monkeypatch, composite, applied):
    from app.services import share_state_reconciler
    gid = original()
    item = repo.export_bundle(gen_ids=[gid])["generations"][0]
    item["generation"]["params"] = repo.get_generation(gid)["params"]
    ref = repo.prepare_share_state_intent("https://example.test", job_anchor=gid, local_id=gid,
        operation_kind="composite_finalize" if composite else "publish", desired_shared=True,
        desired_final=composite, base_shared=False, base_final=False)
    command = share_commands.build_command("legacy", gid, "publish_bundle", {"share_revision": 0}, {"item": item})
    assert repo.store_share_command(ref, command)
    intent = repo.get_share_state_intent(ref["intent_id"])
    frozen = intent["remote_command_json"]
    server = {"id": gid, "shared": applied, "is_final": False, "is_held": False}
    receipts = {command["operation_id"]: {"operation_id": command["operation_id"], "id": gid,
        "state": "completed", "result_code": "ok", "share_revision": 1,
        "shared": True, "is_final": False, "request_hash": share_commands.request_hash(command)}} if applied else {}
    observe = Mock(side_effect=lambda *args: dict(server))
    def unpublish(*args):
        server["shared"] = False
        return dict(server)
    cleanup = Mock(side_effect=unpublish)
    monkeypatch.setattr(share_state_reconciler, "_observe_remote_state", observe)
    monkeypatch.setattr(share_state_reconciler, "_unpublish_remote", cleanup)
    proxy = SimpleNamespace(raw_request=Mock())
    monkeypatch.setattr(share_state_reconciler, "_proxy", proxy)
    result = asyncio.run(share_state_reconciler._process_claimed_intent(
        intent, ref["claim_token"], "https://example.test", "synthetic", {"id": gid, "shared": False, "is_final": False}))
    # public-boundaries: 전송 차단은 이미 처리된 서버 결과를 취소하지 않으므로 관측·보정 뒤 닫는다.
    expected = ("converged" if not composite else "rejected") if applied else "retry"
    assert result == expected
    saved = repo.get_share_state_intent(ref["intent_id"])
    assert saved["status"] == ("prepared" if expected == "retry" else expected)
    if not applied:
        assert saved["last_error_code"] == "remote_result_unknown"
    assert saved["remote_command_json"] == frozen
    assert bool(repo.get_generation(gid)["shared"]) == server["shared"] == applied  # H3: 발행 증거 없는 옛 공유는 유지.
    assert bool(receipts) == applied
    observe.assert_called()
    assert cleanup.call_count == 0  # H3: 현재 관측만으로 자동 해제하지 않는다.
    if applied and composite:
        assert repo.share_intent_outcome(ref["intent_id"], ref["intent_seq"])["reason"] == "share_correction_deferred"
    proxy.raw_request.assert_not_called()


@pytest.mark.parametrize("composite", [False, True])
def test_blocked_legacy_unknown_waits_for_late_server_apply(storage, monkeypatch, composite):
    from app.services import share_state_reconciler as reconciler
    gid = original()
    item = repo.export_bundle(gen_ids=[gid])["generations"][0]
    item["generation"]["params"] = repo.get_generation(gid)["params"]
    ref = repo.prepare_share_state_intent("https://example.test", job_anchor=gid, local_id=gid,
        operation_kind="composite_finalize" if composite else "publish", desired_shared=True,
        desired_final=composite, base_shared=False, base_final=False)
    command = share_commands.build_command("legacy", gid, "publish_bundle", {"share_revision": 0}, {"item": item})
    assert repo.store_share_command(ref, command)
    intent = repo.get_share_state_intent(ref["intent_id"])
    frozen = intent["remote_command_json"]
    server = {"id": gid, "shared": False, "is_final": False, "is_held": False}
    monkeypatch.setattr(reconciler, "_observe_remote_state", lambda *args: dict(server))
    cleanup = Mock(side_effect=lambda *args: server.update(shared=False) or dict(server))
    monkeypatch.setattr(reconciler, "_unpublish_remote", cleanup)
    proxy = SimpleNamespace(raw_request=Mock())
    monkeypatch.setattr(reconciler, "_proxy", proxy)
    assert asyncio.run(reconciler._process_claimed_intent(
        intent, ref["claim_token"], "https://example.test", "synthetic", dict(server))) == "retry"
    saved = repo.get_share_state_intent(ref["intent_id"])
    assert saved["status"] == "prepared" and saved["claim_token"] is None and saved["next_retry_at"]
    assert json.loads(saved["observed_state_json"])["result_unknown"] is True
    assert repo.get_generation(gid)["shared"] is False
    server["shared"] = True
    claimed = repo.claim_due_share_state_intents("late-worker", now="2099-01-01 00:00:00")[0]
    expected = "rejected" if composite else "converged"
    assert asyncio.run(reconciler._process_claimed_intent(
        claimed, claimed["claim_token"], "https://example.test", "synthetic", dict(server))) == expected
    saved = repo.get_share_state_intent(ref["intent_id"])
    assert saved["status"] == expected and saved["remote_command_json"] == frozen
    assert repo.get_generation(gid)["shared"] == server["shared"] is True  # H3: 기한 대기 뒤에도 증거 없는 공유 유지.
    assert cleanup.call_count == 0  # H3: 늦게 적용돼도 최초 발행 증거를 새로 얻지는 않는다.
    proxy.raw_request.assert_not_called()


def test_public_boundaries_and_legacy_replay_reconciler_observation_failure_retries(storage, monkeypatch):
    from app.services import share_state_reconciler as reconciler
    gid = original()
    item = repo.export_bundle(gen_ids=[gid])["generations"][0]
    item["generation"]["params"] = repo.get_generation(gid)["params"]
    ref = repo.prepare_share_state_intent("https://example.test", job_anchor=gid, local_id=gid,
        operation_kind="publish", desired_shared=True, desired_final=False, base_shared=False, base_final=False)
    command = share_commands.build_command("legacy", gid, "publish_bundle", {"share_revision": 0}, {"item": item})
    assert repo.store_share_command(ref, command)
    frozen = ref["remote_command_json"]
    monkeypatch.setattr(reconciler, "_observe_remote_state", Mock(side_effect=reconciler._RemoteObservationError("remote_observation_unavailable")))
    proxy = SimpleNamespace(raw_request=Mock())
    monkeypatch.setattr(reconciler, "_proxy", proxy)
    assert asyncio.run(reconciler._process_claimed_intent(ref, ref["claim_token"], "https://example.test", "synthetic",
        {"id": gid, "shared": False, "is_final": False})) == "retry"
    saved = repo.get_share_state_intent(ref["intent_id"])
    assert saved["status"] == "prepared" and saved["last_error_code"] == "remote_observation_unavailable"
    assert saved["remote_command_json"] == frozen
    proxy.raw_request.assert_not_called()


def test_non_comfy_public_copy_returns_original_objects():
    params, refs = {"prompt": "plain", "nested": [1, 2]}, references()
    before = copy.deepcopy((params, refs))
    result, result_refs = public(params, refs)
    assert result is params and result_refs is refs
    assert (params, refs) == before


def test_public_reference_project_survives_while_provenance_project_is_redacted():
    refs = references()
    refs[0].update(target_project_id="server-project", server_location={"project_id": "server-project"})
    params, clean_refs = public(metadata(), refs)
    assert clean_refs[0]["target_project_id"] == clean_refs[0]["server_location"]["project_id"] == "server-project"
    assert "target_project_id" not in params["comfy_input_provenance"][0]
    assert public(params, clean_refs) == (params, clean_refs)
    assert refs[0]["file_path"].startswith("/api/comfy/inputs/private/")


def test_redacted_roundtrip_non_dict_stored_comfy_params_are_not_protected(storage):
    gid = original()
    item = repo.export_bundle(gen_ids=[gid])["generations"][0]
    with db.get_connection() as conn:
        conn.execute("UPDATE generation SET origin='synced',params='[]' WHERE id=?", (gid,))
    repo.import_bundle_item(item, "me", "me")
    assert repo.get_generation(gid)["params"]["comfy_public"]["redacted"]


@pytest.mark.parametrize("location", ["workflow", "flat", "descriptions"])
def test_public_boundaries_and_legacy_replay_all_queries_and_private_keep(storage, monkeypatch, location):
    from app.routers import scene_keeps
    from app.repo.generation_rows import original_generation_metadata
    gid = original(counterexample(location))
    before = repo.get_generation(gid)
    with db.get_connection() as conn:
        conn.execute("UPDATE generation SET is_source=1 WHERE id=?", (gid,))
    monkeypatch.setattr(comfy_public_params, "shared_server_metadata", lambda: True)
    queries = [repo.get_history(gid)["target"], repo.get_history_graph(gid)["nodes"][0],
               repo.resolve_and_get(gid)[0], repo.search_sources(read_all=True)[0],
               repo.get_generations_with_materials([gid])[0][gid],
               repo.list_generations(account_uid="author")[0]]
    for row in queries:
        assert "private" not in json.dumps((row["params"], row["references"]))
    monkeypatch.setattr(scene_keeps, "require_agent_account", lambda request: {"creator_uid": "author", "email": "author@example.test"})
    monkeypatch.setattr(scene_keeps, "batch_view_member_projects", lambda *args: set())
    monkeypatch.setattr(scene_keeps, "can_view_generation_with_member_projects", lambda *args: True)
    text = json.dumps({"format": "mv-scene", "version": 1, "scene": {"cards": [{"genId": gid}]}})
    envelope, missing = scene_keeps.build_envelope(text, SimpleNamespace())
    assert missing == 0
    assert envelope["generations"][0]["params"] == before["params"]
    with original_generation_metadata():
        assert repo.get_generation(gid)["references"] == before["references"]
    assert "private" not in json.dumps(repo.get_generation(gid)["params"])


@pytest.mark.parametrize("location", ["workflow", "flat", "descriptions"])
def test_public_boundaries_and_legacy_replay_old_sender_and_reference_identity(storage, monkeypatch, location):
    from app.routers import publish
    gid = original(counterexample(location))
    before = repo.get_generation(gid)
    item = {"generation": {**before, "id": "legacy-sender", "origin": "local"},
            "asset": {"type": "image", "file_path": "https://example.test/other.png"}, "references": before["references"]}
    monkeypatch.setattr(comfy_public_params, "shared_server_metadata", lambda: True)
    request = SimpleNamespace(state=SimpleNamespace(account=None))
    publish.receive_published_bundle(publish.PublishBundleIn(bundle={"generations": [item]}), request)
    received = repo.resolve_and_get("legacy-sender")[0]
    with db.get_connection() as conn:
        raw = json.loads(conn.execute("SELECT params FROM generation WHERE id=?", (received["id"],)).fetchone()[0])
    assert "private" not in json.dumps(raw)
    assert received["references"][0]["content_sha"] == "a" * 64
    assert received["references"][0]["role"] == before["references"][0]["role"]
    assert received["references"][0]["asset_content_id"] == before["references"][0]["asset_content_id"]


def test_autogrow_public_metadata_preserves_binding_without_private_locations_roundtrip(storage, monkeypatch):
    gid = original({"comfy_workflow": "broken {", "12|image": "private.png"})
    item = repo.export_bundle(gen_ids=[gid])["generations"][0]
    db.flush_pool()
    monkeypatch.setenv("CONTENT_HUB_DB", str(storage / "receiver.db"))
    db.init_db()
    repo.ensure_default_worker()
    repo.import_bundle_item(item, "me", "me")
    received = repo.resolve_and_get(item["generation"]["id"])[0]
    with db.get_connection() as conn:
        conn.execute("UPDATE reference SET file_path='/api/comfy/inputs/new-private/new.png', source='new-private.png' "
                     "WHERE id=?", (received["references"][0]["id"],))
    again = repo.export_bundle(gen_ids=[received["id"]])["generations"][0]
    assert "private" not in json.dumps(again)
    assert again["generation"]["params"]["comfy_public"]["reason"] == "unparsed"
    assert again["generation"]["params"]["comfy_public"]["rerun_blocked"] is True
    assert again["references"][0]["content_sha"] == "a" * 64


def test_redacted_roundtrip_reference_id_collision_cannot_change_local_original(storage):
    gid = original()
    before = repo.get_generation(gid)
    item = repo.export_bundle(gen_ids=[gid])["generations"][0]
    item["generation"]["id"] = "new-shared"
    item["asset"]["file_path"] = "https://example.test/other.png"
    repo.import_bundle_item(item, "me", "me")
    assert repo.get_generation(gid)["references"] == before["references"]
    assert repo.resolve_and_get("new-shared")[0]["references"][0]["content_sha"] == "a" * 64


@pytest.mark.parametrize("match", ["id", "job_id", "url"])
def test_redacted_roundtrip_preserves_local_original(storage, monkeypatch, match):
    gid = original()
    before = repo.get_generation(gid)["params"]
    item = repo.export_bundle(gen_ids=[gid])["generations"][0]
    if match == "job_id":
        with db.get_connection() as conn:
            conn.execute("UPDATE generation SET job_id='job' WHERE id=?", (gid,))
        item["generation"]["id"] = "job"
    elif match == "url":
        item["generation"]["id"] = "other-anchor"
    repo.import_bundle_item(item, "me", "me")
    assert repo.get_generation(gid)["params"] == before
    monkeypatch.setattr(comfy_public_params, "shared_server_metadata", lambda: True)
    repo.import_bundle_item({**item, "generation": {**item["generation"], "params": before}}, "me", "me")
    with db.get_connection() as conn:
        stored = json.loads(conn.execute("SELECT params FROM generation WHERE id=?", (gid,)).fetchone()[0])
    assert "private" not in json.dumps(stored)
    assert stored["comfy_public"]["rerun_blocked"]


def test_redacted_roundtrip_does_not_trust_incoming_origin(storage):
    gid = original()
    with db.get_connection() as conn:
        conn.execute("UPDATE generation SET origin='synced' WHERE id=?", (gid,))
    item = repo.export_bundle(gen_ids=[gid])["generations"][0]
    item["generation"]["origin"] = "local"
    repo.import_bundle_item(item, "me", "me")
    assert repo.get_generation(gid)["params"]["comfy_public"]["rerun_blocked"]
    assert "private" not in json.dumps(repo.get_generation(gid)["params"])


@pytest.mark.parametrize("linked", [False, True])
def test_redacted_roundtrip_uses_only_this_database_run_link(storage, linked):
    from app.repo.comfy_run_records import link_comfy_run_origin
    from app.repo.asset_sync import storage_id
    gid = original()
    before = repo.get_generation(gid)["params"]
    with db.get_connection() as conn:
        conn.execute("UPDATE generation SET origin='synced' WHERE id=?", (gid,))
        if linked:
            link_comfy_run_origin(conn, {"database_id": storage_id(conn), "run_id": "run-local"}, gid, None)
        before["comfy_run"]["run_id"] = "run-local"
        conn.execute("UPDATE generation SET params=? WHERE id=?", (json.dumps(before), gid))
    item = repo.export_bundle(gen_ids=[gid])["generations"][0]
    repo.import_bundle_item(item, "me", "me")
    saved = repo.get_generation(gid)["params"]
    assert (saved == before) is linked
    assert ("comfy_public" in saved) is (not linked)


@pytest.mark.parametrize("location", ["workflow", "flat", "descriptions"])
def test_public_boundaries_and_legacy_replay_zip(storage, location):
    path = storage / "submitted.png"
    path.write_bytes(b"submitted")
    cid = "sha256:" + hashlib.sha256(path.read_bytes()).hexdigest()
    params = counterexample(location)
    archive = asset_bundle.build_bundle({"params": params, "assets": [{"type": "image", "asset_content_id": cid}], "references": [{"type": "image", "asset_content_id": cid, "role": "image", "position": 0}]}, lambda row, content_id: path)
    try:
        with zipfile.ZipFile(archive) as bundle:
            manifest = json.loads(bundle.read("manifest.json"))
            assert "private" not in json.dumps(manifest)
            assert manifest["params"]["comfy_workflow"]["3"]["inputs"]["prompt"] == "https://example.test/story"
            assert manifest["params"]["comfy_workflow"]["3"]["inputs"]["max_tokens"] == 4096
            assert bundle.read(manifest["references"][0]["path"]) == b"submitted"
    finally:
        archive.unlink()
