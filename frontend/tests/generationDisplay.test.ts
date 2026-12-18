// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import {
  assetDestinationErrorMessage,
  generationIssueFor,
  generationStatusLabelFor,
  generationStatusTitle,
  isRecoveryRequired,
  recoveryCardText,
} from "../src/lib/generationDisplay";
import { setLang } from "../src/lib/i18n";

it("asset_destination_errors_are_localized", () => {
  try {
    for (const lang of ["ko", "en"] as const) {
      setLang(lang);
      const unreachable = assetDestinationErrorMessage({ status: 503, detail: "asset_root_unreachable", notStarted: true });
      const busy = assetDestinationErrorMessage({ status: 503, detail: "asset_root_check_busy", notStarted: true });
      expect(unreachable).toContain(lang === "ko" ? "대상 폴더에 연결할 수 없습니다" : "Cannot reach the destination folder");
      expect(busy).toContain(lang === "ko" ? "확인 작업이 많습니다" : "Too many destination folder checks");
      if (lang === "en") expect(`${unreachable} ${busy}`).not.toMatch(/[가-힣]/);
    }
    for (const error of [null, new Error("asset_root_unreachable"), { status: 503, detail: "asset_root_unreachable" },
      { status: 503, detail: "unknown", notStarted: true }, { status: 500, detail: "asset_root_unreachable", notStarted: true }])
      expect(assetDestinationErrorMessage(error)).toBeNull();
  } finally { setLang("ko"); }
});

describe("실행 단계 계약 — 백엔드 어휘를 빠짐없이 사람 말로 보여준다", () => {
  // 백엔드가 gen_request.status 에 넣거나 살아 있는 단계로 취급하는 값 전부.
  //  출처: backend/app/repo/gen_requests.py(_AMBIGUOUS_ACTIVE_PHASES),
  //       backend/app/repo/trash.py(_NONTERMINAL_REQUEST_PHASES, 'canceled'),
  //       backend/app/repo/generations.py('done'/'failed').
  //  백엔드에 단계가 늘면 이 목록도 늘리고 라벨을 채워야 한다 — 안 그러면 툴팁에 영문이 샌다.
  const BACKEND_PHASES = [
    "preparing", "pending", "claimed", "submitting", "running", "tracking",
    "verifying", "blocked", "recovery_required", "done", "failed", "canceled",
  ];

  it("모든 단계가 내부 값 그대로 노출되지 않는다", () => {
    for (const phase of BACKEND_PHASES) {
      const label = generationStatusLabelFor("running", null, phase);
      expect(label, phase + " 라벨 없음").not.toBe(phase);
      const title = generationStatusTitle("running", null, phase);
      expect(title, phase + " 툴팁에 영문 생값").not.toContain("단계: " + phase);
    }
  });

  it("삭제로 취소된 뒤 복원한 카드는 '취소됨' 으로 보인다", () => {
    // trash.restore_from_trash 는 generation.status 를 failed 로 두고
    //  gen_request.status 는 canceled 로 남긴다 — 실제 종료 사유는 취소다.
    expect(generationStatusLabelFor("failed", null, "canceled")).toBe("취소됨");
    expect(generationStatusTitle("failed", null, "canceled")).toContain("단계: 취소됨");
    setLang("en");
    expect(generationStatusLabelFor("failed", null, "canceled")).toBe("Canceled");
    setLang("ko");
  });
});

describe("generation execution phase display", () => {
  it("generation status보다 상세 실행 단계를 우선 표시한다", () => {
    expect(generationStatusLabelFor("pending", null, "preparing")).toBe("요청 준비 중");
    expect(generationStatusLabelFor("running", null, "submitting")).toBe("제출 중");
    expect(generationStatusLabelFor("running", null, "tracking")).toBe("생성 중");
    expect(generationStatusLabelFor("running", null, "verifying")).toBe("확인 중");
    expect(generationStatusLabelFor("running", null, "blocked")).toBe("조치 필요");
    expect(generationStatusLabelFor("running", null, "recovery_required")).toBe(
      "제출 확인 필요",
    );
  });

  it("공급자 원시 상태와 확인 시각을 진단 제목에 보존한다", () => {
    const title = generationStatusTitle(
      "running",
      null,
      "verifying",
      "brand_new_provider_state",
      "2026-08-11 00:00:00",
      "2026-08-11 00:00:30",
    );
    expect(title).toContain("단계: 확인 중");
    expect(title).toContain("Higgsfield 상태: brand_new_provider_state");
    expect(title).toContain("마지막 확인:");
    expect(title).toContain("다음 확인:");
  });
});

describe("영어로 바꾸면 상태 문구도 영어로 나온다", () => {
  // 설정의 한글/English 는 localStorage 에 남는다 — 다른 시험에 새지 않게 되돌린다.
  afterEach(() => setLang("ko"));

  it("단계 문구 전부가 영어로 바뀐다", () => {
    setLang("en");
    expect(generationStatusLabelFor("pending", null, "preparing")).toBe("Preparing");
    expect(generationStatusLabelFor("pending", null, "pending")).toBe("Queued");
    expect(generationStatusLabelFor("running", null, "claimed")).toBe("Starting");
    expect(generationStatusLabelFor("running", null, "submitting")).toBe("Submitting");
    expect(generationStatusLabelFor("running", null, "tracking")).toBe("Generating");
    expect(generationStatusLabelFor("running", null, "verifying")).toBe("Checking");
    expect(generationStatusLabelFor("running", null, "blocked")).toBe("Action needed");
    expect(generationStatusLabelFor("running", null, "recovery_required")).toBe("Submission check needed");
    expect(generationStatusLabelFor("done", null, "done")).toBe("Done");
    expect(generationStatusLabelFor("failed", null, "failed")).toBe("Failed");
  });

  it("단계 정보가 없어도, 툴팁 앞말도 함께 영어가 된다", () => {
    setLang("en");
    expect(generationStatusLabelFor("running", null, null)).toBe("Generating");
    expect(generationStatusLabelFor("nsfw", null, null)).toBe("NSFW blocked");
    const title = generationStatusTitle("running", null, "submitting", "queued", null, null);
    expect(title).toContain("Phase: Submitting");
    expect(title).toContain("Higgsfield status: queued");
  });

  it("한글로 되돌리면 한국어로 돌아온다 — 새로고침 없이 바뀌어야 한다", () => {
    setLang("en");
    expect(generationStatusLabelFor("running", null, "submitting")).toBe("Submitting");
    setLang("ko");
    expect(generationStatusLabelFor("running", null, "submitting")).toBe("제출 중");
  });
});

describe("오류 원인 안내는 상태를 바꾸지 않고 필요한 카드에만 표시한다", () => {
  const creditError = "CLI 실패: Error: You've reached your monthly workspace group credit limit. Ask your workspace admin to increase the group limit or wait until it resets. — cmd: generate create seedance_2_5 --mode omni_reference";
  // 서버가 '제출 확인 필요'로 저장하는 모양 그대로 — 진단 안의 줄바꿈은 서버가 지워 "end_imageHint" 로 붙는다(repo/gen_requests.py).
  //  CLI 원문은 2026-10-28 견적 실측(Mini 오디오만 → exit 4)과 `model get seedance_2_0_mini` rules.
  const seedanceAudioError =
    "HF 확인 필요 — 외부 제출 여부가 불명확하여 자동 재생성을 차단했습니다\n제출 진단: CLI 실패: Error: audio_references require at least one image, video, start_image, or end_imageHint: Run: higgsfield model get seedance_2_0_mini — cmd: generate create seedance_2_0_mini --audio-references 11111111-1111-1111-1111-111111111111";
  const seedanceAudioLimitError = seedanceAudioError.replace(
    "audio_references require at least one image, video, start_image, or end_image",
    "at most 3 audio_references are allowed",
  );
  afterEach(() => setLang("ko"));

  it("Seedance 오디오 규칙 거부(CLI 원문)는 원인과 새로 만드는 방법을 한국어로 안내한다", () => {
    for (const error of [seedanceAudioError, seedanceAudioLimitError]) {
      const issue = generationIssueFor("running", error, "recovery_required");
      expect(issue?.title, error).toBe("Seedance 오디오 레퍼런스 규칙");
      expect(issue?.detail).toContain("오디오만");
      expect(issue?.action).toContain("3개 이하");
      expect(generationIssueFor("failed", error)?.title).toBe("Seedance 오디오 레퍼런스 규칙");
      expect(generationStatusLabelFor("running", error, "recovery_required")).toBe("Seedance 오디오 레퍼런스 규칙");
      const title = generationStatusTitle("running", error, "recovery_required");
      expect(title).toContain("Seedance 오디오 레퍼런스 규칙:");
      expect(title).toContain("자동 재실행 안 함 · 제출 확인 필요");
      expect(title).toContain(error);
    }
  });

  it("다른 오류 글·명령 인자 속 같은 글·진행 중 카드는 Seedance 규칙으로 안내하지 않는다", () => {
    // grok_video_v15 의 비슷한 규칙(다른 문구)
    expect(generationIssueFor("failed", "CLI 실패: Error: audio_references require at least one image reference")).toBeNull();
    const inArgs = "CLI 실패: Error: Invalid media UUID — cmd: generate create seedance_2_0_mini --prompt at most 3 audio_references are allowed";
    expect(generationIssueFor("failed", inArgs)?.title).toBe("입력값 확인");
    expect(generationIssueFor("failed", creditError)?.title).toBe("크레딧 한도 초과");
    expect(generationIssueFor("running", seedanceAudioError, "tracking")).toBeNull();
    expect(generationIssueFor("done", seedanceAudioError, "recovery_required")).toBeNull();
  });

  it("부분 응답·JSON 의 사용자 글은 Seedance 거부로 보지 않고, JSON 오류 필드의 규칙 문구는 알아본다", () => {
    // 제출 여부가 불명확한 타임아웃 카드에 '작업 전 거부·새로 생성'을 안내하면 안 된다(Codex G5 반례).
    const partial = 'CLI 타임아웃(부분출력): {"prompt":"at most 3 audio_references are allowed"}';
    expect(generationIssueFor("running", partial, "recovery_required")?.title).toBe("통신 확인 필요");
    expect(generationIssueFor("running", seedanceAudioError.replace(/CLI 실패: .*$/, partial), "recovery_required")?.title)
      .toBe("통신 확인 필요");
    expect(generationIssueFor("failed", "CLI JSON 파싱 실패(비-JSON 출력): at most 3 audio_references are allowed")).toBeNull();
    expect(generationIssueFor("failed", 'CLI 실패: {"prompt":"at most 3 audio_references are allowed"}')).toBeNull();
    expect(generationIssueFor("failed", "CLI 실패: Error: Invalid input\nprompt: at most 3 audio_references are allowed")?.title)
      .toBe("입력값 확인");
    expect(generationIssueFor("failed", 'CLI 실패: {"error":{"message":"at most 3 audio_references are allowed"}}')?.title)
      .toBe("Seedance 오디오 레퍼런스 규칙");
  });

  it("여러 줄 프롬프트·본문 경계 뒤의 글은 Seedance 거부로 보지 않는다", () => {
    // Codex G6 반례 — 경계 뒤의 줄은 사용자 글이다. 공용 분류처럼 'prompt:' 에서 멈춰야 한다.
    expect(generationIssueFor("failed", 'CLI 실패: {"error":"Invalid input\\nprompt:\\nat most 3 audio_references are allowed"}')?.title)
      .toBe("입력값 확인");
    expect(generationIssueFor("failed", "CLI 실패: Error: Invalid input\nbody:\nat most 3 audio_references are allowed")?.title)
      .toBe("입력값 확인");
  });

  it("오류 필드 안의 객체·배열 메시지는 알아보고, 오류 필드가 아닌 키는 보지 않는다", () => {
    for (const error of [
      'CLI 실패: {"detail":{"message":"at most 3 audio_references are allowed"}}',
      'CLI 실패: {"detail":[{"loc":["body","prompt"],"msg":"at most 3 audio_references are allowed"}]}',
    ]) {
      expect(generationIssueFor("failed", error)?.title, error).toBe("Seedance 오디오 레퍼런스 규칙");
    }
    // 오류 필드가 아닌 키(사용자 입력)는 객체·배열 안이어도 보지 않는다.
    expect(generationIssueFor("failed", 'CLI 실패: {"detail":[{"msg":"bad","input":"at most 3 audio_references are allowed"}]}')).toBeNull();
  });

  it("그룹 사용 한도를 잔액 부족과 구분하고 관리자 조치를 안내한다", () => {
    const issue = generationIssueFor("running", creditError, "recovery_required");
    expect(issue?.code).toBe("group_credit_limit");
    expect(issue?.title).toBe("크레딧 한도 초과");
    expect(issue?.detail).toContain("월간");
    expect(issue?.action).toContain("관리자");
    expect(issue?.action).not.toContain("충전");
    expect(generationStatusLabelFor("running", creditError, "recovery_required")).toBe("크레딧 한도 초과");
  });

  it("실패·차단·제출확인에서만 원인을 표시한다", () => {
    expect(generationIssueFor("failed", creditError)?.code).toBe("group_credit_limit");
    expect(generationIssueFor("running", creditError, "blocked")?.code).toBe("group_credit_limit");
    expect(generationIssueFor("running", creditError, "failed")?.code).toBe("group_credit_limit");
    expect(generationIssueFor("running", creditError)).toBeNull();
    expect(generationIssueFor("pending", creditError)).toBeNull();
    expect(generationIssueFor("unknown", creditError)).toBeNull();
  });

  it("성공·취소·NSFW 상태와 실제 진행 단계는 오래된 오류로 덮지 않는다", () => {
    for (const status of ["done", "canceled", "nsfw"]) {
      expect(generationIssueFor(status, creditError, "recovery_required")).toBeNull();
    }
    expect(generationStatusLabelFor("done", creditError, "recovery_required")).toBe("완료");
    expect(generationStatusLabelFor("nsfw", creditError, "recovery_required")).toBe("NSFW 차단");
    expect(generationStatusLabelFor("failed", creditError, "canceled")).toBe("취소됨");
    for (const phase of ["preparing", "pending", "claimed", "submitting", "tracking", "verifying", "running", "done", "canceled"]) {
      expect(generationIssueFor("failed", creditError, phase), phase).toBeNull();
      expect(generationStatusLabelFor("failed", creditError, phase), phase).not.toBe("크레딧 한도 초과");
    }
  });

  it("원인 안내가 있어도 자동 재실행 중단과 원문을 툴팁에 보존한다", () => {
    const title = generationStatusTitle("running", creditError, "recovery_required", "unknown");
    expect(title).toContain("크레딧 한도 초과:");
    expect(title).toContain("해결 방법:");
    expect(title).toContain("자동 재실행 안 함 · 제출 확인 필요");
    expect(title).toContain("단계: 제출 확인 필요");
    expect(title).toContain("Higgsfield 상태: unknown");
    expect(title).toContain(creditError);
  });

  it("원인을 모르면 기존 실패 표시와 중립적인 제출확인 안내를 유지한다", () => {
    const unknownError = "Unrecognized external error";
    expect(generationIssueFor("failed", unknownError)).toBeNull();
    expect(generationStatusLabelFor("failed", unknownError)).toBe("실패");
    expect(generationStatusLabelFor("running", unknownError, "recovery_required")).toBe("제출 확인 필요");
    expect(generationStatusTitle("running", unknownError, "recovery_required")).toContain("자동 재실행 안 함");
    expect(generationStatusTitle("failed", unknownError)).toBe(unknownError);
  });

  it("각 오류의 안내와 조치가 영어로 바뀌고 한국어로 즉시 돌아온다", () => {
    const cases = [
      [creditError, "Credit limit reached"],
      ["CLI 실패: Error: Insufficient credits", "Insufficient credits"],
      [creditError.replace(" — cmd:", " Insufficient credits. — cmd:"), "Check credit limits"],
      ["CLI 실패: Error: Not authenticated", "Sign-in needed"],
      ["CLI 실패: Error: Forbidden", "Check permissions"],
      ["CLI 실패: Error: Invalid media UUID", "Check inputs"],
      ["CLI 실패: Error: Too many requests", "Rate limit reached"],
      ["CLI 실패: Error: Internal server error", "Service error"],
      ["CLI 실패: Error: connect ETIMEDOUT", "Check connection"],
      [seedanceAudioError, "Seedance audio reference rule"],
    ];
    setLang("en");
    for (const [error, expectedTitle] of cases) {
      const issue = generationIssueFor("failed", error);
      expect(issue?.title, error).toBe(expectedTitle);
      expect(issue?.detail, error).not.toMatch(/[가-힣]/);
      expect(issue?.action, error).not.toMatch(/[가-힣]/);
    }
    const title = generationStatusTitle("running", creditError, "recovery_required");
    expect(title).toContain("Suggested action:");
    expect(title).toContain("Auto-retry paused · submission check needed");
    setLang("ko");
    expect(generationIssueFor("failed", creditError)?.title).toBe("크레딧 한도 초과");
  });
});


it("Kling 원본을 찾지 못한 진단을 만료와 구분한다", () => {
  const message = "Completed Kling 4.5 Preview draft not found";
  const error = "제출 확인 필요\n제출 진단: CLI 실패: Error: " + message;
  expect(generationIssueFor("running", error, "recovery_required")?.title).toBe("드래프트를 찾을 수 없습니다");
  expect(generationIssueFor("failed", "CLI 실패: other — cmd: --prompt " + message)?.title)
    .not.toBe("드래프트를 찾을 수 없습니다");
});

it("실제 저장 만료 사유를 새 실패·옛 복구 보류에 표시하며 부분 출력과 인자는 제외한다", () => {
  const reason = "CLI 실패: Error: Seedance 2.5 draft has expired — cmd: generate create seedance_2_5";
  expect(generationIssueFor("failed", reason, "failed")?.title).toBe("드래프트 만료");
  expect(generationIssueFor("running", `제출 확인 필요\n제출 진단: ${reason}`, "recovery_required")?.action).toBe("새 드래프트를 만드세요");
  for (const phase of ["tracking", "submitting", "done"]) expect(generationIssueFor("failed", reason, phase)).toBeNull();
  expect(generationIssueFor("done", reason, "recovery_required")).toBeNull();
  for (const error of ["CLI JSON 파싱 실패: Seedance 2.5 draft has expired", "CLI 타임아웃: Seedance 2.5 draft has expired",
    "CLI 실패: other error — cmd: --prompt Seedance 2.5 draft has expired", "CLI 실패: Error: Seedance 2.5 draft has expiredXYZ"]) {
    expect(generationIssueFor("failed", error, "failed")?.title).not.toBe("드래프트 만료");
  }
});

// 확인 쪽지(Jay 2026-11-26) — 판별은 정보창과 같은 조건, 글자는 결론별 한 줄·원인 보존
describe("제출 확인 필요 판별·쪽지 글자", () => {
  afterEach(() => setLang("ko"));

  it("execution_phase 가 recovery_required 이고 끝나지 않은 것만 — status running·failed 둘 다", () => {
    expect(isRecoveryRequired({ status: "running", execution_phase: "recovery_required" })).toBe(true);
    expect(isRecoveryRequired({ status: "failed", execution_phase: "recovery_required" })).toBe(true);
    for (const status of ["done", "nsfw", "canceled"]) {
      expect(isRecoveryRequired({ status, execution_phase: "recovery_required" } as never)).toBe(false);
    }
    for (const phase of ["tracking", "verifying", "pending", "failed", null]) {
      expect(isRecoveryRequired({ status: "running", execution_phase: phase as never })).toBe(false);
    }
  });

  it("원인을 분류했으면 둘째 줄이 원인 제목, 아니면 '자동 재실행 안 함' — 결론 없으면 셋째 줄 없음", () => {
    const seedance = recoveryCardText({ status: "running", execution_phase: "recovery_required", recovery_probe_status: null,
      error: "제출 확인 필요\n제출 진단: CLI 실패: Error: audio_references require at least one image, video, start_image, or end_image" });
    expect(seedance).toMatchObject({ title: "제출 여부 미확인", sub: "Seedance 오디오 레퍼런스 규칙", issue: true, note: "" });
    const plain = recoveryCardText({ status: "running", execution_phase: "recovery_required", error: "HF 확인 필요", recovery_probe_status: "no_match" });
    expect(plain).toMatchObject({ sub: "자동 재실행 안 함", issue: false, note: "외부 작업 못 찾음 · 직접 확인", tone: "" });
    expect(plain.title + plain.sub + plain.note).not.toContain("생성 결과 아님"); // 외부 작업이 생겼을 수 있다(Codex)
  });

  it("영어 화면에서도 쪽지 글자가 번역된다", () => {
    setLang("en");
    const text = recoveryCardText({ status: "running", execution_phase: "recovery_required", error: "HF 확인 필요", recovery_probe_status: "unreachable" });
    expect(text).toMatchObject({ title: "Submission unconfirmed", sub: "No auto-retry", note: "Can't check automatically · delete if not needed", tone: "warn" });
  });
});
