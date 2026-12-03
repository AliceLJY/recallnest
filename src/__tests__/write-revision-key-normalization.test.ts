import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { persistMemory, type PersistMemoryDeps } from "../capture-engine.js";
import { ConflictCandidateStore } from "../conflict-store.js";
import { extractCanonicalKey } from "../memory-boundaries.js";
import { isActiveMemory, parseEvolution } from "../memory-evolution.js";
import { MemoryStore, deterministicId, type MemoryEntry } from "../store.js";

/**
 * 写入侧：显式 canonicalKey 的修订路径在 key 只差大小写 / 空白 / 标点时的行为，以及 key 归一化的边界。
 *
 * 已有测试（preference-same-key-revision / same-key-write-scope）钉的是「同一个 key 字面量」的修订与 scope 隔离；
 * 这里补「调用方每次写的 key 字面量不同、归一化后相同」这一侧，并且两条路都走：
 *   - preferences：persistMemory 里的 resolveSameKeyRevision → revisionTarget；
 *   - profile（latest-wins 的非偏好类别）：writeDurableEntry 自己的 findCanonicalMatches。
 *
 * 临时目录里的真实 LanceDB + 假嵌入器，不碰真实数据目录，不联网，不调模型。
 * `it.failing` 是仓库现有写法（见 derived-memory-isolation.test.ts）：写的是「应当」成立的性质，
 * 现状按预期失败；修好之后会转红，提醒把它改成普通 it。对应的疑似 bug 在 PR 说明里单列。
 */

const SCOPE = "project:write-revision";
const dirs: string[] = [];
let originalDataDir: string | undefined;

beforeAll(() => {
  originalDataDir = process.env.RECALLNEST_DATA_DIR;
  const dataDir = mkdtempSync(join(tmpdir(), "rn-write-rev-datadir-"));
  process.env.RECALLNEST_DATA_DIR = dataDir;
  dirs.push(dataDir);
});

afterAll(() => {
  if (originalDataDir === undefined) delete process.env.RECALLNEST_DATA_DIR;
  else process.env.RECALLNEST_DATA_DIR = originalDataDir;
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function makeDeps(): { store: MemoryStore; deps: PersistMemoryDeps } {
  const dir = mkdtempSync(join(tmpdir(), "rn-write-rev-db-"));
  dirs.push(dir);
  const store = new MemoryStore({ dbPath: join(dir, "db"), vectorDim: 3 });
  const deps: PersistMemoryDeps = {
    store,
    // 向量随正文变：避免偏好判重（Tier 3.6）把不同正文当成近重复吞掉，这里只测 key 那条路
    embedder: { async embedPassage(text: string) { return [1, (text.length % 7) + 1, (text.charCodeAt(0) % 5) + 0.5]; } },
    noisePrototypeBank: null,
    conflictStore: new ConflictCandidateStore(join(dir, "conflicts")),
  };
  return { store, deps };
}

async function rows(store: MemoryStore): Promise<MemoryEntry[]> {
  return store.list(undefined, undefined, 200, 0);
}

function active(list: MemoryEntry[]): MemoryEntry[] {
  return list.filter((r) => isActiveMemory(r.metadata));
}

describe("显式 key 只差大小写 / 空白 / 标点：同一条记忆的修订", () => {
  for (const category of ["preferences", "profile"] as const) {
    it(`${category}：四种写法的 key 落到同一行，新版唯一生效，旧版三条都留作历史`, async () => {
      const { store, deps } = makeDeps();
      const writes = [
        { key: "Home City", text: "I live in Osaka near the castle park" },
        { key: "  home   city ", text: "I live in Kyoto near the old river" },
        { key: "HOME.CITY", text: "I live in Nara next to the deer park" },
        { key: "home_city", text: "I live in Kobe close to the harbour" },
      ];
      const dispositions: string[] = [];
      for (const w of writes) {
        const r = await persistMemory(deps, { text: w.text, category, scope: SCOPE, canonicalKey: w.key });
        dispositions.push(r.disposition);
      }
      expect(dispositions).toEqual(["stored", "updated", "updated", "updated"]);

      const all = await rows(store);
      const live = active(all);
      expect(live).toHaveLength(1);
      expect(live[0].id).toBe(deterministicId(SCOPE, "home-city"));
      expect(live[0].text).toBe("I live in Kobe close to the harbour");
      expect(extractCanonicalKey(live[0].metadata)).toBe("home-city");
      expect(parseEvolution(live[0].metadata, live[0].timestamp).version).toBe(4);

      const history = all.filter((r) => !isActiveMemory(r.metadata));
      expect(history.map((r) => r.text).sort()).toEqual([
        "I live in Kyoto near the old river",
        "I live in Nara next to the deer park",
        "I live in Osaka near the castle park",
      ]);
      for (const h of history) {
        expect(extractCanonicalKey(h.metadata)).toBe("home-city");
        expect(parseEvolution(h.metadata, h.timestamp).status).toBe("superseded");
      }
    });
  }

  it("key 换了写法、正文只差大小写与空白：deduped，行与版本链逐字不变", async () => {
    const { store, deps } = makeDeps();
    const first = await persistMemory(deps, {
      text: "I live in Osaka near the castle park", category: "profile", scope: SCOPE, canonicalKey: "Home City",
    });
    const before = await rows(store);
    const again = await persistMemory(deps, {
      text: "  i LIVE in osaka   near the castle PARK ", category: "profile", scope: SCOPE, canonicalKey: "home-city",
    });
    expect(again.disposition).toBe("deduped");
    expect(again.id).toBe(first.id);
    const after = await rows(store);
    expect(after).toHaveLength(before.length);
    expect(after[0].text).toBe("I live in Osaka near the castle park");
    expect(after[0].metadata).toBe(before[0].metadata);
  });

  it("key 只有空白：整次写入被 schema 拒绝（抛错），不当成「没传 key」，库里一行都没有", async () => {
    const { store, deps } = makeDeps();
    await expect(persistMemory(deps, {
      text: "I live in Osaka near the castle park", category: "profile", scope: SCOPE, canonicalKey: "   ",
    })).rejects.toThrow();
    expect(await rows(store)).toHaveLength(0);
  });

  it("同 scope 同 key、换类别（profile → entities）：进冲突，profile 那一行不被改写", async () => {
    const { store, deps } = makeDeps();
    await persistMemory(deps, { text: "I live in Osaka near the castle park", category: "profile", scope: SCOPE, canonicalKey: "Home City" });
    const before = await rows(store);
    const r = await persistMemory(deps, { text: "Osaka castle park apartment block", category: "entities", scope: SCOPE, canonicalKey: "HOME_CITY" });
    expect(r.disposition).toBe("conflict");
    expect(r.conflictId).toBeTruthy();
    const after = await rows(store);
    expect(after).toHaveLength(1);
    expect(after[0].text).toBe(before[0].text);
    expect(after[0].category).toBe("profile");
    expect(after[0].metadata).toBe(before[0].metadata);
  });
});

describe("显式 key 的归一化边界（疑似 bug，按仓库惯例用 it.failing 写应当成立的性质）", () => {
  it.failing("只差假名的两个显式 key（food:すし / food:ラーメン）是两条偏好，后写的不覆盖先写的", async () => {
    // 现状：normalizeCanonicalKey 只保留 [a-z0-9 汉字]，两个 key 都归一成 "food"，第二条把第一条改成历史行。
    const { store, deps } = makeDeps();
    await persistMemory(deps, { text: "I prefer salmon sushi for lunch on fridays", category: "preferences", scope: SCOPE, canonicalKey: "food:すし" });
    await persistMemory(deps, { text: "I prefer miso ramen for dinner on sundays", category: "preferences", scope: SCOPE, canonicalKey: "food:ラーメン" });
    const live = active(await rows(store));
    expect(live.map((r) => r.text).sort()).toEqual([
      "I prefer miso ramen for dinner on sundays",
      "I prefer salmon sushi for lunch on fridays",
    ]);
  });

  it.failing("全假名的显式 key 也是修订：同 key 写两次只留一条生效", async () => {
    // 现状：「ふるさと」归一化后是空串，persistMemory 把它当成没传 key，改用正文生成默认 key，两条都 active。
    const { store, deps } = makeDeps();
    await persistMemory(deps, { text: "My hometown is Osaka in the Kansai region", category: "profile", scope: SCOPE, canonicalKey: "ふるさと" });
    const second = await persistMemory(deps, { text: "My hometown is Kyoto in the Kansai region", category: "profile", scope: SCOPE, canonicalKey: "ふるさと" });
    expect(second.disposition).toBe("updated");
    expect(active(await rows(store))).toHaveLength(1);
  });

  it("只追加的类别（events）同 key 异文：按现行约定原位替换，新版唯一生效、旧版留作历史，回执仍报 stored", async () => {
    // 现行约定（capture-engine.ts writeDurableEntry 确定性 id 分支的注释；同 key 修订被 pivot 池依赖）：
    // 确定性 id = scope + key，同 key 只能有一行生效；旧版归档成 superseded 历史行，回执照旧报 "stored"。
    const { store, deps } = makeDeps();
    const a = await persistMemory(deps, { text: "Shipped release one of the importer today", category: "events", scope: SCOPE, canonicalKey: "release-log" });
    const b = await persistMemory(deps, { text: "Shipped release two of the importer today", category: "events", scope: SCOPE, canonicalKey: "release-log" });
    expect([a.disposition, b.disposition]).toEqual(["stored", "stored"]);
    expect(b.id).toBe(a.id);

    const all = await rows(store);
    const live = active(all);
    expect(live).toHaveLength(1);
    expect(live[0].id).toBe(deterministicId(SCOPE, "release-log"));
    expect(live[0].text).toBe("Shipped release two of the importer today");

    const history = all.filter((r) => !isActiveMemory(r.metadata));
    expect(history.map((r) => r.text)).toEqual(["Shipped release one of the importer today"]);
    expect(extractCanonicalKey(history[0].metadata)).toBe("release-log");
    expect(parseEvolution(history[0].metadata, history[0].timestamp).status).toBe("superseded");
  });
});
