import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import { ToolIcon } from '../../../components/ToolIcon';
import { Button } from '../../../components/ui';
import { formatFailure } from '../../../lib/feedback';
import { native, nativeAvailable } from '../../../lib/native';
import { displayPath } from '../../../lib/paths';
import type { AcpWorktreeFileDiff } from '../../../types/acp';
import type { TeamMemberRecord, TeamRecord } from '../../../types/team';
import { AcpDiff } from '../../sessions/acp/AcpDiff';
import type { TeamAggregatedChanges, TeamAggregatedFileChange } from './workspaceModel';
import styles from '../TeamWorkspace.module.css';

type SelectedFile = { directory: string; path: string; memberId: string | null };

function statusCode(status: TeamAggregatedFileChange['status']): string {
  switch (status) {
    case 'add':
    case 'untracked':
      return 'A';
    case 'delete':
      return 'D';
    case 'rename':
      return 'R';
    case 'copy':
      return 'C';
    default:
      return 'M';
  }
}

type Props = {
  team: TeamRecord;
  members: readonly TeamMemberRecord[];
  aggregated: TeamAggregatedChanges;
  loading: boolean;
  memberId: string | null;
  selectedFile: SelectedFile | null;
  onSelectMember: (memberId: string | null) => void;
  onSelectFile: (file: SelectedFile | null) => void;
  onReload: () => void;
  onReviewDirectory: (directory: string, title?: string) => Promise<unknown> | void;
};

/**
 * Offline-capable team-wide read-only Git changes view (R4).
 * Reads directly by persisted member worktree directories independent of live session IDs,
 * highlights cross-worktree same-file edits, embeds `<AcpDiff>`, and hands off to Twiglane.
 */
export function TeamChangesView({
  team,
  members,
  aggregated,
  loading,
  memberId,
  selectedFile,
  onSelectMember,
  onSelectFile,
  onReload,
  onReviewDirectory,
}: Props) {
  const { t } = useTranslation();
  const [diffState, setDiffState] = useState<{
    key: string;
    loading: boolean;
    diff: AcpWorktreeFileDiff | null;
    error: string;
  }>({ key: '', loading: false, diff: null, error: '' });
  const [twiglaneBusy, setTwiglaneBusy] = useState(false);
  const [diffRev, setDiffRev] = useState(0);

  const activeFile = selectedFile
    ? aggregated.files.find(
        (file) => file.directory === selectedFile.directory && file.path === selectedFile.path,
      ) ?? aggregated.files[0] ?? null
    : aggregated.files[0] ?? null;

  const diffKey = activeFile ? `${activeFile.directory}::${activeFile.path}` : '';

  useEffect(() => {
    if (!activeFile || !nativeAvailable) {
      setDiffState({ key: diffKey, loading: false, diff: null, error: '' });
      return;
    }
    let current = true;
    setDiffState({ key: diffKey, loading: true, diff: null, error: '' });
    void native.workspaceGitFileDiff(activeFile.directory, activeFile.path).then(
      (diff) => {
        if (current) setDiffState({ key: diffKey, loading: false, diff, error: '' });
      },
      (reason) => {
        if (current) {
          setDiffState({
            key: diffKey,
            loading: false,
            diff: null,
            error: formatFailure(reason, t('sessions.acpDiffErrorTitle'), ''),
          });
        }
      },
    );
    return () => {
      current = false;
    };
  }, [diffKey, diffRev, activeFile?.directory, activeFile?.path, t]);

  function handleReloadAll() {
    onReload();
    setDiffRev((value) => value + 1);
  }

  const activeDirectory = activeFile?.directory
    ?? (memberId ? aggregated.byMember[memberId]?.directory : aggregated.targets[0]?.directory)
    ?? team.workspaceDir;

  const activeDirTitle = activeFile
    ? `${team.name} · ${activeFile.memberNames.join(', ')}`
    : memberId
      ? `${team.name} · ${members.find((m) => m.id === memberId)?.name ?? ''}`
      : team.name;

  async function triggerTwiglane(directory: string, title?: string) {
    if (!directory || twiglaneBusy) return;
    setTwiglaneBusy(true);
    try {
      await onReviewDirectory(directory, title);
    } finally {
      setTwiglaneBusy(false);
    }
  }

  return (
    <div className={styles.changesView} data-team-changes="">
      <div className={styles.changesTop}>
        <div className={styles.changesFilters} role="group" aria-label={t('sessions.teamFilterMember')}>
          <button
            type="button"
            className={styles.changesChip}
            aria-pressed={memberId === null}
            data-team-changes-member="all"
            onClick={() => onSelectMember(null)}
          >
            <span>{t('sessions.teamFilterAllMembers')}</span>
            <span className={styles.changesChipCount}>{aggregated.totalFiles}</span>
          </button>
          {members.map((member) => {
            const stats = aggregated.byMember[member.id];
            const count = stats?.changedFiles ?? 0;
            return (
              <button
                key={member.id}
                type="button"
                className={styles.changesChip}
                aria-pressed={memberId === member.id}
                data-team-changes-member={member.id}
                onClick={() => onSelectMember(member.id)}
              >
                <ToolIcon toolId={member.toolId} size={13} />
                <span>{member.name}</span>
                {stats?.branch && <span className={styles.changesBranch}>{stats.branch}</span>}
                <span className={styles.changesChipCount}>{count}</span>
              </button>
            );
          })}
        </div>

        <div className={styles.changesToolbarActions}>
          <span className={styles.changesSummaryStat}>
            {t('sessions.teamChangesFilesCount', { count: aggregated.totalFiles })}
            {aggregated.totalFiles > 0 && (
              <>
                {' '}
                <span className={styles.diffAdd}>+{aggregated.totalAdditions}</span>
                {' '}
                <span className={styles.diffDel}>-{aggregated.totalDeletions}</span>
              </>
            )}
          </span>
          <Button
            size="sm"
            variant="ghost"
            loading={loading}
            icon={<Icon name="refresh" size={13} />}
            data-team-changes-reload=""
            onClick={handleReloadAll}
          >
            {t('sessions.teamChangesReload')}
          </Button>
          {activeDirectory && (
            <Button
              size="sm"
              variant="secondary"
              loading={twiglaneBusy}
              icon={<Icon name="arrowUpRight" size={13} />}
              data-team-changes-twiglane=""
              onClick={() => void triggerTwiglane(activeDirectory, activeDirTitle)}
            >
              {t('sessions.teamReviewTwiglane')}
            </Button>
          )}
        </div>
      </div>

      {aggregated.conflictPaths.length > 0 && (
        <div className={styles.warnBanner} data-team-changes-conflicts="" role="status">
          <Icon name="alert" size={14} />
          <span>
            {t('sessions.teamChangesCrossWorktreeWarning', {
              count: aggregated.conflictPaths.length,
              files: aggregated.conflictPaths.slice(0, 3).join(', '),
            })}
          </span>
        </div>
      )}

      {aggregated.files.length === 0 ? (
        <div className={styles.changesEmpty}>
          <p className={styles.note}>
            {loading ? t('sessions.loading') : t('sessions.teamChangesEmpty')}
          </p>
        </div>
      ) : (
        <div className={styles.changesSplit}>
          <aside className={styles.changesListPane} aria-label={t('sessions.teamChangesFileList')}>
            <ul className={styles.changesFileList} data-team-changes-files="">
              {aggregated.files.map((file) => {
                const selected = activeFile?.key === file.key;
                return (
                  <li key={file.key}>
                    <button
                      type="button"
                      className={styles.changesFileRow}
                      data-team-change-file={file.path}
                      data-conflict={file.crossWorktreeConflict || undefined}
                      aria-current={selected || undefined}
                      onClick={() => onSelectFile({
                        directory: file.directory,
                        path: file.path,
                        memberId: file.memberIds[0] ?? null,
                      })}
                    >
                      <span className={styles.fileStatusBadge} data-kind={file.status}>
                        {statusCode(file.status)}
                      </span>
                      <span className={styles.fileRowBody}>
                        <span className={styles.fileRowPath} title={file.path}>{file.path}</span>
                        <span className={styles.fileRowMeta}>
                          <span>{file.memberNames.join(', ')}</span>
                          {file.branch && <span>· {file.branch}</span>}
                          {file.crossWorktreeConflict && (
                            <span
                              className={styles.fileConflictTag}
                              title={t('sessions.teamChangesSameFileOverlap', {
                                names: file.conflictingMemberNames.join(', '),
                              })}
                            >
                              {t('sessions.teamChangesOverlapBadge')}
                            </span>
                          )}
                        </span>
                      </span>
                      <span className={styles.fileRowDelta}>
                        {file.additions > 0 && <span className={styles.diffAdd}>+{file.additions}</span>}
                        {file.deletions > 0 && <span className={styles.diffDel}>-{file.deletions}</span>}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </aside>

          <section className={styles.changesDiffPane} data-team-changes-diff="" aria-label={activeFile?.path}>
            {activeFile && (
              <>
                <header className={styles.changesDiffHead}>
                  <div className={styles.changesDiffTitle}>
                    <code title={activeFile.path}>{activeFile.path}</code>
                    <span className={styles.quiet}>
                      {activeFile.memberNames.join(', ')}
                      {activeFile.branch ? ` · ${activeFile.branch}` : ''}
                      {' · '}
                      {displayPath(activeFile.directory)}
                    </span>
                  </div>
                  <Button
                    size="sm"
                    variant="ghost"
                    loading={twiglaneBusy}
                    icon={<Icon name="arrowUpRight" size={13} />}
                    onClick={() => void triggerTwiglane(activeFile.directory, `${team.name} · ${activeFile.memberNames.join(', ')}`)}
                  >
                    {t('sessions.teamReviewTwiglane')}
                  </Button>
                </header>
                <div className={styles.changesDiffBody}>
                  {diffState.loading ? (
                    <p className={styles.note} role="status">{t('sessions.loading')}</p>
                  ) : diffState.error ? (
                    <div className={styles.error} role="alert">
                      <span>{diffState.error}</span>
                      <Button size="sm" onClick={handleReloadAll}>{t('sessions.acpDiffErrorRetry')}</Button>
                    </div>
                  ) : diffState.diff ? (
                    diffState.diff.isBinary ? (
                      <p className={styles.note}>{t('sessions.teamChangesBinaryFile')}</p>
                    ) : (
                      <AcpDiff
                        path={activeFile.path}
                        oldPath={activeFile.oldPath}
                        oldText={diffState.diff.oldText}
                        newText={diffState.diff.newText}
                        truncated={diffState.diff.truncated}
                        open
                        embedded
                        directory={activeFile.directory}
                        onOpenTwiglane={() => void triggerTwiglane(activeFile.directory, activeDirTitle)}
                        twiglaneBusy={twiglaneBusy}
                      />
                    )
                  ) : (
                    <p className={styles.note}>{t('sessions.teamChangesSelectFile')}</p>
                  )}
                </div>
              </>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
