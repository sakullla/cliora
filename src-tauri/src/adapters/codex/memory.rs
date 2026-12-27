//! Codex memory integration, verified on the local machine (2026-10-19,
//! codex-cli 0.163.0).
//!
//! Storage (isolated-home probes + the workspace codex itself maintains):
//! a single global git-managed markdown workspace at
//! `<CODEX_HOME>/memories/` with no project dimension. Its files are the
//! memory itself, not an index over separate topic files: `MEMORY.md` is the
//! `v1` searchable registry injected into sessions, `memory_summary.md` the
//! `v1` compact summary, and `raw_memories.md` the consolidation ingestion
//! queue; `extensions/ad_hoc/notes/*.md` hold authoritative ad-hoc notes.
//! `phase2_workspace_diff.md` is a transient pipeline artifact the native
//! docs forbid editing, so it is never an entry. The consolidation pipeline
//! regenerates the registry from raw inputs, so entries are read and edited
//! as the real file set and there is no index upkeep to mirror.
//!
//! Switch: `config.toml` `[features] memories` (verified default off in a
//! fresh home; `codex features enable/disable memories` writes exactly this
//! key, and an absent key means off). There is no per-entry native enable,
//! so item enable is not declared.

use std::fs;
use std::path::{Path, PathBuf};

use super::Codex;
use crate::adapters::memory::{
    MemoryAdapter, MemoryDeclaration, MemoryLayout, MemoryLayoutEntry, MemoryOperation,
    MemoryScope, MemoryStoreRef, MemorySwitchState,
};
use crate::native::adapter::Scope;
use crate::native::format::{self, FileKind};
use crate::native::transaction;

const INDEXLESS_TRANSIENT: &str = "phase2_workspace_diff.md";
const OPERATIONS: &[MemoryOperation] = &[
    MemoryOperation::List,
    MemoryOperation::Open,
    MemoryOperation::Edit,
    MemoryOperation::Delete,
    MemoryOperation::MasterSwitch,
];

fn codex_home(home: &Path) -> PathBuf {
    crate::accounts::selection::config_root("codex", || {
        std::env::var_os("CODEX_HOME")
            .map(Into::into)
            .unwrap_or_else(|| home.join(".codex"))
    })
}

fn settings_path(home: &Path) -> PathBuf {
    codex_home(home).join("config.toml")
}

impl MemoryAdapter for Codex {
    fn declaration(&self) -> MemoryDeclaration {
        MemoryDeclaration {
            scope: MemoryScope {
                global: true,
                project: false,
            },
            targets: &[],
            operations: OPERATIONS,
            unverified_reason: "",
            limitation: "Codex 记忆为全局单目录（无项目维度、无单条启停、新建根级文件不进入原生读取，新增记忆即编辑 MEMORY.md/memory_summary.md）；总开关映射 config.toml 的 features.memories，默认关闭",
            binds_account: false,
        }
    }

    fn directory(
        &self,
        scope: Scope,
        home: &Path,
        _project: Option<&Path>,
    ) -> Result<PathBuf, String> {
        match scope {
            Scope::Global => Ok(codex_home(home).join("memories")),
            Scope::Project => Err("Codex 记忆是全局固定目录，没有项目维度".into()),
        }
    }

    fn layout(&self) -> Option<&dyn MemoryLayout> {
        Some(self)
    }

    /// Read-only: the single global workspace, reported only when present.
    fn existing_stores(&self, home: &Path) -> Vec<MemoryStoreRef> {
        let directory = codex_home(home).join("memories");
        if crate::adapters::memory::store_present(&directory) {
            vec![MemoryStoreRef {
                scope: Scope::Global,
                project_path: None,
                label: "全局".to_owned(),
                directory,
            }]
        } else {
            Vec::new()
        }
    }
}

impl MemoryLayout for Codex {
    /// The real markdown family at the workspace root. This store has no
    /// index over topic files — `MEMORY.md` is itself the memory registry
    /// and is therefore a manageable entry, while the pipeline's transient
    /// diff file is not.
    fn entries(&self, directory: &Path) -> Result<Vec<MemoryLayoutEntry>, String> {
        let read = match fs::read_dir(directory) {
            Ok(read) => read,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Ok(Vec::new());
            }
            Err(_) => return Err("无法列出记忆，请重试".into()),
        };
        let mut entries = Vec::new();
        for item in read {
            let item = item.map_err(|_| "无法列出记忆，请重试".to_owned())?;
            if !item
                .file_type()
                .map_err(|_| "无法列出记忆，请重试".to_owned())?
                .is_file()
            {
                continue;
            }
            let name = item.file_name();
            let Some(name) = name.to_str() else {
                continue;
            };
            if name == INDEXLESS_TRANSIENT {
                continue;
            }
            let Some(id) = name.strip_suffix(".md") else {
                continue;
            };
            entries.push(MemoryLayoutEntry {
                id: id.to_owned(),
                path: item.path(),
            });
        }
        // Filesystem enumeration order differs across platforms.
        entries.sort_by(|left, right| left.id.cmp(&right.id));
        Ok(entries)
    }

    fn entry_path(&self, directory: &Path, id: &str) -> Result<PathBuf, String> {
        Ok(directory.join(format!("{id}.md")))
    }

    /// No index over topic files exists in this family; saves only touch the
    /// entry file itself.
    fn index_after_save(
        &self,
        _directory: &Path,
        _id: &str,
        _text: &str,
    ) -> Result<Option<crate::adapters::memory::MemoryFileChange>, String> {
        Ok(None)
    }

    fn index_after_delete(
        &self,
        _directory: &Path,
        _id: &str,
    ) -> Result<Option<crate::adapters::memory::MemoryFileChange>, String> {
        Ok(None)
    }

    /// One user-level setting governs every store of this CLI.
    fn switch_shared(&self) -> bool {
        true
    }

    /// Verified default: the feature is off unless `[features] memories` is
    /// explicitly true (`codex features list` reports false in a fresh home
    /// and an absent key behaves as disabled).
    fn switch_state(&self, home: &Path, _directory: &Path) -> Result<MemorySwitchState, String> {
        let path = settings_path(home);
        let text = transaction::read_native(&path)
            .map_err(|error| format!("无法读取记忆总开关，请重试：{error}"))?;
        if text.trim().is_empty() {
            return Ok(MemorySwitchState {
                enabled: false,
                detail: String::new(),
            });
        }
        let parsed = format::parse(FileKind::Toml, &text)
            .map_err(|_| "无法读取记忆总开关，请重试".to_owned())?;
        let enabled = parsed
            .get("features")
            .and_then(|features| features.get("memories"))
            == Some(&serde_json::Value::Bool(true));
        Ok(MemorySwitchState {
            enabled,
            detail: String::new(),
        })
    }

    /// Mirrors `codex features enable/disable memories`: enable writes
    /// `memories = true` under `[features]`; disable removes the key (the
    /// native command leaves an empty table, removal is TOML-equivalent and
    /// keeps the verified default off).
    fn switch_patch(
        &self,
        home: &Path,
        _directory: &Path,
        enabled: bool,
    ) -> Result<Option<crate::adapters::memory::MemoryFileChange>, String> {
        let path = settings_path(home);
        let current = transaction::read_native(&path)
            .map_err(|error| format!("无法保存记忆总开关，请重试：{error}"))?;
        let updated = format::set_path(
            FileKind::Toml,
            &current,
            &["features".to_owned(), "memories".to_owned()],
            enabled.then(|| &serde_json::Value::Bool(true)),
        )
        .map_err(|_| "无法保存记忆总开关，请重试".to_owned())?;
        if updated == current {
            return Ok(None);
        }
        let baseline = if path.exists() { Some(current) } else { None };
        Ok(Some(crate::adapters::memory::MemoryFileChange {
            path,
            baseline,
            contents: Some(updated),
        }))
    }
}

