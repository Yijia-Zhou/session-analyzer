# Changelog

## Unreleased / 未发布

### English

- Add native Antigravity history (`--source antigravity`, `--antigravity-home`) using plaintext `transcript_full.jsonl` with `transcript.jsonl` compact fallback, a read-only `conversation_summaries.db` snapshot, optional `annotations/<id>.pbtxt` title fallback, conservative single-call pairing with `event_refs` for parallel batches, empty-reasoning Protocol isolation, multi-root lexical `file://` workspaces, and confirmed subagent navigation. Compact transcripts support individually JSON-encoded arguments and unambiguous `RUN_COMMAND` and `CODE_ACTION` results. `write_to_file` appears in patch details and file activity.

- Project and Timeline search now show the same snippet even when long stretches of whitespace separate the words in a match.

- Raw search in the viewer and History now finds DeepSeek Harness format 4 records by image or file name without opening the attachment.

- Show the saved environment ID from DeepSeek Harness 0.4.0-rc.2 in Protocol and keep the session in its original project. Refresh now skips JSONL folders left behind during deletion.

- Read fresh and upgraded OpenCode 2.6.5–2.6.7 databases with the new `session_v2.doorbell` column. Earlier sessions remain searchable after OpenCode migrates the database.

- When search results arrive, the focused collaboration button stays ready for Enter in Timeline and Trajectory.

- Project search jumps straight to the match and keeps it visible as other details load. The page stops jumping back when you scroll, select another event, expand or collapse a card, or retry loading its details.

- When an indexing status check fails, the viewer retries temporary errors and lets you continue checking the same job. If the result cannot be loaded, the viewer tells you that indexing finished.

- Manual folds now stay with their project and transcript source. Reopening the same project restores your choices. Older choices with no project information start fresh. Each static export version keeps its own folds.

- History now reports how many lines and whole hunks the preview omits from a pi edit. Use Raw to check the full recorded patch.

- History now distinguishes a pi result shortened by the viewer from a result marked as truncated in the saved record. Shared Detail limits preserve whole characters at an emoji boundary.

- Keep readable sessions available when another JSONL file is in use, denied or unreadable. This covers Codex, Claude Code, DeepSeek Harness JSONL, pi, Qoder, WorkBuddy and Antigravity. A reindex names the sessions it could not read and keeps the warning until they return or are confirmed as removed. If the open session is affected, the viewer waits for your choice. The previous index stays in use when nothing can be read or a missing session cannot be explained.

- Reading a session now tells you whether its source file is in use, denied or changed. A file in use or denied offers a retry that keeps the current index; a changed or missing file asks for a reindex. DeepSeek Harness JSONL files can also need a reindex after a permission change. This covers sessions, Timeline, Detail, Raw and image previews from every source, and Codex jumps to a parent or root turn. History reports `INDEXED_SOURCE_UNAVAILABLE` with a reason, and keeps `STALE_REFERENCE` for evidence that changed. A reindex button from an older view no longer affects a project you opened since.

- An unexpected read error on a compressed Codex transcript no longer counts as damaged content. As with uncompressed transcripts, the project list or index then fails to load, and a refresh keeps the previous index instead of dropping the session.

- When a session fails to load for another reason, such as a busy DeepSeek SQLite database, the viewer no longer shows the previous session's statistics or touched files, and a successful retry clears the error. Retrying a project search result also opens its match. Long error messages in the project header are shown in full.

- The project chooser now marks session counts as estimates, because indexing can reject copies or combine files. Progress names what it counts and reaches 100% only when the index is in use.

- DeepSeek Harness now keeps reasoning and tool previews out of assistant reply bodies, including interrupted streams. Search again to refresh stale references to affected sessions.

- Keep empty and whitespace-only reasoning out of Main, its counts and History message bodies. Expanding an empty Claude Code block no longer shows the adjacent answer or skill name. Search again to refresh older OpenCode references or stale references to sessions whose event layers changed.

- Keep active DeepSeek sessions searchable when new records arrive during indexing and the file can still be read consistently. Report locked files without hiding unrelated sessions. When `run_code` reuses IDs, match results to the correct call and keep ambiguous results in Protocol and Raw.

- Search Claude Code and DeepSeek tool arguments beyond the depth shown in Detail. Batch reads of Claude Code Raw records now verify the indexed bytes once per session on each page. History returns `STALE_REFERENCE` if the underlying evidence changes or disappears during a Raw or Detail read.

- Exclude embedded media bytes from pi search results and excerpts while preserving nearby text. Distinguish source truncation from display clipping in pi Bash output. Open Raw to read recorded text clipped by the viewer.

- Show reasons for skipped sessions in the source selector. History reports incomplete coverage when invalid or conflicting Claude Code session IDs exclude sessions from the selected project.

- Show Claude Code questions with their choices and recorded answers, preserve additional result text, label stopped background commands, leave unknown tool durations blank, clean up multi-block text output, and deduplicate file-history paths when the recorded directory confirms the same file.

- Show Claude PowerShell calls as commands and recover reported shell exit codes from corroborated error results. Use conversation records for tool pairing so request mirrors cannot hide a recorded result.

- Preview inline images recorded in Claude Code history. Show prompts queued while Claude is working as user messages, prompts submitted by the desktop app itself in Protocol, desktop plan updates as Plan Updates, and retried API connection failures as stream errors. Show recorded thinking time and the exit code of failed background commands, keep every file reference of a compaction, and include `AskUserQuestion` in the user-input folding condition for every source. Show calls that the client interrupted as incomplete instead of declined, and count file edits they recorded. Recognize a fork whose copied history ends inside a compaction. Keep embedded data out of session titles. Search again to refresh stale references to affected sessions.

- Default history responses to `compact` JSON with context-bound short handles and keep explicit `full` available. Export durable `evidenceRef` values from compact reads and align the packaged English Skill with the recommended workflow.

- Keep ordinary history reads in `content` mode and offer `--mode auto` as an opt-in. Add ordinary CLI flags for existing around-hit reads and support UTF-8 JSON input from a file or piped stdin with `--input-file`.

- Use `offset` and `endOffset` for text positions and `rawOffset` for Raw-link pagination. Fit read text to the complete response budget while preserving truncation status and replayable continuations. Keep Raw association continuations bound to their record and report a size error when a continuation would exceed the CLI/HTTP input limit.

- Polish browser display details: use singular count labels such as `1 tool` and `1 event` in English, show ellipses for long project status lines and session source paths, keep event times of day on one line on narrow screens, and use red text for nonzero failed-command counts on session cards.

- Add native OpenCode 2.1.4 SQLite history with immutable revision snapshots, project search, Detail, typed Raw references and history retrieval. Read without OpenCode or export; bounded capture and failed refresh preserve previous evidence, with explicit schema, permission and capacity diagnostics.

- Add explicit Codex history source observation with bounded physical metadata checks, caller-associated change counts, partial-coverage reporting and fixed snapshot preservation; keep content verification and deliberate refresh separate.

- Enforce the uncompressed Codex primary-source contract for history path/line locators using indexed source identity, including compressed artifacts with canonical `.jsonl` paths; preserve search and Raw evidence access to admitted compressed and historical records.

- Clarify history filter, context-view and output-budget guidance, and include operation-specific recovery steps in related argument and budget errors.

- Add opt-in history reads around each reference's recorded search hit, with exact projection ranges and forward/backward continuation; split the packaged retrieval skill into core strategy and operation-specific references.

- Read Codex revert histories across physical rollout files as one logical session, using explicit prefix boundaries and read-only current-path evidence; preserve physical Raw references and report unresolved histories.

- Clarify Codex 0.162 combined output and recorded truncation evidence, distinguish requested sub-agent settings from recorded startup settings, and summarize additional tool declarations without counting them as executions.

- Skip browser CI for narrowly classified documentation-only pull requests while retaining Node and package checks; execute publish-workflow release checks once through the guarded directory dry-run.

### 中文

- 新增原生 Antigravity 历史支持（`--source antigravity`、`--antigravity-home`）：优先读取明文 `transcript_full.jsonl`（缺失时回退紧凑版 `transcript.jsonl`），结合只读 `conversation_summaries.db` 快照与可选 `annotations/<id>.pbtxt` 标题回退，提供单调用保守配对与并行批处理 `event_refs` 关联、空推理 Protocol 隔离、多根词法 `file://` 工作区及已确认子代理导航。紧凑版支持逐值 JSON 编码的参数及归属明确的 `RUN_COMMAND` 和 `CODE_ACTION` 结果。`write_to_file` 纳入补丁详情和文件活动。

- 即使命中词之间有很长的空白，项目搜索和时间线搜索也会显示相同的命中片段。

- 在查看器和 History 的 Raw 搜索中，可按图片或文件名找到对应的 DeepSeek Harness 格式 4 记录。搜索时不打开附件。

- 在 Protocol 中显示 DeepSeek Harness 0.4.0-rc.2 记录的已保存环境 ID，保留会话原有的项目归属。刷新时跳过删除过程中残留的 JSONL 目录。

- 支持读取带有 `session_v2.doorbell` 列的 OpenCode 2.6.5–2.6.7 新建库和升级库。OpenCode 迁移数据库后，仍可搜索早期会话。

- 在时间线或轨迹视图中，搜索结果返回后仍可按回车键打开已聚焦的协作会话。

- 打开项目搜索结果时直接定位命中项，其他详情加载时保持命中项可见。滚动、改选事件、展开或收起卡片、重试加载详情后，页面不再自动跳回。

- 查看器会对临时的索引状态查询错误进行重试，并允许继续查询同一任务。如果索引已完成但结果无法加载，查看器会说明这一情况。

- 手动折叠状态现在按项目和转录来源分别保存，重新打开同一项目时会恢复。旧记录缺少项目归属，升级后需要重新设置。每个版本的静态导出也会单独保存折叠状态。

- History 现在会报告 pi 编辑预览省略了多少行、多少个完整的 hunk。可通过 Raw 核对记录中的完整补丁。

- History 现在分别标明 pi 结果是否被查看器截短，以及保存时是否已经标记为截断。共享详情上限恰好落在表情符号中间时，会保留完整字符。

- 某个 JSONL 文件被占用、拒绝访问或无法读取时，其他可读会话仍可使用。适用于 Codex、Claude Code、DeepSeek Harness JSONL、pi、Qoder、WorkBuddy 和 Antigravity。重新索引会列出无法读取的会话，并保留警告，直到会话恢复可读或确认已删除。当前打开的会话受影响时，查看器等待你选择。若没有任何会话可读，或无法确定会话为何缺失，则继续使用原索引。

- 阅读会话时，界面会说明来源文件是被占用、拒绝访问还是已改变。被占用或拒绝访问时可重试读取，沿用当前索引；文件已改变或消失时提示重新索引。DeepSeek Harness 的 JSONL 文件在权限变动后也可能需要重新索引。适用于所有来源的会话、时间线、详情、Raw 和图片预览，以及 Codex 中到父级或根 turn 的跳转。History 以 `INDEXED_SOURCE_UNAVAILABLE` 及原因报告前一种情况，证据改变时仍使用 `STALE_REFERENCE`。旧视图中的重新索引按钮不再影响之后打开的项目。

- 读取 Codex 压缩转录时遇到意外错误，不再视为内容损坏。与未压缩转录一样，此时项目列表或索引会加载失败；刷新保留原索引，不再丢掉该会话。

- 因其他原因（例如 DeepSeek SQLite 数据库被占用）未能加载会话时，不再显示上一会话的统计或涉及文件，重试成功后错误提示随之消失。重试项目搜索结果时，也会定位到其命中。项目标题区的长错误信息现在会完整显示。

- 项目选择器现在把会话数标为估计值，因为索引时可能排除副本或合并文件。进度会说明计数单位，只有索引投入使用后才到 100%。

- DeepSeek Harness 的助手回复正文不再混入推理和工具预览，中断流也按此规则处理。受影响会话的旧引用若失效，请重新搜索。

- 空推理和纯空白推理不再进入主时间线、推理计数或 History 消息正文。展开 Claude Code 空推理块时不再误显相邻回答或技能名。旧版 OpenCode 引用和因事件分层变化而失效的会话引用可通过重新搜索获取。

- DeepSeek 在建立索引期间追加记录时，只要文件仍可稳定读取，活跃会话就能继续被搜到。被锁定的文件会触发诊断，不影响其他独立会话。`run_code` 复用 ID 时，结果会关联到对应调用，归属不明的结果保留在协议层和原始层。

- Claude Code 和 DeepSeek 的工具参数即使超出详情展示的深度限制，仍可搜索。批量读取 Claude Code 原始记录时，同一页内每个会话只需核验一次已索引的字节。读取原始记录或详情期间，若对应的来源证据发生变化或消失，History 会返回 `STALE_REFERENCE`。

- pi 搜索结果和摘录排除嵌入的媒体数据，保留相邻文本。查看 pi 的 Bash 输出时，可区分来源截断和查看器裁剪。查看器裁剪掉的已记录文本仍可在原始记录中查看。

- 来源选择器会说明跳过会话的原因。若 Claude Code 会话 ID 无效或相互冲突，导致所选项目的会话被排除，History 会提示覆盖不完整。

- 展示 Claude Code 提问的选项和已记录回答，保留结果中的附加内容，标明已停止的后台命令，留空未记录的工具耗时，清理多 block 结果中的类型标记，并在记录的目录能够确认同一文件时合并重复路径。

- 将 Claude PowerShell 调用显示为命令，根据相互印证的错误结果显示已报告的退出码。工具配对使用会话记录，保留可能被请求镜像掩盖的已记录结果。

- 预览 Claude Code 历史中记录的内嵌图片。Claude 工作期间排队的提示显示为用户消息，桌面应用自行提交的提示留在 Protocol，桌面计划更新归为计划更新，重试的 API 连接失败显示为流错误。显示已记录的思考时长与失败后台命令的退出码，一次压缩保留其全部文件引用，并让所有来源的 `AskUserQuestion` 命中用户输入折叠条件。被客户端中断的调用显示为未完成，不再显示为已拒绝，其已记录的文件修改计入统计。复制的历史止于一次压缩中间时，仍能识别分叉。会话标题不再露出内嵌数据。受影响会话的旧引用失效时，请重新搜索。

- 历史检索默认返回 `compact` JSON 和绑定上下文的短句柄，保留显式 `full`。compact 读取导出持久 `evidenceRef`，随包英文 Skill 与推荐调用流程同步。

- 普通历史读取保持 `content`，提供显式可选的 `--mode auto`。为既有的命中附近读取提供普通 CLI flags，并通过 `--input-file` 从文件或管道 stdin 接收 UTF-8 JSON。

- `offset` 和 `endOffset` 用于文本位置，Raw 链接分页使用 `rawOffset`。按完整响应预算缩短读取文本，保留截断状态及可直接提交的续读。Raw 关联续读保持绑定原记录，续读超出 CLI／HTTP 输入上限时明确返回尺寸错误。

- 优化浏览器显示细节：英文计数标签使用 `1 tool`、`1 event` 等单数形式，项目状态行和会话来源路径过长时显示省略号，窄屏上事件的时刻保持在同一行，并在会话卡片中用红色文字显示非零失败命令数。

- 新增 OpenCode 2.1.4 原生 SQLite 历史读取，支持不可变 revision 快照、项目搜索、Detail、类型化 Raw 引用和历史检索。读取不依赖 OpenCode 或 export；有界捕获与失败刷新保留原有依据，明确报告 schema、权限和容量问题。

- 新增显式 Codex 历史来源观察，提供有界物理 metadata 检查、调用方关联变化计数及部分覆盖报告，保留固定快照；内容核验与主动刷新仍分别处理。

- 历史路径／行号定位按索引来源身份落实仅准入未压缩 Codex 主来源的契约，覆盖规范路径为 `.jsonl` 的压缩工件；保留已准入压缩及历史记录的搜索与 Raw 证据读取。

- 明确历史检索筛选、上下文视图及输出预算指南，并在相关参数与预算错误中提供适用于当前操作的恢复步骤。

- 新增围绕各引用已记录搜索命中的可选历史读取，返回准确投影区间及前后续读；将随包检索技能拆分为核心策略和按操作查阅的参考。

- 将跨物理 rollout 文件的 Codex 回退历史按一个逻辑会话读取，使用显式前缀边界与只读当前路径依据，保留物理 Raw 引用并报告无法解析的历史。

- 明确 Codex 0.162 的合并输出与已记录截断证据，区分子 agent 请求设置和已记录启动设置，并摘要新增工具声明而不计为执行。

- 严格分类的纯文档 PR 可跳过 browser CI，保留 Node 与 package 检查；发布 workflow 通过目录 guarded dry-run 执行一次发布检查，消除重复运行。

## 0.2.1 - 2026-10-05

### English

- Upgrade the pinned Markdown renderer to `markdown-it` 14.3.2, including the security fix for excessive CPU use when linkifying repeated emails or unregistered URL schemes (GHSA-253c-mchw-3w2r).

- Interpret native DeepSeek bash/pwsh foreground outcomes for direct and Code Mode calls, including nonzero exits, signals, timeouts and stops. Classify unambiguous durable Codex `exec_command` requests as commands and read their native exit, duration and output receipts. Running results remain incomplete, missing exits remain unknown, and Raw stays exact.

- Preserve Codex skipped-artifact diagnostics in committed indexes and startup reports, including reused indexes. Search complete admitted configuration facts independently of preview truncation.

- Read Codex `.jsonl.zst` rollouts with sibling deduplication, stable Raw line references, private decoded snapshots and isolated compression diagnostics.

- Show valid named Codex external inputs independently of tool executions, preserve asynchronous question/option semantics, and display ordered file-image references with explicit offline preview placeholders. Keep unknown canonical items and execution metadata in their documented Protocol/Raw boundaries.

- Add recorded file activity and cross-session reading navigation, including related sessions, reading return, patch-file directories, Code Mode ownership and Raw-to-Logical links. Exact file activity preserves POSIX literal backslashes while accepting Windows separator variants.
- Show background terminal poll/input requests with links to their confirmed origin and previous/next requests. Long continuation directories remain bounded and expose further records through navigation.
- Keep reading controls visible, preserve the return position when leaving a project, retain Trajectory overview keyboard focus after detail loading, and contain long command segments within their event cards.
- Improve patch reading with complete parent paths, emphasized filenames and compact headers; show exact mapped collaboration session names and distinguish selection, hover and keyboard focus.
- Read supported Codex realtime history, configuration evidence and 0.155–0.160 typed/Paginated items. Commands, file changes, messages and tool results retain their recorded outcomes and Raw references without double-counting proven mirrors or restored history; missing exit codes remain unknown.
- Support DeepSeek Harness native format 4, including plain/Zstd source references, tool results, approval ordering and explicit terminal errors, while keeping uncommitted attempts and inherited fork evidence distinct.
- Update Claude Code compatibility for recorded Bash diffs and changed-file filters, SendMessage agent resumes, and MCP/Monitor background results. Display truncation no longer discards validated file or completion evidence.
- Search complete admitted text beyond display summaries and across storage blocks. Large project query stores can spill to private temporary files; failed or cancelled index replacements preserve the current project. Remove former query-store size/row limits and preserve pagination beyond 1,000,000 events without promising unlimited session materialization capacity.
- Keep large Codex histories readable when optional legacy Raw file/line lookup exceeds its capacity; exact recorded Raw ranges remain available. Batch transcript fingerprint hashing while preserving byte-level identity checks.

### 中文

- 将 Markdown 渲染器精确升级至 `markdown-it` 14.3.2，包含自动链接重复邮件地址或未注册 URL scheme 时 CPU 消耗过高的安全修复（GHSA-253c-mchw-3w2r）。

- 解释 DeepSeek 原生 bash／pwsh 直接调用和 Code Mode 调用的前台结果，包括非零退出、信号、超时与停止。将归属明确的 Codex 持久化 exec_command 请求分类为命令，读取原生回执中的退出码、耗时与输出。运行中结果保持未完成，缺失退出码保持未知，Raw 保持精确原文。

- 在已提交索引与启动报告中保留 Codex 跳过工件的诊断，包括复用索引的情况。配置搜索使用完整已接纳事实，不再受预览截断影响。

- 支持读取 Codex .jsonl.zst rollout，包括 sibling 去重、稳定 Raw 行引用、私有解压快照及隔离的压缩读取诊断。

- 独立展示合法具名 Codex 外部输入，保留异步问题／选项语义，并为有序的文件图片引用显示明确离线预览占位。未知 canonical item 与执行 metadata 继续遵循已说明的 Protocol／Raw 边界。

- 新增已记录文件活动与跨会话阅读导航，包括相关会话、阅读返回、补丁文件目录、Code Mode 归属及 Raw 到逻辑事件的链接。精确文件活动保留 POSIX 字面反斜杠，同时兼容 Windows 分隔符写法。
- 展示后台终端轮询／输入请求，并链接到已确认起点及前后请求。较长的续接目录保持有界，可通过导航访问后续记录。
- 保持阅读控件可见，保留离开项目时的返回位置，在详情加载后保留 Trajectory 概览键盘焦点，并将较长命令片段限制在事件卡片内。
- 改进补丁阅读，保留完整父路径、突出文件名并精简标题；展示精确映射的协作会话名，并区分选中、悬停与键盘焦点。
- 读取受支持的 Codex realtime 历史、配置依据及 0.155–0.160 typed／Paginated 项。命令、文件修改、消息与工具结果保留已记录结果及原始引用，不重复统计已证明的镜像或恢复历史；缺失退出码保持未知。
- 支持 DeepSeek Harness 原生 format 4，包括普通／Zstd 来源引用、工具结果、审批顺序及明确终止错误，同时区分未提交 attempt 与继承的 fork 依据。
- 更新 Claude Code 兼容性，支持已记录 Bash diff 与修改文件筛选、SendMessage agent 续接及 MCP／Monitor 后台结果。展示截断不再丢弃已验证的文件或完成依据。
- 搜索超出展示摘要、跨存储块的完整已接纳文本。大型项目查询存储可溢写至私有临时文件；索引替换失败或取消时保留当前项目。移除原查询存储大小／行数上限，并保留超过 1,000,000 个事件的位置分页，不承诺单会话物化具有无限容量。
- 可选的旧式 Raw 文件／行号查找超过容量时，大型 Codex 历史仍可阅读，精确已记录 Raw 区间仍可访问。批量计算转录指纹 hash，同时保留字节级身份校验。

## 0.2.0 - 2026-09-09

### Main presentation / 主时间线呈现

#### English

- Added an optional Main Trajectory presentation alongside the default Timeline: a bounded Input/Model/Tools sequence overview with Fit/zoom/pan, a narrative-first ledger, and lazy reversible Tool Activity Groups. It reuses canonical event, search, folding, Inspector, Raw Reference, pagination, and stale-request ownership; Protocol and Raw remain Timeline-only. Temporary reference targets without a loaded canonical position stay in a labeled detached card outside the sequence, and full-height Other markers remain directly selectable.

#### 中文

- 在默认 Timeline 之外新增可选的 Main Trajectory 呈现：包含有界的 Input／Model／Tools 序列概览与全览／缩放／平移、叙事优先 ledger，以及 lazy 且可逆的工具活动组。它复用 canonical event、search、folding、Inspector、原始引用、pagination 与 stale-request ownership；Protocol 和 Raw 仍只使用 Timeline。尚无已加载 canonical 位置的临时引用 target 会保留在序列外带明确标签的 detached card 中，贯穿三行的 Other marker 也保持可直接选择。

### Transcript sources / 转录来源

#### Codex

##### English

- Preserved explicit parent linkage for recently persisted Codex Sessions explicitly marked as derived/subagent when their parent is stored in top-level `parent_thread_id`, while a stray field on an otherwise primary Session still creates no derived relationship.
- Restored declared Code Mode projection for safe outer programs that emit a declared result's `.output` through `text(result.output)`, instead of falling back to `Scripted operation`.
- Code Mode presentation now distinguishes `exec_command` as `Exec command` from `shell_command` as `Shell command`, while both remain in the shared `Command` semantic family.
- Added Codex Token usage presentation and conservative cache-reuse discontinuity inference from adjacent token accounting, with Main-to-Protocol evidence navigation and structured comparison detail; the diagnostic does not claim explicit cache expiry.

##### 中文

- 近期持久化且明确标记为派生／subagent 的 Codex Session 若将父会话存储在顶层 `parent_thread_id`，现在会保留显式父级关联；其他仍属 primary 的 Session 即使出现孤立字段也不会创建错误的派生关系。
- 修复安全的 Code Mode outer program 通过 `text(result.output)` 输出已声明结果的 `.output` 时错误回退为“脚本化操作”的问题，现会恢复声明式投影。
- Code Mode 呈现现在把 `exec_command` 显示为“Exec 命令”，并把 `shell_command` 显示为“Shell 命令”；两者仍属于共享的 `Command` 语义族。
- 新增 Codex Token 使用情况呈现，以及基于相邻 token accounting 的保守缓存复用中断推断，并支持从主时间线上下文跳转到协议层证据与结构化对比详情；该诊断不声称存在显式缓存过期。

#### DeepSeek Harness

##### English

- Added DeepSeek Harness as a selectable third transcript source with read-only JSONL/Zstandard, strict Indexed/Materialized lifecycle, and packed physical Raw rows. Structured support covers transcript/tool/session lifecycle, effective preset/lineage/seed ownership/compaction, exact tool-result prune provenance, explicit-ID Code Mode and conservative workflow provenance, retry, Goal/Todo, observed Permission state, and exact inbox Supplemental provenance; known but unsupported current-upstream families remain Protocol/Raw.

##### 中文

- 新增 DeepSeek Harness 作为可选择的第三个转录来源，采用只读 JSONL／Zstandard、严格 Indexed／Materialized lifecycle 与紧凑物理 Raw row。结构化支持覆盖 transcript／tool／session lifecycle、effective preset／lineage／seed ownership／compaction、精确工具结果 prune provenance、显式 ID Code Mode 与保守 workflow provenance、retry、Goal／Todo、observed Permission state，以及精确 inbox Supplemental provenance；当前上游已知但不受支持的 family 继续保留为 Protocol／Raw。

### Session model and provenance / Session 模型与来源追溯

#### English

- Replaced corpus-wide resident complete Session graphs for both Codex and Claude Code with strict Indexed Sessions, packed source-neutral project queries, and source-backed Materialized Sessions reconstructed on demand while preserving timeline, detail, Raw, image, relationship, search, cancellation, and reindex behavior.
- Generalized strict materialization to a declarative bounded adapter context without whole-Index fingerprints, added exact packed-query-to-Materialized projection digests, reduced Claude request dependencies to the selected transcript, and made no-text project filters hydrate only the latest matching preview.
- Made final packed-query commit validation and Materialized projection validation asynchronous, bounded, signal-aware, and exception-safe, so cancellation cannot admit a replacement Index or an abandoned cold Session and unverifiable adapter graphs retain the stable contract error code.

#### 中文

- 将 Codex 与 Claude Code 的语料级常驻完整 Session graph 替换为严格 Indexed Session、来源中立紧凑项目查询，以及按需从来源重建的 Materialized Session，同时保持时间线、详情、Raw、图片、关系、搜索、取消与重建索引行为。
- 将严格物化泛化为声明式有界 adapter context，避免整 Index fingerprint；新增紧凑查询到 Materialized projection 的精确 digest；把 Claude request dependency 缩小为所选 transcript；并让无文本项目过滤只 hydration 最新匹配 preview。
- 让最终紧凑查询 commit validation 与 Materialized projection validation 具备异步、有界、signal-aware 和异常安全性质，因此取消不会接纳 replacement Index 或已放弃的 cold Session，不可验证 adapter graph 也会保持稳定 contract error code。

### Performance and memory / 性能与内存

#### English

- Added a revision-scoped exact-identity Materialized Session cache with same-Session request coalescing, one global active reconstruction, bounded FIFO admission, independent waiter cancellation, atomic release on successful project/source replacement, stable busy/contract error codes, and one bounded browser retry for busy GETs.
- Bounded complete-Session retention with a source-neutral weighted LRU working set: ordinary cache state is limited by an estimated 256 MiB and 12 Sessions, foreground admission prefers speculative victims, foreground use promotes prewarmed entries, speculation never evicts foreground-used Sessions, and an oversize foreground Session may remain as the sole warm resident. The estimate is not an RSS guarantee, and no derived disk cache was added.
- Updated large-history guidance from aggregate profiling: a 490-Session, 305,485-Raw Codex corpus completed build plus commit validation under the default heap with a 788 MB transient V8 heap peak and 2.16 GB process maximum RSS; the 1.055 GB packed query store remains a material external-memory owner, and the weighted cache budget governs deterministic retained weight rather than process RSS.

#### 中文

- 新增 revision-scoped、精确 identity 的 Materialized Session cache：合并同 Session request、全局只运行一个重建、有界 FIFO admission、waiter 独立取消、项目／来源成功替换时原子释放，并提供稳定 busy／contract error code，以及对 busy GET 的一次有界 browser retry。
- 通过来源中立的加权 LRU working set 限制完整 Session 保留：普通 cache state 受 256 MiB 估算权重与 12 个 Session 双重约束；foreground admission 优先淘汰 speculative victim；foreground 使用会 promote 预热 entry；speculation 绝不淘汰 foreground-used Session；oversize foreground Session 可作为唯一 warm resident。该估算不是 RSS 保证，也未增加派生 disk cache。
- 根据聚合 profiling 更新大型历史指导：包含 490 个 Session／305,485 条 Raw Record 的 Codex 语料在默认 heap 下完成 build 加 commit validation，transient V8 heap 峰值为 788 MB，process maximum RSS 为 2.16 GB；1.055 GB 紧凑 query store 仍是不可忽略的 external-memory owner，加权 cache budget 管理的是确定性 retained weight，而不是 process RSS。

## 0.1.4 - 2026-08-15

### English

- Added empirical capacity guidance for large matching transcript histories, including a stable non-blocking `[SESSION_ANALYZER_LARGE_TRANSCRIPT_HISTORY]` warning at 800 MiB candidate bytes, temporary Node heap recovery instructions specifically for V8 heap exhaustion, and aggregate-only `--log-dir` capacity diagnostics with current and peak process memory.
- Significantly reduced resident memory for large Codex indexes with compact resident projections and source-backed detail hydration, while hardening exact transcript fingerprinting and source-snapshot/reindex freshness.
- Recognized copied-prefix Codex Materialized Fork Sessions, excluded inherited history from continuation-owned titles, Logical metrics, and search while preserving physical Raw records, and folded uniquely inactive sources as Earlier Branches with mixed related-session hierarchy and Raw segment headings.
- Unified inherited-context parent navigation across Codex materialized and Claude pointer forks with Main-first, Raw-fallback fork-point targets; a targetless source keeps the current search, filters, and layer during ordinary parent navigation.
- Promoted direct Claude Code `Read` calls from `other_tool_call` to an independent `read` kind with dedicated filtering, counts, localized labels, structured detail routing, and folding-rule compatibility.
- Added runtime Transcript Source switching: `POST /api/source` changes the active Codex/Claude Code source and optional source home directories without restarting the server; the Select project chooser exposes a source switcher with custom home directories, and stale project discovery is rejected through source revisions.
- Added per-source last-selected repository storage with a one-time migration of the legacy Codex key, and made project-selection copy source-neutral (`sourceHome` instead of `codexHome`).
- Added source-switch and race-regression coverage across backend, browser, and documentation.
- Hardened Claude Code 2.1.220 compatibility for order-independent slash-command envelopes, direct asynchronous Workflow lifecycle evidence and structured detail, fail-closed terminal correlation, forked-skill and workflow-agent Derived Sessions, source-backed Goal lifecycle and `attributionSkill` provenance, and the distinction between Loop wakeups and Cron deletion.
- Moved unwrapped Codex developer messages from the Main timeline to the protocol layer, keeping their `Possible hook output` tag and raw traceability.
- Normalized Codex review lifecycle from both the legacy dedicated `entered_review_mode` / `exited_review_mode` rows and the canonical completed `item_completed` TurnItem envelope (`EnteredReviewMode` / `ExitedReviewMode`), restoring Main timeline review start/end events and structured review detail for current transcripts.
- Review-derived sessions now accept the top-level `parent_thread_id` as explicit parent evidence before temporal inference, so review children group under the correct parent even when parent lifecycle markers use the canonical envelope.

### 中文

- 新增针对大型匹配 transcript 历史的经验性容量指引：在 candidate bytes 达到 800 MiB 时输出稳定、非阻塞的 `[SESSION_ANALYZER_LARGE_TRANSCRIPT_HISTORY]` 警告；仅针对 V8 heap exhaustion 提供临时增大 Node heap 的恢复说明；并通过 `--log-dir` 提供只含聚合数据、包含当前与峰值进程内存的容量诊断。
- 通过紧凑的常驻索引投影与来源支撑的详情 hydration，显著降低大型 Codex 索引的常驻内存，并加固精确 transcript 指纹以及来源快照／重建索引 freshness。
- 识别复制前缀式 Codex 物化式分叉会话，在保留完整物理 Raw Record 的同时，从续写自有标题、逻辑指标与搜索中排除继承历史，并将唯一且不再活跃的来源会话折叠为较早分支，同时支持混合相关会话层级与 Raw 区段标题。
- 统一 Codex 物化式分叉与 Claude 指针式分叉的继承上下文父会话导航，优先定位 Main 分叉点、否则回退 Raw；若某个来源没有精确 target，普通父会话导航会保留当前搜索、筛选与层级。
- 将 Claude Code 的直接 `Read` 调用从 `other_tool_call` 提升为独立的 `read` kind，并补齐专属筛选、计数、本地化标签、结构化详情路由与折叠规则兼容。
- 新增运行期转录来源切换：`POST /api/source` 可在不重启服务器的情况下切换当前 Codex/Claude Code 来源及可选来源 home 目录；Select project 选择界面提供来源切换与自定义目录入口，并通过 source revision 拒绝过期的项目发现结果。
- 新增按来源区分的“最后选择的仓库”存储，并一次性迁移旧 Codex key；项目选择文案改为来源中立（使用 `sourceHome` 而非 `codexHome`）。
- 新增覆盖后端、浏览器与文档的来源切换及竞态回归测试。
- 加固 Claude Code 2.1.220 兼容性：支持顺序无关的 slash-command envelope、direct 异步 Workflow 生命周期证据与结构化详情、fail-closed 终态关联、forked-skill 与 workflow-agent Derived Session、来源驱动的 Goal 生命周期与 `attributionSkill` provenance，以及 Loop wakeup 与 Cron 删除的区分。
- 将未包装的 Codex developer message 从 Main timeline 移到 protocol 层，保留 `Possible hook output` tag 与原始可追溯性。
- 统一归一化 Codex review 生命周期：旧专用 `entered_review_mode` / `exited_review_mode` 记录与 canonical 的 `item_completed` TurnItem envelope（`EnteredReviewMode` / `ExitedReviewMode`）现在映射为相同的 review 事件，恢复父会话 Main timeline 的 Review 开始/结束与结构化详情。
- 被判定为 review 的子会话现在会在时间推断之前接受顶层 `parent_thread_id` 作为显式父会话证据，即使父会话生命周期标记使用 canonical envelope，也能正确归组到父会话下。

## 0.1.3 - 2026-08-03

### English

- Added an explicit `--source claude-code` adapter with layout-aware Claude Code project, session, subagent, and fork discovery; Codex remains the default and `~/.claude` is never scanned without opt-in.
- Added source-native Claude Code mapping for messages, reasoning, exact tool-use/result pairs, compact summaries, file-history attachments, API errors, and protocol/raw fallback.
- Added namespaced analyzer session identities and a source-neutral indexed Raw Record endpoint with adapter-owned path-containment validation.
- Added exact Claude Code pointer-fork correlation from parent `/fork` command evidence, with corrected fork timestamps, waiting state, bounded parent-owned inherited-context previews, and no duplicated child search, metrics, or Raw ownership.
- Added synthetic Claude coverage, real-corpus pressure-test verification, bilingual source-adapter documentation, and package/runtime inclusion for the new adapter modules.
- Hardened Claude nested discovery with basename-owned paths, lexical and real-path containment, exact subagent identity/parent-Agent correlation, and fail-closed handling of conflicting evidence.
- Kept Claude local-command envelopes in Protocol, preserved malformed JSONL source text in Raw refs, and made shared project-selection copy source-neutral.
- Closed review follow-ups for duplicate parent-Agent identities, Raw-only thinking signatures, searchable prose after embedded base64 data URLs, source-owned unknown-tool names, and localized Claude Raw titles.

### 中文

- 新增显式 `--source claude-code` 适配器，按 Claude Code 布局发现项目、会话、subagent 与 fork；Codex 仍为默认来源，未显式启用时绝不扫描 `~/.claude`。
- 新增来源原生的 Claude Code 映射，覆盖消息、推理、精确工具调用/结果配对、compact 摘要、文件历史附件、API 错误，以及 protocol/raw 兜底。
- 新增带命名空间的分析器会话标识，以及由适配器负责 path containment 校验的来源中立索引 Raw Record 接口。
- 新增基于父会话 `/fork` command 证据的精确 Claude Code 指针式分叉关联，并提供修正后的分叉时间、等待状态、有界且归父会话所有的继承上下文预览，同时不重复 child 搜索、指标或 Raw ownership。
- 新增合成 Claude 覆盖、真实语料压力验证、双语来源适配器文档，以及新适配器模块的 package/runtime 收录。
- 加固 Claude 嵌套发现：目录由主要文件 basename 决定，同时执行词法与 real-path containment，精确关联 subagent identity／父 Agent，并对矛盾证据 fail closed。
- 将 Claude local-command envelope 保留在 Protocol，在 Raw refs 中保留 malformed JSONL 来源原文，并把共享项目选择文案改为来源中立。
- 完成评审后续修复：覆盖重复父 Agent identity、仅限 Raw 的 thinking signature、内嵌 base64 data URL 后可搜索正文、来源拥有的未知工具名，以及本地化 Claude Raw 标题。

## 0.1.2 - 2026-07-31

### English

- First version published to the public npm registry. The earlier `0.1.0` entry records an internal pack-ready milestone; neither `0.1.0` nor `0.1.1` was published to npm.
- Code Mode now groups outer `exec` plus pending/wait lifecycle rows into one neutral operation, adds safe structured nested request projections, and exposes request-aware Main-layer filtering and folding without fabricating nested execution evidence.
- Search now uses explicit current-session and entire-project scopes, a single-line literal-text HUD, stable event-anchor jump targets, structured Kind/Status/Touched-file controls, deterministic detail/navigation convergence, and safe deep-timeline transitions.
- Same-project reindexing now reuses unchanged transcript payloads, reparses files that change after selection, refreshes session-index metadata from transcript-derived baselines, reports bounded progress, and retries transient browser transport failures.
- Main-timeline coverage now includes normalized goal lifecycles, user shell wrappers, image generation, hooks, Agent Coordination, typed Subagent Activity correlation, stronger MCP summaries, and readable fallbacks while retaining exact Raw Reference traceability.
- A shared Plan Event semantic facet now gives Plan Artifacts and Plan Updates one canonical definition for metrics, folding, and inspector navigation while excluding declared-only Code Mode projections.
- Timeline loading, generated-asset ownership, tool lifecycle admission, detail presentation, and large-index behavior now have deterministic contracts, profiling fixtures, and expanded regression coverage.
- Windows and POSIX absolute transcript paths are now interpreted by their own path syntax regardless of the host OS, keeping repository containment and project-file display stable in cross-platform replay.
- The Markdown runtime and esbuild development dependency floors now include upstream complexity-denial-of-service and Windows development-server file-read fixes.
- Direct runtime dependencies are pinned to the versions exercised by the release gates, while the prebuilt Highlight.js vendor asset keeps its build-only package out of consumer installations.
- Dependency installation now uses npm 12.0.2's strict, default-deny `allowScripts` policy: only exact `esbuild@0.28.1` may run an install script, optional `fsevents` is explicitly denied, and every CI job pins the reviewed npm toolchain before a clean install.
- Source setup now documents the required npm 12.0.2 bootstrap before strict installation, redistributed Highlight.js assets retain their complete BSD notice in the package, and final dist-tag evidence is collected through a separately proven anonymous npm configuration.
- The public package requires Node.js 22 or newer, pins publication and package-smoke installation to the public registry, adds a repeatable prepublish release gate, supports both npm 11 and npm 12 pack manifests, and introduces Linux/Windows CI for Node, browser, and installed-package validation.

### 中文

- 首个发布到公共 npm registry 的版本。较早的 `0.1.0` 条目记录内部可打包里程碑；`0.1.0` 与 `0.1.1` 均未发布到 npm。
- Code Mode 现在会把 outer `exec`、pending 与 wait lifecycle 行归并为一个中性 operation，增加安全的结构化嵌套 request 投影，并提供感知 request 的 Main 层筛选与折叠，同时不虚构嵌套执行证据。
- 搜索现在采用明确的当前 session 与整个项目范围、单行字面文本 HUD、稳定的事件锚点跳转目标、结构化的类型/状态/涉及文件控件、确定性的详情与导航收敛，以及安全的深层时间线转换。
- 同一项目重新索引现在会复用未变化的 transcript payload，重新解析选择后发生变化的文件，基于 transcript 派生基线刷新 session-index metadata，报告有界进度，并重试浏览器中的瞬时传输失败。
- 主时间线覆盖现在包括规范化 goal 生命周期、用户 shell wrapper、图片生成、hook、Agent 协调、带类型的 Subagent 活动关联、更清晰的 MCP 摘要与可读兜底，同时保留精确的原始引用可追溯性。
- 共享计划事件语义 facet 现在为计划产物与计划更新提供一套供指标、折叠和检查器导航共同使用的 canonical 定义，同时排除只有声明证据的 Code Mode 投影。
- 时间线加载、生成资产 ownership、工具生命周期准入、详情呈现与大型索引行为现在具有确定性契约、profiling fixture 和更完整的回归覆盖。
- Windows 与 POSIX transcript 绝对路径现在会独立于宿主操作系统，按路径自身的语法解释，使跨平台 replay 中的仓库包含判断与项目文件显示保持稳定。
- Markdown 运行时与 esbuild 开发依赖下限现在包含上游复杂度拒绝服务和 Windows 开发服务器文件读取修复。
- 直接运行时依赖已固定为发布 gate 实际验证的版本；预构建的 Highlight.js vendor asset 则使其仅构建期 package 不再进入用户安装树。
- 依赖安装现在采用 npm 12.0.2 的 strict、默认拒绝 `allowScripts` 策略：只有精确的 `esbuild@0.28.1` 可以运行 install script，可选的 `fsevents` 被明确拒绝，且每个 CI job 都会在干净安装前固定经过审查的 npm 工具链。
- 源码安装现在说明在 strict 安装前 bootstrap 所需 npm 12.0.2；再分发的 Highlight.js 资产会在 package 中保留完整 BSD notice；最终 dist-tag 证据则通过单独证明为匿名的 npm configuration 获取。
- 公共 package 要求 Node.js 22 或更高版本，把发布与 package-smoke 安装固定到公共 registry，增加可重复的 prepublish release gate，兼容 npm 11 与 npm 12 的 pack manifest，并引入覆盖 Linux/Windows 的 Node、browser 与安装后 package CI。

## 0.1.0 - 2026-06-18

### English

- Post-review hardening completed: Simplified Chinese display catalogs now cover the shipped display namespaces while preserving machine fields such as `kind`, `status`, `layer`, raw refs, and source locators.
- Build and package gates now verify the generated browser bundle path, minified/no-sourcemap output, packaged runtime allowlist, CLI help, root HTML bundle reference, and `/api/state` package smoke shape.
- Source traceability was tightened with normalized `sourceLocator.file` values, legacy raw ref preservation, and grouped detail/logical dependency injection boundaries.
- CLI argument handling now rejects unknown options and positional arguments before server startup while accepting a small set of common option aliases such as `--repos` and `--codexhome`.
- README known limits now clarify Codex-only scope, protocol/raw fallback for future events, targeted fixture coverage, and pending real-data validation for non-empty review findings.
- Programmatic exports from `server.js` remain internal and are not a stable v0.1 API; `require('session-analyzer')` does not start the server because `server.js` is guarded by `require.main === module`.

### 中文

- 外部评审后续加固已完成：简体中文展示 catalog 已覆盖当前发布的展示 namespace，同时保留 `kind`、`status`、`layer`、raw refs、source locators 等机器字段不变。
- 构建和打包 gate 现在会验证生成浏览器 bundle 路径、minified/no-sourcemap 输出、打包 runtime allowlist、CLI help、根 HTML 的 bundle 引用，以及 `/api/state` package smoke 形态。
- Source traceability 已加固：`sourceLocator.file` 归一化、legacy raw ref 保留，以及 detail/logical 的 grouped dependency injection 边界均已落地。
- CLI 参数处理现在会在 server 启动前拒绝未知 option 和位置参数，同时接受少量常见 option 别名，例如 `--repos` 和 `--codexhome`。
- README 已补充已知限制，明确 Codex-only 范围、未来 event 的 protocol/raw 兜底、fixture 覆盖是有重点的，以及非空 review finding 仍需真实数据验证。
- `server.js` 导出的程序接口仍属于内部接口，不是稳定的 v0.1 API；由于 `server.js` 受 `require.main === module` 保护，`require('session-analyzer')` 不会启动服务器。

### English

- First pack-ready npm CLI release for local Codex session transcript viewing.
- Public interface: the `session-analyzer` CLI. Programmatic exports from `server.js` are internal and are not a stable API in v0.1.
- Scope: Codex transcripts only. Non-Codex sources are design pressure tests for future adapters, not supported importers in this release.
- Privacy model: the server binds to `127.0.0.1` by default, reads transcript files from disk, keeps derived indexes in memory, and does not upload transcript content.
- Includes searchable session lists, main/protocol/raw timeline layers, structured event details, raw JSONL drill-down, folding profiles, browser regression coverage, and English/Simplified Chinese display catalogs.
- The npm package does not include real Codex transcripts, test fixtures, or development execution plans.

### 中文

- 第一个可打包验证的 npm CLI 版本，用于本地查看 Codex session transcript。
- 公开接口是 `session-analyzer` CLI。`server.js` 导出的程序接口在 v0.1 中属于内部接口，不承诺稳定。
- 范围仅限 Codex transcript。非 Codex source 只作为未来 adapter 的设计压力测试，本版本不支持导入。
- 隐私模型：服务器默认绑定到 `127.0.0.1`，从磁盘读取 transcript 文件，派生索引只保存在内存中，不上传 transcript 内容。
- 包含可搜索 session 列表、main/protocol/raw 三层 timeline、结构化事件详情、原始 JSONL 下钻、折叠策略、浏览器回归覆盖，以及英文/简体中文展示 catalog。
- npm 包不包含真实 Codex transcript、测试 fixture 或开发执行计划。
