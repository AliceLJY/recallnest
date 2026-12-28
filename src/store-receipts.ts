/**
 * 写入工具的回执（2026-10-17）：store_memory、batch_store、HTTP /v1/store 三处共用；
 * HTTP /v1/capture、/v1/pattern、/v1/case、/v1/promote 同一天跟上，用同一条规则。
 *
 * agent 读回执决定要不要重试、要不要补 trigger。以前三处都按「没撞 conflict 就算存了」写：
 * batch_store 把 rejected / conflict 计成 new，HTTP 对 rejected 回 `stored: true` 与 201，
 * store_memory 第一行一律写 `Stored memory`、trigger 条数照抄入参。这里按 disposition 写，
 * trigger 条数按侧表实际写入的条数（PersistedMemoryRecord.triggersWritten）写。
 */

import { describeRejectionReason, type RejectionReason } from "./admission-control.js";
import type { PersistedCaseMemoryRecord, PersistedMemoryRecord } from "./capture-engine.js";
import type {
  StoredCaseMemoryRecord,
  StoredPromotedMemoryRecord,
  StoredWorkflowPatternRecord,
  WriteDisposition,
} from "./memory-schema.js";

/** 这次写入在主表里落下了新内容：新行、原位修订、提升。deduped / conflict / rejected 都没有。 */
export function dispositionWroteMemory(disposition: WriteDisposition): boolean {
  return disposition === "stored" || disposition === "updated" || disposition === "promoted";
}

/** 「text_too_short: below the minimum length …」：枚举值在前（调用方可能按它匹配），说明在后。 */
function rejectionLabel(reason: RejectionReason | undefined): string {
  return reason ? `${reason}: ${describeRejectionReason(reason)}` : "unknown reason";
}

function receiptHeadline(stored: PersistedMemoryRecord): string {
  switch (stored.disposition) {
    case "stored":
      return `Stored memory ${stored.id.slice(0, 8)}`;
    case "updated":
      return `Updated memory ${stored.id.slice(0, 8)}`;
    case "promoted":
      return `Promoted memory ${stored.id.slice(0, 8)}`;
    case "deduped":
      // 完整 id：调用方要拿它去查、去改那一行
      return `Not stored: duplicate of existing memory ${stored.id}`;
    case "conflict":
      return `Not stored: canonical key conflict with memory ${stored.id}`;
    case "rejected":
      return `Not stored: rejected (${rejectionLabel(stored.rejectionReason)})`;
  }
}

const PIVOT_TRIGGER_REMINDER =
  "⚠️ pivot 记忆缺 triggers：§5.3 要求带 2–5 句「她以后会怎么问」。同 canonicalKey 再存一次并带 triggers 字段，回执的 Triggers 行会写明实际挂上了几条。";

function triggerLine(
  stored: Pick<PersistedMemoryRecord, "triggersWritten" | "disposition" | "id">,
  requested: number,
): string | null {
  if (requested === 0) return null;
  const written = stored.triggersWritten;
  if (written === requested) return `Triggers: ${written}`;
  if (written > 0) return `Triggers: ${written} (of ${requested} given; blank, over-length or repeated ones are dropped)`;
  if (stored.disposition === "rejected" || stored.disposition === "conflict") {
    return `Triggers: 0 of ${requested} written (nothing was stored)`;
  }
  return `Triggers: 0 of ${requested} written (none attached to memory ${stored.id.slice(0, 8)})`;
}

export interface StoreReceiptOptions {
  /** 调用方这一次传入的 triggers 条数 */
  requestedTriggers: number;
  scope: string;
  /** 这一行在侧表里已有的 trigger 条数（调用方用 existingTriggerCount 取）；大于 0 就不提醒「缺 triggers」。 */
  existingTriggers?: number;
}

/**
 * 这次没带 triggers 的 pivot 写入落在一条已有的行上时，数一下那行在侧表里已经挂了几条；
 * 其余情况不用查，返回 0。读侧表出错按 0 算（提醒照发，不影响写入）。
 */
export async function existingTriggerCount(
  triggerStore: { countForMemory(memoryId: string): Promise<number> } | undefined,
  stored: Pick<PersistedMemoryRecord, "id" | "disposition" | "resolvedScope">,
  options: Pick<StoreReceiptOptions, "requestedTriggers" | "scope">,
): Promise<number> {
  if (!triggerStore || options.requestedTriggers !== 0) return 0;
  if (!(stored.resolvedScope || options.scope).startsWith("memory:pivot")) return 0;
  if (stored.disposition !== "deduped" && stored.disposition !== "updated" && stored.disposition !== "promoted") return 0;
  try {
    return await triggerStore.countForMemory(stored.id);
  } catch (err) {
    console.error("[recallnest] trigger count for receipt failed:", err);
    return 0;
  }
}

/** store_memory 的回执正文。`requestedTriggers` 是调用方传入的 triggers 条数。 */
export function formatStoreMemoryReceipt(
  stored: PersistedMemoryRecord,
  options: StoreReceiptOptions,
): string {
  const hostExists = stored.disposition !== "rejected";
  const isPivot = (stored.resolvedScope || options.scope).startsWith("memory:pivot");
  const trigger = triggerLine(stored, options.requestedTriggers);
  return [
    receiptHeadline(stored),
    `Disposition: ${stored.disposition}`,
    ...(stored.rejectionReason ? [`Rejection reason: ${stored.rejectionReason}`] : []),
    `Category: ${stored.category}`,
    `Scope: ${stored.resolvedScope}`,
    ...(stored.canonicalKey ? [`Canonical key: ${stored.canonicalKey}`] : []),
    ...(stored.conflictId ? [`Conflict: ${stored.conflictId.slice(0, 8)}`] : []),
    // rejected 没有行，storedAt 只是拒绝的时刻
    ...(hostExists ? [`Stored at: ${stored.storedAt}`] : []),
    ...(trigger ? [trigger] : []),
    ...(isPivot && options.requestedTriggers === 0 && !options.existingTriggers && hostExists && stored.disposition !== "conflict"
      ? [PIVOT_TRIGGER_REMINDER]
      : []),
  ].join("\n");
}

/**
 * store_case 的回执正文。前八行与 2026-12-12 之前逐字相同；之后按 store_memory 的规则补
 * Triggers 行（侧表实际写入的条数）与 pivot 缺 triggers 的提醒。
 */
export function formatStoreCaseReceipt(
  stored: PersistedCaseMemoryRecord,
  options: StoreReceiptOptions,
): string {
  const isPivot = (stored.resolvedScope || options.scope).startsWith("memory:pivot");
  const trigger = triggerLine(stored, options.requestedTriggers);
  return [
    `Stored case ${stored.id.slice(0, 8)}`,
    `Disposition: ${stored.disposition}`,
    `Title: ${stored.title}`,
    `Scope: ${stored.resolvedScope}`,
    `Canonical key: ${stored.canonicalKey}`,
    `Tags: ${stored.tags.join(", ") || "-"}`,
    ...(stored.conflictId ? [`Conflict: ${stored.conflictId.slice(0, 8)}`] : []),
    `Stored at: ${stored.storedAt}`,
    ...(trigger ? [trigger] : []),
    ...(isPivot && options.requestedTriggers === 0 && !options.existingTriggers && stored.disposition !== "conflict" ? [PIVOT_TRIGGER_REMINDER] : []),
  ].join("\n");
}

/** batch_store 的回执：按 disposition 分别计数，没写进主表的逐条列出。 */
export function formatBatchStoreReceipt(records: readonly PersistedMemoryRecord[]): string {
  const counts: Record<WriteDisposition, number> = {
    stored: 0, updated: 0, promoted: 0, deduped: 0, conflict: 0, rejected: 0,
  };
  for (const r of records) counts[r.disposition]++;
  const written = counts.stored + counts.updated + counts.promoted;
  const headline = `Stored ${written} of ${records.length} memories (${counts.stored} new, ${counts.updated} updated, ${counts.promoted} promoted, ${counts.deduped} deduped, ${counts.conflict} conflict, ${counts.rejected} rejected)`;
  const notWritten = records.flatMap((r, i) => {
    if (dispositionWroteMemory(r.disposition)) return [];
    const n = `#${i + 1}`;
    if (r.disposition === "rejected") return [`- ${n} rejected (${rejectionLabel(r.rejectionReason)})`];
    if (r.disposition === "conflict") {
      return [`- ${n} conflict with memory ${r.id}${r.conflictId ? ` (conflict ${r.conflictId.slice(0, 8)})` : ""}`];
    }
    return [`- ${n} deduped: duplicate of existing memory ${r.id}`];
  });
  return [headline, ...notWritten].join("\n");
}

export interface HttpWriteResponse {
  status: 200 | 201;
  body: Record<string, unknown>;
}

/**
 * HTTP /v1/store 的状态码与响应体。只有真写进主表才回 201 与 `stored: true`。
 * `triggersWritten` 是侧表 memory_triggers 实际写入的条数（与 store_memory 回执的 Triggers 行同源）。
 */
export function buildStoreHttpResponse(stored: PersistedMemoryRecord): HttpWriteResponse {
  const wrote = dispositionWroteMemory(stored.disposition);
  return {
    status: wrote ? 201 : 200,
    body: {
      id: stored.id,
      stored: wrote,
      disposition: stored.disposition,
      storedAt: stored.storedAt,
      category: stored.category,
      scope: stored.resolvedScope,
      canonicalKey: stored.canonicalKey,
      conflictId: stored.conflictId,
      triggersWritten: stored.triggersWritten,
      ...(stored.rejectionReason ? { rejectionReason: stored.rejectionReason } : {}),
    },
  };
}

/** HTTP /v1/pattern 与 /v1/case 的状态码与响应体，规则同 /v1/store。 */
export function buildStructuredWriteHttpResponse(
  stored: StoredWorkflowPatternRecord | StoredCaseMemoryRecord | PersistedCaseMemoryRecord,
): HttpWriteResponse {
  const wrote = dispositionWroteMemory(stored.disposition);
  return {
    status: wrote ? 201 : 200,
    body: {
      id: stored.id,
      stored: wrote,
      disposition: stored.disposition,
      category: stored.category,
      title: stored.title,
      scope: stored.resolvedScope,
      tags: stored.tags,
      storedAt: stored.storedAt,
      canonicalKey: stored.canonicalKey,
      conflictId: stored.conflictId,
      // 只有 case 收 triggers；pattern 的响应体不变
      ...("triggersWritten" in stored ? { triggersWritten: stored.triggersWritten } : {}),
    },
  };
}

/** HTTP /v1/promote 的状态码与响应体，规则同 /v1/store。 */
export function buildPromoteHttpResponse(stored: StoredPromotedMemoryRecord): HttpWriteResponse {
  const wrote = dispositionWroteMemory(stored.disposition);
  return {
    status: wrote ? 201 : 200,
    body: {
      id: stored.id,
      stored: wrote,
      disposition: stored.disposition,
      category: stored.category,
      scope: stored.resolvedScope,
      sourceMemoryId: stored.sourceMemoryId,
      sourceCategory: stored.sourceCategory,
      storedAt: stored.storedAt,
      canonicalKey: stored.canonicalKey,
      conflictId: stored.conflictId,
    },
  };
}

/**
 * HTTP /v1/capture 的状态码与响应体。`stored` 是真写进主表的条数（不是收到的条数），
 * 至少写进一条才回 201；每条照旧带 disposition，被拒的另带 rejectionReason。
 */
export function buildCaptureHttpResponse(records: readonly PersistedMemoryRecord[]): HttpWriteResponse {
  const written = records.filter((r) => dispositionWroteMemory(r.disposition)).length;
  return {
    status: written > 0 ? 201 : 200,
    body: {
      stored: written,
      memories: records.map((memory) => ({
        id: memory.id,
        text: memory.text,
        category: memory.category,
        scope: memory.resolvedScope,
        source: memory.source,
        storedAt: memory.storedAt,
        disposition: memory.disposition,
        canonicalKey: memory.canonicalKey,
        conflictId: memory.conflictId,
        ...(memory.rejectionReason ? { rejectionReason: memory.rejectionReason } : {}),
      })),
    },
  };
}
