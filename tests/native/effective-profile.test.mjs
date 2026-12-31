import assert from 'node:assert/strict';
import test from 'node:test';
import { effectiveProfile, profileQueries, projectAt } from '../../src/features/sessions/effectiveProfile.ts';

const project = (path, applied = {}, selected = {}) => ({ id: path, name: 'relay', path, appliedProfiles: applied, selectedProfiles: selected, reapplyProfiles: {} });
const read = (scopeKey, profileId, rest = {}) => ({ binding: profileId && { scopeKey, tool: 'codex', profileId, profileVersion: 1, managed: {}, ...rest }, profiles: [{ id: 'p1', version: 1 }, { id: 'p2', version: 1 }] });
const none = read('', null);
const choices = [{ toolId: 'codex', profileId: 'p1', profileName: 'a', active: true, model: '' }, { toolId: 'codex', profileId: 'p2', profileName: 'b', active: false, model: '' }];
const resolve = (rest) => effectiveProfile({ toolId: 'codex', directory: '/tmp/repo', projects: [project('/tmp/repo')], choices, own: none, global: read('global', 'p1'), ...rest });

test('the record of the folder comes before the global one', () => {
  const own = resolve({ projects: [project('/tmp/repo', { codex: 'p2' })], own: read('project:/tmp/repo', 'p2') });
  assert.deepEqual([own.profileId, own.target], ['p2', { scope: 'project', path: '/tmp/repo' }]);
  assert.deepEqual([resolve({}).profileId, resolve({}).target], ['p1', { scope: 'global' }]);
  assert.equal(resolve({ directory: null, projects: [project('/tmp/repo', { codex: 'p2' })] }).profileId, 'p1');
});

test('a selected configuration is not in use, and applying it stays with its project', () => {
  const current = resolve({ projects: [project('/tmp/repo', {}, { codex: 'p2' })] });
  assert.equal(current.profileId, 'p1');
  assert.deepEqual(current.target, { scope: 'global' });
  assert.deepEqual(current.pending, { profileId: 'p2', target: { scope: 'project', path: '/tmp/repo' } });
  assert.equal(resolve({ projects: [project('/tmp/repo', { codex: 'p2' }, { codex: 'p2' })], own: read('project:/tmp/repo', 'p2') }).pending, null);
});

test('another worktree never borrows the record of the main folder', () => {
  const projects = [project('/tmp/repo', { codex: 'p2' }, { codex: 'p2' })];
  const inherited = resolve({ directory: '/tmp/worktrees/feature', projects });
  assert.deepEqual([inherited.profileId, inherited.target, inherited.pending, inherited.project], ['p1', { scope: 'global' }, null, null]);
  const own = resolve({ directory: '/tmp/worktrees/feature', projects, own: read('project:/tmp/worktrees/feature', 'p2') });
  assert.deepEqual(own.target, { scope: 'project', path: '/tmp/worktrees/feature' });
});

test('what cannot be read is unknown and never the global configuration', () => {
  assert.deepEqual(resolve({ directory: '/tmp/gone', own: null }), { state: 'unknown', reason: 'directory' });
  assert.deepEqual(resolve({ directory: '  ' }), { state: 'unknown', reason: 'directory' });
  assert.deepEqual(resolve({ own: null }), { state: 'unknown', reason: 'directory' });
  assert.deepEqual(resolve({ global: null, choices: null }), { state: 'unknown', reason: 'global' });
  assert.equal(resolve({ global: null }).profileId, 'p1');
  assert.equal(resolve({ own: null, projects: [project('/tmp/repo', { codex: 'p2' })] }).profileId, 'p2');
});

test('a record that the project list leaves out after an edit is still in use', () => {
  const current = resolve({ own: read('project:/tmp/repo', 'p2', { profileVersion: 0 }) });
  assert.deepEqual([current.profileId, current.outdated, current.target.scope], ['p2', true, 'project']);
});

test('folders are compared as their own system does', () => {
  const at = (directory, path) => !!projectAt(directory, [project(path)]);
  assert.ok(at('/tmp/repo/', '/tmp/repo'));
  assert.ok(at('c:/Work/Repo/', 'C:\\work\\repo'));
  assert.ok(at('\\\\?\\C:\\work\\repo', 'C:\\Work\\repo'));
  assert.ok(!at('/tmp/Repo', '/tmp/repo'));
  assert.ok(!at('\\\\wsl$\\Ubuntu\\Repo', '\\\\wsl$\\Ubuntu\\repo'));
  assert.ok(!at('/tmp/repo/src', '/tmp/repo'));
  assert.ok(!at('', ''));
  assert.ok(!at('/', ''));
});

test('an official quota without a configuration counts only for its own account', () => {
  const official = (accountId) => ({ config: { identity: { profileId: null, accountId }, program: { kind: 'official', tool: 'codex' } } });
  const linked = { config: { identity: { profileId: 'p1', accountId: null }, program: { kind: 'builtin' } } };
  const oauth = resolve({ global: read('global', 'p1', { appliedSummary: { authentication: { kind: 'oauth', accountId: 'mine' } } }) });
  const mine = official('mine');
  assert.deepEqual(profileQueries(oauth, 'codex', [official('other'), official(null), mine]), [mine]);
  assert.deepEqual(profileQueries(oauth, 'codex', [linked, mine]), [linked]);
  assert.deepEqual(profileQueries(resolve({}), 'codex', [official('other'), official(null)]), []);
  assert.deepEqual(profileQueries(resolve({ global: none, choices: [] }), 'codex', [mine]), [mine]);
  assert.deepEqual(profileQueries(resolve({ own: null }), 'codex', [linked, mine]), []);
});
