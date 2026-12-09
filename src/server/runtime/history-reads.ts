import type { Task } from '../../shared/types.js';
import type { RuntimeConversation, RuntimeHost } from './contract.js';

/** Optional targeted methods preserve compatibility with alternate runtime hosts.
 * A present method's undefined result is authoritative; do not fall back to
 * an unrelated whole-history snapshot for a missing task or room.
 */
export function readRuntimeTask(host: RuntimeHost, id: string) {
  return host.getTask ? host.getTask(id) : host.getSnapshot(true).tasks.find((task) => task.id === id);
}

export function readRuntimeRoom(host: RuntimeHost, id: string) {
  return host.getRoom ? host.getRoom(id) : host.getSnapshot(true).rooms.find((room) => room.id === id);
}

export function readRuntimeBot(host: RuntimeHost, id: string) {
  return host.getBot ? host.getBot(id) : host.getSnapshot(true).bots.find((bot) => bot.id === id);
}

export function readPendingApprovalTasks(host: RuntimeHost): Set<string> {
  return new Set(host.listPendingApprovalTaskIds
    ? host.listPendingApprovalTaskIds()
    : host.getSnapshot(true).approvals.filter((approval) => approval.status === 'pending').map((approval) => approval.taskId));
}

export function readRuntimeConversation(
  host: RuntimeHost,
  task: Task,
  limit: number,
  excludeTaskId?: string,
): RuntimeConversation {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50)
    throw new RangeError('Invalid conversation context limit.');
  if (host.readConversationContext) return host.readConversationContext(task, limit, excludeTaskId);
  const snapshot = host.getSnapshot(true);
  return {
    bots: snapshot.bots,
    tasks: snapshot.tasks,
    messages: snapshot.messages.filter((message) =>
      message.roomId === task.roomId && message.status === 'complete' &&
      (excludeTaskId === undefined || message.taskId !== excludeTaskId)).slice(-limit),
  };
}
