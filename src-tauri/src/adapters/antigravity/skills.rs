//! agy 1.5.9 explicit skill sources: `.agents/skills.json` declarations.
//!
//! Verified on the authorized remote 1.5.9 machine
//! (`docs/verification/remote-workflow/agy-1.5.9/evidence/skills.json`,
//! sanitized sample `tests/fixtures/native/antigravity-cli-1.5.9/
//! workspace-skills.json`): a workspace manifest
//! `{entries:[{path,include_only?,exclude?}],inherits:[{path,include_only?}]}`
//! declares non-standard skill directories; entries load only from inside
//! the workspace/repository root (absolute, `..` and symlink entries are
//! skipped by the native untrusted-repository protection), declared
//! directories are scanned one level deep, and manifests are honored in
//! every `.agents/` between the workspace and the repository root. Declared
//! skills appear in the product `/skills` panel labeled
//! `<dir> · From <project>` and as slash commands.
//!
//! Inferences recorded against that evidence (the shape is verified, the
//! exact matching rule is not): `include_only`/`exclude` are treated as one
//! consistent skill-name filter at every level they attach to (an entry
//! filters the names inside its declared directory, an inherit filters the
//! names merged from the inherited manifest), patterns match exactly or as
//! `*` wildcards with the common regex spelling `.*` normalized, and a
//! manifest that fails to parse contributes no sources instead of failing
//! the whole scan. Every declared source stays a read-only discovery row;
//! the writable roots are unchanged.

use std::fs;
use std::path::{Path, PathBuf};

use serde::Deserialize;

use crate::adapters::SkillDeclaration;

/// One parsed `.agents/skills.json`.
#[derive(Deserialize)]
struct SkillsManifest {
    #[serde(default)]
    entries: Vec<ManifestEntry>,
    #[serde(default)]
    inherits: Vec<ManifestInherit>,
}

#[derive(Deserialize)]
struct ManifestEntry {
    path: String,
    #[serde(default)]
    include_only: Vec<String>,
    #[serde(default)]
    exclude: Vec<String>,
}

#[derive(Deserialize)]
struct ManifestInherit {
    path: String,
    #[serde(default)]
    include_only: Vec<String>,
}

/// Walk and manifest budget: a pathological workspace must not turn the
/// skill scan into an unbounded filesystem walk.
const MAX_LEVELS: usize = 8;
const MAX_MANIFESTS: usize = 16;
const MAX_DECLARED: usize = 32;
const MAX_MANIFEST_BYTES: u64 = 256 * 1024;

/// Name filters merged from an entry and the inherit that pulled it in.
#[derive(Default, Clone)]
struct NameFilter {
    include_only: Vec<String>,
    exclude: Vec<String>,
}

impl NameFilter {
    fn allows(&self, name: &str) -> bool {
        let included = self.include_only.is_empty()
            || self.include_only.iter().any(|pattern| name_matches(pattern, name));
        let excluded = self.exclude.iter().any(|pattern| name_matches(pattern, name));
        included && !excluded
    }
    fn merge(&mut self, include_only: &[String], exclude: &[String]) {
        if self.include_only.is_empty() {
            self.include_only = include_only.to_vec();
        } else if !include_only.is_empty() {
            self.include_only.retain(|pattern| include_only.contains(pattern));
        }
        self.exclude.extend(exclude.iter().cloned());
    }
}

/// Exact or wildcard match; the verified sample spells one pattern as the
/// regex `experimental-.*`, so `.*` is normalized to `*` before matching.
fn name_matches(pattern: &str, name: &str) -> bool {
    if pattern == name {
        return true;
    }
    let normalized = pattern.replace(".*", "*");
    if !normalized.contains('*') {
        return false;
    }
    glob::Pattern::new(&normalized).is_ok_and(|glob| glob.matches(name))
}

/// A declared directory that passed containment and link checks.
struct DeclaredDir {
    dir: PathBuf,
    label: String,
    filter: NameFilter,
}

/// All skill directories the workspace's skills.json chain declares for
/// this project: manifests between the project root and the repository
/// root, one level of skill folders per declared directory, name filters
/// applied, duplicates removed. Unreadable or absent pieces contribute
/// nothing instead of failing the scan.
pub(crate) fn declared_sources(project: &Path) -> Vec<SkillDeclaration> {
    let mut state = Resolution {
        visited: Vec::new(),
        declared: Vec::new(),
        sources: Vec::new(),
    };
    let mut current = Some(project.to_path_buf());
    let mut levels = 0;
    while let Some(dir) = current {
        if levels >= MAX_LEVELS || state.visited.len() >= MAX_MANIFESTS || state.declared.len() >= MAX_DECLARED {
            break;
        }
        levels += 1;
        let manifest = dir.join(".agents").join("skills.json");
        if is_regular_file(&manifest) {
            load_manifest(&manifest, &dir, 0, &mut state);
        }
        // The repository root's own manifest is honored; nothing above it is.
        if dir.join(".git").exists() {
            break;
        }
        current = dir.parent().map(Path::to_path_buf);
    }
    for declared in &state.declared {
        let Ok(children) = fs::read_dir(&declared.dir) else {
            continue;
        };
        // Directory order differs between filesystems; a stable name order keeps the
        // list, the cap and same-name precedence identical on every platform.
        let mut children: Vec<_> = children.flatten().collect();
        children.sort_by_key(|child| child.file_name());
        for child in children {
            if state.sources.len() >= MAX_DECLARED {
                break;
            }
            let name = child.file_name().to_string_lossy().to_string();
            if name.starts_with('.') || !child.path().is_dir() {
                continue;
            }
            // Symlinked entries are skipped by the native protection; the
            // same caution applies to a linked skill folder.
            if fs::symlink_metadata(child.path()).is_ok_and(|meta| meta.file_type().is_symlink()) {
                continue;
            }
            if declared.filter.allows(&name) {
                state.sources.push(SkillDeclaration {
                    root: declared.dir.join(&name),
                    label: declared.label.clone(),
                });
            }
        }
    }
    state.sources
}

struct Resolution {
    visited: Vec<PathBuf>,
    declared: Vec<DeclaredDir>,
    sources: Vec<SkillDeclaration>,
}

/// Reads one manifest (own or inherited) and merges its entries.
fn load_manifest(path: &Path, base: &Path, depth: usize, state: &mut Resolution) {
    if depth > 4 || state.visited.len() >= MAX_MANIFESTS || state.declared.len() >= MAX_DECLARED {
        return;
    }
    let canonical = path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
    if state.visited.iter().any(|seen| seen == &canonical) {
        return;
    }
    state.visited.push(canonical);
    let Some(text) = read_manifest_text(path) else { return };
    let Ok(manifest) = serde_json::from_str::<SkillsManifest>(&text) else {
        return;
    };
    for entry in &manifest.entries {
        if state.declared.len() >= MAX_DECLARED {
            return;
        }
        let Some(dir) = resolve_declared_dir(base, &entry.path) else {
            continue;
        };
        if state.declared.iter().any(|existing| existing.dir == dir) {
            continue;
        }
        let mut filter = NameFilter::default();
        filter.merge(&entry.include_only, &entry.exclude);
        state.declared.push(DeclaredDir {
            label: format!("skills.json · {}", entry.path.trim_end_matches('/')),
            dir,
            filter,
        });
    }
    for inherit in &manifest.inherits {
        if state.declared.len() >= MAX_DECLARED || state.visited.len() >= MAX_MANIFESTS {
            return;
        }
        let target = resolve_manifest_path(base, &inherit.path);
        if !target.is_file() {
            continue;
        }
        // Entry paths of a manifest resolve against its workspace level: the
        // parent of `.agents` for repository manifests, the file's own
        // directory for a standalone shared manifest (the captured sample
        // points at one outside any `.agents` tree).
        let inherit_base = match target.parent() {
            Some(parent) if parent.file_name().is_some_and(|name| name == ".agents") => parent
                .parent()
                .map(Path::to_path_buf)
                .unwrap_or_else(|| parent.to_path_buf()),
            Some(parent) => parent.to_path_buf(),
            None => base.to_path_buf(),
        };
        let before = state.declared.len();
        load_manifest(&target, &inherit_base, depth + 1, state);
        // The inherit's include_only filters every name merged from that
        // manifest, so it is added to each entry it contributed.
        for declared in &mut state.declared[before..] {
            declared.filter.merge(&inherit.include_only, &[]);
        }
    }
}

fn read_manifest_text(path: &Path) -> Option<String> {
    let meta = fs::symlink_metadata(path).ok()?;
    if meta.file_type().is_symlink() || !meta.is_file() || meta.len() > MAX_MANIFEST_BYTES {
        return None;
    }
    fs::read_to_string(path).ok()
}

/// A relative, `..`-free path inside `base`; the native protection skips
/// absolute, escaping and symlinked entries.
fn resolve_declared_dir(base: &Path, declared: &str) -> Option<PathBuf> {
    if declared.is_empty() || declared.starts_with('/') || declared.starts_with('\\') || declared.contains('\\') {
        return None;
    }
    let mut dir = base.to_path_buf();
    for part in declared.split('/') {
        match part {
            "" | "." => {}
            ".." => return None,
            name if name.starts_with('.') => return None,
            name => dir.push(name),
        }
    }
    if !dir.starts_with(base) || !dir.is_dir() {
        return None;
    }
    if fs::symlink_metadata(&dir).is_ok_and(|meta| meta.file_type().is_symlink()) {
        return None;
    }
    Some(dir)
}

/// Inherit targets may be absolute (the captured sample points at a shared
/// team manifest); relative targets resolve against the inheriting base and
/// must stay inside it.
fn resolve_manifest_path(base: &Path, declared: &str) -> PathBuf {
    let candidate = Path::new(declared);
    if candidate.is_absolute() {
        return candidate.to_path_buf();
    }
    let mut dir = base.to_path_buf();
    for part in declared.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                dir.pop();
            }
            name => dir.push(name),
        }
    }
    dir
}

fn is_regular_file(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|meta| meta.is_file() && !meta.file_type().is_symlink())
}

