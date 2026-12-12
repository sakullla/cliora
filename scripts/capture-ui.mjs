/** Modular synthetic-IPC captures for all non-workbench business pages; never native platform acceptance. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { installCaptureConfigurationProtocol } from './capture-configuration.mjs';
import { installPromptFixtureBridge, installRichPromptFixtures } from './capture-prompt-fixtures.mjs';
import {
  findOverflow, isMainModule, openCli, parseCaptureArgs, planTasks,
  previousCaptureCleanup, runPool, settleCapture, startPreview, writeGallery,
} from './capture-ready.mjs';
import { mock } from './capture-ui-mock.mjs';
import { qoderHistoryFixtures, workflowFixtures } from './capture-workflow-fixtures.mjs';
import { installWorkspaceFixtures } from './capture-workspace-fixtures.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const FIXED_NOW = new Date('2026-10-03T12:08:00+08:00');

function annotateCaptureHistoryTools() {
  const invoke = window.__TAURI_INTERNALS__.invoke;
  const withHistory = (tool) => tool && typeof tool === 'object' ? { ...tool, history: tool.history && typeof tool.history === 'object' ? tool.history : { state: 'available', reason: '' } } : tool;
  window.__TAURI_INTERNALS__.invoke = async (command, args = {}) => {
    const result = await invoke(command, args);
    if (command === 'get_bootstrap' && result && Array.isArray(result.tools)) return { ...result, tools: result.tools.map(withHistory) };
    if (command === 'list_cli_adapters' && result && Array.isArray(result.registered)) return { ...result, registered: result.registered.map(withHistory) };
    return result;
  };
}

/** The batch preview of the MCP named `bad` fails the way the host does when it cannot resolve the draft. */
function failBadMcpPreview() {
  const invoke = window.__TAURI_INTERNALS__.invoke;
  window.__TAURI_INTERNALS__.invoke = async (command, args = {}) => {
    if (command === 'preview_mcp_draft' && args.draft?.name === 'bad') throw { message: '找不到命令 uvx：请先安装 uv，或改用完整路径' };
    return invoke(command, args);
  };
}

/** Wait until the usage dashboard settled on the selected range: no skeleton, no refresh, KPI numbers painted. */
async function waitUsageSettled(page) {
  await page.getByRole('region', { name: '用量概览' }).locator('strong').first().waitFor();
  await page.waitForFunction(() => {
    const summary = document.querySelector('[aria-label="用量概览"]');
    const dashboard = summary?.closest('[class*="dashboard"]');
    if (!summary || !dashboard || dashboard.hasAttribute('data-loading') || dashboard.getAttribute('aria-busy') === 'true') return false;
    if (document.querySelector('[role="status"][aria-label="正在加载用量"]')) return false;
    return [...summary.querySelectorAll('strong')].some((value) => /\d/.test(value.textContent ?? ''));
  });
}

export const uiAreaDefinitions = {
  home: {
    title: '首页与项目工作区捕获',
    description: '本地与远程项目列表、受管理工具以及多仓库 Worktree 回退状态。',
    scenes: [
      {
        name: 'home-local', daily: true, title: '首页 · 本机项目与受管理工具', state: 'local projects & managed CLIs',
        mockOpts: (theme) => ({ theme, home: true }),
        run: async (page) => {
          await page.evaluate(() => { localStorage.setItem('cliora:remote-target', 'local'); });
          await page.reload();
          await page.getByText('正在读取本机设置').waitFor({ state: 'hidden' }).catch(() => {});
          await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '首页', exact: true }).click();
          await page.getByRole('region', { name: '项目与启动' }).locator('[data-project-id="api-b"]').waitFor();
        },
      },
      {
        name: 'home-remote', daily: true, title: '首页 · 远程主机项目网格', state: 'remote host project grid',
        mockOpts: (theme) => ({ theme, home: true }),
        run: async (page) => {
          await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '首页', exact: true }).click();
          const projects = page.getByRole('region', { name: '项目与启动' });
          await page.waitForFunction(() => document.querySelector('[data-remote-read]')?.getAttribute('data-remote-read') === 'failed');
          await page.evaluate(() => sessionStorage.setItem('capture-home-remote-fail', '0'));
          await projects.locator('[data-remote-read]').getByRole('button', { name: '重新读取远程项目', exact: true }).click();
          await projects.locator('[data-project-id="remote:p7"]').waitFor();
        },
      },
      {
        name: 'projects-worktree', daily: true, title: '业务项目 · Worktree 回退提示', state: 'multi-repo workspace & worktree fallback',
        setup: async (page) => { await page.addInitScript(installWorkspaceFixtures); },
        run: async (page) => {
          await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '首页', exact: true }).click();
          const project = page.locator('[data-business-workspaces]').first();
          await project.locator('[data-repository-id="repo-47"]').waitFor({ state: 'attached' });
          const row = project.locator('[data-repository-id="repo-0"]');
          await row.getByLabel('api 工作目录').selectOption('/work/commerce/team-0/api-feature');
          await page.evaluate(() => window.__workspaceFixture.setWorktrees('workspace-commerce', 'repo-0', [
            { name: 'main', branch: 'main', path: '/work/commerce/team-0/api', current: true },
            { name: 'hotfix', branch: 'hotfix/urgent', path: '/work/commerce/team-0/api-hotfix', current: false },
          ]));
          await row.getByText('上次的工作目录已不可用').waitFor();
        },
      },
      {
        name: 'projects-batch-preview', title: '业务项目 · 批量添加仓库预览', state: 'batch repository scan preview',
        setup: async (page) => { await page.addInitScript(installWorkspaceFixtures); },
        run: async (page) => {
          await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '首页', exact: true }).click();
          const project = page.locator('[data-business-workspaces]').first();
          await project.locator('[data-repository-id="repo-0"]').waitFor({ state: 'attached' });
          await project.getByRole('button', { name: '添加仓库', exact: true }).click();
          await page.getByRole('dialog', { name: '选择要添加的仓库' }).getByText('Permission denied').waitFor();
        },
      },
    ],
  },
  tools: {
    title: '工具工作区与扩展捕获',
    description: '工具配置与额度详情、原生插件、Agents、Skills 阅读/编辑与 MCP 冲突预览。',
    scenes: [
      {
        name: 'tools-quota', daily: true, title: '工具 · 配置列表与额度详情', state: 'Codex workspace & expanded quota details',
        run: async (page) => {
          await openCli(page, 'Codex');
          const profiles = page.getByRole('region', { name: '工具' }).getByLabel('配置列表');
          await profiles.waitFor();
          const officialRow = profiles.locator('[data-profile-id="codex-work"]');
          await officialRow.getByText('25% 已用', { exact: true }).first().waitFor();
          await officialRow.locator('summary').filter({ hasText: /^额度详情/ }).first().click();
          await officialRow.getByText('最近成功：', { exact: false }).first().waitFor();
        },
      },
      {
        name: 'tools-plugins', daily: true, title: '工具 · 原生插件与内容预览', state: 'Claude Code plugin list & item preview',
        run: async (page) => {
          await openCli(page, 'Claude Code');
          await page.getByRole('tab', { name: '插件', exact: true }).click();
          const list = page.getByRole('list', { name: '插件', exact: true });
          await list.getByRole('button', { name: /Code Review/ }).click();
          const details = page.getByRole('article', { name: '插件详情' });
          await details.getByRole('list', { name: '插件内容' }).getByRole('button', { name: /reviewer/ }).first().click();
          await page.getByText('检查改动影响').first().waitFor();
          // The Markdown reader loads lazily; its fallback shows the raw text (`# Reviewer`). Wait for the rendered heading.
          await page.getByRole('heading', { name: 'Reviewer', exact: true }).waitFor();
        },
      },
      {
        name: 'tools-agents', daily: true, title: '工具 · 原生 Agent 定义阅读', state: 'Claude Code native agent reading view',
        run: async (page) => {
          await openCli(page, 'Claude Code');
          await page.getByRole('tab', { name: 'Agents', exact: true }).click();
          await page.getByRole('listitem').filter({ has: page.getByText('reviewer', { exact: true }) }).getByRole('button').click();
          const preview = page.getByRole('region', { name: 'Agent 定义预览' });
          await preview.waitFor();
          // Rendered Markdown paragraph, not the lazy reader's raw-text <pre> fallback.
          await preview.locator('p').filter({ hasText: '检查改动影响' }).waitFor();
        },
      },
      {
        name: 'tools-skills', daily: true, title: '工具 · Skill 清单与附带文件', state: 'Codex SKILL.md manifest & bundled files',
        run: async (page) => {
          await openCli(page, 'Codex');
          await page.getByRole('tab', { name: 'Skill', exact: true }).click();
          const list = page.getByRole('region', { name: 'Skill' });
          await list.getByRole('button', { name: /pdf-processing/ }).click();
          const preview = page.getByRole('region', { name: 'SKILL.md 预览' });
          await preview.getByLabel('SKILL.md 字段').waitFor();
          // Rendered Markdown, not the lazy reader's raw-text fallback (`# PDF 处理`).
          await preview.getByRole('heading', { name: 'PDF 处理', exact: true }).waitFor();
        },
      },
      {
        name: 'tools-mcp-conflict', daily: true, title: '工具 · MCP 编辑与写入冲突预览', state: 'Codex MCP inline diff conflict preview',
        run: async (page) => {
          await openCli(page, 'Codex');
          await page.getByRole('tab', { name: 'MCP', exact: true }).click();
          const tool = page.getByRole('region', { name: 'MCP 服务器' });
          await tool.getByRole('button', { name: '查看 filesystem', exact: true }).click();
          const details = page.getByRole('article', { name: 'filesystem' });
          await details.getByRole('button', { name: '编辑', exact: true }).click();
          await details.getByRole('textbox', { name: '名称' }).fill('filesystem-local');
          await page.evaluate(() => { window.__captureMcpConflict = true; });
          await details.getByRole('button', { name: '保存', exact: true }).click();
          await details.locator('[data-conflict="true"]').waitFor();
          await details.locator('[role="status"][aria-label="当前 MCP"]').waitFor({ state: 'detached' }).catch(() => {});
          await details.locator('[role="status"][aria-label="本次 MCP 修改"]').waitFor({ state: 'detached' }).catch(() => {});
        },
      },
      {
        name: 'tools-skill-editor', title: '工具 · Skill 目录编辑', state: 'external SKILL.md editor with dirty state',
        run: async (page) => {
          await openCli(page, 'Codex');
          await page.getByRole('tab', { name: 'Skill', exact: true }).click();
          await page.getByRole('region', { name: 'Skill' }).getByRole('button', { name: /crud-page/ }).click();
          await page.getByRole('article').getByRole('button', { name: '编辑', exact: true }).click();
          const editor = page.getByRole('textbox', { name: 'SKILL.md' });
          await editor.click();
          await page.keyboard.press('End');
          await page.keyboard.type(' 已编辑');
        },
      },
    ],
  },
  library: {
    title: '资料库（提示词 / MCP / 规则 / Skill）捕获',
    description: '项目范围提示词、提示词编辑器、MCP 批量导入预览与长期规则远程绑定状态。',
    scenes: [
      {
        name: 'prompts-scope', daily: true, title: '资料库 · 项目范围提示词', state: 'project-scoped prompt list',
        setup: async (page) => { await page.addInitScript(installWorkspaceFixtures); await page.addInitScript(installRichPromptFixtures); },
        run: async (page) => {
          await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '资料库', exact: true }).click();
          const panel = page.locator('[data-prompt-library]');
          await panel.locator('[data-library-id]').first().waitFor();
          await panel.getByRole('button', { name: '项目筛选', exact: true }).click();
          await page.getByRole('option', { name: /^电商平台/ }).click();
          await panel.getByRole('button', { name: '项目 A 发布', exact: true }).waitFor();
        },
      },
      {
        name: 'prompts-edit', daily: true, title: '资料库 · 编辑提示词与密钥边界', state: 'prompt editor dialog',
        setup: async (page) => { await page.addInitScript(installWorkspaceFixtures); await page.addInitScript(installRichPromptFixtures); },
        run: async (page) => {
          await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '资料库', exact: true }).click();
          const panel = page.locator('[data-prompt-library]');
          await panel.locator('[data-library-id]').first().waitFor();
          await panel.getByRole('button', { name: '项目筛选', exact: true }).click();
          await page.getByRole('option', { name: /^电商平台/ }).click();
          await panel.getByRole('button', { name: '项目 A 发布', exact: true }).click();
          await page.getByRole('dialog', { name: '编辑提示词' }).getByRole('textbox', { name: '资料正文', exact: true }).waitFor();
        },
      },
      {
        name: 'mcp-library-batch', daily: true, title: '资料库 · MCP 批量导入预览', state: 'library MCP batch import preview: good previewed, bad cannot be previewed',
        setup: async (page) => { await page.addInitScript(failBadMcpPreview); },
        run: async (page) => {
          await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '资料库', exact: true }).click();
          await page.getByRole('tab', { name: /^MCP/ }).click();
          await page.getByRole('button', { name: '新建 MCP', exact: true }).first().click();
          const dialog = page.getByRole('dialog', { name: '新建 MCP' });
          await dialog.getByRole('button', { name: '粘贴导入' }).click();
          await dialog.getByRole('textbox', { name: '粘贴 MCP JSON' }).fill(JSON.stringify({ mcpServers: { good: { command: 'npx', args: ['-y', 'good-server'] }, bad: { command: 'uvx', args: ['bad-server'] } } }));
          await dialog.getByRole('button', { name: '解析并填入' }).click();
          const review = page.getByRole('dialog', { name: '审查 MCP 导入' });
          await review.getByRole('button', { name: '预览选中的 2 项' }).click();
          await review.locator('[data-preview-state="unavailable"]').filter({ hasText: '无法预览' }).waitFor();
          await review.getByText('找不到命令 uvx', { exact: false }).waitFor();
          await review.getByRole('button', { name: '预览选中的 2 项' }).and(page.locator(':enabled')).waitFor();
        },
      },
      {
        name: 'rules-bindings', daily: true, title: '资料库 · 长期规则绑定与失败恢复', state: 'remote rule binding failure preserved in editor',
        mockOpts: (theme) => ({ theme, rules: true }),
        run: async (page) => {
          await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '资料库', exact: true }).click();
          await page.getByRole('tab', { name: /^长期规则/ }).click();
          await page.getByRole('button', { name: '项目协作约定', exact: true }).click();
          const dialog = page.getByRole('dialog');
          await dialog.getByRole('textbox', { name: '资料正文', exact: true }).fill('保留规则编辑草稿，确认绑定后再分发。');
          await page.evaluate(() => { window.__captureBindings.fail = true; window.__releaseBindings(); });
          await dialog.getByText('无法读取规则写入状态。重试成功后可保存和分发规则。', { exact: true }).waitFor();
        },
      },
      {
        name: 'library-skills', title: '资料库 · Skill 列表总览', state: 'library skill packages',
        run: async (page) => {
          await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '资料库', exact: true }).click();
          await page.getByRole('tab', { name: 'Skill', exact: true }).click();
          await page.getByLabel('Skill 列表').getByRole('button', { name: 'code-review', exact: true }).waitFor();
        },
      },
    ],
  },
  records: {
    title: '记录与用量捕获',
    description: '历史会话阅读、近 7 天用量趋势、Grok Token 核对与 Qoder CN 原生 Credits。',
    scenes: [
      {
        name: 'records-sessions', daily: true, title: '记录 · 会话列表与 Markdown 阅读', state: 'history session list & reader',
        run: async (page, { width }) => {
          await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '记录' }).click();
          await page.getByLabel('会话列表').getByRole('button').first().waitFor();
          if (width <= 760) await page.getByLabel('会话列表').getByRole('button').first().click();
          await page.getByRole('button', { name: '复制代码', exact: true }).waitFor();
        },
      },
      {
        name: 'records-usage', daily: true, title: '记录 · 近 7 天用量仪表盘', state: '7-day usage trend & top sessions',
        run: async (page) => {
          await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '记录' }).click();
          await page.getByRole('tab', { name: '用量', exact: true }).click();
          await page.getByRole('radio', { name: '近 7 天', exact: true }).click();
          await page.getByRole('region', { name: '消耗最多的会话' }).waitFor();
          await waitUsageSettled(page);
        },
      },
      {
        name: 'grok-detail', daily: true, title: '记录 · Grok Token 与推断时间核对', state: 'native timestamp / inferred turn time',
        setup: async (page) => { await page.addInitScript(workflowFixtures); await page.addInitScript(annotateCaptureHistoryTools); },
        run: async (page) => {
          await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '记录' }).click();
          await page.getByRole('button', { name: /Grok · Token 核对示例/ }).click();
          await page.locator('time[title*="按轮次开始时间推断"]').waitFor();
        },
      },
      {
        name: 'qoder-credits', daily: true, title: '记录 · Qoder CN 原生 Credits', state: 'credits trend without invented cost',
        setup: async (page) => { await page.addInitScript(qoderHistoryFixtures, { unknownAmounts: false }); },
        run: async (page) => {
          await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '记录' }).click();
          await page.getByRole('button', { name: /Qoder CN · 原生 Credits 与会话/ }).click();
          await page.getByRole('tab', { name: '用量', exact: true }).click();
          await waitUsageSettled(page);
        },
      },
    ],
  },
  settings: {
    title: '设置、远程主机与写入恢复捕获',
    description: '统一设置弹窗、终端与启动、远程 SSH 主机编辑与远程写入恢复流程。',
    scenes: [
      {
        name: 'settings-general', daily: true, title: '设置 · 通用与外观', state: 'unified settings dialog chrome',
        run: async (page) => {
          await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '设置', exact: true }).click();
          await page.getByRole('tab', { name: '同步与备份' }).waitFor();
          await page.locator('.skeleton-page').first().waitFor({ state: 'detached' }).catch(() => {});
        },
      },
      {
        name: 'remote-hosts', daily: true, title: '设置 · 远程 SSH 主机鉴权失败', state: 'remote host editor & auth failure',
        mockOpts: (theme) => ({ theme, remoteHosts: true }),
        run: async (page) => {
          await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '设置', exact: true }).click();
          await page.getByRole('tab', { name: '远程主机', exact: true }).click();
          await page.getByRole('button', { name: '编辑 开发环境 · 远程 SSH', exact: true }).click();
          const form = page.getByRole('form', { name: '编辑主机', exact: true });
          await page.evaluate(() => { window.__hostCapture.failure = true; });
          await form.getByRole('button', { name: '测试连接', exact: true }).click();
          await form.getByRole('status').filter({ hasText: 'Permission denied' }).waitFor();
        },
      },
      {
        name: 'write-recovery', daily: true, title: '远程写入恢复 · 核查部分提交结果', state: 'inspected partial write recovery dialog',
        mockOpts: (theme) => ({ theme, remoteHosts: true, writeRecovery: true }),
        run: async (page) => {
          await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '首页', exact: true }).click();
          await page.getByRole('alert').getByRole('button', { name: '写入恢复', exact: true }).click();
          const recovery = page.getByRole('dialog', { name: '远程写入与恢复', exact: true });
          await recovery.getByRole('button', { name: '核查实际结果', exact: true }).click();
          await recovery.getByText('实际为提交后版本', { exact: false }).waitFor();
        },
      },
      {
        name: 'settings-launch', title: '设置 · 终端与启动模式', state: 'terminal & launch mode preferences',
        run: async (page) => {
          await page.getByRole('navigation', { name: '页面' }).getByRole('button', { name: '设置', exact: true }).click();
          await page.getByRole('tab', { name: '终端与启动' }).click();
          await page.getByRole('region', { name: '终端与启动模式' }).waitFor();
        },
      },
    ],
  },
};

export const uiAreaNames = Object.keys(uiAreaDefinitions);

export async function runUiAreaCapture({ area, browser, url, out, themes = ['light', 'dark'], widths = [1360], full = false, only = '', jobs = 3, locale = process.env.CLIORA_CAPTURE_LOCALE ?? 'zh-CN', invocation = `node scripts/capture-ui.mjs --${area}`, manifestName = `capture-ui-${area}-manifest.json`, sceneFilter = null }) {
  const def = uiAreaDefinitions[area];
  if (!def) throw new Error(`Unknown UI capture area "${area}". Expected one of: ${uiAreaNames.join(', ')}`);
  fs.mkdirSync(out, { recursive: true });
  const prune = previousCaptureCleanup(out, manifestName);
  const areaScenes = sceneFilter ? def.scenes.filter((s) => sceneFilter.includes(s.name)) : def.scenes;
  const pool = !only && !full ? areaScenes.filter((s) => s.daily || sceneFilter) : areaScenes;
  // Normalize area-prefixed --only tokens (e.g. home:home-local -> home-local) for this area.
  const normalizedOnly = only
    ? only.split(',').map((token) => token.trim()).filter(Boolean).map((token) => token.startsWith(`${area}:`) ? token.slice(area.length + 1) : token).join(',')
    : '';
  const coverAllThemes = full || Boolean(sceneFilter && pool.length < themes.length);
  const tasks = planTasks(pool, { themes, widths, full: coverAllThemes, only: normalizedOnly });
  const shots = [];
  const failures = [];
  await runPool(tasks, jobs, async ({ scene, theme, width, shotName }) => {
    const file = `${shotName}.png`;
    const shot = { name: scene.name, title: scene.title, area, file, theme, width, state: scene.state, pageErrors: [], overflow: false, actionError: null };
    let page = null;
    try {
      page = await browser.newPage({ viewport: { width, height: 1000 }, locale, colorScheme: theme, reducedMotion: 'reduce' });
      page.setDefaultTimeout(30000);
      page.on('pageerror', (error) => shot.pageErrors.push(error.message));
      await page.clock.setFixedTime(FIXED_NOW);
      await page.addInitScript(mock, scene.mockOpts ? scene.mockOpts(theme) : theme);
      await installCaptureConfigurationProtocol(page);
      await page.addInitScript(installPromptFixtureBridge);
      if (scene.setup) await scene.setup(page, { theme, width });
      await page.goto(url);
      await page.getByText('正在读取本机设置').waitFor({ state: 'hidden' }).catch(() => {});
      await page.evaluate((t) => { document.documentElement.dataset.theme = t; }, theme);
      await scene.run(page, { theme, width });
      await page.mouse.move(0, 0);
      await page.evaluate((t) => { document.documentElement.dataset.theme = t; }, theme);
      await settleCapture(page);
      const over = await page.evaluate(findOverflow);
      shot.overflow = over.length > 0;
      await page.screenshot({ path: path.join(out, file), animations: 'disabled' });
      shots.push(shot);
      if (shot.pageErrors.length) failures.push({ type: 'pageerror', name: scene.name, theme, width, message: shot.pageErrors[0] });
      if (shot.overflow) failures.push({ type: 'overflow', name: scene.name, theme, width, over });
    } catch (error) {
      const message = String(error?.message ?? error).split('\n').slice(0, 3).join(' | ');
      shot.actionError = message;
      failures.push({ type: 'scenario', name: scene.name, theme, width, message });
    } finally {
      await page?.close().catch(() => {});
    }
  });
  return writeGallery(out, {
    title: def.title,
    manifestName,
    description: def.description,
    invocation,
    shots,
    failures,
    prune,
    extra: { area },
  });
}

if (isMainModule(import.meta.url)) {
  const argv = process.argv.slice(2);
  const parsed = parseCaptureArgs(argv);
  const allScenes = uiAreaNames.flatMap((area) => uiAreaDefinitions[area].scenes.map((scene) => ({ area, name: scene.name })));
  if (parsed.list) { console.log(allScenes.map((s) => `${s.area}:${s.name}`).join('\n')); process.exit(0); }
  const flagMap = {
    home: { area: 'home' },
    projects: { area: 'home', scenes: ['projects-worktree', 'projects-batch-preview'] },
    tools: { area: 'tools' },
    skills: { area: 'tools', scenes: ['tools-skills', 'tools-skill-editor'] },
    mcp: { area: 'tools', scenes: ['tools-mcp-conflict'] },
    plugins: { area: 'tools', scenes: ['tools-plugins'] },
    agents: { area: 'tools', scenes: ['tools-agents'] },
    quota: { area: 'tools', scenes: ['tools-quota'] },
    library: { area: 'library' },
    prompts: { area: 'library', scenes: ['prompts-scope', 'prompts-edit'] },
    rules: { area: 'library', scenes: ['rules-bindings'] },
    records: { area: 'records' },
    sessions: { area: 'records', scenes: ['records-sessions'] },
    settings: { area: 'settings' },
    'remote-hosts': { area: 'settings', scenes: ['remote-hosts'] },
    'write-recovery': { area: 'settings', scenes: ['write-recovery'] },
  };
  const flagArea = Object.keys(flagMap).find((flag) => argv.includes(`--${flag}`));
  let selectedAreas = flagArea ? [flagMap[flagArea].area] : uiAreaNames;
  if (!flagArea && parsed.only) {
    selectedAreas = uiAreaNames.filter((area) => {
      const normalizedOnly = parsed.only.split(',').map((t) => t.trim()).filter(Boolean)
        .map((t) => t.startsWith(`${area}:`) ? t.slice(area.length + 1) : t).join(',');
      return planTasks(uiAreaDefinitions[area].scenes, { themes: parsed.themes, widths: parsed.widths, full: parsed.full, only: normalizedOnly }).length > 0;
    });
    if (!selectedAreas.length) {
      console.error(`No matching capture scenarios for --only "${parsed.only}"`);
      process.exit(1);
    }
  }
  const outRoot = path.resolve(process.env.CLIORA_CAPTURE_OUT ?? path.join(root, 'docs/verification/ui'));
  let server = null;
  let browser = null;
  const stop = () => { void browser?.close().catch(() => {}); void server?.close().catch(() => {}); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    server = await startPreview(root);
    browser = await chromium.launch();
    let failed = false;
    for (const area of selectedAreas) {
      const out = selectedAreas.length === 1 ? outRoot : path.join(outRoot, area);
      const manifestName = flagArea ? `capture-ui-${flagArea}-manifest.json` : `capture-ui-${area}-manifest.json`;
      const sceneFilter = flagArea ? flagMap[flagArea].scenes ?? null : null;
      const manifest = await runUiAreaCapture({ area, browser, url: server.url, out, ...parsed, manifestName, sceneFilter, invocation: ['node', 'scripts/capture-ui.mjs', ...argv].join(' ') });
      console.log(JSON.stringify({ area, out, manifestName, imageCount: manifest.imageCount, failures: manifest.failures }, null, 2));
      if (!manifest.success) failed = true;
    }
    if (failed) process.exitCode = 1;
  } finally {
    await browser?.close().catch(() => {});
    await server?.close().catch(() => {});
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  }
}
