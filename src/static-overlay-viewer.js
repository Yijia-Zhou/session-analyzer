'use strict';

(() => {
  const viewer = globalThis.sessionAnalyzer;
  if (!viewer) return;
  const select = (selector, root = document) => root.querySelector(selector);
  const base = new URL('.', document.baseURI);
  const kinds = {
    'turning-point': ['Turning point', '转折点'],
    'dead-end': ['Dead end', '无效尝试'],
    verification: ['Verification', '验证'],
    retraction: ['Retraction', '撤回'],
  };
  const labels = {
    annotations: ['Publisher annotations', '发布方注释'],
    annotation: ['Annotation', '注释'],
    annotationKind: ['Annotation kind', '注释类型'],
    allKinds: ['All annotation kinds', '全部注释类型'],
    noAnnotations: ['No matching publisher annotations', '没有符合条件的发布方注释'],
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
  };
  const supportedTags = new Set(['a', 'blockquote', 'br', 'code', 'em', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
    'hr', 'li', 'ol', 'p', 'pre', 's', 'strong', 'table', 'tbody', 'td', 'th', 'thead', 'tr', 'ul']);
  const translatedLocale = () => document.documentElement.lang === 'zh-CN';
  const label = (id) => (labels[id] || kinds[id])?.[Number(translatedLocale())] || '';
  const localized = (message) => message[translatedLocale() ? 'zh' : 'en'];
  const eventKey = ({ sessionId, eventId }) => JSON.stringify([sessionId, eventId]);
  const text = (value) => typeof value === 'string';
  const location = (value) => value && text(value.sessionId) && text(value.eventId)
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
        if (node.children !== undefined) pending.push(node.children);
      }
    }
    return true;
  }

  const normalizedPath = (value) => String(value || '').replace(/\\/gu, '/').toLowerCase();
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

  async function load() {
    const config = await get('static-config.json');
    need(config.capabilities?.overlay === true && /^[a-f0-9]{64}$/u.test(config.dataVersion)
      && config.overlay === 'overlay/index.json');
    const index = await get('data/' + config.dataVersion + '/' + config.overlay);
    need(index.schemaVersion === 1 && index.dataVersion === config.dataVersion);
    const [annotations, translations] = await Promise.all([
      fetchShards(config.dataVersion, index.annotationPaths, 'annotations'),
      fetchShards(config.dataVersion, index.translationPaths, 'translations'),
    ]);
    const byEvent = new Map();
    const translationMatches = [];
    function entry(occurrence) {
      const key = eventKey(occurrence);
      if (!byEvent.has(key)) byEvent.set(key, { annotations: [] });
      return byEvent.get(key);
    }
    for (const annotation of annotations) {
      need(location(annotation) && Object.hasOwn(kinds, annotation.kind) && bilingual(annotation.title) && bilingual(annotation.note)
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
        need(location(occurrence) && Array.isArray(occurrence.files)
          && (occurrence.projectFiles === undefined || Array.isArray(occurrence.projectFiles)));
        const attached = entry(occurrence);
        need(!attached.translation);
        attached.translation = shared;
        translationMatches.push({ ...occurrence, translation: shared });
      }
    }
    return { annotations, byEvent, translationMatches };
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

  function annotationCard(annotation, linked = true) {
    const row = makeElement('li', '', 'publisherAnnotation');
    const title = makeElement(linked ? 'a' : 'strong', localized(annotation.title));
    if (linked) title.href = annotation.permalink;
    row.append(title,
      makeElement('p', [label(annotation.kind), annotation.sessionTitle || annotation.sessionId, label(annotation.status)].join(' · '), 'publisherOverlayMeta'));
    const note = makeElement('div', '', 'publisherOverlayMarkdown');
    appendMarkdown(note, localized(annotation.markdown));
    row.append(note,
      makeElement('p', label('author') + ': ' + annotation.author + ' · ' + label('date') + ': ' + annotation.date, 'publisherOverlayMeta'));
    return row;
  }

  function showNotice() {
    const notice = makeElement('p', label('unavailable'), 'publisherOverlayNotice notice warning');
    notice.setAttribute('role', 'status');
    select('#sourceDiagnostics').after(notice);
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
    return (start > 0 ? '…' : '') + source.slice(start, end).trim() + (end < source.length ? '…' : '');
  }

  function connect({ annotations, byEvent, translationMatches }) {
    const panel = makeElement('details', '', 'publisherOverlayPanel');
    const heading = makeElement('summary');
    const filterLabel = makeElement('label');
    const filterText = makeElement('span');
    const filter = makeElement('select');
    filter.id = 'publisherAnnotationFilter';
    filterLabel.append(filterText, filter);
    const annotationList = makeElement('ol', '', 'publisherOverlayList');
    const noAnnotations = makeElement('p');
    const moreAnnotations = makeElement('button');
    moreAnnotations.type = 'button';
    moreAnnotations.className = 'smallBtn';
    panel.append(heading, filterLabel, annotationList, noAnnotations, moreAnnotations);
    sessionList.before(panel);

    const toggleRow = makeElement('label', '', 'publisherTranslationToggle');
    const toggle = makeElement('input');
    toggle.id = 'publisherTranslationSearch';
    toggle.type = 'checkbox';
    const toggleLabel = makeElement('span');
    toggleRow.append(toggle, toggleLabel);
    select('#searchResultsSection').before(toggleRow);

    const results = makeElement('section', '', 'publisherOverlayResults');
    const resultTitle = makeElement('h3');
    const resultList = makeElement('ol', '', 'publisherOverlayList');
    const resultEmpty = makeElement('p');
    const moreResults = makeElement('button');
    moreResults.type = 'button';
    moreResults.className = 'smallBtn';
    results.append(resultTitle, resultList, resultEmpty, moreResults);
    results.hidden = true;
    timeline.before(results);

    let annotationLimit = 30;
    let resultLimit = 30;
    let previousSearch = '';
    let pendingRender = false;
    const expanded = new Set();
    const openAnnotations = new Set();
    let disclosureId = 0;

    function renderAnnotations() {
      const activeKind = filter.value;
      heading.textContent = label('annotations') + ' (' + annotations.length + ')';
      filterText.textContent = label('annotationKind');
      filter.replaceChildren(...['', ...Object.keys(kinds)].map((kind) => {
        const option = makeElement('option', label(kind || 'allKinds'));
        option.value = kind;
        return option;
      }));
      filter.value = activeKind;
      const matches = annotations.filter((annotation) => !activeKind || annotation.kind === activeKind);
      annotationList.replaceChildren(...matches.slice(0, annotationLimit).map((annotation) => annotationCard(annotation)));
      noAnnotations.textContent = label('noAnnotations');
      noAnnotations.hidden = matches.length > 0;
      moreAnnotations.textContent = label('more');
      moreAnnotations.hidden = matches.length <= annotationLimit;
    }

    function renderTranslation(article, key, translation, localeChanged) {
      // Keep publisher text outside the analyzer's original-text highlighter.
      let host = select(':scope > .publisherTranslation', article);
      if (!translation) {
        host?.remove();
        return;
      }
      const body = select(':scope > .eventFooterActions', article);
      if (host && host.dataset.key === key && !localeChanged) return;
      host?.remove();
      host = makeElement('div', '', 'publisherTranslation');
      host.dataset.key = key;
      // The timeline delegates clicks on its cards to event inspection.
      host.addEventListener('click', (event) => event.stopPropagation());
      const shadow = host.attachShadow({ mode: 'open' });
      const style = makeElement('style', 'summary{cursor:pointer;font-weight:600} pre{overflow:auto} p{overflow-wrap:anywhere}');
      const detail = makeElement('details');
      detail.open = expanded.has(key);
      const summary = makeElement('summary', label('translation') + ' · ' + translation.targetLanguage);
      const provenance = translation.provenance === 'machine'
        ? label('machine') + ' (' + translation.model + ')' : label('human');
      const reviewed = translation.reviewer ? ' · ' + label('review') + ' (' + translation.reviewer + ')' : '';
      const credit = makeElement('p', provenance + reviewed + ' · ' + translation.date);
      const rendered = makeElement('div');
      appendMarkdown(rendered, translation.markdown);
      detail.append(summary, credit, rendered, makeElement('p', label('authority')));
      detail.addEventListener('toggle', () => {
        if (detail.open) expanded.add(key);
        else expanded.delete(key);
      });
      shadow.append(style, detail);
      article.insertBefore(host, body);
    }

    function activeSession() {
      return select('[aria-current="true"][data-session-id]', sessionList)?.dataset.sessionId || '';
    }

    function renderAnnotationBadge(article, key, annotations, localeChanged) {
      const header = select(':scope > .eventHeader', article);
      let badge = header && select('.publisherAnnotationBadge', header);
      let details = select(':scope > .publisherAnnotationDetails', article);
      if (details && (details.dataset.key !== key || !header || !annotations?.length)) {
        details.remove();
        details = null;
      }
      if (!header || !annotations?.length) {
        badge?.remove();
        return;
      }
      if (badge && badge.dataset.key !== key) {
        badge.remove();
        badge = null;
      }
      if (!details) {
        details = makeElement('div', '', 'publisherAnnotationDetails');
        details.id = 'publisherAnnotationDetails-' + ++disclosureId;
        details.dataset.key = key;
        details.attachShadow({ mode: 'open' });
        details.addEventListener('click', (event) => event.stopPropagation());
        article.insertBefore(details, select(':scope > .publisherTranslation, :scope > .eventFooterActions', article));
      }
      if (!badge) {
        badge = makeElement('button', '', 'chip publisherAnnotationBadge');
        badge.type = 'button';
        badge.dataset.key = key;
        badge.addEventListener('click', (event) => {
          event.stopPropagation();
          if (openAnnotations.has(key)) openAnnotations.delete(key);
          else openAnnotations.add(key);
          renderAnnotationBadge(article, key, annotations, false);
        });
        header.append(badge);
      }
      const caption = label('annotation') + ' (' + annotations.length + ')';
      badge.setAttribute('aria-label', caption);
      badge.setAttribute('aria-controls', details.id);
      const open = openAnnotations.has(key);
      badge.setAttribute('aria-expanded', String(open));
      details.hidden = !open;
      if (open && (localeChanged || !details.shadowRoot.childNodes.length)) {
        const list = makeElement('ol');
        list.append(...annotations.map((annotation) => annotationCard(annotation, false)));
        details.shadowRoot.replaceChildren(
          makeElement('style', 'ol{margin:0;padding-inline-start:1.3rem} li+li{margin-block-start:.6rem} p{margin:.2rem 0} pre{overflow:auto}'),
          list,
        );
      } else if (!open && details.shadowRoot.childNodes.length) {
        details.shadowRoot.replaceChildren();
      }
    }

    let lastLocale = '';
    function renderCards(sessionId, localeChanged) {
      for (const article of timeline.querySelectorAll('article[data-event-id]')) {
        const key = eventKey({ sessionId, eventId: article.dataset.eventId });
        const entry = byEvent.get(key);
        renderAnnotationBadge(article, key, entry?.annotations, localeChanged);
        renderTranslation(article, key, entry?.translation, localeChanged);
      }
    }

    function renderSearch(sessionId, localeChanged) {
      const query = searchInput.value.trim();
      const project = Boolean(select('[data-search-scope="project"][aria-pressed="true"]'));
      const layer = layerSelect.value;
      const kind = select('#searchKindSelect').value;
      const status = select('#searchStatusSelect').value;
      const file = normalizedPath(select('#searchFileInput').value);
      const identity = JSON.stringify([toggle.checked, query, project, sessionId, layer, kind, status, file, resultLimit]);
      if (!localeChanged && previousSearch === identity) return;
      previousSearch = identity;
      toggleLabel.textContent = label('include');
      results.hidden = !toggle.checked || !query || (!project && !sessionId);
      if (results.hidden) return;
      // Project search presents the Sessions pane on narrow displays.
      const activeList = project ? panel : timeline;
      if (results.nextElementSibling !== activeList) activeList.before(results);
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
        const li = makeElement('li');
        const destination = makeElement('a', item.sessionTitle || item.sessionId);
        destination.href = item.permalink;
        li.append(destination, makeElement('p', excerpt));
        return li;
      }));
      resultEmpty.textContent = label('noResults');
      resultEmpty.hidden = matches.length > 0;
      moreResults.textContent = label('more');
      moreResults.hidden = matches.length <= resultLimit;
    }

    function refresh() {
      pendingRender = false;
      const localeChanged = lastLocale !== document.documentElement.lang;
      lastLocale = document.documentElement.lang;
      const sessionId = activeSession();
      if (localeChanged) renderAnnotations();
      renderCards(sessionId, localeChanged);
      renderSearch(sessionId, localeChanged);
    }

    function schedule() {
      if (pendingRender) return;
      pendingRender = true;
      requestAnimationFrame(refresh);
    }

    filter.addEventListener('change', () => { annotationLimit = 30; renderAnnotations(); });
    moreAnnotations.addEventListener('click', () => { annotationLimit += 30; renderAnnotations(); });
    moreResults.addEventListener('click', () => { resultLimit += 30; schedule(); });
    for (const event of ['input', 'change', 'click']) document.addEventListener(event, schedule);
    addEventListener('hashchange', schedule);
    const observer = new MutationObserver(schedule);
    for (const node of [timeline, sessionList]) {
      observer.observe(node, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-current'] });
    }
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['lang'] });
    for (const button of document.querySelectorAll('[data-search-scope]')) {
      observer.observe(button, { attributes: true, attributeFilter: ['aria-pressed'] });
    }
    refresh();
  }

  loading.then(connect).catch(showNotice);
})();
