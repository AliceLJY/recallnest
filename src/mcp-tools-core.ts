import { z } from "zod";
import { isoDateTimeSchema } from "./schema-utils.js";
import { persistMemory } from "./capture-engine.js";
import { dispositionWroteMemory, existingTriggerCount, formatStoreMemoryReceipt } from "./store-receipts.js";
import { composeLightResumeContext, composeResumeContext } from "./context-composer.js";
import { renderMemories } from "./context-renderer.js";
import { formatSearchResults, formatBriefResults, formatFullResults, formatCollapsedResults } from "./memory-output.js";
import { DurableMemoryCategorySchema, StoreMemorySourceSchema, PrivacyTierSchema, isPredictiveMemoryEnabled, MemoryTriggersSchema } from "./memory-schema.js";
import type { PredictionContext } from "./prediction-engine.js";
import { setReminder, checkTriggers, fireReminder, suggestPredictedReminders, formatSuggestedReminders } from "./prospective-memory.js";
import { resolveRecallMode } from "./runtime-config.js";
import { buildRetrievalContext, resolveScopeSelection } from "./scope-policy.js";
import { createScopeSuggester } from "./scope-suggester.js";
import { buildSessionCheckpointResult } from "./session-engine.js";
import { mirrorCheckpointWithDeadline } from "./checkpoint-mirror.js";
import { formatCheckpointSaved, formatCheckpointSummary, formatResumeContext } from "./session-output.js";
import { matchesTemporalConstraint } from "./temporal-parser.js";
import { explicitTimeRange, unparsedTimeBounds } from "./candidate-filter.js";
import { buildManagedCheckpointObservation, buildManagedResumeObservation } from "./workflow-observation-managed.js";
import { applyPivotWriteGuard } from "./pivot-write-guard.js";
import { citationNotices, listCitableRows } from "./citation-notice.js";
import { findSameKeyInOtherScopes, otherScopeWarning, recordSessionWrite, sessionWrittenIds } from "./revision-guard.js";
import { revisionGuard as revisionGuardEnabled } from "./env-config.js";
import { PROCESS_READER_ID, recentRecallHits } from "./recall-ledger.js";
import { buildWorkflowObservationRecord } from "./workflow-observation-engine.js";
import type { ToolRegistryDeps } from "./mcp-tool-deps.js";
import type { RetrievalResult } from "./retriever.js";
import { DependsOnSchema } from "./freshness.js";

export function registerCoreTools(deps: ToolRegistryDeps): void {
  const { registerTool, getComponents, config, checkpointStore, conflictStore, workflowObservationStore, getKGExtractor, getKGStore, auditLogger } = deps;
  const TOOL_DESCRIPTIONS = deps.toolDescriptions;
  const TOOL_TIERS = deps.toolTiers;
  /** P1-A: 60s 缓存的 scope 建议器,首次 0-hit 搜索时惰性初始化。 */
  let scopeSuggestFn: ((input: string) => Promise<string[]>) | null = null;
  const MAX_RELATED_SCOPE_SIDECARS = 2;

  function relatedScopesFor(scope?: string): string[] {
    if (!scope) return [];
    const configured = config.scopeRelations?.[scope];
    if (!Array.isArray(configured)) return [];

    const seen = new Set([scope]);
    const related: string[] = [];
    for (const candidate of configured) {
      const normalized = typeof candidate === "string" ? candidate.replace(/\s+/g, " ").trim() : "";
      if (!normalized || seen.has(normalized)) continue;
      seen.add(normalized);
      related.push(normalized);
      if (related.length >= MAX_RELATED_SCOPE_SIDECARS) break;
    }
    return related;
  }

  function applyExplicitTemporalFilters(
    results: RetrievalResult[],
    params: { after?: string; before?: string; limit: number },
  ): RetrievalResult[] {
    const { after, before, limit } = params;
    const constraint = explicitTimeRange(after, before);
    if (!constraint) return results;
    // The retriever already applied this window to its candidate pool (RetrievalContext.timeRange);
    // this pass is a guard and keeps the result list at `limit`.
    return results
      .filter(r => matchesTemporalConstraint(r.entry.timestamp, constraint))
      .slice(0, limit);
  }

  async function saveManagedObservation(observation: Parameters<typeof buildWorkflowObservationRecord>[0]): Promise<void> {
    try {
      // P0 join key：managed observation 是最该带它的一类——`resume_context` 本身
      // 就是「读了一批记忆」的动作，它的成败与那批记忆直接相关。
      // （api-server 那份同名函数刻意不加：HTTP server 一个进程服务多个客户端，
      //  「一进程 ≈ 一会话」的前提在那里不成立，加了只会 join 出假配对。）
      const recalledIds = recentRecallHits();
      const record = buildWorkflowObservationRecord({
        readerId: PROCESS_READER_ID,
        ...(recalledIds.length > 0 ? { recalledIds } : {}),
        ...(observation as Record<string, unknown>),
      });
      await workflowObservationStore.save(record);
    } catch (error) {
      console.error("[RecallNest MCP] Failed to persist managed workflow observation:", error);
    }
  }

registerTool(
  "store_memory",
  "Store a durable memory when the user shares a stable preference, identity fact, project entity, reusable pattern, or solved case that should survive future windows. Do not use this for transient task state; use it only for memory worth keeping. Text shorter than 10 units is rejected (each CJK character counts as 2, other characters as 1), so \"我是左撇子\" is accepted but \"hi\" is not.",
  {
    text: z.string().min(1).max(4000).describe("Memory text to store"),
    category: DurableMemoryCategorySchema.default("events").describe("Durable memory category"),
    importance: z.number().min(0).max(1).default(0.7).describe("Importance score from 0 to 1"),
    scope: z.string().min(1).max(160).describe("Required scope such as project:recallnest or session:abc123"),
    source: StoreMemorySourceSchema.default("manual").describe("How this memory was captured"),
    tags: z.array(z.string().min(1).max(40)).max(8).default([]).describe("Optional tags"),
    canonicalKey: z.string().min(1).max(120).optional().describe("Optional stable key for merge/update semantics"),
    topicTag: z.string().min(1).max(60).optional().describe("Optional topic tag for intra-scope partitioning (e.g. 'auth', 'deploy', 'testing'). Auto-detected if omitted."),
    privacyTier: PrivacyTierSchema.default("durable").describe("Privacy tier: ephemeral (auto-expire, no KG), private (persist, no KG), durable (default), shared (cross-scope)"),
    triggers: MemoryTriggersSchema.describe("写入时预演触发器：这条记忆「她以后会怎么问起」的 2–5 句口语问法，各说一个角度、别互为变体、别复述正文。只参与召回、不进正文。scope 为 memory:pivot 时必填（§5.3）。例：[\"那个跑分要不要再跑一次\", \"别人的榜我们要不要也去排个名\"]"),
    validUntil: z.union([z.string(), z.number()]).optional().describe("Optional expiration: ISO date string or ms timestamp. Memory will be deprioritized after this time."),
    eventTime: z.union([z.string(), z.number()]).optional().describe("Optional event time: when the event actually happened (ISO date or ms), distinct from storage time."),
    confidence: z.union([
      z.number().min(0).max(1),
      z.object({
        score: z.number().min(0).max(1),
        reliability: z.enum(["direct", "inferred", "hearsay"]).optional(),
      }),
    ]).optional().describe("Optional confidence override: number (0-1) or {score, reliability}. Auto-assigned from source if omitted."),
    dependsOn: DependsOnSchema.optional().describe("Optional freshness dependencies (borrowed). Declare what this memory depends on so recall shows a cheap validity verdict (exact/compatible/uncertain/invalid). Items: {kind:'file'|'git-rev', ref, expected?}. file → ref=path, expected=mtime-ms string; git-rev → ref=repo path, expected=commit hash (short ok). expected may be an array: first=exact, rest=compatible set. Omit expected for existence-only checks."),
  },
  async ({ text, category, importance, scope, source, tags, canonicalKey, topicTag, privacyTier, triggers, validUntil, eventTime, confidence, dependsOn }) => {
    const pivotGuard = applyPivotWriteGuard({ scope, tags, canonicalKey });
    if (!pivotGuard.ok) {
      return { content: [{ type: "text" as const, text: pivotGuard.error }], isError: true };
    }
    tags = pivotGuard.tags;
    const { store, embedder, triggerStore } = getComponents();
    const kgExtractor = getKGExtractor();
    const stored = await persistMemory({
      onMemoryWritten: recordSessionWrite,
      store,
      embedder,
      conflictStore,
      kgExtractor,
      auditLogger,
      triggerStore,
      embedQueryBatch: (texts: string[]) => embedder.embedBatchQuery(texts),
    }, {
      text,
      category,
      importance,
      scope,
      source,
      tags,
      canonicalKey,
      topicTag,
      privacyTier,
      triggers,
      // F3: Pass temporal validity params (extracted by persistMemory before Zod parse)
      validUntil,
      eventTime,
      // F1: Pass confidence override (extracted by persistMemory before Zod parse)
      confidence,
      // Freshness: pass dependsOn (extracted by persistMemory before Zod parse)
      dependsOn,
    });

    // revision-guard（2026-11-03）：登记本会话写入，供 forget 预演保护；同 key 已在别的 scope 时警告
    const revisionNotes: string[] = [];
    const wrote = dispositionWroteMemory(stored.disposition);
    const pivotNotes = wrote || pivotGuard.notes.length === 0
      ? pivotGuard.notes
      : ["这次没写入，标签没有补上（pivot 守卫的标签调整未保存）。"];
    if (canonicalKey && revisionGuardEnabled()) {
      try {
        const warning = otherScopeWarning(await findSameKeyInOtherScopes(store, canonicalKey, stored.resolvedScope || scope));
        if (warning) revisionNotes.push(warning);
      } catch (err) {
        console.error("[recallnest] same-key scope check failed:", err);
      }
    }
    // citation-notice（2026-12-17）：正文说某条作废而那条仍是现行；或改写了一条别人点名过的旧记忆
    if (wrote && revisionGuardEnabled()) {
      try {
        revisionNotes.push(...citationNotices(stored.id, await listCitableRows(store), sessionWrittenIds()));
      } catch (err) {
        console.error("[recallnest] citation notice failed:", err);
      }
    }

    const receiptOptions = { requestedTriggers: triggers?.length ?? 0, scope };
    const existingTriggers = await existingTriggerCount(triggerStore, stored, receiptOptions);
    return {
      content: [{
        type: "text" as const,
        text: [formatStoreMemoryReceipt(stored, { ...receiptOptions, existingTriggers }), ...pivotNotes, ...revisionNotes].join("\n"),
      }],
    };
  }
);

registerTool(
  "set_reminder",
  "Set a prospective memory reminder that auto-triggers during future search_memory calls when the trigger keywords match. Side effect: stores a reminder entry. Use when you need a future nudge tied to a specific context.",
  {
    trigger: z.string().min(1).max(200).describe("Trigger condition — keywords that should activate this reminder"),
    action: z.string().min(1).max(500).describe("What to remind about when the trigger fires"),
    scope: z.string().min(1).max(160).describe("Required scope"),
    expiresInDays: z.number().min(1).max(365).optional().describe("Optional: auto-expire after N days"),
  },
  async ({ trigger, action, scope, expiresInDays }) => {
    const { store, embedder } = getComponents();
    const entry = await setReminder(store, embedder, { trigger, action, scope, expiresInDays });
    recordSessionWrite(entry.id);

    return {
      content: [{
        type: "text" as const,
        text: [
          `Reminder set: ${entry.id.slice(0, 8)}`,
          `Trigger: "${trigger}"`,
          `Action: ${action}`,
          `Scope: ${scope}`,
          ...(expiresInDays ? [`Expires in: ${expiresInDays} days`] : []),
        ].join("\n"),
      }],
    };
  }
);

registerTool(
  "checkpoint_session",
  "Store a compact checkpoint of the current work state. Use this when a task spans windows or terminals and you need the next session to recover decisions, open loops, and next actions without polluting durable memory.",
  {
    sessionId: z.string().min(1).max(160).describe("Current session identifier"),
    scope: z.string().min(1).max(160).optional().describe("Optional shared scope; defaults to session:<sessionId>"),
    summary: z.string().min(1).max(600).describe("Compact summary of the current work state"),
    task: z.string().min(1).max(240).optional().describe("Optional task label"),
    decisions: z.array(z.string().min(1).max(200)).max(6).default([]).describe("Key decisions already made"),
    openLoops: z.array(z.string().min(1).max(200)).max(6).default([]).describe("Unresolved questions or pending items"),
    nextActions: z.array(z.string().min(1).max(200)).max(6).default([]).describe("Next actions to take"),
    entities: z.array(z.string().min(1).max(120)).max(8).default([]).describe("Relevant projects, tools, or people"),
    files: z.array(z.string().min(1).max(220)).max(12).default([]).describe("Relevant files or paths"),
    idempotencyKey: z.string().min(1).max(160).optional().describe("Optional stable request key; repeated saves with the same key replace the prior checkpoint"),
    updatedAt: isoDateTimeSchema().optional().describe("Optional override; defaults to now"),
  },
  async ({ sessionId, scope, summary, task, decisions, openLoops, nextActions, entities, files, idempotencyKey, updatedAt }) => {
    const result = buildSessionCheckpointResult({
      sessionId,
      scope,
      summary,
      task,
      decisions,
      openLoops,
      nextActions,
      entities,
      files,
      idempotencyKey,
      ...(updatedAt ? { updatedAt } : {}),
    });
    const storedRecord = await checkpointStore.save(result.record);
    await saveManagedObservation(buildManagedCheckpointObservation({
      ...result,
      record: storedRecord,
    }));
    // Mirror into the memory table so search_memory can find it; never throws, capped wait.
    await mirrorCheckpointWithDeadline(() => {
      const { store, embedder } = getComponents();
      return { store, embedder };
    }, storedRecord);
    return {
      content: [{
        type: "text" as const,
        text: formatCheckpointSaved(storedRecord),
      }],
    };
  }
);

registerTool(
  "latest_checkpoint",
  "Fetch the most recent saved checkpoint for a session or shared scope. Read-only. Use when you need to inspect current work state without running a full resume_context.",
  {
    sessionId: z.string().min(1).max(160).optional().describe("Session identifier filter, e.g. 'abc123'"),
    scope: z.string().min(1).max(160).optional().describe("Shared scope filter, e.g. 'project:recallnest'"),
  },
  async ({ sessionId, scope }) => {
    const latest = await checkpointStore.getLatest({ sessionId, scope });
    return {
      content: [{
        type: "text" as const,
        text: formatCheckpointSummary(latest),
      }],
    };
  }
);

registerTool(
  "resume_context",
  "Compose startup context for a fresh window by combining durable memory, patterns, cases, and the latest checkpoint. Read-only. Use when entering a new session and you need to recover prior decisions, open loops, and next actions.",
  {
    task: z.string().min(1).max(500).optional().describe("Optional current task or question to bias recall"),
    scope: z.string().min(1).max(160).optional().describe("Optional shared scope for project or terminal continuity"),
    sessionId: z.string().min(1).max(160).optional().describe("Optional session identifier to recover the latest checkpoint"),
    limitPerSection: z.number().int().min(1).max(6).default(3).describe("Max items per section"),
    includeLatestCheckpoint: z.boolean().default(true).describe("Whether to include the latest checkpoint summary"),
    profile: z.enum(["default", "writing", "debug", "fact-check"]).optional().describe("Retrieval profile"),
    mode: z.enum(["full", "light", "summary", "off"]).optional().describe("Override recall mode: 'full' (default), 'light' (<300 tokens), 'summary' (checkpoint only), 'off'"),
  },
  async ({ task, scope, sessionId, limitPerSection, includeLatestCheckpoint, profile: profileName, mode: modeOverride }) => {
    const effectiveMode = resolveRecallMode(config, modeOverride);

    // --- off mode: no recall, guide agent to use search_memory ---
    if (effectiveMode === "off") {
      return {
        content: [{
          type: "text" as const,
          text: "Recall mode is off. Use search_memory to retrieve specific memories on demand.",
        }],
      };
    }

    // --- summary mode: checkpoint only, lightweight ---
    if (effectiveMode === "summary") {
      const scopeSelection = resolveScopeSelection({
        scope,
        sessionId,
        operation: "resume_context",
        allowUnscoped: true,
      });
      const latest = await checkpointStore.getLatest({
        sessionId,
        scope: scopeSelection.resolvedScope,
      });
      const summaryText = formatCheckpointSummary(latest) +
        "\n\nFor detailed recall, use search_memory with specific queries.";
      await saveManagedObservation({
        workflowId: "resume_context",
        outcome: "success",
        summary: `Managed resume_context returned summary-mode checkpoint${latest ? "" : " (none found)"}.`,
        scope: scopeSelection.resolvedScope || scope || "global",
        source: "managed:recallnest",
        signal: "managed-resume-summary",
        task,
        tags: ["managed", "recallnest", "summary-mode"],
      });
      return {
        content: [{
          type: "text" as const,
          text: summaryText,
        }],
      };
    }

    // --- light mode: <300 token ultra-light wake-up ---
    if (effectiveMode === "light") {
      const { retriever: lightRetriever } = getComponents(profileName);
      const lightScope = resolveScopeSelection({
        scope,
        sessionId,
        operation: "resume_context",
        allowUnscoped: true,
      });
      const lightResult = await composeLightResumeContext({
        retriever: lightRetriever,
        checkpointStore,
      }, {
        task,
        scope: lightScope.resolvedScope,
        sessionId,
        limitPerSection: limitPerSection,
        includeLatestCheckpoint,
        profile: profileName,
      });
      await saveManagedObservation({
        workflowId: "resume_context",
        outcome: "success",
        summary: `Managed resume_context returned light-mode context (~${lightResult.text.length} chars).`,
        scope: lightScope.resolvedScope || scope || "global",
        source: "managed:recallnest",
        signal: "managed-resume-light",
        task,
        tags: ["managed", "recallnest", "light-mode"],
      });
      return {
        content: [{
          type: "text" as const,
          text: lightResult.resolvedScope
            ? `Scope: ${lightResult.resolvedScope}\n${lightResult.text}`
            : lightResult.text,
        }],
      };
    }

    // --- full mode: existing compose behavior ---
    const { retriever, profile } = getComponents(profileName);
    const scopeSelection = resolveScopeSelection({
      scope,
      sessionId,
      operation: "resume_context",
      allowUnscoped: true,
    });
    const context = await composeResumeContext({
      retriever,
      checkpointStore,
    }, {
      task,
      scope: scopeSelection.resolvedScope,
      sessionId,
      limitPerSection,
      includeLatestCheckpoint,
      profile: profile.name,
    });
    await saveManagedObservation(buildManagedResumeObservation({
      task,
      scope,
      sessionId,
    }, context));

    return {
      content: [{
        type: "text" as const,
        text: formatResumeContext(context),
      }],
    };
  }
);

registerTool(
  "search_memory",
  "Search indexed memories by semantic relevance (vector search + reranking; BM25 keyword fusion runs only when retrieval.mode is \"hybrid\", and the default is vector-only) and return ranked results with optional temporal filtering. With the default mode there is no keyword channel, so exact identifiers such as commit hashes or variable names may not surface — use a raw-text search for those. The shown score is a fused ranking score (0-100%), NOT pure cosine similarity — read it as relative ranking within this result set, not as match confidence. Read-only, but may fire stored reminders as a side effect. Use proactively at the start of tasks, when debugging, writing, or when the user references past work.",
  {
    query: z.string().describe("Search query — natural language or keywords"),
    limit: z.number().min(1).max(20).default(5).describe("Max results to return"),
    scope: z.string().optional().describe("Explicit scope; reuse Scope returned by resume_context. May be omitted when sessionId or configured environment supplies a scope, or allScopes=true explicitly requests cross-scope search. Omission alone does not mean global search."),
    sessionId: z.string().min(1).max(160).optional().describe("Optional session identifier to infer session:<id> scope"),
    allScopes: z.boolean().default(false).describe("When true, explicitly allow cross-scope search"),
    includeRelatedScopes: z.boolean().default(false).describe("When true, also query configured related scopes from scopeRelations and show them in a separate sidecar section. Requires an explicit or inferred scoped search; never changes the main result ranking."),
    category: DurableMemoryCategorySchema.optional().describe("Filter by memory category: profile (identity/background), preferences (habits/style), entities (projects/tools/people), events (past happenings), cases (problem-solution pairs), patterns (reusable workflows)"),
    profile: z.enum(["default", "writing", "debug", "fact-check"]).optional().describe("Retrieval profile"),
    render: z.enum(["verbatim", "highlight"]).default("verbatim").optional().describe("Result rendering mode: verbatim (default, original order) or highlight (reorder by contextual relevance to query)"),
    after: z.string().optional().describe("Filter memories stored after this date (ISO format YYYY-MM-DD, or relative like '最近30天', 'last 7 days')"),
    before: z.string().optional().describe("Filter memories stored before this date (ISO format YYYY-MM-DD, or relative). A relative value means the start of that window: before '最近7天' keeps memories from 7+ days ago and leaves out the last 7 days."),
    graph: z.boolean().default(false).optional().describe("Enable KG graph traversal (PPR) for relationship-aware search. Use when query involves entity relationships (e.g. 'what tools does Alice use', 'Bob的朋友')."),
    includeArchived: z.boolean().default(false).optional().describe("When true, also return archived/superseded/consolidated memories (default: only active)"),
    detail_level: z.enum(["brief", "normal", "full", "adaptive"]).default("normal").optional()
      .describe("Result detail level: normal (default — the full text of each hit, in rank order. One entry is capped at 2400 chars. Full text is handed out until an 8k-token budget is used up; hits past that point get a query-aware snippet instead of being dropped, so a long list can run past 8k by one snippet per remaining hit, and each related-scope block has its own budget. Any shortened entry says how much of it is shown and gives the id for memory_drill_down), brief (ID+score+one-liner), full (table with 120-char snippets plus extra metadata), adaptive (full text only for hits scoring above the threshold, query-aware snippet for the rest, 8k-token budget)"),
    topicTag: z.string().min(1).max(60).optional()
      .describe("Filter by topic tag (e.g. 'auth', 'deploy', 'testing'). Only returns memories tagged with this topic."),
    reconstruct: z.boolean().default(false).describe(
      "Return LLM-synthesized reconstruction alongside raw results. Requires RECALLNEST_CONSTRUCTIVE_RETRIEVAL=true."
    ),
    validAt: z.string().optional().describe("Query memories valid at a specific point in time (ISO date, e.g. '2025-06-15'). Returns only memories whose validity window covers this date."),
    includeExpired: z.boolean().default(false).optional().describe("When true, include expired memories in results (demoted 80%). Default: only active/non-expired."),
  },
  async ({ query, limit, scope, sessionId, allScopes, includeRelatedScopes, category, profile: profileName, render, after, before, graph, includeArchived, detail_level, topicTag, reconstruct, validAt, includeExpired }) => {
    const { retriever, profile } = getComponents(profileName);
    const { llm } = getComponents();
    const kgStoreInstance = getKGStore();
    // Ensure KG store is attached to non-default profile retrievers for PPR
    if (graph && kgStoreInstance) retriever.setKGStore(kgStoreInstance);
    // Attach LLM client for constructive retrieval if available
    if (reconstruct && llm) retriever.setLLMClient(llm);
    let results = await retriever.retrieve(buildRetrievalContext({
      query,
      limit,
      category,
      scope,
      sessionId,
      allScopes,
      graph,
      includeArchived,
      topicTag,
      timeRange: explicitTimeRange(after, before),
      reconstruct,
      // F3: Temporal validity filtering
      validAt: validAt ? new Date(validAt).getTime() : undefined,
      includeExpired: includeExpired ?? undefined,
    }, {
      operation: "search_memory",
    }));

    // Scope 0-hit fallback: 用户给的 scope 太严返回 0 hit 时，自动 allScopes=true 重试一次。
    // 仅在 !allScopes 时触发，避免重复跨 scope 搜。
    // P1-A: fallback 不再静默——输出段会披露"结果来自跨 scope 重试"并附相近 scope 建议,
    // 否则拼错 scope 的调用方拿到跨 scope 结果却以为 scope 过滤生效了。
    let scopeFallbackUsed = false;
    if (results.length === 0 && !allScopes) {
      scopeFallbackUsed = true;
      results = await retriever.retrieve(buildRetrievalContext({
        query,
        limit,
        category,
        scope: undefined,
        sessionId: undefined,
        allScopes: true,
        graph,
        includeArchived,
        topicTag,
        timeRange: explicitTimeRange(after, before),
        reconstruct,
        validAt: validAt ? new Date(validAt).getTime() : undefined,
        includeExpired: includeExpired ?? undefined,
      }, {
        operation: "search_memory",
      }));
    }

    // P-omitted: 在 after/before filter 创建新数组、丢失 ResultSet.omitted 之前快照。
    const omittedInfo = (results as import("./retriever.js").RetrievalResultSet).omitted;

    results = applyExplicitTemporalFilters(results, { after, before, limit });

    // Apply context-aware rendering when requested
    if (render === "highlight" && results.length > 0) {
      const rendered = renderMemories(
        results.map(r => ({ id: r.entry.id, text: r.entry.text, score: r.score, category: r.entry.category })),
        query,
        "highlight",
      );
      // Reorder results to match rendered order
      const idOrder = new Map(rendered.memories.map((m, i) => [m.id, i]));
      results.sort((a, b) => (idOrder.get(a.entry.id) ?? 999) - (idOrder.get(b.entry.id) ?? 999));
    }

    // Tier 3.4: Check for triggered reminders alongside search results
    const { store, embedder } = getComponents();
    const scopeFilter = scope ? [scope] : undefined;
    const triggered = await checkTriggers(store, embedder, query, scopeFilter);
    let reminderText = "";
    if (triggered.length > 0) {
      const firedActions: string[] = [];
      for (const reminder of triggered) {
        const action = await fireReminder(store, reminder.entryId, scopeFilter);
        if (action) firedActions.push(action);
      }
      if (firedActions.length > 0) {
        reminderText = "\n\n--- Triggered Reminders ---\n" +
          firedActions.map(a => `- ${a}`).join("\n");
      }
    }

    // HP-predictive: Surface predicted reminders alongside search results
    let suggestedText = "";
    if (isPredictiveMemoryEnabled()) {
      try {
        const recentCheckpoints = await checkpointStore.listRecent({ scope, limit: 5 });
        const recentObservations = await workflowObservationStore.listRecent({ scope, limit: 20 });
        const predictionCtx: PredictionContext = {
          checkpoints: recentCheckpoints,
          workflowObservations: recentObservations,
          frequentMemories: [], // Populated by access tracker in future iteration
          uncoveredTopics: results.length === 0 && query ? [query] : [],
        };
        const suggestions = await suggestPredictedReminders(store, embedder, predictionCtx, scope ?? "global");
        suggestedText = formatSuggestedReminders(suggestions);
      } catch {
        // Prediction failure is non-critical — silently skip
      }
    }

    const level = detail_level ?? "normal";
    const formatAtLevel = (items: RetrievalResult[]) => {
      if (level === "brief") return formatBriefResults(items, { query });
      if (level === "full") return formatFullResults(items, { query, profile: profile.name });
      // P-fidelity (点4): 按相关性分配 L0/L1/L2 保真度 + token 预算（复用 collapseResults）。
      if (level === "adaptive") return formatCollapsedResults(items, { query, profile: profile.name });
      return formatSearchResults(items, { query, profile: profile.name });
    };

    const relatedScopeSections: string[] = [];
    if (includeRelatedScopes && !allScopes && !scopeFallbackUsed) {
      const selection = resolveScopeSelection({
        scope,
        sessionId,
        allScopes,
        operation: "search_memory",
      });
      const sidecarLimit = Math.min(3, limit);

      for (const relatedScope of relatedScopesFor(selection.resolvedScope)) {
        let relatedResults = await retriever.retrieve(buildRetrievalContext({
          query,
          limit: sidecarLimit,
          category,
          scope: relatedScope,
          graph,
          includeArchived,
          topicTag,
          timeRange: explicitTimeRange(after, before),
          source: "auto-recall",
          // 旁路标 auto-recall 只为不做强化写入；查询本身是人发起的，不过琐碎查询闸
          trivialQueryGate: false,
          validAt: validAt ? new Date(validAt).getTime() : undefined,
          includeExpired: includeExpired ?? undefined,
        }, {
          operation: "search_memory:related_scope",
        }));

        relatedResults = applyExplicitTemporalFilters(relatedResults, { after, before, limit: sidecarLimit });
        if (render === "highlight" && relatedResults.length > 0) {
          const rendered = renderMemories(
            relatedResults.map(r => ({ id: r.entry.id, text: r.entry.text, score: r.score, category: r.entry.category })),
            query,
            "highlight",
          );
          const idOrder = new Map(rendered.memories.map((m, i) => [m.id, i]));
          relatedResults.sort((a, b) => (idOrder.get(a.entry.id) ?? 999) - (idOrder.get(b.entry.id) ?? 999));
        }

        if (relatedResults.length > 0) {
          relatedScopeSections.push(`### ${relatedScope}\n${formatAtLevel(relatedResults)}`);
        }
      }
    }

    const sections: string[] = [];

    // Phase 4: Read reconstruction from first-class field (no metadata hack)
    const reconstruction = (results as import("./retriever.js").RetrievalResultSet).reconstruction;
    if (reconstruction?.reconstructed) {
      const sourceIds = reconstruction.sources.map(s => s.id).join(", ");
      const sourceTypes = [...new Set(reconstruction.sources.map(s => s.source.type))].join(", ");
      sections.push(
        `## Reconstructed Context (confidence: ${reconstruction.confidence.toFixed(2)}, coverage: ${reconstruction.coverage.toFixed(2)})\n${reconstruction.reconstructed}\n\nSources (${sourceTypes}): ${sourceIds}`
      );
      // Render contradictions if detected
      if (reconstruction.contradictions.length > 0) {
        const conflictLines = reconstruction.contradictions.map(c =>
          `- \u26a0\ufe0f ${c.description} [${c.memoryIds.join(" vs ")}]`
        );
        sections.push(`### Contradictions Detected\n${conflictLines.join("\n")}`);
      }
    }

    sections.push(formatAtLevel(results));

    if (relatedScopeSections.length > 0) {
      sections.push(`## Related scope results\n${relatedScopeSections.join("\n\n")}`);
    }

    // P-omitted: 因 limit 上限未返回的达标结果，明确告知调用方可提高 limit 看到更多。
    // after/before/topicTag 现在在检索器的候选池里就过滤、按 limit 本身取数（此前 limit*3 再事后筛，
    // omitted 语义对不上才跳过），所以与普通检索同一口径照常报告。
    // "up to" 措辞：omitted 是上界估计，可能含将被 validity filter 过滤的 expired 项（P3-2）。
    if (omittedInfo && omittedInfo.count > 0) {
      sections.push(
        `ℹ️ Up to ${omittedInfo.count} more matching result(s) were capped by limit=${limit}. ` +
        `Raise \`limit\` (max 20) or refine the query to surface them.`
      );
    }

    // after/before 写法解析不了（既不是日期也不是「最近30天」这类相对写法）时被忽略——说出来，别静默。
    const unparsedBounds = unparsedTimeBounds(after, before);
    if (unparsedBounds.length > 0) {
      sections.push(
        unparsedBounds.map(b => `⚠️ ${b.param} '${b.value}' 未识别，未按它做时间过滤（支持 YYYY-MM-DD 或「最近30天」「last 7 days」这类写法）。`).join("\n"),
      );
    }
    // after 晚于 before：区间为空，结果照旧为空，但要说出来，别让调用方以为库里没有。
    const parsedWindow = explicitTimeRange(after, before);
    if (parsedWindow?.startMs && parsedWindow.endMs && parsedWindow.startMs > parsedWindow.endMs) {
      sections.push(`⚠️ after '${after}' 晚于 before '${before}'，时间区间为空，所以没有结果。`);
    }

    // P1-A: 显式 scope 0 命中 → 相近 scope 提示(拼写漂移最常见;只提示不改写)
    if (scope && (scopeFallbackUsed || results.length === 0)) {
      try {
        scopeSuggestFn ??= createScopeSuggester(async () => (await getComponents().store.stats()).scopeCounts);
        const suggestions = (await scopeSuggestFn(scope)).filter(s => s !== scope);
        const notes: string[] = [];
        if (scopeFallbackUsed && results.length > 0) {
          notes.push(`⚠️ scope '${scope}' 命中 0 条,以上结果来自自动跨 scope 重试(allScopes)。`);
        }
        if (suggestions.length > 0) {
          notes.push(`相近 scope: [${suggestions.join(", ")}]`);
        }
        if (notes.length > 0) sections.push(notes.join("\n"));
      } catch { /* suggestion is best-effort, never blocks search output */ }
    }

    return {
      content: [{
        type: "text" as const,
        text: sections.join("\n\n") + reminderText + suggestedText,
      }],
    };
  }
);

registerTool(
  "list_tools",
  "List available RecallNest tools with one-line descriptions, filtered by tier. Read-only. Use when you need to discover advanced or governance tools beyond the core set.",
  {
    tier: z.enum(["core", "advanced", "full"]).default("advanced").optional()
      .describe("Which tier of tools to list. Returns tools at this tier and below."),
  },
  async ({ tier }) => {
    const requestedTier = tier ?? "advanced";
    const tierOrder: Record<string, number> = { core: 0, advanced: 1, governance: 2 };
    const maxOrder = requestedTier === "full" ? 2 : tierOrder[requestedTier] ?? 1;

    // 只列本进程真正 registerTool 过的工具（TOOL_DESCRIPTIONS 由注册包装器在通过 tier 闸之后才写入）。
    // 早先按 TOOL_TIERS 全表列：RECALLNEST_MCP_TIER=core 时会把调不了的 advanced 工具列成 Available、
    // 描述是「(no description)」。没注册的只报个数，不列名字，免得调用方去调一个不存在的工具。
    const lines: string[] = [`Available tools (tier: ${requestedTier}):`];
    let notEnabled = 0;
    for (const [toolName, toolTier] of Object.entries(TOOL_TIERS)) {
      if ((tierOrder[toolTier] ?? 999) > maxOrder) continue;
      const desc = TOOL_DESCRIPTIONS.get(toolName);
      if (desc === undefined) {
        notEnabled++;
        continue;
      }
      const oneLiner = desc.split(/[.!]\s/)[0]?.slice(0, 100) ?? desc.slice(0, 100);
      lines.push(`- ${toolName}: ${oneLiner}`);
    }
    if (notEnabled > 0) {
      lines.push(
        `(${notEnabled} more tool(s) at this tier are not enabled in this server process; ` +
        `they are gated by RECALLNEST_MCP_TIER and need a server restart with a higher tier to use.)`,
      );
    }

    return {
      content: [{
        type: "text" as const,
        text: lines.join("\n"),
      }],
    };
  },
);
}
