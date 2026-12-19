//! Qoder CN only. Status is observed through the selected, verified installation.
use super::{CliAdapter, QoderAdapter};
use crate::accounts::{native, AccountCapability, AccountState, NativeContext, Observation};
use crate::adapters::{
    accounts::{AccountAdapter, AuthExportPolicy},
    native_settings,
    version::VersionPolicy,
};
use std::{collections::BTreeMap, path::Path};

impl AccountAdapter for QoderAdapter {
    fn show_native_logins(&self) -> bool {
        true
    }
    fn auth_export_policy(&self) -> AuthExportPolicy {
        AuthExportPolicy::SharedDatabase
    }
    fn capability(&self) -> AccountCapability {
        native_settings::read_only(
            self.id(),
            self.name(),
            "1.1.94",
            "cli_status",
            self.login_hint(),
        )
    }
    fn version_policy(&self) -> VersionPolicy {
        VersionPolicy {
            requirements: vec![">=1.1.0, <2.0.0".into()],
            excluded: &[],
        }
    }
    fn npm_entry(&self) -> Option<&'static str> {
        Some("node_modules/@qodercn-ai/qoderclicn/bundle/qoderclicn.js")
    }
    fn native_context(
        &self,
        home: &Path,
        _: &BTreeMap<String, String>,
    ) -> Result<Option<NativeContext>, String> {
        let root = self.config_root(home)?;
        crate::accounts::context::check_path(&root)?;
        Ok(Some(native_settings::status_context(self.id(), home)))
    }
    fn observe(&self, executable: &Path, context: &NativeContext) -> Result<Observation, String> {
        let (ok, output) = native::output(executable, context, &["status", "--output", "json"])?;
        parse_status(ok, &output)
    }
}

fn parse_status(ok: bool, output: &serde_json::Value) -> Result<Observation, String> {
    let signed = output["logged_in"]
        .as_bool()
        .ok_or("Qoder CN 未返回登录状态")?;
    if !ok && signed {
        return Err("无法核验 Qoder CN 登录状态".into());
    }
    Ok(Observation {
        state: if signed {
            AccountState::SignedIn
        } else {
            AccountState::SignedOut
        },
        identity: None,
        detail: Some("仅检查中国版 CLI 当前登录。会话与账号由 Qoder CN 管理。".into()),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn cn_status_does_not_project_private_fields_or_guess_missing_login() {
        let row = parse_status(
            true,
            &serde_json::json!({"logged_in":true,"username":"private","token":"canary"}),
        )
        .unwrap();
        assert_eq!(row.state, AccountState::SignedIn);
        assert!(row.identity.is_none());
        assert!(!row.detail.unwrap().contains("private"));
        assert!(parse_status(true, &serde_json::json!({})).is_err());
        assert_eq!(
            parse_status(false, &serde_json::json!({"logged_in":false}))
                .unwrap()
                .state,
            AccountState::SignedOut
        );
        assert_eq!(
            super::super::QODER_CN
                .project_model_args(Some("test model"))
                .unwrap(),
            ["--model", "test model"]
        );
        assert!(super::super::QODER_CN
            .project_model_args(Some("--login"))
            .is_err());
    }
}
