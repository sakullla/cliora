//! Registry-extension proof for the five default-off CLI additions (ADR-1/ADR-2
//! of docs/sakullla-workflow/2026-10-03-new-cli-adapters-default-off) and the
//! six 2026-10-07 additions (02-technical-solution ADR-2/ADR-6, delivered by
//! the impl-* tasks of docs/sakullla-workflow/2026-10-07-新增客户端完整支持与用量统计修复).
//! All ids register as non-enumerated stable strings, stay out of the default
//! enabled set, flow through the existing unknown-id management channel, and
//! declare exactly the evidence-gated dimensions the adapter tasks delivered:
//! no fabricated quota, accounts or login anywhere, and per-adapter gaps
//! (Qoder CN sessions, DeepSeek agents, action-limited plugin management;
//! Devin/Kiro token usage, Cline/Devin credentials, Kiro Skills, Agents for
//! four of the six, Plugins for five of the six) stay absent with recorded
//! reasons instead of silent holes. Devin's Agents/Plugins/Rules flipped to
//! delivered on 2026-10-24 (docs.devin.ai plugins/subagents/rules pages
//! fetched raw with curl that day plus local 3000.11.205 probes; the plugin
//! system shipped v2026.7.16 and custom subagent profiles v2026.3.20-2, both
//! predating the 3000.11.3 field check whose empty probe directories produced
//! the old absence verdict).

use std::path::Path;

use crate::adapters::Registry;
use crate::domain::{CliId, Preferences};

const NEW_IDS: [&str; 5] = ["zcode", "qoder_cn", "kimi_code", "deepseek", "codebuddy"];
const SIX_IDS: [&str; 6] = [
    "mimo_code",
    "cline",
    "devin",
    "command_code",
    "antigravity",
    "kiro",
];

/// A connection carrying only a stored secret reference: the shape the frozen
/// env-key credential channels (COMMAND_CODE_API_KEY / GEMINI_API_KEY /
/// KIRO_API_KEY) resolve their launch-time env name from.
fn env_key_connection() -> crate::native::profile::Connection {
    crate::native::profile::Connection {
        provider_id: "official".into(),
        interface_format: String::new(),
        base_url: String::new(),
        model: String::new(),
        secret_ref: Some("connection-00000000-0000-4000-8000-000000000001".into()),
        auth_env_var: None,
        model_records: Vec::new(),
    }
}

fn legacy_ids() -> Vec<String> {
    CliId::ALL
        .iter()
        .map(|tool| tool.stable_id().to_owned())
        .collect()
}

#[test]
fn five_new_ids_register_once_without_redundant_aliases() {
    let registry = Registry::builtins();
    for id in NEW_IDS {
        assert!(registry.get(id).is_some(), "{id} 应注册进内置注册表");
    }
    let mut seen = std::collections::HashSet::new();
    for adapter in registry.iter() {
        assert!(
            seen.insert(adapter.id()),
            "注册表出现重复 ID：{}",
            adapter.id()
        );
    }
    let descriptors = registry.descriptors();
    assert_eq!(descriptors.len(), seen.len());
    for id in NEW_IDS {
        assert_eq!(
            descriptors.iter().filter(|item| item.id == id).count(),
            1,
            "{id} 描述符应恰好一条"
        );
    }
    // No redundant product alias such as "hernes" may ride along (R4).
    assert!(registry.get("hernes").is_none());
    assert!(registry.get("qoder").is_none());
}

#[test]
fn default_enabled_set_excludes_the_five_additions() {
    for id in NEW_IDS {
        assert!(CliId::from_stable_id(id).is_none(), "{id} 不得进入枚举");
    }
    let defaults = Preferences::default();
    assert_eq!(defaults.managed_tools, CliId::ALL.to_vec());
    assert!(defaults.unknown_managed_tools().is_empty());
    // A fresh database deserializing the legacy wire format keeps the legacy
    // five enabled and files the new ids away as unknown (default off).
    let existing: Preferences = serde_json::from_str(
        r#"{"schema_version":1,"managed_tools":["codex","claude_code","grok","pi","open_code","zcode"],"theme":"system"}"#,
    )
    .unwrap();
    assert_eq!(existing.managed_tools, CliId::ALL.to_vec());
    assert_eq!(existing.unknown_managed_tools(), &["zcode".to_string()]);
}

#[test]
fn checking_new_ids_flows_through_the_unknown_managed_channel() {
    let registry = Registry::builtins();
    let registered = |id: &str| registry.get(id).is_some();
    let mut preferences = Preferences::default();
    let mut ids = legacy_ids();
    ids.push("zcode".into());
    ids.push("qoder_cn".into());
    preferences
        .set_registered_managed(&ids, registered)
        .unwrap();
    assert_eq!(preferences.managed_tools, CliId::ALL.to_vec());
    assert_eq!(
        preferences.unknown_managed_tools(),
        &["zcode".to_string(), "qoder_cn".to_string()]
    );
    // Submitting an unregistered id is rejected by the existing guard.
    assert!(preferences
        .set_registered_managed(&["hernes".into()], registered)
        .is_err());
    // Unchecking removes the ids from the managed set only.
    preferences
        .set_registered_managed(&legacy_ids(), registered)
        .unwrap();
    assert!(preferences.unknown_managed_tools().is_empty());
    // A previously stored unregistered id stays preserved read-only while a
    // registered selection is applied (preserved_unknown semantics).
    let mut stored: Preferences = serde_json::from_str(
        r#"{"schema_version":1,"managed_tools":["codex","qoder","kimi_code"],"theme":"system"}"#,
    )
    .unwrap();
    assert_eq!(
        stored.unknown_managed_tools(),
        &["qoder".to_string(), "kimi_code".to_string()]
    );
    stored
        .set_registered_managed(&["pi".into(), "kimi_code".into()], registered)
        .unwrap();
    assert_eq!(stored.managed_tools, vec![CliId::Pi]);
    // kimi_code stays managed through the unknown list; the unregistered id
    // remains preserved there for the read-only catalog view.
    assert_eq!(
        stored.unknown_managed_tools(),
        &["qoder".to_string(), "kimi_code".to_string()]
    );
}

#[test]
fn five_added_adapters_declare_their_delivered_dimensions() {
    let registry = Registry::builtins();
    for id in NEW_IDS {
        let adapter = registry.get(id).unwrap();
        let descriptor = adapter.descriptor();
        assert_eq!(descriptor.id, id);
        assert!(adapter.official_usage().is_none(), "{id} 无托管账号官方额度");
        assert_eq!(adapter.native_quota().is_some(), id == "antigravity");
        assert_eq!(descriptor.management.accounts, id == "qoder_cn");
        assert_eq!(descriptor.login.is_some(), id == "qoder_cn");
        if id == "qoder_cn" {
            let accounts = adapter.accounts().unwrap();
            assert!(accounts.show_native_logins());
            assert!(!accounts.capability().managed_login);
            assert!(!accounts.capability().import_native);
        } else {
            assert!(adapter.accounts().is_none());
        }
        // Config editing, launching and MCP/Skills resources are delivered by
        // all five additions.
        assert!(adapter.supports_mcp(), "{id} 应交付 MCP");
        assert!(adapter.supports_skills(), "{id} 应交付 Skills");
        assert!(
            adapter
                .launch_args(None, crate::adapters::LaunchMode::Normal)
                .is_ok(),
            "{id} 应支持普通启动"
        );
        assert_eq!(descriptor.native_config.state, "available", "{id} 配置面");
        assert_eq!(descriptor.launch.state, "available", "{id} 启动面");
        assert_eq!(descriptor.resources.state, "available", "{id} 资源面");
        // Every undelivered facet must stay in the honest vocabulary with a
        // recorded reason instead of a silent gap.
        for (facet, dimension) in [
            (&descriptor.resume, "resume"),
            (&descriptor.history, "history"),
        ] {
            assert!(
                ["available", "planned", "unsupported"].contains(&facet.state),
                "{id} 的 {dimension} 状态词汇异常：{}",
                facet.state
            );
            if facet.state != "available" {
                assert!(
                    !facet.reason.trim().is_empty(),
                    "{id} 的 {dimension} 未交付时原因不得为空"
                );
            }
        }
    }
    // zcode: desktop form; sessions with token usage, native plugin
    // management, agents delivered; no resume contract and no verified YOLO.
    let zcode = registry.get("zcode").unwrap();
    assert!(zcode.history_supported());
    assert!(zcode.agents().is_some());
    assert_eq!(
        zcode.plugins().unwrap().capability().actions,
        ["install", "update", "enable", "disable", "uninstall"]
    );
    assert!(!zcode.descriptor().management.project_plugins);
    assert_eq!(zcode.descriptor().resume.state, "unsupported");
    assert!(!zcode.descriptor().yolo_available);
    assert!(zcode
        .launch_args(None, crate::adapters::LaunchMode::Yolo)
        .is_err());
    // Qoder CN: terminal CLI with full plugin verbs and project scope, agents and
    // YOLO; verified native sessions and Credits retain unknown token semantics.
    let qoder = registry.get("qoder_cn").unwrap();
    assert!(qoder.history_supported());
    assert_eq!(qoder.descriptor().history.state, "available");
    assert_eq!(qoder.descriptor().resume.state, "available");
    assert!(qoder.agents().is_some());
    assert_eq!(
        qoder.plugins().unwrap().capability().actions,
        ["install", "update", "enable", "disable", "uninstall"]
    );
    assert!(qoder.plugins().unwrap().capability().project);
    assert!(qoder.descriptor().management.project_plugins);
    assert!(qoder.descriptor().yolo_available);
    // kimi_code: config.toml editing, resumable sessions with per-stream token
    // usage, read-only plugin listing, YOLO as Ask-When-Needed.
    let kimi = registry.get("kimi_code").unwrap();
    assert!(kimi.history_supported());
    assert!(kimi.agents().is_some());
    assert_eq!(kimi.plugins().unwrap().capability().actions, ["list"]);
    assert_eq!(kimi.descriptor().resume.state, "available");
    assert!(kimi.descriptor().yolo_available);
    // deepseek: YAML patch editing, zstd sessions with TokenUsage, MCP/Skills;
    // agents remain unavailable; installed user bundles support enable/disable.
    let deepseek = registry.get("deepseek").unwrap();
    assert!(deepseek.history_supported());
    assert!(deepseek.agents().is_none());
    assert_eq!(
        deepseek.plugins().unwrap().capability().actions,
        ["enable", "disable"]
    );
    assert!(!deepseek.descriptor().management.agents);
    assert!(deepseek.descriptor().management.plugins);
    assert_eq!(deepseek.descriptor().resume.state, "unsupported");
    assert!(!deepseek.descriptor().yolo_available);
    // codebuddy: resumable sessions with provider usage, agents, project-scope
    // plugin enable/disable only (install/uninstall stay native).
    let codebuddy = registry.get("codebuddy").unwrap();
    assert!(codebuddy.history_supported());
    assert!(codebuddy.agents().is_some());
    assert_eq!(
        codebuddy.plugins().unwrap().capability().actions,
        ["enable", "disable"]
    );
    assert!(codebuddy.plugins().unwrap().capability().project);
    assert_eq!(codebuddy.descriptor().resume.state, "available");
    assert!(codebuddy.descriptor().yolo_available);
}

#[test]
fn six_scaffold_ids_register_once_without_redundant_aliases() {
    let registry = Registry::builtins();
    for id in SIX_IDS {
        assert!(registry.get(id).is_some(), "{id} 应注册进内置注册表");
    }
    let mut seen = std::collections::HashSet::new();
    for adapter in registry.iter() {
        assert!(
            seen.insert(adapter.id()),
            "注册表出现重复 ID：{}",
            adapter.id()
        );
    }
    let descriptors = registry.descriptors();
    assert_eq!(descriptors.len(), seen.len());
    for id in SIX_IDS {
        assert_eq!(
            descriptors.iter().filter(|item| item.id == id).count(),
            1,
            "{id} 描述符应恰好一条"
        );
    }
    // No product aliases (IDE-era names, package names) may ride along.
    assert!(registry.get("mimo").is_none());
    assert!(registry.get("cmd").is_none());
    assert!(registry.get("agy").is_none());
    assert!(registry.get("kiro-cli").is_none());
}

#[test]
fn default_enabled_set_excludes_the_six_additions() {
    for id in SIX_IDS {
        assert!(CliId::from_stable_id(id).is_none(), "{id} 不得进入枚举");
    }
    let defaults = Preferences::default();
    assert_eq!(defaults.managed_tools, CliId::ALL.to_vec());
    assert!(defaults.unknown_managed_tools().is_empty());
    // A stored legacy wire format keeps the enumerated tools enabled and files
    // the scaffold ids away as unknown (default off), preserving them read-only.
    let existing: Preferences = serde_json::from_str(
        r#"{"schema_version":1,"managed_tools":["codex","cline","kiro"],"theme":"system"}"#,
    )
    .unwrap();
    assert_eq!(existing.managed_tools, vec![CliId::Codex]);
    assert_eq!(
        existing.unknown_managed_tools(),
        &["cline".to_string(), "kiro".to_string()]
    );
}

#[test]
fn checking_six_ids_flows_through_the_unknown_managed_channel() {
    let registry = Registry::builtins();
    let registered = |id: &str| registry.get(id).is_some();
    let mut preferences = Preferences::default();
    let mut ids = legacy_ids();
    ids.push("mimo_code".into());
    ids.push("devin".into());
    ids.push("command_code".into());
    preferences
        .set_registered_managed(&ids, registered)
        .unwrap();
    assert_eq!(preferences.managed_tools, CliId::ALL.to_vec());
    assert_eq!(
        preferences.unknown_managed_tools(),
        &[
            "mimo_code".to_string(),
            "devin".to_string(),
            "command_code".to_string()
        ]
    );
    // Unchecking removes the scaffold ids from the managed set only.
    preferences
        .set_registered_managed(&legacy_ids(), registered)
        .unwrap();
    assert!(preferences.unknown_managed_tools().is_empty());
    // A stored unregistered alias stays preserved read-only while a registered
    // scaffold selection is applied (preserved_unknown semantics).
    let mut stored: Preferences = serde_json::from_str(
        r#"{"schema_version":1,"managed_tools":["pi","agy","antigravity"],"theme":"system"}"#,
    )
    .unwrap();
    stored
        .set_registered_managed(&["antigravity".into(), "kiro".into()], registered)
        .unwrap();
    assert_eq!(stored.managed_tools, Vec::new());
    assert_eq!(
        stored.unknown_managed_tools(),
        &[
            "agy".to_string(),
            "antigravity".to_string(),
            "kiro".to_string()
        ]
    );
}

#[test]
fn six_added_adapters_declare_their_delivered_dimensions() {
    let registry = Registry::builtins();
    let home = std::path::Path::new("/home/example");
    let work = std::path::Path::new("/work/p");
    // Shared delivered surface: every 2026-10-07 impl task delivered
    // configuration-file editing, normal launch, native-session resume, MCP
    // and the read-only session index.
    for id in SIX_IDS {
        let adapter = registry.get(id).unwrap();
        let descriptor = adapter.descriptor();
        assert_eq!(descriptor.id, id);
        assert!(adapter.supports_mcp(), "{id} 应交付 MCP");
        assert!(adapter.history_supported(), "{id} 会话索引应交付");
        assert!(
            adapter
                .launch_args(None, crate::adapters::LaunchMode::Normal)
                .is_ok(),
            "{id} 应支持普通启动"
        );
        for (facet, dimension) in [
            (&descriptor.native_config, "native_config"),
            (&descriptor.launch, "launch"),
            (&descriptor.resume, "resume"),
            (&descriptor.resources, "resources"),
            (&descriptor.history, "history"),
        ] {
            assert_eq!(facet.state, "available", "{id} 的 {dimension} 状态");
        }
        assert!(adapter.official_usage().is_none(), "{id} 无托管账号官方额度");
        assert_eq!(adapter.native_quota().is_some(), id == "antigravity");
        assert_eq!(descriptor.management.accounts, id == "antigravity");
        assert_eq!(descriptor.login.is_some(), id == "antigravity");
        if id == "antigravity" {
            let accounts = adapter.accounts().unwrap();
            assert!(accounts.show_native_logins());
            assert!(!accounts.capability().managed_login);
            assert!(!accounts.capability().import_native);
        } else {
            assert!(adapter.accounts().is_none());
        }
        assert_eq!(
            descriptor.management.plugins,
            adapter
                .plugins()
                .is_some_and(|port| !port.capability().actions.is_empty()),
            "{id} 插件管理面必须与插件端口一致"
        );
        // Product-owned credential files never appear in the managed file
        // list.
        let files = adapter.native_files(crate::native::adapter::Scope::Global, home, None, true);
        assert!(!files.is_empty(), "{id} 应登记已核实的全局配置文件");
        for file in &files {
            let path = file.path.replace('\\', "/").to_ascii_lowercase();
            for forbidden in ["auth.json", "credentials", "providers.json"] {
                assert!(
                    !path.contains(forbidden),
                    "{id} 的管理面不得包含 {forbidden}"
                );
            }
            adapter.file_kind(file.role).unwrap();
        }
    }
    // mimo_code ([src] XiaomiMiMo/MiMo-Code 0.1.15): JSONC config editing with
    // provider apiKey custody, --session resume (same contract as headless
    // `mimo run -c/--session/--fork`), MCP (config `mcp` key), Skills, Agents
    // (config `agent` key + {agent,agents}/**/*.md), Plugins (config `plugin`
    // array + {plugin,plugins}/*.ts|js auto-discovery, config-only), read-only
    // mimocode.db sessions with per-message token splits; accounts are absent
    // by design (auth.json not adopted), project `.mimocode` is a resource
    // location only.
    let mimo = registry.get("mimo_code").unwrap();
    assert!(mimo.supports_skills());
    assert!(mimo.configuration().is_some());
    assert!(mimo.agents().is_some());
    assert!(mimo.plugins().is_some());
    assert!(mimo.descriptor().yolo_available);
    assert!(mimo
        .launch_args(Some("ses_x"), crate::adapters::LaunchMode::Normal)
        .is_ok());
    assert!(mimo
        .native_files(
            crate::native::adapter::Scope::Project,
            home,
            Some(work),
            true
        )
        .is_empty());
    // cline ([src] cline/cline@main 3.0.69): global-settings.json editing,
    // --id resume, MCP (cline_mcp_settings.json) + Skills, sessions/<id>/ +
    // sessions.db with per-message metrics; no credential port (plaintext
    // providers.json stays product-owned) and no verified skip-permissions
    // flag, so Yolo stays unavailable.
    let cline = registry.get("cline").unwrap();
    assert!(cline.supports_skills());
    assert!(cline.configuration().is_none());
    assert!(cline.agents().is_none());
    assert_eq!(cline.auth_env_name(&env_key_connection()), None);
    assert!(cline
        .connection_documents(&env_key_connection(), crate::native::adapter::Scope::Global)
        .is_err());
    assert!(!cline.descriptor().yolo_available);
    assert!(cline
        .launch_args(None, crate::adapters::LaunchMode::Yolo)
        .is_err());
    assert!(cline
        .launch_args(Some("ses_1"), crate::adapters::LaunchMode::Normal)
        .is_ok());
    assert!(cline
        .native_files(
            crate::native::adapter::Scope::Project,
            home,
            Some(work),
            true
        )
        .is_empty());
    // devin (local verified 3000.11.205 + official docs fetched raw with
    // curl 2026-10-24): config.json JSONC editing (project .devin/config.json
    // as the secondary role), --resume/-c, MCP (mcp_config.json), Skills
    // (%APPDATA%/devin/skills 与项目 .devin/skills), ATIF-v1.7 transcript
    // index with the usage dimension delivered (devin-usage 2026-10-08):
    // per-agent-step metrics as inclusive bucket events reconciled against
    // final_metrics on all 8 real local transcripts; credentials.toml is
    // never touched, so no credential channel exists at all. Agents (docs
    // cli/subagents.md + local doctor probe), Plugins (cli/extensibility/
    // plugins/overview.md + local cli/plugins ledger) and Rules
    // (cli/extensibility/rules.md, AGENTS.md only) delivered 2026-10-24.
    let devin = registry.get("devin").unwrap();
    assert!(devin.supports_skills());
    assert!(devin
        .skill_root(crate::native::adapter::Scope::Global, home, None)
        .unwrap()
        .to_string_lossy()
        .replace('\\', "/")
        .ends_with("devin/skills"));
    assert!(devin
        .skill_root(crate::native::adapter::Scope::Project, home, Some(work))
        .unwrap()
        .to_string_lossy()
        .replace('\\', "/")
        .ends_with("/work/p/.devin/skills"));
    assert!(devin.configuration().is_none());
    // Agents: markdown profiles under %APPDATA%/devin/agents and
    // .devin/agents; the JSONC settings document never enters the scan.
    let devin_agents = devin.agents().expect("devin agents 已交付");
    assert!(devin_agents.capability().supported);
    assert!(devin_agents
        .root(crate::native::adapter::Scope::Global, home, None)
        .unwrap()
        .to_string_lossy()
        .replace('\\', "/")
        .ends_with("devin"));
    assert_eq!(
        crate::adapters::agents::get_registered(&registry, "devin")
            .unwrap()
            .definition_dirs(),
        ["agents"]
    );
    assert!(devin_agents
        .config_paths(
            home,
            &crate::resources::plugins::PluginTarget {
                tool_id: "devin".into(),
                scope: crate::native::adapter::Scope::Global,
                project_path: None,
                context_id: None,
            },
            vec![std::path::PathBuf::from(
                "/home/example/devin/cli/config.json"
            )],
        )
        .unwrap()
        .is_empty());
    // Plugins: user-level ledger discovery plus native commands; uninstall
    // carries -y so the stdin-null runner never meets the interactive
    // cloud-removal confirmation (remove --help on 3000.11.205).
    let devin_plugins = devin.plugins().expect("devin plugins 已交付");
    assert_eq!(
        devin_plugins.capability().actions,
        ["install", "update", "uninstall"]
    );
    assert!(!devin_plugins.capability().project);
    assert!(!devin.descriptor().management.project_plugins);
    assert!(devin_plugins
        .command_args("uninstall", "demo-plugin", false)
        .unwrap()
        .contains(&"-y".to_string()));
    // Rules: the recommended AGENTS.md single file per scope; the triggered
    // .devin/rules catalog stays with the product.
    assert!(devin
        .rule_path(crate::native::adapter::Scope::Global, home, None)
        .unwrap()
        .to_string_lossy()
        .replace('\\', "/")
        .ends_with("devin/AGENTS.md"));
    assert!(devin
        .rule_path(crate::native::adapter::Scope::Project, home, Some(work))
        .unwrap()
        .to_string_lossy()
        .replace('\\', "/")
        .ends_with("/work/p/AGENTS.md"));
    assert!(devin.descriptor().yolo_available);
    assert!(devin
        .launch_args(Some("serene-example"), crate::adapters::LaunchMode::Normal)
        .is_ok());
    assert!(devin.descriptor().history.reason.contains("用量已交付"));
    // The delivered usage assertion runs the registry adapter over the
    // sanitized transcript fixture: two inclusive-bucket events whose session
    // sums cross-check the fixture's final_metrics totals.
    let transcript = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .join("tests/fixtures/history/devin-3000-transcript.json");
    let parsed = devin
        .parse_history(&crate::history::HistorySource {
            native_title: None,
            path: transcript,
            native_id: Some("serene-example".into()),
            fingerprint: String::new(),
            fingerprint_error: None,
        })
        .unwrap();
    assert_eq!(parsed.usage.len(), 2, "devin 用量事件应交付");
    assert!(parsed
        .usage
        .iter()
        .all(|event| event.input_includes_cache && event.request_count == Some(1)));
    assert_eq!(
        parsed
            .usage
            .iter()
            .map(|event| event.input.unwrap())
            .sum::<u64>(),
        3550
    );
    assert_eq!(
        parsed
            .usage
            .iter()
            .map(|event| event.cache_read.unwrap())
            .sum::<u64>(),
        2700
    );
    assert!(devin
        .connection_documents(&env_key_connection(), crate::native::adapter::Scope::Global)
        .is_err());
    assert_eq!(
        devin
            .native_files(
                crate::native::adapter::Scope::Project,
                home,
                Some(work),
                true
            )
            .len(),
        1
    );
    // command_code (local verified npm command-code 1.73.4): config.json +
    // settings.json editing, --session resume, MCP (user-level mcp.json) +
    // Skills, projects/<slug>/<uuid>.jsonl sessions with per-message usage;
    // COMMAND_CODE_API_KEY is the frozen env channel held in the system
    // credential store (launch-time injection rides the shared launch
    // service); auth.json/providers.json stay product-owned.
    let command_code = registry.get("command_code").unwrap();
    assert!(command_code.supports_skills());
    assert!(command_code.configuration().is_none());
    assert!(command_code.agents().is_none());
    assert!(command_code.descriptor().yolo_available);
    assert!(command_code
        .launch_args(Some("4d2c0a55"), crate::adapters::LaunchMode::Normal)
        .is_ok());
    assert_eq!(
        command_code.auth_env_name(&env_key_connection()).as_deref(),
        Some("COMMAND_CODE_API_KEY")
    );
    assert!(command_code
        .native_files(
            crate::native::adapter::Scope::Project,
            home,
            Some(work),
            true
        )
        .is_empty());
    // antigravity (local agy 1.3.1 + [RE] codeburn on 1.2.x, extended by the
    // isolated 1.5.9 remote evidence run 2026-11-16): settings.json editing,
    // --conversation resume, version-shaped MCP (config/mcp_config.json —
    // 1.5+ writes the per-entry `disabled` contract, 1.3.x stays flag-free
    // with remove-on-disable; the project .agents/mcp_config.json runtime
    // scope is a directly managed native file) + Skills + standalone Agents
    // (workspace .agents/agents/{name}/agent.md and global
    // ~/.gemini/config/agents/{name}/agent.md; the --agent launch flag is
    // 1.5+-verified and publishes agent launchability) + Plugins
    // (~/.gemini/config/plugins/ directories with the config.json
    // plugins.<dir>.enabled ledger; file-backed listing, native
    // install/uninstall commands, shared-transaction enable/disable, builtins
    // read-only; mutations gated to >=1.5 because the 1.3.x plugin storage is
    // undocumented) + Hooks (standalone hooks.json native-file roles on both
    // scopes and an editable plugin-root hooks.json through the shared
    // plugin-file write path, both schema-checked against the 1.5.9 named
    // hooks contract before any write), conversation index +
    // gen_metadata protobuf ModelUsageStats usage with strict degrade;
    // headless GEMINI_API_KEY is the only managed credential channel; keyring
    // login is never adopted.
    let antigravity = registry.get("antigravity").unwrap();
    assert!(antigravity.supports_skills());
    // Typed settings (1.5.9 evidence): exactly the two persisted keys of the
    // signed-in machine's settings.json are mapped — no invented model lists,
    // execution-mode or reasoning-effort settings fields (those are verified
    // session-only launch flags that never persist).
    let agy_settings = antigravity.configuration().expect("typed settings port");
    assert_eq!(
        agy_settings
            .describe(crate::native::adapter::Scope::Global)
            .fields
            .iter()
            .map(|field| field.id.as_str())
            .collect::<Vec<_>>(),
        vec!["model", "trustedWorkspaces"]
    );
    let settings_159: serde_json::Value = serde_json::from_str(include_str!(
        "../fixtures/native/antigravity-cli-1.5.9.json"
    ))
    .unwrap();
    let mut documents = std::collections::BTreeMap::new();
    documents.insert(
        "settings".to_string(),
        settings_159.clone(),
    );
    // The typed keys are gated on the resolved 1.5 native form; the shared
    // draft/apply paths resolve it from the selected installation.
    let verified = crate::adapters::configuration::EditingState {
        native_form: Some("1.5".to_string()),
        ..Default::default()
    };
    let view = agy_settings
        .read(&documents, &verified)
        .unwrap();
    assert_eq!(view["typedSettings"], serde_json::json!(true));
    assert_eq!(view["values"]["model"], settings_159["model"]);
    assert_eq!(view["values"]["trustedWorkspaces"], settings_159["trustedWorkspaces"]);
    // Session-only launch parameters are not persisted settings and are no
    // longer published through the configuration view.
    assert!(view.get("launchParameters").is_none());
    // The adapter publishes the verified 1.5 session parameters through the
    // launch contract with the evidence-fixed choice sets.
    let published = crate::adapters::PublishedDescriptor::from_adapter(antigravity);
    assert_eq!(
        published.launch_session_options.iter().map(|option| option.id).collect::<Vec<_>>(),
        vec!["mode", "effort"]
    );
    assert_eq!(
        published.launch_session_options[1].choices,
        ["low", "medium", "high", "xhigh", "max"]
    );
    assert_eq!(published.launch_session_options_since, Some("1.5"));
    assert_eq!(published.launch_session_options_before, Some("2.0"));
    assert_eq!(published.project_model_override_since, Some("1.5"));
    assert_eq!(
        antigravity.launch_session_options(Some("1.5.9")).len(),
        2
    );
    assert!(antigravity.launch_session_options(Some("1.3.1")).is_empty());
    // Invalid typed values are refused before any document change; unknown
    // fields and wrong shapes surface typed issues.
    let bad_action: crate::adapters::configuration::ConfigurationAction =
        serde_json::from_value(serde_json::json!({
            "version": 1,
            "target": "settings",
            "operation": "set",
            "field": "trustedWorkspaces",
            "value": "not-an-array",
        }))
        .unwrap();
    assert!(agy_settings
        .edit(&mut documents, &mut verified.clone(), &bad_action)
        .is_err());
    documents.insert(
        "settings".to_string(),
        serde_json::json!({"model": "", "trustedWorkspaces": ["/ok"], "futureNative": true}),
    );
    let issues = agy_settings.validate(&documents, &verified, crate::native::adapter::Scope::Global);
    assert_eq!(issues.len(), 1);
    assert_eq!(issues[0].field.as_deref(), Some("model"));
    // A 1.3/unresolved form keeps raw JSON only: no typed write is accepted
    // and the 1.5 value shapes are not judged on that line.
    let legacy = crate::adapters::configuration::EditingState {
        native_form: Some("1.3".to_string()),
        ..Default::default()
    };
    assert!(agy_settings
        .edit(&mut documents, &mut legacy.clone(), &bad_action)
        .is_err());
    assert!(agy_settings
        .validate(&documents, &legacy, crate::native::adapter::Scope::Global)
        .is_empty());
    // The per-project model preference is the verified channel for the
    // session-only --model flag; invalid names refuse the launch.
    assert!(antigravity.supports_project_model_override());
    assert_eq!(
        antigravity
            .project_model_args(Some("Gemini 4 Carbon (Medium)"))
            .unwrap(),
        vec!["--model".to_string(), "Gemini 4 Carbon (Medium)".to_string()]
    );
    assert!(antigravity.project_model_args(Some(" ")).is_err());
    assert!(antigravity.project_model_args(None).unwrap().is_empty());
    let agy_agents = antigravity.agents().expect("agents port");
    assert!(agy_agents.capability().supported);
    assert_eq!(agy_agents.capability().format, "markdown");
    assert_eq!(
        agy_agents
            .writable_definition(
                &agy_agents
                    .root(crate::native::adapter::Scope::Global, home, None)
                    .unwrap(),
                "reviewer"
            )
            .unwrap()
            .display()
            .to_string()
            .replace('\\', "/"),
        format!(
            "{}/.gemini/config/agents/reviewer/agent.md",
            home.display().to_string().replace('\\', "/")
        )
    );
    assert_eq!(
        agy_agents
            .writable_definition(
                &agy_agents
                    .root(crate::native::adapter::Scope::Project, home, Some(work))
                    .unwrap(),
                "reviewer"
            )
            .unwrap()
            .display()
            .to_string()
            .replace('\\', "/"),
        format!(
            "{}/.agents/agents/reviewer/agent.md",
            work.display().to_string().replace('\\', "/")
        )
    );
    assert!(antigravity.descriptor().management.agents);
    // The agent launch selection is a verified extension point: antigravity
    // (1.5+) carries --agent, older or unverified lines refuse it, and every
    // other CLI keeps the default refusal so its launch args never change.
    assert_eq!(
        antigravity
            .launch_agent_args_for_version("1.5.9", Some("probe-main"))
            .unwrap(),
        vec!["--agent".to_string(), "probe-main".to_string()]
    );
    assert!(antigravity
        .launch_agent_args_for_version("1.3.1", Some("probe-main"))
        .is_err());
    assert!(antigravity.launch_agent_args(None).unwrap().is_empty());
    assert!(crate::adapters::PublishedDescriptor::from_adapter(antigravity).agent_launch_available);
    assert!(registry.get("grok").unwrap().launch_agent_args(Some("probe")).is_err());
    assert!(!crate::adapters::PublishedDescriptor::from_adapter(registry.get("grok").unwrap())
        .agent_launch_available);
    assert!(antigravity.descriptor().yolo_available);
    assert!(antigravity
        .launch_args(Some("conv_1"), crate::adapters::LaunchMode::Normal)
        .is_ok());
    assert_eq!(
        antigravity.auth_env_name(&env_key_connection()).as_deref(),
        Some("GEMINI_API_KEY")
    );
    // The MCP entry shape follows the probed install line; the location stays
    // the documented file for both verified lines and refuses an unverified
    // major instead of guessing.
    assert!(antigravity.mcp_requires_version());
    assert!(antigravity
        .mcp_location_for_version(
            crate::native::adapter::Scope::Global,
            home,
            None,
            Some("1.5.9")
        )
        .is_some());
    assert!(antigravity
        .mcp_location_for_version(
            crate::native::adapter::Scope::Global,
            home,
            None,
            Some("2.0.0")
        )
        .is_none());
    // 1.5.9 disable keeps the native entry with disabled:true; 1.3.x disable
    // removes it; an enabled 1.5.9 write stamps the native writer's flag.
    let location = antigravity
        .mcp_location(crate::native::adapter::Scope::Global, home, None)
        .unwrap();
    let mut shape_definition = crate::resources::mcp::McpDefinition {
        id: "fixture-shape".into(),
        name: "shape".into(),
        cwd: String::new(),
        transport: crate::resources::mcp::McpTransport::Stdio,
        command: "npx".into(),
        args: Vec::new(),
        url: String::new(),
        env: indexmap::IndexMap::new(),
        headers: indexmap::IndexMap::new(),
        in_library: true,
        version: 0,
        updated_at: None,
    };
    let written_159 = antigravity
        .mcp_document_for_version(&shape_definition, true, None, &location, Some("1.5.9"))
        .unwrap()
        .unwrap();
    assert_eq!(written_159["disabled"], false);
    let disabled_159 = antigravity
        .mcp_document_for_version(
            &shape_definition,
            false,
            Some(&written_159),
            &location,
            Some("1.5.9")
        )
        .unwrap()
        .unwrap();
    assert_eq!(disabled_159["disabled"], true);
    assert!(antigravity
        .mcp_document_for_version(
            &shape_definition,
            false,
            Some(&written_159),
            &location,
            Some("1.3.1")
        )
        .unwrap()
        .is_none());
    shape_definition.transport = crate::resources::mcp::McpTransport::Http;
    shape_definition.url = "https://shape.example.com/mcp".into();
    let legacy_entry = serde_json::json!({"url": "https://legacy.example.com/mcp"});
    let rewritten = antigravity
        .mcp_document_for_version(
            &shape_definition,
            true,
            Some(&legacy_entry),
            &location,
            Some("1.5.9")
        )
        .unwrap()
        .unwrap();
    assert_eq!(rewritten["serverUrl"], "https://shape.example.com/mcp");
    assert!(rewritten.get("url").is_none(), "不允许 url/serverUrl 双写");
    assert!(antigravity
        .mcp_document_for_version(
            &shape_definition,
            true,
            Some(&legacy_entry),
            &location,
            Some("1.3.1")
        )
        .is_err());
    // The project runtime MCP scope is a native config file role, joined by
    // the standalone project hooks document (1.5.9 evidence:
    // <workspace>/.agents/hooks.json; the global standalone hooks.json lives
    // under ~/.gemini/config/).
    let project_files = antigravity.native_files(
        crate::native::adapter::Scope::Project,
        home,
        Some(work),
        true,
    );
    assert_eq!(project_files.len(), 2);
    assert_eq!(project_files[0].role, "mcp");
    assert_eq!(antigravity.file_kind("mcp").unwrap(), crate::native::format::FileKind::Json);
    assert_eq!(project_files[1].role, "hooks");
    assert!(project_files[1].writable && !project_files[1].sensitive);
    assert_eq!(antigravity.file_kind("hooks").unwrap(), crate::native::format::FileKind::Json);
    let global_files = antigravity.native_files(
        crate::native::adapter::Scope::Global,
        home,
        None,
        true,
    );
    assert!(global_files
        .iter()
        .any(|file| file.role == "hooks"
            && file.path.replace('\\', "/").ends_with(".gemini/config/hooks.json")));
    // The standalone hooks role is schema-checked before any write (the
    // registered-file editor calls validate_draft with the parsed document).
    assert!(antigravity
        .validate_draft(
            "hooks",
            &serde_json::json!({"probe": {"PreToolUse": [
                {"matcher": "run_command", "hooks": [{"type": "command", "command": "./check.sh", "timeout": 10}]}
            ]}})
        )
        .is_ok());
    assert!(antigravity
        .validate_draft("hooks", &serde_json::json!({"probe": {"Webhook": []}}))
        .is_err());
    // Plugins (1.5.9 evidence run, tests/fixtures/plugins/sources.json
    // antigravity_2026_11_16): the storage layout is verified on the 1.5 line
    // only, so the accepted range excludes the undocumented 1.3.x plugin
    // surface while ordinary 1.5+/1.6 movement stays accepted.
    let agy_plugins = antigravity.plugins().expect("antigravity plugins port");
    assert_eq!(
        agy_plugins.capability().actions,
        ["list", "install", "enable", "disable", "uninstall"]
    );
    assert!(!agy_plugins.capability().project);
    assert!(agy_plugins.discovery_only(), "列举读目录与分类账，不启动 CLI");
    assert!(antigravity.descriptor().management.plugins);
    assert!(!antigravity.descriptor().management.project_plugins);
    let plugin_policy = agy_plugins.version_policy();
    assert!(plugin_policy.accepts("1.5.9"));
    assert!(plugin_policy.accepts("1.6.0"));
    assert!(!plugin_policy.accepts("1.3.1"));
    assert!(!plugin_policy.accepts("2.0.0"));
    let plugin_target = crate::resources::plugins::PluginTarget {
        tool_id: "antigravity".into(),
        scope: crate::native::adapter::Scope::Global,
        project_path: None,
        context_id: None,
    };
    let (plugin_ledger, plugin_kind) = agy_plugins
        .config_location(home, &plugin_target)
        .unwrap()
        .unwrap();
    assert_eq!(plugin_kind, crate::native::format::FileKind::Json);
    assert_eq!(
        plugin_ledger.display().to_string().replace('\\', "/"),
        format!(
            "{}/.gemini/config/config.json",
            home.display().to_string().replace('\\', "/")
        )
    );
    // Enable/disable plan one ledger leaf write (a shared config
    // transaction); install/uninstall stay native plugin subcommands.
    assert!(agy_plugins.config_only("disable", None));
    assert!(!agy_plugins.config_only("install", None));
    let mut plugin_saved = serde_json::Map::new();
    let ledger_change = agy_plugins
        .config_changes(
            &serde_json::json!({}),
            &mut plugin_saved,
            &crate::resources::plugins::PluginRequest {
                target: plugin_target,
                action: "disable".into(),
                source: "probe-kit".into(),
                baseline: String::new(),
                trusted: false,
            },
        )
        .unwrap();
    assert_eq!(
        ledger_change[0].path,
        vec![
            "plugins".to_string(),
            "probe-kit".to_string(),
            "enabled".to_string()
        ]
    );
    assert_eq!(ledger_change[0].value, Some(serde_json::json!(false)));
    assert_eq!(
        agy_plugins
            .command_args("install", "/tmp/probe-kit", false)
            .unwrap(),
        [
            "plugin".to_string(),
            "install".to_string(),
            "/tmp/probe-kit".to_string()
        ]
    );
    assert_eq!(
        agy_plugins
            .command_args("uninstall", "probe-kit", false)
            .unwrap(),
        ["plugin".to_string(), "uninstall".to_string(), "probe-kit".to_string()]
    );
    // The plugin-root hooks.json is the one editable bundled resource: the
    // adapter declares the kind, owns the schema check that runs before any
    // write, and parses its named-hooks detail rows itself (the committed
    // 1.5.9 sample is the contract).
    assert_eq!(agy_plugins.editable_resource_kinds(), ["hooks"]);
    let hooks_text = std::fs::read_to_string(std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../tests/fixtures/native/antigravity-cli-1.5.9/plugin/hooks.json")).unwrap();
    assert!(agy_plugins.validate_resource_text("hooks", &hooks_text).is_ok());
    assert!(agy_plugins
        .validate_resource_text("hooks", "{\"a\":{\"NotAnEvent\":[]}}")
        .unwrap_err()
        .contains("不支持的事件"));
    assert!(agy_plugins.validate_resource_text("hooks", "{not json").is_err());
    assert!(agy_plugins
        .validate_resource_text(
            "hooks",
            "{\"a\":{\"PreToolUse\":[{\"matcher\":\"x\",\"hooks\":[{\"type\":\"http\"}]}]}}"
        )
        .is_err());
    // Undeclared kinds are refused even for a valid hooks document.
    assert!(agy_plugins.validate_resource_text("agents", &hooks_text).is_err());
    let hooks_document: serde_json::Value = serde_json::from_str(&hooks_text).unwrap();
    let rows = agy_plugins
        .hooks_items(&hooks_document, "/plugins/probe/hooks.json")
        .unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].name, "fixture-plugin-hook");
    assert_eq!(rows[0].description.as_deref(), Some("PostToolUse"));
    // A Claude-style wrapper document goes back to the shared generic parser.
    assert!(agy_plugins
        .hooks_items(&serde_json::json!({"hooks": {"Stop": []}}), "/p/hooks.json")
        .is_none());
    // Every other CLI keeps declaring no editable plugin resources, so their
    // packages stay read-only exactly as before.
    for tool in ["cursor", "kiro", "codex"] {
        assert!(
            registry
                .get(tool)
                .and_then(|adapter| adapter.plugins())
                .map(|port| port.editable_resource_kinds().is_empty())
                .unwrap_or(true),
            "{tool} 不应新增可编辑插件资源"
        );
    }
    // Rules (1.5.9 evidence run, evidence/rules.json): the single-file port
    // manages the hierarchical AGENTS.md standard on both scopes and the
    // catalog covers global (~/.gemini/config/rules/) and project
    // (.agents/rules/) trigger rules plus hierarchical AGENTS.md/GEMINI.md
    // entries — the adapter-declared widening of the shared catalog policy.
    // Only the .md directory kinds are removable/toggleable; hierarchical
    // documents stay edit-only.
    assert_eq!(
        antigravity
            .rule_path(crate::native::adapter::Scope::Global, home, None)
            .unwrap(),
        home.join(".gemini").join("config").join("AGENTS.md")
    );
    assert_eq!(
        antigravity
            .rule_path(crate::native::adapter::Scope::Project, home, Some(work))
            .unwrap(),
        work.join("AGENTS.md")
    );
    assert_eq!(
        antigravity.remote_rule_relative(crate::native::adapter::Scope::Global).as_deref(),
        Some(".gemini/config/AGENTS.md")
    );
    assert!(antigravity.uses_rule_catalog(crate::native::adapter::Scope::Global));
    assert!(antigravity.uses_rule_catalog(crate::native::adapter::Scope::Project));
    let agy_rules = &antigravity.descriptor().management.rules;
    assert!(agy_rules.global && agy_rules.project && agy_rules.catalog);
    assert!(agy_rules.catalog_global, "agy 目录规则覆盖全局范围");
    let agy_md_policy = antigravity.rule_kind_policy("md");
    assert!(agy_md_policy.removable && agy_md_policy.toggleable);
    for kind in ["agents", "gemini"] {
        let policy = antigravity.rule_kind_policy(kind);
        assert!(!policy.removable && !policy.toggleable, "agy {kind} 只编辑");
    }
    // Memory (1.5.9 evidence run, evidence/memory.json — verdict absent,
    // confirming the 1.3.1 finding): no editable native store exists, so no
    // management entry publishes and the recorded reason reaches the
    // descriptor, keeping the shared memory tab unavailable-with-reason
    // instead of hidden (session brain/ trees, transcripts, implicit data
    // and cloud summaries are never treated as memory).
    assert!(antigravity.memory().is_some());
    assert!(antigravity.published_memory().is_none());
    let agy_descriptor = antigravity.descriptor();
    assert!(agy_descriptor.management.memory.is_none());
    assert_eq!(
        agy_descriptor.management.memory_reason,
        crate::adapters::antigravity::memory::UNVERIFIED_REASON
    );
    // kiro (official docs + real local install %LOCALAPPDATA%\kiro-cli,
    // 2.34.2/V3): cli.json editing, --resume-id, dual-scope MCP, Skills
    // (~/.kiro/skills + .kiro/skills), agents (~/.kiro/agents + .kiro/agents
    // .md/.json), steering rules (~/.kiro/steering + .kiro/steering, managed
    // AGENTS.md, mapped workspace-roots permissions.yaml), powers
    // (~/.kiro/powers, storage verified by a local install probe), legacy +
    // sess_ + V3 workspace-hash session index with contextUsage percent
    // usage; no session format carries token fields, so that recorded reason
    // stays; KIRO_API_KEY is the frozen env channel.
    let kiro = registry.get("kiro").unwrap();
    assert!(kiro.supports_skills());
    assert!(kiro.configuration().is_none());
    assert!(kiro.agents().is_some_and(|port| port.capability().supported));
    assert!(kiro
        .plugins()
        .is_some_and(|port| port.capability().actions.contains(&"install")));
    let kiro_management = &kiro.descriptor().management;
    assert!(kiro_management.skills);
    assert!(kiro_management.agents);
    assert!(kiro_management.rules.global && kiro_management.rules.project);
    // Rules policy pins: the steering catalog stays project-scope only and
    // the kind policy keeps the historical mdc-only delete/toggle whitelist
    // — kiro's declarations are unchanged by the shared policy extension.
    assert!(!kiro.uses_rule_catalog(crate::native::adapter::Scope::Global));
    assert!(!kiro_management.rules.catalog_global);
    let kiro_mdc = kiro.rule_kind_policy("mdc");
    assert!(kiro_mdc.removable && kiro_mdc.toggleable);
    for kind in ["md", "permissions"] {
        let policy = kiro.rule_kind_policy(kind);
        assert!(!policy.removable && !policy.toggleable, "kiro {kind} 不可删除/启停");
    }
    assert!(kiro_management.plugins);
    assert!(kiro.descriptor().yolo_available);
    assert!(kiro
        .launch_args(Some("abc123"), crate::adapters::LaunchMode::Normal)
        .is_ok());
    assert_eq!(
        kiro.auth_env_name(&env_key_connection()).as_deref(),
        Some("KIRO_API_KEY")
    );
    assert!(kiro.descriptor().history.reason.contains("无 token 字段"));
    assert!(kiro
        .native_files(
            crate::native::adapter::Scope::Project,
            home,
            Some(work),
            true
        )
        .is_empty());
    // Truthful per-client config locations from 02 ADR-2 evidence.
    let suffix = |id: &str, role: &str| -> String {
        let adapter = registry.get(id).unwrap();
        adapter
            .native_files(crate::native::adapter::Scope::Global, home, None, true)
            .into_iter()
            .find(|file| file.role == role)
            .unwrap_or_else(|| panic!("{id} 缺少 {role} 角色"))
            .path
            .replace('\\', "/")
    };
    assert!(suffix("mimo_code", "settings").ends_with(".config/mimocode/mimocode.jsonc"));
    assert!(suffix("mimo_code", "tui").ends_with(".config/mimocode/tui.json"));
    assert!(suffix("cline", "settings").ends_with(".cline/global-settings.json"));
    assert!(suffix("devin", "settings").ends_with("devin/config.json"));
    assert!(suffix("command_code", "config").ends_with(".commandcode/config.json"));
    assert!(suffix("command_code", "settings").ends_with(".commandcode/settings.json"));
    assert!(suffix("antigravity", "settings").ends_with(".gemini/antigravity-cli/settings.json"));
    assert!(suffix("kiro", "settings").ends_with(".kiro/settings/cli.json"));
}

const REGISTERED_TOOL_IDS: [&str; 2] = ["cursor", "minimax_code"];

#[test]
fn cursor_and_minimax_code_register_default_off_and_hide_the_unchecked_one() {
    let registry = Registry::builtins();
    for id in REGISTERED_TOOL_IDS {
        assert!(registry.get(id).is_some(), "{id} 应注册进内置注册表");
        assert!(CliId::from_stable_id(id).is_none(), "{id} 不得进入枚举");
        assert_eq!(
            registry
                .descriptors()
                .iter()
                .filter(|item| item.id == id)
                .count(),
            1,
            "{id} 描述符应恰好一条"
        );
    }
    assert!(registry.get("agent").is_none());
    assert!(registry.get("mmx").is_none());
    assert!(registry.get("mcode").is_none());
    assert!(registry.get("minimax").is_none());
    let defaults = Preferences::default();
    assert_eq!(defaults.managed_tools, CliId::ALL.to_vec());
    for id in REGISTERED_TOOL_IDS {
        assert!(!defaults.managed_tool_ids().iter().any(|item| item == id));
    }

    let registered = |id: &str| registry.get(id).is_some();
    let mut preferences = Preferences::default();
    let mut only_cursor = legacy_ids();
    only_cursor.push("cursor".into());
    preferences
        .set_registered_managed(&only_cursor, registered)
        .unwrap();
    assert_eq!(preferences.managed_tools, CliId::ALL.to_vec());
    assert_eq!(preferences.unknown_managed_tools(), &["cursor".to_string()]);
    assert!(!preferences
        .managed_tool_ids()
        .iter()
        .any(|id| id == "minimax_code"));

    let mut only_code = legacy_ids();
    only_code.push("minimax_code".into());
    preferences
        .set_registered_managed(&only_code, registered)
        .unwrap();
    assert_eq!(
        preferences.unknown_managed_tools(),
        &["minimax_code".to_string()]
    );
    assert!(!preferences
        .managed_tool_ids()
        .iter()
        .any(|id| id == "cursor"));

    let temp = tempfile::tempdir().unwrap();
    let cursor_file = temp.path().join(".cursor").join("mcp.json");
    let code_file = temp.path().join(".minimax").join("config.yaml");
    std::fs::create_dir_all(cursor_file.parent().unwrap()).unwrap();
    std::fs::create_dir_all(code_file.parent().unwrap()).unwrap();
    std::fs::write(&cursor_file, "{\"mcpServers\":{}}").unwrap();
    std::fs::write(&code_file, "defaultModel: MiniMax-M2\n").unwrap();
    preferences
        .set_registered_managed(&legacy_ids(), registered)
        .unwrap();
    assert!(preferences.unknown_managed_tools().is_empty());
    assert_eq!(
        std::fs::read_to_string(&cursor_file).unwrap(),
        "{\"mcpServers\":{}}"
    );
    assert_eq!(
        std::fs::read_to_string(&code_file).unwrap(),
        "defaultModel: MiniMax-M2\n"
    );
}

#[test]
fn cursor_and_minimax_code_stay_separate_from_the_minimax_quota_provider() {
    let registry = Registry::builtins();
    let home = Path::new("/home/example");
    let cursor = registry.get("cursor").unwrap();
    assert_eq!(cursor.id(), "cursor");
    assert_eq!(cursor.command(), "cursor");
    assert_eq!(cursor.launch_form(), crate::adapters::LaunchForm::Desktop);
    assert!(cursor.official_usage().is_none());
    assert!(cursor.accounts().is_none());
    assert!(cursor.descriptor().login.is_none());
    assert!(!cursor.descriptor().yolo_available);
    assert!(cursor.descriptor().management.mcp);
    assert!(cursor.supports_skills());
    assert!(cursor.agents().is_some());
    assert!(cursor.plugins().is_some());
    assert!(!cursor.descriptor().management.project_plugins);
    assert!(!cursor.descriptor().management.rules.global);
    assert!(cursor.descriptor().management.rules.project);
    assert!(cursor.descriptor().management.rules.catalog);
    // Rules policy pins: the .cursor catalog stays project-scope only and
    // keeps the historical mdc-only delete/toggle whitelist.
    assert!(!cursor.uses_rule_catalog(crate::native::adapter::Scope::Global));
    assert!(!cursor.descriptor().management.rules.catalog_global);
    let cursor_mdc = cursor.rule_kind_policy("mdc");
    assert!(cursor_mdc.removable && cursor_mdc.toggleable);
    for kind in ["agents", "inert"] {
        let policy = cursor.rule_kind_policy(kind);
        assert!(!policy.removable && !policy.toggleable, "cursor {kind} 不可删除/启停");
    }
    assert_eq!(cursor.descriptor().history.state, "available");
    assert!(cursor.descriptor().resume.state == "unsupported");
    assert!(cursor.history_supported());
    assert!(cursor.history_sources(home).unwrap().is_empty());
    assert!(cursor
        .native_files(crate::native::adapter::Scope::Global, home, None, true)
        .is_empty());
    assert!(cursor.install_command().is_none());
    assert!(cursor.npm_install_command().is_none());
    assert!(!cursor.node_required_when_missing());
    assert!(!cursor.version_identity("agent", "cursor 1.0.0"));
    assert!(!cursor.version_identity("cursor", "1.0.0"));
    assert!(cursor
        .launch_args(None, crate::adapters::LaunchMode::Normal)
        .unwrap()
        .is_empty());
    assert!(cursor
        .launch_args(Some("session"), crate::adapters::LaunchMode::Normal)
        .is_err());
    assert!(cursor
        .launch_args(None, crate::adapters::LaunchMode::Yolo)
        .is_err());
    let cursor_directory = Path::new("/work/p");
    let cursor_args = cursor.desktop_launch_args(cursor_directory).unwrap();
    assert_eq!(cursor_args, vec![cursor_directory.display().to_string()]);
    assert_eq!(cursor_args.len(), 1);
    assert!(!cursor_args[0].starts_with('-'));
    assert!(!cursor_args[0].to_ascii_lowercase().contains("agent"));
    assert_eq!(
        cursor
            .connection_policy(crate::native::adapter::Scope::Global)
            .api_key
            .state,
        "unsupported"
    );
    assert!(cursor
        .connection_documents(&env_key_connection(), crate::native::adapter::Scope::Global)
        .is_err());

    let code = registry.get("minimax_code").unwrap();
    assert_eq!(code.id(), "minimax_code");
    assert_eq!(code.command(), "mcode");
    assert_ne!(code.id(), "minimax");
    assert_ne!(code.id(), "mimo_code");
    assert_eq!(code.launch_form(), crate::adapters::LaunchForm::Terminal);
    assert!(code.official_usage().is_some());
    assert!(code.accounts().is_some());
    assert!(code.descriptor().login.is_some());
    assert!(code.descriptor().management.agents);
    assert!(code.supports_mcp());
    assert!(code.supports_skills());
    assert!(code.history_supported());
    assert_eq!(code.descriptor().history.state, "available");
    assert!(code.descriptor().history.reason.contains("不显示 0"));
    assert!(code.history_sources(home).unwrap().is_empty());
    assert!(code
        .native_files(crate::native::adapter::Scope::Global, home, None, true)
        .is_empty());
    assert!(code.install_command().unwrap().contains(if cfg!(windows) { "install.ps1" } else { "install.sh" }));
    assert!(code.npm_install_command().unwrap().contains("@minimax-ai/code@latest"));
    assert_eq!(code.upgrade_command("native").as_deref(), Some("mcode update"));
    assert!(!code.node_required_when_missing());
    assert!(!code.version_identity("mmx", "1.0.0"));
    assert!(!code.version_identity("mcode", "mcode 1.0.0"));
    assert!(code.version_identity("mcode", "0.6.8"));
    assert!(code
        .launch_args(None, crate::adapters::LaunchMode::Normal)
        .unwrap()
        .is_empty());
    let session = code
        .launch_args(Some("1"), crate::adapters::LaunchMode::Normal)
        .unwrap();
    assert_eq!(session, vec!["--session".to_string(), "1".to_string()]);
    assert!(!session.iter().any(|arg| arg == "--continue"));
    assert!(code
        .launch_args(None, crate::adapters::LaunchMode::Yolo)
        .is_err());
    assert!(code
        .connection_documents(&env_key_connection(), crate::native::adapter::Scope::Global)
        .is_err());

    let providers = crate::adapters::providers::ProviderRegistry::builtins();
    assert_eq!(providers.get("minimax").unwrap().id(), "minimax");
    assert!(providers.get("minimax_code").is_err());
    assert!(providers.get("mcode").is_err());
    assert!(providers.get("cursor").is_err());
    let preset = providers
        .presets()
        .into_iter()
        .find(|item| item.id == "minimax-cn-token-plan")
        .expect("minimax preset");
    match &preset.config.program {
        crate::usage::QueryProgram::Builtin {
            provider,
            template_version,
        } => {
            assert_eq!(provider, "minimax");
            assert_eq!(
                *template_version,
                crate::adapters::providers::BUILTIN_TEMPLATE_VERSION
            );
        }
        other => panic!("minimax 额度预设被改挂：{other:?}"),
    }
    let script = providers.script(&preset.config).expect("minimax query");
    assert!(script.contains("function minimaxEpoch"));
    for preset in providers.presets() {
        if let crate::usage::QueryProgram::Builtin { provider, .. } = preset.config.program {
            assert_ne!(provider, "mcode");
            assert_ne!(provider, "minimax_code");
            assert_ne!(provider, "cursor");
        }
    }
}

const PRODUCTION_IDS: [&str; 18] = [
    "codex",
    "claude_code",
    "grok",
    "pi",
    "open_code",
    "zcode",
    "qoder_cn",
    "kimi_code",
    "deepseek",
    "codebuddy",
    "mimo_code",
    "cline",
    "devin",
    "command_code",
    "antigravity",
    "kiro",
    "cursor",
    "minimax_code",
];

#[derive(Clone, Copy)]
enum MemoryFixtureKind {
    Project,
    GlobalReadOnly,
    SessionsOnly,
    Unverified,
    UnresolvedDirectory,
    MissingScope,
    MissingOperation,
    ReasonBlocksEntry,
}

struct MemoryFixture {
    kind: MemoryFixtureKind,
}

const PROJECT_OPS: &[crate::adapters::memory::MemoryOperation] = &[
    crate::adapters::memory::MemoryOperation::List,
    crate::adapters::memory::MemoryOperation::Open,
    crate::adapters::memory::MemoryOperation::Create,
    crate::adapters::memory::MemoryOperation::Edit,
    crate::adapters::memory::MemoryOperation::Delete,
    crate::adapters::memory::MemoryOperation::MasterSwitch,
    crate::adapters::memory::MemoryOperation::ItemEnable,
];
const READ_OPS: &[crate::adapters::memory::MemoryOperation] = &[
    crate::adapters::memory::MemoryOperation::List,
    crate::adapters::memory::MemoryOperation::Open,
];
const PROJECT_TARGETS: &[crate::adapters::memory::MemoryTargetDimension] =
    &[crate::adapters::memory::MemoryTargetDimension::Project];
const ACCOUNT_TARGETS: &[crate::adapters::memory::MemoryTargetDimension] =
    &[crate::adapters::memory::MemoryTargetDimension::Account];

impl MemoryFixture {
    fn declaration(&self) -> crate::adapters::memory::MemoryDeclaration {
        use crate::adapters::memory::{MemoryDeclaration, MemoryScope};
        match self.kind {
            MemoryFixtureKind::Project => MemoryDeclaration {
                scope: MemoryScope { global: false, project: true },
                targets: PROJECT_TARGETS,
                operations: PROJECT_OPS,
                unverified_reason: "",
                limitation: "",
                binds_account: false,
            },
            MemoryFixtureKind::GlobalReadOnly => MemoryDeclaration {
                scope: MemoryScope { global: true, project: false },
                targets: ACCOUNT_TARGETS,
                operations: READ_OPS,
                unverified_reason: "",
                limitation: "只读存储，不能新建、编辑、删除或启停",
                binds_account: true,
            },
            MemoryFixtureKind::SessionsOnly => MemoryDeclaration::unverified("只有会话存储，不是记忆"),
            MemoryFixtureKind::Unverified => MemoryDeclaration::unverified("尚未核实独立记忆存储"),
            MemoryFixtureKind::UnresolvedDirectory => MemoryDeclaration {
                scope: MemoryScope { global: false, project: true },
                targets: PROJECT_TARGETS,
                operations: READ_OPS,
                unverified_reason: "",
                limitation: "",
                binds_account: false,
            },
            MemoryFixtureKind::MissingScope => MemoryDeclaration {
                scope: MemoryScope { global: false, project: false },
                targets: &[],
                operations: READ_OPS,
                unverified_reason: "",
                limitation: "",
                binds_account: false,
            },
            MemoryFixtureKind::MissingOperation => MemoryDeclaration {
                scope: MemoryScope { global: true, project: false },
                targets: &[],
                operations: &[],
                unverified_reason: "",
                limitation: "",
                binds_account: false,
            },
            MemoryFixtureKind::ReasonBlocksEntry => MemoryDeclaration {
                scope: MemoryScope { global: true, project: false },
                targets: ACCOUNT_TARGETS,
                operations: READ_OPS,
                unverified_reason: "位置尚未核实",
                limitation: "",
                binds_account: true,
            },
        }
    }
}

impl crate::adapters::memory::MemoryAdapter for MemoryFixture {
    fn declaration(&self) -> crate::adapters::memory::MemoryDeclaration {
        MemoryFixture::declaration(self)
    }

    fn directory(
        &self,
        scope: crate::native::adapter::Scope,
        home: &Path,
        project: Option<&Path>,
    ) -> Result<std::path::PathBuf, String> {
        match self.kind {
            MemoryFixtureKind::UnresolvedDirectory => Err("记忆目录当前不可用".into()),
            _ => Ok(match scope {
                crate::native::adapter::Scope::Project => project.unwrap_or(home),
                crate::native::adapter::Scope::Global => home,
            }
            .join("fixture-memory")),
        }
    }
}

impl crate::adapters::CliAdapter for MemoryFixture {
    fn id(&self) -> &'static str {
        match self.kind {
            MemoryFixtureKind::Project => "fixture_project_memory",
            MemoryFixtureKind::GlobalReadOnly => "fixture_global_memory",
            MemoryFixtureKind::SessionsOnly => "fixture_sessions_only",
            MemoryFixtureKind::Unverified => "fixture_unverified_memory",
            MemoryFixtureKind::UnresolvedDirectory => "fixture_memory_unresolved",
            MemoryFixtureKind::MissingScope => "fixture_memory_no_scope",
            MemoryFixtureKind::MissingOperation => "fixture_memory_no_operation",
            MemoryFixtureKind::ReasonBlocksEntry => "fixture_memory_reason_blocks",
        }
    }
    fn name(&self) -> &'static str { self.id() }
    fn command(&self) -> &'static str { "fixture-memory" }
    fn npm_package(&self) -> &'static str { "" }
    fn version_identity(&self, _basename: &str, _output: &str) -> bool { false }
    fn native_files(
        &self,
        _scope: crate::native::adapter::Scope,
        _home: &Path,
        _project: Option<&Path>,
        _known: bool,
    ) -> Vec<crate::native::adapter::NativeFile> {
        Vec::new()
    }
    fn interface_formats(&self) -> &'static [&'static str] { &[] }
    fn file_kind(&self, _role: &str) -> Result<crate::native::format::FileKind, String> {
        Err("夹具不提供原生文件".into())
    }
    fn connection_documents(
        &self,
        _connection: &crate::native::profile::Connection,
        _scope: crate::native::adapter::Scope,
    ) -> Result<std::collections::BTreeMap<String, serde_json::Value>, String> {
        Ok(std::collections::BTreeMap::new())
    }
    fn write_connection_secret(
        &self,
        _profile: &crate::native::profile::RegisteredProfile,
        _scope: crate::native::adapter::Scope,
        _credentials: &dyn crate::credentials::CredentialStore,
        _secrets: &mut crate::native::apply::NativeSecrets,
    ) -> Result<(), String> {
        Ok(())
    }
    fn has_native_secret(&self, _role: &str, _root: &serde_json::Value) -> bool { false }
    fn inspect_values(
        &self,
        _settings: &serde_json::Value,
        _local_settings: &serde_json::Value,
        _models: &serde_json::Value,
    ) -> crate::adapters::InspectionFields {
        crate::adapters::InspectionFields::default()
    }
    fn launch_args(
        &self,
        _session: Option<&str>,
        _mode: crate::adapters::LaunchMode,
    ) -> Result<Vec<String>, String> {
        Ok(Vec::new())
    }
    fn install_guidance(&self) -> (&'static str, &'static str) { ("", "") }
    fn history_supported(&self) -> bool {
        matches!(self.kind, MemoryFixtureKind::SessionsOnly)
    }
    fn memory(&self) -> Option<&dyn crate::adapters::memory::MemoryAdapter> {
        match self.kind {
            MemoryFixtureKind::SessionsOnly => None,
            _ => Some(self),
        }
    }
}

#[test]
fn builtin_memory_declarations_follow_the_three_state_publication_contract() {
    use crate::adapters::memory::{MemoryOperation, MemoryScope, MemoryTargetDimension};

    let registry = Registry::builtins();
    for id in PRODUCTION_IDS {
        assert!(registry.get(id).is_some(), "{id} 应已注册");
    }
    // Every builtin implements the memory port and carries a recorded verdict
    // (2026-10-19 adapter-verdict-coverage). A complete declaration must
    // publish an entry whose scope, targets, and operations match the
    // declaration; a non-empty unverified reason must keep the verdict off
    // the descriptor and out of its serialized form.
    for adapter in registry.iter() {
        let port = adapter
            .memory()
            .unwrap_or_else(|| panic!("{} 应实现记忆端口并带结论声明", adapter.id()));
        let declaration = port.declaration();
        let descriptor = adapter.descriptor();
        if declaration.unverified_reason.trim().is_empty() {
            assert!(
                declaration.scope.declared(),
                "{} 完整声明必须声明记忆范围",
                adapter.id()
            );
            assert!(
                !declaration.operations.is_empty(),
                "{} 完整声明必须声明操作集",
                adapter.id()
            );
            let published = descriptor
                .management
                .memory
                .unwrap_or_else(|| panic!("{} 完整声明应发布记忆入口", adapter.id()));
            assert_eq!(
                descriptor.management.memory_reason, "",
                "{} 发布记忆入口时不应再记录不可用原因",
                adapter.id()
            );
            assert_eq!(published.scope, declaration.scope, "{}", adapter.id());
            assert_eq!(
                published.targets,
                declaration.targets.to_vec(),
                "{}",
                adapter.id()
            );
            assert_eq!(
                published.operations,
                declaration.operations.to_vec(),
                "{}",
                adapter.id()
            );
        } else {
            assert!(
                descriptor.management.memory.is_none(),
                "{} 原因非空不应发布记忆入口",
                adapter.id()
            );
            let json = serde_json::to_value(&descriptor).unwrap();
            assert!(
                json["management"].get("memory").is_none(),
                "{} 的描述符不应序列化记忆入口",
                adapter.id()
            );
        }
    }

    // Third publication state — unpublished with the recorded reason on the
    // descriptor: the antigravity absence verdict (1.3.1 finding confirmed by
    // the 1.5.9 evidence run) keeps the entry off the descriptor while
    // `memory_reason` carries the text, so the shared tab renders
    // unavailable-with-reason instead of hiding (the kiro tab already works
    // this way; antigravity joins it with a confirmed-absence verdict).
    let antigravity = registry.get("antigravity").unwrap();
    assert!(antigravity.memory().is_some());
    assert!(antigravity.published_memory().is_none());
    let agy_descriptor = antigravity.descriptor();
    assert!(agy_descriptor.management.memory.is_none());
    assert_eq!(
        agy_descriptor.management.memory_reason,
        crate::adapters::antigravity::memory::UNVERIFIED_REASON
    );
    let agy_json = serde_json::to_value(&agy_descriptor).unwrap();
    assert!(agy_json["management"].get("memory").is_none());
    assert_eq!(
        agy_json["management"]["memoryReason"],
        crate::adapters::antigravity::memory::UNVERIFIED_REASON
    );
    // The serialized reason keeps the truthful history: original finding,
    // confirmation line, and the not-memory boundary.
    let agy_reason = agy_json["management"]["memoryReason"].as_str().unwrap();
    assert!(agy_reason.contains("1.3.1") && agy_reason.contains("1.5.9"));
    assert!(agy_reason.contains("云端协议"));
    assert!(agy_reason.contains("会话产物"));

    static PROJECT: MemoryFixture = MemoryFixture { kind: MemoryFixtureKind::Project };
    static GLOBAL: MemoryFixture = MemoryFixture { kind: MemoryFixtureKind::GlobalReadOnly };
    static SESSIONS: MemoryFixture = MemoryFixture { kind: MemoryFixtureKind::SessionsOnly };
    static UNVERIFIED: MemoryFixture = MemoryFixture { kind: MemoryFixtureKind::Unverified };
    static UNRESOLVED: MemoryFixture = MemoryFixture { kind: MemoryFixtureKind::UnresolvedDirectory };
    static NO_SCOPE: MemoryFixture = MemoryFixture { kind: MemoryFixtureKind::MissingScope };
    static NO_OPERATION: MemoryFixture = MemoryFixture { kind: MemoryFixtureKind::MissingOperation };
    static REASON_BLOCKS: MemoryFixture = MemoryFixture { kind: MemoryFixtureKind::ReasonBlocksEntry };
    let fixtures = Registry::with_adapters(vec![
        &PROJECT,
        &GLOBAL,
        &SESSIONS,
        &UNVERIFIED,
        &UNRESOLVED,
        &NO_SCOPE,
        &NO_OPERATION,
        &REASON_BLOCKS,
    ])
    .unwrap();

    let project = fixtures.get("fixture_project_memory").unwrap().descriptor().management.memory.unwrap();
    let global = fixtures.get("fixture_global_memory").unwrap().descriptor().management.memory.unwrap();
    assert_eq!(project.scope, MemoryScope { global: false, project: true });
    assert_eq!(global.scope, MemoryScope { global: true, project: false });
    assert_eq!(project.targets, vec![MemoryTargetDimension::Project]);
    assert_eq!(global.targets, vec![MemoryTargetDimension::Account]);
    assert_eq!(project.operations, PROJECT_OPS);
    assert_eq!(global.operations, vec![MemoryOperation::List, MemoryOperation::Open]);
    assert_ne!(project.scope, global.scope);
    assert_ne!(project.targets, global.targets);
    assert_ne!(project.operations, global.operations);
    for operation in [
        MemoryOperation::Create,
        MemoryOperation::Edit,
        MemoryOperation::Delete,
        MemoryOperation::MasterSwitch,
        MemoryOperation::ItemEnable,
    ] {
        assert!(project.operations.contains(&operation), "可写夹具应声明 {operation:?}");
        assert!(!global.operations.contains(&operation), "只读夹具不应声明 {operation:?}");
    }
    assert!(global.limitation.contains("只读"));
    assert!(project.limitation.is_empty());
    let project_port = fixtures.get("fixture_project_memory").unwrap().memory().unwrap().declaration();
    let global_port = fixtures.get("fixture_global_memory").unwrap().memory().unwrap().declaration();
    assert!(!project_port.binds_account);
    assert!(global_port.binds_account);
    let home = Path::new("fixture-home");
    let project = Path::new("fixture-project");
    let resolved = fixtures
        .get("fixture_project_memory")
        .unwrap()
        .memory()
        .unwrap()
        .directory(crate::native::adapter::Scope::Project, home, Some(project))
        .unwrap();
    assert_eq!(resolved, project.join("fixture-memory"));
    let global_resolved = fixtures
        .get("fixture_global_memory")
        .unwrap()
        .memory()
        .unwrap()
        .directory(crate::native::adapter::Scope::Global, home, None)
        .unwrap();
    assert_eq!(global_resolved, home.join("fixture-memory"));

    let sessions = fixtures.get("fixture_sessions_only").unwrap();
    assert!(sessions.history_supported());
    assert_eq!(sessions.descriptor().history.state, "available");
    assert!(sessions.memory().is_none());
    assert!(sessions.descriptor().management.memory.is_none());

    let unverified = fixtures.get("fixture_unverified_memory").unwrap();
    let declaration = unverified.memory().unwrap().declaration();
    assert_eq!(declaration.unverified_reason, "尚未核实独立记忆存储");
    assert!(!declaration.scope.declared());
    assert!(declaration.operations.is_empty());
    assert!(unverified.descriptor().management.memory.is_none());
    let json = serde_json::to_value(unverified.descriptor()).unwrap();
    assert!(json["management"].get("memory").is_none());
    assert!(!json.to_string().contains("尚未核实"));

    // A complete declaration still publishes; an unresolvable directory is a
    // per-target runtime outcome reported by directory(), not a hidden entry.
    let unresolved = fixtures.get("fixture_memory_unresolved").unwrap();
    assert!(unresolved.memory().is_some(), "夹具仍有记忆端口");
    assert!(unresolved.descriptor().management.memory.is_some(), "完整声明仍发布记忆入口");
    assert_eq!(
        unresolved
            .memory()
            .unwrap()
            .directory(crate::native::adapter::Scope::Project, home, Some(project))
            .unwrap_err(),
        "记忆目录当前不可用"
    );

    for id in [
        "fixture_memory_no_scope",
        "fixture_memory_no_operation",
        "fixture_memory_reason_blocks",
    ] {
        let adapter = fixtures.get(id).unwrap();
        assert!(adapter.memory().is_some(), "{id} 仍有记忆端口");
        assert!(adapter.descriptor().management.memory.is_none(), "{id} 不应出现记忆入口");
    }
    assert_eq!(
        fixtures.get("fixture_memory_reason_blocks").unwrap().memory().unwrap().declaration().unverified_reason,
        "位置尚未核实"
    );
}

/// oh-my-pi (OMP) is an independent fork, not a Pi alias. It registers with a
/// non-enumerated stable id (default off), exposes only the lifecycle evidence
/// delivered first, and keeps every undelivered capability explicitly absent
/// with a recorded reason. Pi's own registration and resume flag stay intact.
#[test]
fn omp_registers_default_off_with_verified_lifecycle_only() {
    let registry = Registry::builtins();
    let omp = registry.get("omp").expect("OMP 应注册进内置注册表");
    assert!(registry.get("oh-my-pi").is_none(), "不得出现重复产品别名");
    assert!(CliId::from_stable_id("omp").is_none(), "omp 不得进入枚举");
    assert_eq!(omp.command(), "omp");
    assert_eq!(omp.npm_package(), "@oh-my-pi/pi-coding-agent");
    assert_ne!(omp.command(), "pi");
    assert_ne!(omp.npm_package(), "pi");
    let defaults = Preferences::default();
    assert_eq!(defaults.managed_tools, CliId::ALL.to_vec());
    assert!(!defaults.managed_tool_ids().iter().any(|id| id == "omp"));

    // Non-enumerated ids flow through the existing unknown-managed channel.
    let registered = |id: &str| registry.get(id).is_some();
    let mut preferences = Preferences::default();
    let mut ids = legacy_ids();
    ids.push("omp".into());
    preferences
        .set_registered_managed(&ids, registered)
        .unwrap();
    assert_eq!(preferences.managed_tools, CliId::ALL.to_vec());
    assert_eq!(preferences.unknown_managed_tools(), &["omp".to_string()]);

    // OMP's own resume contract: --resume/--continue, never Pi's --session.
    assert_eq!(
        omp.launch_args(Some("ses_01H"), crate::adapters::LaunchMode::Normal)
            .unwrap(),
        ["--resume", "ses_01H"]
    );
    assert_eq!(
        omp.resume_latest_args(crate::adapters::LaunchMode::Normal)
            .unwrap(),
        ["--continue"]
    );
    assert!(omp
        .launch_args(None, crate::adapters::LaunchMode::Yolo)
        .is_err());
    assert!(!omp.explicitly_incompatible_launch_version("19.0.0"));
    assert!(!omp.explicitly_incompatible_launch_version("20.3.1"));
    assert!(!omp.explicitly_incompatible_launch_version("18.20.2"));
    assert!(omp.explicitly_incompatible_launch_version("20"));
    assert!(omp.history_resume_version_supported("18.21.0"));
    assert!(omp.history_resume_version_supported("20.1.0"));
    assert!(!omp.history_resume_version_supported("not-a-version"));

    // Capabilities are published only by their owning module. Assert the
    // composition, not a point-in-time delivered/absent snapshot, so a later
    // capability task never has to edit this shared registry proof.
    let descriptor = omp.descriptor();
    assert_eq!(descriptor.configuration.is_some(), omp.configuration().is_some());
    assert_eq!(
        descriptor.management.accounts,
        crate::adapters::omp::accounts::management_visible(omp.accounts())
    );
    assert_eq!(descriptor.management.mcp, omp.supports_mcp());
    assert_eq!(descriptor.management.skills, omp.supports_skills());
    assert_eq!(
        descriptor.management.agents,
        crate::adapters::omp::agents::management_visible(omp.agents())
    );
    assert_eq!(
        descriptor.management.plugins,
        crate::adapters::omp::plugins::management_visible(omp.plugins())
    );
    assert_eq!(
        descriptor.management.project_plugins,
        crate::adapters::omp::plugins::project_visible(omp.plugins())
    );
    assert_eq!(
        descriptor.management.memory.is_some(),
        omp.published_memory().is_some()
    );
    assert_eq!(
        descriptor.management.memory_reason,
        crate::adapters::omp::memory::management_reason()
    );
    let rules = omp.rule_support();
    assert_eq!(descriptor.management.rules.global, rules.global);
    assert_eq!(descriptor.management.rules.project, rules.project);
    assert_eq!(
        descriptor.login.is_some(),
        crate::adapters::omp::accounts::login_capability().is_some()
    );
    assert_eq!(
        descriptor.native_config.state,
        crate::adapters::omp::configuration::facet().state
    );
    assert_eq!(
        descriptor.resources.state,
        crate::adapters::omp::resources_facet().state
    );
    assert_eq!(
        descriptor.history.state,
        crate::adapters::omp::history::facet().state
    );
    assert!(omp.official_usage().is_none());
    assert_eq!(
        omp.native_files(crate::native::adapter::Scope::Global, Path::new("/home/example"), None, true)
            .is_empty(),
        crate::adapters::omp::configuration::native_files(
            crate::native::adapter::Scope::Global,
            Path::new("/home/example"),
            None,
            true
        )
        .is_empty()
    );
    assert_eq!(
        omp.native_files(
            crate::native::adapter::Scope::Project,
            Path::new("/home/example"),
            Some(Path::new("/work/p")),
            true
        )
        .is_empty(),
        crate::adapters::omp::configuration::native_files(
            crate::native::adapter::Scope::Project,
            Path::new("/home/example"),
            Some(Path::new("/work/p")),
            true
        )
        .is_empty()
    );
    let policy = omp.connection_policy(crate::native::adapter::Scope::Global);
    assert_eq!(
        policy.api_key.state,
        crate::adapters::omp::configuration::connection_policy(crate::native::adapter::Scope::Global)
            .api_key
            .state
    );
    assert_eq!(
        policy.provider_address.state,
        crate::adapters::omp::configuration::connection_policy(crate::native::adapter::Scope::Global)
            .provider_address
            .state
    );

    // The verified maintenance surface is adapter-owned: Bun install/update/
    // remove and `omp update`; the precompiled downloader stays undeclared.
    assert_eq!(
        omp.install_command().as_deref(),
        Some("bun add -g @oh-my-pi/pi-coding-agent")
    );
    assert_eq!(
        omp.source_install_command(Some("native")).is_some(),
        cfg!(windows)
    );
    assert_eq!(
        omp.native_install_command().is_some(),
        cfg!(windows),
        "官方预编译安装入口按平台核实"
    );
    assert!(omp.npm_install_command().is_none());
    assert_eq!(
        omp.source_upgrade_command("bun", Some("18.20.2")).as_deref(),
        Some("bun update -g --latest @oh-my-pi/pi-coding-agent")
    );
    assert_eq!(
        omp.source_upgrade_command("native", Some("18.20.2")).as_deref(),
        Some("omp update")
    );
    assert_eq!(
        omp.source_uninstall_command("bun", Some("18.20.2")).as_deref(),
        Some("bun remove -g @oh-my-pi/pi-coding-agent")
    );
    assert!(omp.source_upgrade_command("unknown", Some("18.20.2")).is_none());
    assert!(omp.npm_packages().is_empty(), "未核实 npm 通道，不得参与来源识别");
    assert!(omp.install_guidance().0.contains("can1357/oh-my-pi"));
    // Bun's documented global bin directory is a discovery location; no OMP
    // home directory is guessed before the config task verifies it.
    assert!(omp
        .native_binary_directories(Path::new("/home/example"))
        .contains(&Path::new("/home/example/.bun/bin").to_path_buf()));
    // Bun is the only adapter-named source; standalone stays the shared native
    // channel and an unrelated binary is never mislabelled.
    assert_eq!(
        omp.installation_source(Path::new("/home/example/.bun/bin/omp")),
        Some("bun")
    );
    assert_eq!(omp.installation_source(Path::new("/usr/local/bin/omp")), None);
    assert_eq!(omp.installation_source(Path::new("/usr/local/bin/pi")), None);
    // Missing Bun is reported instead of Node/npm, with the official help link.
    let dependencies = omp.runtime_dependencies(
        "bun",
        false,
        Path::new("/home/example/unrelated-home-without-bun"),
    );
    assert!(!dependencies.is_empty(), "Bun 来源必须报告运行时依赖");
    assert!(dependencies.iter().all(|item| item.name == "Bun"));
    assert!(dependencies
        .iter()
        .all(|item| item.help_url.contains("bun.sh")));

    // Remote resources stay adapter-owned and read-only where OMP only reads.
    let remote = omp.remote_resource_layout();
    assert_eq!(
        remote.mcp.map(|layout| layout.relative),
        Some(".omp/agent/mcp.json")
    );
    assert_eq!(remote.skill_root, Some(".omp/agent/skills"));
    assert_eq!(remote.agent_root, Some(".omp/agent/agents"));
    assert_eq!(remote.agent_extension, Some("md"));
    let published = crate::adapters::PublishedDescriptor::from_adapter(omp);
    assert!(published
        .remote_skill_directories
        .iter()
        .any(|root| root.relative == ".omp/agent/skills" && !root.read_only));
    assert!(published
        .remote_skill_directories
        .iter()
        .any(|root| root.relative == ".omp/agent/managed-skills" && root.read_only));

    // Pi is untouched by the new registration.
    let pi = registry.get("pi").expect("Pi 仍应注册");
    assert_eq!(pi.command(), "pi");
    assert_eq!(pi.npm_package(), "@earendil-works/pi-coding-agent");
    assert_eq!(
        pi.launch_args(Some("session-1"), crate::adapters::LaunchMode::Normal)
            .unwrap(),
        ["--session", "session-1"]
    );
    assert!(pi.accounts().is_some());
    assert!(pi.descriptor().configuration.is_some());
}

#[test]
fn published_management_matches_runtime_ports() {
    for adapter in Registry::builtins().iter() {
        let descriptor = crate::adapters::PublishedDescriptor::from_adapter(adapter);
        let accounts = adapter.accounts().map(|a| a.capability());
        let manual = adapter.native_quota().is_some();
        if manual {
            let native = adapter.accounts().expect("native quota requires a login observer");
            assert!(native.show_native_logins(), "{}", adapter.id());
            assert!(descriptor.descriptor.management.accounts);
        }
        if descriptor.descriptor.management.accounts {
            assert!(accounts.is_some(), "{} missing account port", adapter.id());
        }
        let acp = descriptor.descriptor.acp;
        if acp.state == "supported" {
            assert_eq!(acp.evidence, "interactive", "{}", adapter.id());
        }
        if std::env::var_os("CLIORA_PRINT_CAPABILITIES").is_some() {
            println!("CLIORA_PORTS {}", serde_json::json!({
                "id": adapter.id(),
                "descriptor": descriptor,
                "observer": adapter.accounts().is_some_and(|a| a.show_native_logins()),
                "managed": accounts.is_some_and(|a| a.managed_login),
                "nativeQuota": manual,
                "official": adapter.official_usage().is_some(),
                "remoteHistory": adapter.remote_history_layout().is_some()
            }));
        }
    }
}