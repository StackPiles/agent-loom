import { createHash } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import type { Activity } from '../shared/types.js';
import type { Store } from './store.js';

export const ACTIVITY_DETAIL_KIND = 'activityDetails';
export const ACTIVITY_PREVIEW_UNITS = 512;
export const ACTIVITY_DETAIL_LIMIT = 64 * 1024;

export type StoredActivity = Activity & { detailStorage?: 'separate' };

interface DetailRecord {
  id: string;
  version: 1;
  roomId: string;
  taskId: string;
  botId: string;
  length: number;
  sha256: string;
  text?: string;
  gzip?: string;
  compressedAt?: string;
}

type Reader = Pick<Store, 'getRaw'>;
const invalid = () => new Error('Activity detail storage is missing, inconsistent or damaged.');
const digest = (text: string) => createHash('sha256').update(text, 'utf16le').digest('hex');

function prefix(text: string): string {
  let value = text.slice(0, ACTIVITY_PREVIEW_UNITS);
  if (value.length < text.length && /[\uD800-\uDBFF]$/.test(value)) value = value.slice(0, -1);
  return value;
}

export function canSeparateActivity(activity: Activity): boolean {
  return activity.kind === 'tool' && activity.status === 'success' &&
    typeof activity.detail === 'string' && activity.detail.length > ACTIVITY_PREVIEW_UNITS &&
    activity.detail.length <= ACTIVITY_DETAIL_LIMIT &&
    typeof activity.roomId === 'string' && typeof activity.taskId === 'string' &&
    typeof activity.botId === 'string';
}

export function prepareActivityStorage(activity: Activity): { activity: StoredActivity; detail?: DetailRecord } {
  const { detailLength: _length, ...canonical } = activity;
  if (!canSeparateActivity(canonical)) return { activity: canonical };
  const detail: DetailRecord = {
    id: activity.id, version: 1, roomId: activity.roomId, taskId: activity.taskId,
    botId: activity.botId, length: activity.detail.length,
    sha256: digest(activity.detail), text: activity.detail,
  };
  return {
    activity: { ...canonical, detail: prefix(activity.detail), detailLength: detail.length, detailStorage: 'separate' },
    detail,
  };
}

function readDetail(reader: Reader, activity: StoredActivity): { record: DetailRecord; text: string } {
  const record = reader.getRaw<DetailRecord>(ACTIVITY_DETAIL_KIND, activity.id);
  if (!record || record.id !== activity.id || record.version !== 1 ||
      record.roomId !== activity.roomId || record.taskId !== activity.taskId || record.botId !== activity.botId ||
      activity.kind !== 'tool' || activity.status !== 'success' ||
      !Number.isSafeInteger(record.length) || record.length <= ACTIVITY_PREVIEW_UNITS ||
      record.length > ACTIVITY_DETAIL_LIMIT || record.length !== activity.detailLength)
    throw invalid();
  let text: string;
  if (typeof record.text === 'string' && record.gzip === undefined && record.compressedAt === undefined) {
    text = record.text;
  } else if (record.text === undefined && typeof record.gzip === 'string' &&
      typeof record.compressedAt === 'string' && Number.isFinite(Date.parse(record.compressedAt))) {
    if (record.gzip.length > ACTIVITY_DETAIL_LIMIT * 4) throw invalid();
    try {
      const encoded = Buffer.from(record.gzip, 'base64');
      if (encoded.toString('base64') !== record.gzip) throw invalid();
      const raw = gunzipSync(encoded, { maxOutputLength: record.length * 2 });
      if (raw.length !== record.length * 2) throw invalid();
      text = raw.toString('utf16le');
    } catch { throw invalid(); }
  } else throw invalid();
  if (text.length !== record.length || record.sha256 !== digest(text) || activity.detail !== prefix(text))
    throw invalid();
  return { record, text };
}

/** Restore the existing Store.get/list contract for runtime and older clients. */
export function hydrateActivity(reader: Reader, activity: StoredActivity): Activity {
  if (activity.detailStorage === undefined) return activity;
  if (activity.detailStorage !== 'separate') throw invalid();
  const { detailStorage: _storage, detailLength: _length, ...canonical } = activity;
  return { ...canonical, detail: readDetail(reader, activity).text };
}

/** No private payload reads on the browser's initial snapshot path. */
export function projectActivityPreview(activity: StoredActivity): Activity {
  const { detailStorage, detailLength: _length, ...canonical } = activity;
  if (detailStorage === 'separate')
    return { ...canonical, detailLength: activity.detailLength };
  if (activity.kind === 'tool' && activity.status === 'success' &&
      typeof activity.detail === 'string' && activity.detail.length > ACTIVITY_PREVIEW_UNITS)
    return { ...canonical, detail: prefix(activity.detail), detailLength: activity.detail.length };
  return canonical;
}

/** The caller checks the completed task, age and protection policy. */
export function compressActivityDetail(store: Store, id: string, at: string): { changed: boolean; savedBytes: number } {
  const activity = store.getRaw<StoredActivity>('activities', id);
  if (!activity || activity.detailStorage !== 'separate' || !Number.isFinite(Date.parse(at)))
    return { changed: false, savedBytes: 0 };
  const { record, text } = readDetail(store, activity);
  if (record.gzip !== undefined) return { changed: false, savedBytes: 0 };
  const { text: _text, ...fields } = record;
  const replacement: DetailRecord = {
    ...fields, gzip: gzipSync(Buffer.from(text, 'utf16le'), { level: 3 }).toString('base64'), compressedAt: at,
  };
  const savedBytes = Buffer.byteLength(JSON.stringify(record)) - Buffer.byteLength(JSON.stringify(replacement));
  if (savedBytes <= 0) return { changed: false, savedBytes: 0 };
  store.db.exec('SAVEPOINT activity_detail_compression');
  try {
    store.put(ACTIVITY_DETAIL_KIND, replacement);
    if (readDetail(store, activity).text !== text) throw invalid();
    store.db.exec('RELEASE SAVEPOINT activity_detail_compression');
    return { changed: true, savedBytes };
  } catch (error) {
    store.db.exec('ROLLBACK TO SAVEPOINT activity_detail_compression');
    store.db.exec('RELEASE SAVEPOINT activity_detail_compression');
    throw error;
  }
}

/** Dependency scanners must inspect decoded text, not compressed bytes. */
export function readActivityDependencyText(reader: Reader, id: string): string {
  const activity = reader.getRaw<StoredActivity>('activities', id);
  if (!activity || activity.detailStorage !== 'separate') throw invalid();
  return readDetail(reader, activity).text;
}

export function validateActivityArchiveRecord(reader: Reader, kind: string, id: string): void {
  if (kind !== 'activities' && kind !== ACTIVITY_DETAIL_KIND) return;
  const activity = reader.getRaw<StoredActivity>('activities', id);
  const record = reader.getRaw<DetailRecord>(ACTIVITY_DETAIL_KIND, id);
  if (record || activity?.detailStorage !== undefined) {
    if (!activity || activity.detailStorage !== 'separate' || !record) throw invalid();
    readDetail(reader, activity);
  }
}
