import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { RetrievalResult } from "../retriever.js";
import { filterInterference } from "../rif.js";
import { MemoryStore, type MemoryEntry, type MemorySearchResult } from "../store.js";

/**
 * LanceDB 返回的向量列是 Arrow Vector：有 length、能迭代，但 v[0] 是 undefined。
 * vectorSearch / bm25Search 以前只做类型断言、没有真的转换，按下标算余弦的下游（rif.ts）得到 NaN，
 * 干扰过滤因此从不触发，也不报错。必须用真实 LanceDB 往返才测得出来，手写数组的 fake store 测不出。
 */

const DIM = 4;
const tmpDirs: string[] = [];
afterEach(() => {
  while (tmpDirs.length > 0) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

function row(n: number, vector: number[]): MemoryEntry {
  return {
    id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    text: `deploy checklist item ${n}`,
    vector,
    category: "events",
    scope: "project:test",
    importance: 0.6,
    timestamp: 1_700_000_000_000 + n,
    metadata: "{}",
  };
}

// 1 与 2 几乎同向（近重复），3 与它们正交
const ROWS = [row(1, [1, 0, 0, 0]), row(2, [0.99, 0.1, 0, 0]), row(3, [0, 1, 0, 0])];

async function seededStore(): Promise<MemoryStore> {
  const dir = mkdtempSync(join(tmpdir(), "rn-search-vector-"));
  tmpDirs.push(dir);
  const store = new MemoryStore({ dbPath: join(dir, "db"), vectorDim: DIM });
  for (const r of ROWS) await store.importEntry(r);
  return store;
}

function expectPlainVectors(hits: MemorySearchResult[]): void {
  expect(hits).toHaveLength(ROWS.length);
  for (const hit of hits) {
    expect(Array.isArray(hit.entry.vector)).toBe(true);
    const expected = ROWS.find((r) => r.id === hit.entry.id)!.vector;
    expect(hit.entry.vector).toHaveLength(DIM);
    expected.forEach((value, i) => expect(hit.entry.vector[i]).toBeCloseTo(value, 5));
  }
}

/** 依次给 1、2、3 打 0.9 / 0.6 / 0.5：2 是 1 的近重复，分数低于 1 的 80%。 */
function scored(hits: MemorySearchResult[]): RetrievalResult[] {
  const scores = [0.9, 0.6, 0.5];
  return [ROWS[0], ROWS[1], ROWS[2]].map((r, i) => ({
    entry: hits.find((h) => h.entry.id === r.id)!.entry,
    score: scores[i],
    sources: {},
  }));
}

describe("search results carry real number[] vectors", () => {
  it("vectorSearch", async () => {
    const store = await seededStore();
    expectPlainVectors(await store.vectorSearch([1, 0, 0, 0], 10, 0));
  });

  it("bm25Search", async () => {
    const store = await seededStore();
    expect(await store.bm25Search("deploy", 10)).not.toHaveLength(0);
    expectPlainVectors(await store.bm25Search("deploy", 10));
  });
});

describe("filterInterference on rows read back from LanceDB", () => {
  it("moves a weak near-duplicate to the end instead of leaving it in place or dropping it", async () => {
    const store = await seededStore();
    const input = scored(await store.vectorSearch([1, 0, 0, 0], 10, 0));
    const ids = filterInterference(input).map((r) => r.entry.id);
    expect(ids).toEqual([ROWS[0].id, ROWS[2].id, ROWS[1].id]);
  });

  it("keeps every result exactly once when a cluster overflows", async () => {
    const store = await seededStore();
    const [a, b, c] = scored(await store.vectorSearch([1, 0, 0, 0], 10, 0));
    const input = [a, { ...b, score: 0.85 }, c];
    const out = filterInterference(input, 0.85, 0.8, 1);
    expect(out.map((r) => r.entry.id)).toEqual([ROWS[0].id, ROWS[2].id, ROWS[1].id]);
  });
});
