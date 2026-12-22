import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/server/app.js';
import type { NewTask } from '../src/server/runtime/contract.js';
import type { WakeupInput } from '../src/server/work.js';
import { SUMMARY_BUDGET_FAILURE } from '../src/shared/context-recovery.js';
import { LEARNING_VERSION_CONFLICT } from '../src/shared/learning.js';
import type { Bot, Memory, Room, Task } from '../src/shared/types.js';
import type {
  WorkResumeEvidence,
  WorkResumeItem,
  WorkResumeResult,
} from '../src/shared/work-resume.js';
import {
  DEFAULT_AUTONOMOUS_WAKEUP_POLICY,
  type WorkItem,
  type Wakeup,
} from '../src/shared/work.js';

const initial = Date.parse('2030-01-15T07:50:00.000Z');
const due = Date.parse('2030-01-15T08:00:00.000Z');
const reservation: WakeupInput = {
  operation: 'upsert',
  key: 'review-result',
  name: 'Review pending result',
  purpose: 'Finish the room’s requested review.',
  reason: 'The result arrives later.',
  prompt: 'Read result.txt and report the outcome.',
  schedule: {
    type: 'once',
    dateTime: '2030-01-15T08:00',
    timeZone: 'UTC',
    missedRunPolicy: 'run_once',
  },
  checkpoint: {
    summary: 'Waiting for input',
    completed: 'Initial inspection finished',
    nextStep: 'Read result.txt',
    references: ['result.txt'],
    doneWhen: 'The review is reported',
    uncertainActions: [],
  },
};

async function fixture(t: TestContext, enabled = true) {
  t.mock.timers.enable({ apis: ['Date'], now: initial });
  const dataDir = await mkdtemp(join(tmpdir(), 'loom-autonomous-work-'));
  const started: string[] = [];
  const stopped: string[] = [];
  const runtimeFactory = () => ({
    start(task: Task) {
      started.push(task.id);
    },
    async stop(taskId: string) {
      stopped.push(taskId);
    },
    async shutdown() {},
    queueState: () => ({ active: 0, waiting: 0 }),
  });
  const f = await createApp({
    dataDir,
    scheduler: false,
    runtimeFactory,
  });
  let running = f;
  await f.app.ready();
  f.store.put('settings', { ...f.store.settings(), id: 'main', demoMode: true, maxHandoffs: null });
  if (enabled)
    f.store.patch<Room>('rooms', 'room_lounge', {
      autonomousWakeups: { ...DEFAULT_AUTONOMOUS_WAKEUP_POLICY, mode: 'room' },
    });
  t.after(async () => {
    await running.app.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  function task(patch: Partial<NewTask> = {}) {
    return f.controller.enqueueTask({
      roomId: 'room_lounge',
      botId: 'bot_aster',
      prompt: 'Continue the review',
      ...patch,
    });
  }
  function schedule(source = task(), patch: Partial<WakeupInput> = {}) {
    return { source, ...f.controller.manageWakeup(source.id, { ...reservation, ...patch }) };
  }
  return {
    ...f,
    dataDir,
    started,
    stopped,
    task,
    schedule,
    async restart() {
      await running.app.close();
      running = await createApp({ dataDir, scheduler: false, runtimeFactory });
      await running.app.ready();
      return running;
    },
    async tick(instance = f) {
      instance.scheduler.start();
      await instance.scheduler.stop();
    },
    advance(time: number) {
      t.mock.timers.setTime(time);
    },
    work(id: string) {
      return f.store.get<WorkItem>('workItems', id)!;
    },
    selection(work: WorkItem, ...tasks: Task[]): WorkResumeItem {
      return {
        workId: work.id,
        baseRevision: running.store.get<WorkItem>('workItems', work.id)!.revision,
        tasks: tasks.length
          ? tasks.map(({ id }) => ({ id, updatedAt: running.controller.getTask(id)!.updatedAt }))
          : undefined,
      };
    },
    async preview(...workIds: string[]): Promise<WorkResumeEvidence[]> {
      const response = await running.app.inject({
        method: 'POST',
        url: '/api/work-items/resume/preview',
        payload: { workIds },
      });
      assert.equal(response.statusCode, 200, response.body);
      return response.json().reviews;
    },
    async resume(...items: WorkResumeItem[]): Promise<WorkResumeResult[]> {
      const response = await running.app.inject({
        method: 'POST',
        url: '/api/work-items/resume',
        payload: { items },
      });
      assert.equal(response.statusCode, 200, response.body);
      return response.json().results;
    },
    wake(id: string) {
      return f.store.get<Wakeup>('wakeups', id)!;
    },
    tasks() {
      return f.store.list<Task>('tasks');
    },
    complete(id: string) {
      f.controller.updateTask(id, { status: 'completed', completedAt: new Date().toISOString() });
    },
  };
}

test('legacy rooms stay off, expose empty work state and validate owner policy changes', async (t) => {
  const f = await fixture(t, false);
  const snapshot = (await f.app.inject({ method: 'GET', url: '/api/state' })).json();
  assert.equal(
    snapshot.rooms.find((room: Room) => room.id === 'room_lounge').autonomousWakeups,
    undefined,
  );
  assert.deepEqual(snapshot.workItems, []);
  assert.deepEqual(snapshot.wakeups, []);
  assert.throws(() => f.schedule(), /disabled/);
  const invalid = await f.app.inject({
    method: 'PATCH',
    url: '/api/rooms/room_lounge',
    payload: {
      autonomousWakeups: { ...DEFAULT_AUTONOMOUS_WAKEUP_POLICY, mode: 'room', maxRunsPerHour: 0 },
    },
  });
  assert.equal(invalid.statusCode, 400);
  const valid = await f.app.inject({
    method: 'PATCH',
    url: '/api/rooms/room_lounge',
    payload: {
      autonomousWakeups: { ...DEFAULT_AUTONOMOUS_WAKEUP_POLICY, mode: 'self' },
    },
  });
  assert.equal(valid.statusCode, 200);
  assert.equal(valid.json().autonomousWakeups.mode, 'self');
  const created = f.schedule();
  assert.equal(created.work.createdByBotId, 'bot_aster');
});

test('one-time wake-up admits an ordinary task atomically and carries work/run identity through a teammate handoff', async (t) => {
  const f = await fixture(t);
  const { source, work, wakeup } = f.schedule(f.task({ kind: 'automation' }), {
    botHandle: 'nova',
  });
  f.advance(due);
  f.controller.work.tick();
  assert.equal(f.tasks().length, 1, 'an unfinished source must hold its continuation');
  f.complete(source.id);
  f.controller.work.tick();
  const dispatched = f.wake(wakeup.id);
  assert.equal(dispatched.status, 'dispatched');
  assert.equal(dispatched.nextRunAt, undefined);
  const next = f.store.get<Task>('tasks', dispatched.lastTaskId!)!;
  assert.equal(next.botId, 'bot_nova');
  assert.equal(next.kind, 'automation');
  assert.equal(next.workId, work.id);
  assert.equal(next.workRunId, source.rootTaskId);
  assert.equal(next.wakeupId, wakeup.id);
  assert.match(next.prompt, /Waiting for input/);
  assert.match(next.prompt, /not a new user authorization/);
  const child = f.task({ parentTaskId: next.id, botId: 'bot_aster' });
  assert.equal(child.workId, work.id);
  assert.equal(child.workRunId, next.workRunId);
  f.controller.work.tick();
  assert.equal(f.tasks().length, 3, 'the consumed reservation cannot admit twice');
});

test('pending checks survive a legacy checkpoint update and database restart before a teammate wakes', async (t) => {
  const f = await fixture(t);
  const { source, work, wakeup } = f.schedule(undefined, { botHandle: 'nova' });
  const pendingChecks = ['Read the review status later.', 'Confirm the teammate ledger update.'];
  const saved = await f.controller.manageWork(source.id, {
    operation: 'update',
    workId: work.id,
    baseRevision: work.revision,
    checkpoint: { ...reservation.checkpoint!, pendingChecks },
  });
  const legacyUpdate = await f.controller.manageWork(source.id, {
    operation: 'update',
    workId: work.id,
    baseRevision: saved.revision,
    checkpoint: { ...reservation.checkpoint!, completed: 'The initial submission is verified.' },
  });
  assert.deepEqual(legacyUpdate.checkpoint.pendingChecks, pendingChecks);
  f.complete(source.id);

  const reopened = await f.restart();
  assert.deepEqual(reopened.store.get<WorkItem>('workItems', work.id), legacyUpdate);
  assert.equal(reopened.store.get<Wakeup>('wakeups', wakeup.id)?.status, 'scheduled');
  const snapshot = (await reopened.app.inject({ method: 'GET', url: '/api/state' })).json();
  assert.deepEqual(
    snapshot.workItems.find((item: WorkItem) => item.id === work.id).checkpoint.pendingChecks,
    pendingChecks,
  );
  f.advance(due);
  reopened.controller.work.tick();
  const dispatched = reopened.store.get<Wakeup>('wakeups', wakeup.id)!;
  assert.equal(dispatched.status, 'dispatched');
  const next = reopened.store.get<Task>('tasks', dispatched.lastTaskId!)!;
  assert.equal(next.botId, 'bot_nova');
  assert.equal(next.workId, work.id);
  for (const check of pendingChecks) assert.ok(next.prompt.includes(check));
  assert.equal(reopened.store.list('approvals').length, 0);
  assert.equal(reopened.store.get<WorkItem>('workItems', work.id)?.status, 'active');
});

test('owner resume preserves pending checks omitted by older clients and honors an explicit empty list', async (t) => {
  const f = await fixture(t);
  const pendingChecks = ['Inspect the publication date on the next wake.'];
  const { source, work, wakeup } = f.schedule(undefined, {
    checkpoint: { ...reservation.checkpoint!, pendingChecks },
  });
  f.complete(source.id);
  await f.controller.work.changeStatus(work.id, 'paused');
  const legacyResume = await f.app.inject({
    method: 'POST',
    url: `/api/work-items/${work.id}/resume`,
    payload: { checkpoint: reservation.checkpoint },
  });
  assert.equal(legacyResume.statusCode, 200, legacyResume.body);
  assert.deepEqual(legacyResume.json().checkpoint.pendingChecks, pendingChecks);
  assert.equal(f.wake(wakeup.id).status, 'scheduled');

  await f.controller.work.changeStatus(work.id, 'paused');
  const cleared = await f.app.inject({
    method: 'POST',
    url: `/api/work-items/${work.id}/resume`,
    payload: { checkpoint: { ...reservation.checkpoint, pendingChecks: [] } },
  });
  assert.equal(cleared.statusCode, 200, cleared.body);
  assert.deepEqual(cleared.json().checkpoint.pendingChecks, []);
  assert.equal(cleared.json().status, 'active');
});

test('batch resume requires a current outcome review but no comment, and tasks are opt-in', async (t) => {
  const f = await fixture(t);
  const { source, work } = f.schedule();
  const paused = f.schedule();
  await f.controller.work.changeStatus(paused.work.id, 'paused');
  const checkpoint = {
    ...work.checkpoint,
    pendingChecks: ['Check for a reply later.'],
    uncertainActions: ['Was draft_1 delivered?'],
  };
  const blocked = await f.controller.manageWork(source.id, {
    operation: 'update',
    workId: work.id,
    baseRevision: work.revision,
    checkpoint,
  });
  f.store.put('mailDrafts', { id: 'draft_1', status: 'unknown' });
  f.controller.saveOperation({
    key: 'unconfirmed-delivery',
    taskId: source.id,
    toolName: 'send_mail',
    args: { draftId: 'draft_1' },
    status: 'failed',
    uncertainty: { kind: 'mail', draftId: 'draft_1' },
    updatedAt: new Date().toISOString(),
  });
  const receipt = () => f.controller.getOperation('unconfirmed-delivery')!.uncertainty!;
  f.controller.updateTask(source.id, { status: 'failed' });
  const selection = f.selection(work);
  const previews = await f.preview(paused.work.id, work.id);
  assert.equal(previews.length, 1);
  const [{ workId, receiptVersion, operations }] = previews;
  assert.equal(workId, work.id);
  assert.deepEqual(operations, [
    {
      taskId: source.id,
      toolName: 'send_mail',
      draftId: 'draft_1',
      updatedAt: new Date().toISOString(),
    },
  ]);
  const [missing, success] = await f.resume(selection, f.selection(paused.work));
  assert.ok(missing.error);
  assert.deepEqual(success, { workId: paused.work.id, queuedTaskIds: [] });
  assert.equal(f.work(paused.work.id).status, 'active');
  assert.equal(f.controller.getTask(paused.source.id)?.status, 'stopped');
  assert.ok((await f.resume({ ...selection, review: {} }))[0].error);
  const review = { receiptVersion };
  const [stale] = await f.resume({ ...selection, baseRevision: work.revision, review });
  assert.ok(stale.error);
  assert.deepEqual(f.work(work.id), blocked);
  assert.equal(receipt().reviewedAt, undefined);

  const [reviewed] = await f.resume({ ...selection, review });
  assert.deepEqual(reviewed, { workId: work.id, queuedTaskIds: [] });
  assert.deepEqual(f.work(work.id).checkpoint, { ...checkpoint, uncertainActions: [] });
  assert.ok(f.work(work.id).reviewedAt);
  assert.equal(receipt().reviewedAt, f.work(work.id).reviewedAt);
  assert.equal(f.store.get<{ status: string }>('mailDrafts', 'draft_1')?.status, 'unknown');
  assert.equal(f.controller.getTask(source.id)?.status, 'failed');
  f.advance(initial + 1);
  await f.controller.work.changeStatus(work.id, 'paused');
  assert.deepEqual(await f.preview(work.id), []);
  const [historical] = await f.resume(f.selection(work, source));
  assert.ok(historical.error, 'a later pause must not resurrect a previously reviewed failure');
  assert.equal(f.work(work.id).status, 'paused');
});

test('review cannot bypass a pending or unknown send without a durable mail marker', async (t) => {
  const f = await fixture(t);
  const { work, source } = f.schedule();
  f.controller.updateTask(source.id, { status: 'interrupted' });
  f.controller.saveOperation({
    key: 'unmarked-delivery',
    taskId: source.id,
    toolName: 'send_mail',
    args: { draftId: 'draft_1' },
    status: 'failed',
    updatedAt: new Date().toISOString(),
  });
  const selection = f.selection(work, source);
  for (const status of ['sending', 'unknown']) {
    f.store.put('mailDrafts', { id: 'draft_1', status });
    const [evidence] = await f.preview(work.id);
    const [rejected] = await f.resume({
      ...selection,
      ...(evidence ? { review: { receiptVersion: evidence.receiptVersion } } : {}),
    });
    assert.ok(rejected.error);
    assert.equal(f.work(work.id).reviewedAt, undefined);
    assert.equal(f.controller.getTask(source.id)?.status, 'interrupted');
  }
});

test('batch resume rechecks failed effects that are missing from the checkpoint', async (t) => {
  const f = await fixture(t);
  const { source, work } = f.schedule();
  const sibling = f.task({ parentTaskId: source.id, botId: 'bot_nova' });
  f.complete(sibling.id);
  f.controller.updateTask(source.id, { status: 'failed' });
  const selection = f.selection(work, source);
  const receipt = {
    key: 'prior-click',
    taskId: sibling.id,
    toolName: 'browser_use',
    args: { operation: 'click', uid: 'private target' },
    status: 'failed' as const,
    result: 'private result',
    updatedAt: new Date().toISOString(),
  };
  f.controller.saveOperation({
    ...receipt,
    key: 'not-dispatched',
    result:
      'The Chrome operation timed out. No page action was issued; obtain a fresh snapshot before continuing. Stage: preflight; elapsed: 34543 ms.',
  });
  assert.deepEqual(await f.preview(work.id), []);
  f.controller.saveOperation(receipt);
  const [before] = await f.preview(work.id);
  assert.deepEqual(before.operations, [
    { taskId: sibling.id, toolName: 'browser_use', updatedAt: receipt.updatedAt },
  ]);
  assert.ok((await f.resume(selection))[0].error);
  // Another receipt can arrive without changing the work or the selected task.
  f.controller.saveOperation({ ...receipt, key: 'late-write', toolName: 'write_file' });
  const [stale] = await f.resume({
    ...selection,
    review: { receiptVersion: before.receiptVersion },
  });
  assert.ok(stale.error);
  assert.equal(f.work(work.id).reviewedAt, undefined);
  assert.equal(f.controller.getTask(source.id)?.status, 'failed');
  const [current] = await f.preview(work.id);
  assert.equal(current.operations.length, 2);
  assert.notEqual(current.receiptVersion, before.receiptVersion);
  const [success] = await f.resume({
    ...selection,
    review: { receiptVersion: current.receiptVersion },
  });
  assert.deepEqual(success.queuedTaskIds, [source.id]);
  assert.equal(f.controller.getOperation(receipt.key)?.status, 'failed');
  assert.equal(f.controller.getOperation('late-write')?.status, 'failed');
});

test('a restarted work can resume after inspecting an orphaned operation without repeating it', async (t) => {
  const f = await fixture(t);
  const { source, work } = f.schedule();
  f.controller.updateTask(source.id, { status: 'running' });
  const receipt = {
    key: 'orphan-click',
    taskId: source.id,
    toolName: 'browser_use',
    args: { operation: 'click' },
    status: 'started' as const,
    updatedAt: new Date().toISOString(),
  };
  f.controller.saveOperation(receipt);
  f.advance(initial + 1);
  const restarted = await f.restart();
  f.started.length = 0;
  const selection = f.selection(work);
  const [evidence] = await f.preview(work.id);
  assert.equal(evidence.operations[0].taskId, source.id);
  assert.ok((await f.resume(selection))[0].error);
  const [reviewed] = await f.resume({
    ...selection,
    review: { receiptVersion: evidence.receiptVersion },
  });
  assert.deepEqual(reviewed, { workId: work.id, queuedTaskIds: [] });
  assert.equal(restarted.store.get<WorkItem>('workItems', work.id)?.status, 'active');
  assert.equal(restarted.controller.getTask(source.id)?.status, 'interrupted');
  assert.equal(restarted.controller.getOperation(receipt.key)?.status, 'started');
  assert.deepEqual(f.started, []);
});

test('batch resume commits each work and all its selected tasks together before dispatch', async (t) => {
  const f = await fixture(t);
  const { source, work } = f.schedule();
  const child = f.task({ parentTaskId: source.id, botId: 'bot_nova' });
  const other = f.schedule();
  const blocked = await f.controller.manageWork(source.id, {
    operation: 'update',
    workId: work.id,
    baseRevision: work.revision,
    checkpoint: { ...work.checkpoint, uncertainActions: ['Check the saved draft.'] },
  });
  f.started.length = 0;
  f.controller.updateTask(source.id, { status: 'failed' });
  f.controller.updateTask(child.id, { status: 'interrupted' });
  f.controller.updateTask(other.source.id, { status: 'failed' });
  const review = { summary: 'Draft saved', nextStep: 'Read the draft' };
  const selection = { ...f.selection(work, source, child), review };
  f.store.patch<Bot>('bots', child.botId, { enabled: false });
  const [failure, success] = await f.resume(selection, f.selection(other.work, other.source));
  assert.ok(failure.error);
  assert.deepEqual(failure.queuedTaskIds, []);
  assert.deepEqual(f.work(work.id), blocked);
  assert.equal(f.controller.getTask(source.id)?.status, 'failed');
  assert.equal(f.controller.getTask(child.id)?.status, 'interrupted');
  assert.deepEqual(success, { workId: other.work.id, queuedTaskIds: [other.source.id] });
  assert.deepEqual(f.started, [other.source.id]);

  f.store.patch<Bot>('bots', child.botId, { enabled: true });
  const [resumed] = await f.resume(selection);
  assert.deepEqual(resumed, { workId: work.id, queuedTaskIds: [source.id, child.id] });
  assert.equal(f.work(work.id).status, 'active');
  assert.deepEqual(f.work(work.id).checkpoint, { ...work.checkpoint, ...review });
  assert.equal(f.controller.getTask(child.id)?.workRunId, source.rootTaskId);
  assert.equal(f.controller.getTask(child.id)?.parentTaskId, source.id);
  assert.equal(f.tasks().length, 3);
  assert.ok((await f.resume(selection))[0].error, 'replaying the request must not queue twice');
  assert.deepEqual(f.started, [other.source.id, source.id, child.id]);
  // The current blocker can fail again at the same instant as the previous review.
  f.controller.updateTask(source.id, { status: 'failed' });
  const [retry] = await f.resume(f.selection(work, source));
  assert.deepEqual(retry.queuedTaskIds, [source.id]);
});

test('batch resume rejects foreign, stopped, archived or stale tasks and in-flight effects', async (t) => {
  const f = await fixture(t);
  const { source, work } = f.schedule();
  const stopped = f.task({ parentTaskId: source.id, botId: 'bot_nova' });
  const foreign = f.schedule();
  f.controller.updateTask(source.id, { status: 'failed' });
  f.controller.updateTask(stopped.id, { status: 'stopped' });
  f.controller.updateTask(foreign.source.id, { status: 'failed' });
  const blocked = f.work(work.id);
  const stale = f.selection(work, source);
  const duplicate = await f.app.inject({
    method: 'POST',
    url: '/api/work-items/resume',
    payload: { items: [stale, stale] },
  });
  assert.equal(duplicate.statusCode, 400);
  assert.deepEqual(f.work(work.id), blocked);
  f.advance(initial + 1);
  f.controller.updateTask(source.id, { status: 'interrupted' });
  for (const item of [f.selection(work, foreign.source), f.selection(work, stopped), stale])
    assert.ok((await f.resume(item))[0].error);
  f.store.patch<Task>('tasks', source.id, { archivedAt: new Date().toISOString() });
  assert.ok((await f.resume(f.selection(work, source)))[0].error);
  f.store.patch<Task>('tasks', source.id, { archivedAt: undefined });
  const abort = new AbortController();
  const approval = f.controller.requestApproval(
    {
      taskId: stopped.id,
      roomId: stopped.roomId,
      botId: stopped.botId,
      toolName: 'write_file',
      target: 'review.txt',
      summary: 'Save review',
      args: {},
    },
    abort.signal,
  );
  assert.ok((await f.resume(f.selection(work, source)))[0].error);
  abort.abort();
  assert.equal(await approval, false);
  f.controller.saveOperation({
    key: 'unresolved-click',
    taskId: source.id,
    toolName: 'browser_use',
    args: { operation: 'click' },
    status: 'started',
    updatedAt: new Date().toISOString(),
  });
  assert.ok((await f.resume(f.selection(work, source)))[0].error);
  assert.deepEqual(f.work(work.id), blocked);
  assert.equal(f.controller.getTask(source.id)?.status, 'interrupted');
  assert.equal(f.controller.getTask(foreign.source.id)?.status, 'failed');
  f.controller.saveOperation({
    ...f.controller.getOperation('unresolved-click')!,
    status: 'completed',
  });
  const [resolved] = await f.resume(f.selection(work, source));
  assert.deepEqual(resolved.queuedTaskIds, [source.id]);
});

test('recurring work uses a fresh occurrence only at each calendar dispatch and coalesces missed days', async (t) => {
  const f = await fixture(t);
  const { source, wakeup } = f.schedule(undefined, {
    workKind: 'standing',
    schedule: { type: 'daily', time: '08:00', timeZone: 'UTC', missedRunPolicy: 'run_once' },
  });
  f.complete(source.id);
  f.advance(due);
  f.controller.work.tick();
  const first = f.store.get<Task>('tasks', f.wake(wakeup.id).lastTaskId!)!;
  assert.notEqual(first.workRunId, source.rootTaskId);
  f.complete(first.id);
  f.advance(Date.parse('2030-01-18T08:00:05.000Z'));
  f.controller.work.tick();
  const second = f.store.get<Task>('tasks', f.wake(wakeup.id).lastTaskId!)!;
  assert.notEqual(second.workRunId, first.workRunId);
  assert.equal(f.tasks().length, 3, 'missed days must not become a catch-up backlog');
  assert.equal(f.wake(wakeup.id).nextRunAt, '2030-01-19T08:00:00.000Z');
});

test('due reservations are admitted by reserved time before creation order', async (t) => {
  const f = await fixture(t);
  const later = f.schedule(undefined, {
    schedule: { ...reservation.schedule!, dateTime: '2030-01-15T08:10' },
  });
  f.advance(initial + 1);
  const earlier = f.schedule();
  f.complete(later.source.id);
  f.complete(earlier.source.id);

  f.advance(due + 10 * 60_000);
  f.controller.work.tick();
  assert.equal(
    f.wake(earlier.wakeup.id).status,
    'dispatched',
    'an older reserved occurrence must not lose the room slot to an earlier-created record',
  );
  assert.equal(f.wake(later.wakeup.id).status, 'scheduled');
  assert.equal(f.wake(later.wakeup.id).nextRunAt, '2030-01-15T08:10:00.000Z');

  f.complete(f.wake(earlier.wakeup.id).lastTaskId!);
  f.advance(due + 15 * 60_000);
  f.controller.work.tick();
  assert.equal(f.wake(later.wakeup.id).status, 'dispatched');
  assert.equal(f.tasks().filter((task) => task.kind === 'automation').length, 2);
});

test('a recurring reservation cannot keep starving an older unserved occurrence', async (t) => {
  const f = await fixture(t);
  const recurring = f.schedule(undefined, {
    workKind: 'standing',
    schedule: { type: 'daily', time: '08:00', timeZone: 'UTC', missedRunPolicy: 'run_once' },
  });
  f.advance(initial + 1);
  const once = f.schedule();
  f.complete(recurring.source.id);
  f.complete(once.source.id);
  // Changing a room's interval after reservations exist is supported. With one
  // slot each day, creation order would let this daily record monopolize it.
  f.store.patch<Room>('rooms', 'room_lounge', {
    autonomousWakeups: {
      ...DEFAULT_AUTONOMOUS_WAKEUP_POLICY,
      mode: 'room',
      minIntervalMinutes: 1440,
    },
  });

  f.advance(due);
  f.controller.work.tick();
  const firstRun = f.wake(recurring.wakeup.id).lastTaskId;
  assert.ok(firstRun, 'creation order is a deterministic tie-break for equal reserved times');
  assert.equal(f.wake(once.wakeup.id).status, 'scheduled');
  f.complete(firstRun);

  f.advance(due + 86_400_000);
  f.controller.work.tick();
  assert.equal(
    f.wake(once.wakeup.id).status,
    'dispatched',
    "yesterday's unserved occurrence must run before the recurring reservation's next day",
  );
  assert.equal(f.wake(recurring.wakeup.id).lastTaskId, firstRun);
  assert.equal(f.wake(recurring.wakeup.id).nextRunAt, '2030-01-16T08:00:00.000Z');
  f.complete(f.wake(once.wakeup.id).lastTaskId!);

  f.advance(due + 2 * 86_400_000);
  f.controller.work.tick();
  assert.notEqual(f.wake(recurring.wakeup.id).lastTaskId, firstRun);
  assert.equal(f.wake(recurring.wakeup.id).nextRunAt, '2030-01-18T08:00:00.000Z');
  assert.equal(f.tasks().filter((task) => task.kind === 'automation').length, 3);
});

test('equal reserved and creation times keep a stable reservation order across room slots', async (t) => {
  const f = await fixture(t);
  const reservations = [f.schedule(), f.schedule(), f.schedule()];
  for (const item of reservations) f.complete(item.source.id);
  const expected = reservations.map((item) => item.wakeup.id).sort();

  for (const [index, wakeupId] of expected.entries()) {
    f.advance(due + index * DEFAULT_AUTONOMOUS_WAKEUP_POLICY.minIntervalMinutes * 60_000);
    f.controller.work.tick();
    const dispatched = f.wake(wakeupId);
    assert.equal(dispatched.status, 'dispatched');
    assert.equal(dispatched.lastRunAt, new Date(Date.now()).toISOString());
    assert.equal(
      f.tasks().filter((task) => task.kind === 'automation').length,
      index + 1,
      'stable tie-breaking must still respect room dispatch spacing',
    );
    f.complete(dispatched.lastTaskId!);
  }
});

test('held earlier occurrences do not prevent eligible work in their room or another room', async (t) => {
  const f = await fixture(t);
  const busy = f.schedule();
  const blocked = f.schedule();
  const retrying = f.schedule();
  f.complete(blocked.source.id);
  f.complete(retrying.source.id);
  f.store.patch<WorkItem>('workItems', blocked.work.id, { status: 'blocked' });
  f.store.patch<Wakeup>('wakeups', retrying.wakeup.id, {
    retryAfter: new Date(due + 6 * 60_000).toISOString(),
  });
  const schedule = { ...reservation.schedule!, dateTime: '2030-01-15T08:05' };
  const eligible = f.schedule(undefined, { schedule });
  f.complete(eligible.source.id);
  f.store.put<Room>('rooms', {
    ...f.store.get<Room>('rooms', 'room_lounge')!,
    id: 'room_other',
    name: 'Independent room',
  });
  const other = f.schedule(f.task({ roomId: 'room_other' }), { schedule });
  f.complete(other.source.id);

  f.advance(due + 5 * 60_000);
  f.controller.work.tick();
  for (const held of [busy, blocked, retrying])
    assert.equal(f.wake(held.wakeup.id).status, 'scheduled');
  for (const ready of [eligible, other]) assert.equal(f.wake(ready.wakeup.id).status, 'dispatched');
  assert.equal(f.tasks().filter((task) => task.kind === 'automation').length, 2);
});

test('a missed one-time reservation is visible as missed without inventing a task', async (t) => {
  const f = await fixture(t);
  const { source, wakeup, work } = f.schedule(undefined, {
    schedule: { ...reservation.schedule!, missedRunPolicy: 'skip' },
  });
  f.complete(source.id);
  f.advance(due + 60_000);
  f.controller.work.tick();
  assert.equal(f.wake(wakeup.id).status, 'missed');
  assert.equal(f.wake(wakeup.id).nextRunAt, undefined);
  assert.equal(f.tasks().length, 1);
  assert.equal(f.work(work.id).status, 'active');
});

test('room hourly admission budget holds due reservations until the rolling window frees capacity', async (t) => {
  const f = await fixture(t);
  f.store.patch<Room>('rooms', 'room_lounge', {
    autonomousWakeups: { ...DEFAULT_AUTONOMOUS_WAKEUP_POLICY, mode: 'room', maxRunsPerHour: 1 },
  });
  const { source, work, wakeup } = f.schedule();
  f.complete(source.id);
  f.advance(due);
  f.controller.work.tick();
  assert.equal(f.work(work.id).status, 'active');
  assert.equal(f.wake(wakeup.id).status, 'scheduled');
  assert.equal(f.wake(wakeup.id).nextRunAt, new Date(due).toISOString());
  assert.match(f.wake(wakeup.id).lastError!, /hourly/);
  assert.equal(f.tasks().length, 1);
  f.advance(initial + 3_600_001);
  f.controller.work.tick();
  assert.equal(f.tasks().length, 2);
  assert.equal(f.wake(wakeup.id).status, 'dispatched');
});

test('an admission failure after persistence rolls back both task and reservation consumption', async (t) => {
  const f = await fixture(t);
  const { source, work, wakeup } = f.schedule();
  f.complete(source.id);
  f.advance(due);
  const enqueue = f.controller.enqueueTask;
  const mock = t.mock.method(f.controller, 'enqueueTask', (input: NewTask) => {
    enqueue(input);
    throw new Error('Fixture admission failed after its task write');
  });
  f.controller.work.tick();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(f.tasks().length, 1);
  assert.equal(f.wake(wakeup.id).status, 'scheduled');
  assert.equal(f.wake(wakeup.id).lastTaskId, undefined);
  assert.equal(f.work(work.id).status, 'blocked');
  assert.equal(f.started.filter((id) => id !== source.id).length, 0);
  mock.mock.restore();
  assert.equal(
    (await f.app.inject({ method: 'POST', url: `/api/work-items/${work.id}/resume` })).statusCode,
    200,
  );
  f.advance(due + 60_000);
  f.controller.work.tick();
  assert.equal(f.tasks().length, 2);
  assert.equal(f.wake(wakeup.id).status, 'dispatched');
});

test('an existing blocked work retries the same task twice with backoff across restart', async (t) => {
  const f = await fixture(t);
  const { source, work, wakeup } = f.schedule();
  const timeout =
    'The model stopped producing output for 60 seconds. The partial response is preserved.';
  await Promise.resolve();
  f.controller.updateTask(source.id, { status: 'failed', error: timeout });
  assert.equal(f.work(work.id).status, 'blocked');

  const reopened = await f.restart();
  const savedTask = () => reopened.store.get<Task>('tasks', source.id)!;
  const savedWork = () => reopened.store.get<WorkItem>('workItems', work.id)!;
  f.advance(initial + 59_999);
  await f.tick(reopened);
  assert.equal(savedTask().status, 'failed');
  assert.equal(savedWork().status, 'blocked');

  f.advance(initial + 60_000);
  await f.tick(reopened);
  assert.equal(savedTask().status, 'queued');
  assert.equal(savedTask().automaticRetryAttempts, 1);
  assert.equal(savedTask().id, source.id);
  assert.equal(savedTask().workRunId, source.rootTaskId);
  assert.equal(savedWork().status, 'active');
  assert.equal(savedWork().reviewedAt, undefined);
  assert.equal(reopened.store.get<Wakeup>('wakeups', wakeup.id)?.status, 'scheduled');

  reopened.controller.updateTask(source.id, {
    status: 'failed',
    error: 'The model server or its gateway returned HTTP 503 after 0.1 seconds.',
  });
  f.advance(initial + 239_999);
  await f.tick(reopened);
  assert.equal(savedTask().status, 'failed');
  f.advance(initial + 240_000);
  await f.tick(reopened);
  assert.equal(savedTask().automaticRetryAttempts, 2);
  assert.equal(savedWork().status, 'active');

  reopened.controller.updateTask(source.id, { status: 'failed', error: timeout });
  f.advance(due + 600_000);
  await f.tick(reopened);
  assert.equal(savedTask().status, 'failed');
  assert.equal(savedWork().status, 'blocked');
  assert.equal(reopened.store.get<Wakeup>('wakeups', wakeup.id)?.status, 'scheduled');
  assert.deepEqual(f.started, [source.id, source.id, source.id]);
});

test('restart resumes the interrupted teammates and their work together', async (t) => {
  const f = await fixture(t);
  const { source, work } = f.schedule();
  const teammate = f.task({ parentTaskId: source.id, botId: 'bot_nova' });
  await Promise.resolve();
  for (const task of [source, teammate])
    f.controller.updateTask(task.id, { status: 'running', startedAt: new Date().toISOString() });

  const reopened = await f.restart();
  const read = (id: string) => reopened.store.get<Task>('tasks', id)!;
  const savedWork = () => reopened.store.get<WorkItem>('workItems', work.id)!;
  assert.equal(read(source.id).status, 'interrupted');
  assert.equal(read(teammate.id).status, 'interrupted');

  f.advance(initial + 60_000);
  // Validate the second teammate inside the same transaction as the first.
  reopened.store.patch<Bot>('bots', teammate.botId, { enabled: false });
  await f.tick(reopened);
  assert.equal(savedWork().status, 'blocked');
  assert.equal(read(source.id).status, 'interrupted');
  assert.equal(read(source.id).automaticRetryAttempts, undefined);
  assert.equal(read(teammate.id).status, 'interrupted');

  reopened.store.patch<Bot>('bots', teammate.botId, { enabled: true });
  await f.tick(reopened);
  assert.equal(savedWork().status, 'active');
  assert.equal(read(source.id).automaticRetryAttempts, 1);
  assert.equal(read(teammate.id).automaticRetryAttempts, 1);
  assert.equal(read(teammate.id).parentTaskId, source.id);
  assert.equal(read(teammate.id).workRunId, source.rootTaskId);
  assert.deepEqual(f.started.slice(0, 2), [source.id, teammate.id]);
  assert.deepEqual(f.started.slice(2).sort(), [source.id, teammate.id].sort());
});

test('automatic task recovery honors stops, uncertain operations and permanent errors', async (t) => {
  const f = await fixture(t);
  const stopped = f.schedule();
  const manual = f.schedule();
  const uncertain = f.schedule();
  const permanent = f.schedule();
  const transient = 'Connection error.';

  await f.controller.stop(stopped.source.id);
  f.controller.updateTask(manual.source.id, { status: 'failed', error: transient });
  await f.controller.work.changeStatus(manual.work.id, 'paused');
  const sender = f.task({ parentTaskId: uncertain.source.id, botId: 'bot_nova' });
  f.controller.saveOperation({
    key: 'incomplete-submit',
    taskId: sender.id,
    toolName: 'browser_use',
    args: { operation: 'click' },
    status: 'started',
    updatedAt: new Date().toISOString(),
  });
  f.controller.updateTask(sender.id, { status: 'completed' });
  f.controller.updateTask(uncertain.source.id, { status: 'failed', error: transient });
  f.controller.updateTask(permanent.source.id, { status: 'failed', error: '401 Unauthorized' });

  f.advance(initial + 60_000);
  await f.tick();
  assert.equal(f.work(stopped.work.id).status, 'blocked');
  assert.equal(f.work(manual.work.id).status, 'paused');
  assert.equal(f.work(uncertain.work.id).status, 'blocked');
  assert.equal(f.work(permanent.work.id).status, 'blocked');
  for (const { source } of [stopped, manual, uncertain, permanent])
    assert.equal(f.store.get<Task>('tasks', source.id)?.automaticRetryAttempts, undefined);
});

test('a stale memory replacement receipt lets the interrupted work and its teammate resume', async (t) => {
  const f = await fixture(t);
  const { source, work } = f.schedule();
  const historical = f.task({ parentTaskId: source.id, botId: 'bot_nova' });
  const sibling = f.task({ parentTaskId: source.id, botId: 'bot_nova' });
  const memory = f.controller.saveMemory({ botId: historical.botId, content: 'Old fact' });
  const replacement = {
    botId: historical.botId,
    replacesId: memory.id,
    baseVersion: memory.version,
  };
  const current = f.controller.saveMemory({ ...replacement, content: 'Current fact' });
  assert.throws(() => f.controller.saveMemory({ ...replacement, content: 'Stale edit' }), {
    message: LEARNING_VERSION_CONFLICT,
  });
  assert.equal(f.store.get<Memory>('memories', memory.id)?.content, current.content);
  const key = 'historical-memory-save';
  f.controller.saveOperation({
    key,
    taskId: historical.id,
    toolName: 'save_memory',
    args: { replacesId: memory.id, baseVersion: memory.version },
    status: 'failed',
    result: 'Unknown memory write failure.',
    updatedAt: new Date().toISOString(),
  });
  f.complete(historical.id);
  f.controller.updateTask(source.id, { status: 'failed', error: SUMMARY_BUDGET_FAILURE });
  f.advance(initial + 1);
  f.controller.updateTask(sibling.id, {
    status: 'failed',
    error: 'This work is blocked. The owner must review it before it can continue.',
  });

  f.advance(initial + 60_001);
  await f.tick();
  assert.equal(f.work(work.id).status, 'blocked');

  const receipt = f.controller.getOperation(key)!;
  f.controller.saveOperation({ ...receipt, result: LEARNING_VERSION_CONFLICT });
  await f.tick();
  assert.equal(f.work(work.id).status, 'active');
  for (const task of [source, sibling]) {
    const resumed = f.store.get<Task>('tasks', task.id);
    assert.equal(resumed?.status, 'queued');
    assert.equal(resumed?.automaticRetryAttempts, 1);
  }
  assert.equal(f.controller.getOperation(key)?.status, 'failed');
  assert.equal(f.store.get<Memory>('memories', memory.id)?.content, current.content);
});

test('a context hold preserves due reservations and other conversations keep working', async (t) => {
  const f = await fixture(t);
  const held = f.schedule();
  const peer = f.task();
  const independent = f.schedule(f.task({ botId: 'bot_nova' }));
  f.complete(independent.source.id);
  f.controller.updateTask(held.source.id, {
    status: 'failed',
    error: SUMMARY_BUDGET_FAILURE,
    contextHold: 'waiting',
  });
  assert.equal(f.work(held.work.id).status, 'active');
  assert.equal(f.store.get<Task>('tasks', peer.id)?.contextHold, 'waiting');

  f.advance(due);
  await f.tick();
  assert.equal(f.wake(held.wakeup.id).status, 'scheduled');
  assert.equal(f.wake(independent.wakeup.id).status, 'dispatched');
  const occurrence = f.store
    .list<{ wakeupId: string; blockingTaskId?: string }>('wakeupOccurrences')
    .find((entry) => entry.wakeupId === held.wakeup.id);
  assert.equal(occurrence?.blockingTaskId, held.source.id);

  const restarted = await f.restart();
  const saved = (id: string) => restarted.store.get<Task>('tasks', id)!;
  assert.equal(
    restarted.controller.waitingForContext(held.source.roomId, held.source.botId)?.contextHold,
    'waiting',
  );
  restarted.controller.resume(held.source.id);
  restarted.controller.releaseContextHold(held.source.id);
  await f.tick(restarted);
  assert.equal(saved(peer.id).status, 'queued');
  assert.equal(saved(peer.id).contextHold, undefined);
  assert.equal(restarted.store.get<WorkItem>('workItems', held.work.id)?.status, 'active');
});

test('owner pause stops associated tasks, holds reservations, and resumes only after explicit review', async (t) => {
  const f = await fixture(t);
  const { source, work, wakeup } = f.schedule();
  const child = f.task({ parentTaskId: source.id, botId: 'bot_nova' });
  const pause = await f.app.inject({ method: 'POST', url: `/api/work-items/${work.id}/pause` });
  assert.equal(pause.statusCode, 200);
  assert.equal(pause.json().status, 'paused');
  assert.equal(f.store.get<Task>('tasks', source.id)!.status, 'stopped');
  assert.equal(f.store.get<Task>('tasks', child.id)!.status, 'stopped');
  assert.equal(f.wake(wakeup.id).status, 'scheduled');
  f.advance(due);
  f.controller.work.tick();
  assert.equal(f.tasks().length, 2);
  assert.equal(
    (await f.app.inject({ method: 'POST', url: `/api/work-items/${work.id}/resume` })).statusCode,
    200,
  );
  assert.equal(f.tasks().length, 2, 'resuming work does not silently retry failed/stopped tasks');
  f.controller.work.tick();
  assert.equal(f.tasks().length, 3);
});

test('owner stop revokes every reservation and descendant while ordinary manual chat remains available', async (t) => {
  const f = await fixture(t);
  const { source, work, wakeup } = f.schedule();
  const second = f.controller.manageWakeup(source.id, {
    operation: 'upsert',
    key: 'second',
    botHandle: 'nova',
    reason: 'A teammate follows up',
    prompt: 'Inspect the review',
    schedule: reservation.schedule,
  });
  const child = f.task({ parentTaskId: source.id, botId: 'bot_nova' });
  const stop = await f.app.inject({ method: 'POST', url: `/api/work-items/${work.id}/stop` });
  assert.equal(stop.statusCode, 200);
  assert.equal(stop.json().status, 'cancelled');
  for (const wake of [wakeup, second.wakeup]) assert.equal(f.wake(wake.id).status, 'cancelled');
  for (const task of [source, child])
    assert.equal(f.store.get<Task>('tasks', task.id)!.status, 'stopped');
  assert.equal(
    (await f.app.inject({ method: 'POST', url: `/api/work-items/${work.id}/resume` })).statusCode,
    409,
  );
  assert.throws(() => f.task({ parentTaskId: child.id }), /cancelled/);
  assert.equal(f.task().workId, undefined);
  f.advance(due);
  f.controller.work.tick();
  assert.equal(f.tasks().length, 3);
});

test('room opt-out and room-to-self narrowing pause existing work without automatic revival', async (t) => {
  const f = await fixture(t);
  const { source, work, wakeup } = f.schedule(undefined, { botHandle: 'nova' });
  const narrow = await f.app.inject({
    method: 'PATCH',
    url: '/api/rooms/room_lounge',
    payload: {
      autonomousWakeups: { ...DEFAULT_AUTONOMOUS_WAKEUP_POLICY, mode: 'self' },
    },
  });
  assert.equal(narrow.statusCode, 200);
  assert.equal(f.work(work.id).status, 'paused');
  assert.equal(f.store.get<Task>('tasks', source.id)!.status, 'stopped');
  for (const mode of ['off', 'room']) {
    const response = await f.app.inject({
      method: 'PATCH',
      url: '/api/rooms/room_lounge',
      payload: {
        autonomousWakeups: { ...DEFAULT_AUTONOMOUS_WAKEUP_POLICY, mode },
      },
    });
    assert.equal(response.statusCode, 200);
    assert.equal(f.work(work.id).status, 'paused');
  }
  f.advance(due);
  f.controller.work.tick();
  assert.equal(f.wake(wakeup.id).status, 'scheduled');
  assert.equal(f.tasks().length, 1);
});

test('disabling a reserved teammate pauses its work until the owner explicitly resumes it', async (t) => {
  const f = await fixture(t);
  const { source, work } = f.schedule(undefined, { botHandle: 'nova' });
  f.complete(source.id);
  const disabled = await f.app.inject({
    method: 'PATCH',
    url: '/api/bots/bot_nova',
    payload: { enabled: false },
  });
  assert.equal(disabled.statusCode, 200);
  assert.equal(f.work(work.id).status, 'paused');
  assert.equal(f.store.get<Bot>('bots', 'bot_nova')!.enabled, false);
  assert.equal(
    (await f.app.inject({ method: 'PATCH', url: '/api/bots/bot_nova', payload: { enabled: true } }))
      .statusCode,
    200,
  );
  f.advance(due);
  f.controller.work.tick();
  assert.equal(f.tasks().length, 1);
  assert.equal(f.work(work.id).status, 'paused');
});

test('workspace changes preserve pinned work and require restoring its original workspace for recovery', async (t) => {
  const f = await fixture(t);
  const { source, work } = f.schedule();
  f.complete(source.id);
  const changed = await f.app.inject({
    method: 'PATCH',
    url: '/api/rooms/room_lounge',
    payload: {
      workspacePath: join(f.dataDir, 'alternate-workspace'),
    },
  });
  assert.equal(changed.statusCode, 200);
  assert.equal(f.work(work.id).status, 'paused');
  assert.equal(f.work(work.id).workspacePath, work.workspacePath);
  const resume = await f.app.inject({ method: 'POST', url: `/api/work-items/${work.id}/resume` });
  assert.equal(resume.statusCode, 409);
  assert.match(resume.json().error, /original workspace/);
});

test('due work is recorded once, identifies its blocker and can be explicitly admitted independently', async (t) => {
  const f = await fixture(t);
  const { source, wakeup } = f.schedule(undefined, { botHandle: 'nova' });
  f.advance(due);
  f.controller.work.tick();
  f.controller.work.tick();
  const runs = () => f.controller.getSnapshot().wakeupOccurrences!;
  assert.equal(runs().length, 1);
  assert.equal(runs()[0].blockingTaskId, source.id);
  assert.equal(runs()[0].dueAt, new Date(due).toISOString());
  assert.equal(runs()[0].taskId, undefined);
  const response = await f.app.inject({
    method: 'PATCH',
    url: `/api/wakeups/${wakeup.id}/execution-mode`,
    payload: { baseRevision: wakeup.revision, executionMode: 'independent' },
  });
  assert.equal(response.statusCode, 200, response.body);
  f.controller.work.tick();
  f.controller.work.tick();
  assert.equal(runs().length, 1);
  assert.equal(runs()[0].taskId, f.wake(wakeup.id).lastTaskId);
  assert.equal(runs()[0].blockingTaskId, undefined);
  assert.equal(f.tasks().length, 2);
  const runsBeforeRestart = runs();
  const reopened = await f.restart();
  reopened.controller.work.tick();
  assert.deepEqual(reopened.controller.getSnapshot().wakeupOccurrences, runsBeforeRestart);
});

test('format errors retry after Chrome preflight, never after an uncertain click', async (t) => {
  const f = await fixture(t);
  const safe = f.schedule();
  const issued = f.schedule();
  const unrelated = f.schedule();
  f.controller.updateTask(unrelated.source.id, { status: 'failed', error: 'Invalid JSON' });
  for (const item of [safe, issued]) {
    f.controller.saveOperation({
      key: item.source.id,
      taskId: item.source.id,
      toolName: 'browser_use',
      args: { operation: 'click' },
      status: 'failed',
      result:
        item === safe
          ? 'The Chrome operation timed out. No page action was issued; obtain a fresh snapshot before continuing. Stage: preflight; elapsed: 34543 ms.'
          : 'The Chrome operation timed out. The page action was issued but its outcome is unknown; inspect the page and do not resubmit automatically. Stage: issued; elapsed: 32874 ms.',
      updatedAt: new Date().toISOString(),
    });
    f.controller.updateTask(item.source.id, {
      status: 'failed',
      error: 'Malformed Qwen4 tool call: text outside a parameter',
    });
  }
  f.advance(initial + 60_000);
  await f.tick();
  assert.equal(f.work(safe.work.id).status, 'active');
  assert.equal(f.work(issued.work.id).status, 'blocked');
  assert.equal(f.work(unrelated.work.id).status, 'blocked');
  assert.equal(f.store.get<Task>('tasks', safe.source.id)?.automaticRetryAttempts, 1);
});

test('independent format failures retry across restart and hold only their own and serial reservations', async (t) => {
  const f = await fixture(t);
  const { source, work, wakeup } = f.schedule(undefined, {
    executionMode: 'independent',
    workKind: 'standing',
    schedule: { type: 'daily', time: '08:00', timeZone: 'UTC', missedRunPolicy: 'run_once' },
  });
  const add = (key: string, executionMode: 'serial' | 'independent') =>
    f.controller.manageWakeup(source.id, {
      operation: 'upsert',
      key,
      executionMode,
      botHandle: 'nova',
      reason: 'Another daily check',
      prompt: 'Check pending tasks',
      schedule: {
        type: 'once',
        dateTime: '2030-01-15T08:05',
        timeZone: 'UTC',
        missedRunPolicy: 'run_once',
      },
    }).wakeup;
  const serial = add('serial', 'serial');
  const other = add('other', 'independent');
  f.complete(source.id);
  f.advance(due);
  await f.tick();
  const id = f.wake(wakeup.id).lastTaskId!;
  const failure = {
    status: 'failed' as const,
    error: 'Failed to parse tool call arguments: invalid JSON',
  };
  f.controller.updateTask(id, failure);
  assert.deepEqual(f.work(work.id).independentFailureIds, [id]);
  const reopened = await f.restart();
  const read = () => reopened.store.get<Task>('tasks', id)!;
  const wake = (key: string) => reopened.store.get<Wakeup>('wakeups', key)!;
  for (const [i, offset] of [60_000, 240_000].entries()) {
    f.advance(due + offset);
    await f.tick(reopened);
    assert.equal(read().automaticRetryAttempts, i + 1);
    assert.equal(read().status, 'queued');
    reopened.controller.updateTask(id, failure);
  }
  f.advance(due + 86_400_000);
  await f.tick(reopened);
  assert.equal(read().status, 'failed');
  assert.equal(wake(wakeup.id).lastTaskId, id);
  assert.equal(wake(serial.id).status, 'scheduled');
  assert.equal(wake(other.id).status, 'dispatched');
  reopened.controller.resume(id);
  assert.deepEqual(reopened.store.get<WorkItem>('workItems', work.id)?.independentFailureIds, []);
});

test('idle review requires explicit actionable work and consumes the checkpoint only once', async (t) => {
  const f = await fixture(t);
  const source = f.task();
  const w = f.controller.createWork(source.id, {
    name: 'Review',
    purpose: 'Finish review',
    checkpoint: { ...reservation.checkpoint!, continueWhenIdle: true },
  });
  f.controller.updateTask(source.id, { status: 'completed' });
  const reviews = () =>
    f.store.list<Task>('tasks').filter((x) => x.workId === w.id && x.id !== source.id);
  f.advance(initial + 899999);
  f.controller.tickWork();
  assert.equal(reviews().length, 0);
  f.advance(initial + 900000);
  f.controller.tickWork();
  assert.equal(reviews().length, 1);
  assert.equal(reviews()[0].workRunId, source.rootTaskId);
  f.controller.updateTask(reviews()[0].id, { status: 'completed' });
  f.advance(initial + 1800000);
  f.controller.tickWork();
  assert.equal(reviews().length, 1);
  assert.equal(f.store.get<WorkItem>('workItems', w.id)?.checkpoint.continueWhenIdle, undefined);
});
for (const reason of [
  'legacy',
  'standing',
  'pending',
  'paused',
  'disabled',
  'reservation',
  'uncertain',
  'running',
]) {
  test('no idle review for ' + reason, async (t) => {
    const f = await fixture(t, reason !== 'disabled');
    const source = f.task();
    const w = f.controller.createWork(source.id, {
      name: 'Review',
      purpose: 'Finish review',
      workKind: reason === 'standing' ? 'standing' : 'task',
      checkpoint: {
        ...reservation.checkpoint!,
        continueWhenIdle: reason === 'legacy' ? undefined : true,
        pendingChecks: reason === 'pending' ? ['Ask owner'] : [],
      },
    });
    if (reason === 'paused') f.store.patch<Room>('rooms', source.roomId, { paused: true });
    if (reason === 'uncertain')
      f.controller.saveOperation({
        key: 'unknown',
        taskId: source.id,
        status: 'started',
        toolName: 'run_command',
        args: {},
        updatedAt: new Date().toISOString(),
      });
    if (reason === 'reservation')
      f.controller.manageWakeup(source.id, {
        operation: 'upsert',
        key: 'later',
        reason: 'Check later',
        prompt: 'Check later',
        workId: w.id,
        schedule: {
          type: 'once',
          dateTime: '2030-01-16T08:00',
          timeZone: 'UTC',
          missedRunPolicy: 'run_once',
        },
      });
    if (reason !== 'running') f.controller.updateTask(source.id, { status: 'completed' });
    f.advance(initial + 1800000);
    f.controller.tickWork();
    assert.equal(f.store.list<Task>('tasks').length, 1);
  });
}

test('standalone model retries survive restart, respect pause, and hold for newer work', async (t) => {
  const f = await fixture(t);
  const source = f.task();
  await Promise.resolve();
  f.controller.updateTask(source.id, {
    status: 'failed',
    retryableModelFailure: true,
    error: 'test',
  });
  const next = await f.restart();
  const read = () => next.store.get<Task>('tasks', source.id)!;
  f.advance(initial + 59999);
  next.controller.tickWork();
  assert.equal(read().status, 'failed');
  next.store.patch<Room>('rooms', source.roomId, { paused: true });
  f.advance(initial + 60000);
  next.controller.tickWork();
  assert.equal(read().status, 'failed');
  next.store.patch<Room>('rooms', source.roomId, { paused: false });
  next.controller.tickWork();
  assert.equal(read().automaticRetryAttempts, 1);
  await Promise.resolve();
  next.controller.updateTask(source.id, {
    status: 'failed',
    retryableModelFailure: true,
    error: 'test',
  });
  next.controller.enqueueTask({
    roomId: source.roomId,
    botId: source.botId,
    prompt: 'A later request',
  });
  f.advance(initial + 239999);
  next.controller.tickWork();
  assert.equal(read().modelRecovery, 'waiting');
  f.advance(initial + 240000);
  next.controller.tickWork();
  assert.equal(read().modelRecovery, 'review');
});
