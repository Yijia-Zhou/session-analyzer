'use strict';

(() => {
  const viewer = globalThis.sessionAnalyzer;
  if (!viewer) return;
  const select = (selector, root = document) => root.querySelector(selector);
  const base = new URL('.', document.baseURI);
  const kinds = {
    'turning-point': ['Turning point', '转折点'],
    verification: ['Verification', '验证'],
    'dead-end': ['Dead end', '无效尝试'],
    retraction: ['Retraction', '撤回'],
  };
  const labels = {
    tabNodes: ['Trail nodes', '轨迹节点'],
    tabSessions: ['All sessions', '全部会话'],
    annotations: ['Representative trail nodes', '代表性轨迹节点'],
    provenance: ['Publisher-curated · Source transcript is authoritative.', '发布方标注 · 以原始日志为准。'],
    allKinds: ['All', '全部'],
    noAnnotations: ['No matching trail nodes', '没有符合条件的轨迹节点'],
    calloutPrefix: ['Trail node', '代表性轨迹节点'],
    annotation: ['Trail node', '代表性轨迹节点'],
    collapse: ['Hide note', '收起'],
    prevNode: ['← Prev node', '← 上一节点'],
    nextNode: ['Next node →', '下一节点 →'],
    startTour: ['Start guided tour →', '从第 1 个节点开始导览 →'],
    sessionTour: ['Jump to node in this session →', '跳到本会话节点 →'],
    nodeWord: ['node', '节点'],
    nodesWord: ['nodes', '节点'],
    include: ['Include translations', '包含译文'],
    results: ['Translation matches', '译文命中'],
    noResults: ['No translations match this search', '没有符合此搜索的译文'],
    more: ['Show more', '查看更多'],
    translation: ['Publisher translation', '发布方译文'],
    author: ['Author', '作者'],
    date: ['Date', '日期'],
    draft: ['Draft', '草稿'],
    reviewed: ['Reviewed', '已审阅'],
    machine: ['Machine translation', '机器翻译'],
    human: ['Human translation', '人工翻译'],
    review: ['Human review', '人工审校'],
    authority: ['The source transcript is authoritative.', '以原始日志为准。'],
    unavailable: ['Publisher overlay could not be loaded.', '无法加载发布方叠加层。'],
    userOnlyNote: [
      'Translated user prompts expand automatically; assistant replies and tool outputs stay in the original language. Follow Trail nodes for curated English guidance.',
      '已翻译的用户提示词会自动展开；助手回复与工具输出保留原文。导览说明请查看轨迹节点。',
    ],
    userOnlyNoTrailNote: [
      'Translated user prompts expand automatically; assistant replies and tool outputs stay in the original language.',
      '已翻译的用户提示词会自动展开；助手回复与工具输出保留原文。',
    ],
    mixedNote: [
      'Translated messages expand automatically; untranslated events remain in the original language.',
      '已翻译消息会自动展开；未翻译事件保留原文。',
    ],
  };
  const supportedTags = new Set(['a', 'blockquote', 'br', 'code', 'em', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
    'hr', 'li', 'math-block', 'math-inline', 'ol', 'p', 'pre', 's', 'strong', 'table', 'tbody', 'td', 'th', 'thead', 'tr', 'ul']);
  const katexStylesheetHref = new URL('vendor/katex/katex.min.css', base).href;
  const translatedLocale = () => document.documentElement.lang === 'zh-CN';
  const label = (id) => (labels[id] || kinds[id])?.[Number(translatedLocale())] || '';
  const localized = (message) => message[translatedLocale() ? 'zh' : 'en'];
  const localeMatchesTag = (tag) => text(tag) && tag.trim().toLowerCase().split('-')[0] === (translatedLocale() ? 'zh' : 'en');
  const eventKey = ({ sessionId, eventId }) => JSON.stringify([sessionId, eventId]);
  const text = (value) => typeof value === 'string';
  const compactTranslationSnippet = (markdown, limit = 140) => {
    const raw = String(markdown || '');
    const stashed = [];
    let prefix = '\uE000';
    while (raw.includes(prefix)) prefix += '\uE000';
    const suffix = '\uE001';
    const stash = (value) => {
      const token = `${prefix}${stashed.length}${suffix}`;
      stashed.push(value);
      return token;
    };
    const stashDisplay = (match, body, offset, str) => {
      const before = offset > 0 && !/[\s([{"'“‘]/u.test(str[offset - 1]) ? ' ' : '';
      const end = offset + match.length;
      const after = end < str.length && !/[\s.,;:!?)}\]"'”’]/u.test(str[end]) ? ' ' : '';
      return `${before}${stash(body.trim())}${after}`;
    };
    const tokenPattern = new RegExp(`${prefix}(\\d+)${suffix}`, 'gu');
    const clean = raw
      .replace(/```[\s\S]*?```/gu, ' ')
      .replace(/(`+)([\s\S]*?)\1/gu, (_, _ticks, body) => stash(body))
      .replace(/\$\$([\s\S]+?)\$\$/gu, stashDisplay)
      .replace(/\\\[([\s\S]+?)\\\]/gu, stashDisplay)
      .replace(/\\\(([\s\S]+?)\\\)/gu, (_, body) => stash(body))
      .replace(/(^|[\s([{"'“‘])\$([^\s$](?:[^$\n]*?[^\s$])?)\$(?=$|[\s.,;:!?)}\]"'”’])/gu, (_, lead, body) => `${lead}${stash(body)}`)
      .replace(/^\s{0,3}(?:#{1,6}|>|[-*+]|\d+\.)\s+/gmu, '')
      .replace(/!?\[([^\]]*)\]\([^)]+\)/gu, '$1')
      .replace(/\*\*([^*\n]+?)\*\*/gu, '$1')
      .replace(/(?<![\p{L}\p{N}_])__([^_\n]+?)__(?![\p{L}\p{N}_]|\.[A-Za-z0-9_])/gu, '$1')
      .replace(/~~([^~\n]+?)~~/gu, '$1')
      .replace(/(?<![\p{L}\p{N}*])\*([^\s*](?:[^*\n]*?[^\s*])?)\*(?![\p{L}\p{N}*])/gu, '$1')
      .replace(/(?<![\p{L}\p{N}_])_([^_\n]+?)_(?![\p{L}\p{N}_]|\.[A-Za-z0-9_])/gu, '$1')
      .replace(tokenPattern, (_, index) => stashed[Number(index)])
      .replace(/\s+/gu, ' ')
      .trim();
    return clean.length <= limit ? clean : clean.slice(0, limit - 1).trimEnd() + '…';
  };
  const locationValid = (value) => value && text(value.sessionId) && text(value.eventId)
    && text(value.permalink) && /^#(?:ref=|view=event&)/u.test(value.permalink)
    && ['main', 'protocol'].includes(value.layer);
  const bilingual = (value) => value && text(value.zh) && text(value.en);

  function validMarkdown(nodes) {
    const pending = [nodes];
    while (pending.length) {
      const children = pending.pop();
      if (!Array.isArray(children)) return false;
      for (const node of children) {
        if (text(node)) continue;
        if (!node || !supportedTags.has(node.tag)) return false;
        if (node.tag === 'math-block' || node.tag === 'math-inline') {
          if (!text(node.tex) || !text(node.raw)) return false;
          if (node.displayMode !== undefined && typeof node.displayMode !== 'boolean') return false;
          continue;
        }
        if (node.children !== undefined) pending.push(node.children);
      }
    }
    return true;
  }

  const normalizedPath = (value) => String(value || '').replace(/\\/gu, '/').toLowerCase();
  const sessionsPane = select('.sessionsPane');
  const sessionHeader = select('.sessionListHeader');
  const timeline = select('#timeline');
  const sessionList = select('#sessionList');
  const searchInput = select('#searchInput');
  const layerSelect = select('#layerSelect');

  function makeElement(tag, content = '', className = '') {
    const node = document.createElement(tag);
    if (content) node.textContent = content;
    if (className) node.className = className;
    return node;
  }

  function need(condition) {
    if (!condition) throw new Error('Invalid publisher overlay');
  }

  async function get(relative) {
    const response = await fetch(new URL(relative, base), { mode: 'same-origin', redirect: 'error' });
    if (!response.ok) throw new Error('Unable to load publisher overlay');
    return response.json();
  }

  async function fetchShards(version, paths, kind) {
    need(Array.isArray(paths));
    const pattern = kind === 'annotations' ? /^overlay\/a\/[a-z0-9]+\.json$/u : /^overlay\/t\/[a-z0-9]+\.json$/u;
    need(paths.every((path) => text(path) && pattern.test(path)) && new Set(paths).size === paths.length);
    const rows = [];
    for (const path of paths) {
      const shard = await get('data/' + version + '/' + path);
      need(Array.isArray(shard));
      for (const row of shard) rows.push(row);
    }
    return rows;
  }

  async function loadSessionTitles(dataVersion, sessionTitlesPath) {
    const sessionTitles = new Map();
    if (!sessionTitlesPath) return sessionTitles;
    try {
      const sessionTitleDoc = await get('data/' + dataVersion + '/' + sessionTitlesPath);
      need(sessionTitleDoc && sessionTitleDoc.schemaVersion === 1 && Array.isArray(sessionTitleDoc.sessions));
      for (const entry of sessionTitleDoc.sessions) {
        need(entry && text(entry.sessionId) && text(entry.recordedTitle)
          && entry.title && typeof entry.title === 'object' && !Array.isArray(entry.title));
        const normalizedTitle = {};
        for (const loc of ['en', 'zh']) {
          if (entry.title[loc] !== undefined) {
            need(text(entry.title[loc]) && Boolean(entry.title[loc].trim()));
            normalizedTitle[loc] = entry.title[loc];
          }
        }
        need(Boolean(normalizedTitle.en || normalizedTitle.zh));
        sessionTitles.set(entry.sessionId, { recordedTitle: entry.recordedTitle, title: normalizedTitle });
      }
    } catch (error) {
      globalThis.console?.warn?.('Publisher overlay Session titles unavailable', error);
      sessionTitles.clear();
    }
    return sessionTitles;
  }

  async function load() {
    const config = await get('static-config.json');
    need(config.capabilities?.overlay === true && /^[a-f0-9]{64}$/u.test(config.dataVersion)
      && config.overlay === 'overlay/index.json');
    const index = await get('data/' + config.dataVersion + '/' + config.overlay);
    need(index.schemaVersion === 1 && index.dataVersion === config.dataVersion);
    if (index.sessionTitlesPath !== undefined) need(index.sessionTitlesPath === 'overlay/sessions.json');
    const [annotations, translations, sessionTitles] = await Promise.all([
      fetchShards(config.dataVersion, index.annotationPaths, 'annotations'),
      fetchShards(config.dataVersion, index.translationPaths, 'translations'),
      loadSessionTitles(config.dataVersion, index.sessionTitlesPath),
    ]);
    const byEvent = new Map();
    const translationMatches = [];
    function entry(occurrence) {
      const key = eventKey(occurrence);
      if (!byEvent.has(key)) byEvent.set(key, { annotations: [] });
      return byEvent.get(key);
    }
    for (const annotation of annotations) {
      need(locationValid(annotation) && Object.hasOwn(kinds, annotation.kind) && bilingual(annotation.title) && bilingual(annotation.note)
        && text(annotation.author) && text(annotation.date) && ['draft', 'reviewed'].includes(annotation.status)
        && validMarkdown(annotation.markdown?.en) && validMarkdown(annotation.markdown?.zh));
      entry(annotation).annotations.push(annotation);
    }
    for (const translation of translations) {
      need(translation && text(translation.text) && text(translation.date) && text(translation.targetLanguage)
        && ['machine', 'human'].includes(translation.provenance) && validMarkdown(translation.markdown)
        && (translation.provenance !== 'machine' || text(translation.model))
        && (translation.reviewer === null || text(translation.reviewer))
        && Array.isArray(translation.occurrences));
      const { occurrences, ...shared } = translation;
      for (const occurrence of occurrences) {
        need(locationValid(occurrence) && Array.isArray(occurrence.files)
          && (occurrence.projectFiles === undefined || Array.isArray(occurrence.projectFiles)));
        const attached = entry(occurrence);
        need(!attached.translation);
        attached.translation = shared;
        translationMatches.push({ ...occurrence, translation: shared });
      }
    }
    return { annotations, byEvent, translationMatches, sessionTitles };
  }

  function plainAnnotation(annotation) {
    const { markdown: _markdown, ...metadata } = annotation;
    return metadata;
  }

  function plainTranslation(translation) {
    if (!translation) return null;
    const { markdown: _markdown, ...metadata } = translation;
    return metadata;
  }

  function selector(options = {}, eventRequired = false) {
    const { sessionId, eventId } = options || {};
    if ((eventRequired || sessionId !== undefined || eventId !== undefined) && (!text(sessionId) || !sessionId.trim())
      || (eventRequired || eventId !== undefined) && (!text(eventId) || !eventId.trim())) {
      throw Object.assign(new Error('Expected a nonempty sessionId and eventId for an event'), { code: 'INVALID_ARGUMENT' });
    }
    return { sessionId, eventId };
  }

  const loading = load().catch((cause) => {
    throw Object.assign(new Error('Publisher overlay unavailable', { cause }), { code: 'OVERLAY_UNAVAILABLE' });
  });

  Object.defineProperty(globalThis, 'sessionAnalyzer', { configurable: true, writable: true, value: Object.freeze({
    ...viewer,
    async getAnnotations(options) {
      const { sessionId, eventId } = selector(options);
      const { annotations, byEvent } = await loading;
      const rows = eventId ? byEvent.get(eventKey({ sessionId, eventId }))?.annotations || []
        : sessionId ? annotations.filter((annotation) => annotation.sessionId === sessionId) : annotations;
      return structuredClone(rows.map(plainAnnotation));
    },
    async getTranslation(options) {
      const target = selector(options, true);
      const { byEvent } = await loading;
      return structuredClone(plainTranslation(byEvent.get(eventKey(target))?.translation));
    },
  }) });

  function appendMarkdown(parent, children) {
    const pending = [{ parent, children }];
    while (pending.length) {
      const group = pending.pop();
      for (const node of group.children) {
        if (text(node)) {
          group.parent.append(document.createTextNode(node));
          continue;
        }
        if (node.tag === 'math-block' || node.tag === 'math-inline') {
          const mathRenderer = globalThis.sessionAnalyzerOverlayMath;
          if (typeof mathRenderer?.renderInto === 'function') {
            mathRenderer.renderInto(group.parent, node);
          } else {
            group.parent.append(document.createTextNode(node.raw));
          }
          continue;
        }
        const element = makeElement(node.tag);
        if (node.tag === 'a' && text(node.href) && /^(https?:|mailto:)/iu.test(node.href)) {
          element.href = node.href;
          element.rel = 'noopener noreferrer';
        }
        if (node.tag === 'ol' && /^\d{1,8}$/u.test(String(node.start))) element.start = Number(node.start);
        group.parent.append(element);
        if (node.children) pending.push({ parent: element, children: node.children });
      }
    }
  }

  function showNotice() {
    const notice = makeElement('p', label('unavailable'), 'publisherOverlayNotice notice warning');
    notice.setAttribute('role', 'status');
    select('#sourceDiagnostics')?.after(notice);
    new MutationObserver(() => { notice.textContent = label('unavailable'); })
      .observe(document.documentElement, { attributes: true, attributeFilter: ['lang'] });
  }

  const words = new Intl.Segmenter(undefined, { granularity: 'word' });

  function matchExcerpt(source, hit) {
    const hitEnd = hit.index + hit[0].length;
    let start = Math.max(0, hit.index - 55);
    let end = Math.min(source.length, hitEnd + 95);
    const segments = words.segment(source);
    const left = segments.containing(start);
    if (left && left.index < start) {
      const next = left.index + left.segment.length;
      start = next <= hit.index ? next : left.index;
    }
    const right = segments.containing(end);
    if (right && right.index < end) {
      end = right.index >= hitEnd ? right.index : right.index + right.segment.length;
    }
    let excerpt = source.slice(start, end).trim();
    if (!/[$\\]/u.test(hit[0])) {
      excerpt = excerpt
        .replace(/\$\$([\s\S]+?)\$\$/gu, '$1')
        .replace(/\\\[([\s\S]+?)\\\]/gu, '$1')
        .replace(/\\\(([\s\S]+?)\\\)/gu, '$1')
        .replace(/(^|[\s([{"'“‘])\$([^\s$](?:[^$\n]*?[^\s$])?)\$(?=$|[\s.,;:!?)}\]"'”’])/gu, '$1$2');
    }
    return (start > 0 ? '…' : '') + excerpt + (end < source.length ? '…' : '');
  }

  function connect({ annotations, byEvent, translationMatches, sessionTitles = new Map() }) {
    const items = annotations.map((annotation, idx) => ({
      annotation,
      order: idx + 1,
      key: eventKey(annotation),
    }));
    const itemByAnnotation = new Map(items.map((item) => [item.annotation, item]));
    const kindCounts = Object.fromEntries(Object.keys(kinds).map((k) => [k, 0]));
    const sessionAnnotationCounts = new Map();
    const firstItemBySession = new Map();
    for (const item of items) {
      kindCounts[item.annotation.kind] = (kindCounts[item.annotation.kind] || 0) + 1;
      const sid = item.annotation.sessionId;
      sessionAnnotationCounts.set(sid, (sessionAnnotationCounts.get(sid) || 0) + 1);
      if (!firstItemBySession.has(sid)) firstItemBySession.set(sid, item);
    }

    const hasAnnotations = items.length > 0;
    let activeView = hasAnnotations ? 'nodes' : 'sessions';
    let activeKind = '';
    let lastScrolledKey = '';
    let pendingNavKey = '';
    let userToggledSearch = false;
    const preferredOrderByKey = new Map();
    const userToggledTranslations = new Map();
    const userToggledAnnotations = new Map();
    const sessionTitleFor = (sessionId, fallback) => {
      const entry = sessionTitles.get(sessionId);
      return (entry?.title?.[translatedLocale() ? 'zh' : 'en']) || fallback || sessionId;
    };
    const coverageNoteText = () => {
      const matching = translationMatches.filter((item) => localeMatchesTag(item.translation.targetLanguage));
      if (!matching.length) return '';
      if (matching.some((item) => item.kind === 'assistant_message')) return label('mixedNote');
      return hasAnnotations ? label('userOnlyNote') : label('userOnlyNoTrailNote');
    };

    // Sidebar switcher tabs + Trail nodes panel
    let paneTabs = null;
    let tabNodesBtn = null;
    let tabNodesLabel = null;
    let tabNodesCount = null;
    let tabSessionsBtn = null;
    let tabSessionsLabel = null;
    let tabSessionsCount = null;

    if (hasAnnotations && sessionsPane) {
      paneTabs = makeElement('div', '', 'publisherPaneTabs');
      paneTabs.setAttribute('role', 'tablist');

      tabNodesBtn = makeElement('button', '', 'publisherPaneTab');
      tabNodesBtn.type = 'button';
      tabNodesBtn.id = 'publisherTabNodes';
      tabNodesBtn.setAttribute('role', 'tab');
      tabNodesBtn.setAttribute('aria-controls', 'publisherOverlayPanel');
      tabNodesLabel = makeElement('span');
      tabNodesCount = makeElement('span', String(items.length), 'publisherPaneTabCount');
      tabNodesBtn.append(tabNodesLabel, tabNodesCount);

      tabSessionsBtn = makeElement('button', '', 'publisherPaneTab');
      tabSessionsBtn.type = 'button';
      tabSessionsBtn.id = 'publisherTabSessions';
      tabSessionsBtn.setAttribute('role', 'tab');
      tabSessionsBtn.setAttribute('aria-controls', 'sessionList');
      tabSessionsLabel = makeElement('span');
      tabSessionsCount = makeElement('span', '', 'publisherPaneTabCount');
      tabSessionsBtn.append(tabSessionsLabel, tabSessionsCount);

      paneTabs.append(tabNodesBtn, tabSessionsBtn);
      sessionsPane.prepend(paneTabs);
      sessionsPane.dataset.publisherView = activeView;

      tabNodesBtn.addEventListener('click', () => {
        activeView = 'nodes';
        sessionsPane.dataset.publisherView = 'nodes';
        schedule();
      });
      tabSessionsBtn.addEventListener('click', () => {
        activeView = 'sessions';
        sessionsPane.dataset.publisherView = 'sessions';
        schedule();
      });
    }

    const panel = makeElement('section', '', 'publisherOverlayPanel');
    panel.id = 'publisherOverlayPanel';
    panel.setAttribute('role', 'region');
    const panelHeader = makeElement('div', '', 'publisherPanelHeader');
    const heading = makeElement('h2', '', 'publisherPanelHeading');
    const provenanceNote = makeElement('p', '', 'publisherPanelProvenance');
    const languageNote = makeElement('p', '', 'publisherLanguageNote');
    languageNote.hidden = true;
    panelHeader.append(heading, provenanceNote, languageNote);

    const filterRow = makeElement('div', '', 'publisherKindPills');
    filterRow.setAttribute('role', 'group');
    const annotationList = makeElement('ol', '', 'publisherOverlayList');
    const noAnnotations = makeElement('p', '', 'publisherEmptyMsg');
    noAnnotations.hidden = true;
    const moreAnnotations = makeElement('button', '', 'smallBtn');
    moreAnnotations.type = 'button';
    moreAnnotations.hidden = true;
    panel.append(panelHeader, filterRow, annotationList, noAnnotations, moreAnnotations);
    if (hasAnnotations) {
      if (sessionHeader) sessionHeader.before(panel);
      else sessionList.before(panel);
    }

    const sessionLanguageNote = makeElement('p', '', 'publisherSessionLanguageNote');
    sessionLanguageNote.hidden = true;
    if (sessionList) sessionList.before(sessionLanguageNote);

    // Guided stepper bar right above #timeline
    let trailBar = null;
    if (hasAnnotations) {
      trailBar = makeElement('nav', '', 'publisherTrailBar');
      timeline.before(trailBar);
    }

    // Translation search toggle & results
    const toggleRow = makeElement('label', '', 'publisherTranslationToggle');
    const toggle = makeElement('input');
    toggle.id = 'publisherTranslationSearch';
    toggle.type = 'checkbox';
    const toggleLabel = makeElement('span');
    toggleRow.append(toggle, toggleLabel);
    select('#searchResultsSection')?.before(toggleRow);

    const results = makeElement('section', '', 'publisherOverlayResults');
    const resultTitle = makeElement('h3');
    const resultList = makeElement('ol', '', 'publisherOverlayList');
    const resultEmpty = makeElement('p', '', 'publisherEmptyMsg');
    const moreResults = makeElement('button');
    moreResults.type = 'button';
    moreResults.className = 'smallBtn';
    results.append(resultTitle, resultList, resultEmpty, moreResults);
    results.hidden = true;
    timeline.before(results);

    let annotationLimit = 30;
    let resultLimit = 30;
    let previousSearch = '';
    let previousPanelSig = '';
    let previousBarSig = '';
    let pendingRender = false;
    let disclosureId = 0;

    function activeSession() {
      return select('[aria-current="true"][data-session-id]', sessionList)?.dataset.sessionId || '';
    }

    function selectedTimelineEventId() {
      return select('article.event.selected[data-event-id], button.trajectoryEvent.selected[data-event-id]', timeline)?.dataset.eventId || '';
    }

    function filteredItems() {
      return activeKind ? items.filter((item) => item.annotation.kind === activeKind) : items;
    }

    function stepNeighbors(targetItem) {
      if (!targetItem) return { prev: null, next: null, index: -1, list: items };
      const filtered = filteredItems();
      const idxInFiltered = filtered.indexOf(targetItem);
      const list = idxInFiltered >= 0 ? filtered : items;
      const index = list.indexOf(targetItem);
      return {
        prev: index > 0 ? list[index - 1] : null,
        next: index >= 0 && index + 1 < list.length ? list[index + 1] : null,
        index,
        list,
      };
    }

    function resolveItem(key, entryAnnotations) {
      if (!entryAnnotations?.length) return null;
      const prefOrder = key ? preferredOrderByKey.get(key) : 0;
      const match = (prefOrder && entryAnnotations.find((a) => itemByAnnotation.get(a)?.order === prefOrder && (!activeKind || a.kind === activeKind)))
        || entryAnnotations.find((a) => !activeKind || a.kind === activeKind)
        || (prefOrder && entryAnnotations.find((a) => itemByAnnotation.get(a)?.order === prefOrder))
        || entryAnnotations[0];
      return match ? itemByAnnotation.get(match) : null;
    }

    function navigateToItem(item, event) {
      if (!item) return;
      const { annotation, key, order } = item;
      pendingNavKey = key;
      preferredOrderByKey.set(key, order);
      userToggledAnnotations.delete(key);
      if (location.hash === annotation.permalink) {
        event?.preventDefault?.();
        const cardHeader = select(`article[data-event-id="${CSS.escape(annotation.eventId)}"] .eventHeader`, timeline);
        if (cardHeader) cardHeader.scrollIntoView({ block: 'center', behavior: 'smooth' });
        else if (typeof viewer.openEvent === 'function') {
          viewer.openEvent({ sessionId: annotation.sessionId, eventId: annotation.eventId, layer: annotation.layer }).catch(() => {});
        }
        schedule();
      }
    }

    function makeStepLink(item, textContent, extraClass = '') {
      if (!item) {
        const disabled = makeElement('span', textContent, 'publisherStepBtn' + (extraClass ? ' ' + extraClass : ''));
        disabled.setAttribute('aria-disabled', 'true');
        return disabled;
      }
      const link = makeElement('a', textContent, 'publisherStepBtn' + (extraClass ? ' ' + extraClass : ''));
      link.href = item.annotation.permalink;
      link.title = localized(item.annotation.title);
      link.addEventListener('click', (event) => navigateToItem(item, event));
      return link;
    }

    function sidebarCard(item, isActive) {
      const { annotation, order } = item;
      const li = makeElement('li', '', 'publisherAnnotation' + (isActive ? ' isActive' : ''));
      li.dataset.kind = annotation.kind;
      if (isActive) li.setAttribute('aria-current', 'true');

      const top = makeElement('div', '', 'publisherCardTop');
      const ord = makeElement('span', '#' + order, 'publisherCardOrder');
      const kindTag = makeElement('span', label(annotation.kind), 'publisherKindTag');
      kindTag.dataset.kind = annotation.kind;
      const sessionLabel = sessionTitleFor(annotation.sessionId, annotation.sessionTitle);
      const sessionMeta = makeElement('span', sessionLabel, 'publisherCardSession');
      sessionMeta.title = sessionLabel;
      top.append(ord, kindTag, sessionMeta);

      const link = makeElement('a', localized(annotation.title), 'publisherAnnotationLink');
      link.href = annotation.permalink;
      link.addEventListener('click', (event) => navigateToItem(item, event));

      const excerpt = makeElement('div', '', 'publisherAnnotationExcerpt publisherOverlayMarkdown');
      appendMarkdown(excerpt, localized(annotation.markdown));
      const meta = makeElement('p',
        [annotation.author, annotation.date, label(annotation.status)].join(' · '),
        'publisherOverlayMeta');

      li.append(top, link, excerpt, meta);
      li.addEventListener('click', (event) => {
        if (event.target.closest('a, button')) return;
        link.click();
      });
      return li;
    }

    let cachedSessionTotal = '';
    function renderTabs(projectSearch) {
      if (!paneTabs || !sessionsPane) return;
      if (projectSearch) sessionsPane.dataset.publisherProjectSearch = 'true';
      else delete sessionsPane.dataset.publisherProjectSearch;
      sessionsPane.dataset.publisherView = activeView;

      tabNodesBtn.setAttribute('aria-selected', String(activeView === 'nodes' && !projectSearch));
      tabSessionsBtn.setAttribute('aria-selected', String(activeView === 'sessions' || projectSearch));
      const nodesText = label('tabNodes');
      if (tabNodesLabel.textContent !== nodesText) tabNodesLabel.textContent = nodesText;
      const sessionsText = label('tabSessions');
      if (tabSessionsLabel.textContent !== sessionsText) tabSessionsLabel.textContent = sessionsText;
      const domCount = sessionList.querySelectorAll('button.sessionItem[data-session-id]').length;
      if (domCount > 0 && !projectSearch) cachedSessionTotal = String(domCount);
      const displayTotal = projectSearch ? cachedSessionTotal : (domCount > 0 ? String(domCount) : '');
      tabSessionsCount.hidden = !displayTotal;
      if (tabSessionsCount.textContent !== displayTotal) tabSessionsCount.textContent = displayTotal;
    }

    function renderPanel(selectedKey, localeChanged) {
      if (!hasAnnotations) return;
      const matches = filteredItems();
      const activeItemForKey = selectedKey ? resolveItem(selectedKey, byEvent.get(selectedKey)?.annotations) : null;
      const sig = JSON.stringify([translatedLocale(), activeKind, selectedKey, activeItemForKey?.order || 0, matches.length, annotationLimit]);
      if (!localeChanged && sig === previousPanelSig) return;
      previousPanelSig = sig;

      const headingText = label('annotations');
      if (heading.textContent !== headingText) heading.textContent = headingText;
      const provText = label('provenance');
      if (provenanceNote.textContent !== provText) provenanceNote.textContent = provText;
      panel.setAttribute('aria-label', headingText);
      filterRow.setAttribute('aria-label', label('annotations'));

      const pillDefs = [{ kind: '', count: items.length, text: label('allKinds') }];
      for (const k of Object.keys(kinds)) {
        if (kindCounts[k] > 0) pillDefs.push({ kind: k, count: kindCounts[k], text: label(k) });
      }
      filterRow.replaceChildren(...pillDefs.map((def) => {
        const btn = makeElement('button', '', 'publisherKindPill');
        btn.type = 'button';
        if (def.kind) btn.dataset.kind = def.kind;
        btn.dataset.publisherKindFilter = def.kind || 'all';
        btn.setAttribute('aria-pressed', String(activeKind === def.kind));
        const txt = makeElement('span', def.text);
        const cnt = makeElement('span', String(def.count), 'publisherKindPillCount');
        btn.append(txt, cnt);
        btn.addEventListener('click', () => {
          activeKind = def.kind;
          annotationLimit = 30;
          previousPanelSig = '';
          previousBarSig = '';
          renderPanel(selectedKey, false);
          renderTrailBar(activeSession(), selectedTimelineEventId(), false);
        });
        return btn;
      }));

      let activeCardNode = null;
      annotationList.replaceChildren(...matches.slice(0, annotationLimit).map((item) => {
        const isActive = Boolean(activeItemForKey && item.order === activeItemForKey.order);
        const card = sidebarCard(item, isActive);
        if (isActive && !activeCardNode) activeCardNode = card;
        return card;
      }));

      noAnnotations.textContent = label('noAnnotations');
      noAnnotations.hidden = matches.length > 0;
      moreAnnotations.textContent = label('more');
      moreAnnotations.hidden = matches.length <= annotationLimit;

      const scrollSig = activeItemForKey ? `${selectedKey}:${activeItemForKey.order}` : '';
      if (scrollSig && scrollSig !== lastScrolledKey && activeCardNode && activeView === 'nodes'
        && !sessionsPane?.dataset.publisherProjectSearch) {
        lastScrolledKey = scrollSig;
        activeCardNode.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      } else if (!scrollSig) {
        lastScrolledKey = '';
      }
    }

    function renderTrailBar(sessionId, selectedEventId, localeChanged) {
      if (!trailBar) return;
      const key = sessionId && selectedEventId ? eventKey({ sessionId, eventId: selectedEventId }) : '';
      const activeEntry = key ? byEvent.get(key) : null;
      const activeItem = resolveItem(key, activeEntry?.annotations);
      const sig = JSON.stringify([
        translatedLocale(),
        activeKind,
        sessionId,
        selectedEventId,
        activeItem ? activeItem.order : 0,
      ]);
      if (!localeChanged && sig === previousBarSig) return;
      previousBarSig = sig;

      trailBar.setAttribute('aria-label', label('annotations'));
      const info = makeElement('div', '', 'publisherTrailBarInfo');
      const controls = makeElement('div', '', 'publisherTrailControls');

      if (activeItem) {
        const { prev, next, index, list } = stepNeighbors(activeItem);
        const pos = list === items
          ? `${activeItem.order} / ${items.length}`
          : `${index + 1} / ${list.length}`;
        const progress = makeElement('span', pos, 'publisherTrailProgress');
        const kindTag = makeElement('span', label(activeItem.annotation.kind), 'publisherKindTag');
        kindTag.dataset.kind = activeItem.annotation.kind;
        const title = makeElement('span', localized(activeItem.annotation.title), 'publisherTrailTitle');
        title.title = localized(activeItem.annotation.title);
        info.append(progress, kindTag, title);
        controls.append(
          makeStepLink(prev, label('prevNode')),
          makeStepLink(next, label('nextNode'), next ? 'isPrimary' : ''),
        );
      } else {
        const summaryText = translatedLocale()
          ? `代表性轨迹节点 · 共 ${items.length} 条标注节点`
          : `Representative trail nodes · ${items.length} curated nodes`;
        const summary = makeElement('span', summaryText, 'publisherTrailSummary');
        info.append(summary);
        const sessionFirst = sessionId ? firstItemBySession.get(sessionId) : null;
        if (sessionFirst) {
          controls.append(makeStepLink(sessionFirst, label('sessionTour')));
        }
        const tourFirst = filteredItems()[0] || items[0] || null;
        controls.append(makeStepLink(tourFirst, label('startTour'), 'isPrimary'));
      }

      trailBar.replaceChildren(info, controls);
    }

    function renderSessionBadges(localeChanged) {
      if (!sessionAnnotationCounts.size) return;
      const zh = translatedLocale();
      for (const button of sessionList.querySelectorAll('button.sessionItem[data-session-id]')) {
        const sid = button.dataset.sessionId;
        const count = sessionAnnotationCounts.get(sid) || 0;
        const chips = select(':scope > .chips', button);
        let badge = chips ? select(':scope > .publisherSessionChip', chips) : null;
        if (!count || !chips) {
          badge?.remove();
          continue;
        }
        const textVal = zh
          ? `★ ${count} ${label('nodesWord')}`
          : `★ ${count} ${label(count === 1 ? 'nodeWord' : 'nodesWord')}`;
        if (badge && badge.dataset.count === String(count) && badge.dataset.lang === (zh ? 'zh' : 'en') && !localeChanged) {
          continue;
        }
        if (!badge) {
          badge = makeElement('span', textVal, 'chip publisherSessionChip');
          chips.prepend(badge);
        } else {
          badge.textContent = textVal;
        }
        badge.dataset.count = String(count);
        badge.dataset.lang = zh ? 'zh' : 'en';
      }
    }

    function mountTranslation(article, host, placement) {
      if (placement === 'top') {
        const anchor = select(':scope > .publisherAnnotationDetails', article) || select(':scope > .eventHeader', article);
        if (anchor) {
          if (anchor.nextElementSibling !== host) anchor.after(host);
          return;
        }
        const body = select(':scope > .eventBody', article);
        if (body) {
          if (host.parentElement !== article || host.nextElementSibling !== body) body.before(host);
          return;
        }
      }
      const footerActions = select(':scope > .eventFooterActions', article);
      if (host.parentElement !== article || host.nextElementSibling !== footerActions) article.insertBefore(host, footerActions);
    }

    function renderTranslation(article, key, translation, localeChanged) {
      let host = select(':scope > .publisherTranslation', article);
      if (!translation) {
        host?.remove();
        return;
      }
      const matchesLocale = localeMatchesTag(translation.targetLanguage);
      const isExpandedCard = Boolean(select(':scope > .eventBody', article));
      const placement = isExpandedCard && matchesLocale ? 'top' : 'bottom';
      if (host && host.dataset.key === key && host.dataset.placement === placement && !localeChanged) {
        mountTranslation(article, host, placement);
        return;
      }
      host?.remove();
      host = makeElement('div', '', 'publisherTranslation');
      host.dataset.key = key;
      host.dataset.placement = placement;
      host.addEventListener('click', (event) => event.stopPropagation());
      const shadow = host.attachShadow({ mode: 'open' });
      const katexLink = makeElement('link');
      katexLink.rel = 'stylesheet';
      katexLink.href = katexStylesheetHref;
      const style = makeElement('style', [
        ':host{display:block;min-width:0;max-width:100%}',
        'summary{cursor:pointer;font-weight:600;color:#182024;list-style-position:inside}',
        '.translationCredit,.translationAuthority{font-size:.76rem;color:#5e6a70;margin:.35rem 0}',
        '.translationAuthority{margin-bottom:0}',
        '.translationBody{margin-top:.35rem;color:#182024;font-size:.9rem;line-height:1.55;min-width:0;max-width:100%;overflow-x:auto}',
        '.translationBody p{margin:.35rem 0;overflow-wrap:anywhere}',
        '.translationBody blockquote{margin:.3rem 0;padding-inline-start:.6rem;border-inline-start:2px solid #d7dee2}',
        '.translationBody pre{overflow:auto;padding:.45rem;border-radius:5px;background:rgba(255,255,255,.75)}',
        '.translationBody code{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:.9em}',
        '.translationBody ul,.translationBody ol{margin:.35rem 0;padding-inline-start:1.25rem}',
        '.katex-display,.overlayMathBlock{overflow-x:auto;overflow-y:hidden;margin:.5rem 0}',
        'p{overflow-wrap:anywhere}',
      ].join(' '));
      const detail = makeElement('details');
      const toggleKey = (translatedLocale() ? 'zh' : 'en') + ':' + key;
      const defaultOpen = placement === 'top';
      const open = userToggledTranslations.has(toggleKey) ? userToggledTranslations.get(toggleKey) : defaultOpen;
      let expectedOpen = open ? true : null;
      detail.open = open;
      const summary = makeElement('summary', label('translation') + ' · ' + translation.targetLanguage);
      const provenance = translation.provenance === 'machine'
        ? label('machine') + ' (' + translation.model + ')' : label('human');
      const reviewed = translation.reviewer ? ' · ' + label('review') + ' (' + translation.reviewer + ')' : '';
      const credit = makeElement('p', provenance + reviewed + ' · ' + translation.date, 'translationCredit');
      const rendered = makeElement('div', '', 'translationBody');
      appendMarkdown(rendered, translation.markdown);
      detail.append(summary, credit, rendered, makeElement('p', label('authority'), 'translationAuthority'));
      detail.addEventListener('toggle', () => {
        if (expectedOpen !== null && detail.open === expectedOpen) {
          expectedOpen = null;
          return;
        }
        expectedOpen = null;
        userToggledTranslations.set(toggleKey, detail.open);
      });
      shadow.append(katexLink, style, detail);
      mountTranslation(article, host, placement);
    }

    function renderAnnotationBadge(article, key, entryAnnotations, localeChanged) {
      const header = select(':scope > .eventHeader', article);
      let badge = header && select('.publisherAnnotationBadge', header);
      let details = select(':scope > .publisherAnnotationDetails', article);
      if (details && (details.dataset.key !== key || !header || !entryAnnotations?.length)) {
        details.remove();
        details = null;
      }
      if (!header || !entryAnnotations?.length) {
        article.classList.remove('publisherAnnotatedEvent');
        badge?.remove();
        select(':scope > .eventHeader > .chips.publisherGeneratedChips', article)?.remove();
        return;
      }
      article.classList.add('publisherAnnotatedEvent');
      const primaryItem = resolveItem(key, entryAnnotations);
      const primary = primaryItem?.annotation || entryAnnotations[0];
      if (badge && badge.dataset.key !== key) {
        badge.remove();
        badge = null;
      }

      const isSelected = article.classList.contains('selected');
      if (isSelected && pendingNavKey === key) pendingNavKey = '';
      let open;
      if (userToggledAnnotations.has(key)) {
        open = userToggledAnnotations.get(key);
      } else {
        open = isSelected || pendingNavKey === key;
      }

      if (!details) {
        details = makeElement('div', '', 'publisherAnnotationDetails');
        details.id = 'publisherAnnotationDetails-' + ++disclosureId;
        details.dataset.key = key;
        details.dataset.kind = primary.kind;
        details.attachShadow({ mode: 'open' });
        details.addEventListener('click', (event) => event.stopPropagation());
        header.after(details);
      } else {
        details.dataset.kind = primary.kind;
        if (header.nextElementSibling !== details) header.after(details);
      }

      if (!badge) {
        let chipsContainer = select(':scope > .chips', header);
        if (!chipsContainer) {
          chipsContainer = makeElement('span', '', 'chips publisherGeneratedChips');
          const timeEl = select(':scope > .eventTime', header);
          if (timeEl) timeEl.before(chipsContainer);
          else header.append(chipsContainer);
        }
        badge = makeElement('button', '', 'chip publisherAnnotationBadge');
        badge.type = 'button';
        badge.dataset.key = key;
        badge.addEventListener('click', (event) => {
          event.stopPropagation();
          const curOpen = userToggledAnnotations.has(key)
            ? userToggledAnnotations.get(key)
            : (article.classList.contains('selected') || pendingNavKey === key);
          userToggledAnnotations.set(key, !curOpen);
          renderAnnotationBadge(article, key, entryAnnotations, true);
        });
        chipsContainer.prepend(badge);
      }

      const badgeText = entryAnnotations.length > 1
        ? `★ ${label('calloutPrefix')} (${entryAnnotations.length})`
        : `★ ${label(primary.kind)} · ${label('calloutPrefix')}`;
      if (badge.textContent !== badgeText) badge.textContent = badgeText;
      badge.dataset.kind = primary.kind;
      badge.setAttribute('aria-label', badgeText);
      badge.setAttribute('aria-controls', details.id);
      badge.setAttribute('aria-expanded', String(open));
      details.hidden = !open;

      const curRenderSig = `${translatedLocale() ? 'zh' : 'en'}:${primaryItem?.order || ''}:${activeKind}`;
      if (open && (localeChanged || !details.shadowRoot.childNodes.length || details.dataset.renderSig !== curRenderSig)) {
        details.dataset.renderSig = curRenderSig;
        const container = makeElement('div', '', 'calloutWrap');
        const katexLink = makeElement('link');
        katexLink.rel = 'stylesheet';
        katexLink.href = katexStylesheetHref;
        const style = makeElement('style', [
          ':host{display:block;min-width:0;max-width:100%}',
          '.calloutWrap{display:grid;grid-template-columns:minmax(0,1fr);min-width:0;max-width:100%;gap:.48rem;font-family:inherit;color:#182024;font-size:.86rem;line-height:1.5}',
          '.calloutTop{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:.4rem}',
          '.calloutBadges{display:flex;flex-wrap:wrap;align-items:center;gap:.35rem}',
          '.calloutKicker{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:.73rem;font-weight:700;color:var(--callout-ink,#0e5a4d)}',
          '.calloutKind{display:inline-flex;align-items:center;padding:.08rem .45rem;border-radius:999px;font-size:.72rem;font-weight:700;background:#fff;border:1px solid var(--callout-border,#9fd4c5);color:var(--callout-ink,#0e5a4d)}',
          '.calloutStatus{font-size:.73rem;color:#5e6a70}',
          '.calloutHide{padding:.18rem .5rem;border:1px solid #d7dee2;border-radius:5px;background:#fff;color:#5e6a70;font:inherit;font-size:.73rem;font-weight:600;cursor:pointer}',
          '.calloutHide:hover{border-color:var(--callout-ink,#0e5a4d);color:var(--callout-ink,#0e5a4d)}',
          '.calloutList{margin:0;padding:0;list-style:none;display:grid;grid-template-columns:minmax(0,1fr);min-width:0;max-width:100%;gap:.65rem}',
          '.calloutList>li{min-width:0;max-width:100%}',
          '.calloutItemTitle{display:block;font-size:.94rem;font-weight:700;line-height:1.35;color:#182024;margin-bottom:.25rem}',
          '.calloutBody{min-width:0;max-width:100%;overflow-x:auto;overflow-wrap:anywhere}',
          '.calloutBody p{margin:.28rem 0}',
          '.calloutBody blockquote{margin:.28rem 0;padding-inline-start:.55rem;border-inline-start:2px solid var(--callout-border,#9fd4c5)}',
          '.calloutBody ul,.calloutBody ol{margin:.28rem 0;padding-inline-start:1.25rem}',
          '.calloutBody pre{overflow:auto;padding:.45rem;border-radius:5px;background:rgba(255,255,255,.7)}',
          '.calloutBody code{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:.9em}',
          '.katex-display,.overlayMathBlock{overflow-x:auto;overflow-y:hidden;margin:.5rem 0}',
          '.calloutFoot{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:.45rem;padding-top:.35rem;border-top:1px solid color-mix(in srgb,var(--callout-border,#9fd4c5) 55%,transparent);font-size:.74rem;color:#5e6a70}',
          '.calloutNav{display:inline-flex;gap:.35rem;align-items:center}',
          '.calloutNavLink{display:inline-flex;align-items:center;padding:.18rem .5rem;border:1px solid var(--callout-border,#9fd4c5);border-radius:5px;background:#fff;color:var(--callout-ink,#0e5a4d);font-weight:600;text-decoration:none}',
          '.calloutNavLink:hover{background:var(--callout-bg,#e7f4f0)}',
          '.calloutNavLink[aria-disabled="true"]{opacity:.45;pointer-events:none;border-color:#d7dee2;color:#5e6a70}',
        ].join(' '));

        const topBar = makeElement('div', '', 'calloutTop');
        const badges = makeElement('div', '', 'calloutBadges');
        const kickerText = primaryItem
          ? `${label('calloutPrefix')} #${primaryItem.order} / ${items.length}`
          : label('calloutPrefix');
        badges.append(makeElement('span', kickerText, 'calloutKicker'));
        if (entryAnnotations.length === 1) {
          badges.append(makeElement('span', label(primary.kind), 'calloutKind'));
          badges.append(makeElement('span', label(primary.status), 'calloutStatus'));
        }
        const hideBtn = makeElement('button', label('collapse'), 'calloutHide');
        hideBtn.type = 'button';
        hideBtn.addEventListener('click', (event) => {
          event.stopPropagation();
          userToggledAnnotations.set(key, false);
          renderAnnotationBadge(article, key, entryAnnotations, false);
        });
        topBar.append(badges, hideBtn);

        const list = makeElement('ol', '', 'calloutList');
        for (const ann of entryAnnotations) {
          const li = makeElement('li');
          if (entryAnnotations.length > 1) {
            li.append(makeElement('span', label(ann.kind) + ' · ' + label(ann.status), 'calloutKind'));
          }
          li.append(makeElement('strong', localized(ann.title), 'calloutItemTitle'));
          const bodyDiv = makeElement('div', '', 'calloutBody');
          appendMarkdown(bodyDiv, localized(ann.markdown));
          li.append(bodyDiv);
          list.append(li);
        }

        const foot = makeElement('div', '', 'calloutFoot');
        foot.append(makeElement('span', `${primary.author} · ${primary.date} · ${label('provenance')}`));
        if (primaryItem) {
          const { prev, next } = stepNeighbors(primaryItem);
          const nav = makeElement('span', '', 'calloutNav');
          const makeQuick = (neighbor, txt) => {
            if (!neighbor) {
              const sp = makeElement('span', txt, 'calloutNavLink');
              sp.setAttribute('aria-disabled', 'true');
              return sp;
            }
            const a = makeElement('a', txt, 'calloutNavLink');
            a.href = neighbor.annotation.permalink;
            a.title = localized(neighbor.annotation.title);
            a.addEventListener('click', (ev) => navigateToItem(neighbor, ev));
            return a;
          };
          nav.append(makeQuick(prev, label('prevNode')), makeQuick(next, label('nextNode')));
          foot.append(nav);
        }

        container.append(topBar, list, foot);
        details.shadowRoot.replaceChildren(katexLink, style, container);
      } else if (!open && details.shadowRoot.childNodes.length) {
        details.shadowRoot.replaceChildren();
        delete details.dataset.renderSig;
      }
    }

    let lastLocale = '';
    function renderTrajectoryCards(sessionId) {
      for (const button of timeline.querySelectorAll('button.trajectoryEvent[data-event-id]')) {
        const key = eventKey({ sessionId, eventId: button.dataset.eventId });
        const entry = byEvent.get(key);
        const typeEl = select(':scope > .trajectoryEventType', button);
        let trajBadge = typeEl ? select(':scope > .publisherTrajectoryBadge', typeEl) : null;
        if (entry?.annotations?.length && typeEl) {
          button.classList.add('publisherAnnotatedTrajectory');
          const primary = resolveItem(key, entry.annotations)?.annotation || entry.annotations[0];
          const badgeTitle = localized(primary.title);
          if (!trajBadge) {
            trajBadge = makeElement('span', '★', 'publisherTrajectoryBadge');
            trajBadge.setAttribute('aria-hidden', 'true');
            typeEl.append(trajBadge);
          }
          trajBadge.dataset.kind = primary.kind;
          if (trajBadge.title !== badgeTitle) trajBadge.title = badgeTitle;
        } else {
          button.classList.remove('publisherAnnotatedTrajectory');
          trajBadge?.remove();
        }
        const previewEl = select(':scope > .trajectoryEventPreview', button);
        if (previewEl) {
          const snippet = entry?.translation && localeMatchesTag(entry.translation.targetLanguage)
            ? compactTranslationSnippet(entry.translation.text)
            : '';
          if (snippet) {
            if (previewEl.dataset.originalPreview === undefined) {
              previewEl.dataset.originalPreview = previewEl.textContent;
            }
            if (button.dataset.originalAriaLabel === undefined) {
              button.dataset.originalAriaLabel = button.getAttribute('aria-label') || '';
            }
            if (previewEl.textContent !== snippet) previewEl.textContent = snippet;
            const previewTitle = label('translation') + ' · ' + entry.translation.targetLanguage;
            if (previewEl.title !== previewTitle) previewEl.title = previewTitle;
            const typeLabel = typeEl
              ? [...typeEl.childNodes].filter((node) => node.nodeType === Node.TEXT_NODE)
                .map((node) => node.textContent).join('').trim()
              : '';
            const statusLabel = select(':scope > .trajectoryEventStatus', button)?.textContent?.trim() || '';
            const translatedAriaLabel = [typeLabel, snippet, statusLabel].filter(Boolean).join(', ');
            if (translatedAriaLabel && button.getAttribute('aria-label') !== translatedAriaLabel) {
              button.setAttribute('aria-label', translatedAriaLabel);
            }
            previewEl.dataset.publisherTranslated = 'true';
          } else if (previewEl.dataset.publisherTranslated === 'true') {
            previewEl.textContent = previewEl.dataset.originalPreview ?? '';
            previewEl.removeAttribute('title');
            if (button.dataset.originalAriaLabel !== undefined) {
              if (button.dataset.originalAriaLabel) button.setAttribute('aria-label', button.dataset.originalAriaLabel);
              else button.removeAttribute('aria-label');
              delete button.dataset.originalAriaLabel;
            }
            delete previewEl.dataset.publisherTranslated;
          }
        }
      }
    }

    function renderCards(sessionId, localeChanged) {
      for (const article of timeline.querySelectorAll('article[data-event-id]')) {
        const key = eventKey({ sessionId, eventId: article.dataset.eventId });
        const entry = byEvent.get(key);
        renderAnnotationBadge(article, key, entry?.annotations, localeChanged);
        renderTranslation(article, key, entry?.translation, localeChanged);
      }
      if (document.body.dataset.mainPresentation === 'trajectory') renderTrajectoryCards(sessionId);
    }

    function renderSearch(sessionId, project, localeChanged) {
      const query = searchInput.value.trim();
      const layer = layerSelect.value;
      const kind = select('#searchKindSelect').value;
      const status = select('#searchStatusSelect').value;
      const file = normalizedPath(select('#searchFileInput').value);
      const identity = JSON.stringify([translatedLocale(), toggle.checked, query, project, sessionId, layer, kind, status, file, resultLimit]);
      if (!localeChanged && previousSearch === identity) return;
      previousSearch = identity;
      toggleLabel.textContent = label('include');
      results.hidden = !toggle.checked || !query || (!project && !sessionId);
      if (results.hidden) return;
      const targetBefore = project ? sessionList : (trailBar || timeline);
      if (results.nextElementSibling !== targetBefore) targetBefore.before(results);
      const pattern = query.split(/\s+/u).map((term) => term.replace(/[.*+?^$}{()|[\]\\]/gu, '\\$&')).join('\\s+');
      const matcher = new RegExp(pattern, 'iu');
      const matches = translationMatches.flatMap((item) => {
        if (item.layer !== layer || (!project && item.sessionId !== sessionId)
          || (kind && ![item.kind, item.subtype].includes(kind)) || (status && item.status !== status)
          || (file && !(project && item.projectFiles || item.files).some((value) => normalizedPath(value).includes(file)))) return [];
        const hit = matcher.exec(item.translation.text);
        if (!hit) return [];
        return [{ item, excerpt: matchExcerpt(item.translation.text, hit) }];
      });
      resultTitle.textContent = label('results') + ' (' + matches.length + ')';
      resultList.replaceChildren(...matches.slice(0, resultLimit).map(({ item, excerpt }) => {
        const li = makeElement('li', '', 'publisherAnnotation');
        const destination = makeElement('a', sessionTitleFor(item.sessionId, item.sessionTitle), 'publisherAnnotationLink');
        destination.href = item.permalink;
        li.append(destination, makeElement('p', excerpt, 'publisherOverlayMeta'));
        return li;
      }));
      resultEmpty.textContent = label('noResults');
      resultEmpty.hidden = matches.length > 0;
      moreResults.textContent = label('more');
      moreResults.hidden = matches.length <= resultLimit;
    }

    const observer = new MutationObserver(schedule);
    function observeAll() {
      observer.observe(timeline, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'aria-current'] });
      observer.observe(sessionList, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-current'] });
      observer.observe(document.documentElement, { attributes: true, attributeFilter: ['lang'] });
      observer.observe(document.body, { attributes: true, attributeFilter: ['data-search-scope', 'data-main-presentation'] });
      for (const button of document.querySelectorAll('[data-search-scope]')) {
        observer.observe(button, { attributes: true, attributeFilter: ['aria-pressed'] });
      }
    }

    function refresh() {
      pendingRender = false;
      observer.disconnect();
      try {
        const localeChanged = lastLocale !== document.documentElement.lang;
        lastLocale = document.documentElement.lang;
        const sessionId = activeSession();
        const selectedEventId = selectedTimelineEventId();
        const selectedKey = sessionId && selectedEventId ? eventKey({ sessionId, eventId: selectedEventId }) : '';
        const project = document.body.dataset.searchScope === 'project'
          || Boolean(select('[data-search-scope="project"][aria-pressed="true"]'));

        if (localeChanged) {
          const note = coverageNoteText();
          languageNote.hidden = !note;
          if (languageNote.textContent !== note) languageNote.textContent = note;
          sessionLanguageNote.hidden = !note;
          if (sessionLanguageNote.textContent !== note) sessionLanguageNote.textContent = note;
          if (!userToggledSearch) {
            toggle.checked = translationMatches.some((item) => localeMatchesTag(item.translation.targetLanguage));
          }
        }

        renderTabs(project);
        renderSessionBadges(localeChanged);
        renderPanel(selectedKey, localeChanged);
        renderTrailBar(sessionId, selectedEventId, localeChanged);
        renderCards(sessionId, localeChanged);
        renderSearch(sessionId, project, localeChanged);
      } finally {
        observeAll();
      }
    }

    function schedule() {
      if (pendingRender) return;
      pendingRender = true;
      requestAnimationFrame(refresh);
    }

    toggle.addEventListener('change', () => {
      userToggledSearch = true;
      schedule();
    });
    moreAnnotations.addEventListener('click', () => { annotationLimit += 30; schedule(); });
    moreResults.addEventListener('click', () => { resultLimit += 30; schedule(); });
    for (const event of ['input', 'change', 'click']) document.addEventListener(event, schedule);
    addEventListener('hashchange', schedule);
    refresh();
  }

  loading.then(connect).catch(showNotice);
})();
