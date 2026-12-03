import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildSupersedeMetadata } from "../memory-evolution.js";
import { createRetriever, type RetrievalConfig, type RetrievalContext, type RetrievalResult } from "../retriever.js";
import { MemoryStore, type MemoryEntry } from "../store.js";

/**
 * 已归档 / 已被取代 / 已过期的记忆：默认不返回，打开对应开关才返回（2026-12 补测）。
 *
 * 已有测试分散在单元层（temporal-validity.test.ts 只测 parseEvolution / 过期判定的纯函数，
 * retrieval-filter-before-truncation.test.ts 盖了 archived / superseded 在截断之前过滤）。
 * 这里经 retriever.retrieve + 真实临时 LanceDB 钉住三个开关之间的关系：
 * - 默认：archived 标记、status 为 superseded / archived / consolidated、validUntil 已过的都不回来；
 *   pending_review 与 validUntil 还没到的照常回来；
 * - includeArchived 带回前三类，但过期的仍然不回来（两个开关各管各的）；
 * - includeExpired 带回过期的，分数打两折（与同样相似的活跃行比）；
 * - validAt 指过去某一刻：那时还有效的过期行回来，那时还没生效（validFrom 在之后）的行不回来；
 * - trigger 召回带进来的宿主同样要过这几道。
 *
 * 四条 `it.failing` 记疑似 bug（现状失败即为通过，修好后会转红）：
 * - includeArchived 的参数说明写「also return archived/superseded」，但走 buildSupersedeMetadata 被取代的行
 *   同时写了 validUntil=当刻，单开 includeArchived 仍被有效期过滤挡掉；
 * - 有效期过滤在 finalizeResults 截到 limit 之后才做：前 limit 条都过期时返回空，下面有效的不补上来；
 * - includeExpired 打两折之后不重新排序，过期行仍排在分数比它高的活跃行前面；
 * - validAt 传了解析不了的日期（NaN）时，过期过滤整个失效。
 *
 * 嵌入是本地假向量，不调接口、不碰真实数据目录。
 */

const DIM = 32;
const QUERY_VEC = unit(0, 1);
const HOUR = 3_600_000;
const DAY = 86_400_000;

function unit(axis: number, c: number): number[] {
  const v = new Array<number>(DIM).fill(0);
  v[0] = c;
  if (axis > 0) v[axis] = Math.sqrt(1 - c * c);
  return v;
}

const tmpDirs: string[] = [];
function tempStore(): MemoryStore {
  const dir = mkdtempSync(join(tmpdir(), "rn-archived-expired-"));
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
let axisSeq = 0;
function row(metadata: Record<string, unknown> = {}, opts: { c?: number; timestamp?: number } = {}): MemoryEntry {
  seq += 1;
  axisSeq = (axisSeq % (DIM - 1)) + 1;
  return {
    id: `00000000-0000-4000-b000-${String(seq).padStart(12, "0")}`,
    // 同样长度的正文，避免长度归一化干扰分数比较
    text: `第 ${String(seq).padStart(4, "0")} 条：部署流程里的一个步骤，写得足够长，不会被当成碎片。`,
    vector: unit(axisSeq, opts.c ?? 0.9),
    category: "events",
    scope: "memory:pivot",
    importance: 0.6,
    timestamp: opts.timestamp ?? Date.now() - 60_000,
    metadata: JSON.stringify(metadata),
  };
}

async function put(store: MemoryStore, rows: MemoryEntry[]): Promise<void> {
  for (const r of rows) await store.importEntry(r);
}

async function retrieve(store: MemoryStore, extra: Partial<RetrievalContext> = {}): Promise<RetrievalResult[]> {
  return createRetriever(store, embedder, CONFIG).retrieve({
    query: "部署流程", limit: 20, source: "auto-recall", ...extra,
  });
}
const idsOf = (rs: RetrievalResult[]) => rs.map(r => r.entry.id).sort();

/** 一套覆盖每种状态的行。 */
function fixture() {
  const now = Date.now();
  return {
    active: row(),
    pending: row({ evolution: { status: "pending_review" } }),
    futureValid: row({ evolution: { validUntil: now + DAY } }),
    archivedFlag: row({ archived: true }),
    supersededStatusOnly: row({ evolution: { status: "superseded", supersededBy: "x" } }),
    archivedStatus: row({ evolution: { status: "archived" } }),
    consolidated: row({ evolution: { status: "consolidated", consolidatedInto: "y" } }),
    expired: row({ evolution: { validUntil: now - HOUR } }),
  };
}

describe("默认与 includeArchived / includeExpired 各自的效果", () => {
  it("默认：只回活跃、待复核、还没到期的；归档标记、三种非活跃状态、已过期的都不回", async () => {
    const store = tempStore();
    const f = fixture();
    await put(store, Object.values(f));
    expect(idsOf(await retrieve(store))).toEqual([f.active.id, f.pending.id, f.futureValid.id].sort());
  });

  it("includeArchived：带回归档标记与 superseded / archived / consolidated，但已过期的仍不回", async () => {
    const store = tempStore();
    const f = fixture();
    await put(store, Object.values(f));
    const got = idsOf(await retrieve(store, { includeArchived: true }));
    expect(got).toEqual(
      [f.active.id, f.pending.id, f.futureValid.id, f.archivedFlag.id, f.supersededStatusOnly.id, f.archivedStatus.id, f.consolidated.id].sort(),
    );
    expect(got).not.toContain(f.expired.id);
  });

  it("includeExpired：带回已过期的，分数是同样相似的活跃行的两折；归档类仍不回", async () => {
    const store = tempStore();
    const f = fixture();
    await put(store, Object.values(f));
    const results = await retrieve(store, { includeExpired: true });
    const byId = new Map(results.map(r => [r.entry.id, r.score]));
    expect([...byId.keys()].sort()).toEqual([f.active.id, f.pending.id, f.futureValid.id, f.expired.id].sort());
    const ratio = byId.get(f.expired.id)! / byId.get(f.active.id)!;
    expect(ratio).toBeGreaterThan(0.18);
    expect(ratio).toBeLessThan(0.22);
  });

  it("两个开关都开：全部回来", async () => {
    const store = tempStore();
    const f = fixture();
    await put(store, Object.values(f));
    expect(idsOf(await retrieve(store, { includeArchived: true, includeExpired: true })))
      .toEqual(Object.values(f).map(r => r.id).sort());
  });
});

describe("validAt：按过去某一刻判有效", () => {
  it("那一刻还有效的过期行回来；那一刻还没生效的行不回；默认（不传 validAt）不看 validFrom", async () => {
    const store = tempStore();
    const now = Date.now();
    const expiredYesterday = row({ evolution: { validFrom: now - 10 * DAY, validUntil: now - DAY } }, { timestamp: now - 10 * DAY });
    const startsTomorrowish = row({ evolution: { validFrom: now - HOUR } }, { timestamp: now - HOUR });
    const longActive = row({}, { timestamp: now - 10 * DAY });
    await put(store, [expiredYesterday, startsTomorrowish, longActive]);

    // 两天前：expiredYesterday 还有效；startsTomorrowish 那时还没生效
    expect(idsOf(await retrieve(store, { validAt: now - 2 * DAY }))).toEqual([expiredYesterday.id, longActive.id].sort());
    // 默认（相对当前）：过期的不回，刚生效的回
    expect(idsOf(await retrieve(store))).toEqual([startsTomorrowish.id, longActive.id].sort());
  });

  it("validAt 正好等于 validUntil：仍算有效（严格小于才算过期）", async () => {
    const store = tempStore();
    const now = Date.now();
    const until = now - DAY;
    const r = row({ evolution: { validFrom: now - 10 * DAY, validUntil: until } }, { timestamp: now - 10 * DAY });
    await put(store, [r]);
    expect(idsOf(await retrieve(store, { validAt: until }))).toEqual([r.id]);
    expect(idsOf(await retrieve(store, { validAt: until + 1 }))).toEqual([]);
  });
});

describe("trigger 召回带进来的宿主同样要过这几道", () => {
  const original = process.env.RECALLNEST_TRIGGER_RECALL;
  afterEach(() => {
    if (original === undefined) delete process.env.RECALLNEST_TRIGGER_RECALL;
    else process.env.RECALLNEST_TRIGGER_RECALL = original;
  });

  it("被取代、已过期、带归档标记的宿主经 trigger 命中也不回来；活跃宿主回来", async () => {
    process.env.RECALLNEST_TRIGGER_RECALL = "true";
    const store = tempStore();
    const now = Date.now();
    // 宿主的向量与查询正交，只能经 trigger 进候选池
    const mk = (meta: Record<string, unknown>) => ({ ...row(meta), vector: unit(5, 0) });
    const hostActive = mk({});
    const hostSuperseded = mk({ evolution: { status: "superseded" } });
    const hostExpired = mk({ evolution: { validUntil: now - HOUR } });
    const hostArchived = mk({ archived: true });
    await put(store, [hostActive, hostSuperseded, hostExpired, hostArchived]);
    const retriever = createRetriever(store, embedder, CONFIG);
    retriever.setTriggerStore({
      async search() {
        return [hostActive, hostSuperseded, hostExpired, hostArchived].map(h => ({
          memoryId: h.id, text: "部署流程怎么走", cosine: 0.95, score: 0.95, scope: h.scope,
        }));
      },
    } as never);
    const got = idsOf(await retriever.retrieve({ query: "部署流程", limit: 20, source: "auto-recall" }));
    expect(got).toEqual([hostActive.id]);
  });
});

describe("includeArchived 放行的已过期非活跃行：与过期行同一降权口径", () => {
  it("被取代行与替代它的新行同时返回：新行排前，被取代行的分数是同样相似活跃行的两折", async () => {
    const store = tempStore();
    const superseded = row(JSON.parse(buildSupersedeMetadata("{}", "new-id")), { c: 0.99 });
    const twin = row({}, { c: 0.99 }); // 与被取代行同样相似的活跃行，用来量降权系数
    const replacement = row({}, { c: 0.9 });
    await put(store, [superseded, twin, replacement]);
    const results = await retrieve(store, { includeArchived: true });
    const ids = results.map(r => r.entry.id);
    expect(ids.indexOf(replacement.id)).toBeLessThan(ids.indexOf(superseded.id));
    const byId = new Map(results.map(r => [r.entry.id, r.score]));
    const ratio = byId.get(superseded.id)! / byId.get(twin.id)!;
    expect(ratio).toBeGreaterThan(0.18);
    expect(ratio).toBeLessThan(0.22);
  });

  it("同一被取代行：includeArchived 单开与和 includeExpired 同开，分数相同", async () => {
    const store = tempStore();
    const superseded = row(JSON.parse(buildSupersedeMetadata("{}", "new-id")));
    await put(store, [superseded]);
    const alone = await retrieve(store, { includeArchived: true });
    const both = await retrieve(store, { includeArchived: true, includeExpired: true });
    expect(alone.map(r => r.entry.id)).toEqual([superseded.id]);
    expect(alone[0].score).toBeCloseTo(both[0].score, 6);
  });
});

describe("疑似 bug（it.failing：现状失败即为通过，修好后会转红）", () => {
  it("includeArchived 应带回经 buildSupersedeMetadata 被取代的行（参数说明：also return archived/superseded）", async () => {
    // 现状：buildSupersedeMetadata 同时写 status=superseded 与 validUntil=Date.now()，
    // includeArchived 过了状态那道，又被 filterByValidity 当成已过期丢掉，只有再加 includeExpired 才回来。
    const store = tempStore();
    const superseded = row(JSON.parse(buildSupersedeMetadata("{}", "new-id")));
    await put(store, [superseded]);
    expect(idsOf(await retrieve(store, { includeArchived: true }))).toEqual([superseded.id]);
  });

  it("对照：同一行加上 includeExpired 才回来", async () => {
    const store = tempStore();
    const superseded = row(JSON.parse(buildSupersedeMetadata("{}", "new-id")));
    await put(store, [superseded]);
    expect(idsOf(await retrieve(store, { includeArchived: true, includeExpired: true }))).toEqual([superseded.id]);
  });

  it("前 limit 条都过期时，应返回下面有效的那条，而不是空", async () => {
    // 现状：filterByValidity 在 finalizeResults 截到 limit 之后才跑，过期行占满了名额又被丢掉，结果为空。
    // 过期不在 candidateAcceptor 里，是体检 #10 那一类「过滤在截断之后」的同类问题。
    const store = tempStore();
    const now = Date.now();
    const expiredTop = [0.99, 0.98, 0.97].map(c => row({ evolution: { validUntil: now - HOUR } }, { c }));
    const valid = row({}, { c: 0.9 });
    await put(store, [...expiredTop, valid]);
    expect(idsOf(await retrieve(store, { limit: 3 }))).toEqual([valid.id]);
  });

  it("includeExpired 打两折后应按新分数排：过期行不该压在分数更高的活跃行前面", async () => {
    // 现状：filterByValidity 只改分数、不重排，返回顺序仍是打折之前的。
    const store = tempStore();
    const now = Date.now();
    const expired = row({ evolution: { validUntil: now - HOUR } }, { c: 0.99 });
    const active = row({}, { c: 0.8 });
    await put(store, [expired, active]);
    const results = await retrieve(store, { includeExpired: true });
    expect(results.map(r => r.entry.id)).toEqual([active.id, expired.id]);
    // 分数本身是对的，只是顺序没跟上
    expect(results[0].score).toBeGreaterThanOrEqual(results[1].score);
  });

  it.failing("validAt 解析不了（NaN）时不应让已过期的行回来", async () => {
    // 现状：search_memory 把 validAt 交给 new Date(x).getTime()，写错得 NaN；filterByValidity 见 validAt != null
    // 走时点分支，NaN 参与的比较全为 false，过期判断整个失效。
    const store = tempStore();
    const now = Date.now();
    const expired = row({ evolution: { validUntil: now - HOUR } });
    const active = row();
    await put(store, [expired, active]);
    expect(idsOf(await retrieve(store, { validAt: new Date("not-a-date").getTime() }))).toEqual([active.id]);
  });
});
