# Internal runtime validation simplification / 内部运行时校验简化

Base / 基线 `853f52331119180aa33ac01330e02f080cd66def` (`v0.3.0-development`).

| Unit / 实施单元 | Scope / 范围 |
| --- | --- |
| Round 1 / 第一轮 | Strict cold materialization. Move read-only callback checks into adapter conformance, retain semantic validation, Q↔M equality, async ownership, cancellation and admission. / 严格冷物化。将回调只读约束移至 adapter conformance，保留语义校验、Q↔M 等值、异步 ownership、取消和准入。 |
| Round 2 / 第二轮 | Index admission. Move callback mutation checks to tests and validate the empty legacy envelope directly for sources without lookup support. / Index 准入。将回调 mutation 检查移至测试，对无 lookup 能力的来源直接验证空旧式 owner envelope。 |
| Round 3 / 第三轮 | Remove the two duplicate Detail DTO validations in shared conformance. Preserve privacy, limits, identity, references and final DTO compliance. / 移除共享 conformance 中两次重复的 Detail DTO 校验，保留脱敏、上限、身份、引用和最终 DTO 合规性。 |
| Round 4 / 第四轮 | Remove equal Logical Event rechecks within a Timeline or event lookup. Retain shared query scan checks. / 移除 Timeline 或单事件读取内部等价的 Logical Event 再校验，保留共享查询扫描检查。 |
| Conditional / 条件性候选 | Admission-aware scan removal, duplicate disk PQS directory validation, separate async ownership from content fingerprints, resident/custom adapter compatibility. / 基于准入保证移除查询扫描、磁盘 PQS 重复目录校验、异步 ownership 与内容 fingerprint 的拆分、resident/custom adapter 历史兼容。 |

## Round 1 acceptance / 第一轮验收

- Zero complete Materialized Session mutation fingerprints. Keep canonical and private admission and projection work visible in the serial HTTP profile. Preserve exact stage order, coverage and cold materializer count. Confirm all seven registered adapters against their actual callbacks and shared projection, and validate cancellation and coalescing through the owner. / 完整 Materialized Session mutation fingerprint 为零。顺序 HTTP profile 仍观测 canonical、private admission 与投影，保留精确阶段顺序、覆盖率与冷 materializer 次数。用真实回调和共享投影验证七种注册来源，通过 owner 验证取消及请求合并。
- Measure three alternating baseline/candidate fresh-process pairs per synthetic size (100, 2,000 and 20,000 tool-dense DeepSeek records, plain encoding). Each worker opens first HTTP Detail after index commit with prewarm disabled and verifies materializer calls 0→1. Record cold Materialization wall and process CPU, first Detail wall, process high-water RSS before/after the first read and natural idle RSS after 1 s without forced GC. Record retained phases and projection rows/checkpoints. / 三档合成 DeepSeek（100／2,000／20,000 条 tool-dense 记录，未压缩），每档用独立进程交替运行三对基线与候选。关闭预热，索引提交后首次请求 HTTP Detail，核对物化调用 0→1。记录冷物化墙钟及进程 CPU、首读墙钟、首读前后进程 RSS 高水位及不强制 GC 的 1 秒自然空闲 RSS，并记录剩余阶段和投影行／让出点。
- Require improved medians for large cold-materialization wall and CPU and large first Detail. At each size the medians for these timings must not increase by more than the larger of 20 ms or 10%. Median high-water and idle RSS must not increase by more than the larger of 16 MiB or 10%; show individual samples and investigate excursions rather than treating process high-water as a request-local peak. / 大档冷物化墙钟、CPU 与 Detail 首读中位数须改善。各档这些时延中位数增幅不得超过 20 ms 或 10% 中较大者。RSS 高水位及空闲 RSS 中位数增幅不得超过 16 MiB 或 10% 中较大者；保留单次样本，调查异常，区分进程高水位和请求窗口的峰值。
- Run affected suites and serial coverage, obtain fresh exact-diff review, and publish a first-round PR if the gates pass. Keep measurement artifacts in ignored `tmp/internal-runtime-validation-simplification/round1/`. / 运行受影响的测试及顺序覆盖门禁，由 fresh reviewer 独立审查确切差异，达标后提交第一轮 PR。量测工件保留在上述 ignored 路径。

Round 1 merged in #125. Round 2 starts at `366f5efbe6524a69881c31b385b5ae9ab04a5139`. / 第一轮已通过 #125 合并。第二轮从所列提交起步。

## Round 2 acceptance / 第二轮验收

- Remove Index-admission graph fingerprinting around descriptor, legacy session fact and owner callbacks. Preserve the cold materializer's descriptor and cross-await ownership checks, canonical Index and dependency validation, legacy payload bytes and owner semantics, query store validation, and revision admission. / 移除 Index 准入时 descriptor、旧式会话 fact 和 owner 回调周围的图 fingerprint。保留冷物化 descriptor 与跨 await 归属检查、canonical Index 与依赖校验、旧式 payload 字节与 owner 语义、查询存储验证及 revision 准入。
- Check the existing closed empty envelope for every source without file/line lookup. Skip legacy Session-ID and fact preparation for those sources. Exercise Codex v1/v2, available and capacity-unavailable v2, multi-file bounds, cancellation, and owner inputs shared with a previous valid revision. / 对不支持文件／行号定位的来源检查既有封闭空 envelope，跳过旧式 Session ID 与 fact 准备。核验 Codex v1／v2、可用与容量不可用 v2、多文件边界、取消，以及与上一有效 revision 共享的 owner 输入。
- Compare three serial fresh-worker pairs using the existing synthetic Codex sparse-range full commit profile at 8,000 rows. Require no increase beyond 20 ms or 10% (whichever is larger) in median commit wall time and no loss of functional cancellation. Report remaining checkpoints, event-loop delay and sampled RSS. / 使用既有 Codex 稀疏区间全提交 profiler，顺序运行三对独立进程的 8,000 行合成样本。提交墙钟中位数增幅不超过 20 ms 与 10% 中的较大者，取消功能有效。报告剩余检查点、事件循环延迟与 RSS 采样。

Round 2 merged in #126. Round 3 starts at `a7726c0c9f86d60b18c4dbf0da59498c97c3e775`. / 第二轮已通过 #126 合并。第三轮从所列提交起步。

## Round 3 acceptance / 第三轮验收

- Keep sanitizer input and output validation. The shared caller uses default structure limits and compares the exact envelope around the sanitizer. A valid Codex payload can consume the string allowance and invalidate a later KV fact, so the sanitizer continues to reject that result before any navigation or configuration evidence read. Direct sanitizer calls retain custom structure limits and string budgets. / 保留 sanitizer 输入与输出校验。共享调用方使用默认结构限制，在 sanitizer 前后精确比较 envelope。合法 Codex payload 可能耗尽字符串预算并使后续 KV fact 失效，因此 sanitizer 继续在导航或配置证据读取前拒绝该输出。独立调用仍可使用自定义结构限制与字符串预算。
- Keep the conditional check after collaboration navigation and the final check after Inspector enrichment, navigation and deferred attempt restoration. Verify the conditional array-cap failure takes precedence over stale configuration evidence using the registered Codex producer. Track ordinary and collaboration paths separately, targeting five to three and six to four complete validations respectively. / 保留协作导航后的条件性检查，以及 Inspector enrichment、导航和延后工具尝试恢复之后的最终检查。用注册的 Codex producer 验证协作链接数组超限错误仍先于配置证据失效。分别量测普通与协作路径，完整校验目标分别为五次降至三次、六次降至四次。
- Compare full synthetic Detail outputs in both locales and rejection code, path and precedence. Run all seven adapter conformance cases and focused Node and Chromium Detail tests. Count real validator entries separately from timing, compare alternating isolated samples without Session materialization, and submit an independently reviewed PR if the gates pass. Keep the local evidence in `tmp/internal-runtime-validation-simplification/round3/`. / 比较双语 locale 下的合成 Detail 完整输出及拒绝的错误码、路径与优先级。运行七种 adapter conformance 及聚焦 Node／Chromium Detail 测试。单独记录实际 validator 入口次数，使用交替的独立样本量测，排除 Session 物化，达标且完成独立审阅后提交 PR。本地证据保留在所列目录。

Round 3 merged in #127. Round 4 starts at `25f686525051d6fd1800f6147c56c15141663b56`. / 第三轮已通过 #127 合并。第四轮从所列提交起步。

## Round 4 acceptance / 第四轮验收

- Verify the registered strict materializer and revision ownership, including foreground and prewarm. The shared queries also receive resident and injected Session objects. Keep source and shape checks before filtering those inputs and keep full canonical admission, Q↔M equality and independent evidence reads. / 核验注册的严格 materializer 和 revision 归属，覆盖前台与预热。共享查询也接收 resident 和注入的 Session 对象，继续在筛选前执行来源与结构检查，保留完整 canonical 准入、Q↔M 等值和独立证据读取。
- Reuse the Logical Event checked by the current request for Timeline and single-event DTOs, and keep each request's match separate from the event. Exercise repeated and concurrent reads on the seven registered adapters, with the existing read-only conformance helper. Cover Raw references, cache observations, Code Mode facts, forks, cancellation and revision retirement. / Timeline 与单事件 DTO 复用本次请求已校验的 Logical Event，各请求的搜索匹配独立于原事件。复用既有只读 conformance helper，在七种已注册 adapter 上执行重复与并发读取。覆盖 Raw 引用、缓存观测、Code Mode facts、fork、取消及 revision 退役。
- Compare full responses for three synthetic sizes. Count validation separately from wall time and process CPU. Measure warm HTTP Timeline and check memory and cancellation. Keep the evidence in `tmp/internal-runtime-validation-simplification/round4/`. Obtain fresh review of the exact diff and open an independent PR after validation. / 对三档合成样本比较完整响应。校验计数与墙钟、进程 CPU 分开测量。量测暖 HTTP Timeline 并检查内存与取消。证据保留在所列目录。验证达标后对确切差异进行 fresh review，并创建独立 PR。

Round 4 merged in #128 at `180e8bd9c94adc6ef651b8284f9ed58db2312d22`. The bounded review retained the shared full query scan for resident and injected inputs as well as admitted Sessions. The initial OpenCode retirement timing failure passed on the same CI commit after rerun and has a separate [tracked disposition](../tech-debt-tracker.md#opencode-retirement-cleanup-test). / 第四轮通过 #128 合并至所列提交。该有界复核决定保留共享查询的全量扫描，继续覆盖 resident、注入输入和已接纳会话。首轮 OpenCode 退役时序失败在同一 CI 提交重跑通过，已另行记录处置。

## Final reassessment / 最终复核

| Candidate / 候选 | Disposition / 处置 |
| --- | --- |
| A1 Cold descriptor guard / 冷物化 descriptor guard | **RECOMMEND_INTEGRATION**. Invoke the same synchronous validator as Index admission. Conformance checks read-only inputs and runtime keeps semantic validation, dependencies and shard equality. / 复用 Index 准入的同步 validator 调用。Conformance 核验输入只读，运行时保留语义、依赖和 shard 等值验证。 |
| A2 Cross-await ownership / 跨 await 归属 | **RECOMMEND_INTEGRATION**. Preserve scalar scope, exact owning Maps, original membership keys, descriptor and snapshot identity. The fixed materializers' nested input read-only contract is checked in tests. Preserve verified projection equality and lease admission. / 保留 scope 标量、精确 Map、原成员键、descriptor 与快照身份。固定 materializer 的嵌套入参只读约定由测试核验。保留已验证投影等值和 lease 准入。 |
| A3 Resident and explicit adapters / resident 与显式 adapter | **DEFER**. Generic resident dispatch remains exercised by compatibility fixtures. Its private trusted-resident fast path has no caller. Remove that path only alongside a future change to the remaining lifecycle fixtures or internal callers. / 兼容 fixture 仍使用通用 resident dispatch。模块私有的受信 resident 快路径无调用方。在未来确有生命周期 fixture 或内部调用者调整时一并清理该路径。 |
| A4 Synchronous fingerprint walker / 同步 fingerprint 遍历器 | **KEEP_CURRENT_ARCHITECTURE**. Explicit generic resident dispatch still passes the complete Index to the callback and compares it before and after the await. / 显式通用 resident dispatch 仍将完整 Index 传给回调，跨 await 比较输入。 |
| B Disk PQS directory validation / 磁盘 PQS 目录校验 | **KEEP_CURRENT_ARCHITECTURE**. Recheck manifest, file length and Session ownership after Codex's asynchronous owner validation. Keep checksum and full semantic projection verification before publication. / Codex 异步 owner 校验后重新核对 manifest、文件长度及会话归属。继续在发布前执行 checksum 和完整语义投影校验。 |

Round 3's sanitizer-output and collaboration-navigation checks retain their early rejection for the registered reader's two synthetic limit cases. The qualified cases remain covered in the Detail tests. The deferred decode snapshot, persistent Index, H2 and PQS batch-read candidates stay outside this closeout. See the [scalability plan](../completed/2026-12-01-performance-scalability-master.md) and [persistent Index debt](../tech-debt-tracker.md#4-optional-persistent-index--可选持久索引). / 第三轮保留 sanitizer 输出与 collaboration navigation 校验，确保注册 reader 接纳的两类合成容量边界按原顺序拒绝。Detail 测试继续覆盖限定反例。解码快照、持久 Index、H2 与 PQS 批量读取维持延期，见所链扩展性计划及持久索引技术债。

The local final report is `tmp/internal-runtime-validation-simplification/closeout/REPORT.zh-CN.md`. Archive this plan after the final candidate is accepted and the owner has processed the result. / 本地最终报告见所列路径。最终候选通过验收并由所有者处理后归档本计划。
