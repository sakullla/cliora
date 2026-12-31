import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { native } from '../../lib/native';
import { FOCUS_REFRESH_INTERVAL, WORKSPACES_CHANGED } from '../../lib/workspaceEvents';
import { useRemoteIdentity } from '../../lib/remoteReads';
import { confirmAction } from '../../lib/confirm';
import { extractRemoteAgentFailure, formatFailure } from '../../lib/feedback';
import { RemoteAgentRecovery, RemoteRevalidatingNotice } from '../remote/RemoteAgentRecovery';
import { writeClipboard } from '../../lib/clipboard';
import { GuideDialog } from '../../components/GuideDialog';
import { SearchField } from '../../components/SearchField';
import { FilterSelect } from '../../components/FilterSelect';
import { Icon } from '../../components/Icon';
import { Badge, Button, FilterChip, IconButton, InlineMeta, StatePanel } from '../../components/ui';
import { saveShortcutHint } from '../../lib/shortcut';
import { EmptyState } from '../../components/EmptyState';
import { StatusBanner } from '../../components/StatusBanner';
import { RowMenu } from '../../components/RowMenu';
import type { BusinessWorkspace } from '../../types/workspaces';
import type { LibraryItem } from '../../types/library';
import type { PromptBatch, PromptBatchResultItem, PromptContext, PromptDocument, PromptDraft, PromptSummary, PromptPage } from '../../types/prompts';
import { PromptCodeEditor } from './PromptCodeEditor';
import { PromptImportDialog } from './PromptImportDialog';
import { PromptSecrets, findReference, insertReferenceAt, removeReference } from './PromptSecrets';
import type { BodySelection } from './PromptSecrets';
import { MatchedText } from '../../components/MatchedText';
import { maskPlainSecrets } from './plainSecrets';
import { PromptDetailText } from './PromptDetailText';
import { PromptTemplateDialog } from './PromptTemplateDialog';
import { hasPromptTemplateVariables, parsePromptTemplateVariables } from './promptTemplate';
import { PromptTagInput, mergeTags } from './PromptTagInput';
import { reveal } from '../../lib/reveal';
import { parseScope, scopeLabel, scopeOptions, scopeValue } from './promptScope';
import { notifyPromptsChanged, promptContextKey, usePromptQuery } from './usePromptQuery';
import { useLibraryEditor } from '../library/useLibraryEditor';
import { LibraryDetail, LibrarySplit, useLibraryCurrent } from '../library/LibrarySplit';
import styles from './Prompts.module.css';

const tagsOf = (value: string) => value.split(/[,，、]/).map(item => item.trim()).filter(Boolean);
const fromDocument = (doc: PromptDocument): PromptDraft => ({ id: doc.id, title: doc.title, body: doc.body, scope: doc.scope, tags: doc.tags, expectedVersion: doc.version });
export function PromptLibrary({ context, active, createSignal, discardSignal, spotlight, onDirtyChange, onCountChange, onRetryCounts, onLaunch }: { context: PromptContext; active: boolean; createSignal: number; discardSignal: number; spotlight?: { id: string; token: number } | null; onDirtyChange: (dirty: boolean) => void; onCountChange: (count: number) => void; onRetryCounts: () => void; onLaunch: (item: LibraryItem) => void }) {
  const { t, i18n } = useTranslation();
  const [search, setSearch] = useState('');
  const [scopeFilter, setScopeFilter] = useState('*');
  const [tagFilter, setTagFilter] = useState('');
  const [mode, setMode] = useState('all');
  const [offset, setOffset] = useState(0);
  const [workspaces, setWorkspaces] = useState<BusinessWorkspace[]>([]);
  const [scopeError, setScopeError] = useState('');
  const [selected, setSelected] = useState<Record<string, PromptSummary>>({});
  const [draft, setDraft] = useState<PromptDraft | null>(null);
  const editor = useLibraryEditor(draft?.title);
  // The body caret survives a click into the secret panel so a reference lands where the writer stopped.
  const bodyRef = useRef<HTMLTextAreaElement | null>(null);
  const bodyCaret = useRef<BodySelection | null>(null);
  // WebKit resets a textarea's scroll when React replaces its value, so a reference inserted or
  // removed from the panel would throw the reader back to the top of the body.
  const bodyScroll = useRef<number | null>(null);
  function keepBodyScroll() { if (bodyRef.current) bodyScroll.current = bodyRef.current.scrollTop; }
  useLayoutEffect(() => {
    const node = bodyRef.current; const top = bodyScroll.current;
    bodyScroll.current = null;
    if (node && top !== null && node.scrollTop !== top) node.scrollTop = top;
  }, [draft?.body]);
  const [tagText, setTagText] = useState('');
  const [savedText, setSavedText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [actionAgentError, setActionAgentError] = useState<unknown>(null);
  const [notice, setNotice] = useState('');
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [editorNotice, setEditorNotice] = useState('');
  const [savedReadError, setSavedReadError] = useState('');
  const [lastSaved, setLastSaved] = useState<{ source: string; document: PromptDocument; before: PromptPage } | null>(null);
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const editorNoticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [templateLaunch, setTemplateLaunch] = useState<LibraryItem | null>(null);
  const [assignOpen, setAssignOpen] = useState(false);
  const [assignScope, setAssignScope] = useState('global');
  const [assignTags, setAssignTags] = useState('');
  const [changeTags, setChangeTags] = useState(false);
  const [assignment, setAssignment] = useState<PromptBatch | null>(null);
  const [assignResults, setAssignResults] = useState<Record<string, PromptBatchResultItem>>({});
  const remoteIdentity = useRemoteIdentity(context.targetId ?? 'local');
  const source = `${promptContextKey(context)}:${remoteIdentity}`;
  const latest = useRef(source); latest.current = source;
  const origin = useRef(source);
  const assignOrigin = useRef(source);
  const mounted = useRef(true);
  const documentRead = useRef(0);
  const seenCreate = useRef(createSignal);
  const seenDiscard = useRef(discardSignal);
  const seenSpotlight = useRef<number | null>(null);
  const searchQuery = { search, scopeFilter: scopeFilter === '*' ? null : parseScope(scopeFilter), tags: tagsOf(tagFilter), includeOtherScopes: true, favoritesOnly: mode === 'favorites', recentOnly: mode === 'recent', offset, limit: 40 };
  const query = usePromptQuery(context, searchQuery, active, source, { keepPrevious: true });
  const all = usePromptQuery(context, { includeOtherScopes: true, limit: 1 }, active, source);
  const dirty = !!draft && JSON.stringify({ ...draft, tags: mergeTags(draft.tags, tagText) }) !== savedText;
  const options = scopeOptions(workspaces, t);
  const filtering = !!search.trim() || scopeFilter !== '*' || !!tagFilter || mode !== 'all';
  const tagOptions = [...new Set([...(query.page.tags ?? []), ...(tagFilter ? [tagFilter] : [])])].sort();
  function refresh() { setActionAgentError(null); setError(''); query.reload(); all.reload(); onRetryCounts(); }
  function clearFilters() { setSearch(''); setScopeFilter('*'); setTagFilter(''); setMode('all'); setOffset(0); }
  useEffect(() => { onDirtyChange(dirty || importOpen || assignOpen); }, [dirty, importOpen, assignOpen, onDirtyChange]);
  useEffect(() => { if (query.loaded && !query.error && !filtering) onCountChange(query.page.total); else if (all.loaded && !all.error) onCountChange(all.page.total); }, [query.loaded, query.error, query.page.total, filtering, all.loaded, all.error, all.page.total, onCountChange]);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; documentRead.current++; if (noticeTimer.current) clearTimeout(noticeTimer.current); if (editorNoticeTimer.current) clearTimeout(editorNoticeTimer.current); }; }, []);
  useEffect(() => {
    setTemplateLaunch(null); setSelected({}); setOffset(0); documentRead.current++; setNotice(''); setEditorNotice(''); setActionAgentError(null);
    return () => { documentRead.current++; };
  }, [source]);
  // Scope choices follow project edits: a change announced inside Cliora, returning to the
  // window (Twiglane edits the same shared projects) and coming back to this page all list again.
  useEffect(() => {
    if (!active) return;
    let live = true;
    let generation = 0;
    let loadedAt = 0;
    const reload = () => {
      const request = ++generation;
      loadedAt = Date.now();
      void native.listBusinessWorkspaces().then(rows => { if (live && request === generation) { setWorkspaces(Array.isArray(rows) ? rows : []); setScopeError(''); } }).catch(() => { if (live && request === generation) setScopeError(t('prompts.loadScopes')); });
    };
    const focused = () => { if (Date.now() - loadedAt >= FOCUS_REFRESH_INTERVAL) reload(); };
    reload();
    window.addEventListener(WORKSPACES_CHANGED, reload);
    window.addEventListener('focus', focused);
    return () => { live = false; generation++; window.removeEventListener(WORKSPACES_CHANGED, reload); window.removeEventListener('focus', focused); };
  }, [source, active, t]);
  useEffect(() => { if (createSignal === seenCreate.current) return; seenCreate.current = createSignal; if (active) void create(); }, [createSignal, active]);
  useEffect(() => { if (discardSignal === seenDiscard.current) return; seenDiscard.current = discardSignal; setDraft(null); setImportOpen(false); setAssignOpen(false); setError(''); setActionAgentError(null); documentRead.current++; }, [discardSignal]);
  useEffect(() => { if (!active || !spotlight || seenSpotlight.current === spotlight.token) return; seenSpotlight.current = spotlight.token; void edit(spotlight.id, null); }, [active, spotlight?.id, spotlight?.token]);
  useEffect(() => {
    if (lastSaved && query.loaded && !query.loading && !query.error && query.page !== lastSaved.before) { setLastSaved(null); setSavedReadError(''); }
  }, [lastSaved, query.loaded, query.loading, query.error, query.page]);
  function announce(text: string, editor = false) {
    const timer = editor ? editorNoticeTimer : noticeTimer;
    if (timer.current) clearTimeout(timer.current);
    const setter = editor ? setEditorNotice : setNotice;
    if (editor && text) setError('');
    setter(text);
    timer.current = text ? setTimeout(() => { timer.current = null; if (mounted.current) setter(''); }, 4000) : null;
  }
  const showError = (value: unknown) => {
    setEditorNotice('');
    setError(formatFailure(value, t('prompts.readFailed'), t('prompts.retry')));
    setActionAgentError(extractRemoteAgentFailure(value) ? value : null);
  };
  async function canDiscard() { return !dirty || await confirmAction(t('prompts.discard'), () => mounted.current); }
  // Stable so React only calls it when the field mounts or unmounts.
  const bindBody = useCallback((node: HTMLTextAreaElement | null) => {
    // A new editor starts without a caret; references append until the writer clicks into it.
    if (node !== bodyRef.current) bodyCaret.current = null;
    bodyRef.current = node;
  }, []);
  function rememberCaret(event: { currentTarget: HTMLTextAreaElement }) {
    const { selectionStart, selectionEnd } = event.currentTarget;
    bodyCaret.current = { start: selectionStart, end: selectionEnd };
  }
  function insertIntoBody(reference: string, atCaret?: boolean) {
    keepBodyScroll();
    setDraft(current => {
      if (!current) return current;
      const next = insertReferenceAt(current.body, reference, atCaret ? bodyCaret.current : null);
      // The next insert continues after this one instead of jumping back.
      if (atCaret && bodyCaret.current) bodyCaret.current = { start: next.end, end: next.end };
      return next.body === current.body ? current : { ...current, body: next.body };
    });
  }
  /** Select one reference in the body and scroll it to the middle of the field. */
  function locateInBody(id: string) {
    const node = bodyRef.current;
    const range = node && findReference(node.value, id);
    if (!node || !range) return;
    const full = node.value;
    node.value = full.slice(0, range.end);
    const offset = node.scrollHeight;
    node.value = full;
    node.scrollTop = Math.max(0, offset - node.clientHeight / 2);
    node.focus({ preventScroll: true });
    node.setSelectionRange(range.start, range.end);
    bodyCaret.current = { ...range };
    reveal(node);
  }
  async function create() {
    if (busy || !await canDiscard()) return;
    const next: PromptDraft = { id: null, title: '', body: '', scope: scopeFilter !== '*' && !scopeFilter.startsWith('unresolved:') ? parseScope(scopeFilter) : { kind: 'global' }, tags: [], expectedVersion: null };
    origin.current = source; setDraft(next); setTagText(''); setSavedText(JSON.stringify(next)); setError(''); setActionAgentError(null); announce(''); announce('', true);
  }
  async function edit(id: string, version: number | null) {
    if (busy || !await canDiscard()) return;
    const request = ++documentRead.current; const identity = source; setBusy(true); setError(''); setActionAgentError(null); announce(''); announce('', true);
    try { const known = lastSaved?.source === identity && lastSaved.document.id === id && (version === null || version === lastSaved.document.version) && !!(query.error || savedReadError) ? lastSaved.document : null; const value = known ?? await native.getPrompt(context, id, version); if (!mounted.current || request !== documentRead.current || latest.current !== identity) return; const next = fromDocument(value); origin.current = identity; setDraft(next); setTagText(''); setSavedText(JSON.stringify(next)); }
    catch (value) { if (mounted.current && request === documentRead.current && latest.current === identity) showError(value); }
    finally { if (mounted.current) setBusy(false); }
  }
  async function saveDraft() {
    if (!draft || busy) return;
    if (origin.current !== source) { setError(t('prompts.sourceChanged')); return; }
    const identity = source; setBusy(true); setError(''); setActionAgentError(null); announce('', true);
    const finalTags = mergeTags(draft.tags, tagText);
    let saved: PromptDocument;
    try { saved = await native.savePrompt(context, { ...draft, tags: finalTags }); }
    catch (value) {
      if (mounted.current && latest.current === identity) {
        setError(formatFailure(value, t('library.page.saveFailed'), t('library.page.saveFailedNext')));
        setActionAgentError(extractRemoteAgentFailure(value) ? value : null);
      }
      if (mounted.current) setBusy(false);
      return;
    }
    if (!mounted.current || latest.current !== identity) { if (mounted.current) setBusy(false); return; }
    const next = fromDocument(saved);
    setDraft(next); setTagText(''); setSavedText(JSON.stringify(next));
    setLastSaved({ source: identity, document: saved, before: query.page });
    const success = t(context.targetId ? 'library.page.remoteSaved' : 'library.page.saved');
    announce(success); announce(success, true); onRetryCounts();
    try {
      await native.queryPrompts(context, searchQuery, { fresh: true });
      if (mounted.current && latest.current === identity) { setSavedReadError(''); setActionAgentError(null); setDraft(null); setSavedText(''); notifyPromptsChanged(); }
    } catch (value) {
      if (mounted.current && latest.current === identity) {
        const detail = typeof value === 'object' && value && 'message' in value ? String(value.message) : t('library.page.listFailed');
        const message = `${detail.replace(/[。.!\s]+$/, '')}${i18n.language === 'en' ? '. ' : '。'}${t('library.page.savedListNext')}`;
        announce('', true);
        setSavedReadError(message); setError(message);
        if (extractRemoteAgentFailure(value)) setActionAgentError(value);
        notifyPromptsChanged();
      }
    } finally { if (mounted.current) setBusy(false); }
  }
  async function removeDraft() {
    if (!draft?.id || draft.expectedVersion === null || busy) return;
    const identity = source;
    if (!await confirmAction(t('prompts.removeConfirm', { name: draft.title }), () => mounted.current && latest.current === identity, { destructive: true, title: t('library.page.deleteTitle'), confirmLabel: t('library.page.deleteAction') })) return;
    if (latest.current !== identity) return;
    setBusy(true); setError(''); setActionAgentError(null); announce('', true);
    try {
      await native.deletePrompt(context, draft.id, draft.expectedVersion);
      if (mounted.current && latest.current === identity) {
        const deletedId = draft.id;
        setDraft(null); setSavedText(''); setTagText('');
        setSelected(previous => { const next = { ...previous }; delete next[deletedId]; return next; });
        announce(t(context.targetId ? 'library.page.remoteDeleted' : 'library.page.deleted'));
        onRetryCounts();
        notifyPromptsChanged();
      }
    } catch (value) { if (mounted.current && latest.current === identity) showError(value); }
    finally { if (mounted.current) setBusy(false); }
  }
  async function copyDraft() {
    if (!draft) return;
    const identity = source;
    const copied = await writeClipboard(draft.body);
    if (!mounted.current || latest.current !== identity) return;
    if (copied) { setError(''); announce(t('library.page.copied'), true); }
    else { announce('', true); setError(t('library.page.copyFailed')); }
  }
  async function withBody(item: PromptSummary, action: 'copy' | 'launch') {
    const identity = source; const request = ++documentRead.current; setError(''); setActionAgentError(null); setCopiedId(null);
    try {
      const value = await native.getPrompt(context, item.id, item.version);
      if (!mounted.current || latest.current !== identity || documentRead.current !== request) return;
      if (action === 'copy') { const copied = await writeClipboard(value.body); if (latest.current === identity) { if (!copied) { announce(''); setError(t('library.page.copyFailed')); return; } setCopiedId(item.id); announce(t('library.page.copied')); } }
      else {
        const launchItem: LibraryItem = { id: value.id, kind: 'prompt', title: value.title, body: value.body, category: value.tags.join(','), projectId: value.legacyProjectId, version: value.version, updatedAt: value.updatedAt };
        if (hasPromptTemplateVariables(value.body)) setTemplateLaunch(launchItem);
        else onLaunch(launchItem);
      }
    } catch (value) { if (mounted.current && latest.current === identity && documentRead.current === request) showError(value); }
  }
  async function remove(item: PromptSummary) {
    const identity = source;
    if (busy || !await confirmAction(t('prompts.removeConfirm', { name: item.title }), () => mounted.current && latest.current === identity, { destructive: true, title: t('library.page.deleteTitle'), confirmLabel: t('library.page.deleteAction') })) return;
    if (latest.current !== identity) return;
    setBusy(true); setError(''); setActionAgentError(null);
    try { await native.deletePrompt(context, item.id, item.version); if (mounted.current && latest.current === identity) { setSelected(previous => { const next = { ...previous }; delete next[item.id]; return next; }); notifyPromptsChanged(); } }
    catch (value) { if (mounted.current && latest.current === identity) showError(value); }
    finally { if (mounted.current) setBusy(false); }
  }
  async function duplicate(item: PromptSummary) {
    const identity = source; if (busy) return; setBusy(true); setError(''); setActionAgentError(null);
    try {
      const document = await native.getPrompt(context, item.id, item.version);
      if (!mounted.current || latest.current !== identity) return;
      let title = `${document.title}${t('tools.workspace.copySuffix')}`;
      let suffix = 2; while (query.page.items.some(item => item.title === title)) title = `${document.title}${t('tools.workspace.copySuffix')} ${suffix++}`;
      await native.savePrompt(context, { ...fromDocument(document), id: null, expectedVersion: null, title });
      if (mounted.current && latest.current === identity) { announce(t('library.resources.duplicated', { name: title })); notifyPromptsChanged(); }
    } catch (value) { if (mounted.current && latest.current === identity) showError(value); }
    finally { if (mounted.current) setBusy(false); }
  }
  async function favorite(item: PromptSummary) {
    const identity = source; setActionAgentError(null);
    try { await native.recordPromptUsage(context, item.id, !item.favorite, false); if (latest.current === identity) notifyPromptsChanged(); }
    catch (value) { if (latest.current === identity) showError(value); }
  }
  function beginAssignment() {
    assignOrigin.current = source; setAssignScope('global'); setAssignTags(''); setChangeTags(false); setAssignment(null); setAssignResults({}); setAssignOpen(true); setError(''); setActionAgentError(null);
  }
  async function assign() {
    if (busy || assignOrigin.current !== source) { if (assignOrigin.current !== source) setError(t('prompts.sourceChanged')); return; }
    const existing = assignment ?? { operationId: crypto.randomUUID(), items: Object.values(selected).map(item => ({ itemId: crypto.randomUUID(), action: 'reclassify' as const, draft: { id: item.id, title: item.title, body: '', tags: item.tags, scope: item.scope, expectedVersion: item.version } })) };
    const next: PromptBatch = { ...existing, items: existing.items.map(item => assignResults[item.itemId]?.status === 'saved' ? item : { ...item, draft: { ...item.draft, scope: parseScope(assignScope), tags: changeTags ? tagsOf(assignTags) : item.draft.tags } }) };
    setAssignment(next); const pending = next.items.filter(item => assignResults[item.itemId]?.status !== 'saved');
    if (!pending.length) return;
    const identity = source; setBusy(true); setError(''); setActionAgentError(null);
    try { const result = await native.applyPromptBatch(context, { ...next, items: pending }); if (latest.current !== identity) return; setAssignResults(previous => ({ ...previous, ...Object.fromEntries(result.items.map(item => [item.itemId, item])) })); if (result.items.some(item => item.error)) setError(t('prompts.errorsRemain')); notifyPromptsChanged(); }
    catch (value) { if (latest.current === identity) showError(value); }
    finally { if (mounted.current) setBusy(false); }
  }
  function filters(change: () => void) { change(); setOffset(0); }
  const selectedCount = Object.keys(selected).length;
  const known = lastSaved?.source === source && (query.error || savedReadError) ? lastSaved.document : null;
  let rows = query.page.items;
  let hasKnownSaved = false;
  if (known) {
    const previous = rows.find(item => item.id === known.id);
    const needle = search.trim().toLowerCase();
    const matches = (scopeFilter === '*' || scopeValue(known.scope) === scopeFilter) && tagsOf(tagFilter).every(tag => known.tags.includes(tag)) && (!needle || `${known.title} ${known.body} ${known.tags.join(' ')}`.toLowerCase().includes(needle)) && (mode !== 'favorites' || previous?.favorite) && (mode !== 'recent' || !!previous?.lastUsed);
    rows = rows.filter(item => item.id !== known.id);
    if (matches) { hasKnownSaved = true; rows = [{ id: known.id, title: known.title, scope: known.scope, tags: known.tags, version: known.version, updatedAt: known.updatedAt, preview: known.body.slice(0, 160) + (known.body.length > 160 ? '…' : ''), favorite: previous?.favorite ?? false, lastUsed: previous?.lastUsed ?? 0 }, ...rows]; }
  }
  const stale = query.stale || hasKnownSaved;
  const match = query.placeholder || stale ? '' : search;
  function rowSummary(item: PromptSummary) {
    const preview = maskPlainSecrets(item.preview).text;
    const tags = item.tags.map(tag => `#${tag}`).join(' ');
    const showPreview = !tags || match.trim() && preview.toLowerCase().includes(match.trim().toLowerCase());
    return <MatchedText text={showPreview ? preview : tags} query={match} literal />;
  }
  const [current, pickCurrent] = useLibraryCurrent(rows);

  const pageSelected = query.page.items.length > 0 && query.page.items.every(item => !!selected[item.id]);
  const pagePartlySelected = !pageSelected && query.page.items.some(item => !!selected[item.id]);
  const paged = offset > 0 || query.page.nextOffset !== null;
  const assignDone = !!assignment && assignment.items.every(item => assignResults[item.itemId]?.status === 'saved');
  const resultTone = { saved: 'success', skipped: 'neutral', conflict: 'warning', failed: 'danger' } as const;

  const queryAgentError = extractRemoteAgentFailure(query.rawError)
    ? query.rawError
    : extractRemoteAgentFailure(all.rawError)
      ? all.rawError
      : null;
  const pageAgentError = actionAgentError ?? queryAgentError;
  const toggleMode = (value: string) => filters(() => setMode(mode === value ? 'all' : value));
  const menuOf = (item: PromptSummary, inList = false) => <RowMenu label={t('tools.workspace.moreActions')}>
    {inList && <><button type="button" role="menuitem" disabled={busy} onClick={() => void edit(item.id, item.version)}>{t('tools.workspace.edit')}</button>
      <button type="button" role="menuitem" disabled={!item.preview} onClick={() => void withBody(item, 'launch')}>{t('prompts.launch')}</button>
      <button type="button" role="menuitem" disabled={!item.preview} onClick={() => void withBody(item, 'copy')}>{t('prompts.copy')}</button>
      <button type="button" role="menuitem" onClick={() => void favorite(item)}>{t(item.favorite ? 'prompts.unfavorite' : 'prompts.favorite')}</button></>}
    <button type="button" role="menuitem" disabled={busy} onClick={() => void duplicate(item)}>{t('library.resources.duplicate')}</button>
    <button type="button" role="menuitem" data-danger="true" disabled={busy} onClick={() => void remove(item)}>{t('prompts.remove')}</button></RowMenu>;
  const checkOf = (item: PromptSummary) => <input type="checkbox" className={styles.rowCheck} aria-label={`${t('prompts.select')} ${item.title}`} checked={!!selected[item.id]} onChange={event => setSelected(previous => { const next = { ...previous }; if (event.target.checked) next[item.id] = item; else delete next[item.id]; return next; })} />;
  const copyOf = (item: PromptSummary) => <Button size="sm" variant="ghost" aria-label={t('prompts.copy')} title={t('prompts.copy')} data-copied={copiedId === item.id || undefined} disabled={!item.preview} icon={<Icon name={copiedId === item.id ? 'check' : 'copy'} size={13} />} onClick={() => void withBody(item, 'copy')}>{t('prompts.copy')}</Button>;
  const launchOf = (item: PromptSummary) => <Button size="sm" disabled={!item.preview} icon={<Icon name="play" size={12} />} onClick={() => void withBody(item, 'launch')}>{t('prompts.launch')}</Button>;
  const favoriteOf = (item: PromptSummary) => <Button size="sm" variant="ghost" className={styles.favorite} aria-label={t(item.favorite ? 'prompts.unfavorite' : 'prompts.favorite')} title={t(item.favorite ? 'prompts.unfavorite' : 'prompts.favorite')} aria-pressed={item.favorite} icon={<Icon name="star" size={13} />} onClick={() => void favorite(item)} />;
  const pageTo = (next: number, label: string, icon: 'chevronLeft' | 'chevronRight', off: boolean) => <IconButton size="sm" variant="ghost" aria-label={label} title={label} disabled={off || query.loading} icon={<Icon name={icon} size={14} />} onClick={() => setOffset(next)} />;
  const paging = paged && !query.error && <div className={styles.pageNav}>
    <span className={styles.pageRange}><span>{offset + 1}–{offset + query.page.items.length}</span><span>{t('prompts.pageCount', { count: query.page.total })}</span></span>
    {pageTo(Math.max(0, offset - 40), t('prompts.previous'), 'chevronLeft', !offset)}{pageTo(query.page.nextOffset ?? 0, t('prompts.next'), 'chevronRight', query.page.nextOffset === null)}
  </div>;
  const editPrompt = (id: string) => { const entry = rows.find(row => row.id === id); if (entry && !busy) void edit(entry.id, entry.version); };
  const listState = !active ? undefined
    : query.loading && !rows.length ? <StatePanel state="loading" title={t('prompts.loading')} rows={6} twoLine />
      : query.error && !stale ? <EmptyState state="error" title={t('library.page.loadFailedTitle', { kind: t('prompts.title') })} detail={query.error} action={<Button onClick={refresh}>{t('prompts.retry')}</Button>} />
        : rows.length ? undefined
          : filtering ? <StatePanel state="no-results" title={t('library.page.noResults', { kind: t('prompts.title') })} action={<Button onClick={clearFilters}>{t('library.page.clearFilters')}</Button>} />
            : <EmptyState icon="library" title={t('library.page.emptyTitle', { kind: t('prompts.title') })} detail={t('library.page.emptyPrompt')} action={<><Button onClick={() => void create()}>{t('library.page.emptyCreate', { kind: t('prompts.title') })}</Button><Button variant="ghost" onClick={() => setImportOpen(true)}>{t('prompts.import')}</Button></>} />;
  const factsOf = (item: PromptSummary) => [{ content: scopeLabel(item.scope, workspaces, t), keep: true }, ...item.tags.map(tag => `#${tag}`)];
  const selectionBar = selectedCount > 0 && <div className={styles.selectionBar} role="toolbar" aria-label={t('prompts.batchAssign')}>
    <label className={styles.checkLabel} title={t('prompts.selectAll')}><input type="checkbox" aria-label={t('prompts.selectAll')} checked={pageSelected} ref={node => { if (node) node.indeterminate = pagePartlySelected; }} onChange={event => setSelected(previous => { const next = { ...previous }; for (const item of query.page.items) { if (event.target.checked) next[item.id] = item; else delete next[item.id]; } return next; })} />{t('prompts.selectAll')}</label>
    <span className={styles.count}>{t('prompts.selectedCount', { count: selectedCount })}</span>
    <Button size="sm" disabled={busy} icon={<Icon name="sliders" size={13} />} onClick={beginAssignment}>{t('prompts.batchAssign')}</Button>
    <IconButton size="sm" variant="ghost" aria-label={t('prompts.clearSelection')} title={t('prompts.clearSelection')} icon={<Icon name="close" size={14} />} onClick={() => setSelected({})} />
  </div>;
  return <div className={styles.library} data-prompt-library data-selecting={selectedCount > 0 || undefined}>
    {scopeError && <StatusBanner tone="error">{scopeError}</StatusBanner>}
    <RemoteRevalidatingNotice active={(query.revalidating || all.revalidating) && !stale} />
    {!draft && !assignOpen && (
      <RemoteAgentRecovery
        error={pageAgentError}
        onRetry={refresh}
        onDismiss={actionAgentError && !queryAgentError ? () => setActionAgentError(null) : undefined}
      />
    )}
    {error && !draft && !assignOpen && !actionAgentError && <StatusBanner tone="error">{error}</StatusBanner>}
    {stale && <StatusBanner tone="warning" action={<Button size="sm" icon={<Icon name="refresh" size={14} />} onClick={refresh}>{t('prompts.retry')}</Button>}>
      <span>{t('library.page.listStale', { kind: t('prompts.title') })}</span>
      {(hasKnownSaved && savedReadError ? savedReadError.replace(t('library.page.savedListNext'), t('library.page.listRetryNext')) : query.error) && <> <span className={styles.staleDetail}>{hasKnownSaved && savedReadError ? savedReadError.replace(t('library.page.savedListNext'), t('library.page.listRetryNext')) : query.error}</span></>}
    </StatusBanner>}
    {notice && <StatusBanner tone="success">{notice}</StatusBanner>}
    <LibrarySplit query={match} literal pending={query.placeholder} label={t('library.page.listAria', { kind: t('prompts.title') })} busy={query.loading} currentId={current?.id ?? null} onPick={pickCurrent} onEdit={editPrompt} state={listState} footer={(selectionBar || paging) && <>{selectionBar}{paging}</>}
      rows={!active || listState ? [] : rows.map(entry => ({
        id: entry.id,
        title: entry.title,
        before: checkOf(entry),
        leading: <Icon name={entry.favorite ? 'star' : 'file'} size={16} className={entry.favorite ? styles.starMark : undefined} />,
        meta: <InlineMeta items={[{ content: scopeLabel(entry.scope, workspaces, t), keep: true }, { content: rowSummary(entry), shrink: true }]} />,
        actions: menuOf(entry, true),
        data: { 'data-library-id': entry.id, 'data-source': entry.scope.kind },
      }))}
      tools={<>
        <div className={styles.toolbar}>
          <SearchField className={styles.toolbarSearch} pageSearch label={t('library.page.searchLabel')} title={t('prompts.bodySearchHint')} value={search} onChange={value => filters(() => setSearch(value))} placeholder={t('prompts.searchPlaceholder')} />
          <IconButton variant="ghost" className={styles.modeToggle} aria-pressed={mode === 'favorites'} aria-label={t('prompts.favorites')} title={t('prompts.favorites')} icon={<Icon name="star" size={16} />} onClick={() => toggleMode('favorites')} />
          <IconButton variant="ghost" className={styles.modeToggle} aria-pressed={mode === 'recent'} aria-label={t('prompts.recent')} title={t('prompts.recent')} icon={<Icon name="clock" size={16} />} onClick={() => toggleMode('recent')} />
          <RowMenu label={t('prompts.more')}>
            <button type="button" role="menuitem" disabled={busy} onClick={() => setImportOpen(true)}><Icon name="upload" size={14} /><span>{t('prompts.import')}</span></button>
            <button type="button" role="menuitem" onClick={refresh}><Icon name="refresh" size={14} /><span>{t('prompts.refresh')}</span></button>
          </RowMenu>
        </div>
        <div className={styles.toolbarPicks}>
          <FilterSelect label={t('library.page.projectFilter')} triggerDetail={false} value={scopeFilter} options={[{ value: '*', label: t('library.page.allProjects') }, ...options]} onChange={value => filters(() => setScopeFilter(value))} />
          <FilterSelect label={t('library.page.tagFilter')} value={tagFilter || '*'} options={[{ value: '*', label: t('library.page.allTags') }, ...tagOptions.map(value => ({ value, label: value }))]} onChange={value => filters(() => setTagFilter(value === '*' ? '' : value))} />
        </div>
        {(filtering || tagOptions.length > 0) && <div className={styles.resultBar} data-filtering={filtering || undefined}>
          {!tagFilter && tagOptions.slice(0, 6).map(tag => <FilterChip size="sm" key={tag} className={styles.tagChip} aria-label={t('library.page.filterByTag', { tag })} onClick={() => filters(() => setTagFilter(tag))}>#{tag}</FilterChip>)}
          {tagFilter && <FilterChip size="sm" active className={styles.tagChip} aria-label={t('library.page.activeTagChip', { tag: tagFilter })} onClick={() => filters(() => setTagFilter(''))}><span>#{tagFilter}</span><Icon name="close" size={11} /></FilterChip>}
          {filtering && rows.length > 0 && <Button variant="ghost" size="sm" className={styles.clearAll} onClick={clearFilters}>{t('library.page.clearFilters')}</Button>}
        </div>}
      </>}>
      {current && <LibraryDetail key={current.id} title={current.title}
        actions={<>{favoriteOf(current)}{copyOf(current)}<Button size="sm" disabled={busy} icon={<Icon name="pencil" size={13} />} onClick={() => void edit(current.id, current.version)}>{t('tools.workspace.edit')}</Button>{launchOf(current)}{menuOf(current)}</>}
        meta={<InlineMeta items={[...factsOf(current), !!current.updatedAt && { content: new Date(current.updatedAt * 1000).toLocaleString(i18n.language === 'en' ? 'en-US' : 'zh-CN'), keep: true }]} />}>
        <PromptDetailText query={match} context={context} source={source} id={current.id} version={current.version} preview={current.preview} known={known?.id === current.id ? known.body : undefined} />
      </LibraryDetail>}
    </LibrarySplit>
    <GuideDialog open={!!draft}
      title={t(draft?.id ? 'prompts.edit' : 'prompts.new')} wide closeDisabled={busy}
      onEscape={editor.onEscape}
      onClose={() => { void canDiscard().then(allowed => { if (allowed) { setDraft(null); setTagText(''); setError(''); setEditorNotice(''); setActionAgentError(null); documentRead.current++; } }); }}
      footer={draft && <>
          <Badge tone={dirty ? 'warning' : 'neutral'} dot={dirty}>{dirty ? t('prompts.unsaved') : t('prompts.saved')}</Badge>
          {draft.id && <Button variant="ghost" className={styles.danger} disabled={busy} icon={<Icon name="trash" size={14} />} onClick={() => void removeDraft()}>{t('prompts.remove')}</Button>}
          <span className="dialog-footer-gap" />
          <Button variant="ghost" disabled={!draft.body} icon={<Icon name="copy" size={14} />} onClick={() => void copyDraft()}>{t('prompts.copy')}</Button>
          {draft.id && (error || savedReadError || dirty) && <Button variant="ghost" disabled={busy} icon={<Icon name="refresh" size={14} />} onClick={() => void edit(draft.id!, null)}>{t('prompts.reload')}</Button>}
          <Button variant="primary" data-dialog-save title={saveShortcutHint()} loading={busy} disabled={!draft.title.trim() || draft.scope.kind === 'unresolved' || origin.current !== source} onClick={() => void saveDraft()}>{t('prompts.save')}</Button>
        </>}
    >
      {draft && <div className={`${styles.form} ${editor.frame}`} data-writing={editor.expanded || undefined}>
        {actionAgentError
          ? <RemoteAgentRecovery compact error={actionAgentError} busy={busy} onRetry={() => void saveDraft()} onDismiss={() => setActionAgentError(null)} />
          : error
            ? <p className={styles.error} role="alert">{error}</p>
            : origin.current !== source
              ? <p className={styles.error} role="alert">{t('prompts.sourceChanged')}</p>
              : editorNotice && <p className={styles.notice} role="status">{editorNotice}</p>}
        <div className={styles.editorMeta} hidden={editor.expanded}>
          <label>{t('prompts.name')}<input ref={editor.titleInput} autoFocus disabled={busy} value={draft.title} maxLength={160} onChange={event => setDraft({ ...draft, title: event.target.value })} /></label>
          <div className={styles.scopeRow}>
            <div className={styles.field}><span>{t('prompts.scope')}</span><FilterSelect disabled={busy} label={t('prompts.scope')} triggerDetail={false} value={scopeValue(draft.scope)} options={options.some(item => item.value === scopeValue(draft.scope)) ? options : [...options, { value: scopeValue(draft.scope), label: scopeLabel(draft.scope, workspaces, t) }]} onChange={value => setDraft({ ...draft, scope: parseScope(value) })} /></div>
            <div className={styles.field}>
              <span>{t('prompts.tags')}</span>
              <PromptTagInput
                tags={draft.tags}
                inputValue={tagText}
                onTagsChange={tags => setDraft({ ...draft, tags })}
                onInputChange={setTagText}
                suggestions={tagOptions}
                ariaLabel={t('library.page.addTagAria')}
                placeholder={t('prompts.tagHint')}
                disabled={busy}
              />
            </div>
          </div>
        </div>
        {draft.scope.kind === 'unresolved' && <p className={styles.warning}>{t('prompts.oldScope')}</p>}
        <div ref={editor.body} className={styles.field} data-body-editor="">
          <div className={styles.labelRow}>
            {editor.titleButton || t('prompts.body')}
            <span className={styles.hint}>
              {(() => {
                const count = parsePromptTemplateVariables(draft.body).length;
                return count > 0
                  ? `${t('prompts.template.varCount', { count })} · ${t('prompts.chars', { count: draft.body.length })}`
                  : t('prompts.chars', { count: draft.body.length });
              })()}
            </span>
            {editor.button}
          </div>
          <span className={styles.hint}>{t('prompts.template.syntaxHint')}</span>
          <PromptCodeEditor
            format="markdown"
            textareaRef={bindBody}
            ariaLabel={t('library.page.bodyEditorLabel')}
            rows={14}
            value={draft.body}
            disabled={busy}
            onSelect={rememberCaret}
            onChange={(body, event) => { rememberCaret(event); setDraft({ ...draft, body }); }}
          />
        </div>
        {/* Secret values never enter the draft: only the canonical reference text does. */}
        <div hidden={editor.expanded}>
          <PromptSecrets local={!context.targetId || context.targetId === 'local'} body={draft.body} disabled={busy} onInsert={insertIntoBody} onRemoveReference={id => { bodyCaret.current = null; keepBodyScroll(); setDraft(current => current ? { ...current, body: removeReference(current.body, id) } : current); }} onLocateReference={locateInBody} onReplacePlaceholders={pairs => { bodyCaret.current = null; keepBodyScroll(); setDraft(current => current ? { ...current, body: pairs.reduce((text, pair) => text.split(pair.text).join(pair.reference), current.body) } : current); }} />
        </div>
      </div>}
    </GuideDialog>
    {importOpen && <PromptImportDialog context={context} workspaces={workspaces} initialScope={scopeFilter === '*' ? { kind: 'global' } : parseScope(scopeFilter)} onClose={() => setImportOpen(false)} onDone={query.reload} />}
    <PromptTemplateDialog
      open={!!templateLaunch}
      title={templateLaunch?.title}
      template={templateLaunch?.body ?? ''}
      confirmLabel={t('prompts.template.confirmLaunch')}
      onCancel={() => setTemplateLaunch(null)}
      onConfirm={(rendered) => {
        if (!templateLaunch) return;
        const item = { ...templateLaunch, body: rendered };
        setTemplateLaunch(null);
        onLaunch(item);
      }}
    />
    <GuideDialog open={assignOpen} title={t('prompts.batchAssign')} hint={t('prompts.batchAssignHint')} closeDisabled={busy} onClose={() => { setAssignOpen(false); setError(''); setActionAgentError(null); }}>
      <div className={styles.form}>
        {actionAgentError
          ? <RemoteAgentRecovery compact error={actionAgentError} busy={busy} onRetry={() => void assign()} onDismiss={() => setActionAgentError(null)} />
          : error && <p className={styles.error} role="alert">{error}</p>}
        <div className={styles.field}><span>{t('prompts.scope')}</span><FilterSelect label={t('prompts.scope')} triggerDetail={false} value={assignScope} options={options} disabled={busy} onChange={setAssignScope} /></div>
        <div className={styles.field}><label className={styles.checkLabel}><input type="checkbox" checked={changeTags} onChange={event => setChangeTags(event.target.checked)} />{t('prompts.changeTags')}</label><input aria-label={t('prompts.tags')} value={assignTags} disabled={!changeTags || busy} placeholder={t('prompts.tagHint')} onChange={event => setAssignTags(event.target.value)} /></div>
        <div className={styles.assignList}>{(assignment?.items ?? Object.values(selected).map(item => ({ itemId: item.id, draft: { title: item.title } }))).map(item => { const result = assignResults[item.itemId]; return <div key={item.itemId} className={styles.assignRow}><span>{item.draft.title}</span>{result && <span role="status" className={styles.assignStatus}><Badge tone={resultTone[result.status]}>{t(`prompts.${result.status}`)}</Badge>{result.error && <small>{result.error}</small>}</span>}</div>; })}</div>
        <div className="dialog-footer">
          <span className={styles.hint}>{t('prompts.selectedCount', { count: selectedCount })}</span>
          <span className="dialog-footer-gap" />
          {assignDone ? <Button variant="primary" onClick={() => { setAssignOpen(false); setSelected({}); }}>{t('prompts.done')}</Button>
            : <Button variant="primary" loading={busy} disabled={!selectedCount || assignOrigin.current !== source} onClick={() => void assign()}>{busy ? t('prompts.applying') : assignment ? t('prompts.batchRetry') : t('prompts.apply')}</Button>}
        </div>
      </div>
    </GuideDialog>
  </div>;
}
