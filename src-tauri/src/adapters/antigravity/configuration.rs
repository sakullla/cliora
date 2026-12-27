//! Antigravity CLI (agy) typed settings port — 1.5.9 evidence only.
//!
//! The signed-in evidence machine's `~/.gemini/antigravity-cli/settings.json`
//! held exactly two keys (`docs/verification/remote-workflow/agy-1.5.9/`,
//! fixture `tests/fixtures/native/antigravity-cli-1.5.9.json`): `model` (a
//! display-name string persisted by the native `/model` panel, for example
//! `Gemini 4 Carbon (Medium)`) and `trustedWorkspaces` (a string array
//! appended by the folder-trust prompt). Both are exposed as typed fields;
//! every other key stays an unknown native field preserved by the shared
//! apply/merge path, and unsupported settings keep the raw JSON editor.
//!
//! Session-only launch parameters are deliberately not settings fields: agy
//! accepts `--model <id-or-name>`, `--mode accept-edits|auto|plan` and
//! `--effort low|medium|high|xhigh|max` per session, and the evidence run
//! verified that the native `/config` panel holds no model/effort entries —
//! those values never persist. The verified choice sets are published as
//! adapter-owned launch session options (`MODE_VALUES`/`EFFORT_VALUES` are
//! consumed by the `CliAdapter` launch contract), and `--model` rides the
//! project model preference at launch. The configuration editor only keeps a
//! short note that these choices happen at launch.
//!
//! The typed mapping is gated on the resolved native form: only a probed
//! 1.5 installation (`configuration_requires_version` +
//! `native_form_for_version`) accepts these typed writes. 1.3.x and
//! unverified installations keep the historical raw-JSON editor — the view
//! reports `typedSettings: false`, the editor disables the fields, and both
//! `edit` and the typed value checks refuse instead of guessing. Raw text
//! replacement/save stays available on every line. This port only plans
//! document edits; persistence, CAS, backups and recovery stay in the shared
//! services.

use super::Antigravity;
use crate::adapters::configuration::{
    location_pointer, ConfigurationAction, ConfigurationAdapter, ConfigurationDescriptor,
    ConfigurationField, ConfigurationIssue, Documents, EditingState, ManagedConfiguration,
    PortableFieldKind, SuppressionChange, EDITING_VERSION,
};
use crate::native::{adapter::Scope, profile::Connection};
use serde_json::{json, Value};
use std::collections::BTreeMap;

/// Verified persisted keys of the 1.5.9 settings sample.
pub(crate) const MODEL_FIELD: &str = "model";
pub(crate) const TRUSTED_FIELD: &str = "trustedWorkspaces";
const FIELDS: &[&str] = &[MODEL_FIELD, TRUSTED_FIELD];

/// Verified session-only `--mode` choices (`agy --help`, 1.5.9 evidence).
pub(crate) const MODE_VALUES: &[&str] = &["accept-edits", "auto", "plan"];
/// Verified session-only `--effort` choices (`agy --help`, 1.5.9 evidence).
pub(crate) const EFFORT_VALUES: &[&str] = &["low", "medium", "high", "xhigh", "max"];

/// Native form token of the verified 1.5 line; only this form gets typed
/// writes. The 1.3 line keeps its historical raw-JSON-only behavior.
pub(crate) const FORM_15: &str = "1.5";
pub(crate) const FORM_13: &str = "1.3";

/// Installation versions of the 1.5 line (`1.5.x` up to `<2`) carry the
/// verified settings keys. Older majors/minors stay an explicitly legacy form
/// whose typed fields are read-only and never written; an unrecognized
/// version yields `None` and the shared service records "unverified", which
/// the write gate below also refuses.
fn form_for_version(version: &str) -> Option<&'static str> {
    let version = version.trim().trim_start_matches('v');
    let mut parts = version.split('.');
    let major: u32 = parts.next()?.parse().ok()?;
    let minor: u32 = parts.next().and_then(|part| part.parse().ok()).unwrap_or(0);
    match (major, minor) {
        (1, minor) if minor >= 5 => Some(FORM_15),
        (1, _) => Some(FORM_13),
        _ => None,
    }
}

/// The typed mapping is only written on the verified 1.5 form. Everything
/// else — 1.3.x, an unverified installation, or a draft whose version was
/// never resolved — keeps the raw JSON editor instead of guessing.
fn verified_form(state: &EditingState) -> bool {
    state.native_form.as_deref() == Some(FORM_15)
}

fn unverified_write_reason() -> String {
    "Antigravity 类型化设置仅在已核验的 1.5 安装上可用；请使用原生文本编辑 settings.json".into()
}

fn nonempty_text(value: &str) -> bool {
    !value.trim().is_empty() && value.chars().count() <= 200 && !value.chars().any(char::is_control)
}

/// `/model` persists a display-name string; blank or control-character values
/// are not a native shape and are rejected before any write.
fn valid_model(value: &Value) -> bool {
    value.as_str().is_some_and(nonempty_text)
}

/// A trusted workspace is a path, not a model name: no display-name length
/// cap applies. Only blank entries and control characters are rejected, so a
/// long but legitimate native path never blocks the other fields from saving.
fn valid_path(value: &str) -> bool {
    !value.trim().is_empty() && !value.chars().any(char::is_control)
}

/// `trustedWorkspaces` is the folder-trust prompt's string array; each entry
/// is a path with its own rule (no 200-character display-name limit).
fn valid_trusted(value: &Value) -> bool {
    value
        .as_array()
        .is_some_and(|items| items.iter().all(|item| item.as_str().is_some_and(valid_path)))
}

fn field(id: &str) -> ConfigurationField {
    ConfigurationField {
        id: id.into(),
        label: if id == MODEL_FIELD {
            "模型显示名"
        } else {
            "信任的工作区"
        }
        .into(),
        kind: if id == TRUSTED_FIELD { "json" } else { "string" }.into(),
        required: false,
        advanced: false,
        choices: Vec::new(),
        minimum: None,
        default_source: Some("agy 原生默认".into()),
        unavailable_reason: None,
        origin: None,
    }
}

fn valid_value(id: &str, value: &Value) -> bool {
    if id == MODEL_FIELD {
        valid_model(value)
    } else {
        valid_trusted(value)
    }
}

/// The settings document of the draft, if the role is present.
fn settings(documents: &Documents) -> Option<&Value> {
    documents.get("settings")
}

impl ConfigurationAdapter for Antigravity {
    fn describe(&self, scope: Scope) -> ConfigurationDescriptor {
        let mut fields: Vec<ConfigurationField> = FIELDS.iter().map(|id| field(id)).collect();
        if scope == Scope::Project {
            // settings.json is a single global file; the project scope has no
            // settings role at all (its native files are mcp/hooks only).
            for entry in &mut fields {
                entry.unavailable_reason =
                    Some("agy 的 settings.json 仅在全局范围；项目范围请使用原生 JSON 或 MCP/Hooks 文件".into());
            }
        }
        ConfigurationDescriptor {
            version: EDITING_VERSION,
            fields,
            operations: vec!["set".into(), "reset".into()],
        }
    }
    fn field_locations(&self, field: &str, _documents: &Documents) -> Vec<(String, Vec<String>)> {
        if FIELDS.contains(&field) {
            vec![("settings".into(), vec![field.into()])]
        } else {
            Vec::new()
        }
    }
    fn configuration_requires_version(&self) -> bool {
        // The typed keys are verified on the 1.5 line only; the shared draft
        // and apply paths resolve the selected installation before any write.
        true
    }
    fn native_form_for_version(&self, version: Option<&str>) -> Option<String> {
        version.and_then(form_for_version).map(str::to_owned)
    }
    fn read(&self, documents: &Documents, state: &EditingState) -> Result<Value, String> {
        let root = settings(documents);
        let value = |key: &str| {
            root.and_then(|root| root.get(key))
                .cloned()
                .unwrap_or(Value::Null)
        };
        let typed = verified_form(state);
        Ok(json!({
            "values": {
                MODEL_FIELD: value(MODEL_FIELD),
                TRUSTED_FIELD: value(TRUSTED_FIELD),
            },
            // The editor renders the verified 1.5 mapping only when the
            // selected installation resolved to that form; 1.3.x and
            // unverified installs keep the raw JSON editor. Session-only
            // launch parameters are not settings: their selectors live in the
            // project launch surface and never appear as persisted fields.
            "typedSettings": typed,
        }))
    }
    fn edit(
        &self,
        documents: &mut Documents,
        state: &mut EditingState,
        action: &ConfigurationAction,
    ) -> Result<(), String> {
        if !verified_form(state) {
            return Err(unverified_write_reason());
        }
        if action.version != EDITING_VERSION
            || !matches!(action.operation.as_str(), "set" | "reset")
        {
            return Err("Antigravity 设置仅支持设置或恢复默认".into());
        }
        let id = action
            .field
            .as_deref()
            .filter(|field| FIELDS.contains(field))
            .ok_or("Antigravity 未声明此设置字段")?;
        if action.target != json!("settings") {
            return Err("Antigravity 设置的目标是全局 settings.json".into());
        }
        let value = if action.operation == "reset" {
            None
        } else {
            let value = action.value.as_ref().ok_or("缺少设置值")?;
            if !valid_value(id, value) {
                return Err(if id == MODEL_FIELD {
                    "模型显示名须为非空单行字符串".into()
                } else {
                    "trustedWorkspaces 须为字符串数组，且每项为非空路径".into()
                });
            }
            Some(value.clone())
        };
        let root = documents
            .entry("settings".into())
            .or_insert_with(|| json!({}));
        let map = root
            .as_object_mut()
            .ok_or("settings.json 顶层必须是 JSON 对象；请先修正原文")?;
        match value {
            Some(value) => {
                map.insert(id.into(), value);
            }
            None => {
                map.remove(id);
            }
        }
        Ok(())
    }
    fn validate(
        &self,
        documents: &Documents,
        state: &EditingState,
        _scope: Scope,
    ) -> Vec<ConfigurationIssue> {
        let mut issues = Vec::new();
        let Some(root) = settings(documents) else {
            return issues;
        };
        if !root.is_object() {
            issues.push(ConfigurationIssue {
                target: json!("settings"),
                field: None,
                code: "invalid_document".into(),
                message: "settings.json 顶层必须是 JSON 对象".into(),
            });
            return issues;
        }
        // 1.3.x and unverified installs have no verified key semantics: their
        // raw JSON stays editable and is never judged by the 1.5 shapes.
        if !verified_form(state) {
            return issues;
        }
        for id in FIELDS {
            if root.get(*id).is_some_and(|value| !valid_value(id, value)) {
                issues.push(ConfigurationIssue {
                    target: json!("settings"),
                    field: Some((*id).into()),
                    code: "invalid_native_value".into(),
                    message: if *id == MODEL_FIELD {
                        "model 须为非空单行字符串（/model 持久化的显示名）".into()
                    } else {
                        "trustedWorkspaces 须为字符串数组（信任提示写入的路径列表）".into()
                    },
                });
            }
        }
        issues
    }
    fn suppression_changes(
        &self,
        action: &ConfigurationAction,
        _state: &EditingState,
    ) -> Result<Vec<SuppressionChange>, String> {
        // Field edits (re)claim their native path; suppression entries are an
        // inheritance exclusion and antigravity declares no common layer, so
        // each intent only clears its own path like the qoder precedent.
        let field = action
            .field
            .as_deref()
            .filter(|field| FIELDS.contains(field))
            .ok_or("Antigravity 未声明此设置字段")?;
        Ok(vec![SuppressionChange {
            role: "settings".into(),
            path: location_pointer(&[field.into()]),
            suppressed: false,
        }])
    }
    // Antigravity never manages provider connections through settings.json
    // (the keyring login is not adopted; the headless key is launch-env only).
    fn connection(
        &self,
        _documents: &Documents,
        _state: &EditingState,
    ) -> Result<Option<Connection>, String> {
        Ok(None)
    }
    fn portable_field_kind(&self, path: &[String]) -> PortableFieldKind {
        let path = path
            .strip_prefix(["settings".to_owned()].as_slice())
            .unwrap_or(path);
        match path {
            [key] if FIELDS.contains(&key.as_str()) => PortableFieldKind::Parameter,
            _ => PortableFieldKind::Unknown,
        }
    }
    fn reconcile_text(
        &self,
        _previous: Option<&Documents>,
        next: &Documents,
        _effective: &Documents,
        state: &mut EditingState,
    ) -> Result<(), String> {
        state.intents.retain(|action| {
            if action.operation != "reset" {
                return true;
            }
            match action.field.as_deref() {
                Some(id) if FIELDS.contains(&id) => {
                    settings(next).and_then(|root| root.get(id)).is_none()
                }
                _ => true,
            }
        });
        Ok(())
    }
    fn managed_fields(
        &self,
        role: &str,
        _current: &Value,
        desired: &Value,
        profile: &crate::native::profile::RegisteredProfile,
    ) -> Result<ManagedConfiguration, String> {
        let mut flat = BTreeMap::new();
        crate::native::apply::flatten(desired, &mut vec![], &mut flat);
        let mut managed = ManagedConfiguration {
            fields: flat
                .into_iter()
                .map(|(path, value)| (path, Some(value)))
                .collect(),
            released: Vec::new(),
        };
        if role == "settings" {
            if let Some(state) = &profile.editing {
                for action in &state.intents {
                    if action.operation == "reset"
                        && action.target == json!("settings")
                        && action
                            .field
                            .as_deref()
                            .is_some_and(|id| FIELDS.contains(&id))
                    {
                        let pointer = location_pointer(&[action.field.clone().unwrap()]);
                        if !managed.released.contains(&pointer) {
                            managed.released.push(pointer);
                        }
                    }
                }
            }
        }
        Ok(managed)
    }
}

impl ConfigurationAdapter for &Antigravity {
    fn describe(&self, scope: Scope) -> ConfigurationDescriptor {
        (**self).describe(scope)
    }
    fn reconcile_text(
        &self,
        previous: Option<&Documents>,
        next: &Documents,
        effective: &Documents,
        state: &mut EditingState,
    ) -> Result<(), String> {
        (**self).reconcile_text(previous, next, effective, state)
    }
    fn read(&self, documents: &Documents, state: &EditingState) -> Result<Value, String> {
        (**self).read(documents, state)
    }
    fn edit(
        &self,
        documents: &mut Documents,
        state: &mut EditingState,
        action: &ConfigurationAction,
    ) -> Result<(), String> {
        (**self).edit(documents, state, action)
    }
    fn validate(
        &self,
        documents: &Documents,
        state: &EditingState,
        scope: Scope,
    ) -> Vec<ConfigurationIssue> {
        (**self).validate(documents, state, scope)
    }
    fn connection(
        &self,
        documents: &Documents,
        state: &EditingState,
    ) -> Result<Option<Connection>, String> {
        (**self).connection(documents, state)
    }
    fn managed_fields(
        &self,
        role: &str,
        current: &Value,
        desired: &Value,
        profile: &crate::native::profile::RegisteredProfile,
    ) -> Result<ManagedConfiguration, String> {
        (**self).managed_fields(role, current, desired, profile)
    }
    fn field_locations(&self, field: &str, documents: &Documents) -> Vec<(String, Vec<String>)> {
        (**self).field_locations(field, documents)
    }
    fn suppression_changes(
        &self,
        action: &ConfigurationAction,
        state: &EditingState,
    ) -> Result<Vec<SuppressionChange>, String> {
        (**self).suppression_changes(action, state)
    }
    fn portable_field_kind(&self, path: &[String]) -> PortableFieldKind {
        (**self).portable_field_kind(path)
    }
}

