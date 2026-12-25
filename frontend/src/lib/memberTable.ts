// PM 대시보드 '관리 표' — 응답 모양과 저장 본문(설계: docs/MEMBER_TABLE_DESIGN.md).
// 표에는 자기만의 쓰기 API 가 없다 — 칸마다 기존 API 를 부른다.
import { stripThousands, type CreditPlanSaveBody, type CreditPlanSettings, type DraftGroup, type LimitMode, type LimitPeriod } from "./creditPlan";
import type { Planning } from "../components/manage/types";
import type { ConsoleLimit } from "./workspaceConsole";
import type { UsageBasis } from "./creditUsage";
import type { BalanceMeta } from "../shared/contracts/hfBalance";

export interface MemberTableRow {
  email: string;
  name: string;
  status: string | null; // pending | approved | rejected · 계정이 없으면 null
  global_roles: string[];
  uid: string | null; // 실제 creator_uid — 없거나 합성(acct:)이면 null
  project_editable: boolean;
  project_lock?: "unlinked" | "uid_conflict" | null; // 프로젝트 칸이 잠긴 이유
  linked_accounts: number; // 같은 uid 에 묶인 계정 수 — 프로젝트 역할은 묶인 계정 전체에 적용된다
  workspace_role: string | null;
  is_available: boolean | null; // null = 워크스페이스를 고르지 않음
  last_seen_at: string | null;
  hf_plan: string | null;
  group_id: string | null;
  projects: Record<string, string[]>; // pid → 프로젝트 역할
  // credits = 그 그룹의 기간(월·주·일) · used_month = 늘 이번 달(구서버는 없음)
  usage: (UsageBasis & { credits: number; count: number; unknown: number; used_month?: number }) | null;
}

export interface MemberTableGroup {
  period_usage?: UsageBasis;
  month_usage?: UsageBasis;
  id: string;
  name: string;
  monthly_limit: number | null; // 한도(방식은 limit_mode)
  limit_mode?: LimitMode; // 구서버는 없음(= 1인당)
  limit_period?: LimitPeriod;
  remaining: number | null; // 몫 합계 − 이번 기간 사용(이월 없음)
  member_count: number;
  color?: string | null;
  used_period?: number | null; // 이번 기간 사용(서브스페이스 그룹 탭과 같은 값, §16) · 구서버는 없음
  unknown_period?: number | null;
  quota_total?: number | null; // 몫 합계 · null = ∞ 그룹
}

export interface MemberTableData {
  workspace_id: string | null;
  cycle_start: string | null;
  cycle_end: string | null;
  rows: MemberTableRow[];
  // console_managed = 서브스페이스 서브(상태·예산은 서브스페이스에서 — 늘 옴) · console_limit = 그 금액(크레딧을 볼 수 있을 때만)
  // archived = 보관 프로젝트(워크스페이스를 고르면 함께 옴 — 프로젝트 시트에만, §16) · 구서버는 없음(= 활성)
  projects: { id: string; name: string; workspace_id?: string | null; workspace_name?: string | null; archived?: boolean; planning?: Planning | null; console_managed?: boolean; console_limit?: ConsoleLimit | null }[];
  console_limit?: ConsoleLimit | null; // 고른 워크스페이스가 서브스페이스 서브면 그 크레딧(§14 크레딧 시트)
  groups: MemberTableGroup[];
  credit: CreditPlanSettings | null; // 그룹 저장에 쓰는 원문 — create_project 가 없으면 null
  receipts_unavailable?: boolean;
  caps: { account: boolean; credit: boolean; project_roles: boolean; planning?: boolean };
  console_subs?: string[] | null; // 서브스페이스 메인을 골랐을 때만 — 연결된 서브(서브스페이스 왼쪽 목록 순서). 크레딧 시트는 서브 표 합본
  main_balance?: { credits: number | null; seen_at: string | null; balance_meta?: BalanceMeta } | null; // 크레딧 풀(메인 보고 잔액) · 크레딧 권한일 때만
}

/** 메인 크레딧 시트 합본의 서브 한 곳 — 그 서브의 관리 표 그대로(실패하면 table=null) */
export interface SubCreditTable {
  id: string;
  table: MemberTableData | null;
  error: string;
  loading?: boolean; // 메인 목록에는 있는데 아직 응답이 없다(table 없음 + loading 아님 = 못 읽음)
}

/** 크레딧 시트의 사람별 몫·사용 읽기 — 한 워크스페이스 표 기준(메인 합본은 서브 표마다 부른다, 같은 계산).
 *  ★서버가 몫 계약을 모르면(구서버) 저장해도 조용히 무시된다 — quotaSupported 로 칸을 잠근다(Codex 코드 리뷰).
 *  09-23 '÷ 인원' 서버도 quota_source 는 주므로, 인당 규칙 서버의 표식(그룹의 quota_total)까지 있어야 연다
 *  — 옛 서버의 몫·남은 몫을 인당 값처럼 보여 주지 않는다(Codex 설계 검토 2026-09-29). */
export function creditAccessors(table: Pick<MemberTableData, "credit">) {
  const quotaSupported = (table.credit?.members || []).some((member) => member.quota_source !== undefined)
    && (table.credit?.groups || []).every((group) => group.quota_total !== undefined);
  // 사람별 몫·남은 몫은 크레딧 설정 원문에 있다(이메일 기준). 구서버면 보이지 않는다(undefined).
  const creditMembers = new Map((table.credit?.members || []).map((member) => [member.email, member]));
  const quotaOf = (email: string) => (quotaSupported ? creditMembers.get(email) : undefined);
  // 그룹에 속했고 적용 할당이 없음(null) = 제한 없음. 구서버(몫 계약 모름)는 모르는 것이라 판정하지 않는다.
  const unlimitedOf = (row: MemberTableRow) => Boolean(row.group_id) && quotaOf(row.email)?.quota_effective === null;
  // 사용량 = 그룹에 배정된 사람은 몫과 같은 그룹 기간(서브스페이스 참가자 탭과 같은 값), 미배정은 충전 달(설계 §14)
  const usageOf = (row: MemberTableRow) => {
    const member = row.group_id ? creditMembers.get(row.email) : undefined;
    return member?.used_period != null && row.usage
      ? { ...row.usage, ...member.usage, credits: member.used_period, unknown: member.unknown_period ?? 0 } : row.usage;
  };
  return { quotaSupported, quotaOf, unlimitedOf, usageOf };
}

/** 메인 합본의 한 사람이 속한 서브 한 곳 — 값은 그 서브 표 그대로(creditAccessors) */
export interface MainPersonEntry {
  sub: SubCreditTable;
  row: MemberTableRow;
  group?: MemberTableGroup;
  quota: number | null; // 적용 할당(그룹이 있을 때만) — 이번 기간 추가분은 서버가 이미 더했다
  boost: number; // 그중 이번 기간 추가분(표시만 — quota 에 다시 더하지 않는다)
  remaining: number | null;
  unlimited: boolean;
  used: MemberTableRow["usage"];
}
export interface MainPerson {
  email: string;
  name: string;
  entries: MainPersonEntry[]; // 그 사람이 속한 서브만(서브 목록 순서)
  grouped: boolean; // 한 곳이라도 그룹이 있다
  unlimited: boolean; // 한 곳이라도 제한 없는 그룹 — 할당·잔여 합계도 제한 없음
  quota: number | null; // 한도 있는 곳의 할당 합
  remaining: number | null; // 한도 있는 곳의 잔여 합
  used: MemberTableRow["usage"]; // 사용·금액 미상 합(서브마다 제 기간)
  available: boolean | null; // 모두 확인이면 true, 한 곳이라도 확인 전이면 false
}

/** 메인 합본 = 계정 한 줄(Jay 2026-09-30) — 서브 표의 줄을 이메일로 모아 숫자를 더한다. 서브마다 기간이 다를 수 있어
 *  화면은 칸 툴팁에 서브별 값을 함께 둔다. 못 불러온 서브는 건너뛴다(그 서브는 따로 '불러오지 못함' 줄). */
export function mainPeople(subs: SubCreditTable[]): MainPerson[] {
  const people = new Map<string, MainPerson>();
  for (const sub of subs) {
    if (!sub.table) continue;
    const access = creditAccessors(sub.table);
    const groups = new Map(sub.table.groups.map((group) => [group.id, group]));
    for (const row of sub.table.rows) {
      const quota = access.quotaOf(row.email);
      const person = people.get(row.email) ?? {
        email: row.email, name: row.name, entries: [], grouped: false, unlimited: false, quota: null, remaining: null, used: null, available: null,
      };
      if (person.name === row.email.split("@")[0] && row.name !== person.name) person.name = row.name; // 이메일 앞부분보다 실제 이름
      person.entries.push({
        sub, row, group: row.group_id ? groups.get(row.group_id) : undefined,
        quota: row.group_id ? quota?.quota_effective ?? null : null, remaining: quota?.remaining ?? null,
        boost: row.group_id ? quota?.quota_boost ?? 0 : 0,
        unlimited: access.unlimitedOf(row), used: access.usageOf(row),
      });
      people.set(row.email, person);
    }
  }
  const add = (sum: number | null, value: number | null) => (value == null ? sum : (sum ?? 0) + value);
  return [...people.values()].map((person) => {
    const { entries } = person;
    return {
      ...person,
      grouped: entries.some((entry) => entry.row.group_id),
      unlimited: entries.some((entry) => entry.unlimited),
      quota: entries.reduce<number | null>((sum, entry) => add(sum, entry.quota), null),
      remaining: entries.reduce<number | null>((sum, entry) => add(sum, entry.remaining), null),
      used: entries.reduce<MemberTableRow["usage"]>((sum, { used }) => used
        ? { credits: (sum?.credits ?? 0) + used.credits, count: (sum?.count ?? 0) + used.count, unknown: (sum?.unknown ?? 0) + used.unknown,
          fallback_count: (sum?.fallback_count ?? 0) + (used.basis === "api" ? 0 : used.fallback_count ?? 1),
          components: [...sum?.components ?? [], used],
          ...(used.basis || sum?.basis ? { basis: sum && (sum.basis ?? "facts") !== (used.basis ?? "facts") ? "mixed" as const : used.basis ?? sum?.basis } : {}) }
        : sum, null),
      available: entries.some((entry) => entry.row.is_available == null) ? null : entries.every((entry) => entry.row.is_available),
    };
  });
}

/** 메인 멤버 시트의 한 줄 — 계정 하나와 그 사람이 속한 곳들 */
export interface MainMember {
  row: MemberTableRow; // 메인 표의 줄(메인 표에 없으면 서브 줄을 합쳐 만든다)
  entries: MainPersonEntry[];
  places: string[]; // 속한 워크스페이스 id — 서브 목록 순서, 서브 밖 프로젝트는 뒤에
  unread: string[]; // 속한 것은 아는데(프로젝트) 표를 아직 못 읽은 서브
  groupCount: number | null; // null = 확인 안 됨(못 불러온 서브 때문에 '없음'이라고 할 수 없다)
  available: boolean | null; // 속한 서브에서 모두 확인일 때만 true · null = 판정할 수 없음
}

/** 메인 목록의 서브마다 읽음·읽는 중·못 읽음 — 이 상태를 정하는 곳은 여기 하나다. 배정·필터·개인 크레딧·합계가 모두 이 결과를 본다.
 *  메인에 있는 그 서브의 프로젝트를 모르는 표는 옛것이다 — 메인을 읽을 때마다 서브도 다시 읽으므로 새 표가 올 때까지 읽는 중으로 둔다.
 *  메인(main)도 목록의 서브도 아닌 곳의 프로젝트가 오면 그곳은 못 읽은 서브로 둔다. */
export function mainSubStates(main: string, ids: string[], tables: SubCreditTable[] | null, projects: { id: string; workspace_id?: string | null }[]): SubCreditTable[] {
  const outside = [...new Set(projects.map((project) => project.workspace_id ?? ""))].filter((id) => id && id !== main && !ids.includes(id));
  return [...ids.map((id) => {
    const sub = tables?.find((item) => item.id === id);
    const known = sub?.table && new Set(sub.table.projects.map((project) => project.id));
    return sub && (!known || projects.every((project) => project.workspace_id !== id || known.has(project.id))) ? sub : { id, table: null, error: "", loading: true };
  }), ...outside.map((id) => ({ id, table: null, error: "서브 목록에 없습니다" }))];
}

/** 메인 멤버 시트 — 메인 줄에 서브 표들을 붙인다. 못 읽은 서브가 있으면 '없음'이라고 할 수 없다. */
export function mainMembers(rows: MemberTableRow[], projects: { id: string; workspace_id?: string | null }[], subs: SubCreditTable[]): MainMember[] {
  const people = new Map(mainPeople(subs).map((person) => [person.email, person]));
  const missing = subs.filter((sub) => !sub.table).map((sub) => sub.id);
  const home = new Map(projects.map((project) => [project.id, project.workspace_id]));
  const listed = new Set(rows.map((row) => row.email));
  // 역할은 작성자(uid)에게 붙는다 — 서브 명단에 없는 계정도 같은 작성자의 서브 줄이 말하는 새 값을 쓴다(메인 줄은 먼저 읽은 값이다)
  const byAuthor = new Map<string, { read: Set<string>; joined: Record<string, string[]> }>();
  for (const sub of subs) for (const row of sub.table?.rows ?? []) {
    if (!row.uid) continue; // 충돌로 잠긴 줄도 서버는 그 작성자의 역할을 싣는다
    const told = byAuthor.get(row.uid) ?? { read: new Set<string>(), joined: {} };
    byAuthor.set(row.uid, told);
    for (const { id } of sub.table!.projects) if ((home.get(id) || sub.id) === sub.id) {
      told.read.add(id);
      if (Object.prototype.hasOwnProperty.call(row.projects, id)) told.joined[id] = row.projects[id];
    }
  }
  const extra = [...people.values()].filter((person) => !listed.has(person.email))
    .map(({ name, entries }): MemberTableRow => {
      // 서브마다 보고한 작성자가 다를 수 있다 — 갈리면 대표 uid 를 두지 않는다(역할은 그 서브의 줄로 저장한다)
      const uid = entries.every((entry) => entry.row.uid === entries[0].row.uid) ? entries[0].row.uid : null;
      // 메인 줄이 없는 계정이다 — 참여는 아래에서 서브의 줄로만 센다(옛 서브 줄의 참여를 메인 것으로 옮기지 않는다)
      return { ...entries[0].row, name, uid, projects: {}, project_editable: Boolean(uid) && entries.some((entry) => entry.row.project_editable) };
    });
  // 못 읽은 서브의 프로젝트도 세지 않는다 — 그 서브의 작성자가 메인과 다르면 참여가 아닐 수 있다(속한 곳으로만 보인다)
  const unknownProjectIds = new Set(projects.filter((project) => missing.includes(project.workspace_id ?? "")).map((project) => project.id));
  const orderedSubIds = subs.map((sub) => sub.id);
  return [...rows, ...extra].map((source) => {
    const entries = people.get(source.email)?.entries ?? [];
    // 참여는 서브의 줄로 센다(작성자가 다르면 메인 줄에는 없고, 메인 표만 옛것일 수도 있다). 메인 줄은 그 서브의 줄이 없을 때만 쓴다
    // 메인이 아는 프로젝트는 지금 속한 서브의 줄만 말할 수 있다(다른 서브로 옮긴 직후 옛 서브 표에 남은 참여는 뺀다)
    const speaks = (entry: MainPersonEntry, id: string) => (home.get(id) || entry.sub.id) === entry.sub.id;
    const read = new Set(entries.flatMap((entry) => (entry.sub.table?.projects ?? []).filter((project) => speaks(entry, project.id)).map((project) => project.id)));
    const joined = Object.fromEntries(entries.flatMap((entry) => Object.entries(entry.row.projects).filter(([id]) => speaks(entry, id))));
    // 메인에 없는 계정은 제 서브 줄로만 센다(대표 uid 는 못 읽은 서브에서 갈릴 수 있다)
    const told = source.uid && listed.has(source.email) ? byAuthor.get(source.uid) : undefined;
    const own = Object.fromEntries([...Object.entries(source.projects).filter(([id]) => !told?.read.has(id)), ...Object.entries(told?.joined ?? {})]
      .filter(([id]) => !read.has(id) && !unknownProjectIds.has(id)));
    const row = { ...source, projects: { ...own, ...joined } };
    const belongs = new Set(entries.map((entry) => entry.sub.id));
    for (const project of projects) if (Object.prototype.hasOwnProperty.call(unknownProjectIds.has(project.id) ? source.projects : row.projects, project.id)) belongs.add(project.workspace_id ?? "");
    const inOrder = orderedSubIds.filter((id) => belongs.has(id));
    const unread = missing.filter((id) => belongs.has(id));
    const count = entries.filter((entry) => entry.group).length;
    const checks = entries.map((entry) => entry.row.is_available);
    return {
      row, entries, unread,
      places: [...inOrder, ...[...belongs].filter((id) => !inOrder.includes(id))],
      groupCount: !count && missing.length ? null : count,
      available: checks.includes(false) ? false : !checks.length || missing.length || inOrder.length > entries.length || checks.includes(null) ? null : true,
    };
  });
}
/** 한 사람의 그룹만 바꾸는 저장 본문. 서버는 목록에 없는 그룹을 **지우므로** 마지막에 받은 그룹을 전부 되보낸다.
 *  allowed_models·color 키는 보내지 않는다(= 유지). members 는 바꾼 한 줄만 — 안 적힌 이메일은 그대로다. */
export function groupAssignBody(credit: CreditPlanSettings, email: string, groupId: string | null): CreditPlanSaveBody {
  return {
    revision: credit.plan.revision ?? 0,
    note: credit.plan.note,
    groups: credit.groups.map((group) => ({
      id: group.id,
      name: group.name,
      monthly_limit: group.monthly_limit,
      limit_period: group.limit_period ?? "month",
    })),
    members: [{ email, group_id: groupId }],
  };
}

/** 그룹 추가·편집 본문. 그룹 목록은 최신 전체를 보내되 허용 모델은 편집한 그룹에만 명시하고,
 * 멤버는 실제로 바뀐 이메일만 보내 필터 밖 배정을 보존한다. */
export function groupEditBody(credit: CreditPlanSettings, edited: DraftGroup, memberEmails: string[]): CreditPlanSaveBody {
  const selected = new Set(memberEmails);
  const currentByEmail = new Map(credit.members.map((member) => [member.email, member]));
  const members: { email: string; group_id: string | null }[] = [];
  for (const member of credit.members) {
    if (selected.has(member.email) && member.group_id !== edited.id) {
      members.push({ email: member.email, group_id: edited.id });
    } else if (!selected.has(member.email) && member.group_id === edited.id) {
      members.push({ email: member.email, group_id: null });
    }
  }
  for (const email of selected) {
    if (!currentByEmail.has(email)) members.push({ email, group_id: edited.id });
  }

  const editedBody = {
    id: edited.id,
    name: edited.name.trim(),
    monthly_limit: edited.unlimited ? null : Number(stripThousands(edited.limitInput)),
    limit_period: edited.limitPeriod,
    ...(edited.limitMode ? { limit_mode: edited.limitMode } : {}),
    allowed_models: [...edited.allowedModels],
    ...(edited.color ? { color: edited.color } : {}),
  };
  const exists = credit.groups.some((group) => group.id === edited.id);
  return {
    revision: credit.plan.revision,
    note: credit.plan.note,
    groups: [
      ...credit.groups.map((group) => (group.id === edited.id ? editedBody : {
        id: group.id,
        name: group.name,
        monthly_limit: group.monthly_limit,
        limit_period: group.limit_period ?? "month",
      })),
      ...(exists ? [] : [editedBody]),
    ],
    members,
  };
}

/** 그룹 색상 한 칸 저장. 다른 그룹의 color 키는 빼서 동시에 바뀐 색을 덮지 않는다. */
export function groupColorBody(credit: CreditPlanSettings, groupId: string, color: string): CreditPlanSaveBody {
  return {
    revision: credit.plan.revision,
    note: credit.plan.note,
    groups: credit.groups.map((group) => ({
      id: group.id,
      name: group.name,
      monthly_limit: group.monthly_limit,
      limit_period: group.limit_period ?? "month",
      ...(group.id === groupId ? { color } : {}),
    })),
  };
}

/** 그룹 삭제 — 그 그룹만 뺀 목록을 보낸다. 서버가 빠진 그룹의 배정·몫을 함께 지우므로 members 는 싣지 않고,
 *  남는 그룹의 허용 모델·색은 키를 빼서 기존값을 유지한다(save_settings). 생성·크레딧 기록은 사람별이라 그대로다. */
export function groupDeleteBody(credit: CreditPlanSettings, groupId: string): CreditPlanSaveBody {
  return {
    revision: credit.plan.revision,
    note: credit.plan.note,
    groups: credit.groups.filter((group) => group.id !== groupId).map((group) => ({
      id: group.id,
      name: group.name,
      monthly_limit: group.monthly_limit,
      limit_period: group.limit_period ?? "month",
    })),
  };
}

/** 그룹 한도 한 줄 저장. 다른 그룹의 모델·색상과 전체 멤버 배정은 키를 빼서 기존값을 유지한다. */
export function groupTermsBody(
  credit: CreditPlanSettings,
  groupId: string,
  monthlyLimit: number | null,
  limitPeriod: LimitPeriod,
  limitMode?: LimitMode,
): CreditPlanSaveBody {
  return {
    revision: credit.plan.revision,
    note: credit.plan.note,
    groups: credit.groups.map((group) => ({
      id: group.id,
      name: group.name,
      monthly_limit: group.id === groupId ? monthlyLimit : group.monthly_limit,
      limit_period: group.id === groupId ? limitPeriod : group.limit_period ?? "month",
      ...(group.id === groupId && limitMode ? { limit_mode: limitMode } : {}),
    })),
  };
}

/** 그룹 한도 금액 저장(여러 그룹을 한 요청으로). 기간·방식은 받은 값을 되보낸다. */
export function groupLimitsBody(credit: CreditPlanSettings, limits: ReadonlyMap<string, number | null>): CreditPlanSaveBody {
  return {
    revision: credit.plan.revision,
    note: credit.plan.note,
    groups: credit.groups.map((group) => ({
      id: group.id,
      name: group.name,
      monthly_limit: limits.has(group.id) ? limits.get(group.id)! : group.monthly_limit,
      limit_period: group.limit_period ?? "month",
    })),
  };
}

/** 여러 칸을 한 요청으로 보낼 때의 기준 — 칸마다 고치기 시작한 때가 다르다. 가장 새 원문 위에 칸마다의 시작값을 얹고 번호는 가장 옛것을 쓴다:
 *  그 뒤로 서버가 바뀌었으면 반드시 409 가 나고, 충돌은 칸마다 제 시작값과 견준다(옛 원문 하나로 견주면 나중에 고친 칸의 입력이 빠진다). */
export function editedBaseline(changes: { key: string; before: number | null; base: CreditPlanSettings }[], field: "quota" | "limit"): CreditPlanSettings {
  const bases = changes.map(({ base }) => base).sort((a, b) => a.plan.revision - b.plan.revision);
  const newest = bases[bases.length - 1];
  // 그사이 지워진 그룹·사람은 가장 새 원문에 없다 — 고치기 시작한 때의 줄을 살려 '지워졌다'는 충돌로 묻게 한다(빼면 입력이 말없이 사라진다)
  const withGone = <T,>(rowsOf: (settings: CreditPlanSettings) => T[], idOf: (row: T) => string): T[] => {
    const rows = [...rowsOf(newest)], has = new Set(rows.map((row) => idOf(row).toLowerCase()));
    for (const { key, base } of changes) {
      const gone = has.has(key.toLowerCase()) ? undefined : rowsOf(base).find((row) => idOf(row).toLowerCase() === key.toLowerCase());
      if (gone) rows.push(gone);
    }
    return rows;
  };
  const before = new Map(changes.map((change) => [change.key.toLowerCase(), change.before]));
  const startOf = (key: string, now: number | null) => { const start = before.get(key.toLowerCase()); return start === undefined ? now : start; };
  return {
    ...newest, plan: { ...newest.plan, revision: bases[0].plan.revision },
    ...(field === "limit" ? { groups: withGone((settings) => settings.groups, (group) => group.id).map((group) => ({ ...group, monthly_limit: startOf(group.id, group.monthly_limit) })) }
      : { members: withGone((settings) => settings.members, (member) => member.email).map((member) => ({ ...member, quota: startOf(member.email, member.quota ?? null) })) }),
  };
}

/** 사람별 몫 저장(여러 명을 한 요청으로 — 모두 저장되거나 모두 안 된다). `quota` 만 싣고 `group_id` 키는 빼서 소속을 건드리지 않는다
 *  (null = 자동 몫으로 되돌리기). 그룹 목록은 서버가 목록에 없는 그룹을 지우므로 최신 전체를 되보낸다. */
export function memberQuotaBody(
  credit: CreditPlanSettings,
  members: { email: string; quota: number | null }[],
): CreditPlanSaveBody {
  return {
    revision: credit.plan.revision,
    note: credit.plan.note,
    groups: credit.groups.map((group) => ({
      id: group.id,
      name: group.name,
      monthly_limit: group.monthly_limit,
      limit_period: group.limit_period ?? "month",
    })),
    members,
  };
}

export function matchesMemberQuery(row: MemberTableRow, query: string): boolean {
  const q = query.trim().toLowerCase();
  return !q || row.name.toLowerCase().includes(q) || row.email.toLowerCase().includes(q);
}

/** 프로젝트 순서(§16 합의 4) — 전체 활성 목록에서 **이 워크스페이스 프로젝트가 있던 자리에만** 새 순서를 채운다.
 *  다른 프로젝트 자리는 그대로. 두 목록의 워크스페이스 프로젝트가 서로 다르면(그 사이 바뀜) null. */
export function fillReorder(fullIds: string[], newOrder: string[]): string[] | null {
  const mine = new Set(newOrder);
  const slots = fullIds.filter((id) => mine.has(id));
  if (slots.length !== newOrder.length) return null;
  let next = 0;
  return fullIds.map((id) => (mine.has(id) ? newOrder[next++] : id));
}
