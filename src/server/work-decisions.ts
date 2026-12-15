import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Task, TaskInput, Notification } from '../shared/types.js';
import { canAcceptTaskInput } from '../shared/task-inputs.js';
import { reservationSource } from '../shared/work-plans.js';
import { autonomousWakeupPolicy, type WorkItem, type Wakeup } from '../shared/work.js';
import type {
  ProposalView,
  WorkChange,
  WorkDecision,
  WorkProposal,
  WorkTrial,
} from '../shared/work-plans.js';
import { nextScheduleAt, normalizeSchedule } from '../shared/schedules.js';
import type { Controller } from './controller.js';
import { assertRoomWritable } from './room-state.js';
import { id, now, type Store } from './store.js';
import { notifyTaskInputRuntime, saveTaskInput } from './task-inputs.js';

const text = (max: number) => z.string().trim().min(1).max(max);
export const groupSchema = z
  .string()
  .trim()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/);
const common = {
  baseVersion: z.number().int().nonnegative(),
  targets: z
    .array(z.strictObject({ id: text(160), revision: z.number().int().positive() }))
    .max(200),
  reason: text(2000),
};
export const decisionScheduleSchema = z.unknown().transform((raw, ctx) => {
  try {
    return normalizeSchedule(raw);
  } catch (err) {
    ctx.addIssue({ code: 'custom', message: (err as Error).message });
    return z.NEVER;
  }
});
export const workChangeSchema = z.discriminatedUnion('action', [
  z.strictObject({ ...common, action: z.literal('guide'), instruction: text(4000) }),
  z.strictObject({ ...common, action: z.literal('withdraw') }),
  z.strictObject({ ...common, action: z.literal('clear_group'), group: groupSchema }),
  z.strictObject({ ...common, action: z.literal('hold'), group: groupSchema.optional() }),
  z.strictObject({ ...common, action: z.literal('release'), group: groupSchema.optional() }),
  z.strictObject({
    ...common,
    action: z.literal('replace'),
    group: groupSchema.optional(),
    instruction: text(4000),
    schedule: decisionScheduleSchema.optional(),
  }),
  z.strictObject({ ...common, action: z.literal('skip') }),
]);
export const targetTasksSchema = z.array(text(160)).max(1000);
const directSchema = z.strictObject({
  change: workChangeSchema,
  requestId: z.string().uuid(),
  locale: z.enum(['en', 'ja']).optional(),
  expectedTaskIds: targetTasksSchema.optional(),
});

export function conflict(message: string, statusCode = 409): never {
  throw Object.assign(new Error(message), { statusCode });
}

export function planWork(store: Store, workId: string) {
  const work = store.get<WorkItem>('workItems', workId);
  if (!work) conflict('Work no longer exists.', 404);
  return work;
}

/** Handoffs pre-dating stored policy stamps also inherit their reservation. */
export function reservationOf(store: Store, task: Task): string | undefined {
  return reservationSource(task, (id) => store.get<Task>('tasks', id));
}

function currentTasks(store: Store, work: WorkItem) {
  // Policy previews also run while browsing the Inbox. Avoid decoding the
  // output of every historical task in the installation.
  const rows = store.db
    .prepare(
      `SELECT data FROM objects WHERE kind='tasks' AND json_extract(data,'$.roomId')=?
      AND (json_extract(data,'$.workId')=? OR json_extract(data,'$.contextWorkId')=?)
      AND json_extract(data,'$.stopContext') IS NULL
      AND (json_extract(data,'$.status') NOT IN ('completed','failed','stopped','interrupted')
        OR json_extract(data,'$.contextHold') IS NOT NULL) ORDER BY created_at,id`,
    )
    .iterate(work.roomId, work.id, work.id) as IterableIterator<{ data: string }>;
  return Array.from(rows, (row) => JSON.parse(row.data) as Task).filter(
    (t) => t.kind !== 'learning' && (canAcceptTaskInput(t) || t.contextHold),
  );
}
export function affectedTasks(store: Store, work: WorkItem, change: WorkChange) {
  const ids = new Set(change.targets.map((t) => t.id));
  return currentTasks(store, work).filter(
    (t) => isWorkWide(change) || (t.workId === work.id && ids.has(reservationOf(store, t) ?? '')),
  );
}
function sameSet(a: string[], b: string[]) {
  return a.length === b.length && new Set(a).size === a.length && b.every((id) => a.includes(id));
}

export function policyStamp(work: WorkItem, wake?: Wakeup): NonNullable<Task['workPolicy']> {
  return {
    guidance: work.guidanceVersion ?? 0,
    ...(wake ? { wakeupId: wake.id } : {}),
    reservation: wake?.policyVersion ?? 0,
  };
}

export function assertCurrentPolicy(store: Store, work: WorkItem, task: Task) {
  if (!work.decisionVersion && !task.workPolicy) return;
  const wakeId = reservationOf(store, task);
  const wake = wakeId && store.get<Wakeup>('wakeups', wakeId);
  if (
    (task.workPolicy?.guidance ?? 0) !== (work.guidanceVersion ?? 0) ||
    (wakeId &&
      (!wake ||
        wake.workId !== work.id ||
        wake.roomId !== work.roomId ||
        wake.status === 'held' ||
        (task.workPolicy?.reservation ?? 0) !== (wake.policyVersion ?? 0)))
  )
    conflict(
      'This task was superseded by a work decision. Read the current work instead of replaying old instructions.',
    );
}

function isWorkWide(change: WorkChange) {
  return change.action === 'guide' || change.action === 'withdraw';
}

export function changeTargets(store: Store, work: WorkItem, change: WorkChange): Wakeup[] {
  const room = assertRoomWritable(store, work.roomId);
  if (room.archived || ['completed', 'cancelled'].includes(work.status))
    conflict('This work is closed or archived.');
  if (change.baseVersion !== (work.decisionVersion ?? 0))
    conflict('The work policy changed. Review the current decision before applying this change.');
  if (change.action === 'clear_group') {
    if (change.targets.length || !work.groupRules?.some((r) => r.group === change.group))
      conflict(
        'Choose a current rule for future reservations. Existing reservations keep their instructions and holds.',
      );
    return [];
  }
  if (isWorkWide(change)) {
    if (change.targets.length)
      conflict('Work-wide guidance does not replace individual reservations.');
    if (change.action === 'withdraw' && !work.guidance)
      conflict('There is no current guidance to withdraw.');
    return [];
  }
  const ids = new Set(change.targets.map((t) => t.id));
  if (!ids.size || ids.size !== change.targets.length)
    conflict('Select distinct reservations in this work.');
  const group = 'group' in change && change.group;
  let active: Set<string | undefined> | undefined;
  const activeWakes = () =>
    (active ??= new Set(currentTasks(store, work).map((t) => reservationOf(store, t))));
  const targets = change.targets.map((target) => {
    const wake = store.get<Wakeup>('wakeups', target.id);
    if (
      !wake ||
      wake.roomId !== work.roomId ||
      wake.workId !== work.id ||
      target.revision !== wake.revision ||
      wake.cancelledBy === 'owner' ||
      !['scheduled', 'held', 'dispatched'].includes(wake.status)
    )
      conflict(
        'A reservation changed or is outside the selected work. Review the current targets.',
      );
    if (group && group !== (wake.group ?? wake.key))
      conflict('Every selected reservation must belong to the requested group.');
    const rule = work.groupRules?.find((r) => r.group === (wake.group ?? wake.key));
    if (
      rule &&
      !group &&
      ((rule.action === 'hold' && change.action === 'release') ||
        (change.action === 'replace' && change.instruction !== rule.instruction))
    )
      conflict('Review the entire group to change a decision that applies to future reservations.');
    if (change.action === 'release' ? wake.status !== 'held' : wake.status === 'held')
      conflict(
        'The selected reservations are not eligible for this action. Review their current state.',
      );
    if (wake.status === 'dispatched' && !activeWakes().has(wake.id))
      conflict('This occurrence has already finished.');
    if (wake.observationTrialId && change.action === 'replace')
      conflict('An observation reservation cannot be repurposed to perform another action.');
    if (change.action === 'replace' && change.schedule) {
      if (wake.status === 'dispatched' || group || ids.size !== 1)
        conflict('Change a calendar on one pending reservation at a time.');
      const next = nextScheduleAt(change.schedule, Date.now());
      if (
        !next ||
        Date.parse(next) <
          Date.now() + autonomousWakeupPolicy(room.autonomousWakeups).minIntervalMinutes * 60_000
      )
        conflict('Choose a future time respecting the room’s minimum interval.');
    }
    return wake;
  });
  if (group) {
    const active = activeWakes();
    if (
      store
        .list<Wakeup>('wakeups')
        .some(
          (w) =>
            w.roomId === work.roomId &&
            w.workId === work.id &&
            (['scheduled', 'held'].includes(w.status) ||
              (w.status === 'dispatched' && active.has(w.id))) &&
            (w.group ?? w.key) === group &&
            !ids.has(w.id),
        )
    )
      conflict('Group membership changed. Review all reservations in this group.');
  }
  return targets;
}

function changeWake(wake: Wakeup, decision: WorkDecision, active: boolean): Wakeup {
  const { change } = decision;
  const ref = { id: decision.id, version: decision.version };
  const updated = {
    ...wake,
    revision: wake.revision + 1,
    policyVersion: decision.version,
    updatedAt: decision.createdAt,
    retryAfter: undefined,
    lastError: undefined,
  };
  if (change.action === 'hold') {
    return { ...updated, status: 'held', hold: ref, nextRunAt: undefined };
  }
  if (change.action === 'release' || (change.action === 'skip' && !active)) {
    const after =
      change.action === 'skip' ? Math.max(Date.now(), Date.parse(wake.nextRunAt!)) : Date.now();
    const nextRunAt = nextScheduleAt(wake.schedule, after);
    return { ...updated, hold: undefined, nextRunAt, status: nextRunAt ? 'scheduled' : 'missed' };
  }
  if (change.action === 'replace') {
    return {
      ...updated,
      prompt: change.instruction,
      reason: change.reason,
      decision: ref,
      ...(change.schedule
        ? { schedule: change.schedule, nextRunAt: nextScheduleAt(change.schedule, Date.now()) }
        : {}),
    };
  }
  return updated;
}

function changeWork(store: Store, work: WorkItem, decision: WorkDecision): WorkItem {
  const { change } = decision;
  const ref = { id: decision.id, version: decision.version };
  const patch: Partial<WorkItem> = { decisionVersion: decision.version };
  if (change.action === 'guide' || change.action === 'withdraw') {
    patch.guidanceVersion = decision.version;
    patch.approach = undefined;
    patch.guidance =
      change.action === 'guide' ? { ...ref, instruction: change.instruction } : undefined;
  } else if ('group' in change && change.group) {
    const next = (work.groupRules ?? []).filter((r) => r.group !== change.group);
    const current = work.groupRules?.find((r) => r.group === change.group);
    if (change.action === 'release') {
      if (current?.action === 'replace') next.push(current);
      if (current?.resume) {
        const saved = store.get<WorkDecision>('workDecisions', current.resume.id);
        if (
          !saved ||
          saved.workId !== work.id ||
          saved.roomId !== work.roomId ||
          saved.version !== current.resume.version ||
          saved.change.action !== 'replace' ||
          saved.change.group !== change.group
        )
          conflict('The prior instruction is missing. Review the group with the owner.');
        next.push({
          ...current.resume,
          group: change.group,
          action: 'replace',
          instruction: saved.change.instruction,
        });
      }
    } else if (change.action !== 'clear_group')
      next.push({
        ...ref,
        group: change.group,
        action: change.action,
        ...(change.action === 'hold' && current?.action === 'replace'
          ? { resume: { id: current.id, version: current.version } }
          : {}),
        ...(change.action === 'replace' ? { instruction: change.instruction } : {}),
      });
    patch.groupRules = next;
  }
  return { ...work, ...patch, revision: work.revision + 1, updatedAt: decision.createdAt };
}

export function runningOperation(store: Store, taskId: string) {
  return !!store.db
    .prepare(
      "SELECT 1 FROM objects WHERE kind='operations' AND json_extract(data,'$.taskId')=? AND json_extract(data,'$.status')='started' LIMIT 1",
    )
    .get(taskId);
}

export function proposalView(store: Store, proposalId: string): ProposalView {
  const proposal = store.get<WorkProposal>('workProposals', proposalId);
  if (!proposal) conflict('Proposal not found.', 404);
  const work = planWork(store, proposal.workId);
  if (work.roomId !== proposal.roomId) conflict('Proposal is outside its room.');
  const trial = proposal.trialId ? store.get<WorkTrial>('workTrials', proposal.trialId) : undefined;
  const targets = proposal.change.targets.flatMap(({ id }) => {
    const w = store.get<Wakeup>('wakeups', id);
    return w && w.workId === work.id && w.roomId === work.roomId
      ? [
          {
            id,
            key: w.key,
            revision: w.revision,
            status: w.status,
            prompt: w.prompt,
            schedule: w.schedule,
            botId: w.botId,
          },
        ]
      : [];
  });
  let stale =
    !!proposal.trialId &&
    (trial?.revision !== proposal.trialRevision || trial?.roomId !== work.roomId);
  try {
    changeTargets(store, work, proposal.change);
  } catch {
    stale = true;
  }
  const affectedTaskIds = affectedTasks(store, work, proposal.change).map((t) => t.id);
  if (proposal.skipTaskIds && !sameSet(proposal.skipTaskIds, affectedTaskIds)) stale = true;
  return {
    proposal,
    workName: work.name,
    workRevision: work.revision,
    stale,
    targets,
    affectedTaskIds,
  };
}

/** Owner-only entry points. No runtime host exposes apply/resolve to a bot. */
export class WorkDecisions {
  constructor(private controller: Controller) {}
  private get store() {
    return this.controller.store;
  }

  apply(workId: string, raw: unknown) {
    const { change, requestId, locale, expectedTaskIds } = directSchema.parse(raw);
    const previous = this.store.get<WorkDecision>('workDecisions', 'decision_' + requestId);
    if (previous) {
      if (previous.workId !== workId || JSON.stringify(previous.change) !== JSON.stringify(change))
        conflict('The request ID was already used for another decision.');
      return previous;
    }
    return this.commit(
      planWork(this.store, workId),
      change,
      requestId,
      undefined,
      locale,
      expectedTaskIds,
    );
  }

  resolve(
    proposalId: string,
    answer: 'accept' | 'decline',
    locale?: 'en' | 'ja',
    expectedTaskIds?: string[],
  ): WorkProposal {
    const { proposal, stale } = proposalView(this.store, proposalId);
    const work = planWork(this.store, proposal.workId);
    assertRoomWritable(this.store, work.roomId);
    if (proposal.status !== 'pending') {
      if (proposal.status === (answer === 'accept' ? 'accepted' : 'declined')) return proposal;
      conflict('The proposal has already been answered.');
    }
    if (answer === 'accept') {
      if (stale)
        conflict('The proposal is outdated. Review the changed scope and request a new proposal.');
      this.commit(
        work,
        workChangeSchema.parse(proposal.change),
        undefined,
        proposal,
        locale,
        expectedTaskIds,
      );
    } else {
      this.store.db.exec('BEGIN IMMEDIATE');
      try {
        this.answered(proposal);
        this.store.db.exec('COMMIT');
      } catch (err) {
        this.store.db.exec('ROLLBACK');
        throw err;
      }
      this.controller.changed();
    }
    return this.store.get<WorkProposal>('workProposals', proposalId)!;
  }

  private answered(proposal: WorkProposal, decisionId?: string) {
    const status = decisionId ? 'accepted' : 'declined';
    const notice = this.store.get<Notification>('notifications', proposal.notificationId);
    if (!notice || notice.workProposalId !== proposal.id || notice.roomId !== proposal.roomId)
      conflict('The original proposal notification is unavailable.');
    this.store.patch<WorkProposal>('workProposals', proposal.id, {
      status,
      resolvedAt: now(),
      decisionId,
    });
    this.store.patch<Notification>('notifications', notice.id, {
      workProposalStatus: status,
      read: true,
    });
    this.store.event('work_proposal_answered', {
      roomId: proposal.roomId,
      workId: proposal.workId,
      proposalId: proposal.id,
      status,
    });
  }

  private commit(
    work: WorkItem,
    change: WorkChange,
    requestId?: string,
    proposal?: WorkProposal,
    locale?: 'en' | 'ja',
    expectedTaskIds?: string[],
  ) {
    const store = this.store;
    const ja = locale === 'ja';
    const settings = store.settings();
    const canReplan = !settings.demoMode && !!settings.model.modelId && !!settings.model.baseUrl;
    const inputs: TaskInput[] = [];
    const stops: Task[] = [];
    const decision: WorkDecision = {
      id: requestId ? 'decision_' + requestId : id('decision'),
      workId: work.id,
      roomId: work.roomId,
      version: (work.decisionVersion ?? 0) + 1,
      createdAt: now(),
      messageId: '',
      proposalId: proposal?.id,
      requestId,
      change,
      before: [],
      replaces: [],
      stoppedTaskIds: [],
      revisedTaskIds: [],
      inFlightTaskIds: [],
    };
    store.db.exec('BEGIN IMMEDIATE');
    try {
      const targets = changeTargets(store, work, change);
      const affected = affectedTasks(store, work, change);
      if (
        expectedTaskIds &&
        !sameSet(
          expectedTaskIds,
          affected.map((t) => t.id),
        )
      )
        conflict('The active tasks changed during review. Check the scope again.');
      const active = new Set(affected.map((t) => reservationOf(store, t)));
      const next = changeWork(store, work, decision);
      const replaced = new Set<string>();
      if (isWorkWide(change) && work.guidance) replaced.add(work.guidance.id);
      if ('group' in change && change.group) {
        const old = work.groupRules?.find((r) => r.group === change.group);
        if (old && !next.groupRules?.some((r) => r.id === old.id)) replaced.add(old.id);
      }
      const action = ja
        ? {
            guide: '仕事全体の方針',
            withdraw: '方針を撤回',
            clear_group: '今後の区分指定を解除',
            hold: '保留',
            replace: '指示を変更',
            release: '保留を解除',
            skip: '今回だけ見送り',
          }[change.action]
        : change.action;
      const body = [
        `${work.name} · ${action}${targets.length ? ' (' + targets.map((w) => w.key).join(', ') + ')' : ''}`,
        'group' in change && change.group ? (ja ? '区分 · ' : 'Group · ') + change.group : '',
        'instruction' in change ? change.instruction : '',
        change.reason,
      ]
        .filter(Boolean)
        .join('\n');
      decision.messageId = this.controller.addMessage({
        roomId: work.roomId,
        authorType: 'user',
        authorId: 'user',
        body,
        status: 'complete',
      }).id;
      for (const wake of targets) {
        const { id, key, botId, revision, status, prompt, reason, schedule, nextRunAt } = wake;
        decision.before.push({
          id,
          key,
          botId,
          revision,
          status,
          prompt,
          reason,
          schedule,
          nextRunAt,
        });
        if (change.action === 'replace' && wake.decision) replaced.add(wake.decision.id);
        if (change.action === 'release' && wake.hold) replaced.add(wake.hold.id);
        store.put('wakeups', changeWake(wake, decision, active.has(wake.id)));
      }
      decision.replaces = [...replaced];
      store.put('workItems', next);
      for (const task of affected) {
        const inFlight = runningOperation(store, task.id);
        if (inFlight) decision.inFlightTaskIds.push(task.id);
        const wakeId = reservationOf(store, task);
        const wake = wakeId ? store.get<Wakeup>('wakeups', wakeId) : undefined;
        if (
          canReplan &&
          (change.action === 'replace' || change.action === 'guide') &&
          canAcceptTaskInput(task) &&
          (change.action === 'guide' || task.wakeupId === wakeId) &&
          work.status === 'active' &&
          wake?.status !== 'held'
        ) {
          // A real owner decision can use the existing durable input barrier. Never feed a
          // pending proposal here, or turn one instruction into duplicate handoff actions.
          const requestId = randomUUID();
          const instruction = ja
            ? `方針 v${decision.version}。以前の矛盾する指示を破棄し、開始済みの操作の結果を確認してから再計画してください。権限の追加はありません。\n${change.instruction}`
            : `Policy v${decision.version}. Discard conflicting earlier instructions. Verify any started action before replanning. No new authority.\n${change.instruction}`;
          const { input } = saveTaskInput(
            this.controller,
            task,
            { requestId, body: instruction, mode: 'immediate' },
            [],
            store.secretFingerprint('work-decision', decision.id + task.id),
          );
          inputs.push(input);
          decision.revisedTaskIds.push(task.id);
          store.patch<Task>('tasks', task.id, {
            ...(task.contextWorkId
              ? { contextPolicyVersion: next.guidanceVersion }
              : { workPolicy: policyStamp(next, wake) }),
            updatedAt: now(),
            ...(task.status === 'queued' && change.action === 'replace' && task.wakeupId
              ? {
                  prompt: `Autonomous wake-up for work ${work.id}: ${work.name}\nRevised owner policy v${next.decisionVersion}. Inspect prior receipts. No additional authority.\nNext action: ${change.instruction}`,
                }
              : {}),
          });
        } else {
          const stopped = store.patch<Task>('tasks', task.id, {
            stopContext: {
              reason: 'work_superseded',
              actorType: 'owner',
              workId: work.id,
              decisionId: decision.id,
              at: decision.createdAt,
              detail: body.slice(0, 1000),
            },
            contextHold: undefined,
            updatedAt: now(),
          });
          decision.stoppedTaskIds.push(task.id);
          stops.push(stopped);
        }
      }
      store.put('workDecisions', decision);
      if (proposal) this.answered(proposal, decision.id);
      const revised = inputs.length,
        stopped = stops.length,
        started = decision.inFlightTaskIds.length;
      this.controller.addMessage({
        roomId: work.roomId,
        authorType: 'system',
        authorId: 'system',
        status: 'complete',
        body: ja
          ? `方針 v${decision.version} を反映しました。対象予約 ${targets.length} 件、再計画 ${revised} 件、停止対象 ${stopped} 件。${started ? `開始済みの操作を含む ${started} 件は結果の確認が必要です。` : '実行中の操作記録はありません。'}`
          : `Applied policy v${decision.version}. Reservations ${targets.length}, replanning ${revised}, stopping ${stopped}. In-flight tasks requiring verification ${started}.`,
      });
      store.event('work_decision', {
        roomId: work.roomId,
        workId: work.id,
        decisionId: decision.id,
        version: decision.version,
      });
      store.db.exec('COMMIT');
    } catch (error) {
      store.db.exec('ROLLBACK');
      throw error;
    }
    for (const input of inputs) notifyTaskInputRuntime(this.controller, input);
    for (const task of stops) {
      this.controller.supersedeTaskApprovals(task.id);
      // The old policy is already revoked. Let a claimed action publish its receipt first.
      if (!decision.inFlightTaskIds.includes(task.id))
        void this.controller.stop(task.id, task.stopContext).catch(() => this.controller.changed());
    }
    this.controller.changed();
    this.controller.runtime?.refreshScheduling?.();
    return decision;
  }
}
