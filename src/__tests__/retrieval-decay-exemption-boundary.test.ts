import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { isDecayExempt } from "../decay-engine.js";
import { createRetriever, type RetrievalConfig, type RetrievalResult } from "../retriever.js";
import { MemoryStore, type MemoryEntry } from "../store.js";

/**
 * 时间衰减豁免（decay-engine.ts isDecayExempt）的阈值边界 + 经检索器的端到端效果（2026-12 补测）。
 *
 * decay-exemption.test.ts 已有四条规则各自的典型值（1 天 / 8 天、0.95 / 0.90、带不带 pinned）。这里补的是：
 * - 规则 2「7 天内访问过」恰好卡在 7 天上（严格小于，正好 7 天不豁免）；
 * - 规则 1 只靠 entry 列上的 importance 推断 core（metadata 里没有 tier 也没有 importance，这是生产里的常态，
 *   2026-07 修过「只读 meta.importance 恒为 0」的问题，旧测试都在 metadata 里塞了 importance，盖不到这条路）；
 *   0.95 正好豁免、0.9499 不豁免；访问次数够 core 但重要度不够也不豁免；显式 tier 压过推断；
 * - 规则 3 的 pinned 只认小写、只认数组；
 * - 四条规则经 retriever.retrieve 真的改变排序：一年前的两条同样相似的记忆，豁免的那条明显排在前面。
 *
 * 库在临时目录里，嵌入是本地假向量。
 */

const DAY = 86_400_000;

describe("isDecayExempt 阈值边界", () => {
  it("规则 2：正好 7 天前访问 → 不豁免；差 1 秒不到 7 天 → 豁免", () => {
    const exactly7d = JSON.stringify({ lastAccessedAt: Date.now() - 7 * DAY });
    const almost7d = JSON.stringify({ lastAccessedAt: Date.now() - 7 * DAY + 1000 });
    expect(isDecayExempt(exactly7d, 0.5)).toBe(false);
    expect(isDecayExempt(almost7d, 0.5)).toBe(true);
  });

  it("规则 2：lastAccessedAt 不是数字（ISO 字符串）时不算访问过", () => {
    const iso = JSON.stringify({ lastAccessedAt: new Date(Date.now() - DAY).toISOString() });
    expect(isDecayExempt(iso, 0.5)).toBe(false);
  });

  it("规则 1：metadata 里没有 tier / importance，只靠 entry 列的 importance 推断 core——0.95 豁免、0.9499 不豁免", () => {
    expect(isDecayExempt("{}", 0.95)).toBe(true);
    expect(isDecayExempt("{}", 0.9499)).toBe(false);
    expect(isDecayExempt(JSON.stringify({ accessCount: 2, tags: ["note"] }), 0.97)).toBe(true);
  });

  it("规则 1：访问 ≥ 10 次推断为 core，但 importance < 0.95 仍不豁免", () => {
    expect(isDecayExempt(JSON.stringify({ accessCount: 25 }), 0.9)).toBe(false);
  });

  it("规则 1：显式 tier 压过推断——tier=peripheral 时 importance 0.99 也不豁免", () => {
    expect(isDecayExempt(JSON.stringify({ tier: "peripheral" }), 0.99)).toBe(false);
    expect(isDecayExempt(JSON.stringify({ tier: "working" }), 0.99)).toBe(false);
  });

  it("规则 3：pinned 只认小写、只认 tags 数组", () => {
    expect(isDecayExempt(JSON.stringify({ tags: ["Pinned"] }), 0.3)).toBe(false);
    expect(isDecayExempt(JSON.stringify({ tags: "pinned" }), 0.3)).toBe(false);
    expect(isDecayExempt(JSON.stringify({ pinned: true }), 0.3)).toBe(false);
    expect(isDecayExempt(JSON.stringify({ tags: ["pinned"] }), 0.3)).toBe(true);
  });

  it("规则 0：category 精确匹配 patterns，大小写不同不算", () => {
    expect(isDecayExempt("{}", 0.3, "patterns")).toBe(true);
    expect(isDecayExempt("{}", 0.3, "Patterns")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 端到端：豁免真的改变检索排序
// ---------------------------------------------------------------------------

const DIM = 32;
const QUERY_VEC = unit(0, 1);
function unit(axis: number, c: number): number[] {
  const v = new Array<number>(DIM).fill(0);
  v[0] = c;
  if (axis > 0) v[axis] = Math.sqrt(1 - c * c);
  return v;
}

const tmpDirs: string[] = [];
function tempStore(): MemoryStore {
  const dir = mkdtempSync(join(tmpdir(), "rn-decay-boundary-"));
  tmpDirs.push(dir);
  return new MemoryStore({ dbPath: join(dir, "db"), vectorDim: DIM });
}
afterEach(() => {
  while (tmpDirs.length > 0) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

const embedder = { embedQuery: async () => QUERY_VEC, embedPassage: async () => QUERY_VEC } as never;
const CONFIG: Partial<RetrievalConfig> = {
  mode: "vector", rerank: "none", filterNoise: false, sourceDiversity: 0, hotnessWeight: 0, utilityWeight: 0,
  timeDecayHalfLifeDays: 60,
};

let seq = 0;
function oldRow(axis: number, overrides: Partial<MemoryEntry> = {}): MemoryEntry {
  seq += 1;
  return {
    id: `00000000-0000-4000-a000-${String(seq).padStart(12, "0")}`,
    // 同样长度的正文，避免长度归一化影响比较
    text: `一年前记下的部署规则第 ${String(seq).padStart(3, "0")} 条：先跑全量测试，再推送到远端分支。`,
    vector: unit(axis, 0.9),
    category: "events",
    scope: "memory:pivot",
    importance: 0.6,
    timestamp: Date.now() - 365 * DAY,
    metadata: "{}",
    ...overrides,
  };
}

async function scoresOf(rows: MemoryEntry[], category?: string): Promise<Map<string, number>> {
  const store = tempStore();
  for (const r of rows) await store.importEntry(r);
  const results: RetrievalResult[] = await createRetriever(store, embedder, CONFIG).retrieve({
    query: "部署规则", limit: 10, source: "auto-recall", ...(category ? { category } : {}),
  });
  return new Map(results.map(r => [r.entry.id, r.score]));
}

describe("豁免经检索器生效：一年前、同样相似的两条，豁免的明显排前", () => {
  it("规则 3：带 pinned 的比不带的分高（衰减地板 0.45 与不衰减之间的差）", async () => {
    const pinned = oldRow(1, { metadata: JSON.stringify({ tags: ["pinned"] }) });
    const plain = oldRow(2);
    const s = await scoresOf([pinned, plain]);
    expect(s.get(pinned.id)!).toBeGreaterThan(s.get(plain.id)! * 1.4);
  });

  it("规则 2：3 天前访问过的比从没访问过的分高", async () => {
    const touched = oldRow(1, { metadata: JSON.stringify({ lastAccessedAt: Date.now() - 3 * DAY }) });
    const cold = oldRow(2);
    const s = await scoresOf([touched, cold]);
    expect(s.get(touched.id)!).toBeGreaterThan(s.get(cold.id)! * 1.4);
  });

  it("规则 1：只靠 entry 列 importance 0.95 的比 0.94 的分高得多（0.94 推断为 working，按 0.65 地板衰减）", async () => {
    const core = oldRow(1, { importance: 0.95 });
    const working = oldRow(2, { importance: 0.94 });
    const s = await scoresOf([core, working]);
    expect(s.get(core.id)!).toBeGreaterThan(s.get(working.id)! * 1.3);
  });

  it("规则 0：同样冷、同样旧，patterns 不衰减，cases 衰减", async () => {
    const pattern = oldRow(1, { category: "patterns" });
    const kase = oldRow(2, { category: "cases" });
    const sp = await scoresOf([pattern], "patterns");
    const sc = await scoresOf([kase], "cases");
    expect(sp.get(pattern.id)!).toBeGreaterThan(sc.get(kase.id)! * 1.4);
  });

  it("对照：没有任何豁免条件的两条，分数几乎相同（差别只来自上面那一个条件）", async () => {
    const a = oldRow(1);
    const b = oldRow(2);
    const s = await scoresOf([a, b]);
    expect(Math.abs(s.get(a.id)! - s.get(b.id)!)).toBeLessThan(0.02);
  });
});
