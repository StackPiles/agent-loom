import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Message } from '../src/shared/types.js';
import { Store } from '../src/server/store.js';
import { migrateLegacyReasoningBatch, reasoningMigrationHighWater } from '../src/server/reasoning-migration.js';
import { planRoomDeletion, purgeRoomData } from '../src/server/room-deletion-data.js';
import { inspectArchiveDatabase } from '../src/server/data-transfer-archive.js';
import { HISTORY_INDEX_SQL } from '../src/server/history-index-schema.js';
import {
  appendStoredReasoning,
  compressStoredReasoning,
  expireStoredReasoning,
  projectMessageReasoning,
  getStoredReasoningIndex,
  migrateMessageReasoning,
  readStoredReasoningPage,
  REASONING_CHUNK_KIND,
  REASONING_CHUNK_UNITS,
  REASONING_INDEX_KIND,
  REASONING_MAX_UNITS,
  REASONING_PAGE_MAX_UNITS,
  REASONING_PREVIEW_UNITS,
  validateReasoningArchiveRecord,
} from '../src/server/reasoning-storage.js';

function fixture(store: Store, id = 'msg_reasoning', extra: Partial<Message> = {}): Message {
  return store.put<Message>('messages', {
    id,
    roomId: 'room_lounge',
    taskId: 'task_reasoning',
    authorId: 'bot_aster',
    authorType: 'bot',
    body: 'The answer is retained independently.',
    status: 'complete',
    createdAt: '2026-01-01T00:00:00.000Z',
    reasoningStatus: 'complete',
    ...extra,
  });
}

function withStore(action: (store: Store) => void) {
  const root = mkdtempSync(join(tmpdir(), 'loom-reasoning-storage-'));
  const store = new Store(root);
  try {
    store.seed();
    action(store);
  } finally {
    try {
      store.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
}

function readAll(store: Store, messageId: string): string {
  const parts: string[] = [];
  let offset = 0;
  for (;;) {
    const page = readStoredReasoningPage(store, messageId, offset, 3000);
    assert.ok(page);
    assert.equal(page.offset, offset);
    parts.push(page.text);
    if (!page.hasMore) return parts.join('');
    assert.ok(page.nextOffset > offset);
    offset = page.nextOffset;
  }
}

test('legacy migration keeps exact text including unicode across chunk boundaries and truncation', () =>
  withStore((store) => {
    const original = 'あ'.repeat(REASONING_CHUNK_UNITS - 1) + '😀' + '日本語\\n'.repeat(8000);
    const message = fixture(store, 'msg_legacy', { reasoning: original, reasoningTruncated: true });
    const index = migrateMessageReasoning(store, message.id);
    assert.ok(index);
    assert.equal(index.length, original.length);
    assert.equal(index.truncated, true);
    assert.ok(index.preview.length <= REASONING_PREVIEW_UNITS);
    assert.ok(original.endsWith(index.preview));
    assert.equal(readAll(store, message.id), original);
    const stored = store.get<Message>('messages', message.id)!;
    const { reasoning: _retired, ...expected } = message;
    assert.deepEqual(stored, { ...expected, reasoningStorage: 'chunks' });
    assert.equal(JSON.stringify(stored).includes('reasoning":"'), false);
    assert.deepEqual(migrateMessageReasoning(store, message.id), index);
    assert.deepEqual(appendStoredReasoning(store, message.id, 'new text after a gap'), index);
    assert.equal(readAll(store, message.id), original);
  }));

test('new streaming writes affect bounded chunks, not the canonical message record', () =>
  withStore((store) => {
    const message = fixture(store, 'msg_live', { status: 'streaming', reasoningStatus: 'streaming' });
    const first = 'x'.repeat(REASONING_CHUNK_UNITS - 1) + '\uD83D';
    const second = '\uDE00' + 'あ'.repeat(REASONING_CHUNK_UNITS + 5);
    const firstIndex = appendStoredReasoning(store, message.id, first);
    assert.ok(firstIndex);
    assert.equal(firstIndex.length, first.length);
    assert.equal(firstIndex.truncated, false);
    const before = JSON.stringify(store.get('messages', message.id));
    const firstChunk = store.list<{ id: string; text: string }>(REASONING_CHUNK_KIND)[0]!;
    const changes: string[] = [];
    const stop = store.observeChanges(({ kind, id }) => changes.push(kind + ':' + id));
    try {
      const index = appendStoredReasoning(store, message.id, second);
      assert.equal(index?.length, first.length + second.length);
      assert.equal(readAll(store, message.id), first + second);
      assert.equal(JSON.stringify(store.get('messages', message.id)), before);
      assert.ok(!changes.includes('messages:' + message.id));
      assert.ok(!changes.includes(REASONING_CHUNK_KIND + ':' + firstChunk.id));
      assert.ok(index?.preview.endsWith(second.slice(-REASONING_PREVIEW_UNITS)));
    } finally {
      stop();
    }
    assert.equal(readStoredReasoningPage(store, message.id, 0, 1)?.text, 'x');
    assert.equal(readStoredReasoningPage(store, message.id, first.length - 1, 2)?.text, '😀');
    assert.equal(readStoredReasoningPage(store, message.id, first.length + second.length)?.hasMore, false);
    assert.throws(() => readStoredReasoningPage(store, message.id, -1), RangeError);
    assert.throws(() => readStoredReasoningPage(store, message.id, 0, REASONING_PAGE_MAX_UNITS + 1), RangeError);
  }));

test('migration rollback preserves the only original when a later chunk is inconsistent', () =>
  withStore((store) => {
    const message = fixture(store, 'msg_conflict', { reasoning: 'a'.repeat(REASONING_CHUNK_UNITS * 2) });
    const other = fixture(store, 'msg_other');
    appendStoredReasoning(store, other.id, 'b'.repeat(REASONING_CHUNK_UNITS * 2));
    const secondChunk = store.list<{ id: string; ordinal: number }>(REASONING_CHUNK_KIND).find((chunk) => chunk.ordinal === 1)!;
    // Force a storage failure after the first chunk write and before migration commits.
    store.db.exec("CREATE TEMP TRIGGER reasoning_test_failure BEFORE INSERT ON objects WHEN NEW.kind='reasoningChunks' AND json_extract(NEW.data,'$.ordinal')=1 BEGIN SELECT RAISE(ABORT,'fixture'); END;");
    assert.throws(() => migrateMessageReasoning(store, message.id));
    assert.deepEqual(store.get('messages', message.id), message);
    assert.equal(store.get(REASONING_INDEX_KIND, message.id), undefined);
    assert.equal(store.list(REASONING_CHUNK_KIND).length, 2);
    assert.ok(store.get(REASONING_CHUNK_KIND, secondChunk.id));
    assert.equal(readAll(store, other.id), 'b'.repeat(REASONING_CHUNK_UNITS * 2));
    store.db.exec('DROP TRIGGER reasoning_test_failure;');
    assert.ok(migrateMessageReasoning(store, message.id));
    assert.equal(readAll(store, message.id), message.reasoning);
  }));

test('the storage safety cap is explicit and does not create a split surrogate at truncation', () =>
  withStore((store) => {
    const message = fixture(store, 'msg_limit');
    const almost = 'a'.repeat(REASONING_MAX_UNITS - 1);
    appendStoredReasoning(store, message.id, almost);
    const index = appendStoredReasoning(store, message.id, '😀extra');
    assert.ok(index);
    assert.equal(index.length, almost.length);
    assert.equal(index.truncated, true);
    assert.equal(readStoredReasoningPage(store, message.id, almost.length - 3)?.text, 'aaa');
    assert.deepEqual(appendStoredReasoning(store, message.id, 'ignored'), index);
    assert.equal(getStoredReasoningIndex(store, message.id)?.truncated, true);
    assert.ok(store.list(REASONING_CHUNK_KIND).length <= REASONING_MAX_UNITS / REASONING_CHUNK_UNITS);
  }));

test('missing or damaged chunks and scope mismatches fail explicitly; unrelated messages stay isolated', () =>
  withStore((store) => {
    const first = fixture(store, 'msg_first');
    const second = fixture(store, 'msg_second', { roomId: 'room_other' });
    appendStoredReasoning(store, first.id, 'first');
    appendStoredReasoning(store, second.id, 'second');
    const chunk = store.list<{ id: string; messageId: string }>(REASONING_CHUNK_KIND).find((row) => row.messageId === first.id)!;
    store.patch<{ id: string; text: string }>(REASONING_CHUNK_KIND, chunk.id, { text: 'wrong' });
    assert.throws(() => readStoredReasoningPage(store, first.id, 0), /damaged/);
    assert.throws(() => appendStoredReasoning(store, first.id, 'more'), /damaged/);
    assert.equal(readAll(store, second.id), 'second');
    store.remove(REASONING_CHUNK_KIND, chunk.id);
    assert.throws(() => readStoredReasoningPage(store, first.id, 0), /damaged/);
    store.patch<{ id: string; roomId: string }>(REASONING_INDEX_KIND, second.id, { roomId: first.roomId });
    assert.throws(() => getStoredReasoningIndex(store, second.id), /damaged/);
  }));

test('archive validation detects missing chunks, extra chunks, a mismatched preview and wrong ownership', () =>
  withStore((store) => {
    const message = fixture(store, 'msg_archive');
    appendStoredReasoning(store, message.id, 'a'.repeat(REASONING_CHUNK_UNITS) + 'b');
    const chunks = store.list<{ id: string; ordinal: number; text: string }>(REASONING_CHUNK_KIND);
    const index = getStoredReasoningIndex(store, message.id)!;
    for (const chunk of chunks) validateReasoningArchiveRecord(store, REASONING_CHUNK_KIND, chunk.id);
    validateReasoningArchiveRecord(store, REASONING_INDEX_KIND, message.id);

    store.put(REASONING_INDEX_KIND, { ...index, preview: 'forged' });
    assert.throws(() => validateReasoningArchiveRecord(store, REASONING_INDEX_KIND, message.id), /damaged/);
    store.put(REASONING_INDEX_KIND, index);

    const last = chunks.find((chunk) => chunk.ordinal === 1)!;
    store.remove(REASONING_CHUNK_KIND, last.id);
    assert.throws(() => validateReasoningArchiveRecord(store, REASONING_INDEX_KIND, message.id), /damaged/);
    store.put(REASONING_CHUNK_KIND, last);

    const extra = { ...last, id: 'extra', ordinal: 2 };
    store.put(REASONING_CHUNK_KIND, extra);
    assert.throws(() => validateReasoningArchiveRecord(store, REASONING_CHUNK_KIND, extra.id), /damaged/);
    store.remove(REASONING_CHUNK_KIND, extra.id);

    store.put(REASONING_CHUNK_KIND, { ...last, roomId: 'room_other' });
    assert.throws(() => validateReasoningArchiveRecord(store, REASONING_INDEX_KIND, message.id), /damaged/);
  }));

test('committed chunks survive a clean close and reopen; a second migration is a no-op', () => {
  const root = mkdtempSync(join(tmpdir(), 'loom-reasoning-reopen-'));
  let store: Store | undefined;
  try {
    store = new Store(root);
    store.seed();
    const text = '再開後も保持する😀'.repeat(1700);
    const message = fixture(store, 'msg_reopen', { reasoning: text });
    // Model a pre-upgrade database with inline reasoning and no optional
    // history indexes. Reopening must build those indexes without changing
    // the stored record before the verified migration runs.
    for (const name of Object.keys(HISTORY_INDEX_SQL)) store.db.exec('DROP INDEX ' + name);
    store.close();
    store = new Store(root);
    assert.deepEqual(store.get<Message>('messages', message.id), message);
    for (const name of Object.keys(HISTORY_INDEX_SQL))
      assert.ok(store.db.prepare("SELECT name FROM sqlite_schema WHERE type='index' AND name=?").get(name));
    const migrated = migrateMessageReasoning(store, message.id);
    store.close();
    store = new Store(root);
    assert.deepEqual(migrateMessageReasoning(store, message.id), migrated);
    assert.equal(readAll(store, message.id), text);
    appendStoredReasoning(store, message.id, '追加');
    assert.equal(readAll(store, message.id), text + '追加');
  } finally {
    try {
      store?.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test('room deletion removes only its reasoning storage and fences late writes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'loom-reasoning-room-delete-'));
  const store = new Store(root);
  try {
    store.seed();
    const first = fixture(store, 'msg_deleted');
    const second = fixture(store, 'msg_retained', { roomId: 'room_other', taskId: 'task_other' });
    appendStoredReasoning(store, first.id, 'removed reasoning');
    appendStoredReasoning(store, second.id, 'retained reasoning');
    const plan = planRoomDeletion(store, first.roomId);
    assert.ok(plan.records.some((row) => row.kind === REASONING_INDEX_KIND && row.id === first.id));
    assert.ok(plan.records.some((row) => row.kind === REASONING_CHUNK_KIND));
    assert.ok(!plan.records.some((row) => row.id === second.id));
    store.fenceRoomDeletion(first.roomId, plan.records);
    await purgeRoomData(store, plan);
    assert.equal(store.get('messages', first.id), undefined);
    assert.equal(store.get(REASONING_INDEX_KIND, first.id), undefined);
    assert.equal(store.list(REASONING_CHUNK_KIND).length, 1);
    assert.equal(readAll(store, second.id), 'retained reasoning');
    assert.throws(() => appendStoredReasoning(store, first.id, 'late delta'), /not found/i);
  } finally {
    try {
      store.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test('encrypted transfer database inspection accepts valid chunks and rejects damaged chunks', async () => {
  const root = mkdtempSync(join(tmpdir(), 'loom-reasoning-archive-'));
  let store: Store | undefined;
  try {
    store = new Store(root);
    store.seed();
    const message = fixture(store, 'msg_export', { taskId: undefined });
    appendStoredReasoning(store, message.id, '保存内容😀'.repeat(1800));
    const chunk = store.list<{ id: string; text: string }>(REASONING_CHUNK_KIND)[0]!;
    store.close();
    await inspectArchiveDatabase(root, process.platform);
    store = new Store(root);
    store.patch<{ id: string; text: string }>(REASONING_CHUNK_KIND, chunk.id, { text: 'invalid' });
    store.close();
    await assert.rejects(inspectArchiveDatabase(root, process.platform), /invalid reasoning storage/);
  } finally {
    try {
      store?.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test('bounded migration retains skipped live messages and is idempotent across passes', () =>
  withStore((store) => {
    const old = fixture(store, 'msg_batch_old', { reasoning: 'legacy😀' });
    const live = fixture(store, 'msg_batch_live', { reasoning: 'still receiving', status: 'streaming' });
    const end = reasoningMigrationHighWater(store);
    let cursor = 0;
    let migrated = 0;
    let skipped = 0;
    for (;;) {
      const batch = migrateLegacyReasoningBatch(store, cursor, end, 2);
      assert.ok(batch.scanned <= 2);
      migrated += batch.migrated;
      skipped += batch.skipped;
      if (batch.done) break;
      assert.ok(batch.cursor > cursor);
      cursor = batch.cursor;
    }
    assert.equal(migrated, 1);
    assert.equal(skipped, 1);
    assert.equal(readAll(store, old.id), old.reasoning);
    assert.equal(store.get<Message>('messages', live.id)?.reasoning, live.reasoning);
    const repeated = migrateLegacyReasoningBatch(store, 0, reasoningMigrationHighWater(store), 256);
    assert.equal(repeated.migrated, 0);
  }));

test('lossless compression preserves every UTF-16 unit, answer, offset and archive validation', () =>
  withStore((store) => {
    const original = 'あ'.repeat(REASONING_CHUNK_UNITS - 1) + '😀' + '反復記録'.repeat(5000);
    const message = fixture(store, 'msg_compress', { reasoning: original });
    migrateMessageReasoning(store, message.id);
    const canonical = store.get('messages', message.id);
    const result = compressStoredReasoning(store, message.id);
    assert.ok(result.chunks > 0);
    assert.ok(result.savedBytes > 0);
    assert.equal(readAll(store, message.id), original);
    assert.deepEqual(store.get('messages', message.id), canonical);
    assert.deepEqual(compressStoredReasoning(store, message.id), { chunks: 0, savedBytes: 0 });
    validateReasoningArchiveRecord(store, REASONING_INDEX_KIND, message.id);
    const chunk = store.list<{ id: string; gzip?: string }>(REASONING_CHUNK_KIND).find((row) => row.gzip)!;
    validateReasoningArchiveRecord(store, REASONING_CHUNK_KIND, chunk.id);
    assert.throws(() => appendStoredReasoning(store, message.id, 'late'), /compressed/i);
    store.patch<{ id: string; gzip?: string }>(REASONING_CHUNK_KIND, chunk.id, { gzip: 'AAAA' });
    assert.throws(() => readStoredReasoningPage(store, message.id, 0), /damaged/);
  }));

test('compression rejects streaming reasoning without modifying the original', () =>
  withStore((store) => {
    const message = fixture(store, 'msg_compress_live', { status: 'streaming', reasoningStatus: 'streaming' });
    appendStoredReasoning(store, message.id, 'live'.repeat(1000));
    const chunks = store.list(REASONING_CHUNK_KIND);
    assert.throws(() => compressStoredReasoning(store, message.id), /settled/);
    assert.deepEqual(store.list(REASONING_CHUNK_KIND), chunks);
    assert.equal(readAll(store, message.id), 'live'.repeat(1000));
  }));

test('expiry preserves answer and explicit tombstone, rejects late writes and rolls back incomplete removal', () =>
  withStore((store) => {
    const original = '保存済みの推論'.repeat(6000);
    const message = fixture(store, 'msg_expire', { reasoning: original });
    migrateMessageReasoning(store, message.id);
    compressStoredReasoning(store, message.id);
    const canonical = store.get<Message>('messages', message.id)!;
    const before = store.list(REASONING_CHUNK_KIND);
    store.db.exec("CREATE TEMP TRIGGER reasoning_expire_failure BEFORE DELETE ON objects WHEN OLD.kind='reasoningChunks' AND json_extract(OLD.data,'$.ordinal')=1 BEGIN SELECT RAISE(ABORT,'fixture'); END;");
    assert.throws(() => expireStoredReasoning(store, message.id));
    assert.deepEqual(store.list(REASONING_CHUNK_KIND), before);
    assert.equal(readAll(store, message.id), original);
    store.db.exec('DROP TRIGGER reasoning_expire_failure;');
    const result = expireStoredReasoning(store, message.id, '2026-12-09T00:00:00.000Z');
    assert.ok(result.chunks > 0);
    assert.ok(result.savedBytes > 0);
    assert.equal(store.list(REASONING_CHUNK_KIND).length, 0);
    assert.deepEqual(store.get<Message>('messages', message.id), canonical);
    assert.equal(projectMessageReasoning(store, canonical, true).reasoningExpiredAt, '2026-12-09T00:00:00.000Z');
    assert.equal(projectMessageReasoning(store, canonical, false).reasoning, undefined);
    assert.throws(() => readStoredReasoningPage(store, message.id, 0), /retention policy/);
    assert.throws(() => appendStoredReasoning(store, message.id, 'late'), /expired/i);
    assert.deepEqual(expireStoredReasoning(store, message.id), { chunks: 0, savedBytes: 0 });
    validateReasoningArchiveRecord(store, REASONING_INDEX_KIND, message.id);
    // An expired record must not carry surviving private text in a transfer.
    store.put(REASONING_CHUNK_KIND, before[0] as { id: string });
    assert.throws(() => validateReasoningArchiveRecord(store, REASONING_CHUNK_KIND, (before[0] as { id: string }).id), /damaged/);
  }));
