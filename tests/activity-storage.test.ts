import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Activity } from '../src/shared/types.js';
import { Store } from '../src/server/store.js';
import {
  ACTIVITY_DETAIL_KIND, compressActivityDetail, projectActivityPreview,
  readActivityDependencyText, validateActivityArchiveRecord, type StoredActivity,
} from '../src/server/activity-storage.js';

test('successful tool detail is separated and compressed without changing canonical evidence', () => {
  const root = mkdtempSync(join(tmpdir(), 'loom-activity-detail-'));
  const store = new Store(root);
  try {
    store.seed();
    const activity: Activity = {
      id: 'long_tool', roomId: 'room_lounge', botId: 'bot_aster', taskId: 'task_example',
      kind: 'tool', title: 'Tool result', status: 'success',
      detail: 'x'.repeat(511) + '😀' + ' 完了'.repeat(3000), createdAt: '2026-01-01T00:00:00.000Z',
    };
    store.put('activities', activity);
    const raw = store.getRaw<StoredActivity>('activities', activity.id)!;
    assert.equal(raw.detailStorage, 'separate');
    assert.equal(raw.detailLength, activity.detail.length);
    assert.ok(raw.detail.length <= 512);
    assert.equal(projectActivityPreview(raw).detail, raw.detail);
    assert.deepEqual(store.get<Activity>('activities', activity.id), activity);
    assert.deepEqual(store.list<Activity>('activities').find(item => item.id === activity.id), activity);
    assert.equal(compressActivityDetail(store, activity.id, '2026-12-09T00:00:00.000Z').changed, true);
    assert.deepEqual(store.get<Activity>('activities', activity.id), activity);
    assert.equal(readActivityDependencyText(store, activity.id), activity.detail);
    validateActivityArchiveRecord(store, 'activities', activity.id);
    validateActivityArchiveRecord(store, ACTIVITY_DETAIL_KIND, activity.id);
    const record = store.getRaw<{ id: string; gzip: string }>(ACTIVITY_DETAIL_KIND, activity.id)!;
    assert.ok(record.gzip);
    store.put(ACTIVITY_DETAIL_KIND, { ...record, gzip: 'corrupt' });
    assert.throws(() => store.get<Activity>('activities', activity.id), /damaged/);
    store.put(ACTIVITY_DETAIL_KIND, record);
    store.patch<Activity>('activities', activity.id, { status: 'error', detail: 'full error evidence' });
    assert.equal(store.getRaw(ACTIVITY_DETAIL_KIND, activity.id), undefined);
    assert.equal(store.get<Activity>('activities', activity.id)?.detail, 'full error evidence');
    store.put('activities', activity);
    store.remove('activities', activity.id);
    assert.equal(store.getRaw(ACTIVITY_DETAIL_KIND, activity.id), undefined);
    assert.equal(store.get('activities', activity.id), undefined);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
