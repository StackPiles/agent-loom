import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  chromeLaunchOptions,
  createBrowserControl,
  createChromePeer,
  type BrowserCommand,
  type BrowserCredentialBinding,
  type BrowserMcpResult,
  type BrowserPeer,
  type BrowserPeerOptions,
} from '../src/server/browser.js';
import type { BrowserSettings } from '../src/shared/types.js';
import { prepareBrowserUploads } from '../src/server/browser-uploads.js';
import { createBrowserUploadStorage } from '../src/server/browser-upload-storage.js';
import { readBrowserUploadProcesses } from '../src/server/browser-upload-processes.js';
import type { BrowserOwnerFactory } from '../src/server/browser-owner.js';

type Call = { name: string; args: Record<string, unknown> };
type Tree = Record<string, unknown> & { children?: Tree[] };
const tinyPng =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aMV0AAAAASUVORK5CYII=';

function tree(id = 1): Tree {
  return {
    id: `${id}_0`,
    role: 'RootWebArea',
    name: 'Fixture',
    children: [
      { id: `${id}_1`, role: 'button', name: 'Send report' },
      { id: `${id}_2`, role: 'textbox', name: 'Message', value: '', focused: true },
    ],
  };
}

class FakePeer implements BrowserPeer {
  calls: Call[] = [];
  pages = [{ id: 1, url: 'https://example.test/mail', title: 'Mailbox' }];
  trees = new Map<number, Tree>([[1, tree()]]);
  dialogs = new Map<number, Record<string, unknown>>();
  closed = 0;
  active = 0;
  maximum = 0;
  textOnly = false;
  reconnected = false;
  image: BrowserMcpResult = { content: [{ type: 'image', data: tinyPng, mimeType: 'image/png' }] };
  beforeCall?: (call: Call, signal: AbortSignal) => Promise<void> | void;
  async callTool(
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<BrowserMcpResult> {
    const call = { name, args: structuredClone(args) };
    this.calls.push(call);
    this.maximum = Math.max(this.maximum, ++this.active);
    try {
      await this.beforeCall?.(call, signal);
      signal.throwIfAborted();
      const id = args.pageId as number;
      if (name === 'list_pages')
        return this.textOnly
          ? {
              content: [
                {
                  type: 'text',
                  text:
                    '# list_pages response\n## Pages\n' +
                    this.pages
                      .map(
                        (p) => `${p.id}: ${p.title} (${p.url})${p.id === 1 ? ' [selected]' : ''}`,
                      )
                      .join('\n'),
                },
              ],
            }
          : {
              content: [],
              structuredContent: {
                pages: structuredClone(this.pages),
                reconnected: this.reconnected,
              },
            };
      if (name === 'take_snapshot') {
        const dialog = this.dialogs.get(id);
        if (dialog)
          return {
            isError: true,
            content: [{ type: 'text', text: 'A dialog is blocking the page.' }],
            structuredContent: { dialog },
          };
        const snapshot = this.trees.get(id)!;
        return this.textOnly
          ? {
              content: [
                {
                  type: 'text',
                  text: `uid=${id}_0 RootWebArea "Fixture"\n  uid=${id}_1 button "Send report"\n  uid=${id}_2 textbox "Message" value="" focused`,
                },
              ],
            }
          : { content: [], structuredContent: { snapshot: structuredClone(snapshot) } };
      }
      if (name === 'take_screenshot') return this.image;
      if (name === 'new_page') {
        const next = Math.max(0, ...this.pages.map((p) => p.id)) + 1;
        this.pages.push({ id: next, url: String(args.url), title: 'New tab' });
        this.trees.set(next, tree(next));
      }
      if (name === 'navigate_page') this.pages.find((p) => p.id === id)!.url = String(args.url);
      if (name === 'fill') this.trees.get(id)!.children![1].value = args.value;
      if (name === 'close_page') this.pages = this.pages.filter((p) => p.id !== id);
      if (name === 'handle_dialog') this.dialogs.delete(id);
      return { content: [{ type: 'text', text: `Completed ${name}` }] };
    } finally {
      this.active--;
    }
  }
  async close() {
    this.closed++;
  }
}

async function fixture(
  t: TestContext,
  overrides: Partial<Parameters<typeof createBrowserControl>[0]> = {},
) {
  const dataDir = await mkdtemp(join(tmpdir(), 'loom-browser-service-'));
  const settings: BrowserSettings = {
    enabled: true,
    mode: 'existing',
    permission: 'auto',
    includeScreenshotsInModel: false,
  };
  const peer = new FakePeer();
  let created = 0;
  let changed = 0;
  let connection: BrowserPeerOptions | undefined;
  const mcpPid = 1_000_000_001;
  const chromePid = 1_000_000_002;
  let chromeEnded = false;
  let chromeSurvivesClose = false;
  const uploadStorage = createBrowserUploadStorage({
    dataDir,
    getSettings: () => settings,
    processAlive: (pid) => {
      if (pid === mcpPid) return peer.closed < created;
      if (pid === chromePid)
        return (
          !chromeEnded &&
          (chromeSurvivesClose || settings.mode === 'existing' || peer.closed < created)
        );
      return true;
    },
  });
  const service = createBrowserControl({
    dataDir,
    getSettings: () => settings,
    onChange: () => changed++,
    uploadStorage,
    peerFactory: async (options) => {
      created++;
      connection = options;
      if (options.uploadRoot && options.uploadToken)
        await writeFile(
          join(options.uploadRoot, 'chrome-processes.json'),
          JSON.stringify({
            version: 1,
            token: options.uploadToken,
            mcpPid,
            browsers: [{ pid: chromePid, exited: false }],
          }),
        );
      return peer;
    },
    ...overrides,
  });
  t.after(async () => {
    await service.shutdown();
    await uploadStorage.shutdown();
    await rm(dataDir, { recursive: true, force: true });
  });
  const run = (
    command: BrowserCommand,
    signal = new AbortController().signal,
    check?: () => void,
  ) => service.execute(service.prepare(command), signal, check);
  const observe = async (pageId = 1) => {
    const result = await run({ operation: 'snapshot', pageId });
    const stateId = /State ID: ([a-f0-9-]+)/.exec(result.text)?.[1];
    assert.ok(stateId, result.text);
    return { stateId, result };
  };
  return {
    dataDir,
    settings,
    peer,
    service,
    run,
    observe,
    created: () => created,
    changed: () => changed,
    connection: () => connection!,
    uploadStorage,
    endChrome: () => {
      chromeEnded = true;
    },
    retainChromeAfterClose: () => {
      chromeSurvivesClose = true;
    },
  };
}

async function until(check: () => boolean) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await delay(5);
  }
  assert.fail('Fixture condition did not become true.');
}

async function uploadFixture(t: TestContext, mode: BrowserSettings['mode'] = 'existing') {
  const f = await fixture(t);
  f.settings.mode = mode;
  const workspace = join(f.dataDir, 'workspace');
  await mkdir(join(workspace, 'second'), { recursive: true });
  const paths = ['資料 データ.bin', 'second/資料 データ.bin'];
  const contents = [Buffer.from([0, 255, 128, 10, 13, 42]), Buffer.from('second upload\n日本語')];
  for (const [index, path] of paths.entries())
    await writeFile(join(workspace, path), contents[index]);
  await f.run({ operation: 'tabs' });
  const { stateId } = await f.observe();
  const command: BrowserCommand = {
    operation: 'upload_file',
    pageId: 1,
    stateId,
    uid: '1_1',
    filePaths: paths,
  };
  const uploads = await prepareBrowserUploads(workspace, paths);
  return { ...f, workspace, paths, contents, command, uploads };
}

test('upload uses verified private copies and preserves filenames and binary bytes for later form submission', async (t) => {
  const f = await uploadFixture(t);
  const plan = f.service.prepare(f.command, f.uploads);
  assert.match(plan.summary, /send.*immediately/i);
  assert.match(plan.target, /example.test\/mail/);
  assert.match(plan.target, /Send report/);
  assert.deepEqual(
    plan.args.uploads,
    f.uploads.files.map(({ data: _data, ...receipt }) => receipt),
  );
  assert.ok(!JSON.stringify(plan.args).includes(f.workspace));
  const result = await f.service.execute(plan, new AbortController().signal);
  const call = f.peer.calls.find((entry) => entry.name === 'upload_file');
  assert.ok(call);
  const staged = call.args.filePaths as string[];
  assert.equal(staged.length, 2);
  assert.equal(
    new Set(staged).size,
    2,
    'Equal basenames are kept in separate staging directories.',
  );
  assert.deepEqual(
    { ...call.args, filePaths: [] },
    { pageId: 1, uid: '1_1', filePaths: [], includeSnapshot: false },
  );
  for (const [index, file] of staged.entries()) {
    assert.equal(basename(file), '資料 データ.bin');
    assert.ok(file.startsWith(f.connection().uploadRoot!));
    assert.deepEqual(await readFile(file), f.contents[index]);
    await writeFile(join(f.workspace, f.paths[index]), Buffer.alloc(0));
    assert.deepEqual(
      await readFile(file),
      f.contents[index],
      'Changing the original cannot change selected bytes.',
    );
    assert.ok(!result.text.includes(file));
  }
  assert.match(result.text, /File selection completed/);
  assert.match(result.text, /does not confirm final delivery/);
  assert.match(result.text, /State ID:/);
  assert.equal(f.peer.calls.filter((entry) => entry.name === 'fill').length, 0);
  await f.service.disconnect();
  for (const [index, file] of staged.entries())
    assert.deepEqual(
      await readFile(file),
      f.contents[index],
      'Existing Chrome remains able to read after MCP detaches.',
    );
  f.endChrome();
  await f.uploadStorage.sweep();
  await assert.rejects(stat(f.connection().uploadRoot!), { code: 'ENOENT' });
});

test('dedicated Chrome upload copies are cleaned after its recorded processes exit', async (t) => {
  const f = await uploadFixture(t, 'dedicated');
  await f.service.execute(f.service.prepare(f.command, f.uploads), new AbortController().signal);
  const uploadRoot = f.connection().uploadRoot!;
  assert.ok((await stat(uploadRoot)).isDirectory());
  const oldClose = f.peer.close.bind(f.peer);
  f.peer.close = async () => {
    assert.ok((await stat(uploadRoot)).isDirectory(), 'Files must exist until Chrome has closed.');
    await oldClose();
  };
  await f.service.disconnect();
  await assert.rejects(stat(uploadRoot), { code: 'ENOENT' });
});

test('closing the MCP transport does not remove copies used by a surviving Chrome process', async (t) => {
  const f = await uploadFixture(t, 'dedicated');
  f.retainChromeAfterClose();
  await f.service.execute(f.service.prepare(f.command, f.uploads), new AbortController().signal);
  const paths = f.peer.calls.find((call) => call.name === 'upload_file')!.args
    .filePaths as string[];
  await f.service.disconnect();
  assert.deepEqual(await readFile(paths[0]), f.contents[0]);
  f.endChrome();
  await f.uploadStorage.sweep();
  await assert.rejects(stat(f.connection().uploadRoot!), { code: 'ENOENT' });
});

test('manual Chrome exit reclaims its copies while the MCP connection stays open', async (t) => {
  const f = await uploadFixture(t, 'dedicated');
  await f.service.execute(f.service.prepare(f.command, f.uploads), new AbortController().signal);
  const paths = f.peer.calls.find((call) => call.name === 'upload_file')!.args
    .filePaths as string[];
  f.endChrome();
  await f.uploadStorage.sweep();
  await assert.rejects(stat(paths[0]), { code: 'ENOENT' });
  assert.equal(f.peer.closed, 0);
  assert.equal(f.service.status().state, 'connected');
  assert.ok((await stat(f.connection().uploadRoot!)).isDirectory());
});

test('a live upload-limit reduction during page revalidation prevents attachment', async (t) => {
  const f = await uploadFixture(t);
  const plan = f.service.prepare(f.command, f.uploads);
  f.peer.beforeCall = (call) => {
    if (call.name === 'take_snapshot') f.settings.uploadMaxFiles = 1;
  };
  await assert.rejects(f.service.execute(plan, new AbortController().signal), /at most 1 file/i);
  assert.equal(f.peer.calls.filter((call) => call.name === 'upload_file').length, 0);
});

test('upload requires vetted files, observed elements and fresh page state', async (t) => {
  const f = await uploadFixture(t);
  assert.throws(() => f.service.prepare(f.command), /Prepare the workspace upload files/);
  assert.throws(
    () => f.service.prepare({ ...f.command, filePaths: undefined }, f.uploads),
    /requires filePaths/,
  );
  assert.throws(
    () => f.service.prepare({ ...f.command, uid: undefined }, f.uploads),
    /element uid/,
  );
  assert.throws(
    () => f.service.prepare({ ...f.command, uid: 'missing' }, f.uploads),
    /not in the latest/,
  );
  assert.throws(
    () => f.service.prepare({ ...f.command, stateId: undefined }, f.uploads),
    /stale or missing/,
  );
  assert.throws(
    () => f.service.prepare({ ...f.command, filePaths: ['another.bin'] }, f.uploads),
    /Prepare the workspace/,
  );
  assert.throws(
    () => f.service.prepare({ operation: 'fill', pageId: 1, uid: '1_2', filePaths: f.paths }),
    /only supported/,
  );
  const plan = f.service.prepare(f.command, f.uploads);
  f.peer.trees.get(1)!.children![0].name = 'Different destination';
  await assert.rejects(
    f.service.execute(plan, new AbortController().signal),
    /target element.*changed/i,
  );
  assert.equal(f.peer.calls.filter((entry) => entry.name === 'upload_file').length, 0);
});

test('a source changed while approval was pending never reaches Chrome upload', async (t) => {
  const f = await uploadFixture(t);
  const plan = f.service.prepare(f.command, f.uploads);
  await writeFile(join(f.workspace, f.paths[0]), Buffer.from([0, 254, 128, 10, 13, 42]));
  await assert.rejects(
    f.service.execute(plan, new AbortController().signal),
    /changed after inspection/i,
  );
  assert.equal(f.peer.calls.filter((entry) => entry.name === 'upload_file').length, 0);
});

test('upload refuses mutations to reviewed metadata or retained file bytes', async (t) => {
  for (const alter of ['metadata', 'bytes'] as const) {
    const f = await uploadFixture(t);
    const plan = f.service.prepare(f.command, f.uploads);
    if (alter === 'metadata') f.uploads.files[0].name = 'different.bin';
    else f.uploads.files[0].data[1] ^= 1;
    await assert.rejects(
      f.service.execute(plan, new AbortController().signal),
      /changed|modified/i,
    );
    assert.equal(f.peer.calls.filter((entry) => entry.name === 'upload_file').length, 0);
  }
});

test('upload diagnostics hide staging paths and retain files after uncertain existing-Chrome errors', async (t) => {
  const f = await uploadFixture(t);
  let staged: string[] = [];
  f.peer.beforeCall = (call) => {
    if (call.name === 'upload_file') {
      staged = call.args.filePaths as string[];
      throw new Error(`Could not finish uploading ${staged[0]}`);
    }
  };
  await assert.rejects(
    f.service.execute(f.service.prepare(f.command, f.uploads), new AbortController().signal),
    (error: Error) => {
      assert.match(error.message, /Could not finish uploading 資料 データ.bin/);
      assert.ok(!error.message.includes(f.dataDir));
      return true;
    },
  );
  await f.service.disconnect();
  assert.equal(staged.length, 2);
  assert.deepEqual(await readFile(staged[0]), f.contents[0]);
});

test('an uncertain dedicated-Chrome close retains its issued upload copies', async (t) => {
  const f = await uploadFixture(t, 'dedicated');
  await f.service.execute(f.service.prepare(f.command, f.uploads), new AbortController().signal);
  const uploadRoot = f.connection().uploadRoot!;
  f.peer.close = async () => {
    throw new Error('Chrome process status unknown');
  };
  await f.service.disconnect();
  assert.ok((await stat(uploadRoot)).isDirectory());
});

test('upload storage failures report a useful code without private staging paths', async (t) => {
  const f = await uploadFixture(t);
  const plan = f.service.prepare(f.command, f.uploads);
  await rm(f.connection().uploadRoot!, { recursive: true, force: true });
  await assert.rejects(f.service.execute(plan, new AbortController().signal), (error: Error) => {
    assert.match(error.message, /upload (?:storage|copies).*\(ENOENT\)/i);
    assert.ok(!error.message.includes(f.dataDir));
    assert.ok(!error.message.includes('session-'));
    return true;
  });
  assert.equal(f.peer.calls.filter((entry) => entry.name === 'upload_file').length, 0);
});

test('MCP upload errors are redacted before bounding the diagnostic text', async (t) => {
  const f = await uploadFixture(t);
  const originalCall = f.peer.callTool.bind(f.peer);
  f.peer.callTool = async (name, args, signal) => {
    if (name === 'upload_file')
      return {
        isError: true,
        content: [{ type: 'text', text: 'x'.repeat(3990) + (args.filePaths as string[])[0] }],
      };
    return originalCall(name, args, signal);
  };
  await assert.rejects(
    f.service.execute(f.service.prepare(f.command, f.uploads), new AbortController().signal),
    (error: Error) => {
      assert.equal(error.message.length, 4000);
      assert.ok(!error.message.includes(f.dataDir.slice(0, 10)));
      assert.match(error.message, /資料/);
      return true;
    },
  );
});

test('fixed Chrome launch configuration isolates profile, disables telemetry and does not inherit model credentials', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'loom-browser-launch-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const desktopEnvironment = {
    LANG: 'ja_JP.UTF-8',
    LANGUAGE: 'ja:en',
    LC_ALL: 'ja_JP.UTF-8',
    LC_CTYPE: 'ja_JP.UTF-8',
    DISPLAY: ':196',
    XAUTHORITY: join(dataDir, 'test-xauthority'),
    WAYLAND_DISPLAY: 'wayland-test',
    XDG_RUNTIME_DIR: join(dataDir, 'runtime'),
    DBUS_SESSION_BUS_ADDRESS: 'unix:path=/test/session-bus',
    XDG_CURRENT_DESKTOP: 'GNOME',
    DESKTOP_SESSION: 'gnome',
    GNOME_DESKTOP_SESSION_ID: 'test-desktop',
    KDE_FULL_SESSION: 'true',
    KDE_SESSION_VERSION: '6',
  };
  const testEnvironment = {
    ...desktopEnvironment,
    LOOM_MODEL_API_KEY: 'should-not-reach-chrome',
    OPENAI_API_KEY: 'should-not-reach-chrome-either',
  };
  const previous = new Map(Object.keys(testEnvironment).map((name) => [name, process.env[name]]));
  Object.assign(process.env, testEnvironment);
  t.after(() => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  const options: BrowserPeerOptions = {
    dataDir,
    mode: 'existing',
    protectedOrigins: ['http://localhost:3210'],
    onClose() {},
  };
  const launch = chromeLaunchOptions(options);
  assert.equal(launch.command, process.execPath);
  assert.ok(launch.args.some((arg) => /browser-peer-launcher\.[tj]s$/.test(arg)));
  assert.ok(
    launch.args.some((arg) =>
      /chrome-devtools-mcp[/\\]build[/\\]src[/\\]bin[/\\]chrome-devtools-mcp\.js$/.test(arg),
    ),
  );
  for (const flag of [
    '--auto-connect',
    '--no-usage-statistics',
    '--no-performance-crux',
    '--no-javascript-evaluation',
    '--no-file-navigations',
    '--page-id-routing',
    '--experimental-structured-content',
  ])
    assert.ok(launch.args.includes(flag), flag);
  assert.ok(
    !launch.args.some((arg) => /(?:blocked|allowed)-url-pattern/.test(arg)),
    'Owner tabs must not inherit browser-wide URL interception.',
  );
  assert.equal(launch.env.LOOM_MODEL_API_KEY, undefined);
  assert.equal(launch.env.OPENAI_API_KEY, undefined);
  for (const [name, value] of Object.entries(desktopEnvironment))
    assert.equal(launch.env[name], value);
  assert.equal(launch.env.NODE_OPTIONS, undefined);
  assert.equal(launch.env.CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS, '1');
  assert.equal(launch.env.CHROME_DEVTOOLS_MCP_NO_CONFIG_DISCOVERY, '1');
  const dedicated = chromeLaunchOptions({ ...options, mode: 'dedicated' });
  for (const [name, value] of Object.entries(desktopEnvironment))
    assert.equal(dedicated.env[name], value);
  assert.equal(dedicated.env.LOOM_BROWSER_DEDICATED_PROFILE, join(dataDir, 'browser-profile'));
  assert.equal(launch.env.LOOM_BROWSER_DEDICATED_PROFILE, undefined);
  assert.ok(!dedicated.args.some((arg) => /user-data-dir|headless|channel=/.test(arg)));
  assert.ok(!dedicated.args.includes('--auto-connect'));
  assert.ok(!dedicated.args.some((arg) => arg.includes('--no-sandbox')));
  assert.ok(!dedicated.args.some((arg) => /(?:blocked|allowed)-url-pattern/.test(arg)));
});

test('Chrome uses a UTF-8 Linux fallback only when the file-path locale is unspecified', () => {
  const names = ['LANG', 'LANGUAGE', 'LC_ALL', 'LC_CTYPE'];
  const previous = new Map(names.map((name) => [name, process.env[name]]));
  const options: BrowserPeerOptions = {
    dataDir: tmpdir(),
    mode: 'dedicated',
    protectedOrigins: [],
    onClose() {},
  };
  try {
    for (const name of names) delete process.env[name];
    assert.equal(
      chromeLaunchOptions(options).env.LANG,
      process.platform === 'linux' ? 'C.UTF-8' : undefined,
    );
    process.env.LC_CTYPE = 'en_US.UTF-8';
    assert.equal(chromeLaunchOptions(options).env.LC_CTYPE, 'en_US.UTF-8');
    assert.equal(chromeLaunchOptions(options).env.LANG, undefined);
    delete process.env.LC_CTYPE;
    process.env.LC_ALL = 'C';
    assert.equal(chromeLaunchOptions(options).env.LC_ALL, 'C');
    assert.equal(chromeLaunchOptions(options).env.LANG, undefined);
    delete process.env.LC_ALL;
    process.env.LANG = 'en_GB.UTF-8';
    assert.equal(chromeLaunchOptions(options).env.LANG, 'en_GB.UTF-8');
    process.env.LANG = '() { injected; }';
    assert.equal(
      chromeLaunchOptions(options).env.LANG,
      process.platform === 'linux' ? 'C.UTF-8' : undefined,
    );
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test(
  'pinned MCP initializes and advertises the required tool schemas without launching Chrome',
  { timeout: 20_000 },
  async (t) => {
    const dataDir = await mkdtemp(join(tmpdir(), 'loom-browser-handshake-'));
    t.after(() => rm(dataDir, { recursive: true, force: true }));
    const uploadRoot = join(dataDir, 'uploads');
    await mkdir(uploadRoot);
    const uploadToken = 'handshake-test-ownership';
    const peer = await createChromePeer(
      {
        dataDir,
        uploadRoot,
        uploadToken,
        mode: 'existing',
        protectedOrigins: ['http://localhost:3210'],
        onClose() {},
      },
      AbortSignal.timeout(15_000),
    );
    const proof = await readBrowserUploadProcesses(uploadRoot, uploadToken);
    assert.ok(proof);
    assert.notEqual(proof.mcpPid, process.pid);
    assert.deepEqual(proof.browsers, [], 'A tool handshake must not launch or attach Chrome.');
    await peer.close();
    await peer.close();
  },
);

test('prepare and status do no I/O; disabled/denied settings and explicit disconnect prevent lazy connection', async (t) => {
  const f = await fixture(t);
  f.service.prepare({ operation: 'tabs' });
  f.service.status();
  assert.equal(f.created(), 0);
  f.settings.enabled = false;
  assert.throws(() => f.service.prepare({ operation: 'tabs' }), /disabled/);
  await assert.rejects(f.service.connect(), /disabled/);
  f.settings.enabled = true;
  f.settings.permission = 'deny';
  assert.throws(
    () => f.service.prepare({ operation: 'open', url: 'https://example.test' }),
    /disabled/,
  );
  f.settings.permission = 'auto';
  const tabs = await f.run({ operation: 'tabs' });
  assert.match(tabs.text, /Mailbox/);
  assert.equal(f.created(), 1);
  assert.equal(f.service.status().state, 'connected');
  const stale = f.service.prepare({ operation: 'snapshot', pageId: 1 });
  await f.service.disconnect();
  assert.equal(f.peer.closed, 1);
  assert.equal(f.service.status().tabs.length, 0);
  assert.throws(() => f.service.prepare({ operation: 'tabs' }), /disconnected by the user/);
  await f.service.connect();
  await assert.rejects(f.service.execute(stale, new AbortController().signal), /reconnected/);
  await f.service.disconnect();
  f.settings.enabled = false;
  f.service.status();
  f.settings.enabled = true;
  await f.run({ operation: 'tabs' });
  assert.equal(f.created(), 3);
});

test('control surfaces, internal URLs, credentials and browser shortcuts are blocked before Chrome acts', async (t) => {
  const f = await fixture(t);
  f.service.protectOrigin('http://localhost:4567/settings');
  for (const url of [
    'file:///tmp/secret',
    'data:text/html,hello',
    'javascript:alert(1)',
    'chrome://settings/',
    'https://user:password@example.test',
    'http://localhost:3210/',
    'http://localhost.:3210/',
    'http://127.0.0.2:3210/',
    'http://[::ffff:127.0.0.1]:3210/',
    'http://localhost:4567/#settings',
  ])
    assert.throws(() => f.service.prepare({ operation: 'open', url }));
  f.peer.pages.push(
    { id: 2, url: 'http://localhost:4567/approval', title: 'Approve bot' },
    { id: 3, url: 'https://user:password@example.test', title: 'Credential tab' },
    { id: 4, url: 'chrome://settings/', title: 'Chrome settings' },
  );
  await f.run({ operation: 'tabs' });
  assert.ok(
    f.service
      .status()
      .tabs.slice(1)
      .every((tab) => tab.protected),
  );
  assert.ok(!JSON.stringify(f.service.status()).includes('password'));
  for (const pageId of [2, 3, 4])
    assert.throws(() => f.service.prepare({ operation: 'snapshot', pageId }), /cannot be operated/);
  for (const key of ['Control+L', 'Meta+L', 'F12', 'Control+Shift+J', 'Control+V'])
    assert.throws(
      () => f.service.prepare({ operation: 'press_key', pageId: 1, key }),
      /Browser\/DevTools shortcuts/,
    );
  assert.throws(() => f.service.prepare({ operation: 'click', uid: '1_1' }), /pageId/);
  assert.throws(
    () => f.service.prepare({ operation: 'click', pageId: 1, uid: '1_1' }),
    /state is stale/,
  );
  assert.ok(f.peer.calls.every((call) => call.name === 'list_pages'));
});

test('a page that navigates to Loom during capture cannot return a snapshot or screenshot', async (t) => {
  const f = await fixture(t);
  await f.run({ operation: 'tabs' });
  for (const operation of ['snapshot', 'screenshot'] as const) {
    f.peer.beforeCall = (call) => {
      if (call.name === (operation === 'snapshot' ? 'take_snapshot' : 'take_screenshot'))
        f.peer.pages[0].url = 'http://localhost:3210/approval';
    };
    await assert.rejects(f.run({ operation, pageId: 1 }), /cannot be operated/);
    assert.equal(f.service.status().tabs[0].protected, true);
    f.peer.beforeCall = undefined;
    f.peer.pages[0].url = 'https://example.test/mail';
    await f.run({ operation: 'tabs' });
  }
});

test('snapshot IDs bind exact element actions; field values and page IDs are preserved and previous state cannot be reused', async (t) => {
  const f = await fixture(t);
  await f.run({ operation: 'tabs' });
  const first = await f.observe();
  assert.match(first.result.text, /Untrusted browser page data/);
  assert.match(first.result.text, /uid=1_1 button "Send report"/);
  const plan = f.service.prepare({
    operation: 'fill',
    pageId: 1,
    uid: '1_2',
    text: 'Hello\n"world"',
    stateId: first.stateId,
  });
  assert.match(plan.target, /Message/);
  assert.equal(plan.args.text, 'Hello\n"world"');
  let checks = 0;
  const result = await f.service.execute(plan, new AbortController().signal, () => checks++);
  assert.ok(checks >= 2);
  assert.match(result.text, /Hello/);
  assert.notEqual(/State ID: ([a-f0-9-]+)/.exec(result.text)?.[1], first.stateId);
  assert.deepEqual(f.peer.calls.find((call) => call.name === 'fill')?.args, {
    pageId: 1,
    uid: '1_2',
    value: 'Hello\n"world"',
    includeSnapshot: false,
  });
  await assert.rejects(
    f.service.execute(plan, new AbortController().signal),
    /changed this page state/,
  );
  const snapshot = await f.observe();
  const changed = f.service.prepare({
    operation: 'click',
    pageId: 1,
    uid: '1_1',
    stateId: snapshot.stateId,
  });
  changed.command.uid = '1_2';
  await assert.rejects(
    f.service.execute(changed, new AbortController().signal),
    /operation changed/,
  );
  assert.equal(f.peer.calls.filter((call) => call.name === 'click').length, 0);
});

test('fresh URL, target and focus checks reject human edits while approval is waiting', async (t) => {
  const f = await fixture(t);
  await f.run({ operation: 'tabs' });
  let observed = await f.observe();
  let plan = f.service.prepare({
    operation: 'click',
    pageId: 1,
    uid: '1_1',
    stateId: observed.stateId,
  });
  f.peer.pages[0].url = 'https://example.test/other';
  await assert.rejects(f.service.execute(plan, new AbortController().signal), /URL changed/);
  observed = await f.observe();
  plan = f.service.prepare({
    operation: 'click',
    pageId: 1,
    uid: '1_1',
    stateId: observed.stateId,
  });
  f.peer.trees.get(1)!.children![0].name = 'Delete account';
  await assert.rejects(
    f.service.execute(plan, new AbortController().signal),
    /target element, focus, or dialog changed/,
  );
  observed = await f.observe();
  plan = f.service.prepare({
    operation: 'press_key',
    pageId: 1,
    key: 'Enter',
    stateId: observed.stateId,
  });
  f.peer.trees.get(1)!.children![1].focused = false;
  await assert.rejects(
    f.service.execute(plan, new AbortController().signal),
    /target element, focus, or dialog changed/,
  );
  assert.ok(!f.peer.calls.some((call) => ['click', 'press_key'].includes(call.name)));
});

test('MCP browser reconnection invalidates approvals and later transport closure still clears cached state', async (t) => {
  const f = await fixture(t);
  await f.run({ operation: 'tabs' });
  const { stateId } = await f.observe();
  const old = f.service.prepare({ operation: 'click', pageId: 1, uid: '1_1', stateId });
  f.peer.reconnected = true;
  await f.run({ operation: 'tabs' });
  f.peer.reconnected = false;
  await assert.rejects(f.service.execute(old, new AbortController().signal), /reconnected/);
  f.connection().onClose();
  await until(() => f.peer.closed === 1);
  assert.equal(f.service.status().state, 'error');
  assert.deepEqual(f.service.status().tabs, []);
});

test('global browser queue is serial and stale queued mutations cannot affect a newer page state', async (t) => {
  const f = await fixture(t);
  await f.run({ operation: 'tabs' });
  const { stateId } = await f.observe();
  const command: BrowserCommand = { operation: 'click', pageId: 1, uid: '1_1', stateId };
  const first = f.service.prepare(command);
  const second = f.service.prepare(command);
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  f.peer.beforeCall = async (call) => {
    if (call.name === 'click') await blocked;
  };
  const a = f.service.execute(first, new AbortController().signal);
  await until(() => f.peer.calls.some((call) => call.name === 'click'));
  const b = f.service.execute(second, new AbortController().signal);
  const rejected = assert.rejects(b, /changed this page state/);
  assert.equal(f.service.status().busy, true);
  release();
  await a;
  await rejected;
  assert.equal(f.peer.maximum, 1);
  assert.equal(f.peer.calls.filter((call) => call.name === 'click').length, 1);
  assert.equal(f.service.status().busy, false);
});

test('permission is checked again immediately before actions and active cancellation disconnects the transport', async (t) => {
  const f = await fixture(t);
  await f.run({ operation: 'tabs' });
  const { stateId } = await f.observe();
  const plan = f.service.prepare({ operation: 'click', pageId: 1, uid: '1_1', stateId });
  let allowed = true;
  f.peer.beforeCall = (call) => {
    if (call.name === 'take_snapshot') allowed = false;
  };
  await assert.rejects(
    f.service.execute(plan, new AbortController().signal, () => {
      if (!allowed) throw new Error('Permission revoked');
    }),
    /Permission revoked/,
  );
  assert.equal(f.peer.calls.filter((call) => call.name === 'click').length, 0);
  f.peer.beforeCall = async (_call, signal) => {
    await new Promise<void>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  };
  const controller = new AbortController();
  const pending = f.run({ operation: 'tabs' }, controller.signal);
  const rejection = assert.rejects(pending, /cancelled/);
  await until(() => f.peer.active === 1);
  const queuedController = new AbortController();
  const queued = f.run({ operation: 'tabs' }, queuedController.signal);
  const queuedRejection = assert.rejects(queued, { name: 'AbortError' });
  queuedController.abort();
  await queuedRejection;
  controller.abort();
  await rejection;
  assert.equal(f.peer.closed, 1);
  assert.equal(f.service.status().state, 'error');
  assert.equal(f.service.status().tabs.length, 0);
  assert.equal(f.service.status().busy, false);
});

test('screenshots are bounded inline images and never expose filesystem paths to the model', async (t) => {
  const f = await fixture(t);
  await f.run({ operation: 'tabs' });
  const result = await f.run({ operation: 'screenshot', pageId: 1 });
  assert.deepEqual(result.image, { data: tinyPng, mimeType: 'image/png' });
  assert.ok(!result.text.includes(tinyPng));
  assert.deepEqual(f.peer.calls.find((call) => call.name === 'take_screenshot')?.args, {
    pageId: 1,
    format: 'jpeg',
    quality: 75,
    fullPage: false,
  });
  for (const image of [
    { content: [{ type: 'text', text: 'Saved to /private/browser-image.png' }] },
    { content: [{ type: 'image', data: 'invalid.base64', mimeType: 'image/png' }] },
    { content: [{ type: 'image', data: tinyPng, mimeType: 'image/svg+xml' }] },
    {
      content: [
        {
          type: 'image',
          data: Buffer.alloc(10 * 1024 * 1024 + 1).toString('base64'),
          mimeType: 'image/png',
        },
      ],
    },
  ]) {
    f.peer.image = image;
    await assert.rejects(
      f.run({ operation: 'screenshot', pageId: 1 }),
      /bounded inline screenshot|invalid or oversized/,
    );
  }
});

test('observed dialogs can be dismissed and a changed dialog must be reviewed again', async (t) => {
  const f = await fixture(t);
  await f.run({ operation: 'tabs' });
  f.peer.dialogs.set(1, { type: 'confirm', message: 'Send report?' });
  const first = await f.observe();
  assert.match(first.result.text, /Open dialog.*Send report/);
  const stale = f.service.prepare({
    operation: 'dialog',
    pageId: 1,
    accept: true,
    stateId: first.stateId,
  });
  f.peer.dialogs.set(1, { type: 'confirm', message: 'Delete account?' });
  await assert.rejects(f.service.execute(stale, new AbortController().signal), /dialog changed/);
  const fresh = await f.observe();
  await f.run({ operation: 'dialog', pageId: 1, accept: false, stateId: fresh.stateId });
  assert.deepEqual(f.peer.calls.find((call) => call.name === 'handle_dialog')?.args, {
    pageId: 1,
    action: 'dismiss',
  });
});

test('text-format compatibility and snapshot bounds expose only visible element IDs', async (t) => {
  const f = await fixture(t);
  f.peer.textOnly = true;
  await f.run({ operation: 'tabs' });
  assert.deepEqual(f.service.status().tabs[0], {
    pageId: 1,
    url: 'https://example.test/mail',
    title: 'Mailbox',
    protected: false,
  });
  const first = await f.observe();
  await f.run({ operation: 'hover', pageId: 1, uid: '1_1', stateId: first.stateId });
  f.peer.textOnly = false;
  f.peer.trees.set(1, {
    id: '1_0',
    role: 'RootWebArea',
    children: Array.from({ length: 5000 }, (_, i) => ({
      id: `9_${i}`,
      role: 'button',
      name: 'A long button label '.repeat(10),
    })),
  });
  const large = await f.observe();
  assert.ok(large.result.text.length <= 32_000);
  assert.throws(
    () =>
      f.service.prepare({ operation: 'click', pageId: 1, uid: '9_4999', stateId: large.stateId }),
    /not in the latest visible snapshot/,
  );
});

test('connection errors include actionable setup instructions and timed-out calls invalidate state', async (t) => {
  const missing = await fixture(t, {
    peerFactory: async () => {
      throw new Error('Chrome executable not found');
    },
  });
  await assert.rejects(missing.service.connect(), /Chrome 144.*remote debugging/);
  assert.equal(missing.service.status().state, 'error');
  missing.settings.mode = 'dedicated';
  await assert.rejects(missing.service.connect(), /Install Chrome.*desktop session/);
  const f = await fixture(t, { actionTimeoutMs: 20 });
  await f.run({ operation: 'tabs' });
  f.peer.beforeCall = async (_call, signal) => {
    await delay(1000, undefined, { signal });
  };
  await assert.rejects(f.run({ operation: 'tabs' }), /timed out/);
  assert.equal(
    f.peer.closed,
    2,
    'Only one read-only reattachment is attempted before returning the timeout.',
  );
  assert.equal(f.service.status().state, 'error');
});

function retainedOwner() {
  let starts = 0;
  let closes = 0;
  let failClose = false;
  let finish!: () => void;
  const exited = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const factory: BrowserOwnerFactory = async () => {
    starts++;
    return {
      pid: 1_000_000_002,
      wsEndpoint: 'ws://127.0.0.1:32123/devtools/browser/owned-fixture',
      exited,
      close: async () => {
        closes++;
        if (failClose) throw new Error('Fixture Chrome exit unconfirmed');
        finish();
      },
    };
  };
  return {
    factory,
    starts: () => starts,
    closes: () => closes,
    failClose: (value: boolean) => {
      failClose = value;
    },
  };
}

test('issued action timeout fences its worker and reattaches the same dedicated Chrome without replay', async (t) => {
  const owner = retainedOwner();
  const f = await fixture(t, { dedicatedFactory: owner.factory });
  f.settings.mode = 'dedicated';
  f.retainChromeAfterClose();
  await f.run({ operation: 'tabs' });
  const { stateId } = await f.observe();
  const firstConnection = f.connection();
  f.peer.beforeCall = ({ name }) => {
    if (name === 'click') throw new DOMException('The action timed out', 'TimeoutError');
  };
  await assert.rejects(
    f.run({ operation: 'click', pageId: 1, uid: '1_1', stateId }),
    /issued but its outcome is unknown[\s\S]*Stage: issued/,
  );
  assert.equal(owner.closes(), 0);
  assert.equal(f.peer.closed, 1);
  assert.equal(f.service.status().recovering, true);
  f.peer.beforeCall = undefined;
  await f.run({ operation: 'tabs' });
  assert.equal(owner.starts(), 1);
  assert.equal(f.created(), 2);
  assert.equal(f.connection().dedicatedEndpoint, firstConnection.dedicatedEndpoint);
  assert.equal(f.connection().uploadRoot, firstConnection.uploadRoot);
  assert.equal(f.peer.calls.filter(({ name }) => name === 'click').length, 1);
  assert.equal(f.service.status().recovering, undefined);
  await f.service.disconnect();
  assert.equal(owner.closes(), 1);
});

test('dedicated reattachment replaces a missing upload session without restarting Chrome or repeating a click', async (t) => {
  const owner = retainedOwner();
  const f = await fixture(t, { dedicatedFactory: owner.factory });
  f.settings.mode = 'dedicated';
  f.retainChromeAfterClose();
  await f.run({ operation: 'tabs' });
  const { stateId } = await f.observe();
  const first = f.connection();
  f.peer.beforeCall = ({ name }) => {
    if (name === 'click') throw new DOMException('slow action', 'TimeoutError');
  };
  await assert.rejects(
    f.run({ operation: 'click', pageId: 1, uid: '1_1', stateId }),
    /Stage: issued/,
  );
  f.peer.beforeCall = undefined;
  await rm(first.uploadRoot!, { recursive: true });
  await f.run({ operation: 'tabs' });
  await f.observe();
  assert.equal(f.connection().dedicatedEndpoint, first.dedicatedEndpoint);
  assert.notEqual(f.connection().uploadRoot, first.uploadRoot);
  assert.notEqual(f.connection().uploadToken, first.uploadToken);
  assert.equal(f.service.status().recovering, undefined);
  assert.equal(f.peer.calls.filter(({ name }) => name === 'click').length, 1);
  assert.equal(owner.starts(), 1);
  assert.equal(owner.closes(), 0);
});

test('cancelling a dedicated reconnect does not release its retained upload session', async (t) => {
  const owner = retainedOwner();
  const f = await fixture(t, { dedicatedFactory: owner.factory });
  f.settings.mode = 'dedicated';
  await f.run({ operation: 'tabs' });
  const first = f.connection();
  first.onClose();
  const abort = new AbortController();
  const initialize = f.uploadStorage.initialize;
  f.uploadStorage.initialize = async () => {
    await initialize();
    abort.abort();
  };
  await assert.rejects(f.service.connect(abort.signal), /cancelled|aborted/i);
  f.uploadStorage.initialize = initialize;
  await f.run({ operation: 'tabs' });
  assert.equal(f.connection().uploadRoot, first.uploadRoot);
  assert.equal(f.connection().uploadToken, first.uploadToken);
  assert.equal(owner.starts(), 1);
});

test('reattachment rejects changed upload metadata instead of adopting or replacing it', async (t) => {
  const owner = retainedOwner();
  const f = await fixture(t, { dedicatedFactory: owner.factory });
  f.settings.mode = 'dedicated';
  await f.run({ operation: 'tabs' });
  const first = f.connection();
  first.onClose();
  const manifest = join(first.uploadRoot!, 'session.json');
  await writeFile(manifest, '{}');
  await assert.rejects(f.run({ operation: 'tabs' }), /metadata changed/);
  assert.equal(f.created(), 1);
  assert.equal(await readFile(manifest, 'utf8'), '{}');
});

test('post-action observation timeout retains the returned receipt and live page without a reusable snapshot', async (t) => {
  const owner = retainedOwner();
  const f = await fixture(t, { dedicatedFactory: owner.factory });
  f.settings.mode = 'dedicated';
  await f.run({ operation: 'tabs' });
  const { stateId } = await f.observe();
  let issued = false;
  f.peer.beforeCall = ({ name }) => {
    if (name === 'click') issued = true;
    else if (issued && name === 'take_snapshot')
      throw new DOMException('slow snapshot', 'TimeoutError');
  };
  const result = await f.run({ operation: 'click', pageId: 1, uid: '1_1', stateId });
  assert.match(
    result.text,
    /action returned; observation unavailable[\s\S]*Completed click[\s\S]*post-observation/,
  );
  assert.doesNotMatch(result.text, /State ID:/);
  assert.equal(f.peer.closed, 1);
  assert.equal(owner.closes(), 0);
  f.peer.beforeCall = undefined;
  await f.run({ operation: 'tabs' });
  await f.observe();
  assert.equal(f.peer.calls.filter(({ name }) => name === 'click').length, 1);
  assert.equal(f.peer.pages[0].url, 'https://example.test/mail');
});

test('preflight timeout issues no action and an unconfirmed worker close blocks all reattachment', async (t) => {
  const owner = retainedOwner();
  const f = await fixture(t, { dedicatedFactory: owner.factory });
  f.settings.mode = 'dedicated';
  await f.run({ operation: 'tabs' });
  const { stateId } = await f.observe();
  f.peer.beforeCall = ({ name }) => {
    if (name === 'take_snapshot') throw new DOMException('slow snapshot', 'TimeoutError');
  };
  await assert.rejects(
    f.run({ operation: 'click', pageId: 1, uid: '1_1', stateId }),
    /No page action was issued[\s\S]*Stage: preflight/,
  );
  assert.equal(f.peer.calls.filter(({ name }) => name === 'click').length, 0);
  f.peer.beforeCall = undefined;
  await f.run({ operation: 'tabs' });
  const oldClose = f.peer.close.bind(f.peer);
  f.peer.close = async () => {
    throw new Error('old worker still alive');
  };
  f.connection().onClose();
  await until(() => f.service.status().recovering === true);
  const starts = f.created();
  await assert.rejects(f.run({ operation: 'tabs' }), /old worker still alive/);
  assert.equal(f.created(), starts);
  assert.equal(owner.closes(), 0);
  f.peer.close = oldClose;
});

test('repeated hard close cannot forget an owner whose Chrome exit remains unconfirmed', async (t) => {
  const owner = retainedOwner();
  const f = await fixture(t, { dedicatedFactory: owner.factory });
  f.settings.mode = 'dedicated';
  await f.run({ operation: 'tabs' });
  owner.failClose(true);
  await assert.rejects(f.service.disconnect(), /Chrome exit unconfirmed/);
  await assert.rejects(f.service.disconnect(), /Chrome exit unconfirmed/);
  assert.equal(owner.closes(), 2);
  await assert.rejects(f.service.connect(), /Chrome exit unconfirmed/);
  assert.equal(owner.starts(), 1);
  owner.failClose(false);
  await f.service.disconnect();
  await f.service.connect();
  assert.equal(owner.starts(), 2);
});

test('existing Chrome cannot reconnect past an unconfirmed worker after repeated explicit disconnects', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'loom-existing-worker-fence-'));
  const peer = new FakePeer();
  let creates = 0;
  let connection!: BrowserPeerOptions;
  const service = createBrowserControl({
    dataDir,
    getSettings: () => ({
      enabled: true,
      mode: 'existing',
      permission: 'auto',
      includeScreenshotsInModel: false,
    }),
    onChange: () => {},
    peerFactory: async (options) => {
      creates++;
      connection = options;
      return peer;
    },
  });
  t.after(async () => {
    // This injected unknown process intentionally never supplies exit proof.
    // Production retains the barrier; the test only removes its temporary data.
    await service.shutdown().catch(() => {});
    await rm(dataDir, { recursive: true, force: true });
  });
  await service.connect();
  peer.close = async () => {
    throw new Error('existing worker exit unconfirmed');
  };
  connection.onClose();
  await until(() => service.status().recovering === true);
  await assert.rejects(service.disconnect(), /existing worker exit unconfirmed/);
  await assert.rejects(service.disconnect(), /existing worker exit unconfirmed/);
  await assert.rejects(service.connect(), /existing worker exit unconfirmed/);
  assert.equal(creates, 1);
});

for (const connected of [false, true]) {
  test(`shutdown of ${connected ? 'connected existing' : 'never-connected'} Chrome does not read unavailable settings`, async (t) => {
    const dataDir = await mkdtemp(join(tmpdir(), 'loom-shutdown-settings-'));
    t.after(() => rm(dataDir, { recursive: true, force: true }));
    const peer = new FakePeer();
    let settingsUnavailable = false;
    let settingsReads = 0;
    const service = createBrowserControl({
      dataDir,
      getSettings: () => {
        settingsReads++;
        if (settingsUnavailable) throw new Error('private credential storage diagnostic');
        return {
          enabled: true,
          mode: 'existing',
          permission: 'auto',
          includeScreenshotsInModel: false,
        };
      },
      onChange: () => {},
      peerFactory: async () => peer,
    });
    if (connected) await service.connect();
    settingsUnavailable = true;
    const readsBeforeShutdown = settingsReads;
    await service.shutdown();
    await service.shutdown();
    assert.equal(
      settingsReads,
      readsBeforeShutdown,
      'Cleanup uses retained ownership, not live settings or secrets.',
    );
    assert.equal(peer.closed, connected ? 1 : 0);
  });
}

test('failed startup retains its pending owner until cleanup is confirmed', async (t) => {
  let starts = 0;
  let closes = 0;
  let ended = false;
  const f = await fixture(t, {
    dedicatedFactory: async (options) => {
      starts++;
      options.onOwnership?.({
        exited: Promise.resolve(),
        close: async () => {
          closes++;
          if (!ended) throw new Error('startup Chrome exit unconfirmed');
        },
      });
      throw new Error('owner failed before ready');
    },
  });
  f.settings.mode = 'dedicated';
  await assert.rejects(f.run({ operation: 'tabs' }), /startup Chrome exit unconfirmed/);
  await assert.rejects(f.service.disconnect(), /startup Chrome exit unconfirmed/);
  await assert.rejects(f.service.connect(), /startup Chrome exit unconfirmed/);
  assert.equal(starts, 1);
  assert.equal(closes, 2);
  ended = true;
  await f.service.disconnect();
});

test('startup timeout or cancellation cannot overwrite an unconfirmed pending owner', async (t) => {
  for (const name of ['TimeoutError', 'AbortError']) {
    let starts = 0;
    let closes = 0;
    let ended = false;
    const f = await fixture(t, {
      dedicatedFactory: async (options) => {
        starts++;
        options.onOwnership?.({
          exited: Promise.resolve(),
          close: async () => {
            closes++;
            if (!ended) throw new Error('pending Chrome exit unconfirmed');
          },
        });
        throw new DOMException('startup interrupted', name);
      },
    });
    f.settings.mode = 'dedicated';
    await assert.rejects(f.service.connect(), /pending Chrome exit unconfirmed/);
    await assert.rejects(f.run({ operation: 'tabs' }), /pending Chrome exit unconfirmed/);
    assert.equal(starts, 1);
    assert.equal(closes, 1);
    ended = true;
    await f.service.disconnect();
  }
});

test('saved credentials are resolved only at execution and omitted from plans and later browser observations', async (t) => {
  const f = await fixture(t);
  await f.service.connect();
  const secret = 'private-browser-secret-"あ\\91';
  const { stateId } = await f.observe();
  let reads = 0;
  const binding: BrowserCredentialBinding = {
    origin: 'https://example.test',
    resolve: () => {
      reads++;
      return secret;
    },
  };
  const plan = f.service.prepare(
    { operation: 'fill', pageId: 1, stateId, uid: '1_2' },
    undefined,
    binding,
  );
  assert.equal(reads, 0);
  assert.ok(!JSON.stringify(plan).includes(secret));
  const result = await f.service.execute(plan, new AbortController().signal);
  assert.equal(reads, 1);
  const fill = f.peer.calls.find((call) => call.name === 'fill')!;
  assert.equal(fill.args.value, secret);
  assert.equal(fill.args.credentialOrigin, binding.origin);
  assert.ok(!result.text.includes(secret), result.text);
  assert.ok(!result.text.includes(JSON.stringify(secret).slice(1, -1)), result.text);
  assert.match(result.text, /saved service credential was applied/);
  assert.match(result.text, /value="\[redacted\]"/);
  const next = await f.observe();
  assert.match(next.result.text, /uid=1_2/);
  assert.ok(!next.result.text.includes(secret));
  f.peer.pages[0].title = secret;
  await f.run({ operation: 'tabs' });
  assert.equal(f.service.status().tabs[0].title, '[redacted]');
  const nextPlan = f.service.prepare({
    operation: 'click',
    pageId: 1,
    stateId: next.stateId,
    uid: '1_2',
  });
  assert.ok(!JSON.stringify(nextPlan).includes(secret));
});

test('later screenshot captions, tab lists and snapshots redact encoded saved credentials in page URLs', async (t) => {
  const f = await fixture(t);
  await f.service.connect();
  const secret = 'private password 日本語';
  const { stateId } = await f.observe();
  await f.service.execute(
    f.service.prepare({ operation: 'fill', pageId: 1, stateId, uid: '1_2' }, undefined, {
      origin: 'https://example.test',
      resolve: () => secret,
    }),
    new AbortController().signal,
  );
  f.peer.pages[0].url = 'https://example.test/success?q=' + encodeURIComponent(secret);
  const tabs = await f.run({ operation: 'tabs' });
  const snapshot = await f.observe();
  const screenshot = await f.run({ operation: 'screenshot', pageId: 1 });
  for (const text of [
    tabs.text,
    snapshot.result.text,
    screenshot.text,
    JSON.stringify(f.service.status()),
  ]) {
    assert.ok(!text.includes('private'), text);
    assert.match(text, /\[redacted\]/);
  }
  assert.ok(screenshot.image);
});

test('saved credential fills bind the origin and exact observed page before decrypting', async (t) => {
  const f = await fixture(t);
  await f.service.connect();
  const { stateId } = await f.observe();
  let reads = 0;
  const binding: BrowserCredentialBinding = {
    origin: 'https://other.test',
    resolve: () => {
      reads++;
      return 'credential';
    },
  };
  const command: BrowserCommand = { operation: 'fill', pageId: 1, stateId, uid: '1_2' };
  assert.throws(
    () => f.service.prepare(command, undefined, binding),
    (error: Error) => {
      const diagnostic = JSON.parse(error.message);
      assert.equal(diagnostic.code, 'credential_origin_mismatch');
      assert.equal(diagnostic.actionIssued, false);
      assert.equal(diagnostic.credentialStored, true);
      assert.equal(diagnostic.expectedOrigin, 'https://other.test');
      assert.equal(diagnostic.observedOrigin, 'https://example.test');
      assert.equal(diagnostic.nextAction, 'inspect_registered_login');
      return true;
    },
  );
  binding.origin = 'https://example.test';
  assert.throws(
    () => f.service.prepare({ ...command, text: 'supplied' }, undefined, binding),
    /without a text argument/,
  );
  const plan = f.service.prepare(command, undefined, binding);
  f.peer.pages[0].url = 'https://other.test/login';
  await assert.rejects(f.service.execute(plan, new AbortController().signal), /URL changed|state/);
  assert.equal(reads, 0);
  assert.ok(!f.peer.calls.some((call) => call.name === 'fill'));
});

test('saved credential failures cannot echo private wire arguments into diagnostics', async (t) => {
  const f = await fixture(t);
  await f.service.connect();
  const secret = 'private-"credential\\value';
  const { stateId } = await f.observe();
  const plan = f.service.prepare({ operation: 'fill', pageId: 1, stateId, uid: '1_2' }, undefined, {
    origin: 'https://example.test',
    resolve: () => secret,
  });
  f.peer.beforeCall = (call) => {
    if (call.name === 'fill') throw new Error(JSON.stringify(JSON.stringify(call.args)));
  };
  await assert.rejects(f.service.execute(plan, new AbortController().signal), (error: Error) => {
    assert.match(error.message, /could not be verified/);
    assert.ok(!error.message.includes('private-'));
    const diagnostic = JSON.parse(error.message);
    assert.equal(diagnostic.code, 'credential_input_uncertain');
    assert.equal(diagnostic.actionIssued, true);
    assert.equal(diagnostic.nextAction, 'inspect_page_before_retry');
    return true;
  });
  assert.ok(!JSON.stringify(f.service.status()).includes('private-'));
});

test('saved credential timeouts keep structured issuance diagnostics and never replay the fill', async (t) => {
  const f = await fixture(t, { actionTimeoutMs: 50 });
  await f.service.connect();
  const { stateId } = await f.observe();
  const plan = f.service.prepare({ operation: 'fill', pageId: 1, stateId, uid: '1_2' }, undefined, {
    origin: 'https://example.test',
    resolve: () => 'fixture-timeout-private-value',
  });
  f.peer.beforeCall = async (call, signal) => {
    if (call.name === 'fill') await delay(250, undefined, { signal });
  };
  await assert.rejects(f.service.execute(plan, new AbortController().signal), (error: Error) => {
    const diagnostic = JSON.parse(error.message);
    assert.equal(diagnostic.code, 'credential_input_uncertain');
    assert.equal(diagnostic.actionIssued, true);
    assert.equal(diagnostic.nextAction, 'inspect_page_before_retry');
    assert.ok(!error.message.includes('fixture-timeout-private-value'));
    return true;
  });
  assert.equal(f.peer.calls.filter((call) => call.name === 'fill').length, 1);
});

test('saved credential adapter rejection hides arbitrary messages and identifies the issued target check', async (t) => {
  const f = await fixture(t);
  await f.service.connect();
  const { stateId } = await f.observe();
  const call = f.peer.callTool.bind(f.peer);
  f.peer.callTool = async (name, args, signal) =>
    name === 'fill'
      ? {
          isError: true,
          content: [{ type: 'text', text: 'page included fixture-private-value in its exception' }],
        }
      : call(name, args, signal);
  const plan = f.service.prepare({ operation: 'fill', pageId: 1, stateId, uid: '1_2' }, undefined, {
    origin: 'https://example.test',
    resolve: () => 'fixture-private-value',
  });
  await assert.rejects(f.service.execute(plan, new AbortController().signal), (error: Error) => {
    const diagnostic = JSON.parse(error.message);
    assert.equal(diagnostic.code, 'credential_target_rejected');
    assert.equal(diagnostic.actionIssued, true);
    assert.ok(!error.message.includes('fixture-private-value'));
    return true;
  });
});

test('a short saved credential does not corrupt browser page IDs, UIDs or state IDs', async (t) => {
  const f = await fixture(t);
  await f.service.connect();
  const { stateId } = await f.observe();
  const plan = f.service.prepare({ operation: 'fill', pageId: 1, stateId, uid: '1_2' }, undefined, {
    origin: 'https://example.test',
    resolve: () => '1',
  });
  const result = await f.service.execute(plan, new AbortController().signal);
  assert.match(result.text, /Page ID: 1/);
  assert.match(result.text, /uid=1_2/);
  assert.match(result.text, /State ID: [a-f0-9-]{36}/);
  assert.match(result.text, /value="\[redacted\]"/);
});
