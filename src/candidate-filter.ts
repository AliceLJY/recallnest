/**
 * Candidate eligibility checks that must run before the retrieval pool is truncated.
 *
 * Background (2026-11 体检 #10): the vector leg over-fetches up to 200 rows but keeps only the first
 * `safeLimit` (≤ 20) — and category / archived / superseded / topicTag / after / before used to be
 * checked only after that cut (some even after `finalizeResults` had cut to `limit`). A query whose
 * top 20 were all ineligible came back empty although eligible rows sat right below. The pool size is
 * unchanged on purpose (enlarging it was measured and rejected on 2026-08-22); these helpers only make
 * the ≤ 20 rows that reach scoring eligible ones.
 *
 * Where each check runs:
 * - `category` — pushed into the SQL WHERE of `store.vectorSearch` / `store.bm25Search`.
 * - archived flag + evolution status (superseded / archived / consolidated) — `candidateAcceptor`,
 *   evaluated per row inside the store loop before the `safeLimit` break, on the rows already fetched.
 * - topicTag / explicit after-before (`CandidatePoolCriteria`) — same acceptor in the store loop, and
 *   `matchesPoolCriteria` again on the retriever's candidate pool before `finalizeResults` (covers
 *   rows that reach the pool without the vector leg: BM25, KG/PPR, trigger hosts, multi-hop).
 */

import type { MemoryEntry } from "./store.js";
import { isActiveMemory, parseEvolution } from "./memory-evolution.js";
import { extractTopicTag } from "./topic-tag.js";
import { matchesTemporalConstraint, parseTemporalQuery, type TemporalConstraint } from "./temporal-parser.js";

/** Filters a caller asked for that are not columns of their own (topicTag lives in metadata). */
export interface CandidatePoolCriteria {
  /** Case-insensitive match against `metadata.topicTag`. */
  topicTag?: string;
  /** Explicit stored-time window (search_memory `after` / `before`), matched against `timestamp`. */
  timeRange?: TemporalConstraint;
  /**
   * Validity window (F3). When set, `candidateAcceptor` drops the rows `filterByValidity` would drop,
   * before the cut — so expired rows no longer take the slots. Not part of `matchesPoolCriteria`:
   * the retriever's `filterByValidity` still runs at the end (and does the 80% demotion).
   */
  validity?: ValidityOptions;
}

export interface ValidityOptions {
  /** Point-in-time check instead of "now". */
  validAt?: number;
  /** Keep expired rows (demoted) instead of dropping them. */
  includeExpired?: boolean;
  /**
   * search_memory's includeArchived. A superseded / archived row whose validUntil has passed is kept
   * for it (复核 #4), demoted exactly like an expired row whether or not includeExpired is on, so it ranks
   * behind the row that replaced it. Point-in-time (validAt) queries keep judging by the validity window.
   */
  includeArchived?: boolean;
}

/**
 * F3 validity decision for one row: keep it, keep it demoted (expired but let through by includeExpired,
 * or a non-active row let through by includeArchived), or drop it.
 * Shared by the store-loop acceptor (drop only) and the retriever's final `filterByValidity`.
 */
export function validityVerdict(
  metadata: string | undefined,
  timestamp: number,
  options: ValidityOptions & { now: number },
): "keep" | "demote" | "drop" {
  const { validAt, includeExpired, includeArchived, now } = options;
  const evo = parseEvolution(metadata, timestamp);
  if (validAt != null) {
    if (evo.validFrom > validAt) return "drop"; // not yet valid
    if (evo.validUntil != null && evo.validUntil < validAt) return includeExpired ? "demote" : "drop";
    return "keep";
  }
  if (evo.validUntil != null && evo.validUntil < now) {
    const archivedRow = evo.status !== "active" && evo.status !== "pending_review";
    return includeExpired || (includeArchived && archivedRow) ? "demote" : "drop";
  }
  return "keep";
}

export function hasPoolCriteria(criteria: CandidatePoolCriteria): boolean {
  return Boolean(criteria.topicTag) || criteria.timeRange !== undefined;
}

export function matchesPoolCriteria(
  entry: Pick<MemoryEntry, "metadata" | "timestamp">,
  criteria: CandidatePoolCriteria,
): boolean {
  if (criteria.topicTag) {
    const tag = extractTopicTag(entry.metadata);
    if (tag?.toLowerCase() !== criteria.topicTag.toLowerCase()) return false;
  }
  if (criteria.timeRange && !matchesTemporalConstraint(entry.timestamp, criteria.timeRange)) return false;
  return true;
}

/**
 * One `after` / `before` bound in ms: an ISO-style date first, then a relative phrase through the
 * same parser the query text uses (「最近30天」, "last 7 days", 上个月 …) — the bound is that window's
 * start, matching how a bare ISO date means the start of that day. Undefined when neither parses.
 */
function parseTimeBound(value: string): number | undefined {
  const ms = new Date(value).getTime();
  if (ms) return ms;
  // Normalise whitespace first: collapse runs, and drop spaces next to CJK so 「最近 7 天」 reads as 「最近7天」.
  const compact = value.trim().replace(/\s+/g, " ").replace(/ ?([\u4e00-\u9fff]) ?/g, "$1");
  const relative = parseTemporalQuery(compact).constraint;
  return relative?.startMs || relative?.endMs || undefined;
}

/** The `after` / `before` values that could not be parsed at all (search_memory reports these). */
export function unparsedTimeBounds(after?: string, before?: string): Array<{ param: "after" | "before"; value: string }> {
  const bad: Array<{ param: "after" | "before"; value: string }> = [];
  if (after && parseTimeBound(after) === undefined) bad.push({ param: "after", value: after });
  if (before && parseTimeBound(before) === undefined) bad.push({ param: "before", value: before });
  return bad;
}

/**
 * Parse search_memory's `after` / `before` strings into a constraint. Unparseable values are ignored
 * here (see `unparsedTimeBounds` for reporting them), and when neither side parses there is no constraint.
 */
export function explicitTimeRange(after?: string, before?: string): TemporalConstraint | undefined {
  if (!after && !before) return undefined;
  const startMs = after ? parseTimeBound(after) : undefined;
  const endMs = before ? parseTimeBound(before) : undefined;
  if (!startMs && !endMs) return undefined;
  return {
    type: (after && before) ? "range" : (after ? "after" : "before"),
    startMs,
    endMs,
    anchor: `${after || ""}..${before || ""}`,
  };
}

/**
 * Add the time window parsed from the query text (「最近30天」, "last 7 days") to the pool criteria, so it
 * is checked before the candidate cut like an explicit after/before. Both present → their intersection.
 */
export function withQueryTimeWindow(
  pool: CandidatePoolCriteria,
  queryWindow: TemporalConstraint | null | undefined,
): CandidatePoolCriteria {
  if (!queryWindow) return pool;
  const explicit = pool.timeRange;
  if (!explicit) return { ...pool, timeRange: queryWindow };
  const starts = [explicit.startMs, queryWindow.startMs].filter((v): v is number => Boolean(v));
  const ends = [explicit.endMs, queryWindow.endMs].filter((v): v is number => Boolean(v));
  const startMs = starts.length > 0 ? Math.max(...starts) : undefined;
  const endMs = ends.length > 0 ? Math.min(...ends) : undefined;
  return {
    ...pool,
    timeRange: {
      type: startMs && endMs ? "range" : (startMs ? "after" : "before"),
      startMs,
      endMs,
      anchor: `${explicit.anchor} & ${queryWindow.anchor}`,
    },
  };
}

function hasArchivedFlag(metadata: string | undefined): boolean {
  if (!metadata) return false;
  try {
    const parsed: unknown = JSON.parse(metadata);
    return typeof parsed === "object" && parsed !== null && (parsed as Record<string, unknown>).archived === true;
  } catch {
    return false;
  }
}

/**
 * Per-row check for the store loop. Without `includeArchived` a row must carry no `archived: true`
 * flag and an active evolution status — the same two checks the retriever applies later
 * (category/archived filter and `finalizeResults`' evolution filter), so moving them earlier only
 * frees slots that those rows would have wasted.
 */
export function candidateAcceptor(
  options: CandidatePoolCriteria & { includeArchived?: boolean },
): (entry: MemoryEntry) => boolean {
  const { includeArchived, validity, ...criteria } = options;
  const checkPool = hasPoolCriteria(criteria);
  return (entry) => {
    if (!includeArchived && (hasArchivedFlag(entry.metadata) || !isActiveMemory(entry.metadata))) return false;
    if (checkPool && !matchesPoolCriteria(entry, criteria)) return false;
    if (validity && validityVerdict(entry.metadata, entry.timestamp, { ...validity, includeArchived, now: Date.now() }) === "drop") {
      return false;
    }
    return true;
  };
}
