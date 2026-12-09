import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// These suites exercise simulated UI, in-memory logic, or stubbed transports.
// CI runs them once on Ubuntu. New suites run on every host until reviewed.
const hostIndependent = new Set([
  'browser-credential.test.ts',
  'browser-peer-input.test.ts',
  'chat-scroll.test.ts',
  'ci-platforms.test.ts',
  'context-compaction.test.ts',
  'image-budget.test.ts',
  'mail-context.test.ts',
  'mail-errors.test.ts',
  'message-context.test.ts',
  'model-context-budget.test.ts',
  'reasoning-context.test.ts',
  'room-boundary-scheduler.test.ts',
  'runtime-priority.test.ts',
  'service-login.test.ts',
  'session-memory.test.ts',
  'update-ipc.test.ts',
  'automation-workspace-ui.test.tsx',
  'autonomous-work-ui.test.tsx',
  'avatar-ui.test.tsx',
  'bot-browser-ui.test.tsx',
  'browser-ui.test.tsx',
  'chat-image-ui.test.tsx',
  'chat-scroll-send.test.tsx',
  'data-transfer-ui.test.tsx',
  'dismissal-ui.test.tsx',
  'generation-ui.test.tsx',
  'global-approvals.test.tsx',
  'image-test-ui.test.tsx',
  'inbox-ui.test.tsx',
  'layout-ui.test.tsx',
  'learning-ui.test.tsx',
  'mail-accounts-ui.test.tsx',
  'mail-settings-ui.test.tsx',
  'markdown-output.test.tsx',
  'model-picker-ui.test.tsx',
  'prompt-ui.test.tsx',
  'room-attention.test.tsx',
  'room-header-ui.test.tsx',
  'run-status.test.tsx',
  'schedule-ui.test.tsx',
  'scheduling-ui.test.tsx',
  'service-accounts-ui.test.tsx',
  'settings.test.tsx',
  'storage-settings-ui.test.tsx',
  'task-diagnostics.test.tsx',
  'task-history-ui.test.tsx',
  'task-recovery-ui.test.tsx',
  'task-steering-ui.test.tsx',
  'ui.test.tsx',
  'update-ui.test.tsx',
  'work-completion-ui.test.tsx',
  'workspace-ui.test.tsx',
]);

export function selectTestFiles(names, args = []) {
  const hostSpecific = args.includes('--host-specific');
  const shardArgs = args.filter((arg) => arg.startsWith('--shard='));
  if (args.some((arg) => arg !== '--host-specific' && !arg.startsWith('--shard=')) ||
      args.filter((arg) => arg === '--host-specific').length > 1 ||
      shardArgs.length > 1)
    throw new Error('Expected --host-specific and/or --shard=N/M.');
  let shard = 1;
  let shardCount = 1;
  if (shardArgs.length) {
    const match = /^--shard=([1-9]\d*)\/([1-9]\d*)$/.exec(shardArgs[0]);
    if (!match) throw new Error('Expected --shard=N/M.');
    shard = Number(match[1]);
    shardCount = Number(match[2]);
    if (!Number.isSafeInteger(shard) || !Number.isSafeInteger(shardCount) ||
        shard > shardCount || shardCount > 32)
      throw new Error('Invalid test shard.');
  }
  const eligible = names
    .filter((name) => /\.test\.tsx?$/.test(name))
    .filter((name) => !hostSpecific || !hostIndependent.has(name))
    .sort();
  // Partition the same sorted set; each file appears in exactly one shard.
  const files = eligible.filter((_, index) => index % shardCount === shard - 1);
  return { files, total: eligible.length, hostSpecific, shard, shardCount };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const selection = selectTestFiles(readdirSync('tests'), process.argv.slice(2));
  const files = selection.files.map((name) => 'tests/' + name);
  if (!files.length) throw new Error('No test files found.');
  console.log('Running ' + files.length + '/' + selection.total + ' test files (' +
    (selection.hostSpecific ? 'host coverage' : 'full suite') +
    ', shard ' + selection.shard + '/' + selection.shardCount + ').');
  const result = spawnSync(process.execPath, ['--import', 'tsx', '--test', ...files], {
    stdio: 'inherit',
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
