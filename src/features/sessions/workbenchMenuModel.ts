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
  /** Keep the menu open after `onSelect` (used when transitioning to another menu kind). */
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
  groupNewAndBranch: string;
  groupSessionAndDiagnostics: string;
  groupDirectoryAndCode: string;
  groupOrganizeAndView: string;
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
  acpDeleteHistory: string;
  acpDeleteHistoryHint: string;
  taskChanges: string;
  reviewHint: string;
  openFolder: string;
  copyPath: string;
  worktreeSetupOpen: string;
  renameSession: string;
  pinLabel: string;
  reviewMarkLabel: string;
  reviewMarkHint: string;
  collapseLabel: string;
  collapseHint?: string;
  menuAppearance: string;
  menuShortcuts: string;
  /** The conversation's "show detailed process" switch (ADR-5). */
  acpDetailView?: string;
  acpDetailViewHint?: string;
  /** The conversation's auto-approval switch (ADR-9). */
  acpAutoApprove?: string;
  acpAutoApproveHint?: string;
  acpEndTurn: string;
  acpEndTurnHint: string;
  closeLabel: string;
  closeHint?: string;
};

export type StageMoreMenuCallbacks = {
  onHistory?: () => void;
  onFork?: () => void;
  onSummary?: () => void;
  onNewConversation?: () => void;
  onCloneOrRestart?: () => void;
  onFallbackTerminal?: () => void;
  onExportMarkdown?: () => void;
  onDiagnostics?: () => void;
  onDeleteHistory?: () => void;
  onTaskChanges?: () => void;
  onOpenFolder?: () => void;
  onCopyPath?: () => void;
  onWorktreeSetup?: () => void;
  onRename?: () => void;
  onTogglePin?: () => void;
  onToggleReviewMark?: () => void;
  onToggleCollapse?: () => void;
  onAppearance?: () => void;
  onShortcuts?: () => void;
  onToggleDetailView?: () => void;
  onToggleAutoApprove?: () => void;
  onEndTurn?: () => void;
  onClose?: () => void;
};

/** The key that switches the detailed process, the same on every platform (ADR-5). */
export const ACP_DETAIL_VIEW_SHORTCUT = 'Ctrl+O';

export type StageMoreMenuContext = {
  isAcp: boolean;
  acpIsLive: boolean;
  declaredList: boolean;
  declaredFork: boolean;
  canDeleteHistory: boolean;
  turnInFlight: boolean;
  diagnosticsCount: number;
  running: boolean;
  busy: boolean;
  reviewBusy: boolean;
  hasDirectory: boolean;
  hasLocalProject: boolean;
  isRemote: boolean;
  worktreeCount: number;
  pinned: boolean;
  reviewMarked: boolean;
  collapsed: boolean;
  /** Whether the conversation shows its detailed process; absent outside a conversation
   *  view, which then offers no switch. */
  detailView?: boolean;
  /** Whether the live conversation approves without asking; absent when it cannot be
   *  switched while running (ADR-9), which then offers no switch. */
  autoApprove?: boolean;
  labels: StageMoreMenuLabels;
  callbacks?: StageMoreMenuCallbacks;
};

export type SessionRowMenuLabels = Omit<
  StageMoreMenuLabels,
  'groupOrganizeAndView' | 'taskChanges' | 'reviewHint' | 'menuAppearance' | 'menuShortcuts' | 'acpDetailView' | 'acpDetailViewHint'
  | 'acpAutoApprove' | 'acpAutoApproveHint'
> & {
  peekSession: string;
  openBeside?: string;
};

export type SessionRowMenuCallbacks = Omit<
  StageMoreMenuCallbacks,
  'onTaskChanges' | 'onAppearance' | 'onShortcuts' | 'onToggleDetailView' | 'onToggleAutoApprove'
> & {
  onPeek?: () => void;
  onOpenBeside?: () => void;
};

export type SessionRowMenuContext = Omit<
  StageMoreMenuContext,
  'reviewBusy' | 'labels' | 'callbacks' | 'detailView' | 'autoApprove'
> & {
  canPeek: boolean;
  canOpenBeside: boolean;
  labels: SessionRowMenuLabels;
  callbacks?: SessionRowMenuCallbacks;
};

/**
 * Recursively prunes declarative menu nodes:
 * - Drops empty submenus (0 non-divider entries).
 * - Automatically promotes any submenu with exactly 1 non-divider entry up to the parent level.
 * - Strips leading, trailing, and consecutive dividers.
 */
export function pruneMenuNodes(nodes: readonly WorkbenchMenuNode[]): WorkbenchMenuNode[] {
  const expanded: WorkbenchMenuNode[] = [];

  for (const node of nodes) {
    if (node.kind === 'divider') {
      expanded.push(node);
      continue;
    }
    if (node.kind === 'action') {
      expanded.push(node);
      continue;
    }

    const prunedChildren = pruneMenuNodes(node.items);
    const effective = prunedChildren.filter((child) => child.kind !== 'divider');
    if (effective.length === 0) {
      continue;
    }
    if (effective.length === 1) {
      expanded.push(effective[0]);
      continue;
    }
    expanded.push({
      ...node,
      items: prunedChildren,
    });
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
 * Builds the top-bar `···` ("More") menu with <=8 top-level entries and 4 logical
 * second-level groups, keeping 100% of original ACP/terminal actions with zero removal.
 */
export function buildStageMoreMenu(ctx: StageMoreMenuContext): WorkbenchMenuNode[] {
  const { labels, callbacks } = ctx;
  const nodes: WorkbenchMenuNode[] = [];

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

  const newAndBranchItems: WorkbenchMenuNode[] = [];
  if (ctx.isAcp) {
    if (ctx.acpIsLive && ctx.declaredFork) {
      newAndBranchItems.push({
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
      newAndBranchItems.push({
        kind: 'action',
        id: 'acp-summary',
        label: labels.acpNewWithSummary,
        icon: 'branch',
        disabled: ctx.busy,
        title: labels.acpNewWithSummaryHint,
        dataAttrs: { 'data-acp-menu-summary': '' },
        onSelect: callbacks?.onSummary,
      });
    }
    newAndBranchItems.push({
      kind: 'action',
      id: 'acp-new-conversation',
      label: labels.acpNewConversation,
      icon: 'refresh',
      disabled: ctx.busy,
      onSelect: callbacks?.onNewConversation,
    });
    newAndBranchItems.push({
      kind: 'action',
      id: 'acp-fallback-terminal',
      label: labels.acpFallbackTerminal,
      icon: 'terminal',
      disabled: ctx.busy,
      onSelect: callbacks?.onFallbackTerminal,
    });
  } else {
    newAndBranchItems.push({
      kind: 'action',
      id: 'terminal-clone-or-restart',
      label: ctx.running ? labels.cloneSession : labels.restartSession,
      icon: ctx.running ? 'plus' : 'refresh',
      disabled: ctx.busy,
      ariaDescription: !ctx.running ? labels.restartHint : undefined,
      onSelect: callbacks?.onCloneOrRestart,
    });
  }
  nodes.push({
    kind: 'submenu',
    id: 'new-and-branch',
    label: labels.groupNewAndBranch,
    icon: 'branch',
    items: newAndBranchItems,
  });

  const sessionAndDiagnosticsItems: WorkbenchMenuNode[] = [];
  // A checkable switch, only where the conversation can change it while running (ADR-9).
  if (ctx.isAcp && ctx.acpIsLive && ctx.autoApprove !== undefined && labels.acpAutoApprove) {
    sessionAndDiagnosticsItems.push({
      kind: 'action',
      id: 'acp-auto-approve',
      label: labels.acpAutoApprove,
      icon: 'shield',
      checked: ctx.autoApprove,
      ariaPressed: ctx.autoApprove,
      ariaDescription: labels.acpAutoApproveHint,
      dataAttrs: { 'data-acp-menu-auto-approve': '' },
      onSelect: callbacks?.onToggleAutoApprove,
    });
  }
  if (ctx.isAcp) {
    sessionAndDiagnosticsItems.push({
      kind: 'action',
      id: 'acp-export',
      label: labels.acpExportMarkdown,
      icon: 'download',
      dataAttrs: { 'data-acp-menu-export': '' },
      onSelect: callbacks?.onExportMarkdown,
    });
    sessionAndDiagnosticsItems.push({
      kind: 'action',
      id: 'acp-diagnostics',
      label: labels.acpDiagnosticsLabel,
      icon: 'info',
      dataAttrs: { 'data-acp-menu-diagnostics': '' },
      onSelect: callbacks?.onDiagnostics,
    });
    if (ctx.canDeleteHistory) {
      sessionAndDiagnosticsItems.push({
        kind: 'action',
        id: 'acp-delete-history',
        label: labels.acpDeleteHistory,
        icon: 'trash',
        ariaDescription: labels.acpDeleteHistoryHint,
        dataAttrs: { 'data-acp-menu-delete-history': '' },
        onSelect: callbacks?.onDeleteHistory,
      });
    }
  }
  nodes.push({
    kind: 'submenu',
    id: 'session-and-diagnostics',
    label: labels.groupSessionAndDiagnostics,
    icon: 'info',
    badge: ctx.diagnosticsCount > 0 ? (labels.acpDiagnosticsBadge ?? ctx.diagnosticsCount) : undefined,
    badgeTone: ctx.diagnosticsCount > 0 ? 'warning' : undefined,
    items: sessionAndDiagnosticsItems,
  });

  const directoryAndCodeItems: WorkbenchMenuNode[] = [];
  if (ctx.hasDirectory) {
    directoryAndCodeItems.push({
      kind: 'action',
      id: 'task-changes',
      label: labels.taskChanges,
      icon: 'branch',
      disabled: ctx.reviewBusy || ctx.busy,
      ariaDescription: labels.reviewHint,
      onSelect: callbacks?.onTaskChanges,
    });
  }
  if (ctx.hasLocalProject) {
    directoryAndCodeItems.push({
      kind: 'action',
      id: 'open-folder',
      label: labels.openFolder,
      icon: 'arrowUpRight',
      onSelect: callbacks?.onOpenFolder,
    });
  }
  if (ctx.hasDirectory) {
    directoryAndCodeItems.push({
      kind: 'action',
      id: 'copy-path',
      label: labels.copyPath,
      icon: 'folder',
      onSelect: callbacks?.onCopyPath,
    });
  }
  if (!ctx.isRemote) {
    directoryAndCodeItems.push({
      kind: 'action',
      id: 'worktree-setup',
      label: labels.worktreeSetupOpen,
      icon: 'gitWorktree',
      badge: ctx.worktreeCount > 0 ? ctx.worktreeCount : undefined,
      onSelect: callbacks?.onWorktreeSetup,
    });
  }
  nodes.push({
    kind: 'submenu',
    id: 'directory-and-code',
    label: labels.groupDirectoryAndCode,
    icon: 'folder',
    badge: !ctx.isRemote && ctx.worktreeCount > 0 ? ctx.worktreeCount : undefined,
    items: directoryAndCodeItems,
  });

  nodes.push({
    kind: 'submenu',
    id: 'organize-and-view',
    label: labels.groupOrganizeAndView,
    icon: 'sliders',
    items: [
      {
        kind: 'action',
        id: 'rename-session',
        label: labels.renameSession,
        icon: 'pencil',
        dataAttrs: { 'data-session-menu-rename': '' },
        onSelect: callbacks?.onRename,
      },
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
        id: 'review-mark',
        label: labels.reviewMarkLabel,
        icon: 'eye',
        ariaPressed: ctx.reviewMarked,
        checked: ctx.reviewMarked,
        ariaDescription: labels.reviewMarkHint,
        onSelect: callbacks?.onToggleReviewMark,
      },
      {
        kind: 'action',
        id: 'collapse-session',
        label: labels.collapseLabel,
        icon: 'archive',
        ariaDescription: ctx.collapsed ? undefined : labels.collapseHint,
        onSelect: callbacks?.onToggleCollapse,
      },
      { kind: 'divider', id: 'organize-divider' },
      // A checkable view switch of the conversation (ADR-5), beside the other view entries.
      ...(ctx.isAcp && ctx.detailView !== undefined && labels.acpDetailView ? [{
        kind: 'action' as const,
        id: 'acp-detail-view',
        label: labels.acpDetailView,
        icon: 'list' as const,
        checked: ctx.detailView,
        ariaPressed: ctx.detailView,
        ariaDescription: labels.acpDetailViewHint,
        shortcut: ACP_DETAIL_VIEW_SHORTCUT,
        dataAttrs: { 'data-acp-menu-detail': '' },
        onSelect: callbacks?.onToggleDetailView,
      }] : []),
      {
        kind: 'action',
        id: 'appearance',
        label: labels.menuAppearance,
        icon: 'sliders',
        dataAttrs: { 'data-workbench-menu-appearance': '' },
        onSelect: callbacks?.onAppearance,
      },
      {
        kind: 'action',
        id: 'shortcuts',
        label: labels.menuShortcuts,
        icon: 'keyboard',
        dataAttrs: { 'data-workbench-menu-shortcuts': '' },
        onSelect: callbacks?.onShortcuts,
      },
    ],
  });

  nodes.push({ kind: 'divider', id: 'lifecycle-divider' });

  if (ctx.isAcp && ctx.turnInFlight) {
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

/**
 * Builds the sidebar session row menu using the same two-level organization:
 * high-frequency row actions stay at level 1 while secondary actions fold into groups.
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
      id: 'review-mark',
      label: labels.reviewMarkLabel,
      icon: 'eye',
      ariaPressed: ctx.reviewMarked,
      checked: ctx.reviewMarked,
      ariaDescription: labels.reviewMarkHint,
      onSelect: callbacks?.onToggleReviewMark,
    },
    {
      kind: 'action',
      id: 'collapse-session',
      label: labels.collapseLabel,
      icon: 'archive',
      ariaDescription: ctx.collapsed ? undefined : labels.collapseHint,
      onSelect: callbacks?.onToggleCollapse,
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

  if (ctx.canPeek) {
    nodes.push({
      kind: 'action',
      id: 'peek-session',
      label: labels.peekSession,
      icon: 'eye',
      onSelect: callbacks?.onPeek,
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

  nodes.push({ kind: 'divider', id: 'row-secondary-divider' });

  const newAndBranchItems: WorkbenchMenuNode[] = [];
  if (ctx.isAcp) {
    if (ctx.acpIsLive && ctx.declaredFork) {
      newAndBranchItems.push({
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
      newAndBranchItems.push({
        kind: 'action',
        id: 'acp-summary',
        label: labels.acpNewWithSummary,
        icon: 'branch',
        disabled: ctx.busy,
        title: labels.acpNewWithSummaryHint,
        dataAttrs: { 'data-acp-menu-summary': '' },
        onSelect: callbacks?.onSummary,
      });
    }
    newAndBranchItems.push({
      kind: 'action',
      id: 'acp-new-conversation',
      label: labels.acpNewConversation,
      icon: 'refresh',
      disabled: ctx.busy,
      onSelect: callbacks?.onNewConversation,
    });
    newAndBranchItems.push({
      kind: 'action',
      id: 'acp-fallback-terminal',
      label: labels.acpFallbackTerminal,
      icon: 'terminal',
      disabled: ctx.busy,
      onSelect: callbacks?.onFallbackTerminal,
    });
  } else {
    newAndBranchItems.push({
      kind: 'action',
      id: 'terminal-clone-or-restart',
      label: ctx.running ? labels.cloneSession : labels.restartSession,
      icon: ctx.running ? 'plus' : 'refresh',
      disabled: ctx.busy,
      ariaDescription: !ctx.running ? labels.restartHint : undefined,
      onSelect: callbacks?.onCloneOrRestart,
    });
  }
  nodes.push({
    kind: 'submenu',
    id: 'new-and-branch',
    label: labels.groupNewAndBranch,
    icon: 'branch',
    items: newAndBranchItems,
  });

  const sessionAndDiagnosticsItems: WorkbenchMenuNode[] = [];
  if (ctx.isAcp) {
    if (ctx.acpIsLive || ctx.declaredList) {
      sessionAndDiagnosticsItems.push({
        kind: 'action',
        id: 'acp-history',
        label: labels.acpHistoryOpen,
        icon: 'clock',
        dataAttrs: { 'data-acp-menu-history': '' },
        onSelect: callbacks?.onHistory,
      });
    }
    sessionAndDiagnosticsItems.push({
      kind: 'action',
      id: 'acp-export',
      label: labels.acpExportMarkdown,
      icon: 'download',
      dataAttrs: { 'data-acp-menu-export': '' },
      onSelect: callbacks?.onExportMarkdown,
    });
    sessionAndDiagnosticsItems.push({
      kind: 'action',
      id: 'acp-diagnostics',
      label: labels.acpDiagnosticsLabel,
      icon: 'info',
      dataAttrs: { 'data-acp-menu-diagnostics': '' },
      onSelect: callbacks?.onDiagnostics,
    });
    if (ctx.canDeleteHistory) {
      sessionAndDiagnosticsItems.push({
        kind: 'action',
        id: 'acp-delete-history',
        label: labels.acpDeleteHistory,
        icon: 'trash',
        ariaDescription: labels.acpDeleteHistoryHint,
        dataAttrs: { 'data-acp-menu-delete-history': '' },
        onSelect: callbacks?.onDeleteHistory,
      });
    }
  }
  nodes.push({
    kind: 'submenu',
    id: 'session-and-diagnostics',
    label: labels.groupSessionAndDiagnostics,
    icon: 'info',
    badge: ctx.diagnosticsCount > 0 ? (labels.acpDiagnosticsBadge ?? ctx.diagnosticsCount) : undefined,
    badgeTone: ctx.diagnosticsCount > 0 ? 'warning' : undefined,
    items: sessionAndDiagnosticsItems,
  });

  const directoryAndCodeItems: WorkbenchMenuNode[] = [];
  if (ctx.hasDirectory) {
    directoryAndCodeItems.push({
      kind: 'action',
      id: 'copy-path',
      label: labels.copyPath,
      icon: 'folder',
      onSelect: callbacks?.onCopyPath,
    });
  }
  if (ctx.hasLocalProject) {
    directoryAndCodeItems.push({
      kind: 'action',
      id: 'open-folder',
      label: labels.openFolder,
      icon: 'arrowUpRight',
      onSelect: callbacks?.onOpenFolder,
    });
  }
  if (!ctx.isRemote && ctx.worktreeCount > 0) {
    directoryAndCodeItems.push({
      kind: 'action',
      id: 'worktree-setup',
      label: labels.worktreeSetupOpen,
      icon: 'gitWorktree',
      badge: ctx.worktreeCount,
      onSelect: callbacks?.onWorktreeSetup,
    });
  }
  nodes.push({
    kind: 'submenu',
    id: 'directory-and-code',
    label: labels.groupDirectoryAndCode,
    icon: 'folder',
    badge: !ctx.isRemote && ctx.worktreeCount > 0 ? ctx.worktreeCount : undefined,
    items: directoryAndCodeItems,
  });

  nodes.push({ kind: 'divider', id: 'row-lifecycle-divider' });

  if (ctx.isAcp && ctx.turnInFlight) {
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
  /** Current wrap state; absent while the part cannot switch it. */
  wrap?: boolean;
  /** Current fold state; absent while the part has nothing to open or close. */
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

/** An action is offered only where its callback is present: the caller leaves out what
 *  the part, the session or the platform cannot do now. */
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
  /** What acts on the selected text; listed first whenever there is a selection. */
  selectionItems: readonly WorkbenchMenuNode[];
  /** The conversation's own entries (find, prompts, session actions…), kept after a divider. */
  generalItems: readonly WorkbenchMenuNode[];
  labels: ConversationTargetLabels;
  callbacks: ConversationTargetCallbacks;
};

/** The entries one kind of target offers, in reading order, before availability. */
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

/**
 * The right-click menu of a conversation (ADR-6): what acts on the selection first, then
 * what the clicked part (code block, tool card, terminal, path, agent entry, message)
 * offers, then the conversation's own entries after a divider. A part that offers nothing
 * now, or a click outside any part, leaves the menu the conversation always had, so the
 * menu is never empty.
 */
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

/**
 * Computes a viewport-adaptive position for a second-level submenu.
 * Automatically flips to the left of the parent menu when right-side space is
 * insufficient (e.g. top-right stage `···` menu), aligns upward when bottom space
 * is tight, and clamps strictly inside `[margin, viewport - size - margin]`.
 */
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
