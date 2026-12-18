import type { Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { installAcpMock, openWorkbench, snapshot } from './acpMock';

const CATALOG_KEY = 'cliora:acp-config-catalog';

type CatalogSelectorSeed = {
  selector: 'mode' | 'model' | 'thought_level';
  configId: string | null;
  options: Array<{ value: string; name: string }>;
};

const SAMPLE_SELECTORS: CatalogSelectorSeed[] = [
  {
    selector: 'mode',
    configId: 'mode',
    options: [
      { value: 'code', name: 'Code' },
      { value: 'plan', name: 'Plan' },
      { value: 'ask', name: 'Ask' },
    ],
  },
  {
    selector: 'model',
    configId: 'model',
    options: [
      { value: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5' },
      { value: 'claude-opus-4-1', name: 'Claude Opus 4.1' },
      { value: 'gpt-5-codex', name: 'GPT-5 Codex' },
    ],
  },
  {
    selector: 'thought_level',
    configId: 'thought_level',
    options: [
      { value: 'low', name: 'Low' },
      { value: 'medium', name: 'Medium' },
      { value: 'high', name: 'High' },
    ],
  },
];

async function seedConfigCatalog(page: Page, selectors: CatalogSelectorSeed[] = SAMPLE_SELECTORS) {
  await page.addInitScript(({ key, selectors: entries }) => {
    localStorage.setItem(key, JSON.stringify([
      {
        toolId: 'codex',
        protocol: 'v1',
        selectors: entries,
        updatedAt: Date.now(),
      },
    ]));
  }, { key: CATALOG_KEY, selectors });
}

for (const theme of ['dark', 'light'] as const) {
  test(`R4: launcher omits session-parameters card & mode/model dropdowns even with remembered config catalog (${theme} theme)`, async ({ page }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await seedConfigCatalog(page);
    await installAcpMock(page, {
      theme,
      conversations: [],
    });
    await openWorkbench(page);

    const launcher = page.locator('[data-workbench-launcher]');
    await expect(launcher).toBeVisible();
    await expect(launcher.locator('[data-launcher-inline-settings]')).toHaveCount(0);
    await expect(launcher.locator('[data-launcher-inline-setting]')).toHaveCount(0);
    await expect(launcher).not.toContainText('会话参数');
    await expect(launcher.locator('select')).toHaveCount(0);

    // Advanced drawer also omits duplicated mode/model session-parameter selectors.
    await launcher.locator('[data-launcher-advanced]').click();
    const drawer = page.locator('[data-launcher-advanced-drawer]');
    await expect(drawer).toBeVisible();
    await expect(drawer.locator('[data-launcher-advanced-settings]')).toHaveCount(0);
    await expect(drawer.locator('[data-launcher-setting]')).toHaveCount(0);
    await drawer.locator('[data-launcher-advanced-done]').click();
    await expect(drawer).toHaveCount(0);

    // Prompt-first launch still succeeds cleanly.
    await launcher.locator('[data-launcher-input]').fill('Start streamlined thread');
    await launcher.locator('[data-launcher-submit]').click();
    await expect(page.locator('[data-acp-body="a1"]')).toBeVisible();
    expect(pageErrors).toEqual([]);
  });
}

test('R4: launcher Escape closes Advanced Drawer without dismissing launcher canvas, and legacy presets load cleanly', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await seedConfigCatalog(page);
  await installAcpMock(page, {
    theme: 'dark',
    conversations: [snapshot({ id: 'a1', directory: 'C:/work' })],
    launchPresets: [
      {
        id: 'preset-legacy',
        name: 'Legacy Preset',
        protocol: 'v1',
        additionalDirectories: ['C:/shared'],
        systemPrompt: { mode: 'append', text: 'Stay concise.' },
        mcpServers: [],
        endpointId: '',
        initialSettings: [
          { selector: 'model', configId: 'model', value: 'legacy-custom-model-v0' },
          { selector: 'thought_level', configId: 'thought_level', value: 'high' },
        ],
        updatedAt: Date.now(),
      },
    ],
  });
  await openWorkbench(page);
  await expect(page.locator('[data-acp-body="a1"]')).toBeVisible();

  await page.getByRole('button', { name: '新建会话', exact: true }).click();
  const launcher = page.locator('[data-workbench-launcher]');
  await expect(launcher).toBeVisible();
  await expect(launcher.locator('[data-launcher-back]')).toBeVisible();
  await expect(launcher.locator('[data-launcher-inline-settings]')).toHaveCount(0);

  await launcher.locator('[data-launcher-advanced]').click();
  const drawer = page.locator('[data-launcher-advanced-drawer]');
  await expect(drawer).toBeVisible();

  // Applying a legacy preset with stale initialSettings applies remaining fields without crashing.
  await drawer.getByRole('button', { name: 'Legacy Preset', exact: true }).click();
  await expect(drawer.locator('textarea')).toHaveValue('Stay concise.');
  await expect(drawer.locator('[data-launcher-advanced-settings]')).toHaveCount(0);

  // Escape closes only the Advanced Drawer while keeping the launcher canvas open.
  await page.keyboard.press('Escape');
  await expect(drawer).toHaveCount(0);
  await expect(launcher).toBeVisible();

  // Back returns cleanly to the existing session.
  await launcher.locator('[data-launcher-back]').click();
  await expect(page.locator('[data-acp-body="a1"]')).toBeVisible();
  expect(pageErrors).toEqual([]);
});
