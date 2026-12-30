import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { native, nativeAvailable } from '../lib/native';
import {
  ENV_GROUPS_CHANGED,
  buildMaskedEnvPreview,
  countEnvironmentSelection,
  defaultEnvGroupIdsForContext,
  emptyEnvironmentSelection,
  envScopePriority,
  isValidEnvKey,
  rankEnvGroupsForContext,
  type EnvScopeContext,
} from '../lib/envVars';
import type { EnvGroupSummary, InlineEnvOverride, LaunchEnvironmentSelection } from '../types/envVars';
import { GuideDialog } from './GuideDialog';
import { Icon } from './Icon';
import { SearchField } from './SearchField';
import { Badge, Button, IconButton } from './ui';
import styles from './SessionEnvPicker.module.css';

function sameIds(left: readonly string[], right: readonly string[]) {
  return left.length === right.length && left.every((item, index) => item === right[index]);
}

function invalidOverride({ key, value }: InlineEnvOverride) {
  return (key.trim() !== '' || value !== '') && !isValidEnvKey(key);
}

export type SessionEnvPickerProps = {
  value: LaunchEnvironmentSelection | null | undefined;
  onChange: (next: LaunchEnvironmentSelection) => void;
  context?: EnvScopeContext | null;
  disabled?: boolean;
  variant?: 'quiet' | 'subtle';
  compact?: boolean;
  className?: string;
  /** Optional hook to surface protected-key notices from a preview or last launch. */
  skippedProtectedKeys?: string[];
  /** Menus close as soon as an item is chosen. Edit a draft in a dialog with its own lifetime. */
  dialog?: { onCancel: () => void; onDone: () => void };
};

export function SessionEnvPicker({
  value,
  onChange,
  context = null,
  disabled = false,
  variant = 'quiet',
  compact = false,
  className,
  skippedProtectedKeys = [],
  dialog,
}: SessionEnvPickerProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [groups, setGroups] = useState<EnvGroupSummary[]>([]);
  const [defaultGroupIds, setDefaultGroupIds] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [search, setSearch] = useState('');
  const [position, setPosition] = useState<{ top: number; left: number } | null>(null);
  const [portalTarget, setPortalTarget] = useState<HTMLElement>(() => document.body);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);

  const selection: LaunchEnvironmentSelection = value ?? emptyEnvironmentSelection();
  const selectionRef = useRef(selection);
  selectionRef.current = selection;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const appliedDefaultsRef = useRef<string[]>([]);
  const counts = countEnvironmentSelection(selection);

  const [retry, setRetry] = useState(0);

  const applyDefaultsIfUntouched = useCallback((nextDefaults: string[]) => {
    setDefaultGroupIds(nextDefaults);
    const current = selectionRef.current;
    if (current.explicit || current.inlineOverrides.length > 0) return;
    const untouched = current.groupIds.length === 0 || sameIds(current.groupIds, appliedDefaultsRef.current);
    if (!untouched) return;
    if (!sameIds(current.groupIds, nextDefaults)) {
      appliedDefaultsRef.current = nextDefaults;
      onChangeRef.current({ groupIds: nextDefaults, inlineOverrides: [] });
    } else {
      appliedDefaultsRef.current = nextDefaults;
    }
  }, []);

  const editing = open || !!dialog;
  const workspaceId = context?.workspaceId ?? null;
  const repositoryId = context?.repositoryId ?? null;
  useEffect(() => {
    if (!nativeAvailable) return;
    // Opening the list, changing project or reloading the library supersedes any earlier read.
    let generation = 0;
    async function refresh() {
      const request = ++generation;
      if (editing) {
        setLoading(true);
        setLoadError('');
      }
      try {
        const items: EnvGroupSummary[] = [];
        let offset = 0;
        do {
          const page = await native.queryEnvGroups({
            workspaceId, repositoryId, includeOtherScopes: true,
            autoAttachOnly: !editing, offset, limit: 100,
          });
          if (request !== generation) return;
          if (!Array.isArray(page?.items) || !page.items.length) break;
          items.push(...page.items);
          if (page.nextOffset == null || page.nextOffset <= offset) break;
          offset = page.nextOffset;
        } while (true);
        if (editing) setGroups(items);
        applyDefaultsIfUntouched(defaultEnvGroupIdsForContext(items, { workspaceId, repositoryId }));
      } catch {
        // When closed, the native launch resolver still supplies untouched defaults.
        if (editing && request === generation) setLoadError(t('library.envPicker.loadFailed'));
      } finally {
        if (editing && request === generation) setLoading(false);
      }
    }
    void refresh();
    window.addEventListener(ENV_GROUPS_CHANGED, refresh);
    return () => {
      generation++;
      window.removeEventListener(ENV_GROUPS_CHANGED, refresh);
    };
  }, [editing, workspaceId, repositoryId, applyDefaultsIfUntouched, retry, t]);

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const popWidth = Math.min(460, window.innerWidth - 16);
    const popHeight = popoverRef.current?.offsetHeight ?? 440;
    const margin = 8;
    let left = rect.left;
    if (left + popWidth > window.innerWidth - margin) {
      left = Math.max(margin, rect.right - popWidth);
    }
    let top = rect.bottom + 6;
    if (top + popHeight > window.innerHeight - margin && rect.top - popHeight - 6 >= margin) {
      top = rect.top - popHeight - 6;
    }
    if (top + popHeight > window.innerHeight - margin) {
      top = Math.max(margin, window.innerHeight - popHeight - margin);
    }
    setPosition({ top, left });
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    setPortalTarget(triggerRef.current?.closest('dialog') ?? document.body);
    updatePosition();
    const frame = requestAnimationFrame(() => updatePosition());
    const onResize = () => updatePosition();
    window.addEventListener('resize', onResize);
    window.addEventListener('scroll', onResize, true);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('resize', onResize);
      window.removeEventListener('scroll', onResize, true);
    };
  }, [open, updatePosition, groups.length, selection.groupIds.length, selection.inlineOverrides.length]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target) || popoverRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        if (search && event.target instanceof HTMLInputElement && event.target.type === 'search') {
          setSearch('');
          return;
        }
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open, search]);

  const rankedGroups = useMemo(() => rankEnvGroupsForContext(groups, context), [groups, context]);
  const filteredGroups = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return rankedGroups;
    return rankedGroups.filter((group) =>
      group.name.toLowerCase().includes(q)
      || group.description.toLowerCase().includes(q)
      || group.tags.some((tag) => tag.toLowerCase().includes(q))
      || group.keys.some((key) => key.toLowerCase().includes(q)),
    );
  }, [rankedGroups, search]);

  const previewKeys = useMemo(() => buildMaskedEnvPreview(groups, selection), [groups, selection]);
  const missingSecretTotal = useMemo(() => {
    const byId = new Map(groups.map((group) => [group.id, group]));
    return selection.groupIds.reduce((sum, id) => sum + (byId.get(id)?.missingSecretCount ?? 0), 0);
  }, [groups, selection.groupIds]);

  const hasInvalidInlineKey = useMemo(
    () => selection.inlineOverrides.some(invalidOverride),
    [selection.inlineOverrides],
  );

  function toggleGroup(id: string) {
    const exists = selection.groupIds.includes(id);
    const groupIds = exists
      ? selection.groupIds.filter((item) => item !== id)
      : [...selection.groupIds, id];
    onChange({ ...selection, groupIds, explicit: true });
  }

  function addInlineRow() {
    onChange({
      ...selection,
      inlineOverrides: [...selection.inlineOverrides, { key: '', value: '', secret: false }],
      explicit: true,
    });
  }

  function updateInlineRow(index: number, patch: Partial<InlineEnvOverride>) {
    onChange({
      ...selection,
      inlineOverrides: selection.inlineOverrides.map((row, i) => (i === index ? { ...row, ...patch } : row)),
      explicit: true,
    });
  }

  function removeInlineRow(index: number) {
    onChange({
      ...selection,
      inlineOverrides: selection.inlineOverrides.filter((_, i) => i !== index),
      explicit: true,
    });
  }

  function clearAll() {
    onChange(defaultGroupIds.length > 0
      ? { groupIds: [], inlineOverrides: [], explicit: true }
      : emptyEnvironmentSelection());
  }

  function restoreDefaults() {
    appliedDefaultsRef.current = defaultGroupIds;
    onChange({ groupIds: defaultGroupIds, inlineOverrides: [] });
  }

  const defaultsDiffer = defaultGroupIds.length > 0
    && (!sameIds(selection.groupIds, defaultGroupIds) || selection.inlineOverrides.length > 0);

  const triggerText = counts.total > 0
    ? t('library.envPicker.triggerCount', { count: counts.total })
    : t('library.envPicker.triggerLabel');

  const fields = <>
    <div className={styles.body}>
      {missingSecretTotal > 0 && (
        <p className={styles.warning} role="status">
          {t('library.envPicker.missingSecretWarning', { count: missingSecretTotal })}
        </p>
      )}

      <section className={styles.section}>
        <div className={styles.sectionHead}>
          <span className={styles.sectionTitle}>{t('library.envPicker.groupsHeading')}</span>
          {loadError && (
            <Button size="sm" variant="ghost" onClick={() => setRetry(value => value + 1)}>
              {t('library.envPicker.retry')}
            </Button>
          )}
        </div>

        {(groups.length > 4 || search) && (
          <SearchField size="sm" type="search" label={t('library.envPicker.searchPlaceholder')}
            placeholder={t('library.envPicker.searchPlaceholder')} value={search} onChange={setSearch} />
        )}

        {loadError ? (
          <p className={styles.error} role="alert">{loadError}</p>
        ) : loading && groups.length === 0 ? (
          <p className={styles.empty}>{t('library.page.processing')}</p>
        ) : filteredGroups.length === 0 ? (
          <p className={styles.empty}>{t(search.trim() ? 'library.envPicker.noMatch' : 'library.envPicker.emptyGroups')}</p>
        ) : (
          <div className={styles.groupList} role="listbox" aria-label={t('library.envPicker.groupsHeading')} aria-multiselectable="true">
            {filteredGroups.map((group) => {
              const orderIdx = selection.groupIds.indexOf(group.id);
              const selected = orderIdx >= 0;
              const priority = envScopePriority(group.scope, context);
              const recommended = priority < 2;
              return (
                <button
                  key={group.id}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  className={styles.groupOption}
                  data-selected={selected ? 'true' : undefined}
                  data-env-pick-group={group.id}
                  onClick={() => toggleGroup(group.id)}
                >
                  <span className={styles.groupOrder}>{selected ? orderIdx + 1 : ''}</span>
                  <span className={styles.groupCopy}>
                    <span className={styles.groupNameRow}>
                      <span className={styles.groupName}>{group.name}</span>
                      {group.autoAttach && <Badge tone="accent">{t('library.envPicker.defaultBadge')}</Badge>}
                      {recommended && !group.autoAttach && <Badge tone="accent">{t('library.envPicker.recommendedBadge')}</Badge>}
                      {group.missingSecretCount > 0 && (
                        <Badge tone="warning">
                          {t('library.env.missingSecretBadge', { count: group.missingSecretCount })}
                        </Badge>
                      )}
                    </span>
                    <span className={styles.groupMeta}>
                      {t('library.env.entryCount', { count: group.entryCount })}
                      {group.secretCount > 0 ? ` · ${t('library.env.secretCount', { count: group.secretCount })}` : ''}
                      {group.keys.length > 0 ? ` · ${group.keys.slice(0, 4).join(', ')}` : ''}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </section>

      <section className={styles.section}>
        <div className={styles.sectionHead}>
          <span className={styles.sectionTitle}>{t('library.envPicker.inlineHeading')}</span>
          <Button size="sm" variant="ghost" icon={<Icon name="plus" size={13} />} onClick={addInlineRow}>
            {t('library.envPicker.addInline')}
          </Button>
        </div>
        {selection.inlineOverrides.length > 0 && (
          <div className={styles.inlineList}>
            {selection.inlineOverrides.map((row, index) => {
              const invalid = invalidOverride(row);
              return (
                <div key={index} className={styles.inlineRow} data-inline-env-row={index}>
                  <input
                    type="text"
                    aria-label={t('library.envPicker.inlineKeyPlaceholder')}
                    placeholder={t('library.envPicker.inlineKeyPlaceholder')}
                    aria-invalid={invalid || undefined}
                    value={row.key}
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(event) => updateInlineRow(index, { key: event.target.value })}
                  />
                  <input
                    type={row.secret ? 'password' : 'text'}
                    aria-label={t('library.envPicker.inlineValuePlaceholder')}
                    placeholder={t('library.envPicker.inlineValuePlaceholder')}
                    value={row.value}
                    autoComplete="new-password"
                    spellCheck={false}
                    onChange={(event) => updateInlineRow(index, { value: event.target.value })}
                  />
                  <label className={styles.inlineSecretCheck}>
                    <input
                      type="checkbox"
                      checked={Boolean(row.secret)}
                      onChange={(event) => updateInlineRow(index, { secret: event.target.checked })}
                    />
                    <span>{t('library.envPicker.inlineSecretLabel')}</span>
                  </label>
                  <IconButton
                    size="sm"
                    aria-label={t('library.envPicker.inlineRemove')}
                    icon={<Icon name="trash" size={13} />}
                    onClick={() => removeInlineRow(index)}
                  />
                </div>
              );
            })}
          </div>
        )}
        {hasInvalidInlineKey && (
          <p className={styles.error} role="alert">{t('library.envPicker.invalidKeyHint')}</p>
        )}
      </section>

      {previewKeys.length > 0 && (
        <section className={styles.previewBox} data-env-preview="">
          <span className={styles.sectionTitle}>
            {t('library.envPicker.previewHeading', { count: previewKeys.length })}
          </span>
          <div className={styles.previewTags}>
            {previewKeys.map((entry) => (
              <span key={entry.key} className={styles.previewChip} data-preview-key={entry.key}>
                {entry.secret && <Icon name="lock" size={11} />}
                <span>{entry.key}</span>
                <span className={styles.previewSource}>
                  {entry.isInline ? t('library.envPicker.previewInlineSource') : entry.source}
                </span>
              </span>
            ))}
          </div>
        </section>
      )}

      {skippedProtectedKeys.length > 0 ? (
        <p className={styles.warning} role="status" data-env-skipped-keys="">
          {t('library.envPicker.skippedProtectedNotice', { keys: skippedProtectedKeys.join(', ') })}
        </p>
      ) : (
        <p className={styles.notice}>{t('library.envPicker.protectedNotice')}</p>
      )}
    </div>

    <div className={styles.foot}>
      <span className={styles.footMeta}>
        {counts.groupCount > 0 ? t('library.envPicker.selectedGroupsSummary', { count: counts.groupCount }) : ''}
        {counts.groupCount > 0 && counts.inlineCount > 0 ? ' · ' : ''}
        {counts.inlineCount > 0 ? t('library.envPicker.inlineCountSummary', { count: counts.inlineCount }) : ''}
      </span>
      <div className={styles.footActions}>
        {defaultsDiffer && (
          <Button size="sm" variant="ghost" onClick={restoreDefaults}>
            {t('library.envPicker.restoreDefaults')}
          </Button>
        )}
        {counts.total > 0 && (
          <Button size="sm" variant="ghost" onClick={clearAll}>
            {t('library.envPicker.clearAll')}
          </Button>
        )}
        {dialog && <Button size="sm" variant="ghost" onClick={dialog.onCancel}>{t('common.dialog.cancel')}</Button>}
        <Button size="sm" variant="primary" data-dialog-save={dialog ? '' : undefined}
          disabled={hasInvalidInlineKey} onClick={dialog?.onDone ?? (() => {
            setOpen(false);
            triggerRef.current?.focus({ preventScroll: true });
          })}>
          {t('library.envPicker.done')}
        </Button>
      </div>
    </div>
  </>;

  if (dialog) return (
    <GuideDialog open title={t('library.envPicker.popoverTitle')} hint={t('library.envPicker.popoverSubtitle')} onClose={dialog.onCancel}>
      <div className={styles.dialogFields} data-session-env-popover="">{fields}</div>
    </GuideDialog>
  );

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`${styles.trigger}${className ? ` ${className}` : ''}`}
        data-session-env-trigger=""
        data-variant={variant}
        data-active={counts.total > 0 ? 'true' : undefined}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={triggerText}
        title={t('library.envPicker.triggerTitle')}
        disabled={disabled}
        onClick={(event) => {
          event.stopPropagation();
          setSearch('');
          setOpen((prev) => !prev);
        }}
      >
        <Icon name="sliders" size={13} />
        {!compact && <span>{t('library.envPicker.triggerLabel')}</span>}
        {counts.total > 0 && <span className={styles.triggerBadge}>{counts.total}</span>}
      </button>

      {open && typeof document !== 'undefined' && createPortal(
        <div
          ref={popoverRef}
          role="dialog"
          aria-label={t('library.envPicker.popoverTitle')}
          className={styles.popover}
          data-session-env-popover=""
          style={position ? { top: `${position.top}px`, left: `${position.left}px` } : { visibility: 'hidden' }}
          onMouseDown={(event) => event.stopPropagation()}
        >
          <div className={styles.head}>
            <div className={styles.headRow}>
              <h3 className={styles.headTitle}>{t('library.envPicker.popoverTitle')}</h3>
              <IconButton
                size="sm"
                aria-label={t('common.dialog.close')}
                icon={<Icon name="close" size={14} />}
                onClick={() => setOpen(false)}
              />
            </div>
            <p className={styles.headSub}>{t('library.envPicker.popoverSubtitle')}</p>
          </div>

          {fields}
        </div>,
        portalTarget,
      )}
    </>
  );
}

type MenuEnvironment = {
  scope: string;
  selection: LaunchEnvironmentSelection;
  draft: LaunchEnvironmentSelection | null;
  skipped: string[];
};

/** Per-destination overrides, never shared with another CLI, host or record. Leave untouched
 *  launches to the native default resolver, including changes made while the menu is closed. */
export function useSessionEnvMenu(scope: string) {
  const { t } = useTranslation();
  const empty = useMemo<MenuEnvironment>(() => ({
    scope, selection: emptyEnvironmentSelection(), draft: null, skipped: [],
  }), [scope]);
  const [saved, setSaved] = useState(empty);
  // Discard even a cancelled draft when leaving the destination. Revisiting it starts fresh.
  const state = saved.scope === scope ? saved : empty;
  useLayoutEffect(() => { setSaved(empty); }, [empty]);
  const count = countEnvironmentSelection(state.selection).total;

  function menuItem(disabled: boolean, close?: () => void) {
    return <button type="button" role={close ? undefined : 'menuitem'} aria-haspopup="dialog"
      title={t('library.envPicker.triggerTitle')} disabled={disabled}
      onClick={() => { close?.(); setSaved({ ...state, draft: state.selection }); }}>
      <Icon name="sliders" size={14} />
      <span>{count ? t('library.envPicker.triggerCount', { count }) : t('library.envPicker.triggerLabel')}</span>
    </button>;
  }

  const editor = state.draft && <SessionEnvPicker value={state.draft} skippedProtectedKeys={state.skipped}
    onChange={draft => setSaved(previous => previous.scope === scope && previous.draft ? { ...previous, draft } : previous)}
    dialog={{
      onCancel: () => setSaved({ ...state, draft: null }),
      onDone: () => setSaved({ ...state, selection: state.draft?.explicit ? state.draft : emptyEnvironmentSelection(), draft: null, skipped: [] }),
    }} />;
  return {
    value: state.selection, menuItem, editor,
    noteSkipped: (skipped: string[]) => setSaved(previous => {
      if (previous.scope !== scope || previous.selection !== state.selection) return previous;
      return { ...previous, skipped };
    }),
  };
}
