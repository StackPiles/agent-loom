import { createHash } from 'node:crypto';
import { isModelOutputError } from './model-output-error.js';
import { classifyTaskInterruption } from '../shared/task-interruption.js';
import { isConversationCapacityError } from '../shared/context-recovery.js';
import type { Approval, Room, Task } from '../shared/types.js';
import { RETRY_DELAYS_MS, type Wakeup, type WorkItem } from '../shared/work.js';
import { workTaskFailure, type WorkResumeEvidence } from '../shared/work-resume.js';
import type { MailDraft } from '../shared/mail-accounts.js';
import type { OperationRecord } from './runtime/contract.js';
import { isChromePreflightTimeout, operationNeedsReview } from './task-history.js';
import type { Store } from './store.js';

export { workTaskFailure };

export interface WorkResumeState {
  wakeups: Wakeup[];
  unreviewedMail: OperationRecord[];
  evidence?: WorkResumeEvidence;
  error?: string;
}

function digest(text: string) {
  return createHash('sha256').update(text).digest('hex');
}

/** One synchronous snapshot for the whole request. Do not materialize historical
 * task outputs or unrelated tool results for each selected work item. */
export function readWorkResumeState(
  store: Store,
  workIds: string[],
  activeStatuses: ReadonlySet<Task['status']>,
  interruptedOperations: ReadonlySet<string>,
  preview = false,
) {
  const byWork = new Map<string, WorkResumeState>();
  const works = new Map<string, WorkItem>();
  for (const workId of workIds) {
    byWork.set(workId, { wakeups: [], unreviewedMail: [] });
    const work = store.get<WorkItem>('workItems', workId);
    if (work?.status === 'blocked' || work?.status === 'paused') works.set(workId, work);
  }
  if (!preview)
    for (const wakeup of store.list<Wakeup>('wakeups'))
      byWork.get(wakeup.workId)?.wakeups.push(wakeup);

  const byTask = new Map<string, { work: WorkItem; active: boolean }>();
  let activeCount = 0;
  const tasks = store.db
    .prepare(
      `SELECT id, json_extract(data,'$.workId') AS workId, json_extract(data,'$.roomId') AS roomId,
              json_extract(data,'$.status') AS status
       FROM objects WHERE kind='tasks'`,
    )
    .iterate() as IterableIterator<Pick<Task, 'id' | 'workId' | 'roomId' | 'status'>>;
  for (const task of tasks) {
    const active = activeStatuses.has(task.status);
    if (active) activeCount++;
    const work = task.workId && works.get(task.workId);
    if (work && work.roomId === task.roomId) byTask.set(task.id, { work, active });
  }
  if (!byTask.size) return { byWork, activeCount };

  // A sibling task can still be waiting for approval or finishing an effect.
  if (!preview) {
    const approvals = store.db
      .prepare(
        `SELECT json_extract(data,'$.taskId') AS taskId FROM objects
         WHERE kind='approvals' AND json_extract(data,'$.status')='pending'`,
      )
      .iterate() as IterableIterator<{ taskId: string }>;
    for (const { taskId } of approvals) {
      const task = byTask.get(taskId);
      if (task)
        byWork.get(task.work.id)!.error = 'Resolve pending approvals before resuming this work.';
    }
  }
  const receipts = new Map<
    string,
    {
      hashes: string[];
      entries: Map<string, WorkResumeEvidence['operations'][number]>;
    }
  >();
  const operations = store.db
    .prepare(
      `SELECT o.data, json_extract(d.data,'$.status') AS draftStatus FROM objects AS o
       LEFT JOIN objects AS d ON d.kind='mailDrafts' AND json_extract(o.data,'$.toolName')='send_mail'
         AND d.id=json_extract(o.data,'$.args.draftId')
       WHERE o.kind='operations' AND json_extract(o.data,'$.taskId') IN (SELECT value FROM json_each(?))
         AND (json_extract(o.data,'$.status') IN ('started','failed')
           OR json_extract(o.data,'$.uncertainty.kind')='mail' OR draftStatus IN ('unknown','sending'))`,
    )
    .iterate(JSON.stringify([...byTask.keys()])) as IterableIterator<{
    data: string;
    draftStatus: string | null;
  }>;
  for (const { data, draftStatus } of operations) {
    const operation = JSON.parse(data) as OperationRecord;
    const { work, active } = byTask.get(operation.taskId)!;
    const state = byWork.get(work.id)!;
    if (operation.status === 'started' && (active || !interruptedOperations.has(operation.key))) {
      state.error = 'An operation is still in progress. Check its outcome before resuming.';
      continue;
    }
    if (draftStatus === 'sending' || (draftStatus === 'unknown' && !operation.uncertainty)) {
      state.error = 'Review the unconfirmed email delivery before resuming this work.';
      continue;
    }
    if (!operationNeedsReview(operation, work)) continue;
    if (operation.uncertainty && !operation.uncertainty.reviewedAt)
      state.unreviewedMail.push(operation);
    let group = receipts.get(work.id);
    if (!group) {
      group = { hashes: [], entries: new Map() };
      receipts.set(work.id, group);
    }
    // Alias receipts for one action are reviewed once. Bind every exact receipt
    // to the confirmation, including changes within the same clock tick.
    group.hashes.push(digest(data));
    const { taskId, toolName, updatedAt, args, result, status } = operation;
    const draftId = operation.uncertainty?.draftId;
    group.entries.set(
      digest(JSON.stringify([taskId, toolName, updatedAt, draftId, args, result, status])),
      {
        taskId,
        toolName,
        updatedAt,
        ...(draftId ? { draftId } : {}),
      },
    );
  }
  for (const [workId, group] of receipts) {
    byWork.get(workId)!.evidence = {
      workId,
      receiptVersion: digest(JSON.stringify([workId, group.hashes.sort()])),
      operations: [...group.entries.values()],
    };
  }
  return { byWork, activeCount };
}

const TRANSIENT_INTERRUPTS = new Set([
  'server_shutdown',
  'process_sigint',
  'process_sigterm',
  'supervisor_shutdown',
  'supervisor_disconnect',
  'unexpected',
]);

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
