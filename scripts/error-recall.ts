// 报错召回（P1 ⑥，plan D5 ②）：Claude Code 的 PostToolUseFailure 钩子调它。
// stdin = 钩子入参 JSON（session_id、tool_name、error、is_interrupt…）；报错里的具体性签名在账本签名索引里精确命中、
// 且之前出现的场数不超过 ERROR_RECALL_MAX_PRIOR_SESSIONS（泛签名不推，2026-12-09），才往 stdout 写 {hookSpecificOutput:{hookEventName, additionalContext}}，并记一行 recall-log（outcome 由扫描器事后判）。
// 没命中、没索引、读不了、任何异常：什么都不输出、退出 0——钩子绝不能拦住工具调用或吐噪音。
// 只引轻模块（node:fs + 签名 / 脱敏），不碰 LanceDB：每次工具报错都要跑。
// 用法：bun run scripts/error-recall.ts [--data-dir <dir>]（默认 $RECALLNEST_DATA_DIR，再默认仓库的 data/）
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { dropGenericHits, ERROR_RECALL_MAX_PRIOR_SESSIONS, lookupSignatures, readSignatureIndex, recurrenceSignatures, errorRecallContext, SIGNATURE_INDEX_FILE } from "../src/ledger-signatures.js";
import { appendRecallLog, buildRecallLogEntry } from "../src/recall-log.js";

function main(): void {
  const i = process.argv.indexOf("--data-dir");
  const dataDir = resolve(i > 0 ? process.argv[i + 1] : process.env.RECALLNEST_DATA_DIR || join(import.meta.dir, "..", "data"));
  let input: Record<string, unknown>;
  try {
    input = JSON.parse(readFileSync(0, "utf-8")) as Record<string, unknown>;
  } catch {
    return;
  }
  if (input.is_interrupt === true) return;
  const error = typeof input.error === "string" ? input.error : "";
  const sessionId = typeof input.session_id === "string" ? input.session_id : "";
  if (!error.trim()) return;
  const index = readSignatureIndex(join(dataDir, SIGNATURE_INDEX_FILE));
  if (!index) return;
  // 之前出现在太多场会话里的签名是泛签名（缺模块、参数写错这类），不推（2026-12-09，见 ERROR_RECALL_MAX_PRIOR_SESSIONS）
  // 0 是有效值（以前出现过的一律不推）；没设、空串、不是数才回默认。Infinity 照旧等于不设上限。
  const rawMax = process.env.RECALLNEST_ERROR_RECALL_MAX_SESSIONS?.trim();
  const parsedMax = rawMax ? Number(rawMax) : Number.NaN;
  const maxPrior = Number.isNaN(parsedMax) ? ERROR_RECALL_MAX_PRIOR_SESSIONS : parsedMax;
  const hits = dropGenericHits(lookupSignatures(index, recurrenceSignatures(error), { excludeSession: sessionId || undefined }), maxPrior);
  if (hits.length === 0) return;
  const context = errorRecallContext(index, hits);
  if (sessionId) {
    for (const h of hits.slice(0, 2)) {
      appendRecallLog(dataDir, buildRecallLogEntry({
        sessionId,
        operation: "error-signature",
        query: h.display,
        scope: "memory:ledger",
        mode: typeof input.tool_name === "string" ? input.tool_name : undefined,
        results: h.refs.slice(-2).map((r) => ({ id: r.sid8, scope: "memory:ledger", canonicalKey: r.file })),
      }));
    }
  }
  const event = typeof input.hook_event_name === "string" ? input.hook_event_name : "PostToolUseFailure";
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: context } }));
}

try {
  main();
} catch {
  /* 钩子不吐错 */
}
