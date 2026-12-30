import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { native } from '../../lib/native';
import { confirmAction } from '../../lib/confirm';
import { GuideDialog } from '../../components/GuideDialog';
import { Icon, type IconName } from '../../components/Icon';
import { SearchField } from '../../components/SearchField';
import { MatchedText, matchesWords, searchWords } from '../../components/MatchedText';
import { Badge, Button } from '../../components/ui';
import { navigateChoices } from '../../lib/choiceNavigation';
import type { ConflictPreview, SyncConflict } from '../../types/portable';
import { compareText } from '../../lib/textDiff';
import { ConflictCompare } from '../../components/configuration/ConflictCompare';
import { relativeTime, useKindLabel } from './syncParts';
import styles from './ConflictCenter.module.css';

type Choice = { kind: 'local' } | { kind: 'remote'; id: string; deleted: boolean };

type PreviewState =
  | { status: 'loading' }
  | { status: 'ready'; value: ConflictPreview }
  | { status: 'error'; message: string };

const text = (error: unknown) => error && typeof error === 'object' && 'message' in error ? String(error.message) : String(error);

/** Split a one-line summary into display segments; null when it is not segmented. */
function segmentsOf(summary: string | null | undefined): string[] | null {
  const trimmed = (summary ?? '').trim();
  if (!trimmed || !trimmed.includes('·')) return null;
  return trimmed.split('·').map(part => part.trim()).filter(Boolean);
}

function SummaryBlock({ summary, deleted }: { summary: string | null | undefined; deleted?: boolean }) {
  const { t } = useTranslation();
  if (deleted) {
    return <div className={styles.summaryDeleted}><Icon name="trash" size={14} /><span>{t('settings.webdav.remoteDeletedNote')}</span></div>;
  }
  const segments = segmentsOf(summary);
  if (segments) {
    return <ul className={styles.segments}>{segments.map((segment, index) => <li key={index}>{segment}</li>)}</ul>;
  }
  if (summary?.trim()) {
    return <pre className={styles.summaryPre}>{summary}</pre>;
  }
  return <p className={styles.summaryEmpty}>{t('settings.webdav.contentMissing')}</p>;
}

// A choice is only valid for the exact local copy and incoming versions that were compared.
function conflictRevision(item: SyncConflict) {
  return JSON.stringify([item.key, item.localKey, item.localDigest, item.localPresent, item.versions]);
}

type CenterProps = {
  open: boolean;
  conflicts: SyncConflict[];
  focusKey?: string | null;
  onClose: () => void;
  onResolve: (key: string, versionId: string | null, deleted: boolean, options?: { announce?: boolean }) => Promise<boolean>;
  onBulkDone?: (count: number) => void;
};

export function ConflictCenter(props: CenterProps) {
  return props.open ? <OpenCenter {...props} /> : null;
}

function OpenCenter({ conflicts, focusKey, onClose, onResolve, onBulkDone }: CenterProps) {
  const { t, i18n } = useTranslation();
  const kindLabel = useKindLabel();
  const [selectedKey, setSelectedKey] = useState(focusKey ?? conflicts[0]?.key);
  const [choices, setChoices] = useState<Record<string, Choice>>({});
  const [previews, setPreviews] = useState<Record<string, PreviewState>>({});
  const [working, setWorking] = useState(false);
  const [error, setError] = useState('');
  const [total] = useState(conflicts.length);
  const [query, setQuery] = useState('');
  const list = useRef<HTMLUListElement>(null);
  const words = searchWords(query);
  const shown = conflicts.filter(item => matchesWords(words, item.label, kindLabel(item.key.split(':')[0])));
  const selected = shown.find(item => item.key === selectedKey) ?? (words.length ? null : shown[0] ?? null);
  const revision = selected && conflictRevision(selected);
  const preview = revision ? previews[revision] : undefined;
  const choice = revision && preview?.status === 'ready' ? choices[revision] : undefined;
  const context = useRef('');
  context.current = JSON.stringify(conflicts.map(conflictRevision));

  const loadPreview = useCallback(async (key: string, stamp: string) => {
    setPreviews(old => ({ ...old, [stamp]: { status: 'loading' } }));
    try {
      const value = await native.previewWebdavConflict(key);
      setPreviews(old => ({ ...old, [stamp]: { status: 'ready', value } }));
    } catch (reason) {
      setPreviews(old => ({ ...old, [stamp]: { status: 'error', message: text(reason) } }));
    }
  }, []);

  useEffect(() => {
    if (!working && revision && selected && !preview) void loadPreview(selected.key, revision);
  }, [working, revision, selected, preview, loadPreview]);

  useEffect(() => {
    list.current?.querySelector('[data-selected]')?.scrollIntoView({ block: 'nearest' });
  }, [selected?.key, query]);

  function select(key: string) {
    if (working) return;
    setSelectedKey(key);
    setError('');
  }

  function goTo(index: number) {
    if (!shown[index]) return;
    select(shown[index].key);
    list.current?.querySelectorAll('button')[index]?.focus();
  }

  const options = useMemo(() => {
    if (!selected) return [];
    const ready = preview?.status === 'ready' ? preview.value : null;
    // Newest first so the choice reads like a timeline; unknown times sink to the end.
    const remote = [...(ready?.versions ?? [])].sort((left, right) => (right.at ?? 0) - (left.at ?? 0));
    const newestId = remote.find(version => (version.at ?? 0) > 0)?.id;
    const list: Array<{ optionKey: string; choice: Choice; label: string; note: string; icon: IconName; summary: string | null; content: string; deleted: boolean; at?: number; isNewest?: boolean }> = [{
      optionKey: 'local',
      choice: { kind: 'local' },
      label: t('settings.webdav.localVersion'),
      note: t('settings.webdav.localVersionNote'),
      icon: 'monitor',
      summary: ready?.localSummary ?? null,
      content: ready?.localContent ?? '',
      deleted: false,
    }];
    remote.forEach((version, index) => {
      const bundle = version.id.startsWith('bundle:');
      list.push({
        optionKey: version.id,
        choice: { kind: 'remote', id: version.id, deleted: version.deleted },
        label: t(bundle ? 'settings.webdav.bundleVersion' : 'settings.webdav.remoteVersion', { index: index + 1 }),
        note: t('settings.webdav.remoteVersionId', { id: version.id.replace(/^bundle:/, '').slice(0, 8) }),
        icon: bundle ? 'archive' : 'cloud',
        summary: version.deleted ? null : version.summary,
        content: version.deleted ? '' : version.content,
        deleted: version.deleted,
        at: version.at || undefined,
        isNewest: version.id === newestId,
      });
    });
    return list;
  }, [selected, preview, t]);

  function why(conflict: SyncConflict) {
    const versions = Math.max(conflict.remoteVersions, conflict.versions.length, preview?.status === 'ready' ? preview.value.versions.length : 0);
    if (conflict.versions.some(item => item.id.startsWith('bundle:'))) {
      return { main: t('settings.webdav.whyBundle'), extra: '' };
    }
    if (!conflict.localPresent) return { main: t('settings.webdav.whyLocalDeleted', { count: versions }), extra: '' };
    if (conflict.remoteDeleted) return { main: t('settings.webdav.whyRemoteDeleted'), extra: '' };
    return {
      main: t('settings.webdav.whyBoth'),
      extra: versions > 1 ? t('settings.webdav.whyVersions', { count: versions }) : '',
    };
  }

  async function applyChoice() {
    if (!selected || !choice || working) return;
    const index = shown.indexOf(selected);
    setWorking(true);
    setError('');
    try {
      const ok = await onResolve(selected.key, choice.kind === 'remote' ? choice.id : null, choice.kind === 'remote' && choice.deleted);
      if (!ok) return;
      // Continue next to the item that was resolved, including inside search results.
      const next = shown[index + 1] ?? shown[index - 1];
      if (!next) setQuery('');
      setSelectedKey(next?.key);
    } catch (reason) {
      setError(t('settings.webdav.choiceFailed', { label: selected.label, reason: text(reason) }));
    } finally { setWorking(false); }
  }

  async function keepAllLocal() {
    if (working || words.length) return;
    const snapshot = conflicts;
    const stamp = context.current;
    if (!await confirmAction(t('settings.webdav.keepAllLocalConfirm', { count: snapshot.length }), () => context.current === stamp, {
      title: t('settings.webdav.keepAllLocalTitle'), confirmLabel: t('settings.webdav.keepAllLocal'),
    })) return;
    setWorking(true);
    setError('');
    try {
      for (const conflict of snapshot) {
        try {
          if (!await onResolve(conflict.key, null, false, { announce: false })) return;
        } catch (reason) {
          setSelectedKey(conflict.key);
          setError(t('settings.webdav.choiceFailed', { label: conflict.label, reason: text(reason) }));
          return;
        }
      }
      onBulkDone?.(snapshot.length);
      onClose();
    } finally { setWorking(false); }
  }

  const done = total > 0 && conflicts.length === 0;
  const resolvedCount = Math.max(0, total - conflicts.length);
  const confirmLabel = !choice
    ? t('settings.webdav.useSelected')
    : choice.kind === 'local'
      ? t('settings.webdav.useSelectedLocal')
      : choice.deleted
        ? t('settings.webdav.useSelectedDelete')
        : t('settings.webdav.useSelected');

  return <GuideDialog wide open title={t('settings.webdav.centerTitle')}
    hint={total > 1 ? t('settings.webdav.centerProgress', { done: resolvedCount, total }) : undefined}
    closeDisabled={working} onClose={onClose}>
    <div className={styles.center}>
      <div className={styles.panes} data-done={done || undefined}>
        {!done && <aside className={styles.rail} aria-label={t('settings.webdav.centerTitle')}>
          {total > 6 && <SearchField label={t('settings.webdav.searchConflicts')} size="sm" placeholder={t('settings.webdav.searchConflicts')}
            value={query} disabled={working} onChange={(next) => { setQuery(next); setError(''); }}
            onKeyDown={event => {
              if (!shown.length || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
              if (['Enter', 'ArrowDown', 'ArrowUp'].includes(event.key)) {
                event.preventDefault();
                goTo(event.key === 'ArrowUp' ? shown.length - 1 : 0);
              }
            }} />}
          <ul ref={list} className={styles.railList} onKeyDown={event => {
            if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.nativeEvent.isComposing) return;
            const index = shown.findIndex(item => item.key === selected?.key);
            const target = { ArrowUp: index - 1, ArrowDown: index + 1, Home: 0, End: shown.length - 1 }[event.key];
            if (target === undefined) return;
            event.preventDefault();
            goTo(Math.min(shown.length - 1, Math.max(target, 0)));
          }}>
            {shown.map((conflict) => {
              const picked = choices[conflictRevision(conflict)];
              const current = conflict === selected;
              return <li key={conflict.key}>
                <button type="button" className={styles.railItem} data-selected={current ? '' : undefined}
                  title={conflict.label} aria-current={current || undefined} disabled={working}
                  onClick={() => select(conflict.key)}>
                  <span className={styles.railIcon} aria-hidden="true"><Icon name={conflict.remoteDeleted ? 'trash' : 'copy'} size={15} /></span>
                  <span className={styles.railBody}>
                    <span className={styles.railTitle}>
                      <strong><MatchedText text={conflict.label} query={query} /></strong>
                      {picked && <span className={styles.railCheck} title={t('settings.webdav.choiceDraft')}><Icon name="check" size={12} /></span>}
                    </span>
                    <small><MatchedText text={kindLabel(conflict.key.split(':')[0])} query={query} /> · {t('settings.webdav.versionCount', { count: Math.max(conflict.remoteVersions, conflict.versions.length) })}</small>
                  </span>
                </button>
              </li>;
            })}
          </ul>
        </aside>}
        <section className={styles.detail} key={revision} aria-live="polite">
          {selected ? <>
            <header className={styles.detailHead}>
              <h3>{selected.label}</h3>
              <Badge tone="warning">{kindLabel(selected.key.split(':')[0])}</Badge>
            </header>
            {(() => {
              const reason = why(selected);
              return <div className={styles.why}><div><p>{reason.main}</p>{reason.extra && <p className={styles.whyExtra}>{reason.extra}</p>}</div></div>;
            })()}
            {(!preview || preview.status === 'loading') && <div className={styles.loading} role="status">
              <span className={styles.spin} aria-hidden="true"><Icon name="refresh" size={16} /></span>{t('settings.webdav.previewLoading')}
            </div>}
            {preview?.status === 'error' && <div className={styles.previewError} role="alert">
              <p>{t('settings.webdav.previewFailed')}</p><small>{preview.message}</small>
              <Button size="sm" disabled={working} onClick={() => void loadPreview(selected.key, conflictRevision(selected))}>{t('settings.webdav.previewRetry')}</Button>
            </div>}
            {preview?.status === 'ready' && <div className={styles.options} role="radiogroup" aria-label={t('settings.webdav.centerTitle')} onKeyDown={navigateChoices}>
              {options.map((option, optionIndex) => {
                const active = !!choice && choice.kind === option.choice.kind && (choice.kind === 'local' || option.choice.kind === 'remote' && choice.id === option.choice.id);
                // Real content diff against the local version drives both the badge and the expandable view.
                const compared = option.choice.kind === 'remote' && !option.deleted
                  ? compareText(preview.value.localContent, option.content, 'text')
                  : null;
                const changeCount = compared ? compared.removed + compared.added : 0;
                return <div key={option.optionKey} className={styles.optionWrap}>
                  <button type="button" role="radio" aria-checked={active} tabIndex={active || (!choice && optionIndex === 0) ? 0 : -1} data-selected={active ? '' : undefined}
                    data-deleted={option.deleted || undefined} className={styles.option} disabled={working}
                    onClick={() => {
                      setError('');
                      setChoices(old => ({ ...old, [conflictRevision(selected)]: option.choice }));
                    }}>
                    <span className={styles.radio} aria-hidden="true"><span className={styles.radioDot} /></span>
                    <span className={styles.optionBody}>
                      <span className={styles.optionHead}>
                        <Icon name={option.icon} size={14} />
                        <strong>{option.label}</strong>
                        <small>{option.note}</small>
                        {option.at && (() => {
                          const stamp = relativeTime(option.at, i18n.language);
                          return <span className={styles.time} title={stamp.absolute}><Icon name="clock" size={11} /><time dateTime={new Date(option.at * 1000).toISOString()}>{stamp.text}</time></span>;
                        })()}
                        {option.isNewest && <Badge tone="accent">{t('settings.webdav.versionLatest')}</Badge>}
                        {option.deleted && <Badge tone="danger">{t('settings.webdav.remoteDeletedBadge')}</Badge>}
                        {compared && (compared.same
                          ? <Badge tone="success">{t('settings.webdav.identicalToLocal')}</Badge>
                          : <Badge tone="neutral">{t('settings.webdav.differsFromLocal', { count: changeCount })}</Badge>)}
                      </span>
                      <span className={styles.summary}><SummaryBlock summary={option.summary} deleted={option.deleted} /></span>
                    </span>
                  </button>
                  {compared && !compared.same && <details className={styles.optionDiff}>
                    <summary><Icon name="columns" size={13} />{t('settings.webdav.viewDiff', { count: changeCount })}</summary>
                    <ConflictCompare
                      currentContent={preview.value.localContent}
                      nextContent={option.content}
                      format="text"
                      actions={false}
                      onUseNext={() => {}}
                      onKeepCurrent={() => {}}
                    />
                  </details>}
                </div>;
              })}
            </div>}
          </> : !done ? <div className={styles.allDone}>
            <p>{t(shown.length ? 'settings.webdav.chooseConflict' : 'settings.webdav.noConflictMatch')}</p>
            <Button onClick={() => setQuery('')}>{t('common.search.clear')}</Button>
          </div> : <div className={styles.allDone}>
            <span className={styles.doneGlyph} aria-hidden="true"><Icon name="check" size={18} /></span>
            <h3>{t('settings.webdav.centerEmptyTitle')}</h3>
            <p>{t('settings.webdav.centerEmptyHint')}</p>
          </div>}
        </section>
      </div>
      <footer className={styles.foot}>
        {error && <p role="alert" className={styles.choiceError}>{error}</p>}
        {!done && !words.length && conflicts.length > 1 && <Button variant="ghost" size="sm" disabled={working} onClick={() => void keepAllLocal()}>{t('settings.webdav.keepAllLocal')}</Button>}
        <span className={styles.footGap} />
        {done ? <Button variant="primary" data-dialog-save onClick={onClose}>{t('settings.webdav.centerClose')}</Button> : <>
          <Button disabled={working} onClick={onClose}>{t('common.dialog.cancel')}</Button>
          <Button variant="primary" disabled={!selected || !choice || working} loading={working} data-dialog-save onClick={() => void applyChoice()}>{confirmLabel}</Button>
        </>}
      </footer>
    </div>
  </GuideDialog>;
}
