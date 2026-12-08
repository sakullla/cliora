import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { GuideDialog } from '../../components/GuideDialog';
import { Icon } from '../../components/Icon';
import { Button, IconButton } from '../../components/ui';
import { modLabel } from '../../lib/shortcut';
import type { TerminalDensity, TerminalScrollSpeed, TerminalThemePreference } from '../../lib/terminalPreferences';
import { appearanceKeys, type SessionViewKind } from './acp/acpDisplay';
import styles from './SessionWorkbench.module.css';

export function TerminalAppearance({ kind, open, hideTrigger = false, theme, fontSize, defaultFontSize, minFontSize, maxFontSize, density, scrollSpeed, cursorBlink, soundEnabled, onToggle, onClose, onTheme, onFontSize, onDensity, onScrollSpeed, onCursorBlink, onSound }: {
  /** Which session the panel describes: a conversation has no cursor to blink and follows app theme. */
  kind: SessionViewKind;
  open: boolean;
  /** Controlled dialog mode opened from the unified top-bar menu. */
  hideTrigger?: boolean;
  theme: TerminalThemePreference;
  fontSize: number;
  defaultFontSize: number;
  minFontSize: number;
  maxFontSize: number;
  density: TerminalDensity;
  scrollSpeed: TerminalScrollSpeed;
  cursorBlink: boolean;
  soundEnabled: boolean;
  onToggle?: () => void;
  onClose: () => void;
  onTheme: (theme: TerminalThemePreference) => void;
  onFontSize: (size: number) => void;
  onDensity: (density: TerminalDensity) => void;
  onScrollSpeed: (speed: TerminalScrollSpeed) => void;
  onCursorBlink: () => void;
  onSound: () => void;
}) {
  const { t } = useTranslation();
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  // One preference, two kinds of session: only the wording, independent terminal theme and cursor switch differ.
  const keys = appearanceKeys(kind);
  const showTerminalColors = kind === 'terminal';

  useEffect(() => {
    if (!open || hideTrigger) return;
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) onClose();
    };
    const keydown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
      trigger.current?.focus();
    };
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('keydown', keydown, true);
    return () => { document.removeEventListener('pointerdown', dismiss); document.removeEventListener('keydown', keydown, true); };
  }, [open, hideTrigger, onClose]);

  useEffect(() => {
    if (hideTrigger) return;
    if (open) {
      returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : trigger.current;
      panel.current?.focus({ preventScroll: true });
      return;
    }
    const target = returnFocus.current;
    returnFocus.current = null;
    if (!target?.isConnected) return;
    const active = document.activeElement;
    if (active && active !== document.body && active !== target) return;
    target.focus({ preventScroll: true });
  }, [open, hideTrigger]);

  const themes: { value: TerminalThemePreference; label: string }[] = [
    { value: 'auto', label: t('sessions.termThemeAuto') },
    { value: 'dark', label: t(keys.themeDark) },
    { value: 'light', label: t(keys.themeLight) },
  ];
  const densities: { value: TerminalDensity; label: string }[] = [
    { value: 'compact', label: t('sessions.lineCompact') },
    { value: 'standard', label: t('sessions.lineStandard') },
    { value: 'relaxed', label: t('sessions.lineRelaxed') },
  ];
  const speeds: { value: TerminalScrollSpeed; label: string }[] = [
    { value: 'slow', label: t('sessions.scrollSlow') },
    { value: 'standard', label: t('sessions.scrollStandard') },
    { value: 'fast', label: t('sessions.scrollFast') },
  ];

  const content = <>
    {showTerminalColors && <div className={styles.appearanceSection} data-terminal-color-section="">
      <span className={styles.appearanceLabel}>{t(keys.colors)}</span>
      <div className={styles.themeChoices} role="group" aria-label={t(keys.colors)}>{themes.map((item) => <button key={item.value} type="button" data-theme-choice={item.value} aria-pressed={theme === item.value} aria-label={item.label} onClick={() => onTheme(item.value)}>
        <span className={styles.themePreview} data-preview={item.value} aria-hidden="true"><i /><i /><i /><b /></span>
        <span className={styles.themeChoiceLabel}>{item.label}{theme === item.value && <Icon name="check" size={12} />}</span>
      </button>)}</div>
    </div>}
    <div className={styles.appearanceSection}>
      <div className={styles.appearanceRow}><span className={styles.appearanceLabel}>{t(keys.fontSize)}</span><div className={styles.fontStepper}><button type="button" disabled={fontSize <= minFontSize} aria-label={t(keys.fontSizeDown)} title={t(keys.fontSizeDown) + ` (${modLabel}+-)`} onClick={() => onFontSize(fontSize - 1)}><span aria-hidden="true">−</span></button><button type="button" className={styles.fontValue} aria-label={t(keys.fontSizeReset, { size: defaultFontSize })} title={t(keys.fontSizeReset, { size: defaultFontSize })} onClick={() => onFontSize(defaultFontSize)}><span>{fontSize}<small>px</small></span></button><button type="button" disabled={fontSize >= maxFontSize} aria-label={t(keys.fontSizeUp)} title={t(keys.fontSizeUp) + ` (${modLabel}+=)`} onClick={() => onFontSize(fontSize + 1)}><Icon name="plus" size={12} /></button></div></div>
      <div className={styles.appearanceRow}><span className={styles.appearanceLabel}>{t('sessions.lineHeight')}</span><div className={styles.densityChoices} role="radiogroup" aria-label={t('sessions.lineHeight')}>{densities.map((item) => <button key={item.value} type="button" role="radio" aria-checked={density === item.value} onClick={() => onDensity(item.value)}>{item.label}</button>)}</div></div>
      <div className={styles.appearanceRow}><span className={styles.appearanceLabel}>{t('sessions.scrollSpeed')}</span><div className={styles.densityChoices} role="radiogroup" aria-label={t('sessions.scrollSpeed')}>{speeds.map((item) => <button key={item.value} type="button" role="radio" aria-checked={scrollSpeed === item.value} onClick={() => onScrollSpeed(item.value)}>{item.label}</button>)}</div></div>
    </div>
    <div className={styles.appearanceSwitches}>
      {keys.cursorBlink && <button type="button" role="switch" aria-checked={cursorBlink} onClick={onCursorBlink}><span><Icon name="terminal" size={14} />{t('sessions.cursorBlink')}</span><span className={styles.switchTrack} aria-hidden="true"><i /></span></button>}
      <button type="button" role="switch" aria-checked={soundEnabled} onClick={onSound}><span><Icon name="bell" size={14} />{t('sessions.sound')}</span><span className={styles.switchTrack} aria-hidden="true"><i /></span></button>
    </div>
    {!showTerminalColors && <p className={styles.appearanceFoot} data-appearance-note="">{t('sessions.acpThemeFollowsApp')}</p>}
    {keys.note && <p className={styles.appearanceFoot} data-appearance-note>{t(keys.note)}</p>}
    <div className={styles.appearanceFoot}><Icon name="command" size={12} /><span>{t('sessions.displayShortcutHint', { shortcut: modLabel })}</span></div>
  </>;

  if (hideTrigger) {
    return <GuideDialog open={open} title={t(keys.title)} onClose={onClose}>
      <div id="terminal-appearance-panel" className={styles.appearanceDialogBody} data-workbench-popover={open ? 'open' : undefined}>
        {content}
      </div>
    </GuideDialog>;
  }

  return <div className={styles.appearance} ref={root}>
    <Button ref={trigger} variant="ghost" size="sm" className={styles.statusButton} aria-label={t(keys.title)} title={t(keys.title)} aria-expanded={open} aria-controls="terminal-appearance-panel" onClick={onToggle} icon={<Icon name="sliders" size={14} />}><span className={styles.statusButtonLabel}>{t('sessions.displayShort')}</span></Button>
    {open && <div className={styles.appearancePanel} id="terminal-appearance-panel" role="dialog" aria-label={t(keys.title)} data-workbench-popover="open" ref={panel} tabIndex={-1}>
      <div className={styles.appearanceHead}><span><Icon name="sliders" size={14} />{t(keys.title)}</span><IconButton size="sm" className={styles.iconBtn} aria-label={t('common.dialog.close')} onClick={onClose} icon={<Icon name="close" size={14} />} /></div>
      {content}
    </div>}
  </div>;
}
