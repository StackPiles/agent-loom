import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runCommand } from '../src/server/runtime/run-command.js';

function setting(t: TestContext, name: string, value?: string) {
  const previous = process.env[name];
  const set = (val?: string) => {
    if (val === undefined) delete process.env[name];
    else process.env[name] = val;
  };
  set(value);
  t.after(() => set(previous));
}

const run = (command: string, timeout = 8000, signal = new AbortController().signal) =>
  runCommand(command, process.cwd(), timeout, signal);

test('a malformed or unavailable command memory limit never falls back to ordinary execution', async (t) => {
  setting(t, 'LOOM_COMMAND_MEMORY_MB', '4096M');
  await assert.rejects(run('echo unguarded'), /LOOM_COMMAND_MEMORY_MB/);
  process.env.LOOM_COMMAND_MEMORY_MB = '64';
  setting(t, 'XDG_RUNTIME_DIR');
  await assert.rejects(run('echo unguarded'), /systemd user session/);
});

test('ordinary commands keep their exit status and private app environment', async (t) => {
  setting(t, 'LOOM_COMMAND_MEMORY_MB');
  setting(t, 'LOOM_API_TOKEN', 'test-token');
  const result = await run(
    'node -e "console.log(process.env.LOOM_API_TOKEN || 123); process.exitCode = 7"',
  );
  assert.match(result, /Exit code: 7\r?\n123/);
});

const systemd = { skip: process.platform !== 'linux' || process.env.LOOM_TEST_SYSTEMD !== '1' };

test(
  'systemd commands enforce the memory envelope with exact shell text, cwd and restricted env',
  systemd,
  async (t) => {
    const tmp = await mkdtemp(join(tmpdir(), 'loom test '));
    t.after(() => rm(tmp, { recursive: true, force: true }));
    setting(t, 'LOOM_COMMAND_TMPDIR', tmp);
    setting(t, 'LOOM_COMMAND_MEMORY_MB', '64');
    setting(t, 'LOOM_API_TOKEN', 'test-token');
    const result = await run(
      [
        'set -e',
        'dir=/sys/fs/cgroup$(cut -d: -f3 /proc/self/cgroup)',
        'cat "$dir/memory.max" "$dir/memory.swap.max" "$dir/memory.oom.group"',
        'test -z "$LOOM_API_TOKEN$XDG_RUNTIME_DIR$LOOM_COMMAND_MEMORY_MB"',
        'pwd',
        'echo "$TMPDIR"',
        "cat <<'EOF'",
        'literal $HOME %h " ok',
        'EOF',
      ].join('\n'),
    );
    assert.equal(
      result,
      ['Exit code: 0', '67108864', '0', '1', process.cwd(), tmp, 'literal $HOME %h " ok', ''].join(
        '\n',
      ),
    );
    assert.match(await run('exit 19'), /Exit code: 19/);
    setting(t, 'XDG_RUNTIME_DIR', tmp);
    await assert.rejects(run('echo fail-open'), /Command refused/);
  },
);

test(
  'a real cgroup OOM kills only that command tree and reports failure to the caller',
  systemd,
  async (t) => {
    setting(t, 'LOOM_COMMAND_MEMORY_MB', '64');
    const sibling = run('sleep 1; echo unaffected');
    await assert.rejects(
      run('python3 -c "x=bytearray(128*1024*1024)" ; echo unexpected'),
      /possible 64 MiB.*Stream large files/,
    );
    assert.match(await sibling, /Exit code: 0\nunaffected/);
    assert.match(await run('echo recovered'), /Exit code: 0\nrecovered/);
  },
);

test('isolated commands keep timeout, cancellation and output limits', systemd, async (t) => {
  setting(t, 'LOOM_COMMAND_MEMORY_MB', '64');
  await assert.rejects(run('sleep 10', 250), /exceeded 0.25 seconds/);
  const abort = new AbortController();
  const sleeping = run('sleep 10', 8000, abort.signal);
  setTimeout(() => abort.abort(), 250);
  await assert.rejects(sleeping, /stopped by the user/);
  await assert.rejects(run('yes x'), /exceeded 64 KB/);
});
