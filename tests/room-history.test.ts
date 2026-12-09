import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message, Task } from '../src/shared/types.js';
import { Store } from '../src/server/store.js';
import { Controller } from '../src/server/controller.js';
import { SnapshotChanges } from '../src/server/snapshot-patches.js';
import { applyEvent } from '../src/client/api.js';
import { chronologicalRoomMessages, mergeOlderRoomPage, discardOtherRoomPages } from '../src/client/browser-history.js';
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

test('browser snapshot bounds the live window and retains explicitly loaded older pages', async () => {
  const root = mkdtempSync(join(tmpdir(), 'loom-browser-history-'));
  const store = new Store(root);
  let controller: Controller | undefined;
  try {
    store.seed();
    controller = new Controller(store);
    const stamp = '2026-01-01T00:00:00.000Z';
    const task: Task = {
      id: 'active_task', roomId: 'room_lounge', botId: 'bot_aster', rootTaskId: 'active_task',
      depth: 0, kind: 'chat', status: 'running', prompt: 'request', output: '',
      createdAt: stamp, updatedAt: stamp, inputTokens: 0, outputTokens: 0,
    };
    store.put('tasks', task);
    const add = (id: string, taskId?: string) => store.put('messages', {
      id, roomId: 'room_lounge', authorType: 'bot', authorId: 'bot_aster',
      body: 'answer ' + id, status: 'complete', createdAt: stamp,
      ...(taskId ? { taskId } : {}),
    } satisfies Message);
    add('old_active_1', task.id);
    add('old_active_2', task.id);
    for (let i = 0; i < 205; i++) add('m' + i);
    store.db.exec("UPDATE objects SET created_at='2026-01-01T00:00:00.000Z' WHERE kind='messages'");
    const initial = controller.getBrowserSnapshot();
    assert.equal(initial.messages.length, 101);
    assert.equal(initial.browserHistory?.rooms.room_lounge?.total, 207);
    assert.equal(controller.getSnapshot().messages.length, 207);
    assert.deepEqual(initial.browserHistory?.taskRuns[task.id]?.map((run) => run.id), ['old_active_1', 'old_active_2']);
    assert.ok(initial.messages.some(message => message.id === 'old_active_2'));
    const recent = chronologicalRoomMessages(initial, task.roomId, initial.messages);
    assert.equal(recent.length, 100);
    const before = recent[0]!.id;
    const loaded = mergeOlderRoomPage(initial, task.roomId, before, readRoomHistoryPage(store, task.roomId, before))!;
    assert.equal(chronologicalRoomMessages(loaded, task.roomId, loaded.messages).length, 200);
    const changes = new SnapshotChanges();
    const stop = store.observeChanges(change => changes.record(change));
    try {
      add('new_live');
      store.patch<Message>('messages', 'm0', { body: 'updated outside loaded window' });
    } finally { stop(); }
    const patch = controller.projectBrowserStatePatch(changes.flush(store, initial.queue));
    const next = applyEvent(loaded, { id: 1, type: 'state_patch', data: patch })!;
    const visible = chronologicalRoomMessages(next, task.roomId, next.messages);
    assert.equal(visible.length, 201);
    assert.equal(visible[0]?.id, 'm5');
    assert.equal(visible.at(-1)?.id, 'new_live');
    assert.ok(!next.messages.some(message => message.id === 'm0'));
    assert.equal(next.browserHistory?.rooms.room_lounge?.total, 208);
    assert.equal(controller.getSnapshot().messages.length, 208);
    const switched = discardOtherRoomPages(next, 'another_room')!;
    assert.equal(chronologicalRoomMessages(switched, task.roomId, switched.messages).length, 100);
    assert.equal(switched.messages.length, 101);
  } finally {
    if (controller) await controller.shutdown();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});


test('targeted model context preserves the legacy prompt projection and persisted ordering', async () => {
  const root = mkdtempSync(join(tmpdir(), 'loom-model-context-history-'));
  const store = new Store(root);
  let controller: Controller | undefined;
  try {
    store.seed();
    controller = new Controller(store);
    const { readRuntimeConversation, readRuntimeTask, readRuntimeRoom, readPendingApprovalTasks } =
      await import('../src/server/runtime/history-reads.js');
    const { roomConversationContext, taskRequestContext } = await import('../src/server/runtime/tools.js');
    const stamp = '2026-01-01T00:00:00.000Z';
    const parent: Task = {
      id: 'parent', roomId: 'room_lounge', botId: 'bot_nova', rootTaskId: 'parent',
      depth: 0, kind: 'chat', status: 'completed', prompt: 'original', output: 'done',
      createdAt: stamp, updatedAt: stamp, inputTokens: 0, outputTokens: 0,
    };
    const task: Task = { ...parent, id: 'child', botId: 'bot_aster', parentTaskId: parent.id, depth: 1, status: 'queued' };
    store.put('tasks', parent);
    store.put('tasks', task);
    store.put('tasks', { ...parent, id: 'other-task', roomId: 'other-room', rootTaskId: 'other-task' });
    for (let i = 0; i < 120; i++) {
      store.put('messages', {
        id: 'context_' + i, roomId: i % 5 === 0 ? 'other-room' : task.roomId,
        authorType: i % 3 === 0 ? 'user' : 'bot',
        authorId: i % 3 === 0 ? 'user' : parent.botId,
        taskId: i % 7 === 0 ? task.id : parent.id,
        status: i % 11 === 0 ? 'streaming' : 'complete',
        body: 'message ' + i,
        createdAt: stamp,
        ...(i % 3 === 0 ? { targetBotIds: [task.botId] } : {}),
      } satisfies Message);
    }
    store.db.exec("UPDATE objects SET created_at='2026-01-01T00:00:00.000Z' WHERE kind='messages'");
    const snapshot = controller.getSnapshot(true);
    for (const exclude of [undefined, task.id]) {
      const legacy = snapshot.messages.filter((message) => message.roomId === task.roomId &&
        message.status === 'complete' && (exclude === undefined || message.taskId !== exclude)).slice(-12);
      const scoped = readRuntimeConversation(controller, task, 12, exclude);
      assert.deepEqual(scoped.messages.map((message) => message.id), legacy.map((message) => message.id));
      assert.equal(roomConversationContext(scoped, scoped.messages, 2500, 14000),
        roomConversationContext(snapshot, legacy, 2500, 14000));
      assert.deepEqual(taskRequestContext(task, scoped), taskRequestContext(task, snapshot));
      assert.ok(!scoped.tasks.some((candidate) => candidate.id === 'other-task'));
    }
    const legacyStartup = snapshot.tasks.filter((candidate) => candidate.status === 'queued');
    assert.deepEqual(controller.getRuntimeStartupState().tasks, legacyStartup);
    store.put('approvals', { id: 'pending_approval', taskId: task.id, status: 'pending' });
    store.put('approvals', { id: 'old_approval', taskId: parent.id, status: 'approved' });
    controller.getSnapshot = () => { throw new Error('Unexpected full snapshot read'); };
    assert.equal(readRuntimeTask(controller, 'missing'), undefined);
    assert.equal(readRuntimeRoom(controller, 'missing'), undefined);
    assert.deepEqual([...readPendingApprovalTasks(controller)], [task.id]);
    assert.equal(readRuntimeConversation(controller, task, 12).messages.length, 12);
  } finally {
    try { await controller?.shutdown(); }
    finally { store.close(); rmSync(root, { recursive: true, force: true }); }
  }
});


test('scoped activity windows retain live work and retrieve exact historical runs through bounded pages', async () => {
  const root = mkdtempSync(join(tmpdir(), 'loom-activity-window-'));
  const store = new Store(root);
  let controller: Controller | undefined;
  try {
    store.seed();
    controller = new Controller(store);
    const { readRunActivityPage } = await import('../src/server/activity-history.js');
    const stamp = '2026-01-01T00:00:00.000Z';
    const task: Task = {
      id: 'past_task', roomId: 'room_lounge', botId: 'bot_aster', rootTaskId: 'past_task',
      depth: 0, kind: 'chat', status: 'completed', prompt: 'request', output: 'answer',
      createdAt: stamp, updatedAt: stamp, inputTokens: 0, outputTokens: 0,
    };
    const live: Task = { ...task, id: 'live_task', rootTaskId: 'live_task', status: 'running' };
    store.put('tasks', task);
    store.put('tasks', live);
    const run = (id: string, createdAt: string) => store.put('messages', {
      id, roomId: task.roomId, taskId: task.id, authorType: 'bot', authorId: task.botId,
      status: 'complete', body: 'answer', createdAt,
    } satisfies Message);
    run('past_run', stamp);
    run('next_run', '2026-01-02T00:00:00.000Z');
    const activity = (id: string, taskId: string, messageId?: string, createdAt = stamp) => store.put('activities', {
      id, roomId: task.roomId, botId: task.botId, taskId, messageId, title: id,
      detail: 'evidence', kind: 'tool', status: 'success', createdAt,
    });
    activity('a_live', live.id);
    for (let i = 0; i < 205; i++) activity('b_' + String(i).padStart(3, '0'), task.id, 'past_run');
    activity('c_legacy_past', task.id);
    activity('d_legacy_next', task.id, undefined, '2026-01-02T00:00:00.000Z');
    activity('e_next', task.id, 'next_run');
    for (let i = 0; i < 65; i++) activity('z_' + String(i).padStart(3, '0'), task.id, 'next_run');
    store.db.exec("UPDATE objects SET created_at='2026-01-01T00:00:00.000Z' WHERE kind='activities'");
    const initial = controller.getBrowserSnapshot();
    assert.equal(initial.browserHistory?.scopedActivities, true);
    assert.equal(initial.browserHistory?.activityTasks?.[task.id], true);
    assert.equal(initial.browserHistory?.activityTasks?.[live.id], true);
    assert.equal(initial.tasks.find((item) => item.id === task.id)?.output, '');
    assert.equal(initial.tasks.find((item) => item.id === task.id)?.browserOutputLength, task.output.length);
    assert.equal(controller.getSnapshot().tasks.find((item) => item.id === task.id)?.output, task.output);
    assert.equal(controller.getBrowserSnapshot(false).tasks.find((item) => item.id === task.id)?.output, task.output);
    const { readSavedTaskOutput, projectBrowserTask, readBrowserTasks } = await import('../src/server/task-output-history.js');
    assert.deepEqual(readBrowserTasks(store), store.list<Task>('tasks').map(projectBrowserTask));
    assert.equal(store.get<Task>('tasks', task.id)?.output, task.output);
    const { taskRunRefs } = await import('../src/server/room-history.js');
    assert.deepEqual(initial.browserHistory?.taskRuns[task.id], taskRunRefs(store, task.id));
    assert.deepEqual(readSavedTaskOutput(store, task.id), { taskId: task.id, roomId: task.roomId, output: task.output });
    assert.equal(initial.activities.length, 61);
    assert.equal(initial.activities[0]?.id, 'a_live');
    assert.ok(!initial.activities.some((item) => item.id === 'b_000'));
    assert.equal(controller.getSnapshot().activities.length, 274);
    assert.equal(controller.getBrowserSnapshot(false).activities.length, 274);
    const first = readRunActivityPage(store, task.id, 'past_run');
    const second = readRunActivityPage(store, task.id, 'past_run', first.nextBefore!);
    const third = readRunActivityPage(store, task.id, 'past_run', second.nextBefore!);
    assert.deepEqual([third.activities.length, second.activities.length, first.activities.length], [6, 100, 100]);
    assert.equal(third.nextBefore, null);
    assert.equal(third.activities[0]?.id, 'b_000');
    assert.equal(first.activities.at(-1)?.id, 'c_legacy_past');
    assert.equal(readRunActivityPage(store, task.id, 'next_run').activities.length, 67);
    assert.throws(() => readRunActivityPage(store, task.id, 'past_run', 'e_next'), /cursor/i);
    assert.throws(() => readRunActivityPage(store, live.id, 'past_run'), /not found/i);
    assert.throws(() => readRunActivityPage(store, task.id, 'past_run', undefined, 101), /page size/i);

    const changes = new SnapshotChanges();
    const stop = store.observeChanges((change) => changes.record(change));
    try {
      activity('zz_new', task.id, 'next_run');
      store.db.exec("UPDATE objects SET created_at='2026-01-03T00:00:00.000Z' WHERE id='zz_new'");
    } finally { stop(); }
    const patch = controller.projectBrowserStatePatch(changes.flush(store, initial.queue));
    const next = applyEvent(initial, { id: 1, type: 'state_patch', data: patch })!;
    assert.equal(next.activities.length, 61);
    assert.equal(next.activities.at(-1)?.id, 'zz_new');
    assert.equal(next.browserHistory?.activityTasks?.[task.id], true);
    assert.ok(next.activities.some((item) => item.id === 'a_live'));
    assert.equal(controller.getSnapshot().activities.length, 275);
  } finally {
    try { await controller?.shutdown(); }
    finally { store.close(); rmSync(root, { recursive: true, force: true }); }
  }
});
