# 自然语料与读者核验 / Natural corpus and reader checks

2026-12-20 · [本轮复扫 / Current rescan](rescan.json) · [同日完整性对照 / Earlier integrity check](rescan-2026-12-20-integrity.json) · [12 月 19 日快照 / December 19 snapshot](rescan-2026-12-19.json) · [复跑 / Reproduction](checks.md)

**在 9 个线程中，12 个有明确失败证据的普通 MCP 调用在 Main 只显示为 `completed`。** 这批记录的请求带普通命名空间，完成项没有环境字段。环境限定且因超限写入 null 的新形态没有自然命中。 / **Twelve confirmed failures across nine threads appeared as completed in Main.** They used ordinary namespaced requests and unscoped terminals. No natural scoped overflow-null case was observed.

## 2026-12-20 归属复核 / Ownership checks

有效用户的两个目录，reader 固定在 `c45e0317da1e9bd37e26f941028cb629eef801ec`。修订前对照发现 2,245 个文件，排除当前线程及直接子线程相关文件 7 个。修订后的首行盘点、独立 scan 和 reader 各发现 2,247 个，排除 9 个。首行检查期间变化的文件均在排除组。四次均余 2,238 个文件、2,230 个不同的首头线程身份。 / The effective user’s two roots yielded 2,245 files in the control and 2,247 in each final pass. Excluding seven and then nine files for the current thread and direct children left 2,238 files and 2,230 distinct first-header identities throughout. All changes during header checks were in the excluded group.

| 存储 / Storage | 完整读至 EOF 的文件 / Files at EOF | 有效物理行 / Valid rows | 解码字节 / Decoded bytes |
|---|---:|---:|---:|
| Zstd | 2,129 | 1,156,980 | 6,090,839,804 |
| Plain | 109 | 58,235 | 217,536,692 |
| 合计 / Total | 2,238 | 1,215,215 | 6,308,376,496 |

完整扫描逐帧核验，未见截断、读取失败、无效行、文件变化或文件及候选上限。嵌套数组仍只看前 128 项，11 个文件的 12 行触及此限。两种定时输入标记及带环境 MCP 的 null 参数均未命中。零命中仅限上述读取范围和判定条件。未确认旧语料中存在拼接帧或截断帧。 / Full frame validation found no truncation, read errors, invalid rows, changed files or file/candidate caps. Twelve rows in eleven files reached the 128-element array bound. Neither scheduled-input marker nor a scoped MCP null argument was observed within these bounds. The historical prevalence of concatenated or truncated frames is unknown.

**等待链。** 109 个线程有 1,824 条带合法代次的 wait，其中 1,706 条形成同回合、有序、请求和回执唯一的链，包含 55 个线程中 399 条等待同一 pending cell 的重复 wait。仅在同一回合区间内沿用原 exec，回合开始、完成、中断或明确的回合身份变化均关闭旧归属。回执和 wait 参数两端都校验代次和本地计数，未见非法的代次编号。 / Of 1,824 generation-qualified waits across 109 threads, 1,706 formed unique ordered same-turn chains. These included 399 repeated waits across 55 threads. Turn starts, completions, aborts and explicit positional turn changes expire the previous exec owner. Both receipts and wait arguments passed the generation and local counter checks within the observed scope.

**抽样核验。** 218 个文件入选，216 个进入 reader，2 个独立归档未进入活动索引。70 个线程读到 1,115 条带代次的 wait，332 条继承，783 条自有有序链均与原 exec 同属一个操作。其中 153 条为重复等待，全部核验通过。普通 MCP 在 11 个线程有 31 组严格配对拆分，9 个线程中 12 组有明确失败证据。22 组来自较旧首头版本，9 组版本未定。 / The reader indexed 216 of 218 selected files. Two standalone archives remained outside its active index. Of 1,115 generation waits in 70 threads, 332 were inherited. All 783 owned ordered chains shared the original exec owner, including all 153 repeated waits. Ordinary MCP had 31 strict splits in 11 threads, including 12 failures in nine threads. Twenty-two splits had older first-header versions and nine had unknown versions.

**严格配对条件。** 同一线程内的 function 请求、typed 完成项和唯一的 function 回执必须有序且在同一回合区间。请求名和完成项的服务名、工具名必须是非空白字符串且注册相符。完成事件须显式确认本线程，三方及内部条目的线程标记均不得冲突。请求和完成项须显式记录相同的非空白回合 ID，回执有名称、命名空间或回合标记时也须相符。参数在图片替换前按物理 JSON 值核对。超出核验边界或存在冲突时不计为严格拆分。只有请求和输出同属已完成的 Main 事件、完成项独留 Protocol，且没有其他同 ID 竞争记录时，才计入上述 31 组。 / **Strict splits.** The function request, typed completion and sole function output must be ordered within one thread and one turn epoch. The request name, terminal server and tool must be nonblank strings with matching registration. The completion envelope must identify the local thread. Explicit thread stamps across all three records and the nested item must agree. Request and completion must explicitly agree on a nonblank turn ID. Any recorded receipt name, namespace or turn must agree. Compare physical JSON values before image replacement. Exclude conflicts and unverifiable arguments. A split requires a completed Main pair and a separate Protocol terminal with no competing peer.

**Guardian 和命令。** 73,906 个采样响应 ID 与 599 个审查响应 ID 共有 574 个。这 574 个均有可核实的不同线程归属、相同的明确模型和相等的用量对象。按响应 ID 计数，不推断父历史已经重建，也不把两侧用量相加。抽样中留在 Protocol 的 43 个失败命令和 1 个被拒命令，按两种调用 ID 拼写均未找到关联记录。 / **Guardian and commands.** Of 73,906 sampling IDs and 599 review IDs, 574 occurred on both sides. All 574 had distinct verified owners, matching explicit models and equal usage objects. This response ID comparison neither establishes reconstructed parent history nor adds usage across threads. No call peer was found under either spelling for the 43 failed and one declined command in the Protocol sample.

**本轮同批库存对照。** 修订前的 `control` 与修订后的 `reader` 和 `scan` 在非本轮首头分层、完整扫描统计、特征命中和跨线程汇总上均一致。两次 reader 的抽样结果汇总一致。没有文件因扫描不完整被排除，未命中孤立回执、无效 MCP 注册或环境身份、无法确认归属的采样或审查记录。没有保存逐行身份，汇总相同不能证明逐条相同。 / **Current control.** The pre-fix control and both new passes agreed on non-self header strata, scan totals, feature hits and cross-thread aggregates. Both sampled reader aggregates matched. There were no incomplete scans, orphan receipts, invalid MCP registrations or scopes, or sampling or review records with an unverified owner. Matching totals do not establish row identity.

**证据边界。** 已合成复现截断的 Zstd 尾帧、超长重复回执、同回合 `callId` 竞争以及 `environment_id` 缺少注册摘要等反例。固定版本的 [rollout 策略](https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/rollout/src/policy.rs#L188-L243)过滤动态传输事件，[typed MCP](https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/protocol/src/items.rs#L485-L494)原生写出 `environmentId`。本轮涵盖导入形态，实际产生路径尚未证实。 / **Evidence boundary.** Synthetic cases reproduce a truncated Zstd tail, an oversized duplicate receipt, a same-turn `callId` competitor and a missing registration digest for `environment_id`. The pinned writer filters dynamic transport events and uses `environmentId` on typed MCP items. The audit covers imported shapes. Their actual occurrence remains unverified.

本轮另已合成复现旧回合的孤立 pending 回执（包括仅有回合戳的片段）、缺失或非字符串注册字段、显式线程冲突、无法确认归属或模型的 Guardian 记录，以及仅用 `callId` 的命令关联记录。实际产生路径尚未证实，未确认这些组合由固定 writer 写出或出现在真实导入中。 / The additional synthetic cases cover a late orphan pending receipt in both marked turns and stamp-only fragments, missing or non-string registration fields, contradictory thread stamps, unknown Guardian owners or models, and command peers using only `callId`. Production of these combinations by the pinned writer or real imports remains unverified.

## 2026-12-19 等待链对照 / December 19 wait comparison

[12 月 19 日快照](rescan-2026-12-19.json)中，修订前脚本的 `control` 与当时的 `reader` 的非本轮首头分层、扫描行数、解码字节、跨线程汇总和抽样读取汇总均相同。全部特征计数中只有两项变化。含历史十进制编号在内的 `wait.sameTurn` 从 7,539 增至 7,583，`wait.unmatched` 从 800 降至 756。两类合计 8,339 条，覆盖 6,515 条十进制等待和 1,824 条带代次等待。`wait.sameTurn` 表示找到同回合 pending 归属，不保证该 wait 已有唯一回执。严格 MCP 拆分与失败数、带代次的有序链和重复链数量均未变。 / **Previous control.** The pre-fix control and current reader agreed on non-self header strata, rows, decoded bytes, cross-thread totals and sampled reader aggregates. Only two feature counts changed. Across 6,515 decimal and 1,824 generation-qualified waits, same-turn pending matches rose from 7,539 to 7,583 and unmatched waits fell from 800 to 756. A pending match does not guarantee a unique wait receipt. Strict MCP splits, confirmed failures, generation-qualified ordered chains and repeated chains had unchanged counts.

此前的 2,229 文件复扫使用了不同库存。该轮没有保存逐行身份，不能把净变化解释为具体纠正了 44 条记录，也不能从汇总相同推断配对逐条相同。所报告的边界问题已合成复现，实际产生路径尚未证实。 / The earlier 2,229-file rescan covered different inventory. No row identities were retained. A net change of 44 does not identify 44 corrected rows, and equal totals do not prove identical pairings. The edge cases were reproduced synthetically. Their occurrence in actual writer output remains unverified.

## 2026-12-15 历史快照 / Historical snapshot

[初盘 / Inventory](inventory.json) · [当时的扫描与读取 / Original scan and reader](corpus.json)

下文保留当时的观测值。旧扫描器未核验所有压缩帧、会漏选重复等待，且允许 MCP 双方同时缺失回合标记。下文 EOF、零命中与候选数仅描述旧扫描器的输出。完整性判断使用上面的复扫结果。 / The following observations preserve the original run. Its scanner could miss compressed frames and repeated waits and admit two missing turn stamps. Historical EOF, zero hits and candidate counts reflect that scanner's output. Use the corrected run above for coverage.

### 覆盖 / Coverage

在当前用户有效 home（未设 `CODEX_HOME`）限定的两个目录中，独立首行盘点与最终复盘各 2,186 个文件。最终 1,678,175,112 物理字节中，按当前线程和直接父关系隔离 2 个本轮相关文件，首行复查变化 1 个也在其中。其余 2,184 个文件共 2,177 个不同首行线程身份。下表为固定前缀，所有行均成功解析。 / The two permitted directories under the effective user home contained 2,186 files on both inventories. Of 1,678,175,112 physical bytes, two audit-related files were isolated by current or immediate parent identity, including the only changed header-scan file. The remaining prefixes had 2,177 distinct first-header thread identities. Every scanned row parsed.

| 首行组 / Header group | 文件 / Files | 物理行 / Rows | 解码字节 / Decoded bytes |
|---|---:|---:|---:|
| <0.172 正式数字格式 / older numeric | 1,454 | 840,506 | 4,262,166,587 |
| 0.172.0 | 298 | 147,616 | 518,230,067 |
| 0.173–0.177.4 正式标签 / target tags | 107 | 41,230 | 155,308,343 |
| 更新的可识别数字版本 / later numeric | 0 | 0 | 0 |
| 归属未定，含非标准版本 / unknown incl. qualified builds | 325 | 151,665 | 1,242,601,225 |
| 合计 / Total | 2,184 | 1,181,017 | 6,178,306,222 |

- 目标首行是 0.174.0 × 60、0.177.1 × 33、0.177.4 × 14。均为 Paginated。来源为 CLI 462、VSCode 59、exec 3、spawn 879、review 280、其他子代理 501。首行仅是分层标签。156 个文件还有外来会话头，3 个 0.172.0 首行文件含带环境的完成项。续写、继承、迁移都可能改变形态。没有逐行版本证明。 / All headers were Paginated. Target counts and source mix are as listed. A further 156 files contained foreign headers. Three baseline-header files had scoped completions. Appends, inheritance and migration prevent per-row version inference.
- 活动 2,165 文件 / 1,177,725 行，归档 19 / 3,292。Zstd 2,089 / 1,139,850，plain 95 / 41,167。按物理大小上界 64 KiB、256 KiB、1 MiB、8 MiB、32 MiB、以上依次 309、1,029、584、235、23、4 文件。359 行超过 1 MiB，其中 1 行超过 8 MiB。 / Active, archived, compression and exclusive size strata are listed above. Of 359 rows above 1 MiB, one exceeded 8 MiB.
- `headers` 与 `scans` 的复合键为版本组、目录、压缩、来源、模式、物理大小桶。`structure` 分组记录族、相邻转移、大小、字段类型、文件命中。字段缺省可由同族总行数减去该白名单字段各类型数，`other` 是合并桶，不适用减法。`hits` 按特征列出文件、首行线程和物理行。同一行同一 field 只记一次，关系计数按相应载体逐项记。 / Keys combine header band, area, compression, source, mode and size. Per-family typed payload counts distinguish null from missing by subtraction for named fields only. Unknown keys collapse into one bucket. File and thread counts are per feature. Relations count carriers, not independent incidents.

### 分母与实际影响 / Denominators and impact

| 检查 / Check | 文件 / 线程 / 物理行 (files / threads / rows) | 可判定与异常 / Judged and observed |
|---|---|---|
| 普通 typed MCP / unscoped | 134 / 134 / 4,350 | 44 单线程文件的 997 项中，680 无直接请求，52 异名，57 平铺名已关联，208 同名同注册。31 组通过强核验，全部拆开，12 组实际漏示失败。 / Of 997 read, 31 passed strict corroboration and all split. Twelve lost failure status. The flat-name control joined 57. |
| 带环境 / scoped | 104 / 104 / 264 | 264 个参数均为对象。无直接请求 253，其他 11 组同 ID 请求无环境摘要。reader 读 103 线程 255 项，244 Main、11 Protocol，其中失败 5。缺环境归属，未判为缺陷。超限 null 可判定 0。 / All objects. Of 255 read, 244 stood in Main and 11 lacked a digest on the peer, five with failure evidence. No verified overflow case. |
| Guardian | 18 / 17 / 171 | 全为 complete，159 条在 16 个线程实际核对，均有对应 start、可读 Protocol、无独立 cache 观察，异常 0。157 个不同响应 ID 在另一线程的用量记录有相同模型和用量。 / All complete. All 159 read had parent starts, Protocol evidence and no own cache observation. 157 distinct responses matched model and usage across threads. |
| `token_usage_record` | 1,232 / 1,225 / 69,646 | 有模型 6,626、缺 63,020。reader 核对 4,609 和 8,789 条均留 Protocol。缺字段不可据当前 turn 模型回填。 / All 13,398 checked rows remained Protocol. Missing model attribution stays unknown. |
| `token_count` 与 `compacted` | 2,096 / 2,089 / 170,781 · 344 / 342 / 769 | last 170,626，显式含推理 39,661。检查点 `payload.latest_token_usage_record` 缺 179、null 352、对象 238，其中 225 同文件有相同响应 ID。余 13 不足以判断丢失。读到 91 个压缩项中 10 继承、81 Protocol。 / Last usage and reasoning flags are separate. Checkpoints had 179 missing, 352 null, 238 present, 225 repeated locally. No missing-history inference for the other 13. |
| generation wait | 104 / 104 / 1,585 | 同回合顺序链候选 1,126。reader 的 796 个 wait 中，324 继承，472 条自有有序链均归同一操作，拆分 0。 / Of 796 waits read, 324 were inherited. All 472 owned ordered candidates shared an operation. |
| `send_message` 与 sidecar | 596 / 595 / 6,037 · 925 / 922 / 9,098 | reader 前者 1,584 中 153 继承，1,431 为协调操作。后者 2,375 均 Protocol。全扫 9,098 次紧邻 `response_item.agent_message`，仅证实相邻。无 V3 上下文或直接 stop 样本。 / 1,431 owned coordination calls, 153 inherited. All 2,375 checked sidecars remained Protocol. Adjacency alone cannot prove delivery. No observed V3 context or direct stop. |
| CommandExecution failed / declined | 879 / 874 / 8,981 · 2 / 2 / 2 | reader 分别 1,068、2。Main 1,025、1 全部状态相符，43、1 在 Protocol 且无同 ID 请求或回执，未确认为丢失。 / All 1,026 Main statuses agreed. The 44 Protocol items lacked matching request/output peers. |
| 目录、附件、边界 / catalogs, media, boundaries | fork 240 / 240 / 240，history_base 12 / 10 / 12，sideChat 1 / 1 / 1 | 7 个 spawn 参数含 tier，8 个 manifest 仅来自 1 个文件。未见 client_turn_id、动态目录替换、此次音频转录字段或截断哨兵。合成与受控证据另列。 / Seven tier requests, eight manifests in one file. No observed client turn ID, catalog replacement, new audio transcript fields or truncation sentinel in covered positions. |

**强核验条件。** 仅选稳定、单一首行身份、非 history_base 文件。三个非继承记录共用唯一 ID，按请求、完成、输出排序。请求名和 `mcp__server` 精确对应，参数 JSON 值一致，线程和显式请求 turn 一致，输出无相斥 stamp。Main 已拥有请求和输出，显示 completed，完成项独立在 Protocol。另要求失败项有 `isError=true` 或明确错误字符串。31 组来自 11 个线程（旧首行 22 组，版本未定 9 组），不能归为本轮新回归。比较采用 JS JSON 值，非任意精度数字证明。 / **Strict checks** require unique files and three ordered, non-inherited peers with matching names, arguments, explicit request turn and thread, no contrary output stamp, a Main completed pair and isolated terminal. Failures additionally require an explicit error. The 31 cases span 11 threads and older or uncertain headers. JS value comparison does not establish arbitrary-precision numeric equality.

**开放发现。** 同文件 50 个输出落在多输出 ID，24 个 MCP 完成项共用重复 ID，165 请求未见回执。按物理顺序的活跃回合与 2,114 个回执对应的请求标记不同，1,907 个回执的推定 turn 与请求不同。49 文件有 9,713 个 typed 行线程与首头不同。继承、缺失边界、重放和迟到均可造成这些现象。仅将它们作为争议测试输入。未命中白名单外的顶层族，未知协议保全用合成输入另验。 / **Open findings.** Multiple receipts, reused IDs, missing returns and different turn or thread observations are candidates. Inheritance, incomplete boundaries, replay and late arrival can explain them. No unknown top-level family was seen. Synthetic unknowns exercise preservation.

### 方法与限制 / Method and limitations

- 先运行虚构敏感值、未知键名、命名空间、畸形 JSON、坏 Zstd、追加、超长行、无终止换行、主动断言失败和合成 reader。父进程丢弃并拒绝有输出的子进程，只接受受控标签与非负整数。身份、内容和关系查找仅驻内存。首行 1 MiB，解压窗口 128 MiB，每文件 4 GiB、250,000 行，每行 32 MiB，递归 6 层、数组前 128、目录深度 32。6 行触及数组上限，5 个文件。全扫描无读错、超长、截断、文件变动或候选上限。跳过链接、硬链接和规范路径不符项，实际跳过 0。 / Preflight covers fictional secrets, malformed and compressed input, bounded prefixes, quiet assertion failure and synthetic reader behavior. Worker output fails closed. Only aggregate integers cross the boundary. Six rows in five files hit the nested array cap. No whole-file skips, scan failures, changed prefixes, long lines or candidate overflows.
- 先读原始结构，后按目标组优先、同组小文件优先选样。一般每个特征目标 8 文件，环境 MCP、Guardian、declined、stop 上限 256，另取有唯一直接请求的普通 MCP。选中文件内一起检查其他特征，故可超过配额。25 文件未过 reader 初筛（含重复身份、链、超过 64 MiB 等），213 入选，211 读到，2 个独立归档文件未进活动索引。实读 47 plain、164 Zstd，目标、基线、旧版、未知为 48、4、54、105。 / Raw-first selection favors target headers and smaller files. Quotas of 8 or 256 drive selection, including direct MCP matches. Co-occurring features can exceed quota. Of 213 selected, 211 indexed and two standalone archives did not enter the active index.
- 真实 reader 使用固定基线构建的常驻索引，发现范围限定于单文件，屏蔽 session index、数据库，用原解码器直通流代替磁盘快照。此处未验证跨文件导航或缓存复用。合成四路径和受控 fork 另验。库存无全局原子快照，本轮自排除依赖当前身份及直接父关系。文件首头、字段和物理行不是独立用户或执行次数。 / The pinned resident reader sees one screened file at a time. Session index and database access are disabled and Zstd uses the native decoder without disk snapshots. Cross-file navigation and reuse rely on separate synthetic checks. The inventory is not atomic or representative of other users.

### 针对新发现的复扫 / Targeted follow-up

[补扫 / Follow-up](automation.json) 复读同规模 2,184 个非本轮前缀、1,181,017 行。`agent.automation_run` 的具名额外上下文和 typed 两个精确条件均为 0。未见超过参数二次解析限额的请求。1,096 文件、1,093 个不同首头线程有 10,881 条带 opaque part 的 agent_message。对这些字段不解密，不把搜索投影的零命中解释为物理内容缺失。 / The second pass covered the same volume. Neither exact scheduled-input shape was found. No request crossed the secondary argument parse cap. Opaque agent-message parts occurred on 10,881 rows. No decryption was attempted and absence from search does not imply missing physical data.
