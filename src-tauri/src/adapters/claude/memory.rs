//! Claude Code memory integration, verified on the local machine
//! (2026-10-19, Claude Code 2.1.303 npm channel).
//!
//! Storage (on-disk samples under `~/.claude/projects` plus live probes in a
//! scratch project): project memory under
//! `~/.claude/projects/<slug>/memory/` where the slug replaces every
//! character outside `[a-zA-Z0-9]` of the absolute cwd with `-` (runs are
//! NOT collapsed — `C:\Users` becomes `C--Users`; no case folding; over 200
//! chars it is cut at 200 and suffixed with the djb2 signed-int32 base36
//! digest of the original path, bundle `s0`/`Te`/`Ede`). Each directory is a
//! `MEMORY.md` index plus topic files; index lines read
//! `- [title](file.md) — description` and `MEMORY.md` is never an entry.
//! Probes confirmed Claude reads title-only lines and topic files without
//! frontmatter.
//!
//! Relocation: `autoMemoryDirectory` (bundle `nm`/`Zg`) is honored from
//! `.claude/settings.local.json`, checked-in `.claude/settings.json`, then
//! the user `settings.json` — first defined value wins. Only a `~/…`,
//! POSIX-absolute, or forward-slash Windows-absolute value relocates; a
//! backslash absolute path or a bare folder name is silently ignored and the
//! default slug directory stays in use (probed). The value IS the memory
//! folder (flat `MEMORY.md` + topics, no slug segment).
//!
//! Switch: `autoMemoryEnabled` in the user `settings.json`, default enabled
//! when absent; only an explicit `false` disables. Verified live: user-level
//! write flips new-session behavior both ways, and project-level
//! `.claude/settings*.json` values override the user file for reading
//! (local before checked-in before user); those project files are outside
//! this management switch and stay user-owned. There is no per-entry native
//! enable, so item enable is not declared.

use std::fs;
use std::path::{Path, PathBuf};

use super::Claude;
use crate::adapters::memory::{
    MemoryAdapter, MemoryDeclaration, MemoryFileChange, MemoryLayout, MemoryLayoutEntry,
    MemoryOperation, MemoryScope, MemoryStoreRef, MemorySwitchState, MemoryTargetDimension,
};
use crate::native::adapter::Scope;
use crate::native::format::{self, FileKind};
use crate::native::transaction;

const INDEX_FILE: &str = "MEMORY.md";
const INDEX_HEADER: &str = "# Memory Index";
const SWITCH_KEY: &str = "autoMemoryEnabled";
const DIRECTORY_KEY: &str = "autoMemoryDirectory";
const OPERATIONS: &[MemoryOperation] = &[
    MemoryOperation::List,
    MemoryOperation::Open,
    MemoryOperation::Create,
    MemoryOperation::Edit,
    MemoryOperation::Delete,
    MemoryOperation::MasterSwitch,
];

fn config_root(home: &Path) -> PathBuf {
    crate::accounts::selection::config_root("claude_code", || home.join(".claude"))
}

impl MemoryAdapter for Claude {
    fn declaration(&self) -> MemoryDeclaration {
        MemoryDeclaration {
            scope: MemoryScope {
                global: false,
                project: true,
            },
            targets: &[MemoryTargetDimension::Project],
            operations: OPERATIONS,
            unverified_reason: "",
            limitation: "Claude Code 无单条记忆启停；总开关映射用户级 settings.json 的 \
                         autoMemoryEnabled，项目目录 .claude 下的同名键覆盖不在此处改写",
            binds_account: false,
        }
    }

    fn directory(
        &self,
        scope: Scope,
        home: &Path,
        project: Option<&Path>,
    ) -> Result<PathBuf, String> {
        if scope != Scope::Project {
            return Err("Claude Code 记忆按项目存储，请选择项目目录".into());
        }
        let project = project.ok_or("请选择项目目录")?;
        if let Some(relocated) = auto_memory_directory(home, project) {
            return Ok(relocated);
        }
        Ok(config_root(home)
            .join("projects")
            .join(project_slug(project))
            .join("memory"))
    }

    fn layout(&self) -> Option<&dyn MemoryLayout> {
        Some(self)
    }

    /// Read-only: every `projects/<slug>/memory` on disk plus the relocated
    /// root when the user-level `autoMemoryDirectory` points at a usable
    /// value. Project-local relocations are per-project settings and are not
    /// enumerable without a project, so only the user-level root is listed.
    /// The slug is the only on-disk identity, so `project_path` stays `None`;
    /// the label is the project directory a session transcript beside the
    /// store recorded when its slug matches, else the slug itself.
    fn existing_stores(&self, home: &Path) -> Vec<MemoryStoreRef> {
        let mut stores = Vec::new();
        let root = config_root(home);
        if let Some(value) = directory_setting(&root.join("settings.json")) {
            if let Some(relocated) = accepted_memory_directory(&value, home) {
                if crate::adapters::memory::store_present(&relocated) {
                    stores.push(MemoryStoreRef {
                        scope: Scope::Project,
                        project_path: None,
                        label: "改址根".to_owned(),
                        directory: relocated,
                    });
                }
            }
        }
        if let Ok(read) = fs::read_dir(root.join("projects")) {
            for entry in read.flatten() {
                if !crate::adapters::memory::store_present(&entry.path()) {
                    continue;
                }
                let Some(slug) = entry.file_name().to_str().map(str::to_owned) else {
                    continue;
                };
                let directory = entry.path().join("memory");
                if !crate::adapters::memory::store_present(&directory) {
                    continue;
                }
                let label = recorded_project(&entry.path(), &slug).unwrap_or(slug);
                stores.push(MemoryStoreRef {
                    scope: Scope::Project,
                    project_path: None,
                    label,
                    directory,
                });
            }
        }
        stores
    }
}

impl MemoryLayout for Claude {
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
            if name == INDEX_FILE {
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
        Ok(entries)
    }

    fn entry_path(&self, directory: &Path, id: &str) -> Result<PathBuf, String> {
        Ok(directory.join(format!("{id}.md")))
    }

    fn index_after_save(
        &self,
        directory: &Path,
        id: &str,
        text: &str,
    ) -> Result<Option<MemoryFileChange>, String> {
        let path = directory.join(INDEX_FILE);
        let current = transaction::read_native(&path)
            .map_err(|error| format!("无法读取记忆索引，请重试：{error}"))?;
        let line = index_line(id, text);
        let updated = if current.trim().is_empty() {
            format!("{INDEX_HEADER}\n\n{line}\n")
        } else {
            replace_index_line(&current, id, Some(&line))?
        };
        if Some(updated.clone()) == current_if_exists(&path)? {
            return Ok(None);
        }
        Ok(Some(MemoryFileChange {
            baseline: current_if_exists(&path)?,
            path,
            contents: Some(updated),
        }))
    }

    fn index_after_delete(
        &self,
        directory: &Path,
        id: &str,
    ) -> Result<Option<MemoryFileChange>, String> {
        let path = directory.join(INDEX_FILE);
        if !path.exists() {
            return Ok(None);
        }
        let current = transaction::read_native(&path)
            .map_err(|error| format!("无法读取记忆索引，请重试：{error}"))?;
        let updated = replace_index_line(&current, id, None)?;
        if updated == current {
            return Ok(None);
        }
        Ok(Some(MemoryFileChange {
            path,
            baseline: Some(current),
            contents: Some(updated),
        }))
    }

    /// One user-level setting governs every store of this CLI.
    fn switch_shared(&self) -> bool {
        true
    }

    fn switch_state(&self, home: &Path, _directory: &Path) -> Result<MemorySwitchState, String> {
        let path = config_root(home).join("settings.json");
        let text = transaction::read_native(&path)
            .map_err(|error| format!("无法读取记忆总开关，请重试：{error}"))?;
        if text.trim().is_empty() {
            return Ok(MemorySwitchState {
                enabled: true,
                detail: String::new(),
            });
        }
        let parsed = format::parse(FileKind::Json, &text)
            .map_err(|_| "无法读取记忆总开关，请重试".to_owned())?;
        let disabled = parsed
            .get(SWITCH_KEY)
            .map(|flag| flag == &serde_json::Value::Bool(false))
            .unwrap_or(false);
        Ok(MemorySwitchState {
            enabled: !disabled,
            detail: String::new(),
        })
    }

    fn switch_patch(
        &self,
        home: &Path,
        _directory: &Path,
        enabled: bool,
    ) -> Result<Option<MemoryFileChange>, String> {
        let path = config_root(home).join("settings.json");
        let current = transaction::read_native(&path)
            .map_err(|error| format!("无法读取记忆总开关，请重试：{error}"))?;
        let updated = if current.trim().is_empty() {
            serde_json::to_string_pretty(&serde_json::json!({ SWITCH_KEY: enabled }))
                .map_err(|_| "无法保存记忆总开关，请重试".to_owned())?
        } else {
            format::set_path(
                FileKind::Json,
                &current,
                &[SWITCH_KEY.to_owned()],
                Some(&serde_json::Value::Bool(enabled)),
            )
            .map_err(|_| "无法保存记忆总开关，请重试".to_owned())?
        };
        if updated == current {
            return Ok(None);
        }
        Ok(Some(MemoryFileChange {
            baseline: current_if_exists(&path)?,
            path,
            contents: Some(updated),
        }))
    }
}

/// Session transcripts (`<slug>/*.jsonl`) record the native `cwd` the slug
/// was derived from. Only the first lines of the newest few transcripts are
/// read, and a `cwd` is accepted only when it re-derives the same slug, so a
/// moved or foreign transcript never relabels a store. Display only.
fn recorded_project(project_directory: &Path, slug: &str) -> Option<String> {
    use std::io::{BufRead, BufReader, Read};
    let mut transcripts: Vec<(std::time::SystemTime, PathBuf)> = fs::read_dir(project_directory)
        .ok()?
        .flatten()
        .filter(|entry| {
            entry
                .path()
                .extension()
                .is_some_and(|extension| extension == "jsonl")
        })
        .filter_map(|entry| {
            let metadata = entry.metadata().ok()?;
            metadata.is_file().then(|| {
                (
                    metadata.modified().unwrap_or(std::time::UNIX_EPOCH),
                    entry.path(),
                )
            })
        })
        .collect();
    transcripts.sort_by_key(|transcript| std::cmp::Reverse(transcript.0));
    for (_, path) in transcripts.into_iter().take(3) {
        let Ok(file) = fs::File::open(&path) else {
            continue;
        };
        for line in BufReader::new(file.take(512 * 1024)).lines().take(40) {
            let Ok(line) = line else {
                break;
            };
            if !line.contains("\"cwd\"") {
                continue;
            }
            let Ok(value) = serde_json::from_str::<serde_json::Value>(&line) else {
                continue;
            };
            let Some(cwd) = value.get("cwd").and_then(serde_json::Value::as_str) else {
                continue;
            };
            if !cwd.trim().is_empty() && sanitize_slug(cwd) == slug {
                return Some(cwd.to_owned());
            }
        }
    }
    None
}

/// First defined `autoMemoryDirectory` wins (local, checked-in, user). An
/// invalid value also wins and cancels the relocation, mirroring the
/// observed native fallback to the default slug directory.
fn auto_memory_directory(home: &Path, project: &Path) -> Option<PathBuf> {
    let candidates = [
        project.join(".claude").join("settings.local.json"),
        project.join(".claude").join("settings.json"),
        config_root(home).join("settings.json"),
    ];
    for path in candidates {
        let Some(value) = directory_setting(&path) else {
            continue;
        };
        return accepted_memory_directory(&value, home);
    }
    None
}

fn directory_setting(path: &Path) -> Option<String> {
    let text = transaction::read_native(path).ok()?;
    if text.trim().is_empty() {
        return None;
    }
    let parsed = format::parse(FileKind::Json, &text).ok()?;
    parsed
        .get(DIRECTORY_KEY)?
        .as_str()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
}

/// Only the forms verified live or documented in the settings schema
/// relocate: `~/…`, POSIX-absolute, or a forward-slash Windows drive path.
/// Backslash paths and bare names were probed and silently ignored.
fn accepted_memory_directory(value: &str, home: &Path) -> Option<PathBuf> {
    if value == "~" {
        return Some(home.to_path_buf());
    }
    if let Some(rest) = value.strip_prefix("~/") {
        if rest.contains('\\') {
            return None;
        }
        return Some(home.join(rest));
    }
    let windows_drive = value.as_bytes();
    let forward_absolute = value.starts_with('/')
        || (windows_drive.len() >= 3
            && windows_drive[0].is_ascii_alphabetic()
            && windows_drive[1] == b':'
            && windows_drive[2] == b'/');
    if forward_absolute && !value.contains('\\') {
        return Some(PathBuf::from(value));
    }
    None
}

/// Node `process.cwd()` keeps a non-verbatim Windows path; Rust `canonicalize`
/// returns the verbatim form, so the native slug is derived after stripping
/// the prefix. Case is kept: the native slug does not fold case.
fn native_cwd(project: &Path) -> PathBuf {
    let canonical = fs::canonicalize(project).unwrap_or_else(|_| project.to_path_buf());
    let text = canonical.to_string_lossy();
    let stripped = text.strip_prefix(r"\\?\").unwrap_or(&text);
    PathBuf::from(stripped)
}

fn project_slug(project: &Path) -> String {
    sanitize_slug(&native_cwd(project).to_string_lossy())
}

/// Bundle `k`/`s0`: every character outside `[a-zA-Z0-9]` becomes `-` with
/// no run collapsing; over 200 characters the sanitized name is cut at 200
/// and suffixed with `-{Te(original)}` where `Te` is
/// `Math.abs(Ede(original)).toString(36)` over UTF-16 code units.
fn sanitize_slug(text: &str) -> String {
    let sanitized: String = text
        .chars()
        .map(|character| {
            if character.is_ascii_alphanumeric() {
                character
            } else {
                '-'
            }
        })
        .collect();
    if sanitized.chars().count() <= 200 {
        return sanitized;
    }
    let cut: String = sanitized.chars().take(200).collect();
    format!("{cut}-{}", djb2_abs_base36(text))
}

/// Bundle `Ede`: djb2 over UTF-16 code units in signed 32-bit; `Te` takes
/// the absolute value and renders base 36 like JS `Number::toString(36)`.
fn djb2_abs_base36(text: &str) -> String {
    let mut hash: i32 = 0;
    for unit in text.encode_utf16() {
        hash = hash.wrapping_mul(31).wrapping_add(i32::from(unit));
    }
    let mut value = (hash as i64).abs();
    if value == 0 {
        return "0".to_owned();
    }
    let mut digits = Vec::new();
    while value > 0 {
        digits.push(std::char::from_digit((value % 36) as u32, 36).unwrap_or('0'));
        value /= 36;
    }
    digits.into_iter().rev().collect()
}

fn current_if_exists(path: &Path) -> Result<Option<String>, String> {
    if path.exists() {
        transaction::read_native(path)
            .map_err(|error| format!("无法读取记忆索引，请重试：{error}"))
            .map(Some)
    } else {
        Ok(None)
    }
}

/// `- [title](id.md) — description`, one line, from the topic file's
/// frontmatter with a humanized id as fallback (native samples show
/// `user_profile.md` indexed as `[User profile]`).
fn index_line(id: &str, text: &str) -> String {
    let (name, description) = frontmatter(text);
    let title = name
        .map(|name| humanize(&name))
        .unwrap_or_else(|| humanize(id));
    let single = |value: &str| value.replace(['\r', '\n'], " ").trim().to_owned();
    let title = single(&title);
    let description = single(&description.unwrap_or_default());
    if description.is_empty() {
        format!("- [{title}]({id}.md)")
    } else {
        format!("- [{title}]({id}.md) — {description}")
    }
}

fn humanize(value: &str) -> String {
    let mut spaced: String = value
        .chars()
        .map(|character| {
            matches!(character, '-' | '_')
                .then_some(' ')
                .unwrap_or(character)
        })
        .collect::<String>()
        .trim()
        .to_owned();
    if let Some(first) = spaced.get_mut(0..1) {
        let upper: String = first.to_uppercase();
        spaced.replace_range(0..1, &upper);
    }
    spaced
}

/// Minimal `name`/`description` frontmatter reader for the native memory
/// topic format; `None` when the file carries no frontmatter.
fn frontmatter(text: &str) -> (Option<String>, Option<String>) {
    let mut lines = text.lines();
    if lines.next().map(str::trim) != Some("---") {
        return (None, None);
    }
    let (mut name, mut description) = (None, None);
    for line in lines {
        let trimmed = line.trim_end();
        if trimmed.trim() == "---" {
            return (name, description);
        }
        if let Some(value) = trimmed.strip_prefix("name:") {
            name = Some(value.trim().to_owned());
        } else if let Some(value) = trimmed.strip_prefix("description:") {
            description = Some(value.trim().trim_matches('"').to_owned());
        }
    }
    (None, None)
}

/// Replaces or removes the single index line pointing at `<id>.md`, or
/// appends the new line when no line exists yet. Unknown lines and ordering
/// are preserved; the native index is never rebuilt from scratch.
fn replace_index_line(current: &str, id: &str, next: Option<&str>) -> Result<String, String> {
    let target = format!("]({id}.md)");
    let ends_with_newline = current.ends_with('\n');
    let body = current.strip_suffix('\n').unwrap_or(current);
    let mut lines: Vec<String> = body.split('\n').map(str::to_owned).collect();
    let position = lines.iter().position(|line| line.contains(&target));
    match (position, next) {
        (Some(index), Some(line)) => lines[index] = line.to_owned(),
        (Some(index), None) => {
            lines.remove(index);
        }
        (None, Some(line)) => lines.push(line.to_owned()),
        (None, None) => {}
    }
    let mut updated = lines.join("\n");
    if (ends_with_newline || next.is_some()) && !updated.is_empty() {
        updated.push('\n');
    }
    Ok(updated)
}

