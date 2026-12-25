// 생성 위치의 저장 확정·결과 연결·재시작 복구를 소유한다. 제출 정책과 화면 배선은 호출자에 남긴다.
import { useCallback, useEffect, useMemo, useRef, type Dispatch, type SetStateAction } from "react";
import { api } from "../api";
import { canvasTarget, type CanvasDocumentPort } from "../features/canvas/api";
import { getAccountNamespace } from "./accountScope";
import type { Filters, Generation } from "../types";
import { mergeLocalGenerations } from "./usePromptCreatedActions";
import { subscribeSceneSaveState, listPersistedScenes, listScenes, variantIds, type Scene } from "./scenes";
import {
  createCanvasGenerationLinks,
  type CanvasGenerationLink, type CanvasGenerationTarget,
} from "./canvasGenerationRecovery";
import { seedPending } from "./sceneRecentDoneStore";
import { beginSceneWork, canvasSceneTarget, isCanvasFloating, ownsScene, sceneOwnershipToken, subscribeSceneWindows } from "./popupWindows";

interface Args {
  authReady: boolean;
  scenes: Scene[];
  canvasDocument: CanvasDocumentPort;
  filtersRef: { current: Pick<Filters, "tab"> };
  setGens: Dispatch<SetStateAction<Generation[]>>;
}

export function useCanvasGenerationLinks({ authReady, scenes, canvasDocument, filtersRef, setGens }: Args) {
  const generationWork = useRef(new Map<string, () => void>());
  const isCanvasGenerationRemoved = useCallback((link: CanvasGenerationLink) => {
    const card = canvasDocument.snapshot(canvasTarget(link.scene_id))?.cards.find(c => c.id === link.card_id);
    if (!card || variantIds(card).includes(link.generation_id)) return false;
    // 결과 창에서 지우면 번호만 먼저 빠지거나, 복구가 연결을 확인해 작업을 해제한 뒤 번호가 빠진다.
    return !generationWork.current.has(link.generation_id)
      || !!card.pendingGenerationAttempts?.some(a => a.attemptId === link.attempt_id);
  }, [canvasDocument]);
  const finishGeneration = (id: string) => { const done = generationWork.current.get(id); generationWork.current.delete(id); done?.(); };
  // 생성 표식이 **저장소 확정본**에 실제로 들어 있는가. 확정 Promise 가 true 여도, 그사이 대상 카드가
  // 지워졌거나 뒤 연산이 표식을 덮었을 수 있다 — 필요한 표식의 존재를 직접 본다(Codex).
  const canvasMarksPersisted = (sceneId: string, links: CanvasGenerationLink[]): boolean => {
    const cards = listPersistedScenes(null).find((scene) => scene.id === sceneId)?.cards || [];
    return links.every((link) =>
      (cards.find((card) => card.id === link.card_id)?.pendingGenerationAttempts || []).some(
        (attempt) => attempt.attemptId === link.attempt_id,
      ),
    );
  };
  const prepareCanvasGenerationBatch = useCallback(async (
    sceneId: string,
    cardIds: string[],
    fixedLinks?: CanvasGenerationLink[],
  ): Promise<CanvasGenerationLink[]> => {
    if (fixedLinks && (fixedLinks.length !== cardIds.length || fixedLinks.some((link, index) => link.scene_id !== sceneId || link.card_id !== cardIds[index]))) return [];
    const release = beginSceneWork(canvasSceneTarget(sceneId));
    if (!release) return [];
    let submittedBoundary = false;
    try {
      const links = fixedLinks ?? cardIds.flatMap((cardId) =>
        createCanvasGenerationLinks({ sceneId, cardId }, 1),
      );
      const target = canvasTarget(sceneId);
      if (!canvasDocument.snapshot(target)?.cards.some(card => card.kind === "generation" && cardIds.includes(card.id))) return [];
      // ★표식이 **저장소에 확정된 뒤에만** 링크를 준다. 화면 값에는 그 틱에 들어가지만 저장소 확정은
      //  뒤따르므로, 그것을 기다리지 않고 생성 요청을 보내면 그 사이 앱이 닫혔을 때 결과가 어느 카드
      //  것인지 복구할 수 없다(적대 리뷰 r2 P1). 호출부는 links 수가 batch 와 다르면 제출을 멈추고
      //  사용자에게 알린다(useSpotlightSubmit).
      const { queued: applied, confirmed } = canvasDocument.commit(target, { type: "reserveGeneration", links, createdAt: Date.now() });
      if (!applied) return [];
      const durable = (await confirmed) && canvasMarksPersisted(sceneId, links);
      if (!durable) {
        // 확정 못 함 — **내 표식만** 걷어낸다. 남겨 두면 저장소가 나중에 다시 시도해 확정하고, 보내지도
        // 않은 생성의 표식이 유령으로 살아난다.
        const dropMarks = (): boolean => {
          if (!canvasDocument.snapshot(target)) return true;
          return links.every(link => canvasDocument.commit(target, { type: "discardGeneration", cardId: link.card_id, generationId: link.generation_id }).queued);
        };
        if (!dropMarks()) {
          // 밀린 편집이 상한에 닿아 걷어내기조차 받지 못했다(저장소가 오래 막힘) — 저장이 풀리면 다시 걷어낸다.
          // 그냥 두면 앞서 접수된 표식만 뒤늦게 확정된다(Codex 코드 리뷰 P2. 2분 뒤 복구가 치우기는 한다).
          const off = subscribeSceneSaveState((failed) => {
            if (failed) return;
            off();
            dropMarks();
          });
        }
        return [];
      }
      seedPending(links.map((link) => link.generation_id));
      const remaining = new Set(links.map(link => link.generation_id));
      for (const id of remaining) generationWork.current.set(id, () => { remaining.delete(id); if (!remaining.size) release(); });
      submittedBoundary = true;
      return links;
    } finally { if (!submittedBoundary) release(); }
  }, [canvasDocument]);
  const prepareCanvasGeneration = useCallback((
    target: CanvasGenerationTarget,
    count: number,
  ): Promise<CanvasGenerationLink[]> => prepareCanvasGenerationBatch(
    target.sceneId,
    Array.from({ length: Math.max(1, Math.trunc(count) || 1) }, () => target.cardId),
  ), [prepareCanvasGenerationBatch]);

  const settleCanvasGeneration = useCallback((
    link: Pick<CanvasGenerationLink, "scene_id" | "card_id">,
    generation: Generation,
  ) => {
    finishGeneration(generation.id);
    // 서버 성공은 카드 저장과 별개다. 연결 실패는 호출자가 반영 실패로 집계해 재제출을 막는다.
    mergeLocalGenerations(filtersRef, setGens, [generation]);
    seedPending([generation.id]);
    // 띄우기 전에 낸 생성의 결과 — 캔버스가 다른 창에 떠 있으면 그 창의 복구(아래 recover)가 카드에 붙인다. 여기서 쓰면 그 창이 모른 채 덮는다
    if (!ownsScene(canvasSceneTarget(link.scene_id))) return;
    const receipt = canvasDocument.commit(canvasTarget(link.scene_id), { type: "settleGeneration", cardId: link.card_id, generationId: generation.id });
    if (!receipt.queued && listScenes(null).some(scene => scene.id === link.scene_id)) throw new Error("캔버스 생성 결과를 저장하지 못했습니다.");
  }, [canvasDocument, filtersRef, setGens]);
  const discardCanvasGeneration = useCallback((link: CanvasGenerationLink) => {
    finishGeneration(link.generation_id);
    if (!ownsScene(canvasSceneTarget(link.scene_id))) return;
    canvasDocument.commit(canvasTarget(link.scene_id), { type: "discardGeneration", cardId: link.card_id, generationId: link.generation_id });
  }, [canvasDocument]);

  // 응답 전에 앱을 닫은 생성 시도를 재시작 시 복구한다. 서버 연결표 + 미리 정한 generation id를
  // 함께 확인하고, 서버에 도달하지 않은 표식만 2분 뒤 제거한다.
  const canvasAttemptSig = useMemo(
    () => scenes.flatMap((scene) =>
      scene.cards.flatMap((card) =>
        (card.pendingGenerationAttempts || []).map(
          (attempt) => `${scene.id}:${card.id}:${attempt.attemptId}:${attempt.generationId}:${attempt.createdAt}`,
        ),
      ),
    ).join("|"),
    [scenes],
  );
  useEffect(() => {
    if (!authReady || !canvasAttemptSig) return;
    let alive = true;
    const accountNamespace = getAccountNamespace();
    let timer: number | undefined;
    let recovering = false, recoverAgain = false;
    const recover = async () => {
      if (!alive) return;
      if (recovering) { recoverAgain = true; return; }
      recovering = true;
      try {
        const current = listScenes(null).filter(scene => ownsScene(canvasSceneTarget(scene.id)));
        const attempts = current.flatMap((scene) =>
          scene.cards.flatMap((card) =>
            (card.pendingGenerationAttempts || []).map((attempt) => ({ scene, card, attempt })),
          ),
        );
        if (!attempts.length) return;
        const queried = new Map(attempts.map(({ scene }) => [scene.id, sceneOwnershipToken(canvasSceneTarget(scene.id))]));
        const stillOwned = (sceneId: string) => ownsScene(canvasSceneTarget(sceneId))
          && queried.get(sceneId) === sceneOwnershipToken(canvasSceneTarget(sceneId));
        // 숨은 창에선 서버를 찌르지 않는다(앱의 다른 폴러와 같은 규칙 — useSceneGenData·
        // useSyncStatus 참고). ★탭이 아니라 '창이 보이는가'로만 쉰다: 이건 표시용 조회가 아니라
        // 생성 시도 이어붙이기라 캔버스 탭 밖에서도 돌아야 한다.
        // 체인이 끊기지 않게 다음 차례는 그대로 예약하고, 복귀 시엔 아래 리스너가 즉시 당겨온다.
        // 캔버스가 다른 창에 떠 있는 동안도 쉰다 — 그 창이 같은 복구를 돌고, 두 창이 같은 씬에 쓰면 그 창이 모른 채 덮는다
        if (document.visibilityState === "hidden" || isCanvasFloating()) {
          if (alive) timer = window.setTimeout(recover, 2500);
          return;
        }
        try {
          const [resolved, batch] = await Promise.all([
            api.resolveCanvasGenerationLinks(attempts.map(({ attempt }) => attempt.attemptId)),
            api.getGenerationsBatch(attempts.map(({ attempt }) => attempt.generationId)),
          ]);
          if (!alive || accountNamespace !== getAccountNamespace()) return;
          const existing = new Set(Object.keys(batch.items));
          mergeLocalGenerations(filtersRef, setGens, Object.values(batch.items));
          const resolvedAttemptIds = new Set(resolved.links.map((link) => link.attempt_id));
          const orphanLinks = attempts
            .filter(({ scene, attempt }) =>
              stillOwned(scene.id) && existing.has(attempt.generationId) && !resolvedAttemptIds.has(attempt.attemptId),
            )
            .map(({ scene, card, attempt }) => ({
              attempt_id: attempt.attemptId,
              generation_id: attempt.generationId,
              scene_id: scene.id,
              card_id: card.id,
            }));
          const repaired = orphanLinks.length
            ? await api.repairCanvasGenerationLinks(orphanLinks)
            : { links: [] };
          if (!alive || accountNamespace !== getAccountNamespace()) return;
          const recoveryLinks = [...resolved.links, ...repaired.links];
          const resolvedAttempts = new Map(recoveryLinks.map(link => [link.attempt_id, link]));
          for (const sceneId of queried.keys()) {
            if (!stillOwned(sceneId)) continue;
            const target = { accountNamespace, sceneId };
            const before = canvasDocument.snapshot(target);
            const receipt = canvasDocument.commit(target, { type: "reconcileGenerations", links: recoveryLinks, now: Date.now() });
            if (!receipt.queued) continue;
            const pending = new Set(canvasDocument.snapshot(target)?.cards.flatMap(card =>
              (card.pendingGenerationAttempts ?? []).map(attempt => attempt.generationId)));
            for (const { scene, card, attempt } of attempts) {
              if (scene.id !== sceneId || pending.has(attempt.generationId)) continue;
              const linked = resolvedAttempts.get(attempt.attemptId);
              if (linked?.scene_id === sceneId && linked.card_id === card.id && linked.generation_id === attempt.generationId) {
                finishGeneration(attempt.generationId);
                continue;
              }
              // 결과 창에서 삭제가 성공하면 withoutVariants가 번호만 뺀다. 남은 표식까지 만료돼도 자동 정리로 오인하지 않는다.
              const previous = before?.cards.find(c => c.id === card.id);
              if (previous?.pendingGenerationAttempts?.some(a => a.attemptId === attempt.attemptId)
                && !variantIds(previous).includes(attempt.generationId)) finishGeneration(attempt.generationId);
            }
          }
        } catch {
          // 백엔드가 아직 시작 중이거나 일시 끊김이면 표식을 그대로 두고 다음 주기에 재확인한다.
        }
        if (alive) timer = window.setTimeout(recover, 2500);
      } finally {
        recovering = false;
        if (recoverAgain && alive) { recoverAgain = false; if (timer) clearTimeout(timer); void recover(); }
      }
    };
    void recover();
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      if (timer) clearTimeout(timer);
      void recover(); // 복귀 즉시 1회 — 숨어 있는 동안 끝난 생성이 바로 카드에 붙는다
    };
    document.addEventListener("visibilitychange", onVisible);
    const offOwnership = subscribeSceneWindows(() => { if (timer) clearTimeout(timer); void recover(); });
    return () => {
      alive = false;
      offOwnership();
      if (timer) clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [authReady, canvasAttemptSig, canvasDocument, filtersRef, setGens]);
  const confirmCanvasGeneration = useCallback((links: readonly CanvasGenerationLink[]): boolean => {
    const sceneIds = new Set(links.map(link => link.scene_id));
    return links.length > 0 && [...sceneIds].every(sceneId => ownsScene(canvasSceneTarget(sceneId))
      && canvasMarksPersisted(sceneId, links.filter(link => link.scene_id === sceneId)));
  }, []);
  const refreshCanvasGeneration = useCallback(async (link: CanvasGenerationLink, restoreMissing = false): Promise<boolean> => {
    const target = canvasTarget(link.scene_id);
    const createdAt = Date.now();
    // 2분 정리는 작업을 해제하지 않는다. 같은 자리만 다시 예약해 기존 작업의 해제 함수를 덮어쓰지 않는다.
    if (restoreMissing && !generationWork.current.has(link.generation_id)) return false;
    const receipt = canvasDocument.commit(target, { type: "reserveGeneration", links: [link], createdAt, refreshOnly: !restoreMissing });
    if (!receipt.queued || !await receipt.confirmed) return false;
    return [false, true].every(persisted => {
      const card = canvasDocument.snapshot(target, persisted)?.cards.find(c => c.id === link.card_id && c.kind === "generation");
      return card && variantIds(card).includes(link.generation_id) && card.pendingGenerationAttempts
        ?.some(a => a.attemptId === link.attempt_id && a.generationId === link.generation_id && a.createdAt === createdAt);
    });
  }, [canvasDocument]);
  return { prepareCanvasGenerationBatch, prepareCanvasGeneration, confirmCanvasGeneration, refreshCanvasGeneration,
    isCanvasGenerationRemoved, settleCanvasGeneration, discardCanvasGeneration };
}
