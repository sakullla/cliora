import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { matchesWords, searchWords } from '@cliora/components/MatchedText';
import {
  commentsToSend,
  countCommentsByPath,
  draftReviewNotes,
  formatDiffReviewComments,
  mergeReviewDraft,
  normalizeReviewPath,
  useSessionDiffComments,
} from '@cliora/features/sessions/acp/diffCommentsModel';
import { useMobileI18n } from '../i18n/mobileI18n';
import { BACK_PRIORITY, useBackHandler } from '../lib/backNavigation';
import { remoteRpc } from '../lib/mobileClient';
import { deriveCapabilities, disambiguateDiffPaths, type CapabilitySet } from '../models/companionModels';
import { composerDraft } from '../models/composerDraft';
import { DIFF_REVIEW_SCOPES, type DiffReviewScope } from '../models/diffReviewHelper';
import type { AcpCheckpointList, AcpWorktreeChanges } from '../types/companion';
import { DiffPage } from './changes/DiffPage';
import { FileListPage, type FileFilter } from './changes/FileListPage';
import { GitPage } from './changes/GitPage';
import { CheckpointSheet, RewindSheet } from './changes/RewindSheets';
import { filesOfLastTurn } from './changes/changesModel';
import { useFileNote } from './changes/parts';
import { useErrorText } from './changes/text';
import { hasUnsavedNote, unsavedNotePaths } from './changes/useNoteDraft';
import { useGitDelivery } from './changes/useGitDelivery';
import { useRewind } from './changes/useRewind';
import { IconPanelRight } from './Icons';
import { IconButton, MoreMenu, Select, type MenuAction } from './ui';
import styles from './changes/Changes.module.css';

export type ChangesScreenProps = {
  sessionId: string;
  hostId?: string | null;
  refreshToken: number;
  initialPath?: string | null;
  directory?: string | null;
  capabilities?: CapabilitySet;
  embedded?: boolean;
  expandedWide?: boolean;
  onToggleExpandWide?: () => void;
  onOpenFiles?: () => void;
  onBack: () => void;
  onInsertReviewDraft?: (formattedText: string) => void;
  onRewindComplete?: () => Promise<void> | void;
  onToast?: (message: string) => void;
};

const DEFAULT_CAPABILITIES = deriveCapabilities({
  permission: 'control',
  allowPersistentRules: false,
  connectionState: 'connected',
});

const SCOPE_LABELS = {
  turn: 'changes.scopeTurn',
  all: 'changes.scopeAll',
  worktree: 'changes.scopeWorktree',
} as const;

type View = { kind: 'list' } | { kind: 'git' } | { kind: 'file'; path: string; at: 'first' | 'last' };

/** Changed files, one file at a time, and Git. Fills the page on a phone and a pane beside the chat on a wide screen. */
export function ChangesScreen(props: ChangesScreenProps) {
  const hostKey = props.hostId || 'default';
  // Another conversation or host starts from nothing: no file, note, preview or commit text carries over.
  return <Changes key={`${hostKey}::${props.sessionId}`} {...props} hostKey={hostKey} />;
}

function Changes({
  sessionId, hostId, hostKey, refreshToken, initialPath = null, directory = null,
  capabilities: caps = DEFAULT_CAPABILITIES, embedded = false, expandedWide = false, onToggleExpandWide,
  onOpenFiles, onBack, onInsertReviewDraft, onRewindComplete, onToast,
}: ChangesScreenProps & { hostKey: string }) {
  const { t } = useMobileI18n();
  const errorText = useErrorText();
  const fileNote = useFileNote();
  const commentKey = `${hostKey}::${sessionId}`;
  const comments = useSessionDiffComments(commentKey);

  const [view, setView] = useState<View>(() => (initialPath ? { kind: 'file', path: initialPath, at: 'first' } : { kind: 'list' }));
  const [scope, setScope] = useState<DiffReviewScope>('all');
  const [wrap, setWrap] = useState(true);
  const [changes, setChanges] = useState<AcpWorktreeChanges | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [checkpoints, setCheckpoints] = useState<AcpCheckpointList | null>(null);
  const [checkpointsError, setCheckpointsError] = useState<string | null>(null);
  const [checkpointsOpen, setCheckpointsOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  /** Counts own changes, such as a rewind, on top of the refreshes the conversation asks for. */
  const [revision, setRevision] = useState(0);
  const [filters, setFilters] = useState<Partial<Record<DiffReviewScope, FileFilter>>>({});
  const listScroll = { turn: useRef(0), all: useRef(0), worktree: useRef(0) };
  const filesSequence = useRef(0);
  const checkpointsSequence = useRef(0);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  const notify = useCallback((message: string) => (onToast ? onToast(message) : setNotice(message)), [onToast]);

  useEffect(() => {
    if (initialPath) setView({ kind: 'file', path: initialPath, at: 'first' });
  }, [initialPath]);

  const loadFiles = useCallback(async () => {
    const id = ++filesSequence.current;
    try {
      const next = await remoteRpc.acpGetWorktreeDiff(sessionId, hostId);
      if (filesSequence.current !== id) return;
      setChanges(next);
      setError(null);
    } catch (failure) {
      if (filesSequence.current === id) setError(errorText(failure));
    }
  }, [sessionId, hostId, errorText]);

  const loadCheckpoints = useCallback(async () => {
    const id = ++checkpointsSequence.current;
    try {
      const next = await remoteRpc.acpListCheckpoints(sessionId, hostId);
      if (checkpointsSequence.current !== id) return;
      setCheckpoints(next);
      setCheckpointsError(null);
    } catch (failure) {
      if (checkpointsSequence.current === id) setCheckpointsError(errorText(failure));
    }
  }, [sessionId, hostId, errorText]);

  const refresh = useCallback(() => Promise.all([loadFiles(), loadCheckpoints()]), [loadFiles, loadCheckpoints]);
  useEffect(() => { void refresh(); }, [refresh, refreshToken]);

  const rewind = useRewind({
    sessionId, hostId, caps, notify,
    onChanged: async () => {
      setRevision((value) => value + 1);
      await refresh();
      if (alive.current) await onRewindComplete?.();
    },
    onOutdated: () => {
      setRevision((value) => value + 1);
      void refresh();
    },
  });
  const git = useGitDelivery({
    sessionId, hostId, caps, notify,
    active: view.kind === 'git',
    refreshToken,
    onFilesChanged: () => void loadFiles(),
    onCommitted: () => (alive.current ? onRewindComplete?.() : undefined),
    onHandoff: (prompt) => { if (alive.current) onInsertReviewDraft?.(prompt); },
  });

  useBackHandler(
    BACK_PRIORITY.SESSION_SUBVIEW,
    !embedded || view.kind !== 'list',
    () => {
      if (view.kind === 'list') onBack();
      else setView({ kind: 'list' });
      return true;
    },
    { swipeBack: !embedded, id: `changes-${view.kind}` },
  );

  const turn = useMemo(() => {
    const found = scope === 'turn' && changes ? filesOfLastTurn(changes.files, checkpoints) : null;
    // A shortened list may lack files of this turn: nothing found there does not mean that they are committed.
    return found?.recorded && !found.files.length && changes?.truncated ? null : found;
  }, [scope, changes, checkpoints]);
  const files = turn?.files ?? changes?.files ?? [];
  const paths = files.map((file) => file.path);
  const counts = useMemo(() => countCommentsByPath(comments, directory), [comments, directory]);
  const stalePaths = useMemo(
    () => new Set(comments.filter((item) => item.stale).map((item) => normalizeReviewPath(item.path, directory))),
    [comments, directory],
  );
  const sendable = useMemo(() => commentsToSend(comments), [comments]);
  const filter = filters[scope] ?? { query: '', noted: false };
  const words = searchWords(filter.query.replaceAll('\\', '/'));
  const noteCount = (path: string) => {
    const key = normalizeReviewPath(path, directory);
    return { total: counts.get(key) ?? 0, stale: stalePaths.has(key), unsaved: hasUnsavedNote(commentKey, path) };
  };
  const noted = (path: string) => {
    const { total, unsaved } = noteCount(path);
    return total > 0 || unsaved;
  };
  const visible = files.filter(file => (!filter.noted || noted(file.path)) && matchesWords(
    words, file.path.replaceAll('\\', '/'), file.oldPath?.replaceAll('\\', '/'),
  ));

  const insertNotes = () => {
    const markdown = formatDiffReviewComments(sendable, directory);
    if (!markdown.trim()) return;
    const store = composerDraft(hostKey, sessionId);
    const text = store.read().text;
    // Notes that are already in the draft are replaced. Two review sections could not be sent.
    const earlier = draftReviewNotes(commentKey, text, directory);
    const prior = earlier?.length ? formatDiffReviewComments(earlier, directory).trimEnd() : undefined;
    const merged = mergeReviewDraft(text, markdown, 'review', prior);
    if (merged === null) {
      notify(t('diff.mergeConflict'));
      return;
    }
    if (!prior && onInsertReviewDraft) onInsertReviewDraft(markdown);
    else {
      store.setDraftText(merged);
      if (!embedded) onBack();
    }
    notify(t('diff.inDraft'));
  };
  const notes = {
    sendable: sendable.length,
    stale: comments.filter((item) => item.stale).length,
    insert: insertNotes,
  };

  const scopeSelect = (
    <Select
      label={t('changes.scope')}
      value={scope}
      options={DIFF_REVIEW_SCOPES.map((value) => ({ value, label: t(SCOPE_LABELS[value]) }))}
      onChange={setScope}
      testId="changes-scope"
    />
  );
  const expand = embedded && onToggleExpandWide && (
    <IconButton
      label={expandedWide ? t('layout.collapseDiff') : t('layout.expandDiff')}
      onClick={onToggleExpandWide}
      testId="changes-expand-wide-btn"
    >
      <IconPanelRight size={20} />
    </IconButton>
  );
  const menu = (own: MenuAction[], reload: () => void) => (
    <>
      {expand}
      <MoreMenu
        testId="changes-more"
        groups={[{
          actions: [
            ...own,
            ...(onOpenFiles ? [{ id: 'files', label: t('files.browse'), onSelect: onOpenFiles }] : []),
            { id: 'checkpoints', label: t('changes.checkpoints'), onSelect: () => setCheckpointsOpen(true) },
            { id: 'refresh', label: t('common.refresh'), onSelect: reload },
          ],
        }]}
      />
    </>
  );

  const renderView = () => {
    if (view.kind === 'git') return <GitPage git={git} caps={caps} embedded={embedded} headerActions={expand} onBack={() => setView({ kind: 'list' })} />;
    if (view.kind === 'file') {
      const labels = disambiguateDiffPaths(paths.includes(view.path) ? paths : [...paths, view.path]);
      const entry = files.find(file => file.path === view.path);
      return (
        <DiffPage
          key={view.path}
          sessionId={sessionId}
          hostId={hostId}
          path={view.path}
          title={labels.get(view.path)?.basename ?? view.path}
          note={fileNote(view.path, entry?.status ?? '', entry?.oldPath ? [entry.oldPath] : [])}
          paths={visible.map(file => file.path)}
          startAt={view.at}
          scope={scope}
          scopeSelect={scopeSelect}
          onScope={setScope}
          wrap={wrap}
          directory={directory}
          commentKey={commentKey}
          comments={comments}
          refreshToken={refreshToken + revision}
          notes={notes}
          rewind={rewind}
          notice={notice}
          headerActions={menu(
            [{ id: 'wrap', label: wrap ? t('changes.wrapOff') : t('changes.wrapOn'), onSelect: () => setWrap(!wrap) }],
            () => {
              setRevision((value) => value + 1);
              void refresh();
            },
          )}
          onOpenFile={(path, at) => setView({ kind: 'file', path, at })}
          onBack={() => setView({ kind: 'list' })}
        />
      );
    }
    return (
      <FileListPage
        key={scope}
        changes={changes}
        files={visible}
        total={files.length}
        hasNotes={paths.some(noted)}
        filter={filter}
        onFilter={value => setFilters(current => ({ ...current, [scope]: value }))}
        narrowed={turn !== null}
        turnUnknown={scope === 'turn' && !turn && Boolean(checkpoints || checkpointsError)}
        turnSettled={Boolean(turn?.recorded && !turn.files.length)}
        error={error}
        scopeSelect={scopeSelect}
        noteCount={noteCount}
        unsavedElsewhere={changes || error ? unsavedNotePaths(commentKey).filter((path) => !paths.includes(path)) : []}
        notes={notes}
        rewind={rewind}
        notice={notice}
        headerActions={menu([], () => void refresh())}
        scrollTop={listScroll[scope]}
        onRefresh={refresh}
        onOpen={(path) => setView({ kind: 'file', path, at: 'first' })}
        onGit={() => setView({ kind: 'git' })}
        onBack={onBack}
      />
    );
  };

  return (
    <div className={styles.root}>
      {renderView()}
      <CheckpointSheet
        open={checkpointsOpen}
        onClose={() => setCheckpointsOpen(false)}
        checkpoints={checkpoints}
        error={checkpointsError}
        onRetry={() => void loadCheckpoints()}
        rewind={rewind}
        locked={caps.isReadOnly ? t('changes.readOnly') : t('changes.offline')}
      />
      <RewindSheet rewind={rewind} />
    </div>
  );
}
