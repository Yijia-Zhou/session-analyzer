# Internal runtime validation simplification / 内部运行时校验简化

Base / 基线 `853f52331119180aa33ac01330e02f080cd66def` (`v0.3.0-development`).

| Unit / 实施单元 | Scope / 范围 |
| --- | --- |
| Round 1 / 第一轮 | Strict cold materialization. Move read-only callback checks into adapter conformance, retain semantic validation, Q↔M equality, async ownership, cancellation and admission. / 严格冷物化。将回调只读约束移至 adapter conformance，保留语义校验、Q↔M 等值、异步 ownership、取消和准入。 |
| Round 2 / 第二轮 | Index admission. Move callback mutation checks to tests and validate the empty legacy envelope directly for sources without lookup support. / Index 准入。将回调 mutation 检查移至测试，对无 lookup 能力的来源直接验证空旧式 owner envelope。 |
| Round 3 / 第三轮 | Inventory only. Duplicated Detail DTO checks, keeping privacy, limits, identity, references and final DTO compliance. / 只登记 Detail DTO 重复校验，保留脱敏、上限、身份、引用和最终 DTO 合规性。 |
| Conditional / 条件性候选 | Post-admission per-event checks, duplicate disk PQS directory validation, separate async ownership from content fingerprints, resident/custom adapter compatibility. / 已接纳 Session 的逐事件校验、磁盘 PQS 重复目录校验、异步 ownership 与内容 fingerprint 的拆分、resident/custom adapter 历史兼容。 |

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
