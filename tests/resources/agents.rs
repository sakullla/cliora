use super::*;
use std::collections::HashMap;
#[derive(Default)]
struct MemoryStore(Mutex<HashMap<String, String>>);
impl CredentialStore for MemoryStore {
    fn put(&self, id: &str, value: &str) -> Result<(), String> {
        self.0.lock().unwrap().insert(id.into(), value.into());
        Ok(())
    }
    fn get(&self, id: &str) -> Result<String, String> {
        self.0
            .lock()
            .unwrap()
            .get(id)
            .cloned()
            .ok_or("missing".into())
    }
    fn delete(&self, id: &str) -> Result<(), String> {
        self.0.lock().unwrap().remove(id);
        Ok(())
    }
}
fn write(path: &Path, text: &str) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, text).unwrap();
}

#[test]
fn coupled_transaction_rolls_back_and_rejects_external_changes_on_either_file() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path();
    let db = Database::open(&home.join("db.sqlite")).unwrap();
    let store = MemoryStore::default();
    let a = home.join("agents/a.md");
    let b = home.join("disabled/a.md");
    write(&a, "original");
    let changes = vec![
        FileMutation {
            path: a.clone(),
            baseline: Some("original".into()),
            contents: None,
        },
        FileMutation {
            path: b.clone(),
            baseline: None,
            contents: Some("original".into()),
        },
    ];
    assert!(transaction::apply_files(&db, &store, &changes, |_| Err(
        "injected commit failure".into()
    ))
    .is_err());
    assert_eq!(read(&a).unwrap(), "original");
    assert!(!b.exists());
    let outcome = transaction::apply_files(&db, &store, &changes, |_| Ok(())).unwrap();
    write(&b, "external");
    assert!(
        transaction::restore_backup(&db, &store, &a, &outcome.transaction_id, "", |_| Ok(()))
            .is_err()
    );
    assert!(!a.exists());
    assert_eq!(read(&b).unwrap(), "external");
    write(&b, "original");
    write(&a, "");
    assert!(
        transaction::restore_backup(&db, &store, &a, &outcome.transaction_id, "", |_| Ok(()))
            .is_err()
    );
    fs::remove_file(&a).unwrap();
    transaction::restore_backup(&db, &store, &a, &outcome.transaction_id, "", |_| Ok(())).unwrap();
    assert_eq!(read(&a).unwrap(), "original");
    assert!(!b.exists());
    write(&b, "");
    assert!(transaction::apply_files(&db, &store, &changes, |_| Ok(())).is_err());
    assert!(a.exists());
}

