import type { Page } from '@playwright/test';
import { homeData, installHomeFixtures } from '../../scripts/capture-home-fixtures.mjs';
import { expect, test } from './sharedPage';

const NAMES: Record<string, string> = { claude_code: 'Claude Code', codex: 'Codex', pi: 'Pi' };
const shared = (id: string, severity: string, title: string, detail: string, actions: unknown[] = []) => ({ id, category: id.startsWith('config') ? 'configuration' : 'environment', severity, title, detail, toolId: null, toolName: null, actions });
const own = (toolId: string, id: string, category: string, severity: string, title: string, detail: string, actions: unknown[] = []) => ({ id, category, severity, title, detail, toolId, toolName: NAMES[toolId], actions });
const PATH_OK = shared('env:path', 'ok', 'PATH 环境变量有效', '共 12 个目录');
const PENDING = shared('config:pending-transactions', 'error', '存在 1 个未完成的配置事务', '写入中断', [{ kind: 'open_recovery', label: '前往写入恢复' }]);
const installed = (toolId: string) => own(toolId, `install:${toolId}`, 'installation', 'ok', `${NAMES[toolId]} 已安装`, '/opt/homebrew/bin');
const conflict = own('codex', 'config-conflict:codex', 'configuration', 'warning', 'Codex 原生配置存在外部修改冲突', 'config.toml 被外部修改', [
  { kind: 'open_config', label: '前往配置' }, { kind: 'copy_command', label: '复制命令', command: 'codex --version' },
]);
const dependency = own('claude_code', 'dep:claude_code:Git Bash', 'installation', 'warning', '缺失必要依赖 Git Bash', '未找到 bash.exe', [{ kind: 'open_url', label: '安装说明', url: 'https://example.test/git' }]);

type Setup = { tools?: string[]; reports?: Record<string, unknown[]>; remote?: boolean; language?: string; hold?: boolean };
/** `__doctor` answers each check by its CLI, can hold it, fail it, and counts what was asked. */
async function install(page: Page, { tools = ['claude_code', 'codex', 'pi'], reports = {}, remote = false, language = '', hold = false }: Setup = {}) {
  await page.addInitScript(installHomeFixtures as (options: unknown) => void, { tools, remote, data: homeData({ business: false, directories: 1 }), storage: language ? { 'cliora:language': language } : {} });
  await page.addInitScript(({ reports, hold }) => {
    const host = window as any;
    const { invoke } = host.__TAURI_INTERNALS__;
    const state = host.__doctor = { reports, hold, fail: [] as string[], asked: [] as string[], waiting: [] as (() => void)[], recover: [] as unknown[], recovered: 0 };
    host.__TAURI_INTERNALS__.invoke = async (command: string, args: any) => {
      if (command === 'run_doctor') {
        const id = args.toolId ?? '';
        state.asked.push(id);
        const items = structuredClone(state.reports[id] ?? []);
        if (state.hold) await new Promise<void>(resolve => state.waiting.push(resolve));
        if (state.fail.includes(id)) throw { message: '探测超时' };
        const changed = items.some((item: any) => item.id.startsWith('config-conflict'));
        const toolFiles = id ? [{ toolId: id, appliedFileState: changed ? 'changed' : 'unchanged', nativeFiles: [{ role: 'settings', path: `/Users/demouser/accounts/${id}/settings.json` }] }] : [];
        return { scopeToolId: args.toolId, summary: {}, items, toolFiles };
      }
      if (command === 'probe_remote_cli') return (await invoke('probe_remote_clis', { toolIds: [args.toolId] }))[0];
      if (command === 'recover_native_transactions') {
        state.recovered++;
        const answer = state.recover.shift();
        if (answer instanceof Object && 'message' in answer) throw answer;
        return answer;
      }
      return invoke(command, args);
    };
  }, { reports, hold });
}
const doctor = (page: Page, change: string) => page.evaluate((code) => { new Function('d', code)((window as any).__doctor); }, change);
const asked = (page: Page) => page.evaluate(() => (window as any).__doctor.asked);
const release = (page: Page) => page.evaluate(() => (window as any).__doctor.waiting.shift()());
const commands = (page: Page) => page.evaluate(() => (window as any).__homeCalls.map((call: any) => call.command));
const view = (page: Page) => page.locator('[data-diagnostics]');
const group = (page: Page, id: string) => view(page).locator(`[data-doctor-group="${id}"]`);
const progress = (page: Page) => view(page).locator('[data-doctor-progress]');

async function openTools(page: Page, name = '工具') {
  await page.goto('/');
  await page.getByRole('navigation').getByRole('button', { name, exact: true }).click();
}
async function openView(page: Page) {
  await openTools(page);
  await page.locator('[data-tool-diagnostics]').click();
  await expect(view(page)).toBeVisible();
}
async function fromPalette(page: Page, text: string) {
  await page.keyboard.press('ControlOrMeta+k');
  await page.keyboard.type(text);
  await page.keyboard.press('Enter');
}
const base = { claude_code: [PATH_OK, installed('claude_code')], codex: [PATH_OK, installed('codex')], pi: [PATH_OK, installed('pi')] };

test('one conflict and one missing dependency lead, with their effect and one fix each; the rest is one line', async ({ page }) => {
  await install(page, { reports: { ...base, claude_code: [...base.claude_code, dependency], codex: [...base.codex, conflict] } });
  await openView(page);
  await expect(progress(page)).toHaveAttribute('data-doctor-progress', 'done');
  await expect(view(page)).not.toContainText('逐个检查这台电脑上已启用的');
  await expect(view(page).locator('[data-facts-toggle="codex"]')).toHaveAttribute('aria-expanded', 'false');
  expect(await asked(page)).toEqual(['claude_code', 'codex', 'pi']);
  const fix = group(page, 'fix');
  await expect(fix.locator('[data-finding]')).toHaveCount(2);
  await expect(group(page, 'review')).toHaveCount(0);
  const missing = fix.locator('[data-finding*="dep:claude_code"]');
  await expect(missing).toContainText('Claude Code 缺少可用的 Git Bash');
  await expect(missing).toContainText('部分功能会失败');
  await expect(missing.locator('[data-variant="secondary"]')).toHaveText('打开安装与更新');
  await expect(missing.getByRole('button', { name: '查看说明' })).toBeVisible();
  const changed = fix.locator('[data-finding*="config-conflict"]');
  await expect(changed).toContainText('Codex 的配置在 Cliora 之外被修改');
  await expect(changed.locator('[data-variant="secondary"]')).toHaveCount(1);
  await expect(changed.getByRole('button', { name: '复制命令' })).toBeVisible();
  await changed.getByText('详细信息').click();
  await expect(changed).toContainText('config.toml 被外部修改');
  // The shared check counts once beside the three installations.
  const ok = group(page, 'ok').getByRole('button', { name: '4 项正常' });
  await expect(ok).toHaveAttribute('aria-expanded', 'false');
  await expect(group(page, 'ok').locator('[data-finding]')).toHaveCount(0);
  await ok.click();
  await expect(group(page, 'ok').locator('[data-finding]')).toHaveCount(4);
  // Reading the facts of a CLI uses the short read, which never restores a write.
  await view(page).locator('[data-facts-toggle="codex"]').click();
  await expect(view(page).locator('[data-tool-facts="codex"]')).toContainText('/opt/homebrew/bin/codex');
  await expect(view(page).locator('[data-tool-facts="codex"]')).toContainText('日常开发');
  const reads = await page.evaluate(() => (window as any).__homeCalls.filter((call: any) => call.command === 'get_registered_tool_workspace' && call.args.toolId === 'codex').map((call: any) => call.args));
  expect(reads.at(-1).summaryOnly ?? reads.at(-1).summary).toBe(true);
  expect((await commands(page)).filter((name: string) => /^(apply|save|set|recover|install|upgrade|delete|write)_/.test(name) && !/^set_(language|theme)|^save_workbench_/.test(name))).toEqual([]);
  // The fix of another CLI opens that CLI.
  await changed.locator('[data-fix="config"]').click();
  await expect(view(page)).toHaveCount(0);
  await expect(page.locator('[data-profile-id="daily"]')).toBeVisible();
  await expect(page.locator('[data-tools-page]').getByRole('tab', { name: '配置', exact: true })).toHaveAttribute('aria-selected', 'true');
});

test('stopping keeps the answers, names what was not checked and can go on', async ({ page }) => {
  await install(page, { reports: base, hold: true });
  await openView(page);
  await expect(progress(page)).toContainText('第 1 个，共 3 个 · 正在检查 Claude Code');
  await release(page);
  await expect(progress(page)).toContainText('第 2 个，共 3 个 · 正在检查 Codex');
  await view(page).getByRole('button', { name: '停止', exact: true }).click();
  await expect(progress(page)).toContainText('这一项结束后停止');
  await release(page);
  await expect(view(page).locator('[data-doctor-unchecked]')).toContainText('还没有检查：Pi');
  expect(await asked(page)).toEqual(['claude_code', 'codex']);
  await expect(group(page, 'ok')).toContainText('3 项正常');
  await expect(view(page).getByText('没有发现问题')).toHaveCount(0);
  await doctor(page, 'd.hold = false');
  await view(page).getByRole('button', { name: '继续检查' }).click();
  await expect(view(page).getByText('没有发现问题')).toBeVisible();
  expect(await asked(page)).toEqual(['claude_code', 'codex', 'pi']);
});

test('a CLI that fails stands apart, does not stop the others and is retried alone', async ({ page }) => {
  await install(page, { reports: { ...base, pi: [...base.pi, own('pi', 'config-conflict:pi', 'configuration', 'warning', 'x', 'y')] } });
  await page.addInitScript(() => { (window as any).__doctor.fail = ['codex']; });
  await openView(page);
  const failed = view(page).locator('[data-doctor-failed]');
  await expect(failed).toHaveCount(1);
  await expect(failed).toContainText('没能检查 Codex');
  await expect(failed).toContainText('探测超时');
  await expect(group(page, 'fix')).toContainText('Pi 的配置在 Cliora 之外被修改');
  await doctor(page, 'd.fail = []');
  await failed.getByRole('button', { name: '重试' }).click();
  await expect(failed).toHaveCount(0);
  await expect(group(page, 'fix')).toContainText('Pi 的配置');
  expect(await asked(page)).toEqual(['claude_code', 'codex', 'pi', 'codex']);
});

test('leaving stops the round, and its late answer does not reach the next one', async ({ page }) => {
  await install(page, { reports: { ...base, claude_code: [conflict] }, hold: true });
  await openView(page);
  await expect(progress(page)).toContainText('Claude Code');
  await view(page).locator('[data-diagnostics-back]').click();
  await expect(view(page)).toHaveCount(0);
  await expect(page.locator('[data-tool-diagnostics]')).toBeFocused();
  await doctor(page, 'd.reports = { claude_code: [], codex: [], pi: [] }');
  await page.locator('[data-tool-diagnostics]').click();
  await expect.poll(() => asked(page)).toEqual(['claude_code', 'claude_code']);
  // The first round answers now; it was asked before the reports changed.
  await release(page);
  await doctor(page, 'd.hold = false; d.waiting.shift()()');
  await expect(view(page).getByText('没有发现问题')).toBeVisible();
  await expect(group(page, 'fix')).toHaveCount(0);
  expect(await asked(page)).toEqual(['claude_code', 'claude_code', 'codex', 'pi']);
});

test('different answers under one shared id keep the more severe one and show both', async ({ page }) => {
  await install(page, { reports: {
    claude_code: [shared('env:toolchain', 'ok', '基础工具链可用', 'git node npm')],
    codex: [shared('env:toolchain', 'warning', '基础工具链缺失', '未找到 npm')],
    pi: [shared('env:toolchain', 'warning', '基础工具链缺失', '未找到 npm')],
  } });
  await openView(page);
  const item = group(page, 'review').locator('[data-finding]');
  await expect(item).toHaveCount(1);
  await expect(item).toContainText('缺少常用命令');
  // An answer without a page to open still says what to do.
  await expect(item).toContainText('请从它的官网安装');
  await expect(item.locator('[data-fix]')).toHaveCount(0);
  await item.locator('summary').click();
  await expect(item).toContainText('未找到 npm');
  await expect(item).toContainText('git node npm');
  await expect(group(page, 'ok')).toHaveCount(0);
});

test('without an enabled CLI the command palette still opens it and it says what to do next', async ({ page }) => {
  await install(page, { tools: [], reports: { '': [PATH_OK] } });
  await page.goto('/');
  await expect(page.locator('[data-setup-cli]')).toBeVisible();
  await fromPalette(page, '环境诊断');
  await expect(view(page)).toContainText('还没有启用 CLI');
  await expect(group(page, 'ok')).toContainText('1 项正常');
  expect(await asked(page)).toEqual(['']);
  await view(page).getByRole('button', { name: '选择 CLI' }).click();
  await expect(page.getByRole('dialog', { name: '设置' }).locator('#settings-managed')).toBeVisible();
  await page.keyboard.press('Escape');
  await view(page).locator('[data-diagnostics-back]').click();
  await expect(page.locator('[data-setup-cli]')).toBeVisible();
});

test('opened with the command palette from another page, going back returns there and to the focus', async ({ page }) => {
  await install(page, { reports: base });
  await page.goto('/');
  await page.getByRole('navigation').getByRole('button', { name: '记录', exact: true }).click();
  const field = page.locator('.records-shell').getByRole('textbox').first();
  // The page takes the focus for its heading when it opens.
  await expect(page.locator('.records-shell').getByRole('heading', { level: 1 })).toBeFocused();
  await field.focus();
  await fromPalette(page, '环境诊断');
  await expect(view(page).getByText('没有发现问题')).toBeVisible();
  await expect(view(page).getByRole('heading', { level: 1 })).toBeFocused();
  await view(page).locator('[data-diagnostics-back]').click();
  await expect(field).toBeFocused();
  await expect(page.locator('[data-tools-page]')).toBeHidden();
});

test('a remote host is not checked, and nothing of this computer stands in for it', async ({ page }) => {
  await install(page, { remote: true, reports: { ...base, codex: [conflict] } });
  await openTools(page);
  await page.locator('[data-tool-diagnostics]').click();
  await expect(view(page)).toContainText('远程主机暂不支持环境诊断');
  await expect(view(page)).toContainText('构建机-07');
  await view(page).locator('[data-facts-toggle="codex"]').click();
  await expect(view(page).locator('[data-tool-facts="codex"]')).toContainText('0.180.0');
  expect(await asked(page)).toEqual([]);
  await expect(view(page).locator('[data-finding]')).toHaveCount(0);
});

test('titles, effects and buttons follow the English interface, also for an unknown check', async ({ page }) => {
  const odd = own('pi', 'quantum:pi', 'quantum', 'error', '未知问题', '原文', [{ kind: 'teleport', label: '传送' }]);
  await install(page, { language: 'en', reports: { ...base, claude_code: [PATH_OK, dependency, PENDING], codex: [conflict], pi: [odd] } });
  await openTools(page, 'Tools');
  await page.locator('[data-tool-diagnostics]').click();
  await expect(progress(page)).toHaveAttribute('data-doctor-progress', 'done');
  await expect(group(page, 'fix').locator('[data-finding]')).toHaveCount(4);
  await expect(view(page).locator('[data-finding*="quantum"]')).toContainText('Pi · Other check: a problem was found');
  await expect(view(page).locator('[data-finding*="quantum"] [data-fix="config"]')).toHaveText('Open configuration');
  await group(page, 'ok').getByRole('button').click();
  // Everything but the message of the backend, which stays closed.
  expect(await view(page).evaluate(node => (node as HTMLElement).innerText)).not.toMatch(/[\u4e00-\u9fff]/);
});

test('unfinished writes are restored only when it is pressed, and only an empty answer counts as restored', async ({ page }) => {
  await install(page, { reports: { ...base, claude_code: [PENDING, installed('claude_code')], codex: [installed('codex')], pi: [installed('pi')] } });
  await openView(page);
  const item = group(page, 'fix').locator('[data-finding="config:pending-transactions"]');
  await item.locator('[data-fix="recovery"]').click();
  const recovery = view(page).locator('[data-local-recovery]');
  await expect(view(page).getByRole('heading', { level: 1, name: '写入恢复' })).toBeFocused();
  await expect(recovery).toContainText('恢复会把这些写入涉及的文件改回写入前的内容');
  await expect(recovery).toContainText('远程主机的写入恢复在远程主机设置中');
  const restore = recovery.getByRole('button');
  await expect(restore).toHaveText('恢复到写入前');
  const recovered = () => page.evaluate(() => (window as any).__doctor.recovered);
  expect(await recovered()).toBe(0);
  await doctor(page, "d.recover = [{ message: '数据库被占用' }, ['tx-1', 'tx-2'], []]");
  await restore.click();
  await expect(recovery).toContainText('恢复没有完成：数据库被占用');
  await restore.click();
  await expect(recovery).toContainText('还有 2 条没有恢复');
  await expect(recovery.getByText('已恢复')).toHaveCount(0);
  await doctor(page, 'd.reports.claude_code = d.reports.claude_code.slice(1)');
  await restore.click();
  await expect(recovery).toContainText('已恢复，没有剩余的未完成写入');
  await expect(restore).toHaveCount(0);
  expect(await recovered()).toBe(3);
  await view(page).locator('[data-diagnostics-back]').click();
  await expect(item).toHaveCount(0);
  await expect(group(page, 'ok')).toContainText('3 项正常');
});

test('a write that was restored meanwhile is said so, and a double click restores once', async ({ page }) => {
  await install(page, { reports: { ...base, claude_code: [PENDING] } });
  await openView(page);
  const open = view(page).locator('[data-fix="recovery"]');
  await open.click();
  await expect(view(page).getByRole('button', { name: '恢复到写入前' })).toBeVisible();
  await doctor(page, 'd.recover = [new Promise(resolve => { d.finish = resolve; })]');
  await view(page).getByRole('button', { name: '恢复到写入前' }).dblclick();
  await expect(view(page).getByRole('button', { name: '正在恢复…' })).toBeVisible();
  await doctor(page, 'd.reports.claude_code = []; d.finish([])');
  await expect(view(page)).toContainText('已恢复，没有剩余');
  expect(await page.evaluate(() => (window as any).__doctor.recovered)).toBe(1);
  await view(page).locator('[data-diagnostics-back]').click();
  await doctor(page, `d.reports.claude_code = [${JSON.stringify(PENDING)}]`);
  await view(page).getByRole('button', { name: '重新检查' }).click();
  await expect(open).toBeVisible();
  await doctor(page, 'd.reports.claude_code = []');
  await open.click();
  await expect(view(page)).toContainText('现在没有未完成的写入');
  await expect(view(page).locator('[data-local-recovery]').getByRole('button')).toHaveCount(0);
});

test('a missing command names its website, and each button says which one', async ({ page }) => {
  await install(page, { reports: { ...base, codex: [shared('env:toolchain', 'warning', '基础工具链', '未找到 Git、npm', [
    { kind: 'open_url', label: 'Git 官网', url: 'https://git-scm.com' }, { kind: 'open_url', label: 'Node.js 官网', url: 'https://nodejs.org' }])] } });
  await openView(page);
  const item = group(page, 'review').locator('[data-finding="env:toolchain"]');
  await expect(item.locator('[data-fix="link"]')).toHaveText(['Git 官网', 'Node.js 官网']);
  await expect(item).toContainText('重启 Cliora 再检查');
  await item.getByRole('button', { name: 'Node.js 官网' }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__homeCalls.filter((call: any) => call.command === 'open_external_url').map((call: any) => call.args.url))).toEqual(['https://nodejs.org']);
});

test('the files of a CLI and whether its configuration is in use come from its check, and never before it', async ({ page }) => {
  await install(page, { reports: base, hold: true });
  await openView(page);
  const facts = view(page).locator('[data-tool-facts="codex"]');
  await view(page).locator('[data-facts-toggle="codex"]').click();
  const stage = facts.locator('[data-files-stage]');
  await expect(stage).toHaveAttribute('data-files-stage', 'waiting');
  await expect(facts).toContainText('还没有对照文件，不能确认是否在用 · 日常开发');
  await expect(facts.getByText('当前生效')).toHaveCount(0);
  await release(page);
  await expect(stage).toHaveAttribute('data-files-stage', 'checking');
  await view(page).getByRole('button', { name: '停止', exact: true }).click();
  await doctor(page, "d.fail = ['codex']");
  await release(page);
  await expect(stage).toHaveAttribute('data-files-stage', 'failed');
  await expect(facts.getByText('当前生效')).toHaveCount(0);
  await doctor(page, 'd.hold = false; d.fail = []');
  await view(page).getByRole('button', { name: '重新检查' }).click();
  const path = facts.getByText('settings · /Users/demouser/accounts/codex/settings.json');
  await expect(path).toBeVisible();
  await expect(facts).toContainText('当前生效 · 日常开发');
  await expect(path.locator('xpath=..').getByRole('button', { name: '复制路径' })).toBeVisible();
  // The reads beside the check stay the short ones, which restore nothing.
  const reads = await page.evaluate(() => (window as any).__homeCalls.filter((call: any) => call.command === 'get_registered_tool_workspace').map((call: any) => !!call.args.summary));
  expect(reads.at(-1)).toBe(true);
});

for (const [name, answer, left] of [['all', [], 0], ['a part', ['tx-2'], 1], ['a failed', { message: '磁盘已满' }, 1]] as const) test(`after ${name} restore every CLI is checked again, not only the shared part`, async ({ page }) => {
  await install(page, { reports: { ...base, claude_code: [PENDING, installed('claude_code')], codex: [installed('codex'), conflict] } });
  await openView(page);
  await expect(progress(page)).toHaveAttribute('data-doctor-progress', 'done');
  await group(page, 'fix').locator('[data-fix="recovery"]').click();
  await doctor(page, `d.recover = [${JSON.stringify(answer)}]; d.reports.codex = d.reports.codex.slice(0, 1); ${left ? '' : 'd.reports.claude_code = d.reports.claude_code.slice(1);'} d.asked = []`);
  await view(page).getByRole('button', { name: '恢复到写入前' }).click();
  await expect(view(page).getByRole('button', { name: '正在恢复…' })).toHaveCount(0);
  await view(page).locator('[data-diagnostics-back]').click();
  await expect(progress(page)).toHaveAttribute('data-doctor-progress', 'done');
  expect((await asked(page)).slice(-3)).toEqual(['claude_code', 'codex', 'pi']);
  await expect(view(page).locator('[data-finding*="config-conflict"]')).toHaveCount(0);
  await expect(view(page).locator('[data-finding="config:pending-transactions"]')).toHaveCount(left);
});

for (const [width, density] of [[720, 'relaxed'], [1360, 'standard']] as const) test(`problems, long names and both languages fit at ${width}`, async ({ page }) => {
  await page.setViewportSize({ width, height: 780 });
  await install(page, { language: 'en', reports: { ...base, claude_code: [dependency, PENDING, PATH_OK], codex: [conflict] } });
  await page.addInitScript(value => localStorage.setItem('cliora:interface-density', value), density);
  await openTools(page, 'Tools');
  await page.locator('[data-tool-diagnostics]').click();
  await expect(progress(page)).toHaveAttribute('data-doctor-progress', 'done');
  await view(page).locator('[data-facts-toggle="claude_code"]').click();
  await expect(view(page).locator('[data-tool-facts]')).toBeVisible();
  const wide = await view(page).evaluate(node => [node, ...node.querySelectorAll('button, li, p, dd')].filter(item => item.getBoundingClientRect().right > node.getBoundingClientRect().right + 1).length);
  expect(wide).toBe(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
});
