import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const full = ['ubuntu-latest', 'windows-latest', 'macos-latest'];
const shaPattern = /^[0-9a-f]{40}$/;

// A PR workflow's head_sha is its branch tip. Its tested checkout is the
// synthetic merge commit, which can have different files from either parent.
export async function selectPlatforms({ repo, sha, before, get }) {
  const all = (reason) => ({ os: full, reason });
  if (!shaPattern.test(sha) || !shaPattern.test(before)) return all('Missing push revision.');
  try {
    const pulls = await get(`/commits/${sha}/pulls`);
    const pr = pulls.find(
      (p) =>
        p.merged_at &&
        p.merge_commit_sha === sha &&
        p.base.ref === 'main' &&
        p.base.repo.full_name === repo &&
        p.head.repo?.full_name === repo,
    );
    if (!pr || !shaPattern.test(pr.head.sha)) return all('No matching merged PR for this push.');

    const { workflow_runs: runs } = await get(
      `/actions/workflows/ci.yml/runs?event=pull_request&head_sha=${pr.head.sha}&per_page=1`,
    );
    const run = runs[0];
    if (
      !run ||
      run.event !== 'pull_request' ||
      run.conclusion !== 'success' ||
      run.head_sha !== pr.head.sha ||
      run.head_repository?.full_name !== repo
    )
      return all('No successful current PR run.');
    const { jobs } = await get(
      `/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`,
    );
    const prefix = `Check out refs/pull/${pr.number}/merge at `;
    const tested = full.slice(1).map((os) => {
      const job = jobs.find((j) => j.name === `Node 24 / ${os}` && j.conclusion === 'success');
      const requiredSteps = ['Run npm run check:build', 'Run platform tests', 'Run npm run smoke'];
      if (
        !job ||
        !requiredSteps.every((name) =>
          job.steps.some((s) => s.name === name && s.conclusion === 'success'),
        )
      )
        return;
      const step = job.steps.find((s) => s.name.startsWith(prefix) && s.conclusion === 'success');
      return step?.name.slice(prefix.length);
    });
    if (!shaPattern.test(tested[0]) || tested[0] !== tested[1])
      return all('Both platforms must have tested the same PR merge checkout.');
    const [checked, pushed] = await Promise.all([
      get(`/git/commits/${tested[0]}`),
      get(`/git/commits/${sha}`),
    ]);
    if (
      checked.parents.length !== 2 ||
      checked.parents[0].sha !== before ||
      checked.parents[1].sha !== pr.head.sha ||
      pushed.parents[0]?.sha !== before ||
      !shaPattern.test(checked.tree.sha) ||
      checked.tree.sha !== pushed.tree.sha
    )
      return all('The tested tree or merge parents differ from this push.');
    return {
      os: ['ubuntu-latest'],
      reason: `Reusing Windows and macOS from PR #${pr.number}, [CI run ${run.id}](https://github.com/${repo}/actions/runs/${run.id}), tree ${checked.tree.sha}.`,
    };
  } catch {
    return all('GitHub verification unavailable. Running all platforms.');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const repo = process.env.GITHUB_REPOSITORY;
  const result = await selectPlatforms({
    repo,
    sha: process.env.GITHUB_SHA,
    before: process.env.BEFORE_SHA,
    async get(path) {
      const response = await fetch(`https://api.github.com/repos/${repo}${path}`, {
        headers: {
          Authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
          Accept: 'application/vnd.github+json',
        },
        signal: AbortSignal.timeout(8_000),
      });
      if (!response.ok) throw new Error('GitHub lookup failed.');
      return response.json();
    },
  });
  console.log(result.reason);
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, result.reason + '\n');
  appendFileSync(process.env.GITHUB_OUTPUT, `os=${JSON.stringify(result.os)}\n`);
}
