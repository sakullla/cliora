import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { translationResources } from '@cliora/i18n/catalog';

export type MobileLocale = 'zh' | 'en';

const LOCALE_STORAGE_KEY = 'cliora.mobile.locale';

const zhMessages = {
  // Tabs & Navigation
  'app.title': 'Cliora Mobile',
  'tab.workbench': '工作台',
  'tab.overview': '总览',
  'tab.hosts': '主机',
  'common.back': '返回',
  'common.cancel': '取消',
  'common.confirm': '确认',
  'common.close': '关闭',
  'common.retry': '重试',
  'common.refresh': '刷新',
  'common.save': '保存',
  'common.edit': '编辑',
  'common.delete': '删除',
  'common.copy': '复制',
  'common.copied': '已复制',
  'common.loading': '加载中…',
  'common.local': '本机',
  'common.all': '全部',
  'common.expand': '展开',
  'common.collapse': '收起',
  'common.none': '无',
  'common.language': '界面语言',
  'common.switchLang': 'EN',

  // Permissions & Transport
  'perm.readonly': '只读监控',
  'perm.control': '完整控制',
  'transport.lan': 'LAN 直连',
  'transport.tailscale': 'Tailscale',
  'transport.tunnel': '外部隧道',
  'transport.relay': '自托管中继',
  'transport.offline': '未连接',

  // Connection Banner (3 explicit states + revoked)
  'conn.reconnecting.title': '手机断网 / 重连中',
  'conn.reconnecting.detail': '桌面任务可能仍在运行，恢复网络后将自动补齐期间消息与输出（第 {{count}} 次尝试）。',
  'conn.host_offline.title': '桌面主机已离线或休眠',
  'conn.host_offline.detail': '远程控制服务当前不可达，请确认桌面端处于运行状态或切换连接路径。',
  'conn.revoked.title': '该设备授权已被桌面端吊销',
  'conn.revoked.detail': '旧凭证已永久失效，请在桌面端重新生成配对码后再次配对。',
  'conn.session_ended.title': '当前会话已结束',
  'conn.session_ended.detail': '会话已停止运行，下方保留只读记录，可返回工作台或快捷新建会话。',
  'conn.retryNow': '立即重试',
  'conn.switchHost': '切换主机',
  'conn.pairAgain': '重新配对',

  // Workbench Home & Attention
  'wb.attentionTitle': '待处理优先',
  'wb.attentionEmpty': '暂无待处理阻塞项',
  'wb.sessionsTitle': '活跃会话',
  'wb.sessionsEmpty': '当前主机暂无活跃会话',
  'wb.unattachedTitle': '未附着的 SSH 远端会话',
  'wb.attachBtn': '附着接管',
  'wb.attaching': '正在附着…',
  'wb.quickLaunch': '新建 / 恢复',
  'wb.noHostTitle': '尚未配对 Cliora 桌面端',
  'wb.noHostDesc': '扫码或粘贴桌面端一次性配对码，建立端到端加密连接。',
  'wb.pairDesktop': '配对桌面主机',
  'wb.attn.secret_desktop_only': '需回桌面审密钥',
  'wb.attn.approval': '等待权限审批',
  'wb.attn.answer': '等待表单/回答',
  'wb.attn.failure': '运行异常',
  'wb.secretCardNotice': '安全红线：手机端严禁审批或读取 Prompt Secrets 原始值，请回到桌面端处理。',
  'wb.secretAliases': '请求别名：{{aliases}}',
  'wb.secretExpires': '剩余 {{time}}',
  'wb.pendingCount': '{{count}} 项待处理',
  'wb.kind.acp': 'ACP 对话',
  'wb.kind.pty': 'PTY 终端',
  'wb.state.running': '运行中',
  'wb.state.ready': '就绪',
  'wb.state.starting': '启动中',
  'wb.state.stopping': '停止中',
  'wb.state.waiting_permission': '等待审批',
  'wb.state.auth_required': '等待认证',
  'wb.state.closed': '已关闭',
  'wb.state.failed': '已失败',
  'wb.state.exited': '已退出',
  'wb.readonlyHint': '只读监控模式：可实时查看会话、Diff 与终端，写操作和审批已禁用。',

  // ACP Conversation
  'acp.tab.chat': '对话',
  'acp.tab.diff': '变更与回退',
  'acp.tab.queue': '队列',
  'acp.planTitle': '会话计划 ({{done}}/{{total}})',
  'acp.role.user': '你',
  'acp.role.agent': 'Agent',
  'acp.role.thought': '思考过程',
  'acp.role.session': '子会话',
  'acp.toolSteps': '工具过程',
  'acp.expandLong': '展开全文 ({{lines}} 行)',
  'acp.collapseLong': '收起长内容',
  'acp.truncated': '更早内容已截断',
  'acp.authRequired': '当前会话等待登录认证，请先在桌面端完成 CLI 认证后再继续发送。',
  'acp.endedHint': '会话已结束（{{reason}}），不可继续发送消息。',
  'acp.composerPlaceholder': '输入指令，或使用语音听写 / 上传图片…',
  'acp.send': '发送',
  'acp.enqueue': '加入队列',
  'acp.stop': '停止',
  'acp.voice': '语音',
  'acp.voiceListening': '听写中…',
  'acp.voiceFallback': '当前环境不支持浏览器语音听写，请直接点击输入框并调用手机系统键盘麦克风听写。',
  'acp.photo': '图片',
  'acp.attachError.capability_unsupported': '当前会话/CLI 不支持图片输入，已保留你输入的文本。',
  'acp.attachError.unsupported_mime': '仅支持 PNG、JPEG、GIF、WebP 图片，已保留已输入文本。',
  'acp.attachError.too_large': '单张图片不能超过 5 MiB，已保留已输入文本。',
  'acp.attachError.too_many': '单条消息最多附加 8 张图片，已保留已输入文本。',
  'acp.autoApprove': '自动批准',
  'acp.autoApproveLocked': '高危持久授权已锁定（需桌面端开启许可）',
  'acp.dockTitle': '待处理操作 ({{count}})',
  'acp.batchAllow': '批量允许一次 ({{count}})',
  'acp.batchReject': '批量拒绝一次 ({{count}})',
  'acp.ruleAlwaysAllow': '保存永久规则并允许',
  'acp.ruleLocked': '永久规则需在桌面端开启许可',
  'acp.access.title': '越界访问确认 ({{kind}})',
  'acp.access.once': '仅本次允许',
  'acp.access.session': '本会话允许',
  'acp.access.deny': '拒绝',
  'acp.elicitation.formTitle': '结构化表单回答',
  'acp.elicitation.urlTitle': '外部链接确认',
  'acp.elicitation.accept': '提交确认',
  'acp.elicitation.decline': '拒绝',
  'acp.elicitation.cancel': '取消',
  'acp.elicitation.required': '请填写必填字段：{{field}}',
  'acp.alreadySettled': '该待审批项已由另一端处理。',

  // ACP Diff & Rewind
  'diff.filesTitle': '变更文件 ({{count}})',
  'diff.empty': '当前工作区暂无未提交变更',
  'diff.unavailable': '变更视图不可用：{{reason}}',
  'diff.wrapOn': '折行：开',
  'diff.wrapOff': '折行：关',
  'diff.binary': '二进制文件，无法按文本展示 Diff。',
  'diff.hunkRewind': '回退此块',
  'diff.checkpointsTitle': 'Turn 检查点 ({{count}})',
  'diff.checkpointsEmpty': '暂无可回退的检查点',
  'diff.previewRewind': '预览并回退',
  'diff.undoTitle': '已执行回退',
  'diff.undoBtn': '撤销回退',
  'diff.confirmTitle': '确认回退工作区？',
  'diff.confirmUndoTitle': '确认撤销最近一次回退？',
  'diff.confirmDesc': '此操作将修改桌面端工作区文件，共影响 {{count}} 个文件：',
  'diff.confirmHunkDesc': '将回退文件 {{path}} 的第 {{start}} 行代码块（-{{oldCount}} / +{{newCount}}）。',
  'diff.confirmConflict': '警告：检测到 {{count}} 个文件存在外部修改冲突，请确认后再继续。',
  'diff.confirmExecute': '确认执行回退',
  'diff.confirmUndoExecute': '确认撤销回退',
  'diff.action.restore': '恢复',
  'diff.action.delete': '删除',
  'diff.revertedToast': '已回退检查点（恢复 {{restored}}，删除 {{deleted}}）。',
  'diff.hunkRevertedToast': '代码块回退完成：{{path}}',
  'diff.undoneToast': '已撤销回退，恢复 {{count}} 个文件。',
  'diff.readonlyRewind': '只读设备仅可审阅 Diff，无法触发回退或撤销。',

  // ACP Queue
  'queue.title': '排队消息 ({{count}})',
  'queue.paused': '队列已暂停',
  'queue.active': '队列运行中',
  'queue.pause': '暂停队列',
  'queue.resume': '恢复队列',
  'queue.empty': '暂无排队消息',
  'queue.addPlaceholder': '添加一条排队指令…',
  'queue.addBtn': '加入队列',
  'queue.sendNow': '立即插队发送',

  // PTY Terminal
  'pty.widthDesktop': '保持桌面列宽',
  'pty.widthMobile': '适配手机列宽',
  'pty.ownerDesktop': '桌面控制 · {{cols}}×{{rows}}',
  'pty.ownerThisMobile': '本机接管 · {{cols}}×{{rows}}',
  'pty.ownerOtherMobile': '另一手机接管 · {{cols}}×{{rows}}',
  'pty.truncatedNotice': '更早终端输出已超出重放缓冲窗口并被截断。',
  'pty.exitedNotice': '终端进程已退出（退出码：{{code}}），当前保留只读输出。',
  'pty.inputPlaceholder': '输入终端命令或按键…',
  'pty.sendLine': '发送',
  'pty.relaunch': '快捷重建',
  'pty.readonlyBanner': '只读监控模式：禁止向终端写入按键或调整桌面列宽。',

  // Quick Launch / Resume Sheet
  'launch.title': '快捷新建 / 恢复会话',
  'launch.modeNew': '新建会话',
  'launch.modeResume': '恢复历史',
  'launch.interactionAcp': 'ACP 对话',
  'launch.interactionPty': 'PTY 终端',
  'launch.hostLabel': '目标主机',
  'launch.projectLabel': '项目目录',
  'launch.worktreeLabel': 'Git 工作树',
  'launch.toolLabel': 'CLI 工具',
  'launch.presetLabel': 'ACP 预设',
  'launch.presetNone': '默认（不使用预设）',
  'launch.permLabel': '权限模式',
  'launch.permNormal': '标准模式 (Normal)',
  'launch.permYolo': 'YOLO 自动批准',
  'launch.yoloLocked': '需桌面端开启“允许手机持久规则/自动批准”后才可发起 YOLO 会话。',
  'launch.promptLabel': '初始提示词（可选）',
  'launch.promptPlaceholder': '例如：检查最近测试失败的原因并给出修复方案',
  'launch.resumeSelect': '选择要恢复的历史会话',
  'launch.resumeEmpty': '暂无可恢复的近期历史会话',
  'launch.submit': '立即启动',
  'launch.starting': '正在桌面端启动会话…',
  'launch.failed': '启动失败：{{error}}',
  'launch.readonlyDenied': '当前设备为只读监控权限，禁止新建或恢复会话。',

  // Overview (Read-only)
  'overview.title': '只读状态总览',
  'overview.tab.quota': '额度',
  'overview.tab.history': '历史',
  'overview.tab.usage': '用量',
  'overview.offlineBanner': '离线缓存 · 最后同步于 {{time}}（非实时数据）',
  'overview.freshness.fresh': '较新缓存',
  'overview.freshness.stale': '可能过期',
  'overview.freshness.expired': '已超过 24 小时',
  'overview.liveSynced': '已实时同步 · {{time}}',
  'overview.quotaEmpty': '暂无 CLI 额度信息',
  'overview.quotaRefresh': '刷新额度',
  'overview.quota.ok': '正常',
  'overview.quota.error': '查询失败',
  'overview.quota.unsupported': '不支持',
  'overview.quota.unconfigured': '未配置',
  'overview.quota.idle': '待查询',
  'overview.quota.unlimited': '无限制',
  'overview.quota.used': '已用 {{value}}',
  'overview.quota.remaining': '剩余 {{value}}',
  'overview.historySearch': '按关键词搜索历史会话…',
  'overview.historyEmpty': '未找到匹配的历史会话',
  'overview.historyDetailTitle': '历史会话只读回看',
  'overview.historyResume': '恢复此会话',
  'overview.historyMessages': '{{count}} 条消息',
  'overview.usageRange.7': '近 7 天',
  'overview.usageRange.30': '近 30 天',
  'overview.usageRange.all': '全部',
  'overview.usage.requests': '请求数',
  'overview.usage.sessions': '会话数',
  'overview.usage.tokens': '总 Tokens',
  'overview.usage.cost': '估算费用',
  'overview.usage.byTool': '按 CLI 工具分布',
  'overview.usage.byModel': '按模型分布',
  'overview.usageEmpty': '暂无用量统计数据',
  'overview.noCacheOffline': '桌面当前离线，且本机尚无该主机的离线总览缓存。',

  // Hosts & Pairing
  'hosts.title': '多桌面主机管理',
  'hosts.pairNew': '配对新桌面',
  'hosts.activeBadge': '当前主机',
  'hosts.switchBtn': '切换到此主机',
  'hosts.connectBtn': '连接',
  'hosts.disconnectBtn': '断开',
  'hosts.removeBtn': '移除主机',
  'hosts.removeConfirm': '确认移除已配对主机「{{name}}」？本地离线缓存也将被清除。',
  'hosts.routesTitle': '连接路径（直连优先）',
  'hosts.deviceTitle': '本机设备身份',
  'hosts.deviceName': '设备名称',
  'hosts.fingerprint': '公钥指纹',
  'hosts.securityTitle': '端到端安全边界',
  'hosts.securityBody': '全部业务载荷均采用 cliora-remote-v1（X25519 + Ed25519 + ChaCha20-Poly1305）端到端加密。无官方云中继、无云账号绑定；Prompt Secrets 仅在桌面审批，绝不向手机端传输任何密钥原文。',
  'pair.title': '配对 Cliora 桌面端',
  'pair.scanQr': '调用相机扫码',
  'pair.scanUnsupported': '当前预览环境无原生相机扫码插件，请粘贴桌面端生成的文本配对码（cliora-pair://v1/...）。',
  'pair.uriLabel': '文本配对码',
  'pair.uriPlaceholder': '粘贴 cliora-pair://v1/...',
  'pair.deviceNameLabel': '手机设备名称',
  'pair.previewTitle': '配对票据预览',
  'pair.previewHost': '桌面主机：{{name}}',
  'pair.previewFp': '主机指纹：{{fp}}',
  'pair.previewRoutes': '候选路径：{{routes}}',
  'pair.submit': '验证并完成加密配对',
  'pair.pairing': '正在完成双向加密配对…',
  'pair.error.pairing_expired': '配对码已过期，请在桌面端重新生成一次性配对码。',
  'pair.error.pairing_replayed': '该一次性配对码已被使用，请在桌面端重新生成。',
  'pair.error.pairing_invalid': '配对码格式无效或校验失败，请检查后重试。',

  // Local Notifications (R8)
  'notif.tapToOpen': '点击查看',
  'notif.dismiss': '关闭通知',
  'notif.hostNotFound': '未找到通知对应的桌面主机',
} as const;

export type MobileMessageKey = keyof typeof zhMessages;

const enMessages: Record<MobileMessageKey, string> = {
  // Tabs & Navigation
  'app.title': 'Cliora Mobile',
  'tab.workbench': 'Workbench',
  'tab.overview': 'Overview',
  'tab.hosts': 'Hosts',
  'common.back': 'Back',
  'common.cancel': 'Cancel',
  'common.confirm': 'Confirm',
  'common.close': 'Close',
  'common.retry': 'Retry',
  'common.refresh': 'Refresh',
  'common.save': 'Save',
  'common.edit': 'Edit',
  'common.delete': 'Delete',
  'common.copy': 'Copy',
  'common.copied': 'Copied',
  'common.loading': 'Loading…',
  'common.local': 'Local',
  'common.all': 'All',
  'common.expand': 'Expand',
  'common.collapse': 'Collapse',
  'common.none': 'None',
  'common.language': 'Language',
  'common.switchLang': '中文',

  // Permissions & Transport
  'perm.readonly': 'Read-only',
  'perm.control': 'Full Control',
  'transport.lan': 'LAN Direct',
  'transport.tailscale': 'Tailscale',
  'transport.tunnel': 'Tunnel',
  'transport.relay': 'Self-Hosted Relay',
  'transport.offline': 'Offline',

  // Connection Banner
  'conn.reconnecting.title': 'Phone Disconnected / Reconnecting',
  'conn.reconnecting.detail': 'Desktop tasks may still be running. Missed messages and output will catch up automatically (attempt {{count}}).',
  'conn.host_offline.title': 'Desktop Host Offline or Sleeping',
  'conn.host_offline.detail': 'Remote control service is unreachable. Check your desktop app or switch route/host.',
  'conn.revoked.title': 'Device Access Revoked by Desktop',
  'conn.revoked.detail': 'Stored credentials are permanently invalidated. Generate a new pairing code on desktop to pair again.',
  'conn.session_ended.title': 'Current Session Ended',
  'conn.session_ended.detail': 'This session is no longer running. Transcript remains read-only below.',
  'conn.retryNow': 'Retry Now',
  'conn.switchHost': 'Switch Host',
  'conn.pairAgain': 'Pair Again',

  // Workbench Home & Attention
  'wb.attentionTitle': 'Needs Attention',
  'wb.attentionEmpty': 'No pending blockers',
  'wb.sessionsTitle': 'Active Sessions',
  'wb.sessionsEmpty': 'No active sessions on this desktop',
  'wb.unattachedTitle': 'Unattached SSH Remote Sessions',
  'wb.attachBtn': 'Attach',
  'wb.attaching': 'Attaching…',
  'wb.quickLaunch': 'New / Resume',
  'wb.noHostTitle': 'No Paired Cliora Desktop',
  'wb.noHostDesc': 'Scan QR or paste a single-use pairing code from desktop to establish an E2EE link.',
  'wb.pairDesktop': 'Pair Desktop Host',
  'wb.attn.secret_desktop_only': 'Secret on Desktop',
  'wb.attn.approval': 'Approval Needed',
  'wb.attn.answer': 'Input Needed',
  'wb.attn.failure': 'Failed',
  'wb.secretCardNotice': 'Security red line: Mobile cannot approve or read raw Prompt Secrets. Return to your desktop to handle it.',
  'wb.secretAliases': 'Aliases: {{aliases}}',
  'wb.secretExpires': '{{time}} left',
  'wb.pendingCount': '{{count}} pending',
  'wb.kind.acp': 'ACP Chat',
  'wb.kind.pty': 'PTY Terminal',
  'wb.state.running': 'Running',
  'wb.state.ready': 'Ready',
  'wb.state.starting': 'Starting',
  'wb.state.stopping': 'Stopping',
  'wb.state.waiting_permission': 'Waiting Approval',
  'wb.state.auth_required': 'Auth Required',
  'wb.state.closed': 'Closed',
  'wb.state.failed': 'Failed',
  'wb.state.exited': 'Exited',
  'wb.readonlyHint': 'Read-only monitoring mode: viewing sessions, diffs, and terminals is allowed; writes and approvals are disabled.',

  // ACP Conversation
  'acp.tab.chat': 'Chat',
  'acp.tab.diff': 'Diff & Rewind',
  'acp.tab.queue': 'Queue',
  'acp.planTitle': 'Session Plan ({{done}}/{{total}})',
  'acp.role.user': 'You',
  'acp.role.agent': 'Agent',
  'acp.role.thought': 'Thinking',
  'acp.role.session': 'Subagent',
  'acp.toolSteps': 'Tool Step',
  'acp.expandLong': 'Expand ({{lines}} lines)',
  'acp.collapseLong': 'Collapse',
  'acp.truncated': 'Earlier output was truncated',
  'acp.authRequired': 'Session is waiting for CLI login authentication. Complete login on desktop before sending prompts.',
  'acp.endedHint': 'Session ended ({{reason}}). Sending new prompts is disabled.',
  'acp.composerPlaceholder': 'Type a prompt, dictate by voice, or attach photo…',
  'acp.send': 'Send',
  'acp.enqueue': 'Queue',
  'acp.stop': 'Stop',
  'acp.voice': 'Voice',
  'acp.voiceListening': 'Listening…',
  'acp.voiceFallback': 'Web Speech API is unavailable here. Tap the input field and use your mobile OS keyboard microphone dictation.',
  'acp.photo': 'Photo',
  'acp.attachError.capability_unsupported': 'This CLI session does not support image attachments. Your typed text was preserved.',
  'acp.attachError.unsupported_mime': 'Only PNG, JPEG, GIF, and WebP images are supported. Your typed text was preserved.',
  'acp.attachError.too_large': 'Image exceeds 5 MiB limit. Your typed text was preserved.',
  'acp.attachError.too_many': 'Maximum 8 images per prompt. Your typed text was preserved.',
  'acp.autoApprove': 'Auto-Approve',
  'acp.autoApproveLocked': 'Persistent rules / Auto-Approve locked on desktop',
  'acp.dockTitle': 'Pending Actions ({{count}})',
  'acp.batchAllow': 'Allow Once All ({{count}})',
  'acp.batchReject': 'Reject Once All ({{count}})',
  'acp.ruleAlwaysAllow': 'Save Permanent Rule & Allow',
  'acp.ruleLocked': 'Permanent rules locked by desktop setting',
  'acp.access.title': 'Workspace Access Request ({{kind}})',
  'acp.access.once': 'Allow Once',
  'acp.access.session': 'Allow Session',
  'acp.access.deny': 'Deny',
  'acp.elicitation.formTitle': 'Structured Form Request',
  'acp.elicitation.urlTitle': 'External URL Confirmation',
  'acp.elicitation.accept': 'Submit',
  'acp.elicitation.decline': 'Decline',
  'acp.elicitation.cancel': 'Cancel',
  'acp.elicitation.required': 'Required field missing: {{field}}',
  'acp.alreadySettled': 'This request was already settled on another device.',

  // ACP Diff & Rewind
  'diff.filesTitle': 'Changed Files ({{count}})',
  'diff.empty': 'No uncommitted changes in worktree',
  'diff.unavailable': 'Diff unavailable: {{reason}}',
  'diff.wrapOn': 'Wrap: On',
  'diff.wrapOff': 'Wrap: Off',
  'diff.binary': 'Binary file cannot be rendered as text diff.',
  'diff.hunkRewind': 'Rewind Hunk',
  'diff.checkpointsTitle': 'Turn Checkpoints ({{count}})',
  'diff.checkpointsEmpty': 'No turn checkpoints available',
  'diff.previewRewind': 'Preview & Rewind',
  'diff.undoTitle': 'Rewind Completed',
  'diff.undoBtn': 'Undo Rewind',
  'diff.confirmTitle': 'Confirm Workspace Rewind?',
  'diff.confirmUndoTitle': 'Confirm Undo Latest Rewind?',
  'diff.confirmDesc': 'This will modify files on your desktop workspace ({{count}} affected):',
  'diff.confirmHunkDesc': 'Rewind hunk at line {{start}} in {{path}} (-{{oldCount}} / +{{newCount}}).',
  'diff.confirmConflict': 'Warning: {{count}} file(s) have external modifications since the checkpoint.',
  'diff.confirmExecute': 'Confirm Rewind',
  'diff.confirmUndoExecute': 'Confirm Undo',
  'diff.action.restore': 'Restore',
  'diff.action.delete': 'Delete',
  'diff.revertedToast': 'Checkpoint reverted (restored {{restored}}, deleted {{deleted}}).',
  'diff.hunkRevertedToast': 'Hunk reverted in {{path}}.',
  'diff.undoneToast': 'Rewind undone across {{count}} file(s).',
  'diff.readonlyRewind': 'Read-only devices can review diffs but cannot rewind or undo checkpoints.',

  // ACP Queue
  'queue.title': 'Queued Prompts ({{count}})',
  'queue.paused': 'Queue Paused',
  'queue.active': 'Queue Active',
  'queue.pause': 'Pause Queue',
  'queue.resume': 'Resume Queue',
  'queue.empty': 'No queued prompts',
  'queue.addPlaceholder': 'Add a queued follow-up prompt…',
  'queue.addBtn': 'Add to Queue',
  'queue.sendNow': 'Send Now',

  // PTY Terminal
  'pty.widthDesktop': 'Keep Desktop Width',
  'pty.widthMobile': 'Fit Mobile Width',
  'pty.ownerDesktop': 'Desktop Width · {{cols}}×{{rows}}',
  'pty.ownerThisMobile': 'Mobile Width · {{cols}}×{{rows}}',
  'pty.ownerOtherMobile': 'Other Mobile · {{cols}}×{{rows}}',
  'pty.truncatedNotice': 'Earlier terminal output exceeded the replay buffer and was truncated.',
  'pty.exitedNotice': 'Terminal process exited (code {{code}}). Output remains read-only.',
  'pty.inputPlaceholder': 'Type terminal command or input…',
  'pty.sendLine': 'Send',
  'pty.relaunch': 'Relaunch',
  'pty.readonlyBanner': 'Read-only mode: typing into PTY and resizing desktop columns are disabled.',

  // Quick Launch / Resume Sheet
  'launch.title': 'Quick Launch / Resume',
  'launch.modeNew': 'New Session',
  'launch.modeResume': 'Resume History',
  'launch.interactionAcp': 'ACP Chat',
  'launch.interactionPty': 'PTY Terminal',
  'launch.hostLabel': 'Target Host',
  'launch.projectLabel': 'Project',
  'launch.worktreeLabel': 'Git Worktree',
  'launch.toolLabel': 'CLI Tool',
  'launch.presetLabel': 'ACP Preset',
  'launch.presetNone': 'Default (no preset)',
  'launch.permLabel': 'Permission Mode',
  'launch.permNormal': 'Normal',
  'launch.permYolo': 'YOLO Auto-Approve',
  'launch.yoloLocked': 'Enable "Allow persistent rules / autoApprove" on desktop to launch YOLO sessions.',
  'launch.promptLabel': 'Initial Prompt (optional)',
  'launch.promptPlaceholder': 'e.g. Investigate the latest failing test and propose a fix',
  'launch.resumeSelect': 'Select a recent session to resume',
  'launch.resumeEmpty': 'No recent history sessions available to resume',
  'launch.submit': 'Launch Now',
  'launch.starting': 'Starting session on desktop…',
  'launch.failed': 'Launch failed: {{error}}',
  'launch.readonlyDenied': 'Read-only devices cannot launch or resume write sessions.',

  // Overview
  'overview.title': 'Read-Only Overview',
  'overview.tab.quota': 'Quota',
  'overview.tab.history': 'History',
  'overview.tab.usage': 'Usage',
  'overview.offlineBanner': 'Offline Cache · Last synced at {{time}} (not live)',
  'overview.freshness.fresh': 'Recent cache',
  'overview.freshness.stale': 'May be stale',
  'overview.freshness.expired': 'Older than 24h',
  'overview.liveSynced': 'Live synced · {{time}}',
  'overview.quotaEmpty': 'No CLI quota entries available',
  'overview.quotaRefresh': 'Refresh Quota',
  'overview.quota.ok': 'OK',
  'overview.quota.error': 'Error',
  'overview.quota.unsupported': 'Unsupported',
  'overview.quota.unconfigured': 'Not Configured',
  'overview.quota.idle': 'Idle',
  'overview.quota.unlimited': 'Unlimited',
  'overview.quota.used': 'Used {{value}}',
  'overview.quota.remaining': 'Remaining {{value}}',
  'overview.historySearch': 'Search history by keyword…',
  'overview.historyEmpty': 'No matching history sessions',
  'overview.historyDetailTitle': 'Read-Only History Reader',
  'overview.historyResume': 'Resume Session',
  'overview.historyMessages': '{{count}} msgs',
  'overview.usageRange.7': '7 Days',
  'overview.usageRange.30': '30 Days',
  'overview.usageRange.all': 'All Time',
  'overview.usage.requests': 'Requests',
  'overview.usage.sessions': 'Sessions',
  'overview.usage.tokens': 'Total Tokens',
  'overview.usage.cost': 'Est. Cost',
  'overview.usage.byTool': 'By CLI Tool',
  'overview.usage.byModel': 'By Model',
  'overview.usageEmpty': 'No usage report data available',
  'overview.noCacheOffline': 'Desktop is offline and no cached overview snapshot is stored for this host.',

  // Hosts & Pairing
  'hosts.title': 'Desktop Hosts',
  'hosts.pairNew': 'Pair New Desktop',
  'hosts.activeBadge': 'Active',
  'hosts.switchBtn': 'Switch to Host',
  'hosts.connectBtn': 'Connect',
  'hosts.disconnectBtn': 'Disconnect',
  'hosts.removeBtn': 'Remove Host',
  'hosts.removeConfirm': 'Remove paired host "{{name}}"? Its offline overview cache will also be deleted.',
  'hosts.routesTitle': 'Connection Routes (Direct First)',
  'hosts.deviceTitle': 'This Device Identity',
  'hosts.deviceName': 'Device Name',
  'hosts.fingerprint': 'Public Key Fingerprint',
  'hosts.securityTitle': 'End-to-End Security Boundary',
  'hosts.securityBody': 'All payloads use cliora-remote-v1 E2EE (X25519 + Ed25519 + ChaCha20-Poly1305). Zero official cloud relay or account lock-in; Prompt Secrets stay desktop-only and raw secret values are never transmitted.',
  'pair.title': 'Pair Cliora Desktop',
  'pair.scanQr': 'Scan QR with Camera',
  'pair.scanUnsupported': 'Native camera QR scanner is unavailable in web preview. Paste the desktop text pairing code (cliora-pair://v1/...).',
  'pair.uriLabel': 'Text Pairing Code',
  'pair.uriPlaceholder': 'Paste cliora-pair://v1/...',
  'pair.deviceNameLabel': 'Mobile Device Name',
  'pair.previewTitle': 'Pairing Ticket Preview',
  'pair.previewHost': 'Desktop Host: {{name}}',
  'pair.previewFp': 'Fingerprint: {{fp}}',
  'pair.previewRoutes': 'Routes: {{routes}}',
  'pair.submit': 'Verify & Pair Encrypted',
  'pair.pairing': 'Completing mutual E2EE pairing…',
  'pair.error.pairing_expired': 'Pairing code expired. Generate a fresh single-use code on desktop.',
  'pair.error.pairing_replayed': 'This single-use pairing code was already used. Generate a new one on desktop.',
  'pair.error.pairing_invalid': 'Invalid pairing code or verification failed. Check the code and try again.',

  // Local Notifications (R8)
  'notif.tapToOpen': 'Tap to open',
  'notif.dismiss': 'Dismiss notification',
  'notif.hostNotFound': 'Desktop host for notification not found',
};

const dictionaries: Record<MobileLocale, Record<MobileMessageKey, string>> = {
  zh: zhMessages,
  en: enMessages,
};

function detectInitialLocale(): MobileLocale {
  if (typeof window !== 'undefined') {
    const param = new URLSearchParams(window.location.search).get('lang');
    if (param === 'zh' || param === 'en') return param;
    const saved = window.localStorage.getItem(LOCALE_STORAGE_KEY);
    if (saved === 'zh' || saved === 'en') return saved;
    const nav = (window.navigator?.language ?? '').toLowerCase();
    if (nav.startsWith('en')) return 'en';
  }
  return 'zh';
}

type MobileI18nContextValue = {
  locale: MobileLocale;
  setLocale: (next: MobileLocale) => void;
  toggleLocale: () => void;
  t: (key: MobileMessageKey, vars?: Record<string, string | number | null | undefined>) => string;
  sharedCommon: (key: string, fallback?: string) => string;
  formatTimestamp: (unixSecsOrMs: number | null | undefined) => string;
};

const MobileI18nContext = createContext<MobileI18nContextValue | null>(null);

export function MobileI18nProvider({ children }: { children: React.ReactNode }) {
  const [locale, setLocaleState] = useState<MobileLocale>(detectInitialLocale);

  const setLocale = useCallback((next: MobileLocale) => {
    setLocaleState(next);
    if (typeof window !== 'undefined') {
      window.localStorage.setItem(LOCALE_STORAGE_KEY, next);
      document.documentElement.lang = next === 'zh' ? 'zh-CN' : 'en';
    }
  }, []);

  useEffect(() => {
    document.documentElement.lang = locale === 'zh' ? 'zh-CN' : 'en';
  }, [locale]);

  const toggleLocale = useCallback(() => {
    setLocale(locale === 'zh' ? 'en' : 'zh');
  }, [locale, setLocale]);

  const t = useCallback(
    (key: MobileMessageKey, vars?: Record<string, string | number | null | undefined>) => {
      let text = dictionaries[locale][key] ?? zhMessages[key] ?? key;
      if (vars) {
        for (const [varName, value] of Object.entries(vars)) {
          text = text.replaceAll(`{{${varName}}}`, String(value ?? ''));
        }
      }
      return text;
    },
    [locale],
  );

  /** Reuses zero-Tauri shared desktop catalog strings (`src/i18n/catalog.ts`) when needed. */
  const sharedCommon = useCallback(
    (key: string, fallback = '') => {
      const commonDict = translationResources[locale]?.translation?.common as Record<string, unknown> | undefined;
      const val = commonDict?.[key];
      return typeof val === 'string' ? val : fallback;
    },
    [locale],
  );

  const formatTimestamp = useCallback(
    (unixSecsOrMs: number | null | undefined) => {
      if (!unixSecsOrMs || !Number.isFinite(unixSecsOrMs)) return '—';
      const ms = unixSecsOrMs > 1e12 ? unixSecsOrMs : unixSecsOrMs * 1000;
      const d = new Date(ms);
      return d.toLocaleString(locale === 'zh' ? 'zh-CN' : 'en-US', {
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      });
    },
    [locale],
  );

  const value = useMemo<MobileI18nContextValue>(
    () => ({ locale, setLocale, toggleLocale, t, sharedCommon, formatTimestamp }),
    [locale, setLocale, toggleLocale, t, sharedCommon, formatTimestamp],
  );

  return <MobileI18nContext.Provider value={value}>{children}</MobileI18nContext.Provider>;
}

export function useMobileI18n(): MobileI18nContextValue {
  const ctx = useContext(MobileI18nContext);
  if (!ctx) throw new Error('useMobileI18n must be used within MobileI18nProvider');
  return ctx;
}
