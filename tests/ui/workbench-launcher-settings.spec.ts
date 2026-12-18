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
      { value: 'o3-pro', name: 'o3 Pro' },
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

test('session options render themed custom dropdowns in dark mode with zero native selects, override highlights, and drawer sync', async ({ page }) => {
  await seedConfigCatalog(page);
  await installAcpMock(page, {
    theme: 'dark',
    conversations: [],
  });
  await openWorkbench(page);

  const inlineCard = page.locator('[data-launcher-inline-settings]');
  await expect(inlineCard).toBeVisible();
  await expect(inlineCard.locator('select')).toHaveCount(0);

  const modeTrigger = inlineCard.locator('[data-launcher-inline-setting="mode"]');
  const modelTrigger = inlineCard.locator('[data-launcher-inline-setting="model"]');
  const thoughtTrigger = inlineCard.locator('[data-launcher-inline-setting="thought_level"]');

  await expect(modeTrigger).toHaveAttribute('data-select-trigger', 'true');
  await expect(modelTrigger).toHaveAttribute('data-select-trigger', 'true');
  await expect(thoughtTrigger).toHaveAttribute('data-select-trigger', 'true');
  await expect(modelTrigger).toContainText('默认');
  await expect(modelTrigger).not.toHaveAttribute('data-highlighted', 'true');
  await expect(inlineCard.locator('[data-launcher-inline-settings-reset]')).toHaveCount(0);

  const defaultBg = await modelTrigger.evaluate((el) => getComputedStyle(el).backgroundColor);

  // Open model dropdown and verify dark-theme custom popover styling + checkmark on Default.
  await modelTrigger.click();
  const panel = page.locator('[data-select-panel="true"][data-variant="setting"]');
  await expect(panel).toBeVisible();
  const panelBg = await panel.evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(panelBg).toBe('rgb(30, 33, 40)');

  const defaultOption = panel.getByRole('option', { name: '默认', exact: true });
  await expect(defaultOption).toHaveAttribute('aria-selected', 'true');
  await expect(defaultOption.locator('svg')).toHaveCount(1);

  // Pick a concrete model: trigger updates text, acquires non-default accent highlight, and shows inline reset.
  await panel.getByRole('option', { name: 'Claude Sonnet 4.5', exact: true }).click();
  await expect(panel).toHaveCount(0);
  await expect(modelTrigger).toContainText('Claude Sonnet 4.5');
  await expect(modelTrigger).toHaveAttribute('data-value', 'claude-sonnet-4-5');
  await expect(modelTrigger).toHaveAttribute('data-highlighted', 'true');
  const overrideBg = await modelTrigger.evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(overrideBg).not.toBe(defaultBg);
  await expect(inlineCard.locator('[data-launcher-inline-settings-reset]')).toBeVisible();

  // Open Advanced Drawer: verify zero native <select> in session options, Top Layer portal, and two-way sync.
  await page.locator('[data-launcher-advanced]').click();
  const drawer = page.locator('[data-launcher-advanced-drawer]');
  const advancedSettings = drawer.locator('[data-launcher-advanced-settings]');
  await expect(advancedSettings).toBeVisible();
  await expect(advancedSettings.locator('select')).toHaveCount(0);

  const advModelTrigger = advancedSettings.locator('[data-launcher-setting="model"]');
  await expect(advModelTrigger).toContainText('Claude Sonnet 4.5');
  await expect(advModelTrigger).toHaveAttribute('data-highlighted', 'true');

  const advModeTrigger = advancedSettings.locator('[data-launcher-setting="mode"]');
  await advModeTrigger.click();
  const dialogPanel = page.locator('dialog [data-select-panel="true"][data-variant="setting"]');
  await expect(dialogPanel).toBeVisible();
  const hit = await dialogPanel.evaluate((node) => {
    const rect = node.getBoundingClientRect();
    const center = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    return { insideDialog: !!node.closest('dialog'), clickable: !!center && node.contains(center) };
  });
  expect(hit).toEqual({ insideDialog: true, clickable: true });

  await dialogPanel.getByRole('option', { name: 'Plan', exact: true }).click();
  await expect(advModeTrigger).toContainText('Plan');
  await expect(advModeTrigger).toHaveAttribute('data-highlighted', 'true');
  await drawer.locator('[data-launcher-advanced-done]').click();
  await expect(drawer).toHaveCount(0);

  // Main canvas inline selector reflects the choice made inside the Advanced Drawer.
  await expect(modeTrigger).toContainText('Plan');
  await expect(modeTrigger).toHaveAttribute('data-highlighted', 'true');

  // Launch submits both selected settings.
  await page.locator('[data-launcher-input]').fill('Check custom session dropdowns');
  await page.locator('[data-launcher-submit]').click();
  await expect(page.locator('[data-acp-body="a1"]')).toBeVisible();
  await expect.poll(() => page.evaluate(() => (window as any).__acpTest.launches.at(-1)?.acpInitialSettings ?? [])).toEqual([
    { selector: 'mode', configId: 'mode', value: 'plan' },
    { selector: 'model', configId: 'model', value: 'claude-sonnet-4-5' },
  ]);
});

test('long model lists auto-enable search filtering, keyboard selection works, and Escape closes only the popover', async ({ page }) => {
  await seedConfigCatalog(page);
  await installAcpMock(page, {
    theme: 'dark',
    conversations: [snapshot({ id: 'a1', directory: 'C:/work' })],
  });
  await openWorkbench(page);
  await expect(page.locator('[data-acp-body="a1"]')).toBeVisible();

  // Open launcher over an existing session so canClose=true (Escape would dismiss the launcher if leaked).
  await page.getByRole('button', { name: '新建会话', exact: true }).click();
  const launcher = page.locator('[data-workbench-launcher]');
  await expect(launcher).toBeVisible();
  await expect(launcher.locator('[data-launcher-back]')).toBeVisible();

  const inlineCard = launcher.locator('[data-launcher-inline-settings]');
  const modeTrigger = inlineCard.locator('[data-launcher-inline-setting="mode"]');
  const modelTrigger = inlineCard.locator('[data-launcher-inline-setting="model"]');

  // Mode has 4 total options (Default + 3): compact list without search input.
  // Escape closes only the popover without dismissing the launcher canvas.
  await modeTrigger.focus();
  await page.keyboard.press('Enter');
  const panel = page.locator('[data-select-panel="true"][data-variant="setting"]');
  await expect(panel).toBeVisible();
  await expect(panel.locator('input')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  await expect(launcher).toBeVisible();
  await expect(modeTrigger).toBeFocused();

  // Reopen with keyboard and select with ArrowDown + Enter.
  await page.keyboard.press('Enter');
  await expect(panel).toBeVisible();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(panel).toHaveCount(0);
  await expect(modeTrigger).toContainText('Code');
  await expect(modeTrigger).toBeFocused();

  // Model has 7 total options (Default + 6 > threshold): search input appears and filters options live.
  await modelTrigger.click();
  await expect(panel).toBeVisible();
  const searchInput = panel.locator('input');
  await expect(searchInput).toBeVisible();
  await expect(searchInput).toBeFocused();

  await searchInput.fill('opus');
  await expect(panel.getByRole('option')).toHaveCount(1);
  await expect(panel.getByRole('option').first()).toContainText('Claude Opus 4.1');

  // First Escape clears the search query; popover and launcher both remain open.
  await page.keyboard.press('Escape');
  await expect(searchInput).toHaveValue('');
  await expect(panel).toBeVisible();
  await expect(launcher).toBeVisible();

  // Second Escape closes only the dropdown popover; launcher stays open and focus returns to trigger.
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  await expect(launcher).toBeVisible();
  await expect(modelTrigger).toBeFocused();

  // Reopen, search by model id keyword, and select with Enter.
  await page.keyboard.press('ArrowDown');
  await expect(panel).toBeVisible();
  await panel.locator('input').fill('gemini-2-5');
  await expect(panel.getByRole('option')).toHaveCount(1);
  await page.keyboard.press('Enter');
  await expect(panel).toHaveCount(0);
  await expect(modelTrigger).toContainText('Gemini 2.5 Pro');
  await expect(modelTrigger).toHaveAttribute('data-value', 'gemini-2-5-pro');

  // Inside Advanced Drawer <dialog>, Escape closes only the dropdown without closing the dialog or launcher.
  await launcher.locator('[data-launcher-advanced]').click();
  const drawer = page.locator('[data-launcher-advanced-drawer]');
  await expect(drawer).toBeVisible();

  const advModeTrigger = drawer.locator('[data-launcher-setting="mode"]');
  await advModeTrigger.click();
  const dialogPanel = page.locator('dialog [data-select-panel="true"][data-variant="setting"]');
  await expect(dialogPanel).toBeVisible();
  await expect(dialogPanel.locator('input')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(dialogPanel).toHaveCount(0);
  await expect(drawer).toBeVisible();
  await expect(launcher).toBeVisible();

  const advModelTrigger = drawer.locator('[data-launcher-setting="model"]');
  await advModelTrigger.click();
  await expect(dialogPanel).toBeVisible();
  await dialogPanel.locator('input').fill('o3');
  await expect(dialogPanel.getByRole('option')).toHaveCount(1);
  await expect(dialogPanel.getByRole('option').first()).toContainText('o3 Pro');

  await page.keyboard.press('Escape');
  await expect(dialogPanel).toBeVisible();
  await expect(dialogPanel.locator('input')).toHaveValue('');
  await expect(drawer).toBeVisible();

  await page.keyboard.press('Escape');
  await expect(dialogPanel).toHaveCount(0);
  await expect(drawer).toBeVisible();
  await expect(launcher).toBeVisible();

  // Another Escape now closes the Advanced Drawer while keeping the launcher canvas open.
  await page.keyboard.press('Escape');
  await expect(drawer).toHaveCount(0);
  await expect(launcher).toBeVisible();
});

test('preserves unknown preset values without clearing, syncs reset-to-default across canvas and drawer, and matches light theme', async ({ page }) => {
  await seedConfigCatalog(page);
  await installAcpMock(page, {
    theme: 'light',
    conversations: [],
    launchPresets: [
      {
        id: 'preset-legacy',
        name: 'Legacy Preset',
        protocol: 'v1',
        additionalDirectories: [],
        systemPromptText: '',
        systemPromptMode: 'append',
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

  const inlineCard = page.locator('[data-launcher-inline-settings]');
  const inlineModel = inlineCard.locator('[data-launcher-inline-setting="model"]');
  const inlineThought = inlineCard.locator('[data-launcher-inline-setting="thought_level"]');

  // Apply preset containing a model id not present in the remembered catalog.
  await page.locator('[data-launcher-advanced]').click();
  const drawer = page.locator('[data-launcher-advanced-drawer]');
  await drawer.getByRole('button', { name: 'Legacy Preset', exact: true }).click();

  const advModel = drawer.locator('[data-launcher-setting="model"]');
  await expect(advModel).toContainText('legacy-custom-model-v0');
  await expect(advModel).toHaveAttribute('data-value', 'legacy-custom-model-v0');
  await expect(advModel).toHaveAttribute('data-highlighted', 'true');

  // Opening the dropdown preserves the unknown value as a selected option and uses light theme surface.
  await advModel.click();
  const dialogPanel = page.locator('dialog [data-select-panel="true"][data-variant="setting"]');
  await expect(dialogPanel).toBeVisible();
  const lightBg = await dialogPanel.evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(lightBg).toBe('rgb(255, 255, 255)');
  await expect(dialogPanel.getByRole('option', { name: 'legacy-custom-model-v0', exact: true })).toHaveAttribute('aria-selected', 'true');

  // Escape preserves the unknown value intact.
  await page.keyboard.press('Escape');
  await expect(dialogPanel).toHaveCount(0);
  await expect(advModel).toHaveAttribute('data-value', 'legacy-custom-model-v0');

  await drawer.locator('[data-launcher-advanced-done]').click();
  await expect(drawer).toHaveCount(0);

  // Main canvas displays the preserved unknown value and offers Reset all to default.
  await expect(inlineModel).toContainText('legacy-custom-model-v0');
  await expect(inlineModel).toHaveAttribute('data-highlighted', 'true');
  await expect(inlineThought).toContainText('High');
  await expect(inlineThought).toHaveAttribute('data-highlighted', 'true');

  const inlineReset = inlineCard.locator('[data-launcher-inline-settings-reset]');
  await expect(inlineReset).toBeVisible();
  await inlineReset.click();

  // Reset clears all overrides on the main canvas and hides the reset button.
  await expect(inlineModel).toContainText('默认');
  await expect(inlineModel).toHaveAttribute('data-value', '');
  await expect(inlineModel).not.toHaveAttribute('data-highlighted', 'true');
  await expect(inlineThought).toContainText('默认');
  await expect(inlineThought).toHaveAttribute('data-value', '');
  await expect(inlineReset).toHaveCount(0);

  // Advanced Drawer is synchronized to default too.
  await page.locator('[data-launcher-advanced]').click();
  await expect(drawer.locator('[data-launcher-setting="model"]')).toContainText('默认');
  await expect(drawer.locator('[data-launcher-setting="model"]')).toHaveAttribute('data-value', '');
  await expect(drawer.locator('[data-launcher-setting="thought_level"]')).toContainText('默认');
  await expect(drawer.locator('[data-launcher-settings-reset]')).toHaveCount(0);
});
