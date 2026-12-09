import { readFileSync, appendFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

export function compareHistoryReports(baseline, candidate) {
  assert.equal(baseline.mode, 'application-history');
  assert.equal(candidate.mode, 'application-history');
  assert.deepEqual(candidate.fixture, baseline.fixture, 'The fixtures must be identical.');
  assert.equal(candidate.node, baseline.node, 'Use the same Node version.');
  assert.equal(candidate.platform, baseline.platform, 'Use the same platform.');
  assert.ok(candidate.browser, 'Candidate must measure the browser projection.');
  const old = baseline;
  const current = candidate.browser;
  const summedMedian = (value) => ['snapshotRead', 'snapshotEncode', 'snapshotDecode']
    .map((key) => value[key].medianMs).reduce((sum, n) => sum + n, 0);
  const baselineMs = summedMedian(old);
  const candidateMs = summedMedian(current);
  const reduction = (before, after) => {
    if (!Number.isFinite(before) || !Number.isFinite(after) || before < 0 || after < 0)
      throw new Error('Invalid benchmark metric.');
    return before === 0 ? null : Math.round((1 - after / before) * 1000) / 10;
  };
  return {
    fixture: old.fixture,
    node: old.node,
    platform: old.platform,
    baseline: {
      snapshotBytes: old.snapshotBytes,
      medianReadEncodeDecodeMs: baselineMs,
      serverAppendMedianMs: old.serverAppend.medianMs,
    },
    candidate: {
      snapshotBytes: current.snapshotBytes,
      medianReadEncodeDecodeMs: candidateMs,
      serverAppendMedianMs: candidate.serverAppend.medianMs,
      browserMessages: current.messageCount,
      browserActivities: current.activityCount,
      collectionBytes: current.collectionBytes,
    },
    reductionPercent: {
      payload: reduction(old.snapshotBytes, current.snapshotBytes),
      readEncodeDecode: reduction(baselineMs, candidateMs),
      serverAppend: reduction(old.serverAppend.medianMs, candidate.serverAppend.medianMs),
    },
    note: 'Synthetic fixture, same runner. Read+encode+decode sums medians, not measured end-to-end browser latency. No claim about actual M7 RSS or rendering.',
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [baseline, candidate, ...rest] = process.argv.slice(2);
  if (!baseline || !candidate || rest.length) throw new Error('Pass baseline.json and candidate.json.');
  const result = compareHistoryReports(JSON.parse(readFileSync(baseline, 'utf8')), JSON.parse(readFileSync(candidate, 'utf8')));
  const json = JSON.stringify(result, null, 2);
  console.log(json);
  if (process.env.GITHUB_STEP_SUMMARY) {
    const fence = String.fromCharCode(96).repeat(3);
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, '## Synthetic history comparison\n\n' + fence + 'json\n' + json + '\n' + fence + '\n');
  }
}
