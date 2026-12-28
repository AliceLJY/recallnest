import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { citationNotices, findCiters, findSupersededButActive, listCitableRows } from "../citation-notice.js";
import { registerCoreTools } from "../mcp-tools-core.js";
import { resetSessionWrites } from "../revision-guard.js";
import type { MemoryEntry } from "../store.js";
import { createToolHarness, type ToolHarness } from "./helpers/mcp-tool-harness.js";

/**
 * 引用提示（2b9b30a，2026-12-17）的边界与失败路径。原有用例（citation-notice.test.ts）测了单条命中、
 * 常见误报句式、超过 5 条的截断和两条 handler 主路径；这里补：多条同时命中、各种状态的条目、
 * 大小写 / 分隔符 / 空白不同的写法、key 长度门槛、开头 12 个字的判定窗口、正好 5 条与 6 条的截断边界、
 * 两种提示同时出现，以及 handler 上的 pivot scope、受管 scope、没写进去、列表读取失败。
 * 例句全是编的。
 */

interface RowExtra {
  status?: string;
  version?: number;
  scope?: string;
  /** 直接给 metadata 原文（测缺字段、坏 JSON） */
  metadata?: string;
}

/** key 传 null = metadata 里没有 canonicalKey */
function row(id8: string, key: string | null, text: string, extra: RowExtra = {}): MemoryEntry {
  return {
    id: `${id8}-0000-4000-8000-000000000000`,
    text,
    vector: [],
    category: "events",
    scope: extra.scope ?? "memory:pivot",
    importance: 0.7,
    timestamp: 1_700_000_000_000,
    metadata: extra.metadata ?? JSON.stringify({
      ...(key ? { canonicalKey: key } : {}),
      evolution: { status: extra.status ?? "active", version: extra.version ?? 1 },
    }),
  };
}

const WEEKLY = row("0a1b2c3d", "decision-newsletter-every-week", "周报每周一发，和博客同步。");
const POSTER = row("1b2c3d4e", "decision-poster-size-a3", "海报统一用 A3 竖版。");
const ids = (rows: MemoryEntry[]) => rows.map((r) => r.id.slice(0, 8));
const written = (text: string, key: string | null = "decision-newsletter-stopped") => row("ffffffff", key, text);
const stale = (text: string, rows: MemoryEntry[] = [WEEKLY, POSTER]) => ids(findSupersededButActive(written(text), rows));

describe("findSupersededButActive：多条同时命中", () => {
  it("一句话点了两条，两条都报", () => {
    expect(stale("周报停发、海报改版以后，0a1b2c3d 和 1b2c3d4e 都作废。")).toEqual(["0a1b2c3d", "1b2c3d4e"]);
  });

  it("两句各作废一条，两条都报；另一句只是提到的不报", () => {
    expect(stale("周报停发了，此前的 0a1b2c3d 作废。海报也改版，1b2c3d4e 同样被这条取代。")).toEqual(["0a1b2c3d", "1b2c3d4e"]);
    expect(stale("周报停发了，此前的 0a1b2c3d 作废。海报的尺寸照旧，仍按 1b2c3d4e 的说法。")).toEqual(["0a1b2c3d"]);
  });

  it("同一条既用 id 又用 key 点名，只报一次", () => {
    expect(stale("周报停发了，0a1b2c3d（decision-newsletter-every-week）作废。")).toEqual(["0a1b2c3d"]);
    expect(stale("周报停发了，0a1b2c3d 作废。再说一遍，decision-newsletter-every-week 已经废止。")).toEqual(["0a1b2c3d"]);
  });
});

describe("findSupersededButActive：被点名条目的状态", () => {
  const text = "周报停发了，此前的 0a1b2c3d 作废。";
  const withStatus = (status: string) => [row("0a1b2c3d", "decision-newsletter-every-week", "周报每周一发。", { status })];

  it.each(["archived", "superseded", "consolidated"])("已是 %s 的不再提", (status) => {
    expect(stale(text, withStatus(status))).toEqual([]);
  });

  it("pending_review 仍算现行，照提", () => {
    expect(stale(text, withStatus("pending_review"))).toEqual(["0a1b2c3d"]);
  });

  it("老数据没有 evolution 字段、或 metadata 不是 JSON：按现行算，照提", () => {
    expect(stale(text, [row("0a1b2c3d", null, "周报每周一发。", { metadata: "{}" })])).toEqual(["0a1b2c3d"]);
    expect(stale(text, [row("0a1b2c3d", null, "周报每周一发。", { metadata: "not json" })])).toEqual(["0a1b2c3d"]);
  });

  it("旧条开头注明已被取代 / 已过时 / 已撤销的不再提", () => {
    for (const head of ["已被取代：", "（已过时）", "此条已撤销，"]) {
      expect(stale(text, [{ ...WEEKLY, text: `${head}周报每周一发。` }])).toEqual([]);
    }
  });

  it("只看旧条开头：标记从第 13 个字起算已注明，再往后就不算", () => {
    const filler = (n: number) => "旧".repeat(n);
    expect(stale(text, [{ ...WEEKLY, text: `${filler(12)}作废，周报停发。` }])).toEqual([]);
    expect(stale(text, [{ ...WEEKLY, text: `${filler(13)}作废，周报停发。` }])).toEqual(["0a1b2c3d"]);
  });
});

describe("findSupersededButActive：写法不同", () => {
  it.each([
    ["key 大写", "周报停发，Decision-Newsletter-Every-Week 作废了。"],
    ["key 用下划线、点、冒号隔开", "周报停发，decision_newsletter.every:week 作废了。"],
    ["id 两边有空格和全角括号", "周报停发了，此前的（ 0a1b2c3d ）作废。"],
    ["id 和汉字连着写", "周报停发了，把0a1b2c3d作废。"],
    ["写的是完整 id", "周报停发了，0a1b2c3d-0000-4000-8000-000000000000 作废。"],
    ["英文 supersedes", "This note supersedes 0a1b2c3d for the weekly plan."],
    ["英文全大写 SUPERSEDED", "THIS NOTE SUPERSEDED 0a1b2c3d LAST WEEK."],
    ["方向是「它被本条取代」", "周报安排有变，0a1b2c3d 已被本条取代。"],
    ["作废的词在 id 前面", "周报从下个月起就不再发了，所以这次作废的是 0a1b2c3d 那条。"],
  ])("命中：%s", (_name, text) => {
    expect(stale(text)).toEqual(["0a1b2c3d"]);
  });

  it.each([
    ["id 前面紧跟字母", "周报停发了，x0a1b2c3d 作废。"],
    ["id 后面还有十六进制字符", "周报停发了，0a1b2c3d9 作废。"],
    ["key 中间用空格断开", "周报停发，decision newsletter every week 作废了。"],
    ["更长的 key 不按前缀算到短 key 的条目头上", "周报停发，decision-newsletter-every-week-v2 作废了。"],
    ["id 一行、作废在下一行", "周报停发了，原安排是 0a1b2c3d\n旧海报作废"],
    ["点的是自己", "周报停发了，本条 ffffffff 取代旧说法。"],
  ])("不响：%s", (_name, text) => {
    expect(stale(text)).toEqual([]);
  });

  it("key 归一后不足 14 个字符的不按 key 认（容易撞普通英文词），够 14 个才认；按 id 点名不受影响", () => {
    const short = row("2c3d4e5f", "plan-weekly-x", "周计划。");
    const enough = row("3d4e5f6a", "plan-weekly-x1", "周计划一。");
    expect("plan-weekly-x").toHaveLength(13);
    expect(stale("周计划重排，plan-weekly-x 作废了。", [short])).toEqual([]);
    expect(stale("周计划重排，plan-weekly-x1 作废了。", [enough])).toEqual(["3d4e5f6a"]);
    expect(stale("周计划重排，2c3d4e5f 作废了。", [short])).toEqual(["2c3d4e5f"]);
  });

  it("新写的这条自己没有 canonicalKey，照样检查", () => {
    expect(ids(findSupersededButActive(written("周报停发了，此前的 0a1b2c3d 作废。", null), [WEEKLY]))).toEqual(["0a1b2c3d"]);
  });

  it.each([
    ["id 开头，紧跟作废", "0a1b2c3d 作废，周报改成每月发。"],
    ["作废的词在开头附近，id 在同一小句后面", "周报停发了，作废的是 0a1b2c3d 那条。"],
    ["key 开头，紧跟作废", "decision-newsletter-every-week 作废，改成每月发。"],
  ])("新条目开头就说别的条目作废，照样点名：%s", (_name, text) => {
    expect(stale(text)).toEqual(["0a1b2c3d"]);
  });

  it.each([
    ["开头注明作废，出处在后一句", "已作废：周报每周一发。原因见 0a1b2c3d。"],
    ["开头注明作废，同一句里说并入了谁", "此条已作废：内容并入 0a1b2c3d，0a1b2c3d 取代本条。"],
    ["开头注明作废，括号里说被谁取代", "已作废（被 0a1b2c3d 取代）：周报每两周发。"],
    ["开头注明过时，后面顺带说另一条也作废了", "（已过时）当时的安排是 0a1b2c3d 作废后改发月报。"],
  ])("新条目自己是作废墓碑，不响：%s", (_name, text) => {
    expect(stale(text)).toEqual([]);
  });

  it.each([
    ["括号里写新版是谁", "已作废（新版 0a1b2c3d）：周报每两周发。"],
    ["箭头指向接替的那条", "已作废 → 0a1b2c3d。周报每两周发。"],
    ["并入直接连着写", "本条已作废并入 0a1b2c3d。"],
    ["方括号里带接替的那条", "【已作废→0a1b2c3d】周报每两周发"],
    ["空格隔开写现行是谁", "此条作废 现行 0a1b2c3d"],
  ])("新条目是墓碑，开头同一小句里写了接替它的那条，不响：%s", (_name, text) => {
    expect(stale(text)).toEqual([]);
  });

  it.each([
    ["不是过时，是整条作废", "0a1b2c3d 不是过时，是整条作废。"],
    ["不算过时，但其中一句作废", "0a1b2c3d 不算过时，但周一那句作废。"],
    ["不是推翻全部，只作废一句", "这次不是推翻 0a1b2c3d 的全部，只有周一那句作废。"],
  ])("否定和真的作废说的是同一条，照样点名：%s", (_name, text) => {
    expect(stale(text)).toEqual(["0a1b2c3d"]);
  });

  it("被点名的旧条正文是空值，不抛错", () => {
    const broken = { ...WEEKLY, text: undefined as unknown as string };
    expect(stale("周报停发了，此前的 0a1b2c3d 作废。", [broken])).toEqual(["0a1b2c3d"]);
  });

  it("同一句「不算推翻 A，但 B 作废」只点名 B", () => {
    expect(stale("这条不算推翻 0a1b2c3d，但 1b2c3d4e 作废。")).toEqual(["1b2c3d4e"]);
    // 否定的小句里另有一个真的作废词，仍然点名
    expect(stale("这条不算推翻 1b2c3d4e，但它让 0a1b2c3d 作废。")).toEqual(["0a1b2c3d"]);
  });

  it("旧条开头写的是「不作废」「没有过时」，不算已经注明", () => {
    for (const head of ["周报不作废，照常每周一发。", "周报没有作废，照常每周一发。", "这条并未过时，周报每周一发。"]) {
      expect(stale("周报停发了，此前的 0a1b2c3d 作废。", [{ ...WEEKLY, text: head }])).toEqual(["0a1b2c3d"]);
    }
  });

  it("两条现行条目用同一个 canonicalKey（在不同 scope），按 key 说它作废，两条都点名", () => {
    const pivot = row("0a1b2c3d", "decision-newsletter-every-week", "周报每周一发。", { scope: "memory:pivot" });
    const blog = row("1b2c3d4e", "decision-newsletter-every-week", "博客那边的周报每周一发。", { scope: "project:blog" });
    expect(stale("周报停发，decision-newsletter-every-week 作废了。", [pivot, blog])).toEqual(["0a1b2c3d", "1b2c3d4e"]);
  });

  it("两条现行条目的 id 前 8 位相同，按 8 位 id 说它作废，两条都点名", () => {
    const one = row("0a1b2c3d", "decision-newsletter-every-week", "周报每周一发。");
    const two = { ...row("0a1b2c3d", "decision-newsletter-monthly-too", "月报每月一号发。"), id: "0a1b2c3d-1111-4000-8000-000000000000" };
    expect(findSupersededButActive(written("周报月报都停了，0a1b2c3d 作废。"), [one, two]).map((r) => r.id)).toEqual([one.id, two.id]);
  });
});

describe("findCiters：边界", () => {
  const cite = (id8: string, key: string | null, text: string, extra: RowExtra = {}) =>
    row(id8, key, text, { scope: "project:blog", ...extra });

  it("用 key 点名也算，大小写和冒号写法都认", () => {
    const byKey = cite("11111111", "decision-blog-schedule", "博客跟着 decision-newsletter-every-week 走。");
    const byUpper = cite("22222222", "decision-blog-banner", "横幅沿用 Decision:Newsletter-Every-Week 的日期。");
    expect(ids(findCiters(WEEKLY, [WEEKLY, byKey, byUpper]))).toEqual(["11111111", "22222222"]);
  });

  it("被改写的条目 key 太短时只认 id 点名", () => {
    const revised = row("2c3d4e5f", "plan-weekly-x", "周计划。");
    const byKey = cite("11111111", "decision-blog-schedule", "博客跟着 plan-weekly-x 走。");
    const byId = cite("22222222", "decision-blog-banner", "横幅跟着 2c3d4e5f 走。");
    expect(ids(findCiters(revised, [revised, byKey, byId]))).toEqual(["22222222"]);
  });

  it("pending_review 的点名者列出，archived 的不列；没有 canonicalKey 的点名者也列出", () => {
    const pending = cite("11111111", "decision-blog-schedule", "跟着 0a1b2c3d 走。", { status: "pending_review" });
    const archived = cite("22222222", "decision-blog-banner", "跟着 0a1b2c3d 走。", { status: "archived" });
    const noKey = cite("33333333", null, "跟着 0a1b2c3d 走。");
    expect(ids(findCiters(WEEKLY, [pending, archived, noKey]))).toEqual(["11111111", "33333333"]);
  });

  it("账本 / 踩坑记录按 key 前缀排除：ledger-、case-、cases- 开头的不列，casebook-、ledgers- 这种照列", () => {
    const text = "那次改了 0a1b2c3d。";
    const rows = [
      cite("11111111", "ledger-2026-01-01-abcd", text),
      cite("22222222", "case:poster-redo-again", text),
      cite("33333333", "cases:poster-redo-again", text),
      cite("44444444", "casebook-of-poster-redo", text),
      cite("55555555", "ledgers-overview-note", text),
    ];
    expect(ids(findCiters(WEEKLY, rows))).toEqual(["44444444", "55555555"]);
  });

  it("被改写的条目正文里提到自己的 id，不把自己列进去；结果顺序跟输入一致", () => {
    const selfCiting = { ...WEEKLY, text: "周报每周一发（本条 0a1b2c3d）。" };
    const a = cite("22222222", "decision-blog-banner", "跟着 0a1b2c3d 走。");
    const b = cite("11111111", "decision-blog-schedule", "跟着 0a1b2c3d 走。");
    expect(ids(findCiters(selfCiting, [a, selfCiting, b]))).toEqual(["22222222", "11111111"]);
  });
});

describe("citationNotices：边界", () => {
  const revisedWeekly = row("0a1b2c3d", "decision-newsletter-every-week", "周报改成每月一号发。", { version: 2 });
  const citers = (n: number) =>
    Array.from({ length: n }, (_, i) => row(`5555555${i}`, `decision-citer-number-${i}`, "沿用 0a1b2c3d。", { scope: "project:blog" }));

  it("刚写的那条不在 rows 里：不提示，也不报错", () => {
    expect(citationNotices("eeeeeeee-0000-4000-8000-000000000000", [WEEKLY, POSTER])).toEqual([]);
    expect(citationNotices(WEEKLY.id, [])).toEqual([]);
  });

  it("正好 5 条点名者全列、不写总数；6 条只列前 5 条并写明共 6 条", () => {
    const [five] = citationNotices(revisedWeekly.id, [revisedWeekly, ...citers(5)]);
    expect(five).not.toContain("共");
    for (let i = 0; i < 5; i++) expect(five).toContain(`5555555${i}`);

    const [six] = citationNotices(revisedWeekly.id, [revisedWeekly, ...citers(6)]);
    expect(six).toContain("共 6 条，只列前 5 条");
    for (let i = 0; i < 5; i++) expect(six).toContain(`5555555${i}`);
    expect(six).not.toContain("55555555");
  });

  it("版本号正好是 2 就算改写；版本 1、或 metadata 里没有版本号的，不列点名者", () => {
    expect(citationNotices(revisedWeekly.id, [revisedWeekly, ...citers(1)])).toHaveLength(1);
    expect(citationNotices(WEEKLY.id, [WEEKLY, ...citers(1)])).toEqual([]);
    const noEvolution = { ...WEEKLY, metadata: JSON.stringify({ canonicalKey: "decision-newsletter-every-week" }) };
    expect(citationNotices(noEvolution.id, [noEvolution, ...citers(1)])).toEqual([]);
  });

  it("两种提示同时成立：先是「仍是现行」，再是「点名过它」", () => {
    const revised = row("0a1b2c3d", "decision-newsletter-every-week", "周报改成每月发；海报的旧尺寸 1b2c3d4e 作废。", { version: 2 });
    const notes = citationNotices(revised.id, [revised, POSTER, ...citers(1)]);
    expect(notes).toHaveLength(2);
    expect(notes[0]).toContain("仍是现行");
    expect(notes[0]).toContain("1b2c3d4e（decision-poster-size-a3）");
    expect(notes[1]).toContain("点名过它");
    expect(notes[1]).toContain("55555550（decision-citer-number-0）");
  });

  it("被点名的条目没有 canonicalKey：标签用正文前 24 个字", () => {
    const longText = "这是一条没有 key 的旧记录，正文比二十四个字长出不少，后面的不该出现在标签里。";
    const noKey = row("1b2c3d4e", null, longText);
    const [note] = citationNotices(written("海报改版，1b2c3d4e 作废。").id, [written("海报改版，1b2c3d4e 作废。"), noKey]);
    expect(note).toContain(`1b2c3d4e（${longText.slice(0, 24)}）`);
    expect(note).not.toContain(longText.slice(0, 25));
  });

  it("本会话刚写的条目被说作废，照样点名（sessionIds 只管「点名过它」那一类）", () => {
    const w = written("海报改版，1b2c3d4e 作废。");
    expect(citationNotices(w.id, [w, POSTER], new Set([POSTER.id]))).toHaveLength(1);
  });
});

describe("经真实 store_memory handler：边界与失败路径", () => {
  let h: ToolHarness;
  const savedGuard = process.env.RECALLNEST_REVISION_GUARD;
  beforeEach(() => {
    delete process.env.RECALLNEST_REVISION_GUARD;
    resetSessionWrites();
    h = createToolHarness([registerCoreTools]);
  });
  afterEach(() => {
    if (savedGuard === undefined) delete process.env.RECALLNEST_REVISION_GUARD;
    else process.env.RECALLNEST_REVISION_GUARD = savedGuard;
    resetSessionWrites();
    h.cleanup();
  });

  const store = (canonicalKey: string, text: string, scope: string, extra: Record<string, unknown> = {}) =>
    h.text("store_memory", { text, scope, canonicalKey, ...extra });
  const idOf = (receipt: string) => /Stored memory ([0-9a-f]{8})/.exec(receipt)![1];
  const seed = (id8: string, scope: string, text: string) =>
    h.store.importEntry({
      id: `${id8}-0000-4000-8000-000000000000`,
      text,
      vector: [1, 0, 0],
      category: "events",
      scope,
      importance: 0.5,
      timestamp: 1_700_000_000_000,
      metadata: "{}",
    });

  it("memory:pivot 里的条目照样检查：受管 scope 的排除是整词匹配，不会把 memory:pivot 一起排掉", async () => {
    const oldId = idOf(await store("decision:newsletter-every-week", "周报每周一发，和博客同步更新。", "memory:pivot"));
    const receipt = await store("decision:newsletter-stopped", `周报停发了，此前定的每周一发（${oldId}）作废。`, "memory:pivot");
    expect(receipt).toContain("仍是现行");
    expect(receipt).toContain(`${oldId}（decision-newsletter-every-week）`);
  }, 30_000);

  it("文件切片、账本切片、checkpoint 镜像（memory / memory:ledger / checkpoint）里的条目不点名，别的 scope 照点", async () => {
    await seed("aaaaaaa1", "memory:ledger", "账本切片：周报相关的一段。");
    await seed("aaaaaaa2", "memory", "文件切片：周报相关的一段。");
    await seed("aaaaaaa3", "checkpoint", "快照：周报相关的一段。");
    await seed("aaaaaaa4", "project:other", "普通条目：周报相关的一段。");

    expect((await listCitableRows(h.store)).map((r) => r.id.slice(0, 8))).toEqual(["aaaaaaa4"]);

    const receipt = await store(
      "decision:batch-void-old-records",
      "这批旧记录 aaaaaaa1、aaaaaaa2、aaaaaaa3、aaaaaaa4 全部作废。",
      "project:news",
    );
    expect(receipt).toContain("仍是现行");
    expect(receipt).toContain("aaaaaaa4");
    for (const managed of ["aaaaaaa1", "aaaaaaa2", "aaaaaaa3"]) {
      expect(receipt.split("仍是现行")[1]).not.toContain(managed);
    }
  }, 30_000);

  it("这次没写进去（key 冲突、判重）就不提示", async () => {
    const oldId = idOf(await store("decision:newsletter-every-week", "周报每周一发，和博客同步更新。", "project:news"));
    const text = `周报停发了，此前定的每周一发（${oldId}）作废。`;

    await store("editor-theme-choice", "User prefers dark editor themes in every tool", "project:news", { category: "preferences" });
    const conflict = await store("editor-theme-choice", text, "project:news", { category: "events" });
    expect(conflict).toContain("Disposition: conflict");
    expect(conflict).not.toContain("仍是现行");

    expect(await store("decision:newsletter-stopped", text, "project:blog")).toContain("仍是现行");
    const again = await store("decision:newsletter-stopped", text, "project:blog");
    expect(again).toContain("Disposition: deduped");
    expect(again).not.toContain("仍是现行");
  }, 30_000);

  it("读条目列表出错：记忆照常写入、回执不带提示、工具不报错", async () => {
    const oldId = idOf(await store("decision:newsletter-every-week", "周报每周一发，和博客同步更新。", "project:news"));
    const realList = h.store.list.bind(h.store);
    // 只让引用提示那一次全表读取（limit 100000）失败，别的读取照常
    h.store.list = (async (...args: Parameters<typeof realList>) => {
      if (args[2] === 100_000) throw new Error("synthetic list failure");
      return realList(...args);
    }) as typeof h.store.list;

    const result = await h.call("store_memory", {
      text: `周报停发了，此前定的每周一发（${oldId}）作废。`,
      scope: "project:blog",
      canonicalKey: "decision:newsletter-stopped",
    });
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain("Disposition: stored");
    expect(result.content[0].text).not.toContain("仍是现行");
    expect(await h.rowCount("project:blog")).toBe(1);
  }, 30_000);

  it("关掉开关：说旧条作废也不提示", async () => {
    const oldId = idOf(await store("decision:newsletter-every-week", "周报每周一发，和博客同步更新。", "project:news"));
    process.env.RECALLNEST_REVISION_GUARD = "off";
    const receipt = await store("decision:newsletter-stopped", `周报停发了，此前定的每周一发（${oldId}）作废。`, "project:blog");
    expect(receipt).toContain("Disposition: stored");
    expect(receipt).not.toContain("仍是现行");
  }, 30_000);
});
