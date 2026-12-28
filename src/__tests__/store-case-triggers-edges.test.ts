import { afterEach, describe, expect, it } from "bun:test";

import { persistCaseMemory, type PersistMemoryDeps } from "../capture-engine.js";
import { registerAdvancedTools } from "../mcp-tools-advanced.js";
import { registerCoreTools } from "../mcp-tools-core.js";
import { buildStructuredWriteHttpResponse } from "../store-receipts.js";
import { createToolHarness, fakeEmbedder, memoryAuditLogger, type ToolHarness } from "./helpers/mcp-tool-harness.js";

/**
 * store_case 收 triggers（ecac2b3，2026-12-12）的边界与失败路径。原有用例测了：带 2 条正常 triggers 写入、
 * 判重后补挂、pivot 提醒、key 冲突。这里补：空数组 / 重复 / 清洗后太短 / 正好 6 条 / 正好 200 字、
 * 被 schema 拒掉的输入（7 条、201 字、1 个字、不是字符串、不是数组）、HTTP 入口与 MCP 入口对同一份输入
 * 结果是否一致、再存一次时侧表是替换还是保留、侧表或 metadata 回填写失败时回执报的数。
 *
 * 每条都拿「回执 / 响应体报的条数」对「侧表里实际的行数」。真实临时 LanceDB + 本地假向量，不联网。
 * HTTP 入口：handleCase 的全部逻辑就是 persistCaseMemory(defaultStoreDeps(), body) 加
 * buildStructuredWriteHttpResponse（http-write-receipts.test.ts 里有源码守卫），这里用同一组依赖直接调这两步。
 */

const harnesses: ToolHarness[] = [];
function harness(): ToolHarness {
  const h = createToolHarness([registerCoreTools, registerAdvancedTools]);
  harnesses.push(h);
  return h;
}
afterEach(() => {
  while (harnesses.length > 0) harnesses.pop()!.cleanup();
});

const SCOPE = "project:case-trigger-edges";
const CASE = {
  title: "Sparse startup context cleanup",
  problem: "resume_context returned noisy transcript fragments instead of a clean handoff",
  solutionSteps: ["Filter low-signal transcript fragments from stable recall"],
  scope: SCOPE,
};
const TWO = ["开局带出来的全是碎片怎么办", "接续上下文太吵那次"];

/** 与 api-server.ts 的 defaultStoreDeps() 同一组依赖，指到 harness 的临时库上 */
function httpDeps(h: ToolHarness, overrides: Partial<PersistMemoryDeps> = {}): PersistMemoryDeps {
  return {
    store: h.store,
    embedder: fakeEmbedder,
    conflictStore: h.conflictStore,
    auditLogger: memoryAuditLogger(),
    triggerStore: h.triggerStore,
    embedQueryBatch: (texts: string[]) => fakeEmbedder.embedBatchQuery(texts),
    ...overrides,
  };
}

async function httpCase(h: ToolHarness, body: unknown, overrides: Partial<PersistMemoryDeps> = {}) {
  return buildStructuredWriteHttpResponse(await persistCaseMemory(httpDeps(h, overrides), body));
}

async function onlyRow(h: ToolHarness, scope = SCOPE) {
  const rows = await h.store.list([scope], undefined, 200, 0, "exact");
  expect(rows).toHaveLength(1);
  return rows[0];
}

const parseMeta = (metadata: string | undefined): Record<string, unknown> => JSON.parse(metadata ?? "{}") as Record<string, unknown>;
const metaTriggers = (metadata: string | undefined): unknown => parseMeta(metadata).triggers;
const triggerLine = (receipt: string): string | undefined => receipt.split("\n").find((l) => l.startsWith("Triggers:"));

describe("store_case triggers：清洗后的条数，回执、侧表、metadata 三处一致", () => {
  const LONG_200 = "长".repeat(200);
  const SIX = ["问法一号", "问法二号", "问法三号", "问法四号", "问法五号", "问法六号"];

  it.each([
    {
      name: "重复的只留一条：尾部标点、首尾空白、英文大小写不同都算同一句",
      triggers: ["接续太吵那次", "接续太吵那次。", "  接续太吵那次  ", "Resume Noise", "resume noise", "另一个问法"],
      kept: ["接续太吵那次", "Resume Noise", "另一个问法"],
      line: "Triggers: 3 (of 6 given; blank, over-length or repeated ones are dropped)",
    },
    { name: "正好 6 条全收", triggers: SIX, kept: SIX, line: "Triggers: 6" },
    { name: "正好 200 个字的收", triggers: [LONG_200], kept: [LONG_200], line: "Triggers: 1" },
    {
      name: "中间的连续空白和换行压成一个空格",
      triggers: ["那次   接续 \n 太吵怎么办", "another   one  here"],
      kept: ["那次 接续 太吵怎么办", "another one here"],
      line: "Triggers: 2",
    },
  ])("$name", async ({ triggers, kept, line }) => {
    const h = harness();
    const receipt = await h.text("store_case", { ...CASE, triggers });
    const row = await onlyRow(h);

    expect(receipt.split("\n")).toContain("Disposition: stored");
    expect(triggerLine(receipt)).toBe(line);
    expect(await h.triggerStore.countForMemory(row.id)).toBe(kept.length);
    expect(await h.triggerStore.stats([SCOPE])).toEqual({ rows: kept.length, memories: 1 });
    expect(metaTriggers(row.metadata)).toEqual(kept);
  }, 30_000);

  it("空数组：case 照存，回执没有 Triggers 行，侧表没有行，metadata 里不出现 triggers 键", async () => {
    const h = harness();
    const receipt = await h.text("store_case", { ...CASE, triggers: [] });
    const row = await onlyRow(h);

    expect(receipt.split("\n")).toContain("Disposition: stored");
    expect(triggerLine(receipt)).toBeUndefined();
    expect(await h.triggerStore.countForMemory(row.id)).toBe(0);
    expect("triggers" in parseMeta(row.metadata)).toBe(false);
  }, 30_000);

  it("清洗后不足 2 个字的那条被丢掉：case 照存，回执写明 0 条挂上、点出是哪条记忆", async () => {
    const h = harness();
    const receipt = await h.text("store_case", { ...CASE, triggers: ["好。"] });
    const row = await onlyRow(h);

    expect(triggerLine(receipt)).toBe(`Triggers: 0 of 1 written (none attached to memory ${row.id.slice(0, 8)})`);
    expect(await h.triggerStore.countForMemory(row.id)).toBe(0);
    expect(metaTriggers(row.metadata)).toBeUndefined();
  }, 30_000);

  it("pivot：triggers 给了空数组等于没给，照样提醒；给了但全被丢掉，报 0 条、不重复提醒", async () => {
    const h = harness();
    const REMINDER = "pivot 记忆缺 triggers";
    const empty = await h.text("store_case", { ...CASE, scope: "memory:pivot", triggers: [] });
    expect(empty).toContain(REMINDER);
    expect(triggerLine(empty)).toBeUndefined();

    const dropped = await h.text("store_case", { ...CASE, title: "Another pivot case", scope: "memory:pivot", triggers: ["好。"] });
    expect(triggerLine(dropped)).toContain("Triggers: 0 of 1 written");
    expect(dropped).not.toContain(REMINDER);
  }, 30_000);

  it("带不带 triggers，同一条 case 的 anchor 不变", async () => {
    const h = harness();
    await h.text("store_case", { ...CASE, scope: "project:case-anchor-bare" });
    await h.text("store_case", { ...CASE, scope: "project:case-anchor-triggers", triggers: TWO });
    const bare = parseMeta((await onlyRow(h, "project:case-anchor-bare")).metadata);
    const withTriggers = parseMeta((await onlyRow(h, "project:case-anchor-triggers")).metadata);
    expect(withTriggers.anchor).toEqual(bare.anchor);
  }, 30_000);
});

describe("store_case triggers：不合 schema 的输入整条拒掉，主表和侧表都不落东西", () => {
  const BAD: Array<[string, unknown]> = [
    ["7 条（上限 6）", ["问法一号", "问法二号", "问法三号", "问法四号", "问法五号", "问法六号", "问法七号"]],
    ["有一条 201 个字（上限 200）", ["正常的一句问法", "长".repeat(201)]],
    ["有一条只有 1 个字（下限 2）", ["正常的一句问法", "a"]],
    ["元素是数字", [123, "正常的一句问法"]],
    ["元素是 null", [null, "正常的一句问法"]],
    ["元素是对象", [{ text: "正常的一句问法" }]],
    ["不是数组，是一句话", "正常的一句问法"],
  ];

  it.each(BAD)("MCP 入口：%s", async (_name, triggers) => {
    const h = harness();
    const result = await h.call("store_case", { ...CASE, triggers });
    expect(result.isError).toBe(true);
    expect(await h.rowCount(SCOPE)).toBe(0);
    expect(await h.triggerStore.stats([SCOPE])).toEqual({ rows: 0, memories: 0 });
  }, 30_000);

  it.each(BAD)("HTTP 入口：%s", async (_name, triggers) => {
    const h = harness();
    await expect(httpCase(h, { ...CASE, triggers })).rejects.toThrow();
    expect(await h.rowCount(SCOPE)).toBe(0);
    expect(await h.triggerStore.stats([SCOPE])).toEqual({ rows: 0, memories: 0 });
  }, 30_000);

  // 这个 harness 里，超过 6 条或单条过短的 triggers 会被 runToolSafely 归成 internal_error / app（分类正则不认
  // zod 4 的「Too big / Too small」）。生产走不到这一步：2026-12-28 起真实的 MCP server 验过，这三种输入都在
  // 进 handler 之前被 SDK 拦下，回的是「MCP error -32602: Input validation error … Too big / Too small /
  // Invalid input」；HTTP 入口不经过这个分类。所以没改分类正则。
});

describe("store_case triggers：HTTP 入口与 MCP 入口对同一份输入结果一致", () => {
  it.each([
    ["不带 triggers", undefined],
    ["两条正常的", TWO],
    ["有重复、有清洗后太短的", ["接续太吵那次", "接续太吵那次。", "好。", "Resume Noise", "resume noise"]],
    ["全被丢掉", ["好。", "行！"]],
  ])("%s", async (_name, triggers) => {
    const input = triggers === undefined ? CASE : { ...CASE, triggers };
    const mcp = harness();
    const http = harness();

    const receipt = await mcp.text("store_case", input);
    const response = await httpCase(http, input);
    const mcpRow = await onlyRow(mcp);
    const httpRow = await onlyRow(http);

    const mcpWritten = await mcp.triggerStore.countForMemory(mcpRow.id);
    const httpWritten = await http.triggerStore.countForMemory(httpRow.id);
    // 两个入口写进侧表的条数相同，各自报的数也就是侧表里的数
    expect(httpWritten).toBe(mcpWritten);
    expect(response.body.triggersWritten).toBe(httpWritten);
    const line = triggerLine(receipt);
    if (triggers === undefined) expect(line).toBeUndefined();
    else expect(Number(/^Triggers: (\d+)/.exec(line!)![1])).toBe(mcpWritten);

    expect(response.status).toBe(201);
    expect(response.body.stored).toBe(true);
    expect(metaTriggers(httpRow.metadata)).toEqual(metaTriggers(mcpRow.metadata));
    expect(parseMeta(httpRow.metadata).canonicalKey).toBe(parseMeta(mcpRow.metadata).canonicalKey);
    expect(httpRow.text).toBe(mcpRow.text);
  }, 30_000);

  it("HTTP：判重的再存一次是 200 stored:false，但 triggers 挂到了原来那行上，triggersWritten 如实报 2", async () => {
    const h = harness();
    const first = await httpCase(h, CASE);
    expect(first.status).toBe(201);
    expect(first.body.triggersWritten).toBe(0);

    const second = await httpCase(h, { ...CASE, triggers: TWO });
    const row = await onlyRow(h);
    expect(second.status).toBe(200);
    expect(second.body.stored).toBe(false);
    expect(second.body.disposition).toBe("deduped");
    expect(second.body.id).toBe(row.id);
    expect(second.body.triggersWritten).toBe(2);
    expect(await h.triggerStore.countForMemory(row.id)).toBe(2);
    expect(metaTriggers(row.metadata)).toEqual(TWO);
  }, 30_000);

  it("HTTP：key 冲突是 200 stored:false、triggersWritten 0，原来那行已有的 triggers 原样不动", async () => {
    const h = harness();
    const existingTriggers = ["编辑器主题定的是哪个", "深色还是浅色那次"];
    await h.text("store_memory", {
      text: "User prefers dark editor themes in every tool",
      category: "preferences",
      scope: SCOPE,
      canonicalKey: "editor-theme",
      triggers: existingTriggers,
    });
    const existing = await onlyRow(h);
    expect(await h.triggerStore.countForMemory(existing.id)).toBe(2);

    const response = await httpCase(h, { ...CASE, canonicalKey: "editor-theme", triggers: ["这条不该挂上去"] });
    expect(response.status).toBe(200);
    expect(response.body.stored).toBe(false);
    expect(response.body.disposition).toBe("conflict");
    expect(response.body.triggersWritten).toBe(0);
    expect(await h.rowCount(SCOPE)).toBe(1);
    expect(await h.triggerStore.countForMemory(existing.id)).toBe(2);
    expect(await h.triggerStore.stats([SCOPE])).toEqual({ rows: 2, memories: 1 });
    expect(metaTriggers((await onlyRow(h)).metadata)).toEqual(existingTriggers);
  }, 30_000);
});

describe("store_case triggers：同一条 case 再存一次", () => {
  it("带另一组 triggers 再存：侧表是整组替换，不是越攒越多；metadata 副本跟着换", async () => {
    const h = harness();
    await h.text("store_case", { ...CASE, triggers: ["问法一号", "问法二号", "问法三号"] });
    const row = await onlyRow(h);
    expect(await h.triggerStore.countForMemory(row.id)).toBe(3);

    const again = await h.text("store_case", { ...CASE, triggers: ["只留这一句问法"] });
    expect(again.split("\n")).toContain("Disposition: deduped");
    expect(triggerLine(again)).toBe("Triggers: 1");
    expect(await h.triggerStore.countForMemory(row.id)).toBe(1);
    expect(await h.triggerStore.stats([SCOPE])).toEqual({ rows: 1, memories: 1 });
    expect(metaTriggers((await onlyRow(h)).metadata)).toEqual(["只留这一句问法"]);
  }, 30_000);

  it.each([
    ["不带 triggers", {}],
    ["triggers 给空数组", { triggers: [] }],
    ["triggers 清洗后一条不剩", { triggers: ["好。"] }],
  ])("%s 再存：已经挂上的 triggers 保留，不会被清空", async (_name, extra) => {
    const h = harness();
    await h.text("store_case", { ...CASE, triggers: TWO });
    const row = await onlyRow(h);

    const again = await h.text("store_case", { ...CASE, ...extra });
    expect(again.split("\n")).toContain("Disposition: deduped");
    expect(await h.triggerStore.countForMemory(row.id)).toBe(2);
    expect(metaTriggers((await onlyRow(h)).metadata)).toEqual(TWO);
  }, 30_000);

  it("pivot case 已经挂了 triggers，之后不带 triggers 再存一次，回执不再提醒「缺 triggers」；从没挂过的照旧提醒", async () => {
    const h = harness();
    const pivot = { ...CASE, scope: "memory:pivot" };
    await h.text("store_case", { ...pivot, triggers: TWO });
    const again = await h.text("store_case", pivot);
    expect(again.split("\n")).toContain("Disposition: deduped");
    expect(again).not.toContain("缺 triggers");

    const bare = { ...pivot, title: "另一条从没挂过问法的 case", canonicalKey: "case:never-had-triggers-attached" };
    expect(await h.text("store_case", bare)).toContain("缺 triggers");
    expect(await h.text("store_case", bare)).toContain("缺 triggers");
  }, 30_000);
});

describe("store_case triggers：侧表或回填写失败时，回执报的是侧表里实际的条数", () => {
  it("侧表写入抛错：case 照存，回执报 0 条并点出记忆 id，侧表没有行，metadata 里的文本副本还在", async () => {
    const h = harness();
    h.triggerStore.upsertForMemory = async () => {
      throw new Error("synthetic trigger table failure");
    };
    const result = await h.call("store_case", { ...CASE, triggers: TWO });
    const row = await onlyRow(h);

    expect(result.isError).toBeUndefined();
    const receipt = result.content[0].text;
    expect(receipt.split("\n")).toContain("Disposition: stored");
    expect(triggerLine(receipt)).toBe(`Triggers: 0 of 2 written (none attached to memory ${row.id.slice(0, 8)})`);
    expect(await h.triggerStore.stats([SCOPE])).toEqual({ rows: 0, memories: 0 });
    expect(metaTriggers(row.metadata)).toEqual(TWO);
  }, 30_000);

  it("嵌入返回的向量条数对不上：一条都不写，HTTP 响应体报 0，case 仍是 201", async () => {
    const h = harness();
    const response = await httpCase(h, { ...CASE, triggers: TWO }, { embedQueryBatch: async () => [[1, 0, 0]] });
    const row = await onlyRow(h);

    expect(response.status).toBe(201);
    expect(response.body.triggersWritten).toBe(0);
    expect(await h.triggerStore.countForMemory(row.id)).toBe(0);
  }, 30_000);

  it("没给 embedQueryBatch：退回用 embedPassage 逐条嵌入，照样写进侧表", async () => {
    const h = harness();
    const response = await httpCase(h, { ...CASE, triggers: TWO }, { embedQueryBatch: undefined });
    const row = await onlyRow(h);

    expect(response.body.triggersWritten).toBe(2);
    expect(await h.triggerStore.countForMemory(row.id)).toBe(2);
  }, 30_000);

  it("判重补挂时侧表写成了、metadata 回填失败：报的仍是侧表里的 2 条", async () => {
    const h = harness();
    await httpCase(h, CASE);
    const row = await onlyRow(h);
    const store = Object.create(h.store) as typeof h.store;
    store.update = async () => {
      throw new Error("synthetic metadata backfill failure");
    };

    const response = await httpCase(h, { ...CASE, triggers: TWO }, { store });
    expect(response.body.disposition).toBe("deduped");
    expect(response.body.triggersWritten).toBe(2);
    expect(await h.triggerStore.countForMemory(row.id)).toBe(2);
    // 回填没成，metadata 里就没有文本副本
    expect(metaTriggers((await onlyRow(h)).metadata)).toBeUndefined();
  }, 30_000);
});
