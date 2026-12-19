//! The optional built-in Memory extension uses one plain text file per
//! category. Blank lines separate entries and a leading # line carries tags.
//! The shared memory engine owns every disk mutation.
use super::*;
use crate::adapters::memory::*;
use std::fs;

impl MemoryAdapter for Goose {
    fn native_file_names(&self) -> bool {
        true
    }
    fn declaration(&self) -> MemoryDeclaration {
        MemoryDeclaration {
            scope: MemoryScope { global: true, project: true },
            targets: &[MemoryTargetDimension::Project],
            operations: &[MemoryOperation::List, MemoryOperation::Open, MemoryOperation::Create, MemoryOperation::Edit, MemoryOperation::Delete],
            unverified_reason: "",
            limitation: "Goose Memory 每个分类对应一个文本文件，条目用空行分隔。请在 goose configure 中启用 Memory 扩展。",
            binds_account: false,
        }
    }
    fn directory(
        &self,
        scope: Scope,
        home: &Path,
        project: Option<&Path>,
    ) -> Result<PathBuf, String> {
        Ok(match scope {
            Scope::Global => root(home, false).join("memory"),
            Scope::Project => project.ok_or("请选择项目")?.join(".goose/memory"),
        })
    }
    fn existing_stores(&self, home: &Path) -> Vec<MemoryStoreRef> {
        let Ok(directory) = self.directory(Scope::Global, home, None) else {
            return vec![];
        };
        if !store_present(&directory) {
            return vec![];
        }
        vec![MemoryStoreRef {
            scope: Scope::Global,
            project_path: None,
            label: "全局".into(),
            directory,
        }]
    }
    fn layout(&self) -> Option<&dyn MemoryLayout> {
        Some(self)
    }
}
impl MemoryLayout for Goose {
    fn entries(&self, directory: &Path) -> Result<Vec<MemoryLayoutEntry>, String> {
        let read = match fs::read_dir(directory) {
            Ok(entries) => entries,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
            Err(_) => return Err("无法读取 Goose 记忆分类".into()),
        };
        let mut entries = Vec::new();
        for entry in read {
            let item = entry.map_err(|_| "无法读取 Goose 记忆文件")?;
            if !item.file_type().is_ok_and(|t| t.is_file()) {
                continue;
            }
            let path = item.path();
            let Some(id) = path
                .file_name()
                .and_then(|n| n.to_str())
                .and_then(|s| s.strip_suffix(".txt"))
            else {
                continue;
            };
            if self.entry_path(directory, id).is_ok() {
                entries.push(MemoryLayoutEntry {
                    id: id.into(),
                    path,
                });
            }
        }
        Ok(entries)
    }
    fn entry_path(&self, directory: &Path, id: &str) -> Result<PathBuf, String> {
        if matches!(id, "" | "." | "..")
            || id.contains(['/', '\\', ':', '*'])
            || id.chars().any(char::is_control)
        {
            return Err("Goose 记忆分类名无效".into());
        }
        Ok(directory.join(format!("{id}.txt")))
    }
    fn index_after_save(
        &self,
        _: &Path,
        _: &str,
        _: &str,
    ) -> Result<Option<MemoryFileChange>, String> {
        Ok(None)
    }
    fn index_after_delete(&self, _: &Path, _: &str) -> Result<Option<MemoryFileChange>, String> {
        Ok(None)
    }
    fn switch_state(&self, home: &Path, _: &Path) -> Result<MemorySwitchState, String> {
        let config = crate::adapters::native_settings::read_metadata(
            &root(home, false).join("config.yaml"),
            FileKind::Yaml,
        )?;
        let enabled = config["extensions"].as_object().is_some_and(|extensions| {
            extensions.iter().any(|(key, ext)| {
                (key == "memory" || ext["name"] == "memory")
                    && ext["type"] == "builtin"
                    && ext["enabled"] == true
            })
        });
        Ok(MemorySwitchState {
            enabled,
            detail: if enabled {
                String::new()
            } else {
                "未检测到已启用的 Memory 扩展。请运行 goose configure 检查扩展设置。".into()
            },
        })
    }
    fn switch_patch(
        &self,
        _: &Path,
        _: &Path,
        _: bool,
    ) -> Result<Option<MemoryFileChange>, String> {
        Err("请运行 goose configure 切换 Memory 扩展".into())
    }
}
