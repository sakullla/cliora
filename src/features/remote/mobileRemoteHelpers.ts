import type {
  EndpointCandidate,
  IssuedPairingTicket,
  MobileRemoteDiagnosticCheck,
  MobileRemoteDiagnosticStatus,
  MobileRemoteStatus,
  NotifyChannelKind,
  NotifyEventType,
  QuickTunnelState,
  RelayBridgeState,
} from '../../types/mobileRemote';
import { CONFIGURABLE_NOTIFY_EVENTS } from '../../types/mobileRemote';
import type { Tone } from '../../lib/statusTone';
import { errorMessage } from '../../lib/feedback';

export const CLIORA_RELEASES_URL = 'https://github.com/sakullla/cliora/releases';
export const DEFAULT_VAPID_SUBJECT = 'https://github.com/sakullla/cliora';

export type VapidSubjectValidationResult =
  | 'ok'
  | 'invalid_scheme'
  | 'localhost_forbidden'
  | 'invalid_format';

export type RelayDockerCommandOptions = {
  enableWebPush?: boolean;
  trustedProxies?: string;
};

function isPrivateOrLoopbackIp(host: string): boolean {
  const bare = host.replace(/^\[|\]$/g, '').toLowerCase();
  if (bare === '::1' || bare === '::' || bare.startsWith('fe80:') || bare.startsWith('fc') || bare.startsWith('fd')) {
    return true;
  }
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(bare);
  if (!v4) return false;
  const [a, b] = [Number(v4[1]), Number(v4[2])];
  return (
    a === 0
    || a === 10
    || a === 127
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || a >= 224
  );
}

/** Validate an RFC 8292 VAPID `sub` contact URI (`https://...` or non-localhost `mailto:...`). */
export function validateVapidSubject(raw: string): VapidSubjectValidationResult {
  const trimmed = raw.trim();
  if (!trimmed) return 'ok';
  if (trimmed.length > 256 || /[\s\u0000-\u001f\u007f]/.test(trimmed)) {
    return 'invalid_format';
  }
  const lower = trimmed.toLowerCase();
  if (lower.startsWith('mailto:')) {
    const addr = trimmed.slice(7);
    const parts = addr.split('@');
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      return 'invalid_format';
    }
    const domain = parts[1].toLowerCase();
    if (
      domain === 'localhost'
      || domain.endsWith('.localhost')
      || domain.endsWith('.local')
      || domain.endsWith('.internal')
      || domain.startsWith('[')
      || domain.endsWith(']')
      || domain.startsWith('.')
      || domain.endsWith('.')
      || domain.includes('..')
      || !domain.includes('.')
      || isPrivateOrLoopbackIp(domain)
    ) {
      return 'localhost_forbidden';
    }
    return 'ok';
  }
  if (!lower.startsWith('https://')) {
    return lower.startsWith('http://') ? 'invalid_scheme' : 'invalid_scheme';
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return 'invalid_format';
  }
  if (parsed.protocol !== 'https:' || !parsed.hostname) {
    return 'invalid_scheme';
  }
  const host = parsed.hostname.replace(/\.$/, '').toLowerCase();
  if (
    host === 'localhost'
    || host.endsWith('.localhost')
    || host.endsWith('.local')
    || host.endsWith('.internal')
    || isPrivateOrLoopbackIp(host)
    || !host.includes('.')
  ) {
    return 'localhost_forbidden';
  }
  return 'ok';
}

export type MobileRemoteCapsuleState = 'off' | 'ready' | 'online' | 'error';

export type MobileHandoffTarget = {
  sessionId: string;
  kind: 'acp' | 'pty';
  title?: string;
  directory?: string | null;
};

export function readMobileRemoteError(error: unknown, fallback: string): string {
  if (typeof error === 'string' && error.trim()) return error.trim();
  if (error && typeof error === 'object' && 'message' in error && typeof error.message === 'string') {
    const msg = errorMessage(error).trim();
    if (msg) return msg;
  }
  return fallback;
}

export function formatUnixSeconds(unixSecs: number | null | undefined, locale: string): string {
  if (!unixSecs || unixSecs <= 0) return '';
  try {
    return new Intl.DateTimeFormat(locale, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).format(new Date(unixSecs * 1000));
  } catch {
    return new Date(unixSecs * 1000).toLocaleString();
  }
}

export function formatCountdown(remainingSecs: number): string {
  const clamped = Math.max(0, Math.floor(remainingSecs));
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export function getMobileRemoteCapsuleState(status: MobileRemoteStatus | null): MobileRemoteCapsuleState {
  if (!status) return 'off';
  if (status.running && status.config.enabled && status.activeDeviceCount > 0 && !status.listenError) return 'online';
  if (
    status.listenError
    || status.relay?.state === 'error'
    || status.quickTunnel?.state === 'error'
  ) {
    return 'error';
  }
  if (!status.config.enabled || !status.running) return 'off';
  if (status.activeDeviceCount > 0) return 'online';
  return 'ready';
}

export function relayBadgeTone(state: RelayBridgeState): Tone {
  switch (state) {
    case 'connected': return 'success';
    case 'connecting': return 'info';
    case 'error': return 'danger';
    default: return 'neutral';
  }
}

export function quickTunnelBadgeTone(state: QuickTunnelState): Tone {
  switch (state) {
    case 'running': return 'success';
    case 'starting': return 'info';
    case 'error': return 'danger';
    default: return 'neutral';
  }
}

export function diagnosticStatusTone(status: MobileRemoteDiagnosticStatus): Tone {
  switch (status) {
    case 'ok': return 'success';
    case 'warn': return 'warning';
    case 'error': return 'danger';
    default: return 'neutral';
  }
}

const KNOWN_DIAG_CODES = new Set([
  'service_disabled',
  'listener_ok',
  'listener_failed',
  'lan_ready',
  'lan_no_interface',
  'tailscale_ready',
  'tailscale_not_detected',
  'quick_tunnel_not_installed',
  'quick_tunnel_idle',
  'quick_tunnel_running',
  'quick_tunnel_unreachable',
  'quick_tunnel_error',
  'tunnel_unconfigured',
  'tunnel_invalid_url',
  'tunnel_ok',
  'tunnel_http_error',
  'tunnel_unreachable',
  'relay_unconfigured',
  'relay_incomplete_config',
  'relay_invalid_url',
  'relay_healthz_failed',
  'relay_ws_failed',
  'relay_auth_failed',
  'relay_ok',
  'relay_health_ok', 'relay_health_unknown', 'relay_incompatible', 'relay_capacity',
  'relay_busy', 'relay_room_full', 'relay_timeout', 'relay_tls_failed', 'relay_disconnected',
  'relay_protocol_mismatch', 'relay_host_replaced', 'relay_host_conflict', 'relay_rate_limited',
  'relay_room_ok', 'relay_host_online', 'relay_host_offline', 'relay_device_online', 'relay_device_waiting',
  'web_available', 'web_absent', 'web_unverified', 'web_unrecognized', 'web_stale',
]);

export function resolveDiagnosticCodeKey(code: MobileRemoteDiagnosticCheck['code']): string {
  return KNOWN_DIAG_CODES.has(code) ? code : 'unknown';
}

function randomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  return bytes;
}

const ROOM_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

/** Generate a human-readable room ID and a 32-byte standard Base64 room token matching `cliora-mobile-relay`. */
export function generateRelayCredentials(): { roomId: string; token: string } {
  const idBytes = randomBytes(8);
  let suffix = '';
  for (let i = 0; i < idBytes.length; i += 1) {
    suffix += ROOM_ALPHABET[idBytes[i] % ROOM_ALPHABET.length];
  }
  const tokenBytes = randomBytes(32);
  let binary = '';
  for (let i = 0; i < tokenBytes.length; i += 1) {
    binary += String.fromCharCode(tokenBytes[i]);
  }
  return {
    roomId: `studio-${suffix}`,
    token: btoa(binary),
  };
}

/** Never interpolate secrets into clipboard templates or visible deployment instructions. */
export function buildRelayDockerCommand(
  withWeb: boolean,
  options: RelayDockerCommandOptions = {},
): string {
  const token = '<YOUR_ROOM_TOKEN>';
  const enableWebPush = options.enableWebPush ?? withWeb;
  const trustedProxies = (options.trustedProxies ?? '127.0.0.1/32,::1/128').trim();
  const trailingArgs: string[] = [];
  if (enableWebPush) {
    trailingArgs.push('--enable-web-push');
  }
  if (trustedProxies) {
    trailingArgs.push(`--trusted-proxies "${trustedProxies}"`);
  }
  const lines = [
    'docker run -d --name cliora-mobile-relay --restart unless-stopped \\',
    '  -p 127.0.0.1:8787:8787 \\',
    `  -e CLIORA_RELAY_TOKEN="${token}" \\`,
    ...(!withWeb ? ['  -e CLIORA_RELAY_WEB_DIR="" \\'] : []),
  ];
  if (trailingArgs.length > 0) {
    lines.push('  ghcr.io/sakullla/cliora-mobile-relay:latest \\');
    lines.push(`  ${trailingArgs.join(' ')}`);
  } else {
    lines.push('  ghcr.io/sakullla/cliora-mobile-relay:latest');
  }
  return lines.join('\n');
}

export function buildNotifyPreset(
  kind: NotifyChannelKind,
  isEnglish: boolean,
): {
  kind: NotifyChannelKind;
  name: string;
  endpointUrl: string;
  events: Exclude<NotifyEventType, 'test'>[];
} {
  const defaultEvents: Exclude<NotifyEventType, 'test'>[] = [
    'approval',
    'answer',
    'secret_desktop_only',
    'failure',
  ];
  switch (kind) {
    case 'ntfy': {
      const suffixBytes = randomBytes(4);
      const suffix = Array.from(suffixBytes, (b) => b.toString(16).padStart(2, '0')).join('');
      return {
        kind: 'ntfy',
        name: isEnglish ? 'ntfy Mobile Push' : 'ntfy 手机推送',
        endpointUrl: `https://ntfy.sh/cliora-alerts-${suffix}`,
        events: [...defaultEvents],
      };
    }
    case 'bark':
      return {
        kind: 'bark',
        name: isEnglish ? 'iPhone Bark Push' : 'iPhone Bark 推送',
        endpointUrl: 'https://api.day.app/<your-bark-key>',
        events: [...defaultEvents],
      };
    default:
      return {
        kind: 'webhook',
        name: isEnglish ? 'Team Webhook' : '通用 Webhook',
        endpointUrl: 'https://hooks.example.com/cliora',
        events: [...CONFIGURABLE_NOTIFY_EVENTS],
      };
  }
}

export function parseHttpOrigin(rawUrl: string): string | null {
  try {
    const normalized = rawUrl.trim().replace(/^ws:/i, 'http:').replace(/^wss:/i, 'https:');
    const parsed = new URL(normalized);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

/**
 * Returns `true` when `ticket.webUrl` targets a desktop-served HTTP(S) origin where
 * `POST /api/pair-code` is available (LAN, Tailscale, or direct tunnel), and `false`
 * when `webUrl` is missing, invalid, or points solely to a `relay` endpoint origin.
 */
export function isDirectDesktopWebUrl(ticket: IssuedPairingTicket | null): boolean {
  if (!ticket?.webUrl) return false;
  let webOrigin: string;
  try {
    const parsed = new URL(ticket.webUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    webOrigin = parsed.origin;
  } catch {
    return false;
  }

  let matchesRelayOrigin = false;
  let matchesDirectOrigin = false;
  for (const ep of ticket.endpoints ?? []) {
    const epOrigin = parseHttpOrigin(ep.url);
    if (!epOrigin || epOrigin !== webOrigin) continue;
    if (ep.kind === 'relay') {
      matchesRelayOrigin = true;
    } else {
      matchesDirectOrigin = true;
    }
  }

  if (matchesRelayOrigin && !matchesDirectOrigin) {
    return false;
  }
  return true;
}

export function mobilePairingOrigin(rawUrl: string): string | null {
  const origin = parseHttpOrigin(rawUrl);
  if (!origin) return null;
  // URL canonicalizes abbreviated IPv4 and IPv4-mapped IPv6 (e.g. [::ffff:7f00:2]).
  const host = new URL(origin).hostname.replace(/\.$/, '');
  if (host === 'localhost' || host.endsWith('.localhost')
    || host === '0.0.0.0' || host === '[::]' || host === '[::1]'
    || /^127(?:\.\d+){3}$/.test(host) || /^\[::ffff:7f[\da-f]{2}:[\da-f]+\]$/.test(host)) return null;
  return origin;
}

export function mobilePairingEndpoints(endpoints: readonly EndpointCandidate[]) {
  return endpoints.filter((ep) => mobilePairingOrigin(ep.url) !== null);
}

export function mobileNetworkRoutes(status: MobileRemoteStatus | null, endpoints = status?.endpoints ?? []) {
  const routes = mobilePairingEndpoints(endpoints);
  const quickOrigin = status?.quickTunnel?.state === 'running' && status.quickTunnel.publicUrl
    ? mobilePairingOrigin(status.quickTunnel.publicUrl) : null;
  const tunnels = routes.filter((ep) => ep.kind === 'tunnel');
  return {
    lanEndpoints: routes.filter((ep) => ep.kind === 'lan'),
    tailscaleEndpoints: routes.filter((ep) => ep.kind === 'tailscale'),
    hasQuickTunnel: tunnels.some((ep) => parseHttpOrigin(ep.url) === quickOrigin),
    hasCustomTunnel: tunnels.some((ep) => parseHttpOrigin(ep.url) !== quickOrigin),
    hasRelayConnected: status?.relay.state === 'connected' && routes.some((ep) => ep.kind === 'relay'),
  };
}

/**
 * Auto-close the handoff dialog ONLY when remote control transitions from enabled -> disabled
 * externally while the dialog is open. When opened while disabled, keep the dialog open so the
 * one-click enable & pair guidance card (`data-mobile-handoff-off`) stays visible (R8).
 */
export function shouldAutoCloseHandoff(wasEnabledWhileOpen: boolean, nextEnabled: boolean): boolean {
  return wasEnabledWhileOpen && !nextEnabled;
}

export async function copyTextSafe(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through cleanly in restricted contexts.
  }
  return false;
}
