'use strict';

const { execFile } = require('node:child_process');
const { createHash } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const path = require('node:path');
const { promisify } = require('node:util');
const { version: packageVersion } = require('../package.json');
const { loadPathConfig } = require('./cli');
const { createHistoryService } = require('./history-service');
const { historyReadTextParts, HISTORY_DETAIL_TEXT_REVISION } = require('./history-presentation');
const { projectSelection } = require('./project-path-context');
const { buildEventDetailForSession, materializeSessionForIndex, queryForIndex, readImagePreviewForSession,
  resolveLegacyRawOwnerForIndex, turnLineageForIndex, legacyRawLookupCapabilityForIndex } = require('./source-adapters');
const { withFrozenCodexSourceRows } = require('./codex');
const { withFrozenCodexPresentation } = require('./frozen-export-context');
const { snapshotStaticQuery, projectSearchTextMode } = require('./static-query-snapshot');
const { HARD_FILE_BYTES, EXPORT_FORMAT, sha256, compareText, inputFingerprint, checkOutputDirectory,
  installOutput, createStaticWriter } = require('./static-export-files');
const { stableJson, portableProjection, portableSourcePath, portableStatePayload } = require('./shared/static-projection');
const { STATIC_EXPORT_MARKER } = require('./shared/static-metadata');
const { sourceFile, staticReferenceFromEvent } = require('./shared/static-reference');
const { SUPPORTED_LOCALES } = require('./shared/i18n');
const { readEventDetailForDelivery } = require('./shared/logical-detail-contract');
const { createStaticAgentText, AGENT_TEXT_REVISION } = require('./static-agent-text');
const { readStaticOverlay } = require('./static-overlay');

const checkoutRoot = path.resolve(__dirname, '..');
const publicRoot = path.join(checkoutRoot, 'public');
// Increment when the same released package version can produce different data bytes.
const DATA_REVISION = 5;
const layers = ['main', 'protocol', 'raw'];
const defaults = { maxFileBytes: 5 * 1024 * 1024, locales: ['en', 'zh-CN'], title: 'Session Analyzer', raw: true, agentText: false };
const supportedImages = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'image/avif': 'avif' };
const imageRoute = /^\/api\/sessions\/([^/?#]+)\/events\/([^/?#]+)\/image-previews\/([^/?#]+)$/;

const help = `Usage: session-analyzer export-static --source codex --codex-home <path> --repo <recorded project root> --out <directory>
  [--project-path-semantics posix|windows] [--path-config <file>] [--locales en,zh-CN]
  [--max-file-bytes <bytes>] [--no-raw] [--title <text>] [--description <text>] [--canonical-url <URL>]
  [--force] [--overlay <dir>] [--home-url <URL> [--home-label <text>]]
  [--agent-text [--agent-cases <JSON file>] [--package-url <URL> --package-sha256 <digest>]]

Build the browser assets before exporting from a source checkout. Serve the result over HTTP.
--force replaces a previous export. --no-raw omits Raw routes and files; it does not redact transcripts.
An explicit --title also labels the viewer header. --home-url adds a link back to a publisher page.
--description and --canonical-url add Open Graph, Twitter Card and canonical metadata to index.html.`;

function parseStaticExportArgs(argv) {
  const options = { ...defaults };
  const values = { '--source': 'source', '--codex-home': 'codexHome', '--repo': 'repo', '--out': 'out',
    '--project-path-semantics': 'projectPathSemantics', '--path-config': 'pathConfig', '--locales': 'locales',
    '--max-file-bytes': 'maxFileBytes', '--title': 'title', '--description': 'description',
    '--canonical-url': 'canonicalUrl', '--agent-cases': 'agentCases',
    '--package-url': 'packageUrl', '--package-sha256': 'packageSha256', '--overlay': 'overlay',
    '--home-url': 'homeUrl', '--home-label': 'homeLabel' };
  const seen = new Set();
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === '--help' || flag === '-h') return { help: true };
    if (seen.has(flag)) throw new Error(`Repeated option: ${flag}`);
    seen.add(flag);
    if (flag === '--force') options.force = true;
    else if (flag === '--no-raw') options.raw = false;
    else if (flag === '--agent-text') options.agentText = true;
    else if (Object.hasOwn(values, flag)) {
      const value = argv[index + 1];
      if (!value?.trim() || value.startsWith('--')) throw new Error(`Missing value for ${flag}.`);
      options[values[flag]] = value;
      index += 1;
    } else throw new Error(`Unknown option: ${flag}`);
  }
  if (typeof options.locales === 'string') options.locales = options.locales.split(',').map((value) => value.trim());
  options.maxFileBytes = Number(options.maxFileBytes);
  return validateOptions(options);
}

function validateOptions(options) {
  if (options.source !== 'codex') throw new Error('--source codex is required.');
  if (!options.codexHome || !options.repo || !options.out) throw new Error('--codex-home, --repo and --out are required.');
  if (!/^(?:[A-Za-z]:[\\/]|[\\/])/.test(options.repo)) throw new Error('--repo must be a complete recorded project root.');
  if (options.projectPathSemantics && !['posix', 'windows'].includes(options.projectPathSemantics)) {
    throw new Error('--project-path-semantics must be posix or windows.');
  }
  if (!Array.isArray(options.locales) || !options.locales.length || options.locales.some((locale) => !SUPPORTED_LOCALES.includes(locale))) {
    throw new Error(`--locales supports ${SUPPORTED_LOCALES.join(', ')}.`);
  }
  if (!Number.isSafeInteger(options.maxFileBytes) || options.maxFileBytes < 1 || options.maxFileBytes > HARD_FILE_BYTES) {
    throw new Error(`--max-file-bytes must be a positive integer up to ${HARD_FILE_BYTES}.`);
  }
  if (!options.agentText && (options.agentCases || options.packageUrl !== undefined || options.packageSha256 !== undefined)) {
    throw new Error('--agent-cases and package metadata require --agent-text.');
  }
  if (options.description !== undefined) {
    const value = typeof options.description === 'string' ? options.description.trim() : '';
    if (!value || /[\u0000-\u001f\u007f]/u.test(value)) {
      throw new Error('--description must be nonempty text without control characters.');
    }
    options = { ...options, description: value };
  }
  if (options.canonicalUrl !== undefined) {
    const value = typeof options.canonicalUrl === 'string' ? options.canonicalUrl.trim() : '';
    const url = value && !/[\u0000-\u001f\u007f\\]/u.test(value) ? URL.parse(value) : null;
    if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash || value.includes('#')) {
      throw new Error('--canonical-url must be an absolute HTTP(S) URL without credentials or fragments.');
    }
    options = { ...options, canonicalUrl: url.href };
  }
  if (options.homeLabel !== undefined && options.homeUrl === undefined) throw new Error('--home-label requires --home-url.');
  if (options.homeUrl !== undefined) {
    const value = typeof options.homeUrl === 'string' ? options.homeUrl.trim() : '';
    const url = value && !/[\u0000-\u001f\u007f\\]/u.test(value) ? URL.parse(value, 'https://static-export.invalid/') : null;
    if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
      throw new Error('--home-url must be a relative URL or an absolute HTTP(S) URL without credentials.');
    }
    if (options.homeLabel !== undefined && (typeof options.homeLabel !== 'string' || !options.homeLabel.trim())) {
      throw new Error('--home-label must be nonempty.');
    }
    options = { ...options, homeUrl: value, ...(options.homeLabel !== undefined && { homeLabel: options.homeLabel.trim() }) };
  }
  if (options.packageUrl !== undefined || options.packageSha256 !== undefined) {
    const url = typeof options.packageUrl === 'string' ? URL.parse(options.packageUrl) : null;
    if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password
      || typeof options.packageSha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(options.packageSha256)) {
      throw new Error('--package-url must be an absolute HTTP(S) URL without credentials and requires a 64-digit --package-sha256.');
    }
    options = { ...options, packageUrl: url.href.replaceAll('\\', '%5C'), packageSha256: options.packageSha256.toLowerCase() };
  }
  return { ...options, locales: SUPPORTED_LOCALES.filter((locale) => options.locales.includes(locale)) };
}

async function readAgentCases(filename) {
  if (!filename) return undefined;
  const cases = JSON.parse((await fs.readFile(filename, 'utf8')).replace(/^\uFEFF/u, ''));
  if (!Array.isArray(cases) || cases.some((entry) => !entry || typeof entry !== 'object' || Array.isArray(entry)
      || Object.keys(entry).some((key) => !['title', 'sessionIds'].includes(key)) || typeof entry.title !== 'string' || !entry.title.trim()
      || !Array.isArray(entry.sessionIds) || !entry.sessionIds.length
      || entry.sessionIds.some((id) => typeof id !== 'string' || !id.trim()))) {
    throw new Error('--agent-cases must contain a JSON array of {title, sessionIds} entries with nonempty titles and session IDs.');
  }
  return cases.length ? cases.map(({ title, sessionIds }) => ({ title: title.trim(), sessionIds: [...new Set(sessionIds)] })) : undefined;
}

async function checkBrowserAssets() {
  const checker = path.join(checkoutRoot, 'scripts', 'build-client.js');
  if (await fs.stat(checker).catch(() => null)) {
    try {
      await promisify(execFile)(process.execPath, [checker, '--check'], { cwd: checkoutRoot });
    } catch (error) {
      throw new Error(error.stderr?.trim() || 'Cannot check generated assets. Run npm run build in the source checkout.', { cause: error });
    }
  } else {
    // npm packages carry the bundle checked by the packaging and release workflows.
    const app = await fs.readFile(path.join(publicRoot, 'assets', 'app.js'), 'utf8');
    if (!app.includes('static-config.json')) throw new Error('Packaged browser assets do not support static export.');
  }
}

function escapeHtmlText(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeHtmlAttr(value) {
  return escapeHtmlText(value).replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function staticMetadataTags({ title, description, canonicalUrl, siteName }) {
  if (!description && !canonicalUrl) return '';
  const lines = [];
  if (description) lines.push(`<meta name="description" content="${escapeHtmlAttr(description)}">`);
  if (canonicalUrl) lines.push(`<link rel="canonical" href="${escapeHtmlAttr(canonicalUrl)}">`);
  lines.push('<meta property="og:type" content="website">');
  if (siteName) lines.push(`<meta property="og:site_name" content="${escapeHtmlAttr(siteName)}">`);
  lines.push(`<meta property="og:title" content="${escapeHtmlAttr(title)}">`);
  if (description) lines.push(`<meta property="og:description" content="${escapeHtmlAttr(description)}">`);
  if (canonicalUrl) lines.push(`<meta property="og:url" content="${escapeHtmlAttr(canonicalUrl)}">`);
  lines.push('<meta name="twitter:card" content="summary">');
  lines.push(`<meta name="twitter:title" content="${escapeHtmlAttr(title)}">`);
  if (description) lines.push(`<meta name="twitter:description" content="${escapeHtmlAttr(description)}">`);
  return `\n${lines.map((line) => `    ${line}`).join('\n')}`;
}

async function copyBrowserAssets(writer, title, overlay, pageMeta = {}) {
  async function copy(relative) {
    const filename = path.join(publicRoot, relative);
    const stat = await fs.stat(filename);
    if (stat.isDirectory()) {
      for (const item of (await fs.readdir(filename)).sort(compareText)) await copy(`${relative}/${item}`);
      return;
    }
    let contents = await fs.readFile(filename);
    if (relative === 'index.html') {
      const htmlTitle = escapeHtmlText(title);
      const metaTags = staticMetadataTags({ title, ...pageMeta });
      contents = contents.toString('utf8')
        .replace(/<head>/i, `<head>\n    <meta name="${STATIC_EXPORT_MARKER}" content="1">`)
        .replace(/<body\b([^>]*)>/i, (match, attrs) => (/\bdata-static-export=/i.test(attrs) ? match : `<body${attrs} data-static-export="1">`))
        .replace(/\b(src|href)="\/(?!\/)/g, '$1="./')
        .replace(/<title>[^<]*<\/title>/, () => `<title>${htmlTitle}</title>${metaTags}`)
        .replace('<span id="projectTitle">Select project</span>', () => `<span id="projectTitle">${htmlTitle}</span>`)
        .replace('>Reading local sessions...</p>', '>Loading exported sessions…</p>');
      if (overlay) contents = contents.replace('</head>', '<link rel="stylesheet" href="./assets/publisher-overlay.css">\n  </head>')
        .replace('</body>', '  <script src="./assets/publisher-overlay.js"></script>\n  </body>');
    }
    await writer.write(relative, contents, 'browser', { data: false });
  }
  for (const relative of ['index.html', 'styles.css', 'favicon.ico', 'assets', 'vendor']) await copy(relative);
  if (overlay) {
    for (const extension of ['js', 'css']) {
      const source = path.join(checkoutRoot, 'src', 'static-overlay-viewer.' + extension);
      await writer.write('assets/publisher-overlay.' + extension, await fs.readFile(source), 'browser', { data: false });
    }
  }
}

async function withViewerSnapshot(service, visit) {
  const viewer = service.createViewerServer();
  try {
    viewer.listen(0, '127.0.0.1');
    await once(viewer, 'listening');
    const origin = `http://127.0.0.1:${viewer.address().port}`;
    const get = async (pathname, values) => {
      const url = new URL(pathname, origin);
      for (const [key, value] of Object.entries(values || {})) url.searchParams.set(key, value);
      const response = await fetch(url);
      if (response.status === 404) return null;
      if (!response.ok) throw new Error(`Snapshot route failed (${response.status}): ${pathname}`);
      return response.json();
    };
    return await visit(get);
  } finally {
    await new Promise((resolve) => { viewer.close(resolve); viewer.closeAllConnections(); });
  }
}

function dictionaries() { return Object.create(null); }

function portableQueryRow(row, project) {
  const { projectFilterFiles, filterFiles, ...query } = row.query;
  const normalizeFiles = (files) => files.map((file) => file.replace(/\\/g, '/'));
  const files = normalizeFiles(filterFiles);
  const projectFiles = projectFilterFiles && normalizeFiles(projectFilterFiles);
  return { ...row, dto: project(row.dto), query: { ...query, filterFiles: files,
    ...(projectFiles && stableJson(projectFiles) !== stableJson(files) ? { projectFilterFiles: projectFiles } : {}),
  } };
}

async function collectImageRoutes(value, images, writer, index, session) {
  if (Array.isArray(value)) {
    for (const child of value) await collectImageRoutes(child, images, writer, index, session);
  } else if (value && typeof value === 'object') {
    const match = typeof value.src === 'string' && value.src.match(imageRoute);
    if (match) {
      const [sessionId, eventId, previewId] = match.slice(1).map(decodeURIComponent);
      if (sessionId !== session.id) throw new Error('Image preview points to a different session.');
      const previews = images[eventId] ||= dictionaries();
      if (!Object.hasOwn(previews, previewId)) {
        const image = await readImagePreviewForSession(index, session, eventId, previewId);
        const extension = supportedImages[image.mimeType];
        if (image.error && [404, 413, 422].includes(image.statusCode)) {
          previews[previewId] = { error: image.error, statusCode: image.statusCode, code: image.code };
          writer.warnings.push({ code: 'IMAGE_PREVIEW_UNAVAILABLE', sessionId, eventId, previewId, status: image.statusCode });
        } else {
          if (image.error || !extension) throw new Error(`Cannot export image ${session.id}/${eventId}/${previewId}.`);
          const filename = `img/${sha256(image.bytes).slice(0, 40)}.${extension}`;
          await writer.write(filename, image.bytes, 'images', { unit: `${session.id}/${eventId}/${previewId}` });
          previews[previewId] = { path: filename, mimeType: image.mimeType };
        }
      }
    }
    for (const child of Object.values(value)) await collectImageRoutes(child, images, writer, index, session);
  }
}

function omittedPatchLines(detail) {
  let omitted = 0;
  const sections = [...detail.timelineSections, ...detail.inspectorSections];
  for (const section of sections) {
    if (section.type === 'patch') {
      for (const file of section.files) omitted += file.omittedLines || 0;
    } else if (section.type === 'code_mode_tool_projection') {
      sections.push(...section.requestSections, ...section.resultSections);
    }
  }
  return omitted;
}

async function exportSession({ index, indexed, writer, config, sourceHome, catalog, serverRevision, rawLookup, agentText, overlay, children, sessionKey }) {
  const session = await materializeSessionForIndex(index, indexed, { indexRevision: serverRevision });
  if (!session) throw new Error(`Unable to materialize indexed session ${indexed.id}.`);
  return withFrozenCodexSourceRows(index, session, (rawRows, readOptions) => exportMaterializedSession({
    index, indexed, session, writer, config, sourceHome, catalog, serverRevision, rawLookup, rawRows, readOptions, agentText, overlay, children, sessionKey,
  }));
}

async function exportMaterializedSession({ index, indexed, session, writer, config, sourceHome, catalog,
  serverRevision, rawLookup, rawRows, readOptions, agentText, overlay, children, sessionKey }) {
  const query = queryForIndex(index);
  const prefix = `s/${sessionKey}`;
  catalog.sessions[session.id] = prefix;
  catalog.logicalEventCounts[session.id] = indexed.logicalEventCount;
  const legacyKey = createHash('sha256').update(JSON.stringify(session.id)).digest('base64url').slice(0, 22);
  catalog.legacyRefSessions[legacyKey] = session.id;

  const images = dictionaries();
  const project = (value) => portableProjection(value, {
    indexRevision: config.dataVersion,
    sourceHome,
    imageUrl(src) {
      const match = src.match(imageRoute);
      if (!match) return src;
      const entry = images[decodeURIComponent(match[2])]?.[decodeURIComponent(match[3])];
      if (!entry) throw new Error(`Missing exported image for ${session.id}.`);
      return entry.path ? `./data/${config.dataVersion}/${entry.path}` : '';
    },
  });
  const manifest = { query: {}, details: {}, images, raw: [], legacyRaw: dictionaries(), lineage: dictionaries(), fileSuggestions: {} };
  manifest.analysis = await writer.json(`${prefix}/analysis.json`, project(session.analysis), 'analysis');
  for (const layer of layers) manifest.fileSuggestions[layer] = project(query.sessionFileSuggestions(index, session, { layer }));

  async function exportDetailView(entry, eventId, layer, options, view) {
    const context = { sessionId: session.id, eventId, layer, view };
    const { detail, failure } = await readEventDetailForDelivery(context, () => buildEventDetailForSession(
      index, session, eventId, layer, { ...options, foldedCodeMode: view === 'folded' },
    )).catch((error) => {
      throw new Error(`Cannot export detail for ${session.id}/${eventId} (${layer}, ${view}): ${error.message}`, { cause: error });
    });
    if (failure) {
      entry[`${view}Error`] = failure;
      if (view === 'default' && layer !== 'raw') {
        const sessionFailures = catalog.detailFailures[session.id] ||= dictionaries();
        (sessionFailures[options.locale] ||= dictionaries())[eventId] = failure;
      }
      writer.warnings.push({ code: 'EVENT_DETAIL_UNAVAILABLE', ...context, locale: options.locale,
        status: failure.statusCode, errorCode: failure.code, message: failure.error });
      return;
    }
    if (!detail) {
      if (view === 'default') throw new Error(`Indexed event detail unavailable for ${session.id}/${eventId}.`);
      return;
    }
    const omittedLines = view === 'default' ? omittedPatchLines(detail) : 0;
    if (omittedLines) writer.warnings.push({ code: 'PATCH_PREVIEW_TRUNCATED', ...context, locale: options.locale, omittedLines });
    await collectImageRoutes(detail, images, writer, index, session);
    entry[view] = project(detail);
  }

  const foundAnchors = new Set();
  const agentEvents = agentText ? new Map() : null;
  let eventCount = 0;
  for (const locale of config.locales) {
    const defaultLocale = locale === config.defaultLocale;
    const layerEntries = manifest.query[locale] = {};
    const details = new Map();
    for (const layer of layers) {
      const { timeline, rows } = snapshotStaticQuery(index, session, { layer, locale });
      for (const row of rows) {
        const { dto } = row;
        const reference = defaultLocale ? staticReferenceFromEvent(session.id, dto) : '';
        if (defaultLocale) {
          if (reference && foundAnchors.has(reference)) throw new Error(`Ambiguous fixed-link anchor for ${session.id}/${dto.id}.`);
          if (reference) foundAnchors.add(reference);
          eventCount += 1;
        }
        const options = { ...readOptions, locale, indexRevision: serverRevision };
        const entry = {};
        await exportDetailView(entry, dto.id, layer, options, 'default');
        if (layer === 'main' && dto.kind === 'code_mode_operation') {
          await exportDetailView(entry, dto.id, layer, options, 'folded');
        }
        details.set(JSON.stringify([layer, dto.id]), entry);
        if (defaultLocale && layer !== 'raw') {
          overlay?.visit(indexed, dto, entry.default, reference, row.query);
          if (agentEvents) agentEvents.set(dto.id, { id: dto.id, timestamp: dto.timestamp, kind: dto.kind, layer, ref: reference,
            parts: historyReadTextParts(dto, entry.default, agentText.countJsonSection), detailUnavailable: Boolean(entry.defaultError),
            ...(overlay && { overlay: overlay.forEvent(session.id, dto.id) }) });
          const relation = turnLineageForIndex(index, session.id, dto.id, serverRevision);
          for (const kind of ['parent', 'root']) {
            // All exported owners and destinations receive full Detail and source
            // verification in this run, even when no browser follows the link.
            const target = relation?.[kind]?.target;
            if (target) (manifest.lineage[dto.id] ||= {})[kind] = project(target);
          }
        }
      }
      const pageChunks = [];
      const chunks = await writer.blocks(`${prefix}/q/${locale}/${layer}`,
        rows.map((row) => portableQueryRow(row, project)), 'events', { pageChunks, preferredBytes: 1024 * 1024 });
      layerEntries[layer] = { ...project(timeline), chunks, rowCount: rows.length, pageChunks };
    }
    manifest.details[locale] = await writer.blocks('detail', details, 'detail', { keyed: true, deduplicate: true });
  }

  if (agentText) {
    const events = session.logicalEvents.map(({ id }) => {
      const event = agentEvents.get(id);
      if (!event) throw new Error(`Missing exported Logical Event ${session.id}/${id} for the text surface.`);
      return event;
    });
    const { id, title, agentNickname } = indexed;
    const parentSessionId = indexed.parentSessionId || indexed.attachedThread?.parentSessionId;
    await agentText.writeSession({ session: { id, title, agentNickname, parentSessionId, children }, sessionKey, events });
  }

  if (config.capabilities.raw) {
    const records = new Map();
    for (const raw of session.rawEvents) {
      const row = rawRows.get(raw.rawId);
      if (!row) throw new Error(`Indexed Raw Record unavailable for ${session.id}/${raw.rawId}.`);
      records.set(raw.rawId, project({ ...row, rawId: raw.rawId, sourceKind: 'codex', sourceLocator: raw.sourceLocator }));
      const file = sourceFile(raw.source?.file);
      const line = raw.source?.line;
      if (!rawLookup || !file || resolveLegacyRawOwnerForIndex(index, raw.source.file, line)?.sessionId !== session.id) continue;
      const aliases = catalog.legacyRawFiles[file] ||= [];
      if (!aliases.includes(session.id)) aliases.push(session.id);
      (manifest.legacyRaw[file] ||= dictionaries())[line] = raw.rawId;
    }
    manifest.raw = await writer.blocks(`${prefix}/raw`, records, 'raw', { keyed: true });
  }
  await writer.json(`${prefix}/index.json`, manifest, 'index');
  return eventCount;
}

function reportFor(writer, sessionCount, eventCount, diagnosticCounts, dataVersion, agentText, overlay) {
  const entries = [...writer.entries.values()];
  const largestFiles = [...entries].sort((left, right) => right.bytes - left.bytes || compareText(left.path, right.path)).slice(0, 10)
    .map(({ path, bytes }) => ({ path, bytes }));
  let reportBytes = 0;
  let report;
  for (;;) {
    const files = [...entries, { path: 'export-report.json', bytes: reportBytes, category: 'report' }];
    const categories = {};
    let totalBytes = 0;
    for (const { category, bytes } of files) {
      categories[category] = (categories[category] || 0) + bytes;
      totalBytes += bytes;
    }
    report = { format: EXPORT_FORMAT, dataVersion, sessionCount, eventCount, fileCount: files.length, totalBytes, categories,
      largestFiles, diagnosticCounts, warnings: writer.warnings, ...(agentText && { agentText }), ...(overlay && { overlay }) };
    const bytes = Buffer.byteLength(stableJson(report));
    if (bytes === reportBytes) return report;
    reportBytes = bytes;
  }
}

function exportStaticSite(input) {
  return withFrozenCodexPresentation(() => exportFrozenSite(input));
}

async function exportFrozenSite(input) {
  const options = validateOptions({ ...defaults, ...input });
  const cases = await readAgentCases(options.agentCases);
  const overlay = await readStaticOverlay(options.overlay);
  const packageInfo = options.packageUrl ? { url: options.packageUrl, sha256: options.packageSha256 } : undefined;
  const sourceConfigs = options.pathConfig ? await loadPathConfig(options.pathConfig) : undefined;
  const sourceHome = path.resolve(sourceConfigs?.codex?.home || options.codexHome);
  const protectedInputs = [sourceHome, options.codexHome, ...(options.overlay ? [options.overlay] : [])];
  const output = await checkOutputDirectory(options.out, { force: options.force, repoRoot: checkoutRoot,
    sourceHomes: protectedInputs });
  await checkBrowserAssets();
  const inputDigest = await inputFingerprint(sourceHome);
  const project = projectSelection(options.repo, undefined, options.projectPathSemantics);
  const portableRules = (sourceConfigs?.codex?.projectPathRules || []).map((rule) => ({
    ...rule, path: path.relative(sourceHome, rule.path).split(path.sep).join('/') || '.',
  }));
  const home = options.homeUrl !== undefined ? { url: options.homeUrl, ...(options.homeLabel && { label: options.homeLabel }) } : undefined;
  const dataVersion = sha256(stableJson({ format: EXPORT_FORMAT, packageVersion, dataRevision: DATA_REVISION,
    inputDigest, project: project.path, projectKey: project.key,
    portableRules, locales: options.locales, raw: options.raw, maxFileBytes: options.maxFileBytes, title: options.title,
    ...(options.description && { description: options.description }),
    ...(options.canonicalUrl && { canonicalUrl: options.canonicalUrl }),
    ...(home && { home }),
    ...(options.agentText && { agentText: { version: AGENT_TEXT_REVISION, textRevision: HISTORY_DETAIL_TEXT_REVISION, cases, packageInfo } }),
    ...(overlay && { overlay: overlay.fingerprint }) }));
  const dataRoot = `data/${dataVersion}`;
  const service = await createHistoryService({ ...options, sourceConfigs, pathConfig: undefined });
  let stage;
  try {
    const report = await service.withIndexedSnapshot(async (index, diagnostics) => {
      const invalidScope = Object.keys(diagnostics.counts).some((code) => ['PROJECT_PATH_CONFLICT', 'PROJECT_PATH_UNSUPPORTED'].includes(code));
      if (!index.sessions.length || invalidScope) {
        const reason = invalidScope ? 'Invalid recorded project path policy.' : 'No sessions matched the recorded project root.';
        const details = diagnostics.samples.map(({ code, path, message }) => `${code}: ${path}: ${message}`).join('\n');
        throw new Error(details ? `${reason}\n${details}` : reason);
      }
      for (const entry of cases || []) {
        for (const id of entry.sessionIds) {
          if (!index.sessionsById.has(id)) throw new Error(`Case entry refers to a session outside the export: ${id}`);
        }
      }
      const sessions = [...index.sessions].sort((left, right) => compareText(left.id, right.id));
      const sessionKeys = new Map(sessions.map(({ id }) => [id, sha256(id).slice(0, 24)]));
      const children = new Map();
      if (options.agentText) for (const session of sessions) {
        const parent = session.parentSessionId || session.attachedThread?.parentSessionId;
        if (!parent) continue;
        if (!children.has(parent)) children.set(parent, []);
        children.get(parent).push(session.id);
      }
      const config = { schemaVersion: 1, dataVersion, locales: options.locales, defaultLocale: options.locales[0], title: options.title,
        capabilities: { raw: options.raw, overlay: Boolean(overlay), agentText: options.agentText }, projectSearchTextMode: projectSearchTextMode(index),
        ...(overlay && { overlay: 'overlay/index.json' }),
        ...(overlay?.sessionTitlesPath && { sessionTitles: overlay.sessionTitlesPath }),
        ...(options.title !== defaults.title && { siteLabel: options.title }),
        ...(options.homeUrl !== undefined && { home: { url: options.homeUrl, ...(options.homeLabel && { label: options.homeLabel }) } }) };
      const rawLookup = legacyRawLookupCapabilityForIndex(index).status !== 'unavailable';
      const catalog = { sessions: dictionaries(), logicalEventCounts: dictionaries(), legacyRefSessions: dictionaries(),
        legacyRawFiles: dictionaries(), detailFailures: dictionaries() };
      await fs.mkdir(path.dirname(output.target), { recursive: true });
      stage = await fs.mkdtemp(path.join(path.dirname(output.target), '.sa-export-'));
      const writer = createStaticWriter(stage, dataRoot, options.maxFileBytes);
      const agentText = options.agentText ? createStaticAgentText({ writer, dataVersion, maxFileBytes: options.maxFileBytes,
        title: options.title, packageInfo, cases, project, projectPathRules: portableRules, sessionKeys, publisherOverlay: Boolean(overlay),
        publisherTitles: overlay?.sessionTitles }) : null;
      await copyBrowserAssets(writer, options.title, overlay, {
        description: options.description,
        canonicalUrl: options.canonicalUrl,
        siteName: options.homeLabel,
      });
      await writer.json('static-config.json', config, 'config', { data: false });
      let eventCount = 0;
      await withViewerSnapshot(service, async (get) => {
        let serverRevision;
        for (const locale of options.locales) {
          const state = await get('/api/state', { locale });
          serverRevision = state.indexRevision;
          await writer.json(`state.${locale}.json`, portableStatePayload(state, config, sourceHome, portableRules), 'state');
          const sessions = await get('/api/sessions', { locale });
          await writer.json(`sessions.${locale}.json`, portableProjection(sessions, { indexRevision: dataVersion, sourceHome }), 'sessions');
        }
        const projectFiles = {};
        for (const layer of layers) projectFiles[layer] = (await get('/api/file-suggestions', { layer })).files;
        await writer.json('project-files.json', projectFiles, 'index');
        for (const indexed of sessions) eventCount += await exportSession({ index, indexed, writer, config,
          sourceHome, catalog, serverRevision, rawLookup, agentText, overlay, children: children.get(indexed.id) || [], sessionKey: sessionKeys.get(indexed.id) });
      });
      const overlayStatistics = await overlay?.write(writer, dataVersion, index.sessionsById);
      const textStatistics = await agentText?.finish();
      await writer.json('catalog.json', catalog, 'index');
      const files = [...writer.entries.values()].filter((entry) => entry.path.startsWith(`${dataRoot}/`))
        .sort((left, right) => compareText(left.path, right.path))
        .map(({ path, bytes, sha256 }) => ({ path: path.slice(dataRoot.length + 1), bytes, sha256 }));
      await writer.json('manifest.json', { schemaVersion: 1, dataVersion, files }, 'manifest');
      const report = reportFor(writer, index.sessions.length, eventCount, diagnostics.counts, dataVersion, textStatistics, overlayStatistics);
      await writer.json('export-report.json', report, 'report', { data: false });
      return report;
    });
    if (await inputFingerprint(sourceHome) !== inputDigest) throw new Error('Frozen source changed during export.');
    const currentOutput = await checkOutputDirectory(options.out, { force: options.force, repoRoot: checkoutRoot,
      sourceHomes: protectedInputs });
    if (currentOutput.target !== output.target || currentOutput.exists !== output.exists) throw new Error('Output changed during export.');
    await installOutput(stage, output);
    stage = undefined;
    return report;
  } finally {
    service.close();
    if (stage) await fs.rm(stage, { recursive: true, force: true });
  }
}

async function runStaticExportCli(argv) {
  try {
    const options = parseStaticExportArgs(argv);
    if (options.help) console.log(help);
    else console.log(JSON.stringify(await exportStaticSite(options), null, 2));
    return 0;
  } catch (error) {
    console.error(`Static export: ${error.message}`);
    return 1;
  }
}

module.exports = { exportStaticSite, parseStaticExportArgs, runStaticExportCli };
