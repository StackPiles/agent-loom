import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// Linux runs the complete behavioral suite. Desktop CI focuses on native OS
// behavior and representative end-to-end integration. Reviewed deterministic
// state-machine, mock-provider, and UI suites are not repeated on every host.
// Keep new or mixed OS-sensitive suites on every host until explicitly reviewed;
// reconsider this classification when adding native filesystem/process cases.
const hostIndependent = new Set([
  // History projection, retention, and configuration logic on temporary SQLite stores.
  'activity-storage.test.ts',
  'history-profile.test.ts',
  'room-history.test.ts',
  'task-storage.test.ts',
  'avatar-defaults.test.ts',
  'context-projection.test.ts',
  'model-configuration.test.ts',
  'model-image-input.test.ts',
  'model-token-budgets.test.ts',
  'service-credential-fingerprint.test.ts',

  // Task, approval, learning, and scheduling state machines; loopback model fixtures cover the full behavior matrix on Linux.
  'automation-tools.test.ts',
  'automation-wakeups.test.ts',
  'autonomous-work.test.ts',
  'concurrency.test.ts',
  'learning-api.test.ts',
  'learning-runtime.test.ts',
  'notification-runtime.test.ts',
  'notifications-api.test.ts',
  'reasoning-context-runtime.test.ts',
  'room-pause.test.ts',
  'schedule-routes.test.ts',
  'scheduled-wakeups.test.ts',
  'scheduler.test.ts',
  'schedules.test.ts',
  'scheduling.test.ts',
  'scheduling-approval.test.ts',
  'scheduling-compaction.test.ts',
  'task-archive-api.test.ts',
  'task-history-automatic.test.ts',
  'task-inputs-api.test.ts',
  'task-steering-runtime.test.ts',
  'wakeup-listing.test.ts',
  'work-completion.test.ts',
  'work-completion-tools.test.ts',
  'work-context-runtime.test.ts',
  'work-lifecycle-review.test.ts',

  // Provider fixtures and account/service policy. Actual IMAP/SMTP transports, credentials at the OS storage boundary, and native browser suites remain on every host.
  'mail-account-migration.test.ts',
  'mail-context-runtime.test.ts',
  'mail-providers.test.ts',
  'mail-scheduler.test.ts',
  'mail-tools.test.ts',
  'mail.test.ts',
  'service-accounts.test.ts',
  'service-credential-api.test.ts',
  'service-credential-runtime.test.ts',
  'service-room-migration.test.ts',

  // Mocked browser state, leases, and DOM input behavior; native browser and upload paths remain on every host.
  'browser-input.test.ts',
  'browser-manager.test.ts',
  'browser-task-residency.test.ts',
  'browser-worker-capacity.test.ts',

  // Synthetic provider preference and generation admission tests; actual image file, upload, download and transport suites remain on every host.
  'avatar-generations.test.ts',
  'image-tests.test.ts',
  'context-recovery-runtime.test.ts',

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
  // Scope only the test child; full runs explicitly reset an inherited
  // desktop profile so the full Linux matrix cannot accidentally skip cases.
  const result = spawnSync(process.execPath, ['--import', 'tsx', '--test', ...files], {
    stdio: 'inherit',
    env: { ...process.env, LOOM_TEST_COVERAGE: selection.hostSpecific ? 'desktop' : 'full' },
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
