//! Persistent local catalog of observed ACP session config selectors (`mode`, `model`, `thought_level`).
//!
//! Mirrors `src/features/sessions/acp/acpConfigCatalog.ts` so desktop-observed ACP session options
//! are persisted in SQLite `app_settings` (`acp_config_catalog_v1`, local-only, never synced)
//! and exposed to Mobile & Web companion clients via `LaunchCatalogPayload.acp_config_catalog`.

use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};

use crate::acp::capabilities::{AcpSessionConfig, LEGACY_MODEL_CONFIG_ID};
use crate::acp::protocol::{InitialSettingSelector, ProtocolPreference};
use crate::database::Database;

pub const APP_SETTINGS_KEY: &str = "acp_config_catalog_v1";
pub const CATALOG_LIMIT: usize = 32;
const MAX_CHOICES: usize = 200;
const MAX_TEXT_CHARS: usize = 512;

const SELECTOR_ORDER: [InitialSettingSelector; 3] = [
    InitialSettingSelector::Mode,
    InitialSettingSelector::Model,
    InitialSettingSelector::ThoughtLevel,
];

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpCatalogChoice {
    pub value: String,
    pub name: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpCatalogSelector {
    pub selector: InitialSettingSelector,
    pub config_id: Option<String>,
    pub options: Vec<AcpCatalogChoice>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpConfigCatalogEntry {
    pub tool_id: String,
    pub protocol: ProtocolPreference,
    pub selectors: Vec<AcpCatalogSelector>,
    pub updated_at: u64,
}

fn clean_text(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.chars().count() > MAX_TEXT_CHARS
        || trimmed.chars().any(char::is_control)
    {
        return None;
    }
    Some(trimmed.to_owned())
}

fn category_selector(category: Option<&str>) -> Option<InitialSettingSelector> {
    match category?.trim() {
        "mode" => Some(InitialSettingSelector::Mode),
        "model" => Some(InitialSettingSelector::Model),
        "thought_level" => Some(InitialSettingSelector::ThoughtLevel),
        _ => None,
    }
}

fn collect_choices<I>(iter: I) -> Vec<AcpCatalogChoice>
where
    I: IntoIterator<Item = (String, String)>,
{
    let mut out: Vec<AcpCatalogChoice> = Vec::new();
    for (raw_value, raw_name) in iter {
        let Some(value) = clean_text(&raw_value) else {
            continue;
        };
        if out.iter().any(|existing| existing.value == value) {
            continue;
        }
        let name = clean_text(&raw_name).unwrap_or_else(|| value.clone());
        out.push(AcpCatalogChoice { value, name });
        if out.len() >= MAX_CHOICES {
            break;
        }
    }
    out
}

/// Extract canonical `mode` / `model` / `thought_level` selectors from an observed `AcpSessionConfig`,
/// matching `src/features/sessions/acp/acpConfigCatalog.ts::catalogSelectorsFromConfig`.
pub fn selectors_from_config(config: &AcpSessionConfig) -> Vec<AcpCatalogSelector> {
    let mut found: [Option<AcpCatalogSelector>; 3] = [None, None, None];
    let slot_index = |selector: InitialSettingSelector| match selector {
        InitialSettingSelector::Mode => 0,
        InitialSettingSelector::Model => 1,
        InitialSettingSelector::ThoughtLevel => 2,
    };

    let active_options: Vec<_> = config
        .options
        .iter()
        .filter(|option| option.kind == "boolean" || !option.options.is_empty())
        .collect();

    if !active_options.is_empty() {
        for option in active_options {
            if option.kind != "select" {
                continue;
            }
            let Some(selector) = category_selector(option.category.as_deref()) else {
                continue;
            };
            let idx = slot_index(selector);
            if found[idx].is_some() {
                continue;
            }
            let Some(config_id) = clean_text(&option.id) else {
                continue;
            };
            let options = collect_choices(
                option
                    .options
                    .iter()
                    .map(|choice| (choice.value.clone(), choice.name.clone())),
            );
            if !options.is_empty() {
                found[idx] = Some(AcpCatalogSelector {
                    selector,
                    config_id: Some(config_id),
                    options,
                });
            }
        }
    } else {
        if let Some(modes) = &config.modes {
            let options = collect_choices(
                modes
                    .available_modes
                    .iter()
                    .map(|mode| (mode.id.clone(), mode.name.clone())),
            );
            if !options.is_empty() {
                found[slot_index(InitialSettingSelector::Mode)] = Some(AcpCatalogSelector {
                    selector: InitialSettingSelector::Mode,
                    config_id: None,
                    options,
                });
            }
        }
        if let Some(models) = &config.models {
            let options = collect_choices(
                models
                    .available_models
                    .iter()
                    .map(|model| (model.model_id.clone(), model.name.clone())),
            );
            if !options.is_empty() {
                found[slot_index(InitialSettingSelector::Model)] = Some(AcpCatalogSelector {
                    selector: InitialSettingSelector::Model,
                    config_id: Some(LEGACY_MODEL_CONFIG_ID.to_owned()),
                    options,
                });
            }
        }
    }

    SELECTOR_ORDER
        .iter()
        .filter_map(|selector| found[slot_index(*selector)].take())
        .collect()
}

fn sanitize_entry(raw: AcpConfigCatalogEntry) -> Option<AcpConfigCatalogEntry> {
    let tool_id = clean_text(&raw.tool_id)?;
    let mut selectors: Vec<AcpCatalogSelector> = Vec::new();
    for item in raw.selectors {
        if selectors
            .iter()
            .any(|known| known.selector == item.selector)
        {
            continue;
        }
        let options = collect_choices(
            item.options
                .into_iter()
                .map(|choice| (choice.value, choice.name)),
        );
        if options.is_empty() {
            continue;
        }
        let config_id = item.config_id.as_deref().and_then(clean_text);
        selectors.push(AcpCatalogSelector {
            selector: item.selector,
            config_id,
            options,
        });
    }
    if selectors.is_empty() {
        return None;
    }
    // Keep canonical selector order.
    selectors.sort_by_key(|item| item.selector);
    Some(AcpConfigCatalogEntry {
        tool_id,
        protocol: raw.protocol,
        selectors,
        updated_at: raw.updated_at,
    })
}

fn parse_stored_catalog(raw: &str) -> Vec<AcpConfigCatalogEntry> {
    let Ok(parsed) = serde_json::from_str::<Vec<AcpConfigCatalogEntry>>(raw) else {
        return Vec::new();
    };
    let mut out: Vec<AcpConfigCatalogEntry> = Vec::new();
    for item in parsed {
        let Some(entry) = sanitize_entry(item) else {
            continue;
        };
        if out
            .iter()
            .any(|known| known.tool_id == entry.tool_id && known.protocol == entry.protocol)
        {
            continue;
        }
        out.push(entry);
        if out.len() >= CATALOG_LIMIT {
            break;
        }
    }
    out
}

fn unix_now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Read all persisted ACP config catalog entries (most recent first). Damaged data reads as empty.
pub fn list(db: &Database) -> Vec<AcpConfigCatalogEntry> {
    db.with_connection(|conn| {
        let raw: Option<String> = conn
            .query_row(
                "SELECT value FROM app_settings WHERE key = ?1",
                [APP_SETTINGS_KEY],
                |row| row.get(0),
            )
            .optional()
            .map_err(|err| err.to_string())?;
        Ok(raw.as_deref().map(parse_stored_catalog).unwrap_or_default())
    })
    .unwrap_or_default()
}

/// Persist observed selectors for `(tool_id, protocol)` in `app_settings['acp_config_catalog_v1']`.
///
/// Returns `Ok(true)` if the stored catalog changed, `Ok(false)` if nothing changed or no selectors
/// were present (never erasing an earlier catalog entry).
pub fn record(
    db: &Database,
    tool_id: &str,
    protocol: ProtocolPreference,
    config: &AcpSessionConfig,
) -> Result<bool, String> {
    record_at(db, tool_id, protocol, config, unix_now_ms())
}

/// Persist pre-extracted selectors for `(tool_id, protocol)` (used by frontend IPC writes, R15).
pub fn record_selectors(
    db: &Database,
    tool_id: &str,
    protocol: ProtocolPreference,
    selectors: Vec<AcpCatalogSelector>,
) -> Result<bool, String> {
    record_selectors_at(db, tool_id, protocol, selectors, unix_now_ms())
}

pub fn record_at(
    db: &Database,
    tool_id: &str,
    protocol: ProtocolPreference,
    config: &AcpSessionConfig,
    now_ms: u64,
) -> Result<bool, String> {
    record_selectors_at(db, tool_id, protocol, selectors_from_config(config), now_ms)
}

pub fn record_selectors_at(
    db: &Database,
    tool_id: &str,
    protocol: ProtocolPreference,
    selectors: Vec<AcpCatalogSelector>,
    now_ms: u64,
) -> Result<bool, String> {
    let Some(entry) = sanitize_entry(AcpConfigCatalogEntry {
        tool_id: tool_id.to_owned(),
        protocol,
        selectors,
        updated_at: now_ms,
    }) else {
        return Ok(false);
    };
    let tool_id = entry.tool_id;
    let selectors = entry.selectors;

    db.with_connection(|conn| {
        let existing_raw: Option<String> = conn
            .query_row(
                "SELECT value FROM app_settings WHERE key = ?1",
                [APP_SETTINGS_KEY],
                |row| row.get(0),
            )
            .optional()
            .map_err(|err| err.to_string())?;
        let existing = existing_raw
            .as_deref()
            .map(parse_stored_catalog)
            .unwrap_or_default();

        if existing.iter().any(|known| {
            known.tool_id == tool_id
                && known.protocol == protocol
                && known.selectors == selectors
        }) {
            return Ok(false);
        }

        let mut next: Vec<AcpConfigCatalogEntry> =
            Vec::with_capacity((existing.len() + 1).min(CATALOG_LIMIT));
        next.push(AcpConfigCatalogEntry {
            tool_id: tool_id.clone(),
            protocol,
            selectors,
            updated_at: now_ms,
        });
        for entry in existing {
            if entry.tool_id == tool_id && entry.protocol == protocol {
                continue;
            }
            if next.len() >= CATALOG_LIMIT {
                break;
            }
            next.push(entry);
        }

        let encoded = serde_json::to_string(&next).map_err(|err| err.to_string())?;
        conn.execute(
            "INSERT INTO app_settings (key, value) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![APP_SETTINGS_KEY, encoded],
        )
        .map_err(|err| err.to_string())?;
        Ok(true)
    })
}

/// One-time merge/import of legacy frontend catalog entries into SQLite `acp_config_catalog_v1` (R15).
///
/// Existing backend entries for the same `(tool_id, protocol)` remain authoritative;
/// missing entries (including custom agent IDs) are sanitized and merged, capped at
/// `CATALOG_LIMIT`. Returns the full authoritative list after merge.
pub fn import_entries(
    db: &Database,
    incoming: Vec<AcpConfigCatalogEntry>,
) -> Result<Vec<AcpConfigCatalogEntry>, String> {
    db.with_connection(|conn| {
        let existing_raw: Option<String> = conn
            .query_row(
                "SELECT value FROM app_settings WHERE key = ?1",
                [APP_SETTINGS_KEY],
                |row| row.get(0),
            )
            .optional()
            .map_err(|err| err.to_string())?;
        let mut merged = existing_raw
            .as_deref()
            .map(parse_stored_catalog)
            .unwrap_or_default();

        let mut added = false;
        for raw in incoming {
            if merged.len() >= CATALOG_LIMIT {
                break;
            }
            let Some(entry) = sanitize_entry(raw) else {
                continue;
            };
            if merged
                .iter()
                .any(|known| known.tool_id == entry.tool_id && known.protocol == entry.protocol)
            {
                continue;
            }
            merged.push(entry);
            added = true;
        }

        if added {
            let encoded = serde_json::to_string(&merged).map_err(|err| err.to_string())?;
            conn.execute(
                "INSERT INTO app_settings (key, value) VALUES (?1, ?2)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![APP_SETTINGS_KEY, encoded],
            )
            .map_err(|err| err.to_string())?;
        }
        Ok(merged)
    })
}

