import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import { Button, IconButton } from '../../../components/ui';
import { acp } from '../../../lib/native';
import type { AcpSideQuestionResult } from '../../../types/acp';
import styles from './AcpSideQuestionOverlay.module.css';

export type AcpSideQuestionOverlayProps = {
  open: boolean;
  sessionId: string;
  initialQuestion?: string | null;
  onClose: () => void;
};

/**
 * Read-only `/btw` side-question overlay (R3).
 * Queries a compact snapshot of the active ACP conversation without interrupting
 * the running turn or polluting the main timeline history.
 */
export function AcpSideQuestionOverlay({
  open,
  sessionId,
  initialQuestion,
  onClose,
}: AcpSideQuestionOverlayProps) {
  const { t } = useTranslation();
  const [question, setQuestion] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<AcpSideQuestionResult | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const seqRef = useRef(0);
  const lastInitialRef = useRef<string | null>(null);

  async function ask(rawQuestion: string) {
    const trimmed = rawQuestion.trim();
    if (!trimmed) return;
    const seq = ++seqRef.current;
    setLoading(true);
    setError('');
    try {
      const response = await acp.sideQuestion(sessionId, trimmed);
      if (seqRef.current !== seq) return;
      setResult(response);
    } catch (err) {
      if (seqRef.current !== seq) return;
      const message = err && typeof err === 'object' && 'message' in err
        ? String((err as { message?: unknown }).message ?? '')
        : String(err ?? '');
      setError(message || t('sessions.btwFailed'));
      setResult(null);
    } finally {
      if (seqRef.current === seq) setLoading(false);
    }
  }

  useEffect(() => {
    if (!open) {
      lastInitialRef.current = null;
      return;
    }
    const next = initialQuestion?.trim() ?? '';
    if (next && next !== lastInitialRef.current) {
      lastInitialRef.current = next;
      setQuestion(next);
      void ask(next);
    } else if (!next) {
      requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialQuestion, sessionId]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [open, onClose]);

  if (!open) return null;

  function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (loading || !question.trim()) return;
    void ask(question);
  }

  return (
    <section
      className={styles.overlay}
      role="region"
      aria-label={t('sessions.btwTitle')}
      data-acp-side-question=""
    >
      <header className={styles.head}>
        <div className={styles.headCopy}>
          <Icon name="sparkle" size={14} />
          <strong>{t('sessions.btwTitle')}</strong>
          <span className={styles.badge}>{t('sessions.btwReadOnlyTag')}</span>
        </div>
        <IconButton
          size="sm"
          aria-label={t('common.dialog.close')}
          icon={<Icon name="close" size={13} />}
          onClick={onClose}
        />
      </header>

      <p className={styles.hint}>{t('sessions.btwHint')}</p>

      <form className={styles.form} onSubmit={handleSubmit}>
        <input
          ref={inputRef}
          type="text"
          className={styles.input}
          data-btw-input=""
          value={question}
          placeholder={t('sessions.btwPlaceholder')}
          aria-label={t('sessions.btwPlaceholder')}
          disabled={loading}
          onChange={(event) => setQuestion(event.currentTarget.value)}
        />
        <Button
          type="submit"
          size="sm"
          variant="primary"
          disabled={loading || !question.trim()}
          loading={loading}
          data-btw-submit=""
        >
          {loading ? t('sessions.btwAsking') : t('sessions.btwAsk')}
        </Button>
      </form>

      {error && (
        <div className={styles.notice} data-tone="danger" role="alert" data-btw-error="">
          <Icon name="alert" size={14} />
          <span>{error}</span>
        </div>
      )}

      {result && !result.supported && (
        <div className={styles.notice} data-tone="warning" role="status" data-btw-unsupported="">
          <Icon name="info" size={14} />
          <span>{result.notice || t('sessions.btwUnsupported')}</span>
        </div>
      )}

      {result && result.supported && (
        <div className={styles.answerBox} data-btw-answer="">
          <div className={styles.answerMeta}>
            <span>{t('sessions.btwAnswerLabel')}</span>
            <span>{t('sessions.btwLatency', { ms: result.latencyMs })}</span>
            {result.truncated && <span>{t('sessions.btwTruncated')}</span>}
          </div>
          {result.notice && <p className={styles.answerNote}>{result.notice}</p>}
          <div className={styles.answerBody}>{result.answer || t('sessions.btwEmptyAnswer')}</div>
        </div>
      )}
    </section>
  );
}
