import { memo, useEffect, useLayoutEffect, useRef, useState, type MutableRefObject, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { KeyboardEvent, MouseEvent, PointerEvent } from 'react';
import { Icon } from '../../components/Icon';
import { MatchedText } from '../../components/MatchedText';
import { Button, IconButton } from '../../components/ui';
import { RowMenu } from '../../components/RowMenu';
import { ToolIcon } from '../../components/ToolIcon';
import { altLabel, modLabel } from '../../lib/shortcut';
import { hasActivityMark, SessionActivityIcon } from './SessionActivityIcon';
import { SessionTitle, stableTitle } from './SessionTitle';
import type { PlaceParts } from './railTitle';
import { useActivityGlyph } from './SessionTerminal';
import type { WorkbenchSession } from '../../types/launch';
import type { TeamListItem } from '../../types/team';
import type { TeamStarts } from '../team/workspace/TeamMembers';
import type { CompareGroup } from './compare/compareGroupModel';
import type { SessionsRead } from './compare/compareWorkspaceModel';
import { remoteSessionMayExist, sessionConfirmedEnded } from './sessionState';
import { commandReplacesTask, groupRailSessions, matchesRailFilter, railNeedsAttention, shortWaitLabel, type RailSession, type RailStatusFilter, type RailProjectPrefill, type SessionTone } from './railGroups';
import { isMemberInterruptedResumable, isTeamRestartInterrupted } from '../team/teamModel';
import styles from './SessionWorkbench.module.css';
import railStyles from './SessionRail.module.css';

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
  grouped: ReturnType<typeof groupRailSessions>;
  onToggleProjectGroup?: (groupKey: string) => void;
  /** Whether Agent teams are enabled; when false, zero team UI is rendered in the rail. */
  agentTeamsEnabled?: boolean;
  /** The teams in the list, with the one whose page is in front. */
  teams?: readonly TeamListItem[];
  openTeamId?: string | null;
  teamStarts?: TeamStarts;
  /** Whether workbench sessions have finished loading; protects teams from false offline/not-started UI. */
  sessionsRead?: SessionsRead;
  onReadSessions?: () => void;
  /** `memberId` opens the list of members, where a failed start is explained. */
  onOpenTeam?: (teamId: string, memberId?: string) => void;
  onCreateTeam?: () => void;
  onToggleTeam?: (teamId: string) => void;
  onToggleArchivedTeams?: () => void;
  onFocusTeamGrid?: (teamId: string, sessionIds: string[]) => void;
  onRecoverTeam?: (teamId: string, memberIds?: string[]) => void;
  onCloneTeam?: (team: TeamListItem) => void;
  onDeleteTeam?: (team: TeamListItem) => void;
  onStartMember?: (teamId: string, memberId: string) => void;
  /** Multi-agent parallel Worktree compare groups rendered as collapsible groups (R13). */
  compareGroups?: readonly CompareGroup[];
  /** The comparison in front. */
  openCompareId?: string | null;
  onToggleCompareGroup?: (groupId: string) => void;
  /** Folds the comparisons without sessions into one line, or opens it. */
  onToggleClosedComparisons?: () => void;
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
export const SessionRail = memo(function SessionRail({ sessions, hostSessions, inboxCount, inboxOpen, onToggleInbox, total, inboxSlot, statusFilter = 'all', onStatusFilterChange, onBatchArchive, grouped, onToggleProjectGroup, agentTeamsEnabled = false, teams, openTeamId = null, teamStarts, sessionsRead, onReadSessions, onOpenTeam, onCreateTeam, onToggleTeam, onToggleArchivedTeams, onFocusTeamGrid, onRecoverTeam, onCloneTeam, onDeleteTeam, onStartMember, compareGroups = [], openCompareId = null, onToggleCompareGroup, onToggleClosedComparisons, onOpenCompareSummary, onFocusCompareGroup, onNewSessionForProject, renamingSessionId = null, onCommitRename, onCancelRename, running, ended, search, selectedId, narrow, slim, docked = false, scrollMemory, drawer = false, busy, canLaunch, onSearch, onSelect, onNewSession, onOpenMenu, onRemove, onClearEnded, onClearArchived, onToggleSlim, onToggleEnded, onToggleArchived, onReorder }: SessionRailProps) {
  const { t } = useTranslation();
  const listRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (scrollMemory && listRef.current) listRef.current.scrollTop = scrollMemory.current;
  }, [scrollMemory]);
  const lastView = useRef({ search, statusFilter, selectedId, slim });
  useLayoutEffect(() => {
    const before = lastView.current;
    lastView.current = { search, statusFilter, selectedId, slim };
    const list = listRef.current;
    if (!list) return;
    const changedFilter = search !== before.search || statusFilter !== before.statusFilter;
    if (changedFilter && grouped.hasSearch && selectedId === before.selectedId) {
      list.scrollTop = 0;
    } else if (changedFilter || before.selectedId !== selectedId || before.slim !== slim) {
      list.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
    }
  }, [search, statusFilter, selectedId, slim, grouped.hasSearch]);
  const press = useRef<DragPress | null>(null);
  const swallowClick = useRef(false);
  const [drag, setDrag] = useState<DragView | null>(null);
  const [organizing, setOrganizing] = useState(false);
  const [searchOpened, setSearchOpened] = useState(false);
  const searchButton = useRef<HTMLButtonElement>(null);
  const searchField = useRef<HTMLInputElement>(null);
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
  const hasOrganizableSessions = total > 0 && (sessions.length > 0 || !!search.trim());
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
  const showSearch = !compact && !narrow && (total >= RAIL_SEARCH_MIN || !!search || (single && (searchOpened || statusFilter !== 'all')));
  const singleToolbar = single && !showSearch;
  const toggleLabel = compact ? t('sessions.railExpand') : t('sessions.railCollapse');
  const newTitle = `${t('sessions.newSession')} (${altLabel}+N)`;
  const closedName = t(grouped.closedComparisons.read === 'known' ? 'sessions.compareClosedGroup' : 'sessions.compareSummaryTitle');
  const toggleTitle = `${toggleLabel} (${modLabel}+Shift+B) · ${t('sessions.railToggleHint')}`;

  const {
    renderedRows,
    teamGroups,
    archivedTeams,
    effectiveArchivedTeamsCollapsed,
    renderedCompareGroups,
    closedComparisons,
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
  const effectiveSessionsRead: SessionsRead = sessionsRead ?? grouped.sessionsRead;

  // Counted over the whole host: a search narrows the list, not what is waiting.
  const needsCount = hostSessions.filter(railNeedsAttention).length;
  const workingCount = hostSessions.filter((item) => matchesRailFilter(item, 'working')).length;
  const [locating, setLocating] = useState<string | null>(null);
  /** Opens the next session that needs someone, in list order after the open one. */
  function locateNext() {
    const needing = new Map(hostSessions.filter(railNeedsAttention).map((item) => [item.session.id, item]));
    const order = groupRailSessions(hostSessions, { endedCollapsed: false, archivedCollapsed: false, teams, sessionsRead: effectiveSessionsRead, compareGroups, narrow, search: '', selectedId })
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
    if (event.key === 'Escape' && !event.nativeEvent.isComposing && !event.defaultPrevented) {
      if (organizing) {
        event.preventDefault();
        event.stopPropagation();
        setOrganizing(false);
        setBatchSelectedIds([]);
      } else if (grouped.hasSearch && searchField.current) {
        event.preventDefault();
        event.stopPropagation();
        searchField.current.focus();
      }
      return;
    }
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
    { key: 'all', label: t('sessions.centerAll'), count: sessions.length },
    { key: 'attention', label: t('sessions.centerWaiting'), count: sessions.filter((item) => matchesRailFilter(item, 'attention')).length },
    { key: 'approval', label: t('sessions.inboxApproval'), count: sessions.filter(item => matchesRailFilter(item, 'approval')).length },
    { key: 'question', label: t('sessions.inboxQuestion'), count: sessions.filter(item => matchesRailFilter(item, 'question')).length },
    { key: 'login', label: t('sessions.inboxLogin'), count: sessions.filter(item => matchesRailFilter(item, 'login')).length },
    { key: 'working', label: t('sessions.centerWorking'), count: sessions.filter((item) => matchesRailFilter(item, 'working')).length },
    { key: 'error', label: t('sessions.centerErrors'), count: sessions.filter((item) => matchesRailFilter(item, 'error')).length },
    { key: 'unread', label: t('sessions.centerUnread'), count: sessions.filter((item) => matchesRailFilter(item, 'unread')).length },
    { key: 'star', label: t('sessions.centerStars'), count: sessions.filter((item) => matchesRailFilter(item, 'star')).length },
  ];
  const availableFilters = filterDefs.filter((entry) => entry.key === 'all' || entry.count || entry.key === statusFilter);
  const activeFilter = statusFilter === 'all' ? undefined : availableFilters.find((entry) => entry.key === statusFilter);
  const showOrganizeToggle = !compact && !narrow && hasOrganizableSessions && !!onBatchArchive;
  const showFilters = !!onStatusFilterChange && availableFilters.length > 1;
  function applyFilter(filter: RailStatusFilter) {
    onStatusFilterChange?.(filter);
    setBatchSelectedIds([]);
  }
  function clearSearch(clearStatus = false) {
    if (clearStatus && statusFilter !== 'all') applyFilter('all');
    if (search) onSearch('');
    searchField.current?.focus();
  }
  function searchKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const rows = listRef.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]');
      if (rows?.length) rows[event.key === 'ArrowDown' ? 0 : rows.length - 1].focus();
      return;
    }
    if (event.key === 'Enter' && renderedIds.length && grouped.hasSearch) {
      event.preventDefault();
      event.stopPropagation();
      onSelect(renderedIds[0]);
      return;
    }
    if (event.key !== 'Escape' || (!search && !activeFilter && !single)) return;
    event.preventDefault();
    event.stopPropagation();
    if (search) clearSearch();
    else if (activeFilter) applyFilter('all');
    else {
      setSearchOpened(false);
      requestAnimationFrame(() => searchButton.current?.focus());
    }
  }
  const batchSelectedSet = new Set(batchSelectedIds);
  const batchSelectedRows = renderedRows.filter((item) => batchSelectedSet.has(item.session.id));
  const batchArchiveTargets = batchSelectedRows.filter((item) => !item.archived).map((item) => item.session);
  const batchRestoreTargets = batchSelectedRows.filter((item) => item.archived).map((item) => item.session);
  const toggleBatchId = (id: string) => {
    setBatchSelectedIds((current) => (current.includes(id) ? current.filter((item) => item !== id) : [...current, id]));
  };
  const reorderGroups: { key: string; items: RailSession[] }[] = [
    ...renderedCompareGroups.map(({ group, visibleItems }) => ({ key: `compare:${group.id}`, items: visibleItems })),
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

  const renderSession = (item: RailSession, group: string, groupLabel?: string, memberName?: string) => {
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
    // Under its team a session goes by the member, unless the user named it. A search shows the title it matched.
    const headline = memberName && !item.customName && !search.trim() ? memberName : stableTitle(item.title || item.name);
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
        <label className={styles.railSelectTarget}>
          <input
            type="checkbox"
            className={styles.railSelectBox}
            data-rail-select={session.id}
            checked={isChecked}
            aria-label={t('sessions.centerSelect', { title: stableTitle(item.title || item.name) })}
            onChange={() => toggleBatchId(session.id)}
          />
        </label>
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
          <strong>{search.trim() ? <MatchedText text={headline} query={search} /> : <SessionTitle title={headline} />}</strong>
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
          <input type="search" ref={searchField} value={search} data-rail-search="" autoFocus={single && searchOpened}
            placeholder={t('sessions.railSearchHint')} title={t('sessions.searchPlaceholder')} aria-label={t('sessions.searchPlaceholder')}
            onChange={(event) => onSearch(event.target.value)}
            onKeyDown={searchKeyDown}
          />
          {!!search.trim() && <span className={styles.railMatches} role="status" data-rail-match-count="">
            <span aria-hidden="true">{renderedIds.length}</span>
            <span className={styles.srOnly}>{t('sessions.railMatches', { count: renderedIds.length })}</span>
          </span>}
          {search && <button type="button" className={styles.railSearchClear} aria-label={t('sessions.railClearSearch')} title={t('sessions.railClearSearch')} onClick={() => clearSearch()}><Icon name="close" size={12} /></button>}
        </div>
        {canLaunch && <IconButton variant="ghost" className={styles.railNewSquare} aria-label={t('sessions.newSession')} title={`${t('sessions.newSession')} (${altLabel}+N)`} aria-keyshortcuts="Alt+N" onClick={onNewSession} icon={<Icon name="plus" size={16} />} />}
      </div>}
      {/* The heading and live status use the same line. Starting or finishing work never moves a session row. */}
      {!compact && !narrow && total > 0 && <div className={styles.railSummaryRow} data-rail-summary="" data-single={singleToolbar || undefined}>
        {needsCount > 0 ? (
          <span className={styles.railNeedsGroup} data-inbox-more={inboxCount > needsCount ? '' : undefined}>
            <button type="button" className={styles.railNeeds} data-rail-needs={needsCount}
              aria-label={t('sessions.railNeedsLabel', { count: needsCount })} title={t('sessions.railNeedsLocate')} onClick={locateNext}>
              <span className={styles.needsFull}>{t('sessions.railNeeds', { count: needsCount })}</span>
              <span className={styles.needsShort}>{t('sessions.railNeedsShort', { count: needsCount })}</span>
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
        ) : !workingCount && !activeFilter && <span className={styles.railSummaryLabel}>{t('sessions.listLabel')}</span>}
        {activeFilter ? (
          <button type="button" className={styles.railFilterChip} data-rail-clear-filter=""
            title={t('sessions.railFilterClear')} aria-label={`${activeFilter.label} · ${t('sessions.railFilterClear')}`}
            onClick={() => { applyFilter('all'); (searchField.current ?? searchButton.current)?.focus(); }}>
            <span>{activeFilter.label}</span>
            <em>{activeFilter.count}</em>
            <Icon name="close" size={12} />
          </button>
        ) : !singleToolbar && workingCount > 0 && (
          <button type="button" data-rail-working="" className={styles.railWorking}
            title={t('sessions.railWorkingHint')} onClick={() => applyFilter('working')}>
            <span className={styles.liveDot} data-live="" aria-hidden="true" />
            <span>{t('sessions.railWorking', { count: workingCount })}</span>
          </button>
        )}
        <span className={styles.railSummaryTools}>
          {singleToolbar && <>
            {canLaunch && (needsCount > 0 || inboxCount > 0) && <IconButton size="sm" aria-label={t('sessions.newSession')}
              title={newTitle} aria-keyshortcuts="Alt+N" onClick={onNewSession} icon={<Icon name="plus" size={16} />} />}
            <IconButton size="sm" ref={searchButton} aria-label={t('sessions.searchPlaceholder')}
              onClick={() => setSearchOpened(true)} icon={<Icon name="search" size={14} />} />
          </>}
          {(showOrganizeToggle || showFilters) && <RowMenu label={t('sessions.railListMenu')} title={t('sessions.railListMenu')} className={styles.railListMenu}
            icon={<Icon name="sliders" size={15} />}>
            {() => <>
              {showFilters && <div role="group" aria-label={t('sessions.railFilterLabel')}>
                <div data-menu-heading="">{t('sessions.railFilterLabel')}</div>
                {availableFilters.map(({ key, label, count }) => (
                  <button type="button" key={key} role="menuitemradio" aria-checked={statusFilter === key}
                    data-rail-filter={key} onClick={() => applyFilter(key)}>
                    <span>{label}</span>
                    <small>{count}</small>
                  </button>
                ))}
              </div>}
              {showOrganizeToggle && showFilters && <div role="separator" />}
              {showOrganizeToggle && <button type="button" role="menuitem" data-rail-organize="" disabled={!organizing && !visibleSessions.length}
                onClick={() => { setOrganizing(!organizing); setBatchSelectedIds([]); }}>
                <Icon name={organizing ? 'check' : 'archive'} size={16} /><span>{organizing ? t('sessions.railOrganizeDone') : t('sessions.railOrganize')}</span>
              </button>}
            </>}
          </RowMenu>}
        </span>
      </div>}
      {organizing && !compact && !narrow && onBatchArchive && (
        <div className={styles.railBatchBar} data-rail-batch-bar="">
          <div className={styles.railBatchActions}>
            <span className={styles.railBatchCount} role="status">{t('sessions.railBatchSelected', { count: batchSelectedRows.length })}</span>
            <button
              type="button"
              className={styles.railBatchLink}
              data-rail-batch-all=""
              disabled={renderedRows.length === 0}
              onClick={() => {
                if (batchSelectedRows.length >= renderedRows.length && renderedRows.length > 0) {
                  setBatchSelectedIds([]);
                } else {
                  setBatchSelectedIds(renderedRows.map((item) => item.session.id));
                }
              }}
            >
              {batchSelectedRows.length >= renderedRows.length && renderedRows.length > 0
                ? t('sessions.railBatchClear')
                : t('sessions.railBatchSelectAll')}
            </button>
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
          {batchSelectedRows.length > 0 && <div className={styles.railBatchActions}>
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
          </div>}
        </div>
      )}
    </div>

    <div ref={listRef} className={styles.list} role="tablist" aria-label={t('sessions.listLabel')} aria-orientation={narrow ? 'horizontal' : 'vertical'} data-dragging={drag ? '' : undefined} onScroll={(event) => { if (scrollMemory) scrollMemory.current = event.currentTarget.scrollTop; }} onKeyDown={onListKeyDown}>
      {agentTeamsEnabled && (teamGroups.length > 0 || (effectiveSessionsRead !== 'known' && archivedTeams.length > 0) || (!grouped.hasSearch && !narrow && !compact && !!onCreateTeam)) && (
        <div className={railStyles.teamSection} role="presentation" data-rail-teams-section="" data-sessions-read={effectiveSessionsRead}>
          {!compact && !narrow && (
            <div className={railStyles.teamSectionHead} role="presentation">
              <span className={railStyles.teamSectionTitle}>
                <span>{t('sessions.teamEntry')}</span>
                {teamGroups.length > 0 && <em>{teamGroups.length}</em>}
              </span>
              {onCreateTeam && (
                <button
                  type="button"
                  className={railStyles.teamNewBtn}
                  data-rail-new-team=""
                  data-workbench-team-trigger=""
                  onClick={onCreateTeam}
                >
                  <Icon name="plus" size={12} />
                  <span>{t('sessions.teamNewButton')}</span>
                </button>
              )}
            </div>
          )}
          {!compact && !narrow && effectiveSessionsRead !== 'known' && (teamGroups.length > 0 || archivedTeams.length > 0) && (
            <div
              className={railStyles.teamSyncBanner}
              data-rail-teams-sessions-read={effectiveSessionsRead}
              data-tone={effectiveSessionsRead === 'failed' ? 'error' : undefined}
              role="status"
            >
              <span>
                {t(effectiveSessionsRead === 'failed' ? 'sessions.teamSessionsReadFailed' : 'sessions.teamMemberStateLoading')}
              </span>
              {effectiveSessionsRead === 'failed' && onReadSessions && (
                <button
                  type="button"
                  className={railStyles.teamRetryBtn}
                  data-rail-teams-retry=""
                  onClick={onReadSessions}
                >
                  {t('sessions.retry')}
                </button>
              )}
            </div>
          )}
          {teamGroups.length === 0 && !grouped.hasSearch && !compact && !narrow && onCreateTeam && (
            <button
              type="button"
              className={railStyles.teamEmptyBtn}
              data-rail-team-empty=""
              onClick={onCreateTeam}
            >
              <Icon name="grid" size={13} />
              <span>{t('sessions.teamEntryHint')}</span>
            </button>
          )}
          {teamGroups.map(({ team, entries, items, collapsed }) => {
            const interrupted = isTeamRestartInterrupted(team);
            const waits = interrupted || team.status === 'waiting_human';
            const failedTeam = team.status === 'failed';
            const state = interrupted
              ? t('sessions.teamStatus_interrupted')
              : team.status === 'active'
                ? ''
                : t(`sessions.teamStatus_${team.status}`);
            const current = openTeamId === team.id;
            const totalMembers = team.members?.length ?? 0;
            const liveIds = items.filter((row) => row.session.running).map((row) => row.session.id);
            const onlinePct = totalMembers > 0 ? Math.round((liveIds.length / totalMembers) * 100) : 0;
            const progressTone = failedTeam ? 'bad' : waits ? 'wait' : 'live';
            const name = [team.name, state, team.goal].filter(Boolean).join(' · ');
            return <div key={`team:${team.id}`} className={styles.sessionGroup} role="presentation" data-group={`team:${team.id}`} data-group-kind="team">
              <div className={`${styles.teamRow} ${railStyles.teamRowWrap}`} role="presentation" data-current={current || undefined}>
                <button type="button" className={styles.teamOpen} data-rail-team={team.id} data-workbench-team-trigger="" aria-current={current || undefined}
                  title={compact ? undefined : name} data-tip={compact ? name : undefined} aria-label={compact ? name : undefined} onClick={() => onOpenTeam?.(team.id)}>
                  <span className={styles.teamIcon}><Icon name="grid" size={compact ? 18 : 13} />{compact && waits && <span className={styles.slimNotice} aria-hidden="true" />}</span>
                  {!compact && (
                    <span className={railStyles.teamNameBlock}>
                      <span className={railStyles.teamNameLine}>
                        <strong>{team.name}</strong>
                        {state && <span className={failedTeam ? railStyles.teamBadgeBad : styles.teamState} data-waits={waits || undefined}>{state}</span>}
                      </span>
                      {team.goal && <span className={railStyles.teamGoalHint}>{team.goal}</span>}
                    </span>
                  )}
                  {!compact && totalMembers > 0 && (
                    effectiveSessionsRead === 'known' ? (
                      <span className={railStyles.teamMetaRow} title={t('sessions.teamLiveRosterOnline', { online: liveIds.length, total: totalMembers })}>
                        <span className={railStyles.teamProgressTrack} aria-hidden="true">
                          <span className={railStyles.teamProgressFill} data-tone={progressTone} style={{ width: `${onlinePct}%` }} />
                        </span>
                        <span className={railStyles.teamCount}>{liveIds.length}/{totalMembers}</span>
                      </span>
                    ) : (
                      <span
                        className={railStyles.teamSyncMeta}
                        data-rail-team-sync={effectiveSessionsRead}
                        data-tone={effectiveSessionsRead === 'failed' ? 'error' : undefined}
                      >
                        {t(effectiveSessionsRead === 'failed' ? 'sessions.teamMemberStateUnknown' : 'sessions.teamMemberStateLoading')}
                      </span>
                    )
                  )}
                  {!compact && groupNeeds(items, collapsed)}
                </button>
                {!compact && (
                  <span className={railStyles.teamActions}>
                    {onFocusTeamGrid && liveIds.length >= 2 && (
                      <button
                        type="button"
                        className={railStyles.teamHoverBtn}
                        data-rail-team-grid={team.id}
                        aria-label={t('sessions.teamOpenInGrid')}
                        title={t('sessions.teamOpenInGrid')}
                        onClick={() => onFocusTeamGrid(team.id, liveIds)}
                      >
                        <Icon name="columns" size={12} />
                      </button>
                    )}
                    {totalMembers > 0 && !grouped.hasSearch && (
                      <button type="button" className={styles.groupNewBtn} data-team-toggle={team.id} aria-expanded={!collapsed}
                        aria-label={t(collapsed ? 'sessions.railGroupExpand' : 'sessions.railGroupCollapse', { name: team.name })}
                        title={t(collapsed ? 'sessions.railGroupExpand' : 'sessions.railGroupCollapse', { name: team.name })} onClick={() => onToggleTeam?.(team.id)}>
                        <Icon name={collapsed ? 'chevronRight' : 'chevronDown'} size={12} />
                      </button>
                    )}
                  </span>
                )}
              </div>
              {entries.map(({ member, item }) => {
                if (item) return renderSession(item, `team:${team.id}`, team.name, member.name);
                if (compact) return null;
                const starting = !!teamStarts?.busy.has(member.id);
                const failed = !starting && teamStarts?.errors[member.id];
                const syncPending = !starting && !failed && effectiveSessionsRead !== 'known';
                const memberInterrupted = !starting && !failed && !syncPending && isMemberInterruptedResumable(member, interrupted);
                const statusKey = starting
                  ? 'sessions.teamMemberStarting'
                  : failed
                    ? 'sessions.teamMemberStartFailed'
                    : syncPending
                      ? (effectiveSessionsRead === 'failed' ? 'sessions.teamMemberStateUnknown' : 'sessions.teamMemberStateLoading')
                      : memberInterrupted
                        ? 'sessions.teamMemberInterruptedResumable'
                        : 'sessions.teamMemberNotStarted';
                return <div key={member.id} className={styles.memberRow} data-rail-member={member.id} data-failed={failed ? '' : undefined} data-interrupted={memberInterrupted ? '' : undefined} data-sessions-read={syncPending ? effectiveSessionsRead : undefined}>
                  <button type="button" className={styles.memberOpen} title={failed || member.name} onClick={() => onOpenTeam?.(team.id, member.id)}>
                    <ToolIcon toolId={member.toolId} size={18} />
                    <span>{member.name}</span>
                    <small className={memberInterrupted ? railStyles.memberInterrupted : undefined}>{t(statusKey)}</small>
                  </button>
                  {syncPending ? null : memberInterrupted && onRecoverTeam ? (
                    <IconButton
                      size="sm"
                      className={styles.memberStart}
                      loading={starting}
                      data-rail-recover-member={member.id}
                      icon={<Icon name="refresh" size={13} />}
                      aria-label={t('sessions.teamRecoverMemberAction')}
                      title={t('sessions.teamRecoverMemberAction')}
                      onClick={() => onRecoverTeam(team.id, [member.id])}
                    />
                  ) : (
                    <IconButton
                      size="sm"
                      className={styles.memberStart}
                      loading={starting}
                      data-rail-start-member={member.id}
                      icon={<Icon name={failed ? 'refresh' : 'play'} size={13} />}
                      aria-label={t(failed ? 'sessions.teamRestartMemberNamed' : 'sessions.teamStartMemberNamed', { name: member.name })}
                      onClick={() => onStartMember?.(team.id, member.id)}
                    />
                  )}
                </div>;
              })}
            </div>;
          })}
        </div>
      )}
      {renderedCompareGroups.map(({ group, items, visibleItems, collapsed }) => (
        <div key={`compare:${group.id}`} className={styles.sessionGroup} role="presentation" data-group={`compare:${group.id}`} data-group-kind="compare" data-compare-group-id={group.id}>
          <div className={styles.groupLabel} role="presentation">
            {!compact && !narrow
              ? <button
                  type="button"
                  className={styles.groupToggle} disabled={grouped.hasSearch}
                  data-compare-group-toggle={group.id}
                  aria-expanded={!collapsed}
                  title={collapsed ? t('sessions.railGroupExpand', { name: group.title }) : t('sessions.railGroupCollapse', { name: group.title })}
                  onClick={() => onToggleCompareGroup?.(group.id)}
                >
                  <Icon name="chevronDown" size={11} />
                  <span className={styles.groupLabelText}>{t('sessions.compareGroupPrefix')} · <MatchedText text={group.title} query={search} /></span>
                  <em>{items.length}</em>
                  {groupNeeds(items, collapsed)}
                </button>
              : <><span className={compact ? styles.srOnly : undefined}>{group.title}</span>{!compact && <em>{items.length}</em>}</>}
            {!compact && !narrow && (
              <span className={styles.compareActions}>
                {onFocusCompareGroup && items.length > 1 && (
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
                    aria-current={openCompareId === group.id || undefined}
                    aria-label={t('sessions.compareOpen')}
                    title={t('sessions.compareOpen')}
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
      {projectGroups.map((group) => <div key={group.key} className={styles.sessionGroup} role="presentation" data-group={group.key} data-group-kind={group.kind}>
        <div className={styles.groupLabel} role="presentation">
          {!compact && !narrow
            ? <button
                type="button"
                className={styles.groupToggle} disabled={grouped.hasSearch}
                aria-expanded={!group.collapsed}
                title={group.collapsed ? t('sessions.railGroupExpand', { name: group.label }) : t('sessions.railGroupCollapse', { name: group.label })}
                onClick={() => onToggleProjectGroup?.(group.key)}
              >
                <Icon name="chevronDown" size={11} />
                <span className={styles.groupLabelText}><MatchedText text={group.label} query={search} /></span>
                <em>{group.items.length}</em>
                {groupNeeds(group.items, group.collapsed)}
              </button>
            : <><span className={compact ? styles.srOnly : undefined}><MatchedText text={group.label} query={search} /></span>{!compact && <em>{group.items.length}</em>}</>}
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
            ? <button type="button" className={styles.groupToggle} disabled={grouped.hasSearch} aria-expanded={!effectiveEndedCollapsed} title={effectiveEndedCollapsed ? t('sessions.endedExpand') : t('sessions.endedCollapse')} onClick={onToggleEnded}><Icon name="chevronDown" size={11} /><span className={styles.groupLabelText}>{t('sessions.ended')}</span><em>{endedSessions.length}</em>{groupNeeds(endedSessions, effectiveEndedCollapsed)}</button>
            : <><span className={compact ? styles.srOnly : undefined}>{t('sessions.ended')}</span></>}
          {!compact && !narrow && <button type="button" className={styles.groupAction} disabled={busy} aria-label={t('sessions.clearEnded')} title={t('sessions.clearEndedTitle', { count: endedSessions.length })} onClick={onClearEnded}><Icon name="trash" size={12} /><span>{t('sessions.clearEndedShort')}</span></button>}
        </div>
        {endedVisible.map((item) => renderSession(item, 'ended'))}
      </div>}
      {archivedSessions.length > 0 && <div className={styles.sessionGroup} role="presentation" data-group="archived">
        <div className={styles.groupLabel} role="presentation">
          {!compact && !narrow
            ? <button type="button" className={styles.groupToggle} disabled={grouped.hasSearch} data-group-toggle="archived" aria-expanded={!effectiveArchivedCollapsed} title={effectiveArchivedCollapsed ? t('sessions.archivedExpand') : t('sessions.archivedCollapse')} onClick={onToggleArchived}>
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
              title={t('sessions.railClearArchivedTitle', { count: archivedSessions.length })}
              onClick={onClearArchived}
            >
              <Icon name="trash" size={12} />
              <span>{t('sessions.railClearArchived')}</span>
            </button>
          )}
        </div>
        {archivedVisible.map((item) => renderSession(item, 'archived'))}
      </div>}
      {closedComparisons.total > 0 && (closedComparisons.foldable || closedComparisons.visible.length > 0) && <div className={styles.sessionGroup} role="presentation" data-group="closed-comparisons" data-group-kind="closed-compare" data-sessions-read={closedComparisons.read}>
        {closedComparisons.foldable && !compact && <div className={styles.groupLabel} role="presentation">
          <button type="button" className={styles.groupToggle} data-group-toggle="closed-comparisons" aria-expanded={!closedComparisons.collapsed} onClick={onToggleClosedComparisons}
            title={t(closedComparisons.collapsed ? 'sessions.railGroupExpand' : 'sessions.railGroupCollapse', { name: closedName })}>
            <Icon name="chevronDown" size={11} /><span className={styles.groupLabelText}>{closedName}</span><em>{closedComparisons.total}</em>
          </button>
        </div>}
        {/* Folded to icons there is one for all of them, which opens the list where they have names. */}
        {compact && closedComparisons.foldable && <div className={styles.teamRow} role="presentation">
          <button type="button" className={styles.teamOpen} data-group-toggle="closed-comparisons" data-tip={`${closedName} ${closedComparisons.total}`} aria-label={`${closedName} ${closedComparisons.total}`}
            onClick={() => { if (closedComparisons.collapsed) onToggleClosedComparisons?.(); onToggleSlim?.(); }}>
            <span className={styles.teamIcon}><Icon name="gitCompare" size={18} /></span>
          </button>
        </div>}
        {closedComparisons.visible.filter((group) => !compact || !closedComparisons.foldable || group.id === openCompareId).map((group) => <div key={group.id} className={styles.teamRow} role="presentation" data-compare-group-id={group.id} data-current={openCompareId === group.id || undefined}>
          <button type="button" className={styles.teamOpen} data-compare-group-summary={group.id} aria-current={openCompareId === group.id || undefined}
            title={compact ? undefined : group.title} data-tip={compact ? `${t('sessions.compareSummaryTitle')} · ${group.title}` : undefined}
            aria-label={compact ? `${t('sessions.compareSummaryTitle')} · ${group.title}` : undefined} onClick={() => onOpenCompareSummary?.(group.id)}>
            <span className={styles.teamIcon}><Icon name="gitCompare" size={compact ? 18 : 15} /></span>
            {!compact && <><strong><MatchedText text={group.title} query={search} /></strong><span className={styles.teamState}>{t(closedComparisons.read === 'loading' ? 'sessions.compareSessionsLoading' : closedComparisons.read === 'failed' ? 'sessions.compareSessionsFailed' : 'sessions.compareNoSessions')}</span></>}
          </button>
        </div>)}
      </div>}
      {agentTeamsEnabled && archivedTeams.length > 0 && !compact && !narrow && (
        <div className={styles.sessionGroup} role="presentation" data-group="archived-teams" data-group-kind="archived-teams">
          <div className={styles.groupLabel} role="presentation">
            <button
              type="button"
              className={styles.groupToggle}
              disabled={grouped.hasSearch}
              data-group-toggle="archived-teams"
              aria-expanded={!effectiveArchivedTeamsCollapsed}
              title={t(effectiveArchivedTeamsCollapsed ? 'sessions.railGroupExpand' : 'sessions.railGroupCollapse', { name: t('sessions.teamHistoryHeading') })}
              onClick={onToggleArchivedTeams}
            >
              <Icon name="chevronDown" size={11} />
              <span className={styles.groupLabelText}>{t('sessions.teamHistoryHeading')}</span>
              <em>{archivedTeams.length}</em>
            </button>
          </div>
          {archivedTeams
            .filter((team) => !effectiveArchivedTeamsCollapsed || team.id === openTeamId)
            .map((team) => {
              const current = openTeamId === team.id;
              return (
                <div
                  key={`archived-team:${team.id}`}
                  className={railStyles.archivedRow}
                  data-rail-archived-team={team.id}
                  data-current={current || undefined}
                >
                  <button
                    type="button"
                    className={railStyles.archivedOpen}
                    data-rail-team={team.id}
                    aria-current={current || undefined}
                    title={[team.name, t(`sessions.teamStatus_${team.status}`), team.goal].filter(Boolean).join(' · ')}
                    onClick={() => onOpenTeam?.(team.id)}
                  >
                    <Icon name="archive" size={13} />
                    <span className={railStyles.archivedName}>{team.name}</span>
                    <span className={railStyles.archivedState}>{t(`sessions.teamStatus_${team.status}`)}</span>
                  </button>
                  <span className={railStyles.teamActions}>
                    {onCloneTeam && (
                      <button
                        type="button"
                        className={railStyles.teamHoverBtn}
                        data-rail-team-clone={team.id}
                        aria-label={t('sessions.teamCloneTeam')}
                        title={t('sessions.teamCloneTeam')}
                        onClick={() => onCloneTeam(team)}
                      >
                        <Icon name="copy" size={12} />
                      </button>
                    )}
                    {onDeleteTeam && (
                      <button
                        type="button"
                        className={railStyles.teamHoverBtn}
                        data-rail-team-delete={team.id}
                        aria-label={t('sessions.teamDeleteHistory')}
                        title={t('sessions.teamDeleteHistory')}
                        onClick={() => onDeleteTeam(team)}
                      >
                        <Icon name="trash" size={12} />
                      </button>
                    )}
                  </span>
                </div>
              );
            })}
        </div>
      )}
      {total > 0 && visibleSessions.length === 0 && !closedComparisons.visible.length && !archivedTeams.length && !teamGroups.length && <div className={styles.railNoMatch}>
        <Icon name="search" size={20} />
        <p role="status">{t('sessions.noFilterMatch')}</p>
        {(search || statusFilter !== 'all') && (
          <button
            type="button"
            className={styles.railNoMatchClear}
            onClick={() => clearSearch(true)}
          >
            {statusFilter !== 'all' ? t('sessions.railFilterClear') : t('sessions.clearFilter')}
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
