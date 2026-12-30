// 허브가 GET /api/auth/config 의 정상 응답으로 알린 기능 표식. 미확인과 확인된 빈 목록은 구분한다.
//  request_retry_v1 = 생성·Comfy 요청을 답이 없을 때 같은 요청표로 한 번 더 보내도 되는 허브(계정 확인 + run_key 장부, Jay 결정 2A).
let features = new Set<string>();
export const ASSET_DESTINATIONS_FEATURE = "generation_asset_destinations_v1";
let known = false;
let resolveKnown!: () => void;
const ready = new Promise<void>((resolve) => { resolveKnown = resolve; });
export const hubFeaturesKnown = (): boolean => known;
export const waitForHubFeatures = (): Promise<void> => ready;
const listeners = new Set<() => void>();
export function subscribeHubFeatures(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

export function setHubFeatures(list: unknown): void {
  features = new Set(Array.isArray(list) ? list.filter((item): item is string => typeof item === "string") : []);
  known = true;
  resolveKnown();
  listeners.forEach((fn) => fn());
}

export const hubHasFeature = (name: string): boolean => features.has(name);

export const EDIT_STATE_FEATURE = "edit_state_v1";
export const REQUEST_RETRY_FEATURE = "request_retry_v1";
export const COMFY_CANVAS_RUNS_FEATURE = "comfy_canvas_runs_v1";
export const COMFY_INPUT_BINDING_FEATURE = "comfy_input_binding_v1";
/** MV Agent 옆 칸 — 로컬 허브가 알린다(기본 켜짐 · `CONTENT_HUB_AGENT_CHAT=0` 이면 꺼짐, 공유 서버는 안 붙음). */
export const AGENT_CHAT_FEATURE = "agent_chat_v1";
// MV Agent 칸의 Claude 연결 경로(/api/agent-chat/claude)를 아는 허브 — 없으면 연결 안내 대신 엔진 사유만 보인다.
export const AGENT_CHAT_CONNECT_FEATURE = "agent_chat_connect_v1";
/** 이 탭의 계정 범위(`acct:<email>` | `local`) — 허브가 그사이 다른 계정으로 바뀌었으면 실행 전에 거절한다(backend deps.expected_account_differs). */
export const EXPECT_ACCOUNT_HEADER = "X-MVHub-Expect-Account";

export const EXTERNAL_SCREEN_FEATURE = "external_screen";

// KT 샷·모델 목록과 모델마다의 추가 옵션까지 아는 이 PC 의 허브(/api/app-windows/kt-*)
export const KT_OPTIONS_FEATURE = "kt_options_v1";
export const KT_LIBRARY_FEATURE = "kt_library_v1";
// 첫 프레임 역할에 이미지 두 장이면 [시작, 끝]으로 받는 허브
export const KT_FRAMES_FEATURE = "kt_frames_v1";
export const KT_MEDIA_FEATURE = "kt_media_v1";
export const KT_SET_FEATURE = "kt_set_v1";
export const KT_REFERENCES_FEATURE = "kt_references_v1";
export const KT_RESULT_FEATURE = "kt_result_v1";
// KT 생성 큐 등록(/api/app-windows/kt-submit) — 기본 켜짐, 허브 환경값 CONTENT_HUB_KT_SUBMIT=0 이면 끔
export const KT_SUBMIT_FEATURE = "kt_submit_v1";

export const COMFY_DYNAMIC_INPUTS_FEATURE = "comfy_dynamic_inputs_v1";
export const COMFY_SET_DESTINATION_FEATURE = "comfy_set_destination_v1";
