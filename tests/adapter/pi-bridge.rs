//! The Pi ACP bridge is a version-pinned, privately patched copy of `pi-acp`.
//!
//! These tests build the same installation layout npm creates, from the
//! recorded fixture of `pi-acp` 0.0.35, and check the three gates the launcher
//! applies: package version, upstream digest and patched digest. They also
//! prove the negative side: a mismatched installation is refused with a
//! specific diagnostic and nothing is written into the user's installation.
//!
//! The behaviour of the patched bridge itself (free text, choices,
//! confirmation, nested tools) is exercised against the real patched code by
//! `tests/native/pi-acp-bridge.test.mjs`, which drives a fake Pi over the Pi
//! RPC subprotocol. Nothing here claims a real Pi or a real model was run.

use std::path::{Path, PathBuf};

use crate::adapters::pi::bridge;
use crate::adapters::Registry;

/// `tests/fixtures/pi-acp`, resolved from this file's location.
fn fixture_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../tests/fixtures/pi-acp")
}

/// The fixture's own bundle, wherever `patch.json` says it lives. `dist/` is a
/// build-output directory in this repository, so the fixture keeps it under
/// `bundle/`; an installed package still has it at `dist/index.js`.
fn fixture_bundle() -> PathBuf {
    fixture_root().join("0.0.35").join(&bridge::manifest().upstream.path)
}

/// The path an installed npm package really uses for the same file.
fn installed_bundle() -> String {
    bridge::manifest().upstream.install_path().to_string()
}

/// Install the fixture the way npm lays out a global package: the package under
/// `<home>/lib/node_modules/pi-acp`, its entry at the installed path, and a
/// `bin/pi-acp` program.
fn install_fixture(home: &Path) -> PathBuf {
    let package = home.join("lib/node_modules/pi-acp");
    std::fs::create_dir_all(package.join("dist")).unwrap();
    std::fs::create_dir_all(home.join("lib/node_modules/@agentclientprotocol/sdk")).unwrap();
    std::fs::create_dir_all(home.join("lib/node_modules/cross-spawn")).unwrap();
    std::fs::write(home.join("lib/node_modules/pi-acp/package.json"), std::fs::read(fixture_root().join("0.0.35/package.json")).unwrap()).unwrap();
    std::fs::write(package.join(installed_bundle()), std::fs::read(fixture_bundle()).unwrap()).unwrap();
    std::fs::write(home.join("lib/node_modules/@agentclientprotocol/sdk/package.json"), br#"{"name":"@agentclientprotocol/sdk","version":"0.26.0"}"#).unwrap();
    std::fs::write(home.join("lib/node_modules/cross-spawn/package.json"), br#"{"name":"cross-spawn","version":"7.0.6"}"#).unwrap();
    std::fs::create_dir_all(home.join("bin")).unwrap();
    let program = home.join("bin/pi-acp");
    std::fs::write(&program, b"#!/usr/bin/env node\n").unwrap();
    program
}

fn assert_refused(error: &crate::adapters::AcpIssue, code: &str, needles: &[&str]) {
    assert_eq!(error.code, code, "{}", error.reason);
    for needle in needles {
        assert!(error.reason.contains(needle), "缺少 {needle}：{}", error.reason);
    }
}

#[test]
fn the_recorded_patch_matches_the_recorded_fixture() {
    let manifest = bridge::manifest();
    assert_eq!(manifest.version, "0.0.35");
    let upstream = std::fs::read(fixture_bundle()).unwrap();
    assert_eq!(bridge::sha256_hex(&upstream), manifest.upstream.sha256, "上游夹具摘要必须与清单一致");
    let patched = bridge::apply(&String::from_utf8_lossy(&upstream), &manifest.patches).unwrap();
    assert_eq!(bridge::sha256_hex(patched.as_bytes()), manifest.patched.sha256, "补丁后摘要必须与清单一致");
    // The patch replaces the cancel branch and adds the text method, nothing
    // else. It must not invent subagent routing: 0.0.35 has no sub-session
    // event, so a nested tool call stays a parent tool call and a fabricated
    // one cannot create a child scope.
    assert!(patched.contains("handleExtensionText"));
    assert!(!patched.contains("UI request is not supported in ACP yet"));
    for invented in ["parentToolCallId", "pi-nested", "nestedChildren", "subagent_update", "routeNestedEvent"] {
        assert!(!patched.contains(invented), "补丁不得包含 {invented}");
    }
    // The bridge's own permission marker is the only `pi-ui-` caller: the form
    // no longer carries a synthesised tool call id.
    assert_eq!(patched.matches("pi-ui-").count(), 1);
}

#[test]
fn a_verified_installation_yields_a_private_copy_and_a_node_command() {
    let home = tempfile::tempdir().unwrap();
    let program = install_fixture(home.path());
    let checked = bridge::verify(&program).expect("夹具必须是已核对版本");
    assert_eq!(checked.version, "0.0.35");
    assert_eq!(checked.patched_sha256, bridge::manifest().patched.sha256);

    let private = bridge::prepare(home.path(), &program).expect("已核对版本应产出私有副本");
    // Everything Cliora runs lives under its own home directory.
    assert!(private.script.starts_with(home.path().join(".cliora/pi-bridge")), "{}", private.script.display());
    assert!(private.script.is_file());
    assert_eq!(bridge::sha256_hex(&std::fs::read(&private.script).unwrap()), bridge::manifest().patched.sha256);
    // The dependency links point back at the installation that was checked.
    let link = home.path().join(".cliora/pi-bridge").join(private.script.parent().unwrap().file_name().unwrap()).join("node_modules/cross-spawn");
    assert!(link.exists(), "依赖必须可解析：{}", link.display());

    // The launch runs node with the private copy, never the installed program.
    let pi = home.path().join(if cfg!(windows) { "bin/pi.exe" } else { "bin/pi" });
    std::fs::write(&pi, b"fixture").unwrap();
    let command = Registry::builtins().get("pi").unwrap().acp_command(home.path(), Some(&pi), Some("0.81.0")).expect("ACP 入口应可启动");
    assert_eq!(command.origin, "bridge");
    assert_eq!(command.args, vec![private.script.to_string_lossy().to_string()]);
    assert_ne!(command.program, program);
    // The bridge must run the Pi the launch resolved, not whatever PATH offers.
    assert!(command.environment.contains(&("PI_ACP_PI_COMMAND".to_string(), pi.display().to_string())), "{:?}", command.environment);
}

#[test]
fn a_different_version_is_refused_without_writing_anything() {
    let home = tempfile::tempdir().unwrap();
    let program = install_fixture(home.path());
    let package = home.path().join("lib/node_modules/pi-acp/package.json");
    let raw = std::fs::read_to_string(&package).unwrap().replace("\"version\": \"0.0.35\"", "\"version\": \"0.0.36\"");
    std::fs::write(&package, raw).unwrap();

    let error = bridge::verify(&program).expect_err("未核对版本必须拒绝");
    assert_refused(&error, "version-unsupported", &["0.0.36", "0.0.35", "npm install -g pi-acp@0.0.35", "终端"]);
    assert!(!home.path().join(".cliora/pi-bridge").exists(), "拒绝时不得写出私有副本");
    assert!(std::fs::read_to_string(&package).unwrap().contains("0.0.36"), "用户安装不得被修改");
}

#[test]
fn a_changed_source_file_is_refused_by_its_digest() {
    let home = tempfile::tempdir().unwrap();
    let program = install_fixture(home.path());
    let dist = home.path().join("lib/node_modules/pi-acp").join(installed_bundle());
    let mut raw = std::fs::read_to_string(&dist).unwrap();
    raw.push_str("// upstream drift\n");
    std::fs::write(&dist, &raw).unwrap();

    let error = bridge::verify(&program).expect_err("摘要不符必须拒绝");
    assert_refused(&error, "identity-unresolved", &["摘要与已核对版本不一致", "0.0.35", "终端"]);
    assert!(std::fs::read_to_string(&dist).unwrap().ends_with("// upstream drift\n"), "用户安装不得被修改");
}

#[test]
fn a_missing_anchor_names_the_patch_and_refuses_partial_application() {
    let home = tempfile::tempdir().unwrap();
    let program = install_fixture(home.path());
    let dist = home.path().join("lib/node_modules/pi-acp").join(installed_bundle());
    let mut raw = std::fs::read_to_string(&dist).unwrap();
    // Remove one anchor while keeping the file otherwise intact; the digest
    // check catches it first, so the anchor diagnostic is asserted directly.
    raw = raw.replace("  async requestExtensionPermission(id, ev, options) {\n", "  async requestExtensionPermission(id, ev, options) { \n");
    std::fs::write(&dist, &raw).unwrap();
    let error = bridge::verify(&program).expect_err("改动的源文件必须拒绝");
    assert_eq!(error.code, "identity-unresolved");
    assert!(!error.reason.trim().is_empty());

    // The patch itself refuses a bundle whose anchor is gone instead of
    // silently skipping it.
    let manifest = bridge::manifest();
    let without = String::from("// no anchors here\n");
    let reason = bridge::apply(&without, &manifest.patches).expect_err("缺少锚点必须失败");
    assert!(reason.contains("锚点"), "{reason}");
    assert!(reason.contains("0 次"), "{reason}");
}

#[test]
fn a_missing_pi_acp_package_locates_no_copy() {
    let home = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(home.path().join("bin")).unwrap();
    let program = home.path().join("bin/pi-acp");
    std::fs::write(&program, b"#!/usr/bin/env node\n").unwrap();
    let error = bridge::verify(&program).expect_err("没有包目录必须拒绝");
    assert_refused(&error, "identity-unresolved", &["pi-acp", "终端"]);
    assert!(bridge::package_dir(&program).is_none());
}

#[test]
fn the_remote_route_is_refused_because_the_private_copy_is_local_only() {
    let pi = Registry::builtins().get("pi").unwrap();
    let refusal = pi.acp_remote_refusal().expect("远端必须被拒绝，不能静默运行未打补丁的桥");
    assert!(refusal.contains("私有副本"), "{refusal}");
    assert!(refusal.contains("pi-acp@0.0.35"), "{refusal}");
    assert!(refusal.contains("终端"), "{refusal}");
    // The local entry still exists; only the remote copy is missing.
    assert!(pi.acp().is_launchable());
    // A native entry that does not patch a bridge stays silent, so the refusal
    // is a declared property and not a rule about bridges in general.
    assert!(Registry::builtins().get("codex").unwrap().acp_remote_refusal().is_none());
}

#[test]
fn a_batch_pi_program_is_checked_before_the_bridge_ever_sees_it() {
    // The helper is a no-op where Pi is started without a shell, and the
    // Windows batch check is only compiled there. What is checked here is that
    // an absent program is not handed over silently.
    let home = tempfile::tempdir().unwrap();
    assert!(crate::adapters::pi::pi_program_for_bridge(None).unwrap().is_none());
    assert!(crate::adapters::pi::pi_program_for_bridge(Some(home.path().join("missing"))).unwrap().is_none());
    let real = home.path().join("pi");
    std::fs::write(&real, b"fixture").unwrap();
    assert_eq!(crate::adapters::pi::pi_program_for_bridge(Some(real.clone())).unwrap(), Some(real));
}
