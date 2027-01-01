# OpenCode compatibility maintenance / OpenCode 兼容维护

## Contract and ownership / 契约与职责

This maintenance tool feeds the common [schema update runbook](schema-update-runbook.md). Version **2.1.4** remains the probe's fixed baseline. The runtime reader recognizes the four layouts below after review. Ordinary PR tests use local fixtures. / 本维护工具向共用 schema 更新手册提供依据。探针的固定基线仍为 **2.1.4**。经过审查，运行时读取器识别下表中的四种布局。普通 PR 测试使用本地 fixture。

The executable reports its version; source evidence is read from the matching `vX.Y.Z` Git tag's commit, never from uncommitted checkout files. The accepted 2.1.4 tag must still resolve to the recorded SHA. Reports record the executable hash and source hashes separately: matching version labels are not reproducible-build authentication. / 可执行程序报告版本；源码依据来自对应 Git tag 的提交，不读取 checkout 中未提交的修改。已接纳 2.1.4 tag 必须仍指向记录的 SHA。报告分别记录二进制与源码摘要，版本标签一致不等于可复现构建认证。

## Evidence matrix / 证据矩阵

Local producer evidence on Linux x64 and Node 24.19.0 / Linux x64、Node 24.19.0 本地 producer 实测：

| Version / 版本 | Source commit / 源码提交 | Observed result / 实测结果 | Support / 支持 |
| --- | --- | --- | --- |
| 2.0.26 | `9b4ec5714d481559990db0a816d5dec19541a814` | Three passed, snapshot rejected, six unrun / 三项通过，快照拒绝，六项未运行 | Missing `project.time_archived` / 缺少该列 |
| 2.0.27 | `1f4d07a4a519185955ae8ab2ea3607805509e386` | Ten passed, same database schema as 2.1.4 / 十项通过，实库结构与 2.1.4 一致 | Inline / 内联 |
| 2.1.4 | `68bc26b7da1990ce10ffecfbc1e09eb13aa5d824` | Ten named checks passed; independent repeat produced equal source/schema/shape fingerprints / 十项具名检查通过，独立复跑源码／schema／形态摘要一致 | Existing accepted native profile / 既有已接纳原生 profile |
| 2.2.0 | `1097e2668b1e08ad63bdf0b1c4860b9bc01e420c` | Ten checks passed after admitting the inline message layout with `blob`/`blob_ref` and without `session_pending` / 适配含 `blob`／`blob_ref`、已移除 `session_pending` 的内联消息布局后，十项检查通过 | Blob-backed references / blob 附件引用 |
| 2.2.2 | `098aa7fd6e02b03d6fc410f0b052038c7d4c5e81` | Ten passed, local streamed reply stored inline / 十项通过，本地流式回复内联保存 | `session_part` table with inline fallback / 分表布局兼容内联 |
| 2.4.6 | `9f37636147b5426080bb14cac524cca7ca71f116` | Ten passed, local streamed reply stored in `session_part` / 十项通过，本地流式回复分表保存 | Split and inline / 分表与内联 |
| 2.5.1 | `d98c6c183c72d0f9aa66108721b2a27c04936df2` | Ten checks passed. Separate free-model runs verified split reasoning, tool calls/results and reply text, plus a PNG stored by reference / 十项检查通过。独立免费模型实测验证分表 reasoning、工具调用／结果、回复文本及按引用存储的 PNG | Split assistant parts and inline fallback / 分表助手片段及仍在原处的内联片段 |
| 2.6.4 | `a448ad5c1c124f63b3395a2099a9f19269282247` | Ten passed, 37 `session_v2` columns / 十项通过，会话表 37 列 | Split and inline / 分表与内联 |
| 2.6.5 | `224ee6e2b793f63aec5e52a31f3a96ae7349a738` | Ten passed, 38 `session_v2` columns including `doorbell` / 十项通过，会话表 38 列，含 `doorbell` | Split and inline with `doorbell` / 含 `doorbell` 的分表与内联 |
| 2.6.6 | `bd15a6c20e7fc1af357e209f5627f184e644c40c` | Ten passed, same measured schema as 2.6.5 / 十项通过，实测结构与 2.6.5 一致 | Split and inline with `doorbell` / 含 `doorbell` 的分表与内联 |
| 2.6.7 | `e78283a2217c8c7501c5b45a4687ab1781f8e8c2` | Ten passed after the reader fix, same measured schema as 2.6.5 / 读取器修复后十项通过，实测结构与 2.6.5 一致 | Split and inline with `doorbell` / 含 `doorbell` 的分表与内联 |
| 2.7.0 | `0bca64a044e2313bc4120aabb9b7eef995dcee1c` | Ten passed. [Upgrade, project and side thread checks](#opencode-270) / 十项通过，另见升级、项目与侧线程验证 | Existing `opencode-2.6.7` profile / 沿用 2.6.7 布局 |

On 2026-12-28 the reader at `d37b236` rejected a fresh 2.6.7 database at check four (`running-api-sql-snapshot`) with `OPENCODE_SCHEMA_UNSUPPORTED`. The [upstream migration](https://github.com/anomalyco/opencode/blob/e78283a2217c8c7501c5b45a4687ab1781f8e8c2/packages/core/src/database/migration/20261218030000_session_doorbell.ts) adds `doorbell INTEGER DEFAULT false NOT NULL` and backfills wake-up requests from `session_inbox`. Its partial index serves wake-ups. The message and part ordering indexes are unchanged. / 2026-12-28，`d37b236` 的读取器在 2.6.7 新建库的第四项检查（`running-api-sql-snapshot`）返回 `OPENCODE_SCHEMA_UNSUPPORTED`。上游迁移新增 `doorbell INTEGER DEFAULT false NOT NULL`，从 `session_inbox` 回填唤醒请求。新增的部分索引用于唤醒，消息与片段的排序索引未变。

For the 2.6.7 review we reran eleven releases with the fix on `d37b236` (runtime digest `0a89df1493c1`, probe digest `eb73e9823731`). Ten releases passed all ten checks. Only 2.0.26 still failed check four. The nine successful candidates report `review-required` against the fixed 2.1.4 baseline because source and migration hashes changed. Their sampled message shapes matched. / 审阅 2.6.7 时，在 `d37b236` 上应用修复后复跑十一个版本（运行代码摘要 `0a89df1493c1`，探针摘要 `eb73e9823731`）。十个版本各十项通过，仅 2.0.26 仍在第四项失败。通过行为检查的九个候选因源码和迁移摘要相对固定基线 2.1.4 发生变化，仍报告 `review-required`。采样消息形态一致。

A separate OpenCode 2.5.1 OpenRouter free-model run recorded four sessions, six outer `execute` calls and twelve foreground nested rows. It covered successful edits and reads, interrupted nested calls, a propagated error, a caught error, and an actual background completion. All seven corresponding script and completion Detail/Raw pairs were checked against SQLite. / 单独使用 OpenCode 2.5.1 和 OpenRouter 免费模型生成四个会话、六个外层 `execute` 及十二条前台嵌套记录，覆盖成功编辑和读取、嵌套中断、未捕获错误、已捕获错误及真实后台完成。脚本与完成通知对应的七组 Detail／Raw 均已对照 SQLite 核验。

| Area / 范围 | Evidence / 依据 | Boundary / 边界 |
| --- | --- | --- |
| Storage layout / 存储布局 | Real producer-created SQLite columns, keys and indexes; fixed SQL/projector/migration source hashes / 实际建库的列、键、索引及固定 SQL／projector／迁移源码摘要 | Fresh database in this probe. See the separate upgrade run below. / 本探针只测新建库，另见下文升级验证。 |
| Create, rename, metadata, delete / 创建、改名、metadata、删除 | Real HTTP handlers → producer → SQL → adapter snapshots / 真实 handler 写入，再由 SQL 与 adapter 快照核验 | Synthetic isolated project / 隔离合成项目 |
| Shell running → exited / shell 从运行到结束 | Real shell writer, fixed message ID, nonzero exit, ordered API/SQL equality / 真实 shell writer、固定消息 ID、非零退出及有序 API／SQL 比较 | No assistant/model execution / 不执行 assistant／模型 |
| Export filtering / export 过滤 | Running shell absent from export but present in SQL and captured Raw; completed export equals SQL / 运行中 shell 在 export 缺失、SQL 与 Raw 保留，完成后 export 与 SQL 相符 | Does not prove every interrupted assistant shape / 不证明所有中断 assistant 形态 |
| Message mapping / 消息映射 | Imported hand-authored user/assistant messages; actual importer persistence, Logical/Detail/Raw/search checks / 导入手写 user／assistant，核验真实 importer 落盘、呈现与搜索 | Import evidence is not a model-writer capture / 导入依据不等于模型 writer 采集 |
| Parent and fork / 父子与 fork | Child and fork relationships in SQL and the adapter. Project discovery and indexing agree on one root and four sessions / 核验 SQL 与适配器中的子会话及 fork 关系，项目发现与索引均得到同一根目录和四个会话 | Does not cover every inherited-context variant / 不覆盖所有继承上下文变体 |
| Snapshot preservation / 快照保留 | Same-ID completion and deletion keep an already captured revision readable / 同 ID 完成与删除后，已捕获版本仍可读 | Full budget/WAL/permission matrix stays in offline tests / 完整预算／WAL／权限矩阵仍由离线测试覆盖 |
| Other semantics / 其他语义 | [Existing fixture provenance](../../test/fixtures/opencode/README.md) and offline suites / 既有 fixture 来源与离线套件 | Model tools, retry, interruption and compaction producer probes remain gaps / 模型工具、重试、中断与 compaction producer 探针仍有缺口 |

<a id="opencode-270"></a>

## OpenCode 2.7.0 review / OpenCode 2.7.0 复核

Fresh 2.1.4, 2.6.7 and 2.7.0 databases passed all ten checks on Analyzer `5b79a36` (runtime `c531f9ea803e`, probe `eb73e9823731`). Exit codes were 0, 2 and 2. Both candidates differed from the fixed 2.1.4 baseline in source, migrations and schema. No sampled message shape changed. Compared with 2.6.7, the only new [migration](https://github.com/anomalyco/opencode/blob/0bca64a044e2313bc4120aabb9b7eef995dcee1c/packages/core/src/database/migration/20261228052453_tool_state.ts) added `tool_blob` and `tool_state`. All 34 existing tables matched on measured columns, keys and indexes. / 使用同一 Analyzer、运行代码及探针，2.1.4、2.6.7、2.7.0 新建库各十项通过，退出码依次为 0、2、2。两个候选的源码、迁移和结构均与固定基线 2.1.4 有差异，采样消息形态一致。相对 2.6.7，唯一新增的迁移创建了 `tool_blob` 和 `tool_state`。原有 34 张表的实测列、键及索引均未变。

Additional checks used disposable projects and loopback replies. / 以下补充验证使用临时项目和回环回复。

- Both **upgrade paths** below passed. The twelve-version replay ended with twelve shell commands, twelve imports, one inline reply and seven split replies. A separate run continued one session through 2.2.2 → 2.6.7 → 2.7.0. HTTP, SQLite and the indexed transcript agreed on the order of one inline and two split replies. We verified Detail and Raw and found each reply once in search. Held snapshots remained readable. / 下方两条**升级路径**均通过。十二版顺序升级最终保留十二条命令、十二组导入、一条内联回复及七条分表回复。另将同一会话从 2.2.2 续写到 2.6.7 和 2.7.0，一条内联和两条分表回复在 HTTP、SQLite 及索引中顺序一致，Detail 和 Raw 对照通过，搜索各命中一次。旧快照仍可读取。
- Reopening the database preserved the project IDs of all seven legacy sessions. [Resolving the local Git roots](https://github.com/anomalyco/opencode/blob/0bca64a044e2313bc4120aabb9b7eef995dcee1c/packages/core/src/session/projector.ts#L922-L974) moved four to normalized project IDs without changing timestamps or messages. Project, History and viewer API searches each returned the expected 15 matches and 69 exclusions across seven scopes. Six upstream [remote workspace](https://github.com/anomalyco/opencode/blob/0bca64a044e2313bc4120aabb9b7eef995dcee1c/packages/core/src/project.ts#L239-L307) tests passed with a simulated connector. Live remote workspaces remain untested. / 仅重开数据库时七个旧会话归属未变。解析 Git 根后其中四个改用规范化项目 ID，时间戳和消息未变。七个范围内，项目、History 和查看器 API 搜索均按预期命中 15 次、排除 69 次。上游六项远程测试使用模拟连接器通过，尚未连接真实远程工作区。
- With `OPENCODE_FLAGS=side_threads`, we exercised the experimental [side thread API](https://github.com/anomalyco/opencode/blob/0bca64a044e2313bc4120aabb9b7eef995dcee1c/packages/core/src/session/projector.ts#L228-L247) used by `/btw` before and after compaction. Before compaction the fork copied 3/3 messages. Afterwards it copied 8/11 starting at the retained message and remapped `keepID`, or 5/8 starting at the summary when `keepID` was absent. Ordinary forks copied all rows. Each run indexed all four sessions and verified fork links, scoped search, Detail and Raw. We did not operate the TUI. / 启用实验标志后，调用 `/btw` 对应的侧线程 API。压缩前复制 3/3 条消息。压缩后有 `keepID` 时自保留消息起复制 8/11 条并重映射 ID，无该字段时自摘要起复制 5/8 条。普通 fork 复制全部消息。两轮各索引四个会话，核对 fork 关系、检索范围、Detail 及 Raw。未操作 TUI。

## Running the probe / 运行探针

First use the repository's [supported development toolchain](../development.md). The producer probe currently runs on Linux only; this restriction does not narrow the product's separately tested platform matrix. / 首先使用仓库支持的开发工具链。Producer 探针当前仅在 Linux 执行，此限制不缩小产品独立测试的平台矩阵。

Install an exact producer into a disposable directory outside this checkout. The Linux x64 baseline package contains the executable directly, so installation scripts are unnecessary. Fetch the exact release tag into a separate source repository. / 将精确 producer 安装到 checkout 之外的临时目录；Linux x64 baseline 包直接含有可执行程序，无需安装脚本。将精确发布 tag 拉取到独立源码仓库。

```sh
npm install --prefix /tmp/oc-producer-2.1.4 --ignore-scripts --no-audit --no-fund --package-lock=false --registry=https://registry.npmjs.org/ @opencode/cli-linux-x64-baseline@2.1.4
git init /tmp/oc-source-2.1.4
git -C /tmp/oc-source-2.1.4 fetch --depth=1 https://github.com/anomalyco/opencode.git refs/tags/v2.1.4:refs/tags/v2.1.4
node scripts/opencode-compatibility.js --version 2.1.4 \
  --binary /tmp/oc-producer-2.1.4/node_modules/@opencode/cli-linux-x64-baseline/bin/opencode \
  --source-checkout /tmp/oc-source-2.1.4 --output /tmp/oc-baseline-report
```

Run the npm installation command from outside the checkout. Paths above are examples; each report directory must be new and its parent must exist. The probe never accepts a user database path. / npm 安装命令从 checkout 之外执行。上述路径仅为示例；每个报告目录必须是新目录且父目录已存在。探针不接受用户数据库路径。

For a candidate, install its exact version and fetch its corresponding tag, then supply `--baseline-report /tmp/oc-baseline-report/report.json`. Baseline and candidate must use the same Analyzer commit, actual runtime digest (`src/` plus package manifests), Node version, platform and exact probe digest. Repeating 2.1.4 with this option is a useful comparison self-check. The ordinary offline tests also inject changed source hashes, SQL layouts, message shapes, missing rows, bad cursors and incomplete evidence. / 候选版本需精确安装并拉取对应 tag，再提供 baseline-report 参数。两次运行须使用相同 Analyzer 提交、实际运行代码摘要（src/ 与包清单）、Node 版本、平台及精确探针摘要；以相同参数复跑 2.1.4 可自检比较稳定性。普通离线测试另注入源码、SQL、消息形态变化、缺行、异常游标与不完整依据。

## Disposable upgrade replay / 隔离升级复跑

The Linux-only [upgrade script](../../scripts/opencode-upgrade.js) takes increasing version and binary pairs. Install each exact platform package as above. The script checks its reported version and creates one private database per run. Only the OpenCode processes perform migrations. No existing database path, model credentials or external inference endpoint is needed. / [升级脚本](../../scripts/opencode-upgrade.js) 仅在 Linux 上运行。按上文安装各精确版本的平台包，再按版本递增传入版本号和二进制路径。脚本核对版本，每次运行新建一个私有库，只有 OpenCode 进程执行迁移。无需提供已有数据库路径、模型凭据或外部推理服务。

```bash
# Bash, using the installation prefixes above / 使用上文的安装前缀
replay_opencode_upgrade() {
  local v
  local args=()
  for v in "$@"; do
    args+=("$v" "/tmp/oc-producer-$v/node_modules/@opencode/cli-linux-x64-baseline/bin/opencode")
  done
  node scripts/opencode-upgrade.js "${args[@]}"
}
replay_opencode_upgrade 2.0.26 2.0.27 2.1.4 2.2.0 2.2.2 2.4.6 2.5.1 2.6.4 2.6.5 2.6.6 2.6.7
replay_opencode_upgrade 2.0.26 2.6.7
replay_opencode_upgrade 2.5.1 2.6.7
replay_opencode_upgrade 2.6.4 2.6.7
```

All four paths passed on 2026-12-28. Each step appends a shell command to the original session and imports a separate conversation. After the expected initial 2.0.26 rejection, each readable step checks the entire history against HTTP and SQLite, including Detail, exact Raw rows and answer searches. All four final databases contained an integer `doorbell` flag on the original session. / 2026-12-28 四条路径均通过。每步向最初的会话追加一条 Shell 命令，并另行导入一组对话。起始 2.0.26 库按预期被拒绝。每个可读步骤均对照 HTTP 与 SQLite 核验全部历史，包括 Detail、逐行 Raw 及回复搜索结果。四个最终数据库中，原会话均有整型 `doorbell` 标志。

The sequential run ended with eleven commands, eleven imports and seven prompted sessions. Starting with 2.2.2, the CLI used a loopback server that streamed fixed replies. The 2.2.2 reply remained inline and the six later replies remained in `session_part`. The offline storage test also toggles `doorbell` from 0 to 1. We did not exercise restart wake-ups, production data or live models in this replay. / 顺序升级最终包含十一条命令、十一组导入对话和七个提示会话。从 2.2.2 起，CLI 使用本地回环服务返回固定流式回复。2.2.2 的回复保持内联，后续六条回复均保留在 `session_part`。离线存储测试另覆盖 `doorbell` 从 0 切换到 1。本轮升级复跑未测试重启唤醒，未使用生产数据或在线模型。

For the [2.7.0 review](#opencode-270), run the following paths with the same helper. The first shell request has a 45-second timeout to allow for cold starts. The checks cover `doorbell` on the original session and both new tables. / [2.7.0 复核](#opencode-270)使用同一函数运行以下路径。每次冷启动后的首个 shell 请求限时 45 秒。核验包括原会话的 `doorbell` 及两张新增表。

```bash
replay_opencode_upgrade 2.6.7 2.7.0
replay_opencode_upgrade 2.0.26 2.0.27 2.1.4 2.2.0 2.2.2 2.4.6 2.5.1 2.6.4 2.6.5 2.6.6 2.6.7 2.7.0
```

## Reports and failures / 报告与失败

Each run writes only `report.json` and `report.md` to the chosen output directory. Reports include producer version/source commit/binary hash, Analyzer commit/worktree state/runtime digest, Node version/platform, probe digest, selected source and full migration-tree digests, database schema, value-free message shapes, ten named checks and explicit gaps. They contain no raw message payloads, database copies, producer logs, server passwords or API credentials. / 每轮仅在所选目录写入 JSON 与 Markdown 报告，包含 producer 版本／源码提交／二进制摘要、Analyzer 提交／工作区状态／运行代码摘要、Node 版本／平台、探针摘要、选定源码与完整迁移树摘要、数据库结构、无字段值的消息形态、十项具名检查及明确缺口。不保存原始消息正文、数据库副本、producer 日志、服务密码或 API 凭据。

| Exit / 退出码 | Outcome / 结果 | Action / 处理 |
| --- | --- | --- |
| 0 | `passed` | Bounded checks passed; support decision remains unchanged / 有界检查通过，支持决策不变 |
| 2 | `review-required` | Behavior check failed or source/schema/shape drift observed; apply runbook decision tiers / 行为检查失败或发现源码／schema／形态变化，按手册分层评审 |
| 1 | `probe-failed` | Startup/provenance/baseline/cleanup problem; repair evidence collection before drawing compatibility conclusions / 启动／来源／基线／清理问题，先修复采集再判断兼容性 |

Checks after a failure are `not-run`, never silently passed. A source hash difference may be comments only; reviewers inspect the actual pinned diff before choosing `docs-only`, `fixture TODO / coverage update`, or a behavior-change proposal. A green candidate probe alone cannot accept unsupported message families or a new storage profile. / 失败后的检查标记为未运行，不视为通过。源码摘要差异可能仅来自注释；评审须阅读固定版本差异再选择三类决策。候选探针通过本身不能接纳未覆盖的消息族或新存储 profile。

The process uses fresh XDG/config/data directories and a private local server password. Provider keys and inherited config/launch hooks are excluded; managed HTTP proxy and CA trust settings are retained. Model downloads/free providers/automatic updates are disabled. Hosts with `/etc/opencode` are rejected because the CLI can load system plugins. The shell is bounded and released on ordinary failures; the producer is stopped before snapshots and temporary data are removed. Abrupt machine termination may leave temp files; reports never advertise cleanup success before it completes. / 进程使用新建 XDG／配置／数据目录及私有本地服务密码；不继承 provider key、配置覆盖及启动 hook，保留托管 HTTP proxy 与 CA 信任。关闭模型目录下载、免费 provider 与自动更新；存在系统配置目录的主机会被拒绝。Shell 有时限且普通失败时释放；先停 producer，再清理快照与临时数据。机器异常终止仍可能留下临时文件，报告只有在清理完成后才声明成功。

## Release discovery and CI / 版本发现与 CI

Run `node scripts/check-opencode-release.js` to compare the npm `@opencode/cli` stable version with the highest stable Git tag and the reviewed version and commit in [the checker](../../scripts/check-opencode-release.js). Exit 0 means agreement, 2 requests review for a change or mismatch, and 1 means discovery failed. Resolve mismatches first. For a new release, pin its version and tag commit, run the baseline and candidate probes and replay upgrades before updating `REVIEWED` and this matrix. Keep the fixed 2.1.4 probe baseline separate. / 运行 `node scripts/check-opencode-release.js`，核对 npm 的 `@opencode/cli` 稳定版、最高稳定 Git 标签与[检查脚本](../../scripts/check-opencode-release.js)中的已审阅版本和提交。退出码 0 表示一致，2 表示发现变化或不一致、需要审阅，1 表示采集失败。先解决渠道不一致。遇到新版时，固定版本与标签提交，复跑基线、候选和升级验证后再更新 `REVIEWED` 与本表。探针基线仍固定在 2.1.4。

[OpenCode compatibility](../../.github/workflows/opencode-compatibility.yml) checks metadata each Monday at 04:17 UTC once the workflow reaches the default branch. A nonzero exit fails the scheduled job. No packages are installed and no upstream binary is executed by discovery. Manual dispatch remains separate and runs the baseline plus an optional exact candidate. It uploads only their JSON and Markdown reports for 14 days. Ordinary CI uses offline fixtures. / [兼容工作流](../../.github/workflows/opencode-compatibility.yml) 进入默认分支后，每周一 UTC 04:17 检查元数据，非零退出会导致定时任务失败。发现阶段不安装包、不执行上游二进制。手动触发仍独立运行基线和可选的精确候选，仅上传 JSON 和 Markdown 报告，保留 14 天。普通 CI 只使用离线样本。
