'use strict';

const { createTranscriptMarkdownRenderer } = require('./transcript-markdown');
let renderer;

function codexMarkdownRenderer() {
  if (!renderer) {
    renderer = createTranscriptMarkdownRenderer({ breaks: true });
    renderer.validateLink = (link) => /^(https?:|mailto:)/i.test(String(link || ''));
  }
  return renderer;
}

module.exports = { codexMarkdownRenderer };
