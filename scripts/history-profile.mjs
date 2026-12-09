import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync, statSync, lstatSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';

const KiB = 1024;
const MiB = KiB * KiB;
const stamp = '2026-01-01T00:00:00.000Z';
const round = (number) => Math.round(number * 100) / 100;

function timed(samples, action) {
  const durations = [];
  for (let index = 0; index < samples; index++) {
    const start = performance.now();
    action(index);
    durations.push(performance.now() - start);
  }
  durations.sort((a, b) => a - b);
  return {
    samples,
    medianMs: round(durations[Math.floor(samples / 2)]),
    p95Ms: round(durations[Math.ceil(samples * 0.95) - 1]),
  };
}

function memory() {
  const { rss, heapUsed, external } = process.memoryUsage();
  return { rssMiB: round(rss / MiB), heapUsedMiB: round(heapUsed / MiB), externalMiB: round(external / MiB) };
}

function fileBytes(path) {
  try {
    const info = lstatSync(path);
    return info.isFile() ? info.size : 0;
  } catch (error) {
    if (error.code === 'ENOENT') return 0;
    throw error;
  }
}

// Logical file lengths, not physical allocation; hard links may be counted twice.
// Do not traverse symlinks, read file contents, or emit filenames.
function directoryUsage(root, classifySessions = false) {
  const totals = { files: 0, bytes: 0, skippedSymlinks: 0 };
  const byKind = Object.create(null);
  const pending = [root];
  while (pending.length) {
    const current = pending.pop();
    let info;
    try {
      info = lstatSync(current);
    } catch (error) {
      if (error.code === 'ENOENT' && current === root) continue;
      throw error;
    }
    if (info.isSymbolicLink()) totals.skippedSymlinks++;
    else if (info.isDirectory()) {
      for (const name of readdirSync(current)) pending.push(join(current, name));
    } else if (info.isFile()) {
      totals.files++;
      totals.bytes += info.size;
      if (classifySessions) {
        const first = relative(root, current).split(sep)[0];
        const category = first === 'assets' ? 'imageAssets' : first === 'assets-retired' ? 'imageRetirementMarkers' : current.endsWith('.bak') ? 'historyBackups' : current.endsWith('.jsonl') ? 'liveTranscripts' : 'other';
        const entry = (byKind[category] ??= { files: 0, bytes: 0 });
        entry.files++;
        entry.bytes += info.size;
      }
    }
  }
  return classifySessions ? { ...totals, byKind } : totals;
}

export function inspectHistory(dataDir) {
  const root = resolve(dataDir);
  const filename = join(root, 'loom.sqlite');
  if (!statSync(filename).isFile()) throw new Error('Expected an existing loom.sqlite file.');
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=100; BEGIN;');
    const collections = db.prepare(
      'SELECT kind, COUNT(*) AS records, COALESCE(SUM(length(CAST(data AS BLOB))),0) AS jsonBytes FROM objects GROUP BY kind ORDER BY kind',
    ).all();
    const field = db.prepare(
      "SELECT COUNT(*) AS records, COALESCE(SUM(length(CAST(json_extract(data, ?) AS BLOB))),0) AS utf8Bytes FROM objects WHERE kind=? AND json_type(data, ?)='text'",
    );
    const fields = [
      ['messages', 'body'], ['messages', 'reasoning'], ['tasks', 'prompt'],
      ['tasks', 'output'], ['activities', 'detail'], ['operations', 'result'],
    ].map(([kind, name]) => ({ kind, field: name, ...field.get('$.' + name, kind, '$.' + name) }));
    const pageCount = db.prepare('PRAGMA page_count').get().page_count;
    const pageSize = db.prepare('PRAGMA page_size').get().page_size;
    const freePages = db.prepare('PRAGMA freelist_count').get().freelist_count;
    const events = db.prepare(
      'SELECT COUNT(*) AS records, COALESCE(SUM(length(CAST(data AS BLOB))),0) AS jsonBytes FROM events',
    ).get();
    const dedupRecords = db.prepare('SELECT COUNT(*) AS records FROM dedup').get().records;
    db.exec('COMMIT;');
    return {
      format: 1, mode: 'offline-storage',
      collections, fields, events, dedupRecords,
      sqlite: {
        pageCount, pageSize, freePages, reusablePageBytes: freePages * pageSize,
        databaseBytes: fileBytes(filename), walBytes: fileBytes(filename + '-wal'),
        shmBytes: fileBytes(filename + '-shm'),
      },
      directories: Object.fromEntries(
        ['sessions', 'generated-images', 'browser-profiles'].map((name) => [
          name, directoryUsage(join(root, name), name === 'sessions'),
        ]),
      ),
      note: 'Logical sizes overlap (fields are part of collection JSON; hard links may repeat). Directory totals are not a transactional filesystem snapshot.',
    };
  } finally {
    db.close();
  }
}

function seedHistory(store, count) {
  const prompt = 'Synthetic research request. '.repeat(8);
  const answer = 'Synthetic answer with a retained result. '.repeat(12);
  const reasoning = 'Synthetic provider reasoning for a completed task. '.repeat(42);
  const detail = 'Synthetic tool activity. '.repeat(20);
  const workspacePath = store.settings().workspacePath;
  const botId = 'bot_aster';
  const roomIds = Array.from({ length: 10 }, (_, i) => 'bench_room_' + i);
  store.db.exec('BEGIN IMMEDIATE;');
  try {
    for (const roomId of roomIds) {
      store.put('rooms', {
        id: roomId, name: roomId, description: '', botIds: [botId],
        archived: false, pinned: false, createdAt: stamp, updatedAt: stamp,
      });
    }
    for (let index = 0; index < count / 2; index++) {
      const roomId = roomIds[index % roomIds.length];
      const taskId = 'bench_task_' + index;
      store.put('tasks', {
        id: taskId, roomId, botId, workspacePath, rootTaskId: taskId, depth: 0,
        kind: 'chat', prompt, status: 'completed', output: answer,
        createdAt: stamp, updatedAt: stamp, completedAt: stamp, inputTokens: 100, outputTokens: 100,
      });
      store.put('messages', {
        id: 'bench_user_' + index, roomId, authorId: 'user', authorType: 'user',
        body: prompt, status: 'complete', createdAt: stamp,
      });
      const messageId = 'bench_bot_' + index;
      store.put('messages', {
        id: messageId, taskId, roomId, authorId: botId, authorType: 'bot',
        body: answer, status: 'complete', createdAt: stamp, reasoning,
        reasoningStatus: 'complete',
      });
      for (let step = 0; step < 2; step++) {
        store.put('activities', {
          id: 'bench_activity_' + index + '_' + step, roomId, botId, taskId, messageId,
          kind: 'tool', title: 'Synthetic step', detail, status: 'success', createdAt: stamp,
        });
      }
    }
    store.db.exec('COMMIT;');
  } catch (error) {
    store.db.exec('ROLLBACK;');
    throw error;
  }
  return roomIds[0];
}

// This is a source-level proxy for Chat/RunProgress collection selection, not a
// React/browser rendering benchmark. Preserve its fixture and report separately.
function selectRoomHistory(snapshot, roomId) {
  const messages = snapshot.messages.filter((message) => message.roomId === roomId);
  const tasks = snapshot.tasks.filter((task) => task.roomId === roomId);
  const scrollFields = messages.flatMap((message) => [
    message.id, message.body, message.reasoning, message.status,
    message.reasoningStatus, message.reasoningTruncated,
  ]);
  const recent = messages.slice(-100);
  let activityCount = 0;
  for (const message of recent) {
    if (!message.taskId) continue;
    const siblings = snapshot.messages.filter((item) => item.taskId === message.taskId && item.authorType === 'bot');
    const activities = snapshot.activities.filter((item) => item.taskId === message.taskId && item.messageId === message.id);
    activityCount += siblings.length + activities.length;
  }
  return tasks.length + scrollFields.length + activityCount;
}

export async function benchmarkHistory(count) {
  if (!Number.isSafeInteger(count) || count < 2 || count > 100_000 || count % 2)
    throw new Error('Message count must be an even integer from 2 to 100000.');
  const [{ Store }, { Controller }, { applyEvent }] = await Promise.all([
    import('../src/server/store.ts'),
    import('../src/server/controller.ts'),
    import('../src/client/api.ts'),
  ]);
  const root = mkdtempSync(join(tmpdir(), 'loom-history-bench-'));
  let store, controller;
  try {
    store = new Store(root);
    store.seed();
    const seedStart = performance.now();
    const roomId = seedHistory(store, count);
    const seedMs = round(performance.now() - seedStart);
    const beforeController = memory();
    const start = performance.now();
    controller = new Controller(store);
    const controllerStartupMs = round(performance.now() - start);
    const message = controller.addMessage({
      roomId, authorId: 'bot_aster', authorType: 'bot', status: 'streaming', body: '',
    });
    controller.appendReasoning(message.id, 'Synthetic live reasoning. ');
    let snapshot = controller.getSnapshot();
    if (snapshot.messages.length !== count + 1) throw new Error('Unexpected message count.');
    const snapshotRead = timed(3, () => { snapshot = controller.getSnapshot(); });
    const afterSnapshot = memory();
    let encoded = '';
    const snapshotEncode = timed(3, () => { encoded = JSON.stringify(snapshot); });
    const snapshotBytes = Buffer.byteLength(encoded);
    const snapshotDecode = timed(3, () => {
      if (JSON.parse(encoded).messages.length !== count + 1) throw new Error('Snapshot lost messages.');
    });
    encoded = '';
    const selected = selectRoomHistory(snapshot, roomId);
    if (!selected) throw new Error('Empty room fixture.');
    const roomSelectionProxy = timed(10, () => selectRoomHistory(snapshot, roomId));
    const delta = ' live delta';
    const event = { id: 1, type: 'message_reasoning_delta', data: { messageId: message.id, delta, truncated: false } };
    snapshot = applyEvent(snapshot, event);
    const clientReducer = timed(100, () => { snapshot = applyEvent(snapshot, event); });
    const serverAppend = timed(100, () => controller.appendReasoning(message.id, delta));
    if (!controller.getSnapshot().messages.find((item) => item.id === message.id)?.reasoning?.endsWith(delta.repeat(100)))
      throw new Error('Persisted reasoning mismatch.');
    snapshot = undefined;
    let browser = controller.getBrowserSnapshot();
    const browserRead = timed(3, () => { browser = controller.getBrowserSnapshot(); });
    let browserEncoded = '';
    const browserEncode = timed(3, () => { browserEncoded = JSON.stringify(browser); });
    const browserBytes = Buffer.byteLength(browserEncoded);
    const browserDecode = timed(3, () => JSON.parse(browserEncoded));
    const browserMessageCount = browser.messages.length;
    const browserActivityCount = browser.activities.length;
    const browserCollectionBytes = Object.fromEntries(['messages', 'tasks', 'activities', 'approvals', 'browserHistory'].map((key) => [key, Buffer.byteLength(JSON.stringify(browser[key] ?? null))]));
    if (browserMessageCount > 1000) throw new Error('Browser history window exceeded its bound.');
    return {
      format: 1, mode: 'application-history', node: process.version, platform: process.platform,
      fixture: { historicalMessages: count, tasks: count / 2, activities: count, rooms: 10, liveMessages: 1 },
      seedMs, controllerStartupMs, snapshotBytes, snapshotRead, snapshotEncode, snapshotDecode,
      clientReducer, serverAppend, roomSelectionProxy,
      browser: { messageCount: browserMessageCount, activityCount: browserActivityCount, collectionBytes: browserCollectionBytes, snapshotBytes: browserBytes, snapshotRead: browserRead, snapshotEncode: browserEncode, snapshotDecode: browserDecode },
      memory: { beforeController, afterSnapshot, final: memory() },
      note: 'Synthetic fixture; memory readings are instantaneous, not peak. Server append excludes SSE delivery. Room selection excludes React rendering and layout.',
    };
  } finally {
    try {
      if (controller) await controller.shutdown();
    } finally {
      try { store?.close(); } finally { rmSync(root, { recursive: true, force: true }); }
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const [mode, argument, ...rest] = process.argv.slice(2);
    if (rest.length || !argument || !['inspect', 'benchmark'].includes(mode))
      throw new Error('Usage: node scripts/history-profile.mjs inspect <offline-data-dir> | node --import tsx scripts/history-profile.mjs benchmark <message-count>');
    const report = mode === 'inspect' ? inspectHistory(argument) : await benchmarkHistory(Number(argument));
    console.log(JSON.stringify(report, null, 2));
  } catch (error) {
    // Errors may include paths. Do not print DB contents or stack traces.
    console.error(/locked|busy/i.test(error.message)
      ? 'Database is in use. Stop Loom cleanly or use a complete consistent offline copy.'
      : 'History profile failed: ' + error.message);
    process.exitCode = 1;
  }
}
