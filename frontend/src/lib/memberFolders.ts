// 멤버 사용량 막대의 조각 — 지금 고른 곳의 바로 아래 칸(전체 → 프로젝트 → 에피소드 → 시퀀스)별 크레딧.
import type { TeamOverview, TeamWorkerRow } from "./manageApi";
import { roundCredits } from "./formatCredits";
import { splitUsageFolderPath } from "./usageReport";

const COLORS = ["#c5f135", "#8fd8ff", "#f0a35a", "#b9a5ff", "#5fd6a8"]; // 돌려 쓴다 — 이름은 정보 창이 알려 준다
const NONE_COLOR = "#7d838e";

export interface MemberPick { project: string; folder: string }
export interface FolderPart { key: string; name: string; value: number; color: string }
export interface MemberFolderView {
  /** 고를 프로젝트 — 하나뿐이면(워크스페이스를 정한 보통의 경우) 비어 있다 */
  projects: { id: string; name: string }[];
  project: string;
  folders: string[];
  folder: string;
  narrowed: boolean;
  workers: TeamWorkerRow[];
  parts: Map<string | null, FolderPart[]>;
}

const byName = (a: string, b: string) => a.localeCompare(b, "ko", { numeric: true });

/** 옛 서버(worker_folders 없음)면 null. 고른 프로젝트·폴더가 이 자료에 없으면 고르지 않은 것으로 본다. */
export function memberFolderView(overview: Pick<TeamOverview, "by_worker" | "by_project" | "worker_folders">, pick: MemberPick): MemberFolderView | null {
  const { by_worker: workers, worker_folders: rows } = overview;
  if (!rows) return null;
  const names = new Map<string, string>();
  for (const row of overview.by_project) if (row.project_id) names.set(row.project_id, (row.project_name || "").trim() || "이름 없는 프로젝트");
  const projects = [...names].map(([id, name]) => ({ id, name })).sort((a, b) => byName(a.name, b.name));
  const only = projects.length === 1;
  const project = only ? projects[0].id : names.has(pick.project) ? pick.project : "";
  const lines = rows.map((row) => ({ row, ...splitUsageFolderPath(row.folder_path) }));
  const folders = project
    ? [...new Set(lines.filter(({ row, episode }) => row.project_id === project && episode !== "—").map(({ episode }) => episode))].sort(byName)
    : [];
  const folder = pick.project === project && folders.includes(pick.folder) ? pick.folder : ""; // 다른 프로젝트의 같은 이름 폴더로 이어지지 않는다
  const narrowed = Boolean(folder || (project && !only));
  const scoped = narrowed ? lines.filter(({ row, episode }) => row.project_id === project && (!folder || episode === folder)) : lines;

  // 이름 없는 칸의 열쇠는 "-" 로, 있는 칸은 "=" 로 시작한다 — 폴더 이름과 겹치지 않게
  const partOf = ({ row, episode, scene }: (typeof lines)[number]): [string, string] => {
    if (!row.project_id) return ["-project", "프로젝트 없음"];
    if (!project) return [`=${row.project_id}`, names.get(row.project_id) || "이름 없는 프로젝트"];
    const name = folder ? scene : episode;
    return name === "—" ? ["-folder", folder ? "하위 폴더 없음" : "폴더 없음"] : [`=${name}`, name];
  };
  const labels = new Map(scoped.map(partOf));
  const named = [...labels].filter(([key]) => key[0] === "=").sort((a, b) => byName(a[1], b[1]));
  const order = [...named, ...[...labels].filter(([key]) => key[0] === "-")];
  const sums = new Map<string | null, { count: number; credits: number; final_count: number; shared_count: number; parts: Map<string, number> }>();
  for (const line of scoped) {
    const { row } = line, key = partOf(line)[0];
    const sum = sums.get(row.creator_uid) ?? { count: 0, credits: 0, final_count: 0, shared_count: 0, parts: new Map() };
    sum.count += row.count; sum.credits += row.credits; sum.final_count += row.final_count; sum.shared_count += row.shared_count;
    sum.parts.set(key, (sum.parts.get(key) ?? 0) + row.credits);
    sums.set(row.creator_uid, sum);
  }
  return {
    projects: only ? [] : projects, project, folders, folder, narrowed,
    workers: !narrowed ? workers : workers.flatMap((worker) => {
      const sum = sums.get(worker.creator_uid);
      return sum ? [{ ...worker, count: sum.count, credits: roundCredits(sum.credits), final_count: sum.final_count, shared_count: sum.shared_count }] : [];
    }).sort((a, b) => b.credits - a.credits),
    parts: new Map([...sums].map(([uid, sum]) => [uid, order.map(([key, name], index) => ({
      key, name, value: roundCredits(sum.parts.get(key) ?? 0), color: key[0] === "-" ? NONE_COLOR : COLORS[index % COLORS.length],
    })).filter((part) => part.value)])),
  };
}

/** 정보 창의 줄 — 많이 쓴 순. 여덟 이상이면 여섯 줄과 나머지 한 줄, 올린 조각이 나머지에 들었으면 그 조각을 대신 보인다.
 *  환불로 음수인 칸은 막대에 없어 여기서만 보이므로 나머지에 묶지 않고 맨 뒤에 따로 적는다. */
export function folderCardLines(parts: FolderPart[], active: string | null): FolderPart[] {
  const sorted = [...parts].sort((a, b) => b.value - a.value);
  const used = sorted.filter((part) => part.value > 0), refunds = sorted.filter((part) => part.value < 0);
  if (used.length < 8) return sorted;
  const rest = used.slice(6), hit = rest.find((part) => part.key === active);
  return [...used.slice(0, 6), hit ?? {
    key: "", name: `그 외 ${rest.length}개`, value: roundCredits(rest.reduce((sum, part) => sum + part.value, 0)), color: NONE_COLOR,
  }, ...refunds];
}
