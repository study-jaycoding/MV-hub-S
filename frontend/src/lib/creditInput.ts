// 크레딧 입력칸의 순수 규칙 — 숫자 패드 한 번 누름과 표에 붙여넣은 글 읽기(화면은 components/manage/CreditInput·useCreditGrid).
import { acceptDecimal, acceptThousands } from "./creditPlan";

export const MAX_DIGITS = 9; // 억 단위까지. 넘는 값은 잘라 받지 않는다 — 자르면 다른 수가 된다(조작 규칙 43)

/** 패드 키 하나를 누른 뒤의 값(쉼표 없는 글자). 받을 수 없는 누름이면 그대로 돌려준다. */
export function pressPadKey(raw: string, key: string, decimals: boolean): string {
  if (key === "C") return "";
  if (key === "⌫") return raw.slice(0, -1);
  if (key === ".") return decimals && !raw.includes(".") ? `${raw || "0"}.` : raw;
  const next = (raw + key).replace(/^0+(?=\d)/, "");
  return cleanCredit(next, decimals) === null ? raw : next;
}

/** 정수 칸에 친 소수. 점만 빼면 "1.5" 가 15 로 저장되므로 친 그대로 보이고, 확정할 때 통째로 거절한다(cleanCredit = null). */
export const isStrayDecimal = (text: string, decimals: boolean) => !decimals && text.includes(".");

/** 치는 중의 키 하나 — 정수 칸의 소수점도 빼지 않고 붙인다. */
export function typeCreditKey(raw: string, key: string, decimals: boolean): string {
  return key !== "C" && key !== "⌫" && isStrayDecimal(raw + key, decimals) ? raw + key : pressPadKey(raw, key, decimals);
}

/** 숫자의 글자 — 다시 숫자로 바꾸면 꼭 같은 값이다. String() 은 아주 작은 수를 "1e-7" 로 적고, 표시 함수가 글자를 지워 17 로 보인다. */
export function creditText(value: number | null): string {
  if (value === null) return "";
  const small = /^(\d)(?:\.(\d+))?e-(\d+)$/.exec(String(value));
  return small ? `0.${"0".repeat(Number(small[3]) - 1)}${small[1]}${small[2] ?? ""}` : String(value);
}

/** 칸에 친 글을 받을지(쉼표 없는 글자, null = 받지 않음). 점만 친 것은 치는 중이라 받고, 이미 있던 긴 값은 지우는 것만 받는다. */
export function acceptCredit(text: string, raw: string, decimals: boolean): string | null {
  const next = decimals || text.includes(".") ? acceptDecimal(text) : acceptThousands(text);
  if (next !== null && isStrayDecimal(next, decimals)) return next;
  if (next === null || next === "." || cleanCredit(next, decimals) !== null) return next;
  return next.length < raw.length ? next : null;
}

/** 다 친 값의 모양("100." → "100"). 넣을 수 없는 값(점뿐 · 정수 자릿수 넘침)이면 null — 빈 값("" = 비움)과 다르다.
 *  소수 자릿수는 막지 않는다(Jay 2026-12-23 "친 그대로 저장") — 끝 글자만 거절하면 앞부분이 다른 수로 저장된다. */
export function cleanCredit(text: string, decimals: boolean): string | null {
  if (text === "") return "";
  if (!(decimals ? /^(\d+\.?\d*|\.\d+)$/ : /^\d+$/).test(text)) return null;
  const value = Number(text);
  return value < 10 ** MAX_DIGITS ? creditText(value) : null;
}

/** 여러 칸을 복사할 때 넣을 수 없는 칸의 자리. 붙여넣을 때도 그 자리는 건너뛴다. */
export const SKIPPED = "—";

/** 엑셀·표에서 복사한 한 열을 칸 값으로 읽는다(한 줄 = 한 칸, null = 건너뛸 자리). 하나라도 넣을 수 없으면 전부 받지 않는다. */
export function parseCreditPaste(text: string, decimals: boolean): { values: (string | null)[]; error: string } {
  const none = (error: string) => ({ values: [], error });
  if (!text.trim()) return none("붙여 넣을 값이 없습니다");
  // 끝의 줄바꿈 하나만 뗀다 — 앞의 빈 줄까지 지우면 값이 한 칸씩 밀린다
  const lines = text.replace(/\r?\n$/, "").split(/\r?\n/).map((line) => line.split("\t").map((cell) => cell.trim()));
  if (lines.some((line) => line.slice(1).some(Boolean))) return none("여러 열은 넣을 수 없습니다 · 한 열만 복사해 주세요");
  // 쉼표는 천 단위 자리에 있을 때만 뗀다 — 아무 쉼표나 떼면 "1,5" 가 15 가 된다
  const cells = lines.map(([cell]) => (/^(제한 ?없음|자동|없음)$/.test(cell) ? "" : /^\d{1,3}(,\d{3})+(\.\d*)?$/.test(cell) ? cell.replace(/,/g, "") : cell));
  if (cells.some((cell) => cell !== "" && cell !== SKIPPED && !/^(\d+\.?\d*|\.\d+)$/.test(cell))) return none("숫자가 아닌 값이 있어 넣지 않았습니다");
  if (!decimals && cells.some((cell) => cell.includes("."))) return none("소수는 넣을 수 없는 칸이라 넣지 않았습니다");
  const values = cells.map((cell) => (cell === SKIPPED ? null : cleanCredit(cell, decimals)));
  if (values.some((value, index) => value === null && cells[index] !== SKIPPED)) return none(`${MAX_DIGITS}자리를 넘는 값이 있어 넣지 않았습니다`);
  return { values, error: "" };
}
