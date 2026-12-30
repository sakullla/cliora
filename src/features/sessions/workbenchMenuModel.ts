import type { IconName } from '../../components/Icon';

export type MenuBadgeTone = 'default' | 'accent' | 'warning';

export type WorkbenchMenuAction = {
  kind: 'action';
  id: string;
  label: string;
  /** A second, wrapping line under the label. */
  detail?: string;
  icon: IconName;
  onSelect?: () => void;
  disabled?: boolean;
  danger?: boolean;
  checked?: boolean;
  ariaPressed?: boolean;
  ariaDescription?: string;
  title?: string;
  shortcut?: string;
  badge?: string | number;
  badgeTone?: MenuBadgeTone;
  ellipsis?: boolean;
  keepOpen?: boolean;
  dataAttrs?: Record<string, string>;
};

export type WorkbenchMenuSubmenu = {
  kind: 'submenu';
  id: string;
  label: string;
  icon: IconName;
  items: WorkbenchMenuNode[];
  badge?: string | number;
  badgeTone?: MenuBadgeTone;
  disabled?: boolean;
  title?: string;
  dataAttrs?: Record<string, string>;
};

export type WorkbenchMenuDivider = {
  kind: 'divider';
  id: string;
};

export type WorkbenchMenuNode = WorkbenchMenuAction | WorkbenchMenuSubmenu | WorkbenchMenuDivider;

export type MenuRect = {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
};

export type MenuSize = {
  width: number;
  height: number;
};

export type ViewportSize = {
  width: number;
  height: number;
};

export type MenuPoint = {
  left: number;
  top: number;
};

export type SubmenuPosition = MenuPoint & {
  side: 'right' | 'left';
};

export type StageMoreMenuLabels = {
  interrupt?: string;
  gridLayout?: string;
  focusMode?: string;
  focusHint?: string;
  acpHistoryOpen: string;
  acpForkConversation: string;
  acpForkConversationHint: string;
  acpNewWithSummary: string;
  acpNewWithSummaryHint: string;
  acpNewConversation: string;
  cloneSession: string;
  restartSession: string;
  restartHint: string;
  acpFallbackTerminal: string;
  acpExportMarkdown: string;
  acpDiagnosticsLabel: string;
  acpDiagnosticsBadge?: string;
  acpRevokeGrants?: string;
  handoffSession?: string;
  createSubmenuLabel?: string;
  moreSubmenuLabel?: string;
  menuAppearance: string;
  menuShortcuts: string;
  /** The conversation's "show detailed process" switch (ADR-4). */
  acpDetailView?: string;
  /** A finished plan leaves the conversation and is read from here. */
  acpPlan?: string;
  acpDetailViewHint?: string;
  findLabel?: string;
  findShortcut?: string;
  companionTerminal?: string;
  companionTerminalShortcut?: string;
  continueOnMobile?: string;
  continueOnMobileHint?: string;
  closeLabel: string;
  closeHint?: string;
};

export type StageMoreMenuCallbacks = {
  onInterrupt?: () => void;
  onGridLayout?: () => void;
  onToggleFocusMode?: () => void;
  onHistory?: () => void;
  onFork?: () => void;
  onSummary?: () => void;
  onNewConversation?: () => void;
  onCloneSession?: () => void;
  onRestartSession?: () => void;
  onCloneOrRestart?: () => void;
  onHandoff?: () => void;
  onFallbackTerminal?: () => void;
  onExportMarkdown?: () => void;
  onDiagnostics?: () => void;
  onRevokeGrants?: () => void;
  onAppearance?: () => void;
  onShortcuts?: () => void;
  onToggleDetailView?: () => void;
  onShowPlan?: () => void;
  onFind?: () => void;
  onToggleCompanionTerminal?: () => void;
  onContinueOnMobile?: () => void;
  onClose?: () => void;
};

/** The key that switches the detailed process, the same on every platform (ADR-4). */
export const ACP_DETAIL_VIEW_SHORTCUT = 'Ctrl+O';

export type StageMoreMenuContext = {
  isAcp: boolean;
  acpIsLive: boolean;
  declaredList: boolean;
  declaredFork: boolean;
  diagnosticsCount: number;
  /** Number of active session grants that can be revoked from the menu. */
  grantsCount?: number;
  running: boolean;
  busy: boolean;
  isRemote?: boolean;
  canHandoff?: boolean;
  /** Whether the conversation shows its detailed process; absent outside a conversation
   *  view, which then offers no switch. */
  detailView?: boolean;
  /** Progress of a finished plan ("3/3"); absent while the plan still shows its own line. */
  finishedPlan?: string;
  /** Stage header tools integrated into the More menu (R13). */
  findOpen?: boolean;
  canCompanionTerminal?: boolean;
  companionOpen?: boolean;
  canContinueOnMobile?: boolean;
  /** A running terminal takes Ctrl+C from here; its quick input is in the title bar. */
  canInterrupt?: boolean;
  /** The pane layout, present once there are two sessions or a split. */
  gridLayout?: {
    /** Panes on screen ("2"), or on screen and saved while the window is too narrow ("1/4"). */
    badge?: string;
    /** The badge in words. */
    panes?: string;
    hint?: string;
    /** The window is too narrow for the split, which the entry then says in a line of its own. */
    collapsed?: boolean;
  };
  focusMode?: boolean;
  labels: StageMoreMenuLabels;
  callbacks?: StageMoreMenuCallbacks;
};

export type SessionRowMenuLabels = {
  pinLabel: string;
  starLabel?: string;
  renameSession: string;
  archiveLabel?: string;
  openBeside?: string;
  handoffSession?: string;
  moreSubmenuLabel?: string;
  continueOnMobile?: string;
  copyPath?: string;
  acpExportMarkdown?: string;
  closeLabel: string;
  closeHint?: string;
};

export type SessionRowMenuCallbacks = {
  onTogglePin?: () => void;
  onToggleStar?: () => void;
  onRename?: () => void;
  onToggleArchive?: () => void;
  onOpenBeside?: () => void;
  onHandoff?: () => void;
  onContinueOnMobile?: () => void;
  onCopyPath?: () => void;
  onExportMarkdown?: () => void;
  onClose?: () => void;
};

export type SessionRowMenuContext = {
  isAcp: boolean;
  busy: boolean;
  hasDirectory: boolean;
  pinned: boolean;
  starred?: boolean;
  archived?: boolean;
  canOpenBeside: boolean;
  canHandoff?: boolean;
  labels: SessionRowMenuLabels;
  callbacks?: SessionRowMenuCallbacks;
};

/**
 * Recursively prunes declarative menu nodes:
 * - Drops empty submenus (0 non-divider entries).
 * - Promotes any submenu with exactly 1 non-divider entry up to the parent level.
 * - Strips leading, trailing, and consecutive dividers.
 */
export function pruneMenuNodes(nodes: readonly WorkbenchMenuNode[]): WorkbenchMenuNode[] {
  const expanded: WorkbenchMenuNode[] = [];

  for (const node of nodes) {
    if (node.kind === 'divider' || node.kind === 'action') {
      expanded.push(node);
      continue;
    }

    const prunedChildren = pruneMenuNodes(node.items);
    const effective = prunedChildren.filter((child) => child.kind !== 'divider');
    if (effective.length === 0) continue;
    if (effective.length === 1) {
      expanded.push(effective[0]);
      continue;
    }
    expanded.push({ ...node, items: prunedChildren });
  }

  const cleaned: WorkbenchMenuNode[] = [];
  for (const node of expanded) {
    if (node.kind === 'divider') {
      if (cleaned.length === 0) continue;
      if (cleaned[cleaned.length - 1].kind === 'divider') continue;
    }
    cleaned.push(node);
  }
  while (cleaned.length > 0 && cleaned[cleaned.length - 1].kind === 'divider') {
    cleaned.pop();
  }

  return cleaned;
}

/** Counts interactive top-level entries (actions + submenus, excluding dividers). */
export function countTopLevelEntries(nodes: readonly WorkbenchMenuNode[]): number {
  let count = 0;
  for (const node of nodes) {
    if (node.kind !== 'divider') count += 1;
  }
  return count;
}

/** Flattens every reachable action across top-level items and nested submenus. */
export function flattenMenuActions(nodes: readonly WorkbenchMenuNode[]): WorkbenchMenuAction[] {
  const actions: WorkbenchMenuAction[] = [];
  for (const node of nodes) {
    if (node.kind === 'action') {
      actions.push(node);
    } else if (node.kind === 'submenu') {
      actions.push(...flattenMenuActions(node.items));
    }
  }
  return actions;
}

/**
 * Ordered responsibility groups of the stage `···` ("More") menu (R13, ADR-8):
 * 1. conversation — find, history, and a focused "New & derive" submenu
 * 2. tools — IDE, companion terminal, and a lean "View & settings" submenu
 * 3. danger — destructive close always forms the last group
 */
export const STAGE_MENU_GROUPS = ['conversation', 'tools', 'danger'] as const;
export type StageMenuGroup = typeof STAGE_MENU_GROUPS[number];

/**
 * Builds the redesigned stage `···` ("More") menu (R13, ADR-8):
 * - Separates responsibilities cleanly from the session-rail menu and visible top-bar controls
 *   (removes split, global inbox, outline, Twiglane, worktree setup, copy path, open folder,
 *   pin/rename/archive, clone-beside, auto-approve, delete-history, and end-turn).
 * - Holds what the one-line title bar has no room for: Ctrl+C, the pane layout and focus mode.
 * - Keeps level 1 concise (<= 9 entries) and eliminates the old 18-item catch-all submenu.
 * - Every icon is used at most once across the menu.
 */
export function buildStageMoreMenu(ctx: StageMoreMenuContext): WorkbenchMenuNode[] {
  const { labels, callbacks } = ctx;
  const nodes: WorkbenchMenuNode[] = [];
  const group = (id: StageMenuGroup) => nodes.push({ kind: 'divider', id: `stage-group-${id}` });

  // Group 1: Current conversation / session & derivation.
  group('conversation');
  if (labels.findLabel) {
    nodes.push({
      kind: 'action',
      id: 'find-session',
      label: labels.findLabel,
      icon: 'search',
      checked: ctx.findOpen,
      ariaPressed: ctx.findOpen,
      shortcut: labels.findShortcut,
      dataAttrs: { 'data-stage-menu-find': '' },
      onSelect: callbacks?.onFind,
    });
  }
  if (ctx.canInterrupt && labels.interrupt) {
    nodes.push({
      kind: 'action',
      id: 'terminal-interrupt',
      label: labels.interrupt,
      icon: 'ban',
      dataAttrs: { 'data-stage-menu-interrupt': '' },
      onSelect: callbacks?.onInterrupt,
    });
  }
  if (ctx.isAcp && (ctx.acpIsLive || ctx.declaredList)) {
    nodes.push({
      kind: 'action',
      id: 'acp-history',
      label: labels.acpHistoryOpen,
      icon: 'clock',
      dataAttrs: { 'data-acp-menu-history': '' },
      onSelect: callbacks?.onHistory,
    });
  }

  if (ctx.isAcp && ctx.finishedPlan && labels.acpPlan) {
    nodes.push({
      kind: 'action',
      id: 'acp-plan',
      label: labels.acpPlan,
      icon: 'check',
      badge: ctx.finishedPlan,
      dataAttrs: { 'data-acp-menu-plan': '' },
      onSelect: callbacks?.onShowPlan,
    });
  }

  const createItems: WorkbenchMenuNode[] = [];
  if (ctx.isAcp) {
    createItems.push({
      kind: 'action',
      id: 'acp-new-conversation',
      label: labels.acpNewConversation,
      icon: 'plus',
      disabled: ctx.busy,
      dataAttrs: { 'data-session-menu-clone': '' },
      onSelect: callbacks?.onCloneSession ?? callbacks?.onNewConversation,
    });
    if (ctx.acpIsLive && ctx.declaredFork) {
      createItems.push({
        kind: 'action',
        id: 'acp-fork',
        label: labels.acpForkConversation,
        icon: 'branch',
        disabled: ctx.busy,
        title: labels.acpForkConversationHint,
        dataAttrs: { 'data-acp-menu-fork': '' },
        onSelect: callbacks?.onFork,
      });
    } else {
      createItems.push({
        kind: 'action',
        id: 'acp-summary',
        label: labels.acpNewWithSummary,
        icon: 'sparkle',
        disabled: ctx.busy,
        title: labels.acpNewWithSummaryHint,
        dataAttrs: { 'data-acp-menu-summary': '' },
        onSelect: callbacks?.onSummary,
      });
    }
    if (ctx.canHandoff && labels.handoffSession) {
      createItems.push({
        kind: 'action',
        id: 'task-handoff',
        label: labels.handoffSession,
        icon: 'arrowRight',
        disabled: ctx.busy,
        dataAttrs: { 'data-stage-menu-handoff': '' },
        onSelect: callbacks?.onHandoff,
      });
    }
    createItems.push({
      kind: 'action',
      id: 'acp-fallback-terminal',
      label: labels.acpFallbackTerminal,
      icon: 'terminal',
      disabled: ctx.busy,
      dataAttrs: { 'data-acp-menu-fallback-terminal': '' },
      onSelect: callbacks?.onFallbackTerminal,
    });
  } else {
    createItems.push({
      kind: 'action',
      id: 'terminal-clone',
      label: labels.cloneSession,
      icon: 'plus',
      disabled: ctx.busy,
      dataAttrs: { 'data-session-menu-clone': '' },
      onSelect: callbacks?.onCloneSession ?? (ctx.running ? callbacks?.onCloneOrRestart : undefined),
    });
    if (!ctx.running) {
      createItems.push({
        kind: 'action',
        id: 'terminal-restart',
        label: labels.restartSession,
        icon: 'refresh',
        disabled: ctx.busy,
        ariaDescription: labels.restartHint,
        dataAttrs: { 'data-session-menu-restart': '' },
        onSelect: callbacks?.onRestartSession ?? callbacks?.onCloneOrRestart,
      });
    }
  }
  if (createItems.length > 0) {
    nodes.push({
      kind: 'submenu',
      id: 'stage-create-submenu',
      label: labels.createSubmenuLabel ?? '新建与衍生',
      icon: 'splitPlus',
      dataAttrs: { 'data-stage-menu-create': '' },
      items: createItems,
    });
  }

  // Group 2: Tools & inspection.
  group('tools');
  if (ctx.canCompanionTerminal && labels.companionTerminal) {
    nodes.push({
      kind: 'action',
      id: 'companion-terminal',
      label: labels.companionTerminal,
      icon: 'tool',
      checked: !!ctx.companionOpen,
      ariaPressed: !!ctx.companionOpen,
      shortcut: labels.companionTerminalShortcut,
      dataAttrs: { 'data-stage-menu-companion': '' },
      onSelect: callbacks?.onToggleCompanionTerminal,
    });
  }

  if (ctx.gridLayout && labels.gridLayout) {
    const { badge, panes, hint, collapsed } = ctx.gridLayout;
    nodes.push({
      kind: 'action',
      id: 'grid-layout',
      label: labels.gridLayout,
      detail: collapsed ? hint : undefined,
      icon: 'columns',
      badge,
      ariaDescription: panes,
      title: hint || undefined,
      dataAttrs: { 'data-stage-menu-grid': '' },
      onSelect: callbacks?.onGridLayout,
    });
  }

  if (labels.focusMode) {
    nodes.push({
      kind: 'action',
      id: 'focus-mode',
      label: labels.focusMode,
      icon: ctx.focusMode ? 'minimize' : 'maximize',
      ariaDescription: labels.focusHint,
      dataAttrs: { 'data-stage-menu-focus': '' },
      onSelect: callbacks?.onToggleFocusMode,
    });
  }

  const viewSettingsItems: WorkbenchMenuNode[] = [];
  if (ctx.isAcp) {
    viewSettingsItems.push({
      kind: 'action',
      id: 'acp-export',
      label: labels.acpExportMarkdown,
      icon: 'download',
      dataAttrs: { 'data-acp-menu-export': '' },
      onSelect: callbacks?.onExportMarkdown,
    });
    viewSettingsItems.push({
      kind: 'action',
      id: 'acp-diagnostics',
      label: labels.acpDiagnosticsLabel,
      icon: 'info',
      badge: ctx.diagnosticsCount > 0 ? (labels.acpDiagnosticsBadge ?? ctx.diagnosticsCount) : undefined,
      badgeTone: ctx.diagnosticsCount > 0 ? 'warning' : undefined,
      dataAttrs: { 'data-acp-menu-diagnostics': '' },
      onSelect: callbacks?.onDiagnostics,
    });
  }
  if (ctx.canContinueOnMobile && labels.continueOnMobile) {
    viewSettingsItems.push({
      kind: 'action',
      id: 'mobile-handoff',
      label: labels.continueOnMobile,
      icon: 'smartphone',
      ariaDescription: labels.continueOnMobileHint,
      dataAttrs: { 'data-stage-menu-mobile': '' },
      onSelect: callbacks?.onContinueOnMobile,
    });
  }
  if (ctx.isAcp && ctx.acpIsLive && (ctx.grantsCount ?? 0) > 0 && labels.acpRevokeGrants) {
    viewSettingsItems.push({
      kind: 'action',
      id: 'acp-revoke-grants',
      label: labels.acpRevokeGrants,
      icon: 'shieldOff',
      badge: ctx.grantsCount,
      dataAttrs: { 'data-acp-menu-revoke-grants': '' },
      onSelect: callbacks?.onRevokeGrants,
    });
  }

  viewSettingsItems.push({ kind: 'divider', id: 'stage-more-view-divider' });
  if (ctx.isAcp && ctx.detailView !== undefined && labels.acpDetailView) {
    viewSettingsItems.push({
      kind: 'action',
      id: 'acp-detail-view',
      label: labels.acpDetailView,
      icon: 'list',
      checked: ctx.detailView,
      ariaPressed: ctx.detailView,
      ariaDescription: labels.acpDetailViewHint,
      shortcut: ACP_DETAIL_VIEW_SHORTCUT,
      dataAttrs: { 'data-acp-menu-detail': '' },
      onSelect: callbacks?.onToggleDetailView,
    });
  }
  viewSettingsItems.push({
    kind: 'action',
    id: 'appearance',
    label: labels.menuAppearance,
    icon: 'sliders',
    ellipsis: true,
    dataAttrs: { 'data-workbench-menu-appearance': '' },
    onSelect: callbacks?.onAppearance,
  });
  viewSettingsItems.push({
    kind: 'action',
    id: 'shortcuts',
    label: labels.menuShortcuts,
    icon: 'keyboard',
    ellipsis: true,
    dataAttrs: { 'data-workbench-menu-shortcuts': '' },
    onSelect: callbacks?.onShortcuts,
  });

  nodes.push({
    kind: 'submenu',
    id: 'stage-more-submenu',
    label: labels.moreSubmenuLabel ?? '查看与设置',
    icon: 'more',
    badge: ctx.isAcp && ctx.diagnosticsCount > 0 ? ctx.diagnosticsCount : undefined,
    badgeTone: ctx.isAcp && ctx.diagnosticsCount > 0 ? 'warning' : undefined,
    dataAttrs: { 'data-workbench-menu-more': '' },
    items: viewSettingsItems,
  });

  // Group 3: Destructive lifecycle action.
  group('danger');
  nodes.push({
    kind: 'action',
    id: 'close-session',
    label: labels.closeLabel,
    icon: 'close',
    danger: true,
    disabled: ctx.busy,
    ariaDescription: labels.closeHint,
    dataAttrs: { 'data-acp-menu-close': '' },
    onSelect: callbacks?.onClose,
  });

  return pruneMenuNodes(nodes);
}

/**
 * Builds the redesigned session-rail context menu (R13, ADR-8):
 * 1. Organize — pin, favorite (star), rename, archive
 * 2. Collaboration & flow — open beside, hand off to new session, lightweight More submenu
 *    (continue on mobile, copy path, export Markdown)
 * 3. Danger — close session
 */
export function buildSessionRowMenu(ctx: SessionRowMenuContext): WorkbenchMenuNode[] {
  const { labels, callbacks } = ctx;
  const nodes: WorkbenchMenuNode[] = [
    {
      kind: 'action',
      id: 'pin-session',
      label: labels.pinLabel,
      icon: 'pin',
      ariaPressed: ctx.pinned,
      checked: ctx.pinned,
      dataAttrs: { 'data-session-menu-pin': '' },
      onSelect: callbacks?.onTogglePin,
    },
  ];

  if (labels.starLabel) {
    nodes.push({
      kind: 'action',
      id: 'star-session',
      label: labels.starLabel,
      icon: 'star',
      ariaPressed: !!ctx.starred,
      checked: !!ctx.starred,
      dataAttrs: { 'data-session-menu-star': '' },
      onSelect: callbacks?.onToggleStar,
    });
  }

  nodes.push({
    kind: 'action',
    id: 'rename-session',
    label: labels.renameSession,
    icon: 'pencil',
    dataAttrs: { 'data-session-menu-rename': '' },
    onSelect: callbacks?.onRename,
  });

  if (labels.archiveLabel) {
    nodes.push({
      kind: 'action',
      id: 'archive-session',
      label: labels.archiveLabel,
      icon: 'archive',
      ariaPressed: !!ctx.archived,
      checked: !!ctx.archived,
      dataAttrs: { 'data-session-menu-archive': '' },
      onSelect: callbacks?.onToggleArchive,
    });
  }

  nodes.push({ kind: 'divider', id: 'row-flow-divider' });

  if (ctx.canOpenBeside && labels.openBeside) {
    nodes.push({
      kind: 'action',
      id: 'open-beside',
      label: labels.openBeside,
      icon: 'columns',
      dataAttrs: { 'data-session-menu-open-beside': '' },
      onSelect: callbacks?.onOpenBeside,
    });
  }

  if (ctx.canHandoff && labels.handoffSession) {
    nodes.push({
      kind: 'action',
      id: 'task-handoff',
      label: labels.handoffSession,
      icon: 'arrowRight',
      disabled: ctx.busy,
      dataAttrs: { 'data-session-menu-handoff': '' },
      onSelect: callbacks?.onHandoff,
    });
  }

  const moreItems: WorkbenchMenuNode[] = [];
  if (labels.continueOnMobile) {
    moreItems.push({
      kind: 'action',
      id: 'continue-on-mobile',
      label: labels.continueOnMobile,
      icon: 'smartphone',
      dataAttrs: { 'data-session-menu-mobile': '' },
      onSelect: callbacks?.onContinueOnMobile,
    });
  }
  if (ctx.hasDirectory && labels.copyPath) {
    moreItems.push({
      kind: 'action',
      id: 'copy-path',
      label: labels.copyPath,
      icon: 'copy',
      dataAttrs: { 'data-session-menu-copy-path': '' },
      onSelect: callbacks?.onCopyPath,
    });
  }
  if (ctx.isAcp && labels.acpExportMarkdown) {
    moreItems.push({
      kind: 'action',
      id: 'acp-export',
      label: labels.acpExportMarkdown,
      icon: 'download',
      dataAttrs: { 'data-acp-menu-export': '' },
      onSelect: callbacks?.onExportMarkdown,
    });
  }
  if (moreItems.length > 0) {
    nodes.push({
      kind: 'submenu',
      id: 'row-more-submenu',
      label: labels.moreSubmenuLabel ?? '更多',
      icon: 'more',
      dataAttrs: { 'data-session-menu-more': '' },
      items: moreItems,
    });
  }

  nodes.push({ kind: 'divider', id: 'row-danger-divider' });

  nodes.push({
    kind: 'action',
    id: 'close-session',
    label: labels.closeLabel,
    icon: 'close',
    danger: true,
    disabled: ctx.busy,
    ariaDescription: labels.closeHint,
    dataAttrs: { 'data-acp-menu-close': '' },
    onSelect: callbacks?.onClose,
  });

  return pruneMenuNodes(nodes);
}

/** The part of a conversation a right-click landed on (ADR-6). */
export type ConversationTargetKind = 'code' | 'tool' | 'terminal' | 'path' | 'agent' | 'message';

export type ConversationMenuTarget = {
  kind: ConversationTargetKind;
  wrap?: boolean;
  open?: boolean;
};

export type ConversationTargetLabels = {
  copyCode: string;
  quoteCode: string;
  wrapOn: string;
  wrapOff: string;
  copyCommand: string;
  copyOutput: string;
  expand: string;
  collapse: string;
  stop: string;
  copyPath: string;
  mentionPath: string;
  openPath: string;
  copyId: string;
  copyContent: string;
  copyMessage: string;
  quoteMessage: string;
};

export type ConversationTargetCallbacks = {
  onCopyText?: () => void;
  onQuoteText?: () => void;
  onToggleWrap?: () => void;
  onCopyCommand?: () => void;
  onCopyOutput?: () => void;
  onToggleOpen?: () => void;
  onStop?: () => void;
  onCopyPath?: () => void;
  onMentionPath?: () => void;
  onOpenPath?: () => void;
  onCopyId?: () => void;
};

export type ConversationMenuContext = {
  target: ConversationMenuTarget | null;
  selectionItems: readonly WorkbenchMenuNode[];
  generalItems: readonly WorkbenchMenuNode[];
  labels: ConversationTargetLabels;
  callbacks: ConversationTargetCallbacks;
};

function conversationTargetItems(target: ConversationMenuTarget, labels: ConversationTargetLabels, callbacks: ConversationTargetCallbacks): WorkbenchMenuAction[] {
  const action = (id: string, label: string, icon: IconName, onSelect: (() => void) | undefined, extra: Partial<WorkbenchMenuAction> = {}): WorkbenchMenuAction | null => (
    onSelect ? { kind: 'action', id: `ctx-${id}`, label, icon, onSelect, dataAttrs: { 'data-acp-ctx-item': id }, ...extra } : null
  );
  const wrap = target.wrap === undefined ? null
    : action('wrap', target.wrap ? labels.wrapOff : labels.wrapOn, 'list', callbacks.onToggleWrap);
  const fold = target.open === undefined ? null
    : action('toggle', target.open ? labels.collapse : labels.expand, target.open ? 'chevronDown' : 'chevronRight', callbacks.onToggleOpen);
  let items: Array<WorkbenchMenuAction | null>;
  switch (target.kind) {
    case 'code':
      items = [
        action('copy-code', labels.copyCode, 'copy', callbacks.onCopyText),
        action('quote-code', labels.quoteCode, 'quote', callbacks.onQuoteText),
        wrap,
        fold,
      ];
      break;
    case 'tool':
    case 'terminal':
      items = [
        action('copy-command', labels.copyCommand, 'terminal', callbacks.onCopyCommand),
        action('copy-output', labels.copyOutput, 'copy', callbacks.onCopyOutput),
        fold,
        target.kind === 'terminal' ? wrap : null,
        action('stop', labels.stop, 'square', callbacks.onStop, { danger: true }),
      ];
      break;
    case 'path':
      items = [
        action('copy-path', labels.copyPath, 'copy', callbacks.onCopyPath),
        action('mention-path', labels.mentionPath, 'atSign', callbacks.onMentionPath),
        action('open-path', labels.openPath, 'arrowUpRight', callbacks.onOpenPath),
      ];
      break;
    case 'agent':
      items = [
        action('copy-id', labels.copyId, 'copy', callbacks.onCopyId),
        action('copy-content', labels.copyContent, 'clipboard', callbacks.onCopyText),
        fold,
      ];
      break;
    case 'message':
      items = [
        action('copy-message', labels.copyMessage, 'copy', callbacks.onCopyText),
        action('quote-message', labels.quoteMessage, 'quote', callbacks.onQuoteText),
        fold,
      ];
      break;
  }
  return items.filter((item): item is WorkbenchMenuAction => !!item);
}

export function buildConversationTargetMenu(ctx: ConversationMenuContext): WorkbenchMenuNode[] {
  const targetItems = ctx.target ? conversationTargetItems(ctx.target, ctx.labels, ctx.callbacks) : [];
  return pruneMenuNodes([
    ...ctx.selectionItems,
    { kind: 'divider', id: 'conv-selection-divider' },
    ...targetItems,
    { kind: 'divider', id: 'conv-target-divider' },
    ...ctx.generalItems,
  ]);
}

/** Clamps the root menu position inside the viewport with an 8px margin. */
export function computeRootMenuPosition(
  anchor: { x: number; y: number },
  menuSize: MenuSize,
  viewport: ViewportSize,
  margin = 8,
): MenuPoint {
  const maxLeft = Math.max(margin, viewport.width - menuSize.width - margin);
  const maxTop = Math.max(margin, viewport.height - menuSize.height - margin);
  return {
    left: Math.max(margin, Math.min(anchor.x, maxLeft)),
    top: Math.max(margin, Math.min(anchor.y, maxTop)),
  };
}

/** A menu that belongs to a button: under it, or above it where the window ends, on the
 *  button's own side of the window. */
export function computeAnchoredMenuPosition(
  anchor: MenuRect,
  menuSize: MenuSize,
  viewport: ViewportSize,
  margin = 8,
  gap = 4,
): MenuPoint {
  const below = anchor.bottom + gap;
  const above = anchor.top - gap - menuSize.height;
  const fitsBelow = below + menuSize.height <= viewport.height - margin;
  const x = (anchor.left + anchor.right) / 2 > viewport.width / 2 ? anchor.right - menuSize.width : anchor.left;
  return computeRootMenuPosition({ x, y: fitsBelow || above < margin ? below : above }, menuSize, viewport, margin);
}

export function computeSubmenuPosition(
  parentRect: MenuRect,
  submenuSize: MenuSize,
  viewport: ViewportSize,
  options?: {
    margin?: number;
    gap?: number;
    rootRect?: MenuRect;
    verticalOffset?: number;
  },
): SubmenuPosition {
  const margin = options?.margin ?? 8;
  const gap = options?.gap ?? 4;
  const verticalOffset = options?.verticalOffset ?? 4;
  const anchorRight = options?.rootRect ? options.rootRect.right : parentRect.right;
  const anchorLeft = options?.rootRect ? options.rootRect.left : parentRect.left;

  const rightSpace = viewport.width - anchorRight - margin;
  const leftSpace = anchorLeft - margin;

  let side: 'right' | 'left';
  if (rightSpace >= submenuSize.width + gap) {
    side = 'right';
  } else if (leftSpace >= submenuSize.width + gap) {
    side = 'left';
  } else {
    side = leftSpace > rightSpace ? 'left' : 'right';
  }

  const rawLeft = side === 'right'
    ? anchorRight + gap
    : anchorLeft - submenuSize.width - gap;
  const maxLeft = Math.max(margin, viewport.width - submenuSize.width - margin);
  const left = Math.max(margin, Math.min(rawLeft, maxLeft));

  const preferredTop = parentRect.top - verticalOffset;
  const rawTop = preferredTop + submenuSize.height <= viewport.height - margin
    ? preferredTop
    : parentRect.bottom + verticalOffset - submenuSize.height;
  const maxTop = Math.max(margin, viewport.height - submenuSize.height - margin);
  const top = Math.max(margin, Math.min(rawTop, maxTop));

  return { left, top, side };
}
