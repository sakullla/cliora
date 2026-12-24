//! "Always allow" rules for an agent's own permission requests (ADR-9, R9).
//!
//! A rule belongs to one project and one agent (`tool_id`) and names a tool
//! kind; an `execute` rule also names a command prefix of at most two tokens.
//! The host derives a candidate from the request itself and matches it against
//! the stored rules before a card is shown. A request whose scope cannot be
//! read reliably (no command, shell operators, a shell wrapper it cannot see
//! through, an unknown kind, a user question) has no candidate and never
//! matches. Out-of-directory access is decided by `Session::authorize` and
//! never reaches these rules.
//!
//! Rules live in their own table without a sync trigger: they stay on this
//! machine and never enter the portable export or WebDAV sync.

use rusqlite::params;
use serde::Serialize;
use serde_json::Value;
use std::path::Path;

use crate::database::Database;

/// The kinds a rule may name. `other`, `think`, `switch_mode` and unknown kinds
/// carry no reliable scope.
pub const RULE_KINDS: &[&str] = &["execute", "read", "edit", "delete", "move", "search", "fetch"];
/// How many leading tokens an `execute` rule keeps.
const PREFIX_TOKENS: usize = 2;
/// The longest prefix token accepted; a longer one is not a command name.
const MAX_TOKEN_CHARS: usize = 256;
/// Characters that make a command line's scope unreadable from its prefix:
/// chaining, pipes, substitution, redirection and line breaks.
const SHELL_OPERATORS: &[char] = &['\n', '\r', ';', '&', '|', '`', '$', '>', '<', '(', ')'];
/// Characters a prefix token must not carry: quoting or escaping would let the
/// token mean something else than it reads.
const QUOTING: &[char] = &['"', '\'', '\\', '='];
/// Shells whose `-c` script is the actual command.
const SHELLS: &[&str] = &["sh", "bash", "zsh", "dash", "fish", "pwsh", "powershell", "cmd"];
const SHELL_SCRIPT_FLAGS: &[&str] = &["-c", "-lc", "-ic", "-command", "/c"];

/// What one request asks for, as far as a rule can match it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RequestScope {
    pub tool_kind: String,
    /// Every token of an `execute` request's command; none for other kinds.
    pub tokens: Option<Vec<String>>,
}

/// The rule a request could be allowed by from now on, shown in the card's
/// secondary menu. `label` is the command prefix or the kind.
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AcpRuleCandidate {
    pub tool_kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command_prefix: Option<String>,
    pub label: String,
}

/// One stored rule.
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AcpPermissionRule {
    pub id: String,
    pub project_key: String,
    pub tool_id: String,
    pub tool_kind: String,
    pub command_prefix: Option<String>,
    pub label: String,
    pub created_at: i64,
}

/// Why a request was allowed without asking: the rule that matched. Carried
/// on the `rule_allowed` notice so the timeline can show it.
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AcpRuleBasis {
    pub rule_id: String,
    pub tool_kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command_prefix: Option<String>,
    pub label: String,
}

impl From<&AcpPermissionRule> for AcpRuleBasis {
    fn from(rule: &AcpPermissionRule) -> Self {
        Self {
            rule_id: rule.id.clone(),
            tool_kind: rule.tool_kind.clone(),
            command_prefix: rule.command_prefix.clone(),
            label: rule.label.clone(),
        }
    }
}

/// The project a rule belongs to: the project id, or the normalized directory
/// of a conversation outside any project.
pub fn project_key(project_id: Option<&str>, directory: &Path) -> String {
    if let Some(id) = project_id.map(str::trim).filter(|id| !id.is_empty()) {
        return id.to_owned();
    }
    let dir = directory.to_string_lossy();
    if dir.trim().is_empty() {
        return String::new();
    }
    normalize_directory(&dir)
}

fn normalize_directory(value: &str) -> String {
    let value = value.strip_prefix("\\\\?\\").unwrap_or(value).replace('\\', "/");
    let trimmed = value.trim_end_matches('/');
    let value = if trimmed.is_empty() { value.as_str() } else { trimmed };
    if cfg!(windows) { value.to_lowercase() } else { value.to_owned() }
}

/// The scope of a request's tool call (`params.toolCall`), or none when it
/// cannot be read reliably. Prompt Secrets requests never produce a scope, so
/// a saved rule can never auto-approve or be offered for them.
pub fn scope(tool: &Value) -> Option<RequestScope> {
    if super::permission_profile::is_prompt_secret_request(tool) {
        return None;
    }
    let kind = tool.get("kind").and_then(Value::as_str)?;
    if !RULE_KINDS.contains(&kind) {
        return None;
    }
    if kind != "execute" {
        return Some(RequestScope { tool_kind: kind.to_owned(), tokens: None });
    }
    let tokens = command_tokens(tool.get("rawInput")?)?;
    Some(RequestScope { tool_kind: kind.to_owned(), tokens: Some(tokens) })
}

/// The candidate a scope offers. An `execute` scope keeps its first two
/// tokens; a token that quotes, escapes or assigns makes no candidate.
pub fn candidate(scope: &RequestScope) -> Option<AcpRuleCandidate> {
    match &scope.tokens {
        None => Some(AcpRuleCandidate { tool_kind: scope.tool_kind.clone(), command_prefix: None, label: scope.tool_kind.clone() }),
        Some(tokens) => {
            let prefix: Vec<&str> = tokens.iter().take(PREFIX_TOKENS).map(String::as_str).collect();
            if prefix.is_empty()
                || prefix.iter().any(|token| token.is_empty() || token.chars().count() > MAX_TOKEN_CHARS || token.contains(QUOTING))
            {
                return None;
            }
            let prefix = prefix.join(" ");
            Some(AcpRuleCandidate { tool_kind: scope.tool_kind.clone(), command_prefix: Some(prefix.clone()), label: prefix })
        }
    }
}

/// Whether `rule` covers a request of `scope`. The kind must be the same; an
/// `execute` rule also needs the command to start with its prefix on token
/// boundaries (`git st` never matches `git status`).
pub fn covers(rule: &AcpPermissionRule, scope: &RequestScope) -> bool {
    if rule.tool_kind != scope.tool_kind || !RULE_KINDS.contains(&rule.tool_kind.as_str()) {
        return false;
    }
    match (&scope.tokens, rule.command_prefix.as_deref()) {
        (None, None) => scope.tool_kind != "execute",
        (Some(tokens), Some(prefix)) => {
            let prefix: Vec<&str> = prefix.split_whitespace().collect();
            !prefix.is_empty() && tokens.len() >= prefix.len() && prefix.iter().zip(tokens).all(|(want, got)| *want == got)
        }
        _ => false,
    }
}

/// Every token of the command a request's raw input names: a `command` or
/// `cmd` string (split on whitespace, refused when it chains, pipes,
/// substitutes or redirects) or an argv array (`command`, `cmd` or `argv`). A
/// shell wrapper (`bash -lc "<script>"`) is read through to its script; any
/// other shell invocation is unreadable.
fn command_tokens(raw: &Value) -> Option<Vec<String>> {
    let raw = match raw {
        // A bounded summary may arrive as JSON text.
        Value::String(text) => serde_json::from_str::<Value>(text).ok().filter(Value::is_object)?,
        Value::Object(_) => raw.clone(),
        _ => return None,
    };
    let field = ["command", "cmd", "argv"].iter().find_map(|name| raw.get(*name).filter(|value| !value.is_null()))?;
    match field {
        Value::String(script) => script_tokens(script),
        Value::Array(items) => {
            let argv: Vec<&str> = items.iter().map(Value::as_str).collect::<Option<_>>()?;
            argv_tokens(&argv)
        }
        _ => None,
    }
}

fn script_tokens(script: &str) -> Option<Vec<String>> {
    if script.contains(SHELL_OPERATORS) {
        return None;
    }
    let tokens: Vec<String> = script.split_whitespace().map(ToOwned::to_owned).collect();
    if tokens.is_empty() {
        return None;
    }
    // `bash -c script` as a single string hides the script behind quoting.
    if is_shell(&tokens[0]) {
        return None;
    }
    Some(tokens)
}

fn argv_tokens(argv: &[&str]) -> Option<Vec<String>> {
    let first = argv.first()?;
    if is_shell(first) {
        return match argv {
            [_, flag, script] if SHELL_SCRIPT_FLAGS.contains(&flag.to_ascii_lowercase().as_str()) => script_tokens(script),
            _ => None,
        };
    }
    // An argument with whitespace has no token boundary a prefix can name.
    if argv.iter().take(PREFIX_TOKENS).any(|token| token.is_empty() || token.chars().any(char::is_whitespace)) {
        return None;
    }
    Some(argv.iter().map(|token| (*token).to_owned()).collect())
}

fn is_shell(program: &str) -> bool {
    let name = program.rsplit(['/', '\\']).next().unwrap_or(program).to_ascii_lowercase();
    let name = name.strip_suffix(".exe").unwrap_or(&name);
    SHELLS.contains(&name)
}

fn row(row: &rusqlite::Row<'_>) -> rusqlite::Result<AcpPermissionRule> {
    Ok(AcpPermissionRule {
        id: row.get(0)?,
        project_key: row.get(1)?,
        tool_id: row.get(2)?,
        tool_kind: row.get(3)?,
        command_prefix: row.get(4)?,
        label: row.get(5)?,
        created_at: row.get(6)?,
    })
}

const COLUMNS: &str = "id, project_key, tool_id, tool_kind, command_prefix, label, created_at";

/// Every stored rule, grouped by project and agent, oldest first.
pub fn list(db: &Database) -> Result<Vec<AcpPermissionRule>, String> {
    db.with_connection(|conn| {
        let mut statement = conn
            .prepare(&format!("SELECT {COLUMNS} FROM acp_permission_rules ORDER BY project_key, tool_id, created_at, id"))
            .map_err(|error| error.to_string())?;
        let rules = statement.query_map([], row).map_err(|error| error.to_string())?;
        rules.collect::<Result<Vec<_>, _>>().map_err(|error| error.to_string())
    })
}

/// Save `candidate` for one project and agent. The same rule saved twice is
/// kept once and returned as it is.
pub fn insert(db: &Database, project_key: &str, tool_id: &str, candidate: &AcpRuleCandidate) -> Result<AcpPermissionRule, String> {
    if project_key.trim().is_empty() || tool_id.trim().is_empty() || !RULE_KINDS.contains(&candidate.tool_kind.as_str()) {
        return Err("无法保存此规则".into());
    }
    if (candidate.tool_kind == "execute") != candidate.command_prefix.is_some() {
        return Err("无法保存此规则".into());
    }
    db.with_connection(|conn| {
        let tx = conn.transaction().map_err(|error| error.to_string())?;
        let existing = {
            let mut statement = tx
                .prepare(&format!(
                    "SELECT {COLUMNS} FROM acp_permission_rules
                     WHERE project_key=?1 AND tool_id=?2 AND tool_kind=?3 AND command_prefix IS ?4"
                ))
                .map_err(|error| error.to_string())?;
            let mut rows = statement
                .query_map(params![project_key, tool_id, candidate.tool_kind, candidate.command_prefix], row)
                .map_err(|error| error.to_string())?;
            rows.next().transpose().map_err(|error| error.to_string())?
        };
        if let Some(rule) = existing {
            return Ok(rule);
        }
        let rule = AcpPermissionRule {
            id: uuid::Uuid::new_v4().to_string(),
            project_key: project_key.to_owned(),
            tool_id: tool_id.to_owned(),
            tool_kind: candidate.tool_kind.clone(),
            command_prefix: candidate.command_prefix.clone(),
            label: candidate.label.clone(),
            // Seconds since the epoch.
            created_at: i64::try_from(crate::prompts::timestamp()).unwrap_or(i64::MAX),
        };
        tx.execute(
            &format!("INSERT INTO acp_permission_rules ({COLUMNS}) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)"),
            params![rule.id, rule.project_key, rule.tool_id, rule.tool_kind, rule.command_prefix, rule.label, rule.created_at],
        )
        .map_err(|error| error.to_string())?;
        tx.commit().map_err(|error| error.to_string())?;
        Ok(rule)
    })
}

/// Remove one rule. Removing a rule that is already gone is not an error.
pub fn delete(db: &Database, id: &str) -> Result<(), String> {
    db.with_connection(|conn| {
        conn.execute("DELETE FROM acp_permission_rules WHERE id=?1", [id]).map(|_| ()).map_err(|error| error.to_string())
    })
}

/// The first stored rule of this project and agent that covers `scope`. Read
/// from the database on every request, so a deleted rule stops at once.
pub fn matching(db: &Database, project_key: &str, tool_id: &str, scope: &RequestScope) -> Result<Option<AcpPermissionRule>, String> {
    db.with_connection(|conn| {
        let mut statement = conn
            .prepare(&format!(
                "SELECT {COLUMNS} FROM acp_permission_rules
                 WHERE project_key=?1 AND tool_id=?2 AND tool_kind=?3 ORDER BY created_at, id"
            ))
            .map_err(|error| error.to_string())?;
        let rules = statement
            .query_map(params![project_key, tool_id, scope.tool_kind], row)
            .map_err(|error| error.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|error| error.to_string())?;
        Ok(rules.into_iter().find(|rule| covers(rule, scope)))
    })
}

/// The rule that allows a live request, read from the application database.
/// Any failure to read it answers no: the request is asked as usual.
pub(super) fn lookup(project_key: &str, tool_id: &str, scope: &RequestScope) -> Option<AcpPermissionRule> {
    if project_key.trim().is_empty() || tool_id.trim().is_empty() {
        return None;
    }
    let db = database(project_key)?;
    matching(&db, project_key, tool_id, scope).ok().flatten()
}

#[cfg(not(test))]
fn database(_project_key: &str) -> Option<std::sync::Arc<Database>> {
    crate::commands::app_database(super::APP.get()?)
}

/// Tests register a database per project key: they run in parallel, each in
/// its own temporary directory, so the keys never collide.
#[cfg(test)]
static TEST_DATABASES: std::sync::LazyLock<std::sync::Mutex<std::collections::HashMap<String, std::sync::Arc<Database>>>> =
    std::sync::LazyLock::new(Default::default);

#[cfg(test)]
fn database(project_key: &str) -> Option<std::sync::Arc<Database>> {
    TEST_DATABASES.lock().unwrap_or_else(|error| error.into_inner()).get(project_key).cloned()
}

#[cfg(test)]
pub(crate) fn set_test_database(project_key: &str, db: Option<std::sync::Arc<Database>>) {
    let mut databases = TEST_DATABASES.lock().unwrap_or_else(|error| error.into_inner());
    match db {
        Some(db) => { databases.insert(project_key.to_owned(), db); }
        None => { databases.remove(project_key); }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn execute(raw: Value) -> Value {
        json!({ "kind": "execute", "title": "run", "rawInput": raw })
    }

    fn database(dir: &Path) -> Database {
        Database::open(&dir.join("app.db")).unwrap()
    }

    #[test]
    fn execute_candidate_takes_two_tokens_from_command_cmd_or_argv() {
        let from_command = candidate(&scope(&execute(json!({ "command": "cargo test --all" }))).unwrap()).unwrap();
        assert_eq!(from_command.command_prefix.as_deref(), Some("cargo test"));
        assert_eq!(from_command.label, "cargo test");
        assert_eq!(from_command.tool_kind, "execute");
        let from_cmd = candidate(&scope(&execute(json!({ "cmd": "npm run build" }))).unwrap()).unwrap();
        assert_eq!(from_cmd.command_prefix.as_deref(), Some("npm run"));
        let from_argv = candidate(&scope(&execute(json!({ "argv": ["git", "status", "-s"] }))).unwrap()).unwrap();
        assert_eq!(from_argv.command_prefix.as_deref(), Some("git status"));
        let from_array = candidate(&scope(&execute(json!({ "command": ["ls"] }))).unwrap()).unwrap();
        assert_eq!(from_array.command_prefix.as_deref(), Some("ls"));
        // A shell wrapper is read through to its script.
        let wrapped = candidate(&scope(&execute(json!({ "command": ["bash", "-lc", "cargo build --release"] }))).unwrap()).unwrap();
        assert_eq!(wrapped.command_prefix.as_deref(), Some("cargo build"));
        // A bounded JSON summary is read the same way.
        let text = candidate(&scope(&execute(json!("{\"command\":\"pnpm test\"}"))).unwrap()).unwrap();
        assert_eq!(text.command_prefix.as_deref(), Some("pnpm test"));
    }

    #[test]
    fn unreadable_commands_have_no_candidate() {
        for raw in [
            json!({}),
            json!({ "command": "" }),
            json!({ "command": "   " }),
            json!({ "command": 42 }),
            json!({ "command": "cd src && rm -rf ." }),
            json!({ "command": "cat a | sh" }),
            json!({ "command": "echo $(whoami)" }),
            json!({ "command": "ls > out.txt" }),
            json!({ "command": "ls\nrm x" }),
            json!({ "command": "bash -c 'rm -rf /'" }),
            json!({ "command": ["bash", "script.sh"] }),
            json!({ "command": ["git", 1] }),
            json!({ "command": ["git commit", "-m"] }),
            json!({ "command": "FOO=1 cargo test" }),
            json!({ "command": "\"rm\" -rf" }),
            json!({ "description": "no command here" }),
        ] {
            let found = scope(&execute(raw.clone())).and_then(|scope| candidate(&scope));
            assert!(found.is_none(), "{raw} must not offer a rule");
        }
        assert!(scope(&json!({ "kind": "execute", "title": "run" })).is_none());
    }

    #[test]
    fn kinds_are_offered_only_for_reliable_categories() {
        for kind in ["read", "edit", "delete", "move", "search", "fetch"] {
            let found = candidate(&scope(&json!({ "kind": kind, "rawInput": { "path": "a" } })).unwrap()).unwrap();
            assert_eq!(found.tool_kind, kind);
            assert_eq!(found.command_prefix, None);
            assert_eq!(found.label, kind);
        }
        for kind in ["other", "think", "switch_mode", "unknown", ""] {
            assert!(scope(&json!({ "kind": kind })).is_none(), "{kind}");
        }
        assert!(scope(&json!({ "title": "no kind" })).is_none());
    }

    fn rule(kind: &str, prefix: Option<&str>) -> AcpPermissionRule {
        AcpPermissionRule {
            id: "r".into(),
            project_key: "p".into(),
            tool_id: "t".into(),
            tool_kind: kind.into(),
            command_prefix: prefix.map(ToOwned::to_owned),
            label: prefix.unwrap_or(kind).into(),
            created_at: 0,
        }
    }

    #[test]
    fn prefix_matches_only_on_token_boundaries() {
        let cargo_test = rule("execute", Some("cargo test"));
        let request = |command: &str| scope(&execute(json!({ "command": command }))).unwrap();
        assert!(covers(&cargo_test, &request("cargo test")));
        assert!(covers(&cargo_test, &request("cargo   test --all")));
        assert!(!covers(&cargo_test, &request("cargo testing")));
        assert!(!covers(&cargo_test, &request("cargo tes")));
        assert!(!covers(&cargo_test, &request("cargo build")));
        assert!(!covers(&rule("execute", Some("git st")), &request("git status")));
        // A chained command is unreadable, so it never matches.
        assert!(scope(&execute(json!({ "command": "cargo test && rm -rf ." }))).is_none());
        // Kinds must agree; a kind rule never covers execute.
        assert!(!covers(&rule("edit", None), &request("cargo test")));
        let edit = scope(&json!({ "kind": "edit" })).unwrap();
        assert!(covers(&rule("edit", None), &edit));
        assert!(!covers(&rule("read", None), &edit));
        assert!(!covers(&rule("execute", None), &request("cargo test")));
    }

    #[test]
    fn project_key_prefers_project_id_then_normalized_directory() {
        assert_eq!(project_key(Some("proj-1"), Path::new("/x")), "proj-1");
        assert_eq!(project_key(Some("  "), Path::new("/work/app/")), normalize_directory("/work/app"));
        assert_eq!(normalize_directory("\\\\?\\C:\\Work\\App\\"), if cfg!(windows) { "c:/work/app" } else { "C:/Work/App" });
        assert_eq!(project_key(None, Path::new("")), "");
        assert_eq!(project_key(None, Path::new("   ")), "");
    }

    #[test]
    fn stored_rules_match_their_project_and_agent_only_and_stop_once_deleted() {
        let dir = tempfile::tempdir().unwrap();
        let db = database(dir.path());
        let cargo = AcpRuleCandidate { tool_kind: "execute".into(), command_prefix: Some("cargo test".into()), label: "cargo test".into() };
        let saved = insert(&db, "proj-a", "claude", &cargo).unwrap();
        // Saving the same rule twice keeps one.
        assert_eq!(insert(&db, "proj-a", "claude", &cargo).unwrap().id, saved.id);
        let edit = AcpRuleCandidate { tool_kind: "edit".into(), command_prefix: None, label: "edit".into() };
        insert(&db, "proj-a", "claude", &edit).unwrap();
        assert_eq!(list(&db).unwrap().len(), 2);

        let request = scope(&execute(json!({ "command": "cargo test -p core" }))).unwrap();
        assert_eq!(matching(&db, "proj-a", "claude", &request).unwrap().map(|rule| rule.id), Some(saved.id.clone()));
        assert!(matching(&db, "proj-b", "claude", &request).unwrap().is_none(), "another project");
        assert!(matching(&db, "proj-a", "codex", &request).unwrap().is_none(), "another agent");

        delete(&db, &saved.id).unwrap();
        assert!(matching(&db, "proj-a", "claude", &request).unwrap().is_none(), "deleted at once");
        delete(&db, &saved.id).unwrap();
        assert_eq!(list(&db).unwrap().len(), 1);
    }

    #[test]
    fn invalid_candidates_are_refused() {
        let dir = tempfile::tempdir().unwrap();
        let db = database(dir.path());
        let other = AcpRuleCandidate { tool_kind: "other".into(), command_prefix: None, label: "other".into() };
        assert!(insert(&db, "p", "t", &other).is_err());
        let bare_execute = AcpRuleCandidate { tool_kind: "execute".into(), command_prefix: None, label: "execute".into() };
        assert!(insert(&db, "p", "t", &bare_execute).is_err());
        let edit_prefix = AcpRuleCandidate { tool_kind: "edit".into(), command_prefix: Some("x".into()), label: "x".into() };
        assert!(insert(&db, "p", "t", &edit_prefix).is_err());
        assert!(list(&db).unwrap().is_empty());
    }

    #[test]
    fn v41_database_gains_the_rules_table_at_v42() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("cliora.db");
        {
            let db = Database::open(&path).unwrap();
            db.with_connection(|conn| {
                crate::database::remove_later_fixture_tables(conn, 41).map_err(|e| e.to_string())?;
                conn.execute_batch("PRAGMA user_version = 41;").map_err(|e| e.to_string())?;
                let present: i64 = conn
                    .query_row("SELECT COUNT(*) FROM sqlite_master WHERE name='acp_permission_rules'", [], |row| row.get(0))
                    .map_err(|e| e.to_string())?;
                assert_eq!(present, 0);
                Ok(())
            })
            .unwrap();
        }
        let db = Database::open(&path).unwrap();
        db.with_connection(|conn| {
            let version: u32 = conn.query_row("PRAGMA user_version", [], |row| row.get(0)).map_err(|e| e.to_string())?;
            assert!(version >= 42);
            assert_eq!(version, crate::database::LATEST_VERSION);
            Ok(())
        })
        .unwrap();
        assert!(list(&db).unwrap().is_empty());
    }

    #[test]
    fn rules_never_enter_the_sync_outbox() {
        let dir = tempfile::tempdir().unwrap();
        let db = database(dir.path());
        let edit = AcpRuleCandidate { tool_kind: "edit".into(), command_prefix: None, label: "edit".into() };
        let saved = insert(&db, "p", "t", &edit).unwrap();
        delete(&db, &saved.id).unwrap();
        db.with_connection(|conn| {
            let outbox: i64 = conn.query_row("SELECT COUNT(*) FROM sync_outbox", [], |row| row.get(0)).map_err(|e| e.to_string())?;
            assert_eq!(outbox, 0);
            let triggers: i64 = conn
                .query_row("SELECT COUNT(*) FROM sqlite_master WHERE type='trigger' AND tbl_name='acp_permission_rules'", [], |row| row.get(0))
                .map_err(|e| e.to_string())?;
            assert_eq!(triggers, 0);
            Ok(())
        })
        .unwrap();
    }
}
