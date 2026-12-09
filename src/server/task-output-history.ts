import type { Room, SavedTaskOutput, Task } from '../shared/types.js';
import type { Store } from './store.js';

function canDeferOutput(task: Task): boolean {
  return task.status === 'completed' && typeof task.output === 'string' && task.output.length > 0;
}

/** Browser projection only. Never write this value back to storage or use it for inference. */
export function projectBrowserTask(task: Task): Task {
  return canDeferOutput(task) ? { ...task, output: '', browserOutputLength: task.output.length } : task;
}

/** Each JSON object belongs only to this response. Drop its duplicate output
 * immediately instead of retaining a second full task array while projecting. */
export function readBrowserTasks(store: Store): Task[] {
  const rows = store.db.prepare(
    "SELECT data FROM objects WHERE kind='tasks' ORDER BY created_at ASC,id ASC",
  ).iterate() as Iterable<{ data: string }>;
  return Array.from(rows, (row) => {
    const task = JSON.parse(row.data) as Task;
    if (canDeferOutput(task)) {
      task.browserOutputLength = task.output.length;
      task.output = '';
    }
    return task;
  });
}

export function readSavedTaskOutput(store: Store, taskId: string): SavedTaskOutput {
  const task = store.get<Task>('tasks', taskId);
  const room = task && store.get<Room>('rooms', task.roomId);
  if (!task || !room || room.deletion)
    throw Object.assign(new Error('Task room is unavailable.'), { statusCode: 404 });
  return { taskId, roomId: task.roomId, output: task.output };
}
