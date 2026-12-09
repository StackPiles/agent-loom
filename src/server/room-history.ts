import type {
  BrowserHistory,
  BrowserHistoryPatch,
  HistoryRunRef,
  Message,
  Room,
  RoomHistoryPage,
  RoomHistoryWindow,
  SnapshotPatch,
  Task,
} from '../shared/types.js';
import { imageWithStorage } from './image-storage.js';
import { projectMessageReasoning } from './reasoning-storage.js';
import type { Store } from './store.js';
import { MESSAGE_OUTPUT_INDEX, MESSAGE_OUTPUT_PREDICATE as OUTPUT_PREDICATE } from './history-index-schema.js';

export const ROOM_HISTORY_PAGE_SIZE = 100;
const ACTIVE = new Set(['queued', 'running', 'waiting_model', 'waiting_tool', 'awaiting_approval']);

type Row = { data: string; created_at: string; rowid: number };

function problem(message: string, statusCode: number): never {
  throw Object.assign(new Error(message), { statusCode });
}

function projectRow(store: Store, row: Row): Message {
  const message = projectMessageReasoning(store, JSON.parse(row.data) as Message, true);
  return {
    ...message,
    historyPosition: { createdAt: row.created_at, rowid: row.rowid },
    ...(message.attachments?.length
      ? { attachments: message.attachments.map((image) => imageWithStorage(store, image)) }
      : {}),
  };
}

function readRoom(store: Store, roomId: string): Room {
  const room = store.get<Room>('rooms', roomId);
  if (!room) problem('Room not found.', 404);
  if (room.deletion) problem('Room is being deleted.', 409);
  return room;
}

/** Query a bounded page directly from SQLite. Use the same ordering as Store.list. */
export function readRoomHistoryPage(
  store: Store,
  roomId: string,
  before?: string,
  limit = ROOM_HISTORY_PAGE_SIZE,
): RoomHistoryPage {
  readRoom(store, roomId);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > ROOM_HISTORY_PAGE_SIZE)
    problem('Invalid history page size.', 400);
  let rows: Row[];
  if (before !== undefined) {
    const cursor = store.db.prepare(
      "SELECT created_at,rowid FROM objects WHERE kind='messages' AND id=? AND json_extract(data,'$.roomId')=?",
    ).get(before, roomId) as { created_at: string; rowid: number } | undefined;
    if (!cursor) problem('The history cursor no longer exists in this room. Reload history.', 409);
    rows = store.db.prepare(
      "SELECT data,created_at,rowid FROM objects WHERE kind='messages' AND json_extract(data,'$.roomId')=? AND (created_at<? OR (created_at=? AND rowid<?)) ORDER BY created_at DESC,rowid DESC LIMIT ?",
    ).all(roomId, cursor.created_at, cursor.created_at, cursor.rowid, limit + 1) as Row[];
  } else {
    rows = store.db.prepare(
      "SELECT data,created_at,rowid FROM objects WHERE kind='messages' AND json_extract(data,'$.roomId')=? ORDER BY created_at DESC,rowid DESC LIMIT ?",
    ).all(roomId, limit + 1) as Row[];
  }
  const hasMore = rows.length > limit;
  const messages = rows.slice(0, limit).reverse().map((row) => projectRow(store, row));
  return { messages, hasMore, nextBefore: hasMore ? messages[0]!.id : null };
}

export function readHistoryMessage(store: Store, id: string, roomId?: string): Message | undefined {
  const row = store.db.prepare("SELECT data,created_at,rowid FROM objects WHERE kind='messages' AND id=?").get(id) as Row | undefined;
  if (!row) return undefined;
  const message = JSON.parse(row.data) as Message;
  if (roomId !== undefined && (message.roomId !== roomId || !store.get<Room>('rooms', roomId) || store.get<Room>('rooms', roomId)?.deletion))
    return undefined;
  return projectRow(store, row);
}

function windowForRoom(store: Store, room: Room): RoomHistoryWindow {
  const total = Number((store.db.prepare(
    "SELECT count(*) AS n FROM objects WHERE kind='messages' AND json_extract(data,'$.roomId')=?",
  ).get(room.id) as { n: number }).n);
  if (room.deletion) return { ids: [], total };
  const rows = store.db.prepare(
    "SELECT id FROM objects WHERE kind='messages' AND json_extract(data,'$.roomId')=? ORDER BY created_at DESC,rowid DESC LIMIT ?",
  ).all(room.id, ROOM_HISTORY_PAGE_SIZE) as { id: string }[];
  return { ids: rows.reverse().map((row) => row.id), total };
}

type RunRow = { id: string; taskId: string; createdAt: string | null };

function asRef(row: RunRow): HistoryRunRef {
  return { id: row.id, ...(typeof row.createdAt === 'string' ? { createdAt: row.createdAt } : {}) };
}

function allRunRefs(store: Store): Record<string, HistoryRunRef[]> {
  const result: Record<string, HistoryRunRef[]> = Object.create(null);
  const rows = store.db.prepare(
    "SELECT id,json_extract(data,'$.taskId') AS taskId,json_extract(data,'$.createdAt') AS createdAt FROM objects INDEXED BY " + MESSAGE_OUTPUT_INDEX + " WHERE kind='messages' AND json_type(data,'$.taskId')='text' AND " + OUTPUT_PREDICATE + " ORDER BY created_at,rowid",
  ).iterate() as Iterable<RunRow>;
  for (const row of rows) if (row.taskId) (result[row.taskId] ??= []).push(asRef(row));
  return result;
}

export function taskRunRefs(store: Store, taskId: string): HistoryRunRef[] {
  const rows = store.db.prepare(
    "SELECT id,json_extract(data,'$.taskId') AS taskId,json_extract(data,'$.createdAt') AS createdAt FROM objects INDEXED BY " + MESSAGE_OUTPUT_INDEX + " WHERE kind='messages' AND json_type(data,'$.taskId')='text' AND json_extract(data,'$.taskId')=? AND " + OUTPUT_PREDICATE + " ORDER BY created_at,rowid",
  ).all(taskId) as RunRow[];
  return rows.map(asRef);
}

export function compareHistoryMessages(a: Message, b: Message): number {
  const x = a.historyPosition;
  const y = b.historyPosition;
  if (x && y) return x.createdAt < y.createdAt ? -1 : x.createdAt > y.createdAt ? 1 : x.rowid - y.rowid;
  return (a.createdAt ?? '').localeCompare(b.createdAt ?? '') || a.id.localeCompare(b.id);
}

export function readBrowserMessageHistory(
  store: Store,
  rooms: Room[],
  tasks: Task[],
): { messages: Message[]; browserHistory: BrowserHistory } {
  const windows: Record<string, RoomHistoryWindow> = Object.create(null);
  const messages = new Map<string, Message>();
  for (const room of rooms) {
    const window = windowForRoom(store, room);
    windows[room.id] = window;
    if (room.deletion) continue;
    const page = readRoomHistoryPage(store, room.id);
    for (const message of page.messages) messages.set(message.id, message);
  }
  const runs = allRunRefs(store);
  // Global running task status and standalone controls need the latest output,
  // even if a very busy room has pushed that active run outside its last page.
  for (const task of tasks) {
    if (!ACTIVE.has(task.status)) continue;
    const id = runs[task.id]?.at(-1)?.id;
    if (!id || messages.has(id)) continue;
    const message = readHistoryMessage(store, id, task.roomId);
    if (message) messages.set(id, message);
  }
  return {
    messages: [...messages.values()].sort(compareHistoryMessages),
    browserHistory: { rooms: windows, taskRuns: runs },
  };
}

/** One projection per broadcast; never hydrate unrelated historical bodies. */
export function projectBrowserHistoryPatch(store: Store, patch: SnapshotPatch): SnapshotPatch {
  const changedMessages = patch.collections.messages;
  const changedTasks = patch.collections.tasks;
  const changedRooms = patch.collections.rooms;
  if (!changedMessages && !changedTasks && !changedRooms) return patch;
  const projected = new Map<string, Message>();
  const rooms: BrowserHistoryPatch['rooms'] = Object.create(null);
  const taskRuns: BrowserHistoryPatch['taskRuns'] = Object.create(null);
  const roomIds = new Set<string>();
  const taskIds = new Set<string>();
  for (const value of changedMessages?.upsert ?? []) {
    roomIds.add(value.roomId);
    if (value.taskId) taskIds.add(value.taskId);
    const message = readHistoryMessage(store, value.id);
    if (message) projected.set(value.id, message);
  }
  for (const value of changedTasks?.upsert ?? []) taskIds.add(value.id);
  for (const value of changedRooms?.upsert ?? []) roomIds.add(value.id);

  // Removing a message can reveal an older member of the latest page. Such
  // removals are rare (room purge); rebuild only this bounded projection.
  const replace = Boolean(changedMessages?.removed.length || changedRooms?.removed.length);
  if (replace) {
    const fresh = readBrowserMessageHistory(store, store.list<Room>('rooms'), store.list<Task>('tasks'));
    Object.assign(rooms, fresh.browserHistory.rooms);
    Object.assign(taskRuns, fresh.browserHistory.taskRuns);
    for (const message of fresh.messages) projected.set(message.id, message);
  } else {
    for (const id of roomIds) {
      const room = store.get<Room>('rooms', id);
      rooms[id] = room ? windowForRoom(store, room) : null;
    }
    for (const id of taskIds) {
      const refs = taskRunRefs(store, id);
      taskRuns[id] = refs.length ? refs : null;
      const task = store.get<Task>('tasks', id);
      const latest = refs.at(-1)?.id;
      if (task && ACTIVE.has(task.status) && latest && !projected.has(latest)) {
        const message = readHistoryMessage(store, latest, task.roomId);
        if (message) projected.set(latest, message);
      }
    }
    for (const id of changedTasks?.removed ?? []) taskRuns[id] = null;
  }
  const removed = changedMessages?.removed ?? [];
  const historyPatch: BrowserHistoryPatch = { rooms, taskRuns, ...(replace ? { replace } : {}) };
  return {
    ...patch,
    browserHistory: historyPatch,
    collections: {
      ...patch.collections,
      ...(changedMessages || projected.size
        ? { messages: { upsert: [...projected.values()].sort(compareHistoryMessages), removed } }
        : {}),
    },
  };
}
