// KT 입력 요청 — 카드에 보이는 그림을 화면이 읽어 값과 함께 허브에 넘긴다. 허브는 이 PC 의 KT 창에 채우기만 하고 생성은 누르지 않는다.
import { getAccountNamespace } from "./accountScope";
import { fetchBlob } from "./download";
import { authFormHeaders, HttpError, throwHttpError, withRequestTimeout } from "./http";
import { EXPECT_ACCOUNT_HEADER, hubHasFeature, KT_FILL_FEATURE, KT_IMAGE_FEATURE } from "./hubFeatures";
import type { KtCatalog, KtInputs } from "./sceneKt";
import { refMediaSrc } from "./sceneMedia";

const FILL_URL = "/api/app-windows/kt-fill";
const LOST = "답을 받지 못함 · KT 화면 확인 필요";
const UNREAD = "이미지를 읽지 못함";

// ── KT 의 샷·모델 목록(메모리만) — 계정이 바뀌면 앞 계정이 읽은 것은 쓰지 않는다 ──
const CATALOG_URL = "/api/app-windows/kt-catalog";
const CATALOG_FRESH_MS = 30_000; // KT 에서 방금 만든 샷이 카드를 다시 고르면 보이게
let catalog: { account: string; at: number; value: KtCatalog | null } | undefined;
let loading: string | undefined;
const listeners = new Set<() => void>();
export const subscribeKtCatalog = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
export const ktCatalogNow = (): KtCatalog | null | undefined => catalog?.account === getAccountNamespace() ? catalog.value : undefined;

/** 카드 설정을 열 때 부른다. 목록을 모르는 옛 허브면 아무것도 하지 않는다. */
export async function loadKtCatalog(): Promise<void> {
  const account = getAccountNamespace();
  if (!hubHasFeature(KT_IMAGE_FEATURE) || loading === account || (catalog?.value && catalog.account === account && Date.now() - catalog.at < CATALOG_FRESH_MS)) return;
  loading = account;
  const value = await withRequestTimeout(async signal => {
    const res = await fetch(CATALOG_URL, { signal, headers: { ...authFormHeaders(), [EXPECT_ACCOUNT_HEADER]: account } });
    if (!res.ok) await throwHttpError(res, CATALOG_URL);
    return await res.json() as KtCatalog;
  }, 20_000, LOST).catch(() => null);
  if (loading === account) loading = undefined;
  if (account !== getAccountNamespace()) return;
  catalog = { account, at: Date.now(), value };
  listeners.forEach(listener => listener());
}

/** 실패하면 사람에게 보일 한 줄을 담은 Error 를 던진다 */
export async function fillKt(inputs: KtInputs): Promise<void> {
  const { kind, target, model, ratio, duration, resolution, format, background, prompt, image, imageRole } = inputs;
  if (!hubHasFeature(kind === "image" ? KT_IMAGE_FEATURE : KT_FILL_FEATURE)) throw new Error("MV Hub를 새로 고치거나 업데이트해야 함");
  const account = getAccountNamespace();
  const form = new FormData();
  const common = { url: target?.id, model: model.id, ratio, resolution, prompt };
  form.append("spec", JSON.stringify(kind === "image" ? { kind, ...common, format, background } : { ...common, duration, image_role: imageRole }));
  if (image) {
    const src = refMediaSrc(image);
    const blob = src ? await withRequestTimeout(signal => fetchBlob(src, "image", undefined, { signal }), 30_000, UNREAD).catch(() => null) : null;
    if (!blob) throw new Error(UNREAD);
    form.append("image", blob, "image");
  }
  if (account !== getAccountNamespace()) throw new Error("계정이 바뀌어 멈춤");
  try {
    // 허브의 전체 시한(75초)보다 길게 기다린다
    await withRequestTimeout(async signal => {
      const res = await fetch(FILL_URL, { method: "POST", body: form, signal, headers: { ...authFormHeaders(), [EXPECT_ACCOUNT_HEADER]: account } });
      if (!res.ok) await throwHttpError(res, FILL_URL);
    }, 90_000, LOST);
  } catch (error) {
    throw new Error(error instanceof HttpError ? error.detail : LOST);
  }
}
