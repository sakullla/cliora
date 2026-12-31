import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { GuideDialog } from '../../components/GuideDialog';
import { Icon } from '../../components/Icon';
import { Button, IconButton } from '../../components/ui';
import type { WindowChrome } from '../../components/WindowControls';
import { altLabel, isMac, modLabel, terminalPaletteKeys } from '../../lib/shortcut';
import styles from './SessionWorkbench.module.css';

/** One row of the reference: the keys, what they do and an optional second line. */
type ShortcutItem = { keys: string[][]; label: string; hint?: string };

/** Keyboard reference for the workbench. Groups follow the active session kind so irrelevant keys stay out of sight. */
export function WorkbenchShortcuts({ open, hideTrigger = false, onToggle, onClose, sessionKind = null, splitAvailable = true, railFoldable = false, windowChrome = null }: {
  open: boolean;
  /** Controlled dialog mode opened from the unified top-bar menu. */
  hideTrigger?: boolean;
  onToggle?: () => void;
  onClose: () => void;
  /** Focus the reference on the active session mode; null shows only global & session keys. */
  sessionKind?: 'terminal' | 'acp' | null;
  /** Splitting needs room; a narrow window cannot split, so the reference does not offer the key. */
  splitAvailable?: boolean;
  /** A narrow window has no rail to fold, so the reference does not offer the key. */
  railFoldable?: boolean;
  /** The desktop window draws its own title bar, where a double-click maximizes instead. */
  windowChrome?: WindowChrome | null;
}) {
  const { t } = useTranslation();
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);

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

  const groups: { title: string; items: ShortcutItem[] }[] = [
    { title: t('sessions.kbGroupSessions'), items: [
      { keys: [sessionKind === 'terminal' ? terminalPaletteKeys : [modLabel, 'K']], label: t('common.palette.title'),
        hint: t(sessionKind === 'terminal' && !isMac ? 'common.shortcuts.terminalPalette' : 'sessions.kbPaletteHint') },
      { keys: [[altLabel, 'N']], label: t('sessions.shortcutNew') },
      // Alt+Arrow is not a workbench shortcut: inside a conversation it walks the outline, and in
      // a terminal it belongs to the CLI. Ctrl+Tab is the chord that cycles sessions everywhere.
      { keys: [['Ctrl', 'Tab']], label: t('sessions.kbCycle') },
      { keys: [[modLabel, '1–9']], label: t('sessions.kbQuickSwitchSlot') },
      { keys: [[altLabel, 'Shift', '↑'], [altLabel, 'Shift', '↓']], label: t('sessions.kbReorder') },
      { keys: [[modLabel, 'Shift', 'I']], label: t('sessions.inboxShortcutLabel') },
      { keys: [['Ctrl', '`']], label: t('sessions.companionShortcutLabel') },
      ...(splitAvailable ? [
        { keys: [[modLabel, 'Shift', 'D']], label: t('sessions.splitView') },
        { keys: [[modLabel, altLabel, '←'], [modLabel, altLabel, '→'], [modLabel, altLabel, '↑'], [modLabel, altLabel, '↓']], label: t('sessions.kbGridFocus') },
      ] : []),
      ...(railFoldable ? [{ keys: [[modLabel, 'Shift', 'B']], label: t('sessions.kbToggleRail'), hint: t('sessions.exitFocusMode') }] : []),
      { keys: [['Esc']], label: t('sessions.kbCloseOverlay') },
    ] },
    ...(sessionKind === 'terminal' ? [{ title: t('sessions.kbGroupTerminal'), items: [
      { keys: [[modLabel, 'Shift', 'F']], label: t('sessions.findOutput') },
      { keys: [[modLabel, 'Shift', 'M']], label: t('sessions.composerShort') },
      { keys: [['Shift', 'Enter']], label: t('sessions.kbNewline') },
      { keys: [[modLabel, 'C']], label: t('sessions.kbCopy') },
      { keys: [['Ctrl', 'C']], label: t('sessions.kbInterrupt') },
      { keys: [[modLabel, 'V']], label: t('sessions.pasteClipboard') },
      { keys: [['Shift', t('sessions.kbWheel')]], label: t('sessions.kbHistory') },
      { keys: [[modLabel, t('sessions.kbClick')]], label: t('sessions.kbLink') },
    ] }] : []),
    // An ACP conversation's input card & navigation: every key the conversation answers to.
    ...(sessionKind === 'acp' ? [{ title: t('sessions.kbGroupConversation'), items: [
      { keys: [[modLabel, 'Shift', 'F']], label: t('sessions.acpFindConversation') },
      { keys: [[modLabel, 'Shift', 'E']], label: t('sessions.kbAcpInspector') },
      // The same chord on every platform (ADR-4); a focused terminal keeps it.
      { keys: [['Ctrl', 'O']], label: t('sessions.kbAcpDetailView') },
      // The same key opens the terminal's quick input; here it only hands the keyboard to the
      // input card, so it says that instead of repeating the terminal's wording.
      { keys: [[modLabel, 'Shift', 'M']], label: t('sessions.kbAcpFocus') },
      { keys: [['Enter']], label: t('sessions.kbAcpSend') },
      { keys: [['Shift', 'Enter']], label: t('sessions.kbNewline') },
      { keys: [[modLabel, 'Enter']], label: t('sessions.kbAcpSendNow') },
      { keys: [[modLabel, '.']], label: t('sessions.acpPendingLocate') },
      { keys: [[altLabel, '↑'], [altLabel, '↓']], label: t('sessions.acpOutlineTitle') },
      { keys: [['↑']], label: t('sessions.kbAcpRecall') },
      { keys: [['Esc']], label: t('sessions.kbAcpStop') },
      { keys: [['@']], label: t('sessions.kbAcpMention') },
      { keys: [['/']], label: t('sessions.kbAcpCommand') },
    ] }] : []),
    ...(sessionKind !== null ? [
      { title: t('sessions.kbGroupView'), items: [
        { keys: [[modLabel, '+'], [modLabel, '−']], label: t('sessions.kbZoom') },
        { keys: [[modLabel, '0']], label: t('sessions.kbZoomReset') },
      ] },
      { title: t('sessions.kbGroupMouse'), items: [
        { keys: [[t('sessions.kbDoubleClick'), t('sessions.kbIconTarget')]], label: t('sessions.kbToggleRail') },
        // The desktop window's title bar belongs to the window: a double-click maximizes it.
        ...(windowChrome ? [] : [{ keys: [[t('sessions.kbDoubleClick'), t('sessions.kbTitleTarget')]], label: t('sessions.focusMode') }]),
        { keys: [[t('sessions.kbMiddleClick'), t('sessions.kbRowTarget')]], label: t('sessions.kbCloseSession') },
      ] },
    ] : []),
  ];

  const body = <div className={styles.shortcutsBody}>
    {groups.map((group) => <section key={group.title} className={styles.shortcutsGroup}>
      <h3>{group.title}</h3>
      <dl>{group.items.map((item) => <div key={group.title + item.label} className={styles.shortcutRow}>
        <dt>{item.label}{item.hint && <small className={styles.shortcutHint}>{item.hint}</small>}</dt>
        <dd>{item.keys.map((combo, index) => <span key={index} className={styles.keyCombo}>{index > 0 && <span className={styles.keyOr}>/</span>}{combo.map((key) => <kbd key={key}>{key}</kbd>)}</span>)}</dd>
      </div>)}</dl>
    </section>)}
  </div>;

  if (hideTrigger) {
    return <GuideDialog open={open} title={t('sessions.shortcutsTitle')} onClose={onClose}>
      <div id="workbench-shortcuts-panel" className={styles.shortcutsDialogBody} data-workbench-popover={open ? 'open' : undefined}>
        {body}
      </div>
    </GuideDialog>;
  }

  return <div className={styles.shortcuts} ref={root}>
    <Button ref={trigger} variant="ghost" size="sm" className={styles.statusButton} aria-expanded={open} aria-controls="workbench-shortcuts-panel" aria-label={t('sessions.shortcutsTitle')} title={t('sessions.shortcutsTitle')} onClick={onToggle} icon={<Icon name="keyboard" size={14} />}><span className={styles.statusButtonLabel}>{t('sessions.shortcutsShort')}</span></Button>
    {open && <div className={styles.shortcutsPanel} id="workbench-shortcuts-panel" role="dialog" aria-label={t('sessions.shortcutsTitle')} data-workbench-popover="open" ref={panel} tabIndex={-1}>
      <div className={styles.appearanceHead}><span><Icon name="keyboard" size={14} />{t('sessions.shortcutsTitle')}</span><IconButton size="sm" className={styles.iconBtn} aria-label={t('common.dialog.close')} onClick={onClose} icon={<Icon name="close" size={14} />} /></div>
      {body}
    </div>}
  </div>;
}
