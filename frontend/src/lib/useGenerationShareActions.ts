import { api } from "../api";
import { errorDetail } from "./http";
import { postLibraryChanged } from "./libraryBroadcast";
import type { Generation } from "../types";
import { shareableGenerations } from "./generationDisplay";
import { publishedSuccessCount, withMirrorPendingNotice } from "./shareMirrorPending";
import { t } from "./i18n";
import { armStateGlow } from "./stateGlow";
import { SLOW_NOTICE, slowRefs, watchSlowRequests } from "./shareConfirm";

const unsentNotice = (count: string) => t("{count}개는 보내지 않았습니다.").replace("{count}", count);
const shareMessage = (message: string) => message.replace(/(\d+)개는 보내지 않았습니다\./g, (_, count) => unsentNotice(count));

interface UseGenerationShareActionsArgs {
  bumpBoard: () => void;
  flash: (message: string) => void;
  reload: () => Promise<void>;
}

export function useGenerationShareActions({
  bumpBoard,
  flash,
  reload,
}: UseGenerationShareActionsArgs) {
  const pushShare = async (ids: string[]): Promise<number> => {
    if (!ids.length) return 0;
    armStateGlow(ids); // 공유로 바뀐 카드가 재조회 뒤 라임으로 빛난다
    try {
      const r = await api.publishToShared(ids);
      const succeeded = publishedSuccessCount(r, ids.length);
      // 서버가 반영하지 않은(blocked) 항목은 조용히 넘기지 않고 사유를 보여준다 —
      // 무음 유실이면 사용자는 "공유됨"으로 믿는다.
      const summary = t("{count}개 팀 공유.").replace("{count}", String(succeeded));
      let message = r.message ? `${summary} ${shareMessage(r.message)}` : summary;
      const confirming = r.confirming ?? [];
      if (confirming.length) message += t(" · {count}개 확인 중").replace("{count}", String(confirming.length));
      flash(withMirrorPendingNotice(message, r, t));
      watchSlowRequests(confirming, flash, afterSettled);
      if (succeeded) postLibraryChanged(); // 관리탭 즉시 재조회(공유→게시 상태 반영)
      return succeeded;
    } catch (e) {
      const refs = slowRefs(e);
      if (refs) {
        // 서버가 늦어 결과 불명 — 실패가 아니라 '확인 중'. 끝은 원장으로 확인하고 알린다(Jay 결정 10A)
        let message = t(SLOW_NOTICE) + t(" · {count}개 확인 중").replace("{count}", String(refs.length));
        const unsent = ids.length - refs.length;
        if (unsent > 0) message += ` · ${unsentNotice(String(unsent))} ${t("다시 공유해 주세요.")}`;
        flash(message);
        watchSlowRequests(refs, flash, afterSettled);
        return 0;
      }
      flash(t("공유 실패:") + " " + errorDetail(e)); // "TypeError: Failed to fetch" 같은 앞머리도 뗀다(lib/http 한 곳)
      return 0;
    }
  };
  const afterSettled = async () => {
    postLibraryChanged();
    await reload();
    bumpBoard();
  };

  const onPublish = async (g: Generation) => {
    try {
      await pushShare([g.id]);
      await reload();
      bumpBoard();
    } catch (e) {
      flash(t("공유 실패:") + " " + errorDetail(e));
    }
  };

  const boardShare = async (sel: Generation[]) => {
    const targets = shareableGenerations(sel);
    if (!targets.length) {
      flash(t("공유할 항목이 없습니다(내 완료·미공유만)."));
      return;
    }
    try {
      await pushShare(targets.map((g) => g.id));
      await reload();
      bumpBoard();
    } catch (e) {
      flash(t("공유 실패:") + " " + errorDetail(e));
    }
  };

  // 폴더 우클릭 '팀 공유' — 후보 판정·분할 발행은 로컬 허브가 한다. 성공 수는 서버가 실제 수락한 수(accepted —
  //  후보 수·attempted−blocked 가 아니다: 배치에서 제외된 후보까지 성공으로 세는 과대 표시 방지, 코덱스 코드 리뷰 P2).
  const folderShare = async (projectId: string, folderPath: string, name: string) => {
    try {
      const r = await api.publishFolderToShared(projectId, folderPath);
      const succeeded = r.accepted;
      let message =
        r.total === 0
          ? t("'{name}' 폴더에 공유할 항목이 없습니다(내 완료·미공유만).").replace("{name}", () => name)
          : t("'{name}' 폴더 {count}개 팀 공유.").replace("{count}", String(succeeded)).replace("{name}", () => name);
      if (r.message) message += ` ${shareMessage(r.message)}`;
      const confirming = r.confirming ?? [];
      if (confirming.length) message += t(" · {count}개 확인 중").replace("{count}", String(confirming.length)); // 늦은 서버(Jay 결정 10A)
      if (r.error)
        message += " " + t("중단: {error} (미처리 {count}개 — 다시 실행하면 이어서 공유)")
          .replace("{count}", String(r.unprocessed)).replace("{error}", () => t(r.error!));
      flash(withMirrorPendingNotice(message, r, t));
      watchSlowRequests(confirming, flash, afterSettled);
      if (succeeded) postLibraryChanged({ projectId });
      await reload();
      bumpBoard();
    } catch (e) {
      flash(t("공유 실패:") + " " + errorDetail(e)); // "TypeError: Failed to fetch" 같은 앞머리도 뗀다(lib/http 한 곳)
    }
  };

  return { boardShare, onPublish, folderShare };
}
