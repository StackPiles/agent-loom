import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { startDedicatedChrome } from '../dist/server/browser-process.js';
import { chromeLaunchOptions, createBrowserControl } from '../dist/server/browser.js';
import { useNativePasswordStore } from '../dist/server/browser-native-password-store.js';

// Feasibility probe, NOT a production password-management tool.
// Only a newly created temporary profile and synthetic loopback credentials
// are accepted. No service registry, user's profile, or native save bubble is
// accessed; no password DB write is used. The lifecycle extension below
// exercises the server-only Chrome WebUI management boundary.
assert.equal(process.argv.length, 2, 'This probe accepts no arguments.');
assert.notEqual(process.getuid?.(), 0, 'Chrome must run with its sandbox as a normal desktop user.');
const root = await mkdtemp(join(tmpdir(), 'loom-native-password-probe-'));
const profileDir = join(root, 'profile');
const login = 'synthetic-loom-account@example.invalid';
const password = randomBytes(24).toString('hex');
const managedIdentity = {
  origin: 'https://loom-managed.example.invalid',
  username: 'synthetic-managed@example.invalid',
};
const managedPassword = randomBytes(24).toString('hex');
const rotatedPassword = randomBytes(24).toString('hex');
const passwordManagerUrl = 'chrome://password-manager/passwords';
const require = createRequire(import.meta.url);
const { puppeteer } = await import(
  pathToFileURL(
    join(dirname(require.resolve('chrome-devtools-mcp/package.json')), 'build', 'src', 'third_party', 'index.js'),
  ).href
);
const signal = AbortSignal.timeout(55_000);
let owner;
let browser;
let stage = 'start synthetic login server';
let signedIn = 0;
let loginPageRequests = 0;
const server = createServer(async (request, response) => {
  response.setHeader('cache-control', 'no-store');
  response.setHeader('content-type', 'text/html; charset=utf-8');
  if (request.method === 'POST' && request.url === '/login') {
    let text = '';
    for await (const chunk of request) {
      text += chunk.toString();
      if (text.length > 4096) {
        response.writeHead(413).end();
        return;
      }
    }
    const form = new URLSearchParams(text);
    if (form.get('username') === login && form.get('password') === password) {
      signedIn++;
      response.end('<h1 id="success">Synthetic sign-in succeeded</h1>');
    } else response.writeHead(403).end('<h1>Sign-in refused</h1>');
    return;
  }
  if (request.method === 'GET' && request.url === '/login') {
    loginPageRequests++;
    response.end('<!doctype html><html><head><title>Synthetic login</title></head><body><h1 id="activate">Sign in</h1><form method="post" action="/login"><label for="user">Username</label><input id="user" name="username" autocomplete="username"><label for="pass">Password</label><input id="pass" name="password" type="password" autocomplete="current-password"><button id="submit" type="submit">Sign in</button></form></body></html>');
    return;
  }
  response.writeHead(404).end();
});

async function start(maintenanceOnly = false) {
  const env = chromeLaunchOptions({
    dataDir: root,
    mode: 'dedicated',
    protectedOrigins: [],
    onClose() {},
  }).env;
  owner = await startDedicatedChrome({ profileDir, env, signal, maintenanceOnly });
  // startDedicatedChrome already verified the exact child's CDP endpoint.
  browser = await puppeteer.connect({
    browserWSEndpoint: owner.wsEndpoint,
    defaultViewport: null,
    protocolTimeout: 5_000,
  });
}

async function stop() {
  try {
    await browser?.disconnect();
  } finally {
    browser = undefined;
    if (owner) {
      await owner.close();
      owner = undefined;
    }
  }
}

async function native(request, assertCurrent = () => signal.throwIfAborted(), pid = owner.process.pid) {
  return useNativePasswordStore({ pid, wsEndpoint: owner.wsEndpoint }, request, assertCurrent);
}

function countDeviceCredentials(directory = profileDir) {
  const db = new DatabaseSync(join(directory, 'Default', 'Login Data'), { readOnly: true });
  try {
    return db.prepare(
      'SELECT count(*) AS entries FROM logins WHERE blacklisted_by_user = 0 AND length(password_value) > 0',
    ).get().entries;
  } finally {
    db.close();
  }
}


async function checkRuntimeIntegration(origin) {
  const runtimeProfile = join(root, 'runtime-profile');
  let currentRevision = 1;
  const serviceId = 'synthetic-runtime-service';
  const runtime = createBrowserControl({
    dataDir: join(root, 'runtime'),
    profileDir: runtimeProfile,
    getSettings: () => ({
      enabled: true,
      mode: 'dedicated',
      permission: 'allow',
      includeScreenshotsInModel: false,
    }),
    onChange() {},
    nativePasswordAuthority: (id) => id === serviceId && currentRevision
      ? { revision: currentRevision, identity: { origin, username: login }, resolve: () => password }
      : undefined,
  });
  const run = (command, binding) => runtime.execute(runtime.prepare(command, undefined, binding), signal);
  try {
    stage = 'runtime: authorized saved fill creates a native entry';
    await runtime.connect(signal);
    await run({ operation: 'open', url: origin + '/login' });
    const tab = runtime.status().tabs.find((item) => item.url === origin + '/login');
    assert.ok(tab);
    const observed = await run({ operation: 'snapshot', pageId: tab.pageId });
    const stateId = /^State ID: ([a-f0-9-]+)$/m.exec(observed.text)?.[1];
    const uid = /^\s*uid=([\w-]+) textbox "Password"/m.exec(observed.text)?.[1];
    assert.ok(stateId && uid);
    const result = await run(
      { operation: 'fill', pageId: tab.pageId, uid, stateId },
      { origin, resolve: () => password, nativeService: { serviceId, revision: currentRevision } },
    );
    assert.ok(!result.text.includes(password));
    assert.match(result.text, /Chrome also saved this credential locally/);
    await runtime.suspend();
    assert.equal(countDeviceCredentials(runtimeProfile), 1);

    stage = 'runtime: unchanged registry retains native session and entry';
    await run({ operation: 'tabs' });
    assert.ok(runtime.status().tabs.some((item) => item.url === origin + '/login'));
    stage = 'runtime: revoked registry fences live control before another action';
    currentRevision = 0;
    await assert.rejects(run({ operation: 'tabs' }), /credential reconciliation/);
    assert.equal(runtime.status().state, 'error');
    stage = 'runtime: next startup removes revoked credential before normal connection';
    await run({ operation: 'tabs' });
    await runtime.suspend();
    assert.equal(countDeviceCredentials(runtimeProfile), 0);
    console.log('Native runtime probe: authorized fill, persistent entry, restored tab, live fence and maintenance cleanup passed.');
  } finally {
    await runtime.shutdown();
  }
}

// Use only the actual visible WebUI controls. These fixed selectors are based
// on Chromium's password-manager templates, not a model/page-selected target.
const section = 'password-manager-app >>> passwords-section';
const dialog = section + ' >>> add-password-dialog';
const field = (id) => dialog + ' >>> #' + id + ' >>> input';

try {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const origin = 'http://127.0.0.1:' + server.address().port;
  stage = 'launch verified isolated Chrome';
  await start();
  const page = await browser.newPage();
  page.setDefaultTimeout(7_000);
  stage = 'open native password-manager Add dialog';
  await page.goto(passwordManagerUrl, { waitUntil: 'domcontentloaded' });
  assert.equal(page.url(), passwordManagerUrl);
  const add = await page.waitForSelector(section + ' >>> #addPasswordButton', { visible: true });
  await add.click();
  stage = 'fill fixed native password-manager fields';
  const site = await page.waitForSelector(field('websiteInput'), { visible: true });
  const user = await page.waitForSelector(field('usernameInput'), { visible: true });
  const pass = await page.waitForSelector(field('passwordInput'), { visible: true });
  assert.equal(await pass.evaluate((element) => element.type), 'password');
  const picker = await page.$(dialog + ' >>> #storePicker');
  if (picker && await picker.evaluate((element) => !element.hidden && element.getClientRects().length > 0)) {
    assert.deepEqual(await picker.select('DEVICE'), ['DEVICE']);
    assert.equal(await picker.evaluate((element) => element.value), 'DEVICE');
  }
  assert.equal(page.url(), passwordManagerUrl);
  await site.type(origin);
  await user.type(login);
  await pass.type(password);
  // No password is retrieved from Chrome. Only verify that the public Add
  // button is enabled, then click it and wait for its dialog to close.
  stage = 'save synthetic credential via Chrome native UI';
  const save = await page.waitForSelector(dialog + ' >>> #addButton', { visible: true });
  const deadline = Date.now() + 4_000;
  while (await save.evaluate((element) => element.disabled)) {
    assert.ok(Date.now() < deadline, 'Native save button remained disabled.');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(page.url(), passwordManagerUrl);
  await save.click();
  await page.waitForSelector(dialog, { hidden: true });
  await page.close();
  stage = 'close Chrome and verify device-store entry count';
  await stop();
  assert.equal(countDeviceCredentials(), 1);
  stage = 'restart the same dedicated profile';
  await start();
  const restored = await browser.newPage();
  restored.setDefaultTimeout(7_000);
  await restored.goto(origin + '/login', { waitUntil: 'domcontentloaded' });
  // A real page click activates native autofill without typing either field.
  stage = 'verify native autofill without Loom filling login fields';
  await restored.click('#activate');
  await restored.waitForFunction(
    (expectedUser, expectedPassword) =>
      document.querySelector('#user')?.value === expectedUser &&
      document.querySelector('#pass')?.value === expectedPassword,
    { timeout: 7_000 },
    login,
    password,
  );
  stage = 'submit one synthetic sign-in with autofilled values';
  await Promise.all([
    restored.waitForNavigation({ waitUntil: 'domcontentloaded' }),
    restored.click('#submit'),
  ]);
  assert.ok(await restored.$('#success'));
  assert.equal(signedIn, 1);
  await restored.close();

  // An independently created credential must not be adopted or overwritten.
  stage = 'refuse an existing independently saved native credential';
  const independent = { origin, username: login };
  assert.equal((await native({ kind: 'inspect', identity: independent })).status, 'conflict');
  assert.equal(
    (await native({ kind: 'create', identity: independent, password: rotatedPassword })).status,
    'conflict',
  );
  assert.equal(
    (await native({ kind: 'remove', identity: independent, receipt: { ...independent, creationTime: 1 } })).status,
    'conflict',
  );
  stage = 'reject a revoked authorization and mismatched Chrome PID';
  const request = { kind: 'create', identity: managedIdentity, password: managedPassword };
  assert.equal((await native(request, () => { throw new Error('Revoked'); })).status, 'unavailable');
  assert.equal((await native(request, () => {}, owner.process.pid + 1)).status, 'unavailable');
  assert.equal((await native({ kind: 'inspect', identity: managedIdentity })).status, 'absent');
  stage = 'respect disabled Chrome password saving';
  const settingsPage = await browser.newPage();
  await settingsPage.goto(passwordManagerUrl, { waitUntil: 'domcontentloaded' });
  assert.equal(settingsPage.url(), passwordManagerUrl);
  // Change only the disposable fixture's preference through the native API.
  assert.equal(await settingsPage.evaluate(() => chrome.settingsPrivate.setPref('credentials_enable_service', false)), true);
  assert.equal((await native(request)).status, 'unavailable');
  assert.equal((await native({ kind: 'inspect', identity: managedIdentity })).status, 'absent');
  assert.equal(await settingsPage.evaluate(() => chrome.settingsPrivate.setPref('credentials_enable_service', true)), true);
  await settingsPage.close();
  stage = 'create a device-only managed entry and verify its metadata receipt';
  const created = await native(request);
  assert.equal(created.status, 'created');
  assert.equal((await native({ kind: 'inspect', identity: managedIdentity, receipt: created.receipt })).status, 'present');
  assert.equal((await native(request)).status, 'conflict');
  stage = 'reject an incorrect ownership receipt and rotate the managed entry';
  const wrong = { ...created.receipt, creationTime: created.receipt.creationTime + 1 };
  assert.equal((await native({ kind: 'remove', identity: managedIdentity, receipt: wrong })).status, 'conflict');
  assert.equal((await native({ kind: 'remove', identity: managedIdentity, receipt: created.receipt })).status, 'removed');
  const rotated = await native({ ...request, password: rotatedPassword });
  assert.equal(rotated.status, 'created');
  assert.notEqual(rotated.receipt.creationTime, created.receipt.creationTime);
  // Leave a real web tab open so the next launch would ordinarily restore it.
  const staleTab = await browser.newPage();
  await staleTab.goto(origin + '/login', { waitUntil: 'domcontentloaded' });
  await stop();
  assert.equal(countDeviceCredentials(), 2);
  stage = 'maintenance startup must not restore a web tab before credential cleanup';
  const requestsBeforeMaintenance = loginPageRequests;
  await start(true);
  assert.ok((await browser.pages()).every((page) => !/^https?:/.test(page.url())));
  const keepAlive = await browser.newPage();
  assert.equal(keepAlive.url(), 'about:blank');
  assert.ok((await browser.pages()).every((page) => !/^https?:/.test(page.url())));
  assert.equal(loginPageRequests, requestsBeforeMaintenance);
  stage = 'verify managed ownership after restart and remove only that entry';
  assert.equal((await native({ kind: 'inspect', identity: managedIdentity, receipt: rotated.receipt })).status, 'present');
  assert.equal((await native({ kind: 'remove', identity: managedIdentity, receipt: created.receipt })).status, 'conflict');
  assert.equal((await native({ kind: 'remove', identity: managedIdentity, receipt: rotated.receipt })).status, 'removed');
  assert.equal((await native({ kind: 'inspect', identity: managedIdentity })).status, 'absent');
  assert.equal((await native({ kind: 'inspect', identity: independent })).status, 'conflict');
  assert.equal(loginPageRequests, requestsBeforeMaintenance);
  assert.ok((await browser.pages()).every((page) => !/^https?:/.test(page.url())));
  await stop();
  assert.equal(countDeviceCredentials(), 1);
  console.log('Native maintenance startup probe: no previous web tab loaded before credential cleanup.');
  console.log('Native password probe: device-local save, restart, autofill and one synthetic sign-in passed.');
  console.log('Native managed store probe: PID and authorization checks, duplicate refusal, ownership receipt rotation, restart and scoped removal passed.');
  await checkRuntimeIntegration(origin);
} catch {
  // Keep only fixed stage names, never raw Puppeteer errors or field values.
  console.error('Native password probe failed during: ' + stage);
  process.exitCode = 1;
} finally {
  try {
    await stop();
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(() => resolve()));
    if (!owner) await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
}
