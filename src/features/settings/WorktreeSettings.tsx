import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../components/Icon';
import { Button, StatePanel } from '../../components/ui';
import { navigateChoices } from '../../lib/choiceNavigation';
import { formatFailure } from '../../lib/feedback';
import { native, nativeAvailable } from '../../lib/native';
import { useToastContext } from '../../lib/toast';
import type { LaunchSettings, WorktreeLaunchMode } from '../../types/launch';
import { WorktreeRepositories } from './WorktreeRepositories';
import { WorktreeLedger } from './WorktreeLedger';
import styles from './WorktreeSettings.module.css';

const options = [{ mode: 'direct', icon: 'folder' }, { mode: 'worktree', icon: 'gitWorktree' }] as const;

function LaunchLocation() {
  const { t } = useTranslation();
  const toast = useToastContext();
  const [settings, setSettings] = useState<LaunchSettings | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    let current = true;
    setError('');
    void native.getLaunchSettings().then(value => {
      if (!current) return;
      if (value) setSettings(value);
      else setError(t('settings.terminal.readFailed'));
    }, failure => {
      if (current) setError(formatFailure(failure, t('settings.terminal.readFailed'), t('settings.worktrees.retryRead')));
    });
    return () => { current = false; };
  }, [attempt, t]);

  const selected = settings && !settings.worktreeLaunchError ? settings.worktreeLaunch ?? 'direct' : null;
  async function choose(mode: WorktreeLaunchMode) {
    if (busy || mode === selected) return;
    setBusy(true);
    setError('');
    try {
      const saved = await native.setWorktreeLaunch(mode);
      setSettings(saved);
      if (saved?.worktreeLaunch === mode && !saved.worktreeLaunchError) toast?.showNotice(t('settings.worktrees.launchSaved'));
      else setError(t('settings.terminal.worktreeSaveFailed'));
    } catch (failure) {
      setError(formatFailure(failure, t('settings.terminal.worktreeSaveFailed'), t('sessions.failureHint')));
    } finally { setBusy(false); }
  }

  return <section className="settings-group" id="settings-worktree-launch" aria-labelledby="worktree-launch-title">
    <div className="setting-intro"><h2 id="worktree-launch-title">{t('settings.worktrees.launchTitle')}</h2></div>
    {!settings ? error
      ? <StatePanel layout="inline" state="error" title={error} action={<Button size="sm" onClick={() => setAttempt(v => v + 1)}>{t('settings.worktrees.retryRead')}</Button>} />
      : <StatePanel layout="inline" state="loading" title={t('settings.worktrees.loading')} />
      : <>
        <div className={styles.choices} role="radiogroup" aria-label={t('settings.terminal.worktreeLaunch')} aria-describedby="worktree-launch-help" aria-busy={busy} onKeyDown={navigateChoices}>
          {options.map(({ mode, icon }) => <button key={mode} type="button" role="radio" aria-checked={selected === mode}
            tabIndex={(selected ?? 'direct') === mode ? 0 : -1} className={styles.choice} aria-disabled={busy} onClick={() => void choose(mode)}>
            <Icon name={icon} size={17} />
            <span className={styles.choiceText}>
              <strong>{t(mode === 'direct' ? 'settings.worktrees.direct' : 'settings.worktrees.worktree')}</strong>
              <small>{t(mode === 'direct' ? 'settings.worktrees.directDetail' : 'settings.worktrees.worktreeDetail')}</small>
            </span>
            <span className={styles.choiceMark} aria-hidden="true" />
          </button>)}
        </div>
        <p className={styles.explanation} id="worktree-launch-help">{t('settings.worktrees.launchDescription')}</p>
        {(error || settings.worktreeLaunchError) && <p className={styles.error} role="alert">{error || t('settings.worktrees.launchUnrecognized')}</p>}
      </>}
  </section>;
}

export function WorktreeSettings() {
  const { t } = useTranslation();
  if (!nativeAvailable) return <StatePanel layout="inline" state="empty" title={t('settings.categories.nativeOnly')} />;
  return <div className={styles.page}>
    <LaunchLocation />
    <WorktreeRepositories />
    <WorktreeLedger />
  </div>;
}
