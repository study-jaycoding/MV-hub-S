import { useScopedConfirm } from "./useScopedConfirm";
import type { Dispatch, SetStateAction } from "react";
import { api } from "../api";
import { errorDetail } from "./http";
import { postLibraryChanged } from "./libraryBroadcast";
import type { Generation } from "../types";
import {
  bulkResultText,
  purgeConfirmText,
  runGenerationBulk,
  runGenerationTrash,
  trashResultText,
  trashConfirmText,
} from "./bulkGenerationActions";

interface UseGenerationTrashActionsArgs {
  bumpBoard: () => void;
  clearSelect: () => void;
  flash: (message: string) => void;
  reload: () => Promise<void>;
  selected: Set<string>;
  scopeKey: string;
  boardSelected: Generation[];
  setBoardSelected: Dispatch<SetStateAction<Generation[]>>;
}

export function useGenerationTrashActions({
  bumpBoard,
  clearSelect,
  flash,
  reload,
  selected,
  scopeKey,
  boardSelected,
  setBoardSelected,
}: UseGenerationTrashActionsArgs) {
  // 묻는 것은 툴바의 앱 확인 창(LibraryToolbar → common/HostConfirm, Jay 2026-10-30) — 여기서는 확인이 끝난 뒤 바로 정리한다.
  const clearFailed = async () => {
    try {
      const r = await api.clearFailed();
      flash(`${r.removed}건을 휴지통으로 보냈습니다.`);
      await reload();
    } catch (e) {
      flash("정리 오류: " + errorDetail(e));
    }
  };

  // 고른 것은 번호로 견준다 — 목록을 다시 읽으면 같은 선택도 새 배열이 된다
  const ask = useScopedConfirm(scopeKey, [...selected].join("\n"), boardSelected.map((g) => g.id).join("\n"));
  const boardDelete = async (sel: Generation[]) => {
    const ids = sel.map((g) => g.id);
    if (!ids.length) return;
    if (!await ask(trashConfirmText(ids.length, false), { confirmLabel: "휴지통으로 이동" })) return;
    try {
      const { shared, failed } = await runGenerationTrash(ids, (id) => api.deleteGeneration(id));
      setBoardSelected([]);
      await reload();
      bumpBoard();
      postLibraryChanged();
      flash(trashResultText(ids.length, shared, failed));
    } catch (e) {
      flash("삭제 실패: " + errorDetail(e));
    }
  };

  // 씬 팝업 전용 — 삭제에 성공한 id 만 돌려준다(취소/실패 시 씬 카드가 잘못 정리되지 않게).
  const deleteReturningIds = async (sel: Generation[], current?: () => boolean): Promise<string[]> => {
    const ids = sel.map((g) => g.id);
    if (!ids.length) return [];
    if (!await ask(trashConfirmText(ids.length, false), { confirmLabel: "휴지통으로 이동" })) return [];
    if (current && !current()) return [];
    const { done, shared, failed } = await runGenerationTrash(ids, (id) => api.deleteGeneration(id));
    // 실제 삭제된 id 는 항상 돌려준다 — 후처리(reload) 실패로 호출자(씬 정리)가 막히지 않게.
    try {
      await reload();
      bumpBoard();
      postLibraryChanged();
    } catch {
      /* 라이브러리 갱신 실패는 무시 — 삭제 자체는 성공 */
    }
    flash(trashResultText(ids.length, shared, failed));
    return done;
  };

  const bulkDelete = async () => {
    const ids = [...selected];
    if (!ids.length) return;
    if (!await ask(trashConfirmText(ids.length, true), { confirmLabel: "휴지통으로 이동" })) return;
    if (ids.length !== selected.size || ids.some(id => !selected.has(id))) return;
    const { shared, failed } = await runGenerationTrash(ids, (id) => api.deleteGeneration(id));
    clearSelect();
    await reload();
    postLibraryChanged();
    flash(trashResultText(ids.length, shared, failed));
  };

  const bulkRestore = async () => {
    const ids = [...selected];
    if (!ids.length) return;
    const failed = await runGenerationBulk(ids, (id) => api.restoreGeneration(id));
    clearSelect();
    await reload();
    postLibraryChanged();
    flash(bulkResultText(ids.length, failed, "복구했습니다.", "복구"));
  };

  const bulkPurge = async () => {
    const ids = [...selected];
    if (!ids.length) return;
    if (!await ask(purgeConfirmText(ids.length), { confirmLabel: "영구 삭제", danger: true })) return;
    if (ids.length !== selected.size || ids.some(id => !selected.has(id))) return;
    const failed = await runGenerationBulk(ids, (id) => api.purgeTrashed(id));
    clearSelect();
    await reload();
    flash(bulkResultText(ids.length, failed, "영구 삭제했습니다.", "영구 삭제"));
  };

  const onRestore = async (g: Generation) => {
    try {
      await api.restoreGeneration(g.id);
      await reload();
      postLibraryChanged();
      flash("복구했습니다.");
    } catch (e) {
      flash("복구 실패: " + errorDetail(e));
    }
  };

  return {
    boardDelete,
    bulkDelete,
    bulkPurge,
    bulkRestore,
    clearFailed,
    deleteReturningIds,
    onRestore,
  };
}
