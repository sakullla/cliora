import { useTranslation } from 'react-i18next';
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { Icon } from '../../components/Icon';
import { Button, IconButton } from '../../components/ui';
import { ToolIcon } from '../../components/ToolIcon';
import type { PromptContext } from '../../types/prompts';
import type { BusinessWorkspace } from '../../types/workspaces';
import { PromptPicker } from './PromptPicker';
import styles from './SessionWorkbench.module.css';

export function WorkbenchComposer({ toolId, toolName, draft, sending = false, history = [], active, promptContext, promptSourceKey, workspaces, inputRef, onChange, onFilesPaste, onSubmit, onClose }: {
  toolId: string;
  toolName: string;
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
  const headRef = useRef<HTMLDivElement>(null);
  const [statusHost, setStatusHost] = useState<HTMLDivElement | null>(null);

  // Measured instead of a container query: WebView2 can resolve a stale container width.
  useLayoutEffect(() => {
    const head = headRef.current;
    if (!head) return;
    const fit = () => {
      const width = head.clientWidth;
      if (width > 560) head.removeAttribute('data-tight'); else head.setAttribute('data-tight', width <= 360 ? 'narrow' : '');
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(head);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    historyCursorRef.current = null;
    stashedDraftRef.current = '';
  }, [promptSourceKey]);

  useLayoutEffect(() => {
    const node = inputRef.current;
    if (!node) return;
    const fit = () => {
      const wrap = node.parentElement;
      const prevWrapHeight = wrap ? wrap.getBoundingClientRect().height : 0;
      const prevScrollTop = node.scrollTop;
      if (wrap && prevWrapHeight > 0) wrap.style.minHeight = `${prevWrapHeight}px`;
      node.style.overflowY = 'hidden';
      node.style.height = 'auto';
      const raw = node.scrollHeight;
      const height = Math.min(144, Math.max(44, raw));
      node.style.height = height + 'px';
      const scrollable = raw > height;
      node.style.overflowY = scrollable ? 'auto' : 'hidden';
      if (scrollable && prevScrollTop > 0) node.scrollTop = prevScrollTop;
      if (wrap) wrap.style.minHeight = '';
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
      <div ref={headRef} className={styles.composerHead}>
        <span className={styles.composerTarget}><ToolIcon toolId={toolId} size={14} /><span className={styles.composerTargetLabel}>{t('sessions.composerTarget')}</span><strong title={toolName}>{toolName}</strong></span>
        <PromptPicker fit statusHost={statusHost} className={styles.composerPromptList} labelClassName={styles.composerPromptLabel} active={active} context={promptContext} sourceKey={promptSourceKey} workspaces={workspaces} onPick={(prompt) => { historyCursorRef.current = null; const current = latestDraft.current; const next = current ? current + '\n' + prompt.body : prompt.body; onChange(next); requestAnimationFrame(() => { const node = inputRef.current; if (node) { node.focus(); node.setSelectionRange(next.length, next.length); } }); }} />
        <span className={styles.composerHeadActions}>
          {lines > 1 && <span className={styles.composerLines}>{t('sessions.composerLines', { count: lines })}</span>}
          {draft.length > 0 && <Button variant="ghost" size="sm" className={styles.composerClear} disabled={sending} aria-label={t('sessions.composerClear')} title={t('sessions.composerClear')} onClick={clearDraft}>{t('sessions.composerClear')}</Button>}
          <IconButton size="sm" className={styles.composerClose} aria-label={t('sessions.composerClose')} title={t('sessions.composerClose') + ' (Esc)'} onClick={onClose} icon={<Icon name="close" size={14} />} />
        </span>
      </div>
      {/* Failures and notices get their own line, so they can never cover the actions above. */}
      <div ref={setStatusHost} className={styles.composerStatus} />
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
        <Button variant="primary" className={styles.sendBtn} disabled={!canSubmit} aria-label={t('sessions.sendInput')} title={t('sessions.sendInput')} onClick={triggerSubmit} icon={<Icon name="arrowUp" size={16} />}><span className={styles.sendLabel}>{t('sessions.sendInput')}</span></Button>
      </div>
    </div>
  </section>;
}
