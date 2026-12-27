import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { native, nativeAvailable } from '../../lib/native';
import { FOCUS_REFRESH_INTERVAL, WORKSPACES_CHANGED } from '../../lib/workspaceEvents';
import { confirmAction } from '../../lib/confirm';
import { formatFailure } from '../../lib/feedback';
import { saveShortcutHint } from '../../lib/shortcut';
import { GuideDialog } from '../../components/GuideDialog';
import { SearchField } from '../../components/SearchField';
import { FilterSelect } from '../../components/FilterSelect';
import { Icon } from '../../components/Icon';
import { EmptyState } from '../../components/EmptyState';
import { StatusBanner } from '../../components/StatusBanner';
import { RowMenu } from '../../components/RowMenu';
import { Badge, Button, FilterChip, IconButton, InlineMeta, StatePanel } from '../../components/ui';
import { PromptTagInput, mergeTags } from '../prompts/PromptTagInput';
import { scopeLabel, scopeOptions } from '../prompts/promptScope';
import { LibraryDetail, LibrarySplit, useLibraryCurrent } from './LibrarySplit';
import {
  ENV_GROUPS_CHANGED,
  envScopeValue,
  isEnvGroupConflictError,
  isValidEnvKey,
  notifyEnvGroupsChanged,
  parseDotEnvText,
  parseEnvScopeValue,
} from '../../lib/envVars';
import type { BusinessWorkspace } from '../../types/workspaces';
import type {
  EnvEntryDraft,
  EnvGroupDocument,
  EnvGroupDraft,
  EnvGroupPage,
  EnvGroupSummary,
  EnvScope,
  EnvSecretStatus,
} from '../../types/envVars';
import styles from './EnvGroupLibrary.module.css';

type EditorRow = {
  uid: string;
  key: string;
  /** Original persisted key for an existing secret entry; binds storedSecret/reveal to that key. */
  originalKey: string | null;
  value: string;
  secret: boolean;
  /** True when the secret value was already stored on disk under `originalKey` and has not been modified yet. */
  storedSecret: boolean;
  secretStatus?: EnvSecretStatus;
  /** True when the user explicitly edited the value in this session. */
  touched: boolean;
  revealed: boolean;
  revealing?: boolean;
};

type EditorDraft = {
  id: string | null;
  name: string;
  description: string;
  scope: EnvScope;
  tags: string[];
  rows: EditorRow[];
  expectedVersion: number | null;
};

let rowSeq = 0;
function nextUid() {
  rowSeq += 1;
  return `env-row-${rowSeq}`;
}

function emptyRow(): EditorRow {
  return {
    uid: nextUid(),
    key: '',
    originalKey: null,
    value: '',
    secret: false,
    storedSecret: false,
    touched: true,
    revealed: false,
  };
}

function isBoundToStoredSecret(row: EditorRow): boolean {
  return row.storedSecret && row.originalKey !== null && row.key.trim() === row.originalKey;
}

function isBoundToOriginalMissingSecret(row: EditorRow): boolean {
  return row.secretStatus === 'missing' && row.originalKey !== null && row.key.trim() === row.originalKey;
}

function isRowBlank(row: EditorRow): boolean {
  return row.key.trim() === '' && row.value === '' && !row.secret && !row.storedSecret && !row.originalKey;
}

function fromDocument(doc: EnvGroupDocument): EditorDraft {
  return {
    id: doc.id,
    name: doc.name,
    description: doc.description,
    scope: doc.scope,
    tags: [...doc.tags],
    rows: doc.entries.length > 0
      ? doc.entries.map((entry) => ({
          uid: nextUid(),
          key: entry.key,
          originalKey: entry.secret ? entry.key : null,
          value: entry.secret ? '' : (entry.value ?? ''),
          secret: entry.secret,
          storedSecret: entry.secret && entry.secretStatus === 'available',
          secretStatus: entry.secretStatus,
          touched: !entry.secret,
          revealed: false,
        }))
      : [emptyRow()],
    expectedVersion: doc.version,
  };
}

function snapshotDraft(draft: EditorDraft, pendingTag: string): string {
  return JSON.stringify({
    id: draft.id,
    name: draft.name,
    description: draft.description,
    scope: draft.scope,
    tags: mergeTags(draft.tags, pendingTag),
    rows: draft.rows.map((row) => ({
      key: row.key,
      // Revealing an untouched stored secret populates row.value for viewing only and must not dirty the draft.
      value: isBoundToStoredSecret(row) && !row.touched ? '' : row.value,
      secret: row.secret,
      touched: row.touched,
    })),
  });
}

export function EnvGroupLibrary({
  remoteTargetId = 'local',
  active,
  createSignal,
  discardSignal,
  onDirtyChange,
  onCountChange,
}: {
  remoteTargetId?: string;
  active: boolean;
  createSignal: number;
  discardSignal: number;
  onDirtyChange: (dirty: boolean) => void;
  onCountChange: (count: number) => void;
}) {
  const { t, i18n } = useTranslation();
  const [search, setSearch] = useState('');
  const [scopeFilter, setScopeFilter] = useState('*');
  const [tagFilter, setTagFilter] = useState('');
  const [mode, setMode] = useState<'all' | 'favorites' | 'recent'>('all');
  const [page, setPage] = useState<EnvGroupPage>({ items: [], total: 0, nextOffset: null, tags: [] });
  const [loading, setLoading] = useState(nativeAvailable);
  const [loaded, setLoaded] = useState(false);
  const [listError, setListError] = useState('');
  const [workspaces, setWorkspaces] = useState<BusinessWorkspace[]>([]);
  const [detailDoc, setDetailDoc] = useState<EnvGroupDocument | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState('');
  const [draft, setDraft] = useState<EditorDraft | null>(null);
  const [tagText, setTagText] = useState('');
  const [savedSnapshot, setSavedSnapshot] = useState('');
  const [busy, setBusy] = useState(false);
  const [dialogError, setDialogError] = useState('');
  const [dialogConflict, setDialogConflict] = useState(false);
  const [dialogNotice, setDialogNotice] = useState('');
  const [pageNotice, setPageNotice] = useState('');
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasteText, setPasteText] = useState('');

  const mounted = useRef(true);
  const queryGeneration = useRef(0);
  const detailGeneration = useRef(0);
  const seenCreate = useRef(createSignal);
  const seenDiscard = useRef(discardSignal);

  const filtering = !!search.trim() || scopeFilter !== '*' || !!tagFilter || mode !== 'all';
  const dirty = !!draft && snapshotDraft(draft, tagText) !== savedSnapshot;

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    onDirtyChange(dirty);
  }, [dirty, onDirtyChange]);

  const loadList = useCallback(async () => {
    if (!nativeAvailable) return;
    const generation = ++queryGeneration.current;
    setLoading(true);
    setListError('');
    try {
      const next = await native.queryEnvGroups({
        search: search.trim(),
        scopeFilter: scopeFilter === '*' ? null : parseEnvScopeValue(scopeFilter),
        tags: tagFilter ? [tagFilter] : [],
        includeOtherScopes: true,
        favoritesOnly: mode === 'favorites',
        recentOnly: mode === 'recent',
        offset: 0,
        limit: 100,
      });
      if (!mounted.current || generation !== queryGeneration.current) return;
      setPage(next);
      setLoaded(true);
      if (!filtering) onCountChange(next.total);
    } catch (error) {
      if (!mounted.current || generation !== queryGeneration.current) return;
      setListError(formatFailure(error, t('library.env.readFailed'), t('library.env.retry')));
    } finally {
      if (mounted.current && generation === queryGeneration.current) setLoading(false);
    }
  }, [search, scopeFilter, tagFilter, mode, filtering, onCountChange, t]);

  useEffect(() => {
    if (!active) return;
    const timer = setTimeout(() => { void loadList(); }, search ? 140 : 0);
    return () => clearTimeout(timer);
  }, [active, loadList, search]);

  useEffect(() => {
    if (!active) return;
    const onChanged = () => { void loadList(); };
    window.addEventListener(ENV_GROUPS_CHANGED, onChanged);
    return () => window.removeEventListener(ENV_GROUPS_CHANGED, onChanged);
  }, [active, loadList]);

  useEffect(() => {
    if (!active || !nativeAvailable) return;
    let live = true;
    let loadedAt = 0;
    const reload = () => {
      loadedAt = Date.now();
      void native.listBusinessWorkspaces()
        .then((rows) => { if (live) setWorkspaces(Array.isArray(rows) ? rows : []); })
        .catch(() => {});
    };
    const onFocus = () => { if (Date.now() - loadedAt >= FOCUS_REFRESH_INTERVAL) reload(); };
    reload();
    window.addEventListener(WORKSPACES_CHANGED, reload);
    window.addEventListener('focus', onFocus);
    return () => {
      live = false;
      window.removeEventListener(WORKSPACES_CHANGED, reload);
      window.removeEventListener('focus', onFocus);
    };
  }, [active]);

  const [current, pickCurrent] = useLibraryCurrent(page.items);

  const loadDetail = useCallback(async (id: string) => {
    if (!nativeAvailable) return;
    const generation = ++detailGeneration.current;
    setDetailLoading(true);
    setDetailError('');
    try {
      const doc = await native.getEnvGroup(id);
      if (!mounted.current || generation !== detailGeneration.current) return;
      setDetailDoc(doc);
    } catch (error) {
      if (!mounted.current || generation !== detailGeneration.current) return;
      setDetailError(formatFailure(error, t('library.env.readFailed'), t('library.env.retry')));
    } finally {
      if (mounted.current && generation === detailGeneration.current) setDetailLoading(false);
    }
  }, [t]);

  useEffect(() => {
    if (!active || !current?.id) {
      setDetailDoc(null);
      setDetailError('');
      return;
    }
    void loadDetail(current.id);
  }, [active, current?.id, current?.version, loadDetail]);

  const canDiscard = useCallback(async () => {
    return !dirty || await confirmAction(t('library.env.discardConfirm'), () => mounted.current);
  }, [dirty, t]);

  const startCreate = useCallback(async () => {
    if (busy || !await canDiscard()) return;
    const next: EditorDraft = {
      id: null,
      name: '',
      description: '',
      scope: scopeFilter === '*' ? { kind: 'global' } : parseEnvScopeValue(scopeFilter),
      tags: [],
      rows: [emptyRow()],
      expectedVersion: null,
    };
    setDraft(next);
    setTagText('');
    setSavedSnapshot(snapshotDraft(next, ''));
    setDialogError('');
    setDialogConflict(false);
    setDialogNotice('');
    setPasteOpen(false);
    setPasteText('');
  }, [busy, canDiscard, scopeFilter]);

  const startEdit = useCallback(async (summary: EnvGroupSummary) => {
    if (busy || !await canDiscard()) return;
    setBusy(true);
    setDialogError('');
    setDialogConflict(false);
    setDialogNotice('');
    try {
      const doc = await native.getEnvGroup(summary.id);
      if (!mounted.current) return;
      const next = fromDocument(doc);
      setDraft(next);
      setTagText('');
      setSavedSnapshot(snapshotDraft(next, ''));
      setPasteOpen(false);
      setPasteText('');
    } catch (error) {
      if (mounted.current) setListError(formatFailure(error, t('library.env.readFailed'), t('library.env.retry')));
    } finally {
      if (mounted.current) setBusy(false);
    }
  }, [busy, canDiscard, t]);

  useEffect(() => {
    if (createSignal === seenCreate.current) return;
    seenCreate.current = createSignal;
    if (active) void startCreate();
  }, [createSignal, active, startCreate]);

  useEffect(() => {
    if (discardSignal === seenDiscard.current) return;
    seenDiscard.current = discardSignal;
    setDraft(null);
    setTagText('');
    setSavedSnapshot('');
    setDialogError('');
    setDialogConflict(false);
    setDialogNotice('');
    setPasteOpen(false);
  }, [discardSignal]);

  const validateAndBuildDraft = (currentDraft: EditorDraft): { payload?: EnvGroupDraft; error?: string } => {
    const finalTags = mergeTags(currentDraft.tags, tagText);
    const nonEmptyRows = currentDraft.rows.filter(
      (row) => row.key.trim() !== '' || row.value !== '' || isBoundToStoredSecret(row),
    );
    const seenKeys = new Set<string>();
    const entries: EnvEntryDraft[] = [];

    for (const row of nonEmptyRows) {
      const key = row.key.trim();
      if (!key) return { error: t('library.env.emptyKeyError') };
      if (!isValidEnvKey(key)) return { error: t('library.env.invalidKeyError', { key }) };
      if (seenKeys.has(key)) return { error: t('library.env.duplicateKeyError', { key }) };
      seenKeys.add(key);

      if (row.secret) {
        if (isBoundToStoredSecret(row) && !row.touched) {
          entries.push({ key, secret: true, value: null });
        } else if (!row.value) {
          if (isBoundToOriginalMissingSecret(row) && !row.touched) {
            entries.push({ key, secret: true, value: null });
          } else {
            return { error: t('library.env.missingSecretValueError', { key }) };
          }
        } else {
          entries.push({ key, secret: true, value: row.value });
        }
      } else {
        entries.push({ key, secret: false, value: row.value });
      }
    }

    return {
      payload: {
        id: currentDraft.id,
        name: currentDraft.name.trim(),
        description: currentDraft.description.trim(),
        scope: currentDraft.scope,
        tags: finalTags,
        entries,
        expectedVersion: currentDraft.expectedVersion,
      },
    };
  };

  async function saveDraft() {
    if (!draft || busy) return;
    const { payload, error } = validateAndBuildDraft(draft);
    if (error || !payload) {
      setDialogError(error ?? t('library.env.saveFailed'));
      return;
    }
    setBusy(true);
    setDialogError('');
    setDialogConflict(false);
    setDialogNotice('');
    try {
      const saved = await native.saveEnvGroup(payload);
      if (!mounted.current) return;
      setDetailDoc(saved);
      setDraft(null);
      setTagText('');
      setSavedSnapshot('');
      setPageNotice(t('library.env.saved'));
      notifyEnvGroupsChanged();
      await loadList();
      pickCurrent(saved.id);
    } catch (err) {
      if (!mounted.current) return;
      const conflict = isEnvGroupConflictError(err);
      setDialogConflict(conflict);
      setDialogError(conflict ? t('library.env.conflictHint') : formatFailure(err, t('library.env.saveFailed'), ''));
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  async function reloadDraftFromDisk() {
    if (!draft?.id || busy) return;
    setBusy(true);
    setDialogError('');
    setDialogConflict(false);
    try {
      const fresh = await native.getEnvGroup(draft.id);
      if (!mounted.current) return;
      const next = fromDocument(fresh);
      setDraft(next);
      setTagText('');
      setSavedSnapshot(snapshotDraft(next, ''));
      setDetailDoc(fresh);
    } catch (err) {
      if (mounted.current) setDialogError(formatFailure(err, t('library.env.readFailed'), t('library.env.retry')));
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  async function deleteGroup(id: string, name: string, version: number | null) {
    if (busy) return;
    const ok = await confirmAction(
      t('library.env.confirmDelete', { name }),
      () => mounted.current,
      { title: t('library.env.deleteTitle'), confirmLabel: t('library.env.deleteAction'), destructive: true },
    );
    if (!ok) return;
    setBusy(true);
    setDialogError('');
    try {
      await native.deleteEnvGroup(id, version);
      if (!mounted.current) return;
      if (draft?.id === id) {
        setDraft(null);
        setTagText('');
        setSavedSnapshot('');
      }
      if (detailDoc?.id === id) setDetailDoc(null);
      setPageNotice(t('library.env.deleted'));
      notifyEnvGroupsChanged();
      await loadList();
    } catch (err) {
      if (!mounted.current) return;
      const msg = formatFailure(err, t('library.page.deleteFailed'), t('library.page.deleteFailedNext'));
      if (draft?.id === id) setDialogError(msg);
      else setListError(msg);
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  async function toggleFavorite(summary: EnvGroupSummary) {
    try {
      await native.recordEnvGroupUsage(summary.id, { favorite: !summary.favorite });
      if (!mounted.current) return;
      setPage((prev) => ({
        ...prev,
        items: prev.items.map((item) => item.id === summary.id ? { ...item, favorite: !summary.favorite } : item),
      }));
      notifyEnvGroupsChanged();
    } catch (err) {
      if (mounted.current) setListError(formatFailure(err, t('library.env.saveFailed'), ''));
    }
  }

  async function toggleRevealRow(row: EditorRow) {
    if (!draft) return;
    if (row.revealed) {
      setDraft((prev) => prev ? {
        ...prev,
        rows: prev.rows.map((item) => item.uid === row.uid
          ? { ...item, revealed: false, value: isBoundToStoredSecret(item) && !item.touched ? '' : item.value }
          : item),
      } : prev);
      return;
    }
    // If stored on disk under its original key and untouched, fetch plaintext on demand from CredentialStore via IPC.
    if (draft.id && isBoundToStoredSecret(row) && !row.touched && row.originalKey) {
      const revealKey = row.originalKey;
      setDraft((prev) => prev ? {
        ...prev,
        rows: prev.rows.map((item) => item.uid === row.uid ? { ...item, revealing: true } : item),
      } : prev);
      try {
        const revealedValue = await native.revealEnvGroupSecret(draft.id, revealKey);
        if (!mounted.current) return;
        setDraft((prev) => prev ? {
          ...prev,
          rows: prev.rows.map((item) => item.uid === row.uid
            ? { ...item, value: revealedValue, revealed: true, revealing: false }
            : item),
        } : prev);
      } catch (err) {
        if (!mounted.current) return;
        setDialogError(formatFailure(err, t('library.env.revealFailed'), ''));
        setDraft((prev) => prev ? {
          ...prev,
          rows: prev.rows.map((item) => item.uid === row.uid ? { ...item, revealing: false } : item),
        } : prev);
      }
      return;
    }
    setDraft((prev) => prev ? {
      ...prev,
      rows: prev.rows.map((item) => item.uid === row.uid ? { ...item, revealed: true } : item),
    } : prev);
  }

  function applyDotEnvPaste() {
    if (!draft) return;
    const parsed = parseDotEnvText(pasteText);
    if (parsed.entries.length === 0) {
      setDialogError(parsed.errors.length > 0
        ? t('library.env.pasteErrors', { count: parsed.errors.length })
        : t('library.env.pasteEmpty'));
      return;
    }
    setDraft((prev) => {
      if (!prev) return prev;
      const nextRows = prev.rows.filter((row) => row.key.trim() !== '' || row.value !== '' || isBoundToStoredSecret(row));
      const indexByKey = new Map<string, number>();
      nextRows.forEach((row, index) => {
        if (row.key.trim()) indexByKey.set(row.key.trim(), index);
      });
      for (const entry of parsed.entries) {
        const existingIndex = indexByKey.get(entry.key);
        if (existingIndex !== undefined) {
          const existing = nextRows[existingIndex];
          nextRows[existingIndex] = {
            ...existing,
            value: entry.value,
            touched: true,
          };
        } else {
          indexByKey.set(entry.key, nextRows.length);
          nextRows.push({
            uid: nextUid(),
            key: entry.key,
            originalKey: null,
            value: entry.value,
            secret: false,
            storedSecret: false,
            touched: true,
            revealed: false,
          });
        }
      }
      return { ...prev, rows: nextRows.length > 0 ? nextRows : [emptyRow()] };
    });
    setPasteOpen(false);
    setPasteText('');
    setDialogError(parsed.errors.length > 0 ? t('library.env.pasteErrors', { count: parsed.errors.length }) : '');
    setDialogNotice(t('library.env.pasteApplied', { count: parsed.entries.length }));
  }

  const options = useMemo(() => scopeOptions(workspaces, t), [workspaces, t]);
  const tagOptions = useMemo(
    () => [...new Set([...(page.tags ?? []), ...(tagFilter ? [tagFilter] : [])])].sort(),
    [page.tags, tagFilter],
  );

  function clearFilters() {
    setSearch('');
    setScopeFilter('*');
    setTagFilter('');
    setMode('all');
  }

  function listState() {
    if (loading && !loaded) return <StatePanel state="loading" rows={6} twoLine />;
    if (!loaded && listError) {
      return (
        <EmptyState
          state="error"
          title={t('library.env.loadFailedTitle')}
          detail={listError}
          action={<Button icon={<Icon name="refresh" size={14} />} onClick={() => void loadList()}>{t('library.env.retry')}</Button>}
        />
      );
    }
    if (page.items.length === 0 && !filtering) {
      return (
        <EmptyState
          icon="sliders"
          title={t('library.env.emptyTitle')}
          detail={t('library.env.emptyDetail')}
          action={<Button icon={<Icon name="plus" size={14} />} onClick={() => void startCreate()}>{t('library.env.newGroup')}</Button>}
        />
      );
    }
    if (page.items.length === 0) {
      return (
        <StatePanel
          state="no-results"
          title={t('library.env.noResults')}
          action={<Button onClick={clearFilters}>{t('library.env.clearFilters')}</Button>}
        />
      );
    }
    return null;
  }

  const formatDate = (seconds: number) => {
    if (!seconds) return '';
    return new Date(seconds * 1000).toLocaleString(i18n.language === 'en' ? 'en-US' : 'zh-CN', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  };

  function rowMenu(summary: EnvGroupSummary, inList = false) {
    return (
      <RowMenu label={t('tools.workspace.moreActions')}>
        {inList && (
          <button type="button" role="menuitem" onClick={() => void startEdit(summary)}>
            <Icon name="pencil" size={14} />
            <span>{t('tools.workspace.edit')}</span>
          </button>
        )}
        <button type="button" role="menuitem" onClick={() => void toggleFavorite(summary)}>
          <Icon name="star" size={14} />
          <span>{t(summary.favorite ? 'library.env.favoriteRemove' : 'library.env.favoriteAdd')}</span>
        </button>
        <button
          type="button"
          role="menuitem"
          data-danger="true"
          disabled={busy}
          onClick={() => void deleteGroup(summary.id, summary.name, summary.version)}
        >
          <Icon name="trash" size={14} />
          <span>{t('tools.agents.delete')}</span>
        </button>
      </RowMenu>
    );
  }

  const activeDoc = detailDoc && current && detailDoc.id === current.id ? detailDoc : null;
  const hasMissingSecrets = (activeDoc?.entries.some((entry) => entry.secret && entry.secretStatus === 'missing'))
    || (current ? current.missingSecretCount > 0 : false);
  const hasUnreadableSecrets = activeDoc?.entries.some((entry) => entry.secret && entry.secretStatus === 'unreadable') ?? false;

  return (
    <div className={styles.library} data-env-library>
      {remoteTargetId !== 'local' && (
        <StatusBanner tone="warning">{t('library.env.remoteNotice')}</StatusBanner>
      )}
      {pageNotice && (
        <StatusBanner tone="success">{pageNotice}</StatusBanner>
      )}
      {loaded && listError && (
        <StatusBanner
          tone="warning"
          action={<Button size="sm" onClick={() => void loadList()}>{t('library.env.retry')}</Button>}
        >
          {listError}
        </StatusBanner>
      )}

      <LibrarySplit
        label={t('library.env.listAria')}
        busy={loading}
        currentId={current?.id ?? null}
        onPick={pickCurrent}
        onEdit={(id) => {
          const match = page.items.find((item) => item.id === id);
          if (match) void startEdit(match);
        }}
        state={active ? listState() : undefined}
        tools={
          <>
            <div className={styles.toolbar}>
              <SearchField
                className={styles.toolbarSearch}
                label={t('library.env.searchLabel')}
                value={search}
                onChange={setSearch}
                placeholder={t('library.env.searchPlaceholder')}
              />
              <IconButton
                size="sm"
                className={styles.modeToggle}
                aria-pressed={mode === 'favorites'}
                aria-label={t('library.env.favoritesMode')}
                title={t('library.env.favoritesMode')}
                icon={<Icon name="star" size={14} />}
                onClick={() => setMode((prev) => prev === 'favorites' ? 'all' : 'favorites')}
              />
              <IconButton
                size="sm"
                className={styles.modeToggle}
                aria-pressed={mode === 'recent'}
                aria-label={t('library.env.recentMode')}
                title={t('library.env.recentMode')}
                icon={<Icon name="clock" size={14} />}
                onClick={() => setMode((prev) => prev === 'recent' ? 'all' : 'recent')}
              />
            </div>
            <div className={styles.toolbarPicks}>
              <FilterSelect
                label={t('library.env.scopeFilter')}
                value={scopeFilter}
                triggerDetail={false}
                options={[{ value: '*', label: t('prompts.allScopes') }, ...options]}
                searchLabel={t('home.launcher.searchLabel')}
                onChange={setScopeFilter}
              />
              <FilterSelect
                label={t('library.env.tagFilter')}
                value={tagFilter}
                options={[
                  { value: '', label: t('library.env.allTags') },
                  ...tagOptions.map((tag) => ({ value: tag, label: tag })),
                ]}
                searchLabel={t('library.page.searchTags')}
                onChange={setTagFilter}
              />
            </div>
            {filtering && page.items.length > 0 && (
              <div className={styles.resultBar}>
                {mode !== 'all' && (
                  <FilterChip size="sm" active onClick={() => setMode('all')}>
                    <span>{t(mode === 'favorites' ? 'library.env.favoritesMode' : 'library.env.recentMode')}</span>
                    <Icon name="close" size={12} />
                  </FilterChip>
                )}
                {tagFilter && (
                  <FilterChip size="sm" active onClick={() => setTagFilter('')}>
                    <span>#{tagFilter}</span>
                    <Icon name="close" size={12} />
                  </FilterChip>
                )}
                <Button variant="ghost" size="sm" onClick={clearFilters}>
                  {t('library.env.clearFilters')}
                </Button>
              </div>
            )}
          </>
        }
        rows={active ? page.items.map((item) => ({
          id: item.id,
          title: item.name,
          leading: <Icon name={item.secretCount > 0 ? 'lock' : 'sliders'} size={16} />,
          meta: (
            <InlineMeta
              items={[
                { content: scopeLabel(item.scope, workspaces, t), keep: item.scope.kind === 'global', shrink: item.scope.kind !== 'global' },
                { content: t('library.env.entryCount', { count: item.entryCount }), keep: true },
                item.secretCount > 0 && { content: t('library.env.secretCount', { count: item.secretCount }), keep: true },
                item.missingSecretCount > 0 && { content: t('library.env.missingSecretBadge', { count: item.missingSecretCount }), keep: true },
              ]}
            />
          ),
          actions: (
            <>
              <IconButton
                size="sm"
                className={styles.favorite}
                aria-pressed={item.favorite}
                aria-label={t(item.favorite ? 'library.env.favoriteRemove' : 'library.env.favoriteAdd')}
                icon={<Icon name="star" size={14} />}
                onClick={(event) => {
                  event.stopPropagation();
                  void toggleFavorite(item);
                }}
              />
              {rowMenu(item, true)}
            </>
          ),
          data: { 'data-env-group-id': item.id },
        })) : []}
      >
        {current && (
          <LibraryDetail
            key={current.id}
            title={current.name}
            actions={
              <>
                <IconButton
                  size="sm"
                  className={styles.favorite}
                  aria-pressed={current.favorite}
                  aria-label={t(current.favorite ? 'library.env.favoriteRemove' : 'library.env.favoriteAdd')}
                  icon={<Icon name="star" size={14} />}
                  onClick={() => void toggleFavorite(current)}
                />
                <Button
                  size="sm"
                  icon={<Icon name="pencil" size={14} />}
                  onClick={() => void startEdit(current)}
                >
                  {t('tools.workspace.edit')}
                </Button>
                {rowMenu(current)}
              </>
            }
            meta={
              <InlineMeta
                items={[
                  { content: scopeLabel(current.scope, workspaces, t), keep: true },
                  ...current.tags.map((tag) => ({ content: `#${tag}`, keep: tag.length <= 24 })),
                  current.updatedAt ? { content: formatDate(current.updatedAt), keep: true } : null,
                ]}
              />
            }
          >
            <div className={styles.detailBody} data-env-detail={current.id}>
              {current.description && <p className={styles.description}>{current.description}</p>}
              {hasMissingSecrets && (
                <p className={styles.warning} role="status">{t('library.env.missingSecretHint')}</p>
              )}
              {hasUnreadableSecrets && (
                <p className={styles.error} role="alert">{t('library.env.unreadableSecretHint')}</p>
              )}
              {detailError && (
                <p className={styles.error} role="alert">{detailError}</p>
              )}
              {detailLoading && !activeDoc ? (
                <StatePanel state="loading" rows={3} />
              ) : activeDoc && activeDoc.entries.length > 0 ? (
                <div className={styles.varTable} role="list" aria-label={t('library.env.detailVariables')}>
                  {activeDoc.entries.map((entry) => (
                    <div key={entry.key} className={styles.varRow} role="listitem" data-env-entry={entry.key}>
                      <span className={styles.varKey} title={entry.key}>{entry.key}</span>
                      {entry.secret ? (
                        <span className={styles.varValMasked} data-secret-masked="true">
                          {t('library.env.maskedValue')}
                        </span>
                      ) : (
                        <span className={styles.varVal} title={entry.value ?? ''}>
                          {entry.value ?? ''}
                        </span>
                      )}
                      {entry.secret ? (
                        <Badge
                          tone={entry.secretStatus === 'available' ? 'success' : entry.secretStatus === 'missing' ? 'warning' : 'danger'}
                        >
                          {t(
                            entry.secretStatus === 'available'
                              ? 'library.env.statusAvailable'
                              : entry.secretStatus === 'missing'
                                ? 'library.env.statusMissing'
                                : 'library.env.statusUnreadable',
                          )}
                        </Badge>
                      ) : (
                        <Badge tone="neutral">{t('library.env.plainLabel')}</Badge>
                      )}
                    </div>
                  ))}
                </div>
              ) : (
                <p className={styles.emptyEntries}>{t('library.env.emptyEntries')}</p>
              )}
            </div>
          </LibraryDetail>
        )}
      </LibrarySplit>

      <GuideDialog
        wide
        open={!!draft}
        closeDisabled={busy}
        title={draft?.id ? t('library.env.editTitle') : t('library.env.newTitle')}
        hint={t('library.env.editorHint')}
        onClose={() => {
          void (async () => {
            if (await canDiscard()) {
              setDraft(null);
              setTagText('');
              setSavedSnapshot('');
              setDialogError('');
              setDialogConflict(false);
              setDialogNotice('');
              setPasteOpen(false);
            }
          })();
        }}
      >
        {draft && (
          <div
            className={styles.form}
            aria-busy={busy}
            onKeyDown={(event) => {
              if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
                event.preventDefault();
                if (!busy && draft.name.trim()) void saveDraft();
              }
            }}
          >
            {dialogError && (
              <div className={styles.error} role="alert">
                <span>{dialogError}</span>
                {dialogConflict && draft.id && (
                  <Button size="sm" onClick={() => void reloadDraftFromDisk()}>
                    {t('library.env.retry')}
                  </Button>
                )}
              </div>
            )}
            {dialogNotice && <div className={styles.notice} role="status">{dialogNotice}</div>}

            <label>
              <span>{t('library.env.nameLabel')}</span>
              <input
                autoFocus={!draft.id}
                disabled={busy}
                value={draft.name}
                placeholder={t('library.env.namePlaceholder')}
                onChange={(event) => setDraft({ ...draft, name: event.target.value })}
              />
            </label>

            <label>
              <span>{t('library.env.descriptionLabel')}</span>
              <input
                disabled={busy}
                value={draft.description}
                placeholder={t('library.env.descriptionPlaceholder')}
                onChange={(event) => setDraft({ ...draft, description: event.target.value })}
              />
            </label>

            <div className={styles.scopeRow}>
              <label>
                <span>{t('library.env.scopeLabel')}</span>
                <FilterSelect
                  disabled={busy}
                  label={t('library.env.scopeLabel')}
                  value={envScopeValue(draft.scope)}
                  options={options}
                  searchLabel={t('home.launcher.searchLabel')}
                  onChange={(value) => setDraft({ ...draft, scope: parseEnvScopeValue(value) })}
                />
              </label>
              <div className={styles.field}>
                <span>{t('library.env.tagsLabel')}</span>
                <PromptTagInput
                  tags={draft.tags}
                  inputValue={tagText}
                  onTagsChange={(tags) => setDraft({ ...draft, tags })}
                  onInputChange={setTagText}
                  suggestions={page.tags}
                  ariaLabel={t('library.env.tagsLabel')}
                  placeholder={t('library.env.tagPlaceholder')}
                  disabled={busy}
                />
              </div>
            </div>

            <section className={styles.entriesSection}>
              <div className={styles.entriesHead}>
                <span className={styles.entriesTitle}>
                  {t('library.env.variablesTitle')}
                  <span className={styles.entriesCount}>
                    {t('library.env.variablesCount', { count: draft.rows.filter((row) => row.key.trim()).length })}
                  </span>
                </span>
                <div className={styles.entriesActions}>
                  <Button
                    size="sm"
                    variant="ghost"
                    icon={<Icon name="clipboard" size={14} />}
                    disabled={busy}
                    onClick={() => setPasteOpen((prev) => !prev)}
                  >
                    {t('library.env.pasteDotEnv')}
                  </Button>
                  <Button
                    size="sm"
                    icon={<Icon name="plus" size={14} />}
                    disabled={busy}
                    onClick={() => setDraft({ ...draft, rows: [...draft.rows, emptyRow()] })}
                  >
                    {t('library.env.addRow')}
                  </Button>
                </div>
              </div>

              {pasteOpen && (
                <div className={styles.pasteBox} data-dotenv-paste-box>
                  <div className={styles.pasteHead}>
                    <strong>{t('library.env.pasteDialogTitle')}</strong>
                    <IconButton
                      size="sm"
                      aria-label={t('common.dialog.cancel')}
                      icon={<Icon name="close" size={14} />}
                      onClick={() => setPasteOpen(false)}
                    />
                  </div>
                  <p className={styles.pasteHint}>{t('library.env.pasteDialogHint')}</p>
                  <textarea
                    aria-label={t('library.env.pasteDialogTitle')}
                    value={pasteText}
                    placeholder={t('library.env.pastePlaceholder')}
                    onChange={(event) => setPasteText(event.target.value)}
                  />
                  <div className={styles.pasteActions}>
                    <Button size="sm" variant="ghost" onClick={() => setPasteOpen(false)}>
                      {t('common.dialog.cancel')}
                    </Button>
                    <Button size="sm" onClick={applyDotEnvPaste} disabled={!pasteText.trim()}>
                      {t('library.env.pasteApply')}
                    </Button>
                  </div>
                </div>
              )}

              <div className={styles.entryList}>
                {draft.rows.map((row) => {
                  const boundStored = isBoundToStoredSecret(row);
                  const boundMissing = isBoundToOriginalMissingSecret(row);
                  const placeholder = row.secret
                    ? (boundStored && !row.touched
                        ? t('library.env.secretValueKeepPlaceholder')
                        : boundMissing
                          ? t('library.env.secretValueMissingPlaceholder')
                          : t('library.env.valuePlaceholder'))
                    : t('library.env.valuePlaceholder');
                  return (
                    <div key={row.uid} className={styles.entryEditorRow} data-env-editor-row>
                      <input
                        data-mono="true"
                        aria-label={t('library.env.keyPlaceholder')}
                        disabled={busy}
                        value={row.key}
                        placeholder={t('library.env.keyPlaceholder')}
                        autoComplete="off"
                        spellCheck={false}
                        onChange={(event) => {
                          const nextKey = event.target.value;
                          setDraft((prev) => prev ? {
                            ...prev,
                            rows: prev.rows.map((item) => item.uid === row.uid ? { ...item, key: nextKey } : item),
                          } : prev);
                        }}
                      />
                      <div className={styles.valueInputWrap}>
                        <input
                          data-mono="true"
                          aria-label={t('library.env.valuePlaceholder')}
                          type={row.secret && !row.revealed ? 'password' : 'text'}
                          disabled={busy || row.revealing}
                          value={row.value}
                          placeholder={placeholder}
                          autoComplete="new-password"
                          spellCheck={false}
                          onChange={(event) => {
                            const nextVal = event.target.value;
                            setDraft((prev) => prev ? {
                              ...prev,
                              rows: prev.rows.map((item) => item.uid === row.uid
                                ? { ...item, value: nextVal, touched: true }
                                : item),
                            } : prev);
                          }}
                        />
                        {row.secret && (
                          <button
                            type="button"
                            className={styles.valueToggle}
                            aria-pressed={row.revealed}
                            aria-label={t(row.revealed ? 'library.env.hideSecret' : 'library.env.revealSecret')}
                            title={t(row.revealed ? 'library.env.hideSecret' : 'library.env.revealSecret')}
                            disabled={busy || row.revealing}
                            onClick={() => void toggleRevealRow(row)}
                          >
                            <Icon name={row.revealed ? 'eyeOff' : 'eye'} size={14} />
                          </button>
                        )}
                      </div>
                      <label className={styles.secretCheck}>
                        <input
                          type="checkbox"
                          checked={row.secret}
                          disabled={busy}
                          aria-label={t('library.env.secretToggleAria', { key: row.key || t('library.env.keyPlaceholder') })}
                          onChange={(event) => {
                            const checked = event.target.checked;
                            setDraft((prev) => prev ? {
                              ...prev,
                              rows: prev.rows.map((item) => item.uid === row.uid
                                ? {
                                    ...item,
                                    secret: checked,
                                    revealed: false,
                                    touched: true,
                                    storedSecret: checked ? item.storedSecret : false,
                                    originalKey: checked ? item.originalKey : null,
                                  }
                                : item),
                            } : prev);
                          }}
                        />
                        <span>{t('library.env.secretToggle')}</span>
                      </label>
                      <IconButton
                        size="sm"
                        aria-label={t('library.env.removeRow')}
                        disabled={busy || (draft.rows.length <= 1 && isRowBlank(row))}
                        icon={<Icon name="trash" size={14} />}
                        onClick={() => {
                          setDraft((prev) => {
                            if (!prev) return prev;
                            const remaining = prev.rows.filter((item) => item.uid !== row.uid);
                            return { ...prev, rows: remaining.length > 0 ? remaining : [emptyRow()] };
                          });
                        }}
                      />
                    </div>
                  );
                })}
              </div>
            </section>

            <div className="dialog-footer">
              <span className="dialog-footer-gap" />
              {draft.id && (
                <Button
                  variant="ghost"
                  className={styles.danger}
                  disabled={busy}
                  onClick={() => void deleteGroup(draft.id!, draft.name, draft.expectedVersion)}
                >
                  {t('library.env.deleteAction')}
                </Button>
              )}
              <Button
                variant="primary"
                data-dialog-save
                title={saveShortcutHint()}
                disabled={busy || !draft.name.trim()}
                onClick={() => void saveDraft()}
              >
                {t('home.launcher.save')}
              </Button>
            </div>
          </div>
        )}
      </GuideDialog>
    </div>
  );
}
