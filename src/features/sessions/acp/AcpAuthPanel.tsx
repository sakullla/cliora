import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import { confirmAction } from '../../../lib/confirm';
import { formatSkippedProtectedKeysNotice } from '../../../lib/envVars';
import type { AcpSessionSnapshot } from '../../../types/acp';
import type { LaunchPreview } from '../../../types/launch';
import { acpProtocolLoginMethods } from '../acpSession';
import { visibleControls } from './acpView';
import styles from './acpComposer.module.css';

/** Agent-supplied method names can already be complete actions. */
function loginLabel(name: string, fallback: string): string {
  return /登录|\b(?:log|sign)[ -]?in\b/i.test(name) ? name : fallback;
}

function errorText(value: unknown): string {
  return String((value as { message?: string })?.message ?? value);
}

/**
 * Stands in for the composer while the agent waits for a login. Each method the
 * agent can complete over the protocol is a button; a failed login says why and
 * stays here to be tried again. A login the agent runs in its own terminal flow
 * is confirmed first: the dialog names the program, the target, the directory and
 * the way it logs in, and the arguments stay an array — nothing is joined into a
 * shell line. A sign-out is offered only when the agent published one, and its
 * confirmation names what it affects. Cliora never reads or keeps the
 * credentials.
 */
export function AcpAuthPanel({ snapshot, toolName, onAuthenticate, onLoginTerminal, onPreviewTerminalLogin, onLogout }: {
  snapshot: AcpSessionSnapshot;
  toolName: string;
  onAuthenticate: (methodId: string) => Promise<void>;
  /** Absent where no terminal can be opened. */
  onLoginTerminal?: () => Promise<void>;
  /** What the terminal login will run, for its confirmation. */
  onPreviewTerminalLogin?: () => Promise<LaunchPreview>;
  /** Absent where the agent published no sign-out method. */
  onLogout?: (methodId: string | null) => Promise<void>;
}) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [outcome, setOutcome] = useState('');
  const methods = acpProtocolLoginMethods(snapshot);
  const others = (snapshot.agent?.authMethods ?? []).filter((method) => method.type !== 'agent');
  const reason = error || snapshot.authError || '';
  const maySignOut = !!onLogout && snapshot.agent?.logout === true && (snapshot.agent?.authMethods ?? []).length > 0;

  async function login(methodId: string) {
    if (busy) return;
    setBusy(methodId);
    setError('');
    setOutcome('');
    try { await onAuthenticate(methodId); }
    catch (value) { setError(t('sessions.acpLoginFailed', { reason: errorText(value) })); }
    finally { setBusy(''); }
  }

  async function terminal() {
    if (busy || !onLoginTerminal) return;
    setBusy('terminal');
    setError('');
    setOutcome('');
    try {
      // What will run is resolved by the same planner the launch uses; the user
      // confirms the program, target, directory and way before anything opens.
      if (onPreviewTerminalLogin) {
        const preview = await onPreviewTerminalLogin();
        // The arguments are shown as the array they are, so a value that holds
        // spaces stays one argument instead of reading as two.
        const skippedNotice = formatSkippedProtectedKeysNotice(preview.env, t);
        const facts = [
          t('sessions.acpLoginPreviewProgram', { program: preview.program }),
          t('sessions.acpLoginPreviewArgs', { args: JSON.stringify(preview.args) }),
          t('sessions.acpLoginPreviewHost', { host: preview.host === 'local' ? t('sessions.acpLoginPreviewLocal') : preview.host }),
          t('sessions.acpLoginPreviewDirectory', { directory: preview.directory }),
          t('sessions.acpLoginPreviewMethod', { tool: toolName }),
          preview.account ? t('sessions.acpLoginPreviewAccount', { account: preview.account }) : '',
          skippedNotice,
        ].filter(Boolean).join('\n');
        const accepted = await confirmAction(facts, () => true, {
          title: t('sessions.acpLoginTerminal'),
          confirmLabel: t('sessions.acpLoginTerminalConfirm'),
        });
        if (!accepted) { setOutcome(t('sessions.acpLoginCancelled')); return; }
      }
      await onLoginTerminal();
      setOutcome(t('sessions.acpLoginTerminalOpened'));
    } catch (value) { setError(errorText(value)); }
    finally { setBusy(''); }
  }

  async function signOut() {
    if (busy || !onLogout) return;
    const impact = [
      t('sessions.acpLogoutImpactTarget', { tool: toolName, directory: visibleControls(snapshot.directory) }),
      t('sessions.acpLogoutImpactScope'),
    ].join('\n');
    const accepted = await confirmAction(impact, () => true, {
      title: t('sessions.acpLogout'),
      confirmLabel: t('sessions.acpLogout'),
      destructive: true,
    });
    if (!accepted) { setOutcome(t('sessions.acpLogoutCancelled')); return; }
    setBusy('logout');
    setError('');
    setOutcome('');
    try { await onLogout(null); }
    catch (value) { setError(t('sessions.acpLogoutFailed', { reason: errorText(value) })); }
    finally { setBusy(''); }
  }

  return <section className={styles.auth} data-acp-auth="" data-card="auth" aria-label={t('sessions.acpLoginTitle', { tool: toolName })}>
    <div className={styles.authHead}>
      <strong className={styles.authTitle}><Icon name="lock" size={14} />{t('sessions.acpLoginTitle', { tool: toolName })}</strong>
      <p className={styles.authHint}>{t('sessions.acpLoginHint', { tool: toolName })}</p>
    </div>
    {reason && <p className={styles.error} role="alert" data-acp-auth-error="">{visibleControls(reason)}</p>}
    {outcome && <p className={styles.authDetail} role="status" data-acp-auth-outcome="">{outcome}</p>}
    {methods.length > 0 ? <ul className={styles.authMethods}>
      {methods.map((method) => {
        const name = visibleControls(method.name || method.id);
        return <li key={method.id} className={styles.authMethod}>
          <button
            type="button"
            className={styles.button}
            data-variant={methods.length === 1 ? 'primary' : 'secondary'}
            disabled={!!busy}
            aria-busy={busy === method.id || undefined}
            onClick={() => void login(method.id)}
          >
            {busy === method.id ? t('sessions.acpLoginRunning') : loginLabel(name, t('sessions.acpLoginWith', { name }))}
          </button>
          {method.description && <span className={styles.authDetail}>{visibleControls(method.description)}</span>}
        </li>;
      })}
    </ul> : <p className={styles.authHint}>{t('sessions.acpLoginNoMethods', { tool: toolName })}</p>}
    {others.length > 0 && <ul className={styles.authOthers}>
      {others.map((method) => <li key={method.id}>{t('sessions.acpLoginTerminalMethod', { name: visibleControls(method.name || method.id) })}{method.description ? ` · ${visibleControls(method.description)}` : ''}</li>)}
    </ul>}
    {onLoginTerminal && <div className={styles.authTerminal}>
      <button type="button" className={styles.button} data-variant={methods.length ? 'quiet' : 'primary'} disabled={!!busy} onClick={() => void terminal()}><Icon name="terminal" size={12} />{t('sessions.acpLoginTerminal')}</button>
      <span className={styles.authDetail}>{t('sessions.acpLoginTerminalHint', { tool: toolName })}</span>
    </div>}
    {maySignOut && <div className={styles.authTerminal}>
      <button type="button" className={styles.button} data-variant="quiet" disabled={!!busy} onClick={() => void signOut()}><Icon name="arrowLeft" size={12} />{t('sessions.acpLogout')}</button>
      <span className={styles.authDetail}>{t('sessions.acpLogoutHint', { tool: toolName })}</span>
    </div>}
  </section>;
}
