import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import { ACP_LEGACY_MODEL_CONFIG, type AcpSessionConfig } from '../../../types/acp';
import {
  acpSettings, listboxPlacement, selectableRows, settingLabel, settingRows, settingTriggerLabel, typeaheadRow,
  type AcpSetting, type SettingRow,
} from './composerModel';
import styles from './acpComposer.module.css';

function errorText(value: unknown): string {
  return String((value as { message?: string })?.message ?? value);
}

/** From this many options on, the open list carries a filter field. */
const FILTER_FROM = 8;
/** How tall one option row reads, for the estimate the placement needs. */
const ROW_HEIGHT = 30;

/** Where the open list's button was when it was pressed. Kept as numbers, not as the
 *  node: in the compact menu the trigger unmounts when its list opens (the menu closes),
 *  and a detached node has no position — the list would land in the window's corner. */
type AnchorRect = { top: number; bottom: number; left: number; width: number };

type OpenState = { key: string; filter: string; active: number; anchor: AnchorRect | null };

/**
 * The mode, model and configuration selectors the agent declared, and nothing it did
 * not (see acpSettings for which declaration wins). Each one is a button that shows
 * only the value it holds — its name is the accessible label, the hover text and the
 * heading of its list. The list is the app's own: themed, grouped by what the agent
 * declared, open inside the window, filterable when there are many options, and
 * driven from the keyboard (arrows, first letters, Enter, Escape).
 *
 * A button that has to shrink keeps the part that tells two options apart: a list of
 * models reads "Opus 4.5" and "Opus 5.5", never two truncated common prefixes, and the
 * full name and description are in the hover text and the list. A change shows the new
 * value at once and sends the request; when the agent refuses, the selector returns to
 * the value it had and says why (R11). The host's own config update is the final word,
 * so any later config replaces what is shown. In a narrow pane the selectors fold into
 * one menu that names each setting.
 */
export function AcpSettings({ config, compact, disabled, onSetMode, onSetConfig }: {
  config: AcpSessionConfig;
  compact: boolean;
  disabled: boolean;
  onSetMode: (modeId: string) => Promise<void>;
  onSetConfig: (configId: string, value: string | boolean) => Promise<void>;
}) {
  const { t } = useTranslation();
  const settings = acpSettings(config, ACP_LEGACY_MODEL_CONFIG, { mode: t('sessions.acpModeLabel'), model: t('sessions.acpModelLabel'), thought: t('sessions.acpThoughtLabel') });
  const [shown, setShown] = useState<Record<string, string | boolean>>({});
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [menuOpen, setMenuOpen] = useState(false);
  const [open, setOpen] = useState<OpenState | null>(null);
  const menuId = useId();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const summaryRef = useRef<HTMLButtonElement | null>(null);
  const triggers = useRef(new Map<string, HTMLButtonElement | null>());

  // A config the host published replaces every value shown optimistically: it is
  // either the confirmation or, after a refusal, the original republished.
  useEffect(() => { setShown({}); }, [config]);
  useEffect(() => { if (!compact) setMenuOpen(false); }, [compact]);
  // A setting the agent stopped declaring closes its list.
  useEffect(() => {
    if (open && !settings.some((setting) => setting.key === open.key)) setOpen(null);
    // settings is rebuilt each render; only a vanished key matters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open?.key, settings.map((setting) => setting.key).join('|')]);

  // A press outside closes whatever this control has open. The menu and the list are
  // watched together: in a narrow pane opening a list also closes the menu its button
  // lived in, so a listener that only watched the menu would leave a list open forever.
  // A list dismissed this way leaves the keyboard where the press put it.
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

  const valueOf = (setting: AcpSetting) => (Object.hasOwn(shown, setting.key) ? shown[setting.key] : setting.value);
  const summary = settings
    .filter((setting) => setting.type === 'select')
    .slice(0, 2)
    .map((setting) => settingTriggerLabel(setting, valueOf(setting)))
    .filter(Boolean)
    .join(' · ');
  const openSetting = open ? settings.find((setting) => setting.key === open.key) ?? null : null;

  async function change(setting: AcpSetting, value: string | boolean) {
    if (busy) return;
    setBusy(setting.key);
    setError('');
    setShown((current) => ({ ...current, [setting.key]: value }));
    try {
      if (setting.target.kind === 'mode') await onSetMode(String(value));
      else await onSetConfig(setting.target.configId, value);
    } catch (value) {
      setShown((current) => {
        const next = { ...current };
        delete next[setting.key];
        return next;
      });
      setError(t('sessions.acpSettingFailed', { name: setting.name, reason: errorText(value) }));
    } finally { setBusy(''); }
  }

  function openSettingList(setting: AcpSetting) {
    if (disabled || busy) return;
    // The anchor is read before the menu closes: in the compact pane the button this list
    // belongs to unmounts with the menu, and a detached node has no place to point at.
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

  /** The keyboard goes back where it came from: the button, or the menu's own trigger
   *  when this list was opened from the compact menu that closes with it. */
  function restoreTriggerFocus(key: string | undefined) {
    const node = key ? triggers.current.get(key) : null;
    if (node) node.focus();
    else if (compact) summaryRef.current?.focus();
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

  function trigger(setting: AcpSetting) {
    const value = valueOf(setting);
    const off = disabled || !!busy;
    if (setting.type === 'boolean') {
      return <label key={setting.key} className={styles.setting} data-setting={setting.key} data-type="boolean" title={setting.description ?? undefined}>
        <input
          type="checkbox"
          role="switch"
          className={styles.settingSwitch}
          checked={value === true}
          // The same rule as the selectors' trigger: only an unavailable session really
          // disables the switch, while a change on its way merely marks it busy. A really
          // disabled box drops the keyboard the press was made from; this one keeps it
          // and refuses the change, so the person stays on the control they used.
          disabled={disabled}
          aria-disabled={off ? true : undefined}
          aria-busy={busy === setting.key || undefined}
          onChange={(event) => {
            if (off) {
              // change refuses while busy; keeping the shown value is the whole answer.
              event.preventDefault();
              return;
            }
            void change(setting, event.currentTarget.checked);
          }}
        />
        <span className={styles.settingName}>{setting.name}</span>
      </label>;
    }
    const compactLabel = settingTriggerLabel(setting, value);
    const hover = [t('sessions.acpSettingValue', { name: setting.name, value: settingLabel(setting, value) }), setting.description].filter(Boolean).join('\n');
    return <button
      key={setting.key}
      ref={(node) => { triggers.current.set(setting.key, node); }}
      type="button"
      className={styles.settingTrigger}
      data-setting={setting.key}
      data-value={String(value)}
      // Only an unavailable session disables the button. A change that is on its way
      // makes it unavailable to press (both actions below and change refuse while busy)
      // but keeps it focusable: a disabled button drops the keyboard the list has just
      // returned to it, and the person would have to find the control again.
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
      {/* A thought level is often one character (低 / 中 / 高): inline, the glyph the
          timeline gives thinking says what the value is about. The compact menu names it. */}
      {!compact && setting.category === 'thought_level' && <Icon name="sparkle" size={11} className={styles.settingGlyph} />}
      <span className={styles.settingValue}>{compactLabel}</span>
      <Icon name="chevronDown" size={11} className={styles.settingChevron} />
      <span className={styles.srOnly}>{settingLabel(setting, value)}</span>
    </button>;
  }

  const compactTitle = summary ? t('sessions.acpSettingsSummary', { summary }) : t('sessions.acpSettings');

  return <div ref={rootRef} className={styles.settings} data-acp-settings={compact ? 'menu' : 'inline'}>
    {compact ? <>
      <button
        type="button"
        ref={summaryRef}
        className={summary ? styles.settingsTrigger : styles.iconButton}
        aria-label={t('sessions.acpSettings')}
        title={compactTitle}
        data-summary={summary || undefined}
        aria-haspopup="true"
        aria-expanded={menuOpen}
        aria-controls={menuOpen ? menuId : undefined}
        onClick={() => { setOpen(null); setMenuOpen((value) => !value); }}
        onKeyDown={(event) => { if (event.key === 'Escape' && menuOpen) { event.preventDefault(); setMenuOpen(false); } }}
      >
        <Icon name="sliders" size={13} />
        {summary && <span className={styles.settingsSummary} aria-hidden="true">{summary}</span>}
      </button>
      {menuOpen && <div id={menuId} className={styles.settingsMenu} role="group" aria-label={t('sessions.acpSettings')}>
        {settings.map((setting) => <div key={setting.key} className={styles.settingRow} data-setting={setting.key} data-type={setting.type}>
          <span className={styles.settingName}>{setting.name}</span>
          {trigger(setting)}
        </div>)}
      </div>}
    </> : <div className={styles.settingsInline} role="group" aria-label={t('sessions.acpSettings')}>{settings.map(trigger)}</div>}
    {/* A refusal is said here, outside the menu and the list, so it is read the moment
        the choice comes back — in a narrow pane the menu that held the button is already
        closed, and an error inside it would wait for a second visit to be seen (R19). */}
    {error && <p className={styles.settingsError} role="alert" data-acp-setting-error="">{error}</p>}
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
 * below, with the height limited to the room it has. Group headings come from the
 * agent's own groups; the current option is marked; the filter searches names and
 * descriptions; first letters jump. Nothing here follows the system's own select.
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

  // Options that carry descriptions (agents, models) read better wider: a long description
  // then takes a few lines instead of a narrow column of many.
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
    // A new filter changes the list's height, so its room is measured again.
  }, [anchor, rows.length, filterable, described]);

  // The keyboard enters the list itself: the filter field when there is one (it is the
  // list's own text, so it holds the keys), otherwise the listbox, which carries the
  // active option as its active descendant. A short list has no field, and a list nobody
  // can focus leaves the arrows, Enter, first letters and Escape reaching nothing.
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
    // A key pressed while an input method composes belongs to that composition, not to
    // the list: in the filter field Enter confirms the candidate a person is spelling,
    // and must neither choose the highlighted option nor close the list. The
    // composition's own Escape puts the candidate away instead of the list, and its
    // arrows walk the candidates rather than the options. The same check the input
    // field makes (see AcpComposer); `keyCode` 229 is the older way the same press
    // reports itself.
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    // Escape gives the list up from anywhere inside it, its own close button included.
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    // The other keys below belong to the list itself or to the filter field it owns. The
    // head's close button is reachable with Shift+Tab, and its own Enter or Space is the
    // press that closes the list: a key that bubbled from there — or from any other head
    // control — must never choose the highlighted option, which would change the
    // session's setting instead of closing the list.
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
      // The filter field keeps Home and End for its own caret: in a text a person types,
      // the keys mean the start and the end of that text, not of the list.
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
    // A letter jumps to the next option that starts with it, in either mode: in a list
    // with a filter the field already takes the letters as its query, so only the keys
    // that arrive at the list itself come here.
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
  // Placed against the window, in this pane's own tree so it keeps the pane's theme
  // tokens: a fixed position already escapes the card's clipping.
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
