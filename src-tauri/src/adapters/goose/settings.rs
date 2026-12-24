use super::*;
use crate::accounts::{AccountCapability, AccountState, NativeContext, NativeLogin};
use crate::adapters::{
    accounts::{native_path, valid_provider, AccountAdapter, AuthExportPolicy},
    native_settings::{self, Setting, Settings},
};
use std::collections::BTreeMap;

fn legacy(root: &Value) -> bool {
    root.get("active_provider").is_none()
        && root.get("providers").is_none()
        && root.get("GOOSE_PROVIDER").is_some()
}
pub fn provider(root: &Value) -> Option<&str> {
    root[if legacy(root) {
        "GOOSE_PROVIDER"
    } else {
        "active_provider"
    }]
    .as_str()
    .filter(|s| valid_provider(s))
}
pub fn model(root: &Value) -> Option<&str> {
    if legacy(root) {
        return root["GOOSE_MODEL"].as_str();
    }
    root["providers"][provider(root)?]["model"].as_str()
}
fn available(root: &Value) -> Vec<String> {
    root["providers"]
        .as_object()
        .into_iter()
        .flatten()
        .filter(|(k, v)| {
            valid_provider(k) && v.is_object() && v["enabled"] != false && v["configured"] != false
        })
        .map(|(k, _)| k.to_owned())
        .collect()
}
pub static SETTINGS: Settings = Settings {
    mcp_table: Some("extensions"),
    fields: &[
        Setting("provider", "当前供应商", "string", &[]),
        Setting("model", "供应商模型", "string", &[]),
        Setting(
            "GOOSE_MODE",
            "工具执行模式",
            "string",
            &["approve", "smart_approve", "auto"],
        ),
        Setting("GOOSE_MAX_TOKENS", "单次回复 Token 上限", "integer", &[]),
        Setting("GOOSE_MAX_TURNS", "最大对话轮数", "integer", &[]),
    ],
    path: |root, id| {
        Some(match id {
            "provider" if legacy(root) => vec!["GOOSE_PROVIDER".into()],
            "provider" => vec!["active_provider".into()],
            "model" if legacy(root) => vec!["GOOSE_MODEL".into()],
            "model" => {
                let name = provider(root)?;
                if !root["providers"][name].is_object() {
                    return None;
                }
                vec!["providers".into(), name.into(), "model".into()]
            }
            _ => vec![id.into()],
        })
    },
    check: |root, id, value| {
        id != "provider"
            || value.as_str().is_some_and(|v| {
                valid_provider(v) && (legacy(root) || available(root).iter().any(|name| name == v))
            })
    },
    choices: available,
};

impl AccountAdapter for Goose {
    fn show_native_logins(&self) -> bool {
        true
    }
    fn auth_export_policy(&self) -> AuthExportPolicy {
        AuthExportPolicy::SharedDatabase
    }
    fn discovery_needs_executable(&self) -> bool {
        false
    }
    fn observation_needs_executable(&self) -> bool {
        false
    }
    fn capability(&self) -> AccountCapability {
        native_settings::read_only(
            self.id(),
            "provider",
            "1.64.0",
            "native_provider",
            self.login_hint(),
        )
    }
    fn native_environment_keys(&self) -> &'static [&'static str] {
        if cfg!(windows) {
            &["GOOSE_PATH_ROOT", "APPDATA"]
        } else {
            &["GOOSE_PATH_ROOT", "XDG_CONFIG_HOME"]
        }
    }
    fn native_context(
        &self,
        home: &Path,
        env: &BTreeMap<String, String>,
    ) -> Result<Option<NativeContext>, String> {
        let root = if env.get("GOOSE_PATH_ROOT").is_some_and(|v| !v.is_empty()) {
            native_path(home, env, "GOOSE_PATH_ROOT", "")?.join("config")
        } else if cfg!(windows) {
            native_path(home, env, "APPDATA", "AppData/Roaming")?.join("Block/goose/config")
        } else {
            native_path(home, env, "XDG_CONFIG_HOME", ".config")?.join("goose")
        };
        Ok(Some(native_settings::context(
            self.id(),
            root,
            "config.yaml",
        )))
    }
    fn discover(
        &self,
        _: Option<&Path>,
        context: &NativeContext,
    ) -> Result<Vec<NativeLogin>, String> {
        let data = native_settings::metadata(context, FileKind::Yaml)?;
        let mut out = Vec::new();
        let active = provider(&data);
        let mut seen = std::collections::BTreeSet::new();
        for name in active.into_iter().chain(
            data["providers"]
                .as_object()
                .into_iter()
                .flat_map(|map| map.keys().map(String::as_str)),
        ) {
            if !valid_provider(name) || !seen.insert(name) {
                continue;
            }
            let record = &data["providers"][name];
            let status = if record["enabled"] == false {
                "已停用"
            } else if record["configured"] == false {
                "尚未配置凭据"
            } else if record["model"].as_str().is_none() && !legacy(&data) {
                "未选择模型"
            } else if record["configured"] == true {
                "已配置，凭据有效性未核验"
            } else {
                "未核验凭据状态"
            };
            let label = if active == Some(name) {
                "当前供应商"
            } else {
                "供应商"
            };
            out.push(NativeLogin {
                provider: name.into(),
                auth_kind: "provider".into(),
                state: AccountState::Unknown,
                identity: None,
                detail: Some(format!("{label} · {status}")),
                managed_account_id: None,
            });
        }
        if out.is_empty() {
            out.push(NativeLogin {
                provider: "provider".into(),
                auth_kind: "provider".into(),
                state: AccountState::SignedOut,
                identity: None,
                detail: Some("未配置供应商，请运行 goose configure 选择模型并配置凭据".into()),
                managed_account_id: None,
            });
        }
        Ok(out)
    }
}
