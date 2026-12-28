import assert from 'node:assert/strict';
import test from 'node:test';
import {
  commitFiles, filesOfLastTurn, namedChange, nextGitStep, reviewStep, safeExternalUrl, splitPath,
} from '../../mobile-app/src/components/changes/changesModel.ts';

const git = (patch = {}) => ({
  available: true, branch: 'feat/a', detachedHead: false, upstream: 'origin/feat/a', remoteName: 'origin',
  ahead: 0, behind: 0, inProgressOp: null, isLinkedWorktree: false, defaultBaseBranch: 'main',
  stagedFiles: [], unstagedFiles: [], untrackedFiles: [], conflictedFiles: [], recentCommits: [], ...patch,
});
const file = (path, code = 'M') => ({ path, code });

test('only an unusual change is named, from words and from git letters', () => {
  assert.deepEqual(['add', 'untracked', '?', 'A'].map(namedChange), ['add', 'add', 'add', 'add']);
  assert.deepEqual(['delete', 'D', 'rename', 'R', 'copy', 'C', 'U'].map(namedChange),
    ['delete', 'delete', 'rename', 'rename', 'copy', 'copy', 'conflict']);
  assert.deepEqual(['modify', 'M', ''].map(namedChange), [null, null, null]);
});

test('a path splits into its name and folder on every platform', () => {
  assert.deepEqual(splitPath('src/authz/mod.rs'), { name: 'mod.rs', parent: 'src/authz' });
  assert.deepEqual(splitPath('src\\authz\\mod.rs'), { name: 'mod.rs', parent: 'src/authz' });
  assert.deepEqual(splitPath('README.md'), { name: 'README.md', parent: '' });
});

test('the last turn narrows the list only when its record is complete', () => {
  const files = [{ path: 'src/a.rs' }, { path: 'src/b.rs' }];
  const turns = (...paths) => ({ available: true, items: paths.map((item) => ({ paths: item })) });
  assert.deepEqual(filesOfLastTurn(files, turns(['src/a.rs'], ['src/b.rs'])), { files: [files[1]], recorded: 1 });
  assert.deepEqual(filesOfLastTurn(files, turns(['app/src/a.rs'])), { files: [files[0]], recorded: 1 });
  assert.deepEqual(filesOfLastTurn(files, turns([])), { files: [], recorded: 0 });
  // Committed or restored files are not in the list any more. That is not the same as an unknown turn.
  assert.deepEqual(filesOfLastTurn(files, turns(['elsewhere.rs'])), { files: [], recorded: 1 });
  // The desktop shortens a long record.
  assert.equal(filesOfLastTurn(files, { available: true, items: [{ paths: ['src/a.rs'], changedFiles: 300 }] }), null);
  assert.equal(filesOfLastTurn(files, turns()), null);
  assert.equal(filesOfLastTurn(files, { available: true, items: [{}] }), null);
  assert.equal(filesOfLastTurn(files, null), null);
});

test('reading goes through the changes of a file and on to its neighbours', () => {
  const paths = ['a', 'b', 'c'];
  assert.deepEqual(reviewStep(1, { index: 0, count: 2 }, paths, 'b'), { kind: 'hunk', index: 1 });
  assert.deepEqual(reviewStep(1, { index: 1, count: 2 }, paths, 'b'), { kind: 'file', path: 'c', at: 'first' });
  assert.deepEqual(reviewStep(-1, { index: 0, count: 2 }, paths, 'b'), { kind: 'file', path: 'a', at: 'last' });
  // A binary or unreadable file has no change and must not stop the reader.
  assert.deepEqual(reviewStep(1, { index: 0, count: 0 }, paths, 'a'), { kind: 'file', path: 'b', at: 'first' });
  assert.equal(reviewStep(1, { index: 0, count: 0 }, paths, 'c'), null);
  assert.equal(reviewStep(-1, { index: 0, count: 1 }, paths, 'a'), null);
  assert.equal(reviewStep(1, { index: 0, count: 1 }, paths, 'gone'), null);
});

test('Git proposes commit, then push, then a pull request', () => {
  assert.equal(nextGitStep(git({ untrackedFiles: [file('a', '?')], ahead: 2 })), 'commit');
  assert.equal(nextGitStep(git({ conflictedFiles: ['a'] })), 'commit');
  assert.equal(nextGitStep(git({ ahead: 1 })), 'push');
  assert.equal(nextGitStep(git({ upstream: null })), 'push');
  assert.equal(nextGitStep(git()), 'pr');
  assert.equal(nextGitStep(git(), true), null);
  assert.equal(nextGitStep(git({ branch: 'main', upstream: 'origin/main' })), null);
  assert.equal(nextGitStep(git({ upstream: null, remoteName: null })), null);
  assert.equal(nextGitStep(git({ detachedHead: true, ahead: 1 })), null);
  assert.equal(nextGitStep(git({ inProgressOp: 'merge', stagedFiles: [file('a')] })), null);
});

test('a file has one row, and a partly staged one still has something to add', () => {
  const rows = commitFiles(git({
    stagedFiles: [file('b'), file('a')], unstagedFiles: [file('b'), file('c')],
    untrackedFiles: [file('d', '?')], conflictedFiles: ['c'],
  }));
  assert.deepEqual(rows, [
    { path: 'a', code: 'M', staged: true, partial: false },
    { path: 'b', code: 'M', staged: false, partial: true },
    { path: 'c', code: 'U', staged: false, partial: false },
    { path: 'd', code: '?', staged: false, partial: false },
  ]);
});

test('only web addresses become links', () => {
  assert.equal(safeExternalUrl(' https://example.com/pull/1 '), 'https://example.com/pull/1');
  for (const bad of ['javascript:alert(1)', 'file:///etc/passwd', 'https://a b', '', null]) assert.equal(safeExternalUrl(bad), null);
});
