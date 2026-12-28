import { classifyConnectionReason, isLanOnlyEndpoints } from '../../models/companionModels';
import { useMobileI18n, type MobileMessageKey } from '../../i18n/mobileI18n';
import type { ConnectionStatus, HostProfileSummary } from '../../types/companion';

type Translate = ReturnType<typeof useMobileI18n>['t'];
type HostState = 'connected' | 'reconnecting' | 'disabled' | 'revoked' | 'host_offline';

export function hostState(host: HostProfileSummary, status: ConnectionStatus | null): HostState {
  if (host.enabled === false) return 'disabled';
  if (status?.state === 'connected') return 'connected';
  if (status?.reason?.toLowerCase().includes('revoked')) return 'revoked';
  return status?.state === 'reconnecting' ? 'reconnecting' : 'host_offline';
}

const STATE_LABEL: Record<HostState, MobileMessageKey> = {
  connected: 'hosts.status.connected',
  reconnecting: 'wb.hostStatus.reconnecting',
  disabled: 'wb.hostStatus.disabled',
  revoked: 'hosts.status.revoked',
  host_offline: 'wb.hostStatus.host_offline',
};

/** For example "Connected · LAN · Read-only". Full control is the normal case and is not mentioned. */
export function hostSummary(host: HostProfileSummary, status: ConnectionStatus | null, t: Translate): string {
  const state = hostState(host, status);
  return [
    t(STATE_LABEL[state]),
    state === 'connected' && status?.activeTransport && t(`transport.${status.activeTransport}`),
    host.permission !== 'control' && t('perm.readonly'),
  ].filter(Boolean).join(' · ');
}

/** What keeps the host away and what to do about it, or null when nothing more is known. */
export function hostProblem(host: HostProfileSummary, status: ConnectionStatus | null, t: Translate): string | null {
  const state = hostState(host, status);
  if (state === 'connected' || state === 'disabled') return null;
  if (state === 'revoked') return t('conn.revoked.detail');
  const { code } = classifyConnectionReason(status?.reason, {
    lanOnly: isLanOnlyEndpoints(host.endpoints),
    routeAttempts: status?.routeAttempts,
  });
  switch (code) {
    case 'desktop_sleeping':
    case 'host_shutting_down':
    case 'unreachable_lan_only':
    case 'unreachable_routes':
    case 'network_lost':
    case 'timeout':
    case 'handshake_failed':
    case 'relay_unreachable':
    case 'mixed_content':
    case 'protocol_version_mismatch':
    case 'disconnected':
      return t(`conn.reason.${code}`);
    default:
      return state === 'host_offline' ? t('conn.host_offline.detail') : null;
  }
}
