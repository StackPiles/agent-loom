import { spawn } from 'node:child_process';
import { throwIfAborted } from './gate.js';
import { commandScope } from './command-scope.js';

/** Shell is explicitly privileged, but never inherits the app's API keys. */
export async function runCommand(
  command: string,
  cwd: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<string> {
  throwIfAborted(signal);
  const env: NodeJS.ProcessEnv = {};
  const allowed =
    /^(?:PATH|PATHEXT|SystemRoot|WINDIR|COMSPEC|TEMP|TMP|TMPDIR|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|LANG|LC_.*|TERM)$/i;
  for (const [key, value] of Object.entries(process.env)) if (allowed.test(key)) env[key] = value;
  const scope = commandScope(command, timeoutMs, env);
  return new Promise<string>((resolve, reject) => {
    const child = spawn(scope?.file ?? command, scope?.args ?? [], {
      cwd,
      shell: !scope,
      windowsHide: true,
      detached: process.platform !== 'win32',
      env,
      stdio: ['ignore', 'pipe', 'pipe', scope ? 'pipe' : 'ignore'],
    });
    let started = !scope;
    child.stdio[3]?.once('data', () => {
      started = true;
    });
    let output = '';
    let bytes = 0;
    let failure: Error | undefined;
    let forceKill: NodeJS.Timeout | undefined;
    let stopping = false;
    const kill = () => {
      if (stopping || !child.pid) return;
      stopping = true;
      scope?.stop();
      if (process.platform === 'win32') {
        const taskkill = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore',
        });
        taskkill.on('error', () => child.kill('SIGKILL'));
      } else {
        try {
          process.kill(-child.pid, 'SIGTERM');
        } catch {
          child.kill('SIGTERM');
        }
        forceKill = setTimeout(() => {
          try {
            if (child.pid) process.kill(-child.pid, 'SIGKILL');
          } catch {}
        }, 500);
        forceKill.unref();
      }
    };
    const abort = () => {
      failure ??= new Error('Command stopped by the user. Partial side effects may have occurred.');
      kill();
    };
    const timeout = setTimeout(() => {
      failure ??= new Error(
        `Command exceeded ${timeoutMs / 1000} seconds. Partial side effects may have occurred.`,
      );
      kill();
    }, timeoutMs);
    const collect = (data: Buffer) => {
      bytes += data.length;
      if (bytes > 64_000) {
        failure ??= new Error('Command output exceeded 64 KB and execution was stopped.');
        kill();
      } else output += data.toString('utf8');
    };
    child.stdout!.on('data', collect);
    child.stderr!.on('data', collect);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    const cleanup = () => {
      clearTimeout(timeout);
      if (forceKill) clearTimeout(forceKill);
      signal.removeEventListener('abort', abort);
    };
    child.on('error', (error) => {
      cleanup();
      reject(error);
    });
    child.on('close', (code, terminationSignal) => {
      cleanup();
      if (!failure && scope) {
        if (!started)
          failure = new Error(
            'Could not establish the systemd command memory limit. Command refused.',
          );
        else if (terminationSignal === 'SIGKILL' || code === 137)
          failure = new Error(
            `Command killed (possible ${scope.mib} MiB command or shared memory limit). Partial side effects may have occurred. Inspect saved work. Stream large files in bounded chunks instead of loading entire files.`,
          );
      }
      if (failure) reject(new Error(`${failure.message}\n${output}`));
      else
        resolve(
          `Exit code: ${code ?? 'none'}${terminationSignal ? ` (${terminationSignal})` : ''}\n${output || '(no output)'}`,
        );
    });
  });
}
