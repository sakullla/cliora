import { memo, useContext, type ReactNode } from 'react';
import { MatchedText } from '../../../components/MatchedText';
import { useTranslation } from 'react-i18next';
import type { AcpDiffChange } from '../../../types/acp';
import { diffChangeLetter, type ChangedFileEntry } from './changedFilesModel';
import { AcpRepositoryRootContext, changedFilePath, splitFolder } from './repositoryPath';
import acpStyles from './acp.module.css';
import styles from './AcpInspector.module.css';

export function changeBadgeKey(change: AcpDiffChange): string {
  switch (change) {
    case 'add': return 'sessions.acpDiffChangeAdd';
    case 'delete': return 'sessions.acpDiffChangeDelete';
    case 'rename': return 'sessions.acpDiffChangeRename';
    case 'copy': return 'sessions.acpDiffChangeCopy';
    case 'binary': return 'sessions.acpDiffChangeBinary';
    case 'patch': return 'sessions.acpDiffChangePatch';
    default: return 'sessions.acpDiffChangeModify';
  }
}

/**
 * One changed file in the drawer, shared by the changes list and the subagent view:
 * status mark, name, folder (cut in the middle), line counts, then an optional action.
 */
export const AcpFileRow = memo(function AcpFileRow({ entry, directory, owner, fromRoot = false, untracked = false, query = '', onOpen, action }: {
  entry: ChangedFileEntry;
  directory?: string;
  owner: 'inspector' | 'subagent';
  /** The path is relative to the repository root (Git worktree files). */
  fromRoot?: boolean;
  untracked?: boolean;
  query?: string;
  onOpen: (path: string) => void;
  action?: ReactNode;
}) {
  const { t } = useTranslation();
  const repositoryRoot = useContext(AcpRepositoryRootContext);
  const { name, folder, full } = changedFilePath(directory, repositoryRoot, entry.path, fromRoot);
  const { head, tail } = splitFolder(folder);
  const inspector = owner === 'inspector';
  return <div
    className={styles.fileRow}
    data-acp-file-row=""
    data-acp-inspector-file-row={inspector ? entry.path : undefined}
    data-acp-subagent-file={inspector ? undefined : entry.path}
  >
    <button
      type="button"
      className={styles.fileMain}
      data-acp-inspector-file={inspector ? entry.path : undefined}
      title={full}
      onClick={() => onOpen(entry.path)}
    >
      <span
        className={styles.fileBadge}
        role="img"
        data-file-part="status"
        data-change={untracked ? 'untracked' : entry.change}
        aria-label={t(changeBadgeKey(entry.change))}
      >
        {diffChangeLetter(entry.change, untracked)}
      </span>
      <span className={styles.fileName} data-file-part="name"><MatchedText text={name} query={query} /></span>
      <span className={styles.fileMeta}>
        <span className={styles.fileDir} data-file-part="folder">
          {head && <span className={styles.fileDirHead}><MatchedText text={head} query={query} /></span>}
          {tail && <span className={styles.fileDirTail}><MatchedText text={tail} query={query} /></span>}
        </span>
        {(entry.added > 0 || entry.removed > 0) && <span className={styles.fileDelta} data-file-part="delta">
          {entry.added > 0 && <span className={acpStyles.changedFilesAdded}>{t('sessions.acpDiffAdded', { count: entry.added })}</span>}
          {entry.removed > 0 && <span className={acpStyles.changedFilesRemoved}>{t('sessions.acpDiffRemoved', { count: entry.removed })}</span>}
        </span>}
      </span>
    </button>
    {action}
  </div>;
});
