#!/usr/bin/env bun
/**
 * RecallNest CLI — MCP-native memory search and distillation
 *
 * Usage:
 *   lm search "query keywords"
 *   lm ingest --source cc --limit 5
 *   lm ingest --source all
 *   lm stats
 */

import { Command } from "commander";
import { existsSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { homedir } from "node:os";

import { metaDir } from "./compat.js";
import { PACKAGE_VERSION } from "./version.js";
import { applyRetrievalProfile, listRetrievalProfiles } from "./retrieval-profiles.js";
import { distillResults, formatExplainResults, formatSearchResults, selectBriefSeedResults, summarizeResults } from "./memory-output.js";
import { archiveDirtyBriefAsset, assetSummaryLine, buildBriefAsset, formatDirtyBriefEmptyMessage, formatDirtyBriefReadErrors, getExportsDir, listMemoryAssets, scanDirtyBriefAssets, listPinAssets, pinSummaryLine, saveBriefAsset, writeExportArtifact } from "./memory-assets.js";
import { indexAsset, pinMemory } from "./asset-sync.js";
import { createComponents, createStoreOnly, expandHome, loadConfig, loadDotEnv, resolveDataDir, resolveDbPath, type LocalMemoryConfig } from "./runtime-config.js";
import { KGStore } from "./kg-store.js";
import { extractTriggerCandidates, normalizeTriggerTexts } from "./trigger-store.js";
import { isActiveMemory } from "./memory-evolution.js";
import { isKGModeEnabled } from "./kg-extractor.js";
import {
  formatDedupReasonSummary,
  getDedupSkipRate,
  type IngestResult,
  ingestCCTranscripts,
  ingestCodexSessions,
  ingestGeminiSessions,
  ingestKimiSessions,
  ingestMarkdownFiles,
  ingestObsidianVault,
  ingestConnectorFile,
  parseCCTranscript,
} from "./ingest.js";
import { runDoctor, formatDoctorResults } from "./doctor.js";
import { archiveIngestedMinisFiles, isCompleteJsonl, settledCheck } from "./minis-archive.js";
import { isProcessed } from "./tracker.js";
import { persistCaseMemory, persistMemory, persistWorkflowPattern } from "./capture-engine.js";
import {
  scanMemoryPromotions,
  scanSynthesisPromotions,
  buildPromoteScanDeps,
  formatPromoteScanResult,
  formatSynthesisPromoteResult,
} from "./memory-promotion.js";
import { runDream, formatDreamResult, formatDreamMetrics, DEFAULT_DREAM_CONFIG, classifyDreamFailure, shouldBlockDreamRun, partitionAutoDreamScopes } from "./dream-pipeline.js";
import { dataDir as envDataDir, dreamBudgetMs, transcriptIngest } from "./env-config.js";
import { planIngest } from "./ingest-plan.js";
import { listScopesAboveThreshold, pruneWriteCounts } from "./activity-counter.js";
import { isTranscriptScope } from "./memory-boundaries.js";
import { maybeRunGc } from "./auto-gc.js";
import {
  formatReconcileSummary,
  MEMORY_DOC_SOURCE,
  reconcileMemoryDocuments,
  undoMemoryReconcile,
  type ReconcileOutcome,
} from "./memory-reconcile.js";
import { LEDGER_DOC_SOURCE } from "./ledger-docs.js";
import {
  CaseMemoryInputSchema,
  type CaseMemoryInput,
  StoreMemoryInputSchema,
  type StoreMemoryInput,
  WorkflowPatternInputSchema,
  type WorkflowPatternInput,
} from "./memory-schema.js";
import { classifyLegacyScope, loadLanceDB, MemoryStore, type MemoryEntry } from "./store.js";
import { backfillCheckpointMirror, openReadOnlyMirrorReader, purgeCheckpointMirror, type CheckpointMirrorDeps } from "./checkpoint-mirror.js";
import { autoRegisterBabelMemory } from "./language-hook.js";
import { ConflictStatusSchema, type ConflictStatus } from "./conflict-schema.js";
import { resolveConflictCandidate } from "./conflict-engine.js";
import { escalateConflicts } from "./conflict-escalation.js";
import { ConflictCandidateStore } from "./conflict-store.js";
import { createAuditLogger } from "./audit-log.js";
import { formatConflictAudit, formatConflictAuditMarkdown, formatConflictClusters, formatConflictEscalation, formatConflictList, formatConflictRecord, formatConflictResolution } from "./conflict-output.js";
import { CONFLICT_ATTENTION_LEVELS, parseConflictAttention, summarizeConflictLifecycle } from "./conflict-lifecycle.js";
import { buildConflictAuditSummary, clusterConflicts, summarizeConflictAdvice } from "./conflict-advisor.js";
import { WorkflowObservationOutcomeSchema } from "./workflow-observation-schema.js";
import { buildWorkflowEvidence, buildWorkflowObservationRecord, inspectWorkflowDashboard, inspectWorkflowHealth } from "./workflow-observation-engine.js";
import { formatWorkflowEvidencePack, formatWorkflowHealthDashboard, formatWorkflowHealthReport, formatWorkflowObservationSaved } from "./workflow-observation-output.js";
import { WorkflowObservationStore } from "./workflow-observation-store.js";
import { applyUtilityToMeta, computeMemoryUtility, formatMemoryUtility } from "./memory-utility.js";
import {
  applyWorkflowObservationScopeSuggestions,
  formatWorkflowObservationScopeReview,
  keepWorkflowObservationScopesGlobal,
  parseWorkflowObservationScopeCue,
  reviewWorkflowObservationScopes,
} from "./workflow-observation-scope-review.js";
import { collectScopeInventory, formatScopeInventoryReport } from "./scope-inventory.js";
import { buildRetrievalContext, resolveScopeSelection } from "./scope-policy.js";
import { createScopeSuggester } from "./scope-suggester.js";

/**
 * Auto-detect Claude Code transcript directories.
 * Scans ~/.claude/projects/ for ALL subdirectories containing .jsonl files.
 *
 * CC 按 cwd 编码 project 子目录，凡是不在 ~ 下跑的会话（Codex spawn 的子进程 / cd 到 repo 跑 /
 * bridge 临时工作目录）会落到 ~/.claude/projects/-XXX/ 别的子目录。旧版只挑 jsonl 最多的根
 * 目录返回，导致 28+ 个子目录全失声。修复：返回所有有 jsonl 的子目录，调用方循环 ingest。
 */
function detectCCPath(): string[] {
  const projectsDir = join(homedir(), ".claude", "projects");
  if (!existsSync(projectsDir)) return [];
  try {
    return readdirSync(projectsDir, { withFileTypes: true })
      .filter(d => d.isDirectory())
      .map(d => join(projectsDir, d.name))
      .filter(dir => {
        try { return readdirSync(dir).some(f => f.endsWith(".jsonl")); }
        catch { return false; }
      });
  } catch {
    return [];
  }
}

/**
 * Pick the CC project subdirectory with the most jsonl files (heuristic: user's primary cwd).
 * Used by memory source which still expects a single directory.
 */
function pickPrimaryCCPath(detected: string[]): string {
  let best = detected[0];
  let bestCount = 0;
  for (const dir of detected) {
    try {
      const c = readdirSync(dir).filter(f => f.endsWith(".jsonl")).length;
      if (c > bestCount) { bestCount = c; best = dir; }
    } catch { /* skip */ }
  }
  return best;
}

/**
 * Resolve "auto" paths in config to actual directories.
 *
 * Note: cc 分支只返回第一个 detect 到的目录（fallback），ingest 入口已改为直接调
 * detectCCPath() 拿全量子目录循环处理。这里保留是为兼容潜在的其它调用方。
 */
function resolveSourcePath(source: string, key: string): string {
  if (source !== "auto") return expandHome(source);

  if (key === "cc") {
    const detected = detectCCPath();
    if (detected.length === 0) throw new Error("Could not auto-detect Claude Code transcript path. Set sources.cc.path in config.json.");
    return pickPrimaryCCPath(detected);
  }
  if (key === "memory") {
    const detected = detectCCPath();
    if (detected.length === 0) throw new Error("Could not auto-detect memory path. Set sources.memory.path in config.json.");
    return join(pickPrimaryCCPath(detected), "memory");
  }
  throw new Error(`Cannot auto-detect path for source "${key}". Set it manually in config.json.`);
}

function formatIngestSummary(result: IngestResult): string {
  const subagentNote = result.subagentFilesSkipped ? `, ${result.subagentFilesSkipped} subagent files skipped` : "";
  return `${result.filesProcessed} files, ${result.chunksIngested} ingested, ${result.chunksDeduped} deduped (${formatDedupReasonSummary(result)}), ${result.errors.length} errors${subagentNote}`;
}

function maybeWarnHighCCDedupRate(result: IngestResult): void {
  if (result.source !== "cc") return;
  const dedupRate = getDedupSkipRate(result);
  if (dedupRate <= 0.85) return;
  console.log(`  ⚠️  dedup 率异常: ${(dedupRate * 100).toFixed(1)}%`);
}

// ============================================================================
// CLI
// ============================================================================

const program = new Command();

program
  .name("recallnest")
  .description("本地优先 AI 对话记忆搜索与蒸馏层")
  .version(PACKAGE_VERSION);

async function runRetrievalView(
  view: "search" | "explain" | "distill",
  query: string,
  options: {
    limit?: string;
    scope?: string;
    sessionId?: string;
    allScopes?: boolean;
    json?: boolean;
    profile?: string;
    explain?: boolean;
    trace?: boolean;
  },
) {
  const config = loadConfig();
  const { retriever, profile, store } = createComponents(config, options.profile);

  const limit = parseLimitOption(options.limit, 5, 1, 20);

  // Build trace collector when --trace is set
  let trace: import("./retrieval-trace.js").TraceCollector | undefined;
  if (options.trace) {
    const { TraceCollector } = await import("./retrieval-trace.js");
    trace = new TraceCollector();
  }

  const results = await retriever.retrieve(buildRetrievalContext({
    query,
    limit,
    scope: options.scope,
    sessionId: options.sessionId,
    allScopes: Boolean(options.allScopes),
    source: "cli",
    trace,
  }, {
    operation: `cli:${view}`,
  }));

  if (view === "search" && options.json) {
    console.log(
      JSON.stringify(
        {
          query,
          profile: profile.name,
          results: results.map((r) => ({
            score: r.score,
            scope: r.entry.scope,
            text: r.entry.text,
            metadata: r.entry.metadata,
            retrievalPath: Object.keys(r.sources).filter((key) => Boolean((r.sources as any)[key])),
          })),
        },
        null,
        2,
      ),
    );
    return;
  }

  // Print trace summary before results when --trace is set
  if (trace) {
    const mode = retriever.getConfig().mode === "vector" ? "vector" as const : "hybrid" as const;
    console.log(trace.summarize(query, mode));
    console.log(""); // blank separator
  }

  const context = { query, profile: profile.name };
  const rendered = view === "explain"
    ? formatExplainResults(results, context)
    : view === "distill"
      ? distillResults(results, context)
      : formatSearchResults(results, context);

  console.log(rendered);

  // P1-A: 显式 scope 0 命中 → 相近 scope 提示打到 stderr(不污染 stdout)
  if (results.length === 0 && options.scope) {
    try {
      const suggest = createScopeSuggester(async () => (await store.stats()).scopeCounts);
      const suggestions = (await suggest(options.scope)).filter(s => s !== options.scope);
      if (suggestions.length > 0) {
        console.error(`⚠️ scope '${options.scope}' 命中 0 条,相近 scope: [${suggestions.join(", ")}]`);
      }
    } catch { /* best-effort */ }
  }
}

function parseLimitOption(value: string | undefined, fallback: number, min = 1, max = 50): number {
  const parsed = Number.parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function parseRequiredLimitOption(value: string | undefined, field: string, min = 1, max = 50): number {
  const parsed = Number.parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(parsed)) {
    throw new Error(`${field} must be an integer`);
  }
  return Math.min(max, Math.max(min, parsed));
}

/**
 * 记忆对账动手前的路径核对。锁与审计日志走 envConfig.dataDir()（RECALLNEST_DATA_DIR，否则当前目录下的 data），
 * 库走 config.dbPath（相对路径按代码所在仓库解析）——两者必须是同一个 data 目录，否则对账拿的锁不是 dream / GC
 * 用的那把、forget 记录也读错地方；从别的工作区跑时尤其容易错位（第三轮互审 N1）。库里必须已有 memories 表，
 * 免得路径写错时对着一个新建的空库「对账」。
 */
function checkReconcilePaths(
  config: LocalMemoryConfig,
  options: { requireTable?: boolean } = {},
): { ok: boolean; reason: string; dataDir: string; dbPath: string } {
  const dbPath = resolveDbPath(config);
  const dataDir = resolve(envDataDir());
  const real = (p: string): string => {
    try { return realpathSync(p); } catch { return p; }
  };
  if (real(dataDir) !== real(resolveDataDir(config))) {
    return { ok: false, reason: `锁与审计目录 ${dataDir} 和库所在目录 ${resolveDataDir(config)} 不一致（从仓库根目录运行，或设 RECALLNEST_DATA_DIR）`, dataDir, dbPath };
  }
  if (options.requireTable !== false && !existsSync(join(dbPath, "memories.lance"))) {
    return { ok: false, reason: `库目录里没有 memories 表：${dbPath}`, dataDir, dbPath };
  }
  return { ok: true, reason: "", dataDir, dbPath };
}

function reconcileToIngestResult(outcome: ReconcileOutcome): IngestResult {
  return {
    source: "memory",
    filesProcessed: outcome.plan?.currentFiles ?? 0,
    chunksIngested: outcome.applied?.inserted ?? 0,
    chunksSkipped: 0,
    chunksDeduped: 0,
    dedupReasonCounts: { hard: 0, exact: 0, "llm-skip": 0, "llm-merge": 0, unique: 0 },
    errors: outcome.applied?.insertErrors ?? [],
  };
}

function toScopeFilter(scope?: string): string[] | undefined {
  const trimmed = typeof scope === "string" ? scope.trim() : "";
  return trimmed ? [trimmed] : undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseExportFormat(value: string | undefined, fallback: "md" | "json" = "md"): "md" | "json" {
  if (!value) return fallback;
  if (value === "md" || value === "json") return value;
  throw new Error(`Invalid export format: ${value}`);
}

function splitCsvOption(value?: string): string[] {
  return String(value || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function defaultConflictAuditExportPath(format: "md" | "json", canonicalKey?: string): string {
  const timestamp = new Date().toISOString().replace(/[:]/g, "-").replace(/\..+/, "");
  const stem = canonicalKey
    ? canonicalKey
      .toLowerCase()
      .replace(/[^a-z0-9\p{Script=Han}]+/giu, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "conflict-audit"
    : "conflict-audit";
  return join(getExportsDir(), `${timestamp}-${stem}.${format}`);
}

function parseConflictStatusOption(value?: string): ConflictStatus | undefined {
  if (!value) return undefined;
  const parsed = ConflictStatusSchema.safeParse(value);
  if (!parsed.success) {
    throw new Error(`Invalid conflict status: ${value}`);
  }
  return parsed.data;
}

function filterConflictsByAttention<T extends { status: string; createdAt: string; updatedAt: string; reopenCount?: number; lastReopenedAt?: string }>(
  records: T[],
  attention?: string,
  staleOnly?: boolean,
): T[] {
  if (!attention && !staleOnly) return records;
  return records.filter((record) => {
    const lifecycle = summarizeConflictLifecycle(record as any);
    if (staleOnly) {
      return lifecycle.attention === "stale" || lifecycle.attention === "escalated";
    }
    return lifecycle.attention === attention;
  });
}

function workflowPatternSeedsPath(file?: string): string {
  return file
    ? resolve(file)
    : resolve(metaDir(import.meta), "../eval/continuity/pattern-seeds.json");
}

function caseMemorySeedsPath(file?: string): string {
  return file
    ? resolve(file)
    : resolve(metaDir(import.meta), "../eval/continuity/case-seeds.json");
}

function memorySeedsPath(file?: string): string {
  return file
    ? resolve(file)
    : resolve(metaDir(import.meta), "../eval/continuity/memory-seeds.json");
}

function parseMetadata(raw?: string): Record<string, unknown> {
  try {
    return JSON.parse(raw || "{}") as Record<string, unknown>;
  } catch {
    return {};
  }
}

function extractWorkflowPatternTitle(entry: MemoryEntry): string {
  const metadata = parseMetadata(entry.metadata);
  const workflowPattern = metadata.workflowPattern;
  if (workflowPattern && typeof workflowPattern === "object" && typeof (workflowPattern as any).title === "string") {
    return String((workflowPattern as any).title).trim();
  }

  const match = entry.text.match(/^Workflow pattern:\s*(.+)$/im);
  return match?.[1]?.trim() || "";
}

function extractCaseMemoryTitle(entry: MemoryEntry): string {
  const metadata = parseMetadata(entry.metadata);
  const caseMemory = metadata.caseMemory;
  if (caseMemory && typeof caseMemory === "object" && typeof (caseMemory as any).title === "string") {
    return String((caseMemory as any).title).trim();
  }

  const match = entry.text.match(/^Case:\s*(.+)$/im);
  return match?.[1]?.trim() || "";
}

function workflowPatternIdentity(title: string, scope: string): string {
  return `${scope.toLowerCase()}::${title.trim().toLowerCase()}`;
}

function caseMemoryIdentity(title: string, scope: string): string {
  return `${scope.toLowerCase()}::${title.trim().toLowerCase()}`;
}

function normalizeSeedIdentityValue(value?: string): string {
  return String(value || "").replace(/\s+/g, " ").trim().toLowerCase();
}

function extractStoreMemoryCanonicalKey(entry: MemoryEntry): string {
  const metadata = parseMetadata(entry.metadata);
  return typeof metadata.canonicalKey === "string" ? metadata.canonicalKey.trim() : "";
}

function storeMemoryIdentity(params: {
  category: string;
  scope: string;
  text: string;
  canonicalKey?: string;
}): string {
  const identity = normalizeSeedIdentityValue(params.canonicalKey) || normalizeSeedIdentityValue(params.text);
  return `${params.scope.toLowerCase()}::${params.category.toLowerCase()}::${identity}`;
}

function normalizeWorkflowPatternSeed(raw: unknown, defaults: {
  scope?: string;
  source?: string;
}): WorkflowPatternInput {
  const record = raw && typeof raw === "object" && !Array.isArray(raw)
    ? raw as Record<string, unknown>
    : {};
  return WorkflowPatternInputSchema.parse({
    ...record,
    scope: typeof record.scope === "string" ? record.scope : defaults.scope,
    source: typeof record.source === "string" ? record.source : defaults.source,
  });
}

function normalizeCaseMemorySeed(raw: unknown, defaults: {
  scope?: string;
  source?: string;
}): CaseMemoryInput {
  const record = raw && typeof raw === "object" && !Array.isArray(raw)
    ? raw as Record<string, unknown>
    : {};
  return CaseMemoryInputSchema.parse({
    ...record,
    scope: typeof record.scope === "string" ? record.scope : defaults.scope,
    source: typeof record.source === "string" ? record.source : defaults.source,
  });
}

function normalizeStoreMemorySeed(raw: unknown, defaults: {
  scope?: string;
  source?: string;
}): StoreMemoryInput {
  const record = raw && typeof raw === "object" && !Array.isArray(raw)
    ? raw as Record<string, unknown>
    : {};
  return StoreMemoryInputSchema.parse({
    ...record,
    scope: typeof record.scope === "string" ? record.scope : defaults.scope,
    source: typeof record.source === "string" ? record.source : defaults.source,
  });
}

function seedTextPreview(text: string, maxLen = 72): string {
  const compact = text.replace(/\s+/g, " ").trim();
  return compact.length <= maxLen ? compact : `${compact.slice(0, maxLen - 3).trimEnd()}...`;
}

function formatLegacyScope(value: string | null): string {
  const kind = classifyLegacyScope(value);
  if (kind === "missing") return "<missing>";
  if (kind === "empty") return "<empty>";
  return value ?? "<missing>";
}

function collectRepeatedOption(value: string, previous: string[] = []): string[] {
  return [...previous, value];
}


// ─── search ──────────────────────────────────────────────────────────────────

program
  .command("search <query>")
  .description("搜索记忆（支持 profile / explain）")
  .option("-n, --limit <n>", "返回结果数", "5")
  .option("-s, --scope <scope>", "显式限定 scope")
  .option("--session-id <sessionId>", "当前 sessionId；未传 scope 时会推断为 session:<id>")
  .option("--all-scopes", "显式允许跨 scope 搜索")
  .option("-p, --profile <profile>", "检索画像：default / writing / debug / fact-check", "default")
  .option("--explain", "显示命中原因与检索路径")
  .option("--trace", "显示检索管道各阶段 trace（调试用）")
  .option("--json", "JSON 格式输出")
  .action(async (query: string, options) => {
    await runRetrievalView(options.explain ? "explain" : "search", query, options);
  });

program
  .command("explain <query>")
  .description("解释为什么召回这些记忆")
  .option("-n, --limit <n>", "返回结果数", "5")
  .option("-s, --scope <scope>", "显式限定 scope")
  .option("--session-id <sessionId>", "当前 sessionId；未传 scope 时会推断为 session:<id>")
  .option("--all-scopes", "显式允许跨 scope 搜索")
  .option("-p, --profile <profile>", "检索画像：default / writing / debug / fact-check", "default")
  .action(async (query: string, options) => {
    await runRetrievalView("explain", query, options);
  });

program
  .command("distill <query>")
  .description("把命中结果蒸馏成可复用 briefing")
  .option("-n, --limit <n>", "返回结果数", "8")
  .option("-s, --scope <scope>", "显式限定 scope")
  .option("--session-id <sessionId>", "当前 sessionId；未传 scope 时会推断为 session:<id>")
  .option("--all-scopes", "显式允许跨 scope 搜索")
  .option("-p, --profile <profile>", "检索画像：default / writing / debug / fact-check", "writing")
  .action(async (query: string, options) => {
    await runRetrievalView("distill", query, options);
  });

program
  .command("profiles")
  .description("显示可用检索画像")
  .action(() => {
    const rows = [
      "Profile     Label           What It Optimizes",
      "----------- --------------  -----------------------------------------------",
    ];
    for (const profile of listRetrievalProfiles()) {
      rows.push(
        `${profile.name.padEnd(11)} ${profile.label.padEnd(14)} ${profile.description}`,
      );
    }
    console.log(rows.join("\n"));
  });

program
  .command("pin <memoryId>")
  .description("把一条命中记忆提升为 pinned asset")
  .option("-s, --scope <scope>", "显式限定 scope")
  .option("--session-id <sessionId>", "当前 sessionId；未传 scope 时会推断为 session:<id>")
  .option("--all-scopes", "显式允许跨 scope 读取")
  .option("-p, --profile <profile>", "检索画像：default / writing / debug / fact-check", "default")
  .option("-q, --query <query>", "记录这条记忆来自哪个查询")
  .option("-t, --title <title>", "自定义 asset 标题")
  .option("--summary <summary>", "自定义 asset 摘要")
  .action(async (memoryId: string, options) => {
    const config = loadConfig();
    const { store, embedder } = createComponents(config, options.profile);
    const scopeSelection = resolveScopeSelection({
      scope: options.scope,
      sessionId: options.sessionId,
      allScopes: Boolean(options.allScopes),
      operation: "cli:pin",
    });
    const entry = await store.get(memoryId, scopeSelection.scopeFilter);
    if (!entry) {
      console.log(`Memory not found: ${memoryId}`);
      return;
    }

    const pinned = await pinMemory(store, embedder, entry, scopeSelection.scopeFilter, {
      title: options.title,
      summary: options.summary,
      query: options.query,
      profile: options.profile,
    });
    if (!pinned) {
      console.log(`Memory not found: ${memoryId}`);
      return;
    }
    const { asset, path } = pinned;

    console.log([
      `Pinned   : ${asset.id.slice(0, 8)}`,
      `Memory   : ${entry.id.slice(0, 8)} (${entry.scope})`,
      `Title    : ${asset.title}`,
      `Path     : ${path}`,
    ].join("\n"));
  });

program
  .command("brief <query>")
  .description("把一组召回结果沉淀成 structured memory brief")
  .option("-n, --limit <n>", "返回结果数", "8")
  .option("-s, --scope <scope>", "显式限定 scope")
  .option("--session-id <sessionId>", "当前 sessionId；未传 scope 时会推断为 session:<id>")
  .option("--all-scopes", "显式允许跨 scope 搜索")
  .option("-p, --profile <profile>", "检索画像：default / writing / debug / fact-check", "writing")
  .option("-t, --title <title>", "自定义 brief 标题")
  .action(async (query: string, options) => {
    const config = loadConfig();
    const { retriever, profile, store, embedder } = createComponents(config, options.profile);
    const limit = parseLimitOption(options.limit, 8, 1, 20);
    const results = await retriever.retrieve(buildRetrievalContext({
      query,
      limit,
      scope: options.scope,
      sessionId: options.sessionId,
      allScopes: Boolean(options.allScopes),
      source: "cli",
    }, {
      operation: "cli:brief",
    }));
    if (results.length === 0) {
      console.log("No results found.");
      return;
    }

    const briefSeedResults = selectBriefSeedResults(results);
    const summary = summarizeResults(briefSeedResults, { query, profile: profile.name });
    const asset = buildBriefAsset(summary, { title: options.title });
    const path = saveBriefAsset(asset);
    await indexAsset(store, embedder, asset);

    console.log([
      `Brief    : ${asset.id.slice(0, 8)}`,
      `Title    : ${asset.title}`,
      `Hits     : ${asset.hits}`,
      `Path     : ${path}`,
    ].join("\n"));
  });

program
  .command("pins")
  .description("列出最近的 pinned assets")
  .option("-n, --limit <n>", "返回结果数", "10")
  .action((options) => {
    const limit = parseLimitOption(options.limit, 10, 1, 50);
    const rows = listPinAssets(limit);
    if (rows.length === 0) {
      console.log("No pinned assets yet.");
      return;
    }
    console.log("Pin ID    Title  Scope  Date");
    console.log("--------  -----  -----  ----------");
    for (const row of rows) {
      console.log(pinSummaryLine(row));
    }
  });

program
  .command("assets")
  .description("列出最近的 structured memory assets")
  .option("-n, --limit <n>", "返回结果数", "12")
  .action((options) => {
    const limit = parseLimitOption(options.limit, 12, 1, 50);
    const rows = listMemoryAssets(limit);
    if (rows.length === 0) {
      console.log("No assets yet.");
      return;
    }
    console.log("Asset ID  Kind   Title  Scope / Sources  Date");
    console.log("--------  -----  -----  ---------------  ----------");
    for (const row of rows) {
      console.log(assetSummaryLine(row));
    }
  });

program
  .command("clean-briefs")
  .description("归档旧规则生成的脏 brief，并从索引删除对应 asset scope")
  .option("--apply", "执行清理；默认只预览")
  .action(async (options) => {
    const scan = scanDirtyBriefAssets();
    const dirty = scan.items;
    const readErrors = formatDirtyBriefReadErrors(scan.readErrors);
    if (dirty.length === 0) {
      console.log(formatDirtyBriefEmptyMessage(scan));
      return;
    }

    if (!options.apply) {
      console.log("Dirty briefs detected:");
      for (const item of dirty) {
        console.log(`${item.id.slice(0, 8)}  ${item.title}  [${item.scope}]  ${item.reasons.join("; ")}`);
      }
      console.log("\nRun with --apply to archive files and delete their indexed asset scopes.");
      if (readErrors) console.log(`\n${readErrors}`);
      return;
    }

    const config = loadConfig();
    const { store } = createComponents(config);
    let archived = 0;
    let deleted = 0;

    for (const item of dirty) {
      archiveDirtyBriefAsset(item);
      archived += 1;
      deleted += await store.bulkDelete([item.scope]);
    }

    console.log([
      `Dirty briefs: ${dirty.length}`,
      `Archived    : ${archived}`,
      `Index rows  : ${deleted}`,
    ].join("\n"));
    if (readErrors) console.log(`\n${readErrors}`);
  });

program
  .command("promote-scan")
  .description("扫描 transcript 降级的 profile/preferences evidence，聚类高频高 importance 项晋升回 durable")
  .requiredOption("--scope <scope>", "要扫描的 scope，如 cc:project:recallnest")
  .option("--apply", "执行晋升；默认 dry-run 只预览")
  .option("--min-occurrences <n>", "聚类最小成员数（默认 3）", "3")
  .option("--min-importance <n>", "聚类最小平均 importance（默认 0.6）", "0.6")
  .action(async (options) => {
    const config = loadConfig();
    const { store, embedder } = createComponents(config);
    const conflictStore = new ConflictCandidateStore();
    const deps = buildPromoteScanDeps({ store, embedder, conflictStore });
    const minOccurrences = Number(options.minOccurrences);
    const minImportance = Number(options.minImportance);
    const result = await scanMemoryPromotions(deps, options.scope, {
      dryRun: !options.apply,
      ...(Number.isFinite(minOccurrences) ? { minOccurrences } : {}),
      ...(Number.isFinite(minImportance) ? { minImportance } : {}),
    });
    console.log(formatPromoteScanResult(result));
  });

program
  .command("promote-synthesis")
  .description("扫描 dream 合成出的结论（evidence 层），把证据充分的那些晋升出一份 durable 副本")
  .requiredOption("--scope <scope>", "要扫描的 scope，如 memory")
  .option("--apply", "执行晋升；默认 dry-run 只预览")
  .option("--min-evidence <n>", "最少几条仍存活的不同证据（默认 2）", "2")
  .option("--min-importance <n>", "合成条目自身的最低 importance（默认 0.6）", "0.6")
  .action(async (options) => {
    const config = loadConfig();
    const { store, embedder } = createComponents(config);
    const conflictStore = new ConflictCandidateStore();
    const deps = buildPromoteScanDeps({ store, embedder, conflictStore });
    const minDistinctEvidence = Number(options.minEvidence);
    const minImportance = Number(options.minImportance);
    const result = await scanSynthesisPromotions(deps, options.scope, {
      dryRun: !options.apply,
      ...(Number.isFinite(minDistinctEvidence) ? { minDistinctEvidence } : {}),
      ...(Number.isFinite(minImportance) ? { minImportance } : {}),
    });
    console.log(formatSynthesisPromoteResult(result));
  });

program
  .command("export <query>")
  .description("导出检索与蒸馏结果到 markdown/json")
  .option("-n, --limit <n>", "返回结果数", "8")
  .option("-s, --scope <scope>", "显式限定 scope")
  .option("--session-id <sessionId>", "当前 sessionId；未传 scope 时会推断为 session:<id>")
  .option("--all-scopes", "显式允许跨 scope 搜索")
  .option("-p, --profile <profile>", "检索画像：default / writing / debug / fact-check", "writing")
  .option("-f, --format <format>", "导出格式：md / json", "md")
  .action(async (query: string, options) => {
    const format = options.format === "json" ? "json" : "md";
    const config = loadConfig();
    const { retriever, profile } = createComponents(config, options.profile);
    const limit = parseLimitOption(options.limit, 8, 1, 20);
    const results = await retriever.retrieve(buildRetrievalContext({
      query,
      limit,
      scope: options.scope,
      sessionId: options.sessionId,
      allScopes: Boolean(options.allScopes),
      source: "cli",
    }, {
      operation: "cli:export",
    }));
    const summary = distillResults(results, { query, profile: profile.name });
    const artifact = writeExportArtifact({
      query,
      profile: profile.name,
      results,
      summary,
      format,
    });

    console.log([
      `Exported : ${artifact.id.slice(0, 8)}`,
      `Format   : ${artifact.format}`,
      `Profile  : ${artifact.profile}`,
      `Path     : ${artifact.outputPath}`,
    ].join("\n"));
  });

const conflictsCommand = program
  .command("conflicts")
  .description("查看和裁决 memory promotion conflicts");

conflictsCommand
  .command("list")
  .description("列出近期 conflict candidates")
  .option("-n, --limit <n>", "返回结果数", "20")
  .option("--status <status>", "状态过滤：open / accepted-incoming / kept-existing")
  .option("--attention <attention>", `生命周期过滤：${CONFLICT_ATTENTION_LEVELS.join(" / ")}`)
  .option("--stale", "只看 stale / escalated 的 open conflicts")
  .option("-k, --canonical-key <canonicalKey>", "按 canonicalKey 过滤")
  .option("--group-by <mode>", "输出模式：record / cluster", "record")
  .option("--json", "JSON 格式输出")
  .action(async (options) => {
    const limit = parseLimitOption(options.limit, 20, 1, 50);
    const status = parseConflictStatusOption(options.status) || (
      options.attention || options.stale ? undefined : "open"
    );
    const attention = parseConflictAttention(options.attention);
    if (options.attention && !attention) {
      throw new Error(`Invalid attention level: ${options.attention}`);
    }
    const conflictStore = new ConflictCandidateStore();
    const records = filterConflictsByAttention(await conflictStore.listRecent({
      status,
      canonicalKey: options.canonicalKey,
      limit: Math.max(limit * 2, limit),
    }), attention, Boolean(options.stale)).slice(0, limit);
    const groupBy = options.groupBy === "cluster" ? "cluster" : "record";

    if (options.json) {
      if (groupBy === "cluster") {
        const clusters = clusterConflicts(records);
        console.log(JSON.stringify({
          groupBy,
          clusters,
          count: clusters.length,
        }, null, 2));
      } else {
        console.log(JSON.stringify({
          groupBy,
          conflicts: records.map((record) => ({
            ...record,
            lifecycle: summarizeConflictLifecycle(record),
            advice: summarizeConflictAdvice(record),
          })),
          count: records.length,
        }, null, 2));
      }
      return;
    }

    console.log(groupBy === "cluster" ? formatConflictClusters(clusterConflicts(records)) : formatConflictList(records));
  });

conflictsCommand
  .command("show <conflictId>")
  .description("查看单条 conflict 的完整详情")
  .option("--json", "JSON 格式输出")
  .action(async (conflictId: string, options) => {
    const conflictStore = new ConflictCandidateStore();
    const record = await conflictStore.getById(conflictId);
    if (!record) {
      console.log(`Conflict not found: ${conflictId}`);
      process.exitCode = 1;
      return;
    }

    if (options.json) {
      console.log(JSON.stringify({
        ...record,
        lifecycle: summarizeConflictLifecycle(record),
        advice: summarizeConflictAdvice(record),
      }, null, 2));
      return;
    }

    console.log(formatConflictRecord(record));
  });

conflictsCommand
  .command("audit")
  .description("生成一份面向终端的 conflict audit 摘要，优先指出 stale / escalated clusters")
  .option("-n, --limit <n>", "扫描的 conflict 记录数", "100")
  .option("--top <n>", "展示的 priority cluster 数", "5")
  .option("--status <status>", "状态过滤：open / accepted-incoming / kept-existing / merged")
  .option("-k, --canonical-key <canonicalKey>", "按 canonicalKey 过滤")
  .option("--export", "把 audit 报告导出到文件")
  .option("--format <format>", "导出格式：md / json", "md")
  .option("--output <path>", "导出文件路径；默认写到 data/exports")
  .option("--json", "JSON 格式输出")
  .action(async (options) => {
    const limit = parseLimitOption(options.limit, 100, 1, 500);
    const top = parseLimitOption(options.top, 5, 1, 20);
    const status = parseConflictStatusOption(options.status);
    const conflictStore = new ConflictCandidateStore();
    const records = await conflictStore.listRecent({
      status,
      canonicalKey: options.canonicalKey,
      limit,
    });
    const summary = buildConflictAuditSummary(records, top);
    const exportRequested = Boolean(options.export || options.output);

    if (options.json) {
      const payload = {
        generatedAt: new Date().toISOString(),
        filters: {
          status: status || "all",
          canonicalKey: options.canonicalKey || "all",
          limit,
          top,
        },
        summary,
      };
      if (exportRequested) {
        const format = parseExportFormat(options.format);
        const outputPath = options.output
          ? resolve(options.output)
          : defaultConflictAuditExportPath(format, options.canonicalKey);
        const rendered = format === "json"
          ? JSON.stringify(payload, null, 2) + "\n"
          : formatConflictAuditMarkdown(summary, {
            generatedAt: payload.generatedAt,
            limit,
            top,
            ...(status ? { status } : {}),
            ...(options.canonicalKey ? { canonicalKey: options.canonicalKey } : {}),
          });
        writeFileSync(outputPath, rendered);
        console.log(JSON.stringify({ ...payload, export: { format, outputPath } }, null, 2));
        return;
      }
      console.log(JSON.stringify(payload, null, 2));
      return;
    }

    const rendered = formatConflictAudit(summary);
    if (!exportRequested) {
      console.log(rendered);
      return;
    }

    const format = parseExportFormat(options.format);
    const generatedAt = new Date().toISOString();
    const outputPath = options.output
      ? resolve(options.output)
      : defaultConflictAuditExportPath(format, options.canonicalKey);
    const exported = format === "json"
      ? JSON.stringify({
        generatedAt,
        filters: {
          status: status || "all",
          canonicalKey: options.canonicalKey || "all",
          limit,
          top,
        },
        summary,
      }, null, 2) + "\n"
      : formatConflictAuditMarkdown(summary, {
        generatedAt,
        limit,
        top,
        ...(status ? { status } : {}),
        ...(options.canonicalKey ? { canonicalKey: options.canonicalKey } : {}),
      });
    writeFileSync(outputPath, exported);
    console.log(`${rendered}\n\nExported: ${outputPath}`);
  });

conflictsCommand
  .command("escalate")
  .description("预览或应用 conflict aging / escalation policy")
  .option("--attention <attention>", "仅处理 stale / escalated", "stale")
  .option("-k, --canonical-key <canonicalKey>", "按 canonicalKey 过滤")
  .option("-n, --limit <n>", "扫描的 open conflict 数", "100")
  .option("--top <n>", "最多处理多少条 eligible conflict", "10")
  .option("--apply", "真正写回 escalation metadata；默认只预览")
  .option("--notes <notes>", "写回时附带备注")
  .option("--json", "JSON 格式输出")
  .action(async (options) => {
    const attention = options.attention === "escalated"
      ? "escalated"
      : options.attention === "stale"
        ? "stale"
        : null;
    if (!attention) {
      throw new Error("Invalid escalation attention. Use stale or escalated.");
    }

    const conflictStore = new ConflictCandidateStore();
    const result = await escalateConflicts({
      conflictStore,
    }, {
      attention,
      canonicalKey: options.canonicalKey,
      limit: parseLimitOption(options.limit, 100, 1, 500),
      top: parseLimitOption(options.top, 10, 1, 20),
      apply: Boolean(options.apply),
      notes: options.notes,
    });

    if (options.json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }

    console.log(formatConflictEscalation(result));
  });

conflictsCommand
  .command("resolve [conflictId]")
  .description("解决一条或一批 conflict candidates")
  .option("--keep-existing", "保留现有 durable memory")
  .option("--accept-incoming", "接受 incoming promoted text")
  .option("--merge", "合并 existing 与 incoming wording")
  .option("--merged-text <text>", "merge 时可选覆盖默认 merge suggestion 的文本")
  .option("--all", "批量处理符合过滤条件的 conflicts")
  .option("--status <status>", "批量过滤状态：open / accepted-incoming / kept-existing / merged", "open")
  .option("--attention <attention>", `批量过滤生命周期：${CONFLICT_ATTENTION_LEVELS.join(" / ")}`)
  .option("--stale", "批量只处理 stale / escalated 的 open conflicts")
  .option("-k, --canonical-key <canonicalKey>", "批量时按 canonicalKey 过滤")
  .option("-n, --limit <n>", "批量处理上限", "20")
  .option("--notes <notes>", "可选备注")
  .option("--json", "JSON 格式输出")
  .action(async (conflictId: string | undefined, options) => {
    const keepExisting = Boolean(options.keepExisting);
    const acceptIncoming = Boolean(options.acceptIncoming);
    const merge = Boolean(options.merge);
    const selectedCount = [keepExisting, acceptIncoming, merge].filter(Boolean).length;
    if (selectedCount !== 1) {
      throw new Error("Choose exactly one of --keep-existing, --accept-incoming, or --merge");
    }
    if (options.all && conflictId) {
      throw new Error("Use either a conflictId or --all, not both");
    }
    if (!options.all && !conflictId) {
      throw new Error("Provide a conflictId or use --all");
    }
    if (options.mergedText && !merge) {
      throw new Error("--merged-text can only be used with --merge");
    }
    if (options.all && options.mergedText) {
      throw new Error("--merged-text is only supported when resolving a single conflict");
    }

    const resolution = keepExisting
      ? "keep_existing"
      : acceptIncoming
        ? "accept_incoming"
        : "merge";
    const config = loadConfig();
    const { store, embedder } = createComponents(config);
    const conflictStore = new ConflictCandidateStore();
    const deps = { store, embedder, conflictStore };

    if (options.all) {
      const limit = parseLimitOption(options.limit, 20, 1, 100);
      const status = parseConflictStatusOption(options.status) || "open";
      const attention = parseConflictAttention(options.attention);
      if (options.attention && !attention) {
        throw new Error(`Invalid attention level: ${options.attention}`);
      }
      const records = filterConflictsByAttention(await conflictStore.listRecent({
        status,
        canonicalKey: options.canonicalKey,
        limit: Math.max(limit * 2, limit),
      }), attention, Boolean(options.stale)).slice(0, limit);

      const results: Array<{ conflictId: string; status?: string; error?: string }> = [];
      for (const record of records) {
        try {
          const resolved = await resolveConflictCandidate(deps, {
            conflictId: record.conflictId,
            resolution,
            notes: options.notes,
          });
          results.push({ conflictId: resolved.conflictId, status: resolved.status });
        } catch (error) {
          results.push({ conflictId: record.conflictId, error: errorMessage(error) });
        }
      }

      if (options.json) {
        console.log(JSON.stringify({
          total: records.length,
          resolved: results.filter((item) => item.status).length,
          failed: results.filter((item) => item.error).length,
          results,
        }, null, 2));
        return;
      }

      const lines = [
        `Batch resolve: ${records.length} conflict(s)`,
        `Resolution  : ${resolution}`,
      ];
      if (options.canonicalKey) {
        lines.push(`Canonical   : ${options.canonicalKey}`);
      }
      lines.push("");
      for (const item of results) {
        lines.push(
          item.error
            ? `${item.conflictId.slice(0, 8)}  ERROR  ${item.error}`
            : `${item.conflictId.slice(0, 8)}  ${item.status}`,
        );
      }
      console.log(lines.join("\n"));
      return;
    }

    const result = await resolveConflictCandidate(deps, {
      conflictId,
      resolution,
      ...(options.mergedText ? { mergedText: options.mergedText } : {}),
      notes: options.notes,
    });

    if (options.json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }

    console.log(formatConflictResolution(result));
  });

const kgFilterHelp = (cmd: string) => `
过滤选项（默认全关；一个都不传时输出与不带这组选项时完全一样）：
  ${cmd === "kg-compare" ? "只过滤分组候选一侧，再拿过滤后的候选做双向对照；正则一侧不变。\n  " : ""}依次过 谓词白名单 → 函数型判定 → 证据门槛，输出 funnel：每一步还剩多少组，没启用的标 skipped。
  JSON 另带 predicateStats：本 scope 每个谓词的 subjects / pairs / functionality / multiValuedSubjects，
  按 functionality 降序。
  functionality = 用到该谓词的不同 subject 数 ÷ 不同 (subject, 归一化 object) 对数，取值 (0, 1]，
  越接近 1 越像「一个主体同一时间只有一个值」（located_in 这类）。有候选组的谓词恒 < 1。

示例：
  conflicts ${cmd} --scope memory:pivot --functional-min 0.8 --json
  conflicts ${cmd} --scope memory:pivot --functional-min 0.8 --min-second-mentions 2
  conflicts ${cmd} --scope memory:pivot --predicates located_in,owned_by
`;

/** 四个过滤选项挂到命令上（kg-candidates / kg-compare 共用）。 */
function withKGFilterOptions(command: Command): Command {
  const kgFilterHelpText = kgFilterHelp(command.name());
  return command
    .option("--predicates <list>", "谓词白名单，逗号分隔，精确匹配（谓词本身不归一化）")
    .option("--functional-min <ratio>", "只留 functionality ≥ ratio 的谓词上的候选组，ratio ∈ (0, 1]，例如 0.8")
    .option("--functional-min-subjects <n>", "配合 --functional-min：谓词的 subject 少于 n 个按不满足处理（默认 3）")
    .option("--min-second-mentions <n>", "只留第二多取值的 mention_count ≥ n 的组（默认 1，即不过滤）")
    .addHelpText("after", kgFilterHelpText);
}

withKGFilterOptions(
  conflictsCommand
    .command("kg-candidates")
    .description("只读：KG 三元组按 (subject, predicate) 分组的多值候选（影子期，候选非判决）")
    .requiredOption("--scope <scope>", "scope（精确匹配）")
    .option("-n, --limit <n>", "按排序取前 n 组", "20")
    .option("--sample <n>", "改为随机抽 n 组（确定性，配 --seed）")
    .option("--seed <seed>", "抽样种子", "1")
    .option("--json", "JSON 格式输出"),
).action(async (options) => {
  const {
    filterKGCandidates,
    findKGContradictionCandidates,
    formatCandidateReport,
    hasCandidateFilter,
    loadScopeTriples,
    parseCandidateFilterArgs,
    sampleCandidates,
  } = await import("./kg-contradiction.js");
  const filterOpts = parseCandidateFilterArgs(options);
  const dbPath = resolveDbPath(loadConfig());
  const triples = await loadScopeTriples(dbPath, options.scope);
  const all = findKGContradictionCandidates(triples);
  const filtered = hasCandidateFilter(filterOpts) ? filterKGCandidates(all, triples, filterOpts) : undefined;
  const candidates = filtered ? filtered.candidates : all;
  const sampling = options.sample !== undefined;
  const n = sampling ? parseRequiredLimitOption(options.sample, "--sample", 1, 1000) : parseLimitOption(options.limit, 20, 1, 1000);
  const seed = Number.parseInt(String(options.seed), 10) || 1;
  const shown = sampling ? sampleCandidates(candidates, n, seed) : candidates.slice(0, n);
  const mode = sampling ? `random sample n=${n} seed=${seed}` : `top ${n}`;

  if (options.json) {
    const filterFields = filtered ? { funnel: filtered.funnel, predicateStats: filtered.predicateStats } : {};
    console.log(JSON.stringify({ scope: options.scope, tripleCount: triples.length, candidateCount: candidates.length, mode, ...filterFields, candidates: shown }, null, 2));
    return;
  }
  console.log(formatCandidateReport(options.scope, triples.length, candidates.length, shown, mode, filtered?.funnel));
});

withKGFilterOptions(
  conflictsCommand
    .command("kg-compare")
    .description("只读：同一 scope 上现有正则矛盾检测 (memory lint) 与 KG 分组候选的双向对照")
    .requiredOption("--scope <scope>", "scope（精确匹配）")
    .option("-n, --limit <n>", "文本输出每节最多列几条；0 = 全部", "0")
    .option("--json", "JSON 格式输出（始终完整）"),
).action(async (options) => {
  const {
    compareRegexWithCandidates,
    filterKGCandidates,
    findKGContradictionCandidates,
    formatComparisonReport,
    hasCandidateFilter,
    loadRegexInput,
    loadScopeTriples,
    parseCandidateFilterArgs,
    regexHitPairs,
  } = await import("./kg-contradiction.js");
  const filterOpts = parseCandidateFilterArgs(options);
  const dbPath = resolveDbPath(loadConfig());
  const [triples, regexInput] = await Promise.all([loadScopeTriples(dbPath, options.scope), loadRegexInput(dbPath, options.scope)]);
  const all = findKGContradictionCandidates(triples);
  // 过滤只作用在分组候选一侧；正则一侧与判断「有没有三元组」用的全部三元组都不变
  const filtered = hasCandidateFilter(filterOpts) ? filterKGCandidates(all, triples, filterOpts) : undefined;
  const candidates = filtered ? filtered.candidates : all;
  const pairs = regexHitPairs(regexInput.entries);
  const cmp = compareRegexWithCandidates(pairs, candidates, triples, new Set(regexInput.entries.map((e) => e.id)));
  const meta = { tripleCount: triples.length, regexInputCount: regexInput.entries.length, scanLimited: regexInput.scanLimited };

  if (options.json) {
    const filterFields = filtered ? { funnel: filtered.funnel, predicateStats: filtered.predicateStats } : {};
    console.log(JSON.stringify({ scope: options.scope, ...meta, ...filterFields, ...cmp }, null, 2));
    return;
  }
  const limit = Number.parseInt(String(options.limit), 10);
  console.log(formatComparisonReport(options.scope, meta, cmp, Number.isFinite(limit) && limit > 0 ? limit : 0, filtered?.funnel));
});

program
  .command("seed-patterns [file]")
  .description("批量写入 continuity / workflow pattern seeds")
  .option("-s, --scope <scope>", "默认 scope（仅覆盖 seed 里未显式提供的项）")
  .option("--source <source>", "默认 source（manual / agent / api）", "agent")
  .option("--json", "JSON 输出")
  .action(async (file: string | undefined, options) => {
    const path = workflowPatternSeedsPath(file);
    const raw = JSON.parse(readFileSync(path, "utf-8")) as unknown;
    if (!Array.isArray(raw)) {
      throw new Error(`Pattern seeds file must be a JSON array: ${path}`);
    }

    const config = loadConfig();
    const { store, embedder } = createComponents(config);
    const conflictStore = new ConflictCandidateStore();
    const existing = await store.list(undefined, "patterns", 1000, 0);
    const existingKeys = new Set(
      existing
        .map((entry) => {
          const title = extractWorkflowPatternTitle(entry);
          return title ? workflowPatternIdentity(title, entry.scope) : "";
        })
        .filter(Boolean),
    );

    const stored: Array<{ title: string; id: string; scope: string }> = [];
    const skipped: Array<{ title: string; scope: string }> = [];

    for (const seed of raw) {
      const input = normalizeWorkflowPatternSeed(seed, {
        scope: options.scope,
        source: options.source,
      });
      const scope = input.scope;
      const key = workflowPatternIdentity(input.title, scope);
      if (existingKeys.has(key)) {
        skipped.push({ title: input.title, scope });
        continue;
      }

      const record = await persistWorkflowPattern({ store, embedder, conflictStore, auditLogger: createAuditLogger() }, input);
      existingKeys.add(key);
      stored.push({ title: record.title, id: record.id, scope: record.resolvedScope });
    }

    if (options.json) {
      console.log(JSON.stringify({ path, stored, skipped }, null, 2));
      return;
    }

    const lines = [
      `Pattern seeds: ${path}`,
      `Stored      : ${stored.length}`,
      `Skipped     : ${skipped.length}`,
    ];

    if (stored.length > 0) {
      lines.push("");
      lines.push("Stored patterns:");
      for (const item of stored) {
        lines.push(`  ${item.id.slice(0, 8)}  ${item.scope}  ${item.title}`);
      }
    }

    if (skipped.length > 0) {
      lines.push("");
      lines.push("Skipped existing:");
      for (const item of skipped) {
        lines.push(`  ${item.scope}  ${item.title}`);
      }
    }

    console.log(lines.join("\n"));
  });

program
  .command("seed-cases [file]")
  .description("批量写入 continuity / reusable case seeds")
  .option("-s, --scope <scope>", "默认 scope（仅覆盖 seed 里未显式提供的项）")
  .option("--source <source>", "默认 source（manual / agent / api）", "agent")
  .option("--json", "JSON 输出")
  .action(async (file: string | undefined, options) => {
    const path = caseMemorySeedsPath(file);
    const raw = JSON.parse(readFileSync(path, "utf-8")) as unknown;
    if (!Array.isArray(raw)) {
      throw new Error(`Case seeds file must be a JSON array: ${path}`);
    }

    const config = loadConfig();
    const { store, embedder } = createComponents(config);
    const conflictStore = new ConflictCandidateStore();
    const existing = await store.list(undefined, "cases", 1000, 0);
    const existingKeys = new Set(
      existing
        .map((entry) => {
          const title = extractCaseMemoryTitle(entry);
          return title ? caseMemoryIdentity(title, entry.scope) : "";
        })
        .filter(Boolean),
    );

    const stored: Array<{ title: string; id: string; scope: string }> = [];
    const skipped: Array<{ title: string; scope: string }> = [];

    for (const seed of raw) {
      const input = normalizeCaseMemorySeed(seed, {
        scope: options.scope,
        source: options.source,
      });
      const scope = input.scope;
      const key = caseMemoryIdentity(input.title, scope);
      if (existingKeys.has(key)) {
        skipped.push({ title: input.title, scope });
        continue;
      }

      const record = await persistCaseMemory({ store, embedder, conflictStore, auditLogger: createAuditLogger() }, input);
      existingKeys.add(key);
      stored.push({ title: record.title, id: record.id, scope: record.resolvedScope });
    }

    if (options.json) {
      console.log(JSON.stringify({ path, stored, skipped }, null, 2));
      return;
    }

    const lines = [
      `Case seeds: ${path}`,
      `Stored    : ${stored.length}`,
      `Skipped   : ${skipped.length}`,
    ];

    if (stored.length > 0) {
      lines.push("");
      lines.push("Stored cases:");
      for (const item of stored) {
        lines.push(`  ${item.id.slice(0, 8)}  ${item.scope}  ${item.title}`);
      }
    }

    if (skipped.length > 0) {
      lines.push("");
      lines.push("Skipped existing:");
      for (const item of skipped) {
        lines.push(`  ${item.scope}  ${item.title}`);
      }
    }

    console.log(lines.join("\n"));
  });

program
  .command("seed-memories [file]")
  .description("批量写入 durable project / continuity memory seeds")
  .option("-s, --scope <scope>", "默认 scope（仅覆盖 seed 里未显式提供的项）")
  .option("--source <source>", "默认 source（manual / agent / api）", "agent")
  .option("--json", "JSON 输出")
  .action(async (file: string | undefined, options) => {
    const path = memorySeedsPath(file);
    const raw = JSON.parse(readFileSync(path, "utf-8")) as unknown;
    if (!Array.isArray(raw)) {
      throw new Error(`Memory seeds file must be a JSON array: ${path}`);
    }

    const config = loadConfig();
    const { store, embedder } = createComponents(config);
    const conflictStore = new ConflictCandidateStore();
    const existing = await store.list(undefined, undefined, 2000, 0);
    const existingKeys = new Set(
      existing
        .map((entry) => storeMemoryIdentity({
          category: entry.category,
          scope: entry.scope,
          text: entry.text,
          canonicalKey: extractStoreMemoryCanonicalKey(entry),
        }))
        .filter(Boolean),
    );

    const stored: Array<{ category: string; id: string; scope: string; text: string }> = [];
    const skipped: Array<{ category: string; scope: string; text: string }> = [];

    for (const seed of raw) {
      const input = normalizeStoreMemorySeed(seed, {
        scope: options.scope,
        source: options.source,
      });
      const scope = input.scope;
      const key = storeMemoryIdentity(input);
      if (existingKeys.has(key)) {
        skipped.push({ category: input.category, scope, text: input.text });
        continue;
      }

      const record = await persistMemory({ store, embedder, conflictStore, auditLogger: createAuditLogger() }, input);
      existingKeys.add(storeMemoryIdentity({
        category: input.category,
        scope: record.resolvedScope,
        text: input.text,
        canonicalKey: record.canonicalKey,
      }));
      stored.push({
        category: record.category,
        id: record.id,
        scope: record.resolvedScope,
        text: record.text,
      });
    }

    if (options.json) {
      console.log(JSON.stringify({ path, stored, skipped }, null, 2));
      return;
    }

    const lines = [
      `Memory seeds: ${path}`,
      `Stored      : ${stored.length}`,
      `Skipped     : ${skipped.length}`,
    ];

    if (stored.length > 0) {
      lines.push("");
      lines.push("Stored memories:");
      for (const item of stored) {
        lines.push(`  ${item.id.slice(0, 8)}  ${item.scope}  [${item.category}] ${seedTextPreview(item.text)}`);
      }
    }

    if (skipped.length > 0) {
      lines.push("");
      lines.push("Skipped existing:");
      for (const item of skipped) {
        lines.push(`  ${item.scope}  [${item.category}] ${seedTextPreview(item.text)}`);
      }
    }

    console.log(lines.join("\n"));
  });

// ─── demo ────────────────────────────────────────────────────────────────────

program
  .command("demo")
  .description("运行示例搜索，展示 RecallNest 工作效果")
  .action(async () => {
    const demoQueries = [
      "how to debug a failing bot",
      "telegram bridge setup",
      "memory search architecture",
    ];

    console.log("\n  RecallNest Demo\n");
    console.log("  Running sample queries to show what RecallNest can do.\n");

    const config = loadConfig();
    const { store } = createComponents(config);
    const stats = await store.stats();

    if (stats.totalCount === 0) {
      console.log("  Index is empty. Run `lm ingest --source all` first.\n");
      return;
    }

    console.log(`  Index: ${stats.totalCount} entries across ${Object.keys(stats.scopeCounts).length} scopes\n`);

    const { retriever, profile } = createComponents(config);
    for (const query of demoQueries) {
      console.log(`  Query: "${query}"`);
      const results = await retriever.retrieve({ query, limit: 3 });
      if (results.length === 0) {
        console.log("    (no results)\n");
        continue;
      }
      for (const r of results) {
        const preview = r.entry.text.slice(0, 80).replace(/\n/g, " ");
        console.log(`    [${r.score.toFixed(2)}] ${r.entry.scope} — ${preview}...`);
      }
      console.log();
    }

    console.log("  Try your own: lm search \"your question here\"\n");
  });

// ─── ingest ──────────────────────────────────────────────────────────────────

program
  .command("ingest")
  .description("导入对话记录到索引")
  .option("-s, --source <source>", "数据源: cc / codex / gemini / kimi / memory / ledgers / desktop / minis / all", "all")
  .option("-l, --limit <n>", "限制处理文件数（调试用）")
  .option("-v, --verbose", "详细输出")
  .option("--no-dedup", "跳过向量去重")
  .option("--no-llm", "禁用 LLM 提取（原始对话将跳过不存入，排入待处理队列）")
  .option("--recent [hours]", "快速模式：只处理最近 N 小时修改的文件（默认 2 小时），跳过 ingested-files 检查")
  .option("--obsidian <vault-path>", "导入 Obsidian vault（自动检测 .obsidian/ 目录）")
  .option("--connector <file-path>", "导入 connector-v1 格式 JSON 文件")
  .action(async (options) => {
    const config = loadConfig();
    const { store, embedder, llm } = createComponents(config);

    const source = options.source || "all";
    const limit = options.limit
      ? parseRequiredLimitOption(options.limit, "--limit", 1, Number.MAX_SAFE_INTEGER)
      : undefined;
    const verbose = options.verbose || false;
    const noDedup = options.dedup === false; // --no-dedup
    // --recent: quick mode — only process files modified within N hours, skip ingested-files check
    const recentHours: number | undefined = options.recent !== undefined
      ? (options.recent === true ? 2 : Number(options.recent))
      : undefined;
    if (recentHours !== undefined && (isNaN(recentHours) || recentHours <= 0)) {
      console.error("❌ --recent 参数必须是正数（小时数）");
      process.exitCode = 1;
      return;
    }
    const results: any[] = [];
    // 记忆对账没执行 / 出错 / 护栏拦下（24 小时去抖后）→ 整条 ingest 以退出码 3 结束，调用脚本据此发专门的报警
    let memoryReconcileAlert = false;
    // 对话原文 2026-10-06 起默认不入库（RECALLNEST_TRANSCRIPT_INGEST=on 才入）；这一轮跑哪些来源见 ingest-plan.ts
    const plan = planIngest(source, transcriptIngest());
    if (plan.skippedTranscriptSources.length > 0) {
      console.log(`\n⏸  对话入库已关（RECALLNEST_TRANSCRIPT_INGEST 没有设为 on）：${plan.skippedTranscriptSources.join(" / ")} 不切片、不嵌入、不写库`);
      console.log("   原文在 Deja 里查；Minis 投递目录的文件照样挪进存档；记忆文件照常。要重开见 env-config.ts transcriptIngest");
    }

    // Minis 投递目录 → data/minis-archive（Deja 从那里读，记忆库不读它），原因见 minis-archive.ts 文件头。
    // 入库开着：先入库，再只挪台账里记着已入库的。入库关着：没有「已入库」可等，放稳了（至少 60 秒没被改过）、
    // 整个文件写完了、能解析出对话的就挪——这里要是照旧拿台账当闸，文件永远不会被标成已处理，也就永远进不了 Deja，而且不报错。
    const runMinis = async (ingestOpts?: { limit?: number; verbose: boolean; noDedup: boolean; llm: typeof llm | null; recentHours?: number }) => {
      const minisSource = config.sources.minis;
      if (!minisSource) return;
      const minisPath = resolveSourcePath(minisSource.path, "minis");
      if (!existsSync(minisPath)) {
        if (source === "minis") console.log(`⚠️  Minis 目录不存在: ${minisPath}`);
        return;
      }
      if (plan.minis === "ingest-then-archive" && ingestOpts) {
        console.log("📱 导入 Minis 对话...");
        const r = await ingestCCTranscripts(store, embedder, minisPath, { ...ingestOpts, scopePrefix: "minis" });
        results.push(r);
        console.log(`  ✅ Minis: ${formatIngestSummary(r)}`);
      } else {
        console.log("📱 Minis 对话：不入库，只挪存档...");
      }
      const archiveDir = resolve(metaDir(import.meta), "..", "data", "minis-archive");
      const moved = archiveIngestedMinisFiles(
        minisPath,
        archiveDir,
        plan.minis === "ingest-then-archive" ? isProcessed : settledCheck(),
        // 关着时多看一条「文件写完了」：解析会跳过残缺行，半截文件也解析得出对话
        (p) => (plan.minis === "ingest-then-archive" || isCompleteJsonl(p)) && parseCCTranscript(p).length > 0,
      );
      if (moved.archived.length > 0 || moved.errors.length > 0) {
        const failed = moved.errors.length > 0
          ? `，${moved.errors.length} 个出错、原件留在原处：${moved.errors.join("；")}`
          : "";
        console.log(`  📦 Minis 存档: ${moved.archived.length} 个移入 data/minis-archive${failed}`);
      }
    };
    // 只挪存档用不着嵌入接口，所以排在接口预检之前：接口挂了（预检失败会直接退出）也不耽误对话进 Deja
    if (plan.minis === "archive-only") await runMinis();

    // Pre-flight: validate embedding API before processing any files
    console.log("\n🔑 验证 Embedding API...");
    const testResult = await embedder.test();
    if (!testResult.success) {
      console.error(`\n❌ Embedding API 验证失败: ${testResult.error}`);
      console.error("   → 检查 .env 中的 JINA_API_KEY 是否正确");
      console.error("   → 获取免费 key: https://jina.ai/embeddings/");
      console.error("   → 运行 lm doctor 查看完整诊断\n");
      process.exitCode = 1;
      return;
    }
    console.log(`  ✅ ${config.embedding.model} (${testResult.dimensions}d)`);

    // LLM status — respect --no-llm flag
    // commander 把 --no-llm 解析成 options.llm=false（不产生 options.noLlm），对齐 --no-dedup 的取反键写法
    const noLlm = options.llm === false;
    const effectiveLlm = noLlm ? null : llm;
    if (noLlm) {
      console.log("  ⚠️  LLM: 已通过 --no-llm 禁用，原始对话将跳过不存入");
    } else if (llm) {
      const llmTest = await llm.test();
      console.log(llmTest.success
        ? `  ✅ LLM: ${config.llm?.model} (L0 摘要 + 语义去重)`
        : `  ⚠️  LLM: ${config.llm?.model} 连接失败，原始对话将跳过不存入`);
    } else {
      console.log("  ⚠️  LLM: 未配置，原始对话将跳过不存入（配置 config.json → llm 以启用）");
    }

    // Drain pending queue if LLM is available（队列里是对话切片，回填等于入库，跟着对话入库的开关走）
    if (effectiveLlm && plan.drainPendingQueue) {
      const { drainPendingQueue } = await import("./ingest.js");
      const drained = await drainPendingQueue(store, embedder, effectiveLlm);
      if (drained.processed > 0) {
        console.log(`  ♻️  Pending queue: ${drained.processed} processed, ${drained.errors} errors`);
      }
    }

    console.log(`  ${noDedup ? "⚠️  去重已禁用 (--no-dedup)" : "✅ 两阶段去重: vector + LLM 语义判断"}`);
    if (recentHours !== undefined) {
      console.log(`  ⚡ 快速模式: 只处理最近 ${recentHours} 小时修改的文件，跳过 ingested-files 检查`);
    }
    console.log();
    console.log(`🔄 开始导入记忆 (source: ${source})...\n`);

    const ingestOpts = { limit, verbose, noDedup, llm: effectiveLlm, recentHours };

    // CC Transcripts
    // CC 按 cwd 编码 project 子目录，所有有 jsonl 的子目录都要 ingest（不只是 jsonl 最多的那个）
    if (plan.transcriptSources.includes("cc")) {
      console.log("📝 导入 Claude Code 对话...");
      const ccSource = config.sources.cc;
      if (ccSource) {
        const ccPaths = ccSource.path === "auto"
          ? detectCCPath()
          : [expandHome(ccSource.path)];
        if (ccPaths.length === 0) {
          throw new Error("Could not auto-detect Claude Code transcript path. Set sources.cc.path in config.json.");
        }
        for (const ccPath of ccPaths) {
          const r = await ingestCCTranscripts(store, embedder, ccPath, ingestOpts);
          results.push(r);
          console.log(`  ✅ CC [${basename(ccPath)}]: ${formatIngestSummary(r)}`);
          maybeWarnHighCCDedupRate(r);
        }
      }
    }

    // Codex Sessions
    if (plan.transcriptSources.includes("codex")) {
      console.log("🤖 导入 Codex 对话...");
      const r = await ingestCodexSessions(store, embedder, ingestOpts);
      results.push(r);
      console.log(`  ✅ Codex: ${formatIngestSummary(r)}`);
    }

    // Kimi Code Sessions (wire.jsonl 事件流，~/.kimi-code/sessions/)
    if (plan.transcriptSources.includes("kimi")) {
      console.log("🌙 导入 Kimi Code 对话...");
      const r = await ingestKimiSessions(store, embedder, ingestOpts);
      results.push(r);
      console.log(`  ✅ Kimi: ${formatIngestSummary(r)}`);
    }

    // Gemini Sessions (JSON format under ~/.gemini/tmp/*/chats/)
    if (plan.transcriptSources.includes("gemini")) {
      console.log("💎 导入 Gemini 对话...");
      const r = await ingestGeminiSessions(store, embedder, {
        limit,
        verbose,
        noDedup,
        llm: effectiveLlm,
        recentHours,
      });
      results.push(r);
      console.log(`  ✅ Gemini: ${formatIngestSummary(r)}`);
    }

    // Claude Desktop / claude.ai web conversations (CC transcript format)
    if (plan.transcriptSources.includes("desktop")) {
      const desktopSource = config.sources.desktop;
      if (desktopSource) {
        const desktopPath = resolve(metaDir(import.meta), "..", desktopSource.path);
        if (existsSync(desktopPath)) {
          console.log("🖥️  导入 Claude Desktop 对话...");
          const r = await ingestCCTranscripts(store, embedder, desktopPath, ingestOpts);
          results.push(r);
          console.log(`  ✅ Desktop: ${formatIngestSummary(r)}`);
          maybeWarnHighCCDedupRate(r);
        } else if (source === "desktop") {
          console.log("⚠️  Desktop 目录不存在，请先运行: bun scripts/pull-claude-desktop.ts");
        }
      }
    }

    // Minis (iPhone) —— 手机 agent 自己把对话写进这个目录，ingest 顺带扫走。
    // 为什么是独立源而不是复用 desktop：scope 前缀决定了 memory-boundaries 怎么降权，
    // 混在 cc: 里的话来源在库里就分辨不出来（那正是 2026-08-12 起挂着的缺口）。
    if (plan.minis === "ingest-then-archive") await runMinis(ingestOpts);

    // Memory markdown files
    if (plan.memory) {
      console.log("📚 导入记忆文件...");
      const memSource = config.sources.memory;
      if (memSource && memSource.path === "auto") {
        // auto 路径保持旧行为（追加式导入 + 全库判重）；对账只在显式配置路径时启用（互审 K4）
        const memPath = resolveSourcePath(memSource.path, "memory");
        const r = await ingestMarkdownFiles(store, embedder, memPath, "memory", {
          verbose,
          noDedup,
          llm: effectiveLlm,
          recentHours,
        });
        results.push(r);
        console.log(`  ✅ Memory: ${formatIngestSummary(r)}`);
      } else if (memSource) {
        // 显式路径：按文件对账（src/memory-reconcile.ts）。它每轮全量比对现行文件，--recent / --limit 不适用（互审 K2）
        if (recentHours !== undefined || limit !== undefined) {
          console.log("  ℹ️  记忆文件走对账（每轮全量比对现行文件），--recent / --limit 对它不生效");
        }
        const paths = checkReconcilePaths(config);
        if (!paths.ok) {
          console.log(`  ⚠️ Memory: 对账没有执行——${paths.reason}`);
          memoryReconcileAlert = true;
        } else {
          try {
            const outcome = await reconcileMemoryDocuments({
              store,
              embedder,
              llm: effectiveLlm,
              auditLogger: createAuditLogger(),
              memDir: resolveSourcePath(memSource.path, "memory"),
              dataDir: paths.dataDir,
              explicitPath: true,
              apply: true,
            });
            results.push(reconcileToIngestResult(outcome));
            console.log(`  ✅ Memory: ${formatReconcileSummary(outcome)}`);
            if (outcome.journalPath) console.log(`     对账日志: ${outcome.journalPath}`);
            if (outcome.alert) memoryReconcileAlert = true;
          } catch (err) {
            console.log(`  ❌ Memory: 对账出错——${err instanceof Error ? err.message : String(err)}`);
            memoryReconcileAlert = true;
          }
        }
      }

    }

    // 会话账本（ledgers/YYYY-MM/<sid8>.md）：记忆文件对账只认顶层 *.md，账本走自己的源与 scope memory:ledger。
    // 只在 sources.ledgers.path 显式配置时跑（P1 ①，2026-10-23）；`--source ledgers` 可单跑（P1 互审 R1 Kimi #7）
    const ledgerSource = config.sources.ledgers;
    if (plan.ledgers && (!ledgerSource || ledgerSource.path === "auto")) {
      // 只在点名 --source ledgers 时说一声；--source all 而没配账本是常态，不打扰
      if (source === "ledgers") console.log("  ⚠️ Ledgers: 没有显式配置 sources.ledgers.path，账本对账没有执行");
    } else if (plan.ledgers && ledgerSource) {
      const ledgerDir = resolveSourcePath(ledgerSource.path, "ledgers");
      const paths = checkReconcilePaths(config);
      if (!paths.ok) {
        console.log(`  ⚠️ Ledgers: 对账没有执行——${paths.reason}`);
        memoryReconcileAlert = true;
      } else if (!existsSync(ledgerDir)) {
        console.log(`  ℹ️  Ledgers: 账本目录还不存在（${ledgerDir}），跳过`);
      } else {
        try {
          const outcome = await reconcileMemoryDocuments({
            store,
            embedder,
            llm: effectiveLlm,
            auditLogger: createAuditLogger(),
            memDir: ledgerDir,
            dataDir: paths.dataDir,
            explicitPath: true,
            apply: true,
            source: LEDGER_DOC_SOURCE,
          });
          results.push({ ...reconcileToIngestResult(outcome), source: "ledgers" });
          console.log(`  ✅ Ledgers: ${formatReconcileSummary(outcome)}`);
          if (outcome.journalPath) console.log(`     对账日志: ${outcome.journalPath}`);
          if (outcome.alert) memoryReconcileAlert = true;
        } catch (err) {
          console.log(`  ❌ Ledgers: 对账出错——${err instanceof Error ? err.message : String(err)}`);
          memoryReconcileAlert = true;
        }
      }
    }

    // Obsidian vault (--obsidian <path>)
    if (options.obsidian) {
      console.log("🗃️  导入 Obsidian vault...");
      const r = await ingestObsidianVault(store, embedder, options.obsidian, {
        verbose,
        noDedup,
        llm: effectiveLlm,
      });
      results.push(r);
      console.log(`  ✅ Obsidian: ${formatIngestSummary(r)}`);
    }

    // Connector-v1 file (--connector <path>)
    if (options.connector) {
      console.log("🔌 导入 connector-v1 文件...");
      const { readFileSync: readFs } = await import("node:fs");
      const connectorContent = readFs(options.connector, "utf-8");
      const r = await ingestConnectorFile(store, embedder, connectorContent, {
        verbose,
        noDedup,
        llm: effectiveLlm,
      });
      results.push(r);
      console.log(`  ✅ Connector: ${formatIngestSummary(r)}`);
    }

    // Summary
    console.log("\n📊 导入汇总:");
    let totalChunks = 0;
    let totalDeduped = 0;
    let totalErrors = 0;
    const totalDedupReasons = {
      hard: 0,
      exact: 0,
      "llm-skip": 0,
      "llm-merge": 0,
      unique: 0,
    } as IngestResult["dedupReasonCounts"];
    for (const r of results) {
      totalChunks += r.chunksIngested;
      totalDeduped += r.chunksDeduped;
      totalErrors += r.errors.length;
      for (const reason of Object.keys(totalDedupReasons) as Array<keyof typeof totalDedupReasons>) {
        totalDedupReasons[reason] += r.dedupReasonCounts[reason];
      }
      if (r.errors.length > 0 && verbose) {
        console.log(`  ⚠️  ${r.source} errors:`);
        for (const e of r.errors.slice(0, 5)) {
          console.log(`     ${e}`);
        }
      }
    }
    console.log(
      `  总计: ${totalChunks} chunks 已索引, ${totalDeduped} chunks 去重 (hard:${totalDedupReasons.hard}, exact:${totalDedupReasons.exact}, llm-skip:${totalDedupReasons["llm-skip"]}, llm-merge:${totalDedupReasons["llm-merge"]}), ${totalErrors} errors`,
    );
    console.log();
    if (memoryReconcileAlert) {
      console.log("⚠️ 记忆 / 账本对账需要人看（见上面 Memory: / Ledgers: 行），以退出码 3 结束");
      process.exitCode = 3;
    }
  });

// ─── checkpoint-mirror-backfill ───────────────────────────────────────────────
// checkpoint 镜像（src/checkpoint-mirror.ts）的一次性回填：每场会话取最新的 rich checkpoint 写进 scope
// `checkpoint`，已是这一版的跳过，可重复跑。输出只有计数，不打印 checkpoint 正文。
// --db-path / --checkpoints-dir 只给演练用：指向生产库以外的副本；指向配置里的生产库会被拒绝（生产库不传这个参数）。

program
  .command("checkpoint-mirror-backfill")
  .description("把现有 checkpoint 按会话取最新一份镜像进记忆库（scope checkpoint；默认写库，--dry-run 只数）")
  .option("--dry-run", "只数会做什么，不嵌入、不写库")
  .option("--db-path <dir>", "演练用：写进这个 LanceDB 副本，而不是配置里的生产库")
  .option("--checkpoints-dir <dir>", "演练用：从这个目录读 checkpoint，而不是 data/session-checkpoints")
  .action(async (options: { dryRun?: boolean; dbPath?: string; checkpointsDir?: string }) => {
    const config = loadConfig();
    // The mirror's write lock lives under the data dir resolved from the working directory, the
    // database under the repo; both must be the ones the running MCP / API processes use, or the
    // backfill and a live save would hold different locks (互审 R3 N1). Run from the repo root.
    // A drill copy given on the command line — not config.dbPath, which only resolveDbPath reads.
    const drillCopy = options.dbPath;
    const paths = checkReconcilePaths(config, { requireTable: !drillCopy });
    if (!paths.ok) {
      console.error(`❌ ${paths.reason}`);
      process.exitCode = 2;
      return;
    }
    const { store: prodStore, embedder } = createComponents(config);
    let dbPath = paths.dbPath;
    if (drillCopy) {
      const target = realpathSync(resolve(expandHome(drillCopy)));
      if (existsSync(paths.dbPath) && target === realpathSync(paths.dbPath)) {
        console.error("❌ --db-path 指向的就是生产库；写生产库不传这个参数");
        process.exitCode = 2;
        return;
      }
      if (!existsSync(join(target, "memories.lance"))) {
        console.error(`❌ 库目录里没有 memories 表：${target}`);
        process.exitCode = 2;
        return;
      }
      dbPath = target;
    }
    const { SessionCheckpointStore } = await import("./session-store.js");
    const checkpointStore = options.checkpointsDir
      ? new SessionCheckpointStore(resolve(expandHome(options.checkpointsDir)))
      : new SessionCheckpointStore();
    const records = await checkpointStore.listRecent({ limit: Number.MAX_SAFE_INTEGER });
    console.log(`库: ${dbPath}`);
    console.log(`checkpoint 目录: ${checkpointStore.dataDir}`);
    let deps: CheckpointMirrorDeps;
    if (options.dryRun) {
      // Plain reads only — MemoryStore's initialization could add columns or build an index.
      const reader = await openReadOnlyMirrorReader(dbPath);
      deps = {
        store: { getById: (id: string) => reader.getById(id), upsertUnlessNewer: async () => { throw new Error("dry run does not write"); } },
        embedder,
      };
    } else {
      // Same tokenizer the MCP server registers at startup, so backfilled rows get the same
      // language / fts_text as rows the MCP tool writes (互审 R3 N3).
      await autoRegisterBabelMemory();
      deps = { store: drillCopy ? new MemoryStore({ dbPath, vectorDim: embedder.dimensions }) : prodStore, embedder };
    }
    const result = await backfillCheckpointMirror(deps, records, {
      dryRun: Boolean(options.dryRun),
      onProgress: (done, total) => {
        if (done % 50 === 0 || done === total) console.log(`  ${done}/${total}`);
      },
    });
    console.log(JSON.stringify({ dryRun: Boolean(options.dryRun), ...result }, null, 2));
    if ((result.statuses.failed ?? 0) > 0) process.exitCode = 1;
  });

// ─── checkpoint-mirror-purge ─────────────────────────────────────────────────
// 撤回 checkpoint 镜像：建 data/checkpoint-mirror.off 停掉所有进程的镜像写入（每次写都读它），
// 再持镜像写锁按 scope 精确等于 checkpoint 删除。不带 --yes 只数不删。恢复镜像：删掉开关文件。

program
  .command("checkpoint-mirror-purge")
  .description("撤回 checkpoint 镜像：停写并删除 scope 恰为 checkpoint 的全部行（不带 --yes 只数）")
  .option("--yes", "确认执行")
  .action(async (options: { yes?: boolean }) => {
    const config = loadConfig();
    const paths = checkReconcilePaths(config);
    if (!paths.ok) {
      console.error(`❌ ${paths.reason}`);
      process.exitCode = 2;
      return;
    }
    console.log(`库: ${paths.dbPath}`);
    if (!options.yes) {
      const table = await (await (await loadLanceDB()).connect(paths.dbPath)).openTable("memories");
      console.log(`scope = 'checkpoint' 的行数: ${await table.countRows("scope = 'checkpoint'")}（加 --yes 才会停写并删除）`);
      return;
    }
    const result = await purgeCheckpointMirror(paths.dbPath);
    console.log(JSON.stringify(result, null, 2));
    console.log("开关文件 data/checkpoint-mirror.off 已建，镜像写入已停；要恢复，删掉这个文件。几分钟后再跑一次本命令（不带 --yes）确认仍是 0。");
    if (result.rowsAfter !== 0) process.exitCode = 1;
  });

// ─── reconcile-memory ────────────────────────────────────────────────────────
// 记忆文件对账的手动入口：默认只打印计划不写库；--apply 执行；--undo 按对账日志逐条撤销。
// 定时导入（ingest）在显式配置 sources.memory.path 时自动做同一件事，这里是给首轮存量清理、
// 护栏拦下后人工放行、以及出问题时撤销用的。输出只有数量、文件名和 id 前 8 位，不打印切片正文。

program
  .command("reconcile-memory")
  .description("记忆文件对账：让 memory 源的文档切片与现行记忆文件一一对应（默认只看计划，不写库）")
  .option("--apply", "执行：插入 → 恢复 → 下架")
  .option("--max-retire <n>", "本次下架上限（默认 max(300, 活跃文档切片数的 25%)，也可用 RECALLNEST_MEMORY_RECONCILE_MAX_RETIRE）")
  .option("--undo <journal>", "按对账日志（data/reconcile-journals/*.jsonl）逐条撤销；按日志第一行写的源撤（旧日志看文件名），--ledgers 显式指定账本源")
  .option("--ledgers", "对会话账本目录（sources.ledgers.path，scope memory:ledger）而不是记忆文件目录")
  .option("--json", "以 JSON 输出计划与结果")
  .action(async (options) => {
    const config = loadConfig();
    const paths = checkReconcilePaths(config);
    console.log(`库: ${paths.dbPath}`);
    console.log(`数据目录（锁 / 审计 / 对账日志）: ${paths.dataDir}`);
    if (!paths.ok) {
      console.error(`❌ ${paths.reason}`);
      process.exitCode = 2;
      return;
    }
    const { store, embedder, llm } = createComponents(config);

    if (options.undo) {
      const journalPath = resolve(String(options.undo));
      let r: Awaited<ReturnType<typeof undoMemoryReconcile>>;
      try {
        // 按哪个源撤：--ledgers 显式优先，其次日志第一行写的源，再次文件名前缀（没有头的旧日志），都没有按记忆文件；
        // 撤销只动 scope 对得上的行（P1 互审 R3 Codex NEW-4 / Kimi NEW-3）
        r = await undoMemoryReconcile({ store, auditLogger: createAuditLogger() }, journalPath, { auditPath: join(paths.dataDir, "audit.jsonl"), source: options.ledgers ? LEDGER_DOC_SOURCE : undefined, knownSources: [MEMORY_DOC_SOURCE, LEDGER_DOC_SOURCE] });
      } catch (err) {
        console.error(`❌ ${err instanceof Error ? err.message : String(err)}`);
        process.exitCode = 2;
        return;
      }
      const ids8 = (ids: string[]) => `${ids.slice(0, 20).map((id) => id.slice(0, 8)).join(" ")}${ids.length > 20 ? ` …（共 ${ids.length}）` : ""}`;
      const viaLabel = { explicit: "--ledgers 指定", header: "日志头", filename: "日志文件名", default: "默认" }[r.sourceVia];
      console.log(`按源 ${r.source} 撤销（${viaLabel}）`);
      console.log(`撤销完成：写回 ${r.restored} 条，本轮插入的 ${r.insertsRetired} 条改为下架，期间被改过而跳过 ${r.skippedConflict.length} 条，合并链依赖未满足而保留 ${r.skippedDependency.length} 条，文字已被 forget 而保留非活跃 ${r.skippedForgotten.length} 条，不在这个源的 scope 里而没动 ${r.skippedWrongScope.length} 条`);
      if (r.skippedWrongScope.length > 0) console.log(`  ⚠️ 不在 scope 里的 id（前 8 位，源多半选错了）: ${ids8(r.skippedWrongScope)}`);
      if (r.skippedConflict.length > 0) console.log(`  被改过而跳过的 id（前 8 位）: ${ids8(r.skippedConflict)}`);
      if (r.skippedDependency.length > 0) console.log(`  保留的合并链成员 id（它原来指向的那一行已不活跃、或本次撤销会把它撤掉，撤了会断链）: ${ids8(r.skippedDependency)}`);
      if (r.skippedForgotten.length > 0) console.log(`  文字已被 forget、没撤回活跃的 id: ${ids8(r.skippedForgotten)}`);
      if (r.unparsedLines > 0) console.log(`  ⚠️ 日志里有 ${r.unparsedLines} 行解析不了（多半是写到一半的截断尾行），已跳过`);
      console.log(`撤销日志: ${r.undoJournalPath}`);
      console.log("⚠️ 撤销后把 sources.memory.path 改回 auto 或暂停导入，否则下一轮对账会按现行文件重新对一遍");
      return;
    }

    const sourceKey = options.ledgers ? "ledgers" : "memory";
    const memSource = config.sources[sourceKey];
    if (!memSource || memSource.path === "auto") {
      console.error(`❌ 需要在 config.json 里显式配置 sources.${sourceKey}.path（当前为 auto 或未配置）`);
      process.exitCode = 2;
      return;
    }
    const memDir = resolveSourcePath(memSource.path, sourceKey);
    console.log(`${options.ledgers ? "账本目录" : "记忆目录"}: ${memDir}`);
    const maxRetire = options.maxRetire !== undefined
      ? parseRequiredLimitOption(options.maxRetire, "--max-retire", 0, Number.MAX_SAFE_INTEGER)
      : undefined;

    const outcome = await reconcileMemoryDocuments({
      store,
      embedder,
      llm,
      auditLogger: createAuditLogger(),
      memDir,
      dataDir: paths.dataDir,
      explicitPath: true,
      apply: Boolean(options.apply),
      maxRetire,
      source: options.ledgers ? LEDGER_DOC_SOURCE : undefined,
    });

    const plan = outcome.plan;
    const countBy = <T,>(items: T[], key: (item: T) => string): Record<string, number> => {
      const out: Record<string, number> = {};
      for (const item of items) out[key(item)] = (out[key(item)] ?? 0) + 1;
      return out;
    };
    const topFiles = (items: Array<{ file: string | null }>): Array<[string, number]> =>
      Object.entries(countBy(items, (i) => i.file ?? "(无文件名)")).sort((a, b) => b[1] - a[1]).slice(0, 10);

    if (options.json) {
      console.log(JSON.stringify({
        ran: outcome.ran,
        skippedReason: outcome.skippedReason ?? null,
        mode: options.apply ? "apply" : "dry-run",
        maxRetire: outcome.maxRetire,
        guard: outcome.guard,
        alert: outcome.alert,
        journalPath: outcome.journalPath,
        plan: plan && {
          currentFiles: plan.currentFiles,
          currentChunks: plan.currentChunks,
          currentDistinct: plan.currentDistinct,
          existingRows: plan.existingRows,
          activeDocRows: plan.activeDocRows,
          filesWithActiveDocRows: plan.filesWithActiveDocRows,
          keep: plan.keep,
          insert: plan.insert.length,
          insertAltId: plan.insertAltId,
          insertByFile: topFiles(plan.insert.map((i) => ({ file: i.chunk.file }))),
          retire: plan.retire.length,
          retireByReason: countBy(plan.retire, (r) => r.reason),
          retireByFile: topFiles(plan.retire),
          reactivate: countBy(plan.reactivate, (r) => `${r.kind}${r.kind === "broken-consolidation" && r.targetRetiredThisRun ? "(目标本轮下架)" : ""}`),
          representedByConsolidation: plan.representedByConsolidation,
          exceptionForgotten: plan.exceptionForgotten,
          exceptionOtherInactive: plan.exceptionOtherInactive,
          exceptionOtherInactiveIds: plan.exceptionOtherInactiveIds.map((id) => id.slice(0, 8)),
        },
        applied: outcome.applied,
      }, null, 2));
    } else {
      console.log(`\n${options.apply ? "执行结果" : "计划（未写库，加 --apply 执行）"}: ${formatReconcileSummary(outcome)}`);
      if (plan) {
        console.log(`  库里 scope "memory" 共 ${plan.existingRows} 行，其中活跃文档切片 ${plan.activeDocRows} 条、涉及 ${plan.filesWithActiveDocRows} 个文件；单轮下架上限 ${outcome.maxRetire}`);
        const byReason = countBy(plan.retire, (r) => r.reason);
        if (plan.retire.length > 0) console.log(`  下架按原因: ${Object.entries(byReason).map(([k, v]) => `${k} ${v}`).join("，")}`);
        if (plan.retire.length > 0) console.log(`  下架最多的文件: ${topFiles(plan.retire).map(([f, n]) => `${f} ${n}`).join("，")}`);
        if (plan.insert.length > 0) console.log(`  插入最多的文件: ${topFiles(plan.insert.map((i) => ({ file: i.chunk.file }))).map(([f, n]) => `${f} ${n}`).join("，")}`);
        if (plan.exceptionOtherInactive > 0) console.log(`  例外②（同文只剩被别的机制下架的行，未推翻）id 前 8 位: ${plan.exceptionOtherInactiveIds.slice(0, 20).map((id) => id.slice(0, 8)).join(" ")}`);
      }
      if (outcome.journalPath) console.log(`  对账日志（撤销用）: ${outcome.journalPath}`);
    }
    if (outcome.alert) process.exitCode = 3;
  });

// ─── dream ───────────────────────────────────────────────────────────────────
// P3 调度化入口:launchd 经 scripts/dream-consolidation.sh 调用本命令,
// 输出 [[DREAM_STATUS]] ok|skip|blocked 标记供脚本判定(同 weekly-distill 的
// [[DISTILL_STATUS]] 模式)。dream 是 auto-gc / usageStatus 快照 / consolidation
// 的唯一生产触发点——没有它们整条维护链就是死代码(2026-06-11 临床重审实锤)。

program
  .command("dream")
  .description("运行 dream 离线整固管线 (Orient/Gather/Consolidate/Prune)")
  .option("--scope <scope>", "目标 scope(默认前缀家族匹配;加 --exact-scope 变精确)", "cc")
  .option("--exact-scope", "把 --scope 当成一个具体 scope 名精确匹配,不做前缀家族展开(调度入口必带)")
  .option("--auto", "扫描 activity-counter 中写计数达标的所有 scope，逐个跑 dream（单 scope 失败不阻断其他）")
  .option("--force", "跳过 min-writes 门槛强制运行")
  .action(async (options: { scope: string; auto?: boolean; force?: boolean; exactScope?: boolean }) => {
    const config = loadConfig();
    const { store, embedder, llm } = createComponents(config);
    // Same activity-stats file the store writes per-scope counts to (beside the LanceDB dir).
    const activityStatsPath = join(dirname(store.dbPath), "activity-stats.json");
    // KG evidence for triple-overlap merging — same gate as the MCP server
    const kgStore = isKGModeEnabled() ? new KGStore({ dbPath: store.dbPath }) : null;

    if (options.auto) {
      const eligible = listScopesAboveThreshold(DEFAULT_DREAM_CONFIG.minWritesForDream, { statsPath: activityStatsPath });
      // 巨型 scope 交给专用 schedule,不占日常轮次的 wall-clock 预算(理由见
      // DreamConfig.autoExcludeScopes:07-30 那轮 6h 只跑了 15/507,而 memory 独占 79% 的条数)。
      const { run: nonMemoryScopes, deferred } = partitionAutoDreamScopes(eligible, DEFAULT_DREAM_CONFIG.autoExcludeScopes);
      if (deferred.length > 0) {
        // 不静默:被挪走的 scope 必须在日志里看得见,否则"今天怎么没跑 memory"只能靠翻代码回答。
        // 前缀刻意用 `[dream]` 而不是 `dream --auto:`——后者是 dream-checkup.sh 抓「达标 scope 数」
        // 的锚点,多一行同前缀的会混进它的取数。
        console.log(`[dream] ${deferred.length} 个 scope 交给专用 schedule，本轮不跑 → ${deferred.join(", ")}`);
      }

      // 2026-08-16 策略排除（互审 C2/K5）：与上面的 deferred **语义不同,别合并**——
      // deferred 是"别处会跑",这里是"没有任何 schedule 会跑"。日志措辞必须分开,
      // 否则将来查"pivot 怎么没巩固"会被误导去找那个并不存在的专用 job。
      // 同时清写计数:runDream 对它返回 skipped 不会 resetWriteCount,不清则计数无限
      // 累积、每天都进达标队列白跑一次(这正是 07-02 那个"处理完不出队"bug 的形状)。
      const neverDream = DEFAULT_DREAM_CONFIG.neverDreamScopes;
      const policyExcluded = nonMemoryScopes.filter(s => neverDream.includes(s));
      const afterPolicy = nonMemoryScopes.filter(s => !neverDream.includes(s));
      if (policyExcluded.length > 0) {
        const prunedPolicy = await pruneWriteCounts(s => neverDream.includes(s), { statsPath: activityStatsPath });
        console.log(
          `[dream] ${policyExcluded.length} 个 scope 按策略不参与巩固（neverDreamScopes，无专用 schedule）` +
          ` → ${policyExcluded.join(", ")}；已清写计数 ${prunedPolicy.length} 个`,
        );
      }

      // 2026-08-14 transcript scope 整体出队（dream 写爆库根治的准入侧）：
      // transcript 是原文层（shared-behaviors §5.3——原文归 Deja/ingest 管，提炼归
      // pivot 池），历史会话被 ingest 批量灌入就把写计数打过门槛，2026-08 实测达标
      // 队列 95% 是 codex/cc 会话 scope、dream 派生产物 96.6% 落在不参与日常检索的
      // transcript scope 上——巩固算力几乎全部空转，还把 _versions 写到 7.7GB。
      // 出队同时清扫计数（含未达标条目——历史会话只增不减，不清则 stats 文件无限膨胀；
      // ingest 白天会再写回、次日 04:00 再清，稳态保持小）。判定用 memory-boundaries
      // 的 isTranscriptScope（接新端时那边本来就要求同步前缀清单）。
      const scopes = afterPolicy.filter(s => !isTranscriptScope(s));
      const transcriptEligible = afterPolicy.length - scopes.length;
      const prunedTranscripts = await pruneWriteCounts(isTranscriptScope, { statsPath: activityStatsPath });
      if (prunedTranscripts.length > 0 || transcriptEligible > 0) {
        console.log(
          `[dream] transcript 原文层不参与巩固（§5.3）：清扫 ${prunedTranscripts.length} 个 scope 的写计数` +
          `（其中达标 ${transcriptEligible} 个）→ 样例: ${prunedTranscripts.slice(0, 5).join(", ")}`,
        );
      }

      // 2026-08-14 全库 GC 兜底（互审 C5-P0）：dream 是 auto-gc 的唯一生产触发点，而
      // maybeRunGc 藏在 runDreamInner 里 —— transcript 出队后 durable 队列可为空，若在
      // 进循环前就 exit，全库 GC 检查会静默消失、归档管线停转。这里无条件补调一次：
      // GC 自带 24h stamp + 跨进程锁，循环内已触发过则本次 too_soon 跳过，幂等零成本。
      // 失败只记日志不并入 blocked：GC 是 best-effort 维护，明天还有机会。
      const runGcBackstop = async (): Promise<void> => {
        try {
          const gc = await maybeRunGc(store, DEFAULT_DREAM_CONFIG.gc);
          console.log(
            `[dream] 全库 GC 兜底: ${gc.triggered
              ? `archived ${gc.archivedCount}, dissolved version groups ${gc.dissolvedVersionGroups}`
              : gc.dissolvedVersionGroups > 0
                ? `dissolved version groups ${gc.dissolvedVersionGroups}; archive skipped — ${gc.reason}`
              : `skipped — ${gc.reason}`}`,
          );
        } catch (err) {
          console.error(`[dream] 全库 GC 兜底失败（不阻断本轮判定）: ${err instanceof Error ? err.message : String(err)}`);
        }
      };

      if (scopes.length === 0) {
        // 三种空分开说:真没人达标 / 达标的全被挪走或全是 transcript——混成一句会让排障跑偏。
        console.log(
          eligible.length === 0
            ? "dream --auto: 无达标 scope（写计数均低于门槛）"
            : "dream --auto: 达标 scope 均为 transcript（已清扫）、已交专用 schedule 或按策略排除，本轮无事可做",
        );
        await runGcBackstop();
        console.log("[[DREAM_STATUS]] skip");
        process.exit(0);
      }
      console.log(`dream --auto: ${scopes.length} 个达标 scope → ${scopes.join(", ")}`);

      // Wall-clock 预算(2026-07-29 补)：防单轮跑成跨天。07-24 那轮跑了 4 天 15 小时，
      // 把 07-25~27 三天的调度全堵死（上一次没结束，launchd 起不了新的）。
      // 天花板见 DreamConfig.autoRunBudgetMs 的注释——截断会让靠后 scope 系统性饿死，
      // 真解是 session scope TTL，不是把预算调大。
      const budgetMs = dreamBudgetMs(DEFAULT_DREAM_CONFIG.autoRunBudgetMs);
      const deadline = Date.now() + budgetMs;

      let fatalFailures = 0;
      let transientFailures = 0;
      let processed = 0;
      // 2026-08-12 产出计量：`[[DREAM_STATUS]] ok` 只证明「没崩」，不证明「产出了东西」。
      // 2026-07-23 查出的语义阈值卡在真实 p99 之上，就是这样静默跑了 2716 次零 insight
      // 而无人察觉 —— 当时日志里每一轮都是 ok。
      const tally = { produced: 0, noop: 0, partial: 0, skipped: 0 };
      let effectsTotal = 0;
      const degradedScopes: string[] = [];
      for (const scope of scopes) {
        if (Date.now() > deadline) {
          console.warn(
            `[dream] wall-clock 预算 ${Math.round(budgetMs / 60_000)} 分钟耗尽：已处理 ` +
              `${processed}/${scopes.length}，剩余 ${scopes.length - processed} 个 scope 本轮跳过`,
          );
          break;
        }
        processed++;
        try {
          // scopeMatch: "exact" —— 这些 scope 名直接来自 activity-stats 的键，是具体
          // scope 不是 family selector。无冒号的键（实测 11 个，含 `cc` / `global` /
          // `memory`）走前缀会把整个家族卷进来：`cc` 一旦达标就以 `LIKE 'cc%'` 把 08-14
          // 刚出队的 transcript 原文层整批捞回（2026-08-16 互审 K4）。
          const result = await runDream({ store, llm, embedder, scope, force: Boolean(options.force), activityStatsPath, kgStore, scopeMatch: "exact" });
          tally[result.output.kind]++;
          effectsTotal += result.output.effectsWritten;
          if (result.output.degraded) degradedScopes.push(`${scope}=${result.output.degraded}`);
          console.log(`[scope=${scope}] ${formatDreamResult(result)}`);
        } catch (err) {
          // 单 scope 失败不阻断其他 scope。
          // 打完整 stack 而不只是 message：像「Array.from requires an array-like object」
          // 这种原生错误，只有 message 时根本定位不到是哪一行抛的——2026-07-18/19 连着两天
          // 因此 blocked，回头查日志除了这一句什么线索都没有，只能靠猜。
          // 分类基于 message（不是 stack）：stack 里的文件路径不该参与判定。
          const message = err instanceof Error ? err.message : String(err);
          if (classifyDreamFailure(message) === "transient") transientFailures++;
          else fatalFailures++;
          console.error(`[scope=${scope}] dream failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
        }
      }

      // 全库 GC 兜底：循环内的 per-scope GC 若已触发过，这里 too_soon 幂等跳过；
      // 若全部 scope 都 skip/失败没走到 prune 阶段，这里补上当天唯一一次 GC 检查。
      await runGcBackstop();

      // 旧语义是「任一 scope 抛异常即 blocked」，在 475 个 scope 的规模下等于「有一个撞上
      // store-write 锁就整轮红」，而整轮红会让 shell 脚本重试 → 重跑全量。改为：代码/数据
      // 缺陷一票否决，环境性失败要成规模才算整轮失败。比例按已处理数算，不按总数。
      // 结构性降级一票否决：它不是「今天数据不成簇」（那是合法的 noop），而是某条路径
      // 整段断了 —— 向量管线空、或压根没配 LLM。判据只认确定性零值，不含任何阈值，
      // 所以不会因为数据分布变化而误伤（详见 assertDreamSweepHealth 的注释）。
      const structurallyBroken = degradedScopes.length > 0;
      if (structurallyBroken) {
        console.error(`[dream] ⚠ 结构性降级 ${degradedScopes.length} 个 scope：${degradedScopes.join(", ")}`);
      }
      const blocked = shouldBlockDreamRun({ totalScopes: processed, fatalFailures, transientFailures })
        || structurallyBroken;
      if (fatalFailures > 0 || transientFailures > 0) {
        console.log(`[dream] 失败统计：fatal=${fatalFailures} transient=${transientFailures}（已处理 ${processed}）`);
      }
      // 这一行是 dream-consolidation.sh 存在性闸的锚点：STATUS=ok 却没有它 = 判失败。
      // 它防的是「断言本身被某次重构悄悄删掉」—— 一个不需要调参的自检。
      console.log(formatDreamMetrics({
        tally,
        degraded: degradedScopes.length,
        effects: effectsTotal,
        processed,
        total: scopes.length,
      }));
      console.log(blocked ? "[[DREAM_STATUS]] blocked" : "[[DREAM_STATUS]] ok");
      process.exit(blocked ? 1 : 0);
    }

    try {
      const result = await runDream({
        store,
        llm,
        embedder,
        scope: options.scope,
        force: Boolean(options.force),
        activityStatsPath,
        kgStore,
        // 手动调用默认保留 family（`--scope cc` 扫 `cc:*` 是既有用法）；
        // 调度入口（weekly job）必须显式带 --exact-scope。
        scopeMatch: options.exactScope ? "exact" : "family",
      });

      console.log(formatDreamResult(result));
      // 单 scope 也必须打产出计量：dream-consolidation.sh 的存在性闸对 STATUS=ok
      // 一视同仁地要求这行，而本分支此前从不打 —— 08-12 那道闸上线后，周日的
      // memory 轮次即使跑成功也会被判"产出断言缺失"。tally 在这里只有一格是 1。
      const tally = { produced: 0, noop: 0, partial: 0, skipped: 0 };
      tally[result.output.kind] = 1;
      console.log(formatDreamMetrics({
        tally,
        degraded: result.output.degraded ? 1 : 0,
        effects: result.output.effectsWritten,
        processed: 1,
        total: 1,
      }));
      console.log(result.ran ? "[[DREAM_STATUS]] ok" : "[[DREAM_STATUS]] skip");
      process.exit(0);
    } catch (err) {
      // 同 --auto 分支：带 stack，否则原生错误无从定位。
      console.error(`dream failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
      console.log("[[DREAM_STATUS]] blocked");
      process.exit(1);
    }
  });

// ─── stats ───────────────────────────────────────────────────────────────────

program
  .command("stats")
  .description("显示索引统计")
  .action(async () => {
    const config = loadConfig();
    const { store } = createComponents(config);

    const stats = await store.stats();

    console.log("\n📊 记忆索引统计:\n");
    console.log(`  总条目: ${stats.totalCount}`);
    console.log();

    console.log("  按来源:");
    for (const [scope, count] of Object.entries(stats.scopeCounts).sort(
      (a, b) => b[1] - a[1],
    )) {
      console.log(`    ${scope}: ${count}`);
    }
    console.log();

    console.log("  按类别:");
    for (const [cat, count] of Object.entries(stats.categoryCounts)) {
      console.log(`    ${cat}: ${count}`);
    }
    console.log();
  });

program
  .command("scope-audit")
  .description("扫描 legacy scope 异常行（missing / empty / global）")
  .option("-n, --limit <n>", "最多显示多少条示例", "20")
  .option("--json", "JSON 格式输出")
  .action(async (options) => {
    const config = loadConfig();
    const store = createStoreOnly(config);
    const limit = parseLimitOption(options.limit, 20, 1, 200);
    const audit = await store.auditLegacyScopes(limit);

    if (options.json) {
      console.log(JSON.stringify(audit, null, 2));
      return;
    }

    if (audit.totalCount === 0) {
      console.log("No legacy scope anomalies found.");
      return;
    }

    console.log("Legacy scope audit\n");
    console.log(`  Total anomalies: ${audit.totalCount}`);
    console.log(`  Missing scope : ${audit.counts.missing}`);
    console.log(`  Empty scope   : ${audit.counts.empty}`);
    console.log(`  Global scope  : ${audit.counts.global}`);

    if (audit.samples.length === 0) {
      return;
    }

    console.log("\n  Sample rows:");
    console.log("    ID        Kind     Scope        Category      Date        Text");
    console.log("    --------  -------  -----------  ------------  ----------  ----");
    for (const sample of audit.samples) {
      const date = new Date(sample.timestamp).toISOString().slice(0, 10);
      console.log(
        `    ${sample.id.slice(0, 8)}  ${sample.kind.padEnd(7)}  ${formatLegacyScope(sample.scope).padEnd(11)}  ${sample.category.padEnd(12)}  ${date}  ${seedTextPreview(sample.text, 56)}`
      );
    }

    console.log("\n  Use this report to migrate or delete historical unscoped rows before removing compatibility shims.");
  });

program
  .command("scope-inventory")
  .description("跨 memories / pins / checkpoints / workflow observations 统一盘点 legacy scope 异常")
  .option("-n, --limit <n>", "每层最多显示多少条示例", "20")
  .option("--json", "JSON 格式输出")
  .action(async (options) => {
    const config = loadConfig();
    const store = createStoreOnly(config);
    const limit = parseLimitOption(options.limit, 20, 1, 200);
    const report = await collectScopeInventory({
      store,
      sampleLimit: limit,
    });

    if (options.json) {
      console.log(JSON.stringify(report, null, 2));
      return;
    }

    console.log(formatScopeInventoryReport(report));
  });

// ─── reset ───────────────────────────────────────────────────────────────────

program
  .command("reset")
  .description("清空索引（危险！）")
  .option("--yes", "跳过确认")
  .action(async (options) => {
    if (!options.yes) {
      console.log("⚠️  这会清空所有已索引的记忆。确认请加 --yes");
      return;
    }

    const config = loadConfig();
    const dbPath = resolveDbPath(config);

    if (existsSync(dbPath)) {
      const { rmSync } = await import("node:fs");
      rmSync(dbPath, { recursive: true });
      console.log("✅ 索引已清空。");
    } else {
      console.log("索引目录不存在，无需清空。");
    }
  });

// ─── export ──────────────────────────────────────────────────────────────────

program
  .command("export-memories")
  .description("导出最近记忆为 markdown（供 digital-clone 等下游消费）")
  .option("-d, --days <n>", "导出最近 N 天的记忆", "7")
  .option("-n, --limit <n>", "最多导出条数", "200")
  .option("-o, --output <path>", "输出文件路径（默认 stdout）")
  .option("-s, --scope <scope>", "限定来源")
  .option("--json", "输出 JSONL 格式")
  .action(async (options) => {
    const config = loadConfig();
    const { store } = createComponents(config);
    const scopeFilter = toScopeFilter(options.scope);
    const limit = parseLimitOption(options.limit, 200, 1, 1000);
    const days = parseLimitOption(options.days, 7, 1, 365);
    const cutoff = Date.now() - days * 86_400_000;

    // List all entries, filter by time
    const entries = await store.list(scopeFilter, undefined, limit * 2, 0);
    const recent = entries
      .filter(e => e.timestamp >= cutoff)
      .slice(0, limit);

    if (recent.length === 0) {
      console.log(`最近 ${days} 天没有新记忆。`);
      return;
    }

    let output: string;

    if (options.json) {
      output = recent.map(e => JSON.stringify({
        id: e.id,
        text: e.text,
        category: e.category,
        scope: e.scope,
        importance: e.importance,
        timestamp: e.timestamp,
      })).join("\n") + "\n";
    } else {
      // Markdown format: grouped by scope, sorted by time
      const grouped: Record<string, typeof recent> = {};
      for (const e of recent) {
        const key = e.scope || "<missing>";
        if (!grouped[key]) grouped[key] = [];
        grouped[key].push(e);
      }

      const lines: string[] = [
        `# RecallNest 记忆导出`,
        ``,
        `> 导出时间: ${new Date().toISOString().slice(0, 10)}`,
        `> 范围: 最近 ${days} 天, ${recent.length} 条`,
        ``,
      ];

      for (const [scope, entries] of Object.entries(grouped)) {
        lines.push(`## ${scope}`);
        lines.push(``);
        for (const e of entries) {
          const date = new Date(e.timestamp).toISOString().slice(0, 10);
          const cat = e.category || "other";
          lines.push(`### [${cat}] ${date}`);
          lines.push(``);
          lines.push(e.text);
          lines.push(``);
          lines.push(`---`);
          lines.push(``);
        }
      }

      output = lines.join("\n");
    }

    if (options.output) {
      const { writeFileSync } = require("node:fs");
      const { mkdirSync } = require("node:fs");
      const { dirname } = require("node:path");
      mkdirSync(dirname(options.output), { recursive: true });
      writeFileSync(options.output, output, "utf-8");
      console.log(`✅ 导出 ${recent.length} 条记忆 → ${options.output}`);
    } else {
      console.log(output);
    }
  });

// ─── doctor ──────────────────────────────────────────────────────────────────

program
  .command("triggers-backfill")
  .description("T-Mem triggers 回填：从正文抠「她以后会怎么问」句写入 memory_triggers 侧表（默认 dry-run，零 LLM）")
  .option("-s, --scope <scope>", "限定 scope", "memory:pivot")
  .option("-n, --limit <n>", "最多扫描条数", "5000")
  .option("--apply", "真写入（默认只预览）")
  .option("--include-batch", "连 tags 含 pivot-apply 的批量提炼条目一起回填（默认跳过：09-21 校准其走样率约七成，先别给它们加联想入口）")
  .option("--rebuild", "不看正文，只按 metadata.triggers 重建侧表（迁移 / 回滚后恢复用）")
  .option("--samples <n>", "预览时打印几条样例", "12")
  .action(async (options) => {
    const config = loadConfig();
    const { store, embedder, triggerStore } = createComponents(config);
    const scopeFilter = toScopeFilter(options.scope);
    const limit = parseLimitOption(options.limit, 5000, 1, 100000);
    const samples = parseLimitOption(options.samples, 12, 0, 200);
    const entries = await store.list(scopeFilter, undefined, limit, 0);
    const already = options.rebuild ? new Set<string>() : await triggerStore.listMemoryIds(scopeFilter);
    const counts = { scanned: 0, skippedBatch: 0, skippedInactive: 0, skippedHas: 0, noLine: 0, planned: 0, written: 0, rows: 0 };
    const preview: Array<{ id: string; triggers: string[] }> = [];
    for (const entry of entries) {
      counts.scanned += 1;
      if (!isActiveMemory(entry.metadata)) { counts.skippedInactive += 1; continue; }
      let meta: Record<string, unknown> = {};
      try { meta = JSON.parse(entry.metadata || "{}"); } catch { meta = {}; }
      const tags = Array.isArray(meta.tags) ? (meta.tags as unknown[]).map(String) : [];
      let texts: string[];
      if (options.rebuild) {
        texts = normalizeTriggerTexts(Array.isArray(meta.triggers) ? (meta.triggers as unknown[]).map(String) : []);
        if (texts.length === 0) { counts.noLine += 1; continue; }
      } else {
        if (!options.includeBatch && tags.includes("pivot-apply")) { counts.skippedBatch += 1; continue; }
        const hasMeta = Array.isArray(meta.triggers) && (meta.triggers as unknown[]).length > 0;
        if (already.has(entry.id) || hasMeta) { counts.skippedHas += 1; continue; }
        texts = extractTriggerCandidates(entry.text);
        if (texts.length === 0) { counts.noLine += 1; continue; }
      }
      counts.planned += 1;
      if (preview.length < samples) preview.push({ id: entry.id.slice(0, 8), triggers: texts });
      if (!options.apply) continue;
      const n = await triggerStore.upsertForMemory(entry.id, entry.scope, texts, (t) => embedder.embedBatchQuery(t));
      counts.rows += n;
      counts.written += 1;
      if (!options.rebuild) {
        meta.triggers = texts;
        await store.update(entry.id, { metadata: JSON.stringify(meta) });
      }
    }
    const mode = options.apply ? "APPLY" : "DRY-RUN";
    console.log(`[triggers-backfill ${mode}] scope=${options.scope} scanned=${counts.scanned} planned=${counts.planned}` +
      ` skipped(batch=${counts.skippedBatch} inactive=${counts.skippedInactive} already=${counts.skippedHas}) noLine=${counts.noLine}` +
      (options.apply ? ` written=${counts.written} rows=${counts.rows}` : ""));
    for (const p of preview) console.log(`  ${p.id}  ${p.triggers.map((t) => `「${t}」`).join(" ")}`);
    if (options.apply) {
      const stat = await triggerStore.stats(scopeFilter);
      console.log(`侧表现状：${stat.rows} 条 trigger / ${stat.memories} 个宿主（scope=${options.scope}）`);
    } else {
      console.log("（预览。加 --apply 真写入）");
    }
  });

program
  .command("triggers-calibrate")
  .description("T-Mem trigger 硬闸校准：对 canary 用例逐条打印 query 对侧表 trigger 的最高余弦（不看 gate），用来定 RECALLNEST_TRIGGER_GATE")
  .option("--cases <path>", "canary 文件", "eval/cases-canary.json")
  .option("-s, --scope <scope>", "限定 scope（缺省用各 case 自己的 scope）")
  .option("-k, --top <n>", "每条打印几个命中", "4")
  .action(async (options) => {
    const config = loadConfig();
    const { embedder, triggerStore } = createComponents(config);
    const { readFileSync } = require("node:fs");
    const { resolve: resolvePath } = require("node:path");
    const raw = JSON.parse(readFileSync(resolvePath(options.cases), "utf8"));
    const cases: Array<{ name: string; query: string; scope?: string; targets?: string[] }> = Array.isArray(raw) ? raw : raw.cases;
    const top = parseLimitOption(options.top, 4, 1, 20);
    const stat = await triggerStore.stats();
    console.log(`侧表：${stat.rows} 条 trigger / ${stat.memories} 个宿主`);
    for (const c of cases) {
      const scope = options.scope || c.scope;
      const qv = await embedder.embedQuery(c.query);
      const hits = await triggerStore.search(qv, top, scope ? [scope] : undefined, { minCosine: 0, softCosine: 0, minOverlap: 0, minQueryTokens: 0, queryText: c.query });
      const targets = c.targets || [];
      const line = hits
        .map((h) => `${h.memoryId.slice(0, 8)}${targets.some((t) => h.memoryId.startsWith(t)) ? "✓" : " "} cos=${h.cosine.toFixed(3)} ov=${(h.overlap ?? 0).toFixed(2)}「${h.text.slice(0, 28)}」`)
        .join(" | ");
      console.log(`${c.name}\n  ${line || "(no trigger rows in scope)"}`);
    }
  });

program
  .command("memory-utility")
  .description("价值回溯：查一条 memory 参与过的任务成功率与 utility（不传 id 时按 scope 批量）")
  .argument("[memoryId]", "memory id（完整 UUID 或前缀）")
  .option("--scope <scope>", "批量模式：扫这个 scope 下的条目")
  .option("--category <category>", "批量模式：只看这个 category")
  .option("--limit <n>", "批量模式扫描上限", "500")
  .option("--min-samples <n>", "批量模式只列出有效样本量 ≥ 此值的条目", "0")
  .option("--links <n>", "展示最近 N 条参与记录", "5")
  .option("--apply", "把算出的 utility 写回 metadata（默认只读，不写）")
  .option("--observations-dir <dir>", "从指定目录读 workflow observations（默认生产目录）")
  .option("--json", "输出 JSON")
  .action(async (memoryId, options) => {
    const { store } = createComponents(loadConfig());
    const observationStore = options.observationsDir
      ? new WorkflowObservationStore(expandHome(options.observationsDir))
      : new WorkflowObservationStore();
    // 全量拉 observation：join 要看的是历史全集，不是最近 200 条。
    const observations = await observationStore.listRecent({ limit: 100_000 });
    const showLinks = Number(options.links) || 0;

    if (memoryId) {
      const entry = await store.getById(memoryId);
      if (!entry) {
        console.error(`未找到 memory: ${memoryId}`);
        process.exitCode = 1;
        return;
      }
      const summary = computeMemoryUtility(entry, observations);
      if (options.apply) {
        await store.patchMetadata(entry.id, (meta) => applyUtilityToMeta(meta, summary));
      }
      if (options.json) {
        console.log(JSON.stringify({ ...summary, applied: Boolean(options.apply) }, null, 2));
        return;
      }
      console.log(formatMemoryUtility(summary, { showLinks }));
      console.log(`  observations 池: ${observations.length} 条`);
      if (options.apply) console.log("  已写回 metadata.utility");
      return;
    }

    if (!options.scope) {
      console.error("需要 <memoryId> 或 --scope");
      process.exitCode = 1;
      return;
    }

    const limit = Number(options.limit) || 500;
    const minSamples = Number(options.minSamples) || 0;
    const entries = await store.listPage({
      scopeFilter: [options.scope],
      category: options.category,
      limit,
      offset: 0,
    });

    const summaries = entries
      .map((entry) => computeMemoryUtility(entry, observations))
      .filter((s) => s.effectiveSamples >= minSamples && s.total > 0)
      .sort((a, b) => (b.utility ?? 0) - (a.utility ?? 0));

    if (options.apply) {
      for (const summary of summaries) {
        await store.patchMetadata(summary.memoryId, (meta) => applyUtilityToMeta(meta, summary));
      }
    }

    if (options.json) {
      console.log(JSON.stringify({ scanned: entries.length, matched: summaries.length, summaries }, null, 2));
      return;
    }

    console.log(`scope=${options.scope} 扫描 ${entries.length} 条，其中 ${summaries.length} 条有参与记录`);
    console.log(`observations 池: ${observations.length} 条`);
    for (const summary of summaries.slice(0, 20)) {
      const utility = summary.utility === null ? "  null" : summary.utility.toFixed(4).padStart(7);
      console.log(
        `${utility}  samples=${summary.effectiveSamples.toFixed(2).padStart(6)}`
        + `  exact=${String(summary.exactCount).padStart(3)} session=${String(summary.sessionCount).padStart(3)}`
        + `  ${summary.memoryId.slice(0, 8)}`,
      );
    }
    if (options.apply) console.log(`已写回 ${summaries.length} 条的 metadata.utility`);
  });

program
  .command("workflow-observe")
  .description("记录一条 workflow primitive observation，作为自进化观测层的 append-only 输入")
  .argument("<workflowId>", "workflow primitive id，如 resume_context / checkpoint_session")
  .argument("<summary>", "本次 observation 的简短说明")
  .option("--outcome <outcome>", "success | failure | corrected | missed", "success")
  .option("--scope <scope>", "可选 scope，如 project:recallnest")
  .option("--source <source>", "来源标签", "manual")
  .option("--signal <signal>", "失败/纠正信号标签")
  .option("--task <task>", "相关任务")
  .option("--tags <tags>", "逗号分隔 tags")
  .option("--tools <tools>", "逗号分隔 tools")
  .option("--idempotency-key <key>", "同一请求重试时用于替换旧 observation 的稳定键")
  .option("--reader-id <id>", "P0 join key：读者身份（默认本进程）。CLI 每次是新进程，跨会话关联要显式传")
  .option("--recalled-ids <ids>", "P0 join key：逗号分隔的 memory id，本次任务实际用到的记忆")
  .option("--json", "输出 JSON")
  .action(async (workflowId, summary, options) => {
    const store = new WorkflowObservationStore();
    // CLI 是一次性进程，检索账本必然是空的（这次进程没检索过），所以不做自动补，
    // 只认显式传入——自动补在这里只会写出一个恒空的字段，看着像记了其实没记。
    const recalledIds = splitCsvOption(options.recalledIds);
    const record = buildWorkflowObservationRecord({
      workflowId,
      summary,
      outcome: WorkflowObservationOutcomeSchema.parse(options.outcome),
      scope: options.scope,
      source: options.source,
      signal: options.signal,
      task: options.task,
      tags: splitCsvOption(options.tags),
      tools: splitCsvOption(options.tools),
      idempotencyKey: options.idempotencyKey,
      readerId: options.readerId,
      ...(recalledIds.length > 0 ? { recalledIds } : {}),
    });
    const stored = await store.save(record);
    if (options.json) {
      console.log(JSON.stringify(stored, null, 2));
      return;
    }
    console.log(formatWorkflowObservationSaved(stored));
  });

program
  .command("workflow-health")
  .description("查看 workflow primitive 的健康度；不带 workflowId 时输出全局 dashboard")
  .argument("[workflowId]", "可选 workflow primitive id")
  .option("--scope <scope>", "可选 scope")
  .option("--limit <n>", "dashboard 返回数量上限")
  .option("--json", "输出 JSON")
  .action(async (workflowId, options) => {
    const store = new WorkflowObservationStore();
    if (workflowId) {
      const report = await inspectWorkflowHealth(store, {
        workflowId,
        scope: options.scope,
      });
      if (options.json) {
        console.log(JSON.stringify(report, null, 2));
        return;
      }
      console.log(formatWorkflowHealthReport(report));
      return;
    }

    const dashboard = await inspectWorkflowDashboard(store, {
      scope: options.scope,
      limit: parseLimitOption(options.limit, 10, 1, 30),
    });
    if (options.json) {
      console.log(JSON.stringify(dashboard, null, 2));
      return;
    }
    console.log(formatWorkflowHealthDashboard(dashboard, options.scope));
  });

program
  .command("workflow-evidence")
  .description("为某个 workflow primitive 生成 evidence pack，方便后续做规则/测试收口")
  .argument("<workflowId>", "workflow primitive id")
  .option("--scope <scope>", "可选 scope")
  .option("--limit <n>", "最近 issue observation 数量上限")
  .option("--json", "输出 JSON")
  .action(async (workflowId, options) => {
    const store = new WorkflowObservationStore();
    const pack = await buildWorkflowEvidence(store, {
      workflowId,
      scope: options.scope,
      limit: parseLimitOption(options.limit, 5, 1, 20),
    });
    if (options.json) {
      console.log(JSON.stringify(pack, null, 2));
      return;
    }
    console.log(formatWorkflowEvidencePack(pack));
  });

program
  .command("workflow-scope-review")
  .description("审查指定 scope（默认 global）的 workflow observations，并按 cue 预览/回填目标 scope")
  .option("--current-scope <scope>", "要审查的当前 scope", "global")
  .option("--source <source>", "可选 source 过滤，如 managed")
  .option("--workflow-id <workflowId>", "可选 workflowId 过滤，如 resume_context")
  .option("--cue <needle=scope>", "可重复；把命中的 task/summary cue 映射到目标 scope", collectRepeatedOption, [])
  .option("--neighbor-window-seconds <n>", "允许从邻近 observation 继承唯一 scope 的时间窗（秒）", "90")
  .option("--apply", "把有唯一建议 scope 的记录直接回填到文件")
  .option("--keep-global-id <id>", "可重复；把指定 manual-review 记录标记为已审阅且允许保留当前 global", collectRepeatedOption, [])
  .option("--keep-global-reason <reason>", "给 --keep-global-id 使用的审阅原因")
  .option("--json", "输出 JSON")
  .action(async (options) => {
    const cues = (options.cue as string[]).map(parseWorkflowObservationScopeCue);
    const keepGlobalIds = (options.keepGlobalId as string[]) || [];
    if (keepGlobalIds.length > 0 && typeof options.keepGlobalReason !== "string") {
      throw new Error("workflow-scope-review --keep-global-id requires --keep-global-reason.");
    }

    const review = reviewWorkflowObservationScopes({
      currentScope: options.currentScope,
      source: options.source,
      workflowId: options.workflowId,
      cues,
      neighborWindowSeconds: parseLimitOption(options.neighborWindowSeconds, 90, 0, 3600),
    });

    const keepGlobalResult = keepGlobalIds.length > 0
      ? keepWorkflowObservationScopesGlobal(review, {
        ids: keepGlobalIds,
        reason: options.keepGlobalReason,
      })
      : undefined;

    if (options.apply || keepGlobalResult) {
      const result = options.apply
        ? applyWorkflowObservationScopeSuggestions(review)
        : undefined;
      const latestReview = reviewWorkflowObservationScopes({
        currentScope: options.currentScope,
        source: options.source,
        workflowId: options.workflowId,
        cues,
        neighborWindowSeconds: parseLimitOption(options.neighborWindowSeconds, 90, 0, 3600),
      });
      if (options.json) {
        console.log(JSON.stringify({ review: latestReview, result, keepGlobalResult }, null, 2));
        return;
      }

      console.log(formatWorkflowObservationScopeReview(latestReview));
      if (keepGlobalResult) {
        console.log();
        console.log(`Reviewed keep-global : ${keepGlobalResult.reviewedCount}`);
        console.log(`Skipped keep-global  : ${keepGlobalResult.skippedCount}`);
        if (keepGlobalResult.unmatchedIds.length > 0) {
          console.log(`Unmatched ids        : ${keepGlobalResult.unmatchedIds.join(", ")}`);
        }
        if (keepGlobalResult.ambiguousIds.length > 0) {
          console.log(`Ambiguous ids        : ${keepGlobalResult.ambiguousIds.join(", ")}`);
        }
      }
      if (options.apply) {
        console.log();
        console.log(`Applied : ${result?.updatedCount || 0}`);
        console.log(`Skipped : ${result?.skippedCount || 0}`);
      }
      return;
    }

    if (options.json) {
      console.log(JSON.stringify(review, null, 2));
      return;
    }
    console.log(formatWorkflowObservationScopeReview(review));
  });

program
  .command("checkpoint-gc")
  .description("Clean up old session checkpoints: archive stale rich ones, delete expired minimal ones")
  .option("--dry-run", "Preview actions without modifying files")
  .option("--keep-per-scope <n>", "Rich checkpoints to keep per scope (default: 5)")
  .option("--archive-after-days <n>", "Archive rich checkpoints older than N days (default: 30)")
  .option("--minimal-ttl-days <n>", "Delete minimal checkpoints older than N days (default: 7)")
  .option("--archive-ttl-days <n>", "Hard-delete archived files older than N days (default: 90)")
  .action(async (options) => {
    const { SessionCheckpointStore } = await import("./session-store.js");
    const store = new SessionCheckpointStore();
    const result = store.gc({
      dryRun: Boolean(options.dryRun),
      keepPerScope: options.keepPerScope ? parseLimitOption(options.keepPerScope, 5, 1, 50) : undefined,
      archiveAfterDays: options.archiveAfterDays ? parseLimitOption(options.archiveAfterDays, 30, 1, 365) : undefined,
      minimalTtlDays: options.minimalTtlDays ? parseLimitOption(options.minimalTtlDays, 7, 1, 365) : undefined,
      archiveTtlDays: options.archiveTtlDays ? parseLimitOption(options.archiveTtlDays, 90, 1, 730) : undefined,
    });

    console.log(options.dryRun ? "=== Checkpoint GC (dry run) ===\n" : "=== Checkpoint GC ===\n");

    const archives = result.actions.filter((a) => a.action === "archive");
    const deletes = result.actions.filter((a) => a.action === "delete");

    if (archives.length > 0) {
      console.log(`Archive (${archives.length}):`);
      for (const a of archives) {
        console.log(`  ${a.checkpointId.slice(0, 8)}  ${a.resolvedScope}  ${a.updatedAt.slice(0, 10)}  ${a.reason}`);
      }
      console.log();
    }

    if (deletes.length > 0) {
      console.log(`Delete (${deletes.length}):`);
      for (const a of deletes) {
        console.log(`  ${a.checkpointId.slice(0, 8)}  ${a.resolvedScope}  ${a.updatedAt.slice(0, 10)}  ${a.reason}`);
      }
      console.log();
    }

    console.log([
      `Kept     : ${result.kept}`,
      `Archived : ${result.archived}`,
      `Deleted  : ${result.deleted}`,
      `Errors   : ${result.errors.length}`,
    ].join("\n"));

    if (result.errors.length > 0) {
      console.log("\nErrors:");
      for (const e of result.errors) console.log(`  ${e}`);
    }
  });

program
  .command("import <path>")
  .description("导入多格式对话文件到记忆索引")
  .option("-f, --format <format>", "格式: auto|claude-code|chatgpt|slack|claude-ai|plaintext", "auto")
  .option("-s, --scope <scope>", "目标 scope（必须）")
  .action(async (filePath: string, options) => {
    if (!options.scope) {
      console.error("❌ --scope is required");
      process.exitCode = 1;
      return;
    }
    const resolvedPath = resolve(filePath);
    if (!existsSync(resolvedPath)) {
      console.error(`❌ File not found: ${resolvedPath}`);
      process.exitCode = 1;
      return;
    }
    const validFormats = ["auto", "claude-code", "chatgpt", "slack", "claude-ai", "plaintext"] as const;
    if (!validFormats.includes(options.format)) {
      console.error(`❌ Invalid format: ${options.format}. Must be one of: ${validFormats.join(", ")}`);
      process.exitCode = 1;
      return;
    }

    const config = loadConfig();
    const { store, embedder, llm } = createComponents(config);

    const { importConversation } = await import("./conversation-importer.js");
    const result = await importConversation(
      { store, embedder, llm },
      resolvedPath,
      options.scope,
      options.format as "auto" | "claude-code" | "chatgpt" | "slack" | "claude-ai" | "plaintext",
    );

    console.log(`\n📥 Import complete`);
    console.log(`  Total messages: ${result.total}`);
    console.log(`  Stored: ${result.stored}`);
    console.log(`  Rejected: ${result.rejected}`);
    if (result.errors.length > 0) {
      console.log(`  Errors: ${result.errors.length}`);
      for (const e of result.errors) console.log(`    ${e}`);
    }
  });

program
  .command("doctor")
  .description("检查安装状态和配置")
  .option("--ci", "跳过 API key 在线验证（CI 模式）")
  .action(async (options) => {
    const results = await runDoctor({ ci: options.ci });
    console.log(formatDoctorResults(results));
    const hasFailure = results.some(r => r.status === "fail");
    if (hasFailure) process.exitCode = 1;
  });

// ---------------------------------------------------------------------------
// sessions —— 会话扫描与账本（--shadow 影子模式只写影子目录；正式模式写 sources.ledgers.path，P1 ④）
// 设计：sync-bridge AI产出/2026-10-22-RecallNest自动总结经验/plan.md（v3 节 + v2.1 D2 / D5）
// ---------------------------------------------------------------------------
const sessionsCmd = program
  .command("sessions")
  .description("会话转录扫描与账本（影子模式 / 正式模式）");

function parseRootsOption(value: string | undefined): import("./sessions-sweep.js").RootSpec[] {
  const { defaultLocalRoots, truthRoots } = require("./sessions-sweep.js") as typeof import("./sessions-sweep.js");
  if (!value || value === "local") return defaultLocalRoots();
  if (value === "truth") return truthRoots();
  // source=dir[,source=dir...]
  return value.split(",").map((pair) => {
    const [source, dir] = pair.split("=");
    if (!source || !dir) throw new Error(`--roots 项格式应为 source=dir，收到 ${pair}`);
    return { source: source as import("./session-events.js").SessionSource, dir: dir.replace(/^~\//, `${require("node:os").homedir()}/`) };
  });
}

sessionsCmd
  .command("scan")
  .description("只做文件发现并计时（数⑦：stat 墙钟），不解析不写")
  .option("--roots <spec>", "local（本机四端 + MacBook agy 落点）| truth（conversation-truth）| source=dir,...", "local")
  .option("--since-days <n>", "只数最近 N 天的文件", "30")
  .option("--json", "JSON 输出")
  .action(async (options) => {
    const { discoverTranscripts } = await import("./sessions-sweep.js");
    const roots = parseRootsOption(options.roots);
    const sinceMs = Date.now() - Number(options.sinceDays) * 86_400_000;
    const r = discoverTranscripts(roots, { sinceMs });
    const by: Record<string, number> = {};
    for (const f of r.files) by[f.source] = (by[f.source] ?? 0) + 1;
    const out = { files: r.files.length, bySource: by, statCalls: r.statCalls, wallMs: r.wallMs, missingRoots: r.missingRoots };
    if (options.json) console.log(JSON.stringify(out, null, 2));
    else console.log(`发现 ${out.files} 个转录（${Object.entries(by).map(([k, v]) => `${k} ${v}`).join("，")}），stat ${out.statCalls} 次，${out.wallMs} ms${r.missingRoots.length ? `；缺目录：${r.missingRoots.join(" ")}` : ""}`);
  });

/** 收工命令 / 正式扫描遇到账本目录不归本机写时的那一行（没有标记 = 还没认领写入端；R5 Codex #2） */
function ledgerWriterRefusal(w: { host: string; owner: string | null; path: string; readError?: string }, where: string): string {
  if (w.owner === null) return `❌ 账本目录还没有写入端（${w.path} 不存在）：在要当写入端的那台机器上、仓库根目录下跑一次 bun run src/cli.ts sessions writer --claim`;
  return `❌ 账本目录只由 ${w.owner || (w.readError ? `（标记文件读不了：${w.readError}）` : "（标记文件是空的）")} 写（${w.path}），本机是 ${w.host}：${where}。确实要换写入端，先停掉旧写入端的扫描，再改那个文件`;
}

sessionsCmd
  .command("writer")
  .description("看账本目录归哪台机器写；--claim 把本机认领成写入端（没有标记时才建；安装脚本 install 时调）")
  .option("--claim", "认领：标记不存在就写本机主机名")
  .action(async (options) => {
    const { checkLedgerWriter, claimLedgerWriter } = await import("./sessions-sweep-run.js");
    const config = loadConfig();
    const ledgerSource = config.sources.ledgers;
    if (!ledgerSource || ledgerSource.path === "auto") {
      console.error("❌ 需要在 config.json 里显式配置 sources.ledgers.path（账本落点）");
      process.exitCode = 2;
      return;
    }
    const dir = resolveSourcePath(ledgerSource.path, "ledgers");
    const r = options.claim ? claimLedgerWriter(dir) : checkLedgerWriter(dir);
    if (r.ok) {
      console.log(`✅ 账本目录 ${dir} 归本机（${r.host}）写${"claimed" in r && r.claimed ? "，刚认领" : ""}`);
      return;
    }
    console.error(ledgerWriterRefusal(r, "本机不是写入端"));
    process.exitCode = 2;
  });

sessionsCmd
  .command("ledger")
  .description("当场为一场会话写账本（收工第五步：和扫描器同一格式、同一落点；正文优先用 --body 给的）")
  .requiredOption("--session <id>", "session id 或它的前 8 位")
  .option("--body <file>", "当场 agent 写好的正文 JSON（- 从 stdin 读）：{oneLine, solved[], decisions[], experience[], unfinished[]}，experience 可以直接是字符串；不给就调 LLM 生成")
  .option("--trigger <name>", "frontmatter 的 trigger：manual-收工 | precompact", "manual-收工")
  .option("--roots <spec>", "到哪找转录：local（默认，找不到再找 truth）| truth | source=dir,...")
  .action(async (options) => {
    if (options.trigger !== "manual-收工" && options.trigger !== "precompact") {
      console.error(`❌ --trigger 只认 manual-收工 或 precompact，收到 ${String(options.trigger)}`);
      process.exitCode = 2;
      return;
    }
    const { writeSessionLedgerNow } = await import("./sessions-sweep-run.js");
    const { discoverTranscripts, truthRoots } = await import("./sessions-sweep.js");
    const config = loadConfig();
    // 账本提交锁与游标都在数据目录下（默认按当前目录解析）：不在仓库根目录跑，拿的就不是扫描器那把锁
    const dirs = checkReconcilePaths(config, { requireTable: false });
    if (!dirs.ok) {
      console.error(`❌ ${dirs.reason}`);
      process.exitCode = 2;
      return;
    }
    const ledgerSource = config.sources.ledgers;
    if (!ledgerSource || ledgerSource.path === "auto") {
      console.error("❌ 需要在 config.json 里显式配置 sources.ledgers.path（账本落点）");
      process.exitCode = 2;
      return;
    }
    const { checkLedgerWriter } = await import("./sessions-sweep-run.js");
    const writer = checkLedgerWriter(resolveSourcePath(ledgerSource.path, "ledgers"));
    if (!writer.ok) {
      console.error(ledgerWriterRefusal(writer, "到那台机器上、仓库根目录下跑这条命令"));
      process.exitCode = 2;
      return;
    }
    const want = String(options.session).trim();
    const sinceMs = Date.now() - 45 * 86_400_000;
    const { narrowToSingleSession } = await import("./sessions-sweep.js");
    const find = (roots: import("./sessions-sweep.js").RootSpec[]) => narrowToSingleSession(discoverTranscripts(roots, { sinceMs }).files.filter((f) => f.sessionId === want || f.sessionId.startsWith(want)));
    let hits = find(parseRootsOption(options.roots ?? "local"));
    if (hits.length === 0 && !options.roots) hits = find(truthRoots());
    if (hits.length !== 1) {
      console.error(hits.length === 0 ? `❌ 近 45 天的转录里找不到 session ${want}` : `❌ session ${want} 对上 ${new Set(hits.map((h) => h.sessionId)).size} 个不同会话，给完整 id：\n${hits.slice(0, 5).map((h) => `  ${h.sessionId}  ${h.path}`).join("\n")}`);
      process.exitCode = 2;
      return;
    }
    let body: import("./session-ledger.js").LedgerBody | null = null;
    if (options.body) {
      const raw = options.body === "-" ? readFileSync(0, "utf-8") : readFileSync(resolve(String(options.body)), "utf-8");
      const j = JSON.parse(raw) as Record<string, unknown>;
      const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => x.trim()) : []);
      const experience = (Array.isArray(j.experience) ? j.experience : []).flatMap((x) => {
        if (typeof x === "string" && x.trim()) return [{ text: x.trim(), anchor: "", anchorSeq: null, anchorVerified: true, kind: "" }];
        if (x && typeof x === "object" && typeof (x as { text?: unknown }).text === "string") {
          const o = x as { text: string; kind?: unknown };
          return [{ text: o.text.trim(), anchor: "", anchorSeq: null, anchorVerified: true, kind: typeof o.kind === "string" ? o.kind : "" }];
        }
        return [];
      });
      body = { oneLine: typeof j.oneLine === "string" ? j.oneLine.trim() : "", solved: strs(j.solved), decisions: strs(j.decisions), experience, unfinished: strs(j.unfinished) };
    }
    let llm: import("./llm-client.js").LLMClient | null = null;
    if (!body) {
      const { createLLMClient } = await import("./llm-client.js");
      const { resolveEnv } = await import("./runtime-config.js");
      const llmCfg = config.sessionsSweep?.llm ?? config.llm;
      llm = llmCfg ? createLLMClient({ ...llmCfg, apiKey: resolveEnv(llmCfg.apiKey), timeoutMs: 90_000 }) : null;
    }
    let r: Awaited<ReturnType<typeof writeSessionLedgerNow>>;
    try {
      r = await writeSessionLedgerNow({
        file: hits[0],
        ledgerDir: resolveSourcePath(ledgerSource.path, "ledgers"),
        stateDir: join(resolve(envDataDir()), "session-state"),
        trigger: options.trigger === "precompact" ? "precompact" : "manual-收工",
        body,
        llm,
      });
    } catch (error) {
      // 提交锁等不到（另一个进程卡在提交里）等：账本与游标都没动，干净地退出 3（P1 互审 R4 Kimi #4）
      console.error(`❌ ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 3;
      return;
    }
    if (r.skipped === "agent-ledger") {
      console.log(`✅ 这场已有当场写的账本、之后没有新的用户发言，没用 LLM 版去盖它：${r.path}`);
      return;
    }
    if (!r.written) {
      console.error(`❌ 没写账本（正文生成失败：${r.failure ?? r.generator}）；已有的账本与游标都没动，扫描器之后会补。要当场写就加 --body 给正文`);
      process.exitCode = 3;
      return;
    }
    console.log(`✅ 账本：${r.path}（正文：${r.generator === "agent" ? "当场 agent 写的" : r.generator}）`);
  });

sessionsCmd
  .command("sweep")
  .description("扫一轮：静默会话 → 账本。给 --shadow 是影子模式；不给是正式模式（写 sources.ledgers.path，游标与心跳在数据目录）")
  .option("--shadow <dir>", "影子输出目录（ledgers/ session-state/ sweep-log.jsonl 都写在这里）")
  .option("--roots <spec>", "同 scan；影子模式默认 local，正式模式默认 truth（conversation-truth，两台机都在）")
  .option("--since-days <n>", "只看最近 N 天的转录", "30")
  .option("--idle-minutes <n>", "静默多少分钟算结束（给了就对所有端生效；不给按端默认：CC 60，其余 30）")
  .option("--candidate-after-minutes <n>", "经验候选在最后一条消息多少分钟后才出（给了对所有端生效；不给按端默认：CC 720，其余 360）")
  .option("--min-user-turns <n>", "少于这么多轮用户发言的会话跳过", String(3))
  .option("--sources <list>", "只扫这些端：cc,codex,kimi,antigravity")
  .option("--limit <n>", "本轮最多生成多少份账本（0 = 不限）", "0")
  .option("--no-llm", "不调 LLM，只出机器抽取版账本（影子期先量覆盖与游标）")
  .option("--candidates", "出经验候选节（默认出；正式模式下 config sessionsSweep.candidates: false 可关）")
  .option("--no-candidates", "不出经验候选节")
  .option("--mask-memory-writes", "回放用：隐藏当场写过的记忆，免得账本召回被灌水")
  .option("--now <iso>", "把「现在」定在某个时刻（回放用）")
  .option("--only <sids>", "只处理这些 session id（逗号分隔，可用前 8 位）")
  .option("--trigger <name>", "frontmatter 的 trigger：auto-sweep | replay", "auto-sweep")
  .option("--llm-delay-ms <n>", "两次 LLM 调用之间至少隔多少毫秒（限速余量）", "0")
  .option("--dry-run", "只决策不写任何文件")
  .option("--json", "结尾输出 JSON 汇总")
  .action(async (options) => {
    const { runSweep, SWEEP_DEFAULT_POLICY_BY_SOURCE, SWEEP_HEARTBEAT_FILE } = await import("./sessions-sweep-run.js");
    const { SIGNATURE_INDEX_FILE } = await import("./ledger-signatures.js");
    const config = loadConfig();
    const sweepCfg = config.sessionsSweep ?? {};
    const formal = !options.shadow;
    let ledgerDir: string | undefined;
    if (formal) {
      // 正式模式的游标、心跳、账本提交锁都在数据目录下：与收工命令必须是同一个（同 sessions ledger 的核对）
      const dirs = checkReconcilePaths(config, { requireTable: false });
      if (!dirs.ok) {
        console.error(`❌ ${dirs.reason}`);
        process.exitCode = 2;
        return;
      }
      const ledgerSource = config.sources.ledgers;
      if (!ledgerSource || ledgerSource.path === "auto") {
        console.error("❌ 正式模式需要在 config.json 里显式配置 sources.ledgers.path（账本落点）；只想试跑就加 --shadow <dir>");
        process.exitCode = 2;
        return;
      }
      ledgerDir = resolveSourcePath(ledgerSource.path, "ledgers");
      // 账本目录只许一台机器写（本机提交锁管不到 Syncthing 同步进来的写入）；dry-run 什么都不写，只在标记是别的机器时拒绝
      const { checkLedgerWriter } = await import("./sessions-sweep-run.js");
      const writer = checkLedgerWriter(ledgerDir);
      if (!writer.ok && !(options.dryRun && writer.owner === null)) {
        console.error(ledgerWriterRefusal(writer, "正式扫描只在那台机器上跑"));
        process.exitCode = 2;
        return;
      }
    }
    let llm: import("./llm-client.js").LLMClient | null = null;
    if (options.llm !== false) {
      const { createLLMClient } = await import("./llm-client.js");
      const { resolveEnv } = await import("./runtime-config.js");
      const llmCfg = sweepCfg.llm ?? config.llm;
      llm = llmCfg ? createLLMClient({ ...llmCfg, apiKey: resolveEnv(llmCfg.apiKey), timeoutMs: 90_000 }) : null;
      if (!llm) console.error("⚠️ config.llm 缺失或无法初始化，退回 --no-llm 行为");
    }
    const policyBySource: Record<string, { idleMinutes?: number; candidateAfterMinutes?: number }> = {};
    for (const [src, p] of Object.entries(SWEEP_DEFAULT_POLICY_BY_SOURCE)) {
      policyBySource[src] = {
        idleMinutes: options.idleMinutes !== undefined ? Number(options.idleMinutes) : (sweepCfg.idleMinutes?.[src] ?? p.idleMinutes),
        candidateAfterMinutes: options.candidateAfterMinutes !== undefined ? Number(options.candidateAfterMinutes) : (sweepCfg.candidateAfterMinutes?.[src] ?? p.candidateAfterMinutes),
      };
    }
    // 经验候选节（D2 第二步）：默认出；config sessionsSweep.candidates: false 可关（P1 ⑥，候选精度复测 30 / 40 过线）
    const candidates = options.candidates !== undefined ? Boolean(options.candidates) : formal ? sweepCfg.candidates !== false : true;
    const dataDir = resolve(envDataDir());
    const runOpts: Parameters<typeof runSweep>[0] = {
      roots: parseRootsOption(options.roots ?? (formal ? "truth" : "local")),
      ...(formal
        ? { ledgerDir, stateDir: join(dataDir, "session-state"), logPath: join(dataDir, "logs", "sessions-sweep.jsonl"), heartbeatPath: join(dataDir, SWEEP_HEARTBEAT_FILE), signatureIndexPath: join(dataDir, SIGNATURE_INDEX_FILE), recallLogRoot: dataDir }
        : { shadowDir: options.shadow.replace(/^~\//, `${require("node:os").homedir()}/`) }),
      policy: { minUserTurns: Number(options.minUserTurns) },
      policyBySource,
      candidates,
      sinceDays: Number(options.sinceDays),
      nowMs: options.now ? Date.parse(options.now) : undefined,
      sources: options.sources ? String(options.sources).split(",") as import("./session-events.js").SessionSource[] : undefined,
      limit: Number(options.limit) || 0,
      llm,
      render: { maskMemoryWrites: !!options.maskMemoryWrites },
      dryRun: !!options.dryRun,
      onlySessionIds: options.only ? new Set(String(options.only).split(",").map((s) => s.trim()).filter(Boolean)) : undefined,
      trigger: options.trigger === "replay" ? "replay" : "auto-sweep",
      llmDelayMs: Number(options.llmDelayMs) || 0,
      log: (line) => console.log(line),
    };
    // 正式模式：launchd 每 10 分钟拉一次，上一轮（LLM 慢）没跑完就跳过本轮，不叠跑
    let result: Awaited<ReturnType<typeof runSweep>>;
    if (formal && !options.dryRun) {
      const { withLock } = await import("./distill-lock.js");
      const outcome = await withLock("sessions-sweep", () => runSweep(runOpts), { onBusy: "skip", expireMs: 2 * 3_600_000 });
      if (!outcome.ran) {
        console.log("上一轮扫描还在跑（锁 sessions-sweep 被占），本轮跳过");
        const { touchHeartbeatBusy } = await import("./sessions-sweep-run.js");
        touchHeartbeatBusy(join(dataDir, SWEEP_HEARTBEAT_FILE)); // 长跑期间 doctor 看 busyAt，不误判扫描死了
        process.exitCode = 5; // 包装脚本：既不算失败、也不清零失败计数
        return;
      }
      result = outcome.result;
    } else {
      result = await runSweep(runOpts);
    }
    // 退出码给包装脚本数连续失败（P1 互审 R1 Codex #7）：4 = 本轮调了 LLM 且全失败；
    // 6 = 本轮没调 LLM、但之前的 LLM 故障还没恢复（不清零）；0 = 正常
    if (result.heartbeat) {
      if (result.llmCalls > 0 && result.llmFailures >= result.llmCalls) process.exitCode = 4;
      else if (result.llmCalls === 0 && result.heartbeat.llmFailStreak > 0) process.exitCode = 6;
    }
    if (options.json) console.log(JSON.stringify(result, null, 2));
    else console.log(`发现 ${result.discovered}（stat ${result.statCalls} 次 / ${result.discoveryWallMs} ms）；决策 ${JSON.stringify(result.actions)}；写账本 ${result.ledgersWritten.length} 份；LLM ${result.llmCalls} 次（${result.llmPromptTokens}+${result.llmCompletionTokens} tokens，失败 ${result.llmFailures}）；${result.wallMs} ms`);
  });

program
  .command("lint")
  .description("Run memory quality lint checks")
  .option("--scope <scope>", "Limit to a specific scope")
  .option("--json", "Output raw JSON instead of formatted report")
  .option("--verbose", "Show all individual findings")
  .action(async (options) => {
    const { runMemoryLint, formatMemoryLintReport } = await import("./memory-lint.js");
    const config = loadConfig();
    const { store } = createComponents(config);

    const report = await runMemoryLint({
      store,
      scope: options.scope,
      verbose: options.verbose,
    });

    if (options.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log();
      console.log(formatMemoryLintReport(report));
    }
  });

program
  .command("graph")
  .description("Export interactive knowledge graph as HTML")
  .option("--scope <scope>", "Limit to a specific scope")
  .option("--max-nodes <n>", "Maximum nodes (default 200)", "200")
  .option("--out <path>", "Output file path")
  .option("--open", "Open in browser after export")
  .action(async (options) => {
    const { exportMemoryGraph, formatGraphExportResult } = await import("./graph-export.js");
    const config = loadConfig();
    const { store } = createComponents(config);

    const maxNodes = parseInt(options.maxNodes, 10) || 200;
    const { path, graph } = await exportMemoryGraph(store, {
      scope: options.scope,
      maxNodes,
      outputPath: options.out,
    });

    console.log();
    console.log(formatGraphExportResult(path, graph));

    if (options.open) {
      const { execFileSync } = await import("node:child_process");
      try {
        const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "start" : "xdg-open";
        execFileSync(cmd, [path], { stdio: "ignore" });
      } catch {}
    }
  });

// Run
loadDotEnv();
program.parseAsync(process.argv).catch((error) => {
  console.error(`RecallNest CLI error: ${errorMessage(error)}`);
  process.exitCode = 1;
});
