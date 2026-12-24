import { expect, test } from './sharedPage';
import { installAcpMock, openWorkbench, snapshot } from './acpMock';

test('R14: switches tiered permission profiles, shows Workspace Safe timeline badges, and respects locked YOLO sessions', async ({ page }) => {
  await installAcpMock(page, {
    conversations: [
      snapshot({
        id: 'a1',
        directory: '/workspace/demo',
        autoApprove: false,
        autoApproveToggle: true,
        permissionProfile: 'manual',
        permissionProfileLocked: false,
        info: { title: '分层权限会话', updatedAt: null, usage: null },
        timeline: [
          { kind: 'message', id: 'u1', role: 'user', text: '检查工作区状态', truncated: false, turnId: 'turn-1', subagent: null },
          {
            kind: 'tool',
            id: 't1',
            callId: 'call-safe-1',
            title: 'Read src/main.rs',
            toolKind: 'read',
            status: 'completed',
            content: [],
            locations: [{ path: 'src/main.rs', line: 1 }],
            rawInput: '{"path":"src/main.rs"}',
            output: null,
            capabilities: [],
            turnId: 'turn-1',
            subagent: null,
            permission: null,
            autoAllowed: {
              profile: 'workspace_safe',
              reasonCode: 'workspace_read',
              toolKind: 'read',
              target: 'src/main.rs',
              summary: 'Workspace Safe：工作区内只读访问自动放行',
            },
          },
          {
            kind: 'notice',
            id: 'n1',
            level: 'info',
            code: 'profile_allowed',
            text: '已自动允许：Read src/main.rs（Allow once）',
            turnId: 'turn-1',
            source: 'host',
            subagent: null,
            profile: {
              profile: 'workspace_safe',
              reasonCode: 'workspace_read',
              toolKind: 'read',
              target: 'src/main.rs',
              summary: 'Workspace Safe：工作区内只读访问自动放行',
            },
          },
          { kind: 'message', id: 'm1', role: 'agent', text: '已完成检查。', truncated: false, turnId: 'turn-1', subagent: null },
        ],
      }),
      snapshot({
        id: 'a2',
        directory: '/workspace/demo',
        mode: 'yolo',
        autoApprove: true,
        autoApproveToggle: false,
        permissionProfile: 'auto_yolo',
        permissionProfileLocked: true,
        info: { title: '锁定 YOLO 会话', updatedAt: null, usage: null },
      }),
    ],
  });
  await openWorkbench(page);

  // Open settings popover and switch to Workspace Safe.
  const bodyA1 = page.locator('[data-acp-body="a1"]');
  await bodyA1.locator('[data-acp-settings-more]').click();
  const group = bodyA1.locator('[data-acp-permission-profile-group]');
  await expect(group).toBeVisible();
  await group.locator('[data-profile-option="workspace_safe"]').click();
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.permissionProfileChanges)).toContainEqual(['a1', 'workspace_safe']);
  await expect(bodyA1.locator('[data-acp-permission-profile-pill="workspace_safe"]')).toBeVisible();

  // Switch to locked YOLO session (AcpYolo::Args launched in YOLO): options must be disabled honestly.
  await page.locator('[role="tab"][data-session-id="a2"]').click();
  const bodyA2 = page.locator('[data-acp-body="a2"]');
  await expect(bodyA2.locator('[data-acp-permission-profile-pill="auto_yolo"]')).toBeVisible();
  await bodyA2.locator('[data-acp-permission-profile-pill="auto_yolo"]').click();
  const lockedGroup = bodyA2.locator('[data-acp-permission-profile-group]');
  await expect(lockedGroup).toHaveAttribute('data-locked', 'true');
  await expect(lockedGroup.locator('[data-profile-option="manual"]')).toBeDisabled();
});

test('R16: custom ACP agent confirmation modal shows full command, version and source URL before enabling', async ({ page }) => {
  await installAcpMock(page, { conversations: [] });
  await page.goto('/');

  // Seed a mock registry entry in __acpTest
  await page.evaluate(() => {
    (window as any).__acpTest.registryEntries = [
      {
        id: 'community-demo',
        name: 'Community Demo ACP',
        version: '1.4.0',
        description: 'Sanitized demo stdio ACP agent from Registry',
        repository: 'https://github.com/example/community-demo-acp',
        homepage: null,
        command: 'npx',
        args: ['-y', '@example/community-demo-acp@1.4.0', '--stdio'],
        packageSpec: 'npx:@example/community-demo-acp@1.4.0',
        sourceId: 'official',
        sourceName: 'Official ACP Registry',
        sourceUrl: 'https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json',
      },
    ];
  });

  // Open Settings -> CLI Tools -> Custom ACP Agents section (R9).
  await page.getByRole('button', { name: /设置|Settings/ }).first().click();
  await page.getByRole('tab', { name: /CLI 工具|CLI Tools/ }).first().click();
  const customSection = page.locator('#acp-custom-agents-settings');
  await expect(customSection).toBeVisible();

  // Empty list: one compact empty state that carries the only add button.
  const addButton = customSection.getByRole('button', { name: '添加自定义 Agent', exact: true });
  const empty = customSection.locator('[data-custom-agents-empty]');
  await expect(empty).toBeVisible();
  await expect(addButton).toHaveCount(1);
  await expect(empty.getByRole('button', { name: '添加自定义 Agent', exact: true })).toBeVisible();
  expect((await empty.boundingBox())!.height).toBeLessThanOrEqual(96);

  // Switch to ACP Registry tab and click Review & install.
  await customSection.getByRole('radio', { name: /ACP Registry/ }).click();
  const entryRow = customSection.locator('[data-registry-entry-id="community-demo"]');
  await expect(entryRow).toBeVisible();
  await entryRow.getByRole('button').click();

  // Confirmation modal must display full command, package/version, and source URL before install.
  const modal = page.locator('[data-acp-custom-agent-confirm]');
  await expect(modal).toBeVisible();
  await expect(modal.locator('[data-confirm-command]')).toContainText('npx -y @example/community-demo-acp@1.4.0 --stdio');
  await expect(modal.locator('[data-confirm-package]')).toContainText('1.4.0');
  await expect(modal.locator('[data-confirm-source]')).toContainText('https://github.com/example/community-demo-acp');

  await modal.locator('[data-confirm-accept]').click();
  await expect(modal).toHaveCount(0);
  await expect(customSection.locator('[data-custom-agent-id="registry-community-demo"]')).toBeVisible();

  // With content the empty state is gone and the header owns the add button.
  await expect(empty).toHaveCount(0);
  await expect(addButton).toHaveCount(1);
  await expect(customSection.locator('header').getByRole('button', { name: '添加自定义 Agent', exact: true })).toBeVisible();
  await addButton.click();
  await expect(customSection.getByLabel('显示名称')).toBeVisible();
});

test('R16: binary Registry install resolves absolute executable path, repairs legacy ./ binary rows, and keeps editor checkboxes horizontal', async ({ page }) => {
  await installAcpMock(page, { conversations: [] });
  await page.goto('/');

  await page.evaluate(() => {
    (window as any).__acpTest.customAgents = [
      {
        id: 'registry-legacy-amp',
        name: 'Legacy Amp',
        command: './amp-acp',
        args: [],
        cwd: null,
        env: [],
        probeCapabilities: true,
        enabled: true,
        confirmed: true,
        sourceUrl: 'https://github.com/tao12345666333/amp-acp',
        packageSpec: 'https://github.com/tao12345666333/amp-acp/releases/download/v0.13.0/amp-acp-darwin-aarch64.tar.gz',
        version: '0.13.0',
        description: 'Legacy broken entry before binary archive installer',
        updatedAt: Date.now(),
      },
    ];
    (window as any).__acpTest.registryEntries = [
      {
        id: 'amp-acp',
        name: 'Amp',
        version: '0.13.0',
        description: 'ACP wrapper for Amp',
        repository: 'https://github.com/tao12345666333/amp-acp',
        homepage: null,
        command: './amp-acp',
        args: [],
        packageSpec: 'https://github.com/tao12345666333/amp-acp/releases/download/v0.13.0/amp-acp-darwin-aarch64.tar.gz',
        archiveSha256: 'ca3315e3e54ea85c7e5db09d19a1908cd2ea149c8e83a728cefb814c7a490edf',
        env: null,
        sourceId: 'official',
        sourceName: 'Official ACP Registry',
        sourceUrl: 'https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json',
      },
    ];
  });

  await page.getByRole('button', { name: /设置|Settings/ }).first().click();
  await page.getByRole('tab', { name: /CLI 工具|CLI Tools/ }).first().click();
  const customSection = page.locator('#acp-custom-agents-settings');
  await expect(customSection).toBeVisible();

  // 1. Legacy relative binary row shows 1-click download/repair button and resolves to absolute path.
  const legacyRow = customSection.locator('[data-custom-agent-id="registry-legacy-amp"]');
  await expect(legacyRow).toBeVisible();
  const repairBtn = legacyRow.locator('[data-download-binary="registry-legacy-amp"]');
  await expect(repairBtn).toBeVisible();
  await repairBtn.click();
  await expect(legacyRow.locator('code').first()).toContainText('/mock-app-data/acp-registry-bins/registry-legacy-amp/0.13.0/amp-acp');
  await expect(repairBtn).toHaveCount(0);

  // 2. Fresh binary Registry install downloads and saves resolved absolute path.
  await customSection.getByRole('radio', { name: /ACP Registry/ }).click();
  const ampEntry = customSection.locator('[data-registry-entry-id="amp-acp"]');
  await expect(ampEntry).toBeVisible();
  await ampEntry.getByRole('button').click();
  const modal = page.locator('[data-acp-custom-agent-confirm]');
  await expect(modal).toBeVisible();
  await modal.locator('[data-confirm-accept]').click();
  await expect(modal).toHaveCount(0);
  const installedAmp = customSection.locator('[data-custom-agent-id="registry-amp-acp"]');
  await expect(installedAmp).toBeVisible();
  await expect(installedAmp.locator('code').first()).toContainText('/mock-app-data/acp-registry-bins/registry-amp-acp/0.13.0/amp-acp');

  // 3. Edit form checkboxes stay 15px wide and their label text lays out horizontally (no 1-char vertical crush).
  await installedAmp.getByRole('button', { name: /编辑|Edit/ }).click();
  for (const key of ['probeCapabilities', 'enabled']) {
    const label = customSection.locator(`[data-agent-checkbox="${key}"]`);
    await expect(label).toBeVisible();
    const metrics = await label.evaluate((el) => {
      const input = el.querySelector('input[type="checkbox"]')!.getBoundingClientRect();
      const text = el.querySelector('span')!.getBoundingClientRect();
      return { inputWidth: input.width, textWidth: text.width, textHeight: text.height };
    });
    expect(metrics.inputWidth).toBeLessThanOrEqual(24);
    expect(metrics.textWidth).toBeGreaterThanOrEqual(120);
    expect(metrics.textHeight).toBeLessThanOrEqual(48);
  }
});
