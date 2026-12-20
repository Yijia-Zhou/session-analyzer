'use strict';

const katex = require('katex');
const { KATEX_BASE_OPTIONS, MAX_MATH_LENGTH } = require('../shared/transcript-math');

function renderInto(parent, node) {
  const isBlock = node?.tag === 'math-block';
  const el = document.createElement(isBlock ? 'div' : 'span');
  el.className = isBlock ? 'overlayMathBlock' : 'overlayMathInline';
  const source = typeof node?.tex === 'string' ? node.tex : '';
  const raw = typeof node?.raw === 'string' ? node.raw : source;
  if (!source.trim() || source.length > MAX_MATH_LENGTH) {
    el.textContent = raw;
  } else {
    try {
      katex.render(source, el, {
        ...KATEX_BASE_OPTIONS,
        displayMode: isBlock || Boolean(node?.displayMode),
      });
    } catch {
      el.textContent = raw;
    }
  }
  parent.append(el);
  return el;
}

globalThis.sessionAnalyzerOverlayMath = Object.freeze({ renderInto });
