import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { persistMemory, type PersistMemoryDeps } from "../capture-engine.js";
import { resolveConflictCandidate } from "../conflict-engine.js";
import { ConflictCandidateStore } from "../conflict-store.js";
import { MemoryStore, type MemoryEntry } from "../store.js";

/**
 * 冲突状态流转里的非法转移（conflict-engine.ts / conflict-store.ts）。
 *
 * 冲突由真实写入产生：同 scope 同 key、类别不同 → persistMemory 返回 conflict。之后：
 *   - 已经结案（kept-existing / accepted-incoming / merged）再结一次：抛错，记忆与冲突文件都不动；
 *   - accept_incoming 时原行已被删：抛错，冲突留在 open，不留半截历史行；
 *   - 结案后同一条输入再写一次：同一个冲突重新打开（reopenCount +1、resolvedAt 清掉），然后能再结一次；
 *   - 用 id 的「尾段」而不是前缀也能取到冲突（疑似 bug，it.failing）。
 *
 * 临时目录里的真实 LanceDB + 冲突文件目录，假嵌入器。
 */

const SCOPE = "project:write-conflict";
const dirs: string[] = [];
let originalDataDir: string | undefined;

beforeAll(() => {
  originalDataDir = process.env.RECALLNEST_DATA_DIR;
  const dataDir = mkdtempSync(join(tmpdir(), "rn-write-conflict-datadir-"));
  process.env.RECALLNEST_DATA_DIR = dataDir;
  dirs.push(dataDir);
});

afterAll(() => {
  if (originalDataDir === undefined) delete process.env.RECALLNEST_DATA_DIR;
  else process.env.RECALLNEST_DATA_DIR = originalDataDir;
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const EXISTING = "I live in Osaka near the castle park";
const INCOMING = "Osaka castle park apartment block";

async function openConflict() {
  const dir = mkdtempSync(join(tmpdir(), "rn-write-conflict-db-"));
  dirs.push(dir);
  const conflictDir = join(dir, "conflicts");
  const store = new MemoryStore({ dbPath: join(dir, "db"), vectorDim: 3 });
  const conflictStore = new ConflictCandidateStore(conflictDir);
  const embedder = { async embedPassage(text: string) { return [1, (text.length % 7) + 1, 0.5]; } };
  const deps: PersistMemoryDeps = { store, embedder, conflictStore, noisePrototypeBank: null };
  const existing = await persistMemory(deps, { text: EXISTING, category: "profile", scope: SCOPE, canonicalKey: "home-city" });
  const incomingInput = { text: INCOMING, category: "entities" as const, scope: SCOPE, canonicalKey: "home-city" };
  const clash = await persistMemory(deps, incomingInput);
  expect(clash.disposition).toBe("conflict");
  const conflictId = clash.conflictId!;
  const resolveDeps = { store, embedder, conflictStore };
  const conflictFile = () => {
    const name = readdirSync(conflictDir).find((n) => n.endsWith(`-${conflictId}.json`));
    return name ? readFileSync(join(conflictDir, name), "utf-8") : null;
  };
  return { store, deps, conflictStore, conflictId, existingId: existing.id, incomingInput, resolveDeps, conflictFile };
}

async function snapshot(store: MemoryStore): Promise<Array<Pick<MemoryEntry, "id" | "text" | "category" | "importance" | "metadata">>> {
  const all = await store.list(undefined, undefined, 50, 0);
  return all
    .map(({ id, text, category, importance, metadata }) => ({ id, text, category, importance, metadata }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

describe("已结案的冲突再结一次", () => {
  const cases = [
    { first: "keep_existing", status: "kept-existing" },
    { first: "accept_incoming", status: "accepted-incoming" },
  ] as const;

  for (const { first, status } of cases) {
    for (const second of ["keep_existing", "accept_incoming", "merge"] as const) {
      it(`${first} 之后再 ${second}：抛「already ${status}」，记忆行与冲突文件逐字不变`, async () => {
        const c = await openConflict();
        const r1 = await resolveConflictCandidate(c.resolveDeps, { conflictId: c.conflictId, resolution: first });
        expect(r1.status).toBe(status);
        const rowsBefore = await snapshot(c.store);
        const fileBefore = c.conflictFile();

        await expect(resolveConflictCandidate(c.resolveDeps, {
          conflictId: c.conflictId,
          resolution: second,
          ...(second === "merge" ? { mergedText: "I live in Osaka, in an apartment block by the castle park" } : {}),
        })).rejects.toThrow(`is already ${status}`);

        expect(await snapshot(c.store)).toEqual(rowsBefore);
        expect(c.conflictFile()).toBe(fileBefore);
      });
    }
  }
});

describe("结案失败时冲突留在 open", () => {
  it("accept_incoming 时原行已被删：抛错，冲突仍是 open、没有 resolvedAt，库里没有新行", async () => {
    const c = await openConflict();
    await c.store.delete(c.existingId);
    const rowsBefore = await snapshot(c.store);

    await expect(resolveConflictCandidate(c.resolveDeps, { conflictId: c.conflictId, resolution: "accept_incoming" }))
      .rejects.toThrow("not found");

    const record = await c.conflictStore.getById(c.conflictId);
    expect(record?.status).toBe("open");
    expect(record?.resolvedAt).toBeUndefined();
    expect(await snapshot(c.store)).toEqual(rowsBefore);
  });
});

describe("结案后同一条输入再写一次", () => {
  it("kept-existing → 同一个冲突重新打开（reopenCount 1、resolvedAt 清掉），之后能再结一次", async () => {
    const c = await openConflict();
    await resolveConflictCandidate(c.resolveDeps, { conflictId: c.conflictId, resolution: "keep_existing" });

    const again = await persistMemory(c.deps, c.incomingInput);
    expect(again.disposition).toBe("conflict");
    expect(again.conflictId).toBe(c.conflictId);

    const reopened = await c.conflictStore.getById(c.conflictId);
    expect(reopened?.status).toBe("open");
    expect(reopened?.reopenCount).toBe(1);
    expect(reopened?.resolvedAt).toBeUndefined();
    expect(await c.conflictStore.listRecent({})).toHaveLength(1);

    const r2 = await resolveConflictCandidate(c.resolveDeps, { conflictId: c.conflictId, resolution: "keep_existing" });
    expect(r2.status).toBe("kept-existing");
    expect((await c.store.getById(c.existingId))?.text).toBe(EXISTING);
  });

  it("open 时再写同一条：返回同一个 open 冲突，不新增冲突文件、不加 reopenCount", async () => {
    const c = await openConflict();
    const again = await persistMemory(c.deps, c.incomingInput);
    expect(again.conflictId).toBe(c.conflictId);
    const all = await c.conflictStore.listRecent({});
    expect(all).toHaveLength(1);
    expect(all[0].reopenCount).toBe(0);
  });
});

describe("按 id 取冲突（疑似 bug）", () => {
  it.failing("只给 id 的最后一段（不是前缀）时取不到冲突", async () => {
    // 现状：findPathById 先按「文件名以 -<给的串>.json 结尾」精确匹配，uuid 的尾段恰好满足，
    // 于是一个既不是完整 id 也不是前缀的片段也能取到、能结案。
    const c = await openConflict();
    const tail = c.conflictId.split("-").pop()!;
    expect(c.conflictId.startsWith(tail)).toBe(false);
    expect(await c.conflictStore.getById(tail)).toBeNull();
  });
});
