//! T5 endpoint store tests: what the settings screen saves, refuses and lists.
//!
//! A stored endpoint keeps a credential *reference* only. The value lives in the
//! shared credential store, and a row that cannot be planned is refused before
//! it is written, so a saved endpoint is always usable.

use crate::database::Database;

use super::{delete, list, load, save};
use crate::acp::transport::{AcpEndpointSettings, EndpointAuthMode, EndpointKind};

fn database() -> (tempfile::TempDir, Database) {
    let directory = tempfile::tempdir().unwrap();
    let db = Database::open(&directory.path().join("endpoints.db")).unwrap();
    (directory, db)
}

fn settings(name: &str, url: &str) -> AcpEndpointSettings {
    AcpEndpointSettings {
        id: String::new(),
        name: name.into(),
        kind: EndpointKind::Http,
        url: url.into(),
        auth: EndpointAuthMode::None,
        credential_reference: None,
        http2_prior_knowledge: false,
    }
}

#[test]
fn a_saved_endpoint_is_listed_and_read_back_without_its_value() {
    let (_directory, db) = database();
    assert!(list(&db).unwrap().is_empty());
    let saved = save(&db, settings("团队网关", "https://agent.example.com/acp")).expect("保存端点");
    assert!(saved.id.starts_with("endpoint-"));
    assert_eq!(saved.host, "agent.example.com");
    assert!(saved.secure);
    let listed = list(&db).unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].name, "团队网关");
    assert_eq!(listed[0].kind, EndpointKind::Http);
    // The stored row holds a reference, never a credential value.
    let stored = load(&db, &saved.id).unwrap();
    assert!(stored.credential_reference.is_none());
}

#[test]
fn an_unusable_endpoint_is_refused_before_it_is_stored() {
    let (_directory, db) = database();
    let error = save(&db, settings("明文", "http://agent.example.com/acp")).expect_err("非本机明文端点必须被拒绝");
    assert!(error.contains("https"), "{error}");
    assert!(list(&db).unwrap().is_empty());
    // A bearer endpoint without a real credential reference is refused: the
    // value is never invented, and a made-up id is not accepted.
    let mut bearer = settings("带凭据", "https://agent.example.com/acp");
    bearer.auth = EndpointAuthMode::Bearer;
    bearer.credential_reference = Some("{{cliora-secret:not-a-reference}}".into());
    let error = save(&db, bearer.clone()).expect_err("伪引用必须被拒绝");
    assert!(error.contains("凭据引用"), "{error}");
    bearer.credential_reference = Some(format!("connection-{}", uuid::Uuid::new_v4()));
    let saved = save(&db, bearer).expect("凭据引用有效时可以保存");
    assert_eq!(saved.auth, EndpointAuthMode::Bearer);
}

#[test]
fn deleting_an_endpoint_is_explicit_and_removes_one_row() {
    let (_directory, db) = database();
    let first = save(&db, settings("一", "https://one.example.com/acp")).unwrap();
    let mut socket = settings("二", "wss://two.example.com/acp");
    socket.kind = EndpointKind::Websocket;
    let second = save(&db, socket).unwrap();
    assert_eq!(list(&db).unwrap().len(), 2);
    delete(&db, &first.id).unwrap();
    let remaining = list(&db).unwrap();
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0].id, second.id);
    assert!(delete(&db, &first.id).is_err(), "重复删除必须报错");
    assert!(load(&db, &first.id).is_err());
}

#[test]
fn saving_the_same_id_replaces_that_row() {
    let (_directory, db) = database();
    let saved = save(&db, settings("原名", "https://agent.example.com/acp")).unwrap();
    let mut updated = load(&db, &saved.id).unwrap();
    updated.name = "新名".into();
    updated.url = "https://new.example.com/acp".into();
    save(&db, updated).unwrap();
    let listed = list(&db).unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].name, "新名");
    assert_eq!(listed[0].kind, EndpointKind::Http);
}
