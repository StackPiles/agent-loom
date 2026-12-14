import { z } from 'zod';
import type { Task } from '../shared/types.js';
import type { WorkItem, WorkCompletionItem } from '../shared/work.js';
import {
  latestObservation,
  trialNeedsResult,
  type WorkTrial,
  type TrialEntry,
} from '../shared/work-plans.js';
import { now, type Store } from './store.js';
import { conflict, workChangeSchema } from './work-decisions.js';

const text = (max = 2000) => z.string().trim().min(1).max(max);
const key = text(160);
const baseRevision = z.number().int().positive();
export const objectiveSchema = z.strictObject({
  goal: text(),
  beneficiary: text(600).optional(),
  criteria: text(),
  question: text(),
  stage: text(600).optional(),
  verified: text().optional(),
  unknown: text().optional(),
});
export const forecastSchema = z.strictObject({
  hypothesis: text(),
  method: text(),
  prediction: text(),
  measure: text(),
  reviewWhen: text(1000),
  reviewAt: z.string().datetime({ offset: true }).optional(),
  required: z.boolean(),
  basedOnTrialId: key.optional(),
  references: z.array(text(600)).max(12).optional(),
  skillIds: z.array(key).max(20).optional(),
});
export const observationSchema = z
  .strictObject({
    outcome: z.enum(['unavailable', 'inconclusive', 'supported', 'missed']),
    evidence: text(4000),
    value: z.number().finite().optional(),
    recheck: text(1000).optional(),
    correction: text().optional(),
  })
  .superRefine((o, ctx) => {
    if (o.outcome === 'unavailable' && o.value !== undefined)
      ctx.addIssue({
        code: 'custom',
        message: 'Missing measurements cannot have a numeric value, including zero.',
      });
    if (['unavailable', 'inconclusive'].includes(o.outcome) && !o.recheck)
      ctx.addIssue({
        code: 'custom',
        message: 'Describe when or how to check for missing evidence.',
      });
  });
export const choiceSchema = z
  .strictObject({
    action: z.enum(['keep', 'change', 'observe', 'wait', 'stop', 'consult']),
    reason: text(),
    nextStep: text(),
    appliesWhen: text(),
    limitations: text(),
    transferable: text(600).optional(),
    change: workChangeSchema.optional(),
  })
  .refine(
    (v) => (v.action === 'consult') === !!v.change,
    'Only consult requires a concrete change for owner review.',
  );
export const planEditSchema = z.discriminatedUnion('operation', [
  z.strictObject({ operation: z.literal('objective'), baseRevision, objective: objectiveSchema }),
  z.strictObject({ operation: z.literal('link'), baseRevision, objectiveWorkId: key.nullable() }),
  z.strictObject({
    operation: z.literal('predict'),
    baseRevision,
    forecast: forecastSchema,
    scheduleReview: z.boolean().optional(),
  }),
  z.strictObject({
    operation: z.literal('observe'),
    baseRevision,
    trialId: key,
    observation: observationSchema,
  }),
  z.strictObject({
    operation: z.literal('decide'),
    baseRevision,
    trialId: key,
    choice: choiceSchema,
  }),
  z.strictObject({ operation: z.literal('propose'), change: workChangeSchema, impact: text() }),
]);

export function workTrials(store: Store, work: WorkItem, limit?: number, offset = 0) {
  // Only the owner of the outstanding check sees it in completion review. The original
  // record and its provenance remain available to the source in the history view.
  if (!work.trialCount) return [];
  const rows = store.db
    .prepare(
      `SELECT data FROM objects WHERE kind='workTrials' AND json_extract(data,'$.roomId')=?
     AND coalesce(json_extract(data,'$.followUpWorkId'),json_extract(data,'$.workId'))=?
     ORDER BY updated_at DESC, rowid DESC LIMIT ? OFFSET ?`,
    )
    .iterate(work.roomId, work.id, limit ?? -1, offset) as IterableIterator<{ data: string }>;
  return Array.from(rows, (row) => JSON.parse(row.data) as WorkTrial);
}

export function trialItems(store: Store, work: WorkItem): WorkCompletionItem[] {
  return workTrials(store, work)
    .filter(trialNeedsResult)
    .map((trial) => ({
      id: 'trial:' + trial.id,
      kind: 'trial',
      trialId: trial.id,
      required: trial.forecast.required,
      revision: trial.revision,
      status: latestObservation(trial)?.outcome ?? 'pending',
      label:
        `${trial.forecast.prediction}\n${latestObservation(trial)?.recheck ?? trial.forecast.reviewWhen}`.slice(
          0,
          2000,
        ),
    }));
}

export function appendTrial(store: Store, trial: WorkTrial, entry: TrialEntry): WorkTrial {
  return store.patch<WorkTrial>('workTrials', trial.id, {
    entries: [...trial.entries, entry],
    revision: trial.revision + 1,
    updatedAt: entry.at,
    ...(entry.kind === 'dismiss' ? { dismissed: true } : {}),
    ...(entry.kind === 'defer' ? { followUpWorkId: entry.followUpWorkId } : {}),
  });
}

export function disposeTrial(
  store: Store,
  work: WorkItem,
  item: WorkCompletionItem,
  reason: string,
  followUpWorkId?: string,
  taskId?: string,
) {
  const trial = store.get<WorkTrial>('workTrials', item.trialId!);
  if (
    !trial ||
    trial.roomId !== work.roomId ||
    (trial.followUpWorkId ?? trial.workId) !== work.id ||
    trial.revision !== item.revision ||
    trial.forecast.required ||
    !trialNeedsResult(trial)
  )
    conflict('Review the outstanding result again before deferring or dismissing it.');
  appendTrial(store, trial, {
    kind: followUpWorkId ? 'defer' : 'dismiss',
    at: now(),
    reason,
    followUpWorkId,
    ...(taskId ? { taskId, botId: store.get<Task>('tasks', taskId)?.botId } : {}),
  });
}

export function validateObjectiveLink(
  store: Store,
  work: Pick<WorkItem, 'id' | 'roomId' | 'workspacePath' | 'objective'>,
  objectiveWorkId: string,
) {
  const root = store.get<WorkItem>('workItems', objectiveWorkId);
  if (
    !root ||
    work.id === root.id ||
    root.roomId !== work.roomId ||
    !root.objective ||
    root.objectiveWorkId ||
    work.objective ||
    root.workspacePath !== work.workspacePath ||
    root.status === 'cancelled' ||
    store.db
      .prepare(
        "SELECT 1 FROM objects WHERE kind='workItems' AND json_extract(data,'$.objectiveWorkId')=? LIMIT 1",
      )
      .get(work.id)
  )
    conflict(
      'Select a distinct root objective in this room and workspace. Nested or cyclic objectives are not supported.',
    );
  return root;
}
