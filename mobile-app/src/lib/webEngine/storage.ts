/**
 * Browser-persistent storage for Web/PWA device identity (`platform: 'web'`),
 * paired desktop host profiles, and strictly host-isolated offline overview caches.
 *
 * Mirrors `mobile-app/src-tauri/src/storage.rs` invariants:
 * - Device Ed25519 private seed and relay room tokens are persisted locally only and NEVER
 *   included in public summary DTOs (`DeviceIdentitySummary`, `HostProfileSummary`).
 * - Overview caches are strictly keyed and validated per `hostId`, and purged when removing a host.
 */

import type {
  DevicePermission,
  DevicePlatform,
  EndpointCandidate,
  TransportKind,
} from '../../../../src/types/mobileRemote.ts';
import type {
  DeviceIdentitySummary,
  HostListResponse,
  HostProfileSummary,
  OfflineOverviewCache,
  OverviewSnapshotPayload,
} from '../../types/companion.ts';
import {
  ProtocolEngineError,
  WebIdentityKeyPair,
  WebPublicIdentity,
} from './crypto.ts';
import { decodeBase64, unixNowSecs } from './encoding.ts';
import { validateAndNormalizeEndpoints } from './routing.ts';

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export class MemoryStorage implements StorageLike {
  private readonly map = new Map<string, string>();

  getItem(key: string): string | null {
    return this.map.has(key) ? (this.map.get(key) ?? null) : null;
  }

  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }

  removeItem(key: string): void {
    this.map.delete(key);
  }
}

interface StoredDeviceIdentity {
  secretB64: string;
  deviceName: string;
  platform: DevicePlatform;
  createdAt: number;
}

export interface StoredWebHostProfile {
  hostId: string;
  hostName: string;
  hostPubkeyB64: string;
  hostFingerprint: string;
  permission: DevicePermission;
  allowPersistentRules: boolean;
  endpoints: EndpointCandidate[];
  relayRoomId?: string | null;
  relayRoomTokenB64?: string | null;
  pairedAt: number;
  lastConnectedAt?: number | null;
  lastTransport?: TransportKind | null;
  enabled?: boolean;
}

interface StoredHostsIndex {
  activeHostId: string | null;
  hosts: Record<string, StoredWebHostProfile>;
}

const DEFAULT_PREFIX = 'cliora.mobile.web.v1';

export function validateHostId(hostId: string): void {
  if (!hostId || hostId.length > 64 || !/^[0-9a-fA-F_-]+$/.test(hostId)) {
    throw new ProtocolEngineError('invalid_request', `Invalid host identifier: '${hostId}'`);
  }
}

export function detectDefaultWebDeviceName(): string {
  if (typeof navigator !== 'undefined' && typeof navigator.userAgent === 'string') {
    const ua = navigator.userAgent;
    if (/iPhone/i.test(ua)) return 'iPhone Web';
    if (/iPad/i.test(ua)) return 'iPad Web';
    if (/Android/i.test(ua)) return 'Android Web';
    if (/Macintosh/i.test(ua)) return 'Mac Browser';
  }
  return 'Cliora Web';
}

export function toHostProfileSummary(profile: StoredWebHostProfile): HostProfileSummary {
  return {
    hostId: profile.hostId,
    hostName: profile.hostName,
    hostPubkeyB64: profile.hostPubkeyB64,
    hostFingerprint: profile.hostFingerprint,
    permission: profile.permission,
    allowPersistentRules: Boolean(profile.allowPersistentRules),
    endpoints: profile.endpoints.map((ep) => ({ ...ep })),
    relayRoomId: profile.relayRoomId ?? null,
    hasRelayToken: Boolean(profile.relayRoomTokenB64 && profile.relayRoomTokenB64.trim().length > 0),
    pairedAt: profile.pairedAt,
    lastConnectedAt: profile.lastConnectedAt ?? null,
    lastTransport: profile.lastTransport ?? null,
    enabled: profile.enabled !== false,
  };
}

export function decodeHostRelayToken(profile: StoredWebHostProfile): Uint8Array | null {
  const raw = profile.relayRoomTokenB64?.trim();
  if (!raw) return null;
  try {
    return decodeBase64(raw);
  } catch (err) {
    throw new ProtocolEngineError(
      'internal_error',
      `Invalid relay room token: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export class WebMobileStore {
  private readonly storage: StorageLike;
  private readonly prefix: string;

  constructor(storage?: StorageLike, prefix = DEFAULT_PREFIX) {
    this.storage = storage ?? WebMobileStore.resolveDefaultStorage();
    this.prefix = prefix;
    this.ensureDeviceIdentityRecord();
  }

  private static resolveDefaultStorage(): StorageLike {
    try {
      if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis && globalThis.localStorage) {
        const probeKey = '__cliora_web_store_probe__';
        globalThis.localStorage.setItem(probeKey, '1');
        globalThis.localStorage.removeItem(probeKey);
        return globalThis.localStorage;
      }
    } catch {
      // Fall back to in-memory storage if private browsing blocks localStorage.
    }
    return new MemoryStorage();
  }

  private identityKey(): string {
    return `${this.prefix}.identity`;
  }

  private hostsKey(): string {
    return `${this.prefix}.hosts`;
  }

  private overviewKey(hostId: string): string {
    validateHostId(hostId);
    return `${this.prefix}.overview.${hostId}`;
  }

  private ensureDeviceIdentityRecord(): StoredDeviceIdentity {
    const raw = this.storage.getItem(this.identityKey());
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as StoredDeviceIdentity;
        if (parsed && typeof parsed.secretB64 === 'string') {
          // Validate secret key integrity on load.
          WebIdentityKeyPair.fromSecretB64(parsed.secretB64);
          return {
            secretB64: parsed.secretB64,
            deviceName:
              typeof parsed.deviceName === 'string' && parsed.deviceName.trim()
                ? parsed.deviceName.trim()
                : detectDefaultWebDeviceName(),
            platform: parsed.platform || 'web',
            createdAt: typeof parsed.createdAt === 'number' ? parsed.createdAt : unixNowSecs(),
          };
        }
      } catch {
        // Corrupt stored record: re-provision cleanly.
      }
    }

    const kp = WebIdentityKeyPair.generate();
    const record: StoredDeviceIdentity = {
      secretB64: kp.toSecretB64(),
      deviceName: detectDefaultWebDeviceName(),
      platform: 'web',
      createdAt: unixNowSecs(),
    };
    this.storage.setItem(this.identityKey(), JSON.stringify(record));
    return record;
  }

  deviceIdentity(): WebIdentityKeyPair {
    const record = this.ensureDeviceIdentityRecord();
    return WebIdentityKeyPair.fromSecretB64(record.secretB64);
  }

  deviceIdentitySummary(): DeviceIdentitySummary {
    const record = this.ensureDeviceIdentityRecord();
    const pub = WebIdentityKeyPair.fromSecretB64(record.secretB64).publicIdentity();
    return {
      deviceId: pub.deviceId(),
      devicePubkeyB64: pub.toB64(),
      fingerprint: pub.fingerprint(),
      deviceName: record.deviceName,
      platform: record.platform,
    };
  }

  setDeviceName(name: string): DeviceIdentitySummary {
    const cleaned = name.trim().slice(0, 64) || detectDefaultWebDeviceName();
    const record = this.ensureDeviceIdentityRecord();
    const updated: StoredDeviceIdentity = {
      ...record,
      deviceName: cleaned,
    };
    this.storage.setItem(this.identityKey(), JSON.stringify(updated));
    return this.deviceIdentitySummary();
  }

  private loadHostsIndex(): StoredHostsIndex {
    const raw = this.storage.getItem(this.hostsKey());
    if (!raw) {
      return { activeHostId: null, hosts: {} };
    }
    try {
      const parsed = JSON.parse(raw) as Partial<StoredHostsIndex>;
      return {
        activeHostId: typeof parsed.activeHostId === 'string' ? parsed.activeHostId : null,
        hosts: parsed.hosts && typeof parsed.hosts === 'object' ? parsed.hosts : {},
      };
    } catch {
      return { activeHostId: null, hosts: {} };
    }
  }

  private saveHostsIndex(index: StoredHostsIndex): void {
    this.storage.setItem(this.hostsKey(), JSON.stringify(index));
  }

  listHosts(): HostListResponse {
    const index = this.loadHostsIndex();
    const hosts = Object.values(index.hosts).map(toHostProfileSummary);
    hosts.sort((a, b) => {
      const aTs = a.lastConnectedAt ?? a.pairedAt;
      const bTs = b.lastConnectedAt ?? b.pairedAt;
      if (bTs !== aTs) return bTs - aTs;
      const nameCmp = a.hostName.localeCompare(b.hostName);
      if (nameCmp !== 0) return nameCmp;
      return a.hostId.localeCompare(b.hostId);
    });
    return {
      activeHostId: index.activeHostId,
      hosts,
    };
  }

  activeHostId(): string | null {
    return this.loadHostsIndex().activeHostId;
  }

  getHost(hostId: string): StoredWebHostProfile | null {
    validateHostId(hostId);
    const index = this.loadHostsIndex();
    return index.hosts[hostId] ?? null;
  }

  getActiveHost(): StoredWebHostProfile | null {
    const index = this.loadHostsIndex();
    if (!index.activeHostId) return null;
    return index.hosts[index.activeHostId] ?? null;
  }

  upsertHost(profile: StoredWebHostProfile, makeActive: boolean): HostProfileSummary {
    validateHostId(profile.hostId);
    const pub = WebPublicIdentity.fromB64(profile.hostPubkeyB64);
    if (pub.hostId() !== profile.hostId) {
      throw new ProtocolEngineError(
        'pairing_invalid',
        'Stored host_id does not match host public key',
      );
    }
    const index = this.loadHostsIndex();
    index.hosts[profile.hostId] = {
      ...profile,
      enabled: profile.enabled !== false,
      endpoints: profile.endpoints.map((e) => ({ ...e })),
    };
    if (makeActive || !index.activeHostId) {
      index.activeHostId = profile.hostId;
    }
    this.saveHostsIndex(index);
    return toHostProfileSummary(index.hosts[profile.hostId]);
  }

  setActiveHost(hostId: string): HostProfileSummary {
    validateHostId(hostId);
    const index = this.loadHostsIndex();
    const host = index.hosts[hostId];
    if (!host) {
      throw new ProtocolEngineError('not_found', `Host '${hostId}' not found`);
    }
    index.activeHostId = hostId;
    this.saveHostsIndex(index);
    return toHostProfileSummary(host);
  }

  removeHost(hostId: string): boolean {
    validateHostId(hostId);
    const index = this.loadHostsIndex();
    const existed = Object.prototype.hasOwnProperty.call(index.hosts, hostId);
    delete index.hosts[hostId];
    if (index.activeHostId === hostId) {
      const remaining = Object.keys(index.hosts).sort();
      index.activeHostId = remaining[0] ?? null;
    }
    this.saveHostsIndex(index);
    this.clearOverviewCache(hostId);
    return existed;
  }

  updateHostEndpoints(hostId: string, endpoints: EndpointCandidate[]): HostProfileSummary {
    validateHostId(hostId);
    const index = this.loadHostsIndex();
    const host = index.hosts[hostId];
    if (!host) {
      throw new ProtocolEngineError('not_found', `Host '${hostId}' not found`);
    }
    const hasRelayRoom = Boolean(host.relayRoomId && host.relayRoomId.trim().length > 0);
    host.endpoints = validateAndNormalizeEndpoints(endpoints, hasRelayRoom);
    this.saveHostsIndex(index);
    return toHostProfileSummary(host);
  }

  setHostEnabled(hostId: string, enabled: boolean): HostProfileSummary {
    validateHostId(hostId);
    const index = this.loadHostsIndex();
    const host = index.hosts[hostId];
    if (!host) {
      throw new ProtocolEngineError('not_found', `Host '${hostId}' not found`);
    }
    host.enabled = Boolean(enabled);
    this.saveHostsIndex(index);
    return toHostProfileSummary(host);
  }

  updateHostPolicy(hostId: string, permission: DevicePermission, allowPersistentRules: boolean): void {
    validateHostId(hostId);
    const index = this.loadHostsIndex();
    const host = index.hosts[hostId];
    if (!host) return;
    host.permission = permission;
    host.allowPersistentRules = allowPersistentRules;
    this.saveHostsIndex(index);
  }

  updateHostName(hostId: string, hostName: string): void {
    validateHostId(hostId);
    const trimmed = hostName.trim();
    if (!trimmed) return;
    const index = this.loadHostsIndex();
    const host = index.hosts[hostId];
    if (!host) return;
    host.hostName = trimmed;
    this.saveHostsIndex(index);
  }

  touchHostConnected(hostId: string, transport: TransportKind, timestamp: number): void {
    validateHostId(hostId);
    const index = this.loadHostsIndex();
    const host = index.hosts[hostId];
    if (!host) return;
    host.lastConnectedAt = timestamp;
    host.lastTransport = transport;
    this.saveHostsIndex(index);
  }

  saveOverviewCache(
    hostId: string,
    snapshot: OverviewSnapshotPayload,
    cachedAt: number,
  ): OfflineOverviewCache {
    validateHostId(hostId);
    if (snapshot.host_id !== hostId) {
      throw new ProtocolEngineError(
        'invalid_request',
        `Host overview cache mismatch: expected '${hostId}', got '${snapshot.host_id}'`,
      );
    }
    const cache: OfflineOverviewCache = {
      host_id: hostId,
      host_name: snapshot.host_name,
      cached_at: cachedAt,
      snapshot,
    };
    this.storage.setItem(this.overviewKey(hostId), JSON.stringify(cache));
    return cache;
  }

  loadOverviewCache(hostId: string): OfflineOverviewCache | null {
    validateHostId(hostId);
    const raw = this.storage.getItem(this.overviewKey(hostId));
    if (!raw) return null;
    try {
      const cache = JSON.parse(raw) as OfflineOverviewCache;
      if (cache.host_id !== hostId || cache.snapshot?.host_id !== hostId) {
        return null;
      }
      return cache;
    } catch {
      return null;
    }
  }

  clearOverviewCache(hostId: string): void {
    this.storage.removeItem(this.overviewKey(hostId));
  }
}
