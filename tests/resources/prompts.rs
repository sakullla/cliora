use super::*;
const HOST: &str = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
fn db() -> Database {
    Database::open(Path::new(":memory:")).unwrap()
}
fn draft(title: &str, body: &str, scope: PromptScope) -> PromptDraft {
    PromptDraft {
        id: None,
        title: title.into(),
        body: body.into(),
        scope,
        tags: vec!["review".into()],
        expected_version: None,
    }
}
fn context(db: &Database) -> (String, String) {
    let workspace = crate::workspaces::create(db, HOST, "Business").unwrap();
    let repo = Uuid::new_v4().to_string();
    db.with_connection(|conn| {
        conn.execute(
            "INSERT INTO workspace_repositories(id,name) VALUES(?1,'Repo')",
            [&repo],
        )
        .map_err(sql)?;
        conn.execute(
            "INSERT INTO workspace_members(workspace_id,repository_id) VALUES(?1,?2)",
            params![workspace.id, repo],
        )
        .map_err(sql)?;
        Ok(())
    })
    .unwrap();
    (workspace.id, repo)
}
#[test]
fn scope_and_full_body_query_return_bounded_summaries_and_enforce_membership() {
    let db = db();
    let (a, repo) = context(&db);
    let (b, _) = context(&db);
    save(&db, &draft("global", "shared", PromptScope::Global)).unwrap();
    save(
        &db,
        &draft(
            "same title",
            &format!("{}unique-tail", "x".repeat(600)),
            PromptScope::Workspace {
                workspace_id: a.clone(),
            },
        ),
    )
    .unwrap();
    save(
        &db,
        &draft(
            "same title",
            "other project",
            PromptScope::Workspace {
                workspace_id: b.clone(),
            },
        ),
    )
    .unwrap();
    save(
        &db,
        &draft(
            "repo",
            "specific",
            PromptScope::Repository {
                repository_id: repo.clone(),
            },
        ),
    )
    .unwrap();
    let scope = PromptQuery {
        workspace_id: Some(a.clone()),
        repository_id: Some(repo.clone()),
        ..Default::default()
    };
    assert_eq!(query(&db, &scope).unwrap().total, 3);
    let found = query(
        &db,
        &PromptQuery {
            search: "unique-tail".into(),
            ..scope.clone()
        },
    )
    .unwrap();
    assert_eq!(found.total, 1);
    assert!(!found.items[0].preview.contains("unique-tail"));
    assert_eq!(
        get(&db, &found.items[0].id, Some(found.items[0].version))
            .unwrap()
            .body
            .len(),
        611
    );
    assert!(query(
        &db,
        &PromptQuery {
            workspace_id: Some(b),
            repository_id: Some(repo),
            ..Default::default()
        }
    )
    .is_err());
    assert_eq!(query(&db, &PromptQuery::default()).unwrap().total, 1);
    assert_eq!(
        query(
            &db,
            &PromptQuery {
                include_other_scopes: true,
                ..Default::default()
            }
        )
        .unwrap()
        .total,
        4
    );
}
#[test]
fn legacy_project_scope_resolves_exactly_and_old_body_edits_preserve_metadata() {
    let temp = tempfile::tempdir().unwrap();
    let db = db();
    let project = crate::projects::add(
        &db,
        &crate::adapters::Registry::builtins(),
        temp.path().to_str().unwrap(),
        Some("Old"),
        None,
    )
    .unwrap();
    let old = crate::library::save(
        &db,
        crate::library::LibraryDraft {
            id: None,
            kind: crate::library::LibraryKind::Prompt,
            title: "Old prompt".into(),
            body: "before".into(),
            category: "开发,review".into(),
            project_id: Some(project.id.clone()),
            expected_version: None,
        },
    )
    .unwrap();
    let unresolved = get(&db, &old.id, None).unwrap();
    assert_eq!(
        unresolved.scope,
        PromptScope::Unresolved {
            legacy_project_id: project.id.clone()
        }
    );
    crate::workspaces::seed_legacy(&db, HOST).unwrap();
    let resolved = get(&db, &old.id, None).unwrap();
    assert_eq!(
        resolved.scope,
        PromptScope::Workspace {
            workspace_id: project.id.clone()
        }
    );
    assert_eq!(resolved.tags, vec!["开发", "review"]);
    crate::library::save(
        &db,
        crate::library::LibraryDraft {
            id: Some(old.id.clone()),
            kind: crate::library::LibraryKind::Prompt,
            title: old.title,
            body: "after".into(),
            category: String::new(),
            project_id: Some(project.id),
            expected_version: Some(old.version),
        },
    )
    .unwrap();
    let updated = get(&db, &old.id, None).unwrap();
    assert_eq!(updated.scope, resolved.scope);
    assert_eq!(updated.tags, resolved.tags);
    assert_eq!(updated.body, "after");
}
#[test]
fn cas_and_metadata_failures_leave_both_prompt_body_and_scope_unchanged() {
    let db = db();
    let saved = save(&db, &draft("Saved", "original", PromptScope::Global)).unwrap();
    let change = PromptDraft {
        id: Some(saved.id.clone()),
        title: saved.title.clone(),
        body: "new".into(),
        scope: PromptScope::Global,
        tags: vec!["new".into()],
        expected_version: Some(saved.version),
    };
    db.with_connection(|conn|conn.execute_batch("CREATE TRIGGER deny_prompt_metadata BEFORE UPDATE ON prompt_metadata BEGIN SELECT RAISE(ABORT, 'metadata failure'); END;").map_err(sql)).unwrap();
    assert!(save(&db, &change).is_err());
    assert_eq!(get(&db, &saved.id, None).unwrap().body, "original");
    db.with_connection(|conn| {
        conn.execute_batch("DROP TRIGGER deny_prompt_metadata;")
            .map_err(sql)
    })
    .unwrap();
    save(&db, &change).unwrap();
    assert!(save(&db, &change).is_err());
    assert_eq!(get(&db, &saved.id, None).unwrap().version, 2);
}

