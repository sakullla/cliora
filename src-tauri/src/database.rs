pub use cliora_storage::database::*;

#[cfg(test)]
mod integration_tests {
    use std::time::Duration;

    use super::{Database, LATEST_VERSION};

    /// The screens that only read must not wait for a scan or another long write.
    #[test]
    fn reads_answer_while_the_writer_connection_is_held() {
        let temp = tempfile::tempdir().unwrap();
        let db = std::sync::Arc::new(Database::open(&temp.path().join("busy.db")).unwrap());
        let (finished, done) = std::sync::mpsc::channel();
        db.with_connection(|_| {
            let db = db.clone();
            std::thread::spawn(move || {
                db.preferences().unwrap();
                crate::commands::adapter_catalog_for_db(&db)
                    .map_err(|error| error.message)
                    .unwrap();
                crate::native::profile::list_registered_profiles(&db, "codex").unwrap();
                crate::native::profile::get_registered_common(&db, "codex").unwrap();
                crate::native::workspace::common_influence(&db, "codex").unwrap();
                crate::remote::directory_receipts::list(&db).unwrap();
                crate::history::scans(&db).unwrap();
                finished.send(()).unwrap();
            });
            done.recv_timeout(Duration::from_secs(20))
                .map_err(|_| "a read waited for the writer".to_owned())
        })
        .unwrap();
    }

    #[test]
    fn v33_database_gains_prompt_secrets_without_touching_prompts() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("cliora.db");
        {
            let db = Database::open(&path).unwrap();
            crate::prompts::save(
                &db,
                &crate::prompts::PromptDraft {
                    id: None,
                    title: "kept prompt".into(),
                    body: "existing body".into(),
                    scope: crate::prompts::PromptScope::Global,
                    tags: vec!["review".into()],
                    expected_version: None,
                },
            )
            .unwrap();
            db.with_connection(|conn| {
                // A pre-v34 database has neither the table nor the version.
                super::remove_later_fixture_tables(conn, 33).map_err(|error| error.to_string())?;
                conn.execute_batch("PRAGMA user_version = 33;")
                    .map_err(|error| error.to_string())?;
                Ok(())
            })
            .unwrap();
        }
        let db = Database::open(&path).unwrap();
        db.with_connection(|conn| {
            let version: u32 = conn
                .query_row("PRAGMA user_version", [], |row| row.get(0))
                .map_err(|error| error.to_string())?;
            assert_eq!(version, LATEST_VERSION);
            let secrets: i64 = conn
                .query_row("SELECT COUNT(*) FROM prompt_secrets", [], |row| row.get(0))
                .map_err(|error| error.to_string())?;
            assert_eq!(secrets, 0);
            let body: String = conn
                .query_row(
                    "SELECT body FROM library_items WHERE kind='prompt'",
                    [],
                    |row| row.get(0),
                )
                .map_err(|error| error.to_string())?;
            assert_eq!(body, "existing body");
            let metadata: i64 = conn
                .query_row("SELECT COUNT(*) FROM prompt_metadata", [], |row| row.get(0))
                .map_err(|error| error.to_string())?;
            assert_eq!(metadata, 1);
            Ok(())
        })
        .unwrap();
        // The upgrade is idempotent when the database is opened again.
        let db = Database::open(&path).unwrap();
        db.with_connection(|conn| {
            let version: u32 = conn
                .query_row("PRAGMA user_version", [], |row| row.get(0))
                .map_err(|error| error.to_string())?;
            assert_eq!(version, LATEST_VERSION);
            Ok(())
        })
        .unwrap();
    }
}
