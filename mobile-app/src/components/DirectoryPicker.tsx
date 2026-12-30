import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { MatchedText, matchesWords, searchWords } from '@cliora/components/MatchedText';
import { useErrorText } from '../i18n/errorText';
import { useMobileI18n } from '../i18n/mobileI18n';
import { isUnsupportedHostMethodError, remoteRpc } from '../lib/mobileClient';
import { extractDirectoryBasename } from '../models/companionModels';
import { computeParentDirectory } from '../models/launcherModels';
import type { DirectoryListingPayload } from '../types/companion';
import { IconArrowUp, IconFolder } from './Icons';
import { Button, ListRow, Page, PageHeader, SearchField, Select } from './ui';
import styles from './NewChatSheet.module.css';

type DirectoryPickerProps = {
  hostId: string;
  targetId: string;
  initialPath: string;
  onSelect: (path: string) => void;
  onBack: () => void;
};

/** Walks the folders of the desktop, or of an SSH host. The folder on screen is the one that is used. */
export function DirectoryPicker({ hostId, targetId, initialPath, onSelect, onBack }: DirectoryPickerProps) {
  const { t } = useMobileI18n();
  const errorText = useErrorText();
  const [path, setPath] = useState(initialPath);
  const [listing, setListing] = useState<DirectoryListingPayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const [query, setQuery] = useState('');
  const scroll = useRef<HTMLDivElement>(null);
  const visit = (next: string) => {
    setLoading(true);
    setListing(null);
    setError(null);
    setQuery('');
    setPath(next);
    setAttempt(count => count + 1);
  };
  useLayoutEffect(() => { scroll.current?.scrollTo({ top: 0 }); }, [path, query]);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    void remoteRpc
      .listDirectories({ path, ...(targetId !== 'local' ? { targetId } : {}) }, hostId)
      .then((result) => {
        if (active) setListing(result);
      })
      .catch((err) => {
        if (!active) return;
        setListing(null);
        setError(
          isUnsupportedHostMethodError(err)
            ? t('launch.customDirUnsupportedHost')
            : errorText(err),
        );
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [hostId, path, targetId, attempt, errorText, t]);

  const shownPath = listing && !loading ? listing.parent : path;
  const parent = computeParentDirectory(shownPath);
  const drives = targetId === 'local' ? listing?.drives ?? [] : [];
  const drive = drives.find((item) => shownPath.toLowerCase().startsWith(item.toLowerCase())) ?? '';
  const words = searchWords(query);
  const folders = (listing?.items ?? []).filter(item => matchesWords(words, extractDirectoryBasename(item, item)));

  return (
    <Page
      scrollRef={scroll}
      testId="new-chat-sheet"
      header={(
        <PageHeader
          title={t('newChat.browse')}
          onBack={onBack}
          backTestId="new-chat-back-btn"
          actions={drives.length > 0 && (
            <Select
              label={t('newChat.drive')}
              value={drive}
              options={[
                { value: '', label: t('newChat.home') },
                ...drives.map((item) => ({ value: item, label: item })),
              ]}
              onChange={next => visit(next || '~')}
              testId="new-chat-drive"
            />
          )}
        />
      )}
      footer={(
        <Button
          variant="primary"
          block
          disabled={loading || !listing}
          onClick={() => listing && onSelect(listing.parent)}
          data-testid="new-chat-folder-use"
        >
          {t('launch.customDirUseCurrent')}
        </Button>
      )}
    >
      <div data-testid="new-chat-folders" aria-busy={loading}>
        <div className={styles.folderTop}>
          <p className={styles.path} data-testid="new-chat-folder-path">
            {shownPath}
            {listing?.is_git_repo && !loading && (
              <span data-testid="directory-git-badge"> · {t('launch.customDirGitBadge')}</span>
            )}
          </p>
          {!!listing && listing.items.length > 6 && (
            <SearchField value={query} onChange={setQuery} label={t('newChat.folderSearch')} testId="new-chat-folder-search"
              onKeyDown={event => {
                if (event.key === 'Enter' && folders.length === 1 && !loading) {
                  event.preventDefault();
                  visit(folders[0]);
                }
              }} />
          )}
        </div>
        <div className={styles.sheetRows}>
          {parent && (
            <ListRow
              title={t('launch.customDirUp')}
              icon={<IconArrowUp size={20} />}
              disabled={loading}
              onClick={() => visit(parent)}
              testId="new-chat-folder-up"
            />
          )}
          {!error && folders.map(item => (
            <ListRow
              key={item}
              title={<MatchedText text={extractDirectoryBasename(item, item)} query={query} />}
              icon={<IconFolder size={20} />}
              disabled={loading}
              onClick={() => visit(item)}
            />
          ))}
        </div>
        {error ? (
          <div className={styles.stack} role="alert">
            <p className={styles.empty}>{error}</p>
            <Button onClick={() => visit(path)} data-testid="new-chat-folder-retry">{t('common.retry')}</Button>
            {path !== '~' && <Button onClick={() => visit('~')}>{t('newChat.home')}</Button>}
          </div>
        ) : !listing ? (
          <p className={styles.empty} role="status">{t('common.loading')}</p>
        ) : query.trim() && !folders.length ? (
          <p className={styles.empty} role="status">{t('chat.searchNoMatches')}</p>
        ) : listing.items.length === 0 ? (
          <p className={styles.empty}>{t('launch.customDirEmpty')}</p>
        ) : null}
        {listing?.truncated && (
          <p className={styles.empty}>{t('launch.customDirTruncated')}</p>
        )}
      </div>
    </Page>
  );
}
