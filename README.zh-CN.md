# Session Analyzer

[English README](README.md)

**Codex、Claude Code 与 DeepSeek Harness 的本地会话历史查看器。**

**回看 AI 做了什么、具体怎么做的。** 消息容易被工具调用和长输出淹没，想检查某一步的细节也不方便。Session Analyzer 把消息与工具活动放在一起连贯呈现，让你结合上下文展开命令、文件修改和执行结果。需要先找回旧工作时，还可以按项目浏览和搜索历史会话。

Session Analyzer 在本地读取已有转录，不修改或上传其内容。在浏览器中即可回顾当前或历史会话已保存的工作记录。

[快速开始](#快速开始) · [回顾会话](#回顾一次会话做了什么) · [查看操作](#查看一次具体操作怎么做的) · [搜索历史](#找回旧会话继续阅读)

![Session Analyzer 左侧显示项目会话，中间连贯呈现工作过程，右侧展示命令详情](https://raw.githubusercontent.com/Yijia-Zhou/session-analyzer/v0.2.1/docs/assets/readme/session-analyzer-overview.png)

查看具体操作时，周围的工作上下文始终可见。下方演示均使用合成 Codex 转录。

## 快速开始

准备 **Node.js 24**（推荐）和 npm，运行以下命令，将 `<…>` 替换为其中一个来源：

```text
npx session-analyzer@0.2.1 --source <codex|claude-code|deepseek-harness>
```

该版本的变更见[发布记录](https://github.com/Yijia-Zhou/session-analyzer/releases/tag/v0.2.1)。

打开 [localhost:17890](http://127.0.0.1:17890/)，选择项目并等待索引完成，再从左侧打开会话，即可开始阅读。

可选：添加 `--repo "<path-to-project>"`，指定要查看历史的项目。

想省去配置？[让 agent 替你启动](#让-agent-替你启动)。

## 回顾一次会话做了什么

下方示例中，agent 修改两个文件，遇到测试失败，补充修复后再次运行测试。在默认 **Timeline** 中按顺序阅读消息与工具活动，收起输出，并随时展开需要的细节。

![工具密集的合成会话在折叠 Timeline 中仍能连贯阅读消息与工具活动](https://raw.githubusercontent.com/Yijia-Zhou/session-analyzer/v0.2.1/docs/assets/readme/session-reading-timeline.png)

工具调用太多时，切换到 **Trajectory**，用紧凑视图回看同一段对话与工具活动。展开工具组可查看具体操作，也可以通过序列概览导航。

![同一会话片段的 Trajectory 呈现，保留可读消息并紧凑归组可展开的工具活动](https://raw.githubusercontent.com/Yijia-Zhou/session-analyzer/v0.2.1/docs/assets/readme/session-reading-trajectory.png)

两种视图都显示当前已加载的事件；长会话可继续加载更多。

## 查看一次具体操作怎么做的

需要核查某次修改或失败命令时，在 **Timeline** 中展开对应事件，或在 **Trajectory** 中选择该操作。Timeline 在事件内显示命令输出与高亮修改，并在右侧提供补充详情；Trajectory 则在右侧打开所选操作的详情。结合周围的工作上下文，看清请求了什么、返回了什么。

![展开的 Timeline 补丁在中间显示高亮修改，右侧提供结果、文件与来源信息](https://raw.githubusercontent.com/Yijia-Zhou/session-analyzer/v0.2.1/docs/assets/readme/operation-detail.png)

看清请求了什么、修改了什么、工具返回了什么，再继续阅读会话。**Protocol layer（协议层）** 提供支持这些活动的运行记录。结构化详情不足时，可通过 **Raw records（原始记录）** 或事件的原始引用核对最初的转录条目。

## 找回旧会话，继续阅读

记得文件名、命令或一句话，却忘了在哪次会话中？点击搜索旁的 **session（会话）** 范围按钮，选择 **Entire project（整个项目）**，搜索消息、命令、文件路径与输出。打开命中即可进入另一个会话的对应事件，再接着阅读周围的工作。

![从一个会话发起整个项目搜索，打开另一个会话中的命中并继续阅读](https://raw.githubusercontent.com/Yijia-Zhou/session-analyzer/v0.2.1/docs/assets/readme/project-search-and-read.gif)

演示从会话 A 开始，搜索 `npm test -- project-switch`，在会话 B 中找到该命令，最后停在 B 的对应操作与上下文。实际使用时，换成自己历史中记得的文件名、命令或短语。搜索按忽略大小写的普通文本匹配；通过独立的文件、类型和状态筛选缩小范围。`status:failed` 等文字仍按字面搜索。

## 需要时，补全上下文

- **关联会话：**沿受支持的 review、subagent 与 fork 关系查看继承上下文、返回父会话。可用性取决于各来源实际记录的关系。
- **Code Mode：**通过结构化请求与结果查看工具编排中受支持的操作。展示覆盖取决于来源与已记录的证据。
- **Codex Token 与缓存观测：**查看单次请求的 Token 计量，以及保守推断的缓存复用下降，并跳转到对应的协议层证据。这些观测不证明缓存过期，也不代表服务端缓存状态。

![合成 Codex subagent 会话展示继承上下文，并导航返回父会话](https://raw.githubusercontent.com/Yijia-Zhou/session-analyzer/v0.2.1/docs/assets/readme/derived-session-provenance.gif)

这个 Codex subagent 示例展示委派文档任务中的继承上下文导航。不同来源之间的差异见[来源支持与边界](https://github.com/Yijia-Zhou/session-analyzer/blob/v0.2.1/docs/design-docs/transcript-source-adapters.md)。

## 来源与环境要求

| 来源 | 默认转录根目录 | 自定义根目录参数 |
| --- | --- | --- |
| Codex（默认） | `~/.codex` | `--codex-home` |
| Claude Code | `~/.claude` | `--claude-home` |
| DeepSeek Harness | `~/.dsh/sessions` | `--dsh-home` |

在对应参数后填写转录根目录。DeepSeek Harness 使用会话持久化目录作为根。也可以在项目选择界面切换来源或编辑根目录，无需重启。任一时刻只扫描活跃来源，不构建混合来源索引。

Claude Code 与 DeepSeek Harness 仍在快速演进；v0.2.1 反映发布时已验证的转录格式，上游后续新增的事件可能暂时还没有专门支持。

已安装 CLI 支持 **Node.js 22 起的 LTS 版本**，推荐 **24**，并使用 npm 安装。Codex `.jsonl.zst` 与 DeepSeek `session.jsonl.zstd` 需要 Node 内置 Zstandard API；Node 22 从 **22.15.0** 起提供，最终以实际能力检查为准。没有该能力时，未压缩的 Codex `.jsonl` 与 DeepSeek `session.jsonl` 仍可读取。[源码开发](https://github.com/Yijia-Zhou/session-analyzer/blob/v0.2.1/docs/development.md)另有更严格的 Node/npm 策略。

当前会话阅读基于已持久化的历史，不承诺实时监控或自动刷新。视图呈现记录中的操作与结果，不推断隐藏思维或因果关系。

Claude Code 外置的 `tool-results/*` payload 暂不加载或搜索。受支持格式中未识别的事件保留 Protocol／Raw 兜底，但并非每类事件都有专门的展示。未支持的 DeepSeek 格式版本会被跳过，并显示诊断。

服务器默认绑定 `127.0.0.1`。通过 `--host` 暴露到 localhost 之外，可能让其他机器读取当前进程可访问的转录。v0.2 支持的接口是 CLI；内部 HTTP API 与具体版本相关。

## 常见问题与故障排查

**没有项目或会话？** 核对当前来源、转录根目录与项目路径，再清除筛选。零匹配不代表没有历史。见[故障排查](https://github.com/Yijia-Zhou/session-analyzer/blob/v0.2.1/docs/usage/troubleshooting.md)。

**页面打开了，历史就能读了吗？** 等待索引完成，检查会话数与诊断。页面可访问只证明 HTTP 就绪；可读会话也可能与被跳过的工件同时存在。[Agent 指南](https://github.com/Yijia-Zhou/session-analyzer/blob/v0.2.1/docs/usage/agent-quickstart.md)区分这些结果。

**历史很大，或索引失败？** 先尝试普通索引。[诊断与内存恢复指南](https://github.com/Yijia-Zhou/session-analyzer/blob/v0.2.1/docs/usage/troubleshooting.md)提供聚合日志收集方法，以及仅在相关失败后临时调整 heap 的步骤。

## 让 agent 替你启动

复制以下请求，填写项目与来源后交给 agent：

```text
请为我在本地启动 Session Analyzer：https://github.com/Yijia-Zhou/session-analyzer
目标项目：<项目路径>
转录来源：<Codex / Claude Code / DeepSeek Harness>
选择支持该来源的版本，并按对应 README 及其链接的启动指南操作。
核验索引完成，再实际打开一个会话确认可读。
告诉我本地访问地址、实际版本、会话数及任何诊断。
```

[在线启动与验收指南](https://github.com/Yijia-Zhou/session-analyzer/blob/v0.2.1/docs/usage/agent-quickstart.md)涵盖版本选择、配置及实际阅读核验。使用指南是在线文档，不承诺包含在 npm 包内。

## 此 checkout 的原生 pi 会话支持

原生 pi 支持是新增的源码 checkout 功能；上文已发布的 `session-analyzer@0.2.1` 命令**不包含**该功能。完成[源码配置与构建](docs/development.md)后运行：

```sh
npm run dev -- --source pi --repo /path/to/project --pi-home /path/to/pi/agent
```

`--pi-home` 指包含 `sessions/` 的 agent 目录，不是 sessions 目录本身。默认使用已设置的 `PI_CODING_AGENT_DIR`，否则使用 `~/.pi/agent`。也可以在项目选择器选择 **pi** 来切换来源。

适配器读取原生 session version **3**，已按 pi **1.4.0** 核验，不通过 pi 打开或迁移会话。每条根到叶分支作为独立可选 Session，标题显示叶节点 ID。共享历史在每条所属分支中出现，因此计数与搜索命中按分支而非文件计算。重建索引时，延长分支会改变其身份。不支持的版本跳过并报告诊断；无效树保留 Protocol／Raw 回退。详见 [pi 支持范围与限制](docs/design-docs/pi-native-sessions.md)。

## 此 checkout 的原生 Qoder 会话支持

完成[源码配置](docs/development.md)后，在项目选择器选择 **Qoder**，或运行：

```sh
npm run dev -- --source qoder --repo /path/to/project --qoder-home /path/to/.qoder-cn
```

根目录包含 `projects/`，默认为 `~/.qoder-cn`。原生消息、思考、工具结果、子会话和内嵌图片可通过既有视图阅读。此能力属于源码 checkout；详见[覆盖范围与真实案例缺口](docs/design-docs/qoder-native-sessions.md)。

使用 Qoder CN 的 Windows 默认根或其 WSL 挂载路径时，网页服务和 `history serve` 会自动尝试同一 Windows 用户目录下的桌面标题库。自定义位置可用 `--qoder-desktop-db /path/to/main.sqlite` 指定。默认文件缺失时回退到 JSONL 标题。JSONL 显式自定义标题优先，桌面重命名在项目重建索引后生效。默认路径和关闭方法见 [Qoder 启动指南](docs/usage/agent-quickstart.md#native-qoder-in-this-checkout--此-checkout-的原生-qoder)。

## 此 checkout 的原生 WorkBuddy / CodeBuddy 会话支持

完成[源码配置](docs/development.md)后运行：

```sh
npm run dev -- --source workbuddy --repo /path/to/project --workbuddy-home /path/to/config-root
```

也可在项目选择器选择 **WorkBuddy / CodeBuddy** 配置相同来源。根目录包含 `projects/`；默认使用 `CODEBUDDY_CONFIG_DIR` 或 `~/.codebuddy`。本 checkout 面向 CodeBuddy **2.179.0** 随包引擎的原生 JSONL 格式，不是 `--output-format stream-json` 输出，也不代表支持所有 WorkBuddy 桌面数据库／导出。阅读已有历史不需要安装 Buddy、登录账号、API key 或模型连接。详见[覆盖范围与限制](docs/design-docs/workbuddy-native-sessions.md)。上文已发布的 `session-analyzer@0.2.1` 示例**不包含**此来源。

## 此 checkout 的原生 OpenCode 会话支持

源码 checkout 可读取 OpenCode 原生 SQLite 历史，已用 **2.0.27**、**2.1.4**、**2.2.0**、**2.2.2**、**2.4.6**、**2.5.1**、**2.6.4–2.6.7** 和 **2.7.0** 验证对应布局。请使用开发 checkout 运行以下命令。[源码配置与构建](docs/development.md)

```sh
npm run dev -- --source opencode --repo /path/to/project --opencode-home /path/to/opencode.db
```

`--opencode-home` 接受数据库文件或其数据目录。可在项目选择器选择 **OpenCode** 配置此来源。读取历史不依赖 OpenCode CLI、`export`、模型服务或 API key。每个已索引 revision 捕获不可变来源数据，因此即使 OpenCode 后续更新内容，搜索、Detail 与 Raw 仍读取同一份内容。刷新捕获替换版本；刷新失败时保留仍有效的旧 revision 并报告失败。详见 [OpenCode 支持范围、运行时要求与限制](docs/design-docs/opencode-native-sessions.md)。

## 此 checkout 的原生 Antigravity 会话支持

完成[源码配置](docs/development.md)后，在项目选择器选择 **Antigravity**，或运行：

```sh
npm run dev -- --source antigravity --repo /path/to/project --antigravity-home /path/to/.gemini/antigravity-cli
```

根目录包含 `brain/` 与 `conversation_summaries.db`（默认 `~/.gemini/antigravity-cli`）。适配器读取明文 `transcript_full.jsonl`（缺失时回退紧凑版 `transcript.jsonl`），从私有只读 SQLite 快照采集工作区、标题与子代理元数据（不读取 `conversations_fts` 或 Protobuf BLOB），并在数据库标题为空时按需回退到 `annotations/<id>.pbtxt` 标题。消息、推理、工具、并行批处理 `event_refs` 及已确认子代理跳转复用既有视图。此能力属于源码 checkout；详见 [Antigravity 覆盖范围与待实证缺口](docs/design-docs/antigravity-native-sessions.md)。

## 开发与贡献

源码 checkout 新增面向 agent 的只读 `history` 接口：在独立固定项目／来源实例中进行有界事件搜索、上下文窗口及可核验证据读取。`history open --ref <返回的引用>` 将选中事件交给绑定同一快照的查看页；加 `--no-browser` 可返回核对链接。这是开发中新增能力，不表示已发布 `0.2.1` 命令已支持。参见[历史检索指南](docs/usage/history-retrieval.md)和[随包检索 skill](skills/history-retrieval/SKILL.md)。

参阅[开发环境、检查命令与仓库结构](https://github.com/Yijia-Zhou/session-analyzer/blob/v0.2.1/docs/development.md)、[文档索引](https://github.com/Yijia-Zhou/session-analyzer/blob/v0.2.1/docs/README.md)、[架构](https://github.com/Yijia-Zhou/session-analyzer/blob/v0.2.1/docs/design-docs/logical-event-timeline.md)及[性能设计](https://github.com/Yijia-Zhou/session-analyzer/blob/v0.2.1/docs/design-docs/timeline-loading-and-rendering-performance.md)。反馈问题时请附版本、来源和复现步骤；公开报告中使用合成或脱敏转录。

BSD 3-Clause。见 [LICENSE](https://github.com/Yijia-Zhou/session-analyzer/blob/v0.2.1/LICENSE)。
