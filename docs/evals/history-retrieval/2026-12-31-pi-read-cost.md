# pi reading costs on synthetic Sessions / 合成 pi 会话的读取成本

[Issue #178](https://github.com/Yijia-Zhou/session-analyzer/issues/178) · 2026-12-31 · Reader `b8598a4ae17c4dc6ca3ae7ab29164fd277ddc74f` · Node 24.19.0 · npm 12.0.2 · Linux 6.18.64 x64 · 4 CPU quota · 16 GiB

Four simultaneous History context requests each materialized the same Session. In the 600-message sample they took 116 ms together in memory. The first event lookup took 0.55 ms. First test whether bounded concurrency can reduce duplicate work without weakening read-time verification. A separate 32-leaf case already spills to disk and needs its own measurement. These samples establish a starting point for experiments. / 同时请求四份 History 上下文时，同一会话被物化了四次。在 600 条消息的内存样本上，这组请求合计耗时 116 毫秒，首个事件的单次查找耗时 0.55 毫秒。建议先试验受限并发能否在保留读取时校验的前提下减少重复工作。另一个 32 叶分支样本已经落盘，应单独测量。以下样本为后续实验提供基线。

## Reproduction / 复现

Run from the checkout containing the probe, with other suites paused. Use the same probe on each candidate reader. Repeat the last command three times, retaining each JSON result separately. / 在含探针的工作树中暂停其他套件后执行。每个候选读取器使用相同探针。最后一条命令执行三次，分别保留 JSON 结果。

```sh
node scripts/pi-read-profile.js --self-check
node scripts/pi-read-profile.js
node scripts/pi-session-profile.js --suite capacity
```

The self-check runs the counted cases. The complete read profile runs ten cases serially, each with one counted child and three timed children. Only the counted process wraps numeric array access, accepted snapshot reads, materializations and Main shard callbacks. Forced spill sets the query builder's memory row threshold to zero in that child. Both probes ignore the caller’s `PI_CODING_AGENT_SESSION_DIR` override. Both modes check the backing store, the result shape and cleanup. / 自检运行计数用例。完整读取测量串行运行十组，每组各用一个计数进程和三个独立计时进程。仅计数进程包装数组数字下标访问、已接受快照读取、物化入口及主时间线分片回调。强制落盘只在对应子进程把查询构造器的内存行数阈值设为零。两个探针均忽略调用者指定的 `PI_CODING_AGENT_SESSION_DIR`。两种模式均检查存储类型、结果形态和清理情况。

All times are medians in ms. Cold means the first API call in a fresh child. Subsequent calls share the index and filesystem caches can stay warm. RSS is the process high-water mark including fixture construction. Heap is the highest sample after a stage. Both use MiB, with no forced collection. File sizes are logical bytes under an isolated temporary directory after indexing. Heap samples can miss spikes. No real history, browser or network is involved. / 耗时均取中位数，单位毫秒。冷启动指新进程首次调用 API。后续调用共用索引，文件系统缓存可能已预热。RSS 是包含造数在内的进程峰值，堆取各阶段结束时采样的最大值，均以 MiB 计，未强制回收。临时文件大小取索引完成后独立临时目录内的逻辑字节数。堆采样可能遗漏峰值。全程未用真实历史、浏览器或网络。

## A01 · Main pages / 主时间线分页

Each file has one header and a chain of pi v3 user messages `SAY_HELLO_0` through `SAY_HELLO_(N-1)`. Main and Raw retain N and N+1 query rows respectively, with one Protocol row. The selected Session holds N+1 Raw rows. The first call builds the index, then the probe materializes once. It reads plain pages followed by find pages for `SAY_HELLO_1`, checking exact same-order IDs, totals and non-filtering match counts. Each page has 150 events. The entries for 1, 4 and 16 pages sum consecutive stage times within each run before taking the median. / 文件由一条头记录和 N 条串联的 pi v3 用户消息组成，编号从 `SAY_HELLO_0` 到 `SAY_HELLO_(N-1)`。主时间线和原始层分别保留 N 和 N+1 行查询记录，协议层一行。选中的会话持有 N+1 行原始记录。首次建索引后物化一次，依次读取普通页和查找 `SAY_HELLO_1` 的页面，验证相同顺序的事件标识、精确总数及不筛掉其他事件的命中次数。每页 150 个事件。1、4、16 页各列先在一次运行中累加连续页耗时，再取中位数。

| N · store / 存储 | Input B / 输入 | Index / 索引 | Materialize / 物化 | Plain / 普通 | Find / 查找 | RSS / heap 堆 | Accounted B / 计账 | Temp B / 临时 |
| --- | ---: | ---: | ---: | --- | --- | --- | ---: | ---: |
| 600 · memory | 99386 | 75.28 | 40.69 | 8.01 / 24.23 | 7.96 / 26.97 | 142.52 / 54.47 | 248381 | 0 |
| 600 · spill | 99386 | 94.65 | 39.47 | 9.50 / 29.68 | 8.30 / 27.76 | 150.91 / 50.78 | 572336 | 572336 |
| 2400 · memory | 402385 | 219.12 | 134.81 | 9.93 / 30.81 / 80.91 | 17.35 / 53.71 / 195.87 | 152.00 / 65.40 | 1009587 | 0 |
| 2400 · spill | 402385 | 288.38 | 152.78 | 10.33 / 28.19 / 74.78 | 15.41 / 52.82 / 200.34 | 178.66 / 69.74 | 2308332 | 2308332 |

Each 600-message page touched 1,202 Logical and 601 Raw elements. At 2,400 messages that grew to 4,802 and 2,401. The first-event lookup and absent-file activity each visited N+1 Logical elements. At N=600 they took 0.55 / 0.81 ms in memory and 0.66 / 0.82 ms with spill. An interrupt queued with `setImmediate` during a separate find rejected with the exact abort reason after 256 Logical accesses in all four counted cases. At N=600, start to rejection took 2.66 / 2.73 ms and abort to rejection took 0.29 / 0.29 ms. At N=2400 the figures were 2.43 / 2.92 and 0.26 / 0.29 ms. This measures Timeline cancellation only. / 600 条消息时每页访问 1,202 个逻辑事件元素和 601 个原始事件元素。2,400 条时分别为 4,802 和 2,401。查找首个事件和查询不存在的文件活动各访问 N+1 个逻辑元素。N=600 时两项在内存模式为 0.55 / 0.81 毫秒，落盘模式为 0.66 / 0.82 毫秒。另一次查找使用 `setImmediate` 排队取消，四组计数均在访问 256 个逻辑元素后以原始取消原因拒绝。以下按内存、落盘顺序列出。N=600 时启动至拒绝为 2.66 / 2.73 毫秒，触发取消至拒绝为 0.29 / 0.29 毫秒。N=2400 时分别为 2.43 / 2.92 和 0.26 / 0.29 毫秒。此处仅衡量时间线取消。

## A02–A03 · Reads and search / 读取与检索

Use the same indexed 600-message fixture. History uses full presentation and 500,000 bytes. Each batch requests the message part and sets its limit to its reference count. Checks include reference order, serialized size and returned text. Search uses `SAY_HELLO` and limit 1, then submits the returned continuation. Eight groups use suffixes `_0` through `_7`. Four concurrent context calls use the same reference and compare items. / 使用同一个已索引的 600 条消息样本。History 使用完整呈现和 500,000 字节预算。每批读取消息部分，条数上限与引用数相同。检查引用顺序、序列化大小和返回文本。先以 `SAY_HELLO` 查询一条，再提交返回的续页请求。八组查询使用 `_0` 到 `_7` 后缀。四个并发上下文请求使用同一引用并比较返回项。

| Call / 调用 | Logical / Raw accesses 访问 | Main callbacks / 主层回调 | Materializations / snapshots 物化与快照 | Memory / 内存 ms | Spill / 落盘 ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| Detail × 10 | 6150 / 12150 | 0 | 0 / 10 | 33.52 | 34.22 |
| History read × 1 | 1207 / 1206 | 0 | 1 / 2 | 40.60 | 40.77 |
| History read × 10 | 12160 / 12150 | 0 | 1 / 11 | 61.57 | 60.45 |
| History read × 20 | 24520 / 24500 | 0 | 1 / 21 | 83.29 | 85.16 |
| First search / 首次 | 0 / 0 | 1200 | 0 / 0 | 21.17 | 24.09 |
| Next search / 续页 | 0 / 0 | 1200 | 0 / 0 | 11.35 | 17.31 |
| Groups / 分组 × 8 | 0 / 0 | 9600 | 0 / 0 | 39.76 | 80.30 |
| Context / 上下文 × 4 | 2404 / 0 | 0 | 4 / 4 | 115.80 | 105.63 |

Counts matched in both modes. Each search page reported 600 scanned events while its shard callback saw 1,200 rows. A snapshot entry counts a call to `readPiSnapshot` with an accepted snapshot. It does not measure disk I/O. Direct Detail uses an already materialized Session. History includes its own materialization and response budgeting. / 两种模式计数一致。每页报告扫描 600 个事件，分片回调实际看到 1,200 行。快照计数统计带已接受快照调用 `readPiSnapshot` 的次数，无法据此判断实际磁盘读写量。直接详情使用现成的物化会话，History 包含自身的物化与响应预算处理。

## A04 · Shared prefixes / 共享前缀

With 80 shared messages, materializing one branch always retained 82 Raw rows. The index contains one Main row per message per branch, one Protocol row per branch and the Raw counts below. Repeated projections count logical occurrences across branches. They cannot tell how many full branch objects were in memory at once. Each cell with a pair lists memory first, then forced spill. / 共享 80 条消息时，单个分支物化后均保留 82 条原始记录。索引中每分支每条消息对应一个主层行，每分支有一个协议行，原始层行数如下。累计投影次数无法说明同一时刻有多少完整分支对象驻留内存。每对数值先列内存模式，后列强制落盘。

| Leaves / 叶 | Input rows / B 输入行与字节 | Raw rows / 原始行 | Index ms / 索引 | Selected ms / 选中分支 | RSS MiB | Heap MiB / 堆 | Temp B / 临时 |
| ---: | ---: | ---: | --- | --- | --- | --- | --- |
| 1 | 82 / 13283 | 82 | 31.78 / 32.49 | 17.09 / 16.26 | 68.90 / 71.04 | 21.26 / 21.13 | 0 / 77215 |
| 8 | 89 / 14375 | 656 | 87.47 / 110.52 | 12.10 / 11.23 | 79.25 / 83.67 | 26.13 / 28.03 | 0 / 519601 |
| 24 | 105 / 16899 | 1968 | 157.28 / 284.07 | 14.06 / 10.67 | 94.94 / 101.98 | 24.28 / 31.29 | 0 / 1533170 |

### Existing capacity suite / 现有容量套件

The capacity cases use the normal spill policy. Each Detail pair reads the same selected materialization twice. Each search pair runs on one index. Column pairs are first and repeated calls in ms. The 32-leaf case crosses the spill threshold, so the 16-to-32 comparison combines two changes. / 容量套件使用正常落盘策略。详情对同一份已选物化会话读取两次，搜索对同一索引执行两次。成对的耗时列依次为首次、重复调用，单位毫秒。32 叶样本触发落盘，16 叶和 32 叶之间同时发生了两项变化。

| Case / 用例 | Input rows / B 输入行与字节 | Raw rows / 原始行 | Temp B / 临时 | Index / 索引 | Selected / 选中分支 | Detail / 详情 | Search / 搜索 | RSS / heap MiB 堆 |
| --- | ---: | ---: | ---: | ---: | ---: | --- | --- | --- |
| linear-4mib | 1042 / 4197243 | 1042 | 0 | 207.0 | 149.3 | 25.6 / 19.6 | 9.0 / 3.8 | 173.4 / 50.9 |
| shared-1000x16 | 1017 / 443924 | 16032 | 0 | 957.8 | 49.4 | 17.4 / 5.7 | 53.5 / 34.5 | 253.2 / 109.7 |
| linear-1mib | 262 / 1052161 | 262 | 0 | 106.2 | 137.7 | 17.6 / 7.7 | 8.4 / 2.1 | 102.8 / 31.8 |
| linear-8mib | 2081 / 8389608 | 2081 | 0 | 344.5 | 260.2 | 62.3 / 66.6 | 13.6 / 7.4 | 323.9 / 111.0 |
| shared-1000x2 | 1003 / 441196 | 2004 | 0 | 161.3 | 75.7 | 16.2 / 4.0 | 10.8 / 6.9 | 118.1 / 51.5 |
| shared-1000x32 | 1033 / 447060 | 32064 | 33422808 | 3744.6 | 56.2 | 15.9 / 3.9 | 549.3 / 511.3 | 395.6 / 95.9 |
| shared-100x16 | 117 / 47009 | 1632 | 0 | 150.9 | 12.7 | 12.5 / 3.3 | 9.8 / 5.6 | 98.9 / 34.2 |
| large-text-record-1mib | 2 / 1048906 | 2 | 0 | 38.9 | 37.0 | 26.4 / 6.4 | 2.1 / 0.5 | 84.4 / 26.2 |
| media-record-1mib | 2 / 1048980 | 2 | 0 | 23.8 | 12.8 | 17.0 / 12.3 | 2.4 / 0.5 | 87.5 / 27.7 |
| artifacts-1x1024 | 1025 / 786312 | 1025 | 0 | 124.7 | 80.6 | 17.1 / 5.2 | 7.1 / 3.4 | 114.5 / 47.7 |
| artifacts-8x128 | 1032 / 784904 | 1032 | 0 | 121.8 | 14.8 | 13.6 / 2.3 | 7.8 / 3.4 | 94.4 / 32.3 |

## Proposed limits for separate experiments / 各项独立试验的建议限额

These are budgets for deciding which prototypes deserve further testing. Keep the current reader unless repeated runs show a gain with equivalent results, errors, cancellation, freshness and cleanup. Rerun under matched conditions before making a decision. / 以下限额用于筛选值得继续验证的原型。只有在同条件复测中确有收益，且结果、错误、取消、时效和资源清理等价，才考虑更换现有算法。

- **A01** · On 2,400 messages, allow one full traversal for the first plain page, then at most 300 additional Logical reads per page and no full Raw traversal. Cap retained auxiliary arrays at 256 KiB per active Session and release them on eviction. Keep find exact. Defer a separate lookup cache unless lookup alone exceeds 5 ms on a representative fixture. / 2,400 条消息的首个普通页允许一次完整遍历，之后每页至多增加 300 次逻辑元素读取，不再全量遍历原始层。每个活跃会话的辅助数组上限为 256 KiB，淘汰时释放。查找保持精确。只有代表性样本单次查找超过 5 毫秒时再单独考虑查找缓存。
- **A02** · For ten refs from one Session, target at most two accepted snapshot reads and 2,500 Raw accesses, with at most 1 MiB of extra request-local state on this input. Require the same read-time identity and byte checks. Do not share results across requests. / 同会话十个引用以至多两次已接受快照读取、2,500 次原始层访问为试验目标。此输入下每请求额外状态至多 1 MiB。保留读取时相同的身份和字节校验，不跨请求共享结果。
- **A03** · First cap concurrent materializations at two for the four calls. Target peak RSS below 165 MiB on this 600-message workload in both modes, with zero retained work after final cancellation. Separately compare [Round 2](../../exec-plans/active/2026-11-13-history-retrieval-next-rounds.md) with the same inputs, at most 600 callbacks per page and 4,800 per eight groups. Allow 1 MiB extra request-local memory and no cross-page cache. Compare exact totals, ranking, echo classification and independent cursors. / 四个请求先试验同时最多两次物化。此 600 条消息场景两种模式进程 RSS 峰值目标均低于 165 MiB，最后一个请求取消后无遗留工作。另在[第二轮](../../exec-plans/active/2026-11-13-history-retrieval-next-rounds.md)用相同输入比较每页至多 600 次回调、八组至多 4,800 次的方案。每请求额外内存至多 1 MiB，不设跨页缓存。核对精确总数、排序、回声分类和独立游标。
- **A04** · For `shared-1000x32` keep all 32,064 Raw occurrences, one selected branch and sequential projection. Target index time under 2.7 s, peak RSS at most 410 MiB, sampled heap at most 110 MiB and temporary storage at most 33,422,808 bytes. Separate spill and projection cost before selecting an optimization. / 对 `shared-1000x32` 保留全部 32,064 个原始记录投影、单个选中分支和顺序投影。目标为建索引低于 2.7 秒、RSS 峰值至多 410 MiB、采样堆至多 110 MiB、临时存储至多 33,422,808 字节。先分离落盘与投影成本再选择优化。
