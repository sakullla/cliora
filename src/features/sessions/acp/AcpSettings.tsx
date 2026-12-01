import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import { ACP_LEGACY_MODEL_CONFIG, type AcpSessionConfig } from '../../../types/acp';
import {
  acpSettings, inlineSettingBudget, isPrimarySettingCategory, listboxPlacement, partitionAcpSettings, selectableRows,
  settingInlineLabel, settingLabel, settingRows, settingTriggerLabel, typeaheadRow,
  type AcpSetting, type SettingRow,
} from './composerModel';
import styles from './acpComposer.module.css';

function errorText(value: unknown): string {
  return String((value as { message?: string })?.message ?? value);
}

/** Minimum comfortable inline pill width so labels never squash into `✦ H...` or `Bypass permiss...`. */
const INLINE_PILL_WIDTH = 128;
/** Reserved width for the "More settings" trigger + gap when settings overflow. */
const MORE_BUTTON_WIDTH = 96;

function fittedInlineBudget(
  settings: readonly AcpSetting[],
  baseBudget: number,
  availableWidth: number | null | undefined,
): number {
  if (baseBudget <= 0 || availableWidth == null || !Number.isFinite(availableWidth)) return baseBudget;
  const primaryCount = settings.filter((setting) => isPrimarySettingCategory(setting.category)).length;
  const secondaryCount = settings.length - primaryCount;
  const noOverflow = primaryCount > 0
    ? (secondaryCount === 0 && primaryCount <= baseBudget)
    : (secondaryCount <= Math.min(baseBudget, 2));
  if (noOverflow && availableWidth >= settings.length * INLINE_PILL_WIDTH) {
    return baseBudget;
  }
  const byRoom = Math.floor(Math.max(0, availableWidth - MORE_BUTTON_WIDTH) / INLINE_PILL_WIDTH);
  return Math.min(baseBudget, byRoom);
}

/** From this many options on, the open list carries a filter field. */
const FILTER_FROM = 8;
/** How tall one option row reads, for the estimate the placement needs. */
const ROW_HEIGHT = 30;

/** Where the open list's button was when it was pressed. Kept as numbers, not as the
 *  node: in a folded menu the trigger unmounts when its list opens (the menu closes),
 *  and a detached node has no position — the list would land in the window's corner. */
type AnchorRect = { top: number; bottom: number; left: number; width: number };

type OpenState = { key: string; filter: string; active: number; anchor: AnchorRect | null };

/**
 * Capability-driven session selectors declared by the agent (R8, R19):
 * - High-priority protocol categories (`mode`, `model`, `thought_level`) stay inline
 *   up to the live width budget; extra negotiated options fold cleanly into a unified
 *   "More settings" popover with an active badge when non-default choices are enabled.
 * - Generic select values (`Off`/`On`/`Default`/`Auto`) and binary selects always include
 *   the setting name inline so no ambiguous unlabeled `Off v` pills appear.
 * - Narrow panes fold all selectors into the compact summary menu trigger.
 */
export function AcpSettings({ config, compact, containerWidth, availableWidth, disabled, onSetMode, onSetConfig, onError }: {
  config: AcpSessionConfig;
  compact: boolean;
  /** Live composer width used to adapt the inline selector budget. */
  containerWidth?: number | null;
  /** Measured width remaining for selectors after tool buttons and right-side controls (R8). */
  availableWidth?: number | null;
  disabled: boolean;
  onSetMode: (modeId: string) => Promise<void>;
  onSetConfig: (configId: string, value: string | boolean) => Promise<void>;
  /** Optional sink so the composer renders setting errors below the single-row action bar. */
  onError?: (message: string) => void;
}) {
  const { t } = useTranslation();
  const settings = acpSettings(config, ACP_LEGACY_MODEL_CONFIG, {
    mode: t('sessions.acpModeLabel'),
    model: t('sessions.acpModelLabel'),
    thought: t('sessions.acpThoughtLabel'),
  });
  const [shown, setShown] = useState<Record<string, string | boolean>>({});
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [menuOpen, setMenuOpen] = useState(false);
  const [open, setOpen] = useState<OpenState | null>(null);
  const menuId = useId();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const summaryRef = useRef<HTMLButtonElement | null>(null);
  const triggers = useRef(new Map<string, HTMLButtonElement | null>());

  const valueOf = (setting: AcpSetting) => (Object.hasOwn(shown, setting.key) ? shown[setting.key] : setting.value);
  const budget = fittedInlineBudget(settings, inlineSettingBudget(containerWidth, compact), availableWidth);
  const { inline, overflow, overflowActiveCount } = partitionAcpSettings(settings, budget, valueOf);
  const menuOnly = compact || inline.length === 0;
  const hasPopover = menuOnly || overflow.length > 0;

  // A config the host published replaces every value shown optimistically.
  useEffect(() => { setShown({}); }, [config]);
  useEffect(() => { if (!hasPopover) setMenuOpen(false); }, [hasPopover]);
  // A setting the agent stopped declaring closes its list.
  useEffect(() => {
    if (open && !settings.some((setting) => setting.key === open.key)) setOpen(null);
    // settings is rebuilt each render; only a vanished key matters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open?.key, settings.map((setting) => setting.key).join('|')]);

  const listOpen = !!open;
  useEffect(() => {
    if (!menuOpen && !listOpen) return;
    const close = (event: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setMenuOpen(false);
        setOpen(null);
      }
    };
    document.addEventListener('pointerdown', close, true);
    return () => document.removeEventListener('pointerdown', close, true);
  }, [menuOpen, listOpen]);

  if (!settings.length) return null;

  const summary = settings
    .filter((setting) => setting.type === 'select')
    .slice(0, 2)
    .map((setting) => settingTriggerLabel(setting, valueOf(setting)))
    .filter(Boolean)
    .join(' · ');
  const openSetting = open ? settings.find((setting) => setting.key === open.key) ?? null : null;

  function reportError(message: string) {
    setError(message);
    onError?.(message);
  }

  async function change(setting: AcpSetting, value: string | boolean) {
    if (busy) return;
    setBusy(setting.key);
    reportError('');
    setShown((current) => ({ ...current, [setting.key]: value }));
    try {
      if (setting.target.kind === 'mode') await onSetMode(String(value));
      else await onSetConfig(setting.target.configId, value);
    } catch (reason) {
      setShown((current) => {
        const next = { ...current };
        delete next[setting.key];
        return next;
      });
      reportError(t('sessions.acpSettingFailed', { name: setting.name, reason: errorText(reason) }));
    } finally { setBusy(''); }
  }

  function openSettingList(setting: AcpSetting) {
    if (disabled || busy) return;
    const node = triggers.current.get(setting.key) ?? null;
    const rect = node?.getBoundingClientRect();
    setMenuOpen(false);
    setOpen({
      key: setting.key,
      filter: '',
      active: -1,
      anchor: rect ? { top: rect.top, bottom: rect.bottom, left: rect.left, width: rect.width } : null,
    });
  }

  /** The keyboard goes back where it came from: the inline trigger button, or the
   *  menu / "More settings" trigger when the list was opened from a folded popover. */
  function restoreTriggerFocus(key: string | undefined) {
    const node = key ? triggers.current.get(key) : null;
    if (node) node.focus();
    else summaryRef.current?.focus();
  }

  function closeList() {
    const key = open?.key;
    setOpen(null);
    restoreTriggerFocus(key);
  }

  function choose(setting: AcpSetting, value: string) {
    setOpen(null);
    restoreTriggerFocus(setting.key);
    void change(setting, value);
  }

  function trigger(setting: AcpSetting, inMenu: boolean) {
    const value = valueOf(setting);
    const off = disabled || !!busy;
    if (setting.type === 'boolean') {
      const checked = value === true;
      return <label
        key={setting.key}
        className={styles.setting}
        data-setting={setting.key}
        data-type="boolean"
        data-checked={checked || undefined}
        title={setting.description ?? undefined}
      >
        <input
          type="checkbox"
          role="switch"
          className={styles.settingSwitch}
          checked={checked}
          disabled={disabled}
          aria-label={inMenu ? setting.name : undefined}
          aria-disabled={off ? true : undefined}
          aria-busy={busy === setting.key || undefined}
          onChange={(event) => {
            if (off) {
              event.preventDefault();
              return;
            }
            void change(setting, event.currentTarget.checked);
          }}
        />
        <span className={styles.settingName}>{inMenu ? t(checked ? 'sessions.acpSettingOn' : 'sessions.acpSettingOff') : setting.name}</span>
      </label>;
    }
    const inlineDisplay = inMenu
      ? { text: settingTriggerLabel(setting, value), includesName: false }
      : settingInlineLabel(setting, value);
    const hover = [t('sessions.acpSettingValue', { name: setting.name, value: settingLabel(setting, value) }), setting.description].filter(Boolean).join('\n');
    return <button
      key={setting.key}
      ref={(node) => { triggers.current.set(setting.key, node); }}
      type="button"
      className={styles.settingTrigger}
      data-setting={setting.key}
      data-value={String(value)}
      data-named={inlineDisplay.includesName || undefined}
      disabled={disabled}
      aria-disabled={busy ? true : undefined}
      aria-label={setting.name}
      aria-haspopup="listbox"
      aria-expanded={open?.key === setting.key}
      title={hover}
      aria-busy={busy === setting.key || undefined}
      onClick={() => openSettingList(setting)}
      onKeyDown={(event) => {
        if (event.key === 'ArrowDown' || event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          openSettingList(setting);
        }
      }}
    >
      {!inMenu && !inlineDisplay.includesName && setting.category === 'thought_level' && <Icon name="sparkle" size={11} className={styles.settingGlyph} />}
      <span className={styles.settingValue}>{inlineDisplay.text}</span>
      <Icon name="chevronDown" size={11} className={styles.settingChevron} />
      <span className={styles.srOnly}>{settingLabel(setting, value)}</span>
    </button>;
  }

  const compactTitle = summary ? t('sessions.acpSettingsSummary', { summary }) : t('sessions.acpSettings');
  const moreTitle = overflowActiveCount > 0
    ? t('sessions.acpSettingsMoreActive', { active: overflowActiveCount })
    : t('sessions.acpSettingsMoreHint', { count: overflow.length });
  const popoverSettings = menuOnly ? settings : overflow;

  return <div ref={rootRef} className={styles.settings} data-acp-settings={menuOnly ? 'menu' : 'inline'}>
    {menuOnly ? <>
      <button
        type="button"
        ref={summaryRef}
        className={summary ? styles.settingsTrigger : styles.iconButton}
        aria-label={t('sessions.acpSettings')}
        title={compactTitle}
        data-summary={summary || undefined}
        data-active-count={overflowActiveCount || undefined}
        aria-haspopup="true"
        aria-expanded={menuOpen}
        aria-controls={menuOpen ? menuId : undefined}
        onClick={() => { setOpen(null); setMenuOpen((value) => !value); }}
        onKeyDown={(event) => { if (event.key === 'Escape' && menuOpen) { event.preventDefault(); setMenuOpen(false); } }}
      >
        <Icon name="sliders" size={13} />
        {summary && <span className={styles.settingsSummary} aria-hidden="true">{summary}</span>}
        {overflowActiveCount > 0 && <span className={styles.settingsMoreDot} aria-hidden="true" />}
      </button>
    </> : <div className={styles.settingsInline} role="group" aria-label={t('sessions.acpSettings')}>
      {inline.map((setting) => trigger(setting, false))}
      {overflow.length > 0 && <button
        type="button"
        ref={summaryRef}
        className={styles.settingsMoreButton}
        data-acp-settings-more=""
        data-active-count={overflowActiveCount || undefined}
        aria-label={t('sessions.acpSettingsMore')}
        title={moreTitle}
        aria-haspopup="true"
        aria-expanded={menuOpen}
        aria-controls={menuOpen ? menuId : undefined}
        onClick={() => { setOpen(null); setMenuOpen((value) => !value); }}
        onKeyDown={(event) => { if (event.key === 'Escape' && menuOpen) { event.preventDefault(); setMenuOpen(false); } }}
      >
        <Icon name="sliders" size={12} />
        <span className={styles.settingsMoreLabel}>{t('sessions.acpSettingsMore')}</span>
        {overflowActiveCount > 0 && <span className={styles.settingsMoreBadge} data-acp-settings-more-badge="" aria-hidden="true">{overflowActiveCount}</span>}
      </button>}
    </div>}
    {menuOpen && popoverSettings.length > 0 && <div
      id={menuId}
      className={styles.settingsMenu}
      data-acp-settings-popover=""
      role="group"
      aria-label={menuOnly ? t('sessions.acpSettings') : t('sessions.acpSettingsMore')}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          setMenuOpen(false);
          summaryRef.current?.focus();
        }
      }}
    >
      {popoverSettings.map((setting) => <div key={setting.key} className={styles.settingRow} data-setting={setting.key} data-type={setting.type}>
        <span className={styles.settingName} title={setting.description ?? undefined}>{setting.name}</span>
        {trigger(setting, true)}
      </div>)}
    </div>}
    {!onError && error && <p className={styles.settingsError} role="alert" data-acp-setting-error="">{error}</p>}
    {open && openSetting && <SettingListbox
      setting={openSetting}
      value={valueOf(openSetting)}
      state={open}
      anchor={open.anchor}
      onFilter={(filter) => setOpen((current) => (current ? { ...current, filter, active: -1 } : current))}
      onActive={(active) => setOpen((current) => (current ? { ...current, active } : current))}
      onChoose={(value) => choose(openSetting, value)}
      onClose={closeList}
    />}
  </div>;
}

/**
 * One selector's open list, fixed against the window so it is not clipped by the input
 * card and can be placed inside it: below its button, or above it when there is no room
 * below, with the height limited to the room it has.
 */
function SettingListbox({ setting, value, state, anchor, onFilter, onActive, onChoose, onClose }: {
  setting: AcpSetting;
  value: string | boolean;
  state: OpenState;
  anchor: AnchorRect | null;
  onFilter: (filter: string) => void;
  onActive: (index: number) => void;
  onChoose: (value: string) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const listId = useId();
  const listRef = useRef<HTMLDivElement | null>(null);
  const fieldRef = useRef<HTMLInputElement | null>(null);
  const [placement, setPlacement] = useState<{ top: number; left: number; placement: 'below' | 'above'; maxHeight: number; width: number } | null>(null);
  const rows = settingRows(setting, value, state.filter);
  const selectable = selectableRows(rows);
  const filterable = setting.options.length >= FILTER_FROM;
  const active = state.active >= 0 && selectable.includes(state.active)
    ? state.active
    : selectable.find((index) => rows[index].current) ?? selectable[0] ?? -1;

  const described = setting.options.some((option) => !!option.description);
  useLayoutEffect(() => {
    if (!anchor) return undefined;
    const place = () => {
      const floor = described ? 320 : 220;
      const width = Math.min(Math.max(anchor.width, floor), Math.max(220, window.innerWidth - 24));
      const height = Math.min(360, rows.length * ROW_HEIGHT + (filterable ? 34 : 0) + 44);
      setPlacement(listboxPlacement({
        anchor,
        popup: { width, height },
        viewport: { width: window.innerWidth, height: window.innerHeight },
      }));
    };
    place();
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  }, [anchor, rows.length, filterable, described]);

  useEffect(() => {
    if (filterable) fieldRef.current?.focus();
    else listRef.current?.focus();
  }, [filterable]);

  useEffect(() => {
    const option = listRef.current?.querySelector<HTMLElement>('[data-active="true"]');
    option?.scrollIntoView({ block: 'nearest' });
  }, [setting.key, state.filter]);

  function moveActive(index: number) {
    onActive(index);
    listRef.current?.querySelector<HTMLElement>(`[id="${optionIds(index)}"]`)?.scrollIntoView({ block: 'nearest' });
  }

  function key(event: ReactKeyboardEvent<HTMLElement>) {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    const fromField = event.target === fieldRef.current;
    if (!fromField && event.target !== listRef.current) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (!selectable.length) return;
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      const at = selectable.indexOf(active);
      const next = selectable[(Math.max(0, at) + step + selectable.length) % selectable.length];
      moveActive(next);
      return;
    }
    if (event.key === 'Home' || event.key === 'End') {
      if (fromField) return;
      if (!selectable.length) return;
      event.preventDefault();
      moveActive(event.key === 'Home' ? selectable[0] : selectable[selectable.length - 1]);
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      if (active >= 0 && rows[active]?.kind === 'option') onChoose(rows[active].value);
      return;
    }
    if (!fromField && event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
      const next = typeaheadRow(rows, active, event.key);
      if (next >= 0) {
        event.preventDefault();
        moveActive(next);
      }
    }
  }

  if (!anchor) return null;
  const box = placement ?? { top: 0, left: 0, placement: 'below' as const, maxHeight: 320, width: 240 };
  const optionIds = (index: number) => `${listId}-option-${index}`;
  return <div
    className={styles.picker}
    data-acp-picker={setting.key}
    data-placement={box.placement}
    style={{ top: box.top, left: box.left, width: box.width, maxHeight: box.maxHeight }}
    role="presentation"
    onKeyDown={key}
  >
    <div className={styles.pickerHead}>
      <strong className={styles.pickerTitle}>{setting.name}</strong>
      <button type="button" className={styles.pickerClose} aria-label={t('sessions.acpPickerClose')} title={t('sessions.acpPickerClose')} onClick={onClose}>
        <Icon name="close" size={11} />
      </button>
    </div>
    {filterable && <div className={styles.pickerFilterWrap}>
      <div className={styles.pickerFilterBox} data-field-frame="">
        <Icon name="search" size={12} className={styles.pickerFilterGlyph} />
        <input
          ref={fieldRef}
          type="text"
          className={styles.pickerFilter}
          value={state.filter}
          aria-label={t('sessions.acpPickerFilterLabel', { name: setting.name })}
          aria-controls={listId}
          aria-activedescendant={active >= 0 ? optionIds(active) : undefined}
          placeholder={t('sessions.acpPickerFilter')}
          role="combobox"
          aria-expanded="true"
          aria-autocomplete="list"
          onChange={(event) => onFilter(event.currentTarget.value)}
        />
        {state.filter && <button
          type="button"
          className={styles.pickerFilterClear}
          data-acp-picker-clear=""
          aria-label={t('sessions.acpPickerFilterClear')}
          title={t('sessions.acpPickerFilterClear')}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            onFilter('');
            fieldRef.current?.focus();
          }}
        >
          <Icon name="close" size={10} />
        </button>}
      </div>
    </div>}
    <div
      ref={listRef}
      id={listId}
      className={styles.pickerList}
      role="listbox"
      aria-label={setting.name}
      aria-activedescendant={!filterable && active >= 0 ? optionIds(active) : undefined}
      tabIndex={filterable ? -1 : 0}
    >
      {rows.map((row: SettingRow, index) => row.kind === 'group'
        ? <p key={`${row.value}-${index}`} className={styles.pickerGroup} role="presentation">{row.label}</p>
        : <div
          key={`${row.value}-${index}`}
          id={optionIds(index)}
          role="option"
          aria-selected={row.current}
          data-active={index === active || undefined}
          data-value={row.value}
          className={styles.pickerOption}
          onMouseDown={(event) => event.preventDefault()}
          onMouseMove={() => onActive(index)}
          onClick={() => onChoose(row.value)}
        >
          <span className={styles.pickerCheck} aria-hidden="true">{row.current && <Icon name="check" size={11} />}</span>
          <span className={styles.pickerCopy}>
            <span className={styles.pickerLabel} title={row.label}>{row.runs.map((run, key) => run.hit ? <mark key={key}>{run.text}</mark> : run.text)}</span>
            {row.description && <span className={styles.pickerDetail} title={row.description}>{row.description}</span>}
          </span>
        </div>)}
      {!rows.some((row) => row.kind === 'option') && <p className={styles.pickerEmpty} role="status">{t('sessions.acpPickerEmpty')}</p>}
    </div>
  </div>;
}
