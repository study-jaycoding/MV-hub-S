import { describe, expect, it } from "vitest";
import {
  buildHfUsageCsv,
  buildProjectDetailCsv,
  groupOutputCredits,
  groupOutputModels,
  HF_USAGE_REPORT_FILENAME,
  inferOutputModels,
  PROJECT_DETAIL_REPORT_FILENAME,
  splitUsageFolderPath,
  type UsageDetailRowLike,
} from "../src/lib/usageReport";

const apiRow: UsageDetailRowLike = {
  date: "2026-11-17", created_local: "2026-11-17 09:00:00", workspace_name: "Space",
  project_id: null, project_name: null, folder_path: null,
  user_email: "a@x", user_id: "uid-a", user_name: "A",
  model: "API model", output_type: "image", status: "done", credits: null, credit_basis: null,
  elapsed_seconds: null, started_local: null, completed_local: null,
  is_final: null, is_shared: null, is_deleted: null, job_id: "job-a",
  hf_source: "web", hf_basis: "applied", hf_charged: 1.25, hf_refunded: 1.25, hf_net: 0,
};

describe("usage report", () => {
  it("builds the 30-column project detail CSV with BOM and original credit precision", () => {
    const csv = buildProjectDetailCsv([
      {
        date: "2026-09-01",
        created_local: "2026-09-01 09:00:00",
        user_email: "artist@example.com",
        user_id: "user_1",
        user_name: "아티스트",
        workspace_name: "뻘뻘뻘",
        project_name: "Project, A",
        project_id: "p1",
        folder_path: "e001/s02/c0010",
        model: "seedance",
        output_type: "video",
        status: "done",
        credits: 12.346,
        credit_basis: "real",
        hf_source: "mv",
        hf_charged: 12.34,
        hf_refunded: 0,
        hf_net: 12.34,
        hf_basis: "applied",
        elapsed_seconds: 83.26,
        duration_seconds: 9.95,
        result_count: 2,
        started_local: "2026-09-01 09:00:05",
        completed_local: "2026-09-01 09:01:28",
        is_final: 1,
        is_shared: 0,
        is_deleted: 0,
        job_id: "job-1",
      },
      {
        date: null,
        created_local: null,
        user_email: "b@example.com",
        user_id: null,
        user_name: null,
        workspace_name: null,
        project_name: "=1+1",
        project_id: null,
        folder_path: "-e001/@c0010",
        model: "알 수 없음",
        output_type: null,
        status: null,
        credits: 0,
        credit_basis: "unknown",
        elapsed_seconds: null,
        started_local: null,
        completed_local: null,
        is_final: 0,
        is_shared: 0,
        is_deleted: 1,
        job_id: null,
      },
    ], (model) => model === "seedance" ? "Seedance 2.5" : model);

    const lines = csv.split("\r\n");
    expect(csv.charCodeAt(0)).toBe(0xfeff);
    expect(lines[0].split(",")).toHaveLength(30);
    expect(lines[0].slice(1)).toBe(
      "날짜,생성 시각,워크스페이스,프로젝트,프로젝트 ID,에피소드,씬/컷,폴더 경로,작성자,이메일,작성자 ID,모델,출력,상태," +
      "크레딧,크레딧 근거,만든 곳,힉스필드 차감,힉스필드 환불,힉스필드 순사용,힉스필드 기준,생성 소요시간(초),길이(초),결과 파일 수,시작,완료,최종본,공유,삭제,Job ID",
    );
    expect(lines[1]).toBe(
      '2026-09-01,2026-09-01 09:00:00,뻘뻘뻘,"Project, A",p1,e001,s02/c0010,e001/s02/c0010,아티스트,artist@example.com,' +
      "user_1,Seedance 2.5,video,done,12.346,실제 차감,MV,12.34,0,12.34,반영됨,83.3,10,2,2026-09-01 09:00:05,2026-09-01 09:01:28,예,,,job-1",
    );
    // 날짜 없는 행도 실리고, 수식 시작 글자(= - @)는 작은따옴표로 글자 고정(CSV 주입 방지).
    expect(lines[2]).toBe(",,,'=1+1,,'-e001,'@c0010,'-e001/@c0010,,b@example.com,,알 수 없음,,,0,미확인,,,,,,,,,,,,,예,");
    expect(PROJECT_DETAIL_REPORT_FILENAME).toBe("project-detail-report.csv");
  });

  it("keeps the project ID and leaves all five HF cells blank for legacy responses", () => {
    const csv = buildProjectDetailCsv([{
      date: null, created_local: null, workspace_name: null, project_id: "old", project_name: null,
      folder_path: null, user_email: "a@x", user_id: null, user_name: null, model: "old-model",
      output_type: null, status: null, credits: 0.001, credit_basis: "est", elapsed_seconds: 0,
      started_local: null, completed_local: null, is_final: 0, is_shared: 0, is_deleted: 0, job_id: null,
    }], () => "Old");
    const cells = csv.split("\r\n")[1].split(",");
    expect(cells[4]).toBe("old");
    expect(cells.slice(22, 24)).toEqual(["", ""]);
    expect(cells.slice(11, 22)).toEqual(["Old", "", "", "0.001", "견적", "", "", "", "", "", "0"]);
  });

  it("그림과 결과 없음은 길이를 비우고 파일 수 0은 보존한다", () => {
    const lines = buildProjectDetailCsv([
      { ...apiRow, hf_source: "mv", duration_seconds: null, result_count: 3 },
      { ...apiRow, hf_source: "mv", duration_seconds: null, result_count: 0 },
      { ...apiRow, hf_source: "mv", duration_seconds: 4.24, result_count: 1 },
    ], (m) => m).split("\r\n");
    expect(lines.slice(1).map((line) => line.split(",").slice(22, 24))).toEqual([["", "3"], ["", "0"], ["4.2", "1"]]);
  });

  it("renders API-only generations and charges with numeric zero and signed net", () => {
    const lines = buildProjectDetailCsv([
      apiRow,
      { ...apiRow, hf_source: "charge", hf_charged: 0, hf_refunded: 1, hf_net: -1, job_id: null },
    ], () => "MV model").split("\r\n");
    expect(lines[1].split(",")).toEqual([
      "2026-11-17", "2026-11-17 09:00:00", "Space", "", "", "", "", "", "A", "a@x", "uid-a",
      "API model", "image", "done", "", "", "웹", "1.25", "1.25", "0", "반영됨", "", "", "", "", "", "", "", "", "job-a",
    ]);
    expect(lines[2].split(",").slice(14)).toEqual([
      "", "", "차감", "0", "1", "-1", "반영됨", "", "", "", "", "", "", "", "", "",
    ]);
  });

  it("labels each basis and leaves unconfirmed amounts blank", () => {
    const bases = ["applied", "pending", "not_found", "unavailable", "duplicate"] as const;
    const rows = bases.map((hf_basis): UsageDetailRowLike => ({
      ...apiRow, hf_source: "mv", hf_basis, hf_charged: null, hf_refunded: null, hf_net: null,
    }));
    const lines = buildProjectDetailCsv(rows, (m) => m).split("\r\n").slice(1);
    expect(lines.map((line) => line.split(",").slice(16, 21))).toEqual(
      ["반영됨", "집계 전", "찾지 못함", "수집 안 됨", "중복"].map((label) => ["MV", "", "", "", label]),
    );
    const sources = ["claude_code", "mcp", "other"] as const;
    const api = buildProjectDetailCsv(sources.map((hf_source) => ({ ...apiRow, hf_source })), (m) => m);
    expect(api.split("\r\n").slice(1).map((line) => line.split(",")[16])).toEqual(["Claude Code", "MCP", "기타"]);
  });

  it("protects project IDs and API text against formulas and quotes multiline fields", () => {
    const csv = buildProjectDetailCsv([{
      ...apiRow, project_id: '=x,"y"', workspace_name: "+space", model: "@model\nnext",
      user_name: "-name", job_id: "\tjob",
    }], (m) => m);
    expect(csv).toContain(`,'+space,,"'=x,""y"""`);
    expect(csv).toContain(`,'-name,a@x,uid-a,"'@model\nnext",`);
    expect(csv.endsWith(",'\tjob")).toBe(true);
  });

  it("matches the Higgsfield usage CSV columns and row granularity", () => {
    const csv = buildHfUsageCsv([
      {
        date: "2026-08-02",
        user_email: "artist@example.com",
        user_id: "user_1",
        model: "nano_banana_flash",
        credits_used: 7.199999,
        jobs: 3,
      },
    ], (model) => model === "nano_banana_flash" ? "Nano Banana 2" : model);

    expect(csv).toBe(
      "Date,User Email,User ID,Model,Credits Used,# of Jobs\r\n" +
      "2026-08-02,artist@example.com,user_1,Nano Banana 2,7.2,3",
    );
    expect(csv.charCodeAt(0)).not.toBe(0xfeff);
    expect(HF_USAGE_REPORT_FILENAME).toBe("team-members-usage.csv");
  });

  it("순사용 보고서는 문자 열을 보호하고 부호와 합산 정밀도를 유지한다", () => {
    const csv = buildHfUsageCsv([
      { date: "=date", user_email: "+mail", user_id: "-id", model: "@model", credits_used: .005, jobs: 1 },
      { date: "2026-12-01", user_email: null, user_id: null, model: "raw", credits_used: -.015, jobs: 0 },
    ], model => model, true);
    expect(csv.split("\r\n").slice(1)).toEqual(["'=date,'+mail,'-id,'@model,0.005,1", "2026-12-01,,,raw,-0.015,0"]);
  });

  it("groups raw output types into the five dashboard categories", () => {
    const categories = groupOutputCredits([
      { output_type: "video", count: 2, credits: 10 },
      { output_type: "image", count: 3, credits: 6 },
      { output_type: "speech", count: 1, credits: 2 },
      { output_type: "unknown", count: 4, credits: 0 },
    ]);

    expect(categories.map((row) => row.label)).toEqual([
      "Video", "Image", "Text/AI", "Audio/Speech", "Other",
    ]);
    expect(categories.find((row) => row.key === "audio")).toMatchObject({ count: 1, credits: 2 });
    expect(categories.find((row) => row.key === "other")).toMatchObject({ count: 4, credits: 0 });
  });

  it("groups model usage under the matching output category", () => {
    const groups = groupOutputModels([
      { output_type: "video", model: "seedance", count: 2, credits: 8 },
      { output_type: "video/mp4", model: "seedance", count: 1, credits: 4 },
      { output_type: "video", model: "veo", count: 1, credits: 3 },
      { output_type: "image", model: "nano", count: 4, credits: 6 },
    ]);

    expect(groups.video).toEqual([
      { model: "seedance", count: 3, credits: 12 },
      { model: "veo", count: 1, credits: 3 },
    ]);
    expect(groups.image).toEqual([{ model: "nano", count: 4, credits: 6 }]);
    expect(groups.audio).toEqual([]);
  });

  it("infers output categories for older overview responses without output_models", () => {
    expect(inferOutputModels([
      { model: "seedance_2_0", count: 3, credits: 12 },
      { model: "nano_banana_flash", count: 4, credits: 6 },
      { model: "comfy", count: 1, credits: 0 },
    ])).toEqual([
      { model: "seedance_2_0", count: 3, credits: 12, output_type: "video" },
      { model: "nano_banana_flash", count: 4, credits: 6, output_type: "image" },
      { model: "comfy", count: 1, credits: 0, output_type: "other" },
    ]);
  });

  it("splits folder paths into episode and scene columns", () => {
    expect(splitUsageFolderPath("ep001/c0010")).toEqual({ episode: "ep001", scene: "c0010" });
    expect(splitUsageFolderPath("shots\\020")).toEqual({ episode: "shots", scene: "020" });
    expect(splitUsageFolderPath("(폴더 미지정)")).toEqual({ episode: "—", scene: "—" });
  });
});
