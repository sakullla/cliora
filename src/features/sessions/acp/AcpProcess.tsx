import { memo, useId, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import type { AcpSessionSnapshot } from '../../../types/acp';
import { AcpStep } from './AcpStep';
import { useViewMemory } from './acpRenderCache';
import type { ProcessActivity, TimelineSegment } from './timelineModel';
import { insideDirectory, toolKindView, visibleControls } from './acpView';
import styles from './acp.module.css';

type ProcessSegment = Extract<TimelineSegment, { kind: 'process' }>;

/** A running turn shows its most recent steps; older ones fold into "N earlier steps". */
export const PROCESS_RECENT = 8;

function activityKey(activity: ProcessActivity): string {
  switch (activity.kind) {
    case 'waiting': return 'sessions.acpProcessWaiting';
    case 'replying': return 'sessions.acpProcessReplying';
    case 'thinking': return 'sessions.acpProcessThinking';
    case 'running': return 'sessions.acpProcessRunning';
    default: return 'sessions.acpProcessWorking';
  }
}

/**
 * A turn's work process (R14): its thoughts, tool calls and interim text as compact
 * steps. While the turn runs the process is open, shows its most recent steps and ends
 * with a line that says what the agent is doing. Once the turn ends it folds into a
 * single summary line (step counts by kind, failures, changed files), with failed
 * steps still listed under it; a stopped or disconnected turn stays open. The reader's
 * own choice to open or fold a process (and its earlier steps) is kept in the session's
 * view memory, so it survives the process leaving the rendered range or a hidden pane;
 * find or locate opens it (and the step) when they target something inside.
 */
export const AcpProcess = memo(function AcpProcess({
  segment,
  snapshot,
  streamingId = null,
  onKillTerminal,
  onCancelWorkItem,
  onOpenPath,
  onLocateItem,
  forceOpen = false,
  activeFindItemId = null,
  locatedId = null,
  searchQuery = '',
  searchCase = false,
}: {
  segment: ProcessSegment;
  snapshot: AcpSessionSnapshot;
  /** The item the agent is streaming into, if any. */
  streamingId?: string | null;
  onKillTerminal: (terminalId: string) => Promise<void>;
  onCancelWorkItem?: (kind: 'tool' | 'terminal' | 'session', target: string, subagent: string | null) => Promise<void>;
  onOpenPath?: (target: string) => Promise<void>;
  /** Brings one step into view: the summary jumps to what it counts (R18). */
  onLocateItem?: (id: string) => void;
  forceOpen?: boolean;
  activeFindItemId?: string | null;
  locatedId?: string | null;
  searchQuery?: string;
  searchCase?: boolean;
}) {
  const { t } = useTranslation();
  const bodyId = useId();
  const [choice, setChoice] = useViewMemory<boolean | null>(segment.id, null);
  // Starts unforced, so a process that mounts already targeted opens too.
  const [prevForceOpen, setPrevForceOpen] = useState(false);
  if (forceOpen !== prevForceOpen) {
    setPrevForceOpen(forceOpen);
    if (forceOpen) setChoice(true);
  }
  const [earlierOpen, setEarlierOpen] = useViewMemory(`earlier:${segment.id}`, false);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  /** The step that was on screen when the reader opened the earlier ones, and where it
   *  stood: those steps keep their place instead of being pushed down (R18). */
  const pendingEarlier = useRef<{ id: string; top: number } | null>(null);

  const { items, summary, ended, interrupted, activity } = segment;
  const open = choice ?? (!ended || interrupted);
  const targeted = (id: string) => id === activeFindItemId || id === locatedId;
  const running = !ended;
  const hiddenCount = running && items.length > PROCESS_RECENT ? items.length - PROCESS_RECENT : 0;
  const earlierTargeted = hiddenCount > 0 && items.slice(0, hiddenCount).some((item) => targeted(item.id));
  const hidden = earlierOpen || earlierTargeted ? 0 : hiddenCount;
  const latestId = running ? items[items.length - 1]?.id ?? null : null;
  const failedSteps = items.filter((item) => item.kind === 'tool' && item.status === 'failed');

  function toggle() {
    setChoice(!open);
  }

  /** "N earlier steps" (R18): the folded steps insert above the ones on screen, so the
   *  row grows where the reader is looking. Opening them must not push what they were
   *  reading down: the position of the first step that stays is kept, measured on the
   *  element itself so a row that also grew elsewhere still lands exactly. */
  function openEarlier() {
    const anchorId = items[hidden]?.id;
    const anchor = anchorId ? bodyRef.current?.querySelector<HTMLElement>(`[data-item-id="${anchorId}"]`) : null;
    pendingEarlier.current = anchor ? { id: items[hidden].id, top: anchor.getBoundingClientRect().top } : null;
    setEarlierOpen(true);
  }

  useLayoutEffect(() => {
    const pending = pendingEarlier.current;
    if (!pending) return;
    pendingEarlier.current = null;
    const node = bodyRef.current?.querySelector<HTMLElement>(`[data-item-id="${pending.id}"]`);
    const scroller = bodyRef.current?.closest<HTMLElement>('[role="log"]');
    if (!node || !scroller) return;
    scroller.scrollTop += node.getBoundingClientRect().top - pending.top;
  }, [earlierOpen]);

  function step(item: (typeof items)[number]) {
    return <AcpStep
      key={item.id}
      item={item}
      snapshot={snapshot}
      latest={item.id === latestId}
      ended={ended}
      streaming={item.id === streamingId}
      onKillTerminal={onKillTerminal}
      onCancelWorkItem={onCancelWorkItem}
      onOpenPath={onOpenPath}
      forceOpen={targeted(item.id)}
      searchQuery={searchQuery}
      searchCase={searchCase}
      findActive={item.id === activeFindItemId}
      located={item.id === locatedId}
    />;
  }

  const kinds = summary.kinds.map(({ kind, count }) => t('sessions.acpProcessKindCount', {
    kind: kind === 'thought' ? t('sessions.acpRoleThought') : t(toolKindView(kind).key),
    count,
  }));
  // What the summary can jump to: the first step of each kind, and the files the work
  // changed. Both come from the steps themselves, so a jump lands on what it counted.
  const kindJumps = summary.kinds.flatMap(({ kind }) => {
    const first = items.find((item) => (kind === 'thought'
      ? item.kind === 'message' && item.role === 'thought'
      : item.kind === 'tool' && (item.toolKind ?? 'other') === kind));
    return first && onLocateItem ? [{ kind, id: first.id }] : [];
  });
  const changedFiles = Array.from(new Set(items.flatMap((item) => item.kind !== 'tool' ? [] : item.content.flatMap((content) => content.type === 'diff' ? [content.path] : []))));
  const canJump = open && (kindJumps.length > 0 || changedFiles.length > 0);

  return <section
    className={styles.process}
    data-acp-process={segment.id}
    data-state={running ? 'running' : interrupted ? 'interrupted' : 'ended'}
    data-reason={segment.reason || undefined}
    data-open={open || undefined}
    aria-label={t('sessions.acpProcessTitle')}
  >
    <button type="button" className={styles.processToggle} aria-expanded={open} aria-controls={bodyId} onClick={toggle}>
      <Icon name="chevronRight" size={12} className={styles.disclosure} />
      <span className={styles.processLine}>
        <span className={styles.processTitle}>{t('sessions.acpProcessSummary', { count: summary.steps })}</span>
        {kinds.length > 0 && <span>{t('sessions.acpProcessKinds', { kinds: kinds.join(' · ') })}</span>}
        {summary.failed > 0 && <>{' · '}<span className={styles.processFailed} data-acp-process-failed="">{t('sessions.acpProcessFailed', { count: summary.failed })}</span></>}
        {summary.files > 0 && <>{' · '}<span className={styles.processFiles}>{t('sessions.acpProcessFiles', { count: summary.files })}</span></>}
      </span>
    </button>
    {open
      ? <div id={bodyId} ref={bodyRef} className={styles.processBody}>
          {canJump && <div className={styles.processJumps} data-acp-process-jumps="">
            {kindJumps.map(({ kind, id }) => <button key={kind} type="button" className={styles.processJump}
              data-acp-process-jump={kind} title={t('sessions.acpProcessJumpStep')} onClick={() => onLocateItem?.(id)}>
              <Icon name={kind === 'thought' ? 'sparkle' : toolKindView(kind).icon} size={11} />
              {kind === 'thought' ? t('sessions.acpRoleThought') : t(toolKindView(kind).key)}
            </button>)}
            {changedFiles.map((path) => <button key={path} type="button" className={styles.processJump} data-acp-process-file={path}
              title={t('sessions.acpProcessJumpFile', { path })}
              onClick={(event) => {
                const inside = !!onOpenPath && insideDirectory(snapshot.directory, path);
                if (inside) void onOpenPath?.(path).catch(() => undefined);
                else onLocateItem?.(items.find((item) => item.kind === 'tool' && item.content.some((content) => content.type === 'diff' && content.path === path))?.id ?? '');
                event.currentTarget.blur();
              }}>
              <Icon name="file" size={11} />
              <span className={styles.processJumpPath}>{path}</span>
            </button>)}
          </div>}
          {hidden > 0 && <button type="button" className={styles.processEarlier} aria-expanded={false} onClick={() => openEarlier()}>
            <Icon name="chevronRight" size={12} className={styles.disclosure} />
            {t('sessions.acpProcessEarlier', { count: hidden })}
          </button>}
          {items.slice(hidden).map(step)}
          {segment.tail && activity && <p className={styles.processActivity} data-acp-activity={activity.kind}>
            <span className={styles.stepPulse} aria-hidden="true" />
            <span className={styles.processActivityText}>{t(activityKey(activity), { title: activity.kind === 'running' ? visibleControls(activity.title) : '' })}</span>
          </p>}
        </div>
      : failedSteps.length > 0 && <div id={bodyId} className={styles.processBody} data-acp-process-failures="">
          {failedSteps.map(step)}
        </div>}
  </section>;
});
