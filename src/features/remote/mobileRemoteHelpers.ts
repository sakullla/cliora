import type {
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

export const CLIORA_RELEASES_URL = 'https://github.com/sakullla/cliora/releases';

export type MobileRemoteCapsuleState = 'off' | 'ready' | 'online' | 'error';

export type MobileHandoffTarget = {
  sessionId: string;
  kind: 'acp' | 'pty';
  title?: string;
};

export function readMobileRemoteError(error: unknown, fallback: string): string {
  if (typeof error === 'string' && error.trim()) return error.trim();
  if (error && typeof error === 'object' && 'message' in error) {
    const msg = (error as { message?: unknown }).message;
    if (typeof msg === 'string' && msg.trim()) return msg.trim();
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

/** Build a ready-to-run Docker command matching `mobile-relay/README.md`. */
export function buildRelayDockerCommand(tokenDraft: string): string {
  const token = tokenDraft.trim() || '<YOUR_ROOM_TOKEN>';
  return [
    'docker run -d --name cliora-mobile-relay --restart unless-stopped \\',
    '  -p 127.0.0.1:8787:8787 \\',
    `  -e CLIORA_RELAY_TOKEN="${token}" \\`,
    '  ghcr.io/sakullla/cliora-mobile-relay:latest',
  ].join('\n');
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

function parseHttpOrigin(rawUrl: string): string | null {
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

export function isLoopbackEndpointUrl(rawUrl: string): boolean {
  try {
    const normalized = rawUrl.trim().replace(/^ws:/i, 'http:').replace(/^wss:/i, 'https:');
    const host = new URL(normalized).hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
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
