# 复跑和判读 / Reproduction and interpretation

本次在 Windows x64 使用 Node 24.18.1、npm 12.0.2、Python 3.9.13、Playwright 1.60.0 与无头 Chromium。以下成功运行退出均为 0。观察性测试断言的是当前行为，复现缺陷也可为绿。 / Successful local runs exited 0. These are characterization checks. A passing observation may document a defect.

## 基线与命令 / Setup and commands

从仓库根用 PowerShell。以下 `tmp/a177` 为已创建的隔离基线。复用时核对 HEAD 和 src，初次重建时才执行创建及安装。要求见 [开发指南](../../development.md)。目录名可通过 AUDIT_READER 和 AUDIT_VIEW 替换。 / Use PowerShell at the checkout root. Reuse the detached baseline after verifying HEAD and src. Create and install only for a fresh setup. Follow the development guide.

```powershell
git ls-remote origin refs/heads/v0.3.0-development
git fetch --no-tags --no-write-fetch-head origin c45e0317da1e9bd37e26f941028cb629eef801ec
git worktree add --detach 'tmp/a177' c45e0317da1e9bd37e26f941028cb629eef801ec
git -C tmp/a177 rev-parse HEAD
Push-Location tmp/a177
npm ci --strict-allow-scripts --registry=https://registry.npmjs.org/ --no-audit --no-fund
npm install-scripts ls --json
Pop-Location
```

[发布探针](../../../scripts/audit-codex-0177-releases.js) 只需 tags、commit 和 tree。源码比较另需 blob。使用已有 .upstream/codex，补取缺失 tag。完整 archive 连接中断且 codeload 超时。改为独立对象库按 SHA 分批取四目录所有稳定版及终点改变的 Rust 文件。将未变更文件从本地基线源码补齐，依据 `git ls-tree -r` 对 `blob <长度>\0<字节>` 校验，5,151 + 1,281 = 6,432 个终点 Rust 文件通过。可在对象齐全的副本直接复查。 / Tags, commits and trees suffice for the release probe. For content review, batched Git objects and verified unchanged source replaced failed bulk downloads. All 6,432 candidate Rust blobs matched their tree entries.

```powershell
git ls-remote --tags https://github.com/openai/codex.git 'refs/tags/rust-v0.17[2-7].[0-9]' 'refs/tags/rust-v0.17[2-7].[0-9]^{}'
node scripts/audit-codex-0177-releases.js
git -C .upstream/codex diff --no-renames rust-v0.172.0 rust-v0.177.4 -- codex-rs/protocol/src codex-rs/history/src codex-rs/rollout/src codex-rs/thread-store/src
git -C .upstream/codex log --oneline rust-v0.172.0..rust-v0.177.4
```

本机部分克隆可仅在该命令会话设 `$env:GIT_ALTERNATE_OBJECT_DIRECTORIES=(Resolve-Path 'tmp/a177-objects/objects').Path`。若 Git 报属主差异，仅按实际已核实路径使用命令级 safe.directory，未改全局设置。 / On this partial clone, use the local object directory above for the content diff. Ownership exceptions were per command.

## 自然样本 / Natural evidence

[扫描器](../../../scripts/audit-codex-0177-corpus.js) · [身份校验 / Identity checks](../../../scripts/audit-codex-0177-identity.js) · [读取核验](../../../scripts/audit-codex-0177-witness.js) · [结果](corpus.md)。自然样本命令仅在有效用户身份下、获授权时执行。无自定义扫描根参数。`witness` 是合成自检，`reader` 先自检、再全扫描、再选样核验。`scan` 用于定时输入补查。 / Run the real inventory only with authorization under the effective user's identity. The witness mode is synthetic. The reader mode preflights, scans independently, then checks selected files.

```powershell
node scripts/audit-codex-0177-corpus.js check
node scripts/audit-codex-0177-corpus.js witness
node --test scripts/audit-codex-0177-corpus.check.js
node scripts/audit-codex-0177-corpus.js inventory
node scripts/audit-codex-0177-corpus.js reader
node scripts/audit-codex-0177-corpus.js scan
```

初盘曾因目录别名跳过两根，规范化有效 home 后复查。初稿把 latest_token_usage_record 按嵌套路径取值，经 wire 校正到 payload 直属字段并重跑。旧扫描器仅复用静态白名单，其 cell witness 会复制文件，不用于本次自然样本。 / Root alias mismatch and checkpoint nesting were corrected before the recorded passes. Only static vocabulary is reused from the old scanner. Its file-copying cell witness is excluded.

[静默扫描回归](../../../scripts/audit-codex-0177-corpus.check.js)在合成临时目录启动真实 worker。已有 24 项覆盖读取完整性、回合区间、重复等待、调用 ID、参数、回执和环境身份等。本轮先加入 5 组回归，覆盖跨回合孤立回执、无效 MCP 注册、线程冲突、Guardian 归属及模型、命令调用 ID 别名。5 组在修订前均失败，修订后全部通过。复扫期间又补了 2 组先失败再通过的测试，分别核对子会话续写和单头文件的采样归属。独立复审后，第 8 组先复现再验证没有回合开始记录时的早到孤立回执。 / [Quiet worker tests](../../../scripts/audit-codex-0177-corpus.check.js) run in synthetic homes. The original 24 cover scan completeness, turn epochs, repeated waits, call IDs, arguments, receipts and environment identity. Five new groups cover foreign-turn orphan receipts, invalid MCP registrations, conflicting thread stamps, Guardian owners and models, and command call ID aliases. All five failed before the revision and passed afterward. Two further groups failed during the rescan and passed after correcting child continuation and single-header sampling attribution. Following independent review, the eighth new group reproduced and then verified the fix for early orphan receipts in fragments without turn markers.

**文件完整性。** 保留成功读到的物理行及字段命中。首行读取不完整、文件发生变化、未读到 EOF、跳过物理行或超过候选上限时，记录 `incomplete`，不把该文件用于全文件唯一性、跨线程响应关联或 reader 抽样。等待链在最后的候选筛选结束后才计入。单行上限 32 MiB，每文件上限 4 GiB、250,000 行和 8,192 条候选。字段遍历的数组上限不影响直接读取的身份字段。 / **File completeness.** Retain physical observations and field hits. An incomplete header, file change, failed EOF, skipped row or candidate overflow marks the file `incomplete` and excludes it from file-wide uniqueness checks, cross-thread response joins and reader selection. Publish wait chains only after final candidate selection. Limits are 32 MiB per line and 4 GiB, 250,000 lines and 8,192 candidates per file. The nested-array traversal limit does not affect direct identity fields.

**调用与环境身份。** 竞争记录、回执以及 Protocol 中失败或被拒命令的关联记录查找都兼容 `call_id` 与 `callId`。同一行的两个值相斥时，两个 ID 都不能用该行证明归属。动态传输只有明确、一致地标记另一回合时才不参与本回合竞争。`environmentId` 与 `environment_id` 在扫描阶段统一计算注册前缀。两个字段均缺失或为 null 时按普通注册处理。相互冲突、非字符串、空白或超长的环境值记入 `mcp.invalidScope`，不计入严格配对。 / **Call and environment identity.** Competition, receipt and peer checks for failed or declined commands in Protocol recognize both call ID spellings. A conflicting row cannot establish ownership for either ID. Only explicit, consistent evidence of another turn exempts a dynamic transport peer. The scanner resolves both environment spellings into one registration prefix. Missing or null scope is ordinary. Conflicting, non-string, blank and oversized values count as `mcp.invalidScope` and cannot establish a strict match.

MCP 核验复用固定 reader 的 [回合区间](https://github.com/Yijia-Zhou/session-analyzer/blob/c45e0317da1e9bd37e26f941028cb629eef801ec/src/codex-turn-items.js#L135-L155)、[请求顺序与标记](https://github.com/Yijia-Zhou/session-analyzer/blob/c45e0317da1e9bd37e26f941028cb629eef801ec/src/codex-turn-items.js#L446-L457)和[回执身份](https://github.com/Yijia-Zhou/session-analyzer/blob/c45e0317da1e9bd37e26f941028cb629eef801ec/src/codex-turn-items.js#L319-L325)判断。扫描器在图片替换前对 JSON 值按对象键排序、保留数组顺序，在内存中比较摘要。请求参数文本和完成项所在整行各限 65,536 个 UTF-16 码元。缺少参数、超限、无法序列化、非有限数、负零及非安全整数不作为严格配对依据。只在文件内保留摘要，传给核验步骤的是比较结果。 / MCP checks reuse the pinned reader's turn epochs, request ordering, turn stamps and receipt identity. Before image replacement the scanner compares in-memory digests of JSON values with sorted object keys and ordered arrays. Each request argument string and physical terminal line is limited to 65,536 UTF-16 code units. Missing, oversized or unserializable arguments, nonfinite numbers, negative zero and unsafe integers cannot corroborate a split. Only the comparison result is kept for the witness.

MCP 请求名称和完成项的 `server`、`tool` 均须为非空白字符串，按原值比较。严格配对要求完成事件的 `thread_id` 等于首头线程。请求、完成事件、内部条目和回执的显式线程标记均不得冲突。 / The MCP request name and terminal `server` and `tool` must be nonblank strings, compared as recorded. A strict match requires the completion envelope’s `thread_id` to match the first header. All explicit thread stamps on the request, completion, nested item and receipt must agree.

**严格 MCP 身份。** [0.172.0](https://github.com/openai/codex/blob/3d86e43b075adeba2193ec5c22ac92f55afd82e6/codex-rs/core/src/mcp_tool_call.rs#L1260-L1264) 和 [0.177.4](https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/core/src/mcp_tool_call.rs#L1284-L1288) 均把调用 ID 写入 `item.id`。[请求](https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/protocol/src/models.rs#L1224-L1249)和[回执](https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/protocol/src/models.rs#L1275-L1295)各自的响应项 `id` 与 `call_id` 含义不同。固定 [reader](https://github.com/Yijia-Zhou/session-analyzer/blob/c45e0317da1e9bd37e26f941028cb629eef801ec/src/codex-source.js#L212-L228) 选取首个字符串调用 ID，回合只读取 `payload.turn_id`。核验同时检查请求、完成事件、内部条目和回执中的 `call_id` / `callId`，所有显式值都须与 `item.id` 一致。 / **Strict MCP identity.** Both endpoint writers put the call ID in `item.id`. Request and receipt response-item IDs are separate. The pinned reader selects the first string call ID and reads only `payload.turn_id` for the positional turn. The witness also checks both recorded call ID spellings on the request, completion envelope, typed item and receipt against `item.id`.

请求的透传 `turn_id` 和[完成事件的 `turn_id`](https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/protocol/src/protocol.rs#L2238-L2241) 必须为相同的非空白字符串。上述各处及透传字段中的 `turn_id` / `turnId` 只要有值就须相符。可选回合字段缺省、null 或[空字符串](https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/protocol/src/models.rs#L1613-L1618) 表示未标记。非字符串值不能通过转型或 reader 归一化取得资格。导入别名不能补足缺少的必需标记。 / The request’s passthrough `turn_id` and the completion envelope’s `turn_id` must be equal nonblank strings. Check both turn spellings on those records, the typed item, receipt and passthrough metadata. Missing, null and empty optional turn stamps are absent. Reject other non-string values before normalization can hide them. Imported aliases cannot replace a required stamp.

等待链仍要求文件内请求和回执 ID 唯一。回合开始、完成、中断或明确的定位回合变化会清除旧 cell 归属，其他回合的动态传输和同回合引导不清除。即使找不到请求，明确标记为其他回合的迟到回执也不改变当前 cell 归属。片段缺少回合位置且尚无归属时，先保留孤立回执的回合戳，等首个有效 exec 配对确定回合再判断。同回合或无标记的孤立回执仍会造成歧义。首轮绑定使用无前缀十进制，历史拼写原样保留。带代次编号两端都要求规范十进制，代次为 2 至 u64 最大值，本地编号为 1 至 u64 最大值减一。见[执行边界](../../design-docs/code-mode-operations.md#L212)。 / Wait chains still require file-wide call and receipt uniqueness. Starts, completions, aborts and explicit positional turn changes expire pending owners. Non-positional dynamic transport and same-turn steering leave them intact. A late receipt stamped for another turn cannot displace a pending owner even when its request is missing. If a fragment has no positional turn or pending owner yet, retain orphan stamps until the first valid exec pair establishes the turn. Same-turn and unstamped orphans still create ambiguity. Preserve historical unprefixed decimal spellings. At both ends qualified IDs require canonical decimal components, with generation from 2 through the u64 maximum and local counter from 1 through that maximum minus one.

**Guardian。** `samplingIds`、`reviewIds` 和 `both` 按响应 ID 统计覆盖，保留归属或模型不明的记录。跨线程同模型要求两侧首头身份明确且不同，采样记录须显式确认本线程。其他线程标记不得冲突，模型须为相同的非空白字符串。`sameModelAndUsage` 还要求用量对象深度相等。 / **Guardian.** Response ID coverage includes ambiguous records. A cross-thread model match requires two distinct, known first-header owners and an explicit sampling thread consistent with its header. Conflicting thread stamps disqualify the match. Both models must be equal nonblank strings. `sameModelAndUsage` additionally requires deeply equal usage objects.

**归属与历史投影。** 只有一个会话头时，采样行的显式线程与首头一致且没有相斥标记，就能核实响应归属。无需据此声明父历史已经重建。原生 writer [记录采样线程](https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/core/src/state/session.rs#L262-L302)，[复制上下文时过滤采样和审查响应](https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/core/src/agent/history.rs#L286-L299)。 / **Attribution and history projection.** A sampling row explicitly agreeing with the sole session header and free of conflicting stamps identifies its response owner independently of parent history reconstruction. The pinned writer records the sampling thread and filters usage records and raw completions from copied model context.

遇到嵌入父头时，[子会话继承边界](https://github.com/Yijia-Zhou/session-analyzer/blob/c45e0317da1e9bd37e26f941028cb629eef801ec/src/codex-forks.js#L85-L107)须在文件读完后确认。核对分页模式、父子与 fork 身份、第二行父头、边界序号及全文件从零开始的连续序号。边界前的继承行不计入子会话，边界起的本地记录可以计入。边界无效或后续出现相斥头时，受影响记录只计覆盖。 / For an embedded parent header, validate the pinned subagent boundary at EOF. Require paginated history, consistent child, parent and fork IDs, an embedded parent header on line two, a valid start ordinal and contiguous ordinals from zero throughout the file. Exclude the inherited prefix. Local rows starting at the boundary qualify. An invalid boundary or subsequent conflicting header limits affected rows to coverage.

本轮先用修订前脚本执行一次 `reader` 作为 `control`，再用相同固定 reader 执行修订后的 `inventory`、`reader` 和 `scan`。各份 JSON 去掉 `structure` 表后保存到 [rescan.json](rescan.json)。只保留受控标签和非负整数。核验器比较排除本轮文件后的首行分层、完整扫描、全部特征命中、跨线程汇总和抽样核验结果。保留[12 月 20 日完整性对照](rescan-2026-12-20-integrity.json)和[12 月 19 日对照](rescan-2026-12-19.json)。 / Run the pre-fix scripts in `reader` mode for `control`, then run the updated inventory, reader and scan against the same pinned reader. The saved rescan omits the large `structure` tables and contains only controlled labels and nonnegative integers. Compare non-self headers, scan totals, all feature hits, cross-thread aggregates and sampled results. The December 20 integrity comparison and December 19 comparison are preserved separately.

本轮对照脚本的 SHA-256 为 `166b2ee8b4472730870df97ff912b389ed553f2aff17a8a99bd9c35c8b166672`（corpus）及 `8180243db90f24992b3c38f6b908c7b1c0df41914a10f4d804d69332e56dd811`（witness）。直接重跑上方命令只生成修订后的三份结果。 / These SHA-256 values identify the ownership control’s corpus and witness scripts respectively. The commands above reproduce only the three current passes.

12 月 20 日完整性修订的对照脚本的 SHA-256 为 `3e8f7297c6f0a2d63b151050128dd18545bd80e52e4e3348cecacd4927fa400c`（corpus）及 `dd58e634788edfc252a891429579b717a2c56ab64b70b2be112d906eb93edfca`（witness）。 / These SHA-256 values identify the December 20 integrity control's corpus and witness scripts respectively.

12 月 19 日对照脚本的 SHA-256 为 `b35a887160ba330fbdcde534f94d58cfb16b85386ffd6dbd8ab2961cbe39acba`（corpus）及 `66ecbeff8b1b61857c10538af744f7d1539420adbf63c47e22c419c8ccc3e153`（witness）。 / These SHA-256 values identify the December 19 control's corpus and witness scripts respectively.

2026-12-20 归属复核（`a88f191`）通过 32 项扫描回归、固定 reader 的 10 项子会话继承与分叉测试、54 个合成读取用例、8 个 Chromium 对照、11 个 Git 标签的离线探针和保存结果核验。31 项存储及 Code Mode 测试沿用 12 月 19 日记录。下文原生 writer 矩阵和 41 文件大套件的计数沿用原调查。 / The December 20 ownership revision (`a88f191`) passed 32 scanner tests, ten pinned subagent and fork tests, 54 synthetic reader cases, eight Chromium checks, the offline probe of eleven Git tags and saved-result verification. The 31 storage and Code Mode tests are from December 19. The native writer matrix and 41-file suite below retain the original run's counts.

**归属复核的独立审阅。** 以 `9c00f866` 工作树中的修订前审计脚本为对照。复审范围为扫描器、身份校验、读取核验和扫描回归。该次 Git blob 前缀依次为 `f3dd82b0`、`997a866e`、`feecb903`、`70135f1d`。复审者以静态检查和合成输入复核，补修的孤立回执边界通过 72 种组合。自然语料及保存结果由主流程另行核验。未运行完整 CI。 / **Independent review of the ownership revision.** The comparison used the pre-revision audit scripts in the `9c00f866` working tree. The blob prefixes above identify the scanner, identity checks, witness and scanner tests in order. Static review and synthetic probes included 72 combinations for the revised orphan-receipt handling. Natural scans and saved-result verification ran separately. Full CI was not run.

```powershell
Push-Location tmp/a177
node --test test/codex-real-0160-fork.test.js test/codex-subagent-prefix.test.js
Pop-Location
```

### 2026-12-20 · PR #158 身份复查 / Identity recheck

对照为 `a88f191` 的脚本，reader 仍固定在 `c45e0317`。新版与对照各执行 `reader`，另用新版独立盘点和扫描。每次发现 2,248 个文件，排除本轮及直接子线程的 10 个文件。2,238 个文件的 1,215,215 行均完整读至 EOF。非排除组首头分层、完整扫描统计、140 类命中、结构统计、跨线程汇总及 16 类抽样结果逐项一致。普通 MCP 仍有 31 组严格拆分，其中 12 组明确失败。可比字段与上次保存结果一致，保留原 `rescan.json`。未保存逐行身份。 / The control used the scripts at `a88f191`. Both reader runs used `c45e0317`, with a separate updated inventory and scan. Each pass found 2,248 files and excluded ten current or direct-child files. All 1,215,215 rows in 2,238 files reached EOF. Non-self headers, scan statistics, 140 feature categories, structure tables, cross-thread aggregates and 16 sampled categories matched across comparable runs. The 31 strict ordinary MCP splits included 12 failures. Comparable fields matched the previous snapshot, so the original `rescan.json` is retained. Row identities were not saved.

使用 `local` 合成输入和静默 worker，四组冲突或无效身份在修订前误计为严格拆分和失败，正常对照通过。复查另覆盖可选的空回合标记。修订后 37 项扫描回归、665 项固定 reader 聚焦测试、54 个合成读取用例、8 项 Chromium 对照、11 个标签的离线探针和保存结果核验通过。原生 writer 沿用原调查的两个端点。实际写入或导入这些冲突的路径尚未证实。 / Four groups of conflicting or invalid identities in the synthetic `local` fixture produced false strict splits and failures through the quiet worker before the revision. Positive controls passed. The recheck also covers empty optional turn stamps. All 37 scanner tests, 665 focused tests on the pinned reader, 54 synthetic cases, eight browser checks, the offline probe of eleven tags and saved evidence verification passed. Native writer evidence remains limited to the original two endpoints. Real-world production or import of these conflicts is unverified.

```powershell
Push-Location tmp/a177
node --test --test-concurrency=1 test/codex-0155-0160-turn-items.test.js test/codex-tool-lifecycle-contract.test.js
Pop-Location
```

## 固定原生写入 / Pinned native writer

[writer](../../../scripts/audit-codex-0177-writer.js) · [46 组 / 46 runs](writer.json) · [关系驱动](../../../scripts/audit-codex-0177-relations.py) · [0.172.0](relations-0.172.0.txt) · [0.177.4](relations-0.177.4.txt)

`$old` 指向本地解包的 0.172.0，SHA-512 对照 npm 包的 dist.integrity。`$new` 指向既有 npm 0.177.4 原生可执行文件。若本机位置不同，改为对应绝对路径。探针在隔离环境运行 --version 并拒绝错版。额外下载过慢，确认上述两份可用后停止本轮冗余下载。 / Use exact native executables. The older tarball matched npm integrity. The installed candidate and both runtime version strings were checked. A redundant download was stopped.

```powershell
$old=(Get-ChildItem tmp/a177-bin/base -Filter codex.exe -Recurse | Select-Object -First 1).FullName
$new=(Get-ChildItem -LiteralPath (Join-Path (Split-Path (Get-Command codex).Source) 'node_modules/@openai/codex') -Filter codex.exe -Recurse | Select-Object -First 1).FullName
node scripts/audit-codex-0177-writer.js --matrix $old $new
node scripts/audit-codex-0177-writer.js $new 0.177.4 paginated mcpPlugin
node scripts/audit-codex-0177-writer.js $new 0.177.4 paginated automationRepeat
node scripts/audit-codex-0177-writer.js $new 0.177.4 paginated guardianIncomplete
node scripts/audit-codex-0177-writer.js $new 0.177.4 paginated v3mail
& 'D:\environment\anaconda3\python.exe' -B scripts/audit-codex-0177-relations.py $old 0.172.0
& 'D:\environment\anaconda3\python.exe' -B scripts/audit-codex-0177-relations.py $new 0.177.4
```

每例使用全新 home、项目、精简环境、回环 Responses SSE、只读项目策略、关闭分析和反馈。MCP 只启动探针自带 stdio fixture。插件案例仅向临时 home 写入合成的插件 manifest 和同一 stdio 配置。审批样本只提出无副作用的 echo，请求由模拟用户或审查方拒绝。无真实密钥、个人插件、付费请求或全局安装。早期 Windows 清理返回 EPERM，改为核对绝对路径后逐层清理。应用退出后重新启动验证 compact 恢复。 / Isolated homes and projects use a loopback provider and synthetic stdio MCP. Approval cases reject a harmless echo. No personal credentials, plugins or paid requests are used. Windows cleanup was verified after the initial errors. Compaction recovery uses a new server process.

| 入口 / Case | 预期与实测 / Expected and observed |
|---|---|
| `mcp`、`mcpPlugin` | 每例 17 次，14 失败、3 成功。每个 arg0–8 的原始请求均完全保存。ASCII、多字节和 JSON 转义各测 262143 / 262144 / 262145 字节。旧版全部保留，新 Paginated 仅每组最后一项为 null。普通注册两模式漏掉 14 个失败，Legacy 显示 success，Paginated 显示 completed。带环境插件旧版 14/14、新 Legacy 14/14、新 Paginated 11/14。 / All nine requests survived. Only the third encoded size in each group became null. Scoped native failure recognition fell from 14 to 11. |
| `err`、`result` | 用 100 字节错误校准 RPC 包装增加 86 字节。65449/65450/65451 形成 65535/65536/65537，旧版原长，新版 65535/65536/65536，只有越界项出现截断标记。额外 65537 字节输入在 Legacy 仍为 65623。result 编码大小 65535/65536/65537，两端均为 65535/65536/65536。`sizes` 依次是合成调用名、参数字节或 null、状态、结果字节、错误字节、标记。 / Calibrated wrapper overhead is 86 bytes. The marker appears only above the inclusive bound. Result limits predate this interval. |
| `automation`、`automationRepeat` | 一轮一次输入，旧版 1/0/1，新版两模式 2/0/2。不同 ID，中间有 world_state。相同上下文第二次只新增 typed，合计 3/0/3。 / One delivery doubled. The next identical delivery added only its typed row. |
| `v2`、`v3`、`v3mail`、`v2mail` | 实际模型目录选择版本。V3 外停的空回执与 interrupted 分离，V2 的三引用合并。两端控制均可索引父子。V3 空闲 worker 被唤醒，显式汇报再自停，worker 3 次模型请求，V2 对照 1 次。发送方报告 Main 可查。接收方保留 input_text 头和 encrypted_content，正文搜索 0/0/0。 / Controlled catalogs selected the runtime. V3 wake caused three worker requests versus one in V2. Receiver search excludes the opaque body. |
| `v3fail`、`v3close`、`v3settings*` | 不存在目标、未注册工具、环境参数关闭、tier 不可用分别有受控输出。三个协调失败误标 success。开启能力并在目录声明 flex 后，空环境列表与 tier 快照落盘，子会话可读。 / Rejections are distinguished from an accepted child with explicit tier and environment settings. |
| `guardian`、`guardianIncomplete` | 新版父级记录 1，旧版 0。父采样 28+28，审查另 28。新版 reviewer 与父级旁证同响应 ID。incomplete=true 时审查 count 的 last/total 是 0/28，旁证有实际 usage。父缓存观察两条，Guardian 行贡献 0。 / Parent totals stay at 56. Reviewer usage is separate, including an incomplete response. |
| `compact`、`steer` | 压缩、进程重启、resume 后累计 28/56/84，中间 checkpoint 56。三次采样可有五次 count 观察，包含重复和压缩后估值。自动压缩时投递 steer，旧请求命中序列 FFFT、新 FFT，均在 checkpoint 后落两条镜像，Main 1。 / Five observations for three samples. A queued steer moves earlier in the request sequence, with one visible input. |
| `code`、`codeSilent`、`codeWait`、`codeError`、`dynamic` | 有 schema 的声明为对象，普通未设声明从缺键变 null。内层完成项有文本与显式状态。脚本主动输出结构时外层才可见该值，silent 仅 typed 有正文。wait 令 exec/等待四行归一，另有内层工具。失败时 Paginated 内层 failed，Legacy 缺此 typed 证据。 / Schema, actual call and script output have independent evidence. A nested terminal and the outer operation count separately. |
| `declineReview`、`decline`、`guardian` | 人工模拟拒绝在新版 Paginated 有 CommandExecution.declined，旧版和 Legacy 没有。Never 策略前置拦截与 Guardian 拒绝在本例只留文字，Main completed 不能证明命令运行。 / Manual review can yield a typed decline. Early rejection is distinguishable in the controlled experiment only. |
| `relations` | 复用固定基线 0172 writer 与 relations 断言。两端各 9 文件、8 会话，四表示全部接纳，TUI 旁聊引导 0/1/1、普通附属对照 1/0/1，撤回提示 Main 0，内联音频标题 1/0/2。直接文件 ID 两模式被拒，Legacy attached RPC -32600。TUI 引导为注入，重索引没有证明 sessions 对象复用。 / The prior writer and assertions ran unchanged through a wrapper. Side bootstrap was imported. Reindex here does not prove object reuse. |

## 合成读取与门禁 / Synthetic reader and gates

[reader](../../../scripts/audit-codex-0177-reader.js) · [54 例 / 54 cases](reader.json) · [Chromium 探针](../../../scripts/audit-codex-0177-browser.js) · [测试文件与输出摘要 / Files and checks](checks.json)

```powershell
node scripts/audit-codex-0177-reader.js
node scripts/audit-codex-0177-reader.js full over smallNull overDuplicate overConflict
node scripts/audit-codex-0177-reader.js local legacy flat autoDouble autoCross stop v2 usage
$tests=(Get-Content -Encoding UTF8 -Raw docs/research/codex-0177/checks.json | ConvertFrom-Json).focused.files
Push-Location tmp/a177
node --test --test-concurrency=2 @tests
Pop-Location
```

以独立归档构建，保留原工作区和独立基线的已跟踪资产。首次执行创建目录，已有副本直接从构建命令复跑。 / Build only in a disposable archive beneath the pinned dependency tree. Skip archive creation on reuse.

```powershell
git archive '--output=tmp/a177-view.tar' c45e0317da1e9bd37e26f941028cb629eef801ec
New-Item -ItemType Directory 'tmp/a177/tmp/view'
tar -xf tmp/a177-view.tar -C tmp/a177/tmp/view
Push-Location tmp/a177/tmp/view
node scripts/build-client.js
node scripts/build-client.js --check
Pop-Location
node --test scripts/audit-codex-0177-browser.js
```

**验证强度。** 41 个聚焦文件 1,187 通过，无跳过。Chromium 8/8。初次导航用例错误假设委派子级在附属线程组。核对 UI 后按侧栏展开子级，再从子级返回父级通过。原生 writer 直接送常驻 reader，完整四路径使用最小合成输入。每例都对比未紧凑、compact、冷物化、带 previousIndex 的热读取。热路径要求 reusedFileCount=1、同 revision 两次读取引用相等、materializer 一次且 hits=1。逐条核对原始解析结果、唯一逻辑归属、Detail、搜索、七种折叠规则，16 例通过回环 History CLI 实际查找及分页读回。 / All 1,187 focused tests and eight browser checks passed. The corrected navigation fixture uses the delegated child sidebar. Native writer output goes through the resident reader. Minimized fixtures exercise four paths, including a verified session cache hit. Sixteen scenarios exercise CLI search and paged reads.

- `full` 与 `over` 的唯一差异为完成项参数。固定请求、回合、ID、注册、失败和输出。终态独有标记命中从 Main/Protocol/Raw 1/0/1 变为 0/1/1。Main 引用从请求、终态、输出变为请求和输出。失败标记留在 Protocol Detail。叙事 expanded→collapsed，debug expanded→hidden。CLI 读回同层标记。普通回执标记仍在 Main。如真实回执也复制同一错误原文，文本可能仍可搜到，失败归属依旧缺失。 / One-variable comparison changes only terminal arguments. The unique terminal marker moves to Protocol. Repeated receipt text can still match in Main.
- `null` 仍配对，`missingArgs` 也会配对，`smallNull` 和 `overExact` 不配。`overDuplicate` 两项 incomplete，`overConflict` 采纳另一个同 ID 完整成功项。争议负对照参见 [验收](next.md)。`stop_agent` 在 getTimeline 主层查名称为 1，History 字面查询为 0，--tool 为 1，Raw 为 1。V2 interrupt_agent 也有工具过滤与文本查询差异。[搜索投影](https://github.com/Yijia-Zhou/session-analyzer/blob/c45e0317da1e9bd37e26f941028cb629eef801ec/src/codex-logical.js#L598-L610) 和 [CLI 匹配](https://github.com/Yijia-Zhou/session-analyzer/blob/c45e0317da1e9bd37e26f941028cb629eef801ec/src/history-service.js#L478-L486) 分开判读。 / Legitimate null and missing fields differ. Disputed candidates need negative tests. Exact tool filtering works even when literal CLI text misses a tool name.
- `autoId` 合并，`autoDouble` 不合并。`autoDifferent`、`autoCross`、`autoMultiple` 保留不同正文、不同回合与重复来源。`usage` 仅第 4 行产生缓存观察，`lateGuard` 不打断活动操作。`client` 明确验证原生父根。`attachments` 转录不进入三个搜索层，图片元数据可搜。`unknown` 0/2/2。 / Mirror ID, ordered attribution, media and unknown-family controls are recorded separately.
- `recovery` 的 `g2:13` 同代等待合并第 3–6 行。`otherCell` 用合法的 `g3:13` 等待另一代的 `g2:13`，保留第 3–4、5–6 行两个事件。旧样本 `g1:13` 仅验证非法 ID 拒绝，现单独断言。改正后 54 例的保存摘要均未变化。 / A matching `g2:13` wait keeps lines 3–6 together. The valid `g3:13` control separates lines 3–4 and 5–6. Invalid `g1:13` rejection has a separate assertion. All 54 synthetic result summaries remained identical after the correction.

未运行完整 CI、全量 Node/浏览器、安装包发布门禁、上游 Rust 单测、真实账户和付费服务。没有实际控制远程 executor、真实 TUI 交互、异常断电、语音服务、host 重连或迁移整库。未在浏览器打开自然样本。 / Full CI, release gates, upstream Rust tests, live services, remote executors, real TUI, crash recovery, audio services, host reconnect and database migration remain untested. Browser data was synthetic.
## 交付核对 / Saved result checks

0.176 的命名空间补测覆盖 `goalOriginal`、`goalNamespace`、`goalForeign`、`permissionOriginal`、`permissionNamespace`。get_goal 的原生两种名称均为 goal.active，MCP 同名为 other_tool_call。request_permissions 两种写法均返回普通 completed，未从回执推断授权。两组标记均能用 History Main 读回。 / Goal and permission namespace controls preserve existing behavior. A scoped MCP namesake did not become a goal. The two new namespaced cases were read through the CLI.

[结果核验器](../../../scripts/audit-codex-0177-verify.js) 检查保存的分母、代表性断言、本地引用和聚合输出类型。`--sources` 还检查已备齐的两端源码和 Analyzer 引用行号，离线副本路径见上。不会读取任何真实会话。另复跑 0172 的四个合成对照，均退出 0。祖先探针在两种 builder 中接纳三种子线程。未完成的活动副本产生 `CODEX_ROLLOUT_STORAGE_INVALID`，缺当前指针时有 `CODEX_CURRENT_ROLLOUT_UNAVAILABLE` 和 `CODEX_HISTORY_HEAD_INFERRED`，均保留归档截点。 / The verifier checks saved denominators, links, representative observations and aggregate types. The sources option checks line ranges. Four prior synthetic controls also passed. Archived prefixes remained readable with explicit invalid-sibling and inferred-head diagnostics.

```powershell
node scripts/audit-codex-0177-verify.js --sources
Push-Location tmp/a177
node scripts/audit-codex-0172-corpus.check.js
node scripts/audit-codex-0172-ancestor.js
node scripts/audit-codex-0172-operations.js
node scripts/audit-codex-0172-messages.js
Pop-Location
```
