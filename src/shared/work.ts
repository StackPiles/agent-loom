import type { AutomationSchedule } from './schedules.js';
import type { DecisionRef, WorkObjective } from './work-plans.js';

export const RETRY_DELAYS_MS = [60_000, 180_000] as const;

/** Owner-controlled room policy. Missing on older rooms means disabled. */
export interface AutonomousWakeupPolicy {
  mode: 'off' | 'self' | 'room';
  minIntervalMinutes: number;
  maxPendingWakeups: number;
  maxRunsPerHour: number;
}

export const DEFAULT_AUTONOMOUS_WAKEUP_POLICY: AutonomousWakeupPolicy = {
  mode: 'off',
  minIntervalMinutes: 5,
  maxPendingWakeups: 24,
  maxRunsPerHour: 12,
};

export function autonomousWakeupPolicy(
  value?: Partial<AutonomousWakeupPolicy>,
): AutonomousWakeupPolicy {
  return { ...DEFAULT_AUTONOMOUS_WAKEUP_POLICY, ...value };
}

export interface WorkCheckpoint {
  summary: string;
  completed: string;
  nextStep: string;
  /** One idle review for an explicitly actionable, unscheduled next step. */
  continueWhenIdle?: boolean;
  references: string[];
  doneWhen: string;
  /** Future checks and dependencies; these do not block scheduled continuation. */
  pendingChecks?: string[];
  /** Already attempted external actions whose success or failure is unknown. */
  uncertainActions: string[];
}

export interface WorkCompletionDecision {
  /** Opaque identity returned in completionReview.items. */
  itemId: string;
  action: 'wait' | 'dismiss' | 'defer';
  /** Evidence that this choice preserves the work's requested purpose. */
  reason: string;
}

export interface WorkCompletionInput {
  summary: string;
  decisions: WorkCompletionDecision[];
  /** A review deadline, never a deadline for declaring the work successful. */
  waitUntil?: string;
  followUp?: { name: string; purpose: string };
}

export interface WorkCompletionItem {
  id: string;
  kind: 'task' | 'wakeup' | 'check' | 'trial';
  trialId?: string;
  required?: boolean;
  label: string;
  taskId?: string;
  wakeupId?: string;
  /** The last occurrence observed when reviewing a recurring reservation. */
  lastTaskId?: string;
  /** Reservation revision or accepted owner-instruction generation. */
  revision?: number;
  status?: string;
}

export interface WorkCompletionReview {
  id: string;
  status: 'needs_review' | 'waiting' | 'review_queued' | 'resolved';
  requestedByTaskId?: string;
  workRunId: string;
  requestedAt: string;
  items: WorkCompletionItem[];
  decisions?: WorkCompletionDecision[];
  summary?: string;
  waitUntil?: string;
  reviewTaskId?: string;
  followUpWorkId?: string;
  lastError?: string;
  retryAfter?: string;
  /** Limits automatic reviews when repeatedly waiting on the same unresolved work. */
  attempts: number;
}

export interface WorkItem {
  id: string;
  /** Absent on legacy work. Only explicit decisions advance this version. */
  decisionVersion?: number;
  /** Version under which a revised checkpoint step was written. */
  checkpointPolicyVersion?: number;
  guidance?: DecisionRef & { instruction: string };
  guidanceVersion?: number;
  groupRules?: Array<
    DecisionRef & {
      group: string;
      action: 'hold' | 'replace';
      instruction?: string;
      resume?: DecisionRef;
    }
  >;
  objective?: WorkObjective;
  objectiveWorkId?: string;
  objectiveByOwner?: boolean;
  /** May be tracked even while autonomous scheduling is disabled. */
  unscheduledOrigin?: boolean;
  idleReview?: { taskId: string; at: string; progress: string };
  trialCount?: number;
  pendingTrialCount?: number;
  /** A team method has no authority to change a policy, a calendar or bot permissions. */
  approach?: {
    trialId: string;
    trialRevision: number;
    nextStep: string;
    action: 'keep' | 'change' | 'observe' | 'wait' | 'stop';
  };
  roomId: string;
  name: string;
  purpose: string;
  kind: 'task' | 'standing';
  status: 'active' | 'paused' | 'blocked' | 'completed' | 'cancelled';
  createdByBotId: string;
  sourceTaskId: string;
  /** The owner's room description and bot role at creation; never a tool-provided grant. */
  scope: string;
  workspacePath: string;
  checkpoint: WorkCheckpoint;
  revision: number;
  createdAt: string;
  updatedAt: string;
  lastError?: string;
  /** Failed independent runs hold their own reservation and serial successors. */
  independentFailureIds?: string[];
  /** A closing bot task may produce its final answer but may not run more tools. */
  finishedByTaskId?: string;
  /** The owner explicitly reviewed a blocked/paused continuation at this instant. */
  reviewedAt?: string;
  completionReview?: WorkCompletionReview;
  /** Saved follow-up scope; old tasks and operation receipts keep their original work. */
  deferredFromWorkId?: string;
  /** Full saved backlog; the short checkpoint may summarize only its first items. */
  deferredItems?: Array<WorkCompletionItem & { reason: string }>;
}

export interface WakeupOccurrence {
  id: string;
  wakeupId: string;
  workId: string;
  roomId: string;
  dueAt: string;
  recordedAt: string;
  taskId?: string;
  missed?: boolean;
  blockingTaskId?: string;
  roomIntervalUntil?: string;
}

export interface Wakeup {
  decision?: DecisionRef;
  hold?: DecisionRef;
  policyVersion?: number;
  /** The immutable work-local category, defaulting to the stable key. */
  group?: string;
  observationTrialId?: string;
  /** Evidence arrived before this one-time calendar check. No action was dispatched. */
  resolvedTrialRevision?: number;
  executionMode?: 'serial' | 'independent';
  id: string;
  workId: string;
  roomId: string;
  botId: string;
  createdByBotId: string;
  sourceTaskId: string;
  /** Stable per-work, per-author, per-target key for updating the same next step. */
  key: string;
  reason: string;
  prompt: string;
  schedule: AutomationSchedule;
  status: 'scheduled' | 'held' | 'dispatched' | 'missed' | 'cancelled';
  nextRunAt?: string;
  lastRunAt?: string;
  lastTaskId?: string;
  lastError?: string;
  /** Retained across one-time continuations. Recurring occurrences get a fresh run at dispatch. */
  workRunId: string;
  retryAfter?: string;
  /** Owner cancellation cannot be silently undone by a bot upsert. */
  cancelledBy?: 'owner' | 'bot';
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export interface WakeupListOptions {
  /** Include completed/cancelled work and dispatched/missed/cancelled reservations. */
  includeFinished?: boolean;
  /** Maximum records per collection; the serialized byte budget may shorten a page further. */
  limit?: number;
  cursor?: string;
  /** Read one complete reservation instead of a summary page. */
  wakeupId?: string;
}

interface WakeupListingContext {
  currentTimeUtc: string;
  policy: AutonomousWakeupPolicy;
}

export interface WakeupReservationDetailListing extends WakeupListingContext {
  view: 'detail';
  recordsComplete: true;
  workItemsComplete: true;
  wakeupsComplete: true;
  selection: { workId: string; wakeupId: string };
  workItems: WorkItem[];
  wakeups: Wakeup[];
}

export interface WorkItemSummary {
  decisionVersion?: number;
  objectiveWorkId?: string | null;
  trialCount?: number;
  pendingTrialCount?: number;
  id: string;
  name: string;
  kind: WorkItem['kind'];
  status: WorkItem['status'];
  createdByBotId: string;
  revision: number;
  summaryExcerpt: string;
  nextStepExcerpt: string;
  pendingCheckCount: number;
  uncertainActionCount: number;
  completionReviewStatus: WorkCompletionReview['status'] | null;
  completionReviewItemCount: number;
  deferredItemCount: number;
  lastErrorExcerpt: string;
}

export interface WakeupSummary {
  group?: string;
  decision?: DecisionRef | null;
  hold?: DecisionRef | null;
  observationTrialId?: string | null;
  id: string;
  workId: string;
  botId: string;
  createdByBotId: string;
  key: string;
  status: Wakeup['status'];
  revision: number;
  reasonExcerpt: string;
  promptExcerpt: string;
  schedule: AutomationSchedule;
  nextRunAt: string | null;
  lastTaskId: string | null;
  cancelledBy: Wakeup['cancelledBy'] | null;
  lastErrorExcerpt: string;
}

export interface WakeupSummaryListing extends WakeupListingContext {
  view: 'summary';
  /** Summary fields are never a complete checkpoint or replacement update. */
  recordsComplete: false;
  detailInstructions: string;
  currentWorkId: string | null;
  includeFinished: boolean;
  total: { workItems: number; wakeups: number };
  omittedFinished: { workItems: number; wakeups: number };
  workItems: WorkItemSummary[];
  wakeups: WakeupSummary[];
  hasMore: boolean;
  nextCursor: string | null;
}

export interface WakeupWorkDetailListing extends WakeupListingContext {
  view: 'detail';
  recordsComplete: false;
  workItemsComplete: true;
  wakeupsComplete: false;
  selection: { workId: string };
  workItems: WorkItem[];
  wakeups: WakeupSummary[];
  includeFinished: boolean;
  totalWakeups: number;
  omittedFinishedWakeups: number;
  hasMore: boolean;
  nextCursor: string | null;
  detailInstructions: string;
}

export type WakeupListing =
  WakeupReservationDetailListing | WakeupWorkDetailListing | WakeupSummaryListing;
