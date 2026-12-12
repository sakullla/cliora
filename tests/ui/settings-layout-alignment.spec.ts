import type { Locator, Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { loadApp } from './loadApp';

type Theme = 'light' | 'dark';

async function install(page: Page, theme: Theme, options: { remote?: boolean } = {}) {
  await page.addInitScript(({ theme, remote }) => {
    const host = { id: 'h1', name: 'fixture', host: 'fixture.invalid', port: 2222, user: 'developer', authMethod: 'password', identityFile: null, sshConfig: null, defaultPath: '/srv/projects/long-project-directory', enabled: true, createdAt: 0, updatedAt: 0 };
    const bootstrap = () => ({
      preferences: { schema_version: 1, managed_tools: ['codex'], theme, remote_ssh_enabled: remote, tool_icons: {} },
      tools: [{ id: 'codex', name: 'Codex', installation: 'not_checked', configuration: 'not_checked' }],
    });
    Object.assign(window, {
      isTauri: true,
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
      __TAURI_INTERNALS__: {
        transformCallback: () => 0,
        invoke: async (command: string) => {
          if (command === 'get_bootstrap' || command === 'set_language' || command === 'set_theme') return bootstrap();
          if (command === 'list_cli_adapters') return { registered: [], managedIds: ['codex'], preservedUnknown: [] };
          if (command === 'get_launch_settings') return { selected: 'auto', terminals: [{ id: 'auto', label: '系统默认', available: true }], cliMode: 'normal', projectMode: 'normal', presets: [] };
          if (command === 'get_tray_status') return { available: true, error: null };
          if (command === 'list_remote_targets') return remote ? [host] : [];
          if (command === 'list_remote_saved_passwords') return remote ? [host.id] : [];
          if (command === 'get_webdav_status') return { configured: false, enabled: false, endpoint: null, lastSuccess: null, lastError: null, retryAfter: null, uploaded: 0, downloaded: 0, pendingChanges: 0, conflicts: [], blockers: [], localOnly: [], transfers: [], compared: 0, receipt: null };
          if (command === 'plugin:app|version') return '0.4.131';
          if (command === 'plugin:event|listen' || command === 'plugin:event|unlisten') return 1;
          return [];
        },
      },
    });
  }, { theme, remote: options.remote ?? false });
}

async function openSettings(page: Page) {
  await loadApp(page);
  await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '设置', exact: true }).click();
  const modal = page.getByRole('dialog', { name: '设置' });
  await expect(modal).toBeVisible();
  return modal;
}

async function glyphGeometry(tabs: Locator) {
  return tabs.evaluateAll((nodes) => nodes.map((node) => {
    const item = node.getBoundingClientRect();
    const glyph = node.querySelector('span[aria-hidden="true"]')!.getBoundingClientRect();
    const hint = node.querySelector('small');
    return {
      itemLeft: item.left,
      glyphLeft: glyph.left,
      glyphTop: glyph.top - item.top,
      title: node.getAttribute('title') ?? '',
      hintText: hint?.textContent ?? '',
      hintLines: hint && getComputedStyle(hint).display !== 'none'
        ? Math.round(hint.getBoundingClientRect().height / parseFloat(getComputedStyle(hint).lineHeight))
        : 0,
    };
  }));
}

for (const theme of ['light', 'dark'] as const) {
  test(`settings navigation starts every glyph on one left edge at 1360 and 720 (${theme})`, async ({ page }) => {
    await install(page, theme);
    await page.setViewportSize({ width: 1360, height: 900 });
    const modal = await openSettings(page);
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe(theme);
    const tabs = modal.getByRole('tablist', { name: '设置分类' }).getByRole('tab');
    await expect(tabs).toHaveCount(6);

    // Wide rail: the global button reset used to center each row, so glyphs started at different x.
    const wide = await glyphGeometry(tabs);
    const firstLeft = wide[0].glyphLeft;
    for (const row of wide) {
      expect(Math.abs(row.glyphLeft - firstLeft)).toBeLessThanOrEqual(1);
      // Hints wrap to at most two lines; the full hint stays in the row title.
      expect(row.hintLines).toBeGreaterThanOrEqual(1);
      expect(row.hintLines).toBeLessThanOrEqual(2);
      expect(row.title).toBe(row.hintText);
      expect(row.title.length).toBeGreaterThan(0);
    }

    // 720px narrow desktop: the rail becomes a pill bar; each pill still starts its glyph at the same inset.
    await page.setViewportSize({ width: 720, height: 760 });
    await expect.poll(async () => (await glyphGeometry(tabs))[0].hintLines).toBe(0);
    const narrow = await glyphGeometry(tabs);
    const inset = narrow[0].glyphLeft - narrow[0].itemLeft;
    for (const row of narrow) {
      expect(Math.abs((row.glyphLeft - row.itemLeft) - inset)).toBeLessThanOrEqual(1);
      expect(Math.abs(row.glyphTop - narrow[0].glyphTop)).toBeLessThanOrEqual(1);
      expect(row.title).toBe(row.hintText);
    }
  });
}

test('remote host editor keeps its action bar visible within a 720px-high window', async ({ page }) => {
  await install(page, 'light', { remote: true });
  await page.setViewportSize({ width: 1360, height: 720 });
  const modal = await openSettings(page);
  await modal.getByRole('tab', { name: '远程主机', exact: true }).click();
  await modal.getByRole('button', { name: '编辑 fixture', exact: true }).click();
  const editor = modal.getByRole('region', { name: '编辑主机', exact: true });
  await expect(editor).toBeVisible();
  // A saved default path opens the extra options, making the editor taller than the stage.
  await expect(editor.getByRole('button', { name: '更多选项' })).toHaveAttribute('aria-expanded', 'true');
  await expect(editor.getByLabel(/^显示名称/)).toBeVisible();

  const scroller = modal.locator('#settings-panel').locator('..');
  const save = editor.getByRole('button', { name: '保存', exact: true });
  const test = editor.getByRole('button', { name: '测试连接', exact: true });
  const inside = async (button: Locator) => {
    const [box, frame] = await Promise.all([button.boundingBox(), scroller.boundingBox()]);
    return Boolean(box && frame && box.y >= frame.y - 0.5 && box.y + box.height <= frame.y + frame.height + 0.5);
  };
  // The editor is taller than the stage here, yet Test and Save sit inside the visible scroller at every scroll position.
  expect(await scroller.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
  for (const position of ['top', 'middle', 'bottom'] as const) {
    await scroller.evaluate((el, position) => {
      const max = el.scrollHeight - el.clientHeight;
      el.scrollTop = position === 'top' ? 0 : position === 'middle' ? max / 2 : max;
    }, position);
    expect(await inside(save), `save visible at ${position}`).toBe(true);
    expect(await inside(test), `test visible at ${position}`).toBe(true);
  }

  // While stuck, the action bar sits flush with the scroller's bottom edge: no fields peek out below it.
  await scroller.evaluate((el) => { el.scrollTop = 0; });
  const footer = save.locator('xpath=..');
  const [footerBox, frame] = await Promise.all([footer.boundingBox(), scroller.boundingBox()]);
  expect(Math.abs(footerBox!.y + footerBox!.height - (frame!.y + frame!.height))).toBeLessThanOrEqual(1);
  expect(await footer.evaluate((el) => getComputedStyle(el).backgroundColor)).not.toBe('rgba(0, 0, 0, 0)');

  // Jumping to the editor lands its top edge below the stage header instead of flush against it.
  await scroller.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await editor.evaluate((el) => el.scrollIntoView({ block: 'start', behavior: 'instant' as ScrollBehavior }));
  const [editorBox, frameBox] = await Promise.all([editor.boundingBox(), scroller.boundingBox()]);
  expect(editorBox!.y - frameBox!.y).toBeGreaterThanOrEqual(8);
});

test('CJK sync lead and guide dialog hints use the available width instead of wrapping at half', async ({ page }) => {
  await install(page, 'light');
  await page.setViewportSize({ width: 1360, height: 900 });
  const modal = await openSettings(page);
  await modal.getByRole('tab', { name: '同步与备份', exact: true }).click();
  const lead = modal.getByText(/在设备之间同步配置/);
  await expect(lead).toBeVisible();
  const leadFit = await lead.evaluate((el) => ({
    width: el.getBoundingClientRect().width,
    parent: el.parentElement!.getBoundingClientRect().width,
    height: el.getBoundingClientRect().height,
    line: parseFloat(getComputedStyle(el).lineHeight),
  }));
  // The lead fills its copy column: no ch cap leaves the second half of the card empty.
  expect(leadFit.width).toBeGreaterThanOrEqual(leadFit.parent - 1);

  // Guide dialog hint (write recovery and other guides) shares the global rule: measure it on a real dialog shell.
  const hint = await page.evaluate(() => {
    const dialog = document.createElement('dialog');
    dialog.className = 'guide-dialog guide-dialog-wide';
    dialog.innerHTML = '<div class="guide-dialog-head"><div><h2>远程写入与恢复</h2><p>先核查每个文件的实际版本，再选择恢复备份。恢复只针对原主机修订；已提交写入不会因取消而撤销。先核查每个文件的实际版本。</p></div><button type="button" class="guide-dialog-close">x</button></div>';
    document.body.append(dialog);
    dialog.showModal();
    const p = dialog.querySelector('p')!;
    const head = dialog.querySelector('.guide-dialog-head')!;
    const close = dialog.querySelector('.guide-dialog-close')!;
    const headStyle = getComputedStyle(head);
    const available = head.getBoundingClientRect().width - parseFloat(headStyle.paddingLeft) - parseFloat(headStyle.paddingRight)
      - close.getBoundingClientRect().width - parseFloat(headStyle.columnGap || '0');
    const result = { width: p.getBoundingClientRect().width, available };
    dialog.close();
    dialog.remove();
    return result;
  });
  expect(hint.width, JSON.stringify(hint)).toBeGreaterThanOrEqual(hint.available * 0.9);
});
