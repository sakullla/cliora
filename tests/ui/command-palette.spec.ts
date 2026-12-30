import type { Page } from '@playwright/test';
import { expect, test } from './sharedPage';
import { installAcpMock, openWorkbench, snapshot } from './acpMock';

async function openPalette(page: Page, promptState: 'ready' | 'slow' | 'unavailable' | 'many') {
  await page.setViewportSize({ width: 720, height: 480 });
  await page.addInitScript(() => localStorage.setItem('cliora:interface-density', 'relaxed'));
  await installAcpMock(page, { conversations: [
    snapshot({ id: 'a1', info: { title: '修订快速前往', updatedAt: null, usage: null } }),
    snapshot({ id: 'a2', state: 'running', info: { title: '生成界面预览', updatedAt: null, usage: null } }),
  ] });
  await openWorkbench(page);
  await page.evaluate(mode => {
    const bridge = (window as any).__TAURI_INTERNALS__;
    const invoke = bridge.invoke;
    let recovered = false;
    bridge.invoke = async (command: string, args: Record<string, unknown>) => {
      if (command === 'list_history_sessions') return [];
      if (command === 'list_library_titles') {
        const { kind } = args;
        if (kind === 'prompt') {
          if (mode === 'slow') await new Promise(resolve => { (window as any).releasePromptTitles = () => resolve(null); });
          if (mode === 'unavailable' && !recovered) {
            recovered = true;
            throw new Error('synthetic library read failure');
          }
        }
        return Array.from({ length: mode === 'many' ? 600 : 8 }, (_, index) => ({
          id: `${kind}-${index}`, kind, category: '界面', title: `${kind === 'prompt' ? '整理文档' : '命名规范'} ${index}`,
        }));
      }
      return invoke(command, args);
    };
  }, promptState);
  await page.keyboard.press('Control+k');
  const dialog = page.locator('[data-command-palette]');
  await expect(dialog.getByRole('combobox')).toBeFocused();
  return dialog;
}

test('keyboard selection follows the same command as slow sources arrive and the footer always fits', async ({ page }) => {
  const dialog = await openPalette(page, 'slow');
  const field = dialog.getByRole('combobox');
  await dialog.locator('[data-command-palette-filter="library"]').click();
  await expect(dialog.locator('[data-command-id="library-rule-7"]')).toHaveCount(1);
  await field.press('ArrowDown');
  const selection = dialog.getByRole('option', { selected: true });
  await expect(selection).toHaveAttribute('data-command-id', 'library-rule-1');
  await page.evaluate(() => (window as any).releasePromptTitles());
  await expect(dialog.locator('[data-command-id="library-prompt-0"]')).toHaveCount(1);
  await expect(selection).toHaveAttribute('data-command-id', 'library-rule-1');
  await expect(selection).toBeInViewport({ ratio: 1 });
  await expect(field).toHaveAttribute('aria-activedescendant', await selection.getAttribute('id') as string);
  await expect(dialog.locator('.command-foot')).toBeInViewport({ ratio: 1 });
  await expect(dialog.locator('.command-source-notice')).toHaveCount(0);
  await field.press('End');
  await expect(selection).toHaveAttribute('data-command-id', 'library-section-skill');
  await expect(selection).toBeInViewport({ ratio: 1 });
  await field.press('Home');
  await expect(selection).toHaveAttribute('data-command-id', 'library-prompt-0');
  await expect(dialog.locator('.command-group').first()).toBeInViewport({ ratio: 1 });
});

test('a failed library section leaves the other titles usable, and retry does not duplicate them', async ({ page }) => {
  const dialog = await openPalette(page, 'unavailable');
  const notice = dialog.locator('.command-source-notice');
  const rules = dialog.locator('[data-command-id^="library-rule-"]');
  await expect(notice).toBeVisible();
  await dialog.locator('[data-command-palette-filter="library"]').click();
  await expect(rules).toHaveCount(8);
  await expect(dialog.locator('.command-foot')).toBeInViewport({ ratio: 1 });
  await expect(dialog.getByRole('option', { name: /整理文档/ })).toHaveCount(0);
  await notice.getByRole('button').click();
  await expect(notice).toHaveCount(0);
  await expect(dialog.getByRole('combobox')).toBeFocused();
  await expect(dialog.getByRole('option', { name: /整理文档/ })).toHaveCount(8);
  await expect(rules).toHaveCount(8);
});

test('category recovery preserves the query and composition does not choose a command', async ({ page }) => {
  const dialog = await openPalette(page, 'ready');
  const field = dialog.getByRole('combobox');
  await dialog.locator('[data-command-palette-filter="sessions"]').click();
  const running = dialog.locator('[data-command-id="session:a2"]');
  await expect(running).toContainText('生成界面预览');
  await expect(running.locator('.command-badge')).toHaveAttribute('data-tone', 'success');
  await expect(dialog.locator('[data-command-id="session:a1"] .command-badge')).toHaveCount(0);
  const selected = await field.getAttribute('aria-activedescendant');
  for (const key of ['ArrowDown', 'Enter', 'End']) {
    await field.dispatchEvent('keydown', { key, code: key, isComposing: true, bubbles: true, cancelable: true });
    await expect(field).toHaveAttribute('aria-activedescendant', selected as string);
  }
  await field.fill('命名规范 7');
  await dialog.getByRole('button', { name: /查看全部分类/ }).click();
  await expect(field).toHaveValue('命名规范 7');
  await expect(field).toBeFocused();
  await expect(dialog.getByRole('option', { selected: true })).toHaveAttribute('data-command-id', 'library-rule-7');
  await expect(dialog.locator('.command-label mark')).toHaveText(['命名规范', '7']);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
});

test('a large library renders the visible results and keeps the active option mounted across scrolls', async ({ page }) => {
  const dialog = await openPalette(page, 'many');
  const field = dialog.getByRole('combobox');
  await dialog.locator('[data-command-palette-filter="library"]').click();
  const results = dialog.getByRole('listbox');
  const selected = results.getByRole('option', { selected: true });
  await expect(selected).toHaveAttribute('aria-setsize', '1202');
  await expect.poll(() => results.getByRole('option').count()).toBeLessThan(45);
  await results.evaluate(node => { node.scrollTop = node.scrollHeight; });
  await expect(results.locator('[data-command-id="library-section-skill"]')).toBeInViewport();
  await expect(selected).toHaveAttribute('data-command-id', 'library-prompt-0');
  await field.press('End');
  await expect(selected).toHaveAttribute('aria-posinset', '1202');
  await expect(selected).toBeInViewport({ ratio: 1 });
  await field.fill('命名规范');
  await expect(selected).toHaveAttribute('aria-setsize', '600');
  await expect(selected).toHaveAttribute('data-command-id', 'library-rule-0');
  await expect(selected).toBeInViewport({ ratio: 1 });
  await field.press('End');
  await expect(selected).toHaveAttribute('data-command-id', 'library-rule-599');
  await expect(selected).toBeInViewport({ ratio: 1 });
  await field.fill('命名规范 523');
  await expect(selected).toHaveAttribute('data-command-id', 'library-rule-523');
  await expect(selected).toBeInViewport({ ratio: 1 });
});
