//! Durable launch metadata only. Credentials, environment and terminal output
//! never enter the checkpoint. Native conversation identity is adapter-owned.
use crate::history::SessionIdentity;
use crate::{adapters::{LaunchMode, Registry}, database::Database, launch::{self, LaunchPlan, TerminalId}};
use serde::{Deserialize, Serialize};
use std::{collections::{HashMap, HashSet}, path::Path, sync::{Mutex, atomic::{AtomicU64, AtomicUsize, Ordering}}, time::{SystemTime, UNIX_EPOCH}};

const PREFIX: &str = "workbench_session_v1:";
/// A local conversation's waiting prompts, kept apart from its record so the
/// restore list never reads their attachments.
const QUEUE_PREFIX: &str = "workbench_queue_v1:";
/// Persisted 2–4 pane desktop workbench grid layout (R10).
const GRID_LAYOUT_KEY: &str = "workbench_grid_layout_v1";

/// Saved 2–4 pane grid layout record stored alongside workbench restore state (R10).
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SavedGridLayout {
    /// One of `"1"`, `"2h"`, `"2v"`, `"3c"`, `"3m"`, `"4g"`, `"4c"`.
    pub topology: String,
    /// Ordered session IDs placed in grid slots (bounded to 4 unique non-empty IDs).
    #[serde(default)]
    pub panes: Vec<String>,
    /// Split ratio for 2-pane horizontal/vertical layouts (clamped to 0.2..=0.8).
    #[serde(default = "default_grid_ratio")]
    pub ratio: f64,
}

fn default_grid_ratio() -> f64 {
    0.5
}

impl SavedGridLayout {
    pub fn normalized(self) -> Self {
        let topology = match self.topology.as_str() {
            "1" | "2h" | "2v" | "3c" | "3m" | "4g" | "4c" => self.topology,
            _ => "1".to_owned(),
        };
        let mut panes = Vec::with_capacity(4);
        for id in self.panes {
            let trimmed = id.trim();
            if !trimmed.is_empty() && !panes.iter().any(|existing| existing == trimmed) {
                panes.push(trimmed.to_owned());
                if panes.len() >= 4 {
                    break;
                }
            }
        }
        let ratio = if self.ratio.is_finite() {
            self.ratio.clamp(0.2, 0.8)
        } else {
            0.5
        };
        Self { topology, panes, ratio }
    }
}
/// Bounds how many CLI/account contexts discover and start at the same time.
const MAX_PARALLEL_CONTEXTS: usize = 4;
static RESTORING: Mutex<()> = Mutex::new(());
/// One CLI, account context and interaction, and the native conversation a tab
/// claims in it. The interaction belongs to the key because a terminal tab and a
/// conversation tab of the same CLI and account take different restore paths and
/// must never share one worker's context.
type ContextKey = (String, Option<String>, Option<String>, crate::launch::InteractionMode);
type ClaimKey = (ContextKey, String);
static RESTORE_SEQUENCE: AtomicU64 = AtomicU64::new(1);

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedSession {
    pub id: String,
    pub tool_id: String,
    pub project_id: Option<String>,
    pub directory: String,
    pub mode: LaunchMode,
    /// How the tab talked to its CLI. A record written before this field
    /// existed reads as a terminal, which is what it was.
    #[serde(default)]
    pub interaction: crate::launch::InteractionMode,
    pub started_at: u64,
    pub stopped_at: Option<u64>,
    pub native_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ssh_owner: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub program_resume_cleared: bool,
    pub account_id: Option<String>,
    pub context_id: Option<String>,
    /// Protocol preference this conversation negotiated. A record written
    /// before this field existed reads as v1 only, which is what it used.
    #[serde(default)]
    pub protocol: crate::acp::ProtocolPreference,
    /// The conversation's session environment. A record written before these
    /// fields existed restores with one directory, no system prompt and no MCP
    /// servers, exactly as it started.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub additional_directories: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub system_prompt: Option<crate::acp::SystemPromptSpec>,
    /// MCP servers by identity and transport only. Environment values and
    /// request headers are never written here: they would reach SQLite, the
    /// restore list and any export in clear text. A server that carried them is
    /// marked so a restore says the values must be entered again.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub mcp_servers: Vec<SavedMcpServer>,
    /// Non-secret library environment variable group IDs applied to this session.
    /// Plaintext values and inline overrides are NEVER persisted here; secrets are
    /// re-resolved from `CredentialStore` at restore time.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub env_group_ids: Vec<String>,
    /// Team ownership metadata (R1). Regular workbench restore skips team
    /// sessions so they never become orphaned standalone tabs after restart;
    /// `team_recover` takes over recovery with fresh ephemeral IPC credentials.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub team_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub team_member_id: Option<String>,
}

/// One MCP server as a restore record keeps it: the parts that are not secret.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedMcpServer {
    pub name: String,
    pub transport: crate::acp::McpTransportKind,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub command: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub args: Vec<String>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub url: String,
    /// The server carried environment values or headers. They are not stored;
    /// the user has to enter them again after a restore.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub credentials_omitted: bool,
}

impl SavedMcpServer {
    fn from_spec(spec: &crate::acp::McpServerSpec) -> Self {
        Self {
            name: spec.name.clone(),
            transport: spec.transport,
            command: spec.command.clone(),
            args: spec.args.clone(),
            url: spec.url.clone(),
            credentials_omitted: spec.has_credentials(),
        }
    }

    pub(crate) fn to_spec(&self) -> crate::acp::McpServerSpec {
        crate::acp::McpServerSpec {
            name: self.name.clone(),
            transport: self.transport,
            command: self.command.clone(),
            args: self.args.clone(),
            environment: Default::default(),
            url: self.url.clone(),
            headers: Default::default(),
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreCandidate {
    pub native_id: String,
    pub title: String,
    pub started_at: Option<i64>,
    pub updated_at: Option<i64>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreFailure { pub session: SavedSession, pub detail: String, pub candidates: Vec<RestoreCandidate> }
#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreReport {
    pub restored: HashMap<String, String>,
    pub failures: Vec<RestoreFailure>,
}

fn now() -> u64 { SystemTime::now().duration_since(UNIX_EPOCH).map(|time| time.as_millis() as u64).unwrap_or(0) }

pub fn from_plan(plan: &LaunchPlan) -> Option<SavedSession> {
    if plan.terminal != TerminalId::Workbench || (plan.interaction != crate::launch::InteractionMode::Acp && crate::acp::remote_project(plan.project_id.as_deref())) { return None; }
    let additional_directories = plan.session_environment.additional_directories.clone();
    let team_id = plan
        .environment
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(crate::team::ENV_TEAM_ID))
        .map(|(_, v)| v.clone())
        .filter(|v| !v.trim().is_empty());
    let team_member_id = plan
        .environment
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(crate::team::ENV_TEAM_MEMBER_ID))
        .map(|(_, v)| v.clone())
        .filter(|v| !v.trim().is_empty());
    Some(SavedSession {
        id: String::new(), tool_id: plan.tool_id.clone(), project_id: plan.project_id.clone(),
        directory: plan.directory.display().to_string(), mode: plan.mode, interaction: plan.interaction,
        started_at: now(), stopped_at: None,
        native_id: plan.resume_native_id.clone(),
        ssh_owner: plan.remote_session_id.clone(), program_resume_cleared: false,
        account_id: plan.account_context.as_ref().map(|(id, _)| id.clone()),
        context_id: plan.account_context.as_ref().map(|(_, context)| context.id.clone()),
        protocol: plan.protocol,
        additional_directories,
        system_prompt: plan.session_environment.system_prompt.clone(),
        mcp_servers: plan
            .session_environment
            .mcp_servers
            .iter()
            .filter(|spec| !crate::team::is_ephemeral_team_mcp(spec))
            .map(SavedMcpServer::from_spec)
            .collect(),
        env_group_ids: plan.env_group_ids.clone(),
        team_id,
        team_member_id,
    })
}

/// Read one saved workbench restore record by session ID, if present.
pub fn get(db: &Database, id: &str) -> Result<Option<SavedSession>, String> {
    use rusqlite::OptionalExtension;
    let key = format!("{PREFIX}{id}");
    db.with_read_connection(|conn| {
        let text: Option<String> = conn
            .query_row("SELECT value FROM app_settings WHERE key=?1", [&key], |row| row.get(0))
            .optional()
            .map_err(|error| error.to_string())?;
        text.map(|raw| read_record(&raw).map(|(session, _)| session)).transpose()
    })
}

/// List saved restore records belonging to ordinary (non-team) workbench tabs.
/// Team-owned sessions are managed exclusively by `team_recover` so regular
/// startup restore never surfaces orphaned standalone tabs.
pub fn list_non_team(db: &Database) -> Result<Vec<SavedSession>, String> {
    Ok(list(db)?
        .into_iter()
        .filter(|session| session.team_id.is_none())
        .collect())
}

/// Migrate queued prompts, draft attachments, workspace context, and mobile uploads
/// from a recovered team member's previous session record to its newly bound session,
/// then forget the stale record.
pub fn migrate_team_session_state(
    db: &Database,
    old_session_id: &str,
    new_session_id: &str,
    tool_id: &str,
    native_id: Option<&str>,
) -> Result<(), String> {
    if old_session_id.trim().is_empty() || old_session_id == new_session_id {
        return Ok(());
    }
    if let Some(queue) = load_queue(db, old_session_id)? {
        if !queue.items.is_empty() {
            crate::acp::restore_queue(new_session_id, queue.clone());
            let _ = save_queue(db, new_session_id, &queue);
        }
    }
    let _ = crate::workspaces::restore_session_context(db, old_session_id, new_session_id);
    let _ = crate::acp::drafts::copy_if_absent(db, old_session_id, new_session_id);
    let owner = crate::mobile_remote::attachments::Owner {
        session_id: new_session_id.to_owned(),
        tool_id: tool_id.to_owned(),
        native_id: native_id.map(ToOwned::to_owned),
    };
    crate::mobile_remote::attachments::session_restored(old_session_id, &owner);
    let _ = forget(db, old_session_id);
    Ok(())
}

pub fn save(db: &Database, session: &SavedSession) -> Result<(), String> {
    let text = serde_json::to_string(session).map_err(|error| error.to_string())?;
    let baseline = serde_json::to_string(&crate::session_baseline::get(&session.id).as_deref()).map_err(|error| error.to_string())?;
    db.with_connection(|conn| {
        let tx = conn.transaction().map_err(|error| error.to_string())?;
        let key = format!("{PREFIX}{}", session.id);
        tx.execute("INSERT INTO app_settings(key,value) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            rusqlite::params![key, text]).map_err(|error| error.to_string())?;
        // Never replace the original start point on later checkpoint updates.
        tx.execute("INSERT INTO workbench_baselines(session_key,data) VALUES(?1,?2) ON CONFLICT(session_key) DO NOTHING",
            rusqlite::params![key, baseline]).map_err(|error| error.to_string())?;
        tx.commit().map_err(|error| error.to_string())
    })
}

fn saved_baseline(db: &Database, id: &str) -> Result<Option<crate::session_baseline::SessionBaseline>, String> {
    use rusqlite::OptionalExtension;
    db.with_read_connection(|conn| {
        let text: Option<String> = conn.query_row("SELECT data FROM workbench_baselines WHERE session_key=?1",
            [format!("{PREFIX}{id}")], |row| row.get(0)).optional().map_err(|error| error.to_string())?;
        text.map(|text| serde_json::from_str(&text).map_err(|_| "会话起点记录无法读取；原记录已保留".to_owned())).transpose().map(Option::flatten)
    })
}

pub fn forget(db: &Database, id: &str) -> Result<(), String> {
    db.with_connection(|conn| conn.execute("DELETE FROM app_settings WHERE key IN (?1, ?2, ?3)",
        [format!("{PREFIX}{id}"), format!("{QUEUE_PREFIX}{id}"), format!("{}{id}", crate::acp::drafts::KEY_PREFIX)]).map(|_| ()).map_err(|error| error.to_string()))?;
    // Files a phone uploaded for this conversation have their retention left.
    // A restore moves them to the new tab before it forgets the old one.
    crate::mobile_remote::attachments::session_closed(id);
    Ok(())
}

/// The uploaded files the stored queues carry: a conversation that is not
/// restored yet still needs them.
pub(crate) fn queued_upload_ids(db: &Database) -> Result<HashSet<String>, String> {
    db.with_read_connection(|conn| {
        let mut statement = conn.prepare("SELECT value FROM app_settings WHERE substr(key,1,?1)=?2").map_err(|error| error.to_string())?;
        let rows = statement.query_map(rusqlite::params![QUEUE_PREFIX.len() as i64, QUEUE_PREFIX], |row| row.get::<_, String>(0)).map_err(|error| error.to_string())?;
        let mut ids = HashSet::new();
        for text in rows {
            let text = text.map_err(|error| error.to_string())?;
            // An unreadable queue is not restored either (`load_queue`).
            if let Ok(state) = serde_json::from_str::<crate::acp::queue::QueueState>(&text) {
                ids.extend(state.upload_ids().map(str::to_owned));
            }
        }
        Ok(ids)
    })
}

/// Keep a local conversation's waiting prompts; an empty queue leaves nothing.
/// Only a conversation that still has a restore record keeps one.
pub fn save_queue(db: &Database, id: &str, state: &crate::acp::queue::QueueState) -> Result<(), String> {
    let key = format!("{QUEUE_PREFIX}{id}");
    if state.items.is_empty() {
        return db.with_connection(|conn| conn.execute("DELETE FROM app_settings WHERE key=?1", [key]).map(|_| ()).map_err(|error| error.to_string()));
    }
    let text = serde_json::to_string(state).map_err(|error| error.to_string())?;
    db.with_connection(|conn| conn.execute(
        "INSERT INTO app_settings(key,value) SELECT ?1, ?2 WHERE EXISTS (SELECT 1 FROM app_settings WHERE key=?3) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        rusqlite::params![key, text, format!("{PREFIX}{id}")]).map(|_| ()).map_err(|error| error.to_string()))
}

pub fn load_queue(db: &Database, id: &str) -> Result<Option<crate::acp::queue::QueueState>, String> {
    use rusqlite::OptionalExtension;
    let text: Option<String> = db.with_read_connection(|conn| conn.query_row("SELECT value FROM app_settings WHERE key=?1",
        [format!("{QUEUE_PREFIX}{id}")], |row| row.get(0)).optional().map_err(|error| error.to_string()))?;
    Ok(text.and_then(|text| serde_json::from_str(&text).ok()))
}

/// Persist the desktop workbench 2–4 pane grid layout in `app_settings` (R10).
pub fn save_grid_layout(db: &Database, layout: &SavedGridLayout) -> Result<(), String> {
    let clean = layout.clone().normalized();
    if clean.topology == "1" && clean.panes.is_empty() {
        return db.with_connection(|conn| {
            conn.execute("DELETE FROM app_settings WHERE key=?1", [GRID_LAYOUT_KEY])
                .map(|_| ())
                .map_err(|error| error.to_string())
        });
    }
    let text = serde_json::to_string(&clean).map_err(|error| error.to_string())?;
    db.with_connection(|conn| {
        conn.execute(
            "INSERT INTO app_settings(key,value) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            rusqlite::params![GRID_LAYOUT_KEY, text],
        )
        .map(|_| ())
        .map_err(|error| error.to_string())
    })
}

/// Read the persisted desktop workbench grid layout, or `None` when none is saved.
pub fn load_grid_layout(db: &Database) -> Result<Option<SavedGridLayout>, String> {
    use rusqlite::OptionalExtension;
    let text: Option<String> = db.with_read_connection(|conn| {
        conn.query_row("SELECT value FROM app_settings WHERE key=?1", [GRID_LAYOUT_KEY], |row| row.get(0))
            .optional()
            .map_err(|error| error.to_string())
    })?;
    Ok(text.and_then(|raw| serde_json::from_str::<SavedGridLayout>(&raw).ok()).map(SavedGridLayout::normalized))
}

/// Remap persisted grid pane session IDs after a workbench restore produces new live IDs.
pub fn remap_grid_layout(db: &Database, restored: &HashMap<String, String>) -> Result<Option<SavedGridLayout>, String> {
    if restored.is_empty() {
        return load_grid_layout(db);
    }
    let Some(mut layout) = load_grid_layout(db)? else {
        return Ok(None);
    };
    let mut changed = false;
    for pane in &mut layout.panes {
        if let Some(new_id) = restored.get(pane.as_str()) {
            if new_id != pane {
                *pane = new_id.clone();
                changed = true;
            }
        }
    }
    if changed {
        let normalized = layout.normalized();
        save_grid_layout(db, &normalized)?;
        return Ok(Some(normalized));
    }
    Ok(Some(layout))
}

/// The user closed a conversation tab: end the agent and drop its restore
/// record once the end is confirmed. A failed SSH call keeps the recovery key.
pub fn close_conversation(db: &Database, id: &str) -> Result<(), String> {
    // Known only while the conversation is live, and needed when its history
    // entry is deleted later.
    crate::mobile_remote::attachments::note_native(id, crate::acp::native_session_id(id).as_deref());
    crate::acp::close(id)?;
    forget(db, id)
}

/// Log a conversation in, then record the native session it now has: a
/// conversation that started by waiting for a login was saved without one, and
/// a restart could not bring it back otherwise.
pub fn authenticate_conversation(db: &Database, id: &str, method_id: &str) -> Result<(), String> {
    crate::acp::authenticate(id, method_id)?;
    if let Some(native) = crate::acp::native_session_id(id) {
        record_native_id(db, id, &native)?;
        crate::acp::retain_ssh_owner(id)?;
    }
    Ok(())
}

/// Point an existing restore record at the native session the tab now holds.
/// Only an existing record is updated: a tab closed meanwhile stays forgotten.
pub fn record_native_id(db: &Database, id: &str, native: &str) -> Result<(), String> {
    update_saved(db, id, |saved| saved.native_id = Some(native.to_owned()))?;
    crate::team::on_session_native_id_ready_with_db(db, id, native, None, None, None);
    Ok(())
}

/// Keep the auto-approval a conversation switched to while running (ADR-9),
/// so a restore continues with it. Only an existing record is updated.
pub fn record_mode(db: &Database, id: &str, mode: LaunchMode) -> Result<(), String> {
    update_saved(db, id, |saved| saved.mode = mode)
}

pub(crate) fn record_program_resume(db: &Database, id: &str, hint: &crate::terminal_program_resume::Hint) -> Result<(), String> {
    use crate::terminal_program_resume::Hint;
    let native_id = match hint {
        Hint::Native(native) => Some(native.clone()),
        Hint::Clear => None,
    };
    update_saved(db, id, |saved| match hint {
        Hint::Native(id) => {
            saved.native_id = Some(id.clone());
            saved.program_resume_cleared = false;
        }
        Hint::Clear => saved.program_resume_cleared = true,
    })?;
    if let Some(native) = native_id {
        crate::team::on_session_native_id_ready_with_db(db, id, &native, None, None, Some("terminal"));
    }
    Ok(())
}

fn update_saved(db: &Database, id: &str, update: impl FnOnce(&mut SavedSession)) -> Result<(), String> {
    use rusqlite::OptionalExtension;
    let key = format!("{PREFIX}{id}");
    db.with_connection(|conn| {
        let tx = conn.transaction().map_err(|error| error.to_string())?;
        let current: Option<String> = tx.query_row("SELECT value FROM app_settings WHERE key=?1",
            [&key], |row| row.get(0)).optional().map_err(|error| error.to_string())?;
        if let Some(current) = current {
            let mut saved = serde_json::from_str(&current).map_err(|error| error.to_string())?;
            update(&mut saved);
            let text = serde_json::to_string(&saved).map_err(|error| error.to_string())?;
            if text != current {
                tx.execute("UPDATE app_settings SET value=?1 WHERE key=?2", rusqlite::params![text, key])
                    .map_err(|error| error.to_string())?;
            }
        }
        tx.commit().map_err(|error| error.to_string())
    })
}

pub fn list(db: &Database) -> Result<Vec<SavedSession>, String> {
    db.with_connection(|conn| {
        let mut statement = conn.prepare("SELECT value FROM app_settings WHERE substr(key,1,?1)=?2 ORDER BY key").map_err(|error| error.to_string())?;
        let rows = statement.query_map(rusqlite::params![PREFIX.len() as i64, PREFIX], |row| row.get::<_, String>(0)).map_err(|error| error.to_string())?;
        let mut sessions = Vec::new();
        for text in rows {
            let text = text.map_err(|error| error.to_string())?;
            let (session, scrubbed) = read_record(&text)?;
            if let Some(scrubbed) = scrubbed {
                // A record written while MCP values were still stored loses them
                // here, so they never reach the view or an export again.
                conn.execute("UPDATE app_settings SET value=?1 WHERE key=?2",
                    rusqlite::params![scrubbed, format!("{PREFIX}{}", session.id)])
                    .map_err(|error| error.to_string())?;
            }
            sessions.push(session);
        }
        sessions.retain(|session: &SavedSession| !session.program_resume_cleared);
        sessions.sort_by_key(|session| session.started_at);
        Ok(sessions)
    })
}

/// Read one stored record. A record written while MCP values were still kept
/// loses them here — only the server's identity, transport and the fact that a
/// value is missing stay — so SQLite, the restore list and an export never hold
/// a credential again. The second value is the text to write back when the
/// record changed.
fn read_record(text: &str) -> Result<(SavedSession, Option<String>), String> {
    let unreadable = || "工作台恢复记录无法读取；原记录已保留".to_owned();
    let mut value: serde_json::Value = serde_json::from_str(text).map_err(|_| unreadable())?;
    let mut changed = false;
    if let Some(servers) = value.get_mut("mcpServers").and_then(|servers| servers.as_array_mut()) {
        for server in servers {
            let Some(object) = server.as_object_mut() else { continue };
            let mut omitted = false;
            for key in ["environment", "headers"] {
                match object.get(key) {
                    Some(serde_json::Value::Object(values)) if !values.is_empty() => {
                        omitted = true;
                        object.remove(key);
                    }
                    Some(_) => {
                        object.remove(key);
                        changed = true;
                    }
                    None => {}
                }
            }
            if omitted {
                object.insert("credentialsOmitted".into(), serde_json::Value::Bool(true));
                changed = true;
            }
        }
    }
    let session: SavedSession = serde_json::from_value(value).map_err(|_| unreadable())?;
    let scrubbed = if changed {
        Some(serde_json::to_string(&session).map_err(|error| error.to_string())?)
    } else {
        None
    };
    Ok((session, scrubbed))
}

/// Save the stop boundary before update/relaunch tears down
/// processes. Explicitly ended tabs are removed by close_workbench_session.
pub fn checkpoint(db: &Database) -> Result<(), String> {
    // Terminal tabs and conversation tabs are both open tabs: each one gets
    // its stop boundary, whichever host owns it.
    let mut live: HashSet<String> = crate::session_host::list().into_iter().map(|session| session.id).collect();
    live.extend(crate::acp::list_ids());
    for saved in list(db)? {
        if live.contains(&saved.id) {
            // A conversation records the native session it holds now: one that
            // waited for a login, or any later change, still restores.
            let native = (saved.interaction == crate::launch::InteractionMode::Acp)
                .then(|| crate::acp::native_session_id(&saved.id)).flatten();
            // Keep the launch directory: native history records that directory,
            // while OSC 7 may have moved the live terminal elsewhere since then.
            update_saved(db, &saved.id, |current| {
                current.stopped_at = Some(now());
                if native.is_some() { current.native_id = native; }
            })?;
        }
    }
    crate::team::checkpoint_live_members(db);
    Ok(())
}

fn same_directory(a: &str, b: &str) -> bool {
    let normalize = |value: &str| {
        let value = value.strip_prefix("\\\\?\\").unwrap_or(value).replace('\\', "/");
        let value = value.trim_end_matches('/');
        if cfg!(windows) { value.to_lowercase() } else { value.to_owned() }
    };
    normalize(a) == normalize(b)
}

fn candidate(saved: &SavedSession, parsed: &SessionIdentity, until: u64) -> bool {
    if parsed.native_id.is_none() || !parsed.cwd.as_deref().is_some_and(|cwd| same_directory(cwd, &saved.directory)) { return false; }
    if let Some(id) = &saved.native_id { return parsed.native_id.as_ref() == Some(id); }
    parsed.started_at.is_some_and(|at| at >= saved.started_at.saturating_sub(2000) as i64 && at <= until as i64)
}

fn matching_until(session: &SavedSession, sessions: &[SavedSession], now: u64) -> u64 {
    // A later launch in the same directory starts a separate candidate window.
    // Preserve the timestamp precision margin on both sides; launches inside
    // that margin remain ambiguous rather than attaching to the wrong thread.
    sessions.iter().filter(|other| other.started_at > session.started_at
        && other.tool_id == session.tool_id && other.context_id == session.context_id
        && same_directory(&other.directory, &session.directory))
        .map(|other| other.started_at.saturating_sub(2001))
        .min().unwrap_or(now).min(session.stopped_at.unwrap_or(now))
}

/// Time-window matching for a tab without a native id. Conversations already
/// named by another tab belong to that tab and are never ambiguous here.
fn matches(session: &SavedSession, parsed: &SessionIdentity, saved: &[SavedSession], known: &[SavedSession], now: u64) -> bool {
    if session.native_id.is_none() && parsed.native_id.is_some() && known.iter().any(|other| other.id != session.id
        && other.tool_id == session.tool_id && other.context_id == session.context_id && other.native_id == parsed.native_id) {
        return false;
    }
    candidate(session, parsed, matching_until(session, saved, now))
}

fn choose_candidate<'a>(session_id: &str, candidates: &'a [&SessionIdentity], selection: Option<(&str, &str)>) -> Result<&'a SessionIdentity, String> {
    if let Some((_, native_id)) = selection.filter(|(id, _)| *id == session_id) {
        return candidates.iter().copied().find(|parsed| parsed.native_id.as_deref() == Some(native_id))
            .ok_or_else(|| "所选会话已不在此终端的可恢复范围内，请重新选择".into());
    }
    match candidates {
        [] => Err("尚未找到原生会话记录；可重试恢复，或从新会话启动".into()),
        [parsed] => Ok(*parsed),
        _ => Err("发现多条可能的会话，请选择要恢复的原会话".into()),
    }
}

fn restore_candidate(parsed: &SessionIdentity) -> RestoreCandidate {
    RestoreCandidate {
        native_id: parsed.native_id.clone().unwrap_or_default(), title: parsed.title.clone(),
        started_at: parsed.started_at, updated_at: parsed.updated_at,
    }
}

/// Per-item recovery progress. The whole-batch report stays the compatibility
/// contract; these events let a view show each saved tab the moment it is real.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RestoreStage { Discovering, Starting, Restored, Failed }

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreEvent {
    /// Identifies one automatic or manual restore call.
    pub restore_id: String,
    /// The saved tab this item replaces.
    pub saved_session_id: String,
    pub stage: RestoreStage,
    pub detail: Option<String>,
    pub candidates: Vec<RestoreCandidate>,
    /// The live terminal session, published once the restore succeeded.
    pub session: Option<crate::session_host::SessionSnapshot>,
    /// The live conversation, published once an ACP record is restored. A
    /// conversation is not a PTY session, so it carries its own snapshot
    /// instead of being reported as a missing terminal.
    pub acp_session: Option<crate::acp::AcpSessionSnapshot>,
}

/// An event sink. Every worker reports through the same sink, so it must be
/// callable from several threads.
pub type RestoreReporter<'a> = &'a (dyn Fn(RestoreEvent) + Send + Sync);

enum ItemOutcome {
    Restored(String),
    Failed { detail: String, candidates: Vec<RestoreCandidate> },
}

struct RestoreScope<'a> {
    db: &'a Database,
    registry: &'a Registry,
    home: &'a Path,
    targets: &'a [SavedSession],
    all: &'a [SavedSession],
    live: &'a HashMap<String, crate::session_host::SessionSnapshot>,
    until: u64,
    claimed: &'a Mutex<HashSet<ClaimKey>>,
    restore_id: &'a str,
    reporter: RestoreReporter<'a>,
    selection: Option<(&'a str, Option<&'a str>)>,
}

fn progress(scope: &RestoreScope<'_>, session: &SavedSession, stage: RestoreStage, detail: Option<String>, candidates: Vec<RestoreCandidate>, id: Option<&str>) {
    (scope.reporter)(RestoreEvent {
        restore_id: scope.restore_id.to_owned(),
        saved_session_id: session.id.clone(),
        stage,
        detail,
        candidates,
        session: id.and_then(snapshot),
        acp_session: id.and_then(|id| crate::acp::snapshot(id).ok()),
    });
}

fn snapshot(id: &str) -> Option<crate::session_host::SessionSnapshot> {
    crate::session_host::list().into_iter().find(|session| session.id == id)
}

fn fail_group(scope: &RestoreScope<'_>, indices: &[usize], detail: &str) -> Vec<(usize, ItemOutcome)> {
    indices.iter().map(|&index| {
        let session = &scope.targets[index];
        progress(scope, session, RestoreStage::Failed, Some(detail.to_owned()), Vec::new(), None);
        (index, ItemOutcome::Failed { detail: detail.to_owned(), candidates: Vec::new() })
    }).collect()
}

pub fn restore(db: &Database, registry: &Registry, home: &Path) -> Result<RestoreReport, String> {
    restore_with(db, registry, home, &|_| {})
}

pub fn restore_with(db: &Database, registry: &Registry, home: &Path, reporter: RestoreReporter<'_>) -> Result<RestoreReport, String> {
    restore_inner(db, registry, home, None, reporter)
}

pub fn restore_selected(db: &Database, registry: &Registry, home: &Path, session_id: &str, native_id: Option<&str>) -> Result<RestoreReport, String> {
    restore_selected_with(db, registry, home, session_id, native_id, &|_| {})
}

pub fn restore_selected_with(db: &Database, registry: &Registry, home: &Path, session_id: &str, native_id: Option<&str>, reporter: RestoreReporter<'_>) -> Result<RestoreReport, String> {
    restore_inner(db, registry, home, Some((session_id, native_id)), reporter)
}

fn restore_inner(db: &Database, registry: &Registry, home: &Path, selection: Option<(&str, Option<&str>)>, reporter: RestoreReporter<'_>) -> Result<RestoreReport, String> {
    let _guard = RESTORING.lock().map_err(|_| "工作台恢复正在结束，请重试")?;
    let live: HashMap<_, _> = crate::session_host::list().into_iter().map(|session| (session.id.clone(), session)).collect();
    let all = list(db)?;
    // Automatic startup restoration skips every existing tab AND every team-owned
    // session (which belongs to `team_recover` so it never becomes an orphaned tab).
    // An explicit reconnect may replace an exited local tab, never a running transport.
    let saved: Vec<_> = all
        .iter()
        .filter(|session| session.team_id.is_none())
        .filter(|session| !crate::acp::is_live(&session.id))
        .filter(|session| !live.contains_key(&session.id)
            || (selection.is_some_and(|(id, _)| id == session.id)
                && live.get(&session.id).is_some_and(|item| !item.running && !item.project_id.as_deref().is_some_and(|id| id.starts_with("remote:")))))
        .cloned().collect();
    if selection.is_some_and(|(id, _)| !saved.iter().any(|session| session.id == id)) {
        return Err("恢复记录不存在或已处理".into());
    }
    let targets: Vec<_> = saved.into_iter().filter(|session| selection.is_none_or(|(id, _)| id == session.id)).collect();
    let restore_id = format!("restore-{}", RESTORE_SEQUENCE.fetch_add(1, Ordering::Relaxed));
    let until = now();
    // One worker per CLI and account context: discovery and launching of a slow
    // context delay only that context's own tabs, and each worker enters that
    // account's thread-local guard on its own thread.
    let groups = group_targets(&targets);
    let claimed = Mutex::new(HashSet::new());
    let scope = RestoreScope {
        db, registry, home, targets: &targets, all: &all, live: &live, until,
        claimed: &claimed, restore_id: &restore_id, reporter, selection,
    };
    let mut outcomes: Vec<Option<ItemOutcome>> = targets.iter().map(|_| None).collect();
    // Bounded concurrency over a shared queue: a worker that finishes its
    // context takes the next one immediately, so a slow context never holds
    // back a context that has not started yet.
    let next = AtomicUsize::new(0);
    let workers = groups.len().min(MAX_PARALLEL_CONTEXTS);
    std::thread::scope(|threads| {
        let handles: Vec<_> = (0..workers)
            .map(|_| threads.spawn(|| {
                let mut done = Vec::new();
                loop {
                    let index = next.fetch_add(1, Ordering::Relaxed);
                    let Some((_, indices)) = groups.get(index) else { break };
                    done.extend(restore_context(&scope, indices));
                }
                done
            }))
            .collect();
        for handle in handles {
            for (index, outcome) in handle.join().unwrap_or_default() {
                outcomes[index] = Some(outcome);
            }
        }
    });
    for (_, indices) in &groups {
        for &index in indices.iter() {
            outcomes[index].get_or_insert_with(|| ItemOutcome::Failed {
                detail: "恢复工作线程中断，请重试".into(), candidates: Vec::new(),
            });
        }
    }
    let mut report = RestoreReport::default();
    for (index, session) in targets.iter().enumerate() {
        match outcomes[index].take() {
            Some(ItemOutcome::Restored(id)) => { report.restored.insert(session.id.clone(), id); }
            Some(ItemOutcome::Failed { detail, candidates }) => report.failures.push(RestoreFailure { session: session.clone(), detail, candidates }),
            None => report.failures.push(RestoreFailure { session: session.clone(), detail: "恢复中断，请重试".into(), candidates: Vec::new() }),
        }
    }
    Ok(report)
}

/// Group saved tabs into units of work. A worker enters one CLI and account
/// context once, so the key is exactly what the restore path depends on: the
/// CLI, the account context and how the tab talked to it. A terminal tab and a
/// conversation tab of the same CLI and account therefore start on their own
/// workers and take their own path.
fn group_targets(targets: &[SavedSession]) -> Vec<(ContextKey, Vec<usize>)> {
    let mut groups: Vec<(ContextKey, Vec<usize>)> = Vec::new();
    for (index, session) in targets.iter().enumerate() {
        let key = (
            session.tool_id.clone(),
            session.account_id.clone(),
            session.context_id.clone(),
            session.interaction,
        );
        match groups.iter_mut().find(|(existing, _)| existing == &key) {
            Some((_, items)) => items.push(index),
            None => groups.push((key, vec![index])),
        }
    }
    groups
}

/// One CLI/account context: discover its native identities once, then match and
/// start its saved tabs in order. Tabs of other contexts run on their own
/// worker, so one slow or failing item never blocks them.
fn restore_context(scope: &RestoreScope<'_>, indices: &[usize]) -> Vec<(usize, ItemOutcome)> {
    let session = &scope.targets[indices[0]];
    let Some(adapter) = scope.registry.get(&session.tool_id) else {
        return fail_group(scope, indices, "此 CLI 已不可用，恢复记录已保留");
    };
    // A conversation tab knows its own protocol session id, so it restores
    // through the agent instead of the CLI's history index.
    if scope.targets[indices[0]].interaction == crate::launch::InteractionMode::Acp {
        let context = match (&session.account_id, &session.context_id) {
            (Some(account), Some(context)) => {
                match crate::accounts::resolve_retained(scope.db, scope.home, account, &session.tool_id, context) {
                    Ok(context) => Some((account.clone(), context)),
                    Err(detail) => return fail_group(scope, indices, &detail),
                }
            }
            (None, None) => None,
            _ => return fail_group(scope, indices, "原账号上下文不完整，不能恢复到其他账号"),
        };
        return restore_conversation_items(scope, indices, context.as_ref());
    }
    if !adapter.history_supported() {
        return fail_group(scope, indices, "此 CLI 尚不支持精确恢复；请从新会话重新启动");
    }
    let context = match (&session.account_id, &session.context_id) {
        (Some(account), Some(context)) => {
            match crate::accounts::resolve_retained(scope.db, scope.home, account, &session.tool_id, context) {
                Ok(context) => Some((account.clone(), context)),
                Err(detail) => return fail_group(scope, indices, &detail),
            }
        }
        (None, None) => None,
        _ => return fail_group(scope, indices, "原账号上下文不完整，不能恢复到其他账号"),
    };
    restore_items(scope, indices, adapter, context.as_ref())
}

/// Discovery and launching for one resolved context. The account context is
/// thread-local and it selects the native history root, so this worker thread
/// enters it before discovery. The same guard then covers the launches below.
fn restore_items(
    scope: &RestoreScope<'_>,
    indices: &[usize],
    adapter: &dyn crate::adapters::CliAdapter,
    context: Option<&(String, crate::accounts::NativeContext)>,
) -> Vec<(usize, ItemOutcome)> {
    let RestoreScope { db, registry, home, targets, all, live, until, claimed, selection, .. } = *scope;
    let _context = crate::accounts::selection::enter(context.as_ref().map(|(_, context)| context.clone()));
    for &index in indices {
        progress(scope, &targets[index], RestoreStage::Discovering, None, Vec::new(), None);
    }
    let history = adapter.history_sources(home)
        .and_then(|sources| crate::history::restore_identities(db, adapter, &sources));
    let history = match history {
        Ok(history) => history,
        Err(detail) => return fail_group(scope, indices, &detail),
    };
    let explicit_native = selection.and_then(|(id, native)| native.map(|native| (id, native)));
    let mut outcomes = Vec::with_capacity(indices.len());
    for &index in indices {
        let session = &targets[index];
        let candidates: Vec<_> = history.iter().filter(|parsed| matches(session, parsed, all, all, until)).collect();
        let parsed = match choose_candidate(&session.id, &candidates, explicit_native) {
            Ok(parsed) => parsed,
            Err(detail) => {
                let choices: Vec<RestoreCandidate> = candidates.iter().map(|parsed| restore_candidate(parsed)).collect();
                progress(scope, session, RestoreStage::Failed, Some(detail.clone()), choices.clone(), None);
                outcomes.push((index, ItemOutcome::Failed { detail, candidates: choices }));
                continue;
            }
        };
        let Some(native) = parsed.native_id.clone() else {
            let detail = "原会话缺少恢复 ID".to_owned();
            progress(scope, session, RestoreStage::Failed, Some(detail.clone()), Vec::new(), None);
            outcomes.push((index, ItemOutcome::Failed { detail, candidates: Vec::new() }));
            continue;
        };
        // Automatic restoration never guesses which simultaneously opened tab owns a
        // conversation. An explicit user choice resolves only the selected saved tab.
        if explicit_native.is_none() && all.iter().filter(|other| other.tool_id == session.tool_id && other.context_id == session.context_id && matches(other, parsed, all, all, until)).count() != 1 {
            let detail = "多个终端对应同一条可能的会话；请明确选择后恢复".to_owned();
            let choices = vec![restore_candidate(parsed)];
            progress(scope, session, RestoreStage::Failed, Some(detail.clone()), choices.clone(), None);
            outcomes.push((index, ItemOutcome::Failed { detail, candidates: choices }));
            continue;
        }
        // Claims are shared by the workers, so two tabs can never resume one
        // conversation at the same time.
        let claim = (
            (session.tool_id.clone(), session.account_id.clone(), session.context_id.clone(), session.interaction),
            native.clone(),
        );
        let duplicate = !claimed.lock().unwrap_or_else(|error| error.into_inner()).insert(claim);
        if duplicate {
            let detail = "此会话已经恢复".to_owned();
            progress(scope, session, RestoreStage::Failed, Some(detail.clone()), Vec::new(), None);
            outcomes.push((index, ItemOutcome::Failed { detail, candidates: Vec::new() }));
            continue;
        }
        progress(scope, session, RestoreStage::Starting, None, Vec::new(), None);
        let attempt = (|| -> Result<String, String> {
            let env_selection = (!session.env_group_ids.is_empty()).then(|| {
                launch::LaunchEnvironmentSelection {
                    group_ids: session.env_group_ids.clone(),
                    inline_overrides: Vec::new(),
                }
            });
            let mut plan = launch::plan_history_context(db, registry, home, launch::LaunchRequest {
                tool_id: session.tool_id.clone(), project_id: session.project_id.clone(), session_id: Some(native),
                directory: None, initial_prompt: None, mode: session.mode, resume_latest: false, remote_intent: None, agent: None,
                // This worker matched a terminal record, so the launch stays a
                // terminal even when the stored preference is ACP.
                session_options: None, interaction: Some(session.interaction),
                environment: env_selection,
            }, Path::new(&session.directory), context.cloned()).map_err(|error| error.message)?;
            plan.terminal = TerminalId::Workbench;
            let baseline = saved_baseline(db, &session.id)?;
            let result = launch::spawn_with_baseline(db, plan, Some(baseline))?;
            let id = result.session_id.ok_or("未创建恢复终端")?;
            // The prompts that waited in the old tab wait again in the new one.
            if session.ssh_owner.is_none() {
                if let Some(queue) = load_queue(db, &session.id)? {
                    crate::acp::restore_queue(&id, queue);
                }
            }
            if let Err(error) = crate::workspaces::restore_session_context(db, &session.id, &id) {
                let _ = crate::session_host::close(&id);
                let _ = forget(db, &id);
                return Err(error);
            }
            let cleanup = if session.ssh_owner.is_some() {
                crate::acp::detach(&session.id);
                Ok(())
            } else if live.contains_key(&session.id) { crate::session_host::close(&session.id) } else { Ok(()) };
            if let Err(error) = cleanup.and_then(|()| forget(db, &session.id)) {
                let _ = crate::session_host::close(&id);
                let _ = forget(db, &id);
                return Err(error);
            }
            Ok(id)
        })();
        match attempt {
            Ok(id) => {
                progress(scope, session, RestoreStage::Restored, None, Vec::new(), Some(&id));
                outcomes.push((index, ItemOutcome::Restored(id)));
            }
            Err(detail) => {
                progress(scope, session, RestoreStage::Failed, Some(detail.clone()), Vec::new(), None);
                outcomes.push((index, ItemOutcome::Failed { detail, candidates: Vec::new() }));
            }
        }
    }
    outcomes
}

/// What a restored conversation may claim. Only a negotiated load or resume
/// continues the original conversation; anything else is a failure, and a new
/// session is opened only when the user explicitly asks for one.
fn conversation_resume_failure(resume: &str, _native: Option<&str>) -> Option<String> {
    match resume {
        // A replayed load and a resume without replay both continue the
        // original conversation.
        "loaded" | "resumed" => None,
        "auth_required" => Some(
            "该 agent 需要先登录才能恢复原会话；原记录已保留，登录后可重试".to_string(),
        ),
        // The old record stays with its environment; the user may retry later,
        // start a new conversation explicitly, or fall back to the terminal.
        "unsupported" => Some(
            "该 agent 不支持恢复原会话；原记录与环境已保留，如需新会话请明确新建，首条提示不会自动重发".to_string(),
        ),
        "failed" => Some(
            "agent 无法加载原会话；原记录与环境已保留，如需新会话请明确新建，首条提示不会自动重发".to_string(),
        ),
        _ => Some(
            "原会话未被恢复；原记录与环境已保留，如需新会话请明确新建，首条提示不会自动重发".to_string(),
        ),
    }
}

/// Restore conversation tabs. The agent's own negotiated load decides whether
/// the old conversation comes back; when it does not, the tab is reported as
/// failed and the first prompt is never resent automatically.
fn restore_conversation_items(
    scope: &RestoreScope<'_>,
    indices: &[usize],
    context: Option<&(String, crate::accounts::NativeContext)>,
) -> Vec<(usize, ItemOutcome)> {
    let RestoreScope { db, registry, home, targets, live, claimed, .. } = *scope;
    let _context = crate::accounts::selection::enter(context.map(|(_, context)| context.clone()));
    let mut outcomes = Vec::with_capacity(indices.len());
    for &index in indices {
        let session = &targets[index];
        let attempt = (|| -> Result<String, String> {
            let native = session
                .native_id
                .clone()
                .ok_or("原对话缺少会话编号，无法恢复")?;
            let claim = (
                (session.tool_id.clone(), session.account_id.clone(), session.context_id.clone(), session.interaction),
                session.ssh_owner.clone().unwrap_or_else(|| native.clone()),
            );
            if !claimed.lock().unwrap_or_else(|error| error.into_inner()).insert(claim) {
                return Err("此会话已经恢复".into());
            }
            progress(scope, session, RestoreStage::Starting, None, Vec::new(), None);
            let env_selection = (!session.env_group_ids.is_empty()).then(|| {
                launch::LaunchEnvironmentSelection {
                    group_ids: session.env_group_ids.clone(),
                    inline_overrides: Vec::new(),
                }
            });
            let mut plan = launch::plan_history_context(
                db,
                registry,
                home,
                launch::LaunchRequest {
                    tool_id: session.tool_id.clone(),
                    project_id: session.project_id.clone(),
                    session_id: None,
                    directory: None,
                    initial_prompt: None,
                    mode: session.mode,
                    resume_latest: false,
                    remote_intent: None,
                    agent: None,
                    session_options: None,
                    interaction: Some(crate::launch::InteractionMode::Acp),
                    environment: env_selection,
                },
                Path::new(&session.directory),
                context.cloned(),
            )
            .map_err(|error| error.message)?;
            // The conversation is identified by the protocol's own session id,
            // not by a CLI resume flag.
            if let Some(owner) = &session.ssh_owner {
                if plan.directory != Path::new(&session.directory) || plan.remote_target.is_none() {
                    return Err("原远程项目或工作目录已改变，无法重连".into());
                }
                plan.remote_session_id = Some(owner.clone());
            }
            plan.resume_native_id = Some(native);
            // The same version and the same environment it started with: a
            // restore resends the whole current set, and an entry the user
            // removed is gone.
            plan.protocol = session.protocol;
            plan.session_environment = crate::acp::SessionEnvironment {
                additional_directories: session.additional_directories.clone(),
                system_prompt: session.system_prompt.clone(),
                mcp_servers: session.mcp_servers.iter().map(SavedMcpServer::to_spec).collect(),
                initial_settings: Vec::new(),
            };
            let result = launch::spawn_with_baseline(db, plan, Some(saved_baseline(db, &session.id)?))?;
            let id = result.session_id.ok_or("未创建恢复会话")?;
            let discard_attempt = || {
                if session.ssh_owner.is_some() { crate::acp::detach(&id); }
                else { let _ = crate::acp::close(&id); }
            };
            // Starting the agent is not the restore. Only the load the agent
            // itself negotiated continues the old conversation; a fresh session
            // must not take over the old record and report success.
            let resume = match crate::acp::snapshot(&id) {
                // A session that waits for a login has continued nothing yet.
                Ok(snapshot) if snapshot.state == "auth_required" => ("auth_required", None),
                Ok(snapshot) => (snapshot.resume, snapshot.native_session_id),
                Err(error) => {
                    discard_attempt();
                    let _ = forget(db, &id);
                    return Err(format!("无法读取新会话的状态：{error}"));
                }
            };
            if let Some(detail) = conversation_resume_failure(resume.0, resume.1.as_deref()) {
                discard_attempt();
                let _ = forget(db, &id);
                return Err(detail);
            }
            // Values that were never stored cannot come back: say which server
            // needs them again instead of pretending the session is complete.
            let omitted: Vec<&str> =
                session.mcp_servers.iter().filter(|server| server.credentials_omitted).map(|server| server.name.as_str()).collect();
            if !omitted.is_empty() {
                crate::acp::host_notice(
                    &id,
                    "warning",
                    "mcp_credentials_omitted",
                    &format!("这些 MCP 服务的环境变量/请求头不会被保存，恢复后需要重新输入：{}", omitted.join("、")),
                );
            }
            if let Err(error) = crate::workspaces::restore_session_context(db, &session.id, &id) {
                discard_attempt();
                let _ = forget(db, &id);
                return Err(error);
            }
            if let Err(error) = crate::acp::drafts::copy_if_absent(db, &session.id, &id) {
                discard_attempt();
                let _ = forget(db, &id);
                return Err(error);
            }
            let owner = |session_id: &str| crate::mobile_remote::attachments::Owner {
                session_id: session_id.to_owned(),
                tool_id: session.tool_id.clone(),
                native_id: resume.1.clone(),
            };
            crate::mobile_remote::attachments::session_restored(&session.id, &owner(&id));
            let cleanup = if session.ssh_owner.is_some() {
                crate::acp::detach(&session.id);
                Ok(())
            } else if live.contains_key(&session.id) {
                crate::acp::close(&session.id)
            } else {
                Ok(())
            };
            if let Err(error) = cleanup.and_then(|()| forget(db, &session.id)) {
                discard_attempt();
                crate::mobile_remote::attachments::session_restored(&id, &owner(&session.id));
                let _ = forget(db, &id);
                return Err(error);
            }
            Ok(id)
        })();
        match attempt {
            Ok(id) => {
                progress(scope, session, RestoreStage::Restored, None, Vec::new(), Some(&id));
                outcomes.push((index, ItemOutcome::Restored(id)));
            }
            Err(detail) => {
                progress(scope, session, RestoreStage::Failed, Some(detail.clone()), Vec::new(), None);
                outcomes.push((index, ItemOutcome::Failed { detail, candidates: Vec::new() }));
            }
        }
    }
    outcomes
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checkpoint_metadata_round_trips_without_launch_secrets() {
        let temp = tempfile::tempdir().unwrap();
        let db = Database::open(&temp.path().join("restore.db")).unwrap();
        let session = SavedSession { id: "tab".into(), tool_id: "codex".into(), project_id: None, directory: "/work".into(), mode: LaunchMode::Normal, started_at: 10_000, stopped_at: Some(20_000), native_id: None, account_id: None, context_id: None,
        interaction: crate::launch::InteractionMode::Terminal,
        ssh_owner: None, program_resume_cleared: false,
        protocol: Default::default(),
        additional_directories: Vec::new(),
        system_prompt: None,
        mcp_servers: Vec::new(),
        env_group_ids: Vec::new(),
        team_id: None,
        team_member_id: None,
    };
        save(&db, &session).unwrap();
        assert_eq!(list(&db).unwrap()[0].id, "tab");
        forget(&db, "tab").unwrap();
        assert!(list(&db).unwrap().is_empty());
    }

    #[test]
    fn uploads_in_a_stored_queue_are_found_until_the_record_is_forgotten() {
        let temp = tempfile::tempdir().unwrap();
        let db = Database::open(&temp.path().join("restore.db")).unwrap();
        let session: SavedSession = serde_json::from_str(
            r#"{"id":"tab","toolId":"codex","projectId":null,"directory":"/work","mode":"normal","interaction":"acp","startedAt":1,"stoppedAt":null,"nativeId":"n1","accountId":null,"contextId":null}"#,
        )
        .unwrap();
        save(&db, &session).unwrap();
        let queue: crate::acp::queue::QueueState = serde_json::from_value(serde_json::json!({ "items": [{
            "id": "q1", "text": "看", "attachments": [
                { "type": "file", "path": "/work/plain.txt" },
                { "type": "file", "path": "/uploads/x/y.log", "upload": { "id": "stored-1", "name": "日志.log" } },
            ],
        }] }))
        .unwrap();
        save_queue(&db, "tab", &queue).unwrap();
        assert_eq!(load_queue(&db, "tab").unwrap(), Some(queue));
        assert_eq!(queued_upload_ids(&db).unwrap(), HashSet::from(["stored-1".to_owned()]));
        forget(&db, "tab").unwrap();
        assert!(queued_upload_ids(&db).unwrap().is_empty());
    }

    /// A record stored while MCP values were still written loses them on the
    /// first read: neither the listing nor SQLite keeps a credential afterwards.
    #[test]
    fn a_stored_record_with_mcp_values_is_scrubbed_on_read() {
        let temp = tempfile::tempdir().unwrap();
        let db = Database::open(&temp.path().join("restore.db")).unwrap();
        let raw = serde_json::json!({
            "id": "leaky", "toolId": "codex", "projectId": null, "directory": "/work",
            "mode": "normal", "interaction": "acp", "startedAt": 1, "stoppedAt": null,
            "nativeId": "native-1", "accountId": null, "contextId": null,
            "mcpServers": [{
                "name": "docs", "transport": "http", "url": "https://example.test/mcp",
                "headers": { "Authorization": "Bearer super-secret-token" },
                "environment": { "API_TOKEN": "super-secret-token" },
            }],
        });
        db.with_connection(|conn| {
            conn.execute(
                "INSERT INTO app_settings(key,value) VALUES(?1,?2)",
                rusqlite::params![format!("{PREFIX}leaky"), raw.to_string()],
            )
            .map(|_| ())
            .map_err(|error| error.to_string())
        })
        .unwrap();

        let records = list(&db).unwrap();
        assert_eq!(records.len(), 1);
        assert!(records[0].mcp_servers[0].credentials_omitted, "旧记录被标记为缺少凭据");
        let stored: String = db
            .with_read_connection(|conn| {
                conn.query_row("SELECT value FROM app_settings WHERE key=?1", [format!("{PREFIX}leaky")], |row| row.get(0))
                    .map_err(|error| error.to_string())
            })
            .unwrap();
        assert!(!stored.contains("super-secret-token"), "SQLite 不得保留 MCP 认证值：{stored}");
        assert!(!stored.contains("Authorization"), "{stored}");
        // A second read finds nothing left to scrub.
        assert_eq!(list(&db).unwrap().len(), 1);
        assert_eq!(list(&db).unwrap()[0].mcp_servers[0].name, "docs");
    }

    #[test]
    fn workbench_restore_persists_only_env_group_ids_without_secret_plaintext() {
        let temp = tempfile::tempdir().unwrap();
        let db = Database::open(&temp.path().join("restore-env.db")).unwrap();
        let plan = LaunchPlan {
            resume_native_id: Some("native-1".into()),
            interaction: crate::launch::InteractionMode::Terminal,
            acp: None,
            initial_prompt: None,
            initial_attachments: Vec::new(),
            account_version: None,
            account_context: None,
            tool_id: "codex".into(),
            project_id: None,
            mode: LaunchMode::Normal,
            executable: std::path::PathBuf::from("codex"),
            cli_args: Vec::new(),
            remote_spawn_cli_args: None,
            directory: temp.path().to_path_buf(),
            terminal: TerminalId::Workbench,
            session_markers: &[],
            credential: None,
            remote_session_id: None,
            remote_end_args: None,
            environment: Vec::new(),
            user_environment: vec![
                ("PLAIN_K".into(), "plain-v".into()),
                ("SECRET_K".into(), "never-persisted-secret".into()),
            ],
            user_environment_secret_keys: std::collections::BTreeSet::from(["SECRET_K".into()]),
            env_summary: crate::launch::LaunchEnvSummary::default(),
            env_group_ids: vec!["grp-a".into(), "grp-b".into()],
            protocol: crate::acp::ProtocolPreference::V1Only,
            session_environment: crate::acp::SessionEnvironment::default(),
            remote_target: None,
        };

        let mut saved = from_plan(&plan).expect("workbench plan creates restore record");
        saved.id = "tab-env".into();
        assert_eq!(saved.env_group_ids, vec!["grp-a", "grp-b"]);
        save(&db, &saved).unwrap();

        let stored: String = db
            .with_read_connection(|conn| {
                conn.query_row(
                    "SELECT value FROM app_settings WHERE key=?1",
                    [format!("{PREFIX}tab-env")],
                    |row| row.get(0),
                )
                .map_err(|error| error.to_string())
            })
            .unwrap();
        assert!(stored.contains("grp-a") && stored.contains("grp-b"));
        assert!(!stored.contains("never-persisted-secret"));
        assert!(!stored.contains("plain-v"));
        assert!(!stored.contains("SECRET_K"));

        let loaded = list(&db).unwrap();
        assert_eq!(loaded.len(), 1);
        assert_eq!(loaded[0].env_group_ids, vec!["grp-a", "grp-b"]);

        // Backward compatibility: legacy SavedSession JSON without envGroupIds still deserializes cleanly.
        let legacy: SavedSession = serde_json::from_str(
            r#"{"id":"old","toolId":"codex","projectId":null,"directory":"/work","mode":"normal","startedAt":1,"stoppedAt":null,"nativeId":null,"accountId":null,"contextId":null}"#,
        )
        .unwrap();
        assert!(legacy.env_group_ids.is_empty());
    }
}

