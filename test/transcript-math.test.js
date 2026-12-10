'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createTranscriptMarkdownRenderer } = require('../src/shared/transcript-markdown');
const { codexMarkdownRenderer } = require('../src/shared/codex-markdown');
const { buildEventDetail } = require('../src/codex');
const { buildClaudeEventDetail } = require('../src/claude-detail');
const { renderMarkdownToHtml } = require('../src/deepseek-harness');
const { withMarkdownSource } = require('../src/shared/logical-detail-sanitizer');
const { historyMessageSource } = require('../src/history-presentation');
const { createPublisherOverlayFixture } = require('./helpers/publisher-overlay-fixture');
const { exportStaticSite } = require('../src/static-export');
const highlighter = require('../src/browser/highlight');

function messageHtml(builder, text) {
  const raw = {
    rawId: 'math-raw',
    recordType: 'response_item',
    payloadType: 'message',
    messageText: text,
    parsed: { payload: { type: 'message', role: 'assistant' } },
  };
  const event = {
    id: 'math-event',
    kind: 'assistant_message',
    layer: 'main',
    rawRefs: [{ rawId: raw.rawId }],
  };
  const detail = builder({ rawEvents: [raw], logicalEvents: [event] }, event.id, event.layer);
  return {
    event,
    detail,
    html: detail.timelineSections.find((section) => section.type === 'markdown').html,
  };
}

test('renders LaTeX delimiters across shared, Codex, Claude, and DeepSeek renderers', () => {
  const sample = [
    'Inline paren \\(x_1 + x_2\\) and inline dollar $S(\\psi) \\ge V_5$.',
    '',
    'Inline bracket \\[a^2 + b^2 = c^2\\] and inline double $$\\alpha + \\beta$$.',
    '',
    '$$',
    '\\sum_{k=1}^{n} k = \\frac{n(n+1)}{2}',
    '$$',
    '',
    '\\[',
    'Q_s = r_s F_c\'\' + 2F_c\'',
    '\\]',
  ].join('\n');

  const sharedHtml = createTranscriptMarkdownRenderer().render(sample);
  const codexHtml = messageHtml(buildEventDetail, sample).html;
  const claudeHtml = messageHtml(buildClaudeEventDetail, sample).html;
  const deepseekHtml = renderMarkdownToHtml(sample);

  for (const html of [sharedHtml, codexHtml, claudeHtml, deepseekHtml]) {
    assert.equal((html.match(/class="katex"/gu) || []).length, 6);
    assert.equal((html.match(/class="katex-display"/gu) || []).length, 4);
    assert.doesNotMatch(html, /<em>/u, 'subscripts inside math must not become markdown emphasis');
    assert.match(html, /encoding="application\/x-tex">x_1 \+ x_2<\/annotation>/u);
    assert.match(html, /encoding="application\/x-tex">\\sum_\{k=1\}\^\{n\}/u);
  }
});

test('supports CJK-adjacent math, hyphenated math, blockquotes, lists, and multi-line inline math', () => {
  const md = createTranscriptMarkdownRenderer({ breaks: true });
  const cjk = md.render('满足$S(\\rho) \\ge V_5$时，结论\\(x_0 = 0\\)成立；见$d$-dimensional与\\(\\alpha\\\\ + \\beta\\)结果。');
  assert.equal((cjk.match(/class="katex"/gu) || []).length, 4);
  assert.doesNotMatch(cjk, /<em>/u);

  const quoted = md.render(['> $$', '> x_1 + x_2', '> $$', '', '- item', '', '  \\[', '  a + b', '  \\]'].join('\n'));
  assert.equal((quoted.match(/class="katex-display"/gu) || []).length, 2);
  assert.match(quoted, /<blockquote>[\s\S]*class="katex-display"/u);
  assert.match(quoted, /<li>[\s\S]*class="katex-display"/u);

  const multilineInline = md.render('See \\(x_1 +\nx_2\\) and $$y_1 +\ny_2$$ inside one paragraph.');
  assert.equal((multilineInline.match(/class="katex"/gu) || []).length, 2);

  const multiInlineDisplay = md.render('\\[x = 1\\] and \\[y = 2\\]');
  assert.equal((multiInlineDisplay.match(/class="katex-display"/gu) || []).length, 2);
});

test('guards currency, shell variables, escaped delimiters, code spans, and unclosed blocks against false positives', () => {
  const md = createTranscriptMarkdownRenderer({ breaks: true });
  const plainCases = [
    'Costs $5 and $10.',
    'Price is between $10 and $20.',
    'Range is $5-$10.',
    'Compare ($5, $10) and ($5)/($10).',
    'Env vars: $HOME, $PATH, $env:PATH, echo $a $b, $HOME/$USER, $a+$b.',
    'Joined foo$bar$baz and pid $$.',
    'Set $HOME\npath=$PATH',
    'Escaped \\$x\\$, \\\\(x\\\\), \\\\[x\\\\].',
    'Code `$x_1$`, `\\(x_2\\)`, `\\[x_3\\]`, `$$x_4$$`.',
    '```tex\n$$x_1 + x_2$$\n\\(y\\)\n```',
    '    $$indented_code$$',
    '$$\nx + y without closing fence\nnext line still renders',
  ];

  for (const input of plainCases) {
    const html = md.render(input);
    assert.doesNotMatch(html, /class="katex/u, `Expected no KaTeX output for: ${input}\nGot: ${html}`);
  }

  assert.match(md.render('$$\nx + y\nstill here'), /next|still here/u);
});

test('markdownSource readback stays exact and overlay preserves raw TeX without emphasis mangling', async (t) => {
  const text = 'Check $x_1 + x_2$ and \\(a_1 + b_2\\).';
  const detail = {
    timelineSections: [withMarkdownSource({ type: 'markdown', purpose: 'content', html: codexMarkdownRenderer().render(text) }, text)],
    inspectorSections: [],
  };
  assert.equal(historyMessageSource({ layer: 'main', kind: 'user_message' }, detail), text);

  const fixture = await createPublisherOverlayFixture(t);
  const mathNote = 'Check $x_1 + x_2$, \\(y_1 + y_2\\), and $$\\sum_{i=1}^n z_i$$.';
  await fixture.writeOverlay({
    annotations: [{
      ...fixture.annotations[0],
      note: { en: mathNote, zh: mathNote },
    }],
  });
  const out = `${fixture.directory}/site`;
  await exportStaticSite({ ...fixture.options, overlay: fixture.overlay, out });
  const fs = require('node:fs/promises');
  const readJson = async (rel) => JSON.parse(await fs.readFile(`${out}/${rel}`, 'utf8'));
  const cfg = await readJson('static-config.json');
  const manifest = await readJson(`data/${cfg.dataVersion}/${cfg.overlay}`);
  const shard = await readJson(`data/${cfg.dataVersion}/${manifest.annotationPaths[0]}`);
  const serialized = JSON.stringify(shard[0].markdown.en);
  assert.doesNotMatch(serialized, /"tag":"em"/u);
  assert.ok(serialized.includes('$x_1 + x_2$'));
  assert.ok(serialized.includes('\\\\(y_1 + y_2\\\\)'));
  assert.ok(serialized.includes('$$\\\\sum_{i=1}^n z_i$$'));
});

test('search highlighter never wraps text nodes inside .katex containers', () => {
  const textNode = {
    nodeValue: 'alpha',
    parentElement: {
      closest(selector) {
        return selector.split(',').some((part) => part.trim() === '.katex') ? {} : null;
      },
    },
  };
  const rootNode = { ownerDocument: {} };
  const fakeWalkerDoc = {
    createTreeWalker(_root, _whatToShow, filter) {
      const result = filter.acceptNode(textNode);
      return {
        called: false,
        nextNode() {
          if (this.called) return false;
          this.called = true;
          return result === 1;
        },
        get currentNode() { return textNode; },
      };
    },
  };
  const origNodeFilter = globalThis.NodeFilter;
  globalThis.NodeFilter = { SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 2 };
  try {
    const marks = highlighter.apply({ ownerDocument: fakeWalkerDoc }, ['alpha']);
    assert.deepEqual(marks, []);
  } finally {
    if (origNodeFilter === undefined) delete globalThis.NodeFilter;
    else globalThis.NodeFilter = origNodeFilter;
  }
});
