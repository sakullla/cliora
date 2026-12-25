import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  archiveRemoteKey,
  disambiguateDirectoryLabels,
  isSessionArchived,
  isShellWindowTitle,
  lookupGitRoot,
  migrateCollapsedProjectKeys,
  normalizeRailDirectoryKey,
  placeParts,
  projectForSessionDirectory,
  promptName,
  railPlace,
  railTaskTitle,
  recordTitleFor,
  remapArchivedIds,
  reorderSubsetInPlace,
  resolveLocalRepoGroup,
  sessionNames,
  splitActivityGlyph,
  stripPlaceSuffix,
} from '../../src/features/sessions/railTitle.ts';

test('shell window titles and paths are not task titles', () => {
  for (const title of ['Windows PowerShell', '管理员: Windows PowerShell', 'pwsh', 'PowerShell 7.5', 'cmd.exe', '命令提示符', 'C:\\Program Files\\PowerShell\\7\\pwsh.exe', '~/project', '/usr/bin/bash']) {
    assert.equal(isShellWindowTitle(title), true, title);
  }
  for (const title of ['优化启动至 CLI 完整加载的速度', 'Fix the login flow', 'Kiro']) {
    assert.equal(isShellWindowTitle(title), false, title);
  }
});

test('a trailing folder name is dropped only when it repeats the session folder', () => {
  assert.equal(stripPlaceSuffix('优化启动至 CLI 完整加载的速度 | cliora', ['C:\\Users\\me\\IdeaProjects\\cliora']), '优化启动至 CLI 完整加载的速度');
  assert.equal(stripPlaceSuffix('Review PR - cliora', ['cliora']), 'Review PR');
  assert.equal(stripPlaceSuffix('Review PR - other', ['cliora']), 'Review PR - other');
  assert.equal(stripPlaceSuffix('a-b-c', ['c:\\x\\y']), 'a-b-c');
});

test('a hyphenated folder name is dropped whole, and a hyphen inside a word is not a separator', () => {
  const place = '/Users/me/project/demo-group/demo-app-core-sample-api-fetch';
  assert.equal(stripPlaceSuffix('创建工作树并更新示例接口 | demo-app-core-sample-api-fetch', [place]), '创建工作树并更新示例接口');
  assert.equal(stripPlaceSuffix('Fix login · acme-svc-orders', ['C:\\Projects\\acme-svc-orders']), 'Fix login');
  assert.equal(stripPlaceSuffix('Fix login — acme-svc-orders', ['acme-svc-orders']), 'Fix login');
  // The repository name of a linked worktree counts as well as its own folder.
  assert.equal(stripPlaceSuffix('Ship it | acme-svc', ['/w/acme-svc-fetch', 'acme-svc']), 'Ship it');
  assert.equal(stripPlaceSuffix('Ship my-acme-svc', ['acme-svc']), 'Ship my-acme-svc');
  assert.equal(stripPlaceSuffix('Ship it | my-acme-svc', ['acme-svc']), 'Ship it | my-acme-svc');
  assert.equal(stripPlaceSuffix('acme-svc', ['acme-svc']), 'acme-svc');
});

test('the rail falls back to the tool name when the title adds nothing', () => {
  assert.equal(railTaskTitle('Windows PowerShell', 'Kiro', ['C:\\Users\\me\\project\\cliora']), '');
  assert.equal(railTaskTitle('Codex', 'Codex', []), '');
  assert.equal(railTaskTitle('实现文章目录 | site', 'Claude Code', ['', '/home/me/site']), '实现文章目录');
});

test('a title that is only a mark, one character or the CLI itself names no task', () => {
  const place = ['/Users/me/shop-api'];
  // Pi writes "π - folder" until it names the session, then "π - name - folder".
  assert.equal(railTaskTitle('π - shop-api', 'Pi', place), '');
  assert.equal(railTaskTitle('π - 修复优惠券叠加 - shop-api', 'Pi', place), '修复优惠券叠加');
  assert.equal(railTaskTitle('π - Fix the login flow - shop-api', 'Pi', place), 'Fix the login flow');
  for (const [title, tool] of [['π', 'Pi'], ['✳', 'Claude Code'], ['✳ ✶', 'Claude Code'], ['>_', 'Codex'], ['· —', 'Codex'], ['修', 'Codex'], ['x', 'Codex'], ['✳ Claude Code', 'Claude Code'], ['codex | shop-api', 'Codex'], ['shop-api', 'Pi'], ['', 'Pi']]) {
    assert.equal(railTaskTitle(title, tool, place), '', title);
  }
  // The rule looks at the title, not at the CLI: any tool may use any mark.
  assert.equal(railTaskTitle('λ - shop-api', 'Some CLI', place), '');
  assert.equal(railTaskTitle('Some CLI - 整理文档 - shop-api', 'Some CLI', place), '整理文档');
  for (const title of ['修复', 'v2', '重做结算页布局', '#123 fix login', 'A - B 对照实验', 'Review PR - other']) {
    assert.notEqual(railTaskTitle(title, 'Codex', place), '', title);
  }
  assert.equal(railTaskTitle('Review PR - other', 'Codex', place), 'Review PR - other');
  assert.equal(railTaskTitle('修复登录 | shop-api', 'Codex', place), '修复登录');
});

test('a prompt becomes a name by its first line, without secret references', () => {
  assert.equal(promptName('\n\n  把导出  改成流式 \n第二行'), '把导出 改成流式');
  assert.equal(promptName('{{cliora-secret:4f6a0c1e-0000-4000-8000-000000000000}}\n检查网关'), '检查网关');
  assert.equal(promptName('用 {{cliora-secret:4f6a0c1e-0000-4000-8000-000000000000}} 登录'), '用 登录');
  assert.equal(promptName('—— \n'), '');
  assert.equal(promptName(null), '');
  assert.equal([...promptName('长'.repeat(200))].length, 81);
});

test('a saved record names a terminal only when nothing else could own it', () => {
  const session = { id: 'a', toolId: 'pi', directory: '/work/shop-api', startedAt: 100_000 };
  const record = { toolId: 'pi', cwd: '/work/shop-api/', title: '修复优惠券叠加', startedAt: 130_000, updatedAt: 140_000 };
  assert.equal(recordTitleFor(session, [session], [record]), '修复优惠券叠加');
  // A resumed record began earlier and was written since.
  assert.equal(recordTitleFor(session, [session], [{ ...record, startedAt: 10 }]), '修复优惠券叠加');
  for (const [label, sessions, records] of [
    ['older record', [session], [{ ...record, updatedAt: 50_000 }]],
    ['other folder', [session], [{ ...record, cwd: '/work/shop-web' }]],
    ['other CLI', [session], [{ ...record, toolId: 'codex' }]],
    ['two records', [session], [record, { ...record, title: '另一条' }]],
    ['two sessions', [session, { ...session, id: 'b' }], [record]],
  ]) assert.equal(recordTitleFor(session, sessions, records), '', label);
  assert.equal(recordTitleFor({ ...session, directory: null }, [session], [record]), '');
});

test('every session has a name, and rows of one group read differently', () => {
  const row = (id, extra = {}) => ({ id, group: 'shop-api', toolName: 'Pi', titles: [''], place: 'main', marks: ['14:32', id], ...extra });
  const names = (rows) => [...sessionNames(rows).values()];
  assert.deepEqual(names([row('a', { custom: ' 我的会话 ', titles: ['标题'] }), row('b', { titles: ['', '第一条提问'] }), row('c')]), ['我的会话', '第一条提问', 'Pi · main']);
  assert.deepEqual(names([row('a', { place: null })]), ['Pi']);
  // Same name in one group: the start time, then the id when that is the same too.
  assert.deepEqual(names([row('a'), row('b', { marks: ['15:01', 'b'] })]), ['Pi · main · 14:32', 'Pi · main · 15:01']);
  assert.deepEqual(names([row('a'), row('b')]), ['Pi · main · a', 'Pi · main · b']);
  assert.deepEqual(names([row('a', { titles: ['修复登录'] }), row('b', { titles: ['修复登录'], marks: ['15:01', 'b'] })]), ['修复登录 · 14:32', '修复登录 · 15:01']);
  assert.deepEqual(names([row('a'), row('b', { group: 'shop-web' }), row('c', { place: 'dev' })]), ['Pi · main', 'Pi · main', 'Pi · dev']);
  // What the user typed stays as typed; the other row steps aside.
  assert.deepEqual(names([row('a', { custom: '登录' }), row('b', { titles: ['登录'] })]), ['登录', '登录 · 14:32']);
  // A remote session is told apart by its id, which is what its host lists.
  assert.deepEqual(names([row('a', { toolName: 'Codex', place: 'dev', marks: ['1a2b3c4d'] }), row('b', { toolName: 'Codex', place: 'dev', marks: ['5e6f7a8b'] })]), ['Codex · dev · 1a2b3c4d', 'Codex · dev · 5e6f7a8b']);
});

test('the rail place is the project name or the folder name', () => {
  assert.equal(railPlace('栖点 · 桌面工具', 'C:\\Projects\\cliora'), '栖点 · 桌面工具');
  assert.equal(railPlace(undefined, 'C:\\Users\\me\\IdeaProjects\\cliora\\'), 'cliora');
  assert.equal(railPlace(undefined, '/srv/api-service'), 'api-service');
  assert.equal(railPlace(undefined, null), '');
});

test('a title that only names the session folder falls back to the tool name', () => {
  assert.equal(railTaskTitle('fixture-user', 'Codex', ['', 'C:\\Users\\fixture-user']), '');
  assert.equal(railTaskTitle('cliora', 'Codex', ['栖点', '/home/me/cliora/']), '');
  assert.equal(railTaskTitle('Fix cliora build', 'Codex', ['', '/home/me/cliora']), 'Fix cliora build');
});

test('the animated status glyph is split from the stable task text', () => {
  // Claude Code cycles half circles and stars; Codex prefixes braille spinner frames; Gemini uses diamonds.
  for (const frame of ['◐', '◓', '◑', '◒', '✳', '✶', '✻', '✽', '✢', '·', '*', '⠋']) {
    assert.deepEqual(splitActivityGlyph(`${frame} Claude Code`), { glyph: frame, text: 'Claude Code' }, frame);
  }
  assert.deepEqual(splitActivityGlyph('◑ ✶ 修复登录'), { glyph: '◑ ✶', text: '修复登录' });
  assert.deepEqual(splitActivityGlyph('◇  Ready (cliora)'), { glyph: '◇', text: 'Ready (cliora)' });
  assert.deepEqual(splitActivityGlyph('✋️ Action Required'), { glyph: '✋️', text: 'Action Required' });
  assert.deepEqual(splitActivityGlyph('✨ 远端修复'), { glyph: '✨', text: '远端修复' });
  // Ordinary titles have no glyph.
  for (const title of ['#123 fix login', 'Fix the login flow', '优化启动速度', '(draft) notes', '⠀⠁']) {
    assert.deepEqual(splitActivityGlyph(title), { glyph: '', text: title }, title);
  }
});

test('sibling folders with a shared prefix keep their distinguishing tail visible', () => {
  const parts = placeParts(['acme-svc-orders', 'acme-svc-billing', 'notes', 'acme-svc-orders']);
  assert.deepEqual(parts.get('acme-svc-orders'), { head: 'acme-svc-', tail: 'orders' });
  assert.deepEqual(parts.get('acme-svc-billing'), { head: 'acme-svc-', tail: 'billing' });
  assert.deepEqual(parts.get('notes'), { head: '', tail: 'notes' });
  // Matching ignores case, and a label that is itself a sibling's prefix stays whole.
  assert.deepEqual(placeParts(['Acme-Svc-Orders', 'acme-svc-billing']).get('Acme-Svc-Orders'), { head: 'Acme-Svc-', tail: 'Orders' });
  assert.deepEqual(placeParts(['app', 'app-web']).get('app'), { head: '', tail: 'app' });
  assert.deepEqual(placeParts(['app', 'app-web']).get('app-web'), { head: '', tail: 'app-web' });
});

test('a long lone folder name folds its head and keeps a readable end', () => {
  assert.deepEqual(placeParts(['warehouse-inventory-sync']).get('warehouse-inventory-sync'), { head: 'warehouse-', tail: 'inventory-sync' });
  assert.deepEqual(placeParts(['example_payment_gateway']).get('example_payment_gateway'), { head: 'example_', tail: 'payment_gateway' });
  // Short heads are not worth an ellipsis; short or unsplittable labels stay whole.
  assert.deepEqual(placeParts(['ab-cd', 'ab-ef']).get('ab-cd'), { head: '', tail: 'ab-cd' });
  assert.deepEqual(placeParts(['栖点 · 桌面工具']).get('栖点 · 桌面工具'), { head: '', tail: '栖点 · 桌面工具' });
  assert.deepEqual(placeParts(['averyveryverylongfoldername']).get('averyveryverylongfoldername'), { head: '', tail: 'averyveryverylongfoldername' });
});

test('normalizeRailDirectoryKey normalizes separators, dot segments, trailing slashes and casing', () => {
  assert.equal(normalizeRailDirectoryKey('C:\\Users\\Me\\Cliora\\'), 'c:/users/me/cliora');
  assert.equal(normalizeRailDirectoryKey('\\\\?\\C:\\Users\\Me\\Cliora\\'), 'c:/users/me/cliora');
  assert.equal(normalizeRailDirectoryKey('\\\\?\\UNC\\Server\\Share\\Repo\\'), '//server/share/repo');
  assert.equal(normalizeRailDirectoryKey('c:/users/me/./other/../cliora///'), 'c:/users/me/cliora');
  assert.equal(normalizeRailDirectoryKey('/srv/project//sub/../cliora/'), '/srv/project/cliora');
  assert.equal(normalizeRailDirectoryKey('/Users/Me/Cliora/', { caseInsensitive: true }), '/users/me/cliora');
  assert.equal(normalizeRailDirectoryKey('/Users/Me/Cliora/', { caseInsensitive: false }), '/Users/Me/Cliora');
  assert.equal(normalizeRailDirectoryKey('/'), '/');
  assert.equal(normalizeRailDirectoryKey('   '), '');
  assert.equal(normalizeRailDirectoryKey(null), '');
});

test('projectForSessionDirectory merges local sessions on the same normalized directory while refusing mismatched worktrees and remote sessions', () => {
  const projects = [
    { id: 'p-wt', name: 'k2-ui-art-book-new-插画分类整理', path: '/demo/k2-ui-art-book-new-插画分类整理' },
    { id: 'p-main-ws', name: 'workspace-copy', path: '/demo/k2-ui-art-book-new', workspaceBacked: true },
    { id: 'p-main', name: 'k2-ui-art-book-new', path: '/demo/k2-ui-art-book-new' },
    { id: 'p-ws-only', name: 'ws-only', path: '/demo/ws-only', workspaceBacked: true },
  ];
  // Matching directory keeps the bound project.
  assert.equal(
    projectForSessionDirectory({ projectId: 'p-wt', directory: '/demo/k2-ui-art-book-new-插画分类整理' }, projects)?.name,
    'k2-ui-art-book-new-插画分类整理',
  );
  // Switched to main checkout while carrying old worktree projectId -> resolves to non-workspaceBacked main project.
  assert.equal(
    projectForSessionDirectory({ projectId: 'p-wt', directory: '/demo/k2-ui-art-book-new' }, projects)?.name,
    'k2-ui-art-book-new',
  );
  // Switched to an unregistered worktree -> returns undefined so callers fall back to session.directory.
  assert.equal(
    projectForSessionDirectory({ projectId: 'p-wt', directory: '/demo/k2-ui-art-book-new-map-fetch' }, projects),
    undefined,
  );
  // Standalone local session (projectId: null) or custom projectId falls back by normalized directory (R2).
  assert.equal(
    projectForSessionDirectory({ projectId: null, directory: '/demo/k2-ui-art-book-new/' }, projects)?.id,
    'p-main',
  );
  assert.equal(
    projectForSessionDirectory({ projectId: 'custom:/demo/ws-only', directory: '/demo/./ws-only/' }, projects)?.id,
    'p-ws-only',
  );
  // Never hijacks a remote session with a local project.
  assert.equal(projectForSessionDirectory({ projectId: 'remote:p-main', directory: '/demo/k2-ui-art-book-new' }, projects), undefined);
});

test('archive helpers remap restored ids, track stable remote session keys, and migrate collapsed project keys', () => {
  const remoteSession = { id: 'local-temp-1', projectId: 'remote:rp1', remoteSessionId: 'rs-42' };
  const localSession = { id: 'old-1', projectId: 'p1', remoteSessionId: null };
  assert.equal(archiveRemoteKey(remoteSession), 'remote:rs-42');
  assert.equal(archiveRemoteKey(localSession), null);

  const archived = new Set(['old-1', 'remote:rs-42']);
  assert.equal(isSessionArchived(localSession, archived), true);
  assert.equal(isSessionArchived({ ...remoteSession, id: 'reconnected-99' }, archived), true);

  const remapped = remapArchivedIds(archived, { 'old-1': 'new-1' });
  assert.equal(remapped.has('old-1'), false);
  assert.equal(remapped.has('new-1'), true);
  assert.equal(remapped.has('remote:rs-42'), true);

  const migrated = migrateCollapsedProjectKeys(
    new Set(['project:p1', 'remote:rp1', 'dir:/work//demo/', 'endpoint']),
    [{ id: 'p1', path: '/Users/dev/app/' }],
    [{ id: 'rp1', targetId: 'ssh-prod', path: '/srv/API/' }],
  );
  assert.equal(migrated.changed, true);
  assert.equal(migrated.keys.has(`dir:${normalizeRailDirectoryKey('/Users/dev/app/')}`), true);
  assert.equal(migrated.keys.has('remote-dir:ssh-prod:/srv/API'), true);
  assert.equal(migrated.keys.has(`dir:${normalizeRailDirectoryKey('/work/demo')}`), true);
  assert.equal(migrated.keys.has('endpoint'), true);
});

test('disambiguateDirectoryLabels keeps unique basenames short and includes parent for collisions', () => {
  const labels = disambiguateDirectoryLabels([
    '/srv/project/cliora',
    '/work/team-a/web',
    '/work/team-b/web/',
    'C:\\Users\\me\\alpha\\web',
    '/srv/notes',
  ]);
  assert.equal(labels.get('/srv/project/cliora'), 'cliora');
  assert.equal(labels.get('/srv/notes'), 'notes');
  assert.equal(labels.get('/work/team-a/web'), 'team-a/web');
  assert.equal(labels.get('/work/team-b/web'), 'team-b/web');
  assert.equal(labels.get('c:/users/me/alpha/web'), 'alpha/web');
});

test('reorderSubsetInPlace backfills reordered group ids into their original slots without hoisting the group', () => {
  assert.deepEqual(
    reorderSubsetInPlace(['a1', 'a2', 'b1', 'b2', 'c1'], ['b2', 'b1']),
    ['a1', 'a2', 'b2', 'b1', 'c1'],
  );
  // Interleaved group sessions still preserve every other session's exact index.
  assert.deepEqual(
    reorderSubsetInPlace(['a1', 'b1', 'a2', 'b2'], ['b2', 'b1']),
    ['a1', 'b2', 'a2', 'b1'],
  );
  // Any id missing from base is appended cleanly while deduplicating base entries.
  assert.deepEqual(
    reorderSubsetInPlace(['a1', 'a1', 'b1'], ['b2', 'b1']),
    ['a1', 'b2', 'b1'],
  );
});

test('resolveLocalRepoGroup merges Cliora & external linked worktrees under their canonical main checkout while isolating same-named repos (R2)', () => {
  const projects = [
    { id: 'p-cliora', name: 'cliora', path: '/Users/dev/repos/cliora' },
    { id: 'p-other', name: 'app-a', path: '/work/team-a/app' },
  ];
  const gitRoots = {
    '/Users/dev/repos/cliora': {
      mainCheckout: '/Users/dev/repos/cliora',
      repository: 'cliora',
      branch: 'main',
      isWorktree: false,
    },
    '/Users/dev/repos/.worktrees/cliora-feat-inbox': {
      mainCheckout: '/Users/dev/repos/cliora',
      repository: 'cliora',
      branch: 'feat/inbox',
      worktree: 'cliora-feat-inbox',
      isWorktree: true,
    },
    '/tmp/external-wt/cliora-hotfix': {
      mainCheckout: '/Users/dev/repos/cliora',
      repository: 'cliora',
      branch: 'hotfix/auth',
      isWorktree: true,
    },
    '/work/team-a/app': {
      mainCheckout: '/work/team-a/app',
      repository: 'app',
      branch: 'main',
      isWorktree: false,
    },
    '/work/team-b/app': {
      mainCheckout: '/work/team-b/app',
      repository: 'app',
      branch: 'dev',
      isWorktree: false,
    },
  };

  assert.equal(lookupGitRoot('/Users/dev/repos/.worktrees/cliora-feat-inbox/', gitRoots)?.branch, 'feat/inbox');

  const mainGroup = resolveLocalRepoGroup({ projectId: 'p-cliora', directory: '/Users/dev/repos/cliora' }, projects, gitRoots);
  const managedWt = resolveLocalRepoGroup({ projectId: null, directory: '/Users/dev/repos/.worktrees/cliora-feat-inbox' }, projects, gitRoots);
  const externalWt = resolveLocalRepoGroup({ projectId: null, directory: '/tmp/external-wt/cliora-hotfix' }, projects, gitRoots);

  assert.equal(mainGroup.groupDirKey, managedWt.groupDirKey);
  assert.equal(mainGroup.groupDirKey, externalWt.groupDirKey);
  assert.equal(mainGroup.isWorktree, false);
  assert.equal(managedWt.isWorktree, true);
  assert.equal(managedWt.branch, 'feat/inbox');
  assert.equal(managedWt.project?.id, 'p-cliora');
  assert.equal(externalWt.isWorktree, true);
  assert.equal(externalWt.branch, 'hotfix/auth');
  assert.equal(externalWt.project?.id, 'p-cliora');

  // Two independent repositories with the same basename stay strictly isolated.
  const repoA = resolveLocalRepoGroup({ projectId: null, directory: '/work/team-a/app' }, projects, gitRoots);
  const repoB = resolveLocalRepoGroup({ projectId: null, directory: '/work/team-b/app' }, projects, gitRoots);
  assert.notEqual(repoA.groupDirKey, repoB.groupDirKey);
  assert.equal(repoA.project?.id, 'p-other');
  assert.equal(repoB.project, undefined);
});
