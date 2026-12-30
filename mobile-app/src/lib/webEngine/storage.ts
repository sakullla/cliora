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
  MobileStorageStatus,
  OfflineOverviewCache,
  OverviewSnapshotPayload,
  BackupPreferences,
  ProfileBackupExportResult,
  ProfileBackupImportResult,
} from '../../types/companion.ts';
import {
  decryptProfileBackupBytes,
  encryptProfileBackupBytes,
  PROFILE_BACKUP_FORMAT,
  ProtocolEngineError,
  WebIdentityKeyPair,
  WebPublicIdentity,
} from './crypto.ts';
import { bytesToUtf8, decodeBase64, unixNowSecs, utf8ToBytes } from './encoding.ts';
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
  readonly persistent: boolean;
  readonly backend: 'local_storage' | 'memory_fallback';

  constructor(storage?: StorageLike, prefix = DEFAULT_PREFIX) {
    if (storage) {
      this.storage = storage;
      const isMem = storage instanceof MemoryStorage;
      this.persistent = !isMem;
      this.backend = isMem ? 'memory_fallback' : 'local_storage';
    } else {
      const resolved = WebMobileStore.resolveDefaultStorage();
      this.storage = resolved.storage;
      this.persistent = resolved.persistent;
      this.backend = resolved.backend;
    }
    this.prefix = prefix;
    this.ensureDeviceIdentityRecord();
  }

  private static resolveDefaultStorage(): {
    storage: StorageLike;
    persistent: boolean;
    backend: 'local_storage' | 'memory_fallback';
  } {
    try {
      if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis && globalThis.localStorage) {
        const probeKey = '__cliora_web_store_probe__';
        globalThis.localStorage.setItem(probeKey, '1');
        globalThis.localStorage.removeItem(probeKey);
        return {
          storage: globalThis.localStorage,
          persistent: true,
          backend: 'local_storage',
        };
      }
    } catch {
      // Fall back to in-memory storage if private browsing blocks localStorage.
    }
    return {
      storage: new MemoryStorage(),
      persistent: false,
      backend: 'memory_fallback',
    };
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

  storageStatus(): MobileStorageStatus {
    const index = this.loadHostsIndex();
    return {
      persistent: this.persistent,
      backend: this.backend,
      hostCount: Object.keys(index.hosts).length,
    };
  }

  exportProfileBackup(passphrase: string, preferences?: BackupPreferences | null): ProfileBackupExportResult {
    const device = this.ensureDeviceIdentityRecord();
    const index = this.loadHostsIndex();
    const exportedAt = unixNowSecs();
    const hosts = Object.values(index.hosts).map((host) => ({
      host_id: host.hostId,
      host_name: host.hostName,
      host_pubkey_b64: host.hostPubkeyB64,
      host_fingerprint: host.hostFingerprint,
      permission: host.permission,
      allow_persistent_rules: Boolean(host.allowPersistentRules),
      endpoints: host.endpoints.map((ep) => ({ ...ep })),
      ...(host.relayRoomId ? { relay_room_id: host.relayRoomId } : {}),
      ...(host.relayRoomTokenB64 ? { relay_room_token_b64: host.relayRoomTokenB64 } : {}),
      paired_at: host.pairedAt,
      ...(host.lastConnectedAt != null ? { last_connected_at: host.lastConnectedAt } : {}),
      ...(host.lastTransport != null ? { last_transport: host.lastTransport } : {}),
      enabled: host.enabled !== false,
    }));

    const plaintext = {
      version: 1,
      exported_at: exportedAt,
      device: {
        secret_b64: device.secretB64,
        device_name: device.deviceName,
        platform: device.platform,
        created_at: device.createdAt,
      },
      ...(index.activeHostId ? { active_host_id: index.activeHostId } : {}),
      hosts,
      ...(preferences ? { preferences } : {}),
    };

    const payload = encryptProfileBackupBytes(utf8ToBytes(JSON.stringify(plaintext)), passphrase);
    return {
      format: PROFILE_BACKUP_FORMAT,
      payload,
      hostCount: hosts.length,
      exportedAt,
    };
  }

  importProfileBackup(payload: string, passphrase: string): ProfileBackupImportResult {
    const decrypted = decryptProfileBackupBytes(payload, passphrase);
    let parsed: {
      version?: unknown;
      device?: {
        secret_b64?: unknown;
        device_name?: unknown;
        platform?: unknown;
        created_at?: unknown;
      };
      active_host_id?: unknown;
      hosts?: unknown[];
      preferences?: unknown;
    };
    try {
      parsed = JSON.parse(bytesToUtf8(decrypted)) as typeof parsed;
    } catch (err) {
      throw new ProtocolEngineError(
        'invalid_request',
        `Invalid decrypted backup payload: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!parsed || typeof parsed !== 'object' || parsed.version !== 1) {
      throw new ProtocolEngineError(
        'invalid_request',
        `Unsupported backup payload version ${String(parsed?.version ?? '')}`,
      );
    }

    const rawDevice = parsed.device;
    if (!rawDevice || typeof rawDevice !== 'object' || typeof rawDevice.secret_b64 !== 'string') {
      throw new ProtocolEngineError('invalid_request', 'Backup payload missing device identity');
    }
    // Validate device Ed25519 key material before mutating local storage.
    WebIdentityKeyPair.fromSecretB64(rawDevice.secret_b64);

    const cleanedDeviceName =
      typeof rawDevice.device_name === 'string' && rawDevice.device_name.trim()
        ? rawDevice.device_name.trim().slice(0, 64)
        : detectDefaultWebDeviceName();
    const validPlatforms = new Set<DevicePlatform>(['ios', 'android', 'web', 'desktop', 'unknown']);
    const platform: DevicePlatform =
      typeof rawDevice.platform === 'string' && validPlatforms.has(rawDevice.platform as DevicePlatform)
        ? (rawDevice.platform as DevicePlatform)
        : 'web';
    const nextDevice: StoredDeviceIdentity = {
      secretB64: rawDevice.secret_b64,
      deviceName: cleanedDeviceName,
      platform,
      createdAt:
        typeof rawDevice.created_at === 'number' && Number.isFinite(rawDevice.created_at)
          ? Math.floor(rawDevice.created_at)
          : unixNowSecs(),
    };

    const rawHosts = Array.isArray(parsed.hosts) ? parsed.hosts : [];
    const nextHostsMap: Record<string, StoredWebHostProfile> = {};
    for (const item of rawHosts) {
      if (!item || typeof item !== 'object') {
        throw new ProtocolEngineError('invalid_request', 'Invalid host record in backup');
      }
      const rec = item as Record<string, unknown>;
      const hostId = String(rec.host_id ?? '');
      validateHostId(hostId);
      const hostPubkeyB64 = String(rec.host_pubkey_b64 ?? '');
      const pub = WebPublicIdentity.fromB64(hostPubkeyB64);
      if (pub.hostId() !== hostId) {
        throw new ProtocolEngineError(
          'invalid_request',
          `Backup host '${hostId}' does not match host public key`,
        );
      }
      const permission: DevicePermission = rec.permission === 'control' ? 'control' : 'readonly';
      const relayRoomId =
        typeof rec.relay_room_id === 'string' && rec.relay_room_id.trim()
          ? rec.relay_room_id.trim()
          : null;
      const relayRoomTokenB64 =
        typeof rec.relay_room_token_b64 === 'string' && rec.relay_room_token_b64.trim()
          ? rec.relay_room_token_b64.trim()
          : null;
      const rawEndpoints = Array.isArray(rec.endpoints)
        ? (rec.endpoints as EndpointCandidate[])
        : [];
      const endpoints =
        rawEndpoints.length > 0
          ? validateAndNormalizeEndpoints(rawEndpoints, Boolean(relayRoomId))
          : [];
      const profile: StoredWebHostProfile = {
        hostId,
        hostName:
          typeof rec.host_name === 'string' && rec.host_name.trim()
            ? rec.host_name.trim()
            : hostId,
        hostPubkeyB64,
        hostFingerprint: pub.fingerprint(),
        permission,
        allowPersistentRules: Boolean(rec.allow_persistent_rules),
        endpoints,
        relayRoomId,
        relayRoomTokenB64,
        pairedAt:
          typeof rec.paired_at === 'number' && Number.isFinite(rec.paired_at)
            ? Math.floor(rec.paired_at)
            : unixNowSecs(),
        lastConnectedAt:
          typeof rec.last_connected_at === 'number' && Number.isFinite(rec.last_connected_at)
            ? Math.floor(rec.last_connected_at)
            : null,
        lastTransport:
          typeof rec.last_transport === 'string' ? (rec.last_transport as TransportKind) : null,
        enabled: rec.enabled !== false,
      };
      // Validate relay room token base64 if present.
      decodeHostRelayToken(profile);
      nextHostsMap[hostId] = profile;
    }

    const prevIndex = this.loadHostsIndex();
    const rawActive =
      typeof parsed.active_host_id === 'string' && parsed.active_host_id.trim()
        ? parsed.active_host_id.trim()
        : null;
    const hostIds = Object.keys(nextHostsMap).sort();
    const activeHostId =
      rawActive && Object.prototype.hasOwnProperty.call(nextHostsMap, rawActive)
        ? rawActive
        : (hostIds[0] ?? null);

    this.storage.setItem(this.identityKey(), JSON.stringify(nextDevice));
    this.saveHostsIndex({ activeHostId, hosts: nextHostsMap });

    for (const oldHostId of Object.keys(prevIndex.hosts)) {
      if (!Object.prototype.hasOwnProperty.call(nextHostsMap, oldHostId)) {
        try {
          this.clearOverviewCache(oldHostId);
        } catch {
          // ignore
        }
      }
    }

    return {
      identity: this.deviceIdentitySummary(),
      hosts: this.listHosts(),
      importedHostCount: hostIds.length,
      ...(parsed.preferences && typeof parsed.preferences === 'object'
        ? { preferences: parsed.preferences as BackupPreferences } : {}),
    };
  }
}
