# Static export text surface / 静态导出文本入口

Phase C builds on the accepted Phase B commit `61f62f96df326aaa93f28ff9ded7b9ea03d854c8`. The branch is `feat/static-agent-text`. The draft review is stacked on the Phase B branch while PR #132 is under review. / 阶段 C 以已通过实际包验收的阶段 B 提交 `61f62f96df326aaa93f28ff9ded7b9ea03d854c8` 为基线，分支为 `feat/static-agent-text`。PR #132 审阅期间，阶段 C 的草稿基于阶段 B 功能分支。

## Decisions / 决定

- Use one text surface in the default export locale, with Main and Protocol Logical Events kept in each Session's existing order. Reuse the already projected Detail and the same message, request and result selection as History read. Include event headings for entries with no text parts. / 使用导出默认语言生成一份文本入口，按会话既有顺序排列 Main 和 Protocol 逻辑事件。重用已经生成的详情，以及历史读取对消息、请求和结果的选择方式。无文本正文的事件也保留事件标题。
- Use hashed Session directory names, source-based event anchors, local navigation between adjacent blocks, and viewer links relative to the serving subpath. The index records original Session IDs, relationships, event ID ranges, byte counts and checksums. / 使用哈希会话目录、来源锚点、相邻文本块导航及相对于托管子路径的查看器链接。索引登记原会话 ID、关系、事件 ID 范围、字节数及校验和。
- Let the publisher supply explicit case groups and the download URL and digest. When no groups are supplied, link the entry Sessions from `llms.txt`. / 发布方显式提供案例分组和下载 URL 与摘要。没有案例分组时，`llms.txt` 链接入口会话。
- Keep one anchor and viewer link for each Logical Event, including entries with no body. Block and index event counts include all Main and Protocol Logical Events. / 每条逻辑事件各保留一个锚点和一个查看器链接，包括无正文的事件。文本块和索引的事件计数均包含所有 Main 和 Protocol 逻辑事件。

## Checks / 核验

Verify the installed command, the opt-in flag and version identity, full block order and checksums, a relative event link mounted below a subpath, exact History read text in a synthetic event, Unicode chunking, and preservation of an oversized event. Also exercise a small file target which shards the text index. The Linux and Windows CI tree comparison enables the text surface. Use synthetic transcripts only. / 核验安装后的命令、开关与版本标识、分块完整顺序及校验和、子路径下的相对事件链接、一条合成事件与历史读取的正文一致性、Unicode 分块及超目标事件保留。另用较小体积目标验证文本索引分片。Linux 和 Windows 的 CI 目录树对照启用文本入口。测试仅用合成转录。

The 77-Session synthetic export produced 368 text blocks for 50,956 Main and Protocol Logical Events. The text surface accounted for about 65.75 MB of the 2.22 GB site. The site contained 1,821 files and reported no warnings. Export took about 850 seconds on the development host. All 368 byte counts and SHA-256 values matched the index. A plain HTTP client fetched `llms.txt` and a text block under a subpath and resolved its viewer link. / 77 会话的合成导出为 50,956 条 Main 和 Protocol 逻辑事件生成了 368 个文本块。2.22 GB 的站点中，文本入口约占 65.75 MB。全站共 1,821 个文件，无警告。开发环境导出耗时约 850 秒。368 个文本块的字节数与 SHA-256 均与索引相符。普通 HTTP 客户端从子路径取回 `llms.txt` 和一个文本块，并解析了其中的查看器链接。

## Publisher acceptance / 发布方验收

The publisher tested PR #133 at `40daffe` with the real public package on Chinese Windows. Export took 768 seconds and produced 1,853 files (2.04 GB), including 401 text blocks (68 MB) containing all 38,891 Main and Protocol Logical Events across 77 Sessions. All block byte counts and checksums matched, and all 300 sampled viewer links opened the intended events. One indivisible event produced a 243,221-byte block and a `FILE_ABOVE_CHUNK_TARGET` warning. The scan found no exporter-machine user or directory strings. All 25 focused tests passed. / 发布方在中文 Windows 上用真实公开包核验了 PR #133 的 `40daffe`。导出用时 768 秒，共 1,853 个文件（2.04 GB），其中 401 个文本块（68 MB）收录 77 个会话的全部 38,891 条 Main 和 Protocol 逻辑事件。所有块的字节数及校验和相符，抽查的 300 条查看器链接均打开了对应事件。一条不可拆分事件生成 243,221 字节的块，并有 `FILE_ABOVE_CHUNK_TARGET` 警告。扫描未发现导出机器的用户名或目录，25 项聚焦测试全部通过。

After the publisher's feedback, verify that raw Markdown preserves machine identifiers, Markdown metacharacters in titles render literally, the recorded project selection appears in the PowerShell command, and forbidden control bytes become visible escapes. Check the `agentText` counters in `export-report.json` and follow the parent and child links to the first block. / 根据发布方反馈补充核验原始 Markdown 的机器标识可逐字复制、标题中的 Markdown 特殊字符照原文显示、PowerShell 命令包含记录中的项目选择参数，以及不允许的控制字节已转为可见文本。对照 `export-report.json` 的 `agentText` 计数，并沿父子会话链接打开首块。

The publisher repeated the real-package checks on `08ee0c0`. All 38,891 Event IDs were literal, all 401 block sizes and hashes matched, all 300 sampled viewer links opened the intended event, and all 130 relationship links led to the relative Session's first block. The 4,038 control-character replacements across 17 events and 10 files matched independent counts. The only block above target was 243,248 bytes. All 27 focused tests passed. The publisher accepted retaining separate links for events without a body. / 发布方用真实包复验了 `08ee0c0`。38,891 个事件 ID 均可逐字复制，401 个块的大小和校验和均与索引相符，抽查的 300 条查看器链接均打开对应事件，130 条父子会话链接均指向对方首块。17 个事件、10 个文件中的 4,038 处控制字符转义与独立统计一致。唯一超目标的块为 243,248 字节。27 项聚焦测试均通过。发布方接受为无正文事件保留逐条链接。

The publisher reproduced a console decoding failure in Windows PowerShell 5.1 with code page 936. The shell regression extracts the generated search and read block, sets that starting code page on Windows, and uses a synthetic Chinese transcript. It runs the generated POSIX snippet on Linux with the same transcript. / 发布方在代码页 936 的 Windows PowerShell 5.1 中复现了控制台解码失败。回归测试提取生成的查询和读取命令，在 Windows 中先设为该代码页，再使用包含中文的合成转录。Linux 使用同一份转录运行生成的 POSIX 命令。

From the checkout, configure the package directory and recorded project root as in [Phase B](2026-12-06-static-export.md#local-acceptance-powershell--本地验收). Use `--agent-text` in the same PowerShell export command. For example, after setting `$codexHome`, `$recordedRoot` and `$site`, run the following. / 在工作副本中，按[阶段 B](2026-12-06-static-export.md#local-acceptance-powershell--本地验收)配置来源目录与记录项目根。在同一条 PowerShell 导出命令中加入 `--agent-text`。设置 `$codexHome`、`$recordedRoot` 和 `$site` 后可运行下列命令。

```powershell
npm run build
node server.js export-static --source codex --codex-home $codexHome --repo $recordedRoot --project-path-semantics posix --out $site --agent-text
py -m http.server --bind 127.0.0.1 --directory $site 8080
```

Open `http://127.0.0.1:8080/llms.txt` and follow a Session link with JavaScript disabled. Confirm adjacent-block navigation, a parent or child Session entry, and the event link back to the viewer after enabling JavaScript. Review `export-report.json` for `categories.agentText`, file count and warnings. To add publication metadata, pass `--agent-cases` with a JSON array of `{ "title": "Case title", "sessionIds": ["session-id"] }` entries. Pass `--package-url` and `--package-sha256` together for the source archive. / 禁用 JavaScript 后打开 `http://127.0.0.1:8080/llms.txt` 并跟随一个会话链接，核对相邻文本块导航和父子关系。启用 JavaScript 后核对返回查看器的事件链接。在 `export-report.json` 核对 `categories.agentText`、文件数和警告。可用 `--agent-cases` 传入由 `{ "title": "案例标题", "sessionIds": ["会话 ID"] }` 条目组成的 JSON 数组。来源包 URL 和摘要分别通过 `--package-url` 与 `--package-sha256` 成对提供。
