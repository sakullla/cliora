use super::*;
use sha2::{Digest, Sha256};
use std::collections::HashMap;

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshConfigImportCandidate {
    pub alias: String,
    pub host_name: String,
    pub user: String,
    pub user_inferred: bool,
    pub port: u16,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub identity_file: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub proxy_jump: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ssh_config: Option<String>,
    #[serde(default)]
    pub unsupported_directives: Vec<String>,
    pub source_file: String,
    pub duplicate: bool,
    pub duplicate_uses_password: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duplicate_target_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duplicate_reason: Option<String>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshConfigImportPreview {
    pub revision: String,
    pub source_path: String,
    pub candidates: Vec<SshConfigImportCandidate>,
    #[serde(default)]
    pub skipped_patterns: Vec<String>,
    #[serde(default)]
    pub warnings: Vec<String>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshConfigImportSelection {
    pub alias: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub user: Option<String>,
    #[serde(default)]
    pub port: Option<u16>,
    #[serde(default)]
    pub default_path: Option<String>,
    #[serde(default)]
    pub overwrite_duplicate: bool,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshConfigImportSkipped {
    pub alias: String,
    pub reason: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshConfigImportResult {
    pub source_path: String,
    pub imported: Vec<RemoteTarget>,
    pub skipped: Vec<SshConfigImportSkipped>,
    #[serde(default)]
    pub warnings: Vec<String>,
}

fn default_ssh_user_fallback() -> String {
    for key in ["USER", "USERNAME", "LOGNAME"] {
        if let Ok(value) = std::env::var(key) {
            let trimmed = value.trim();
            if valid_text(trimmed, 64)
                && !trimmed
                    .chars()
                    .any(|ch| ch.is_whitespace() || matches!(ch, '/' | '\\' | '@'))
            {
                return trimmed.to_owned();
            }
        }
    }
    "root".to_owned()
}

fn expand_ssh_config_input_path(path: &Path) -> std::path::PathBuf {
    let raw = path.to_string_lossy();
    if raw == "~" {
        return dirs::home_dir().unwrap_or_else(|| path.to_path_buf());
    }
    if let Some(rest) = raw.strip_prefix("~/").or_else(|| raw.strip_prefix("~\\")) {
        if let Some(home) = dirs::home_dir() {
            return home.join(rest);
        }
    }
    path.to_path_buf()
}

// A config with many aliases must not rescan the list of saved hosts on
// every preview row or after every insert. Preserve name-first matching.
#[derive(Default)]
struct TargetIndex {
    names: HashMap<String, usize>,
    endpoints: HashMap<(String, u16, String), usize>,
}

impl TargetIndex {
    fn build<'a>(
        targets: &[RemoteTarget],
        source: &str,
        aliases: impl Iterator<Item = (&'a str, &'a str)>,
    ) -> Self {
        let resolved: HashMap<_, _> = aliases
            .map(|(alias, host)| (alias.to_ascii_lowercase(), host))
            .collect();
        let mut index = Self::default();
        for (i, target) in targets.iter().enumerate() {
            index.add(i, target, &target.host);
            // Jump hosts are saved by alias. Also check the effective
            // endpoint when the same config declares another alias for it.
            if target.ssh_config.as_deref() == Some(source) {
                if let Some(host) = resolved.get(&target.host.to_ascii_lowercase()) {
                    index.add(i, target, host);
                }
            }
        }
        index
    }

    fn add(&mut self, index: usize, target: &RemoteTarget, host: &str) {
        self.names
            .entry(target.name.to_ascii_lowercase())
            .or_insert(index);
        self.endpoints
            .entry((
                host.to_ascii_lowercase(),
                target.port,
                target.user.to_ascii_lowercase(),
            ))
            .or_insert(index);
    }

    fn find(
        &self,
        name: &str,
        hosts: &[&str],
        port: u16,
        user: &str,
    ) -> Option<(usize, &'static str)> {
        if let Some(index) = self.names.get(&name.to_ascii_lowercase()) {
            return Some((*index, "name"));
        }
        hosts
            .iter()
            .filter(|host| !host.is_empty())
            .filter_map(|host| {
                self.endpoints
                    .get(&(host.to_ascii_lowercase(), port, user.to_ascii_lowercase()))
            })
            .min()
            .map(|i| (*i, "endpoint"))
    }
}

fn revision(config: &str, user: &str, existing: &[RemoteTarget]) -> Result<String, RemoteError> {
    let bytes = serde_json::to_vec(&(config, user, existing))
        .map_err(|err| RemoteError::Storage(err.to_string()))?;
    Ok(cliora_core::hex_lower(&Sha256::digest(bytes)))
}

/// Strictly read-only preview of OpenSSH config hosts (`~/.ssh/config` by default
/// or a user-selected file). Marks existing duplicates and never reads any
/// `IdentityFile` private key contents.
pub fn preview_ssh_config_import(
    db: &Database,
    path: Option<&Path>,
) -> Result<SshConfigImportPreview, RemoteError> {
    let existing = list_targets(db)?;
    prepare_preview(path, &existing)
}

fn prepare_preview(
    path: Option<&Path>,
    existing: &[RemoteTarget],
) -> Result<SshConfigImportPreview, RemoteError> {
    let default_path = ssh_config::default_ssh_config_path();
    let (config_path, is_custom) = match path.filter(|p| !p.as_os_str().is_empty()) {
        Some(custom) => {
            let expanded = expand_ssh_config_input_path(custom);
            let is_custom = default_path
                .as_deref()
                .is_none_or(|default| default != expanded.as_path());
            (expanded, is_custom)
        }
        None => {
            let resolved = default_path
                .ok_or_else(|| RemoteError::Storage("无法定位默认 ~/.ssh/config 路径".into()))?;
            (resolved, false)
        }
    };

    if !is_custom && !config_path.exists() {
        return Ok(SshConfigImportPreview {
            revision: revision("", "", existing)?,
            source_path: config_path.display().to_string(),
            candidates: Vec::new(),
            skipped_patterns: Vec::new(),
            warnings: vec![format!(
                "默认 SSH 配置文件不存在：{}",
                config_path.display()
            )],
        });
    }

    let parsed = ssh_config::parse_ssh_config_file(&config_path).map_err(RemoteError::Storage)?;
    let index = TargetIndex::build(
        existing,
        &parsed.source_path,
        parsed
            .hosts
            .iter()
            .map(|host| (host.alias.as_str(), host.host_name.as_str())),
    );
    let fallback_user = default_ssh_user_fallback();
    let revision = revision(&parsed.revision, &fallback_user, existing)?;

    let candidates = parsed
        .hosts
        .into_iter()
        .map(|entry| {
            let (user, user_inferred) = match entry.user {
                Some(u) if !u.trim().is_empty() => (u, false),
                _ => (fallback_user.clone(), true),
            };
            let duplicate = index.find(
                &entry.alias,
                &[entry.alias.as_str(), entry.host_name.as_str()],
                entry.port,
                &user,
            );
            let ssh_config_ref = if entry.proxy_jump.is_some() || is_custom {
                Some(parsed.source_path.clone())
            } else {
                None
            };
            SshConfigImportCandidate {
                alias: entry.alias,
                host_name: entry.host_name,
                user,
                user_inferred,
                port: entry.port,
                // Preserve path reference only; never open, stat, or read private key bytes.
                identity_file: entry.identity_file,
                proxy_jump: entry.proxy_jump,
                ssh_config: ssh_config_ref,
                unsupported_directives: entry.unsupported_directives,
                source_file: entry.source_file,
                duplicate: duplicate.is_some(),
                duplicate_uses_password: duplicate
                    .is_some_and(|(i, _)| existing[i].auth_method == "password"),
                duplicate_target_id: duplicate.map(|(i, _)| existing[i].id.clone()),
                duplicate_reason: duplicate.map(|(_, reason)| reason.to_owned()),
            }
        })
        .collect();

    Ok(SshConfigImportPreview {
        revision,
        source_path: parsed.source_path,
        candidates,
        skipped_patterns: parsed.skipped_patterns,
        warnings: parsed.warnings,
    })
}

/// Batch import checked hosts from an OpenSSH config file into `remote_targets`.
/// Skips duplicates unless explicitly allowed, preserves `IdentityFile` path
/// references without ever reading private key files, and returns imported and
/// skipped summaries.
pub fn import_ssh_config_hosts(
    db: &Database,
    path: Option<&Path>,
    expected_revision: &str,
    selections: &[SshConfigImportSelection],
) -> Result<SshConfigImportResult, RemoteError> {
    const CHANGED: &str = "SSH 配置或主机列表已变化，请重新预览后导入";
    let existing = list_targets(db)?;
    let preview = prepare_preview(path, &existing)?;
    if preview.revision != expected_revision {
        return Err(RemoteError::Storage(CHANGED.into()));
    }
    if selections.is_empty() {
        return Ok(SshConfigImportResult {
            source_path: preview.source_path,
            imported: Vec::new(),
            skipped: Vec::new(),
            warnings: preview.warnings,
        });
    }

    let candidate_map: BTreeMap<String, SshConfigImportCandidate> = preview
        .candidates
        .into_iter()
        .map(|candidate| (candidate.alias.clone(), candidate))
        .collect();
    let index = TargetIndex::build(
        &existing,
        &preview.source_path,
        candidate_map
            .values()
            .map(|host| (host.alias.as_str(), host.host_name.as_str())),
    );
    let mut staged = TargetIndex::default();
    let mut seen_aliases = HashSet::new();
    let mut changed_ids = HashSet::new();
    let mut drafts = Vec::new();
    let mut skipped = Vec::new();

    for selection in selections {
        let alias = selection.alias.trim();
        if alias.is_empty() || !seen_aliases.insert(alias.to_owned()) {
            continue;
        }
        let Some(candidate) = candidate_map.get(alias) else {
            skipped.push(SshConfigImportSkipped {
                alias: alias.to_owned(),
                reason: "配置中未找到对应 Host 条目".into(),
            });
            continue;
        };

        let target_name = selection
            .name
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .unwrap_or(&candidate.alias)
            .to_owned();
        let target_user = selection
            .user
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .unwrap_or(&candidate.user)
            .to_owned();
        let target_port = selection
            .port
            .filter(|&port| port > 0)
            .unwrap_or(candidate.port);
        // When ProxyJump is declared, route SSH through the Host alias with `-F <config>`
        // so OpenSSH honors ProxyJump and host-specific directives automatically.
        let target_host = if candidate.proxy_jump.is_some() {
            candidate.alias.clone()
        } else {
            candidate.host_name.clone()
        };
        let target_default_path = selection
            .default_path
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_owned);

        let hosts = [candidate.alias.as_str(), candidate.host_name.as_str()];
        let existing_match = index
            .find(&target_name, &hosts, target_port, &target_user)
            .map(|(i, _)| &existing[i]);
        let endpoint_match = index
            .find("", &hosts, target_port, &target_user)
            .map(|(i, _)| &existing[i]);
        let conflict = if endpoint_match.is_some() && endpoint_match != existing_match {
            Some("同名主机与相同连接地址分别对应不同的已有主机，请在编辑器中核对")
        } else if staged
            .find(&target_name, &hosts, target_port, &target_user)
            .is_some()
            || existing_match.is_some_and(|target| changed_ids.contains(&target.id))
        {
            Some("本次导入已包含相同主机或目标")
        } else if let Some(duplicate) = existing_match {
            if !selection.overwrite_duplicate
                || candidate.duplicate_target_id.as_ref() != Some(&duplicate.id)
            {
                Some("已有相同名称或目标的主机，未确认覆盖")
            } else if duplicate.auth_method == "password" {
                // Do not transfer a stored password to a different endpoint
                // or remove a credential through the config importer.
                Some("密码主机请在主机编辑器中更改认证方式")
            } else {
                None
            }
        } else {
            None
        };
        if let Some(reason) = conflict {
            skipped.push(SshConfigImportSkipped {
                alias: alias.to_owned(),
                reason: reason.to_owned(),
            });
            continue;
        }

        let target = RemoteTarget {
            id: existing_match
                .map(|dup| dup.id.clone())
                .unwrap_or_else(|| Uuid::new_v4().to_string()),
            name: target_name,
            host: target_host,
            port: target_port,
            user: target_user,
            auth_method: "key".into(),
            identity_file: candidate.identity_file.clone(),
            ssh_config: candidate.ssh_config.clone(),
            default_path: target_default_path
                .or_else(|| existing_match.and_then(|old| old.default_path.clone())),
            enabled: existing_match.is_none_or(|old| old.enabled),
            created_at: 0,
            updated_at: 0,
        };

        if let Err(error) = validate_target(&target) {
            skipped.push(SshConfigImportSkipped {
                alias: candidate.alias.clone(),
                reason: error.to_string(),
            });
            continue;
        }

        if let Some(previous) = existing_match {
            changed_ids.insert(previous.id.clone());
        }
        for host in hosts {
            staged.add(drafts.len(), &target, host);
        }
        drafts.push((target, existing_match));
    }

    // Parsing and validation finish before taking the writer lock. Check
    // once more under an immediate transaction to close the preview race.
    if !drafts.is_empty() {
        db.with_connection(|conn| {
            let tx = conn
                .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
                .map_err(|e| e.to_string())?;
            if list_targets_on(&tx)? != existing {
                return Err(CHANGED.to_owned());
            }
            for (target, previous) in &mut drafts {
                write_target(&tx, target, *previous, false)?;
            }
            tx.commit().map_err(|e| e.to_string())
        })
        .map_err(RemoteError::Storage)?;
        for id in changed_ids {
            agent_pool::disconnect_target(&id);
            read_cache::invalidate(&id);
        }
    }
    let imported = drafts.into_iter().map(|(target, _)| target).collect();

    Ok(SshConfigImportResult {
        source_path: preview.source_path,
        imported,
        skipped,
        warnings: preview.warnings,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ssh_config_revision_covers_includes_and_saved_targets_without_overwriting_a_newer_edit() {
        let temp = tempfile::tempdir().unwrap();
        let db = Database::open(&temp.path().join("hosts.db")).unwrap();
        let config = temp.path().join("config");
        let include = temp.path().join("hosts.conf");
        let initial = "Host prod staging\n HostName example.test\n User dev\n ProxyJump relay\n";
        std::fs::write(&config, "Include hosts.conf\n").unwrap();
        std::fs::write(&include, initial).unwrap();
        let preview = || preview_ssh_config_import(&db, Some(&config)).unwrap();
        let confirm = |revision: &str| {
            let selections = ["prod", "staging"].map(|alias| SshConfigImportSelection {
                alias: alias.into(),
                name: None,
                user: None,
                port: None,
                default_path: None,
                overwrite_duplicate: true,
            });
            import_ssh_config_hosts(&db, Some(&config), revision, &selections)
        };
        let revision = preview().revision;
        std::fs::write(
            &include,
            initial.replace("example.test", "replacement.test"),
        )
        .unwrap();
        assert!(confirm(&revision).is_err());
        assert!(list_targets(&db).unwrap().is_empty());
        std::fs::write(&include, initial).unwrap();
        let saved = confirm(&revision).unwrap();
        assert_eq!(saved.imported.len(), 1);
        assert_eq!(saved.skipped.len(), 1);
        assert!(confirm(&revision).is_err());
        let before_edit = preview().revision;
        let mut target = saved.imported[0].clone();
        target.default_path = Some("/srv/new".into());
        target.enabled = false;
        save_target(&db, target).unwrap();
        assert!(confirm(&before_edit).is_err());
        let updated = confirm(&preview().revision).unwrap();
        assert_eq!(updated.imported.len(), 1);
        assert_eq!(
            updated.imported[0].default_path.as_deref(),
            Some("/srv/new")
        );
        assert!(!updated.imported[0].enabled);
        assert!(preview().candidates.iter().all(|entry| entry.duplicate));
        let mut password = updated.imported[0].clone();
        password.auth_method = "password".into();
        let original = save_target(&db, password).unwrap();
        let result = confirm(&preview().revision).unwrap();
        assert!(result.imported.is_empty());
        assert_eq!(super::target(&db, &original.id).unwrap(), original);
    }
}
