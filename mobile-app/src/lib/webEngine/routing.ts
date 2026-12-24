/**
 * Multi-path endpoint prioritization and mixed-content safe route planning for Web/PWA clients.
 *
 * Route preference:
 * - Default order: `LAN -> Tailscale -> Tunnel -> Relay` (matching `transport.rs`).
 * - When opened in an `https:` page: automatically filters/skips insecure non-loopback `ws://`
 *   candidates to prevent browser mixed-content SecurityErrors, and prefers same-origin `wss://`
 *   endpoints first when available.
 * - When opened in an `http:` page: prefers same-origin `ws://` endpoint first (the exact LAN IP
 *   the user scanned) before falling back to other LAN/Tailscale/Tunnel/Relay routes.
 */

import type { EndpointCandidate, TransportKind } from '../../../../src/types/mobileRemote.ts';
import type { RouteAttemptSummary } from '../../types/companion.ts';
import { ProtocolEngineError } from './crypto.ts';

const TRANSPORT_ORDER: Record<TransportKind, number> = {
  lan: 0,
  tailscale: 1,
  tunnel: 2,
  relay: 3,
};

export interface PageOriginContext {
  protocol: string; // 'http:' | 'https:' | ''
  host: string; // '192.168.1.50:37219' | 'demo.trycloudflare.com'
}

export interface PlannedRoute {
  candidate: EndpointCandidate;
  skipReason: string | null;
}

export function detectBrowserPageOrigin(): PageOriginContext | null {
  if (typeof window === 'undefined' || !window.location) return null;
  const protocol = window.location.protocol;
  const host = window.location.host;
  if (!protocol || !host) return null;
  return { protocol, host };
}

function parseUrlSafe(raw: string): URL | null {
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '::1' || lower === '[::1]';
}

function isSameOriginEndpoint(endpointUrl: string, origin: PageOriginContext | null): boolean {
  if (!origin || !origin.host) return false;
  const parsed = parseUrlSafe(endpointUrl);
  if (!parsed) return false;
  const expectedWsProto = origin.protocol === 'https:' ? 'wss:' : 'ws:';
  return parsed.protocol === expectedWsProto && parsed.host.toLowerCase() === origin.host.toLowerCase();
}

/** Sort and deduplicate endpoint candidates in canonical `LAN -> Tailscale -> Tunnel -> Relay` order. */
export function prioritizeEndpoints(endpoints: readonly EndpointCandidate[]): EndpointCandidate[] {
  const indexed = endpoints.map((ep, idx) => ({ ep, idx }));
  indexed.sort((a, b) => {
    const kindDiff = (TRANSPORT_ORDER[a.ep.kind] ?? 99) - (TRANSPORT_ORDER[b.ep.kind] ?? 99);
    if (kindDiff !== 0) return kindDiff;
    const prioDiff = (a.ep.priority ?? 0) - (b.ep.priority ?? 0);
    if (prioDiff !== 0) return prioDiff;
    return a.idx - b.idx;
  });

  const seen = new Set<string>();
  const out: EndpointCandidate[] = [];
  for (const { ep } of indexed) {
    const trimmed = ep.url.trim();
    if (!trimmed) continue;
    const key = `${ep.kind}::${trimmed}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      kind: ep.kind,
      url: trimmed,
      priority: ep.priority ?? 0,
    });
  }
  return out;
}

const VALID_TRANSPORT_KINDS = new Set<TransportKind>(['lan', 'tailscale', 'tunnel', 'relay']);

/**
 * Strictly validate, deduplicate, and canonically sort host endpoint candidates (R6).
 * Mirrors `mobile-app/src-tauri/src/storage.rs::validate_and_normalize_endpoints`.
 */
export function validateAndNormalizeEndpoints(
  endpoints: readonly EndpointCandidate[],
  hasRelayRoom: boolean,
): EndpointCandidate[] {
  if (!Array.isArray(endpoints) || endpoints.length === 0) {
    throw new ProtocolEngineError('invalid_request', 'At least one valid endpoint is required');
  }

  const cleaned: EndpointCandidate[] = [];
  for (const ep of endpoints) {
    if (!ep || typeof ep !== 'object') {
      throw new ProtocolEngineError('invalid_request', 'Endpoint candidate must be an object');
    }
    if (!VALID_TRANSPORT_KINDS.has(ep.kind)) {
      throw new ProtocolEngineError('invalid_request', `Unsupported endpoint kind '${String(ep.kind)}'`);
    }
    const trimmed = typeof ep.url === 'string' ? ep.url.trim() : '';
    if (!trimmed) {
      throw new ProtocolEngineError('invalid_request', 'Endpoint URL must not be empty');
    }
    if (/\s/.test(trimmed)) {
      throw new ProtocolEngineError(
        'invalid_request',
        `Endpoint URL '${trimmed}' must not contain whitespace`,
      );
    }
    const parsed = parseUrlSafe(trimmed);
    if (!parsed || (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:')) {
      throw new ProtocolEngineError(
        'invalid_request',
        `Endpoint URL '${trimmed}' must use ws:// or wss://`,
      );
    }
    if (!parsed.hostname) {
      throw new ProtocolEngineError(
        'invalid_request',
        `Endpoint URL '${trimmed}' must include a valid host`,
      );
    }
    if (ep.kind === 'relay' && !hasRelayRoom) {
      throw new ProtocolEngineError(
        'invalid_request',
        'Relay endpoint requires a configured relay room on this host',
      );
    }
    cleaned.push({
      kind: ep.kind,
      url: trimmed,
      priority: typeof ep.priority === 'number' && Number.isFinite(ep.priority) ? ep.priority : 0,
    });
  }

  const prioritized = prioritizeEndpoints(cleaned);
  if (prioritized.length === 0) {
    throw new ProtocolEngineError('invalid_request', 'At least one valid endpoint is required');
  }
  return prioritized;
}

/**
 * Plan browser-safe endpoint ordering given the current `pageOrigin` and optional sticky URL:
 * - On `https:` pages: non-loopback `ws://` endpoints are marked `skipped` (`mixed_content_blocked`)
 *   and `wss://` routes (with same-origin first) are prioritized.
 * - On `http:` pages: same-origin `ws://` route is boosted first, followed by sticky direct route
 *   (when present) and standard priority order (`LAN -> Tailscale -> Tunnel -> Relay`).
 */
export function planBrowserRoutes(
  endpoints: readonly EndpointCandidate[],
  pageOrigin: PageOriginContext | null = detectBrowserPageOrigin(),
  stickyUrl: string | null = null,
): PlannedRoute[] {
  const canonical = prioritizeEndpoints(endpoints);
  const isHttpsPage = pageOrigin?.protocol === 'https:';
  const stickyTrimmed = stickyUrl?.trim() || null;

  const planned: PlannedRoute[] = canonical.map((candidate) => {
    const parsed = parseUrlSafe(candidate.url);
    if (!parsed || (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:')) {
      return {
        candidate,
        skipReason: `invalid_ws_url: unsupported scheme in '${candidate.url}'`,
      };
    }
    if (isHttpsPage && parsed.protocol === 'ws:' && !isLoopbackHostname(parsed.hostname)) {
      return {
        candidate,
        skipReason: 'mixed_content_blocked: insecure ws:// endpoint skipped on HTTPS page',
      };
    }
    return { candidate, skipReason: null };
  });

  // Order runnable routes before skipped routes, boosting same-origin and sticky direct routes first.
  const score = (entry: PlannedRoute): number => {
    if (entry.skipReason) return 100;
    if (isSameOriginEndpoint(entry.candidate.url, pageOrigin)) return 0;
    if (stickyTrimmed && entry.candidate.kind !== 'relay' && entry.candidate.url === stickyTrimmed) {
      return 1;
    }
    if (isHttpsPage) {
      const parsed = parseUrlSafe(entry.candidate.url);
      if (parsed?.protocol === 'wss:') return 10 + (TRANSPORT_ORDER[entry.candidate.kind] ?? 9);
      return 50 + (TRANSPORT_ORDER[entry.candidate.kind] ?? 9);
    }
    return 10 + (TRANSPORT_ORDER[entry.candidate.kind] ?? 9);
  };

  return planned
    .map((item, idx) => ({ item, idx, s: score(item) }))
    .sort((a, b) => (a.s !== b.s ? a.s - b.s : a.idx - b.idx))
    .map((entry) => entry.item);
}

/** Merge endpoints returned by `PairResponse`, original ticket endpoints, and the route that succeeded. */
export function mergePairedEndpoints(
  responseEndpoints: readonly EndpointCandidate[],
  ticketEndpoints: readonly EndpointCandidate[],
  workingCandidate: EndpointCandidate,
): EndpointCandidate[] {
  const combined: EndpointCandidate[] =
    responseEndpoints.length > 0 ? [...responseEndpoints] : [...ticketEndpoints];

  if (!combined.some((ep) => ep.kind === workingCandidate.kind && ep.url === workingCandidate.url)) {
    combined.push({ ...workingCandidate });
  }
  for (const ep of ticketEndpoints) {
    if (
      ep.kind === 'relay' &&
      !combined.some((existing) => existing.kind === 'relay' && existing.url === ep.url)
    ) {
      combined.push({ ...ep });
    }
  }
  return prioritizeEndpoints(combined);
}

/** Convert skipped route entries into diagnostic `RouteAttemptSummary` items. */
export function makeSkippedAttempt(candidate: EndpointCandidate, detail: string): RouteAttemptSummary {
  return {
    kind: candidate.kind,
    url: candidate.url,
    outcome: 'skipped',
    detail,
  };
}
