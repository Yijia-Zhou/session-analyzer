'use strict';

const crypto = require('node:crypto');
const i18n = require('./shared/i18n');

// Compact descriptors are recorded while a row is parsed, and bytes are
// reloaded from the indexed source row on request. Only inline base64 blocks
// of conversation rows qualify; recorded paths, URLs and toolUseResult copies
// are never read or fetched.
const IMAGE_PREVIEW_LIMIT = 8;
const IMAGE_PREVIEW_MAX_ENCODED_CHARS = 16 * 1024 * 1024;
const IMAGE_PREVIEW_MAX_DECODED_BYTES = 12 * 1024 * 1024;

function imageDigest(data) {
  return crypto.createHash('sha256').update(data).digest('base64');
}

function imagePreviewError(statusCode, error, code = '') {
  return { statusCode, error, ...(code ? { code } : {}) };
}

function inlineImageSource(block) {
  const source = block?.type === 'image' ? block.source : null;
  return source?.type === 'base64' && typeof source.data === 'string' && source.data
    && typeof source.media_type === 'string' && /^image\/(?:png|jpeg|gif|webp|avif)$/i.test(source.media_type)
    ? source : null;
}

function imageDescriptor(source, location, jsonPath, blockIndex, count) {
  const padding = source.data.endsWith('==') ? 2 : source.data.endsWith('=') ? 1 : 0;
  const mimeType = source.media_type.toLowerCase();
  return {
    previewId: `image-${location.line}-${count}`,
    source: { file: location.file, line: location.line, jsonPath: [...jsonPath, 'source', 'data'] },
    mimeType,
    estimatedBytes: Math.max(0, Math.floor(source.data.length * 3 / 4) - padding),
    dedupeKey: `${mimeType}:${imageDigest(source.data)}`,
    blockIndex,
  };
}

function claudeEmbeddedImages(record, location) {
  const content = record?.type === 'user' ? record.message?.content : null;
  if (!Array.isArray(content)) return [];
  const images = [];
  let blockIndex = -1;
  content.forEach((block, index) => {
    if (!block || typeof block !== 'object') return;
    // Raw Records index content after dropping non-object blocks.
    blockIndex += 1;
    const add = (candidate, jsonPath) => {
      const source = inlineImageSource(candidate);
      if (source) images.push(imageDescriptor(source, location, jsonPath, blockIndex, images.length));
    };
    add(block, ['message', 'content', index]);
    if (block.type !== 'tool_result' || !Array.isArray(block.content)) return;
    block.content.forEach((item, itemIndex) => add(item, ['message', 'content', index, 'content', itemIndex]));
  });
  return images;
}

// The Read tool repeats the image in toolUseResult. Work on the retained copy
// only; the exact source row remains available through its Raw reference, and
// the digest keeps a changed payload detectable when that row is read back.
function externalizeResultImage(retained) {
  const result = retained?.toolUseResult;
  if (result?.type === 'image' && typeof result.file?.base64 === 'string') {
    result.file.base64 = `[embedded image payload externalized; open raw refs for source; sha256 ${imageDigest(result.file.base64)}]`;
  }
}

function ownedImages(event, raws) {
  return raws.flatMap((raw) => {
    const images = raw.embeddedImages || [];
    if (!images.length) return [];
    const inBlock = (blockIndex) => images.filter((image) => image.blockIndex === blockIndex);
    if (event.toolName || event.sourceToolName) {
      // The session-wide correlation already chose the one owned result block.
      return raw.rawId === event.resultRef?.rawId ? inBlock(event.resultRef.blockIndex) : [];
    }
    if (event.kind === 'user_message') {
      const firstText = raw.contentBlocks
        .findIndex((block) => block.type === 'text' && String(block.text || '').trim());
      return event.blockIndex === firstText ? images : [];
    }
    if (event.layer !== 'protocol') return [];
    return event.blockIndex == null ? images : inBlock(event.blockIndex);
  });
}

function claudeImagePreviewSection(event, raws, locale) {
  const items = ownedImages(event, raws);
  if (!items.length) return null;
  const text = (key, vars) => i18n.t(locale, 'claudeDetail', key, vars);
  const seen = new Set();
  const images = [];
  for (const item of items) {
    if (seen.has(item.dedupeKey)) continue;
    seen.add(item.dedupeKey);
    if (images.length >= IMAGE_PREVIEW_LIMIT) continue;
    images.push({
      previewId: item.previewId,
      src: `/api/sessions/${encodeURIComponent(raws[0].sessionId)}/events/${encodeURIComponent(event.id)}/image-previews/${encodeURIComponent(item.previewId)}`,
      mimeType: item.mimeType,
      estimatedBytes: item.estimatedBytes,
      detail: '',
      alt: text('imageAlt', { number: images.length + 1 }),
    });
  }
  return {
    // History prints content sections as the message text, so an image that
    // accompanies a message is context for it.
    purpose: event.kind === 'user_message' ? 'context' : 'content',
    type: 'image_preview',
    title: 'Image preview',
    images,
    notice: seen.size > images.length
      ? text('imagesNotShown', { shown: images.length, count: seen.size - images.length })
      : '',
  };
}

function jsonPathValue(value, jsonPath) {
  let current = value;
  for (const key of jsonPath) {
    if (!current || typeof current !== 'object' || !Object.hasOwn(current, key)) return undefined;
    current = current[key];
  }
  return current;
}

function decodeImage(data, mimeType) {
  if (data.length > IMAGE_PREVIEW_MAX_ENCODED_CHARS) return imagePreviewError(413, 'Image preview is too large');
  const compact = data.replace(/\s+/g, '');
  const padding = compact.endsWith('==') ? 2 : compact.endsWith('=') ? 1 : 0;
  let wellFormed = compact.length > 0 && compact.length % 4 === 0;
  // A single scan: repeated-group patterns can exhaust the regexp stack here.
  for (let index = 0; wellFormed && index < compact.length - padding; index += 1) {
    const code = compact.charCodeAt(index);
    wellFormed = (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
      || (code >= 48 && code <= 57) || code === 43 || code === 47;
  }
  if (!wellFormed) return imagePreviewError(422, 'Image preview payload is malformed');
  if (compact.length * 3 / 4 - padding > IMAGE_PREVIEW_MAX_DECODED_BYTES) {
    return imagePreviewError(413, 'Image preview is too large');
  }
  return { bytes: Buffer.from(compact, 'base64'), mimeType };
}

async function readClaudeImagePreview(index, session, eventId, previewId, options) {
  const stale = () => imagePreviewError(409, 'Image preview source is stale', 'INDEXED_SOURCE_STALE');
  const event = session?.logicalEvents?.find((candidate) => candidate.id === eventId);
  if (!event) return imagePreviewError(404, 'Unknown event');
  const rawIds = new Set((event.rawRefs || []).map((ref) => ref.rawId));
  const raws = session.rawEvents.filter((raw) => rawIds.has(raw.rawId));
  const descriptor = ownedImages(event, raws).find((image) => image.previewId === previewId);
  const raw = descriptor && raws.find((candidate) => candidate.embeddedImages?.includes(descriptor));
  if (!raw) return imagePreviewError(404, 'Unknown image preview');
  let record;
  try {
    // Rebuilds the row and compares it, descriptors included, with the index.
    record = await options.readRawRecord(index, session, raw, { signal: options.signal });
  } catch (error) {
    if (error?.code !== 'INDEXED_SOURCE_STALE') throw error;
    return stale();
  }
  options.signal?.throwIfAborted();
  // Rows beyond the display depth come back without a parsed copy.
  const row = record && (record.parsed ?? (typeof record.raw === 'string' ? JSON.parse(record.raw) : null));
  const data = row ? jsonPathValue(row, descriptor.source.jsonPath) : null;
  return typeof data === 'string' ? decodeImage(data, descriptor.mimeType) : stale();
}

module.exports = {
  IMAGE_PREVIEW_LIMIT,
  claudeEmbeddedImages,
  claudeImagePreviewSection,
  externalizeResultImage,
  readClaudeImagePreview,
};
