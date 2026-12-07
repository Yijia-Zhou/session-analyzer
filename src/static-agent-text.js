'use strict';

const { compareText, sha256 } = require('./static-export-files');

const TEXT_BLOCK_BYTES = 200_000;

function inlineText(value) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]/gu, ' ').trim()
    .replace(/[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/gu, '\\$&');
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

function sessionHeader(session, dataVersion) {
  const children = session.children.map(inlineText).join(', ');
  const childText = Buffer.byteLength(children) <= 16_000
    ? children : `${session.children.length} recorded. See the [Session index](../../index.json) for the full list.`;
  return [
    `# ${inlineText(session.title || session.id)}`,
    `- Session ID: ${inlineText(session.id)}`,
    ...(session.agentNickname ? [`- Agent nickname: ${inlineText(session.agentNickname)}`] : []),
    ...(session.parentSessionId ? [`- Parent Session: ${inlineText(session.parentSessionId)}`] : []),
    ...(children ? [`- Child Sessions: ${childText}`] : []),
    `- Data version: ${dataVersion}`,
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
    `## ${inlineText(event.kind)}`,
    '',
    `- Event ID: ${inlineText(event.id)}`,
    `- Time: ${inlineText(event.timestamp || 'Unrecorded')}`,
    `- Layer: ${inlineText(event.layer)}`,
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

function renderLlms({ title, dataVersion, packageInfo, cases, sessions }) {
  const sessionLinks = new Map(sessions.map((session) => [session.sessionId, session]));
  const roots = sessions.filter(({ parentSessionId }) => !sessionLinks.has(parentSessionId));
  const readingEntries = cases || (roots.length ? roots : sessions).map((session) => ({
    title: session.title || session.sessionId, sessionIds: [session.sessionId],
  }));
  const lines = [
    `# ${inlineText(title)}`, '',
    '> A frozen Codex project with chronological text for Main and Protocol Logical Events.', '',
    `Data version: ${dataVersion}`, '',
    '## Reading paths', '',
    '- [Read the text index](agents/index.json) or open a Session below. These files work without JavaScript.',
    '- For local search, run `session-analyzer history serve --source codex --codex-home <package-directory> --repo <recorded-project-root>`.',
    '  In another shell, use `session-analyzer history search --query <term> --presentation full` and then `session-analyzer history read --ref <event-reference> --text-format text`.',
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
    lines.push(`- [${inlineText(session.title || session.sessionId)}](${session.firstBlock}) (${inlineText(session.sessionId)})`);
  }
  return `${lines.join('\n')}\n`;
}

function createStaticAgentText({ writer, dataVersion, maxFileBytes, title, packageInfo, cases }) {
  const sessions = [];
  const blocks = [];
  const target = Math.min(TEXT_BLOCK_BYTES, maxFileBytes);

  async function writeSession({ session, sessionKey, events }) {
    const header = sessionHeader(session, dataVersion);
    const headerBytes = Buffer.byteLength(header);
    const firstBlock = partPath(sessionKey, 1);
    let part = 1;
    let blockBytes = headerBytes;
    let block = [];
    async function flush(hasNext) {
      const path = partPath(sessionKey, part);
      const first = block[0];
      const last = block.at(-1);
      const unit = `Session ${session.id}${first ? `, event ${first.id}` : ''}`;
      const text = header + block.map((record) => record.text).join('') + blockNavigation(part, hasNext);
      await writer.write(path, text, 'agentText', {
        data: false, chunkTarget: target, unit,
      });
      const { bytes, sha256: digest } = writer.entries.get(path.toLowerCase());
      blocks.push({ path, sessionId: session.id, eventCount: block.length, firstEventId: first?.id ?? null,
        lastEventId: last?.id ?? null, firstAnchor: first?.anchor ?? null, lastAnchor: last?.anchor ?? null, bytes, sha256: digest });
      block = [];
      blockBytes = headerBytes;
      part += 1;
    }

    for (const [position, event] of events.entries()) {
      const rendered = renderEvent(session.id, event);
      const bytes = Buffer.byteLength(rendered.text);
      const navigationBytes = Buffer.byteLength(blockNavigation(part, position < events.length - 1));
      if (block.length && blockBytes + bytes + navigationBytes > target) await flush(true);
      block.push({ id: event.id, ...rendered });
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
    await writer.write('llms.txt', renderLlms({ title, dataVersion, packageInfo, cases, sessions }), 'agentText', { data: false });
  }

  return { writeSession, finish };
}

module.exports = { createStaticAgentText };
