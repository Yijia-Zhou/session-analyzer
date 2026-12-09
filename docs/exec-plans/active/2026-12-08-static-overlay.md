# Stage D publisher overlay / 阶段 D 发布方叠加层

The starting point is `f6255c60d98b9e415cca1eccfaaa5a98d6770207` on `v0.3.0-development`. Deliver a draft pull request to that branch. Use synthetic inputs for implementation, review and CI. / 从 `v0.3.0-development` 的 `f6255c60d98b9e415cca1eccfaaa5a98d6770207` 开始，提交指向该分支的草稿 PR。实现、审阅和 CI 均使用合成输入。

## Implementation / 实现

- Read and validate both optional files, then verify references and SHA-256 against the verified event Detail as the exporter visits the default locale. Collect per-entry diagnostics and rely on the staged export for atomic publication. / 读取并验证两个可选文件，再由导出器访问默认语言的已核验事件详情时检查引用和 SHA-256。汇总逐条诊断，沿用暂存导出实现原子发布。
- Put publisher data and its loader in an opt-in static namespace. Ship the loader and styles from independent source assets. This keeps the disabled export tree identical to the accepted Phase C fixture. / 将发布方数据及加载器放在按需启用的静态命名空间，使用独立源文件提供加载器和样式。关闭时，整棵导出目录与阶段 C 已验收用例逐字节相同。
- Render Markdown with the Codex message dialect as typed DOM nodes. Preserve literal HTML as text, and use alternative text for remote images. Let the viewer search the separate translation field when requested. / 用 Codex 消息的 Markdown 设置生成有类型的 DOM 节点；原始 HTML 按字面文本显示，外部图片显示替代文字。按需搜索独立的译文字段。
- Add publisher-only text sections and a turning-point directory. Keep the shared History transcript projection authoritative. / 添加发布方专用文本小节和转折点目录。日志正文沿用共享历史投影。

## Synthetic validation / 合成验证

Compare the complete no-overlay fixture against the built #134 export. Exercise multiple bilingual annotations, deduplicated translations across Sessions, machine and human credits, formula delimiters, CRLF, lone CR, code and HTML, aggregated validation errors, and both text and viewer link targets. Browser checks cover localization, the panel and badges, optional translation matches in both scopes, the Page API and recovery on missing overlay data. / 对照 #134 构建产物的完整无叠加层用例。核对多条双语注释、跨会话共享译文、机器与人工标注、公式定界符、CRLF、单独 CR、代码和 HTML、汇总校验错误，以及文本和查看器两种链接。浏览器覆盖语言、面板与标记、两个搜索范围内的可选译文命中、页面 API 及缺失数据时的恢复。

## Publisher acceptance with real overlay / 发布方真实叠加层验收

The publisher will export the real overlay locally using the [publisher guide](../../usage/static-overlay.md). Record the commit, report counts and warnings, verification of each turning-point link, both viewer languages, translation credits and search, and a comparison of recorded text against History. / 发布方按[使用说明](../../usage/static-overlay.md)在本地导出真实叠加层。记录提交、报告统计和警告、转折点链接、查看器双语渲染、译文出处和搜索，并对照文本面日志部分与历史读取。

The publisher accepted the real overlay on `4172813`. All 38 source hashes matched. The overlay added 34 annotations and translations to 57 events, with 91 publisher sections in the text surface and 14 turning points. The full plain export matched all 1,822 files in the previous export byte for byte. / 发布方在 `4172813` 上通过了真实叠加层验收。38 个原文哈希全部匹配，文本面为 34 条注释及覆盖 57 个事件的译文生成了 91 个发布方小节，转折点共 14 个。无叠加层导出的 1,822 个文件与前一版逐字节一致。

Follow-up checks cover early rejection before source indexing, draft markers in the turning-point index, the documented source digest command on the host shell, and the event annotation disclosure. Browser checks also keep translation matches above expanded annotations on narrow screens and preserve word boundaries in translation excerpts. / 后续检查覆盖建立来源索引前拒绝无效格式、转折点索引的草稿标记、本机 shell 中的原文哈希示例及事件注释展开。浏览器还核对窄屏中的译文命中位于已展开的注释面板之前，以及译文摘录遵循词边界。
