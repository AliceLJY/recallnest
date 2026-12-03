import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createRetriever, type RetrievalConfig } from "../retriever.js";
import { matchesScopeFilter } from "../scope-policy.js";
import { MemoryStore, type MemoryEntry } from "../store.js";

/**
 * 检索侧 scope 过滤的边界（2026-12 补测）。
 *
 * 已有测试只盖了 `cc` → `cc:session-123` 这一种家族匹配（scope-policy.test.ts），
 * 和 dream / forget 这些「喂具体 scope 名」的入口走 exact（dream-scope-isolation 等）。
 * 这里补的是读路径上没人钉过的几件事：
 * - 不带冒号的 `memory` 在 family 模式下会带进 `memory:pivot` / `memory:ledger`——这是 search_memory
 *   的既定契约（scope-policy.ts 的注释），exact 模式则只要 `memory` 本身；
 * - 带冒号的 scope 永远不展开（`memory:pivot` 不带 `memory:pivot:2026`）；
 * - 不传 scope、传一个库里没有的 scope 时检索器各返回什么；
 * - excludeScopes 是精确排除，排掉 `memory:pivot` 不会连带排掉 `memory:ledger`。
 *
 * 另有三条 `it.failing` 记录疑似 bug（现状按预期失败，修好后会转红提醒改成普通 it）：
 * - family 前缀没有冒号边界：`memory` 也会带进 `memory-legacy`、`memoryx` 这类无关 scope；
 * - SQL 走 `LIKE 'x%'` 且没有转义 `_` / `%`：`team_a` 会把 `teamXa` 也列出来（list / stats 只有 SQL 这一道）；
 * - trigger 召回把宿主拉进候选池时不看 excludeScopes。
 *
 * 库一律建在临时目录里的真实 LanceDB；嵌入是本地假向量，不调接口、不碰真实数据目录。
 */

const DIM = 32;
const QUERY_VEC = unit(0, 1);

/** cos(row, query) = c；不同轴上的两行之间余弦 = c²（0.81 < MMR 的 0.85），不会被当成近重复。 */
function unit(axis: number, c: number): number[] {
  const v = new Array<number>(DIM).fill(0);
  v[0] = c;
  if (axis > 0) v[axis] = Math.sqrt(1 - c * c);
  return v;
}

const tmpDirs: string[] = [];
function tempStore(): MemoryStore {
  const dir = mkdtempSync(join(tmpdir(), "rn-scope-boundary-"));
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

const NOW = Date.now();
let seq = 0;
function row(scope: string, axis: number): MemoryEntry {
  seq += 1;
  return {
    id: `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`,
    text: `第 ${seq} 条：${scope} 里一条关于部署流程的说明，足够长，不会被当成碎片。`,
    vector: unit(axis, 0.9),
    category: "events",
    scope,
    importance: 0.6,
    timestamp: NOW - 60_000,
    metadata: "{}",
  };
}

const SCOPES = [
  "memory",
  "memory:pivot",
  "memory:ledger",
  "memory:pivot:2026",
  "memory-legacy",
  "memoryx",
  "project:recallnest",
  "team_a",
  "teamXa",
] as const;

/** 每个 scope 一行；返回 scope → id。 */
async function seed(store: MemoryStore): Promise<Map<string, string>> {
  const byScope = new Map<string, string>();
  let axis = 1;
  for (const scope of SCOPES) {
    const r = row(scope, axis++);
    await store.importEntry(r);
    byScope.set(scope, r.id);
  }
  return byScope;
}

const scopesOf = (rows: Array<{ scope: string }>) => [...new Set(rows.map(r => r.scope))].sort();

describe("family vs exact：查 `memory` 时带不带 memory:pivot / memory:ledger", () => {
  it("store.list family 模式带进冒号子 scope；exact 只要 memory 本身", async () => {
    const store = tempStore();
    await seed(store);

    const family = await store.list(["memory"], undefined, 100);
    expect(scopesOf(family)).toEqual(expect.arrayContaining(["memory", "memory:pivot", "memory:ledger", "memory:pivot:2026"]));

    const exact = await store.list(["memory"], undefined, 100, 0, "exact");
    expect(scopesOf(exact)).toEqual(["memory"]);
  });

  it("检索器（search_memory 走的路径）对 `memory` 用 family：pivot 与 ledger 都在结果里", async () => {
    const store = tempStore();
    await seed(store);
    const results = await createRetriever(store, embedder, CONFIG).retrieve({
      query: "部署流程", limit: 20, scopeFilter: ["memory"], source: "auto-recall",
    });
    const got = scopesOf(results.map(r => r.entry));
    expect(got).toContain("memory");
    expect(got).toContain("memory:pivot");
    expect(got).toContain("memory:ledger");
    expect(got).not.toContain("project:recallnest");
  });

  it("带冒号的 scope 一律精确：memory:pivot 不展开到 memory:pivot:2026", async () => {
    const store = tempStore();
    await seed(store);

    expect(scopesOf(await store.list(["memory:pivot"], undefined, 100))).toEqual(["memory:pivot"]);
    const results = await createRetriever(store, embedder, CONFIG).retrieve({
      query: "部署流程", limit: 20, scopeFilter: ["memory:pivot"], source: "auto-recall",
    });
    expect(scopesOf(results.map(r => r.entry))).toEqual(["memory:pivot"]);
    expect(matchesScopeFilter("memory:pivot:2026", ["memory:pivot"])).toBe(false);
  });
});

describe("不传 scope、传不存在的 scope、多个 scope", () => {
  it("scopeFilter 不传（allScopes 的落点）= 不过滤，每个 scope 都能回来", async () => {
    const store = tempStore();
    await seed(store);
    const results = await createRetriever(store, embedder, CONFIG).retrieve({
      query: "部署流程", limit: 20, source: "auto-recall",
    });
    expect(scopesOf(results.map(r => r.entry))).toEqual([...SCOPES].sort());
    // 空数组与不传同义（matchesScopeFilter / scopeWhereClause 都按「没给」处理）
    expect(matchesScopeFilter("anything", [])).toBe(true);
  });

  it("库里没有的 scope：检索器返回空，不会悄悄退回全库（全库重试只在 search_memory 工具层、且会披露）", async () => {
    const store = tempStore();
    await seed(store);
    const retriever = createRetriever(store, embedder, CONFIG);
    expect(await retriever.retrieve({ query: "部署流程", limit: 5, scopeFilter: ["no-such-scope"], source: "auto-recall" })).toEqual([]);
    expect(await retriever.retrieve({ query: "部署流程", limit: 5, scopeFilter: ["no-such:scope"], source: "auto-recall" })).toEqual([]);
    expect(await store.list(["no-such-scope"], undefined, 100)).toEqual([]);
  });

  it("多个 scope 取并集，每个各按自己的规则（有冒号精确、无冒号前缀）", async () => {
    const store = tempStore();
    await seed(store);
    const got = scopesOf(await store.list(["memory:ledger", "project:recallnest"], undefined, 100));
    expect(got).toEqual(["memory:ledger", "project:recallnest"]);
  });
});

describe("excludeScopes 是精确排除", () => {
  it("family 查 memory、排掉 memory:pivot：pivot 没了，ledger 与 memory 本身还在", async () => {
    const store = tempStore();
    await seed(store);
    const results = await createRetriever(store, embedder, CONFIG).retrieve({
      query: "部署流程", limit: 20, scopeFilter: ["memory"], excludeScopes: ["memory:pivot"], source: "auto-recall",
    });
    const got = scopesOf(results.map(r => r.entry));
    expect(got).not.toContain("memory:pivot");
    expect(got).toContain("memory:ledger");
    expect(got).toContain("memory");
    // 排除不是前缀：memory:pivot:2026 不受 memory:pivot 的排除影响
    expect(got).toContain("memory:pivot:2026");
  });
});

describe("疑似 bug（it.failing：现状失败即为通过，修好后会转红）", () => {
  it.failing("family 前缀应以冒号为界：`memory` 不该带进 memory-legacy / memoryx", async () => {
    // 现状：matchesScopeFilter 用 rowScope.startsWith(scope)，SQL 用 LIKE 'memory%'，两处都没有冒号边界。
    expect(matchesScopeFilter("memory-legacy", ["memory"])).toBe(false);
    const store = tempStore();
    await seed(store);
    const got = scopesOf(await store.list(["memory"], undefined, 100));
    expect(got).not.toContain("memory-legacy");
    expect(got).not.toContain("memoryx");
  });

  it.failing("scope 里的 `_` 应按字面匹配：list(['team_a']) 不该列出 teamXa", async () => {
    // 现状：scopeWhereClause 生成 LIKE 'team_a%'，escapeSqlLiteral 只转义单引号，`_` 成了单字符通配。
    // vectorSearch 有一道应用层 startsWith 复核挡住了，list / stats / listPage 只有 SQL 这一道。
    const store = tempStore();
    await seed(store);
    expect(scopesOf(await store.list(["team_a"], undefined, 100))).toEqual(["team_a"]);
    expect(Object.keys((await store.stats(["team_a"])).scopeCounts)).toEqual(["team_a"]);
  });

  it("对照：同一个 `_`，vectorSearch 有应用层复核，所以检索结果里没有 teamXa", async () => {
    const store = tempStore();
    await seed(store);
    const results = await store.vectorSearch(QUERY_VEC, 20, 0.1, ["team_a"]);
    expect(scopesOf(results.map(r => r.entry))).toEqual(["team_a"]);
  });
});

describe("trigger 召回与 excludeScopes", () => {
  const original = process.env.RECALLNEST_TRIGGER_RECALL;
  afterEach(() => {
    if (original === undefined) delete process.env.RECALLNEST_TRIGGER_RECALL;
    else process.env.RECALLNEST_TRIGGER_RECALL = original;
  });

  /** 一个 scope 过滤之内、但在 excludeScopes 里的宿主，经 trigger 命中。 */
  async function retrieveWithTriggerHost(): Promise<{ hostScope: string; resultScopes: string[] }> {
    process.env.RECALLNEST_TRIGGER_RECALL = "true";
    const store = tempStore();
    const byScope = await seed(store);
    const hostId = byScope.get("memory:pivot")!;
    const retriever = createRetriever(store, embedder, CONFIG);
    retriever.setTriggerStore({
      async search() {
        return [{ memoryId: hostId, text: "部署流程怎么走", cosine: 0.95, score: 0.95, scope: "memory:pivot" }];
      },
    } as never);
    const results = await retriever.retrieve({
      query: "部署流程", limit: 20, scopeFilter: ["memory"], excludeScopes: ["memory:pivot"], source: "auto-recall",
    });
    return { hostScope: "memory:pivot", resultScopes: scopesOf(results.map(r => r.entry)) };
  }

  it.failing("excludeScopes 里的宿主不该经 trigger 回到结果里", async () => {
    // 现状：applyTriggerRecall 只复核 scopeFilter / category / archived，不看 excludeScopes。
    const { hostScope, resultScopes } = await retrieveWithTriggerHost();
    expect(resultScopes).not.toContain(hostScope);
  });

  it("对照：不开 trigger 召回时，排除生效", async () => {
    process.env.RECALLNEST_TRIGGER_RECALL = "false";
    const store = tempStore();
    await seed(store);
    const results = await createRetriever(store, embedder, CONFIG).retrieve({
      query: "部署流程", limit: 20, scopeFilter: ["memory"], excludeScopes: ["memory:pivot"], source: "auto-recall",
    });
    expect(scopesOf(results.map(r => r.entry))).not.toContain("memory:pivot");
  });
});
