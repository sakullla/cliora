import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../components/Icon';
import { Button } from '../../components/ui';
import { writeClipboard } from '../../lib/clipboard';
import styles from './TeamWorkspace.module.css';

type Props = {
  /** Optional one-click action to deliver the active task prompt to this terminal member. */
  onNudge?: () => void;
  nudging?: boolean;
  nudgeFeedback?: string;
  nudgeError?: string;
  canNudge?: boolean;
};

/**
 * Human-friendly terminal collaboration card. Surfaces a plain explanation and optional
 * one-click task dispatch, while folding raw internal helper commands under advanced troubleshooting.
 */
export function TeamTerminalHelp({ onNudge, nudging = false, nudgeFeedback, nudgeError, canNudge = true }: Props) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState('');
  const windows = /Windows/i.test(navigator.userAgent || navigator.platform);
  const helper = windows ? '& "$env:CLIORA_TEAM_HELPER"' : '"$CLIORA_TEAM_HELPER"';
  const command = (verb: string) => helper + ' --cliora-internal-team-cli-v1 ' + verb + (windows ? ' | Out-String -Stream' : '');

  return (
    <div className={styles.terminalBox} data-team-terminal-help="">
      <div className={styles.terminalSummary}>
        <p className={styles.prose}>{t('sessions.teamTerminalCollabReady')}</p>
        {onNudge && (
          <div className={styles.actions}>
            <Button
              size="sm"
              variant="secondary"
              disabled={!canNudge || nudging}
              loading={nudging}
              icon={<Icon name="terminal" size={13} />}
              data-team-nudge-terminal=""
              onClick={onNudge}
            >
              {t('sessions.teamTerminalNudgeAction')}
            </Button>
          </div>
        )}
        {nudgeFeedback && <p className={styles.quiet} role="status">{nudgeFeedback}</p>}
        {nudgeError && <p className={styles.error} role="alert">{nudgeError}</p>}
      </div>
      <details className={styles.context} data-team-terminal-advanced="">
        <summary>{t('sessions.teamTerminalAdvancedHelp')}</summary>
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
    </div>
  );
}
