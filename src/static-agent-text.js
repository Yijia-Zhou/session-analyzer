'use strict';

const { compareText, sha256 } = require('./static-export-files');

const AGENT_TEXT_REVISION = 5;
const TEXT_BLOCK_BYTES = 200_000;
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu;
const PATH_CONTROLS = /[\u0001-\u001f\u007f]/u;

function inlineText(value) {
  return String(value ?? '').replace(/[\t\r\n]/gu, ' ').replace(/^ +| +$/gu, '')
    .replace(/[\\\[\]*_`<>&#~]/gu, '\\$&')
    .replace(/^([-+])(?= )/u, '\\$1').replace(/^(\d{1,9})([.)])(?= )/u, '$1\\$2');
}

function codeSpan(value) {
  const text = String(value).replace(/[\r\n]/gu, ' ');
  let longest = 0;
  for (const [run] of text.matchAll(/`+/gu)) longest = Math.max(longest, run.length);
  const fence = '`'.repeat(longest + 1);
  const padding = longest || /^ | $/u.test(text) ? ' ' : '';
  return `${fence}${padding}${text}${padding}${fence}`;
}

function escapeControlCharacters(text) {
  let count = 0;
  const escaped = text.replace(CONTROL_CHARACTERS, (character) => {
    count += 1;
    return `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`;
  });
  return { text: escaped, count };
}

function partFilename(part) {
  return `${String(part).padStart(5, '0')}.md`;
}

function partPath(sessionKey, part) {
  return `agents/sessions/${sessionKey}/${partFilename(part)}`;
}

function blockNavigation(part, hasNext) {
  const links = [];
  if (part > 1) links.push(`[Previous part](${partFilename(part - 1)})`);
  if (hasNext) links.push(`[Next part](${partFilename(part + 1)})`);
  return links.length ? `${links.join(' · ')}\n` : '';
}

function sessionHeader(session, dataVersion, sessionKeys, publisherTitle) {
  const relation = (id) => {
    const key = sessionKeys.get(id);
    const text = codeSpan(id);
    return key ? `[${text}](../${key}/${partFilename(1)})` : text;
  };
  const childIds = session.children.join(', ');
  const childText = Buffer.byteLength(childIds) <= 16_000
    ? session.children.map(relation).join(', ')
    : `${session.children.length} recorded. See the [Session index](../../index.json) for the full list.`;
  return [
    `# ${inlineText(session.title || session.id)}`,
    ...(publisherTitle ? [`- Publisher English title: ${inlineText(publisherTitle)}`] : []),
    `- Session ID: ${codeSpan(session.id)}`,
    ...(session.agentNickname ? [`- Agent nickname: ${inlineText(session.agentNickname)}`] : []),
    ...(session.parentSessionId ? [`- Parent Session: ${relation(session.parentSessionId)}`] : []),
    ...(childText ? [`- Child Sessions: ${childText}`] : []),
    `- Data version: ${codeSpan(dataVersion)}`,
    '- [Session index and text blocks](../../index.json)',
    '', '',
  ].join('\n');
}

function publisherText(overlay) {
  const sections = [];
  for (const entry of overlay.annotations || []) {
    sections.push([
      `Annotation / 注释 (${entry.kind})`,
      `中文标题: ${entry.title.zh}`,
      `中文说明:\n${entry.note.zh}`,
      `English title: ${entry.title.en}`,
      `English note:\n${entry.note.en}`,
      `Author / 作者: ${entry.author}`,
      `Date / 日期: ${entry.date}`,
      `Status / 状态: ${entry.status}`,
    ].join('\n'));
  }
  const translation = overlay.translation;
  if (translation) {
    sections.push([
      `Translation / 译文 (${translation.sourceLanguage} → ${translation.targetLanguage})`,
      translation.provenance === 'machine' ? `Machine translation / 机器翻译: ${translation.model}` : 'Human translation / 人工翻译',
      ...(translation.reviewer ? [`Human review / 人工审校: ${translation.reviewer}`] : []),
      `Date / 日期: ${translation.date}`,
      translation.text,
    ].join('\n'));
  }
  return sections.join('\n\n');
}

function renderEvent(sessionId, event) {
  const location = event.ref || JSON.stringify([sessionId, event.layer, event.id]);
  const anchor = `event-${sha256(location)}`;
  const params = new URLSearchParams(event.ref ? { ref: event.ref } : {
    view: 'event', session: sessionId, event: event.id, layer: event.layer,
  });
  const lines = [
    `<a id="${anchor}"></a>`,
    '',
    `## ${codeSpan(event.kind)}`,
    '',
    `- Event ID: ${codeSpan(event.id)}`,
    `- Time: ${codeSpan(event.timestamp || 'Unrecorded')}`,
    `- Layer: ${codeSpan(event.layer)}`,
    `- [Open the event in the viewer](../../../index.html#${params})`,
    ...(event.detailUnavailable ? ['- Structured Detail unavailable.'] : []),
    '',
  ];
  for (const { part, text } of event.parts) {
    // Indented code keeps recorded Markdown, HTML and fences inert and preserves the projected text.
    lines.push(`### ${inlineText(part)}`, '', `    ${text.replace(/\r\n|\r|\n/gu, '$&    ')}`, '');
  }
  const attachment = event.overlay && publisherText(event.overlay);
  if (attachment) {
    lines.push('### Publisher additions (outside the source transcript) / 发布方附加内容（不属于原始日志）', '',
      `    ${attachment.replace(/\r\n|\r|\n/gu, '$&    ')}`, '');
  }
  return { anchor, permalink: `index.html#${params}`, text: `${lines.join('\n')}\n` };
}

function powershellString(value) {
  return `'${value.replace(/['\u2018-\u201b]/gu, '$&$&')}'`;
}

function powershellHistoryServe(project, projectPathRules) {
  const repo = PATH_CONTROLS.test(project.path)
    ? `([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(project.path).toString('base64')}')))`
    : powershellString(project.path);
  const commands = ["$codexHome = (Resolve-Path -LiteralPath '<path-to-extracted-codex-home>').ProviderPath"];
  const configOption = projectPathRules.length ? ' --path-config $pathConfig' : '';
  const serve = `node server.js history serve --source codex --codex-home $codexHome --repo ${repo} --project-path-semantics ${project.semantics}${configOption}`;
  const needsStandardArguments = project.path.includes('"');
  if (needsStandardArguments) {
    commands.unshift("if ($PSVersionTable.PSVersion -lt [version]'7.3') { throw 'Use PowerShell 7.3 or later for this recorded project path.' }");
  }
  const invoke = needsStandardArguments ? `& { $PSNativeCommandArgumentPassing = 'Standard'; ${serve} }` : serve;
  if (!projectPathRules.length) return [...commands, invoke];
  const ruleJson = powershellString(JSON.stringify({ projectPathRules }));
  return [...commands,
    `$rules = ConvertFrom-Json -InputObject ${ruleJson}`,
    '$config = @{ codex = @{ home = $codexHome; projectPathRules = @($rules.projectPathRules) } }',
    '$pathConfig = [IO.Path]::GetTempFileName()',
    'try {',
    '    [IO.File]::WriteAllText($pathConfig, (ConvertTo-Json -InputObject $config -Depth 5 -Compress))',
    `    ${invoke}`,
    '} finally {',
    '    Remove-Item -LiteralPath $pathConfig',
    '}',
  ];
}

function shellString(value) {
  return "'" + value.replaceAll("'", "'\"'\"'") + "'";
}

function shellHistoryServe(project, projectPathRules) {
  const commands = ["codex_home='<path-to-extracted-codex-home>'"];
  const hasControls = PATH_CONTROLS.test(project.path);
  let repo = shellString(project.path);
  if (hasControls) {
    // The final period keeps command substitution from stripping trailing newlines from the path.
    commands.push(`repo=$(node -e 'process.stdout.write(Buffer.from(process.argv[1], "base64").toString("utf8") + ".")' '${Buffer.from(project.path).toString('base64')}')`,
      'repo=${repo%.}');
    repo = '"$repo"';
  }
  // MSYS matches argument prefixes separated by semicolons.
  const exclusion = project.semantics === 'posix'
    ? (hasControls ? '"${repo%%;*}"' : shellString(project.path.split(';', 1)[0])) : null;
  const convertLocalPath = (name) => [
    `case "$${name}" in`,
    '  /*)',
    `    case $(uname -s) in MSYS*|MINGW*) ${name}=$(cygpath -am -- "$${name}") ;; esac ;;`,
    'esac',
  ];
  commands.push(...convertLocalPath('codex_home'));
  const prefix = exclusion ? `MSYS2_ARG_CONV_EXCL=${exclusion} ` : '';
  const serve = `${prefix}node server.js history serve --source codex --codex-home "$codex_home" --repo ${repo} --project-path-semantics ${project.semantics}`;
  if (!projectPathRules.length) return [...commands, `${serve} &`, 'history_pid=$!'];
  const rules = shellString(JSON.stringify(projectPathRules));
  return [...commands,
    '(',
    '    path_config=$(mktemp) || exit 1',
    '    trap \'rm -f "$path_config"\' 0',
    ...convertLocalPath('path_config').map((line) => `    ${line}`),
    '    node -e \'const [file, home, rules] = process.argv.slice(1); require("node:fs").writeFileSync(file, JSON.stringify({codex:{home:require("node:path").resolve(home),projectPathRules:JSON.parse(rules)}}))\' \\',
    `      "$path_config" "$codex_home" ${rules} || exit 1`,
    `    ${serve} --path-config "$path_config" &`,
    '    service_pid=$!',
    '    trap \'kill "$service_pid" 2>/dev/null; wait "$service_pid" 2>/dev/null; exit 143\' TERM',
    '    wait "$service_pid"',
    ') &',
    'history_pid=$!',
  ];
}

function sessionDirectory(sessions, sessionLinks) {
  const children = new Map();
  for (const session of sessions) {
    const parent = sessionLinks.has(session.parentSessionId) ? session.parentSessionId : null;
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push(session);
  }
  const roots = children.get(null) || [];
  const directory = [];
  const visited = new Set();
  // Include out-of-tree entries even when recorded relationships form a cycle.
  for (const session of [...roots, ...sessions]) {
    const stack = [session];
    while (stack.length) {
      const next = stack.pop();
      if (visited.has(next.sessionId)) continue;
      visited.add(next.sessionId);
      directory.push(next);
      const descendants = children.get(next.sessionId) || [];
      for (let i = descendants.length - 1; i >= 0; i -= 1) stack.push(descendants[i]);
    }
  }
  return { roots: roots.length ? roots : sessions, directory };
}

function annotationGroups(entries, cases, sessionLinks) {
  const bySession = new Map();
  for (const point of entries) {
    const points = bySession.get(point.sessionId) || [];
    points.push(point);
    bySession.set(point.sessionId, points);
  }
  const grouped = cases
    ? cases.map(({ title, sessionIds }) => [title, sessionIds])
    : [...sessionLinks].map(([id, session]) => [session.title || id, [id]]);
  if (cases) {
    const assigned = new Set(cases.flatMap(({ sessionIds }) => sessionIds));
    grouped.push(['Other Sessions / 其他会话', [...sessionLinks.keys()].filter((id) => !assigned.has(id))]);
  }
  return { grouped, bySession };
}

function turningPointIndex(turningPoints, cases, sessionLinks) {
  const { grouped, bySession } = annotationGroups(turningPoints, cases, sessionLinks);
  const lines = ['## Turning points / 转折点', '',
    'These notes and translations are publisher additions. Machine translation names its model and date. Human review names the reviewer and date. The source transcript is authoritative.',
    '这些注释和译文由发布方附加。机器翻译标注模型及日期，人工审校标注审校人及日期。原始日志是权威版本。', ''];
  if (!turningPoints.length) lines.push('No turning points / 无转折点', '');
  for (const [title, sessionIds] of grouped) {
    const points = sessionIds.flatMap((id) => bySession.get(id) || []);
    if (!points.length) continue;
    lines.push(`### ${inlineText(title)}`, '');
    for (const { annotation, path, anchor, permalink } of points) {
      const label = inlineText(annotation.title.en) + ' / ' + inlineText(annotation.title.zh);
      const status = annotation.status === 'draft' ? ' (draft / 草稿)' : '';
      lines.push(`- [${label}](${path}#${anchor})${status} · [Viewer / 查看器](${permalink})`);
    }
    lines.push('');
  }
  return lines;
}

function otherTrailNodesIndex(otherAnnotations, cases, sessionLinks) {
  const { grouped, bySession } = annotationGroups(otherAnnotations, cases, sessionLinks);
  const lines = ['## Other trail nodes / 其他导览节点', '',
    'Additional publisher annotations (`verification`, `dead-end`, `retraction`). The source transcript is authoritative.',
    '其余发布方导览注释（`verification`、`dead-end`、`retraction`）。原始日志是权威版本。', ''];
  for (const [title, sessionIds] of grouped) {
    const points = sessionIds.flatMap((id) => bySession.get(id) || []);
    if (!points.length) continue;
    lines.push(`### ${inlineText(title)}`, '');
    for (const { annotation, path, anchor, permalink } of points) {
      const label = inlineText(annotation.title.en) + ' / ' + inlineText(annotation.title.zh);
      const status = annotation.status === 'draft' ? ' (draft / 草稿)' : '';
      lines.push(`- [${inlineText(annotation.kind)}] [${label}](${path}#${anchor})${status} · [Viewer / 查看器](${permalink})`);
    }
    lines.push('');
  }
  return lines;
}

function renderLlms({ title, dataVersion, packageInfo, cases, sessions, project, projectPathRules, turningPoints, otherAnnotations }) {
  const sessionLinks = new Map(sessions.map((session) => [session.sessionId, session]));
  const { roots, directory } = sessionDirectory(sessions, sessionLinks);
  const sessionLink = (session) => `[${inlineText(session.title || session.sessionId)}](${session.firstBlock})`
    + (session.publisherTitle?.en ? ` — publisher English title: ${inlineText(session.publisherTitle.en)}` : '');
  const lines = [
    `# ${inlineText(title)}`, '',
    '> A frozen Codex project with chronological text for Main and Protocol Logical Events.', '',
    `Data version: ${codeSpan(dataVersion)}`, '',
    '## Reading paths', '',
    '- [Read the text index](agents/index.json) or open a Session below. These files work without JavaScript.',
    '- A `\\uXXXX` sequence may be literal transcript text or an escaped control character. For the original record, use Raw in the viewer when available.',
    '- [Open the browser viewer](index.html) and use the `globalThis.sessionAnalyzer` page API.', '',
    '## Local History search', '',
    '- For local search, use a publisher-confirmed release with the `history` commands or set up the [development source](https://github.com/Yijia-Zhou/session-analyzer/blob/v0.3.0-development/docs/development.md). npm version `0.2.1` predates these commands.',
    '  From the source checkout in PowerShell, set `$codexHome` to the extracted `codex-home` directory and start the service.', '',
    ...powershellHistoryServe(project, projectPathRules).map((line) => `      ${line}`), '',
    '  In another PowerShell window in the same checkout, set UTF-8 output, search with your keyword and read the first result.', '',
    '      [Console]::OutputEncoding = [Text.Encoding]::UTF8',
    "      $hits = node server.js history search --query 'keyword' --presentation full | ConvertFrom-Json",
    '      if ($hits.items) { node server.js history read --ref ($hits.items[0].ref) --text-format text }', '',
    '- In a POSIX shell, set `codex_home` to the extracted `codex-home` directory and start the service in the background.', '',
    ...shellHistoryServe(project, projectPathRules).map((line) => `      ${line}`), '',
    '  Wait for the service to print its endpoint, then search and read the first result.', '',
    "      ref=$(node server.js history search --query 'keyword' --presentation full |",
    '        node -e \'const result = JSON.parse(require("node:fs").readFileSync(0, "utf8")); if (result.error) throw new Error(result.error.message); process.stdout.write(result.items?.[0]?.ref ?? "")\')',
    '      if [ -n "$ref" ]; then node server.js history read --ref "$ref" --text-format text; fi', '',
    '  Run `kill "$history_pid"` in the launch shell when you are done.',
    '  With a compatible installed release, use `session-analyzer` in place of `node server.js`.',
    '',
  ];
  if (packageInfo) lines.push('## Source package', '', `- [Download the source package](<${packageInfo.url.replaceAll('&', '&amp;')}>)`,
    `- SHA-256: ${packageInfo.sha256}`, '');
  lines.push(cases ? '## Case entries' : '## Entry Sessions', '');
  for (const entry of cases || []) {
    const links = entry.sessionIds.map((id) => {
      const session = sessionLinks.get(id);
      if (!session) throw new Error(`Agent text case ${entry.title} refers to a Session outside the export: ${id}.`);
      return sessionLink(session);
    });
    lines.push(`- ${inlineText(entry.title)}: ${links.join(', ')}`);
  }
  if (!cases) for (const session of roots) lines.push(`- ${sessionLink(session)}`);
  lines.push('', '## Sessions', '');
  for (const session of directory) {
    lines.push(`- ${sessionLink(session)} (${codeSpan(session.sessionId)})`);
  }
  if (turningPoints) lines.push('', ...turningPointIndex(turningPoints, cases, sessionLinks));
  if (otherAnnotations?.length) lines.push('', ...otherTrailNodesIndex(otherAnnotations, cases, sessionLinks));
  return `${lines.join('\n')}\n`;
}

function createStaticAgentText({ writer, dataVersion, maxFileBytes, title, packageInfo, cases, project,
  projectPathRules = [], sessionKeys = new Map(), publisherOverlay = false, publisherTitles = new Map() }) {
  const sessions = [];
  const blocks = [];
  const turningPoints = publisherOverlay ? [] : null;
  const otherAnnotations = publisherOverlay ? [] : null;
  const jsonSections = new Map();
  const statistics = { escapedControlCharacters: 0, eventsWithEscapedControlCharacters: 0, filesWithEscapedControlCharacters: 0 };
  const target = Math.min(TEXT_BLOCK_BYTES, maxFileBytes);

  function countFileControls(count) {
    statistics.escapedControlCharacters += count;
    if (count) statistics.filesWithEscapedControlCharacters += 1;
  }

  function countJsonSection(type) {
    jsonSections.set(type, (jsonSections.get(type) || 0) + 1);
  }

  async function writeSession({ session, sessionKey, events }) {
    const publisherTitle = publisherTitles.get(session.id);
    const header = escapeControlCharacters(sessionHeader(session, dataVersion, sessionKeys, publisherTitle?.en));
    const headerBytes = Buffer.byteLength(header.text);
    const firstBlock = partPath(sessionKey, 1);
    let part = 1;
    let blockBytes = headerBytes;
    let block = [];
    async function flush(hasNext) {
      const path = partPath(sessionKey, part);
      const first = block[0];
      const last = block.at(-1);
      const unit = `Session ${session.id}${first ? `, event ${first.id}` : ''}`;
      const text = header.text + block.map((record) => record.text).join('') + blockNavigation(part, hasNext);
      await writer.write(path, text, 'agentText', {
        data: false, chunkTarget: target, unit,
      });
      countFileControls(block.reduce((count, record) => count + record.count, header.count));
      if (turningPoints) for (const { points, otherPoints, anchor, permalink } of block) {
        for (const annotation of points || []) turningPoints.push({ sessionId: session.id, annotation, path, anchor, permalink });
        for (const annotation of otherPoints || []) otherAnnotations.push({ sessionId: session.id, annotation, path, anchor, permalink });
      }
      const { bytes, sha256: digest } = writer.entries.get(path.toLowerCase());
      blocks.push({ path, sessionId: session.id, eventCount: block.length, firstEventId: first?.id ?? null,
        lastEventId: last?.id ?? null, firstAnchor: first?.anchor ?? null, lastAnchor: last?.anchor ?? null, bytes, sha256: digest });
      block = [];
      blockBytes = headerBytes;
      part += 1;
    }

    for (const [position, event] of events.entries()) {
      const rendered = renderEvent(session.id, event);
      const escaped = escapeControlCharacters(rendered.text);
      const bytes = Buffer.byteLength(escaped.text);
      const navigationBytes = Buffer.byteLength(blockNavigation(part, position < events.length - 1));
      if (block.length && blockBytes + bytes + navigationBytes > target) await flush(true);
      if (escaped.count) statistics.eventsWithEscapedControlCharacters += 1;
      block.push({ id: event.id, anchor: rendered.anchor, permalink: rendered.permalink, ...escaped,
        points: event.overlay?.annotations?.filter(({ kind }) => kind === 'turning-point'),
        otherPoints: event.overlay?.annotations?.filter(({ kind }) => kind !== 'turning-point') });
      blockBytes += bytes;
    }
    await flush(false);
    sessions.push({ sessionId: session.id, title: session.title, ...(publisherTitle && { publisherTitle }),
      agentNickname: session.agentNickname || null,
      parentSessionId: session.parentSessionId || null, childSessionIds: session.children, eventCount: events.length, firstBlock });
  }

  async function finish() {
    sessions.sort((left, right) => compareText(left.sessionId, right.sessionId));
    await writer.json('agents/index.json', { schemaVersion: 1, dataVersion, sessions, blocks }, 'agentText', {
      data: false, chunkTarget: maxFileBytes,
    });
    const directory = [...sessions].sort((left, right) => compareText(left.title || left.sessionId, right.title || right.sessionId)
      || compareText(left.sessionId, right.sessionId));
    const llms = escapeControlCharacters(renderLlms({ title, dataVersion, packageInfo, cases, sessions: directory, project,
      projectPathRules, turningPoints, otherAnnotations }));
    await writer.write('llms.txt', llms.text, 'agentText', { data: false });
    countFileControls(llms.count);
    return { ...statistics, jsonSectionsByType: Object.fromEntries(jsonSections) };
  }

  return { writeSession, finish, countJsonSection };
}

module.exports = { createStaticAgentText, AGENT_TEXT_REVISION };
