import { forwardRef, memo, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react';
import { createPortal, flushSync } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { native } from '../../lib/native';
import { extractRemoteAgentFailure, formatFailure } from '../../lib/feedback';
import { RemoteAgentRecovery, RemoteRevalidatingNotice } from '../remote/RemoteAgentRecovery';
import { useRemoteIdentity } from '../../lib/remoteReads';
import { GuideDialog } from '../../components/GuideDialog';
import { Icon } from '../../components/Icon';
import { Badge, Button, Segmented } from '../../components/ui';
import { modLabel } from '../../lib/shortcut';
import { RowMenu } from '../../components/RowMenu';
import { SearchField } from '../../components/SearchField';
import { FilterSelect } from '../../components/FilterSelect';
import type { BusinessWorkspace } from '../../types/workspaces';
import type { PromptContext, PromptDocument, PromptSummary } from '../../types/prompts';
import { notifyPromptsChanged, promptContextKey, usePromptQuery } from '../prompts/usePromptQuery';
import { scopeLabel, scopeTone } from '../prompts/promptScope';
import { hasPromptTemplateVariables } from '../prompts/promptTemplate';
import { PromptTemplateDialog } from '../prompts/PromptTemplateDialog';
import styles from '../prompts/Prompts.module.css';

export type PromptPickerHandle = {
  open: () => void;
};

const EMPTY_WORKSPACES: BusinessWorkspace[] = [];

export const PromptPicker = memo(forwardRef<PromptPickerHandle, {
  context: PromptContext | null;
  sourceKey: string;
  active?: boolean;
  workspaces?: BusinessWorkspace[];
  onPick: (prompt: PromptDocument) => void;
  className?: string;
  labelClassName?: string;
  /** Keeps the bar on one line: prompts that do not fit move into a 更多 menu, search stays in view. */
  fit?: boolean;
  /** Where a `fit` bar reports failures and notices. They need more room than one line can give. */
  statusHost?: HTMLElement | null;
  /** Compact mode renders only a single trigger button (for the ACP composer toolbar). */
  compact?: boolean;
  /** Custom class for the compact trigger button so pane surfaces can apply --term-* tokens. */
  triggerClassName?: string;
  triggerLabelClassName?: string;
  triggerLabel?: string;
  triggerTitle?: string;
  disabled?: boolean;
}>(function PromptPicker({
  context,
  sourceKey,
  active = true,
  workspaces = EMPTY_WORKSPACES,
  onPick,
  className,
  labelClassName,
  fit = false,
  statusHost = null,
  compact = false,
  triggerClassName,
  triggerLabelClassName,
  triggerLabel,
  triggerTitle,
  disabled = false,
}, ref) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [restoreFocus, setRestoreFocus] = useState(true);
  const [search, setSearch] = useState('');
  const [tag, setTag] = useState('');
  const [mode, setMode] = useState('all');
  const [includeOther, setIncludeOther] = useState(false);
  const [offset, setOffset] = useState(0);
  const [selected, setSelected] = useState<PromptDocument | null>(null);
  const [pendingTemplate, setPendingTemplate] = useState<{ document: PromptDocument; identity: string } | null>(null);
  const [reading, setReading] = useState(false);
  const [error, setError] = useState('');
  const [actionAgentError, setActionAgentError] = useState<unknown>(null);
  const [notice, setNotice] = useState('');
  const remoteIdentity = useRemoteIdentity(context?.targetId ?? null);
  const key = `${context ? promptContextKey(context) : 'unknown'}:${sourceKey}:${remoteIdentity}`;
  const latest = useRef(key); latest.current = key;
  const pickCallback = useRef(onPick); pickCallback.current = onPick;
  const readSequence = useRef(0);
  const abortRead = useRef<AbortController | null>(null);
  const emptyContext: PromptContext = { targetId: null };
  const quick = usePromptQuery(context ?? emptyContext, { limit: 3 }, active && !compact && !!context, key);
  const results = usePromptQuery(context ?? emptyContext, { search, tags: tag.trim() ? [tag.trim()] : [], favoritesOnly: mode === 'favorites', recentOnly: mode === 'recent', includeOtherScopes: includeOther, offset, limit: 30 }, active && open && !!context, key, { keepPrevious: true });
  useEffect(() => { setSelected(null); setReading(false); setError(''); setActionAgentError(null); setNotice(''); setSearch(''); setTag(''); setOffset(0); setIncludeOther(false); readSequence.current++; abortRead.current?.abort(); }, [key]);
  useEffect(() => () => { readSequence.current++; abortRead.current?.abort(); }, []);
  useLayoutEffect(() => {
    if (disabled || !active || pendingTemplate?.identity !== key) setPendingTemplate(null);
    if (open && (disabled || !active)) close();
  }, [active, disabled, key, open, pendingTemplate]);
  function openPicker() {
    if (!context || disabled) return;
    setRestoreFocus(true);
    setOpen(true);
    setError('');
    setActionAgentError(null);
  }
  useImperativeHandle(ref, () => ({ open: openPicker }), [context, disabled]);
  function close() { setOpen(false); setSelected(null); setReading(false); setActionAgentError(null); readSequence.current++; abortRead.current?.abort(); }
  function changeFilters(change: () => void) { change(); setOffset(0); setSelected(null); setError(''); setActionAgentError(null); readSequence.current++; abortRead.current?.abort(); }
  function pageTo(next: number) { setOffset(next); setSelected(null); setError(''); setActionAgentError(null); setReading(false); readSequence.current++; abortRead.current?.abort(); }
  async function read(item: Pick<PromptSummary, 'id' | 'version'>, insert = false) {
    if (!context) return;
    const request = ++readSequence.current; const identity = key;
    abortRead.current?.abort(); const controller = new AbortController(); abortRead.current = controller;
    setReading(true); setError(''); setActionAgentError(null); setNotice('');
    try {
      const document = await native.getPrompt(context, item.id, item.version, { signal: controller.signal });
      if (controller.signal.aborted || request !== readSequence.current || latest.current !== identity) return;
      if (!document || typeof document.body !== 'string') throw new Error(t('prompts.readFailed'));
      if (insert) insertDocument(document, identity); else setSelected(document);
    } catch (value) {
      if (!controller.signal.aborted && request === readSequence.current && latest.current === identity) {
        setError(formatFailure(value, t('prompts.readFailed'), t('prompts.retry')));
        setActionAgentError(extractRemoteAgentFailure(value) ? value : null);
      }
    }
    finally { if (request === readSequence.current && latest.current === identity) setReading(false); }
  }
  function commitInsertDocument(document: PromptDocument, renderedBody: string, identity = key) {
    if (!context || identity !== latest.current) return;
    // The receiving editor owns focus after insertion; cancellation still restores the trigger.
    setRestoreFocus(false);
    pickCallback.current(renderedBody === document.body ? document : { ...document, body: renderedBody });
    close();
    void native.recordPromptUsage(context, document.id, null, true).then(notifyPromptsChanged).catch(() => { if (latest.current === identity) setNotice(t('prompts.usageFailed')); });
  }
  function insertDocument(document: PromptDocument, identity = key) {
    if (!context || identity !== latest.current) return;
    if (hasPromptTemplateVariables(document.body)) {
      close();
      setPendingTemplate({ document, identity });
      return;
    }
    commitInsertDocument(document, document.body, identity);
  }
  async function favorite(item: PromptSummary) {
    if (!context) return; const identity = key; setActionAgentError(null);
    try { await native.recordPromptUsage(context, item.id, !item.favorite, false); if (latest.current === identity) notifyPromptsChanged(); }
    catch (value) {
      if (latest.current === identity) {
        setError(formatFailure(value, t('prompts.readFailed'), t('prompts.retry')));
        setActionAgentError(extractRemoteAgentFailure(value) ? value : null);
      }
    }
  }
  const bar = useRef<HTMLDivElement>(null);
  const pills = useRef<HTMLSpanElement>(null);
  const [fitCount, setFitCount] = useState(Infinity);
  const measure = useRef(() => {});
  measure.current = () => {
    const row = bar.current;
    if (!fit || !row || !pills.current || !row.clientWidth) return;
    const gap = parseFloat(getComputedStyle(row).columnGap) || 0;
    const widths = [...pills.current.children].map(node => (node as HTMLElement).offsetWidth);
    let room = row.clientWidth;
    let more = 0;
    for (const node of row.children) {
      // The dialog renders in the top layer, so it takes no room in the row.
      if (node === pills.current || node instanceof HTMLDialogElement) continue;
      const width = node.getBoundingClientRect().width;
      if (!width) continue;
      // The menu only takes room when something is left over, so it never pushes out the last prompt.
      if (node.hasAttribute('data-prompt-more')) more = width + gap; else room -= width + gap;
    }
    const total = widths.reduce((sum, width) => sum + width + gap, 0) - gap;
    let count = widths.length;
    if (total > room) {
      let used = more;
      count = 0;
      while (count < widths.length && used + widths[count] <= room) { used += widths[count] + gap; count++; }
    }
    if (count !== fitCount) setFitCount(count);
  };
  // Runs before paint after every render: the first pass may add the menu, the next one makes room for it.
  useLayoutEffect(() => { measure.current(); });
  useEffect(() => {
    if (!fit || !bar.current) return;
    // In the frame of the new width: left to React's scheduler, that frame would still show the prompts
    // of the old width, cut or beside a menu that does not list them.
    const observer = new ResizeObserver(() => flushSync(() => measure.current()));
    observer.observe(bar.current);
    return () => observer.disconnect();
  }, [fit]);
  // While a new scope or filter loads, the previous rows stay in place (disabled) instead of
  // blanking the list; tags follow the last settled page the same way.
  const items = results.page.items;
  const total = results.page.total;
  const tagOptions = [...new Set([...(results.page.tags ?? []), ...(tag ? [tag] : [])])].sort();
  const paged = offset > 0 || results.page.nextOffset !== null;
  const contextScope = (() => {
    if (!context) return t('prompts.unknownHost');
    if (context.repositoryId) return scopeLabel({ kind: 'repository', repositoryId: context.repositoryId }, workspaces, t);
    if (context.workspaceId) return scopeLabel({ kind: 'workspace', workspaceId: context.workspaceId }, workspaces, t);
    return t('prompts.global');
  })();
  const filtered = !!search.trim() || !!tag || mode !== 'all';
  const dialogAgentError = actionAgentError ?? (extractRemoteAgentFailure(results.rawError) ? results.rawError : null);
  const barAgentError = !open ? (actionAgentError ?? (extractRemoteAgentFailure(quick.rawError) ? quick.rawError : null)) : null;
  const dialog = <GuideDialog open={open} restoreFocus={restoreFocus} title={t('prompts.open')} hint={t('prompts.keepDraft')} wide onClose={close}>
      <div className={styles.picker} onKeyDown={event => {
        if ((event.ctrlKey || event.metaKey) && event.key === 'Enter' && !event.nativeEvent.isComposing && selected && !reading) { event.preventDefault(); event.stopPropagation(); void read(selected, true); }
      }}>
        <div className={styles.pickerTop}>
          <div onKeyDown={event => {
            if (event.key !== 'ArrowDown' || !(event.target instanceof HTMLInputElement)) return;
            const first = event.currentTarget.closest(`.${styles.picker}`)?.querySelector<HTMLButtonElement>('[data-prompt-pick]:not(:disabled)');
            if (first) { event.preventDefault(); first.focus(); }
          }}><SearchField label={t('prompts.search')} value={search} onChange={value => changeFilters(() => setSearch(value))} placeholder={t('prompts.searchPlaceholder')} /></div>
          <div className={styles.pickerFilters}>
            <Segmented size="sm" className={styles.scopeSwitch} label={t('prompts.scope')} value={includeOther ? 'all' : 'here'} options={[{ value: 'here', label: <><Icon name="folder" size={12} /><span className={styles.scopeName} title={contextScope}>{contextScope}</span></> }, { value: 'all', label: <><Icon name="globe" size={12} />{t('prompts.allPrompts')}</> }]} onChange={value => changeFilters(() => setIncludeOther(value === 'all'))} />
            <span className={styles.filterGap} />
            <button type="button" className={styles.chip} aria-pressed={mode === 'favorites'} onClick={() => changeFilters(() => setMode(mode === 'favorites' ? 'all' : 'favorites'))}><Icon name="star" size={12} />{t('prompts.favorites')}</button>
            <button type="button" className={styles.chip} aria-pressed={mode === 'recent'} onClick={() => changeFilters(() => setMode(mode === 'recent' ? 'all' : 'recent'))}><Icon name="clock" size={12} />{t('prompts.recent')}</button>
            {/* Always present (disabled without tags) so the filter row keeps its shape across scopes. */}
            <FilterSelect className={styles.tagSelect} label={t('prompts.tagFilter')} disabled={!tagOptions.length} value={tag || '*'} options={[{ value: '*', label: t('prompts.allTags') }, ...tagOptions.map(value => ({ value, label: value }))]} onChange={value => changeFilters(() => setTag(value === '*' ? '' : value))} />
          </div>
        </div>
        <div className={styles.browser}>
          <div className={styles.searchPane}>
            <RemoteRevalidatingNotice active={results.revalidating && !results.stale} />
            {dialogAgentError ? (
              <RemoteAgentRecovery
                compact
                error={dialogAgentError}
                onRetry={() => { setActionAgentError(null); setError(''); results.reload(); quick.reload(); }}
                onDismiss={actionAgentError && !extractRemoteAgentFailure(results.rawError) ? () => setActionAgentError(null) : undefined}
              />
            ) : (results.error || error) && <div className={styles.error} role="alert"><span>{results.error || error}</span><Button size="sm" onClick={results.reload}>{t('prompts.retry')}</Button></div>}
            {/* One fixed frame for every state: switching scope or filters swaps its content in place,
                so the dialog never collapses to a loading line and grows back. */}
            <div className={styles.listFrame} data-prompt-results aria-busy={results.loading || undefined}>
              {items.length > 0 ? <div className={styles.list} aria-label={t('prompts.title')} onKeyDown={event => {
                if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
                const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[data-prompt-pick]'));
                const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
                if (at < 0 || !buttons.length) return;
                event.preventDefault(); buttons[Math.max(0, Math.min(buttons.length - 1, at + (event.key === 'ArrowDown' ? 1 : -1)))].focus();
              }}>
                {items.map(item => <div className={styles.pickRow} key={item.id} data-selected={selected?.id === item.id || undefined}>
                  <button type="button" data-prompt-pick aria-label={item.title} className={styles.rowButton} disabled={results.loading} onClick={() => void read(item)} onDoubleClick={() => void read(item, true)}>
                    <span className={styles.titleLine}><strong>{item.title}</strong></span>
                    <span className={styles.meta}><Badge tone={scopeTone(item.scope, workspaces)}>{scopeLabel(item.scope, workspaces, t)}</Badge>{item.tags.map(tag => <span className={styles.tag} key={tag}>{tag}</span>)}</span>
                    {item.preview && <span className={styles.summary}>{item.preview}</span>}
                  </button>
                  <Button size="sm" variant="ghost" className={styles.favorite} aria-label={t(item.favorite ? 'prompts.unfavorite' : 'prompts.favorite')} title={t(item.favorite ? 'prompts.unfavorite' : 'prompts.favorite')} aria-pressed={item.favorite} icon={<Icon name="star" size={13} />} onClick={() => void favorite(item)} />
                </div>)}
              </div>
              : results.loading ? <p className={styles.listState} role="status">{t('prompts.loading')}</p>
              : !results.error && <div className={styles.pickerEmpty}>
                <strong>{t(filtered ? 'prompts.noMatches' : 'prompts.empty')}</strong>
                {!includeOther ? <Button size="sm" icon={<Icon name="globe" size={13} />} onClick={() => changeFilters(() => setIncludeOther(true))}>{t('prompts.searchEverywhere')}</Button> : filtered && <Button size="sm" variant="ghost" onClick={() => changeFilters(() => { setSearch(''); setTag(''); setMode('all'); })}>{t('library.page.clearFilters')}</Button>}
              </div>}
            </div>
            <div className={styles.listFootBar}>{items.length > 0 && (paged
              ? <div className={styles.pageNav}><Button size="sm" variant="ghost" disabled={!offset || results.loading} icon={<Icon name="chevronLeft" size={13} />} onClick={() => pageTo(Math.max(0, offset - 30))}>{t('prompts.previous')}</Button><span className={styles.pageRange}><span>{offset + 1}–{offset + items.length}</span><span>{t('prompts.pageCount', { count: total })}</span></span><Button size="sm" variant="ghost" disabled={results.page.nextOffset === null || results.loading} onClick={() => pageTo(results.page.nextOffset ?? 0)}>{t('prompts.next')}<Icon name="chevronRight" size={13} /></Button></div>
              : <p className={styles.listFoot}>{t('prompts.pageCount', { count: total })}</p>)}</div>
          </div>
          <div className={styles.detail} aria-live="polite">
            {reading ? <p className={styles.listState} role="status">{t('prompts.loading')}</p> : selected ? <>
              <div className={styles.detailHead}><strong>{selected.title}</strong><span className={styles.meta}><Badge tone={scopeTone(selected.scope, workspaces)}>{scopeLabel(selected.scope, workspaces, t)}</Badge>{selected.tags.map(tag => <span className={styles.tag} key={tag}>{tag}</span>)}<span>{t('prompts.chars', { count: selected.body.length })}</span></span></div>
              <pre className={styles.preview}>{selected.body}</pre>
              <div className={styles.detailActions}><Button variant="primary" title={t('prompts.insertShortcut')} disabled={!selected.body} icon={<Icon name="arrowDown" size={14} />} onClick={() => void read(selected, true)}>{t('prompts.insert')}</Button></div>
            </> : <div className={styles.previewEmpty}><Icon name="file" size={20} /><p>{t('prompts.pickToPreview')}</p></div>}
          </div>
        </div>
        <p className={styles.keyHints} aria-hidden="true"><span><kbd>↑</kbd><kbd>↓</kbd>{t('prompts.hintMove')}</span><span><kbd>Enter</kbd>{t('prompts.hintPreview')}</span><span><kbd>{modLabel}</kbd><kbd>Enter</kbd>{t('prompts.hintInsert')}</span></p>
      </div>
    </GuideDialog>;

  const templateDialog = pendingTemplate ? (
    <PromptTemplateDialog
      open
      title={pendingTemplate.document.title}
      template={pendingTemplate.document.body}
      onCancel={() => setPendingTemplate(null)}
      onConfirm={(rendered) => {
        const current = pendingTemplate;
        setPendingTemplate(null);
        commitInsertDocument(current.document, rendered, current.identity);
      }}
    />
  ) : null;

  if (compact) {
    const label = triggerLabel ?? t('sessions.acpInsertPrompt');
    const title = !context ? t('prompts.unknownHost') : (triggerTitle ?? t('sessions.acpInsertPromptHint'));
    return <span className={`${styles.pickerCompact}${className ? ` ${className}` : ''}`}>
      <button
        type="button"
        className={triggerClassName || styles.compactTrigger}
        data-acp-prompt-trigger=""
        data-select-trigger="true"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={label}
        title={title}
        disabled={disabled || !context}
        onClick={openPicker}
      >
        <Icon name="library" size={13} />
        <span className={triggerLabelClassName} aria-hidden="true">{label}</span>
      </button>
      {notice && <span role="status" className={styles.pickerNoticeSr}>{notice}</span>}
      {createPortal(dialog, document.body)}
      {templateDialog && createPortal(templateDialog, document.body)}
    </span>;
  }

  const quickItems = quick.page.items;
  const quickButtons = quickItems.map((item, index) => <Button key={item.id} className={styles.pill} size="sm" variant="ghost" data-overflow={fit && index >= fitCount ? '' : undefined} title={`${item.title} · ${scopeLabel(item.scope, workspaces, t)}`} disabled={reading || quick.loading} icon={item.favorite ? <Icon name="star" size={11} className={styles.pillStar} /> : undefined} onClick={() => void read(item, true)}><span className={styles.pillLabel}>{item.title}</span></Button>);
  // Stale prompts are still usable, so an inline bar says so in a word and keeps the detail in the tooltip.
  const status = <>
    {barAgentError ? (
      <RemoteAgentRecovery
        compact
        error={barAgentError}
        onRetry={() => { setActionAgentError(null); setError(''); quick.reload(); }}
        onDismiss={actionAgentError && !extractRemoteAgentFailure(quick.rawError) ? () => setActionAgentError(null) : undefined}
      />
    ) : (quick.error || (!open && error)) && (() => {
      const message = quick.error ? t(quick.stale ? 'sessions.promptsStale' : 'sessions.promptsFailed') : error;
      return <span role="alert" className={styles.pickerAlert} data-stale={quick.error && quick.stale ? '' : undefined} title={message}><Icon name="alert" size={12} /><span>{quick.error && quick.stale && !fit ? t('sessions.promptsStaleShort') : message}</span><Button size="sm" variant="ghost" onClick={() => { setError(''); quick.reload(); }}>{t('sessions.retryPrompts')}</Button></span>;
    })()}
    {notice && <span role="status">{notice}</span>}
  </>;
  return <div ref={bar} className={`${styles.pickerBar} ${fit ? styles.pickerFit : ''} ${className ?? ''}`} role="group" aria-label={t('sessions.pickLibraryPrompt')}>
    <span className={labelClassName}><Icon name="library" size={12} /> {t('prompts.title')}</span>
    {fit ? <span ref={pills} className={styles.fitPills}>{quickButtons}</span> : quickButtons}
    {fit && fitCount < quickItems.length && <span data-prompt-more="">
      <RowMenu className={styles.moreTrigger} label={t('prompts.morePrompts')} title={t('prompts.morePrompts')} icon={<>{t('prompts.more')}<Icon name="chevronDown" size={12} /></>}>
        {quickItems.slice(fitCount).map(item => <button type="button" role="menuitem" key={item.id} title={`${item.title} · ${scopeLabel(item.scope, workspaces, t)}`} disabled={reading || quick.loading} onClick={() => void read(item, true)}><span className={styles.moreItem}>{item.title}</span></button>)}
      </RowMenu>
    </span>}
    <Button size="sm" variant="ghost" data-select-trigger="true" aria-haspopup="dialog" aria-expanded={open} disabled={disabled || !context} title={!context ? t('prompts.unknownHost') : t('prompts.keepDraft')} aria-label={t('prompts.open')} icon={<Icon name="search" size={13} />} onClick={openPicker}><span data-prompt-open-label="">{t('prompts.open')}</span></Button>
    <RemoteRevalidatingNotice active={quick.revalidating && !quick.stale} />
    {fit ? statusHost && createPortal(status, statusHost) : status}
    {dialog}
    {templateDialog && createPortal(templateDialog, document.body)}
  </div>;
}));
