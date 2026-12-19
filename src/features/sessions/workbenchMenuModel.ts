import type { IconName } from '../../components/Icon';

export type MenuBadgeTone = 'default' | 'accent' | 'warning';

export type WorkbenchMenuAction = {
  kind: 'action';
  id: string;
  label: string;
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
  acpHistoryOpen: string;
  acpSideChat?: string;
  acpSideChatHint?: string;
  acpForkConversation: string;
  acpForkConversationHint: string;
  acpNewWithSummary: string;
  acpNewWithSummaryHint: string;
  acpNewConversation: string;
  cloneSession: string;
  cloneBeside?: string;
  restartSession: string;
  restartHint: string;
  acpFallbackTerminal: string;
  acpExportMarkdown: string;
  acpDiagnosticsLabel: string;
  acpDiagnosticsBadge?: string;
  acpRevokeGrants?: string;
  acpDeleteHistory?: string;
  acpDeleteHistoryHint?: string;
  taskChanges: string;
  reviewHint: string;
  openFolder: string;
  copyPath: string;
  worktreeSetupOpen: string;
  renameSession: string;
  pinLabel: string;
  archiveLabel?: string;
  moreSubmenuLabel?: string;
  menuAppearance: string;
  menuShortcuts: string;
  /** The conversation's "show detailed process" switch (ADR-4). */
  acpDetailView?: string;
  acpDetailViewHint?: string;
  acpAutoApprove?: string;
  acpAutoApproveHint?: string;
  acpEndTurn?: string;
  acpEndTurnHint?: string;
  findLabel?: string;
  findShortcut?: string;
  openInIde?: string;
  companionTerminal?: string;
  companionTerminalShortcut?: string;
  acpOutline?: string;
  acpOutlineShortcut?: string;
  splitView?: string;
  splitViewShortcut?: string;
  continueOnMobile?: string;
  continueOnMobileHint?: string;
  globalInbox?: string;
  globalInboxShortcut?: string;
  closeLabel: string;
  closeHint?: string;
};

export type StageMoreMenuCallbacks = {
  onHistory?: () => void;
  onSideChat?: () => void;
  onFork?: () => void;
  onSummary?: () => void;
  onNewConversation?: () => void;
  onCloneSession?: () => void;
  onCloneBeside?: () => void;
  onRestartSession?: () => void;
  onCloneOrRestart?: () => void;
  onFallbackTerminal?: () => void;
  onExportMarkdown?: () => void;
  onDiagnostics?: () => void;
  onRevokeGrants?: () => void;
  onDeleteHistory?: () => void;
  onTaskChanges?: () => void;
  onOpenFolder?: () => void;
  onCopyPath?: () => void;
  onWorktreeSetup?: () => void;
  onRename?: () => void;
  onTogglePin?: () => void;
  onToggleArchive?: () => void;
  onAppearance?: () => void;
  onShortcuts?: () => void;
  onToggleDetailView?: () => void;
  onToggleAutoApprove?: () => void;
  onEndTurn?: () => void;
  onFind?: () => void;
  onOpenInIde?: () => void;
  onToggleCompanionTerminal?: () => void;
  onToggleOutline?: () => void;
  onToggleSplit?: () => void;
  onContinueOnMobile?: () => void;
  onOpenInbox?: () => void;
  onClose?: () => void;
};

/** The key that switches the detailed process, the same on every platform (ADR-4). */
export const ACP_DETAIL_VIEW_SHORTCUT = 'Ctrl+O';

export type StageMoreMenuContext = {
  isAcp: boolean;
  acpIsLive: boolean;
  declaredList: boolean;
  declaredFork: boolean;
  canDeleteHistory?: boolean;
  turnInFlight?: boolean;
  diagnosticsCount: number;
  /** Number of active session grants that can be revoked from the menu. */
  grantsCount?: number;
  running: boolean;
  busy: boolean;
  reviewBusy: boolean;
  hasDirectory: boolean;
  hasLocalProject: boolean;
  isRemote: boolean;
  worktreeCount: number;
  pinned: boolean;
  archived?: boolean;
  /** Whether the viewport has room to open a cloned session beside this one in split view. */
  canCloneBeside?: boolean;
  /** Whether the live conversation approves without asking; absent when unavailable. */
  autoApprove?: boolean;
  /** Whether the conversation shows its detailed process; absent outside a conversation
   *  view, which then offers no switch. */
  detailView?: boolean;
  /** Stage header tools folded into the More menu (R3, ADR-2). */
  findOpen?: boolean;
  canOpenInIde?: boolean;
  canCompanionTerminal?: boolean;
  companionOpen?: boolean;
  outlineOpen?: boolean;
  showSplit?: boolean;
  splitActive?: boolean;
  splitDisabled?: boolean;
  canContinueOnMobile?: boolean;
  inboxCount?: number;
  labels: StageMoreMenuLabels;
  callbacks?: StageMoreMenuCallbacks;
};

export type SessionRowMenuLabels = Omit<
  StageMoreMenuLabels,
  'taskChanges' | 'reviewHint' | 'menuAppearance' | 'menuShortcuts' | 'moreSubmenuLabel' | 'acpAutoApprove' | 'acpAutoApproveHint' | 'acpDetailView' | 'acpDetailViewHint' | 'findLabel' | 'findShortcut' | 'openInIde' | 'companionTerminal' | 'companionTerminalShortcut' | 'acpOutline' | 'acpOutlineShortcut' | 'splitView' | 'splitViewShortcut' | 'continueOnMobileHint' | 'globalInbox' | 'globalInboxShortcut'
> & {
  openBeside?: string;
  continueOnMobile?: string;
};

export type SessionRowMenuCallbacks = Omit<
  StageMoreMenuCallbacks,
  'onTaskChanges' | 'onAppearance' | 'onShortcuts' | 'onToggleAutoApprove' | 'onToggleDetailView' | 'onFind' | 'onOpenInIde' | 'onToggleCompanionTerminal' | 'onToggleOutline' | 'onToggleSplit' | 'onOpenInbox'
> & {
  onOpenBeside?: () => void;
  onContinueOnMobile?: () => void;
};

export type SessionRowMenuContext = Omit<
  StageMoreMenuContext,
  'reviewBusy' | 'labels' | 'callbacks' | 'autoApprove' | 'detailView' | 'findOpen' | 'canOpenInIde' | 'canCompanionTerminal' | 'companionOpen' | 'outlineOpen' | 'showSplit' | 'splitActive' | 'splitDisabled' | 'canContinueOnMobile' | 'inboxCount'
> & {
  canOpenBeside: boolean;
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
 * Ordered responsibility groups of the stage `···` ("More") menu (R7, ADR-7).
 * Level 1 stays compact (<= 8 interactive entries including the "More" submenu);
 * destructive close always forms the last group.
 */
export const STAGE_MENU_GROUPS = ['conversation', 'session', 'more', 'danger'] as const;
export type StageMenuGroup = typeof STAGE_MENU_GROUPS[number];

/**
 * Builds the tiered stage `···` ("More") menu (R7, ADR-7):
 * - Removes entries already owned by the composer/main UI (`acp-auto-approve`,
 *   `acp-end-turn`) and duplicate callbacks (`acp-delete-history`).
 * - Keeps <= 8 high-frequency core entries at level 1 and folds secondary /
 *   maintenance entries into a single "More" submenu.
 * - Every action icon is used at most once across the menu.
 */
export function buildStageMoreMenu(ctx: StageMoreMenuContext): WorkbenchMenuNode[] {
  const { labels, callbacks } = ctx;
  const nodes: WorkbenchMenuNode[] = [];
  const group = (id: StageMenuGroup) => nodes.push({ kind: 'divider', id: `stage-group-${id}` });

  // Group 1: Conversation / session launch continuation.
  group('conversation');
  if (ctx.isAcp) {
    if (ctx.acpIsLive || ctx.declaredList) {
      nodes.push({
        kind: 'action',
        id: 'acp-history',
        label: labels.acpHistoryOpen,
        icon: 'clock',
        dataAttrs: { 'data-acp-menu-history': '' },
        onSelect: callbacks?.onHistory,
      });
    }
    nodes.push({
      kind: 'action',
      id: 'acp-new-conversation',
      label: labels.cloneSession,
      icon: 'plus',
      disabled: ctx.busy,
      dataAttrs: { 'data-session-menu-clone': '' },
      onSelect: callbacks?.onCloneSession ?? callbacks?.onNewConversation,
    });
  } else {
    nodes.push({
      kind: 'action',
      id: 'terminal-clone',
      label: labels.cloneSession,
      icon: 'plus',
      disabled: ctx.busy,
      dataAttrs: { 'data-session-menu-clone': '' },
      onSelect: callbacks?.onCloneSession ?? (ctx.running ? callbacks?.onCloneOrRestart : undefined),
    });
    if (!ctx.running) {
      nodes.push({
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

  // Group 2: Core session & workspace actions (<= 4 entries so level 1 stays <= 8).
  group('session');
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
  nodes.push({
    kind: 'action',
    id: 'rename-session',
    label: labels.renameSession,
    icon: 'pencil',
    dataAttrs: { 'data-session-menu-rename': '' },
    onSelect: callbacks?.onRename,
  });
  if (!ctx.isRemote) {
    nodes.push({
      kind: 'action',
      id: 'worktree-setup',
      label: labels.worktreeSetupOpen,
      icon: 'gitWorktree',
      badge: ctx.worktreeCount > 0 ? ctx.worktreeCount : undefined,
      onSelect: callbacks?.onWorktreeSetup,
    });
  }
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

  // Group 3: Folded stage tools & secondary/maintenance actions inside a single "More" submenu.
  const moreItems: WorkbenchMenuNode[] = [];
  if (ctx.canOpenInIde && labels.openInIde) {
    moreItems.push({
      kind: 'action',
      id: 'stage-open-ide',
      label: labels.openInIde,
      icon: 'arrowUpRight',
      ellipsis: true,
      dataAttrs: { 'data-stage-menu-ide': '' },
      onSelect: callbacks?.onOpenInIde,
    });
  }
  if (ctx.canCompanionTerminal && labels.companionTerminal) {
    moreItems.push({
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
  if (ctx.isAcp && labels.acpOutline) {
    moreItems.push({
      kind: 'action',
      id: 'acp-outline',
      label: labels.acpOutline,
      icon: 'quote',
      checked: !!ctx.outlineOpen,
      ariaPressed: !!ctx.outlineOpen,
      shortcut: labels.acpOutlineShortcut,
      dataAttrs: { 'data-stage-menu-outline': '' },
      onSelect: callbacks?.onToggleOutline,
    });
  }
  if (ctx.showSplit && labels.splitView) {
    moreItems.push({
      kind: 'action',
      id: 'stage-split',
      label: labels.splitView,
      icon: 'columns',
      checked: !!ctx.splitActive,
      ariaPressed: !!ctx.splitActive,
      disabled: !!ctx.splitDisabled,
      shortcut: labels.splitViewShortcut,
      dataAttrs: { 'data-stage-menu-split': '' },
      onSelect: callbacks?.onToggleSplit,
    });
  }
  if (ctx.canContinueOnMobile && labels.continueOnMobile) {
    moreItems.push({
      kind: 'action',
      id: 'mobile-handoff',
      label: labels.continueOnMobile,
      icon: 'connections',
      ariaDescription: labels.continueOnMobileHint,
      dataAttrs: { 'data-stage-menu-mobile': '' },
      onSelect: callbacks?.onContinueOnMobile,
    });
  }
  if (labels.globalInbox) {
    moreItems.push({
      kind: 'action',
      id: 'global-inbox',
      label: labels.globalInbox,
      icon: 'bell',
      shortcut: labels.globalInboxShortcut,
      badge: (ctx.inboxCount ?? 0) > 0 ? ctx.inboxCount : undefined,
      dataAttrs: { 'data-stage-menu-inbox': '' },
      onSelect: callbacks?.onOpenInbox,
    });
  }
  if (moreItems.length > 0) {
    moreItems.push({ kind: 'divider', id: 'stage-more-tools-divider' });
  }

  const secondaryStart = moreItems.length;
  if (ctx.canCloneBeside && labels.cloneBeside) {
    moreItems.push({
      kind: 'action',
      id: 'clone-beside',
      label: labels.cloneBeside,
      icon: 'splitPlus',
      disabled: ctx.busy,
      dataAttrs: { 'data-session-menu-clone-beside': '' },
      onSelect: callbacks?.onCloneBeside,
    });
  }
  if (ctx.isAcp) {
    if (ctx.acpIsLive && labels.acpSideChat) {
      moreItems.push({
        kind: 'action',
        id: 'acp-side-chat',
        label: labels.acpSideChat,
        icon: 'chat',
        disabled: ctx.busy,
        title: labels.acpSideChatHint,
        dataAttrs: { 'data-acp-menu-side-chat': '' },
        onSelect: callbacks?.onSideChat,
      });
    }
    if (ctx.acpIsLive && ctx.declaredFork) {
      moreItems.push({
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
      moreItems.push({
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
    moreItems.push({
      kind: 'action',
      id: 'acp-fallback-terminal',
      label: labels.acpFallbackTerminal,
      icon: 'terminal',
      disabled: ctx.busy,
      onSelect: callbacks?.onFallbackTerminal,
    });
    moreItems.push({ kind: 'divider', id: 'stage-more-session-divider' });
  } else if (moreItems.length > secondaryStart) {
    moreItems.push({ kind: 'divider', id: 'stage-more-session-divider' });
  }

  moreItems.push({
    kind: 'action',
    id: 'pin-session',
    label: labels.pinLabel,
    icon: 'pin',
    ariaPressed: ctx.pinned,
    checked: ctx.pinned,
    onSelect: callbacks?.onTogglePin,
  });
  if (ctx.hasDirectory && ctx.hasLocalProject) {
    moreItems.push({
      kind: 'action',
      id: 'open-folder',
      label: labels.openFolder,
      icon: 'folderOpen',
      onSelect: callbacks?.onOpenFolder,
    });
  }
  if (ctx.hasDirectory) {
    moreItems.push({
      kind: 'action',
      id: 'task-changes',
      label: labels.taskChanges,
      icon: 'gitCompare',
      disabled: ctx.reviewBusy,
      ariaDescription: labels.reviewHint,
      dataAttrs: { 'data-stage-menu-twiglane': '' },
      onSelect: callbacks?.onTaskChanges,
    });
    moreItems.push({
      kind: 'action',
      id: 'copy-path',
      label: labels.copyPath,
      icon: 'copy',
      onSelect: callbacks?.onCopyPath,
    });
  }
  if (ctx.isAcp) {
    moreItems.push({
      kind: 'action',
      id: 'acp-export',
      label: labels.acpExportMarkdown,
      icon: 'download',
      dataAttrs: { 'data-acp-menu-export': '' },
      onSelect: callbacks?.onExportMarkdown,
    });
    moreItems.push({
      kind: 'action',
      id: 'acp-diagnostics',
      label: labels.acpDiagnosticsLabel,
      icon: 'info',
      badge: ctx.diagnosticsCount > 0 ? (labels.acpDiagnosticsBadge ?? ctx.diagnosticsCount) : undefined,
      badgeTone: ctx.diagnosticsCount > 0 ? 'warning' : undefined,
      dataAttrs: { 'data-acp-menu-diagnostics': '' },
      onSelect: callbacks?.onDiagnostics,
    });
    if (ctx.acpIsLive && (ctx.grantsCount ?? 0) > 0 && labels.acpRevokeGrants) {
      moreItems.push({
        kind: 'action',
        id: 'acp-revoke-grants',
        label: labels.acpRevokeGrants,
        icon: 'shieldOff',
        badge: ctx.grantsCount,
        dataAttrs: { 'data-acp-menu-revoke-grants': '' },
        onSelect: callbacks?.onRevokeGrants,
      });
    }
  }

  moreItems.push({ kind: 'divider', id: 'stage-more-view-divider' });
  if (ctx.isAcp && ctx.detailView !== undefined && labels.acpDetailView) {
    moreItems.push({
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
  moreItems.push({
    kind: 'action',
    id: 'appearance',
    label: labels.menuAppearance,
    icon: 'sliders',
    ellipsis: true,
    dataAttrs: { 'data-workbench-menu-appearance': '' },
    onSelect: callbacks?.onAppearance,
  });
  moreItems.push({
    kind: 'action',
    id: 'shortcuts',
    label: labels.menuShortcuts,
    icon: 'keyboard',
    ellipsis: true,
    dataAttrs: { 'data-workbench-menu-shortcuts': '' },
    onSelect: callbacks?.onShortcuts,
  });

  group('more');
  nodes.push({
    kind: 'submenu',
    id: 'stage-more-submenu',
    label: labels.moreSubmenuLabel ?? '更多',
    icon: 'more',
    badge: ctx.isAcp && ctx.diagnosticsCount > 0 ? ctx.diagnosticsCount : undefined,
    badgeTone: ctx.isAcp && ctx.diagnosticsCount > 0 ? 'warning' : undefined,
    dataAttrs: { 'data-workbench-menu-more': '' },
    items: moreItems,
  });

  // Last group: destructive lifecycle action.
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
 * Builds the flattened single-level grouped session-rail context menu (R1/R3/R4).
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
      onSelect: callbacks?.onTogglePin,
    },
    {
      kind: 'action',
      id: 'rename-session',
      label: labels.renameSession,
      icon: 'pencil',
      dataAttrs: { 'data-session-menu-rename': '' },
      onSelect: callbacks?.onRename,
    },
  ];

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

  if (ctx.canOpenBeside && labels.openBeside) {
    nodes.push({
      kind: 'action',
      id: 'open-beside',
      label: labels.openBeside,
      icon: 'columns',
      onSelect: callbacks?.onOpenBeside,
    });
  }

  if (labels.continueOnMobile) {
    nodes.push({
      kind: 'action',
      id: 'continue-on-mobile',
      label: labels.continueOnMobile,
      icon: 'connections',
      dataAttrs: { 'data-session-menu-mobile': '' },
      onSelect: callbacks?.onContinueOnMobile,
    });
  }

  nodes.push({ kind: 'divider', id: 'row-session-divider' });

  if (ctx.isAcp) {
    if (ctx.acpIsLive || ctx.declaredList) {
      nodes.push({
        kind: 'action',
        id: 'acp-history',
        label: labels.acpHistoryOpen,
        icon: 'clock',
        dataAttrs: { 'data-acp-menu-history': '' },
        onSelect: callbacks?.onHistory,
      });
    }
    if (ctx.acpIsLive && ctx.declaredFork) {
      nodes.push({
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
      nodes.push({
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
    nodes.push({
      kind: 'action',
      id: 'acp-new-conversation',
      label: labels.cloneSession,
      icon: 'plus',
      disabled: ctx.busy,
      dataAttrs: { 'data-session-menu-clone': '' },
      onSelect: callbacks?.onCloneSession ?? callbacks?.onNewConversation,
    });
    if (ctx.canCloneBeside && labels.cloneBeside) {
      nodes.push({
        kind: 'action',
        id: 'clone-beside',
        label: labels.cloneBeside,
        icon: 'splitPlus',
        disabled: ctx.busy,
        dataAttrs: { 'data-session-menu-clone-beside': '' },
        onSelect: callbacks?.onCloneBeside,
      });
    }
    nodes.push({
      kind: 'action',
      id: 'acp-fallback-terminal',
      label: labels.acpFallbackTerminal,
      icon: 'terminal',
      disabled: ctx.busy,
      onSelect: callbacks?.onFallbackTerminal,
    });
    nodes.push({
      kind: 'action',
      id: 'acp-export',
      label: labels.acpExportMarkdown,
      icon: 'download',
      dataAttrs: { 'data-acp-menu-export': '' },
      onSelect: callbacks?.onExportMarkdown,
    });
    nodes.push({
      kind: 'action',
      id: 'acp-diagnostics',
      label: labels.acpDiagnosticsLabel,
      icon: 'info',
      badge: ctx.diagnosticsCount > 0 ? (labels.acpDiagnosticsBadge ?? ctx.diagnosticsCount) : undefined,
      badgeTone: ctx.diagnosticsCount > 0 ? 'warning' : undefined,
      dataAttrs: { 'data-acp-menu-diagnostics': '' },
      onSelect: callbacks?.onDiagnostics,
    });
    if (ctx.acpIsLive && (ctx.grantsCount ?? 0) > 0 && labels.acpRevokeGrants) {
      nodes.push({
        kind: 'action',
        id: 'acp-revoke-grants',
        label: labels.acpRevokeGrants,
        icon: 'shieldOff',
        badge: ctx.grantsCount,
        dataAttrs: { 'data-acp-menu-revoke-grants': '' },
        onSelect: callbacks?.onRevokeGrants,
      });
    }
  } else {
    nodes.push({
      kind: 'action',
      id: 'terminal-clone',
      label: labels.cloneSession,
      icon: 'plus',
      disabled: ctx.busy,
      dataAttrs: { 'data-session-menu-clone': '' },
      onSelect: callbacks?.onCloneSession ?? (ctx.running ? callbacks?.onCloneOrRestart : undefined),
    });
    if (ctx.canCloneBeside && labels.cloneBeside) {
      nodes.push({
        kind: 'action',
        id: 'clone-beside',
        label: labels.cloneBeside,
        icon: 'splitPlus',
        disabled: ctx.busy,
        dataAttrs: { 'data-session-menu-clone-beside': '' },
        onSelect: callbacks?.onCloneBeside,
      });
    }
    if (!ctx.running) {
      nodes.push({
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

  nodes.push({ kind: 'divider', id: 'row-dir-divider' });

  if (ctx.hasDirectory) {
    nodes.push({
      kind: 'action',
      id: 'copy-path',
      label: labels.copyPath,
      icon: 'copy',
      onSelect: callbacks?.onCopyPath,
    });
  }
  if (ctx.hasLocalProject) {
    nodes.push({
      kind: 'action',
      id: 'open-folder',
      label: labels.openFolder,
      icon: 'folderOpen',
      onSelect: callbacks?.onOpenFolder,
    });
  }
  if (!ctx.isRemote && ctx.worktreeCount > 0) {
    nodes.push({
      kind: 'action',
      id: 'worktree-setup',
      label: labels.worktreeSetupOpen,
      icon: 'gitWorktree',
      badge: ctx.worktreeCount,
      onSelect: callbacks?.onWorktreeSetup,
    });
  }

  nodes.push({ kind: 'divider', id: 'row-lifecycle-divider' });

  if (ctx.isAcp && ctx.turnInFlight && labels.acpEndTurn) {
    nodes.push({
      kind: 'action',
      id: 'acp-end-turn',
      label: labels.acpEndTurn,
      icon: 'square',
      disabled: ctx.busy,
      ariaDescription: labels.acpEndTurnHint,
      dataAttrs: { 'data-acp-menu-end-turn': '' },
      onSelect: callbacks?.onEndTurn,
    });
  }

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
