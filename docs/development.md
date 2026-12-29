# Develop from source / 源码开发

The installed CLI supports Node.js 22 or newer on a supported LTS line (Node.js 24 recommended). Source development and release work deliberately require **Node.js `^22.22.2 || ^24.15.0` and exactly npm `12.0.2`**, because npm 12 enforces the reviewed dependency install-script policy. Codex and DeepSeek compressed artifacts need built-in `node:zlib` Zstandard support, available on these development releases; uncompressed artifacts remain readable without it. / 安装后 CLI 支持仍受支持的 LTS 系列中的 Node.js 22 或更新版本（推荐 Node.js 24）。源码开发与发布有意严格要求 **Node.js `^22.22.2 || ^24.15.0` 与精确 npm `12.0.2`**，因为 npm 12 执行经过审查的依赖安装脚本策略。Codex 与 DeepSeek 压缩工件需要内置 `node:zlib` Zstandard 支持，这些开发版本均提供；未压缩工件在缺少该能力时仍可读。

## Toolchain and dependencies / 工具链与依赖

For current unreleased source work, clone `v0.3.0-development` and record its exact commit. These commands leave the terminal outside the checkout so the toolchain bootstrap below runs in the correct place. / 当前未发布功能的源码开发克隆 v0.3.0-development，并记录精确提交。以下命令不会进入 checkout，使后续工具链 bootstrap 在正确位置运行。

```sh
git clone --branch v0.3.0-development https://github.com/Yijia-Zhou/session-analyzer.git
git -C session-analyzer rev-parse HEAD
```

For historical 0.2.1 reproduction, choose `--branch v0.2.1` and follow [that immutable tag's guide](https://github.com/Yijia-Zhou/session-analyzer/blob/v0.2.1/docs/development.md). That tag has no `dev` script: after its setup, use `npm run build` followed by `npm start`. / 复现历史 0.2.1 时选择 v0.2.1 分支参数，并遵循[该不可变 tag 的指南](https://github.com/Yijia-Zhou/session-analyzer/blob/v0.2.1/docs/development.md)。该 tag 没有 dev 脚本：完成其配置后先构建，再运行 npm start。

If Windows PowerShell blocks `npm.ps1`, invoke `npm.cmd` for the npm commands below, including setup and `npm.cmd --version`. Leave the execution policy unchanged. / 若 Windows PowerShell 拦截 `npm.ps1`，下列 npm 命令（包括环境配置与 `npm.cmd --version`）请改用 `npm.cmd`。保留现有执行策略。

Before any repository-local `npm install`, `npm ci`, or `npm run`, select supported Node.js and bootstrap the exact npm CLI globally **from a directory outside this checkout**. This first npm command updates the toolchain without installing project dependencies: / 执行仓库内任何 `npm install`、`npm ci` 或 `npm run` 前，先选择受支持 Node.js，并**从 checkout 之外的目录**全局 bootstrap 精确版本 npm。第一条 npm 命令只更新工具链，不安装项目依赖：

```sh
node --version
npm install --global npm@12.0.2 --ignore-scripts --registry=https://registry.npmjs.org/
npm --version
```

Return to the checkout only after the bootstrap. Do not continue unless Node satisfies `^22.22.2 || ^24.15.0` and npm prints exactly `12.0.2`. Install locked dependencies under the strict default-deny script policy: / 完成 bootstrap 后再返回 checkout。Node 不满足 `^22.22.2 || ^24.15.0` 或 npm 未输出精确 `12.0.2` 时不要继续。按严格默认拒绝脚本策略安装锁定依赖：

For the fresh clone above, enter it with `cd session-analyzer`; for an existing checkout, return to its own directory. / 对上述新克隆执行 `cd session-analyzer`；已有 checkout 则返回其实际目录。

```sh
npm ci --strict-allow-scripts --registry=https://registry.npmjs.org/
npm install-scripts ls --json
```

The final command must report no pending install scripts. `package.json#allowScripts` records reviewed allow/deny decisions and `.npmrc` enables strict enforcement; never use `--dangerously-allow-all-scripts` to pass a gate. See the [release runbook](design-docs/npm-release-runbook.md) for the full policy and publication procedure. / 最后一条命令必须报告没有待处理安装脚本。`package.json#allowScripts` 记录经过审查的允许／拒绝决定，`.npmrc` 启用严格执行；不得用 `--dangerously-allow-all-scripts` 让门槛通过。完整策略与发布流程见[发布运行手册](design-docs/npm-release-runbook.md)。

<a id="source-startup"></a>

## Build, start, and verify / 构建、启动与核验

Run `npm run dev -- --repo <project>` in the Analyzer checkout. This builds the checkout and starts a foreground server. Quote paths with spaces. The target project (`--repo`) identifies the recorded work. The selected Transcript Source reads its own transcript root, such as Codex's `--codex-home`. / 在 Analyzer checkout 中运行 `npm run dev -- --repo <project>`，构建当前源码并前台启动服务。含空格的路径要加引号。目标项目（`--repo`）标识要查看的工作，所选转录来源读取各自的转录根，例如 Codex 的 `--codex-home`。

```sh
npm run dev -- --repo /path/to/project
```

```powershell
git rev-parse HEAD
npm.cmd run dev -- --repo 'C:\projects\target project' --source codex --codex-home 'C:\transcript roots\codex' --port 17891
```

Direct `node server.js` and `npm start` serve existing assets. Run `npm run build` successfully first, including after switching branches. For the installed CLI, follow the [version-specific startup guide](usage/agent-quickstart.md). / 直接运行 `node server.js` 和 `npm start` 使用已有资产，须先成功执行 `npm run build`，切换分支后也一样。已安装的 CLI 请按[对应版本的启动指南](usage/agent-quickstart.md)操作。

To restart after a code change, press Ctrl+C in the known foreground server's own console, wait for it to exit, then rerun the command. A port, PID or process name alone cannot establish ownership. If unsure, leave the listener running and choose another free `--port`. / 代码变更后需要重启时，在确认属于该前台服务的控制台按 Ctrl+C，等它退出后重跑命令。仅凭端口、PID 或进程名无法确认归属。无法确认时保留原监听进程，使用 `--port` 选择其他空闲端口。

Check that Node is available, the build succeeds and the new process prints its URL and stays running. Stop verification on early exit or bind failure, even if the port answers HTTP. Open the printed URL (default `http://127.0.0.1:17890/`). Without `--repo`, select a project in the browser. Use [bounded startup checks](usage/agent-quickstart.md#verify-indexing) to verify the job, source, root, project, diagnostics, Session count and a Timeline → Detail → Raw read. / 确认 Node 可用、构建成功、新进程打印 URL 并持续运行。若提前退出或绑定失败，即使该端口有 HTTP 响应也要停止验收。打开打印的 URL（默认 `http://127.0.0.1:17890/`）。未传 `--repo` 时在浏览器选择项目。按[有界启动核验](usage/agent-quickstart.md#verify-indexing)检查任务、来源、根、项目、诊断、会话数以及一次时间线 → 详情 → Raw 阅读。

| Task / 任务 | Command / 命令 |
| --- | --- |
| Node tests / Node 测试 | `npm test` |
| Serial phase coverage measurement / 顺序阶段覆盖量测 | `npm run test:profile-coverage` |
| Install Chromium / 安装 Chromium | `npm run browser:install` |
| Browser coverage / 浏览器覆盖 | `npm run test:browser` |
| Browser test timing / 浏览器测试耗时 | `npm run test:browser:profile -- --concurrency=2` |
| Installed-package smoke / 安装包 smoke | `npm run test:package` |
| Repeatable non-browser release gate / 可重复非浏览器发布门槛 | `npm run release:check` |

Ordinary development PRs omit the two generated asset changes; see [asset workflow](design-docs/browser-asset-workflow.md) for build/test/restore order and release exceptions. Rebuild before local browser or package tests. / 普通开发 PR 不提交两份生成资产的变更；构建／测试／恢复顺序与发布例外见[资产流程](design-docs/browser-asset-workflow.md)。本地浏览器或安装包测试前重新构建。

Package smoke packs the project, installs the tarball into a fresh temporary project, checks CLI help, and starts the packaged server. `release:check` checks generated assets, runs the full Node suite, and repeats package smoke; browser coverage remains a separate CI/local release requirement. Follow the release runbook for the remaining release gates. / Package smoke 打包项目，将 tarball 安装到全新临时项目，检查 CLI help 并启动包内服务。`release:check` 检查生成资产、运行全部 Node 测试并重复 package smoke；浏览器覆盖仍是独立的 CI／本地发布要求。其余发布门槛遵循发布运行手册。

<a id="validation-scope"></a>

## Validation scope / 验证范围

<a id="runtime-validation-principles"></a>

### Runtime validation principles / 运行时校验原则

- **Validate at meaningful boundaries.** Retain runtime checks for external inputs, source evidence, ownership, cross-representation consistency, privacy, resource limits, cancellation and revision safety. / **在关键边界进行校验。** 保留外部输入、来源证据、归属、跨表示一致性、隐私、资源限制、取消及 revision 安全所需的运行时检查。
- **Enforce internal implementation conventions during development.** When a check only verifies read-only behavior or another implementation convention of a fixed repository-owned callback or helper, prefer development tests, CI and review. When moving a check to development, use focused tests that exercise the actual implementation. / **在开发阶段验证内部实现约定。** 如果检查仅用于验证仓库内固定回调或辅助函数的只读性等实现约定，优先使用开发测试、CI 和审查。将检查移到开发阶段时，用聚焦测试覆盖实际实现。
- **Reuse validation when its assumptions still hold.** Before adding, removing or moving a check, identify the guarantee it provides, how that guarantee could fail under supported conditions, and whether an existing boundary provides equivalent protection. Reuse an earlier validation only when it covers the same facts and its assumptions still hold on the relevant call paths and at the point of use. Keep a recheck when it detects changes between the checks or preserves required rejection timing. / **在校验前提仍成立时复用结果。** 新增、移除或移动检查前，明确它提供的保障、该保障在受支持条件下可能怎样失效，以及已有边界是否提供等价保护。只有当先前校验覆盖同一事实，且其前提在相关调用路径和使用时点仍然成立时，才复用结果。若复查能发现两次检查之间发生的变化，或确保在规定时点拒绝，则保留该检查。
- **Weigh recurring cost and complexity.** Consider execution frequency, traversal scope, latency and memory. Compare the recurring cost of keeping the check with the implementation and maintenance cost of changing it. Require benefits proportionate to any new defensive mechanism or trust tracking. / **权衡持续开销和复杂度。** 考虑执行频率、遍历范围、时延和内存。比较保留检查的持续开销与修改检查的实施及维护成本。新增防御机制或信任追踪应带来相称收益。

### Local validation / 本地验证

For pi reader characterization, run `node scripts/pi-session-profile.js` with other suites paused. Fresh child processes measure a synthetic 4 MiB linear session and a 1,000-entry shared prefix with 16 leaves: physical/projected counts, cold indexing/materialization, first/repeated Detail and project search, memory snapshots and process maximum RSS. `--reader-root=<checkout>` selects another reader checkout. These are descriptive single samples, not timing gates or real-corpus capacity guarantees. / pi reader 量测时暂停其他套件，运行所列脚本。独立新进程测量合成 4 MiB 线性会话及 1,000 条共享前缀、16 个叶的分支树：物理／投影数量、冷索引／物化、首次／重复详情及项目搜索、内存快照及进程最大 RSS。参数可选择另一 reader checkout。结果为描述性单样本，不是时延门槛或真实语料容量保证。

The optional `--suite capacity` pi profile runs eleven bounded fresh-process cases, independently varying bytes, shared-prefix length, branch count, large text/media records and artifact count. It reports physical/projected amplification and actual query temporary-file bytes separately from accounted query bytes. `--list-cases`, repeated `--case NAME`, and `--self-check` support targeted runs; pause other suites while measuring. / pi 可选 capacity 量测集运行十一项有界新进程样例，分别改变字节、共享前缀长度、分支数、大文本／媒体记录及工件数；分别报告物理／投影放大、真实查询临时文件字节及查询核算字节。所列参数支持按需运行，量测时暂停其他套件。

For Codex compressed-reader characterization, run `node scripts/codex-rollout-profile.js` by itself. It generates synthetic 64 MiB streaming input and the same small session in plain/compressed forms, reporting sampled RSS, decode counts, cold indexing, first detail/materialization and warm detail; it is descriptive evidence, not a timing gate or a real-corpus claim. / 定性核验 Codex 压缩 reader 时，单独运行该脚本。它生成合成的 64 MiB 流式输入，以及同一小会话的普通／压缩表示，报告采样 RSS、解码次数、冷索引、首次详情／物化和暖详情；这是描述性证据，不是时延门槛或真实语料声明。

Choose checks for the affected behavior and risk; the command table is not a checklist for every edit. / 按受影响行为与风险选择检查；命令表不是每次编辑都要执行的清单。

For bounded DeepSeek source-reference characterization, run `node scripts/deepseek-reference-profile.js` alone. It runs three fresh-process samples per case under a 256 MiB JS heap ceiling, covering single ranges, scalar/mixed references, and continuous plain/Zstd logs with repeated prefix references and compaction. It reports decode, cold index, materialization, first/warm Detail, post-call heap deltas and process RSS high-water marks. `--reader-root=<checkout>` selects another checkout's reader for comparisons (its dependencies must resolve). These synthetic observations are not timing gates, phase allocation peaks, real-writer evidence or a complete cross-platform capacity study. / 有界量测 DeepSeek 来源引用时，单独运行所列脚本；每种情况在 256 MiB JS 堆上限下执行三次新进程样本，覆盖单区间、标量／混合引用、含重复前缀与 compaction 的连续普通／Zstd 日志。报告解码、冷索引、物化、首次／暖详情、调用后堆增量及进程 RSS 高水位。参数可选择其他 checkout 的 reader 进行比较（依赖须可解析）。合成观察不作为时延门槛、阶段分配峰值、真实 writer 证据或完整跨平台容量研究。

Phase-accounting changes also require `npm run test:profile-coverage`, run with Node/browser suites paused. It measures three sequential 100-row real-HTTP samples and gates their minimum residual at an absolute 5 ms; ordinary concurrent Node tests enforce topology and semantic accounting without a one-shot residual gate. CI runs this separate step only on Node 24 / Ubuntu after `npm test`. See [measurement policy](design-docs/deepseek-readback-measurement.md#current-coverage-policy). / 阶段核算修改还需在暂停 Node／浏览器套件时执行 `npm run test:profile-coverage`。它顺序测量三次 100 行真实 HTTP 样本，以最小 residual 不超过绝对 5 ms 为门槛；普通并发 Node 测试严格检查拓扑与语义核算，不对单次 residual 设门槛。CI 仅在 Node 24／Ubuntu 的 `npm test` 之后执行该独立步骤。详见[量测策略](design-docs/deepseek-readback-measurement.md#current-coverage-policy)。

- Documentation or agent-instruction changes: inspect the diff, check local references and bilingual consistency, and run `git diff --check`. When tests or scripts read document headings or section text, search for those consumers with `rg` and run the affected contract tests; link and syntax checks alone may miss structural dependencies. If a hook or helper changes, check its syntax and exercise its relevant behavior. / 文档或 agent 指令变更：审查 diff，检查本地引用与双语一致性，并运行 `git diff --check`。当测试或脚本会读取文档标题或章节文本时，用 `rg` 搜索这些消费方并运行受影响的契约测试；仅检查链接与语法可能遗漏结构依赖。若修改 hook 或辅助脚本，检查其语法并实际验证相关行为。
- Code changes: run the affected `test/*.test.js` files with `node --test test/<affected>.test.js`. Parser/schema work retains the [schema runbook](design-docs/schema-update-runbook.md)'s evidence and focused-fixture requirements. Shared contracts or unresolved cross-source impact may require the full Node suite. / 代码变更：用 `node --test test/<affected>.test.js` 运行受影响测试。解析器／schema 工作保留 [schema 手册](design-docs/schema-update-runbook.md)的依据与聚焦 fixture 要求。共享契约或尚未排除的跨来源影响可能需要全部 Node 测试。
- Linux browser-opener regression tests require GLib's `gio` (`libglib2.0-bin` on Debian/Ubuntu). They register synthetic `.desktop` handlers only in temporary XDG directories and need no graphical browser or display. Ubuntu Node CI jobs ensure the launcher is installed; other platforms skip these two Linux-only cases and still run the portable delivery test. / Linux 浏览器启动器回归测试要求 GLib 的 `gio`（Debian／Ubuntu 软件包 `libglib2.0-bin`）。测试仅在临时 XDG 目录中注册合成 `.desktop` 处理程序，不要求图形浏览器或显示服务。Ubuntu Node CI 作业保证启动器已安装；其他平台跳过这两个 Linux 专属场景，仍执行跨平台请求交付测试。
- Browser code changes: rebuild with `npm run build`, run `npm run build:check`, and verify the affected interaction; use browser tests when rendering or navigation behavior changes. Package/CLI/distribution changes need the relevant package checks. / 浏览器代码变更：执行 `npm run build` 重新构建及 `npm run build:check`，核验受影响交互；渲染或导航行为变更时使用浏览器测试。包／CLI／分发变更需要相关包检查。
- Release work follows the [release runbook](design-docs/npm-release-runbook.md)'s required gates and existing rules for reusing unchanged CI evidence. This scope guidance does not weaken release or CI requirements. / 发布工作遵循[发布手册](design-docs/npm-release-runbook.md)的强制门槛及已有的未变更 CI 证据复用规则。本范围指南不削弱发布或 CI 要求。

Inspect failures and fix regressions introduced by the change. Once the relevant checks pass, broaden or repeat them only for new changes, failures, or unresolved risks. Report what passed and what remains unverified. / 检查失败并修复变更引入的回归。相关检查通过后，仅因新修改、失败或未解决风险扩大或重复验证。报告已通过内容与尚未验证项。

<a id="review-and-finding-disposition"></a>

### Review and finding disposition / 审阅与发现处置

Start from the reviewed base, the proposed diff and the acceptance criteria for this change. First check whether the claimed behavior occurs and what a reader or caller would experience. Record the trigger and the evidence for it: a normal writer path, a real historical record, a supported import, a synthetic counterexample, or an unverified hypothesis. A synthetic reproduction establishes behavior for that input; frequency and writer reachability need their own evidence. / 从审阅基线、拟提交差异和本次验收条件出发。先核验所述行为能否发生，以及读者或调用方会受到什么影响。说明触发条件和依据，例如正常 writer 路径、真实历史记录、受支持的导入、合成反例或尚待验证的假设。合成复现能证明该输入下的行为；发生频率及 writer 能否实际产生该输入需另有依据。

For a transcript finding reproduced only with a synthetic input, start with the user's task or an automatic operation. Which step in a supported writer or import produces the relevant fields? If size matters, explain how that step could produce the observed count or length in one record. Cite evidence for that path. If a step remains unverified, report “reproduced synthetically, real-world path unverified” and identify the missing step. If the pinned writer rules it out, state which path was ruled out and assess supported imports separately. / 对只有合成复现的转录问题，从用户要完成的任务或系统自动执行的操作说起。受支持的 writer 或导入流程中，哪一步会写出相关字段？若触发依赖数量或长度，还要说明这一步怎样使单条记录达到复现中的规模，并给出该路径的依据。若有环节尚未证实，就写明“已合成复现，实际产生路径尚未证实”，并指出缺少哪一环。若固定版本的 writer 已排除这种输入，说明排除的是哪条路径，再单独评估受支持的导入。

Before calling a finding a merge blocker, also ask what the user or caller loses and which working behaviors a fix could affect. Identify the affected contract, acceptance criterion or gate. A synthetic case that reproduces a contract violation on supported input establishes that failure even without a natural sample. / 将发现判为合并阻塞项前，还要弄清触发后用户或调用方具体失去什么，拟议修复可能影响哪些原本正常的行为，以及受影响的契约、验收条件或门禁。若合成用例能在受支持的输入下复现违反既定契约的行为，即使缺少自然样本，也足以确认该问题。

For example, the Inspector fails to open a synthetic message containing 5,000 audio references with extra per-part metadata. The Codex 0.172 realtime handoff submits transcript text. How thousands of audio file references would accumulate in one message remains unverified. For the synthetic 63,000-character pi entry ID, the pi 1.4.0 generator emits eight hex characters or a full UUID. This rules out that generator as the source of the ID. / 例如，检查器无法打开一条含 5,000 个音频引用、每项均带额外元数据的合成消息。Codex 0.172 的实时语音交接提交转录文本，数千个音频文件引用怎样汇入同一条消息仍待核实。另一个合成用例用了 63,000 字符的 pi 条目 ID。pi 1.4.0 的生成器只会生成 8 位十六进制 ID 或完整 UUID，因此可以排除该 ID 来自这个生成器。[Codex realtime handoff / 实时语音交接](https://github.com/openai/codex/blob/3d86e43b075adeba2193ec5c22ac92f55afd82e6/codex-rs/core/src/session/realtime_handoff.rs#L235) · [pi 1.4.0 entry ID generator / 条目 ID 生成逻辑](https://github.com/earendil-works/pi/blob/v1.4.0/packages/coding-agent/src/core/session-manager.ts#L257-L265)

For a valid finding, distinguish the severity of the defect from the scope of its remedy. Check whether this change introduced the regression. When choosing a fix, consider the existing callers and reading paths it could affect, whether it fits the current scope, and the cost of implementation, testing and maintenance. A confirmed finding can remain open after merge. / 对成立的发现，分别评估缺陷的严重程度和修复的影响范围，并核实是否由本次改动引入回归。选择修法时，考虑它可能影响哪些既有调用方和读取路径、是否属于当前范围，以及实现、测试和维护成本。确认成立的发现可以在合并后继续跟踪。

| Disposition / 处置 | Decision / 判断依据 |
| --- | --- |
| Must fix / 必须修复 | Resolve introduced material regressions and unmet acceptance criteria. Security, privacy, data integrity, established product contracts and required CI or release gates remain binding. / 修复本次引入的实质性回归，满足未达成的验收条件。安全、隐私、数据完整性、既定产品契约及适用的 CI 或发布门禁均须遵守。 |
| Fix in this change / 本轮顺手修复 | Include a verified, bounded improvement when the affected path is already in scope and its benefit justifies the additional work and maintenance. / 在已涉及的路径上，若问题已核实、改动有界且收益值得新增的实施与维护成本，可随本轮修复。 |
| Defer / 延期处理 | Record the impact, brief reason and what would warrant reopening, such as a supported writer sample or a separately scoped change. Use the PR or active plan for local context. Use the [debt tracker](exec-plans/tech-debt-tracker.md) when the item has lasting value across changes. / 简记影响、延期理由及重启条件，例如获得受支持的 writer 样本，或另行立项。与本次改动密切相关的记录可留在 PR 或活动计划中；有跨变更长期维护价值时才纳入技术债跟踪器。 |
| Accept a support boundary / 可接受的支持边界 | If evidence cannot establish ownership or outcome, a conservative Protocol or Raw fallback is acceptable when it preserves traceability and meets the product contract. State what can still be verified. / 若证据不足以确认归属或终态，可按产品契约保守回退到 Protocol 或 Raw，保留可追溯性，并说明仍能核查哪些事实。 |
| Finding does not hold / 不成立 | Cite the code, contract or counterexample that disproves the claim. If evidence is inconclusive, identify what would settle it. / 引用能推翻该判断的代码、契约或反例。若仅是证据不足，说明还需什么证据才能定论。 |

After a substantive revision, obtain independent review of the revised diff and rerun affected checks. Once the agreed acceptance criteria and applicable gates are satisfied, material blockers are resolved and remaining findings have dispositions, close the review. Further review needs a concrete trigger such as new evidence, a failed gate or a substantive change. A nonzero finding count alone does not justify another open-ended round. / 实质性修订后，对修订后的差异再次独立审阅并重跑相关检查。达到约定验收条件、通过适用门禁、解决实质性阻塞项且其余发现已有处置后，即可结束审阅。后续审阅应有具体触发条件，例如出现新证据、门禁失败或改动发生实质性变化。不能仅因发现数尚未归零，再开启一轮开放式审阅。

<a id="ci-execution-scope"></a>

### CI execution scope / CI 执行范围

Browser tests are grouped by feature. Local full commands run every `e2e/*.test.js` file with two native Node file workers. CI runs three thematic groups on separate runners, each with two workers: `reading-presentation`, `search-loading` and `navigation-evidence`. Use `node --test e2e/browser-search.test.js` for one file, or `npm run test:browser:profile -- --group=search-loading` for one complete group. All groups are needed for full coverage. Assign new test files to exactly one group in `scripts/browser-test-groups.json`; every group run validates complete, disjoint membership before execution. See [browser test execution](design-docs/browser-test-execution.md) for coverage mapping, timing reports and native shard comparisons. CI uploads each group's report on success or failure and requires the entire matrix to pass. / 浏览器测试按功能拆分。本地全量入口以两个 Node 原生文件 worker 运行全部匹配文件。CI 在独立 runner 上运行所列三个主题，每项使用两个 worker。文件命令可聚焦单文件，主题命令可复现完整主题；全量覆盖须执行所有主题。新增测试文件须在所列清单中归入恰好一个主题，每次主题执行均先验证分组完整且无重复。覆盖映射、时长报告与原生分片对照见执行设计。CI 成功或失败均上传各主题报告，并要求整个矩阵通过。

The browser job uses `ubuntu-24.04`, which the locked Playwright 1.60 supports. Review the runner image and Playwright support together before upgrading; `ubuntu-latest` can advance to an unsupported OS before the browser dependencies do. Node and package jobs continue using their existing OS matrix. / 浏览器 job 固定使用锁定的 Playwright 1.60 支持的 `ubuntu-24.04`。升级时共同核对 runner 镜像与 Playwright 支持范围；`ubuntu-latest` 可能先于浏览器依赖切换到尚不支持的操作系统。Node 与安装包 job 继续使用原有操作系统矩阵。

Every CI run keeps the three Node jobs, both installed-package smoke jobs and the final `ci` result. A separate, dependency-free `scope` job reads the complete Git merge-base diff for pull requests. Only changes to ordinary Markdown files at `README.md`, `README.zh-CN.md`, `docs/development.md` and `docs/exec-plans/**/*.md` qualify to skip the browser job. Documentation contract tests still run in the Node suites; packaged README changes still receive package smoke. / 每次 CI 保留三项 Node job、双平台安装包 smoke 与最终 `ci` 结果。独立且无需安装依赖的 `scope` job 读取 PR 完整 Git merge-base diff。仅上述路径的普通 Markdown 文件变更可跳过 browser job；文档契约测试仍由 Node 套件执行，打包 README 变更仍接受 package smoke。

The classifier checks both paths of moves and rejects binary documents, executable files, symlinks, submodules and other file-type changes from this exception. Mixed or unknown paths, empty/incomplete diffs and unavailable history require full coverage. Main/development pushes and manual dispatches always require browser coverage. The final `ci` gate accepts `skipped` only for an explicitly classified documentation PR; failed, cancelled or missing classification/required checks cannot grant success. No workflow-level path filter suppresses the required check. / 分类器检查移动前后路径，例外不适用于二进制文档、可执行文件、软链接、submodule 或其他文件类型变化。混合／未知路径、空／不完整 diff 或历史不可用时要求全量覆盖。Main／开发分支 push 和手动 dispatch 始终要求 browser 覆盖。最终 `ci` 仅对明确分类的文档 PR 接受 `skipped`；分类或必需检查失败、取消、缺失时不能放行。不会用 workflow 级路径过滤抑制必需检查。

The scope job also enforces [generated-asset policy](design-docs/browser-asset-workflow.md) with `scripts/ci-assets.js`. Every dependency-installing Node/package/browser job waits for this policy and prepares its own assets: ordinary development builds current source; main/release paths check committed assets without overwriting them. / Scope job 还通过资产策略脚本执行[生成文件规则](design-docs/browser-asset-workflow.md)。每个安装依赖的 Node／安装包／浏览器 job 等待策略结果并独立准备资产：普通开发构建当前源码；main／发布路径检查提交中的资产且不覆盖它们。

The implementation is `scripts/ci-scope.js`; its tests exercise real Git history and the actual aggregate shell, including failed and cancelled dependencies. The scope job uses Node directly without npm installation; all dependency-installing jobs retain the pinned npm bootstrap and strict policy above. / 实现位于 `scripts/ci-scope.js`；测试覆盖真实 Git 历史和实际聚合 shell，包括依赖失败／取消。Scope job 直接使用 Node，不执行 npm 安装；所有安装依赖的 job 保留上文固定 npm bootstrap 与 strict 策略。

OpenCode upstream checks use the separate manual [compatibility workflow and probe](design-docs/opencode-compatibility-maintenance.md). Ordinary CI tests only the probe's offline contracts; producer installation and an optional pinned candidate comparison require explicitly running that maintenance task. Its report feeds the shared schema runbook and does not automatically expand support. / OpenCode 上游检查使用独立的手动兼容 workflow 与探针。普通 CI 仅测试探针的离线契约；安装 producer 和比较可选固定候选需要显式运行维护任务。报告交回共用 schema 手册，不自动扩大支持范围。

The collaboration keyboard-navigation and mobile Timeline return tests record bounded focus/input events, collaboration DOM removal, scroll positions, API request completion and named checkpoints. On failure, `e2e/browser-diagnostics.js` writes `diagnostics.json`, a viewport screenshot and a Playwright `trace.zip` under `output/playwright/browser-failures/`; CI uploads this directory as `browser-navigation-failures-<group>-<attempt>` with seven-day retention. Successful tests discard their traces. All captured pages and API payloads come from synthetic fixtures; do not use this capture helper against real transcripts. Inspect the actual input target and departure/return geometry before changing a timeout or assertion. / 协作键盘导航与移动端 Timeline 返回测试记录有界的焦点／输入事件、协作 DOM 移除、滚动位置、API 请求完成情况与具名检查点。失败时，所列 helper 在上述目录保存 JSON、视口截图与 Playwright trace；CI 为各主题按上述名称独立上传，保留七天。成功测试丢弃 trace。捕获页面与 API 载荷均来自合成 fixture；不要对真实转录使用此 helper。调整超时或断言前，先核对实际输入目标及离开／返回时的几何位置。

`e2e/turn-lineage.test.js` uses the same failure recorder for its keyboard/evidence-return matrix and same-session/Protocol/stale-source test, so their failures use the same CI artifact path. / `e2e/turn-lineage.test.js` 的键盘／依据返回矩阵及同会话／Protocol／来源失效测试复用同一失败记录器，失败时保存到同一 CI 工件路径。 `e2e/history-evidence.test.js` also records the nearby/Protocol/Raw identity scenario and delayed-old-detail/new-reference regressions, including checkpoints around reference resolution. / `e2e/history-evidence.test.js` 的附近记录／Protocol／Raw 身份场景及旧详情迟到／新引用回归也复用该记录器，并记录引用解析阶段的检查点。

## Repository layout / 仓库布局

| Path / 路径 | Role / 职责 |
| --- | --- |
| `server.js` | Local HTTP server and internal API routes / 本地 HTTP 服务与内部 API 路由 |
| `src/source-adapters.js` | Source selection and source-neutral dispatch / 来源选择与来源中立派发 |
| `src/codex*.js`, `src/claude*.js`, `src/deepseek-harness*.js`, `src/pi.js` | Source discovery, parsing, indexing, mapping, and detail / 来源发现、解析、索引、映射与详情 |
| `src/folding.js` | Built-in timeline folding profiles / 内置时间线折叠配置 |
| `src/shared/` | Browser-and-Node shared logic / 浏览器与 Node 共享逻辑 |
| `src/browser/` | Browser UI source, state, rendering, and navigation / 浏览器 UI 源码、状态、渲染与导航 |
| `public/` | Static HTML/CSS and generated browser assets / 静态 HTML／CSS 与生成浏览器资产 |
| `test/`, `e2e/` | Node tests, synthetic transcript fixtures, and browser tests / Node 测试、合成转录 fixture 与浏览器测试 |
| `docs/` | Online usage/development guides, specs, designs, execution plans, and backlog / 在线使用／开发指南、规格、设计、执行计划与远期想法 |

Browser source lives in `src/browser/`; `public/assets/app.js` is generated and must not be edited directly. Transcript fixtures are synthetic and intentionally contain fake paths and sample shapes; do not add real user transcripts. Start with the [documentation map](README.md), [domain glossary](../CONTEXT.md), [architecture](design-docs/logical-event-timeline.md), and [performance design](design-docs/timeline-loading-and-rendering-performance.md) for further work. Usage/development guides are online-only and are not promised in the npm tarball. / 浏览器源码在 `src/browser/`；`public/assets/app.js` 为生成文件，不得直接编辑。转录 fixture 是合成数据，有意包含虚构路径与样本形态；不要加入真实用户转录。后续工作可从[文档地图](README.md)、[领域词汇表](../CONTEXT.md)、[架构](design-docs/logical-event-timeline.md)及[性能设计](design-docs/timeline-loading-and-rendering-performance.md)开始。使用／开发指南仅在线提供，不承诺进入 npm tarball。
