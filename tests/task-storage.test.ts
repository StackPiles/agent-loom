import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message, Room, Task } from '../src/shared/types.js';
import { Store } from '../src/server/store.js';
import { appendStoredReasoning, getStoredReasoningIndex, readStoredReasoningPage } from '../src/server/reasoning-storage.js';
import { createTaskStorage, taskStoragePolicy } from '../src/server/task-storage.js';
import { DEFAULT_TASK_STORAGE_POLICY } from '../src/shared/task-storage.js';

function withFixture(action: (ctx: ReturnType<typeof fixture>) => void) {
  const ctx = fixture();
  try { action(ctx); }
  finally {
    ctx.storage.shutdown();
    ctx.store.close();
    rmSync(ctx.dir, { recursive: true, force: true });
  }
}

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'loom-task-storage-'));
  const store = new Store(dir);
  store.seed();
  store.patch<Room>('rooms', 'room_lounge', { pinned: false });
  const stamp = '2026-01-01T00:00:00.000Z';
  let time = Date.parse('2026-12-09T00:00:00.000Z');
  let paused = false;
  let changes = 0;
  const storage = createTaskStorage({ store, changed: () => changes++, isPaused: () => paused, clock: () => time });
  const task: Task = {
    id: 'task_old', roomId: 'room_lounge', botId: 'bot_aster', prompt: 'original request',
    rootTaskId: 'task_old', depth: 0, kind: 'chat', status: 'completed',
    output: 'retained result', createdAt: stamp, updatedAt: stamp, completedAt: stamp,
    inputTokens: 10, outputTokens: 20,
  };
  const message: Message = {
    id: 'message_old', roomId: task.roomId, authorType: 'bot', authorId: task.botId,
    taskId: task.id, body: 'retained answer', status: 'complete', reasoningStatus: 'complete', createdAt: stamp,
  };
  store.put('tasks', task);
  store.put('messages', message);
  appendStoredReasoning(store, message.id, 'private reasoning'.repeat(500));
  return {
    dir, store, storage, task, message, get changes() { return changes; },
    advance: (ms: number) => { time += ms; },
    pause: (value: boolean) => { paused = value; },
    item: () => storage.list().items.find((item) => item.messageId === message.id)!,
  };
}

test('default policy compresses reversibly, deletion is opt-in and preserves canonical records', () =>
  withFixture(({ store, storage, task, message, item }) => {
    assert.deepEqual(taskStoragePolicy(store), DEFAULT_TASK_STORAGE_POLICY);
    assert.equal(item().canCompress, true);
    assert.equal(item().canDelete, true);
    const canonicalTask = store.get('tasks', task.id);
    const canonicalMessage = store.get('messages', message.id);
    const receipt = { id: 'receipt', taskId: task.id, status: 'completed', result: 'external receipt' };
    store.put('operations', receipt);
    assert.equal(storage.apply([message.id], 'compress').changed, 1);
    assert.ok(item().compressedAt);
    assert.equal(readStoredReasoningPage(store, message.id, 0)?.text, 'private reasoning'.repeat(500));
    assert.equal(storage.apply([message.id], 'delete').changed, 1);
    assert.ok(item().expiredAt);
    assert.deepEqual(store.get('tasks', task.id), canonicalTask);
    assert.deepEqual(store.get('messages', message.id), canonicalMessage);
    assert.deepEqual(store.get('operations', receipt.id), receipt);
    assert.equal(storage.apply([message.id], 'delete').skipped, 1);
  }));

test('cleanup rechecks protection, unfinished relatives, unresolved operations, and active work', () =>
  withFixture(({ store, storage, task, message, item }) => {
    storage.protect(task.id, true);
    assert.equal(item().block, 'protected');
    assert.equal(storage.apply([message.id], 'delete').skipped, 1);
    storage.protect(task.id, false);
    store.patch<Room>('rooms', task.roomId, { pinned: true });
    assert.equal(item().block, 'pinned_room');
    assert.equal(item().canCompress, true);
    assert.equal(item().canDelete, false);
    assert.equal(storage.apply([message.id], 'delete').skipped, 1);
    store.patch<Room>('rooms', task.roomId, { pinned: false });
    store.patch<Task>('tasks', task.id, { keepVisible: true });
    assert.equal(item().block, 'protected');
    assert.equal(storage.apply([message.id], 'delete').skipped, 1);
    store.patch<Task>('tasks', task.id, { keepVisible: false });
    store.patch<Message>('messages', message.id, { targetUser: true });
    assert.equal(item().block, 'unverified');
    assert.equal(storage.apply([message.id], 'delete').skipped, 1);
    store.patch<Message>('messages', message.id, { targetUser: undefined });
    const sibling = { ...task, id: 'child', parentTaskId: task.id, depth: 1, status: 'running' };
    store.put('tasks', sibling);
    assert.equal(item().block, 'related');
    assert.equal(storage.apply([message.id], 'delete').skipped, 1);
    store.remove('tasks', sibling.id);
    store.put('operations', { id: 'op', taskId: task.id, status: 'started' });
    assert.equal(item().block, 'pending');
    assert.equal(storage.apply([message.id], 'compress').skipped, 1);
    store.remove('operations', 'op');
    store.put('workItems', { id: 'work', roomId: task.roomId, sourceTaskId: task.id, status: 'paused' });
    assert.equal(item().block, 'work');
    assert.equal(storage.apply([message.id], 'delete').skipped, 1);
    store.remove('workItems', 'work');
    store.patch<Task>('tasks', task.id, { status: 'failed' });
    assert.equal(item().block, 'unfinished');
    assert.equal(storage.apply([message.id], 'delete').skipped, 1);
    assert.ok(!getStoredReasoningIndex(store, message.id)?.expiredAt);
  }));

test('viewing grace, policy validation and maintenance prevent destructive cleanup', () =>
  withFixture(({ storage, message, item, advance, pause }) => {
    storage.touch(message.id);
    assert.equal(item().block, 'viewing');
    assert.equal(storage.apply([message.id], 'delete').skipped, 1);
    advance(5 * 60_000 + 1);
    assert.equal(item().canDelete, true);
    assert.throws(() => storage.updateSettings({ ...DEFAULT_TASK_STORAGE_POLICY, deleteAfterDays: 1 }), /policy/);
    storage.updateSettings({ ...DEFAULT_TASK_STORAGE_POLICY, compressAfterDays: 3650, deleteAfterDays: 3650 });
    assert.equal(item().block, 'recent');
    assert.equal(storage.apply([message.id], 'delete').skipped, 1);
    pause(true);
    assert.throws(() => storage.apply([message.id], 'delete'), /unavailable/);
    assert.throws(() => storage.updateSettings(DEFAULT_TASK_STORAGE_POLICY), /unavailable/);
  }));
