//! Persistent mobile companion storage for device Ed25519 identity, multi-desktop host profiles,
//! and per-host isolated offline read-only overview caches (R1, R2, R9, R10).
//!
//! Security & isolation invariants:
//! - Device Ed25519 secret key and per-host relay room tokens are stored locally with restrictive
//!   file permissions (`0o600` on Unix) and are NEVER serialized into public frontend DTOs.
//! - Each paired desktop host's offline overview cache lives under `hosts/<host_id>/overview_cache.json`
//!   with strict `host_id` validation so switching hosts or removing a host never leaks cross-host data.
//! - All file mutations write to a sibling temporary file and atomically rename into place.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use base64::engine::general_purpose::STANDARD as B64_STD;
use base64::Engine as _;
use mobile_protocol::{
    DevicePermission, DevicePlatform, EndpointCandidate, IdentityKeyPair, OfflineOverviewCache,
    OverviewSnapshotPayload, PublicIdentity, TransportKind,
};
use serde::{Deserialize, Serialize};
use thiserror::Error;
use url::Url;
use zeroize::Zeroizing;

static TMP_COUNTER: AtomicU64 = AtomicU64::new(1);

fn default_true() -> bool {
    true
}

/// Current Unix epoch timestamp in seconds.
pub fn unix_now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Detect the compile-time runtime platform for pairing metadata.
pub const fn detect_device_platform() -> DevicePlatform {
    #[cfg(target_os = "ios")]
    {
        DevicePlatform::Ios
    }
    #[cfg(target_os = "android")]
    {
        DevicePlatform::Android
    }
    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    {
        DevicePlatform::Desktop
    }
}

/// Storage errors returned by [`MobileStore`].
#[derive(Debug, Error)]
pub enum StoreError {
    #[error("invalid host identifier: {0}")]
    InvalidHostId(String),

    #[error("host '{0}' not found")]
    HostNotFound(String),

    #[error("invalid host endpoints: {0}")]
    InvalidEndpoints(String),

    #[error("host overview cache mismatch: target host '{expected}', snapshot host '{actual}'")]
    HostCacheMismatch { expected: String, actual: String },

    #[error("stored device identity is invalid: {0}")]
    InvalidIdentity(String),

    #[error("storage I/O error: {0}")]
    Io(#[from] std::io::Error),

    #[error("storage JSON error: {0}")]
    Json(#[from] serde_json::Error),
}

/// Public device identity summary exposed to the mobile frontend (never contains private key).
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceIdentitySummary {
    pub device_id: String,
    pub device_pubkey_b64: String,
    pub fingerprint: String,
    pub device_name: String,
    pub platform: DevicePlatform,
}

#[derive(Clone, Serialize, Deserialize)]
struct StoredDeviceIdentity {
    secret_b64: String,
    device_name: String,
    platform: DevicePlatform,
    created_at: u64,
}

/// Internal persisted profile for one paired Cliora desktop host.
///
/// Intentionally redacts `relay_room_token_b64` in `Debug` output and converts to
/// [`HostProfileSummary`] before crossing the Tauri IPC boundary.
#[derive(Clone, Eq, PartialEq, Serialize, Deserialize)]
pub struct StoredHostProfile {
    pub host_id: String,
    pub host_name: String,
    pub host_pubkey_b64: String,
    pub host_fingerprint: String,
    pub permission: DevicePermission,
    #[serde(default)]
    pub allow_persistent_rules: bool,
    pub endpoints: Vec<EndpointCandidate>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relay_room_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relay_room_token_b64: Option<String>,
    pub paired_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_connected_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_transport: Option<TransportKind>,
    #[serde(default = "default_true")]
    pub enabled: bool,
}

impl std::fmt::Debug for StoredHostProfile {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("StoredHostProfile")
            .field("host_id", &self.host_id)
            .field("host_name", &self.host_name)
            .field("host_fingerprint", &self.host_fingerprint)
            .field("permission", &self.permission)
            .field("allow_persistent_rules", &self.allow_persistent_rules)
            .field("endpoints", &self.endpoints)
            .field("relay_room_id", &self.relay_room_id)
            .field(
                "relay_room_token_b64",
                &self.relay_room_token_b64.as_ref().map(|_| "<redacted>"),
            )
            .field("paired_at", &self.paired_at)
            .field("last_connected_at", &self.last_connected_at)
            .field("last_transport", &self.last_transport)
            .field("enabled", &self.enabled)
            .finish()
    }
}

impl StoredHostProfile {
    /// Validate and decode the paired host's Ed25519 public identity.
    pub fn public_identity(&self) -> Result<PublicIdentity, StoreError> {
        let pubkey = PublicIdentity::from_b64(&self.host_pubkey_b64)
            .map_err(|err| StoreError::InvalidIdentity(err.to_string()))?;
        if pubkey.host_id() != self.host_id {
            return Err(StoreError::InvalidIdentity(
                "stored host_id does not match host public key".to_owned(),
            ));
        }
        Ok(pubkey)
    }

    /// Decode the optional relay room HMAC token into zeroizing bytes.
    pub fn relay_room_token_bytes(&self) -> Result<Option<Zeroizing<Vec<u8>>>, StoreError> {
        let Some(token_b64) = self.relay_room_token_b64.as_deref() else {
            return Ok(None);
        };
        if token_b64.trim().is_empty() {
            return Ok(None);
        }
        let bytes = B64_STD
            .decode(token_b64.trim())
            .map_err(|err| StoreError::InvalidIdentity(format!("invalid relay room token: {err}")))?;
        Ok(Some(Zeroizing::new(bytes)))
    }

    /// Convert to a public summary DTO safe for frontend rendering.
    pub fn to_summary(&self) -> HostProfileSummary {
        HostProfileSummary {
            host_id: self.host_id.clone(),
            host_name: self.host_name.clone(),
            host_pubkey_b64: self.host_pubkey_b64.clone(),
            host_fingerprint: self.host_fingerprint.clone(),
            permission: self.permission,
            allow_persistent_rules: self.allow_persistent_rules,
            endpoints: self.endpoints.clone(),
            relay_room_id: self.relay_room_id.clone(),
            has_relay_token: self
                .relay_room_token_b64
                .as_deref()
                .is_some_and(|token| !token.trim().is_empty()),
            paired_at: self.paired_at,
            last_connected_at: self.last_connected_at,
            last_transport: self.last_transport,
            enabled: self.enabled,
        }
    }
}

/// Public desktop host profile summary returned to the mobile companion UI.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostProfileSummary {
    pub host_id: String,
    pub host_name: String,
    pub host_pubkey_b64: String,
    pub host_fingerprint: String,
    pub permission: DevicePermission,
    pub allow_persistent_rules: bool,
    pub endpoints: Vec<EndpointCandidate>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relay_room_id: Option<String>,
    pub has_relay_token: bool,
    pub paired_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_connected_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_transport: Option<TransportKind>,
    #[serde(default = "default_true")]
    pub enabled: bool,
}

/// Combined host list response including the currently active host selection.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostListResponse {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_host_id: Option<String>,
    pub hosts: Vec<HostProfileSummary>,
}

#[derive(Clone, Default, Serialize, Deserialize)]
struct StoredHostsIndex {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    active_host_id: Option<String>,
    #[serde(default)]
    hosts: BTreeMap<String, StoredHostProfile>,
}

/// Persistent local store backing device identity, multi-desktop host profiles, and per-host caches.
pub struct MobileStore {
    root_dir: PathBuf,
    io_lock: Mutex<()>,
}

impl std::fmt::Debug for MobileStore {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("MobileStore")
            .field("root_dir", &self.root_dir)
            .finish_non_exhaustive()
    }
}

impl MobileStore {
    /// Open (or initialize) a persistent store at `root_dir`.
    ///
    /// Automatically provisions a fresh Ed25519 device identity on first launch.
    pub fn open(root_dir: PathBuf) -> Result<Self, StoreError> {
        fs::create_dir_all(root_dir.join("hosts"))?;
        let store = Self {
            root_dir,
            io_lock: Mutex::new(()),
        };
        let _ = store.ensure_device_identity_record()?;
        Ok(store)
    }

    pub fn root_dir(&self) -> &Path {
        &self.root_dir
    }

    fn identity_path(&self) -> PathBuf {
        self.root_dir.join("device_identity.json")
    }

    fn hosts_index_path(&self) -> PathBuf {
        self.root_dir.join("hosts.json")
    }

    fn host_dir(&self, host_id: &str) -> Result<PathBuf, StoreError> {
        validate_host_id(host_id)?;
        Ok(self.root_dir.join("hosts").join(host_id))
    }

    fn host_overview_cache_path(&self, host_id: &str) -> Result<PathBuf, StoreError> {
        Ok(self.host_dir(host_id)?.join("overview_cache.json"))
    }

    fn ensure_device_identity_record(&self) -> Result<StoredDeviceIdentity, StoreError> {
        let _guard = self.io_lock.lock().expect("store io_lock poisoned");
        let path = self.identity_path();
        if path.exists() {
            let raw = fs::read_to_string(&path)?;
            let record: StoredDeviceIdentity = serde_json::from_str(&raw)?;
            // Validate secret material on load.
            IdentityKeyPair::from_secret_b64(&record.secret_b64)
                .map_err(|err| StoreError::InvalidIdentity(err.to_string()))?;
            return Ok(record);
        }

        let keypair = IdentityKeyPair::generate()
            .map_err(|err| StoreError::InvalidIdentity(err.to_string()))?;
        let secret_b64 = keypair.to_secret_b64();
        let record = StoredDeviceIdentity {
            secret_b64: (*secret_b64).clone(),
            device_name: default_device_name(),
            platform: detect_device_platform(),
            created_at: unix_now_secs(),
        };
        write_json_atomic(&path, &record, true)?;
        Ok(record)
    }

    /// Load the device's persistent Ed25519 identity keypair.
    pub fn device_identity(&self) -> Result<IdentityKeyPair, StoreError> {
        let record = self.ensure_device_identity_record()?;
        IdentityKeyPair::from_secret_b64(&record.secret_b64)
            .map_err(|err| StoreError::InvalidIdentity(err.to_string()))
    }

    /// Return public device identity metadata for display and pairing requests.
    pub fn device_identity_summary(&self) -> Result<DeviceIdentitySummary, StoreError> {
        let record = self.ensure_device_identity_record()?;
        let keypair = IdentityKeyPair::from_secret_b64(&record.secret_b64)
            .map_err(|err| StoreError::InvalidIdentity(err.to_string()))?;
        let pub_id = keypair.public_identity();
        Ok(DeviceIdentitySummary {
            device_id: pub_id.device_id(),
            device_pubkey_b64: pub_id.to_b64(),
            fingerprint: pub_id.fingerprint(),
            device_name: record.device_name,
            platform: record.platform,
        })
    }

    /// Update the user-visible device display name sent during pairing.
    pub fn set_device_name(&self, name: &str) -> Result<DeviceIdentitySummary, StoreError> {
        let cleaned: String = name.trim().chars().take(64).collect();
        let final_name = if cleaned.is_empty() {
            default_device_name()
        } else {
            cleaned
        };

        let keypair = {
            let _guard = self.io_lock.lock().expect("store io_lock poisoned");
            let path = self.identity_path();
            let raw = fs::read_to_string(&path)?;
            let mut record: StoredDeviceIdentity = serde_json::from_str(&raw)?;
            record.device_name = final_name;
            write_json_atomic(&path, &record, true)?;
            let kp = IdentityKeyPair::from_secret_b64(&record.secret_b64)
                .map_err(|err| StoreError::InvalidIdentity(err.to_string()))?;
            (kp, record.device_name, record.platform)
        };

        let pub_id = keypair.0.public_identity();
        Ok(DeviceIdentitySummary {
            device_id: pub_id.device_id(),
            device_pubkey_b64: pub_id.to_b64(),
            fingerprint: pub_id.fingerprint(),
            device_name: keypair.1,
            platform: keypair.2,
        })
    }

    /// Override the reported device platform (primarily for platform integration tests).
    pub fn set_device_platform(
        &self,
        platform: DevicePlatform,
    ) -> Result<DeviceIdentitySummary, StoreError> {
        let updated = {
            let _guard = self.io_lock.lock().expect("store io_lock poisoned");
            let path = self.identity_path();
            let raw = fs::read_to_string(&path)?;
            let mut record: StoredDeviceIdentity = serde_json::from_str(&raw)?;
            record.platform = platform;
            write_json_atomic(&path, &record, true)?;
            let kp = IdentityKeyPair::from_secret_b64(&record.secret_b64)
                .map_err(|err| StoreError::InvalidIdentity(err.to_string()))?;
            (kp, record.device_name, record.platform)
        };
        let pub_id = updated.0.public_identity();
        Ok(DeviceIdentitySummary {
            device_id: pub_id.device_id(),
            device_pubkey_b64: pub_id.to_b64(),
            fingerprint: pub_id.fingerprint(),
            device_name: updated.1,
            platform: updated.2,
        })
    }

    fn load_hosts_index_locked(&self) -> Result<StoredHostsIndex, StoreError> {
        let path = self.hosts_index_path();
        if !path.exists() {
            return Ok(StoredHostsIndex::default());
        }
        let raw = fs::read_to_string(&path)?;
        Ok(serde_json::from_str(&raw)?)
    }

    fn save_hosts_index_locked(&self, index: &StoredHostsIndex) -> Result<(), StoreError> {
        write_json_atomic(&self.hosts_index_path(), index, true)
    }

    /// List all paired desktop hosts and the currently selected `active_host_id`.
    pub fn list_hosts(&self) -> Result<HostListResponse, StoreError> {
        let _guard = self.io_lock.lock().expect("store io_lock poisoned");
        let index = self.load_hosts_index_locked()?;
        let mut hosts: Vec<HostProfileSummary> =
            index.hosts.values().map(StoredHostProfile::to_summary).collect();
        hosts.sort_by(|a, b| {
            b.last_connected_at
                .unwrap_or(b.paired_at)
                .cmp(&a.last_connected_at.unwrap_or(a.paired_at))
                .then_with(|| a.host_name.cmp(&b.host_name))
                .then_with(|| a.host_id.cmp(&b.host_id))
        });
        Ok(HostListResponse {
            active_host_id: index.active_host_id,
            hosts,
        })
    }

    /// Return the currently selected `active_host_id`, if any.
    pub fn active_host_id(&self) -> Result<Option<String>, StoreError> {
        let _guard = self.io_lock.lock().expect("store io_lock poisoned");
        Ok(self.load_hosts_index_locked()?.active_host_id)
    }

    /// Look up one stored desktop host profile by `host_id`.
    pub fn get_host(&self, host_id: &str) -> Result<Option<StoredHostProfile>, StoreError> {
        validate_host_id(host_id)?;
        let _guard = self.io_lock.lock().expect("store io_lock poisoned");
        let index = self.load_hosts_index_locked()?;
        Ok(index.hosts.get(host_id).cloned())
    }

    /// Look up the currently active paired desktop host profile, if any.
    pub fn get_active_host(&self) -> Result<Option<StoredHostProfile>, StoreError> {
        let _guard = self.io_lock.lock().expect("store io_lock poisoned");
        let index = self.load_hosts_index_locked()?;
        let Some(active_id) = index.active_host_id.as_deref() else {
            return Ok(None);
        };
        Ok(index.hosts.get(active_id).cloned())
    }

    /// Insert or update a paired desktop host profile.
    pub fn upsert_host(
        &self,
        profile: StoredHostProfile,
        make_active: bool,
    ) -> Result<HostProfileSummary, StoreError> {
        validate_host_id(&profile.host_id)?;
        let _ = profile.public_identity()?;
        let _guard = self.io_lock.lock().expect("store io_lock poisoned");
        let mut index = self.load_hosts_index_locked()?;
        let summary = profile.to_summary();
        let host_id = profile.host_id.clone();
        index.hosts.insert(host_id.clone(), profile);
        if make_active || index.active_host_id.is_none() {
            index.active_host_id = Some(host_id);
        }
        self.save_hosts_index_locked(&index)?;
        Ok(summary)
    }

    /// Switch the active paired desktop host without touching other hosts' stored profiles or caches.
    pub fn set_active_host(&self, host_id: &str) -> Result<HostProfileSummary, StoreError> {
        validate_host_id(host_id)?;
        let _guard = self.io_lock.lock().expect("store io_lock poisoned");
        let mut index = self.load_hosts_index_locked()?;
        let Some(host) = index.hosts.get(host_id) else {
            return Err(StoreError::HostNotFound(host_id.to_owned()));
        };
        let summary = host.to_summary();
        index.active_host_id = Some(host_id.to_owned());
        self.save_hosts_index_locked(&index)?;
        Ok(summary)
    }

    /// Remove a paired desktop host and purge its isolated per-host cache directory.
    pub fn remove_host(&self, host_id: &str) -> Result<bool, StoreError> {
        validate_host_id(host_id)?;
        let _guard = self.io_lock.lock().expect("store io_lock poisoned");
        let mut index = self.load_hosts_index_locked()?;
        let existed = index.hosts.remove(host_id).is_some();
        if index.active_host_id.as_deref() == Some(host_id) {
            index.active_host_id = index.hosts.keys().next().cloned();
        }
        self.save_hosts_index_locked(&index)?;

        let host_dir = self.host_dir(host_id)?;
        if host_dir.exists() {
            let _ = fs::remove_dir_all(&host_dir);
        }
        Ok(existed)
    }

    /// Replace a host's prioritized endpoint candidates (e.g., manual override or updated ticket).
    pub fn update_host_endpoints(
        &self,
        host_id: &str,
        endpoints: Vec<EndpointCandidate>,
    ) -> Result<HostProfileSummary, StoreError> {
        validate_host_id(host_id)?;
        let _guard = self.io_lock.lock().expect("store io_lock poisoned");
        let mut index = self.load_hosts_index_locked()?;
        let Some(host) = index.hosts.get_mut(host_id) else {
            return Err(StoreError::HostNotFound(host_id.to_owned()));
        };
        let has_relay_room = host
            .relay_room_id
            .as_deref()
            .is_some_and(|room| !room.trim().is_empty());
        let normalized = validate_and_normalize_endpoints(endpoints, has_relay_room)?;
        host.endpoints = normalized;
        let summary = host.to_summary();
        self.save_hosts_index_locked(&index)?;
        Ok(summary)
    }

    /// Enable or disable background/automatic connectivity for a paired desktop host.
    pub fn set_host_enabled(
        &self,
        host_id: &str,
        enabled: bool,
    ) -> Result<HostProfileSummary, StoreError> {
        validate_host_id(host_id)?;
        let _guard = self.io_lock.lock().expect("store io_lock poisoned");
        let mut index = self.load_hosts_index_locked()?;
        let Some(host) = index.hosts.get_mut(host_id) else {
            return Err(StoreError::HostNotFound(host_id.to_owned()));
        };
        host.enabled = enabled;
        let summary = host.to_summary();
        self.save_hosts_index_locked(&index)?;
        Ok(summary)
    }

    /// Update stored permission and persistent-rules posture learned from handshake or live events.
    pub fn update_host_policy(
        &self,
        host_id: &str,
        permission: DevicePermission,
        allow_persistent_rules: bool,
    ) -> Result<(), StoreError> {
        validate_host_id(host_id)?;
        let _guard = self.io_lock.lock().expect("store io_lock poisoned");
        let mut index = self.load_hosts_index_locked()?;
        if let Some(host) = index.hosts.get_mut(host_id) {
            host.permission = permission;
            host.allow_persistent_rules = allow_persistent_rules;
            self.save_hosts_index_locked(&index)?;
        }
        Ok(())
    }

    /// Update a host's friendly name (learned from `HostStatus`).
    pub fn update_host_name(&self, host_id: &str, host_name: &str) -> Result<(), StoreError> {
        validate_host_id(host_id)?;
        let trimmed = host_name.trim();
        if trimmed.is_empty() {
            return Ok(());
        }
        let _guard = self.io_lock.lock().expect("store io_lock poisoned");
        let mut index = self.load_hosts_index_locked()?;
        if let Some(host) = index.hosts.get_mut(host_id) {
            host.host_name = trimmed.to_owned();
            self.save_hosts_index_locked(&index)?;
        }
        Ok(())
    }

    /// Record the latest successful transport and connection timestamp for a host.
    pub fn touch_host_connected(
        &self,
        host_id: &str,
        transport: TransportKind,
        timestamp: u64,
    ) -> Result<(), StoreError> {
        validate_host_id(host_id)?;
        let _guard = self.io_lock.lock().expect("store io_lock poisoned");
        let mut index = self.load_hosts_index_locked()?;
        if let Some(host) = index.hosts.get_mut(host_id) {
            host.last_connected_at = Some(timestamp);
            host.last_transport = Some(transport);
            self.save_hosts_index_locked(&index)?;
        }
        Ok(())
    }

    /// Persist a read-only overview snapshot strictly isolated under `hosts/<host_id>/overview_cache.json`.
    pub fn save_overview_cache(
        &self,
        host_id: &str,
        snapshot: OverviewSnapshotPayload,
        cached_at: u64,
    ) -> Result<OfflineOverviewCache, StoreError> {
        validate_host_id(host_id)?;
        if snapshot.host_id != host_id {
            return Err(StoreError::HostCacheMismatch {
                expected: host_id.to_owned(),
                actual: snapshot.host_id,
            });
        }
        let cache = OfflineOverviewCache {
            host_id: host_id.to_owned(),
            host_name: snapshot.host_name.clone(),
            cached_at,
            snapshot,
        };
        let _guard = self.io_lock.lock().expect("store io_lock poisoned");
        let host_dir = self.host_dir(host_id)?;
        fs::create_dir_all(&host_dir)?;
        let path = self.host_overview_cache_path(host_id)?;
        write_json_atomic(&path, &cache, false)?;
        Ok(cache)
    }

    /// Load the cached read-only overview snapshot for `host_id`, or `None` if uncached.
    pub fn load_overview_cache(
        &self,
        host_id: &str,
    ) -> Result<Option<OfflineOverviewCache>, StoreError> {
        validate_host_id(host_id)?;
        let _guard = self.io_lock.lock().expect("store io_lock poisoned");
        let path = self.host_overview_cache_path(host_id)?;
        if !path.exists() {
            return Ok(None);
        }
        let raw = fs::read_to_string(&path)?;
        let cache: OfflineOverviewCache = serde_json::from_str(&raw)?;
        if cache.host_id != host_id || cache.snapshot.host_id != host_id {
            return Err(StoreError::HostCacheMismatch {
                expected: host_id.to_owned(),
                actual: cache.host_id,
            });
        }
        Ok(Some(cache))
    }

    /// Delete the cached offline overview snapshot for `host_id`.
    pub fn clear_overview_cache(&self, host_id: &str) -> Result<(), StoreError> {
        validate_host_id(host_id)?;
        let _guard = self.io_lock.lock().expect("store io_lock poisoned");
        let path = self.host_overview_cache_path(host_id)?;
        if path.exists() {
            fs::remove_file(path)?;
        }
        Ok(())
    }
}

fn default_device_name() -> String {
    match detect_device_platform() {
        DevicePlatform::Ios => "Cliora iOS".to_owned(),
        DevicePlatform::Android => "Cliora Android".to_owned(),
        DevicePlatform::Web => "Cliora Web".to_owned(),
        DevicePlatform::Desktop | DevicePlatform::Unknown => "Cliora Mobile".to_owned(),
    }
}

/// Strictly validate, deduplicate, and canonically sort host endpoint candidates (R6).
pub fn validate_and_normalize_endpoints(
    endpoints: Vec<EndpointCandidate>,
    has_relay_room: bool,
) -> Result<Vec<EndpointCandidate>, StoreError> {
    if endpoints.is_empty() {
        return Err(StoreError::InvalidEndpoints(
            "at least one valid endpoint is required".to_owned(),
        ));
    }

    let mut cleaned = Vec::with_capacity(endpoints.len());
    for mut ep in endpoints {
        let trimmed = ep.url.trim();
        if trimmed.is_empty() {
            return Err(StoreError::InvalidEndpoints(
                "endpoint URL must not be empty".to_owned(),
            ));
        }
        if trimmed.chars().any(char::is_whitespace) {
            return Err(StoreError::InvalidEndpoints(format!(
                "endpoint URL '{trimmed}' must not contain whitespace"
            )));
        }
        let parsed = Url::parse(trimmed).map_err(|err| {
            StoreError::InvalidEndpoints(format!("invalid endpoint URL '{trimmed}': {err}"))
        })?;
        if !matches!(parsed.scheme(), "ws" | "wss") {
            return Err(StoreError::InvalidEndpoints(format!(
                "endpoint URL '{trimmed}' must use ws:// or wss://"
            )));
        }
        if parsed.host_str().is_none_or(|h| h.trim().is_empty()) {
            return Err(StoreError::InvalidEndpoints(format!(
                "endpoint URL '{trimmed}' must include a valid host"
            )));
        }
        if ep.kind == TransportKind::Relay && !has_relay_room {
            return Err(StoreError::InvalidEndpoints(
                "relay endpoint requires a configured relay room on this host".to_owned(),
            ));
        }
        ep.url = trimmed.to_owned();
        cleaned.push(ep);
    }

    let prioritized = crate::transport::prioritize_endpoints(&cleaned);
    if prioritized.is_empty() {
        return Err(StoreError::InvalidEndpoints(
            "at least one valid endpoint is required".to_owned(),
        ));
    }
    Ok(prioritized)
}

/// Strictly validate `host_id` to prevent directory traversal or malformed cache isolation keys.
pub fn validate_host_id(host_id: &str) -> Result<(), StoreError> {
    if host_id.is_empty()
        || host_id.len() > 64
        || !host_id
            .bytes()
            .all(|b| b.is_ascii_hexdigit() || b == b'-' || b == b'_')
    {
        return Err(StoreError::InvalidHostId(host_id.to_owned()));
    }
    Ok(())
}

fn write_json_atomic<T: Serialize>(
    path: &Path,
    value: &T,
    restrict_permissions: bool,
) -> Result<(), StoreError> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let seq = TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let tmp_name = format!(
        ".{}.tmp.{}.{}",
        path.file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("state"),
        std::process::id(),
        seq
    );
    let tmp_path = path.with_file_name(tmp_name);
    let bytes = serde_json::to_vec_pretty(value)?;
    fs::write(&tmp_path, bytes)?;

    #[cfg(unix)]
    if restrict_permissions {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o600));
    }
    #[cfg(not(unix))]
    let _ = restrict_permissions;

    fs::rename(&tmp_path, path)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use mobile_protocol::IdentityKeyPair;
    use serde_json::json;

    fn sample_host(name: &str) -> StoredHostProfile {
        let host_kp = IdentityKeyPair::generate().expect("host identity");
        let host_pub = host_kp.public_identity();
        StoredHostProfile {
            host_id: host_pub.host_id(),
            host_name: name.to_owned(),
            host_pubkey_b64: host_pub.to_b64(),
            host_fingerprint: host_pub.fingerprint(),
            permission: DevicePermission::Control,
            allow_persistent_rules: false,
            endpoints: vec![EndpointCandidate::new(
                TransportKind::Lan,
                "ws://192.168.1.10:37219/ws",
            )],
            relay_room_id: Some("room-alpha".to_owned()),
            relay_room_token_b64: Some(B64_STD.encode(b"super-secret-room-token")),
            paired_at: 1_700_000_000,
            last_connected_at: None,
            last_transport: None,
            enabled: true,
        }
    }

    fn sample_overview(host_id: &str, host_name: &str, synced_at: u64) -> OverviewSnapshotPayload {
        OverviewSnapshotPayload {
            host_id: host_id.to_owned(),
            host_name: host_name.to_owned(),
            synced_at,
            adapter_catalog: json!({ "tools": ["claude", "codex"] }),
            quota_items: vec![json!({ "toolId": "claude", "status": "ok" })],
            usage_report: json!({ "totalTokens": 4200 }),
            recent_history: vec![json!({ "id": format!("hist-{host_id}"), "title": host_name })],
            failures: vec![],
        }
    }

    #[test]
    fn persists_device_identity_across_reopens_without_exposing_secret() {
        let dir = tempfile::tempdir().expect("tempdir");
        let store1 = MobileStore::open(dir.path().to_path_buf()).expect("open 1");
        let id1 = store1.device_identity_summary().expect("summary 1");
        let updated = store1.set_device_name("My Pixel").expect("rename");
        assert_eq!(updated.device_name, "My Pixel");
        assert_eq!(updated.device_id, id1.device_id);

        let store2 = MobileStore::open(dir.path().to_path_buf()).expect("open 2");
        let id2 = store2.device_identity_summary().expect("summary 2");
        assert_eq!(id2, updated);

        let serialized = serde_json::to_string(&id2).expect("serialize summary");
        assert!(!serialized.contains("secret"));
    }

    #[test]
    fn isolates_multi_host_profiles_and_offline_overview_caches() {
        let dir = tempfile::tempdir().expect("tempdir");
        let store = MobileStore::open(dir.path().to_path_buf()).expect("open");

        let host_a = sample_host("MacBook Pro");
        let host_b = sample_host("Linux Workstation");
        let id_a = host_a.host_id.clone();
        let id_b = host_b.host_id.clone();

        let sum_a = store.upsert_host(host_a, true).expect("upsert A");
        let sum_b = store.upsert_host(host_b, false).expect("upsert B");
        assert!(sum_a.has_relay_token);
        assert!(sum_b.has_relay_token);
        assert_eq!(store.active_host_id().unwrap().as_deref(), Some(id_a.as_str()));

        // Summary JSON never leaks relay_room_token_b64.
        let sum_json = serde_json::to_string(&sum_a).expect("serialize summary");
        assert!(!sum_json.contains("super-secret-room-token"));

        // Save strictly isolated overview caches with distinct timestamps.
        let ov_a = sample_overview(&id_a, "MacBook Pro", 1_700_000_100);
        let ov_b = sample_overview(&id_b, "Linux Workstation", 1_700_000_200);
        store.save_overview_cache(&id_a, ov_a.clone(), 1_700_000_101).expect("cache A");
        store.save_overview_cache(&id_b, ov_b.clone(), 1_700_000_202).expect("cache B");

        // Cross-host save is rejected.
        assert!(matches!(
            store.save_overview_cache(&id_a, ov_b, 1_700_000_300),
            Err(StoreError::HostCacheMismatch { .. })
        ));

        let loaded_a = store.load_overview_cache(&id_a).unwrap().expect("A cached");
        let loaded_b = store.load_overview_cache(&id_b).unwrap().expect("B cached");
        assert_eq!(loaded_a.cached_at, 1_700_000_101);
        assert_eq!(loaded_a.snapshot.host_name, "MacBook Pro");
        assert_eq!(loaded_b.cached_at, 1_700_000_202);
        assert_eq!(loaded_b.snapshot.host_name, "Linux Workstation");

        // Removing host A purges only host A's cache and keeps host B intact.
        assert!(store.remove_host(&id_a).expect("remove A"));
        assert!(store.load_overview_cache(&id_a).unwrap().is_none());
        let still_b = store.load_overview_cache(&id_b).unwrap().expect("B intact");
        assert_eq!(still_b.snapshot.host_name, "Linux Workstation");
        assert_eq!(store.active_host_id().unwrap().as_deref(), Some(id_b.as_str()));
    }

    #[test]
    fn rejects_path_traversal_host_ids() {
        let dir = tempfile::tempdir().expect("tempdir");
        let store = MobileStore::open(dir.path().to_path_buf()).expect("open");
        assert!(matches!(
            store.load_overview_cache("../escape"),
            Err(StoreError::InvalidHostId(_))
        ));
        assert!(matches!(
            store.load_overview_cache("host/nested"),
            Err(StoreError::InvalidHostId(_))
        ));
    }

    #[test]
    fn validates_and_prioritizes_host_endpoints_and_defaults_enabled_true() {
        let dir = tempfile::tempdir().expect("tempdir");
        let store = MobileStore::open(dir.path().to_path_buf()).expect("open");

        let mut host = sample_host("Studio Box");
        host.relay_room_id = None;
        let host_id = host.host_id.clone();
        let summary = store.upsert_host(host, true).expect("upsert");
        assert!(summary.enabled);

        // Empty endpoint list rejected.
        assert!(matches!(
            store.update_host_endpoints(&host_id, vec![]),
            Err(StoreError::InvalidEndpoints(_))
        ));
        // Non-ws/wss scheme rejected.
        assert!(matches!(
            store.update_host_endpoints(
                &host_id,
                vec![EndpointCandidate::new(TransportKind::Lan, "https://192.168.1.5/ws")]
            ),
            Err(StoreError::InvalidEndpoints(_))
        ));
        // Relay endpoint rejected when host has no relay_room_id.
        assert!(matches!(
            store.update_host_endpoints(
                &host_id,
                vec![EndpointCandidate::new(TransportKind::Relay, "wss://relay.example.com/ws")]
            ),
            Err(StoreError::InvalidEndpoints(_))
        ));

        // Valid endpoints are deduplicated and sorted via prioritize_endpoints (LAN before Tunnel).
        let updated = store
            .update_host_endpoints(
                &host_id,
                vec![
                    EndpointCandidate::new(TransportKind::Tunnel, "wss://box.example.com/ws"),
                    EndpointCandidate::new(TransportKind::Lan, " ws://192.168.1.25:37219/ws "),
                    EndpointCandidate::new(TransportKind::Lan, "ws://192.168.1.25:37219/ws"),
                ],
            )
            .expect("update valid endpoints");
        assert_eq!(updated.endpoints.len(), 2);
        assert_eq!(updated.endpoints[0].kind, TransportKind::Lan);
        assert_eq!(updated.endpoints[0].url, "ws://192.168.1.25:37219/ws");
        assert_eq!(updated.endpoints[1].kind, TransportKind::Tunnel);

        // Toggle enabled flag persists cleanly.
        let disabled = store.set_host_enabled(&host_id, false).expect("disable host");
        assert!(!disabled.enabled);
        assert!(!store.get_host(&host_id).unwrap().unwrap().enabled);

        // Backward-compatibility: legacy JSON without `enabled` deserializes as `enabled: true`.
        let mut legacy_value = serde_json::to_value(store.get_host(&host_id).unwrap().unwrap()).unwrap();
        legacy_value.as_object_mut().unwrap().remove("enabled");
        let legacy: StoredHostProfile = serde_json::from_value(legacy_value).expect("legacy deserialize");
        assert!(legacy.enabled);
    }
}
