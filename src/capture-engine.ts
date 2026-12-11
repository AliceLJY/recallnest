import { dispositionWroteMemory } from "./store-receipts.js";
import type { Embedder } from "./embedder.js";
import { detectLang, tokenizeFts } from "./language-hook.js";
import { generateAnchor } from "./anchor-generator.js";
import { normalizeTriggerTexts } from "./trigger-store.js";
import { extractErrorSignatures } from "./error-signature.js";
import { verifyWrite } from "./write-verifier.js";
// batchInternalDedup is available in ingest.ts for large-batch scenarios;
// persistMemoryBatch relies on per-item conflict detection (A-2) instead.
import { defaultEvolution, buildSupersedeMetadata, buildSupersedeMetadataForNew, buildPendingReviewMetadata, isActiveMemory, parseEvolution, patchEvolution, type EvolutionMetadata } from "./memory-evolution.js";
import {
  archiveBeliefVersion,
  BeliefTargetMissingError,
  buildSupersedingBeliefMetadata,
  replaceBeliefVersion,
  type BeliefReplaceDeps,
} from "./belief-history.js";
import { detectTopicTag, injectTopicTag } from "./topic-tag.js";
import { assignDefaultConfidence, type ConfidenceMetadata } from "./confidence-tracker.js";
import { parseDependsOnInput } from "./freshness.js";
import {
  type CaseMemoryInput,
  CaseMemoryInputSchema,
  type CaptureMemoryInput,
  CaptureMemoryInputSchema,
  type PromoteMemoryInput,
  PromoteMemoryInputSchema,
  type StoredCaseMemoryRecord,
  type StoredPromotedMemoryRecord,
  type StoredWorkflowPatternRecord,
  type StoredMemoryRecord,
  type StoreMemoryInput,
  StoreMemoryInputSchema,
  type WorkflowPatternInput,
  WorkflowPatternInputSchema,
  type DurableMemoryCategory,
  DURABLE_MEMORY_CATEGORIES,
  type WriteDisposition,
  type StoreMemorySource,
  parsePrivacyTier,
} from "./memory-schema.js";
import { deterministicId, type MemoryEntry, type MemoryStore } from "./store.js";
import {
  buildDefaultCanonicalKey,
  buildStructuredMemoryBoundary,
  CHECKPOINT_MIRROR_SCOPE,
  extractBoundaryMetadata,
  extractCanonicalKey,
  extractPromotedFrom,
  extractProvenanceHistory,
  getConflictPolicyForCategory,
  isDurableMemoryScope,
  isTranscriptScope,
  normalizeCanonicalKey,
  parseMetadataObject,
} from "./memory-boundaries.js";
import { buildConflictCandidateRecord, buildConflictFingerprint, reopenConflictCandidate } from "./conflict-engine.js";
import type { ConflictCandidateStore } from "./conflict-store.js";
import {
  inferPreferenceSlot,
  inferImplicitUsageSlot,
  samePreferenceSlot,
  type AtomicBrandItemPreferenceSlot,
  type PreferenceSlot,
  type ReplyStylePreferenceSlot,
  type ToolChoicePreferenceSlot,
} from "./preference-slots.js";
import { matchPreference, applyPreferenceMatch } from "./preference-matcher.js";
import type { LLMClient } from "./llm-client.js";
import type { KGExtractor } from "./kg-extractor.js";
import { scanForPII, redactSecrets } from "./pii-detector.js";
import type { AuditLogger } from "./audit-log.js";
import { checkAdmission, type ScopeRateLimiter, type AdmissionConfig } from "./admission-control.js";
import { resolveNoisePrototypeBank, type NoisePrototypeBank } from "./noise-prototype-bank.js";
import { tagNarrativeIfEnabled } from "./narrative-tagger.js";

type StoreDeps = Pick<MemoryStore, "store"> & Partial<Pick<MemoryStore, "list" | "update" | "getById" | "get" | "vectorSearch" | "upsert" | "replaceWithArchivedVersion">>;
type ConflictStoreDeps = Pick<ConflictCandidateStore, "save" | "replace" | "getOpenByFingerprint" | "getLatestByFingerprint">;

export interface PersistMemoryDeps {
  /** Called only after a content write succeeds; MCP uses it for session revision protection. */
  onMemoryWritten?: (id: string) => void;
  store: StoreDeps;
  embedder: Pick<Embedder, "embedPassage">;
  conflictStore?: ConflictStoreDeps;
  /** Tier 3.6: Optional LLM for preference matching */
  llm?: LLMClient | null;
  /** Tier 4.1: Optional KG triple extractor (async, non-blocking) */
  kgExtractor?: KGExtractor | null;
  /** F-1: Optional audit logger for recording store operations */
  auditLogger?: AuditLogger | null;
  /**
   * LME-8: Optional rate limiter for admission control. Not passed by any production
   * caller, so per-scope rate limiting is off by default (guarded by a source test in
   * admission-control.test.ts).
   */
  rateLimiter?: ScopeRateLimiter | null;
  /** LME-8: Optional admission config overrides */
  admissionConfig?: Partial<AdmissionConfig>;
  /**
   * Noise-prototype shadow experiment (mlp borrow). undefined → env-governed
   * shared instance (RECALLNEST_NOISE_PROTOTYPE, shadow default); null → off.
   * Shadow-only: it observes and logs, it never rejects.
   */
  noisePrototypeBank?: NoisePrototypeBank | null;
  /**
   * T-Mem triggers 侧表（2026-09-22）。写入失败只 warn 不阻塞主写入：
   * trigger 是召回入口不是证据，丢一次入口比丢一条记忆便宜得多。
   */
  triggerStore?: TriggerStoreDeps | null;
  /** 给 trigger 用的 query 侧批量嵌入；缺省退回逐条 embedPassage */
  embedQueryBatch?: (texts: string[]) => Promise<number[][]>;
}

/**
 * persistMemory 的结果：记录本身加上这次实际挂到宿主上的 trigger 条数。
 * 记录里的 `triggers` 是调用方传入的问法；有没有写进侧表只看 `triggersWritten`
 * （rejected / conflict / 偏好判重或合并时都是 0），回执按它报数。
 */
export type PersistedMemoryRecord = StoredMemoryRecord & { triggersWritten: number };

/** persistCaseMemory 的结果，`triggersWritten` 的含义同上（conflict 时是 0）。 */
export type PersistedCaseMemoryRecord = StoredCaseMemoryRecord & { triggersWritten: number };

export interface TriggerStoreDeps {
  upsertForMemory(
    memoryId: string,
    scope: string,
    texts: readonly string[],
    embed: (texts: string[]) => Promise<number[][]>,
  ): Promise<number>;
}

export interface DurableWriteInput {
  text: string;
  vector: number[];
  category: DurableMemoryCategory;
  scope: string;
  importance: number;
  metadata: string;
  canonicalKey: string;
  promotedFrom?: string;
  /** Every store entry point accepts all STORE_MEMORY_SOURCES; this used to list only three of them. */
  source: StoreMemorySource;
  sourceCategory?: string;
  sourceBoundary?: ReturnType<typeof extractBoundaryMetadata>;
  language?: string;
  fts_text?: string;
  /**
   * 显式同 key 修订的目标行（2026-09-24）：persistMemory 在本 scope 找到后传入。
   * 传入时写入端只拿这一行做全文判等与 latest-wins，不再按扫描结果选行——
   * 窗口外的确定性 id 分支遇同文会用新 metadata 覆盖版本链，修订路径不能走那两条。
   */
  revisionTarget?: MemoryEntry;
  /**
   * persistMemory 已扫过的同 key 结果；传入时写入端不再自扫，一次写入只扫一遍整表。
   * 必须是 findCanonicalMatches(store, key, 本次 scope) 的结果：写入端照样按 scope 再过滤一遍，
   * 别的 scope 的行混进来也不会被当成判等 / latest-wins / 跨类别冲突的对象。
   */
  precomputedMatches?: MemoryEntry[];
}

const CANONICAL_SCAN_LIMIT = 1000;
const PROVENANCE_HISTORY_LIMIT = 20;
const DURABLE_CATEGORY_SET = new Set<string>(DURABLE_MEMORY_CATEGORIES);

function resolveScope(input: { scope?: string; source: string }): string {
  if (!input.scope) {
    throw new Error("scope is required for durable memory writes");
  }
  return input.scope;
}

function normalizeMemoryText(text: string): string {
  return text.replace(/\s+/g, " ").trim().toLowerCase();
}

function resolveCanonicalKey(params: {
  category: DurableMemoryCategory;
  text?: string;
  title?: string;
  canonicalKey?: string;
}): string {
  const explicit = params.canonicalKey ? normalizeCanonicalKey(params.canonicalKey) : "";
  if (explicit) return explicit;
  return buildDefaultCanonicalKey({
    category: params.category,
    text: params.text,
    title: params.title,
  });
}

function mergeTags(...groups: string[][]): string[] {
  const merged: string[] = [];
  const seen = new Set<string>();
  for (const group of groups) {
    for (const item of group) {
      const normalized = item.trim().toLowerCase();
      if (!normalized || seen.has(normalized)) continue;
      seen.add(normalized);
      merged.push(item.trim());
    }
  }
  return merged.slice(0, 8);
}

// F-3b 覆盖结构化字段（2026-10-17）：原先只有拼好的正文过 redactSecrets，case / pattern 的
// metadata、tags、显式 canonicalKey、trigger 都是原始入参，密钥原样进库、进外部嵌入接口。
// scope 与 source 不动：scope 是路由键，source 是枚举。
// 这些字段里放的是名字（key、标签、问法），`workflow.database.recovery` 这类点分标识符照原样留下；
// 正文仍走默认规则，逐字节不变（已存行的确定性 id 靠它对得上）。
const FIELD_REDACTION = { keepIdentifiers: true } as const;

function redactField(value: string): string {
  return redactSecrets(value, FIELD_REDACTION).text;
}

/** 只在字段存在时给出覆盖项，没传的可选字段不多出一个值为 undefined 的键。 */
function redactOptional<K extends string>(key: K, value: string | undefined): Partial<Record<K, string>> {
  return value === undefined ? {} : ({ [key]: redactField(value) } as Partial<Record<K, string>>);
}

/** 逐项脱敏后按不分大小写去重：两个不同的密钥脱敏后是同一个占位。 */
function redactList(values: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const redacted = redactField(value);
    const key = redacted.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(redacted);
  }
  return out;
}

/**
 * 显式 canonicalKey 里有密钥就整个丢掉、退回按正文生成的默认 key，而不是换成占位：
 * 两条不相干的记忆脱敏后会撞成同一个 key，同 key 修订会把其中一条原位改写掉。
 * 必须在 normalizeCanonicalKey 之前做——规整会把 `ghp_` 改成 `ghp-`，之后就认不出了。
 */
function withoutSecretCanonicalKey<T extends { canonicalKey?: string }>(input: T): T {
  if (input.canonicalKey === undefined || redactSecrets(input.canonicalKey, FIELD_REDACTION).redacted === 0) return input;
  const { canonicalKey: _dropped, ...rest } = input;
  return rest as T;
}

function redactStoreMemoryFields(input: StoreMemoryInput): StoreMemoryInput {
  return withoutSecretCanonicalKey({
    ...input,
    tags: redactList(input.tags),
    ...redactOptional("topicTag", input.topicTag),
    ...(input.triggers ? { triggers: input.triggers.map(redactField) } : {}),
  });
}

function redactWorkflowPatternInput(input: WorkflowPatternInput): WorkflowPatternInput {
  return withoutSecretCanonicalKey({
    ...input,
    title: redactField(input.title),
    trigger: redactField(input.trigger),
    steps: input.steps.map(redactField),
    ...redactOptional("outcome", input.outcome),
    tools: redactList(input.tools),
    tags: redactList(input.tags),
  });
}

function redactCaseMemoryInput(input: CaseMemoryInput): CaseMemoryInput {
  const { debugFraming } = input;
  return withoutSecretCanonicalKey({
    ...input,
    title: redactField(input.title),
    problem: redactField(input.problem),
    ...redactOptional("context", input.context),
    solutionSteps: input.solutionSteps.map(redactField),
    ...redactOptional("outcome", input.outcome),
    tools: redactList(input.tools),
    tags: redactList(input.tags),
    ...(input.triggers ? { triggers: input.triggers.map(redactField) } : {}),
    ...(debugFraming
      ? {
          debugFraming: {
            ...debugFraming,
            ...redactOptional("whyPriorFixFailed", debugFraming.whyPriorFixFailed),
            ...redactOptional("defense", debugFraming.defense),
            ...redactOptional("systematicExtension", debugFraming.systematicExtension),
            ...redactOptional("knowledgeFix", debugFraming.knowledgeFix),
          },
        }
      : {}),
  });
}

export function buildStructuredMetadata(params: {
  source: string;
  tags: string[];
  capture: string;
  category: DurableMemoryCategory;
  canonicalKey: string;
  extra?: Record<string, unknown>;
  /** Optional: scope + text for narrative tagging (Phase 3) */
  narrativeInput?: { scope: string; text: string; sessionId?: string };
}): string {
  // HP-narrative: Tag with autobiographical narrative metadata when enabled
  const narrative = params.narrativeInput
    ? tagNarrativeIfEnabled({
        scope: params.narrativeInput.scope,
        text: params.narrativeInput.text,
        timestamp: Date.now(),
        sessionId: params.narrativeInput.sessionId,
      })
    : null;

  return JSON.stringify({
    source: params.source,
    tags: params.tags,
    capture: params.capture,
    boundary: buildStructuredMemoryBoundary(params.category),
    canonicalKey: params.canonicalKey,
    evolution: defaultEvolution(),
    ...params.extra,
    ...(narrative ? { narrative } : {}),
  });
}

function buildPreferenceSlotExtra(
  category: DurableMemoryCategory,
  text: string,
): Record<string, unknown> | undefined {
  if (category !== "preferences") return undefined;
  const slot = inferPreferenceSlot(text);
  return slot ? { preferenceSlot: slot } : undefined;
}

function mergeExtra(...extras: Array<Record<string, unknown> | undefined>): Record<string, unknown> | undefined {
  const merged = Object.assign({}, ...extras.filter(Boolean));
  return Object.keys(merged).length > 0 ? merged : undefined;
}

function extractPreferenceSlot(metadata?: string): PreferenceSlot | null {
  const parsed = parseMetadataObject(metadata);
  const slot = parsed?.preferenceSlot;
  if (!slot || typeof slot !== "object") return null;

  const record = slot as Record<string, unknown>;
  if (
    record.type === "brand-item" &&
    typeof record.brand === "string" &&
    typeof record.item === "string"
  ) {
    return {
      type: "brand-item",
      brand: record.brand,
      item: record.item,
    };
  }

  if (
    record.type === "reply-style" &&
    Array.isArray(record.traits)
  ) {
    const traits = record.traits
      .filter((value): value is string => typeof value === "string")
      .map((value) => value.trim().toLowerCase())
      .filter(Boolean);
    if (traits.length === 0) return null;
    return {
      type: "reply-style",
      traits: Array.from(new Set(traits)).sort(),
    } satisfies ReplyStylePreferenceSlot;
  }

  if (
    record.type === "tool-choice" &&
    typeof record.preferredTool === "string" &&
    typeof record.avoidedTool === "string"
  ) {
    const preferredTool = record.preferredTool.trim().toLowerCase();
    const avoidedTool = record.avoidedTool.trim().toLowerCase();
    if (!preferredTool || !avoidedTool || preferredTool === avoidedTool) return null;
    return {
      type: "tool-choice",
      preferredTool,
      avoidedTool,
    } satisfies ToolChoicePreferenceSlot;
  }

  return null;
}

function parsePreferenceSlotFromCanonicalKey(canonicalKey?: string | null): PreferenceSlot | null {
  if (!canonicalKey || !canonicalKey.startsWith("preferences:")) return null;

  if (canonicalKey.startsWith("preferences:brand-item:")) {
    const [, , brand, ...rest] = canonicalKey.split(":");
    const item = rest.join(":");
    if (!brand || !item) return null;
    return {
      type: "brand-item",
      brand,
      item,
    } satisfies AtomicBrandItemPreferenceSlot;
  }

  if (canonicalKey.startsWith("preferences:reply-style:")) {
    const [, , ...traits] = canonicalKey.split(":");
    const normalizedTraits = traits
      .map((value) => value.trim().toLowerCase())
      .filter(Boolean);
    if (normalizedTraits.length === 0) return null;
    return {
      type: "reply-style",
      traits: Array.from(new Set(normalizedTraits)).sort(),
    } satisfies ReplyStylePreferenceSlot;
  }

  if (canonicalKey.startsWith("preferences:tool-choice:")) {
    const [, , preferredTool, marker, ...rest] = canonicalKey.split(":");
    const avoidedTool = rest.join(":").trim().toLowerCase();
    if (marker !== "over" || !preferredTool || !avoidedTool) return null;
    return {
      type: "tool-choice",
      preferredTool: preferredTool.trim().toLowerCase(),
      avoidedTool,
    } satisfies ToolChoicePreferenceSlot;
  }

  return null;
}

function shouldAutoCollapsePromotionConflict(
  params: DurableWriteInput,
  existing: MemoryEntry,
): boolean {
  if (!params.promotedFrom || params.category !== "preferences") {
    return false;
  }

  const incomingSlot =
    extractPreferenceSlot(params.metadata) ||
    inferPreferenceSlot(params.text) ||
    parsePreferenceSlotFromCanonicalKey(params.canonicalKey);

  const existingSlot =
    extractPreferenceSlot(existing.metadata) ||
    inferPreferenceSlot(existing.text) ||
    parsePreferenceSlotFromCanonicalKey(extractCanonicalKey(existing.metadata));

  return samePreferenceSlot(existingSlot, incomingSlot);
}

function mergePromotionObservationMetadata(
  existingMetadata: string | undefined,
  incomingMetadata: string,
  observedAt: string,
): {
  metadata: string;
  changed: boolean;
} {
  const parsed = parseMetadataObject(existingMetadata) ?? {};
  const incomingObservation = extractPromotedFrom(incomingMetadata);
  if (!incomingObservation) {
    return {
      metadata: existingMetadata || JSON.stringify(parsed),
      changed: false,
    };
  }

  const mergedHistory = [...extractProvenanceHistory(existingMetadata)];
  const existingIndex = mergedHistory.findIndex((item) => item.memoryId === incomingObservation.memoryId);

  if (existingIndex >= 0) {
    const current = mergedHistory[existingIndex];
    mergedHistory[existingIndex] = {
      ...incomingObservation,
      ...current,
      observedAt: current?.observedAt || observedAt,
    };
  } else {
    mergedHistory.push({
      ...incomingObservation,
      observedAt,
    });
  }

  const nextMetadata = JSON.stringify({
    ...parsed,
    provenanceHistory: mergedHistory.slice(-PROVENANCE_HISTORY_LIMIT),
    provenanceHistoryCount: mergedHistory.length,
  });

  return {
    metadata: nextMetadata,
    changed: nextMetadata !== (existingMetadata || "{}"),
  };
}

async function appendPromotionObservationToExistingEntry(
  store: StoreDeps,
  existing: MemoryEntry,
  incomingMetadata: string,
): Promise<MemoryEntry> {
  if (!store.update) return existing;

  const timestamp = Date.now();
  const observedAt = new Date(timestamp).toISOString();
  const merged = mergePromotionObservationMetadata(existing.metadata, incomingMetadata, observedAt);
  if (!merged.changed) {
    return existing;
  }

  const updated = await store.update(existing.id, {
    metadata: merged.metadata,
    timestamp,
  });
  if (!updated) {
    throw new Error(`Failed to append promotion provenance to durable memory ${existing.id}`);
  }
  return updated;
}

function buildWorkflowPatternText(input: WorkflowPatternInput): string {
  const lines = [
    `Workflow pattern: ${input.title}`,
    `Use when: ${input.trigger}`,
    "Steps:",
    ...input.steps.map((step, index) => `${index + 1}. ${step}`),
  ];
  if (input.tools.length > 0) {
    lines.push(`Tools: ${input.tools.join(", ")}`);
  }
  if (input.outcome) {
    lines.push(`Outcome: ${input.outcome}`);
  }
  return lines.join("\n");
}

function buildCaseMemoryText(input: CaseMemoryInput): string {
  const lines = [
    `Case: ${input.title}`,
    `Problem: ${input.problem}`,
  ];
  if (input.context) {
    lines.push(`Context: ${input.context}`);
  }
  lines.push("Solution:");
  lines.push(...input.solutionSteps.map((step, index) => `${index + 1}. ${step}`));
  if (input.tools.length > 0) {
    lines.push(`Tools: ${input.tools.join(", ")}`);
  }
  if (input.outcome) {
    lines.push(`Outcome: ${input.outcome}`);
  }
  return lines.join("\n");
}

function toStoredRecord(
  input: StoreMemoryInput,
  entry: { id: string; timestamp: number; scope: string },
  disposition: WriteDisposition,
  canonicalKey: string,
  conflictId?: string,
): StoredMemoryRecord {
  return {
    ...input,
    canonicalKey,
    resolvedScope: entry.scope,
    id: entry.id,
    storedAt: new Date(entry.timestamp).toISOString(),
    disposition,
    ...(conflictId ? { conflictId } : {}),
  };
}

function ensureDurableCategory(value: string): DurableMemoryCategory {
  if (!DURABLE_CATEGORY_SET.has(value)) {
    return "events";
  }
  return value as DurableMemoryCategory;
}

/**
 * 本 scope 里同 canonicalKey 的活跃 durable 行。
 *
 * 2026-11-01：只认 `entry.scope === scope`（精确相等，不按家族）。原先扫所有 scope，在 B 里第一次写某个 key、
 * A 里已有同 key 时会用 B 的正文改写 A 的行（latest-wins）；全文相同时在 B 返回 A 那一行的 deduped，B 什么都没写；
 * 跨类别时把 A 的行拿去开冲突。确定性 id 本来就是 deterministicId(scope, key)，两个 scope 的同 key 是两行，
 * 这里与它对齐。扫描窗口（最近 CANONICAL_SCAN_LIMIT 行，跨全部 scope）不变，过滤在扫完之后做，
 * 同 scope 内能看到哪些行与改前逐行相同；窗口外的行仍由 writeDurableEntry 按确定性 id 直查。
 */
async function findCanonicalMatches(
  store: StoreDeps,
  canonicalKey: string,
  scope: string,
): Promise<MemoryEntry[]> {
  if (!store.list) return [];
  // Checkpoint-mirror rows are session layer (never a match below) but carry recent timestamps;
  // keep them out of the newest-N window so they cannot push durable rows out of it.
  const entries = await store.list(undefined, undefined, CANONICAL_SCAN_LIMIT, 0, undefined, [CHECKPOINT_MIRROR_SCOPE]);
  return entries.filter((entry) => {
    if (entry.scope !== scope) return false;
    const boundary = extractBoundaryMetadata(entry.metadata);
    if (boundary?.layer !== "durable") return false;
    // Belief-history rows carry the same canonicalKey as the live row they were copied
    // from. Without this guard they'd be treated as dedupe/conflict targets — so rewriting
    // a belief back to an older wording would look like a duplicate, not a change.
    if (!isActiveMemory(entry.metadata)) return false;
    return extractCanonicalKey(entry.metadata) === canonicalKey;
  });
}

/**
 * 「显式同 key 修订」的判定（2026-09-24，互审见 AI产出/2026-09-24-recallnest-同key偏好修订/）。
 *
 * 只扫一次整表；扫描结果不论是否找到目标行都交给 writeDurableEntry 复用，写入端不再自扫。
 * 目标行 = 同 scope、同 canonicalKey、同类别、活跃、durable。同 scope 里若还有同 key 的
 * 其他类别活跃行，不当修订（target=null），让原路径照旧产生跨类别冲突。
 */
async function resolveSameKeyRevision(
  store: StoreDeps,
  scope: string,
  canonicalKey: string,
  category: DurableMemoryCategory,
): Promise<{ matches: MemoryEntry[]; target: MemoryEntry | null }> {
  const matches = await findCanonicalMatches(store, canonicalKey, scope);
  if (matches.some((entry) => entry.category !== category)) return { matches, target: null };
  const inScan = matches
    .filter((entry) => entry.category === category)
    .sort((a, b) => b.timestamp - a.timestamp)[0];
  if (inScan) return { matches, target: inScan };
  // 扫描窗口（最近 CANONICAL_SCAN_LIMIT 行，store.list 按 timestamp 倒序）外的旧行：按确定性 id 直查。
  // durable 判定比 writeDurableEntry 自己的 id 回查严格，有意为之——只把确认合格的行当修订目标；
  // 判定失败时 target=null，写入照旧走原逻辑。
  if (!store.getById) return { matches, target: null };
  const row = await store.getById(deterministicId(scope, canonicalKey));
  const qualifies =
    row !== null &&
    row.scope === scope &&
    row.category === category &&
    extractBoundaryMetadata(row.metadata)?.layer === "durable" &&
    isActiveMemory(row.metadata);
  return { matches, target: qualifies ? row : null };
}

/** store 能在一次持锁里归档并覆盖（真实 MemoryStore）时给出 replaceBeliefVersion 的依赖；窄 store（测试替身）返回 null */
function atomicBeliefDeps(deps: PersistMemoryDeps): BeliefReplaceDeps | null {
  const { store } = deps;
  const replace = store.replaceWithArchivedVersion;
  if (!replace) return null;
  return {
    store: {
      replaceWithArchivedVersion: replace.bind(store),
      ...(store.getById ? { getById: store.getById.bind(store) } : {}),
    },
    embedder: deps.embedder,
  };
}

/**
 * latest-wins 的原位替换：先把旧版本归档成 superseded 历史行，再把新文本写回同一 id。
 * 原地覆盖曾经连旧文本带向量一起删掉，「上个月我信的是什么」因此无从回答。
 *
 * 2026-10-17：store 有 replaceWithArchivedVersion（真实 MemoryStore）时，重读原行、写历史行、覆盖原行在同一次
 * store-write 持锁里完成。原行在找到它之后被别的进程删掉（forget 等）→ 什么都不写，抛 BeliefTargetMissingError；
 * 原先会先留下一条指向不存在原行的历史行，再报 `Failed to update canonical memory`。
 * 只有 update 的窄 store（测试替身）退回原来的两次写。
 */
async function replaceBeliefInPlace(
  deps: PersistMemoryDeps,
  latest: MemoryEntry,
  params: DurableWriteInput,
): Promise<{ entry: MemoryEntry; disposition: "updated" | "promoted"; supersededPrevious: true }> {
  const disposition = params.promotedFrom ? "promoted" : "updated";
  const buildUpdates = (previousEvo: EvolutionMetadata, historyId: string, now: number) => ({
    text: params.text,
    vector: params.vector,
    importance: params.importance,
    category: params.category,
    // Merge rather than replace: a bare params.metadata would wipe the evolution block
    // (version, access stats, supersede links) along with the text.
    metadata: buildSupersedingBeliefMetadata(params.metadata, previousEvo, historyId, now),
    timestamp: now,
    ...(params.language ? { language: params.language } : {}),
    ...(params.fts_text ? { fts_text: params.fts_text } : {}),
  });

  const atomic = atomicBeliefDeps(deps);
  if (atomic) {
    const result = await replaceBeliefVersion(
      atomic,
      latest,
      ({ previousEvolution, historyId, now }) => buildUpdates(previousEvolution, historyId, now),
    );
    if (result.status !== "replaced") throw new BeliefTargetMissingError(latest.id);
    return { entry: result.entry, disposition, supersededPrevious: true };
  }

  if (!deps.store.update) {
    throw new Error(`store.update is required to replace canonical memory ${latest.id}`);
  }
  const now = Date.now();
  const previousEvo = parseEvolution(latest.metadata, latest.timestamp);
  const { historyId } = await archiveBeliefVersion(
    { store: deps.store, embedder: deps.embedder },
    latest,
    { now },
  );

  const updated = await deps.store.update(latest.id, buildUpdates(previousEvo, historyId, now));
  if (!updated) {
    throw new Error(`Failed to update canonical memory ${latest.id}`);
  }
  return { entry: updated, disposition, supersededPrevious: true };
}

export async function writeDurableEntry(
  deps: PersistMemoryDeps,
  params: DurableWriteInput,
): ReturnType<typeof writeDurableEntryInner> {
  const result = await writeDurableEntryInner(deps, params);
  if (dispositionWroteMemory(result.disposition)) {
    deps.onMemoryWritten?.(result.entry.id);
  }
  return result;
}

async function writeDurableEntryInner(
  deps: PersistMemoryDeps,
  params: DurableWriteInput,
): Promise<{
  entry: MemoryEntry;
  disposition: "stored" | "updated" | "deduped" | "promoted" | "conflict";
  conflictId?: string;
  /**
   * True when this write REPLACED the content of an existing canonical row
   * (a belief version was archived). Two different paths can do that — the
   * latest-wins branch reports `updated`, while the deterministic-id branch
   * below still reports `stored` — so disposition alone cannot tell them
   * apart. Consumers that mirror memory content elsewhere (KG triples) must
   * drop the old projection when this is set.
   */
  supersededPrevious?: boolean;
}> {
  const conflictPolicy = getConflictPolicyForCategory(params.category);

  // 显式同 key 修订：只拿 persistMemory 在本 scope 找到的那一行做判等与原位替换。
  // 写之前按 id 重读一次——F2 干扰预警可能刚改过它的 metadata；已不再活跃就退回原逻辑。
  if (params.revisionTarget && !params.promotedFrom && conflictPolicy === "latest-wins" && deps.store.update) {
    const fresh = deps.store.getById ? await deps.store.getById(params.revisionTarget.id) : params.revisionTarget;
    if (fresh && isActiveMemory(fresh.metadata)) {
      if (normalizeMemoryText(fresh.text) === normalizeMemoryText(params.text)) {
        return { entry: fresh, disposition: "deduped" };
      }
      return await replaceBeliefInPlace(deps, fresh, params);
    }
  }

  // 只看本 scope（见 findCanonicalMatches）。precomputedMatches 也再过滤一遍：它是调用方传进来的，
  // 混进别的 scope 的行就会重新出现跨 scope 改写 / 判重。
  const matches = (params.precomputedMatches ?? await findCanonicalMatches(deps.store, params.canonicalKey, params.scope))
    .filter((entry) => entry.scope === params.scope);
  const categoryMatches = matches.filter((entry) => entry.category === params.category);
  const crossCategoryMatches = matches.filter((entry) => entry.category !== params.category);
  const normalizedIncoming = normalizeMemoryText(params.text);
  const exact = categoryMatches.find((entry) => normalizeMemoryText(entry.text) === normalizedIncoming);

  if (crossCategoryMatches.length > 0 && deps.conflictStore) {
    const latest = [...crossCategoryMatches].sort((a, b) => b.timestamp - a.timestamp)[0];
    return await openCrossCategoryConflict(deps.conflictStore, params, latest);
  }

  if (exact) {
    const entry = params.promotedFrom
      ? await appendPromotionObservationToExistingEntry(deps.store, exact, params.metadata)
      : exact;
    return {
      entry,
      disposition: params.promotedFrom ? "promoted" : "deduped",
    };
  }

  if (conflictPolicy === "latest-wins" && categoryMatches.length > 0 && deps.store.update) {
    const latest = [...categoryMatches].sort((a, b) => b.timestamp - a.timestamp)[0];
    if (params.promotedFrom) {
      if (shouldAutoCollapsePromotionConflict(params, latest)) {
        const entry = await appendPromotionObservationToExistingEntry(deps.store, latest, params.metadata);
        return {
          entry,
          disposition: "promoted",
        };
      }

      if (deps.conflictStore) {
        return await openPromotionConflict(deps.conflictStore, params, latest);
      }
    }

    // latest-wins is where beliefs change: archive the version being replaced, then write in place.
    return await replaceBeliefInPlace(deps, latest, params);
  }

  // No canonical match was found, so this falls through to store(). With a canonicalKey the
  // id is deterministic and store() upserts on id — so a row already sitting at that id is
  // overwritten here without ever reaching the latest-wins branch above. findCanonicalMatches
  // only scans the most recent CANONICAL_SCAN_LIMIT rows, so any canonical row older than that
  // window lands on this path. Look it up by id directly, which no scan limit can hide.
  const targetId = params.canonicalKey
    ? durableEntryId(params.scope, params.canonicalKey)
    : undefined;
  let metadataForStore = params.metadata;
  let supersededPrevious = false;

  if (targetId && deps.store.getById) {
    const rowAtTargetId = await deps.store.getById(targetId);
    const normalizedIncomingText = normalizeMemoryText(params.text);
    // 那一行活跃、且已经是这段正文：与上面 exact 命中同样处理（promotedFrom 时追加晋升来源、报 promoted，否则 deduped），
    // 不落到 store()——store() 用 params.metadata 整行覆盖，会抹掉它的 evolution（version / supersedes）。
    // 扫描窗口外的 canonical 行只会走到这里，exact 分支看不见它（2026-10-17 owner review）。
    // 不活跃的同文行（auto-gc / 对账原地 archived、consolidated，id 不变）不去重：findCanonicalMatches 把它们滤掉了才会
    // 走到这里，去重会让它照旧不活跃、默认召回看不见。它和异文一样走下面的替换——留历史行、原行设回 active
    // （promotedFrom 也一样：appendPromotionObservationToExistingEntry 不会把它重新激活）。
    const sameText = async (existing: MemoryEntry) => params.promotedFrom
      ? { entry: await appendPromotionObservationToExistingEntry(deps.store, existing, params.metadata), disposition: "promoted" as const }
      : { entry: existing, disposition: "deduped" as const };
    const isLiveSameText = (row: MemoryEntry) =>
      isActiveMemory(row.metadata) && normalizeMemoryText(row.text) === normalizedIncomingText;
    // 窗口外的行要过和窗口内一样的判定（R1 Codex P1 / R3 Codex，2026-11-01）。先按 findCanonicalMatches 同一套资格认它：
    // 同 scope（id 已含 scope）、durable 层、活跃、key 相同——evidence 行、历史行、别的 key 的行都不算 canonical 同 key，
    // 照旧走下面的同文 / 替换。认了之后与扫描命中那条路逐一对应：
    //   跨类别（同文异文都算）→ 冲突；晋升、同槽位 → 追加来源不改正文（promoted）；晋升、不同槽位 → 冲突；
    //   其余（同类别同文 → deduped / promoted，非晋升异文 → 原位替换）照旧。改前这条路只有同文和替换两种去向。
    const canonicalRow =
      rowAtTargetId &&
      isActiveMemory(rowAtTargetId.metadata) &&
      extractBoundaryMetadata(rowAtTargetId.metadata)?.layer === "durable" &&
      extractCanonicalKey(rowAtTargetId.metadata) === params.canonicalKey
        ? rowAtTargetId
        : null;
    if (canonicalRow && canonicalRow.category !== params.category && deps.conflictStore) {
      return await openCrossCategoryConflict(deps.conflictStore, params, canonicalRow);
    }
    if (rowAtTargetId && isLiveSameText(rowAtTargetId)) {
      return await sameText(rowAtTargetId);
    }
    if (canonicalRow && canonicalRow.category === params.category && params.promotedFrom && conflictPolicy === "latest-wins") {
      if (shouldAutoCollapsePromotionConflict(params, canonicalRow)) {
        const entry = await appendPromotionObservationToExistingEntry(deps.store, canonicalRow, params.metadata);
        return { entry, disposition: "promoted" };
      }
      if (deps.conflictStore) {
        return await openPromotionConflict(deps.conflictStore, params, canonicalRow);
      }
    }
    const atomic = atomicBeliefDeps(deps);
    if (rowAtTargetId && atomic) {
      // 归档与覆盖同一次持锁（2026-10-17）。写入的字段与默认值照下面 store() 的那一份：text 换了，
      // language / fts_text 不能沿用旧行的。原行在锁内重读时已不在（被 forget 等删掉）→ 不留历史行，
      // 落到下面的 store() 当新行写入——原先这里会把已删内容写成一条历史行；锁内重读发现正文已与新的相同 → deduped。
      const replaced = await replaceBeliefVersion(
        atomic,
        rowAtTargetId,
        ({ previousEvolution, historyId, now }) => ({
          text: params.text,
          vector: params.vector,
          category: params.category,
          importance: params.importance,
          metadata: buildSupersedingBeliefMetadata(params.metadata, previousEvolution, historyId, now),
          timestamp: now,
          language: params.language || "en",
          fts_text: params.fts_text || params.text,
        }),
        { skip: isLiveSameText },
      );
      if (replaced.status === "replaced") {
        return {
          entry: replaced.entry,
          disposition: params.promotedFrom ? "promoted" : "stored",
          supersededPrevious: true,
        };
      }
      if (replaced.status === "unchanged") {
        // 锁内重读发现那一行活跃、且已经是这段正文（别的进程刚写过同文、带着它自己的版本链）：同上，不再 store()
        return await sameText(replaced.current);
      }
    } else if (rowAtTargetId) {
      const now = Date.now();
      const previousEvo = parseEvolution(rowAtTargetId.metadata, rowAtTargetId.timestamp);
      const { historyId } = await archiveBeliefVersion(
        { store: deps.store, embedder: deps.embedder },
        rowAtTargetId,
        { now },
      );
      metadataForStore = buildSupersedingBeliefMetadata(params.metadata, previousEvo, historyId, now);
      supersededPrevious = true;
    }
  }

  const stored = await deps.store.store({
    id: targetId,
    text: params.text,
    vector: params.vector,
    category: params.category,
    scope: params.scope,
    importance: params.importance,
    metadata: metadataForStore,
    ...(params.language ? { language: params.language } : {}),
    ...(params.fts_text ? { fts_text: params.fts_text } : {}),
  });

  return {
    entry: stored,
    disposition: params.promotedFrom ? "promoted" : "stored",
    supersededPrevious,
  };
}

/**
 * 带 canonicalKey 的 durable 行落库时的 id（writeDurableEntry 的 store() 用它）。
 * persistMemory 在落库前要引用新行 id（A-2 给旧行写 supersededBy、排除自己）时也用这一个，别另算。
 */
function durableEntryId(scope: string, canonicalKey: string): string {
  return deterministicId(scope, canonicalKey);
}

type DurableWriteResult = Awaited<ReturnType<typeof writeDurableEntry>>;

/** 同 key 落在别的类别上：登记 canonical_key_conflicts_with_existing_durable，不动既有行。 */
async function openCrossCategoryConflict(
  conflictStore: ConflictStoreDeps,
  params: DurableWriteInput,
  latest: MemoryEntry,
): Promise<DurableWriteResult> {
  const fingerprint = buildConflictFingerprint({
    canonicalKey: params.canonicalKey,
    existingMemoryId: latest.id,
    incomingText: params.text,
    sourceMemoryId: params.promotedFrom,
  });
  const conflict = await ensureConflictCandidate(conflictStore, {
    canonicalKey: params.canonicalKey,
    category: params.category,
    fingerprint,
    reason: "canonical_key_conflicts_with_existing_durable",
    existing: {
      memoryId: latest.id,
      text: latest.text,
      category: latest.category,
      scope: latest.scope,
      importance: latest.importance,
      metadata: latest.metadata || "{}",
      boundary: extractBoundaryMetadata(latest.metadata),
      canonicalKey: extractCanonicalKey(latest.metadata) || params.canonicalKey,
    },
    incoming: {
      text: params.text,
      category: params.category,
      scope: params.scope,
      importance: params.importance,
      metadata: params.metadata,
      source: params.source,
      ...(params.promotedFrom ? { sourceMemoryId: params.promotedFrom } : {}),
      ...(params.sourceCategory ? { sourceCategory: params.sourceCategory } : {}),
      ...(params.sourceBoundary ? { sourceBoundary: params.sourceBoundary } : {}),
    },
  });
  return { entry: latest, disposition: "conflict", conflictId: conflict.conflictId };
}

/** 晋升撞上同 key 的既有 durable 行、且不是同一槽位：登记 promotion_conflicts_with_existing_durable。 */
async function openPromotionConflict(
  conflictStore: ConflictStoreDeps,
  params: DurableWriteInput,
  latest: MemoryEntry,
): Promise<DurableWriteResult> {
  const fingerprint = buildConflictFingerprint({
    canonicalKey: params.canonicalKey,
    existingMemoryId: latest.id,
    incomingText: params.text,
    sourceMemoryId: params.promotedFrom,
  });
  const conflict = await ensureConflictCandidate(conflictStore, {
    canonicalKey: params.canonicalKey,
    category: params.category,
    fingerprint,
    reason: "promotion_conflicts_with_existing_durable",
    existing: {
      memoryId: latest.id,
      text: latest.text,
      category: latest.category,
      scope: latest.scope,
      importance: latest.importance,
      metadata: latest.metadata || "{}",
      boundary: extractBoundaryMetadata(latest.metadata),
      canonicalKey: extractCanonicalKey(latest.metadata) || params.canonicalKey,
    },
    incoming: {
      text: params.text,
      category: params.category,
      scope: params.scope,
      importance: params.importance,
      metadata: params.metadata,
      source: params.source,
      sourceMemoryId: params.promotedFrom,
      sourceCategory: params.sourceCategory,
      sourceBoundary: params.sourceBoundary,
    },
  });
  return { entry: latest, disposition: "conflict", conflictId: conflict.conflictId };
}

async function ensureConflictCandidate(
  conflictStore: ConflictStoreDeps,
  input: Parameters<typeof buildConflictCandidateRecord>[0],
) {
  const parsed = buildConflictCandidateRecord(input);
  const open = await conflictStore.getOpenByFingerprint(parsed.fingerprint);
  if (open) {
    return open;
  }

  const latest = await conflictStore.getLatestByFingerprint(parsed.fingerprint);
  if (latest) {
    return conflictStore.replace(reopenConflictCandidate({
      ...latest,
      category: parsed.category,
      reason: parsed.reason,
      existing: parsed.existing,
      incoming: parsed.incoming,
      updatedAt: parsed.updatedAt,
    }));
  }

  return conflictStore.save(parsed);
}

function inferPromotedCategory(
  input: PromoteMemoryInput,
  sourceEntry: MemoryEntry,
): DurableMemoryCategory {
  if (input.category) return input.category;

  const boundary = extractBoundaryMetadata(sourceEntry.metadata);
  if (boundary?.originalCategory) return boundary.originalCategory;

  return ensureDurableCategory(sourceEntry.category);
}

function buildStoreMemoryMetadata(input: StoreMemoryInput, canonicalKey: string): string {
  const anchor = generateAnchor(input.text);
  const anchorExtra = anchor ? { anchor } : undefined;
  // T-Mem triggers：文本副本进 metadata（侧表可由它重建），向量进 memory_triggers 侧表
  const triggers = normalizeTriggerTexts(input.triggers);
  const triggerExtra = triggers.length > 0 ? { triggers } : undefined;
  // HP-ethics: Include privacyTier in metadata if non-default
  const privacyExtra = input.privacyTier && input.privacyTier !== "durable"
    ? { privacyTier: input.privacyTier }
    : undefined;
  return buildStructuredMetadata({
    source: input.source,
    tags: input.tags,
    capture: "store_memory_schema_v1",
    category: input.category,
    canonicalKey,
    extra: mergeExtra(buildPreferenceSlotExtra(input.category, input.text), anchorExtra, privacyExtra, triggerExtra),
    narrativeInput: { scope: input.scope, text: input.text },
  });
}

function buildWorkflowPatternMetadata(
  input: WorkflowPatternInput,
  tags: string[],
  canonicalKey: string,
): string {
  const wpExtra: Record<string, unknown> = {
    workflowPattern: {
      title: input.title,
      trigger: input.trigger,
      steps: input.steps,
      outcome: input.outcome,
      tools: input.tools,
    },
  };
  const anchor = generateAnchor(input.title + ": " + input.trigger, wpExtra);
  if (anchor) wpExtra.anchor = anchor;
  return buildStructuredMetadata({
    source: input.source,
    tags,
    capture: "workflow_pattern_schema_v1",
    category: "patterns",
    canonicalKey,
    extra: wpExtra,
    narrativeInput: { scope: input.scope, text: input.title + ": " + input.trigger },
  });
}

function buildCaseMemoryMetadata(
  input: CaseMemoryInput,
  tags: string[],
  canonicalKey: string,
): string {
  const cmExtra: Record<string, unknown> = {
    caseMemory: {
      title: input.title,
      problem: input.problem,
      context: input.context,
      solutionSteps: input.solutionSteps,
      outcome: input.outcome,
      tools: input.tools,
    },
  };
  // A1: error-signature 指纹（读写对称，P3-A 检索复用同一抽取器）。
  // 在 build metadata 前算好作为 extra 写入，不 post-write update（Codex 验证要求）。
  const errorSignature = extractErrorSignatures({
    problem: input.problem,
    context: input.context,
    outcome: input.outcome,
    solutionSteps: input.solutionSteps,
  });
  if (errorSignature.length > 0) cmExtra.error_signature = errorSignature;
  // A1: break-loop 五维（可选，向后兼容；不提供则普通 case）。
  if (input.debugFraming) cmExtra.debugFraming = input.debugFraming;
  const anchor = generateAnchor(input.title + ": " + input.problem, cmExtra);
  if (anchor) cmExtra.anchor = anchor;
  // T-Mem triggers：文本副本进 metadata（侧表可由它重建），约定同 buildStoreMemoryMetadata。
  // 放在 anchor 之后：加 triggers 不改变已有 case 的 anchor。
  const triggers = normalizeTriggerTexts(input.triggers);
  if (triggers.length > 0) cmExtra.triggers = triggers;
  return buildStructuredMetadata({
    source: input.source,
    tags,
    capture: "case_memory_schema_v1",
    category: "cases",
    canonicalKey,
    extra: cmExtra,
    narrativeInput: { scope: input.scope, text: input.title + ": " + input.problem },
  });
}

function buildPromotionMetadata(
  input: PromoteMemoryInput,
  canonicalKey: string,
  category: DurableMemoryCategory,
  sourceEntry: MemoryEntry,
  text: string,
): string {
  const sourceMetadata = parseMetadataObject(sourceEntry.metadata);
  return buildStructuredMetadata({
    source: input.source,
    tags: input.tags,
    capture: "promote_memory_schema_v1",
    category,
    canonicalKey,
    extra: mergeExtra(
      buildPreferenceSlotExtra(category, text),
      {
        promotedFrom: {
          memoryId: sourceEntry.id,
          scope: sourceEntry.scope,
          category: sourceEntry.category,
          boundary: extractBoundaryMetadata(sourceEntry.metadata),
          source: sourceMetadata?.source,
        },
      },
    ),
    narrativeInput: { scope: input.scope, text },
  });
}

/**
 * T-Mem triggers（2026-09-22）：宿主写完再写入口。deduped（同文本已存在）也写——老条目补 trigger
 * 正是回填的常态，此时顺手把文本副本补进旧行 metadata（侧表可由它重建）。失败只 warn：入口丢一次
 * 比记忆丢一条便宜。
 * 返回侧表实际写入的条数（没有侧表、没有 trigger、写入失败都是 0），回执按它报数。
 */
async function writeTriggersForEntry(
  deps: PersistMemoryDeps,
  entry: MemoryEntry,
  resolvedScope: string,
  triggerTexts: string[],
  backfillMetadata: boolean,
): Promise<number> {
  if (!deps.triggerStore || triggerTexts.length === 0) return 0;
  let written = 0;
  try {
    const embedBatch = deps.embedQueryBatch
      ?? (async (texts: string[]) => Promise.all(texts.map((t) => deps.embedder.embedPassage(t))));
    written = await deps.triggerStore.upsertForMemory(entry.id, entry.scope || resolvedScope, triggerTexts, embedBatch);
    if (backfillMetadata && deps.store.update) {
      const parsedMeta: Record<string, unknown> = JSON.parse(entry.metadata || "{}");
      const prev = Array.isArray(parsedMeta.triggers) ? (parsedMeta.triggers as unknown[]).join("\u0000") : "";
      if (prev !== triggerTexts.join("\u0000")) {
        parsedMeta.triggers = triggerTexts;
        await deps.store.update(entry.id, { metadata: JSON.stringify(parsedMeta) });
      }
    }
    return written;
  } catch (err) {
    console.error(`[recallnest] trigger write failed for ${entry.id} (memory stored, trigger 入口未写):`, err instanceof Error ? err.message : String(err));
    // 侧表已写、只是 metadata 副本没回填时，written 仍是侧表里的条数
    return written;
  }
}

/**
 * Longest text the implicit preference dual-write will copy, in UTF-16 code
 * units (`String.length`) of the schema-normalized text — a rough cap, not a
 * precise character count.
 * The 13 derived rows found in the production table on 2026-10-10 were all
 * 446–1,653 characters of narrative; the statements the feature is for
 * ("I use Figma for design") are a single short sentence.
 */
export const IMPLICIT_PREFERENCE_MAX_TEXT_CHARS = 120;

/** Whether a just-stored memory should also get a derived preferences copy. */
export function shouldDeriveImplicitPreference(category: string, text: string): boolean {
  if (category === "preferences") return false;
  if (text.length > IMPLICIT_PREFERENCE_MAX_TEXT_CHARS) return false;
  return inferImplicitUsageSlot(text) !== null;
}

export async function persistMemory(
  deps: PersistMemoryDeps,
  rawInput: unknown,
): Promise<PersistedMemoryRecord> {
  let input = StoreMemoryInputSchema.parse(rawInput);

  // F-3b: Scan THEN redact, before the text reaches any external surface —
  // LLM summary/importance calls, embedding API, storage, audit log, KG.
  // Scan first so the piiWarning below still reflects what the raw text held.
  const piiScan = scanForPII(input.text);
  const redaction = redactSecrets(input.text);
  // tags / 显式 canonicalKey / topicTag / triggers 同样会进 metadata、侧表与外部嵌入接口
  input = redactStoreMemoryFields({ ...input, text: redaction.text });

  // F3: Extract temporal validity params before Zod strips them
  const rawObj = rawInput as Record<string, unknown> | null;
  const validUntilRaw = rawObj?.validUntil;
  const eventTimeRaw = rawObj?.eventTime;

  // LC-P5: Large text gate — texts > 8000 chars get truncated to L0 summary.
  // Prevents oversized entries from bloating the index and degrading embedding quality.
  const LARGE_TEXT_THRESHOLD = 8000;
  if (input.text.length > LARGE_TEXT_THRESHOLD && deps.llm) {
    try {
      const summary = await deps.llm.generateCoreSummary(input.text);
      if (summary) {
        // Store original length in metadata for reference, replace text with summary
        const origLength = input.text.length;
        input.text = summary;
        input.tags = [...(input.tags ?? []), `truncated:${origLength}`];
      }
    } catch {
      // Fallback: hard truncate if LLM fails
      input.text = input.text.slice(0, LARGE_TEXT_THRESHOLD);
    }
  } else if (input.text.length > LARGE_TEXT_THRESHOLD) {
    // No LLM available — hard truncate
    input.text = input.text.slice(0, LARGE_TEXT_THRESHOLD);
  }

  // B-3: LLM importance assessment — refine default importance (0.7) via LLM.
  // Only fires when importance is at the default value and LLM is available.
  // Explicit importance values from the caller are respected as-is.
  let pendingReview = false; // HP-6: track low-confidence assessment
  if (input.importance === 0.7 && deps.llm) {
    try {
      const assessed = await deps.llm.assessImportance(input.text, input.category);
      if (assessed !== null) {
        input.importance = assessed;
        // HP-6: Very low importance from LLM → pending review for distill to re-evaluate
        if (assessed < 0.3) pendingReview = true;
      }
    } catch {
      // LLM importance assessment must never block memory writes
    }
  }

  // LME-8: Admission control — reject low-quality writes before expensive embedding
  const admissionScope = input.scope || "unknown";
  const admission = checkAdmission(
    input.text,
    input.importance,
    admissionScope,
    deps.rateLimiter ?? undefined,
    deps.admissionConfig,
  );
  if (admission.verdict === "rejected") {
    // Gemini #26523 lesson: rejected writes must stay queryable after the fact,
    // not just echo back to the caller — otherwise they become invisible noise.
    try {
      deps.auditLogger?.log({
        operation: "reject",
        scope: admissionScope,
        actor: input.source,
        details: `${admission.reason ?? "unknown"}: ${input.text.slice(0, 100)}`,
      });
    } catch {
      // Audit must never block memory writes
    }
    // Noise-prototype shadow experiment: learn ONLY from the regex noise
    // filter's own verdict (mlp #914 lesson — a heuristic's low-importance
    // self-judgment must not be recycled as a noise label). Embedding only
    // happens on a repeat sighting under the bank cap, so this stays cheap.
    if (admission.reason === "noise_detected") {
      const bank = resolveNoisePrototypeBank(deps.noisePrototypeBank);
      if (bank) {
        await bank.learnFromRejection(input.text, (text) => deps.embedder.embedPassage(text));
      }
    }
    return {
      id: `rejected-${Date.now()}`,
      text: input.text,
      category: input.category,
      importance: input.importance,
      scope: admissionScope,
      source: input.source,
      tags: input.tags ?? [],
      privacyTier: input.privacyTier,
      resolvedScope: admissionScope,
      storedAt: new Date().toISOString(),
      disposition: "rejected" as const,
      ...(admission.reason ? { rejectionReason: admission.reason } : {}),
      triggersWritten: 0,
    };
  }

  const vector = await deps.embedder.embedPassage(input.text);

  // Noise-prototype shadow experiment, matching side: reuses the write-path
  // embedding just computed (zero extra embedding). Log-only — the verdict
  // never blocks this write while the experiment is in shadow.
  {
    const bank = resolveNoisePrototypeBank(deps.noisePrototypeBank);
    bank?.matchShadow(input.text, vector);
  }

  const language = detectLang(input.text);
  const fts_text = tokenizeFts(input.text, language);
  const resolvedScope = resolveScope(input);
  const canonicalKey = resolveCanonicalKey({
    category: input.category,
    text: input.text,
    canonicalKey: input.canonicalKey,
  });

  // 显式同 key 修订（2026-09-24）：调用方带着显式 key 改写本 scope 已有的同类别偏好时，
  // 不再交给 Tier 3.6 做语义判重——相似度 ≥0.92 会被直接跳过，修订因此丢掉；改由
  // writeDurableEntry 对目标行做全文判等与原位替换。新 key、无 key 的写入照旧判重。
  const explicitKey = input.canonicalKey ? normalizeCanonicalKey(input.canonicalKey) : "";
  const sameKey =
    input.category === "preferences" && explicitKey !== ""
      ? await resolveSameKeyRevision(deps.store, resolvedScope, canonicalKey, input.category)
      : null;
  const revisionTarget = sameKey?.target ?? null;

  // 同 key 且全文相同：赶在 A-2 / F2 之前按 deduped 返回。原版在 Tier 3.6 判重处就提前返回，这类写入
  // 从不触发 F2 干扰预警；放到后面，一次 deduped 写入会把别的行标成 pending_review（实施后 Codex 审查，
  // 真实临时库复现）。triggers 回填照做。
  if (revisionTarget && normalizeMemoryText(revisionTarget.text) === normalizeMemoryText(input.text)) {
    const triggersWritten = await writeTriggersForEntry(deps, revisionTarget, resolvedScope, normalizeTriggerTexts(input.triggers), true);
    return { ...toStoredRecord(input, revisionTarget, "deduped", canonicalKey), triggersWritten };
  }

  // Tier 3.6: For preferences, check if similar preference already exists.
  // If matched, merge into existing or skip — avoids duplicate accumulation.
  if (
    input.category === "preferences" &&
    deps.store.vectorSearch &&
    !revisionTarget
  ) {
    const matchResult = await matchPreference(
      input.text,
      vector,
      resolvedScope,
      deps.store as MemoryStore,
      deps.llm ?? null,
    );
    if (matchResult.action !== "create") {
      const applied = await applyPreferenceMatch(
        matchResult,
        deps.store as MemoryStore,
        resolvedScope,
        { embedder: deps.embedder },
      );
      if (applied.handled) {
        // skip 时 entry 是被命中的那一行（回执报它的 id）；这条分支不写 trigger，triggersWritten 记 0。
        // 兜底的 "skipped" 只给不带 matchedEntry 的手工 skip 结果，matchPreference 自己产出的都带。
        const entry = applied.entry ?? {
          id: "skipped",
          text: input.text,
          vector,
          category: input.category,
          scope: resolvedScope,
          importance: input.importance,
          timestamp: Date.now(),
          metadata: "{}",
        };
        if (matchResult.action === "merge" && applied.entry) deps.onMemoryWritten?.(applied.entry.id);
        return {
          ...toStoredRecord(
            input,
            entry,
            matchResult.action === "merge" ? "updated" : "deduped",
            canonicalKey,
          ),
          triggersWritten: 0,
        };
      }
    }
  }

  // A-2: Evolution-aware semantic conflict detection.
  // For non-preferences categories, check if a semantically similar memory
  // already exists in the same scope. If so, use LLM to decide whether the
  // old memory should be superseded.
  // Requires both vectorSearch (for candidate lookup) and LLM (for judgment).
  // Graceful fallback: if either is unavailable, skip detection entirely.
  // 新行实际会落的 id（与 writeDurableEntry 同一来源）：A-2 写前向指针、A-2 / F2 排除自己都用它。
  const newEntryId = durableEntryId(resolvedScope, canonicalKey);
  let supersededOldId: string | null = null; // HP-1: track for bidirectional link
  let supersededReason: string | null = null;
  if (
    input.category !== "preferences" &&
    deps.store.vectorSearch &&
    deps.llm &&
    deps.store.update
  ) {
    try {
      const candidates = await deps.store.vectorSearch(vector, 3, 0.85, [resolvedScope]);
      // Only consider same-category, active memories as supersede targets
      const supersedeTargets = candidates.filter(
        c => c.entry.category === input.category &&
             c.entry.id !== newEntryId &&
             isActiveMemory(c.entry.metadata),
      );
      if (supersedeTargets.length > 0) {
        const decision = await deps.llm.dedupDecision(input.text, supersedeTargets[0].entry.text);
        if (decision.action === "MERGE" || decision.action === "SKIP") {
          // LLM says new info overlaps with existing → supersede the old one
          // (MERGE = new has extra info → store new, mark old superseded)
          // (SKIP  = identical → just dedup, handled by writeDurableEntry)
          if (decision.action === "MERGE") {
            const oldEntry = supersedeTargets[0].entry;
            const supersededMeta = buildSupersedeMetadata(oldEntry.metadata, newEntryId);
            const marked = await deps.store.update(oldEntry.id, { metadata: supersededMeta });
            // HP-1: Track for bidirectional link — only when the old row was actually marked;
            // update() returns null when it was deleted meanwhile, and the new row must not point at it.
            if (marked) {
              supersededOldId = oldEntry.id;
              supersededReason = decision.reason;
            }
          }
        }
        // CREATE or error → proceed normally (store new memory as-is)
      }
    } catch {
      // Evolution conflict detection must never block memory writes
    }
  }

  // F2: Interference pre-warning — if scope already has ≥5 high-similarity memories,
  // mark the weakest as pending_review and record an interferenceNote.
  if (deps.store.vectorSearch && deps.store.update) {
    try {
      const nearMatches = await deps.store.vectorSearch(vector, 6, 0.82, [resolvedScope]);
      const activeNear = nearMatches.filter(
        c => c.entry.id !== newEntryId &&
             isActiveMemory(c.entry.metadata),
      );
      if (activeNear.length >= 5) {
        // Find weakest by importance × confidence
        const weakest = activeNear.reduce((min, cur) => {
          const curScore = (cur.entry.importance ?? 0.5) * cur.score;
          const minScore = (min.entry.importance ?? 0.5) * min.score;
          return curScore < minScore ? cur : min;
        });
        const reviewMeta = buildPendingReviewMetadata(weakest.entry.metadata);
        const parsed: Record<string, unknown> = JSON.parse(reviewMeta);
        const evo = parsed.evolution as Record<string, unknown> | undefined;
        if (evo) evo.evolutionNote = `F2: interference cluster detected (${activeNear.length} similar active memories)`;
        await deps.store.update(weakest.entry.id, { metadata: JSON.stringify(parsed) });
      }
    } catch {
      // Interference detection must never block memory writes
    }
  }

  // F-3: PII detection — inject warning into metadata if PII found.
  // Non-blocking: PII does not prevent the write. Uses the pre-redaction scan
  // from the top of persistMemory (scanning here would see scrubbed text).
  let metadata = buildStoreMemoryMetadata(input, canonicalKey);
  if (piiScan.hasPII) {
    const parsed: Record<string, unknown> = JSON.parse(metadata);
    parsed.piiWarning = {
      summary: piiScan.summary,
      detections: piiScan.detections.length,
      severity: piiScan.detections.some(d => d.severity === "high") ? "high" : "medium",
      ...(redaction.redacted > 0 ? { redacted: redaction.redacted } : {}),
    };
    metadata = JSON.stringify(parsed);
  }

  // MP-1: Topic Tag — auto-detect or use explicit tag from caller
  const topicTag = (input as Record<string, unknown>).topicTag as string | undefined
    ?? detectTopicTag(input.text);
  if (topicTag) {
    metadata = injectTopicTag(metadata, topicTag);
  }

  // HP-1: Bidirectional supersede link — mark new memory as superseding old
  if (supersededOldId) {
    metadata = buildSupersedeMetadataForNew(metadata, supersededOldId, supersededReason ?? undefined);
  }

  // HP-6: Low-confidence entries → pending_review (distill prioritizes these)
  if (pendingReview) {
    metadata = buildPendingReviewMetadata(metadata);
  }

  // F3: Temporal validity — inject validUntil and eventTime into evolution metadata
  if (validUntilRaw != null || eventTimeRaw != null) {
    const temporalPatch: Record<string, number> = {};
    if (validUntilRaw != null) {
      temporalPatch.validUntil = typeof validUntilRaw === "number"
        ? validUntilRaw
        : new Date(String(validUntilRaw)).getTime();
    }
    if (eventTimeRaw != null) {
      temporalPatch.eventTime = typeof eventTimeRaw === "number"
        ? eventTimeRaw
        : new Date(String(eventTimeRaw)).getTime();
    }
    metadata = patchEvolution(metadata, temporalPatch);
  }

  // F1: Assign structured confidence based on source (user can override via explicit param)
  const confidenceRaw = rawObj?.confidence as Partial<ConfidenceMetadata> | number | undefined;
  const explicitConfidence = typeof confidenceRaw === "number"
    ? { score: confidenceRaw }
    : (confidenceRaw ?? undefined);
  const confidenceMeta = assignDefaultConfidence(input.source, explicitConfidence);
  {
    const parsed: Record<string, unknown> = JSON.parse(metadata);
    parsed.confidence = confidenceMeta;
    metadata = JSON.stringify(parsed);
  }

  // Freshness (borrowed 2026-07-21): opt-in dependsOn declarations ride in metadata like
  // validUntil/confidence do — pulled from raw input so StoreMemoryInputSchema stays untouched.
  const dependsOn = parseDependsOnInput(rawObj?.dependsOn);
  if (dependsOn) {
    const parsed: Record<string, unknown> = JSON.parse(metadata);
    parsed.dependsOn = dependsOn;
    metadata = JSON.stringify(parsed);
  }

  const { entry, disposition, conflictId, supersededPrevious } = await writeDurableEntry(deps, {
    text: input.text,
    vector,
    category: input.category,
    scope: resolvedScope,
    importance: input.importance,
    metadata,
    canonicalKey,
    source: input.source,
    language,
    fts_text,
    ...(revisionTarget ? { revisionTarget } : {}),
    ...(sameKey ? { precomputedMatches: sameKey.matches } : {}),
  });

  // T-Mem triggers：conflict 时宿主没变、不写；其余见 writeTriggersForEntry。
  const triggersWritten = disposition === "conflict"
    ? 0
    : await writeTriggersForEntry(deps, entry, resolvedScope, normalizeTriggerTexts(input.triggers), disposition === "deduped");

  // Tier 4.1: Async KG triple extraction (non-blocking)
  // HP-ethics: Skip KG extraction for ephemeral/private memories — they must not leave graph traces
  const entryPrivacyTier = parsePrivacyTier(metadata);
  const kgAllowed = entryPrivacyTier !== "ephemeral" && entryPrivacyTier !== "private";
  if (deps.kgExtractor && disposition !== "deduped" && kgAllowed) {
    const kgExtractor = deps.kgExtractor;
    // When this write replaced existing content, the edges extracted from the OLD
    // text are still in the graph: triple ids are content-derived, so re-extracting
    // merely adds new rows beside the stale ones and both compete during traversal.
    // Purge first, then re-extract — strictly ordered, or the purge would race ahead
    // and delete what we just wrote.
    const purged = supersededPrevious
      ? kgExtractor.purgeForMemory(entry.id)
      : Promise.resolve();
    purged
      .then(() => kgExtractor.extractAndStore(input.text, entry.id, resolvedScope))
      .catch(() => {}); // Silently ignore — KG upkeep must never block memory writes
  }

  // F-1: Audit log — record store operation (non-blocking, silent on failure)
  try {
    deps.auditLogger?.log({
      operation: "store",
      scope: resolvedScope,
      memoryId: entry.id,
      actor: input.source,
      details: `${input.category}: ${input.text.slice(0, 100)}`,
    });
  } catch {
    // Audit must never block memory writes
  }

  // HP-3 activity counter moved to the store layer (store/upsert/storeBatch count per
  // scope): that is the necessary chokepoint for every write source (capture/ingest/
  // store_memory/consolidation), and per-scope counts drive per-scope dream activation.

  // HP-2: Post-write verification — async, non-blocking
  if (disposition !== "deduped" && deps.store.get) {
    verifyWrite(deps.store as Pick<import("./store.js").MemoryStore, "get">, entry.id)
      .then(result => {
        if (!result.ok) {
          console.error(
            `[HP-2] Write verification issues for ${entry.id}: ${result.issues.join(", ")} (${result.durationMs}ms)`,
          );
        }
      })
      .catch(() => {}); // Must never block
  }

  // LME-1: Implicit preference dual-write — when a short non-preference memory
  // is itself an implicit usage statement ("I use X", "I have X", etc.),
  // store an additional preferences copy so it can be recalled via the
  // low-threshold preference retrieval path (hardMinScore 0.25 vs 0.35).
  // Only short texts qualify: a long narrative that happens to contain one
  // "我用 X 做了…" clause is not a usage statement, and copying it whole into
  // preferences only duplicates the source row (see shouldDeriveImplicitPreference).
  // Async & non-blocking: the primary write is already done.
  // Not on "conflict" either: the incoming text was parked in the conflict
  // store, nothing was written, and `entry` is the existing row it collided with.
  if (
    disposition !== "deduped" &&
    disposition !== "conflict" &&
    shouldDeriveImplicitPreference(input.category, input.text)
  ) {
    const prefCanonicalKey = buildDefaultCanonicalKey({ category: "preferences", text: input.text });
    const prefSlot = inferImplicitUsageSlot(input.text);
    const prefMetadata = buildStructuredMetadata({
      source: input.source,
      // The source row's own tags stay on the source row. `pinned` would exempt
      // the copy from decay and business tags would make it count as a second
      // record of whatever the source row records.
      tags: ["derived-preference", `derived-from:${entry.id}`],
      // v2 (2026-10-10): length cap, no inherited tags. v1 rows copied any length
      // and carried every tag of the source row.
      capture: "implicit_preference_dual_write_v2",
      category: "preferences",
      canonicalKey: prefCanonicalKey,
      extra: prefSlot ? { preferenceSlot: prefSlot } : undefined,
      narrativeInput: { scope: input.scope, text: input.text },
    });
    writeDurableEntry(deps, {
      text: input.text,
      vector,
      category: "preferences",
      scope: resolvedScope,
      importance: Math.min(input.importance, 0.5),
      metadata: prefMetadata,
      canonicalKey: prefCanonicalKey,
      source: input.source,
      language,
      fts_text,
    }).catch(() => {}); // Dual-write must never block the primary write
  }

  return { ...toStoredRecord(input, entry, disposition, canonicalKey, conflictId), triggersWritten };
}

export async function persistWorkflowPattern(
  deps: PersistMemoryDeps,
  rawInput: unknown,
): Promise<StoredWorkflowPatternRecord> {
  // F-3b: scrub every field before embedding/storage — the structured fields land in
  // metadata verbatim (this path bypasses persistMemory)
  const input = redactWorkflowPatternInput(WorkflowPatternInputSchema.parse(rawInput));
  const resolvedScope = resolveScope(input);
  const tags = mergeTags(input.tags, ["workflow", "pattern"]);
  const text = redactSecrets(buildWorkflowPatternText(input)).text;
  const vector = await deps.embedder.embedPassage(text);
  const language = detectLang(text);
  const fts_text = tokenizeFts(text, language);
  const canonicalKey = resolveCanonicalKey({
    category: "patterns",
    title: input.title,
    text,
    canonicalKey: input.canonicalKey,
  });
  const { entry, disposition, conflictId } = await writeDurableEntry(deps, {
    text,
    vector,
    category: "patterns",
    scope: resolvedScope,
    importance: input.importance,
    metadata: buildWorkflowPatternMetadata(input, tags, canonicalKey),
    canonicalKey,
    source: input.source,
    language,
    fts_text,
  });

  return {
    ...input,
    tags,
    canonicalKey,
    category: "patterns",
    text,
    resolvedScope: entry.scope,
    id: entry.id,
    storedAt: new Date(entry.timestamp).toISOString(),
    disposition,
    ...(conflictId ? { conflictId } : {}),
  };
}

export async function persistCaseMemory(
  deps: PersistMemoryDeps,
  rawInput: unknown,
): Promise<PersistedCaseMemoryRecord> {
  // F-3b: scrub every field before embedding/storage — the structured fields land in
  // metadata verbatim (this path bypasses persistMemory)
  const input = redactCaseMemoryInput(CaseMemoryInputSchema.parse(rawInput));
  const resolvedScope = resolveScope(input);
  const tags = mergeTags(input.tags, ["case", "solution"]);
  const text = redactSecrets(buildCaseMemoryText(input)).text;
  const vector = await deps.embedder.embedPassage(text);
  const language = detectLang(text);
  const fts_text = tokenizeFts(text, language);
  const canonicalKey = resolveCanonicalKey({
    category: "cases",
    title: input.title,
    text,
    canonicalKey: input.canonicalKey,
  });
  const { entry, disposition, conflictId } = await writeDurableEntry(deps, {
    text,
    vector,
    category: "cases",
    scope: resolvedScope,
    importance: input.importance,
    metadata: buildCaseMemoryMetadata(input, tags, canonicalKey),
    canonicalKey,
    source: input.source,
    language,
    fts_text,
  });

  // T-Mem triggers（2026-12-12）：case 以前不收 triggers，口语问法搜不到刚存的 case。
  // 规则同 persistMemory：conflict 时宿主没变、不写；deduped 时给已有的那一行补入口并回填 metadata 副本。
  const triggersWritten = disposition === "conflict"
    ? 0
    : await writeTriggersForEntry(deps, entry, resolvedScope, normalizeTriggerTexts(input.triggers), disposition === "deduped");

  return {
    ...input,
    tags,
    canonicalKey,
    category: "cases",
    text,
    resolvedScope: entry.scope,
    id: entry.id,
    storedAt: new Date(entry.timestamp).toISOString(),
    disposition,
    ...(conflictId ? { conflictId } : {}),
    triggersWritten,
  };
}

export async function promoteMemory(
  deps: PersistMemoryDeps,
  rawInput: unknown,
): Promise<StoredPromotedMemoryRecord> {
  const parsedInput = PromoteMemoryInputSchema.parse(rawInput);
  // F-3b: tags and an explicit canonicalKey go into metadata as given
  const input = withoutSecretCanonicalKey({ ...parsedInput, tags: redactList(parsedInput.tags) });
  const sourceEntry = deps.store.get
    ? await deps.store.get(input.memoryId)
    : deps.store.getById
      ? await deps.store.getById(input.memoryId)
      : null;

  if (!sourceEntry) {
    throw new Error(`Memory ${input.memoryId} not found`);
  }

  const boundary = extractBoundaryMetadata(sourceEntry.metadata);
  const looksDurableWithoutBoundary = !boundary && isDurableMemoryScope(sourceEntry.scope);
  if ((boundary?.layer && boundary.layer !== "evidence") || (looksDurableWithoutBoundary && !isTranscriptScope(sourceEntry.scope))) {
    const currentLayer = boundary?.layer || "durable";
    throw new Error(`Memory ${input.memoryId} is already ${currentLayer}; promote_memory is only for evidence entries.`);
  }

  const category = inferPromotedCategory(input, sourceEntry);
  // F-3b: scrub caller-supplied text AND legacy stored text (pre-redaction
  // era entries may still hold secrets; promotion is a natural wash point)
  const text = redactSecrets(input.text || sourceEntry.text).text;
  const canonicalKey = resolveCanonicalKey({
    category,
    text,
    canonicalKey: input.canonicalKey,
  });
  const vector = await deps.embedder.embedPassage(text);
  const language = detectLang(text);
  const fts_text = tokenizeFts(text, language);
  const resolvedScope = resolveScope(input);
  const { entry, disposition, conflictId } = await writeDurableEntry(deps, {
    text,
    vector,
    category,
    scope: resolvedScope,
    importance: input.importance,
    metadata: buildPromotionMetadata(input, canonicalKey, category, sourceEntry, text),
    canonicalKey,
    promotedFrom: sourceEntry.id,
    source: input.source,
    sourceCategory: sourceEntry.category,
    sourceBoundary: boundary,
    language,
    fts_text,
  });

  return {
    text,
    category,
    importance: input.importance,
    scope: input.scope,
    source: input.source,
    tags: input.tags,
    canonicalKey,
    resolvedScope: entry.scope,
    id: entry.id,
    storedAt: new Date(entry.timestamp).toISOString(),
    disposition,
    // Promotion metadata never sets a tier, so the row's own metadata is the truth
    // (an existing row on deduped / conflict keeps whatever tier it had).
    privacyTier: parsePrivacyTier(entry.metadata),
    sourceMemoryId: sourceEntry.id,
    sourceCategory: sourceEntry.category,
    ...(conflictId ? { conflictId } : {}),
  };
}

export async function persistMemoryBatch(
  deps: PersistMemoryDeps,
  rawInput: unknown,
): Promise<PersistedMemoryRecord[]> {
  const input = CaptureMemoryInputSchema.parse(rawInput);
  const normalizedItems = input.memories.map((memory) =>
    StoreMemoryInputSchema.parse({
      text: memory.text,
      category: memory.category,
      importance: memory.importance ?? input.defaultImportance,
      scope: memory.scope ?? input.scope,
      source: memory.source ?? input.source,
      tags: memory.tags ?? [],
      canonicalKey: memory.canonicalKey,
    }),
  );

  // Note: batch-internal cosine dedup (upstream #319) already runs in the ingest
  // pipeline (ingest.ts:batchInternalDedup) for large offline batches. For MCP
  // persistMemoryBatch (typically <10 items), per-item conflict detection (A-2)
  // in persistMemory handles dedup adequately without double-embedding cost.

  const persisted: PersistedMemoryRecord[] = [];
  for (const memory of normalizedItems) {
    persisted.push(await persistMemory(deps, memory));
  }
  return persisted;
}

export function normalizeCaptureInput(rawInput: unknown): CaptureMemoryInput {
  return CaptureMemoryInputSchema.parse(rawInput);
}
