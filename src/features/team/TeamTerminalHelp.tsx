import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../components/ui';
import { writeClipboard } from '../../lib/clipboard';
import styles from './TeamMissionControl.module.css';

export function TeamTerminalHelp() {
  const { t } = useTranslation();
  const [copied, setCopied] = useState('');
  const windows = /Windows/i.test(navigator.userAgent || navigator.platform);
  const helper = windows ? '& "$env:CLIORA_TEAM_HELPER"' : '"$CLIORA_TEAM_HELPER"';
  const command = (verb: string) => helper + ' --cliora-internal-team-cli-v1 ' + verb + (windows ? ' | Out-String -Stream' : '');
  return (
    <details className={styles.context} data-team-terminal-help="">
      <summary>{t('sessions.teamTerminalHelp')}</summary>
      <p>{t('sessions.teamTerminalHint')}</p>
      {['status', 'list-ready', 'inbox'].map((verb) => (
        <div className={styles.helper} key={verb}>
          <code>{command(verb)}</code>
          <Button size="sm" variant="ghost" onClick={async () => {
            setCopied(await writeClipboard(command(verb)) ? verb : 'failed');
          }}>
            {copied === verb ? t('sessions.teamCopied') : t('sessions.teamCopy')}
          </Button>
        </div>
      ))}
      {copied === 'failed' && <p role="alert">{t('sessions.teamCopyFailed')}</p>}
    </details>
  );
}
