# Antigravity native sessions / Antigravity 原生会话

## Objective and baseline / 目标与基线

Add `antigravity` as the 8th built-in Transcript Source in Session Analyzer (canonical `sourceKind: 'antigravity'`, UI label `Antigravity`), aligned with `v0.3.0-development` (`HEAD: d37b236`). Implementation and verification completed locally on 2026-12-27; archived from `docs/exec-plans/active/` to `docs/exec-plans/completed/`. No commit or publication has been made yet; pre-commit review by a fresh independent reviewer remains required before committing. / 在 Session Analyzer 中新增第 8 个内置转录来源 `antigravity`（规范 `sourceKind: 'antigravity'`，界面显示名 `Antigravity`），对齐 `v0.3.0-development`（`HEAD: d37b236`）。实现与验证已于 2026-12-27 在本地完成，现由 `docs/exec-plans/active/` 归档至 `docs/exec-plans/completed/`。尚未提交或发布；提交前仍需独立 fresh reviewer 审查确切差异。

## Evidence and boundaries / 依据与边界

- Read-only hybrid architecture: plaintext `transcript_full.jsonl` (preferred) / `transcript.jsonl` (compact fallback) under `<antigravityHome>/brain/<id>/.system_generated/logs/`, plus a private read-only snapshot of `conversation_summaries.db` (`search_schema_version.version = 3`) and optional `annotations/<id>.pbtxt` title fallback. / 只读混合架构：读取 `<antigravityHome>/brain/<id>/.system_generated/logs/` 下的 `transcript_full.jsonl`（优先）／`transcript.jsonl`（紧凑回退），配合 `conversation_summaries.db`（`search_schema_version.version = 3`）的私有只读快照及可选 `annotations/<id>.pbtxt` 标题回退。
- Mandatory `loadSqlite({ readBigInts: true })` and `setReadBigInts(true)` on the summary query so an out-of-range integer in a selected column cannot fail the capture; never query `conversations_fts`, never read `raw_summary`, and never decode `conversations/<uuid>.db` Protobuf BLOBs. / 强制使用 `loadSqlite({ readBigInts: true })` 并在摘要查询上调用 `setReadBigInts(true)`（避免所读列中超范围的整数使采集失败）；绝不查询 `conversations_fts`、不读取 `raw_summary`、不解码 `conversations/<uuid>.db` 中的 Protobuf BLOB。
- Strict `indexed-materialized-v1` lifecycle with `legacyRawLookup` omitted (`'unsupported'`), no `validateLegacyRawOwnerIndex` descriptor hook, and standard empty `legacyRawOwners` envelope returned from `buildAntigravityIndex()`. / 严格 `indexed-materialized-v1` 生命周期，省略 `legacyRawLookup`（`'unsupported'`），描述符不声明 `validateLegacyRawOwnerIndex`，`buildAntigravityIndex()` 仍返回标准空 `legacyRawOwners` envelope。
- Conservative pairing: merge `PLANNER_RESPONSE` ↔ `GENERIC` only for `K === 1 && M === 1` (`sequential_unique`); keep `K > 1` parallel calls as `uncorrelated_batch` with Protocol `antigravity_tool_result` records linked via `event_refs`, and keep `K === 1 && M >= 1` failing unique pairing as `unpaired_results` with Protocol `antigravity_unpaired_tool_result`. / 保守配对：仅在 `K === 1 && M === 1`（且满足整数 `step_index` 递增）时直接合并（`sequential_unique`）；`K > 1` 并行批处理保留为 `uncorrelated_batch`，结果留在 Protocol `antigravity_tool_result` 并通过 `event_refs` 双向跳转；未满足唯一配对的单调用结果标为 `unpaired_results`，`GENERIC` 记为 `antigravity_unpaired_tool_result`。
- Cross-source empty-reasoning contract: empty/whitespace-only `thinking` goes to Protocol (`label: 'Empty reasoning'`, `hasReadableReasoning: false`) without leaking sibling `content` or signatures. / 跨来源空推理契约：空或纯空白 `thinking` 进入 Protocol（`label: 'Empty reasoning'`，`hasReadableReasoning: false`），不泄露同条记录的 `content` 或签名。
- Synthetic fixtures only; never commit real transcripts or touch `docs/exec-plans/active/2026-11-13-history-retrieval-next-rounds.local-draft.md`. / 仅使用合成 fixture；不提交真实转录，不触碰既有的本地草稿文件。

## Implementation tracks / 实施分工

1. **`@storage-meta`**: `src/antigravity-storage.js`, `src/antigravity-metadata.js`, `test/antigravity-storage.test.js`, `test/antigravity-metadata.test.js` (pure lexical `file://` decoding, symlink rejection, torn-tail/stale checks, `readBigInts: true` SQLite snapshot reader, parent conflict fail-closed, ancestor workspace inheritance, optional pbtxt fallback).
2. **`@logical-adapter`**: `src/antigravity-logical.js`, `src/antigravity-detail.js`, `src/antigravity.js`, `test/antigravity-logical.test.js`, `test/antigravity.test.js` (record mapping, empty reasoning isolation, conservative pairing, iterative `search-json.js`, `createTranscriptMarkdownRenderer` + `withMarkdownSource`, structured-only `collaboration.targetLinks`, strict adapter contract).
3. **`@integration`**: Runtime/CLI/UI/packaging wiring (`src/source-adapters.js`, `src/cli.js`, `src/history-cli.js`, `server.js`, `src/browser/app.js`, `src/shared/i18n.js`, `package.json`, `scripts/browser-test-groups.json`, `scripts/package-smoke.js`), 13 existing tests (`build-boundary`, `cli`, `package`, `source-switch`, `session-query-store`, `project-path-context`, `source-adapter-conformance`, `empty-reasoning`, `reasoning-fixture`, `static-overlay`, `browser-detail`, `browser-helpers`, `browser-source-switching`), and `e2e/antigravity.test.js`.
4. **`@docs`**: Bilingual design doc, this execution plan (archived to `completed/`), product spec, adapters doc, quickstart, README EN/ZH, `AGENTS.md`, and `CHANGELOG.md`.
5. **`@verifier`**: Read-only security/contract audit, full Node tests, client build check, Playwright E2E, `git diff --check`, and explicit reporting of blocked/unrun checks.

## Completion and validation / 完成与验证

### Revision after independent review (2026-12-28) / 独立审阅后的修订（2026-12-28）

The review and test records further below describe the first implementation. This revision supersedes them where they differ. / 下文的审查与测试记录对应首版实现；与本次修订不一致之处，以本节为准。

- Metadata capture: `src/antigravity-metadata.js` retries a busy or changing database, then fails discovery and indexing instead of returning sessions without workspaces, so a failed refresh keeps the previous revision. The shared `src/sqlite-metadata-snapshot.js` now marks errors caused by a moving writer; unsafe files are still rejected. SQLite support, disk space and permission failures have their own codes. / 元数据采集：数据库繁忙或变化时先重试，仍失败则使项目发现与索引报错，不再返回没有工作区的会话，因此刷新失败会保留上一个 revision。共享的 `src/sqlite-metadata-snapshot.js` 现在会标记由写入方变动引起的错误，不安全文件仍被拒绝。SQLite 支持、磁盘空间与权限故障使用单独的错误码。
- Failure display: failed model responses add a Main error event; failed system messages, collaboration tools and `update_steps` show their recorded error. / 失败显示：失败的模型响应新增 Main 错误事件；失败的系统消息、协作工具与 `update_steps` 显示已记录的错误。
- Workspace inheritance: a recorded but unusable workspace is no longer replaced by the parent's. / 工作区继承：已记录但无法使用的工作区不再由父会话的工作区代替。
- BigInt reads: set on the summary query instead of the `DatabaseSync` constructor, and tested on the queried column. / BigInt 读取：改在摘要查询上设置，不再依赖 `DatabaseSync` 构造选项，并针对实际查询的列测试。

The subsequent integration with `c3d04c3` addressed missing cleanup warnings using simulated removal failures. The server logs each affected directory even during discovery. History reports each warning on stderr, after the endpoint when startup succeeds. See `test/antigravity-cleanup.test.js`. / 随后与 `c3d04c3` 集成时，已使用模拟删除失败的测试解决清理告警漏报。项目发现阶段也会逐个记录残留目录。History 在 stderr 逐项输出告警，成功启动时先输出服务地址。见 `test/antigravity-cleanup.test.js`。

The [CLI 1.0.16 evidence](../../design-docs/antigravity-native-sessions.md#validation-and-open-empirical-gaps--验证与待实证缺口) resolved the `write_to_file` question. Compact write requests and matching `CODE_ACTION` results now feed file activity and patch counts. / [CLI 1.0.16 实测记录](../../design-docs/antigravity-native-sessions.md#validation-and-open-empirical-gaps--验证与待实证缺口) 确认了 `write_to_file` 的参数。紧凑版写文件请求及匹配的 `CODE_ACTION` 结果现已用于文件活动和补丁统计。

Deferred, each without a real sample that triggers it: / 延期处理，均无能触发问题的真实样本：

| Finding / 发现 | Impact / 影响 | Reopen when / 重启条件 |
| --- | --- | --- |
| A structured `error` value is not shown / 结构化 `error` 未显示 | The reason is visible only in Raw, and a record without `status: 'ERROR'` is not marked failed. / 原因仅在 Raw 中可见；未标 `status: 'ERROR'` 的记录不会标记为失败。 | A sanitized record has a non-string `error`. / 获得含非字符串 `error` 的脱敏记录。 |
| A failed response with an unanswered tool call counts as two issues / 带无结果工具调用的失败响应计为两个问题 | The issue and failed-command counts are one too high. / 问题数与失败命令数各多计一个。 | A sanitized failed response carries tool calls. / 获得带工具调用的失败响应脱敏样本。 |

Executed on Windows with Node 24.22.2, base `d37b236`. The suites ran in a copy of the working tree on a local NTFS drive; only this plan and one wording line in the design doc changed afterwards. / 在 Windows、Node 24.22.2、基线 `d37b236` 上执行。测试在本地 NTFS 盘的工作区副本中运行；此后仅修改了本计划与设计文档中的一处措辞。

- [x] Full Node suite / 完整 Node 测试: **3,938 tests: 3,908 pass, 1 fail, 29 skipped**. The failure is `test/release-publish-guard.test.js:38`, which finds npm 11.19.1 beside the local `node.exe` instead of the pinned 12.0.2. / 唯一失败为 `test/release-publish-guard.test.js:38`：它找到的是本机 `node.exe` 旁的 npm 11.19.1，而非固定版本 12.0.2。
- [x] `e2e/antigravity.test.js` **2/2**, `e2e/browser-detail.test.js` **36/36**.
- [x] `e2e/browser-source-switching.test.js`: **65/68** in the copy. The other 3 pass in the original checkout on the same code. They fail in the copy because its long path widens the source panel under the project list; unmodified `d37b236` fails the same 3 at the same path length. / 副本中 **65/68**；其余 3 项在原 checkout 的相同代码上通过。它们在副本中失败，是因为副本路径较长，使来源面板变宽并伸到项目列表下方；未修改的 `d37b236` 在相同路径长度下同样失败这 3 项。
- [x] `scripts/package-smoke.js`: passed for all 8 sources. / 8 个来源全部通过。
- [x] Concurrent-writer check of metadata capture (WAL and rollback journal): no read lost sessions silently; retries were exhausted only with a write every 20 ms. / 元数据采集的并发写入检查（WAL 与回滚日志）：没有一次读取静默丢失会话；仅在每 20 毫秒写入一次时出现重试用尽。
- [x] Independent static review of the revised diff, and of the fixes made after it: no must-fix finding. / 对修订后差异及其后续修复的独立静态审阅：无必须修复项。
- [ ] CI has not run; nothing is committed yet. / CI 尚未运行，改动尚未提交。

### Pre-commit review revision (2026-12-28) / 提交前审阅修订（2026-12-28）

A fresh independent pre-commit review of the full candidate diff on `d37b236` caught one `Must fix` contract violation and three bounded cleanups, all resolved and re-verified: / 对 `d37b236` 上完整候选差异的独立提交前审阅发现 1 项必须修复的契约问题与 3 项有界清理，现已全部修复并复验：

- **Detail DTO contract safety (`src/antigravity-detail.js`)**: Removed the redundant raw `bounded(detail)` wrapper that ran `sanitizeLogicalDetailValue` over structured DTO sections (which could rename trailing schema keys like `targetLinks` / `expanded` or inject marker strings into `targetLinks[]` when rendered HTML or extra fields exceeded 160k chars, causing `LOGICAL_DETAIL_CONTRACT_VIOLATION`). Bounded leaf strings directly (`display(...)` in `notice`, `kv`, and `collaboration` fields), capped `extractCollaborationTargets` at 64 targets while filtering sanitizer omission markers, placed `targetLinks` before rendered HTML and `expanded` before `raw_json.value`, and relied on the shared `sanitizeStructuredLogicalDetailDto` boundary. / 移除对已结构化 DTO 区段重复施加的原始 `bounded(detail)` 包装，改由叶级脱敏限长与共享 `sanitizeStructuredLogicalDetailDto` 边界兜底；`collaboration` 目标上限收束至 64 并过滤 sanitizer 省略标记，前置 `targetLinks` 与 `expanded`。
- **Diagnostic interpolation, schema & path hardening**: Moved `ANTIGRAVITY_SOURCE_BUSY` from `sourceFailureKeys` to `renderSourceDiagnostics().explanations` in `src/browser/app.js` so `{source}` is always interpolated; rejected composite primary keys on `conversation_summaries` in `src/antigravity-metadata.js` (`Boolean(col?.pk)`); rejected `[\\/\0]` in `validSourceFile` (`src/antigravity.js`); replaced machine-local repository paths in tests and docs with generic synthetic paths. / 将 `ANTIGRAVITY_SOURCE_BUSY` 移入 `renderSourceDiagnostics().explanations`；在 `conversation_summaries` schema 校验中拒绝复合主键；加固 `validSourceFile`；将测试与文档中的本机路径替换为通用合成路径。
- **Executed verification (Windows, Node 24.22.2, npm 12.0.2, locally built assets then restored)**:
  - [x] `scripts/build-client.js` & `--check`: passed (`Generated assets are current.`), then restored `public/assets/app.js` and `public/vendor/highlightjs/highlight.min.js` from `HEAD` (`git diff --check` exit 0).
  - [x] Focused 19-file Node suite (all 4 `antigravity*`, 3 `qoder*`, `sqlite-errors`, `build-boundary`, `cli`, `empty-reasoning`, `package`, `project-path-context`, `session-query-store`, `source-adapter-conformance`, `source-switch`, `i18n`, `static-overlay`, `logical-detail-contract`): **248 tests: 247 pass, 0 fail, 1 skipped** (POSIX-on-Win32).
  - [x] `e2e/antigravity.test.js`: **2/2 pass, 0 fail**.
  - [ ] CI has not run yet. / CI 尚未运行。

### Static review of the first implementation (`@verifier`, read-only) / 首版静态审查（只读）

- Storage and metadata (`src/antigravity-storage.js`, `src/antigravity-metadata.js`): verified `readBigInts: true`, `allowExtension: false`, `PRAGMA query_only = ON`, no `conversations_fts` / `raw_summary` queries, UTF-8 byte+char SQL guards, `O_NOFOLLOW`/`lstat`/`realpath` symlink rejection, pure lexical `decodeFileUriToProjectPath`, parent conflict fail-closed, ancestor cycle protection (depth 16), and `finally` rollback/close/dispose. Non-blocking notes: control-char check inspects raw URI and UNC server/share (documented); `conversation_parents` query uses `LIMIT 2` assuming PK uniqueness. / 存储与元数据通过全部安全与生命周期不变量核验；非阻塞备注已记录在设计文档中。
- Logical, detail, and adapter (`src/antigravity-logical.js`, `src/antigravity-detail.js`, `src/antigravity.js`): verified `source-adapter-contract.js` (`legacyRawLookup: 'unsupported'`, no legacyRaw validation hooks, empty `legacyRawOwners`, sync read-only validators), `canonical-contract.js`, `logical-detail-contract.js`, empty-reasoning Protocol isolation, conservative `K===1 && M===1` vs `K>1` pairing + bidirectional `event_refs`, iterative `projectSearchJson`, `createTranscriptMarkdownRenderer` + `withMarkdownSource` (readback preserved via `copyDetailReadback`), no SQLite/`annotations/` reopen on materialize/detail/raw, and structured-only `collaboration.targetLinks` (4 states). / 逻辑、详情与适配器通过全部契约核验。
- Integration and tests: audited diffs across 9 runtime/packaging files, 13 existing tests (including `test/static-overlay.test.js:37` hash updated to `69ec64c1fbe25ad8a922eaf7cd6c4bb6d3b71158749273bf4e75898897fa17d7` solely because `state` JSON now exposes `antigravity`), and `e2e/antigravity.test.js`. / 集成与测试差异核验通过。
- Bilingual docs (9 files): EN/ZH aligned, machine IDs untranslated, both review nits resolved (`ANTIGRAVITY_METADATA_UNAVAILABLE` annotation parenthetical removed; outdated `npm 11.19.1` wording updated), **106 relative markdown links checked, 0 broken**, and `docs/exec-plans/active/2026-11-13-history-retrieval-next-rounds.local-draft.md` left untouched (`??`). / 双语文档 9 个文件核验通过，106 条相对链接零失效，既有本地草稿未触碰。

### Executed checks for the first implementation (`@verifier` unless noted) / 首版已执行检查

- [x] `node --test test/antigravity-storage.test.js test/antigravity-metadata.test.js`: **18 pass, 0 fail, 0 skipped** (exit 0; includes `conversations_fts` int64 `readBigInts: true` regression).
- [x] `node --test test/antigravity-logical.test.js test/antigravity.test.js`: **8 pass, 0 fail, 0 skipped** (exit 0).
- [x] Focused suite (`test/i18n.test.js`, `test/empty-reasoning.test.js`, `test/source-adapter-conformance.test.js`, `test/build-boundary.test.js`, `test/cli.test.js`, `test/source-switch.test.js`, `test/session-query-store.test.js`, `test/project-path-context.test.js`): **132 pass, 0 fail, 1 skipped** (POSIX-on-Win32, exit 0).
- [x] `test/package.test.js` (with pinned npm 12.0.2 on `PATH`): **16 pass, 0 fail** (exit 0).
- [x] `scripts/build-client.js` (run by `@integration`, exit 0) & `node scripts/build-client.js --check` (exit 0, `Generated assets are current.`).
- [x] Playwright E2E (Chromium on local NTFS): `e2e/antigravity.test.js`, `e2e/browser-source-switching.test.js`, `e2e/browser-detail.test.js` — **106 pass, 0 fail, 0 skipped** (exit 0, 143.99s).
- [x] Full Node suite (`npm@12.0.2` on `PATH`, `node --test "test/*.test.js"`): **3,929 tests: 3,897 pass, 3 fail, 29 skipped, 0 cancelled** (exit 1, 368.09s). Zero Antigravity regressions; the 3 non-Antigravity failures are listed below under Blocked / Unrun / Non-regression failures.
- [x] `git diff --check`: **exit 0**.
- [x] Generated browser asset restored (`@integration`): only `public/assets/app.js` was modified and restored with `git checkout -- public/assets/app.js` (`public/vendor/highlightjs/highlight.min.js` was unmodified); post-restore `diff --check` exit 0.

### Blocked, load-timeout, and unrun checks / 受阻、超时及未运行检查

- **Environment-blocked (2 failures in full Node suite)**:
  - `test/history-eval-scope.test.js:131`: pre-existing `EISDIR` on `fs.symlink` on an external USB drive.
  - `test/release-publish-guard.test.js:38`: expected `npm 12.0.2`, actual `11.19.1` (resolves `npm` beside the local `node.exe` rather than the pinned npm 12.0.2 bin directory).
- **Load-timeout flake (1 failure in full Node suite)**:
  - `test/browser-test-profile.test.js:101`: `spawnSync ETIMEDOUT` under full-suite load; `@integration` re-ran it alone with **9 pass, 0 fail, 1 skipped**. `@verifier`'s isolated re-run timed out on a 60s permission prompt and was not retried.
- **Unrun in this pass**:
  - `scripts/package-smoke.js` (`test:package`) and the broader `test:browser` matrix outside the 3 E2E files above.
  - CI has not run yet (no commit/push yet).

## Open empirical gaps / 待实证缺口

Tracked in detail in [antigravity-native-sessions.md](../../design-docs/antigravity-native-sessions.md#validation-and-open-empirical-gaps--验证与待实证缺口): real subagent samples are still needed to confirm `parent_conversation_id` vs `conversation_parents` precedence and `invoke_subagent`'s `GENERIC` result shape, plus compact truncation shapes, `pbtxt` permission/key variations, token/cache accounting semantics, and non-Windows/desktop/IDE layouts. / 详见设计文档缺口表：仍需真实子会话样本核验 `parent_conversation_id` 与 `conversation_parents` 的优先级以及 `invoke_subagent` 的 `GENERIC` 返回结构，并待核验紧凑版截断形态、`pbtxt` 权限与键、token／缓存计量语义及跨平台／桌面／IDE 布局。
