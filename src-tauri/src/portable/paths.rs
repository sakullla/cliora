//! Portable paths describe a location relative to the user's home, never the
//! source OS's drive letter or user name. Native CLI paths remain adapter-owned.
use std::path::{Path, PathBuf};

const HOME: &str = "cliora-home:/";

pub(super) fn home() -> Option<PathBuf> {
    #[cfg(test)]
    if let Some((home, _)) = super::RESTORE_ROOTS.with(|roots| roots.borrow().clone()) {
        return Some(home);
    }
    dirs::home_dir()
}

fn valid_relative(value: &str) -> bool {
    value.is_empty()
        || (!value.contains(['\\', ':', '\0'])
            && value
                .split('/')
                .all(|part| !matches!(part, "" | "." | "..")))
}

pub(super) fn encode_at(value: &str, home: &Path) -> String {
    let value_normal = value.replace('\\', "/");
    let home_normal = home.to_string_lossy().replace('\\', "/");
    let prefix = format!("{}/", home_normal.trim_end_matches('/'));
    let windows = home_normal.as_bytes().get(1) == Some(&b':');
    if value_normal.trim_end_matches('/') == home_normal.trim_end_matches('/')
        || (windows
            && value_normal
                .trim_end_matches('/')
                .eq_ignore_ascii_case(home_normal.trim_end_matches('/')))
    {
        return HOME.to_owned();
    }
    if let Some(relative) = value_normal
        .strip_prefix("~/")
        .filter(|value| valid_relative(value))
    {
        return format!("{HOME}{relative}");
    }
    let matches = if windows {
        value_normal
            .get(..prefix.len())
            .is_some_and(|part| part.eq_ignore_ascii_case(&prefix))
    } else {
        value_normal.starts_with(&prefix)
    };
    if matches {
        let relative = &value_normal[prefix.len()..];
        if valid_relative(relative) {
            return format!("{HOME}{relative}");
        }
    }
    value.to_owned()
}

pub(super) fn encode(value: &str) -> String {
    home().map_or_else(|| value.to_owned(), |home| encode_at(value, &home))
}

pub(super) fn decode_at(value: &str, home: &Path) -> Result<String, String> {
    let Some(relative) = value.strip_prefix(HOME) else {
        return Ok(value.to_owned());
    };
    if !valid_relative(relative) {
        return Err("迁移路径包含无效目录片段".into());
    }
    if relative.is_empty() {
        return Ok(home.to_string_lossy().into_owned());
    }
    Ok(relative
        .split('/')
        .fold(home.to_path_buf(), |path, part| path.join(part))
        .to_string_lossy()
        .into_owned())
}

pub(super) fn decode(value: &str) -> Result<String, String> {
    if !value.starts_with(HOME) {
        // Schema 3 kept the source home verbatim. Recover an existing local
        // directory with the same home-relative location; never fabricate a
        // missing project or replace an already-valid local path.
        if !Path::new(value).exists() {
            let normalized = value.replace('\\', "/");
            let tail = normalized
                .strip_prefix("/Users/")
                .or_else(|| normalized.strip_prefix("/home/"))
                .or_else(|| {
                    let prefix = normalized.get(..9)?;
                    (prefix.as_bytes()[1] == b':' && prefix[2..].eq_ignore_ascii_case("/Users/"))
                        .then(|| &normalized[9..])
                });
            if let (Some((_, relative)), Some(home)) =
                (tail.and_then(|tail| tail.split_once('/')), home())
            {
                if valid_relative(relative) {
                    let candidate = decode_at(&format!("{HOME}{relative}"), &home)?;
                    if Path::new(&candidate).exists() {
                        return Ok(candidate);
                    }
                }
            }
        }
        return Ok(value.to_owned());
    }
    decode_at(value, &home().ok_or("无法定位本机用户目录")?)
}

pub(super) fn is_portable(value: &str) -> bool {
    value.strip_prefix(HOME).is_some_and(valid_relative)
}

pub(super) fn encode_scope(scope: &str) -> String {
    match scope.split_once("project:") {
        Some((prefix, path)) => format!("{prefix}project:{}", encode(path)),
        None => scope.to_owned(),
    }
}

pub(super) fn decode_scope(scope: &str) -> Result<String, String> {
    match scope.split_once("project:") {
        Some((prefix, path)) => Ok(format!("{prefix}project:{}", decode(path)?)),
        None => Ok(scope.to_owned()),
    }
}

pub(super) fn command(value: &str) -> String {
    let normalized = value.replace('\\', "/");
    let name = normalized.rsplit('/').next().unwrap_or(value);
    let bare = name
        .strip_suffix(".cmd")
        .or_else(|| name.strip_suffix(".exe"))
        .unwrap_or(name);
    // These are package runners, not CLI adapters. A source installation's
    // absolute launcher path is not useful on another OS; resolve via its PATH.
    if matches!(
        bare,
        "npx" | "npm" | "node" | "uv" | "uvx" | "bun" | "bunx" | "deno" | "python" | "python3"
    ) {
        bare.to_owned()
    } else {
        encode(value)
    }
}

pub(super) fn decode_value(value: &mut serde_json::Value) -> Result<(), String> {
    match value {
        serde_json::Value::String(text) => *text = decode(text)?,
        serde_json::Value::Array(items) => {
            for item in items {
                decode_value(item)?;
            }
        }
        serde_json::Value::Object(items) => {
            for item in items.values_mut() {
                decode_value(item)?;
            }
        }
        _ => {}
    }
    Ok(())
}

