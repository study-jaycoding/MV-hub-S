export const MIRROR_PENDING_NOTICE = "일부 로컬 반영은 잠시 후 자동 동기화됩니다";

export interface MirrorPendingResult {
  mirror_pending?: boolean;
}

// 새 허브는 로컬 반영과 별개로 서버 수락 수를 준다. 옛 허브에서만 요청 수로 추정한다.
export function publishedSuccessCount(
  result: MirrorPendingResult & { accepted?: number; published: number; blocked?: number },
  requested: number,
): number {
  return result.accepted ?? (result.mirror_pending ? Math.max(0, requested - (result.blocked ?? 0)) : result.published);
}

export function withMirrorPendingNotice(
  message: string,
  result: MirrorPendingResult | null | undefined,
  translate: (text: string) => string = (text) => text,
): string {
  return result?.mirror_pending ? `${message} ${translate(MIRROR_PENDING_NOTICE)}` : message;
}
