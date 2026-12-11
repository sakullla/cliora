import { type Locator, type Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { openHome } from './loadApp';

// R12 / ADR-9: the shared components (Button, Segmented, Card, Badge, Switch, SplitButton, RowMenu)
// draw one focus ring and one radius scale in both themes, so 工具、资料库、记录、设置 follow them
// without page-level overrides.

async function install(page: Page, theme: 'light' | 'dark') {
  await page.addInitScript((initialTheme) => {
    const names: Record<string, string> = { codex: 'Codex', grok: 'Grok' };
    const ids = Object.keys(names);
    const project = { id: 'demo', name: 'Demo', path: 'C:/demo', available: true, preferredTool: 'codex', lastOpened: 1, modelOverrides: {}, selectedProfiles: {}, appliedProfiles: {}, reapplyProfiles: {} };
    const bootstrap = () => ({ preferences: { schema_version: 1, managed_tools: ids, theme: initialTheme, tool_icons: {} }, tools: ids.map((id) => ({ id, name: names[id], installation: 'not_checked', configuration: 'not_checked' })) });
    Object.assign(window, {
      isTauri: true,
      __TAURI_INTERNALS__: { invoke: async (command: string, args: Record<string, any> = {}) => {
        if (command === 'get_bootstrap' || command === 'set_language' || command === 'set_theme') return bootstrap();
        if (command === 'list_cli_adapters') return { registered: ids.map((id) => ({ id, name: names[id], interfaceFormats: [], launchForm: 'terminal', yoloAvailable: false, management: { accounts: false, mcp: false, skills: false, agents: false, plugins: false, projectPlugins: false } })), managedIds: ids, preservedUnknown: [] };
        if (command === 'list_projects') return [project];
        if (command === 'get_registered_tool_workspace') return { probe: { tool: args.toolId, selectedPath: `C:/${args.toolId}.cmd`, installations: [{ path: `C:/${args.toolId}.cmd`, version: '1.0.0', status: 'available', source: 'native' }], nativeFiles: [], nativeWrites: { state: 'supported', reason: '' }, interfaceFormats: [], providerPresets: [], dependencies: [] }, profiles: [], binding: null, snapshots: [], recoveryNeeded: [], common: null, customPath: null };
        if (command === 'get_launch_settings') return { selected: 'auto', terminals: [{ id: 'auto', label: '系统默认', available: true }], cliMode: 'normal', projectMode: 'normal' };
        if (command === 'get_tray_status') return { available: false, error: null };
        if (command.startsWith('plugin:event|')) return 1;
        if (command === 'list_library_items') return args.kind === 'rule' ? [{ id: 'rule-1', kind: 'rule', title: '项目协作约定', body: '保持变更小而明确。', category: '项目规则', projectId: null, version: 1, updatedAt: 1790503200 }] : [];
        if (command.startsWith('list_') || command === 'usage_presets') return [];
        return null;
      } },
    });
  }, theme);
}

/** The resolved design tokens of the current theme, in the form getComputedStyle reports them. */
async function tokens(page: Page) {
  return page.evaluate(() => {
    const resolve = (property: 'color' | 'border-top-left-radius', value: string) => {
      const probe = document.createElement('div');
      probe.style.setProperty(property, value);
      document.body.append(probe);
      const resolved = getComputedStyle(probe).getPropertyValue(property);
      probe.remove();
      return resolved;
    };
    return {
      accent: resolve('color', 'var(--accent)'),
      surface: resolve('color', 'var(--surface)'),
      bg: resolve('color', 'var(--bg)'),
      radius: resolve('border-top-left-radius', 'var(--radius)'),
      radiusSm: resolve('border-top-left-radius', 'var(--radius-sm)'),
      radiusXl: resolve('border-top-left-radius', 'var(--radius-xl)'),
    };
  });
}

/** WCAG contrast of two rgb() colors. */
function contrast(a: string, b: string) {
  const luminance = (color: string) => {
    const [r, g, bl] = (color.match(/[\d.]+/g) ?? []).slice(0, 3).map((part) => {
      const channel = Number(part) / 255;
      return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light + 0.05) / (dark + 0.05);
}

/** Focus the control from the keyboard modality and read the ring it draws. */
async function ring(locator: Locator) {
  // A modifier key press puts Chromium back in keyboard modality after any earlier mouse click.
  await locator.page().keyboard.press('Shift');
  await locator.focus();
  await expect(locator).toBeFocused();
  return locator.evaluate((el) => {
    const style = getComputedStyle(el);
    return { focusVisible: el.matches(':focus-visible'), style: style.outlineStyle, width: style.outlineWidth, color: style.outlineColor };
  });
}

async function radius(locator: Locator) {
  return locator.evaluate((el) => {
    const style = getComputedStyle(el);
    return { topLeft: style.borderTopLeftRadius, topRight: style.borderTopRightRadius, border: style.borderTopWidth };
  });
}

for (const theme of ['light', 'dark'] as const) {
  test(`shared controls draw one visible focus ring and one radius scale (${theme})`, async ({ page }) => {
    await page.setViewportSize({ width: 1360, height: 900 });
    await install(page, theme);
    await page.goto('/');
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await openHome(page);
    const token = await tokens(page);
    // The accent ring stays a visible non-text indicator against the paper and the canvas.
    expect(contrast(token.accent, token.surface), `${theme} accent/surface`).toBeGreaterThanOrEqual(3);
    expect(contrast(token.accent, token.bg), `${theme} accent/bg`).toBeGreaterThanOrEqual(3);

    const expectRing = async (name: string, locator: Locator) => {
      const value = await ring(locator);
      expect(value, `${theme} ${name}`).toEqual({ focusVisible: true, style: 'solid', width: '2px', color: token.accent });
    };

    // 首页: SplitButton halves and the row menu.
    const project = page.getByRole('region', { name: '项目与启动' }).locator('[data-project-id="demo"]');
    await expect(project).toBeVisible();
    const launch = project.getByRole('button', { name: '启动', exact: true });
    const launchMenu = project.getByRole('button', { name: '用其他工具启动 Demo' });
    const rowMenu = project.getByRole('button', { name: 'Demo 的更多操作', exact: true });
    await expectRing('split main', launch);
    await expectRing('split menu', launchMenu);
    // The focused half of a split button rises above its neighbour so the ring is not covered.
    expect(await launchMenu.evaluate((el) => getComputedStyle(el).zIndex)).toBe('1');
    await expectRing('row menu', rowMenu);
    const main = await radius(launch);
    const half = await radius(launchMenu);
    expect(main.topLeft, `${theme} split main`).toBe(token.radius);
    expect(main.topRight).toBe('0px');
    expect(half.topRight, `${theme} split menu`).toBe(token.radius);
    expect((await radius(rowMenu)).topLeft, `${theme} row menu`).toBe(token.radius);

    // Row menu items keep the same accent ring, drawn inset inside the popover.
    await rowMenu.click();
    const item = page.getByRole('menu').getByRole('menuitem').first();
    await expect(item).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowUp');
    const itemRing = await item.evaluate((el) => ({ style: getComputedStyle(el).outlineStyle, width: getComputedStyle(el).outlineWidth, color: getComputedStyle(el).outlineColor, offset: getComputedStyle(el).outlineOffset }));
    expect(itemRing, `${theme} menu item`).toEqual({ style: 'solid', width: '2px', color: token.accent, offset: '-2px' });
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menu')).toHaveCount(0);

    // 设置: Button, Segmented, Switch and Badge.
    await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '设置', exact: true }).click();
    await expect(page.getByRole('radiogroup', { name: '主题' })).toBeVisible();
    const language = page.getByRole('radiogroup', { name: '界面语言', exact: true });
    const segment = language.getByRole('radio', { checked: true });
    await expectRing('segment', segment);
    expect(await segment.evaluate((el) => getComputedStyle(el).outlineOffset), 'segment ring sits inset').toBe('-2px');
    expect((await radius(language)).topLeft, `${theme} segmented track`).toBe(token.radius);
    expect((await radius(language)).border, `${theme} segmented hairline`).toBe('1px');
    expect((await radius(segment)).topLeft, `${theme} segment`).toBe(token.radiusSm);

    const settingsButton = page.getByRole('button', { name: '键盘快捷键', exact: true });
    await settingsButton.scrollIntoViewIfNeeded();
    await expectRing('button', settingsButton);
    expect((await radius(settingsButton)).topLeft, `${theme} button`).toBe(token.radius);
    expect((await radius(settingsButton)).border, `${theme} button hairline`).toBe('1px');

    const toggle = page.getByRole('switch').first();
    await toggle.scrollIntoViewIfNeeded();
    await expectRing('switch', toggle);

    // Every visible Badge carries a 1px hairline in its tone, including the neutral one.
    const badges = await page.locator('[role="dialog"] [data-tone], main [data-tone]').evaluateAll((nodes) => nodes
      .filter((node) => node.getClientRects().length > 0 && node.tagName === 'SPAN')
      .map((node) => ({ border: getComputedStyle(node).borderTopWidth, color: getComputedStyle(node).borderTopColor })));
    expect(badges.length, `${theme} visible badges`).toBeGreaterThan(0);
    for (const badge of badges) {
      expect(badge.border).toBe('1px');
      expect(badge.color).not.toBe('rgba(0, 0, 0, 0)');
    }

    // 资料库: the library tab ring and the shared Card surface. Settings is a modal; Escape leaves it.
    await page.keyboard.press('Escape');
    await expect(page.getByRole('radiogroup', { name: '主题' })).toBeHidden();
    await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '资料库', exact: true }).click();
    const ruleTab = page.getByRole('tab', { name: /^长期规则/ });
    await ruleTab.click();
    await expect(ruleTab).toHaveAttribute('aria-selected', 'true');
    await expectRing('library tab', ruleTab);
    // Library entries are Card rows inside one bordered list; the list is the card-level surface.
    const card = page.locator('[data-card][data-library-id="rule-1"]');
    await expect(card).toBeVisible();
    const surface = await card.evaluate((el) => {
      const style = getComputedStyle(el.parentElement!);
      return { topLeft: style.borderTopLeftRadius, border: style.borderTopWidth };
    });
    expect(surface.topLeft, `${theme} card surface`).toBe(token.radiusXl);
    expect(surface.border, `${theme} card surface hairline`).toBe('1px');
  });
}
