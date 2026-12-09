import type { BrowserHistory, Message, RoomHistoryPage, Snapshot, SnapshotPatch } from '../shared/types';
import { activeTaskStatuses } from './task-status';
import { compareHistoryActivities, ROOM_ACTIVITY_WINDOW } from '../shared/run-activity';

function compare(a: Message, b: Message): number {
  const x = a.historyPosition;
  const y = b.historyPosition;
  if (x && y) return x.createdAt < y.createdAt ? -1 : x.createdAt > y.createdAt ? 1 : x.rowid - y.rowid;
  return (a.createdAt ?? '').localeCompare(b.createdAt ?? '') || a.id.localeCompare(b.id);
}

function retainActivities(snapshot: Snapshot): Snapshot {
  if (!snapshot.browserHistory?.scopedActivities) return snapshot;
  const roomIds = new Set(snapshot.rooms.filter((room) => !room.deletion).map((room) => room.id));
  const activeIds = new Set(snapshot.tasks.filter((task) => activeTaskStatuses.includes(task.status)).map((task) => task.id));
  const count = new Map<string, number>();
  const selected = [...snapshot.activities].sort(compareHistoryActivities).reverse().filter((activity) => {
    if (!roomIds.has(activity.roomId)) return false;
    const seen = count.get(activity.roomId) ?? 0;
    count.set(activity.roomId, seen + 1);
    return seen < ROOM_ACTIVITY_WINDOW || activeIds.has(activity.taskId);
  }).reverse();
  if (selected.length === snapshot.activities.length && selected.every((value, index) => value === snapshot.activities[index]))
    return snapshot;
  return { ...snapshot, activities: selected };
}

function retain(snapshot: Snapshot): Snapshot {
  const history = snapshot.browserHistory;
  if (!history) return snapshot;
  const ids = new Set<string>();
  for (const room of Object.values(history.rooms)) for (const id of room.ids) ids.add(id);
  for (const records of Object.values(history.loaded ?? {})) for (const id of records) ids.add(id);
  for (const task of snapshot.tasks) {
    if (!activeTaskStatuses.includes(task.status)) continue;
    const id = history.taskRuns[task.id]?.at(-1)?.id;
    if (id) ids.add(id);
  }
  return retainActivities({ ...snapshot, messages: snapshot.messages.filter((message) => ids.has(message.id)).sort(compare) });
}

export function chronologicalRoomMessages(snapshot: Snapshot, roomId: string, records: Message[]): Message[] {
  const history = snapshot.browserHistory;
  if (!history) return records;
  const ids = new Set([...(history.rooms[roomId]?.ids ?? []), ...(history.loaded?.[roomId] ?? [])]);
  return records.filter((message) => ids.has(message.id));
}

/** Keep explicitly opened pages contiguous as the live tail advances. */
function preserveLoaded(previous: BrowserHistory, current: BrowserHistory, removed: Set<string>) {
  const loaded: Record<string, string[]> = Object.create(null);
  for (const [roomId, ids] of Object.entries(previous.loaded ?? {})) {
    const window = current.rooms[roomId];
    if (!window || !ids.length) continue;
    const recent = new Set(window.ids);
    loaded[roomId] = [...new Set([...ids, ...(previous.rooms[roomId]?.ids ?? [])])]
      .filter((id) => !recent.has(id) && !removed.has(id));
  }
  return loaded;
}

export function applyBrowserHistoryPatch(previous: Snapshot, next: Snapshot, patch: SnapshotPatch): Snapshot {
  const prior = previous.browserHistory;
  if (!prior) return next;
  const change = patch.browserHistory;
  if (!change) return prior.scopedActivities && (patch.collections.activities || patch.collections.tasks || patch.collections.rooms) ? retainActivities(next) : next;
  const rooms = Object.assign(Object.create(null), change.replace ? {} : prior.rooms);
  const taskRuns = Object.assign(Object.create(null), change.replace ? {} : prior.taskRuns);
  for (const [id, window] of Object.entries(change.rooms)) {
    if (window === null) delete rooms[id];
    else rooms[id] = window;
  }
  for (const [id, refs] of Object.entries(change.taskRuns)) {
    if (refs === null) delete taskRuns[id];
    else taskRuns[id] = refs;
  }
  let activityTasks = prior.activityTasks;
  if (change.activityTasks) {
    const entries = Object.entries(change.activityTasks);
    if (change.replaceActivityTasks || !activityTasks ||
        entries.some(([id, value]) => activityTasks?.[id] !== (value ?? undefined))) {
      activityTasks = Object.assign(Object.create(null), change.replaceActivityTasks ? {} : activityTasks);
      for (const [id, value] of entries) {
        if (value === null) delete activityTasks![id];
        else activityTasks![id] = true;
      }
    }
  }
  const history: BrowserHistory = {
    rooms, taskRuns,
    ...(prior.scopedActivities ? { scopedActivities: true } : {}),
    ...(activityTasks ? { activityTasks } : {}),
  };
  const removed = new Set(patch.collections.messages?.removed ?? []);
  history.loaded = preserveLoaded(prior, history, removed);
  return retain({ ...next, browserHistory: history });
}

/** A mutation's ordinary HTTP refresh must not throw away pages being read. */
export function mergeBrowserRefresh(previous: Snapshot | null, next: Snapshot): Snapshot {
  if (!previous?.browserHistory || !next.browserHistory) return next;
  const history: BrowserHistory = {
    ...next.browserHistory,
    loaded: preserveLoaded(previous.browserHistory, next.browserHistory, new Set()),
  };
  const messages = new Map(previous.messages.map((message) => [message.id, message]));
  for (const message of next.messages) messages.set(message.id, message);
  return retain({ ...next, browserHistory: history, messages: [...messages.values()] });
}

export function mergeOlderRoomPage(snapshot: Snapshot | null, roomId: string, before: string, page: RoomHistoryPage): Snapshot | null {
  if (!snapshot?.browserHistory || !snapshot.browserHistory.rooms[roomId]) return snapshot;
  const history = snapshot.browserHistory;
  const known = new Set([...(history.rooms[roomId]?.ids ?? []), ...(history.loaded?.[roomId] ?? [])]);
  // A reconnect or room switch can invalidate the anchor. Refuse to make a
  // discontinuous timeline from a late HTTP response.
  if (!known.has(before) || page.messages.some((message) => message.roomId !== roomId || !message.historyPosition))
    return snapshot;
  const messages = new Map(page.messages.map((message) => [message.id, message]));
  for (const message of snapshot.messages) messages.set(message.id, message);
  const loaded = { [roomId]: [...new Set([...(history.loaded?.[roomId] ?? []), ...page.messages.map((message) => message.id)])] };
  return retain({ ...snapshot, messages: [...messages.values()], browserHistory: { ...history, loaded } });
}

export function discardOtherRoomPages(snapshot: Snapshot | null, roomId: string): Snapshot | null {
  if (!snapshot?.browserHistory?.loaded) return snapshot;
  const { loaded } = snapshot.browserHistory;
  if (Object.keys(loaded).every((id) => id === roomId)) return snapshot;
  const next = Object.hasOwn(loaded, roomId) ? { [roomId]: loaded[roomId]! } : {};
  return retain({ ...snapshot, browserHistory: { ...snapshot.browserHistory, loaded: next } });
}
