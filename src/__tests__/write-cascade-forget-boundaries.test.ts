import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { persistMemory, type PersistMemoryDeps } from "../capture-engine.js";
import {
  cascadeForget,
  DEFAULT_CASCADE_FORGET_CONFIG,
  planCascadeForget,
} from "../cascade-forget.js";
import { isActiveMemory } from "../memory-evolution.js";
import { MemoryStore, type MemoryEntry, type MemorySearchResult } from "../store.js";

/**
 * 删除的连带（cascade-forget.ts）：删一条会不会连带降掉不该降的。
 *
 * 已有测试（cascade-forget / cascade-forget-scope-exact）覆盖了比例降权、跳过自身与已归档、上限、scope 精确匹配。
 * 这里补：
 *   - 被删那一条自己的修订历史行（同 key、superseded）不被降权，真实 LanceDB；
 *   - 相似度恰好等于阈值不降、刚过阈值只降一点点；
 *   - 显式传入空预演名单时一行都不写、也不再检索；
 *   - 重要度已经低于下限的行不该被「降」到下限，也就是被抬高（疑似 bug，it.failing）。
 */

const dirs: string[] = [];
let originalDataDir: string | undefined;

beforeAll(() => {
  originalDataDir = process.env.RECALLNEST_DATA_DIR;
  const dataDir = mkdtempSync(join(tmpdir(), "rn-write-cascade-datadir-"));
  process.env.RECALLNEST_DATA_DIR = dataDir;
  dirs.push(dataDir);
});

afterAll(() => {
  if (originalDataDir === undefined) delete process.env.RECALLNEST_DATA_DIR;
  else process.env.RECALLNEST_DATA_DIR = originalDataDir;
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function entry(id: string, overrides: Partial<MemoryEntry> = {}): MemoryEntry {
  return {
    id,
    text: `memory ${id}`,
    vector: [1, 0, 0],
    category: "entities",
    scope: "project:cascade",
    importance: 0.6,
    timestamp: Date.now() - 86_400_000,
    metadata: "{}",
    ...overrides,
  };
}

/** 只实现 cascadeForget 用到的两个方法；记下每次调用 */
function fakeStore(results: MemorySearchResult[]) {
  const searches: unknown[][] = [];
  const updates: Array<{ id: string; importance?: number }> = [];
  const store = {
    async vectorSearch(...args: unknown[]) {
      searches.push(args);
      const minScore = args[2] as number;
      return results.filter((r) => r.score >= minScore);
    },
    async update(id: string, patch: { importance?: number }) {
      updates.push({ id, importance: patch.importance });
      const hit = results.find((r) => r.entry.id === id);
      return hit ? { ...hit.entry, ...patch } : null;
    },
  };
  return { store: store as unknown as MemoryStore, searches, updates };
}

const FORGOTTEN = { id: "forgotten-1", vector: [1, 0, 0], scope: "project:cascade" };

describe("cascadeForget：阈值与下限的边界", () => {
  it("相似度恰好等于阈值：降幅为 0，不写；刚过阈值：只降一点点（按比例）", async () => {
    const t = DEFAULT_CASCADE_FORGET_CONFIG.similarityThreshold;
    const { store, updates } = fakeStore([
      { entry: entry("at-threshold"), score: t },
      { entry: entry("just-above"), score: t + 0.06 },
    ]);
    const result = await cascadeForget(store, FORGOTTEN);
    expect(result.demotedIds).toEqual(["just-above"]);
    expect(updates).toHaveLength(1);
    // 0.06 / 0.30 × 0.3 = 0.06
    expect(updates[0].importance).toBeCloseTo(0.6 - 0.06, 6);
  });

  it("重要度恰好在下限上：不写（不会再往下降，也不会原地重写一遍）", async () => {
    const { store, updates } = fakeStore([
      { entry: entry("at-floor", { importance: DEFAULT_CASCADE_FORGET_CONFIG.importanceFloor }), score: 0.99 },
    ]);
    const result = await cascadeForget(store, FORGOTTEN);
    expect(result.demotedCount).toBe(0);
    expect(updates).toHaveLength(0);
  });

  it("显式传入空预演名单：一行都不写，也不再检索（预演名单是权威的）", async () => {
    const { store, searches, updates } = fakeStore([{ entry: entry("related"), score: 0.99 }]);
    const result = await cascadeForget(store, FORGOTTEN, DEFAULT_CASCADE_FORGET_CONFIG, []);
    expect(result).toEqual({ demotedCount: 0, demotedIds: [] });
    expect(searches).toHaveLength(0);
    expect(updates).toHaveLength(0);
  });

  it.failing("重要度已低于下限的相关行：连带降权不会把它抬高到下限", async () => {
    // 现状：newImportance = max(0.02 - 降幅, 0.05) = 0.05，与原值差 0.03 ≥ 0.01，于是写回 0.05——「降权」反而把它抬高了。
    const { store, updates } = fakeStore([{ entry: entry("below-floor", { importance: 0.02 }), score: 0.99 }]);
    await cascadeForget(store, FORGOTTEN);
    for (const u of updates) expect(u.importance ?? 0).toBeLessThanOrEqual(0.02);
  });
});

describe("cascadeForget：被删那一条自己的修订历史（真实 LanceDB）", () => {
  it("同 key 的历史版本（superseded）与它向量几乎一样，也不被降权；同 scope 的另一条相关活跃行照常降权", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rn-write-cascade-db-"));
    dirs.push(dir);
    const store = new MemoryStore({ dbPath: join(dir, "db"), vectorDim: 3 });
    const vectors: Record<string, number[]> = {
      "I live in Osaka near the castle park": [1, 0, 0],
      "I live in Kyoto near the old river": [0.99, 0.05, 0],
      "Osaka castle park is next to my place": [0.95, 0.2, 0],
    };
    const deps: PersistMemoryDeps = {
      store,
      embedder: { async embedPassage(text: string) { return vectors[text] ?? [0, 0, 1]; } },
      noisePrototypeBank: null,
    };
    const scope = "project:cascade-real";
    await persistMemory(deps, { text: "I live in Osaka near the castle park", category: "profile", scope, canonicalKey: "home-city", importance: 0.8 });
    const live = await persistMemory(deps, { text: "I live in Kyoto near the old river", category: "profile", scope, canonicalKey: "home-city", importance: 0.8 });
    expect(live.disposition).toBe("updated");
    const neighbour = await persistMemory(deps, { text: "Osaka castle park is next to my place", category: "entities", scope, importance: 0.8 });

    const before = await store.list(undefined, undefined, 50, 0);
    const history = before.find((r) => r.text === "I live in Osaka near the castle park");
    expect(history && isActiveMemory(history.metadata)).toBe(false);

    const target = await store.getById(live.id);
    if (!target) throw new Error("revised row missing");
    const plan = await planCascadeForget(store, target);
    expect(plan.map((p) => p.entry.id)).toEqual([neighbour.id]);

    const result = await cascadeForget(store, target);
    expect(result.demotedIds).toEqual([neighbour.id]);
    const historyAfter = await store.getById(history!.id);
    expect(historyAfter?.importance).toBe(history!.importance);
    expect(historyAfter?.metadata).toBe(history!.metadata);
    const neighbourAfter = await store.getById(neighbour.id);
    expect(neighbourAfter!.importance).toBeLessThan(0.8);
  });
});
