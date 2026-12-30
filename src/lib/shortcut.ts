import i18n from '../i18n';

export const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);
export const modLabel = isMac ? '⌘' : 'Ctrl';
export const modAria = isMac ? 'Meta' : 'Control';
/** The Alt key as printed on this keyboard: macOS labels it Option (⌥). */
export const altLabel = isMac ? '⌥' : 'Alt';

/** The plain Ctrl+K binding stays with the CLI when its terminal has focus. */
export const terminalPaletteKeys = isMac ? [modLabel, 'K'] : ['Ctrl', 'Shift', 'K'];

export function withMod(event: KeyboardEvent | { ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean }) {
  return (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey;
}

/**
 * The sidebar toggle, Mod+\. It also works while a field has the keyboard. In a terminal Ctrl+\ is
 * SIGQUIT and stays with the CLI; only the Mac's Command key, which no CLI receives, folds from there.
 */
export function isSidebarShortcut(event: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey' | 'repeat' | 'isComposing'>, options: { mac: boolean; terminalFocused: boolean; modalOpen: boolean }) {
  if (!withMod(event) || event.repeat || event.isComposing || options.modalOpen) return false;
  // A Chinese input method names the same key by its mark.
  if (event.key !== '\\' && event.key !== '、') return false;
  return !options.terminalFocused || (options.mac && event.metaKey && !event.ctrlKey);
}

export function isEditableTarget(target: EventTarget | null) {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName);
}

export function searchShortcutHint() {
  return i18n.t('common.shortcuts.searchHint', { mod: modLabel });
}
export function saveShortcutHint() {
  return i18n.t('common.shortcuts.saveHint', { mod: modLabel });
}
