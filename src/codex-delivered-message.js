'use strict';

const { redactEmbeddedDataUrls } = require('./shared/logical-detail-sanitizer');

// The 0.172 history writer replays a host-confirmed Code Mode send as an
// ordinary assistant response item. Keep these markers private to the parser:
// they are provenance, not transcript text and must never be searched from Raw
// by walking arbitrary metadata.
const CODEX_DELIVERY_COMPLETE_MARKER = 'codex:code-mode-delivery:v1:complete';
const CODEX_DELIVERY_INCOMPLETE_PREFIX = 'codex:code-mode-delivery:v1:incomplete:';
const CODEX_DELIVERY_UNAVAILABLE_TEXT = 'The content of a confirmed assistant message is unavailable. Do not infer what was asked or authorized.';
const CODEX_DELIVERY_CONFIRMED_TEXT = 'Host confirmed sending this message.';
const CODEX_DELIVERY_PARTIAL_TEXT = 'Host confirmed sending this message. Only an excerpt was retained.';
const CODEX_DELIVERY_NO_EXCERPT_TEXT = 'Host confirmed sending this message. The full body was not retained.';
const CODEX_DELIVERY_LABEL = 'Delivered assistant message';
const CODEX_DELIVERY_EXCERPT_MAX_CHARS = 4_096;

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function boundedText(value, limit = CODEX_DELIVERY_EXCERPT_MAX_CHARS) {
  if (typeof value !== 'string') return '';
  const sanitized = redactEmbeddedDataUrls(value);
  if (sanitized.length <= limit) return sanitized;
  return sanitized.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, '');
}

function retainedSourceIdentityFromMetadata(value) {
  if (!isPlainObject(value) || !isPlainObject(value.id)) return null;
  const id = value.id;
  if (typeof id.message_id !== 'string' || !id.message_id
      || typeof id.turn_id !== 'string' || !id.turn_id
      || id.role !== 'assistant'
      || typeof value.complete !== 'boolean') return null;
  return {
    id: {
      messageId: id.message_id,
      turnId: id.turn_id,
      role: 'assistant',
    },
    complete: value.complete,
  };
}

function deliveredAssistantMessageFromRecord(record) {
  if (!isPlainObject(record) || record.type !== 'response_item') return null;
  const payload = record.payload;
  const metadata = record.metadata;
  if (!isPlainObject(payload) || payload.type !== 'message' || payload.role !== 'assistant'
      || !isPlainObject(metadata)) return null;
  if (!Array.isArray(payload.content) || payload.content.length !== 1) return null;
  const [part] = payload.content;
  if (!isPlainObject(part) || part.type !== 'output_text' || typeof part.text !== 'string') return null;

  const passthrough = payload.internal_chat_message_metadata_passthrough;
  const turnId = passthrough?.turn_id;
  if (typeof turnId !== 'string' || !turnId.trim()) return null;
  const acceptanceOrder = metadata.user_input_order;
  if (!Number.isSafeInteger(acceptanceOrder) || acceptanceOrder < 0) return null;
  const marker = metadata.delivered_assistant_message;
  if (typeof marker !== 'string') return null;

  let complete = false;
  let excerpt = '';
  if (marker === CODEX_DELIVERY_COMPLETE_MARKER) {
    // A complete retained message is the actual delivered body, not the
    // marker. The body is allowed to equal the fallback sentence: the marker
    // and the writer's single-output shape, not body wording, establish the
    // complete variant.
    if (!part.text.trim()) return null;
    complete = true;
  } else if (marker.startsWith(CODEX_DELIVERY_INCOMPLETE_PREFIX)) {
    // The pinned writer emits this exact fallback body for incomplete
    // deliveries. The suffix is a bounded retained excerpt and may be empty
    // when the host had to drop the retained text entirely.
    if (part.text !== CODEX_DELIVERY_UNAVAILABLE_TEXT) return null;
    excerpt = boundedText(marker.slice(CODEX_DELIVERY_INCOMPLETE_PREFIX.length));
  } else {
    return null;
  }

  const retainedSource = metadata.retained_source == null
    ? null
    : retainedSourceIdentityFromMetadata(metadata.retained_source);
  if (metadata.retained_source != null && !retainedSource) return null;
  if (retainedSource
      && (retainedSource.id.turnId !== turnId
        || (typeof payload.id === 'string' && payload.id && retainedSource.id.messageId !== payload.id)
        || retainedSource.complete !== complete)) return null;

  return {
    complete,
    excerpt,
    turnId,
  };
}

function compactDeliveredAssistantMessage(value) {
  if (!isPlainObject(value) || typeof value.complete !== 'boolean' || typeof value.excerpt !== 'string') return null;
  const compact = {
    complete: value.complete,
    excerpt: boundedText(value.excerpt),
  };
  return compact;
}

function isReusableDeliveredAssistantMessage(value) {
  if (!isPlainObject(value)
      || Object.keys(value).some((key) => !['complete', 'excerpt'].includes(key))
      || !['complete', 'excerpt'].every((key) => Object.hasOwn(value, key))
      || typeof value.complete !== 'boolean'
      || typeof value.excerpt !== 'string'
      || value.excerpt.length > CODEX_DELIVERY_EXCERPT_MAX_CHARS) return false;
  return true;
}

module.exports = {
  CODEX_DELIVERY_COMPLETE_MARKER,
  CODEX_DELIVERY_INCOMPLETE_PREFIX,
  CODEX_DELIVERY_UNAVAILABLE_TEXT,
  CODEX_DELIVERY_CONFIRMED_TEXT,
  CODEX_DELIVERY_PARTIAL_TEXT,
  CODEX_DELIVERY_NO_EXCERPT_TEXT,
  CODEX_DELIVERY_LABEL,
  CODEX_DELIVERY_EXCERPT_MAX_CHARS,
  boundedText,
  compactDeliveredAssistantMessage,
  deliveredAssistantMessageFromRecord,
  isReusableDeliveredAssistantMessage,
};
