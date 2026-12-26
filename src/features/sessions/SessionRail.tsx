import { memo, useEffect, useLayoutEffect, useRef, useState, type MutableRefObject, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import type { KeyboardEvent, MouseEvent, PointerEvent } from 'react';
import { Icon } from '../../components/Icon';
import { Button, IconButton } from '../../components/ui';
import { RowMenu } from '../../components/RowMenu';
import { ToolIcon } from '../../components/ToolIcon';
import { altLabel, modLabel } from '../../lib/shortcut';
import { hasActivityMark, SessionActivityIcon } from './SessionActivityIcon';
import { SessionTitle, stableTitle } from './SessionTitle';
import type { PlaceParts } from './railTitle';
import { useActivityGlyph } from './SessionTerminal';
import type { WorkbenchSession } from '../../types/launch';
import type { CompareGroup } from './compare/compareGroupModel';
import { remoteSessionMayExist, sessionConfirmedEnded } from './sessionState';
import type { TaskBucket, TaskState } from './sessionTaskState';
import styles from './SessionWorkbench.module.css';

export type SessionTone = 'live' | 'idle' | 'bell' | 'error' | 'ended' | 'warning';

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
  requestKinds?: readonly ('approval' | 'question' | 'login')[];
  unread: boolean;
  /** The shared task state, computed once for the rail, the stage and the attention entry. */
  task: TaskState;
  bucket: TaskBucket;
  taskLabel: string;
  taskHint: string | null;
  /** The terminal's own command phase or program progress, worded; null when there is nothing to say. */
  command: SessionCommand | null;
  /** Zero-based position in the visible grid, null outside a split. */
  pane: number | null;
  /** Whether this row is an ACP conversation or a terminal session. */
  kind?: 'acp' | 'terminal';
  /** Whether this row is starred/favorited (persisted in cliora:workbench-task-stars:v1, R5). */
  starred?: boolean;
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
export type RailStatusFilter = 'all' | 'attention' | 'approval' | 'question' | 'login' | 'working' | 'error' | 'unread' | 'star';

export function matchesRailFilter(item: RailSession, filter: RailStatusFilter): boolean {
  if (filter === 'all') return true;
  if (item.archived) return false;
  switch (filter) {
    case 'attention':
      return item.bucket === 'attention' || item.task === 'needsYou' || item.attention;
    case 'approval':
    case 'question':
    case 'login':
      return item.requestKinds?.includes(filter) ?? false;
    case 'working':
      return item.task === 'working';
    case 'error':
      return item.task === 'error';
    case 'unread':
      return item.unread;
    case 'star':
      return !!item.starred;
  }
}

/**
 * Someone has to act on this row: a request, a bell or a failure nobody has looked at. An
 * archived session can still wait, and counts here as it does in the inbox.
 */
export function railNeedsAttention(item: RailSession): boolean {
  return item.bucket === 'attention' || item.task === 'needsYou' || item.attention;
}

export function shortWaitLabel(item: RailSession, t: TFunction) {
  if (item.requestKinds?.includes('approval') || item.taskLabel === t('sessions.taskNeedsApproval')) return t('sessions.railWaitApproval');
  if (item.requestKinds?.includes('question') || item.taskLabel === t('sessions.taskNeedsAnswer')) return t('sessions.railWaitAnswer');
  return item.requestKinds?.includes('login') ? t('sessions.railWaitLogin') : t('sessions.railWaitAction');
}

export function groupRailSessions(
  sessions: RailSession[],
  options: {
    endedCollapsed: boolean;
    archivedCollapsed?: boolean;
    collapsedProjects?: ReadonlySet<string>;
    narrow: boolean;
    search: string;
    filter?: RailStatusFilter;
    selectedId: string | null;
  },
) {
  const activeFilter: RailStatusFilter = options.filter ?? 'all';
  const hasSearch = !!options.search.trim() || activeFilter !== 'all';
  const visibleSessions = activeFilter === 'all'
    ? sessions
    : sessions.filter((item) => matchesRailFilter(item, activeFilter));

  // Archived sessions move into the bottom Archived section without stopping their processes (R1).
  const archivedSessions = visibleSessions.filter((item) => item.archived);
  const archivedIdSet = new Set(archivedSessions.map((item) => item.session.id));
  const activeSessions = visibleSessions.filter((item) => !archivedIdSet.has(item.session.id));

  // Confirmed ended sessions (neither pinned nor unconfirmed remote) settle into the ended group.
  // A failed one goes there at once: reading it changes its bucket and must not move the row
  // out from under the pointer.
  const endedSessions = activeSessions.filter(
    (item) => !item.pinned && !remoteSessionMayExist(item.session)
      && (item.bucket === 'ended' || (item.task === 'error' && !item.session.running)),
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

  // Folding a group hides what can wait. The open session and the ones that need someone stay.
  const staysVisible = (item: RailSession) => item.session.id === options.selectedId || railNeedsAttention(item);
  const collapsedProjects = options.collapsedProjects ?? new Set<string>();
  const projectGroups: RailProjectGroup[] = groupOrder.map((key) => {
    const entry = groupBuckets.get(key)!;
    const items = [...entry.pinned, ...entry.normal];
    const collapsed = collapsedProjects.has(key) && !options.narrow && !hasSearch;
    const visibleItems = collapsed ? items.filter(staysVisible) : items;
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

  // Searching temporarily expands folded groups so matches inside them are immediately reachable.
  const effectiveEndedCollapsed = options.endedCollapsed && !options.narrow && !hasSearch;
  const endedVisible = effectiveEndedCollapsed ? endedSessions.filter(staysVisible) : endedSessions;
  const effectiveArchivedCollapsed = (options.archivedCollapsed ?? true) && !options.narrow && !hasSearch;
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
/** One session keeps a search button. From the second on the field stays open. */
const RAIL_SEARCH_MIN = 2;

/** A folder label that folds its shared head first, so sibling checkouts stay distinguishable. */
export function PlaceLabel({ text, parts }: { text: string; parts?: PlaceParts }) {
  if (!parts?.head) return <span className={styles.placeTail}>{text}</span>;
  return <><span className={styles.placeHead}>{parts.head}</span><span className={styles.placeTail}>{parts.tail}</span></>;
}

/** Frames within this time count as one animation; a longer pause ends it. */
const GLYPH_MOVING_MS = 4000;

/**
 * The CLI's own title spinner, for a row whose state does not say it is working. Some CLIs keep
 * animating only their window title, which no screen reading sees. A mark that stands still
 * (✳ in front of an idle prompt) says nothing, so only a moving one shows.
 */
function MovingGlyph({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation();
  const glyph = useActivityGlyph(sessionId);
  const frames = useRef<number[]>([]);
  const [moving, setMoving] = useState(false);
  useEffect(() => {
    if (!glyph) { frames.current = []; setMoving(false); return; }
    const now = Date.now();
    frames.current = [...frames.current.filter((at) => now - at < GLYPH_MOVING_MS), now].slice(-3);
    if (frames.current.length === 3) setMoving(true);
    const timer = window.setTimeout(() => setMoving(false), GLYPH_MOVING_MS);
    return () => window.clearTimeout(timer);
  }, [glyph]);
  if (!moving || !glyph) return null;
  return <span className={styles.movingGlyph} data-rail-moving-glyph="" title={t('sessions.railTitleMoving')}>{glyph}</span>;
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

export type SessionRailProps = {
  /** The rows of this host that match the search. */
  sessions: RailSession[];
  /** Every session of this host, whatever the search says; the line at the top counts these. */
  hostSessions: RailSession[];
  /** Entries in the cross-host inbox, and the way to open it from the line at the top. */
  inboxCount: number;
  inboxOpen: boolean;
  onToggleInbox: (anchor: HTMLElement) => void;
  total: number;
  /** Optional cross-host Global Inbox trigger docked in the rail header (R3, R5). */
  inboxSlot?: ReactNode;
  /** Lightweight status filter integrated into the rail (R5). */
  statusFilter?: RailStatusFilter;
  onStatusFilterChange?: (filter: RailStatusFilter) => void;
  /** Batch archive / restore selected sessions inside the rail (R5). */
  onBatchArchive?: (sessions: WorkbenchSession[], archived: boolean) => void;
  /** Folded project/directory group keys persisted by the workbench (R2). */
  collapsedProjects?: ReadonlySet<string>;
  onToggleProjectGroup?: (groupKey: string) => void;
  /** Multi-agent parallel Worktree compare groups rendered as collapsible groups (R13). */
  compareGroups?: readonly CompareGroup[];
  collapsedCompareGroups?: ReadonlySet<string>;
  onToggleCompareGroup?: (groupId: string) => void;
  onOpenCompareSummary?: (groupId: string) => void;
  onFocusCompareGroup?: (groupId: string) => void;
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
  /** Keeps the scroll position while another page has the sidebar and the list is not mounted. */
  scrollMemory?: MutableRefObject<number>;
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
export const SessionRail = memo(function SessionRail({ sessions, hostSessions, inboxCount, inboxOpen, onToggleInbox, total, inboxSlot, statusFilter = 'all', onStatusFilterChange, onBatchArchive, collapsedProjects, onToggleProjectGroup, compareGroups = [], collapsedCompareGroups, onToggleCompareGroup, onOpenCompareSummary, onFocusCompareGroup, onNewSessionForProject, renamingSessionId = null, onCommitRename, onCancelRename, running, ended, search, selectedId, narrow, slim, docked = false, scrollMemory, drawer = false, busy, canLaunch, endedCollapsed, archivedCollapsed = true, onSearch, onSelect, onNewSession, onOpenMenu, onRemove, onClearEnded, onClearArchived, onToggleSlim, onToggleEnded, onToggleArchived, onReorder }: SessionRailProps) {
  const { t } = useTranslation();
  const listRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (scrollMemory && listRef.current) listRef.current.scrollTop = scrollMemory.current;
  }, [scrollMemory]);
  const press = useRef<DragPress | null>(null);
  const swallowClick = useRef(false);
  const [drag, setDrag] = useState<DragView | null>(null);
  const [organizing, setOrganizing] = useState(false);
  const [searchOpened, setSearchOpened] = useState(false);
  const searchButton = useRef<HTMLButtonElement>(null);
  const [batchSelectedIds, setBatchSelectedIds] = useState<string[]>([]);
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
  const activeCount = sessions.filter((item) => !item.archived).length;
  const archivedCount = sessions.length - activeCount;
  const hasOrganizableSessions = total > 0 && (activeCount > 0 || archivedCount > 0 || !!search.trim());
  useEffect(() => {
    if (compact || narrow || !hasOrganizableSessions) {
      setOrganizing(false);
      setBatchSelectedIds([]);
    }
  }, [compact, narrow, hasOrganizableSessions]);
  // Dragging reorders the visible vertical list only: the narrow strip scrolls sideways and a
  // searched/filtered/organizing list hides or selects sessions whose place would be ambiguous.
  const canDrag = !!onReorder && !narrow && !search.trim() && statusFilter === 'all' && !organizing && !renamingSessionId;
  const single = total === 1;
  const showSearch = !compact && !narrow && (total >= RAIL_SEARCH_MIN || !!search || (single && searchOpened));
  const singleToolbar = single && !showSearch;
  const toggleLabel = compact ? t('sessions.railExpand') : t('sessions.railCollapse');
  const newTitle = `${t('sessions.newSession')} (${altLabel}+N)`;
  const toggleTitle = `${toggleLabel} (${modLabel}+Shift+B) · ${t('sessions.railToggleHint')}`;

  const grouped = groupRailSessions(sessions, {
    endedCollapsed,
    archivedCollapsed,
    collapsedProjects,
    narrow,
    search,
    filter: statusFilter,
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

  // Counted over the whole host: a search narrows the list, not what is waiting.
  const needsCount = hostSessions.filter(railNeedsAttention).length;
  const workingCount = hostSessions.filter((item) => matchesRailFilter(item, 'working')).length;
  const [locating, setLocating] = useState<string | null>(null);
  /** Opens the next session that needs someone, in list order after the open one. */
  function locateNext() {
    const needing = new Map(hostSessions.filter(railNeedsAttention).map((item) => [item.session.id, item]));
    const order = groupRailSessions(hostSessions, { endedCollapsed: false, archivedCollapsed: false, narrow, search: '', selectedId })
      .renderedIds.filter((id) => needing.has(id) || id === selectedId);
    const from = selectedId ? order.indexOf(selectedId) : -1;
    const next = [...order.slice(from + 1), ...order.slice(0, from + 1)].find((id) => needing.has(id));
    if (!next) return;
    // Only what hides the row is cleared; a search that already shows it stays.
    if (!sessions.some((item) => item.session.id === next)) onSearch('');
    if (!matchesRailFilter(needing.get(next)!, statusFilter)) onStatusFilterChange?.('all');
    onSelect(next);
    setLocating(next);
  }
  // The row may only be drawn once the search is gone or its folded group shows it.
  useEffect(() => {
    if (!locating) return;
    const row = listRef.current?.querySelector<HTMLElement>(`[data-session-id="${CSS.escape(locating)}"]`);
    if (!row) return;
    row.scrollIntoView({ block: 'nearest' });
    // A session that takes the keyboard gets it a frame later; one with an open request keeps it here.
    row.focus({ preventScroll: true });
    setLocating(null);
  }, [locating, sessions, statusFilter, selectedId]);
  /** Only a folded group speaks for its rows; an open one shows them. */
  const groupNeeds = (items: RailSession[], folded: boolean) => {
    const count = !folded ? 0 : items.filter(railNeedsAttention).length;
    return count > 0 && <span className={styles.groupNeeds} data-group-needs={count} title={t('sessions.railGroupNeeds', { count })}>
      <Icon name="bell" size={11} /><span aria-hidden="true">{count}</span><span className={styles.srOnly}>{t('sessions.railGroupNeeds', { count })}</span>
    </span>;
  };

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

  const filterDefs: Array<{ key: RailStatusFilter; label: string; count: number }> = [
    { key: 'all', label: t('sessions.centerAll'), count: activeCount },
    { key: 'attention', label: t('sessions.centerWaiting'), count: sessions.filter((item) => matchesRailFilter(item, 'attention')).length },
    { key: 'approval', label: t('sessions.inboxApproval'), count: sessions.filter(item => matchesRailFilter(item, 'approval')).length },
    { key: 'question', label: t('sessions.inboxQuestion'), count: sessions.filter(item => matchesRailFilter(item, 'question')).length },
    { key: 'login', label: t('sessions.inboxLogin'), count: sessions.filter(item => matchesRailFilter(item, 'login')).length },
    { key: 'working', label: t('sessions.centerWorking'), count: sessions.filter((item) => matchesRailFilter(item, 'working')).length },
    { key: 'error', label: t('sessions.centerErrors'), count: sessions.filter((item) => matchesRailFilter(item, 'error')).length },
    { key: 'unread', label: t('sessions.centerUnread'), count: sessions.filter((item) => matchesRailFilter(item, 'unread')).length },
    { key: 'star', label: t('sessions.centerStars'), count: sessions.filter((item) => matchesRailFilter(item, 'star')).length },
  ];
  const visibleFilterChips = filterDefs.filter((chip) => chip.key === 'all' || chip.count > 0 || chip.key === statusFilter);
  const showOrganizeToggle = !compact && !narrow && hasOrganizableSessions && !!onBatchArchive;
  // Minimal 2-tier Project -> Conversations rail: hide noisy status filter chips unless a non-default filter is active.
  const showFilterChips = !compact && !narrow && total > 0 && !!onStatusFilterChange && statusFilter !== 'all';
  const showFilterBar = showFilterChips;
  const batchSelectedSet = new Set(batchSelectedIds);
  const batchEligibleRows = visibleSessions.filter((item) => renderedIds.includes(item.session.id));
  const batchSelectedRows = visibleSessions.filter((item) => batchSelectedSet.has(item.session.id));
  const batchArchiveTargets = batchSelectedRows.filter((item) => !item.archived).map((item) => item.session);
  const batchRestoreTargets = batchSelectedRows.filter((item) => item.archived).map((item) => item.session);
  const toggleBatchId = (id: string) => {
    setBatchSelectedIds((current) => (current.includes(id) ? current.filter((item) => item !== id) : [...current, id]));
  };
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
    const needsYou = railNeedsAttention(item);
    const exitHint = failed ? t('sessions.exitCode', { code: session.exitCode }) : '';
    const unreadHint = item.unread && item.task !== 'working' ? t('sessions.unread') : '';
    // Four lines at most: the system draws it over the rows below. The title bar has the full path.
    const tooltip = [stableTitle(item.title), [item.place, branchHint].filter(Boolean).join(' · '), [item.name, modeHint, yolo ? t('sessions.modeYolo') : ''].filter(Boolean).join(' · '), [...new Set([item.taskLabel, item.taskHint, exitHint, item.command?.label ?? '', unreadHint])].filter(Boolean).join(' · ')].filter(Boolean).join('\n');
    const pending = !session.running && remoteSessionMayExist(session);
    const rowTone: SessionTone = pending ? 'ended' : command ? command.activityTone : item.tone;
    const stateTone = pending ? 'pending' : rowTone;
    const headline = stableTitle(item.title || item.name);
    // One state, said once at the end of the row. Idle says nothing; what waits for someone is filled
    // and worded; output is a moving mark; a failure, a command or a lost connection has its words.
    const idle = item.task === 'unknown' && session.running && item.taskLabel === t('sessions.stateIdle');
    const marked = !pending && (needsYou || hasActivityMark(rowTone));
    const stateWord = pending ? t('sessions.sshNeedsCheck')
      : needsYou && item.task !== 'error' ? shortWaitLabel(item, t)
        : command ? command.label
          : failed || item.task === 'error' ? t('sessions.railFailed')
            : item.task === 'working' || idle || (item.task === 'ended' && !groupLabel) ? '' : item.taskLabel;
    // At most one icon beside the CLI's own: a pin or a star steps aside for a state.
    const keepMark = marked ? null : item.pinned ? 'pin' : item.starred ? 'star' : null;
    const toolIcon = <span className={styles.sessionIconWrap} data-rail-icon="" data-tone={stateTone} data-needs={needsYou || undefined}>
      <ToolIcon toolId={session.toolId} size={compact ? 20 : 18} />
      {compact && marked && <SessionActivityIcon tone={rowTone} slot="rail" className={styles.sessionStateDot} />}
      {compact && !!unreadHint && !needsYou && <span className={styles.slimNotice} aria-hidden="true" />}
    </span>;
    const dragging = drag?.id === session.id;
    const dropMark = drag && !dragging && drag.group === group && drag.target === session.id ? (drag.after ? 'after' : 'before') : undefined;
    const showRemove = !session.running || (narrow && selected);
    const isChecked = organizing && batchSelectedSet.has(session.id);
    return <div key={session.id} className={styles.row} data-running={session.running || undefined} data-pending={pending || undefined} data-attention={item.attention || undefined} data-unread={unreadHint ? '' : undefined} data-starred={item.starred || undefined} data-archived={item.archived || undefined} data-task={item.task} data-bucket={item.bucket} data-selected={selected || undefined} data-on-screen={item.pane != null || undefined} data-session-kind={item.kind || undefined} data-renaming={isRenaming || undefined} data-organizing={organizing || undefined}
      data-drag-group={group} data-drag-id={session.id} data-dragging={dragging || undefined} data-drop={dropMark}
      style={dragging ? { transform: `translateY(${drag.offset}px)` } : undefined}>
      {organizing && !compact && !narrow && (
        <input
          type="checkbox"
          className={styles.railSelectBox}
          data-rail-select={session.id}
          checked={isChecked}
          aria-label={t('sessions.centerSelect', { title: stableTitle(item.title || item.name) })}
          onChange={() => toggleBatchId(session.id)}
          onClick={(event) => event.stopPropagation()}
        />
      )}
      {isRenaming ? <div className={`${styles.session} ${styles.sessionRenaming}`} data-session-id={session.id} aria-selected={selected}>
        {toolIcon}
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
        </span>
      </div> : <button type="button" role="tab" tabIndex={session.id === tabbableId ? 0 : -1} data-session-id={session.id} className={styles.session} aria-selected={selected} aria-haspopup="menu" title={compact ? undefined : tooltip} data-tip={compact ? tooltip : undefined} aria-label={compact ? tooltip.split('\n').join(' · ') : undefined}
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
        {toolIcon}
        <span className={styles.sessionBody}>
          <strong><SessionTitle title={headline} /></strong>
          <span className={styles.srOnly}>{[headline === item.name ? '' : item.name, branchHint, modeHint, yolo ? t('sessions.modeYolo') : '', item.taskLabel, item.taskHint, exitHint, item.command?.label ?? '', unreadHint].filter(Boolean).join(' · ')}</span>
        </span>
        <span className={styles.sessionMeta} data-tone={stateTone} data-needs={needsYou || undefined} data-task={item.task} data-command={command?.tone} aria-hidden="true">
          {session.running && item.elapsed && !stateWord && item.pane == null && <span className={styles.sessionTime}>{item.elapsed}</span>}
          {item.pane != null && !stateWord && <span className={styles.paneTag} title={t('sessions.splitView')}>{item.pane + 1}</span>}
          {(marked || stateWord) && <span className={styles.sessionMark}>
            {stateWord && <span className={styles.sessionState}>{stateWord}</span>}
            {marked && !compact && <SessionActivityIcon tone={rowTone} slot="rail" />}
          </span>}
          {idle && !command && <MovingGlyph sessionId={session.id} />}
          {keepMark && <span className={styles.keepMark} data-rail-pinned={item.pinned ? '' : undefined} data-rail-starred={item.starred ? '' : undefined} title={[item.pinned && t('sessions.railPinned'), item.starred && t('sessions.centerStars')].filter(Boolean).join(' · ')}><Icon name={keepMark} size={12} /></span>}
          {!!unreadHint && !needsYou && <span className={styles.unreadDot} title={unreadHint} />}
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

  return <aside className={styles.rail} aria-label={t('sessions.listLabel')} data-slim={compact || undefined} data-strip={narrow || undefined} data-docked={docked || undefined} data-drawer={drawer || undefined}
    onBlur={(event) => {
      // Keep the toolbar in place until a click on its own buttons has completed.
      if (single && !search && event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setSearchOpened(false);
    }}>
    <div className={styles.railHead} onDoubleClick={(event) => { if (!narrow && !drawer && event.target === event.currentTarget) onToggleSlim(); }}>
      <div className={styles.railTitleRow}>
        {/* Docked in the app sidebar, the navigation already names the page and each group
            label carries its count, so the heading stays for assistive tech only. */}
        <h1 className={narrow || compact || docked || drawer ? styles.srOnly : styles.railTitle} tabIndex={-1}>{t('common.pages.sessions.title')}</h1>
        {!compact && !narrow && !docked && !drawer && total > 0 && <span className={styles.railCount} title={t('sessions.summary', { running, ended })}><span className={styles.liveDot} data-live={running > 0 || undefined} aria-hidden="true" />{running > 0 ? t('sessions.runningCount', { count: running }) : t('sessions.railQuiet')}</span>}
        <span className={styles.railCompactLabel} aria-hidden="true"><Icon name="terminal" size={16} /></span>
        {narrow && !compact && inboxSlot}
        {canLaunch && (compact || narrow) && <IconButton size="sm" variant="ghost" className={styles.newSessionBtn} aria-label={t('sessions.newSession')} {...(compact ? { 'data-tip': newTitle } : { title: newTitle })} aria-keyshortcuts="Alt+N" onClick={onNewSession} icon={<Icon name="plus" size={16} />} />}
      </div>
      {!compact && !narrow && !showSearch && !single && (canLaunch || inboxSlot) && (
        <div className={styles.railPrimaryRow}>
          {canLaunch && <Button variant="ghost" className={styles.railNewBtn} aria-label={t('sessions.newSession')} title={`${t('sessions.newSession')} (${altLabel}+N)`} aria-keyshortcuts="Alt+N" onClick={onNewSession} icon={<Icon name="plus" size={15} />}><span>{t('sessions.newSession')}</span><kbd className={styles.railNewKbd} aria-hidden="true">{altLabel} N</kbd></Button>}
          {inboxSlot}
        </div>
      )}
      {/* With enough sessions to search, search and new session share one row so the list starts higher. */}
      {showSearch && <div className={styles.railTools}>
        <div className={styles.railSearchField} data-field-frame="">
          <Icon name="search" size={14} />
          <input type="search" value={search} data-rail-search="" autoFocus={single && searchOpened}
            placeholder={t('sessions.railSearchHint')} title={t('sessions.searchPlaceholder')} aria-label={t('sessions.searchPlaceholder')}
            onChange={(event) => onSearch(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === 'ArrowDown' && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
                event.preventDefault();
                listRef.current?.querySelector<HTMLElement>('[role="tab"]')?.focus();
                return;
              }
              if (event.key !== 'Escape') return;
              if (search) {
                event.preventDefault();
                onSearch('');
              } else if (single) {
                event.preventDefault();
                setSearchOpened(false);
                requestAnimationFrame(() => searchButton.current?.focus());
              }
            }}
          />
          {search && <button type="button" className={styles.railSearchClear} aria-label={t('sessions.clearFilter')} title={t('sessions.clearFilter')} onClick={() => onSearch('')}><Icon name="close" size={12} /></button>}
        </div>
        {canLaunch && <IconButton variant="ghost" className={styles.railNewSquare} aria-label={t('sessions.newSession')} title={`${t('sessions.newSession')} (${altLabel}+N)`} aria-keyshortcuts="Alt+N" onClick={onNewSession} icon={<Icon name="plus" size={16} />} />}
      </div>}
      {/* The heading and live status use the same line. Starting or finishing work never moves a session row. */}
      {!compact && !narrow && total > 0 && <div className={styles.railSummaryRow} data-rail-summary="" data-single={singleToolbar || undefined}>
        {needsCount > 0 ? (
          <span className={styles.railNeedsGroup} data-inbox-more={inboxCount > needsCount ? '' : undefined}>
            <button type="button" className={styles.railNeeds} data-rail-needs={needsCount}
              aria-label={t('sessions.railNeedsLabel', { count: needsCount })} title={t('sessions.railNeedsLocate')} onClick={locateNext}>
              <span>{t('sessions.railNeeds', { count: needsCount })}</span>
            </button>
            {inboxSlot}
          </span>
        ) : inboxCount > 0 ? (
          <button type="button" className={styles.railNeeds} data-rail-needs={0} data-quiet=""
            data-inbox-opener="" data-inbox-trigger="" aria-haspopup="dialog" aria-expanded={inboxOpen}
            aria-label={`${t('sessions.railNeedsHereNone')} ${t('sessions.railNeedsInbox', { count: inboxCount })}`}
            title={t('sessions.railNeedsElsewhereHint', { count: inboxCount })} onClick={(event) => onToggleInbox(event.currentTarget)}>
            <Icon name="bell" size={12} />
            <span data-rail-inbox-count="" data-inbox-count={inboxCount}>{t('sessions.railNeedsInbox', { count: inboxCount })}</span>
          </button>
        ) : singleToolbar && canLaunch ? (
          <Button variant="ghost" className={styles.railNewBtn} title={newTitle} aria-keyshortcuts="Alt+N"
            onClick={onNewSession} icon={<Icon name="plus" size={16} />}><span>{t('sessions.newSession')}</span></Button>
        ) : !workingCount && <span className={styles.railSummaryLabel}>{t('sessions.listLabel')}</span>}
        {!singleToolbar && workingCount > 0 && <span className={styles.railWorking}>{t('sessions.railWorking', { count: workingCount })}</span>}
        <span className={styles.railSummaryTools}>
          {singleToolbar && <>
            {canLaunch && (needsCount > 0 || inboxCount > 0) && <IconButton size="sm" aria-label={t('sessions.newSession')}
              title={newTitle} aria-keyshortcuts="Alt+N" onClick={onNewSession} icon={<Icon name="plus" size={16} />} />}
            <IconButton size="sm" ref={searchButton} aria-label={t('sessions.searchPlaceholder')}
              onClick={() => setSearchOpened(true)} icon={<Icon name="search" size={14} />} />
          </>}
          {showOrganizeToggle && <RowMenu label={t('sessions.railListMenu')} title={t('sessions.railListMenu')} className={styles.railListMenu}>
            {() => <button type="button" role="menuitem" data-rail-organize="" onClick={() => { setOrganizing(!organizing); setBatchSelectedIds([]); }}>
              <Icon name={organizing ? 'check' : 'archive'} size={16} /><span>{organizing ? t('sessions.railOrganizeDone') : t('sessions.railOrganize')}</span>
            </button>}
          </RowMenu>}
        </span>
      </div>}
      {showFilterBar && (
        <div className={styles.railFilterBar} data-rail-filter-bar="">
          {showFilterChips && (
            <div className={styles.railFilters} role="group" aria-label={t('sessions.railFilterLabel')} data-rail-filters="">
              {visibleFilterChips.map((chip) => (
                <button
                  key={chip.key}
                  type="button"
                  className={styles.railFilterChip}
                  data-rail-filter={chip.key}
                  aria-pressed={statusFilter === chip.key}
                  onClick={() => {
                    onStatusFilterChange?.(statusFilter === chip.key ? 'all' : chip.key);
                    setBatchSelectedIds([]);
                  }}
                >
                  <span>{chip.label}</span>
                  <em>{chip.count}</em>
                </button>
              ))}
            </div>
          )}
        </div>
      )}
      {organizing && !compact && !narrow && onBatchArchive && (
        <div className={styles.railBatchBar} data-rail-batch-bar="">
          <span className={styles.railBatchCount}>{t('sessions.railBatchSelected', { count: batchSelectedRows.length })}</span>
          <div className={styles.railBatchActions}>
            <button
              type="button"
              className={styles.railBatchLink}
              onClick={() => {
                if (batchSelectedRows.length >= batchEligibleRows.length && batchEligibleRows.length > 0) {
                  setBatchSelectedIds([]);
                } else {
                  setBatchSelectedIds(batchEligibleRows.map((item) => item.session.id));
                }
              }}
            >
              {batchSelectedRows.length >= batchEligibleRows.length && batchEligibleRows.length > 0
                ? t('sessions.railBatchClear')
                : t('sessions.railBatchSelectAll')}
            </button>
            {batchArchiveTargets.length > 0 && (
              <button
                type="button"
                className={styles.railBatchAction}
                data-rail-batch-archive=""
                disabled={busy}
                onClick={() => {
                  onBatchArchive(batchArchiveTargets, true);
                  setBatchSelectedIds([]);
                }}
              >
                {t('sessions.centerArchive', { count: batchArchiveTargets.length })}
              </button>
            )}
            {batchRestoreTargets.length > 0 && (
              <button
                type="button"
                className={styles.railBatchAction}
                data-rail-batch-restore=""
                disabled={busy}
                onClick={() => {
                  onBatchArchive(batchRestoreTargets, false);
                  setBatchSelectedIds([]);
                }}
              >
                {t('sessions.centerRestore', { count: batchRestoreTargets.length })}
              </button>
            )}
            <button
              type="button"
              className={styles.railBatchLink}
              data-rail-batch-cancel=""
              onClick={() => {
                setOrganizing(false);
                setBatchSelectedIds([]);
              }}
            >
              {t('common.dialog.cancel')}
            </button>
          </div>
        </div>
      )}
    </div>

    <div ref={listRef} className={styles.list} role="tablist" aria-label={t('sessions.listLabel')} aria-orientation={narrow ? 'horizontal' : 'vertical'} data-dragging={drag ? '' : undefined} onScroll={(event) => { if (scrollMemory) scrollMemory.current = event.currentTarget.scrollTop; }} onKeyDown={onListKeyDown}>
      {(() => {
        const compareSessionIds = new Set<string>();
        const renderedCompareGroups = compareGroups
          .map((group) => {
            const memberIds = new Set(group.candidates.map((item) => item.sessionId).filter((id): id is string => Boolean(id)));
            const items = visibleSessions.filter((row) => memberIds.has(row.session.id) && !row.archived);
            if (!items.length) return null;
            for (const row of items) compareSessionIds.add(row.session.id);
            const collapsed = Boolean(collapsedCompareGroups?.has(group.id)) && !narrow && !grouped.hasSearch;
            const visibleItems = collapsed ? items.filter((item) => item.session.id === selectedId || railNeedsAttention(item)) : items;
            return { group, items, visibleItems, collapsed };
          })
          .filter((entry): entry is NonNullable<typeof entry> => entry !== null);

        const filteredProjectGroups = compareSessionIds.size > 0
          ? projectGroups
              .map((group) => ({
                ...group,
                items: group.items.filter((item) => !compareSessionIds.has(item.session.id)),
                visibleItems: group.visibleItems.filter((item) => !compareSessionIds.has(item.session.id)),
              }))
              .filter((group) => group.items.length > 0)
          : projectGroups;

        return (
          <>
            {renderedCompareGroups.map(({ group, items, visibleItems, collapsed }) => (
              <div key={`compare:${group.id}`} className={styles.sessionGroup} role="presentation" data-group={`compare:${group.id}`} data-group-kind="compare" data-compare-group-id={group.id}>
                <div className={styles.groupLabel} role="presentation">
                  {!compact && !narrow
                    ? <button
                        type="button"
                        className={styles.groupToggle}
                        data-compare-group-toggle={group.id}
                        aria-expanded={!collapsed}
                        title={collapsed ? t('sessions.railGroupExpand', { name: group.title }) : t('sessions.railGroupCollapse', { name: group.title })}
                        onClick={() => onToggleCompareGroup?.(group.id)}
                      >
                        <Icon name="chevronDown" size={11} />
                        <span className={styles.groupLabelText}>{t('sessions.compareGroupPrefix')} · {group.title}</span>
                        <em>{items.length}</em>
                        {groupNeeds(items, collapsed)}
                      </button>
                    : <><span className={compact ? styles.srOnly : undefined}>{group.title}</span>{!compact && <em>{items.length}</em>}</>}
                  {!compact && !narrow && (
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}>
                      {onFocusCompareGroup && (
                        <button
                          type="button"
                          className={styles.groupNewBtn}
                          data-compare-group-grid={group.id}
                          aria-label={t('sessions.compareOpenInGrid')}
                          title={t('sessions.compareOpenInGrid')}
                          onClick={() => onFocusCompareGroup(group.id)}
                        >
                          <Icon name="columns" size={12} />
                        </button>
                      )}
                      {onOpenCompareSummary && (
                        <button
                          type="button"
                          className={styles.groupNewBtn}
                          data-compare-group-summary={group.id}
                          aria-label={t('sessions.compareSummaryTitle')}
                          title={t('sessions.compareSummaryTitle')}
                          onClick={() => onOpenCompareSummary(group.id)}
                        >
                          <Icon name="gitCompare" size={12} />
                        </button>
                      )}
                    </span>
                  )}
                </div>
                {visibleItems.map((item) => renderSession(item, `compare:${group.id}`, group.title))}
              </div>
            ))}
            {filteredProjectGroups.map((group) => <div key={group.key} className={styles.sessionGroup} role="presentation" data-group={group.key} data-group-kind={group.kind}>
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
                      <span className={styles.groupLabelText}>{group.label}</span>
                      <em>{group.items.length}</em>
                      {groupNeeds(group.items, group.collapsed)}
                    </button>
                  : <><span className={compact ? styles.srOnly : undefined}>{group.label}</span>{!compact && <em>{group.items.length}</em>}</>}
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
          </>
        );
      })()}
      {endedSessions.length > 0 && <div className={styles.sessionGroup} role="presentation" data-group="ended">
        <div className={styles.groupLabel} role="presentation">
          {!compact && !narrow
            ? <button type="button" className={styles.groupToggle} aria-expanded={!effectiveEndedCollapsed} title={effectiveEndedCollapsed ? t('sessions.endedExpand') : t('sessions.endedCollapse')} onClick={onToggleEnded}><Icon name="chevronDown" size={11} /><span className={styles.groupLabelText}>{t('sessions.ended')}</span><em>{endedSessions.length}</em>{groupNeeds(endedSessions, effectiveEndedCollapsed)}</button>
            : <><span className={compact ? styles.srOnly : undefined}>{t('sessions.ended')}</span></>}
          {!compact && !narrow && <button type="button" className={styles.groupAction} disabled={busy} aria-label={t('sessions.clearEnded')} title={t('sessions.clearEndedTitle')} onClick={onClearEnded}><Icon name="trash" size={12} /><span>{t('sessions.clearEndedShort')}</span></button>}
        </div>
        {endedVisible.map((item) => renderSession(item, 'ended'))}
      </div>}
      {archivedSessions.length > 0 && <div className={styles.sessionGroup} role="presentation" data-group="archived">
        <div className={styles.groupLabel} role="presentation">
          {!compact && !narrow
            ? <button type="button" className={styles.groupToggle} data-group-toggle="archived" aria-expanded={!effectiveArchivedCollapsed} title={effectiveArchivedCollapsed ? t('sessions.archivedExpand') : t('sessions.archivedCollapse')} onClick={onToggleArchived}>
                <Icon name="chevronDown" size={11} />
                <span className={styles.groupLabelText}>{t('sessions.archived')}</span>
                <em>{archivedSessions.length}</em>
                {groupNeeds(archivedSessions, effectiveArchivedCollapsed)}
              </button>
            : <><span className={compact ? styles.srOnly : undefined}>{t('sessions.archived')}</span></>}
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
        {(search || statusFilter !== 'all') && (
          <button
            type="button"
            className={styles.railNoMatchClear}
            onClick={() => {
              if (search) onSearch('');
              if (statusFilter !== 'all') onStatusFilterChange?.('all');
            }}
          >
            {search ? t('sessions.clearFilter') : t('sessions.railFilterClear')}
          </button>
        )}
      </div>}
    </div>

    {!narrow && !docked && !drawer && <div className={styles.railFoot}>
      <IconButton size="sm" className={styles.railIconBtn} aria-label={toggleLabel} title={toggleTitle} onClick={onToggleSlim} icon={<Icon name={compact ? 'sidebarOpen' : 'sidebarClose'} size={16} />} />
      {!compact && <span className={styles.railSummary}>{ended > 0 ? t('sessions.summary', { running, ended }) : t('sessions.totalCount', { count: total })}</span>}
    </div>}
  </aside>;
});
