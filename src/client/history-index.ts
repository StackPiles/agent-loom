import type { Activity, Approval, Message, Snapshot, Task } from '../shared/types';
import { isTaskOutputMessage } from '../shared/message-context.js';

function group<T>(items: readonly T[], key: (item: T) => string | undefined): Map<string, T[]> {
  const result = new Map<string, T[]>();
  for (const item of items) {
    const id = key(item);
    if (id === undefined) continue;
    const entries = result.get(id);
    if (entries) entries.push(item);
    else result.set(id, [item]);
  }
  return result;
}

export function indexMessages(messages: readonly Message[]) {
  const byId = new Map(messages.map((item) => [item.id, item]));
  const byRoom = group(messages, (item) => item.roomId);
  const outputByTask = group(
    messages.filter(isTaskOutputMessage),
    (item) => item.taskId,
  );
  return { byId, byRoom, outputByTask };
}

export function indexTasks(tasks: readonly Task[]) {
  return {
    byId: new Map(tasks.map((item) => [item.id, item])),
    byRoom: group(tasks, (item) => item.roomId),
  };
}

export function indexActivities(activities: readonly Activity[]) {
  return { byTask: group(activities, (item) => item.taskId), byRoom: group(activities, (item) => item.roomId) };
}

export function indexApprovals(approvals: readonly Approval[]) {
  return { byTask: group(approvals, (item) => item.taskId), byRoom: group(approvals, (item) => item.roomId) };
}

/** Indexes share references with immutable snapshot records, not copies of text. */
export interface HistoryIndex {
  messages: ReturnType<typeof indexMessages>;
  tasks: ReturnType<typeof indexTasks>;
  activities: ReturnType<typeof indexActivities>;
  approvals: ReturnType<typeof indexApprovals>;
}

export function buildHistoryIndex(data: Pick<Snapshot, 'messages' | 'tasks' | 'activities' | 'approvals'>): HistoryIndex {
  return {
    messages: indexMessages(data.messages),
    tasks: indexTasks(data.tasks),
    activities: indexActivities(data.activities),
    approvals: indexApprovals(data.approvals),
  };
}
