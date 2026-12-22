import type { Task } from './types.js';
import type { Wakeup, WorkItem } from './work.js';

export interface WorkResumeItem {
  workId: string;
  baseRevision: number;
  /** Present only after the owner reviewed all uncertain actions at this revision. */
  review?: { summary?: string; nextStep?: string; receiptVersion?: string };
  /** Only these exact task attempts may be requeued. Omission resumes work alone. */
  tasks?: { id: string; updatedAt: string }[];
}

/** Only owner-visible identifiers. Raw tool arguments and results stay on the server. */
export interface WorkResumeEvidence {
  workId: string;
  receiptVersion: string;
  operations: { taskId: string; toolName: string; updatedAt: string; draftId?: string }[];
}

export interface WorkResumeResult {
  workId: string;
  queuedTaskIds: string[];
  error?: string;
}

export function workTaskFailure(task: Task): string {
  return `Task ${task.id} ${task.status}. Review its results and resume explicitly before continuing.`;
}

/** Shared by the review list and the server. Historical failures can still be
 * inspected and recovered individually from the room. */
export function isWorkResumeTask(work: WorkItem, task: Task, wakeups: readonly Wakeup[]): boolean {
  if (
    (work.status !== 'paused' && work.status !== 'blocked') ||
    task.workId !== work.id ||
    task.roomId !== work.roomId ||
    !task.workRunId ||
    task.contextWorkId ||
    task.kind === 'learning' ||
    (task.status !== 'failed' && task.status !== 'interrupted') ||
    task.archivedAt ||
    task.stopContext ||
    task.contextHold === 'waiting' ||
    (task.workPolicy?.guidance ?? 0) !== (work.guidanceVersion ?? 0) ||
    work.completionReview?.decisions?.some(
      (decision) => decision.itemId === `task:${task.id}` && decision.action !== 'wait',
    ) ||
    (work.reviewedAt &&
      Date.parse(task.updatedAt) <= Date.parse(work.reviewedAt) &&
      !(task.updatedAt === work.reviewedAt && work.lastError === workTaskFailure(task)))
  )
    return false;
  const wakeId = task.wakeupId ?? task.workPolicy?.wakeupId;
  if (!wakeId) return true;
  const wake = wakeups.find((item) => item.id === wakeId);
  return Boolean(
    wake &&
    wake.workId === work.id &&
    wake.roomId === work.roomId &&
    wake.status !== 'cancelled' &&
    wake.status !== 'held' &&
    !wake.hold &&
    (task.workPolicy?.reservation ?? 0) === (wake.policyVersion ?? 0) &&
    (!task.wakeupId || !wake.lastTaskId || wake.lastTaskId === task.id),
  );
}
