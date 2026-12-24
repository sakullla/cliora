import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { GuideDialog } from '../../../components/GuideDialog';
import { Icon } from '../../../components/Icon';
import { Button } from '../../../components/ui';
import { writeClipboard } from '../../../lib/clipboard';
import type { AcpSessionSnapshot, AcpTransportStatus } from '../../../types/acp';
import styles from './acpComposer.module.css';

/** The agent's own name and version as it reported them, if it did. */
export function agentIdentity(snapshot: AcpSessionSnapshot): string {
  const info = snapshot.agent?.agentInfo;
  const name = (info?.title || info?.name || '').trim();
  const version = (info?.version || '').trim();
  return [name, version].filter(Boolean).join(' ');
}

/** How this conversation is carried: the transport, its host, its authentication
 *  and the error that stopped it. A certificate problem is named, never described
 *  as a connection this host could have made without checking it. */
export function transportLine(t: { (key: string): string; (key: string, options: Record<string, unknown>): string }, transport: AcpTransportStatus): string {
  const parts = [
    t(`sessions.acpTransportKind_${transport.kind}`),
    transport.host ?? t(`sessions.acpTransportTarget_${transport.target}`),
    t(`sessions.acpTransportAuth_${transport.auth}`),
    t('sessions.acpTransportGeneration', { generation: transport.generation }),
  ];
  return parts.join(' · ');
}

export function transportFailure(t: { (key: string): string; (key: string, options: Record<string, unknown>): string }, transport: AcpTransportStatus): string {
  const error = transport.error;
  if (!error) return '';
  const certificate = error.certificate
    ? ` ${t(`sessions.acpTransportCertificate_${error.certificate}`)}`
    : '';
  return `${error.message}${certificate}`;
}

/**
 * The conversation's diagnostics (the agent's error output and protocol warnings, as
 * the host redacted them) with the agent's name and version, opened from the pane
 * menu while the conversation runs. They stay out of the conversation itself; the
 * copy is exactly the text shown. Closing returns focus where it came from.
 */
export function AcpDiagnosticsDialog({ open, snapshot, toolName, onClose, onReconnect, onResumeHistory }: {
  open: boolean;
  snapshot: AcpSessionSnapshot;
  toolName: string;
  onClose: () => void;
  /** Open a new connection generation for an endpoint conversation. */
  onReconnect?: () => void;
  /** Ask the agent to continue this conversation on the new connection. */
  onResumeHistory?: () => void;
}) {
  const { t } = useTranslation();
  const [result, setResult] = useState<'' | 'copied' | 'failed'>('');
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  useEffect(() => { if (!open) setResult(''); }, [open]);
  const text = snapshot.diagnostics.join('\n');
  const agent = agentIdentity(snapshot);
  const connection = snapshot.connection;
  const preference = connection?.preference === 'auto' ? t('sessions.acpProtocolAuto') : t('sessions.acpProtocolV1');
  const copyLabel = result === 'copied' ? t('sessions.acpCopied') : result === 'failed' ? t('sessions.acpCopyFailed') : t('sessions.acpCopyDiagnostics');

  return <GuideDialog open={open} wide title={t('sessions.acpDiagnosticsTitle', { tool: toolName })} hint={t('sessions.acpDiagnosticsHint')} onClose={onClose}>
    <div className={styles.diagnostics} data-acp-diagnostics-dialog="">
      <div className={styles.diagnosticsHead}>
        <div className={styles.diagnosticsMeta}>
          <span className={styles.diagnosticsAgent} data-acp-agent="">
            <Icon name="terminal" size={13} />
            {agent ? t('sessions.acpDiagnosticsAgent', { agent }) : t('sessions.acpDiagnosticsAgentUnknown')}
          </span>
          {/* What this connection actually negotiated, and why it differs from
              the preference. An old snapshot without the descriptor shows nothing. */}
          {connection && <span className={styles.diagnosticsAgent} data-acp-connection="">
            <Icon name="info" size={13} />
            {t('sessions.acpConnectionSummary', { preference, version: connection.version })}
          </span>}
          {connection?.downgrade && <span className={styles.diagnosticsAgent} data-acp-downgrade="">
            {t('sessions.acpConnectionDowngrade', {
              requested: connection.downgrade.requested,
              supported: connection.downgrade.supported.length ? connection.downgrade.supported.join('、') : t('sessions.acpConnectionUnstated'),
              reason: connection.downgrade.message,
            })}
          </span>}
          {!!connection?.limits.length && <span className={styles.diagnosticsAgent} data-acp-limits="">
            {connection.limits.map((limit) => t(`sessions.acpLimit_${limit}`)).join(' · ')}
          </span>}
          {/* How this connection is carried, and the one failure that stopped it.
              An endpoint can open a new generation; a stdio or SSH process cannot. */}
          {snapshot.transport && <span className={styles.diagnosticsAgent} data-acp-transport={snapshot.transport.phase}>
            <Icon name="server" size={13} />
            {transportLine(t, snapshot.transport)}
          </span>}
          {snapshot.transport?.error && <span className={styles.diagnosticsAgent} data-acp-transport-error={snapshot.transport.error.code}>
            {transportFailure(t, snapshot.transport)}
          </span>}
        </div>
        <div className={styles.diagnosticsActions}>
          {snapshot.transport?.target === 'endpoint' && onReconnect && snapshot.transport.phase !== 'ready' && <Button
            size="sm"
            variant="secondary"
            data-acp-reconnect=""
            onClick={onReconnect}
            icon={<Icon name="refresh" size={13} />}
          >{t('sessions.acpReconnect')}</Button>}
          {/* Continuing the conversation is its own, explicit action: only it asks
              the agent to replay history, and only after a new connection exists. */}
          {snapshot.transport?.target === 'endpoint' && onResumeHistory && snapshot.transport.phase === 'ready'
            && !!snapshot.nativeSessionId && snapshot.state !== 'running' && snapshot.state !== 'stopping' && <Button
            size="sm"
            variant="secondary"
            data-acp-resume-history=""
            onClick={onResumeHistory}
            icon={<Icon name="clock" size={13} />}
          >{t('sessions.acpResumeHistory')}</Button>}
          <Button size="sm" variant="secondary" data-copy-result={result || undefined} disabled={!text} onClick={() => {
            // The clipboard call runs first, inside the click (see writeClipboard).
            void writeClipboard(text).then((ok) => {
              setResult(ok ? 'copied' : 'failed');
              window.clearTimeout(timer.current);
              timer.current = window.setTimeout(() => setResult(''), 1600);
            });
          }} icon={<Icon name={result === 'copied' ? 'check' : 'copy'} size={13} />}>{copyLabel}</Button>
        </div>
      </div>
      {text
        ? <pre className={styles.diagnosticsText} tabIndex={0} aria-label={t('sessions.acpDiagnostics', { count: snapshot.diagnostics.length })}>{text}</pre>
        : <p className={styles.diagnosticsEmpty} role="status" data-acp-diagnostics-empty="">{t('sessions.acpDiagnosticsEmpty')}</p>}
    </div>
  </GuideDialog>;
}
