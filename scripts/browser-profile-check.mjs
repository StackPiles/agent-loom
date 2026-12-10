import { lstat, readFile, readdir } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Owner-side diagnostics only. Never print preferences, database rows, URLs,
// usernames, password blobs, cookie values, or raw exceptions.
const dataDir = resolve(process.argv[2] ?? process.env.LOOM_DATA_DIR ?? '.loom');

async function directory(path) {
  try {
    return (await lstat(path)).isDirectory();
  } catch {
    return false;
  }
}

async function directories(path) {
  try {
    if (!(await directory(path))) return [];
    return (await readdir(path, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(path, entry.name))
      .sort();
  } catch {
    return [];
  }
}

async function preferences(path) {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.size > 32 * 1024 * 1024) return null;
    const value = JSON.parse(await readFile(path, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function setting(prefs, key) {
  if (!prefs) return 'unavailable';
  if (!Object.hasOwn(prefs, key)) return 'unset (Chrome default on)';
  if (prefs[key] === true) return 'on';
  if (prefs[key] === false) return 'off';
  return 'unavailable';
}

async function passwordCount(path) {
  let db;
  try {
    if (!(await lstat(path)).isFile()) return 'unavailable';
    db = new DatabaseSync(path, { readOnly: true });
    db.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 250;');
    // Only the count leaves SQLite. Do not select any credential field.
    const row = db.prepare(
      'SELECT count(*) AS entries FROM logins WHERE blacklisted_by_user = 0 AND length(password_value) > 0',
    ).get();
    return Number.isSafeInteger(row?.entries) ? row.entries : 'unavailable';
  } catch {
    return 'unavailable';
  } finally {
    try {
      db?.close();
    } catch {
      // A diagnostic must not print private database exceptions.
    }
  }
}

async function hasSession(path) {
  try {
    const entries = await readdir(join(path, 'Sessions'), { withFileTypes: true });
    if (entries.some((entry) => entry.isFile() && /^Session_\d+$/.test(entry.name))) return true;
  } catch (error) {
    if (error?.code !== 'ENOENT') return 'unavailable';
  }
  for (const name of ['Last Session', 'Current Session']) {
    try {
      if ((await lstat(join(path, name))).isFile()) return true;
    } catch (error) {
      if (error?.code !== 'ENOENT') return 'unavailable';
    }
  }
  return false;
}

if (!(await directory(dataDir))) {
  console.error('Loom data directory is unavailable.');
  process.exitCode = 1;
} else {
  const profiles = [];
  const shared = join(dataDir, 'browser-profile');
  if (await directory(shared)) profiles.push(shared);
  for (const room of await directories(join(dataDir, 'browser-profiles', 'rooms'))) {
    profiles.push(...(await directories(room)));
  }
  const report = [];
  for (const root of profiles) {
    const profile = join(root, 'Default');
    if (!(await directory(profile))) continue;
    const prefs = await preferences(join(profile, 'Preferences'));
    report.push({
      profile: relative(dataDir, root),
      offerToSavePasswords: setting(prefs, 'credentials_enable_service'),
      automaticSignIn: setting(prefs, 'credentials_enable_autosignin'),
      nativeSessionFiles: await hasSession(profile),
      localPasswordEntries: await passwordCount(join(profile, 'Login Data')),
      accountPasswordEntries: await passwordCount(join(profile, 'Login Data For Account')),
    });
  }
  console.log(JSON.stringify({
    profileCount: report.length,
    profiles: report,
    note: 'Persisted preferences and aggregate entries only; policy, live state, decryption and site autofill are not verified.',
  }, null, 2));
}
