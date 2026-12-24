//! Shared editing mechanics for native tools whose credentials stay in the CLI.
//! Adapters supply every logical field, native path and domain-specific check.
use super::configuration::*;
use crate::accounts::{AccountCapability, NativeContext};
use crate::native::{
    adapter::Scope,
    format::FileKind,
    profile::{Connection, RegisteredProfile},
};
use crate::resources::mcp;
use serde_json::{json, Value};
use std::{collections::BTreeMap, io::Read, path::PathBuf};

pub struct Setting(
    pub &'static str,
    pub &'static str,
    pub &'static str,
    pub &'static [&'static str],
);
pub struct Settings {
    pub mcp_table: Option<&'static str>,
    pub fields: &'static [Setting],
    pub path: fn(&Value, &str) -> Option<Vec<String>>,
    pub check: fn(&Value, &str, &Value) -> bool,
    pub choices: fn(&Value) -> Vec<String>,
}
impl Settings {
    fn mcp_credential(&self, path: &[String]) -> bool {
        let path = if path.first().is_some_and(|role| role == "settings") {
            &path[1..]
        } else {
            path
        };
        matches!(path, [table, _, dictionary, key]
            if self.mcp_table == Some(table.as_str())
                && matches!(dictionary.as_str(), "envs" | "env" | "environment" | "headers" | "http_headers")
                && mcp::sensitive_key(key))
    }

    pub fn contains_secret(&self, value: &Value) -> bool {
        // Environment dictionaries from extensions can contain provider-specific
        // credential names beyond the generic profile's literal key vocabulary.
        fn literal(settings: &Settings, value: &Value, path: &mut Vec<String>) -> bool {
            match value {
                Value::Object(map) => map.iter().any(|(key, value)| {
                    path.push(key.clone());
                    let hidden = if settings.mcp_credential(path) {
                        !settings.portable_reference_valid(path, value)
                    } else {
                        let normalized = key.to_ascii_lowercase().replace(['_', '-'], "");
                        let credential = ["apikey", "token", "password", "secret", "authorization"]
                            .iter()
                            .any(|suffix| normalized.ends_with(suffix));
                        credential
                            && value.as_str().is_some_and(|text| {
                                !text.is_empty()
                                    && crate::native::profile::env_ref_name(text).is_none()
                            })
                            || literal(settings, value, path)
                    };
                    path.pop();
                    hidden
                }),
                Value::Array(items) => items.iter().any(|v| literal(settings, v, path)),
                _ => false,
            }
        }
        literal(self, value, &mut vec![])
            || crate::native::profile::reject_plaintext_secrets_with(value, &|path, text| {
                self.mcp_credential(path) && mcp::is_reference(text)
            })
            .is_err()
    }

    pub fn validate_draft(&self, root: &Value) -> Result<(), String> {
        if !root.is_object() || self.contains_secret(root) {
            return Err("原生配置必须是对象，凭据请交给 CLI 管理或改用环境变量引用".into());
        }
        Ok(())
    }
    fn resolved(&self, docs: &Documents, id: &str) -> Option<Vec<String>> {
        self.fields.iter().find(|f| f.0 == id)?;
        (self.path)(docs.get("settings").unwrap_or(&Value::Null), id)
    }
    fn value<'a>(&self, docs: &'a Documents, id: &str) -> Option<&'a Value> {
        docs.get("settings")?
            .pointer(&location_pointer(&self.resolved(docs, id)?))
    }
    fn valid(&self, root: &Value, field: &Setting, value: &Value) -> bool {
        let shape = match field.2 {
            "boolean" => value.is_boolean(),
            "integer" => value.as_u64().is_some_and(|x| x > 0),
            _ => value.as_str().is_some_and(|v| {
                v.len() <= 256
                    && !v.trim().is_empty()
                    && !v.chars().any(char::is_control)
                    && (field.3.is_empty() || field.3.contains(&v))
            }),
        };
        shape && (self.check)(root, field.0, value)
    }
}
impl ConfigurationAdapter for Settings {
    fn portable_field_kind(&self, path: &[String]) -> PortableFieldKind {
        if self.mcp_credential(path) {
            PortableFieldKind::CredentialReference
        } else {
            PortableFieldKind::Unknown
        }
    }
    fn portable_reference_valid(&self, path: &[String], value: &Value) -> bool {
        self.mcp_credential(path) && value.as_str().is_some_and(mcp::is_reference)
    }
    fn describe(&self, _: Scope) -> ConfigurationDescriptor {
        ConfigurationDescriptor {
            version: EDITING_VERSION,
            fields: self
                .fields
                .iter()
                .map(|f| ConfigurationField {
                    id: f.0.into(),
                    label: f.1.into(),
                    kind: f.2.into(),
                    required: false,
                    advanced: false,
                    choices: f.3.iter().map(|v| (*v).into()).collect(),
                    minimum: (f.2 == "integer").then_some(1.0),
                    default_source: Some("CLI".into()),
                    unavailable_reason: None,
                    origin: None,
                })
                .collect(),
            operations: vec!["set".into(), "reset".into()],
        }
    }
    fn field_locations(&self, id: &str, docs: &Documents) -> Vec<(String, Vec<String>)> {
        self.resolved(docs, id)
            .map(|p| ("settings".into(), p))
            .into_iter()
            .collect()
    }
    fn read(&self, docs: &Documents, _: &EditingState) -> Result<Value, String> {
        let mut values = json!({});
        let mut paths = json!({});
        for field in self.fields {
            if let Some(path) = self.resolved(docs, field.0) {
                paths[field.0] = json!(path.join("."));
                if let Some(value) = self.value(docs, field.0) {
                    values[field.0] = value.clone();
                }
            }
        }
        let root = docs.get("settings").unwrap_or(&Value::Null);
        Ok(json!({"values":values,"paths":paths,"providers":(self.choices)(root)}))
    }
    fn edit(
        &self,
        docs: &mut Documents,
        _: &mut EditingState,
        action: &ConfigurationAction,
    ) -> Result<(), String> {
        if action.version != EDITING_VERSION
            || action.target != json!("settings")
            || !matches!(action.operation.as_str(), "set" | "reset")
        {
            return Err("此配置只支持设置和恢复默认".into());
        }
        let field = self
            .fields
            .iter()
            .find(|f| action.field.as_deref() == Some(f.0))
            .ok_or("未声明此配置字段")?;
        let mut path = self
            .resolved(docs, field.0)
            .ok_or("请先在 CLI 中配置供应商并选择模型")?;
        let key = path.pop().ok_or("设置位置无效")?;
        let mut root = docs.entry("settings".into()).or_insert_with(|| json!({}));
        let value = if action.operation == "set" {
            Some(
                action
                    .value
                    .as_ref()
                    .filter(|v| self.valid(root, field, v))
                    .ok_or("值无效或供应商尚未配置")?,
            )
        } else {
            None
        };
        for component in path {
            root = root.get_mut(&component).ok_or("设置路径不存在")?;
        }
        let map = root.as_object_mut().ok_or("设置必须是对象")?;
        if let Some(value) = value {
            map.insert(key, value.clone());
        } else {
            map.remove(&key);
        }
        Ok(())
    }
    fn validate(&self, docs: &Documents, _: &EditingState, _: Scope) -> Vec<ConfigurationIssue> {
        let Some(root) = docs.get("settings") else {
            return vec![];
        };
        if !root.is_object() || self.contains_secret(root) {
            return vec![ConfigurationIssue {
                target: json!("settings"),
                field: None,
                code: "invalid_document".into(),
                message: "设置须为对象，不能含明文凭据".into(),
            }];
        }
        self.fields
            .iter()
            .filter(|f| {
                self.value(docs, f.0)
                    .is_some_and(|v| !self.valid(root, f, v))
            })
            .map(|f| ConfigurationIssue {
                target: json!("settings"),
                field: Some(f.0.into()),
                code: "invalid_native_value".into(),
                message: "请检查值类型和原生配置".into(),
            })
            .collect()
    }
    fn connection(&self, _: &Documents, _: &EditingState) -> Result<Option<Connection>, String> {
        Ok(None)
    }
    fn reconcile_text(
        &self,
        _: Option<&Documents>,
        next: &Documents,
        _: &Documents,
        state: &mut EditingState,
    ) -> Result<(), String> {
        state.intents.retain(|action| {
            action.operation != "reset"
                || action
                    .field
                    .as_ref()
                    .is_some_and(|id| self.value(next, id).is_none())
        });
        Ok(())
    }
    fn managed_fields(
        &self,
        role: &str,
        _: &Value,
        desired: &Value,
        profile: &RegisteredProfile,
    ) -> Result<ManagedConfiguration, String> {
        let mut flat = BTreeMap::new();
        crate::native::apply::flatten(desired, &mut vec![], &mut flat);
        let mut released = Vec::new();
        if role == "settings" {
            for action in profile.editing.iter().flat_map(|state| &state.intents) {
                if action.operation == "reset" && action.target == json!("settings") {
                    if let Some(id) = action
                        .field
                        .as_deref()
                        .filter(|id| self.fields.iter().any(|f| f.0 == *id))
                    {
                        if let Some(path) = (self.path)(desired, id) {
                            released.push(location_pointer(&path));
                        }
                    }
                }
            }
        }
        Ok(ManagedConfiguration {
            fields: flat.into_iter().map(|(k, v)| (k, Some(v))).collect(),
            released,
        })
    }
}

pub fn read_only(
    tool_id: &'static str,
    provider: &'static str,
    version: &'static str,
    identity_source: &'static str,
    reason: &'static str,
) -> AccountCapability {
    AccountCapability {
        tool_id,
        provider,
        version,
        reason,
        identity_source,
        managed_login: false,
        import_native: false,
        browser_link: false,
        methods: vec![],
        identity_required: false,
        refresh_owner: "native_cli",
        acceptance: "unverified",
    }
}
pub fn context(id: &str, root: PathBuf, name: &str) -> NativeContext {
    NativeContext {
        id: format!("native-{id}"),
        tool_id: id.into(),
        auth_files: vec![root.join(name)],
        config_root: root.clone(),
        resource_root: root.clone(),
        root,
        history_roots: vec![],
        environment: Default::default(),
        remove_environment: vec![],
        cli_args: vec![],
    }
}
pub fn metadata(context: &NativeContext, kind: FileKind) -> Result<Value, String> {
    let path = context.auth_files.first().ok_or("缺少原生状态路径")?;
    read_metadata(path, kind)
}
pub fn read_metadata(path: &std::path::Path, kind: FileKind) -> Result<Value, String> {
    crate::accounts::context::check_path(path)?;
    const LIMIT: u64 = 4 * 1024 * 1024;
    if std::fs::metadata(path).is_ok_and(|meta| !meta.is_file() || meta.len() > LIMIT) {
        return Err("原生状态文件异常或过大".into());
    }
    let file = match std::fs::File::open(path) {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(json!({})),
        Err(_) => return Err("无法读取原生状态".into()),
    };
    if !file
        .metadata()
        .is_ok_and(|meta| meta.is_file() && meta.len() <= LIMIT)
    {
        return Err("原生状态文件异常或过大".into());
    }
    let mut data = String::new();
    file.take(LIMIT + 1)
        .read_to_string(&mut data)
        .map_err(|_| "无法读取原生状态")?;
    if data.len() > LIMIT as usize {
        return Err("原生状态文件过大".into());
    }
    crate::native::format::parse(kind, &data)
        .map_err(|_| "无法解析原生状态，请检查 CLI 配置".into())
}

/// A read-only process launched from the user's home. No auth file can be adopted.
pub fn status_context(id: &str, home: &std::path::Path) -> NativeContext {
    let mut ctx = context(id, home.to_path_buf(), "");
    ctx.auth_files.clear();
    ctx
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::adapters::Registry;
    use crate::database::Database;
    use crate::native::{
        transaction,
        workspace::{ConfigurationBeginRequest, DraftSessions},
    };
    use std::{cell::RefCell, fs, path::Path};

    #[derive(Default)]
    struct Store(RefCell<BTreeMap<String, String>>);
    impl crate::credentials::CredentialStore for Store {
        fn put(&self, id: &str, secret: &str) -> Result<(), String> {
            self.0.borrow_mut().insert(id.into(), secret.into());
            Ok(())
        }
        fn get(&self, id: &str) -> Result<String, String> {
            self.0
                .borrow()
                .get(id)
                .cloned()
                .ok_or_else(|| "missing".into())
        }
        fn delete(&self, id: &str) -> Result<(), String> {
            self.0.borrow_mut().remove(id);
            Ok(())
        }
    }
    #[test]
    fn goose_extension_secrets_stay_out_of_drafts_named_profiles_and_save_results() {
        let registry = Registry::builtins();
        let adapter = registry.get("goose").unwrap();
        let temp = tempfile::tempdir().unwrap();
        let db = Database::open(&temp.path().join("test.db")).unwrap();
        let sessions = DraftSessions::default();
        let store = Store::default();
        let files = adapter.native_files(Scope::Global, temp.path(), None, true);
        let path = Path::new(&files[0].path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let original = r#"GOOSE_MODE: approve
extensions:
  test:
    type: stdio
    envs:
      AWS_SECRET_ACCESS_KEY: ENV_CANARY
      PUBLIC_FLAG: keep
      APP_TOKEN: ${APP_TOKEN}
  web:
    type: streamable_http
    headers:
      X-Secret-Value: HEADER_CANARY
      Authorization: Bearer ${MY_TOKEN}
      Accept: application/json
"#;
        fs::write(path, original).unwrap();
        let request = |id: &str, subject, profile| ConfigurationBeginRequest {
            tool_id: "goose".into(),
            scope: Scope::Global,
            project_path: None,
            session_id: id.into(),
            subject,
            profile,
            remote_target_id: None,
            remote_common: None,
            remote_files: BTreeMap::new(),
        };
        let draft = sessions
            .begin(
                &registry,
                &db,
                request("current", ConfigurationSubject::Current, None),
                None,
                files.clone(),
                None,
            )
            .unwrap();
        assert!(draft.issues.is_empty(), "{:?}", draft.issues);
        for text in [
            &draft.profile.files["settings"],
            &draft.baseline_files["settings"],
        ] {
            assert!(!text.contains("CANARY"));
            assert!(text.contains("PUBLIC_FLAG") && text.contains("application/json"));
            assert!(text.contains("${APP_TOKEN}") && text.contains("Bearer ${MY_TOKEN}"));
        }
        assert!(!serde_json::to_string(&draft).unwrap().contains("CANARY"));
        let mut named = draft.profile.clone();
        named.files.insert("settings".into(), original.into());
        assert!(sessions
            .begin(
                &registry,
                &db,
                request(
                    "private",
                    ConfigurationSubject::Profile,
                    Some(named.clone())
                ),
                None,
                vec![],
                None
            )
            .is_err());
        for (dictionary, key) in [
            ("envs", "AWS_SECRET_ACCESS_KEY"),
            ("headers", "X-Secret-Value"),
        ] {
            let raw =
                format!("extensions:\n  test:\n    {dictionary}:\n      {key}: PRIVATE_CANARY\n");
            let file = BTreeMap::from([("settings".into(), raw)]);
            assert!(
                crate::native::profile::validate_registered_files(&registry, "goose", &file)
                    .is_err()
            );
        }
        let public = sessions
            .begin(
                &registry,
                &db,
                request(
                    "public",
                    ConfigurationSubject::Profile,
                    Some(draft.profile.clone()),
                ),
                None,
                vec![],
                None,
            )
            .unwrap();
        let rejected = sessions.raw(&registry, public, named.files).unwrap();
        assert!(!rejected.issues.is_empty());
        assert!(!serde_json::to_string(&rejected).unwrap().contains("CANARY"));
        assert!(sessions
            .save_database(&registry, &db, &store, rejected)
            .is_err());
        let draft = sessions
            .edit(
                &registry,
                draft,
                ConfigurationAction {
                    version: EDITING_VERSION,
                    target: json!("settings"),
                    operation: "set".into(),
                    field: Some("GOOSE_MODE".into()),
                    value: Some(json!("smart_approve")),
                },
            )
            .unwrap();
        let saved = sessions
            .save_current(&registry, &db, &store, draft, &files)
            .unwrap();
        assert!(!serde_json::to_string(&saved).unwrap().contains("CANARY"));
        let after =
            crate::native::format::parse(FileKind::Yaml, &fs::read_to_string(path).unwrap())
                .unwrap();
        let before = crate::native::format::parse(FileKind::Yaml, original).unwrap();
        assert_eq!(after["GOOSE_MODE"], "smart_approve");
        assert_eq!(after["extensions"], before["extensions"]);
    }

    #[test]
    fn current_settings_roundtrip_preserves_unknown_values_and_checks_backup_conflicts() {
        let registry = Registry::builtins();
        for (id,original,pointer) in [
            ("copilot",r#"{"model":"old","other":42}"#,"/model"),
            ("goose","active_provider: local\nproviders:\n  local:\n    model: old\n    configured: true\nother: 42\n","/providers/local/model"),
        ]{
            let adapter=registry.get(id).unwrap();
            let temp=tempfile::tempdir().unwrap();
            let db=Database::open(&temp.path().join("test.db")).unwrap();
            let sessions=DraftSessions::default();
            let store=Store::default();
            let files=adapter.native_files(Scope::Global,temp.path(),None,true);
            let path=Path::new(&files[0].path);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path,original).unwrap();
            let request=ConfigurationBeginRequest{
                tool_id:id.into(),scope:Scope::Global,project_path:None,session_id:"fixture".into(),
                subject:ConfigurationSubject::Current,profile:None,remote_target_id:None,remote_common:None,remote_files:BTreeMap::new(),
            };
            let draft=sessions.begin(&registry,&db,request,None,files.clone(),None).unwrap();
            assert!(draft.issues.is_empty(),"{:?}",draft.issues);
            let draft=sessions.edit(&registry,draft,ConfigurationAction{version:EDITING_VERSION,target:json!("settings"),operation:"set".into(),field:Some("model".into()),value:Some(json!("new"))}).unwrap();
            assert_eq!(fs::read_to_string(path).unwrap(),original);
            let saved=sessions.save_current(&registry,&db,&store,draft,&files).unwrap();
            assert_eq!(saved.application.unwrap().status,"written_for_next_session");
            let text=fs::read_to_string(path).unwrap();
            let parsed=crate::native::format::parse(adapter.file_kind("settings").unwrap(),&text).unwrap();
            assert_eq!(parsed.pointer(pointer),Some(&json!("new")));
            assert_eq!(parsed["other"],42);
            let backup=&transaction::recent_backups(&db,path).unwrap()[0].transaction_id;
            let preview=transaction::preview_backup(&db,&store,path,backup).unwrap();
            fs::write(path,"{}").unwrap();
            assert!(transaction::restore_backup(&db,&store,path,backup,&preview.current,|_|Ok(())).is_err());
            assert_eq!(fs::read_to_string(path).unwrap(),"{}");
            fs::write(path,&text).unwrap();
            transaction::restore_backup(&db,&store,path,backup,&preview.current,|_|Ok(())).unwrap();
            assert_eq!(fs::read_to_string(path).unwrap(),original);
        }
    }
}
