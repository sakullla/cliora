import { memo, useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { KeyboardEvent, MouseEvent, PointerEvent } from 'react';
import { Icon } from '../../components/Icon';
import { Button, IconButton } from '../../components/ui';
import { ToolIcon } from '../../components/ToolIcon';
import { altLabel, modLabel } from '../../lib/shortcut';
import { SessionActivityIcon } from './SessionActivityIcon';
import { SessionTitle, stableTitle } from './SessionTitle';
import { placeParts, type PlaceParts } from './railTitle';
import { ActivityGlyph } from './SessionTerminal';
import type { WorkbenchSession } from '../../types/launch';
import { remoteSessionMayExist, sessionConfirmedEnded } from './sessionState';
import type { TaskBucket, TaskState } from './sessionTaskState';
import styles from './SessionWorkbench.module.css';

export type SessionTone = 'live' | 'idle' | 'bell' | 'error' | 'ended' | 'warning';

export type SessionKindFilter = 'all' | 'acp' | 'terminal';
export type SessionStatusFilter = 'all' | 'attention' | 'running' | 'unread' | 'failed';
export type ConcreteSessionStatusFilter = Exclude<SessionStatusFilter, 'all'>;

export const RAIL_STATUS_FILTERS: readonly ConcreteSessionStatusFilter[] = [
  'attention',
  'running',
  'unread',
  'failed',
];

export type RailStatusCandidate = Pick<RailSession, 'session' | 'kind' | 'bucket' | 'attention' | 'unread' | 'tone'>;

export type RailStatusFilterSummary = {
  counts: Record<ConcreteSessionStatusFilter, number>;
  visibleStatuses: ConcreteSessionStatusFilter[];
  showStatusBar: boolean;
  shouldReset: boolean;
  totalMatchedKind: number;
};

export function matchesSessionStatusFilter(item: RailStatusCandidate, status: SessionStatusFilter): boolean {
  if (status === 'all') return true;
  if (status === 'attention') return item.bucket === 'attention' || item.attention;
  if (status === 'running') return item.session.running;
  if (status === 'unread') return item.unread;
  if (status === 'failed') {
    return item.tone === 'error' || (sessionConfirmedEnded(item.session) && item.session.exitCode != null && item.session.exitCode !== 0);
  }
  return true;
}

export function computeRailStatusFilters(
  sessions: readonly RailStatusCandidate[],
  kindFilter: SessionKindFilter = 'all',
  statusFilter: SessionStatusFilter = 'all',
): RailStatusFilterSummary {
  const kindMatched = kindFilter === 'all'
    ? sessions
    : sessions.filter((item) => (kindFilter === 'acp' ? item.kind === 'acp' : item.kind !== 'acp'));
  const counts: Record<ConcreteSessionStatusFilter, number> = {
    attention: 0,
    running: 0,
    unread: 0,
    failed: 0,
  };
  for (const item of kindMatched) {
    if (matchesSessionStatusFilter(item, 'attention')) counts.attention += 1;
    if (matchesSessionStatusFilter(item, 'running')) counts.running += 1;
    if (matchesSessionStatusFilter(item, 'unread')) counts.unread += 1;
    if (matchesSessionStatusFilter(item, 'failed')) counts.failed += 1;
  }
  const visibleStatuses = RAIL_STATUS_FILTERS.filter((status) => counts[status] > 0);
  const showStatusBar = kindMatched.length > 0 && (
    visibleStatuses.length >= 2
    || (visibleStatuses.length === 1 && counts[visibleStatuses[0]] < kindMatched.length)
  );
  const shouldReset = statusFilter !== 'all' && (!showStatusBar || counts[statusFilter] === 0);
  return {
    counts,
    visibleStatuses,
    showStatusBar,
    shouldReset,
    totalMatchedKind: kindMatched.length,
  };
}

/** What a session row or badge shows: the task state, or the command fact that replaces it. */
export type SessionCommand = {
  /** The semantic slot of the command fact, for styling and tests. */
  tone: string;
  label: string;
  /** The activity icon and colour that belong to that fact; one mapping for rail and stage. */
  activityTone: SessionTone;
};

/** Progress moves like output, a warning is amber, a failure is the error tone. */
export function commandActivityTone(tone: string): SessionTone {
  if (tone === 'progress' || tone === 'indeterminate' || tone === 'running') return 'live';
  if (tone === 'warning') return 'warning';
  if (tone === 'error' || tone === 'failed') return 'error';
  return 'idle';
}

/**
 * A command fact may replace the task state only while the task is neutral. Waiting for a person,
 * a review, a failure and an ended session stay visible: a progress bar must never hide them.
 */
export function commandReplacesTask(task: TaskState): boolean {
  return task === 'working' || task === 'unknown';
}

export type RailGroupKind = 'project' | 'directory' | 'endpoint';

export type RailProjectPrefill = {
  projectId?: string;
  remoteProjectId?: string;
  directory?: string;
};

export type RailSession = {
  session: WorkbenchSession;
  name: string;
  title: string;
  place: string;
  directory: string;
  elapsed: string;
  tone: SessionTone;
  pinned: boolean;
  attention: boolean;
  unread: boolean;
  /** The shared task state, computed once for the rail, the stage and the attention entry. */
  task: TaskState;
  bucket: TaskBucket;
  taskLabel: string;
  taskHint: string | null;
  /** The terminal's own command phase or program progress, worded; null when there is nothing to say. */
  command: SessionCommand | null;
  /** 0 or 1 while the session is on screen in a split; null otherwise. */
  pane: number | null;
  /** Whether this row is an ACP conversation or a terminal session. */
  kind?: 'acp' | 'terminal';
  /** Whether this row is archived into the bottom collapsible Archived section (R1). */
  archived?: boolean;
  /** Pure-frontend user-assigned custom display name, if set (R4). */
  customName?: string;
  /** Stable project / directory / endpoint thread grouping metadata (R2). */
  groupKey: string;
  groupLabel: string;
  groupKind: RailGroupKind;
  projectPrefill?: RailProjectPrefill;
  /** Resolved Git branch & Worktree flag for per-row badges inside repo-grouped threads (R2). */
  branch?: string | null;
  isWorktree?: boolean;
};

export type RailProjectGroup = {
  key: string;
  label: string;
  kind: RailGroupKind;
  prefill?: RailProjectPrefill;
  items: RailSession[];
  visibleItems: RailSession[];
  collapsed: boolean;
  count: number;
};

/**
 * Computes the exact project-threaded & visible rail order used by both `SessionRail` rendering
 * and `Ctrl+Tab` keyboard stepping, so search auto-expansion and group collapse always match.
 * Threads remain anchored inside their project/directory/endpoint group across status changes.
 */
export function groupRailSessions(
  sessions: RailSession[],
  options: {
    kindFilter?: SessionKindFilter;
    statusFilter?: SessionStatusFilter;
    endedCollapsed: boolean;
    archivedCollapsed?: boolean;
    collapsedProjects?: ReadonlySet<string>;
    narrow: boolean;
    search: string;
    selectedId: string | null;
  },
) {
  const hasSearch = !!options.search.trim();
  const kindFilter = options.kindFilter ?? 'all';
  const statusFilter = options.statusFilter ?? 'all';
  const hasActiveFilter = hasSearch || kindFilter !== 'all' || statusFilter !== 'all';
  const kindMatched = kindFilter === 'all'
    ? sessions
    : sessions.filter((item) => kindFilter === 'acp' ? item.kind === 'acp' : item.kind !== 'acp');
  const visibleSessions = statusFilter === 'all'
    ? kindMatched
    : kindMatched.filter((item) => matchesSessionStatusFilter(item, statusFilter));

  // Archived sessions move into the bottom Archived section without stopping their processes (R1).
  const archivedSessions = visibleSessions.filter((item) => item.archived);
  const archivedIdSet = new Set(archivedSessions.map((item) => item.session.id));
  const activeSessions = visibleSessions.filter((item) => !archivedIdSet.has(item.session.id));

  // Confirmed ended sessions (neither pinned nor unconfirmed remote) settle into the ended group.
  const endedSessions = activeSessions.filter(
    (item) => !item.pinned && !remoteSessionMayExist(item.session) && item.bucket === 'ended',
  );
  const endedIds = new Set(endedSessions.map((item) => item.session.id));
  const liveSessions = activeSessions.filter((item) => !endedIds.has(item.session.id));

  // Group active threads by project / directory / endpoint; pinned threads float to the top of
  // their own group without jumping across groups when state changes.
  const groupOrder: string[] = [];
  const groupBuckets = new Map<string, { label: string; kind: RailGroupKind; prefill?: RailProjectPrefill; pinned: RailSession[]; normal: RailSession[] }>();
  for (const item of liveSessions) {
    const key = item.groupKey || 'dir:__other';
    let entry = groupBuckets.get(key);
    if (!entry) {
      entry = {
        label: item.groupLabel || item.place || item.name,
        kind: item.groupKind ?? 'directory',
        prefill: item.projectPrefill,
        pinned: [],
        normal: [],
      };
      groupBuckets.set(key, entry);
      groupOrder.push(key);
    } else if (!entry.prefill && item.projectPrefill) {
      entry.prefill = item.projectPrefill;
    }
    if (item.pinned) entry.pinned.push(item);
    else entry.normal.push(item);
  }

  const collapsedProjects = options.collapsedProjects ?? new Set<string>();
  const projectGroups: RailProjectGroup[] = groupOrder.map((key) => {
    const entry = groupBuckets.get(key)!;
    const items = [...entry.pinned, ...entry.normal];
    const collapsed = collapsedProjects.has(key) && !options.narrow && !hasActiveFilter;
    const visibleItems = collapsed ? items.filter((item) => item.session.id === options.selectedId) : items;
    return {
      key,
      label: entry.label,
      kind: entry.kind,
      prefill: entry.prefill,
      items,
      visibleItems,
      collapsed,
      count: items.length,
    };
  });

  // Searching or filtering temporarily expands folded groups so matches inside them are immediately reachable.
  const effectiveEndedCollapsed = options.endedCollapsed && !options.narrow && !hasActiveFilter;
  const endedVisible = effectiveEndedCollapsed ? endedSessions.filter((item) => item.session.id === options.selectedId) : endedSessions;
  const effectiveArchivedCollapsed = (options.archivedCollapsed ?? true) && !options.narrow && !hasActiveFilter;
  const archivedVisible = effectiveArchivedCollapsed
    ? archivedSessions.filter((item) => item.session.id === options.selectedId)
    : archivedSessions;
  const renderedIds = [
    ...projectGroups.flatMap((group) => group.visibleItems),
    ...endedVisible,
    ...archivedVisible,
  ].map((item) => item.session.id);

  return {
    hasSearch,
    visibleSessions,
    projectGroups,
    endedSessions,
    endedVisible,
    effectiveEndedCollapsed,
    archivedSessions,
    archivedVisible,
    effectiveArchivedCollapsed,
    renderedIds,
  };
}
/** Search stays reachable whenever at least one session exists (R2). */
export const RAIL_SEARCH_MIN = 1;

/** A folder label that folds its shared head first, so sibling checkouts stay distinguishable. */
export function PlaceLabel({ text, parts }: { text: string; parts?: PlaceParts }) {
  if (!parts?.head) return <span className={styles.placeTail}>{text}</span>;
  return <><span className={styles.placeHead}>{parts.head}</span><span className={styles.placeTail}>{parts.tail}</span></>;
}

/** Pointer travel before a press on a session becomes a drag instead of a click. */
const DRAG_THRESHOLD = 5;
/** Distance from the list edge where a drag scrolls the list. */
const DRAG_EDGE = 28;

type DragPress = { id: string; group: string; pointerId: number; startY: number; startScroll: number; node: HTMLElement; active: boolean };
type DragView = { id: string; group: string; offset: number; target: string | null; after: boolean };

/** Insert `id` before or after `target` inside `ids`; null target means the end. */
export function moveWithin(ids: string[], id: string, target: string | null, after: boolean): string[] {
  const rest = ids.filter((item) => item !== id);
  if (target === null || !rest.includes(target)) return [...rest, id];
  const index = rest.indexOf(target) + (after ? 1 : 0);
  return [...rest.slice(0, index), id, ...rest.slice(index)];
}

/** True when a double-click landed on a session's tool icon (the rail toggle target). */
function onIcon(event: MouseEvent<HTMLElement>): boolean {
  return event.target instanceof Element && !!event.target.closest('[data-rail-icon]');
}

/** Last non-empty path segment for disambiguating subtitles when a row's place matches its group header. */
function directoryTail(path: string): string {
  const trimmed = path.trim().replace(/[\\/]+$/, '');
  if (!trimmed) return '';
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? '';
}

export type SessionRailProps = {
  sessions: RailSession[];
  total: number;
  /** Whether the current host scope (local or remote) has both ACP chat and terminal sessions. */
  hasMixedKinds?: boolean;
  /** Active host scope key; switching between local and remote resets filters cleanly. */
  scopeKey?: string;
  /** Controlled kind filter kept optional for backward compatibility. */
  kindFilter?: SessionKindFilter;
  onKindFilterChange?: (filter: SessionKindFilter) => void;
  /** Controlled status filter for quick triage (R1). */
  statusFilter?: SessionStatusFilter;
  /** Precomputed host-scope status availability summary so search queries do not hide status chips. */
  statusFilters?: RailStatusFilterSummary;
  onStatusFilterChange?: (filter: SessionStatusFilter) => void;
  /** Optional cross-host Global Inbox trigger docked in the rail header (R3). */
  inboxSlot?: ReactNode;
  /** Folded project/directory group keys persisted by the workbench (R2). */
  collapsedProjects?: ReadonlySet<string>;
  onToggleProjectGroup?: (groupKey: string) => void;
  /** Opens the direct-chat launcher prefilled for a specific project/directory group. */
  onNewSessionForProject?: (prefill: RailProjectPrefill) => void;
  /** Row currently undergoing inline frontend rename, if any (R4). */
  renamingSessionId?: string | null;
  onCommitRename?: (id: string, name: string) => void;
  onCancelRename?: () => void;
  running: number;
  ended: number;
  search: string;
  selectedId: string | null;
  /** A strip above the terminal (narrow windows) instead of a vertical list. */
  narrow: boolean;
  slim: boolean;
  /** Shown inside the app sidebar, whose own toggle folds it. */
  docked?: boolean;
  /** Shown inside the narrow-window switcher popover drawer. */
  drawer?: boolean;
  busy: boolean;
  canLaunch: boolean;
  endedCollapsed: boolean;
  archivedCollapsed?: boolean;
  onSearch: (query: string) => void;
  onSelect: (id: string, focusTerminal?: boolean) => void;
  onNewSession: () => void;
  onOpenMenu: (session: WorkbenchSession, x: number, y: number, trigger?: HTMLElement | null) => void;
  onRemove: (session: WorkbenchSession) => void;
  onClearEnded: () => void;
  onClearArchived?: () => void;
  onToggleSlim: () => void;
  onToggleEnded: () => void;
  onToggleArchived?: () => void;
  /** A vertical list was rearranged inside one group; `ids` is the group's new order. */
  onReorder?: (group: string, ids: string[]) => void;
};

/**
 * The session list is memoised: the workbench re-renders for many reasons, and the list only
 * has to follow the facts it shows.
 */
export const SessionRail = memo(function SessionRail({ sessions, total, hasMixedKinds = false, kindFilter: controlledKindFilter, onKindFilterChange, statusFilter: controlledStatusFilter, statusFilters, onStatusFilterChange, inboxSlot, collapsedProjects, onToggleProjectGroup, onNewSessionForProject, renamingSessionId = null, onCommitRename, onCancelRename, running, ended, search, selectedId, narrow, slim, docked = false, drawer = false, busy, canLaunch, endedCollapsed, archivedCollapsed = true, onSearch, onSelect, onNewSession, onOpenMenu, onRemove, onClearEnded, onClearArchived, onToggleSlim, onToggleEnded, onToggleArchived, onReorder }: SessionRailProps) {
  const { t } = useTranslation();
  const listRef = useRef<HTMLDivElement>(null);
  const press = useRef<DragPress | null>(null);
  const swallowClick = useRef(false);
  const [drag, setDrag] = useState<DragView | null>(null);
  const effectiveKindFilter: SessionKindFilter = controlledKindFilter ?? 'all';
  const effectiveStatusFilter: SessionStatusFilter = controlledStatusFilter ?? 'all';
  const [renameDraft, setRenameDraft] = useState('');
  const renameInputRef = useRef<HTMLInputElement>(null);
  const renameFinishedRef = useRef(false);
  useEffect(() => {
    if (!renamingSessionId) return;
    const row = sessions.find((item) => item.session.id === renamingSessionId);
    setRenameDraft(row?.customName ?? (row?.title ? stableTitle(row.title) : ''));
    renameFinishedRef.current = false;
    const frame = requestAnimationFrame(() => {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    });
    return () => cancelAnimationFrame(frame);
  }, [renamingSessionId]);
  const commitRename = (id: string, restoreFocus = false) => {
    if (renameFinishedRef.current) return;
    renameFinishedRef.current = true;
    onCommitRename?.(id, renameDraft);
    if (restoreFocus) {
      requestAnimationFrame(() => listRef.current?.querySelector<HTMLButtonElement>(`[data-session-id="${CSS.escape(id)}"]`)?.focus());
    }
  };
  const cancelRename = (id: string) => {
    if (renameFinishedRef.current) return;
    renameFinishedRef.current = true;
    onCancelRename?.();
    requestAnimationFrame(() => listRef.current?.querySelector<HTMLButtonElement>(`[data-session-id="${CSS.escape(id)}"]`)?.focus());
  };
  const compact = slim && !narrow;
  // Dragging reorders the visible vertical list only: the narrow strip scrolls sideways and a
  // filtered list hides sessions whose place would be ambiguous.
  const canDrag = !!onReorder && !narrow && !search.trim() && effectiveKindFilter === 'all' && effectiveStatusFilter === 'all' && !renamingSessionId;
  const showSearch = !compact && !narrow && (total >= RAIL_SEARCH_MIN || !!search);
  const toggleLabel = compact ? t('sessions.railExpand') : t('sessions.railCollapse');
  const toggleTitle = `${toggleLabel} (${modLabel}+Shift+B) · ${t('sessions.railToggleHint')}`;
  const computedStatusFilters = statusFilters ?? computeRailStatusFilters(sessions, effectiveKindFilter, effectiveStatusFilter);
  const showKindFilterBar = (hasMixedKinds || effectiveKindFilter !== 'all') && !!onKindFilterChange;
  const showStatusFilterBar = !!onStatusFilterChange && computedStatusFilters.showStatusBar;
  const statusFilterLabels: Record<ConcreteSessionStatusFilter, string> = {
    attention: t('sessions.railStatusAttention'),
    running: t('sessions.railStatusRunning'),
    unread: t('sessions.railStatusUnread'),
    failed: t('sessions.railStatusFailed'),
  };

  const places = placeParts(sessions.map((item) => item.place));
  const grouped = groupRailSessions(sessions, {
    kindFilter: effectiveKindFilter,
    statusFilter: effectiveStatusFilter,
    endedCollapsed,
    archivedCollapsed,
    collapsedProjects,
    narrow,
    search,
    selectedId,
  });
  const {
    visibleSessions,
    projectGroups,
    endedSessions,
    endedVisible,
    effectiveEndedCollapsed,
    archivedSessions,
    archivedVisible,
    effectiveArchivedCollapsed,
    renderedIds,
  } = grouped;
  // Text search filters the list before the rail sees it, so a selected session hidden by search is absent.
  const selectedRow = selectedId != null ? sessions.find((item) => item.session.id === selectedId) ?? null : null;
  const hiddenSelected = selectedRow && !visibleSessions.some((entry) => entry.session.id === selectedRow.session.id) ? selectedRow : null;
  const hiddenBySearch = !!search.trim() && selectedId != null && !selectedRow;
  const selectedHidden = !!hiddenSelected || hiddenBySearch;

  function clearFilters() {
    if (effectiveKindFilter !== 'all') onKindFilterChange?.('all');
    if (effectiveStatusFilter !== 'all') onStatusFilterChange?.('all');
    if (search) onSearch('');
  }

  function onListKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape' && press.current?.active) { event.preventDefault(); cancelDrag(); return; }
    // Alt+Shift+Up/Down moves the focused session inside its group, the keyboard twin of dragging.
    if (canDrag && event.altKey && event.shiftKey && !event.ctrlKey && !event.metaKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
      const id = (document.activeElement as HTMLElement | null)?.dataset.sessionId;
      const group = reorderGroups.find((item) => item.items.some((entry) => entry.session.id === id));
      if (!id || !group || group.items.length < 2) return;
      event.preventDefault();
      const ids = group.items.map((item) => item.session.id);
      const index = ids.indexOf(id);
      const next = index + (event.key === 'ArrowUp' ? -1 : 1);
      if (next < 0 || next >= ids.length) return;
      onReorder?.(group.key, moveWithin(ids, id, ids[next], event.key === 'ArrowDown'));
      requestAnimationFrame(() => listRef.current?.querySelector<HTMLButtonElement>(`[data-session-id="${CSS.escape(id)}"]`)?.focus());
      return;
    }
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (!['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    const tabs = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]:not(:disabled)')];
    const current = tabs.indexOf(document.activeElement as HTMLButtonElement);
    if (current < 0) return;
    event.preventDefault();
    const next = event.key === 'Home' ? 0
      : event.key === 'End' ? tabs.length - 1
        : (current + (event.key === 'ArrowDown' || event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
    const target = tabs[next];
    const sessionId = target.dataset.sessionId;
    if (sessionId) onSelect(sessionId, false);
    target.focus();
  }

  const allActiveSessions = sessions;
  // Tasks that need a person (approval/question/bell/unread error) and are not on screen: top bar jumps straight to them.
  const waiting = allActiveSessions.filter((item) => item.bucket === 'attention' && item.session.id !== selectedId);
  const reorderGroups: { key: string; items: RailSession[] }[] = [
    ...projectGroups.map((group) => ({ key: group.key, items: group.visibleItems })),
    ...(endedVisible.length > 0 ? [{ key: 'ended', items: endedVisible }] : []),
  ];

  function cancelDrag() {
    const current = press.current;
    if (current?.active && current.node.hasPointerCapture(current.pointerId)) current.node.releasePointerCapture(current.pointerId);
    press.current = null;
    setDrag(null);
  }

  function onPressStart(event: PointerEvent<HTMLButtonElement>, id: string, group: string) {
    if (!canDrag || event.button !== 0 || !event.isPrimary || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    if ((reorderGroups.find((item) => item.key === group)?.items.length ?? 0) < 2) return;
    press.current = { id, group, pointerId: event.pointerId, startY: event.clientY, startScroll: listRef.current?.scrollTop ?? 0, node: event.currentTarget, active: false };
  }

  function onPressMove(event: PointerEvent<HTMLButtonElement>) {
    const current = press.current;
    const list = listRef.current;
    if (!current || !list || event.pointerId !== current.pointerId) return;
    if (!current.active) {
      if (Math.abs(event.clientY - current.startY) < DRAG_THRESHOLD) return;
      current.active = true;
      current.node.setPointerCapture(current.pointerId);
    }
    event.preventDefault();
    const box = list.getBoundingClientRect();
    if (event.clientY < box.top + DRAG_EDGE) list.scrollTop -= 8;
    else if (event.clientY > box.bottom - DRAG_EDGE) list.scrollTop += 8;
    // Escape group keys (paths/project IDs may contain slashes, colons or quotes) before querying siblings.
    const rows = [...list.querySelectorAll<HTMLElement>(`[data-drag-group="${CSS.escape(current.group)}"]`)].filter((row) => row.dataset.dragId !== current.id);
    let target: string | null = null;
    let after = false;
    for (const row of rows) {
      const rect = row.getBoundingClientRect();
      if (event.clientY < rect.top + rect.height / 2) { target = row.dataset.dragId ?? null; break; }
    }
    if (target === null && rows.length) { target = rows[rows.length - 1].dataset.dragId ?? null; after = true; }
    setDrag({ id: current.id, group: current.group, offset: event.clientY - current.startY + list.scrollTop - current.startScroll, target, after });
  }

  function onPressEnd(event: PointerEvent<HTMLButtonElement>) {
    const current = press.current;
    if (!current || event.pointerId !== current.pointerId) return;
    if (current.active && drag && drag.id === current.id) {
      const group = reorderGroups.find((item) => item.key === current.group);
      if (group) {
        const ids = group.items.map((item) => item.session.id);
        const next = moveWithin(ids, current.id, drag.target, drag.after);
        if (next.join('\n') !== ids.join('\n')) onReorder?.(current.group, next);
      }
      // The release still dispatches a click on the dragged card; it must not reselect.
      swallowClick.current = true;
      window.setTimeout(() => { swallowClick.current = false; }, 0);
    }
    cancelDrag();
  }

  // One tab stop for the whole list: the arrow keys move between rows (see onListKeyDown), so
  // Tab leaves the rail instead of walking through every session. The row that holds the stop
  // is the selected one when it is on screen, otherwise the first row that is.
  const tabbableId = selectedId != null && renderedIds.includes(selectedId) ? selectedId : renderedIds[0] ?? null;

  const renderSession = (item: RailSession, group: string, groupLabel?: string) => {
    const { session } = item;
    const selected = session.id === selectedId;
    const isRenaming = renamingSessionId === session.id && !compact;
    // A command fact takes the row's state slot while the task is neutral; otherwise the task wins.
    const command = item.command && commandReplacesTask(item.task) ? item.command : null;
    const failed = sessionConfirmedEnded(session) && session.exitCode != null && session.exitCode !== 0;
    const yolo = session.mode === 'yolo';
    const modeHint = item.kind === 'acp' ? t('sessions.acpModeChatHint') : item.kind === 'terminal' ? t('sessions.acpModeTerminalHint') : '';
    const branchHint = item.isWorktree
      ? `${t('sessions.railWorktreeBadge')}${item.branch ? ` · ${item.branch}` : ''}`
      : (item.branch ?? '');
    const tooltip = [stableTitle(item.title), item.place, [item.name, modeHint, yolo ? t('sessions.modeYolo') : '', branchHint].filter(Boolean).join(' · '), item.directory, item.taskLabel, item.taskHint, item.command?.label ?? ''].filter(Boolean).join('\n');
    const pending = !session.running && remoteSessionMayExist(session);
    // The command's own wording replaces the task wording, and its icon replaces the task icon.
    const state = pending ? t('sessions.sshNeedsCheck') : command ? command.label : item.taskLabel;
    const rowTone: SessionTone = pending ? 'ended' : command ? command.activityTone : item.tone;
    // Avoid repeating the parent project group label on every row inside that group (R4).
    const normalizedGroup = groupLabel?.trim() ?? '';
    const normalizedPlace = item.place.trim();
    const duplicateGroupPlace = !!item.title && !!normalizedGroup && !!normalizedPlace && normalizedPlace === normalizedGroup;
    const subtitleContent = (() => {
      if (!item.title) return <span className={styles.placeTail}>{item.name}</span>;
      if (!duplicateGroupPlace) return <PlaceLabel text={item.place} parts={places.get(item.place)} />;
      const cleanTitle = stableTitle(item.title).trim().toLowerCase();
      const cleanTool = item.name.trim();
      if (cleanTool && cleanTool.toLowerCase() !== cleanTitle) {
        return <span className={styles.placeTail}>{cleanTool}</span>;
      }
      const tail = directoryTail(item.directory);
      if (tail && tail !== normalizedGroup) {
        return <span className={styles.placeTail}>{tail}</span>;
      }
      const fallback = modeHint || state || cleanTool;
      return <span className={styles.placeTail}>{fallback}</span>;
    })();
    // A running session that is only waiting for input already reads that way from its tool icon
    // and quiet state dot; repeating the label on every row would spend the room titles need.
    // A command fact is news, so it is never hidden as quiet.
    const quietState = !pending && !command && item.task === 'unknown' && item.session.running && item.taskLabel === t('sessions.stateIdle');
    const dragging = drag?.id === session.id;
    const dropMark = drag && !dragging && drag.group === group && drag.target === session.id ? (drag.after ? 'after' : 'before') : undefined;
    const showRemove = !session.running || (narrow && selected);
    return <div key={session.id} className={styles.row} data-running={session.running || undefined} data-pending={pending || undefined} data-attention={item.attention || undefined} data-archived={item.archived || undefined} data-task={item.task} data-bucket={item.bucket} data-selected={selected || undefined} data-on-screen={item.pane != null || undefined} data-session-kind={item.kind || undefined} data-renaming={isRenaming || undefined}
      data-drag-group={group} data-drag-id={session.id} data-dragging={dragging || undefined} data-drop={dropMark}
      style={dragging ? { transform: `translateY(${drag.offset}px)` } : undefined}>
      {isRenaming ? <div className={`${styles.session} ${styles.sessionRenaming}`} data-session-id={session.id} aria-selected={selected}>
        <span className={styles.sessionIconWrap} data-rail-icon="" data-tone={pending ? 'pending' : rowTone}>
          <ToolIcon toolId={session.toolId} size={18} />
          <SessionActivityIcon tone={rowTone} slot="rail" className={styles.sessionStateDot} />
        </span>
        <span className={styles.sessionBody}>
          <input
            ref={renameInputRef}
            type="text"
            className={styles.sessionRenameInput}
            data-session-rename-input={session.id}
            value={renameDraft}
            maxLength={120}
            aria-label={t('sessions.renameSessionInput')}
            placeholder={t('sessions.renameSessionPlaceholder')}
            onChange={(event) => setRenameDraft(event.target.value)}
            onClick={(event) => event.stopPropagation()}
            onPointerDown={(event) => event.stopPropagation()}
            onBlur={() => commitRename(session.id, false)}
            onKeyDown={(event) => {
              event.stopPropagation();
              if (event.nativeEvent.isComposing) return;
              if (event.key === 'Enter') {
                event.preventDefault();
                commitRename(session.id, true);
              } else if (event.key === 'Escape') {
                event.preventDefault();
                cancelRename(session.id);
              }
            }}
          />
          <span className={styles.sessionSub}>
            {item.kind && <span className={styles.kindTag} data-session-kind={item.kind} title={modeHint} aria-hidden="true">
              <Icon name={item.kind === 'acp' ? 'chat' : 'terminal'} size={10} />
            </span>}
            <span className={styles.sessionPlace}>{subtitleContent}</span>
          </span>
        </span>
      </div> : <button type="button" role="tab" tabIndex={session.id === tabbableId ? 0 : -1} data-session-id={session.id} className={styles.session} aria-selected={selected} aria-haspopup="menu" title={tooltip}
        onPointerDown={(event) => onPressStart(event, session.id, group)}
        onPointerMove={onPressMove}
        onPointerUp={onPressEnd}
        onPointerCancel={cancelDrag}
        onLostPointerCapture={() => { if (press.current?.active) cancelDrag(); }}
        onClickCapture={(event) => { if (swallowClick.current) { swallowClick.current = false; event.preventDefault(); event.stopPropagation(); } }}
        onClick={() => onSelect(session.id)}
        onDoubleClick={(event) => { if (!narrow && onIcon(event)) { event.preventDefault(); onToggleSlim(); } }}
        // Middle-click closes like a browser tab; a running session still asks before ending.
        onMouseDown={(event) => { if (event.button === 1) event.preventDefault(); }}
        onAuxClick={(event) => { if (event.button === 1 && !busy) { event.preventDefault(); onRemove(session); } }}
        onContextMenu={(event) => { event.preventDefault(); onOpenMenu(session, event.clientX, event.clientY, event.currentTarget); }}
        onKeyDown={(event) => {
          if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
            event.preventDefault();
            const rect = event.currentTarget.getBoundingClientRect();
            onOpenMenu(session, rect.left + 24, rect.bottom - 6, event.currentTarget);
          }
        }}>
        <span className={styles.sessionIconWrap} data-rail-icon="" data-tone={pending ? 'pending' : rowTone}>
          <ToolIcon toolId={session.toolId} size={compact ? 20 : 18} />
          <SessionActivityIcon tone={rowTone} slot="rail" className={styles.sessionStateDot} />
          {compact && (item.unread || item.attention) && <span className={styles.slimNotice} data-attention={item.attention || undefined} aria-hidden="true" />}
        </span>
        <span className={styles.sessionBody}>
          <span className={styles.sessionTop}>
            {item.pinned && <span className={styles.pinBadge} title={t('sessions.unpinSession')}><Icon name="pin" size={12} /></span>}
            <strong className={item.title ? undefined : styles.placeLine} title={item.title ? stableTitle(item.title) : undefined}>{item.title ? <><ActivityGlyph sessionId={session.id} /><SessionTitle title={stableTitle(item.title)} /></> : <PlaceLabel text={item.place} parts={places.get(item.place)} />}</strong>
            {item.unread && <span className={styles.unreadDot} title={t('sessions.unread')} aria-label={t('sessions.unread')} />}
          </span>
          <span className={styles.sessionSub}>
            {item.kind && <span className={styles.kindTag} data-session-kind={item.kind} title={modeHint} aria-hidden="true">
              <Icon name={item.kind === 'acp' ? 'chat' : 'terminal'} size={10} />
            </span>}
            <span className={styles.sessionPlace}>{subtitleContent}</span>
            {/* YOLO is a launch setting: the title bar says it for the session in front, and the
                row keeps it in its hover text and spoken name instead of a badge on every row. */}
            {item.pane != null && <span className={styles.paneTag} title={t('sessions.splitView')}><Icon name="columns" size={11} />{item.pane + 1}</span>}
            {failed && <span className={styles.exitTag}>{t('sessions.exitCode', { code: session.exitCode })}</span>}
          </span>
          <span className={styles.srOnly}>{[item.title ? item.name : '', modeHint, yolo ? t('sessions.modeYolo') : '', item.taskLabel, item.taskHint, item.command?.label ?? ''].filter(Boolean).join(' · ')}</span>
        </span>
        {/* What the session is doing now — only when it needs saying — then how long it has run. */}
        <span className={styles.sessionMeta} data-tone={pending ? 'pending' : rowTone} data-task={item.task} data-command={command?.tone} data-quiet={quietState || undefined} aria-hidden="true">
          {!quietState && <span className={styles.sessionState}>{state}</span>}
          {session.running && item.elapsed && <span className={styles.sessionTime}>{item.elapsed}</span>}
        </span>
      </button>}
      {!isRenaming && <div className={styles.rowActions}>
        <IconButton size="sm" className={styles.rowMenuBtn} aria-label={t('sessions.sessionMenu', { name: item.name })} title={t('sessions.moreActions')} icon={<Icon name="more" size={16} />} onClick={(event) => {
          const rect = event.currentTarget.getBoundingClientRect();
          // Closing a row menu hands focus back to the row's tab via fallbackFocusSelector.
          onOpenMenu(session, rect.left, rect.bottom + 5, null);
        }} />
        {showRemove && <IconButton size="sm" className={styles.rowRemove} aria-label={session.running ? t('sessions.end') : t('sessions.removeSessionLabel', { name: item.name })} title={session.running ? t('sessions.end') : t('sessions.removeSession')} disabled={busy} onClick={() => onRemove(session)} icon={<Icon name="close" size={12} />} />}
      </div>}
    </div>;
  };

  return <aside className={styles.rail} aria-label={t('sessions.listLabel')} data-slim={compact || undefined} data-strip={narrow || undefined} data-docked={docked || undefined} data-drawer={drawer || undefined}>
    <div className={styles.railHead} onDoubleClick={(event) => { if (!narrow && !drawer && event.target === event.currentTarget) onToggleSlim(); }}>
      <div className={styles.railTitleRow}>
        {/* Docked in the app sidebar, the page icon row already names the page and each group
            label carries its count, so the heading stays for assistive tech only. */}
        <h1 className={narrow || compact || docked || drawer ? styles.srOnly : styles.railTitle} tabIndex={-1}>{t('common.pages.sessions.title')}</h1>
        {!compact && !narrow && !docked && !drawer && total > 0 && <span className={styles.railCount} title={t('sessions.summary', { running, ended })}><span className={styles.liveDot} data-live={running > 0 || undefined} aria-hidden="true" />{running > 0 ? t('sessions.runningCount', { count: running }) : t('sessions.railQuiet')}</span>}
        <span className={styles.railCompactLabel} aria-hidden="true"><Icon name="terminal" size={16} /></span>
        {narrow && !compact && inboxSlot}
        {canLaunch && (compact || narrow) && <IconButton size="sm" variant="primary" className={styles.newSessionBtn} aria-label={t('sessions.newSession')} title={`${t('sessions.newSession')} (${altLabel}+N)`} aria-keyshortcuts="Alt+N" onClick={onNewSession} icon={<Icon name="plus" size={16} />} />}
      </div>
      {!compact && !narrow && !showSearch && (canLaunch || inboxSlot) && (
        <div className={styles.railPrimaryRow}>
          {canLaunch && <Button variant="primary" className={styles.railNewBtn} aria-label={t('sessions.newSession')} title={`${t('sessions.newSession')} (${altLabel}+N)`} aria-keyshortcuts="Alt+N" onClick={onNewSession} icon={<Icon name="plus" size={15} />}><span>{t('sessions.newSession')}</span><kbd className={styles.railNewKbd} aria-hidden="true">{altLabel} N</kbd></Button>}
          {inboxSlot}
        </div>
      )}
      {/* With enough sessions to search, search and new session share one row so the list starts higher. */}
      {showSearch && <div className={styles.railTools}>
        <div className={styles.railSearchField} data-field-frame="">
          <Icon name="search" size={14} />
          <input type="search" value={search} placeholder={t('sessions.searchPlaceholder')} aria-label={t('sessions.searchPlaceholder')} onChange={(event) => onSearch(event.target.value)} onKeyDown={(event) => { if (event.key === 'Escape' && search) { event.preventDefault(); onSearch(''); } }} />
          {search && <button type="button" className={styles.railSearchClear} aria-label={t('sessions.clearFilter')} title={t('sessions.clearFilter')} onClick={() => onSearch('')}><Icon name="close" size={12} /></button>}
        </div>
        {inboxSlot}
        {canLaunch && <IconButton variant="primary" className={styles.railNewSquare} aria-label={t('sessions.newSession')} title={`${t('sessions.newSession')} (${altLabel}+N)`} aria-keyshortcuts="Alt+N" onClick={onNewSession} icon={<Icon name="plus" size={16} />} />}
      </div>}
      {!compact && !narrow && total > 0 && (showKindFilterBar || showStatusFilterBar) && (
        <div className={styles.railFilterBar} data-rail-filters="">
          {showKindFilterBar && (
            <div className={styles.railFilterGroup} role="group" aria-label={t('sessions.launchInteractionLabel')} data-rail-kind-filter="">
              {([
                ['all', t('sessions.railKindAll')],
                ['acp', t('sessions.railKindChat')],
                ['terminal', t('sessions.railKindTerminal')],
              ] as const).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  className={styles.railFilterChip}
                  data-filter-kind={value}
                  aria-pressed={effectiveKindFilter === value}
                  onClick={() => onKindFilterChange(value)}
                >
                  {label}
                </button>
              ))}
            </div>
          )}
          {showStatusFilterBar && (
            <div className={styles.railFilterGroup} role="group" aria-label={t('sessions.railStatusAll')} data-rail-status-filter="">
              <button
                type="button"
                className={styles.railFilterChip}
                data-filter-status="all"
                aria-pressed={effectiveStatusFilter === 'all'}
                onClick={() => onStatusFilterChange('all')}
              >
                {t('sessions.railStatusAll')}
              </button>
              {computedStatusFilters.visibleStatuses.map((value) => (
                <button
                  key={value}
                  type="button"
                  className={styles.railFilterChip}
                  data-filter-status={value}
                  aria-pressed={effectiveStatusFilter === value}
                  onClick={() => onStatusFilterChange(value)}
                >
                  {statusFilterLabels[value]}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
      {selectedHidden && <div className={styles.railFilterNotice} role="status" data-rail-filter-notice="">
        <span className={styles.railFilterNoticeText} title={hiddenSelected ? stableTitle(hiddenSelected.title) || hiddenSelected.name : undefined}>
          <Icon name="eyeOff" size={12} />
          <span>{t('sessions.railSelectedHidden', '当前选中会话已隐藏')}</span>
        </span>
        <button type="button" className={styles.railFilterNoticeClear} onClick={clearFilters}>
          {t('sessions.clearKindFilter', '显示全部')}
        </button>
      </div>}
      {!compact && !narrow && waiting.length > 0 && <button type="button" className={styles.railAttention} data-rail-attention="" title={waiting.map((item) => item.title || item.name).join('\n')} onClick={() => {
        const target = waiting[0];
        if (effectiveKindFilter !== 'all' && !visibleSessions.some((item) => item.session.id === target.session.id)) onKindFilterChange?.('all');
        if (effectiveStatusFilter !== 'all' && !visibleSessions.some((item) => item.session.id === target.session.id)) onStatusFilterChange?.('all');
        if (target.archived && archivedCollapsed) onToggleArchived?.();
        else if (target.groupKey && collapsedProjects?.has(target.groupKey)) onToggleProjectGroup?.(target.groupKey);
        onSelect(target.session.id);
      }}>
        <SessionActivityIcon tone="bell" slot="rail" className={styles.railAttentionIcon} />
        <span>{t('sessions.attentionJump', { count: waiting.length })}</span>
        <Icon name="arrowRight" size={13} />
      </button>}
    </div>

    <div ref={listRef} className={styles.list} role="tablist" aria-label={t('sessions.listLabel')} aria-orientation={narrow ? 'horizontal' : 'vertical'} data-dragging={drag ? '' : undefined} onKeyDown={onListKeyDown}>
      {projectGroups.map((group) => <div key={group.key} className={styles.sessionGroup} role="presentation" data-group={group.key} data-group-kind={group.kind}>
        <div className={styles.groupLabel} role="presentation">
          {!compact && !narrow
            ? <button
                type="button"
                className={styles.groupToggle}
                aria-expanded={!group.collapsed}
                title={group.collapsed ? t('sessions.railGroupExpand', { name: group.label }) : t('sessions.railGroupCollapse', { name: group.label })}
                onClick={() => onToggleProjectGroup?.(group.key)}
              >
                <Icon name="chevronDown" size={11} />
                <Icon name={group.kind === 'endpoint' ? 'plug' : 'folder'} size={12} className={styles.groupKindIcon} />
                <span className={styles.groupLabelText}>{group.label}</span>
                <em>{group.count}</em>
              </button>
            : <><span>{group.label}</span>{!compact && <em>{group.count}</em>}</>}
          {canLaunch && group.prefill && !compact && !narrow && onNewSessionForProject && (
            <button
              type="button"
              className={styles.groupNewBtn}
              data-group-new={group.key}
              aria-label={t('sessions.railGroupNewChat', { name: group.label })}
              title={t('sessions.railGroupNewChat', { name: group.label })}
              onClick={() => onNewSessionForProject(group.prefill!)}
            >
              <Icon name="plus" size={12} />
            </button>
          )}
        </div>
        {group.visibleItems.map((item) => renderSession(item, group.key, group.label))}
      </div>)}
      {endedSessions.length > 0 && <div className={styles.sessionGroup} role="presentation" data-group="ended">
        <div className={styles.groupLabel} role="presentation">
          {!compact && !narrow
            ? <button type="button" className={styles.groupToggle} aria-expanded={!effectiveEndedCollapsed} title={effectiveEndedCollapsed ? t('sessions.endedExpand') : t('sessions.endedCollapse')} onClick={onToggleEnded}><Icon name="chevronDown" size={11} /><span className={styles.groupLabelText}>{t('sessions.ended')}</span><em>{endedSessions.length}</em></button>
            : <><span>{t('sessions.ended')}</span></>}
          {!compact && !narrow && <button type="button" className={styles.groupAction} disabled={busy} aria-label={t('sessions.clearEnded')} title={t('sessions.clearEndedTitle')} onClick={onClearEnded}><Icon name="trash" size={12} /><span>{t('sessions.clearEndedShort')}</span></button>}
        </div>
        {endedVisible.map((item) => renderSession(item, 'ended'))}
      </div>}
      {archivedSessions.length > 0 && <div className={styles.sessionGroup} role="presentation" data-group="archived">
        <div className={styles.groupLabel} role="presentation">
          {!compact && !narrow
            ? <button type="button" className={styles.groupToggle} data-group-toggle="archived" aria-expanded={!effectiveArchivedCollapsed} title={effectiveArchivedCollapsed ? t('sessions.archivedExpand') : t('sessions.archivedCollapse')} onClick={onToggleArchived}>
                <Icon name="chevronDown" size={11} />
                <Icon name="archive" size={12} className={styles.groupKindIcon} />
                <span className={styles.groupLabelText}>{t('sessions.archived')}</span>
                <em>{archivedSessions.length}</em>
              </button>
            : <><span>{t('sessions.archived')}</span></>}
          {!compact && !narrow && onClearArchived && (
            <button
              type="button"
              className={styles.groupAction}
              data-clear-archived=""
              disabled={busy}
              aria-label={t('sessions.railClearArchived')}
              title={t('sessions.railClearArchivedTitle')}
              onClick={onClearArchived}
            >
              <Icon name="trash" size={12} />
              <span>{t('sessions.railClearArchived')}</span>
            </button>
          )}
        </div>
        {archivedVisible.map((item) => renderSession(item, 'archived'))}
      </div>}
      {total > 0 && visibleSessions.length === 0 && <div className={styles.railNoMatch}>
        <Icon name="search" size={20} />
        <p>{t('sessions.noFilterMatch')}</p>
        <button type="button" className={styles.railNoMatchClear} data-rail-filter-reset="" onClick={clearFilters}>{t('sessions.railFilterReset')}</button>
      </div>}
    </div>

    {!narrow && !docked && !drawer && <div className={styles.railFoot}>
      <IconButton size="sm" className={styles.railIconBtn} aria-label={toggleLabel} title={toggleTitle} onClick={onToggleSlim} icon={<Icon name={compact ? 'sidebarOpen' : 'sidebarClose'} size={16} />} />
      {!compact && <span className={styles.railSummary}>{ended > 0 ? t('sessions.summary', { running, ended }) : t('sessions.totalCount', { count: total })}</span>}
    </div>}
  </aside>;
});
