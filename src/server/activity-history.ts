import type { Activity, Message, Room, RunActivityPage, SnapshotPatch, Task } from '../shared/types.js';
import { activityBelongsToRun, compareHistoryActivities, ROOM_ACTIVITY_WINDOW, RUN_ACTIVITY_PAGE_SIZE } from '../shared/run-activity.js';
import { projectActivityPreview, type StoredActivity } from './activity-storage.js';
import { taskRunRefs } from './room-history.js';
import type { Store } from './store.js';

const active = new Set<Task['status']>(['queued', 'running', 'waiting_model', 'waiting_tool', 'awaiting_approval']);
type Row = { data: string; created_at: string; id: string };

function problem(message: string, statusCode: number): never {
  throw Object.assign(new Error(message), { statusCode });
}

function project(row: Row): Activity {
  return { ...projectActivityPreview(JSON.parse(row.data) as StoredActivity), historyStoredAt: row.created_at };
}

function taskRows(store: Store, task: Task): Iterable<Row> {
  return store.db.prepare(
    "SELECT id,data,created_at FROM objects WHERE kind='activities' AND json_extract(data,'$.taskId')=? AND json_extract(data,'$.roomId')=? ORDER BY created_at,id",
  ).iterate(task.id, task.roomId) as Iterable<Row>;
}

export function readActivityTaskPresence(store: Store): Record<string, true> {
  const result: Record<string, true> = Object.create(null);
  // The task expression index avoids loading individual historical tool details.
  const rows = store.db.prepare(
    "SELECT DISTINCT json_extract(data,'$.taskId') AS taskId FROM objects INDEXED BY objects_activity_task_created WHERE kind='activities'",
  ).iterate() as Iterable<{ taskId: string | null }>;
  for (const row of rows) if (typeof row.taskId === 'string') result[row.taskId] = true;
  return result;
}

export function readBrowserActivityWindow(store: Store, rooms: Room[], tasks: Task[]): Activity[] {
  const values = new Map<string, Activity>();
  const roomIds = new Set(rooms.filter((room) => !room.deletion).map((room) => room.id));
  const recent = store.db.prepare(
    "SELECT id,data,created_at FROM objects WHERE kind='activities' AND json_extract(data,'$.roomId')=? ORDER BY created_at DESC,id DESC LIMIT ?",
  );
  for (const roomId of roomIds) {
    for (const row of recent.iterate(roomId, ROOM_ACTIVITY_WINDOW) as Iterable<Row>) {
      values.set(row.id, project(row));
    }
  }
  // Live task output must retain its full step history across pause/resume.
  // Only the browser projection is narrowed; Store.get/list remain canonical.
  for (const task of tasks) {
    if (!active.has(task.status) || !roomIds.has(task.roomId)) continue;
    for (const row of taskRows(store, task)) values.set(row.id, project(row));
  }
  return [...values.values()].sort(compareHistoryActivities);
}

export function projectScopedActivityPatch(store: Store, patch: SnapshotPatch): SnapshotPatch {
  const activityChanges = patch.collections.activities;
  const taskChanges = patch.collections.tasks;
  const roomChanges = patch.collections.rooms;
  if (!activityChanges && !taskChanges && !roomChanges) return patch;
  const values = new Map<string, Activity>();
  const removed = activityChanges?.removed ?? [];
  const deleted = Boolean(removed.length || roomChanges?.removed.length);
  if (deleted) {
    // Rare removal can expose a previous member of a room's latest window.
    for (const value of readBrowserActivityWindow(store, store.list<Room>('rooms'), store.list<Task>('tasks')))
      values.set(value.id, value);
  } else {
    const read = store.db.prepare("SELECT id,data,created_at FROM objects WHERE kind='activities' AND id=?");
    for (const activity of activityChanges?.upsert ?? []) {
      const row = read.get(activity.id) as Row | undefined;
      if (row) values.set(row.id, project(row));
    }
    // Admission/recovery may put a formerly historical task back in scope.
    // Include its own records, never unrelated task or room history.
    for (const task of taskChanges?.upsert ?? []) {
      if (!active.has(task.status) || store.get<Room>('rooms', task.roomId)?.deletion) continue;
      for (const row of taskRows(store, task)) values.set(row.id, project(row));
    }
  }
  const presence: Record<string, true | null> = Object.create(null);
  if (deleted) Object.assign(presence, readActivityTaskPresence(store));
  else for (const activity of activityChanges?.upsert ?? []) presence[activity.taskId] = true;
  if (!activityChanges && !values.size && !deleted) return patch;
  return {
    ...patch,
    ...(deleted || Object.keys(presence).length ? {
      browserHistory: {
        rooms: {}, taskRuns: {}, ...patch.browserHistory,
        activityTasks: presence, ...(deleted ? { replaceActivityTasks: true } : {}),
      },
    } : {}),
    collections: {
      ...patch.collections,
      activities: { upsert: [...values.values()].sort(compareHistoryActivities), removed },
    },
  };
}

/** Read only one verified task/run, ordered by the canonical storage cursor. */
export function readRunActivityPage(
  store: Store,
  taskId: string,
  messageId?: string,
  before?: string,
  limit = RUN_ACTIVITY_PAGE_SIZE,
): RunActivityPage {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > RUN_ACTIVITY_PAGE_SIZE)
    problem('Invalid activity page size.', 400);
  const task = store.get<Task>('tasks', taskId);
  const room = task && store.get<Room>('rooms', task.roomId);
  if (!task || !room || room.deletion) problem('Task room is unavailable.', 404);
  if (messageId !== undefined) {
    const message = store.get<Message>('messages', messageId);
    if (!message || message.taskId !== taskId || message.roomId !== task.roomId)
      problem('Run message not found in this task.', 404);
  }
  const siblings = taskRunRefs(store, taskId);
  const predicate = "kind='activities' AND json_extract(data,'$.taskId')=? AND json_extract(data,'$.roomId')=?";
  let rows: Iterable<Row>;
  if (before !== undefined) {
    const cursor = store.db.prepare('SELECT id,data,created_at FROM objects WHERE ' + predicate + ' AND id=?')
      .get(taskId, task.roomId, before) as Row | undefined;
    if (!cursor || !activityBelongsToRun(JSON.parse(cursor.data) as StoredActivity, messageId, siblings))
      problem('Activity cursor is not in this run. Reload the log.', 409);
    rows = store.db.prepare('SELECT id,data,created_at FROM objects WHERE ' + predicate +
      ' AND (created_at<? OR (created_at=? AND id<?)) ORDER BY created_at DESC,id DESC')
      .iterate(taskId, task.roomId, cursor.created_at, cursor.created_at, cursor.id) as Iterable<Row>;
  } else {
    rows = store.db.prepare('SELECT id,data,created_at FROM objects WHERE ' + predicate + ' ORDER BY created_at DESC,id DESC')
      .iterate(taskId, task.roomId) as Iterable<Row>;
  }
  const items: Activity[] = [];
  let hasMore = false;
  for (const row of rows) {
    const raw = JSON.parse(row.data) as StoredActivity;
    if (!activityBelongsToRun(raw, messageId, siblings)) continue;
    if (items.length === limit) {
      hasMore = true;
      break;
    }
    items.push({ ...projectActivityPreview(raw), historyStoredAt: row.created_at });
  }
  const activities = items.reverse();
  return {
    taskId, roomId: task.roomId, ...(messageId !== undefined ? { messageId } : {}),
    activities, nextBefore: hasMore ? activities[0]!.id : null,
  };
}
