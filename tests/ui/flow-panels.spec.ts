import type { Locator, Page } from '@playwright/test';
import { mock } from '../../scripts/capture-ui-mock.mjs';
import { installFlowFixture } from '../../scripts/capture-flow-fixtures.mjs';
import { installPromptFixtureBridge } from '../../scripts/capture-prompt-fixtures.mjs';
import { openCli } from './cli-switcher';
import { expect, test } from './sharedPage';

// The six flows of R6 share one direct-to-result FlowPanel (no 4-step stepper; wide diff confirmation only on conflict/overwrite). Synthetic IPC only.
const panel = (page: Page) => page.locator('dialog[data-side-panel]');
const step = async (page: Page, name: string) => {
  await expect(panel(page).locator('[data-flow-step]')).toHaveAttribute('data-flow-step', name);
  await expect(panel(page).locator('ol')).toHaveCount(0);
};
const flow = <T>(page: Page, run: (state: any) => T) => page.evaluate(`(${run})(window.__flow)`) as Promise<T>;
const calls = (page: Page, command: string) => page.evaluate(name => (window as any).__flow.log.filter((item: any) => item.command === name).map((item: any) => item.args), command);

test.beforeEach(async ({ page }) => {
  await page.addInitScript(mock as (theme: string) => Promise<void>, 'light');
  await page.addInitScript(installPromptFixtureBridge);
  await page.addInitScript(installFlowFixture);
  // Nothing may open on top of a panel, whichever flow runs.
  await page.addInitScript(() => {
    const state = window as any;
    state.__mostDialogs = 0;
    const show = HTMLDialogElement.prototype.showModal;
    HTMLDialogElement.prototype.showModal = function () { show.call(this); state.__mostDialogs = Math.max(state.__mostDialogs, document.querySelectorAll('dialog[open]').length); };
  });
  await page.goto('/');
});
test.afterEach(async ({ page }) => { expect(await page.evaluate(() => (window as any).__mostDialogs)).toBe(1); });

const nav = (page: Page, name: string) => page.locator('.nav').getByRole('button', { name, exact: true }).click();
async function distill(page: Page, kind: 'prompt' | 'memory' | 'skill') {
  await nav(page, '记录');
  const opener = page.locator('[data-message-id="m2"]').first().locator(`[data-distill-action="${kind}"]`);
  await opener.click();
  await step(page, 'source');
  return opener;
}
async function openSkills(page: Page) {
  await nav(page, '资料库');
  await page.getByRole('tab', { name: 'Skill', exact: true }).click();
}
async function openMcp(page: Page) {
  await nav(page, '工具');
  await openCli(page, 'Codex');
  await page.getByRole('tab', { name: 'MCP', exact: true }).click();
  const opener = page.getByRole('button', { name: '批量探测连接' });
  await expect(opener).toBeEnabled();
  return opener;
}
async function openCopy(page: Page) {
  await nav(page, '工具');
  await openCli(page, 'Codex');
  await page.getByRole('tab', { name: '记忆', exact: true }).click();
  await page.locator('[data-entry-id="release-ritual"]').click();
  const opener = page.locator('[data-memory-copy-cli]');
  await opener.click();
  await step(page, 'source');
  return opener;
}
for (const kind of ['memory', 'skill'] as const) test(`closing an untouched ${kind} draft, and staying after a direct save, return the focus to its button`, async ({ page }) => {
  const opener = await distill(page, kind);
  await expect(panel(page)).toHaveAttribute('data-size', 'medium');
  await page.keyboard.press('Escape');
  await expect(panel(page)).toHaveCount(0);
  await expect(opener).toBeFocused();
  await opener.click();
  await panel(page).locator('[data-distill-save]').click();
  await step(page, 'result');
  await panel(page).getByRole('button', { name: '留在这里' }).click();
  await expect(opener).toBeFocused();
});
/** An edited draft survives Escape and the close button; only the answer inside the panel discards it. */
async function guardsDraft(page: Page, field: Locator, text: string) {
  await field.fill(text);
  await page.keyboard.press('Escape');
  const question = panel(page).locator('[data-flow-leave]');
  await expect(question).toContainText('放弃未保存的内容？');
  await expect(question.getByRole('button', { name: '继续编辑' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(question).toHaveCount(0);
  await expect(field).toHaveValue(text);
  await expect(field).toBeFocused();
  await panel(page).getByRole('button', { name: '取消' }).click();
  await expect(question).toBeVisible();
  await question.getByRole('button', { name: '继续编辑' }).click();
  await expect(field).toHaveValue(text);
}

test('a prompt draft is guarded, saves directly in one step without double-write, and opens in the library', async ({ page }) => {
  const opener = await distill(page, 'prompt');
  await panel(page).getByRole('button', { name: '取消' }).click();
  await expect(panel(page)).toHaveCount(0);
  await expect(opener).toBeFocused();
  await opener.click();
  await guardsDraft(page, panel(page).locator('[data-distill-title]'), '配置继承检查');
  await expect(panel(page)).toHaveAttribute('data-size', 'medium');
  await page.evaluate(() => {
    const api = (window as any).__TAURI_INTERNALS__; const { invoke } = api;
    api.invoke = async (command: string, args: any) => {
      if (command === 'save_prompt') { (window as any).saves = ((window as any).saves ?? 0) + 1; await new Promise(resolve => { (window as any).finishSave = resolve; }); }
      return invoke(command, args);
    };
  });
  await panel(page).locator('[data-distill-save]').dblclick();
  await expect(panel(page).getByRole('button', { name: '关闭' })).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(panel(page)).toBeVisible();
  await page.evaluate(() => (window as any).finishSave());
  await step(page, 'result');
  expect(await page.evaluate(() => (window as any).saves)).toBe(1);
  await panel(page).getByRole('button', { name: '打开提示词' }).click();
  await expect(page.getByRole('tab', { name: '提示词', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('[data-prompt-library] input').filter({ visible: true }).first()).toBeVisible();
  await expect.poll(() => page.locator('[data-prompt-library] input').evaluateAll(nodes => nodes.map(node => (node as HTMLInputElement).value))).toContain('配置继承检查');
});

test('a memory target chosen by hand is asked about before it is lost, one chosen for the user is not', async ({ page }) => {
  await distill(page, 'memory');
  const question = panel(page).locator('[data-flow-leave]');
  const changes = async (change: () => Promise<void>, back: () => Promise<void>) => {
    await change();
    await page.keyboard.press('Escape');
    await expect(question).toBeVisible();
    await question.getByRole('button', { name: '继续编辑' }).click();
    await back();
  };
  const choose = async (label: string, name: string) => {
    await panel(page).getByRole('button', { name: label }).click();
    await page.getByRole('option', { name }).click();
  };
  await changes(() => choose('目标 CLI', 'Claude Code'), () => choose('目标 CLI', 'Codex'));
  await changes(() => choose('作用域', '用户级（全局）'), () => choose('作用域', '项目级'));
  const path = panel(page).locator('input[type="text"]').first();
  const before = await path.inputValue();
  await changes(() => path.fill('/work/elsewhere'), () => path.fill(before));
  await page.keyboard.press('Escape');
  await expect(panel(page)).toHaveCount(0);
});

test('a memory target that vanishes drops its conflict diff confirmation', async ({ page }) => {
  await page.addInitScript(() => {
    const api = (window as any).__TAURI_INTERNALS__;
    const { invoke, transformCallback } = api;
    const handlers = new Map<number, (event: unknown) => void>();
    api.transformCallback = (callback: (event: unknown) => void, once?: boolean) => { const id = transformCallback(callback, once); handlers.set(id, callback); return id; };
    api.invoke = async (command: string, args: any) => {
      if (command === 'plugin:event|listen' && args.event === 'cliora:portable-changed') (window as any).__portableChanged = () => handlers.get(args.handler)!({ event: args.event, id: 1, payload: null });
      return invoke(command, args);
    };
  });
  await page.reload();
  await distill(page, 'memory');
  await panel(page).locator('[data-distill-memory-id]').fill('release-ritual');
  await flow(page, state => { state.memories.codex['release-ritual'] = '# Existing ritual\n'; });
  await panel(page).locator('[data-distill-save]').click();
  await step(page, 'confirm');
  await expect(panel(page)).toHaveAttribute('data-size', 'wide');
  const before = await flow(page, state => state.count('save_memory'));
  await flow(page, state => { delete state.memories.codex; });
  // Settings imported in another window read the catalog again.
  await page.evaluate(() => (window as any).__portableChanged());
  await expect(panel(page).locator('[data-distill-moved]')).toContainText('Claude Code');
  await step(page, 'source');
  await expect(panel(page).locator('[data-distill-confirm-overwrite]')).toHaveCount(0);
  expect(await flow(page, state => state.count('save_memory'))).toBe(before);
});

test('a draft in the records stays while a notification leads elsewhere', async ({ page }) => {
  await distill(page, 'prompt');
  const title = panel(page).locator('[data-distill-title]');
  await title.fill('尚未保存的标题');
  await page.evaluate(() => (document.querySelector('.nav button[aria-label="首页"]') as HTMLButtonElement).click());
  await expect(panel(page)).toBeHidden();
  await nav(page, '记录');
  await expect(title).toHaveValue('尚未保存的标题');
  // Another tab of the same page steps in front of it as well.
  await page.evaluate(() => (document.querySelector('#records-tab-usage, [role="tab"][aria-controls*="usage"]') as HTMLButtonElement).click());
  await expect(panel(page)).toBeHidden();
  await page.getByRole('tab', { name: '会话', exact: true }).click();
  await expect(title).toHaveValue('尚未保存的标题');
  await page.keyboard.press('Escape');
  await panel(page).getByRole('button', { name: '放弃并关闭' }).click();
  await expect(panel(page)).toHaveCount(0);
  await expect(page.locator('[data-reader-more] > summary')).toBeFocused();
});

test('a memory conflict is compared again when it changes, masks both sides, and opens the right entry', async ({ page }) => {
  await distill(page, 'memory');
  await panel(page).locator('[data-distill-memory-id]').fill('release-ritual');
  const body = panel(page).locator('[data-distill-body]');
  await body.fill('# Release ritual\n\nTag before the build.\ntoken: canary-incoming\n');
  // The CLI of the record is the target, so the entry of Codex is what gets replaced.
  await flow(page, state => { state.memories.codex['release-ritual'] = '# Release ritual\n\nTag before the build.\ntoken: canary-current\n'; });
  await panel(page).locator('[data-distill-save]').click();
  await step(page, 'confirm');
  await expect(panel(page)).toHaveAttribute('data-size', 'wide');
  const preview = panel(page).locator('[data-write-preview="replace"]');
  await expect(preview.locator('[data-write-hidden]')).toHaveText('有 1 处被遮盖的内容与现有文件不同，写入后会被替换。这里不显示原值。');
  await expect(preview).toContainText('其余内容相同，只有被遮盖的内容不同');
  expect(await page.locator('body').evaluate(node => node.innerHTML)).not.toMatch(/canary-(?:current|incoming)/);
  await flow(page, state => { state.memories.codex['release-ritual'] = '# Changed elsewhere\n'; });
  await panel(page).locator('[data-distill-confirm-overwrite]').click();
  await expect(preview).toContainText('Changed elsewhere');
  await expect(preview).toContainText('目标内容在确认前又有变化');
  expect(await flow(page, state => state.memories.codex['release-ritual'])).toBe('# Changed elsewhere\n');
  await panel(page).locator('[data-distill-confirm-overwrite]').click();
  await step(page, 'result');
  await expect(panel(page)).toContainText('/Users/dev/.codex/memory/release-ritual.md');
  await panel(page).getByRole('button', { name: '打开记忆' }).click();
  await expect(page.getByRole('tab', { name: '记忆', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('[data-entry-id="release-ritual"]')).toHaveAttribute('aria-current', 'true');
  await expect(page.getByRole('region', { name: '记忆正文' })).toContainText('Tag before the build');
});

test('an empty file at the destination is replaced, not created, and a vanished entry is reported', async ({ page }) => {
  await flow(page, state => { state.memories.codex.blank = ''; });
  await distill(page, 'memory');
  await panel(page).locator('[data-distill-memory-id]').fill('blank');
  await panel(page).locator('[data-distill-save]').click();
  const preview = panel(page).locator('[data-write-preview]');
  await expect(preview).toHaveAttribute('data-write-preview', 'replace');
  await expect(preview).not.toContainText('目标位置没有同名文件');
  await expect(preview.getByRole('region', { name: 'blank' })).toContainText('删除 0 行');
  await panel(page).locator('[data-distill-confirm-overwrite]').click();
  await step(page, 'result');
  expect((await calls(page, 'save_memory')).at(-1).request).toMatchObject({ baseline: '', expectedExists: true });
  await flow(page, state => { delete state.memories.codex.blank; });
  await panel(page).getByRole('button', { name: '打开记忆' }).click();
  await expect(page.getByText('没有找到记忆“blank”。')).toBeVisible();
  await expect(page.locator('[data-entry-id][aria-current="true"]')).toHaveCount(0);
});

test('a Skill draft says what it replaces, asks again after a refusal, and opens in the library', async ({ page }) => {
  await distill(page, 'skill');
  // The preview stays closed for a name that is no directory, and the reason is there.
  await panel(page).locator('[data-distill-skill-name]').fill('Code Review');
  await expect(panel(page).locator('[data-distill-name-invalid]')).toContainText('小写字母');
  await expect(panel(page).locator('[data-distill-save]')).toBeDisabled();
  await guardsDraft(page, panel(page).locator('[data-distill-skill-name]'), 'code-review');
  await expect(panel(page).locator('[data-distill-name-invalid]')).toHaveCount(0);
  await panel(page).locator('[data-distill-save]').click();
  await step(page, 'confirm');
  await expect(panel(page)).toHaveAttribute('data-size', 'wide');
  // Against the text that is there now, with the files that go away by name.
  await expect(panel(page).locator('[data-write-preview="replace"]')).toContainText('Version review-1');
  await expect(panel(page).locator('[data-distill-removed]')).toContainText('覆盖后会删除这 2 个文件');
  await expect(panel(page).locator('[data-distill-removed] li')).toHaveText(['references/checklist.md', 'scripts/run.sh']);
  const confirm = panel(page).locator('[data-distill-confirm]');
  const overwrite = panel(page).getByRole('checkbox');
  await expect(confirm).toBeDisabled();
  await overwrite.check();
  await flow(page, state => { state.packages[0].digest = 'edited-elsewhere'; });
  await confirm.click();
  await expect(panel(page).getByRole('alert')).toContainText('已有同名 Skills 包');
  await expect(overwrite).not.toBeChecked();
  await expect(confirm).toBeDisabled();
  await expect(panel(page).locator('[data-write-preview]')).toContainText('Version edited-elsewhere');
  await overwrite.check();
  await confirm.click();
  await step(page, 'result');
  await panel(page).getByRole('button', { name: '打开 Skill 草稿' }).click();
  await expect(page.locator('[data-skill-id="skill-1"]').locator('button').first()).toBeFocused();
});

test('a memory copy shows its path, the differences and the targets it cannot use', async ({ page }) => {
  const opener = await openCopy(page);
  await expect(panel(page)).toContainText('Grok（只读存储，不能新建）');
  await expect(panel(page).locator('[data-memory-copy-path]')).toHaveText('/Users/dev/.claude_code/memory/release-ritual.md');
  // The first place is chosen for the user; another CLI is a choice of their own.
  await page.keyboard.press('Escape');
  await expect(panel(page)).toHaveCount(0);
  await opener.click();
  await panel(page).getByRole('button', { name: '目标 CLI' }).click();
  await page.getByRole('option', { name: 'Claude Code' }).click();
  await page.keyboard.press('Escape');
  await expect(panel(page).locator('[data-flow-leave]')).toBeVisible();
  await panel(page).getByRole('button', { name: '继续编辑' }).click();
  await guardsDraft(page, panel(page).getByRole('textbox'), 'release-copy');
  await panel(page).getByRole('textbox').fill('release-ritual');
  await panel(page).getByRole('button', { name: '复制写入' }).click();
  await step(page, 'confirm');
  await expect(panel(page)).toHaveAttribute('data-size', 'wide');
  await expect(panel(page).locator('[data-write-preview="replace"]')).toContainText('Tag before the build.');
  expect(await panel(page).evaluate(node => node.innerHTML)).not.toContain('canary-current');
  expect(await calls(page, 'save_memory')).toHaveLength(0);
  await panel(page).getByRole('button', { name: '确认覆盖目标记忆' }).click();
  await step(page, 'result');
  await panel(page).getByRole('button', { name: '完成' }).click();
  await expect(opener).toBeFocused();
  await opener.click();
  await panel(page).getByRole('textbox').fill('release-second');
  await panel(page).getByRole('button', { name: '复制写入' }).click();
  await step(page, 'result');
  await panel(page).getByRole('button', { name: '打开新记忆' }).click();
  await expect(page.locator('[data-entry-id="release-second"]')).toHaveAttribute('aria-current', 'true');
  expect((await calls(page, 'list_all_memories')).at(-1).toolId).toBe('claude_code');
});

async function previewRemote(page: Page) {
  await openSkills(page);
  await page.getByRole('button', { name: '从 GitHub / 公共目录导入', exact: true }).first().click();
  await panel(page).getByPlaceholder(/owner\/repo/).fill('org/skills');
  await panel(page).getByRole('button', { name: '扫描仓库' }).click();
  await panel(page).getByRole('button', { name: '全选' }).click();
  await panel(page).getByRole('button', { name: '预览并导入 (3)' }).click();
  await step(page, 'preview');
}
const importRow = (page: Page, name: string) => panel(page).locator(`[data-skill-import="${name}"]`);

test('a failed remote preview keeps the others, and changed content is refused until it is reviewed again', async ({ page }) => {
  await flow(page, state => { state.fail['preview:api-guide'] = '仓库返回 502'; });
  await previewRemote(page);
  await expect(importRow(page, 'api-guide')).toContainText('仓库返回 502');
  await expect(panel(page).getByRole('button', { name: '确认导入所选 (2)' })).toBeEnabled();
  expect(await flow(page, state => [state.count('preview_github_selection'), state.count('preview_github_skill')])).toEqual([1, 3]);
  await flow(page, state => { delete state.fail['preview:api-guide']; });
  await panel(page).getByRole('button', { name: '重新预览 · api-guide' }).click();
  await expect(importRow(page, 'api-guide')).toContainText('可以导入');
  expect(await flow(page, state => state.count('preview_github_skill'))).toBe(4);
  await panel(page).getByRole('button', { name: '查看差异 · code-review' }).click();
  await expect(importRow(page, 'code-review')).toContainText('Version review-2');
  await expect(importRow(page, 'code-review')).toContainText('cccccccccccccccc');
  // One changes after its preview: it is refused, and the new content never replaces the approved one.
  await flow(page, state => { state.remote['table-tools'] = 'table-2'; });
  await panel(page).getByRole('button', { name: '确认导入所选 (3)' }).click();
  await step(page, 'result');
  await expect(panel(page)).toContainText('已导入 2 项，未导入 1 项');
  await expect(importRow(page, 'table-tools')).toContainText('预览后变化');
  await panel(page).getByRole('button', { name: '重试导入 · table-tools' }).click();
  await expect(importRow(page, 'table-tools')).toContainText('预览后变化');
  expect((await calls(page, 'import_github_skill')).map((item: any) => [item.subpath, item.expectedNew])).toEqual([['skills/table-tools', 'table-1']]);
  await panel(page).getByRole('button', { name: '重新预览 · table-tools' }).click();
  await step(page, 'preview');
  await expect(importRow(page, 'table-tools')).toContainText('内容与上一次预览不同');
  await panel(page).getByRole('button', { name: '确认导入到资料库', exact: true }).click();
  await expect(panel(page)).toContainText('已导入 3 项，未导入 0 项');
  expect((await calls(page, 'import_github_selection'))).toHaveLength(1);
  await panel(page).getByRole('button', { name: '打开 · table-tools' }).click();
  await expect(page.locator('[data-skill-id="added-table-tools"]').locator('button').first()).toBeFocused();
});

test('stopping the single previews keeps what was read, and closing returns the focus', async ({ page }) => {
  await flow(page, state => { state.fail.preview_github_selection = '整批读取失败'; state.hold.preview_github_skill = true; });
  await previewRemote(page);
  await expect.poll(() => flow(page, state => state.waiting('preview_github_skill'))).toBe(1);
  await panel(page).getByRole('button', { name: '停止', exact: true }).click();
  await flow(page, state => { state.hold = {}; state.release(); });
  await expect(panel(page).getByRole('button', { name: '确认导入到资料库', exact: true })).toBeEnabled();
  expect(await flow(page, state => state.count('preview_github_skill'))).toBe(1);
  await expect(importRow(page, 'table-tools')).toContainText('未读取');
  await page.keyboard.press('Escape');
  await expect(panel(page)).toHaveCount(0);
  await expect(page.getByRole('button', { name: '从 GitHub / 公共目录导入', exact: true }).first()).toBeFocused();
});

test('the one download of a whole selection can be stopped, and its late answer changes nothing', async ({ page }) => {
  await flow(page, state => { state.hold.preview_github_selection = true; });
  await previewRemote(page);
  await expect.poll(() => flow(page, state => state.waiting('preview_github_selection'))).toBe(1);
  await panel(page).getByRole('button', { name: '停止', exact: true }).click();
  await expect(importRow(page, 'code-review')).toContainText('未读取');
  await flow(page, state => { state.hold = {}; state.release(); });
  await panel(page).getByRole('button', { name: '重新预览 · api-guide' }).click();
  await expect(importRow(page, 'api-guide')).toContainText('可以导入');
  await expect(importRow(page, 'code-review')).toContainText('未读取');
  expect(await flow(page, state => state.count('preview_github_skill'))).toBe(1);
});

test('a panel that stepped aside with its page returns the focus to its first opener', async ({ page }) => {
  await openSkills(page);
  const opener = page.getByRole('button', { name: '从 GitHub / 公共目录导入', exact: true }).first();
  await opener.click();
  await step(page, 'source');
  await page.evaluate(() => (document.querySelector('.nav button[aria-label="记录"]') as HTMLButtonElement).click());
  await expect(panel(page)).toBeHidden();
  await nav(page, '资料库');
  await step(page, 'source');
  // The change of the page gives its title the focus one frame later.
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  await page.keyboard.press('Escape');
  await expect(panel(page)).toHaveCount(0);
  await expect(opener).toBeFocused();
});

test('update checks run one at a time, stop, retry, and apply only a reviewed difference', async ({ page }) => {
  await flow(page, state => { state.hold.check_skill_updates = true; });
  await openSkills(page);
  const opener = page.getByRole('button', { name: '检查上游更新' });
  await opener.click();
  const row = (name: string) => panel(page).locator(`[data-skill-update="${name}"]`);
  await expect.poll(() => flow(page, state => state.waiting('check_skill_updates'))).toBe(1);
  await expect(panel(page)).toContainText('正在处理：code-review');
  await panel(page).getByRole('button', { name: '停止', exact: true }).click();
  await flow(page, state => { state.hold = {}; state.release(); });
  await expect(row('code-review')).toContainText('有上游更新');
  await expect(row('pdf-tools')).toContainText('未检查');
  expect(await flow(page, state => state.count('check_skill_updates'))).toBe(1);
  await panel(page).getByRole('button', { name: '重新检查 · pdf-tools' }).click();
  await expect(row('pdf-tools')).toContainText('上游仓库暂时无法访问');
  expect(await calls(page, 'apply_skill_update')).toHaveLength(0);
  await panel(page).getByRole('button', { name: '查看差异 · code-review' }).click();
  await step(page, 'preview');
  await expect(panel(page)).toContainText('Version review-2');
  await flow(page, state => { state.upstream['skill-1'] = 'review-3'; });
  await panel(page).getByRole('button', { name: '确认更新' }).click();
  await expect(panel(page).getByRole('alert')).toContainText('预览后变化');
  await panel(page).getByRole('button', { name: '重新检查' }).click();
  await expect(panel(page)).toContainText('Version review-3');
  await panel(page).getByRole('button', { name: '确认更新' }).click();
  await step(page, 'result');
  await expect(row('code-review')).toContainText('已更新');
  await panel(page).getByRole('button', { name: '完成' }).click();
  await expect(opener).toBeFocused();
});

test('a probe starts directly from the source list, reports each result and retries one', async ({ page }) => {
  await flow(page, state => { state.fail['probe:issues'] = '连接被拒绝'; });
  const opener = await openMcp(page);
  await opener.click();
  await step(page, 'source');
  await expect(panel(page)).toContainText('已选 2 / 3');
  await expect(panel(page)).toContainText('探测会启动所选配置中的本机程序，或连接所选的远端地址');
  await expect(panel(page)).toContainText('https://mcp.example.test/issues');
  expect(await calls(page, 'probe_mcp_server')).toHaveLength(0);
  await panel(page).getByRole('button', { name: '开始探测 (2)' }).click();
  await step(page, 'result');
  await expect(panel(page)).toContainText('正常 1 项，失败 1 项，未测 0 项');
  const issues = panel(page).locator('[data-mcp-probe-row="issues"]');
  await expect(issues).toContainText('连接被拒绝');
  await flow(page, state => { state.fail = {}; });
  await issues.getByRole('button', { name: '重新探测 · issues' }).click();
  await expect(panel(page)).toContainText('正常 2 项，失败 0 项，未测 0 项');
  expect((await calls(page, 'probe_mcp_server')).map((item: any) => item.target.name)).toEqual(['docs', 'issues', 'issues']);
  await panel(page).getByRole('button', { name: '完成' }).click();
  await expect(opener).toBeFocused();
});

test('a probe closed while running stops, and reopening shows the same queue until it ends', async ({ page }) => {
  await flow(page, state => { state.hold.probe_mcp_server = true; });
  const opener = await openMcp(page);
  await opener.click();
  await panel(page).getByRole('button', { name: '全选' }).click();
  await panel(page).getByRole('button', { name: '开始探测 (3)' }).click();
  await expect.poll(() => flow(page, state => state.waiting('probe_mcp_server'))).toBe(2);
  await panel(page).locator('footer').getByRole('button', { name: '关闭' }).click();
  await expect(panel(page)).toHaveCount(0);
  await opener.click();
  await expect(panel(page)).toContainText('已停止后续项目');
  await expect(panel(page).getByRole('button', { name: /开始探测|重新选择/ })).toHaveCount(0);
  await flow(page, state => { state.hold = {}; state.release(); });
  await expect(panel(page)).toContainText('正常 2 项，失败 0 项，未测 1 项');
  expect(await flow(page, state => state.count('probe_mcp_server'))).toBe(2);
});

test('a result that arrives after the entries were read again is dropped, with the panel closed or open', async ({ page }) => {
  await flow(page, state => { state.hold.probe_mcp_server = true; });
  const opener = await openMcp(page);
  await opener.click();
  await panel(page).getByRole('button', { name: '开始探测 (2)' }).click();
  await expect.poll(() => flow(page, state => state.waiting('probe_mcp_server'))).toBe(2);
  await panel(page).locator('footer').getByRole('button', { name: '关闭' }).click();
  const reads = await flow(page, state => state.count('list_native_mcp'));
  await flow(page, state => { state.mcp[0].args = ['-y', 'docs-server@2']; });
  await page.getByRole('button', { name: '重新扫描' }).click();
  await expect.poll(() => flow(page, state => state.count('list_native_mcp'))).toBeGreaterThan(reads);
  await opener.click();
  await flow(page, state => { state.hold = {}; state.release(); });
  await expect(panel(page).locator('[data-mcp-probe-row="docs"]')).toContainText('配置已变化，结果已作废');
  await expect(panel(page)).toContainText('正常 0 项，失败 0 项，未测 2 项');
  await panel(page).getByRole('button', { name: '完成' }).click();
  await page.getByText('docs', { exact: true }).first().click();
  await expect(page.getByText('docs_lookup')).toHaveCount(0);
  await expect(page.getByRole('region', { name: '运行时连接探测' })).toHaveCount(0);
});

test('a result that ends behind a closed panel still reaches its unchanged entry', async ({ page }) => {
  await flow(page, state => { state.hold.probe_mcp_server = true; });
  const opener = await openMcp(page);
  await opener.click();
  await panel(page).getByRole('button', { name: '开始探测 (2)' }).click();
  await expect.poll(() => flow(page, state => state.waiting('probe_mcp_server'))).toBe(2);
  await panel(page).locator('footer').getByRole('button', { name: '关闭' }).click();
  await expect(opener).toBeFocused();
  await flow(page, state => { state.hold = {}; state.release(); });
  await page.getByText('docs', { exact: true }).first().click();
  await expect(page.getByRole('region', { name: '运行时连接探测' })).toContainText('1 个工具');
  // The next visit starts over instead of showing the queue that ended meanwhile.
  await page.getByRole('button', { name: '批量探测连接' }).click();
  await step(page, 'source');
  await expect(panel(page)).toContainText('已选 2 / 3');
});

test('a remote host says that probing is not available there and starts nothing', async ({ page }) => {
  await page.addInitScript(() => {
    const remote = { id: 'flow-host', name: '演示主机', host: 'fixture.invalid', port: 22, user: 'dev', authMethod: 'key', enabled: true, createdAt: 1, updatedAt: 1 };
    localStorage.setItem('cliora:remote-target', remote.id);
    const api = (window as any).__TAURI_INTERNALS__; const { invoke } = api;
    api.invoke = async (command: string, args: any) => {
      if (command === 'get_bootstrap') { const value = await invoke(command, args); return { ...value, preferences: { ...value.preferences, remote_ssh_enabled: true } }; }
      if (command === 'list_remote_targets') return [remote];
      if (command === 'probe_remote_clis') return (args.toolIds ?? []).map((toolId: string) => ({ targetId: remote.id, toolId, executable: toolId, installed: true, version: '1.0.0', detail: null }));
      if (command === 'probe_remote_cli') return { targetId: remote.id, toolId: args.toolId, executable: args.toolId, installed: true, version: '1.0.0', detail: null };
      if (command === 'get_remote_tool_store') return { profiles: [], common: null, currentFiles: {} };
      if (command === 'get_remote_resource_store') return args.kind === 'mcp' ? { entries: (window as any).__flow.mcp, definitions: [], issues: [] } : {};
      return invoke(command, args);
    };
  });
  await page.reload();
  const opener = await openMcp(page);
  await opener.click();
  await expect(panel(page)).toContainText('远程主机暂不支持直接运行本机探活');
  await expect(panel(page)).toContainText('请在本机的 MCP 列表中探测');
  await expect(panel(page).getByRole('button', { name: /开始探测|查看将执行的内容/ })).toHaveCount(0);
  await panel(page).locator('footer').getByRole('button', { name: '关闭' }).click();
  await expect(opener).toBeFocused();
  expect(await calls(page, 'probe_mcp_server')).toHaveLength(0);
});
