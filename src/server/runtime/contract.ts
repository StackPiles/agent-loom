import type {
  Activity,
  Approval,
  Automation,
  Bot,
  Memory,
  Message,
  Notification,
  NotificationInput,
  QueueState,
  Room,
  Settings,
  Skill,
  Snapshot,
  Task,
} from '../../shared/types.js';
import type { BrowserManager } from '../browser-manager.js';
import type { AutomationInput, AutomationExpectation } from '../automations.js';
import type { MailService } from '../mail-accounts.js';
import type {
  ServiceAccount,
  ServiceAccountCredential,
  ServiceAccountInput,
} from '../../shared/service-accounts.js';
import type {
  LearningActor,
  MemoryInput,
  MemoryMergeInput,
  MemoryPatch,
  SkillInput,
  SkillPatch,
} from '../../shared/learning.js';
import type { RuntimeShutdownReason, TaskStopContext } from '../../shared/task-interruption.js';
import type { WakeupListing, WakeupListOptions, WorkItem, Wakeup } from '../../shared/work.js';
import type { WakeupInput, WorkInput, CreateWorkInput } from '../work.js';
import type {
  WorkPlanDetail,
  WorkPlanEdit,
  WorkTrial,
  WorkProposal,
} from '../../shared/work-plans.js';
import type { TaskSchedulingSnapshot } from '../../shared/scheduling.js';
import type { InferencePurpose } from './scheduling.js';
import type { ImageInputBudget } from './image-budget.js';
import type { TaskInputControl } from './task-inputs.js';
import type { ImageUseReason } from '../../shared/image-storage.js';

export type { RuntimeShutdownReason } from '../../shared/task-interruption.js';

export type NewTask = Pick<Task, 'roomId' | 'botId' | 'prompt'> &
  Partial<
    Pick<
      Task,
      | 'parentTaskId'
      | 'rootTaskId'
      | 'depth'
      | 'kind'
      | 'notificationReply'
      | 'workId'
      | 'contextWorkId'
      | 'workRunId'
      | 'wakeupId'
      | 'inputImageIds'
    >
  >;
export interface OperationRecord {
  key: string;
  taskId: string;
  toolName: string;
  args: Record<string, unknown>;
  status: 'started' | 'completed' | 'failed';
  result?: string;
  /** Server-verified ambiguous delivery; only explicit owner review acknowledges it. */
  uncertainty?: { kind: 'mail'; draftId: string; reviewedAt?: string };
  updatedAt: string;
}
export interface RuntimeSecrets {
  modelApiKey?: string;
  searchApiKey?: string;
  imageApiKey?: string;
}
/** Internal lifecycle context, never accepted from owner or model task inputs. */
export type TaskUpdateCause = 'update_checkpoint';
/** Metadata and complete recent messages needed for model context, never UI page state. */
export type RuntimeConversation = Pick<Snapshot, 'bots' | 'tasks' | 'messages'>;
export type RuntimeStartupState = Pick<Snapshot, 'settings' | 'rooms' | 'tasks'>;

export interface RuntimeHost {
  dataDir: string;
  browser?: BrowserManager;
  mail?: Pick<
    MailService,
    | 'list'
    | 'get'
    | 'listMessages'
    | 'readMessage'
    | 'listDrafts'
    | 'getDraft'
    | 'saveDraft'
    | 'sendDraft'
  >;
  getSnapshot(previewOnly?: boolean): Snapshot;
  /** Current point reads for operation guards; never hydrate unrelated conversation history. */
  getSettings?(): Settings;
  getBot?(id: string): Bot | undefined;
  getRoom?(id: string): Room | undefined;
  getTask?(id: string): Task | undefined;
  /** Only queued tasks are needed for startup recovery. */
  getRuntimeStartupState?(): RuntimeStartupState;
  listPendingApprovalTaskIds?(): string[];
  readConversationContext?(task: Task, limit: number, excludeTaskId?: string): RuntimeConversation;
  releaseContextHold?(taskId: string): void;
  canRetryModel?(taskId: string): boolean;
  getTaskInputs?(): NonNullable<Snapshot['taskInputs']>;
  /** Public service projection only; credentials remain behind readServiceCredentialForBot. */
  getServiceAccount?(id: string): ServiceAccount | undefined;
  getSecrets(): RuntimeSecrets;
  /** Record successful explicit image use; never called for automatic history hydration. */
  touchManagedImage?(imageId: string, reason: ImageUseReason): void;
  updateTask(id: string, patch: Partial<Task>, cause?: TaskUpdateCause): void;
  addMessage(message: Omit<Message, 'id' | 'createdAt'>): Message;
  appendMessage(id: string, delta: string): void;
  /** Hosts without chunk storage retain their legacy bounded display contract. */
  readonly reasoningStorageLimit?: number;
  /** Persist and publish provider-reported reasoning, separately from answer text. */
  appendReasoning(id: string, delta: string): void;
  updateMessage(id: string, patch: Partial<Message>): void;
  addActivity(activity: Omit<Activity, 'id' | 'createdAt'>): Activity;
  updateActivity(id: string, patch: Partial<Activity>): void;
  requestApproval(
    approval: Omit<Approval, 'id' | 'createdAt' | 'status'>,
    signal: AbortSignal,
  ): Promise<boolean>;
  /** Mark only instructions included in an actually issued conversational request. */
  markTaskInputsDelivered?(taskId: string, inputIds: string[], reason?: string): void;
  enqueueTask(task: NewTask): Task;
  getTaskScheduling?(taskId: string): TaskSchedulingSnapshot;
  /** Atomically spend one admitted priority request from the current shared grant. */
  consumeTaskPriority?(taskId: string, grantId: string): boolean;
  requestTaskPriority?(
    taskId: string,
    input: { reason: string; deadlineAt?: string },
  ): TaskSchedulingSnapshot;
  assertWorkTask?(taskId: string, allowFinalResponse?: boolean): void;
  listWakeups?(taskId: string, workId?: string, options?: WakeupListOptions): WakeupListing;
  getWakeupMutationTarget?(
    taskId: string,
    input: WakeupInput,
  ): { id: string; revision: number } | undefined;
  manageWakeup?(taskId: string, input: WakeupInput): { work: WorkItem; wakeup: Wakeup };
  manageWork?(taskId: string, input: WorkInput): Promise<WorkItem>;
  createWork?(taskId: string, input: CreateWorkInput): WorkItem;
  readWorkPlan?(taskId: string, workId: string, page?: number): WorkPlanDetail;
  readWorkTrial?(
    taskId: string,
    workId: string,
    trialId: string,
    page?: number,
  ): { trial: WorkTrial; entryCount: number; nextPage: number | null };
  editWorkPlan?(
    taskId: string,
    workId: string,
    input: WorkPlanEdit,
  ): { work: WorkItem; trial?: WorkTrial; proposal?: WorkProposal; reviewScheduled?: boolean };
  workPlanContext?(taskId: string): unknown;
  /** Report a saved unknown mail outcome; never accepts model-provided authority. */
  recordUncertainWorkMail?(taskId: string, operationKey: string, draftId: string): void;
  /** Only explicit owner-approved room automation mutations use this capability. */
  saveAutomation?(input: AutomationInput, expected?: AutomationExpectation): Automation;
  saveServiceAccount?(
    input: ServiceAccountInput,
    expected?: { id: string; revision: number },
  ): ServiceAccount;
  /** Stable keyed identity for a write-only service credential; never its plaintext. */
  serviceCredentialFingerprint?(value: string): string;
  /** Server-only input for a bound browser fill; never return this value to the model. */
  readServiceCredentialForBot?(
    accountId: string,
    expectedRevision: number,
    botId: string,
    roomId: string,
  ): ServiceAccountCredential;
  proposeSkill(skill: SkillInput, actor?: LearningActor): Skill;
  saveMemory(memory: MemoryInput, actor?: LearningActor): Memory;
  updateSkill?(id: string, patch: SkillPatch, baseVersion: number, actor?: LearningActor): Skill;
  updateMemory?(id: string, patch: MemoryPatch, baseVersion: number, actor?: LearningActor): Memory;
  mergeMemories?(input: MemoryMergeInput, actor?: LearningActor): Memory;
  notify(notification: NotificationInput): Notification;
  useSkill(id: string): void;
  getOperation(key: string): OperationRecord | undefined;
  saveOperation(operation: OperationRecord): void;
  changed(): void;
}
export interface Runtime {
  start(task: Task): void;
  /** Wake a live task after its owner instruction has been committed. */
  notifyTaskInput?(taskId: string): void;
  stop(taskId: string, context?: TaskStopContext): Promise<void>;
  /** Drain only this room, including terminal tasks still finishing their cleanup. */
  stopRoom?(roomId: string): Promise<void>;
  shutdown(reason?: RuntimeShutdownReason): Promise<void>;
  queueState(): QueueState;
  configureInference?(): void;
  /** Re-evaluate waiting work after a grant or durable work identity changes. */
  refreshScheduling?(): void;
  /** Let the current action finish, then hold subsequent actions until room resume. */
  setRoomPaused?(roomId: string, paused: boolean): void;
  /** True only for a live task parked between actions in its still-paused room. */
  isTaskSuspended?(taskId: string): boolean;
  /** Under application maintenance, save paused work for explicit room resume after an update. */
  prepareForUpdate?(): Promise<void>;
  /** Reserve the same request capacity for explicit application generation jobs. */
  acquireInference?(signal: AbortSignal): Promise<() => void>;
}
export interface ToolContext {
  host: RuntimeHost;
  toolResultReferences?: import('./tool-result-references.js').ToolResultReferences;
  task: Task;
  settings: Settings;
  signal: AbortSignal;
  operationKeys: Set<string>;
  /** Shared by user attachments, explicit image reads, and immediate screenshots. */
  imageInputBudget?: ImageInputBudget;
  /** Owner instructions share this task's session, operation history and budgets. */
  taskInputs?: TaskInputControl;
  /** Abortable boundary before the next tool/model action, including worker readmission. */
  waitForRoom?: (signal: AbortSignal) => Promise<void>;
  /** Cancels only capacity waits on pause; never attach this signal to an active action. */
  roomPauseSignal?: () => AbortSignal;
  /** Share the runtime's configured request capacity with an image-model tool. */
  acquireInference?: (signal: AbortSignal, purpose?: InferencePurpose) => Promise<() => void>;
  /** Resource waits lend their worker through onWait; release and checkpoint before retrying admission. */
  acquireCapacity?: (
    signal: AbortSignal,
    acquire: (signal: AbortSignal, onWait: () => void) => Promise<() => void>,
  ) => Promise<() => void>;
}
