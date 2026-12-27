use std::collections::BTreeMap;

use serde::Serialize;
use serde_json::{json, Value};

use super::{
    format::{self},
    profile::{self, Connection, ModelRecord},
};
use crate::credentials::CredentialStore;
use crate::domain::CliId;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeInspection {
    pub provider_id: Option<String>,
    pub model: Option<String>,
    pub connection: Option<Connection>,
    pub reasoning_effort: Option<String>,
    pub projected_models: Option<Vec<ModelRecord>>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeImport {
    pub files: BTreeMap<String, String>,
    pub inspection: NativeInspection,
    pub migrated_secret: bool,
    pub native_credentials: BTreeMap<String, BTreeMap<String, String>>,
}

/// Import is explicit: literal native keys move to the OS credential store before
/// any file text is returned as a savable draft. The original file is untouched.
pub fn prepare_import(
    tool: CliId,
    files: BTreeMap<String, String>,
    credentials: &dyn CredentialStore,
) -> Result<NativeImport, String> {
    prepare_registered_import(
        &crate::adapters::Registry::builtins(),
        tool.stable_id(),
        files,
        credentials,
    )
}

pub fn prepare_registered_import(
    registry: &crate::adapters::Registry,
    id: &str,
    mut files: BTreeMap<String, String>,
    credentials: &dyn CredentialStore,
) -> Result<NativeImport, String> {
    let adapter = registry
        .get(id)
        .ok_or("未注册的 CLI 适配器，不能接入原生配置")?;
    let mut found = inspect_registered(registry, id, &files)?;
    let mut pending_secrets: Vec<(String, String)> = Vec::new();
    let mut native_credentials: BTreeMap<String, BTreeMap<String, String>> = BTreeMap::new();
    adapter.import_literal_secrets(
        &mut files,
        &mut found,
        &mut pending_secrets,
        &mut native_credentials,
    )?;
    profile::validate_registered_files(registry, id, &files)
        .map_err(|error| format!("原生配置不能安全接入：{error}；原文件未更改"))?;
    if let Some(connection) = &found.connection {
        profile::validate_connection(connection)
            .map_err(|error| format!("原生连接不能安全接入：{error}；原文件未更改"))?;
    }
    for (index, (id, secret)) in pending_secrets.iter().enumerate() {
        if credentials.put(id, secret).is_err() {
            let mut rollback_failed = false;
            for (previous, _) in pending_secrets[..index].iter().rev() {
                rollback_failed |= credentials.delete(previous).is_err();
            }
            return Err(if rollback_failed {
                "系统凭据库保存失败，且部分新凭据无法清理；原文件未更改，请检查系统凭据服务".into()
            } else {
                "系统凭据库保存失败；已清理本次新凭据，原文件未更改".into()
            });
        }
    }
    // Re-inspect the sanitized text. The returned draft never includes the key.
    let imported_auth = found.connection.as_ref().map(|connection| {
        (
            connection.secret_ref.clone(),
            connection.auth_env_var.clone(),
        )
    });
    found = inspect_registered(registry, id, &files)?;
    if let (Some(connection), Some((secret_ref, auth_env_var))) =
        (found.connection.as_mut(), imported_auth)
    {
        connection.secret_ref = secret_ref;
        if auth_env_var.is_some() {
            connection.auth_env_var = auth_env_var;
        }
    }
    Ok(NativeImport {
        files,
        inspection: found,
        migrated_secret: !pending_secrets.is_empty(),
        native_credentials,
    })
}

pub(crate) fn pi_env_name(value: &str) -> Option<&str> {
    let name = value.strip_prefix('$')?;
    let name = name
        .strip_prefix('{')
        .and_then(|tail| tail.strip_suffix('}'))
        .unwrap_or(name);
    profile::valid_env_name(name).then_some(name)
}

pub(crate) fn string_at<'a>(root: &'a Value, path: &[&str]) -> Option<&'a str> {
    path.iter()
        .try_fold(root, |value, segment| value.get(*segment))?
        .as_str()
}

pub(crate) fn api_format(value: &str) -> Option<&'static str> {
    match value {
        "responses" | "openai-responses" | "@ai-sdk/openai" => Some("openai_responses"),
        "chat_completions" | "openai-completions" | "@ai-sdk/openai-compatible" => {
            Some("openai_completions")
        }
        "messages" | "anthropic-messages" | "@ai-sdk/anthropic" => Some("anthropic_messages"),
        _ => None,
    }
}

pub fn inspect(tool: CliId, files: &BTreeMap<String, String>) -> Result<NativeInspection, String> {
    inspect_registered(
        &crate::adapters::Registry::builtins(),
        tool.stable_id(),
        files,
    )
}

fn parse_role(
    adapter: &dyn crate::adapters::CliAdapter,
    files: &BTreeMap<String, String>,
    role: &str,
) -> Result<Option<Value>, String> {
    let Ok(kind) = adapter.file_kind(role) else {
        return Ok(None);
    };
    Ok(Some(format::parse(
        kind,
        files.get(role).map(String::as_str).unwrap_or(""),
    )?))
}

/// Prefer the historical settings role. Otherwise use the adapter's connection
/// document, such as MiniMax `config.yaml`.
fn settings_document(
    adapter: &dyn crate::adapters::CliAdapter,
    files: &BTreeMap<String, String>,
) -> Result<Value, String> {
    settings_role(adapter)
        .map(|role| parse_role(adapter, files, role))
        .transpose()
        .map(|value| value.flatten().unwrap_or_else(|| json!({})))
}

fn settings_role(adapter: &dyn crate::adapters::CliAdapter) -> Option<&str> {
    std::iter::once("settings")
        .chain(adapter.connection_roles().iter().copied())
        .find(|role| adapter.file_kind(role).is_ok())
}

/// Inspect already resolved documents without rendering and parsing them again
/// or projecting entire provider model catalogs just to display a model label.
pub(crate) fn inspect_document_fields(
    adapter: &dyn crate::adapters::CliAdapter,
    documents: &crate::adapters::configuration::Documents,
) -> crate::adapters::InspectionFields {
    let empty = json!({});
    let document = |role: &str| {
        if adapter.file_kind(role).is_ok() { documents.get(role).unwrap_or(&empty) } else { &empty }
    };
    let settings = settings_role(adapter).map(document).unwrap_or(&empty);
    adapter.inspect_values(settings, document("local_settings"), document("models"))
}

pub fn inspect_registered(
    registry: &crate::adapters::Registry,
    id: &str,
    files: &BTreeMap<String, String>,
) -> Result<NativeInspection, String> {
    let adapter = registry
        .get(id)
        .ok_or("未注册的 CLI 适配器，不能解析原生配置")?;
    // Adapters whose native config is not named settings still need inspection
    // during apply. Missing that role is not a user-facing file error.
    let settings = settings_document(adapter, files)?;
    let local_settings = if let Ok(kind) = adapter.file_kind("local_settings") {
        format::parse(
            kind,
            files
                .get("local_settings")
                .map(String::as_str)
                .unwrap_or(""),
        )?
    } else {
        json!({})
    };
    let models = if let Ok(kind) = adapter.file_kind("models") {
        format::parse(kind, files.get("models").map(String::as_str).unwrap_or(""))?
    } else {
        json!({})
    };
    let fields = adapter.inspect_values(&settings, &local_settings, &models);
    let provider = fields.provider;
    let model = fields.model;
    let base = fields.base;
    let wire = fields.wire;
    let env = fields.env;
    let reasoning_effort = fields.reasoning_effort;
    let projected_models = adapter.projected_models(&settings, &models, provider.as_deref());
    let connection = match (&provider, &model, &base, wire) {
        (Some(provider_id), Some(model), Some(base_url), Some(interface_format))
            if !provider_id.is_empty() && !model.is_empty() && !base_url.is_empty() =>
        {
            Some(Connection {
                provider_id: provider_id.clone(),
                interface_format: interface_format.into(),
                base_url: base_url.clone(),
                model: model.clone(),
                secret_ref: None,
                auth_env_var: env,
                model_records: Vec::new(),
            })
        }
        _ => None,
    };
    Ok(NativeInspection {
        provider_id: provider,
        model,
        connection,
        reasoning_effort,
        projected_models,
    })
}

pub fn set_codex_reasoning_effort(text:&str,effort:Option<&str>)->Result<String,String> { crate::adapters::codex::settings::set_codex_reasoning_effort(text,effort) }

