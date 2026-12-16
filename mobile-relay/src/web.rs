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

use std::ffi::OsStr;
use std::io;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;

use crate::config::RelayError;

/// Maximum static asset file size served into memory (16 MiB).
pub(crate) const MAX_STATIC_ASSET_BYTES: usize = 16 * 1024 * 1024;

/// Result of resolving and reading an HTTP static asset request.
#[derive(Debug)]
pub(crate) enum StaticAssetResult {
    Found {
        content_type: &'static str,
        cache_control: &'static str,
        content_length: u64,
        body: Vec<u8>,
    },
    NotFound,
    TooLarge,
}

/// Canonicalized static Web/PWA asset root directory.
#[derive(Clone, Debug)]
pub(crate) struct StaticWebDir {
    canonical_root: Arc<PathBuf>,
}

impl StaticWebDir {
    /// Validate that `dir` is an existing readable directory and canonicalize its path.
    pub(crate) fn open(dir: &Path) -> Result<Self, RelayError> {
        let canonical = validate_web_dir(dir)?;
        Ok(Self {
            canonical_root: Arc::new(canonical),
        })
    }

    /// Resolve `request_path` (already stripped of any `?query`) on a blocking thread pool
    /// so filesystem I/O never stalls Tokio WebSocket workers.
    /// When `include_body` is `false` (e.g. `HEAD`), skips reading file contents into memory
    /// and reports metadata length as `content_length`.
    pub(crate) async fn resolve_and_read(
        &self,
        request_path: &str,
        include_body: bool,
    ) -> StaticAssetResult {
        let root = Arc::clone(&self.canonical_root);
        let path = request_path.to_owned();
        tokio::task::spawn_blocking(move || resolve_and_read_sync(&root, &path, include_body))
            .await
            .unwrap_or(StaticAssetResult::NotFound)
    }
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
    request_path: &str,
    include_body: bool,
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
            &canonical_root.join("index.html"),
            true,
            false,
            include_body,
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
                let is_index_html = canonical_candidate.file_name() == Some(OsStr::new("index.html"));
                return read_verified_file(
                    &canonical_candidate,
                    meta.len(),
                    is_index_html,
                    is_assets_prefix,
                    include_body,
                );
            }
            if meta.is_dir() {
                // Check `<dir>/index.html` first; otherwise SPA fallback if allowed.
                let nested_index = canonical_candidate.join("index.html");
                match read_contained_file(canonical_root, &nested_index, true, false, include_body) {
                    StaticAssetResult::NotFound if allow_spa_fallback => read_contained_file(
                        canonical_root,
                        &canonical_root.join("index.html"),
                        true,
                        false,
                        include_body,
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
                    &canonical_root.join("index.html"),
                    true,
                    false,
                    include_body,
                )
            } else {
                StaticAssetResult::NotFound
            }
        }
        Err(_) => StaticAssetResult::NotFound,
    }
}

fn read_contained_file(
    canonical_root: &Path,
    candidate: &Path,
    is_html_entry: bool,
    is_hashed_asset: bool,
    include_body: bool,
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
        &canonical_file,
        meta.len(),
        is_html_entry,
        is_hashed_asset,
        include_body,
    )
}

fn read_verified_file(
    canonical_file: &Path,
    len: u64,
    is_html_entry: bool,
    is_hashed_asset: bool,
    include_body: bool,
) -> StaticAssetResult {
    if len > MAX_STATIC_ASSET_BYTES as u64 {
        return StaticAssetResult::TooLarge;
    }
    let (content_length, body) = if include_body {
        let Ok(body) = std::fs::read(canonical_file) else {
            return StaticAssetResult::NotFound;
        };
        if body.len() > MAX_STATIC_ASSET_BYTES {
            return StaticAssetResult::TooLarge;
        }
        (body.len() as u64, body)
    } else {
        (len, Vec::new())
    };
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
    StaticAssetResult::Found {
        content_type,
        cache_control,
        content_length,
        body,
    }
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
    use super::*;

    #[test]
    fn percent_decode_handles_valid_and_rejects_malformed_or_control() {
        assert_eq!(percent_decode_path("/index.html").as_deref(), Some("/index.html"));
        assert_eq!(
            percent_decode_path("/%2e%2e/secret").as_deref(),
            Some("/../secret")
        );
        assert_eq!(
            percent_decode_path("/assets/hello%20world.js").as_deref(),
            Some("/assets/hello world.js")
        );
        // Truncated or invalid hex escapes fail closed.
        assert!(percent_decode_path("/%2").is_none());
        assert!(percent_decode_path("/%ZZ").is_none());
        // NUL and control characters fail closed.
        assert!(percent_decode_path("/index.html%00.png").is_none());
        assert!(percent_decode_path("/foo%0d%0abar").is_none());
        // Invalid UTF-8 fails closed.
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
        assert_eq!(
            content_type_for_path(Path::new("icon.svg")),
            "image/svg+xml"
        );
        assert_eq!(
            content_type_for_path(Path::new("icon.png")),
            "image/png"
        );
        assert_eq!(
            content_type_for_path(Path::new("unknown.bin")),
            "application/octet-stream"
        );
    }

    #[test]
    fn head_resolution_reports_metadata_length_without_reading_body() {
        let dir = std::env::temp_dir().join(format!(
            "cliora-relay-web-head-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create temp web dir");
        let payload = b"<!doctype html><html><body>hello</body></html>";
        std::fs::write(dir.join("index.html"), payload).expect("write index.html");

        let canonical = validate_web_dir(&dir).expect("validate web dir");
        match resolve_and_read_sync(&canonical, "/", false) {
            StaticAssetResult::Found {
                content_type,
                cache_control,
                content_length,
                body,
            } => {
                assert_eq!(content_type, "text/html; charset=utf-8");
                assert_eq!(cache_control, "no-store");
                assert_eq!(content_length, payload.len() as u64);
                assert!(body.is_empty(), "HEAD must not load file bytes into memory");
            }
            other => panic!("expected Found for HEAD /, got {other:?}"),
        }

        match resolve_and_read_sync(&canonical, "/", true) {
            StaticAssetResult::Found {
                content_length,
                body,
                ..
            } => {
                assert_eq!(content_length, payload.len() as u64);
                assert_eq!(body, payload);
            }
            other => panic!("expected Found for GET /, got {other:?}"),
        }

        let _ = std::fs::remove_dir_all(&dir);
    }
}
