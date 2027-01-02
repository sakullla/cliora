import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Switch } from '../../components/ui';
import { confirmAction } from '../../lib/confirm';
import { formatFailure } from '../../lib/feedback';
import { agentTeam } from '../../lib/native';
import type { TeamListItem } from '../../types/team';

/**
 * The opt-in switch of Agent teams. The one place that reads teams while the feature is off: opening
 * it lists the saved ones once, so that their owner knows they are still there.
 */
export function AgentTeamSettings({ enabled, autoResume, busy, onChange, onChangeAutoResume }: {
  enabled: boolean;
  autoResume: boolean;
  busy: boolean;
  /** Rejects when the switch was not saved; `enabled` then keeps its value. */
  onChange: (enabled: boolean) => Promise<void>;
  /** Rejects when the auto-resume switch was not saved; `autoResume` then keeps its value. */
  onChangeAutoResume: (autoResume: boolean) => Promise<void>;
}) {
  const { t } = useTranslation();
  const [teams, setTeams] = useState<TeamListItem[] | null>(null);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let live = true;
    // Without the count the row only says less; the switch works all the same.
    void agentTeam.list().then((list) => { if (live && Array.isArray(list)) setTeams(list); }).catch(() => {});
    return () => { live = false; };
  }, []);

  async function change(next: boolean) {
    if (working || busy || next === enabled) return;
    setWorking(true);
    setError('');
    try {
      if (!next) {
        // Members work on their own, so what was read with the page may be out of date.
        const list = await agentTeam.list().catch(() => null);
        if (Array.isArray(list)) setTeams(list);
        const running = Array.isArray(list) ? list.filter((team) => team.status === 'active').length : null;
        if (running !== 0 && !await confirmAction(
          running === null ? t('settings.agentTeams.confirmUnknown') : t('settings.agentTeams.confirmRunning', { count: running }),
          () => true,
          { title: t('settings.agentTeams.confirmTitle'), confirmLabel: t('settings.agentTeams.confirmAction'), destructive: true },
        )) return;
      }
      await onChange(next);
    } catch (value) {
      setError(formatFailure(value, t('settings.agentTeams.saveFailed'), t('settings.agentTeams.retry')));
    } finally {
      setWorking(false);
    }
  }

  async function changeAutoResume(next: boolean) {
    if (!enabled || working || busy || next === autoResume) return;
    setWorking(true);
    setError('');
    try {
      await onChangeAutoResume(next);
    } catch (value) {
      setError(formatFailure(value, t('settings.agentTeams.autoResumeSaveFailed'), t('settings.agentTeams.retry')));
    } finally {
      setWorking(false);
    }
  }

  return <section className="settings-group" id="settings-agent-teams" aria-label={t('settings.agentTeams.title')}>
    <div className="setting-row">
      <span>
        <strong>{t('settings.agentTeams.title')}</strong>
        <small>{t('settings.agentTeams.description')}</small>
        {teams !== null && teams.length > 0 && <small data-agent-team-count={teams.length}>{t(enabled ? 'settings.agentTeams.savedOn' : 'settings.agentTeams.savedOff', { count: teams.length })}</small>}
      </span>
      <Switch aria-label={t('settings.agentTeams.title')} checked={enabled} disabled={busy || working} onChange={(next) => void change(next)} />
    </div>
    <div className="setting-row" data-agent-team-auto-resume="">
      <span>
        <strong>{t('settings.agentTeams.autoResumeTitle')}</strong>
        <small>{t('settings.agentTeams.autoResumeDescription')}</small>
      </span>
      <Switch aria-label={t('settings.agentTeams.autoResumeTitle')} checked={enabled && autoResume} disabled={!enabled || busy || working} onChange={(next) => void changeAutoResume(next)} />
    </div>
    {error && <p role="alert" className="setting-error">{error}</p>}
  </section>;
}
