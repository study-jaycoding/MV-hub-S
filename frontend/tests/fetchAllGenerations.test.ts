import { expect, it, vi } from "vitest";
import { api } from "../src/api";
import { fetchAllGenerations } from "../src/lib/fetchAllGenerations";
import type { Generation, GenQuery } from "../src/types";

it("받는 사이 재공유로 뒤로 밀려 다시 온 행은 한 번만 넣는다", async () => {
  const gen = (id: string, sort_ts: number) => ({ id, sort_ts }) as Generation;
  const first = Array.from({ length: 500 }, (_, index) => gen(`g${index}`, 1000 - index));
  const list = vi.spyOn(api, "listGenerations").mockResolvedValueOnce(first).mockResolvedValueOnce([gen("g0", 400), gen("last", 399)]);
  const got = await fetchAllGenerations({ tab: "team" } as GenQuery, () => true);
  expect(list).toHaveBeenCalledTimes(2);
  expect(got!.gens.map((item) => item.id)).toEqual([...first.map((item) => item.id), "last"]);
  expect(got!.truncated).toBe(false);
});
