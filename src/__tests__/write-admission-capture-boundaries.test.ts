import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { checkAdmission } from "../admission-control.js";
import { autoCapture, extractHeuristic, shouldCapture } from "../capture-heuristic.js";
import { persistMemory, type PersistMemoryDeps } from "../capture-engine.js";
import { MemoryStore } from "../store.js";

/**
 * 写入准入（admission-control.ts）与自动捕获（capture-heuristic.ts）对边界输入的处理：
 * 空文本、超长文本、只有标点或表情、中英混排。
 *
 * 已有测试覆盖了纯中文 / 纯英文的最短长度、噪声、importance 下限与限流。这里补：
 *   - 中英混排恰好在 10 单位线上下、首尾空白不计、中间空白计入；
 *   - 一个「全家福」表情由 7 个 code point 组成，按 7 单位计；
 *   - 经 persistMemory 的超长文本：4000 字收、4001 字整次抛错不落库，先折叠空白再量长度；
 *   - capture-heuristic 的显著性门槛按 UTF-16 长度计，与准入口径不一致（疑似 bug，it.failing）；
 *   - 句子按「.」切开会把版本号切断（2026-12-03 已修：句点后跟空白或到结尾才切）；
 *   - 中英混排时英文句子的最短长度门槛跟着降到 6、纠正信号吞掉下一句等现状。
 */

const dirs: string[] = [];
let originalDataDir: string | undefined;

beforeAll(() => {
  originalDataDir = process.env.RECALLNEST_DATA_DIR;
  const dataDir = mkdtempSync(join(tmpdir(), "rn-write-admit-datadir-"));
  process.env.RECALLNEST_DATA_DIR = dataDir;
  dirs.push(dataDir);
});

afterAll(() => {
  if (originalDataDir === undefined) delete process.env.RECALLNEST_DATA_DIR;
  else process.env.RECALLNEST_DATA_DIR = originalDataDir;
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function makeDeps(): { store: MemoryStore; deps: PersistMemoryDeps } {
  const dir = mkdtempSync(join(tmpdir(), "rn-write-admit-db-"));
  dirs.push(dir);
  const store = new MemoryStore({ dbPath: join(dir, "db"), vectorDim: 3 });
  return {
    store,
    deps: { store, embedder: { async embedPassage() { return [1, 0.5, 0.2]; } }, noisePrototypeBank: null },
  };
}

describe("checkAdmission：中英混排与表情的长度边界", () => {
  it("「用Bun跑步」= 2+3+2+2 = 9 被拒；多一个字母到 10 放行", () => {
    expect(checkAdmission("用Bun跑步", 0.7, "s")).toEqual({ verdict: "rejected", reason: "text_too_short" });
    expect(checkAdmission("用Bun跑步a", 0.7, "s")).toEqual({ verdict: "accepted" });
  });

  it("首尾空白先去掉再量（9 仍被拒），中间空白照算（「用 Bun 跑步」= 11 放行）", () => {
    expect(checkAdmission("   用Bun跑步   ", 0.7, "s").reason).toBe("text_too_short");
    expect(checkAdmission("用 Bun 跑步", 0.7, "s").verdict).toBe("accepted");
  });

  it("「👨‍👩‍👧‍👦」按 code point 计是 7 单位：一个不够、两个（14）就过了长度线", () => {
    const family = "👨‍👩‍👧‍👦";
    expect(checkAdmission(family, 0.7, "s").reason).toBe("text_too_short");
    expect(checkAdmission(family + family, 0.7, "s").verdict).toBe("accepted");
  });
});

describe("persistMemory：超长与空文本", () => {
  it("恰好 4000 字收下；4001 字整次抛错（schema 上限），不是 rejected 回执，库里什么都没写", async () => {
    const { store, deps } = makeDeps();
    const ok = await persistMemory(deps, { text: "x".repeat(4000), category: "entities", scope: "project:long" });
    expect(ok.disposition).toBe("stored");
    expect((await store.getById(ok.id))?.text.length).toBe(4000);

    const { store: store2, deps: deps2 } = makeDeps();
    await expect(persistMemory(deps2, { text: "y".repeat(4001), category: "entities", scope: "project:long" })).rejects.toThrow();
    expect(await store2.list(undefined, undefined, 10, 0)).toHaveLength(0);
  });

  it("先折叠空白再量上限：原文 4001 字、中间一段三个空格，折叠后 3999 字，照样收下", async () => {
    const { store, deps } = makeDeps();
    const raw = `${"a".repeat(1999)}   ${"b".repeat(1999)}`;
    expect(raw.length).toBe(4001);
    const r = await persistMemory(deps, { text: raw, category: "entities", scope: "project:long" });
    expect(r.disposition).toBe("stored");
    expect((await store.getById(r.id))?.text).toBe(`${"a".repeat(1999)} ${"b".repeat(1999)}`);
  });

  it("空串、只有空白：schema 直接抛错，不进准入、不落库", async () => {
    const { store, deps } = makeDeps();
    await expect(persistMemory(deps, { text: "", category: "entities", scope: "project:empty" })).rejects.toThrow();
    await expect(persistMemory(deps, { text: " \n\t ", category: "entities", scope: "project:empty" })).rejects.toThrow();
    expect(await store.list(undefined, undefined, 10, 0)).toHaveLength(0);
  });
});

describe("capture-heuristic：空文本、标点、表情", () => {
  it("空串与只有空白：跳过，不抛错", () => {
    expect(autoCapture("")).toEqual({ skippedSalience: true, items: [] });
    expect(autoCapture("      \n   ")).toEqual({ skippedSalience: true, items: [] });
  });

  it("24 个感叹号 / 12 个表情：过了显著性门槛，但一条也抽不出来", () => {
    expect(autoCapture("!".repeat(24))).toEqual({ skippedSalience: false, items: [] });
    expect(autoCapture("😀".repeat(12))).toEqual({ skippedSalience: false, items: [] });
  });

  it.failing("准入收得下的短中文偏好（13 字 = 26 单位），自动捕获也会去分析", () => {
    // 现状：shouldCapture 用 `text.trim().length < 20`（UTF-16 长度），20 字以下的中文一律跳过；
    // 准入那边同一句是 26 单位、放行。两处「最短长度」口径不一致。
    const text = "我不喜欢香菜，以后点餐别放";
    expect(checkAdmission(text, 0.8, "s").verdict).toBe("accepted");
    expect(shouldCapture(text)).toBe(true);
  });
});

describe("capture-heuristic：中英混排与切句", () => {
  it("中英混排时英文短句的门槛跟着降到 6：「I like tea」只在同段有中文时被抽出来", () => {
    const mixed = extractHeuristic("今天天气很好。I like tea");
    expect(mixed.map((i) => [i.text, i.category])).toEqual([["I like tea", "preferences"]]);
    expect(extractHeuristic("Nice weather today. I like tea")).toEqual([]);
  });

  it("一句同时像偏好又像纠正：先匹配到的偏好胜出（「其实」不算纠正信号）", () => {
    const items = extractHeuristic("其实我不喜欢开早会，太早了");
    expect(items).toHaveLength(1);
    expect(items[0].category).toBe("preferences");
  });

  it("纠正信号吞掉下一句，即使下一句本身是偏好信号：只出一条 cases", () => {
    const items = extractHeuristic("不对，应该是周三开会。我喜欢早上开会而不是下午");
    expect(items).toHaveLength(1);
    expect(items[0].category).toBe("cases");
    expect(items[0].text).toBe("不对，应该是周三开会. 我喜欢早上开会而不是下午");
  });

  it("决定里带版本号时，抽出来的正文保留完整版本号", () => {
    // 2026-12-03 修复前：句子按 [.!?。！？\n] 切，「1.4.4」被切成「…to 1」「4」「4 for…」，记下的决定只剩「pin bun to 1」。
    const items = extractHeuristic("I decided to pin bun to 1.4.4 for the whole team today");
    expect(items).toHaveLength(1);
    expect(items[0].text).toContain("1.4.4");
  });

  it("小数、域名、文件名里的点不切句", () => {
    expect(extractHeuristic("I decided to set the ratio to 0.75 for all new jobs").map((i) => i.text))
      .toEqual(["I decided to set the ratio to 0.75 for all new jobs"]);
    expect(extractHeuristic("We decided to deploy the api service on fly.io from now on").map((i) => i.text))
      .toEqual(["We decided to deploy the api service on fly.io from now on"]);
    expect(extractHeuristic("I decided to keep all settings in config.json for this repo").map((i) => i.text))
      .toEqual(["I decided to keep all settings in config.json for this repo"]);
  });

  it("句点后跟空白或到结尾仍是句子边界：两句照旧切成两句", () => {
    const items = extractHeuristic("I decided to use bun for tests. I prefer short commit messages always.");
    expect(items.map((i) => [i.text, i.category])).toEqual([
      ["I decided to use bun for tests", "events"],
      ["I prefer short commit messages always", "preferences"],
    ]);
  });

  it("中文句号切句行为不变", () => {
    const items = extractHeuristic("今天天气很好，适合出门。我喜欢每天早上跑步锻炼身体！明天再说");
    expect(items.map((i) => i.text)).toEqual(["我喜欢每天早上跑步锻炼身体"]);
  });

  it("句点后直接跟中文仍切句：决定与偏好各出一条", () => {
    const items = extractHeuristic("I decided to use bun for tests.我喜欢每天早上跑步锻炼身体");
    expect(items.map((i) => [i.text, i.category])).toEqual([
      ["I decided to use bun for tests", "events"],
      ["我喜欢每天早上跑步锻炼身体", "preferences"],
    ]);
  });

  it("句点后跟闭引号仍切句", () => {
    const items = extractHeuristic('We decided to use bun for tests." I prefer short commit messages always');
    expect(items.map((i) => i.category)).toEqual(["events", "preferences"]);
    expect(items[0].text).toBe("We decided to use bun for tests");
  });

  it("句点后跟右括号仍切句", () => {
    const items = extractHeuristic("(We decided to use bun for tests.) I prefer short commit messages always");
    expect(items.map((i) => i.category)).toEqual(["events", "preferences"]);
    expect(items[0].text).toBe("(We decided to use bun for tests");
  });
});
