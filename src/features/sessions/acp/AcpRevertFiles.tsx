import { useTranslation } from 'react-i18next';
import { BreakablePath } from '../../../components/BreakablePath';
import type { AcpRevertFilePlan } from '../../../types/acp';
import { displayPath } from './acpView';
import styles from './AcpInspector.module.css';

/** Shared by checkpoint previews and conversation rewind. Each file appears once,
 * with outside edits first and the counts visible while the list scrolls. */
export function AcpRevertFiles({ directory, files }: { directory: string; files: readonly AcpRevertFilePlan[] }) {
  const { t } = useTranslation();
  const conflicts = files.filter(file => file.externalModified);
  const ordered = conflicts.length ? [...conflicts, ...files.filter(file => !file.externalModified)] : files;
  const deleted = files.filter(file => file.action === 'delete').length;
  const restored = files.length - deleted;
  // A single restore and a single deletion need only their inline labels.
  const showSummary = deleted > 1 || restored > 1 || (files.length > 1 && conflicts.length > 0);
  const showAction = !showSummary || (deleted > 0 && restored > 0);

  return <>
    {showSummary && <div className={styles.revertSummary} data-acp-revert-summary="">
      {restored > 0 && <span>{t('sessions.acpRewindRestore', { count: restored })}</span>}
      {deleted > 0 && <span data-action="delete">{t('sessions.acpRewindDelete', { count: deleted })}</span>}
      {conflicts.length > 0 && <span data-conflict="">{t('sessions.acpRewindConflicts', { count: conflicts.length })}</span>}
    </div>}
    <ul className={styles.revertList} data-acp-revert-list="">
      {ordered.map(file => <li key={file.path}>
        <bdi dir="ltr" className={styles.revertPath} title={file.path}>
          <BreakablePath path={displayPath(directory, file.path)} />
        </bdi>
        {file.externalModified && <span data-conflict="">{t('sessions.acpRewindExternal')}</span>}
        {showAction && <span data-action={file.action}>
          {t(file.action === 'delete' ? 'sessions.acpRewindDeleteFile' : 'sessions.acpRewindRestoreFile')}
        </span>}
      </li>)}
    </ul>
  </>;
}

export function AcpPreviewError({ error, retry }: { error: string; retry: () => void }) {
  const { t } = useTranslation();
  return <div className={styles.revertPreviewError}>
    <p role="alert">{error}</p>
    <button type="button" className={styles.retryBtn} onClick={retry}>{t('sessions.acpDiffErrorRetry')}</button>
  </div>;
}
