import type { MailAccount } from './mail-accounts.js';
import type { ServiceAccount } from './service-accounts.js';
import type { AutomationSchedule } from './schedules.js';
import type { HandoffLimit } from './handoffs.js';
import type { AutonomousWakeupPolicy, Wakeup, WakeupOccurrence, WorkItem } from './work.js';
import type { TaskScheduling, TaskSchedulingInfo } from './scheduling.js';
import type { TaskInput } from './task-inputs.js';
import type { TaskStopContext } from './task-interruption.js';
import type { ImageRetentionState } from './image-storage.js';

export type { AutomationSchedule } from './schedules.js';
export type { AutonomousWakeupPolicy, Wakeup, WorkItem, WorkCheckpoint } from './work.js';
export type { TaskInput, TaskInputMode, TaskInputStatus, TaskInputResult } from './task-inputs.js';
export type {
  SchedulingGrant,
  TaskScheduling,
  TaskSchedulingInfo,
  TaskSchedulingSnapshot,
} from './scheduling.js';

export type TaskStatus =
  | 'queued'
  | 'running'
  | 'waiting_model'
  | 'waiting_tool'
  | 'awaiting_approval'
  | 'stopped'
  | 'interrupted'
  | 'failed'
  | 'completed';
export type Permission = 'allow' | 'auto' | 'ask' | 'deny';
export type ReasoningEffort =
  'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';
export interface ImageSettings {
  enabled: boolean;
  /** Bot image tool policy; missing values inherit the workspace network policy. */
  permission?: 'inherit' | 'allow' | 'ask' | 'deny';
  baseUrl: string;
  modelId: string;
  apiKeyConfigured: boolean;
  size: string;
  /** Null or omitted keeps the image server's sampling-step default. */
  steps?: number | null;
  /** Provider-specific transport used only when an explicit step count is set. */
  stepsParameter?: 'sd_cpp_extra_args' | 'steps' | 'num_inference_steps' | 'sample_steps';
  responseFormat: 'auto' | 'b64_json';
  timeoutSeconds: number;
  shareInferenceSlot: boolean;
  /** Raw raster size, shared by generation, uploads, viewing and edit inputs. */
  maxImageMiB?: number;
  /** Combined input bytes per message/edit request and per conversation task execution. */
  maxTotalMiB?: number;
}
export interface InferenceSettings {
  maxConcurrentRequests: number;
}
export interface BrowserSettings {
  enabled: boolean;
  mode: 'existing' | 'dedicated';
  permission: Permission;
  includeScreenshotsInModel: boolean;
  maxConcurrentBrowsers?: number;
  uploadMaxFiles?: number;
  uploadMaxFileMiB?: number;
  uploadMaxTotalMiB?: number;
  uploadStorageMiB?: number;
}
export interface BotBrowserSettings {
  /** Missing means a dedicated profile for this bot in each room. Shared is explicit. */
  mode: 'dedicated' | 'shared' | 'disabled';
}
export interface BrowserTab {
  pageId: number;
  url: string;
  title?: string;
  protected?: boolean;
}
export interface BrowserStatus {
  state: 'disconnected' | 'connecting' | 'connected' | 'error';
  mode: BrowserSettings['mode'];
  platform: string;
  busy: boolean;
  tabs: BrowserTab[];
  error?: string;
  /** Chrome can remain open while its operation connection is being recovered. */
  recovering?: boolean;
  waiting?: boolean;
  botMode?: BotBrowserSettings['mode'];
  pool?: { active: number; limit: number; waiting: number };
}
/** Exactly one source: an image attached in the current room or a workspace-relative file. */
export interface ImageSource {
  imageId?: string;
  path?: string;
}
/** The immutable input identity used for one image operation; never contains image bytes. */
export interface ImageInputReceipt extends ImageSource {
  role: 'source' | 'reference' | 'mask';
  sha256: string;
}
export interface GeneratedImage {
  id: string;
  type: 'image';
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
  filename: string;
  byteLength: number;
  prompt: string;
  model: string;
  createdAt: string;
  /** Older generated images and browser captures omit this field. */
  source?: 'generated' | 'uploaded';
  operation?: 'generate' | 'edit';
  inputImages?: ImageInputReceipt[];
  /** SHA-256 of the exact stored bytes; added when the original is verified. */
  contentHash?: string;
  /** Managed-storage projection; the separate retention record is authoritative. */
  storage?: ImageRetentionState;
}
export interface AvatarGeneration {
  id: string;
  status: 'queued' | 'generating' | 'completed' | 'failed' | 'cancelled' | 'interrupted';
  prompt: string;
  image?: GeneratedImage;
  error?: string;
  createdAt: string;
  updatedAt: string;
}
export interface QueueState {
  active: number;
  waiting: number;
  capacity?: number;
  modelWaiting?: number;
  sessionWaiting?: number;
  scheduling?: TaskSchedulingInfo[];
  waitingTasks?: Array<{
    taskId: string;
    reason: 'inference' | 'room' | 'session' | 'worker' | 'memory' | 'paused';
  }>;
}
export interface ModelSettings {
  baseUrl: string;
  modelId: string;
  apiKeyConfigured: boolean;
  contextWindow: number;
  maxOutputTokens: number;
  temperature: number;
  /** Explicit image-input capability/consent; older settings inherit the screenshot opt-in. */
  imageInput?: boolean;
  /** Dispatch to first meaningful output; Loom's own queue waiting is excluded. */
  responseTimeoutSeconds?: number;
  /** Maximum silence between meaningful output events once generation has begun. */
  idleTimeoutSeconds?: number;
  reasoningMode?: 'server' | 'openai';
  reasoningEffort?: ReasoningEffort;
}
export interface Settings {
  model: ModelSettings;
  images?: ImageSettings;
  inference?: InferenceSettings;
  browser?: BrowserSettings;
  demoMode: boolean;
  autoLearn: boolean;
  maxHandoffs: HandoffLimit;
  workspacePath: string;
  autoApproveAll?: boolean;
  permissions: { shell: Permission; fileWrite: Permission; network: Permission };
  search: { provider: 'none' | 'searxng' | 'brave'; baseUrl: string; apiKeyConfigured: boolean };
}
export interface Bot {
  id: string;
  name: string;
  handle: string;
  role: string;
  systemPrompt: string;
  color: string;
  avatar: string;
  enabled: boolean;
  browser?: BotBrowserSettings;
  createdAt: string;
}
export interface Room {
  id: string;
  name: string;
  description: string;
  workspacePath?: string;
  parallelResponses?: boolean;
  autonomousWakeups?: AutonomousWakeupPolicy;
  /** Let started tasks finish, holding new work until the owner resumes the room. */
  paused?: boolean;
  /** Permanent deletion closes admission until cleanup succeeds, including after restart. */
  deletion?: { status: 'deleting' | 'failed'; startedAt: string; error?: string };
  botIds: string[];
  pinned: boolean;
  archived: boolean;
  createdAt: string;
  updatedAt: string;
}
export interface Message {
  id: string;
  roomId: string;
  authorType: 'user' | 'bot' | 'system';
  authorId: string;
  body: string;
  taskId?: string;
  /** Explicit owner input addressed to this task, rather than a new task. */
  taskInputId?: string;
  status: 'complete' | 'streaming' | 'error';
  createdAt: string;
  targetBotIds?: string[];
  /** An explicit bot-to-owner post, still visible in the shared room. */
  targetUser?: boolean;
  /** The original notice quoted by an explicit owner reply. */
  notificationReply?: NotificationReplyContext;
  reasoning?: string;
  /** Canonical marker: full display text lives in private ordered storage. */
  reasoningStorage?: 'chunks';
  /** Public projection only: length of the retained full text, not the preview. */
  reasoningLength?: number;
  /** Canonical SQLite ordering, exposed only by the paged browser projection. */
  historyPosition?: { createdAt: string; rowid: number };
  /** Display-only reasoning was intentionally removed by the retention policy. */
  reasoningExpiredAt?: string;
  reasoningStatus?: 'streaming' | 'complete' | 'interrupted';
  reasoningTruncated?: boolean;
  attachments?: GeneratedImage[];
}
export interface HistoryRunRef {
  id: string;
  createdAt?: string;
}

export interface RoomHistoryWindow {
  ids: string[];
  total: number;
}

export interface BrowserHistory {
  /** Protocol 5: active-task logs and the latest room activity only. Older logs use the run history API. */
  scopedActivities?: true;
  /** Exact task-level presence of saved activity records; absent on older projections. */
  activityTasks?: Record<string, true>;
  rooms: Record<string, RoomHistoryWindow>;
  /** Compact output identities preserve run attribution even outside the loaded pages. */
  taskRuns: Record<string, HistoryRunRef[]>;
  /** Client-only cache of explicitly requested older messages. */
  loaded?: Record<string, string[]>;
}

export interface BrowserHistoryPatch {
  activityTasks?: Record<string, true | null>;
  replaceActivityTasks?: boolean;
  rooms: Record<string, RoomHistoryWindow | null>;
  taskRuns: Record<string, HistoryRunRef[] | null>;
  replace?: boolean;
}

export interface RoomHistoryPage {
  /** Oldest to newest, in canonical storage order. */
  messages: Message[];
  hasMore: boolean;
  nextBefore: string | null;
}
export interface SavedTaskOutput {
  taskId: string;
  roomId: string;
  output: string;
}

export interface RunActivityPage {
  taskId: string;
  roomId: string;
  messageId?: string;
  activities: Activity[];
  nextBefore: string | null;
}

export interface ReasoningPage {
  offset: number;
  nextOffset: number;
  totalLength: number;
  text: string;
  truncated: boolean;
  hasMore: boolean;
}

export interface Task {
  id: string;
  roomId: string;
  botId: string;
  prompt: string;
  /** Owner-attached images fixed when this task is created, scoped to the same room. */
  inputImageIds?: string[];
  workspacePath?: string;
  status: TaskStatus;
  parentTaskId?: string;
  rootTaskId: string;
  depth: number;
  kind: 'chat' | 'automation' | 'learning';
  /** Durable work identity survives scheduled wake-ups and bot handoffs. */
  workId?: string;
  /** An automation's read-only reference, independent of work membership. */
  contextWorkId?: string;
  /** Work-wide guidance version captured by the server for this reference. */
  contextPolicyVersion?: number;
  /** One business occurrence, including its one-time continuations. */
  workRunId?: string;
  wakeupId?: string;
  /** Server-captured policy at admission, inherited by handoffs. */
  workPolicy?: { guidance: number; wakeupId?: string; reservation: number };
  output: string;
  /** Browser-only projection: the complete saved output is fetched on demand. */
  browserOutputLength?: number;
  error?: string;
  /** Structured, server-recorded stop cause. Absent on legacy stop messages. */
  stopContext?: TaskStopContext;
  /** Automatic recoveries already admitted for this task. */
  automaticRetryAttempts?: number;
  /** One in-session correction per run, including its delayed recoveries. */
  correctedEmptyReply?: true;
  modelRecovery?: 'waiting' | 'retrying' | 'review' | 'exhausted';
  /** A failed model request had a recognized transient cause. */
  retryableModelFailure?: true;
  /** Parked with its saved conversation until that conversation fits again. */
  contextHold?: 'waiting' | 'ready';
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  completedAt?: string;
  /** Display history; separate from execution state and timestamps. */
  archivedAt?: string;
  /** Present only when a closed work item made this task safe to file automatically. */
  archiveReason?: 'work_completed' | 'work_cancelled';
  /** An explicit restore keeps this task visible across automatic cleanup and restarts. */
  keepVisible?: boolean;
  /** Owner protection for display reasoning; independent of task history visibility. */
  keepReasoning?: boolean;
  inputTokens: number;
  outputTokens: number;
  /** Instructions actually read by this task, retained across pause and recovery. */
  skillUses?: SkillUse[];
  /** Persisted separately from the owner's request, including after recovery. */
  notificationReply?: NotificationReplyContext;
  /** Temporary work-level priority, including its durable consumption/cooldown. */
  scheduling?: TaskScheduling;
}
export interface Activity {
  id: string;
  roomId: string;
  botId: string;
  taskId: string;
  messageId?: string;
  kind: 'status' | 'tool' | 'approval' | 'learning' | 'error' | 'progress';
  approvalRule?: string;
  title: string;
  detail: string;
  /** Present only when the browser received a bounded tool-detail preview. */
  detailLength?: number;
  /** Public history projection only: stable SQLite ordering, independent of the record clock. */
  historyStoredAt?: string;
  status: 'running' | 'success' | 'error' | 'pending';
  createdAt: string;
}
export interface Approval {
  id: string;
  taskId: string;
  roomId: string;
  botId: string;
  toolName: string;
  summary: string;
  target: string;
  args: Record<string, unknown>;
  status: 'pending' | 'approved' | 'denied' | 'cancelled';
  createdAt: string;
  decidedAt?: string;
  /** A new owner instruction withdrew this unissued operation; it was not denied. */
  cancellationReason?: 'superseded';
}
export type LearningActor = { kind: 'user' } | { kind: 'bot'; botId: string; roomId: string };
export interface SkillUse {
  id: string;
  version: number;
  name: string;
  description: string;
  content: string;
  botId: string | null;
  roomId: string | null;
  readAt: string;
}
export interface SkillRevision {
  version: number;
  content: string;
  description: string;
  createdAt: string;
  reason: string;
  /** Optional only for revisions created before autonomous learning. */
  name?: string;
  botId?: string | null;
  roomId?: string | null;
  status?: Skill['status'];
  locked?: boolean;
  actor?: LearningActor;
  sourceTaskId?: string;
  evidence?: string;
}
export interface Skill {
  id: string;
  name: string;
  description: string;
  content: string;
  botId: string | null;
  status: 'candidate' | 'active' | 'archived';
  version: number;
  revisions: SkillRevision[];
  sourceTaskId?: string;
  evidence: string;
  useCount: number;
  createdAt: string;
  updatedAt: string;
  /** null/missing means all rooms in the selected bot/team scope. */
  roomId?: string | null;
  /** Prevent bot edits; owners can still edit and restore. */
  locked?: boolean;
  autoActivated?: boolean;
}
export interface MemoryRevision {
  version: number;
  content: string;
  createdAt: string;
  reason: string;
  botId?: string | null;
  roomId?: string | null;
  status?: 'active' | 'archived';
  locked?: boolean;
  actor?: LearningActor;
  sourceTaskId?: string;
  evidence?: string;
  mergedFrom?: Array<{ id: string; version: number }>;
}
export interface Memory {
  id: string;
  botId: string | null;
  content: string;
  sourceTaskId?: string;
  createdAt: string;
  updatedAt: string;
  /** Optional on records created before memory revision history existed. */
  version?: number;
  status?: 'active' | 'archived';
  roomId?: string | null;
  locked?: boolean;
  evidence?: string;
  revisions?: MemoryRevision[];
}
export interface Automation {
  id: string;
  /** Optional owner-selected source of current work guidance and lessons. */
  contextWorkId?: string;
  name: string;
  kind: 'interval' | 'schedule' | 'url_watch' | 'webhook' | 'imap';
  enabled: boolean;
  roomId: string;
  botId: string;
  prompt: string;
  intervalMinutes: number;
  sourceUrl: string;
  schedule?: AutomationSchedule;
  /** One-time schedule admission/expiry, not the eventual bot task's outcome. */
  scheduleStatus?: 'fired' | 'missed';
  /** External account connection; inline IMAP remains readable for older records. */
  mailAccountId?: string;
  imap?: {
    host: string;
    port: number;
    secure: boolean;
    user: string;
    mailbox: string;
    passwordConfigured: boolean;
  };
  nextRunAt?: string;
  lastRunAt?: string;
  lastError?: string;
  createdAt: string;
}
export type NotificationSender =
  { kind: 'bot'; botId: string; name: string; handle: string } | { kind: 'system' };
export interface NotificationReplyContext {
  notificationId: string;
  roomId: string;
  botId: string;
  senderName: string;
  senderHandle: string;
  title: string;
  body: string;
  createdAt: string;
  messageId?: string;
  taskId?: string;
}
export interface Notification {
  id: string;
  workProposalId?: string;
  workProposalStatus?: 'pending' | 'accepted' | 'declined';
  title: string;
  body: string;
  roomId?: string;
  taskId?: string;
  /** A saved identity snapshot; absent on notifications from older versions. */
  sender?: NotificationSender;
  messageId?: string;
  read: boolean;
  createdAt: string;
}
export type NotificationInput = Pick<Notification, 'title' | 'body'> &
  Partial<Pick<Notification, 'roomId' | 'taskId' | 'messageId'>> & {
    /** Internal capability: the runtime supplies its actual task's bot. */
    senderBotId?: string;
  };
export interface NotificationReplyResult {
  message: Message;
  tasks: Task[];
  notification: Notification;
  duplicate: boolean;
}
export interface Snapshot {
  browserHistory?: BrowserHistory;
  version: string;
  settings: Settings;
  bots: Bot[];
  rooms: Room[];
  messages: Message[];
  tasks: Task[];
  /** Absent on older snapshots. Pending entries survive explicit task recovery. */
  taskInputs?: TaskInput[];
  activities: Activity[];
  approvals: Approval[];
  skills: Skill[];
  memories: Memory[];
  automations: Automation[];
  workItems?: WorkItem[];
  wakeups?: Wakeup[];
  wakeupOccurrences?: WakeupOccurrence[];
  /** Optional on older snapshots; current servers always return these collections. */
  mailAccounts?: MailAccount[];
  serviceAccounts?: ServiceAccount[];
  notifications: Notification[];
  queue: QueueState;
}
export interface ServerEvent {
  id: number;
  type:
    | 'snapshot'
    | 'state_patch'
    | 'message_delta'
    | 'message_reasoning_delta'
    | 'message_updated'
    | 'heartbeat';
  data:
    | Snapshot
    | SnapshotPatch
    | { messageId: string; delta: string; truncated?: boolean }
    | { messageId: string; patch: Partial<Message> }
    | null;
}

export type SnapshotCollection = {
  [Key in keyof Snapshot]-?: NonNullable<Snapshot[Key]> extends unknown[] ? Key : never;
}[keyof Snapshot];

/** Protocol 2 patches replace individual public records; missing collections are unchanged. */
export interface SnapshotPatch {
  browserHistory?: BrowserHistoryPatch;
  settings?: Settings;
  queue: QueueState;
  collections: {
    [Key in SnapshotCollection]?: {
      upsert: NonNullable<Snapshot[Key]>;
      removed: string[];
      /** Canonical predecessor per upsert, based on storage order, not record.createdAt. */
      after?: Record<string, string | null>;
    };
  };
}

export interface FolderPickerStatus {
  available: boolean;
  platform: string;
  reason?: 'remote' | 'headless' | 'unsupported' | 'disabled';
  message?: string;
}

export interface PromptGenerationRequest {
  name: string;
  role: string;
  instructions: string;
  currentPrompt?: string;
  locale: 'ja' | 'en';
}
export interface PromptGeneration {
  id: string;
  status: 'queued' | 'generating' | 'completed' | 'failed' | 'cancelled' | 'interrupted';
  request: PromptGenerationRequest;
  output: string;
  error?: string;
  createdAt: string;
  updatedAt: string;
}
