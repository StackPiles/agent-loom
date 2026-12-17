import { Type, type Static, type TSchema } from '@sinclair/typebox';
import { z } from 'zod';
import type { AutomationInput } from '../automations.js';
import { createWorkSchema, wakeupInputSchema, workInputSchema } from '../work.js';
import { planEditSchema } from '../work-trials.js';
import { latestChoice, latestObservation } from '../../shared/work-plans.js';
import type { ToolContext } from './contract.js';

type Register = <T extends TSchema>(
  name: string,
  label: string,
  description: string,
  parameters: T,
  run: (args: Static<T>, signal: AbortSignal) => Promise<string> | string,
  validate?: (args: Record<string, unknown>) => Record<string, unknown>,
) => void;

interface Helpers {
  sideEffect(
    context: ToolContext,
    toolName: string,
    args: Record<string, unknown>,
    execute: (claimedKey: string) => Promise<string> | string,
    preflight?: () => void,
  ): Promise<string>;
}

const text = (maxLength: number, description?: string) =>
  Type.String({ minLength: 1, maxLength, description });
const revision = Type.Optional(Type.Integer({ minimum: 1 }));
const checkpoint = Type.Object(
  {
    summary: Type.String({ maxLength: 4_000 }),
    completed: Type.String({ maxLength: 4_000 }),
    nextStep: Type.String({ maxLength: 4_000 }),
    continueWhenIdle: Type.Optional(
      Type.Boolean({
        description:
          'Request a one-time review after 15 minutes idle only for actionable unfinished work. Never set while waiting on the owner, an approval, another result or a scheduled time.',
      }),
    ),
    references: Type.Array(text(1_000), { maxItems: 24 }),
    doneWhen: text(2_000),
    pendingChecks: Type.Optional(
      Type.Array(text(1_000), {
        maxItems: 24,
        description:
          "Future checks and dependencies that do NOT block wake-ups: pending service review or publication after a confirmed submission, questions about service rules, waiting for user input, and checking a teammate's work. Describe what to inspect later and keep the useful reservation. Omit to preserve existing checks; send [] to clear them.",
      }),
    ),
    uncertainActions: Type.Array(text(1_000), {
      maxItems: 24,
      description:
        "ONLY external actions already attempted whose success or failure cannot be established, such as a submitted form or sent payment with no reliable receipt. State the attempted action, target and missing outcome evidence. A nonempty list blocks this ENTIRE work and ALL its reservations until owner review. A confirmed submission awaiting service review, future research, user input or a teammate's follow-up belongs in pendingChecks, NOT here. Use [] when there is no uncertain executed action; never hide a real unknown outcome to retry it.",
    }),
  },
  { additionalProperties: false },
);
const completion = Type.Object(
  {
    summary: text(
      4_000,
      'Explain how the requested purpose is satisfied, or what remains necessary while waiting. Cite observed results; never remove an explicit user requirement just to close the work.',
    ),
    decisions: Type.Array(
      Type.Object(
        {
          itemId: text(200, 'Exact opaque item id from the latest completionReview.items.'),
          action: Type.Union([
            Type.Literal('wait'),
            Type.Literal('dismiss'),
            Type.Literal('defer'),
          ]),
          reason: text(
            4_000,
            'Why this choice preserves the requested outcome: wait for necessary results, dismiss only unnecessary/duplicate/already-satisfied work with evidence, or save optional later work as a linked follow-up.',
          ),
        },
        { additionalProperties: false },
      ),
      { maxItems: 600, description: 'Explicitly account for every current remaining item.' },
    ),
    waitUntil: Type.Optional(
      text(
        100,
        'Future ISO 8601 timestamp with UTC offset for reassessment, never automatic success.',
      ),
    ),
    followUp: Type.Optional(
      Type.Object(
        { name: text(160), purpose: text(4_000) },
        {
          additionalProperties: false,
          description:
            'Name and purpose for deferred scope. Saves linked follow-up work without replaying old tasks or creating a wake-up. Schedule it separately only when useful and permitted.',
        },
      ),
    ),
  },
  { additionalProperties: false },
);
const scheduleCommon = {
  timeZone: text(100, 'Explicit IANA zone, for example Asia/Tokyo; do not infer it from language.'),
  missedRunPolicy: Type.Union([Type.Literal('run_once'), Type.Literal('skip')]),
};
const schedule = Type.Union([
  Type.Object(
    {
      type: Type.Literal('once'),
      dateTime: Type.String({
        pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}$',
        description: 'Future local date and time in the explicit timeZone, without a UTC offset.',
      }),
      ...scheduleCommon,
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal('daily'),
      time: Type.String({ pattern: '^\\d{2}:\\d{2}$' }),
      ...scheduleCommon,
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal('weekly'),
      time: Type.String({ pattern: '^\\d{2}:\\d{2}$' }),
      weekdays: Type.Array(Type.Integer({ minimum: 0, maximum: 6 }), {
        minItems: 1,
        maxItems: 7,
        description: '0=Sunday through 6=Saturday.',
      }),
      ...scheduleCommon,
    },
    { additionalProperties: false },
  ),
]);

const planRead = z.strictObject({
  operation: z.literal('read'),
  page: z.number().int().nonnegative().optional(),
  trialId: z.string().trim().min(1).max(160).optional(),
});
const excerpt = (value?: string) =>
  value && value.length > 240 ? value.slice(0, 240) + '…' : value;
// Keep discovery compact, especially for small models. The strict server schemas below
// validate length, versions, cross-field requirements and work scope on every call.
const field = Type.String();
const opt = Type.Optional(field);
const objective = Type.Object({
  goal: field,
  criteria: field,
  question: field,
  beneficiary: opt,
  stage: opt,
  verified: opt,
  unknown: opt,
});
const planCheckpoint = Type.Object({
  summary: field,
  completed: field,
  nextStep: field,
  continueWhenIdle: Type.Optional(Type.Boolean()),
  references: Type.Array(field),
  doneWhen: field,
  pendingChecks: Type.Optional(Type.Array(field)),
  uncertainActions: Type.Array(field),
});
const change = Type.Object({
  baseVersion: Type.Integer(),
  reason: field,
  targets: Type.Array(Type.Object({ id: field, revision: Type.Integer() })),
  action: Type.String({
    enum: ['guide', 'withdraw', 'clear_group', 'hold', 'replace', 'skip', 'release'],
  }),
  instruction: opt,
  group: opt,
  schedule: Type.Optional(Type.Object({}, { additionalProperties: true })),
});
const planTool = Type.Object(
  {
    workId: field,
    operation: Type.String({
      enum: ['read', 'objective', 'link', 'predict', 'observe', 'decide', 'propose'],
    }),
    baseRevision: revision,
    page: Type.Optional(Type.Integer({ minimum: 0 })),
    objective: Type.Optional(objective),
    objectiveWorkId: Type.Optional(Type.Union([field, Type.Null()])),
    forecast: Type.Optional(
      Type.Object({
        hypothesis: field,
        method: field,
        prediction: field,
        measure: field,
        reviewWhen: field,
        reviewAt: opt,
        required: Type.Boolean({ description: 'Is this outcome essential to work completion?' }),
        basedOnTrialId: opt,
        references: Type.Optional(Type.Array(field)),
        skillIds: Type.Optional(Type.Array(field)),
      }),
    ),
    scheduleReview: Type.Optional(Type.Boolean()),
    trialId: opt,
    observation: Type.Optional(
      Type.Object({
        outcome: Type.String({ enum: ['unavailable', 'inconclusive', 'supported', 'missed'] }),
        evidence: field,
        value: Type.Optional(Type.Number()),
        recheck: opt,
        correction: opt,
      }),
    ),
    choice: Type.Optional(
      Type.Object({
        action: Type.String({ enum: ['keep', 'change', 'observe', 'wait', 'stop', 'consult'] }),
        reason: field,
        nextStep: field,
        appliesWhen: field,
        limitations: field,
        transferable: opt,
      }),
    ),
    change: Type.Optional(change),
    impact: opt,
  },
  { additionalProperties: false },
);
/** Adapt older calendar-create calls to the same Work-backed reservation path. */
export function automationWakeupInput(
  context: ToolContext,
  input: AutomationInput,
  operationKey: string,
) {
  if (!input.enabled)
    throw new Error(
      'A bot wake-up must be an active reservation. Use the Automations editor to save a disabled owner-managed draft.',
    );
  if (input.prompt.length > 16_000)
    throw new Error('Wake-up instructions must be at most 16000 characters.');
  const snapshot = context.host.getSnapshot();
  // A previous reservation in this turn may have bound the persisted task;
  // createTools can still hold its original, unbound task object.
  const task = snapshot.tasks.find((item) => item.id === context.task.id) ?? context.task;
  const bot = snapshot.bots.find((item) => item.id === input.botId);
  if (!bot) throw new Error('Choose an enabled bot in this room.');
  return wakeupInputSchema.parse({
    operation: 'upsert',
    key: `automation-${operationKey}`,
    botHandle: bot.handle,
    reason: 'Run the requested work at the specified time.',
    prompt: input.prompt,
    schedule: input.schedule,
    ...(!task.workId
      ? {
          name: input.name,
          purpose: input.prompt.slice(0, 4_000),
          workKind: input.schedule?.type === 'once' ? 'task' : 'standing',
          checkpoint: {
            summary: 'Waiting for the scheduled time. The scheduled work has not run yet.',
            completed: '',
            nextStep: input.prompt.slice(0, 4_000),
            references: [],
            doneWhen:
              input.schedule?.type === 'once'
                ? 'The requested scheduled work has been completed.'
                : 'Continue the recurring responsibility until the owner ends it.',
            pendingChecks: [],
            uncertainActions: [],
          },
        }
      : {}),
  });
}

/** Room-authorized calendar reservations; owner-managed automation edits stay reviewed. */
export function addWakeTools(context: ToolContext, add: Register, helpers: Helpers): void {
  const { host, task } = context;
  if (task.kind === 'learning' || task.contextWorkId) return;
  // A compact listing is discovery only. Replacing a checkpoint requires a
  // complete record actually returned to this execution at that revision.
  const fullWorkRevisions = new Map<string, number>();
  const fullWakeRevisions = new Map<string, number>();

  // Keep the chat tool set stable across restart, binding and the next unbound
  // turn. WorkService enforces eligibility on the persisted task at execution.
  if (host.createWork && task.kind === 'chat')
    add(
      'start_work',
      'Track ongoing work',
      'Track a long-term request without scheduling a wake-up. Only from an unbound chat task. Use objectiveWorkId for an existing shared objective in this room. No permissions change. Skip for one-off questions.',
      Type.Object(
        {
          name: text(160),
          purpose: text(4000),
          workKind: Type.Optional(Type.String({ enum: ['task', 'standing'] })),
          checkpoint: planCheckpoint,
          objectiveWorkId: Type.Optional(text(160)),
          objective: Type.Optional(objective),
        },
        { additionalProperties: false },
      ),
      (input) => {
        const args = createWorkSchema.parse(input);
        return helpers.sideEffect(context, 'start_work', args, () => {
          const work = host.createWork!(task.id, args);
          fullWorkRevisions.set(work.id, work.revision);
          return JSON.stringify(work);
        });
      },
      (args) => createWorkSchema.parse(args),
    );

  if (host.readWorkPlan && host.editWorkPlan)
    add(
      'work_plan',
      'Read goals and review outcomes',
      'Read plan excerpts or pass trialId for full evidence (page 0+ newest first). objective/link/predict use work baseRevision. scheduleReview needs forecast.reviewAt with offset. observe/decide use trialId and trial baseRevision. No personal data in transferable, appliesWhen or limitations. propose needs impact and change. decide with choice.action=consult also needs top-level change. Use decisionVersion or 0 for baseVersion. Read complete targets by wakeupId first. guide/withdraw/clear_group use targets=[]. Only guide/replace require instruction. Proposals grant nothing.',
      planTool,
      (input) => {
        const { workId, ...rest } = input;
        if (rest.operation === 'read') {
          const { page, trialId } = planRead.parse(rest);
          if (trialId) {
            if (!host.readWorkTrial) throw new Error('Trial history unavailable.');
            return JSON.stringify(host.readWorkTrial(task.id, workId, trialId, page));
          }
          const detail = host.readWorkPlan!(task.id, workId, page);
          const { work, trials, decisions, proposals, objectiveWork, more, related } = detail;
          return JSON.stringify({
            workId,
            revision: work.revision,
            decisionVersion: work.decisionVersion ?? 0,
            guidance: work.guidance,
            objectiveWork,
            approach: work.approach,
            related: related.map((r) => ({
              ...r,
              limitations: excerpt(r.limitations),
              appliesWhen: excerpt(r.appliesWhen),
            })),
            trials: trials.map((t) => ({
              id: t.id,
              revision: t.revision,
              required: t.forecast.required,
              prediction: excerpt(t.forecast.prediction),
              reviewWhen: excerpt(t.forecast.reviewWhen),
              reviewAt: t.forecast.reviewAt,
              followUpWorkId: t.followUpWorkId,
              dismissed: t.dismissed,
              outcome: latestObservation(t)?.outcome,
              value: latestObservation(t)?.value,
              choice: latestChoice(t)?.action,
              entryCount: t.entries.length,
            })),
            decisions: decisions.map((d) => ({
              id: d.id,
              version: d.version,
              createdAt: d.createdAt,
              action: d.change.action,
              reason: excerpt(d.change.reason),
            })),
            proposals: proposals.map((p) => ({
              id: p.id,
              status: p.status,
              action: p.change.action,
              reason: excerpt(p.change.reason),
            })),
            nextPage: more ? (page ?? 0) + 1 : null,
          });
        }
        const args = planEditSchema.parse(rest);
        return helpers.sideEffect(
          context,
          'work_plan',
          { workId, ...args },
          () => {
            const result = host.editWorkPlan!(task.id, workId, args);
            return JSON.stringify({
              workId,
              revision: result.work.revision,
              objective: result.work.objective,
              objectiveWorkId: result.work.objectiveWorkId,
              trial: result.trial && { ...result.trial, entries: result.trial.entries.slice(-2) },
              proposal: result.proposal,
              reviewScheduled: result.reviewScheduled,
            });
          },
          () => {
            const change =
              args.operation === 'propose'
                ? args.change
                : args.operation === 'decide'
                  ? args.choice.change
                  : undefined;
            if (change?.targets.some((t) => fullWakeRevisions.get(t.id) !== t.revision))
              throw new Error(
                'Read each complete target with list_wakeups({wakeupId}) before proposing a change.',
              );
          },
        );
      },
      (raw) => {
        const { workId, ...rest } = raw;
        if (rest.operation === 'decide' && rest.change !== undefined) {
          const fields = z.record(z.string(), z.unknown()).parse(rest.choice);
          if (fields.change !== undefined) throw new Error('Supply the proposed change only once.');
          rest.choice = { ...fields, change: rest.change };
          delete rest.change;
        }
        return {
          workId: z.string().trim().min(1).max(160).parse(workId),
          ...(rest.operation === 'read' ? planRead.parse(rest) : planEditSchema.parse(rest)),
        };
      },
    );

  if (host.listWakeups) {
    const inputSchema = z
      .object({
        workId: z.string().trim().min(1).max(160).optional(),
        wakeupId: z.string().trim().min(1).max(160).optional(),
        includeFinished: z.boolean().optional(),
        limit: z.number().int().min(1).max(20).optional(),
        cursor: z.string().min(1).max(2048).optional(),
      })
      .strict();
    add(
      'list_wakeups',
      'Read work and wake-ups',
      'Read this room’s work, current UTC time, scheduling policy and revisions. Summary pages omit details. Follow nextCursor. Pass workId for a COMPLETE checkpoint with paged reservations, or wakeupId alone for one COMPLETE reservation and its work. includeFinished adds history to room summaries. A read grants no permission.',
      Type.Object(
        {
          workId: Type.Optional(
            text(160, 'Read this complete work and paginated reservation summaries.'),
          ),
          wakeupId: Type.Optional(text(160, 'Read this complete reservation and its work.')),
          includeFinished: Type.Optional(Type.Boolean()),
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
          cursor: Type.Optional(text(2048, 'Opaque nextCursor from the previous summary page.')),
        },
        { additionalProperties: false },
      ),
      ({ workId, ...options }) => {
        const listing = host.listWakeups!(task.id, workId, options);
        if (listing.view === 'detail' && listing.workItemsComplete)
          for (const work of listing.workItems) fullWorkRevisions.set(work.id, work.revision);
        if (listing.view === 'detail' && listing.wakeupsComplete)
          for (const wake of listing.wakeups) fullWakeRevisions.set(wake.id, wake.revision);
        return JSON.stringify(listing);
      },
      (args) => inputSchema.parse(args),
    );
  }

  if (host.manageWakeup)
    add(
      'manage_wakeup',
      'Schedule a continuation',
      'Schedule or cancel your own authorized wake-up. First upsert without work needs name, purpose and checkpoint. Use a stable key, reason, prompt and calendar with explicit timeZone and missedRunPolicy. botHandle defaults to you. For existing bookings read list_wakeups by wakeupId first and supply baseRevision, including key matches. Omit unchanged fields. Never copy excerpts or override owner instructions. A one-time check keeps its work run. Each recurring occurrence has a new run. Cancel affects only this reservation.',
      Type.Object(
        {
          operation: Type.Union([Type.Literal('upsert'), Type.Literal('cancel')]),
          group: Type.Optional(
            text(
              96,
              'Stable work-local category, defaulting to key. Use the same category for equivalent future steps and respect any owner rule.',
            ),
          ),
          workId: Type.Optional(text(160)),
          wakeupId: Type.Optional(text(160)),
          key: Type.Optional(
            Type.String({
              pattern: '^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$',
              description:
                'Stable purpose key for this author and target, for example review-results.',
            }),
          ),
          name: Type.Optional(text(160)),
          purpose: Type.Optional(text(4_000)),
          workKind: Type.Optional(Type.Union([Type.Literal('task'), Type.Literal('standing')])),
          botHandle: Type.Optional(text(160)),
          reason: Type.Optional(text(2_000)),
          prompt: Type.Optional(text(16_000)),
          executionMode: Type.Optional(
            Type.Union([Type.Literal('serial'), Type.Literal('independent')], {
              description:
                'Default serial waits for outstanding work tasks. Choose independent only when this step needs no outstanding result and can safely overlap without conflicting reads, writes or external actions. Same-bot sessions still serialize.',
            }),
          ),
          schedule: Type.Optional(schedule),
          checkpoint: Type.Optional({
            ...checkpoint,
            description:
              'Required when creating new work. Omit for existing work; use manage_work to update it.',
          }),
          baseRevision: revision,
        },
        { additionalProperties: false },
      ),
      (input) => {
        const args = wakeupInputSchema.parse(input);
        return helpers.sideEffect(
          context,
          'manage_wakeup',
          args,
          () => {
            const result = host.manageWakeup!(task.id, args);
            fullWorkRevisions.set(result.work.id, result.work.revision);
            fullWakeRevisions.set(result.wakeup.id, result.wakeup.revision);
            return JSON.stringify(result, null, 2);
          },
          () => {
            if (
              args.operation !== 'upsert' ||
              (args.prompt === undefined && args.reason === undefined)
            )
              return;
            const existing = host.getWakeupMutationTarget?.(task.id, args);
            if (
              existing &&
              (fullWakeRevisions.get(existing.id) !== args.baseRevision ||
                existing.revision !== args.baseRevision)
            )
              throw new Error(
                `This reservation revision is missing or has changed. Read the complete current reservation with list_wakeups({wakeupId:"${existing.id}"}) before replacing its prompt or reason, then use that baseRevision. Omit unchanged text fields to preserve them; summary excerpts are not complete instructions.`,
              );
          },
        );
      },
      (args) => wakeupInputSchema.parse(args),
    );

  if (host.manageWork)
    add(
      'manage_work',
      'Update or finish work',
      'Update, complete or cancel the whole work item you created using its current baseRevision. Before writing a checkpoint read the COMPLETE work in this execution via list_wakeups({workId}) or a successful management call. Preserve references and unresolved checks. Completion may return active work. Review each task, reservation, check and trial with exact itemId and reason. Wait for required results, dismiss unnecessary items with evidence or defer optional scope to a linked follow-up. A saved wait releases this response for later reassessment. Deferral starts no task. Never waive an explicit requirement or uncertain action.',
      Type.Object(
        {
          operation: Type.Union([
            Type.Literal('update'),
            Type.Literal('complete'),
            Type.Literal('cancel'),
          ]),
          workId: text(160),
          checkpoint: Type.Optional(checkpoint),
          completion: Type.Optional(completion),
          baseRevision: Type.Integer({
            minimum: 1,
            description: 'Current work revision from list_wakeups.',
          }),
        },
        { additionalProperties: false },
      ),
      (input) => {
        const args = workInputSchema.parse(input);
        return helpers.sideEffect(
          context,
          'manage_work',
          args,
          async () => {
            const work = await host.manageWork!(task.id, args);
            fullWorkRevisions.set(work.id, work.revision);
            return JSON.stringify(work, null, 2);
          },
          () => {
            if (
              args.checkpoint &&
              (args.baseRevision === undefined ||
                fullWorkRevisions.get(args.workId) !== args.baseRevision)
            )
              throw new Error(
                'The complete work revision is missing or has changed. Read the complete current work with list_wakeups({workId}) before replacing its checkpoint, then use that revision and preserve its references and pending checks. A summary listing is not a complete checkpoint.',
              );
          },
        );
      },
      (args) => workInputSchema.parse(args),
    );
}
