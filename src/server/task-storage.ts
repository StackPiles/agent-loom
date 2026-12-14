import { ACTIVITY_DETAIL_KIND, compressActivityDetail, type StoredActivity } from './activity-storage.js';
import type { Message, Room, Task, WorkItem } from '../shared/types.js';
import { isTaskOutputMessage } from '../shared/message-context.js';
import {
  DEFAULT_TASK_STORAGE_POLICY,
  isTaskStoragePolicy,
  type TaskStorageBlock,
  type TaskStorageItem,
  type TaskStoragePage,
  type TaskStoragePolicy,
  type TaskStorageResult,
} from '../shared/task-storage.js';
import {
  compressStoredReasoning,
  expireStoredReasoning,
  getStoredReasoningIndex,
  REASONING_INDEX_KIND,
  type ReasoningIndex,
} from './reasoning-storage.js';
import type { Store } from './store.js';

export const TASK_STORAGE_SETTINGS_KIND = 'taskStorageSettings';
const DAY = 86_400_000;
const READ_GRACE = 5 * 60_000;
const MAX_VIEWED = 4096;
const BATCH = 8;
const SCAN_INTERVAL = 30 * 60_000;

function problem(message: string, statusCode: number): never {
  throw Object.assign(new Error(message), { statusCode });
}

export function taskStoragePolicy(store: Store): TaskStoragePolicy {
  const saved = store.get<unknown>(TASK_STORAGE_SETTINGS_KIND, 'main');
  if (saved === undefined) return { ...DEFAULT_TASK_STORAGE_POLICY };
  if (!isTaskStoragePolicy(saved))
    return { ...DEFAULT_TASK_STORAGE_POLICY, autoCompress: false, autoDelete: false };
  return {
    autoCompress: saved.autoCompress, compressAfterDays: saved.compressAfterDays,
    autoDelete: saved.autoDelete, deleteAfterDays: saved.deleteAfterDays,
  };
}

/** Fail closed when ownership, completion or durable execution evidence is uncertain. */
function retentionBlock(store: Store, message: Message, task: Task | undefined): TaskStorageBlock | undefined {
  if (!task || task.id !== message.taskId || task.roomId !== message.roomId ||
      !isTaskOutputMessage(message) || message.authorId !== task.botId)
    return 'unverified';
  if (message.status !== 'complete' || message.reasoningStatus !== 'complete') return 'unfinished';
  return taskRetentionBlock(store, task);
}

function taskRetentionBlock(store: Store, task: Task): TaskStorageBlock | undefined {
  if (!task.rootTaskId) return 'unverified';
  const room = store.get<Room>('rooms', task.roomId);
  if (!room || room.deletion) return 'unverified';
  if (task.keepReasoning || task.keepVisible) return 'protected';
  if (task.status !== 'completed' || task.contextHold ||
      !task.completedAt || !Number.isFinite(Date.parse(task.completedAt))) return 'unfinished';
  const root = store.get<Task>('tasks', task.rootTaskId);
  if (!root || root.roomId !== task.roomId || root.rootTaskId !== root.id)
    return 'unverified';

  // Check the task family and the durable work scope using small scalar queries.
  // Do not hydrate prompts, outputs, tool results or the entire task history.
  const related = "SELECT id,data FROM objects WHERE kind='tasks' AND (id=? OR json_extract(data,'$.rootTaskId')=? OR (? IS NOT NULL AND json_extract(data,'$.workId')=?))";
  const args = [task.rootTaskId, task.rootTaskId, task.workId ?? null, task.workId ?? null] as const;
  const blocked = store.db.prepare(
    'WITH related AS (' + related + ") SELECT 1 FROM related WHERE json_extract(data,'$.status') IS NOT 'completed' OR json_extract(data,'$.keepReasoning')=1 OR json_extract(data,'$.keepVisible')=1 OR json_extract(data,'$.contextHold') IS NOT NULL LIMIT 1",
  ).get(...args);
  if (blocked) return 'related';
  const pending = store.db.prepare(
    'WITH related AS (' + related + ") SELECT 1 FROM objects AS o WHERE ((o.kind IN ('approvals','taskInputs','activities') AND json_extract(o.data,'$.status') IN ('pending','running')) OR (o.kind='operations' AND (json_extract(o.data,'$.status') IS NOT 'completed' OR (json_extract(o.data,'$.uncertainty') IS NOT NULL AND json_extract(o.data,'$.uncertainty.reviewedAt') IS NULL)))) AND json_extract(o.data,'$.taskId') IN (SELECT id FROM related) LIMIT 1",
  ).get(...args);
  if (pending) return 'pending';

  // A task's root, siblings or continuations can own other durable work.
  const workIds = store.db.prepare(
    'WITH related AS (' + related + ") SELECT DISTINCT json_extract(data,'$.workId') AS id FROM related WHERE json_extract(data,'$.workId') IS NOT NULL",
  ).iterate(...args) as Iterable<{ id: string }>;
  const verified = new Set<string>();
  for (const row of workIds) {
    if (typeof row.id !== 'string' || verified.size >= 256) return 'unverified';
    const work = store.get<WorkItem>('workItems', row.id);
    if (!work || work.roomId !== task.roomId ||
        (work.status !== 'completed' && work.status !== 'cancelled') ||
        !Array.isArray(work.checkpoint?.uncertainActions) || work.checkpoint.uncertainActions.length ||
        (work.checkpoint.pendingChecks?.length ?? 0) ||
        (work.completionReview && work.completionReview.status !== 'resolved')) return 'work';
    if (
      store.db
        .prepare(
          "SELECT 1 FROM objects WHERE (kind='wakeups' AND json_extract(data,'$.workId')=? AND json_extract(data,'$.status') IN ('scheduled','held')) OR (kind='workItems' AND json_extract(data,'$.deferredFromWorkId')=? AND json_extract(data,'$.status') NOT IN ('completed','cancelled')) LIMIT 1",
        )
        .get(row.id, row.id)
    )
      return 'work';
    verified.add(row.id);
  }
  // A work item may refer to a task before its workId was written.
  if (store.db.prepare(
    'WITH related AS (' + related + ") SELECT 1 FROM objects WHERE kind='workItems' AND json_extract(data,'$.status') NOT IN ('completed','cancelled') AND json_extract(data,'$.sourceTaskId') IN (SELECT id FROM related) LIMIT 1",
  ).get(...args)) return 'work';
  return undefined;
}

export function createTaskStorage(options: {
  store: Store;
  changed: () => void;
  isPaused: () => boolean;
  clock?: () => number;
}) {
  const { store } = options;
  const clock = options.clock ?? Date.now;
  const viewed = new Map<string, number>();
  let saturatedUntil = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let started = false;
  let cursor = 0;
  function pruneViews(now: number) {
    for (const [id, until] of viewed) if (until <= now) viewed.delete(id);
  }
  function touch(messageId: string) {
    const now = clock();
    pruneViews(now);
    if (viewed.size >= MAX_VIEWED && !viewed.has(messageId)) {
      saturatedUntil = now + READ_GRACE;
      return;
    }
    viewed.set(messageId, now + READ_GRACE);
  }
  function item(id: string, policy: TaskStoragePolicy, now: number): TaskStorageItem | undefined {
    const message = store.get<Message>('messages', id);
    if (!message) return undefined;
    const index = getStoredReasoningIndex(store, id);
    if (!index) return undefined;
    const task = message.taskId ? store.get<Task>('tasks', message.taskId) : undefined;
    const value: TaskStorageItem = {
      messageId: id, taskId: message.taskId, roomId: message.roomId,
      completedAt: task?.completedAt, units: index.length, protected: Boolean(task?.keepReasoning),
      compressedAt: index.compressedAt, expiredAt: index.expiredAt,
      canCompress: false, canDelete: false,
    };
    value.block = index.expiredAt ? 'expired' : undefined;
    if (value.block) return value;
    // Cheap age and ownership checks precede the potentially expensive
    // related-task/work lookup. Old eligible rows still get the full check.
    if (!task || task.roomId !== message.roomId || task.id !== message.taskId ||
        !isTaskOutputMessage(message) || message.authorId !== task.botId) {
      value.block = 'unverified';
      return value;
    }
    if (task.keepReasoning || task.keepVisible) {
      value.block = 'protected';
      return value;
    }
    if (task.status !== 'completed' || task.contextHold ||
        message.status !== 'complete' || message.reasoningStatus !== 'complete' ||
        !task.completedAt || !Number.isFinite(Date.parse(task.completedAt))) {
      value.block = 'unfinished';
      return value;
    }
    const age = now - Date.parse(task.completedAt);
    if (age < policy.compressAfterDays * DAY) {
      value.block = 'recent';
      return value;
    }
    value.block = retentionBlock(store, message, task);
    if (value.block) return value;
    if (saturatedUntil > now || (viewed.get(id) ?? 0) > now) {
      value.block = 'viewing';
      return value;
    }
    value.canCompress = !index.compressedAt;
    // A pinned room keeps its display history. Reversible compression remains
    // available; irreversible expiry requires an unpinned room.
    const pinned = store.get<Room>('rooms', message.roomId)?.pinned === true;
    value.canDelete = !pinned && age >= policy.deleteAfterDays * DAY;
    if (pinned) value.block = 'pinned_room';
    else if (!value.canDelete && !value.canCompress) value.block = 'recent';
    return value;
  }
  function scan(after: number, limit: number): { rowid: number; id: string }[] {
    return store.db.prepare('SELECT rowid,id FROM objects WHERE kind=? AND rowid>? ORDER BY rowid LIMIT ?')
      .all(REASONING_INDEX_KIND, after, limit) as { rowid: number; id: string }[];
  }
  function list(after = 0, limit = 25): TaskStoragePage {
    if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 50)
      problem('Invalid task storage page.', 400);
    const policy = taskStoragePolicy(store);
    const now = clock();
    const rows = scan(after, limit + 1);
    const items: TaskStorageItem[] = [];
    for (const row of rows.slice(0, limit)) {
      try {
        const value = item(row.id, policy, now);
        if (value) items.push(value);
      } catch {
        const index = store.get<ReasoningIndex>(REASONING_INDEX_KIND, row.id);
        if (index) items.push({
          messageId: row.id, taskId: index.taskId, roomId: index.roomId,
          units: 0, protected: false, canCompress: false, canDelete: false, block: 'unverified',
        });
      }
    }
    return { policy, items, nextCursor: rows.length > limit ? rows[limit - 1]!.rowid : null };
  }
  function assertWritable() {
    if (stopped || options.isPaused()) problem('Task storage is temporarily unavailable.', 503);
  }
  function updateSettings(policy: TaskStoragePolicy) {
    assertWritable();
    if (!isTaskStoragePolicy(policy)) problem('Invalid task storage policy.', 400);
    store.put(TASK_STORAGE_SETTINGS_KIND, { ...policy, id: 'main' });
    return taskStoragePolicy(store);
  }
  function protect(taskId: string, keep: boolean) {
    assertWritable();
    const task = store.get<Task>('tasks', taskId);
    if (!task) problem('Task not found.', 404);
    const room = store.get<Room>('rooms', task.roomId);
    if (!room || room.deletion) problem('Task room is unavailable.', 409);
    store.patch<Task>('tasks', taskId, { keepReasoning: keep });
    options.changed();
    return { taskId, protected: keep };
  }
  function apply(ids: string[], action: 'compress' | 'delete'): TaskStorageResult {
    assertWritable();
    if (!Array.isArray(ids) || !ids.length || ids.length > 20 || new Set(ids).size !== ids.length)
      problem('Choose one to twenty distinct reasoning records.', 400);
    const result: TaskStorageResult = { changed: 0, skipped: 0, savedBytes: 0 };
    for (const id of ids) {
      try {
        const now = clock();
        // Always re-check current policy and all blockers at execution time.
        const value = item(id, taskStoragePolicy(store), now);
        if (!value || !(action === 'delete' ? value.canDelete : value.canCompress)) {
          result.skipped++;
          continue;
        }
        const change = action === 'delete'
          ? expireStoredReasoning(store, id, new Date(now).toISOString())
          : compressStoredReasoning(store, id, new Date(now).toISOString());
        result.changed++;
        result.savedBytes += change.savedBytes;
      } catch {
        result.skipped++;
      }
    }
    if (result.changed) options.changed();
    return result;
  }
  function schedule(delay: number) {
    if (stopped) return;
    timer = setTimeout(tick, delay);
    timer.unref();
  }
  function tick() {
    timer = undefined;
    if (stopped) return;
    if (options.isPaused()) return schedule(60_000);
    try {
      const policy = taskStoragePolicy(store);
      if (!policy.autoCompress && !policy.autoDelete) return schedule(SCAN_INTERVAL);
      const now = clock();
      pruneViews(now);
      const rows = store.db.prepare('SELECT rowid,id,kind FROM objects WHERE kind IN (?,?) AND rowid>? ORDER BY rowid LIMIT ?').all(REASONING_INDEX_KIND, ACTIVITY_DETAIL_KIND, cursor, BATCH) as { rowid: number; id: string; kind: string }[];
      for (const row of rows) {
        cursor = row.rowid;
        try {
          if (row.kind === ACTIVITY_DETAIL_KIND) {
            if (policy.autoCompress && !store.getRaw<{ gzip?: string }>(ACTIVITY_DETAIL_KIND, row.id)?.gzip) {
              const activity = store.getRaw<StoredActivity>('activities', row.id);
              const task = activity && store.get<Task>('tasks', activity.taskId);
              if (activity?.detailStorage === 'separate' && task &&
                  task.roomId === activity.roomId && task.botId === activity.botId &&
                  now - Date.parse(task.completedAt!) >= policy.compressAfterDays * DAY &&
                  !taskRetentionBlock(store, task)) {
                const result = compressActivityDetail(store, row.id, new Date(now).toISOString());
                if (result.changed) return schedule(500);
              }
            }
            continue;
          }
          // Avoid re-scanning related history for tombstones, already
          // compressed logs (when expiry is off), and not-yet-eligible ages.
          const index = store.get<ReasoningIndex>(REASONING_INDEX_KIND, row.id);
          if (!index || index.expiredAt) continue;
          const ageTask = index.taskId ? store.get<Task>('tasks', index.taskId) : undefined;
          if (!ageTask?.completedAt) continue;
          const age = now - Date.parse(ageTask.completedAt);
          if (!Number.isFinite(age) || !(
            (policy.autoCompress && !index.compressedAt && age >= policy.compressAfterDays * DAY) ||
            (policy.autoDelete && age >= policy.deleteAfterDays * DAY)
          )) continue;
          const value = item(row.id, policy, now);
          const action = policy.autoDelete && value?.canDelete ? 'delete'
            : policy.autoCompress && value?.canCompress ? 'compress' : undefined;
          if (action) {
            apply([row.id], action);
            // At most one potentially large record is processed per tick.
            return schedule(500);
          }
        } catch {
          // Invalid records are retained and can be reviewed in the storage panel.
        }
      }
      if (rows.length === BATCH) return schedule(500);
      cursor = 0;
    } catch {
      cursor = 0;
    }
    schedule(SCAN_INTERVAL);
  }
  return {
    list, updateSettings, protect, apply, touch,
    start() {
      if (started || stopped) return;
      started = true;
      schedule(60_000);
    },
    shutdown() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = undefined;
      viewed.clear();
    },
  };
}

export type TaskStorageService = ReturnType<typeof createTaskStorage>;
