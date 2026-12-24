import { type Page } from '@playwright/test';
import { expect, test } from './sharedPage';

async function setup(page: Page, supported = true, currentVersion = '3000.11.2', latestVersion = '3000.11.3', majorUpgrade: { label: string; command: string | null; guidance: string | null } | null = null, bunScenario: 'installed' | 'missing' | null = null) {
  await page.addInitScript(({ supported, currentVersion, latestVersion, majorUpgrade, bunScenario }) => {
    let attempts = 0;
    let versionChecks = 0;
    let rejectInstall: ((error: unknown) => void) | undefined;
    const callbacks = new Map<number, (event: unknown) => void>();
    let callbackId = 0;
    let progressCallback: number | undefined;
    Object.assign(window, {
      isTauri: true,
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
      __TAURI_INTERNALS__: { transformCallback: (callback: (event: unknown) => void) => { callbacks.set(++callbackId, callback); return callbackId; }, invoke: async (command: string, args: Record<string, any> = {}) => {
        if (command === 'plugin:event|listen') { if (args.event === 'cliora:maintenance-progress') progressCallback = args.handler; return 1; }
        if (command === 'get_bootstrap') return { preferences: { schema_version: 1, managed_tools: ['devin'], theme: 'light' }, tools: [{ id: 'devin', name: 'Devin' }] };
        if (command === 'list_cli_adapters') return { registered: [{ id: 'devin', name: 'Devin', management: { accounts: false, mcp: false, skills: false, agents: false, plugins: false } }], managedIds: ['devin'], preservedUnknown: [] };
        if (command === 'get_registered_tool_workspace') return {
          probe: bunScenario ? {
            tool: 'devin', latestVersionSupported: true,
            selectedPath: bunScenario === 'installed' ? '/fixture/bun/omp.exe' : null,
            installations: bunScenario === 'installed' ? [{ path: '/fixture/bun/omp.exe', version: currentVersion, status: 'available', source: 'bun' }] : [],
            nativeFiles: [], nativeWrites: { state: bunScenario === 'installed' ? 'supported' : 'unknown', reason: bunScenario === 'installed' ? '' : '未发现可确认身份的 CLI' }, interfaceFormats: [], providerPresets: [],
            dependencies: [{ name: 'Bun', status: bunScenario === 'installed' ? 'found' : 'missing', detail: 'OMP 由 Bun 运行；需要 Bun 1.4.4 或更新版本', helpUrl: 'https://bun.sh/docs/installation' }],
            installUrl: 'https://github.com/can1357/oh-my-pi',
            upgradeHint: '',
            installCommand: bunScenario === 'missing' ? 'bun add -g @oh-my-pi/pi-coding-agent' : null,
            upgradeCommand: bunScenario === 'installed' ? 'bun update -g --latest @oh-my-pi/pi-coding-agent' : null,
            nativeInstallCommand: 'irm https://omp.sh/install.ps1 | iex', npmInstallCommand: null, majorUpgrade: null,
          } : { tool: 'devin', latestVersionSupported: supported, selectedPath: '/fixture/devin', installations: [{ path: '/fixture/devin', version: currentVersion, status: 'available', source: 'native' }], nativeFiles: [], nativeWrites: { state: 'supported', reason: '' }, interfaceFormats: [], providerPresets: [], dependencies: [], installUrl: 'https://devin.ai', upgradeHint: '', installCommand: null, upgradeCommand: 'fixture-update', majorUpgrade }, profiles: [], binding: null, common: null, snapshots: [], recoveryNeeded: [], customPath: null,
        };
        if (command === 'get_launch_settings') return { selected: 'auto', terminals: [] };
        if (command === 'get_tray_status') return { available: false, error: null };
        if (command === 'cli_latest_version') {
          versionChecks++;
          if (!supported) throw new Error('Unsupported clients must not query');
          if (versionChecks === 1) throw { message: 'temporary network error' };
          return latestVersion;
        }
        if (command === 'maintain_registered_cli') {
          attempts++;
          if (progressCallback) callbacks.get(progressCallback)?.({ payload: { toolId: 'devin', output: 'Downloading package…\nRunning postinstall…' } });
          // A package manager that keeps the old range exits 0 without changing the version.
          if ((window as any).__maintainUnchanged) return { output: 'Checked 69 packages, nothing to update', version: currentVersion };
          if (attempts === 1) return new Promise((_resolve, reject) => { rejectInstall = reject; });
          return { output: `completed ${args.action}`, version: '3000.11.3' };
        }
        if (command === 'cancel_cli_maintenance') { rejectInstall?.({ message: '安装已取消' }); return null; }
        if (command.startsWith('plugin:event|')) return 1;
        if (command.startsWith('list_') || command === 'usage_presets') return [];
        return null;
      } },
    });
  }, { supported, currentVersion, latestVersion, majorUpgrade, bunScenario });
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工具' }).click();
  // A missing installation opens the panel by itself; clicking would close it.
  if (bunScenario !== 'missing') await page.getByText('安装与更新', { exact: true }).click();
}

const cliRow = (page: Page) => page.locator('[data-install-row="cli"]');
/** Starting a run closes the rows and its progress stands where the versions were. */
const chrome = (page: Page) => page.locator('[data-workspace-chrome]');
const rowsToggle = (page: Page) => chrome(page).getByRole('button', { name: '安装与更新', exact: true });
const openRows = (page: Page) => rowsToggle(page).click();

test('version lookup retries and an in-place installation can cancel, retry and show its log', async ({ page }) => {
  await setup(page);
  const row = cliRow(page);
  // A failed release lookup must not block the adapter's supported update action.
  await expect(row.getByRole('button', { name: '更新', exact: true })).toBeVisible();
  await row.getByRole('button', { name: '重试查询' }).click();
  await expect(row.getByText('3000.11.3', { exact: true })).toBeVisible();
  await row.getByRole('button', { name: '更新', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: '更新', exact: true }).click();
  // Progress takes the place of the versions: no sheet opens, nothing floats, and the rows close.
  const progress = chrome(page).getByRole('group', { name: '正在更新 Devin' });
  await expect(row).toBeHidden();
  await expect(progress).toContainText('Running postinstall');
  // The button that started it is gone; the keyboard stays on the header line.
  await expect(rowsToggle(page)).toBeFocused();
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  expect(await progress.evaluate((node) => {
    for (let at: Element | null = node; at && !at.matches('[data-tools-page]'); at = at.parentElement) if (getComputedStyle(at).position === 'fixed') return 'fixed';
    return 'in flow';
  })).toBe('in flow');
  // The log opens on demand and closing it leaves the installation running.
  await progress.getByRole('button', { name: '查看日志' }).click();
  const log = page.getByRole('dialog', { name: 'Devin 安装与更新' });
  await expect(log.getByLabel('版本从 3000.11.2 到 3000.11.3')).toBeVisible();
  await expect(log.getByLabel('安装日志')).toBeVisible();
  await expect(log.getByLabel('安装日志')).toContainText('Downloading package');
  await page.keyboard.press('Escape');
  await expect(log).toHaveCount(0);
  await expect(progress).toBeVisible();
  // Opening and closing the rows leaves the progress and its cancel where they are.
  const summary = rowsToggle(page);
  await summary.click();
  await expect(row).toBeVisible();
  await expect(progress).toBeVisible();
  await summary.click();
  await expect(row).toBeHidden();
  await expect(progress).toBeVisible();
  for (const width of [1360, 720, 640]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBeTruthy();
    const cancel = (await progress.getByRole('button', { name: '取消安装' }).boundingBox())!;
    expect(cancel.x + cancel.width).toBeLessThanOrEqual(width);
  }
  await progress.getByRole('button', { name: '取消安装' }).click();
  const failed = chrome(page).getByRole('group', { name: 'Devin 未完成' });
  await expect(failed).toContainText('安装已取消');
  await failed.getByRole('button', { name: '重试', exact: true }).click();
  const done = chrome(page).getByRole('group', { name: 'Devin 已更新' });
  await expect(done).toContainText('当前版本 3000.11.3');
  await done.getByRole('button', { name: '查看日志' }).click();
  await expect(log.getByLabel('安装日志')).toContainText('completed upgrade');
  await log.getByRole('button', { name: '完成', exact: true }).click();
  await expect(log).toHaveCount(0);
  await expect(done).toHaveCount(0);
  expect(page.context().pages()).toHaveLength(1);
});

test('an installation without a readable version still shows the latest version and can update', async ({ page }) => {
  await setup(page, true, '', '2.1.314');
  const row = cliRow(page);
  // The first lookup fails in this fixture; its retry finds the public version.
  await expect(row).toContainText('暂时查不到公开版本');
  await row.getByRole('button', { name: '重试查询' }).click();
  await expect(row).toContainText(/当前版本\s*未知\s*最新版本\s*2\.1\.314/);
  await expect(row).not.toContainText('查不到');
  await expect(row).not.toContainText('已是最新');
  await expect(row.getByRole('button', { name: '更新', exact: true })).toBeEnabled();
  // The collapsed line must not claim an unknown version is up to date either.
  await openRows(page);
  await expect(chrome(page).locator('[data-install-status]')).toHaveText(/^未知版本最新 2\.1\.314$/);
});

test('leaving the tools page hands the progress to a floating dock and returning takes it back', async ({ page }) => {
  await setup(page);
  await cliRow(page).getByRole('button', { name: '更新', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: '更新', exact: true }).click();
  const inline = page.locator('[data-maintenance-inline]');
  const dock = page.getByRole('status', { name: '正在更新 Devin' });
  await expect(inline).toBeVisible();
  await expect(dock).toHaveCount(0);
  const nav = page.getByRole('navigation', { name: '页面' });
  await nav.getByRole('button', { name: '首页' }).click();
  await expect(dock).toBeVisible();
  await dock.getByRole('button', { name: '查看' }).click();
  const log = page.getByRole('dialog', { name: 'Devin 安装与更新' });
  await expect(log.getByLabel('安装日志')).toBeVisible();
  await log.getByRole('button', { name: '取消安装' }).click();
  await expect(log.getByText('安装已取消')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('status', { name: 'Devin 未完成' })).toBeVisible();
  await nav.getByRole('button', { name: '工具' }).click();
  await expect(page.getByRole('status', { name: 'Devin 未完成' })).toHaveCount(0);
  await expect(inline.getByRole('button', { name: '重试', exact: true })).toBeVisible();
});

test('unsupported public version lookup is explicit and avoids a failing request', async ({ page }) => {
  await setup(page, false);
  await expect(page.getByText('暂无公开的自动版本查询接口')).toBeVisible();
  await expect(page.getByRole('button', { name: '重试查询' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: '官方安装说明 ↗' })).toBeVisible();
});

for (const latest of ['1.0.0-rc.10', '1.0.0']) {
  test(`prerelease 1.0.0-rc.2 can update to ${latest}`, async ({ page }) => {
    await setup(page, true, '1.0.0-rc.2', latest);
    await page.getByRole('button', { name: '重试查询' }).click();
    await expect(page.getByRole('button', { name: '更新', exact: true })).toBeVisible();
  });
}

test('major upgrade runs the explicit adapter-declared action', async ({ page }) => {
  await setup(page, true, '1.19.0', '1.19.0', { label: '升级到 OpenCode 2', command: 'opencode upgrade --major', guidance: null });
  await page.getByRole('button', { name: '重试查询' }).click();
  // A routine update must not appear when the install is current, and the
  // cross-major action stays a separate explicit button.
  await expect(page.getByRole('button', { name: '更新', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '升级到 OpenCode 2' }).click();
  await page.getByRole('dialog').getByRole('button', { name: '升级', exact: true }).click();
  const progress = page.locator('[data-maintenance-inline]');
  await progress.getByRole('button', { name: '取消安装' }).click();
  await progress.getByRole('button', { name: '重试', exact: true }).click();
  await expect(progress).toContainText('当前版本 3000.11.3');
  await progress.getByRole('button', { name: '查看日志' }).click();
  await expect(page.getByRole('dialog').getByLabel('安装日志')).toContainText('completed upgrade_major');
});

test('an update that leaves the version unchanged is not reported as a success', async ({ page }) => {
  await page.addInitScript(() => { (window as any).__maintainUnchanged = true; });
  await setup(page);
  await page.getByRole('button', { name: '重试查询' }).click();
  await expect(cliRow(page).getByText('3000.11.3', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '更新', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: '更新', exact: true }).click();
  const progress = page.getByRole('group', { name: 'Devin 未更新' });
  await expect(progress).toContainText('更新命令已结束，但版本仍是 3000.11.2。请查看日志了解原因。');
  await progress.getByRole('button', { name: '查看日志' }).click();
  await expect(page.getByRole('dialog').getByLabel('安装日志')).toContainText('nothing to update');
});

test('unsupported major upgrade path shows official guidance without an action', async ({ page }) => {
  await setup(page, true, '1.18.34', '1.18.34', { label: '升级到 OpenCode 2', command: null, guidance: '此安装低于 1.19.0，没有官方 upgrade --major；请按官方迁移指引手动升级到 OpenCode 2。' });
  await expect(page.getByRole('button', { name: '升级到 OpenCode 2' })).toHaveCount(0);
  await expect(page.getByText('此安装低于 1.19.0，没有官方 upgrade --major；请按官方迁移指引手动升级到 OpenCode 2。')).toBeVisible();
  await expect(page.getByRole('link', { name: '官方安装说明 ↗' })).toBeVisible();
});

test('a Bun source is named as Bun and its update action keeps that channel', async ({ page }) => {
  await setup(page, true, '18.20.2', '18.20.3', null, 'installed');
  await expect(cliRow(page).getByText('Bun', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '用 Bun 更新' })).toBeVisible();
  await expect(page.getByRole('button', { name: '更新', exact: true })).toHaveCount(0);
  await expect(page.getByRole('link', { name: '安装 ↗' })).toHaveCount(0);
});

test('an uninstalled Bun CLI shows a Bun install entry and the runtime requirement', async ({ page }) => {
  await setup(page, true, '18.20.2', '18.20.3', null, 'missing');
  await expect(page.getByRole('button', { name: '用 Bun 安装' })).toBeVisible();
  await expect(page.getByRole('button', { name: '安装原生' })).toBeVisible();
  await expect(page.getByText('Bun 缺失')).toBeVisible();
  await expect(page.getByRole('link', { name: '安装 ↗' })).toBeVisible();
});

type AcpBridgeScenario = {
  toolId?: string;
  toolName?: string;
  hasDependency?: boolean;
  packageName?: string;
  obsoletePackage?: string;
  executable?: string;
  initialProbe: {
    status: 'missing' | 'installed' | 'obsolete' | 'manual';
    path: string | null;
    version: string | null;
    managed: boolean;
    obsoletePath?: string | null;
    detail?: string | null;
  };
  latestVersion?: string;
  failLatestFirst?: boolean;
  failLatestAlways?: boolean;
  cancelFirstMaintain?: boolean;
};

async function setupAcpBridge(page: Page, scenario: AcpBridgeScenario) {
  const config = {
    toolId: scenario.toolId ?? 'codex',
    toolName: scenario.toolName ?? 'Codex',
    hasDependency: scenario.hasDependency ?? true,
    packageName: scenario.packageName ?? '@agentclientprotocol/codex-acp',
    obsoletePackage: scenario.obsoletePackage ?? '@zed-industries/codex-acp',
    executable: scenario.executable ?? 'codex-acp',
    initialProbe: scenario.initialProbe,
    latestVersion: scenario.latestVersion ?? '2.12.1',
    failLatestFirst: scenario.failLatestFirst ?? false,
    failLatestAlways: scenario.failLatestAlways ?? false,
    cancelFirstMaintain: scenario.cancelFirstMaintain ?? false,
  };
  await page.addInitScript((cfg) => {
    let probe = {
      status: cfg.initialProbe.status,
      packageName: cfg.packageName,
      executable: cfg.executable,
      path: cfg.initialProbe.path,
      version: cfg.initialProbe.version,
      managed: cfg.initialProbe.managed,
      obsoletePackage: cfg.obsoletePackage || null,
      obsoletePath: cfg.initialProbe.obsoletePath ?? null,
      detail: cfg.initialProbe.detail ?? null,
    };
    let latestChecks = 0;
    let maintainAttempts = 0;
    let rejectMaintain: ((error: unknown) => void) | undefined;
    const callbacks = new Map<number, (event: unknown) => void>();
    const listeners = new Map<string, number[]>();
    let callbackId = 0;
    const emitTauri = (eventName: string, payload: unknown) => {
      for (const id of listeners.get(eventName) ?? []) {
        callbacks.get(id)?.({ payload });
      }
    };
    const dependencyEvents: unknown[] = [];
    window.addEventListener('cliora:acp-dependency-changed', (event) => {
      dependencyEvents.push((event as CustomEvent).detail);
    });
    Object.assign(window, {
      __acpDependencyEvents: dependencyEvents,
      isTauri: true,
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
      __TAURI_INTERNALS__: {
        transformCallback: (callback: (event: unknown) => void) => {
          callbacks.set(++callbackId, callback);
          return callbackId;
        },
        invoke: async (command: string, args: Record<string, any> = {}) => {
          if (command === 'plugin:event|listen') {
            const list = listeners.get(args.event) ?? [];
            list.push(args.handler);
            listeners.set(args.event, list);
            return args.handler;
          }
          if (command === 'get_bootstrap') {
            return { preferences: { schema_version: 1, managed_tools: [cfg.toolId], theme: 'light' }, tools: [{ id: cfg.toolId, name: cfg.toolName }] };
          }
          if (command === 'list_cli_adapters') {
            return {
              registered: [{
                id: cfg.toolId,
                name: cfg.toolName,
                management: { accounts: false, mcp: false, skills: false, agents: false, plugins: false },
                acp: cfg.hasDependency ? {
                  state: 'unverified',
                  evidence: 'handshake',
                  reason: '',
                  entry: {
                    executable: cfg.executable,
                    args: [],
                    origin: 'bridge',
                    dependency: {
                      name: cfg.packageName,
                      installer: cfg.initialProbe.status === 'manual' ? null : 'npm',
                      ...(cfg.obsoletePackage ? { obsoletePackage: cfg.obsoletePackage } : {}),
                      installHint: `npm install -g ${cfg.packageName}`,
                      helpUrl: `https://example.com/${cfg.executable}`,
                    },
                    environment: { set: [], bindInstallation: [], remove: [] },
                    versionRangeReason: '',
                    capabilities: { session: true, authorization: true, cancel: true, resume: true },
                    rejectsSystemProgram: false,
                  },
                } : {
                  state: 'unverified',
                  evidence: 'handshake',
                  reason: '',
                  entry: {
                    executable: cfg.executable,
                    args: ['acp', '--stdio'],
                    origin: 'native',
                    environment: { set: [], bindInstallation: [], remove: [] },
                    versionRangeReason: '',
                    capabilities: { session: true, authorization: true, cancel: true, resume: true },
                    rejectsSystemProgram: false,
                  },
                },
              }],
              managedIds: [cfg.toolId],
              preservedUnknown: [],
            };
          }
          if (command === 'get_registered_tool_workspace') {
            return {
              probe: {
                tool: cfg.toolId,
                latestVersionSupported: true,
                selectedPath: `/fixture/${cfg.toolId}`,
                installations: [{ path: `/fixture/${cfg.toolId}`, version: '1.0.0', status: 'available', source: 'native' }],
                nativeFiles: [],
                nativeWrites: { state: 'supported', reason: '' },
                interfaceFormats: [],
                providerPresets: [],
                dependencies: [],
                installUrl: 'https://example.com/cli',
                upgradeHint: '',
                installCommand: null,
                upgradeCommand: null,
                majorUpgrade: null,
              },
              profiles: [],
              binding: null,
              common: null,
              snapshots: [],
              recoveryNeeded: [],
              customPath: null,
            };
          }
          if (command === 'cli_latest_version') return '1.0.0';
          if (command === 'acp_dependency_probe') return { ...probe };
          if (command === 'acp_dependency_latest_version') {
            latestChecks++;
            if (cfg.failLatestAlways || (cfg.failLatestFirst && latestChecks === 1)) {
              throw { message: 'registry unreachable' };
            }
            return cfg.latestVersion;
          }
          if (command === 'maintain_registered_cli') {
            maintainAttempts++;
            emitTauri('cliora:maintenance-progress', { toolId: cfg.toolId, output: `Running ${args.action} for ${cfg.packageName}…` });
            if (cfg.cancelFirstMaintain && maintainAttempts === 1) {
              return new Promise((_resolve, reject) => { rejectMaintain = reject; });
            }
            if (args.action === 'install_acp' || args.action === 'upgrade_acp' || args.action === 'migrate_acp') {
              probe = {
                ...probe,
                status: 'installed',
                path: `/Users/tester/.cliora/acp/bin/${cfg.executable}`,
                version: cfg.latestVersion,
                managed: true,
                obsoletePath: null,
                detail: null,
              };
              emitTauri('cliora:acp-dependency-changed', { toolId: cfg.toolId, targetId: null, action: args.action, version: cfg.latestVersion });
              return { output: `completed ${args.action}`, version: cfg.latestVersion };
            }
            if (args.action === 'uninstall_acp') {
              probe = {
                ...probe,
                status: 'missing',
                path: null,
                version: null,
                managed: false,
                obsoletePath: null,
                detail: `npm install -g ${cfg.packageName}`,
              };
              emitTauri('cliora:acp-dependency-changed', { toolId: cfg.toolId, targetId: null, action: args.action, version: null });
              return { output: 'removed package', version: null };
            }
            return { output: `completed ${args.action}`, version: '1.0.0' };
          }
          if (command === 'cancel_cli_maintenance') {
            rejectMaintain?.({ message: '安装已取消' });
            return null;
          }
          if (command === 'get_launch_settings') return { selected: 'auto', terminals: [] };
          if (command === 'get_tray_status') return { available: false, error: null };
          if (command.startsWith('plugin:event|')) return 1;
          if (command.startsWith('list_') || command === 'usage_presets') return [];
          return null;
        },
      },
    });
  }, config);
  await page.goto('/');
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '工具' }).click();
  await page.getByText('安装与更新', { exact: true }).click();
}

test('native ACP tool without external dependency renders no bridge management section', async ({ page }) => {
  await setupAcpBridge(page, {
    toolId: 'antigravity',
    toolName: 'Antigravity',
    hasDependency: false,
    executable: 'agy',
    initialProbe: { status: 'installed', path: '/fixture/agy', version: '1.5.31', managed: false },
  });
  await expect(page.locator('[data-acp-bridge]')).toHaveCount(0);
});

test('ACP bridge install supports live progress, cancel, retry, probe refresh, and event notification', async ({ page }) => {
  await setupAcpBridge(page, {
    initialProbe: { status: 'missing', path: null, version: null, managed: false },
    latestVersion: '2.12.1',
    cancelFirstMaintain: true,
  });
  const bridge = page.locator('[data-acp-bridge]');
  await expect(bridge).toBeVisible();
  await bridge.getByText('包名与路径').click();
  await expect(bridge.getByText('@agentclientprotocol/codex-acp', { exact: true })).toBeVisible();
  await expect(bridge.getByText('未安装', { exact: true })).toBeVisible();
  await expect(bridge.getByText('最新 2.12.1')).toBeVisible();

  await bridge.getByRole('button', { name: '安装桥接包' }).click();
  await page.getByRole('dialog').getByRole('button', { name: '安装', exact: true }).click();
  const progress = chrome(page).locator('[data-maintenance-inline]');
  await expect(progress).toHaveAttribute('aria-label', '正在安装 Codex ACP 桥接包');
  await expect(progress).toContainText('Running install_acp');
  await progress.getByRole('button', { name: '取消安装' }).click();
  await expect(progress).toContainText('安装已取消');
  await progress.getByRole('button', { name: '重试', exact: true }).click();
  await expect(progress).toHaveAttribute('aria-label', 'Codex ACP 桥接包已安装');
  await expect(progress).toContainText('当前版本 2.12.1');
  await progress.getByRole('button', { name: '完成' }).click();

  await openRows(page);
  await expect(bridge).toHaveAttribute('data-acp-status', 'installed');
  await expect(bridge.getByText('已安装', { exact: true })).toBeVisible();
  await expect(bridge.getByText('已是最新版本')).toBeVisible();
  await expect(bridge.getByRole('button', { name: '更新桥接包' })).toHaveCount(0);
  await expect(bridge.getByRole('button', { name: '卸载桥接包' })).toBeVisible();

  const events = await page.evaluate(() => (window as any).__acpDependencyEvents);
  expect(events).toEqual([{ toolId: 'codex', targetId: null, action: 'install_acp', version: '2.12.1' }]);

  for (const width of [1360, 720]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBeTruthy();
  }
});

test('ACP bridge detects obsolete package, migrates safely, and allows managed uninstall', async ({ page }) => {
  await setupAcpBridge(page, {
    initialProbe: {
      status: 'obsolete',
      path: null,
      version: '0.1.0',
      managed: false,
      obsoletePath: '/usr/local/bin/codex-acp',
    },
    latestVersion: '2.12.1',
  });
  const bridge = page.locator('[data-acp-bridge]');
  await expect(bridge).toHaveAttribute('data-acp-status', 'obsolete');
  await expect(bridge.getByText('检测到旧包', { exact: true })).toBeVisible();
  await expect(bridge.getByText('检测到已停用的旧包 @zed-industries/codex-acp')).toBeVisible();

  await bridge.getByRole('button', { name: '迁移替换' }).click();
  const confirmDialog = page.getByRole('dialog');
  await expect(confirmDialog).toContainText('@zed-industries/codex-acp');
  await expect(confirmDialog).toContainText('@agentclientprotocol/codex-acp');
  await confirmDialog.getByRole('button', { name: '迁移替换' }).click();

  const progress = chrome(page).locator('[data-maintenance-inline]');
  await expect(progress).toHaveAttribute('aria-label', 'Codex ACP 桥接包已迁移');
  await progress.getByRole('button', { name: '完成' }).click();
  await openRows(page);
  await expect(bridge).toHaveAttribute('data-acp-status', 'installed');
  await expect(bridge.getByText('已安装', { exact: true })).toBeVisible();

  await bridge.getByRole('button', { name: '卸载桥接包' }).click();
  await page.getByRole('dialog').getByRole('button', { name: '卸载', exact: true }).click();
  await expect(progress).toHaveAttribute('aria-label', '已卸载 Codex ACP 桥接包');
  await expect(progress).toContainText('已卸载 ACP 桥接包。');
  await progress.getByRole('button', { name: '完成' }).click();
  await openRows(page);
  await expect(bridge).toHaveAttribute('data-acp-status', 'missing');
  await expect(bridge.getByRole('button', { name: '安装桥接包' })).toBeVisible();
});

test('ACP bridge degrades offline latest lookup with retry while keeping manual update and upgrade flow working', async ({ page }) => {
  await setupAcpBridge(page, {
    toolId: 'claude_code',
    toolName: 'Claude Code',
    packageName: '@agentclientprotocol/claude-agent-acp',
    obsoletePackage: '',
    executable: 'claude-agent-acp',
    initialProbe: {
      status: 'installed',
      path: '/Users/tester/.cliora/acp/bin/claude-agent-acp',
      version: '0.10.0',
      managed: true,
    },
    latestVersion: '0.11.0',
    failLatestFirst: true,
  });
  const bridge = page.locator('[data-acp-bridge]');
  await expect(bridge.getByText('无法查询最新版本')).toBeVisible();
  // Manual update remains available even while offline lookup fails.
  await expect(bridge.getByRole('button', { name: '更新桥接包' })).toBeVisible();

  await bridge.getByRole('button', { name: '重试查询' }).click();
  await expect(bridge).toContainText(/当前版本\s*0\.10\.0\s*最新版本\s*0\.11\.0/);

  await bridge.getByRole('button', { name: '更新桥接包' }).click();
  await page.getByRole('dialog').getByRole('button', { name: '更新', exact: true }).click();
  const progress = chrome(page).locator('[data-maintenance-inline]');
  await expect(progress).toHaveAttribute('aria-label', 'Claude Code ACP 桥接包已更新');
  await progress.getByRole('button', { name: '查看日志' }).click();
  const log = page.getByRole('dialog', { name: 'Claude Code 安装与更新' });
  await expect(log.getByLabel('版本从 0.10.0 到 0.11.0')).toBeVisible();
  await log.getByRole('button', { name: '完成' }).click();
  await openRows(page);
  await expect(bridge.getByText('已是最新版本')).toBeVisible();
});

test('ACP bridge without a readable version still shows the latest version', async ({ page }) => {
  await setupAcpBridge(page, {
    initialProbe: { status: 'installed', path: '/usr/local/bin/codex-acp', version: null, managed: false },
    latestVersion: '2.12.1',
  });
  const bridge = page.locator('[data-acp-bridge]');
  await expect(bridge).toContainText(/当前版本\s*未知\s*最新版本\s*2\.12\.1/);
  await expect(bridge).toContainText('版本未知，可手动更新');
  await expect(bridge.getByRole('button', { name: '更新桥接包' })).toBeEnabled();
});

test('unmanaged system PATH ACP bridge explains uninstall boundary while still offering managed update', async ({ page }) => {
  await setupAcpBridge(page, {
    initialProbe: {
      status: 'installed',
      path: '/usr/local/bin/codex-acp',
      version: '2.10.0',
      managed: false,
    },
    latestVersion: '2.12.1',
  });
  const bridge = page.locator('[data-acp-bridge]');
  await expect(bridge.getByText('系统 PATH', { exact: true }).first()).toBeVisible();
  await expect(bridge.getByText('Cliora 不会卸载全局其他包')).toBeVisible();
  await expect(bridge.getByRole('button', { name: '卸载桥接包' })).toHaveCount(0);
  await expect(bridge.getByRole('button', { name: '更新桥接包' })).toBeVisible();
});

test('up-to-date unmanaged system PATH ACP bridge hides Update button and avoids contradictory update copy', async ({ page }) => {
  await setupAcpBridge(page, {
    initialProbe: {
      status: 'installed',
      path: '/usr/local/bin/codex-acp',
      version: '2.12.1',
      managed: false,
    },
    latestVersion: '2.12.1',
  });
  const bridge = page.locator('[data-acp-bridge]');
  await expect(bridge.getByText('已是最新版本', { exact: true })).toBeVisible();
  await expect(bridge.getByText('不会卸载系统全局包')).toBeVisible();
  await expect(bridge.getByText('点击「更新桥接包」')).toHaveCount(0);
  await expect(bridge.getByRole('button', { name: '更新桥接包' })).toHaveCount(0);
  await expect(bridge.getByRole('button', { name: '卸载桥接包' })).toHaveCount(0);
});

test('one bridge update is offered once on the header line and starts from there', async ({ page }) => {
  await setupAcpBridge(page, {
    initialProbe: { status: 'installed', path: '/Users/tester/.cliora/acp/bin/codex-acp', version: '2.10.0', managed: true },
    latestVersion: '2.12.1',
  });
  await openRows(page);
  const header = chrome(page);
  await expect(header.locator('[data-install-status]')).toHaveText('1.0.0');
  await expect(header.locator('[data-install-status]')).toHaveAttribute('title', /2\.10\.0 → 2\.12\.1/);
  // The rows are open and carry their own button; closing them leaves the one entry of the header.
  await openRows(page);
  await expect(header.getByRole('button', { name: '更新桥接包' })).toHaveCount(1);
  await header.getByRole('button', { name: '更新桥接包' }).click();
  await page.getByRole('dialog').getByRole('button', { name: '更新', exact: true }).click();
  await expect(header.locator('[data-maintenance-inline]')).toHaveAttribute('aria-label', 'Codex ACP 桥接包已更新');
  await header.getByRole('button', { name: '完成', exact: true }).click();
  await expect(header.locator('[data-install-status]')).toHaveText('1.0.0已是最新');
});
