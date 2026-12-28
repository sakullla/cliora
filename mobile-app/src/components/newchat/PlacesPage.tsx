import { useLayoutEffect, useMemo, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { useMobileI18n } from '../../i18n/mobileI18n';
import { filterLaunchPlaces, type LaunchPlace } from '../../models/launcherModels';
import { BottomSheet } from '../BottomSheet';
import { IconFolder } from '../Icons';
import { Button, ListRow, Page, PageHeader } from '../ui';
import styles from '../NewChatSheet.module.css';

type PlacesPageProps = {
  places: LaunchPlace[];
  currentKey: string | null;
  /** The folder in use now, to continue from when typing a path. */
  path: string;
  onPick: (place: LaunchPlace) => void;
  onPath: (path: string) => void;
  onBrowse: () => void;
  onBack: () => void;
};

/** Projects, last used first. A folder that is not a project is one tap away at the end. */
export function PlacesPage({ places, currentKey, path, onPick, onPath, onBrowse, onBack }: PlacesPageProps) {
  const { t } = useMobileI18n();
  const [query, setQuery] = useState('');
  const [typing, setTyping] = useState(false);
  const [draft, setDraft] = useState(path);
  const [list, setList] = useState<HTMLDivElement | null>(null);
  const [margin, setMargin] = useState(0);
  const shown = useMemo(() => filterLaunchPlaces(places, query), [places, query]);
  // The scrolling area of the page.
  const area = list?.parentElement?.parentElement ?? null;

  useLayoutEffect(() => {
    if (list && area) {
      setMargin(list.getBoundingClientRect().top - area.getBoundingClientRect().top + area.scrollTop);
    }
  }, [list, area]);

  const rows = useVirtualizer({
    count: shown.length,
    getScrollElement: () => area,
    estimateSize: () => 58,
    getItemKey: (index) => shown[index].key,
    overscan: 6,
    scrollMargin: margin,
  });

  return (
    <Page
      testId="new-chat-sheet"
      header={<PageHeader title={t('newChat.project')} onBack={onBack} backTestId="new-chat-back-btn" />}
      footer={(
        <div className={styles.placeActions}>
          <Button onClick={onBrowse} data-testid="new-chat-browse-btn">{t('newChat.browse')}</Button>
          <Button onClick={() => setTyping(true)} data-testid="new-chat-path-btn">{t('newChat.typePath')}</Button>
        </div>
      )}
    >
      <div data-testid="new-chat-places">
        {places.length > 0 && (
          <div className={styles.searchBar}>
            <input
              type="search"
              className={styles.field}
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                area?.scrollTo({ top: 0 });
              }}
              placeholder={t('newChat.searchProjects')}
              aria-label={t('newChat.searchProjects')}
              data-testid="new-chat-project-search"
            />
          </div>
        )}
        {shown.length === 0 && (
          <p className={styles.empty}>{t(places.length ? 'newChat.noMatch' : 'newChat.noProjects')}</p>
        )}
        <div ref={setList} className={styles.virtual} style={{ height: rows.getTotalSize() }}>
          {rows.getVirtualItems().map((row) => {
            const place = shown[row.index];
            return (
              <div
                key={row.key}
                ref={rows.measureElement}
                data-index={row.index}
                className={styles.virtualRow}
                style={{ transform: `translateY(${row.start - margin}px)` }}
              >
                <ListRow
                  title={place.name}
                  note={place.available ? place.path : t('newChat.folderMissing', { path: place.path })}
                  wrapNote={place.duplicate || !place.available}
                  icon={<IconFolder size={20} />}
                  current={place.key === currentKey}
                  disabled={!place.available}
                  onClick={() => onPick(place)}
                  testId={`new-chat-project-${place.projectId ?? place.key}`}
                />
              </div>
            );
          })}
        </div>
      </div>

      <BottomSheet
        open={typing}
        onClose={() => setTyping(false)}
        title={t('newChat.typePath')}
        testId="new-chat-path-sheet"
      >
        <form
          className={styles.stack}
          onSubmit={(event) => {
            event.preventDefault();
            if (draft.trim()) onPath(draft.trim());
          }}
        >
          <input
            type="text"
            className={styles.field}
            aria-label={t('launch.customDirPathLabel')}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder={t('newChat.customPathPlaceholder')}
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            data-testid="new-chat-custom-path"
          />
          <Button type="submit" variant="primary" block disabled={!draft.trim()} data-testid="new-chat-path-use">
            {t('newChat.usePath')}
          </Button>
        </form>
      </BottomSheet>
    </Page>
  );
}
