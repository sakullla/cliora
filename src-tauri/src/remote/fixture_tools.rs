//! Test-only adapters for the production Linux/GNU transaction contract on macOS.
//! The lock uses the actual kernel flock; metadata comes from lstat, never a no-op.

pub(super) fn bootstrap() -> String {
    #[cfg(target_os = "macos")]
    {
        use base64::Engine;
        let mut script=String::from("umask 077\nmkdir -p \"$HOME/.local/bin\" || exit 90\nchmod 700 \"$HOME/.local\" \"$HOME/.local/bin\" || exit 90\n");
        for (name, text) in [("flock", FLOCK), ("stat", STAT)] {
            let encoded = base64::engine::general_purpose::STANDARD.encode(text);
            script.push_str(&format!("printf '%s' '{encoded}' | base64 -d > \"$HOME/.local/bin/{name}\" || exit 90\nchmod 700 \"$HOME/.local/bin/{name}\" || exit 90\n"));
        }
        script.push_str("export PATH=\"$HOME/.local/bin:$HOME/bin:$PATH\"\n");
        script
    }
    #[cfg(not(target_os = "macos"))]
    {
        String::new()
    }
}

/// Fault wrappers must delegate to the actual host tool, not an absent /usr/bin
/// path on macOS. This changes only the local fixture, never remote production.
pub(super) fn adapt_fault_tool(name: &str, text: &str) -> String {
    #[cfg(target_os = "macos")]
    {
        let native = std::env::var_os("PATH")
            .into_iter()
            .flat_map(|paths| std::env::split_paths(&paths).collect::<Vec<_>>())
            .map(|directory| directory.join(name))
            .find(|path| path.is_file())
            .expect("native fixture tool exists");
        text.replace(
            &format!("exec /usr/bin/{name} "),
            &format!("exec {} ", super::shell_quote(&native.to_string_lossy())),
        )
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = name;
        text.to_owned()
    }
}

#[cfg(target_os = "macos")]
const FLOCK: &str = r#"#!/usr/bin/python3
import errno, fcntl, math, sys, time
try:
    args=sys.argv[1:]
    if len(args)!=3 or args[0]!='-w': raise ValueError('expected -w timeout fd')
    seconds=float(args[1]); fd=int(args[2])
    if not math.isfinite(seconds) or seconds<0 or fd<0: raise ValueError('invalid timeout or fd')
    deadline=time.monotonic()+seconds
    while True:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX|fcntl.LOCK_NB)
            break
        except OSError as error:
            if error.errno not in (errno.EACCES,errno.EAGAIN): raise
            if time.monotonic()>=deadline: sys.exit(1)
            time.sleep(min(0.01,max(0,deadline-time.monotonic())))
except (OSError,ValueError) as error:
    print('fixture flock: '+str(error),file=sys.stderr)
    sys.exit(1)
"#;
#[cfg(target_os = "macos")]
const STAT: &str = r#"#!/usr/bin/python3
import os, stat, sys
try:
    args=sys.argv[1:]
    if len(args)<3 or args[0]!='-c': raise ValueError('expected -c format [--] path')
    format=args[1]; paths=args[2:]
    if paths and paths[0]=='--': paths=paths[1:]
    if len(paths)!=1 or format not in ('%u:%h','%u','%h','%a'): raise ValueError('unsupported stat request')
    info=os.lstat(paths[0])
    values={'%u:%h':str(info.st_uid)+':'+str(info.st_nlink),'%u':str(info.st_uid),'%h':str(info.st_nlink),'%a':oct(stat.S_IMODE(info.st_mode))[2:]}
    print(values[format])
except (OSError,ValueError) as error:
    print('fixture stat: '+str(error),file=sys.stderr)
    sys.exit(1)
"#;

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Write};
    use std::os::unix::fs::{MetadataExt, PermissionsExt};
    use std::process::{Command, Stdio};
    fn run(home: &std::path::Path, script: &str) -> std::process::Output {
        Command::new("sh")
            .args(["-c", script])
            .env("HOME", home)
            .output()
            .unwrap()
    }
    fn setup(home: &std::path::Path) {
        let output = run(home, &bootstrap());
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
}

/// Windows runs the POSIX fixtures through WSL's default distribution. The
/// transaction and upload fixtures need the GNU/Linux contract (GNU tools at
/// /usr/bin, `flock`) and the Windows drives mounted under /mnt; Docker Desktop's
/// BusyBox distribution has neither. Report SKIP instead of failing on an
/// unsuitable host; native acceptance remains required there.
pub(super) fn gnu_wsl_fixture(test: &str) -> bool {
    #[cfg(windows)]
    {
        static AVAILABLE: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
        let available = *AVAILABLE.get_or_init(|| {
            let mut command = std::process::Command::new("wsl.exe");
            command.args([
                "--exec", "sh", "-c",
                "test -x /usr/bin/mv && command -v flock >/dev/null && test -d /mnt/c",
            ]);
            super::hide_console_window(&mut command);
            command.output().is_ok_and(|output| output.status.success())
        });
        if !available {
            eprintln!("SKIP {test}: the default WSL distribution is not GNU/Linux with /mnt drives; set one as default to run it");
        }
        available
    }
    #[cfg(not(windows))]
    {
        let _ = test;
        true
    }
}
