import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { highlightRuns } from '../../components/CommandPalette';
import { Icon, type IconName } from '../../components/Icon';
import { ToolIcon } from '../../components/ToolIcon';
import { containDialogScroll } from '../../lib/dialogScroll';
import {
  filterWorkbenchPaletteItems,
  scoreWorkbenchPaletteItem,
  shouldOpenWorkbenchPalette,
  type WorkbenchPaletteCategory,
} from './acp/m1Models';
import styles from './WorkbenchCommandPalette.module.css';

export { filterWorkbenchPaletteItems, scoreWorkbenchPaletteItem, shouldOpenWorkbenchPalette, type WorkbenchPaletteCategory };

export type WorkbenchPaletteItem = {
  id: string;
  category: Exclude<WorkbenchPaletteCategory, 'all'>;
  label: string;
  subtitle?: string;
  keywords?: string;
  hostLabel?: string;
  isRemote?: boolean;
  shortcut?: string;
  badge?: string;
  icon?: IconName;
  toolId?: string;
  priority?: number;
  run: () => void;
};

export type WorkbenchCommandPaletteProps = {
  open: boolean;
  items: readonly WorkbenchPaletteItem[];
  onClose: () => void;
};

const CATEGORY_ORDER: Exclude<WorkbenchPaletteCategory, 'all'>[] = [
  'sessions',
  'actions',
  'projects',
  'history',
];

export const WorkbenchCommandPalette = memo(function WorkbenchCommandPalette({
  open,
  items,
  onClose,
}: WorkbenchCommandPaletteProps) {
  const { t } = useTranslation();
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const executedRef = useRef(false);

  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<WorkbenchPaletteCategory>('all');
  const [activeIndex, setActiveIndex] = useState(0);

  const filtered = useMemo(
    () => filterWorkbenchPaletteItems(items, query, category),
    [items, query, category],
  );

  // Group items in category order when query is empty, or preserve rank order when searching.
  const ordered = useMemo(() => {
    if (query.trim()) return filtered;
    const grouped: WorkbenchPaletteItem[] = [];
    for (const cat of CATEGORY_ORDER) {
      for (const item of filtered) {
        if (item.category === cat) grouped.push(item);
      }
    }
    return grouped;
  }, [filtered, query]);

  const clampedIndex = ordered.length ? Math.min(activeIndex, ordered.length - 1) : 0;
  const activeItem = ordered[clampedIndex];

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || !open) return;
    executedRef.current = false;
    returnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!dialog.open) dialog.showModal();
    inputRef.current?.focus();
    const release = containDialogScroll(dialog);
    return () => {
      release();
      if (dialog.open) dialog.close();
      const target = returnFocusRef.current;
      if (!executedRef.current && target?.isConnected) {
        requestAnimationFrame(() => target.focus({ preventScroll: true }));
      }
    };
  }, [open]);

  useEffect(() => {
    if (open) {
      setQuery('');
      setCategory('all');
      setActiveIndex(0);
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    document.getElementById(`wb-palette-opt-${clampedIndex}`)?.scrollIntoView({ block: 'nearest' });
  }, [open, clampedIndex, query]);

  if (!open) return null;

  const execute = (item: WorkbenchPaletteItem | undefined) => {
    if (!item) return;
    executedRef.current = true;
    onClose();
    item.run();
  };

  const categoryLabel = (cat: WorkbenchPaletteCategory): string => {
    switch (cat) {
      case 'all': return t('sessions.wbPaletteFilterAll');
      case 'sessions': return t('sessions.wbPaletteGroupSessions');
      case 'projects': return t('sessions.wbPaletteGroupProjects');
      case 'history': return t('sessions.wbPaletteGroupHistory');
      case 'actions': return t('sessions.wbPaletteGroupActions');
    }
  };

  let lastGroup: string | null = null;

  return (
    <dialog
      ref={dialogRef}
      className={styles.dialog}
      data-workbench-command-palette=""
      aria-label={t('sessions.wbPaletteTitle')}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      onKeyDown={(e) => {
        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
          e.preventDefault();
          e.stopPropagation();
          onClose();
          return;
        }
        if (e.key === 'ArrowDown' || (e.ctrlKey && !e.metaKey && e.key.toLowerCase() === 'n')) {
          e.preventDefault();
          setActiveIndex(ordered.length ? (clampedIndex + 1) % ordered.length : 0);
          return;
        }
        if (e.key === 'ArrowUp' || (e.ctrlKey && !e.metaKey && e.key.toLowerCase() === 'p')) {
          e.preventDefault();
          setActiveIndex(ordered.length ? (clampedIndex - 1 + ordered.length) % ordered.length : 0);
          return;
        }
        if (e.key === 'Home') {
          e.preventDefault();
          setActiveIndex(0);
          return;
        }
        if (e.key === 'End') {
          e.preventDefault();
          setActiveIndex(Math.max(0, ordered.length - 1));
          return;
        }
        if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
          e.preventDefault();
          execute(activeItem);
        }
      }}
    >
      <div className={styles.shell}>
        <div className={styles.inputBar}>
          <Icon name="search" size={16} />
          <input
            ref={inputRef}
            type="search"
            className={styles.input}
            data-wb-palette-input=""
            value={query}
            placeholder={t('sessions.wbPalettePlaceholder')}
            aria-label={t('sessions.wbPalettePlaceholder')}
            aria-activedescendant={activeItem ? `wb-palette-opt-${clampedIndex}` : undefined}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIndex(0);
            }}
          />
          <span className={styles.kbdHint}>ESC</span>
        </div>

        <div className={styles.filterPills} role="tablist" aria-label={t('sessions.wbPaletteFilterLabel')}>
          {(['all', 'sessions', 'projects', 'history', 'actions'] as WorkbenchPaletteCategory[]).map((cat) => (
            <button
              key={cat}
              type="button"
              role="tab"
              className={styles.pill}
              data-wb-palette-filter={cat}
              data-active={category === cat}
              aria-selected={category === cat}
              onClick={() => {
                setCategory(cat);
                setActiveIndex(0);
                inputRef.current?.focus();
              }}
            >
              {categoryLabel(cat)}
            </button>
          ))}
        </div>

        <div className={styles.list} role="listbox" data-wb-palette-list="">
          {ordered.length === 0 ? (
            <div className={styles.empty} data-wb-palette-empty="">
              {t('sessions.wbPaletteEmpty')}
            </div>
          ) : (
            ordered.map((item, idx) => {
              const showGroup = !query.trim() && item.category !== lastGroup;
              lastGroup = item.category;
              return (
                <div key={item.id}>
                  {showGroup && (
                    <div className={styles.groupLabel}>{categoryLabel(item.category)}</div>
                  )}
                  <button
                    id={`wb-palette-opt-${idx}`}
                    type="button"
                    role="option"
                    aria-selected={idx === clampedIndex}
                    className={styles.item}
                    data-wb-palette-item={item.id}
                    data-wb-palette-category={item.category}
                    data-active={idx === clampedIndex}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={() => execute(item)}
                  >
                    <span className={styles.itemIcon}>
                      {item.toolId ? (
                        <ToolIcon toolId={item.toolId} size={15} />
                      ) : (
                        <Icon name={item.icon ?? 'command'} size={14} />
                      )}
                    </span>
                    <span className={styles.itemCopy}>
                      <span className={styles.itemLabel}>
                        {highlightRuns(item.label, query).map((run, rIdx) => (
                          run.hit ? <mark key={rIdx}>{run.text}</mark> : run.text
                        ))}
                      </span>
                      {item.subtitle && (
                        <span className={styles.itemSub}>
                          {highlightRuns(item.subtitle, query).map((run, rIdx) => (
                            run.hit ? <mark key={rIdx}>{run.text}</mark> : run.text
                          ))}
                        </span>
                      )}
                    </span>
                    <span className={styles.itemMeta}>
                      {item.hostLabel && (
                        <span className={styles.hostTag} data-remote={item.isRemote || undefined}>
                          {item.hostLabel}
                        </span>
                      )}
                      {item.badge && <span className={styles.hostTag}>{item.badge}</span>}
                      {item.shortcut && <span className={styles.kbdHint}>{item.shortcut}</span>}
                    </span>
                  </button>
                </div>
              );
            })
          )}
        </div>

        <div className={styles.footer}>
          <span className={styles.footerHints}>
            <span>↑↓ {t('sessions.wbPaletteHintMove')}</span>
            <span>↵ {t('sessions.wbPaletteHintSelect')}</span>
          </span>
          <span>{t('sessions.wbPaletteCount', { count: ordered.length })}</span>
        </div>
      </div>
    </dialog>
  );
});
