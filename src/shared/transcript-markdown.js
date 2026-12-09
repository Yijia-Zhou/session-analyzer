'use strict';

const MarkdownIt = require('markdown-it');

function createTranscriptMarkdownRenderer({ breaks = false } = {}) {
  const renderer = new MarkdownIt({ html: false, linkify: true, breaks });
  // File names such as SPEC.md can look like domains to the linkifier.
  renderer.linkify.set({ fuzzyLink: false });
  return renderer;
}

module.exports = { createTranscriptMarkdownRenderer };
