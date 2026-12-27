//! ACP entry declarations for all registered agents.
//!
//! Each adapter owns its program, arguments, environment policy and version
//! line; the shared host resolves the launch through `CliAdapter::acp_command`
//! and never branches on a CLI id. The evidence recorded here is the
//! 2026-11-26 Windows check in `docs/verification/acp-agents.md`: an `initialize`
//! handshake distinguishes a reachable entry point from a documented one, and
//! nothing claims an interactive turn that was not run.

use std::path::{Path, PathBuf};

use crate::adapters::{AcpEntry, AcpOrigin, Registry};

const AGENTS: [&str; 21] = [
    "open_code", "codex", "claude_code", "grok", "pi", "omp", "cursor", "kimi_code", "qoder_cn",
    "zcode", "deepseek", "codebuddy", "mimo_code", "minimax_code", "cline", "devin",
    "command_code", "antigravity", "kiro", "copilot", "goose",
];

#[test]
fn every_registered_agent_declares_its_acp_route() {
    let registry = Registry::builtins();
    assert_eq!(
        registry.iter().count(),
        AGENTS.len(),
        "新增适配器必须同时声明 ACP 入口，而不是静默缺失"
    );
    for id in AGENTS {
        let adapter = registry
            .get(id)
            .unwrap_or_else(|| panic!("{id} 应注册进内置注册表"));
        let acp = adapter.acp();
        let entry = acp
            .entry
            .unwrap_or_else(|| panic!("{id} 必须声明 ACP 入口或明确的不可用原因"));
        assert!(
            matches!(acp.state, "supported" | "unverified"),
            "{id} 的 ACP 状态越界：{}",
            acp.state
        );
        assert!(
            matches!(acp.evidence, "interactive" | "handshake" | "documented"),
            "{id} 的 ACP 证据级别越界：{}",
            acp.evidence
        );
        assert!(!acp.reason.trim().is_empty(), "{id} 必须给出可诊断原因");
        assert!(!entry.executable.trim().is_empty(), "{id} 的入口程序为空");
        assert!(
            matches!(entry.origin, AcpOrigin::Native | AcpOrigin::Vendor | AcpOrigin::Bridge),
            "{id} 的来源标记越界"
        );
        assert!(acp.is_launchable(), "{id} 声明了入口却不可启动");
        // Publishing "supported" without a real turn would overclaim the
        // acceptance record.
        if acp.state == "supported" {
            assert_eq!(acp.evidence, "interactive", "{id} 的 supported 必须来自真实交互");
        }
        // A route that cannot hold a turn, ask for authorization or stop the
        // current turn is not an ACP conversation; the entry must say so.
        assert!(entry.capabilities.session, "{id} 必须声明会话");
        assert!(entry.capabilities.authorization, "{id} 必须声明工具授权");
        assert!(entry.capabilities.cancel, "{id} 必须声明停止");
        // A bridge or vendor component must explain its own install; the
        // product's own executable does not need a second package.
        assert_eq!(
            entry.origin.needs_own_install(),
            entry.dependency.is_some(),
            "{id} 的桥接依赖与非原生来源必须同时出现"
        );
        if entry.version_range.is_some() {
            assert!(
                !entry.version_range_reason.trim().is_empty(),
                "{id} 声明了版本线就必须说明起点原因"
            );
        }
    }
}

#[test]
fn antigravity_acp_uses_the_native_cli_on_the_supported_version_line() {
    let registry = Registry::builtins();
    let adapter = registry.get("antigravity").unwrap();
    for version in [None, Some("1.4.99"), Some("2.0.0")] {
        assert_eq!(adapter.acp_for_version(version).state, "unsupported");
    }
    for version in ["1.5.0", "1.5.20", "1.6.0"] {
        let capability = adapter.acp_for_version(Some(version));
        assert!(capability.is_launchable());
        let entry = capability.entry.unwrap();
        assert_eq!(entry.origin, AcpOrigin::Native);
        assert!(entry.dependency.is_none());
    }
    let script = adapter.acp().entry.unwrap().remote_stdio(adapter, "/srv/project", &["acp".into()]);
    assert!(script.contains("command -v 'agy'"));
    assert!(script.ends_with("cd '/srv/project' && exec \"$cliora_entry\" 'acp'"));
}

#[test]
fn system_shell_is_never_accepted_as_the_acp_entry() {
    let entry = Registry::builtins()
        .get("command_code")
        .unwrap()
        .acp()
        .entry
        .unwrap();
    assert!(entry.rejects_system_program);
    assert!(!entry.accepts_candidate(Path::new("C:\\Windows\\System32\\cmd.exe")));
    assert!(!entry.accepts_candidate(Path::new("C:/WINDOWS/SysWOW64/cmd.exe")));
    assert!(entry.accepts_candidate(Path::new("C:\\Users\\someone\\AppData\\Roaming\\npm\\cmdc.cmd")));
    if cfg!(windows) {
        // The declared program is the product alias, so the system shell on
        // PATH cannot be mistaken for the ACP entry.
        assert_eq!(entry.executable, "cmdc");
        // A directory holding only the system shell yields an explicit reason.
        let shell = AcpEntry { executable: "cmd", ..entry };
        let directories = vec![PathBuf::from("C:\\Windows\\System32")];
        let issue = shell.locate(&directories).expect_err("系统目录不得提供 ACP 入口");
        assert_eq!(issue.code, "system-program");
        assert!(issue.reason.contains("cmd acp"), "{}", issue.reason);
    }
}

