use std::collections::BTreeMap;
use std::fs;
use std::io::{Cursor, Read};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use base64::{engine::general_purpose::STANDARD, Engine};
use rusqlite::{params, OptionalExtension};
use serde::Serialize;
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::credentials::CredentialStore;
use crate::database::Database;
use crate::native::adapter::Scope;
use crate::native::transaction::{self, FileMutation};
use crate::adapters::Registry;
use crate::projects;
use super::skill_manifest::{self, SkillManifest};

pub(crate) const MAX_FILES: usize = 256;
pub(crate) const MAX_BYTES: usize = 12 * 1024 * 1024;

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct SkillUpstreamMeta {
    pub source_kind: String,
    pub upstream_repo: Option<String>,
    pub upstream_ref: Option<String>,
    pub upstream_subpath: Option<String>,
    pub upstream_etag: Option<String>,
    pub last_checked_at: Option<u64>,
}

impl SkillUpstreamMeta {
    pub(crate) fn local() -> Self {
        Self {
            source_kind: "local".into(),
            ..Self::default()
        }
    }

    pub(crate) fn draft() -> Self {
        Self {
            source_kind: "draft".into(),
            ..Self::default()
        }
    }

    pub(crate) fn local_zip() -> Self {
        Self {
            source_kind: "local_zip".into(),
            ..Self::default()
        }
    }

    pub(crate) fn https_zip(etag: Option<String>, checked_at: Option<u64>) -> Self {
        Self {
            source_kind: "https_zip".into(),
            upstream_etag: etag,
            last_checked_at: checked_at,
            ..Self::default()
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillPackage {
    pub id: String,
    pub name: String,
    pub description: String,
    pub compatibility: Option<String>,
    pub source: String,
    pub digest: String,
    pub file_count: usize,
    pub updated_at: u64,
    pub in_library: bool,
    /// Specification issue codes from the package SKILL.md.
    pub issues: Vec<String>,
    pub source_kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub upstream_repo: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub upstream_ref: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub upstream_subpath: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub upstream_etag: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_checked_at: Option<u64>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillInstallation {
    pub context_id: Option<String>,
    pub package_id: String,
    pub tool_id: String,
    pub scope: Scope,
    pub project_path: Option<String>,
    pub target_path: String,
    pub digest: String,
    pub state: &'static str,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillTargetResult {
    pub tool_id: String,
    pub scope: Scope,
    pub project_path: Option<String>,
    pub path: Option<String>,
    pub status: &'static str,
    pub detail: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeSkillEntry {
    pub name: String,
    pub path: String,
    /// Only managed installations need a full package digest during listing.
    pub digest: Option<String>,
    pub state: &'static str,
    pub detail: String,
    pub package_id: Option<String>,
    /// `writable`, `read_only`, or `plugin`. Plugin rows stay out of skill observations.
    pub source: &'static str,
    pub plugin_name: Option<String>,
    pub plugin_enabled: Option<bool>,
    /// Specification issue codes; empty when SKILL.md is absent or unreadable.
    pub issues: Vec<String>,
    /// A read-only observation can still be switched through the CLI's own
    /// native override (for example OMP `disabledExtensions`).
    #[serde(default)]
    pub switchable: bool,
    /// Effective native override for a switchable observation; absent when the
    /// CLI has no override or the entry is writable.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeSkillDocument {
    pub name: String,
    pub path: String,
    pub content: String,
}

/// One attachment beside SKILL.md, by path relative to the skill directory.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillFileEntry {
    pub path: String,
    pub size: Option<u64>,
    pub readable: bool,
    pub detail: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillFileListing {
    pub files: Vec<SkillFileEntry>,
    /// The file or byte limit stopped the walk; `files` is what was read.
    pub truncated: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillFilePreview {
    pub path: String,
    pub size: u64,
    /// Absent when the file is over the read limit.
    pub digest: Option<String>,
    pub text: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillTargetPreview {
    pub path: String,
    pub status: &'static str,
    pub detail: String,
    pub preview_token: Option<String>,
    pub existing_digest: Option<String>,
    pub package_digest: String,
    pub changes: Vec<SkillFileChange>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillImportPreview {
    pub name: String,
    pub source: String,
    pub digest: String,
    pub file_count: usize,
    pub compatibility: Option<String>,
    pub manifest: SkillManifest,
    pub existing_digest: Option<String>,
    pub changed_files: Vec<String>,
    pub changes: Vec<SkillFileChange>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillFileChange {
    pub path: String,
    pub before: Option<String>,
    pub after: Option<String>,
    pub before_size: Option<usize>,
    pub after_size: Option<usize>,
    pub before_digest: Option<String>,
    pub after_digest: Option<String>,
}

pub(crate) struct Candidate {
    pub(crate) name: String,
    pub(crate) manifest: SkillManifest,
    pub(crate) source: String,
    pub(crate) files: BTreeMap<String, String>,
    pub(crate) digest: String,
    pub(crate) upstream: SkillUpstreamMeta,
}

const TEXT_PREVIEW_BYTES: usize = 256 * 1024;

/// Text for small UTF-8 files without NUL bytes, plus size and SHA-256.
/// Shared by import diffs and attachment previews.
fn file_summary(bytes: &[u8]) -> (Option<String>, usize, String) {
    let text = (bytes.len() <= TEXT_PREVIEW_BYTES && !bytes.contains(&0))
        .then(|| std::str::from_utf8(bytes).ok().map(str::to_owned))
        .flatten();
    (text, bytes.len(), crate::hex_lower(&Sha256::digest(bytes)))
}

fn compare_files(
    old_files: &BTreeMap<String, String>,
    new_files: &BTreeMap<String, String>,
) -> Result<Vec<SkillFileChange>, String> {
    old_files
        .keys()
        .chain(new_files.keys())
        .collect::<std::collections::BTreeSet<_>>()
        .into_iter()
        .filter(|name| old_files.get(*name) != new_files.get(*name))
        .map(|path| {
            let decode = |encoded: Option<&String>| {
                encoded
                    .map(|value| STANDARD.decode(value).map_err(|_| "Skills 包文件损坏"))
                    .transpose()
            };
            let before = decode(old_files.get(path))?;
            let after = decode(new_files.get(path))?;
            let summary =
                |value: Option<&Vec<u8>>| -> (Option<String>, Option<usize>, Option<String>) {
                    match value.map(|bytes| file_summary(bytes)) {
                        Some((text, size, hash)) => (text, Some(size), Some(hash)),
                        None => (None, None, None),
                    }
                };
            let (before, before_size, before_digest) = summary(before.as_ref());
            let (after, after_size, after_digest) = summary(after.as_ref());
            Ok(SkillFileChange {
                path: path.clone(),
                before,
                after,
                before_size,
                after_size,
                before_digest,
                after_digest,
            })
        })
        .collect()
}

pub(crate) fn preview_candidate(db: &Database, candidate: &Candidate) -> Result<SkillImportPreview, String> {
    let existing: Option<(String, String)> = db.with_connection(|conn| {
        conn.query_row(
            "SELECT digest, files_json FROM skill_packages WHERE name = ?1",
            [&candidate.name],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(|error| error.to_string())
    })?;
    let old_files: BTreeMap<String, String> = existing
        .as_ref()
        .map(|(_, text)| serde_json::from_str(text).map_err(|_| "已有 Skills 包内容损坏"))
        .transpose()?
        .unwrap_or_default();
    let changes = compare_files(&old_files, &candidate.files)?;
    let changed_files = changes.iter().map(|change| change.path.clone()).collect();
    Ok(SkillImportPreview {
        name: candidate.name.clone(),
        source: candidate.source.clone(),
        digest: candidate.digest.clone(),
        file_count: candidate.files.len(),
        compatibility: candidate.manifest.compatibility.clone(),
        manifest: candidate.manifest.clone(),
        existing_digest: existing.map(|(digest, _)| digest),
        changed_files,
        changes,
    })
}

fn manifest_info(
    files: &BTreeMap<String, String>,
    name: &str,
) -> Result<SkillManifest, String> {
    // Directory name is the identity. Frontmatter fields are metadata for
    // display; specification problems are issues, not a reason to hide a skill.
    let Some(encoded) = files.get("SKILL.md") else {
        return Ok(SkillManifest::default());
    };
    let text = String::from_utf8(STANDARD.decode(encoded).map_err(|_| "SKILL.md 编码错误")?)
        .map_err(|_| "SKILL.md 应为 UTF-8")?;
    Ok(skill_manifest::analyze(&text, name))
}

/// Description and issue codes of a native skill directory.
type NativeSummary = (String, Vec<String>);

// Listing a native directory is not importing a distributable package. Read
// only its document; attachments are validated by preview/import and mutations.
fn native_description(path: &Path) -> Result<NativeSummary, String> {
    let file = path.join("SKILL.md");
    let meta = match fs::symlink_metadata(&file) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok((String::new(), Vec::new())),
        Err(error) => return Err(error.to_string()),
    };
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err("SKILL.md 应为普通文件".into());
    }
    let mut bytes = Vec::new();
    fs::File::open(file).map_err(|error| error.to_string())?
        .take(MAX_BYTES as u64 + 1).read_to_end(&mut bytes).map_err(|error| error.to_string())?;
    if bytes.len() > MAX_BYTES {
        return Err("SKILL.md 超过 12 MiB".into());
    }
    let text = std::str::from_utf8(&bytes).map_err(|_| "SKILL.md 应为 UTF-8")?;
    let name = path.file_name().and_then(|value| value.to_str()).unwrap_or_default();
    let manifest = skill_manifest::analyze(text, name);
    let issues = manifest.issue_codes();
    Ok((manifest.description, issues))
}

struct SkillFile {
    name: String,
    file: PathBuf,
    writable: bool,
    plugin: bool,
    /// Canonical root of the plugin that ships this skill.
    plugin_root: Option<PathBuf>,
}

fn skill_directory_name(directory: &str) -> Result<&str, String> {
    Path::new(directory)
        .file_name()
        .and_then(|value| value.to_str())
        .filter(|name| !name.is_empty() && *name != "." && *name != ".." && !name.contains(['/', '\\']))
        .ok_or_else(|| "Skills 目录名无效".into())
}

fn same_directory(requested: &Path, dir: &Path) -> bool {
    let Ok(requested) = requested.canonicalize() else {
        return false;
    };
    let Ok(dir) = dir.canonicalize() else {
        return false;
    };
    requested == dir
}

fn skill_markdown(
    db: &Database,
    registry: &Registry,
    home: &Path,
    tool: &str,
    scope: Scope,
    project_path: Option<&str>,
    directory: &str,
) -> Result<SkillFile, String> {
    let (placeholder, _) = target(registry, home, tool, scope, project_path, "placeholder")?;
    let root = placeholder.parent().ok_or("Skills 原生目录无效")?;
    let requested = Path::new(directory);
    let name = skill_directory_name(directory)?;
    let dir = root.join(name);
    if dir.is_dir() && same_directory(requested, &dir) {
        return Ok(SkillFile {
            name: name.to_owned(),
            file: dir.join("SKILL.md"),
            writable: true,
            plugin: false,
            plugin_root: None,
        });
    }
    let adapter = registry.get(tool).ok_or("此 CLI 尚无注册适配器")?;
    let project = if scope == Scope::Project {
        Some(projects::checked_directory(project_path.ok_or("请选择项目目录")?)?)
    } else {
        None
    };
    for observation in adapter.skill_observations(scope, home, project.as_deref()) {
        let dir = observation.root.join(name);
        if dir.is_dir() && same_directory(requested, &dir) {
            return Ok(SkillFile {
                name: name.to_owned(),
                file: dir.join("SKILL.md"),
                writable: false,
                plugin: false,
                plugin_root: None,
            });
        }
    }
    for declaration in adapter.skill_declarations(scope, home, project.as_deref()) {
        if declaration.root.is_dir() && same_directory(requested, &declaration.root) {
            return Ok(SkillFile {
                name: name.to_owned(),
                file: declaration.root.join("SKILL.md"),
                writable: false,
                plugin: false,
                plugin_root: None,
            });
        }
    }
    for skill in plugin_skill_directories(db, registry, home, tool, scope, project_path)? {
        if same_directory(requested, &skill.path) {
            return Ok(SkillFile {
                name: skill.name,
                file: skill.path.join("SKILL.md"),
                writable: false,
                plugin: true,
                plugin_root: Some(skill.root),
            });
        }
    }
    Err("Skill 不在当前工具的 Skills 目录".into())
}

pub fn read_document(
    db: &Database,
    registry: &Registry,
    home: &Path,
    tool: &str,
    scope: Scope,
    project_path: Option<&str>,
    directory: &str,
) -> Result<NativeSkillDocument, String> {
    let _context = crate::accounts::selection::enter_bound(db, home, tool, scope, project_path.map(Path::new))?;
    let located = skill_markdown(db, registry, home, tool, scope, project_path, directory)?;
    let content = transaction::read_native(&located.file)?;
    Ok(NativeSkillDocument { name: located.name, path: directory.to_owned(), content })
}

#[allow(clippy::too_many_arguments)]
pub fn save_document(
    db: &Database,
    credentials: &dyn CredentialStore,
    registry: &Registry,
    home: &Path,
    tool: &str,
    scope: Scope,
    project_path: Option<&str>,
    directory: &str,
    baseline: &str,
    content: &str,
) -> Result<(), String> {
    let _context = crate::accounts::selection::enter_bound(db, home, tool, scope, project_path.map(Path::new))?;
    let located = skill_markdown(db, registry, home, tool, scope, project_path, directory)?;
    if !located.writable {
        return Err(if located.plugin {
            "插件内的 Skill 只读，不能保存".into()
        } else {
            "兼容目录和内置 Skill 只读，不能保存".into()
        });
    }
    let file = located.file;
    let exists = file.is_file();
    let current = if exists { transaction::read_native(&file)? } else { String::new() };
    if current != baseline {
        return Err("SKILL.md 已被外部修改，请重新打开".into());
    }
    if current == content {
        return Ok(());
    }
    transaction::apply_files(db, credentials, &[FileMutation {
        path: file,
        baseline: if exists { Some(current) } else { None },
        contents: Some(content.to_owned()),
    }], |_| Ok(()))?;
    Ok(())
}

/// Canonical directory of a located skill; a linked skill directory reads from its target.
fn located_root(located: &SkillFile) -> Result<PathBuf, String> {
    let dir = located.file.parent().ok_or("Skills 目录无效")?;
    resolved_skill_dir(dir)?.canonicalize().map_err(|error| error.to_string())
}

fn unreadable_file(path: String, detail: impl Into<String>) -> SkillFileEntry {
    SkillFileEntry { path, size: None, readable: false, detail: detail.into() }
}

/// Lists files by metadata only. Links are not followed and one failed entry
/// does not stop the rest; the shared file and byte limits end the walk.
fn list_attachments(root: &Path) -> SkillFileListing {
    let mut files = Vec::new();
    let mut total: u64 = 0;
    let mut truncated = false;
    let mut pending = vec![(root.to_path_buf(), String::new())];
    'walk: while let Some((dir, prefix)) = pending.pop() {
        let children = match fs::read_dir(&dir) {
            Ok(children) => children,
            Err(error) => {
                if !prefix.is_empty() {
                    files.push(unreadable_file(prefix, error.to_string()));
                }
                continue;
            }
        };
        let mut children = children.collect::<Vec<_>>();
        children.sort_by_key(|entry| entry.as_ref().map(|entry| entry.file_name()).ok());
        for child in children {
            if files.len() >= MAX_FILES {
                truncated = true;
                break 'walk;
            }
            let child = match child {
                Ok(child) => child,
                Err(error) => {
                    files.push(unreadable_file(prefix.clone(), error.to_string()));
                    continue;
                }
            };
            let name = child.file_name().to_string_lossy().into_owned();
            let relative = if prefix.is_empty() { name.clone() } else { format!("{prefix}/{name}") };
            if prefix.is_empty() && name == "SKILL.md" {
                continue;
            }
            if child.file_name().to_str().is_none() {
                files.push(unreadable_file(relative, "文件名无法识别"));
                continue;
            }
            match fs::symlink_metadata(child.path()) {
                Err(error) => files.push(unreadable_file(relative, error.to_string())),
                Ok(meta) if meta.file_type().is_symlink() => {
                    files.push(unreadable_file(relative, "符号链接不读取"));
                }
                Ok(meta) if meta.is_dir() => pending.push((child.path(), relative)),
                Ok(meta) if meta.is_file() => {
                    total = total.saturating_add(meta.len());
                    if total > MAX_BYTES as u64 {
                        truncated = true;
                        break 'walk;
                    }
                    files.push(SkillFileEntry { path: relative, size: Some(meta.len()), readable: true, detail: String::new() });
                }
                Ok(_) => files.push(unreadable_file(relative, "不是普通文件")),
            }
        }
    }
    files.sort_by(|a, b| a.path.cmp(&b.path));
    SkillFileListing { files, truncated }
}

/// Attachments of a skill on the current tool and scope. Read-only.
pub fn list_files(
    db: &Database,
    registry: &Registry,
    home: &Path,
    tool: &str,
    scope: Scope,
    project_path: Option<&str>,
    directory: &str,
) -> Result<SkillFileListing, String> {
    let _context = crate::accounts::selection::enter_bound(db, home, tool, scope, project_path.map(Path::new))?;
    let located = skill_markdown(db, registry, home, tool, scope, project_path, directory)?;
    Ok(list_attachments(&located_root(&located)?))
}

/// One attachment for read-only preview. The path stays inside the skill
/// directory and is never a link.
#[allow(clippy::too_many_arguments)]
pub fn read_file(
    db: &Database,
    registry: &Registry,
    home: &Path,
    tool: &str,
    scope: Scope,
    project_path: Option<&str>,
    directory: &str,
    relative: &str,
) -> Result<SkillFilePreview, String> {
    let _context = crate::accounts::selection::enter_bound(db, home, tool, scope, project_path.map(Path::new))?;
    let located = skill_markdown(db, registry, home, tool, scope, project_path, directory)?;
    let root = located_root(&located)?;
    read_attachment(&root, relative)
}

fn read_attachment(root: &Path, relative: &str) -> Result<SkillFilePreview, String> {
    let normal = !relative.is_empty()
        && !relative.contains('\\')
        && relative.split('/').all(|part| !part.is_empty() && part != "." && part != "..")
        && Path::new(relative).components().all(|part| matches!(part, std::path::Component::Normal(_)));
    if !normal {
        return Err("附带文件路径无效".into());
    }
    let path = root.join(relative);
    let meta = fs::symlink_metadata(&path).map_err(|error| error.to_string())?;
    if meta.file_type().is_symlink() {
        return Err("符号链接不读取".into());
    }
    if !meta.is_file() {
        return Err("不是普通文件".into());
    }
    // A linked parent directory can still lead outside the skill.
    if !within_root(root, &path) {
        return Err("附带文件不在 Skill 目录内".into());
    }
    preview_file(&path, relative, meta.len())
}

fn preview_file(path: &Path, display: &str, length: u64) -> Result<SkillFilePreview, String> {
    if length > MAX_BYTES as u64 {
        return Ok(SkillFilePreview { path: display.to_owned(), size: length, digest: None, text: None });
    }
    let mut bytes = Vec::new();
    fs::File::open(path).map_err(|error| error.to_string())?
        .take(MAX_BYTES as u64 + 1).read_to_end(&mut bytes).map_err(|error| error.to_string())?;
    let (text, size, digest) = file_summary(&bytes);
    Ok(SkillFilePreview { path: display.to_owned(), size: size as u64, digest: Some(digest), text })
}

/// Most targets one document may ask to resolve in a single call.
const MAX_REFERENCE_TARGETS: usize = 400;
/// Directory entries a bare file name search may visit per tier.
const MAX_REFERENCE_WALK: usize = 4000;

/// Where links in a skill may lead: the plugin that ships it, otherwise the
/// Skills directory that holds it (shared `../_shared` documents live there).
/// A container that is, or holds, the home directory is never used.
fn reference_root(located: &SkillFile, skill_root: &Path, home: &Path) -> PathBuf {
    if let Some(root) = located.plugin_root.as_deref() {
        if !root.as_os_str().is_empty() && within_root(root, skill_root) && !within_root(root, home) {
            return root.to_path_buf();
        }
    }
    match skill_root.parent() {
        Some(parent) if parent.parent().is_some() && !within_root(parent, home) => parent.to_path_buf(),
        _ => skill_root.to_path_buf(),
    }
}

fn same_component(left: std::path::Component, right: std::path::Component) -> bool {
    if cfg!(windows) {
        left.as_os_str().eq_ignore_ascii_case(right.as_os_str())
    } else {
        left == right
    }
}

/// Component-wise prefix test without touching the file system.
fn lexically_within(root: &Path, path: &Path) -> bool {
    let root: Vec<_> = root.components().collect();
    let path: Vec<_> = path.components().collect();
    path.len() >= root.len() && root.iter().zip(&path).all(|(left, right)| same_component(*left, *right))
}

/// Joins a `/`-separated relative path, resolving `.` and `..` by text.
fn join_reference(base: &Path, relative: &str) -> Option<PathBuf> {
    let mut out = base.to_path_buf();
    for part in relative.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                if !out.pop() {
                    return None;
                }
            }
            name if name.contains(['\\', ':', '\0']) => return None,
            name => out.push(name),
        }
    }
    Some(out)
}

/// `file` relative to `skill_root` with `/` separators; leading `..` for shared files.
fn relative_reference(skill_root: &Path, file: &Path) -> Option<String> {
    let from: Vec<_> = skill_root.components().collect();
    let to: Vec<_> = file.components().collect();
    let common = from.iter().zip(&to).take_while(|(left, right)| same_component(**left, **right)).count();
    if common == 0 {
        return None;
    }
    let mut parts = vec!["..".to_owned(); from.len() - common];
    for part in &to[common..] {
        parts.push(part.as_os_str().to_str()?.to_owned());
    }
    (!parts.is_empty()).then(|| parts.join("/"))
}

/// A regular, unlinked file inside `reference_root`, by path relative to the skill directory.
fn reference_file(skill_root: &Path, reference_root: &Path, relative: &str) -> Option<PathBuf> {
    let path = join_reference(skill_root, relative)?;
    if !lexically_within(reference_root, &path) {
        return None;
    }
    let meta = fs::symlink_metadata(&path).ok()?;
    if meta.file_type().is_symlink() || !meta.is_file() || !within_root(reference_root, &path) {
        return None;
    }
    Some(path)
}

/// Markdown link targets arrive percent-encoded for spaces and non-ASCII names.
fn percent_decode(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        let hex = (bytes[index] == b'%' && index + 2 < bytes.len())
            .then(|| std::str::from_utf8(&bytes[index + 1..index + 3]).ok().and_then(|hex| u8::from_str_radix(hex, 16).ok()))
            .flatten();
        if let Some(byte) = hex {
            out.push(byte);
            index += 3;
        } else {
            out.push(bytes[index]);
            index += 1;
        }
    }
    String::from_utf8(out).ok()
}

const PLUGIN_ROOT_PREFIXES: [&str; 4] = ["<plugin_root>/", "${CLAUDE_PLUGIN_ROOT}/", "$CLAUDE_PLUGIN_ROOT/", "${PLUGIN_ROOT}/"];

/// The path part of a link or inline code target, and whether it starts at the plugin root.
fn reference_target(target: &str) -> Option<(bool, String)> {
    let mut text = target.trim();
    if text.starts_with('<') && text.ends_with('>') && !text.starts_with("<plugin_root>") {
        text = &text[1..text.len() - 1];
    }
    let text = text.split(['#', '?']).next().unwrap_or_default().replace('\\', "/");
    let text = percent_decode(&text)?;
    let (from_plugin, rest) = match PLUGIN_ROOT_PREFIXES.iter().find(|prefix| text.starts_with(**prefix)) {
        Some(prefix) => (true, text[prefix.len()..].to_owned()),
        None => (false, text),
    };
    let invalid = rest.is_empty()
        || rest.ends_with('/')
        || rest.contains("://")
        || rest.starts_with('/')
        || rest.starts_with('~')
        || rest.contains([':', '<', '>', '*', '|', '"', '\0', '\n', '\r']);
    (!invalid).then_some((from_plugin, rest))
}

/// Files named `name` under `root`, skipping links, hidden and dependency folders.
fn find_by_name(root: &Path, name: &str, depth: usize, skip: Option<&Path>) -> Vec<PathBuf> {
    let mut found = Vec::new();
    let mut visited = 0;
    let mut pending = vec![(root.to_path_buf(), 0)];
    while let Some((dir, level)) = pending.pop() {
        let Ok(children) = fs::read_dir(&dir) else { continue };
        for child in children.flatten() {
            visited += 1;
            if visited > MAX_REFERENCE_WALK {
                return found;
            }
            let file_name = child.file_name();
            let Some(child_name) = file_name.to_str() else { continue };
            let Ok(meta) = fs::symlink_metadata(child.path()) else { continue };
            if meta.file_type().is_symlink() {
                continue;
            }
            if meta.is_dir() {
                let path = child.path();
                let skipped = skip.is_some_and(|skip| paths_equivalent(skip, &path));
                if level + 1 < depth && !skipped && !child_name.starts_with('.') && child_name != "node_modules" {
                    pending.push((path, level + 1));
                }
            } else if meta.is_file() && child_name == name {
                found.push(child.path());
            }
        }
    }
    found
}

/// Resolves link and inline-code targets of one document to paths relative to
/// the skill directory. `from` is that document, also relative (`SKILL.md`,
/// `references/a.md`, `../_shared/b.md`). Unresolved targets are `None`.
/// A bare file name matches a unique file in the skill, then in the Skills
/// directory around it. Read-only.
#[allow(clippy::too_many_arguments)]
pub fn resolve_references(
    db: &Database,
    registry: &Registry,
    home: &Path,
    tool: &str,
    scope: Scope,
    project_path: Option<&str>,
    directory: &str,
    from: &str,
    targets: &[String],
) -> Result<Vec<Option<String>>, String> {
    let _context = crate::accounts::selection::enter_bound(db, home, tool, scope, project_path.map(Path::new))?;
    let located = skill_markdown(db, registry, home, tool, scope, project_path, directory)?;
    let skill_root = located_root(&located)?;
    let root = reference_root(&located, &skill_root, home);
    Ok(resolve_in(&skill_root, &root, located.plugin_root.is_some(), from, targets))
}

fn resolve_in(skill_root: &Path, root: &Path, plugin: bool, from: &str, targets: &[String]) -> Vec<Option<String>> {
    let from_dir = reference_target(from)
        .and_then(|(_, from)| join_reference(skill_root, &from))
        .filter(|path| lexically_within(root, path))
        .and_then(|path| path.parent().map(Path::to_path_buf))
        .unwrap_or_else(|| skill_root.to_path_buf());
    let container = skill_root.parent().filter(|parent| lexically_within(root, parent) && *parent != skill_root);
    let mut names: BTreeMap<String, Option<PathBuf>> = BTreeMap::new();
    targets.iter().take(MAX_REFERENCE_TARGETS).map(|target| {
        let (from_plugin, rest) = reference_target(target)?;
        let mut bases = Vec::new();
        if from_plugin {
            if !plugin {
                return None;
            }
            bases.push(root.to_path_buf());
        } else {
            bases.extend([from_dir.clone(), skill_root.to_path_buf(), root.to_path_buf()]);
        }
        let mut file = bases.iter().find_map(|base| {
            let relative = relative_reference(skill_root, &join_reference(base, &rest)?)?;
            reference_file(skill_root, root, &relative)
        });
        if file.is_none() && !from_plugin && !rest.contains('/') && rest.contains('.') {
            file = names.entry(rest.clone()).or_insert_with(|| {
                let unique = |found: Vec<PathBuf>| if found.len() == 1 { found.into_iter().next() } else { None };
                let here = find_by_name(skill_root, &rest, 4, None);
                if !here.is_empty() {
                    return unique(here);
                }
                container.and_then(|container| unique(find_by_name(container, &rest, 3, Some(skill_root))))
            }).clone().filter(|path| within_root(root, path));
        }
        let canonical = file?.canonicalize().ok()?;
        relative_reference(skill_root, &canonical)
    }).collect()
}

/// One referenced file for read-only viewing: an attachment, or a shared file
/// beside the skill (`../_shared/core.md`) inside the same reference root.
#[allow(clippy::too_many_arguments)]
pub fn read_reference(
    db: &Database,
    registry: &Registry,
    home: &Path,
    tool: &str,
    scope: Scope,
    project_path: Option<&str>,
    directory: &str,
    relative: &str,
) -> Result<SkillFilePreview, String> {
    let _context = crate::accounts::selection::enter_bound(db, home, tool, scope, project_path.map(Path::new))?;
    let located = skill_markdown(db, registry, home, tool, scope, project_path, directory)?;
    let skill_root = located_root(&located)?;
    let root = reference_root(&located, &skill_root, home);
    read_reference_in(&skill_root, &root, relative)
}

fn read_reference_in(skill_root: &Path, root: &Path, relative: &str) -> Result<SkillFilePreview, String> {
    let valid = !relative.is_empty()
        && !relative.contains(['\\', ':', '\0'])
        && !relative.starts_with('/')
        && relative.split('/').all(|part| !part.is_empty() && part != ".");
    let file = valid.then(|| reference_file(skill_root, root, relative)).flatten().ok_or("引用文件不存在，或不在可读取范围内")?;
    let length = fs::metadata(&file).map_err(|error| error.to_string())?.len();
    preview_file(&file, relative, length)
}

fn lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

#[derive(Debug)]
struct SkillOperation {
    id: String,
    package_id: String,
    tool: String,
    scope_key: String,
    target: PathBuf,
    stage: PathBuf,
    backup: PathBuf,
    old_digest: Option<String>,
    old_managed_digest: Option<String>,
    new_digest: Option<String>,
    removing: bool,
    status: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillRecoveryIssue {
    pub context_id: Option<String>,
    pub operation_id: String,
    pub tool_id: String,
    pub scope: Scope,
    pub project_path: Option<String>,
    pub target_path: String,
    pub backup_path: String,
    pub detail: String,
    #[serde(skip)]
    pub scope_key: String,
}

impl SkillRecoveryIssue {
    fn from_operation(op: &SkillOperation, detail: String) -> Self {
        Self {
            context_id: crate::accounts::selection::split_key(&op.scope_key).0.map(str::to_owned),
            operation_id: op.id.clone(),
            tool_id: op.tool.clone(),
            scope: if crate::accounts::selection::split_key(&op.scope_key).1 == "global" {
                Scope::Global
            } else {
                Scope::Project
            },
            project_path: crate::accounts::selection::split_key(&op.scope_key).1.strip_prefix("project:").map(str::to_owned),
            target_path: op.target.display().to_string(),
            backup_path: op.backup.display().to_string(),
            detail,
            scope_key: op.scope_key.clone(),
        }
    }

    pub fn affects(&self, tool: &str, scope_key: &str) -> bool {
        let (issue_context,issue_scope)=crate::accounts::selection::split_key(&self.scope_key);
        let (target_context,target_scope)=crate::accounts::selection::split_key(scope_key);
        let current=crate::accounts::selection::current(tool);
        let target_context=target_context.or(current.as_ref().map(|ctx|ctx.id.as_str()));
        self.tool_id==tool && if issue_scope=="global" {issue_context==target_context} else {issue_scope==target_scope}
    }

    fn message(&self) -> String {
        format!(
            "{}：{}；备份保留于 {}",
            self.tool_id, self.detail, self.backup_path
        )
    }
}

fn save_operation(db: &Database, operation: &SkillOperation) -> Result<(), String> {
    db.with_connection(|conn| conn.execute("INSERT INTO skill_operations (id, package_id, tool, scope_key, target_path, stage_path, backup_path, old_digest, old_managed_digest, new_digest, removing, status) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
        params![operation.id, operation.package_id, operation.tool, operation.scope_key, operation.target.display().to_string(), operation.stage.display().to_string(), operation.backup.display().to_string(), operation.old_digest, operation.old_managed_digest, operation.new_digest, operation.removing as i64, operation.status])
        .map(|_| ()).map_err(|error| error.to_string()))
}

fn clear_operation(db: &Database, id: &str) -> Result<(), String> {
    db.with_connection(|conn| {
        conn.execute("DELETE FROM skill_operations WHERE id = ?1", [id])
            .map(|_| ())
            .map_err(|error| error.to_string())
    })
}

fn mark_rollback(db: &Database, op: &SkillOperation) -> Result<(), String> {
    db.with_connection(|conn| {
        let tx = conn.transaction().map_err(|error| error.to_string())?;
        if let Some(digest) = op.old_managed_digest.as_deref() {
            tx.execute("INSERT INTO skill_installations (package_id, tool, scope_key, target_path, digest) VALUES (?1, ?2, ?3, ?4, ?5)
                ON CONFLICT(package_id, tool, scope_key) DO UPDATE SET target_path = excluded.target_path, digest = excluded.digest",
                params![op.package_id, op.tool, op.scope_key, op.target.display().to_string(), digest])
                .map_err(|error| error.to_string())?;
        } else {
            tx.execute("DELETE FROM skill_installations WHERE package_id = ?1 AND tool = ?2 AND scope_key = ?3",
                params![op.package_id, op.tool, op.scope_key]).map_err(|error| error.to_string())?;
        }
        tx.execute("UPDATE skill_operations SET status = 'rollback' WHERE id = ?1", [&op.id])
            .map_err(|error| error.to_string())?;
        tx.commit().map_err(|error| error.to_string())
    })
}

fn restore_rollback(op: &SkillOperation) -> Result<(), String> {
    let actual = on_disk(&op.target)?;
    if op.backup.exists() {
        let name = op
            .target
            .file_name()
            .and_then(|value| value.to_str())
            .ok_or("Skills 目录名无效")?;
        if actual.is_some() || on_disk_as(&op.backup, name)? != op.old_digest {
            return Err("Skills 备份或目标已变化，保留现场以便恢复".into());
        }
        fs::rename(&op.backup, &op.target).map_err(|error| error.to_string())?;
    } else if actual != op.old_digest {
        return Err("Skills 旧目录缺失，保留恢复记录".into());
    }
    Ok(())
}

fn verify_backup(op: &SkillOperation) -> Result<(), String> {
    let name = op
        .target
        .file_name()
        .and_then(|value| value.to_str())
        .ok_or("Skills 目录名无效")?;
    if on_disk_as(&op.backup, name)? != op.old_digest {
        return Err("Skills 备份内容与操作记录不符，已保留现场".into());
    }
    Ok(())
}

fn recover_locked_report(db: &Database) -> Result<Vec<SkillRecoveryIssue>, String> {
    let operations = db.with_connection(|conn| {
        let mut statement = conn.prepare("SELECT id, package_id, tool, scope_key, target_path, stage_path, backup_path, old_digest, old_managed_digest, new_digest, removing, status FROM skill_operations ORDER BY rowid").map_err(|error| error.to_string())?;
        let rows = statement.query_map([], |row| Ok(SkillOperation {
            id: row.get(0)?, package_id: row.get(1)?, tool: row.get(2)?, scope_key: row.get(3)?, target: PathBuf::from(row.get::<_, String>(4)?), stage: PathBuf::from(row.get::<_, String>(5)?), backup: PathBuf::from(row.get::<_, String>(6)?), old_digest: row.get(7)?, old_managed_digest: row.get(8)?, new_digest: row.get(9)?, removing: row.get::<_, i64>(10)? != 0, status: row.get(11)?, }))
            .map_err(|error| error.to_string())?.collect::<Result<Vec<_>, _>>().map_err(|error| error.to_string())?;
        Ok(rows)
    })?;
    let mut issues = Vec::new();
    for op in operations {
        let attempt = (|| {
            let parent = op.target.parent().ok_or("Skills 恢复路径无效")?;
            if op.stage.parent() != Some(parent)
                || (op.backup.parent() != Some(parent) && op.backup.parent() != parent.parent().map(|base| base.join(".cliora-disabled-skills")).as_deref())
                || op.stage.file_name().and_then(|v| v.to_str())
                    != Some(format!(".cliora-stage-{}", op.id).as_str())
                || op.backup.file_name().and_then(|v| v.to_str())
                    != Some(format!(".cliora-backup-{}", op.id).as_str())
            {
                return Err("Skills 恢复记录路径不匹配；请检查应用数据".into());
            }
            if op.status == "disabled" {
                let actual=on_disk(&op.target)?;
                if op.backup.exists() { verify_backup(&op)?; }
                else if actual==op.old_digest {
                    db.with_connection(|conn| { let tx=conn.transaction().map_err(|e| e.to_string())?;
                        tx.execute("INSERT INTO skill_installations(package_id,tool,scope_key,target_path,digest) VALUES (?1,?2,?3,?4,?5) ON CONFLICT(package_id,tool,scope_key) DO UPDATE SET target_path=excluded.target_path,digest=excluded.digest",params![op.package_id,op.tool,op.scope_key,op.target.display().to_string(),op.old_digest]).map_err(|e| e.to_string())?;
                        tx.execute("DELETE FROM skill_operations WHERE id=?1",[&op.id]).map_err(|e| e.to_string())?;tx.commit().map_err(|e| e.to_string()) })?;
                } else {return Err("Skills 停用存档缺失，保留恢复记录".into());}
                return Ok(());
            } else if op.status == "committed" {
                let actual = on_disk(&op.target)?;
                if actual == op.new_digest {
                    if op.backup.exists() {
                        verify_backup(&op)?;
                        fs::remove_dir_all(&op.backup).map_err(|error| error.to_string())?;
                    }
                } else if actual.is_none()
                    && !op.removing
                    && (op.backup.exists() || op.old_digest.is_none())
                {
                    mark_rollback(db, &op)?;
                    restore_rollback(&op)?;
                } else {
                    return Err(format!(
                        "Skills {} 在安装后再次变化，保留备份以便检查",
                        op.target.display()
                    ));
                }
            } else if op.status == "rollback" {
                restore_rollback(&op)?;
            } else if op.status == "prepared" {
                if op.backup.exists() {
                    verify_backup(&op)?;
                    let actual = on_disk(&op.target)?;
                    if actual.is_some() {
                        if actual != op.new_digest {
                            return Err("Skills 目录在中断后被外部修改，已保留现场".into());
                        }
                        fs::remove_dir_all(&op.target).map_err(|error| error.to_string())?;
                    }
                    fs::rename(&op.backup, &op.target).map_err(|error| error.to_string())?;
                } else {
                    let actual = on_disk(&op.target)?;
                    if op.old_digest.is_some() && actual != op.old_digest {
                        return Err("Skills 原目录已变化，无法自动恢复".into());
                    }
                    if op.old_digest.is_none() && actual.is_some() {
                        if actual != op.new_digest {
                            return Err("Skills 新目录在中断后被外部修改，已保留现场".into());
                        }
                        fs::remove_dir_all(&op.target).map_err(|error| error.to_string())?;
                    }
                }
            } else {
                return Err("Skills 恢复记录状态无效".into());
            }
            if op.stage.exists() {
                fs::remove_dir_all(&op.stage).map_err(|error| error.to_string())?;
            }
            clear_operation(db, &op.id)?;
            Ok::<(), String>(())
        })();
        if let Err(detail) = attempt {
            issues.push(SkillRecoveryIssue::from_operation(&op, detail));
        }
    }
    Ok(issues)
}

fn recover_operation_locked(db: &Database, operation_id: &str) -> Result<(), String> {
    let issues = recover_locked_report(db)?;
    issues
        .iter()
        .find(|issue| issue.operation_id == operation_id)
        .map_or(Ok(()), |issue| Err(issue.message()))
}

pub fn recover_report(db: &Database) -> Result<Vec<SkillRecoveryIssue>, String> {
    let _guard = lock().lock().map_err(|_| "Skills 恢复服务暂时不可用")?;
    recover_locked_report(db)
}

pub fn recover(db: &Database) -> Result<(), String> {
    let issues = recover_report(db)?;
    issues.first().map_or(Ok(()), |issue| Err(issue.message()))
}

fn timestamp() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |time| time.as_secs())
}
fn safe_name(value: &str) -> bool {
    skill_manifest::valid_name(value)
}
fn digest(files: &BTreeMap<String, String>) -> Result<String, String> {
    // Hash serialized bytes directly; don't allocate a second complete base64 package.
    let mut hash = Sha256::new();
    serde_json::to_writer(HashWriter(&mut hash), files).map_err(|error| error.to_string())?;
    Ok(crate::hex_lower(&hash.finalize()))
}
struct HashWriter<'a>(&'a mut Sha256);
impl std::io::Write for HashWriter<'_> {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0.update(bytes);
        Ok(bytes.len())
    }
    fn flush(&mut self) -> std::io::Result<()> { Ok(()) }
}
fn collect(
    root: &Path,
    dir: &Path,
    files: &mut BTreeMap<String, String>,
    bytes: &mut usize,
) -> Result<(), String> {
    for entry in fs::read_dir(dir).map_err(|error| error.to_string())? {
        let entry = entry.map_err(|error| error.to_string())?;
        let path = entry.path();
        let meta = fs::symlink_metadata(&path).map_err(|error| error.to_string())?;
        if meta.file_type().is_symlink() {
            return Err("Skills 包不能包含符号链接".into());
        }
        if meta.is_dir() {
            collect(root, &path, files, bytes)?;
            continue;
        }
        if !meta.is_file() {
            return Err("Skills 包只能包含普通文件".into());
        }
        if files.len() >= MAX_FILES {
            return Err("Skills 包文件数量超出上限".into());
        }
        let relative = path
            .strip_prefix(root)
            .map_err(|_| "Skills 文件不在来源目录中")?
            .components()
            .map(|part| part.as_os_str().to_str().ok_or("Skills 文件名无法识别"))
            .collect::<Result<Vec<_>, _>>()?
            .join("/");
        if meta.len() > (MAX_BYTES - *bytes) as u64 {
            return Err("Skills 包超过 12 MiB".into());
        }
        let contents = fs::read(path).map_err(|error| error.to_string())?;
        *bytes += contents.len();
        if *bytes > MAX_BYTES {
            return Err("Skills 包超过 12 MiB".into());
        }
        files.insert(relative, STANDARD.encode(contents));
    }
    Ok(())
}
fn resolved_skill_dir(path: &Path) -> Result<PathBuf, String> {
    if path.is_symlink() {
        let target = fs::canonicalize(path).map_err(|_| "Skills 链接目标不存在".to_string())?;
        if !target.is_dir() {
            return Err("Skills 链接目标不是普通目录".into());
        }
        return Ok(target);
    }
    if path.is_dir() {
        return Ok(path.to_path_buf());
    }
    Err("请选择普通 Skills 目录".into())
}
/// A Skill directory read as name, manifest, files by relative path, and checksum.
type SkillSnapshot = (String, SkillManifest, BTreeMap<String, String>, String);

fn snapshot(path: &Path) -> Result<SkillSnapshot, String> {
    let name = path
        .file_name()
        .and_then(|value| value.to_str())
        .ok_or("Skills 目录名无效")?
        .to_owned();
    if !safe_name(&name) {
        return Err("Skills 目录名需使用小写字母、数字和单个连字符".into());
    }
    let root = resolved_skill_dir(path)?;
    let mut files = BTreeMap::new();
    collect(&root, &root, &mut files, &mut 0)?;
    let manifest = manifest_info(&files, &name)?;
    let checksum = digest(&files)?;
    Ok((name, manifest, files, checksum))
}

fn local_candidate(source: &str) -> Result<Candidate, String> {
    let path = Path::new(source)
        .canonicalize()
        .map_err(|_| "Skills 来源目录不存在")?;
    let (name, manifest, files, checksum) = snapshot(&path)?;
    // A library package is a distributable bundle, so it still needs SKILL.md.
    // A directory already on a CLI can be opened and edited without one.
    if !files.contains_key("SKILL.md") {
        return Err("请选择包含 SKILL.md 的 Skills 目录".into());
    }
    Ok(Candidate {
        name,
        manifest,
        source: path.display().to_string(),
        files,
        digest: checksum,
        upstream: SkillUpstreamMeta::local(),
    })
}

/// Read a local Skills directory for remote upload without inserting it into
/// the local library database. Text files are returned as UTF-8 documents;
/// binary assets are intentionally skipped because the remote native layout
/// only materializes SKILL.md documents.
pub fn local_documents(source: &str) -> Result<(String, String, BTreeMap<String, String>), String> {
    let candidate = local_candidate(source)?;
    let mut documents = BTreeMap::new();
    for (path, encoded) in candidate.files {
        let bytes = STANDARD.decode(encoded).map_err(|error| error.to_string())?;
        if let Ok(text) = String::from_utf8(bytes) { documents.insert(path, text); }
    }
    Ok((candidate.name, candidate.manifest.description, documents))
}
pub fn preview_local(db: &Database, source: &str) -> Result<SkillImportPreview, String> {
    preview_candidate(db, &local_candidate(source)?)
}
pub fn import_local(
    db: &Database,
    source: &str,
    expected_new: Option<&str>,
    expected_existing: Option<&str>,
) -> Result<SkillPackage, String> {
    save_candidate(
        db,
        local_candidate(source)?,
        expected_new,
        expected_existing,
    )
}

fn draft_candidate(name: &str, content: &str) -> Result<Candidate, String> {
    let trimmed = name.trim();
    if !safe_name(trimmed) {
        return Err("Skills 目录名需使用小写字母、数字和单个连字符".into());
    }
    if content.trim().is_empty() {
        return Err("SKILL.md 正文不能为空".into());
    }
    if content.len() > MAX_BYTES {
        return Err("Skills 包超过 12 MiB".into());
    }
    let mut files = BTreeMap::new();
    files.insert("SKILL.md".to_owned(), STANDARD.encode(content.as_bytes()));
    let manifest = manifest_info(&files, trimmed)?;
    let checksum = digest(&files)?;
    Ok(Candidate {
        name: trimmed.to_owned(),
        manifest,
        source: format!("draft:{trimmed}"),
        files,
        digest: checksum,
        upstream: SkillUpstreamMeta::draft(),
    })
}

/// Compare a draft with the package of that name in the library. Writes nothing.
pub fn preview_draft(db: &Database, name: &str, content: &str) -> Result<SkillImportPreview, String> {
    preview_candidate(db, &draft_candidate(name, content)?)
}

/// Save a user-confirmed `SKILL.md` draft directly into the local Skill library,
/// preserving name/manifest validation and same-name CAS conflict checks.
pub fn save_draft(
    db: &Database,
    name: &str,
    content: &str,
    expected_existing: Option<&str>,
) -> Result<SkillPackage, String> {
    let candidate = draft_candidate(name, content)?;
    let new_digest = candidate.digest.clone();
    save_candidate(db, candidate, Some(new_digest.as_str()), expected_existing)
}
pub(crate) fn save_candidate(
    db: &Database,
    candidate: Candidate,
    expected_new: Option<&str>,
    expected_existing: Option<&str>,
) -> Result<SkillPackage, String> {
    let _guard = lock().lock().map_err(|_| "Skills 写入服务暂时不可用")?;
    let preview = preview_candidate(db, &candidate)?;
    if expected_new.is_some_and(|expected| expected != candidate.digest) || expected_existing.is_some() && expected_existing != preview.existing_digest.as_deref() {
        return Err("Skills 来源或同名包在预览后变化，请重新比较".into());
    }
    if preview.existing_digest.as_deref() != Some(&candidate.digest)
        && preview.existing_digest.is_some()
        && (expected_new != Some(candidate.digest.as_str())
            || expected_existing != preview.existing_digest.as_deref())
    {
        return Err("已有同名 Skills 包且内容不同；请比较变更文件后明确更新".into());
    }
    let Candidate {
        name,
        manifest,
        source,
        files,
        digest: checksum,
        upstream,
    } = candidate;
    let source_kind = if upstream.source_kind.trim().is_empty() {
        "local".to_owned()
    } else {
        upstream.source_kind
    };
    let issues = manifest.issue_codes();
    let SkillManifest { description, compatibility, .. } = manifest;
    let id = db
        .with_connection(|conn| {
            conn.query_row(
                "SELECT id FROM skill_packages WHERE name = ?1",
                [&name],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .map_err(|error| error.to_string())
        })?
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    let updated_at = timestamp();
    let last_checked_i64 = upstream.last_checked_at.map(|v| v as i64);
    db.with_connection(|conn| {
        let changed = conn.execute(
            "INSERT INTO skill_packages (
                id, name, description, source, digest, files_json, updated_at,
                source_kind, upstream_repo, upstream_ref, upstream_subpath, upstream_etag, last_checked_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
             ON CONFLICT(id) DO UPDATE SET
                description = excluded.description,
                source = excluded.source,
                digest = excluded.digest,
                files_json = excluded.files_json,
                updated_at = excluded.updated_at,
                source_kind = excluded.source_kind,
                upstream_repo = excluded.upstream_repo,
                upstream_ref = excluded.upstream_ref,
                upstream_subpath = excluded.upstream_subpath,
                upstream_etag = excluded.upstream_etag,
                last_checked_at = excluded.last_checked_at
             WHERE skill_packages.digest = ?14",
            params![
                id,
                name,
                description,
                source,
                checksum,
                serde_json::to_string(&files).map_err(|error| error.to_string())?,
                updated_at as i64,
                source_kind,
                upstream.upstream_repo,
                upstream.upstream_ref,
                upstream.upstream_subpath,
                upstream.upstream_etag,
                last_checked_i64,
                preview.existing_digest.as_deref().unwrap_or("")
            ],
        )
        .map_err(|error| error.to_string())?;
        if changed != 1 { return Err("同名 Skills 包在预览后变化，请重新比较".into()); }
        Ok(())
    })?;
    let in_library = db.with_connection(|conn| {
        conn.query_row("SELECT in_library FROM skill_packages WHERE id = ?1", [&id], |row| row.get::<_, i64>(0))
            .map(|value| value != 0)
            .map_err(|error| error.to_string())
    })?;
    Ok(SkillPackage {
        id,
        name,
        description,
        compatibility,
        source,
        digest: checksum,
        file_count: files.len(),
        in_library,
        updated_at,
        issues,
        source_kind,
        upstream_repo: upstream.upstream_repo,
        upstream_ref: upstream.upstream_ref,
        upstream_subpath: upstream.upstream_subpath,
        upstream_etag: upstream.upstream_etag,
        last_checked_at: upstream.last_checked_at,
    })
}

fn download_zip(source: &str) -> Result<Vec<u8>, String> {
    super::skill_remote::validate_public_https_url(source)?;
    let parsed = url::Url::parse(source).map_err(|_| "来源 URL 无效")?;
    let client = reqwest::blocking::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_secs(30))
        .build()
        .map_err(|error| error.to_string())?;
    let mut response = client
        .get(parsed)
        .send()
        .map_err(|error| format!("无法获取 Skills 归档：{error}"))?;
    if !response.status().is_success() {
        return Err(format!("Skills 归档请求返回 {}", response.status()));
    }
    let mut bytes = Vec::new();
    response
        .by_ref()
        .take((MAX_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|error| error.to_string())?;
    if bytes.len() > MAX_BYTES {
        return Err("Skills 归档下载超过 12 MiB".into());
    }
    Ok(bytes)
}

fn read_zip(source: &str) -> Result<Vec<u8>, String> {
    let file = std::fs::File::open(source).map_err(|_| "无法打开本地 ZIP 文件")?;
    if !file.metadata().map_err(|_| "无法读取 ZIP 文件信息")?.is_file() {
        return Err("请选择 ZIP 文件".into());
    }
    let mut bytes = Vec::new();
    file.take((MAX_BYTES + 1) as u64).read_to_end(&mut bytes).map_err(|_| "无法读取 ZIP 文件")?;
    if bytes.len() > MAX_BYTES { return Err("Skills ZIP 文件超过 12 MiB".into()); }
    Ok(bytes)
}

pub fn list_zip_entries(source: &str, local: bool) -> Result<Vec<String>, String> {
    let files = zip_files(if local { read_zip(source)? } else { download_zip(source)? })?;
    let roots = zip_roots(&files);
    if roots.is_empty() { return Err("归档中没有 SKILL.md，请选择完整的 Skills 包".into()); }
    Ok(roots)
}

pub fn preview_local_zip(db: &Database, source: &str, subdirectory: Option<&str>) -> Result<SkillImportPreview, String> {
    preview_candidate(db, &zip_candidate_with_upstream(source, subdirectory, read_zip(source)?, SkillUpstreamMeta::local_zip())?)
}

pub fn import_local_zip(db: &Database, source: &str, subdirectory: Option<&str>, expected_new: Option<&str>, expected_existing: Option<&str>) -> Result<SkillPackage, String> {
    save_candidate(db, zip_candidate_with_upstream(source, subdirectory, read_zip(source)?, SkillUpstreamMeta::local_zip())?, expected_new, expected_existing)
}
pub fn preview_https_zip(
    db: &Database,
    source: &str,
    subdirectory: Option<&str>,
) -> Result<SkillImportPreview, String> {
    preview_candidate(
        db,
        &zip_candidate_with_upstream(source, subdirectory, download_zip(source)?, SkillUpstreamMeta::https_zip(None, Some(timestamp())))?,
    )
}
pub fn import_https_zip(
    db: &Database,
    source: &str,
    subdirectory: Option<&str>,
    expected_new: Option<&str>,
    expected_existing: Option<&str>,
) -> Result<SkillPackage, String> {
    save_candidate(
        db,
        zip_candidate_with_upstream(source, subdirectory, download_zip(source)?, SkillUpstreamMeta::https_zip(None, Some(timestamp())))?,
        expected_new,
        expected_existing,
    )
}
fn zip_candidate_with_upstream(
    source: &str,
    subdirectory: Option<&str>,
    bytes: Vec<u8>,
    upstream: SkillUpstreamMeta,
) -> Result<Candidate, String> {
    let archive_files = zip_files(bytes)?;
    let prefix = if let Some(chosen) = subdirectory.filter(|value| !value.trim().is_empty()) {
        let chosen = chosen.trim_matches('/');
        if Path::new(chosen).components().any(|part| !matches!(part, std::path::Component::Normal(_))) {
            return Err("Skills 子目录路径无效".into());
        }
        chosen.to_owned()
    } else {
        let candidates = zip_roots(&archive_files);
        if candidates.len() != 1 { return Err("归档中找到零个或多个 SKILL.md；请选择 Skills 包".into()); }
        candidates[0].clone()
    };
    candidate_from_zip_files(source, prefix, archive_files, upstream)
}

pub(crate) fn zip_roots(files: &BTreeMap<String, Vec<u8>>) -> Vec<String> {
    files.keys().filter_map(|path| path.strip_suffix("/SKILL.md").or_else(|| (path == "SKILL.md").then_some(""))).map(str::to_owned).collect()
}

pub(crate) fn zip_files(bytes: Vec<u8>) -> Result<BTreeMap<String, Vec<u8>>, String> {
    let mut archive =
        zip::ZipArchive::new(Cursor::new(bytes)).map_err(|_| "来源不是可读取的 ZIP 归档")?;
    if archive.len() > MAX_FILES * 4 {
        return Err("Skills 归档条目过多".into());
    }
    let mut archive_files = BTreeMap::<String, Vec<u8>>::new();
    let mut total = 0_usize;
    for index in 0..archive.len() {
        let mut item = archive.by_index(index).map_err(|error| error.to_string())?;
        let name = item.name().map_err(|_| "ZIP 文件名无法识别")?;
        if name.contains(['\\', ':']) || name.split('/').any(|part| part == "..")
            || name.chars().any(char::is_control)
        {
            return Err("ZIP 包含越界路径".into());
        }
        let path = item.enclosed_name().ok_or("ZIP 包含越界路径")?;
        let relative = path
            .components()
            .map(|part| part.as_os_str().to_str().ok_or("ZIP 文件名无法识别"))
            .collect::<Result<Vec<_>, _>>()?
            .join("/");
        if item
            .unix_mode()
            .is_some_and(|mode| mode & 0o170000 == 0o120000)
        {
            return Err("ZIP 包含符号链接".into());
        }
        if item.is_dir() {
            continue;
        }
        if !item.is_file() {
            return Err("ZIP 包只能包含普通文件".into());
        }
        if item.size() > (MAX_BYTES - total) as u64 {
            return Err("Skills 归档解压超过 12 MiB".into());
        }
        let mut contents = Vec::new();
        item.by_ref()
            .take((MAX_BYTES - total + 1) as u64)
            .read_to_end(&mut contents)
            .map_err(|error| error.to_string())?;
        total += contents.len();
        if total > MAX_BYTES {
            return Err("Skills 归档解压超过 12 MiB".into());
        }
        if archive_files.insert(relative, contents).is_some() {
            return Err("ZIP 包含重复文件路径".into());
        }
    }
    Ok(archive_files)
}

pub(crate) fn candidate_from_zip_files(
    source: &str,
    prefix: String,
    archive_files: BTreeMap<String, Vec<u8>>,
    upstream: SkillUpstreamMeta,
) -> Result<Candidate, String> {
    let name = prefix
        .rsplit('/')
        .next()
        .filter(|name| !name.is_empty())
        .or_else(|| Path::new(source).file_stem().and_then(|stem| stem.to_str()))
        .ok_or("Skills 名称无法识别")?
        .to_owned();
    if !safe_name(&name) {
        return Err("Skills 名称需使用小写字母、数字和单个连字符".into());
    }
    let mut files = BTreeMap::new();
    for (path, contents) in archive_files {
        let relative = if prefix.is_empty() {
            path.as_str()
        } else if let Some(rest) = path.strip_prefix(&format!("{prefix}/")) {
            rest
        } else {
            continue;
        };
        if files.len() >= MAX_FILES {
            return Err("Skills 包文件数量超出上限".into());
        }
        if !relative.is_empty() {
            files.insert(relative.to_owned(), STANDARD.encode(contents));
        }
    }
    if !files.contains_key("SKILL.md") {
        return Err("归档中没有 SKILL.md，请选择完整的 Skills 包".into());
    }
    let manifest = manifest_info(&files, &name)?;
    let checksum = digest(&files)?;
    let source_label = if prefix.is_empty() {
        source.to_owned()
    } else {
        format!("{source}#{prefix}")
    };
    Ok(Candidate {
        name,
        manifest,
        source: source_label,
        files,
        digest: checksum,
        upstream,
    })
}
pub fn set_in_library(db: &Database, id: &str, in_library: bool) -> Result<(), String> {
    db.with_connection(|conn| {
        let changed = conn.execute("UPDATE skill_packages SET in_library = ?2 WHERE id = ?1", params![id, i64::from(in_library)])
            .map_err(|error| error.to_string())?;
        if changed != 1 { return Err("Skill 包不存在".into()); }
        Ok(())
    })
}

pub fn list(db: &Database) -> Result<Vec<SkillPackage>, String> {
    let _ = recover_report(db)?;
    db.with_connection(|conn| {
        // Extract list metadata in SQLite. Attachments never cross into Rust just to count files.
        let mut statement = conn.prepare("SELECT id, name, description, source, digest,
            CASE WHEN json_valid(files_json) THEN json_extract(files_json, '$.\"SKILL.md\"') END,
            updated_at, in_library,
            CASE WHEN json_valid(files_json) THEN (SELECT count(*) FROM json_each(files_json)) ELSE 0 END,
            source_kind, upstream_repo, upstream_ref, upstream_subpath, upstream_etag, last_checked_at
            FROM skill_packages ORDER BY name COLLATE NOCASE")
            .map_err(|error| error.to_string())?;
        let rows = statement.query_map([], |row| {
            let encoded: Option<String> = row.get(5)?;
            let file_count = row.get::<_, i64>(8)?.max(0) as usize;
            let name: String = row.get(1)?;
            // Display comes from the stored SKILL.md, so a description saved by
            // an older reader is corrected without a migration.
            let manifest = encoded.as_ref().and_then(|encoded| STANDARD.decode(encoded).ok())
                .and_then(|bytes| String::from_utf8(bytes).ok())
                .map(|text| skill_manifest::analyze(&text, &name));
            let stored: String = row.get(2)?;
            let (description, compatibility, issues) = match manifest {
                Some(manifest) => { let issues = manifest.issue_codes(); (manifest.description, manifest.compatibility, issues) }
                None => (stored, None, Vec::new()),
            };
            Ok(SkillPackage {
                id: row.get(0)?,
                name,
                description,
                compatibility,
                source: row.get(3)?,
                digest: row.get(4)?,
                file_count,
                updated_at: row.get::<_, i64>(6)?.max(0) as u64,
                in_library: row.get::<_, i64>(7)? != 0,
                issues,
                source_kind: row.get::<_, Option<String>>(9)?.unwrap_or_else(|| "local".into()),
                upstream_repo: row.get(10)?,
                upstream_ref: row.get(11)?,
                upstream_subpath: row.get(12)?,
                upstream_etag: row.get(13)?,
                last_checked_at: row.get::<_, Option<i64>>(14)?.map(|v| v.max(0) as u64),
            })
        }).map_err(|error| error.to_string())?.collect::<Result<Vec<_>, _>>().map_err(|error| error.to_string())?;
        Ok(rows)
    })
}

pub(crate) fn update_last_checked(
    db: &Database,
    package: &SkillPackage,
    checked_at: u64,
    etag: Option<&str>,
) -> Result<(), String> {
    db.with_connection(|conn| {
        let changed = conn.execute(
            "UPDATE skill_packages
                SET last_checked_at = MAX(COALESCE(last_checked_at, 0), ?2), upstream_etag = COALESCE(?3, upstream_etag)
              WHERE id = ?1 AND digest = ?4 AND source = ?5 AND source_kind = ?6
                AND upstream_repo IS ?7 AND upstream_ref IS ?8 AND upstream_subpath IS ?9
                AND upstream_etag IS ?10",
            params![package.id, checked_at as i64, etag, package.digest, package.source, package.source_kind,
                package.upstream_repo, package.upstream_ref, package.upstream_subpath, package.upstream_etag],
        ).map_err(|error| error.to_string())?;
        if changed == 1 { Ok(()) } else { Err("检查期间 Skills 来源或内容已变化，请重新检查".into()) }
    })
}

pub(crate) fn package(db: &Database, id: &str) -> Result<(SkillPackage, BTreeMap<String, String>), String> {
    db.with_connection(|conn| {
        let row = conn
            .query_row(
                "SELECT id, name, description, source, digest, files_json, updated_at, in_library,
                        source_kind, upstream_repo, upstream_ref, upstream_subpath, upstream_etag, last_checked_at
                 FROM skill_packages WHERE id = ?1",
                [id],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, String>(3)?,
                        row.get::<_, String>(4)?,
                        row.get::<_, String>(5)?,
                        row.get::<_, i64>(6)?,
                        row.get::<_, i64>(7)?,
                        row.get::<_, Option<String>>(8)?,
                        row.get::<_, Option<String>>(9)?,
                        row.get::<_, Option<String>>(10)?,
                        row.get::<_, Option<String>>(11)?,
                        row.get::<_, Option<String>>(12)?,
                        row.get::<_, Option<i64>>(13)?,
                    ))
                },
            )
            .optional()
            .map_err(|error| error.to_string())?;
        let (
            id,
            name,
            _stored_description,
            source,
            checksum,
            json,
            updated_at,
            in_library,
            source_kind,
            upstream_repo,
            upstream_ref,
            upstream_subpath,
            upstream_etag,
            last_checked_at,
        ) = row.ok_or("Skills 包不存在")?;
        let files: BTreeMap<String, String> = serde_json::from_str(&json).map_err(|_| "Skills 包内容损坏")?;
        if digest(&files)? != checksum || !files.contains_key("SKILL.md") { return Err("Skills 包完整性校验失败".into()); }
        let manifest = manifest_info(&files, &name)?;
        let issues = manifest.issue_codes();
        let package = SkillPackage {
            id,
            name,
            description: manifest.description,
            compatibility: manifest.compatibility,
            source,
            digest: checksum,
            file_count: files.len(),
            updated_at: updated_at.max(0) as u64,
            in_library: in_library != 0,
            issues,
            source_kind: source_kind.unwrap_or_else(|| "local".into()),
            upstream_repo,
            upstream_ref,
            upstream_subpath,
            upstream_etag,
            last_checked_at: last_checked_at.map(|v| v.max(0) as u64),
        };
        Ok((package, files))
    })
}

/// Checks whether a remote-tracked Skill package has upstream changes and
/// returns a full side-by-side text + SHA-256 diff preview without mutating
/// the local library until the user explicitly confirms.
pub fn check_skill_updates(
    db: &Database,
    package_id: &str,
) -> Result<super::skill_remote::SkillUpdateCheck, String> {
    super::skill_remote::check_skill_updates(db, package_id)
}

pub fn check_all_skill_updates(
    db: &Database,
) -> Result<Vec<super::skill_remote::SkillUpdateCheck>, String> {
    super::skill_remote::check_all_skill_updates(db)
}
fn target(
    registry: &Registry,
    home: &Path,
    tool: &str,
    scope: Scope,
    project_path: Option<&str>,
    name: &str,
) -> Result<(PathBuf, String), String> {
    let adapter = registry.get(tool).ok_or("此 CLI 尚无注册适配器")?;
    let project = if scope == Scope::Project {
        Some(projects::checked_directory(
            project_path.ok_or("请选择项目目录")?,
        )?)
    } else {
        None
    };
    let root = adapter
        .skill_root(scope, home, project.as_deref())
        .ok_or("此 CLI 在当前范围没有已确认的原生 Skills 目录")?;
    let key = project.as_ref().map_or_else(
        || "global".to_owned(),
        |path| format!("project:{}", path.display()),
    );
    Ok((root.join(name), crate::accounts::selection::key(&key)))
}
fn on_disk(path: &Path) -> Result<Option<String>, String> {
    let name = path
        .file_name()
        .and_then(|value| value.to_str())
        .ok_or("Skills 目录名无效")?;
    on_disk_as(path, name)
}
fn on_disk_as(path: &Path, name: &str) -> Result<Option<String>, String> {
    if !path.exists() {
        return Ok(None);
    }
    let root = resolved_skill_dir(path).map_err(|_| "Skills 目录不是普通目录".to_string())?;
    let mut files = BTreeMap::new();
    collect(&root, &root, &mut files, &mut 0)?;
    manifest_info(&files, name)?;
    Ok(Some(digest(&files)?))
}

fn target_token(
    package: &SkillPackage,
    tool: &str,
    scope_key: &str,
    path: &Path,
    actual: Option<&str>,
    managed: Option<&str>,
) -> Result<String, String> {
    let bound = serde_json::to_vec(&(
        package.id.as_str(),
        package.digest.as_str(),
        tool,
        scope_key,
        path.to_string_lossy(),
        actual,
        managed,
    ))
    .map_err(|error| error.to_string())?;
    Ok(crate::hex_lower(&Sha256::digest(bound)))
}

pub fn scan_native(
    db: &Database,
    registry: &Registry,
    home: &Path,
    tool: &str,
    scope: Scope,
    project_path: Option<&str>,
) -> Result<Vec<NativeSkillEntry>, String> {
    let _context = crate::accounts::selection::enter_bound(db,home,tool,scope,project_path.map(Path::new))?;
    let _ = recover_report(db)?;
    let adapter = registry.get(tool).ok_or("此 CLI 尚无注册适配器")?;
    let require_manifest = adapter.skill_requires_manifest();
    let (placeholder, scope_key) = target(registry, home, tool, scope, project_path, "scan")?;
    let root = placeholder.parent().ok_or("Skills 原生目录无效")?;
    let project = if scope == Scope::Project {
        Some(projects::checked_directory(project_path.ok_or("请选择项目目录")?)?)
    } else {
        None
    };
    let external_switch = external_switch_state(adapter, scope, home, project.as_deref());
    let mut entries = Vec::new();
    if root.exists() {
        scan_skill_children(
            db,
            tool,
            &scope_key,
            root,
            None,
            require_manifest,
            None,
            adapter,
            &mut entries,
        )?;
    }
    for observation in adapter.skill_observations(scope, home, project.as_deref()) {
        if observation.root.exists() {
            scan_skill_children(
                db,
                tool,
                &scope_key,
                &observation.root,
                Some(observation.detail),
                require_manifest,
                external_switch.as_ref(),
                adapter,
                &mut entries,
            )?;
        }
    }
    // Manifest-declared sources (agy 1.5.9 skills.json): the adapter resolved
    // concrete, name-filtered skill directories; they are read-only rows with
    // their own source label and never write targets.
    for declaration in adapter.skill_declarations(scope, home, project.as_deref()) {
        if entries.len() >= 128 {
            return Err("原生 Skills 目录超过 128 个，请缩小管理范围".into());
        }
        if !declaration.root.exists() {
            continue;
        }
        if let Some(item) = scan_one_skill_dir(
            db,
            tool,
            &scope_key,
            &declaration.root,
            Some(&declaration.label),
            require_manifest,
            None,
            adapter,
        )? {
            entries.push(item);
        }
    }
    for skill in plugin_skill_directories(db, registry, home, tool, scope, project_path)? {
        if entries.len() >= 128 {
            return Err("原生 Skills 目录超过 128 个，请缩小管理范围".into());
        }
        entries.push(NativeSkillEntry {
            name: skill.name,
            path: skill.path.display().to_string(),
            digest: None,
            state: if skill.unreadable { "unreadable" } else { "read_only" },
            detail: skill.detail,
            package_id: None,
            source: "plugin",
            plugin_name: Some(skill.plugin_name),
            plugin_enabled: skill.plugin_enabled,
            issues: skill.issues,
            switchable: false,
            enabled: None,
        });
    }
    // Same-name skills across discovery sources (adapter opt-in): mark every
    // copy so override stays distinguishable from unreadable/not-loaded. The
    // native precedence itself stays with the CLI; the marker only states
    // that several sources carry the name.
    if adapter.skill_marks_duplicate_names() {
        let mut counts = std::collections::BTreeMap::new();
        for entry in &entries {
            *counts.entry(entry.name.as_str()).or_insert(0usize) += 1;
        }
        let duplicated: Vec<bool> = entries
            .iter()
            .map(|entry| counts.get(entry.name.as_str()).is_some_and(|count| *count > 1))
            .collect();
        for (entry, duplicated) in entries.iter_mut().zip(duplicated) {
            if duplicated && !entry.issues.iter().any(|code| code == "duplicate_name") {
                entry.issues.push("duplicate_name".into());
            }
        }
    }
    entries.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(entries)
}

struct PluginSkillDirectory {
    name: String,
    path: PathBuf,
    /// Canonical plugin root; set by the inventory walk.
    root: PathBuf,
    plugin_name: String,
    plugin_enabled: Option<bool>,
    detail: String,
    unreadable: bool,
    issues: Vec<String>,
}

/// Installed plugin skills for this scope. A CLI without a plugin port, a
/// scope that does not manage plugins, or a machine with no CLI install
/// contributes nothing and is not an error. Inventory failures of an installed
/// CLI stay errors so the skill table is not treated as complete.
fn plugin_skill_directories(
    db: &Database,
    registry: &Registry,
    home: &Path,
    tool: &str,
    scope: Scope,
    project_path: Option<&str>,
) -> Result<Vec<PluginSkillDirectory>, String> {
    let Some(adapter) = registry.get(tool).and_then(|cli| cli.plugins()) else {
        return Ok(Vec::new());
    };
    if scope == Scope::Project && !adapter.capability().project {
        return Ok(Vec::new());
    }
    // The skill scan already entered the applied account. Plugin inventory has
    // to use that same context; an empty id is the unbound account, and the
    // check then reports a switch that the user did not make.
    let snapshot = match super::plugins::scan_resources(
        db,
        home,
        &super::plugins::PluginTarget {
            tool_id: tool.to_owned(),
            scope,
            project_path: project_path.map(str::to_owned),
            context_id: crate::accounts::selection::current(tool).map(|ctx| ctx.id),
        },
    ) {
        Ok(snapshot) => snapshot,
        // No binary means there is no plugin inventory to merge. A failed list
        // from an installed CLI still fails this scan.
        Err(error) if error == "未找到 CLI 安装" => return Ok(Vec::new()),
        Err(error) => return Err(error),
    };
    let mut found = Vec::new();
    let mut seen = Vec::new();
    for plugin in snapshot.entries {
        if plugin.state == "not_installed" {
            continue;
        }
        // Project discovery for some CLIs, including CodeBuddy, also returns
        // user-scoped installations. Those skills stay on the global list.
        if scope == Scope::Project && plugin.scope == "user" {
            continue;
        }
        let Some(root) = plugin.root.as_deref() else {
            continue;
        };
        let Ok(root) = Path::new(root).canonicalize() else {
            continue;
        };
        let start = found.len();
        for resource in plugin.resources.iter().filter(|resource| resource.kind == "skills") {
            expand_plugin_skill_resource(
                &root,
                Path::new(&resource.path),
                &plugin.name,
                plugin.enabled,
                &mut found,
                &mut seen,
            )?;
        }
        for skill in &mut found[start..] {
            skill.root = root.clone();
        }
    }
    Ok(found)
}

fn paths_equivalent(left: &Path, right: &Path) -> bool {
    if cfg!(windows) {
        left.to_string_lossy().eq_ignore_ascii_case(&right.to_string_lossy())
    } else {
        left == right
    }
}

fn within_root(root: &Path, path: &Path) -> bool {
    let Ok(path) = path.canonicalize() else {
        return false;
    };
    let root_parts: Vec<_> = root.components().collect();
    let path_parts: Vec<_> = path.components().collect();
    if path_parts.len() < root_parts.len() {
        return false;
    }
    root_parts.iter().zip(&path_parts).all(|(expected, actual)| {
        if cfg!(windows) {
            expected.as_os_str().eq_ignore_ascii_case(actual.as_os_str())
        } else {
            expected == actual
        }
    })
}

/// `Ok(None)` means this directory is not a skill. A present `SKILL.md` that
/// cannot be read stays on the list.
fn inspect_plugin_skill(dir: &Path) -> Result<Option<(bool, String, Vec<String>)>, String> {
    let file = dir.join("SKILL.md");
    match fs::symlink_metadata(&file) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Ok(Some((true, error.to_string(), Vec::new()))),
        Ok(meta) if meta.file_type().is_symlink() || !meta.is_file() => {
            return Ok(Some((true, "SKILL.md 应为普通文件".into(), Vec::new())));
        }
        Ok(_) => {}
    }
    match native_description(dir) {
        Ok((description, issues)) => Ok(Some((false, description, issues))),
        Err(error) => Ok(Some((true, error, Vec::new()))),
    }
}

fn push_plugin_dir(
    dir: &Path,
    plugin_name: &str,
    plugin_enabled: Option<bool>,
    found: &mut Vec<PluginSkillDirectory>,
    seen: &mut Vec<PathBuf>,
) -> Result<(), String> {
    let Some((unreadable, detail, issues)) = inspect_plugin_skill(dir)? else {
        return Ok(());
    };
    let canonical = dir.canonicalize().unwrap_or_else(|_| dir.to_path_buf());
    if seen.iter().any(|existing| paths_equivalent(existing, &canonical)) {
        return Ok(());
    }
    let Some(name) = dir.file_name().and_then(|value| value.to_str()).filter(|name| {
        !name.is_empty() && *name != "." && *name != ".." && !name.starts_with('.')
    }) else {
        return Ok(());
    };
    seen.push(canonical);
    found.push(PluginSkillDirectory {
        name: name.to_owned(),
        path: dir.to_path_buf(),
        root: PathBuf::new(),
        plugin_name: plugin_name.to_owned(),
        plugin_enabled,
        detail,
        unreadable,
        issues,
    });
    Ok(())
}

fn expand_plugin_skill_resource(
    root: &Path,
    resource: &Path,
    plugin_name: &str,
    plugin_enabled: Option<bool>,
    found: &mut Vec<PluginSkillDirectory>,
    seen: &mut Vec<PathBuf>,
) -> Result<(), String> {
    if !resource.exists() || !within_root(root, resource) {
        return Ok(());
    }
    if resource.is_file() {
        if resource.file_name().and_then(|name| name.to_str()) == Some("SKILL.md") {
            if let Some(parent) = resource.parent() {
                if within_root(root, parent) {
                    push_plugin_dir(parent, plugin_name, plugin_enabled, found, seen)?;
                }
            }
        }
        return Ok(());
    }
    if !resource.is_dir() {
        return Ok(());
    }
    if inspect_plugin_skill(resource)?.is_some() {
        return push_plugin_dir(resource, plugin_name, plugin_enabled, found, seen);
    }
    for entry in fs::read_dir(resource).map_err(|error| error.to_string())? {
        let entry = entry.map_err(|error| error.to_string())?;
        if entry.file_name().to_string_lossy().starts_with('.') {
            continue;
        }
        let path = entry.path();
        if !path.is_dir() || !within_root(root, &path) {
            continue;
        }
        push_plugin_dir(&path, plugin_name, plugin_enabled, found, seen)?;
    }
    Ok(())
}

fn has_skill_manifest(path: &Path) -> bool {
    let file = path.join("SKILL.md");
    fs::symlink_metadata(&file).is_ok_and(|meta| meta.is_file() && !meta.file_type().is_symlink())
}

/// Parsed CLI-owned switch document for read-only Skills observations.
struct ExternalSwitchState {
    current: serde_json::Value,
}

fn external_switch_state(
    adapter: &dyn crate::adapters::CliAdapter,
    scope: Scope,
    home: &Path,
    project: Option<&Path>,
) -> Option<ExternalSwitchState> {
    let location = adapter.skill_switch_location(scope, home, project, "")?;
    let text = transaction::read_native(&location.path).ok()?;
    let root = crate::native::format::parse(location.kind, &text).ok()?;
    let current = root
        .pointer(&switch_pointer(&location.field))
        .cloned()
        .unwrap_or(serde_json::Value::Null);
    Some(ExternalSwitchState { current })
}

#[allow(clippy::too_many_arguments)]
fn scan_skill_children(
    db: &Database,
    tool: &str,
    scope_key: &str,
    root: &Path,
    read_only_detail: Option<&str>,
    require_manifest: bool,
    external_switch: Option<&ExternalSwitchState>,
    adapter: &dyn crate::adapters::CliAdapter,
    entries: &mut Vec<NativeSkillEntry>,
) -> Result<(), String> {
    for entry in fs::read_dir(root).map_err(|error| error.to_string())? {
        let entry = entry.map_err(|error| error.to_string())?;
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with('.') || !entry.path().is_dir() {
            continue;
        }
        if entries.len() >= 128 {
            return Err("原生 Skills 目录超过 128 个，请缩小管理范围".into());
        }
        if let Some(item) = scan_one_skill_dir(
            db,
            tool,
            scope_key,
            &entry.path(),
            read_only_detail,
            require_manifest,
            external_switch,
            adapter,
        )? {
            entries.push(item);
        }
    }
    Ok(())
}

/// Reads one native skill directory into a list entry. `note` marks
/// read-only roots (observations and declared sources) and prefixes the
/// displayed detail. `Ok(None)` means the directory is not a skill here,
/// for example no SKILL.md where the adapter requires one.
#[allow(clippy::too_many_arguments)]
fn scan_one_skill_dir(
    db: &Database,
    tool: &str,
    scope_key: &str,
    path: &Path,
    note: Option<&str>,
    require_manifest: bool,
    external_switch: Option<&ExternalSwitchState>,
    adapter: &dyn crate::adapters::CliAdapter,
) -> Result<Option<NativeSkillEntry>, String> {
    if require_manifest && !has_skill_manifest(path) {
        return Ok(None);
    }
    let name = path
        .file_name()
        .and_then(|value| value.to_str())
        .ok_or("Skills 目录名无效")?
        .to_owned();
    let read_only = note.is_some();
    let switchable = read_only && external_switch.is_some();
    let enabled = switchable.then(|| {
        adapter.skill_switch_enabled(
            &external_switch.expect("switchable implies a state").current,
            path,
        )
    });
    let package_id: Option<String> = if read_only {
        None
    } else {
        db.with_connection(|conn| {
            conn.query_row(
                "SELECT id FROM skill_packages WHERE name = ?1",
                [&name],
                |row| row.get(0),
            )
            .optional()
            .map_err(|error| error.to_string())
        })?
    };
    let managed: Option<String> = if let Some(id) = package_id.as_deref() {
        db.with_connection(|conn| conn.query_row("SELECT digest FROM skill_installations WHERE package_id = ?1 AND tool = ?2 AND scope_key = ?3 AND target_path = ?4", params![id, tool, scope_key, path.display().to_string()], |row| row.get(0)).optional().map_err(|error| error.to_string()))?
    } else {
        None
    };
    let inspected = if managed.is_some() {
        snapshot(path).map(|(_, manifest, _, checksum)| { let issues = manifest.issue_codes(); (Some(checksum), manifest.description, issues) })
    } else {
        native_description(path).map(|(description, issues)| (None, description, issues))
    };
    let readable = inspected.is_ok();
    let (checksum, mut detail, issues) = inspected.unwrap_or_else(|error| (None, error, Vec::new()));
    if let Some(note) = note {
        detail = if detail.is_empty() { note.to_owned() } else { format!("{note} · {detail}") };
    }
    let state = if read_only {
        "read_only"
    } else if !readable {
        "unreadable"
    } else if managed.is_some() && managed.as_deref() == checksum.as_deref() {
        "managed"
    } else {
        "external"
    };
    Ok(Some(NativeSkillEntry {
        name,
        path: path.display().to_string(),
        digest: checksum,
        state,
        detail,
        package_id,
        source: if read_only { "read_only" } else { "writable" },
        plugin_name: None,
        plugin_enabled: None,
        issues,
        switchable,
        enabled,
    }))
}

pub fn preview_target(
    db: &Database,
    registry: &Registry,
    home: &Path,
    package_id: &str,
    tool: &str,
    scope: Scope,
    project_path: Option<&str>,
) -> Result<SkillTargetPreview, String> {
    let _context = crate::accounts::selection::enter_bound(db,home,tool,scope,project_path.map(Path::new))?;
    let issues = recover_report(db)?;
    let (package, files) = package(db, package_id)?;
    let (path, scope_key) = target(registry, home, tool, scope, project_path, &package.name)?;
    if let Some(issue) = issues.iter().find(|issue| issue.affects(tool, &scope_key)) {
        return Err(issue.message());
    }
    let old_files = if path.exists() {
        snapshot(&path)?.2
    } else {
        BTreeMap::new()
    };
    let existing_digest = if old_files.is_empty() {
        None
    } else {
        Some(digest(&old_files)?)
    };
    let managed: Option<String> = db.with_connection(|conn| conn.query_row("SELECT digest FROM skill_installations WHERE package_id = ?1 AND tool = ?2 AND scope_key = ?3 AND target_path = ?4", params![package_id, tool, scope_key, path.display().to_string()], |row| row.get(0)).optional().map_err(|error| error.to_string()))?;
    let same = existing_digest.as_deref() == Some(package.digest.as_str());
    let conflict = existing_digest.is_some() && !same && managed.as_deref() != existing_digest.as_deref();
    let status = if conflict { "conflict" } else { "ready" };
    let detail = if same {
        "目录里已经是这份 Skills"
    } else if conflict {
        "同名原生 Skills 未受当前包管理，或安装后被外部修改；请比较后确认接管"
    } else if existing_digest.is_some() {
        "将更新当前原生 Skills"
    } else {
        "将安装到 CLI 原生目录"
    };
    let token = target_token(
        &package,
        tool,
        &scope_key,
        &path,
        existing_digest.as_deref(),
        managed.as_deref(),
    )?;
    Ok(SkillTargetPreview {
        path: path.display().to_string(),
        status,
        detail: detail.into(),
        preview_token: Some(token),
        existing_digest,
        package_digest: package.digest,
        changes: compare_files(&old_files, &files)?,
    })
}
pub fn installations(
    db: &Database,
    registry: &Registry,
    home: &Path,
    package_id: &str,
) -> Result<Vec<SkillInstallation>, String> {
    let _ = recover_report(db)?;
    let (package, _) = package(db, package_id)?;
    let records = db.with_connection(|conn| {
        let mut statement = conn.prepare("SELECT tool,scope_key,target_path,digest,0 FROM skill_installations WHERE package_id=?1 UNION ALL SELECT tool,scope_key,target_path,old_digest,1 FROM skill_operations WHERE package_id=?1 AND status='disabled' ORDER BY tool,scope_key")
            .map_err(|error| error.to_string())?;
        let records = statement.query_map([package_id], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?, row.get::<_, String>(3)?, row.get::<_, bool>(4)?)))
            .map_err(|error| error.to_string())?.collect::<Result<Vec<_>, _>>().map_err(|error| error.to_string())?;
        Ok(records)
    })?;
    let accounts=crate::accounts::list(db)?;
    Ok(records.into_iter().map(|(tool_id, scope_key, target_path, checksum, disabled)| {
            let (context_id, scope_key)=crate::accounts::selection::split_key(&scope_key);
            let context=context_id.and_then(|id|accounts.iter().flat_map(|account|account.context.iter().chain(&account.retired_contexts)).find(|ctx|ctx.id==id)).cloned();
            let _context=crate::accounts::selection::enter(context);
            let scope = if scope_key == "global" { Scope::Global } else { Scope::Project };
            let project_path = scope_key.strip_prefix("project:").map(str::to_owned);
            let expected = target(registry, home, &tool_id, scope, project_path.as_deref(), &package.name);
            let state = if disabled { "disabled" } else if expected.as_ref().is_ok_and(|(path, _)| path.to_string_lossy() == target_path) {
                match on_disk(Path::new(&target_path)) { Ok(Some(actual)) if actual == checksum => if checksum == package.digest { "current" } else { "update_available" }, Ok(None) => "missing", _ => "conflict" }
            } else { "unavailable" };
            SkillInstallation { context_id:context_id.map(str::to_owned), package_id: package_id.into(), tool_id, scope, project_path, target_path, digest: checksum, state }
        }).collect())
}

pub fn delete_package(db: &Database, registry: &Registry, home: &Path, id: &str) -> Result<(), String> {
    let pending: i64 = db.with_connection(|conn| conn.query_row(
        "SELECT COUNT(*) FROM skill_operations WHERE package_id = ?1 AND status NOT IN ('committed', 'disabled', 'rollback')",
        [id], |row| row.get(0)).map_err(|error| error.to_string()))?;
    if pending > 0 { return Err("这个 Skill 还有未完成的安装，请稍后再删除".into()); }
    let installed = installations(db, registry, home, id)?;
    for item in &installed {
        let context=item.context_id.as_deref().map(|id|crate::accounts::selection::by_id(db,&item.tool_id,id)).transpose()?;
        let _context=crate::accounts::selection::enter(context);
        let result = remove(db, registry, home, id, &item.tool_id, item.scope, item.project_path.as_deref());
        if result.status == "failed" { return Err(format!("未能从 {} 移除：{}", item.tool_id, result.detail)); }
    }
    db.with_connection(|conn| {
        conn.execute("DELETE FROM skill_operations WHERE package_id = ?1", [id]).map_err(|error| error.to_string())?;
        let changed = conn.execute("DELETE FROM skill_packages WHERE id = ?1", [id]).map_err(|error| error.to_string())?;
        if changed != 1 { return Err("Skill 包不存在".into()); }
        Ok(())
    })
}
#[derive(Clone, Debug, Serialize, serde::Deserialize)]
struct SkillOverrideRecord { previous: Option<serde_json::Value>, disabled: serde_json::Value }
fn switch_pointer(field: &[String]) -> String { format!("/{}",field.iter().map(|part| part.replace('~',"~0").replace('/',"~1")).collect::<Vec<_>>().join("/")) }
/// Identified install version for adapters whose skill switch follows the
/// native major version. The lookup uses the shared cached probe, so a read
/// and a later write on the same operation resolve the same evidence.
fn switch_version(
    db: &Database,
    registry: &Registry,
    home: &Path,
    adapter: &dyn crate::adapters::CliAdapter,
    scope: Scope,
    project_path: Option<&str>,
) -> Result<Option<String>, String> {
    if !adapter.skill_switch_requires_version() {
        return Ok(None);
    }
    let tool = adapter.id();
    let custom: Option<String> = db.with_connection(|conn| {
        conn.query_row("SELECT path FROM installation_choices WHERE tool=?1", [tool], |row| row.get(0))
            .optional().map_err(|_| "无法读取 CLI 路径".into())
    })?;
    let project = if scope == Scope::Project {
        Some(projects::checked_directory(project_path.ok_or("请选择项目目录")?)?)
    } else {
        None
    };
    let probe = crate::native::adapter::probe_registered_cached(
        registry,
        tool,
        custom.as_deref().map(Path::new),
        home,
        project.as_deref(),
        scope,
        false,
    )?;
    Ok(probe
        .selected_path
        .as_ref()
        .and_then(|selected| probe.installations.iter().find(|item| &item.path == selected))
        .and_then(|item| item.version.clone()))
}

/// Switch location in the native form of the identified install. A known
/// major without a verified switch shape is an error, not a silent fallback
/// to archiving the skill directory. An unverified version returns None when
/// the settings file carries no explicit v1/v2 form signal; the write path
/// refuses that case (reads stay view-available).
fn switch_location(
    db: &Database,
    registry: &Registry,
    home: &Path,
    adapter: &dyn crate::adapters::CliAdapter,
    scope: Scope,
    project_path: Option<&str>,
    name: &str,
) -> Result<Option<crate::adapters::SkillSwitchLocation>, String> {
    let version = switch_version(db, registry, home, adapter, scope, project_path)?;
    let location = adapter.skill_switch_location_for_version(
        scope,
        home,
        project_path.map(Path::new),
        name,
        version.as_deref(),
    );
    if location.is_none() && adapter.skill_switch_requires_version() {
        if let Some(version) = version {
            return Err(format!(
                "{} 的 Skill 开关原生形态尚未验证（识别版本 {version}）；未执行写入",
                adapter.name()
            ));
        }
    }
    Ok(location)
}

pub fn enabled(db: &Database, registry: &Registry, home: &Path, package_id: &str, tool: &str, scope: Scope, project_path: Option<&str>) -> Result<bool,String> {
    let _context = crate::accounts::selection::enter_bound(db,home,tool,scope,project_path.map(Path::new))?;
    let (package,_)=package(db,package_id)?; let (path,_)=target(registry,home,tool,scope,project_path,&package.name)?;
    if !path.exists() { return Ok(false); }
    let adapter=registry.get(tool).ok_or("未注册的 CLI")?;
    if let Some(location)=switch_location(db,registry,home,adapter,scope,project_path,&package.name)? {
        let text=crate::native::transaction::read_native(&location.path)?; let root=crate::native::format::parse(location.kind,&text)?;
        return Ok(adapter.skill_switch_enabled(root.pointer(&switch_pointer(&location.field)).unwrap_or(&serde_json::Value::Null),&path));
    }
    Ok(true)
}
#[allow(clippy::too_many_arguments)]
pub fn set_enabled(db: &Database, credentials: &dyn crate::credentials::CredentialStore, registry: &Registry, home: &Path, package_id: &str, tool: &str, scope: Scope, project_path: Option<&str>, enabled: bool) -> Result<(),String> {
    let _context = crate::accounts::selection::enter_bound(db,home,tool,scope,project_path.map(Path::new))?;
    let (package,_)=package(db,package_id)?; let (path,key)=target(registry,home,tool,scope,project_path,&package.name)?;
    let adapter=registry.get(tool).ok_or("未注册的 CLI")?;
    // Adapters whose CLI refuses to load contract-breaking SKILL.md (verified
    // for agy 1.5.9) never report such a package as usable: enabling is
    // refused with the blocking codes instead of claiming the CLI will load it.
    if enabled {
        if let Some(reason) = adapter.skill_enable_requires_contract() {
            let blocking: Vec<&str> = package
                .issues
                .iter()
                .map(String::as_str)
                .filter(|code| skill_manifest::contract_blocking_code(code))
                .collect();
            if !blocking.is_empty() {
                return Err(format!("{reason}（{}）", blocking.join("、")));
            }
        }
    }
    let located=switch_location(db,registry,home,adapter,scope,project_path,&package.name)?;
    if located.is_none() && adapter.skill_switch_requires_version() {
        // Unverified version and no explicit v1/v2 form signal in the settings
        // file: refuse the write rather than guessing a major (R1).
        return Err(format!(
            "{} 的版本未能核验，且设置文件没有可识别的 Skills 开关原生形态；未执行写入",
            adapter.name()
        ));
    }
    if let Some(location)=located {
        if !path.is_dir() { return Err("请先安装此 Skill".into()); }
        let baseline=crate::native::transaction::read_native(&location.path)?;
        let root=crate::native::format::parse(location.kind,&baseline)?;
        let pointer=switch_pointer(&location.field); let current=root.pointer(&pointer).cloned();
        let record_key=format!("native_skill_switch:{tool}:{key}:{package_id}");
        let old:Option<String>=db.with_connection(|conn| conn.query_row("SELECT value FROM app_settings WHERE key=?1",[&record_key],|row| row.get(0)).optional().map_err(|e| e.to_string()))?;
        let record:Option<SkillOverrideRecord>=old.as_deref().map(serde_json::from_str).transpose().map_err(|_| "Skills 开关记录损坏")?;
        let current_value=current.as_ref().unwrap_or(&serde_json::Value::Null);
        let snapshot=adapter.skill_switch_snapshot_at(&location,current_value,&path);
        if let Some(record)=&record {
            if snapshot.as_ref()!=Some(&record.disabled) {return Err("Skills 设置已在其他地方修改，请保留原文件并重新查看".into());}
            if !enabled { return Ok(()); }
        }
        let desired=if enabled { if let Some(record)=&record { adapter.skill_switch_restore(current_value,record.previous.as_ref(),&path) } else {Some(adapter.skill_switch_value_at(&location,current_value,true,&path))} }
            else {Some(adapter.skill_switch_value_at(&location,current.as_ref().unwrap_or(&serde_json::Value::Null),false,&path))};
        let contents=crate::native::format::set_path(location.kind,&baseline,&location.field,desired.as_ref())?;
        if contents==baseline {return Ok(());}
        let record_data=serde_json::to_string(&SkillOverrideRecord {previous:snapshot,disabled:adapter.skill_switch_snapshot_at(&location,desired.as_ref().unwrap_or(&serde_json::Value::Null),&path).unwrap_or(serde_json::Value::Null)}).map_err(|e| e.to_string())?;
        crate::native::transaction::apply_text(db,credentials,&[crate::native::transaction::TextPatch{path:location.path,baseline,contents,sensitive:true}],|tx| {
            if enabled {tx.execute("DELETE FROM app_settings WHERE key=?1",[&record_key])} else {tx.execute("INSERT INTO app_settings(key,value) VALUES (?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",params![record_key,record_data])}.map(|_|()).map_err(|e| e.to_string())
        })?;
        return Ok(());
    }
    if enabled { enable_archived(db,registry,home,package_id,tool,scope,project_path) } else {
        let result=operate(db,registry,home,package_id,tool,scope,project_path,true,None,false,true);
        if result.status=="failed" {Err(result.detail)} else {Ok(())}
    }
}
/// Switch a read-only Skill observation through the CLI's own native override.
/// The observation directory is only validated as the source; it is never the
/// write target.
#[allow(clippy::too_many_arguments)]
pub fn set_observed_enabled(
    db: &Database,
    credentials: &dyn crate::credentials::CredentialStore,
    registry: &Registry,
    home: &Path,
    tool: &str,
    scope: Scope,
    project_path: Option<&str>,
    name: &str,
    path: &str,
    enabled: bool,
) -> Result<(), String> {
    let _context = crate::accounts::selection::enter_bound(db, home, tool, scope, project_path.map(Path::new))?;
    let adapter = registry.get(tool).ok_or("未注册的 CLI")?;
    let project = if scope == Scope::Project {
        Some(projects::checked_directory(project_path.ok_or("请选择项目目录")?)?)
    } else {
        None
    };
    let requested = PathBuf::from(path);
    let belongs = adapter
        .skill_observations(scope, home, project.as_deref())
        .iter()
        .any(|observation| observation.root.join(name) == requested);
    if !belongs || requested.file_name().and_then(|value| value.to_str()) != Some(name) {
        return Err("只能启停当前工具只读来源中的 Skill".into());
    }
    let location = adapter
        .skill_switch_location(scope, home, project.as_deref(), name)
        .ok_or_else(|| format!("{} 没有可用的 Skill 启停覆盖", adapter.name()))?;
    let baseline = crate::native::transaction::read_native(&location.path)?;
    let root = crate::native::format::parse(location.kind, &baseline)?;
    let pointer = switch_pointer(&location.field);
    let current = root.pointer(&pointer).cloned().unwrap_or(serde_json::Value::Null);
    let desired = adapter.skill_switch_value_at(&location, &current, enabled, &requested);
    let contents = crate::native::format::set_path(
        location.kind,
        &baseline,
        &location.field,
        Some(&desired),
    )?;
    if contents == baseline {
        return Ok(());
    }
    crate::native::transaction::apply_text(
        db,
        credentials,
        &[crate::native::transaction::TextPatch {
            path: location.path,
            baseline,
            contents,
            sensitive: true,
        }],
        |_| Ok(()),
    )?;
    Ok(())
}
fn enable_archived(db: &Database, registry: &Registry, home: &Path, package_id: &str, tool: &str, scope: Scope, project_path: Option<&str>) -> Result<(),String> {
    let _context = crate::accounts::selection::enter_bound(db,home,tool,scope,project_path.map(Path::new))?;
    let _guard=lock().lock().map_err(|_| "Skills 写入服务暂时不可用")?;
    let (package,_)=package(db,package_id)?; let (path,key)=target(registry,home,tool,scope,project_path,&package.name)?;
    let op:Option<(String,String,String)>=db.with_connection(|conn| conn.query_row("SELECT id,backup_path,old_digest FROM skill_operations WHERE package_id=?1 AND tool=?2 AND scope_key=?3 AND status='disabled' ORDER BY rowid DESC LIMIT 1",params![package_id,tool,key],|row| Ok((row.get(0)?,row.get(1)?,row.get(2)?))).optional().map_err(|e| e.to_string()))?;
    let Some((id,backup,digest))=op else {return Err("没有可恢复的停用包，请先安装".into());};
    let archive=path.parent().and_then(Path::parent).ok_or("Skills 路径无效")?.join(".cliora-disabled-skills").join(format!(".cliora-backup-{id}"));
    if Path::new(&backup)!=archive || on_disk_as(&archive,&package.name)?!=Some(digest.clone()) {return Err("Skills 存档已变化，停止启用".into());}
    if path.exists() {return Err("Skills 目录已被外部创建，保留双方内容并停止启用".into());}
    fs::rename(archive,&path).map_err(|e| e.to_string())?;
    // If interrupted here, the disabled journal recognizes the exact restored digest and completes the database update.
    recover_locked_report(db)?.first().map_or(Ok(()),|issue| Err(issue.message()))
}

pub fn install(
    db: &Database,
    registry: &Registry,
    home: &Path,
    package_id: &str,
    tool_id: &str,
    scope: Scope,
    project_path: Option<&str>,
) -> SkillTargetResult {
    install_confirmed(
        db,
        registry,
        home,
        package_id,
        tool_id,
        scope,
        project_path,
        None,
        false,
    )
}
#[allow(clippy::too_many_arguments)]
pub fn install_confirmed(
    db: &Database,
    registry: &Registry,
    home: &Path,
    package_id: &str,
    tool_id: &str,
    scope: Scope,
    project_path: Option<&str>,
    preview_token: Option<&str>,
    allow_takeover: bool,
) -> SkillTargetResult {
    operate(
        db,
        registry,
        home,
        package_id,
        tool_id,
        scope,
        project_path,
        false,
        preview_token,
        allow_takeover,
        false,
    )
}
pub fn remove(
    db: &Database,
    registry: &Registry,
    home: &Path,
    package_id: &str,
    tool_id: &str,
    scope: Scope,
    project_path: Option<&str>,
) -> SkillTargetResult {
    operate(
        db,
        registry,
        home,
        package_id,
        tool_id,
        scope,
        project_path,
        true,
        None,
        false,
        false,
    )
}
#[allow(clippy::too_many_arguments)]
fn operate(
    db: &Database,
    registry: &Registry,
    home: &Path,
    package_id: &str,
    tool_id: &str,
    scope: Scope,
    project_path: Option<&str>,
    removing: bool,
    preview_token: Option<&str>,
    allow_takeover: bool,
    disabling: bool,
) -> SkillTargetResult {
    let mut result = SkillTargetResult {
        tool_id: tool_id.into(),
        scope,
        project_path: project_path.map(str::to_owned),
        path: None,
        status: "failed",
        detail: String::new(),
    };
    let attempt = (|| {
        let _context=crate::accounts::selection::enter_bound(db,home,tool_id,scope,project_path.map(Path::new))?;
        let _guard = lock().lock().map_err(|_| "Skills 写入服务暂时不可用")?;
        let issues = recover_locked_report(db)?;
        let (package, files) = package(db, package_id)?;
        let (path, key) = target(registry, home, tool_id, scope, project_path, &package.name)?;
        if let Some(issue) = issues.iter().find(|issue| issue.affects(tool_id, &key)) {
            return Err(issue.message());
        }
        result.path = Some(path.display().to_string());
        let managed: Option<(String, String)> = db.with_connection(|conn| conn.query_row(
            "SELECT target_path, digest FROM skill_installations WHERE package_id = ?1 AND tool = ?2 AND scope_key = ?3",
            params![package_id, tool_id, key], |row| Ok((row.get(0)?, row.get(1)?)))
            .optional().map_err(|error| error.to_string()))?;
        let actual = on_disk(&path)?;
        let expected_token = target_token(
            &package,
            tool_id,
            &key,
            &path,
            actual.as_deref(),
            managed.as_ref().map(|(_, digest)| digest.as_str()),
        )?;
        if preview_token.is_some_and(|token| token != expected_token) {
            return Err("Skills 包、目标或原生目录在预览后变化；请重新预览".into());
        }
        if !removing && actual.as_deref() == Some(package.digest.as_str()) {
            db.with_connection(|conn| {
                conn.execute("INSERT INTO skill_installations (package_id, tool, scope_key, target_path, digest) VALUES (?1, ?2, ?3, ?4, ?5)
                    ON CONFLICT(package_id, tool, scope_key) DO UPDATE SET target_path = excluded.target_path, digest = excluded.digest",
                    params![package_id, tool_id, key, path.display().to_string(), package.digest])
                    .map_err(|error| error.to_string())?;
                Ok(())
            })?;
            return Ok("already_current");
        }
        match (&managed, &actual) {
            (None, Some(_))
                if !allow_takeover || preview_token != Some(expected_token.as_str()) =>
            {
                return Err("目标已有同名 Skills；请预览差异并确认接管".into())
            }
            (Some((old, _)), _) if old != &path.display().to_string() => {
                return Err("已管理的 Skills 路径已变化，请检查旧目录".into())
            }
            (Some((_, old)), Some(actual))
                if old != actual
                    && (!allow_takeover || preview_token != Some(expected_token.as_str())) =>
            {
                return Err("Skills 目录已被外部修改；请预览差异并确认接管".into())
            }
            (Some(_), None) if removing => return Err("Skills 目录已在外部移除".into()),
            _ => {}
        }
        if removing && managed.is_none() && !(disabling && actual.as_ref()==Some(&package.digest)) {
            return Err("此目标没有由 Cliora 安装的 Skills".into());
        }
        if !removing
            && managed
                .as_ref()
                .is_some_and(|(_, digest)| digest == &package.digest)
            && actual.as_ref() == Some(&package.digest)
        {
            return Ok("already_current");
        }
        let parent = path.parent().ok_or("Skills 目标目录无效")?;
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
        let token = Uuid::new_v4();
        let stage = parent.join(format!(".cliora-stage-{token}"));
        let backup = if disabling { parent.parent().ok_or("Skills 存档路径无效")?.join(".cliora-disabled-skills").join(format!(".cliora-backup-{token}")) } else { parent.join(format!(".cliora-backup-{token}")) };
        if disabling { fs::create_dir_all(backup.parent().unwrap()).map_err(|e| e.to_string())?; }
        let had_old = actual.is_some();
        let operation = SkillOperation {
            id: token.to_string(),
            package_id: package_id.into(),
            tool: tool_id.into(),
            scope_key: key.clone(),
            target: path.clone(),
            stage: stage.clone(),
            backup: backup.clone(),
            old_digest: actual.clone(),
            old_managed_digest: managed.as_ref().map(|(_, digest)| digest.clone()),
            new_digest: if removing {
                None
            } else {
                Some(package.digest.clone())
            },
            removing,
            status: "prepared".into(),
        };
        save_operation(db, &operation)?;
        if !removing {
            if let Err(error) = fs::create_dir(&stage) {
                let recovery = recover_operation_locked(db, &operation.id);
                return Err(format!(
                    "无法准备 Skills：{error}；{}",
                    recovery.map_or_else(|error| error, |_| "已清理临时目录".into())
                ));
            }
            let staged = (|| {
                for (relative, encoded) in &files {
                    if Path::new(relative)
                        .components()
                        .any(|part| !matches!(part, std::path::Component::Normal(_)))
                    {
                        return Err("Skills 包文件路径无效".into());
                    }
                    let destination = stage.join(relative);
                    fs::create_dir_all(destination.parent().ok_or("Skills 文件路径无效")?)
                        .map_err(|error| error.to_string())?;
                    fs::write(
                        destination,
                        STANDARD.decode(encoded).map_err(|_| "Skills 包文件损坏")?,
                    )
                    .map_err(|error| error.to_string())?;
                }
                Ok::<(), String>(())
            })();
            if let Err(error) = staged {
                let recovery = recover_operation_locked(db, &operation.id);
                return Err(format!(
                    "{error}；{}",
                    recovery.map_or_else(|error| error, |_| "已清理临时目录".into())
                ));
            }
        }
        if had_old {
            if let Err(error) = fs::rename(&path, &backup) {
                let _ = recover_operation_locked(db, &operation.id);
                return Err(format!("无法备份现有 Skills：{error}"));
            }
        }
        if !removing {
            if let Err(error) = fs::rename(&stage, &path) {
                let _ = recover_operation_locked(db, &operation.id);
                return Err(format!("无法安装 Skills：{error}"));
            }
        }
        let saved = db.with_connection(|conn| {
            let tx = conn.transaction().map_err(|error| error.to_string())?;
            if removing { tx.execute("DELETE FROM skill_installations WHERE package_id = ?1 AND tool = ?2 AND scope_key = ?3", params![package_id, tool_id, key]) }
            else { tx.execute("INSERT INTO skill_installations (package_id, tool, scope_key, target_path, digest) VALUES (?1, ?2, ?3, ?4, ?5)
                ON CONFLICT(package_id, tool, scope_key) DO UPDATE SET target_path = excluded.target_path, digest = excluded.digest",
                params![package_id, tool_id, key, path.display().to_string(), package.digest]) }
                .map_err(|error| error.to_string())?;
            tx.execute("UPDATE skill_operations SET status = ?2 WHERE id = ?1", params![operation.id,if disabling {"disabled"} else {"committed"}]).map_err(|error| error.to_string())?;
            tx.commit().map_err(|error| error.to_string())
        });
        if let Err(error) = saved {
            let recovery = recover_operation_locked(db, &operation.id);
            return Err(format!(
                "Skills 记录失败：{error}；恢复结果：{}",
                recovery.map_or_else(|error| error, |_| "已恢复旧目录".into())
            ));
        }
        recover_operation_locked(db, &operation.id)?;
        Ok(if removing { "removed" } else { "installed" })
    })();
    match attempt {
        Ok(status) => {
            result.status = status;
            result.detail = "完成".into();
        }
        Err(error) => result.detail = error,
    }
    result
}

#[cfg(test)]
#[path = "../../../tests/resources/skills.rs"]
mod tests;

#[cfg(test)]
mod draft_tests {
    use super::*;

    #[test]
    fn save_draft_validates_name_creates_and_enforces_cas_on_same_name() {
        let dir = std::env::temp_dir().join(format!("cliora-skill-draft-test-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).expect("create temp dir");
        let db = Database::open(&dir.join("cliora.sqlite")).expect("open test db");
        let invalid = save_draft(&db, "../bad", "---\nname: bad\ndescription: x\n---\nBody", None);
        assert!(invalid.is_err());

        let v1 = "---\nname: release-check\ndescription: Verify release checklist\n---\n\n# Steps\n1. Run tests\n";
        let created = save_draft(&db, "release-check", v1, None).expect("save draft v1");
        assert_eq!(created.name, "release-check");
        assert_eq!(created.source_kind, "draft");
        assert_eq!(created.file_count, 1);
        assert!(created.in_library);

        // The comparison names the package it was made with and writes nothing.
        let compared = preview_draft(&db, "release-check", "---\nname: release-check\ndescription: New\n---\n").expect("preview");
        assert_eq!(compared.existing_digest.as_deref(), Some(created.digest.as_str()));
        assert_eq!(compared.changes.len(), 1);
        assert_eq!(compared.changes[0].before.as_deref(), Some(v1));
        assert!(preview_draft(&db, "other", v1).expect("preview of a new name").existing_digest.is_none());
        assert_eq!(list(&db).expect("list").len(), 1);

        // Without expected_existing digest, overwriting a same-name package with different content is rejected.
        let v2 = "---\nname: release-check\ndescription: Updated checklist\n---\n\n# Steps\n1. Run all checks\n";
        let conflict = save_draft(&db, "release-check", v2, None);
        assert!(conflict.is_err());

        // Passing the expected existing digest performs a CAS update cleanly.
        let updated = save_draft(&db, "release-check", v2, Some(&created.digest)).expect("cas update");
        assert_eq!(updated.id, created.id);
        assert_ne!(updated.digest, created.digest);
        assert_eq!(updated.description, "Updated checklist");

        let _ = fs::remove_dir_all(&dir);
    }
}

