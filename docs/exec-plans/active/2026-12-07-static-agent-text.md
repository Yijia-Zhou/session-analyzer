# Static export text surface / 静态导出文本入口

Phase C builds on the accepted Phase B commit `61f62f96df326aaa93f28ff9ded7b9ea03d854c8`. The branch is `feat/static-agent-text`. The draft review is stacked on the Phase B branch while PR #132 is under review. / 阶段 C 以已通过实际包验收的阶段 B 提交 `61f62f96df326aaa93f28ff9ded7b9ea03d854c8` 为基线，分支为 `feat/static-agent-text`。PR #132 审阅期间，阶段 C 的草稿基于阶段 B 功能分支。

## Decisions / 决定

- Use one text surface in the default export locale, with Main and Protocol Logical Events kept in each Session's existing order. Reuse the already projected Detail and the same message, request and result selection as History read. Include event headings for entries with no text parts. / 使用导出默认语言生成一份文本入口，按会话既有顺序排列 Main 和 Protocol 逻辑事件。重用已经生成的详情，以及历史读取对消息、请求和结果的选择方式。无文本正文的事件也保留事件标题。
- Use hashed Session directory names, source-based event anchors, local navigation between adjacent blocks, and viewer links relative to the serving subpath. The index records original Session IDs, relationships, event ID ranges, byte counts and checksums. / 使用哈希会话目录、来源锚点、相邻文本块导航及相对于托管子路径的查看器链接。索引登记原会话 ID、关系、事件 ID 范围、字节数及校验和。
- Let the publisher supply explicit case groups and the download URL and digest. When no groups are supplied, link the entry Sessions from `llms.txt`. / 发布方显式提供案例分组和下载 URL 与摘要。没有案例分组时，`llms.txt` 链接入口会话。

## Checks / 核验

Verify the installed command, the opt-in flag and version identity, full block order and checksums, a relative event link mounted below a subpath, exact History read text in a synthetic event, Unicode chunking, and preservation of an oversized event. Also exercise a small file target which shards the text index. The Linux and Windows CI tree comparison enables the text surface. Use synthetic transcripts only. / 核验安装后的命令、开关与版本标识、分块完整顺序及校验和、子路径下的相对事件链接、一条合成事件与历史读取的正文一致性、Unicode 分块及超目标事件保留。另用较小体积目标验证文本索引分片。Linux 和 Windows 的 CI 目录树对照启用文本入口。测试仅用合成转录。

The 77-Session synthetic export produced 368 text blocks for 50,956 Main and Protocol Logical Events. The text surface accounted for about 65.75 MB of the 2.22 GB site. The site contained 1,821 files and reported no warnings. Export took about 850 seconds on the development host. All 368 byte counts and SHA-256 values matched the index. A plain HTTP client fetched `llms.txt` and a text block under a subpath and resolved its viewer link. / 77 会话的合成导出为 50,956 条 Main 和 Protocol 逻辑事件生成了 368 个文本块。2.22 GB 的站点中，文本入口约占 65.75 MB。全站共 1,821 个文件，无警告。开发环境导出耗时约 850 秒。368 个文本块的字节数与 SHA-256 均与索引相符。普通 HTTP 客户端从子路径取回 `llms.txt` 和一个文本块，并解析了其中的查看器链接。

## Publisher acceptance / 发布方验收

From the checkout, configure the package directory and recorded project root as in [Phase B](2026-12-06-static-export.md#local-acceptance-powershell--本地验收). Use `--agent-text` in the same PowerShell export command. For example, after setting `$codexHome`, `$recordedRoot` and `$site`, run the following. / 在工作副本中，按[阶段 B](2026-12-06-static-export.md#local-acceptance-powershell--本地验收)配置来源目录与记录项目根。在同一条 PowerShell 导出命令中加入 `--agent-text`。设置 `$codexHome`、`$recordedRoot` 和 `$site` 后可运行下列命令。

```powershell
npm run build
node server.js export-static --source codex --codex-home $codexHome --repo $recordedRoot --project-path-semantics posix --out $site --agent-text
py -m http.server --bind 127.0.0.1 --directory $site 8080
```

Open `http://127.0.0.1:8080/llms.txt` and follow a Session link with JavaScript disabled. Confirm adjacent-block navigation, a parent or child Session entry, and the event link back to the viewer after enabling JavaScript. Review `export-report.json` for `categories.agentText`, file count and warnings. To add publication metadata, pass `--agent-cases` with a JSON array of `{ "title": "Case title", "sessionIds": ["session-id"] }` entries. Pass `--package-url` and `--package-sha256` together for the source archive. / 禁用 JavaScript 后打开 `http://127.0.0.1:8080/llms.txt` 并跟随一个会话链接，核对相邻文本块导航和父子关系。启用 JavaScript 后核对返回查看器的事件链接。在 `export-report.json` 核对 `categories.agentText`、文件数和警告。可用 `--agent-cases` 传入由 `{ "title": "案例标题", "sessionIds": ["会话 ID"] }` 条目组成的 JSON 数组。来源包 URL 和摘要分别通过 `--package-url` 与 `--package-sha256` 成对提供。
