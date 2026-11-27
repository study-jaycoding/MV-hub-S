"""ComfyUI API 포맷 워크플로우 파싱 — 조절 가능한 파라미터/미디어 슬롯 감지.

animetic-enhancement 의 routers/workflow.py 순수 파싱 로직을 이식한 것.
차이: MV-hub-S 는 워크플로우를 전역 설정이 아니라 캔버스 Comfy 노드(씬 카드)에 저장하므로
config 의존을 걷어내고 exposed 집합을 인자로 받는다(stateless).

API 포맷 JSON = { "<node_id>": { class_type, _meta.title, inputs:{field: value} } } 평탄 객체.
input 값의 종류로 역할이 갈린다:
  - 스칼라(int/float/bool/str) = 조절 가능한 파라미터
  - [node_id, slot] 리스트        = 다른 노드 출력으로의 배선(조절 불가)
  - dict                          = 구조(제외)
"""
import re
import json
import math

IMAGE_CLASSES = {"LoadImage", "LoadImageMask"}
# 경로 입력형(절대경로 치환 가능) 영상 노드
VIDEO_PATH_CLASSES = {"VHS_LoadVideoPath"}
# 파일 선택형(ComfyUI input 폴더에 있어야 함) 영상 노드
VIDEO_FILE_CLASSES = {"VHS_LoadVideo", "LoadVideo"}
# 영상 노드에서 치환할 입력 필드 후보 (실제 JSON에 있는 것만 사용)
VIDEO_FIELD_CANDIDATES = ("video", "file", "path")

# 파라미터 팝업에 노출할 항목 큐레이션 — {class_type: {field: {label, choices}}}
# ★Seedance 등 대부분 노드의 선택지는 /object_info 동적 조회(extract_combo_choices)로 자동으로 붙는다.
#   여기엔 동적 조회로 안 잡히는 보조 라벨/선택지만 남긴다(하드코딩 최소화).
CURATED_PARAMS = {
    "ImageBlur": {
        "blur_radius": {"label": "blur_radius"},
        "sigma": {"label": "sigma"},
    },
    "ImpactSwitch": {
        "select": {"label": "블러 스위치 (1=블러, 2=원본)", "choices": [1, 2]},
    },
}


def _infer_type(val) -> str:
    return ("bool" if isinstance(val, bool)
            else "number" if isinstance(val, (int, float)) else "text")


def _field_entry(field: str, val, label=None, choices=None) -> dict:
    return {"field": field, "value": val, "type": _infer_type(val),
            "label": label or field, "choices": choices}


def _str_set(raw) -> set:
    """"node|field" 리스트 → 문자열 원소만 담은 set (malformed 방어)."""
    return {k for k in raw if isinstance(k, str)} if isinstance(raw, list) else set()


def _dict(v) -> dict:
    """dict 가 아니면 빈 dict (malformed 워크플로 방어 — inputs 가 list, _meta 가 문자열이어도
    .get()/.items() 에서 500 나지 않게)."""
    return v if isinstance(v, dict) else {}


def _scalar_choices(raw) -> list | None:
    """리스트가 순수 스칼라(str/int/float, bool 제외)면 그 리스트, 아니면 None."""
    if not isinstance(raw, (list, tuple)) or not raw:
        return None
    if all(isinstance(x, (str, int, float)) and not isinstance(x, bool) for x in raw):
        return list(raw)
    return None


def _merge_choices(out: dict, field: str, choices: list | None) -> None:
    """field 의 선택지에 합집합 병합(순서 보존). DYNAMICCOMBO 는 모델별 sub-field 가 조금씩 달라도
    누락 없이 모으기 위해 덮어쓰기 대신 합집합을 쓴다."""
    if not choices:
        return
    cur = out.setdefault(field, [])
    for ch in choices:
        if ch not in cur:
            cur.append(ch)


def _combo_choices_from_spec(spec) -> list | None:
    """일반 COMBO 위젯 스펙에서 선택지 추출. 구형(첫 원소가 리스트)·신형("COMBO"+opts.options) 모두.
    DYNAMICCOMBO 나 스칼라(INT/STRING/BOOLEAN/AUTOGROW 등)는 여기서 None(별도/미대상)."""
    if not isinstance(spec, (list, tuple)) or not spec:
        return None
    first = spec[0]
    if isinstance(first, list):                       # 구형: 후보 리스트가 첫 원소
        return _scalar_choices(first)
    type_name = str(first or "").upper()
    if "DYNAMICCOMBO" in type_name or "COMBO" not in type_name:
        return None
    if len(spec) > 1 and isinstance(spec[1], dict):   # 신형: opts.options
        return _scalar_choices(spec[1].get("options"))
    return None


def extract_combo_choices(object_info: dict, class_type: str) -> dict:
    """ComfyUI /object_info 에서 COMBO/DYNAMICCOMBO 후보를 {field: [choices]} 로 뽑는다.
      · 일반 COMBO: 구형(첫 원소=리스트) / 신형("COMBO"+opts.options).
      · DYNAMICCOMBO(예: Seedance 의 model): selector 선택지 = 각 option 의 key,
        그 하위 sub-field 는 평탄 점표기 "<field>.<sub>" 로 편다(워크플로 입력키와 일치).
    INT/STRING/BOOLEAN/AUTOGROW 등 options 없는 타입은 자연 제외(→ 텍스트/숫자 입력)."""
    node = _dict(_dict(object_info).get(class_type))
    inp = _dict(node.get("input"))
    out: dict = {}
    for section in ("required", "optional"):
        for field, spec in _dict(inp.get(section)).items():
            if not isinstance(spec, (list, tuple)) or not spec:
                continue
            type_name = str(spec[0] or "").upper()
            opts = spec[1] if len(spec) > 1 and isinstance(spec[1], dict) else {}
            if "DYNAMICCOMBO" in type_name:
                options = opts.get("options")
                if not isinstance(options, list):
                    continue
                # selector 자체 선택지 = 각 option 의 key(모델명 등)
                keys = [o.get("key") for o in options
                        if isinstance(o, dict) and isinstance(o.get("key"), (str, int, float))
                        and not isinstance(o.get("key"), bool)]
                _merge_choices(out, field, keys)
                # 각 option 의 inputs 안 COMBO sub-field → "<field>.<sub>" 로 편다(합집합)
                for o in options:
                    o_inp = _dict(_dict(o).get("inputs"))
                    for sub_section in ("required", "optional"):
                        for sub_field, sub_spec in _dict(o_inp.get(sub_section)).items():
                            _merge_choices(out, f"{field}.{sub_field}",
                                           _combo_choices_from_spec(sub_spec))
                continue
            _merge_choices(out, field, _combo_choices_from_spec(spec))
    return out


_DEFINITION_LIMIT = 4096
_CLASS_BYTES = 1024 * 1024
_TOTAL_BYTES = 8 * _CLASS_BYTES
_SEEDANCE_OPTIONS = {"Seedance 2.5", "Seedance 2.0", "Seedance 2.0 Fast", "Seedance 2.0 Mini"}


def image_group_supported(class_type, path, selectors):
    if class_type == "MiniMaxH3ReferenceToVideo" and path == "ref_images" and not selectors:
        return True
    # V2 에만 있는 2.5 Draft·Flash — 원본(ComfyUI master nodes_bytedance.py)에서 2.5 와 같은 _seedance25_reference_inputs 확인
    options = _SEEDANCE_OPTIONS | ({"Seedance 2.5 Draft", "Seedance 2.5 Flash"} if class_type == "ByteDance2ReferenceNodeV2" else set())
    return (class_type in {"ByteDance2ReferenceNode", "ByteDance2ReferenceNodeV2"}
            and path == "model.reference_images" and len(selectors) == 1
            and selectors[0][0] == "model" and selectors[0][1] in options)


def _input_definitions(node, class_type):
    """Bounded, public schema; never expose hidden inputs or upload file choices."""
    count = 0

    def collect(raw, prefix="", selectors=(), depth=0):
        nonlocal count
        if depth > 8:
            raise ValueError("depth")
        result, seen = [], set()
        for section in ("required", "optional"):
            fields = _dict(_dict(raw).get(section))
            for field, spec in fields.items():
                count += 1
                if count > _DEFINITION_LIMIT or not isinstance(field, str) or not field or "|" in field:
                    raise ValueError("definition limit or name")
                if field in seen or not isinstance(spec, (list, tuple)) or not spec:
                    raise ValueError("ambiguous input")
                seen.add(field)
                if re.search(r"(^|_)(api_key|token|password|secret|authorization|cookie|credentials?)(_|$)", field.lower()):
                    continue
                kind = spec[0] if isinstance(spec[0], str) else "COMBO"
                opts = _dict(spec[1]) if len(spec) > 1 else {}
                path = prefix + field
                upload = any(opts.get(key) for key in ("image_upload", "video_upload", "audio_upload", "file_upload"))
                upload |= not prefix and ((class_type in IMAGE_CLASSES and field == "image")
                                          or (class_type == "LoadAudio" and field == "audio")
                                          or (class_type in VIDEO_PATH_CLASSES | VIDEO_FILE_CLASSES and field in VIDEO_FIELD_CANDIDATES))
                entry = {"field": field, "type": kind, "required": section == "required",
                         "forceInput": opts.get("forceInput") is True,
                         "widget": bool(re.fullmatch("INT|FLOAT|STRING|BOOLEAN|COMBO", kind)) and opts.get("forceInput") is not True,
                         "upload": upload}
                for key in ("default", "min", "max", "step", "multiline"):
                    value = opts.get(key)
                    if not upload and isinstance(value, (str, int, float, bool)):
                        entry[key] = value
                if "DYNAMICCOMBO" in kind:
                    entry["widget"] = True
                    options = opts.get("options")
                    if not isinstance(options, list):
                        raise ValueError("options")
                    entry["options"] = []
                    keys = []
                    for option in options:
                        count += 1
                        key = _dict(option).get("key")
                        if count > _DEFINITION_LIMIT or not isinstance(key, (str, int, float)) or isinstance(key, bool) or key in keys:
                            raise ValueError("option key")
                        keys.append(key)
                        entry["options"].append({"key": key, "inputs": collect(option.get("inputs"), path + ".", (*selectors, (path, key)), depth + 1)})
                elif kind == "COMFY_AUTOGROW_V3":
                    template = _dict(opts.get("template"))
                    names = template.get("names")
                    if names is None:
                        prefix_name, maximum = template.get("prefix"), template.get("max")
                        if not isinstance(prefix_name, str) or type(maximum) is not int or not 1 <= maximum <= 100:
                            raise ValueError("autogrow prefix")
                        names = [prefix_name + str(i) for i in range(maximum)]
                    if (not isinstance(names, list) or not names or any(not isinstance(n, str) or not n or "." in n or "|" in n for n in names)
                            or len(names) > 100 or len(set(names)) != len(names)):
                        raise ValueError("autogrow names")
                    count += len(names)
                    if count > _DEFINITION_LIMIT:
                        raise ValueError("autogrow definition limit")
                    minimum = template.get("min")
                    if type(minimum) is not int or not 0 <= minimum <= len(names):
                        raise ValueError("autogrow min")
                    templates = collect(template.get("input"), path + ".", selectors, depth + 1)
                    if len(templates) != 1 or templates[0].get("options") is not None or templates[0].get("autogrow") is not None:
                        raise ValueError("autogrow template")
                    first = templates[0]
                    entry["autogrow"] = {"names": names, "min": minimum, "type": first["type"],
                                         "template_required": first["required"],
                                         "injectable": first["type"] in {"VIDEO", "AUDIO"} or (first["type"] == "IMAGE" and image_group_supported(class_type, path, selectors))}
                else:
                    choices = _combo_choices_from_spec(spec)
                    if choices and not upload:
                        entry["choices"] = choices
                result.append(entry)
        return result

    return collect(node.get("input"))


def active_inputs(metadata, values):
    """Exact flattened paths, plus only provably inactive paths (including links)."""
    if not metadata or metadata.get("incomplete") or "input_definitions" not in metadata:
        raise ValueError("노드 정보 불완전 — 입력 지원을 확인할 수 없습니다")
    active, all_paths, claimed = {}, set(), set()

    def walk(definitions, prefix="", enabled=True):
        for definition in definitions:
            path = prefix + definition["field"]
            if "autogrow" in definition:
                paths = [path + "." + name for name in definition["autogrow"]["names"]]
            else:
                paths = [path]
            all_paths.update(paths)
            if enabled:
                if path in claimed or any(p in claimed for p in paths):
                    raise ValueError("모호한 입력 경로")
                active[path] = definition
                claimed.update([path, *paths])
            if "options" in definition:
                selected = values.get(path)
                matches = [option for option in definition["options"] if not isinstance(selected, (bool, list, dict)) and option["key"] == selected]
                if enabled and len(matches) != 1:
                    raise ValueError("모델 선택값을 확인할 수 없습니다")
                for option in definition["options"]:
                    walk(option["inputs"], path + ".", enabled and option in matches)
    walk(metadata["input_definitions"])
    expanded = set(active)
    for path, definition in active.items():
        if "autogrow" in definition:
            expanded.update(path + "." + name for name in definition["autogrow"]["names"])
    return active, all_paths - expanded


def validate_scalar(value, definition):
    kind = definition["type"]
    valid = ((kind == "STRING" and isinstance(value, str)) or (kind == "BOOLEAN" and type(value) is bool)
             or (kind == "INT" and type(value) is int)
             or (kind == "FLOAT" and type(value) in (int, float) and math.isfinite(value)))
    choices = definition.get("choices")
    if "options" in definition:
        choices = [option["key"] for option in definition["options"]]
    if choices is not None:
        valid = not isinstance(value, (bool, list, dict)) and any(value == choice for choice in choices)
    if not valid:
        raise ValueError("입력 값 종류 또는 선택지가 올바르지 않습니다")
    if type(value) in (int, float) and (value < definition.get("min", -math.inf) or value > definition.get("max", math.inf)):
        raise ValueError("입력 값 범위를 벗어났습니다")


def extract_node_metadata(object_info: dict, class_types) -> dict:
    """사용 중인 클래스의 소켓 계약만 반환한다. API 여부는 명시된 bool만 믿는다."""
    out = {}
    total_bytes = 0
    for class_type in sorted(set(class_types)):
        node = _dict(_dict(object_info).get(class_type))
        if not node:
            continue
        inputs = {}

        def collect_types(definitions, prefix=""):
            for definition in definitions:
                key, kind = prefix + definition["field"], definition["type"]
                inputs[key] = kind if key not in inputs or inputs[key] == kind else None
                for option in definition.get("options", []):
                    collect_types(option["inputs"], key + ".")

        try:
            definitions = _input_definitions(node, class_type)
            size = len(json.dumps(definitions, ensure_ascii=True).encode())
            if size > _CLASS_BYTES or total_bytes + size > _TOTAL_BYTES:
                raise ValueError("metadata bytes")
            incomplete = False
            collect_types(definitions)
        except (ValueError, TypeError, RecursionError):
            definitions, incomplete, inputs = [], True, {}
        kinds = node.get("output")
        names = node.get("output_name")
        kinds = kinds if isinstance(kinds, list) else []
        names = names if isinstance(names, list) else []
        out[class_type] = {
            "input_definitions": definitions, "incomplete": incomplete,
            "autogrow": {definition["field"]: {**definition["autogrow"],
                         "image_injectable": definition["autogrow"]["type"] == "IMAGE" and definition["autogrow"]["injectable"]}
                         for definition in definitions if "autogrow" in definition},
            "input_types": inputs,
            "outputs": [{"index": index,
                         "name": names[index] if index < len(names) and isinstance(names[index], str) else None,
                         "type": kind if isinstance(kind, str) else None}
                        for index, kind in enumerate(kinds)],
            "api_node": node.get("api_node") if isinstance(node.get("api_node"), bool) else None,
        }
        size = len(json.dumps(out[class_type], ensure_ascii=True).encode())
        if size > _CLASS_BYTES or total_bytes + size > _TOTAL_BYTES:
            out[class_type] = {"input_definitions": [], "incomplete": True, "input_types": {}, "outputs": [],
                               "api_node": out[class_type]["api_node"]}
            size = len(json.dumps(out[class_type]).encode())
        total_bytes += size
    return out


def detect_slots(wf: dict, exposed=None) -> dict:
    """API 포맷 JSON에서 이미지/영상 슬롯과 노출된 조절 파라미터를 감지한다.
    필드명은 추측하지 않고 실제 inputs에 존재하는 키만 대상으로 한다.
    exposed=노출 선택한 파라미터 집합("node|field", 체크한 것만). 없으면 params 는 빈 목록."""
    if not isinstance(wf, dict) or not wf:
        raise ValueError("빈 JSON")
    exposed = _str_set(exposed) if not isinstance(exposed, set) else exposed
    image_slots, video_slots, audio_slots, unknown_video_like = [], [], [], []

    for node_id, node in wf.items():
        if not isinstance(node, dict) or "class_type" not in node:
            # UI 포맷(nodes 배열)이면 여기 걸림
            raise ValueError(
                "API 포맷이 아닙니다. ComfyUI에서 'Export (API)'로 내보낸 JSON을 사용하세요."
            )
        ct = node["class_type"]
        inputs = _dict(node.get("inputs"))
        title = _dict(node.get("_meta")).get("title") or ct

        if ct in IMAGE_CLASSES:
            image_slots.append({
                "node_id": node_id, "title": title, "class_type": ct,
                "field": "image", "current": inputs.get("image"),
            })
        elif ct == "LoadAudio":
            audio_slots.append({"node_id": node_id, "title": title, "class_type": ct,
                                "field": "audio", "current": inputs.get("audio")})
        elif ct in VIDEO_PATH_CLASSES or ct in VIDEO_FILE_CLASSES:
            field = next((f for f in VIDEO_FIELD_CANDIDATES
                          if isinstance(inputs.get(f), str)), None)
            if field is None:
                raise ValueError(
                    f"영상 노드 {node_id}({ct})에서 치환할 문자열 입력을 찾지 못했습니다: "
                    f"{list(inputs.keys())}"
                )
            video_slots.append({
                "node_id": node_id, "title": title, "class_type": ct,
                "field": field, "current": inputs.get(field),
                "mode": "path" if ct in VIDEO_PATH_CLASSES else "file",
            })
        elif re.search(r"loadvideo|videoload", ct, re.IGNORECASE):
            # 모르는 커스텀 영상 노드 — 감지만 하고 사용자에게 알림
            unknown_video_like.append({"node_id": node_id, "class_type": ct,
                                       "inputs": list(inputs.keys())})

    # 이미지 슬롯을 "참조되는 소켓 번호" 순으로 정렬 (예: reference_images.image_1 을
    # 받는 노드가 1번). 이미지를 일부만 지정할 때 image_1 부터 채워지게 하기 위함.
    def socket_order(node_id: str):
        best = None
        for node in wf.values():
            for key, val in _dict(node.get("inputs")).items():
                if isinstance(val, list) and len(val) == 2 and str(val[0]) == node_id:
                    m = re.search(r"(\d+)\s*$", key)
                    if m:
                        n = int(m.group(1))
                        best = n if best is None else min(best, n)
        return best

    image_slots.sort(key=lambda s: (
        (order := socket_order(s["node_id"])) is None, order or 0, s["node_id"]))

    # 조절 가능한 파라미터: 사용자가 노출(체크)한 것만. CURATED 는 라벨/choices 만 제공.
    # 이미지/영상 슬롯 필드는 별도 처리하므로 파라미터에서 제외한다.
    slot_keys = {(s["node_id"], s["field"]) for s in (image_slots + video_slots + audio_slots)}
    params = []
    for node_id, node in wf.items():
        curated = CURATED_PARAMS.get(node["class_type"]) or {}
        inputs = _dict(node.get("inputs"))
        fields = []
        for key, val in inputs.items():
            if (isinstance(val, (list, dict)) or (node_id, key) in slot_keys
                    or f"{node_id}|{key}" not in exposed):
                continue
            spec = curated.get(key) or {}
            fields.append(_field_entry(key, val, spec.get("label"), spec.get("choices")))
        if fields:
            params.append({
                "node_id": node_id,
                "title": _dict(node.get("_meta")).get("title") or node["class_type"],
                "fields": fields,
            })

    return {"image_slots": image_slots, "video_slots": video_slots, "audio_slots": audio_slots,
            "unknown_video_like": unknown_video_like, "node_count": len(wf),
            "params": params}


def param_candidates(wf: dict, exposed=None) -> list:
    """노출 선택 UI 용 — 워크플로우의 조절 가능한 primitive 입력 후보 전체.
    슬롯 필드·링크(list)·구조(dict) 입력은 제외.
    curated=CURATED 에 라벨/choices 가 있는 필드(드롭다운 제공, 노출 강제 아님).
    exposed 로 각 후보의 현재 체크 여부를 표시."""
    exposed = _str_set(exposed) if not isinstance(exposed, set) else exposed
    slots = detect_slots(wf, exposed)
    slot_keys = {(s["node_id"], s["field"])
                 for s in (slots["image_slots"] + slots["video_slots"] + slots["audio_slots"])}
    out = []
    for node_id, node in wf.items():
        ct = node["class_type"]
        curated = CURATED_PARAMS.get(ct) or {}
        title = _dict(node.get("_meta")).get("title") or ct
        for key, val in _dict(node.get("inputs")).items():
            if isinstance(val, (list, dict)) or (node_id, key) in slot_keys:
                continue  # 링크/구조/슬롯은 조절 대상 아님
            spec = curated.get(key) or {}
            out.append({
                "node_id": node_id, "class_type": ct, "title": title,
                "field": key, "value": val, "type": _infer_type(val),
                "label": spec.get("label") or key,
                "choices": spec.get("choices"),  # 드롭다운 후보(있으면)
                "curated": key in curated,  # 라벨/드롭다운 제공(노출 강제 아님)
                "exposed": f"{node_id}|{key}" in exposed,
            })
    return out
