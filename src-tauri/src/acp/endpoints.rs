//! Stored endpoint rows: what the settings screen lists, saves and tests.
//!
//! An endpoint row is a small record in `app_settings` under its own key — it is
//! not part of the synced preferences, because a URL and a host are local
//! topology, not a preference to carry to another machine. The row holds the
//! credential *reference* only; the value lives in the shared credential store
//! and is read at connect time (see [`super::transport`]).

use rusqlite::OptionalExtension;
use serde::{Deserialize, Serialize};

use crate::database::Database;

use super::transport::{plan_endpoint, AcpEndpointSettings, EndpointSummary};

/// The `app_settings` key the endpoint list lives under.
const KEY: &str = "acp_endpoints_v1";

/// The stored document, with the version that lets a later format refuse an
/// unknown shape instead of guessing.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
struct Document {
    version: u32,
    endpoints: Vec<AcpEndpointSettings>,
}

impl Document {
    fn parse(json: &str) -> Result<Self, String> {
        let document: Document = serde_json::from_str(json).map_err(|_| "端点设置格式无法识别".to_string())?;
        if document.version != 1 {
            return Err("端点设置版本暂不支持".into());
        }
        Ok(document)
    }
}

/// Every stored endpoint, validated. A row that no longer parses is left out of
/// the list rather than repaired silently.
pub fn list(db: &Database) -> Result<Vec<EndpointSummary>, String> {
    let document = read(db)?;
    Ok(document
        .endpoints
        .iter()
        .filter_map(|settings| plan_endpoint(settings).ok())
        .map(|plan| EndpointSummary::from(&plan))
        .collect())
}

/// One stored endpoint, validated. Its credential reference is a reference; the
/// value is not part of it.
pub fn load(db: &Database, id: &str) -> Result<AcpEndpointSettings, String> {
    let document = read(db)?;
    let settings = document
        .endpoints
        .into_iter()
        .find(|settings| settings.id == id)
        .ok_or_else(|| "端点不存在，可能已被删除".to_string())?;
    plan_endpoint(&settings)?;
    Ok(settings)
}

/// Save one endpoint. An empty id creates one. The row is validated before it is
/// stored, so a saved endpoint can always be planned.
pub fn save(db: &Database, mut settings: AcpEndpointSettings) -> Result<EndpointSummary, String> {
    if settings.id.trim().is_empty() {
        settings.id = format!("endpoint-{}", uuid::Uuid::new_v4());
    }
    let plan = plan_endpoint(&settings)?;
    if settings.auth == super::transport::EndpointAuthMode::Bearer {
        let reference = settings.credential_reference.as_deref().unwrap_or_default();
        if !crate::native::profile::valid_connection_secret_ref(reference) {
            return Err("端点凭据必须是本机保存的凭据引用".into());
        }
    }
    let mut document = read(db)?;
    match document.endpoints.iter_mut().find(|existing| existing.id == settings.id) {
        Some(existing) => *existing = settings,
        None => document.endpoints.push(settings),
    }
    write(db, &document)?;
    Ok(EndpointSummary::from(&plan))
}

pub fn delete(db: &Database, id: &str) -> Result<(), String> {
    let mut document = read(db)?;
    let before = document.endpoints.len();
    document.endpoints.retain(|endpoint| endpoint.id != id);
    if document.endpoints.len() == before {
        return Err("端点不存在，可能已被删除".into());
    }
    write(db, &document)
}

fn read(db: &Database) -> Result<Document, String> {
    let value: Option<String> = db.with_read_connection(|connection| {
        connection
            .query_row("SELECT value FROM app_settings WHERE key = ?1", [KEY], |row| row.get(0))
            .optional()
            .map_err(|error| error.to_string())
    })?;
    match value {
        Some(json) => Document::parse(&json),
        None => Ok(Document { version: 1, endpoints: Vec::new() }),
    }
}

fn write(db: &Database, document: &Document) -> Result<(), String> {
    let json = serde_json::to_string(document).map_err(|_| "无法整理端点设置".to_string())?;
    db.with_connection(|connection| {
        connection
            .execute(
                "INSERT INTO app_settings (key, value) VALUES (?1, ?2)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                rusqlite::params![KEY, json],
            )
            .map(|_| ())
            .map_err(|error| error.to_string())
    })
}

#[cfg(test)]
#[path = "../../../tests/launch/acp_endpoint_store.rs"]
mod tests;
