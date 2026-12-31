import test from 'node:test';
import assert from 'node:assert/strict';
import {
  compareEdits, compareRecord, createWorkbenchWriter, editSessionMetadata, hydrateWorkbench, legacyWorkbenchData, restoreStars,
} from '../../src/features/sessions/workbenchPersistence.ts';

const group = (id) => ({
  id, title: id, prompt: 'Example', repositoryRoot: '/repo', createdAt: 1, adoptedCandidateId: null,
  baseRef: 'main', baseCommit: null, candidates: [{ id: 'a', sessionId: 'old' }],
});
const patch = (sessionId, props) => ({ kind: 'patch', meta: { sessionId, ...props } });

test('pre-hydration clicks win over the database snapshot and keep remapped star hosts and inbound links', () => {
  const stars = new Set([JSON.stringify(['ssh-1', 'old'])]);
  const legacy = legacyWorkbenchData([group('compare')], { old: 'old name' }, new Set(['archived']),
    { order: ['archived'], pinned: ['old'] }, stars);
  const edits = [
    patch('child', { handoffSourceId: 'old', parentSessionId: 'old', forkAnchorId: 'anchor' }),
    patch('new', { customName: 'renamed' }),
    { kind: 'restore', restored: { old: 'new' } },
    patch('new', { pinned: false, sortOrder: null }),
  ];
  const { saved, groups, meta } = hydrateWorkbench(legacy, edits);
  assert.equal(saved[0].candidates[0].sessionId, 'old');
  assert.equal(groups[0].candidates[0].sessionId, 'new');
  assert.equal(meta.has('old'), false);
  assert.equal(meta.get('new').customName, 'renamed');
  assert.equal(meta.get('new').pinned, false);
  assert.equal(meta.get('new').sortOrder, null);
  assert.equal(meta.get('new').starred, true);
  assert.equal(meta.get('new').meta.starHostId, 'ssh-1');
  assert.equal(meta.get('archived').archived, true);
  assert.equal(meta.get('child').handoffSourceId, 'new');
  assert.equal(meta.get('child').parentSessionId, 'new');
  assert.equal(meta.get('child').forkAnchorId, 'anchor');
  assert.deepEqual(editSessionMetadata(meta, [edits[2]]), meta);
  assert.deepEqual(restoreStars(stars, { old: 'new' }), new Set([JSON.stringify(['ssh-1', 'new'])]));
});

test('loading fifty Compare groups is read-only and one changed group produces a single write', () => {
  const source = Array.from({ length: 50 }, (_, index) => compareRecord(group('group-' + index)));
  const { saved, groups } = hydrateWorkbench({ compareGroups: source, sessionMeta: [] }, []);
  assert.deepEqual(compareEdits(saved, groups), []);
  const changed = groups.slice();
  changed[20] = { ...changed[20], adoptedCandidateId: 'a' };
  const edits = compareEdits(saved, changed);
  assert.equal(edits.length, 1);
  assert.equal(edits[0].group.id, 'group-20');
  assert.equal(edits[0].group.adoptedCandidateId, 'a');
  assert.deepEqual(compareEdits(changed, changed.slice(1)), [{ kind: 'deleteGroup', id: 'group-0' }]);
});

test('one drag becomes one transaction, and overlapping bursts cannot commit out of order', async () => {
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const started = Promise.withResolvers();
  const calls = [];
  const errors = [];
  const writer = createWorkbenchWriter(async (edits) => {
    calls.push(edits);
    if (calls.length === 1) {
      started.resolve();
      await first.promise;
    } else second.resolve();
  }, error => errors.push(error.message));
  const edits = Array.from({ length: 200 }, (_, index) => patch(String(index), { sortOrder: index }));
  for (const edit of edits) writer.enqueue(edit);
  await Promise.resolve();
  assert.equal(calls.length, 0);
  assert.deepEqual(writer.start(), edits);
  await started.promise;
  assert.deepEqual(calls, [edits]);
  const rename = patch('3', { customName: 'after' });
  writer.enqueue(rename);
  await Promise.resolve();
  assert.equal(calls.length, 1);
  first.reject(new Error('save failed'));
  await second.promise;
  assert.deepEqual(calls, [edits, [rename]]);
  assert.deepEqual(errors, ['save failed']);
});
