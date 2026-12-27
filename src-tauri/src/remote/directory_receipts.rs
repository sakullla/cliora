//! Local durable intent/outcome records for directory creation. No credentials
//! or remote content are stored, and recovery never executes mkdir.
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};

use crate::database::Database;
use std::collections::HashSet;
use std::sync::{Mutex, OnceLock};

fn active() -> &'static Mutex<HashSet<String>> {
    static ACTIVE: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    ACTIVE.get_or_init(Mutex::default)
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Target {
    pub id: String,
    pub name: String,
    pub host: String,
    pub port: u16,
    pub user: String,
    pub updated_at: i64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Outcome { Pending, Created, Failed, Unknown }

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum InspectionState { Checking, Exists, Missing, Failed }

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Inspection {
    pub state: InspectionState,
    pub detail: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Receipt {
    pub id: String,
    pub target: Target,
    pub path: String,
    pub outcome: Outcome,
    pub detail: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub inspection: Option<Inspection>,
    #[serde(default)]
    pub active: bool,
}

pub struct Guard { id: String }
impl Drop for Guard {
    fn drop(&mut self) {
        active().lock().unwrap_or_else(|error| error.into_inner()).remove(&self.id);
    }
}

/// Claim before queueing native work. A refreshed WebView cannot inspect a live
/// mutation as missing and release its duplicate protection.
pub fn claim(database: &Database, id: Option<&str>, target: &super::RemoteTarget, path: &str) -> Result<Guard, String> {
    let id = match id {
        Some(id) => id.to_owned(),
        None => {
            let receipt = Receipt { id: uuid::Uuid::new_v4().to_string(), target: Target {
                id: target.id.clone(), name: target.name.clone(), host: target.host.clone(), port: target.port,
                user: target.user.clone(), updated_at: target.updated_at,
            }, path: path.into(), outcome: Outcome::Pending, detail: String::new(), inspection: None, active: false };
            save(database, &receipt)?;
            receipt.id
        }
    };
    let mut running = active().lock().map_err(|_| "目录创建状态暂时不可用")?;
    if running.contains(&id) { return Err("目录创建仍在执行，请勿重复提交".into()); }
    database.with_connection(|connection| {
        let data: String = connection.query_row("SELECT data FROM remote_directory_receipts WHERE id = ?1", [&id], |row| row.get(0)).map_err(|error| error.to_string())?;
        let receipt: Receipt = serde_json::from_str(&data).map_err(|error| error.to_string())?;
        if receipt.outcome != Outcome::Pending || receipt.path != path || receipt.target.id != target.id
            || receipt.target.updated_at != target.updated_at || receipt.target.host != target.host
            || receipt.target.port != target.port || receipt.target.user != target.user {
            return Err("目录创建回执与原主机或路径不匹配，请先核查".into());
        }
        Ok(())
    })?;
    running.insert(id.clone());
    Ok(Guard { id })
}

impl Guard {
    /// Called inside the blocking operation, before releasing its live claim.
    pub fn finish(&self, database: &Database, outcome: Outcome, detail: String) -> Result<(), String> {
        let _running = active().lock().map_err(|_| "目录创建状态暂时不可用")?;
        database.with_connection(|connection| {
            let data: String = connection.query_row("SELECT data FROM remote_directory_receipts WHERE id = ?1", [&self.id], |row| row.get(0)).map_err(|error| error.to_string())?;
            let mut receipt: Receipt = serde_json::from_str(&data).map_err(|error| error.to_string())?;
            receipt.outcome = outcome; receipt.detail = detail; receipt.inspection = None; receipt.active = false;
            let data = serde_json::to_string(&receipt).map_err(|error| error.to_string())?;
            connection.execute("UPDATE remote_directory_receipts SET data = ?2 WHERE id = ?1", params![self.id, data]).map_err(|error| error.to_string())?;
            Ok(())
        })
    }
}

fn unresolved(receipt: &Receipt) -> bool {
    receipt.outcome == Outcome::Pending || (receipt.outcome == Outcome::Unknown
        && !matches!(receipt.inspection.as_ref().map(|item| &item.state), Some(InspectionState::Missing)))
}

pub fn list(database: &Database) -> Result<Vec<Receipt>, String> {
    let running = active().lock().map_err(|_| "目录创建状态暂时不可用")?;
    database.with_read_connection(|connection| {
        let mut statement = connection.prepare("SELECT data FROM remote_directory_receipts ORDER BY rowid")
            .map_err(|error| error.to_string())?;
        let rows = statement.query_map([], |row| row.get::<_, String>(0)).map_err(|error| error.to_string())?;
        rows.map(|row| {
            let mut receipt: Receipt = serde_json::from_str(&row.map_err(|error| error.to_string())?).map_err(|error| error.to_string())?;
            receipt.active = running.contains(&receipt.id);
            if !receipt.active {
                if receipt.outcome == Outcome::Pending { receipt.outcome = Outcome::Unknown; }
                if matches!(receipt.inspection.as_ref().map(|item| &item.state), Some(InspectionState::Checking)) { receipt.inspection = None; }
            }
            Ok(receipt)
        }).collect()
    })
}

pub fn save(database: &Database, receipt: &Receipt) -> Result<(), String> {
    let running = active().lock().map_err(|_| "目录创建状态暂时不可用")?;
    if running.contains(&receipt.id) { return Err("目录创建仍在执行，请等待结果".into()); }
    if !super::valid_text(&receipt.id, 128) || !super::valid_text(&receipt.target.id, 128)
        || !super::valid_text(&receipt.path, 4096) || !super::valid_text(&receipt.target.host, 1024)
        || !super::valid_text(&receipt.target.user, 1024) || receipt.target.port == 0
        || receipt.detail.len() > 65536 || receipt.inspection.as_ref().is_some_and(|item| item.detail.len() > 65536) {
        return Err("目录创建回执无效".into());
    }
    let mut stored = receipt.clone(); stored.active = false;
    let data = serde_json::to_string(&stored).map_err(|error| error.to_string())?;
    database.with_connection(|connection| {
        let tx = connection.transaction().map_err(|error| error.to_string())?;
        let existing: Option<String> = tx.query_row("SELECT data FROM remote_directory_receipts WHERE id = ?1", [&receipt.id], |row| row.get(0))
            .optional().map_err(|error| error.to_string())?;
        if let Some(existing) = existing {
            let original: Receipt = serde_json::from_str(&existing).map_err(|error| error.to_string())?;
            if original.target != receipt.target || original.path != receipt.path {
                return Err("不能更改目录创建回执的原主机或路径".into());
            }
            if (matches!(original.outcome, Outcome::Created | Outcome::Failed) && original.outcome != receipt.outcome)
                || (original.outcome != Outcome::Pending && receipt.outcome == Outcome::Pending) {
                return Err("目录创建已有最终结果，请刷新原回执".into());
            }
        } else {
            if receipt.outcome != Outcome::Pending { return Err("新目录创建回执必须先保存待处理状态".into()); }
            let entries = {
                let mut statement = tx.prepare("SELECT data FROM remote_directory_receipts ORDER BY rowid").map_err(|error| error.to_string())?;
                let rows = statement.query_map([], |row| row.get::<_, String>(0)).map_err(|error| error.to_string())?;
                rows.map(|row| serde_json::from_str::<Receipt>(&row.map_err(|error| error.to_string())?)
                    .map_err(|error| error.to_string())).collect::<Result<Vec<_>, _>>()?
            };
            if entries.iter().any(|item| item.target.id == receipt.target.id
                && item.target.updated_at == receipt.target.updated_at && item.path == receipt.path && unresolved(item)) {
                return Err("请先核查原路径的目录创建结果".into());
            }
            if entries.len() >= 32 {
                let resolved = entries.iter().find(|item| !unresolved(item)).ok_or("待核查的目录创建结果过多")?;
                tx.execute("DELETE FROM remote_directory_receipts WHERE id = ?1", [&resolved.id]).map_err(|error| error.to_string())?;
            }
        }
        tx.execute("INSERT INTO remote_directory_receipts (id, data) VALUES (?1, ?2) ON CONFLICT(id) DO UPDATE SET data = excluded.data", params![receipt.id, data])
            .map_err(|error| error.to_string())?;
        tx.commit().map_err(|error| error.to_string())
    })
}

