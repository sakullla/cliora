import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import type { AcpUsage } from '../../../types/acp';
import { readViewSetting, writeViewSetting } from './acpRenderCache';
import { contextNoticeState, type ContextNoticeMemory } from './acpView';
import styles from './acpComposer.module.css';

const NOTICE_KEY = 'view:context-notice';
const FRESH: ContextNoticeMemory = { dismissed: false };

/**
 * The one line above the input once the context window the agent reports is nearly
 * full (R7, ADR-7). It offers `/compact` only where the agent declared that command and
 * the existing summary continuation; closing it holds for this conversation until usage
 * falls well below the threshold and crosses it again. No usage reported, no notice.
 */
export function AcpContextNotice({ sessionId, usage, canCompact, busy, onCompact, onSummary }: {
  sessionId: string;
  usage: AcpUsage | null | undefined;
  /** The agent declared a `compact` command. */
  canCompact: boolean;
  /** An action is in flight: the buttons wait. */
  busy: boolean;
  onCompact: () => void;
  onSummary: () => void;
}) {
  const { t } = useTranslation();
  const [memory, setMemory] = useState<ContextNoticeMemory>(() => readViewSetting<ContextNoticeMemory>(sessionId, NOTICE_KEY) ?? FRESH);
  const state = contextNoticeState(memory, usage);
  if (state.memory !== memory) {
    writeViewSetting(sessionId, NOTICE_KEY, state.memory);
    setMemory(state.memory);
  }
  if (!state.show || state.ratio === null) return null;

  const dismiss = () => {
    const next = { dismissed: true };
    writeViewSetting(sessionId, NOTICE_KEY, next);
    setMemory(next);
  };
  const percent = Math.min(100, Math.round(state.ratio * 100));

  return <div className={styles.contextNotice} data-acp-context-notice="" role="status">
    <Icon name="alert" size={13} className={styles.contextNoticeIcon} />
    <span className={styles.contextNoticeText}>{t('sessions.acpContextNotice', { percent })}</span>
    <span className={styles.contextNoticeActions}>
      {canCompact && <button type="button" className={styles.contextNoticeAction} data-acp-context-compact="" disabled={busy} onClick={onCompact}>
        {t('sessions.acpContextCompact')}
      </button>}
      <button type="button" className={styles.contextNoticeAction} data-acp-context-summary="" disabled={busy} title={t('sessions.acpContextSummaryHint')} onClick={onSummary}>
        {t('sessions.acpNewWithSummary')}
      </button>
    </span>
    <button
      type="button"
      className={styles.contextNoticeDismiss}
      data-acp-context-dismiss=""
      aria-label={t('sessions.acpContextNoticeDismiss')}
      title={t('sessions.acpContextNoticeDismiss')}
      onClick={dismiss}
    >
      <Icon name="close" size={11} />
    </button>
  </div>;
}
