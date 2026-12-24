use super::*;
use crate::accounts::AccountIdentity;
use crate::accounts::{AccountCapability, AccountState, NativeContext, NativeLogin};
use crate::adapters::{
    accounts::{native_path, valid_provider, AccountAdapter, AuthExportPolicy},
    native_settings::{self, Setting, Settings},
};
use std::collections::BTreeMap;

pub static SETTINGS: Settings = Settings {
    mcp_table: None,
    fields: &[
        Setting("model", "默认模型", "string", &[]),
        Setting(
            "contextTier",
            "上下文窗口",
            "string",
            &["default", "long_context"],
        ),
        Setting("notifications", "任务完成提醒", "boolean", &[]),
        Setting("beep", "需要操作时发出提示音", "boolean", &[]),
        Setting("showReasoning", "显示推理摘要", "boolean", &[]),
        Setting("memory", "允许使用 GitHub 托管的记忆", "boolean", &[]),
    ],
    path: |_, id| Some(vec![id.into()]),
    check: |_, _, _| true,
    choices: |_| vec![],
};

impl AccountAdapter for Copilot {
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
            "github",
            "1.0.129",
            "native_login",
            self.login_hint(),
        )
    }
    fn native_environment_keys(&self) -> &'static [&'static str] {
        &["COPILOT_HOME"]
    }
    fn native_context(
        &self,
        home: &Path,
        environment: &BTreeMap<String, String>,
    ) -> Result<Option<NativeContext>, String> {
        Ok(Some(native_settings::context(
            self.id(),
            native_path(home, environment, "COPILOT_HOME", ".copilot")?,
            "config.json",
        )))
    }
    fn discover(
        &self,
        _: Option<&Path>,
        context: &NativeContext,
    ) -> Result<Vec<NativeLogin>, String> {
        let data = native_settings::metadata(context, FileKind::Jsonc)?;
        let active = data
            .get("lastLoggedInUser")
            .or_else(|| data.get("last_logged_in_user"));
        let users = data
            .get("loggedInUsers")
            .or_else(|| data.get("logged_in_users"))
            .and_then(Value::as_array);
        let mut seen = std::collections::BTreeSet::new();
        let mut logins = Vec::new();
        for user in active.into_iter().chain(users.into_iter().flatten()) {
            let Some(login) = user["login"].as_str().filter(|v| {
                !v.is_empty()
                    && v.len() <= 39
                    && v.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
            }) else {
                continue;
            };
            let Some(host) = user["host"]
                .as_str()
                .filter(|s| valid_provider(s) && !s.contains('/') && s.contains('.'))
            else {
                continue;
            };
            if !seen.insert((host, login)) {
                continue;
            }
            logins.push(NativeLogin {
                provider: host.into(),
                auth_kind: "oauth".into(),
                state: AccountState::Unknown,
                identity: Some(AccountIdentity {
                    subject: login.into(),
                    email: None,
                    plan: None,
                    source: "native_login".into(),
                }),
                detail: Some(
                    if Some(user) == active {
                        "上次使用的 GitHub 账号，凭据有效性未核验"
                    } else {
                        "已记录的 GitHub 账号，凭据有效性未核验"
                    }
                    .into(),
                ),
                managed_account_id: None,
            });
        }
        Ok(logins)
    }
}
