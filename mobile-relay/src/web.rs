//! Optional read-only static Web/PWA asset hosting for `cliora-mobile-relay`.
//!
//! Security & caching properties:
//! - Strictly confines all reads to the canonicalized `--web-dir` root.
//! - Rejects path traversal (`..`, `.`, percent-encoded traversal, NUL/control bytes,
//!   backslashes, non-normal path components, and symlinks resolving outside the root)
//!   with `404 Not Found` (never falling back to `index.html`).
//! - Serves SPA fallback (`index.html`, `Cache-Control: no-store`) only for clean
//!   extensionless routes outside `/assets/*`.
//! - Enforces a bounded file size cap (`MAX_STATIC_ASSET_BYTES`) so unexpected large
//!   files cannot exhaust relay memory.
//! - Supports strong content-hash `ETag` / `If-None-Match` (`304 Not Modified`) and
//!   bounded in-memory `gzip` pre-compression for compressible text/JS/CSS/SVG/HTML/WASM assets.

use std::collections::HashMap;
use std::ffi::OsStr;
use std::io::{self, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, RwLock};
use std::time::SystemTime;

use flate2::write::GzEncoder;
use flate2::Compression;
use sha2::{Digest, Sha256};

use crate::config::RelayError;

/// Maximum static asset file size served into memory (16 MiB).
pub(crate) const MAX_STATIC_ASSET_BYTES: usize = 16 * 1024 * 1024;

/// Minimum raw asset size in bytes before gzip pre-compression is considered.
const MIN_GZIP_BYTES: usize = 256;

/// Maximum entries retained in the hot static asset memory cache.
const MAX_CACHE_ENTRIES: usize = 128;

/// Maximum total cached bytes (raw + gzip) across all hot static assets (32 MiB).
const MAX_CACHE_TOTAL_BYTES: usize = 32 * 1024 * 1024;

/// Result of resolving and reading an HTTP static asset request.
#[derive(Debug)]
pub(crate) enum StaticAssetResult {
    Found {
        content_type: &'static str,
        cache_control: &'static str,
        etag: String,
        content_encoding: Option<&'static str>,
        vary_accept_encoding: bool,
        content_length: u64,
        body: Arc<[u8]>,
    },
    NotModified {
        cache_control: &'static str,
        etag: String,
        vary_accept_encoding: bool,
    },
    NotFound,
    TooLarge,
}

#[derive(Clone, Debug)]
struct CachedAsset {
    len: u64,
    modified: Option<SystemTime>,
    etag: String,
    raw: Arc<[u8]>,
    gzip: Option<Arc<[u8]>>,
    compressible: bool,
}

impl CachedAsset {
    fn mem_bytes(&self) -> usize {
        self.raw.len() + self.gzip.as_ref().map_or(0, |g| g.len())
    }
}

#[derive(Debug)]
struct CacheEntry {
    asset: CachedAsset,
    last_used: AtomicU64,
}

#[derive(Debug)]
struct AssetCache {
    entries: HashMap<PathBuf, CacheEntry>,
    total_bytes: usize,
    access_clock: AtomicU64,
    max_entries: usize,
    max_total_bytes: usize,
}

impl Default for AssetCache {
    fn default() -> Self {
        Self::with_limits(MAX_CACHE_ENTRIES, MAX_CACHE_TOTAL_BYTES)
    }
}

impl AssetCache {
    fn with_limits(max_entries: usize, max_total_bytes: usize) -> Self {
        Self {
            entries: HashMap::new(),
            total_bytes: 0,
            access_clock: AtomicU64::new(0),
            max_entries: max_entries.max(1),
            max_total_bytes: max_total_bytes.max(1),
        }
    }

    fn next_tick(&self) -> u64 {
        self.access_clock.fetch_add(1, Ordering::Relaxed) + 1
    }

    fn get_fresh(&self, path: &Path, len: u64, modified: Option<SystemTime>) -> Option<CachedAsset> {
        let entry = self.entries.get(path)?;
        if entry.asset.len == len && entry.asset.modified == modified {
            entry.last_used.store(self.next_tick(), Ordering::Relaxed);
            Some(entry.asset.clone())
        } else {
            None
        }
    }

    fn evict_one_lru(&mut self) -> bool {
        let Some(lru_key) = self
            .entries
            .iter()
            .min_by_key(|(_, entry)| entry.last_used.load(Ordering::Relaxed))
            .map(|(k, _)| k.clone())
        else {
            return false;
        };
        if let Some(removed) = self.entries.remove(&lru_key) {
            self.total_bytes = self.total_bytes.saturating_sub(removed.asset.mem_bytes());
            true
        } else {
            false
        }
    }

    fn insert(&mut self, path: PathBuf, asset: CachedAsset) {
        let bytes = asset.mem_bytes();
        if bytes > self.max_total_bytes / 2 {
            return;
        }
        if let Some(prev) = self.entries.remove(&path) {
            self.total_bytes = self.total_bytes.saturating_sub(prev.asset.mem_bytes());
        }
        while (self.entries.len() >= self.max_entries
            || self.total_bytes.saturating_add(bytes) > self.max_total_bytes)
            && self.evict_one_lru()
        {}
        let tick = self.next_tick();
        self.total_bytes = self.total_bytes.saturating_add(bytes);
        self.entries.insert(
            path,
            CacheEntry {
                asset,
                last_used: AtomicU64::new(tick),
            },
        );
    }
}

/// Canonicalized static Web/PWA asset root directory with bounded hot-asset ETag/gzip cache.
#[derive(Clone, Debug)]
pub(crate) struct StaticWebDir {
    canonical_root: Arc<PathBuf>,
    cache: Arc<RwLock<AssetCache>>,
}

impl StaticWebDir {
    /// Validate that `dir` is an existing readable directory and canonicalize its path.
    pub(crate) fn open(dir: &Path) -> Result<Self, RelayError> {
        let canonical = validate_web_dir(dir)?;
        Ok(Self {
            canonical_root: Arc::new(canonical),
            cache: Arc::new(RwLock::new(AssetCache::default())),
        })
    }

    /// Resolve `request_path` (already stripped of any `?query`) on a blocking thread pool
    /// so filesystem I/O never stalls Tokio WebSocket workers.
    pub(crate) async fn resolve_and_read(
        &self,
        request_path: &str,
        include_body: bool,
        accept_gzip: bool,
        if_none_match: Option<String>,
    ) -> StaticAssetResult {
        let root = Arc::clone(&self.canonical_root);
        let cache = Arc::clone(&self.cache);
        let path = request_path.to_owned();
        tokio::task::spawn_blocking(move || {
            resolve_and_read_sync(
                &root,
                &cache,
                &path,
                include_body,
                accept_gzip,
                if_none_match.as_deref(),
            )
        })
        .await
        .unwrap_or(StaticAssetResult::NotFound)
    }
}

/// Parse an HTTP `Accept-Encoding` header value and return `true` if `gzip` is accepted with `q > 0`.
pub(crate) fn accepts_gzip(header_value: Option<&str>) -> bool {
    let Some(raw) = header_value else {
        return false;
    };
    for part in raw.split(',') {
        let mut params = part.split(';');
        let Some(coding) = params.next().map(str::trim) else {
            continue;
        };
        if !coding.eq_ignore_ascii_case("gzip") && !coding.eq_ignore_ascii_case("x-gzip") {
            continue;
        }
        let mut q_zero = false;
        for param in params {
            if let Some((k, v)) = param.split_once('=') {
                if k.trim().eq_ignore_ascii_case("q") {
                    if let Ok(q) = v.trim().parse::<f32>() {
                        if q <= 0.0 {
                            q_zero = true;
                        }
                    }
                }
            }
        }
        if !q_zero {
            return true;
        }
    }
    false
}

/// Evaluate an HTTP `If-None-Match` header against a strong quoted `etag` (RFC 9110 weak comparison).
pub(crate) fn if_none_match_matches(header_value: Option<&str>, etag: &str) -> bool {
    let Some(raw) = header_value else {
        return false;
    };
    let trimmed = raw.trim();
    if trimmed == "*" {
        return true;
    }
    for candidate in trimmed.split(',') {
        let tag = candidate.trim();
        let normalized = tag
            .strip_prefix("W/")
            .or_else(|| tag.strip_prefix("w/"))
            .unwrap_or(tag);
        if normalized == etag {
            return true;
        }
    }
    false
}

/// Validate that `dir` is a non-empty path pointing to an existing directory and return
/// its canonicalized absolute path.
pub(crate) fn validate_web_dir(dir: &Path) -> Result<PathBuf, RelayError> {
    if dir.as_os_str().is_empty() {
        return Err(RelayError::InvalidConfig(
            "web_dir must not be empty".to_owned(),
        ));
    }
    let meta = std::fs::metadata(dir).map_err(|err| {
        RelayError::InvalidConfig(format!(
            "web_dir '{}' is not a readable directory: {err}",
            dir.display()
        ))
    })?;
    if !meta.is_dir() {
        return Err(RelayError::InvalidConfig(format!(
            "web_dir '{}' must be a directory",
            dir.display()
        )));
    }
    std::fs::canonicalize(dir).map_err(|err| {
        RelayError::InvalidConfig(format!(
            "failed to canonicalize web_dir '{}': {err}",
            dir.display()
        ))
    })
}

fn resolve_and_read_sync(
    canonical_root: &Path,
    cache: &RwLock<AssetCache>,
    request_path: &str,
    include_body: bool,
    accept_gzip: bool,
    if_none_match: Option<&str>,
) -> StaticAssetResult {
    if !request_path.starts_with('/') {
        return StaticAssetResult::NotFound;
    }

    let Some(decoded) = percent_decode_path(request_path) else {
        return StaticAssetResult::NotFound;
    };

    // Reject Windows-style separators or any raw/decoded backslash immediately.
    if decoded.contains('\\') {
        return StaticAssetResult::NotFound;
    }

    let mut segments: Vec<&str> = Vec::new();
    for segment in decoded.split('/') {
        if segment.is_empty() {
            continue;
        }
        // Reject dot-segments (`..`, `.`) immediately — NEVER SPA-fallback traversal attempts.
        if segment == "." || segment == ".." {
            return StaticAssetResult::NotFound;
        }
        // Every segment must be strictly a single `Component::Normal` (blocks prefixes, roots, etc.).
        let mut comps = Path::new(segment).components();
        match (comps.next(), comps.next()) {
            (Some(Component::Normal(_)), None) => segments.push(segment),
            _ => return StaticAssetResult::NotFound,
        }
    }

    // Root path `/` serves `index.html`.
    if segments.is_empty() {
        return read_contained_file(
            canonical_root,
            cache,
            &canonical_root.join("index.html"),
            true,
            false,
            include_body,
            accept_gzip,
            if_none_match,
        );
    }

    let mut rel_path = PathBuf::new();
    for seg in &segments {
        rel_path.push(seg);
    }
    let candidate = canonical_root.join(&rel_path);

    let is_assets_prefix = segments.first() == Some(&"assets");
    let has_extension = segments.last().is_some_and(|seg| seg.contains('.'));
    let allow_spa_fallback = !is_assets_prefix && !has_extension;

    match std::fs::canonicalize(&candidate) {
        Ok(canonical_candidate) => {
            // Symlink escape guard: canonical path MUST stay inside `canonical_root`.
            if !canonical_candidate.starts_with(canonical_root) {
                return StaticAssetResult::NotFound;
            }
            let Ok(meta) = std::fs::metadata(&canonical_candidate) else {
                return StaticAssetResult::NotFound;
            };
            if meta.is_file() {
                let is_index_html =
                    canonical_candidate.file_name() == Some(OsStr::new("index.html"));
                return read_verified_file(
                    cache,
                    &canonical_candidate,
                    meta.len(),
                    meta.modified().ok(),
                    is_index_html,
                    is_assets_prefix,
                    include_body,
                    accept_gzip,
                    if_none_match,
                );
            }
            if meta.is_dir() {
                // Check `<dir>/index.html` first; otherwise SPA fallback if allowed.
                let nested_index = canonical_candidate.join("index.html");
                match read_contained_file(
                    canonical_root,
                    cache,
                    &nested_index,
                    true,
                    false,
                    include_body,
                    accept_gzip,
                    if_none_match,
                ) {
                    StaticAssetResult::NotFound if allow_spa_fallback => read_contained_file(
                        canonical_root,
                        cache,
                        &canonical_root.join("index.html"),
                        true,
                        false,
                        include_body,
                        accept_gzip,
                        if_none_match,
                    ),
                    other => other,
                }
            } else {
                StaticAssetResult::NotFound
            }
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => {
            // Do not SPA-fallback broken symlinks sitting at the requested path.
            if std::fs::symlink_metadata(&candidate).is_ok() {
                return StaticAssetResult::NotFound;
            }
            if allow_spa_fallback {
                read_contained_file(
                    canonical_root,
                    cache,
                    &canonical_root.join("index.html"),
                    true,
                    false,
                    include_body,
                    accept_gzip,
                    if_none_match,
                )
            } else {
                StaticAssetResult::NotFound
            }
        }
        Err(_) => StaticAssetResult::NotFound,
    }
}

#[allow(clippy::too_many_arguments)]
fn read_contained_file(
    canonical_root: &Path,
    cache: &RwLock<AssetCache>,
    candidate: &Path,
    is_html_entry: bool,
    is_hashed_asset: bool,
    include_body: bool,
    accept_gzip: bool,
    if_none_match: Option<&str>,
) -> StaticAssetResult {
    let Ok(canonical_file) = std::fs::canonicalize(candidate) else {
        return StaticAssetResult::NotFound;
    };
    if !canonical_file.starts_with(canonical_root) {
        return StaticAssetResult::NotFound;
    }
    let Ok(meta) = std::fs::metadata(&canonical_file) else {
        return StaticAssetResult::NotFound;
    };
    if !meta.is_file() {
        return StaticAssetResult::NotFound;
    }
    read_verified_file(
        cache,
        &canonical_file,
        meta.len(),
        meta.modified().ok(),
        is_html_entry,
        is_hashed_asset,
        include_body,
        accept_gzip,
        if_none_match,
    )
}

#[allow(clippy::too_many_arguments)]
fn read_verified_file(
    cache: &RwLock<AssetCache>,
    canonical_file: &Path,
    len: u64,
    modified: Option<SystemTime>,
    is_html_entry: bool,
    is_hashed_asset: bool,
    include_body: bool,
    accept_gzip: bool,
    if_none_match: Option<&str>,
) -> StaticAssetResult {
    if len > MAX_STATIC_ASSET_BYTES as u64 {
        return StaticAssetResult::TooLarge;
    }

    let content_type = if is_html_entry {
        "text/html; charset=utf-8"
    } else {
        content_type_for_path(canonical_file)
    };
    let cache_control = if is_html_entry {
        "no-store"
    } else if is_no_cache_metadata_file(canonical_file) {
        "no-cache"
    } else if is_hashed_asset {
        "public, max-age=31536000, immutable"
    } else {
        "public, max-age=3600"
    };
    let compressible = is_compressible_content_type(content_type);

    // Check hot in-memory asset cache first (avoids disk read + hashing + re-compression).
    let cached = cache
        .read()
        .ok()
        .and_then(|guard| guard.get_fresh(canonical_file, len, modified));

    let asset = match cached {
        Some(hit) => hit,
        None => {
            let Ok(raw_vec) = std::fs::read(canonical_file) else {
                return StaticAssetResult::NotFound;
            };
            if raw_vec.len() > MAX_STATIC_ASSET_BYTES {
                return StaticAssetResult::TooLarge;
            }
            let digest = Sha256::digest(&raw_vec);
            let etag = format!("\"{}\"", hex_prefix_8(&digest));
            let gzip = if compressible && raw_vec.len() >= MIN_GZIP_BYTES {
                compress_gzip(&raw_vec).filter(|gz| gz.len() < raw_vec.len()).map(Arc::<[u8]>::from)
            } else {
                None
            };
            let built = CachedAsset {
                len: raw_vec.len() as u64,
                modified,
                etag,
                raw: Arc::<[u8]>::from(raw_vec),
                gzip,
                compressible,
            };
            if let Ok(mut guard) = cache.write() {
                guard.insert(canonical_file.to_path_buf(), built.clone());
            }
            built
        }
    };

    if if_none_match_matches(if_none_match, &asset.etag) {
        return StaticAssetResult::NotModified {
            cache_control,
            etag: asset.etag,
            vary_accept_encoding: asset.compressible,
        };
    }

    let (content_encoding, chosen) = if accept_gzip {
        if let Some(ref gz) = asset.gzip {
            (Some("gzip"), Arc::clone(gz))
        } else {
            (None, Arc::clone(&asset.raw))
        }
    } else {
        (None, Arc::clone(&asset.raw))
    };

    let content_length = chosen.len() as u64;
    let body = if include_body {
        chosen
    } else {
        Arc::from([])
    };

    StaticAssetResult::Found {
        content_type,
        cache_control,
        etag: asset.etag,
        content_encoding,
        vary_accept_encoding: asset.compressible,
        content_length,
        body,
    }
}

fn compress_gzip(raw: &[u8]) -> Option<Vec<u8>> {
    let mut encoder = GzEncoder::new(Vec::with_capacity(raw.len() / 2), Compression::fast());
    encoder.write_all(raw).ok()?;
    encoder.finish().ok()
}

fn hex_prefix_8(digest: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(16);
    for &b in digest.iter().take(8) {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

fn is_compressible_content_type(content_type: &str) -> bool {
    content_type.starts_with("text/")
        || content_type.starts_with("application/json")
        || content_type.starts_with("application/manifest+json")
        || content_type == "image/svg+xml"
        || content_type == "application/wasm"
}

fn percent_decode_path(raw: &str) -> Option<String> {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0usize;
    while i < bytes.len() {
        let b = bytes[i];
        let decoded = if b == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = hex_nibble(bytes[i + 1])?;
            let lo = hex_nibble(bytes[i + 2])?;
            i += 3;
            (hi << 4) | lo
        } else {
            i += 1;
            b
        };
        // Reject NUL and ASCII control characters (0x00..=0x1F, 0x7F).
        if decoded < 0x20 || decoded == 0x7F {
            return None;
        }
        out.push(decoded);
    }
    String::from_utf8(out).ok()
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn is_no_cache_metadata_file(path: &Path) -> bool {
    matches!(
        path.file_name().and_then(OsStr::to_str),
        Some("manifest.webmanifest" | "sw.js" | "registerSW.js")
    )
}

fn content_type_for_path(path: &Path) -> &'static str {
    let Some(ext) = path.extension().and_then(OsStr::to_str) else {
        return "application/octet-stream";
    };
    match ext.to_ascii_lowercase().as_str() {
        "html" | "htm" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" | "map" => "application/json; charset=utf-8",
        "webmanifest" => "application/manifest+json; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "ico" => "image/x-icon",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "ttf" => "font/ttf",
        "wasm" => "application/wasm",
        "txt" => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use std::io::Read;

    use flate2::read::GzDecoder;

    use super::*;

    #[test]
    fn percent_decode_handles_valid_and_rejects_malformed_or_control() {
        assert_eq!(
            percent_decode_path("/index.html").as_deref(),
            Some("/index.html")
        );
        assert_eq!(
            percent_decode_path("/%2e%2e/secret").as_deref(),
            Some("/../secret")
        );
        assert_eq!(
            percent_decode_path("/assets/hello%20world.js").as_deref(),
            Some("/assets/hello world.js")
        );
        assert!(percent_decode_path("/%2").is_none());
        assert!(percent_decode_path("/%ZZ").is_none());
        assert!(percent_decode_path("/index.html%00.png").is_none());
        assert!(percent_decode_path("/foo%0d%0abar").is_none());
        assert!(percent_decode_path("/%ff%fe").is_none());
    }

    #[test]
    fn content_types_cover_pwa_and_vite_assets() {
        assert_eq!(
            content_type_for_path(Path::new("index.html")),
            "text/html; charset=utf-8"
        );
        assert_eq!(
            content_type_for_path(Path::new("assets/app-abc123.js")),
            "text/javascript; charset=utf-8"
        );
        assert_eq!(
            content_type_for_path(Path::new("assets/style.CSS")),
            "text/css; charset=utf-8"
        );
        assert_eq!(
            content_type_for_path(Path::new("manifest.webmanifest")),
            "application/manifest+json; charset=utf-8"
        );
        assert_eq!(content_type_for_path(Path::new("icon.svg")), "image/svg+xml");
        assert_eq!(content_type_for_path(Path::new("icon.png")), "image/png");
        assert_eq!(
            content_type_for_path(Path::new("unknown.bin")),
            "application/octet-stream"
        );
    }

    #[test]
    fn accept_encoding_and_etag_matching_respect_rfc_semantics() {
        assert!(accepts_gzip(Some("gzip, deflate, br")));
        assert!(accepts_gzip(Some("br, gzip;q=0.8")));
        assert!(!accepts_gzip(Some("br, gzip;q=0")));
        assert!(!accepts_gzip(Some("deflate")));
        assert!(!accepts_gzip(None));

        assert!(if_none_match_matches(Some("\"abc123\""), "\"abc123\""));
        assert!(if_none_match_matches(
            Some("\"other\", W/\"abc123\""),
            "\"abc123\""
        ));
        assert!(if_none_match_matches(Some("*"), "\"abc123\""));
        assert!(!if_none_match_matches(Some("\"different\""), "\"abc123\""));
    }

    #[test]
    fn head_etag_304_and_gzip_compression_work_together() {
        let dir = std::env::temp_dir().join(format!(
            "cliora-relay-web-etag-gzip-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("assets")).expect("create temp web dir");
        let payload = "export const message = 'hello cliora mobile companion';\n".repeat(40);
        std::fs::write(dir.join("assets/app.js"), payload.as_bytes()).expect("write app.js");

        let canonical = validate_web_dir(&dir).expect("validate web dir");
        let cache = RwLock::new(AssetCache::default());

        // GET with Accept-Encoding: gzip returns compressed payload + strong ETag.
        let etag = match resolve_and_read_sync(&canonical, &cache, "/assets/app.js", true, true, None)
        {
            StaticAssetResult::Found {
                content_type,
                cache_control,
                etag,
                content_encoding,
                vary_accept_encoding,
                content_length,
                body,
            } => {
                assert_eq!(content_type, "text/javascript; charset=utf-8");
                assert_eq!(cache_control, "public, max-age=31536000, immutable");
                assert_eq!(content_encoding, Some("gzip"));
                assert!(vary_accept_encoding);
                assert_eq!(content_length as usize, body.len());
                assert!(body.len() < payload.len() / 3);
                let mut decoded = String::new();
                GzDecoder::new(body.as_ref())
                    .read_to_string(&mut decoded)
                    .expect("gunzip");
                assert_eq!(decoded, payload);
                etag
            }
            other => panic!("expected gzip Found, got {other:?}"),
        };

        // Conditional GET with matching If-None-Match returns NotModified (304).
        match resolve_and_read_sync(
            &canonical,
            &cache,
            "/assets/app.js",
            true,
            true,
            Some(&etag),
        ) {
            StaticAssetResult::NotModified {
                etag: nm_etag,
                vary_accept_encoding,
                ..
            } => {
                assert_eq!(nm_etag, etag);
                assert!(vary_accept_encoding);
            }
            other => panic!("expected NotModified, got {other:?}"),
        }

        // HEAD without gzip returns raw length and empty body.
        match resolve_and_read_sync(&canonical, &cache, "/assets/app.js", false, false, None) {
            StaticAssetResult::Found {
                content_encoding,
                content_length,
                body,
                ..
            } => {
                assert_eq!(content_encoding, None);
                assert_eq!(content_length, payload.len() as u64);
                assert!(body.is_empty());
            }
            other => panic!("expected HEAD Found, got {other:?}"),
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    fn make_cached_asset(size: usize, etag: &str) -> CachedAsset {
        CachedAsset {
            len: size as u64,
            modified: None,
            etag: etag.to_owned(),
            raw: Arc::from(vec![b'x'; size]),
            gzip: None,
            compressible: false,
        }
    }

    #[test]
    fn asset_cache_evicts_least_recently_used_entry_instead_of_clearing_all() {
        let mut cache = AssetCache::with_limits(3, 1024);
        cache.insert(PathBuf::from("/a.js"), make_cached_asset(100, "\"a\""));
        cache.insert(PathBuf::from("/b.js"), make_cached_asset(100, "\"b\""));
        cache.insert(PathBuf::from("/c.js"), make_cached_asset(100, "\"c\""));

        // Touch `/a.js` so `/b.js` becomes the least-recently-used entry.
        assert!(cache.get_fresh(Path::new("/a.js"), 100, None).is_some());

        // Inserting `/d.js` evicts ONLY `/b.js`, preserving `/a.js` and `/c.js`.
        cache.insert(PathBuf::from("/d.js"), make_cached_asset(100, "\"d\""));
        assert_eq!(cache.entries.len(), 3);
        assert!(cache.get_fresh(Path::new("/a.js"), 100, None).is_some());
        assert!(cache.get_fresh(Path::new("/b.js"), 100, None).is_none());
        assert!(cache.get_fresh(Path::new("/c.js"), 100, None).is_some());
        assert!(cache.get_fresh(Path::new("/d.js"), 100, None).is_some());

        // Byte-budget LRU eviction: capacity 400 bytes, max single entry 200 bytes.
        let mut byte_cache = AssetCache::with_limits(16, 400);
        byte_cache.insert(PathBuf::from("/1.js"), make_cached_asset(150, "\"1\""));
        byte_cache.insert(PathBuf::from("/2.js"), make_cached_asset(150, "\"2\""));
        // Touch `/1.js` so `/2.js` is evicted when `/3.js` (150 bytes) arrives.
        assert!(byte_cache.get_fresh(Path::new("/1.js"), 150, None).is_some());
        byte_cache.insert(PathBuf::from("/3.js"), make_cached_asset(150, "\"3\""));
        assert_eq!(byte_cache.total_bytes, 300);
        assert!(byte_cache.get_fresh(Path::new("/1.js"), 150, None).is_some());
        assert!(byte_cache.get_fresh(Path::new("/2.js"), 150, None).is_none());
        assert!(byte_cache.get_fresh(Path::new("/3.js"), 150, None).is_some());
    }
}
