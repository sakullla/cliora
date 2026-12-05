import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import type { AcpPermissionRequest } from '../../../types/acp';
import { visibleControls } from './acpView';
import cardStyles from './acp.module.css';
import styles from './acpComposer.module.css';

/** A lasting choice never gets a single key: it must be a deliberate click or Enter. */
export function lastingOption(kind: string): boolean {
  return kind.startsWith('allow_always')
    || kind.includes('always')
    || kind.startsWith('allow_session')
    || kind.includes('session');
}

/** The agent's own options decide the button weight: allowing this once is the
 *  primary choice; allowing always / for the session is a lasting decision, so it
 *  stays secondary and is never the easiest button to hit; a reject option stays quiet. */
function optionVariant(kind: string): 'primary' | 'secondary' | 'quiet' {
  if (lastingOption(kind)) return 'secondary';
  return kind.startsWith('allow') ? 'primary' : 'quiet';
}

/** Digits 1..9 for the one-off options in their order; a lasting option gets none. */
export function digitShortcuts(options: AcpPermissionRequest['options']): Array<number | null> {
  let next = 1;
  return options.map((option) => {
    if (lastingOption(option.kind) || next > 9) return null;
    const digit = next;
    next += 1;
    return digit;
  });
}

/**
 * An open authorization request (on the tool call that asked) or a userQuestion
 * prompt (docked in AcpAskUserDock or rendered inline). It answers exactly its own
 * request id; every option is disabled while an answer is in flight, so a double
 * click never answers twice.
 */
export function AcpPermissionCard({ title, request, busy, docked = false, itemId, onAnswer }: {
  title: string;
  request: AcpPermissionRequest;
  busy: boolean;
  /** Compact docked layout inside AcpAskUserDock (omits redundant outer header). */
  docked?: boolean;
  itemId?: string;
  onAnswer: (requestId: string, optionId: string | null) => void | Promise<void>;
}) {
  const { t } = useTranslation();
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const permActionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [selectedIndex, setSelectedIndex] = useState<number | null>(null);

  useEffect(() => {
    setSelectedIndex(null);
  }, [request.requestId]);

  function handlePermActionKeyDown(event: ReactKeyboardEvent<HTMLButtonElement>, index: number, total: number) {
    if (busy || total < 2 || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      event.preventDefault();
      permActionRefs.current[(index + 1) % total]?.focus();
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      event.preventDefault();
      permActionRefs.current[(index - 1 + total) % total]?.focus();
    }
  }

  function handleQuestionKeyDown(event: ReactKeyboardEvent<HTMLButtonElement>, index: number) {
    if (busy || !request.options.length || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowRight') {
      event.preventDefault();
      const next = (index + 1) % request.options.length;
      setSelectedIndex(next);
      optionRefs.current[next]?.focus();
      return;
    }
    if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') {
      event.preventDefault();
      const next = (index - 1 + request.options.length) % request.options.length;
      setSelectedIndex(next);
      optionRefs.current[next]?.focus();
      return;
    }
  }

  function handleQuestionSectionKeyDown(event: ReactKeyboardEvent<HTMLElement>) {
    if (busy || !request.options.length || event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    const target = event.target as HTMLElement | null;
    if (target && target.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]')) return;
    if (/^[1-9]$/.test(event.key)) {
      const idx = Number(event.key) - 1;
      if (idx >= 0 && idx < request.options.length) {
        event.preventDefault();
        setSelectedIndex(idx);
        optionRefs.current[idx]?.focus();
      }
    }
  }

  if (request.userQuestion) {
    const cleanTitle = title.trim();
    const cleanSubject = request.subject?.trim() ?? '';
    const distinctTitleAndSubject = docked && !!cleanTitle && !!cleanSubject && cleanTitle.toLowerCase() !== cleanSubject.toLowerCase();
    const fallbackPrompt = docked && !cleanSubject && !!cleanTitle ? cleanTitle : '';
    return <section
      className={docked ? styles.askDockedForm : cardStyles.card}
      role="group"
      aria-label={title}
      data-item-id={itemId}
      data-request-id={request.requestId}
      data-card="question"
      aria-busy={busy || undefined}
      onKeyDown={handleQuestionSectionKeyDown}
    >
      {!docked && <div className={cardStyles.cardHead}>
        <strong className={cardStyles.cardTitle}><Icon name="user" size={13} />{t('sessions.taskNeedsAnswer')}</strong>
      </div>}
      {distinctTitleAndSubject && <p className={styles.askPromptTitle} data-permission-title="">{visibleControls(cleanTitle)}</p>}
      {cleanSubject && <p className={styles.askPromptMessage} data-permission-subject="">{visibleControls(cleanSubject)}</p>}
      {fallbackPrompt && <p className={styles.askPromptMessage} data-permission-prompt="">{visibleControls(fallbackPrompt)}</p>}
      {request.description && <p className={styles.fieldHint} data-permission-description="">{visibleControls(request.description)}</p>}
      <div className={styles.choiceList} data-choice-mode="question">
        {request.options.map((option, index) => <button
          key={option.optionId}
          ref={(node) => { optionRefs.current[index] = node; }}
          type="button"
          className={styles.choiceCard}
          data-variant="secondary"
          data-option-kind={option.kind}
          data-choice-value={option.optionId}
          data-selected={selectedIndex === index || undefined}
          aria-keyshortcuts={index < 9 ? String(index + 1) : undefined}
          disabled={busy}
          onFocus={() => setSelectedIndex(index)}
          onClick={() => onAnswer(request.requestId, option.optionId)}
          onKeyDown={(event) => handleQuestionKeyDown(event, index)}
        >
          {index < 9 && <span className={styles.choiceIndex} aria-hidden="true">{index + 1}</span>}
          <span className={styles.choiceCopy}>
            <span className={styles.choiceTitle}>{visibleControls(option.name)}</span>
          </span>
        </button>)}
      </div>
      <div className={styles.askFooter}>
        <div className={styles.askActions}>
          <button
            type="button"
            className={styles.button}
            data-variant="quiet"
            disabled={busy}
            onClick={() => onAnswer(request.requestId, null)}
          >
            {t('common.dialog.cancel')}
          </button>
        </div>
        {request.options.length > 0 && <span className={styles.askShortcutHint}>{t('sessions.acpAskShortcutHint')}</span>}
      </div>
    </section>;
  }

  const digits = digitShortcuts(request.options);

  // Keys act only while focus is inside this card: no global listener, so typing a
  // digit in the input never answers an approval. When docked inside AcpActionDock,
  // Esc bubbles up to minimize the dock and never denies/dismisses the request.
  function handleCardKeyDown(event: ReactKeyboardEvent<HTMLElement>) {
    if (busy || event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    const target = event.target as HTMLElement | null;
    if (target && target.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]')) return;
    if (event.key === 'Escape') {
      if (docked) return;
      event.preventDefault();
      event.stopPropagation();
      void onAnswer(request.requestId, null);
      return;
    }
    if (!/^[1-9]$/.test(event.key)) return;
    const index = digits.indexOf(Number(event.key));
    if (index < 0) return;
    event.preventDefault();
    permActionRefs.current[index]?.focus();
    void onAnswer(request.requestId, request.options[index].optionId);
  }

  if (docked) {
    const cleanTitle = title.trim();
    const cleanSubject = request.subject?.trim() ?? '';
    const showDistinctSubject = !!cleanSubject && cleanSubject.toLowerCase() !== cleanTitle.toLowerCase();
    return <section
      className={styles.askDockedForm}
      role="group"
      aria-label={title}
      data-item-id={itemId}
      data-request-id={request.requestId}
      data-card="permission"
      data-docked="true"
      aria-busy={busy || undefined}
      onKeyDown={handleCardKeyDown}
    >
      {cleanTitle && <div className={styles.actionDockSubject}>
        <code className={styles.actionDockCommand} data-permission-title="">{visibleControls(cleanTitle)}</code>
      </div>}
      {showDistinctSubject && <p className={styles.askPromptMessage} data-permission-subject="">{visibleControls(cleanSubject)}</p>}
      {request.description && <p className={styles.fieldHint} data-permission-description="">{visibleControls(request.description)}</p>}
      <div className={styles.askFooter}>
        <div className={styles.askActions}>
          {request.options.map((option, index) => <button
            key={option.optionId}
            ref={(node) => { permActionRefs.current[index] = node; }}
            type="button"
            className={cardStyles.action}
            data-variant={optionVariant(option.kind)}
            data-option-kind={option.kind}
            disabled={busy}
            onClick={() => onAnswer(request.requestId, option.optionId)}
            data-shortcut={digits[index] ?? undefined}
            aria-keyshortcuts={digits[index] != null ? String(digits[index]) : undefined}
            onKeyDown={(event) => handlePermActionKeyDown(event, index, request.options.length + 1)}
          >{option.name}{digits[index] != null && <kbd className={cardStyles.actionKbd} aria-hidden="true">{digits[index]}</kbd>}</button>)}
          <button
            ref={(node) => { permActionRefs.current[request.options.length] = node; }}
            type="button"
            className={cardStyles.action}
            data-variant="quiet"
            disabled={busy}
            onClick={() => onAnswer(request.requestId, null)}
            onKeyDown={(event) => handlePermActionKeyDown(event, request.options.length, request.options.length + 1)}
          >{t('sessions.acpPermissionDismiss')}</button>
        </div>
        <span className={styles.askShortcutHint}>{t('sessions.acpActionDockShortcutHint', { defaultValue: '数字键快速响应 · Esc 最小化' })}</span>
      </div>
    </section>;
  }

  return <section className={cardStyles.card} role="group" aria-label={title} data-request-id={request.requestId} data-card="permission" onKeyDown={handleCardKeyDown}>
    <div className={cardStyles.cardHead}>
      <strong className={cardStyles.cardTitle}><Icon name="shield" size={13} />{t('sessions.acpPermissionTitle')}</strong>
      <span className={cardStyles.cardTag}>{t('sessions.acpCardPermission')}</span>
    </div>
    {/* v2 names what the request is about beside the tool title it was applied to. */}
    {request.subject && <p className={cardStyles.plainText} data-permission-subject="">{visibleControls(request.subject)}</p>}
    {request.description && <p className={cardStyles.plainText} data-permission-description="">{visibleControls(request.description)}</p>}
    <div className={cardStyles.cardActions}>
      {request.options.map((option, index) => <button
        key={option.optionId}
        ref={(node) => { permActionRefs.current[index] = node; }}
        type="button"
        className={cardStyles.action}
        data-variant={optionVariant(option.kind)}
        data-option-kind={option.kind}
        disabled={busy}
        onClick={() => onAnswer(request.requestId, option.optionId)}
        data-shortcut={digits[index] ?? undefined}
        aria-keyshortcuts={digits[index] != null ? String(digits[index]) : undefined}
        onKeyDown={(event) => handlePermActionKeyDown(event, index, request.options.length + 1)}
      >{option.name}{digits[index] != null && <kbd className={cardStyles.actionKbd} aria-hidden="true">{digits[index]}</kbd>}</button>)}
      <button
        ref={(node) => { permActionRefs.current[request.options.length] = node; }}
        type="button"
        className={cardStyles.action}
        data-variant="quiet"
        disabled={busy}
        onClick={() => onAnswer(request.requestId, null)}
        aria-keyshortcuts="Escape"
        onKeyDown={(event) => handlePermActionKeyDown(event, request.options.length, request.options.length + 1)}
      >{t('sessions.acpPermissionDismiss')}<kbd className={cardStyles.actionKbd} aria-hidden="true">Esc</kbd></button>
    </div>
  </section>;
}
