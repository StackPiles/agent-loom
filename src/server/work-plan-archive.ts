import { z } from 'zod';
import { choiceSchema, forecastSchema, objectiveSchema, observationSchema } from './work-trials.js';
import { decisionScheduleSchema, groupSchema, workChangeSchema } from './work-decisions.js';

const key = z.string().min(1).max(160);
const version = z.number().int().positive();
const stamp = z.string().datetime({ offset: true });
const actor = { at: stamp, taskId: key.optional(), botId: key.optional() };
const ref = z.strictObject({ id: key, version });
const workFields = z.object({
  decisionVersion: version.optional(),
  guidanceVersion: version.optional(),
  checkpointPolicyVersion: version.optional(),
  guidance: ref.extend({ instruction: z.string().min(1).max(4000) }).optional(),
  groupRules: z
    .array(
      ref.extend({
        group: groupSchema,
        action: z.enum(['hold', 'replace']),
        instruction: z.string().min(1).max(4000).optional(),
        resume: ref.optional(),
      }),
    )
    .optional(),
  objective: objectiveSchema.optional(),
  objectiveWorkId: key.optional(),
  objectiveByOwner: z.boolean().optional(),
  unscheduledOrigin: z.boolean().optional(),
  trialCount: version.optional(),
  pendingTrialCount: z.number().int().nonnegative().optional(),
  approach: z
    .strictObject({
      trialId: key,
      trialRevision: version,
      nextStep: z.string().min(1).max(2000),
      action: z.enum(['keep', 'change', 'observe', 'wait', 'stop']),
    })
    .optional(),
});
const entry = z.discriminatedUnion('kind', [
  z.strictObject({ ...actor, kind: z.literal('observation'), observation: observationSchema }),
  z.strictObject({
    ...actor,
    kind: z.literal('choice'),
    choice: choiceSchema,
    proposalId: key.optional(),
  }),
  z.strictObject({
    ...actor,
    kind: z.enum(['defer', 'dismiss']),
    reason: z.string().min(1).max(4000),
    followUpWorkId: key.optional(),
  }),
]);
const base = { id: key, roomId: key, workId: key, createdAt: stamp };
const trialSchema = z.strictObject({
  ...base,
  author: z.strictObject(actor),
  forecast: forecastSchema,
  revision: version,
  updatedAt: stamp,
  entries: z.array(entry),
  skills: z.array(z.strictObject({ id: key, version })),
  observationWakeupId: key.optional(),
  followUpWorkId: key.optional(),
  dismissed: z.boolean().optional(),
});
const proposalSchema = z.strictObject({
  ...base,
  taskId: key,
  botId: key,
  notificationId: key,
  change: workChangeSchema,
  skipTaskIds: z.array(key).optional(),
  status: z.enum(['accepted', 'declined', 'pending']),
  current: z.string().max(4000),
  currentSchedule: decisionScheduleSchema.optional(),
  impact: z.string().min(1).max(2000),
  resolvedAt: stamp.optional(),
  decisionId: key.optional(),
  trialId: key.optional(),
  trialRevision: version.optional(),
});
const decisionSchema = z.strictObject({
  ...base,
  messageId: key,
  proposalId: key.optional(),
  requestId: z.string().uuid().optional(),
  version,
  change: workChangeSchema,
  replaces: z.array(key),
  stoppedTaskIds: z.array(key),
  revisedTaskIds: z.array(key),
  inFlightTaskIds: z.array(key),
  before: z
    .array(
      z.object({
        id: key,
        key,
        botId: key,
        revision: version,
        status: key,
        prompt: z.string(),
        reason: z.string(),
        schedule: z.object({ type: key }),
      }),
    )
    .max(200),
});
const wakeSchema = z.object({
  decision: ref.optional(),
  hold: ref.optional(),
  group: groupSchema.optional(),
  policyVersion: version.optional(),
  observationTrialId: key.optional(),
  resolvedTrialRevision: version.optional(),
});
const policySchema = z.strictObject({
  guidance: z.number().int().nonnegative(),
  reservation: z.number().int().nonnegative(),
  wakeupId: key.optional(),
});
type Saved = Record<string, unknown>;

/** Completed tasks and their messages can be purged. Durable references must stay scoped. */
export function validateSavedPlan(
  kind: string,
  value: Saved,
  read: (kind: string, id: string) => Saved | undefined,
): boolean {
  const lookup = (kind: string, id: unknown) =>
    typeof id === 'string' ? read(kind, id) : undefined;
  const sameRoom = (record?: Saved) => !!record && record.roomId === value.roomId;
  const workId = kind === 'workItems' ? value.id : value.workId;
  const scoped = (record?: Saved) => sameRoom(record) && record?.workId === workId;
  const changeOf = (r: z.infer<typeof ref>) => {
    const decision = read('workDecisions', r.id);
    if (!scoped(decision) || decision?.version !== r.version) return;
    return workChangeSchema.safeParse(decision.change).data;
  };
  if (kind === 'workItems') {
    const fields = workFields.safeParse(value);
    if (!fields.success) return false;
    const w = fields.data;
    if (w.approach) {
      const trial = read('workTrials', w.approach.trialId);
      if (
        !sameRoom(trial) ||
        trial?.revision !== w.approach.trialRevision ||
        (trial?.followUpWorkId ?? trial?.workId) !== value.id
      )
        return false;
      const last = Array.isArray(trial.entries)
        ? entry.safeParse(trial.entries.at(-1)).data
        : undefined;
      if (
        last?.kind !== 'choice' ||
        last.choice.action !== w.approach.action ||
        last.choice.nextStep !== w.approach.nextStep
      )
        return false;
    }
    if (w.objectiveWorkId) {
      const parent = read('workItems', w.objectiveWorkId);
      if (
        w.objective ||
        w.objectiveWorkId === value.id ||
        !sameRoom(parent) ||
        !parent?.objective ||
        parent.objectiveWorkId ||
        parent.workspacePath !== value.workspacePath
      )
        return false;
    }
    if (w.guidance) {
      const change = changeOf(w.guidance);
      if (
        change?.action !== 'guide' ||
        change.instruction !== w.guidance.instruction ||
        w.guidance.version !== w.guidanceVersion
      )
        return false;
    }
    if (Math.max(w.guidanceVersion ?? 0, w.checkpointPolicyVersion ?? 0) > (w.decisionVersion ?? 0))
      return false;
    if ((w.pendingTrialCount ?? 0) > (w.trialCount ?? 0)) return false;
    const groups = new Set<string>();
    for (const rule of w.groupRules ?? []) {
      const change = changeOf(rule);
      if (
        !change ||
        !('group' in change) ||
        change.group !== rule.group ||
        groups.has(rule.group) ||
        change.action !== rule.action ||
        rule.version > (w.decisionVersion ?? 0) ||
        (change.action === 'replace' ? change.instruction : undefined) !== rule.instruction
      )
        return false;
      groups.add(rule.group);
      if (rule.resume) {
        const prior = changeOf(rule.resume);
        if (
          rule.action !== 'hold' ||
          prior?.action !== 'replace' ||
          prior.group !== rule.group ||
          rule.resume.version >= rule.version
        )
          return false;
      }
    }
    return true;
  }
  if (
    (kind === 'automations' || kind === 'tasks') &&
    (value.contextWorkId !== undefined || value.contextPolicyVersion !== undefined)
  ) {
    const id = key.safeParse(value.contextWorkId);
    if (!id.success || id.data.trim() !== id.data || !key.safeParse(value.roomId).success)
      return false;
    const source = read('workItems', id.data);
    if (
      !source ||
      !sameRoom(source) ||
      typeof source.workspacePath !== 'string' ||
      value.workId !== undefined ||
      value.workRunId !== undefined ||
      value.wakeupId !== undefined ||
      value.workPolicy !== undefined
    )
      return false;
    if (kind === 'automations') return value.contextPolicyVersion === undefined;
    // Both records keep their original workspace if the room moves. A later
    // decision can supersede a saved task; never advance its stamp on restore.
    const policyVersion = value.contextPolicyVersion;
    if (
      value.workspacePath !== source.workspacePath ||
      typeof policyVersion !== 'number' ||
      !Number.isSafeInteger(policyVersion) ||
      policyVersion < 0 ||
      policyVersion > Number(source.guidanceVersion ?? 0)
    )
      return false;
    if (value.parentTaskId === undefined)
      return value.kind === 'automation' && value.rootTaskId === value.id && value.depth === 0;
    const parentId = key.safeParse(value.parentTaskId);
    if (
      !parentId.success ||
      parentId.data === value.id ||
      !key.safeParse(value.rootTaskId).success ||
      value.rootTaskId === value.id ||
      !version.safeParse(value.depth).success ||
      (value.kind !== 'chat' && value.kind !== 'automation')
    )
      return false;
    const parent = read('tasks', parentId.data);
    if (!parent) return value.status === 'completed';
    return (
      sameRoom(parent) &&
      parent.contextWorkId === id.data &&
      parent.rootTaskId === value.rootTaskId &&
      value.depth === Number(parent.depth) + 1
    );
  }
  if (kind === 'tasks' && value.workPolicy !== undefined) {
    const policy = policySchema.safeParse(value.workPolicy);
    if (!policy.success || !sameRoom(lookup('workItems', workId))) return false;
    return (
      (!value.wakeupId || value.wakeupId === policy.data.wakeupId) &&
      (!policy.data.wakeupId || scoped(read('wakeups', policy.data.wakeupId)))
    );
  }
  if (kind === 'wakeups') {
    const fields = wakeSchema.safeParse(value);
    if (!fields.success) return false;
    const w = fields.data;
    if (value.status === 'held' && (!w.hold || value.nextRunAt !== undefined)) return false;
    if (w.hold) {
      const change = changeOf(w.hold);
      if (
        change?.action !== 'hold' ||
        !change.targets.some((t) => t.id === value.id) ||
        !['held', 'cancelled'].includes(String(value.status)) ||
        w.hold.version !== w.policyVersion
      )
        return false;
    }
    if (w.decision) {
      const change = changeOf(w.decision);
      if (
        change?.action !== 'replace' ||
        change.instruction !== value.prompt ||
        w.decision.version > (w.policyVersion ?? 0) ||
        (change.group
          ? change.group !== (w.group ?? value.key)
          : !change.targets.some((t) => t.id === value.id))
      )
        return false;
    }
    if (w.resolvedTrialRevision && (!w.observationTrialId || value.status !== 'cancelled'))
      return false;
    if (w.observationTrialId) {
      const trial = read('workTrials', w.observationTrialId);
      if (!trial || !scoped(trial) || trial.observationWakeupId !== value.id) return false;
      if (w.resolvedTrialRevision && w.resolvedTrialRevision > Number(trial.revision)) return false;
    }
    const parent = lookup('workItems', workId);
    if (
      w.policyVersion &&
      (!sameRoom(parent) || w.policyVersion > Number(parent?.decisionVersion ?? 0))
    )
      return false;
    if (value.status === 'scheduled' && parent?.groupRules) {
      const rules = workFields.safeParse(parent).data?.groupRules;
      const rule = rules?.find((r) => r.group === (w.group ?? value.key));
      if (
        rule &&
        (rule.action === 'hold' || rule.id !== w.decision?.id || value.prompt !== rule.instruction)
      )
        return false;
    }
    return true;
  }
  if (kind === 'notifications' && value.workProposalId !== undefined) {
    const p = lookup('workProposals', value.workProposalId);
    return (
      sameRoom(p) &&
      p?.notificationId === value.id &&
      p?.status === value.workProposalStatus &&
      p?.taskId === value.taskId
    );
  }
  if (!['workProposals', 'workDecisions', 'workTrials'].includes(kind)) return true;
  const work = lookup('workItems', workId);
  if (!sameRoom(work)) return false;
  if (kind === 'workTrials') {
    const parsed = trialSchema.safeParse(value);
    if (!parsed.success) return false;
    const trial = parsed.data;
    if (!work?.trialCount || trial.revision !== trial.entries.length + 1) return false;
    if (trial.followUpWorkId && !sameRoom(read('workItems', trial.followUpWorkId))) return false;
    if (
      trial.forecast.basedOnTrialId &&
      (trial.forecast.basedOnTrialId === trial.id ||
        !sameRoom(read('workTrials', trial.forecast.basedOnTrialId)))
    )
      return false;
    if (trial.observationWakeupId && !scoped(read('wakeups', trial.observationWakeupId)))
      return false;
    let previous: string | undefined, followUp: string | undefined;
    for (const e of trial.entries) {
      if (previous === 'dismiss') return false;
      if (
        e.kind === 'choice' &&
        (previous !== 'observation' || (e.choice.action === 'consult') !== !!e.proposalId)
      )
        return false;
      if (e.kind === 'defer') {
        const dest = lookup('workItems', e.followUpWorkId);
        if (!sameRoom(dest) || dest?.deferredFromWorkId !== (followUp ?? workId)) return false;
        followUp = e.followUpWorkId;
      }
      previous = e.kind;
    }
    if ((previous === 'dismiss') !== !!trial.dismissed || followUp !== trial.followUpWorkId)
      return false;
    for (const e of [trial.author, ...trial.entries]) {
      if (!!e.taskId !== !!e.botId) return false;
      const source = lookup('tasks', e.taskId);
      if (source && (!sameRoom(source) || source.botId !== e.botId)) return false;
    }
    return !trial.forecast.required || (!trial.dismissed && !trial.followUpWorkId);
  }
  if (kind === 'workProposals') {
    const parsed = proposalSchema.safeParse(value);
    if (!parsed.success) return false;
    const p = parsed.data,
      source = read('tasks', p.taskId);
    if (source && (!sameRoom(source) || source.botId !== p.botId)) return false;
    if (p.trialId && !sameRoom(read('workTrials', p.trialId))) return false;
    const adopted = lookup('workDecisions', p.decisionId);
    if (
      (p.status === 'accepted') !== !!p.decisionId ||
      (p.decisionId && (!scoped(adopted) || adopted?.proposalId !== p.id))
    )
      return false;
    if ((p.change.action === 'skip') !== !!p.skipTaskIds || !!p.trialId !== !!p.trialRevision)
      return false;
    return p.change.targets.every((t) => scoped(read('wakeups', t.id)));
  }
  const parsed = decisionSchema.safeParse(value);
  if (!parsed.success) return false;
  const d = parsed.data,
    message = read('messages', d.messageId);
  if (
    message &&
    (!sameRoom(message) || message.authorType !== 'user' || message.authorId !== 'user')
  )
    return false;
  if (d.version !== d.change.baseVersion + 1 || d.version > Number(work?.decisionVersion ?? 0))
    return false;
  const revised = new Set(d.revisedTaskIds);
  for (const taskId of new Set([...d.stoppedTaskIds, ...revised, ...d.inFlightTaskIds])) {
    const task = read('tasks', taskId);
    if (task?.contextWorkId === undefined) continue;
    if (
      !sameRoom(task) ||
      task.contextWorkId !== workId ||
      (d.change.action !== 'guide' && d.change.action !== 'withdraw') ||
      (revised.has(taskId) &&
        (d.change.action !== 'guide' || Number(task.contextPolicyVersion) < d.version))
    )
      return false;
  }
  if (d.proposalId) {
    const proposal = read('workProposals', d.proposalId);
    if (!scoped(proposal) || proposal?.decisionId !== d.id || proposal.status !== 'accepted')
      return false;
  }
  if (
    d.before.length !== d.change.targets.length ||
    d.before.some(
      (before, i) =>
        before.id !== d.change.targets[i].id || before.revision !== d.change.targets[i].revision,
    )
  )
    return false;
  return (
    d.change.targets.every((t) => scoped(read('wakeups', t.id))) &&
    d.replaces.every((id) => scoped(read('workDecisions', id)))
  );
}
