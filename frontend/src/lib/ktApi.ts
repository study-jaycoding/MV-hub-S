// KT 입력 요청 — 카드에 보이는 그림을 화면이 읽어 값과 함께 허브에 넘긴다. 허브는 이 PC 의 KT 창에 채우기만 하고 생성은 누르지 않는다.
import { getAccountNamespace } from "./accountScope";
import { fetchBlob } from "./download";
import { authFormHeaders, HttpError, throwHttpError, withRequestTimeout } from "./http";
import { EXPECT_ACCOUNT_HEADER, hubHasFeature, KT_FILL_FEATURE } from "./hubFeatures";
import type { KtInputs } from "./sceneKt";
import { refMediaSrc } from "./sceneMedia";

const FILL_URL = "/api/app-windows/kt-fill";
const LOST = "답을 받지 못함 · KT 화면 확인 필요";
const UNREAD = "이미지를 읽지 못함";

/** 실패하면 사람에게 보일 한 줄을 담은 Error 를 던진다 */
export async function fillKt(inputs: KtInputs): Promise<void> {
  if (!hubHasFeature(KT_FILL_FEATURE)) throw new Error("MV Hub를 새로 고치거나 업데이트해야 함");
  const account = getAccountNamespace();
  const { target, model, ratio, duration, resolution, prompt, image, imageRole } = inputs;
  const form = new FormData();
  form.append("spec", JSON.stringify({ url: target?.id, model: model.id, ratio, duration, resolution, prompt, image_role: imageRole }));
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
