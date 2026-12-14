import type { AutomationSchedule } from './schedules.js';
import type { Wakeup, WorkItem } from './work.js';
import type { Task } from './types.js';

/** Separate from record revisions. Checkpoint edits do not invalidate a running occurrence. */
export interface DecisionRef {
  id: string;
  version: number;
}

export interface DecisionTarget {
  id: string;
  revision: number;
}

export type WorkChange = {
  baseVersion: number;
  targets: DecisionTarget[];
  reason: string;
} & (
  | { action: 'guide'; instruction: string }
  | { action: 'withdraw' }
  | { action: 'clear_group'; group: string }
  | { action: 'hold' | 'release'; group?: string }
  | { action: 'replace'; instruction: string; group?: string; schedule?: AutomationSchedule }
  | { action: 'skip' }
);

export interface WorkDecision extends DecisionRef {
  workId: string;
  roomId: string;
  createdAt: string;
  messageId: string;
  proposalId?: string;
  change: WorkChange;
  replaces: string[];
  before: Pick<
    Wakeup,
    'id' | 'key' | 'botId' | 'revision' | 'status' | 'prompt' | 'reason' | 'schedule' | 'nextRunAt'
  >[];
  stoppedTaskIds: string[];
  revisedTaskIds: string[];
  inFlightTaskIds: string[];
  /** Only applicable to owner requests sent directly from the UI. */
  requestId?: string;
}

export interface WorkObjective {
  goal: string;
  beneficiary?: string;
  criteria: string;
  question: string;
  stage?: string;
  verified?: string;
  unknown?: string;
}

export interface TrialForecast {
  hypothesis: string;
  method: string;
  prediction: string;
  measure: string;
  reviewWhen: string;
  /** With an explicit instant the bot can request a one-off observation reservation. */
  reviewAt?: string;
  required: boolean;
  basedOnTrialId?: string;
  references?: string[];
  skillIds?: string[];
}

export interface TrialObservation {
  outcome: 'unavailable' | 'inconclusive' | 'supported' | 'missed';
  evidence: string;
  value?: number;
  recheck?: string;
  correction?: string;
}

export interface TrialChoice {
  action: 'keep' | 'change' | 'observe' | 'wait' | 'stop' | 'consult';
  reason: string;
  nextStep: string;
  appliesWhen: string;
  limitations: string;
  /** Optional reusable method stripped of client-specific evidence and identity. */
  transferable?: string;
  change?: WorkChange;
}

export interface WorkAuthor {
  at: string;
  taskId?: string;
  botId?: string;
}

export type TrialEntry = WorkAuthor &
  (
    | { kind: 'observation'; observation: TrialObservation }
    | { kind: 'choice'; choice: TrialChoice; proposalId?: string }
    | { kind: 'dismiss' | 'defer'; reason: string; followUpWorkId?: string }
  );

export interface WorkTrial {
  id: string;
  workId: string;
  roomId: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
  author: WorkAuthor;
  forecast: TrialForecast;
  skills: { id: string; version: number }[];
  entries: TrialEntry[];
  observationWakeupId?: string;
  /** Follow-up assignment never moves the source task, receipts or original evidence. */
  followUpWorkId?: string;
  dismissed?: boolean;
}

export function latestObservation(trial: WorkTrial) {
  return trial.entries.findLast((entry) => entry.kind === 'observation')?.observation;
}

export function latestChoice(trial: WorkTrial) {
  const last = trial.entries.at(-1);
  return last?.kind === 'choice' ? last.choice : undefined;
}

export function trialNeedsResult(trial: WorkTrial) {
  if (trial.dismissed) return false;
  const outcome = latestObservation(trial)?.outcome;
  return outcome !== 'supported' && (trial.forecast.required || outcome !== 'missed');
}

export interface WorkProposal {
  id: string;
  workId: string;
  roomId: string;
  taskId: string;
  botId: string;
  createdAt: string;
  change: WorkChange;
  impact: string;
  current: string;
  currentSchedule?: AutomationSchedule;
  /** A single-occurrence proposal cannot roll forward to a different occurrence. */
  skipTaskIds?: string[];
  status: 'pending' | 'accepted' | 'declined';
  notificationId: string;
  trialId?: string;
  trialRevision?: number;
  resolvedAt?: string;
  decisionId?: string;
}

export interface WorkPlanDetail {
  work: WorkItem;
  objectiveWork?: Pick<WorkItem, 'id' | 'name' | 'objective' | 'purpose' | 'status'>;
  trials: WorkTrial[];
  decisions: WorkDecision[];
  proposals: WorkProposal[];
  related: Array<{
    workId: string;
    trialId: string;
    workName: string;
    outcome: TrialObservation['outcome'];
    appliesWhen: string;
    limitations: string;
    transferable?: string;
    basedOnTrialId?: string;
  }>;
  /** Limits history, never the list of currently enforced rules. */
  more: boolean;
}

export interface ProposalView {
  proposal: WorkProposal;
  workName: string;
  targets: Pick<Wakeup, 'id' | 'key' | 'revision' | 'status' | 'prompt' | 'schedule' | 'botId'>[];
  stale: boolean;
  affectedTaskIds: string[];
  workRevision: number;
}

/** A handoff follows its own reservation branch, never an unrelated sibling in the same run. */
export function reservationSource(
  task: Task,
  lookup: (id: string) => Task | undefined,
): string | undefined {
  let cursor: Task | undefined = task;
  const seen = new Set<string>();
  while (
    cursor &&
    !seen.has(cursor.id) &&
    cursor.workId === task.workId &&
    cursor.roomId === task.roomId
  ) {
    const wakeId = cursor.wakeupId ?? cursor.workPolicy?.wakeupId;
    if (wakeId) return wakeId;
    if (!cursor.parentTaskId) break;
    seen.add(cursor.id);
    cursor = lookup(cursor.parentTaskId);
  }
}

export type WorkPlanEdit =
  | { operation: 'objective'; baseRevision: number; objective: WorkObjective }
  | { operation: 'link'; baseRevision: number; objectiveWorkId: string | null }
  | {
      operation: 'predict';
      baseRevision: number;
      forecast: TrialForecast;
      scheduleReview?: boolean;
    }
  | { operation: 'observe'; trialId: string; baseRevision: number; observation: TrialObservation }
  | { operation: 'decide'; trialId: string; baseRevision: number; choice: TrialChoice }
  | { operation: 'propose'; change: WorkChange; impact: string };
