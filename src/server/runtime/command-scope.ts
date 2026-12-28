import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';

// The command is a positional argument, never interpolated into this preflight.
// Check what the kernel actually enforces before signalling readiness on fd 3.
// systemd-run --scope execs in place and preserves cwd, pipes and process group.
const verifyScope = `
set -eu
IFS= read -r membership < /proc/self/cgroup
case "$membership" in
  0::*/loomcommands.slice/"$1") ;;
  *) exit 125 ;;
esac
dir=/sys/fs/cgroup\${membership#0::}
read -r max < "$dir/memory.max"
read -r swap < "$dir/memory.swap.max"
read -r group < "$dir/memory.oom.group"
[ "$max" = "$2" ] && [ "$swap" = 0 ] && [ "$group" = 1 ] || exit 125
unset XDG_RUNTIME_DIR INVOCATION_ID
printf 1 >&3
exec 3>&-
exec /bin/sh -c "$3"
`;

export function commandScope(command: string, timeoutMs: number, env: NodeJS.ProcessEnv) {
  const tmp = process.env.LOOM_COMMAND_TMPDIR;
  if (tmp) {
    if (!isAbsolute(tmp)) throw new Error('LOOM_COMMAND_TMPDIR must be an absolute path.');
    env.TMPDIR = env.TEMP = env.TMP = tmp;
  }
  const raw = process.env.LOOM_COMMAND_MEMORY_MB;
  if (raw === undefined || raw === '') return;
  const mib = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(mib) || mib < 32 || mib > 65536)
    throw new Error('LOOM_COMMAND_MEMORY_MB must be an integer from 32 to 65536 MiB.');
  if (process.platform !== 'linux' || !process.env.XDG_RUNTIME_DIR)
    throw new Error('Command memory limits require a Linux systemd user session. Command refused.');

  const unit = `loom-command-${randomUUID()}.scope`;
  const bytes = String(mib * 1024 * 1024);
  env.XDG_RUNTIME_DIR = process.env.XDG_RUNTIME_DIR;
  return {
    mib,
    file: '/usr/bin/systemd-run',
    args: [
      '--user',
      '--scope',
      '--quiet',
      '--collect',
      '--expand-environment=no',
      '--description=Agent Loom shell command',
      '--slice=loomcommands.slice',
      `--unit=${unit}`,
      `--property=MemoryMax=${bytes}`,
      '--property=MemorySwapMax=0',
      '--property=OOMPolicy=kill',
      // Bound descendants even if the server exits before its own timeout.
      `--property=RuntimeMaxSec=${Math.ceil(timeoutMs / 1000) + 2}s`,
      '--property=TimeoutStopSec=1s',
      '--',
      '/bin/sh',
      '-c',
      verifyScope,
      'loom-command',
      unit,
      bytes,
      command,
    ],
    stop() {
      // Include descendants that started their own process group.
      const stop = spawn('/usr/bin/systemctl', ['--user', '--no-block', 'stop', unit], {
        env,
        stdio: 'ignore',
      });
      stop.on('error', () => {}); // Group signals and the scope timer still apply.
      stop.unref();
    },
  };
}
