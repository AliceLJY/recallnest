# RecallNest 项目规则

## 1. 技术栈约束（强制）

- **运行时：Bun**。禁止使用 `npm`、`yarn`、`pnpm`，所有命令走 `bun`
- **语言：TypeScript strict**。禁止 `any` 类型，复杂接口提取到独立类型文件
- **向量存储：LanceDB**。不引入其他向量数据库
- **嵌入模型：Jina v5**。不替换嵌入方案
- **MCP 协议：`@modelcontextprotocol/sdk`**。MCP tools 统一走 `registerTool()`

## 2. 编码规范

- 新增 MCP tool 必须同时写测试（`src/__tests__/`）
- 禁止生成带 `// TODO` 或 `// placeholder` 的半成品代码——缺信息就停下来问
- 修改已有 tool 的 schema 前，先确认调用方兼容性
- 脚本放 `scripts/`，不在 `src/` 之外创建业务 `.ts` 文件

## 3. Agent 行为准则

- **写代码后必须自己跑测试**：执行 `bun test`，读报错，自主修复，直到全绿才交付
- 实现新功能前，先输出分步计划并等待确认，再进入执行阶段
- 任务颗粒度过大时，主动拆分子任务逐步推进，不要一口气撸完然后崩溃
- 禁止用未验证的 `git status` 结果写入 checkpoint

## 4. Git Push 规则（重要！）

- **所有 push 只推 origin**（`AliceLJY/recallnest`）
- **绝对不要 push 到 upstream**（`CortexReach/memory-lancedb-pro`）—— 那是上游公开仓库，推了等于暴露私有改造
- 默认 `git push` 即可（默认推 origin）
- 需要给上游提 PR 时，走 fork + PR 流程，不直接 push

## 5. Feature Flag

- `RECALLNEST_MULTI_VECTOR=true` — 多向量 L0/L1/L2 检索
- `RECALLNEST_KG_MODE=true` — KG 三元组提取 + 图遍历（2026-10-06 注：`kg_triples` 里有 6,331 条的来源记忆已在这一天删除——会话原文切片带走 4,948 条、同日删掉的 4 月无层级摘要带走 1,383 条——来源 id 悬空。读取端查不到来源会跳过，但图遍历先截名额再查（`retriever.ts` 的 PPR 与 `expandViaKG`），所以开这个开关之前先清掉来源不在 memories 表里的三元组）
- `RECALLNEST_EMOTION_SCORING=true` — Emotion detection + salience-weighted Weibull decay + arousal boost + retrieval scoring
- `RECALLNEST_CONSTRUCTIVE_RETRIEVAL=true` — Multi-source candidate expansion + source-map grounded reconstruction (resume default, search opt-in)
- `RECALLNEST_NARRATIVE_MODE=true` — Autobiographical narrative metadata layer (life-period / general-event / specific-event)
- `RECALLNEST_PREDICTIVE_MEMORY=true` — Heuristic-predicted prospective reminders (zero LLM, behavioral signals)
- `RECALLNEST_POPULARITY_RANKING`（默认 `bounded`，`=legacy` 回旧行为）— 排序上把相关度与流行度拆开：访问计数加成、热度混合、频次加成三环不跑，链尾一步 ×(1+0.2·h)（h = min(1, log2(1+evolution.accessCount)/5)）、只加不减、检索器内部不截平、`retrieve()` 出口截到 1；下游「给全文」档（adaptive 全文、resume 折叠 L2）改用 0.80。**2026-09-25 起默认就是 bounded**（Alice 看过正式 shadow 后拍板）；显式设 `RECALLNEST_POPULARITY_RANKING=legacy` 回到切默认之前的行为，逐字节不变（设计、互审与 shadow：sync-bridge `AI产出/2026-09-24-recallnest-新条目排序/第二步-plan.md` 与同目录 README 第九节）
- `RECALLNEST_TRIGGER_LENGTH_EXEMPT` — 经 trigger 到达的条目另走「trigger 那一路」：以 trigger 分为底（hybrid ×0.9）走完长度归一之前的环节、不做长度归一，与正文那一路取大。**2026-09-25 起默认开**，只有显式设 `false` 才关（同 `RECALLNEST_TRIGGER_RECALL` 的写法）

- `RECALLNEST_SEARCH_FIRST_SCREEN`（默认不设 = 全文，`=legacy` 回旧样式）— `formatSearchResults` 出哪种第一屏，search_memory 默认档（`detail_level` 不传或 `normal`）、命令行 `search`、本地 UI 共用。**2026-10-05 起默认是全文**（Alice 看过第一屏盲判后拍板）：按名次给每条命中的正文全文，单条封顶 2,400 字，总量沿用 adaptive 的 8,000 token 预算，放不下的降成片段，缩短过的条目写明共多少字、给了多少。显式设 `legacy` 回到改动之前的表格 + 每条 120 字，逐字节不变（旧函数体没动，只改名为 `formatLegacyTableResults`）。只认 `legacy` 这一个写法。brief / full / adaptive 三档与 HTTP `/v1/search` 不受这个开关影响（依据、做法与复验：sync-bridge `AI产出/2026-10-05-RecallNest性价比测算/` 的 `第一屏研究.md`、`plan-改第一屏.md` 与 README）

- `RECALLNEST_TRANSCRIPT_INGEST`（默认不设 = 关，`=on` 回旧行为）— `ingest` 要不要把对话记录（cc / codex / kimi / gemini / desktop / minis）切块、嵌入、写进 memories 表。**2026-10-06 起默认关**（Alice 拍板：原文由 Deja 索引，记忆库只放提炼产物；生产库里已有切片的删除另见文末所列方案）。关着时：六个对话来源不跑、待处理队列不回填；记忆文件对账照常；Minis 投递目录照样挪进 `data/minis-archive`：不等入库台账，改成等文件放稳（至少 60 秒没被改过）且整个文件写完（以换行结尾、每行都解析得出），并排在嵌入接口预检之前。`scripts/re-ingest-cc.sh`（先清空整个库再全量导入）在开关关着时清库之前就退出。只认 `on` 这一个写法。闸在 `cli.ts ingest` 内部（`src/ingest-plan.ts` 的 `planIngest`），两个定时入口（launchd `incremental-ingest`、`pull-from-macbook.sh` 拉完之后）走的是同一条命令，脚本没动。`cli.ts import` / MCP `import_conversations` 是另一条路，不受它管（显式工具，人要导一个对话文件时用）。自动往库里导对话的还有仓库之外的一个定时脚本（sync-bridge `scripts-bin/agy-conversations-sync.sh`，把 AGY 对话逐条 `import` 进 `project:antigravity-cli`）：2026-10-06 起它读同一个开关、默认不导；已导入的 7,250 行（`source=conversation_import`，其中 1,322 行是隐式偏好双写出来的同文副本）与 2026-04 留下的 2,771 行无层级一句话摘要同日删除，库到 18,646 行（方案与互审：sync-bridge `AI产出/2026-10-05-RecallNest性价比测算/plan-停AGY导入并删存量.md`）。重开：直接设 `on` = 只接着往后入；先挪走 `data/ingested-files.json` 再开 = 全部重建；Minis 要从存档拷回投递目录（方案、互审与演练：sync-bridge `AI产出/2026-10-05-RecallNest性价比测算/plan-删原文切片层.md`）

- `RECALLNEST_CHECKPOINT_MIRROR`（默认不设 = 开，`=off` 关）— checkpoint 存完后要不要同步镜像进记忆库 scope `checkpoint`（`src/checkpoint-mirror.ts`，2026-10-07 加入）。只认 `off` 这一个写法；环境变量只在进程启动时读，**要让已经在跑的 MCP 进程立刻停写，建文件 `data/checkpoint-mirror.off`**（每次写之前都读，锁内再读一次）。撤回用 `bun run src/cli.ts checkpoint-mirror-purge --yes`（建开关文件、持镜像写锁按 scope 精确等于 `checkpoint` 删除）；补漏或换拼法后重跑 `checkpoint-mirror-backfill`（已是这一版的返回 unchanged，不重复嵌入）。两条命令都要从仓库根目录跑（锁目录按当前目录解析，和 MCP / API 进程对不上会拒跑）。设计、三方互审与演练：sync-bridge `AI产出/2026-10-07-RecallNest第一下命中率/plan-checkpoint镜像.md` 与 `mr-checkpoint镜像/`

- `RECALLNEST_PIVOT_GUARD`（默认不设 = 开，`=off` 关）— memory:pivot 写入必带字段守卫（2026-11-03，sync-bridge `AI产出/2026-11-03-错误转脚本检查/`）：store_memory 缺 canonicalKey 拒写、缺 `pinned` 自动补、缺 `src:` 用 `CLAUDE_CODE_SESSION_ID`（或 `RECALLNEST_SESSION_ID`）前 8 位补，拿不到会话 id 时回执警告；batch_store 拒 pivot scope。只认 `off`

- `RECALLNEST_REVISION_GUARD`（默认不设 = 开，`=off` 关）— 修订级联闸（2026-11-03，`src/revision-guard.ts`）：forget_memory 默认 `cascadeMode=auto` 先预演 cascade，名单里有本进程写过的条目或与被删条同 canonicalKey 的条目就整次拒绝、什么都不改；`skip` 删但不降权，`force` 老行为；`forgetByScope` 固定走 `force`。store_memory 带 canonicalKey 时扫最近 1000 行，同 key 在别的 scope 就在回执里警告。只认 `off` 同一开关还管写入回执里的引用提示（2026-12-17，`src/citation-notice.ts`）：store_memory 的正文说某条（8 位 id 或 canonicalKey）作废 / 被取代而那条仍是现行，就点名；改写旧条时列出点名过它的现行条目。只提示，不拦不改。

非布尔旋钮（不是 feature flag，默认不设即保持老行为）：

- `RECALLNEST_SYNTHESIS_MODEL=<模型名>` — dream 合成（cluster insight / cross-memory pattern）**专用**模型，
  只覆盖这两处调用，不影响 ingest 侧的 smartExtract 等全局 LLM 调用。未设 → 用 `config.llm.model`。
  **2026-08-23 实测（n=40 真实簇，与三臂实验同批同种子，跑的是生产代码本身）**：
  契约修好之后 `qwen-turbo` 已达标（结论连接词 88.9%、性向归因 0.0%、产出 45/80），
  `qwen-plus` 更好但更贵也更保守（100% / 0.0% / 产出 24/80，均长 105→117 字、结论明显更完整）。
  **所以默认维持 turbo，这个旋钮是留给「想要更狠的质量、愿意付更多钱」时一行切换用的。**
  **2026-10-23 起 turbo 不能用了**：百炼「部分历史主线模型下线」（10-10 停服）里有 `qwen-turbo`，限流先于下线生效，
  生产表现为全部 LLM 调用 429（10-18 周 dream 跳过 3 簇、10-23 日 dream 跳过 2 簇）。生产 `config.llm.model` 与
  `DEFAULT_LLM_CONFIG` 同日改为 `qwen-flash`（与 turbo 同档、不开思考；没选官方推荐的 qwen3.7/3.6-flash，因为它们默认开思考、
  这里的调用方都不传 `enableThinking`，同一次抽取实测 9.2s 对 0.6s）。**上面那组 n=40 合成契约数字是 turbo 的，flash 没有重测**；
  先看换模型后头几轮 dream 日志里的弃权数、校验拦下数与产出数，明显变差再用这个旋钮切 `qwen-plus` 或重跑那组测量。

## 6. 测试基线

- 改完代码必须跑 `bun test`，全量通过才能 commit
- 基线以 CI（`.github/workflows/ci.yml` 的 `bun test`）为准，fail 必须为 0；逐批测试数的历史流水已于 2026-12-07 移出本文件（每次开窗都整段注入、且已过时），要查看 `git log -p -- CLAUDE.md` 或 CHANGELOG。
- CI 红了先查它红了多久：2026-08-05 曾有一次「0 fail」是假的，CI 连红 4 次没人处理。
- 测试不得断言本机私有配置（`config.json` 被 gitignore），否则换一台机就红。
- 修 bug 的测试要做过反向验证（拿掉修复看它变红）才算数，否则可能是同义反复。
- 新增功能必须配套测试，基线只能涨不能降
