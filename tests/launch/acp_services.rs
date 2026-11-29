//! T5 client-service tests: which machine a conversation runs on, and what the
//! host may therefore publish, offer and refuse.
//!
//! These are unit tests over the capability boundary. The SSH target-side file
//! and terminal services are *not* published: the SSH channel carries the agent
//! but has no verified per-request file and terminal service on the target, and
//! a local `safe_fs` check would validate the wrong machine's paths. That stays
//! an explicit unavailability with a reason, never a silent local substitute.

use super::services::{AcpClientServices, TargetKind, REASON_ENDPOINT, REASON_SSH_UNVERIFIED};

#[test]
fn a_local_conversation_is_the_only_one_that_serves_files_and_terminals() {
    let local = AcpClientServices::for_target(TargetKind::Local);
    assert_eq!(local.kind, "local");
    assert!(local.fs && local.terminal && local.files);
    assert_eq!(local.reason, None);
    assert!(local.refuse().is_none());
    assert!(local.files_refusal().is_none());
}

#[test]
fn an_ssh_target_publishes_nothing_and_says_why() {
    let ssh = AcpClientServices::for_target(TargetKind::Ssh);
    assert_eq!(ssh.kind, "remote");
    assert!(!ssh.fs && !ssh.terminal && !ssh.files);
    assert_eq!(ssh.reason, Some(REASON_SSH_UNVERIFIED));
    // The refusal names the target channel, not a local path problem.
    let refused = ssh.refuse().expect("远程目标必须拒绝客户端能力");
    assert!(refused.contains("目标侧"), "{refused}");
    let files = ssh.files_refusal().expect("远程目标没有 @ 列表");
    assert!(files.contains("目标侧"), "{files}");
}

#[test]
fn an_endpoint_grants_neither_local_nor_target_resources() {
    let endpoint = AcpClientServices::for_target(TargetKind::Endpoint);
    assert_eq!(endpoint.kind, "endpoint");
    assert!(!endpoint.fs && !endpoint.terminal && !endpoint.files);
    assert_eq!(endpoint.reason, Some(REASON_ENDPOINT));
    let refused = endpoint.refuse().expect("端点不得提供客户端能力");
    assert!(refused.contains("HTTP/WebSocket"), "{refused}");
    assert!(endpoint.files_refusal().is_some());
    // The stable reason identifiers are not UI sentences.
    for reason in [REASON_SSH_UNVERIFIED, REASON_ENDPOINT] {
        assert!(reason.chars().all(|character| character.is_ascii_alphanumeric()), "{reason}");
    }
}
