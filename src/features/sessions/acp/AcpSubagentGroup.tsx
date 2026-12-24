import { memo, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import type { AcpSubagentHistory } from '../../../types/acp';
import type { AccessAnswer } from './AcpAccessCard';
import type { ElicitationAction } from './AcpElicitationForm';
import { AcpSubagentCard } from './AcpSubagentCard';
import { AcpDetailContext } from './acpDetailContext';
import { AcpSessionContext } from './acpImageCache';
import { readViewMemory, useRevealOnce, useViewMemory, type AcpTimelineRowState } from './acpRenderCache';
import type { ChangedFileEntry } from './changedFilesModel';
import { buildSubagentList, type SubagentHold, type SubagentPlace, type SubagentRow } from './subagentGroupModel';
import type { SubagentGroupSegment, SubagentSegment } from './timelineModel';
import styles from './acp.module.css';

function subagentTreeContainsTarget(sub: SubagentSegment, targetId: string | null): boolean {
  if (!targetId) return false;
  if (sub.item.id === targetId || sub.dispatch?.id === targetId) return true;
  if (sub.children.some((child) => child.id === targetId)) return true;
  return (sub.nestedSubagents ?? []).some((nested) => subagentTreeContainsTarget(nested, targetId));
}

/** A tap's click may follow the lifted finger; the list holds still until it has landed. */
const TOUCH_RELEASE_MS = 500;

/** Fields a reader types into, however they were focused. */
const TEXT_FIELD = 'textarea, input:not([type="checkbox"]):not([type="radio"])';

/** Keys that scroll the conversation from a control; inside a field or the original text they work there. */
const SCROLL_KEYS = new Set(['PageUp', 'PageDown', 'Home', 'End', 'ArrowUp', 'ArrowDown']);
const OWN_SCROLL = `${TEXT_FIELD}, [data-acp-subagent-raw] pre`;

/** Whether the reader's pointer or keyboard focus is in the list. Focus a click or tap left
 *  behind does not count, and both end on their own: a pointer that left without saying so,
 *  a finished tap and an inactive window do not hold the list. */
function useListInUse(bodyRef: React.RefObject<HTMLDivElement | null>) {
  const [pointer, setPointer] = useState(false);
  const [focus, setFocus] = useState(false);
  /** The element that keeps the document's focus while the window is inactive. */
  const parked = useRef<{ target: EventTarget; keyboard: boolean } | null>(null);
  const timer = useRef(0);
  const enter = () => { window.clearTimeout(timer.current); setPointer(true); };

  useEffect(() => () => window.clearTimeout(timer.current), []);
  useEffect(() => {
    if (!pointer) return;
    const leave = () => { window.clearTimeout(timer.current); setPointer(false); };
    const outside = (event: PointerEvent) => { if (!bodyRef.current?.contains(event.target as Node)) leave(); };
    document.addEventListener('pointermove', outside, true);
    document.addEventListener('pointerdown', outside, true);
    window.addEventListener('blur', leave);
    return () => {
      document.removeEventListener('pointermove', outside, true);
      document.removeEventListener('pointerdown', outside, true);
      window.removeEventListener('blur', leave);
    };
  }, [pointer, bodyRef]);
  // A removed element takes its focus, and a closed list its pointer, without an event.
  useLayoutEffect(() => {
    if (pointer && !bodyRef.current) setPointer(false);
    if (focus && !bodyRef.current?.contains(document.activeElement)) setFocus(false);
  });

  return {
    inUse: pointer || focus,
    handlers: {
      onPointerOver: enter,
      onPointerMove: enter,
      onPointerDown: (event: React.PointerEvent) => {
        enter();
        // The pointer took over; an element focused before gets no new focus event.
        const field = (event.target as Element).closest(TEXT_FIELD);
        if (!field || field !== document.activeElement) setFocus(false);
      },
      onPointerLeave: (event: React.PointerEvent) => {
        window.clearTimeout(timer.current);
        if (event.pointerType === 'touch') timer.current = window.setTimeout(() => setPointer(false), TOUCH_RELEASE_MS);
        else setPointer(false);
      },
      // Working a clicked control by key makes its focus a keyboard one; shortcuts and scrolling do not.
      onKeyDownCapture: (event: React.KeyboardEvent) => {
        if (SCROLL_KEYS.has(event.key) && !(event.target as Element).closest(OWN_SCROLL)) return;
        if (!event.metaKey && !event.ctrlKey && !event.altKey && event.key !== 'Escape' && event.key !== 'Shift') setFocus(true);
      },
      onFocus: (event: React.FocusEvent) => {
        // A window that comes back focuses the same element again: it counts as it did before.
        const back = parked.current?.target === event.target ? parked.current : null;
        parked.current = null;
        setFocus(back ? back.keyboard : event.target.matches(':focus-visible'));
      },
      onBlur: (event: React.FocusEvent) => {
        parked.current = document.activeElement === event.target ? { target: event.target, keyboard: focus } : null;
        if (!event.currentTarget.contains(event.relatedTarget)) setFocus(false);
      },
    },
  };
}

/**
 * Compact parallel subagent task group (R3).
 * Groups >=2 consecutive/parallel subagents in the same turn into a single calm container
 * with live aggregate counts. Members that need the reader come first, completed ones fold
 * into one line (R16). Stays open while running or blocked; automatically collapses to a
 * quiet completion summary once all members finish normally.
 */
export const AcpSubagentGroup = memo(function AcpSubagentGroup({
  segment,
  snapshot,
  toolName,
  renderMarkdown,
  streamingId = null,
  busyKey = '',
  onAnswer,
  onAnswerAccess,
  onKillTerminal,
  onCancelWorkItem,
  onOpenPath,
  onOpenExternal,
  onRespondElicitation,
  onRespondUrlElicitation,
  onOpenUrlElicitation,
  onOpenDiff,
  onLocateItem,
  onLoadSubagentHistory,
  onInspectSubagent,
  dockedAskUser = false,
  dockedApprovals = false,
  onFocusActionDock,
  forceOpen = false,
  locateNonce = 0,
  revealRevision,
  activeFindItemId = null,
  locatedId = null,
  searchQuery = '',
  searchCase = false,
}: {
  segment: SubagentGroupSegment;
  snapshot: AcpTimelineRowState;
  toolName: string;
  renderMarkdown: boolean;
  streamingId?: string | null;
  busyKey?: string;
  onAnswer: (requestId: string, optionId: string | null) => void;
  onAnswerAccess: (accessId: string, decision: AccessAnswer) => void;
  onKillTerminal: (terminalId: string) => Promise<void>;
  onCancelWorkItem?: (kind: 'tool' | 'terminal' | 'session', target: string, subagent: string | null) => Promise<void>;
  onOpenPath?: (target: string, options?: { allowOutside?: boolean }) => Promise<void>;
  onOpenExternal?: (url: string) => Promise<void>;
  onRespondElicitation: (requestId: string, action: ElicitationAction, content: Record<string, unknown> | null) => Promise<void>;
  onRespondUrlElicitation?: (requestId: string, action: ElicitationAction) => Promise<void>;
  onOpenUrlElicitation?: (elicitationId: string) => Promise<void>;
  onOpenDiff?: (files: readonly ChangedFileEntry[], activePath: string, segmentId?: string) => void;
  onLocateItem?: (id: string) => void;
  onLoadSubagentHistory?: (childSessionId: string, offset: number | null, limit: number | null) => Promise<AcpSubagentHistory>;
  onInspectSubagent?: (childSessionId: string) => void;
  dockedAskUser?: boolean;
  dockedApprovals?: boolean;
  onFocusActionDock?: (requestId: string) => void;
  forceOpen?: boolean;
  locateNonce?: number;
  revealRevision?: string;
  activeFindItemId?: string | null;
  locatedId?: string | null;
  searchQuery?: string;
  searchCase?: boolean;
}) {
  const { t } = useTranslation();
  const bodyId = useId();
  const detail = useContext(AcpDetailContext);
  // Key starts with `subagent:` so DETAIL_FOLD_PREFIXES (Ctrl+O) automatically resets it.
  const [choice, setChoice] = useViewMemory<boolean | null>(`subagent:group:${segment.id}`, null);
  const revisioned = revealRevision !== undefined;
  const forceKey = forceOpen ? (revisioned ? `${revealRevision}:locate:${locateNonce}` : `open:${locateNonce}`) : '';
  if (useRevealOnce(`subagent-group-force:${segment.id}`, forceKey, revisioned)) setChoice(true);

  const turnOpen = snapshot.state === 'running' || snapshot.state === 'stopping' || snapshot.state === 'waiting_permission';
  const sessionId = useContext(AcpSessionContext);
  // Nothing moves under a click: while pointer or keyboard focus is in the list every row shown stays
  // where it is and others follow at the end. Afterwards only opened rows keep their group.
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const { inUse, handlers } = useListInUse(bodyRef);
  const [doneChoice, setDoneChoice] = useViewMemory<boolean | null>(`subagent:group-done:${segment.id}`, null);
  const doneOpen = doneChoice ?? detail;
  const shownRef = useRef<{ places: ReadonlyMap<string, SubagentPlace>; doneLine: boolean; doneOpen: boolean }>({ places: new Map(), doneLine: false, doneOpen: false });
  const shown = shownRef.current;
  const frozen = inUse && shown.places.size > 0;
  const hold: SubagentHold = {
    frozen,
    places: frozen ? shown.places : new Map([...shown.places].filter(([id]) => readViewMemory(sessionId, `subagent:${id}`) === true)),
    doneVisible: shown.doneOpen && doneOpen,
  };
  const pending = useMemo(() => new Set(snapshot.pending), [snapshot.pending]);
  const { active, done, late, counts } = buildSubagentList(segment.subagents, { turnOpen, pending }, hold);
  // The line stays while the list is in use, even when its last member moved on.
  const doneLine = done.length > 0 || (frozen && shown.doneLine);
  const doneCount = done.filter((row) => row.bucket === 'done').length;

  const groupState = counts.action > 0
    ? 'action'
    : counts.running > 0
      ? 'running'
      : counts.failed > 0
        ? 'failed'
        : counts.cancelled > 0
          ? 'cancelled'
          : 'done';

  // Keep open while any member runs, awaits action, failed or stopped abnormally; auto-collapse when all complete normally.
  const open = choice ?? (active.length + late.length > 0 || detail);
  useLayoutEffect(() => {
    // Rows of a closed group are not on screen and hold no place.
    shownRef.current = { places: new Map(open ? [...active, ...done, ...late].map((row) => [row.segment.id, row.place]) : []), doneLine, doneOpen };
  });

  const doneTargeted = done.some((row) => subagentTreeContainsTarget(row.segment, activeFindItemId) || subagentTreeContainsTarget(row.segment, locatedId));
  if (useRevealOnce(`subagent-group-done-force:${segment.id}`, doneTargeted ? forceKey || 'open' : '', revisioned)) setDoneChoice(true);

  const renderRow = (row: SubagentRow, folded: boolean) => {
    const sub = row.segment;
    const subFind = subagentTreeContainsTarget(sub, activeFindItemId);
    const subLoc = subagentTreeContainsTarget(sub, locatedId);
    // A row that changes place is a new element: the timeline keeps the reading position by
    // the element at its top edge and must not follow one that moved within the list.
    return <AcpSubagentCard
      key={`${row.place}:${sub.id}`}
      segment={sub}
      snapshot={snapshot}
      toolName={toolName}
      renderMarkdown={renderMarkdown}
      streamingId={streamingId}
      busyKey={busyKey}
      onAnswer={onAnswer}
      onAnswerAccess={onAnswerAccess}
      onKillTerminal={onKillTerminal}
      onCancelWorkItem={onCancelWorkItem}
      onOpenPath={onOpenPath}
      onOpenExternal={onOpenExternal}
      onRespondElicitation={onRespondElicitation}
      onRespondUrlElicitation={onRespondUrlElicitation}
      onOpenUrlElicitation={onOpenUrlElicitation}
      onOpenDiff={onOpenDiff}
      onLocateItem={onLocateItem}
      onLoadSubagentHistory={onLoadSubagentHistory}
      onInspectSubagent={onInspectSubagent}
      dockedAskUser={dockedAskUser}
      dockedApprovals={dockedApprovals}
      onFocusActionDock={onFocusActionDock}
      forceOpen={subFind || subLoc}
      locateNonce={subLoc ? locateNonce : 0}
      revealRevision={revealRevision}
      activeFindItemId={subFind ? activeFindItemId : null}
      locatedId={subLoc ? locatedId : null}
      searchQuery={searchQuery}
      searchCase={searchCase}
      displayTitle={row.title || `${t('sessions.acpSubagentFallback')} ${row.ordinal}`}
      grouped
      folded={folded}
      steady={frozen}
    />;
  };

  return <section
    className={styles.subagentGroup}
    data-acp-subagent-group={segment.id}
    data-count={segment.subagents.length}
    data-state={groupState}
    data-open={open || undefined}
    aria-label={t('sessions.acpSubagentGroupTitle', { count: segment.subagents.length })}
  >
    <button
      type="button"
      className={styles.subagentGroupToggle}
      aria-expanded={open}
      aria-controls={bodyId}
      onClick={() => {
        setChoice(!open);
        // With nothing but completed members, opening the group is asking for them.
        if (!open && !active.length) setDoneChoice(true);
      }}
    >
      <Icon name="chevronRight" size={12} className={styles.disclosure} />
      <Icon name="gitWorktree" size={12} className={styles.subagentGroupIcon} />
      {groupState === 'running' && <span className={styles.subagentPulse} aria-hidden="true" />}
      <strong className={styles.subagentGroupTitle}>
        {t('sessions.acpSubagentGroupTitle', { count: segment.subagents.length })}
      </strong>
      <span className={styles.subagentGroupCounts}>
        {counts.running > 0 && <span className={styles.subagentGroupBadge} data-state="running">
          {t('sessions.acpSubagentGroupRunning', { count: counts.running })}
        </span>}
        {counts.action > 0 && <span className={styles.subagentGroupBadge} data-state="action">
          {t('sessions.acpSubagentGroupAction', { count: counts.action })}
        </span>}
        {!open && counts.done > 0 && <span className={styles.subagentGroupBadge} data-state="done">
          {t('sessions.acpSubagentGroupDone', { count: counts.done })}
        </span>}
        {counts.cancelled > 0 && <span className={styles.subagentGroupBadge} data-state="cancelled">
          {t('sessions.acpSubagentGroupCancelled', { count: counts.cancelled })}
        </span>}
        {counts.failed > 0 && <span className={styles.subagentGroupBadge} data-state="failed">
          {t('sessions.acpSubagentGroupFailed', { count: counts.failed })}
        </span>}
      </span>
    </button>

    {open && <div
      ref={bodyRef}
      id={bodyId}
      className={styles.subagentGroupBody}
      data-acp-subagent-group-body=""
      {...handlers}
    >
      {active.map((row) => renderRow(row, false))}
      {doneLine && <button
        key="done-toggle"
        type="button"
        className={styles.subagentDoneToggle}
        aria-expanded={doneOpen}
        data-acp-subagent-done-toggle={doneCount}
        onClick={() => setDoneChoice(!doneOpen)}
      >
        <Icon name="chevronRight" size={12} className={styles.disclosure} />
        <Icon name="check" size={12} className={styles.subagentDoneIcon} />
        <span>{t('sessions.acpSubagentGroupDone', { count: doneCount })}</span>
      </button>}
      {doneOpen && done.map((row) => renderRow(row, true))}
      {late.map((row) => renderRow(row, false))}
    </div>}
  </section>;
});
