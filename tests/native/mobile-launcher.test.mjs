import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  filterLaunchPlaces, launchOutcomeUnknown, launchPlaces, loadLaunchDraft, loadLauncherMru,
  resolveInitialLauncherContext, saveLaunchDraft, saveLauncherMru,
} from '../../mobile-app/src/models/launcherModels.ts';

const project = (id, path, lastOpened, extra = {}) => ({
  id, path, lastOpened, name: path.split('/').pop(), available: true, preferredTool: null, ...extra,
});
const tool = (id, extra = {}) => ({ id, name: id, installed: true, acpSupported: true, ...extra });
const catalog = (extra = {}) => ({
  generated_at: 1, workspaces: [], presets: [], remote_targets: [], home_directory: '/home/dev',
  projects: [project('a', '/srv/a', 10), project('b', '/srv/b', 20)],
  adapters: [tool('one'), tool('two')],
  ...extra,
});
const session = (projectId, directory, updatedAt, toolId = 'one') => ({ projectId, directory, updatedAt, toolId });
const record = (extra = {}) => ({
  targetId: 'local', locationKind: 'project', projectId: 'a', workspaceId: null, repositoryId: null,
  directory: '/srv/a', toolId: 'two', interaction: 'acp', presetId: null, updatedAt: 5, ...extra,
});
const memory = () => {
  const map = new Map();
  return { map, getItem: (k) => map.get(k) ?? null, setItem: (k, v) => map.set(k, v), removeItem: (k) => map.delete(k) };
};

test('the last launch wins; without one, the project of the last session; then the project opened last', () => {
  const recent = [session('a', '/srv/a', 30), session(null, '/tmp/elsewhere', 90)];
  assert.equal(resolveInitialLauncherContext(catalog(), record({ projectId: 'b' }), recent).projectId, 'b');
  assert.equal(resolveInitialLauncherContext(catalog(), null, recent).projectId, 'a');
  assert.equal(resolveInitialLauncherContext(catalog(), null, []).projectId, 'b');
  // A session without a project still belongs to one by its folder.
  assert.equal(resolveInitialLauncherContext(catalog(), null, [session(null, '/srv/a/', 1)]).projectId, 'a');
});

test('a project that is gone or whose folder is missing is not suggested', () => {
  assert.equal(resolveInitialLauncherContext(catalog(), record({ projectId: 'gone' }), []).projectId, 'b');
  const missing = catalog({ projects: [project('a', '/srv/a', 10), project('b', '/srv/b', 20, { available: false })] });
  assert.equal(resolveInitialLauncherContext(missing, record({ projectId: 'b' }), []).projectId, 'a');
  const none = resolveInitialLauncherContext(catalog({ projects: [] }), null, []);
  assert.deepEqual([none.locationKind, none.customDirectory], ['custom', '/home/dev']);
});

test('a tool that is uninstalled or cannot run this kind of session is never chosen', () => {
  const choose = (adapters, mru, recent = []) =>
    resolveInitialLauncherContext(catalog({ adapters }), mru, recent).toolId;
  assert.equal(choose([tool('one'), tool('two')], record()), 'two');
  assert.equal(choose([tool('one'), tool('two', { installed: false })], record()), 'one');
  assert.equal(choose([tool('one'), tool('two', { acpSupported: false })], record()), 'one');
  assert.equal(choose([tool('one'), tool('two', { acpSupported: false })], record({ interaction: 'terminal' })), 'two');
  assert.equal(choose([tool('one', { installed: false })], record()), '');
  assert.equal(choose([tool('one'), tool('two')], null, [session('a', '/srv/a', 1, 'two')]), 'two');
});

test('places: last used first, twins marked, repositories of business projects included once', () => {
  const places = launchPlaces(catalog({
    projects: [project('a', '/srv/x/site', 10), project('b', '/srv/y/site', 20), project('c', '/srv/c', 1_700_000_000_000)],
    workspaces: [{ id: 'w', name: 'Shop', repositories: [
      { id: 'r1', name: 'api', locations: [{ path: '/srv/api', available: true }] },
      { id: 'r2', name: 'c', locations: [{ path: '/srv/c/', available: true }] },
    ] }],
  }), 'local', [session(null, '/srv/api', 50)]);
  assert.deepEqual(places.map((place) => [place.path, place.duplicate]), [
    ['/srv/c', false], ['/srv/api', false], ['/srv/y/site', true], ['/srv/x/site', true],
  ]);
  assert.deepEqual([places[1].kind, places[1].workspaceId, places[1].repositoryId], ['workspace', 'w', 'r1']);
  assert.deepEqual(filterLaunchPlaces(places, ' SITE x ').map((place) => place.projectId), ['a']);
  assert.equal(filterLaunchPlaces(places, '').length, 4);
});

test('drafts: one per host, kept with what was picked, gone with the text', () => {
  const store = memory();
  saveLaunchDraft('one', { text: 'Fix it', choice: record() }, store);
  saveLaunchDraft('two', { text: 'Other', choice: null }, store);
  assert.deepEqual(loadLaunchDraft('one', store), { text: 'Fix it', choice: record() });
  assert.equal(loadLaunchDraft('two', store).text, 'Other');
  saveLaunchDraft('one', { text: '  ', choice: record() }, store);
  assert.deepEqual(loadLaunchDraft('one', store), { text: '', choice: null });
  store.setItem('cliora.mobile.launcher.draft.two', '{broken');
  assert.deepEqual(loadLaunchDraft('two', store), { text: '', choice: null });
});

test('nothing that is stored can bring YOLO back', () => {
  const store = memory();
  store.setItem('cliora.mobile.launcher.mru.h', JSON.stringify({ ...record(), mode: 'yolo', permMode: 'yolo' }));
  assert.deepEqual(loadLauncherMru('h', store), record());
  saveLauncherMru('h', record(), store);
  assert.doesNotMatch(store.getItem('cliora.mobile.launcher.mru.h'), /yolo/i);
});

test('a lost answer is unknown, a refusal and a request that never left are not', () => {
  assert.equal(launchOutcomeUnknown({ code: 'rpc_timeout', message: 'Desktop RPC request timed out' }), true);
  assert.equal(launchOutcomeUnknown({ code: 'host_offline', message: 'Connection closed' }), true);
  assert.equal(launchOutcomeUnknown({ code: 'reconnecting', message: 'Not connected to desktop host (reconnecting)' }), false);
  assert.equal(launchOutcomeUnknown({ code: 'invalid_request', message: 'No such directory' }), false);
});
