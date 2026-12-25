# Cross-harness evidence integrity / 跨来源证据完整性

Base / 基线 `work@209a8d1009ad51daf3ce24174bfecb670169184a`. Node 24.19.0, Linux. The clean checkout lacked both new tests. Restored the verified handoff patch once. / 干净工作树缺少两个新增测试，核对后恢复一次交接补丁。

## Development branch integration / 开发分支整合

The original review and test counts below apply to the handoff base. Integration on `v0.3.0-development@ffca9e1d6718a541f6ed8d83685942dcfe3b0a63` preserves the newer path policies, Claude SDK guard, DeepSeek native handoffs and stopped patch outcomes, and pi compact reading with its distinct cancellation state. The history snapshot visitor uses the same diagnostic summary as status. / 下文原审查与测试计数对应交接基线。整合到开发分支时保留了新版路径策略、Claude SDK 格式隔离、DeepSeek 原生转交与补丁停止状态，以及 pi 紧凑阅读和独立的取消状态。history 快照访问与状态查询使用同一诊断摘要。

On the development branch the 28 original probes, 15 DSH comparisons, nine Claude cases and both deep HTTP readbacks passed. The Claude comparison requests full presentation explicitly because compact references need a context. Additional tests cover direct operation metadata and shell outcomes after ID reuse. These synthetic inputs exercise reader decisions. Real-world production of conflicting records and extreme nesting remains unverified. / 开发分支上原始 28 项探针、15 组 DSH 对照、9 组 Claude 实验及两项深层 HTTP 回读均通过。紧凑引用需要上下文，因此 Claude 对照显式请求完整模式。新增测试覆盖复用 ID 后的直接操作元数据和命令状态。合成输入验证读取器行为，冲突记录及极深嵌套的实际产生路径尚未证实。

## Work and ownership / 分工与进度

- A · Restored DeepSeek selection (01–02) and Claude integrity (09–16). Review B verified the four follow-up fixes. / 已恢复 DeepSeek 选择与 Claude 完整性修复，四处后续修订已通过审查 B。
- B · Pi worker owns pi adapter and tests (20–21 first, then 18–19, 22–24). DeepSeek worker owns call correlation and tests (04–08, 25). / Pi 与 DeepSeek 各负责对应适配器和回归，优先搜索脱敏，再处理归属。
- C · Diagnostics worker owns Claude selection and history coverage (03, 17, 28). Depth worker owns Claude projection and DeepSeek Detail (26–27). / 诊断负责 Claude 候选与 history 覆盖，深度处理负责 Claude 投影与 DeepSeek 详情。
- Coordinator owns contracts, documentation, integration, verification and risk decisions. Reviewers receive frozen patches without implementation history. / 主控维护契约、文档、整合、验收及风险决策。审查者在独立上下文中核对固定补丁。

## Shared rules / 共享规则

- Keep unowned evidence in Protocol/Raw. Preserve searchable text beyond previews, redact embedded media from search, verify source bytes on explicit reads. / 归属不明的证据保留在 Protocol／Raw。全文检索独立于预览上限，媒体不进检索，显式回读校验来源字节。
- 06/08 · For v4 ordinary append, reject a conflicting turn, step or explicit call reference. Match nested operations within the same seed segment and require a local root. Keep completed ID reuse. / v4 普通追加拒绝冲突的轮次、步骤或显式调用引用。嵌套操作须有本段根调用，不跨继承边界。已完成调用允许复用 ID。
- 03/17/28 · Use index diagnostics once with callback fallback. Quarantine conflicting copies and report only affected projects. 24 · Distinguish source truncation from viewer clipping and link back to Raw. / 索引诊断只计一次，缺失时回退到回调。冲突副本隔离，只对受影响项目报告。来源截断与展示截断分开，并引导回读 Raw。

## Evidence / 证据

Original synthetic baseline probes passed 5/28. Recovered regression files passed 16/16. Review A covers the restored patch including both tests (SHA-256 `8ecd7784996d84d257b737635e3056620f82bc9a88b044047025bf28a61de903`). / 原始合成探针在基线通过 5/28。恢复的两个回归文件通过 16/16。审查 A 包含恢复的完整补丁及两个测试文件。

The coordinator reproduced both supplied experiment logs on the clean base, including the pinned upstream DSH `687f282` validation, recovery and fork code. These synthetic cases establish reader behavior only. Review A also reproduced four gaps beyond the probes. Added tests cover non-regular DeepSeek replacements, redaction collisions in Claude notices, duplicate result blocks and missing warm Raw files. / 主控在干净基线上复现两份实验日志，包括固定版本 DSH 的校验、恢复与分叉。合成样本只说明读取行为。审查 A 还复现了四个探针外问题，新增测试覆盖 DeepSeek 非常规文件替换、Claude 通知脱敏碰撞、重复结果块及热读文件缺失。

## Regression map / 回归映射

Each row names a test file under `test/` without its `.test.js` suffix. A star marks an original passing control. / 每行给出 `test/` 下的测试文件名，省略 `.test.js`。星号标明原已通过的对照。

| ID / 编号 | Test / 测试 | Assertion / 断言 |
| --- | --- | --- |
| 01 | deepseek-harness-index-selection | Recheck project, identity and generation before admission / 接纳前复核项目、身份和代际 |
| 02 | deepseek-harness-index-selection | Isolate same-project directory conflicts / 隔离项目内跨目录 ID 冲突 |
| 03 | history-source-coverage | Count one bad DeepSeek header once / 坏头部只计一次 |
| 04 ★ | deepseek-harness-call-ownership | Same step, exit 7 fails / 同步骤退出 7 计失败 |
| 05 | deepseek-harness-call-ownership | Keep both pending calls and the ambiguous receipt / 保留两个待完成请求和歧义回执 |
| 06 | deepseek-harness-call-ownership | Reject both 2/1 and 1/2 against 1/1 / 分别拒绝轮次和步骤冲突 |
| 07 | deepseek-harness-call-ownership | Separate receipts and metadata after completed ID reuse / 调用完成后复用 ID，分开归属回执和元数据 |
| 08 | deepseek-harness-call-ownership | Four unowned variants and child-owned roots / 四组归属不足与子段自有根对照 |
| 09 ★ | claude-integrity | Distinct stops after 15,999 characters / 15,999 字符后区分通知 |
| 10 | claude-integrity | Distinguish 16,000-character prefixes and redacted stops, merge true mirrors / 长前缀和脱敏后仍判别不同终态，合并真实镜像 |
| 11 | claude-integrity | Keep prefix when parent excluded / 父会话被过滤时保留前缀 |
| 12 | claude-integrity | Resolve request and result blocks separately / 分别核对请求和结果块 |
| 13 | claude-integrity | Reject non-string call identities / 拒绝非字符串调用身份 |
| 14 | claude-integrity | Null code allows valid alias / 空退出码回退有效别名 |
| 15 | claude-integrity | Warm HTTP Raw accepts appends and rejects media rewrites or removal / 热读允许追加，拒绝媒体改写及文件缺失 |
| 16 | claude-integrity | Simulated adjacent 64-bit device and inode values / 模拟相邻 64 位设备号及 inode |
| 17 | history-source-coverage | Nine project cases, bounded diagnostics and parent-derived scope / 九组项目对照、有界诊断与父级归属 |
| 18 ★ | pi | Isolate a valid sibling result / 隔离合法兄弟分支结果 |
| 19 | pi | ID-less receipts stay outside pairing and recency / 缺 ID 的回执不参与配对及时间计算 |
| 20 | pi | Exclude base64 payloads and keep captions / 排除 base64 载荷并保留说明 |
| 21 | pi | Redact argument errors in search and excerpts / 参数错误在搜索及摘录中脱敏 |
| 22 | pi | Match quoted and multiline text in project and history / 项目及 history 命中引号和跨行文本 |
| 23 | pi | Only boolean true cancels a command / 只有布尔真值代表取消 |
| 24 | pi, `e2e/pi.test.js` | Distinguish both limits, search the tail and open Raw / 区分两种截断，搜索尾词并打开 Raw |
| 25 ★ | deepseek-harness-call-ownership | Find the 17,000-character configuration suffix / 命中 17,000 字符后的配置尾词 |
| 26 | tool-argument-depth | Keep deep Claude inputs in Main, Protocol and Raw alongside healthy sessions / 保留各层 Claude 深层输入及正常会话 |
| 27 | tool-argument-depth | Read deeply nested DeepSeek arguments in Detail / 可读 DeepSeek 深层参数详情 |
| 28 ★ | history-source-coverage | Unsupported pi version counted once / 不支持的 pi 版本只报告一次 |

## Review and acceptance / 审查与验收

Review B covers the corrected A and the call/branch changes, including all new tests and both browser sizes (SHA-256 `e7ecc0eb5b01b4c18584cc04f6e7518fa3c03da5aa002565cca29210a1122571`). / 审查 B 覆盖修订后的 A、调用与分支改动、对应新增测试及两种浏览器尺寸。

Review B isolated two more cases. A v4 receipt referencing an older call could consume a later request, including across a fork. Completed ID reuse also hid unambiguous operation metadata. The DeepSeek worker owns both corrections and their tests. / 审查 B 另复现两例。引用旧调用的 v4 回执可能错误结算后续请求，分叉后也会发生。已完成调用复用 ID 还会隐藏归属明确的操作元数据。DeepSeek 负责修订两处并增加测试。

Review C covers the integrated diagnostic, deep JSON and documentation changes (SHA-256 `88217e94427218f520ac3853a2c3f414bff9e53e6b6943b17bb6b0186de67758`). / 审查 C 核对整合后的诊断、深层 JSON 及文档变化。

Review C reproduced missing diagnostics for a pointer child without cwd and a Protocol search regression for deep `user_tool_use` evidence. The correction keeps conflict reporting independent from admission and projects Protocol evidence from the original block. / 审查 C 复现了指针分叉子会话无 cwd 时漏报冲突，以及深层 `user_tool_use` 在 Protocol 搜索中丢失。修订将诊断与接纳分开，并从原始块生成 Protocol 的检索证据。

Review D rechecked both DeepSeek corrections and identified a related case with a new ID citing another call (SHA-256 `06bae3be9aee64afca163f042d85a36deab78d53a23edef1a8913d8e50fb14a4`). The worker added regressions in both the original and child segments. Reference-free standalone receipts still retain their own Main evidence. / 审查 D 复核两处 DeepSeek 修订，并发现新 ID 引用其他调用的情况。已为原段与子段补回归，无引用的独立回执仍保留自身 Main 证据。

Local integration passed 28/28 original probes, 15 upstream comparisons, nine Claude scope cases and two deep HTTP readbacks. The original controls still pass. The upstream comparison includes five fork cuts plus synthetic child extensions. / 本地整合通过原始探针 28/28、上游对照 15 组、Claude 范围实验 9 组及深层 HTTP 回读 2 项。原有对照仍通过。上游对照包括五个分叉切点及合成的子段追加。

Review E verified the complete integration patch and its 30 file hashes (SHA-256 `6771021714784e29dcd359f703d71b8842b1ce3322bfb7521d566cf34232d5bf`). It checked the revised ownership and diagnostic paths, the bilingual changes and all regression mappings. All 17 focused tests passed. A separate 23-conflict probe confirmed a 20-item sample, 23 callbacks on strict reuse and a reduction to 22 after removing a parent link. No open findings remained. / 审查 E 核验完整整合补丁与 30 个文件摘要，检查归属和诊断修订、双语变更及回归映射。17 项聚焦测试通过。另用 23 个冲突验证样本上限 20、严格复用时的 23 次回调及移除父级链接后的 22 条诊断。无未处理发现。

All six mapped test files passed (98/98) on an independent application of the integration patch. The bundle check, three DeepSeek HTTP profile samples and the installed package smoke for all four sources passed. The package smoke included history status, search, context, read, Raw and open. / 在独立应用整合补丁的目录中，映射的六个测试文件通过 98/98。构建产物校验、DeepSeek 三组 HTTP 性能样本及四种来源的本地安装包冒烟均通过。安装包覆盖 history 状态、检索、上下文、读取、Raw 和打开操作。

The full Node suite passed 1,955/1,955. The first run missed the existing 100 ms cancellation bound in ProjectQueryStore. Its file passed 7/7 in isolation, then the full suite passed without changes. / 完整 Node 套件通过 1,955/1,955。首轮 ProjectQueryStore 取消检查超过现有 100 毫秒门限。该文件单独运行通过 7/7，随后原样重跑全量通过。

All 16 affected browser checks passed, including pi at 1440 and 390 pixels. Of 40 extra Codex history checks, 39 passed under their usual timeouts across runs. The project-search drilldown timed out on both the base and the revised tree at 10 seconds per action. It passed in an isolated copy with the action timeout set to 60 seconds and unchanged assertions. The Playwright download returned 403, so the main run used system Chromium 154. / 受影响的 16 项浏览器检查均通过，含 pi 的 1440 和 390 像素视口。额外 40 项 Codex history 检查中，含复跑的 39 项在原时限内通过。项目搜索跳转在基线与当前版本均超过单步 10 秒上限，在隔离副本仅将上限改为 60 秒后原断言通过。Playwright 下载返回 403，主要检查使用系统 Chromium 154。

## Limits / 限制

Claude warm Raw reads verify the whole accepted prefix. Large transcripts can require more I/O. When both a leading foreign Session reference and shared UUIDs suggest materialized ancestry, pointer-only diagnostics can undercount mixed evidence. / Claude 热读 Raw 校验已接纳的完整前缀，大会话会增加 I/O。若开头引用其他会话且共享 UUID，可能存在物化祖先关系，单靠指针诊断可能少报此类混合证据。

Linux synthetic inputs only. The 64-bit identity test simulates stat. No native Windows or macOS run, complete browser matrix, remote CI, private transcript inspection or publication. / 仅在 Linux 上使用合成数据。64 位身份测试模拟 stat。未运行原生 Windows 或 macOS、完整浏览器矩阵及远程 CI，未检查私人转录或发布。
