//! The opt-in switch for Agent teams. Team writes check it inside their own SQLite
//! transaction, so turning it off cannot race a launch, a claim or a resumed team.
//! Saved teams stay readable, and sessions already running are never closed.

use super::*;
use crate::domain::Preferences;
use rusqlite::Connection;

pub const DISABLED: &str = "Agent 团队功能已关闭，请先在设置中开启";
/// What the helpers of a member that is still running are told.
pub const MEMBER_PAUSED: &str = "团队已暂停，请等待用户在 Cliora 中继续";
const PAUSE_REASON: &str = "Agent 团队功能已关闭，团队已暂停";

pub(super) fn require_conn(conn: &Connection) -> Result<(), String> {
    if Database::agent_teams_enabled(conn)? {
        Ok(())
    } else {
        Err(DISABLED.into())
    }
}

pub(super) fn require(db: &Database) -> Result<(), String> {
    db.with_connection(|conn| require_conn(conn))
}

/// Both directions leave every team paused. A team that was active in an older version,
/// or when the settings were reset by sync, must not start working on its own once the
/// feature is turned on again.
pub fn set_enabled(db: &Arc<Database>, enabled: bool) -> Result<Preferences, String> {
    set_enabled_with(db, enabled, stop_listener)
}

pub(super) fn set_enabled_with(
    db: &Arc<Database>,
    enabled: bool,
    stop: impl FnOnce() -> Result<(), String>,
) -> Result<Preferences, String> {
    let (preferences, paused) = {
        // No launch can open the listener between the last check and the saved switch.
        let _toggle = runtime().toggle.write().unwrap_or_else(|e| e.into_inner());
        let listening = is_ipc_running();
        let changed = db.change_preferences(
            |tx, preferences| {
                let unchanged = enabled && preferences.agent_teams_enabled;
                preferences.agent_teams_enabled = enabled;
                if unchanged {
                    Ok(Vec::new())
                } else {
                    store::pause_active_teams_tx(tx, PAUSE_REASON)
                }
            },
            |_| if enabled { Ok(()) } else { stop() },
        );
        match changed {
            Ok(changed) => changed,
            Err(error) => {
                // The switch is still on, and running members need their listener.
                if listening && !is_ipc_running() {
                    let _ = start_listener(db);
                }
                refresh_active_flag();
                return Err(error);
            }
        }
    };
    if enabled && !runtime().tokens.is_empty() {
        // Members that kept running can read their paused team again.
        let _ = ensure_ipc_running(db);
    }
    refresh_active_flag();
    for team_id in &paused {
        emit_team_updated(team_id);
    }
    Ok(preferences)
}

fn stop_listener() -> Result<(), String> {
    let server = runtime().server.lock().unwrap_or_else(|e| e.into_inner()).take();
    server.map_or(Ok(()), |server| server.try_stop())
}
