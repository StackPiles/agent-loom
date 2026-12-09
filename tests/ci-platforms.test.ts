import assert from 'node:assert/strict';
import test from 'node:test';
import { selectPlatforms } from '../.github/scripts/ci-platforms.mjs';
import { selectTestFiles } from '../scripts/test.mjs';
import { readdirSync } from 'node:fs';

const repo = 'owner/loom';
const [before, sha, head, merge, tree] = ['1', '2', '3', '4', '5'].map((c) => c.repeat(40));
const desktop = ['windows-latest', 'macos-latest'];
const all = ['ubuntu-latest', ...desktop];

function fixture() {
  const pr = {
    number: 6,
    merged_at: 'today',
    merge_commit_sha: sha,
    base: { ref: 'main', repo: { full_name: repo } },
    head: { sha: head, repo: { full_name: repo } },
  };
  const run = {
    id: 10,
    run_attempt: 2,
    event: 'pull_request',
    conclusion: 'success',
    head_sha: head,
    head_repository: { full_name: repo },
  };
  const jobs = desktop.map((os) => ({
    name: `Node 24 / ${os}`,
    conclusion: 'success',
    steps: [
      `Check out refs/pull/6/merge at ${merge}`,
      'Run npm run check:build',
      'Run platform tests',
      'Run npm run smoke',
    ].map((name) => ({
      name,
      conclusion: 'success',
    })),
  }));
  const checked = { tree: { sha: tree }, parents: [{ sha: before }, { sha: head }] };
  const pushed = { tree: { sha: tree }, parents: [{ sha: before }] };
  const pulls = [pr];
  const responses = new Map<string, unknown>([
    [`/commits/${sha}/pulls`, pulls],
    [
      `/actions/workflows/ci.yml/runs?event=pull_request&head_sha=${head}&per_page=1`,
      { workflow_runs: [run] },
    ],
    ['/actions/runs/10/attempts/2/jobs?per_page=100', { jobs }],
    [`/git/commits/${merge}`, checked],
    [`/git/commits/${sha}`, pushed],
  ]);
  const plan = () =>
    selectPlatforms({
      repo,
      sha,
      before,
      get: async (path: string) => {
        if (!responses.has(path)) throw new Error('Unavailable');
        return responses.get(path);
      },
    });
  return { plan, pulls, run, jobs, checked, pushed, responses };
}

test('verified desktop results apply to an identical squash-merge tree, and Linux still runs', async () => {
  assert.deepEqual((await fixture().plan()).os, ['ubuntu-latest']);
});

test('direct pushes and incomplete, unrelated or stale PR results run the full matrix', async () => {
  for (const change of [
    (f: ReturnType<typeof fixture>) => f.pulls.pop(),
    (f) => (f.run.conclusion = 'failure'),
    (f) => f.jobs.pop(),
    (f) => (f.jobs[0].steps[1].conclusion = 'skipped'),
    (f) => (f.jobs[0].steps[0].name = 'Check out refs/pull/7/merge at ' + merge),
    (f) => (f.jobs[0].steps[0].name = 'Check out refs/pull/6/merge at ' + head),
    (f) => (f.checked.parents[0].sha = sha),
    (f) => (f.checked.parents[1].sha = before),
    (f) => (f.pushed.tree.sha = sha),
    (f) => (f.pushed.parents[0].sha = head),
    (f) => f.responses.delete('/git/commits/' + merge),
  ] satisfies Array<(f: ReturnType<typeof fixture>) => unknown>) {
    const f = fixture();
    change(f);
    assert.deepEqual((await f.plan()).os, all);
  }
});

test('Linux shards partition the complete suite without omissions or duplicate tests', () => {
  const names = readdirSync('tests');
  for (const args of [[], ['--host-specific']]) {
    const whole = selectTestFiles(names, args).files;
    const shards = [1, 2, 3].flatMap((shard) => selectTestFiles(names, [...args, '--shard=' + shard + '/3']).files);
    assert.equal(new Set(shards).size, shards.length);
    assert.deepEqual(shards.sort(), whole);
  }
  for (const args of [['--shard=0/3'], ['--shard=4/3'], ['--shard=1/33'], ['--shard=1/2','--shard=2/2'], ['--unknown']])
    assert.throws(() => selectTestFiles(names, args));
});

test('desktop coverage preserves native and representative end-to-end suites without repeating reviewed business logic', () => {
  const names = readdirSync('tests');
  const full = new Set(selectTestFiles(names).files);
  const desktop = new Set(selectTestFiles(names, ['--host-specific']).files);
  // Native process, path, archive, network and persistence coverage must not
  // disappear when a related business-logic suite is moved to Linux.
  for (const name of [
    'api.test.ts',
    'application-lifecycle.test.ts',
    'application-shutdown-admission.test.ts',
    'browser-owner.test.ts',
    'browser-process.test.ts',
    'browser-room-migration.test.ts',
    'browser-service.test.ts',
    'browser-tools.test.ts',
    'browser-upload-processes.test.ts',
    'browser-upload-storage.test.ts',
    'browser-uploads.test.ts',
    'chat-images.test.ts',
    'data-directory.test.ts',
    'data-transfer-api.test.ts',
    'data-transfer-archive.test.ts',
    'image-assets.test.ts',
    'image-storage.test.ts',
    'image-view.test.ts',
    'images.test.ts',
    'imap-transport.test.ts',
    'model-timeouts.test.ts',
    'native-folder.test.ts',
    'reasoning-storage.test.ts',
    'room-deletion-data.test.ts',
    'room-deletion.test.ts',
    'room-workspace.test.ts',
    'runtime-cancellation.test.ts',
    'runtime.test.ts',
    'runtime-room-isolation.test.ts',
    'session-capacity-progress.test.ts',
    'session-history.test.ts',
    'session-images.test.ts',
    'session-memory-runtime.test.ts',
    'smtp-transport.test.ts',
    'snapshot-streams.test.ts',
    'update-api.test.ts',
    'update-launcher.test.ts',
    'update-work-recovery.test.ts',
    'updates.test.ts',
    'version.test.ts',
    'workflow.test.ts',
  ]) {
    assert.ok(full.has(name), name + ' missing from full suite');
    assert.ok(desktop.has(name), name + ' missing from desktop portability suite');
  }
  for (const name of [
    'activity-storage.test.ts',
    'history-profile.test.ts',
    'room-history.test.ts',
    'task-storage.test.ts',
    'task-inputs-api.test.ts',
    'task-steering-runtime.test.ts',
    'room-pause.test.ts',
    'concurrency.test.ts',
    'mail-tools.test.ts',
    'work-completion.test.ts',
  ]) {
    assert.ok(full.has(name));
    assert.ok(!desktop.has(name), name + ' repeats Linux behavioral coverage');
  }
  // New suites are included by default; exclusion is never a filename glob.
  assert.deepEqual(selectTestFiles(['new-feature.test.ts', 'fixture.mjs'], ['--host-specific']).files,
    ['new-feature.test.ts']);
});
