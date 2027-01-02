# Start for a user / 替用户启动

Use this guide to start the user's selected project and verify that its recorded work can actually be read. It documents the accompanying checkout; the CLI is the supported v0.2 interface, and the HTTP checks below are version-specific internal implementation checks, not a stable public API. / 本指南用于启动用户所选项目并核验记录中的工作确实可读。本文对应所在 checkout；v0.2 支持的接口是 CLI，下列 HTTP 检查属于版本相关内部实现核验，不是稳定公共 API。

This is an online guide, not a promised npm package file. Its exact-version command targets `session-analyzer@0.2.1`; if that version is not yet publicly installable, use the current public version or a matching source revision. See the [release record](https://github.com/Yijia-Zhou/session-analyzer/releases/tag/v0.2.1) for publication status. Follow documentation at the installed release's tag or a matching immutable documentation revision. Verify the actual installed executable and version rather than relying on a checkout's package version string. / 本文是在线指南，不承诺随 npm 包分发。文中的精确版本命令面向 `session-analyzer@0.2.1`；若该版本尚不能从 npm 公开安装，请使用当前公开版本或匹配的源码修订版。公开状态见[发布记录](https://github.com/Yijia-Zhou/session-analyzer/releases/tag/v0.2.1)。应阅读安装版本对应 tag 或匹配的不可变文档修订。仍需核验实际安装的可执行文件与版本，不能仅依赖 checkout 的包版本字符串。

## 1. Identify and start the intended program / 确定并启动目标程序

Record the actual installed package version and executable location, or checkout path plus `git rev-parse HEAD`; also record `node --version`, Transcript Source, target repository, transcript root, and local URL. Registry `latest` alone is not evidence of the running version. Check the installed CLI's `--help` before using a source or flag. For a global installation, `npm ls --global session-analyzer --depth=0` and `Get-Command session-analyzer` (PowerShell) help identify the package and executable; account for multiple installations on PATH. / 记录实际安装包版本与可执行文件位置，或 checkout 路径及 `git rev-parse HEAD`；同时记录 `node --version`、转录来源、目标仓库、转录根与本地 URL。Registry `latest` 不能单独证明运行版本。使用来源或参数前先检查已安装 CLI 的 `--help`。全局安装可用 `npm ls --global session-analyzer --depth=0` 与 PowerShell 的 `Get-Command session-analyzer` 辅助定位包和可执行文件；注意 PATH 上可能存在多份安装。

`--repo` is the user's project whose history they want to read. It is distinct from the Analyzer checkout/install directory and from the transcript root. Choose one active source; the app does not merge sources into one index. / `--repo` 是用户想查看历史的项目，与 Analyzer checkout／安装目录以及转录根分别独立。选择一个当前来源；应用不会将多个来源混合索引。

| Transcript Source / 转录来源 | Default root / 默认根 | Custom root flag / 自定义根参数 |
| --- | --- | --- |
| Codex (default / 默认) | `~/.codex` | `--codex-home` |
| Claude Code | `~/.claude` | `--claude-home` |
| DeepSeek Harness | `~/.dsh/sessions` | `--dsh-home` |

For the public release, start an explicitly selected version after checking its supported features, for example: / 对公开发布包，检查其支持能力后启动明确选定的版本，例如：

```sh
npx session-analyzer@0.2.1 --repo /path/to/target-project
```

For this checkout's features, complete the [source setup](../development.md) and run the [build and start command](../development.md#source-startup) from that checkout. Replace the example paths with the user's target project and DeepSeek sessions persistence root: / 要使用此 checkout 的功能，先完成[源码配置](../development.md)，再从该 checkout 执行[构建和启动命令](../development.md#source-startup)。将示例路径替换为用户目标项目及 DeepSeek sessions 持久化根：

The Windows PowerShell example uses `npm.cmd` so it works when PowerShell blocks `npm.ps1`. Use the same entry point during source setup and keep the current execution policy. / 下方 Windows PowerShell 示例使用 `npm.cmd`，适用于 PowerShell 拦截 `npm.ps1` 的环境。源码配置时也使用此入口，保留现有执行策略。

```powershell
git rev-parse HEAD
node --version
npm.cmd run dev -- --source deepseek-harness --repo 'C:\projects\target-project' --dsh-home 'C:\transcripts\sessions'
```

For Codex or Claude Code, use `--source codex` or `--source claude-code` and the corresponding root flag only if needed. Without `--repo`, open the printed URL (default `http://127.0.0.1:17890/`) and select the source and project in the chooser; source roots can also be edited there. Keep a foreground terminal open, or use your environment's persistent background-process facility. / Codex 或 Claude Code 使用 `--source codex` 或 `--source claude-code`，仅在需要时指定对应根参数。未传 `--repo` 时打开打印的 URL（默认 `http://127.0.0.1:17890/`），在选择器中选择来源与项目；也可在那里修改来源根。保持前台终端运行，或使用环境支持的持久后台进程方式。

### Native pi in this checkout / 此 checkout 的原生 pi

The published `0.2.1` example does not include pi support. Use a source revision containing this adapter, build it, record its commit, and run `node server.js --source pi --repo /path/to/project --pi-home /path/to/pi/agent`. The root is the agent directory containing `sessions/`; its default is `PI_CODING_AGENT_DIR` or `~/.pi/agent`. Set `PI_CODING_AGENT_SESSION_DIR` when Pi writes to a custom session directory. / 已发布的 `0.2.1` 示例不包含 pi 支持。使用包含此适配器的源码修订，构建并记录 commit，然后运行所列命令。根目录为包含 `sessions/` 的 agent 目录；默认使用 `PI_CODING_AGENT_DIR` 或 `~/.pi/agent`。Pi 使用自定义会话目录时，设置 `PI_CODING_AGENT_SESSION_DIR`。

Check `sourceKind: pi`, the intended agent directory and repository, diagnostics, and actual branch reading. Session counts represent root-to-leaf branches, not unique transcript files; shared-prefix search hits may occur in several branches. Rebuilding after a branch append changes that branch's tip-based Session ID. Unsupported versions are skipped; an invalid tree is a Protocol/Raw-only fallback Session. Do not report either as fully interpreted successful reading. / 核验 `sourceKind: pi`、预期 agent 目录与仓库、诊断及实际分支阅读。Session 计数表示根到叶分支而非独立文件；共享前缀可能在多分支命中。追加分支后重建会改变以叶节点为基础的 Session ID。不支持版本会跳过，无效树仅产生 Protocol／Raw 回退 Session；不要将这些情况报告为完整解释成功。

### Native OpenCode in this checkout / 此 checkout 的原生 OpenCode

After building this checkout, run `node server.js --source opencode --repo /path/to/project --opencode-home /path/to/opencode.db`. The source path can also be the directory containing that database. Record the actual source revision and Node version. Verified SQLite layouts correspond to OpenCode 2.1.4, 2.2.0, 2.5.1, and 2.6.7. OpenCode 2.7.0 uses the 2.6.7 profile. The reader uses built-in SQLite and local data. / 构建此 checkout 后运行所列命令。来源路径也可为包含该数据库的目录。记录实际源码修订与 Node 版本。已验证的 SQLite 布局对应 OpenCode 2.1.4、2.2.0、2.5.1 和 2.6.7。OpenCode 2.7.0 沿用 2.6.7 布局。读取器使用内置 SQLite 和本地数据。

Check `sourceKind: opencode`, the selected database and recorded project, diagnostics, and an actual search→Detail→Raw read. Existing revisions read immutable captured content; refresh captures a replacement. If refresh fails, report the error and that the still-readable previous revision may be out of date. Do not describe a successful HTTP response, zero-session failure fallback, or an untested runtime/OS as verified compatibility. See [OpenCode boundaries](../design-docs/opencode-native-sessions.md). / 核验 `sourceKind: opencode`、所选数据库与记录中的项目、诊断，以及实际搜索→Detail→Raw 阅读。已有 revision 读取不可变捕获内容；刷新捕获替换版本。刷新失败时报告错误，并说明仍可读的旧 revision 可能不是最新数据。不要将 HTTP 成功响应、零会话失败回退或未经测试的运行时／操作系统描述为兼容性已通过。详见 [OpenCode 边界](../design-docs/opencode-native-sessions.md)。

### Native Qoder in this checkout / 此 checkout 的原生 Qoder

After source setup/build, use `node server.js --source qoder --repo <recorded-project> --qoder-home <root-containing-projects>`. Windows example root: `C:\Users\<user>\.qoder-cn`; from WSL use the accessible `/mnt/c/Users/<user>/.qoder-cn` root while keeping the recorded Windows project identity. The default is `~/.qoder-cn`. / 完成源码配置与构建后使用所列命令。Windows 示例根如上；在 WSL 使用可访问的挂载根，同时保留日志记录的 Windows 项目身份。默认根为 `~/.qoder-cn`。

The server and `history serve` automatically try the Qoder CN desktop title database for the user's default Qoder home on Windows (`%APPDATA%\com.qodercn.app.stable\main.sqlite`, with the user's `AppData\Roaming` as a fallback for unset `APPDATA`). For a WSL root such as `/mnt/c/Users/<user>/.qoder-cn`, they try `AppData/Roaming/com.qodercn.app.stable/main.sqlite` under that same Windows profile. If the default file is absent, sessions use JSONL titles. For custom locations, specify `--qoder-desktop-db <file>` or use `{"qoder":{"home":"./qoder-home","desktopDb":"./desktop/main.sqlite"}}` in `--path-config`. JSON paths are relative to the config file. Setting `qoder.desktopDb` to `""` disables desktop titles. JSONL custom titles take priority, and desktop rename changes appear after project reindex. / 网页服务和 `history serve` 在 Windows 上为当前用户的默认 Qoder 根自动尝试所列 Qoder CN 桌面标题库。未设置 `APPDATA` 时使用用户的 `AppData\Roaming`。对示例所示的 WSL 记录根，尝试同一 Windows 用户目录下的所列数据库。默认文件不存在时使用 JSONL 标题。自定义位置可用所列 CLI 参数或在 `--path-config` 中配置，相对路径以配置文件为基准。将 `qoder.desktopDb` 设为 `""` 可关闭桌面标题。JSONL 自定义标题优先，桌面重命名在项目重建索引后生效。

Verify `sourceKind:qoder`, the intended root/project, completed indexing, diagnostics, count and actual search→Detail→Raw reading using the bounded acceptance below. Physical history includes old branches; external tool output paths remain references. / 按下文有界验收核验来源、预期根／项目、索引完成、诊断、会话数及实际搜索→详情→Raw 阅读。物理历史包含旧分支，外部工具输出路径仍为引用。

### Native WorkBuddy / CodeBuddy in this checkout / 此 checkout 的原生 WorkBuddy／CodeBuddy

After source setup/build, run `node server.js --source workbuddy --repo /path/to/project --workbuddy-home /path/to/config-root`. The root contains `projects/`; use the engine's actual configured root, not a guessed desktop database path or stream-json stdout export. Default: `CODEBUDDY_CONFIG_DIR` or `~/.codebuddy`. Reading needs no producer installation, login or model access. / 源码配置及构建后运行所列命令。根目录包含 `projects/`；使用引擎实际配置根，不猜测桌面数据库路径，也不使用 stream-json 标准输出导出。默认值如上。阅读不需要安装 producer、登录或访问模型。

For a Windows desktop root read from WSL, pass the mounted root such as `/mnt/c/Users/<user>/.workbuddy-ai` as `--workbuddy-home`. Keep the recorded Windows project path for `--repo`, for example `'C:\Users\<user>\WorkBuddy AI\project'`. / 在 WSL 读取 Windows 桌面转录时，将示例所示的挂载根传给 `--workbuddy-home`，将日志记录的 Windows 项目路径传给 `--repo`。

Check `sourceKind: workbuddy`, selected root, recorded project identity, diagnostics, session count and an actual tool search→Detail→Raw read. Report unsupported/ambiguous evidence as such; do not equate a displayed request with successful execution. See [format limits](../design-docs/workbuddy-native-sessions.md). / 核验来源、所选根、记录中的项目身份、诊断、会话数及实际工具搜索→详情→Raw 阅读。明确报告未支持／歧义依据，不把展示的请求等同于成功执行。详见[格式限制](../design-docs/workbuddy-native-sessions.md)。

### Native Antigravity in this checkout / 此 checkout 的原生 Antigravity

After source setup/build, run `node server.js --source antigravity --repo <recorded-project> --antigravity-home <root>`. The root contains `brain/`, `conversation_summaries.db`, and optional `annotations/`; the default is `~/.gemini/antigravity-cli`, and `--antigravity-home` may target any isomorphic CLI, desktop app, or IDE directory. `history serve` accepts the same `--antigravity-home` flag. / 完成源码配置与构建后运行所列命令。根目录包含 `brain/`、`conversation_summaries.db` 与可选 `annotations/`；默认为 `~/.gemini/antigravity-cli`，`--antigravity-home` 可指向任意同构的 CLI、桌面应用或 IDE 目录。`history serve` 接受相同参数。

Metadata comes from a private read-only snapshot of `conversation_summaries.db` (never querying `conversations_fts` or Protobuf BLOBs); `annotations/<id>.pbtxt` supplies a fallback title only when the database title is empty. If cleanup retries leave a private snapshot directory behind, `server.js` logs the path and error code immediately and `history serve` writes a `history.diagnostic` JSON line to stderr. / 元数据来自 `conversation_summaries.db` 的私有只读快照（不查询 `conversations_fts` 或 Protobuf BLOB）；仅在数据库标题为空时回退读取 `annotations/<id>.pbtxt`。若清理重试后仍遗留私有快照目录，`server.js` 会立即记录路径与错误码，`history serve` 会向 stderr 输出 `history.diagnostic` JSON 行。

Verify `sourceKind: antigravity`, the intended root and repository, completed indexing, diagnostics (including `ANTIGRAVITY_PARENT_CONFLICT`, `ANTIGRAVITY_TORN_TAIL`, `ANTIGRAVITY_SOURCE_BUSY`, or `ANTIGRAVITY_METADATA_SNAPSHOT_CLEANUP_FAILED`), session count, and an actual search→Detail→Raw read. If the job fails with `ANTIGRAVITY_METADATA_BUSY`, retry when Antigravity pauses writing; `ANTIGRAVITY_METADATA_UNAVAILABLE` means `conversation_summaries.db` is missing or unreadable, and `ANTIGRAVITY_SQLITE_UNAVAILABLE` means the running Node.js has no usable `node:sqlite`. Sessions already indexed stay available but may be stale. Report compact `transcript.jsonl` fallback notices, uncorrelated parallel batches (`event_refs`), and open subagent empirical limits explicitly. See [Antigravity design and limits](../design-docs/antigravity-native-sessions.md). / 按下文有界验收核验 `sourceKind: antigravity`、预期根与仓库、索引完成、诊断（含上述诊断码）、会话数与实际搜索→Detail→Raw 阅读。任务以 `ANTIGRAVITY_METADATA_BUSY` 失败时，待 Antigravity 暂停写入后重试；`ANTIGRAVITY_METADATA_UNAVAILABLE` 表示 `conversation_summaries.db` 缺失或不可读，`ANTIGRAVITY_SQLITE_UNAVAILABLE` 表示当前 Node.js 没有可用的 `node:sqlite`。已索引的会话仍可阅读，但可能过期。明确报告紧凑版 `transcript.jsonl` 回退提示、未关联并行批处理（`event_refs`）及待实证子代理边界。详见 [Antigravity 设计与限制](../design-docs/antigravity-native-sessions.md)。

<a id="verify-indexing"></a>

## 2. Verify indexing with a deadline / 有界核验索引

Use the URL printed by the running process you started. If it exits or cannot bind, another listener may still respond. Leave it alone and retry on a free port, e.g. `--port 17891`. In the verification terminal, first set `$baseUrl` to the actual URL, for example `$baseUrl = 'http://127.0.0.1:17891'`. / 使用自己启动且仍在运行的进程打印的 URL。若进程退出或绑定失败，其他监听进程仍可能响应。保留原监听进程，换用空闲端口重试，例如 `--port 17891`。在核验终端先将 `$baseUrl` 设为实际 URL，例如 `$baseUrl = 'http://127.0.0.1:17891'`。

An HTTP root response proves only HTTP readiness. For the accompanying checkout, run this PowerShell example in another terminal after a project has been selected or started with `--repo`. It pins the first observed job ID so another project selection cannot silently replace the job being verified. / 根 HTTP 响应只证明 HTTP 就绪。对本文对应 checkout，选好项目或以 `--repo` 启动后，在另一终端运行以下 PowerShell 示例。它固定首次观察到的任务 ID，防止另一次项目选择静默替换正在核验的任务。

```powershell
if (-not $baseUrl) { throw 'Set $baseUrl to the printed URL / 请先将 $baseUrl 设为新进程打印的 URL' }
$baseUrl = $baseUrl.TrimEnd('/')
$deadline = [DateTime]::UtcNow.AddSeconds(60)
$job = (Invoke-RestMethod "$baseUrl/api/project/status" -TimeoutSec 10 -ErrorAction Stop).job
if (-not $job.id -or -not $job.status) { throw 'Missing indexing job in status response / 状态响应缺少索引任务' }
$jobId = $job.id
$statusUrl = "$baseUrl/api/project/status?jobId=$jobId"
while ($job.status -in @('queued', 'running') -and [DateTime]::UtcNow -lt $deadline) {
    Start-Sleep -Milliseconds 500
    $job = (Invoke-RestMethod $statusUrl -TimeoutSec 10 -ErrorAction Stop).job
    if ($job.id -ne $jobId -or -not $job.status) { throw 'Indexing job changed or missing / 索引任务已改变或缺失' }
}
$job | Select-Object id, repoRoot, status, error, errorCode, sourceAccess, unavailableSessions
if ($job.status -eq 'succeeded') {
    $state = Invoke-RestMethod "$baseUrl/api/state" -TimeoutSec 10 -ErrorAction Stop
    $state | Select-Object projectSelected, repoRoot, sourceKind, sourceHome, sourceRoot,
        @{Name='sessionCount'; Expression={$_.totals.sessionCount}}, sourceDiagnostics, sourceAccess, unavailableSessions |
        ConvertTo-Json -Depth 8
}
```

The loop has a 60-second deadline plus at most one in-flight request timeout. Report `queued` or `running` if it expires; this is not failure or completion. HTTP/request errors must be reported as verification failures, not indexing outcomes. A status 404 means no matching job exists; inspect the browser before selecting/retrying, since a newer selection may have replaced it. Before project selection, `/api/state` returns HTTP 409; during indexing it may return HTTP 202. / 循环期限为 60 秒，另加最多一次进行中请求的超时。到期仍未结束则报告 `queued` 或 `running`，不等于失败或完成。HTTP／请求错误应报告为核验失败，不能当成索引结果。状态 404 表示不存在匹配任务；先查看浏览器再选择／重试，因为更新的选择可能已替换它。未选项目时 `/api/state` 返回 HTTP 409；索引期间可能返回 HTTP 202。

On success, compare `projectSelected`, `repoRoot`, `sourceKind`, and `sourceHome` with the intended values before trusting `totals.sessionCount`. For a custom Pi session directory, verify `sourceRoot` against that directory. A concurrent selection can change state after a successful status response. On failure, report both `job.error` and `job.errorCode` (including an empty code); a retained older index does not mean the attempted refresh succeeded. Project lists from `/api/projects` carry estimates (`sessionCountKind`), so take the final count from `totals.sessionCount`; for pi it counts branches. `cancelled` requires an explicit cancelled report and a new selection/retry if the task should continue. / 成功后先将 `projectSelected`、`repoRoot`、`sourceKind` 与 `sourceHome` 对照预期，再采用 `totals.sessionCount`。如使用 Pi 自定义会话目录，还需核对 `sourceRoot`。并发选择可能在状态成功响应后改变 state。失败时报告 `job.error` 与 `job.errorCode`（包括空错误码）；保留旧索引不代表本次刷新成功。`/api/projects` 项目列表中的数量是估计值（见 `sessionCountKind`），最终数量以 `totals.sessionCount` 为准；pi 按分支计数。`cancelled` 要明确报告取消；如需继续则重新选择／重试。

## 3. Read and report the result / 阅读并报告结果

When Sessions exist, open one in the browser and read a known segment in the Main timeline. Open Detail and compare the corresponding Raw record. Inspect one recorded operation and its command/change/result, then return to surrounding messages. To verify finding older work, start in session A, click the visible `session` scope pill to open Search options, select Entire project, search a known phrase in session B, open that hit and continue reading there. Record the opened session and search hit; counts and an opened pane alone do not verify readable history. / 有会话时，在浏览器打开一个会话，阅读主时间线的已知片段，打开详情并核对对应的 Raw 记录。查看一次记录中的操作及其命令／修改／结果，再返回周围消息。核验找回旧工作时，从会话 A 出发，点击可见的 `session` 范围按钮打开 Search options，选择 Entire project，搜索会话 B 中的已知短语，打开命中并继续阅读。记录实际打开的会话与搜索命中；只有数量或打开面板不能证明历史可读。

Report these separately: / 分别报告：

- **Identity / 身份**: actual version/commit and Node version; source, target repository, source root, URL. / 实际版本／commit、Node 版本、来源、目标项目、来源根与 URL。
- **Indexing / 索引**: succeeded, failed with error/code, cancelled, pending at deadline, or selection required. / 成功、失败及错误／错误码、取消、到期仍等待，或待选项目。
- **History / 历史**: session count and actual reading/search verification, or explicitly unverified reading. Zero sessions does not establish that the user has no history; check [source/root/project matching](troubleshooting.md). / 会话数与实际阅读／搜索核验，或明确阅读尚未核验。零会话不证明用户没有历史；检查[来源／根／项目匹配](troubleshooting.md)。
- **Diagnostics / 诊断**: `sourceDiagnostics.totalCount`, `counts`, `samples`, and `truncatedCount`; preserve codes and relevant messages. Readable sessions plus diagnostics are partial success. Diagnostic count is not skipped-artifact count; report skipped artifacts only when independently supported. No diagnostics means none observed within implemented coverage, not proof of correct configuration or complete coverage. Coverage is source-specific: Codex retains rollout scan/read diagnostics (including compressed artifacts) in each committed index, while DeepSeek also distinguishes absent, wrong-type and unreadable roots. This does not cover every Codex/Claude failure path equally. `sourceAccess.complete: false` means that some source paths could not be read, so report zero sessions as unverified. `unavailableSessions` lists sessions that a reindex had to leave out: `totalCount`, `counts` by reason, and up to 20 `samples` with `id` and `reason`. The reasons are `busy`, `permission_denied`, `unreadable`, `dependency_unverified` and `ownership_unverified`. Read the full list from `/api/unavailable-sessions?offset=0&limit=100`. A failed reindex can report the same summary with `REFRESH_SESSIONS_UNVERIFIED` or `REFRESH_SOURCE_UNAVAILABLE`; the previous index then stays in use. / `sourceDiagnostics.totalCount`、`counts`、`samples` 与 `truncatedCount`，保留错误码和相关消息。有可读会话且有诊断属于部分成功。诊断条数不等于跳过工件数；仅有独立依据时报告跳过情况。没有诊断只表示实现覆盖内未观察到诊断，不证明配置正确或覆盖完整。覆盖按来源区分：Codex 在每次已提交索引中保留 rollout 扫描／读取诊断（包括压缩工件），DeepSeek 还区分根目录缺失、类型错误与不可读；这并不同等覆盖所有 Codex／Claude 失败路径。`sourceAccess.complete: false` 表示部分来源路径无法读取，此时应将零会话报告为未核实。`unavailableSessions` 列出重新索引时未能纳入的会话：`totalCount`、按原因统计的 `counts`，以及最多 20 条含 `id` 与 `reason` 的 `samples`。原因包括 `busy`、`permission_denied`、`unreadable`、`dependency_unverified` 与 `ownership_unverified`。完整列表见 `/api/unavailable-sessions?offset=0&limit=100`。重新索引失败时，`REFRESH_SESSIONS_UNVERIFIED` 或 `REFRESH_SOURCE_UNAVAILABLE` 也可能附带同样的摘要，此时继续使用原索引。
