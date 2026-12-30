import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { GuideDialog } from '../../components/GuideDialog';
import { Icon } from '../../components/Icon';
import { MatchedText, matchesWords, searchWords } from '../../components/MatchedText';
import { Button, SearchField, StatePanel } from '../../components/ui';
import { formatFailure } from '../../lib/feedback';
import { native } from '../../lib/native';
import { displayPath } from '../../lib/paths';
import { saveShortcutHint } from '../../lib/shortcut';
import { useToastContext } from '../../lib/toast';
import { localSources, repositoryRows, type RepositoryRow } from './worktreeRows';
import { WorktreePager } from './WorktreePager';
import styles from './WorktreeSettings.module.css';

const PAGE_SIZE = 8;
type Field = 'prepare' | 'base';
type Read = { value: string; failed: boolean };
type Values = Record<Field, Read>;
type Draft = { item: RepositoryRow; field: Field; original: string; text: string };

async function readValues(path: string): Promise<Values> {
  const [prepare, base] = await Promise.allSettled([native.worktreePrepare(path), native.worktreeDefaultBase(path)]);
  const field = (result: PromiseSettledResult<string | null>): Read => result.status === 'rejected'
    ? { value: '', failed: true }
    : { value: typeof result.value === 'string' ? result.value : '', failed: false };
  return { prepare: field(prepare), base: field(base) };
}

function searchLabels(item: RepositoryRow, values?: Values) {
  return [item.name, item.path, ...item.labels, values?.prepare.value, values?.base.value].join('\n').replace(/\\/g, '/');
}

export function WorktreeRepositories() {
  const { t } = useTranslation();
  const toast = useToastContext();
  const [items, setItems] = useState<RepositoryRow[] | null>(null);
  const [values, setValues] = useState<Map<string, Values>>(() => new Map());
  const [readError, setReadError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(0);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const heading = useRef<HTMLDivElement>(null);
  const generation = useRef(0);

  useEffect(() => {
    const epoch = ++generation.current;
    const current = () => generation.current === epoch;
    async function load() {
      setReadError(false);
      setItems(null);
      setValues(new Map());
      const [projects, workspaces] = await Promise.allSettled([native.listProjects(), native.listBusinessWorkspaces()]);
      if (!current()) return;
      const sources = localSources(
        projects.status === 'fulfilled' && Array.isArray(projects.value) ? projects.value : [],
        workspaces.status === 'fulfilled' && Array.isArray(workspaces.value) ? workspaces.value : [],
      );
      const paths = [...new Set(sources.map(source => source.path))];
      const roots = paths.length ? await native.resolveGitRoots(paths) : {};
      if (!current()) return;
      setReadError(projects.status === 'rejected' || workspaces.status === 'rejected' || !roots);
      const rows = repositoryRows(sources, roots ?? {});
      setItems(rows);
      // Limit concurrent filesystem/IPC work. The first rows are usable while
      // later repositories load, and a closed page schedules no more reads.
      let next = 0;
      async function readNext() {
        while (current() && next < rows.length) {
          const item = rows[next++];
          const result = await readValues(item.path);
          if (current()) setValues(old => new Map(old).set(item.id, result));
        }
      }
      await Promise.all(Array.from({ length: Math.min(3, rows.length) }, readNext));
    }
    void load().catch(() => { if (current()) { setReadError(true); setItems([]); } });
    return () => { generation.current++; };
  }, [attempt]);

  async function retry(item: RepositoryRow) {
    const epoch = generation.current;
    setValues(old => { const pending = new Map(old); pending.delete(item.id); return pending; });
    const result = await readValues(item.path);
    if (generation.current === epoch) setValues(old => new Map(old).set(item.id, result));
  }

  async function save() {
    if (!draft || busy || draft.original === draft.text) return;
    const { item, field, text } = draft;
    setBusy(true);
    setError('');
    try {
      const value = field === 'prepare'
        ? (await native.saveWorktreePrepare(item.path, text)).command
        : (await native.saveWorktreeDefaultBase(item.path, text)).reference;
      setValues(old => {
        const next = new Map(old);
        const existing = old.get(item.id);
        if (existing) next.set(item.id, { ...existing, [field]: { value, failed: false } });
        return next;
      });
      const message = field === 'prepare'
        ? value ? 'settings.worktrees.prepareSaved' : 'settings.worktrees.prepareCleared'
        : value ? 'settings.worktrees.baseSaved' : 'settings.worktrees.baseCleared';
      toast?.showNotice(t(message, { name: item.name, reference: value }));
      setDraft(null);
    } catch (failure) {
      setError(formatFailure(failure, t(field === 'prepare' ? 'settings.terminal.worktreePrepareFailed' : 'settings.worktrees.baseSaveFailed'), t('sessions.failureHint')));
    } finally { setBusy(false); }
  }

  const words = useMemo(() => searchWords(query.replace(/\\/g, '/')), [query]);
  const shown = useMemo(() => (items ?? []).filter(item => !words.length || matchesWords(words, searchLabels(item, values.get(item.id)))), [items, values, words]);
  const pages = Math.ceil(shown.length / PAGE_SIZE);
  const index = Math.max(0, Math.min(pages - 1, page));
  const rows = shown.slice(index * PAGE_SIZE, (index + 1) * PAGE_SIZE);
  const pending = items && values.size < items.length;
  function filter(next: string) { setPage(0); setQuery(next); }
  function paginate(next: number) {
    setPage(next);
    heading.current?.parentElement?.scrollIntoView({ block: 'start' });
  }
  function fieldButton(item: RepositoryRow, field: Field) {
    const result = values.get(item.id)?.[field];
    const name = t(field === 'prepare' ? 'settings.worktrees.prepareLabel' : 'settings.worktrees.baseLabel');
    const action = t(field === 'prepare' ? 'settings.worktrees.prepareEdit' : 'settings.worktrees.baseEdit', { name: item.name });
    const empty = t(field === 'prepare' ? 'settings.worktrees.prepareNone' : 'settings.worktrees.baseNone');
    const value = result?.value ?? '';
    const label = !result ? t('settings.worktrees.loadingShort') : result.failed ? t('settings.worktrees.retryRead') : value || empty;
    return <button type="button" className={styles.field} data-field={field} data-error={result?.failed || undefined}
      data-set={!!value || undefined} title={value || label} disabled={!result}
      aria-label={result?.failed ? t('settings.worktrees.retryField', { name: item.name, field: name }) : action}
      onClick={() => {
        if (result?.failed) { void retry(item); return; }
        setError('');
        setDraft({ item, field, original: value, text: value });
      }}>
      <span className={styles.fieldLabel}>{name}</span>
      <span className={styles.value}><MatchedText query={query} text={label} /></span>
      <Icon name={result?.failed ? 'refresh' : 'pencil'} size={13} />
    </button>;
  }

  const command = draft?.field === 'prepare';
  const editLabel = t(command ? 'settings.worktrees.prepareInput' : 'settings.worktrees.baseInput', { name: draft?.item.name });
  const input = {
    autoFocus: true, 'aria-label': editLabel, value: draft?.text ?? '', disabled: busy, spellCheck: false, autoComplete: 'off',
    onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => { if (draft) setDraft({ ...draft, text: event.target.value }); setError(''); },
  };
  return <section className="settings-group" id="settings-worktree-prepare" aria-labelledby="worktree-prepare-title">
    <div className={'setting-intro ' + styles.introRow} ref={heading} data-solid-sticky="">
      <h2 id="worktree-prepare-title">{t('settings.worktrees.prepareTitle')}{!!items?.length && <em className={styles.count}>{query ? shown.length + ' / ' : ''}{items.length}</em>}</h2>
      {((items?.length ?? 0) >= 6 || query) && <SearchField className={styles.search} size="sm" type="search" pageSearch value={query} placeholder={t('settings.worktrees.prepareFilter')} label={t('settings.worktrees.prepareFilter')} onChange={filter} />}
      <WorktreePager index={index} pages={pages} onChange={paginate} />
    </div>
    {readError && <StatePanel layout="inline" state="error" title={t('settings.worktrees.projectsFailed')} action={<Button size="sm" onClick={() => { filter(''); setAttempt(v => v + 1); }}>{t('settings.worktrees.retryRead')}</Button>} />}
    {!items || !rows.length && pending ? <StatePanel layout="inline" state="loading" title={t('settings.worktrees.loading')} />
      : !items.length ? !readError && <StatePanel layout="inline" state="empty" icon="folder" title={t('settings.worktrees.prepareEmpty')} />
      : !rows.length ? <StatePanel layout="inline" state="no-results" title={t('settings.worktrees.prepareNoMatch', { query: query.trim() })} action={<Button size="sm" variant="ghost" onClick={() => filter('')}>{t('common.search.clear')}</Button>} />
      : <>
        <p className={styles.explanation}>{t('settings.worktrees.prepareDescription')}</p>
        <ul className={styles.list} aria-label={t('settings.worktrees.prepareTitle')}>{rows.map(item => {
          const alias = words.length && !matchesWords(words, item.name, item.shortPath, values.get(item.id)?.prepare.value, values.get(item.id)?.base.value)
            ? item.labels.find(label => words.some(word => label.toLowerCase().replace(/\\/g, '/').includes(word))) : undefined;
          return <li key={item.id} className={styles.repo} data-repository="">
            <div className={styles.repoName}>
              <Icon name="folder" size={16} />
              <span className={styles.rowMain}>
                <strong title={item.name}><MatchedText text={item.name} query={query} /></strong>
                <small title={displayPath(item.path)}><MatchedText text={alias || item.shortPath} query={query} /></small>
              </span>
            </div>
            {fieldButton(item, 'prepare')}
            {fieldButton(item, 'base')}
          </li>;
        })}</ul>
      </>}
    <GuideDialog open={!!draft} closeDisabled={busy} onClose={() => setDraft(null)}
      title={t(command ? 'settings.worktrees.prepareLabel' : 'settings.worktrees.baseLabel')}
      footer={draft && <>
        <Button variant="ghost" size="sm" disabled={busy || !draft.text} onClick={() => setDraft({ ...draft, text: '' })}>{t('settings.worktrees.clearField')}</Button>
        <span className="dialog-footer-gap" />
        <Button variant="ghost" disabled={busy} onClick={() => setDraft(null)}>{t('settings.worktrees.cancel')}</Button>
        <Button variant="primary" data-dialog-save title={saveShortcutHint()} disabled={draft.text === draft.original} loading={busy} onClick={() => void save()}>{t('settings.worktrees.save')}</Button>
      </>}>
      {draft && <div className={styles.edit}>
        <div><strong>{draft.item.name}</strong><p>{displayPath(draft.item.path)}</p></div>
        <p>{t(command ? 'settings.worktrees.commandHelp' : 'settings.worktrees.baseHelp')}</p>
        {command ? <textarea {...input} rows={4} placeholder={t('settings.terminal.worktreePreparePlaceholder')} /> :
          <input {...input} placeholder={t('settings.worktrees.basePlaceholder')} onKeyDown={event => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.keyCode !== 229 && !event.repeat) { event.preventDefault(); void save(); }
          }} />}
        {error && <p role="alert" className={styles.error}>{error}</p>}
      </div>}
    </GuideDialog>
  </section>;
}
