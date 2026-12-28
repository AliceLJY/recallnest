import { describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

import {
  buildSignatureIndex,
  dropGenericHits,
  ERROR_RECALL_MAX_PRIOR_SESSIONS,
  lookupSignatures,
  recurrenceLines,
  recurrenceSignatures,
  SIGNATURE_INDEX_FILE,
} from "../ledger-signatures.js";
import { RECALL_LOG_DIRNAME, recallLogFileName } from "../recall-log.js";

/**
 * 泛签名不推（96aa268，2026-12-09）的边界与失败路径。
 * 原有用例（ledger-signatures.test.ts）测了「正好 5 场照推、6 场静默、环境变量调大」；这里补：
 * 默认门槛、自己这场不算、同一场重复出现只算一次、泛签名与少见签名混在一条报错里、
 * 先滤后截、环境变量调小 / 写坏、没有 session_id。
 * 全部用临时目录里的假账本，钩子脚本经子进程真跑。
 */

const repo = join(import.meta.dir, "..", "..");
const STORE_CASE_ERR = "<tool_use_error>Error: Invalid arguments for tool store_case: Required at solutionSteps</tool_use_error>";
const DOCX_ERR = "ModuleNotFoundError: No module named 'docx'";
const TYPE_ERR = "TypeError: Cannot read properties of undefined (reading 'fooBarBaz')";

const displayOf = (err: string): string => [...recurrenceSignatures(err).values()][0];
const sessionOf = (n: number): string => `aaaa${String(n).padStart(4, "0")}-0000-4000-8000-000000000001`;

interface LedgerSpec {
  /** 会话序号，决定 session id */
  n: number;
  /** 这份账本的报错节里记下的签名（展示原形） */
  sigs: string[];
  /** 账本放在哪个月份目录下（同一场会话放两个月份 = 两份文件） */
  month?: string;
}

function writeLedgers(ledgerDir: string, specs: LedgerSpec[]): void {
  for (const { n, sigs, month = "2026-10" } of specs) {
    mkdirSync(join(ledgerDir, month), { recursive: true });
    const lines = sigs.map((sig, i) => `- tool #${i + 1}: x ｜签名：${sig}`).join("\n");
    writeFileSync(
      join(ledgerDir, month, `aaaa${String(n).padStart(4, "0")}.md`),
      `---\nsession: ${sessionOf(n)}\nsource: cc\nended: "${month}-${String(10 + n).padStart(2, "0")}T10:00:00.000Z"\n---\n\n# 第 ${n} 场\n\n## 报错（机器抽取，${sigs.length} 条）\n${lines}\n`,
    );
  }
}

/** 建好账本与索引，返回 data 目录 */
function dataDirWith(specs: LedgerSpec[]): string {
  const root = mkdtempSync(join(tmpdir(), "rn-recall-generic-edge-"));
  const ledgerDir = join(root, "ledgers");
  mkdirSync(ledgerDir);
  writeLedgers(ledgerDir, specs);
  const dataDir = join(root, "data");
  mkdirSync(dataDir);
  writeFileSync(join(dataDir, SIGNATURE_INDEX_FILE), JSON.stringify(buildSignatureIndex(ledgerDir)));
  return dataDir;
}

const sessions = (count: number, sigs: string[], from = 0): LedgerSpec[] =>
  Array.from({ length: count }, (_, i) => ({ n: from + i, sigs }));

/** 跑钩子脚本。默认把调门槛的环境变量清掉，免得跑测试的机器上设过它。 */
function runHook(dataDir: string, input: Record<string, unknown>, maxSessions?: string) {
  const env: Record<string, string | undefined> = { ...process.env };
  delete env.RECALLNEST_ERROR_RECALL_MAX_SESSIONS;
  if (maxSessions !== undefined) env.RECALLNEST_ERROR_RECALL_MAX_SESSIONS = maxSessions;
  const r = spawnSync("bun", ["run", join(repo, "scripts", "error-recall.ts"), "--data-dir", dataDir], {
    input: JSON.stringify(input),
    encoding: "utf-8",
    env,
  });
  const context = r.stdout
    ? (JSON.parse(r.stdout) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext
    : "";
  return { status: r.status, stdout: r.stdout, context };
}

function recallLog(dataDir: string, sessionId: string): Array<{ operation: string; query: string }> {
  const file = join(dataDir, RECALL_LOG_DIRNAME, recallLogFileName(sessionId));
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf-8").trim().split("\n").map((l) => JSON.parse(l) as { operation: string; query: string });
}

describe("dropGenericHits 的门槛", () => {
  const hit = (name: string, n: number) => ({ name, refs: Array.from({ length: n }, (_, i) => i) });

  it("不传门槛就用 ERROR_RECALL_MAX_PRIOR_SESSIONS：正好 5 场留、6 场丢；留下的顺序不变，入参不被改动", () => {
    expect(ERROR_RECALL_MAX_PRIOR_SESSIONS).toBe(5);
    const input = [hit("six", 6), hit("five", 5), hit("one", 1), hit("nine", 9), hit("four", 4)];
    const snapshot = JSON.stringify(input);
    const out = dropGenericHits(input);
    expect(out.map((h) => h.name)).toEqual(["five", "one", "four"]);
    expect(out).not.toBe(input);
    expect(JSON.stringify(input)).toBe(snapshot);
  });

  it.each([0, 1, 5, 6])("门槛 %i：场数等于门槛的留，多一场的丢", (limit) => {
    const out = dropGenericHits([hit("at", limit), hit("over", limit + 1)], limit);
    expect(out.map((h) => h.name)).toEqual(["at"]);
  });

  it("空数组进、空数组出", () => {
    expect(dropGenericHits([])).toEqual([]);
  });

  it("只有钩子滤：lookupSignatures 自己不滤，账本「疑似又踩」行照旧把 6 场全算上", () => {
    const sigs = recurrenceSignatures(STORE_CASE_ERR);
    const root = mkdtempSync(join(tmpdir(), "rn-recall-generic-lookup-"));
    writeLedgers(root, sessions(6, [displayOf(STORE_CASE_ERR)]));
    const hits = lookupSignatures(buildSignatureIndex(root), sigs);
    expect(hits).toHaveLength(1);
    expect(hits[0].refs).toHaveLength(6);
    expect(recurrenceLines(hits)[0]).toContain("第 7 次");
    expect(recurrenceLines(hits)[0]).toContain("等 6 场");
    expect(dropGenericHits(hits)).toEqual([]);
  });
});

describe("报错召回钩子：泛签名门槛的边界", () => {
  const SIG = displayOf(STORE_CASE_ERR);

  it("当前这场自己的账本先排除再数：索引里 6 场、其中一场是自己 → 之前 5 场，照推", () => {
    const dataDir = dataDirWith(sessions(6, [SIG]));
    const own = runHook(dataDir, { session_id: sessionOf(3), error: STORE_CASE_ERR });
    expect(own.status).toBe(0);
    expect(own.context).toContain("之前 5 场");
    expect(recallLog(dataDir, sessionOf(3))).toHaveLength(1);

    // 换成一场不在索引里的会话，6 场全算「之前」，静默
    const other = runHook(dataDir, { session_id: "bbbb0000-0000-4000-8000-000000000001", error: STORE_CASE_ERR });
    expect(other.status).toBe(0);
    expect(other.stdout).toBe("");
  });

  it("同一场会话重复出现只算一次：两份账本文件、一份里同一签名记了两行，都不多算", () => {
    const five = [
      ...sessions(5, [SIG]),
      // 第 0 场的账本在另一个月份目录里还有一份
      { n: 0, sigs: [SIG], month: "2026-11" },
      // 第 1 场的账本里同一签名出现两行
      { n: 1, sigs: [SIG, SIG] },
    ];
    const atLimit = dataDirWith(five);
    const pushed = runHook(atLimit, { session_id: "cur", error: STORE_CASE_ERR });
    expect(pushed.context).toContain("之前 5 场");

    // 再来第 6 个不同的会话才越过门槛
    const over = dataDirWith([...five, { n: 5, sigs: [SIG] }]);
    expect(runHook(over, { session_id: "cur", error: STORE_CASE_ERR }).stdout).toBe("");
  });

  it("一条报错里泛签名和少见签名都有：只推少见的那个，recall-log 也只记它", () => {
    const docx = displayOf(DOCX_ERR);
    const dataDir = dataDirWith([...sessions(6, [docx]), { n: 6, sigs: [SIG] }]);
    const r = runHook(dataDir, { session_id: "cur", error: `${DOCX_ERR}\n${STORE_CASE_ERR}` });
    expect(r.status).toBe(0);
    expect(r.context).toContain(`签名「${SIG}」，之前 1 场`);
    expect(r.context).not.toContain("docx");
    const log = recallLog(dataDir, "cur");
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ operation: "error-signature", query: SIG });
  });

  it("先滤掉泛签名再取前两条：泛签名排在最前也不占名额，后面两个少见签名都推", () => {
    const err = `${STORE_CASE_ERR}\n${DOCX_ERR}\n${TYPE_ERR}`;
    // 抽出来的顺序以抽取器为准，取第一条当泛签名
    const [first, second, third] = [...recurrenceSignatures(err).values()];
    expect([first, second, third].every(Boolean)).toBe(true);
    const dataDir = dataDirWith([...sessions(6, [first]), { n: 6, sigs: [second] }, { n: 7, sigs: [third] }]);
    const r = runHook(dataDir, { session_id: "cur", error: err });
    expect(r.context).toContain(`签名「${second}」，之前 1 场`);
    expect(r.context).toContain(`签名「${third}」，之前 1 场`);
    expect(r.context).not.toContain(`签名「${first}」`);
    expect(recallLog(dataDir, "cur").map((l) => l.query)).toEqual([second, third]);
  });

  it("环境变量调小到 1：之前 1 场照推，之前 2 场静默", () => {
    expect(runHook(dataDirWith(sessions(1, [SIG])), { session_id: "cur", error: STORE_CASE_ERR }, "1").context).toContain("之前 1 场");
    const two = dataDirWith(sessions(2, [SIG]));
    expect(runHook(two, { session_id: "cur", error: STORE_CASE_ERR }, "1").stdout).toBe("");
    // 不设环境变量时，同一份数据（之前 2 场）是照推的
    expect(runHook(two, { session_id: "cur", error: STORE_CASE_ERR }).context).toContain("之前 2 场");
  });

  it.each(["abc", "", "NaN"])("环境变量写成 %p（不是数字）：回到默认门槛，5 场推、6 场静默", (bad) => {
    expect(runHook(dataDirWith(sessions(5, [SIG])), { session_id: "cur", error: STORE_CASE_ERR }, bad).context).toContain("之前 5 场");
    expect(runHook(dataDirWith(sessions(6, [SIG])), { session_id: "cur", error: STORE_CASE_ERR }, bad).stdout).toBe("");
  });

  it("没有 session_id：门槛照样生效（5 场推、6 场静默），不写 recall-log", () => {
    const five = dataDirWith(sessions(5, [SIG]));
    expect(runHook(five, { error: STORE_CASE_ERR }).context).toContain("之前 5 场");
    expect(existsSync(join(five, RECALL_LOG_DIRNAME))).toBe(false);
    const six = dataDirWith(sessions(6, [SIG]));
    const r = runHook(six, { error: STORE_CASE_ERR });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("");
  });

  it("RECALLNEST_ERROR_RECALL_MAX_SESSIONS=0 按 0 生效（以前出现过的一律不推）；空串和不是数的值回到默认的 5", () => {
    const three = dataDirWith(sessions(3, [SIG]));
    expect(runHook(three, { error: STORE_CASE_ERR }, "0").stdout).toBe("");
    for (const bad of ["", "  ", "abc"]) {
      expect(runHook(three, { error: STORE_CASE_ERR }, bad).context).toContain("之前 3 场");
      expect(runHook(dataDirWith(sessions(6, [SIG])), { error: STORE_CASE_ERR }, bad).stdout).toBe("");
    }
  });
});
