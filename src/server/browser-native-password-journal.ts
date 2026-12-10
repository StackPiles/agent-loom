import { closeSync, lstatSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  validNativePasswordIdentity,
  type NativePasswordIdentity,
  type NativePasswordReceipt,
  type NativePasswordRequest,
  type NativePasswordResult,
} from './browser-native-password-store.js';

export const NATIVE_PASSWORD_JOURNAL_FILE = 'Loom Native Password Journal.sqlite';

export interface NativePasswordAuthority {
  revision: number;
  identity: NativePasswordIdentity;
  /** A fresh, server-only authorized secret read; not invoked during reconciliation. */
  resolve(): string;
}

type Authorize = (serviceId: string) => NativePasswordAuthority | undefined;
type NativeCall = (
  request: NativePasswordRequest,
  assertCurrent: () => void,
) => Promise<NativePasswordResult>;

interface Row {
  serviceId: string;
  revision: number;
  origin: string;
  username: string;
  phase: 'pending' | 'managed';
  creationTime: number | null;
}

export type NativePasswordJournalResult = 'ready' | 'saved' | 'skipped' | 'blocked';
export type NativePasswordStartupState = 'empty' | 'current' | 'maintenance' | 'blocked';

function sameIdentity(a: NativePasswordIdentity, b: NativePasswordIdentity): boolean {
  return a.origin === b.origin && a.username === b.username;
}

function validRevision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function validServiceId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 160;
}

function validTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function receiptFor(row: Row): NativePasswordReceipt | undefined {
  if (row.phase !== 'managed' || !validTimestamp(row.creationTime)) return;
  return { origin: row.origin, username: row.username, creationTime: row.creationTime };
}

function identityFor(row: Row): NativePasswordIdentity {
  return { origin: row.origin, username: row.username };
}

function matchesAuthority(row: Row, authority: NativePasswordAuthority | undefined): boolean {
  return !!authority && authority.revision === row.revision && sameIdentity(row, authority.identity);
}

function rows(db: DatabaseSync): Row[] {
  return db.prepare('SELECT * FROM managed_passwords ORDER BY serviceId').all().map((value) => {
    const row = value as unknown as Row;
    if (
      !validServiceId(row.serviceId) ||
      !validRevision(row.revision) ||
      !validNativePasswordIdentity(row) ||
      !['pending', 'managed'].includes(row.phase) ||
      (row.phase === 'pending' ? row.creationTime !== null : !validTimestamp(row.creationTime))
    )
      throw new Error('Invalid native password journal record.');
    return row;
  });
}

/** Read only before spawning Chrome; no secret lookup or journal creation. */
export function nativePasswordStartupState(
  profileDir: string,
  authorize: Authorize,
  rememberForRedaction?: (password: string) => void,
): NativePasswordStartupState {
  let db: DatabaseSync | undefined;
  try {
    let directory;
    try {
      directory = lstatSync(profileDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'empty';
      throw error;
    }
    if (!directory.isDirectory()) return 'blocked';
    const path = join(profileDir, NATIVE_PASSWORD_JOURNAL_FILE);
    let file;
    try {
      file = lstatSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'empty';
      throw error;
    }
    if (!file.isFile() || file.nlink !== 1) return 'blocked';
    db = new DatabaseSync(path, { readOnly: true });
    db.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 250;');
    if (db.prepare('PRAGMA user_version').get()?.user_version !== 1) return 'blocked';
    const saved = rows(db);
    if (!saved.length) return 'empty';
    if (!saved.every((row) => row.phase === 'managed' && matchesAuthority(row, authorize(row.serviceId))))
      return 'maintenance';
    // Only the trusted startup caller requests these just-in-time registry
    // values. Native autofill can precede Loom's first fill after a restart,
    // so register them in its existing in-memory redactor before tab reads.
    if (rememberForRedaction) {
      for (const row of saved) {
        const current = authorize(row.serviceId);
        if (!current || !matchesAuthority(row, current)) return 'maintenance';
        const password = current.resolve();
        if (!password || password.length > 16_384) return 'blocked';
        rememberForRedaction(password);
      }
    }
    return 'current';
  } catch {
    return 'blocked';
  } finally {
    try {
      db?.close();
    } catch {
      // Read-only connection cleanup must not surface private DB exceptions.
    }
  }
}

function openJournal(profileDir: string): DatabaseSync {
  // This journal travels with its dedicated profile, not with a globally
  // discoverable list of credentials. Never create it through a symlink.
  const directory = lstatSync(profileDir);
  if (!directory.isDirectory()) throw new Error('Invalid dedicated profile directory.');
  const path = join(profileDir, NATIVE_PASSWORD_JOURNAL_FILE);
  try {
    closeSync(openSync(path, 'wx', 0o600));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const file = lstatSync(path);
  if (!file.isFile() || file.nlink !== 1)
    throw new Error('Invalid native password journal file.');
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 250;');
    const version = db.prepare('PRAGMA user_version').get()?.user_version;
    if (version === 0) {
      db.exec(
        'BEGIN IMMEDIATE; ' +
        'CREATE TABLE managed_passwords (' +
        'serviceId TEXT PRIMARY KEY, revision INTEGER NOT NULL, origin TEXT NOT NULL, ' +
        'username TEXT NOT NULL, phase TEXT NOT NULL CHECK(phase IN (\'pending\', \'managed\')), ' +
        'creationTime REAL, UNIQUE(origin, username), ' +
        'CHECK((phase = \'pending\' AND creationTime IS NULL) OR ' +
        '(phase = \'managed\' AND creationTime > 0))); ' +
        'PRAGMA user_version = 1; COMMIT;',
      );
    } else if (version !== 1) throw new Error('Unsupported native password journal version.');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/**
 * Durable, per-profile metadata only. A pending intent is committed before
 * asking Chrome to save. A verified receipt is committed before reporting
 * success. Unknown outcomes are never adopted or overwritten.
 *
 * The future browser lifecycle must call reconcile before exposing managed
 * profiles to a bot and fence the whole owned browser on blocked results.
 * This class does not start browsers, change Chrome settings, or resolve
 * credentials outside a fresh registry authorization. The caller must serialize
 * access with all browser work and never use an ordinary/shared profile.
 */
export function createNativePasswordJournal(options: {
  profileDir: string;
  authorize: Authorize;
  native: NativeCall;
  assertOwner: () => void;
}) {
  let busy = false;

  function forget(db: DatabaseSync, row: Row) {
    db.prepare('DELETE FROM managed_passwords WHERE serviceId = ?').run(row.serviceId);
  }

  async function reconcileRows(db: DatabaseSync): Promise<boolean> {
    for (const row of rows(db)) {
      options.assertOwner();
      // Throwing registry reads must block, not be mistaken for revocation.
      const current = options.authorize(row.serviceId);
      const receipt = receiptFor(row);
      const identity = identityFor(row);
      const observed = await options.native(
        { kind: 'inspect', identity, ...(receipt ? { receipt } : {}) },
        options.assertOwner,
      );
      options.assertOwner();
      if (observed.status === 'absent') {
        forget(db, row);
        continue;
      }
      // A crash between a write and receipt commit cannot be distinguished
      // from an independent credential. Keep the record and require review.
      if (!receipt || observed.status !== 'present' ||
          !sameIdentity(receipt, observed.receipt) ||
          observed.receipt.creationTime !== receipt.creationTime)
        return false;
      if (matchesAuthority(row, current) && matchesAuthority(row, options.authorize(row.serviceId)))
        continue;
      const removed = await options.native({ kind: 'remove', identity, receipt }, options.assertOwner);
      options.assertOwner();
      if (removed.status === 'absent' ||
          (removed.status === 'removed' && sameIdentity(receipt, removed.receipt) &&
            receipt.creationTime === removed.receipt.creationTime)) {
        forget(db, row);
        continue;
      }
      // Preserve the receipt so a future reconcile first inspects the outcome.
      return false;
    }
    return true;
  }

  async function run(work: (db: DatabaseSync) => Promise<NativePasswordJournalResult>) {
    if (busy) return 'blocked' as const;
    busy = true;
    let db: DatabaseSync | undefined;
    try {
      options.assertOwner();
      db = openJournal(options.profileDir);
      return await work(db);
    } catch {
      // Do not surface raw DB, browser or secret-store errors to the model.
      return 'blocked' as const;
    } finally {
      try {
        db?.close();
      } catch {
        // A closed connection is not needed for the already-committed receipt.
      } finally {
        busy = false;
      }
    }
  }

  return {
    reconcile: () => run(async (db) => (await reconcileRows(db)) ? 'ready' : 'blocked'),

    ensure: (serviceId: string, expectedRevision: number, assertUse: () => void) =>
      run(async (db) => {
        if (!validServiceId(serviceId) || !validRevision(expectedRevision)) return 'skipped';
        if (!(await reconcileRows(db))) return 'blocked';
        assertUse();
        const authority = options.authorize(serviceId);
        if (!authority || authority.revision !== expectedRevision ||
            !validNativePasswordIdentity(authority.identity))
          return 'skipped';
        // Clone public identity only, so a mutable caller cannot change the
        // target between durable intent, secret lookup and the browser action.
        const identity = { origin: authority.identity.origin, username: authority.identity.username };
        const existing = rows(db);
        if (existing.some((row) => row.serviceId === serviceId)) return 'ready';
        if (existing.some((row) => sameIdentity(row, identity))) return 'skipped';
        const assertFresh = () => {
          options.assertOwner();
          assertUse();
          const latest = options.authorize(serviceId);
          if (!latest || latest.revision !== expectedRevision || !sameIdentity(latest.identity, identity))
            throw new Error('Native credential authorization changed.');
        };
        assertFresh();
        const password = authority.resolve();
        if (!password || password.length > 16_384) return 'skipped';
        assertFresh();
        db.prepare(
          'INSERT INTO managed_passwords (serviceId, revision, origin, username, phase, creationTime) ' +
          "VALUES (?, ?, ?, ?, 'pending', NULL)",
        ).run(serviceId, expectedRevision, identity.origin, identity.username);
        const result = await options.native({ kind: 'create', identity, password }, assertFresh);
        // Commit a returned ownership receipt even if access changed while
        // Chrome was saving; losing it would orphan a native credential.
        if (result.status === 'created' && sameIdentity(identity, result.receipt) &&
            validTimestamp(result.receipt.creationTime)) {
          db.prepare(
            "UPDATE managed_passwords SET phase = 'managed', creationTime = ? WHERE serviceId = ?",
          ).run(result.receipt.creationTime, serviceId);
          options.assertOwner();
          if (!matchesAuthority({ serviceId, revision: expectedRevision, ...identity,
              phase: 'managed', creationTime: result.receipt.creationTime }, options.authorize(serviceId))) {
            return (await reconcileRows(db)) ? 'skipped' : 'blocked';
          }
          assertUse();
          return 'saved';
        }
        if (result.status === 'unavailable' || result.status === 'conflict') {
          // These native results explicitly mean no write was issued.
          db.prepare('DELETE FROM managed_passwords WHERE serviceId = ?').run(serviceId);
          return 'skipped';
        }
        return 'blocked';
      }),
  };
}
