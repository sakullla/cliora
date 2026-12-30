import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../components/Icon';
import { matchesWords, MatchedText, searchWords } from '../../components/MatchedText';
import { ToolIcon } from '../../components/ToolIcon';
import { Badge, Button, SearchField, Segmented, StatePanel, Switch } from '../../components/ui';
import { formatFailure } from '../../lib/feedback';
import { nativeAvailable } from '../../lib/native';
import { useToastContext } from '../../lib/toast';
import { ToolIconActions } from './ToolIconSettings';
import styles from './ManagedTools.module.css';

type Item = { id: string; name: string };
type Filter = 'all' | 'enabled' | 'disabled';

export type ManagedToolsProps = {
  tools: Item[];
  managed: string[];
  preservedUnknown: { id: string; profileCount: number }[];
  icons: Record<string, string>;
  busy: boolean;
  externalToolQuery?: { query: string; token: number } | null;
  onManagedChange: (id: string, checked: boolean) => Promise<boolean>;
  onIconChange: (toolId: string, dataUrl: string | null) => Promise<void>;
};

function focusAgents() {
  const target = document.getElementById('acp-custom-agents-settings');
  if (!target) return;
  target.tabIndex = -1;
  target.focus({ preventScroll: true });
  target.scrollIntoView({ block: 'start' });
}

export function ManagedTools({ tools, managed, icons, preservedUnknown, busy, externalToolQuery, onManagedChange, onIconChange }: ManagedToolsProps) {
  const { t } = useTranslation();
  const toast = useToastContext();
  const id = useId();
  const root = useRef<HTMLElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const pending = useRef(false);
  const nextFocus = useRef<{ id: string; index: number } | null>(null);
  const [query, setQuery] = useState(externalToolQuery?.query ?? '');
  const [filter, setFilter] = useState<Filter>('all');
  const [writing, setWriting] = useState('');
  const [error, setError] = useState<{ id: string; message: string } | null>(null);
  const words = searchWords(query);
  const enabled = new Set(managed);
  const matched = tools.filter(item => matchesWords(words, item.name, item.id));
  const on = matched.filter(item => enabled.has(item.id)).length;
  const shown = filter === 'all' ? matched : matched.filter(item => enabled.has(item.id) === (filter === 'enabled'));
  const unknown = filter === 'all' ? preservedUnknown.filter(item => matchesWords(words, item.id)) : [];
  const disabled = busy || !!writing || !nativeAvailable;

  function focusRow(index: number) {
    const rows = root.current?.querySelectorAll<HTMLInputElement>('[role="switch"]');
    if (!rows?.length || index < 0) { input.current?.focus(); return; }
    const next = rows[Math.min(index, rows.length - 1)];
    next.focus({ preventScroll: true });
    next.closest('li')?.scrollIntoView({ block: 'nearest' });
  }

  useLayoutEffect(() => {
    if (!externalToolQuery) return;
    setQuery(externalToolQuery.query);
    setFilter('all');
  }, [externalToolQuery]);

  useLayoutEffect(() => {
    const target = nextFocus.current;
    if (!target || busy || writing) return;
    nextFocus.current = null;
    // A switch can leave a filtered list. Continue on its neighbor without
    // stealing focus from a user who already moved to another control.
    if (document.activeElement !== document.body && document.activeElement?.isConnected) return;
    const current = shown.findIndex(item => item.id === target.id);
    focusRow(current === -1 ? target.index : current);
  }, [busy, writing, shown]);

  function showMatches() {
    root.current?.scrollIntoView({ block: 'start' });
  }

  function reset() {
    setQuery('');
    setFilter('all');
    input.current?.focus();
    showMatches();
  }

  function failure(toolId: string, message: string) {
    if (!root.current?.getClientRects().length) { toast?.showError(message); return; }
    setError({ id: toolId, message });
  }

  async function update(item: Item, action: () => Promise<boolean>, notice: string) {
    if (pending.current || disabled) return;
    pending.current = true;
    setWriting(item.id);
    setError(null);
    try {
      if (await action()) toast?.showNotice(notice);
    } catch (err) {
      failure(item.id, formatFailure(err, t('settings.managed.failed'), t('sessions.failureHint')));
    } finally {
      setWriting('');
      pending.current = false;
    }
  }

  function move(event: KeyboardEvent<HTMLInputElement>, from: number) {
    if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey || event.keyCode === 229 || event.nativeEvent.isComposing) return;
    if (from < 0) {
      if (!shown.length || !['Enter', 'ArrowDown', 'ArrowUp'].includes(event.key)) return;
      event.preventDefault();
      focusRow(event.key === 'ArrowUp' ? shown.length - 1 : 0);
      return;
    }
    if (!['Escape', '/', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === '/' || event.key === 'Escape') {
      input.current?.focus();
      input.current?.select();
      return;
    }
    focusRow(event.key === 'Home' ? 0 : event.key === 'End' ? shown.length - 1 : from + (event.key === 'ArrowDown' ? 1 : -1));
  }

  useEffect(() => {
    if (error) root.current?.querySelector('[role="alert"]')?.scrollIntoView({ block: 'nearest' });
  }, [error]);

  return <section ref={root} id="settings-managed" className={'settings-group ' + styles.managed} aria-labelledby={id}>
    <div className="setting-intro managed-head" data-solid-sticky="">
      <h2 id={id}>
        {t('settings.managed.title')}
        {!!tools.length && <span className={styles.total}>{t('settings.managed.enabledCount', {
          enabled: tools.filter(item => enabled.has(item.id)).length, total: tools.length,
        })}</span>}
      </h2>
      {!!tools.length && <SearchField className={styles.search} size="sm" type="search" pageSearch inputRef={input}
        title={t('settings.managed.searchHint')} label={t('settings.managed.searchLabel')} placeholder={t('settings.managed.searchPlaceholder')}
        value={query} onChange={text => { setQuery(text); showMatches(); }} onKeyDown={event => move(event, -1)} />}
      {!!tools.length && <div className={styles.toolbar}>
        <Segmented<Filter> size="sm" label={t('settings.managed.filter')} value={filter} onChange={value => { setFilter(value); showMatches(); }} options={[
          { value: 'all', label: t('settings.managed.all'), count: matched.length },
          { value: 'enabled', label: t('settings.managed.enabled'), count: on },
          { value: 'disabled', label: t('settings.managed.disabled'), count: matched.length - on },
        ]} />
        {nativeAvailable && <Button size="sm" variant="ghost" onClick={focusAgents} aria-controls="acp-custom-agents-settings">
          {t('settings.managed.agents')}<Icon name="arrowDown" size={13} />
        </Button>}
      </div>}
    </div>
    <p className="managed-description">{t('settings.managed.description')}</p>
    {!!shown.length && <ul className="managed-tool-list" aria-label={t('settings.managed.title')}>
      {shown.map((item, index) => {
        const checked = enabled.has(item.id);
        const icon = !!icons[item.id];
        const showId = words.length && !matchesWords(words, item.name);
        const rowId = id + '-' + index;
        return <li key={item.id} data-managed-id={item.id} data-enabled={checked || undefined}
          className="managed-tool-row" aria-busy={item.id === writing}>
          <label htmlFor={rowId} className="managed-tool-main" title={item.name + ' · ' + item.id}>
            <ToolIcon toolId={item.id} size={20} />
            <span className="managed-tool-copy">
              <strong><MatchedText text={item.name} query={query} /></strong>
              {!!showId && <small className={styles.identifier}><MatchedText text={item.id} query={query} /></small>}
              {icon && <Badge tone="accent" className={styles.custom}>{t('settings.icons.customBadge')}</Badge>}
            </span>
          </label>
          <ToolIconActions
            toolId={item.id}
            toolName={item.name}
            hasCustomIcon={icon}
            disabled={disabled}
            onChange={(toolId, data) => update(item, async () => { await onIconChange(toolId, data); return true; },
              t(data ? 'settings.icons.updated' : 'settings.icons.restored'))}
            onError={message => failure(item.id, message)}
          />
          <Switch id={rowId} aria-label={item.name} checked={checked} disabled={!nativeAvailable}
            aria-disabled={disabled} onKeyDown={event => move(event, index)}
            onChange={value => {
              if (disabled || pending.current) return;
              nextFocus.current = { id: item.id, index };
              void update(item, () => onManagedChange(item.id, value), t(value ? 'settings.managed.shown' : 'settings.managed.hidden', { name: item.name }));
            }} />
          {error?.id === item.id && <div className={styles.error} role="alert">
            <Icon name="alert" size={14} /><span>{error.message}</span>
            <Button size="sm" variant="ghost" onClick={() => setError(null)}>{t('common.dialog.close')}</Button>
          </div>}
        </li>;
      })}
    </ul>}
    {!shown.length && !unknown.length && <div className="managed-empty">
      <StatePanel layout="inline" state={tools.length ? 'no-results' : 'empty'}
        title={words.length ? t('settings.managed.noMatch', { query: query.trim() }) : t('settings.managed.noTools')}
        action={!!tools.length && <Button size="sm" variant="ghost" onClick={reset}>{t('settings.managed.reset')}</Button>} />
    </div>}
    {unknown.map(item => <div className="setting-row" key={item.id}>
      <span><strong><MatchedText text={item.id} query={query} /></strong><small>{t('settings.managed.preservedUnknown', { count: item.profileCount })}</small></span>
    </div>)}
  </section>;
}
