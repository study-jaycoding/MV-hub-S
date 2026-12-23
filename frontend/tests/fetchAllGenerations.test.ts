import { afterEach, expect, it, vi } from "vitest";
import { api } from "../src/api";
import { fetchAllGenerations } from "../src/lib/fetchAllGenerations";
import type { Generation, GenQuery } from "../src/types";

afterEach(() => { vi.restoreAllMocks(); });
const gen = (id: string, sort_ts: number) => ({ id, sort_ts }) as Generation;

it("받는 사이 재공유로 뒤로 밀려 다시 온 행은 한 번만 넣는다", async () => {
  const first = Array.from({ length: 500 }, (_, index) => gen(`g${index}`, 1000 - index));
  const list = vi.spyOn(api, "listGenerations").mockResolvedValueOnce(first).mockResolvedValueOnce([gen("g0", 400), gen("last", 399)]);
  const got = await fetchAllGenerations({ tab: "team" } as GenQuery, () => true);
  expect(list).toHaveBeenCalledTimes(2);
  expect(got!.gens.map((item) => item.id)).toEqual([...first.map((item) => item.id), "last"]);
  expect(got!.truncated).toBe(false);
});

it("겹친 행이 있어도 네 쪽에서 멈춘다", async () => {
  let page = 0;
  const list = vi.spyOn(api, "listGenerations").mockImplementation(async () => {
    page += 1;
    return Array.from({ length: 500 }, (_, index) => gen(page === 2 && index === 0 ? "p1-0" : `p${page}-${index}`, 5000 - page * 500 - index));
  });
  const got = await fetchAllGenerations({ tab: "team" } as GenQuery, () => true);
  expect(list).toHaveBeenCalledTimes(4);
  expect(got!.truncated).toBe(true);
  expect(got!.gens).toHaveLength(1999);
});
