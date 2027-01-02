import type { TFunction } from 'i18next';
import type { IconName } from '../../components/Icon';

export type SettingsTab = 'general' | 'tools' | 'launch' | 'worktrees' | 'hosts' | 'mobile' | 'migration';

export type SettingsSearchEntry = {
  id: string;
  category: SettingsTab;
  categoryLabel: string;
  categoryIcon: IconName;
  title: string;
  description: string;
  keywords: string;
  anchorId: string;
  toolId?: string;
  toolQuery?: string;
};

const categoryIcons: Record<SettingsTab, IconName> = {
  general: 'sliders',
  tools: 'plug',
  launch: 'terminal',
  worktrees: 'gitWorktree',
  hosts: 'server',
  mobile: 'smartphone',
  migration: 'migration',
};

export function buildSettingsSearchEntries(
  t: TFunction,
  tools: ReadonlyArray<{ id: string; name: string }>,
  nativeAvailable: boolean,
  mobileRemoteEnabled = true,
): SettingsSearchEntry[] {
  const catLabel = (id: SettingsTab) => t(`settings.categories.${id}`);
  const item = (
    id: string,
    category: SettingsTab,
    title: string,
    description: string,
    anchorId: string,
    keywords: string,
    extra?: { toolId?: string; toolQuery?: string },
  ): SettingsSearchEntry => ({
    id,
    category,
    categoryLabel: catLabel(category),
    categoryIcon: categoryIcons[category],
    title,
    description,
    anchorId,
    keywords,
    ...extra,
  });

  const base: SettingsSearchEntry[] = [
    item(
      'general-theme',
      'general',
      t('settings.theme.label'),
      `${t('settings.appearance.description')} ${t('settings.theme.hint')}`,
      'settings-interface',
      'theme appearance dark light system 主题 外观 配色 深色 浅色 跟随系统 暗黑',
    ),
    item(
      'general-density',
      'general',
      t('settings.density.label'),
      t('settings.density.hint'),
      'settings-interface',
      'density interface size scale compact standard relaxed comfortable spacing 1080p 界面密度 密度 紧凑 标准 宽松 自动 间距 大小 缩放 控件',
    ),
    item(
      'general-language',
      'general',
      t('settings.language.label'),
      t('settings.language.description'),
      'settings-interface',
      'language locale chinese english zh en 语言 界面语言 中文 英文 多语言',
    ),
    ...(nativeAvailable ? [
      item(
        'general-update',
        'general',
        t('settings.update.title'),
        t('settings.update.description'),
        'app-update',
        'update upgrade version release notes check 更新 升级 版本 检查更新 新版本',
      ),
      item(
        'general-advanced-keep-awake',
        'general',
        t('settings.advanced.keepAwake'),
        `${t('settings.advanced.title')} · ${t('settings.advanced.keepAwakeHint')}`,
        'settings-advanced',
        'advanced keep awake sleep idle power generating caffeinate 高级 阻止休眠 防止睡眠 休眠 睡眠 电源 生成 保持唤醒',
      ),
      item(
        'general-advanced-permission-rules',
        'general',
        t('settings.advanced.rulesTitle'),
        `${t('settings.advanced.title')} · ${t('settings.advanced.rulesHint')}`,
        'settings-advanced',
        'advanced always allow rule rules permission approval auto approve 高级 始终允许 规则 审批 授权 权限 自动允许',
      ),
      item(
        'general-tray',
        'general',
        t('settings.terminal.tray'),
        t('settings.terminal.trayAvailable'),
        'settings-tray',
        'tray close quit exit background 托盘 关闭 完全退出 退出 后台运行',
      ),
    ] : []),
    item(
      'general-notifications',
      'general',
      t('settings.notifications.title'),
      t('settings.notifications.description'),
      'settings-notifications',
      'notification notify alert badge dnd quiet hours shortcut 通知 提醒 角标 免打扰 安静 快捷键 系统通知',
    ),
    item(
      'general-shortcuts',
      'general',
      t('settings.shortcuts.label'),
      t('settings.shortcuts.hint'),
      'settings-other',
      'shortcut keyboard hotkey keybinding 快捷键 键盘 按键 热键',
    ),
    item(
      'general-onboarding',
      'general',
      t('settings.onboarding.label'),
      t('settings.onboarding.hint'),
      'settings-other',
      'onboarding guide welcome checklist 上手引导 新手引导 首次使用 三步清单',
    ),
    item(
      'tools-managed',
      'tools',
      t('settings.managed.title'),
      `${t('settings.managed.description')} ${t('settings.icons.description')}`,
      'settings-managed',
      'cli tools managed enable disable icon custom logo 工具 启用 隐藏 显示 自定义图标 图标',
    ),
    ...(nativeAvailable ? [
      item(
        'hosts-acp-custom-agents',
        'tools',
        t('settings.acpCustomAgents.title'),
        t('settings.acpCustomAgents.description'),
        'acp-custom-agents-settings',
        'custom acp agent stdio registry npx uvx 自定义 代理 注册表 商店 握手',
      ),
    ] : []),
    item(
      'launch-terminal',
      'launch',
      t('settings.terminal.title'),
      `${t('settings.terminal.launchHint')} ${t('settings.terminal.cliModeHint')}`,
      'settings-terminal',
      'terminal launch workbench powershell cmd iterm tabby custom script yolo mode 启动 终端 工作台 外部终端 自定义命令 默认模式 普通模式 YOLO',
    ),
    ...(nativeAvailable ? [
      item(
        'launch-agent-teams',
        'launch',
        t('settings.agentTeams.title'),
        `${t('settings.agentTeams.description')} ${t('settings.agentTeams.autoResumeTitle')}`,
        'settings-agent-teams',
        'agent team teams multi session collaborate auto resume restart recover worktree 团队 多会话 协作 分工 自动恢复 重启 恢复 工作树',
      ),
    ] : []),
    item(
      'launch-display',
      'launch',
      t('settings.terminal.display'),
      t('settings.terminal.displayHint'),
      'settings-terminal-display',
      'terminal display font size line height spacing density cursor blink sound bell chime colors dark light 终端显示 配色 字号 行距 光标 闪烁 提示音',
    ),
    item(
      'worktrees-launch',
      'worktrees',
      t('settings.worktrees.launchTitle'),
      t('settings.worktrees.launchDescription'),
      'settings-worktree-launch',
      'worktree start location direct branch git 工作树 启动位置 直接开始 新建工作树 分支',
    ),
    item(
      'worktrees-prepare',
      'worktrees',
      t('settings.worktrees.prepareTitle'),
      t('settings.worktrees.prepareDescription'),
      'settings-worktree-prepare',
      'worktree prepare command setup repository npm install default base branch trunk 准备命令 仓库 初始化 依赖 默认基点 默认分支 基点 主干',
    ),
    item(
      'worktrees-ledger',
      'worktrees',
      t('settings.worktrees.ledgerTitle'),
      t('settings.worktrees.ledgerDescription'),
      'settings-worktree-ledger',
      'worktree ledger cleanup remove stale branch 工作树清理 移除失效记录 分支清理',
    ),
    item(
      'hosts-ssh',
      'hosts',
      t('settings.remoteSsh.hostsTitle'),
      `${t('settings.remoteSsh.description')} ${t('settings.remoteSsh.hostsDescription')}`,
      'settings-remote',
      'remote ssh host server key password port address 远程 主机 服务器 连接 密钥 密码 端口 测试连接',
    ),
    item(
      'hosts-acp-endpoints',
      'hosts',
      t('settings.acpEndpoints.title'),
      t('settings.acpEndpoints.description'),
      'acp-endpoint-settings',
      'acp endpoint http ws websocket remote bearer token 端点 远端 协议 地址 令牌 测试连接',
    ),
    ...(nativeAvailable ? [
      item(
        'mobile-remote-service',
        'mobile',
        t('settings.mobileRemote.title'),
        mobileRemoteEnabled
          ? `${t('settings.mobileRemote.description')} ${t('settings.mobileRemote.keepAwakeLabel')}`
          : t('settings.mobileRemote.description'),
        'settings-mobile-service',
        mobileRemoteEnabled
          ? 'mobile phone remote control companion ios android keep awake 手机 远程控制 伴侣 防休眠 休眠'
          : 'mobile phone remote control companion ios android 手机 远程控制 伴侣',
      ),
      ...(mobileRemoteEnabled ? [
        item(
          'mobile-remote-devices',
          'mobile',
          t('settings.mobileRemote.devicesTitle'),
          t('settings.mobileRemote.devicesDescription'),
          'settings-mobile-devices',
          'mobile pair qr code device revoke readonly control 配对 二维码 文本码 设备 吊销 只读 控制',
        ),
        item(
          'mobile-remote-security',
          'mobile',
          t('settings.mobileRemote.securityTitle'),
          `${t('settings.mobileRemote.persistentRulesLabel')} ${t('settings.mobileRemote.secretRedlineTitle')}`,
          'settings-mobile-security',
          'mobile security autoapprove yolo persistent rules secrets redline audit 安全 持久规则 密钥 红线 审计 日志',
        ),
        item(
          'mobile-remote-network',
          'mobile',
          t('settings.mobileRemote.networkTitle'),
          t('settings.mobileRemote.networkDescription'),
          'settings-mobile-network',
          'mobile lan tailscale tunnel cloudflare relay e2ee ws 局域网 隧道 中继 端到端加密',
        ),
        item(
          'mobile-remote-notify',
          'mobile',
          t('settings.mobileRemote.notifyTitle'),
          t('settings.mobileRemote.notifyDescription'),
          'settings-mobile-notify',
          'mobile offline notify notification webhook ntfy bark push alert 离线 通知 提醒 推送 脱敏',
        ),
      ] : []),
    ] : []),
    item(
      'migration-webdav',
      'migration',
      t('settings.webdav.title'),
      t('settings.webdav.description'),
      'webdav-sync-section',
      'webdav sync cloud auto conflict backup migration 同步 迁移 云端 自动同步 冲突 备份 坚果云 nextcloud',
    ),
    item(
      'migration-bundle',
      'migration',
      t('settings.migration.cardTitle'),
      t('settings.migration.cardDetail'),
      'portable-bundle-section',
      'bundle export import restore passphrase backup migration cliora 加密配置包 导出 恢复 备份 换电脑 口令 迁移',
    ),
  ];

  const dynamicTools = tools.map((tool) => item(
    `tool-${tool.id}`,
    'tools',
    tool.name,
    `${t('settings.managed.title')} · ${t('settings.icons.title')}`,
    'settings-managed',
    `${tool.id} ${tool.name} cli tool icon 工具 图标`,
    { toolId: tool.id, toolQuery: tool.name },
  ));

  return [...base, ...dynamicTools];
}

function scoreEntry(entry: SettingsSearchEntry, needle: string): number {
  const title = entry.title.toLowerCase();
  const category = entry.categoryLabel.toLowerCase();
  const desc = entry.description.toLowerCase();
  const keywords = entry.keywords.toLowerCase();

  if (title === needle) return 120;
  if (title.startsWith(needle)) return 95;
  if (title.includes(needle)) return 80;
  if (category === needle || category.includes(needle)) return 68;
  if (keywords.split(/\s+/).some((word) => word === needle)) return 64;
  if (keywords.includes(needle)) return 52;
  if (desc.includes(needle)) return 38;

  const haystack = `${title} ${category} ${desc} ${keywords}`;
  const tokens = needle.split(/\s+/).filter(Boolean);
  if (tokens.length > 1 && tokens.every((token) => haystack.includes(token))) {
    return 30 + tokens.filter((token) => title.includes(token)).length * 12;
  }
  return 0;
}

export function filterSettingsSearchEntries(entries: ReadonlyArray<SettingsSearchEntry>, query: string): SettingsSearchEntry[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  return entries
    .map((entry, order) => ({ entry, order, score: scoreEntry(entry, needle) }))
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score || a.order - b.order)
    .map((item) => item.entry);
}
