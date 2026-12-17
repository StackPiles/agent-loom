import { isModelOutputError } from './model-output-error.js';
import { classifyTaskInterruption } from '../shared/task-interruption.js';
import { isConversationCapacityError } from '../shared/context-recovery.js';
import type { Approval, Room, Task } from '../shared/types.js';
import { RETRY_DELAYS_MS, type Wakeup, type WorkItem } from '../shared/work.js';
import type { MailDraft } from '../shared/mail-accounts.js';
import type { OperationRecord } from './runtime/contract.js';
import { isChromePreflightTimeout, operationNeedsReview } from './task-history.js';
import type { Store } from './store.js';

const TRANSIENT_INTERRUPTS = new Set([
  'server_shutdown',
  'process_sigint',
  'process_sigterm',
  'supervisor_shutdown',
  'supervisor_disconnect',
  'unexpected',
]);

export function workTaskFailure(task: Task): string {
  return `Task ${task.id} ${task.status}. Review its results and resume explicitly before continuing.`;
}

export function transientFailure(task: Task): boolean {
  const error = task.error ?? '';
  if (task.status === 'interrupted')
    return (
      error === 'Server restarted. Review the activity and resume explicitly.' ||
      TRANSIENT_INTERRUPTS.has(classifyTaskInterruption(error))
    );
  if (task.status !== 'failed') return false;
  if (
    task.retryableModelFailure === true ||
    isModelOutputError(error) ||
    isChromePreflightTimeout(error) ||
    isConversationCapacityError(error)
  )
    return true;

  // These diagnostics also identify failures recorded before automatic retries existed.
  return (
    /^(?:The model (?:did not begin responding within|stopped producing output for|request timed out after|transport reported a timeout after)|The (?:connection to the model server|model server response headers|model response stream) timed out after) \d+(?:\.\d+)? seconds[. (]/.test(
      error,
    ) ||
    /^(?:The model server or its gateway returned HTTP )?(?:408|429|500|502|503|504)(?:\s|$)/.test(
      error,
    ) ||
    [
      'Connection error.',
      'fetch failed',
      'socket hang up',
      'terminated',
      'The model stream ended without a completion event.',
    ].includes(error)
  );
}

function readyToRetry(task: Task, stamp: number, blockedBySibling = false): boolean {
  if (
    task.archivedAt ||
    task.kind === 'learning' ||
    task.stopContext ||
    task.modelRecovery === 'exhausted'
  )
    return false;
  const heldByWork =
    blockedBySibling &&
    task.status === 'failed' &&
    task.error === 'This work is blocked. The owner must review it before it can continue.';
  const delay = RETRY_DELAYS_MS[task.automaticRetryAttempts ?? 0];
  return (
    (heldByWork || transientFailure(task)) &&
    delay !== undefined &&
    Date.parse(task.updatedAt) + delay <= stamp
  );
}

function disposedDuringCompletion(task: Task, work: WorkItem): boolean {
  return (
    task.stopContext?.workId === work.id &&
    ['work_superseded', 'work_deferred'].includes(task.stopContext.reason)
  );
}

// Remember only a reason to defer, never permission to retry. Recheck the
// exact receipt each tick before loading potentially large work histories.
const heldReceipts = new WeakMap<Store, Map<string, string>>();

export function dueWorkTaskRetries(store: Store, works: WorkItem[], stamp: number) {
  let held = heldReceipts.get(store);
  if (!held) {
    held = new Map<string, string>();
    heldReceipts.set(store, held);
  }
  const blocked = works.flatMap((work) => {
    if (
      (work.status !== 'blocked' &&
        !(work.status === 'active' && work.independentFailureIds?.length)) ||
      work.finishedByTaskId ||
      work.checkpoint?.uncertainActions?.length !== 0
    )
      return [];
    const room = store.get<Room>('rooms', work.roomId);
    if (!room || room.paused || room.archived || room.deletion) return [];
    const key = held.get(work.id);
    if (key) {
      const operation = store.get<OperationRecord>('operations', key);
      const task = operation && store.get<Task>('tasks', operation.taskId);
      if (
        operation &&
        task?.workId === work.id &&
        task.roomId === room.id &&
        operationNeedsReview(operation, work)
      )
        return [];
      held.delete(work.id);
    }
    if (work.status === 'active') {
      return (work.independentFailureIds ?? []).flatMap((id) => {
        const blocker = store.get<Task>('tasks', id);
        if (
          !blocker?.wakeupId ||
          blocker.workId !== work.id ||
          blocker.roomId !== room.id ||
          blocker.status !== 'failed' ||
          !readyToRetry(blocker, stamp)
        )
          return [];
        const wake = store.get<Wakeup>('wakeups', blocker.wakeupId);
        return wake?.workId === work.id && wake.lastTaskId === id && wake.status !== 'cancelled'
          ? [{ work, blocker }]
          : [];
      });
    }
    const taskId = /^Task (\S+) (?:failed|interrupted)\./.exec(work.lastError ?? '')?.[1];
    if (!taskId) return [];
    const blocker = store.get<Task>('tasks', taskId);
    if (
      !blocker ||
      blocker.workId !== work.id ||
      blocker.roomId !== room.id ||
      work.lastError !== workTaskFailure(blocker) ||
      !readyToRetry(blocker, stamp)
    )
      return [];
    return [{ work, blocker }];
  });
  if (!blocked.length) return [];

  const tasks = store.list<Task>('tasks');
  const due = blocked.flatMap(({ work, blocker }) => {
    const related = tasks.filter((task) => task.workId === work.id && task.roomId === work.roomId);
    const blockedAt = Date.parse(blocker.updatedAt);
    const reviewedAt = work.reviewedAt ? Date.parse(work.reviewedAt) : -Infinity;
    // A restart can interrupt several teammates while the first one's failure
    // is already holding the work. Resume those tasks in the same transaction.
    const interrupted = related.filter(
      (task) =>
        task.id === blocker.id ||
        (work.status === 'blocked' &&
          !work.independentFailureIds?.includes(task.id) &&
          ['failed', 'interrupted', 'stopped'].includes(task.status) &&
          !disposedDuringCompletion(task, work) &&
          Date.parse(task.updatedAt) >= blockedAt &&
          Date.parse(task.updatedAt) > reviewedAt),
    );
    if (
      interrupted.some(
        (task) =>
          !readyToRetry(task, stamp, task.id !== blocker.id) ||
          (task.wakeupId && store.get<Wakeup>('wakeups', task.wakeupId)?.cancelledBy === 'owner'),
      )
    )
      return [];
    return [{ work, tasks: interrupted, relatedIds: new Set(related.map((task) => task.id)) }];
  });
  if (!due.length) return [];

  const pending = store.list<Approval>('approvals').filter((item) => item.status === 'pending');
  const operations = store.list<OperationRecord>('operations');
  return due.filter(({ work, relatedIds }) =>
    automaticTaskRecoveryAllowed(store, work, relatedIds, pending, operations, (key) =>
      held.set(work.id, key),
    ),
  );
}

export function automaticTaskRecoveryAllowed(
  store: Store,
  work: WorkItem | undefined,
  relatedIds: Set<string>,
  pending = store.list<Approval>('approvals').filter((item) => item.status === 'pending'),
  operations = store.list<OperationRecord>('operations'),
  onHold?: (key: string) => void,
): boolean {
  return (
    !pending.some((approval) => relatedIds.has(approval.taskId)) &&
    !operations.some((operation) => {
      if (!relatedIds.has(operation.taskId)) return false;
      if (operationNeedsReview(operation, work ?? {})) {
        onHold?.(operation.key);
        return true;
      }
      if (operation.toolName !== 'send_mail' || operation.uncertainty?.reviewedAt) return false;
      const draft = store.get<MailDraft>('mailDrafts', String(operation.args.draftId));
      return draft?.status === 'sending' || draft?.status === 'unknown';
    })
  );
}
