import { useMemo, useRef, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { CodeEditor, type CodeFormat } from '../../../components/CodeEditor';
import { ConflictCompare } from '../../../components/configuration/ConflictCompare';
import { Icon } from '../../../components/Icon';
import { Badge, Button } from '../../../components/ui';
import type { ConfigurationBackupPreview } from '../../../types/configuration';
import styles from './ConfigurationHistory.module.css';

export type ConfigurationBackupRow = { transactionId: string; path: string; createdAt: number };

const pad = (value: number) => String(value).padStart(2, '0');
/** Full local stamp; also the accessible name of a version so it stays unambiguous. */
export function backupStamp(ms: number) {
  const date = new Date(ms);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}
const clock = (ms: number) => { const date = new Date(ms); return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`; };
const dayKey = (ms: number) => { const date = new Date(ms); return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`; };

/**
 * Change history of one native file: versions on the left grouped by day, and on the right what
 * restoring the selected version would change in the current file.
 */
export function ConfigurationHistory({ rows, loading, files, role, format, selectedId, preview, previewLoading, busy, onRole, onSelect, onRestore, onBack }: {
  rows: ConfigurationBackupRow[];
  loading: boolean;
  files: string[];
  role: string;
  format: CodeFormat;
  selectedId: string;
  preview: ConfigurationBackupPreview | null;
  previewLoading: boolean;
  busy: boolean;
  onRole: (role: string) => void;
  onSelect: (id: string) => void;
  onRestore: () => void;
  onBack: () => void;
}) {
  const { t, i18n } = useTranslation();
  const list = useRef<HTMLDivElement>(null);
  const locale = i18n.language === 'en' ? 'en-US' : 'zh-CN';
  const groups = useMemo(() => {
    const today = new Date(); const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
    const label = (ms: number) => {
      if (dayKey(ms) === dayKey(today.getTime())) return t('tools.config.historyToday');
      if (dayKey(ms) === dayKey(yesterday.getTime())) return t('tools.config.historyYesterday');
      return new Date(ms).toLocaleDateString(locale, { year: new Date(ms).getFullYear() === today.getFullYear() ? undefined : 'numeric', month: 'long', day: 'numeric', weekday: 'short' });
    };
    const result: { key: string; label: string; rows: ConfigurationBackupRow[] }[] = [];
    for (const row of rows) {
      const key = row.createdAt ? dayKey(row.createdAt) : 'unknown';
      const last = result[result.length - 1];
      if (last?.key === key) last.rows.push(row);
      else result.push({ key, label: row.createdAt ? label(row.createdAt) : t('tools.config.historyUnknownDay'), rows: [row] });
    }
    return result;
  }, [rows, locale, t]);
  const shown = preview && preview.transactionId === selectedId && preview.role === role ? preview : null;
  const same = !!shown && shown.original === shown.current;
  const selectedRow = rows.find(row => row.transactionId === selectedId);

  function moveSelection(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    const index = rows.findIndex(row => row.transactionId === selectedId);
    const next = rows[Math.min(rows.length - 1, Math.max(0, index + (event.key === 'ArrowDown' ? 1 : -1)))];
    if (!next) return;
    onSelect(next.transactionId);
    requestAnimationFrame(() => list.current?.querySelector<HTMLElement>(`[data-history-id="${CSS.escape(next.transactionId)}"]`)?.focus());
  }

  return <section className={styles.history} aria-label={t('tools.config.historyLabel')} data-config-history>
    <header className={styles.head}>
      <Button size="sm" variant="ghost" icon={<Icon name="chevronLeft" size={13} />} onClick={onBack}>{t('tools.config.backToEdit')}</Button>
      <div className={styles.headText}>
        <strong>{t('tools.config.historyTitle')}</strong>
        <span>{t('tools.config.historyIntro', { file: role })}</span>
      </div>
      {files.length > 1 && <div className={styles.files} data-size="sm" role="group" aria-label={t('tools.config.historyFiles')}>
        {files.map(file => <button key={file} type="button" aria-pressed={file === role} data-active={file === role || undefined} disabled={busy} onClick={() => onRole(file)}>{file}</button>)}
      </div>}
    </header>

    {loading
      ? <div className={styles.empty} role="status"><Icon name="clock" size={16} />{t('tools.config.historyLoading')}</div>
      : !rows.length
        ? <div className={styles.empty} data-history-empty><Icon name="clock" size={16} /><span><strong>{t('tools.config.noBackups')}</strong><span>{t('tools.config.historyEmptyHint', { file: role })}</span></span></div>
        : <div className={styles.body}>
          <div ref={list} className={styles.list} role="listbox" aria-label={t('tools.config.historyVersions', { count: rows.length })} onKeyDown={moveSelection}>
            {groups.map(group => <div key={group.key} role="group" aria-label={group.label} className={styles.group}>
              <div className={styles.day} aria-hidden="true">{group.label}</div>
              {group.rows.map(row => {
                const selected = row.transactionId === selectedId;
                const first = row === rows[0];
                return <div key={row.transactionId} role="option" tabIndex={selected ? 0 : -1} aria-selected={selected} data-history-id={row.transactionId}
                  aria-label={row.createdAt ? backupStamp(row.createdAt) : row.transactionId} className={styles.item}
                  onClick={() => onSelect(row.transactionId)} onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onSelect(row.transactionId); } }}>
                  <span className={styles.time}>{row.createdAt ? clock(row.createdAt) : row.transactionId.slice(0, 8)}</span>
                  {first && <Badge tone="accent">{t('tools.config.historyLatest')}</Badge>}
                </div>;
              })}
            </div>)}
          </div>

          <div className={styles.detail} aria-live="polite">
            {!selectedId && <p className={styles.pick}>{t('tools.config.historyPick')}</p>}
            {selectedId && !shown && previewLoading && <div className={styles.pick} role="status">{t('tools.config.historyComparing')}</div>}
            {shown && <>
              <div className={styles.detailHead}>
                <div>
                  <strong>{selectedRow?.createdAt ? backupStamp(selectedRow.createdAt) : shown.transactionId}</strong>
                  <span>{t(same ? 'tools.config.historySameHint' : 'tools.config.historyDiffHint', { file: shown.role })}</span>
                </div>
                <Button variant="primary" size="sm" data-history-restore disabled={busy || same} onClick={onRestore}>{t('tools.config.restoreThis')}</Button>
              </div>
              <ConflictCompare title={shown.role} actions={false} format={format} currentContent={shown.current} nextContent={shown.original}
                labels={{ current: t('tools.config.historyCurrentSide'), next: t('tools.config.historyVersionSide'), same: t('tools.config.historySame') }}
                onUseNext={onRestore} onKeepCurrent={onBack} />
              <details className={styles.full}>
                <summary>{t('tools.config.historyFullText')}</summary>
                <CodeEditor label={t('tools.config.historyOriginal')} format={format} readOnly value={shown.original} />
              </details>
            </>}
          </div>
        </div>}
  </section>;
}
