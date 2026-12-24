import { useContext, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import { ACP_LEGACY_MODEL_CONFIG, type AcpPermissionProfile, type AcpSessionConfig } from '../../../types/acp';
import {
  acpSettings, binarySwitchInfo, compactSettingsSummary, customSettingControlKind, isPrimarySettingCategory,
  listboxPlacement, partitionAcpSettings, selectableRows, settingInlineLabel, settingLabel, settingRows,
  settingTriggerLabel, typeaheadRow,
  type AcpSetting, type SettingRow,
} from './composerModel';
import { AcpAutoApproveContext } from './AcpAutoApproval';
import styles from './acpComposer.module.css';

function errorText(value: unknown): string {
  return String((value as { message?: string })?.message ?? value);
}

/** From this many options on, the open list carries a filter field. */
const FILTER_FROM = 8;
/** How tall one compact option row reads, for the initial estimate. */
const ROW_HEIGHT = 30;
/** How tall one described option row reads, for the initial estimate. */
const DESCRIBED_ROW_HEIGHT = 56;

/** Where the open list's button was when it was pressed. Kept as numbers, not as the
 *  node: in a folded menu the trigger unmounts when its list opens (the menu closes),
 *  and a detached node has no position — the list would land in the window's corner. */
type AnchorRect = { top: number; bottom: number; left: number; width: number };

type OpenState = { key: string; filter: string; group: string; active: number; anchor: AnchorRect | null; fromPopover: boolean };

/**
 * Streamlined session controls: fixed core inline pills (mode, model, auto-approve)
 * plus a clean overflow popover for extra negotiated options; collapses to a single
 * compact menu trigger on narrow panes.
 */
export function AcpSettings({ config, compact, inlineBudget = 2, summaryHidden = false, disabled, onSetMode, onSetConfig, onError }: {
  config: AcpSessionConfig;
  compact: boolean;
  /** How many primary pickers the row has room for (at most 2); the rest fold into the more menu. */
  inlineBudget?: number;
  /** A folded row too narrow for the summary shows only the menu's icon; the summary stays in its hover text. */
  summaryHidden?: boolean;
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
  const [menuFilter, setMenuFilter] = useState('');
  const [open, setOpen] = useState<OpenState | null>(null);
  const [menuStyle, setMenuStyle] = useState<CSSProperties | null>(null);
  const menuId = useId();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const summaryRef = useRef<HTMLButtonElement | null>(null);
  const menuFilterRef = useRef<HTMLInputElement | null>(null);
  const triggers = useRef(new Map<string, HTMLButtonElement | null>());

  const valueOf = (setting: AcpSetting) => (Object.hasOwn(shown, setting.key) ? shown[setting.key] : setting.value);
  // Core inline budget: up to 2 primary pills (mode, model) inline on standard width, fewer when
  // the composer measures that its action row has no room, and the compact menu on narrow panes.
  const budget = compact ? 0 : Math.max(0, Math.min(2, inlineBudget));
  const { inline, overflow, overflowActiveCount } = partitionAcpSettings(settings, budget, valueOf);
  const autoApprove = useContext(AcpAutoApproveContext);
  const menuOnly = compact || (inline.length === 0 && !autoApprove);
  const hasProfileSelector = !!autoApprove?.setProfile;
  const hasPopover = menuOnly || overflow.length > 0 || hasProfileSelector;
  const popoverSettings = menuOnly ? settings : overflow;
  const densePopover = popoverSettings.length >= 6;

  // A config the host published replaces every value shown optimistically.
  useEffect(() => { setShown({}); }, [config]);
  useEffect(() => { if (!hasPopover) setMenuOpen(false); }, [hasPopover]);
  useEffect(() => {
    if (!menuOpen) {
      setMenuFilter('');
      return;
    }
    if (densePopover) {
      requestAnimationFrame(() => menuFilterRef.current?.focus({ preventScroll: true }));
    }
  }, [menuOpen, densePopover]);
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

  const hasDescribedCustom = popoverSettings.some(
    (setting) => !isPrimarySettingCategory(setting.category) && (!!setting.description || setting.options.some((option) => !!option.description)),
  );

  // Anchor the settings popover directly to its trigger button in viewport coordinates so it
  // sits cleanly above the composer action bar and never clips off any screen edge.
  useLayoutEffect(() => {
    if (!menuOpen) {
      setMenuStyle(null);
      return undefined;
    }
    const place = () => {
      const button = summaryRef.current;
      if (!button) return;
      const rect = button.getBoundingClientRect();
      const margin = 12;
      const gap = 8;
      const preferredWidth = densePopover ? 432 : hasDescribedCustom ? 368 : 332;
      const width = Math.min(preferredWidth, Math.max(220, window.innerWidth - margin * 2));
      const left = Math.min(Math.max(margin, rect.left), Math.max(margin, window.innerWidth - width - margin));
      const aboveRoom = rect.top - margin - gap;
      const belowRoom = window.innerHeight - rect.bottom - margin - gap;
      const capHeight = densePopover ? 520 : 460;
      const next: CSSProperties = (aboveRoom >= 160 || aboveRoom >= belowRoom)
        ? {
          position: 'fixed',
          left,
          bottom: Math.max(margin, window.innerHeight - rect.top + gap),
          top: 'auto',
          width,
          maxHeight: Math.min(capHeight, Math.max(120, aboveRoom)),
        }
        : {
          position: 'fixed',
          left,
          top: rect.bottom + gap,
          bottom: 'auto',
          width,
          maxHeight: Math.min(capHeight, Math.max(120, belowRoom)),
        };
      setMenuStyle((current) => (
        current
        && current.left === next.left
        && current.top === next.top
        && current.bottom === next.bottom
        && current.width === next.width
        && current.maxHeight === next.maxHeight
      ) ? current : next);
    };
    const onScroll = (event: Event) => {
      if (event.target instanceof Node && menuRef.current?.contains(event.target)) return;
      place();
    };
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [menuOpen, densePopover, hasDescribedCustom, popoverSettings.length]);

  if (!settings.length && !autoApprove) return null;

  const summary = settings
    .filter((setting) => setting.type === 'select')
    .slice(0, 2)
    .map((setting) => settingTriggerLabel(setting, valueOf(setting)))
    .filter(Boolean)
    .join(' · ');
  const compactSummary = compactSettingsSummary(settings, valueOf);
  const shownSummary = summaryHidden ? '' : summary;
  /** On a folded row the switch moves into the menu only while it is off: auto-approve
   *  that is on stays in sight as a compact icon (D10). */
  const autoApproveInMenu = menuOnly && !!autoApprove && !autoApprove.enabled;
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

  function openSettingList(setting: AcpSetting, fromPopover = false) {
    if (disabled || busy) return;
    const node = triggers.current.get(setting.key) ?? null;
    const rect = (fromPopover ? summaryRef.current ?? node : node)?.getBoundingClientRect();
    setMenuOpen(false);
    setOpen({
      key: setting.key,
      filter: '',
      group: '',
      active: -1,
      anchor: rect ? { top: rect.top, bottom: rect.bottom, left: rect.left, width: rect.width } : null,
      fromPopover,
    });
  }

  function backToPopover() {
    setOpen(null);
    setMenuOpen(true);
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
      onClick={() => openSettingList(setting, inMenu)}
      onKeyDown={(event) => {
        if (event.key === 'ArrowDown' || event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          openSettingList(setting, inMenu);
        }
      }}
    >
      {!inMenu && !inlineDisplay.includesName && setting.category === 'thought_level' && <Icon name="sparkle" size={11} className={styles.settingGlyph} />}
      <span className={styles.settingValue} data-setting-value="">{inlineDisplay.text}</span>
      <Icon name="chevronDown" size={11} className={styles.settingChevron} />
      <span className={styles.srOnly}>{settingLabel(setting, value)}</span>
    </button>;
  }

  function renderPopoverSetting(setting: AcpSetting) {
    // Primary protocol categories folded in narrow menu-only mode keep their listbox triggers.
    if (isPrimarySettingCategory(setting.category)) {
      return <div key={setting.key} className={styles.settingRow} data-setting={setting.key} data-type={setting.type}>
        <div className={styles.settingRowCopy}>
          <span className={styles.settingRowTitleWrap}>
            <span className={styles.settingRowTitle} title={setting.description ?? undefined}>{setting.name}</span>
            {setting.options.length >= FILTER_FROM && <span className={styles.settingCountChip}>{setting.options.length}</span>}
          </span>
          {setting.description && <span className={styles.settingRowDesc} title={setting.description}>{setting.description}</span>}
        </div>
        {trigger(setting, true)}
      </div>;
    }

    const value = valueOf(setting);
    const off = disabled || !!busy;
    const kind = customSettingControlKind(setting);

    if (kind === 'switch') {
      const info = binarySwitchInfo(setting, value);
      if (info) {
        const stateLabel = info.currentLabel ?? t(info.checked ? 'sessions.acpSettingOn' : 'sessions.acpSettingOff');
        return <label
          key={setting.key}
          className={styles.customSwitchRow}
          data-setting={setting.key}
          data-type={setting.type}
          data-control="switch"
          data-checked={info.checked || undefined}
          title={setting.description ?? undefined}
        >
          <span className={styles.settingRowCopy}>
            <span className={styles.settingRowTitle}>{setting.name}</span>
            {setting.description && <span className={styles.settingRowDesc} title={setting.description}>{setting.description}</span>}
          </span>
          <span className={styles.customSwitchControl}>
            <span className={styles.customSwitchState}>{stateLabel}</span>
            <input
              type="checkbox"
              role="switch"
              className={styles.settingSwitch}
              checked={info.checked}
              disabled={disabled}
              aria-label={setting.name}
              aria-disabled={off ? true : undefined}
              aria-busy={busy === setting.key || undefined}
              onChange={(event) => {
                if (off) {
                  event.preventDefault();
                  return;
                }
                void change(setting, event.currentTarget.checked ? info.onValue : info.offValue);
              }}
            />
          </span>
        </label>;
      }
    }

    if (kind === 'segment' || kind === 'cards') {
      const currentValue = String(value);
      const stepOption = (index: number, delta: -1 | 1, container: HTMLElement | null) => {
        if (off || !setting.options.length) return;
        const nextIndex = (index + delta + setting.options.length) % setting.options.length;
        const nextOption = setting.options[nextIndex];
        if (!nextOption) return;
        const buttons = container?.querySelectorAll<HTMLButtonElement>('[role="radio"]');
        buttons?.[nextIndex]?.focus();
        if (nextOption.value !== currentValue) void change(setting, nextOption.value);
      };
      return <div
        key={setting.key}
        className={styles.customOptionSection}
        data-setting={setting.key}
        data-type={setting.type}
        data-control={kind}
      >
        <div className={styles.settingRowCopy}>
          <span className={styles.settingRowTitle}>{setting.name}</span>
          {setting.description && <span className={styles.settingRowDesc} title={setting.description}>{setting.description}</span>}
        </div>
        <div
          className={kind === 'segment' ? styles.customSegmentTrack : styles.customChoiceList}
          // Two columns only for bare names: a description needs the full width to stay inside its card.
          data-columns={kind === 'cards' && setting.options.length >= 2 && !setting.options.some((option) => option.description) ? '2' : undefined}
          role="radiogroup"
          aria-label={setting.name}
        >
          {setting.options.map((option, index) => {
            const selected = option.value === currentValue;
            return <button
              key={option.value}
              type="button"
              role="radio"
              aria-checked={selected}
              className={kind === 'segment' ? styles.customSegmentOption : styles.customChoiceCard}
              data-value={option.value}
              data-selected={selected || undefined}
              disabled={disabled}
              aria-disabled={busy ? true : undefined}
              aria-busy={busy === setting.key && selected ? true : undefined}
              title={option.description ? `${option.name} — ${option.description}` : option.name}
              onClick={() => {
                if (off || selected) return;
                void change(setting, option.value);
              }}
              onKeyDown={(event) => {
                const container = event.currentTarget.parentElement;
                if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
                  event.preventDefault();
                  stepOption(index, 1, container);
                } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
                  event.preventDefault();
                  stepOption(index, -1, container);
                }
              }}
            >
              {kind === 'segment'
                ? <>
                  {selected && <Icon name="check" size={11} className={styles.customChoiceCheck} />}
                  <span className={styles.customSegmentLabel}>{option.name}</span>
                </>
                : <>
                  <span className={styles.customChoiceIndicator} aria-hidden="true">
                    {selected && <Icon name="check" size={11} />}
                  </span>
                  <span className={styles.customChoiceCopy}>
                    <span className={styles.customChoiceName}>{option.name}</span>
                    {option.description && <span className={styles.customChoiceDesc}>{option.description}</span>}
                  </span>
                </>}
            </button>;
          })}
        </div>
      </div>;
    }

    // Long custom select (5+ choices, e.g. Claude Code agents/models): clean trigger row
    // with option count badge opening the enhanced searchable SettingListbox.
    return <div key={setting.key} className={styles.settingRow} data-setting={setting.key} data-type={setting.type} data-control="listbox">
      <div className={styles.settingRowCopy}>
        <span className={styles.settingRowTitleWrap}>
          <span className={styles.settingRowTitle} title={setting.description ?? undefined}>{setting.name}</span>
          {setting.options.length >= 5 && <span className={styles.settingCountChip}>{setting.options.length}</span>}
        </span>
        {setting.description && <span className={styles.settingRowDesc} title={setting.description}>{setting.description}</span>}
      </div>
      {trigger(setting, true)}
    </div>;
  }

  /** The auto-approve switch as a pill: labelled inline, an icon on a folded row. */
  function autoApprovePill(iconOnly: boolean) {
    if (!autoApprove || !autoApprove.canAutoYolo) return null;
    return <button
      type="button"
      className={styles.settingPill}
      data-acp-auto-approve-pill=""
      data-compact={iconOnly || undefined}
      data-active={autoApprove.enabled || undefined}
      aria-pressed={autoApprove.enabled}
      aria-busy={autoApprove.busy || undefined}
      aria-label={iconOnly ? t('sessions.acpAutoApprove') : undefined}
      disabled={disabled || autoApprove.busy}
      title={t('sessions.acpAutoApproveHint')}
      onClick={() => {
        void autoApprove.toggle(!autoApprove.enabled).catch((reason) => {
          reportError(t('sessions.acpAutoApproveFailed', { reason: errorText(reason) }));
        });
      }}
    >
      <Icon name="shield" size={12} />
      {!iconOnly && <span>{t('sessions.acpAutoApprove')}</span>}
    </button>;
  }

  /** Compact indicator pill shown whenever `workspace_safe` is active or session is YOLO-locked. */
  function permissionProfilePill() {
    if (!autoApprove?.setProfile) return null;
    const current = autoApprove.profile ?? (autoApprove.enabled ? 'auto_yolo' : 'manual');
    if (current !== 'workspace_safe' && !autoApprove.locked) return null;
    return <button
      type="button"
      className={styles.settingPill}
      data-acp-permission-profile-pill={current}
      data-active="true"
      data-locked={autoApprove.locked || undefined}
      disabled={disabled || autoApprove.busy}
      title={autoApprove.locked
        ? t('sessions.acpPermissionProfileLockedHint')
        : t(`sessions.acpPermissionProfileDesc_${current}`)}
      onClick={() => { setOpen(null); setMenuOpen((value) => !value); }}
    >
      <Icon name="shield" size={12} />
      <span>{t(`sessions.acpPermissionProfile_${current}`)}</span>
    </button>;
  }

  /** 3-tier shared-service permission profile selector (R14). */
  function renderPermissionProfileSelector() {
    if (!autoApprove?.setProfile) return null;
    const current: AcpPermissionProfile = autoApprove.profile ?? (autoApprove.enabled ? 'auto_yolo' : 'manual');
    const locked = !!autoApprove.locked;
    const canAutoYolo = autoApprove.canAutoYolo !== false;
    const profiles: readonly AcpPermissionProfile[] = ['manual', 'workspace_safe', 'auto_yolo'];
    return <div
      className={styles.customOptionSection}
      data-acp-permission-profile-group=""
      data-current-profile={current}
      data-locked={locked || undefined}
    >
      <div className={styles.settingRowCopy}>
        <span className={styles.settingRowTitle}>{t('sessions.acpPermissionProfileLabel')}</span>
        <span className={styles.settingRowDesc}>
          {locked
            ? t('sessions.acpPermissionProfileLockedHint')
            : !canAutoYolo
              ? t('sessions.acpPermissionProfileYoloUnavailableHint')
              : t('sessions.acpPermissionProfileHint')}
        </span>
      </div>
      <div className={styles.customSegmentTrack} role="radiogroup" aria-label={t('sessions.acpPermissionProfileLabel')}>
        {profiles.map((tier) => {
          const selected = current === tier;
          const tierDisabled = disabled || autoApprove.busy || locked || (tier === 'auto_yolo' && !canAutoYolo);
          return <button
            key={tier}
            type="button"
            role="radio"
            aria-checked={selected}
            className={styles.customSegmentOption}
            data-profile-option={tier}
            data-selected={selected || undefined}
            disabled={tierDisabled}
            title={tier === 'auto_yolo' && !canAutoYolo
              ? t('sessions.acpPermissionProfileYoloUnavailableHint')
              : t(`sessions.acpPermissionProfileDesc_${tier}`)}
            onClick={() => {
              if (tierDisabled || selected || !autoApprove.setProfile) return;
              void autoApprove.setProfile(tier).catch((reason) => {
                reportError(t('sessions.acpPermissionProfileFailed', { reason: errorText(reason) }));
              });
            }}
          >
            {selected && <Icon name="check" size={11} className={styles.customChoiceCheck} />}
            <span className={styles.customSegmentLabel}>{t(`sessions.acpPermissionProfile_${tier}`)}</span>
          </button>;
        })}
      </div>
    </div>;
  }

  const compactTitle = summary ? t('sessions.acpSettingsSummary', { summary }) : t('sessions.acpSettings');
  const moreTitle = overflowActiveCount > 0
    ? t('sessions.acpSettingsMoreActive', { active: overflowActiveCount })
    : t('sessions.acpSettingsMoreHint', { count: overflow.length });

  return <div ref={rootRef} className={styles.settings} data-acp-settings={menuOnly ? 'menu' : 'inline'}>
    {menuOnly ? <>
      <button
        type="button"
        ref={summaryRef}
        className={shownSummary ? styles.settingsTrigger : styles.iconButton}
        aria-label={t('sessions.acpSettings')}
        title={compactTitle}
        data-summary={shownSummary || undefined}
        data-thought-lead={(shownSummary && compactSummary.thoughtLead) || undefined}
        data-active-count={overflowActiveCount || undefined}
        aria-haspopup="true"
        aria-expanded={menuOpen}
        aria-controls={menuOpen ? menuId : undefined}
        onClick={() => { setOpen(null); setMenuOpen((value) => !value); }}
        onKeyDown={(event) => { if (event.key === 'Escape' && menuOpen) { event.preventDefault(); setMenuOpen(false); } }}
      >
        {/* The thought level keeps its sparkle when the row folds (D10); the sliders
            glyph leads only when the summary does not start with it. */}
        <Icon name="sliders" size={13} className={styles.settingsLeadGlyph} />
        {shownSummary && compactSummary.parts.length > 0 && <span className={styles.settingsSummary} aria-hidden="true">
          {compactSummary.parts.map((part, index) => <span key={part.key} className={styles.settingsSummaryPart} data-thought={part.thought || undefined}>
            {index > 0 && <span className={styles.settingsSummarySep}>·</span>}
            {part.thought && <Icon name="sparkle" size={11} className={styles.settingGlyph} />}
            {part.text}
          </span>)}
        </span>}
      </button>
      {autoApprove?.enabled && autoApprovePill(true)}
      {permissionProfilePill()}
    </> : <div className={styles.settingsInline} role="group" aria-label={t('sessions.acpSettings')}>
      {inline.map((setting) => trigger(setting, false))}
      {autoApprove && autoApprovePill(false)}
      {permissionProfilePill()}
      {(overflow.length > 0 || hasProfileSelector) && <button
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
        {/* How many folded settings are on is said in the hover text and the menu's badge. */}
        <Icon name="more" size={14} />
      </button>}
    </div>}
    {menuOpen && (popoverSettings.length > 0 || autoApproveInMenu || hasProfileSelector) && <div
      ref={menuRef}
      id={menuId}
      className={styles.settingsMenu}
      style={menuStyle ?? undefined}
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
      <div className={styles.settingsMenuHead}>
        <span className={styles.settingsMenuTitle}>
          <Icon name="sliders" size={12} />
          <strong>{menuOnly ? t('sessions.acpSettings') : t('sessions.acpSettingsMore')}</strong>
          {!menuOnly && overflowActiveCount > 0 && <span className={styles.settingsMenuBadge}>
            {t('sessions.acpSettingsActiveBadge', { count: overflowActiveCount })}
          </span>}
          {densePopover && <span className={styles.settingsMenuCount}>{t('sessions.acpSettingsCount', { count: popoverSettings.length })}</span>}
        </span>
        <button
          type="button"
          className={styles.pickerClose}
          aria-label={t('sessions.acpSettingsClose')}
          title={t('sessions.acpSettingsClose')}
          onClick={() => {
            setMenuOpen(false);
            summaryRef.current?.focus();
          }}
        >
          <Icon name="close" size={11} />
        </button>
      </div>
      {densePopover && <div className={styles.settingsMenuFilterWrap}>
        <div className={styles.pickerFilterBox} data-field-frame="">
          <Icon name="search" size={12} className={styles.pickerFilterGlyph} />
          <input
            ref={menuFilterRef}
            type="text"
            className={styles.pickerFilter}
            data-acp-settings-filter=""
            value={menuFilter}
            aria-label={t('sessions.acpSettingsFilter')}
            placeholder={t('sessions.acpSettingsFilter')}
            spellCheck={false}
            autoCorrect="off"
            autoCapitalize="off"
            onChange={(event) => setMenuFilter(event.currentTarget.value)}
          />
          {menuFilter && <button
            type="button"
            className={styles.pickerFilterClear}
            aria-label={t('sessions.acpPickerFilterClear')}
            title={t('sessions.acpPickerFilterClear')}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              setMenuFilter('');
              menuFilterRef.current?.focus();
            }}
          >
            <Icon name="close" size={10} />
          </button>}
        </div>
      </div>}
      <div className={styles.settingsMenuBody}>
        {renderPermissionProfileSelector()}
        {autoApproveInMenu && autoApprove && autoApprove.canAutoYolo !== false && <label
          className={styles.customSwitchRow}
          data-acp-auto-approve-switch=""
          data-checked={autoApprove.enabled || undefined}
          title={t('sessions.acpAutoApproveHint')}
        >
          <span className={styles.settingRowCopy}>
            <span className={styles.settingRowTitle}>{t('sessions.acpAutoApprove')}</span>
            <span className={styles.settingRowDesc}>{t('sessions.acpAutoApproveHint')}</span>
          </span>
          <span className={styles.customSwitchControl}>
            <span className={styles.customSwitchState}>{t(autoApprove.enabled ? 'sessions.acpSettingOn' : 'sessions.acpSettingOff')}</span>
            <input
              type="checkbox"
              role="switch"
              className={styles.settingSwitch}
              checked={autoApprove.enabled}
              aria-label={t('sessions.acpAutoApprove')}
              aria-busy={autoApprove.busy || undefined}
              aria-disabled={autoApprove.busy || undefined}
              onChange={(event) => {
                if (autoApprove.busy) {
                  event.preventDefault();
                  return;
                }
                void autoApprove.toggle(event.currentTarget.checked).catch((reason) => {
                  reportError(t('sessions.acpAutoApproveFailed', { reason: errorText(reason) }));
                });
              }}
            />
          </span>
        </label>}
        {(() => {
          const query = menuFilter.trim().toLowerCase();
          const visible = query
            ? popoverSettings.filter((setting) => setting.name.toLowerCase().includes(query)
              || (setting.description ?? '').toLowerCase().includes(query)
              || setting.options.some((opt) => opt.name.toLowerCase().includes(query) || (opt.description ?? '').toLowerCase().includes(query)))
            : popoverSettings;
          if (!visible.length) {
            return (autoApproveInMenu || hasProfileSelector) && !query ? null : <p className={styles.pickerEmpty} role="status">{t('sessions.acpSettingsFilterEmpty')}</p>;
          }
          return visible.map(renderPopoverSetting);
        })()}
      </div>
    </div>}
    {!onError && error && <p className={styles.settingsError} role="alert" data-acp-setting-error="">{error}</p>}
    {open && openSetting && <SettingListbox
      setting={openSetting}
      value={valueOf(openSetting)}
      state={open}
      anchor={open.anchor}
      getAnchor={() => {
        const node = triggers.current.get(open.key) ?? null;
        const target = open.fromPopover ? summaryRef.current ?? node : node;
        if (!target) return open.anchor;
        const rect = target.getBoundingClientRect();
        return { top: rect.top, bottom: rect.bottom, left: rect.left, width: rect.width };
      }}
      onBack={open.fromPopover && hasPopover ? backToPopover : undefined}
      onFilter={(filter) => setOpen((current) => (current ? { ...current, filter, active: -1 } : current))}
      onGroup={(group) => setOpen((current) => (current ? { ...current, group, active: -1 } : current))}
      onActive={(active) => setOpen((current) => (current ? { ...current, active } : current))}
      onChoose={(value) => choose(openSetting, value)}
      onClose={closeList}
    />}
  </div>;
}

/**
 * One selector's open list, fixed against the window so it is not clipped by the input
 * card and measures its real height to flip upward whenever the space below is tight.
 */
function SettingListbox({ setting, value, state, anchor, getAnchor, onBack, onFilter, onGroup, onActive, onChoose, onClose }: {
  setting: AcpSetting;
  value: string | boolean;
  state: OpenState;
  anchor: AnchorRect | null;
  getAnchor?: () => AnchorRect | null;
  onBack?: () => void;
  onFilter: (filter: string) => void;
  onGroup: (group: string) => void;
  onActive: (index: number) => void;
  onChoose: (value: string) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const listId = useId();
  const pickerRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const fieldRef = useRef<HTMLInputElement | null>(null);
  const [placement, setPlacement] = useState<{ top?: number; bottom?: number; left: number; placement: 'below' | 'above'; maxHeight: number; width: number } | null>(null);
  const groups = Array.from(new Set(setting.options.map((option) => option.group).filter((g): g is string => !!g)));
  const showGroupChips = groups.length >= 2 && setting.options.length >= FILTER_FROM;
  const activeGroup = state.group && groups.includes(state.group) ? state.group : '';
  const scopedSetting = activeGroup
    ? { ...setting, options: setting.options.filter((option) => option.group === activeGroup) }
    : setting;
  const rows = settingRows(scopedSetting, value, state.filter);
  const selectable = selectableRows(rows);
  const filterable = setting.options.length >= FILTER_FROM;
  const active = state.active >= 0 && selectable.includes(state.active)
    ? state.active
    : selectable.find((index) => rows[index].current) ?? selectable[0] ?? -1;

  const described = setting.options.some((option) => !!option.description);
  const manyOptions = setting.options.length >= 12;
  const getAnchorRef = useRef(getAnchor);
  getAnchorRef.current = getAnchor;
  useLayoutEffect(() => {
    if (!anchor) return undefined;
    const place = () => {
      const liveAnchor = getAnchorRef.current?.() ?? anchor;
      if (!liveAnchor) return;
      const floor = described ? (manyOptions ? 420 : 360) : (manyOptions ? 300 : 232);
      const width = Math.min(Math.max(liveAnchor.width, floor), Math.max(220, window.innerWidth - 24));
      const rowHeight = described ? DESCRIBED_ROW_HEIGHT : ROW_HEIGHT;
      const capHeight = manyOptions ? 460 : 380;
      const chromeHeight = (filterable ? 44 : 0) + (showGroupChips ? 34 : 0) + 46;
      const estimated = Math.min(capHeight, rows.length * rowHeight + chromeHeight);
      // Measure the invariant natural height (chrome + full list scrollHeight) so re-placing
      // never feeds the popup's own constrained box back into itself (+2px drift loop).
      const picker = pickerRef.current;
      const list = listRef.current;
      const naturalHeight = picker && list && picker.offsetHeight > 0
        ? (picker.offsetHeight - list.clientHeight) + list.scrollHeight
        : estimated;
      const height = Math.min(capHeight, Math.max(estimated, naturalHeight));
      const base = listboxPlacement({
        anchor: liveAnchor,
        popup: { width, height },
        viewport: { width: window.innerWidth, height: window.innerHeight },
      });
      let next: { top?: number; bottom?: number; left: number; placement: 'below' | 'above'; maxHeight: number; width: number } = base;
      // Guarantee the rendered popup never clips past the bottom edge even on described lists.
      if (next.placement === 'below' && (next.top ?? 0) + next.maxHeight > window.innerHeight - 8) {
        const aboveRoom = liveAnchor.top - 12;
        const belowRoom = window.innerHeight - liveAnchor.bottom - 12;
        if (aboveRoom > belowRoom) {
          const maxHeight = Math.min(height, Math.max(80, aboveRoom));
          next = { ...next, placement: 'above', maxHeight, top: Math.max(8, liveAnchor.top - 4 - maxHeight) };
        } else {
          next = { ...next, maxHeight: Math.max(80, belowRoom) };
        }
      }
      // Anchor upward-opening lists by their bottom edge directly above the trigger button,
      // so filtering or scrolling never causes vertical drift and the menu stays attached.
      if (next.placement === 'above') {
        const gap = 6;
        const margin = 8;
        const maxHeight = Math.min(height, Math.max(120, liveAnchor.top - margin - gap));
        next = {
          left: next.left,
          width: next.width,
          placement: 'above',
          maxHeight,
          top: undefined,
          bottom: Math.max(margin, window.innerHeight - liveAnchor.top + gap),
        };
      } else {
        next = { ...next, bottom: undefined };
      }
      setPlacement((current) => (
        current
        && current.left === next.left
        && current.top === next.top
        && current.bottom === next.bottom
        && current.width === next.width
        && current.maxHeight === next.maxHeight
        && current.placement === next.placement
      ) ? current : next);
    };
    const onScroll = (event: Event) => {
      // Scrolling inside the listbox itself never moves its anchor; ignore it to prevent jitter.
      if (event.target instanceof Node && pickerRef.current?.contains(event.target)) return;
      place();
    };
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [anchor, rows.length, filterable, described, manyOptions, showGroupChips]);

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
  const box = placement ?? { top: 0, bottom: undefined, left: 0, placement: 'below' as const, maxHeight: 320, width: 240 };
  const optionIds = (index: number) => `${listId}-option-${index}`;
  return <div
    ref={pickerRef}
    className={styles.picker}
    data-acp-picker={setting.key}
    data-placement={box.placement}
    style={{ top: box.top ?? 'auto', bottom: box.bottom ?? 'auto', left: box.left, width: box.width, maxHeight: box.maxHeight }}
    role="presentation"
    onKeyDown={key}
  >
    <div className={styles.pickerHead}>
      {onBack && <button
        type="button"
        className={styles.pickerBack}
        data-acp-picker-back=""
        aria-label={t('sessions.acpSettingsBack')}
        title={t('sessions.acpSettingsBack')}
        onClick={onBack}
      >
        <Icon name="arrowLeft" size={12} />
      </button>}
      <strong className={styles.pickerTitle}>{setting.name}</strong>
      {setting.options.length >= FILTER_FROM && <span className={styles.pickerCount}>
        {state.filter.trim() || activeGroup ? `${selectable.length} / ${setting.options.length}` : t('sessions.acpSettingsCount', { count: setting.options.length })}
      </span>}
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
          spellCheck={false}
          autoCorrect="off"
          autoCapitalize="off"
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
      {showGroupChips && <div className={styles.pickerGroupChips} data-acp-picker-groups="">
        <button
          type="button"
          className={styles.pickerGroupChip}
          data-selected={!activeGroup || undefined}
          aria-pressed={!activeGroup}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => onGroup('')}
        >
          {t('sessions.acpSettingsGroupAll', { count: setting.options.length })}
        </button>
        {groups.map((groupName) => <button
          key={groupName}
          type="button"
          className={styles.pickerGroupChip}
          data-selected={activeGroup === groupName || undefined}
          aria-pressed={activeGroup === groupName}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => onGroup(activeGroup === groupName ? '' : groupName)}
        >
          {groupName}
        </button>)}
      </div>}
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
