import type { Task } from '../shared/types.js';
import { autonomousWakeupPolicy, type WorkItem, type Wakeup } from '../shared/work.js';
import {
  latestChoice,
  latestObservation,
  trialNeedsResult,
  type WorkChange,
  type WorkPlanDetail,
  type WorkPlanEdit,
  type WorkProposal,
  type WorkTrial,
  type WorkDecision,
  type WorkAuthor,
} from '../shared/work-plans.js';
import { id, now, type Store } from './store.js';
import { assertRoomWritable } from './room-state.js';
import { requireContextWork } from './automation-context.js';
import {
  affectedTasks,
  changeTargets,
  conflict,
  planWork,
  reservationOf,
} from './work-decisions.js';
import { appendTrial, planEditSchema, validateObjectiveLink, workTrials } from './work-trials.js';
import { saveNotification } from './notifications.js';
import type { WorkService } from './work.js';

const PAGE = 12;
function relatedLessons(store: Store, work: WorkItem, root: WorkItem | undefined) {
  if (!root?.objective) return [];
  const rows = store.db
    .prepare(
      `SELECT t.data FROM objects AS t INNER JOIN objects AS w ON w.kind='workItems' AND w.id=json_extract(t.data,'$.workId')
     WHERE t.kind='workTrials' AND json_extract(t.data,'$.roomId')=? AND json_extract(w.data,'$.roomId')=?
     AND coalesce(json_extract(w.data,'$.objectiveWorkId'),w.id)=? AND w.id<>?
     AND json_extract(t.data,'$.entries[#-1].kind')='choice'
     AND json_extract(t.data,'$.entries[#-1].choice.action')<>'consult'
     ORDER BY t.updated_at DESC,t.rowid DESC LIMIT 6`,
    )
    .iterate(work.roomId, work.roomId, root.id, work.id) as IterableIterator<{ data: string }>;
  return Array.from(rows, (row) => JSON.parse(row.data) as WorkTrial).filter((t) =>
    related(store, work, t),
  );
}
function checkRevision(actual: number, expected: number) {
  if (actual !== expected)
    conflict('This record changed. Read the current work or trial revision and try again.');
}
function author(task?: Task): WorkAuthor {
  return { at: now(), ...(task ? { taskId: task.id, botId: task.botId } : {}) };
}

function rootOf(store: Store, work: WorkItem) {
  if (!work.objectiveWorkId) return work;
  const root = store.get<WorkItem>('workItems', work.objectiveWorkId);
  return root?.roomId === work.roomId &&
    root.workspacePath === work.workspacePath &&
    !root.objectiveWorkId
    ? root
    : undefined;
}

function related(store: Store, work: WorkItem, trial: WorkTrial) {
  if (trial.roomId !== work.roomId) return false;
  if (trial.workId === work.id || trial.followUpWorkId === work.id) return true;
  const other = store.get<WorkItem>('workItems', trial.workId);
  const root = rootOf(store, work);
  return (
    !!other &&
    other.roomId === work.roomId &&
    !!root?.objective &&
    rootOf(store, other)?.id === root.id
  );
}

function proposalsFor(store: Store, work: WorkItem, limit: number, offset = 0) {
  const rows = store.db
    .prepare(
      `SELECT data FROM objects WHERE kind='workProposals'
    AND json_extract(data,'$.roomId')=? AND json_extract(data,'$.workId')=?
    ORDER BY updated_at DESC,rowid DESC LIMIT ? OFFSET ?`,
    )
    .iterate(work.roomId, work.id, limit, offset) as IterableIterator<{ data: string }>;
  return Array.from(rows, (row) => JSON.parse(row.data) as WorkProposal);
}

export class WorkPlans {
  constructor(
    private store: Store,
    private workService: WorkService,
    private changed: () => void,
  ) {}

  readTrial(taskId: string, workId: string, trialId: string, page = 0) {
    const { work } = this.workService.planActor(taskId, workId, false);
    const trial = this.store.get<WorkTrial>('workTrials', trialId);
    if (
      !trial ||
      trial.roomId !== work.roomId ||
      (trial.workId !== workId && trial.followUpWorkId !== workId)
    )
      conflict(
        'Inspect only your own trials. Shared results are in the related section of the plan.',
        404,
      );
    if (!Number.isSafeInteger(page) || page < 0 || page > 1_000_000) conflict('Invalid page.', 400);
    const entryCount = trial.entries.length;
    const end = Math.max(0, entryCount - page * 3);
    return {
      trial: { ...trial, entries: trial.entries.slice(Math.max(0, end - 3), end) },
      entryCount,
      nextPage: end > 3 ? page + 1 : null,
    };
  }

  read(workId: string, page = 0, taskId?: string): WorkPlanDetail {
    const work = taskId
      ? this.workService.planActor(taskId, workId, false).work
      : planWork(this.store, workId);
    if (!Number.isSafeInteger(page) || page < 0 || page > 1_000_000) conflict('Invalid page.', 400);
    const root = rootOf(this.store, work);
    const offset = page * PAGE;
    const history = (filter: string, sort: string) =>
      this.store.db.prepare(
        `SELECT data FROM objects WHERE kind=? AND json_extract(data,'$.roomId')=? AND (${filter})
      ORDER BY ${sort} DESC,rowid DESC LIMIT ? OFFSET ?`,
      );
    const decisions = Array.from(
      history("json_extract(data,'$.workId')=?", "json_extract(data,'$.version')").iterate(
        'workDecisions',
        work.roomId,
        work.id,
        PAGE + 1,
        offset,
      ) as IterableIterator<{ data: string }>,
      (row) => JSON.parse(row.data) as WorkDecision,
    );
    const trials = Array.from(
      history(
        "json_extract(data,'$.workId')=? OR json_extract(data,'$.followUpWorkId')=?",
        'updated_at',
      ).iterate('workTrials', work.roomId, work.id, work.id, PAGE + 1, offset) as IterableIterator<{
        data: string;
      }>,
      (row) => JSON.parse(row.data) as WorkTrial,
    );
    const proposals = proposalsFor(this.store, work, PAGE + 1, offset);
    const shared = relatedLessons(this.store, work, root).map((t) => {
      const choice = latestChoice(t)!;
      return {
        workId: t.workId,
        trialId: t.id,
        workName: planWork(this.store, t.workId).name,
        outcome: latestObservation(t)!.outcome,
        appliesWhen: choice.appliesWhen,
        limitations: choice.limitations,
        transferable: choice.transferable,
        basedOnTrialId: t.forecast.basedOnTrialId,
      };
    });
    return {
      work,
      ...(root?.objective
        ? {
            objectiveWork: {
              id: root.id,
              name: root.name,
              objective: root.objective,
              purpose: root.purpose,
              status: root.status,
            },
          }
        : {}),
      trials: trials.slice(0, PAGE),
      decisions: decisions.slice(0, PAGE),
      related: shared,
      proposals: proposals.slice(0, PAGE),
      more: [trials, decisions, proposals].some((records) => records.length > PAGE),
    };
  }

  edit(workId: string, raw: unknown, taskId?: string) {
    const input = planEditSchema.parse(raw);
    const work = planWork(this.store, workId);
    const room = assertRoomWritable(this.store, work.roomId);
    const task = taskId ? this.workService.planActor(taskId, work.id, true).task : undefined;
    if (room.archived || (work.status !== 'active' && (task || input.operation !== 'observe')))
      conflict('Work must be active. The owner can still append evidence without restarting work.');
    if (
      task &&
      work.createdByBotId !== task.botId &&
      !['observe', 'propose'].includes(input.operation)
    )
      conflict(
        'Only this work’s creator can change its plan. Assigned teammates can add observations and propose changes.',
      );
    if (
      !task &&
      (input.operation === 'propose' ||
        (input.operation === 'decide' && input.choice.action === 'consult'))
    )
      conflict('Only a real assigned task can send a proposal. Use the owner decision endpoint.');
    let trial: WorkTrial | undefined;
    let proposal: WorkProposal | undefined;
    let saved: WorkItem;
    const changes: Partial<WorkItem> = {};
    this.store.db.exec('BEGIN IMMEDIATE');
    try {
      if (task) this.workService.bindPlan(task, work);
      if (input.operation === 'link' || input.operation === 'objective') {
        checkRevision(work.revision, input.baseRevision);
        if (task && work.objectiveByOwner)
          conflict('The owner set these conditions. Propose a change instead.');
        if (input.operation === 'link') {
          if (input.objectiveWorkId) validateObjectiveLink(this.store, work, input.objectiveWorkId);
          changes.objectiveWorkId = input.objectiveWorkId ?? undefined;
        } else {
          if (work.objectiveWorkId)
            conflict('Update the representative work item for this shared objective.');
          changes.objective = input.objective;
        }
        changes.objectiveByOwner = !task;
      } else if (input.operation === 'predict') {
        checkRevision(work.revision, input.baseRevision);
        const { forecast } = input;
        if (forecast.basedOnTrialId) {
          const earlier = this.store.get<WorkTrial>('workTrials', forecast.basedOnTrialId);
          if (!earlier || !related(this.store, work, earlier) || !latestChoice(earlier))
            conflict('Reference a reviewed trial within the same objective and room.');
        }
        if (workTrials(this.store, work).filter(trialNeedsResult).length >= 100)
          conflict('Resolve outstanding trial checks before adding more.');
        const pins = task?.skillUses ?? [];
        if (forecast.skillIds?.some((id) => !pins.some((p) => p.id === id)))
          conflict('Only cite skills actually read by this task.');
        const who = author(task);
        trial = {
          id: id('trial'),
          workId,
          roomId: work.roomId,
          author: who,
          createdAt: who.at,
          updatedAt: who.at,
          revision: 1,
          forecast,
          entries: [],
          skills: pins
            .filter((p) => !forecast.skillIds || forecast.skillIds.includes(p.id))
            .map(({ id, version }) => ({ id, version })),
        };
        if (input.scheduleReview && !forecast.reviewAt)
          conflict('A calendar observation requires an explicit reviewAt instant.');
        if (input.scheduleReview && !task)
          conflict('Only the responsible task can reserve a review.');
        if (
          input.scheduleReview &&
          task &&
          autonomousWakeupPolicy(room.autonomousWakeups).mode !== 'off'
        ) {
          const at = new Date(Math.ceil(Date.parse(forecast.reviewAt!) / 60_000) * 60_000);
          const { wakeup } = this.workService.manageWakeup(task.id, {
            operation: 'upsert',
            workId,
            key: `observe-${trial.id}`,
            group: 'observation',
            reason: `Check evidence for ${trial.id}. ${forecast.reviewWhen}`,
            prompt: `Observation only. Read work_plan for trial ${trial.id}. Inspect the agreed source and record evidence or a missing result with a recheck condition. Never repeat the original action. Evaluate the prediction and decide what follows within the current policy.`,
            schedule: {
              type: 'once',
              dateTime: at.toISOString().slice(0, 16),
              timeZone: 'UTC',
              missedRunPolicy: 'run_once',
            },
          });
          this.store.patch<Wakeup>('wakeups', wakeup.id, { observationTrialId: trial.id });
          trial.observationWakeupId = wakeup.id;
        }
        this.store.put('workTrials', trial);
        changes.trialCount = (work.trialCount ?? 0) + 1;
      } else if (input.operation === 'propose') {
        proposal = this.propose(work, task!, input.change, input.impact);
      } else {
        const record = this.store.get<WorkTrial>('workTrials', input.trialId);
        if (
          !record ||
          record.roomId !== work.roomId ||
          (record.followUpWorkId ?? record.workId) !== work.id ||
          record.dismissed
        )
          conflict('This trial is unavailable for the current work.');
        checkRevision(record.revision, input.baseRevision);
        const previous = latestObservation(record);
        if (input.operation === 'observe') {
          if (
            previous &&
            ['supported', 'missed'].includes(previous.outcome) &&
            !input.observation.correction
          )
            conflict(
              'Give the reason for correcting a recorded result. Earlier measurements will remain visible.',
            );
          trial = appendTrial(this.store, record, {
            ...author(task),
            kind: 'observation',
            observation: input.observation,
          });
          if (work.approach?.trialId === record.id) changes.approach = undefined;
          if (record.observationWakeupId && !trialNeedsResult(trial)) {
            const wake = this.store.get<Wakeup>('wakeups', record.observationWakeupId);
            if (
              wake?.observationTrialId === record.id &&
              wake.workId === work.id &&
              wake.status === 'scheduled'
            )
              this.store.patch<Wakeup>('wakeups', wake.id, {
                status: 'cancelled',
                cancelledBy: task ? 'bot' : 'owner',
                resolvedTrialRevision: trial.revision,
                revision: wake.revision + 1,
                nextRunAt: undefined,
                retryAfter: undefined,
                updatedAt: now(),
              });
          }
        } else {
          if (!previous || latestChoice(record))
            conflict('A fresh observation is required before the next decision.');
          const { choice } = input;
          if (
            previous.outcome === 'unavailable' &&
            !['observe', 'wait', 'consult', 'stop'].includes(choice.action)
          )
            conflict(
              'Missing evidence cannot justify adopting or changing the tested method. Recheck the measurement first.',
            );
          if (choice.action === 'consult')
            proposal = this.propose(work, task!, choice.change!, choice.nextStep, record);
          trial = appendTrial(this.store, record, {
            ...author(task),
            kind: 'choice',
            choice,
            proposalId: proposal?.id,
          });
          if (choice.action !== 'consult')
            changes.approach = {
              trialId: record.id,
              trialRevision: trial.revision,
              nextStep: choice.nextStep,
              action: choice.action,
            };
        }
      }
      if (trial)
        changes.pendingTrialCount = workTrials(this.store, { ...work, ...changes }).filter(
          trialNeedsResult,
        ).length;
      saved = this.store.patch<WorkItem>('workItems', work.id, {
        ...changes,
        revision: work.revision + 1,
        updatedAt: now(),
      });
      this.store.event('work_plan_updated', {
        roomId: work.roomId,
        workId,
        taskId,
        operation: input.operation,
        trialId: trial?.id,
        proposalId: proposal?.id,
        revision: saved.revision,
      });
      this.store.db.exec('COMMIT');
    } catch (err) {
      this.store.db.exec('ROLLBACK');
      throw err;
    }
    this.changed();
    return {
      work: saved,
      trial,
      proposal,
      ...(input.operation === 'predict' ? { reviewScheduled: !!trial?.observationWakeupId } : {}),
    };
  }

  private propose(
    work: WorkItem,
    task: Task,
    change: WorkChange,
    impact: string,
    trial?: WorkTrial,
  ): WorkProposal {
    const targets = changeTargets(this.store, work, change);
    const rule =
      change.action === 'clear_group'
        ? work.groupRules?.find((r) => r.group === change.group)
        : undefined;
    const current = rule
      ? [rule.group, `v${rule.version}`, rule.instruction]
          .filter(Boolean)
          .join(' · ')
          .slice(0, 4000)
      : targets.length
        ? targets
            .map((w) => `${w.key} · v${w.revision} · ${w.prompt.slice(0, 200)}`)
            .join('\n')
            .slice(0, 4000)
        : (work.guidance?.instruction ?? work.purpose);
    const same = proposalsFor(this.store, work, 50).find(
      (p) =>
        p.status === 'pending' &&
        p.botId === task.botId &&
        p.trialId === trial?.id &&
        p.trialRevision === (trial ? trial.revision + 1 : undefined) &&
        JSON.stringify(p.change) === JSON.stringify(change),
    );
    if (same) return same;
    const proposalId = id('proposal');
    const notice = saveNotification(
      this.store,
      {
        roomId: work.roomId,
        taskId: task.id,
        senderBotId: task.botId,
        title: work.name.slice(0, 140),
        body: [change.reason, impact].join('\n').slice(0, 4000),
      },
      proposalId,
    );
    return this.store.put<WorkProposal>('workProposals', {
      id: proposalId,
      roomId: work.roomId,
      workId: work.id,
      taskId: task.id,
      botId: task.botId,
      createdAt: now(),
      trialId: trial?.id,
      trialRevision: trial ? trial.revision + 1 : undefined,
      current,
      ...(targets.length === 1 ? { currentSchedule: targets[0].schedule } : {}),
      change,
      impact,
      status: 'pending',
      notificationId: notice.id,
      ...(change.action === 'skip'
        ? { skipTaskIds: affectedTasks(this.store, work, change).map((t) => t.id) }
        : {}),
    });
  }

  /** Keep the current question and the evidence needed for the next choice ahead of general recency. */
  context(taskId: string) {
    const task = this.store.get<Task>('tasks', taskId);
    const work = task?.contextWorkId
      ? requireContextWork(this.store, task.roomId, task.contextWorkId, task)
      : task?.workId
        ? this.store.get<WorkItem>('workItems', task.workId)
        : undefined;
    if (!task || !work || task.kind === 'learning' || task.roomId !== work.roomId) return;
    const root = rootOf(this.store, work);
    const wakeId = reservationOf(this.store, task);
    const wake = wakeId ? this.store.get<Wakeup>('wakeups', wakeId) : undefined;
    const priority = new Map<string, WorkTrial>();
    for (const id of [wake?.observationTrialId, work.approach?.trialId]) {
      if (!id) continue;
      const trial = this.store.get<WorkTrial>('workTrials', id);
      if (
        trial &&
        trial.roomId === work.roomId &&
        (trial.followUpWorkId ?? trial.workId) === work.id
      )
        priority.set(trial.id, trial);
    }
    const current = [
      ...priority.values(),
      ...workTrials(this.store, work, 8).filter((t) => !priority.has(t.id)),
    ];
    const connected = relatedLessons(this.store, work, root);
    const sourceIds = new Set(
      current.flatMap((t) => (t.forecast.basedOnTrialId ? [t.forecast.basedOnTrialId] : [])),
    );
    for (const sourceId of sourceIds) {
      const source = this.store.get<WorkTrial>('workTrials', sourceId);
      if (
        source &&
        related(this.store, work, source) &&
        latestChoice(source) &&
        latestChoice(source)?.action !== 'consult'
      )
        connected.unshift(source);
    }
    const choices = task.contextWorkId ? [] : proposalsFor(this.store, work, 3);
    if (
      !task.contextWorkId &&
      !current.length &&
      !connected.length &&
      !root?.objective &&
      !choices.length
    )
      return;
    const clip = (value?: string, size = 280) =>
      value && value.length > size ? value.slice(0, size) + '…' : value;
    const trials = Array.from(
      new Map(
        [...current.slice(0, 3), ...connected.slice(0, 3), ...current.slice(3)].map((t) => [
          t.id,
          t,
        ]),
      ).values(),
    ).filter(
      (trial) =>
        !task.contextWorkId ||
        (latestObservation(trial) &&
          latestChoice(trial) &&
          latestChoice(trial)?.action !== 'consult'),
    );
    return {
      ...(task.contextWorkId
        ? {
            contextWorkId: work.id,
            name: work.name,
            purpose: clip(work.purpose, 600),
            guidanceVersion: work.guidanceVersion ?? 0,
            currentOwnerGuidance: work.guidance,
            evaluatedApproach: work.approach && {
              action: work.approach.action,
              nextStep: clip(work.approach.nextStep),
            },
          }
        : {}),
      ...(root?.objective
        ? {
            objectiveWorkId: root.id,
            goal: clip(root.objective.goal, 600),
            criteria: clip(root.objective.criteria, 600),
            question: clip(root.objective.question, 500),
            beneficiary: clip(root.objective.beneficiary),
            stage: clip(root.objective.stage),
            verified: clip(root.objective.verified),
            unknown: clip(root.objective.unknown),
          }
        : {}),
      trials: trials.slice(0, 6).map((t) => {
        const choice = latestChoice(t),
          observation = latestObservation(t);
        // Linked automations receive the same limited results as related work,
        // including for their source. Never forward raw evidence or proposals.
        const own = !task.contextWorkId && (t.followUpWorkId ?? t.workId) === work.id;
        return {
          id: t.id,
          revision: t.revision,
          relatedOnly: !own,
          ...(own
            ? {
                prediction: clip(t.forecast.prediction),
                method: clip(t.forecast.method),
                measure: clip(t.forecast.measure),
                required: t.forecast.required,
                reviewAt: t.forecast.reviewAt,
                reviewWhen: clip(t.forecast.reviewWhen),
                basedOn: t.forecast.basedOnTrialId,
                evidence: clip(observation?.evidence),
                value: observation?.value,
                recheck: clip(observation?.recheck),
              }
            : {}),
          outcome: observation?.outcome ?? 'pending',
          ...(choice
            ? {
                choice: choice.action,
                appliesWhen: clip(choice.appliesWhen),
                limits: clip(choice.limitations),
                transferable: clip(choice.transferable),
                ...(own && choice.action !== 'consult'
                  ? { reason: clip(choice.reason), nextStep: clip(choice.nextStep) }
                  : {}),
              }
            : {}),
        };
      }),
      missedTrials: trials
        .filter((t) => latestObservation(t)?.outcome === 'missed')
        .slice(0, 6)
        .map((t) => t.id),
      proposals: choices.map((p) => ({
        id: p.id,
        status: p.status,
        action: p.change.action,
        reason: clip(p.change.reason),
      })),
    };
  }
}
