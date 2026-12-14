import type { TestContext } from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/server/app.js';
import type { NewTask } from '../src/server/runtime/contract.js';
import type { WakeupInput } from '../src/server/work.js';
import type { Room, Task } from '../src/shared/types.js';
import {
  DEFAULT_AUTONOMOUS_WAKEUP_POLICY,
  type WorkItem,
  type Wakeup,
} from '../src/shared/work.js';
import type { WorkChange } from '../src/shared/work-plans.js';

export const due = Date.parse('2030-01-15T08:00:00.000Z');
export const checkpoint = {
  summary: 'Waiting',
  completed: 'Drafted',
  nextStep: 'OLD_DELIVERY',
  doneWhen: 'Reader confirms receipt',
  references: ['draft.txt'],
  uncertainActions: [],
};
export const daily = {
  type: 'daily',
  time: '08:00',
  timeZone: 'UTC',
  missedRunPolicy: 'run_once',
} as const;

export async function scenario(t: TestContext, enabled = true) {
  t.mock.timers.enable({ apis: ['Date'], now: due - 600_000 });
  const dataDir = await mkdtemp(join(tmpdir(), 'loom-plans-'));
  const started: string[] = [],
    stopped: string[] = [],
    notified: string[] = [];
  const runtimeFactory = () => ({
    start(task: Task) {
      started.push(task.id);
    },
    async stop(taskId: string) {
      stopped.push(taskId);
    },
    notifyTaskInput(taskId: string) {
      notified.push(taskId);
    },
    async shutdown() {},
    queueState: () => ({ active: 0, waiting: 0 }),
  });
  const create = () => createApp({ dataDir, scheduler: false, runtimeFactory });
  const f = await create();
  await f.app.ready();
  let running = f;
  t.after(async () => {
    await running.app.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  f.store.put('settings', {
    ...f.store.settings(),
    id: 'main',
    demoMode: false,
    maxHandoffs: null,
    model: { ...f.store.settings().model, baseUrl: 'http://127.0.0.1:1/v1', modelId: 'stub' },
  });
  if (enabled)
    f.store.patch<Room>('rooms', 'room_lounge', {
      autonomousWakeups: { ...DEFAULT_AUTONOMOUS_WAKEUP_POLICY, mode: 'room' },
    });
  const task = (extra: Partial<NewTask> = {}) =>
    f.controller.enqueueTask({
      roomId: 'room_lounge',
      botId: 'bot_aster',
      prompt: 'Plan work',
      ...extra,
    });
  const work = (id: string) => f.store.get<WorkItem>('workItems', id)!;
  const wake = (id: string) => f.store.get<Wakeup>('wakeups', id)!;
  const current = (id: string) => f.store.get<Task>('tasks', id)!;
  const book = (source = task(), extra: Partial<WakeupInput> = {}) => ({
    source,
    ...f.controller.manageWakeup(source.id, {
      operation: 'upsert',
      key: 'delivery',
      group: 'send',
      name: 'Weekly report',
      purpose: 'Help readers',
      reason: 'Due today',
      prompt: 'OLD_DELIVERY',
      schedule: daily,
      checkpoint,
      ...extra,
    }),
  });
  const change = (workId: string, input: WorkChange, requestId = randomUUID()) =>
    f.controller.decisions.apply(workId, { requestId, change: input, locale: 'ja' });
  const complete = (id: string) =>
    f.controller.updateTask(id, { status: 'completed', completedAt: new Date().toISOString() });
  return {
    ...f,
    started,
    stopped,
    notified,
    task,
    current,
    work,
    wake,
    book,
    complete,
    change,
    tick(at = due) {
      t.mock.timers.setTime(at);
      f.controller.work.tick();
    },
    async restart() {
      await running.app.close();
      running = await create();
      await running.app.ready();
      return running;
    },
    dispatch() {
      const { work, wakeup, source } = book();
      complete(source.id);
      t.mock.timers.setTime(due);
      f.controller.work.tick();
      const updated = wake(wakeup.id);
      return { work, wakeup: updated, task: current(updated.lastTaskId!) };
    },
  };
}
export const target = (w: Wakeup) => ({ id: w.id, revision: w.revision });
export const hold = (w: Wakeup, baseVersion = 0): WorkChange => ({
  baseVersion,
  targets: [target(w)],
  reason: 'Hold customer delivery',
  action: 'hold',
});
