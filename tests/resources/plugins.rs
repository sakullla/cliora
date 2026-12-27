use super::*;

use std::collections::HashMap;
#[derive(Default)]
struct MemoryStore(Mutex<HashMap<String, String>>);
impl CredentialStore for MemoryStore {
    fn put(&self, id: &str, value: &str) -> Result<(), String> {
        self.0.lock().unwrap().insert(id.into(), value.into());
        Ok(())
    }
    fn get(&self, id: &str) -> Result<String, String> {
        self.0
            .lock()
            .unwrap()
            .get(id)
            .cloned()
            .ok_or("missing".into())
    }
    fn delete(&self, id: &str) -> Result<(), String> {
        self.0.lock().unwrap().remove(id);
        Ok(())
    }
}
fn target(tool: &str) -> PluginTarget {
    PluginTarget {
        tool_id: tool.into(),
        scope: Scope::Global,
        project_path: None,
        context_id: None,
    }
}
fn request(tool: &str, action: &str, source: &str) -> PluginRequest {
    PluginRequest {
        target: target(tool),
        action: action.into(),
        source: source.into(),
        baseline: String::new(),
        trusted: true,
    }
}

#[test]
fn config_disable_restore_preserves_filters_unknown_fields_and_context() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path();
    let db = Database::open(&home.join("data.sqlite")).unwrap();
    let credentials = MemoryStore::default();
    let path = home.join(".pi/agent/settings.json");
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    let original = json!({"customFuture":{"on":true},"packages":[{"source":"npm:fixture@1","extensions":["!old.ts"],"skills":[],"future":42},"npm:another"]});
    fs::write(&path, serde_json::to_string(&original).unwrap()).unwrap();
    mutate_config(
        &Registry::builtins(),
        &db,
        &credentials,
        home,
        &request("pi", "disable", "npm:fixture@1"),
    )
    .unwrap();
    let entries = config_entries(&Registry::builtins(), &db, home, &target("pi")).unwrap();
    assert_eq!(entries.len(), 2);
    assert_eq!(entries[0].enabled, Some(false));
    let disabled_file: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
    assert_eq!(disabled_file["packages"][0]["extensions"], json!([]));
    assert_eq!(disabled_file["packages"][0]["themes"], json!([]));
    assert_eq!(disabled_file["packages"][0]["future"], 42);
    let mut other = target("pi");
    other.context_id = Some("different-account".into());
    assert!(disabled(&db, &other).unwrap().is_empty());
    mutate_config(
        &Registry::builtins(),
        &db,
        &credentials,
        home,
        &request("pi", "enable", "npm:fixture@1"),
    )
    .unwrap();
    let restored: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
    assert_eq!(restored["customFuture"], original["customFuture"]);
    assert_eq!(restored["packages"][0], original["packages"][0]);
    assert!(disabled(&db, &target("pi")).unwrap().is_empty());
}

