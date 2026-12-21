import { DatabaseSync } from 'node:sqlite';
import { HISTORY_INDEX_SQL } from './history-index-schema.js';
import { ACTIVITY_DETAIL_KIND, hydrateActivity, prepareActivityStorage, type StoredActivity } from './activity-storage.js';
import type { Activity } from '../shared/types.js';
import { mkdirSync, existsSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { randomUUID, randomBytes, createCipheriv, createDecipheriv, createHmac } from 'node:crypto';
import type { Settings, Bot, Room } from '../shared/types.js';
import {
  DEFAULT_IMAGE_SETTINGS,
  DEFAULT_INFERENCE_SETTINGS,
  DEFAULT_MODEL_TIMEOUTS,
  modelImageInputEnabled,
} from '../shared/model-settings.js';
import { DEFAULT_BROWSER_SETTINGS } from '../shared/browser.js';
import { DEFAULT_HANDOFF_LIMIT } from '../shared/handoffs.js';
import { DataDirectoryLock, claimDataDirectoryStore } from './data-directory.js';
export const now = () => new Date().toISOString();
export const id = (prefix: string) => `${prefix}_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
export interface StoreChange {
  kind: string;
  id: string;
}
export class Store {
  readonly db: DatabaseSync;
  readonly dataDir: string;
  private key: Buffer;
  private readonly dataDirectoryLock: DataDirectoryLock;
  private readonly ownsDataDirectoryLock: boolean;
  private releaseStore?: () => void;
  private closed = false;
  private readonly changeListeners = new Set<(change: StoreChange) => void>();
  private readonly fencedRooms = new Set<string>();
  private readonly fencedRecords = new Set<string>();
  constructor(dataDir: string, lock?: DataDirectoryLock) {
    this.dataDir = resolve(dataDir);
    this.ownsDataDirectoryLock = !lock;
    this.dataDirectoryLock = lock ?? new DataDirectoryLock(this.dataDir);
    let database: DatabaseSync | undefined;
    try {
      // Ownership is acquired before creating the key or opening the user DB.
      // A supplied lease survives Store.close() during a managed app restart.
      this.releaseStore = claimDataDirectoryStore(this.dataDirectoryLock, this.dataDir);
      const keyPath = join(this.dataDir, 'secret.key');
      if (!existsSync(keyPath))
        writeFileSync(keyPath, randomBytes(32), { mode: 0o600, flag: 'wx' });
      this.key = readFileSync(keyPath);
      if (this.key.length !== 32)
        throw new Error('Invalid encryption key. Restore secret.key from your backup.');
      database = new DatabaseSync(join(this.dataDir, 'loom.sqlite'));
      this.db = database;
      // Keep the user DB lock too, including protection from older Loom versions
      // that do not yet acquire the stable data-directory lease.
      this.db.exec(
        'PRAGMA busy_timeout=100; PRAGMA locking_mode=EXCLUSIVE; PRAGMA journal_mode=WAL; BEGIN EXCLUSIVE; COMMIT;',
      );
      this.db.exec(`PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS objects(kind TEXT NOT NULL,id TEXT NOT NULL,data TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,PRIMARY KEY(kind,id));
      CREATE INDEX IF NOT EXISTS objects_kind_created ON objects(kind,created_at);
      CREATE TABLE IF NOT EXISTS secrets(key TEXT PRIMARY KEY,value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY AUTOINCREMENT,type TEXT NOT NULL,data TEXT NOT NULL,created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS dedup(key TEXT PRIMARY KEY,created_at TEXT NOT NULL);
      PRAGMA user_version=1;`);
      for (const sql of Object.values(HISTORY_INDEX_SQL))
        this.db.exec(sql.replace('CREATE INDEX ', 'CREATE INDEX IF NOT EXISTS '));
      for (const room of this.list<{ id: string }>('deletedRooms')) this.fencedRooms.add(room.id);
      try {
        chmodSync(join(this.dataDir, 'loom.sqlite'), 0o600);
      } catch {
        /* Windows file ACLs are inherited. */
      }
    } catch (error) {
      try {
        database?.close();
      } finally {
        this.releaseStore?.();
        this.releaseStore = undefined;
        if (this.ownsDataDirectoryLock) this.dataDirectoryLock.close();
      }
      if (/locked|busy/i.test((error as Error).message))
        throw new Error(
          'This data directory is already in use. Stop the other Agent Loom instance before starting another.',
        );
      throw error;
    }
  }
  getRaw<T>(kind: string, key: string): T | undefined {
    const row = this.db.prepare('SELECT data FROM objects WHERE kind=? AND id=?').get(kind, key) as
      { data: string } | undefined;
    return row ? (JSON.parse(row.data) as T) : undefined;
  }
  get<T>(kind: string, key: string): T | undefined {
    const value = this.getRaw<T>(kind, key);
    return kind === 'activities' && value ? hydrateActivity(this, value as unknown as StoredActivity) as T : value;
  }
  listRaw<T>(kind: string): T[] {
    return this.readList<T>(kind, false);
  }
  list<T>(kind: string): T[] {
    return this.readList<T>(kind, true);
  }
  private readList<T>(kind: string, hydrate: boolean): T[] {
    const rows = this.db
      .prepare(
        // Same-millisecond instructions must precede the reply they caused.
        // Upserts keep rowid, so streaming updates do not move old messages.
        kind === 'messages'
          ? 'SELECT data FROM objects WHERE kind=? ORDER BY created_at ASC,rowid ASC'
          : 'SELECT data FROM objects WHERE kind=? ORDER BY created_at ASC,id ASC',
      )
      .iterate(kind) as IterableIterator<{ data: string }>;
    // Do not retain an additional full array of raw JSON strings during the
    // initial snapshot or internal reads. The public return value stays whole.
    return Array.from(rows, (row) => {
      const value = JSON.parse(row.data) as T;
      return hydrate && kind === 'activities' ? hydrateActivity(this, value as unknown as StoredActivity) as T : value;
    });
  }
  /** A changed public record's location, without parsing unrelated history. */
  position(
    kind: string,
    id: string,
  ): { createdAt: string; rowid: number; afterId: string | null } | undefined {
    const row = this.db
      .prepare('SELECT created_at,rowid FROM objects WHERE kind=? AND id=?')
      .get(kind, id) as { created_at: string; rowid: number } | undefined;
    if (!row) return undefined;
    const tie = kind === 'messages' ? 'rowid' : 'id';
    const predecessor = this.db
      .prepare(
        `SELECT id FROM objects WHERE kind=? AND (created_at<? OR (created_at=? AND ${tie}<?)) ORDER BY created_at DESC,${tie} DESC LIMIT 1`,
      )
      .get(kind, row.created_at, row.created_at, kind === 'messages' ? row.rowid : id) as
      { id: string } | undefined;
    return { createdAt: row.created_at, rowid: row.rowid, afterId: predecessor?.id ?? null };
  }
  /** Change receipts contain identifiers only, never stored/private record contents. */
  observeChanges(listener: (change: StoreChange) => void): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }
  private changed(kind: string, id: string) {
    for (const listener of this.changeListeners) listener({ kind, id });
  }
  put<T extends { id: string }>(kind: string, value: T): T {
    if (kind !== 'activities') return this.writeRow(kind, value);
    const activity = value as unknown as StoredActivity;
    // Public callers always pass canonical complete details, never a raw marker.
    if (activity.detailStorage !== undefined || activity.detailLength !== undefined)
      throw new Error('An activity preview cannot replace its canonical record.');
    const prepared = prepareActivityStorage(activity as Activity);
    const old = this.getRaw<StoredActivity>('activities', activity.id);
    if (!prepared.detail && old?.detailStorage !== 'separate') return this.writeRow(kind, value);
    this.db.exec('SAVEPOINT activity_detail_write');
    try {
      if (prepared.detail) this.writeRow(ACTIVITY_DETAIL_KIND, prepared.detail);
      this.writeRow('activities', prepared.activity);
      if (!prepared.detail) this.remove(ACTIVITY_DETAIL_KIND, activity.id);
      if (prepared.detail && hydrateActivity(this, prepared.activity).detail !== activity.detail)
        throw new Error('Activity detail verification failed.');
      this.db.exec('RELEASE SAVEPOINT activity_detail_write');
      return value;
    } catch (error) {
      this.db.exec('ROLLBACK TO SAVEPOINT activity_detail_write');
      this.db.exec('RELEASE SAVEPOINT activity_detail_write');
      throw error;
    }
  }
  private writeRow<T extends { id: string }>(kind: string, value: T): T {
    this.assertDeletionWriteAllowed(kind, value);
    const stamp = now();
    this.db
      .prepare(
        'INSERT INTO objects(kind,id,data,created_at,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data,updated_at=excluded.updated_at',
      )
      .run(kind, value.id, JSON.stringify(value), stamp, stamp);
    this.changed(kind, value.id);
    return value;
  }
  /** Runtime/scheduler settlement has finished. Reject delayed callbacks before purging rows. */
  fenceRoomDeletion(roomId: string, records: readonly { kind: string; id: string }[]): void {
    this.fencedRooms.add(roomId);
    for (const record of records) this.fencedRecords.add(`${record.kind}:${record.id}`);
  }
  private assertDeletionWriteAllowed(kind: string, value: { id: string }): void {
    if (kind === 'roomDeletions' || kind === 'deletedRooms') return;
    const row = value as Record<string, unknown>;
    const blocked =
      (kind === 'rooms'
        ? this.fencedRooms.has(value.id) && !this.get('rooms', value.id)
        : typeof row.roomId === 'string' && this.fencedRooms.has(row.roomId)) ||
      this.fencedRecords.has(`${kind}:${value.id}`) ||
      (typeof row.taskId === 'string' && this.fencedRecords.has(`tasks:${row.taskId}`)) ||
      (typeof row.workId === 'string' && this.fencedRecords.has(`workItems:${row.workId}`)) ||
      (typeof row.automationId === 'string' &&
        this.fencedRecords.has(`automations:${row.automationId}`));
    if (blocked)
      throw Object.assign(new Error('The room was deleted; its data cannot be recreated.'), {
        statusCode: 409,
        code: 'room_deleting',
      });
  }
  patch<T extends { id: string }>(kind: string, key: string, patch: Partial<T>): T {
    const old = this.get<T>(kind, key);
    if (!old) throw Object.assign(new Error('Not found'), { statusCode: 404 });
    return this.put(kind, { ...old, ...patch, id: key });
  }
  remove(kind: string, key: string): boolean {
    if (kind !== 'activities') return this.removeRow(kind, key);
    this.db.exec('SAVEPOINT activity_detail_remove');
    try {
      this.removeRow(ACTIVITY_DETAIL_KIND, key);
      const removed = this.removeRow(kind, key);
      this.db.exec('RELEASE SAVEPOINT activity_detail_remove');
      return removed;
    } catch (error) {
      this.db.exec('ROLLBACK TO SAVEPOINT activity_detail_remove');
      this.db.exec('RELEASE SAVEPOINT activity_detail_remove');
      throw error;
    }
  }
  private removeRow(kind: string, key: string): boolean {
    const removed =
      this.db.prepare('DELETE FROM objects WHERE kind=? AND id=?').run(kind, key).changes > 0;
    if (removed) this.changed(kind, key);
    return removed;
  }
  remember(key: string): boolean {
    return (
      this.db.prepare('INSERT OR IGNORE INTO dedup(key,created_at) VALUES(?,?)').run(key, now())
        .changes > 0
    );
  }
  secret(name: string): string {
    const row = this.db.prepare('SELECT value FROM secrets WHERE key=?').get(name) as
      { value: string } | undefined;
    if (!row) return '';
    const [iv, tag, body] = row.value.split('.');
    const d = createDecipheriv('aes-256-gcm', this.key, Buffer.from(iv, 'base64'));
    d.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([d.update(Buffer.from(body, 'base64')), d.final()]).toString('utf8');
  }
  setSecret(name: string, value: string) {
    if (!value) {
      this.db.prepare('DELETE FROM secrets WHERE key=?').run(name);
      this.changed('settings', 'main');
      return;
    }
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', this.key, iv);
    const body = Buffer.concat([c.update(value, 'utf8'), c.final()]);
    this.db
      .prepare(
        'INSERT INTO secrets(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
      )
      .run(name, [iv, c.getAuthTag(), body].map((b) => b.toString('base64')).join('.'));
    this.changed('settings', 'main');
  }
  /** Stable private identity for journal inputs; a public record never needs the secret value. */
  secretFingerprint(scope: string, value: string): string {
    const fingerprintKey = createHmac('sha256', this.key)
      .update('loom.secret-fingerprint.v1\0')
      .update(scope, 'utf8')
      .digest();
    return createHmac('sha256', fingerprintKey).update(value, 'utf8').digest('hex');
  }
  event(type: string, data: unknown): number {
    return Number(
      this.db
        .prepare('INSERT INTO events(type,data,created_at) VALUES(?,?,?)')
        .run(type, JSON.stringify(data), now()).lastInsertRowid,
    );
  }
  close() {
    if (this.closed) return;
    this.db.close();
    this.closed = true;
    this.changeListeners.clear();
    this.releaseStore?.();
    this.releaseStore = undefined;
    if (this.ownsDataDirectoryLock) this.dataDirectoryLock.close();
  }
  settings(): Settings {
    const saved = this.get<Settings & { id: string }>('settings', 'main');
    if (!saved) throw new Error('Settings not initialized');
    const { id: _, ...settings } = saved;
    settings.model = {
      ...DEFAULT_MODEL_TIMEOUTS,
      ...settings.model,
      imageInput: modelImageInputEnabled(settings),
    };
    settings.autoApproveAll = settings.autoApproveAll === true;
    settings.inference = { ...DEFAULT_INFERENCE_SETTINGS, ...settings.inference };
    settings.images = { ...DEFAULT_IMAGE_SETTINGS, ...settings.images };
    settings.browser = { ...DEFAULT_BROWSER_SETTINGS, ...settings.browser };
    settings.model.apiKeyConfigured = Boolean(this.secret('model.apiKey'));
    settings.search.apiKeyConfigured = Boolean(this.secret('search.apiKey'));
    settings.images.apiKeyConfigured = Boolean(this.secret('image.apiKey'));
    return settings;
  }
  seed() {
    if (!this.get('settings', 'main')) {
      const settings: Settings = {
        model: {
          baseUrl: process.env.LOOM_MODEL_BASE_URL || '',
          modelId: process.env.LOOM_MODEL_ID || '',
          apiKeyConfigured: false,
          contextWindow: 32768,
          maxOutputTokens: 4096,
          temperature: 0.5,
          imageInput: false,
          ...DEFAULT_MODEL_TIMEOUTS,
        },
        demoMode: false,
        inference: { ...DEFAULT_INFERENCE_SETTINGS },
        images: { ...DEFAULT_IMAGE_SETTINGS },
        browser: { ...DEFAULT_BROWSER_SETTINGS },
        autoLearn: true,
        maxHandoffs: DEFAULT_HANDOFF_LIMIT,
        workspacePath: join(this.dataDir, 'workspace'),
        permissions: { shell: 'ask', fileWrite: 'ask', network: 'allow' },
        search: { provider: 'none', baseUrl: '', apiKeyConfigured: false },
      };
      this.put('settings', { ...settings, id: 'main' });
      if (process.env.LOOM_MODEL_API_KEY)
        this.setSecret('model.apiKey', process.env.LOOM_MODEL_API_KEY);
      mkdirSync(settings.workspacePath, { recursive: true, mode: 0o700 });
    }
    if (this.get('meta', 'initialBotsSeeded')) {
      this.upgradeCharacterAvatars();
      return;
    }
    if (!this.list('bots').length) {
      const bots: Bot[] = [
        {
          id: 'bot_aster',
          name: 'Aster',
          handle: 'aster',
          role: '整理・計画',
          systemPrompt:
            'You are Aster, a thoughtful coordinator. Clarify goals, make concise plans, use tools when needed, and give actionable updates in the user’s language. Ask Nova for focused research when useful. Distinguish observations from assumptions. Never claim an action succeeded without tool evidence.',
          color: '#7c9885',
          avatar: 'character:aster',
          enabled: true,
          browser: { mode: 'dedicated' },
          createdAt: now(),
        },
        {
          id: 'bot_nova',
          name: 'Nova',
          handle: 'nova',
          role: '調査・検証',
          systemPrompt:
            'You are Nova, a careful researcher and reviewer. Gather evidence, verify claims using available tools, report sources and uncertainty. Collaborate with Aster through directed messages when necessary. Be concise and use the user’s language. Do not invent tool results.',
          color: '#c29a6c',
          avatar: 'character:nova',
          enabled: true,
          browser: { mode: 'dedicated' },
          createdAt: now(),
        },
      ];
      bots.forEach((bot) => this.put('bots', bot));
      const room: Room = {
        id: 'room_lounge',
        name: 'ラウンジ',
        description: '考えを持ち寄り、一緒に進める場所。',
        botIds: bots.map((b) => b.id),
        pinned: true,
        archived: false,
        createdAt: now(),
        updatedAt: now(),
      };
      this.put('rooms', room);
    }
    this.put('meta', { id: 'initialBotsSeeded', value: true });
    this.upgradeCharacterAvatars();
  }
  private upgradeCharacterAvatars() {
    if (this.get('meta', 'characterAvatarsV1')) return;
    // Upgrade only the original bundled choices. Keep personalized avatars and
    // deleted bots intact; later choices are never overwritten on restart.
    for (const [botId, previous, avatar] of [
      ['bot_aster', 'sparkles', 'character:aster'],
      ['bot_nova', 'compass', 'character:nova'],
    ]) {
      const bot = this.get<Bot>('bots', botId);
      if (bot?.avatar === previous) this.patch<Bot>('bots', botId, { avatar });
    }
    this.put('meta', { id: 'characterAvatarsV1', value: true });
  }
}
