//! Cmd+K reads only saved state. Opening it must not run CLIs, enter account
//! contexts or transfer native documents, managed bindings or credential refs.
use super::{
    configuration,
    profile::{RegisteredCommon, RegisteredProfile},
};
use crate::{adapters::Registry, database::Database};

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfileChoice {
    tool_id: String,
    profile_id: String,
    profile_name: String,
    active: bool,
    model: String,
}

pub fn list(registry: &Registry, db: &Database) -> Result<Vec<ProfileChoice>, String> {
    let enabled = db.preferences()?.managed_tool_ids();
    db.with_read_connection(|db| {
        let mut stmt = db
            .prepare(
                "SELECT p.id, p.tool, p.data, c.data,
                    COALESCE(b.profile_id = p.id AND b.profile_version = p.version, 0)
               FROM native_profiles p
               LEFT JOIN common_configs c ON p.tool = c.tool
               LEFT JOIN applied_bindings b ON p.tool = b.tool AND b.scope_key = 'global'
              WHERE p.tool IN (SELECT value FROM json_each(?1))
              ORDER BY p.tool, p.id",
            )
            .map_err(|e| e.to_string())?;
        let mut rows = stmt
            .query([serde_json::json!(enabled).to_string()])
            .map_err(|e| e.to_string())?;
        let mut choices = Vec::new();
        let mut common: Option<RegisteredCommon> = None;
        let mut previous = String::new();
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            let tool: String = row.get(1).map_err(|e| e.to_string())?;
            if registry.get(&tool).is_none() {
                continue;
            }
            let id: String = row.get(0).map_err(|e| e.to_string())?;
            let data: String = row.get(2).map_err(|e| e.to_string())?;
            // Keep valid siblings available when one saved record needs repair.
            let Ok(profile) = serde_json::from_str::<RegisteredProfile>(&data) else {
                continue;
            };
            if profile.id != id || profile.tool != tool {
                continue;
            }
            if previous != tool {
                common = row
                    .get::<_, Option<String>>(3)
                    .map_err(|e| e.to_string())?
                    .and_then(|data| serde_json::from_str::<RegisteredCommon>(&data).ok())
                    .filter(|value| value.tool == tool);
                previous.clone_from(&tool);
            }
            let model = configuration::model_summary(registry, &profile, common.as_ref())
                .ok()
                .flatten()
                .map(|summary| summary.model)
                .or_else(|| profile.connection.map(|connection| connection.model))
                .unwrap_or_default();
            choices.push(ProfileChoice {
                tool_id: tool,
                profile_id: id,
                profile_name: profile.name,
                active: row.get(4).map_err(|e| e.to_string())?,
                model,
            });
        }
        Ok(choices)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn palette_reads_only_enabled_titles_models_and_matching_global_versions() {
        let temp = tempfile::tempdir().unwrap();
        let db = Database::open(&temp.path().join("db")).unwrap();
        db.update_preferences(|prefs| {
            prefs
                .managed_tools
                .retain(|tool| tool.stable_id() == "open_code")
        })
        .unwrap();
        db.with_connection(|conn| {
            for (tool, id) in [("open_code","a"), ("open_code","b"), ("codex","c")] {
                let data = serde_json::json!({
                    "id":id, "tool":tool,"name":"Demo","version":2,"inheritCommon":false,
                    "files":{"settings":r#"{"model":"alpha/safe","note":"private-canary"}"#},
                    "connection":null,"nativeCredentials":{"settings":{"key":"private-ref"}}
                });
                conn.execute("INSERT INTO native_profiles(id,tool,version,data) VALUES(?1,?2,2,?3)", rusqlite::params![id,tool,data.to_string()]).unwrap();
            }
            conn.execute_batch("INSERT INTO native_profiles VALUES('bad','open_code',1,'broken');
                INSERT INTO applied_bindings(scope_key,tool,profile_id,profile_version,managed)
                VALUES('global','open_code','a',2,'private-managed'),('project:x','open_code','b',2,'private-managed');").unwrap();
            Ok(())
        }).unwrap();
        let registry = Registry::builtins();
        let rows = list(&registry, &db).unwrap();
        assert_eq!(rows.len(), 2);
        assert!(rows[0].active && !rows[1].active);
        assert_eq!(rows[0].model, "safe");
        assert!(!serde_json::to_string(&rows).unwrap().contains("private"));
        db.with_connection(|conn| {
            conn.execute("UPDATE applied_bindings SET profile_version=1", [])
                .unwrap();
            Ok(())
        })
        .unwrap();
        assert!(!list(&registry, &db).unwrap()[0].active);
    }
}
