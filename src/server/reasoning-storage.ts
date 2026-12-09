import { createHash } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import type { Message, ReasoningPage } from '../shared/types.js';
export type { ReasoningPage } from '../shared/types.js';
import type { Store } from './store.js';

/**
 * Display-only storage. Pi conversation state and operation receipts do not
 * depend on these records. Keep the existing objects table / transfer schema.
 * The controller and browser must opt in together; this module does not
 * install a migration or change the current message projection on its own.
 */
export const REASONING_INDEX_KIND = 'reasoningIndexes';
export const REASONING_CHUNK_KIND = 'reasoningChunks';
export const REASONING_CHUNK_UNITS = 8192;
export const REASONING_PREVIEW_UNITS = 4096;
export const REASONING_MAX_UNITS = 4 * 1024 * 1024;
export const REASONING_PAGE_MAX_UNITS = 64 * 1024;

type ReasoningReader = Pick<Store, 'get'>;

type Scope = {
  roomId: string;
  messageId: string;
  taskId?: string;
};

export interface ReasoningIndex extends Scope {
  id: string;
  version: 1;
  /** UTF-16 code units: identical to JavaScript string offsets. */
  length: number;
  /** Bounded tail for the ordinary chat panel. Never treat it as the full text. */
  preview: string;
  /** True if any provider text was already lost or the storage safety cap was reached. */
  truncated: boolean;
  /** A completed display record has been considered for lossless compression. */
  compressedAt?: string;
  /** Permanent tombstone; preserve identity and original stored length. */
  expiredAt?: string;
}

interface ReasoningChunk extends Scope {
  id: string;
  version: 1;
  ordinal: number;
  text?: string;
  /** Gzip of exact UTF-16LE code units, never UTF-8 (surrogates may span chunks). */
  gzip?: string;
  sha256: string;
}

export const LEGACY_REASONING_LIMIT = 64_000;

const invalid = () => new Error('Reasoning storage is missing, inconsistent or damaged.');

function digest(text: string): string {
  // UTF-16LE preserves exact JS code units, including a split surrogate pair.
  return createHash('sha256').update(text, 'utf16le').digest('hex');
}

function chunkId(messageId: string, ordinal: number): string {
  return digest(messageId) + '_' + String(ordinal);
}

function scope(message: Message): Scope {
  return {
    roomId: message.roomId,
    messageId: message.id,
    ...(message.taskId !== undefined ? { taskId: message.taskId } : {}),
  };
}

function sameScope(record: Scope, message: Message): boolean {
  return (
    record.messageId === message.id &&
    record.roomId === message.roomId &&
    record.taskId === message.taskId
  );
}

function readIndex(store: ReasoningReader, message: Message): ReasoningIndex | undefined {
  const index = store.get<ReasoningIndex>(REASONING_INDEX_KIND, message.id);
  if (!index) return undefined;
  if (
    index.version !== 1 ||
    index.id !== message.id ||
    !sameScope(index, message) ||
    !Number.isSafeInteger(index.length) ||
    index.length < 0 ||
    index.length > REASONING_MAX_UNITS ||
    typeof index.preview !== 'string' ||
    index.preview.length > Math.min(index.length, REASONING_PREVIEW_UNITS) ||
    typeof index.truncated !== 'boolean' ||
    (index.compressedAt !== undefined &&
      (typeof index.compressedAt !== 'string' || !Number.isFinite(Date.parse(index.compressedAt)))) ||
    (index.expiredAt !== undefined &&
      (typeof index.expiredAt !== 'string' || !Number.isFinite(Date.parse(index.expiredAt)) || index.preview !== ''))
  )
    throw invalid();
  return index;
}

function readChunk(
  store: ReasoningReader,
  message: Message,
  ordinal: number,
  totalLength: number,
): ReasoningChunk & { text: string } {
  const id = chunkId(message.id, ordinal);
  const record = store.get<ReasoningChunk>(REASONING_CHUNK_KIND, id);
  const expected = Math.min(REASONING_CHUNK_UNITS, totalLength - ordinal * REASONING_CHUNK_UNITS);
  if (
    !record ||
    record.id !== id ||
    record.version !== 1 ||
    !sameScope(record, message) ||
    record.ordinal !== ordinal ||
    expected <= 0
  )
    throw invalid();
  let text: string;
  if (typeof record.text === 'string' && record.gzip === undefined) {
    text = record.text;
  } else if (record.text === undefined && typeof record.gzip === 'string') {
    // Bound both encoded input and expanded output, even for imported records.
    if (record.gzip.length > REASONING_CHUNK_UNITS * 4) throw invalid();
    try {
      const encoded = Buffer.from(record.gzip, 'base64');
      if (encoded.toString('base64') !== record.gzip) throw invalid();
      const decoded = gunzipSync(encoded, { maxOutputLength: expected * 2 });
      if (decoded.length !== expected * 2) throw invalid();
      text = decoded.toString('utf16le');
    } catch {
      throw invalid();
    }
  } else {
    throw invalid();
  }
  if (text.length !== expected || record.sha256 !== digest(text)) throw invalid();
  return { ...record, text };
}

function getMessage(store: ReasoningReader, id: string): Message {
  const message = store.get<Message>('messages', id);
  if (!message) throw Object.assign(new Error('Message not found.'), { statusCode: 404 });
  if (message.id !== id || typeof message.roomId !== 'string' || !message.roomId) throw invalid();
  return message;
}

function transaction<T>(store: Store, action: () => T): T {
  // Savepoints permit use from an existing controller transaction. No awaits:
  // the index and its chunks are committed or rolled back as one unit.
  store.db.exec('SAVEPOINT reasoning_write');
  try {
    const result = action();
    store.db.exec('RELEASE SAVEPOINT reasoning_write');
    return result;
  } catch (error) {
    store.db.exec('ROLLBACK TO SAVEPOINT reasoning_write');
    store.db.exec('RELEASE SAVEPOINT reasoning_write');
    throw error;
  }
}

function tail(text: string): string {
  let preview = text.slice(-REASONING_PREVIEW_UNITS);
  if (preview.length === REASONING_PREVIEW_UNITS && /^[\uDC00-\uDFFF]/.test(preview))
    preview = preview.slice(1);
  return preview;
}

function writeDelta(
  store: Store,
  message: Message,
  index: ReasoningIndex,
  delta: string,
): ReasoningIndex {
  if (index.expiredAt) throw new Error('Expired reasoning cannot receive new deltas.');
  if (!delta || index.truncated) return index;
  if (index.compressedAt) throw new Error('Compressed reasoning cannot receive new deltas.');
  let accepted = delta.slice(0, REASONING_MAX_UNITS - index.length);
  const truncated = accepted.length < delta.length;
  if (truncated && /[\uD800-\uDBFF]$/.test(accepted)) accepted = accepted.slice(0, -1);
  let offset = index.length;
  let cursor = 0;
  while (cursor < accepted.length) {
    const ordinal = Math.floor(offset / REASONING_CHUNK_UNITS);
    const position = offset % REASONING_CHUNK_UNITS;
    const id = chunkId(message.id, ordinal);
    const previous = position ? readChunk(store, message, ordinal, index.length).text : '';
    if (!position && store.get(REASONING_CHUNK_KIND, id)) throw invalid();
    const addition = accepted.slice(cursor, cursor + REASONING_CHUNK_UNITS - position);
    const text = previous + addition;
    store.put<ReasoningChunk>(REASONING_CHUNK_KIND, {
      ...scope(message),
      id,
      version: 1,
      ordinal,
      text,
      sha256: digest(text),
    });
    offset += addition.length;
    cursor += addition.length;
  }
  const next: ReasoningIndex = {
    ...index,
    length: offset,
    preview: tail(index.preview + accepted),
    truncated,
  };
  store.put(REASONING_INDEX_KIND, next);
  return next;
}

function emptyIndex(message: Message): ReasoningIndex {
  return { ...scope(message), id: message.id, version: 1, length: 0, preview: '', truncated: false };
}

/**
 * Copy legacy text exactly, then remove its redundant inline copy atomically.
 * Previously truncated messages stay explicitly truncated; missing text is
 * never reconstructed. The caller must enable the matching browser projection
 * before using this migration on production messages.
 */
export function migrateMessageReasoning(store: Store, messageId: string): ReasoningIndex | undefined {
  return transaction(store, () => {
    const message = getMessage(store, messageId);
    const existing = readIndex(store, message);
    if (existing) {
      if (message.reasoning !== undefined) throw invalid();
      return existing;
    }
    if (message.reasoningStorage === 'chunks') throw invalid();
    if (message.reasoning === undefined && !message.reasoningTruncated) return undefined;
    const legacy = message.reasoning ?? '';
    // Lossless migration must not apply the new-write cap to an older record.
    // Refuse rather than discard if a nonstandard legacy value exceeds it.
    if (legacy.length > REASONING_MAX_UNITS) throw invalid();
    let index = writeDelta(store, message, emptyIndex(message), legacy);
    index = { ...index, truncated: Boolean(message.reasoningTruncated) };
    store.put(REASONING_INDEX_KIND, index);
    // Verify each bounded chunk before retiring the only inline copy.
    for (let ordinal = 0; ordinal * REASONING_CHUNK_UNITS < legacy.length; ordinal++) {
      const start = ordinal * REASONING_CHUNK_UNITS;
      if (
        readChunk(store, message, ordinal, index.length).text !==
        legacy.slice(start, start + REASONING_CHUNK_UNITS)
      )
        throw invalid();
    }
    store.patch<Message>('messages', message.id, { reasoning: undefined, reasoningStorage: 'chunks' });
    return index;
  });
}

/** Appends only the affected tail/chunks and the bounded index, not the message JSON. */
export function appendStoredReasoning(
  store: Store,
  messageId: string,
  delta: string,
): ReasoningIndex | undefined {
  return transaction(store, () => {
    let message = getMessage(store, messageId);
    let index = readIndex(store, message);
    if (!index && message.reasoningStorage === 'chunks') throw invalid();
    if (!index && (message.reasoning !== undefined || message.reasoningTruncated)) {
      index = migrateMessageReasoning(store, messageId);
      message = getMessage(store, messageId);
    }
    if (!delta) return index;
    if (index && message.reasoning !== undefined) throw invalid();
    const next = writeDelta(store, message, index ?? emptyIndex(message), delta);
    if (message.reasoningStorage !== 'chunks')
      store.patch<Message>('messages', message.id, { reasoningStorage: 'chunks' });
    return next;
  });
}

/**
 * Reversible, per-chunk compression of settled display data. The caller must
 * enforce the task retention policy. No prompt, answer or operation data changes.
 * Compression is committed as one transaction, with a byte-exact readback.
 */
export function compressStoredReasoning(
  store: Store,
  messageId: string,
  compressedAt = new Date().toISOString(),
): { chunks: number; savedBytes: number } {
  if (!Number.isFinite(Date.parse(compressedAt))) throw new RangeError('Invalid compression time.');
  return transaction(store, () => {
    const message = getMessage(store, messageId);
    const index = readIndex(store, message);
    if (!index || index.compressedAt || index.expiredAt) return { chunks: 0, savedBytes: 0 };
    if (message.status !== 'complete' || message.reasoningStatus !== 'complete' ||
        message.reasoningStorage !== 'chunks' || message.reasoning !== undefined)
      throw new Error('Only settled reasoning can be compressed.');
    let chunks = 0;
    let savedBytes = 0;
    for (let ordinal = 0; ordinal * REASONING_CHUNK_UNITS < index.length; ordinal++) {
      const record = readChunk(store, message, ordinal, index.length);
      if (record.gzip !== undefined) continue;
      const { text, ...rest } = record;
      const gzip = gzipSync(Buffer.from(text, 'utf16le'), { level: 3 }).toString('base64');
      const replacement: ReasoningChunk = { ...rest, gzip };
      const saving = Buffer.byteLength(JSON.stringify(record)) -
        Buffer.byteLength(JSON.stringify(replacement));
      if (saving <= 0) continue;
      store.put(REASONING_CHUNK_KIND, replacement);
      if (readChunk(store, message, ordinal, index.length).text !== text) throw invalid();
      chunks++;
      savedBytes += saving;
    }
    store.put(REASONING_INDEX_KIND, { ...index, compressedAt });
    return { chunks, savedBytes };
  });
}

/** Delete only verified private display chunks, retaining an explicit tombstone. */
export function expireStoredReasoning(
  store: Store,
  messageId: string,
  expiredAt = new Date().toISOString(),
): { chunks: number; savedBytes: number } {
  if (!Number.isFinite(Date.parse(expiredAt))) throw new RangeError('Invalid expiry time.');
  return transaction(store, () => {
    const message = getMessage(store, messageId);
    const index = readIndex(store, message);
    if (!index || index.expiredAt) return { chunks: 0, savedBytes: 0 };
    if (message.status !== 'complete' || message.reasoningStatus !== 'complete' ||
        message.reasoningStorage !== 'chunks' || message.reasoning !== undefined)
      throw new Error('Only settled reasoning can expire.');
    let chunks = 0;
    let savedBytes = 0;
    for (let ordinal = 0; ordinal * REASONING_CHUNK_UNITS < index.length; ordinal++) {
      const record = readChunk(store, message, ordinal, index.length);
      const saved = store.get<ReasoningChunk>(REASONING_CHUNK_KIND, record.id)!;
      savedBytes += Buffer.byteLength(JSON.stringify(saved));
      if (!store.remove(REASONING_CHUNK_KIND, record.id)) throw invalid();
      chunks++;
    }
    const tombstone: ReasoningIndex = { ...index, preview: '', expiredAt };
    savedBytes += Buffer.byteLength(JSON.stringify(index)) - Buffer.byteLength(JSON.stringify(tombstone));
    store.put(REASONING_INDEX_KIND, tombstone);
    return { chunks, savedBytes: Math.max(0, savedBytes) };
  });
}

export function getStoredReasoningIndex(store: Store, messageId: string): ReasoningIndex | undefined {
  return readIndex(store, getMessage(store, messageId));
}

/** Offset-based bounded reads. The caller can reconcile a growing stream by offset. */
export function readStoredReasoningPage(
  store: ReasoningReader,
  messageId: string,
  offset: number,
  limit = REASONING_PAGE_MAX_UNITS,
): ReasoningPage | undefined {
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > REASONING_PAGE_MAX_UNITS
  )
    throw new RangeError('Invalid reasoning page range.');
  const message = getMessage(store, messageId);
  const index = readIndex(store, message);
  if (!index) return undefined;
  if (index.expiredAt)
    throw Object.assign(new Error('Reasoning was removed by the retention policy.'), {
      statusCode: 410, code: 'reasoning_expired',
    });
  if (offset > index.length) throw new RangeError('Reasoning offset exceeds stored length.');
  const end = Math.min(index.length, offset + limit);
  const parts: string[] = [];
  let cursor = offset;
  while (cursor < end) {
    const ordinal = Math.floor(cursor / REASONING_CHUNK_UNITS);
    const position = cursor % REASONING_CHUNK_UNITS;
    const chunk = readChunk(store, message, ordinal, index.length);
    const part = chunk.text.slice(position, position + end - cursor);
    parts.push(part);
    cursor += part.length;
  }
  return {
    offset,
    nextOffset: end,
    totalLength: index.length,
    text: parts.join(''),
    truncated: index.truncated,
    hasMore: end < index.length,
  };
}

/**
 * Read-only validation for encrypted data transfer. Inspect an index's bounded
 * chunks without materializing the whole text. Inspect every chunk separately
 * too, so orphan, extra, wrongly scoped and mis-keyed records cannot pass.
 */
export function validateReasoningArchiveRecord(
  store: ReasoningReader,
  kind: string,
  id: string,
): void {
  if (kind === 'messages') {
    const message = store.get<Message>('messages', id);
    if (message?.reasoningStorage === 'chunks' && !readIndex(store, message)) throw invalid();
    return;
  }
  if (kind !== REASONING_INDEX_KIND && kind !== REASONING_CHUNK_KIND) return;
  const row = store.get<ReasoningIndex | ReasoningChunk>(kind, id);
  if (!row || typeof row.messageId !== 'string' || !row.messageId) throw invalid();
  const message = getMessage(store, row.messageId);
  const index = readIndex(store, message);
  if (!index || message.reasoningStorage !== 'chunks' || message.reasoning !== undefined || !sameScope(row, message)) throw invalid();
  if (message.reasoningTruncated && !index.truncated) throw invalid();
  if (kind === REASONING_CHUNK_KIND) {
    const chunk = row as ReasoningChunk;
    if (
      index.expiredAt !== undefined ||
      !Number.isSafeInteger(chunk.ordinal) ||
      chunk.ordinal < 0 ||
      chunk.ordinal >= Math.ceil(index.length / REASONING_CHUNK_UNITS) ||
      id !== chunkId(message.id, chunk.ordinal)
    )
      throw invalid();
    readChunk(store, message, chunk.ordinal, index.length);
    return;
  }
  if (id !== message.id) throw invalid();
  if (index.expiredAt) return;
  for (let ordinal = 0; ordinal * REASONING_CHUNK_UNITS < index.length; ordinal++) {
    readChunk(store, message, ordinal, index.length);
  }
  const page = readStoredReasoningPage(
    store,
    message.id,
    Math.max(0, index.length - REASONING_PREVIEW_UNITS),
    REASONING_PREVIEW_UNITS,
  );
  if (!page || index.preview !== tail(page.text)) throw invalid();
}

/** Decode bounded pages for dependency scans, retaining a suffix across page boundaries. */
export function visitReasoningDependencyText(store: Store, messageId: string, visit: (text: string) => void): void {
  const index = getStoredReasoningIndex(store, messageId);
  if (!index) throw invalid();
  if (index.expiredAt) return;
  let offset = 0;
  let tail = '';
  while (offset < index.length) {
    const page = readStoredReasoningPage(store, messageId, offset);
    if (!page || page.nextOffset <= offset) throw invalid();
    const text = tail + page.text;
    visit(text);
    tail = text.slice(-256);
    offset = page.nextOffset;
  }
}

/** A non-mutating read that works both before and after the legacy migration. */
export function readMessageReasoningPage(
  store: ReasoningReader,
  messageId: string,
  offset: number,
  limit = REASONING_PAGE_MAX_UNITS,
): ReasoningPage | undefined {
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > REASONING_PAGE_MAX_UNITS
  )
    throw new RangeError('Invalid reasoning page range.');
  const message = getMessage(store, messageId);
  const index = readIndex(store, message);
  if (index) return readStoredReasoningPage(store, messageId, offset, limit);
  if (message.reasoningStorage === 'chunks') throw invalid();
  if (message.reasoning === undefined && !message.reasoningTruncated) return undefined;
  const text = message.reasoning ?? '';
  if (offset > text.length) throw new RangeError('Reasoning offset exceeds stored length.');
  const end = Math.min(text.length, offset + limit);
  return {
    offset,
    nextOffset: end,
    totalLength: text.length,
    text: text.slice(offset, end),
    truncated: Boolean(message.reasoningTruncated),
    hasMore: end < text.length,
  };
}

/**
 * Old clients retain their bounded prefix; the new client receives only a
 * bounded tail and its authoritative length. Neither projection changes storage.
 * Only messages marked as chunk-backed require a lookup on the snapshot path.
 */
export function projectMessageReasoning(
  store: ReasoningReader,
  message: Message,
  previewOnly: boolean,
): Message {
  const { reasoningStorage, reasoningLength: _length, reasoningExpiredAt: _expired, ...rest } = message;
  if (reasoningStorage !== 'chunks') {
    if (!previewOnly || (message.reasoning?.length ?? 0) <= REASONING_PREVIEW_UNITS)
      return rest;
    return {
      ...rest,
      reasoning: tail(message.reasoning!),
      reasoningLength: message.reasoning!.length,
    };
  }
  const index = readIndex(store, message);
  if (!index || message.reasoning !== undefined) throw invalid();
  if (index.expiredAt)
    return { ...rest, reasoningLength: index.length, reasoningExpiredAt: index.expiredAt, reasoningTruncated: index.truncated };
  if (previewOnly) {
    return {
      ...rest,
      reasoning: index.preview,
      reasoningLength: index.length,
      reasoningTruncated: index.truncated,
    };
  }
  const page = readStoredReasoningPage(store, message.id, 0, LEGACY_REASONING_LIMIT);
  if (!page) throw invalid();
  let prefix = page.text;
  if (page.hasMore && /[\uD800-\uDBFF]$/.test(prefix)) prefix = prefix.slice(0, -1);
  return {
    ...rest,
    reasoning: prefix,
    reasoningTruncated: page.truncated || page.hasMore,
  };
}
