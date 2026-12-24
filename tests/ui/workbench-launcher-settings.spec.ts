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
      { value: 'gpt-5-mini', name: 'GPT-5 Mini' },
      { value: 'gemini-2-5-pro', name: 'Gemini 2.5 Pro' },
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
  test(`R8: launcher keeps main canvas minimal while restoring searchable FilterSelect ACP settings & launch payload in Advanced Settings (${theme} theme)`, async ({ page }) => {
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
    // Main canvas stays strictly minimal: no inline settings bar, no native <select>.
    await expect(launcher.locator('[data-launcher-inline-settings]')).toHaveCount(0);
    await expect(launcher.locator('[data-launcher-inline-setting]')).toHaveCount(0);
    await expect(launcher).not.toContainText('会话参数');
    await expect(launcher.locator('select')).toHaveCount(0);

    // Open Advanced Settings modal -> shows theme-consistent custom FilterSelect controls (no native <select>).
    await launcher.locator('[data-launcher-advanced]').click();
    const drawer = page.locator('[data-launcher-advanced-drawer]');
    await expect(drawer).toBeVisible();
    const settingsSection = drawer.locator('[data-launcher-advanced-settings]');
    await expect(settingsSection).toBeVisible();
    await expect(settingsSection.locator('select')).toHaveCount(0);
    await expect(settingsSection.locator('[data-launcher-setting="mode"]')).toBeVisible();
    await expect(settingsSection.locator('[data-launcher-setting="model"]')).toBeVisible();
    await expect(settingsSection.locator('[data-launcher-setting="thought_level"]')).toBeVisible();
    await expect(settingsSection.locator('[data-launcher-settings-reset]')).toHaveCount(0);

    // Search inside long model list (>4 options) and pick GPT-5 Codex.
    const modelTrigger = settingsSection.locator('[data-launcher-setting="model"]');
    await modelTrigger.click();
    const dialog = page.locator('dialog[open]');
    const modelSearch = dialog.getByRole('textbox', { name: /模型/ });
    await expect(modelSearch).toBeVisible();
    await modelSearch.fill('codex');
    await dialog.getByRole('option', { name: 'GPT-5 Codex', exact: true }).click();
    await expect(modelTrigger).toContainText('GPT-5 Codex');
    await expect(modelTrigger).toHaveAttribute('data-highlighted', 'true');
    await expect(settingsSection.locator('[data-launcher-settings-reset]')).toBeVisible();

    // Pressing Escape while a FilterSelect dropdown is open closes ONLY the dropdown, NOT the Advanced Settings modal!
    const thoughtTrigger = settingsSection.locator('[data-launcher-setting="thought_level"]');
    await thoughtTrigger.click();
    await expect(dialog.getByRole('listbox', { name: '思考强度' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog.getByRole('listbox', { name: '思考强度' })).toHaveCount(0);
    await expect(drawer).toBeVisible();

    // Pick High thought level, verify reset works, then re-select model & thought level.
    await thoughtTrigger.click();
    await dialog.getByRole('option', { name: 'High', exact: true }).click();
    await expect(thoughtTrigger).toContainText('High');
    await expect(thoughtTrigger).toHaveAttribute('data-highlighted', 'true');

    // Reset all restores defaults and hides reset button.
    await settingsSection.locator('[data-launcher-settings-reset]').click();
    await expect(modelTrigger).toContainText('默认');
    await expect(thoughtTrigger).toContainText('默认');
    await expect(settingsSection.locator('[data-launcher-settings-reset]')).toHaveCount(0);

    // Re-select mode + model + thought level and close modal -> badge reflects overrides.
    await settingsSection.locator('[data-launcher-setting="mode"]').click();
    await dialog.getByRole('option', { name: 'Plan', exact: true }).click();
    await modelTrigger.click();
    await dialog.getByRole('option', { name: 'GPT-5 Codex', exact: true }).click();
    await thoughtTrigger.click();
    await dialog.getByRole('option', { name: 'High', exact: true }).click();
    await drawer.locator('[data-launcher-advanced-done]').click();
    await expect(drawer).toHaveCount(0);

    const badge = launcher.locator('[data-advanced-count]');
    await expect(badge).toBeVisible();
    expect(Number(await badge.getAttribute('data-advanced-count'))).toBeGreaterThanOrEqual(3);

    // Launch carries acpInitialSettings into launch_cli payload!
    await launcher.locator('[data-launcher-input]').fill('Start configured thread');
    await launcher.locator('[data-launcher-submit]').click();
    await expect(page.locator('[data-acp-body="a1"]')).toBeVisible();
    const lastLaunch = await page.evaluate(() => {
      const testState = (window as unknown as { __acpTest?: { launches?: Array<Record<string, unknown>> } }).__acpTest;
      return testState?.launches?.at(-1) ?? null;
    });
    expect(lastLaunch?.acpInitialSettings).toEqual([
      { selector: 'mode', configId: 'mode', value: 'plan' },
      { selector: 'model', configId: 'model', value: 'gpt-5-codex' },
      { selector: 'thought_level', configId: 'thought_level', value: 'high' },
    ]);
    expect(pageErrors).toEqual([]);
  });
}

test('R8: preset save/load roundtrips initialSettings (including legacy unknown values), no-catalog tool hides empty group, and Escape closes drawer without dismissing launcher', async ({ page }) => {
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

  // Applying a legacy preset with an off-catalog model preserves & echoes its raw value cleanly.
  await drawer.getByRole('button', { name: 'Legacy Preset', exact: true }).click();
  await expect(drawer.locator('textarea')).toHaveValue('Stay concise.');
  const settingsSection = drawer.locator('[data-launcher-advanced-settings]');
  await expect(settingsSection).toBeVisible();
  const modelTrigger = settingsSection.locator('[data-launcher-setting="model"]');
  const thoughtTrigger = settingsSection.locator('[data-launcher-setting="thought_level"]');
  await expect(modelTrigger).toContainText('legacy-custom-model-v0');
  await expect(modelTrigger).toHaveAttribute('data-highlighted', 'true');
  await expect(thoughtTrigger).toContainText('High');
  await expect(thoughtTrigger).toHaveAttribute('data-highlighted', 'true');

  // Switch model to Claude Opus 4.1 and save as a new preset -> persists real initialSettings (not []).
  const dialog = page.locator('dialog[open]');
  await modelTrigger.click();
  await dialog.getByRole('option', { name: 'Claude Opus 4.1', exact: true }).click();
  await expect(modelTrigger).toContainText('Claude Opus 4.1');

  const presetInput = drawer.locator('input[placeholder*="预设"]');
  await presetInput.fill('Deep Opus');
  await drawer.getByRole('button', { name: '保存', exact: true }).click();
  await expect(drawer.getByRole('button', { name: 'Deep Opus', exact: true })).toBeVisible();

  const savedPresets = await page.evaluate(() => {
    const testState = (window as unknown as { __acpTest?: { launchPresets?: Array<Record<string, unknown>> } }).__acpTest;
    return testState?.launchPresets ?? [];
  });
  const deepOpus = savedPresets.find((item) => item.name === 'Deep Opus');
  expect(deepOpus?.initialSettings).toEqual([
    { selector: 'model', configId: 'model', value: 'claude-opus-4-1' },
    { selector: 'thought_level', configId: 'thought_level', value: 'high' },
  ]);

  // Reset settings to default, then re-apply Deep Opus preset -> restores model & thought_level!
  await settingsSection.locator('[data-launcher-settings-reset]').click();
  await expect(modelTrigger).toContainText('默认');
  await expect(thoughtTrigger).toContainText('默认');
  await drawer.getByRole('button', { name: 'Deep Opus', exact: true }).click();
  await expect(modelTrigger).toContainText('Claude Opus 4.1');
  await expect(thoughtTrigger).toContainText('High');

  // Escape closes only the Advanced Drawer while keeping the launcher canvas open.
  await page.keyboard.press('Escape');
  await expect(drawer).toHaveCount(0);
  await expect(launcher).toBeVisible();

  // Back returns cleanly to the existing session.
  await launcher.locator('[data-launcher-back]').click();
  await expect(page.locator('[data-acp-body="a1"]')).toBeVisible();
  expect(pageErrors).toEqual([]);
});

test('R8: tool without remembered acpConfigCatalog omits empty session settings group in Advanced Settings', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await installAcpMock(page, {
    theme: 'dark',
    conversations: [],
  });
  await openWorkbench(page);

  const launcher = page.locator('[data-workbench-launcher]');
  await expect(launcher).toBeVisible();
  await launcher.locator('[data-launcher-advanced]').click();
  const drawer = page.locator('[data-launcher-advanced-drawer]');
  await expect(drawer).toBeVisible();
  await expect(drawer.locator('[data-launcher-advanced-settings]')).toHaveCount(0);
  await expect(drawer.locator('[data-launcher-setting]')).toHaveCount(0);
  expect(pageErrors).toEqual([]);
});
