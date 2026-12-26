import { useLayoutEffect, useMemo, useRef } from "react";
import { loadJSON, saveJSON } from "./storage";
import { STORAGE_KEYS } from "./storageKeys";
import { GLOBAL_ROLE_LABEL, type Account, type Member, type ProjectMember } from "../types";

export type ProviderIdentity = { uid: string | null; name: string | null; email: string | null };

export function accountRoleText(account?: Account | null): string {
  const roles = account?.global_roles || [];
  return roles.map((r) => (GLOBAL_ROLE_LABEL[r] || r).split(" · ")[0]).join("/");
}

export function accountDisplayName(
  account?: Account | null,
  provider?: ProviderIdentity | null,
): string {
  return account?.name || account?.email || provider?.name || "사용자";
}

export function accountEmail(account?: Account | null, provider?: ProviderIdentity | null): string {
  return account?.email || provider?.email || "—";
}

export function accountUid(account?: Account | null, provider?: ProviderIdentity | null): string {
  return account?.creator_uid || provider?.uid || "—";
}

/** 본창이 '같은 계정·같은 서버인가'를 가리는 열쇠 — 바뀌면 목록·대화·연결을 비우고 새로 받는다.
 *  로컬 허브는 이메일(hub)을 먼저 알고 같은 계정의 번호(confirmed = me)를 뒤에 받는다. 그 사이는 지난번에 확인한 번호로 채운다 —
 *  비워 두면 앱을 열 때마다 번호를 안 순간에 받은 목록을 버린다(카드가 사라졌다 나왔다). 번호가 정말 바뀌었으면 그때 바뀐다.
 *  창끼리 이 열쇠를 견줘 변경 통보를 받는다 — 그 창이 처음 본 값 따위를 넣지 말 것. */
export function useLibraryAuthKey(hub: Account | null, confirmed: Account | null, serverUrl?: string | null): string {
  const base = JSON.stringify([hub?.email, serverUrl]);
  const uid = confirmed?.creator_uid ?? null;
  const confirmedBase = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (!confirmed) return;
    confirmedBase.current = base;
    saveJSON(STORAGE_KEYS.confirmedUid, [base, uid]);
  }, [confirmed, base, uid]);
  // 계정·서버마다 한 번만 읽는다 — 확인을 기다리는 동안 다른 창이 고쳐 적어도 이 창의 목록을 비우지 않는다
  const remembered = useMemo(() => {
    const last = loadJSON<unknown>(STORAGE_KEYS.confirmedUid);
    return Array.isArray(last) && last[0] === base && typeof last[1] === "string" ? last[1] : null;
  }, [base]);
  // 확인된 계정이 풀린 것(인증 만료)은 바뀐 것이다
  return JSON.stringify([hub?.email, serverUrl, confirmed ? uid : confirmedBase.current === base ? "signed-out" : remembered]);
}

export function roleLabelList(roles?: string[]): string {
  return (roles || []).map((r) => (GLOBAL_ROLE_LABEL[r] || r).split(" · ")[0]).join(", ");
}

const SYSTEM_EMAILS = new Set(["admin@millionvolt.com"]);

export function isSystemAccountEmail(email?: string | null): boolean {
  return !!email && SYSTEM_EMAILS.has(email.toLowerCase());
}

export function findCurrentMember(account: Account | null | undefined, members: Member[]): Member | undefined {
  return (
    (account &&
      members.find(
        (member) =>
          (!!account.creator_uid && member.uid === account.creator_uid) ||
          (!!account.email &&
            !!member.email &&
            member.email.toLowerCase() === account.email.toLowerCase()),
      )) ||
    members.find((member) => member.is_mine)
  );
}

export function viewerGlobalRoles(account: Account | null | undefined, members: Member[]): string[] {
  const current = findCurrentMember(account, members);
  if (current?.global_roles?.length) return current.global_roles;
  if (account?.global_roles?.length) return account.global_roles;
  if (account) return ["member"];
  return ["admin"];
}

export function systemMemberUids(members: Member[]): Set<string> {
  return new Set(members.filter((member) => isSystemAccountEmail(member.email)).map((member) => member.uid));
}

export function isSystemMember(
  member: { uid: string; email?: string | null },
  systemUids: Set<string>,
): boolean {
  return isSystemAccountEmail(member.email) || systemUids.has(member.uid);
}

export function visibleAdminMembers(members: Member[], systemUids: Set<string>): Member[] {
  return members.filter((member) => !isSystemMember(member, systemUids));
}

export function visibleAdminAccounts(accounts: Account[]): Account[] {
  return accounts.filter((account) => !isSystemAccountEmail(account.email));
}

export function projectRoleCounts(
  members: ProjectMember[],
  systemUids: Set<string>,
): { project_manager: number; supervisor: number; creator: number } {
  const counts = { project_manager: 0, supervisor: 0, creator: 0 };
  members
    .filter((member) => !systemUids.has(member.uid))
    .forEach((member) =>
      (member.roles || []).forEach((role) => {
        if (role in counts) counts[role as keyof typeof counts] += 1;
      }),
    );
  return counts;
}
