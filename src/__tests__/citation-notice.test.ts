import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { citationNotices, findCiters, findSupersededButActive } from "../citation-notice.js";
import { registerCoreTools } from "../mcp-tools-core.js";
import { resetSessionWrites } from "../revision-guard.js";
import type { MemoryEntry } from "../store.js";
import { createToolHarness, type ToolHarness } from "./helpers/mcp-tool-harness.js";

/** 句式取自真实记录里的命中与误报（2026-12-17 全库重放），内容换成编的；本仓公开，原文不进仓。 */

function row(id: string, key: string, text: string, extra: { status?: string; version?: number; scope?: string } = {}): MemoryEntry {
  return {
    id: `${id}-0000-4000-8000-000000000000`,
    text,
    vector: [],
    category: "events",
    scope: extra.scope ?? "memory:pivot",
    importance: 0.7,
    timestamp: 1_700_000_000_000,
    metadata: JSON.stringify({
      canonicalKey: key,
      evolution: { status: extra.status ?? "active", version: extra.version ?? 1 },
    }),
  };
}

const OLD = row("0a1b2c3d", "decision-newsletter-every-week", "周报每周一发，和博客同步。");
const ids = (rows: MemoryEntry[]) => rows.map((r) => r.id.slice(0, 8));
const stale = (text: string, old: MemoryEntry = OLD, key = "decision-newsletter-stopped") =>
  ids(findSupersededButActive(row("ffffffff", key, text), [old]));

describe("findSupersededButActive", () => {
  it.each([
    ["括号里的 id 后面跟作废", "周报停发了。此前定的「每周一发」（记忆 0a1b2c3d）作废；博客照旧。"],
    ["取代在前", "这条取代上个月「每周一发」（0a1b2c3d）的默认安排。"],
    ["只推翻一半", "它推翻「每周一发」（0a1b2c3d）剩下的那一半；月报（9f9f9f9f）不在此列。"],
    ["用 key 点名，冒号写法", "周报停发，decision:newsletter-every-week 作废。"],
  ])("命中：%s", (_name, text) => {
    expect(stale(text)).toEqual(["0a1b2c3d"]);
  });

  it.each([
    ["推翻条件的套话", "做法见 0a1b2c3d 的旧安排。要推翻它必须拿出三个月的数据（对照 0a1b2c3d）。"],
    ["不算推翻", "和旧决定（0a1b2c3d）的关系：那条管周报，不算推翻。"],
    ["见 X 是出处", "外框那版作废，见 0a1b2c3d。"],
    ["方向相反：本条被它取代", "这个想法当天就被 0a1b2c3d 取代。"],
    ["作废在另一句", "旧海报作废。周报安排在 0a1b2c3d。"],
    ["没有作废类的词", "周报安排沿用 0a1b2c3d。"],
    ["本条自己是作废墓碑", "此条已作废：内容并入 0a1b2c3d，0a1b2c3d 取代本条。"],
  ])("不响：%s", (_name, text) => {
    expect(stale(text)).toEqual([]);
  });

  it("旧条已经不是现行、或开头已写明作废，就不再提", () => {
    const text = "「每周一发」（0a1b2c3d）作废。";
    expect(stale(text, { ...OLD, metadata: row("0a1b2c3d", "k", "", { status: "superseded" }).metadata })).toEqual([]);
    expect(stale(text, { ...OLD, text: "已作废：周报停发。" })).toEqual([]);
    // 正文里提到别的东西停用，不等于它自己标了作废
    expect(stale(text, { ...OLD, text: "旧的群发平台停用以后，周报改成每周一发。旧接口也作废了。" })).toEqual(["0a1b2c3d"]);
  });

  it("账本和踩坑记录写的是历史，不提", () => {
    const text = "第一稿作废（0a1b2c3d）。";
    expect(stale(text, OLD, "ledger-2026-01-01-abcd")).toEqual([]);
    expect(stale(text, OLD, "case:poster-redo")).toEqual([]);
  });
});

describe("findCiters", () => {
  const citer = row("11111111", "decision-blog-schedule", "博客跟着周报走（0a1b2c3d）。", { scope: "project:blog" });
  it("列出点名过它的现行条目，跨 scope 也算", () => {
    expect(ids(findCiters(OLD, [OLD, citer]))).toEqual(["11111111"]);
  });
  it("账本、已退场的、本会话刚写的不列", () => {
    const ledger = row("22222222", "ledger-2026-01-01", "改了 0a1b2c3d。");
    const retired = row("33333333", "decision-old-blog", "跟着 0a1b2c3d 走。", { status: "superseded" });
    expect(findCiters(OLD, [OLD, ledger, retired, citer], new Set([citer.id]))).toEqual([]);
  });
  it("8 位 id 要整段匹配，长哈希里的片段不算", () => {
    expect(findCiters(OLD, [row("44444444", "commit-note-for-blog", "提交 0a1b2c3d9e8f7a6b。")])).toEqual([]);
  });
  it("首次写入不列，改写才列；超过 5 条说明总数", () => {
    const many = Array.from({ length: 7 }, (_, i) => row(`5555555${i}`, `decision-citer-number-${i}`, "沿用 0a1b2c3d。"));
    expect(citationNotices(OLD.id, [OLD, ...many])).toEqual([]);
    const revised = { ...OLD, metadata: row("0a1b2c3d", "decision-newsletter-every-week", "", { version: 2 }).metadata };
    const [note] = citationNotices(revised.id, [revised, ...many]);
    expect(note).toContain("共 7 条，只列前 5 条");
  });
});

describe("经真实 store_memory handler", () => {
  let h: ToolHarness;
  const saved = process.env.RECALLNEST_REVISION_GUARD;
  beforeEach(() => {
    resetSessionWrites();
    h = createToolHarness([registerCoreTools]);
  });
  afterEach(async () => {
    if (saved === undefined) delete process.env.RECALLNEST_REVISION_GUARD;
    else process.env.RECALLNEST_REVISION_GUARD = saved;
    resetSessionWrites();
    await h.cleanup();
  });
  const store = (canonicalKey: string, text: string, scope = "project:news") =>
    h.text("store_memory", { text, scope, canonicalKey });
  const idOf = (receipt: string) => /Stored memory ([0-9a-f]{8})/.exec(receipt)![1];

  it("说旧条作废却没改它 → 点名；改掉旧条之后不再提", async () => {
    const oldId = idOf(await store("decision:newsletter-every-week", "周报每周一发，和博客同步更新。"));
    const receipt = await store("decision:newsletter-stopped", `周报停发了，此前定的每周一发（${oldId}）作废。`, "project:blog");
    expect(receipt).toContain("仍是现行");
    expect(receipt).toContain(oldId);

    await store("decision:newsletter-every-week", "已作废：周报停发，不要再排进日程。");
    const again = await store("decision:newsletter-stopped", `周报停发了，每周一发（${oldId}）作废，博客照旧。`, "project:blog");
    expect(again).not.toContain("仍是现行");
  }, 30_000);

  it("改写旧条 → 列出点名过它的现行条目；关掉开关就不提", async () => {
    const oldId = idOf(await store("decision:newsletter-every-week", "周报每周一发，和博客同步更新。"));
    const citerId = idOf(await store("decision:blog-schedule-follows", `博客的发布日跟着周报走（${oldId}）。`, "project:blog"));
    resetSessionWrites(); // 换一个会话来改
    const receipt = await store("decision:newsletter-every-week", "周报改成每月一号发，不再每周发。");
    expect(receipt).toContain("点名过它");
    expect(receipt).toContain(citerId);

    resetSessionWrites();
    process.env.RECALLNEST_REVISION_GUARD = "off";
    expect(await store("decision:newsletter-every-week", "周报改成每季度发一次，时间另定。")).not.toContain("点名过它");
  }, 30_000);
});
