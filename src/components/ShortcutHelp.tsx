import { useTranslation } from 'react-i18next';
import { GuideDialog } from './GuideDialog';
import { altLabel, isMac, modLabel, terminalPaletteKeys } from '../lib/shortcut';

export function ShortcutHelp({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { t } = useTranslation();
  return <GuideDialog open={open} title={t('common.shortcuts.title')} onClose={onClose}>
    <div className="shortcut-help">
      <section><h3>{t('common.shortcuts.global')}</h3><dl>
        <div><dt><kbd>{modLabel}+K</kbd></dt><dd>{t('common.shortcuts.palette')}</dd></div>
        <div><dt><kbd>{modLabel}+,</kbd></dt><dd>{t('common.shortcuts.openSettings')}</dd></div>
        <div><dt><kbd>{altLabel}+N</kbd></dt><dd>{t('common.shortcuts.newSession')}</dd></div>
        <div><dt><kbd>{modLabel}+1…5</kbd></dt><dd>{t('common.shortcuts.switchPage')}</dd></div>
        <div><dt><kbd>{modLabel}+\</kbd></dt><dd>{t('common.shortcuts.toggleSidebar')}<br /><small>{t(isMac ? 'common.shortcuts.toggleSidebarTerminalMac' : 'common.shortcuts.toggleSidebarTerminal')}</small></dd></div>
        <div><dt><kbd>/</kbd> {t('common.shortcuts.or')} <kbd>{modLabel}+F</kbd></dt><dd>{t('common.shortcuts.focusSearch')}</dd></div>
        <div><dt><kbd>Esc</kbd></dt><dd>{t('common.shortcuts.clearOrClose')}</dd></div>
        <div><dt><kbd>?</kbd></dt><dd>{t('common.shortcuts.openPanel')}</dd></div>
      </dl></section>
      <section><h3>{t('common.shortcuts.workbench')}</h3><dl>
        {!isMac && <div><dt><kbd>{terminalPaletteKeys.join('+')}</kbd></dt><dd>{t('common.shortcuts.terminalPalette')}</dd></div>}
        <div><dt><kbd>{modLabel}+{altLabel}+←/→/↑/↓</kbd></dt><dd>{t('common.shortcuts.gridFocus')}</dd></div>
        <div><dt><kbd>{modLabel}+Shift+D</kbd></dt><dd>{t('common.shortcuts.toggleSplit')}</dd></div>
        <div><dt><kbd>{modLabel}+Shift+I</kbd></dt><dd>{t('common.shortcuts.openInbox')}</dd></div>
        <div><dt><kbd>{modLabel}+Shift+E</kbd></dt><dd>{t('common.shortcuts.toggleInspector')}</dd></div>
        <div><dt><kbd>Ctrl+`</kbd></dt><dd>{t('common.shortcuts.toggleCompanion')}</dd></div>
        <div><dt><kbd>Ctrl+Tab</kbd></dt><dd>{t('common.shortcuts.cycleSession')}</dd></div>
      </dl></section>
      <section><h3>{t('common.shortcuts.editing')}</h3><dl>
        <div><dt><kbd>{modLabel}+S</kbd></dt><dd>{t('common.shortcuts.saveDialog')}</dd></div>
        <div><dt><kbd>Alt+1…7</kbd></dt><dd>{t('common.shortcuts.switchView')}</dd></div>
        <div><dt><kbd>{t('common.shortcuts.arrows')}</kbd></dt><dd>{t('common.shortcuts.moveOptions')}</dd></div>
      </dl></section>
    </div>
  </GuideDialog>;
}
