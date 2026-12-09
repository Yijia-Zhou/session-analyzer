'use strict';

const MarkdownIt = require('markdown-it');
let renderer;

function codexMarkdownRenderer() {
  if (!renderer) {
    renderer = new MarkdownIt({ html: false, linkify: true, breaks: true });
    renderer.validateLink = (link) => /^(https?:|mailto:)/i.test(String(link || ''));
  }
  return renderer;
}

module.exports = { codexMarkdownRenderer };
