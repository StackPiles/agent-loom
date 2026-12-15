import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createTools } from '../src/server/runtime/tools.js';
import type { Task, Room, Notification } from '../src/shared/types.js';
import type { WorkTrial, TrialForecast, WorkProposal } from '../src/shared/work-plans.js';
import { latestChoice, latestObservation, trialNeedsResult } from '../src/shared/work-plans.js';
import { checkpoint, due, scenario, target, hold } from './work-plan-fixture.js';

const objective = {
  goal: 'Develop a repeatable briefing',
  question: 'Can readers identify the due date?',
  criteria: 'Two cohorts',
  verified: 'First cohort only',
  unknown: 'Other clients',
};
const start = { name: 'Briefing', purpose: 'Communicate deadlines', checkpoint };
const forecast: TrialForecast = {
  hypothesis: 'Lead with the deadline',
  method: 'Reorder sample',
  prediction: '15 point gain',
  measure: 'Compare answers against the rubric',
  reviewWhen: 'After both sets of answers arrive',
  required: true,
  reviewAt: new Date(due).toISOString(),
};
const success = { outcome: 'supported' as const, value: 25, evidence: '11 vs 16 of 20' };
const choice = {
  action: 'keep' as const,
  reason: 'Prediction supported',
  nextStep: 'Try the second cohort',
  appliesWhen: 'Short briefing',
  limitations: 'No evidence for other groups yet',
};
const client = (f: Awaited<ReturnType<typeof scenario>>, task: Task) =>
  createTools({
    host: f.controller,
    task,
    settings: f.store.settings(),
    signal: new AbortController().signal,
    operationKeys: new Set(),
  });

test('B1. No dummy reservation, no automatic resumption. A required outcome survives empty checkpoints and dismissal', async (t) => {
  const f = await scenario(t, false);
  const task = f.task();
  const registry = client(f, task);
  const work = JSON.parse(await registry.invoke('start_work', { ...start, objective }));
  assert.equal(f.current(task.id).workId, work.id);
  assert.throws(() => f.controller.createWork(task.id, start), /free conversation/);
  const result = JSON.parse(
    await registry.invoke('work_plan', {
      operation: 'predict',
      workId: work.id,
      baseRevision: 1,
      forecast,
      scheduleReview: true,
    }),
  );
  assert.equal(result.reviewScheduled, false);
  assert.equal(f.store.list('wakeups').length, 0);
  const review = await f.controller.manageWork(task.id, {
    operation: 'complete',
    workId: work.id,
    baseRevision: 2,
    checkpoint: { ...checkpoint, pendingChecks: [] },
  });
  assert.equal(review.status, 'active');
  const item = review.completionReview!.items[0];
  assert.equal(item.id, 'trial:' + result.trial.id);
  assert.equal(item.required, true);
  const rejected = await f.controller.manageWork(task.id, {
    operation: 'complete',
    workId: work.id,
    baseRevision: review.revision,
    completion: {
      summary: 'Draft saved',
      decisions: [{ itemId: item.id, action: 'dismiss', reason: 'Only draft is ready' }],
    },
  });
  assert.match(rejected.completionReview!.lastError!, /essential/);
  assert.equal(rejected.status, 'active');
  f.complete(task.id);
  f.tick();
  assert.equal(f.store.list('tasks').length, 1);
  const evidence = f.controller.plans.edit(work.id, {
    operation: 'observe',
    trialId: result.trial.id,
    baseRevision: 1,
    observation: success,
  });
  assert.equal(
    (await f.controller.work.completeWork(work.id, { baseRevision: evidence.work.revision }))
      .status,
    'completed',
  );
  const draft = f.task();
  const standalone = f.controller.createWork(draft.id, { ...start, purpose: 'Draft only' });
  assert.equal(
    (
      await f.controller.manageWork(draft.id, {
        operation: 'complete',
        workId: standalone.id,
        baseRevision: 1,
      })
    ).status,
    'completed',
  );
  assert.equal(f.store.list('wakeups').length, 0);
});

test('B1. Optional expectations can move to a follow-up without replaying the old action, then be dismissed with a reason', async (t) => {
  const f = await scenario(t);
  const source = f.task();
  const work = f.controller.createWork(source.id, start);
  const result = f.controller.editWorkPlan(source.id, work.id, {
    operation: 'predict',
    baseRevision: 1,
    forecast: { ...forecast, required: false },
  });
  f.complete(source.id);
  const initial = await f.controller.work.completeWork(work.id);
  const itemId = initial.completionReview!.items[0].id;
  const saved = await f.controller.work.completeWork(work.id, {
    baseRevision: initial.revision,
    completion: {
      summary: 'Optional later analysis',
      decisions: [{ itemId, action: 'defer', reason: 'Different cohort' }],
      followUp: { name: 'Second cohort', purpose: 'Replication' },
    },
  });
  const next = saved.completionReview!.followUpWorkId!;
  assert.equal(saved.status, 'completed');
  assert.equal(f.store.list('tasks').length, 1);
  const transferred = await f.controller.work.completeWork(next);
  assert.equal(transferred.completionReview!.items[0].trialId, result.trial!.id);
  const done = await f.controller.work.completeWork(next, {
    baseRevision: transferred.revision,
    completion: {
      summary: 'Not required',
      decisions: [{ itemId, action: 'dismiss', reason: 'Study closed by owner' }],
    },
  });
  assert.equal(done.status, 'completed');
  assert.deepEqual(
    f.controller.plans.read(work.id).trials[0].entries.map((e) => e.kind),
    ['defer', 'dismiss'],
  );
});

test('B2. Missing, inconclusive, measured zero, late correction. Immutable prediction and pinned procedure versions', async (t) => {
  const f = await scenario(t);
  const source = f.task();
  f.store.patch<Task>('tasks', source.id, {
    skillUses: [
      {
        id: 'brief',
        name: 'Brief',
        description: '',
        version: 4,
        content: 'Private procedure',
        botId: null,
        roomId: source.roomId,
        readAt: new Date().toISOString(),
      },
    ],
  });
  const work = f.controller.createWork(source.id, start);
  const edit = (data: unknown) => f.controller.plans.edit(work.id, data, source.id);
  const { trial } = edit({ operation: 'predict', baseRevision: 1, forecast, scheduleReview: true });
  const trialId = trial!.id;
  assert.deepEqual(trial!.skills, [{ id: 'brief', version: 4 }]);
  assert.equal(f.wake(trial!.observationWakeupId!).observationTrialId, trialId);
  const record = (baseRevision: number, observation: unknown) =>
    edit({ operation: 'observe', baseRevision, trialId, observation }).trial!;
  const missing = {
    outcome: 'unavailable',
    evidence: 'No replies yet',
    recheck: 'Wait for the agreed cut-off',
  };
  assert.throws(() => record(1, { ...missing, value: 0 }), /Missing/);
  const first = record(1, missing);
  assert.equal(latestObservation(first)?.value, undefined);
  assert.throws(() => edit({ operation: 'decide', trialId, baseRevision: 2, choice }), /Missing/);
  assert.throws(() => record(1, success), /changed/);
  record(2, { ...missing, outcome: 'inconclusive', value: 2 });
  const third = record(3, { outcome: 'missed', value: 0, evidence: '11/20 in both groups' });
  assert.equal(latestObservation(third)?.value, 0);
  assert.equal(trialNeedsResult(third), true);
  assert.throws(() => record(4, success), /correcting/);
  const corrected = record(4, { ...success, correction: 'Second cohort was counted twice' });
  assert.deepEqual(corrected.forecast, forecast);
  assert.equal(corrected.entries.length, 4);
  assert.equal(latestObservation(corrected)?.value, 25);
  const tools = client(f, source);
  const read = { operation: 'read', workId: work.id, trialId: corrected.id };
  const newest = JSON.parse(await tools.invoke('work_plan', read));
  const older = JSON.parse(await tools.invoke('work_plan', { ...read, page: newest.nextPage }));
  assert.equal(newest.entryCount, 4);
  assert.equal(newest.nextPage, 1);
  assert.equal(older.nextPage, null);
  assert.deepEqual([...older.trial.entries, ...newest.trial.entries], corrected.entries);
  assert.equal(f.wake(trial!.observationWakeupId!).status, 'cancelled');
  assert.equal(trialNeedsResult(corrected), false);
});

test('B2. A one-off review reads the agreed evidence without replaying the old action. Failed scheduling is atomic', async (t) => {
  const f = await scenario(t);
  const source = f.task();
  const work = f.controller.createWork(source.id, start);
  assert.throws(
    () =>
      f.controller.editWorkPlan(source.id, work.id, {
        operation: 'predict',
        baseRevision: 1,
        forecast: { ...forecast, reviewAt: new Date().toISOString() },
        scheduleReview: true,
      }),
    /future/,
  );
  assert.equal(f.store.list('workTrials').length, 0);
  assert.equal(f.store.list('wakeups').length, 0);
  const { trial } = f.controller.editWorkPlan(source.id, work.id, {
    operation: 'predict',
    baseRevision: 1,
    forecast,
    scheduleReview: true,
  });
  f.complete(source.id);
  f.tick();
  f.tick(due + 600_000);
  const wake = f.wake(trial!.observationWakeupId!);
  assert.equal(wake.status, 'dispatched');
  const next = f.current(wake.lastTaskId!);
  assert.match(next.prompt, /Observation only/);
  assert.doesNotMatch(next.prompt, /OLD_DELIVERY/);
  assert.equal(f.controller.workPlanContext(next.id)!.trials[0].id, trial!.id);
  assert.equal(f.store.list('tasks').length, 2);
});

test('B3/C2. Two independent cases share an objective and a bounded lesson, not raw evidence, roles, or completion', async (t) => {
  const f = await scenario(t);
  const a = f.task();
  const pilot = f.controller.createWork(a.id, { ...start, objective });
  const trial = f.controller.editWorkPlan(a.id, pilot.id, {
    operation: 'predict',
    baseRevision: 1,
    forecast: { ...forecast, references: ['private-contact'] },
  }).trial!;
  f.controller.editWorkPlan(a.id, pilot.id, {
    operation: 'observe',
    trialId: trial.id,
    baseRevision: 1,
    observation: { ...success, evidence: 'private-contact answered' },
  });
  f.controller.editWorkPlan(a.id, pilot.id, {
    operation: 'decide',
    trialId: trial.id,
    baseRevision: 2,
    choice,
  });
  const b = f.task({ botId: 'bot_nova' });
  const follow = f.controller.createWork(b.id, { ...start, objectiveWorkId: pilot.id });
  const context = f.controller.workPlanContext(b.id)!;
  assert.equal(context.goal, objective.goal);
  assert.equal(context.unknown, objective.unknown);
  assert.equal(context.trials[0].id, trial.id);
  assert.throws(() => f.controller.readWorkPlan(b.id, pilot.id), /current room and task/);
  assert.throws(() => f.controller.readWorkTrial(b.id, follow.id, trial.id), /own trials/);
  assert.equal(context.trials[0].limits, choice.limitations);
  assert.doesNotMatch(JSON.stringify(context), /private-contact/);
  for (const contextWorkId of [pilot.id, follow.id]) {
    const reader = f.task({ kind: 'automation', contextWorkId });
    const shared = f.controller.workPlanContext(reader.id)!;
    assert.equal(shared.goal, objective.goal);
    assert.equal(shared.trials[0].outcome, success.outcome);
    assert.equal(shared.trials[0].limits, choice.limitations);
    assert.doesNotMatch(JSON.stringify(shared), /private-contact|Reorder sample|15 point gain/);
    assert.throws(() => f.controller.readWorkPlan(reader.id, contextWorkId), /read-only/);
  }
  assert.throws(
    () =>
      f.controller.editWorkPlan(a.id, pilot.id, {
        operation: 'link',
        baseRevision: 4,
        objectiveWorkId: follow.id,
      }),
    /cyclic/,
  );
  assert.throws(
    () =>
      f.controller.editWorkPlan(b.id, pilot.id, {
        operation: 'objective',
        baseRevision: 4,
        objective,
      }),
    /identity/,
  );
  const next = f.controller.editWorkPlan(b.id, follow.id, {
    operation: 'predict',
    baseRevision: 1,
    forecast: { ...forecast, required: false, basedOnTrialId: trial.id },
  }).trial!;
  f.controller.editWorkPlan(b.id, follow.id, {
    operation: 'observe',
    trialId: next.id,
    baseRevision: 1,
    observation: { outcome: 'missed', value: 5, evidence: '11 vs 12 of 20' },
  });
  const revision = f.controller.editWorkPlan(b.id, follow.id, {
    operation: 'decide',
    trialId: next.id,
    baseRevision: 2,
    choice: {
      ...choice,
      action: 'change',
      appliesWhen: 'Only the first group',
      limitations: 'No gain in the second cohort',
    },
  }).trial!;
  assert.equal(latestChoice(revision)?.action, 'change');
  assert.equal(latestObservation(f.store.get<WorkTrial>('workTrials', trial.id)!)?.value, 25);
  assert.deepEqual(f.controller.workPlanContext(a.id)?.missedTrials, [next.id]);
  assert.equal(f.store.list('notifications').length, 0);
  f.complete(b.id);
  assert.equal((await f.controller.work.completeWork(follow.id)).status, 'completed');
  assert.equal(f.work(pilot.id).status, 'active');
  const room = f.store.get<Room>('rooms', a.roomId)!;
  f.store.put('rooms', { ...room, id: 'different' });
  const outside = f.task({ roomId: 'different' });
  assert.throws(() => f.controller.readWorkPlan(outside.id, pilot.id), /room/);
  assert.throws(
    () => f.controller.createWork(outside.id, { ...start, objectiveWorkId: pilot.id }),
    /room/,
  );
  const privateWork = f.controller.createWork(outside.id, start);
  assert.throws(
    () =>
      f.controller.editWorkPlan(outside.id, privateWork.id, {
        operation: 'predict',
        baseRevision: 1,
        forecast: { ...forecast, basedOnTrialId: trial.id },
      }),
    /same objective/,
  );
  assert.equal(f.controller.workPlanContext(outside.id), undefined);
});

test('C1. Proposal, discussion and explicit adoption are separate. Versioned calendar change grants no permission', async (t) => {
  const f = await scenario(t);
  const { work, source, wakeup } = f.book();
  const registry = client(f, source);
  const change = {
    baseVersion: 0,
    action: 'replace',
    targets: [target(wakeup)],
    reason: 'Readers need a weekly briefing',
    instruction: 'Compile on Fridays only',
    schedule: {
      type: 'weekly',
      time: '09:30',
      timeZone: 'UTC',
      weekdays: [5],
      missedRunPolicy: 'skip',
    },
  };
  const data = { operation: 'propose', workId: work.id, change, impact: 'Fewer reports' };
  await assert.rejects(registry.invoke('work_plan', data), /complete target/);
  await registry.invoke('list_wakeups', { wakeupId: wakeup.id });
  const { proposal } = JSON.parse(await registry.invoke('work_plan', data)) as {
    proposal: WorkProposal;
  };
  assert.equal(proposal.status, 'pending');
  assert.equal(f.wake(wakeup.id).schedule.type, 'daily');
  const permissions = f.store.settings().permissions;
  const notice = f.store.get<Notification>('notifications', proposal.notificationId)!;
  assert.equal(notice.workProposalId, proposal.id);
  assert.equal(notice.sender?.kind, 'bot');
  const discussion = await f.controller.replyToNotification(notice.id, {
    body: 'Discuss Fridays before deciding',
    requestId: randomUUID(),
  });
  const quote = JSON.parse(discussion.message.notificationReply!.body);
  assert.equal(quote.workId, work.id);
  assert.equal(quote.status, 'pending');
  assert.equal(quote.change.instruction, change.instruction);
  assert.equal(f.wake(wakeup.id).revision, 1);
  assert.equal(f.store.get<WorkProposal>('workProposals', proposal.id)?.status, 'pending');
  const answer = await f.app.inject({
    method: 'POST',
    url: `/api/work-proposals/${proposal.id}`,
    payload: { answer: 'accept', locale: 'ja' },
  });
  assert.equal(answer.statusCode, 200, answer.body);
  assert.equal(answer.json().status, 'accepted');
  assert.equal(
    f.controller.decisions.resolve(proposal.id, 'accept').decisionId,
    answer.json().decisionId,
  );
  assert.throws(() => f.controller.decisions.resolve(proposal.id, 'decline'), /answered/);
  assert.equal(f.store.list('workDecisions').length, 1);
  assert.equal(f.wake(wakeup.id).prompt, change.instruction);
  assert.equal(f.wake(wakeup.id).schedule.type, 'weekly');
  assert.deepEqual(f.store.settings().permissions, permissions);
  assert.equal(f.store.list('approvals').length, 0);
});

test('C1/A4. Revisions on a reviewed trial or target invalidate proposals, never partially apply them', async (t) => {
  const f = await scenario(t);
  const { work, wakeup, source } = f.book();
  const trial = f.controller.editWorkPlan(source.id, work.id, {
    operation: 'predict',
    baseRevision: 1,
    forecast,
  }).trial!;
  f.controller.editWorkPlan(source.id, work.id, {
    operation: 'observe',
    baseRevision: 1,
    trialId: trial.id,
    observation: success,
  });
  const change = hold(wakeup);
  const result = f.controller.editWorkPlan(source.id, work.id, {
    operation: 'decide',
    baseRevision: 2,
    trialId: trial.id,
    choice: { ...choice, action: 'consult', change },
  });
  f.controller.editWorkPlan(source.id, work.id, {
    operation: 'observe',
    baseRevision: 3,
    trialId: trial.id,
    observation: { ...success, outcome: 'missed', value: 5, correction: 'New evidence' },
  });
  assert.throws(() => f.controller.decisions.resolve(result.proposal!.id, 'accept'), /outdated/);
  const proposal = f.controller.editWorkPlan(source.id, work.id, {
    operation: 'propose',
    change,
    impact: 'Timing',
  }).proposal!;
  f.controller.work.setWakeupExecutionMode(wakeup.id, 'independent', wakeup.revision);
  const url = `/api/work-proposals/${proposal.id}`;
  const preview = await f.app.inject({ method: 'GET', url });
  assert.equal(preview.json().stale, true);
  assert.equal(
    (await f.app.inject({ method: 'POST', url, payload: { answer: 'accept' } })).statusCode,
    409,
  );
  assert.equal(f.controller.decisions.resolve(proposal.id, 'decline').status, 'declined');
  assert.equal(f.wake(wakeup.id).status, 'scheduled');
  assert.equal(f.store.list('workDecisions').length, 0);
});

test('C3. A simple chat adds no trial or model call. No tool can resume paused work, adopt a proposal or impersonate the owner', async (t) => {
  const f = await scenario(t);
  const source = f.task();
  const registry = client(f, source);
  assert.equal(f.controller.workPlanContext(source.id), undefined);
  assert.equal(f.store.list('workTrials').length, 0);
  assert.equal(f.store.list('tasks').length, 1);
  const work = f.controller.createWork(source.id, start);
  f.controller.plans.edit(work.id, { operation: 'objective', baseRevision: 1, objective });
  await assert.rejects(
    registry.invoke('work_plan', {
      operation: 'objective',
      workId: work.id,
      baseRevision: 2,
      objective,
    }),
    /owner/,
  );
  await assert.rejects(
    registry.invoke('work_plan', { operation: 'accept', workId: work.id, actor: 'owner' }),
  );
  await f.controller.work.changeStatus(work.id, 'paused');
  assert.throws(
    () => f.controller.plans.edit(work.id, { operation: 'predict', baseRevision: 2, forecast }),
    /active/,
  );
  f.tick();
  assert.equal(f.work(work.id).status, 'paused');
  assert.equal(f.store.list('workTrials').length, 0);
  assert.equal(f.store.list('tasks').length, 1);
  assert.equal(f.store.list('workDecisions').length, 0);
});

test('B1/B2. Early evidence satisfies the waiting review without replaying the calendar observation or the original action', async (t) => {
  const f = await scenario(t);
  const source = f.task();
  const work = f.controller.createWork(source.id, start);
  const planned = f.controller.editWorkPlan(source.id, work.id, {
    operation: 'predict',
    baseRevision: 1,
    forecast,
    scheduleReview: true,
  });
  const review = await f.controller.manageWork(source.id, {
    operation: 'complete',
    workId: work.id,
    baseRevision: 2,
  });
  const items = review.completionReview!.items;
  assert.deepEqual(items.map((i) => i.kind).sort(), ['trial', 'wakeup']);
  const waiting = await f.controller.manageWork(source.id, {
    operation: 'complete',
    workId: work.id,
    baseRevision: review.revision,
    completion: {
      summary: 'Check the reader response later',
      decisions: items.map((i) => ({ itemId: i.id, action: 'wait', reason: 'Await confirmation' })),
    },
  });
  assert.equal(waiting.completionReview!.status, 'waiting');
  f.complete(source.id);
  f.controller.plans.edit(work.id, {
    operation: 'observe',
    trialId: planned.trial!.id,
    baseRevision: 1,
    observation: success,
  });
  f.tick(due - 60_000);
  const queued = f.work(work.id);
  assert.equal(queued.status, 'active');
  assert.equal(queued.completionReview!.status, 'review_queued');
  const created = f.store.list<Task>('tasks').filter((t) => t.id !== source.id);
  assert.equal(created.length, 1);
  assert.equal(created[0].wakeupId, undefined);
  assert.match(created[0].prompt, /11 vs 16 of 20/);
  assert.doesNotMatch(created[0].prompt, /OLD_DELIVERY/);
  f.tick(due);
  assert.equal(f.store.list('tasks').length, 2);
});

test('C1. Discussion after the proposer has finished quotes the proposal without preparing an executable decision', async (t) => {
  const f = await scenario(t);
  const { work, source, wakeup } = f.book();
  const p = f.controller.editWorkPlan(source.id, work.id, {
    operation: 'propose',
    change: hold(wakeup),
    impact: 'Wait until next week',
  }).proposal!;
  f.complete(source.id);
  const reply = await f.controller.replyToNotification(p.notificationId, {
    body: 'Can we keep Friday?',
    requestId: randomUUID(),
  });
  const fresh = reply.tasks[0];
  assert.notEqual(fresh.id, source.id);
  const quote = JSON.parse(fresh.notificationReply!.body);
  assert.equal(quote.proposalId, p.id);
  assert.equal(quote.change.targets[0].id, wakeup.id);
  assert.equal(quote.status, 'pending');
  assert.equal(f.wake(wakeup.id).status, 'scheduled');
  const update = {
    operation: 'objective' as const,
    baseRevision: f.work(work.id).revision,
    objective,
  };
  assert.throws(
    () => f.controller.editWorkPlan(fresh.id, work.id, { ...update, baseRevision: 999 }),
    /changed/,
  );
  assert.equal(f.current(fresh.id).workId, undefined);
  f.controller.editWorkPlan(fresh.id, work.id, update);
  assert.equal(f.current(fresh.id).workId, work.id);
  assert.equal(f.store.list('workDecisions').length, 0);
});
