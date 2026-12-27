import { expect, test } from './sharedPage';
import { agentMessage, installAcpMock, openWorkbench, snapshot, toolItem } from './acpMock';
import { installPromptFixtureBridge } from '../../scripts/capture-prompt-fixtures.mjs';

test('R2: single-track Cmd+K exposes workbench context commands, cross-page navigation, and single-source theme sync', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await installAcpMock(page, {
    conversations: [
      snapshot({
        id: 'a1',
        directory: 'C:/work',
        info: { title: '统一命令面板测试', updatedAt: null, usage: null },
        timeline: [
          { kind: 'message', id: 'u1', role: 'user', text: '检查统一命令面板', truncated: false, turnId: 'turn-1', subagent: null },
          agentMessage('m1', '准备就绪。', { turnId: 'turn-1' }),
          { kind: 'turn', id: 't1-end', turnId: 'turn-1', reason: 'end_turn' },
        ],
      }),
    ],
  });
  await openWorkbench(page);
  await expect(page.locator('[data-acp-body="a1"]')).toBeVisible();

  // Both sidebar quick-jump button and Mod+K open the exact same single-track CommandPalette.
  await page.getByRole('button', { name: /快速前往/ }).click();
  const palette = page.locator('[data-command-palette]');
  await expect(palette).toBeVisible();
  await expect(page.locator('[data-workbench-command-palette]')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(palette).toBeHidden();

  await page.keyboard.press('Control+k');
  await expect(palette).toBeVisible();
  await expect(palette.locator('[data-command-palette-filter="all"]')).toBeVisible();
  await expect(palette.locator('[data-command-palette-filter="actions"]')).toBeVisible();

  // Workbench context commands (including 4-column grid preset) and global page navigation coexist.
  const search = palette.getByRole('combobox');
  await search.fill('4 列');
  await expect(palette.locator('[data-command-id="action:grid-4c"]')).toBeVisible();
  await search.fill('深色');
  await palette.locator('[data-command-id="theme-dark"]').click();
  await expect(palette).toBeHidden();

  // Theme stays single-source synced across <html data-theme>, sidebar theme toggle, and Settings -> General.
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '设置', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '设置' });
  await expect(settings).toBeVisible();
  await expect(settings.getByRole('radiogroup', { name: '主题' }).getByRole('radio', { name: '深色' })).toBeChecked();
  await page.keyboard.press('Escape');
  await expect(settings).toHaveCount(0);

  // From inside workbench, single-track Cmd+K navigates directly to other pages (e.g. 首页).
  await page.keyboard.press('Control+k');
  await expect(palette).toBeVisible();
  await palette.getByRole('combobox').fill('首页');
  await palette.locator('[data-command-id="page-home"]').click();
  await expect(page.getByRole('heading', { name: '首页', level: 1 })).toBeVisible();
  expect(pageErrors).toEqual([]);
});

test('R3: right-hand 2-view Inspector switches cleanly between Changes/Diff and Steps without legacy Side-chat or Git Delivery panels', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  const mainSnap = snapshot({
    id: 'a1',
    directory: 'C:/work',
    info: { title: '右侧面板协同验证', updatedAt: null, usage: null },
    timeline: [
      { kind: 'message', id: 'u1', role: 'user', text: '分析缓存边界', truncated: false, turnId: 'turn-1', subagent: null },
      toolItem('edit-1', {
        title: '编辑 cache.ts',
        toolKind: 'edit',
        status: 'completed',
        content: [{ type: 'diff', path: 'C:/work/src/cache.ts', oldText: 'export const ttl = 10;\n', newText: 'export const ttl = 60;\n' }],
        locations: [{ path: 'C:/work/src/cache.ts', line: 1 }],
        turnId: 'turn-1',
      }),
      agentMessage('m1', '缓存 TTL 已调整为 60s。', { turnId: 'turn-1' }),
      { kind: 'turn', id: 't1-end', turnId: 'turn-1', reason: 'end_turn' },
    ],
  });

  await installAcpMock(page, {
    conversations: [mainSnap],
    checkpoints: {
      available: true,
      reason: null,
      items: [{ turnId: 'turn-1', promptPreview: '分析缓存边界', createdAtMs: 1730000000000, changedFiles: 1, paths: ['C:/work/src/cache.ts'] }],
    },
    reviewFiles: { 'C:/work/src/cache.ts': { baseText: 'export const ttl = 10;\n', currentText: 'export const ttl = 60;\n' } },
  });
  await openWorkbench(page);

  const body = page.locator('[data-acp-body="a1"]');
  await expect(body).toBeVisible();

  await page.locator('[data-tool="inspector"]').click();
  const inspector = body.locator('[data-acp-inspector]');
  await expect(inspector).toBeVisible();
  await expect(inspector.getByRole('tab')).toHaveCount(2);
  await expect(body.locator('[data-acp-side-chat]')).toHaveCount(0);

  await inspector.locator('[data-acp-inspector-file="C:/work/src/cache.ts"]').click();
  await expect(body.locator('[data-acp-diff-drawer]')).toBeVisible();
  await expect(body.locator('[data-acp-diff-git-delivery-toggle]')).toHaveCount(0);
  expect(pageErrors).toEqual([]);
});

test('R8: library provides standalone Secrets tab without leaking plaintext while prompt editor retains [data-prompt-secrets], CodeEditor, tag chips, and delete', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.addInitScript(installPromptFixtureBridge);
  await page.addInitScript(() => {
    const secrets = [
      {
        id: 'sec-1',
        alias: 'PROD_API_KEY',
        version: 1,
        updatedAt: 1790758800,
        status: 'available',
      },
    ];
    const items = [
      {
        id: 'prompt-1',
        kind: 'prompt',
        title: '发布前检查',
        body: '请使用 {{cliora-secret:sec-1}} 检查环境。',
        category: '发布,安全',
        projectId: null,
        version: 1,
        updatedAt: 1790758800,
      },
    ];
    Object.assign(window, {
      isTauri: true,
      __TAURI_INTERNALS__: {
        invoke: async (command: string, args: Record<string, any> = {}) => {
          if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['codex'], theme: 'light' }, tools: [{ id: 'codex', name: 'Codex', installation: 'not_checked', configuration: 'not_checked' }] };
          if (command === 'list_cli_adapters') return { registered: [{ id: 'codex', name: 'Codex', interfaceFormats: [], nativeConfig: { state: 'available', reason: '' }, resources: { state: 'available', reason: '' } }], managedIds: ['codex'], preservedUnknown: [] };
          if (command === 'list_projects') return [];
          if (command === 'get_launch_settings') return { selected: 'auto', terminals: [] };
          if (command === 'get_tray_status') return { available: false, error: null };
          if (command === 'list_library_items') return items.filter((item) => item.kind === args.kind);
          if (command === 'list_prompt_secret_page') return { items: secrets, total: secrets.length, matched: secrets.length, grantCounts: {}, directReadIds: [], offset: 0 };
          if (command === 'list_prompt_secrets') return secrets;
          if (command === 'list_secret_installations' || command === 'list_secret_executors' || command === 'list_secret_audit' || command === 'list_secret_grants') return [];
          if (command === 'list_mcp_definitions' || command === 'list_mcp_placements' || command === 'list_skill_packages' || command === 'list_rule_placements') return [];
          return null;
        },
      },
    });
  });

  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '资料库', exact: true }).click();

  // 1. Standalone Secrets tab is directly reachable at the top level and never leaks plaintext values.
  const secretsTab = page.getByRole('tablist', { name: '资料类型' }).getByRole('tab', { name: '密钥', exact: true });
  await expect(secretsTab).toBeVisible();
  await secretsTab.click();
  const standaloneVault = page.locator('[data-prompt-secrets][data-secret-standalone="true"]');
  await expect(standaloneVault).toBeVisible();
  await expect(standaloneVault).toContainText('PROD_API_KEY');
  await expect(standaloneVault).not.toContainText('super-secret-plaintext');

  // 2. Prompt editor preserves CodeEditor, interactive tag chips, delete action, and embedded [data-prompt-secrets].
  await page.getByRole('tablist', { name: '资料类型' }).getByRole('tab', { name: '提示词', exact: true }).click();
  await page.getByRole('button', { name: '发布前检查', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('.code-editor')).toBeVisible();
  await expect(dialog.locator('[data-prompt-secrets]')).toBeVisible();
  await expect(dialog.getByRole('button', { name: /删除/ })).toBeVisible();
  await page.keyboard.press('Escape');
  expect(pageErrors).toEqual([]);
});

