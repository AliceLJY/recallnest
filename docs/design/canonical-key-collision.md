# 显式 canonicalKey 归一后撞车：设计方案（勿合并）

> 状态：设计稿，只读代码写成，没有改 src、测试和版本号。交 CC 在本机审、跑只读检查、再决定实现。
> 依据：main `3d77038`。行号都是在这个提交上读到的。
> 写法约定：「实跑」指我在云端草稿区用 bun 直接跑了纯函数（`normalizeCanonicalKey`、`buildDefaultCanonicalKey` 和第 2 节方案 A 的原型）；「推断」指只读代码得出、没有起库验证。本线程没装依赖，没跑过任何真实 LanceDB 用例。

## 0. 问题

显式传入的 canonicalKey 经 `normalizeCanonicalKey`（`src/memory-boundaries.ts:153-165`）归一：小写、去直引号、把 `[a-z0-9 汉字]` 以外的连续字符折成一个 `-`、去首尾 `-`、截到 120。被丢掉的字符如果有意义，不同的 key 就落到同一个 key，进而落到同一个确定性 id `deterministicId(scope, key)`（`src/store.ts:138-144`），后写的把先写的原位改成历史行。

实跑（现行 `normalizeCanonicalKey`）：

| 原始 key | 归一后 |
|---|---|
| `C++` / `C#` / `c` | `c` / `c` / `c` |
| `方案①` / `方案②` | `方案` / `方案` |
| `food:すし` / `food:ラーメン` | `food` / `food` |
| `Ｈｏｍｅ` / `ふるさと` / `１２３` | 空串 / 空串 / 空串 |
| `naïve` / `Straße` / `x@y` | `na-ve` / `stra-e` / `x-y` |

归一成空串的 key 不撞车，而是被静默丢掉：`resolveCanonicalKey`（`src/capture-engine.ts:175-187`）见空串就改用按正文生成的默认 key，于是同一个显式 key 连写两次不走修订、两行都生效（PR #59 钉住的第二条 `it.failing`）。

### 0.1 对单子背景的一处更正

单子说默认 key 那条路「已经附了全文哈希，没有这个问题」。这只对一半：`buildDefaultCanonicalKey` 只在「归一后为空」或「超过 120」时附哈希（`memory-boundaries.ts:207-210`），正文只是部分有损时照样撞。实跑：

| 类别 | 正文 | 默认 key |
|---|---|---|
| events | `Learned C++ templates today` | `events:learned-c-templates-today` |
| events | `Learned C# templates today` | `events:learned-c-templates-today` |
| profile | `My favourite food is すし and tea` | `profile:my-favourite-food-is-and-tea` |
| profile | `My favourite food is ラーメン and tea` | `profile:my-favourite-food-is-and-tea` |

推断：events 这一对会走确定性 id 分支（`capture-engine.ts:804-893`），第二条原位替换第一条；偏好和非偏好类别在那之前还有 Tier 3.6 判重、A-2 判断，结果要看那两步。这是同一类问题在另一条路上。单子要求只谈显式 key，所以本文不为它出方案，只在第 6 节把它列为「要不要另开一单」，第 7 节给一条只读检查估规模。

## 1. 现状盘点

### 1.1 直接调用 `normalizeCanonicalKey` 的地方

| 位置 | 拿归一结果做什么 | 改口径会不会连带出事 |
|---|---|---|
| `capture-engine.ts:175-187` `resolveCanonicalKey` | 显式 key 的最终 key：写进 `metadata.canonicalKey`，并经 `durableEntryId`（`:918-920`）算确定性 id。四个写入口都走它：`persistMemory`（`:1333`）、workflow pattern（`:1680`）、case（`:1726`）、promote（`:1787`）。同 key 判定读它：`findCanonicalMatches` 按存的 key 逐字比（`:588-607`），`resolveSameKeyRevision` 在扫描窗口外按 id 直查（`:616-641`，`:632`），`writeDurableEntry` 按 id 直查（`:804-811`），A-2 的新行 id（`:1412`）。 | 这就是要改的地方。改了以后，凡是原始 key 带被丢字符的写入都换 key、换 id；库里旧行的 id 不变，于是**下一次同一个原始 key 的写入找不到旧行，另起一行**，旧行留着生效。这是迁移要处理的核心（第 3 节）。 |
| `capture-engine.ts:1342` `explicitKey` | 只拿来判断「有没有显式 key」，决定偏好写入走不走同 key 修订判定。 | 必须和 `resolveCanonicalKey` 用同一个函数。新口径下纯假名 key 不再是空串，偏好会开始走修订路径——这是想要的行为变化。 |
| `conflict-engine.ts:31-46` 冲突指纹 | 把已解析的 key、已有行 id、来源 id、来稿正文各自再归一一次拼成指纹，`ensureConflictCandidate` 按指纹去重或重开。 | 不需要改它。新 key 里的 `:h` 会被折成 `-h`，不同哈希仍可区分。代价：同一对记忆在改口径前后算出的指纹不同，改口径之前就开着的冲突，改之后同样的写入会另开一条，而不是重开原来那条。 |
| `conflict-advisor.ts:197-203` 聚类键 | 对已解析的 key 再归一，拼成冲突聚类键。 | 不需要改。旧 key 的冲突和新 key 的冲突会分在两簇。 |
| `revision-guard.ts:98-108` `findSameKeyInOtherScopes` | 入参是调用方的**原始** key（`mcp-tools-core.ts:154-160` 传的是 `canonicalKey` 入参），归一后与库里存的 key 逐字比，有命中就在回执里警告「同 key 在别的 scope」。 | **必须一起改**。写入换口径而这里不换，有损 key 永远对不上自己存的哈希 key（漏报），还会拿旧口径的 `c` 去命中别的 scope 里的 `c` 行（误报）。 |
| `doctor.ts:148-158`（用在 `:263-280`） | seed 文件里的原始 key 和库里存的 key 各自归一后比，判断 seed 是否已入库。 | **要改**。新口径下库里存的是 `c:h…`，再归一成 `c-h…`；seed 的 `C++` 归一成 `c`，doctor 会把已入库的 seed 报成缺失。建议 seed 侧用新解析函数，库侧直接用存的 key。 |
| `scripts/pivot-distill.ts:1447-1454` 与 `:2260-2263` | 1449 行用 `normalizeCanonicalKey("pivot-<kind>-<模型给的 key>")` 生成 pivot key；2261 行要求候选 key 已是归一形（`normalize(k) === k`）。生成的 key 经 `pivot-apply.ts:257/293` 原样写库，不再解析。 | 写入侧的改动**挡不住这条路**：模型给的 key 只差假名或符号时，在 1449 已经撞了，到 pivot-apply 时已是无损形。要覆盖它，1449 得换成新解析函数，2261 的幂等校验也要换成新函数（新函数对自己的输出幂等，见 2.2 第 4 步）。 |

### 1.2 不直接调用、但受影响的地方

- **回执里的 key 会被原样传回。** 回执打印 `Canonical key: <解析后的 key>`（`store-receipts.ts:73`，`mcp-tools-advanced.ts:131/259/307`），pivot 写入守卫的提示让调用方「同 canonicalKey 再存一次」（`store-receipts.ts:79`）。今天显式 key 的输出只含 `[a-z0-9 汉字 -]`，再归一一次不变，所以从没出过事。新口径一旦在输出里带 `:`，就必须对自己的输出幂等，否则调用方照回执重存时 key 变了、修订断掉。
- **`writeDurableEntry` 的确定性 id 分支不核对 key。** `capture-engine.ts:852-881`：id 上那一行只要存在、正文不同，就原位替换，不管它存的 key 是否等于本次 key（`canonicalRow` 的 key 核对只用于跨类别和晋升的判断，`:829-835`）。今天 key 与 id 一一对应，所以不需要核对；若采用第 3 节的「原地认领」迁移，这里要加核对。
- **元数据里只存解析后的 key。** `buildStoreMemoryMetadata`（`capture-engine.ts:1045-1062`）、case、workflow、promote 的 metadata 都只存 `canonicalKey` 解析结果，原始 key 不落库；审计日志只记类别和正文前 100 字（`:1590-1597`）。所以**光看库认不出一行当初是用哪个原始 key 写的**，第 3、4 节因此要靠对话记录重建台账。
- **不受影响：** `checkpoint-mirror.ts:89-91` 只在注释里提到归一函数，自己用 sessionId 摘要做 key；`skill-engine.ts:51` 自己拼 `patterns:skill:…`；`cli.ts:437-450` 的 memory-seeds 用自己的口径（只折空白、小写），不调用归一函数。

### 1.3 现在被依赖的两条性质（任何方案都不能破）

1. **同 key 修订**：events、cases、preferences（以及 profile 等 latest-wins 类别）同 scope、同 key、不同正文连续写入，id 不变、新版唯一生效、旧版作为 superseded 历史行保留（`belief-history.ts` 文件头的链形；测试见第 5 节回归底线）。
2. **大小写、空白、标点不同算同一个 key**：`"Home City"`、`"  home   city "`、`"HOME.CITY"`、`"home_city"` 都落到 `home-city`（`write-revision-key-normalization.test.ts:64-99`，普通 `it`）。所以「任何字符被丢都算有损」不可行，必须区分**分隔符**（丢了也没关系）和**有意义的字符**（丢了就会撞）。

## 2. 改法比较

### 2.1 比较表

| | A. 有损才附短哈希 | B. 保留更多字符、符号转写 | C. 有损直接报错 | D. key 不变、撞上时核对原始 key 转冲突 |
|---|---|---|---|---|
| 做法 | 只丢分隔符时与今天逐字相同；丢了有意义的字符时，在归一结果后附 `:h<16 hex>`（与默认 key 同一套后缀）。全角 ASCII 先折半角。 | 归一时保留所有文字的字母数字（\p{L}\p{N}，NFKC 后），常见符号转写（`+`→`plus`、`#`→`sharp`…）。 | 归一会丢有意义的字符时，写入整次抛错，提示调用方换 key。 | 归一口径不动；元数据另存原始 key 的签名；确定性 id 上已有一行而签名不同时，开冲突而不是原位替换。 |
| 背景四例 | `c:hcedb…` / `c:h951a…`；`方案:h71c6…` / `方案:h91e1…`；`food:hcf19…` / `food:h1602…`；`Ｈｏｍｅ`→`home`。全部不撞（实跑原型）。 | `c-plus-plus` / `c-sharp`；`方案1` / `方案2`；`food-すし` / `food-ラーメン`；`home`。不撞，但转写表外的符号（`★`/`☆`、表情）照样撞。 | 前三对抛错；`Ｈｏｍｅ` 抛错或折半角后放行（看是否同时做折半角）。 | 第二条进冲突库，不落库，第一条不动。 |
| 既有行的 key 和 id | 原始 key 只含 `[a-z0-9 汉字]` 和分隔符的行：key、id 一字不变。原始 key 含被丢字符的行：今后同一原始 key 解析到新 key、新 id，旧行 id 不变但「失联」。 | 同 A 的失联面，外加：NFKC 会改写兼容区汉字（如 U+F900「豈」→ U+8C48），**今天无损的汉字 key 也可能换 id**。 | 一行都不变。 | 一行都不变。 |
| 同 key 修订 | 保留：同一原始 key（及只差大小写、分隔符的写法）解析结果确定，id 稳定。四种 `Home City` 写法逐字不变（实跑）。要求解析对自身输出幂等，原型已做到。 | 保留，但转写或 NFKC 口径一变就整体换 key；key 变长更容易超 120，超长截断又会撞，最后还得补哈希。 | 合法 key 保留；有损 key 的写入直接失败，谈不上修订。旧行再也写不进同 key（调用方改 key 后另起一行）。 | 对没有签名的旧行无法判断：要么照旧替换（旧行继续撞），要么一律开冲突（打断旧行的合法修订）。 |
| 调用方要改吗 | 不用。回执里的 key 会出现 `:h…`，调用方照回执重存仍是同一行。 | 不用，但回执里的 key 形状大变。 | 要。传假名、韩文、带符号 key 的调用方会收到报错（实际有多少要看第 7 节检查 R2）。pivot-distill 要改成丢弃该候选。 | 不用，但撞车后第二条记忆不入库，要人去冲突库裁决。 |
| 迁移 | 要：找出失联旧行和已撞的组（第 3 节）。 | 要，范围比 A 大。 | 只需处理已撞的历史行（第 4 节），key 不迁移。 | 只需处理已撞的历史行；但旧行没有签名，防护对它们无效。 |
| 主要风险 | 分隔符集合怎么划（第 6 节不确定点 1）；失联旧行在迁移前会与新行并存。 | 转写表永远不全；NFKC 改动面难以预估；与「key 只是标识」的定位不符。 | 静默行为变成报错，对 agent 调用方不友好；全假名 key 那条 `it.failing` 要改成「抛错」而不是「修订」。 | 防护只对新写入有效；把「静默覆盖」换成「静默不入库」，用户以为存了其实没存。 |

### 2.2 方案 A 的定义（原型已在草稿区跑通，不进本 PR）

新增一个函数，暂叫 `resolveExplicitCanonicalKey(raw)`，**不改 `normalizeCanonicalKey` 本身**（指纹、聚类键、pivot-distill 的幂等校验都依赖它现在的样子）：

1. **自身输出原样返回**：`raw.trim()` 匹配 `^[a-z0-9\p{Script=Han}-]*:h[0-9a-f]{16}$` 时直接返回。无损的归一结果里不会出现 `:`，所以这个形状只可能来自本函数的哈希分支（与 #48 选 `:h` 而不选 `-h` 的理由相同）。这一步保证回执里的 key 传回来仍是同一个 key。
2. **全角折半角**：只把 U+FF01–U+FF5E 映射到 U+0021–U+007E、U+3000 映射成空格。不用 NFKC，避免改写今天无损的兼容区汉字 key。
3. **判断有损**：小写、去直引号、去掉分隔符集合 S 之后，若还剩 `[a-z0-9 汉字]` 以外的字符，就是有损。S 的初稿：空白，以及 ASCII 的 `- _ . , : ; / \ | ! ? ( ) [ ] { } < >`。其余 ASCII 符号（`+ # @ & % * = ~ ^ $`）和所有非 ASCII、非汉字字符（假名、谚文、西里尔、带变音的拉丁字母、圈号数字、表情）算有意义。
4. **无损**：返回 `normalizeCanonicalKey(半角化后的 key)`。对今天就无损的 key，结果与改前逐字相同。
5. **有损**：头部取 `normalizeCanonicalKeyUntruncated(NFC(半角化后的 key))`，为空时用 `key`；哈希输入取 NFC 后小写、去直引号、S 的连续串折成 `-`、去首尾 `-`；用现成的 `appendKeyHash`（`memory-boundaries.ts:238-247`）拼成 ≤120 字、不留半个代理对的 key。头部用 NFC 是为了让组合与分解两种写法的 `naïve` 得到同一个 key（原型里不加 NFC 时头部分别是 `na-ve` 和 `nai-ve`）。

原型实跑结果（节选）：

| 原始 key | 现行 | 方案 A | 传回自身 |
|---|---|---|---|
| `C++` / `c++` / ` C++ ` | `c` | `c:hcedb1bac7efcd7db`（三者相同） | 不变 |
| `C#` | `c` | `c:h951a4d36e0a9018b` | 不变 |
| `c` | `c` | `c` | 不变 |
| `方案①` / `方案②` / `方案1` | `方案` / `方案` / `方案1` | `方案:h71c6…` / `方案:h91e1…` / `方案1` | 不变 |
| `food:すし` / `food すし` / `food:ラーメン` | `food` | `food:hcf19…`（前两者相同）/ `food:h1602…` | 不变 |
| `Ｈｏｍｅ` / `Home` | 空串 / `home` | `home` / `home` | 不变 |
| `ふるさと` | 空串 | `key:hf84d94bfba1097ce` | 不变 |
| `Home City` 等四种写法 | `home-city` | `home-city` | 不变 |
| `x@y` / `x y` | `x-y` / `x-y` | `x-y:hda8a…` / `x-y` | 不变 |
| `豈`（U+F900） | `豈` | `豈` | 不变 |

一个理论上的重叠：今天显式 key 不含 `:`、默认 key 都含 `<类别>:`，两者天然不相交；方案 A 的哈希 key 含 `:`，若头部恰好是类别名（如原始 key `events+` → `events:h…`），要与某条默认 key 相同，需要那条正文归一后恰好是 `h` 加同一串 16 位哈希。概率可忽略，但它不再是「结构上不可能」。第 7 节 R7 可确认库里目前没有这种形状的 key。

## 3. 迁移（按方案 A）

### 3.1 哪些既有行受影响

按「scope + 旧口径 key」分组，共四类：

- **(i) 单一主人、有损**：组里只出现过一个有损原始 key（如只用过 `food:すし`）。没撞过，但上线后同一原始 key 解析成新 key，旧行失联，下次写入另起一行，两行并存。
- **(ii) 多个主人、已撞**：组里出现过两个以上不同签名的原始 key（`C++` 和 `C#`）。活跃行是最后那个原始 key 的内容，历史行里夹着别的原始 key 的版本，其中一些是被错误取代的（第 4 节）。
- **(iii) 归一成空、退回默认 key**：如 `ふるさと`、`Ｈｏｍｅ`。行坐在按正文生成的默认 key 上，同一原始 key 写过几次就有几行生效。新口径下它们的 key 无法从原始 key 推出（默认 key 取决于当时的正文）。
- **(iv) 无损**：不受影响。

### 3.2 怎么找出来

库里只存解析后的 key（1.2），所以：

- **能从库直接看出的**：key 里没有 `:` 的行是显式 key（或 pivot）写的；默认 key 都以 `<类别>:` 开头，skill 行以 `patterns:skill:` 开头。这一步能圈出「显式 key 组」，但分不出 (i)(ii)(iv)，更找不到 (iii)。
- **要靠对话记录重建台账的**：agent 调用 `store_memory` / `store_case` / `store_workflow_pattern` / `promote_memory` 时的参数（scope、category、canonicalKey 原文、时间、正文前缀）留在各客户端的对话记录里。逐条算「旧口径 key」和「方案 A key」，就能把每一组分成 (i)(ii)(iv)，并把 (iii) 的行按正文和时间对上。具体做法见第 7 节 R2、R3。

**第一步必须只读**：先跑第 7 节的 R1–R5，产出报告，不写库。报告确认规模之后再谈写。

### 3.3 要不要重算 id：两种做法

| | M1 搬家（重算 id） | M2 原地认领（id 不变） |
|---|---|---|
| 做法 | 把受影响行复制到 `deterministicId(scope, 新 key)`，旧 id 删除或归档。 | id 不动，只把行（及其历史行）`metadata.canonicalKey` 从旧 key 改成新 key，并记一笔迁移来源。写入路径加一条兜底：有损分支在新 id 上没找到行时，再按 `deterministicId(scope, 旧口径 key)` 直查一次，**只有那一行存的 key 等于新 key 才认作修订目标**。旧口径 key 可由原始 key 直接算出（就是今天的 `normalizeCanonicalKey`），不需要映射表。 |
| 连带 | 按记忆 id 引用的地方都要跟着改：trigger 侧表（`trigger-store.ts` 以 `memory_id` 为键）、KG 三元组的来源 id、belief 历史行的 `supersededBy`、冲突记录的 `existing.memoryId`、pin 索引副本、`derived-from:<id>` 标签、`dependsOn`、召回台账和审计日志。漏一处就是悬空指针。 | 引用一处不动。代价是写入路径永久多一次按 id 直查（只在有损分支，不加 `list` 扫描），以及第 3.4 节的 key 核对。 |
| 推荐 | 不推荐，除非 R4 显示受影响 id 几乎没有外部引用。 | 推荐。 |

M2 需要配一条写入守卫：确定性 id 上的活跃 durable 行，存的 key 与本次 key **不同**时，不原位替换，改开冲突（新 reason，例如 `deterministic_id_held_by_other_key`）。原因：认领后 `deterministicId(s, "c")` 上坐的是 key 为 `c:hcedb…` 的 C++ 行；之后有人写字面量 `c`，按现行代码（`capture-engine.ts:852-881`）会把它原位替换掉。守卫把这种情形变成冲突，留给人裁决。在认领之前，旧行存的 key 就是 `c`，字面量 `c` 的写入照旧是同 key 修订，这一点无法区分，接受。

### 3.4 被取代链（supersedes / supersededBy）怎么保持

- **(i) 认领**：链形不变（历史行都指向同一个 id，id 没变）。只改活跃行和它整条历史链上每一行的 `canonicalKey` 字段。历史行也要改，因为 `revision-guard.ts:48-62` 的 forget 保护、`findCanonicalMatches` 的「历史行带同 key」注释（`capture-engine.ts:601-604`）都按 key 认同一条记忆。
- **(ii) 拆分**：设活跃行 C 当前版本属于 R_last，链上另有属于 R_other 的版本。
  1. C 认领给 R_last 的新 key（同 (i)）。
  2. 为每个 R_other 在 `deterministicId(scope, R_other 的新 key)` 插入一条新的活跃行 N，内容取 R_other 最后一个版本的历史行（正文、向量、类别、重要度），`evolution.supersedes` 指向 R_other 的上一个版本。
  3. R_other 的各历史行：`supersededBy` 改指 N，`canonicalKey` 改成 R_other 的新 key，`supersedes` 只在 R_other 自己的版本之间串。
  4. C 的链：`supersedes` 跳过 R_other 的版本，只串 R_last 的版本。
  5. 原来那条「R_other 最后版本」的历史行保留为历史行，加 `restoredAs: N.id` 便于追溯，不删。
- **(iii)**：不认领（新 key 推不出旧 id，兜底查找用不上）。可选人工处理：在新 id 上插入一条取自最新版本的行，其余同原始 key 的旧行软下架（`evolution.status = "archived"` + 迁移标记，不删）。是否做、做哪些，由清单决定。

### 3.5 执行、中断与恢复

照 `memory-reconcile.ts` 的做法（文件头 `:17-20`）：

- 整轮持锁：写锁，以及 dream 合并锁、GC 锁（忙就跳过本轮，不抢活着的持有者），避免规划到提交之间有别的批处理拿旧判断写入。MCP 写入不持这几把锁，由提交时逐行核对兜住：核对行的 key、版本号、正文指纹与规划时相同才写，否则跳过并记入报告。
- 每批写库前先落一条意图日志（要动哪些 id、改前值），写库后再落改后值。
- 所有操作幂等：认领时 key 已是新 key 就跳过；拆分插入的 id 是确定的，已存在且正文相同就跳过，存在但正文不同就停下报告。
- 中断后：读日志，「有意图、无改后值」的条目逐行核对当前状态是改前、改后还是第三种；前两种按幂等规则续跑或跳过，第三种停下交人。
- 只看计划模式（`--dry-run`）：只产出计划和报告，不拿锁、不写库，跑完核对表的 `_versions` 不变（仓库里已有这种核对的先例，见 `kg-contradiction-cli.test.ts`）。

### 3.6 回滚

- **数据回滚**：按日志逐条把字段写回改前值；拆分插入的新行只在「插入后没被改过」（正文指纹与版本号仍是插入时的）时删除，否则停下交人（同 memory-reconcile 撤销插入时的核对）。
- **代码回滚**：顺序必须是先撤数据、再回退代码。如果只回退代码：旧代码按旧口径算出旧 id，认领过的行存的 key 是新 key，`findCanonicalMatches` 对不上，但 `writeDurableEntry` 的确定性 id 分支会照旧原位替换它（`:852-881` 不核对 key）——行为回到今天的撞车状态；而上线期间有损写入新建在新 id 上的行，在旧代码下无人可达。
- 为了能找出上线后新建的有损行，建议有损分支在 metadata 里额外记一笔原始 key（字段名留给 CC 定，例如 `canonicalKeyInput`）。显式 key 进 metadata 之前已经过 `withoutSecretCanonicalKey`（`capture-engine.ts:234-243`），带密钥的 key 根本不会走到这里。

### 3.7 上线顺序

1. **阶段 0（只读）**：跑第 7 节 R1–R7，出报告。
2. **阶段 1（代码）**：上线方案 A 的解析函数、四个写入口与 `explicitKey`、revision-guard、doctor 一起换；加 M2 的兜底查找和 key 核对守卫；有损分支记原始 key；回执在「旧口径 id 上有一条未认领的活跃行」时提示一句（类似 `otherScopeWarning`），告诉调用方这次另存了、那一行是什么。从此新写入不再撞；旧行不动。
3. **阶段 2（逐组、经批准）**：按清单对 (i)(ii) 做认领与拆分，(iii) 按清单人工处理。
4. pivot-distill 的 1449 行是否同步换（见 1.1 表最后一行）单独决定；不换的话 pivot 池里的同类撞车会继续。

## 4. 已经撞过的行

**能不能认出来**：

- 有对话记录台账时能确认：R3 把每个 (ii) 组的整条链按时间和正文对到原始 key，哪个版本属于谁一目了然。
- 没有台账时只能列「疑似」：key 无冒号的组里，链上相邻版本正文差异大、主题不同（例如向量相似度低于某个阈值）的，可能是两个主人；但同一主题的正常大改写也会长这样，分不清。

**自动恢复还是出清单**：只出清单给人看，不自动恢复。理由：

1. 台账可能不全（某些客户端的对话记录不在本机、已被清理，或经 HTTP 接口写入没有对话记录），归属错一次就把一条记忆恢复到错误的 key 上，而恢复出的活跃行会立刻进召回。
2. 被错误取代之后，用户可能已经按「这条丢了」重新写过别的 key，自动恢复会制造重复。
3. 规模很可能很小（要等 R2 确认），人工过一遍成本低。

清单每组给：scope、旧 key、涉及的原始 key 及签名、链上每个版本（时间、正文前 80 字、属于哪个原始 key、依据）、建议动作（认领 / 拆分 / 不动 / 软下架）。批准的条目走第 3.5 节的日志化迁移。

## 5. 测试计划

### 5.1 解析函数（纯函数，新文件）

- 背景每一例：`C++`≠`C#`，`方案①`≠`方案②`，`food:すし`≠`food:ラーメン`，`Ｈｏｍｅ`==`Home`==`home`，`ふるさと` 得到非空、稳定的 key。
- 同一原始 key 的大小写、首尾空白、分隔符变体结果相同：`C++`/`c++`/` C++ `；`food:すし`/`food すし`。
- 无损 key 与改前逐字相同：一张由改前代码实跑录下的对照表（ASCII、汉字、各种分隔符、`豈` 这类兼容区汉字），与 `canonical-key-hash-suffix.test.ts:61-88` 同样的写法。
- 幂等：对表里每个输入，`resolve(resolve(x)) === resolve(x)`；含哈希 key 原样传回。
- 组合与分解两种 `naïve` 结果相同。
- 有损长 key（120 字、末尾是四字节字符）：结果 ≤120，不留半个代理对。
- `normalizeCanonicalKey` 本身输出不变（指纹、聚类键、pivot-distill 依赖它）。

### 5.2 写入路径（临时目录真实 LanceDB，沿用 `write-revision-key-normalization.test.ts` 的夹具）

- 把 PR #59 钉住的两条 `it.failing`（同文件 `:143`、`:155`）改成普通 `it`：`food:すし`/`food:ラーメン` 两条都生效；`ふるさと` 第二次写入 `updated`、只一条生效。
- `C++`/`C#` 在 preferences、events、cases 各写一次：两条都生效、id 不同。
- `方案①`/`方案②` 同上。
- `Ｈｏｍｅ` 先写、`Home` 再写：同一行修订。
- 有损 key 同 key 异文，在 preferences、events、cases、profile 各连写三次：id 不变、版本号递增、新版唯一生效、旧版都是 superseded 历史行（与 `:64-99` 同样的断言）。
- 回执里的 key 原样传回再写：修订同一行，不新增。
- 有损 key 的目标行被挤出扫描窗口（1000+ 条更新的行）：仍按 id 命中、原位修订（照 `preference-same-key-revision.test.ts:565` 的做法）。
- M2 兜底：库里预置旧口径行（id = `deterministicId(s, "c")`，key = `c`），写 `C++`：新建一行，旧行逐字不变，回执带提示。
- M2 认领：预置行 key 已改成 `c:hcedb…`、id 仍是旧口径 id，写 `C++` 异文：原位修订这一行；挤出扫描窗口后同样成立。
- M2 守卫：认领后的行坐在旧口径 id 上，写字面量 `c`：进冲突，那一行逐字不变。
- revision-guard：`C++` 在 scope A、B 各写一次会警告；B 里只有旧口径 `c` 行时，A 写 `C++` 不警告。
- doctor：seed 用 `C++`，库里是方案 A 写入的行，不报缺失。
- 调用次数：`preference-same-key-revision.test.ts:447-470` 那组「扫描 1 次」的用例照旧通过，兜底查找只用 `getById`，不加 `list`。

### 5.3 迁移脚本

- `--dry-run` 跑完表 `_versions` 不变。
- (i) 认领、(ii) 拆分各一组夹具：链形逐字段核对（第 3.4 节的每一条指针）。
- 在意图日志落下之后、写库之前杀掉进程，重跑结果与一次跑完相同。
- 撤销后与迁移前逐行一致；拆分插入的行被人改过时撤销停下。

### 5.4 回归底线

现有同 key 修订用例必须全部照旧通过，不改断言。我按主题认出的文件（CC 请核对是否有遗漏）：

- `write-revision-key-normalization.test.ts`（除那两条 `it.failing` 外的全部，尤其 `:64-99` 四种写法、`:166-184` events 同 key）
- `preference-same-key-revision.test.ts`
- `same-key-write-scope.test.ts`
- `canonical-key-hash-suffix.test.ts`
- `belief-history.test.ts`、`store-update-belief-archive-cross-process.test.ts`
- `pivot-apply.test.ts`、`revision-guard.test.ts`

外加全量 `bun test` 通过、`tsc --noEmit` 0 错，基线数只增不减。

## 6. 推荐、理由、最不确定的三点

**推荐**：方案 A（有损才附短哈希，全角折半角）+ M2 原地认领迁移，分阶段上线（3.7）。已撞的行只出清单、人批后再动。

理由：

1. 对今天无损的 key 逐字不变，四种 `Home City` 写法和所有同 key 修订用例不受影响，大部分既有行的 key 和 id 一个都不动。
2. 与 #48 给默认 key 加的 `:h` 后缀同一套机制和长度规则，复用 `appendKeyHash`，不引入新的 key 形状。
3. 调用方不用改；只要解析对自身输出幂等，照回执重存仍是同一行。
4. M2 不改 id，避开了按记忆 id 引用的一长串地方；代价（一次额外的按 id 查找、一条 key 核对守卫）都在写入路径内部，可测。
5. C 和 D 都把「静默覆盖」换成另一种用户看不见的失败（报错让 agent 自行改 key、或者第二条不入库），B 改动面最大且仍需哈希兜底。

**最不确定的三点**：

1. **分隔符集合 S 怎么划。** `@`、`&`、`%`、`/`、`()` 算分隔符还是有意义的字符，直接决定有多少既有 key 会换 key、哪些现行的「同 key」会被拆开（例如有人一直用 `x@y` 和 `x y` 指同一条）。初稿是凭直觉划的，要看 R5 的真实分布再定。
2. **对话记录台账够不够全。** 迁移和已撞行的认定都靠它。经 HTTP 接口、别的客户端或已被清理的对话写入的行，台账里没有，这部分只能列「疑似」。能覆盖多少比例，我判断不了。
3. **默认 key 的同类撞车（0.1 节）要不要一起处理。** 它不在本单范围，但两条路共用归一口径，若只修显式 key，默认 key 那边 `C++`/`C#` 的正文照样撞；若一起修，默认 key 的口径变化会波及大量既有行，迁移面比显式 key 大得多。这需要 CC 和用户决定是否另开一单。

## 7. 需要 CC 在本机跑的只读检查

全部只读：打开库只用 `list` / `getById` / 查询；跑前跑后各记一次 memories 表（以及冲突、trigger、KG 表）的 `_versions`，核对没变。脚本放仓库外或 `scripts/` 的草稿分支，不进 main。

| # | 跑什么 | 看什么 |
|---|---|---|
| R1 | 列出全部行（含历史行和已归档行），取 `metadata.canonicalKey`，筛出不含 `:` 的；按 (scope, key) 分组，统计活跃行数、superseded 历史行数、链上不同正文数。 | 显式 key 组的总数；有历史行的组有多少（只有这些可能撞过）。 |
| R2 | 扫本机各客户端的对话记录（Claude Code 的会话 jsonl 及其他在 `config.json` 里配置过的来源），抽出对 `store_memory` / `store_case` / `store_workflow_pattern` / `promote_memory` 的工具调用参数：scope、category、canonicalKey 原文、时间、正文前 80 字。对每个原始 key 分别算现行 `normalizeCanonicalKey` 和方案 A（用本文 2.2 的定义写个临时实现）。 | 原始 key 里有损的有多少；按 (scope, 旧 key) 分组后，组内不同签名 ≥2 的就是确认撞过的组；旧口径为空串的有多少（第 3.1 节 (iii)）。 |
| R3 | 对 R2 确认撞过的每组：从 `deterministicId(scope, 旧 key)` 读活跃行，沿 `supersedes` 走完整条链，每个版本按时间和正文前缀对到 R2 的调用。 | 第 4 节清单的原材料：每个版本属于哪个原始 key，有没有对不上的版本。 |
| R4 | 对 R1/R3 圈出的 id：数 trigger 侧表里该 `memory_id` 的行数、KG 三元组里以它为来源的条数、冲突记录里 `existing.memoryId` 等于它的条数、库里带 `derived-from:<它>` 标签或 `dependsOn` 指向它的行数。 | 判断 M1（搬家）是否可行：外部引用多就只能走 M2。 |
| R5 | 对 R2 得到的全部不同原始 key，分别按两种分隔符集合（初稿 S，以及把 `@ & % / ()` 也算分隔符的宽版）算是否有损。 | 两种划法各会让多少既有原始 key 换 key；有没有调用方在用 `x@y` / `x y` 这类写法指同一条。用来定第 6 节不确定点 1。 |
| R6 | 查 pivot 蒸馏的报告或候选文件里是否留着模型给的原始 key（`pivot-distill.ts:1447` 之前那个 `item.key`）。 | pivot 池里的撞车能否同样用台账认出；决定 3.7 第 4 步。 |
| R7 | 在全部行的 key 里找匹配 `:h[0-9a-f]{16}$` 的，按开头是否为类别名分组；另外对 R1 外的默认 key 行，按 (scope, key) 分组数「组内活跃行或历史行有两种以上正文」的组。 | 前者确认方案 A 的哈希 key 形状目前在库里没有占用（2.2 末尾的理论重叠）；后者给 0.1 节默认 key 同类撞车估个规模。 |

## 附：本文读过的文件

`src/memory-boundaries.ts`、`src/capture-engine.ts`、`src/store.ts`（`deterministicId`）、`src/belief-history.ts`、`src/conflict-engine.ts`、`src/conflict-advisor.ts`、`src/revision-guard.ts`、`src/doctor.ts`、`src/cli.ts`（memory-seeds 一段）、`src/mcp-tools-core.ts`（store_memory 一段）、`src/mcp-tools-advanced.ts`（canonicalKey 入参与回执）、`src/store-receipts.ts`、`src/checkpoint-mirror.ts`（key 一段）、`src/skill-engine.ts`（key 一段）、`src/pivot-apply.ts`、`src/memory-schema.ts` 与 `src/schema-utils.ts`（key 长度上限）、`src/audit-log.ts`、`src/memory-reconcile.ts`（文件头与日志部分）、`scripts/pivot-distill.ts`（1440–1460、2250–2270 行）、`src/__tests__/write-revision-key-normalization.test.ts`、`src/__tests__/canonical-key-hash-suffix.test.ts`（用例目录）、`src/__tests__/preference-same-key-revision.test.ts` 与 `src/__tests__/same-key-write-scope.test.ts`（用例目录）、`CHANGELOG.md`（#48 一条）、PR #59 的说明。
