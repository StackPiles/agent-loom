import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { inspectHistory, benchmarkHistory } from '../scripts/history-profile.mjs';

test('offline history profile counts UTF-8 bytes without returning record content', () => {
  const root = mkdtempSync(join(tmpdir(), 'loom-history-profile-test-'));
  const secret = 'private test text 日本語';
  try {
    assert.throws(() => inspectHistory(root));
    const db = new DatabaseSync(join(root, 'loom.sqlite'));
    try {
      db.exec(
        'CREATE TABLE objects(kind TEXT,id TEXT,data TEXT); CREATE TABLE events(data TEXT); CREATE TABLE dedup(key TEXT);',
      );
      const insert = db.prepare('INSERT INTO objects VALUES(?,?,?)');
      insert.run('messages', 'private-message-id', JSON.stringify({ body: secret, reasoning: '検討' }));
      insert.run('messages', 'another-id', JSON.stringify({ body: 'x' }));
      insert.run('tasks', 'task', JSON.stringify({ prompt: secret, output: '' }));
      db.prepare('INSERT INTO events VALUES(?)').run(JSON.stringify({ value: secret }));
      db.prepare('INSERT INTO dedup VALUES(?)').run(secret);
    } finally {
      db.close();
    }
    mkdirSync(join(root, 'sessions', 'assets'), { recursive: true });
    writeFileSync(join(root, 'sessions', 'sample.jsonl'), '12345');
    writeFileSync(join(root, 'sessions', 'sample.history-v1-123.bak'), '1234567');
    writeFileSync(join(root, 'sessions', 'assets', 'private.bin'), '123');
    const report = inspectHistory(root);
    assert.equal(report.collections.find((row) => row.kind === 'messages').records, 2);
    assert.equal(report.fields.find((row) => row.kind === 'messages' && row.field === 'body').utf8Bytes, Buffer.byteLength(secret) + 1);
    assert.equal(report.fields.find((row) => row.field === 'reasoning').utf8Bytes, Buffer.byteLength('検討'));
    assert.equal(report.fields.find((row) => row.field === 'reasoning').records, 1);
    assert.equal(report.events.records, 1);
    assert.equal(report.dedupRecords, 1);
    assert.equal(report.directories.sessions.bytes, 15);
    assert.equal(report.directories.sessions.byKind.liveTranscripts.bytes, 5);
    assert.equal(report.directories.sessions.byKind.historyBackups.bytes, 7);
    assert.equal(report.directories.sessions.byKind.imageAssets.bytes, 3);
    assert.ok(!JSON.stringify(report).includes(secret));
    assert.ok(!JSON.stringify(report).includes('private-message-id'));
    assert.ok(!JSON.stringify(report).includes('private.bin'));
    const verify = new DatabaseSync(join(root, 'loom.sqlite'), { readOnly: true });
    try {
      assert.equal(verify.prepare('SELECT COUNT(*) AS n FROM objects').get().n, 3);
    } finally {
      verify.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('synthetic baseline exercises the real Store, Controller and client event reducer', async () => {
  await assert.rejects(benchmarkHistory(3), /even integer/);
  const report = await benchmarkHistory(20);
  assert.equal(report.mode, 'application-history');
  assert.deepEqual(report.fixture, {
    historicalMessages: 20, tasks: 10, activities: 20, rooms: 10, liveMessages: 1,
  });
  assert.ok(report.snapshotBytes > 0);
  assert.equal(report.browser.messageCount, 21);
  assert.ok(report.browser.snapshotBytes > 0);
  for (const metric of [
    report.snapshotRead, report.snapshotEncode, report.snapshotDecode,
    report.clientReducer, report.serverAppend, report.roomSelectionProxy,
  ]) {
    assert.ok(metric.samples > 0);
    assert.ok(Number.isFinite(metric.medianMs) && metric.medianMs >= 0);
    assert.ok(Number.isFinite(metric.p95Ms) && metric.p95Ms >= metric.medianMs);
  }
});
