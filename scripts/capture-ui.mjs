/** Modular synthetic-IPC captures for all non-workbench business pages; never native platform acceptance. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { installCaptureConfigurationProtocol } from './capture-configuration.mjs';
import { installPromptFixtureBridge, installRichPromptFixtures } from './capture-prompt-fixtures.mjs';
import {
  browserLocale, captureLanguage, captureText, captureViewport, findOverflow, isMainModule, localeSuffix, openCli, openPage, parseCaptureArgs, planTasks,
  localeOut, previousCaptureCleanup, resolveCaptureLocales, runPool, settleCapture, startPreview, writeGallery,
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

/** Supply profile ownership for capture-ui-mock quota cards so tool icons and config links paint in the overview. */
function installQuotaOverviewProfiles() {
  const invoke = window.__TAURI_INTERNALS__.invoke;
  window.__TAURI_INTERNALS__.invoke = async (command, args = {}) => {
    if (command === 'list_profile_choices') {
      return [{ toolId: 'codex', profileId: 'codex-work', profileName: 'GLM 官方套餐', active: true, model: 'glm-5.3' }];
    }
    if (command === 'list_quota_alerts') return [];
    if (command === 'list_usage_samples') return [];
    return invoke(command, args);
  };
}

/** Two quotas on both Codex configurations, read long ago, by a supplier that reports no reset time. */
function installStaleQuotas() {
  const invoke = window.__TAURI_INTERNALS__.invoke;
  const metric = (id, label, used) => ({ id, label, subject: 'plan', subjectId: null, unit: { kind: 'requests' }, used, remaining: 1000 - used, total: 1000, sourcePercent: used / 10, unlimited: false, expiresAt: null, neverExpires: false, window: { durationSeconds: id === 'hour' ? 18000 : 604800, resetsAt: null, recovery: 'rolling' }, missingReason: null });
  const measuredAt = '2026-10-02T04:00:00Z';
  const query = (profileId, label) => ({ id: 'stale-' + profileId, version: 1, generation: 1, credentials: [], config: { schemaVersion: 1, label, site: 'https://open.bigmodel.cn', identity: { profileId, accountId: null, contextId: null, subject: 'plan', subjectId: null }, program: { kind: 'builtin', provider: 'glm', templateVersion: 1 }, parameters: {}, targets: [], enabled: true, refreshIntervalSeconds: 0 } });
  const queries = [query('codex-daily', 'GLM Coding Plan'), query('codex-work', '备用套餐')];
  const caches = queries.map((item, index) => ({ queryId: item.id, generation: 1, success: { execution: { kind: 'saved', queryId: item.id, generation: 1, identity: item.config.identity }, source: 'builtin:glm:1', attemptedAt: measuredAt, measuredAt, result: { schemaVersion: 1, status: 'success', metrics: [metric('hour', '五小时额度', index ? 310 : 860), metric('week', '每周额度', index ? 120 : 480)], errors: [] } }, attemptedAt: measuredAt, errors: [], nextAllowedAt: 0, nextAutoAt: 0, failures: 0, authPaused: false, refreshing: false }));
  window.__TAURI_INTERNALS__.invoke = async (command, args = {}) => {
    if (command === 'list_usage_queries') return queries;
    if (command === 'list_usage_cache') return structuredClone(caches);
    if (command === 'ensure_profile_usage') return queries.find((item) => item.config.identity.profileId === args.profileId) ?? null;
    return invoke(command, args);
  };
}

/** A newer CLI version exists and its update never finishes, so the progress line stays in place. */
function holdCliUpdate() {
  const invoke = window.__TAURI_INTERNALS__.invoke;
  let progress = null;
  window.__TAURI_INTERNALS__.invoke = async (command, args = {}) => {
    if (command === 'plugin:event|listen' && args.event === 'cliora:maintenance-progress') progress = args.handler;
    if (command === 'cli_latest_version') return '0.162.0';
    if (command === 'maintain_registered_cli') {
      window.__TAURI_INTERNALS__.runCallback(progress, { payload: { toolId: args.toolId, output: 'Downloading package…\nRunning postinstall…' } });
      return new Promise(() => {});
    }
    if (command === 'get_registered_tool_workspace') {
      const workspace = await invoke(command, args);
      return { ...workspace, probe: { ...workspace.probe, latestVersionSupported: true, upgradeCommand: 'npm install -g ' + args.toolId + '@latest' } };
    }
    return invoke(command, args);
  };
}

/** Wait until the usage dashboard settled on the selected range: no skeleton, no refresh, KPI numbers painted. */
async function waitUsageSettled(page, t) {
  const labels = { summary: t('用量概览'), loading: t('正在加载用量'), updating: t('正在更新用量…') };
  await page.getByRole('region', { name: labels.summary }).locator('strong').first().waitFor();
  await page.waitForFunction(({ summary: summaryLabel, loading, updating }) => {
    const summary = document.querySelector(`[aria-label="${summaryLabel}"]`);
    const dashboard = summary?.closest('[class*="dashboard"]');
    if (!summary || !dashboard || dashboard.hasAttribute('data-loading') || dashboard.getAttribute('aria-busy') === 'true') return false;
    if (document.querySelector(`[role="status"][aria-label="${loading}"]`)) return false;
    if (dashboard.textContent?.includes(updating)) return false;
    return [...summary.querySelectorAll('strong')].some((value) => /\d/.test(value.textContent ?? ''));
  }, labels);
}

export const uiAreaDefinitions = {
  home: {
    title: '首页与项目工作区捕获',
    description: '本地与远程项目列表、受管理工具以及多仓库 Worktree 回退状态。',
    scenes: [
      {
        name: 'home-local', daily: true, title: '首页 · 本机项目与受管理工具', state: 'local projects & managed CLIs',
        mockOpts: (theme) => ({ theme, home: true }),
        run: async (page, { t }) => {
          await page.evaluate(() => { localStorage.setItem('cliora:remote-target', 'local'); });
          await page.reload();
          await page.getByText(t('正在读取本机设置')).waitFor({ state: 'hidden' }).catch(() => {});
          await openPage(page, t, '首页');
          await page.getByRole('region', { name: t('项目与启动') }).locator('[data-project-id="api-b"]').waitFor();
        },
      },
      {
        name: 'home-remote', daily: true, title: '首页 · 远程主机项目网格', state: 'remote host project grid',
        mockOpts: (theme) => ({ theme, home: true }),
        run: async (page, { t }) => {
          await openPage(page, t, '首页');
          const projects = page.getByRole('region', { name: t('项目与启动') });
          await page.waitForFunction(() => document.querySelector('[data-remote-read]')?.getAttribute('data-remote-read') === 'failed');
          await page.evaluate(() => sessionStorage.setItem('capture-home-remote-fail', '0'));
          await projects.locator('[data-remote-read]').getByRole('button', { name: t('重新读取远程项目'), exact: true }).click();
          await projects.locator('[data-project-id="remote:p7"]').waitFor();
        },
      },
      {
        name: 'projects-worktree', daily: true, title: '业务项目 · Worktree 回退提示', state: 'multi-repo workspace & worktree fallback',
        setup: async (page) => { await page.addInitScript(installWorkspaceFixtures); },
        run: async (page, { t }) => {
          await openPage(page, t, '首页');
          const project = page.locator('[data-business-workspaces]').first();
          await project.locator('[data-repository-id="repo-47"]').waitFor({ state: 'attached' });
          const row = project.locator('[data-repository-id="repo-0"]');
          await row.getByLabel(/^api (?:工作目录|Working directory)$/).selectOption('/work/commerce/team-0/api-feature');
          await page.evaluate(() => window.__workspaceFixture.setWorktrees('workspace-commerce', 'repo-0', [
            { name: 'main', branch: 'main', path: '/work/commerce/team-0/api', current: true },
            { name: 'hotfix', branch: 'hotfix/urgent', path: '/work/commerce/team-0/api-hotfix', current: false },
          ]));
          await row.getByText(t('上次的工作目录已不可用', { en: 'The previous working directory is unavailable' })).waitFor();
        },
      },
      {
        name: 'projects-batch-preview', title: '业务项目 · 批量添加仓库预览', state: 'batch repository scan preview',
        setup: async (page) => { await page.addInitScript(installWorkspaceFixtures); },
        run: async (page, { t }) => {
          await openPage(page, t, '首页');
          const project = page.locator('[data-business-workspaces]').first();
          await project.locator('[data-repository-id="repo-0"]').waitFor({ state: 'attached' });
          await project.getByRole('button', { name: t('添加仓库'), exact: true }).click();
          await page.getByRole('dialog', { name: t('选择要添加的仓库') }).getByText('Permission denied').waitFor();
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
        run: async (page, { t }) => {
          await openCli(page, 'Codex', t);
          const profiles = page.getByRole('region', { name: t('工具') }).getByLabel(t('配置列表'));
          await profiles.waitFor();
          const officialRow = profiles.locator('[data-profile-id="codex-work"]');
          await officialRow.getByText(t('已用 {{percent}}%', { percent: 25 }), { exact: true }).first().waitFor();
          await officialRow.locator('[data-quota-summary]').first().click();
          await officialRow.getByText(t.contains('最近成功：{{time}}')).first().waitFor();
        },
      },
      {
        name: 'tools-quota-stale', daily: true, title: '工具 · 双额度过期且无重置时间', state: 'two dual-quota configurations, out of date, no reset time',
        setup: async (page) => { await page.addInitScript(installStaleQuotas); },
        run: async (page, { t }) => {
          await openCli(page, 'Codex', t);
          await page.locator('[data-profile-id="codex-work"] [role="progressbar"]').nth(1).waitFor();
        },
      },
      {
        name: 'tools-install', daily: true, title: '工具 · 安装与更新展开', state: 'install rows with current and latest version',
        setup: async (page) => { await page.addInitScript(holdCliUpdate); },
        run: async (page, { t }) => {
          await openCli(page, 'Codex', t);
          await page.getByRole('button', { name: t('安装与更新'), exact: true }).click();
          await page.locator('[data-install-row="cli"]').getByText('0.162.0').first().waitFor();
        },
      },
      {
        name: 'tools-update-progress', daily: true, title: '工具 · 更新进行中（原位进度）', state: 'running CLI update shown in place of the versions',
        setup: async (page) => { await page.addInitScript(holdCliUpdate); },
        run: async (page, { t }) => {
          await openCli(page, 'Codex', t);
          await page.getByRole('button', { name: t('安装与更新'), exact: true }).click();
          const row = page.locator('[data-install-row="cli"]');
          await row.getByRole('button', { name: t('更新'), exact: true }).click();
          await page.getByRole('dialog').getByRole('button', { name: t('更新'), exact: true }).click();
          await page.locator('[data-workspace-chrome] [data-maintenance-inline]').waitFor();
        },
      },
      {
        name: 'tools-plugins', daily: true, title: '工具 · 原生插件与内容预览', state: 'Claude Code plugin list & item preview',
        run: async (page, { t }) => {
          await openCli(page, 'Claude Code', t);
          await page.getByRole('tab', { name: t('插件'), exact: true }).click();
          const list = page.getByRole('list', { name: t('插件'), exact: true });
          await list.getByRole('button', { name: /Code Review/ }).click();
          const details = page.getByRole('article', { name: t('插件详情') });
          await details.getByRole('list', { name: t('插件内容') }).getByRole('button', { name: /reviewer/ }).first().click();
          await page.getByText(t('检查改动影响')).first().waitFor();
          // The Markdown reader loads lazily; its fallback shows the raw text (`# Reviewer`). Wait for the rendered heading.
          await page.getByRole('heading', { name: 'Reviewer', exact: true }).waitFor();
        },
      },
      {
        name: 'tools-agents', daily: true, title: '工具 · 原生 Agent 定义阅读', state: 'Claude Code native agent reading view',
        run: async (page, { t }) => {
          await openCli(page, 'Claude Code', t);
          await page.getByRole('tab', { name: 'Agents', exact: true }).click();
          await page.getByRole('listitem').filter({ has: page.getByText('reviewer', { exact: true }) }).getByRole('button').click();
          const preview = page.getByRole('region', { name: t('Agent 定义预览') });
          await preview.waitFor();
          // Rendered Markdown paragraph, not the lazy reader's raw-text <pre> fallback.
          await preview.locator('p').filter({ hasText: t('检查改动影响') }).waitFor();
        },
      },
      {
        name: 'tools-skills', daily: true, title: '工具 · Skill 清单与附带文件', state: 'Codex SKILL.md manifest & bundled files',
        run: async (page, { t }) => {
          await openCli(page, 'Codex', t);
          await page.getByRole('tab', { name: 'Skill', exact: true }).click();
          const list = page.getByRole('region', { name: 'Skill' });
          await list.getByRole('button', { name: /pdf-processing/ }).click();
          const preview = page.getByRole('region', { name: t('SKILL.md 预览') });
          await preview.getByLabel(t('SKILL.md 字段')).waitFor();
          // Rendered Markdown, not the lazy reader's raw-text fallback (`# PDF 处理`).
          await preview.getByRole('heading', { name: t('PDF 处理'), exact: true }).waitFor();
        },
      },
      {
        name: 'tools-mcp-conflict', daily: true, title: '工具 · MCP 编辑与写入冲突预览', state: 'Codex MCP inline diff conflict preview',
        run: async (page, { t }) => {
          await openCli(page, 'Codex', t);
          await page.getByRole('tab', { name: 'MCP', exact: true }).click();
          const tool = page.getByRole('region', { name: t('MCP 服务器') });
          await tool.getByRole('button', { name: t('查看 {{name}}', { name: 'filesystem' }), exact: true }).click();
          const details = page.getByRole('article', { name: 'filesystem' });
          await details.getByRole('button', { name: t('编辑'), exact: true }).click();
          await details.getByRole('textbox', { name: t('名称') }).fill('filesystem-local');
          await page.evaluate(() => { window.__captureMcpConflict = true; });
          await details.getByRole('button', { name: t('保存'), exact: true }).click();
          await details.locator('[data-conflict="true"]').waitFor();
          await details.locator(`[role="status"][aria-label="${t('当前 MCP')}"]`).waitFor({ state: 'detached' }).catch(() => {});
          await details.locator(`[role="status"][aria-label="${t('本次 MCP 修改')}"]`).waitFor({ state: 'detached' }).catch(() => {});
        },
      },
      {
        name: 'tools-skill-editor', title: '工具 · Skill 目录编辑', state: 'external SKILL.md editor with dirty state',
        run: async (page, { t }) => {
          await openCli(page, 'Codex', t);
          await page.getByRole('tab', { name: 'Skill', exact: true }).click();
          await page.getByRole('region', { name: 'Skill' }).getByRole('button', { name: /crud-page/ }).click();
          await page.getByRole('article').getByRole('button', { name: t('编辑'), exact: true }).click();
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
        run: async (page, { t }) => {
          await openPage(page, t, '资料库');
          const panel = page.locator('[data-prompt-library]');
          await panel.locator('[data-library-id]').first().waitFor();
          await panel.getByRole('button', { name: t('项目筛选'), exact: true }).click();
          await page.getByRole('option', { name: /^电商平台/ }).click();
          await panel.getByRole('button', { name: t('项目 A 发布'), exact: true }).waitFor();
        },
      },
      {
        name: 'prompts-edit', daily: true, title: '资料库 · 修改提示词与密钥边界', state: 'prompt editor dialog',
        setup: async (page) => { await page.addInitScript(installWorkspaceFixtures); await page.addInitScript(installRichPromptFixtures); },
        run: async (page, { t }) => {
          await openPage(page, t, '资料库');
          const panel = page.locator('[data-prompt-library]');
          await panel.locator('[data-library-id]').first().waitFor();
          await panel.getByRole('button', { name: t('项目筛选'), exact: true }).click();
          await page.getByRole('option', { name: /^电商平台/ }).click();
          await panel.getByRole('button', { name: t('项目 A 发布'), exact: true }).click();
          await page.getByRole('dialog', { name: t('修改提示词') }).getByRole('textbox', { name: t('资料正文'), exact: true }).waitFor();
        },
      },
      {
        name: 'mcp-library-batch', daily: true, title: '资料库 · MCP 批量导入预览', state: 'library MCP batch import preview: good previewed, bad cannot be previewed',
        setup: async (page) => { await page.addInitScript(failBadMcpPreview); },
        run: async (page, { t }) => {
          await openPage(page, t, '资料库');
          await page.getByRole('tab', { name: /^MCP/ }).click();
          await page.getByRole('button', { name: t('新建 MCP'), exact: true }).first().click();
          const dialog = page.getByRole('dialog', { name: t('新建 MCP') });
          await dialog.getByRole('button', { name: t('粘贴导入') }).click();
          await dialog.getByRole('textbox', { name: t('粘贴 MCP JSON') }).fill(JSON.stringify({ mcpServers: { good: { command: 'npx', args: ['-y', 'good-server'] }, bad: { command: 'uvx', args: ['bad-server'] } } }));
          await dialog.getByRole('button', { name: t('批量导入 {{count}} 项', { count: 2 }) }).click();
          const review = page.getByRole('dialog', { name: t('审查 MCP 导入') });
          await review.getByRole('button', { name: t('预览选中的 {{count}} 项', { count: 2 }) }).click();
          await review.locator('[data-preview-state="unavailable"]').filter({ hasText: t('无法预览') }).waitFor();
          await review.getByText(t('找不到命令 uvx'), { exact: false }).waitFor();
          await review.getByRole('button', { name: t('预览选中的 {{count}} 项', { count: 2 }) }).and(page.locator(':enabled')).waitFor();
        },
      },
      {
        name: 'rules-bindings', daily: true, title: '资料库 · 长期规则绑定与失败恢复', state: 'remote rule binding failure preserved in editor',
        mockOpts: (theme) => ({ theme, rules: true }),
        run: async (page, { t }) => {
          await openPage(page, t, '资料库');
          await page.getByRole('tab', { name: t.prefix('长期规则') }).click();
          await page.getByRole('button', { name: t('项目协作约定'), exact: true }).click();
          const dialog = page.getByRole('dialog');
          await dialog.getByRole('textbox', { name: t('资料正文'), exact: true }).fill('保留规则编辑草稿，确认绑定后再分发。');
          await page.evaluate(() => { window.__captureBindings.fail = true; window.__releaseBindings(); });
          await dialog.getByText(t('无法读取规则写入状态。重试成功后可保存和分发规则。'), { exact: true }).waitFor();
        },
      },
      {
        name: 'library-env', daily: true, title: '资料库 · 环境变量组与敏感变量边界', state: 'environment variable groups split view with masked secrets',
        run: async (page, { t }) => {
          await openPage(page, t, '资料库');
          await page.getByRole('tab', { name: t('环境变量'), exact: true }).click();
          const panel = page.locator('[data-env-library]');
          await panel.locator('[data-env-group-id="env-staging"]').waitFor();
          await panel.locator('[data-env-detail="env-staging"]').waitFor();
        },
      },
      {
        name: 'library-skills', title: '资料库 · Skill 列表总览', state: 'library skill packages',
        run: async (page, { t }) => {
          await openPage(page, t, '资料库');
          await page.getByRole('tab', { name: 'Skill', exact: true }).click();
          await page.getByLabel(t('Skill 列表')).getByRole('button', { name: 'code-review', exact: true }).waitFor();
        },
      },
    ],
  },
  records: {
    title: '记录与用量捕获',
    description: '历史会话阅读、近 7 天用量趋势、跨 CLI 额度总览、Grok Token 核对与 Qoder CN 原生 Credits。',
    scenes: [
      {
        name: 'records-sessions', daily: true, title: '记录 · 会话列表与 Markdown 阅读', state: 'history session list & reader',
        run: async (page, { t }) => {
          await openPage(page, t, '记录', { exact: false });
          const firstRow = page.getByLabel(t('会话列表')).locator('button[data-session-id]').first();
          // It is the space left by the sidebar that decides whether a row opens the reader.
          await firstRow.click();
          await page.getByRole('button', { name: t('复制代码'), exact: true }).waitFor();
        },
      },
      {
        name: 'records-usage', daily: true, title: '记录 · 近 7 天用量仪表盘', state: '7-day usage trend & top sessions',
        run: async (page, { t }) => {
          await openPage(page, t, '记录', { exact: false });
          await page.getByRole('tab', { name: t('用量'), exact: true }).click();
          await page.getByRole('radio', { name: t('近 7 天'), exact: true }).click();
          // Default range is "today" (hourly bucket); wait until the debounced 7-day report paints daily buckets.
          await page.locator('#usage-trend-title').getByText(t('按天'), { exact: true }).waitFor();
          await page.getByRole('region', { name: t('消耗最多的会话') }).waitFor();
          await waitUsageSettled(page, t);
        },
      },
      {
        name: 'records-quota', daily: true, title: '记录 · 跨 CLI 额度总览', state: 'cross-CLI quota overview cards',
        setup: async (page) => { await page.addInitScript(installQuotaOverviewProfiles); },
        run: async (page, { t }) => {
          await openPage(page, t, '记录', { exact: false });
          await page.getByRole('tab', { name: t('额度'), exact: true }).click();
          const overview = page.locator('[data-quota-overview]');
          await overview.waitFor();
          await overview.locator('[data-quota-card="linked-glm"]').waitFor();
          await overview.locator('[data-quota-card="custom-usage"]').waitFor();
        },
      },
      {
        name: 'grok-detail', daily: true, title: '记录 · Grok Token 与推断时间核对', state: 'native timestamp / inferred turn time',
        setup: async (page) => { await page.addInitScript(workflowFixtures); await page.addInitScript(annotateCaptureHistoryTools); },
        run: async (page, { t }) => {
          await openPage(page, t, '记录', { exact: false });
          await page.getByRole('button', { name: /Grok · Token 核对示例/ }).click();
          await page.locator(`time[title*="${t('按轮次开始时间推断')}"]`).waitFor();
        },
      },
      {
        name: 'qoder-credits', daily: true, title: '记录 · Qoder CN 原生 Credits', state: 'credits trend without invented cost',
        setup: async (page) => { await page.addInitScript(qoderHistoryFixtures, { unknownAmounts: false }); },
        run: async (page, { t }) => {
          await openPage(page, t, '记录', { exact: false });
          await page.getByRole('button', { name: /Qoder CN · 原生 Credits 与会话/ }).click();
          // A narrow page shows the conversation in place of the list and its tabs.
          await page.locator('[data-mobile-detail]').waitFor();
          const back = page.getByRole('button', { name: t('← 返回会话列表'), exact: true });
          if (await back.isVisible()) await back.click();
          await page.getByRole('tab', { name: t('用量'), exact: true }).click();
          await waitUsageSettled(page, t);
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
        run: async (page, { t }) => {
          await openPage(page, t, '设置');
          await page.getByRole('tab', { name: t('同步与备份') }).waitFor();
          await page.locator('.skeleton-page').first().waitFor({ state: 'detached' }).catch(() => {});
        },
      },
      {
        name: 'remote-hosts', daily: true, title: '设置 · 远程 SSH 主机内嵌子视图与鉴权失败', state: 'in-place remote host editor subview & auth failure',
        mockOpts: (theme) => ({ theme, remoteHosts: true }),
        run: async (page, { t }) => {
          await openPage(page, t, '设置');
          await page.getByRole('tab', { name: t('远程主机'), exact: true }).click();
          await page.getByRole('button', { name: `${t('编辑')} 开发环境 · 远程 SSH`, exact: true }).click();
          const form = page.getByRole('form', { name: t('编辑主机'), exact: true });
          await form.waitFor();
          const openDialogs = await page.evaluate(() => document.querySelectorAll('dialog[open]').length);
          if (openDialogs !== 1) throw new Error(`expected 1 open dialog for settings subview, got ${openDialogs}`);
          await page.evaluate(() => { window.__hostCapture.failure = true; });
          await form.getByRole('button', { name: t('测试连接'), exact: true }).click();
          await form.getByRole('status').filter({ hasText: 'Permission denied' }).waitFor();
        },
      },
      {
        name: 'write-recovery', daily: true, title: '远程写入恢复 · 核查部分提交结果', state: 'inspected partial write recovery dialog',
        mockOpts: (theme) => ({ theme, remoteHosts: true, writeRecovery: true }),
        run: async (page, { t }) => {
          await openPage(page, t, '首页');
          await page.getByRole('alert').getByRole('button', { name: t('写入恢复'), exact: true }).click();
          const recovery = page.getByRole('dialog', { name: t('远程写入与恢复'), exact: true });
          await recovery.getByRole('button', { name: t('核查实际结果'), exact: true }).click();
          await recovery.getByText(t('实际为提交后版本'), { exact: false }).waitFor();
        },
      },
      {
        name: 'settings-cli', daily: true, title: '设置 · CLI 工具（滚动中的吸顶行）', state: 'managed CLI list scrolled under its sticky heading',
        run: async (page, { width, t }) => {
          await openPage(page, t, '设置');
          await page.getByRole('tab', { name: t('CLI 工具'), exact: true }).click();
          const panel = page.getByRole('dialog', { name: t('设置'), exact: true });
          await panel.getByText('OpenCode').first().waitFor();
          // Five CLIs fit a tall dialog; a low window makes the list scroll under its heading.
          // With the low rows 560px already holds every CLI, so only 480px scrolls.
          // 480 exists to check the sticky heading; it is not a real window size.
          await page.setViewportSize({ width, height: 480 });
          const box = await panel.boundingBox();
          await page.mouse.move(box.x + box.width * 0.6, box.y + box.height / 2);
          await page.mouse.wheel(0, 130);
          await page.waitForFunction(() => [...document.querySelectorAll('dialog[open] *')].some((node) => node.scrollTop > 0));
        },
      },
      {
        name: 'settings-custom-agents', daily: true, title: '设置 · 自定义 Agent 空状态', state: 'custom agent empty state with one add button',
        run: async (page, { t }) => {
          await openPage(page, t, '设置');
          await page.getByRole('tab', { name: t('CLI 工具'), exact: true }).click();
          const add = page.getByRole('button', { name: t('添加自定义 Agent'), exact: true });
          await add.scrollIntoViewIfNeeded();
        },
      },
      {
        name: 'settings-launch', title: '设置 · 终端与启动模式', state: 'terminal & launch mode preferences',
        run: async (page, { t }) => {
          await openPage(page, t, '设置');
          await page.getByRole('tab', { name: t('终端与启动') }).click();
          await page.getByRole('region', { name: t('终端与启动模式') }).waitFor();
        },
      },
    ],
  },
};

export const uiAreaNames = Object.keys(uiAreaDefinitions);

export async function runUiAreaCapture({ area, browser, url, out, themes = ['light', 'dark'], widths = [1360], full = false, only = '', jobs = 3, locale = 'zh', invocation = `node scripts/capture-ui.mjs --${area}`, manifestName = `capture-ui-${area}-manifest.json`, sceneFilter = null }) {
  const def = uiAreaDefinitions[area];
  const language = captureLanguage(locale);
  const t = await captureText(language);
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
    const file = `${shotName}${localeSuffix(language)}.png`;
    const shot = { name: scene.name, title: scene.title, area, file, theme, width, locale: language, state: scene.state, pageErrors: [], overflow: false, actionError: null };
    let page = null;
    try {
      page = await browser.newPage({ viewport: captureViewport(width, 1000), locale: browserLocale(language), colorScheme: theme, reducedMotion: 'reduce' });
      page.setDefaultTimeout(30000);
      page.on('pageerror', (error) => shot.pageErrors.push(error.message));
      await page.clock.setFixedTime(FIXED_NOW);
      await page.addInitScript(mock, scene.mockOpts ? scene.mockOpts(theme) : theme);
      await installCaptureConfigurationProtocol(page);
      await page.addInitScript(installPromptFixtureBridge);
      if (scene.setup) await scene.setup(page, { theme, width, t });
      await page.goto(url);
      await page.getByText(t('正在读取本机设置')).waitFor({ state: 'hidden' }).catch(() => {});
      await page.evaluate((t) => { document.documentElement.dataset.theme = t; }, theme);
      await scene.run(page, { theme, width, t });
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
    locale: language,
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
    for (const locale of resolveCaptureLocales(argv)) {
      for (const area of selectedAreas) {
        const out = selectedAreas.length === 1 ? localeOut(outRoot, locale) : path.join(localeOut(outRoot, locale), area);
        const manifestName = flagArea ? `capture-ui-${flagArea}-manifest.json` : `capture-ui-${area}-manifest.json`;
        const sceneFilter = flagArea ? flagMap[flagArea].scenes ?? null : null;
        const manifest = await runUiAreaCapture({ area, browser, url: server.url, out, ...parsed, locale, manifestName, sceneFilter, invocation: ['node', 'scripts/capture-ui.mjs', ...argv].join(' ') });
        console.log(JSON.stringify({ area, locale, out, manifestName, imageCount: manifest.imageCount, failures: manifest.failures }, null, 2));
        if (!manifest.success) failed = true;
      }
    }
    if (failed) process.exitCode = 1;
  } finally {
    await browser?.close().catch(() => {});
    await server?.close().catch(() => {});
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  }
}
