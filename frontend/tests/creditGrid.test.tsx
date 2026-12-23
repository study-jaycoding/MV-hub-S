// @vitest-environment jsdom
// 크레딧 입력칸 — 숫자 패드 · 여러 칸 고르기·붙여넣기 · [N명 저장](Jay 2026-12-23).
import { act, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CreditInput } from "../src/components/manage/CreditInput";
import { CreditGridBar, CreditGridCell, useCreditGrid, type CreditChange, type CreditGrid } from "../src/components/manage/useCreditGrid";
import { acceptCredit, cleanCredit, creditText, parseCreditPaste, pressPadKey, typeCreditKey } from "../src/lib/creditInput";
import { useEscapeClose } from "../src/lib/useEscapeClose";

it("패드 누름 — 자릿수를 넘기면 자르지 않고 받지 않는다 · 앞의 0 은 뗀다 · 점은 소수 칸에만", () => {
  expect(["5", "00", "000"].reduce((raw, key) => pressPadKey(raw, key, false), "")).toBe("500000");
  expect(pressPadKey("0", "7", false)).toBe("7");
  expect(pressPadKey("12345678", "000", false)).toBe("12345678");
  expect(pressPadKey("120", "⌫", false)).toBe("12");
  expect(pressPadKey("120", "C", false)).toBe("");
  expect(pressPadKey("120", ".", false)).toBe("120");
  expect(pressPadKey("", ".", true)).toBe("0.");
  expect(pressPadKey("1.5", ".", true)).toBe("1.5");
});

it("붙여넣기 읽기 — 천 단위 쉼표·빈 줄 자리 · 하나라도 숫자가 아니면 전부 거절", () => {
  expect(parseCreditPaste("3,000\r\n4,500\t\r\n제한 없음\r\n—\r\n", false).values).toEqual(["3000", "4500", "", null]);
  expect(parseCreditPaste("\n500", false).values).toEqual(["", "500"]); // 앞의 빈 줄이 사라지면 한 칸씩 밀린다
  for (const bad of ["100\nabc", "-5", "1e3", "1.2.3", ".", "100\n1,5", "100\n,", "1 000"]) expect(parseCreditPaste(bad, true)).toMatchObject({ values: [], error: expect.stringContaining("숫자가 아닌") });
  expect(parseCreditPaste("1.5", false)).toMatchObject({ values: [], error: expect.stringContaining("소수") });
  expect(parseCreditPaste("1.5", true).values).toEqual(["1.5"]);
  expect(parseCreditPaste("1234567890", false).values).toEqual([]);
  expect(parseCreditPaste("  ", false).values).toEqual([]);
  expect(parseCreditPaste("100\tabc\n200", false)).toMatchObject({ values: [], error: expect.stringContaining("한 열만") });
  // 다 친 값 — 넣을 수 없는 값(null)은 비움("")과 다르다
  expect(["100.", "", ".", "0.0000001", "1234567890"].map((text) => cleanCredit(text, true))).toEqual(["100", "", null, "0.0000001", null]);
});

let root: Root, host: HTMLDivElement, grid: CreditGrid<number>;
const onSave = vi.fn<(changes: CreditChange<number>[]) => void>();
const onDirty = vi.fn();
const PEOPLE = ["a", "b", "c", "d"];
let values: Record<string, number | null>, locked: string[], base = 1, decimals = false, settling = false, saving: string[] = [];
let people = PEOPLE;
function Grid() {
  const order = useRef<(string | null)[]>([]);
  order.current = people.map((key) => (locked.includes(key) ? null : key));
  grid = useCreditGrid<number>({ field: "할당", unit: "명", order, onDirty, decimals, settling,
    cells: people.filter((key) => !locked.includes(key)).map((key) => ({ key, name: key, value: values[key], empty: "제한 없음", base, locked: saving.includes(key) })) });
  return <>{people.map((key) => locked.includes(key) ? <i key={key}>—</i> : <CreditGridCell key={key} grid={grid} cellKey={key} placeholder="제한 없음" disabled={saving.includes(key)} />)}
    <CreditGridBar grid={grid} busy={false} offline={false} onSave={onSave} /></>;
}
const render = async (node = <Grid />) => { await act(async () => root.render(node)); };
const input = (name: string) => host.querySelector<HTMLInputElement>(`[aria-label="${name} 할당"]`)!;
const fire = async (target: Element, event: Event) => { await act(async () => { target.dispatchEvent(event); }); };
const mouse = (type: string, init: MouseEventInit = {}) => new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, ...init });
const drag = async (from: string, to: string) => {
  await fire(input(from), mouse("mousedown"));
  await fire(input(from), mouse("mouseout", { relatedTarget: input(to) })); // React 의 onMouseEnter 는 이 사건에서 나온다
  await fire(input(to), mouse("mouseup"));
};
const pad = () => document.querySelector<HTMLElement>(".credit-pad");
const press = async (...keys: string[]) => {
  for (const key of keys) await act(async () => { [...pad()!.querySelectorAll("button")].find((button) => button.textContent === key)!.click(); });
};
const clipboard = async (type: "copy" | "paste", name: string, text = "") => {
  const data = { text, setData(_: string, value: string) { this.text = value; }, getData() { return this.text; } };
  await fire(input(name), Object.assign(new Event(type, { bubbles: true, cancelable: true }), { clipboardData: data }));
  return data.text;
};
const bar = () => host.querySelector(".credit-grid-bar")?.textContent ?? "";
const shown = () => PEOPLE.filter((key) => !locked.includes(key)).map((key) => input(key).value);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  values = { a: 3000, b: null, c: 500, d: 700 }; locked = []; base = 1; decimals = false; settling = false; saving = []; people = PEOPLE;
  onSave.mockReset(); onDirty.mockReset();
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

it("칸을 누르면 패드가 뜨고, 바뀐 칸은 전 값을 보이며 [1명 저장]을 눌러야 저장된다", async () => {
  await render();
  await fire(input("a"), mouse("mousedown"));
  expect(pad()!.textContent).not.toContain("."); // 정수 칸에는 점 단추가 없다
  await press("C", "4", "000");
  expect(pad()!.querySelector(".credit-pad-value")!.textContent).toBe("4,000");
  await press("확인");
  expect(pad()).toBeNull();
  expect(input("a").value).toBe("4,000");
  expect(host.querySelector(".credit-cell-before")!.textContent).toBe("전 3,000");
  expect(onSave).not.toHaveBeenCalled();
  await act(async () => { host.querySelector<HTMLButtonElement>(".credit-grid-bar .go")!.click(); });
  expect(onSave.mock.calls[0][0]).toEqual([{ key: "a", name: "a", value: 4000, before: 3000, base: 1 }]);
});

it("끌어 고른 칸에 패드로 같은 값을 넣고, 못 넣는 칸은 건너뛴다", async () => {
  locked = ["b"];
  await render();
  await drag("a", "d");
  expect(pad()!.textContent).toContain("3칸에 같은 값");
  await press("확인"); // 아무것도 안 치고 확인하면 그대로
  expect(shown()).toEqual(["3,000", "500", "700"]);
  await drag("a", "d");
  await press("9", "00", "확인");
  expect(shown()).toEqual(["900", "900", "900"]);
  expect(bar()).toContain("3명 바뀜");
});

it("값 하나는 고른 칸 모두에, 여러 줄은 아래로 — 못 넣는 줄은 그 값을 건너뛰고 남는 값은 알린다", async () => {
  await render();
  await drag("a", "c");
  await clipboard("paste", "a", "1,200");
  expect(shown()).toEqual(["1,200", "1,200", "1,200", "700"]);
  locked = ["c"];
  await render();
  await fire(input("b"), mouse("mousedown"));
  await clipboard("paste", "b", "10\n20\n30\n40");
  expect(shown()).toEqual(["1,200", "10", "30"]); // c 자리의 20 은 버린다
  expect(bar()).toContain("마지막 1개");
});

it("숫자가 아닌 값이 섞이면 아무 칸에도 넣지 않는다", async () => {
  await render();
  await fire(input("a"), mouse("mousedown"));
  await clipboard("paste", "a", "10\n이십\n30");
  expect(shown()).toEqual(["3,000", "", "500", "700"]);
  expect(bar()).toContain("숫자가 아닌 값");
});

it("Shift+클릭으로 고른 칸을 복사하면 빈 칸도 뜻이 남아 다시 붙일 수 있다", async () => {
  await render();
  await fire(input("a"), mouse("mousedown"));
  await fire(input("a"), mouse("mouseup"));
  await fire(input("c"), mouse("mousedown", { shiftKey: true }));
  const text = await clipboard("copy", "a");
  expect(text).toBe("3000\r\n제한 없음\r\n500");
  await clipboard("paste", "a", text);
  expect(host.querySelector(".credit-cell.new")).toBeNull(); // 같은 값 = 바뀐 것이 없다
});

it("Esc 는 그 칸의 입력만 취소하고, 되돌리기는 전부 버린다", async () => {
  await render();
  await fire(input("a"), mouse("mousedown"));
  await press("1");
  await fire(input("a"), new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  expect(input("a").value).toBe("3,000");
  expect(pad()).toBeNull();
  await drag("a", "d");
  await press("8", "확인");
  await act(async () => { host.querySelector<HTMLButtonElement>(".credit-grid-bar button")!.click(); });
  expect(shown()).toEqual(["3,000", "", "500", "700"]);
  expect(onDirty).toHaveBeenLastCalledWith("d", false);
});

it("일부 실패 — 저장된 칸만 지우고 실패한 칸은 입력과 이유를 남긴다. 다시 읽어도 처음 원문을 지킨다", async () => {
  await render();
  await drag("a", "b");
  await press("5", "0", "확인");
  let changes: CreditChange<number>[] = [];
  await act(async () => { changes = grid.takeChanges(); });
  await act(async () => { grid.saved(changes.slice(0, 1)); grid.fail(changes.slice(1), "연결 끊김"); });
  values = { ...values, a: 50, b: 77 }; base = 2;
  await render();
  expect(shown().slice(0, 2)).toEqual(["50", "50"]);
  const failed = host.querySelectorAll(".credit-cell.failed");
  expect(failed).toHaveLength(1);
  expect(failed[0].querySelector("input")!.title).toBe("연결 끊김");
  expect(failed[0].querySelector("input")!.getAttribute("aria-invalid")).toBe("true");
  expect(bar()).toContain("1명 저장하지 못했습니다");
  await act(async () => { changes = grid.takeChanges(); });
  expect(changes).toEqual([{ key: "b", name: "b", value: 50, before: null, base: 1 }]);
});

const taken = async () => { let changes: CreditChange<number>[] = []; await act(async () => { changes = grid.takeChanges(); }); return changes; };
const typeInto = async (name: string, value: string) => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input(name), value);
  await fire(input(name), new Event("input", { bubbles: true }));
};

it("여러 칸에 치는 사이 다시 읽어도 고른 칸과 그때의 원문 그대로다 — 끼어든 줄에는 넣지 않고, 빠진 칸은 이름으로 알린다", async () => {
  people = ["a", "c", "d"];
  await render();
  await drag("a", "d");
  await press("9");
  people = ["a", "b", "c"]; values = { ...values, a: 1 }; base = 2; // b 가 끼어들고 d 가 빠졌다
  await render();
  expect(pad()).not.toBeNull();
  await press("0", "확인");
  expect(bar()).toContain("넣을 수 없게 된 칸의 입력을 뺐습니다: d");
  expect(await taken()).toEqual([{ key: "a", name: "a", value: 90, before: 3000, base: 1 }, { key: "c", name: "c", value: 90, before: 500, base: 1 }]);
});

it("Esc 는 들어오기 전 상태로 — 다시 읽은 값을 옛 값으로 고치지 않고, 실패 표시도 남긴다", async () => {
  await render();
  await fire(input("a"), mouse("mousedown"));
  values = { ...values, a: 200 }; base = 2;
  await render();
  await fire(input("a"), new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  expect(input("a").value).toBe("200");
  expect(await taken()).toEqual([]);
  await fire(input("c"), mouse("mousedown"));
  await press("0", "확인"); // 5000
  const changes = await taken();
  await act(async () => grid.fail(changes, "연결 끊김"));
  await fire(input("c"), mouse("mousedown"));
  await press("0");
  await fire(input("c"), new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  expect(input("c").value).toBe("5,000");
  expect(host.querySelectorAll(".credit-cell.failed")).toHaveLength(1);
});

it("받지 않는 입력은 비움이 되지 않는다 — 정수 여러 칸의 점, 소수 칸의 점뿐·긴 수", async () => {
  await render();
  await drag("a", "c");
  await fire(input("a"), new KeyboardEvent("keydown", { key: ".", bubbles: true, cancelable: true }));
  await press("확인");
  expect(await taken()).toEqual([]);
  decimals = true;
  await render();
  for (const text of ["."]) {
    await fire(input("a"), mouse("mousedown"));
    await typeInto("a", text);
    await fire(input("c"), mouse("mousedown", { shiftKey: true }));
    await press("확인");
    expect(shown()).toEqual(["3,000", "", "500", "700"]);
    expect(await taken()).toEqual([]);
  }
  await fire(input("a"), mouse("mousedown"));
  await typeInto("a", "1234567890");
  expect(await taken()).toEqual([]);
});

it("저장 중인 칸에는 끌기·붙여넣기로도 넣지 않는다 — 자리는 그대로 차지한다", async () => {
  saving = ["b"];
  await render();
  await fire(input("a"), mouse("mousedown"));
  await clipboard("paste", "a", "10\n20\n30");
  expect(shown()).toEqual(["10", "", "30", "700"]);
});

it("못 넣는 줄이 낀 범위도 복사한 그대로 붙고, 치는 중이면 보이는 값을 복사한다", async () => {
  locked = ["b"];
  await render();
  await drag("a", "c");
  const text = await clipboard("copy", "a");
  expect(text).toBe("3000\r\n—\r\n500");
  await press("2", "5");
  expect(await clipboard("copy", "a")).toBe("25\r\n—\r\n25");
  await press("확인");
  await fire(input("a"), mouse("mousedown"));
  await clipboard("paste", "a", text);
  expect(shown()).toEqual(["3,000", "500", "700"]);
});

it("다른 저장을 기다리는 동안 사라진 칸의 입력은 버리지 않는다 — 되돌아오면 그대로, 끝내 없으면 알리고 뺀다", async () => {
  await render();
  await fire(input("a"), mouse("mousedown"));
  await press("1", "확인");
  settling = true; locked = ["a"];
  await render();
  expect(await taken()).toEqual([]); // 그동안 보내지도 않는다
  settling = false; locked = [];
  await render();
  expect(input("a").value).toBe("30,001");
  locked = ["a"];
  await render();
  expect(bar()).toContain("뺐습니다: a");
});

it("다른 칸을 저장해 원문이 바뀔 때 — 이 칸이 그대로면 새 원문으로, 남이 바꿨으면 처음 원문을 지킨다", async () => {
  await render();
  await fire(input("a"), mouse("mousedown"));
  await press("1", "확인");
  await act(async () => grid.rebase("a", 2, 3000));
  expect((await taken())[0]).toMatchObject({ before: 3000, base: 2 });
  await act(async () => grid.rebase("a", 3, 999));
  expect((await taken())[0]).toMatchObject({ before: 3000, base: 2 });
});

it("치던 점을 두고 건너뛰는 줄을 붙여도 할당 삭제가 되지 않는다 · 거절한 입력은 앞서 넣어 둔 값과 실패 표시를 지우지 않는다", async () => {
  decimals = true;
  await render();
  await fire(input("a"), mouse("mousedown"));
  await typeInto("a", ".");
  await clipboard("paste", "a", "—\n50");
  expect(await taken()).toEqual([{ key: "b", name: "b", value: 50, before: null, base: 1 }]);
  await fire(input("a"), mouse("mousedown"));
  await typeInto("a", "250");
  await press("확인");
  const changes = await taken();
  await act(async () => grid.fail(changes, "연결 끊김"));
  await fire(input("a"), mouse("mousedown"));
  expect(bar()).toContain("연결 끊김"); // 마우스를 올리지 않아도 까닭이 읽힌다
  await typeInto("a", ".");
  await press("확인");
  expect(input("a").value).toBe("250");
  expect(host.querySelectorAll(".credit-cell.failed")).toHaveLength(2);
});

it("여러 칸에 치는 중(확인 전)도 저장하지 않은 입력이다 — 고르기만 한 것은 아니다", async () => {
  await render();
  await drag("a", "c");
  expect(grid.unsaved).toBe(false);
  await press("C"); // 비우기도 입력이다
  expect([grid.count, grid.unsaved]).toEqual([0, true]);
});

it("아주 작은 수·긴 소수를 그대로 보이고, 새로 치는 것은 표와 한 칸짜리 창이 같은 규칙으로 받는다", () => {
  for (const value of [1e-21, 1.2345678901234567e-7, 5e-324, 0.1, 123456789.125]) {
    expect(creditText(value)).not.toContain("e");
    expect(Number(creditText(value))).toBe(value);
  }
  expect([1e-7, 33.333333333333336, 1200, 0, null].map(creditText)).toEqual(["0.0000001", "33.333333333333336", "1200", "0", ""]);
  expect(["1234567890", "1.2.3", "-5", "12a", ",", " ", "1,500"].map((text) => acceptCredit(text))).toEqual(["1234567890", "1.2.3", null, null, null, null, "1500"]); // 넘친 수는 보이되 확정할 때 거절
  expect(["1,234.5", ".", ""].map((text) => acceptCredit(text))).toEqual(["1234.5", ".", ""]);
  expect(acceptCredit("12345678901")).toBe("12345678901"); // 이미 있던 긴 값도 지울 수 있다
  expect(pressPadKey("0.000000", "1", true)).toBe("0.0000001");
});

it("아주 작은 소수도 친 그대로 저장한다 — 한 글자씩 쳐도, 여러 칸에 패드로 넣어도 0 이 되지 않는다", async () => {
  decimals = true;
  await render();
  await fire(input("a"), mouse("mousedown"));
  for (let end = 1; end <= 9; end++) await typeInto("a", "0.0000001".slice(0, end));
  await press("확인");
  expect(input("a").value).toBe("0.0000001");
  await drag("c", "d");
  await press("0", ".", "000", "000", "1", "확인");
  expect((await taken()).map(({ key, value }) => [key, value])).toEqual([["a", 1e-7], ["c", 1e-7], ["d", 1e-7]]);
});

it("여러 칸에 친 소수는 정수로 바꾸지 않고 통째로 거절한다", async () => {
  await render();
  await drag("a", "c");
  for (const key of ["1", ".", "5"]) await fire(input("a"), new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  expect(input("a").value).toBe("1.5");
  await press("확인");
  expect(shown()).toEqual(["3,000", "", "500", "700"]);
  expect(bar()).toContain("받지 않았습니다");
});

it("자릿수를 넘거나 점이 둘인 값도 앞부분만 저장하지 않는다", async () => {
  await render();
  await drag("a", "b");
  for (const key of "1234567890") await fire(input("a"), new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  expect(input("a").value).toBe("1,234,567,890");
  await press("확인");
  expect(shown()).toEqual(["3,000", "", "500", "700"]);
  await fire(input("c"), mouse("mousedown"));
  await typeInto("c", "1234567890");
  await press("확인");
  expect(input("c").value).toBe("500");
  expect(await taken()).toEqual([]);
  expect(typeCreditKey("1.5", ".", true)).toBe("1.5.");
  expect(["0", "00"].map((key) => typeCreditKey("0", key, false))).toEqual(["0", "0"]);
});

it("정수 한 칸에 친 소수도 다른 수가 되지 않는다", async () => {
  await render();
  await fire(input("a"), mouse("mousedown"));
  for (const text of ["1", "1.", "1.5"]) await typeInto("a", text);
  expect(input("a").value).toBe("1.5");
  expect(bar()).toContain("받지 않았습니다");
  await press("확인");
  expect(input("a").value).toBe("3,000");
  expect(await taken()).toEqual([]);
  expect(input("a").maxLength).toBe(-1); // 글자 수로 막으면 "123456789.5" 의 점이 안 들어가 앞부분만 남는다. 자릿수는 값으로 거절한다
});

it("한 칸짜리 정수 창에 친 소수는 저장되지 않고 처음 값으로 돌아간다", async () => {
  const save = vi.fn();
  let kept = "";
  function Dialog() { const [value, setValue] = useState("700"); kept = value; return <CreditInput aria-label="a 할당" value={value} onValue={setValue} padTitle="예산" onEnter={() => save(value)} />; }
  await render(<Dialog />);
  await act(async () => input("a").focus());
  for (const text of ["1", "1.", "1.5"]) await typeInto("a", text);
  expect([input("a").value, kept]).toEqual(["1.5", "700"]);
  expect(pad()!.textContent).toContain("넣을 수 없는 값입니다");
  await fire(input("a"), new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  expect(save).not.toHaveBeenCalled();
  expect(input("a").value).toBe("700");
  await typeInto("a", "15");
  expect(kept).toBe("15");
});

it("여러 칸에 치던 값은 붙여넣기의 건너뛴 자리에 남는다", async () => {
  await render();
  await drag("a", "b");
  await press("5", "0");
  await clipboard("paste", "a", "—\n70");
  expect(shown()).toEqual(["50", "70", "500", "700"]);
});

it("받지 않은 누름은 고친 것이 아니다 — 실패 표시가 남고 까닭을 말한다", async () => {
  await render();
  await fire(input("a"), mouse("mousedown"));
  await typeInto("a", "123456789");
  await press("확인");
  const changes = await taken();
  await act(async () => grid.fail(changes, "연결 끊김"));
  await fire(input("a"), mouse("mousedown"));
  await press("0");
  expect(bar()).toContain("받지 않았습니다");
  await press("확인");
  expect(input("a").value).toBe("123,456,789");
  expect(host.querySelectorAll(".credit-cell.failed")).toHaveLength(1);
});

it("한 칸짜리 창에 한 값이 아닌 것은 붙지 않는다", async () => {
  await render(<CreditInput aria-label="금액" value="" onValue={vi.fn()} padTitle="정기" decimals />);
  const blocked = async (text: string) => {
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.assign(event, { clipboardData: { getData: () => text } });
    await fire(host.querySelector('[aria-label="금액"]')!, event);
    return event.defaultPrevented;
  };
  expect([await blocked("1,5"), await blocked("100\n200"), await blocked("1,500.5\r\n")]).toEqual([true, true, false]);
});

it("한 칸짜리 창 — 소수 칸에만 점 단추, Esc 는 창이 아니라 입력만 취소한다", async () => {
  const onValue = vi.fn(), closed = vi.fn();
  function Dialog() { useEscapeClose(closed, true); return <CreditInput aria-label="금액" value="1200" onValue={onValue} padTitle="정기" decimals />; }
  await render(<Dialog />);
  const field = host.querySelector<HTMLInputElement>('[aria-label="금액"]')!;
  await act(async () => field.focus());
  await press(".");
  expect(onValue).toHaveBeenLastCalledWith("1200.");
  await fire(field, new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  expect(onValue).toHaveBeenLastCalledWith("1200");
  expect(pad()).toBeNull();
  expect(closed).not.toHaveBeenCalled();
  await fire(field, new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  expect(closed).toHaveBeenCalledOnce();
});
