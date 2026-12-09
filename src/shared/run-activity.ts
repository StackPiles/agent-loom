import type { Activity, HistoryRunRef } from './types.js';

/** Legacy events without a message ID belong to one generation attempt. */
export function runOwnsEvent(messageId: string | undefined, eventTime: string, siblings: readonly HistoryRunRef[]): boolean {
  if (!messageId) return siblings.length === 0;
  if (siblings.length <= 1) return true;
  const owner = siblings.filter((item) => typeof item.createdAt === 'string' && item.createdAt <= eventTime).at(-1) || siblings[0];
  return owner.id === messageId;
}

export function activityBelongsToRun(activity: Activity, messageId: string | undefined, siblings: readonly HistoryRunRef[]): boolean {
  return activity.messageId ? activity.messageId === messageId : runOwnsEvent(messageId, activity.createdAt, siblings);
}

export const ROOM_ACTIVITY_WINDOW = 60;
export const RUN_ACTIVITY_PAGE_SIZE = 100;

export function compareHistoryActivities(a: Activity, b: Activity): number {
  const x = a.historyStoredAt ?? a.createdAt;
  const y = b.historyStoredAt ?? b.createdAt;
  return x < y ? -1 : x > y ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}
