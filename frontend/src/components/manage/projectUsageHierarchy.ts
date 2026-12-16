import type { ProjectCreatorUsage, ProjectFolderUsage, ProjectModelUsage } from "./types";

export interface ProjectSequenceUsage extends ProjectFolderUsage {
  sequence_name: string;
}

export interface ProjectEpisodeUsage extends ProjectFolderUsage {
  episode_name: string;
  sequences: ProjectSequenceUsage[];
}

function emptyEpisode(episodeName: string): ProjectEpisodeUsage {
  return {
    episode_name: episodeName,
    folder_path: episodeName,
    count: 0,
    final_count: 0,
    credits: 0,
    elapsed_seconds: 0,
    created_start: null,
    created_end: null,
    models: [],
    members: [],
    sequences: [],
  };
}

// 공유·최종 값은 옛 서버에 없다 — 들어온 값이 없으면 '없음'(undefined)을 유지해 화면이 0 대신 '—' 를 보이게 한다.
function plus(total: number | undefined, value: number | undefined): number | undefined {
  return value === undefined ? total : (total || 0) + value;
}

// SQL SUM과 같이 아는 길이만 더한다. 둘 다 모르면 0을 만들지 않는다.
export function plusDuration(total?: number | null, value?: number | null) {
  if (total === undefined) return value;
  if (value == null) return total;
  return (total ?? 0) + value;
}

// 결과물 종류 = 빈 값을 뺀 MAX — 서버 fact_usage SQL·폴더 합치기와 같은 규칙(개/장 단위가 단계마다 같게)
function maxType(a?: string | null, b?: string | null): string | null | undefined {
  if (!a) return b || a;
  if (!b) return a;
  return a > b ? a : b;
}

function mergeMembers(
  target: ProjectCreatorUsage[],
  source: ProjectCreatorUsage[],
): ProjectCreatorUsage[] {
  const merged = new Map<string, ProjectCreatorUsage>();
  for (const row of [...target, ...source]) {
    const current = merged.get(row.uid) || {
      uid: row.uid,
      name: row.name || "팀원",
      count: 0,
      credits: 0,
      final_count: 0,
    };
    current.name = row.name || current.name;
    current.count += row.count || 0;
    current.credits += row.credits || 0;
    current.final_count += row.final_count || 0;
    current.shared_count = plus(current.shared_count, row.shared_count);
    merged.set(row.uid, current);
  }
  return [...merged.values()].sort(
    (a, b) => b.count - a.count || a.name.localeCompare(b.name),
  );
}

function mergeModels(target: ProjectModelUsage[], source: ProjectModelUsage[]): ProjectModelUsage[] {
  const merged = new Map<string, ProjectModelUsage>();
  for (const row of [...target, ...source]) {
    const current = merged.get(row.model) || {
      model: row.model,
      count: 0,
      credits: 0,
      final_count: 0,
      elapsed_seconds: 0,
    };
    current.count += row.count || 0;
    current.credits += row.credits || 0;
    current.final_count += row.final_count || 0;
    current.duration_seconds = plusDuration(current.duration_seconds, row.duration_seconds);
    current.shared_duration_seconds = plusDuration(current.shared_duration_seconds, row.shared_duration_seconds);
    current.elapsed_seconds = (current.elapsed_seconds || 0) + (row.elapsed_seconds || 0);
    current.shared_count = plus(current.shared_count, row.shared_count);
    current.shared_credits = plus(current.shared_credits, row.shared_credits);
    current.final_credits = plus(current.final_credits, row.final_credits);
    current.output_type = maxType(current.output_type, row.output_type);
    merged.set(row.model, current);
  }
  return [...merged.values()].sort(
    (a, b) => b.credits - a.credits || b.count - a.count || a.model.localeCompare(b.model),
  );
}

function mergeFolderIntoEpisode(episode: ProjectEpisodeUsage, folder: ProjectFolderUsage): void {
  episode.count += folder.count || 0;
  episode.final_count += folder.final_count || 0;
  episode.credits += folder.credits || 0;
  episode.shared_count = plus(episode.shared_count, folder.shared_count);
  episode.shared_credits = plus(episode.shared_credits, folder.shared_credits);
  episode.final_credits = plus(episode.final_credits, folder.final_credits);
  episode.duration_seconds = plusDuration(episode.duration_seconds, folder.duration_seconds);
  episode.shared_duration_seconds = plusDuration(episode.shared_duration_seconds, folder.shared_duration_seconds);
  episode.elapsed_seconds += folder.elapsed_seconds || 0;
  episode.models = mergeModels(episode.models, folder.models || []);
  episode.members = mergeMembers(episode.members, folder.members || []);

  const start = folder.created_start || null;
  const end = folder.created_end || null;
  if (start && (!episode.created_start || start < episode.created_start)) episode.created_start = start;
  if (end && (!episode.created_end || end > episode.created_end)) episode.created_end = end;
}

/** 등록 폴더 사용량을 `에피소드 → 시퀀스` 2단계로 묶는다. */
export function buildProjectUsageHierarchy(folders: ProjectFolderUsage[]): ProjectEpisodeUsage[] {
  const episodes = new Map<string, ProjectEpisodeUsage>();

  for (const folder of folders) {
    const normalizedPath = (folder.folder_path || "")
      .trim()
      .replace(/\\/g, "/")
      .replace(/^\/+|\/+$/g, "") || "(폴더 미지정)";
    const pathParts = normalizedPath.split("/").filter(Boolean);
    const episodeName = pathParts[0] || "(폴더 미지정)";
    const sequenceName = pathParts.length > 1 ? pathParts.slice(1).join("/") : "(직접 생성)";
    const episode = episodes.get(episodeName) || emptyEpisode(episodeName);
    const sequence: ProjectSequenceUsage = {
      ...folder,
      folder_path: normalizedPath,
      sequence_name: sequenceName,
      models: (folder.models || []).map((model) => ({ ...model })),
      members: (folder.members || []).map((member) => ({ ...member })),
    };

    episode.sequences.push(sequence);
    mergeFolderIntoEpisode(episode, sequence);
    episodes.set(episodeName, episode);
  }

  return [...episodes.values()]
    .map((episode) => ({
      ...episode,
      sequences: episode.sequences.sort((a, b) =>
        a.sequence_name.localeCompare(b.sequence_name, undefined, { numeric: true }),
      ),
    }))
    .sort((a, b) => a.episode_name.localeCompare(b.episode_name, undefined, { numeric: true }));
}

/** 에피소드·시퀀스 검색(Jay 2026-09-30) — 검색어마다 에피소드 이름·시퀀스 이름·멤버 이름 중 하나가 맞아야 하고,
 *  여러 검색어(알약)는 모두 맞아야 남는다(Jay B안 2026-11-05). 검색어 하나면 예전과 같다(에피소드가 맞으면 시퀀스 전부).
 *  에피소드 줄의 합계(생성·크레딧 등)는 그 에피소드 전체 값 그대로다(걸러진 시퀀스의 합이 아님). */
export function filterProjectUsage(episodes: ProjectEpisodeUsage[], terms: readonly string[]): ProjectEpisodeUsage[] {
  const words = terms.map((term) => term.trim().toLowerCase()).filter(Boolean);
  if (!words.length) return episodes;
  const has = (text: string | null | undefined, word: string) => Boolean(text && text.toLowerCase().includes(word));
  return episodes.flatMap((episode) => {
    const sequences = episode.sequences.filter((sequence) => words.every((word) => has(episode.episode_name, word)
      || has(sequence.sequence_name, word) || (sequence.members || []).some((member) => has(member.name, word))));
    if (!sequences.length) return [];
    return [sequences.length === episode.sequences.length ? episode : { ...episode, sequences }];
  });
}
