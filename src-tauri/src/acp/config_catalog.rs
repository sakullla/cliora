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

#[cfg(test)]
mod tests {
    use std::path::Path;

    use serde_json::json;

    use super::{
        list, record_at, selectors_from_config, AcpCatalogChoice, AcpCatalogSelector,
        APP_SETTINGS_KEY, CATALOG_LIMIT,
    };
    use crate::acp::capabilities::{
        AcpConfigChoice, AcpConfigOption, AcpMode, AcpModel, AcpModels, AcpModes,
        AcpSessionConfig, LEGACY_MODEL_CONFIG_ID,
    };
    use crate::acp::protocol::{InitialSettingSelector, ProtocolPreference};
    use crate::database::Database;

    fn sample_v2_config(model_value: &str) -> AcpSessionConfig {
        AcpSessionConfig {
            modes: Some(AcpModes {
                current_mode_id: "ignored-legacy".into(),
                available_modes: vec![AcpMode {
                    id: "ignored-legacy".into(),
                    name: "Ignored".into(),
                    description: None,
                }],
            }),
            options: vec![
                AcpConfigOption {
                    id: "effort".into(),
                    name: "Effort".into(),
                    description: None,
                    category: Some("thought_level".into()),
                    kind: "select",
                    current_value: json!("high"),
                    options: vec![
                        AcpConfigChoice {
                            value: "low".into(),
                            name: "Low".into(),
                            description: None,
                            group: None,
                        },
                        AcpConfigChoice {
                            value: "high".into(),
                            name: "High".into(),
                            description: None,
                            group: None,
                        },
                    ],
                },
                AcpConfigOption {
                    id: "model_opt".into(),
                    name: "Model".into(),
                    description: None,
                    category: Some("model".into()),
                    kind: "select",
                    current_value: json!(model_value),
                    options: vec![
                        AcpConfigChoice {
                            value: model_value.into(),
                            name: format!("Name {model_value}"),
                            description: None,
                            group: None,
                        },
                        AcpConfigChoice {
                            value: model_value.into(),
                            name: "Duplicate".into(),
                            description: None,
                            group: None,
                        },
                    ],
                },
                AcpConfigOption {
                    id: "fast_toggle".into(),
                    name: "Fast".into(),
                    description: None,
                    category: Some("mode".into()),
                    kind: "boolean",
                    current_value: json!(true),
                    options: Vec::new(),
                },
                AcpConfigOption {
                    id: "mode_opt".into(),
                    name: "Mode".into(),
                    description: None,
                    category: Some("mode".into()),
                    kind: "select",
                    current_value: json!("code"),
                    options: vec![AcpConfigChoice {
                        value: "code".into(),
                        name: "Code".into(),
                        description: None,
                        group: None,
                    }],
                },
            ],
            models: None,
        }
    }

    #[test]
    fn selectors_from_config_prefers_declared_options_and_falls_back_to_v1_modes_and_models() {
        let v2 = selectors_from_config(&sample_v2_config("claude-sonnet-4-5"));
        assert_eq!(
            v2,
            vec![
                AcpCatalogSelector {
                    selector: InitialSettingSelector::Mode,
                    config_id: Some("mode_opt".into()),
                    options: vec![AcpCatalogChoice {
                        value: "code".into(),
                        name: "Code".into(),
                    }],
                },
                AcpCatalogSelector {
                    selector: InitialSettingSelector::Model,
                    config_id: Some("model_opt".into()),
                    options: vec![AcpCatalogChoice {
                        value: "claude-sonnet-4-5".into(),
                        name: "Name claude-sonnet-4-5".into(),
                    }],
                },
                AcpCatalogSelector {
                    selector: InitialSettingSelector::ThoughtLevel,
                    config_id: Some("effort".into()),
                    options: vec![
                        AcpCatalogChoice {
                            value: "low".into(),
                            name: "Low".into(),
                        },
                        AcpCatalogChoice {
                            value: "high".into(),
                            name: "High".into(),
                        },
                    ],
                },
            ]
        );

        let v1_cfg = AcpSessionConfig {
            modes: Some(AcpModes {
                current_mode_id: "architect".into(),
                available_modes: vec![AcpMode {
                    id: "architect".into(),
                    name: "Architect".into(),
                    description: None,
                }],
            }),
            options: Vec::new(),
            models: Some(AcpModels {
                current_model_id: "gpt-5".into(),
                available_models: vec![AcpModel {
                    model_id: "gpt-5".into(),
                    name: "GPT-5".into(),
                    description: None,
                }],
            }),
        };
        let v1 = selectors_from_config(&v1_cfg);
        assert_eq!(
            v1,
            vec![
                AcpCatalogSelector {
                    selector: InitialSettingSelector::Mode,
                    config_id: None,
                    options: vec![AcpCatalogChoice {
                        value: "architect".into(),
                        name: "Architect".into(),
                    }],
                },
                AcpCatalogSelector {
                    selector: InitialSettingSelector::Model,
                    config_id: Some(LEGACY_MODEL_CONFIG_ID.into()),
                    options: vec![AcpCatalogChoice {
                        value: "gpt-5".into(),
                        name: "GPT-5".into(),
                    }],
                },
            ]
        );
    }

    #[test]
    fn record_persists_deduplicates_preserves_on_empty_and_caps_at_32() {
        let db = Database::open(Path::new(":memory:")).expect("in-memory db");

        // Recording empty config does not write or fail.
        assert!(!record_at(
            &db,
            "claude",
            ProtocolPreference::Auto,
            &AcpSessionConfig::default(),
            1000
        )
        .unwrap());
        assert!(list(&db).is_empty());

        // First write returns true; identical front write returns false.
        let cfg_a = sample_v2_config("sonnet");
        assert!(record_at(&db, "claude", ProtocolPreference::Auto, &cfg_a, 1001).unwrap());
        assert!(!record_at(&db, "claude", ProtocolPreference::Auto, &cfg_a, 1002).unwrap());

        // Empty config for same tool keeps existing entry intact.
        assert!(!record_at(
            &db,
            "claude",
            ProtocolPreference::Auto,
            &AcpSessionConfig::default(),
            1003
        )
        .unwrap());
        assert_eq!(list(&db).len(), 1);

        // Insert 35 distinct tools -> capped at 32, most recent first.
        for idx in 0..35 {
            let tool = format!("tool-{idx:02}");
            let cfg = sample_v2_config(&format!("model-{idx}"));
            assert!(record_at(&db, &tool, ProtocolPreference::V1Only, &cfg, 2000 + idx).unwrap());
        }
        let entries = list(&db);
        assert_eq!(entries.len(), CATALOG_LIMIT);
        assert_eq!(entries[0].tool_id, "tool-34");
        assert_eq!(entries[CATALOG_LIMIT - 1].tool_id, "tool-03");

        // Damaged JSON reads as empty instead of panicking.
        db.with_connection(|conn| {
            conn.execute(
                "UPDATE app_settings SET value = '{broken-json' WHERE key = ?1",
                [APP_SETTINGS_KEY],
            )
            .map(|_| ())
            .map_err(|e| e.to_string())
        })
        .unwrap();
        assert!(list(&db).is_empty());
    }

    #[test]
    fn import_entries_merges_missing_legacy_and_custom_agents_without_overwriting_backend() {
        let db = Database::open(Path::new(":memory:")).expect("in-memory db");
        let backend_cfg = sample_v2_config("claude-sonnet-4-6");
        assert!(record_at(&db, "claude", ProtocolPreference::Auto, &backend_cfg, 5000).unwrap());

        let legacy_entries = vec![
            // Duplicate of existing backend entry: backend must stay authoritative!
            super::AcpConfigCatalogEntry {
                tool_id: "claude".into(),
                protocol: ProtocolPreference::Auto,
                selectors: selectors_from_config(&sample_v2_config("older-model")),
                updated_at: 1000,
            },
            // Missing built-in entry: should be imported
            super::AcpConfigCatalogEntry {
                tool_id: "open_code".into(),
                protocol: ProtocolPreference::Auto,
                selectors: selectors_from_config(&sample_v2_config("opencode-model")),
                updated_at: 2000,
            },
            // Custom stdio agent ID: should be imported cleanly
            super::AcpConfigCatalogEntry {
                tool_id: "custom:my-agent".into(),
                protocol: ProtocolPreference::Auto,
                selectors: selectors_from_config(&sample_v2_config("custom-model-1")),
                updated_at: 3000,
            },
            // Invalid empty entry: silently skipped
            super::AcpConfigCatalogEntry {
                tool_id: "   ".into(),
                protocol: ProtocolPreference::Auto,
                selectors: Vec::new(),
                updated_at: 0,
            },
        ];

        let merged = super::import_entries(&db, legacy_entries).unwrap();
        assert_eq!(merged.len(), 3);
        let claude = merged.iter().find(|e| e.tool_id == "claude").unwrap();
        assert_eq!(claude.selectors[1].options[0].value, "claude-sonnet-4-6");
        assert!(merged.iter().any(|e| e.tool_id == "open_code"));
        assert!(merged.iter().any(|e| e.tool_id == "custom:my-agent"));

        // Persisted in SQLite
        assert_eq!(list(&db).len(), 3);
    }

    #[test]
    fn alternating_multi_tool_unchanged_selectors_do_not_ping_pong_sqlite_writes() {
        let db = Database::open(Path::new(":memory:")).expect("in-memory db");
        let claude_cfg = sample_v2_config("claude-sonnet-4-6");
        let codex_cfg = sample_v2_config("gpt-5-codex");

        assert!(record_at(&db, "claude", ProtocolPreference::Auto, &claude_cfg, 100).unwrap());
        assert!(record_at(&db, "codex", ProtocolPreference::Auto, &codex_cfg, 101).unwrap());

        // Alternating unchanged observations for non-front entries must NOT rewrite SQLite.
        assert!(!record_at(&db, "claude", ProtocolPreference::Auto, &claude_cfg, 102).unwrap());
        assert!(!record_at(&db, "codex", ProtocolPreference::Auto, &codex_cfg, 103).unwrap());
        assert!(!record_at(&db, "claude", ProtocolPreference::Auto, &claude_cfg, 104).unwrap());

        // When a non-front tool's selectors actually change, it writes and moves to front.
        let claude_cfg_v2 = sample_v2_config("claude-opus-4-6");
        assert!(record_at(&db, "claude", ProtocolPreference::Auto, &claude_cfg_v2, 105).unwrap());
        let entries = list(&db);
        assert_eq!(entries[0].tool_id, "claude");
        assert_eq!(entries[0].selectors[1].options[0].value, "claude-opus-4-6");
        assert_eq!(entries[1].tool_id, "codex");
    }
}
