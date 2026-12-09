import type { Room, SavedTaskOutput, Task } from '../shared/types.js';
import type { Store } from './store.js';

/** Browser projection only. Never write this value back to storage or use it for inference. */
export function projectBrowserTask(task: Task): Task {
  if (task.status !== 'completed' || typeof task.output !== 'string' || !task.output.length)
    return task;
  return { ...task, output: '', browserOutputLength: task.output.length };
}

export function readSavedTaskOutput(store: Store, taskId: string): SavedTaskOutput {
  const task = store.get<Task>('tasks', taskId);
  const room = task && store.get<Room>('rooms', task.roomId);
  if (!task || !room || room.deletion)
    throw Object.assign(new Error('Task room is unavailable.'), { statusCode: 404 });
  return { taskId, roomId: task.roomId, output: task.output };
}
