import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  buildMaskedEnvPreview,
  countEnvironmentSelection,
  defaultEnvGroupIdsForContext,
  envScopeValue,
  extractSkippedProtectedKeys,
  formatSkippedProtectedKeysNotice,
  isEnvGroupConflictError,
  isValidEnvKey,
  normalizeEnvironmentSelection,
  parseDotEnvText,
  parseEnvScopeValue,
  rankEnvGroupsForContext,
} from '../../src/lib/envVars.ts';

import { translationResources } from '../../src/i18n/catalog.ts';

const root = new URL('../../', import.meta.url);
const read = (rel) => readFileSync(new URL(rel, root), 'utf8');

test('parseDotEnvText and isValidEnvKey handle quotes, export, comments, duplicates, and invalid lines', () => {
  assert.equal(isValidEnvKey('RUST_LOG'), true);
  assert.equal(isValidEnvKey('_PRIVATE_1'), true);
  assert.equal(isValidEnvKey('1INVALID'), false);
  assert.equal(isValidEnvKey('BAD-KEY'), false);
  assert.equal(isValidEnvKey(''), false);

  const parsed = parseDotEnvText([
    '# Leading comment',
    '',
    'RUST_LOG=info',
    'export API_BASE_URL="https://staging.example.com/v1" ',
    "SINGLE='hello # not comment'",
    'MULTILINE="line1\\nline2\\t\\"quoted\\""',
    'INLINE_COMMENT=abc123 # trailing note',
    'RUST_LOG=debug',
    '9BAD=nope',
    'NO_EQUALS_LINE',
  ].join('\n'));

  assert.deepEqual(parsed.entries, [
    { key: 'RUST_LOG', value: 'debug' },
    { key: 'API_BASE_URL', value: 'https://staging.example.com/v1' },
    { key: 'SINGLE', value: 'hello # not comment' },
    { key: 'MULTILINE', value: 'line1\nline2\t"quoted"' },
    { key: 'INLINE_COMMENT', value: 'abc123' },
  ]);
  assert.equal(parsed.errors.length, 2);
  assert.deepEqual(parsed.errors.map((item) => item.reason), ['invalid_key', 'syntax']);
});

test('normalizeEnvironmentSelection and countEnvironmentSelection preserve backward-compatible empty payloads', () => {
  assert.equal(normalizeEnvironmentSelection(null), undefined);
  assert.equal(normalizeEnvironmentSelection({ groupIds: ['  '], inlineOverrides: [{ key: '  ', value: 'x' }] }), undefined);
  // Explicit empty selection preserves intent to skip auto-attached default groups for one launch.
  assert.deepEqual(
    normalizeEnvironmentSelection({ groupIds: [], inlineOverrides: [], explicit: true }),
    { groupIds: [], inlineOverrides: [] },
  );

  const normalized = normalizeEnvironmentSelection({
    groupIds: [' g1 ', 'g2', 'g1'],
    inlineOverrides: [
      { key: ' FOO ', value: 'bar' },
      { key: '', value: 'ignored' },
      { key: 'SECRET_KEY', value: 'shh', secret: true },
    ],
  });
  assert.deepEqual(normalized, {
    groupIds: ['g1', 'g2'],
    inlineOverrides: [
      { key: 'FOO', value: 'bar', secret: false },
      { key: 'SECRET_KEY', value: 'shh', secret: true },
    ],
  });
  assert.deepEqual(countEnvironmentSelection(normalized), { groupCount: 2, inlineCount: 2, total: 4 });
  assert.deepEqual(parseEnvScopeValue(envScopeValue({ kind: 'workspace', workspaceId: 'ws-1' })), { kind: 'workspace', workspaceId: 'ws-1' });
  assert.deepEqual(parseEnvScopeValue(envScopeValue({ kind: 'repository', repositoryId: 'repo-1' })), { kind: 'repository', repositoryId: 'repo-1' });
  assert.deepEqual(parseEnvScopeValue(envScopeValue({ kind: 'global' })), { kind: 'global' });

  // Optimistic-lock conflict matcher must match real Rust cliora-storage error strings.
  assert.equal(isEnvGroupConflictError('环境变量组已在其他窗口更改，请重新读取后再保存'), true);
  assert.equal(isEnvGroupConflictError({ message: '环境变量组已更新，请重新读取' }), true);
  assert.equal(isEnvGroupConflictError({ message: '环境变量组已在其他窗口更改，请重新读取后再删除' }), true);
  assert.equal(isEnvGroupConflictError(new Error('version conflict')), true);
  assert.equal(isEnvGroupConflictError({ message: '环境变量组已不存在' }), false);

  // Protected-key conflict helpers deduplicate and format cleanly.
  assert.deepEqual(extractSkippedProtectedKeys(null), []);
  assert.deepEqual(extractSkippedProtectedKeys({ skippedProtectedKeys: [' OPENAI_API_KEY ', '', 'OPENAI_API_KEY', 'CLAUDE_CONFIG_DIR'] }), ['OPENAI_API_KEY', 'CLAUDE_CONFIG_DIR']);
  assert.equal(
    formatSkippedProtectedKeysNotice(
      { skippedProtectedKeys: ['OPENAI_API_KEY', 'CLAUDE_CONFIG_DIR'] },
      (key, opts) => `${key}:${opts?.keys}`,
    ),
    'library.envPicker.skippedProtectedNotice:OPENAI_API_KEY, CLAUDE_CONFIG_DIR',
  );
  assert.equal(formatSkippedProtectedKeysNotice({ skippedProtectedKeys: [] }, () => 'unused'), '');
});

test('rankEnvGroupsForContext and buildMaskedEnvPreview enforce scope priority and deterministic merge order', () => {
  const groups = [
    {
      id: 'g-other', name: 'Other Repo', description: '', scope: { kind: 'repository', repositoryId: 'repo-other' },
      tags: [], keys: ['OTHER'], entryCount: 1, secretCount: 0, missingSecretCount: 0, version: 1, updatedAt: 50, favorite: true, lastUsed: 100,
    },
    {
      id: 'g-global', name: 'Global', description: '', scope: { kind: 'global' },
      tags: [], keys: ['SHARED', 'ONLY_GLOBAL'], entryCount: 2, secretCount: 1, missingSecretCount: 0, version: 1, updatedAt: 40, favorite: false, lastUsed: 20,
    },
    {
      id: 'g-ws', name: 'Workspace', description: '', scope: { kind: 'workspace', workspaceId: 'ws-1' },
      tags: [], keys: ['SHARED', 'WS_KEY'], entryCount: 2, secretCount: 0, missingSecretCount: 0, version: 1, updatedAt: 30, favorite: false, lastUsed: 10,
    },
    {
      id: 'g-repo', name: 'Repo', description: '', scope: { kind: 'repository', repositoryId: 'repo-1' },
      tags: [], keys: ['REPO_KEY'], entryCount: 1, secretCount: 0, missingSecretCount: 0, version: 1, updatedAt: 10, favorite: false, lastUsed: 0,
    },
    {
      id: 'g-all-secret', name: 'Secrets Only', description: '', scope: { kind: 'global' },
      tags: [], keys: ['PURE_SECRET'], entryCount: 1, secretCount: 1, missingSecretCount: 0, version: 1, updatedAt: 5, favorite: false, lastUsed: 0,
    },
  ];

  const ranked = rankEnvGroupsForContext(groups, { workspaceId: 'ws-1', repositoryId: 'repo-1' });
  assert.deepEqual(ranked.map((g) => g.id), ['g-repo', 'g-ws', 'g-global', 'g-all-secret', 'g-other']);

  const withDefaults = groups.map((g) => ({
    ...g,
    autoAttach: g.id === 'g-global' || g.id === 'g-ws' || g.id === 'g-repo' || g.id === 'g-other',
  }));
  // Default resolution order is broadest -> narrowest so more specific scopes override broader defaults.
  assert.deepEqual(
    defaultEnvGroupIdsForContext(withDefaults, { workspaceId: 'ws-1', repositoryId: 'repo-1' }),
    ['g-global', 'g-ws', 'g-repo'],
  );
  assert.deepEqual(
    defaultEnvGroupIdsForContext(withDefaults, null),
    ['g-global'],
  );

  const preview = buildMaskedEnvPreview(groups, {
    groupIds: ['g-global', 'g-ws', 'g-all-secret'],
    inlineOverrides: [{ key: 'SHARED', value: 'override-secret', secret: true }, { key: 'TEMP', value: '1', secret: false }],
  });
  assert.deepEqual(preview, [
    { key: 'SHARED', source: 'inline', isInline: true, secret: true, overriddenCount: 2 },
    // Mixed group (entryCount: 2, secretCount: 1) must not falsely mark every key as secret.
    { key: 'ONLY_GLOBAL', source: 'Global', isInline: false, secret: false, overriddenCount: 0 },
    { key: 'WS_KEY', source: 'Workspace', isInline: false, secret: false, overriddenCount: 0 },
    // All-secret group (entryCount: 1, secretCount: 1) has known per-key secret status.
    { key: 'PURE_SECRET', source: 'Secrets Only', isInline: false, secret: true, overriddenCount: 0 },
    { key: 'TEMP', source: 'inline', isInline: true, secret: false, overriddenCount: 0 },
  ]);
  assert.equal(JSON.stringify(preview).includes('override-secret'), false);
});

test('env group IPC wrappers and SessionEnvPicker are wired into every launch and resume entry point', () => {
  const nativeTs = read('src/lib/native.ts');
  for (const cmd of [
    'query_env_groups',
    'get_env_group',
    'save_env_group',
    'delete_env_group',
    'record_env_group_usage',
    'set_env_group_auto_attach',
    'reveal_env_group_secret',
  ]) {
    assert.ok(nativeTs.includes(`'${cmd}'`), `native.ts must expose ${cmd}`);
  }
  assert.match(nativeTs, /resumeHistorySession:[\s\S]*?environment\?: LaunchEnvironmentSelection \| null/);
  assert.match(nativeTs, /resumeRemoteHistorySession:[\s\S]*?environment\?: LaunchEnvironmentSelection \| null/);

  const wiredEntries = [
    'src/features/home/HomeComposer.tsx',
    'src/features/home/ManagedTools.tsx',
    'src/features/workspaces/WorkspaceBrowser.tsx',
    'src/features/home/ProjectLauncher.tsx',
    'src/features/sessions/WorkbenchLauncher.tsx',
    'src/features/library/LibraryPage.tsx',
    'src/features/records/RecordsPage.tsx',
    'src/features/tools/ToolWorkspace.tsx',
  ];
  for (const file of wiredEntries) {
    assert.ok(read(file).includes('SessionEnvPicker'), `${file} must wire SessionEnvPicker`);
  }
  const workbench = read('src/features/sessions/SessionWorkbench.tsx');
  assert.ok(workbench.includes('launchEnv'), 'SessionWorkbench must wire launchEnv state');
  assert.ok(workbench.includes('failure.retry.environment'), 'SessionWorkbench retry must preserve resume environment');
  assert.ok(workbench.includes('formatSkippedProtectedKeysNotice'), 'SessionWorkbench must surface skippedProtectedKeys');
  for (const caller of [
    'src/features/home/ManagedTools.tsx',
    'src/features/home/ProjectLauncher.tsx',
    'src/features/workspaces/WorkspaceBrowser.tsx',
    'src/features/library/LibraryPage.tsx',
    'src/features/records/RecordsPage.tsx',
    'src/features/tools/ToolWorkspace.tsx',
    'src/App.tsx',
    'src/features/sessions/acp/AcpAuthPanel.tsx',
  ]) {
    assert.ok(
      read(caller).includes('formatSkippedProtectedKeysNotice'),
      `${caller} must surface skippedProtectedKeys notices`,
    );
  }

  // Portable/WebDAV kind registration & zh/en localization for env_group (R3/R5).
  const syncParts = read('src/features/settings/syncParts.tsx');
  assert.match(syncParts, /known\s*=\s*\[[^\]]*'env_group'[^\]]*\]/, 'syncParts.tsx must register env_group in useKindLabel().known');
  for (const lang of ['zh', 'en']) {
    const settingsBundle = translationResources[lang].translation.settings;
    assert.ok(settingsBundle.webdav.kind.env_group && settingsBundle.webdav.kind.env_group !== 'env_group', `${lang} settings.webdav.kind.env_group must be localized`);
    assert.ok(settingsBundle.migration.kind.env_group && settingsBundle.migration.kind.env_group !== 'env_group', `${lang} settings.migration.kind.env_group must be localized`);
  }

  // Remote project quick-launch and worktree creation must forward and record session environment.
  assert.match(workbench, /async function launchRemoteProject[\s\S]*?normalizeEnvironmentSelection\(launchEnvRef\.current\)[\s\S]*?sessionEnvsRef\.current\.set\(opened,\s*userEnvironment\)/);
  assert.match(workbench, /native\.launchCli\(tracked\)\.then\([\s\S]*?if \(openedId && userEnvironment\) sessionEnvsRef\.current\.set\(openedId,\s*userEnvironment\)/);
});
