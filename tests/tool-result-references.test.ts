import assert from 'node:assert/strict';
import { mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { normalizeContext } from '@earendil-works/pi-ai';
import { createToolResultReferences } from '../src/server/runtime/tool-result-references.js';

test('ordinary input needs no saved result and recovery can read exact UTF-8 pages after restart', async (t) => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'loom-tool-results-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const references = createToolResultReferences(directory, 'session-one');
  const text = 'あ'.repeat(2_000) + ' Exact detail in the middle. ' + 'い'.repeat(2_300);
  const transcript = normalizeContext({
    messages: [
      {
        role: 'toolResult',
        toolCallId: 'original-call',
        toolName: 'read_file',
        timestamp: 1,
        isError: false,
        content: [{ type: 'text', text }],
      },
    ],
  });
  assert.equal(references.project(transcript), transcript);
  assert.deepEqual(await readdir(directory), []);

  assert.equal(await references.compactLargest(transcript), true);
  const view = references.project(transcript);
  const preview = JSON.stringify(view.messages);
  const reference = preview.match(/loom-result:[a-f0-9]{24}:[a-f0-9]{64}/)?.[0];
  assert.ok(reference);
  assert.equal(preview.includes('Exact detail in the middle'), false);
  const reloaded = createToolResultReferences(directory, 'session-one');
  const first = await reloaded.read(reference, 1, 1);
  assert.match(first, /Next offset: 256/);
  assert.doesNotMatch(first, /�/);
  assert.match(await reloaded.read(reference, 6_001, 1), /Exact detail in the middle/);
  await assert.rejects(
    createToolResultReferences(directory, 'another-session').read(reference),
    /unavailable in the current conversation/,
  );
});
