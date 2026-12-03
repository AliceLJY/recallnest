import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { persistMemory, type PersistMemoryDeps } from "../capture-engine.js";
import { ConflictCandidateStore } from "../conflict-store.js";
import type { LLMClient } from "../llm-client.js";
import { isActiveMemory, parseEvolution } from "../memory-evolution.js";
import { MemoryStore, type MemoryEntry } from "../store.js";

/**
 * 写入侧判重的边界：什么写入被判成重复吞掉（deduped），什么会变成新版本，什么会并排新增。
 *
 * 已有测试覆盖了显式 key 的同文 / 异文（preference-same-key-revision）与跨 scope（same-key-write-scope）。
 * 这里补默认 key（不传 canonicalKey）那条路：
 *   - 正文只差大小写 / 空白 → deduped；只差标点 → 新版本（key 归一化去标点、正文判等不去标点）；
 *   - 同 scope 同正文、不同类别 → 两行都生效（默认 key 带类别前缀，既不判重也不进冲突）；
 *   - 只有标点 / 表情的正文：准入放行，而且共用同一个默认 key、互相覆盖（疑似 bug，it.failing）；
 *   - A-2 语义判重（LLM 判 MERGE）给旧行写的 supersededBy 指向实际写入的新行（原为悬空 id，2026-12-03 已修）。
 *
 * 临时目录里的真实 LanceDB + 假嵌入器；LLM 用本地替身，不联网。
 */

const SCOPE = "project:write-dedup";
const dirs: string[] = [];
let originalDataDir: string | undefined;

beforeAll(() => {
  originalDataDir = process.env.RECALLNEST_DATA_DIR;
  const dataDir = mkdtempSync(join(tmpdir(), "rn-write-dedup-datadir-"));
  process.env.RECALLNEST_DATA_DIR = dataDir;
  dirs.push(dataDir);
});

afterAll(() => {
  if (originalDataDir === undefined) delete process.env.RECALLNEST_DATA_DIR;
  else process.env.RECALLNEST_DATA_DIR = originalDataDir;
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function makeDeps(options: { llm?: LLMClient; constantVector?: boolean } = {}): { store: MemoryStore; deps: PersistMemoryDeps } {
  const dir = mkdtempSync(join(tmpdir(), "rn-write-dedup-db-"));
  dirs.push(dir);
  const store = new MemoryStore({ dbPath: join(dir, "db"), vectorDim: 3 });
  const deps: PersistMemoryDeps = {
    store,
    embedder: {
      async embedPassage(text: string) {
        return options.constantVector ? [1, 0.5, 0.2] : [1, (text.length % 7) + 1, (text.charCodeAt(0) % 5) + 0.5];
      },
    },
    noisePrototypeBank: null,
    conflictStore: new ConflictCandidateStore(join(dir, "conflicts")),
    ...(options.llm ? { llm: options.llm } : {}),
  };
  return { store, deps };
}

async function rows(store: MemoryStore): Promise<MemoryEntry[]> {
  return store.list(undefined, undefined, 200, 0);
}

/** A-2 只用到这两个方法；其余方法不该被调到，调到就抛错 */
function mergeJudge(): LLMClient {
  return new Proxy({
    async assessImportance() { return null; },
    async dedupDecision() { return { action: "MERGE", reason: "newer deploy target" }; },
  } as Record<string, unknown>, {
    get(target, prop) {
      if (prop in target) return target[prop as string];
      if (prop === "then") return undefined;
      return () => { throw new Error(`unexpected LLM call: ${String(prop)}`); };
    },
  }) as unknown as LLMClient;
}

describe("默认 key（不传 canonicalKey）的判重", () => {
  it("正文只差大小写与多余空白：deduped，返回原行 id，行数与 metadata 不变", async () => {
    const { store, deps } = makeDeps();
    const first = await persistMemory(deps, { text: "Alice keeps her notes in Obsidian vaults", category: "entities", scope: SCOPE });
    const before = await rows(store);
    const again = await persistMemory(deps, { text: "  alice KEEPS her notes   in obsidian VAULTS ", category: "entities", scope: SCOPE });
    expect(again.disposition).toBe("deduped");
    expect(again.id).toBe(first.id);
    const after = await rows(store);
    expect(after).toHaveLength(1);
    expect(after[0].metadata).toBe(before[0].metadata);
  });

  it("正文只差结尾标点：同一个默认 key，但不算重复，原位改成新版本、旧版留作历史", async () => {
    const { store, deps } = makeDeps();
    const first = await persistMemory(deps, { text: "Alice keeps her notes in Obsidian vaults", category: "entities", scope: SCOPE });
    const second = await persistMemory(deps, { text: "Alice keeps her notes in Obsidian vaults!", category: "entities", scope: SCOPE });
    expect(second.disposition).toBe("updated");
    expect(second.id).toBe(first.id);
    const all = await rows(store);
    expect(all).toHaveLength(2);
    const live = all.filter((r) => isActiveMemory(r.metadata));
    expect(live).toHaveLength(1);
    expect(live[0].text).toBe("Alice keeps her notes in Obsidian vaults!");
    expect(parseEvolution(live[0].metadata, live[0].timestamp).version).toBe(2);
  });

  it("同 scope 同正文、不同类别：不判重也不进冲突，两行并排生效", async () => {
    const { store, deps } = makeDeps();
    const a = await persistMemory(deps, { text: "Alice keeps her notes in Obsidian vaults", category: "entities", scope: SCOPE });
    const b = await persistMemory(deps, { text: "Alice keeps her notes in Obsidian vaults", category: "profile", scope: SCOPE });
    expect([a.disposition, b.disposition]).toEqual(["stored", "stored"]);
    expect(a.id).not.toBe(b.id);
    const live = (await rows(store)).filter((r) => isActiveMemory(r.metadata));
    expect(live.map((r) => r.category).sort()).toEqual(["entities", "profile"]);
  });

  it("同正文、不同 scope：两个 scope 各存一行，谁也不被判成另一个的重复", async () => {
    const { store, deps } = makeDeps();
    const a = await persistMemory(deps, { text: "Alice keeps her notes in Obsidian vaults", category: "entities", scope: "project:a" });
    const b = await persistMemory(deps, { text: "Alice keeps her notes in Obsidian vaults", category: "entities", scope: "project:b" });
    expect([a.disposition, b.disposition]).toEqual(["stored", "stored"]);
    expect(a.id).not.toBe(b.id);
    const all = await rows(store);
    expect(all.map((r) => r.scope).sort()).toEqual(["project:a", "project:b"]);
    expect(all.every((r) => isActiveMemory(r.metadata))).toBe(true);
  });
});

describe("只有标点或表情的正文", () => {
  it("五个表情（5 个 code point = 5 单位）在准入处被拒，不落库", async () => {
    const { store, deps } = makeDeps();
    const r = await persistMemory(deps, { text: "🎉🎉🎉🎉🎉", category: "entities", scope: SCOPE });
    expect(r.disposition).toBe("rejected");
    expect(r.rejectionReason).toBe("text_too_short");
    expect(await rows(store)).toHaveLength(0);
  });

  it.failing("只有标点的正文不该作为 durable 记忆入库", async () => {
    // 现状：「。。。。。。。。。。。。」有 12 个单位、噪声过滤也不认，准入放行，存成一条 entities 记忆。
    const { store, deps } = makeDeps();
    const r = await persistMemory(deps, { text: "。。。。。。。。。。。。", category: "entities", scope: SCOPE });
    expect(r.disposition).toBe("rejected");
    expect(await rows(store)).toHaveLength(0);
  });

  it.failing("两段不同的无字正文（一串感叹号、一串表情）不该互相覆盖", async () => {
    // 现状：默认 key 的全文哈希只保留 \p{L}\p{N}，两段都哈希成同一个空串，共用一个 key；第二条把第一条改成历史行。
    const { store, deps } = makeDeps();
    await persistMemory(deps, { text: "!!!!!!!!!!!!!!!", category: "entities", scope: SCOPE });
    await persistMemory(deps, { text: "😀😀😀😀😀😀😀😀😀😀", category: "entities", scope: SCOPE });
    const live = (await rows(store)).filter((r) => isActiveMemory(r.metadata));
    expect(live).toHaveLength(2);
  });
});

describe("A-2 语义判重：LLM 判 MERGE", () => {
  it("旧行被标成 superseded，新行另起一行并记下 supersedes 旧行", async () => {
    const { store, deps } = makeDeps({ llm: mergeJudge(), constantVector: true });
    const old = await persistMemory(deps, { text: "The deploy target for the api service is fly.io", category: "entities", scope: SCOPE, importance: 0.8 });
    const next = await persistMemory(deps, { text: "The deploy target for the api service is now render", category: "entities", scope: SCOPE, importance: 0.8 });
    expect(next.disposition).toBe("stored");
    expect(next.id).not.toBe(old.id);
    const oldRow = await store.getById(old.id);
    const newRow = await store.getById(next.id);
    expect(oldRow && parseEvolution(oldRow.metadata, oldRow.timestamp).status).toBe("superseded");
    expect(newRow && parseEvolution(newRow.metadata, newRow.timestamp).supersedes).toBe(old.id);
  });

  it("旧行的 supersededBy 指向实际写入的新行", async () => {
    // 2026-12-03 修复前：旧行记的是 deterministicId(scope, 正文)，新行实际落在 deterministicId(scope, canonicalKey)，前向指针悬空。
    const { store, deps } = makeDeps({ llm: mergeJudge(), constantVector: true });
    const old = await persistMemory(deps, { text: "The deploy target for the api service is fly.io", category: "entities", scope: SCOPE, importance: 0.8 });
    const next = await persistMemory(deps, { text: "The deploy target for the api service is now render", category: "entities", scope: SCOPE, importance: 0.8 });
    const oldRow = await store.getById(old.id);
    const pointer = oldRow ? parseEvolution(oldRow.metadata, oldRow.timestamp).supersededBy : null;
    expect(pointer).toBe(next.id);
  });

  it("同 scope 同 key、正文完全相同的重复写入：A-2 不把这一行自己当合并对象，判 deduped", async () => {
    // 守 persistMemory 里 A-2「排除自己」用新行真实 id（durableEntryId）：改回按正文算 id 时，
    // 已有那一行不会被排除，替身判 MERGE 后它被标成 superseded，再被当成新版本写入（stored + 多一条历史行）。
    const { store, deps } = makeDeps({ llm: mergeJudge(), constantVector: true });
    const text = "The deploy target for the api service is fly.io";
    const first = await persistMemory(deps, { text, category: "entities", scope: SCOPE, importance: 0.8, canonicalKey: "api-deploy-target" });
    const second = await persistMemory(deps, { text, category: "entities", scope: SCOPE, importance: 0.8, canonicalKey: "api-deploy-target" });
    expect(second.disposition).toBe("deduped");
    expect(second.id).toBe(first.id);
    const all = await rows(store);
    expect(all.filter((r) => isActiveMemory(r.metadata))).toHaveLength(1);
    expect(all.filter((r) => parseEvolution(r.metadata, r.timestamp).status === "superseded")).toHaveLength(0);
  });

  it("F2 干扰预警不把正在重复写入的这一行自己算进相似簇：4 条近邻 + 同 key 同文重写，不标任何行 pending_review", async () => {
    // 守 persistMemory 里 F2「排除自己」用新行真实 id：改回按正文算 id 时，已有那一行被算进簇里凑够 5 条，
    // 一次 deduped 的重复写入会把最弱的一行标成 pending_review。无 LLM，A-2 不参与。
    const { store, deps } = makeDeps({ constantVector: true });
    for (const n of ["alpha", "bravo", "charlie", "delta"]) {
      await persistMemory(deps, { text: `The ${n} service runs on the shared staging cluster`, category: "entities", scope: SCOPE, importance: 0.8 });
    }
    const text = "The deploy target for the api service is fly.io";
    const first = await persistMemory(deps, { text, category: "entities", scope: SCOPE, importance: 0.8, canonicalKey: "api-deploy-target" });
    const second = await persistMemory(deps, { text, category: "entities", scope: SCOPE, importance: 0.8, canonicalKey: "api-deploy-target" });
    expect(second.disposition).toBe("deduped");
    expect(second.id).toBe(first.id);
    const all = await rows(store);
    expect(all).toHaveLength(5);
    expect(all.filter((r) => parseEvolution(r.metadata, r.timestamp).status === "pending_review")).toHaveLength(0);
  });
});
