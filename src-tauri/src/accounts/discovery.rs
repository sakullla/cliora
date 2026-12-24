//! Discover default CLI login without adopting credentials or mutating its files.
use super::{AccountState, NativeLogin, NativeLoginSnapshot};
use crate::{adapters::accounts::AccountAdapter, database::Database};
use std::{collections::BTreeMap, path::Path};

pub fn discover(db: &Database, home: &Path, tool: &str) -> Result<NativeLoginSnapshot, String> {
    discover_current(db, home, tool, false)
}

pub fn discover_current(
    db: &Database,
    home: &Path,
    tool: &str,
    include_quota: bool,
) -> Result<NativeLoginSnapshot, String> {
    let adapter = crate::adapters::accounts::get(tool)?;
    let environment = adapter
        .native_environment_keys()
        .iter()
        .filter_map(|key| std::env::var(key).ok().map(|value| ((*key).into(), value)))
        .collect();
    discover_snapshot(db, home, tool, adapter, &environment, include_quota)
}

pub fn discover_with(
    db: &Database,
    home: &Path,
    tool: &str,
    adapter: &dyn AccountAdapter,
    environment: &BTreeMap<String, String>,
) -> Result<NativeLoginSnapshot, String> {
    discover_snapshot(db, home, tool, adapter, environment, false)
}

fn discover_snapshot(
    db: &Database,
    home: &Path,
    tool: &str,
    adapter: &dyn AccountAdapter,
    environment: &BTreeMap<String, String>,
    include_quota: bool,
) -> Result<NativeLoginSnapshot, String> {
    let quota = crate::adapters::Registry::builtins().get(tool)
        .and_then(|cli| cli.native_quota());
    if include_quota && quota.is_none() {
        return Err("此工具没有原生额度查询".into());
    }
    let mut native_quota = None;
    let Some(mut context) = adapter.native_context(home, environment)? else {
        return Err("此适配器尚未提供原生登录发现".into());
    };
    for path in std::iter::once(&context.root).chain(&context.auth_files) {
        if !path.is_absolute() {
            return Err("原生登录目录必须为绝对路径".into());
        }
        super::context::check_path(path)?;
    }
    context
        .remove_environment
        .extend(adapter.remove_environment().iter().map(|key| (*key).into()));
    let logins = if adapter.discovery_needs_executable() && !context.root.is_dir() {
        vec![]
    } else {
        let executable = if adapter.discovery_needs_executable() {
            Some(super::native::executable(db, home, tool)?)
        } else {
            None
        };
        let observed = adapter.discover(executable.as_deref(), &context)?;
        // Use the same checked installation and context as the login probe.
        // A profile, account or scheduled query never inherits native quota.
        if include_quota && observed.iter().any(|login| login.state == AccountState::SignedIn) {
            let path = executable.as_deref().ok_or("此登录无法核验 CLI 安装")?;
            native_quota = Some(quota.ok_or("此工具没有原生额度查询")?.current_quota(path, &context)?);
        }
        observed
    };
    let mut logins = logins;
    let managed = super::store::list(db)?;
    for login in &mut logins {
        login.managed_account_id = managed
            .iter()
            .find(|account| {
                account.tool_id == tool
                    && account.context.as_ref().is_some_and(|owned| {
                        !context.auth_files.is_empty()
                            && context.auth_files.iter().all(|path| {
                                owned.auth_files.iter().any(|other| same_path(path, other))
                            })
                    })
                    && account.provider == login.provider
            })
            .map(|account| account.id.clone());
    }
    if logins.is_empty() {
        logins.push(NativeLogin {
            provider: adapter.capability().provider.into(),
            auth_kind: "oauth".into(),
            state: AccountState::SignedOut,
            identity: None,
            detail: Some(
                "默认原生目录未发现登录记录；若终端使用自定义目录，请从相同环境启动 Cliora。"
                    .into(),
            ),
            managed_account_id: None,
        });
    }
    Ok(NativeLoginSnapshot {
        native_quota_available: quota.is_some(),
        native_quota,
        tool_id: tool.into(),
        logins,
        checked_at: super::now(),
    })
}

fn same_path(left: &Path, right: &Path) -> bool {
    let left = left.canonicalize().unwrap_or_else(|_| left.to_path_buf());
    let right = right.canonicalize().unwrap_or_else(|_| right.to_path_buf());
    #[cfg(windows)]
    {
        left.to_string_lossy()
            .eq_ignore_ascii_case(&right.to_string_lossy())
    }
    #[cfg(not(windows))]
    {
        left == right
    }
}
