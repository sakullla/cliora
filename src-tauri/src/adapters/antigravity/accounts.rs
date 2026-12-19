//! Read-only status and manual quota for the existing native login.
//! Native credentials and free-form command output never leave this adapter.
use super::{Antigravity, CliAdapter};
use crate::accounts::{native, AccountCapability, AccountState, NativeContext, Observation};
use crate::adapters::{
    accounts::{AccountAdapter, AuthExportPolicy},
    native_settings,
    official::{NativeQuotaAdapter, NativeQuotaBucket},
    version::VersionPolicy,
};
use std::{collections::BTreeMap, path::Path};

impl AccountAdapter for Antigravity {
    fn show_native_logins(&self) -> bool {
        true
    }
    fn auth_export_policy(&self) -> AuthExportPolicy {
        AuthExportPolicy::SharedDatabase
    }

    fn capability(&self) -> AccountCapability {
        native_settings::read_only(
            self.id(),
            "Antigravity",
            "1.6.0",
            "cli_status",
            self.login_hint(),
        )
    }

    fn version_policy(&self) -> VersionPolicy {
        VersionPolicy {
            requirements: vec![">=1.6.0, <2.0.0".into()],
            excluded: &[],
        }
    }

    fn native_context(
        &self,
        home: &Path,
        _: &BTreeMap<String, String>,
    ) -> Result<Option<NativeContext>, String> {
        Ok(Some(native_settings::status_context(self.id(), home)))
    }

    fn observe(&self, executable: &Path, context: &NativeContext) -> Result<Observation, String> {
        let state = match native::run_status(executable, context, &["login", "--status"])?.0 {
            Some(0) => AccountState::SignedIn,
            Some(1) => AccountState::SignedOut,
            _ => return Err("Antigravity 登录检查未正常结束".into()),
        };
        Ok(Observation {
            state,
            identity: None,
            detail: Some(self.login_hint().into()),
        })
    }
}

impl NativeQuotaAdapter for Antigravity {
    fn current_quota(
        &self,
        executable: &Path,
        context: &NativeContext,
    ) -> Result<Vec<NativeQuotaBucket>, String> {
        let (ok, output) = native::output(executable, context, &["usage", "--json"])?;
        if !ok {
            return Err("无法读取 Antigravity 额度，请检查登录和连接".into());
        }
        parse_usage(&output)
    }
}

fn parse_usage(output: &serde_json::Value) -> Result<Vec<NativeQuotaBucket>, String> {
    let groups = output
        .pointer("/command/data/groups")
        .and_then(|v| v.as_array())
        .ok_or("当前版本未返回可识别的额度分组")?;
    let mut result = Vec::new();
    for group in groups.iter().take(32) {
        let Some(buckets) = group["buckets"].as_array() else {
            continue;
        };
        for bucket in buckets.iter().take(32) {
            let Some(remaining) = bucket["remaining_fraction"]
                .as_f64()
                .filter(|v| (0.0..=1.0).contains(v))
            else {
                continue;
            };
            let Some(label) = bucket["name"]
                .as_str()
                .map(str::trim)
                .filter(|v| !v.is_empty() && v.len() <= 100 && !v.chars().any(char::is_control))
            else {
                continue;
            };
            let reset_at = bucket["reset_time"]
                .as_str()
                .and_then(|v| chrono::DateTime::parse_from_rfc3339(v).ok())
                .map(|v| v.timestamp_millis());
            result.push(NativeQuotaBucket {
                label: label.into(),
                remaining,
                reset_at,
            });
        }
    }
    if result.is_empty() {
        return Err("当前登录没有可展示的额度窗口".into());
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_bounded_quota_fields_leave_the_adapter() {
        let value = serde_json::json!({"response":"private", "command":{"data":{"groups":[{
            "buckets":[{"name":"Weekly","remaining_fraction":0.35,"reset_time":"2026-12-22T01:02:03Z"},
                       {"name":"bad","remaining_fraction":3.0},
                       {"name":"Daily","remaining_fraction":0.0}]
        }]}}});
        let rows = parse_usage(&value).unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].remaining, 0.35);
        assert!(rows[0].reset_at.is_some());
        assert!(!serde_json::to_string(&rows).unwrap().contains("private"));
        assert!(parse_usage(&serde_json::json!({})).is_err());
        assert_eq!(
            CliAdapter::login_args(&Antigravity),
            Some(vec!["login".into()])
        );
    }
}
