use crate::adapters::{configuration::ConfigurationAction, Registry};
use crate::credentials::CredentialStore;
use crate::database::Database;
use crate::native::{adapter::{NativeFile,Scope},apply,configuration,format::{self,FileKind},profile::{self,RegisteredProfile}};
use serde_json::{json,Value};
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Mutex;
#[derive(Default)]struct Store(Mutex<BTreeMap<String,String>>);
impl CredentialStore for Store{fn put(&self,id:&str,value:&str)->Result<(),String>{self.0.lock().unwrap().insert(id.into(),value.into());Ok(())}fn get(&self,id:&str)->Result<String,String>{self.0.lock().unwrap().get(id).cloned().ok_or("missing synthetic key".into())}fn delete(&self,id:&str)->Result<(),String>{self.0.lock().unwrap().remove(id);Ok(())}}
fn blank(tool:&str)->RegisteredProfile{serde_json::from_value(json!({"id":"","tool":tool,"name":"native matrix","version":0,"inheritCommon":false,"files":{},"connection":null,"nativeCredentials":{}})).unwrap()}
fn action(operation:&str,provider:&str,id:&str,field:Option<&str>,value:Option<Value>)->ConfigurationAction{ConfigurationAction{version:1,target:json!({"kind":if matches!(operation,"configure_provider"|"select_provider"){"provider"}else{"model"},"provider":provider,"id":id}),operation:operation.into(),field:field.map(str::to_owned),value}}
fn create(tool:&str,id:&str)->Value{match tool{"kimi_code"=>json!({"provider":"alpha","model":format!("request-{id}"),"max_context_size":64000,"display_name":id}),"pi"=>json!({"name":id,"contextWindow":64000,"maxTokens":32,"reasoning":true,"input":["text"]}),_=>json!({"name":id,"limit":{"context":64000,"output":32},"reasoning":true,"modalities":{"input":["text"],"output":["text"]}})}}
fn files(registry:&Registry,tool:&str,directory:&Path)->Vec<NativeFile>{let adapter=registry.get(tool).unwrap();let roles:Vec<&str>=if tool=="pi"{vec!["settings","models"]}else{vec!["settings"]};roles.iter().map(|role|{let kind=adapter.file_kind(role).unwrap();crate::adapters::file(role,directory.join(format!("{role}.{}",match kind {FileKind::Toml=>"toml",FileKind::Jsonc=>"jsonc",FileKind::Yaml=>"yaml",FileKind::Json=>"json"})),kind,true,None,false)}).collect()}
fn disk(files:&[NativeFile],role:&str)->Value{let file=files.iter().find(|file|file.role==role).unwrap();format::parse(match file.format{"toml"=>FileKind::Toml,"jsonc"=>FileKind::Jsonc,_=>FileKind::Json},&std::fs::read_to_string(&file.path).unwrap()).unwrap()}
fn fixture(tool:&str)->RegisteredProfile{let mut profile=blank(tool);match tool{"pi"=>{profile.files.insert("models".into(),include_str!("../../../../tests/fixtures/native/pi-model-editor.json").into());profile.files.insert("settings".into(),json!({"defaultProvider":"alpha","defaultModel":"family/a~one"}).to_string());},"open_code"=>{profile.files.insert("settings".into(),include_str!("../../../../tests/fixtures/native/opencode-model-editor.jsonc").into());},_=>{profile.files.insert("settings".into(),include_str!("../../../../tests/fixtures/native/kimi-model-editor.toml").into());}}profile}

#[test]fn multi_native_environment_and_managed_secret_v2_roundtrip_reaches_actual_apply(){let registry=Registry::builtins();for tool in["pi","open_code","kimi_code"]{for managed in[false,true]{let temp=tempfile::tempdir().unwrap();let db=Database::open(&temp.path().join("source-db")).unwrap();let target=Database::open(&temp.path().join("target-db")).unwrap();let store=Store::default();let draft=configuration::open(&registry,fixture(tool),Scope::Global,format!("{tool}-portable")).unwrap();let mut profile=draft.profile;
    if managed{let id="connection-00000000-0000-4000-8000-000000000011";store.put(id,"synthetic-managed-marker").unwrap();profile.connection.as_mut().unwrap().secret_ref=Some(id.into());profile.authentication=profile::ProfileAuthentication::ApiKey;}
    let saved=profile::save_registered_profile(&db,&registry,profile,None).unwrap();let snapshot=crate::portable::collect_snapshot(&db,&store,&registry).unwrap();let preview=crate::portable::preview_import(&target,&store,&registry,snapshot).unwrap();crate::portable::apply_import(&target,&store,&registry,&preview,&std::collections::BTreeSet::from([format!("profile:{}",saved.id)])).unwrap();let imported=profile::get_registered_profile(&target,&saved.id).unwrap();let native=temp.path().join("native");std::fs::create_dir_all(&native).unwrap();let files=files(&registry,tool,&native);apply::apply_registered_validated(&registry,&target,&store,&imported,None,&files,"global",Scope::Global,false).unwrap();let result=if tool=="pi"{disk(&files,"models")}else{disk(&files,"settings")};match tool{
       "pi"=>assert_eq!(result["providers"]["alpha"]["apiKey"],if managed{"synthetic-managed-marker"}else{"${alpha_key}"}),
       "open_code"=>assert_eq!(result["provider"]["alpha"]["options"]["apiKey"],if managed{"synthetic-managed-marker"}else{"{env:alpha_key}"}),
       _=>{if managed{assert_eq!(result["providers"]["alpha"]["api_key"],"synthetic-managed-marker");assert!(result["providers"]["alpha"].get("api_key_env").is_none());}else{assert_eq!(result["providers"]["alpha"]["api_key_env"],"alpha_key");}}
    }
}}}

// A common layer may inherit model definitions, but not a profile's default references.

fn initialized(tool: &str) -> configuration::ConfigurationDraft {
    let registry = Registry::builtins();
    let mut draft = configuration::open(&registry, blank(tool), Scope::Global, format!("{tool}-a2")).unwrap();
    for provider in ["alpha", "beta"] {
        draft = configuration::edit(&registry, draft, action("configure_provider", provider, "", None,
            Some(json!({"baseUrl":format!("https://{provider}.example/v1"),"interfaceFormat":"openai_completions"})))).unwrap();
    }
    for id in ["safe", "slash/~victim"] {
        draft = configuration::edit(&registry, draft, action("create", "alpha", id, None, Some(create(tool, id)))).unwrap();
    }
    draft = configuration::edit(&registry, draft, action("default", "alpha", "safe", None, None)).unwrap();
    configuration::edit(&registry, draft, action("select_provider", "alpha", "", None, None)).unwrap()
}
fn save_reopen(registry: &Registry, db: &Database, draft: configuration::ConfigurationDraft) -> configuration::ConfigurationDraft {
    assert!(draft.issues.is_empty(), "{:?}", draft.issues);
    let expected = (!draft.profile.id.is_empty()).then_some(draft.profile.version);
    let saved = profile::save_registered_profile(db, registry, draft.profile, expected).unwrap();
    let reopened = profile::get_registered_profile(db, &saved.id).unwrap();
    let draft = configuration::open(registry, reopened, Scope::Global, "a2-reopened".into()).unwrap();
    assert!(draft.issues.is_empty(), "{:?}", draft.issues);
    draft
}
fn apply_draft(registry: &Registry, db: &Database, store: &Store, draft: &configuration::ConfigurationDraft, files: &[NativeFile]) {
    apply::apply_registered_validated(registry, db, store, &draft.profile, None, files, "global", Scope::Global, false).unwrap();
}
fn replace_documents(registry: &Registry, draft: configuration::ConfigurationDraft, documents: BTreeMap<String, Value>) -> configuration::ConfigurationDraft {
    let adapter = registry.get(&draft.profile.tool).unwrap();
    let files = documents.into_iter().map(|(role, value)| {
        let text = format::render(adapter.file_kind(&role).unwrap(), &value).unwrap();
        (role, text)
    }).collect();
    configuration::replace_text(registry, draft, files)
}

#[test]
fn multi_native_a2_kimi_capabilities_reject_new_unknowns_even_when_ipc_baseline_is_forged() {
    let registry = Registry::builtins(); let temp = tempfile::tempdir().unwrap(); let db = Database::open(&temp.path().join("db")).unwrap();
    let mut draft = initialized("kimi_code");
    let supported = json!(["image_in","video_in","audio_in","thinking","always_thinking","tool_use","dynamically_loaded_tools"]);
    let descriptor = registry.get("kimi_code").unwrap().configuration().unwrap().describe(Scope::Global);
    let field = descriptor.fields.iter().find(|field| field.id == "capabilities").unwrap(); assert_eq!(field.kind, "string_list"); assert!(!field.advanced); assert_eq!(json!(field.choices), supported);
    draft = configuration::edit(&registry, draft, action("set", "alpha", "safe", Some("capabilities"), Some(supported.clone()))).unwrap();
    let draft = save_reopen(&registry, &db, draft); let store = Store::default(); let files = files(&registry, "kimi_code", temp.path()); apply_draft(&registry, &db, &store, &draft, &files);
    assert_eq!(disk(&files, "settings")["models"]["safe"]["capabilities"], supported);
    let invalid = configuration::edit(&registry, draft.clone(), action("set", "alpha", "safe", Some("capabilities"), Some(json!(["text","image"])))).unwrap();
    assert!(invalid.issues.iter().any(|issue| issue.field.as_deref() == Some("capabilities")));
    assert!(profile::save_registered_profile(&db, &registry, invalid.profile.clone(), Some(invalid.profile.version)).is_err());
    let mut raw = configuration::documents(&registry, &draft.profile).unwrap(); raw.get_mut("settings").unwrap()["models"]["safe"]["capabilities"] = json!(["future_new"]);
    let mut invalid = replace_documents(&registry, draft, raw); assert!(invalid.issues.iter().any(|issue| issue.field.as_deref() == Some("capabilities")));
    // An IPC caller cannot grant itself preservation by changing its draft baseline or metadata.
    invalid.baseline_files = invalid.profile.files.clone(); invalid = configuration::refresh(&registry, invalid); assert!(invalid.issues.is_empty());
    let mut forged = serde_json::to_value(&invalid.profile).unwrap(); forged["editing"]["preservedValues"] = json!({"/models/safe/capabilities":["future_new"]});
    let forged: RegisteredProfile = serde_json::from_value(forged).unwrap();
    assert!(profile::save_registered_profile(&db, &registry, forged.clone(), Some(forged.version)).is_err());
    let mut forged_new = forged; forged_new.id.clear(); forged_new.version = 0; forged_new.revision.clear();
    assert!(profile::save_registered_profile(&db, &registry, forged_new, None).is_err());
    assert!(apply::apply_registered_validated(&registry, &db, &store, &invalid.profile, None, &files, "global", Scope::Global, false).is_err());
    assert_eq!(disk(&files, "settings")["models"]["safe"]["capabilities"], supported);
}

// OpenCode dual-form configuration (v1 and v2 native keys). The v2 shapes come
// from tests/fixtures/native/opencode-2-native.jsonc, verified against a real
// @opencode/cli 2.0.29 load.

