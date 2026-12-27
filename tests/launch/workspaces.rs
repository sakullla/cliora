use super::*;

#[test]
fn shared_path_contract_rejects_drive_relative_and_incomplete_unc_paths() {
    let cases: serde_json::Value =
        serde_json::from_str(include_str!("../fixtures/workspaces/path-cases-v1.json")).unwrap();
    let mut manifest: Manifest =
        serde_json::from_str(include_str!("../fixtures/workspaces/valid-v1.json")).unwrap();
    manifest.repositories.truncate(1);
    for path in cases["invalid"].as_array().unwrap() {
        manifest.repositories[0].locations[0].path = path.as_str().unwrap().into();
        assert!(
            validate_manifest(&manifest).is_err(),
            "accepted invalid location: {path}"
        );
    }
    for path in cases["valid"].as_array().unwrap() {
        manifest.repositories[0].locations[0].path = path.as_str().unwrap().into();
        validate_manifest(&manifest)
            .unwrap_or_else(|error| panic!("rejected valid location {path}: {error}"));
    }
}

