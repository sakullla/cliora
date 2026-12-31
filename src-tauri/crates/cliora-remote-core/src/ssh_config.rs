//! Read-only OpenSSH `ssh_config(5)` parser for remote host import previews.
//!
//! Security boundaries:
//! - Strictly read-only: never modifies any SSH config file.
//! - Never opens, stats, or reads any `IdentityFile` private key contents; only
//!   preserves the configured path string.
//! - Enforces hard limits on per-file bytes, total bytes, `Include` recursion
//!   depth, and total included files, and detects symlink/include cycles via
//!   canonicalized ancestor tracking.
//! - Never evaluates `Match` blocks (which may contain `exec` commands).

use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::Read;
use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

pub const MAX_CONFIG_FILE_BYTES: u64 = 512 * 1024;
pub const MAX_TOTAL_BYTES: usize = 2 * 1024 * 1024;
pub const MAX_INCLUDE_DEPTH: usize = 5;
pub const MAX_INCLUDED_FILES: usize = 64;

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshConfigHost {
    pub alias: String,
    pub host_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user: Option<String>,
    pub port: u16,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub identity_file: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub proxy_jump: Option<String>,
    #[serde(default)]
    pub unsupported_directives: Vec<String>,
    pub source_file: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshConfigParseResult {
    pub revision: String,
    pub source_path: String,
    pub hosts: Vec<SshConfigHost>,
    #[serde(default)]
    pub skipped_patterns: Vec<String>,
    #[serde(default)]
    pub warnings: Vec<String>,
}

/// Returns the default user OpenSSH configuration path (`~/.ssh/config`).
pub fn default_ssh_config_path() -> Option<PathBuf> {
    dirs::home_dir().map(|home| home.join(".ssh").join("config"))
}

/// Parses an OpenSSH config file (and its `Include` targets) in read-only mode.
/// Never reads any `IdentityFile` contents.
pub fn parse_ssh_config_file(path: &Path) -> Result<SshConfigParseResult, String> {
    let canonical = std::fs::canonicalize(path)
        .map_err(|error| format!("无法读取 SSH 配置文件 {}: {error}", path.display()))?;
    let content = read_bounded_file(&canonical, MAX_CONFIG_FILE_BYTES)?;

    let mut state = ParseState::new(true);
    state.total_bytes = content.len();
    state.files_read = 1;
    state.active_stack.push(canonical.clone());

    let source_label = path.display().to_string();
    let base_dir = path.parent().map(Path::to_path_buf);
    state.parse_content(&content, &source_label, base_dir.as_deref(), 0);
    state.active_stack.pop();

    Ok(state.finish(source_label))
}

/// Parses raw OpenSSH config text without touching the filesystem.
pub fn parse_ssh_config_str(content: &str, source_label: &str) -> SshConfigParseResult {
    let mut state = ParseState::new(false);
    if content.len() > MAX_TOTAL_BYTES {
        state.warnings.push(format!(
            "配置文件内容超过 {} 字节上限，已截断忽略超出部分",
            MAX_TOTAL_BYTES
        ));
    }
    let slice = if content.len() > MAX_TOTAL_BYTES {
        let mut end = MAX_TOTAL_BYTES;
        while end > 0 && !content.is_char_boundary(end) {
            end -= 1;
        }
        &content[..end]
    } else {
        content
    };
    state.total_bytes = slice.len();
    state.parse_content(slice, source_label, None, 0);
    state.finish(source_label.to_owned())
}

#[derive(Clone, Debug)]
struct HostSection {
    patterns: Vec<String>,
    host_name: Option<String>,
    user: Option<String>,
    port: Option<u16>,
    identity_file: Option<String>,
    proxy_jump: Option<ProxyJumpValue>,
    unsupported_directives: Vec<String>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
enum ProxyJumpValue {
    Host(String),
    NoneExplicit,
}

impl HostSection {
    fn new(patterns: Vec<String>) -> Self {
        Self {
            patterns,
            host_name: None,
            user: None,
            port: None,
            identity_file: None,
            proxy_jump: None,
            unsupported_directives: Vec::new(),
        }
    }

    fn record_unsupported(&mut self, keyword: &str) {
        if !self
            .unsupported_directives
            .iter()
            .any(|existing| existing.eq_ignore_ascii_case(keyword))
        {
            self.unsupported_directives.push(keyword.to_owned());
        }
    }
}

struct ParseState {
    allow_includes: bool,
    revision: Sha256,
    sections: Vec<HostSection>,
    /// Ordered concrete host aliases and the first file that declared each alias.
    concrete_order: Vec<String>,
    concrete_sources: HashMap<String, String>,
    skipped_patterns: Vec<String>,
    skipped_set: HashSet<String>,
    warnings: Vec<String>,
    active_stack: Vec<PathBuf>,
    files_read: usize,
    total_bytes: usize,
}

impl ParseState {
    fn new(allow_includes: bool) -> Self {
        // Section 0 is an implicit `Host *` section for top-level directives
        // that appear before the first `Host` header.
        Self {
            allow_includes,
            revision: Sha256::new(),
            sections: vec![HostSection::new(vec!["*".to_owned()])],
            concrete_order: Vec::new(),
            concrete_sources: HashMap::new(),
            skipped_patterns: Vec::new(),
            skipped_set: HashSet::new(),
            warnings: Vec::new(),
            active_stack: Vec::new(),
            files_read: 0,
            total_bytes: 0,
        }
    }

    fn record_skipped_pattern(&mut self, pattern: &str) {
        if self.skipped_set.insert(pattern.to_owned()) {
            self.skipped_patterns.push(pattern.to_owned());
        }
    }

    fn parse_content(
        &mut self,
        content: &str,
        source_label: &str,
        base_dir: Option<&Path>,
        depth: usize,
    ) {
        // Bind approval to the exact root and expanded files, including
        // directives the preview intentionally does not evaluate.
        for part in [source_label, content] {
            self.revision.update((part.len() as u64).to_le_bytes());
            self.revision.update(part.as_bytes());
        }
        // None means we are inside a `Match` block (ignored for safety).
        let mut active_section: Option<usize> = Some(0);

        for (index, raw_line) in content.lines().enumerate() {
            let line_no = index + 1;
            let trimmed = raw_line.trim();
            if trimmed.is_empty() || trimmed.starts_with('#') {
                continue;
            }
            let Some((keyword, rest)) = split_keyword_and_args(trimmed) else {
                continue;
            };
            let lower = keyword.to_ascii_lowercase();

            match lower.as_str() {
                "host" => {
                    let patterns = split_ssh_tokens(rest);
                    if patterns.is_empty() {
                        active_section = None;
                        continue;
                    }
                    let excluded: Vec<String> = patterns
                        .iter()
                        .filter_map(|pattern| {
                            pattern.strip_prefix('!').map(str::to_ascii_lowercase)
                        })
                        .collect();
                    for pattern in &patterns {
                        let key = pattern.to_ascii_lowercase();
                        if pattern.starts_with('!')
                            || is_wildcard_pattern(pattern)
                            || excluded.iter().any(|neg| wildcard_match(neg, &key))
                        {
                            self.record_skipped_pattern(pattern);
                        } else if valid_host_alias(pattern) {
                            if let std::collections::hash_map::Entry::Vacant(entry) =
                                self.concrete_sources.entry(key)
                            {
                                self.concrete_order.push(pattern.clone());
                                entry.insert(source_label.to_owned());
                            }
                        } else {
                            self.record_skipped_pattern(pattern);
                        }
                    }
                    self.sections.push(HostSection::new(
                        patterns
                            .into_iter()
                            .map(|p| p.to_ascii_lowercase())
                            .collect(),
                    ));
                    active_section = Some(self.sections.len() - 1);
                }
                "match" => {
                    self.warnings.push(format!(
                        "{source_label}:{line_no}: 已跳过不支持的 Match 条件块"
                    ));
                    active_section = None;
                }
                "include" => {
                    if active_section.is_none() {
                        self.warnings.push(format!(
                            "{source_label}:{line_no}: 已跳过位于未支持 Match 条件块内的 Include 指令"
                        ));
                        continue;
                    }
                    if active_section != Some(0) {
                        self.warnings.push(format!(
                            "{source_label}:{line_no}: 已跳过 Host 内的条件 Include，避免将条件配置应用到其他主机"
                        ));
                        continue;
                    }
                    if !self.allow_includes {
                        self.warnings.push(format!(
                            "{source_label}:{line_no}: 内存文本模式未展开 Include 指令"
                        ));
                        continue;
                    }
                    if depth >= MAX_INCLUDE_DEPTH {
                        self.warnings.push(format!(
                            "{source_label}:{line_no}: Include 递归深度超过上限 ({MAX_INCLUDE_DEPTH})，已跳过"
                        ));
                        continue;
                    }
                    let patterns = split_ssh_tokens(rest);
                    let saved_section = active_section;
                    for pattern in patterns {
                        self.process_include(&pattern, source_label, line_no, base_dir, depth);
                    }
                    active_section = saved_section;
                }
                _ => {
                    let Some(section_idx) = active_section else {
                        continue;
                    };
                    let section = &mut self.sections[section_idx];
                    match lower.as_str() {
                        "hostname" => {
                            if let Some(value) = first_token(rest) {
                                if section.host_name.is_none() && !has_control_chars(&value) {
                                    section.host_name = Some(value);
                                }
                            }
                        }
                        "user" => {
                            if let Some(value) = first_token(rest) {
                                if section.user.is_none() && !has_control_chars(&value) {
                                    section.user = Some(value);
                                }
                            }
                        }
                        "port" => {
                            if let Some(value) = first_token(rest) {
                                match value.parse::<u16>() {
                                    Ok(port) if port > 0 => {
                                        if section.port.is_none() {
                                            section.port = Some(port);
                                        }
                                    }
                                    _ => {
                                        self.warnings.push(format!(
                                            "{source_label}:{line_no}: 无效的 Port 值 '{value}'，已忽略"
                                        ));
                                    }
                                }
                            }
                        }
                        "identityfile" => {
                            // Never open, stat, or read the referenced private key file.
                            if let Some(value) = first_token(rest) {
                                if !has_control_chars(&value) {
                                    if section.identity_file.is_none() {
                                        section.identity_file = Some(value);
                                    } else {
                                        section.record_unsupported("IdentityFile");
                                    }
                                }
                            }
                        }
                        "proxyjump" => {
                            if let Some(value) = first_token(rest) {
                                if section.proxy_jump.is_none() && !has_control_chars(&value) {
                                    if value.eq_ignore_ascii_case("none") {
                                        section.proxy_jump = Some(ProxyJumpValue::NoneExplicit);
                                    } else {
                                        section.proxy_jump = Some(ProxyJumpValue::Host(value));
                                    }
                                }
                            }
                        }
                        _ => {
                            section.record_unsupported(keyword);
                        }
                    }
                }
            }
        }
    }

    fn process_include(
        &mut self,
        pattern: &str,
        source_label: &str,
        line_no: usize,
        base_dir: Option<&Path>,
        depth: usize,
    ) {
        let expanded_pattern = expand_tilde_path(pattern);
        let resolved_pattern = if expanded_pattern.is_absolute() {
            expanded_pattern
        } else if let Some(dir) = base_dir {
            dir.join(expanded_pattern)
        } else {
            return;
        };

        let matched_paths = expand_glob_path(&resolved_pattern);
        for candidate in matched_paths {
            if self.files_read >= MAX_INCLUDED_FILES {
                self.warnings.push(format!(
                    "{source_label}:{line_no}: Include 文件数量达到上限 ({MAX_INCLUDED_FILES})，已跳过其余文件"
                ));
                return;
            }
            let canonical = match std::fs::canonicalize(&candidate) {
                Ok(path) => path,
                Err(error) => {
                    self.warnings.push(format!(
                        "{source_label}:{line_no}: 无法访问 Include 文件 {}: {error}",
                        candidate.display()
                    ));
                    continue;
                }
            };
            if self.active_stack.contains(&canonical) {
                self.warnings.push(format!(
                    "{source_label}:{line_no}: 检测到符号链接或 Include 循环引用 {}，已跳过",
                    candidate.display()
                ));
                continue;
            }
            let content = match read_bounded_file(&canonical, MAX_CONFIG_FILE_BYTES) {
                Ok(text) => text,
                Err(error) => {
                    self.warnings.push(format!(
                        "{source_label}:{line_no}: 跳过 Include 文件 {}: {error}",
                        candidate.display()
                    ));
                    continue;
                }
            };
            if self.total_bytes.saturating_add(content.len()) > MAX_TOTAL_BYTES {
                self.warnings.push(format!(
                    "{source_label}:{line_no}: 累计配置体积超过上限 ({MAX_TOTAL_BYTES} 字节)，已跳过 {}",
                    candidate.display()
                ));
                continue;
            }

            self.files_read += 1;
            self.total_bytes += content.len();
            self.active_stack.push(canonical);
            let child_label = candidate.display().to_string();
            let child_base = candidate.parent().map(Path::to_path_buf);
            self.parse_content(&content, &child_label, child_base.as_deref(), depth + 1);
            self.active_stack.pop();
        }
    }

    fn finish(self, source_path: String) -> SshConfigParseResult {
        let mut hosts = Vec::with_capacity(self.concrete_order.len());
        // Index literal aliases once. Only wildcard sections need matching
        // for every host. Keep section order for OpenSSH's first-value rule.
        let mut exact: HashMap<&str, Vec<usize>> = HashMap::new();
        let mut wildcard = Vec::new();
        let mut exclusions = Vec::with_capacity(self.sections.len());
        for (index, section) in self.sections.iter().enumerate() {
            let mut negatives = Vec::new();
            let mut globs = Vec::new();
            for pattern in &section.patterns {
                if let Some(negative) = pattern.strip_prefix('!') {
                    negatives.push(negative);
                } else if is_wildcard_pattern(pattern) {
                    globs.push(pattern.as_str());
                } else {
                    exact.entry(pattern.as_str()).or_default().push(index);
                }
            }
            exclusions.push(negatives);
            if !globs.is_empty() {
                wildcard.push((index, globs));
            }
        }

        for alias in self.concrete_order {
            let key = alias.to_ascii_lowercase();
            let mut matching = exact.remove(key.as_str()).unwrap_or_default();
            for (index, globs) in &wildcard {
                if globs.iter().any(|pattern| wildcard_match(pattern, &key)) {
                    matching.push(*index);
                }
            }
            matching.sort_unstable();
            matching.dedup();
            let mut host_name: Option<String> = None;
            let mut user: Option<String> = None;
            let mut port: Option<u16> = None;
            let mut identity_file: Option<String> = None;
            let mut proxy_jump: Option<ProxyJumpValue> = None;
            let mut unsupported_directives: Vec<String> = Vec::new();

            let mut apply_section = |section: &HostSection| {
                if host_name.is_none() {
                    if let Some(value) = &section.host_name {
                        host_name = Some(expand_hostname_tokens(value, &alias));
                    }
                }
                if user.is_none() {
                    if let Some(value) = &section.user {
                        user = Some(value.clone());
                    }
                }
                if port.is_none() {
                    port = section.port;
                }
                if let Some(value) = &section.identity_file {
                    if identity_file.is_none() {
                        identity_file = Some(value.clone());
                    } else if identity_file.as_ref() != Some(value)
                        && !unsupported_directives.iter().any(|d| d == "IdentityFile")
                    {
                        unsupported_directives.push("IdentityFile".into());
                    }
                }
                if proxy_jump.is_none() {
                    if let Some(value) = &section.proxy_jump {
                        proxy_jump = Some(value.clone());
                    }
                }
                for directive in &section.unsupported_directives {
                    if !unsupported_directives
                        .iter()
                        .any(|existing| existing.eq_ignore_ascii_case(directive))
                    {
                        unsupported_directives.push(directive.clone());
                    }
                }
            };

            for index in matching {
                if !exclusions[index]
                    .iter()
                    .any(|pattern| wildcard_match(pattern, &key))
                {
                    apply_section(&self.sections[index]);
                }
            }
            // A target has a single explicit key path. Report additional
            // IdentityFile directives instead of pretending all were mapped.
            let identity_file = identity_file.filter(|value| !value.eq_ignore_ascii_case("none"));

            let resolved_proxy_jump = match proxy_jump {
                Some(ProxyJumpValue::Host(value)) => Some(value),
                Some(ProxyJumpValue::NoneExplicit) | None => None,
            };
            let source_file = self
                .concrete_sources
                .get(&key)
                .cloned()
                .unwrap_or_else(|| source_path.clone());

            hosts.push(SshConfigHost {
                host_name: host_name.unwrap_or_else(|| alias.clone()),
                alias,
                user,
                port: port.unwrap_or(22),
                identity_file,
                proxy_jump: resolved_proxy_jump,
                unsupported_directives,
                source_file,
            });
        }

        SshConfigParseResult {
            revision: cliora_core::hex_lower(&self.revision.finalize()),
            source_path,
            hosts,
            skipped_patterns: self.skipped_patterns,
            warnings: self.warnings,
        }
    }
}

fn read_bounded_file(path: &Path, max_bytes: u64) -> Result<String, String> {
    let metadata = std::fs::metadata(path).map_err(|error| format!("无法获取文件信息: {error}"))?;
    if !metadata.is_file() {
        return Err("目标不是普通文件".to_owned());
    }
    if metadata.len() > max_bytes {
        return Err(format!("文件体积超过上限 ({max_bytes} 字节)"));
    }
    let file = File::open(path).map_err(|error| format!("无法打开文件: {error}"))?;
    let mut bytes = Vec::new();
    file.take(max_bytes.saturating_add(1))
        .read_to_end(&mut bytes)
        .map_err(|error| format!("无法读取文件: {error}"))?;
    if bytes.len() as u64 > max_bytes {
        return Err(format!("文件体积超过上限 ({max_bytes} 字节)"));
    }
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

fn is_wildcard_pattern(pattern: &str) -> bool {
    pattern.contains('*') || pattern.contains('?')
}

fn has_control_chars(value: &str) -> bool {
    value.chars().any(|ch| ch == '\0' || ch.is_control())
}

fn valid_host_alias(value: &str) -> bool {
    !value.is_empty()
        && !value.starts_with('-')
        && value.len() <= 253
        && !has_control_chars(value)
        && !value
            .chars()
            .any(|ch| ch.is_whitespace() || matches!(ch, '/' | '\\'))
}

fn expand_hostname_tokens(template: &str, alias: &str) -> String {
    let mut out = String::with_capacity(template.len());
    let mut chars = template.chars();
    while let Some(ch) = chars.next() {
        if ch == '%' {
            match chars.next() {
                Some('h') => out.push_str(alias),
                Some('%') => out.push('%'),
                Some(other) => {
                    out.push('%');
                    out.push(other);
                }
                None => out.push('%'),
            }
        } else {
            out.push(ch);
        }
    }
    out
}

fn split_keyword_and_args(line: &str) -> Option<(&str, &str)> {
    let mut end = line.len();
    for (idx, ch) in line.char_indices() {
        if ch.is_whitespace() || ch == '=' {
            end = idx;
            break;
        }
    }
    if end == 0 {
        return None;
    }
    let keyword = &line[..end];
    let mut rest = line[end..].trim_start();
    if let Some(after_eq) = rest.strip_prefix('=') {
        rest = after_eq.trim_start();
    }
    Some((keyword, rest))
}

fn first_token(input: &str) -> Option<String> {
    split_ssh_tokens(input).into_iter().next()
}

fn split_ssh_tokens(input: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    let mut in_quotes = false;
    let mut has_token = false;

    for ch in input.chars() {
        if in_quotes {
            if ch == '"' {
                in_quotes = false;
            } else {
                current.push(ch);
            }
        } else if ch == '"' {
            in_quotes = true;
            has_token = true;
        } else if ch == '#' {
            break;
        } else if ch.is_whitespace() {
            if has_token {
                tokens.push(std::mem::take(&mut current));
                has_token = false;
            }
        } else {
            current.push(ch);
            has_token = true;
        }
    }
    if has_token {
        tokens.push(current);
    }
    tokens
}

/// Linear-time glob matcher supporting `*` and `?` without backtracking blowup.
fn wildcard_match(pattern: &str, text: &str) -> bool {
    if pattern == "*" {
        return true;
    }
    if !is_wildcard_pattern(pattern) {
        return pattern == text;
    }
    let p: Vec<char> = pattern.chars().collect();
    let t: Vec<char> = text.chars().collect();
    let (mut pi, mut ti) = (0usize, 0usize);
    let mut star_pi: Option<usize> = None;
    let mut star_ti: usize = 0;

    while ti < t.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == t[ti]) {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star_pi = Some(pi);
            star_ti = ti;
            pi += 1;
        } else if let Some(sp) = star_pi {
            pi = sp + 1;
            star_ti += 1;
            ti = star_ti;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

fn expand_tilde_path(raw: &str) -> PathBuf {
    if raw == "~" {
        return dirs::home_dir().unwrap_or_else(|| PathBuf::from(raw));
    }
    if let Some(rest) = raw.strip_prefix("~/").or_else(|| raw.strip_prefix("~\\")) {
        if let Some(home) = dirs::home_dir() {
            return home.join(rest);
        }
    }
    PathBuf::from(raw)
}

/// Deterministic, dependency-free glob expansion for `Include` patterns.
/// Supports `*` and `?` in path segments; non-matching patterns return empty.
fn expand_glob_path(pattern: &Path) -> Vec<PathBuf> {
    let components: Vec<Component<'_>> = pattern.components().collect();
    let mut current: Vec<PathBuf> = vec![PathBuf::new()];

    for component in components {
        match component {
            Component::Prefix(prefix) => {
                for path in &mut current {
                    path.push(prefix.as_os_str());
                }
            }
            Component::RootDir => {
                for path in &mut current {
                    path.push(Component::RootDir.as_os_str());
                }
            }
            Component::CurDir => {
                for path in &mut current {
                    path.push(".");
                }
            }
            Component::ParentDir => {
                for path in &mut current {
                    path.push("..");
                }
            }
            Component::Normal(segment) => {
                let seg_str = segment.to_string_lossy();
                let mut next = Vec::new();
                if is_wildcard_pattern(&seg_str) {
                    for dir in &current {
                        let Ok(entries) = std::fs::read_dir(dir) else {
                            continue;
                        };
                        let mut matched_names = Vec::new();
                        for entry in entries.flatten() {
                            let name = entry.file_name();
                            let name_str = name.to_string_lossy();
                            if wildcard_match(&seg_str, &name_str) {
                                matched_names.push(name);
                            }
                        }
                        matched_names.sort();
                        for name in matched_names {
                            next.push(dir.join(name));
                        }
                    }
                } else {
                    for dir in current {
                        let candidate = dir.join(segment);
                        if candidate.exists() {
                            next.push(candidate);
                        }
                    }
                }
                current = next;
                if current.is_empty() {
                    break;
                }
            }
        }
    }

    current.retain(|path| {
        std::fs::metadata(path)
            .map(|m| m.is_file())
            .unwrap_or(false)
    });
    current
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn values_follow_file_order_aliases_ignore_case_and_inline_comments_cannot_create_hosts() {
        let config = r#"
Host *
  User global
  Port 2222
Host Foo # neither these nor comment words are aliases
  User ignored
  Port 3333
  IdentityFile "~/.ssh/first#key" # keep the quoted hash
Host fOo bar !BAR
  HostName example.test
  IdentityFile another
Host other
  IdentityFile none
  Include conditional.conf
"#;
        let parsed = parse_ssh_config_str(config, "config");
        assert_eq!(parsed.hosts.len(), 2);
        let foo = &parsed.hosts[0];
        assert_eq!(foo.alias, "Foo");
        assert_eq!(foo.host_name, "example.test");
        assert_eq!(foo.user.as_deref(), Some("global"));
        assert_eq!(foo.port, 2222);
        assert_eq!(foo.identity_file.as_deref(), Some("~/.ssh/first#key"));
        assert!(foo
            .unsupported_directives
            .iter()
            .any(|name| name == "IdentityFile"));
        assert_eq!(parsed.hosts[1].identity_file, None);
        assert!(parsed.warnings.iter().any(|warn| warn.contains("Include")));
    }

    #[test]
    fn large_literal_host_lists_still_inherit_late_defaults() {
        let mut config: String = (0..5000)
            .map(|i| format!("Host host-{i}\n  HostName server-{i}.test\n"))
            .collect();
        config.push_str("Host * !host-2\n  Port 5522\n");
        let parsed = parse_ssh_config_str(&config, "config");
        assert_eq!(parsed.hosts.len(), 5000);
        assert_eq!(parsed.hosts[2].port, 22);
        assert_eq!(parsed.hosts[4999].port, 5522);
        assert_eq!(parsed.hosts[4999].host_name, "server-4999.test");
    }

    #[test]
    fn parses_hosts_inherits_wildcard_defaults_and_skips_wildcards_and_negations() {
        let config = r#"
# Global defaults before any Host
ServerAliveInterval 60

Host prod
  HostName 10.0.0.10
  User deploy

Host bastion-target
  HostName 10.0.0.20
  ProxyJump jump.example.com
  Port=2200
  IdentityFile "~/.ssh/my custom key"
  LocalForward 8080 localhost:80

Host *
  User default-user
  Port 2222
  IdentityFile ~/.ssh/id_default
  ForwardAgent yes

Host prod-* !prod-blocked
  User prod-wild

Host prod-api prod-blocked
  HostName %h.internal

Host *.staging !bad.staging
  User staging-user

Match host *.internal exec "echo should-never-run"
  User match-user
  Port 9999
"#;

        let parsed = parse_ssh_config_str(config, "~/.ssh/config");
        let aliases: Vec<&str> = parsed.hosts.iter().map(|h| h.alias.as_str()).collect();
        assert_eq!(
            aliases,
            vec!["prod", "bastion-target", "prod-api", "prod-blocked"]
        );

        // Wildcard and negated patterns must not become host entries.
        assert!(parsed.skipped_patterns.contains(&"*".to_owned()));
        assert!(parsed.skipped_patterns.contains(&"prod-*".to_owned()));
        assert!(parsed
            .skipped_patterns
            .contains(&"!prod-blocked".to_owned()));
        assert!(parsed.skipped_patterns.contains(&"*.staging".to_owned()));
        assert!(parsed.skipped_patterns.contains(&"!bad.staging".to_owned()));
        assert!(parsed.warnings.iter().any(|w| w.contains("Match")));

        // prod: concrete User appears before Host *, inherits Port & IdentityFile from Host *.
        let prod = &parsed.hosts[0];
        assert_eq!(prod.host_name, "10.0.0.10");
        assert_eq!(prod.user.as_deref(), Some("deploy"));
        assert_eq!(prod.port, 2222);
        assert_eq!(prod.identity_file.as_deref(), Some("~/.ssh/id_default"));
        assert_eq!(prod.proxy_jump, None);
        assert!(prod
            .unsupported_directives
            .iter()
            .any(|d| d.eq_ignore_ascii_case("ForwardAgent")));
        assert!(prod
            .unsupported_directives
            .iter()
            .any(|d| d.eq_ignore_ascii_case("ServerAliveInterval")));

        // bastion-target: quoted IdentityFile with spaces, Port=2200, ProxyJump, LocalForward recorded.
        let bastion = &parsed.hosts[1];
        assert_eq!(bastion.host_name, "10.0.0.20");
        assert_eq!(bastion.user.as_deref(), Some("default-user"));
        assert_eq!(bastion.port, 2200);
        assert_eq!(
            bastion.identity_file.as_deref(),
            Some("~/.ssh/my custom key")
        );
        assert_eq!(bastion.proxy_jump.as_deref(), Some("jump.example.com"));
        assert!(bastion
            .unsupported_directives
            .iter()
            .any(|d| d.eq_ignore_ascii_case("LocalForward")));

        // Host * established the user before the narrower wildcard.
        let prod_api = &parsed.hosts[2];
        assert_eq!(prod_api.host_name, "prod-api.internal");
        assert_eq!(prod_api.user.as_deref(), Some("default-user"));

        // prod-blocked is excluded by `!prod-blocked`, still inherits from `Host *`.
        let prod_blocked = &parsed.hosts[3];
        assert_eq!(prod_blocked.host_name, "prod-blocked.internal");
        assert_eq!(prod_blocked.user.as_deref(), Some("default-user"));
    }

    #[test]
    fn specific_wildcard_before_star_and_proxyjump_none_work_correctly() {
        let config = r#"
Host direct
  HostName 192.168.1.5
  ProxyJump none

Host app-* !app-excluded
  User app-user
  ProxyJump app-jump

Host app-web app-excluded
  Port 2220

Host *
  User fallback
  Port 22
  ProxyJump global-jump
"#;
        let parsed = parse_ssh_config_str(config, "test");
        let direct = parsed.hosts.iter().find(|h| h.alias == "direct").unwrap();
        assert_eq!(
            direct.proxy_jump, None,
            "explicit ProxyJump none must not inherit Host * ProxyJump"
        );
        assert_eq!(direct.user.as_deref(), Some("fallback"));

        let web = parsed.hosts.iter().find(|h| h.alias == "app-web").unwrap();
        assert_eq!(web.user.as_deref(), Some("app-user"));
        assert_eq!(web.proxy_jump.as_deref(), Some("app-jump"));
        assert_eq!(web.port, 2220);

        let excluded = parsed
            .hosts
            .iter()
            .find(|h| h.alias == "app-excluded")
            .unwrap();
        assert_eq!(excluded.user.as_deref(), Some("fallback"));
        assert_eq!(excluded.proxy_jump.as_deref(), Some("global-jump"));
    }

    #[test]
    fn never_reads_identity_file_contents_even_when_unreadable_or_missing() {
        let dir = tempfile::tempdir().unwrap();
        let key_path = dir.path().join("id_secret");
        std::fs::write(
            &key_path,
            "-----BEGIN OPENSSH PRIVATE KEY-----\nTOPSECRET\n",
        )
        .unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&key_path, std::fs::Permissions::from_mode(0o000)).unwrap();
        }
        let config_path = dir.path().join("config");
        std::fs::write(
            &config_path,
            format!(
                "Host secret-host\n  HostName 10.1.2.3\n  User ops\n  IdentityFile \"{}\"\n",
                key_path.display()
            ),
        )
        .unwrap();

        let parsed = parse_ssh_config_file(&config_path).unwrap();
        assert_eq!(parsed.hosts.len(), 1);
        assert_eq!(
            parsed.hosts[0].identity_file.as_deref(),
            Some(key_path.to_string_lossy().as_ref())
        );
        // Restore permissions so tempdir cleanup succeeds cleanly.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&key_path, std::fs::Permissions::from_mode(0o600));
        }
    }

    #[test]
    fn handles_include_globs_depth_limit_size_limit_and_symlink_cycles() {
        let dir = tempfile::tempdir().unwrap();
        let conf_d = dir.path().join("conf.d");
        std::fs::create_dir_all(&conf_d).unwrap();

        // Normal included file
        std::fs::write(
            conf_d.join("01-web.conf"),
            "Host web-1\n  HostName 10.0.1.1\n  User www\n",
        )
        .unwrap();

        // Deeply nested include chain exceeding MAX_INCLUDE_DEPTH
        for depth in 0..=MAX_INCLUDE_DEPTH + 1 {
            let next = format!("depth-{}.conf", depth + 1);
            let content =
                format!("Include {next}\nHost depth-{depth}\n  HostName 10.0.2.{depth}\n");
            std::fs::write(conf_d.join(format!("depth-{depth}.conf")), content).unwrap();
        }

        // Oversized included file (> MAX_CONFIG_FILE_BYTES)
        let huge = format!(
            "Host huge\n# {}\n",
            "a".repeat(MAX_CONFIG_FILE_BYTES as usize + 128)
        );
        std::fs::write(conf_d.join("99-huge.conf"), huge).unwrap();

        // Self-including cycle via file and symlink
        let cycle_a = conf_d.join("cycle-a.conf");
        let cycle_b = conf_d.join("cycle-b.conf");
        std::fs::write(
            &cycle_a,
            "Include cycle-b.conf\nHost cyc-a\n  HostName 10.0.3.1\n",
        )
        .unwrap();
        #[cfg(unix)]
        {
            let link = conf_d.join("link-to-a.conf");
            std::os::unix::fs::symlink(&cycle_a, &link).unwrap();
            std::fs::write(
                &cycle_b,
                "Include link-to-a.conf\nHost cyc-b\n  HostName 10.0.3.2\n",
            )
            .unwrap();
        }
        #[cfg(not(unix))]
        {
            std::fs::write(
                &cycle_b,
                "Include cycle-a.conf\nHost cyc-b\n  HostName 10.0.3.2\n",
            )
            .unwrap();
        }

        let main_config = dir.path().join("config");
        std::fs::write(
            &main_config,
            "Include conf.d/01-*.conf conf.d/depth-0.conf conf.d/99-huge.conf conf.d/cycle-a.conf\n\
             Host main-box\n  HostName 10.0.0.1\n\
             Host *\n  Port 2222\n",
        )
        .unwrap();

        let parsed = parse_ssh_config_file(&main_config).unwrap();
        let aliases: Vec<&str> = parsed.hosts.iter().map(|h| h.alias.as_str()).collect();
        assert!(aliases.contains(&"web-1"));
        assert!(aliases.contains(&"main-box"));
        assert!(aliases.contains(&"cyc-a"));
        assert!(aliases.contains(&"cyc-b"));
        // Oversized file must be skipped.
        assert!(!aliases.contains(&"huge"));
        // Depth beyond MAX_INCLUDE_DEPTH must be cut off.
        assert!(!aliases.contains(&format!("depth-{}", MAX_INCLUDE_DEPTH + 1).as_str()));

        assert!(parsed.warnings.iter().any(|w| w.contains("递归深度")));
        assert!(parsed.warnings.iter().any(|w| w.contains("循环引用")));
        assert!(parsed
            .warnings
            .iter()
            .any(|w| w.contains("文件体积超过上限")));
    }

    #[test]
    fn rejects_oversized_root_config_file() {
        let dir = tempfile::tempdir().unwrap();
        let huge_root = dir.path().join("config");
        std::fs::write(&huge_root, "a".repeat(MAX_CONFIG_FILE_BYTES as usize + 10)).unwrap();
        let err = parse_ssh_config_file(&huge_root).unwrap_err();
        assert!(err.contains("文件体积超过上限"));
    }

    #[test]
    fn skips_include_inside_unsupported_match_block() {
        let dir = tempfile::tempdir().unwrap();
        let conf_d = dir.path().join("conf.d");
        std::fs::create_dir_all(&conf_d).unwrap();
        std::fs::write(
            conf_d.join("conditional.conf"),
            "Host conditional-only\n  HostName 10.9.9.9\n",
        )
        .unwrap();
        std::fs::write(
            conf_d.join("unconditional.conf"),
            "Host always-on\n  HostName 10.1.1.1\n",
        )
        .unwrap();

        let main_config = dir.path().join("config");
        std::fs::write(
            &main_config,
            "Include conf.d/unconditional.conf\n\
             Match host *.corp exec \"false\"\n\
               Include conf.d/conditional.conf\n\
             Host normal-box\n\
               HostName 10.2.2.2\n",
        )
        .unwrap();

        let parsed = parse_ssh_config_file(&main_config).unwrap();
        let aliases: Vec<&str> = parsed.hosts.iter().map(|h| h.alias.as_str()).collect();
        assert!(aliases.contains(&"always-on"));
        assert!(aliases.contains(&"normal-box"));
        assert!(
            !aliases.contains(&"conditional-only"),
            "Include inside Match block must be skipped: {aliases:?}"
        );
        assert!(parsed
            .warnings
            .iter()
            .any(|w| w.contains("Match") && w.contains("Include")));
    }
}
