# Publisher overlays / 发布方叠加层

Build the browser assets when working from source. Pass a directory containing any combination of `annotations.json`, `translations.json`, and `sessions.json`. The directory can be empty. Each supplied file must be ordinary UTF-8 JSON. Other files, subdirectories and file symlinks are rejected. / 从源码使用时先构建浏览器资产。向命令提供包含 `annotations.json`、`translations.json`、`sessions.json` 中任意文件的目录，也可用空目录。提供的文件须为普通 UTF-8 JSON。其他文件、子目录和文件符号链接会导致导出失败。

```powershell
npm run build
node server.js export-static --source codex --codex-home $codexHome --repo $recordedRoot --project-path-semantics posix --out $site --overlay $overlayDir --agent-text
```

Set `$recordedRoot` to the root from the transcript and select its recorded path semantics. Use `--agent-cases` for named case groups, `--title` to label the browser tab and static viewer header, and `--home-url` / `--home-label` to add a portal back-link. Export makes the supplied overlay public alongside the viewer. / 将 `$recordedRoot` 设为转录中的项目根并选择对应的路径语义。可用 `--agent-cases` 设置具名案例分组，用 `--title` 标注浏览器标题与静态页头，用 `--home-url` / `--home-label` 添加门户返回链接。导出后，所提供的叠加层随查看器一起公开。

## Annotation file / 注释文件

```json
{
  "schemaVersion": 1,
  "annotations": [{
    "sessionId": "synthetic-session",
    "eventId": "synthetic-event",
    "kind": "turning-point",
    "title": { "zh": "确认约束", "en": "Confirm the constraint" },
    "note": { "zh": "**测试**覆盖了回归。", "en": "The **test** covers the regression." },
    "author": "Synthetic reviewer",
    "date": "2026-12-07",
    "status": "reviewed"
  }]
}
```

The target must be a Main or Protocol Logical Event in the selected project. `kind` accepts `turning-point`, `dead-end`, `verification` and `retraction`. Both languages are required. Multiple annotations for an event retain input order. `status` accepts `draft` or `reviewed`. Each draft adds an `OVERLAY_DRAFT_ANNOTATION` warning to the report. / 目标须为选定项目的 Main 或 Protocol 逻辑事件。`kind` 可取 `turning-point`、`dead-end`、`verification`、`retraction`。中英文均必填。同一事件的多条注释按输入顺序显示。`status` 可取 `draft` 或 `reviewed`。每条草稿会在报告中产生一条 `OVERLAY_DRAFT_ANNOTATION` 警告。

## Session title file / 会话标题文件

```json
{
  "schemaVersion": 1,
  "sessions": [{
    "sessionId": "synthetic-session",
    "title": { "en": "Synthetic session title" }
  }]
}
```

Each entry maps a `sessionId` in the export to localized `title` strings (`en`, `zh`, or both). Duplicate `sessionId` rows and unknown Sessions are rejected. Locales omitted from `title` retain the Session's recorded title in the viewer (with `recordedTitle` preserved in the exported payload). / 每条记录将导出中的 `sessionId` 映射到可选的 `en`、`zh` 或双语标题。重复的 `sessionId` 或未知会话会被拒绝。未提供某语言标题时，查看器在该语言下保留原始记录标题（导出数据同时保留 `recordedTitle`）。

## Translation file / 译文文件

```json
{
  "schemaVersion": 1,
  "translations": [{
    "sourceSha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    "occurrences": [{ "sessionId": "synthetic-session", "eventId": "synthetic-event" }],
    "sourceLanguage": "zh",
    "targetLanguage": "en",
    "text": "Synthetic translation.",
    "provenance": "machine",
    "model": "Synthetic model",
    "date": "2026-12-07",
    "reviewer": null
  }]
}
```

Replace the example hash and IDs. Use a single entry for multiple occurrences of the same source. Each target must be a `user_message` or `assistant_message` and can have one translation. `provenance` accepts `machine` or `human`. Machine translation requires `model`. Supply a nonempty `reviewer` to record human review. / 替换示例哈希与 ID。同文多处出现可共用一条译文。目标须为 `user_message` 或 `assistant_message`，每个目标只能有一条译文。`provenance` 可取 `machine` 或 `human`。机器翻译须提供 `model`。填写审校人 `reviewer` 表示经过人工审校。

### Computing the source digest / 计算原文摘要

Hash the UTF-8 bytes of the bounded Markdown source from the shared History `message` projection. The section label, text-block indentation and control-character escapes are outside the digest. CRLF, lone CR, LF, spaces, and the presence or absence of a final newline count as recorded. For the normal Codex `Message` section, request the English History projection and remove exactly the first `[Message]\n` label from the decoded JSON string. For messages requiring paging, concatenate the decoded parts by their offsets before removing the label. / 对共享历史 `message` 投影中有界 Markdown 原文的 UTF-8 字节计算哈希。区段标签、文本块缩进和控制字符转义不计入。CRLF、单独 CR、LF、空格以及末尾有无换行均按原文计入。对于普通 Codex `Message` 区段，读取英文投影并仅删除解码后字符串开头的 `[Message]\n` 标签。需分页时，按 offset 拼接解码后的片段，再删除标签。

For a single complete Codex message, pipe the History JSON to Node as below. Replace `REF` with an event reference from that local History service. The script requires a complete single-page message and fails on a different section shape. / 对可以一页完整读取的 Codex 消息，可将 History JSON 按下例交给 Node。将 `REF` 换为该本地服务返回的事件引用。脚本只接受完整的单页消息，遇到其他区段格式会报错。

```sh
node server.js history read --ref 'REF' --parts message --text-format text --presentation full --length 100000 --max-bytes 1048576 |
  node -e 'const fs = require("node:fs"); const crypto = require("node:crypto"); const result = JSON.parse(fs.readFileSync(0, "utf8")); const p = result.items?.[0]?.parts?.find(p => p.part === "message"); const prefix = "[Message]\n"; if (!p?.available || p.offset !== 0 || p.nextOffset !== null || !p.text.startsWith(prefix)) throw Error("Read a complete English Codex Message section"); console.log(crypto.createHash("sha256").update(p.text.slice(prefix.length), "utf8").digest("hex"));'
```

In Windows PowerShell 5.1, decode the native command's output as UTF-8 and parse it in PowerShell. This keeps any CR, LF and trailing spaces in the decoded message. / 在 Windows PowerShell 5.1 中，用 UTF-8 解码原生命令输出，再在 PowerShell 内解析。解码后的消息会保留原有的 CR、LF 和尾部空格。

```powershell
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$json = node server.js history read --ref 'REF' --parts message --text-format text --presentation full --length 100000 --max-bytes 1048576
if ($LASTEXITCODE -ne 0) { throw 'History read failed' }
$read = ($json -join "`n") | ConvertFrom-Json
$part = $read.items[0].parts | Where-Object { $_.part -eq 'message' }
$prefix = "[Message]`n"
if (-not $part.available -or $part.offset -ne 0 -or $null -ne $part.nextOffset -or
    -not $part.text.StartsWith($prefix, [StringComparison]::Ordinal)) {
    throw 'Read a complete English Codex Message section'
}
$sha = [Security.Cryptography.SHA256]::Create()
try {
    $bytes = [Text.Encoding]::UTF8.GetBytes($part.text.Substring($prefix.Length))
    [BitConverter]::ToString($sha.ComputeHash($bytes)).Replace('-', '').ToLowerInvariant()
} finally {
    $sha.Dispose()
}
```

## Export, reading and automation / 导出、阅读与自动化

The exporter reports all format errors, including duplicate occurrences, before indexing the transcript. For valid input files, it reports reference errors and stale digests together after checking the events. The report's `overlay` object records annotation totals by kind, translation rows, translated events, optional `sessionTitles` count, and draft warnings. / 导出器在建立日志索引前汇总格式问题，包括出现位置重复。输入格式有效时，导出器核对事件后汇总引用问题及哈希不符。报告的 `overlay` 对象统计各类注释、译文条目、译文覆盖的事件、可选 `sessionTitles` 数量和草稿警告。

When annotations are present, the sidebar defaults to a **Trail nodes** tab (alongside **All sessions** with per-session node counts), renders color-coded kind filter pills, adds a timeline guided stepper (`← Prev node` / `Next node →`), and automatically expands an inline callout directly under the selected event’s header (readers can collapse or reopen it from the header badge). Translations whose target language matches the active display locale expand automatically directly above the original body in expanded Timeline cards (and show translated snippets in Trajectory view), while non-matching translations stay collapsed below the event; a compact coverage note explains partial translation coverage. **Include translations** defaults on when matching-locale translations exist, adding a translation-matches section to the active session or project search. Original search counts continue to refer to the transcript. Each result links to its event. / 存在注释时，侧边栏默认展示**轨迹节点**标签页（并与带节点数徽标的**全部会话**标签页切换），提供彩色类型筛选胶囊与时间线步进导览栏（`← 上一节点` / `下一节点 →`），并在选中带注释事件时于事件头部下方自动展开导读卡片（也可通过卡片“收起”或头部徽标手动折叠/重开）。目标语言与当前显示语言匹配的译文会在已展开的时间线卡片正上方自动展开（并在 Trajectory 视图显示译文摘录），其余译文则默认折叠在事件下方；界面另以简短说明注明部分译文的覆盖范围。存在匹配语言译文时，**包含译文**默认勾选，为当前会话或项目搜索补充译文命中区。原有搜索计数仍指日志中的命中。每条结果链接到对应事件。

On an overlay site, `sessionAnalyzer.getAnnotations()` lists all annotations. Pass `{sessionId}` to restrict the list or `{sessionId, eventId}` for a single event. `sessionAnalyzer.getTranslation({sessionId, eventId})` returns the translation and provenance, or `null` when absent. A missing overlay dataset produces `OVERLAY_UNAVAILABLE` on these methods while the base viewer and its APIs remain available. / 在叠加层站点中，`sessionAnalyzer.getAnnotations()` 列出全部注释，可传 `{sessionId}` 限制到会话，或传 `{sessionId, eventId}` 查看单个事件。`sessionAnalyzer.getTranslation({sessionId, eventId})` 返回译文及出处，无译文时返回 `null`。叠加层数据无法加载时，这两个方法返回 `OVERLAY_UNAVAILABLE`，基础查看器和它的 API 仍可用。

With `--agent-text`, text blocks place publisher additions in an explicitly labeled subsection and include any publisher English Session title in block headers and `llms.txt`. `llms.txt` indexes turning points by case or by Session, marks drafts, and links to both surfaces. Local `history read` reads the source transcript. / 启用 `--agent-text` 时，文本块将发布方附加内容放入有明确标识的小节，并在提供时于块文件头及 `llms.txt` 附上发布方英文会话标题。`llms.txt` 按案例或会话索引转折点，标明草稿，并链接两个入口。本地 `history read` 读取来源日志。
