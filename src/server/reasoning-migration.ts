import type { Message, Room } from '../shared/types.js';
import { LEGACY_REASONING_LIMIT, migrateMessageReasoning } from './reasoning-storage.js';
import { canSeparateActivity, type StoredActivity } from './activity-storage.js';
import { recordMemoryDiagnostic } from './memory-diagnostics.js';
import type { Store } from './store.js';

export interface MigrationBatch {
  cursor: number;
  scanned: number;
  migrated: number;
  skipped: number;
  failed: number;
  done: boolean;
}

export function reasoningMigrationHighWater(store: Store): number {
  return Number((store.db.prepare('SELECT COALESCE(MAX(rowid),0) AS end FROM objects').get() as { end: number }).end);
}

/** Scans a fixed rowid range in storage order. No all-history JS allocation. */
export function migrateLegacyReasoningBatch(
  store: Store,
  cursor: number,
  end: number,
  limit = 64,
): MigrationBatch {
  if (!Number.isSafeInteger(cursor) || !Number.isSafeInteger(end) || cursor < 0 || end < cursor ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > 256)
    throw new RangeError('Invalid reasoning migration batch.');
  const rows = store.db.prepare('SELECT rowid AS position,kind,id FROM objects WHERE rowid>? AND rowid<=? ORDER BY rowid LIMIT ?')
    .all(cursor, end, limit) as { position: number; kind: string; id: string }[];
  const result: MigrationBatch = { cursor, scanned: 0, migrated: 0, skipped: 0, failed: 0, done: false };
  let units = 0;
  for (const row of rows) {
    const message = row.kind === 'messages' ? store.get<Message>('messages', row.id) : undefined;
    if (message && message.reasoningStorage !== 'chunks' && (message.reasoning !== undefined || message.reasoningTruncated)) {
      const length = message.reasoning?.length ?? 0;
      if (units && units + length > 256 * 1024) break;
      const room = store.get<Room>('rooms', message.roomId);
      if (!room || room.deletion || message.status === 'streaming' || length > LEGACY_REASONING_LIMIT) {
        result.skipped++;
      } else {
        units += length;
        try {
          if (migrateMessageReasoning(store, row.id)) result.migrated++;
        } catch {
          // Retain the original; do not log user text or repeatedly retry in this pass.
          result.failed++;
        }
      }
    }
    if (row.kind === 'activities') {
      const activity = store.getRaw<StoredActivity>('activities', row.id);
      if (activity && activity.detailStorage === undefined && canSeparateActivity(activity)) {
        if (units && units + activity.detail.length > 256 * 1024) break;
        const room = store.get<Room>('rooms', activity.roomId);
        if (!room || room.deletion) result.skipped++;
        else {
          units += activity.detail.length;
          try {
            store.put('activities', activity);
            result.migrated++;
          } catch { result.failed++; }
        }
      }
    }
    result.cursor = row.position;
    result.scanned++;
  }
  result.done = result.cursor >= end || (result.scanned === rows.length && rows.length < limit);
  return result;
}

export function createReasoningMigration(options: {
  store: Store;
  isPaused: () => boolean;
  changed: () => void;
}) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let started = false;
  let stopped = false;
  let cursor = 0;
  let end: number | undefined;
  const schedule = (delay: number) => {
    timer = setTimeout(tick, delay);
    timer.unref();
  };
  function tick() {
    timer = undefined;
    if (stopped) return;
    if (options.isPaused()) return schedule(1000);
    try {
      end ??= reasoningMigrationHighWater(options.store);
      const result = migrateLegacyReasoningBatch(options.store, cursor, end);
      cursor = result.cursor;
      if (result.migrated) options.changed();
      recordMemoryDiagnostic('reasoning.migration', { scanned: result.scanned, migrated: result.migrated, skipped: result.skipped, failed: result.failed }, { capacityEvent: result.failed > 0 });
      if (!result.done) schedule(250);
    } catch {
      // A database-level failure must not crash the application or loop forever.
      // A later clean start retries the idempotent migration.
      recordMemoryDiagnostic('reasoning.migration', { failed: 1 }, { capacityEvent: true });
    }
  }
  return {
    start() {
      if (started || stopped) return;
      started = true;
      schedule(1000);
    },
    shutdown() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = undefined;
    },
  };
}
