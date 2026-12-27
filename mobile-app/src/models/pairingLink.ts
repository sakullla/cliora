export const PAIRING_URI_PREFIX = 'cliora-pair://v2/';

export interface WebHashPairingLaunch {
  /** Normalized `cliora-pair://v2/<base64url>` URI. */
  uri: string;
  /** Raw base64url ticket payload from `#pair=...`. */
  payload: string;
  /** Optional target session ID from `&session=...`. */
  targetSessionId: string | null;
  /** Optional target session kind (`acp` | `pty`) from `&kind=...`. */
  targetSessionKind: 'acp' | 'pty' | null;
}

/** Parse `#pair=<base64url>[&session=<id>&kind=acp|pty]` from a URL or location hash. */
export function parseWebHashLaunchParams(hashOrUrl: string): WebHashPairingLaunch | null {
  const trimmed = hashOrUrl.trim();
  if (!trimmed) return null;

  const hashIdx = trimmed.indexOf('#');
  const fragment =
    hashIdx >= 0
      ? trimmed.slice(hashIdx + 1)
      : trimmed.startsWith('pair=')
        ? trimmed
        : '';
  if (!fragment) return null;

  let payload: string | null = null;
  let targetSessionId: string | null = null;
  let targetSessionKind: 'acp' | 'pty' | null = null;

  for (const part of fragment.split('&')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx < 0) continue;
    const key = part.slice(0, eqIdx).trim();
    const rawVal = part.slice(eqIdx + 1).trim();
    if (!rawVal) continue;

    if (key === 'pair') {
      payload = rawVal;
    } else if (key === 'session') {
      try {
        const decoded = decodeURIComponent(rawVal).trim();
        if (decoded) targetSessionId = decoded;
      } catch {
        targetSessionId = rawVal;
      }
    } else if (key === 'kind') {
      const normalized = rawVal.toLowerCase();
      if (normalized === 'acp' || normalized === 'pty') {
        targetSessionKind = normalized;
      }
    }
  }

  if (!payload) return null;
  return {
    uri: `${PAIRING_URI_PREFIX}${payload}`,
    payload,
    targetSessionId,
    targetSessionKind,
  };
}
