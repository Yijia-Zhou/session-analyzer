'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { codexMarkdownRenderer } = require('./shared/codex-markdown');
const { historyMessageSource } = require('./history-presentation');
const { compareText, sha256 } = require('./static-export-files');
const { stableJson } = require('./shared/static-projection');

const OVERLAY_REVISION = 3;
const KINDS = ['turning-point', 'dead-end', 'verification', 'retraction'];
const FILENAMES = ['annotations.json', 'translations.json', 'sessions.json'];
const TITLE_LOCALES = ['en', 'zh'];
const SESSION_TITLES_PATH = 'overlay/sessions.json';
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonemptyText = (value) => typeof value === 'string' && Boolean(value.trim());
const eventKey = ({ sessionId, eventId }) => JSON.stringify([sessionId, eventId]);
const language = (value) => nonemptyText(value) && /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/iu.test(value);
const sourceDigest = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const present = (value) => value !== undefined && value !== null;
const annotationFields = ['sessionId', 'eventId', 'kind', 'title', 'note', 'author', 'date', 'status'];
const translationFields = ['sourceSha256', 'occurrences', 'sourceLanguage', 'targetLanguage', 'text', 'provenance', 'model', 'date', 'reviewer'];

function validDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) return false;
  const date = new Date(value + 'T00:00:00Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function validateFields(value, known, section, issues) {
  if (!isObject(value)) {
    issues.push(section + ': expected an object');
    return false;
  }
  for (const key of Object.keys(value).sort(compareText)) {
    if (!known.includes(key)) issues.push(section + '.' + key + ': unknown field');
  }
  return true;
}

function check(value, predicate, field, requirement, issues) {
  if (!predicate(value)) issues.push(field + ': ' + requirement);
}

function address(value, field, issues) {
  check(value.sessionId, nonemptyText, field + '.sessionId', 'required nonempty string', issues);
  check(value.eventId, nonemptyText, field + '.eventId', 'required nonempty string', issues);
  return nonemptyText(value.sessionId) && nonemptyText(value.eventId);
}

function validateAnnotation(value, field, issues) {
  if (!validateFields(value, annotationFields, field, issues)) return false;
  for (const name of ['title', 'note']) {
    const location = field + '.' + name;
    if (!validateFields(value[name], ['zh', 'en'], location, issues)) continue;
    for (const locale of ['zh', 'en']) {
      check(value[name][locale], nonemptyText, location + '.' + locale, 'required nonempty string', issues);
    }
  }
  check(value.kind, (kind) => KINDS.includes(kind), field + '.kind', 'expected ' + KINDS.join(', '), issues);
  check(value.author, nonemptyText, field + '.author', 'required nonempty string', issues);
  check(value.date, validDate, field + '.date', 'expected a valid YYYY-MM-DD date', issues);
  check(value.status, (status) => ['draft', 'reviewed'].includes(status), field + '.status', 'expected draft or reviewed', issues);
  return address(value, field, issues);
}

function validateTranslation(value, field, issues) {
  if (!validateFields(value, translationFields, field, issues)) return [];
  check(value.sourceSha256, sourceDigest, field + '.sourceSha256', 'expected 64 lowercase hexadecimal digits', issues);
  check(value.sourceLanguage, language, field + '.sourceLanguage', 'expected a language tag', issues);
  check(value.targetLanguage, language, field + '.targetLanguage', 'expected a language tag', issues);
  check(value.text, nonemptyText, field + '.text', 'required nonempty string', issues);
  check(value.provenance, (source) => ['machine', 'human'].includes(source), field + '.provenance', 'expected machine or human', issues);
  if (value.provenance === 'machine' || present(value.model)) {
    check(value.model, nonemptyText, field + '.model', 'required nonempty model for machine translations', issues);
  }
  if (present(value.reviewer)) check(value.reviewer, nonemptyText, field + '.reviewer', 'expected null or a nonempty string', issues);
  check(value.date, validDate, field + '.date', 'expected a valid YYYY-MM-DD date', issues);
  if (!Array.isArray(value.occurrences) || !value.occurrences.length) {
    issues.push(field + '.occurrences: expected a nonempty array');
    return [];
  }
  return value.occurrences.flatMap((item, index) => {
    const location = field + '.occurrences[' + index + ']';
    if (!validateFields(item, ['sessionId', 'eventId'], location, issues) || !address(item, location, issues)) return [];
    return [{ item, location }];
  });
}

function validateSessionTitle(value, field, issues) {
  if (!validateFields(value, ['sessionId', 'title'], field, issues)) return false;
  check(value.sessionId, nonemptyText, field + '.sessionId', 'required nonempty string', issues);
  const location = field + '.title';
  if (!validateFields(value.title, TITLE_LOCALES, location, issues)) return false;
  const supplied = TITLE_LOCALES.filter((locale) => present(value.title[locale]));
  if (!supplied.length) issues.push(location + ': expected at least one of ' + TITLE_LOCALES.join(', '));
  for (const locale of supplied) check(value.title[locale], nonemptyText, location + '.' + locale, 'expected a nonempty string', issues);
  return nonemptyText(value.sessionId) && supplied.length > 0 && supplied.every((locale) => nonemptyText(value.title[locale]));
}

async function readEntries(directory, names, filename, key, issues) {
  if (!names.has(filename)) return [];
  if (!names.get(filename).isFile()) {
    issues.push(filename + ': expected a regular file');
    return [];
  }
  let data;
  try {
    const bytes = await fs.readFile(path.join(directory, filename));
    data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch (error) {
    issues.push(filename + ': cannot read UTF-8 JSON (' + (error.code || error.name) + ')');
    return [];
  }
  if (!validateFields(data, ['schemaVersion', key], filename, issues)) return [];
  check(data.schemaVersion, (v) => v === 1, filename + '.schemaVersion', 'expected 1', issues);
  if (!Array.isArray(data[key])) {
    issues.push(filename + '.' + key + ': expected an array');
    return [];
  }
  return data[key].map((value, index) => ({ value, field: filename + '.' + key + '[' + index + ']' }));
}

function fail(stage, issues) {
  if (!issues.length) return;
  throw new Error('Invalid publisher overlay ' + stage + ' (' + issues.length + ' issues)\n' + issues.map((issue) => '- ' + issue).join('\n'));
}

// Serialize the same Markdown dialect as Codex using a small DOM vocabulary.
// Images are reduced to their alternative text so static pages make no
// publisher-supplied network requests.
function markdownNodes(source) {
  const root = [];
  const stack = [root];
  function add(tokens) {
    for (const token of tokens) {
      if (token.hidden) continue;
      const children = stack.at(-1);
      if (token.type === 'inline') add(token.children ?? []);
      else if (token.nesting === -1) stack.pop();
      else if (token.nesting === 1) {
        const node = { tag: token.tag, children: [] };
        if (token.tag === 'a') node.href = token.attrGet('href');
        if (token.tag === 'ol') node.start = token.attrGet('start');
        children.push(node);
        stack.push(node.children);
      } else if (token.type === 'fence' || token.type === 'code_block') {
        children.push({ tag: 'pre', children: [{ tag: 'code', children: [token.content] }] });
      } else if (token.type === 'math_block') {
        children.push({ tag: 'math-block', tex: token.content, raw: token.meta?.raw ?? token.content });
      } else if (token.type === 'math_inline') {
        children.push({
          tag: 'math-inline',
          tex: token.content,
          raw: token.meta?.raw ?? token.content,
          ...(token.meta?.displayMode ? { displayMode: true } : {}),
        });
      } else if (token.type === 'code_inline') children.push({ tag: 'code', children: [token.content] });
      else if (token.type === 'hardbreak' || token.type === 'softbreak') children.push({ tag: 'br' });
      else if (token.type === 'hr') children.push({ tag: 'hr' });
      else if (token.type === 'image') children.push(token.content);
      else if (token.content) children.push(token.content);
    }
  }
  add(codexMarkdownRenderer().parse(source.trim(), {}));
  return root;
}

function normalizeFiles(files) {
  return files.map((file) => file.replace(/\\/gu, '/'));
}

function linkFor(sessionId, event, ref) {
  return ref ? '#ref=' + encodeURIComponent(ref) : '#' + new URLSearchParams({
    view: 'event', session: sessionId, event: event.id, layer: event.layer,
  });
}

async function readStaticOverlay(directory) {
  if (!directory) return null;
  const issues = [];
  const names = new Map((await fs.readdir(directory, { withFileTypes: true })).map((entry) => [entry.name, entry]));
  for (const name of [...names.keys()].sort(compareText)) {
    if (!FILENAMES.includes(name)) issues.push('unexpected overlay entry: ' + JSON.stringify(name));
  }
  const [annotationRows, translationRows, sessionRows] = await Promise.all(FILENAMES.map(async (filename) => {
    const localIssues = [];
    const rows = await readEntries(directory, names, filename, filename.slice(0, -5), localIssues);
    return { rows, localIssues };
  }));
  issues.push(...annotationRows.localIssues, ...translationRows.localIssues, ...sessionRows.localIssues);
  const observations = new Map();
  const annotated = new Map();
  const translated = new Map();
  const annotations = [];
  const translations = [];
  const annotationTargets = [];
  const translationTargets = [];
  const sessionTitles = new Map();
  const sessionTitleTargets = [];

  for (const { value, field } of annotationRows.rows) {
    if (!validateAnnotation(value, field, issues)) continue;
    const key = eventKey(value);
    annotations.push(value);
    annotationTargets.push({ key, field, value });
    const group = annotated.get(key) ?? [];
    group.push(value);
    annotated.set(key, group);
  }
  for (const { value, field } of translationRows.rows) {
    const occurrences = validateTranslation(value, field, issues);
    if (!occurrences.length) continue;
    const translation = { ...value, reviewer: value.reviewer ?? null };
    translations.push(translation);
    for (const { item, location } of occurrences) {
      const key = eventKey(item);
      if (translated.has(key)) issues.push(location + ': duplicate translation for this occurrence');
      else translated.set(key, translation);
      translationTargets.push({ key, field: location, value: item, sourceSha256: value.sourceSha256 });
    }
  }
  for (const { value, field } of sessionRows.rows) {
    if (!validateSessionTitle(value, field, issues)) continue;
    if (sessionTitles.has(value.sessionId)) {
      issues.push(field + '.sessionId: duplicate title entry for this session');
      continue;
    }
    const title = Object.fromEntries(TITLE_LOCALES.filter((locale) => present(value.title[locale]))
      .map((locale) => [locale, value.title[locale]]));
    sessionTitles.set(value.sessionId, title);
    sessionTitleTargets.push({ field, sessionId: value.sessionId });
  }

  fail('format', issues);

  function visit(session, event, detail, ref, query) {
    const key = eventKey({ sessionId: session.id, eventId: event.id });
    if (!annotated.has(key) && !translated.has(key)) return;
    const source = translated.has(key) ? historyMessageSource(event, detail) : undefined;
    observations.set(key, { layer: event.layer, kind: event.kind, subtype: event.subtype, status: event.status,
      sessionTitle: session.title, permalink: linkFor(session.id, event, ref),
      files: normalizeFiles(query.filterFiles), projectFiles: query.projectFilterFiles && normalizeFiles(query.projectFilterFiles),
      digest: source === undefined ? undefined : sha256(source) });
  }

  function checkTargets(sessionIds) {
    const issues = [];
    for (const target of [...annotationTargets, ...translationTargets]) {
      const { key, field, value } = target;
      const identity = ' (' + JSON.stringify(value.sessionId) + ', ' + JSON.stringify(value.eventId) + ')';
      if (!sessionIds.has(value.sessionId)) {
        issues.push(field + ': unknown session' + identity);
        continue;
      }
      const event = observations.get(key);
      if (!event) {
        issues.push(field + ': unknown Main or Protocol event' + identity);
        continue;
      }
      if (!Object.hasOwn(target, 'sourceSha256')) continue;
      if (!['user_message', 'assistant_message'].includes(event.kind)) {
        issues.push(field + ': translation requires a message event' + identity);
      } else if (!event.digest) {
        issues.push(field + ': projected Markdown source unavailable' + identity);
      } else if (sourceDigest(target.sourceSha256) && target.sourceSha256 !== event.digest) {
        issues.push(field + ': sourceSha256 mismatch' + identity + '; expected ' + event.digest);
      }
    }
    for (const { field, sessionId } of sessionTitleTargets) {
      if (!sessionIds.has(sessionId)) issues.push(field + ': unknown session (' + JSON.stringify(sessionId) + ')');
    }
    fail('references', issues);
  }

  function forEvent(sessionId, eventId) {
    const key = eventKey({ sessionId, eventId });
    return { annotations: annotated.get(key), translation: translated.get(key) };
  }

  async function write(writer, dataVersion, sessionIds) {
    checkTargets(sessionIds);
    const byKind = Object.fromEntries(KINDS.map((kind) => [kind, 0]));
    let draftWarnings = 0;
    const annotationItems = annotations.map((annotation) => {
      byKind[annotation.kind] += 1;
      if (annotation.status === 'draft') {
        draftWarnings += 1;
        writer.warnings.push({ code: 'OVERLAY_DRAFT_ANNOTATION', sessionId: annotation.sessionId, eventId: annotation.eventId });
      }
      const { layer, permalink, sessionTitle } = observations.get(eventKey(annotation));
      return { ...annotation, layer, permalink, sessionTitle,
        markdown: { en: markdownNodes(annotation.note.en), zh: markdownNodes(annotation.note.zh) } };
    });
    const translationItems = translations.map((translation) => ({
      ...translation,
      occurrences: translation.occurrences.map((occurrence) => {
        const { digest: _digest, ...context } = observations.get(eventKey(occurrence));
        return { ...occurrence, ...context };
      }),
      markdown: markdownNodes(translation.text),
    }));
    const [annotationPaths, translationPaths] = await Promise.all([
      writer.blocks('overlay/a', annotationItems, 'overlay'),
      writer.blocks('overlay/t', translationItems, 'overlay'),
    ]);
    const titled = sessionTitles.size > 0;
    if (titled) {
      const sessions = [...sessionTitles].map(([sessionId, title]) => ({
        sessionId, recordedTitle: sessionIds.get(sessionId)?.title || '', title,
      })).sort((left, right) => compareText(left.sessionId, right.sessionId));
      await writer.write(SESSION_TITLES_PATH, stableJson({ schemaVersion: 1, sessions }), 'overlay');
    }
    await writer.write('overlay/index.json', stableJson({ schemaVersion: 1, dataVersion, annotationPaths, translationPaths,
      ...(titled && { sessionTitlesPath: SESSION_TITLES_PATH }) }), 'overlay');
    return { annotations: annotations.length, byKind, translations: translations.length, translatedEvents: translated.size, draftWarnings,
      ...(titled && { sessionTitles: sessionTitles.size }) };
  }

  const fingerprint = { revision: OVERLAY_REVISION, annotations, translations,
    ...(sessionTitles.size && { sessionTitles: [...sessionTitles].sort(([left], [right]) => compareText(left, right)) }) };
  return { fingerprint, visit, forEvent, write, sessionTitles,
    sessionTitlesPath: sessionTitles.size ? SESSION_TITLES_PATH : undefined };
}

module.exports = { readStaticOverlay, SESSION_TITLES_PATH };
