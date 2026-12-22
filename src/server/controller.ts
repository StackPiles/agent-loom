import { EventEmitter } from 'node:events';
import { resolve } from 'node:path';
import { assertRoomWritable } from './room-state.js';
import type {
  Activity,
  Approval,
  Automation,
  Bot,
  GeneratedImage,
  Memory,
  Message,
  Notification,
  NotificationInput,
  NotificationReplyResult,
  Room,
  Skill,
  Settings,
  Snapshot,
  SnapshotPatch,
  Task,
  TaskInputResult,
  WorkItem,
} from '../shared/types.js';
import { WorkService, type WakeupInput, type WorkInput, type CreateWorkInput } from './work.js';
import { WorkPlans } from './work-plans.js';
import type { WorkPlanEdit } from '../shared/work-plans.js';
import { WorkDecisions, runningOperation } from './work-decisions.js';
import type { WakeupListOptions } from '../shared/work.js';
import type { WorkResumeItem, WorkResumeResult } from '../shared/work-resume.js';
import { SchedulingService, type PriorityRequest } from './scheduling.js';
import type {
  NewTask,
  OperationRecord,
  Runtime,
  RuntimeHost,
  RuntimeShutdownReason,
  TaskUpdateCause,
} from './runtime/contract.js';
import { Store, id, now } from './store.js';
import { automationRevision, saveAutomation, type AutomationInput } from './automations.js';
import type { MailService } from './mail-accounts.js';
import type { ServiceAccount, ServiceAccountInput } from '../shared/service-accounts.js';
import {
  listServiceAccounts,
  publicServiceAccount,
  readServiceCredentialForBot,
  saveServiceAccount,
} from './service-accounts.js';
import { LearningStore } from './learning.js';
import { replyToNotification, saveNotification } from './notifications.js';
import {
  preferTaskStopContext,
  taskInterruptionMessage,
  type TaskStopContext,
} from '../shared/task-interruption.js';
import { VERSION } from './version.js';
import { IMAGE_INPUT_LIMITS } from '../shared/image-inputs.js';
import type { ImageUseReason } from '../shared/image-storage.js';
import { imageWithStorage, registerManagedImage, touchManagedImage } from './image-storage.js';
import { TaskInputSupersededError } from '../shared/task-inputs.js';
import { listTaskInputs, markTaskInputsDelivered, receiveTaskInput } from './task-inputs.js';
import { reconcileAutomaticTaskHistory } from './task-history.js';
import { recoverLegacyUpdateWork } from './update-work-recovery.js';
import { RETRY_DELAYS_MS } from '../shared/work.js';
import {
  automaticTaskRecoveryAllowed,
  dueWorkTaskRetries,
  readWorkResumeState,
} from './work-task-recovery.js';
import { SnapshotChanges } from './snapshot-patches.js';
import { readBrowserMessageHistory, projectBrowserHistoryPatch } from './room-history.js';
import { projectActivityPreview, type StoredActivity } from './activity-storage.js';
import { readBrowserActivityWindow, projectScopedActivityPatch, readActivityTaskPresence } from './activity-history.js';
import { projectBrowserTask, readBrowserTasks } from './task-output-history.js';
import {
  appendStoredReasoning,
  getStoredReasoningIndex,
  projectMessageReasoning,
  LEGACY_REASONING_LIMIT,
  REASONING_MAX_UNITS,
} from './reasoning-storage.js';
import {
  normalizeMemory,
  normalizeSkill,
  type LearningActor,
  type MemoryInput,
  type MemoryMergeInput,
  type MemoryPatch,
  type SkillInput,
  type SkillPatch,
} from '../shared/learning.js';

export const ACTIVE = new Set<Task['status']>([
  'queued',
  'running',
  'waiting_model',
  'waiting_tool',
  'awaiting_approval',
]);
export { VERSION };
export const REASONING_CHAR_LIMIT = LEGACY_REASONING_LIMIT;
export function problem(message: string, statusCode = 400): never {
  throw Object.assign(new Error(message), { statusCode });
}
export function required<T>(store: Store, kind: string, key: string): T {
  return store.get<T>(kind, key) ?? problem('Not found', 404);
}

/** Persistence and UI events are independent of the model adapter. */
export class Controller implements RuntimeHost {
  readonly events = new EventEmitter();
  readonly reasoningStorageLimit = REASONING_MAX_UNITS;
  readonly dataDir: string;
  runtime?: Runtime;
  browser?: RuntimeHost['browser'];
  mail?: MailService;
  closing = false;
  /** A supervisor update reserves admission before the scheduler is stopped. */
  maintenance = false;
  private pending = new Map<string, (decision: boolean | null | 'superseded') => void>();
  private snapshotTimer?: ReturnType<typeof setTimeout>;
  private readonly snapshotChanges = new SnapshotChanges();
  private readonly stopObservingStore: () => void;
  private taskHistoryDirty = true;
  private readonly standaloneRetries = new Set<string>();
  private readonly contextHeldTasks = new Set<string>();
  private readonly interruptedOperations: Set<string>;
  private readonly learning: LearningStore;
  private readonly scheduling: SchedulingService;
  readonly work: WorkService;
  readonly decisions = new WorkDecisions(this);
  readonly plans: WorkPlans;
  constructor(readonly store: Store) {
    this.dataDir = store.dataDir;
    // The exclusive store lock means only claims already present at startup
    // can have lost their executor. A timestamp cannot establish this.
    const claims = store.db
      .prepare(
        "SELECT id FROM objects WHERE kind='operations' AND json_extract(data,'$.status')='started'",
      )
      .iterate() as IterableIterator<{ id: string }>;
    this.interruptedOperations = new Set(Array.from(claims, ({ id }) => id));
    this.learning = new LearningStore(store);
    this.scheduling = new SchedulingService(store, {
      assertEligible: (taskId) => this.assertSchedulingTarget(taskId),
      changed: this.changed,
    });
    this.work = new WorkService(store, {
      enqueueTask: (task) => this.enqueueTask(task),
      stopTask: (taskId, context) => this.stop(taskId, context),
      waitingForContext: (roomId, botId, workspace) =>
        this.waitingForContext(roomId, botId, workspace),
      changed: () => {
        this.taskHistoryDirty = true;
        this.changed();
      },
      captureScheduling: (taskId) => this.scheduling.capture(taskId),
      inheritScheduling: (taskId, captured) => this.scheduling.inherit(taskId, captured),
    });
    this.plans = new WorkPlans(store, this.work, this.changed);
    this.events.setMaxListeners(100);
    // Older tasks predate per-room roots. Capture the root before any setting can
    // be edited, so an interrupted operation cannot be replayed in a new folder.
    this.pinLegacyWorkspaces();
    // Inspect original approval/activity evidence before normal startup recovery
    // cancels pending records. Eligible tasks stay queued in their paused rooms.
    recoverLegacyUpdateWork(store);
    // Legacy records may omit roomId. Skip deletion-owned history without
    // requiring every historical record to have a room lookup key.
    const deletingRooms = new Set(
      store
        .list<Room>('rooms')
        .filter((room) => room.deletion)
        .map((room) => room.id),
    );
    // A process restart must never silently repeat a side effect.
    for (const task of store.list<Task>('tasks')) {
      if (task.modelRecovery === 'waiting' && !task.workId) this.standaloneRetries.add(task.id);
      if (task.contextHold && !deletingRooms.has(task.roomId)) this.contextHeldTasks.add(task.id);
      if (deletingRooms.has(task.roomId) || !ACTIVE.has(task.status)) continue;
      if (task.stopContext) {
        // The stop request is durable before asynchronous runtime cleanup. A
        // restart must retain that cause and must not restore its paused queue.
        const stopped = store.patch<Task>('tasks', task.id, {
          status: 'stopped',
          error: taskInterruptionMessage(task.stopContext.reason, !task.startedAt),
          completedAt: now(),
          archivedAt: undefined,
          archiveReason: undefined,
          updatedAt: now(),
        });
        this.work.taskSettled(stopped);
        continue;
      }
      if (task.status === 'queued' && store.get<Room>('rooms', task.roomId)?.paused === true) {
        // A restored active task must stay visible, including a held queue.
        if (task.archivedAt || task.archiveReason)
          store.patch<Task>('tasks', task.id, { archivedAt: undefined, archiveReason: undefined });
        continue;
      }
      const interrupted = store.patch<Task>('tasks', task.id, {
        status: 'interrupted',
        error: 'Server restarted. Review the activity and resume explicitly.',
        archivedAt: undefined,
        archiveReason: undefined,
        updatedAt: now(),
      });
      // This interruption is new, including under a frozen/coarse clock;
      // only failures which predate this startup can use the review marker.
      this.work.taskSettled(interrupted);
    }
    for (const approval of store.list<Approval>('approvals'))
      if (approval.status === 'pending' && !deletingRooms.has(approval.roomId)) {
        store.patch<Approval>('approvals', approval.id, { status: 'cancelled', decidedAt: now() });
      }
    for (const message of store.list<Message>('messages')) {
      if (deletingRooms.has(message.roomId)) continue;
      for (const image of message.attachments ?? [])
        store.put('images', imageWithStorage(store, image));
      if (message.status === 'streaming')
        store.patch<Message>('messages', message.id, {
          status: 'error',
          ...(message.reasoningStatus === 'streaming' ? { reasoningStatus: 'interrupted' } : {}),
        });
    }
    for (const activity of store.list<Activity>('activities'))
      if (
        !deletingRooms.has(activity.roomId) &&
        (activity.status === 'running' || activity.status === 'pending')
      ) {
        store.patch<Activity>('activities', activity.id, {
          status: 'error',
          detail: `${activity.detail}\nInterrupted by server restart.`,
        });
      }
    for (const task of store.list<Task>('tasks')) this.work.taskSettled(task, true);
    this.reconcileTaskHistory();
    this.stopObservingStore = store.observeChanges((change) => {
      if (this.events.listenerCount('state_patch')) this.snapshotChanges.record(change);
    });
  }
  getSettings(): Settings {
    return this.store.settings();
  }
  getBot(id: string): Bot | undefined {
    return this.store.get<Bot>('bots', id);
  }
  getRoom(id: string): Room | undefined {
    return this.store.get<Room>('rooms', id);
  }
  getTask(id: string): Task | undefined {
    return this.store.get<Task>('tasks', id);
  }
  getServiceAccount(id: string): ServiceAccount | undefined {
    const account = this.store.get<ServiceAccount>('serviceAccounts', id);
    return account ? publicServiceAccount(this.store, account) : undefined;
  }
  /** Only the runtime admission state, not completed history or display records. */
  getRuntimeStartupState(): Pick<Snapshot, 'settings' | 'rooms' | 'tasks'> {
    const tasks = this.store.db.prepare(
      "SELECT data FROM objects WHERE kind='tasks' AND json_extract(data,'$.status')='queued' ORDER BY created_at,id",
    ).all() as { data: string }[];
    return { settings: this.store.settings(), rooms: this.store.list<Room>('rooms'),
      tasks: tasks.map((row) => JSON.parse(row.data) as Task) };
  }
  listPendingApprovalTaskIds(): string[] {
    const rows = this.store.db.prepare(
      "SELECT DISTINCT json_extract(data,'$.taskId') AS taskId FROM objects WHERE kind='approvals' AND json_extract(data,'$.status')='pending' AND json_type(data,'$.taskId')='text'",
    ).all() as { taskId: string }[];
    return rows.map((row) => row.taskId);
  }
  readConversationContext(task: Task, limit: number, excludeTaskId?: string): Pick<Snapshot, 'bots' | 'tasks' | 'messages'> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50)
      throw new RangeError('Invalid conversation context limit.');
    const rows = (excludeTaskId === undefined
      ? this.store.db.prepare(
          "SELECT data FROM objects WHERE kind='messages' AND json_extract(data,'$.roomId')=? AND json_extract(data,'$.status')='complete' ORDER BY created_at DESC,rowid DESC LIMIT ?",
        ).all(task.roomId, limit)
      : this.store.db.prepare(
          "SELECT data FROM objects WHERE kind='messages' AND json_extract(data,'$.roomId')=? AND json_extract(data,'$.status')='complete' AND json_extract(data,'$.taskId') IS NOT ? ORDER BY created_at DESC,rowid DESC LIMIT ?",
        ).all(task.roomId, excludeTaskId, limit)) as { data: string }[];
    // Exactly the previous chronological, completed-message selection. Model
    // prompt rendering uses bodies, provenance and attachment references, not
    // provider reasoning or successful tool logs.
    const messages = rows.reverse().map((row) => {
      const message = JSON.parse(row.data) as Message;
      const { reasoning: _reasoning, reasoningStorage: _storage, ...canonical } = message;
      return message.attachments?.length
        ? { ...canonical, attachments: message.attachments.map((image) => imageWithStorage(this.store, image)) }
        : canonical;
    });
    const ids = new Set<string>([task.id]);
    if (task.parentTaskId) ids.add(task.parentTaskId);
    for (const message of messages) if (message.taskId) ids.add(message.taskId);
    const tasks = new Map<string, Task>();
    for (const id of ids) {
      const saved = this.getTask(id);
      if (saved) tasks.set(id, saved);
    }
    // getTaskRequestSource examines exactly one persisted parent, with its
    // existing room/bot/root/depth checks. Preserve invalid/missing provenance.
    for (const saved of [...tasks.values()]) {
      if (saved.parentTaskId && !tasks.has(saved.parentTaskId)) {
        const parent = this.getTask(saved.parentTaskId);
        if (parent) tasks.set(parent.id, parent);
      }
    }
    return { bots: this.store.list<Bot>('bots'), tasks: [...tasks.values()], messages };
  }
  getSnapshot(previewOnly = false, paged = false, scopedActivities = paged): Snapshot {
    const s = this.store;
    const rooms = s.list<Room>('rooms');
    const tasks = paged && scopedActivities ? readBrowserTasks(s) : s.list<Task>('tasks');
    const history = paged ? readBrowserMessageHistory(s, rooms, tasks) : undefined;
    return {
      version: VERSION,
      settings: s.settings(),
      bots: s.list('bots'),
      rooms,
      ...(history ? { browserHistory: { ...history.browserHistory, ...(scopedActivities ? { scopedActivities: true as const, activityTasks: readActivityTaskPresence(s) } : {}) } } : {}),
      messages: history ? history.messages : s.list<Message>('messages').map((message) => {
        const projected = projectMessageReasoning(s, message, previewOnly);
        return projected.attachments?.length
          ? {
              ...projected,
              attachments: projected.attachments.map((image) => imageWithStorage(s, image)),
            }
          : projected;
      }),
      tasks,
      taskInputs: listTaskInputs(s),
      activities: paged ? (scopedActivities ? readBrowserActivityWindow(s, rooms, tasks) : s.listRaw<StoredActivity>('activities').map(projectActivityPreview)) : s.list('activities'),
      approvals: s.list('approvals'),
      skills: s.list<Skill>('skills').map(normalizeSkill),
      memories: s.list<Memory>('memories').map(normalizeMemory),
      automations: s.list('automations'),
      workItems: s.list('workItems'),
      wakeups: s.list('wakeups'),
      wakeupOccurrences: s.list('wakeupOccurrences'),
      mailAccounts: this.mail?.list() ?? [],
      serviceAccounts: listServiceAccounts(s),
      notifications: s.list('notifications'),
      queue: this.runtime?.queueState() ?? { active: 0, waiting: 0 },
    };
  }
  getBrowserSnapshot(scopedActivities = true): Snapshot {
    return this.getSnapshot(true, true, scopedActivities);
  }
  projectBrowserStatePatch(patch: SnapshotPatch, scopedActivities = true): SnapshotPatch {
    const projected = projectBrowserHistoryPatch(this.store, patch);
    if (scopedActivities) {
      const scoped = projectScopedActivityPatch(this.store, projected);
      const tasks = scoped.collections.tasks;
      if (!tasks) return scoped;
      return { ...scoped, collections: {
        ...scoped.collections, tasks: { ...tasks, upsert: tasks.upsert.map(projectBrowserTask) },
      } };
    }
    const activities = projected.collections.activities;
    if (!activities) return projected;
    return {
      ...projected,
      collections: {
        ...projected.collections,
        activities: {
          ...activities,
          upsert: activities.upsert.map((activity) =>
            projectActivityPreview(this.store.getRaw<StoredActivity>('activities', activity.id) ?? activity),
          ),
        },
      },
    };
  }
  /** Transform the committed message records for the receiving browser protocol. */
  projectStatePatch(patch: SnapshotPatch, previewOnly: boolean): SnapshotPatch {
    const messages = patch.collections.messages;
    if (!messages) return patch;
    return {
      ...patch,
      collections: {
        ...patch.collections,
        messages: {
          ...messages,
          upsert: messages.upsert.map((message) =>
            projectMessageReasoning(this.store, message, previewOnly),
          ),
        },
      },
    };
  }
  getSecrets() {
    return {
      modelApiKey: this.store.secret('model.apiKey'),
      searchApiKey: this.store.secret('search.apiKey'),
      imageApiKey: this.store.secret('image.apiKey'),
    };
  }
  touchManagedImage(imageId: string, reason: ImageUseReason): void {
    touchManagedImage(this.store, imageId, reason);
  }
  receiveTaskInput(taskId: string, input: unknown): Promise<TaskInputResult> {
    return receiveTaskInput(this, taskId, input);
  }
  markTaskInputsDelivered(taskId: string, inputIds: string[], reason?: string): void {
    markTaskInputsDelivered(this.store, taskId, inputIds, reason);
    this.changed();
  }
  supersedeTaskApprovals(taskId: string): void {
    for (const approval of this.store.list<Approval>('approvals'))
      if (approval.taskId === taskId && approval.status === 'pending')
        this.pending.get(approval.id)?.('superseded');
  }
  changed = () => {
    this.scheduling?.invalidate();
    if (this.closing || this.snapshotTimer) return;
    this.snapshotTimer = setTimeout(() => {
      this.snapshotTimer = undefined;
      this.reconcileTaskHistory();
      if (this.events.listenerCount('state_patch')) {
        this.events.emit(
          'state_patch',
          this.snapshotChanges.flush(
            this.store,
            this.runtime?.queueState() ?? { active: 0, waiting: 0 },
            this.mail,
          ),
        );
      } else this.snapshotChanges.clear();
      this.events.emit('snapshot_invalidated');
      // Legacy subscribers retain the full-state contract; current clients use
      // record patches. No connected UI means no full history read or encoding.
      if (this.events.listenerCount('snapshot')) this.events.emit('snapshot', this.getSnapshot());
    }, 80);
    this.snapshotTimer.unref();
  };
  private reconcileTaskHistory() {
    if (!this.taskHistoryDirty || this.closing || this.maintenance) return;
    try {
      reconcileAutomaticTaskHistory(this.store);
      this.taskHistoryDirty = false;
    } catch {
      // Display cleanup must not interrupt execution or crash the event timer.
      // The transaction rolls back; a subsequent change can retry it.
      this.taskHistoryDirty = true;
    }
  }
  waitingForContext(roomId: string, botId: string, workspace?: string): Task | undefined {
    if (!this.contextHeldTasks.size) return undefined;
    const path = workspace ?? this.roomWorkspacePath(roomId);
    for (const id of this.contextHeldTasks) {
      const task = this.getTask(id);
      if (
        task?.status !== 'failed' ||
        task.contextHold !== 'waiting' ||
        task.archivedAt ||
        task.roomId !== roomId ||
        task.botId !== botId ||
        task.workspacePath !== path
      )
        continue;
      const work = task.workId ? this.store.get<WorkItem>('workItems', task.workId) : undefined;
      if (work?.status !== 'completed' && work?.status !== 'cancelled') return task;
    }
    return undefined;
  }

  private holdConversation(taskId: string, patch: Partial<Task>): void {
    const task = required<Task>(this.store, 'tasks', taskId);
    const stamp = now();
    const pending = this.store
      .list<Task>('tasks')
      .filter(
        (candidate) =>
          candidate.status === 'queued' &&
          !candidate.stopContext &&
          candidate.kind !== 'learning' &&
          candidate.roomId === task.roomId &&
          candidate.botId === task.botId &&
          candidate.workspacePath === task.workspacePath,
      );
    this.store.db.exec('BEGIN IMMEDIATE');
    try {
      this.store.patch<Task>('tasks', taskId, { ...patch, updatedAt: stamp });
      for (const candidate of pending)
        this.store.patch<Task>('tasks', candidate.id, {
          status: 'failed',
          contextHold: 'waiting',
          error: patch.error,
          updatedAt: stamp,
        });
      this.store.db.exec('COMMIT');
    } catch (error) {
      this.store.db.exec('ROLLBACK');
      throw error;
    }
    this.contextHeldTasks.add(task.id);
    for (const candidate of pending) this.contextHeldTasks.add(candidate.id);
    this.taskHistoryDirty = true;
    this.changed();
  }

  releaseContextHold(taskId: string): void {
    if (!this.contextHeldTasks.size) return;
    const current = this.getTask(taskId);
    if (!current || current.kind === 'learning') return;
    const waiting = [...this.contextHeldTasks]
      .map((id) => this.getTask(id))
      .filter(
        (task): task is Task =>
          task?.status === 'failed' &&
          task.contextHold === 'waiting' &&
          task.roomId === current.roomId &&
          task.botId === current.botId &&
          task.workspacePath === current.workspacePath,
      );
    if (!waiting.length) return;
    this.store.db.exec('BEGIN IMMEDIATE');
    try {
      for (const task of waiting)
        this.store.patch<Task>('tasks', task.id, { contextHold: 'ready' });
      this.store.db.exec('COMMIT');
    } catch (error) {
      this.store.db.exec('ROLLBACK');
      throw error;
    }
    this.changed();
  }

  getTaskInputs() {
    return listTaskInputs(this.store);
  }

  canRetryModel(taskId: string): boolean {
    const task = this.getTask(taskId);
    if (!task || task.stopContext || task.archivedAt || task.kind === 'learning') return false;
    const room = this.getRoom(task.roomId);
    if (!room || room.archived || room.deletion) return false;
    const work = task.workId ? this.store.get<WorkItem>('workItems', task.workId) : undefined;
    if (
      task.workId &&
      (!work ||
        work.checkpoint.uncertainActions.length ||
        !['active', 'blocked'].includes(work.status) ||
        work.finishedByTaskId)
    )
      return false;
    const related = this.store
      .list<Task>('tasks')
      .filter(
        (t) =>
          t.roomId === task.roomId &&
          (work ? t.workId === work.id : t.rootTaskId === task.rootTaskId),
      );
    return automaticTaskRecoveryAllowed(this.store, work, new Set(related.map((t) => t.id)));
  }

  updateTask(taskId: string, patch: Partial<Task>, cause?: TaskUpdateCause) {
    if (patch.status === 'failed' && patch.contextHold === 'waiting') {
      this.holdConversation(taskId, patch);
      return;
    }
    if (patch.status === 'failed' && patch.retryableModelFailure) {
      const previous = this.getTask(taskId);
      if (
        previous &&
        previous.kind !== 'learning' &&
        (previous.workId ||
          (previous.kind === 'chat' && !previous.parentTaskId && !previous.contextWorkId))
      ) {
        const retry = RETRY_DELAYS_MS[previous.automaticRetryAttempts ?? 0];
        patch = {
          ...patch,
          modelRecovery: !this.canRetryModel(taskId)
            ? 'review'
            : retry === undefined
              ? 'exhausted'
              : 'waiting',
        };
      }
    }
    if (
      patch.status &&
      ['failed', 'interrupted', 'stopped'].includes(patch.status) &&
      !patch.modelRecovery
    )
      patch = { ...patch, modelRecovery: undefined };
    const task = this.store.patch<Task>('tasks', taskId, { ...patch, updatedAt: now() });
    if (patch.status === 'failed' && task.modelRecovery) {
      if (task.modelRecovery === 'waiting') {
        if (!task.workId) this.standaloneRetries.add(task.id);
      } else this.notifyModelFailure(task);
    }
    if ('status' in patch || 'workId' in patch || 'roomId' in patch) this.taskHistoryDirty = true;
    // A runtime-confirmed update checkpoint briefly uses stopped while its
    // session is saved. It is not a failed work occurrence. Keep real stops,
    // shutdowns and failed checkpoint preparation on the usual review path.
    const updateCheckpoint =
      cause === 'update_checkpoint' &&
      this.maintenance &&
      !this.closing &&
      patch.status === 'stopped' &&
      task.error === undefined &&
      task.completedAt === undefined &&
      this.store.get<Room>('rooms', task.roomId)?.paused === true;
    if (patch.status && !updateCheckpoint) this.work.taskSettled(task);
    this.changed();
  }
  addMessage(input: Omit<Message, 'id' | 'createdAt'>) {
    required<Room>(this.store, 'rooms', input.roomId);
    const message = this.store.put<Message>('messages', {
      ...input,
      id: id('msg'),
      createdAt: now(),
    });
    this.store.patch<Room>('rooms', message.roomId, { updatedAt: now() });
    if (message.attachments?.length) {
      message.attachments = message.attachments.map((image) =>
        registerManagedImage(this.store, image, { uploaded: message.authorType === 'user' }),
      );
      for (const image of message.attachments) this.store.put('images', image);
      this.store.patch<Message>('messages', message.id, { attachments: message.attachments });
    }
    this.changed();
    return message;
  }
  appendMessage(messageId: string, delta: string) {
    const message = required<Message>(this.store, 'messages', messageId);
    this.store.patch<Message>('messages', messageId, { body: message.body + delta });
    this.events.emit('message_delta', { messageId, delta });
    this.changed();
  }
  appendReasoning(messageId: string, delta: string) {
    if (!delta) return;
    const message = required<Message>(this.store, 'messages', messageId);
    const previous = getStoredReasoningIndex(this.store, messageId);
    const previousLength = previous?.length ?? message.reasoning?.length ?? 0;
    const previousTruncated = previous?.truncated ?? Boolean(message.reasoningTruncated);
    const index = appendStoredReasoning(this.store, messageId, delta);
    if (!index || (previous && previous.length === index.length && previous.truncated === index.truncated))
      return;
    if (message.reasoningStatus !== 'streaming') {
      this.store.patch<Message>('messages', messageId, { reasoningStatus: 'streaming' });
    }
    // The old wire protocol still receives its original bounded prefix. The
    // modern client receives the absolute preview via the coalesced state patch.
    if (this.events.listenerCount('message_reasoning_delta')) {
      const legacyWasTruncated = previousTruncated || previousLength > LEGACY_REASONING_LIMIT;
      let accepted = delta.slice(
        0,
        Math.max(0, Math.min(index.length, LEGACY_REASONING_LIMIT) - previousLength),
      );
      if (index.length > LEGACY_REASONING_LIMIT && /[\uD800-\uDBFF]$/.test(accepted))
        accepted = accepted.slice(0, -1);
      const truncated = index.truncated || index.length > LEGACY_REASONING_LIMIT;
      if (!legacyWasTruncated && (accepted || truncated))
        this.events.emit('message_reasoning_delta', { messageId, delta: accepted, truncated });
    }
    this.changed();
  }
  updateMessage(messageId: string, patch: Partial<Message>) {
    this.store.patch<Message>('messages', messageId, patch);
    if (patch.attachments) {
      patch = {
        ...patch,
        attachments: patch.attachments.map((image) => registerManagedImage(this.store, image)),
      };
      for (const image of patch.attachments!) this.store.put('images', image);
      this.store.patch<Message>('messages', messageId, { attachments: patch.attachments });
    }
    this.events.emit('message_updated', { messageId, patch });
    this.changed();
  }
  addActivity(input: Omit<Activity, 'id' | 'createdAt'>) {
    required<Room>(this.store, 'rooms', input.roomId);
    required<Task>(this.store, 'tasks', input.taskId);
    const messageId =
      input.messageId ??
      (this.store.db.prepare(
        "SELECT id FROM objects WHERE kind='messages' AND json_extract(data,'$.taskId')=? AND json_extract(data,'$.status')='streaming' ORDER BY created_at DESC,rowid DESC LIMIT 1",
      ).get(input.taskId) as { id: string } | undefined)?.id;
    const activity = this.store.put<Activity>('activities', {
      ...input,
      messageId,
      id: id('act'),
      createdAt: now(),
    });
    this.changed();
    return activity;
  }
  updateActivity(activityId: string, patch: Partial<Activity>) {
    this.store.patch<Activity>('activities', activityId, patch);
    this.changed();
  }
  requestApproval(
    input: Omit<Approval, 'id' | 'createdAt' | 'status'>,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (signal.aborted || this.closing || this.store.get<Room>('rooms', input.roomId)?.deletion)
      return Promise.resolve(false);
    const approval = this.store.put<Approval>('approvals', {
      ...input,
      id: id('approval'),
      createdAt: now(),
      status: 'pending',
    });
    this.taskHistoryDirty = true;
    this.changed();
    return new Promise((resolve, reject) => {
      const finish = (decision: boolean | null | 'superseded') => {
        if (!this.pending.has(approval.id)) return;
        this.store.patch<Approval>('approvals', approval.id, {
          status:
            decision === null || decision === 'superseded'
              ? 'cancelled'
              : decision
                ? 'approved'
                : 'denied',
          decidedAt: now(),
          ...(decision === 'superseded' ? { cancellationReason: 'superseded' } : {}),
        });
        this.pending.delete(approval.id);
        signal.removeEventListener('abort', abort);
        this.taskHistoryDirty = true;
        this.changed();
        if (decision === 'superseded') reject(new TaskInputSupersededError());
        else resolve(decision === true);
      };
      const abort = () => finish(null);
      this.pending.set(approval.id, finish);
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
    });
  }
  decideApproval(approvalId: string, approve: boolean): Approval {
    const approval = required<Approval>(this.store, 'approvals', approvalId);
    assertRoomWritable(this.store, approval.roomId);
    if (approval.status !== 'pending' || !this.pending.has(approvalId))
      problem(
        'This approval is no longer pending. Resume the task to request a new approval.',
        409,
      );
    this.pending.get(approvalId)!(approve);
    return required(this.store, 'approvals', approvalId);
  }
  saveAutomation(input: AutomationInput, expected?: { id: string; revision?: string }): Automation {
    const existing = expected
      ? required<Automation>(this.store, 'automations', expected.id)
      : undefined;
    if (existing && expected?.revision && automationRevision(existing) !== expected.revision)
      problem(
        'This automation changed while awaiting approval. Review the current settings and start a fresh request.',
        409,
      );
    const automation = saveAutomation(this.store, input, existing);
    this.changed();
    return automation;
  }
  serviceCredentialFingerprint(value: string): string {
    return this.store.secretFingerprint('service-account-credential', value);
  }
  readServiceCredentialForBot(
    accountId: string,
    expectedRevision: number,
    botId: string,
    roomId: string,
  ) {
    return readServiceCredentialForBot(this.store, accountId, expectedRevision, botId, roomId);
  }
  saveServiceAccount(
    input: ServiceAccountInput,
    expected?: { id: string; revision: number },
  ): ServiceAccount {
    const account = saveServiceAccount(
      this.store,
      { ...input, ...(expected ? { expectedRevision: expected.revision } : {}) },
      expected?.id,
    );
    this.changed();
    return account;
  }
  validateTarget(roomId: string, botId: string) {
    const room = assertRoomWritable(this.store, roomId);
    const bot = required<Bot>(this.store, 'bots', botId);
    if (room.archived) problem('Restore this room before starting a task.', 409);
    if (!bot.enabled || !room.botIds.includes(botId))
      problem('Choose an enabled bot that belongs to this room.', 400);
    return { room, bot };
  }
  roomWorkspacePath(roomId: string): string {
    const room = required<Room>(this.store, 'rooms', roomId);
    return resolve(room.workspacePath || this.store.settings().workspacePath);
  }
  private assertSchedulingTarget(taskId: string): Task {
    if (this.maintenance) problem('Agent Loom is updating. Please wait for it to restart.', 503);
    if (this.closing) problem('The server is shutting down.', 503);
    const task = required<Task>(this.store, 'tasks', taskId);
    if (!ACTIVE.has(task.status)) problem('Only active tasks can receive temporary priority.', 409);
    const { room } = this.validateTarget(task.roomId, task.botId);
    if (room.paused) problem('Resume this room before changing task priority.', 409);
    if (task.workspacePath && resolve(task.workspacePath) !== this.roomWorkspacePath(task.roomId))
      problem('The task belongs to a different workspace. Review it before continuing.', 409);
    this.work.assertTask(task.id);
    return task;
  }
  getTaskScheduling(taskId: string) {
    return this.scheduling.get(taskId);
  }
  consumeTaskPriority(taskId: string, grantId: string): boolean {
    // The durable decrement must finish before the runtime dispatches. Do not
    // recursively pump the runtime from this admission callback.
    return this.scheduling.consume(taskId, grantId);
  }
  requestTaskPriority(taskId: string, input: PriorityRequest) {
    const result = this.scheduling.request(taskId, input, 'bot');
    this.runtime?.refreshScheduling?.();
    return result;
  }
  prioritizeTask(taskId: string, input: { reason?: string } = {}) {
    const result = this.scheduling.request(
      taskId,
      { reason: input.reason ?? 'The owner requested temporary priority.' },
      'owner',
    );
    this.runtime?.refreshScheduling?.();
    return result;
  }
  revokeTaskPriority(taskId: string) {
    const result = this.scheduling.revoke(taskId);
    this.runtime?.refreshScheduling?.();
    return result;
  }
  pinLegacyWorkspaces(roomId?: string): void {
    const fallback = resolve(this.store.settings().workspacePath);
    const rooms = new Map(this.store.list<Room>('rooms').map((room) => [room.id, room]));
    for (const task of this.store.list<Task>('tasks')) {
      if (task.workspacePath || (roomId && task.roomId !== roomId)) continue;
      const room = rooms.get(task.roomId);
      if (room?.deletion) continue;
      this.store.patch<Task>('tasks', task.id, {
        workspacePath: resolve(room?.workspacePath || fallback),
      });
    }
  }
  enqueueTask = (input: NewTask): Task => {
    if (this.maintenance) problem('Agent Loom is updating. Please wait for it to restart.', 503);
    if (this.closing) problem('The server is shutting down.', 503);
    if (this.store.list<Task>('tasks').filter((t) => ACTIVE.has(t.status)).length >= 200)
      problem('The task queue is full. Stop queued work before adding more.', 429);
    this.validateTarget(input.roomId, input.botId);
    if (input.inputImageIds !== undefined) {
      const ids = input.inputImageIds;
      const roomImageIds = new Set(
        this.store
          .list<Message>('messages')
          .filter((message) => message.roomId === input.roomId)
          .flatMap((message) => message.attachments?.map((image) => image.id) ?? []),
      );
      if (
        !Array.isArray(ids) ||
        ids.length > IMAGE_INPUT_LIMITS.maxImages ||
        new Set(ids).size !== ids.length ||
        ids.some((imageId) => !/^img_[a-f0-9]{64}$/.test(imageId) || !roomImageIds.has(imageId))
      )
        problem('Task input images must be valid image attachments from this room.');
      for (const imageId of ids) {
        const image = this.store.get<GeneratedImage>('images', imageId);
        if (image && imageWithStorage(this.store, image).storage?.deletedAt)
          problem(
            'This image was cleaned up. Attach the original again to use it in a new task.',
            410,
          );
      }
    }
    this.pinLegacyWorkspaces(input.roomId);
    const settings = this.store.settings();
    if (!settings.demoMode && (!settings.model.baseUrl || !settings.model.modelId))
      problem('Connect a model in Settings, or enable the clearly labelled demo.', 409);
    const parent = input.parentTaskId
      ? required<Task>(this.store, 'tasks', input.parentTaskId)
      : undefined;
    const workIdentity = this.work.assertAdmission(input, parent);
    const taskId = id('task');
    let rootTaskId = taskId,
      depth = 0;
    let workspacePath = this.roomWorkspacePath(input.roomId);
    if (input.parentTaskId) {
      const parent = required<Task>(this.store, 'tasks', input.parentTaskId);
      if (parent.roomId !== input.roomId) problem('Bot handoffs must stay in the same room.');
      rootTaskId = parent.rootTaskId;
      depth = parent.depth + 1;
      workspacePath = parent.workspacePath ?? workspacePath;
      const handoffs = this.store
        .list<Task>('tasks')
        .filter(
          (t) => t.rootTaskId === rootTaskId && t.id !== rootTaskId && t.kind !== 'learning',
        ).length;
      if (
        input.kind !== 'learning' &&
        settings.maxHandoffs !== null &&
        (handoffs >= settings.maxHandoffs || depth > settings.maxHandoffs)
      )
        problem(
          'This conversation reached its handoff limit. Send a new message to continue.',
          409,
        );
    }
    const held =
      input.kind === 'learning'
        ? undefined
        : this.waitingForContext(input.roomId, input.botId, workspacePath);
    const task: Task = {
      id: taskId,
      roomId: input.roomId,
      botId: input.botId,
      prompt: input.prompt,
      ...(input.inputImageIds?.length ? { inputImageIds: [...input.inputImageIds] } : {}),
      ...(input.notificationReply ? { notificationReply: input.notificationReply } : {}),
      workspacePath,
      ...(held
        ? { status: 'failed', contextHold: 'waiting', error: held.error }
        : { status: 'queued' }),
      parentTaskId: input.parentTaskId,
      rootTaskId,
      depth,
      kind: input.kind ?? 'chat',
      ...workIdentity,
      output: '',
      createdAt: now(),
      updatedAt: now(),
      inputTokens: 0,
      outputTokens: 0,
    };
    this.store.put('tasks', task);
    if (held) this.contextHeldTasks.add(task.id);
    this.changed();
    if (!held) this.startPersisted(task);
    return task;
  };
  private startPersisted(task: Task) {
    queueMicrotask(() => {
      if (
        this.closing ||
        this.store.get<Task>('tasks', task.id)?.status !== 'queued' ||
        this.store.get<Room>('rooms', task.roomId)?.deletion
      )
        return;
      try {
        this.runtime?.start(task);
      } catch (error) {
        this.updateTask(task.id, {
          status: 'failed',
          error: error instanceof Error ? error.message : 'Could not start the task.',
        });
      }
    });
  }
  pauseRoom(roomId: string): Room {
    const room = assertRoomWritable(this.store, roomId);
    const updated = this.store.patch<Room>('rooms', room.id, { paused: true, updatedAt: now() });
    this.runtime?.setRoomPaused?.(room.id, true);
    this.changed();
    return updated;
  }
  resumeRoom(roomId: string): Room {
    if (this.maintenance) problem('Agent Loom is updating. Please wait for it to restart.', 503);
    if (this.closing) problem('The server is shutting down.', 503);
    const room = assertRoomWritable(this.store, roomId);
    if (room.archived) problem('Unarchive this room before resuming its work.', 409);
    const updated = this.store.patch<Room>('rooms', room.id, { paused: false, updatedAt: now() });
    this.runtime?.setRoomPaused?.(room.id, false);
    this.changed();
    return updated;
  }
  async stopRoomForDeletion(roomId: string, knownTaskIds: string[] = []): Promise<void> {
    const tasks = this.store.list<Task>('tasks').filter((task) => task.roomId === roomId);
    const ownedIds = new Set(tasks.map((task) => task.id));
    const taskIds = new Set([
      ...knownTaskIds.filter((taskId) => ownedIds.has(taskId)),
      ...tasks.filter((task) => ACTIVE.has(task.status)).map((task) => task.id),
    ]);
    for (const task of tasks)
      if (task.status === 'queued')
        this.updateTask(task.id, { status: 'stopped', completedAt: now() });
    for (const approval of this.store.list<Approval>('approvals')) {
      if (approval.roomId !== roomId || approval.status !== 'pending') continue;
      const finish = this.pending.get(approval.id);
      if (finish) finish(null);
      else
        this.store.patch<Approval>('approvals', approval.id, {
          status: 'cancelled',
          decidedAt: now(),
        });
    }
    if (this.runtime?.stopRoom) await this.runtime.stopRoom(roomId);
    else {
      const outcomes = await Promise.allSettled(
        [...taskIds].map((taskId) => this.runtime?.stop(taskId)),
      );
      const failed = outcomes.find((outcome) => outcome.status === 'rejected');
      if (failed?.status === 'rejected') throw failed.reason;
    }
    for (const task of tasks) {
      this.browser?.releaseTask(task.id);
      const current = this.store.get<Task>('tasks', task.id);
      if (current && ACTIVE.has(current.status))
        this.updateTask(task.id, { status: 'stopped', completedAt: now() });
    }
  }
  async stop(taskId: string, requestedContext?: TaskStopContext): Promise<Task> {
    const task = required<Task>(this.store, 'tasks', taskId);
    const context = preferTaskStopContext(
      task.stopContext,
      requestedContext ?? {
        reason: 'owner_stop',
        actorType: 'owner',
        workId: task.workId,
        at: now(),
      },
    );
    if (!ACTIVE.has(task.status)) {
      if (
        task.status === 'failed' &&
        task.modelRecovery === 'waiting' &&
        context.reason === 'owner_stop'
      ) {
        this.standaloneRetries.delete(task.id);
        this.updateTask(task.id, {
          status: 'stopped',
          stopContext: context,
          modelRecovery: undefined,
          retryableModelFailure: undefined,
          error: taskInterruptionMessage(context.reason),
        });
      }
      // Update preparation briefly settles a paused task as stopped before
      // restoring its held queue. A deliberate stop must cancel that recovery
      // even if the Pi execution has already finished its cleanup.
      if (this.maintenance && task.status === 'stopped') await this.runtime?.stop(taskId, context);
      return required(this.store, 'tasks', taskId);
    }
    // Record cancellation before yielding: enqueueTask's admission microtask
    // may not have reached runtime.stop's pending queue yet. Started jobs keep
    // their normal abort path so partial output and operation results survive.
    this.updateTask(taskId, {
      stopContext: context,
      ...(task.status === 'queued'
        ? {
            status: 'stopped',
            error: taskInterruptionMessage(context.reason, true),
            completedAt: now(),
          }
        : {}),
    });
    await this.runtime?.stop(taskId, context);
    for (const approval of this.store.list<Approval>('approvals'))
      if (approval.taskId === taskId && approval.status === 'pending')
        this.pending.get(approval.id)?.(null);
    const current = required<Task>(this.store, 'tasks', taskId);
    if (ACTIVE.has(current.status))
      this.updateTask(taskId, {
        status: 'stopped',
        stopContext: current.stopContext ?? context,
        error: taskInterruptionMessage((current.stopContext ?? context).reason),
        completedAt: now(),
      });
    return required(this.store, 'tasks', taskId);
  }
  archiveTasks(input: { roomId: string; taskIds: string[]; archived: boolean }): Task[] {
    if (this.maintenance) problem('Agent Loom is updating. Please wait for it to restart.', 503);
    if (this.closing) problem('The server is shutting down.', 503);
    required<Room>(this.store, 'rooms', input.roomId);
    const taskIds = new Set(input.taskIds);
    const tasks = [...taskIds].map((taskId) => required<Task>(this.store, 'tasks', taskId));
    for (const task of tasks) {
      if (task.roomId !== input.roomId) problem('Tasks must belong to the selected room.', 409);
      if (!['completed', 'failed', 'stopped', 'interrupted'].includes(task.status))
        problem('Only finished tasks can be moved to or from history.', 409);
    }
    if (
      input.archived &&
      this.store
        .list<Approval>('approvals')
        .some((approval) => taskIds.has(approval.taskId) && approval.status === 'pending')
    )
      problem('Resolve pending approvals before moving these tasks to history.', 409);
    const stamp = now();
    let changed = false;
    let updated: Task[];
    this.store.db.exec('BEGIN IMMEDIATE');
    try {
      updated = tasks.map((task) => {
        if (
          input.archived
            ? task.archivedAt && task.archiveReason === undefined && task.keepVisible === undefined
            : !task.archivedAt && task.archiveReason === undefined && task.keepVisible === true
        )
          return task;
        changed = true;
        // Do not use updateTask: changing the execution time can make a reviewed
        // historical failure block its work again on the next server restart.
        return this.store.patch<Task>('tasks', task.id, {
          archivedAt: input.archived ? (task.archivedAt ?? stamp) : undefined,
          archiveReason: undefined,
          keepVisible: input.archived ? undefined : true,
        });
      });
      this.store.db.exec('COMMIT');
    } catch (error) {
      this.store.db.exec('ROLLBACK');
      throw error;
    }
    if (changed) this.changed();
    return updated;
  }
  resume(taskId: string): Task {
    if (this.maintenance) problem('Agent Loom is updating. Please wait for it to restart.', 503);
    if (this.closing) problem('The server is shutting down.', 503);
    this.pinLegacyWorkspaces();
    const task = required<Task>(this.store, 'tasks', taskId);
    let resumed: Task;
    this.store.db.exec('BEGIN IMMEDIATE');
    try {
      resumed = this.requeueTask(task);
      this.store.db.exec('COMMIT');
    } catch (error) {
      this.store.db.exec('ROLLBACK');
      throw error;
    }
    this.taskHistoryDirty = true;
    this.changed();
    this.startPersisted(resumed);
    return resumed;
  }

  previewWorkResume(workIds: string[]) {
    const { byWork } = readWorkResumeState(
      this.store,
      workIds,
      ACTIVE,
      this.interruptedOperations,
      true,
    );
    return Array.from(byWork.values()).flatMap((state) => state.evidence ?? []);
  }

  resumeWorkItems(items: WorkResumeItem[]): WorkResumeResult[] {
    if (this.maintenance) problem('Agent Loom is updating. Please wait for it to restart.', 503);
    if (this.closing) problem('The server is shutting down.', 503);
    const state = readWorkResumeState(
      this.store,
      items.map((item) => item.workId),
      ACTIVE,
      this.interruptedOperations,
    );
    const results: WorkResumeResult[] = [];
    for (const item of items) {
      const { workId } = item;
      let queued: Task[];
      this.store.db.exec('BEGIN IMMEDIATE');
      try {
        const tasks = this.work.resumeSelected(item, state.byWork.get(workId)!);
        queued = tasks.map((task, index) =>
          this.requeueTask(task, undefined, state.activeCount + index),
        );
        this.store.db.exec('COMMIT');
      } catch (error) {
        this.store.db.exec('ROLLBACK');
        const { statusCode, message } = error as Error & { statusCode?: number };
        results.push({
          workId,
          queuedTaskIds: [],
          error:
            statusCode && statusCode >= 400 && statusCode < 500
              ? message
              : 'This work could not be resumed.',
        });
        continue;
      }
      // Runtime admission is a microtask. No rolled-back task can reach it.
      state.activeCount += queued.length;
      for (const task of queued) this.startPersisted(task);
      results.push({ workId, queuedTaskIds: queued.map((task) => task.id) });
    }
    if (results.some((result) => !result.error)) {
      this.taskHistoryDirty = true;
      this.changed();
    }
    return results;
  }

  private requeueTask(
    task: Task,
    automaticRetryAttempts?: number,
    activeCount = this.store.list<Task>('tasks').filter((t) => ACTIVE.has(t.status)).length,
  ): Task {
    if (!['stopped', 'interrupted', 'failed'].includes(task.status))
      problem('Only stopped, interrupted, or failed tasks can be resumed.', 409);
    if (activeCount >= 200)
      problem('The task queue is full. Stop queued work before resuming.', 429);
    this.validateTarget(task.roomId, task.botId);
    if (task.contextWorkId) this.work.assertAdmission(task, undefined, task.id);
    if (task.workId) {
      const work = required<WorkItem>(this.store, 'workItems', task.workId);
      if (work.status !== 'active')
        problem('Review and resume this task’s work item before resuming the task.', 409);
      // Task state is still stopped here; admission validates work scope without
      // treating this explicit owner recovery as another autonomous occurrence.
      this.work.assertAdmission({ ...task, kind: task.kind }, undefined, task.id);
    }
    if (resolve(task.workspacePath!) !== this.roomWorkspacePath(task.roomId))
      problem(
        'This task was started in a different workspace folder. Restore the room’s original folder to resume it, or send a new message to work in the new folder.',
        409,
      );
    const settings = this.store.settings();
    if (!settings.demoMode && (!settings.model.modelId || !settings.model.baseUrl))
      problem('Connect a model before resuming.', 409);
    const resumed = this.store.patch<Task>('tasks', task.id, {
      status: 'queued',
      error: undefined,
      stopContext: undefined,
      automaticRetryAttempts,
      correctedEmptyReply:
        automaticRetryAttempts === undefined ? undefined : task.correctedEmptyReply,
      modelRecovery: automaticRetryAttempts && task.modelRecovery ? 'retrying' : undefined,
      retryableModelFailure: undefined,
      contextHold: undefined,
      completedAt: undefined,
      archivedAt: undefined,
      archiveReason: undefined,
      keepVisible: undefined,
      updatedAt: now(),
    });
    this.work.clearIndependentFailure(task);
    return resumed;
  }

  tickWork(): void {
    if (this.closing || this.maintenance) return;
    if (this.runtime) {
      this.retryBlockedWork();
      this.retryStandaloneChats();
      this.resumeReleasedContextTasks();
    }
    this.work.tick();
  }

  private resumeReleasedContextTasks(): void {
    for (const id of this.contextHeldTasks) {
      const task = this.getTask(id);
      if (!task || task.status !== 'failed' || !task.contextHold) {
        this.contextHeldTasks.delete(id);
        continue;
      }
      if (task.contextHold !== 'ready' || task.archivedAt || task.stopContext) continue;
      const room = this.getRoom(task.roomId);
      if (!room || room.paused || room.archived || room.deletion) continue;
      if (this.waitingForContext(task.roomId, task.botId, task.workspacePath)) continue;
      const work = task.workId ? this.store.get<WorkItem>('workItems', task.workId) : undefined;
      if (task.workId && work?.status !== 'active') continue;
      const related = work
        ? this.store.list<Task>('tasks').filter((candidate) => candidate.workId === work.id)
        : [task];
      if (!automaticTaskRecoveryAllowed(this.store, work, new Set(related.map((item) => item.id))))
        continue;
      let resumed: Task;
      try {
        resumed = this.requeueTask(task, task.automaticRetryAttempts);
      } catch (error) {
        const status = (error as { statusCode?: number }).statusCode;
        if (status === 400 || status === 404 || status === 409 || status === 429) continue;
        throw error;
      }
      this.contextHeldTasks.delete(id);
      this.taskHistoryDirty = true;
      this.changed();
      this.startPersisted(resumed);
    }
  }

  private notifyModelFailure(task: Task) {
    const ja = /[ぁ-んァ-ヶ一-龯]/u.test(task.prompt);
    this.notify({
      roomId: task.roomId,
      taskId: task.id,
      title:
        task.modelRecovery === 'review'
          ? ja
            ? '自動復旧を保留しました'
            : 'Automatic retry held for review'
          : ja
            ? '自動復旧できませんでした'
            : 'Automatic retries exhausted',
      body: ja
        ? '実行履歴と操作結果を確認してから再開してください。'
        : 'Check the execution history and operation results before resuming.',
    });
  }

  private retryStandaloneChats(): void {
    for (const id of this.standaloneRetries) {
      const task = this.getTask(id);
      if (
        !task ||
        task.workId ||
        task.status !== 'failed' ||
        !task.retryableModelFailure ||
        task.kind !== 'chat' ||
        task.parentTaskId ||
        task.contextWorkId ||
        task.contextHold ||
        task.stopContext ||
        task.archivedAt ||
        task.modelRecovery !== 'waiting'
      ) {
        this.standaloneRetries.delete(id);
        continue;
      }
      const attempts = task.automaticRetryAttempts ?? 0;
      const delay = RETRY_DELAYS_MS[attempts];
      const room = this.getRoom(task.roomId);
      if (
        !room ||
        room.deletion ||
        room.archived ||
        room.paused ||
        delay === undefined ||
        Date.parse(task.updatedAt) + delay > Date.now()
      )
        continue;
      const hold = () => {
        this.standaloneRetries.delete(id);
        this.notifyModelFailure(this.store.patch<Task>('tasks', id, { modelRecovery: 'review' }));
      };
      // A newer conversation can supersede this request. Never silently revive it.
      if (
        !this.canRetryModel(id) ||
        this.store
          .list<Task>('tasks')
          .some(
            (t) =>
              t.id !== id &&
              t.roomId === task.roomId &&
              t.botId === task.botId &&
              t.kind !== 'learning' &&
              (t.createdAt >= task.createdAt || ACTIVE.has(t.status)),
          )
      ) {
        hold();
        continue;
      }
      let resumed: Task;
      try {
        resumed = this.requeueTask(task, attempts + 1);
      } catch (error) {
        const code = (error as { statusCode?: number }).statusCode;
        if (code === 429) continue;
        if (code === 400 || code === 404 || code === 409) {
          hold();
          continue;
        }
        throw error;
      }
      this.standaloneRetries.delete(id);
      this.recordRetry(resumed);
      this.taskHistoryDirty = true;
      this.changed();
      this.startPersisted(resumed);
    }
  }

  private recordRetry(task: Task): void {
    const extra = task.correctedEmptyReply ? 1 : 0;
    this.addActivity({
      roomId: task.roomId,
      botId: task.botId,
      taskId: task.id,
      kind: 'status',
      title: 'Task queued for automatic retry',
      detail: `Automatic retry ${(task.automaticRetryAttempts ?? 0) + extra} of ${2 + extra}. Continuing the same task with its saved conversation and operation records.`,
      status: 'success',
    });
  }

  private retryBlockedWork(): void {
    const works = this.store.list<WorkItem>('workItems');
    for (const { work, tasks } of dueWorkTaskRetries(this.store, works, Date.now())) {
      let queued: Task[];
      this.store.db.exec('BEGIN IMMEDIATE');
      try {
        if (work.status === 'blocked') this.work.activateForAutomaticRetry(work);
        queued = tasks.map((task) => {
          const held = this.waitingForContext(task.roomId, task.botId, task.workspacePath);
          const resumed = this.requeueTask(
            task,
            held ? task.automaticRetryAttempts : (task.automaticRetryAttempts ?? 0) + 1,
          );
          return held
            ? this.store.patch<Task>('tasks', resumed.id, {
                status: 'failed',
                contextHold: 'waiting',
                error: held.error,
              })
            : resumed;
        });
        this.store.db.exec('COMMIT');
      } catch (error) {
        this.store.db.exec('ROLLBACK');
        const status = (error as { statusCode?: number }).statusCode;
        if (status === 400 || status === 404 || status === 409 || status === 429) continue;
        throw error;
      }

      this.taskHistoryDirty = true;
      for (const task of queued) {
        if (task.contextHold) {
          this.contextHeldTasks.add(task.id);
          continue;
        }
        this.recordRetry(task);
        this.startPersisted(task);
      }
      this.changed();
    }
  }

  proposeSkill(input: SkillInput, actor?: LearningActor): Skill {
    const skill = this.learning.proposeSkill(input, actor);
    this.changed();
    return skill;
  }
  updateSkill(key: string, patch: SkillPatch, baseVersion: number, actor?: LearningActor): Skill {
    const skill = this.learning.updateSkill(key, patch, baseVersion, actor);
    this.changed();
    return skill;
  }
  restoreSkill(key: string, version: number, baseVersion: number): Skill {
    const skill = this.learning.restoreSkill(key, version, baseVersion);
    this.changed();
    return skill;
  }
  saveMemory(input: MemoryInput, actor?: LearningActor): Memory {
    const memory = this.learning.saveMemory(input, actor);
    this.changed();
    return memory;
  }
  updateMemory(
    key: string,
    patch: MemoryPatch,
    baseVersion: number,
    actor?: LearningActor,
  ): Memory {
    const memory = this.learning.updateMemory(key, patch, baseVersion, actor);
    this.changed();
    return memory;
  }
  restoreMemory(key: string, version: number, baseVersion: number): Memory {
    const memory = this.learning.restoreMemory(key, version, baseVersion);
    this.changed();
    return memory;
  }
  mergeMemories(input: MemoryMergeInput, actor?: LearningActor): Memory {
    const memory = this.learning.mergeMemories(input, actor);
    this.changed();
    return memory;
  }
  notify = (input: NotificationInput): Notification => {
    const notification = saveNotification(this.store, input);
    this.changed();
    return notification;
  };
  replyToNotification(notificationId: string, input: unknown): Promise<NotificationReplyResult> {
    return replyToNotification(this, notificationId, input);
  }
  useSkill(skillId: string) {
    const skill = required<Skill>(this.store, 'skills', skillId);
    this.store.patch<Skill>('skills', skillId, { useCount: skill.useCount + 1 });
    this.changed();
  }
  getOperation(key: string) {
    return this.store.get<OperationRecord>('operations', key);
  }
  saveOperation(operation: OperationRecord) {
    required<Task>(this.store, 'tasks', operation.taskId);
    // Later started/failed/completed writes must not erase an independently
    // recorded unknown delivery or its explicit owner-review acknowledgment.
    const uncertainty = this.getOperation(operation.key)?.uncertainty ?? operation.uncertainty;
    this.store.put('operations', {
      ...operation,
      ...(uncertainty ? { uncertainty } : {}),
      id: operation.key,
    });
    this.interruptedOperations.delete(operation.key);
    if (
      operation.status !== 'started' &&
      this.store.get<Task>('tasks', operation.taskId)?.stopContext?.decisionId
    ) {
      queueMicrotask(() => {
        const task = this.store.get<Task>('tasks', operation.taskId);
        if (
          task?.stopContext?.decisionId &&
          ACTIVE.has(task.status) &&
          !runningOperation(this.store, task.id)
        )
          void this.stop(task.id, task.stopContext).catch(this.changed);
      });
    }
    this.taskHistoryDirty = true;
    this.changed();
  }
  assertWorkTask(taskId: string, allowFinalResponse = false) {
    assertRoomWritable(this.store, required<Task>(this.store, 'tasks', taskId).roomId);
    this.work.assertTask(taskId, allowFinalResponse);
  }
  listWakeups(taskId: string, workId?: string, options?: WakeupListOptions) {
    return this.work.list(taskId, workId, options);
  }
  getWakeupMutationTarget(taskId: string, input: WakeupInput) {
    return this.work.mutationTarget(taskId, input);
  }
  manageWakeup(taskId: string, input: WakeupInput) {
    const result = this.work.manageWakeup(taskId, input);
    this.runtime?.refreshScheduling?.();
    return result;
  }
  manageWork(taskId: string, input: WorkInput) {
    return this.work.manageWork(taskId, input);
  }
  createWork(taskId: string, input: CreateWorkInput) {
    return this.work.createWork(taskId, input);
  }
  readWorkPlan(taskId: string, workId: string, page?: number) {
    return this.plans.read(workId, page, taskId);
  }
  readWorkTrial(taskId: string, workId: string, trialId: string, page?: number) {
    return this.plans.readTrial(taskId, workId, trialId, page);
  }
  editWorkPlan(taskId: string, workId: string, input: WorkPlanEdit) {
    const result = this.plans.edit(workId, input, taskId);
    this.runtime?.refreshScheduling?.();
    return result;
  }
  workPlanContext(taskId: string) {
    return this.plans.context(taskId);
  }
  recordUncertainWorkMail(taskId: string, operationKey: string, draftId: string) {
    this.work.recordUncertainMail(taskId, operationKey, draftId);
  }
  async shutdown(reason: RuntimeShutdownReason = 'server_shutdown') {
    this.closing = true;
    this.stopObservingStore();
    this.snapshotChanges.clear();
    if (this.snapshotTimer) clearTimeout(this.snapshotTimer);
    await this.runtime?.shutdown(reason);
    // enqueueTask persists before its runtime-admission microtask. Closing can
    // win that race, so settle work the runtime has not observed yet as well.
    for (const task of this.store.list<Task>('tasks'))
      if (task.status === 'queued' && this.store.get<Room>('rooms', task.roomId)?.paused !== true)
        this.updateTask(task.id, {
          status: 'interrupted',
          error: taskInterruptionMessage(reason, true),
          completedAt: now(),
        });
    for (const finish of [...this.pending.values()]) finish(null);
    this.events.removeAllListeners();
  }
}
