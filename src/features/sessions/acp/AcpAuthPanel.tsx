import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../../components/Icon';
import { confirmAction } from '../../../lib/confirm';
import { formatSkippedProtectedKeysNotice } from '../../../lib/envVars';
import type { AcpSessionSnapshot } from '../../../types/acp';
import type { LaunchPreview } from '../../../types/launch';
import { acpProtocolLoginMethods } from '../acpSession';
import type { WorkbenchMenuNode } from '../workbenchMenuModel';
import { AcpMoreMenu } from './AcpMoreMenu';
import { visibleControls } from './acpView';
import styles from './acpComposer.module.css';
import { errorMessage } from '../../../lib/feedback';

/** Agent-supplied method names can already be complete actions. */
function loginLabel(name: string, fallback: string): string {
  return /登录|\b(?:log|sign)[ -]?in\b/i.test(name) ? name : fallback;
}

function errorText(value: unknown): string {
  return errorMessage(value);
}

/**
 * Stands in for the composer while the agent waits for a login. The first method the
 * agent can complete over the protocol is the one button; the other ways and the
 * sign-out are in the menu beside it. A failed login says why and stays here to be
 * tried again. A login the agent runs in its own terminal flow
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

  // The first way the agent lists leads; without one, its own terminal login does.
  const [primary, ...rest] = methods;
  const methodName = (method: { id: string; name?: string | null }) => visibleControls(method.name || method.id);
  const methodLabel = (method: { id: string; name?: string | null }) => loginLabel(methodName(method), t('sessions.acpLoginWith', { name: methodName(method) }));
  const signingIn = !!busy && busy !== 'terminal' && busy !== 'logout';

  function moreNodes(): WorkbenchMenuNode[] {
    const nodes: WorkbenchMenuNode[] = rest.map((method) => ({
      kind: 'action',
      id: `login-${method.id}`,
      label: methodLabel(method),
      detail: method.description ? visibleControls(method.description) : undefined,
      icon: 'user',
      dataAttrs: { 'data-acp-login-method': method.id },
      onSelect: () => { void login(method.id); },
    }));
    if (primary && onLoginTerminal) nodes.push({
      kind: 'action',
      id: 'login-terminal',
      label: t('sessions.acpLoginTerminal'),
      detail: t('sessions.acpLoginTerminalHint', { tool: toolName }),
      icon: 'terminal',
      dataAttrs: { 'data-acp-login-terminal': '' },
      onSelect: () => { void terminal(); },
    });
    // Ways this conversation cannot run itself: the terminal login is where they happen.
    for (const method of others) nodes.push({
      kind: 'action',
      id: `login-other-${method.id}`,
      label: t('sessions.acpLoginTerminalMethod', { name: methodName(method) }),
      detail: method.description ? visibleControls(method.description) : undefined,
      icon: 'info',
      disabled: !onLoginTerminal,
      dataAttrs: { 'data-acp-login-other': method.id },
      onSelect: () => { void terminal(); },
    });
    if (maySignOut) nodes.push({ kind: 'divider', id: 'login-divider' }, {
      kind: 'action',
      id: 'logout',
      label: t('sessions.acpLogout'),
      detail: t('sessions.acpLogoutHint', { tool: toolName }),
      icon: 'arrowLeft',
      dataAttrs: { 'data-acp-logout': '' },
      onSelect: () => { void signOut(); },
    });
    return nodes;
  }
  const hasMore = rest.length > 0 || others.length > 0 || maySignOut || (!!primary && !!onLoginTerminal);

  return <section className={styles.auth} data-acp-auth="" data-card="auth" aria-label={t('sessions.acpLoginTitle', { tool: toolName })}>
    <div className={styles.authHead}>
      <strong className={styles.authTitle}><Icon name="lock" size={14} />{t('sessions.acpLoginTitle', { tool: toolName })}</strong>
      <p className={styles.authHint}>{t(primary ? 'sessions.acpLoginHint' : 'sessions.acpLoginNoMethods', { tool: toolName })}</p>
    </div>
    {reason && <p className={styles.error} role="alert" data-acp-auth-error="">{visibleControls(reason)}</p>}
    {outcome && <p className={styles.authDetail} role="status" data-acp-auth-outcome="">{outcome}</p>}
    <div className={styles.authActions}>
      {primary ? <button
        type="button"
        className={styles.button}
        data-variant="primary"
        data-acp-login-primary=""
        title={primary.description ? visibleControls(primary.description) : undefined}
        disabled={!!busy}
        aria-busy={signingIn || undefined}
        onClick={() => void login(primary.id)}
      >
        {signingIn ? t('sessions.acpLoginRunning') : methodLabel(primary)}
      </button> : onLoginTerminal && <button
        type="button"
        className={styles.button}
        data-variant="primary"
        data-acp-login-primary=""
        title={t('sessions.acpLoginTerminalHint', { tool: toolName })}
        disabled={!!busy}
        aria-busy={busy === 'terminal' || undefined}
        onClick={() => void terminal()}
      >
        <Icon name="terminal" size={12} />{t('sessions.acpLoginTerminal')}
      </button>}
      {hasMore && <AcpMoreMenu
        label={t('sessions.acpLoginMore')}
        disabled={!!busy}
        triggerAttrs={{ 'data-acp-auth-more': '' }}
        nodes={moreNodes}
      />}
    </div>
  </section>;
}
