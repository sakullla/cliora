import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../components/Icon';
import { Button } from '../../components/ui';
import { formatFailure } from '../../lib/feedback';
import type { AcpCustomAgent } from '../../types/acp';
import { SettingsSubView } from './SettingsLayout';
import styles from './AcpCustomAgents.module.css';

export type AgentReview = Pick<AcpCustomAgent, 'name' | 'command' | 'args' | 'packageSpec' | 'version' | 'sourceUrl' | 'cwd'> & {
  action: 'enable' | 'install' | 'replace' | 'test';
  keys: string[];
  registryUrl?: string;
  previous?: string;
  download?: boolean;
  onConfirm: () => Promise<void>;
};

/** This is a preview of the program and its separate arguments. No shell is involved. */
export function commandPreview(program: string, args: string[]) {
  return [program, ...args].map(part => {
    if (/["\u0000-\u001f]/.test(part)) return JSON.stringify(part);
    return !part || /[\s']/.test(part) ? '"' + part + '"' : part;
  }).join(' ');
}

export function CustomAgentReview({ target, onClose }: { target: AgentReview; onClose: () => void }) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef(false);
  const isTest = target.action === 'test';
  const cmd = commandPreview(target.command, target.args);
  const pkg = [target.packageSpec, target.version].filter(Boolean).join(' · ');

  async function accept() {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      await target.onConfirm();
      onClose();
    } catch (failure) {
      setError(formatFailure(failure, t('settings.acpCustomAgents.saveFailed'), t('settings.acpCustomAgents.retryHint')));
      setBusy(false);
    } finally {
      pending.current = false;
    }
  }

  return <SettingsSubView title={t('settings.acpCustomAgents.confirmTitle')} backDisabled={busy} onBack={onClose}>
    <div className={styles.confirmBody} data-acp-custom-agent-confirm="">
      <strong>{target.name}</strong>
      <p className={styles.confirmWarning}>
        <Icon name="alert" size={16} />
        <span>{t(isTest ? 'settings.acpCustomAgents.testWarning' : target.action === 'replace'
          ? 'settings.acpCustomAgents.replaceWarning' : 'settings.acpCustomAgents.confirmWarning')}</span>
      </p>
      <div className={styles.confirmFields}>
        {target.previous && target.previous !== cmd && <div className={styles.confirmField}>
          <span>{t('settings.acpCustomAgents.previousCommand')}</span>
          <code className={styles.confirmCode}>{target.previous}</code>
        </div>}
        <div className={styles.confirmField}>
          <span>{t('settings.acpCustomAgents.confirmCommand')}</span>
          <code className={styles.confirmCode} data-confirm-command="">{cmd}</code>
        </div>
        {target.cwd && <div className={styles.confirmField}>
          <span>{t('settings.acpCustomAgents.confirmCwd')}</span>
          <span>{target.cwd}</span>
        </div>}
        {pkg && <div className={styles.confirmField}>
          <span>{t('settings.acpCustomAgents.confirmPackage')}</span>
          <code className={styles.confirmCode} data-confirm-package="">{pkg}</code>
        </div>}
        <div className={styles.confirmField}>
          <span>{t('settings.acpCustomAgents.confirmSource')}</span>
          <code className={styles.confirmCode} data-confirm-source="">{target.sourceUrl || t('settings.acpCustomAgents.confirmSourceLocal')}</code>
        </div>
        {target.registryUrl && target.registryUrl !== target.sourceUrl && <div className={styles.confirmField}>
          <span>{t('settings.acpCustomAgents.registrySourcesTitle')}</span>
          <code className={styles.confirmCode}>{target.registryUrl}</code>
        </div>}
        {!!target.keys.length && <div className={styles.confirmField}>
          <span>{t('settings.acpCustomAgents.envTitle')}</span>
          <code className={styles.confirmCode}>{target.keys.join(' · ')}</code>
        </div>}
      </div>
      {target.download && <p className={styles.confirmNote}>{t('settings.acpCustomAgents.confirmBinaryNote')}</p>}
      <div className={styles.stickyFooter}>
        {error && <p className={styles.failure} role="alert">{error}</p>}
        <span className="dialog-footer-gap" />
        <Button onClick={onClose} disabled={busy}>{t('settings.acpCustomAgents.cancel')}</Button>
        <Button variant="primary" loading={busy} data-confirm-accept="" onClick={() => void accept()}>
          {busy && target.download ? t('settings.acpCustomAgents.confirmInstalling') : t(isTest
            ? 'settings.acpCustomAgents.confirmTest' : target.action === 'replace' ? 'settings.acpCustomAgents.confirmReplace' : 'settings.acpCustomAgents.confirmAccept')}
        </Button>
      </div>
    </div>
  </SettingsSubView>;
}
