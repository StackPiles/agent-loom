import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isOwnedBrowserEndpoint } from './browser-owner.js';

const MANAGER_URL = 'chrome://password-manager/passwords';
const PROTOCOL_TIMEOUT = 5_000;

/** A receipt contains only metadata, never the saved password or a transient Chrome ID. */
export interface NativePasswordReceipt {
  origin: string;
  username: string;
  creationTime: number;
}

export type NativePasswordIdentity = Pick<NativePasswordReceipt, 'origin' | 'username'>;
type Identity = NativePasswordIdentity;
type Owner = { pid: number; wsEndpoint: string };
export type NativePasswordResult =
  | { status: 'created' | 'removed' | 'present'; receipt: NativePasswordReceipt }
  | { status: 'absent' | 'conflict' | 'unavailable' | 'uncertain' };

interface NativeEntry {
  id: number;
  username: string;
  creationTime?: number;
  storedIn: string;
  isPasskey: boolean;
  federationText?: string;
  affiliatedDomains: Array<{ signonRealm: string }>;
}
interface NativeApi {
  getSavedPasswordList(): Promise<NativeEntry[]>;
  getPasswordExceptionList(): Promise<Array<{ urls: { signonRealm: string } }>>;
  addPassword(options: {
    url: string;
    username: string;
    password: string;
    note: string;
    useAccountStore: boolean;
  }): Promise<void>;
  removeCredential(id: number, fromStores: 'DEVICE'): void | Promise<void>;
}
export interface NativePasswordRequest {
  kind: 'inspect' | 'create' | 'remove';
  identity: Identity;
  receipt?: NativePasswordReceipt;
  password?: string;
}
interface NativePage {
  url(): string;
  goto(url: string, options: object): Promise<unknown>;
  evaluate(
    action: (request: NativePasswordRequest) => Promise<NativePasswordResult>,
    request: NativePasswordRequest,
  ): Promise<NativePasswordResult>;
  close(): Promise<void>;
}
interface BrowserConnection {
  target(): {
    createCDPSession(): Promise<{
      send(method: string): Promise<unknown>;
      detach(): Promise<void>;
    }>;
  };
  pages(): Promise<NativePage[]>;
  newPage(): Promise<NativePage>;
  disconnect(): Promise<void> | void;
}

export function validNativePasswordIdentity(identity: Identity): boolean {
  try {
    const url = new URL(identity.origin);
    return (
      url.origin === identity.origin &&
      (url.protocol === 'https:' ||
        (url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname))) &&
      typeof identity.username === 'string' &&
      identity.username.length > 0 &&
      identity.username.length <= 4_096
    );
  } catch {
    return false;
  }
}

/**
 * This fixed function executes only in the browser's own Password Manager
 * WebUI. No model-provided code, page, selector or DevTools command is accepted.
 * Never request plaintext, details, passkeys, or account-store writes.
 *
 * Chrome's internal WebUI API is version dependent. Unsupported, ambiguous,
 * policy-blocked or unverified results must not be treated as success.
 */
async function nativeOperation(request: NativePasswordRequest): Promise<NativePasswordResult> {
  if (location.href !== 'chrome://password-manager/passwords') return { status: 'unavailable' };
  const chrome = (globalThis as unknown as {
    chrome?: {
      passwordsPrivate?: NativeApi;
      settingsPrivate?: { getPref(name: string): Promise<{ value: unknown }> };
    };
  }).chrome;
  const api = chrome?.passwordsPrivate;
  if (
    !api ||
    typeof api.getSavedPasswordList !== 'function' ||
    typeof api.addPassword !== 'function' ||
    typeof api.removeCredential !== 'function'
  )
    return { status: 'unavailable' };

  const { identity, receipt } = request;
  const realm = identity.origin + '/';
  const matching = async () => {
    const list = await api.getSavedPasswordList();
    if (!Array.isArray(list)) throw new Error('Invalid native password metadata.');
    return list.filter(
      (entry) =>
        entry.username === identity.username &&
        Array.isArray(entry.affiliatedDomains) &&
        entry.affiliatedDomains.some((domain) => domain.signonRealm === realm),
    );
  };
  const owned = (entry: NativeEntry) =>
    entry.storedIn === 'DEVICE' &&
    entry.isPasskey === false &&
    !entry.federationText &&
    Number.isSafeInteger(entry.id) &&
    typeof entry.creationTime === 'number' &&
    Number.isFinite(entry.creationTime) &&
    entry.creationTime > 0 &&
    entry.affiliatedDomains.length === 1 &&
    entry.affiliatedDomains[0].signonRealm === realm;
  const matchesReceipt = (entry: NativeEntry) =>
    !!receipt &&
    receipt.origin === identity.origin &&
    receipt.username === identity.username &&
    entry.creationTime === receipt.creationTime &&
    owned(entry);
  const resultReceipt = (entry: NativeEntry): NativePasswordReceipt => ({
    ...identity,
    creationTime: entry.creationTime!,
  });
  const poll = async (predicate: (entries: NativeEntry[]) => boolean) => {
    const deadline = Date.now() + 2_000;
    for (;;) {
      const entries = await matching();
      if (predicate(entries)) return entries;
      if (Date.now() >= deadline) return;
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
    }
  };
  const entries = await matching();
  if (request.kind === 'inspect') {
    if (!entries.length) return { status: 'absent' };
    if (entries.length === 1 && matchesReceipt(entries[0]))
      return { status: 'present', receipt: resultReceipt(entries[0]) };
    return { status: 'conflict' };
  }
  if (request.kind === 'remove') {
    if (!entries.length) return { status: 'absent' };
    if (entries.length !== 1 || !matchesReceipt(entries[0])) return { status: 'conflict' };
    // An exact origin, username, creation time, single realm and device-store
    // membership must all match. Never remove an ambiguous or account entry.
    try {
      await api.removeCredential(entries[0].id, 'DEVICE');
      const verified = await poll((list) => list.length === 0);
      return verified ? { status: 'removed', receipt: receipt! } : { status: 'uncertain' };
    } catch {
      return { status: 'uncertain' };
    }
  }
  // Never adopt, overwrite or delete an independently saved matching entry.
  if (entries.length) return { status: 'conflict' };
  if (typeof request.password !== 'string' || !request.password)
    return { status: 'unavailable' };
  // Adding through the native management API can remove a site blocklist
  // exception. Respect the user's saving preference and exceptions instead.
  if (
    typeof chrome?.settingsPrivate?.getPref !== 'function' ||
    typeof api.getPasswordExceptionList !== 'function'
  )
    return { status: 'unavailable' };
  const preference = await chrome.settingsPrivate.getPref('credentials_enable_service');
  const exceptions = await api.getPasswordExceptionList();
  if (preference?.value !== true || !Array.isArray(exceptions))
    return { status: 'unavailable' };
  if (exceptions.some((entry) => entry.urls?.signonRealm === realm))
    return { status: 'conflict' };
  try {
    await api.addPassword({
      url: realm,
      username: identity.username,
      password: request.password,
      note: 'Managed by Agent Loom',
      useAccountStore: false,
    });
    const verified = await poll((list) => list.length > 0);
    if (!verified || verified.length !== 1 || !owned(verified[0]))
      return { status: 'uncertain' };
    return { status: 'created', receipt: resultReceipt(verified[0]) };
  } catch {
    // Chrome may have accepted the write before a transport failure.
    return { status: 'uncertain' };
  }
}

/**
 * Server-only native store boundary. Caller must supply a current verified
 * dedicated owner, a durable ownership journal, and a current authorization
 * check. Not exposed by browser_use; never use with existing/shared Chrome.
 * The caller must serialize this with all browser operations and keep the
 * native page outside model-visible snapshots.
 */
export async function useNativePasswordStore(
  owner: Owner,
  request: NativePasswordRequest,
  assertCurrent: () => void,
): Promise<NativePasswordResult> {
  if (
    !isOwnedBrowserEndpoint(owner.wsEndpoint) ||
    !Number.isSafeInteger(owner.pid) ||
    owner.pid <= 0 ||
    !validNativePasswordIdentity(request.identity) ||
    (request.kind !== 'inspect' && request.kind !== 'create' && request.kind !== 'remove') ||
    (request.kind === 'create' &&
      (typeof request.password !== 'string' ||
        !request.password ||
        request.password.length > 16_384)) ||
    (request.kind === 'remove' && !request.receipt)
  )
    return { status: 'unavailable' };
  let browser: BrowserConnection | undefined;
  let page: NativePage | undefined;
  let issued = false;
  let result: NativePasswordResult = { status: 'unavailable' };
  try {
    assertCurrent();
    const require = createRequire(import.meta.url);
    const { puppeteer } = await import(
      pathToFileURL(
        join(dirname(require.resolve('chrome-devtools-mcp/package.json')), 'build', 'src', 'third_party', 'index.js'),
      ).href
    );
    browser = (await puppeteer.connect({
      browserWSEndpoint: owner.wsEndpoint,
      defaultViewport: null,
      protocolTimeout: PROTOCOL_TIMEOUT,
    })) as BrowserConnection;
    const session = await browser.target().createCDPSession();
    try {
      const info = (await session.send('SystemInfo.getProcessInfo')) as {
        processInfo?: Array<{ type?: string; id?: number }>;
      };
      const pids = info.processInfo?.filter((entry) => entry.type === 'browser') ?? [];
      if (pids.length !== 1 || pids[0].id !== owner.pid) throw new Error('Unexpected owner.');
    } finally {
      await session.detach().catch(() => {});
    }
    assertCurrent();
    // A maintenance launch deliberately has no startup window. Keep a blank
    // tab alive so closing the temporary manager tab cannot exit Chrome
    // between reconciliation calls. The exact owned process is closed by
    // the caller before normal startup; no website is opened here.
    if (!(await browser.pages()).length) {
      const blank = await browser.newPage();
      if (blank.url() !== 'about:blank') throw new Error('Unexpected maintenance page.');
    }
    assertCurrent();
    page = await browser.newPage();
    await page.goto(MANAGER_URL, { waitUntil: 'domcontentloaded', timeout: PROTOCOL_TIMEOUT });
    if (page.url() !== MANAGER_URL) throw new Error('Unexpected native page.');
    assertCurrent();
    issued = request.kind !== 'inspect';
    result = await page.evaluate(nativeOperation, request);
  } catch {
    result = { status: issued ? 'uncertain' : 'unavailable' };
  } finally {
    try {
      await page?.close();
    } catch {
      // No native page may be left available to ordinary browser operations.
      // A caller receiving uncertain must close/fence its owned browser.
      result = { status: 'uncertain' };
    }
    try {
      await browser?.disconnect();
    } catch {
      result = { status: 'uncertain' };
    }
  }
  return result;
}
