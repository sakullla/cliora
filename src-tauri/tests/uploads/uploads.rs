use super::*;

#[test]
fn upload_directory_accepts_posix_and_windows_paths_and_rejects_invalid() {
    assert_eq!(
        upload_directory("/srv/demo").unwrap(),
        "/srv/demo/.cliora/uploads"
    );
    assert_eq!(
        upload_directory("/srv/demo/").unwrap(),
        "/srv/demo/.cliora/uploads"
    );
    assert_eq!(
        upload_directory("/srv/my project").unwrap(),
        "/srv/my project/.cliora/uploads"
    );
    assert_eq!(
        upload_directory("C:\\Users\\Alice\\My App").unwrap(),
        "C:\\Users\\Alice\\My App\\.cliora\\uploads"
    );
    assert_eq!(
        upload_directory("C:\\Users\\Alice\\My App\\").unwrap(),
        "C:\\Users\\Alice\\My App\\.cliora\\uploads"
    );
    assert!(upload_directory("~/demo").is_err());
    assert!(upload_directory("$HOME/demo").is_err());
    assert!(upload_directory("/srv/demo\nhidden").is_err());
    assert!(upload_directory("\\\\server\\share\\demo").is_err());
    assert!(upload_directory("").is_err());
}

#[test]
fn recycle_path_validation_supports_posix_and_windows_and_rejects_root_or_traversal() {
    assert!(validate_recorded_path("/srv/demo/.cliora/uploads/report.pdf").is_ok());
    assert!(validate_recorded_path("/srv/my project/.cliora/uploads/it's (1).txt").is_ok());
    assert!(validate_recorded_path("C:\\Users\\Alice\\proj\\.cliora\\uploads\\report.pdf").is_ok());
    for invalid in [
        "srv/relative.txt",
        "~/uploads/a.txt",
        "$HOME/uploads/a.txt",
        "/srv/demo/.cliora/uploads/new\nline.txt",
        "",
        "/root-level.txt",
        "C:\\root-level.txt",
        "/srv/demo/../escape.txt",
        "\\\\server\\share\\file.txt",
    ] {
        assert!(
            validate_recorded_path(invalid).is_err(),
            "invalid recorded path must be rejected: {invalid}"
        );
    }
}

