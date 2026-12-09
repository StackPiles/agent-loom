import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message } from '../src/shared/types.js';
import { Store } from '../src/server/store.js';
import { readRoomHistoryPage } from '../src/server/room-history.js';
import { appendStoredReasoning } from '../src/server/reasoning-storage.js';

test('room history pages use storage order, remain bounded and reject another room cursor', () => {
  const root = mkdtempSync(join(tmpdir(), 'loom-history-page-'));
  const store = new Store(root);
  try {
    store.seed();
    for (let i = 0; i < 205; i++) {
      const message: Message = {
        id: 'message_' + i, roomId: 'room_lounge', authorType: 'bot', authorId: 'bot_aster',
        body: 'answer ' + i, status: 'complete', reasoningStatus: 'complete',
        createdAt: '2026-01-01T00:00:00.000Z',
      };
      store.put('messages', message);
    }
    const other = { ...store.get<Message>('messages', 'message_0')!, id: 'other', roomId: 'room_other' };
    store.put('messages', other);
    appendStoredReasoning(store, 'message_204', 'x'.repeat(10000));
    // Force timestamp ties; rowid determines instruction/reply ordering.
    store.db.exec("UPDATE objects SET created_at='2026-01-01T00:00:00.000Z' WHERE kind='messages'");
    const first = readRoomHistoryPage(store, 'room_lounge');
    assert.equal(first.messages.length, 100);
    assert.equal(first.messages[0]?.id, 'message_105');
    assert.equal(first.messages.at(-1)?.reasoning?.length, 4096);
    assert.equal(first.messages.at(-1)?.reasoningLength, 10000);
    const second = readRoomHistoryPage(store, 'room_lounge', first.nextBefore!);
    const third = readRoomHistoryPage(store, 'room_lounge', second.nextBefore!);
    assert.equal(second.messages.length, 100);
    assert.equal(third.messages.length, 5);
    assert.equal(third.hasMore, false);
    assert.equal(third.nextBefore, null);
    assert.deepEqual([...third.messages, ...second.messages, ...first.messages].map((m) => m.id),
      Array.from({ length: 205 }, (_, i) => 'message_' + i));
    assert.throws(() => readRoomHistoryPage(store, 'room_lounge', 'other'), /cursor/);
    assert.throws(() => readRoomHistoryPage(store, 'room_lounge', undefined, 101), /page size/);
    assert.throws(() => readRoomHistoryPage(store, 'missing'), /not found/i);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
