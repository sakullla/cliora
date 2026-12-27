import { useEffect, useState } from 'react';
import { useMobileI18n } from '../i18n/mobileI18n';
import { isUnsupportedHostMethodError, normalizeCommandError, remoteRpc } from '../lib/mobileClient';
import { extractDirectoryBasename } from '../models/companionModels';
import { computeParentDirectory } from '../models/launcherModels';
import type { DirectoryListingPayload } from '../types/companion';
import { IconChevronRight, IconFolder } from './Icons';
import styles from './NewChatSheet.module.css';

type DirectoryPickerProps = {
  hostId: string;
  targetId?: string | null;
  initialPath: string;
  onSelect: (path: string, isGitRepo?: boolean) => void;
  onCancel: () => void;
};

export function DirectoryPicker({
  hostId,
  targetId = null,
  initialPath,
  onSelect,
  onCancel,
}: DirectoryPickerProps) {
  const { t } = useMobileI18n();
  const normalizedTargetId = targetId && targetId !== 'local' ? targetId : null;
  const [path, setPath] = useState(initialPath);
  const [request, setRequest] = useState({ path: initialPath, targetId: normalizedTargetId });
  const [listing, setListing] = useState<DirectoryListingPayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    setPath(initialPath);
    setRequest({ path: initialPath, targetId: normalizedTargetId });
  }, [initialPath, normalizedTargetId]);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    void remoteRpc
      .listDirectories(
        {
          path: request.path,
          ...(request.targetId ? { targetId: request.targetId } : {}),
        },
        hostId,
      )
      .then((result) => {
        if (!active) return;
        setListing(result);
        setPath(result.parent);
      })
      .catch((err) => {
        if (!active) return;
        setError(
          isUnsupportedHostMethodError(err)
            ? t('launch.customDirUnsupportedHost')
            : normalizeCommandError(err).message,
        );
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [hostId, request, t]);

  const browse = (next: string) => {
    setPath(next);
    setRequest({ path: next, targetId: normalizedTargetId });
  };
  const parent = listing && computeParentDirectory(listing.parent);
  const current = listing?.parent === path.trim() && !loading && !error ? listing : null;
  return (
    <>
      <form className={styles.directoryPath} onSubmit={(event) => {
        event.preventDefault();
        if (!loading && path.trim()) browse(path.trim());
      }}>
        <input className={styles.pathInput} value={path} aria-label={t('launch.customDirPathLabel')}
          autoCapitalize="off" autoCorrect="off" spellCheck={false} readOnly={loading}
          onChange={(e) => { setError(null); setPath(e.target.value); }} />
        <button type="submit" className={styles.chip} disabled={loading || !path.trim()}>
          {t('launch.customDirGo')}
        </button>
      </form>
      <div className={styles.chipRow}>
        <button type="button" className={styles.chip} disabled={loading} onClick={() => browse('~')}>
          {t('newChat.home')}
        </button>
        <button type="button" className={styles.chip} disabled={!parent || loading}
          onClick={() => parent && browse(parent)}>{t('launch.customDirUp')}</button>
        {!normalizedTargetId && listing?.drives?.map((drive) => (
          <button type="button" key={drive} className={styles.chip} disabled={loading}
            aria-label={t('launch.customDirSwitchDrive', { drive })} onClick={() => browse(drive)}>
            {drive}
          </button>
        ))}
      </div>
      {loading ? <div role="status" className={styles.loading}>{t('common.loading')}</div>
        : error ? <div role="alert" className={styles.error}>{error}</div>
        : current && (
          <div className={styles.section}>
            <div className={styles.directoryMetaRow}>
              <div className={styles.directoryName}>{current.parent}</div>
              {current.is_git_repo && (
                <span className={styles.badge} data-testid="directory-git-badge">
                  {t('launch.customDirGitBadge')}
                </span>
              )}
            </div>
            {current.items.length ? (
              <div className={styles.projectList} key={current.parent}>
                {current.items.map((item) => (
                  <button key={item} type="button" className={styles.projectRow} onClick={() => browse(item)}>
                    <IconFolder className={styles.folderIcon} />
                    <span className={styles.projectMeta}>
                      <span className={styles.projectName}>{extractDirectoryBasename(item)}</span>
                    </span>
                    <IconChevronRight />
                  </button>
                ))}
              </div>
            ) : <div className={styles.emptyHint}>{t('launch.customDirEmpty')}</div>}
            {current.truncated && <div className={styles.emptyHint}>{t('launch.customDirTruncated')}</div>}
          </div>
        )}
      <div className={styles.directoryActions}>
        <button type="button" className={styles.chip} onClick={onCancel}>{t('common.cancel')}</button>
        <button type="button" className={styles.startBtn} disabled={!current}
          onClick={() => current && onSelect(current.parent, current.is_git_repo)}>
          {t('launch.customDirUseCurrent')}
        </button>
      </div>
    </>
  );
}
