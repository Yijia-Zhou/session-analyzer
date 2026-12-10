'use strict';

const MarkdownIt = require('markdown-it');
const { transcriptMathPlugin } = require('./transcript-math');

function createTranscriptMarkdownRenderer({ breaks = false } = {}) {
  const renderer = new MarkdownIt({ html: false, linkify: true, breaks });
  // File names such as SPEC.md can look like domains to the linkifier.
  renderer.linkify.set({ fuzzyLink: false });
  renderer.use(transcriptMathPlugin);
  return renderer;
}

module.exports = { createTranscriptMarkdownRenderer };
