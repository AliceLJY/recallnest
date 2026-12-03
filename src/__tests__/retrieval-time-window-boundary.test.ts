import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { explicitTimeRange } from "../candidate-filter.js";
import { createRetriever, type RetrievalConfig } from "../retriever.js";
import { MemoryStore, type MemoryEntry } from "../store.js";

/**
 * 检索侧时间过滤的边界（2026-12 补测）。
 *
 * search_memory 的 `after` / `before` 经 explicitTimeRange 变成 TemporalConstraint，下推到候选池
 * （retrieval-filter-before-truncation.test.ts 已盖「过滤在截断之前」与基本解析）。这里补的是边界：
 * - ISO 日期只写到日时按 UTC 零点算；`after` 含当刻、`before` 也含当刻（所以 before 某天 = 那天零点及以前）；
 * - 带时区偏移的写法按偏移算，新加坡（UTC+8）当地 11-01 凌晨的记忆用 `after: 2026-11-01` 筛不到；
 * - after 晚于 before 时结果为空（不是忽略过滤）；一边写错一边写对时只按写对的那边筛；
 * - 查询正文里的「last 7 days」按 7×24 小时滚动窗口算，窗口两侧各差一小时的两行一进一出。
 *
 * 两条 `it.failing` 记疑似 bug（现状失败即为通过，修好后会转红提醒改成普通 it）：
 * - search_memory 的参数说明写着 after 支持「最近30天」「last 7 days」，实际 new Date() 解析不了，过滤被静默丢掉；
 * - 查询正文里的时间词（vector 模式）是在候选截到 ≤ 20 条之后才过滤的，前 20 条全在窗口外时返回 0 条
 *   ——体检 #10 只把显式 after/before 挪到了截断之前，正文里的时间词还是老样子。
 *
 * 库在临时目录里，嵌入是本地假向量；时间戳全用固定的 UTC 毫秒数构造，不依赖本机时区。
 */

const DIM = 64;
const QUERY_VEC = unit(0, 1);

function unit(axis: number, c: number): number[] {
  const v = new Array<number>(DIM).fill(0);
  v[0] = c;
  if (axis > 0) v[axis] = Math.sqrt(1 - c * c);
  return v;
}

const tmpDirs: string[] = [];
function tempStore(): MemoryStore {
  const dir = mkdtempSync(join(tmpdir(), "rn-time-window-"));
  tmpDirs.push(dir);
  return new MemoryStore({ dbPath: join(dir, "db"), vectorDim: DIM });
}
afterEach(() => {
  while (tmpDirs.length > 0) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

const embedder = { embedQuery: async () => QUERY_VEC, embedPassage: async () => QUERY_VEC } as never;
const CONFIG: Partial<RetrievalConfig> = {
  mode: "vector", rerank: "none", filterNoise: false, sourceDiversity: 0, hotnessWeight: 0, utilityWeight: 0,
};

let seq = 0;
function row(timestamp: number, axis: number, c = 0.9): MemoryEntry {
  seq += 1;
  return {
    id: `00000000-0000-4000-9000-${String(seq).padStart(12, "0")}`,
    text: `第 ${seq} 条：部署流程里的一个步骤，写得足够长，不会被噪声过滤当成碎片。`,
    vector: unit(axis, c),
    category: "events",
    scope: "memory:pivot",
    importance: 0.6,
    timestamp,
    metadata: "{}",
  };
}

async function put(store: MemoryStore, rows: MemoryEntry[]): Promise<void> {
  for (const r of rows) await store.importEntry(r);
}

async function search(store: MemoryStore, opts: { after?: string; before?: string; query?: string }): Promise<string[]> {
  const results = await createRetriever(store, embedder, CONFIG).retrieve({
    query: opts.query ?? "部署流程",
    limit: 20,
    timeRange: explicitTimeRange(opts.after, opts.before),
    source: "auto-recall",
  });
  return results.map(r => r.entry.id).sort();
}

const NOV1_UTC = Date.UTC(2026, 10, 1); // 2026-11-01T00:00:00Z
const NOV30_UTC = Date.UTC(2026, 10, 30);
const HOUR = 3_600_000;
const DAY = 86_400_000;

describe("after / before 的 ISO 日期边界", () => {
  it("after: 只写日期 = UTC 零点，含当刻；早 1 毫秒的不要", async () => {
    const store = tempStore();
    const atBoundary = row(NOV1_UTC, 1);
    const justBefore = row(NOV1_UTC - 1, 2);
    const later = row(NOV1_UTC + 5 * HOUR, 3);
    await put(store, [atBoundary, justBefore, later]);
    expect(await search(store, { after: "2026-11-01" })).toEqual([atBoundary.id, later.id].sort());
  });

  it("before: 只写日期 = 那天 UTC 零点，含当刻；所以那天白天的记忆不算 before 那天", async () => {
    const store = tempStore();
    const atBoundary = row(NOV30_UTC, 1);
    const sameDayNoon = row(NOV30_UTC + 12 * HOUR, 2);
    const dayBefore = row(NOV30_UTC - DAY, 3);
    await put(store, [atBoundary, sameDayNoon, dayBefore]);
    expect(await search(store, { before: "2026-11-30" })).toEqual([atBoundary.id, dayBefore.id].sort());
  });

  it("时区：新加坡当地 11-01 04:00（= 10-31 20:00Z）用日期写法筛不到，带 +08:00 偏移才筛得到", async () => {
    const store = tempStore();
    const sgtEarlyMorning = row(Date.UTC(2026, 9, 31, 20), 1);
    await put(store, [sgtEarlyMorning]);
    expect(await search(store, { after: "2026-11-01" })).toEqual([]);
    expect(await search(store, { after: "2026-11-01T00:00:00+08:00" })).toEqual([sgtEarlyMorning.id]);
    expect(explicitTimeRange("2026-11-01T00:00:00+08:00")!.startMs).toBe(NOV1_UTC - 8 * HOUR);
  });

  it("after 晚于 before：返回空，而不是当作没给过滤", async () => {
    const store = tempStore();
    const inside = row(NOV1_UTC + 10 * DAY, 1);
    await put(store, [inside]);
    expect(await search(store, { after: "2026-11-30", before: "2026-11-01" })).toEqual([]);
    // 对照：正着写能拿到
    expect(await search(store, { after: "2026-11-01", before: "2026-11-30" })).toEqual([inside.id]);
  });

  it("一边写错、一边写对：只按写对的那边筛（写错的那边被忽略，不会让整个过滤失效）", async () => {
    const store = tempStore();
    const old = row(Date.UTC(2025, 0, 1), 1);
    const recent = row(NOV1_UTC + DAY, 2);
    await put(store, [old, recent]);
    expect(await search(store, { after: "not-a-date", before: "2026-01-01" })).toEqual([old.id]);
    expect(await search(store, { after: "2026-01-01", before: "garbage" })).toEqual([recent.id]);
    // 两边都写错 = 没有过滤
    expect(explicitTimeRange("x", "y")).toBeUndefined();
    expect(await search(store, { after: "x", before: "y" })).toEqual([old.id, recent.id].sort());
  });
});

describe("查询正文里的相对时间词", () => {
  it("「last 7 days」是 7×24 小时的滚动窗口：6 天 23 小时前的进，7 天 1 小时前的不进", async () => {
    const store = tempStore();
    const now = Date.now();
    const inside = row(now - 7 * DAY + HOUR, 1);
    const outside = row(now - 7 * DAY - HOUR, 2);
    await put(store, [inside, outside]);
    expect(await search(store, { query: "部署流程 last 7 days" })).toEqual([inside.id]);
  });

  it("「最近30天」同理：29 天前的进，31 天前的不进", async () => {
    const store = tempStore();
    const now = Date.now();
    const inside = row(now - 29 * DAY, 1);
    const outside = row(now - 31 * DAY, 2);
    await put(store, [inside, outside]);
    expect(await search(store, { query: "最近30天 部署流程" })).toEqual([inside.id]);
  });
});

describe("after / before 的相对写法边界", () => {
  it("中间带空格的相对写法也认：「最近 7 天」「last  7  days」", async () => {
    const store = tempStore();
    const now = Date.now();
    const recent = row(now - DAY, 1);
    const old = row(now - 8 * DAY, 2);
    await put(store, [recent, old]);
    expect(await search(store, { after: "最近 7 天" })).toEqual([recent.id]);
    expect(await search(store, { after: "last  7  days" })).toEqual([recent.id]);
  });

  it("before 用相对写法取窗口起点：before「最近7天」= 7 天前及更早，最近 7 天的反而被排除", async () => {
    const store = tempStore();
    const now = Date.now();
    const recent = row(now - 3 * DAY, 1);
    const old = row(now - 10 * DAY, 2);
    await put(store, [recent, old]);
    expect(await search(store, { before: "最近7天" })).toEqual([old.id]);
  });
});

describe("trigger 召回带回的宿主同样按查询正文里的时间窗过滤", () => {
  const original = process.env.RECALLNEST_TRIGGER_RECALL;
  afterEach(() => {
    if (original === undefined) delete process.env.RECALLNEST_TRIGGER_RECALL;
    else process.env.RECALLNEST_TRIGGER_RECALL = original;
  });

  it("正文「最近30天」：窗口内的 trigger 宿主回来，窗口外的不回（vector 与 hybrid）", async () => {
    process.env.RECALLNEST_TRIGGER_RECALL = "true";
    const now = Date.now();
    for (const mode of ["vector", "hybrid"] as const) {
      const store = tempStore();
      // 宿主向量与查询正交，只能经 trigger 进候选池
      const hostRecent = { ...row(now - 3 * DAY, 5), vector: unit(5, 0) };
      const hostOld = { ...row(now - 400 * DAY, 6), vector: unit(6, 0) };
      await put(store, [hostRecent, hostOld]);
      const retriever = createRetriever(store, embedder, { ...CONFIG, mode });
      retriever.setTriggerStore({
        async search() {
          return [hostRecent, hostOld].map(h => ({ memoryId: h.id, text: "部署流程怎么走", cosine: 0.95, score: 0.95, scope: h.scope }));
        },
      } as never);
      const got = await retriever.retrieve({ query: "最近30天 部署流程", limit: 20, source: "auto-recall" });
      expect(got.map(r => r.entry.id)).toEqual([hostRecent.id]);
    }
  });
});

describe("疑似 bug（it.failing：现状失败即为通过，修好后会转红）", () => {
  it("after 传「last 7 days」应当生效（search_memory 参数说明里承诺的写法）", async () => {
    // 现状：explicitTimeRange 用 new Date("last 7 days")，得 NaN，整个过滤被丢掉，8 天前的也回来了。
    const store = tempStore();
    const now = Date.now();
    const recent = row(now - DAY, 1);
    const old = row(now - 8 * DAY, 2);
    await put(store, [recent, old]);
    expect(await search(store, { after: "last 7 days" })).toEqual([recent.id]);
  });

  it("查询正文里的「最近30天」应在候选截断之前过滤：前 20 条全是旧的也要找到窗口里那条", async () => {
    // 现状：vectorOnlyRetrieval 先 store.vectorSearch 截到 ≤ 20 条，再按正文时间词过滤，结果为空。
    const store = tempStore();
    const now = Date.now();
    const oldCrowd = Array.from({ length: 20 }, (_, i) => row(now - 400 * DAY, i + 1, 0.99 - i * 0.002));
    const recent = row(now - 3 * DAY, 40, 0.93);
    await put(store, [...oldCrowd, recent]);
    expect(await search(store, { query: "最近30天 部署流程" })).toEqual([recent.id]);
  });

  it("hybrid 模式同理：前 20 条全是旧的，正文「最近30天」也要找到窗口里那条", async () => {
    const store = tempStore();
    const now = Date.now();
    const oldCrowd = Array.from({ length: 20 }, (_, i) => row(now - 400 * DAY, i + 1, 0.99 - i * 0.002));
    const recent = row(now - 3 * DAY, 40, 0.93);
    await put(store, [...oldCrowd, recent]);
    const results = await createRetriever(store, embedder, { ...CONFIG, mode: "hybrid" }).retrieve({
      query: "最近30天 部署流程", limit: 20, source: "auto-recall",
    });
    expect(results.map(r => r.entry.id)).toEqual([recent.id]);
  });

  it("对照：同样的库，用显式 after 就找得到（体检 #10 修的那条路）", async () => {
    const store = tempStore();
    const now = Date.now();
    const oldCrowd = Array.from({ length: 20 }, (_, i) => row(now - 400 * DAY, i + 1, 0.99 - i * 0.002));
    const recent = row(now - 3 * DAY, 40, 0.93);
    await put(store, [...oldCrowd, recent]);
    expect(await search(store, { after: new Date(now - 30 * DAY).toISOString() })).toEqual([recent.id]);
  });
});
