import { describe, expect, it } from "vitest";
import { buildProjectUsageHierarchy, filterProjectUsage } from "../src/components/manage/projectUsageHierarchy";
import type { ProjectFolderUsage } from "../src/components/manage/types";

function folder(
  folderPath: string,
  count: number,
  finalCount: number,
  credits: number,
  elapsedSeconds: number,
  start: string,
  end: string,
): ProjectFolderUsage {
  return {
    folder_path: folderPath,
    count,
    final_count: finalCount,
    credits,
    elapsed_seconds: elapsedSeconds,
    created_start: start,
    created_end: end,
    models: [{
      model: "model-a",
      count,
      final_count: finalCount,
      credits,
      elapsed_seconds: elapsedSeconds,
    }],
    members: [{
      uid: folderPath.includes("0010") ? "u_jay" : "u_river",
      name: folderPath.includes("0010") ? "제이" : "리버",
      count,
      final_count: finalCount,
      credits,
    }],
  };
}

describe("project usage hierarchy", () => {
  it("에피소드와 모델은 알려진 길이만 더하고 모두 모르면 null을 유지한다", () => {
    const sequence = (path: string, duration: number | null, shared: number | null) => {
      const row = folder(path, 1, 0, 1, 5, "", "");
      const lengths = { duration_seconds: duration, shared_duration_seconds: shared };
      return { ...row, ...lengths, models: row.models.map((model) => ({ ...model, ...lengths })) };
    };
    const [empty, mixed] = buildProjectUsageHierarchy([
      sequence("a/1", null, null), sequence("a/2", null, null),
      sequence("b/1", null, null), sequence("b/2", 10, null), sequence("b/3", 4, 4),
    ]);
    for (const row of [empty, empty.models[0]]) {
      expect([row.duration_seconds, row.shared_duration_seconds]).toEqual([null, null]);
    }
    for (const row of [mixed, mixed.models[0]]) {
      expect([row.duration_seconds, row.shared_duration_seconds]).toEqual([14, 4]);
    }
  });
  it("에피소드 아래 시퀀스를 묶고 각 단계의 사용량을 합산한다", () => {
    const result = buildProjectUsageHierarchy([
      folder("ep002/c0010", 1, 0, 2, 60, "2026-08-04", "2026-08-04"),
      folder("ep001/c0015", 5, 0, 6, 180, "2026-07-20", "2026-08-03"),
      folder("ep001\\c0010", 6, 1, 2, 240, "2026-07-31", "2026-08-06"),
    ]);

    expect(result.map((episode) => episode.episode_name)).toEqual(["ep001", "ep002"]);
    expect(result[0].sequences.map((sequence) => sequence.sequence_name)).toEqual(["c0010", "c0015"]);
    expect(result[0]).toMatchObject({
      count: 11,
      final_count: 1,
      credits: 8,
      elapsed_seconds: 420,
      created_start: "2026-07-20",
      created_end: "2026-08-06",
    });
    expect(result[0].models).toEqual([{
      model: "model-a",
      count: 11,
      final_count: 1,
      credits: 8,
      elapsed_seconds: 420,
    }]);
    expect(result[0].members).toEqual([
      { uid: "u_jay", name: "제이", count: 6, final_count: 1, credits: 2 },
      { uid: "u_river", name: "리버", count: 5, final_count: 0, credits: 6 },
    ]);
  });

  it("공유·최종 값을 에피소드·모델·멤버로 합치고, 옛 서버(값 없음)는 0 이 아니라 없음으로 둔다(2026-12-16)", () => {
    const shared = (path: string, sharedCount: number, sharedCredits: number, finalCredits: number, outputType: string | null) => {
      const row = folder(path, 4, 1, 10, 0, "2026-08-01", "2026-08-01");
      return {
        ...row,
        shared_count: sharedCount,
        shared_credits: sharedCredits,
        final_credits: finalCredits,
        models: row.models.map((model) => ({ ...model, shared_count: sharedCount, shared_credits: sharedCredits, final_credits: finalCredits, output_type: outputType })),
        members: row.members.map((member) => ({ ...member, shared_count: sharedCount })),
      };
    };
    const [episode] = buildProjectUsageHierarchy([shared("ep001/c0010", 2, 5, 3, null), shared("ep001/c0020", 1, 4, 0, "image")]);
    expect(episode).toMatchObject({ shared_count: 3, shared_credits: 9, final_credits: 3 });
    // 종류 = 빈 값을 뺀 MAX(서버와 같은 규칙) — 빈 값 폴더가 먼저 와도 image 가 남는다
    expect(episode.models).toEqual([expect.objectContaining({ shared_count: 3, shared_credits: 9, final_credits: 3, output_type: "image" })]);
    expect(episode.members.map((member) => [member.name, member.shared_count])).toEqual([["리버", 1], ["제이", 2]]);

    const [old] = buildProjectUsageHierarchy([folder("ep001/c0010", 4, 1, 10, 0, "2026-08-01", "2026-08-01")]);
    expect([old.shared_count, old.shared_credits, old.final_credits]).toEqual([undefined, undefined, undefined]);
    expect(old.models[0].shared_count).toBeUndefined();
    expect(old.members[0].shared_count).toBeUndefined();
  });

  it("에피소드 바로 아래 생성물도 직접 생성 시퀀스로 보존한다", () => {
    const result = buildProjectUsageHierarchy([
      folder("ep003", 2, 1, 4, 30, "2026-08-07", "2026-08-07"),
    ]);

    expect(result[0].episode_name).toBe("ep003");
    expect(result[0].sequences[0].sequence_name).toBe("(직접 생성)");
  });

  it("검색 — 에피소드 이름이 맞으면 시퀀스 전부, 아니면 이름·멤버가 맞는 시퀀스만, 빈 검색은 그대로", () => {
    const episodes = buildProjectUsageHierarchy([
      folder("ep001/c0010", 1, 0, 1, 0, "2026-08-01", "2026-08-01"),
      folder("ep001/c0015", 1, 0, 1, 0, "2026-08-01", "2026-08-01"),
      folder("ep002/c0020", 1, 0, 1, 0, "2026-08-01", "2026-08-01"),
    ]);
    const names = (...terms: string[]) => filterProjectUsage(episodes, terms).map((episode) => `${episode.episode_name}:${episode.sequences.map((sequence) => sequence.sequence_name).join(",")}`);
    expect(names("")).toEqual(["ep001:c0010,c0015", "ep002:c0020"]);
    expect(names()).toEqual(["ep001:c0010,c0015", "ep002:c0020"]);
    expect(names("EP002")).toEqual(["ep002:c0020"]); // 대소문자 무시 · 에피소드가 맞으면 시퀀스 전부
    expect(names("0015")).toEqual(["ep001:c0015"]); // 시퀀스 이름
    expect(names("제이")).toEqual(["ep001:c0010"]); // 멤버(fixture: 0010 폴더 = 제이)
    expect(names("없는말")).toEqual([]);
    expect(filterProjectUsage(episodes, ["0015"])[0].count).toBe(2); // 에피소드 줄 합계는 전체 값 그대로
  });

  it("검색 알약 여러 개 — 모두 맞는 시퀀스만 남는다(Jay B안), 빈 알약은 빼고 센다", () => {
    const episodes = buildProjectUsageHierarchy([
      folder("ep001/c0010", 1, 0, 1, 0, "2026-08-01", "2026-08-01"),
      folder("ep001/c0015", 1, 0, 1, 0, "2026-08-01", "2026-08-01"),
      folder("ep002/c0010", 1, 0, 1, 0, "2026-08-01", "2026-08-01"),
    ]);
    const names = (...terms: string[]) => filterProjectUsage(episodes, terms).map((episode) => `${episode.episode_name}:${episode.sequences.map((sequence) => sequence.sequence_name).join(",")}`);
    expect(names("c0010")).toEqual(["ep001:c0010", "ep002:c0010"]);
    expect(names("c0010", "ep002")).toEqual(["ep002:c0010"]); // 시퀀스 이름 + 에피소드 이름
    expect(names("ep001", "제이")).toEqual(["ep001:c0010"]); // 에피소드 이름 + 멤버(fixture: 0010 폴더 = 제이)
    expect(names("0015", "제이")).toEqual([]); // 하나만 맞으면 빠진다
    expect(names("ep001", " ")).toEqual(["ep001:c0010,c0015"]);
  });
});
