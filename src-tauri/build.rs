use std::path::{Path, PathBuf};

fn main() {
    stage_conpty();
    generate_mobile_web_assets();
    // The unoptimized desktop binary can exceed ld's 24-bit offsets into
    // __eh_frame. Use DWARF directly for this binary in macOS debug builds.
    // Keep compact unwind in release builds and keep linker diagnostics fatal.
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos")
        && std::env::var("PROFILE").as_deref() == Ok("debug")
    {
        println!("cargo:rustc-link-arg-bin=cliora=-Wl,-no_compact_unwind");
    }
    let attributes = tauri_build::Attributes::new();
    let attributes = if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows")
        && std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc")
    {
        // Library test executables need Common Controls v6 as well as the app.
        // https://github.com/tauri-apps/tauri/issues/13419
        let manifest = Path::new(&std::env::var_os("CARGO_MANIFEST_DIR").unwrap())
            .join("windows/app.manifest");
        println!("cargo:rerun-if-changed={}", manifest.display());
        println!("cargo:rustc-link-arg=/MANIFEST:EMBED");
        println!("cargo:rustc-link-arg=/MANIFESTINPUT:{}", manifest.display());
        attributes.windows_attributes(tauri_build::WindowsAttributes::new_without_app_manifest())
    } else {
        attributes
    };
    tauri_build::try_build(attributes).expect("failed to run tauri-build");
}

/// `portable-pty` prefers a `conpty.dll` beside the executable over the inbox copy.
/// Installers place the bundled ConPTY there through `tauri.windows.conf.json`; copy it
/// next to development builds too so `tauri dev` hosts CLIs the same way.
fn stage_conpty() {
    println!("cargo:rerun-if-changed=vendor/conpty/x64");
    let windows = std::env::var("CARGO_CFG_TARGET_OS").is_ok_and(|os| os == "windows");
    let x64 = std::env::var("CARGO_CFG_TARGET_ARCH").is_ok_and(|arch| arch == "x86_64");
    if !windows || !x64 {
        return;
    }
    let Ok(out_dir) = std::env::var("OUT_DIR") else { return };
    // OUT_DIR is <target>/<profile>/build/<package>-<hash>/out.
    let Some(profile_dir) = Path::new(&out_dir).ancestors().nth(3) else { return };
    for name in ["conpty.dll", "OpenConsole.exe"] {
        let source = Path::new("vendor/conpty/x64").join(name);
        let target = profile_dir.join(name);
        let Ok(wanted) = std::fs::read(&source) else { continue };
        if std::fs::read(&target).ok().as_deref() != Some(wanted.as_slice()) {
            // A running development build keeps OpenConsole.exe open; the copy then
            // already matches the last staged build, so a failure is not fatal.
            let _ = std::fs::copy(&source, &target);
        }
    }
}

/// Embed built `mobile-app/dist` static Web/PWA companion assets into `$OUT_DIR/mobile_web_assets.rs`.
///
/// When `mobile-app/dist/index.html` is absent (for example during standalone backend `cargo test`),
/// emits an empty table with `EMBEDDED_MOBILE_WEB_HAS_BUILD = false` so desktop `web_assets.rs`
/// cleanly serves a self-contained placeholder page without blocking backend builds or tests.
fn generate_mobile_web_assets() {
    let manifest_dir = PathBuf::from(std::env::var_os("CARGO_MANIFEST_DIR").unwrap());
    let out_dir = PathBuf::from(std::env::var_os("OUT_DIR").unwrap());
    let dist_dir = manifest_dir.join("../mobile-app/dist");

    println!("cargo:rerun-if-changed={}", dist_dir.display());
    println!(
        "cargo:rerun-if-changed={}",
        dist_dir.join("index.html").display()
    );

    let mut entries: Vec<(String, PathBuf)> = Vec::new();
    let has_build = dist_dir.join("index.html").is_file();
    if has_build {
        collect_dist_files(&dist_dir, &dist_dir, &mut entries);
        entries.sort_by(|a, b| a.0.cmp(&b.0));
    }

    let mut generated = String::new();
    generated.push_str(&format!(
        "pub const EMBEDDED_MOBILE_WEB_HAS_BUILD: bool = {};\n",
        if has_build && !entries.is_empty() {
            "true"
        } else {
            "false"
        }
    ));
    generated.push_str("pub const EMBEDDED_MOBILE_WEB_ASSETS: &[(&str, &[u8])] = &[\n");
    for (rel_path, abs_path) in &entries {
        let canonical = std::fs::canonicalize(abs_path).unwrap_or_else(|_| abs_path.clone());
        generated.push_str(&format!(
            "    ({rel_path:?}, include_bytes!({:?})),\n",
            canonical.to_string_lossy()
        ));
    }
    generated.push_str("];\n");

    let target_file = out_dir.join("mobile_web_assets.rs");
    if std::fs::read_to_string(&target_file).ok().as_deref() != Some(generated.as_str()) {
        std::fs::write(&target_file, generated)
            .expect("failed to write generated mobile_web_assets.rs");
    }
}

fn collect_dist_files(root: &Path, dir: &Path, out: &mut Vec<(String, PathBuf)>) {
    println!("cargo:rerun-if-changed={}", dir.display());
    let Ok(read_dir) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in read_dir.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if name == ".DS_Store" || name == "Thumbs.db" {
            continue;
        }
        if path.is_dir() {
            collect_dist_files(root, &path, out);
        } else if path.is_file() {
            println!("cargo:rerun-if-changed={}", path.display());
            if let Ok(rel) = path.strip_prefix(root) {
                let rel_posix = rel
                    .components()
                    .map(|c| c.as_os_str().to_string_lossy().into_owned())
                    .collect::<Vec<_>>()
                    .join("/");
                if !rel_posix.is_empty() {
                    out.push((rel_posix, path));
                }
            }
        }
    }
}
