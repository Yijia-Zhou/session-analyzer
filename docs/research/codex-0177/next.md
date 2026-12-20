# 调查时的实施建议 / Recommendations at the time of the audit

以下建议针对 `c45e0317`。MCP、定时输入、工具身份和 V3 停止请求已有[后续修复](README.md)。评估剩余工作时，请先核对目标版本的实际行为。 / These proposals target `c45e0317`. See the [subsequent fixes](README.md) for MCP, scheduled input, tool identity and V3 stop requests. Check the target revision before using these recommendations to plan further changes.

**本轮没有实施以下改动。** 按“错误成功、明确失败漏示、重复输入、分类缺口、增强”分批。每个批次都能独立验收和回退。 / **Proposals only.** Separate false success, omitted failures, duplicate input, classification and presentation work so each increment can be accepted and reverted independently.

## 1. 先纠正普通 MCP 失败 / Fix ordinary MCP first

**1A · Legacy 错报成功。** 在 [codex-turn-items.js](https://github.com/Yijia-Zhou/session-analyzer/blob/c45e0317da1e9bd37e26f941028cb629eef801ec/src/codex-turn-items.js#L372-L427) 已有 `legacyMcpStatus`，当前与历史注册的专用关联依赖[限定请求分支](https://github.com/Yijia-Zhou/session-analyzer/blob/c45e0317da1e9bd37e26f941028cb629eef801ec/src/codex-turn-items.js#L1060-L1075)。普通请求直接进入 [buildToolLogicalEvent](https://github.com/Yijia-Zhou/session-analyzer/blob/c45e0317da1e9bd37e26f941028cb629eef801ec/src/codex-logical.js#L667-L675)，未识别 failed 就能走到 success。最小变更是让已验证的普通唯一生命周期读取同一 tagged Result 判定。保留时序、线程和注册验证，绝不靠 error 文本关键词。 / Existing tagged-result logic is not applied consistently outside scoped dispatch. Apply it after ownership validation. Do not infer terminal status from prose.

- `legacy`、`legacyErr` 从 success 改为 failed，三条引用、唯一一次计数不变，debug 可见。Ok+false/缺少 isError 对照成功。重复、非单分支 Result、其他注册、错 turn、缺正式结果仅有输出时保持中性或争议。新旧 writer 的普通 Legacy 17 项各应有 14 个失败，环境限定 Legacy 的 14 个仍应通过。 / Both error variants must fail, with three references and one count. Successful and ambiguous controls remain separate. Both native Legacy matrices should report 14 failures per 17 calls.

**1B · Paginated 普通命名空间。** [typed 投影](https://github.com/Yijia-Zhou/session-analyzer/blob/c45e0317da1e9bd37e26f941028cb629eef801ec/src/codex-turn-items.js#L50-L57) 生成平铺名称，[兼容检查](https://github.com/Yijia-Zhou/session-analyzer/blob/c45e0317da1e9bd37e26f941028cb629eef801ec/src/codex-turn-items.js#L1240-L1266) 拿它与短工具名直接比较。使用可证明唯一的完整 server/tool 注册，限定 `environmentId` 缺省，保留通道、名称清洗、turn stamp、参数和竞争的动态工具核验。 / The typed projection builds a flat name. Compare a verified registration, including absent scope, instead of the short name alone. Keep channel, sanitization, argument and competing dynamic evidence checks.

- `local` 改为一个 failed MCP，终态标记 Main/Protocol/Raw 为 1/0/1。`flat` 仍合并。双方环境信息不对称、同名不同 server、重复 ID、不同参数继续独立。以 31 组自然拆分作抽样复核入口，后续以合成测试作为可共享门槛。 / Require one failed MCP with an independently readable Raw terminal. Keep flat-name behavior and disputed peers. Use synthetic gates and the 31 real splits as a separate spot check.

## 2. 限定处理 0.177 的省略 / Handle scoped omission narrowly

先在 [参数比较](https://github.com/Yijia-Zhou/session-analyzer/blob/c45e0317da1e9bd37e26f941028cb629eef801ec/src/codex-turn-items.js#L283-L318) 区分值相同、确实不同、无法核实和“符合 writer 省略条件”。最后一种只参与已验证的 Paginated MCP 完成归属。结合 [候选消歧](https://github.com/Yijia-Zhou/session-analyzer/blob/c45e0317da1e9bd37e26f941028cb629eef801ec/src/codex-turn-items.js#L1060-L1160)，不让疑似省略记录掩盖矛盾。 / Distinguish equality, conflict, unverifiable identity and a possible producer omission. Use the last category only in Paginated MCP adjudication.

1. 原请求在先，唯一的 function 通道、同一物理所有者、显式线程和 turn 一致，调用 ID、环境摘要、server、tool 全匹配。无多候选、无异域 stamp、无竞争动态注册。完成参数字段**存在且为 null**。真实 null 先按值相等处理。 / Require ordered unique ownership, matching stamps and registration, no competing carrier and explicit terminal null. Equal null remains an ordinary equality case.
2. 对原请求解析后的值按 writer 紧凑序列化核实 **>262144 UTF-8 字节**。首行版本、原始字符串长度、UTF-16 长度、空白或单独的 null 都不足。优先支持有界、可精确重编码的 JSON。对重复键、极端数值、不可验证的媒体替换或跨语言浮点格式差异，只有可证明超过阈值的下界才可继续。现有 64 Ki 额外身份核验限制单独保留。 / Prove the encoded byte bound, excluding whitespace. Require conservative size evidence for duplicate keys, lossy numeric conversion or media substitution. Preserve the separate identity budget.
3. 终态有明确 outcome 时可归一项，在 Detail 标明“完成项未保存参数”，仍从原请求展示可验证内容。保留逐行 Raw，禁用任何依据丢失参数推断账号或 widget 的逻辑。普通回执只证明返回。两个可能真实的终态发生冲突时两者退到 Protocol，Main 不宣称 success。 / Attach a verified outcome with an omission notice and exact references. Avoid account inference. Competing credible terminals must remain disputed.
4. `over` 对齐 `full` 的 failed、三个 Raw、一次调用、标记 1/0/1、叙事与调试展开。`overNoOutput` 仅归两条。`overConflict` 现误选 success，改成争议。`overExact`、`smallNull`、`wrongEnv`、`wrongServer`、`overOtherTool`、`overForeign`、`overDuplicate`、`before`、`overCross` 和 `overLate` 禁止宽松吞并。`orphan` 保持独立完成，不能凭空补请求。0.177.4 插件 Paginated 恢复 14/17，另补“超限成功”及数值、媒体阈值测试。 / Recover the full control and retain every negative control. Bring scoped failures back to 14/17. Add successful overflow and precision-sensitive fixtures before implementation.

## 3. 定时提示镜像 / Scheduled prompt mirrors

在 [typed 镜像索引](https://github.com/Yijia-Zhou/session-analyzer/blob/c45e0317da1e9bd37e26f941028cb629eef801ec/src/codex-logical.js#L1276-L1314) 为 `agent.automation_run` 增设小范围候选，沿用 [完整输出比较](https://github.com/Yijia-Zhou/session-analyzer/blob/c45e0317da1e9bd37e26f941028cb629eef801ec/src/codex-external-input.js#L47-L59)。只在自有同 turn 同线程、明确额外上下文标志、非客户端输入、具名无 call_id、typed 终态唯一且独立 UUID、顺序吻合、完整等值且无媒体占位时采纳。允许中间有对应 world_state。不要按文字窗口全局去重。 / Add a narrowly scoped mirror candidate for explicitly marked additional context and a unique typed prompt. Require exact full output, order, ownership and no call ID. Account for intervening world-state evidence.

- `autoDouble` 从两项变为一项，保留两条 Raw，工具次数 0。`autoRepeat` 两轮从三项变两项。`autoBase`、`scheduled` 单独存在仍可读。`autoId` 保持原有唯一归属。`autoDifferent`、`autoCross`、`autoMultiple` 不得合并。再补其他 namespace、缺标、截短正文和其他外部工具输入。 / Merge only demonstrable mirrors. Two deliveries still need two visible events. Keep different bodies, repeated peers and cross-turn records separate.

## 4. V3 与中性终态 / V3 and neutral receipts

- 先在 [协调表](https://github.com/Yijia-Zhou/session-analyzer/blob/c45e0317da1e9bd37e26f941028cb629eef801ec/src/shared/agent-coordination.js#L9-L20) 补 stop_agent，再在 [调用归属](https://github.com/Yijia-Zhou/session-analyzer/blob/c45e0317da1e9bd37e26f941028cb629eef801ec/src/codex-logical.js#L1603-L1628) 验证原生命名空间、V3、时间域及明确目标。`stop` 应为一项 agent_coordination，关联唯一活动，停止请求与任务完成分开显示。`fakeStop` 保持普通工具，V2 interrupt 和旧 close 保持语义。worker 自停没有活动仍保留请求和回执。 / Register stop and validate the native owner. Associate verified activity, preserve self-stop without activity, and keep MCP namesakes independent.
- 现有 [详情目标](https://github.com/Yijia-Zhou/session-analyzer/blob/c45e0317da1e9bd37e26f941028cb629eef801ec/src/codex.js#L3700-L3738) 和 [导航](https://github.com/Yijia-Zhou/session-analyzer/blob/c45e0317da1e9bd37e26f941028cb629eef801ec/src/shared/collaboration-navigation.js#L1-L36) 仅接受索引内已确认身份。只有活动的目标 ID、路径和已验证的父关系一致才可补链接。子代理同名、跨项目、重用 ID、父级推断或活动缺失均禁跳。浏览器正例验证跳到子级并回到原事件。 / Link only a uniquely verified child. Never resolve solely by path or nickname. Test return to the selected event.
- 另拆独立批次处理仅有文本回执的协调工具。`v3close`、`v3settings`、`v3settingsOn` 实际调用被拒却显示 success。缺结构化终态时优先 completed 或未知，成功要求独立证据。`badStop` 和 Guardian 拒绝同样避免依赖自然语言推断失败。注意当前 [逻辑状态](https://github.com/Yijia-Zhou/session-analyzer/blob/c45e0317da1e9bd37e26f941028cb629eef801ec/src/codex-logical.js#L678-L686) 使“只加名称”也可能新增错误成功。 / A name-only patch can turn failed stops into false successes. Keep unverified text returns neutral and require independent success evidence.

## 5. 可增强、补证和维持现状 / Enhancements, evidence gaps and boundaries

| 处置 / Decision | 小范围与验收 / Scope and acceptance |
|---|---|
| 可增强 / optional | `src/codex.js`、[缓存](https://github.com/Yijia-Zhou/session-analyzer/blob/c45e0317da1e9bd37e26f941028cb629eef801ec/src/codex-cache-observation.js#L90-L131) 和配置详情可分列 Guardian、模型、incomplete、client_turn_id、继承与实际 tier、输出 schema、转录存在性。零新增 Main 工具或缓存请求，定位只用显式证据，不默认索引不透明文本。 / Add separate observations in Detail without new Main tools or cache requests. |
| 2C 独立设计 / separate accounting | 定义统计单位后才建账。采样按真实 owner 和 response 核对，跨线程同模型同 usage 的 Guardian 镜像只显示关联。冲突 ID 不自动去重。token_count、checkpoint、turn/thread 累计和继承不作为增量。用不完整响应、重复 ID、冷恢复、缺失模型、父模型不同作门槛。 / Define units first. Never add snapshots or inherited counters. Explicitly test collisions, incomplete responses and model differences. |
| 待补证 / investigate | [12 月 20 日复扫](corpus.md)中的 14 条注册不对称记录、Code Mode 内层完成是否应与外层合并、真实 generation 重连、子级环境恢复截点、迁移重写和音频上传。要求可复现的来源和归属才扩展。维持 [执行清单](https://github.com/Yijia-Zhou/session-analyzer/blob/c45e0317da1e9bd37e26f941028cb629eef801ec/src/codex-code-mode-attempt-inventory.js#L70-L92) 的保守准入。 / Require source-level identity before merging nested calls or the 14 asymmetric registrations from the December 20 rescan. |
| 暂不改 / keep | `src/codex-rollout-history.js`、`src/codex-rollout-storage.js`、`src/codex-turn-lineage.js` 既有链、压缩、父根关系继续用现有测试。不要因 UI 通知、模型目录、重放或低命中率改全局限额、存储范围和默认索引。 / Retain storage, lineage, resource limits and discovery boundaries. |

后续每批先将对应合成案例转为回归，覆盖 [现有 0.155–160 turn items](../../../test/codex-0155-0160-turn-items.test.js)、[外部输入](../../../test/codex-external-input.test.js)、[协作导航](../../../test/collaboration-navigation.test.js) 等相关测试。对照四路径、CLI、两种展示与中英文，核对失败筛选、折叠、计数、Detail、逐引用 Raw 及导航。更新双语规格、设计、覆盖矩阵和相应计划。 / Promote only the relevant synthetic cases, run affected tests and verify both presentations, languages, exact evidence, filtering and navigation. Update the bilingual product and design records during implementation.
