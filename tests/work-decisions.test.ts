import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { Approval, Task, TaskInput } from '../src/shared/types.js';
import type { Wakeup } from '../src/shared/work.js';
import { TaskInputSupersededError } from '../src/shared/task-inputs.js';
import { scenario, daily, due, target, hold } from './work-plan-fixture.js';

test('A1. Holding delivery at the owner boundary leaves compilation and other clients intact', async (t) => {
  const f = await scenario(t);
  const { work, wakeup, source } = f.book();
  const other = f.book(f.task({ botId: 'bot_nova' }), {
    name: 'Other client',
    schedule: { ...daily, time: '09:00' },
  });
  const compile = f.controller.manageWakeup(source.id, {
    operation: 'upsert',
    key: 'compile',
    reason: 'Compile the report',
    prompt: 'Compile only',
    schedule: daily,
  }).wakeup;
  f.complete(source.id);
  f.complete(other.source.id);
  const requestId = randomUUID();
  const change = { ...hold(wakeup), group: 'send' };
  const response = await f.app.inject({
    method: 'POST',
    url: `/api/work-items/${work.id}/decisions`,
    payload: { change, requestId, locale: 'ja' },
  });
  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(
    JSON.parse(JSON.stringify(f.change(work.id, change, requestId))),
    response.json(),
  );
  assert.throws(
    () => f.change(work.id, { ...change, reason: 'Different' }, requestId),
    /already used/,
  );
  assert.equal(f.wake(wakeup.id).status, 'held');
  assert.deepEqual(f.wake(other.wakeup.id), JSON.parse(JSON.stringify(other.wakeup)));
  const attempt = f.task();
  const listing = f.controller.listWakeups(attempt.id);
  assert.equal(listing.view, 'summary');
  assert.equal(listing.wakeups.find((w) => w.id === wakeup.id)?.promptExcerpt, '');
  assert.equal(listing.workItems.find((w) => w.id === work.id)?.nextStepExcerpt, '');
  assert.equal(listing.workItems.find((w) => w.id === work.id)?.decisionVersion, 1);
  assert.throws(
    () =>
      f.controller.manageWakeup(attempt.id, {
        operation: 'upsert',
        workId: work.id,
        key: 'another-delivery',
        group: 'send',
        schedule: daily,
        reason: 'bypass',
        prompt: 'send',
      }),
    /held/,
  );
  assert.throws(
    () =>
      f.controller.manageWakeup(attempt.id, {
        operation: 'cancel',
        workId: work.id,
        wakeupId: wakeup.id,
        baseRevision: 2,
      }),
    /owner/,
  );
  f.complete(attempt.id);
  f.tick();
  const task = f.current(f.wake(compile.id).lastTaskId!);
  assert.match(task.prompt, /Next action: Compile only/);
  assert.doesNotMatch(task.prompt, /OLD_DELIVERY/);
  assert.equal(f.wake(wakeup.id).lastTaskId, undefined);
  assert.equal(f.work(work.id).decisionVersion, 1);
  assert.equal(f.work(other.work.id).decisionVersion, undefined);
  const saved = await f.restart();
  assert.equal(saved.store.get<Wakeup>('wakeups', wakeup.id)?.status, 'held');
});

test('A2. An ordinary question never mutates a reservation. Skip exactly one date, never catch up on release', async (t) => {
  const f = await scenario(t);
  const { work, wakeup, source } = f.book();
  await f.controller.receiveTaskInput(source.id, {
    requestId: randomUUID(),
    body: '止めたほうがいい？',
    mode: 'boundary',
  });
  assert.equal(f.work(work.id).decisionVersion, undefined);
  assert.equal(f.wake(wakeup.id).revision, 1);
  f.complete(source.id);
  f.change(work.id, {
    baseVersion: 0,
    targets: [target(wakeup)],
    reason: '今回だけ',
    action: 'skip',
  });
  f.tick();
  assert.equal(f.wake(wakeup.id).nextRunAt, '2030-01-16T08:00:00.000Z');
  f.change(work.id, hold(f.wake(wakeup.id), 1));
  f.tick(due + 4 * 86400_000);
  f.change(work.id, {
    baseVersion: 2,
    targets: [target(f.wake(wakeup.id))],
    action: 'release',
    reason: 'Continue',
  });
  assert.equal(f.wake(wakeup.id).nextRunAt, '2030-01-20T08:00:00.000Z');
  assert.equal(f.store.list('wakeupOccurrences').length, 0);
});

test('A3. A queued occurrence and its descendants cannot be resumed after a hold. Skip preserves the next date', async (t) => {
  const f = await scenario(t);
  const { work, wakeup, task } = f.dispatch();
  const child = f.task({ botId: 'bot_nova', parentTaskId: task.id });
  const d = f.change(work.id, {
    action: 'skip',
    targets: [target(wakeup)],
    baseVersion: 0,
    reason: 'Skip current',
  });
  assert.deepEqual(new Set(d.stoppedTaskIds), new Set([task.id, child.id]));
  for (const item of [task, child]) {
    assert.equal(f.current(item.id).status, 'stopped');
    assert.throws(() => f.controller.assertWorkTask(item.id), /dismissed|superseded/);
    assert.throws(() => f.controller.resume(item.id), /superseded|dismissed/);
  }
  assert.equal(f.wake(wakeup.id).nextRunAt, wakeup.nextRunAt);
  f.tick(due + 86400_000);
  assert.notEqual(f.wake(wakeup.id).lastTaskId, task.id);
});

test('A3. Replacing an instruction revokes stale approval and installs a durable task input barrier', async (t) => {
  const f = await scenario(t);
  const { work, wakeup, task } = f.dispatch();
  f.controller.updateTask(task.id, { status: 'awaiting_approval' });
  const pending = f.controller.requestApproval(
    {
      taskId: task.id,
      botId: task.botId,
      roomId: task.roomId,
      toolName: 'fixture',
      summary: 'deliver',
      target: 'fake',
      args: {},
    },
    new AbortController().signal,
  );
  const id = f.store.list<Approval>('approvals')[0].id;
  const result = f.change(work.id, {
    action: 'replace',
    targets: [target(wakeup)],
    baseVersion: 0,
    reason: 'Scope reduced',
    instruction: 'Save draft only',
  });
  await assert.rejects(pending, TaskInputSupersededError);
  assert.throws(() => f.controller.decideApproval(id, true), /no longer/);
  assert.equal(f.store.get<Approval>('approvals', id)?.cancellationReason, 'superseded');
  assert.deepEqual(result.revisedTaskIds, [task.id]);
  assert.deepEqual(f.notified, [task.id]);
  assert.equal(f.wake(wakeup.id).prompt, 'Save draft only');
  const input = f.store.list<TaskInput>('taskInputs')[0];
  assert.match(input.body, /Save draft only/);
  assert.equal(input.status, 'pending');
  assert.equal(input.mode, 'immediate');
  assert.equal(f.current(task.id).workPolicy?.reservation, 1);
  assert.equal(result.before[0].prompt, 'OLD_DELIVERY');
  assert.throws(
    () =>
      f.controller.manageWakeup(task.id, {
        operation: 'upsert',
        wakeupId: wakeup.id,
        prompt: 'Send it',
        baseRevision: f.wake(wakeup.id).revision,
      }),
    /Owner/,
  );
});

test('A3. An issued operation is not aborted. Its receipt survives and a second action is fenced', async (t) => {
  const f = await scenario(t);
  const { work, wakeup, task } = f.dispatch();
  f.controller.updateTask(task.id, { status: 'waiting_tool' });
  const op = {
    key: 'delivery',
    taskId: task.id,
    toolName: 'fixture',
    args: {},
    updatedAt: new Date().toISOString(),
  };
  f.controller.saveOperation({ ...op, status: 'started' });
  const decision = f.change(work.id, hold(wakeup));
  assert.deepEqual(decision.inFlightTaskIds, [task.id]);
  assert.equal(f.stopped.length, 0);
  assert.throws(() => f.controller.assertWorkTask(task.id), /dismissed|superseded/);
  f.controller.saveOperation({ ...op, status: 'completed', result: 'delivered' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.current(task.id).status, 'stopped');
  assert.equal(f.controller.getOperation(op.key)?.result, 'delivered');
  assert.equal(f.work(work.id).status, 'active');
  assert.equal(f.wake(wakeup.id).status, 'held');
});

test('A4. Stale and cross-work changes roll back. Progress edits do not change policy. Recovery checks old versions', async (t) => {
  const f = await scenario(t);
  const { work, wakeup, task } = f.dispatch();
  const other = f.book(f.task({ botId: 'bot_nova' }));
  assert.throws(
    () => f.change(work.id, { ...hold(wakeup), targets: [target(wakeup), target(other.wakeup)] }),
    /outside/,
  );
  assert.equal(f.store.list('workDecisions').length, 0);
  await f.controller.manageWork(task.id, {
    operation: 'update',
    workId: work.id,
    baseRevision: work.revision,
    checkpoint: { ...work.checkpoint, summary: 'new memo' },
  });
  f.controller.assertWorkTask(task.id);
  assert.equal(f.work(work.id).decisionVersion, undefined);
  f.change(work.id, hold(wakeup));
  assert.throws(() => f.change(work.id, hold(wakeup)), /policy changed/);
  f.store.patch<Task>('tasks', task.id, { status: 'interrupted', stopContext: undefined });
  assert.throws(() => f.controller.resume(task.id), /superseded/);
  assert.equal(f.store.list('workDecisions').length, 1);
});

test('A2. A skip confirmed after that occurrence completes never skips the following one', async (t) => {
  const f = await scenario(t);
  const { work, wakeup, task } = f.dispatch();
  const change = {
    action: 'skip' as const,
    baseVersion: 0,
    targets: [target(wakeup)],
    reason: 'Only this time',
  };
  const p = f.controller.editWorkPlan(task.id, work.id, {
    operation: 'propose',
    change,
    impact: 'Skip the current run',
  }).proposal!;
  f.complete(task.id);
  assert.throws(
    () =>
      f.controller.decisions.apply(work.id, {
        change,
        requestId: randomUUID(),
        expectedTaskIds: [task.id],
      }),
    /active tasks changed/,
  );
  assert.throws(() => f.controller.decisions.resolve(p.id, 'accept'), /outdated/);
  assert.equal(f.wake(wakeup.id).nextRunAt, wakeup.nextRunAt);
  assert.equal(f.work(work.id).decisionVersion, undefined);
});

test('A4. A dispatched one-time reservation still controls its remaining handoff after the parent finishes', async (t) => {
  const f = await scenario(t);
  const { source, work, wakeup } = f.book(f.task(), {
    schedule: {
      type: 'once',
      dateTime: '2030-01-15T08:00',
      timeZone: 'UTC',
      missedRunPolicy: 'run_once',
    },
  });
  f.complete(source.id);
  f.tick();
  const wake = f.wake(wakeup.id);
  const child = f.task({ parentTaskId: wake.lastTaskId, botId: 'bot_nova' });
  f.complete(wake.lastTaskId!);
  const decision = f.change(work.id, hold(wake));
  assert.deepEqual(decision.stoppedTaskIds, [child.id]);
  assert.equal(f.current(child.id).status, 'stopped');
  f.change(work.id, {
    action: 'release',
    baseVersion: 1,
    targets: [target(f.wake(wake.id))],
    reason: 'After the due time',
  });
  assert.equal(f.wake(wake.id).status, 'missed');
  f.tick(due + 100000);
  assert.equal(f.store.list('wakeupOccurrences').length, 1);
});

test('A3/A4. Restart after a policy stop cannot infer delivery from a missing receipt or replay it on release', async (t) => {
  const f = await scenario(t);
  const { work, wakeup, task } = f.dispatch();
  f.controller.updateTask(task.id, { status: 'waiting_tool' });
  f.controller.saveOperation({
    key: 'delivery-unknown',
    taskId: task.id,
    toolName: 'fixture',
    args: {},
    status: 'started',
    updatedAt: new Date().toISOString(),
  });
  const decision = f.change(work.id, hold(wakeup));
  const recovered = await f.restart();
  const current = () => recovered.controller.plans.read(work.id).work;
  assert.equal(recovered.store.get<Task>('tasks', task.id)?.stopContext?.decisionId, decision.id);
  assert.equal(current().status, 'blocked');
  assert.match(current().checkpoint.uncertainActions.join(' '), /delivery-unknown/);
  assert.throws(() => recovered.controller.work.resume(work.id), /uncertain/);
  const held = recovered.store.get<Wakeup>('wakeups', wakeup.id)!;
  recovered.controller.decisions.apply(work.id, {
    requestId: randomUUID(),
    change: {
      baseVersion: 1,
      action: 'release',
      targets: [target(held)],
      reason: 'Lift reservation hold',
    },
  });
  assert.equal(current().status, 'blocked');
  const previous = f.started.length;
  t.mock.timers.setTime(due + 86400_000);
  recovered.controller.work.tick();
  assert.equal(f.started.length, previous);
  assert.equal(recovered.controller.getOperation('delivery-unknown')?.status, 'started');
});

test('A1/A4. Releasing an individual or group hold preserves the earlier instruction until explicitly withdrawn', async (t) => {
  const f = await scenario(t);
  const { work, wakeup, source } = f.book();
  const many = (group?: string) => ({
    baseVersion: f.work(work.id).decisionVersion ?? 0,
    targets: [target(f.wake(wakeup.id))],
    reason: 'Policy for the next review',
    group,
  });
  const original = f.change(work.id, {
    ...many('send'),
    action: 'replace',
    instruction: 'Produce a draft',
  });
  f.change(work.id, { ...many(), action: 'hold' });
  f.change(work.id, { ...many(), action: 'release' });
  assert.equal(f.work(work.id).groupRules?.[0].id, original.id);
  f.change(work.id, { ...many('send'), action: 'hold' });
  assert.throws(() => f.change(work.id, { ...many(), action: 'release' }), /entire group/);
  f.change(work.id, { ...many('send'), action: 'release' });
  assert.equal(f.work(work.id).groupRules?.[0].id, original.id);
  const second = {
    operation: 'upsert' as const,
    workId: work.id,
    key: 'later',
    group: 'send',
    schedule: daily,
    reason: 'Tomorrow',
  };
  assert.throws(
    () => f.controller.manageWakeup(source.id, { ...second, prompt: 'Deliver' }),
    /different instruction/,
  );
  const created = f.controller.manageWakeup(source.id, second).wakeup;
  assert.equal(created.prompt, 'Produce a draft');
  assert.equal(created.decision?.id, original.id);
  assert.throws(() => f.change(work.id, { ...many('send'), action: 'hold' }), /membership/);
  f.change(work.id, {
    action: 'clear_group',
    group: 'send',
    reason: 'Allow a new approach',
    targets: [],
    baseVersion: 5,
  });
  assert.equal(f.work(work.id).groupRules?.length, 0);
  assert.equal(f.wake(wakeup.id).prompt, 'Produce a draft');
  assert.equal(f.wake(created.id).decision?.id, original.id);
  assert.equal(
    f.controller.manageWakeup(source.id, {
      ...second,
      key: 'third',
      prompt: 'Review a separate report',
    }).wakeup.decision,
    undefined,
  );
});
