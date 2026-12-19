import { TaskUsage } from './TaskUsage';
import { useDeferredValue, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { AcpSessionSnapshot } from '../../types/acp';
import { Button } from '../../components/ui';
import { Icon } from '../../components/Icon';
import { FilterSelect } from '../../components/FilterSelect';
import { GuideDialog } from '../../components/GuideDialog';
import { ToolIcon } from '../../components/ToolIcon';
import { handoffParts, taskChanges, taskIdentity, taskMatches, type TaskEntry } from './taskCenterModel';
import styles from './TaskCenter.module.css';

const starKey = 'cliora:workbench-task-stars:v1';
function readStars(): Set<string> {
  try {
    const ids: unknown = JSON.parse(localStorage.getItem(starKey) ?? '[]');
    if (Array.isArray(ids)) return new Set(ids.filter(id => typeof id === 'string'));
  } catch { /* The task list remains usable without storage. */ }
  return new Set();
}

type Props = {
  entries: TaskEntry[];
  recent: readonly string[];
  onJump: (entry: TaskEntry, query: string) => void;
  onArchive: (entries: TaskEntry[], archived: boolean) => void;
  onHandoff: (entry: TaskEntry, text: string) => void;
  onClose: () => void;
  canHandoff: boolean;
};

function Handoff({ entry, onSubmit, reference = false }: {
  entry: Pick<TaskEntry, 'tool' | 'branch' | 'snapshot'>;
  reference?: boolean;
  onSubmit: (text: string) => void;
}) {
  const { t, i18n } = useTranslation();
  // Freeze the preview even when the source keeps streaming.
  const [parts] = useState(() => handoffParts(entry, i18n.language, t('sessions.centerSummary')));
  const [selected, setSelected] = useState<string[]>([]);
  const [query, setQuery] = useState('');
  const text = parts.filter(part => selected.includes(part.id)).map(part => part.text).join('\n\n');
  const visible = parts.filter(part => part.text.toLowerCase().includes(query.trim().toLowerCase()));
  return <section className={styles.handoff} data-task-handoff="">
    <p>{t(reference ? 'sessions.referenceHint' : 'sessions.centerHandoffHint')}</p>
    <input type="search" className={styles.search} placeholder={t('sessions.centerPartSearch')} aria-label={t('sessions.centerPartSearch')} value={query} onChange={e => setQuery(e.target.value)} />
    <div className={styles.parts}>
      {visible.map(part => <label key={part.id} className={styles.part}>
        <input type="checkbox" checked={selected.includes(part.id)} onChange={e => setSelected(e.target.checked ? [...selected, part.id] : selected.filter(id => id !== part.id))} />
        <Icon name={part.id.startsWith('path:') ? 'file' : part.id === 'summary' ? 'list' : 'chat'} size={14} />
        <span>{part.label}</span>
      </label>)}
    </div>
    <textarea readOnly aria-label={t('sessions.centerPreview')} placeholder={t('sessions.centerPreview')} value={text} rows={6} />
    <div className={styles.foot}>
      <span role="status">{text.length} / 32000</span>
      <Button variant="primary" disabled={!text.trim() || text.length > 32000} onClick={() => onSubmit(text)}>{t(reference ? 'sessions.referenceInsert' : 'sessions.centerContinue')}</Button>
    </div>
  </section>;
}

export function HistoryReference({ sources, onClose, onInsert }: {
  sources: AcpSessionSnapshot[];
  onClose: () => void;
  onInsert: (text: string) => void;
}) {
  const { t } = useTranslation();
  const [source, setSource] = useState<AcpSessionSnapshot>();
  const [query, setQuery] = useState('');
  const visible = sources.filter(item => [item.info.title, item.directory, item.toolId, item.id]
    .some(value => value?.toLowerCase().includes(query.trim().toLowerCase())));
  return <GuideDialog open wide title={t('sessions.referenceHistory')} onClose={onClose}
    hint={source ? [source.info.title, source.toolId, source.directory].filter(Boolean).join(' · ') : t('sessions.referenceScope')}
    onBack={source ? () => setSource(undefined) : undefined}>
    {source ? <Handoff reference entry={{ snapshot: source, tool: source.toolId }} onSubmit={onInsert} /> :
      <section className={styles.center} data-reference-picker="">
        <input type="search" autoFocus className={styles.search} aria-label={t('sessions.centerPartSearch')}
          placeholder={t('sessions.centerPartSearch')} value={query} onChange={event => setQuery(event.target.value)} />
        <div className={styles.results}>
          {visible.map(item => <div className={styles.row} key={item.id}>
            <button type="button" className={styles.target} onClick={() => setSource(item)}>
              <ToolIcon toolId={item.toolId} size={20} />
              <span className={styles.text}><strong>{item.info.title || item.id}</strong>
                <small>{[item.toolId, item.directory, item.id].join(' · ')}</small></span>
              <Icon name="chevronRight" size={15} />
            </button>
          </div>)}
          {!visible.length && <p role="status">{t('sessions.centerEmpty')}</p>}
        </div>
      </section>}
  </GuideDialog>;
}

function projectKey(row: TaskEntry) {
  return JSON.stringify([row.hostId, row.session.projectId ?? row.session.directory]);
}

export function TaskCenter({ entries, recent, onJump, onArchive, onHandoff, onClose, canHandoff }: Props) {
  const { t, i18n } = useTranslation();
  const [query, setQuery] = useState('');
  const search = useDeferredValue(query);
  const [section, setSection] = useState('all');
  const [usageOpen, setUsageOpen] = useState(false);
  const [stars, setStars] = useState(readStars);
  const [host, setHost] = useState('');
  const [project, setProject] = useState('');
  const [checked, setChecked] = useState<string[]>([]);
  const [source, setSource] = useState<TaskEntry | null>(null);
  const tabs = [
    ['all', t('sessions.centerAll')], ['needsYou', t('sessions.centerWaiting')],
    ['working', t('sessions.centerWorking')], ['error', t('sessions.centerErrors')],
    ['completed', t('sessions.centerCompleted')], ['readyReview', t('sessions.centerReview')], ['ended', t('sessions.centerEnded')],
    ['unread', t('sessions.centerUnread')], ['star', t('sessions.centerStars')],
    ['archived', t('sessions.archived')],
  ];
  const matches = useMemo(() => entries.filter(entry => (!host || entry.hostId === host)
    && (!project || projectKey(entry) === project) && taskMatches(entry, search)).sort((a, b) => {
    const left = recent.indexOf(a.session.id);
    const right = recent.indexOf(b.session.id);
    return (left < 0 ? Infinity : left) - (right < 0 ? Infinity : right)
      || (b.session.startedAt ?? 0) - (a.session.startedAt ?? 0);
  }), [entries, search, host, project, recent]);
  function includes(entry: TaskEntry, key: string) {
    if (key === 'archived') return entry.archived;
    if (key === 'star') return stars.has(taskIdentity(entry)) && !entry.archived;
    if (entry.archived) return false;
    if (key === 'unread') return entry.unread;
    if (key === 'completed') return entry.snapshot?.state === 'ready' && entry.snapshot.lastTurnReason === 'end_turn';
    return key === 'all' || entry.task === key;
  }
  function toggleStar(key: string) {
    const next = new Set(stars);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    setStars(next);
    try { localStorage.setItem(starKey, JSON.stringify([...next].slice(-2000))); } catch { /* In-memory only. */ }
  }
  const hosts = new Map(entries.map(entry => [entry.hostId, entry.host]));
  const projects = new Map(entries.filter(entry => !host || entry.hostId === host).map(entry => [projectKey(entry), entry]));
  const visible = matches.filter(entry => includes(entry, section));
  const selection = visible.filter(entry => checked.includes(taskIdentity(entry)));
  const archived = section === 'archived';
  return <GuideDialog open wide title={source ? t('sessions.centerHandoff') : t('sessions.centerTitle')}
    hint={source ? [source.host, source.title].join(' · ') : t('sessions.centerHint')}
    onBack={source ? () => setSource(null) : undefined} onClose={onClose}>
    {source ? <Handoff entry={source} onSubmit={text => onHandoff(source, text)} /> :
    <section className={styles.center} data-task-center="">
      <div className={styles.controls}>
        <input type="search" autoFocus className={styles.search} value={query} aria-label={t('sessions.centerSearch')} placeholder={t('sessions.centerSearch')}
          onChange={event => { setQuery(event.target.value); setChecked([]); }}
          onKeyDown={event => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing && !event.repeat && search === query && visible[0]?.available) {
              event.preventDefault();
              onJump(visible[0], search.trim());
            }
          }} />
        {hosts.size > 1 && <FilterSelect label={t('sessions.centerHosts')} value={host} onChange={value => { setHost(value); setProject(''); setChecked([]); }}
          options={[{ value: '', label: t('sessions.centerHosts') }, ...[...hosts].map(([value, label]) => ({ value, label }))]} />}
        {(projects.size > 1 || project) && <FilterSelect label={t('sessions.centerProjects')} value={project}
          onChange={value => { setProject(value); setChecked([]); }} searchable searchLabel={t('sessions.searchWorkspace')}
          options={[{ value: '', label: t('sessions.centerProjects') }, ...[...projects].map(([value, entry]) =>
            ({ value, label: entry.project, detail: [entry.host, entry.session.directory].join(' · ') }))]} />}
      </div>
      <div className={styles.tabs}>
        {tabs.map(([key, label]) => {
          const count = matches.filter(row => includes(row, key)).length;
          if (!count && key !== 'all' && key !== section) return null;
          return <button key={key} type="button" aria-pressed={section === key} data-task-tab={key}
            onClick={() => { setSection(key); setChecked([]); }}>{label}<span>{count}</span></button>;
        })}
      </div>
      <details className={styles.usagePanel} onToggle={event => setUsageOpen(event.currentTarget.open)}>
        <summary>{i18n.language.startsWith('zh') ? '任务用量与费用' : 'Task usage and costs'}</summary>
        {usageOpen && <TaskUsage entries={selection.length ? selection : visible} />}
      </details>
      <div className={styles.results}>
        {visible.map(entry => {
          const id = taskIdentity(entry);
          const subtitle = [entry.host, entry.project, entry.branch, entry.tool].filter(Boolean).join(' · ');
          const changes = entry.snapshot && taskChanges(entry.snapshot.timeline);
          return <div className={styles.row} key={id} data-task-row={entry.session.id}>
            <input type="checkbox" aria-label={t('sessions.centerSelect', { title: entry.title })} checked={checked.includes(id)}
              onChange={e => setChecked(e.target.checked ? [...checked, id] : checked.filter(item => item !== id))} />
            <button type="button" className={styles.target} disabled={!entry.available || search !== query} onClick={() => onJump(entry, search.trim())}
              title={[subtitle, entry.session.directory, entry.title].join('\n')}>
              <ToolIcon toolId={entry.session.toolId} size={20} />
              <span className={styles.text}><strong>{entry.title}</strong><small>{subtitle}</small></span>
              <span className={styles.label} data-state={entry.task}>
                {entry.available ? entry.state : t('sessions.centerUnavailable')}
                {changes && !!changes.files.length && <small>{t('sessions.centerFiles', { count: changes.files.length })}</small>}
              </span>
            </button>
            <button type="button" className={styles.star} aria-pressed={stars.has(id)} onClick={() => toggleStar(id)}
              aria-label={t('sessions.centerStar', { title: entry.title })} title={t('sessions.centerStars')}><Icon name="star" size={16} /></button>
            {entry.snapshot && <button type="button" className={styles.transfer} disabled={!canHandoff || !entry.available}
              title={canHandoff ? t('sessions.centerHandoff') : t('sessions.centerDraftBusy')}
              onClick={() => setSource(entry)}>{t('sessions.centerTransfer')}</button>}
          </div>;
        })}
        {!visible.length && <p role="status">{t('sessions.centerEmpty')}</p>}
      </div>
      <div className={styles.foot}>
        <span>{t('sessions.centerBatchHint')}</span>
        <Button disabled={!selection.length || search !== query} size="sm" onClick={() => { onArchive(selection, !archived); setChecked([]); }}>
          {t(archived ? 'sessions.centerRestore' : 'sessions.centerArchive', { count: selection.length })}
        </Button>
      </div>
    </section>}
  </GuideDialog>;
}
