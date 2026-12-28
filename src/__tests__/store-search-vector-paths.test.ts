import * as lancedb from "@lancedb/lancedb";
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createRetriever, type RetrievalResult } from "../retriever.js";
import { filterInterference } from "../rif.js";
import { MemoryStore, type MemoryEntry } from "../store.js";

/**
 * 搜索结果带真 number[]（799abcf，2026-12-17）的边界与失败路径。原有用例（store-search-vector-array.test.ts）
 * 测了不带过滤的 vectorSearch / bm25Search，和干扰过滤的两种降级各一例。这里补：
 *  - 真实 LanceDB 往返：带各种过滤条件的两条搜索路径、按 id 读、分页读、批量取向量、hybrid 的余弦重排；
 *  - 干扰过滤（纯函数）：两条以内、分数比与相似度正好压线、两种降级同场、五折只打在簇满的那种上、
 *    不改入参，以及拿到没法算余弦的向量时是报错、跳过还是悄悄不生效。
 */

const DIM = 4;
const tmpDirs: string[] = [];
afterEach(() => {
  while (tmpDirs.length > 0) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

function row(n: number, vector: number[], extra: Partial<MemoryEntry> = {}): MemoryEntry {
  return {
    id: `1000000${n}-0000-4000-8000-000000000000`,
    text: `deploy checklist item ${n}`,
    vector,
    category: "events",
    scope: "project:test",
    importance: 0.6,
    timestamp: 1_700_000_000_000 + n,
    metadata: "{}",
    ...extra,
  };
}

// 1 与 2 几乎同向（近重复），3 与它们正交；4 在别的 scope，5 是别的类别
const ROWS = [
  row(1, [1, 0, 0, 0]),
  row(2, [0.99, 0.1, 0, 0]),
  row(3, [0, 1, 0, 0]),
  row(4, [0.5, 0.5, 0.5, 0.5], { scope: "project:other" }),
  row(5, [0, 0, 1, 0], { category: "patterns" }),
];
const byId = (id: string) => ROWS.find((r) => r.id === id)!;

async function seededStore(): Promise<MemoryStore> {
  const dir = mkdtempSync(join(tmpdir(), "rn-search-vector-paths-"));
  tmpDirs.push(dir);
  const store = new MemoryStore({ dbPath: join(dir, "db"), vectorDim: DIM });
  for (const r of ROWS) await store.importEntry(r);
  return store;
}

/** 真数组、长度对、按下标取得到数字、数值与写进去的一致（float32 精度内） */
function expectPlainVector(vector: unknown, expected: number[]): void {
  expect(Array.isArray(vector)).toBe(true);
  const v = vector as number[];
  expect(v).toHaveLength(expected.length);
  expected.forEach((value, i) => {
    expect(typeof v[i]).toBe("number");
    expect(v[i]).toBeCloseTo(value, 5);
  });
}

function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

describe("各条读取路径读回的向量都是真 number[]（真实 LanceDB 往返）", () => {
  it("vectorSearch 带 scope 过滤 / 排除 scope / 类别 / accept 过滤", async () => {
    const store = await seededStore();
    const q = [1, 0, 0, 0];
    const variants = [
      await store.vectorSearch(q, 10, 0, ["project:test"]),
      await store.vectorSearch(q, 10, 0, ["project:other"], "exact"),
      await store.vectorSearch(q, 10, 0, undefined, "family", ["project:other"]),
      await store.vectorSearch(q, 10, 0, undefined, "family", undefined, { category: "patterns" }),
      await store.vectorSearch(q, 10, 0, undefined, "family", undefined, { accept: (e) => e.id !== ROWS[0].id }),
    ];
    expect(variants.map((hits) => hits.length)).toEqual([4, 1, 4, 1, 4]);
    for (const hits of variants) {
      for (const hit of hits) expectPlainVector(hit.entry.vector, byId(hit.entry.id).vector);
    }
  });

  it("bm25Search 带 scope 过滤 / 排除 scope / 类别过滤", async () => {
    const store = await seededStore();
    const variants = [
      await store.bm25Search("deploy", 10, ["project:test"]),
      await store.bm25Search("deploy", 10, undefined, ["project:test"]),
      await store.bm25Search("deploy", 10, undefined, undefined, { category: "patterns" }),
    ];
    expect(variants.map((hits) => hits.length)).toEqual([4, 1, 1]);
    for (const hits of variants) {
      for (const hit of hits) expectPlainVector(hit.entry.vector, byId(hit.entry.id).vector);
    }
  });

  it("同一行从两条搜索路径读回来的向量逐位相等，JSON 往返后就是普通数字数组", async () => {
    const store = await seededStore();
    const fromVector = await store.vectorSearch([1, 0, 0, 0], 10, 0);
    const fromBm25 = await store.bm25Search("deploy", 10);
    expect(fromBm25).toHaveLength(ROWS.length);
    for (const hit of fromBm25) {
      const same = fromVector.find((h) => h.entry.id === hit.entry.id)!;
      expect(hit.entry.vector).toEqual(same.entry.vector);
      const roundTrip: unknown = JSON.parse(JSON.stringify(hit.entry.vector));
      expect(roundTrip).toEqual(hit.entry.vector);
    }
  });

  it("按 id 读（get / getById，完整 id 与 8 位前缀）、listPage 带向量、getVectors", async () => {
    const store = await seededStore();
    const target = ROWS[1];

    expectPlainVector((await store.get(target.id))!.vector, target.vector);
    expectPlainVector((await store.get(target.id.slice(0, 8)))!.vector, target.vector);
    expectPlainVector((await store.getById(target.id))!.vector, target.vector);
    expectPlainVector((await store.getById(target.id.slice(0, 8)))!.vector, target.vector);

    const page = await store.listPage({ includeVector: true });
    expect(page).toHaveLength(ROWS.length);
    for (const entry of page) expectPlainVector(entry.vector, byId(entry.id).vector);

    const vectors = await store.getVectors(ROWS.map((r) => r.id));
    expect(vectors.size).toBe(ROWS.length);
    for (const [id, vector] of vectors) expectPlainVector(vector, byId(id).vector);
  });

  it("不带向量的读取（list、listPage 默认）给的是空数组，不是 undefined", async () => {
    const store = await seededStore();
    for (const entry of [...(await store.list(undefined, undefined, 10)), ...(await store.listPage({}))]) {
      expect(entry.vector).toEqual([]);
    }
  });

  it("向量列为空的历史行：get / getById / listPage(includeVector) / getVectors 给空数组，不抛 TypeError", async () => {
    const store = await seededStore();
    const nullId = "10000009-0000-4000-8000-000000000000";
    // 绕过 store 直接往表里插一行空向量（2026-07-23 生产库里见过这种行）
    const table = await (await lancedb.connect(store.dbPath)).openTable("memories");
    const [sample] = await table.query().limit(1).toArray();
    await table.add([{ ...sample, id: nullId, text: "legacy row without a vector", vector: null }]);

    expect((await store.get(nullId))!.vector).toEqual([]);
    expect((await store.getById(nullId))!.vector).toEqual([]);
    const page = await store.listPage({ includeVector: true });
    expect(page.find((e) => e.id === nullId)!.vector).toEqual([]);
    // 没有向量的行不进 getVectors 的结果，其余照常
    const vectors = await store.getVectors([nullId, ROWS[0].id]);
    expect([...vectors.keys()]).toEqual([ROWS[0].id]);
  });

  it("bm25Search 读回的行直接进干扰过滤：弱的近重复被挪到最后", async () => {
    const store = await seededStore();
    const hits = await store.bm25Search("deploy", 10, ["project:test"], undefined, { category: "events" });
    const scores: Record<string, number> = { [ROWS[0].id]: 0.9, [ROWS[1].id]: 0.6, [ROWS[2].id]: 0.5 };
    const input: RetrievalResult[] = [ROWS[0], ROWS[1], ROWS[2]].map((r) => ({
      entry: hits.find((h) => h.entry.id === r.id)!.entry,
      score: scores[r.id],
      sources: {},
    }));
    expect(filterInterference(input).map((r) => r.entry.id)).toEqual([ROWS[0].id, ROWS[2].id, ROWS[1].id]);
  });

  it("hybrid 检索的余弦重排：每条结果的 reranked 分是有限数，等于 query 向量与那一行向量的余弦", async () => {
    const store = await seededStore();
    const QVEC = [0.8, 0.6, 0, 0];
    const embedder = {
      async embedQuery() {
        return QVEC;
      },
      async embedPassage() {
        return QVEC;
      },
    } as never;
    const retriever = createRetriever(store, embedder, {
      mode: "hybrid",
      rerank: "lightweight",
      minScore: 0,
      hardMinScore: 0,
      filterNoise: false,
    });
    const out = await retriever.retrieve({ query: "deploy checklist", limit: 10, scopeFilter: ["project:test"] });

    expect(out.length).toBeGreaterThan(0);
    for (const result of out) {
      const reranked = result.sources.reranked?.score;
      expect(typeof reranked).toBe("number");
      expect(Number.isFinite(reranked)).toBe(true);
      expect(reranked!).toBeCloseTo(cosine(QVEC, byId(result.entry.id).vector), 4);
      expectPlainVector(result.entry.vector, byId(result.entry.id).vector);
    }
  }, 30_000);
});

describe("filterInterference：边界", () => {
  const res = (id: string, vector: unknown, score: number): RetrievalResult => ({
    entry: {
      id,
      text: id,
      vector: vector as number[],
      category: "events",
      scope: "project:test",
      importance: 0.6,
      timestamp: 1_700_000_000_000,
      metadata: "{}",
    },
    score,
    sources: {},
  });
  const ids = (rs: RetrievalResult[]) => rs.map((r) => r.entry.id);

  it("两条以内不处理，原数组原样返回", () => {
    const one = [res("a", [1, 0], 0.9)];
    const two = [res("a", [1, 0], 0.9), res("b", [0.99, 0.1], 0.1)];
    expect(filterInterference([])).toEqual([]);
    expect(filterInterference(one)).toBe(one);
    expect(filterInterference(two)).toBe(two);
  });

  it("分数正好等于强者的 80% 不降，再低一点才降到最后", () => {
    const at = [res("a", [1, 0], 1.0), res("b", [0.99, 0.1], 0.8), res("c", [0, 1], 0.5)];
    expect(ids(filterInterference(at))).toEqual(["a", "b", "c"]);
    const below = [res("a", [1, 0], 1.0), res("b", [0.99, 0.1], 0.79), res("c", [0, 1], 0.5)];
    expect(ids(filterInterference(below))).toEqual(["a", "c", "b"]);
  });

  it("相似度正好等于阈值不算近重复，高于阈值才算", () => {
    // [1,0] 与 [3,4] 的余弦正好是 0.6
    const input = [res("a", [1, 0], 1.0), res("b", [3, 4], 0.1), res("c", [0, 1], 0.05)];
    expect(ids(filterInterference(input, 0.6))).toEqual(["a", "b", "c"]);
    expect(ids(filterInterference(input, 0.59))).toEqual(["a", "c", "b"]);
  });

  it("两种降级同场出现：每条恰好出现一次，留下的保持原顺序，被降的按先后排在最后；只有簇满的那种打五折", () => {
    const x1 = res("x1", [1, 0, 0], 1.0);
    const x2 = res("x2", [1, 0.01, 0], 0.95);
    const x3 = res("x3", [1, 0.02, 0], 0.9); // x 簇第 3 条，簇上限 2 → 簇满被降
    const y1 = res("y1", [0, 1, 0], 0.85);
    const y2 = res("y2", [0.01, 1, 0], 0.5); // 低于 y1 的 80% → 按分数比被降
    const z = res("z", [0, 0, 1], 0.4);
    const input = [x1, x2, x3, y1, y2, z];
    const snapshot = [...input];

    const out = filterInterference(input, 0.85, 0.8, 2);

    expect(ids(out)).toEqual(["x1", "x2", "y1", "z", "x3", "y2"]);
    expect(out).toHaveLength(input.length);
    expect(new Set(ids(out)).size).toBe(input.length);
    // 簇满的打五折，是新对象，原对象的分数没被改
    expect(out[4].score).toBeCloseTo(0.45, 10);
    expect(out[4]).not.toBe(x3);
    expect(x3.score).toBe(0.9);
    // 按分数比降的不打折，就是原对象
    expect(out[5]).toBe(y2);
    expect(out[5].score).toBe(0.5);
    // 入参数组没被重排
    expect(input).toEqual(snapshot);
  });

  it("按分数比被降掉的条目不占簇的名额", () => {
    const input = [
      res("a", [1, 0], 1.0),
      res("b", [1, 0.01], 0.5), // 按分数比降掉，不算进簇
      res("c", [1, 0.02], 0.95), // 簇里第 2 条，留下
      res("d", [1, 0.03], 0.9), // 簇里第 3 条，上限 2 → 降
    ];
    expect(ids(filterInterference(input, 0.85, 0.8, 2))).toEqual(["a", "c", "b", "d"]);
  });

  it("没有向量、维度不同、全零向量：算不出相似度，一条都不降，也不报错", () => {
    const empty = [res("a", [], 1.0), res("b", [], 0.1), res("c", [], 0.05)];
    expect(ids(filterInterference(empty))).toEqual(["a", "b", "c"]);
    const mixedDims = [res("a", [1, 0], 1.0), res("b", [1, 0, 0], 0.1), res("c", [1], 0.05)];
    expect(ids(filterInterference(mixedDims))).toEqual(["a", "b", "c"]);
    const zeros = [res("a", [0, 0], 1.0), res("b", [0, 0], 0.1), res("c", [0, 0], 0.05)];
    expect(ids(filterInterference(zeros))).toEqual(["a", "b", "c"]);
    const missing = [res("a", undefined, 1.0), res("b", null, 0.1), res("c", [1, 0], 0.05)];
    expect(ids(filterInterference(missing))).toEqual(["a", "b", "c"]);
  });

  it("Float32Array 的向量照常比较", () => {
    const input = [
      res("a", new Float32Array([1, 0]), 1.0),
      res("b", new Float32Array([0.99, 0.1]), 0.1),
      res("c", new Float32Array([0, 1]), 0.05),
    ];
    expect(ids(filterInterference(input))).toEqual(["a", "c", "b"]);
  });

  it("只有 length、能迭代、不能按下标取值的向量（修复前 LanceDB 交出来的形态）：不报错，但也一条都不降", () => {
    const arrowLike = (values: number[]) => ({
      length: values.length,
      [Symbol.iterator]: () => values[Symbol.iterator](),
    });
    const input = [res("a", arrowLike([1, 0]), 1.0), res("b", arrowLike([0.99, 0.1]), 0.1), res("c", arrowLike([0, 1]), 0.05)];
    // 同样的数值换成真数组，b 会被挪到最后（见上面几条）；这里静悄悄地不生效
    expect(ids(filterInterference(input))).toEqual(["a", "b", "c"]);
  });
});
