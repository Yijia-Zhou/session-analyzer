'use strict';

const katex = require('katex');

const MAX_MATH_LENGTH = 8192;
const KATEX_BASE_OPTIONS = Object.freeze({
  output: 'htmlAndMathml',
  throwOnError: false,
  strict: 'ignore',
  trust: false,
  maxSize: 100,
  maxExpand: 1000,
});

function precededByOddBackslashes(text, index) {
  let count = 0;
  for (let i = index - 1; i >= 0 && text.charCodeAt(i) === 0x5c; i -= 1) count += 1;
  return count % 2 === 1;
}

function hasBlankLine(text) {
  return /\r?\n[ \t]*\r?\n/u.test(text);
}

function renderMath(tex, displayMode, raw, escapeHtml) {
  const source = String(tex || '');
  const fallback = escapeHtml(String(raw ?? source));
  if (!source.trim() || source.length > MAX_MATH_LENGTH) return fallback;
  try {
    return katex.renderToString(source, { ...KATEX_BASE_OPTIONS, displayMode: Boolean(displayMode) });
  } catch {
    return fallback;
  }
}

function findClosingInlineDelimiter(src, start, max, open, close) {
  let pos = start;
  while (pos < max) {
    const ch = src.charCodeAt(pos);
    if (open === '\\(' || open === '\\[') {
      if (ch === 0x5c) { // '\'
        if (pos + 1 >= max) return -1;
        const next = src.charCodeAt(pos + 1);
        if (next === close.charCodeAt(1)) {
          const content = src.slice(start, pos);
          if (hasBlankLine(content)) return -1;
          return pos;
        }
        if (next === 0x5c) {
          pos += 2;
          continue;
        }
        if (next === 0x0a || next === 0x0d) {
          pos += 1;
          continue;
        }
        pos += 2;
        continue;
      }
      pos += 1;
      continue;
    }

    if (open === '$$') {
      if (ch === 0x24 && src.charCodeAt(pos + 1) === 0x24 && !precededByOddBackslashes(src, pos)
          && src.charCodeAt(pos + 2) !== 0x24) {
        const content = src.slice(start, pos);
        if (hasBlankLine(content)) return -1;
        return pos;
      }
      pos += 1;
      continue;
    }

    // Inline single-$: same line only, skip escaped '\$', respect boundary guards.
    if (ch === 0x0a || ch === 0x0d) return -1;
    if (ch === 0x5c) {
      if (pos + 1 >= max) return -1;
      const next = src.charCodeAt(pos + 1);
      if (next === 0x0a || next === 0x0d) return -1;
      pos += 2;
      continue;
    }
    if (ch === 0x24) {
      const prevChar = pos > 0 ? src[pos - 1] : '';
      const nextChar = pos + 1 < max ? src[pos + 1] : '';
      if (/\s/u.test(prevChar)) return -1;
      if (/[A-Za-z0-9$]/u.test(nextChar)) return -1;
      return pos;
    }
    pos += 1;
  }
  return -1;
}

function matchBlockClosingSuffix(trimmed, close) {
  if (!trimmed.endsWith(close)) return false;
  if (close === '\\]') {
    return !precededByOddBackslashes(trimmed, trimmed.length - 2);
  }
  // Closing '$$': reject odd backslashes before '$$' and '$$$'.
  const beforeClose = trimmed.length - 2;
  if (beforeClose > 0 && trimmed.charCodeAt(beforeClose - 1) === 0x24) return false;
  return !precededByOddBackslashes(trimmed, beforeClose);
}

function mathBlock(state, startLine, endLine, silent) {
  if (state.sCount[startLine] - state.blkIndent >= 4) return false;
  const lineStart = state.bMarks[startLine] + state.tShift[startLine];
  const lineMax = state.eMarks[startLine];
  const line = state.src.slice(lineStart, lineMax);

  let open = '';
  let close = '';
  if (line.startsWith('$$') && line[2] !== '$') {
    open = '$$';
    close = '$$';
  } else if (line.startsWith('\\[')) {
    open = '\\[';
    close = '\\]';
  } else {
    return false;
  }

  const trimmed = line.replace(/[ \t]+$/u, '');
  const afterOpen = line.slice(open.length);
  const inlineClosePos = findClosingInlineDelimiter(line, open.length, trimmed.length, open, close);
  if (inlineClosePos !== -1) {
    // Only take single-line block if the first unescaped closer ends the trimmed line.
    if (inlineClosePos + close.length !== trimmed.length) return false;
    const body = line.slice(open.length, inlineClosePos);
    if (!body.trim()) return false;
    if (silent) return true;
    const oldParent = state.parentType;
    const oldLineMax = state.lineMax;
    state.parentType = 'container';
    state.lineMax = startLine + 1;
    const token = state.push('math_block', 'math', 0);
    token.block = true;
    token.markup = open;
    token.content = body.trim();
    token.map = [startLine, startLine + 1];
    token.meta = { displayMode: true, raw: trimmed };
    state.parentType = oldParent;
    state.lineMax = oldLineMax;
    state.line = startLine + 1;
    return true;
  }

  // Multi-line block math.
  let nextLine = startLine + 1;
  let closingTrimmed = '';
  let found = false;
  while (nextLine < endLine) {
    const start = state.bMarks[nextLine] + state.tShift[nextLine];
    const max = state.eMarks[nextLine];
    if (state.sCount[nextLine] < state.blkIndent) break;
    if (state.sCount[nextLine] - state.blkIndent >= 4) {
      nextLine += 1;
      continue;
    }
    const candidate = state.src.slice(start, max).replace(/[ \t]+$/u, '');
    if (matchBlockClosingSuffix(candidate, close)) {
      closingTrimmed = candidate.slice(0, candidate.length - close.length);
      found = true;
      break;
    }
    nextLine += 1;
  }
  if (!found) return false;

  const middleLines = [];
  if (afterOpen) middleLines.push(afterOpen);
  for (let i = startLine + 1; i < nextLine; i += 1) {
    const start = state.bMarks[i];
    const indentOffset = Math.min(state.tShift[i], state.blkIndent);
    middleLines.push(state.src.slice(start + indentOffset, state.eMarks[i]));
  }
  if (closingTrimmed) middleLines.push(closingTrimmed);
  const body = middleLines.join('\n').trim();
  if (!body) return false;
  if (silent) return true;

  const raw = state.src.slice(lineStart, state.eMarks[nextLine]).replace(/[ \t]+$/u, '');
  const oldParent = state.parentType;
  const oldLineMax = state.lineMax;
  state.parentType = 'container';
  state.lineMax = nextLine + 1;
  const token = state.push('math_block', 'math', 0);
  token.block = true;
  token.markup = open;
  token.content = body;
  token.map = [startLine, nextLine + 1];
  token.meta = { displayMode: true, raw };
  state.parentType = oldParent;
  state.lineMax = oldLineMax;
  state.line = nextLine + 1;
  return true;
}

function mathInline(state, silent) {
  const src = state.src;
  const pos = state.pos;
  const max = state.posMax;
  if (pos >= max) return false;

  const ch = src.charCodeAt(pos);
  let open = '';
  let close = '';
  let displayMode = false;

  if (ch === 0x5c) { // '\'
    if (pos + 1 >= max) return false;
    const next = src.charCodeAt(pos + 1);
    if (next === 0x28) { // '('
      open = '\\(';
      close = '\\)';
      displayMode = false;
    } else if (next === 0x5b) { // '['
      open = '\\[';
      close = '\\]';
      displayMode = true;
    } else {
      return false;
    }
  } else if (ch === 0x24) { // '$'
    if (pos + 1 < max && src.charCodeAt(pos + 1) === 0x24) {
      if (src.charCodeAt(pos + 2) === 0x24 || precededByOddBackslashes(src, pos)) return false;
      open = '$$';
      close = '$$';
      displayMode = true;
    } else {
      const prevChar = pos > 0 ? src[pos - 1] : '';
      const nextChar = pos + 1 < max ? src[pos + 1] : '';
      if (/[A-Za-z0-9\\$]/u.test(prevChar)) return false;
      if (!nextChar || /[\s$]/u.test(nextChar)) return false;
      open = '$';
      close = '$';
      displayMode = false;
    }
  } else {
    return false;
  }

  const contentStart = pos + open.length;
  const closePos = findClosingInlineDelimiter(src, contentStart, max, open, close);
  if (closePos === -1) return false;

  const content = src.slice(contentStart, closePos);
  if (!content.trim()) return false;

  const closeEnd = closePos + close.length;
  if (!silent) {
    const token = state.push('math_inline', 'math', 0);
    token.markup = open;
    token.content = content;
    token.meta = { displayMode, raw: src.slice(pos, closeEnd) };
  }
  state.pos = closeEnd;
  return true;
}

function transcriptMathPlugin(md) {
  md.block.ruler.after('fence', 'math_block', mathBlock, {
    alt: ['paragraph', 'reference', 'blockquote', 'list'],
  });
  md.inline.ruler.before('escape', 'math_inline', mathInline);
  md.renderer.rules.math_inline = (tokens, idx) => renderMath(
    tokens[idx].content,
    Boolean(tokens[idx].meta?.displayMode),
    tokens[idx].meta?.raw ?? tokens[idx].content,
    md.utils.escapeHtml,
  );
  md.renderer.rules.math_block = (tokens, idx) => `${renderMath(
    tokens[idx].content,
    true,
    tokens[idx].meta?.raw ?? tokens[idx].content,
    md.utils.escapeHtml,
  )}\n`;
}

module.exports = {
  KATEX_BASE_OPTIONS,
  MAX_MATH_LENGTH,
  renderMath,
  transcriptMathPlugin,
};
