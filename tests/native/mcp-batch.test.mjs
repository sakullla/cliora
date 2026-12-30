import assert from 'node:assert/strict';
import { test } from 'node:test';
import { batchWrites, coversBatchTargets, pendingBatchTargets, recordBatchResult } from '../../src/components/mcp/mcpBatchModel.ts';
import { mcpComparisonText } from '../../src/lib/mcpMask.ts';

const alpha = { toolId: 'one', scope: 'global', projectPath: null, contextId: 'first', enabled: true };
const beta = { ...alpha, contextId: 'other', enabled: false };
const prepared = (target, status) => ({
  ...target, status, operation: 'write', baselineHash: 'snapshot-' + target.contextId, previewToken: 'preview-' + target.contextId,
});

test('each MCP write is tied to its preview and context, regardless of the response order', () => {
  const preview = { targets: [prepared(beta, 'conflict'), prepared(alpha, 'ready')] };
  assert.equal(batchWrites([alpha, beta], preview, false), null);
  const writes = batchWrites([alpha, beta], preview, true);
  assert.deepEqual(writes, [
    { ...beta, baselineHash: 'snapshot-other', previewToken: 'preview-other', allowReplace: true },
    { ...alpha, baselineHash: 'snapshot-first', previewToken: 'preview-first', allowReplace: false },
  ]);
  for (const invalid of [[], [alpha], [alpha, alpha], [alpha, { ...beta, projectPath: '/fixture' }]]) {
    assert.equal(batchWrites(invalid, preview, true), null);
  }
  assert.equal(coversBatchTargets([alpha], [{ ...prepared(alpha, 'ready'), operation: 'remove' }]), false);
  assert.deepEqual(batchWrites([], { targets: [] }, false), []);
});

test('MCP retries use the saved version and retain successes without writing them again', () => {
  const draft = { name: 'demo', expectedVersion: null, id: null };
  const definition = { ...draft, id: 'saved', version: 4, inLibrary: true };
  const first = recordBatchResult(draft, null, {
    definition, targets: [prepared(alpha, 'written'), prepared(beta, 'failed')],
  });
  assert.deepEqual(first.draft, { name: 'demo', id: 'saved', expectedVersion: 4, inLibrary: true });
  assert.deepEqual(pendingBatchTargets([alpha, beta], first.result), [beta]);
  const second = recordBatchResult(first.draft, first.result, {
    definition: { ...definition, version: 5 }, targets: [prepared(beta, 'written')],
  });
  assert.equal(second.draft.expectedVersion, 5);
  assert.equal(second.result.targets.length, 2);
  assert.equal(second.result.targets.every(target => target.status === 'written'), true);
  assert.deepEqual(pendingBatchTargets([alpha, beta], second.result), []);
});

test('MCP conflict columns protect the same credentials as the list and leave source values alone', () => {
  const entry = {
    command: 'npx --token=synthetic-arg',
    args: ['--api-key', 'synthetic-key', '--verbose'],
    env: { PGPASSWORD: 'synthetic-pass', REGION: 'east', API_KEY: '${REF}' },
    http_headers: { Authorization: 'Bearer synthetic-bearer', Cookie: 'a=synthetic-cookie' },
    extras: [{ name: 'AUTH_TOKEN', value: 'synthetic-credential' }],
    endpoint: 'https://user:synthetic-login@example.test/api?token=synthetic-auth&team=demo',
  };
  const original = structuredClone(entry);
  const text = mcpComparisonText(entry);
  assert.doesNotMatch(text, /synthetic/);
  assert.match(text, /--verbose/);
  assert.match(text, /east/);
  assert.match(text, /team=demo/);
  assert.ok(text.includes('${REF}'));
  assert.deepEqual(entry, original);
  assert.equal(mcpComparisonText(null), 'null');
});
