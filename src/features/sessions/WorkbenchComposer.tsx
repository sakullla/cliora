import { useTranslation } from 'react-i18next';
import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';
import { Icon } from '../../components/Icon';
import { Button, IconButton } from '../../components/ui';
import { ToolIcon } from '../../components/ToolIcon';
import type { PromptContext } from '../../types/prompts';
import type { BusinessWorkspace } from '../../types/workspaces';
import { PromptPicker } from './PromptPicker';
import styles from './SessionWorkbench.module.css';

export function WorkbenchComposer({ toolId, toolName, place, draft, sending = false, history = [], active, promptContext, promptSourceKey, workspaces, inputRef, onChange, onFilesPaste, onSubmit, onClose }: {
  toolId: string;
  toolName: string;
  place: string;
  draft: string;
  sending?: boolean;
  history?: string[];
  active: boolean;
  promptContext: PromptContext | null;
  promptSourceKey: string;
  workspaces: BusinessWorkspace[];
  inputRef: RefObject<HTMLTextAreaElement | null>;
  onChange: (text: string) => void;
  onFilesPaste?: (files: File[]) => void;
  onSubmit: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const latestDraft = useRef(draft); latestDraft.current = draft;
  const historyCursorRef = useRef<number | null>(null);
  const stashedDraftRef = useRef('');

  useEffect(() => {
    historyCursorRef.current = null;
    stashedDraftRef.current = '';
  }, [promptSourceKey]);

  useLayoutEffect(() => {
    const node = inputRef.current;
    if (!node) return;
    const fit = () => {
      node.style.height = 'auto';
      const height = Math.min(144, Math.max(44, node.scrollHeight));
      node.style.height = height + 'px';
      node.style.overflowY = node.scrollHeight > height ? 'auto' : 'hidden';
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(node);
    return () => observer.disconnect();
  }, [draft, inputRef]);

  const canSubmit = !sending && draft.trim().length > 0;
  const lines = draft ? draft.split('\n').length : 0;

  function applyHistoryEntry(next: string) {
    latestDraft.current = next;
    onChange(next);
    requestAnimationFrame(() => {
      const node = inputRef.current;
      if (node) node.setSelectionRange(next.length, next.length);
    });
  }

  function clearDraft() {
    historyCursorRef.current = null;
    stashedDraftRef.current = '';
    latestDraft.current = '';
    onChange('');
    requestAnimationFrame(() => inputRef.current?.focus());
  }

  function triggerSubmit() {
    if (!canSubmit) return;
    historyCursorRef.current = null;
    stashedDraftRef.current = '';
    onSubmit();
  }

  return <section className={styles.composerDock} aria-label={t('sessions.composerTitle')}>
    <div className={styles.composerCard}>
      <div className={styles.composerHead}>
        <span className={styles.composerTarget}><ToolIcon toolId={toolId} size={14} /><span>{t('sessions.composerTarget')}</span><strong>{toolName}</strong><span className={styles.composerPlace}>{place}</span></span>
        <PromptPicker className={styles.composerPromptList} labelClassName={styles.composerPromptLabel} active={active} context={promptContext} sourceKey={promptSourceKey} workspaces={workspaces} onPick={(prompt) => { historyCursorRef.current = null; const current = latestDraft.current; const next = current ? current + '\n' + prompt.body : prompt.body; onChange(next); requestAnimationFrame(() => { const node = inputRef.current; if (node) { node.focus(); node.setSelectionRange(next.length, next.length); } }); }} />
        <span className={styles.composerHeadActions}>
          {lines > 1 && <span className={styles.composerLines}>{t('sessions.composerLines', { count: lines })}</span>}
          {draft.length > 0 && <Button variant="ghost" size="sm" className={styles.composerClear} disabled={sending} aria-label={t('sessions.composerClear')} title={t('sessions.composerClear')} onClick={clearDraft}>{t('sessions.composerClear')}</Button>}
          <IconButton size="sm" className={styles.composerClose} aria-label={t('sessions.composerClose')} title={t('sessions.composerClose') + ' (Esc)'} onClick={onClose} icon={<Icon name="close" size={14} />} />
        </span>
      </div>
      <div className={styles.composerInputRow}>
        <span className={styles.promptMark} aria-hidden="true">›</span>
        <textarea ref={inputRef} rows={1} className={styles.composerTextarea} value={draft} placeholder={t('sessions.composerPlaceholder', { tool: toolName })} aria-label={t('sessions.composerPlaceholder', { tool: toolName })} onChange={(event) => { historyCursorRef.current = null; latestDraft.current = event.target.value; onChange(event.target.value); }} onPaste={(event) => {
          if (!onFilesPaste) return;
          const data = event.clipboardData;
          if (!data || data.getData('text/plain')) return;
          const files = Array.from(data.files);
          if (!files.length) return;
          event.preventDefault();
          onFilesPaste(files);
        }} onKeyDown={(event) => {
          // While an input method composes, Enter and Escape belong to the candidate window:
          // Escape closes that window, never the quick input itself.
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault();
            triggerSubmit();
          } else if (event.key === 'Escape') {
            event.preventDefault();
            onClose();
          } else if (event.key === 'ArrowUp' && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey && history.length > 0) {
            const node = event.currentTarget;
            const caret = node.selectionStart;
            const onFirstLine = caret === node.selectionEnd && !node.value.slice(0, caret).includes('\n');
            const canEnter = historyCursorRef.current !== null || node.value === '' || caret === 0;
            if (onFirstLine && canEnter) {
              event.preventDefault();
              if (historyCursorRef.current === null) {
                stashedDraftRef.current = node.value;
                historyCursorRef.current = history.length - 1;
              } else if (historyCursorRef.current > 0) {
                historyCursorRef.current -= 1;
              }
              applyHistoryEntry(history[historyCursorRef.current] ?? '');
            }
          } else if (event.key === 'ArrowDown' && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey && historyCursorRef.current !== null) {
            const node = event.currentTarget;
            const caret = node.selectionStart;
            const onLastLine = caret === node.selectionEnd && !node.value.slice(caret).includes('\n');
            if (onLastLine) {
              event.preventDefault();
              if (historyCursorRef.current < history.length - 1) {
                historyCursorRef.current += 1;
                applyHistoryEntry(history[historyCursorRef.current] ?? '');
              } else {
                historyCursorRef.current = null;
                applyHistoryEntry(stashedDraftRef.current);
              }
            }
          }
        }} />
        <Button variant="primary" className={styles.sendBtn} disabled={!canSubmit} aria-label={t('sessions.sendInput')} title={t('sessions.composerHint')} onClick={triggerSubmit} icon={<Icon name="arrowUp" size={16} />}><span className={styles.sendLabel}>{t('sessions.sendInput')}</span></Button>
      </div>
      <div className={styles.composerFoot}>
        <span><kbd aria-hidden="true">Enter</kbd>{t('sessions.composerSend')}</span>
        <span><kbd aria-hidden="true">Shift</kbd><kbd aria-hidden="true">Enter</kbd>{t('sessions.composerNewline')}</span>
        {history.length > 0 && <span><kbd aria-hidden="true">↑</kbd><kbd aria-hidden="true">↓</kbd>{t('sessions.composerHistory')}</span>}
        <span><kbd aria-hidden="true">Esc</kbd>{t('sessions.composerCollapse')}</span>
        <span className={styles.composerFootDraft}>{t('sessions.composerDraftHint')}</span>
      </div>
    </div>
  </section>;
}
