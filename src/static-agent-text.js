'use strict';

const { compareText, sha256 } = require('./static-export-files');

const AGENT_TEXT_REVISION = 2;
const TEXT_BLOCK_BYTES = 200_000;
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu;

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

function sessionHeader(session, dataVersion, sessionKeys) {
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
    `- Session ID: ${codeSpan(session.id)}`,
    ...(session.agentNickname ? [`- Agent nickname: ${inlineText(session.agentNickname)}`] : []),
    ...(session.parentSessionId ? [`- Parent Session: ${relation(session.parentSessionId)}`] : []),
    ...(childText ? [`- Child Sessions: ${childText}`] : []),
    `- Data version: ${codeSpan(dataVersion)}`,
    '- [Session index and text blocks](../../index.json)',
    '', '',
  ].join('\n');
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
  return { anchor, text: `${lines.join('\n')}\n` };
}

function powershellString(value) {
  return `'${value.replace(/['\u2018-\u201b]/gu, '$&$&')}'`;
}

function localHistoryCommands(project, projectPathRules) {
  const repo = /[\u0001-\u001f\u007f]/u.test(project.path)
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

function renderLlms({ title, dataVersion, packageInfo, cases, sessions, project, projectPathRules }) {
  const sessionLinks = new Map(sessions.map((session) => [session.sessionId, session]));
  const roots = sessions.filter(({ parentSessionId }) => !sessionLinks.has(parentSessionId));
  const readingEntries = cases || (roots.length ? roots : sessions).map((session) => ({
    title: session.title || session.sessionId, sessionIds: [session.sessionId],
  }));
  const lines = [
    `# ${inlineText(title)}`, '',
    '> A frozen Codex project with chronological text for Main and Protocol Logical Events.', '',
    `Data version: ${codeSpan(dataVersion)}`, '',
    '## Reading paths', '',
    '- [Read the text index](agents/index.json) or open a Session below. These files work without JavaScript.',
    '- For local search, use a publisher-confirmed release with the `history` commands or set up the [development source](https://github.com/Yijia-Zhou/session-analyzer/blob/v0.3.0-development/docs/development.md). npm version `0.2.1` predates these commands.',
    '  From the source checkout in PowerShell, set `$codexHome` to the extracted `codex-home` directory and start the service.', '',
    ...localHistoryCommands(project, projectPathRules).map((line) => `      ${line}`), '',
    '  In another shell opened in the same checkout, search with your keyword and read the first result.', '',
    "      $hits = node server.js history search --query 'keyword' --presentation full | ConvertFrom-Json",
    '      if ($hits.items) { node server.js history read --ref ($hits.items[0].ref) --text-format text }', '',
    '  With a compatible installed release, use `session-analyzer` in place of `node server.js`.',
    '- [Open the browser viewer](index.html) and use the `globalThis.sessionAnalyzer` page API.', '',
  ];
  if (packageInfo) lines.push('## Source package', '', `- [Download the source package](<${packageInfo.url.replaceAll('&', '&amp;')}>)`,
    `- SHA-256: ${packageInfo.sha256}`, '');
  lines.push(cases ? '## Case entries' : '## Entry Sessions', '');
  for (const entry of readingEntries) {
    const links = entry.sessionIds.map((id) => {
      const session = sessionLinks.get(id);
      if (!session) throw new Error(`Agent text case ${entry.title} refers to a Session outside the export: ${id}.`);
      return `[${inlineText(session.title || id)}](${session.firstBlock})`;
    });
    lines.push(`- ${inlineText(entry.title)}: ${links.join(', ')}`);
  }
  lines.push('', '## Sessions', '');
  for (const session of sessions) {
    lines.push(`- [${inlineText(session.title || session.sessionId)}](${session.firstBlock}) (${codeSpan(session.sessionId)})`);
  }
  return `${lines.join('\n')}\n`;
}

function createStaticAgentText({ writer, dataVersion, maxFileBytes, title, packageInfo, cases, project,
  projectPathRules = [], sessionKeys = new Map() }) {
  const sessions = [];
  const blocks = [];
  const statistics = { escapedControlCharacters: 0, eventsWithEscapedControlCharacters: 0, filesWithEscapedControlCharacters: 0 };
  const target = Math.min(TEXT_BLOCK_BYTES, maxFileBytes);

  function countFileControls(count) {
    statistics.escapedControlCharacters += count;
    if (count) statistics.filesWithEscapedControlCharacters += 1;
  }

  async function writeSession({ session, sessionKey, events }) {
    const header = escapeControlCharacters(sessionHeader(session, dataVersion, sessionKeys));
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
      block.push({ id: event.id, anchor: rendered.anchor, ...escaped });
      blockBytes += bytes;
    }
    await flush(false);
    sessions.push({ sessionId: session.id, title: session.title, agentNickname: session.agentNickname || null,
      parentSessionId: session.parentSessionId || null, childSessionIds: session.children, eventCount: events.length, firstBlock });
  }

  async function finish() {
    sessions.sort((left, right) => compareText(left.sessionId, right.sessionId));
    await writer.json('agents/index.json', { schemaVersion: 1, dataVersion, sessions, blocks }, 'agentText', {
      data: false, chunkTarget: maxFileBytes,
    });
    const directory = [...sessions].sort((left, right) => compareText(left.title || left.sessionId, right.title || right.sessionId)
      || compareText(left.sessionId, right.sessionId));
    const llms = escapeControlCharacters(renderLlms({ title, dataVersion, packageInfo, cases, sessions: directory, project, projectPathRules }));
    await writer.write('llms.txt', llms.text, 'agentText', { data: false });
    countFileControls(llms.count);
    return statistics;
  }

  return { writeSession, finish };
}

module.exports = { createStaticAgentText, AGENT_TEXT_REVISION };
