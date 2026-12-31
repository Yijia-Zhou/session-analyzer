# Troubleshooting / 故障排查

This online guide describes the accompanying checkout. Use the matching release documentation for an installed package; the intended npm `0.2.1` and a checkout declaring `0.2.1` must still be matched by exact release source. See [agent startup and verification](agent-quickstart.md) for version identification and bounded internal-API checks. / 本在线指南描述所在 checkout。安装包应使用对应发布版文档；预期 npm `0.2.1` 与声明 `0.2.1` 的 checkout 仍必须通过精确 release source 匹配。版本识别与有界内部 API 核验见[启动与验收指南](agent-quickstart.md)。

## No projects, zero sessions, or missing history / 无项目、零会话或历史缺失

Check the active source in the project chooser, its root, and the selected repository. Codex defaults to `~/.codex` (`--codex-home`), Claude Code to `~/.claude` (`--claude-home`), and DeepSeek Harness to `~/.dsh/sessions` (`--dsh-home`, the sessions persistence root). An exported Claude project-container directory can be supplied with `--claude-home`. Only the active source is scanned; there is no mixed-source index. / 检查项目选择器中的当前来源、来源根及所选仓库。Codex 默认 `~/.codex`（`--codex-home`），Claude Code 默认 `~/.claude`（`--claude-home`），DeepSeek Harness 默认 `~/.dsh/sessions`（`--dsh-home`，即 sessions 持久化根）。导出的 Claude 项目容器目录也可传给 `--claude-home`。只扫描当前来源，不混合索引。

`--repo` selects the project recorded in session working directories, not the Analyzer install directory or transcript root. Check recorded paths, especially for moved projects, exports, or another machine. Confirm persisted transcripts exist and are readable by the server process; a running agent may not yet have persisted the work you expect. Then correct the source/root/project and retry. / `--repo` 选择会话工作目录所记录的项目，不是 Analyzer 安装目录或转录根。尤其在项目移动、导出或来自其他机器时，应核对记录中的路径。确认已持久化转录存在且服务进程可读；运行中的 agent 可能尚未持久化预期工作。修正来源／根／项目后重试。

Report zero explicitly even when indexing succeeded. Zero does not prove the user has no history, and an empty diagnostic list does not prove correct configuration or complete coverage. / 即使索引成功也应明确报告零会话。零会话不证明用户没有历史，诊断列表为空也不证明配置正确或覆盖完整。

If recorded working directories begin with `//`, the chooser reports a legacy POSIX compatibility assumption instead of guessing their producer platform. In **Interpret recorded project paths**, choose the physical artifact or container and an ordinary UNC or POSIX interpretation, then apply the reading configuration and select the rediscovered project. A `.` container rule affects all relevant unknown records in that source root, including future artifacts. Keep mixed histories in separate explicit scopes when their intended interpretation differs. / 记录中的工作目录以 // 开头时，项目选择器显示旧 POSIX 兼容假设，不猜测生成平台。在“解释记录中的项目路径”中选择物理工件或容器及普通 UNC／POSIX 解释，应用读取配置后重新选择发现的项目。容器 . 规则影响同来源根全部相关未知记录，包括未来工件；不同解释的混合历史应采用不同明确范围。

For CLI and history startup, use `--path-config <file>` with the [source-config format](../design-docs/project-path-interpretation.md#configuration-and-scope--配置与范围). If the selected project itself uses forward-slash UNC, also pass `--project-path-semantics windows`; this interprets the selection only. Rules never alter transcript bytes. After a policy change, old saved projects and pi links may pause restoration; retain them and explicitly select the intended project rather than rewriting the original link. / CLI 与 history 启动可使用所链接格式的配置文件；所选项目自身使用正斜杠 UNC 时，另传项目输入语义选项 windows，仅解释该选择。规则不改写转录字节。策略变化后旧保存项目及 pi 链接可能暂停恢复；保留原项并明确选择目标项目，不重写原链接。

## Indexing and source diagnostics / 索引与来源诊断

The browser error view and terminal indexing result retain failure information and retry/configuration actions. An accessible home page is only HTTP readiness; wait for indexing to finish. Preserve the job error and code on failure. Pending, cancelled, failed, and succeeded are distinct; an older retained index does not prove a refresh succeeded. / 浏览器错误界面与终端索引结果保留失败信息和重试／配置操作。首页可访问只证明 HTTP 就绪，应等待索引完成。失败时保留任务错误和错误码；等待、取消、失败、成功是不同结果，保留旧索引不证明刷新成功。

Valid sessions can remain readable while other files produce diagnostics. Check the codes, sampled messages and paths, counts and `truncatedCount`. Samples are limited and one diagnostic can cover several files. These diagnostics do not cover every Codex or Claude failure. / 即使部分文件触发诊断，正常会话仍可读取。请检查错误码、采样消息与路径、计数以及 `truncatedCount`。样本有上限，一条诊断可能涉及多个文件。诊断尚未覆盖 Codex 和 Claude 的全部失败情况。

A warning such as “2 sessions could not be read” means that a reindex left those sessions out because their files were blocked. Open the warning to see the session IDs and reasons. Close the program that uses the file, or restore your read permission, then reindex. The warning disappears once the sessions are readable or their removal is confirmed. If the session you were reading is affected, the viewer waits for you to select another one. / 出现“2 个会话无法读取”之类的警告，表示重新索引时这些会话的文件无法读取，因此没有纳入索引。打开警告可查看会话 ID 和原因。请关闭占用文件的程序或恢复读取权限，然后重新索引。会话恢复可读或确认已删除后，警告随之消失。若正在阅读的会话受影响，查看器会等待你选择其他会话。

For session ID conflicts, preserve all originals. Compare the histories before selecting a copy. Use a separate source root for verified copies and rebuild the index. If histories differ and you cannot verify which to use, inspect them in separate roots. Do not edit IDs or delete files. / 会话 ID 冲突时，请保留所有原件，先比对历史再选择副本。将核实过的副本放到单独的来源根目录中，重新建立索引。若历史有差异且无法确认该使用哪一份，请分别放在不同的来源根目录中查看。不要改写 ID 或删除文件。

| Diagnostic / 诊断 | Action / 操作 |
| --- | --- |
| `SOURCE_ROOT_NOT_FOUND`, `SOURCE_ROOT_NOT_DIRECTORY`, `SOURCE_ROOT_UNREADABLE` | Correct the sessions root and access permissions, then rediscover/select the project. / 修正 sessions 根及读取权限，再重新发现／选择项目。 |
| `SOURCE_ARTIFACT_UNREADABLE` | Inspect the sampled artifact's existence and permissions; keep readable sessions and report the gap. / 检查采样工件是否存在及读取权限，保留可读会话并报告缺口。 |
| `EBUSY`, `EACCES`, `EPERM`, `EIO` | The scan skipped a file that is in use, denied or unreadable. Other sessions remain available. Close the program that uses it, check its permissions or the disk, then reindex. / 扫描跳过了被占用、拒绝访问或无法读取的文件，其他会话仍可使用。请关闭占用文件的程序，检查权限或磁盘，然后重新索引。 |
| `REFRESH_SESSIONS_UNVERIFIED` | The previous index was kept because the scan could not tell whether some sessions were removed, moved or only blocked, or because a fork's parent could not be read. The viewer and terminal list the affected IDs and reasons. Make the source files readable, or finish moving them, then reindex. / 扫描无法判断部分会话是已删除、已移动还是暂时无法读取，或无法读取某个 fork 的父文件，因此保留了原索引。查看器和终端会列出受影响的 ID 及原因。请确保来源文件可读，或先完成移动，然后重新索引。 |
| `REFRESH_SOURCE_UNAVAILABLE` | The previous index was kept because no session in the project could be read. Restore access to the files, then reindex. / 项目中没有任何会话可读，因此保留了原索引。请恢复文件访问，然后重新索引。 |
| `CLAUDE_SESSION_ID_INVALID` | One file contains an invalid or conflicting `sessionId`. Check the original and obtain a separate, intact Claude Code export for each session. / 同一文件的 `sessionId` 无效或相互冲突。请核对原件，分别获取每个会话的完整 Claude Code 导出文件。 |
| `CLAUDE_SESSION_ID_AMBIGUOUS` | Claude files with the same ID differ in content, or one of them could not be read for comparison. All copies are excluded. Check the whole source root, restore access to every copy, and index one verified copy per ID. / 同一 ID 的 Claude 文件内容不同，或其中一份无法读取而不能比对，所有副本均已排除。请检查整个来源根目录，恢复每份副本的读取权限，每个 ID 只索引一份核实过的副本。 |
| `DEEPSEEK_SESSION_ID_AMBIGUOUS` | Several DeepSeek directories in this project declare the same header ID. Each excluded directory counts once. Compare their headers and histories, then index one verified directory per ID. / 当前项目的多个 DeepSeek 目录在文件头声明了相同的会话 ID。每个被排除的目录计一次。请核对文件头和历史，每个 ID 只索引一个核实过的目录。 |
| `DEEPSEEK_ZSTD_UNAVAILABLE` | Restart with a Node runtime providing built-in Zstandard support; see below. / 使用具备内置 Zstandard 支持的 Node 重启，见下文。 |
| `DEEPSEEK_FORMAT_VERSION_UNSUPPORTED` | Preserve the artifact and check whether a newer Analyzer supports its format; do not rewrite its version header. / 保留工件，检查新版 Analyzer 是否支持其格式，不要改写版本头。 |
| `DEEPSEEK_STORAGE_INVALID` | Inspect the message and obtain a valid original/export; report corruption without modifying the transcript. / 查看消息并获取有效原件／导出；报告损坏，不修改转录。 |
| `INDEXED_SOURCE_UNAVAILABLE` | A read failed because the source file is in use (`busy`) or access is denied (`permission_denied`). Close the program that locks the file or restore your read permission, then retry the same read. You do not need to reindex or restart, except that a permission change on a DeepSeek Harness JSONL file can make its records count as changed. In that case, follow `INDEXED_SOURCE_STALE` below. / 来源文件被占用（`busy`）或拒绝访问（`permission_denied`），因此读取失败。请关闭锁定文件的程序或恢复读取权限，然后重试同一读取，无需重新索引或重启。DeepSeek Harness 的 JSONL 文件例外：权限变动后，其记录可能被视为已改变，此时请按下方 `INDEXED_SOURCE_STALE` 处理。 |
| `INDEXED_SOURCE_STALE`, `STALE_REFERENCE` | The indexed records changed, were replaced or disappeared. In the viewer, reindex the current project. For History, restart the service and search again. New records at the end of a JSONL file do not cause this for most sources; DeepSeek Harness needs a new index. / 已索引的记录发生变化、被替换或已消失。在查看器中请重新索引当前项目；使用 History 时请重启服务并重新搜索。对多数来源，仅在 JSONL 文件末尾新增记录不会触发此错误；DeepSeek Harness 则需要重新索引。 |
| `DEEPSEEK_SOURCE_BUSY` | Let the writer finish or use a consistent copied snapshot, then retry. / 等待写入完成或使用一致的复制快照，再重试。 |

## Native pi diagnostics in this checkout / 此 checkout 的原生 pi 诊断

Use `--source pi` with `--pi-home` pointing to the agent directory containing `sessions/` (`PI_CODING_AGENT_DIR` or `~/.pi/agent` by default). Project membership uses recorded header `cwd`. The published 0.2.1 CLI does not include this adapter. Counts represent branches, so one JSONL can produce several Sessions and duplicate shared-prefix search hits. / 使用 pi 来源，pi-home 指向包含 sessions/ 的 agent 目录（默认环境变量或所列用户目录）；项目归属按 header 记录的 cwd。已发布 0.2.1 CLI 不含此适配器。计数代表分支，因此一个 JSONL 可产生多个 Session 及重复的共享前缀命中。

| Diagnostic / 诊断 | Action / 操作 |
| --- | --- |
| `PI_SESSION_VERSION_UNSUPPORTED` | Only v3 is interpreted. Preserve the file; do not edit the header or migrate it merely to satisfy this reader. / 仅解释 v3；保留文件，不要仅为此阅读器改写 header 或迁移。 |
| `PI_SESSION_ID_AMBIGUOUS` | Several pi files in this project declare the same native session ID. Each excluded file counts once, regardless of branch count. Preserve the originals, compare branches and index one verified file per ID in a separate source root. / 当前项目的多个 pi 文件声明了相同的原生会话 ID。每个被排除的文件计一次，与分支数无关。请保留原件，比对分支，在单独的来源根目录中为每个 ID 只索引一份核实过的文件。 |
| `PI_HEADER_INVALID` | Check that the input is native pi JSONL with a session header, ID and cwd. / 核验输入是包含 session header、ID 和 cwd 的原生 pi JSONL。 |
| `PI_TORN_TAIL`, `PI_SOURCE_BUSY` | An incomplete final line is excluded, or the source changed during indexing. Wait for the writer and rebuild. / 未完成的末行会排除，或来源在索引时变化；等待 writer 后重建。 |
| `PI_TREE_INVALID` | Inspect Protocol/Raw fallback; missing or conflicting ancestry is not interpreted as a conversation. / 检查 Protocol／Raw 回退；缺失或冲突的祖先关系不会被解释为对话。 |

## Codex legacy Raw lookup capacity / Codex 旧式 Raw 定位容量

If Codex reports `LEGACY_RAW_LOOKUP_CAPACITY_EXCEEDED`, indexing succeeded but the old `/api/raw?file=...&line=...` locator is unavailable for that Index. The browser keeps Session lists and ordinary reading available; Raw References with Session and Raw IDs still use the explicit route. The old route returns 409 `LEGACY_RAW_LOOKUP_UNAVAILABLE` with `retryable: false`, so repeating the same request against the same revision will not help. This is a component budget, separate from V8 heap exhaustion; increasing `NODE_OPTIONS` does not change it. A later reindex may restore the capability if the accepted history changes. / 如果 Codex 报告 `LEGACY_RAW_LOOKUP_CAPACITY_EXCEEDED`，表示索引已成功，但该 Index 的旧式 `/api/raw?file=...&line=...` 定位不可用。浏览器仍可显示会话列表并正常阅读；带会话和 Raw ID 的原始引用继续使用显式路由。旧路由返回 409 `LEGACY_RAW_LOOKUP_UNAVAILABLE` 和 `retryable: false`，对同一 revision 重复请求无益。这是组件预算，与 V8 heap 耗尽分开；增大 `NODE_OPTIONS` 不会改变它。已接受历史变化后重新索引，能力可能恢复。

## DeepSeek compressed history / DeepSeek 压缩历史

`session.jsonl.zstd` requires Node's built-in `node:zlib` Zstandard API. It is available in Node 22 from 22.15.0, but actual capability is checked; use Node.js 24 as the recommended installed runtime. Uncompressed `session.jsonl` remains readable when that API is unavailable. Check the actual server's Node executable/version, then restart after changing runtimes. / `session.jsonl.zstd` 需要 Node 内置 `node:zlib` Zstandard API。Node 22 从 22.15.0 起提供该能力，但以实际能力检测为准；安装后运行推荐 Node.js 24。缺少该 API 时仍可读取未压缩的 `session.jsonl`。检查实际服务使用的 Node 可执行文件／版本，更换运行时后重启。

## Search gaps and long sessions / 搜索缺口与长会话

Search starts within the current session. Click the visible `session` scope pill to open Search options, then select Entire project to find another session; check the Layer, Touched file, Kind, and Status filters if expected hits are absent. Search input is a plain-text phrase, so `status:failed` searches that literal text; use the Status filter for filtering. Claude external `tool-results/*` payloads are not loaded or searched; source references remain available in Protocol/Raw views. / 搜索默认限当前会话。点击可见的 `session` 范围按钮打开 Search options，再选择 Entire project 查找其他会话；预期命中缺失时检查 Layer、Touched file、Kind 与 Status 筛选。搜索输入是纯文本短语，`status:failed` 会搜索该原文；筛选状态应使用 Status 控件。Claude 外部 `tool-results/*` 载荷不会加载或搜索，来源引用仍可在 Protocol／Raw 视图查看。

Trajectory shows currently loaded Main events. Use Load more to continue a long session; Protocol and Raw use Timeline. A large session's first opening can take longer than later openings. For measured environments, timing, memory ownership, and limitations, see the [Indexed/Materialized lifecycle](../design-docs/indexed-materialized-session-lifecycle.md) and [timeline performance design](../design-docs/timeline-loading-and-rendering-performance.md). / Trajectory 只显示当前已加载的主层事件，长会话可用 Load more 继续；Protocol 与 Raw 使用 Timeline。大型会话首次打开可能比后续更慢。量测环境、耗时、内存归属与局限见[索引／物化生命周期](../design-docs/indexed-materialized-session-lifecycle.md)及[时间线性能设计](../design-docs/timeline-loading-and-rendering-performance.md)。

## Large histories, logs, and heap recovery / 大历史、日志与堆内存恢复

Memory depends on matching transcript bytes, record/event shapes and counts, and unusually large individual sessions, rather than the source-code repository's size. The CLI's `[SESSION_ANALYZER_LARGE_TRANSCRIPT_HISTORY]` warning is informational and indexing continues normally. Attempt normal indexing first; do not change the heap if it succeeds. Claude's warning measures selected primary transcript bytes; derived subagent data can add workload and large-scale Claude capacity has not been calibrated. / 内存取决于匹配转录的字节数、记录／事件形态与数量、异常大的单个会话，而非源码仓库大小。CLI 的 `[SESSION_ANALYZER_LARGE_TRANSCRIPT_HISTORY]` 警告仅供提示，索引仍正常继续。先尝试正常索引，成功时不要调整 heap。Claude 警告按所选主转录字节量计算，派生 subagent 数据可能增加负载，尚未标定大规模 Claude 容量。

Use `--log-dir <path>` to collect aggregate indexing diagnostics. Logs contain bounded, throttled JSONL lifecycle records for counts, bytes, timing, heap limits, memory, and the warning signal; at most 20 indexing logs are retained. They omit repository/transcript paths, transcript text, prompts, commands, and source content. This exclusion applies to aggregate log records, not necessarily terminal stderr or source-diagnostic samples; review those before sharing. Fatal V8 OOM stderr is the authoritative crash evidence because termination may prevent a final log record. / 用 `--log-dir <path>` 收集聚合索引诊断。日志是有界且节流的 JSONL 生命周期记录，包含数量、字节量、耗时、堆上限、内存与警告信号；最多保留 20 份索引日志。不含仓库／转录路径、转录文本、提示词、命令或源码内容。此排除范围仅指聚合日志，不一定适用于终端 stderr 或来源诊断样本；分享前应检查这些内容。V8 致命 OOM 的 stderr 是权威崩溃证据，因为终止可能阻止写入最终日志。

Only after a V8 heap-exhaustion failure such as `JavaScript heap out of memory`, retry with a moderately larger temporary heap. This is a recovery workaround, not a product default. Preserve and restore existing `NODE_OPTIONS`; if it already contains a heap-size override, replace that flag temporarily instead of adding a second one. / 仅在发生 `JavaScript heap out of memory` 等 V8 heap 耗尽后，才用适度增大的临时 heap 重试。这是恢复措施，不是产品默认值。保存并恢复原 `NODE_OPTIONS`；如果其中已有 heap 大小参数，应临时替换该参数，而非重复添加。

Before running the PowerShell example, copy the failed invocation's executable and complete argument list into `$analyzerProgram` and `$analyzerArguments`. The sample values illustrate a DeepSeek source checkout: replace them with the actual executable, checkout or pinned installed version, source, repository, and source root used in the failed run. Keep any other original flags, and add `--log-dir` if needed. / 执行 PowerShell 示例前，将失败命令的可执行文件及完整参数列表填入 `$analyzerProgram` 与 `$analyzerArguments`。示例值演示 DeepSeek 源码 checkout；应替换为失败运行实际使用的可执行文件、checkout 或固定安装版本、来源、仓库与来源根。保留其他原始参数，需要时添加 `--log-dir`。

```powershell
$analyzerProgram = 'C:\Program Files\nodejs\node.exe'
$analyzerArguments = @(
    'C:\tools\session-analyzer\server.js',
    '--source', 'deepseek-harness',
    '--repo', 'C:\projects\target-project',
    '--dsh-home', 'C:\transcripts\sessions',
    '--log-dir', 'C:\logs\session-analyzer'
)
$previousNodeOptions = $env:NODE_OPTIONS
try {
    $env:NODE_OPTIONS = (($previousNodeOptions + ' --max-old-space-size=4096').Trim())
    & $analyzerProgram @analyzerArguments
} finally {
    if ($null -eq $previousNodeOptions) {
        Remove-Item 'Env:NODE_OPTIONS' -ErrorAction SilentlyContinue
    } else {
        $env:NODE_OPTIONS = $previousNodeOptions
    }
}
```

On POSIX shells, with no existing heap-size flag, scope the override to the original command. This also illustrates a DeepSeek checkout; substitute the complete failed invocation, including its executable/version, source and roots, before running: / POSIX shell 中，确认没有既有 heap 大小参数后，将覆盖限定在原命令。下例同样演示 DeepSeek checkout；执行前替换成完整失败命令，包括其可执行文件／版本、来源与各路径：

```sh
NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--max-old-space-size=4096" \
  /path/to/node /path/to/analyzer-checkout/server.js \
  --source deepseek-harness --repo /path/to/target-project \
  --dsh-home /path/to/sessions --log-dir /path/to/session-analyzer-logs
```

Retest indexing and actual reading after recovery. Retained caches have bounded working-set policies, but their weights are not V8 heap or RSS ceilings; see the lifecycle design above for quantitative evidence rather than treating a warning or successful sample as a capacity guarantee. / 恢复后重新核验索引与实际阅读。保留缓存使用有界工作集策略，但权重不是 V8 heap 或 RSS 上限；量化证据见上述生命周期设计，不能把警告或成功样本当作容量保证。
