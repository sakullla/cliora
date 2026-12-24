import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { AcpSessionSnapshot } from '../../types/acp';
import { Button } from '../../components/ui';
import { Icon } from '../../components/Icon';
import { GuideDialog } from '../../components/GuideDialog';
import { ToolIcon } from '../../components/ToolIcon';
import { handoffParts, taskIdentity, type TaskEntry } from './taskCenterModel';
import styles from './TaskCenter.module.css';

export const TASK_STARS_STORAGE_KEY = 'cliora:workbench-task-stars:v1';

export function readTaskStars(): Set<string> {
  try {
    const ids: unknown = JSON.parse(localStorage.getItem(TASK_STARS_STORAGE_KEY) ?? '[]');
    if (Array.isArray(ids)) return new Set(ids.filter((id): id is string => typeof id === 'string'));
  } catch { /* Favorites stay usable in memory without storage. */ }
  return new Set();
}

export function writeTaskStars(stars: ReadonlySet<string>): void {
  try {
    const list = [...stars].slice(-2000);
    if (list.length === 0) localStorage.removeItem(TASK_STARS_STORAGE_KEY);
    else localStorage.setItem(TASK_STARS_STORAGE_KEY, JSON.stringify(list));
  } catch { /* In-memory only. */ }
}

function Handoff({ entry, onSubmit, reference = false, disabled = false, disabledHint }: {
  entry: Pick<TaskEntry, 'tool' | 'branch' | 'snapshot'>;
  reference?: boolean;
  disabled?: boolean;
  disabledHint?: string;
  onSubmit: (text: string) => void;
}) {
  const { t, i18n } = useTranslation();
  // Freeze the preview even when the source keeps streaming.
  const [parts] = useState(() => handoffParts(entry, i18n.language, t('sessions.centerSummary')));
  // Pre-select core summary by default so users can hand off in 1 click (R4).
  const [selected, setSelected] = useState<string[]>(() => (
    parts.some((part) => part.id === 'summary') ? ['summary'] : []
  ));
  const [query, setQuery] = useState('');
  const text = parts.filter(part => selected.includes(part.id)).map(part => part.text).join('\n\n');
  const visible = parts.filter(part => part.text.toLowerCase().includes(query.trim().toLowerCase()));
  const allVisibleSelected = visible.length > 0 && visible.every((part) => selected.includes(part.id));
  const overLimit = text.length > 32000;
  return <section className={styles.handoff} data-task-handoff="">
    <p>{disabled && disabledHint ? disabledHint : t(reference ? 'sessions.referenceHint' : 'sessions.centerHandoffHint')}</p>
    <div className={styles.searchBar}>
      <input type="search" className={styles.search} placeholder={t('sessions.centerPartSearch')} aria-label={t('sessions.centerPartSearch')} value={query} onChange={e => setQuery(e.target.value)} />
      <div className={styles.bulkActions}>
        <Button
          size="sm"
          variant="ghost"
          data-handoff-select-all=""
          disabled={visible.length === 0 || allVisibleSelected}
          onClick={() => {
            setSelected((prev) => {
              const next = new Set(prev);
              for (const part of visible) next.add(part.id);
              return parts.map((p) => p.id).filter((id) => next.has(id));
            });
          }}
        >
          {t('sessions.handoffSelectAll')}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          data-handoff-clear=""
          disabled={selected.length === 0}
          onClick={() => setSelected([])}
        >
          {t('sessions.handoffClearSelection')}
        </Button>
      </div>
    </div>
    <div className={styles.parts}>
      {visible.map(part => <label key={part.id} className={styles.part}>
        <input type="checkbox" checked={selected.includes(part.id)} onChange={e => setSelected(e.target.checked ? [...selected, part.id] : selected.filter(id => id !== part.id))} />
        <Icon name={part.id.startsWith('path:') ? 'file' : part.id === 'summary' ? 'list' : 'chat'} size={14} />
        <span>{part.label}</span>
      </label>)}
    </div>
    <textarea readOnly aria-label={t('sessions.centerPreview')} placeholder={t('sessions.centerPreview')} value={text} rows={6} />
    <div className={styles.foot}>
      <span role="status" className={overLimit ? styles.limitExceeded : undefined}>
        {text.length} / 32000{overLimit ? ` · ${t('sessions.handoffOverLimit')}` : ''}
      </span>
      <Button variant="primary" disabled={disabled || !text.trim() || overLimit} onClick={() => onSubmit(text)}>{t(reference ? 'sessions.referenceInsert' : 'sessions.centerContinue')}</Button>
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

export type TaskHandoffDialogProps = {
  entries: TaskEntry[];
  initialSource?: TaskEntry | null;
  canHandoff: boolean;
  onHandoff: (entry: TaskEntry, text: string) => void;
  onClose: () => void;
};

/** Focused cross-session sanitized context handoff dialog (R5). */
export function TaskHandoffDialog({
  entries,
  initialSource = null,
  canHandoff,
  onHandoff,
  onClose,
}: TaskHandoffDialogProps) {
  const { t } = useTranslation();
  const eligible = useMemo(
    () => entries.filter((entry) => !!entry.snapshot && entry.available),
    [entries],
  );
  const [selectedSource, setSelectedSource] = useState<TaskEntry | null>(
    () => (initialSource?.snapshot ? initialSource : null),
  );
  const [query, setQuery] = useState('');
  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return eligible;
    return eligible.filter((entry) =>
      [entry.title, entry.host, entry.project, entry.branch, entry.tool, entry.session.directory]
        .some((value) => value?.toLowerCase().includes(needle)),
    );
  }, [eligible, query]);

  const canGoBack = !!selectedSource && !initialSource?.snapshot;
  return (
    <GuideDialog
      open
      wide
      title={t('sessions.centerHandoff')}
      hint={selectedSource ? [selectedSource.host, selectedSource.title].filter(Boolean).join(' · ') : t('sessions.handoffSelectSourceHint')}
      onBack={canGoBack ? () => setSelectedSource(null) : undefined}
      onClose={onClose}
    >
      {selectedSource ? (
        <Handoff
          entry={selectedSource}
          disabled={!canHandoff || !selectedSource.available}
          disabledHint={!selectedSource.available ? t('sessions.centerUnavailable') : t('sessions.centerDraftBusy')}
          onSubmit={(text) => onHandoff(selectedSource, text)}
        />
      ) : (
        <section className={styles.center} data-task-handoff-picker="">
          <input
            type="search"
            autoFocus
            className={styles.search}
            aria-label={t('sessions.centerPartSearch')}
            placeholder={t('sessions.centerPartSearch')}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          <div className={styles.results}>
            {visible.map((entry) => {
              const id = taskIdentity(entry);
              const subtitle = [entry.host, entry.project, entry.branch, entry.tool].filter(Boolean).join(' · ');
              return (
                <div className={styles.row} key={id} data-handoff-source={entry.session.id}>
                  <button type="button" className={styles.target} onClick={() => setSelectedSource(entry)}>
                    <ToolIcon toolId={entry.session.toolId} size={20} />
                    <span className={styles.text}>
                      <strong>{entry.title}</strong>
                      <small>{subtitle}</small>
                    </span>
                    <Icon name="chevronRight" size={15} />
                  </button>
                </div>
              );
            })}
            {!visible.length && <p role="status">{t('sessions.centerEmpty')}</p>}
          </div>
        </section>
      )}
    </GuideDialog>
  );
}
