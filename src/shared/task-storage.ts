export interface TaskStoragePolicy {
  autoCompress: boolean;
  compressAfterDays: number;
  autoDelete: boolean;
  deleteAfterDays: number;
}

export const DEFAULT_TASK_STORAGE_POLICY: Readonly<TaskStoragePolicy> = {
  autoCompress: true,
  compressAfterDays: 30,
  autoDelete: false,
  deleteAfterDays: 90,
};

export function isTaskStoragePolicy(value: unknown): value is TaskStoragePolicy {
  if (!value || typeof value !== 'object') return false;
  const policy = value as Partial<TaskStoragePolicy>;
  return typeof policy.autoCompress === 'boolean' && typeof policy.autoDelete === 'boolean' &&
    Number.isSafeInteger(policy.compressAfterDays) &&
    Number.isSafeInteger(policy.deleteAfterDays) &&
    policy.compressAfterDays! >= 1 && policy.compressAfterDays! <= 3650 &&
    policy.deleteAfterDays! >= policy.compressAfterDays! && policy.deleteAfterDays! <= 3650;
}

export type TaskStorageBlock = 'unfinished' | 'protected' | 'pinned_room' | 'related' | 'pending' | 'work' | 'recent' | 'viewing' | 'unverified' | 'expired';

export interface TaskStorageItem {
  messageId: string;
  taskId?: string;
  roomId: string;
  completedAt?: string;
  units: number;
  protected: boolean;
  compressedAt?: string;
  expiredAt?: string;
  canCompress: boolean;
  canDelete: boolean;
  block?: TaskStorageBlock;
}

export interface TaskStoragePage {
  policy: TaskStoragePolicy;
  items: TaskStorageItem[];
  nextCursor: number | null;
}

export interface TaskStorageResult {
  changed: number;
  skipped: number;
  savedBytes: number;
}
