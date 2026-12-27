//! Antigravity CLI (Google, `agy`) adapter.
//!
//! Registered default-off through the non-enumerated stable id `antigravity`.
//! Version 1.3.1 verified on this machine via read-only probes
//! (`agy --version`, `agy --help`); the remaining storage evidence is
//! third-party reverse engineering ([RE], codeburn against agy 1.2.x — 02
//! ADR-2 evidence policy: strict degradation, never guessed fields):
//!
//! * **Paths**: config root `~/.gemini` — settings
//!   `antigravity-cli/settings.json` (plain JSON), MCP
//!   `config/mcp_config.json`, skills `antigravity-cli/skills/`; data roots
//!   `~/.gemini/antigravity` (agy ≤1.3) and, since the 1.5.9 migration,
//!   `~/.gemini/antigravity-cli/` (the CLI settings directory, which then
//!   also holds the session stores; the legacy root stays empty with a
//!   `~/.gemini/config/.migrated` marker) — each with
//!   `conversation_summaries.db`, `conversations/<id>.db`,
//!   `brain/<id>/.system_generated/logs/transcript_full.jsonl` (see
//!   [`history`]; session ids are deduplicated across the two roots).
//! * **Launch/resume** (`agy --help`, local 1.3.1): interactive `agy`;
//!   `--conversation <id>` resumes a previous conversation,
//!   `-c/--continue` the most recent one; `--dangerously-skip-permissions`
//!   auto-approves tool permission requests (the Yolo channel). The official
//!   install.ps1 places the binary at `%LOCALAPPDATA%\agy\bin`.
//! * **MCP** (`config/mcp_config.json`, present on this machine): top-level
//!   `mcpServers`; stdio entries use `command`/`args`/`env`/`cwd`, remote
//!   entries use `serverUrl` + `headers`/`oauth`. Legacy remote entries that
//!   still carry `url`/`httpUrl` keys are surfaced read-only and never
//!   rewritten — the current key spelling is not guessed for them.
//!   Version-shaped since the 1.5.9 evidence run
//!   (`docs/verification/remote-workflow/agy-1.5.9/`, fixture
//!   `tests/fixtures/native/antigravity-cli-1.5.9/mcp-config.json`): the
//!   native writer still spells remote entries `serverUrl` but stamps an
//!   explicit per-entry `disabled` boolean (`agy mcp enable` removes the key),
//!   native edits canonicalize legacy `url` entries back to `serverUrl`, and
//!   disable keeps the entry with `disabled: true`. Installs below 1.5 keep
//!   the 1.3.x shape (no per-entry flag; disabling removes the entry, legacy
//!   `url`/`httpUrl` entries stay read-only). `<workspace>/.agents/
//!   mcp_config.json` is the runtime project scope: it loads in sessions but
//!   `agy mcp` subcommands never list or write it, so Cliora manages it as a
//!   native config file directly.
//! * **Skills** (1.5.9 evidence run, see [`skills`]): writable roots stay the
//!   personal `antigravity-cli/skills/<dir>/SKILL.md` and the open-standard
//!   project `.agents/skills/<dir>/SKILL.md`. The product `/skills` panel
//!   additionally discovers the Shared `~/.gemini/skills`, the config root
//!   `~/.gemini/config/skills` and the builtin
//!   `~/.gemini/antigravity-cli/builtin/skills` trees plus the explicit
//!   `.agents/skills.json` declaration source; those appear as read-only
//!   observations/declarations. Frontmatter `name` (matching the directory)
//!   and `description` are required before agy loads a skill, so directories
//!   without `SKILL.md` are not skills here and enabling a contract-breaking
//!   package is refused.
//! * **History/usage** ([RE] for 1.2.x plus the 1.5.9 remote capture and the
//!   1.5.28 local capture, see [`history`] and [`protobuf`]): the conversation
//!   index, transcripts and per-conversation protobuf usage rows of both data
//!   roots are read-only indexed and deduplicated by native session id; any
//!   schema drift skips the row and degrades the session to partial instead
//!   of guessing. 1.5.x usage rows carry no clock of their own: each takes
//!   the time of the transcript row it verifiably names (same step index,
//!   same counters), which is what keeps them inside a dated usage report.
//! * **Settings** (1.5.9 evidence run, see [`configuration`]): the signed-in
//!   machine's `antigravity-cli/settings.json` held exactly `model` (the
//!   display-name string the native `/model` panel persists) and
//!   `trustedWorkspaces` (the folder-trust prompt's string array). The typed
//!   port maps only those two keys, and only on the resolved 1.5 native form;
//!   1.3.x and unverified installations keep the raw JSON editor with no
//!   typed write. Unknown fields are preserved through the shared apply path.
//!   Session-only launch flags (`--model`, `--mode accept-edits|auto|plan`,
//!   `--effort low|medium|high|xhigh|max`) never persist — the native
//!   `/config` panel holds no model/effort entries. They are published as
//!   adapter-owned launch capabilities on the resolved 1.5 install line:
//!   `--model` rides the project model preference and mode/effort are
//!   validated session options; older or unverified installs publish neither
//!   and receive no extra argument.
//! * **Credentials**: the OS-keyring browser login is never adopted or logged
//!   out. Only the documented headless env channel `GEMINI_API_KEY` may be
//!   managed: the value stays in the system credential store and is injected
//!   into the child process at launch time, never serialized to the frontend
//!   or written into `settings.json`.
//! * **Agents** (1.5.9 evidence run, see [`agents`]): standalone definitions
//!   are one directory per agent holding `agent.md` — workspace
//!   `<project>/.agents/agents/{name}/` and global
//!   `~/.gemini/config/agents/{name}/`; frontmatter `name`/`description`
//!   required, `mainAgent`/`subagent` type the roster membership, and the
//!   `--agent` launch flag (1.5+ only) selects a main agent for a new
//!   session. Plugin agents stay owned by the shared plugin scan.
//! * **Plugins** (1.5.9 evidence run, see [`plugins`]): installs are
//!   directories under `~/.gemini/config/plugins/<name>/`; enable/disable is
//!   a ledger inside `~/.gemini/config/config.json`
//!   (`plugins.<dir>.enabled` — separate from the plugin tree, so toggles
//!   never rewrite plugin files; `plugin uninstall` removes the row
//!   natively). Listing is file-backed; install/uninstall run
//!   `agy plugin install|uninstall` through the shared native command
//!   channel, enable/disable are shared-transaction ledger writes. Builtins
//!   surface read-only (the real machine's `swarm` is a ledger row without
//!   an install directory). The contract is verified on the 1.5 line only,
//!   so mutations are gated to `>=1.5.0, <2.0.0`.
//! * **Rules** (1.5.9 evidence run, see [`rules`]): plain markdown only. The
//!   single-file port manages the hierarchical AGENTS.md standard — global
//!   `~/.gemini/config/AGENTS.md` and `<project>/AGENTS.md`, also the
//!   long-term-rule distribution targets — and the catalog port covers both
//!   scopes: trigger-frontmatter `.md` directory rules
//!   (`<project>/.agents/rules/` and `~/.gemini/config/rules/`, removable
//!   and toggleable through the `.cliora-disabled-rules` relocation slot)
//!   plus every hierarchical `AGENTS.md`/`GEMINI.md` in the tree (editable,
//!   never removed or toggled). Plugin rules stay plugin-detail read-only
//!   resources; no formats are converted into each other.
//! * **Hooks** (1.5.9 evidence run, see [`hooks`]): standalone documents at
//!   `<workspace>/.agents/hooks.json` and `~/.gemini/config/hooks.json` are
//!   declared native-file roles and edited through the registered-file path;
//!   plugin-root `hooks.json` files are editable in place through the shared
//!   plugin-file write path (adapter-declared editability + schema check).
//!   Both validate the named-hooks contract before any write and leave the
//!   original file unchanged on rejection. There is no separate Hooks
//!   lifecycle surface: plugin hooks follow their plugin's enable state and
//!   stay distinct from the standalone files.
//! * Quota: no verified contract (`/usage` is a TUI subscription panel, not
//!   a local statistic) — that port stays absent by design.

mod acp;
pub(crate) mod agents;
pub(crate) mod configuration;
pub(crate) mod history;
pub(crate) mod hooks;
pub(crate) mod memory;
pub(crate) mod plugins;
pub(crate) mod protobuf;
pub(crate) mod rules;
pub(crate) mod skills;

use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use super::{
    file, AdapterDescriptor, CliAdapter, Facet, InspectionFields, LaunchMode, ManagementCapabilities,
    McpLocation, RuleFileSpec, RuleKindPolicy, RuleSupport, SkillDeclaration, SkillObservation,
};
use crate::native::adapter::{NativeFile, Scope};
use crate::native::format::FileKind;
use crate::resources::mcp::{self, McpDefinition, McpTransport};

/// The `~/.gemini` root shared by settings, MCP config, skills and the
/// conversation data tree.
fn gemini_root(home: &Path) -> PathBuf {
    crate::accounts::selection::config_root("antigravity", || home.join(".gemini"))
}

/// Conversation data root, legacy layout: `~/.gemini/antigravity` with
/// `conversation_summaries.db`, `conversations/` and `brain/`.
pub(crate) fn data_root(home: &Path) -> PathBuf {
    crate::accounts::selection::history_root("antigravity", || home.join(".gemini").join("antigravity"))
}

/// Conversation data root, 1.5.9 layout: `~/.gemini/antigravity-cli/`. After
/// the native migration the CLI settings directory also holds the session
/// stores (`conversation_summaries.db` with the `conversation_id` column
/// set, `conversations/`, `brain/`), while the legacy root stays behind —
/// empty on the evidence machine, with a `~/.gemini/config/.migrated`
/// marker. Read-only like [`data_root`]; both roots are scanned and
/// deduplicated by session id (see [`history`]).
pub(crate) fn cli_data_root(home: &Path) -> PathBuf {
    gemini_root(home).join("antigravity-cli")
}

const REMOTE_NATIVE_DOCUMENTS: &[super::RemoteNativeDocument] = &[
    super::RemoteNativeDocument {
        role: "settings",
        relative: ".gemini/antigravity-cli/settings.json",
        format: "json",
        scope: "global",
    },
    super::RemoteNativeDocument {
        role: "hooks",
        relative: ".gemini/config/hooks.json",
        format: "json",
        scope: "global",
    },
    super::RemoteNativeDocument {
        role: "mcp",
        relative: ".agents/mcp_config.json",
        format: "json",
        scope: "project",
    },
    super::RemoteNativeDocument {
        role: "hooks",
        relative: ".agents/hooks.json",
        format: "json",
        scope: "project",
    },
];

pub struct Antigravity;

mod accounts;

impl CliAdapter for Antigravity {
    fn accounts(&self) -> Option<&dyn super::accounts::AccountAdapter> {
        Some(self)
    }
    fn login_args(&self) -> Option<Vec<String>> {
        Some(vec!["login".into()])
    }
    fn login_hint(&self) -> &'static str {
        "运行 agy login 进行浏览器登录，凭据由原生 CLI 管理。"
    }

    fn remote_resource_layout(&self) -> super::RemoteResourceLayout {
        super::RemoteResourceLayout {
            mcp: Some(super::RemoteMcpLayout {
                relative: ".gemini/config/mcp_config.json",
                format: "json",
                table: "mcpServers",
                nested: false,
            }),
            skill_root: Some(".gemini/antigravity-cli/skills"),
            agent_root: Some(".gemini/config/agents"),
            agent_extension: Some("md"),
        }
    }
    fn remote_native_documents(&self) -> &'static [super::RemoteNativeDocument] {
        REMOTE_NATIVE_DOCUMENTS
    }
    fn parse_remote_mcp(&self, text: &str) -> Result<Value, String> {
        parse_remote_mcp_document(text)
    }
    fn render_remote_mcp(&self, text: &str, value: &Value) -> Result<Vec<u8>, String> {
        render_remote_mcp_document(text, value)
    }
    fn memory(&self) -> Option<&dyn super::memory::MemoryAdapter> {
        Some(self)
    }
    fn id(&self) -> &'static str {
        "antigravity"
    }
    fn name(&self) -> &'static str {
        "Antigravity"
    }
    fn command(&self) -> &'static str {
        "agy"
    }
    /// Antigravity CLI 1.5 introduced the native ACP stdio server.
    fn acp(&self) -> super::AcpCapability {
        super::AcpCapability::unverified(
            "handshake",
            "已在 Linux SSH 主机通过 agy 1.5.20 完成 ACP 握手并创建会话；真实对话待验证",
            super::AcpEntry {
                executable: self.command(),
                args: &["acp"],
                origin: super::AcpOrigin::Native,
                dependency: None,
                environment: super::AcpEnvironmentPolicy::NONE,
                version_range: Some(("1.5.0", "2.0.0")),
                version_range_reason: "Antigravity CLI 从 1.5 起提供原生 ACP，兼容范围为 1.5 及后续 1.x，请检查当前 CLI 版本",
                capabilities: super::AcpCapabilities { session: true, authorization: true, cancel: true, resume: true },
                rejects_system_program: false,
                yolo: Some(super::AcpYolo::Args { args: &["--dangerously-skip-permissions"] }),
            },
        )
    }

    fn native_quota(&self) -> Option<&dyn super::official::NativeQuotaAdapter> {
        Some(self)
    }

    fn acp_accepts_agent(&self) -> bool {
        true
    }

    fn acp_accepts_session_options(&self) -> bool {
        true
    }

    fn acp_launch_args(&self, ctx: &super::AcpLaunchContext) -> Vec<String> {
        acp::launch_args(ctx)
    }

    fn acp_augment_capabilities(
        &self,
        init_result: &Value,
        descriptor: &mut crate::acp::AcpAgentDescriptor,
        env: &mut crate::acp::protocol::EnvironmentSupport,
    ) {
        acp::augment_capabilities(init_result, descriptor, env);
    }

    fn acp_user_question(&self, tool: &Value) -> bool {
        acp::is_user_question(tool)
    }

    fn acp_normalize_tool_call(&self, update: &Value) -> Option<super::AcpAdapterProjection> {
        acp::normalize_tool_call(update)
    }

    fn acp_normalize_notification(&self, method: &str, params: &Value) -> Option<super::AcpAdapterProjection> {
        acp::normalize_notification(method, params)
    }

    fn acp_extract_usage_meta(&self, update: &Value) -> Option<crate::acp::AcpUsageMeta> {
        acp::extract_usage_meta(update)
    }

    fn npm_package(&self) -> &'static str {
        ""
    }
    fn latest_version_url(&self) -> Option<String> {
        let os = if cfg!(windows) { "windows" } else if cfg!(target_os = "macos") { "darwin" } else { "linux" };
        let arch = if cfg!(target_arch = "aarch64") { "arm64" } else if cfg!(target_arch = "x86_64") { "amd64" } else { return None };
        let libc = if cfg!(all(target_os = "linux", target_env = "musl")) { "_musl" } else { "" };
        Some(format!("https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/{os}_{arch}{libc}.json"))
    }
    /// 1.3.1 verified locally; identity only accepts the documented command
    /// name with a self-named or bare semver response.
    fn version_identity(&self, basename: &str, output: &str) -> bool {
        (basename == "agy" || basename.starts_with("agy-"))
            && (output.contains("agy")
                || output.contains("antigravity")
                || semver::Version::parse(output.trim().trim_start_matches('v')).is_ok())
    }
    /// The official install.ps1 ships a standalone binary into
    /// `%LOCALAPPDATA%\agy\bin` (Windows) even when PATH registration is lost.
    fn native_binary_directories(&self, _home: &Path) -> Vec<PathBuf> {
        dirs::data_local_dir()
            .map(|root| root.join("agy").join("bin"))
            .into_iter()
            .collect()
    }
    fn native_files(
        &self,
        scope: Scope,
        home: &Path,
        project: Option<&Path>,
        known: bool,
    ) -> Vec<NativeFile> {
        match scope {
            Scope::Global => vec![
                file(
                    "settings",
                    gemini_root(home)
                        .join("antigravity-cli")
                        .join("settings.json"),
                    FileKind::Json,
                    known,
                    Some("Antigravity CLI（agy）设置（纯 JSON）；keyring 登录态不接管，headless 密钥经 GEMINI_API_KEY 注入"),
                    false,
                ),
                // Standalone global hooks (1.5.9 evidence): a native file the
                // loader reads alongside the plugin roots; editing goes through
                // the registered-file editor with the adapter schema check.
                file(
                    "hooks",
                    gemini_root(home).join("config").join("hooks.json"),
                    FileKind::Json,
                    known,
                    Some("独立全局 Hooks（~/.gemini/config/hooks.json，非插件）；命名 hook/事件/command 处理器契约按 1.5.9 实证校验后写入"),
                    false,
                ),
            ],
            Scope::Project => {
                // Runtime project MCP scope (1.5.9 evidence): sessions load
                // `<workspace>/.agents/mcp_config.json`, but `agy mcp`
                // subcommands manage only the user-level global file. Cliora
                // edits this file directly through the registered-file path,
                // which the shared transaction service protects.
                let Some(project) = project else {
                    return Vec::new();
                };
                vec![
                    file(
                        "mcp",
                        project.join(".agents").join("mcp_config.json"),
                        FileKind::Json,
                        known,
                        Some("项目级 MCP 运行时作用域（.agents/mcp_config.json）；agy mcp 子命令不管理此文件，仅在会话内加载"),
                        false,
                    ),
                    // Standalone project hooks (1.5.9 evidence:
                    // `<workspace>/.agents/hooks.json`).
                    file(
                        "hooks",
                        project.join(".agents").join("hooks.json"),
                        FileKind::Json,
                        known,
                        Some("独立项目 Hooks（.agents/hooks.json，非插件）；命名 hook/事件/command 处理器契约按 1.5.9 实证校验后写入"),
                        false,
                    ),
                ]
            }
        }
    }
    fn interface_formats(&self) -> &'static [&'static str] {
        &[]
    }
    fn file_kind(&self, role: &str) -> Result<FileKind, String> {
        if role == "settings" || role == "mcp" || role == "hooks" {
            Ok(FileKind::Json)
        } else {
            Err("Antigravity 不支持此原生文件角色".into())
        }
    }
    /// The standalone hooks documents are validated against the 1.5.9 named
    /// hooks contract before any write (see [`hooks`]); settings and the
    /// project MCP file carry no adapter-level document restriction beyond
    /// being JSON.
    fn validate_draft(&self, role: &str, parsed: &Value) -> Result<(), String> {
        if role == "hooks" {
            hooks::validate_document(parsed)
        } else {
            Ok(())
        }
    }
    fn supports_mcp(&self) -> bool {
        true
    }
    fn mcp_location(
        &self,
        scope: Scope,
        home: &Path,
        project: Option<&Path>,
    ) -> Option<McpLocation> {
        let path = match scope {
            Scope::Global => gemini_root(home).join("config").join("mcp_config.json"),
            Scope::Project => project?.join(".agents").join("mcp_config.json"),
        };
        Some(McpLocation {
            path,
            kind: FileKind::Json,
            root: "mcpServers",
            child: None,
        })
    }
    /// The verified entry shape differs between the 1.3.x and 1.5.9 install
    /// lines (per-entry `disabled` flag, legacy-key canonicalization), so the
    /// MCP contract follows the probed version.
    fn mcp_requires_version(&self) -> bool {
        true
    }
    fn mcp_location_for_version(
        &self,
        scope: Scope,
        home: &Path,
        project: Option<&Path>,
        version: Option<&str>,
    ) -> Option<McpLocation> {
        if let Some(text) = version {
            let parsed = semver::Version::parse(text.trim().trim_start_matches('v')).ok()?;
            if parsed.major != 1 {
                // Only the 1.3.x and 1.5.9 shapes are evidenced; a newer
                // major's contract stays unconfirmed instead of guessed.
                return None;
            }
        }
        self.mcp_location(scope, home, project)
    }
    fn mcp_entry_view(&self, entry: &Value) -> Value {
        // Remote entries spell the URL `serverUrl` (legacy entries keep their
        // own `url`/`httpUrl` key); surface the address through the shared
        // `url` view key without rewriting the native document. The current
        // key wins when a hand-edited entry carries both spellings.
        let Some(object) = entry.as_object() else {
            return entry.clone();
        };
        let mirror = ["serverUrl", "url", "httpUrl"]
            .into_iter()
            .find_map(|key| object.get(key).and_then(Value::as_str));
        if let Some(url) = mirror {
            if object.get("url").and_then(Value::as_str) != Some(url) {
                let mut view = object.clone();
                view.insert("url".into(), json!(url));
                return Value::Object(view);
            }
        }
        entry.clone()
    }
    fn mcp_document(
        &self,
        definition: &McpDefinition,
        enabled: bool,
        existing: Option<&Value>,
    ) -> Result<Option<Value>, String> {
        // Without a probed install line the long-standing 1.3.x shape stays:
        // no per-entry enabled flag is guessed onto the document.
        mcp_document_for_shape(definition, enabled, existing, false)
    }
    fn mcp_document_for_version(
        &self,
        definition: &McpDefinition,
        enabled: bool,
        existing: Option<&Value>,
        _location: &McpLocation,
        version: Option<&str>,
    ) -> Result<Option<Value>, String> {
        mcp_document_for_shape(definition, enabled, existing, per_entry_disabled(version)?)
    }
    fn mcp_disabled_description(&self) -> Option<&'static str> {
        Some("停用会移除原生条目，Cliora 中的定义仍保留")
    }
    fn mcp_disabled_description_for_version(&self, version: Option<&str>) -> Option<&'static str> {
        if per_entry_disabled(version).unwrap_or(false) {
            Some("停用会写入 disabled:true 并保留原生条目；启用时移除该键")
        } else {
            self.mcp_disabled_description()
        }
    }
    fn mcp_supports_cwd(&self) -> bool {
        true
    }
    fn supports_skills(&self) -> bool {
        true
    }
    fn skill_root(
        &self,
        scope: Scope,
        home: &Path,
        project: Option<&Path>,
    ) -> Option<PathBuf> {
        Some(match scope {
            Scope::Global => gemini_root(home)
                .join("antigravity-cli")
                .join("skills"),
            Scope::Project => project?.join(".agents").join("skills"),
        })
    }
    // A skill is `<dir>/SKILL.md` on every verified install line; a directory
    // without the file is not an enableable skill for agy (1.5.9 /skills and
    // plugin validate both require the manifest).
    fn skill_requires_manifest(&self) -> bool {
        true
    }
    /// Additional read-only discovery roots of the product `/skills` panel:
    /// the Shared `~/.gemini/skills`, the config root
    /// `~/.gemini/config/skills` (labeled `From ~/.gemini/config` natively)
    /// and the builtin tree. Only the brand roots above stay writable.
    fn skill_observations(
        &self,
        scope: Scope,
        home: &Path,
        _project: Option<&Path>,
    ) -> Vec<SkillObservation> {
        if scope != Scope::Global {
            return Vec::new();
        }
        let root = gemini_root(home);
        vec![
            SkillObservation {
                root: root.join("skills"),
                detail: "Shared 目录（~/.gemini/skills）",
            },
            SkillObservation {
                root: root.join("config").join("skills"),
                detail: "config 目录（~/.gemini/config/skills）",
            },
            SkillObservation {
                root: root
                    .join("antigravity-cli")
                    .join("builtin")
                    .join("skills"),
                detail: "内置 Skill（builtin/skills）",
            },
        ]
    }
    /// Explicit declaration source `.agents/skills.json` (1.5.9 evidence):
    /// non-standard workspace directories, resolved by the adapter with the
    /// native containment and name-filter rules (see [`skills`]). Read-only
    /// discovery rows; the writable roots are unchanged.
    fn skill_declarations(
        &self,
        scope: Scope,
        _home: &Path,
        project: Option<&Path>,
    ) -> Vec<SkillDeclaration> {
        if scope != Scope::Project {
            return Vec::new();
        }
        project.map(skills::declared_sources).unwrap_or_default()
    }
    // Same-name skills across the discovery roots: the native precedence is
    // the CLI's own and was not observed, so every copy is marked instead of
    // guessing a winner.
    fn skill_marks_duplicate_names(&self) -> bool {
        true
    }
    // Verified 1.5.9 frontmatter contract: `name` (matching the directory)
    // and `description` are required before agy loads a skill, so enabling a
    // contract-breaking package would claim a load that never happens.
    fn skill_enable_requires_contract(&self) -> Option<&'static str> {
        Some("此 Skill 的 SKILL.md 不符合 agy frontmatter 契约（name 需与目录一致且为规范形式、description 必填），agy 不会加载它；请先修正后再启用。问题：")
    }
    /// Remote POSIX inventory mirrors the local global discovery: the
    /// writable brand root plus the Shared/config/builtin read-only trees
    /// (Linux layout verified by the 1.5.9 evidence run). Project
    /// `skills.json` declarations are workspace-relative and stay local.
    fn remote_skill_directories(&self) -> Vec<super::RemoteSkillDirectory> {
        vec![
            super::RemoteSkillDirectory {
                relative: ".gemini/antigravity-cli/skills",
                read_only: false,
                detail: "远程主机目录",
            },
            super::RemoteSkillDirectory {
                relative: ".gemini/skills",
                read_only: true,
                detail: "Shared 目录",
            },
            super::RemoteSkillDirectory {
                relative: ".gemini/config/skills",
                read_only: true,
                detail: "config 目录",
            },
            super::RemoteSkillDirectory {
                relative: ".gemini/antigravity-cli/builtin/skills",
                read_only: true,
                detail: "内置 Skill",
            },
        ]
    }
    /// The only documented headless credential channel is `GEMINI_API_KEY`
    /// (with `modelProvider: "gemini"`); a custom name would promise a
    /// variable the CLI ignores.
    fn auth_env_name(
        &self,
        connection: &crate::native::profile::Connection,
    ) -> Option<String> {
        if connection.auth_env_var.as_deref() == Some("GEMINI_API_KEY")
            || connection.secret_ref.is_some()
        {
            return Some("GEMINI_API_KEY".into());
        }
        None
    }
    fn connection_secret_via_launch_env(&self) -> bool {
        // settings.json never carries the key; the shared launch service
        // injects the headless GEMINI_API_KEY at spawn time.
        true
    }
    fn connection_policy(&self, _scope: Scope) -> crate::native::adapter::ConnectionPolicy {
        crate::native::adapter::ConnectionPolicy {
            api_key: crate::native::adapter::api_key_unsupported(
                "Antigravity 不向 settings.json 写入密钥；headless GEMINI_API_KEY 只在启动时注入，Cliora 暂不接管",
            ),
            provider_address: crate::native::adapter::address_unsupported(
                "Antigravity 连接编辑面暂不交付：settings.json 以原生 JSON 编辑",
            ),
            projection: "single_connection",
        }
    }
    fn connection_documents(
        &self,
        _connection: &crate::native::profile::Connection,
        _scope: Scope,
    ) -> Result<std::collections::BTreeMap<String, Value>, String> {
        Err("Antigravity 连接编辑面暂不交付：settings.json 以原生 JSON 编辑，headless 密钥仅经 GEMINI_API_KEY 注入".into())
    }
    fn write_connection_secret(
        &self,
        profile: &crate::native::profile::RegisteredProfile,
        _scope: Scope,
        _credentials: &dyn crate::credentials::CredentialStore,
        _secrets: &mut crate::native::apply::NativeSecrets,
    ) -> Result<(), String> {
        if profile.connection.is_none()
            && profile.native_credentials.is_empty()
            && matches!(
                profile.authentication,
                crate::native::profile::ProfileAuthentication::Native
            )
        {
            // A settings-only application still traverses the shared secret
            // plan; there is no credential mutation for an agy settings draft.
            return Ok(());
        }
        Err("Antigravity 不向 settings.json 写入密钥；headless GEMINI_API_KEY 只在启动时注入".into())
    }
    fn has_native_secret(&self, _role: &str, _root: &Value) -> bool {
        false
    }
    fn configuration(&self) -> Option<&dyn super::configuration::ConfigurationAdapter> {
        // Typed settings port (see [`configuration`]): only the two persisted
        // keys verified on the 1.5.9 evidence machine are mapped; everything
        // else stays raw JSON with unknown-field preservation.
        Some(self)
    }
    /// 1.5.9 verified settings keys: `model` is the display-name string the
    /// native `/model` panel persists; no other inspection field is verified.
    fn inspect_values(
        &self,
        settings: &Value,
        _local_settings: &Value,
        _models: &Value,
    ) -> InspectionFields {
        InspectionFields {
            model: crate::native::intake::string_at(settings, &["model"]).map(str::to_owned),
            ..InspectionFields::default()
        }
    }
    /// The per-project model preference is the verified channel for the
    /// session-only `--model <id-or-name>` flag (`agy --help`, 1.5.9).
    fn supports_project_model_override(&self) -> bool {
        true
    }
    /// `--model` was verified on the 1.5 line only; older and unverified
    /// installs neither publish the field nor receive the flag.
    fn project_model_override_range(&self) -> Option<(&'static str, &'static str)> {
        Some(("1.5", "2.0"))
    }
    fn project_model_args(&self, model: Option<&str>) -> Result<Vec<String>, String> {
        let Some(model) = model else {
            return Ok(Vec::new());
        };
        let trimmed = model.trim();
        if trimmed.is_empty() {
            return Err("请输入 Antigravity 启动模型（--model 的模型 ID 或名称）".into());
        }
        if trimmed.chars().count() > 200 || trimmed.chars().any(char::is_control) {
            return Err("Antigravity 启动模型名称无效；未执行启动".into());
        }
        Ok(vec!["--model".into(), trimmed.to_owned()])
    }
    /// Verified session-only flags of the 1.5.9 `--help`: execution mode and
    /// reasoning effort. No native default was evidenced for either flag, so
    /// leaving a selector unset passes no argument.
    fn launch_session_option_specs(&self) -> Vec<super::LaunchSessionOption> {
        vec![
            super::LaunchSessionOption {
                id: "mode",
                label: "执行模式",
                label_en: Some("Execution mode"),
                choices: configuration::MODE_VALUES,
                default: None,
            },
            super::LaunchSessionOption {
                id: "effort",
                label: "推理强度",
                label_en: Some("Reasoning effort"),
                choices: configuration::EFFORT_VALUES,
                default: None,
            },
        ]
    }
    fn launch_session_options_range(&self) -> Option<(&'static str, &'static str)> {
        Some(("1.5", "2.0"))
    }
    fn launch_session_args(
        &self,
        version: Option<&str>,
        options: &std::collections::BTreeMap<String, String>,
    ) -> Result<Vec<String>, String> {
        if options.is_empty() {
            return Ok(Vec::new());
        }
        let published = self.launch_session_options(version);
        if published.is_empty() {
            return Err("Antigravity 会话参数仅在已核验的 1.5 安装可用；请升级 CLI".into());
        }
        // Adapter-owned mapping in the published order keeps the argument
        // list deterministic; the shared launch service already validated the
        // ids and choices, and this repeats it instead of forwarding unknowns.
        let mut args = Vec::new();
        for option in &published {
            let Some(value) = options.get(option.id) else {
                continue;
            };
            if value.is_empty() || !option.choices.contains(&value.as_str()) {
                return Err(format!("Antigravity 会话参数 {} 的取值无效：{value}", option.id));
            }
            match option.id {
                "mode" => args.extend(["--mode".into(), value.clone()]),
                "effort" => args.extend(["--effort".into(), value.clone()]),
                other => return Err(format!("Antigravity 未发布会话参数 {other}")),
            }
        }
        if let Some(unknown) = options.keys().find(|id| !published.iter().any(|option| option.id == id.as_str())) {
            return Err(format!("Antigravity 未发布会话参数 {unknown}"));
        }
        Ok(args)
    }
    fn launch_args(
        &self,
        session: Option<&str>,
        mode: LaunchMode,
    ) -> Result<Vec<String>, String> {
        let mut args = Vec::new();
        if let Some(id) = session {
            args.extend(["--conversation".into(), id.into()]);
        }
        if matches!(mode, LaunchMode::Yolo) {
            args.push("--dangerously-skip-permissions".into());
        }
        Ok(args)
    }
    /// agy reads prompts only from `-p/--print`, `-i/--prompt-interactive`
    /// or stdin; a positional argument exits with status 2 (verified on
    /// 1.5.27, `--prompt-interactive` present since 1.1.12). The attached
    /// `--flag=value` form keeps a prompt that starts with `-` from being
    /// read as another flag.
    fn initial_prompt_args(&self, prompt: &str) -> Vec<String> {
        vec![format!("--prompt-interactive={prompt}")]
    }
    fn agents(&self) -> Option<&dyn super::agents::AgentAdapter> {
        Some(self)
    }
    fn plugins(&self) -> Option<&dyn super::plugins::PluginAdapter> {
        Some(self)
    }
    /// Single-file port: the hierarchical AGENTS.md standard the CLI always
    /// reads on both scopes (see [`rules`]). This is also the long-term-rule
    /// distribution target through the shared service.
    fn rule_path(
        &self,
        scope: Scope,
        home: &Path,
        project: Option<&Path>,
    ) -> Option<PathBuf> {
        rules::rule_path(scope, home, project)
    }
    // The catalog port covers both scopes: the evidence-verified directory
    // rules exist per project (`.agents/rules/`) and globally
    // (`~/.gemini/config/rules/`), so the shared project-only default is
    // widened by declaration here instead of by the shared service.
    fn uses_rule_catalog(&self, _scope: Scope) -> bool {
        true
    }
    fn rule_file_specs(
        &self,
        scope: Scope,
        home: &Path,
        project: Option<&Path>,
    ) -> Result<Vec<RuleFileSpec>, String> {
        rules::list_specs(scope, home, project)
    }
    fn rule_kind_policy(&self, kind: &str) -> RuleKindPolicy {
        rules::kind_policy(kind)
    }
    fn rule_create_path_scoped(
        &self,
        scope: Scope,
        home: &Path,
        project: Option<&Path>,
        name: &str,
    ) -> Result<PathBuf, String> {
        rules::create_path(scope, home, project, name)
    }
    fn rule_relocate_scoped(
        &self,
        scope: Scope,
        home: &Path,
        project: Option<&Path>,
        path: &Path,
        enabled: bool,
    ) -> Result<PathBuf, String> {
        rules::relocate(scope, home, project, path, enabled)
    }
    // Created rules carry the verified `always_on` trigger frontmatter so
    // agy actually loads them; the historical heading-only default would
    // produce a file whose load behavior is unverified.
    fn rule_create_template(&self, path: &Path, name: &str) -> String {
        rules::create_template(path, name)
    }
    fn rule_support(&self) -> RuleSupport {
        RuleSupport {
            global: true,
            project: true,
            global_reason: "",
            project_reason: "",
            catalog: true,
            catalog_global: true,
        }
    }
    /// Verified on 1.5.9 (`agy --help`: `--agent <name>`; the roster holds
    /// main agents only, see [`agents`]). The version-less form is the
    /// capability declaration used by the descriptor and remote launches.
    fn launch_agent_args(&self, agent: Option<&str>) -> Result<Vec<String>, String> {
        Ok(agent
            .map(|name| vec!["--agent".into(), name.into()])
            .unwrap_or_default())
    }
    fn agent_launch_range(&self) -> Option<(&'static str, &'static str)> {
        Some(("1.5", "2.0"))
    }
    /// The flag was verified on the 1.5.9 line only: the local 1.3.1 help has
    /// no `--agent`, so an identified older or unverified major refuses the
    /// selection instead of passing a flag the CLI may not know.
    fn launch_agent_args_for_version(
        &self,
        version: &str,
        agent: Option<&str>,
    ) -> Result<Vec<String>, String> {
        let parsed = semver::Version::parse(version.trim().trim_start_matches('v'))
            .map_err(|_| format!("无法识别的 agy 版本号「{version}」；未执行 Agent 选择"))?;
        if parsed.major != 1 || parsed.minor < 5 {
            return Err(format!(
                "agy {parsed} 的 --agent 启动参数尚未验证（1.5 起有实证）；未执行启动"
            ));
        }
        self.launch_agent_args(agent)
    }
    fn node_required_when_missing(&self) -> bool {
        // The official installer ships a standalone binary.
        false
    }
    fn history_sources(
        &self,
        home: &Path,
    ) -> Result<Vec<crate::history::HistorySource>, String> {
        history::sources(home)
    }
    fn parse_history(
        &self,
        source: &crate::history::HistorySource,
    ) -> Result<crate::history::ParsedSession, String> {
        history::parse(source)
    }
    fn history_sources_controlled(
        &self,
        home: &Path,
        cancelled: &dyn Fn() -> bool,
    ) -> Result<Vec<crate::history::HistorySource>, String> {
        history::sources_controlled(home, cancelled)
    }
    fn parse_history_controlled(
        &self,
        source: &crate::history::HistorySource,
        cancelled: &dyn Fn() -> bool,
    ) -> Result<crate::history::ParsedSession, String> {
        history::parse_controlled(source, cancelled)
    }
    fn remote_history_layout(&self) -> Option<super::RemoteHistoryLayout> {
        Some(super::RemoteHistoryLayout {
            relative: ".gemini/antigravity-cli", fallbacks: &[".gemini/antigravity"], pinned: &[], sessions: &["transcript_full.jsonl"], companion: None,
            order: super::RemoteHistoryOrder::MtimeDesc, catalogs: &[],
            sqlite: Some(super::RemoteHistorySqlite {
                index: "conversation_summaries.db",
                files: &["brain/{id}/.system_generated/logs/transcript_full.jsonl", "conversations/{id}.db"],
                file_tables: &["gen_metadata"],
                tables: &[
                    super::RemoteHistoryTable {
                        name: "conversation_summaries",
                        query: "WITH roots AS (SELECT conversation_id FROM conversation_summaries WHERE parent_conversation_id IS NULL OR trim(parent_conversation_id) = '' ORDER BY last_modified_time DESC LIMIT :limit) SELECT conversation_id,title,workspace_uris,status,parent_conversation_id,last_modified_time FROM conversation_summaries WHERE conversation_id IN roots OR parent_conversation_id IN roots",
                        required_columns: &["conversation_id", "workspace_uris", "last_modified_time", "parent_conversation_id"], id: Some("conversation_id"), link: None,
                    },
                    super::RemoteHistoryTable {
                        name: "conversation_summaries",
                        query: "WITH roots AS (SELECT id FROM conversation_summaries WHERE parent_conversation_id IS NULL OR trim(parent_conversation_id) = '' ORDER BY rowid DESC LIMIT :limit) SELECT id,title,workspace,status,parent_conversation_id FROM conversation_summaries WHERE id IN roots OR parent_conversation_id IN roots",
                        required_columns: &["id", "workspace", "parent_conversation_id"], id: Some("id"), link: None,
                    },
                ],
            }),
        })
    }
    fn history_supported(&self) -> bool {
        true
    }
    fn history_association(&self) -> Option<Facet> {
        Some(Facet {
            state: "available",
            reason: "直接 parent_conversation_id 子行挂到父会话（1.5.9 另含 conversation_parents 表链接）；用量库或记录缺失时该子节点不可读",
        })
    }
    fn history_resume_version_supported(&self, version: &str) -> bool {
        // [RE] storage evidence covers agy 1.2.x and the local 1.3.1; allow
        // ordinary movement inside major 1, nothing beyond.
        semver::Version::parse(version.trim().trim_start_matches('v'))
            .is_ok_and(|version| version.major == 1)
    }
    fn install_guidance(&self) -> (&'static str, &'static str) {
        (
            "https://antigravity.google/cli",
            "Windows：irm https://antigravity.google/cli/install.ps1 | iex，安装到 %LOCALAPPDATA%\\agy\\bin。macOS/Linux 使用 install.sh，安装到 ~/.local/bin。已安装后用 agy update；安装脚本发现已有二进制时不会覆盖。",
        )
    }
    fn recognizes_native_install_path(&self, path: &Path) -> bool {
        let name = path.file_name().and_then(|name| name.to_str()).unwrap_or("");
        let agy = name.eq_ignore_ascii_case("agy") || name.eq_ignore_ascii_case("agy.exe");
        agy && path.parent().is_some_and(|parent| parent.ends_with("agy/bin") || parent.ends_with(".local/bin"))
    }
    fn install_command(&self) -> Option<String> {
        self.native_install_command()
    }
    fn remote_extra_path_dirs(&self, os: super::RemoteOs) -> Vec<String> {
        match os {
            super::RemoteOs::Windows => vec!["$LOCALAPPDATA/agy/bin".into()],
            super::RemoteOs::MacOs => vec!["$HOME/Library/Application Support/agy/bin".into()],
            super::RemoteOs::Linux => vec!["$HOME/.local/share/agy/bin".into()],
        }
    }
    fn remote_native_install_command_for(&self, os: super::RemoteOs) -> Option<String> {
        Some(
            if os.is_windows() {
                "irm https://antigravity.google/cli/install.ps1 | iex"
            } else {
                "curl -fsSL https://antigravity.google/cli/install.sh | bash"
            }
            .into(),
        )
    }
    fn native_install_command(&self) -> Option<String> {
        self.remote_native_install_command_for(super::RemoteOs::current())
    }
    fn upgrade_command(&self, source: &str) -> Option<String> {
        (source == "native").then(|| "agy update".to_owned())
    }
    fn descriptor(&self) -> AdapterDescriptor {
        AdapterDescriptor {
            remote: self.remote_capabilities(),
            secret_mcp: self.secret_mcp_capability(),
            acp: self.acp(),
            id: self.id(),
            configuration: self
                .configuration()
                .map(|port| port.describe(Scope::Global)),
            name: self.name(),
            interface_formats: self.interface_formats(),
            project_model_override: self.supports_project_model_override(),
            yolo_available: true,
            launch_form: self.launch_form(),
            native_config: Facet {
                state: "available",
                reason: "已确认 CLI 身份，可编辑 ~/.gemini/antigravity-cli/settings.json（纯 JSON）；keyring 登录态不接管",
            },
            launch: Facet {
                state: "available",
                reason: "以所选工作目录在外部终端启动 agy；--dangerously-skip-permissions 提供免确认通道",
            },
            resume: Facet {
                state: "available",
                reason: "可用原生会话 ID 以 --conversation 在外部终端恢复；与 agy -c/--continue 同一契约",
            },
            resources: Facet {
                state: "available",
                reason: "MCP（~/.gemini/config/mcp_config.json mcpServers：stdio command/args/env/cwd 与远程 serverUrl+headers/oauth；1.5+ 按实测写逐条 disabled（停用保留条目），1.3.x 停用移除条目且旧版 url/httpUrl 条目只读；项目 .agents/mcp_config.json 为运行时作用域，agy mcp 子命令不管理）、Skills（可写根 antigravity-cli/skills 与项目 .agents/skills；只读发现 Shared ~/.gemini/skills、config 目录、builtin 与 skills.json 声明目录；SKILL.md frontmatter name/description 契约强制）、Agents（独立定义 <project>/.agents/agents/{name}/agent.md 与 ~/.gemini/config/agents/{name}/agent.md；mainAgent/subagent 决定 --agent 启动名单；插件 Agent 随插件只读管理）、Plugins（~/.gemini/config/plugins/ 目录 + config.json plugins.<目录>.enabled 分类账；安装/卸载走原生命令，启停写分类账（重装后保留用户选择）；详情列出 Skills/Agents/规则/MCP/Hooks 五类资源；内置插件只读，1.5 以下安装线拒绝写入）与 Rules（纯 Markdown：单文件端口管理全局 ~/.gemini/config/AGENTS.md 与项目 <project>/AGENTS.md；目录端口覆盖全局 ~/.gemini/config/rules/ 与项目 .agents/rules/ 触发式 .md 规则及全部层级 AGENTS.md/GEMINI.md，目录规则可删除/启停，层级文件只编辑；插件规则随插件详情只读）与 Hooks（独立全局 ~/.gemini/config/hooks.json 与项目 .agents/hooks.json 为原生文件角色，插件根 hooks.json 经插件详情受控编辑；写入前按 1.5.9 实证命名 hook/事件/command 处理器契约校验，禁用插件的 Hook 不视为全局生效）由原生路径提供",
            },
            history: Facet {
                state: "available",
                reason: "只读双根索引 conversation_summaries.db（1.3 ~/.gemini/antigravity 与 1.5.9 ~/.gemini/antigravity-cli，按会话 ID 去重）与 brain/<id>/transcript_full.jsonl；用量来自 conversations/<id>.db gen_metadata protobuf，1.5.9 缺用量库时以转录行计数降级补充（字段不符时按行跳过并降级 partial，不猜测）",
            },
            login: Some(super::LoginCapability { hint: self.login_hint() }),
            management: ManagementCapabilities {
                accounts: true,
                mcp: true,
                skills: true,
                agents: true,
                plugins: self
                    .plugins()
                    .is_some_and(|adapter| !adapter.capability().actions.is_empty()),
                project_plugins: self.plugins().is_some_and(|adapter| adapter.capability().project),
                rules: self.rule_support(),
                memory: self.published_memory(),
                // No editable native memory store exists on any verified
                // line (1.3.1 verdict confirmed by the 1.5.9 evidence run);
                // the recorded reason reaches the shared UI instead of a
                // hidden memory tab.
                memory_reason: memory::UNVERIFIED_REASON,
            },
        }
    }
}

/// Whether the probed install line writes the 1.5.9 per-entry `disabled`
/// contract (verified on 1.5.9: `agy mcp add` stamps `disabled:false`,
/// `disable` keeps the entry with `disabled:true`, `enable` removes the key).
/// 1.3.x has no per-entry flag. An absent version keeps the 1.3.x shape —
/// the long-standing Cliora behavior — while an unverified major refuses
/// writes instead of guessing.
fn per_entry_disabled(version: Option<&str>) -> Result<bool, String> {
    let Some(text) = version else {
        return Ok(false);
    };
    let parsed = semver::Version::parse(text.trim().trim_start_matches('v'))
        .map_err(|_| format!("无法识别的 agy 版本号「{text}」；未执行 MCP 写入"))?;
    if parsed.major != 1 {
        return Err(format!("agy {parsed} 的 MCP 键契约尚未验证；未执行写入"));
    }
    Ok(parsed.minor >= 5)
}

/// Native entry document for one shape line. `per_entry_flag` is the 1.5.9
/// contract above; without it the 1.3.x shape applies (disabling removes the
/// entry, legacy `url`/`httpUrl` entries stay read-only).
fn mcp_document_for_shape(
    definition: &McpDefinition,
    enabled: bool,
    existing: Option<&Value>,
    per_entry_flag: bool,
) -> Result<Option<Value>, String> {
    // 1.3.x: no documented per-entry enabled flag — disabling removes the
    // native entry while the Cliora definition stays for re-enabling.
    if !enabled && !per_entry_flag {
        return Ok(None);
    }
    let legacy = existing
        .and_then(Value::as_object)
        .is_some_and(|map| map.get("url").is_some() || map.get("httpUrl").is_some());
    if legacy && !per_entry_flag {
        return Err(
            "该条目仍是旧版 url/httpUrl 拼写（现行键为 serverUrl）；为避免误写，此条目只读保留，请先在原生文件中确认或改名"
                .into(),
        );
    }
    let mut map = match definition.transport {
        McpTransport::Stdio => {
            // stdio shape: command/args/env/cwd (+ other native keys the CLI
            // owns). Remote keys never survive a stdio entry.
            let mut map = mcp::stdio_doc_with_env(definition, existing, "env");
            map.remove("serverUrl");
            map.remove("httpUrl");
            mcp::apply_cwd(&mut map, definition);
            map
        }
        McpTransport::Sse => {
            return Err("Antigravity 没有已确认的旧版 HTTP+SSE 映射，未改写为 Streamable HTTP".into());
        }
        McpTransport::Http => {
            // Remote shape: serverUrl + headers; the oauth/trust fields of an
            // existing entry stay untouched, and sensitive existing headers
            // keep their protected values through the shared builder. Legacy
            // `url`/`httpUrl` spellings canonicalize back to the native
            // writer's `serverUrl` on 1.5.9 — never both keys on one entry.
            let mut map = mcp::http_doc(definition, existing, "headers");
            map.remove("url");
            map.remove("httpUrl");
            map.insert("serverUrl".into(), json!(definition.url));
            map
        }
    };
    if per_entry_flag {
        // 1.5.9 native writer semantics: `mcp add` stamps an explicit
        // `disabled:false`, disable flips the flag in place with the entry
        // kept, and enable removes the key entirely (implicit enabled).
        let was_disabled = existing
            .and_then(Value::as_object)
            .and_then(|map| map.get("disabled"))
            == Some(&Value::Bool(true));
        if !enabled {
            map.insert("disabled".into(), json!(true));
        } else if was_disabled {
            map.remove("disabled");
        } else {
            map.insert("disabled".into(), json!(false));
        }
    }
    Ok(Some(Value::Object(map)))
}

fn valid_remote_mcp_name(value: &str) -> bool {
    !value.trim().is_empty() && value.len() <= 160 && !value.chars().any(char::is_control)
}

fn parse_remote_mcp_document(text: &str) -> Result<Value, String> {
    if text.trim().is_empty() {
        return Ok(json!({ "entries": [], "definitions": [] }));
    }
    let document: Value =
        serde_json::from_str(text).map_err(|e| format!("远程 MCP JSON 无效：{e}"))?;
    let entries: Vec<Value> = document
        .get("mcpServers")
        .and_then(Value::as_object)
        .into_iter()
        .flatten()
        .map(|(name, server)| {
            let url = ["serverUrl", "url", "httpUrl"]
                .into_iter()
                .find_map(|key| server.get(key).and_then(Value::as_str))
                .unwrap_or_default();
            let transport = if url.is_empty() { "stdio" } else { "http" };
            let enabled = if server.get("disabled").and_then(Value::as_bool) == Some(true) {
                false
            } else {
                server
                    .get("enabled")
                    .and_then(Value::as_bool)
                    .unwrap_or(true)
            };
            json!({
                "name": name,
                "transport": transport,
                "cwd": server.get("cwd").and_then(Value::as_str).unwrap_or_default(),
                "command": server.get("command").and_then(Value::as_str).unwrap_or_default(),
                "args": server.get("args").cloned().unwrap_or_else(|| json!([])),
                "url": url,
                "env": server.get("env").cloned().unwrap_or_else(|| json!({})),
                "headers": server.get("headers").cloned().unwrap_or_else(|| json!({})),
                "inLibrary": false,
                "enabled": enabled,
                "protectedValues": false
            })
        })
        .collect();
    Ok(json!({ "entries": entries, "definitions": [] }))
}

fn render_remote_mcp_document(text: &str, value: &Value) -> Result<Vec<u8>, String> {
    let mut document = if text.trim().is_empty() {
        json!({})
    } else {
        serde_json::from_str::<Value>(text)
            .map_err(|error| format!("远程配置不是 JSON 对象：{error}"))?
    };
    let on_disk = document.get("mcpServers").cloned();
    let entries = value
        .get("entries")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut servers = serde_json::Map::new();
    for item in entries {
        let Some(name) = item
            .get("name")
            .and_then(Value::as_str)
            .filter(|name| valid_remote_mcp_name(name))
        else {
            continue;
        };
        let existing = on_disk
            .as_ref()
            .and_then(|map| map.get(name))
            .and_then(Value::as_object);
        let mut server = existing.cloned().unwrap_or_default();
        let transport = item
            .get("transport")
            .and_then(Value::as_str)
            .unwrap_or("stdio");
        if transport == "sse" {
            return Err(
                "Antigravity 没有已确认的旧版 HTTP+SSE 映射，未改写为 Streamable HTTP".into(),
            );
        }
        if transport == "http" {
            for key in ["command", "args", "env", "cwd", "url", "httpUrl"] {
                server.remove(key);
            }
            if let Some(url) = item.get("url").and_then(Value::as_str) {
                server.insert("serverUrl".into(), Value::String(url.into()));
            }
            match item.get("headers").and_then(Value::as_object) {
                Some(headers) if !headers.is_empty() => {
                    server.insert("headers".into(), Value::Object(headers.clone()));
                }
                _ => {
                    server.remove("headers");
                }
            }
        } else {
            for key in ["serverUrl", "url", "httpUrl", "headers"] {
                server.remove(key);
            }
            if let Some(command) = item.get("command").and_then(Value::as_str) {
                server.insert("command".into(), Value::String(command.into()));
            }
            match item.get("args").and_then(Value::as_array) {
                Some(args) if !args.is_empty() => {
                    server.insert("args".into(), Value::Array(args.clone()));
                }
                _ => {
                    server.remove("args");
                }
            }
            match item.get("env").and_then(Value::as_object) {
                Some(env) if !env.is_empty() => {
                    server.insert("env".into(), Value::Object(env.clone()));
                }
                _ => {
                    server.remove("env");
                }
            }
            match item
                .get("cwd")
                .and_then(Value::as_str)
                .filter(|cwd| !cwd.is_empty())
            {
                Some(cwd) => {
                    server.insert("cwd".into(), Value::String(cwd.into()));
                }
                None => {
                    server.remove("cwd");
                }
            }
        }
        server.remove("enabled");
        let enabled = item
            .get("enabled")
            .and_then(Value::as_bool)
            .unwrap_or(true);
        let was_disabled = existing
            .and_then(|map| map.get("disabled"))
            == Some(&Value::Bool(true));
        if !enabled {
            server.insert("disabled".into(), Value::Bool(true));
        } else if was_disabled {
            server.remove("disabled");
        }
        servers.insert(name.into(), Value::Object(server));
    }
    let object = document
        .as_object_mut()
        .ok_or_else(|| "远程配置不是 JSON 对象".to_owned())?;
    object.insert("mcpServers".into(), Value::Object(servers));
    serde_json::to_vec_pretty(&document).map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::native::adapter::Scope;

    const NATIVE_FIXTURE: &str =
        include_str!("../../../../tests/fixtures/native/antigravity-cli-1.3.json");

    // Sanitized 1.5.9 settings sample (verified keys: model display name +
    // trustedWorkspaces) pinned by the remote evidence run.
    const SETTINGS_159_FIXTURE: &str =
        include_str!("../../../../tests/fixtures/native/antigravity-cli-1.5.9.json");

    // Sanitized 1.5.9 sample pinned by the remote evidence run.

    #[test]
    fn native_files_map_the_documented_settings_and_binary_directory() {
        let home = Path::new("/home/example");
        let global = Antigravity.native_files(Scope::Global, home, None, true);
        assert_eq!(global.len(), 2);
        assert_eq!(global[0].role, "settings");
        assert_eq!(global[0].format, "json");
        assert!(
            global[0]
                .path
                .replace('\\', "/")
                .ends_with(".gemini/antigravity-cli/settings.json")
        );
        // Standalone global hooks are a declared native-file role (1.5.9
        // evidence: ~/.gemini/config/hooks.json), edited through the
        // registered-file path with the adapter schema check.
        assert_eq!(global[1].role, "hooks");
        assert_eq!(global[1].format, "json");
        assert!(global[1].writable);
        assert!(!global[1].sensitive);
        assert!(
            global[1]
                .path
                .replace('\\', "/")
                .ends_with(".gemini/config/hooks.json")
        );
        assert!(Antigravity.native_files(Scope::Project, home, None, true).is_empty());
        // The project runtime MCP scope is a native config file role: `agy mcp`
        // subcommands manage only the user-level global file (1.5.9 evidence).
        let project = Antigravity.native_files(Scope::Project, home, Some(Path::new("/work/p")), true);
        assert_eq!(project.len(), 2);
        assert_eq!(project[0].role, "mcp");
        assert_eq!(project[0].format, "json");
        assert!(project[0].writable);
        assert!(!project[0].sensitive);
        assert!(
            project[0]
                .path
                .replace('\\', "/")
                .ends_with("/work/p/.agents/mcp_config.json")
        );
        // Standalone project hooks: <workspace>/.agents/hooks.json.
        assert_eq!(project[1].role, "hooks");
        assert!(project[1].writable);
        assert!(
            project[1]
                .path
                .replace('\\', "/")
                .ends_with("/work/p/.agents/hooks.json")
        );
        assert_eq!(Antigravity.file_kind("settings").unwrap(), FileKind::Json);
        assert_eq!(Antigravity.file_kind("mcp").unwrap(), FileKind::Json);
        assert_eq!(Antigravity.file_kind("hooks").unwrap(), FileKind::Json);
        assert!(Antigravity.file_kind("config").is_err());
        // The hooks role validates the named-hooks contract before any write;
        // the other roles carry no adapter document restriction.
        assert!(Antigravity
            .validate_draft(
                "hooks",
                &serde_json::json!({"a": {"Stop": [{"type": "command", "command": "/bin/true"}]}})
            )
            .is_ok());
        assert!(Antigravity
            .validate_draft("hooks", &serde_json::json!({"a": {"SessionEnd": []}}))
            .is_err());
        assert!(Antigravity
            .validate_draft(
                "settings",
                &serde_json::json!({"anything": "unchanged"})
            )
            .is_ok());
        assert!(!Antigravity.node_required_when_missing());
        let install = Antigravity.install_command().unwrap();
        assert!(install.contains(if cfg!(windows) { "install.ps1" } else { "install.sh" }));
        assert_eq!(Antigravity.upgrade_command("native").as_deref(), Some("agy update"));
        assert!(Antigravity.upgrade_command("unknown").is_none());
        // Forward slashes exercise the directory rule on every host; backslashes are Windows separators.
        assert!(Antigravity.recognizes_native_install_path(Path::new("C:/Users/me/AppData/Local/agy/bin/agy.exe")));
        #[cfg(windows)]
        assert!(Antigravity.recognizes_native_install_path(Path::new(r"C:\Users\me\AppData\Local\agy\bin\agy.exe")));
        assert!(Antigravity.recognizes_native_install_path(Path::new("/home/example/.local/bin/agy")));
        assert!(!Antigravity.recognizes_native_install_path(Path::new("/home/example/.local/bin/other")));
        // The official installer's binary directory is probed even when PATH
        // registration is lost.
        for directory in Antigravity.native_binary_directories(home) {
            let text = directory.to_string_lossy().replace('\\', "/");
            assert!(text.ends_with("agy/bin"), "{text}");
        }
        // The sanitized settings sample parses as the declared plain JSON.
        let parsed = crate::native::format::parse(FileKind::Json, NATIVE_FIXTURE).unwrap();
        assert_eq!(parsed["modelProvider"], "gemini");
        assert!(Antigravity
            .inspect_values(&parsed, &Value::Null, &Value::Null)
            .provider
            .is_none());
        // 1.5.9 typed settings: only the verified display-name string maps to
        // the inspection model; the 1.3.x sample keeps a null model.
        let parsed_159 =
            crate::native::format::parse(FileKind::Json, SETTINGS_159_FIXTURE).unwrap();
        assert_eq!(
            Antigravity
                .inspect_values(&parsed_159, &Value::Null, &Value::Null)
                .model
                .as_deref(),
            Some("Gemini 4 Carbon (Medium)")
        );
        assert!(Antigravity
            .inspect_values(&parsed, &Value::Null, &Value::Null)
            .model
            .is_none());
        // The typed settings port is registered and describes exactly the two
        // verified keys; the project model preference carries --model.
        let port = Antigravity
            .configuration()
            .expect("typed settings port");
        assert_eq!(
            port.describe(Scope::Global)
                .fields
                .iter()
                .map(|field| field.id.as_str())
                .collect::<Vec<_>>(),
            vec!["model", "trustedWorkspaces"]
        );
        assert!(Antigravity.supports_project_model_override());
        assert_eq!(Antigravity.project_model_override_range(), Some(("1.5", "2.0")));
        assert_eq!(
            Antigravity
                .project_model_args_for_version(Some("1.5.9"), Some("Gemini 4 Carbon (Medium)"))
                .unwrap(),
            vec!["--model".to_string(), "Gemini 4 Carbon (Medium)".to_string()]
        );
        assert!(Antigravity
            .project_model_args_for_version(Some("1.3.1"), Some("Gemini 4 Carbon (Medium)"))
            .is_err());
        assert!(Antigravity
            .project_model_args_for_version(Some("1.3.1"), None)
            .unwrap()
            .is_empty());
        let options = Antigravity.launch_session_options(Some("1.5.9"));
        assert_eq!(
            options.iter().map(|option| option.id).collect::<Vec<_>>(),
            vec!["mode", "effort"]
        );
        assert_eq!(options[0].choices, ["accept-edits", "auto", "plan"]);
        assert_eq!(options[1].choices, ["low", "medium", "high", "xhigh", "max"]);
        assert!(Antigravity.launch_session_options(Some("1.3.1")).is_empty());
        assert!(Antigravity.launch_session_options(None).is_empty());
        let chosen = std::collections::BTreeMap::from([
            ("mode".to_string(), "plan".to_string()),
            ("effort".to_string(), "high".to_string()),
        ]);
        assert_eq!(
            Antigravity.launch_session_args(Some("1.5.9"), &chosen).unwrap(),
            vec!["--mode", "plan", "--effort", "high"]
        );
        assert!(Antigravity.launch_session_args(Some("1.3.1"), &chosen).is_err());
        assert!(Antigravity
            .launch_session_args(
                Some("1.5.9"),
                &std::collections::BTreeMap::from([("mode".to_string(), "bogus".to_string())]),
            )
            .is_err());
        assert!(Antigravity
            .launch_session_args(
                Some("1.5.9"),
                &std::collections::BTreeMap::from([("invented".to_string(), "plan".to_string())]),
            )
            .is_err());
        assert!(Antigravity.project_model_args(None).unwrap().is_empty());
        assert!(Antigravity.project_model_args(Some("  ")).is_err());
        assert!(Antigravity.project_model_args(Some("two\nlines")).is_err());
    }

    #[test]
    fn remote_mcp_round_trip_uses_server_url_and_disabled_flag_and_preserves_unknown_keys() {
        let empty = Antigravity.parse_remote_mcp("").unwrap();
        assert_eq!(empty["entries"].as_array().unwrap().len(), 0);

        let disk = r#"{
          "extraTop": true,
          "mcpServers": {
            "stdio-tool": {
              "command": "npx",
              "args": ["-y", "demo"],
              "env": { "TOKEN": "1" },
              "cwd": "/srv/app",
              "disabled": true,
              "trust": true
            },
            "http-tool": {
              "serverUrl": "https://example.test/mcp",
              "headers": { "X-Api": "abc" },
              "oauth": { "clientId": "cid" }
            },
            "legacy-http": {
              "httpUrl": "https://legacy.test/mcp"
            }
          }
        }"#;
        let mut parsed = Antigravity.parse_remote_mcp(disk).unwrap();
        let entries = parsed["entries"].as_array_mut().unwrap();
        let find = |items: &[Value], name: &str| {
            items
                .iter()
                .find(|item| item["name"] == name)
                .cloned()
                .unwrap()
        };
        let stdio = find(entries, "stdio-tool");
        assert_eq!(stdio["transport"], "stdio");
        assert_eq!(stdio["cwd"], "/srv/app");
        assert_eq!(stdio["enabled"], false);
        let http = find(entries, "http-tool");
        assert_eq!(http["transport"], "http");
        assert_eq!(http["url"], "https://example.test/mcp");
        assert_eq!(http["enabled"], true);
        let legacy = find(entries, "legacy-http");
        assert_eq!(legacy["transport"], "http");
        assert_eq!(legacy["url"], "https://legacy.test/mcp");

        // Re-enable stdio-tool and disable http-tool.
        for item in entries.iter_mut() {
            if item["name"] == "stdio-tool" {
                item["enabled"] = json!(true);
            }
            if item["name"] == "http-tool" {
                item["enabled"] = json!(false);
            }
        }
        let rendered = Antigravity.render_remote_mcp(disk, &parsed).unwrap();
        let out: Value = serde_json::from_slice(&rendered).unwrap();
        assert_eq!(out["extraTop"], true);
        assert_eq!(out["mcpServers"]["stdio-tool"]["cwd"], "/srv/app");
        assert_eq!(out["mcpServers"]["stdio-tool"]["trust"], true);
        assert!(out["mcpServers"]["stdio-tool"].get("disabled").is_none());
        assert!(out["mcpServers"]["stdio-tool"].get("enabled").is_none());
        assert_eq!(out["mcpServers"]["http-tool"]["serverUrl"], "https://example.test/mcp");
        assert!(out["mcpServers"]["http-tool"].get("url").is_none());
        assert_eq!(out["mcpServers"]["http-tool"]["disabled"], true);
        assert_eq!(out["mcpServers"]["http-tool"]["oauth"]["clientId"], "cid");
        assert_eq!(out["mcpServers"]["legacy-http"]["serverUrl"], "https://legacy.test/mcp");
        assert!(out["mcpServers"]["legacy-http"].get("httpUrl").is_none());

        let sse = json!({"entries": [{"name": "s", "transport": "sse", "url": "https://e.test/sse"}]});
        assert!(Antigravity.render_remote_mcp("{}", &sse).unwrap_err().contains("HTTP+SSE"));
    }
}
