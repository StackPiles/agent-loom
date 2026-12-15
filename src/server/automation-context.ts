import { resolve } from 'node:path';
import type { Bot, Room, Task } from '../shared/types.js';
import type { WorkItem } from '../shared/work.js';
import type { Store } from './store.js';

/** Keep a missing or temporarily unavailable reference distinct from an unlinked rule. */
export function availableContextWork(store: Store, roomId: string, workId: string) {
  const room = store.get<Room>('rooms', roomId);
  const work = store.get<WorkItem>('workItems', workId);
  if (
    !room ||
    room.archived ||
    room.deletion ||
    !work ||
    work.roomId !== room.id ||
    work.status !== 'active' ||
    work.workspacePath !== resolve(room.workspacePath || store.settings().workspacePath) ||
    work.checkpoint.uncertainActions.length ||
    !room.botIds.includes(work.createdByBotId) ||
    !store.get<Bot>('bots', work.createdByBotId)?.enabled
  )
    return;
  return work;
}

export function requireContextWork(store: Store, roomId: string, workId: string, task?: Task) {
  const work = availableContextWork(store, roomId, workId);
  if (!work)
    throw Object.assign(
      new Error(
        'The linked work is unavailable. Choose active work in this room and workspace or clear the link.',
      ),
      { statusCode: 409, code: 'context_work_unavailable' },
    );
  if (
    task &&
    (task.roomId !== roomId ||
      task.contextWorkId !== work.id ||
      task.workId ||
      task.workspacePath !== work.workspacePath ||
      task.contextPolicyVersion !== (work.guidanceVersion ?? 0) ||
      task.stopContext?.reason === 'work_superseded')
  )
    throw Object.assign(
      new Error('The linked work or its guidance changed. Do not replay the old automation task.'),
      { statusCode: 409 },
    );
  return work;
}
