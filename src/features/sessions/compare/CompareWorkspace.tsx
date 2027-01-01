import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import { Button, IconButton } from '../../../components/ui';
import { Segmented } from '../../../components/ui/Segmented';
import { StatusBanner } from '../../../components/StatusBanner';
import { confirmAction } from '../../../lib/confirm';
import type { AcpSessionSnapshot, AcpWorktreeChanges, AcpWorktreeFileDiff } from '../../../types/acp';
import type { WorkbenchSession } from '../../../types/launch';
import type { StageFrame } from '../StageHeader';
import { StagePage } from '../StagePage';
import { CompareColumn } from './CompareColumn';
import { CompareDiff } from './CompareDiff';
import { CompareFinish } from './CompareFinish';
import { CompareFollowup } from './CompareFollowup';
import type { BroadcastOutcome } from './compareBroadcast';
import { computeCandidateMetrics, type CompareAdoptHandoff, type CompareCandidateRecord, type CompareGroup } from './compareGroupModel';
import { changeCompareView, type CompareViewMemory, type SessionsRead } from './compareWorkspaceModel';
import { useCompareCleanup, type CompareCleanupPort } from './useCompareCleanup';
import styles from './CompareWorkspace.module.css';

type Props = {
  frame: StageFrame;
  group: CompareGroup;
  memory: CompareViewMemory;
  sessionsById: ReadonlyMap<string, WorkbenchSession>;
  /** A session missing from the map is only closed when its list was read. */
  sessionsRead: SessionsRead;
  onReadSessions: () => void;
  /** New steps alone do not render the workbench, so the page listens to its conversations itself. */
  readSnapshot: (sessionId: string) => AcpSessionSnapshot | undefined;
  subscribeSnapshot: (sessionId: string, listener: () => void) => () => void;
  onFetchChanges: (candidate: CompareCandidateRecord) => Promise<AcpWorktreeChanges | null>;
  onCompareFileDiff: (leftDirectory: string, rightDirectory: string, path: string) => Promise<AcpWorktreeFileDiff>;
  cleanup: CompareCleanupPort;
  onOpenSession: (sessionId: string) => void;
  onInspectDiff: (sessionId: string) => void;
  onFocusGrid: (groupId: string) => void;
  onAdopt: (handoff: CompareAdoptHandoff) => void;
  onFollowup: (group: CompareGroup, candidateIds: string[], message: string) => Promise<BroadcastOutcome>;
  /** False when the review was refused; the session then says why. */
  onReview: (session: WorkbenchSession) => Promise<boolean>;
  onRemove: (groupId: string) => void;
  onClose: () => void;
};

/** The conversations of the candidates, read again at most five times a second while they stream. */
function useSnapshots(group: CompareGroup, read: Props['readSnapshot'], subscribe: Props['subscribeSnapshot']) {
  const [, setRevision] = useState(0);
  const ids = JSON.stringify(group.candidates.flatMap((item) => item.sessionId ?? []));
  useEffect(() => {
    let timer: number | null = null;
    const refresh = () => { timer ??= window.setTimeout(() => { timer = null; setRevision((value) => value + 1); }, 200); };
    const stops = (JSON.parse(ids) as string[]).map((id) => subscribe(id, refresh));
    // Whatever arrived between the render and the subscription.
    refresh();
    return () => {
      stops.forEach((stop) => stop());
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [ids, subscribe]);
  return (candidate: CompareCandidateRecord) => candidate.sessionId ? read(candidate.sessionId) : undefined;
}

type Changes = { value: AcpWorktreeChanges | null; loading: boolean };

/** What each worktree changed, read when the page opens and again when a candidate stops working. */
function useChanges(group: CompareGroup, working: (candidate: CompareCandidateRecord) => boolean, fetch: Props['onFetchChanges']) {
  const [changes, setChanges] = useState<Record<string, Changes>>({});
  const [revision, setRevision] = useState(0);
  const seen = useRef(new Map<string, string>());
  const latest = useRef({ group, fetch });
  latest.current = { group, fetch };
  const keys = JSON.stringify(group.candidates.map((item) => [item.id, item.sessionId, item.worktreePath, !!item.cleanedUp, working(item), revision]));
  useEffect(() => {
    for (const row of JSON.parse(keys) as unknown[][]) {
      const id = String(row[0]);
      const key = JSON.stringify(row);
      const candidate = latest.current.group.candidates.find((item) => item.id === id);
      if (!candidate || seen.current.get(id) === key) continue;
      seen.current.set(id, key);
      if (candidate.cleanedUp || (!candidate.sessionId && !candidate.worktreePath)) continue;
      setChanges((before) => ({ ...before, [id]: { value: before[id]?.value ?? null, loading: true } }));
      void latest.current.fetch(candidate).catch(() => null).then((value) => {
        if (seen.current.get(id) === key) setChanges((before) => ({ ...before, [id]: { value, loading: false } }));
      });
    }
  }, [keys]);
  return { changes, reload: () => setRevision((value) => value + 1) };
}

/**
 * The candidates of one comparison beside each other. The order of work is compare, follow up,
 * adopt, finish, and the page has one main button at a time for the step that comes next.
 */
export function CompareWorkspace({ frame, group, memory, sessionsById, sessionsRead, onReadSessions, readSnapshot, subscribeSnapshot, onFetchChanges, onCompareFileDiff, cleanup: port, onOpenSession, onInspectDiff, onFocusGrid, onAdopt, onFollowup, onReview, onRemove, onClose }: Props) {
  const { t } = useTranslation();
  const subscribe = useCallback((listener: () => void) => {
    memory.listeners.add(listener);
    return () => { memory.listeners.delete(listener); };
  }, [memory]);
  const { state, followup, cleanup } = useSyncExternalStore(subscribe, () => memory.view);
  const snapshotOf = useSnapshots(group, readSnapshot, subscribeSnapshot);
  const sessionOf = (item: CompareCandidateRecord) => item.sessionId ? sessionsById.get(item.sessionId) : undefined;
  const rows = group.candidates.map((candidate) => {
    const session = sessionOf(candidate);
    const snapshot = snapshotOf(candidate);
    return { candidate, session, snapshot };
  });
  const statusOf = (candidate: CompareCandidateRecord) => {
    const row = rows.find((item) => item.candidate.id === candidate.id)!;
    return computeCandidateMetrics(candidate, { snapshot: row.snapshot ?? null, running: row.session?.running, exitCode: row.session?.exitCode }).status;
  };
  const { changes, reload } = useChanges(group, (item) => ['running', 'launching'].includes(statusOf(item)), onFetchChanges);
  const finish = useCompareCleanup(group, memory, port, {
    changed: t('sessions.compareCleanupChanged'), confirm: (name) => t('sessions.compareCleanupConfirmNeeded', { name }),
  });

  const available = rows.filter(({ candidate, session, snapshot }) => candidate.sessionId && !candidate.launchError && !candidate.cleanedUp
    && (snapshot ? snapshot.state !== 'closed' && snapshot.state !== 'failed' : session?.running)).map((row) => row.candidate);
  const adopted = group.candidates.find((item) => item.id === group.adoptedCandidateId) ?? null;
  const adoptedSession = adopted ? sessionOf(adopted) : undefined;
  const shown = group.candidates.find((item) => item.id === state.candidateId) ?? adopted ?? group.candidates[0];
  const promptLong = group.prompt.length > 96 || group.prompt.includes('\n');
  const live = rows.filter((row) => row.session).length;
  const absent = rows.some(({ candidate, session, snapshot }) => candidate.sessionId && !session && !snapshot);

  const scroll = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (scroll.current) scroll.current.scrollTop = memory.scroll.page ?? 0;
  }, [memory]);
  // The two steps that remain stand above the columns.
  const adoptedBefore = useRef(adopted?.id);
  useEffect(() => {
    if (adoptedBefore.current !== adopted?.id) {
      scroll.current?.scrollTo(0, 0);
      if (memory.view.state.cleanupOpen) changeCompareView(memory, { state: { cleanupOpen: false } });
    }
    adoptedBefore.current = adopted?.id;
  }, [adopted?.id, memory]);

  const options = useMemo(() => group.candidates.map((item) => ({ value: item.id, label: item.label, title: item.label })), [group.candidates]);

  async function remove() {
    const worktrees = group.candidates.filter((item) => item.worktreePath && !item.cleanedUp).length;
    const accepted = await confirmAction([t('sessions.compareRemoveMessage'), worktrees && t('sessions.compareRemoveWorktrees', { count: worktrees })].filter(Boolean).join(' '), () => !memory.view.cleanup.running && !memory.view.followup.busy, {
      title: t('sessions.compareRemoveTitle'), confirmLabel: t('sessions.compareRemove'),
    });
    if (accepted) onRemove(group.id);
  }

  return <StagePage
    frame={frame}
    view="compare"
    wide
    title={`${t('sessions.compareSummaryTitle')} · ${group.title}`}
    onBack={onClose}
    actions={<>
      {live > 1 && <Button size="sm" variant="ghost" data-compare-open-grid="" icon={<Icon name="columns" size={13} />} onClick={() => onFocusGrid(group.id)}>{t('sessions.compareOpenInGrid')}</Button>}
      <IconButton size="sm" data-compare-reload="" aria-label={t('sessions.compareReload')} title={t('sessions.compareReload')} icon={<Icon name="refresh" size={14} />} onClick={reload} />
      <IconButton size="sm" data-compare-remove="" disabled={finish.busy || followup.busy} aria-label={t('sessions.compareRemove')} title={t('sessions.compareRemove')} icon={<Icon name="trash" size={14} />} onClick={() => void remove()} />
    </>}
  >
    <div className={styles.page} data-compare-workspace={group.id} data-count={group.candidates.length}>
      <div ref={scroll} className={styles.scroll} onScroll={(event) => { if (event.target === event.currentTarget) memory.scroll.page = event.currentTarget.scrollTop; }}>
        <div className={styles.task}>
          <p className={styles.prompt} data-expanded={state.promptOpen || undefined} title={state.promptOpen ? undefined : group.prompt}>{group.prompt}</p>
          <span className={styles.quiet}>
            {t('sessions.compareBaseRef', { ref: group.baseRef })}
            {promptLong && <button type="button" className={styles.link} data-compare-prompt-toggle="" aria-expanded={state.promptOpen}
              onClick={() => changeCompareView(memory, { state: { promptOpen: !state.promptOpen } })}>
              {t(state.promptOpen ? 'sessions.comparePromptCollapse' : 'sessions.comparePromptExpand')}
            </button>}
          </span>
        </div>

        {absent && sessionsRead === 'failed' && <div data-compare-sessions-failed=""><StatusBanner tone="error" action={<Button size="sm" onClick={onReadSessions}>{t('sessions.retry')}</Button>}>
          {t('sessions.compareReplyUnread')}
        </StatusBanner></div>}

        {adopted && <CompareFinish
          adopted={adopted}
          reviewable={!!adoptedSession}
          sessionsRead={sessionsRead}
          reviewed={state.reviewed === adopted.id}
          kept={state.kept}
          cleanupOpen={state.cleanupOpen}
          cleanup={cleanup}
          finish={finish}
          onCleanupOpenChange={(cleanupOpen) => changeCompareView(memory, { state: { cleanupOpen } })}
          onKeep={(id, keep) => changeCompareView(memory, { state: { kept: keep ? [...state.kept, id] : state.kept.filter((item) => item !== id) } })}
          onReview={() => {
            if (adoptedSession) void onReview(adoptedSession).then((opened) => { if (opened) changeCompareView(memory, { state: { reviewed: adopted.id } }); });
          }}
        />}

        <div className={styles.switcher}>
          <Segmented size="sm" fullWidth label={t('sessions.compareCandidates')} value={shown.id} options={options}
            onChange={(candidateId) => changeCompareView(memory, { state: { candidateId } })} />
        </div>
        <div className={styles.columns} style={{ '--compare-columns': group.candidates.length } as CSSProperties}>
          {rows.map(({ candidate, session, snapshot }) => <CompareColumn
            key={candidate.id}
            candidate={candidate}
            session={session}
            snapshot={snapshot}
            sessionsRead={sessionsRead}
            changes={changes[candidate.id]?.value ?? null}
            loading={!!changes[candidate.id]?.loading}
            current={candidate.id === shown.id}
            adopted={candidate.id === adopted?.id}
            readopt={!!adopted}
            busy={finish.busy}
            onOpenSession={onOpenSession}
            onInspectDiff={onInspectDiff}
            onAdopt={() => {
              if (candidate.sessionId) onAdopt({
                groupId: group.id, candidate, sessionId: candidate.sessionId, worktreePath: candidate.worktreePath, branch: candidate.branch,
                baseRef: group.baseRef, rejectedCandidateIds: group.candidates.filter((item) => item.id !== candidate.id).map((item) => item.id),
              });
            }}
          />)}
        </div>

        <CompareDiff
          candidates={group.candidates}
          changes={(id) => changes[id]?.value ?? null}
          state={state.diff}
          onChange={(patch) => changeCompareView(memory, { state: { diff: { ...memory.view.state.diff, ...patch } } })}
          onCompare={onCompareFileDiff}
        />
      </div>

      <CompareFollowup
        memory={memory}
        available={available}
        primary={!adopted}
        onSend={(ids, text) => onFollowup(group, ids, text)}
      />
    </div>
  </StagePage>;
}
