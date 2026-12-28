/**
 * 写入回执里的引用提示（2026-12-17，借鉴 CertMem arXiv 2612.24625 的「依赖失效」）。
 *
 * 失败形状：新写一条说「旧条 X 作废」，旧条却仍是 active，之后照样被检索出来当现状用。
 * 真实一例：2026-12-09 的记录写明 07db2a91 作废，07db2a91 没人改，12-11 又被当成现行说法。
 *
 * 不要求谁登记依赖：正文里本来就会点名别的记忆（8 位 id 或 canonicalKey），写入时读这些点名即可。
 *  - findSupersededButActive：本条说某条作废 / 被取代，而那条仍是 active 且没注明；
 *  - findCiters：本次改写了一条旧记忆，列出别的 active 条目里谁点名过它。
 * 只提示，不拦、不改、不降分——「点名」不等于「靠它成立」，要不要动由写的人判断。
 * 和 revision-guard 共用开关：RECALLNEST_REVISION_GUARD=off。
 */

import { extractCanonicalKey, normalizeCanonicalKey } from "./memory-boundaries.js";
import { isActiveMemory, parseEvolution } from "./memory-evolution.js";
import type { ScopeMatchMode } from "./scope-policy.js";
import type { MemoryEntry } from "./store.js";

/** 更短的 key 容易和普通英文词撞上。 */
const MIN_KEY_LENGTH = 14;
const MAX_CITERS = 5;

const SUPERSEDE_RE = /取代|推翻|作废|废止|过时|不再有效|superse(?:des|ded)/i;
/** 套话与否定：「要推翻它必须拿出……」「不算推翻」说的不是这次真的取代了谁。 */
const NOT_A_SUPERSEDE_RE = /(?:要|想|若|如|能|才|才算)推翻|推翻(?:条件|得|必须|须|需|时)|(?:不|没|未|没有)(?:算|是|构成|被|有)?(?:推翻|取代|作废|过时)/g;
/** 「见 X」「按 X」：X 是出处，不是被作废的那条。 */
const POINTER_BEFORE_RE = /(?:见|参见|详见|依据|按|看|改用|改看)(?:[^，,。；;]{0,12}|\s*[\w:.-]+\s*(?:与|和|、)\s*)$/;
/** 「本条已被 X 取代」：方向相反。 */
const PASSIVE_BEFORE_RE = /(?:被|由)[^，,。；;]{0,12}$/;
const PASSIVE_AFTER_RE = /^[^，,。；;]{0,8}(?:取代|替代|推翻)/;
/** 账本和踩坑记录写的是当时发生了什么：它们说的「作废」多半不是指被引的条目，被引条目变了也不用改它们。 */
const HISTORICAL_KEY_RE = /^(?:ledger|cases?)-/;
/** 条目开头自己就写明了，例如「已作废：……」。只看开头几个字，正文里提到别的东西退役不算。 */
const MARK_RE = /作废|已被取代|已过时|已撤销/g;
const MARK_WINDOW = 12;
/** 「不作废」「没有过时」「并未作废」：开头写的是它仍然有效。 */
const NEGATED_BEFORE_MARK_RE = /(?:不|未|没|没有|并非|无需|不用|不必)(?:会|算|能|该|是|要|曾|再)?$/;
const CLAUSE_BREAK_G = /[，,。；;：:！!？?]/g;
/** 「作废的是 0a1b2c3d 那条」：标记后面紧跟着说作废的是谁。 */
const MARK_OBJECT_RE = /^的(?:是|有|为)[:：]?\s*/;
const MARK_OBJECT_SLACK = 3;

/** 开头的作废标记：所在小句的起点、标记的起止下标；没有标记（或标记前面是否定）返回 null。 */
function headMark(text: string | null | undefined): { line: string; clauseStart: number; start: number; end: number } | null {
  const line = (text ?? "").split("\n", 1)[0];
  for (const m of line.matchAll(MARK_RE)) {
    if (m.index > MARK_WINDOW) break;
    if (NEGATED_BEFORE_MARK_RE.test(line.slice(0, m.index))) continue;
    let clauseStart = 0;
    for (const b of line.slice(0, m.index).matchAll(CLAUSE_BREAK_G)) clauseStart = b.index + 1;
    return { line, clauseStart, start: m.index, end: m.index + m[0].length };
  }
  return null;
}

function isMarkedAtHead(text: string | null | undefined): boolean {
  return headMark(text) !== null;
}

interface CitationIndex {
  byId: Map<string, MemoryEntry[]>;
  byKey: Map<string, MemoryEntry[]>;
}

function push(map: Map<string, MemoryEntry[]>, key: string, row: MemoryEntry): void {
  const list = map.get(key);
  if (list) list.push(row);
  else map.set(key, [row]);
}

function rowKey(row: Pick<MemoryEntry, "metadata">): string {
  return normalizeCanonicalKey(extractCanonicalKey(row.metadata) ?? "");
}

function buildIndex(rows: readonly MemoryEntry[]): CitationIndex {
  // 同一个 key 可以在不同 scope 各有一条，8 位 id 也可能相撞：都留着，点名时一起算。
  const byId = new Map<string, MemoryEntry[]>();
  const byKey = new Map<string, MemoryEntry[]>();
  for (const row of rows) {
    push(byId, row.id.slice(0, 8), row);
    const key = rowKey(row);
    if (key.length >= MIN_KEY_LENGTH) push(byKey, key, row);
  }
  return { byId, byKey };
}

function citationsIn(text: string, index: CitationIndex): Array<{ row: MemoryEntry; start: number; end: number }> {
  const out: Array<{ row: MemoryEntry; start: number; end: number }> = [];
  for (const m of text.matchAll(/(?<![0-9a-z])[0-9a-f]{8}(?![0-9a-z])/g)) {
    for (const row of index.byId.get(m[0]) ?? []) out.push({ row, start: m.index, end: m.index + m[0].length });
  }
  for (const m of text.matchAll(/[A-Za-z][\w:.-]{12,}\w/g)) {
    for (const row of index.byKey.get(normalizeCanonicalKey(m[0])) ?? []) out.push({ row, start: m.index, end: m.index + m[0].length });
  }
  return out;
}

export interface CitableStore {
  list(
    scopeFilter?: string[],
    category?: string,
    limit?: number,
    offset?: number,
    scopeMatch?: ScopeMatchMode,
    excludeScopes?: string[],
  ): Promise<MemoryEntry[]>;
}

/** 文件切片、账本切片、checkpoint 镜像由导入或快照维护，不归写记忆的人改；其余 scope 都要看，点名常跨 scope。 */
const MANAGED_SCOPES = ["memory", "memory:ledger", "checkpoint"];

export function listCitableRows(store: CitableStore): Promise<MemoryEntry[]> {
  return store.list(undefined, undefined, 100_000, 0, "family", MANAGED_SCOPES);
}

/** 引用所在的逗号小句里：只有否定的说法（negatedOnly），还是有真的作废词（real）。 */
function clauseVerdict(sentence: string, start: number, end: number): { negatedOnly: boolean; real: boolean } {
  let from = 0;
  for (const b of sentence.slice(0, start).matchAll(/[，,]/g)) from = b.index + 1;
  const rest = sentence.slice(end).search(/[，,]/);
  const clause = sentence.slice(from, rest < 0 ? sentence.length : end + rest);
  const stripped = clause.replace(NOT_A_SUPERSEDE_RE, "");
  const real = SUPERSEDE_RE.test(stripped);
  return { negatedOnly: stripped !== clause && !real, real };
}

/**
 * 本条自己是作废墓碑（「已作废：……」「【已被取代，日期】……」「本条已作废并入 0a1b2c3d」）。
 * 开头的标记说的是别的条目时不算：那条写在标记前面的同一小句里（「0a1b2c3d 作废，……」），
 * 或者紧跟在「作废的是」后面（「周报停发了，作废的是 0a1b2c3d 那条」）。
 */
function isOwnTombstone(text: string, index: CitationIndex): boolean {
  const mark = headMark(text);
  if (!mark) return false;
  if (citationsIn(mark.line.slice(mark.clauseStart, mark.start), index).length > 0) return false;
  const after = mark.line.slice(mark.end);
  const object = MARK_OBJECT_RE.exec(after);
  if (object && citationsIn(after, index).some((c) => c.start <= object[0].length + MARK_OBJECT_SLACK)) return false;
  return true;
}

/** 本条正文说它作废 / 取代了谁，而那条仍是 active、开头也没注明作废。 */
export function findSupersededButActive(written: MemoryEntry, rows: readonly MemoryEntry[]): MemoryEntry[] {
  if (HISTORICAL_KEY_RE.test(rowKey(written))) return [];
  const index = buildIndex(rows.filter((r) => r.id !== written.id && isActiveMemory(r.metadata)));
  if (isOwnTombstone(written.text, index)) return [];
  const hits = new Map<string, MemoryEntry>();
  for (const sentence of written.text.split(/[。；;！!？?\n]/)) {
    if (!SUPERSEDE_RE.test(sentence.replace(NOT_A_SUPERSEDE_RE, ""))) continue;
    const cited = citationsIn(sentence, index).map((c) => ({ ...c, ...clauseVerdict(sentence, c.start, c.end) }));
    for (const { row, start, end, negatedOnly } of cited) {
      const before = sentence.slice(0, start);
      if (POINTER_BEFORE_RE.test(before)) continue;
      if (PASSIVE_BEFORE_RE.test(before) && PASSIVE_AFTER_RE.test(sentence.slice(end))) continue;
      // 「不算推翻 A，但 B 作废」：A 的小句只有否定，句里真的作废词又有 B 接着，就不算说 A。
      // 没有别的条目接着（「A 不是过时，是整条作废」），那个作废词说的还是 A。
      if (negatedOnly && cited.some((o) => o.row.id !== row.id && o.real)) continue;
      if (isMarkedAtHead(row.text)) continue;
      hits.set(row.id, row);
    }
  }
  return [...hits.values()];
}

/** 别的 active 条目里谁点名过这一条（账本、踩坑记录、本会话刚写的不算）。 */
export function findCiters(
  revised: MemoryEntry,
  rows: readonly MemoryEntry[],
  sessionIds: ReadonlySet<string> = new Set(),
): MemoryEntry[] {
  const index = buildIndex([revised]);
  return rows.filter((row) =>
    row.id !== revised.id
    && !sessionIds.has(row.id)
    && isActiveMemory(row.metadata)
    && !HISTORICAL_KEY_RE.test(rowKey(row))
    && citationsIn(row.text, index).length > 0);
}

function label(row: MemoryEntry): string {
  return `${row.id.slice(0, 8)}（${extractCanonicalKey(row.metadata) ?? row.text.slice(0, 24)}）`;
}

/** rows 须含刚写的那条；调用方用 listCitableRows 取。 */
export function citationNotices(
  writtenId: string,
  rows: readonly MemoryEntry[],
  sessionIds: ReadonlySet<string> = new Set(),
): string[] {
  const written = rows.find((r) => r.id === writtenId);
  if (!written) return [];
  const notes: string[] = [];
  const stale = findSupersededButActive(written, rows);
  if (stale.length > 0) {
    notes.push(`⚠️ 正文说这些条目作废或被取代，但它们仍是现行，以后还会被搜出来当现状：${stale.map(label).join("、")}。整条作废就用它原来的 canonicalKey 改写；只废一部分，也在原条里注明。`);
  }
  if (parseEvolution(written.metadata, written.timestamp).version > 1) {
    const citers = findCiters(written, rows, sessionIds);
    if (citers.length > 0) {
      const more = citers.length > MAX_CITERS ? `（共 ${citers.length} 条，只列前 ${MAX_CITERS} 条）` : "";
      notes.push(`ℹ️ 这次改写了旧记忆，这些现行条目点名过它，结论变了的话看看它们还成不成立：${citers.slice(0, MAX_CITERS).map(label).join("、")}${more}`);
    }
  }
  return notes;
}
