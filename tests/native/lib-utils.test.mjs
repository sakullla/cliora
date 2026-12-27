import assert from 'node:assert/strict';
import { test } from 'node:test';
import { attachmentPastes, quoteAttachmentPath } from '../../src/adapters/attachments.ts';
import { BoundedCache } from '../../src/lib/boundedCache.ts';
import { inferWorkspaceScope } from '../../src/lib/workspaceScope.ts';

const location = (path, extra = {}) => ({ id: path, hostId: 'h', path, projectId: null, targetId: null, available: true, kind: 'repository', reason: null, worktrees: [], ...extra });
const workspaces = [
  { id: 'e2e', name: '示例项目', revision: 1, manifestPath: null, manifestRevision: null, error: null, repositories: [
    { id: 'biz', name: 'demo-app-example-service', favorite: false, locations: [location('/Users/me/demo/demo-app-example-service', { projectId: 'p-biz', worktrees: [{ name: 'fix', branch: 'fix', path: '/Users/me/worktrees/fix', current: false }] })] },
    { id: 'root', name: 'demo', favorite: false, locations: [location('/Users/me/demo')] },
  ] },
  { id: 'qs', name: '示例工作区', revision: 1, manifestPath: null, manifestRevision: null, error: null, repositories: [
    { id: 'menu', name: 'menu', favorite: false, locations: [location('/Users/me/demo-group/menu'), location('/remote/menu', { targetId: 'ssh-1' })] },
  ] },
];

test("attachments quoting/capability extension, BoundedCache LRU/TTL, and workspaceScope inference", (t) => {
  // attachment formatting extends through a capability, without a shared CLI switch
  (() => {
  const paths = ['/project/a.png', '/project/b.png'];
  const adapter = { id: 'future-cli', attachmentPastes: list => list.map(item => `@${item}`) };
  assert.deepEqual(attachmentPastes(adapter, paths), ['@/project/a.png', '@/project/b.png']);
  assert.deepEqual(attachmentPastes({ id: 'unknown' }, paths), ['/project/a.png /project/b.png']);
  })();

  // attachment paths preserve spaces and Windows paths while rejecting terminal controls
  (() => {
  assert.equal(quoteAttachmentPath('C:\\work\\图 片.png'), '"C:/work/图 片.png"');
  assert.equal(quoteAttachmentPath('/project/图 片.png'), '"/project/图 片.png"');
  assert.equal(quoteAttachmentPath('/tmp/$(id).png'), '"/tmp/\\$(id).png"');
  for (const badPath of ['', '/tmp/a\nenter', '/tmp/\x1b[201~', '/tmp/a\0.png']) {
    assert.throws(() => attachmentPastes({ id: 'future-cli', attachmentPastes: () => ['unsafe'] }, [badPath]));
  }
  })();

  // presentation caches evict least recently used entries and replace without growing
  (() => {
  const cache = new BoundedCache(2);
  cache.set('a', 1); cache.set('b', 2);
  assert.equal(cache.get('a'), 1);
  cache.set('c', 3);
  assert.equal(cache.get('b'), undefined);
  cache.set('a', 4);
  assert.equal(cache.size, 2);
  assert.equal(cache.get('a'), 4);
  cache.delete('a');
  assert.equal(cache.get('a'), undefined);
  })();

  // reads do not renew TTL and writes prune expired entries across keys
  (() => {
  let now = 100;
  t.mock.method(Date, 'now', () => now);
  const cache = new BoundedCache(3, 20);
  cache.set('a', 1); cache.set('b', 2);
  now = 119;
  assert.equal(cache.get('a'), 1);
  now = 120;
  assert.equal(cache.get('a'), undefined);
  cache.set('c', 3);
  assert.equal(cache.size, 1);
  assert.equal(cache.get('b'), undefined);
  })();

  // a restored session without a saved binding finds its project by checkout path
  (() => {
  assert.deepEqual(inferWorkspaceScope({ directory: '/Users/me/demo/demo-app-example-service/', projectId: null }, workspaces), { workspaceId: 'e2e', repositoryId: 'biz' });
  assert.deepEqual(inferWorkspaceScope({ directory: '/Users/me/worktrees/fix', projectId: null }, workspaces), { workspaceId: 'e2e', repositoryId: 'biz' });
  })();

  // the native directory project and the deepest containing member are later fallbacks
  (() => {
  assert.deepEqual(inferWorkspaceScope({ directory: '/elsewhere', projectId: 'p-biz' }, workspaces), { workspaceId: 'e2e', repositoryId: 'biz' });
  assert.deepEqual(inferWorkspaceScope({ directory: '/Users/me/demo/demo-app-example-service/src', projectId: null }, workspaces), { workspaceId: 'e2e', repositoryId: 'biz' });
  assert.deepEqual(inferWorkspaceScope({ directory: '/Users/me/demo/other', projectId: null }, workspaces), { workspaceId: 'e2e', repositoryId: 'root' });
  })();

  // remote locations, unrelated folders and ambiguous claims are not guessed
  (() => {
  assert.equal(inferWorkspaceScope({ directory: '/remote/menu', projectId: null }, workspaces), null);
  assert.equal(inferWorkspaceScope({ directory: '/tmp/x', projectId: null }, workspaces), null);
  const twice = [...workspaces, { ...workspaces[1], id: 'qs2', repositories: [{ ...workspaces[1].repositories[0], id: 'menu2' }] }];
  assert.equal(inferWorkspaceScope({ directory: '/Users/me/demo-group/menu', projectId: null }, twice), null);
  })();

  // windows paths compare without case or separator differences
  (() => {
  const win = [{ ...workspaces[1], repositories: [{ id: 'w', name: 'w', favorite: false, locations: [location('C:\\Work\\Repo')] }] }];
  assert.deepEqual(inferWorkspaceScope({ directory: 'c:/work/repo/', projectId: null }, win), { workspaceId: 'qs', repositoryId: 'w' });
  })();
});
