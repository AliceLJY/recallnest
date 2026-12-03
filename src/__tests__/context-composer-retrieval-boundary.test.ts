import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { composeLightResumeContext, composeResumeContext } from "../context-composer.js";
import { CHECKPOINT_MIRROR_SCOPE } from "../memory-boundaries.js";
import type { RetrievalContext, RetrievalResult } from "../retriever.js";
import { SessionCheckpointStore } from "../session-store.js";

/**
 * 开局上下文组装（context-composer.ts）的边界（2026-12 补测）。
 *
 * resume-context.test.ts 已有约 90 条，绝大多数是「哪类记忆该进哪个分区」的选择逻辑；
 * checkpoint-mirror.test.ts 用读源码的方式确认三处 retrieve 调用都写了 excludeScopes。这里补：
 * - 运行时每一次 retrieve 都带着排除 checkpoint 镜像、都是 auto-recall（不只看源码文本）；
 * - 有 scope 时 scoped 与全局两路合并：scoped 在前、按 id 去重、上限 min(10, limit×2)；
 * - checkpoint 的取法：sessionId 找不到退到 scope；只给 sessionId 找不到时不拿别人的；
 *   includeLatestCheckpoint=false 时库里有也不取；没有 checkpoint 时 resolvedScope 由 checkpoint 补；
 * - 用真实的 SessionCheckpointStore（临时目录）：空目录、目录里有坏文件，都不报错；
 * - limitPerSection 的上下界；同一条记忆从五个分区都召回时，折叠视图里只出现一次。
 *
 * 一条 `it.failing` 记疑似 bug：light 模式的 pin 去重只拿正文前 100 个字符去比 pin 的全文，
 * pin 超过 100 字时同一段话会出现两次。
 *
 * 检索器是桩，pin 列表注入空数组或固定数组，不读真实 pins 目录；checkpoint 目录在临时目录里。
 */

const tmpDirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "rn-composer-boundary-"));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tmpDirs.length > 0) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

function result(id: string, text: string, category = "profile", score = 0.9): RetrievalResult {
  return {
    entry: {
      id, text, vector: [], category: category as never, scope: "memory:agent",
      importance: 0.8, timestamp: Date.parse("2026-11-01T00:00:00.000Z"), metadata: "{}",
    },
    score,
    sources: { fused: { score } },
  };
}

/** 记录每次调用；按「有没有 scopeFilter」分别返回两组结果。 */
function recordingRetriever(scoped: RetrievalResult[], global: RetrievalResult[]) {
  const calls: RetrievalContext[] = [];
  return {
    calls,
    retriever: {
      async retrieve(ctx: RetrievalContext): Promise<RetrievalResult[]> {
        calls.push(ctx);
        const pool = ctx.scopeFilter ? scoped : global;
        return pool.slice(0, ctx.limit);
      },
    },
  };
}

function checkpointRecord(overrides: Record<string, unknown> = {}) {
  return {
    checkpointId: "cp-1",
    sessionId: "session-a",
    resolvedScope: "project:alpha",
    summary: "Finished wiring the retrieval boundary tests",
    task: "Add retrieval boundary tests",
    decisions: ["Keep tests in new files"],
    openLoops: ["Composer coverage"],
    nextActions: ["Open the draft PR"],
    entities: ["RecallNest"],
    files: ["src/context-composer.ts"],
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

async function checkpointStoreWith(records: Array<Record<string, unknown>>): Promise<SessionCheckpointStore> {
  const store = new SessionCheckpointStore(join(tempDir(), "session-checkpoints"));
  for (const r of records) await store.save(r as never);
  return store;
}

const memoryLines = (text: string) => text.split("\n").filter(l => l.startsWith("- "));

describe("每一次 retrieve 都排除 checkpoint 镜像、都按 auto-recall 召回（运行时）", () => {
  for (const scope of [undefined, "project:alpha"]) {
    it(`full 模式，${scope ? "有" : "没有"} scope`, async () => {
      const { calls, retriever } = recordingRetriever([], []);
      await composeResumeContext({
        retriever,
        checkpointStore: { async getLatest() { return null; } },
        listPins: () => [],
      }, { task: "continue the RecallNest work", ...(scope ? { scope } : {}) });
      expect(calls.length).toBeGreaterThan(0);
      for (const c of calls) {
        expect(c.excludeScopes).toEqual([CHECKPOINT_MIRROR_SCOPE]);
        expect(c.source).toBe("auto-recall");
      }
      // 有 scope 时 scoped 与全局成对出现
      if (scope) {
        expect(calls.filter(c => c.scopeFilter?.[0] === scope).length).toBeGreaterThan(0);
        expect(calls.filter(c => !c.scopeFilter).length).toBeGreaterThan(0);
      } else {
        expect(calls.every(c => c.scopeFilter === undefined)).toBe(true);
      }
    });
  }

  it("light 模式同样", async () => {
    const { calls, retriever } = recordingRetriever([], []);
    await composeLightResumeContext({
      retriever, checkpointStore: { async getLatest() { return null; } }, listPins: () => [],
    }, { scope: "project:alpha" });
    expect(calls.length).toBe(2);
    for (const c of calls) {
      expect(c.excludeScopes).toEqual([CHECKPOINT_MIRROR_SCOPE]);
      expect(c.source).toBe("auto-recall");
    }
  });
});

describe("scoped 与全局两路合并：顺序、去重、上限", () => {
  it("light 模式（limit 3）：scoped 在前，全局里重复的那条不再出，合计封顶 min(10, 3×2)=6 条", async () => {
    const scoped = ["s1", "s2", "s3"].map(id => result(id, `Scoped memory ${id} about deploy order.`));
    const global = ["s2", "g1", "g2", "g3", "g4", "g5"].map(id => result(id, `Global memory ${id} about deploy order.`));
    const { calls, retriever } = recordingRetriever(scoped, global);
    const out = await composeLightResumeContext({
      retriever, checkpointStore: { async getLatest() { return null; } }, listPins: () => [],
    }, { scope: "project:alpha" });

    expect(calls.find(c => c.scopeFilter)!.limit).toBe(3);
    expect(calls.find(c => !c.scopeFilter)!.limit).toBe(6);
    const ids = memoryLines(out.text).map(l => l.match(/memory (\w+) about/)![1]);
    expect(ids).toEqual(["s1", "s2", "s3", "g1", "g2", "g3"]);
    // 重复的 s2 只出一次，且用的是 scoped 那一份
    expect(out.text).toContain("Scoped memory s2");
    expect(out.text).not.toContain("Global memory s2");
  });

  it("没有 scope 时只调一次、limit 原样传，不做合并", async () => {
    const { calls, retriever } = recordingRetriever([], ["a", "b", "c"].map(id => result(id, `Global memory ${id} about deploy order.`)));
    const out = await composeLightResumeContext({
      retriever, checkpointStore: { async getLatest() { return null; } }, listPins: () => [],
    }, {});
    expect(calls.length).toBe(1);
    expect(calls[0].limit).toBe(3);
    expect(calls[0].scopeFilter).toBeUndefined();
    expect(memoryLines(out.text).length).toBe(3);
  });

  it("full 模式：同一条记忆被五个分区都召回，折叠视图里只出现一次", async () => {
    const same = result("same-id", "User keeps deployment notes in RecallNest and runs search_memory first.");
    const retriever = { async retrieve() { return [same]; } };
    const response = await composeResumeContext({
      retriever, checkpointStore: { async getLatest() { return null; } }, listPins: () => [],
    }, { task: "continue the RecallNest work", scope: "project:alpha", includeLatestCheckpoint: false });
    expect(response.collapsedItems?.map(i => i.entryId)).toEqual(["same-id"]);
  });
});

describe("checkpoint 的取法（真实 SessionCheckpointStore，临时目录）", () => {
  it("sessionId 找不到 → 退到 scope 找", async () => {
    const store = await checkpointStoreWith([checkpointRecord({ sessionId: "session-a", resolvedScope: "project:alpha" })]);
    const { retriever } = recordingRetriever([], []);
    const response = await composeResumeContext({ retriever, checkpointStore: store, listPins: () => [] }, {
      sessionId: "session-missing", scope: "project:alpha",
    });
    expect(response.latestCheckpoint?.sessionId).toBe("session-a");
  });

  it("只给 sessionId 且找不到 → 没有 checkpoint，不会拿别的会话的", async () => {
    const store = await checkpointStoreWith([checkpointRecord({ sessionId: "session-a" })]);
    const { retriever } = recordingRetriever([], []);
    const response = await composeResumeContext({ retriever, checkpointStore: store, listPins: () => [] }, {
      sessionId: "session-missing",
    });
    expect(response.latestCheckpoint).toBeUndefined();
    expect(response.resolvedScope).toBeUndefined();
  });

  it("没传 scope 时由 checkpoint 补上 resolvedScope，检索随之带上这个 scope", async () => {
    const store = await checkpointStoreWith([checkpointRecord({ sessionId: "session-a", resolvedScope: "project:alpha" })]);
    const { calls, retriever } = recordingRetriever([], []);
    const out = await composeLightResumeContext({ retriever, checkpointStore: store, listPins: () => [] }, {
      sessionId: "session-a",
    });
    expect(out.resolvedScope).toBe("project:alpha");
    expect(calls.some(c => c.scopeFilter?.[0] === "project:alpha")).toBe(true);
    expect(out.text).toContain("Last session (session-a)");
  });

  it("includeLatestCheckpoint=false：库里有也不取，getLatest 一次都不调", async () => {
    const store = await checkpointStoreWith([checkpointRecord()]);
    let lookups = 0;
    const counting = { async getLatest(q?: { sessionId?: string; scope?: string }) { lookups += 1; return store.getLatest(q); } };
    const { retriever } = recordingRetriever([], []);
    const response = await composeResumeContext({ retriever, checkpointStore: counting, listPins: () => [] }, {
      sessionId: "session-a", scope: "project:alpha", includeLatestCheckpoint: false,
    });
    expect(lookups).toBe(0);
    expect(response.latestCheckpoint).toBeUndefined();
    expect(response.resolvedScope).toBe("project:alpha");
  });

  it("没有任何 checkpoint（空目录、目录里只有一个坏文件）、检索为空、没有 pin：full 与 light 都不报错", async () => {
    const dir = join(tempDir(), "session-checkpoints");
    const store = new SessionCheckpointStore(dir);
    await store.listRecent(); // 建目录
    writeFileSync(join(dir, "2026-12-01T00-00-00-000Z-broken.json"), "{not json");
    const { retriever } = recordingRetriever([], []);
    const deps = { retriever, checkpointStore: store, listPins: () => [] };

    const full = await composeResumeContext(deps, { sessionId: "session-a", scope: "project:alpha" });
    expect(full.latestCheckpoint).toBeUndefined();
    expect(full.collapsedItems).toBeUndefined();
    expect(typeof full.summary).toBe("string");

    const light = await composeLightResumeContext(deps, { sessionId: "session-a", scope: "project:alpha" });
    expect(light.text).not.toContain("Last session");
    expect(light.text).toContain("resume_context(mode='full')");
  });
});

describe("limitPerSection 的上下界", () => {
  const deps = () => ({
    retriever: recordingRetriever([], []).retriever,
    checkpointStore: { async getLatest() { return null; } },
    listPins: () => [],
  });

  it("1 与 6 可以，0、7、小数被拒", async () => {
    await expect(composeResumeContext(deps(), { limitPerSection: 1, includeLatestCheckpoint: false })).resolves.toBeDefined();
    await expect(composeResumeContext(deps(), { limitPerSection: 6, includeLatestCheckpoint: false })).resolves.toBeDefined();
    await expect(composeResumeContext(deps(), { limitPerSection: 0 })).rejects.toThrow();
    await expect(composeResumeContext(deps(), { limitPerSection: 7 })).rejects.toThrow();
    await expect(composeResumeContext(deps(), { limitPerSection: 2.5 })).rejects.toThrow();
  });

  it("limitPerSection=1 时 profile 分区仍按至少 2 条召回（Math.max(2, …)），全局那路是 min(10, 2×2)=4", async () => {
    const { calls, retriever } = recordingRetriever([], []);
    await composeResumeContext({ retriever, checkpointStore: { async getLatest() { return null; } }, listPins: () => [] }, {
      scope: "project:alpha", limitPerSection: 1, includeLatestCheckpoint: false,
    });
    const profile = calls.filter(c => c.category === "profile");
    expect(profile.find(c => c.scopeFilter)!.limit).toBe(2);
    expect(profile.find(c => !c.scopeFilter)!.limit).toBe(4);
  });
});

describe("light 模式 pin 去重", () => {
  // 与 PinAsset 真实形状一致：memoryId 在 source 下。memoryId 留空 = 不知道对应哪条记忆的 pin，只能走文本兜底。
  const pin = (summary: string, memoryId = "") => ({
    path: "/nonexistent/pin.md", id: "pin-1", type: "pinned-memory" as const, title: "Pinned note", summary, tags: [],
    createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-01T00:00:00.000Z",
    source: { memoryId, scope: "memory:agent", timestamp: 0, metadata: {} },
  });

  it("对照：100 字以内、与记忆正文相同的 pin 只出一次", async () => {
    const text = "Deploy order: run the full test suite, then push to the remote branch.";
    const out = await composeLightResumeContext({
      retriever: recordingRetriever([], [result("m1", text)]).retriever,
      checkpointStore: { async getLatest() { return null; } },
      listPins: () => [pin(text)],
    }, {});
    expect(out.text.split("Deploy order:").length - 1).toBe(1);
  });

  it("超过 100 字的 pin 与记忆正文完全相同时也应只出一次", async () => {
    // 现状：pinTexts 存 pin 全文，比对的却是 r.entry.text.toLowerCase().slice(0, 100)，两边长度不同，永远对不上。
    const text = "Deploy order for every RecallNest release: run the full bun test suite, wait for zero failures, "
      + "then push only to origin and never to upstream.";
    expect(text.length).toBeGreaterThan(100);
    const out = await composeLightResumeContext({
      retriever: recordingRetriever([], [result("m1", text)]).retriever,
      checkpointStore: { async getLatest() { return null; } },
      listPins: () => [pin(text)],
    }, {});
    expect(out.text.split("Deploy order for every").length - 1).toBe(1);
  });

  it("pin 摘要与正文对不上、但 source.memoryId 指向这条记忆：只靠 id 去重，正文不再出现", async () => {
    const text = "Deploy order: run the full test suite, then push to the remote branch.";
    const out = await composeLightResumeContext({
      retriever: recordingRetriever([], [result("m1", text)]).retriever,
      checkpointStore: { async getLatest() { return null; } },
      listPins: () => [pin("Hand-written pin summary that shares no wording with the memory", "m1")],
    }, {});
    expect(out.text).toContain("Hand-written pin summary");
    expect(out.text).not.toContain("Deploy order:");
  });

  // 两条不同记忆前 100 字相同、后面不同：pin 了一条，另一条不能被当成重复吞掉。
  const SHARED_HEAD = "Release checklist shared by both notes: run the full bun test suite, wait for zero failures and then, once green, ";
  const textA = `${SHARED_HEAD}push only to origin and never to upstream.`;
  const textB = `${SHARED_HEAD}tag the release and write the changelog entry.`;

  it("前 100 字相同的两条记忆，pin 了 A（带 source.memoryId），B 仍在 light 输出里", async () => {
    expect(SHARED_HEAD.length).toBeGreaterThanOrEqual(100);
    const pinA = {
      path: "/nonexistent/pin-a.md", id: "pin-a", type: "pinned-memory" as const, title: "Pinned A",
      summary: textA, tags: [], createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-01T00:00:00.000Z",
      source: { memoryId: "a", scope: "memory:agent", timestamp: 0, metadata: {} },
    };
    const out = await composeLightResumeContext({
      retriever: recordingRetriever([], [result("a", textA), result("b", textB)]).retriever,
      checkpointStore: { async getLatest() { return null; } },
      listPins: () => [pinA],
    }, {});
    expect(out.text).toContain("tag the release");
    expect(out.text.split("push only to origin").length - 1).toBe(1);
  });

  it("没有 memoryId 的 pin 走文本兜底时，前 100 字相同的另一条也不被吞掉", async () => {
    const out = await composeLightResumeContext({
      retriever: recordingRetriever([], [result("a", textA), result("b", textB)]).retriever,
      checkpointStore: { async getLatest() { return null; } },
      listPins: () => [pin(textA)],
    }, {});
    expect(out.text).toContain("tag the release");
    expect(out.text.split("push only to origin").length - 1).toBe(1);
  });
});
