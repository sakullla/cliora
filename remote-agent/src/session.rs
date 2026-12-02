use crate::paths::HostEnv;
use crate::protocol::{RpcError, RpcResponse};
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use std::{
    fs, io,
    path::{Path, PathBuf},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub id: String,
    pub kind: String,
    pub tool_id: String,
    pub directory: String,
    pub mode: String,
    pub native_id: Option<String>,
    pub started_at: i64,
    pub controlled: bool,
}

fn private_directory(env: &HostEnv) -> io::Result<PathBuf> {
    let path = env.home.join(".cliora").join("sessions");
    if crate::paths::path_is_symlink_or_reparse(&env.home.join(".cliora"))?
        || crate::paths::path_is_symlink_or_reparse(&path)?
    {
        return Err(io::Error::other("Invalid session directory"));
    }
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.recursive(true).create(&path)?;
    let meta = fs::symlink_metadata(&path)?;
    if !meta.is_dir() {
        return Err(io::Error::other("Invalid session directory"));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.uid() != unsafe { libc::geteuid() } || meta.mode() & 0o077 != 0 {
            return Err(io::Error::other(
                "Session directory must be private to the SSH user",
            ));
        }
    }
    #[cfg(windows)]
    {
        crate::windows_security::restrict(&path, true).map_err(io::Error::other)?;
    }
    Ok(path)
}

fn catalog(dir: &Path) -> Result<Connection, Box<dyn std::error::Error>> {
    let db = Connection::open(dir.join("catalog.db"))?;
    db.busy_timeout(Duration::from_secs(5))?;
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, tool TEXT NOT NULL, directory TEXT NOT NULL,
        mode TEXT NOT NULL, native TEXT, started INTEGER NOT NULL)",
    )?;
    Ok(db)
}

pub(crate) fn record(
    dir: &Path,
    kind: &str,
    id: &str,
    args: &[String],
    native: Option<&str>,
) -> Result<(), Box<dyn std::error::Error>> {
    let [tool, directory, mode] = args else {
        return Err("Invalid session metadata".into());
    };
    if tool.is_empty()
        || tool.len() > 256
        || directory.is_empty()
        || directory.contains(char::is_control)
        || !matches!(mode.as_str(), "normal" | "yolo")
    {
        return Err("Invalid session metadata".into());
    }
    let now = SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis() as i64;
    let db = catalog(dir)?;
    let changed = db.execute("INSERT INTO sessions VALUES(?1,?2,?3,?4,?5,?6,?7) ON CONFLICT(id) DO UPDATE SET native=COALESCE(excluded.native,sessions.native)
        WHERE sessions.kind=excluded.kind AND sessions.tool=excluded.tool AND sessions.directory=excluded.directory AND sessions.mode=excluded.mode",
        params![id, kind, tool, directory, mode, native, now])?;
    if changed != 1 {
        return Err("Session identity already belongs to another project".into());
    }
    Ok(())
}

pub(crate) fn forget(dir: &Path, id: &str) -> Result<(), Box<dyn std::error::Error>> {
    catalog(dir)?.execute("DELETE FROM sessions WHERE id=?1", [id])?;
    Ok(())
}

fn valid_id(kind: &str, id: &str) -> bool {
    match kind {
        "acp" => uuid::Uuid::parse_str(id).is_ok_and(|key| key.to_string() == id),
        "terminal" => {
            id.starts_with("cliora-")
                && id.len() <= 200
                && id
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
        }
        _ => false,
    }
}

pub fn list(env: &HostEnv) -> Result<RpcResponse, RpcError> {
    let read = || -> Result<Vec<Entry>, Box<dyn std::error::Error>> {
        let dir = private_directory(env)?;
        let db = catalog(&dir)?;
        let mut query = db.prepare(
            "SELECT id,kind,tool,directory,mode,native,started FROM sessions ORDER BY started DESC",
        )?;
        let mut entries = query
            .query_map([], |r| {
                Ok(Entry {
                    id: r.get(0)?,
                    kind: r.get(1)?,
                    tool_id: r.get(2)?,
                    directory: r.get(3)?,
                    mode: r.get(4)?,
                    native_id: r.get(5)?,
                    controlled: false,
                    started_at: r.get(6)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        entries.retain_mut(|item| {
            if !valid_id(&item.kind, &item.id) {
                return false;
            }
            let lease = fs::File::open(dir.join(format!("{}.controller", item.id)));
            item.controlled = match lease {
                Ok(file) => file.try_lock().is_err(),
                Err(error) => error.kind() != io::ErrorKind::NotFound,
            };
            if item.controlled {
                return true;
            }
            #[cfg(unix)]
            if item.kind == "acp" {
                return socket_path(&item.id).exists();
            }
            terminal_presence(env, &dir, &item.id) != "absent"
        });
        Ok(entries)
    };
    RpcResponse::json(read().map_err(|err| RpcError::new("session_catalog", err.to_string()))?)
}

pub fn run(args: &[String]) -> Result<i32, Box<dyn std::error::Error>> {
    let [kind, action, id, rest @ ..] = args else {
        return Err("Missing session operation".into());
    };
    if !valid_id(kind, id) {
        return Err("Invalid remote session identity".into());
    }
    let dir = private_directory(&HostEnv::detect())?;
    if kind == "acp" && action == "bind" {
        let [native, metadata @ ..] = rest else {
            return Err("Missing native identity".into());
        };
        record(&dir, kind, id, metadata, Some(native))?;
        return Ok(0);
    }
    if kind == "acp" && action == "forget" {
        forget(&dir, id)?;
        return Ok(0);
    }
    #[cfg(unix)]
    if kind == "acp" && action == "owner" {
        return acp_owner(id, &dir);
    }
    #[cfg(windows)]
    if kind == "terminal" && matches!(action.as_str(), "owner" | "end" | "probe") {
        return crate::windows_terminal::run(action, id, rest, &dir);
    }
    #[cfg(unix)]
    if matches!(kind.as_str(), "terminal" | "acp") && action == "record" {
        return Ok(std::process::Command::new("python3")
            .args([
                "-I",
                "-c",
                include_str!("twiglane_review_metadata.py"),
                "record",
                id,
            ])
            .status()?
            .code()
            .unwrap_or(1));
    }
    if kind == "terminal" && action == "end" {
        return operate(kind, action, id, rest, &dir);
    }
    if matches!(action.as_str(), "create" | "attach" | "end") {
        let lease = fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(dir.join(format!("{id}.controller")))?;
        lease
            .try_lock()
            .map_err(|_| "Another desktop controls this session")?;
        return operate(kind, action, id, rest, &dir);
    }
    #[cfg(unix)]
    if kind == "terminal" && action == "probe" {
        return shell_status(&format!(
            "{}; cliora_probe",
            crate::session_mux::remote_mux_probe(id)
        ));
    }
    Err("Unknown session operation".into())
}

#[cfg(unix)]
fn shell_status(command: &str) -> Result<i32, Box<dyn std::error::Error>> {
    Ok(std::process::Command::new("sh")
        .args(["-c", command])
        .status()?
        .code()
        .unwrap_or(1))
}

fn operate(
    kind: &str,
    action: &str,
    id: &str,
    args: &[String],
    dir: &Path,
) -> Result<i32, Box<dyn std::error::Error>> {
    if kind == "acp" {
        #[cfg(unix)]
        return acp_bridge(action, id, args);
        #[cfg(not(unix))]
        return Err("ACP hosting requires a POSIX target".into());
    }
    #[cfg(windows)]
    {
        crate::windows_terminal::run(action, id, args, dir)
    }
    #[cfg(unix)]
    {
        let command = match action {
            "create" => {
                let [tool, directory, mode, line] = args else {
                    return Err("Missing terminal launch arguments".into());
                };
                record(
                    dir,
                    kind,
                    id,
                    &[tool.clone(), directory.clone(), mode.clone()],
                    None,
                )?;
                crate::session_mux::create(directory, id, line)
            }
            "attach" => crate::session_mux::remote_reattach_command(id),
            "end" => crate::session_mux::remote_end_command(id),
            _ => return Err("Unknown terminal operation".into()),
        };
        let code = shell_status(&command)?;
        let absent = (action == "end" && code == 0)
            || (action != "end"
                && shell_status(&format!(
                    "{}; cliora_probe",
                    crate::session_mux::remote_mux_probe(id)
                ))? == 1);
        if absent {
            forget(dir, id)?;
        }
        Ok(code)
    }
}

#[cfg(unix)]
fn socket_path(id: &str) -> PathBuf {
    Path::new("/tmp")
        .join(format!("cliora-acp-{}", unsafe { libc::geteuid() }))
        .join(id)
}

#[cfg(unix)]
fn acp_owner(id: &str, dir: &Path) -> Result<i32, Box<dyn std::error::Error>> {
    let status = std::process::Command::new("python3")
        .args(["-I", "-c", include_str!("acp_owner.py"), "owner", id])
        .env("CLIORA_SESSION_KERNEL", std::env::current_exe()?)
        .status()?;
    // Only the process that acquired the socket removes its own catalog record.
    if !socket_path(id).exists() {
        forget(dir, id)?;
    }
    Ok(status.code().unwrap_or(1))
}

#[cfg(unix)]
fn acp_bridge(action: &str, id: &str, args: &[String]) -> Result<i32, Box<dyn std::error::Error>> {
    use std::{
        io::{BufRead, Write},
        net::Shutdown,
        os::unix::{net::UnixStream, process::CommandExt},
        process::{Command, Stdio},
    };
    if action == "create" {
        let [tool, directory, mode, line] = args else {
            return Err("Missing ACP launch arguments".into());
        };
        // Record the worktree baseline before starting the ACP owner so remote
        // Twiglane reviews capture the session's initial checkout and HEAD.
        let _ = Command::new("python3")
            .args([
                "-I",
                "-c",
                include_str!("twiglane_review_metadata.py"),
                "record",
                id,
            ])
            .current_dir(directory)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
        let mut cmd = Command::new(std::env::current_exe()?);
        cmd.args(["--session", "acp", "owner", id])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        unsafe {
            cmd.pre_exec(|| {
                if libc::setsid() < 0 {
                    Err(io::Error::last_os_error())
                } else {
                    Ok(())
                }
            });
        }
        let mut child = cmd.spawn()?;
        serde_json::to_writer(
            child.stdin.take().ok_or("Owner input unavailable")?,
            &serde_json::json!({"metadata":[tool,directory,mode],"command":line}),
        )?;
        let mut ready = String::new();
        io::BufReader::new(child.stdout.take().ok_or("Owner output unavailable")?)
            .read_line(&mut ready)?;
        if ready.trim() != "ready" {
            let _ = child.wait();
            return Err(
                "Remote ACP owner could not start (check python3 and project launch settings)"
                    .into(),
            );
        }
    }
    let path = socket_path(id);
    use std::os::unix::fs::{FileTypeExt, MetadataExt};
    for (candidate, directory) in [
        (path.parent().expect("socket directory"), true),
        (&path, false),
    ] {
        match fs::symlink_metadata(candidate) {
            Ok(meta)
                if meta.uid() == unsafe { libc::geteuid() }
                    && meta.mode() & 0o077 == 0
                    && (if directory {
                        meta.is_dir()
                    } else {
                        meta.file_type().is_socket()
                    }) => {}
            Err(err) if action == "end" && err.kind() == io::ErrorKind::NotFound => return Ok(0),
            _ => return Err("Invalid or unavailable ACP session socket".into()),
        }
    }
    let mut socket = match UnixStream::connect(&path) {
        Ok(socket) => socket,
        Err(err)
            if action == "end"
                && matches!(
                    err.kind(),
                    io::ErrorKind::NotFound | io::ErrorKind::ConnectionRefused
                ) =>
        {
            return Ok(0)
        }
        Err(err) => return Err(err.into()),
    };
    if action == "end" {
        socket.write_all(b"{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"_cliora/end\"}\n")?;
        let mut reply = String::new();
        socket.set_read_timeout(Some(Duration::from_secs(5)))?;
        io::BufReader::new(socket).read_line(&mut reply)?;
        if serde_json::from_str::<serde_json::Value>(&reply)?["result"] != serde_json::json!({}) {
            return Err("Remote end was not acknowledged".into());
        }
    } else {
        let mut input = socket.try_clone()?;
        std::thread::spawn(move || {
            let _ = relay_frames(io::stdin().lock(), &mut input);
            let _ = input.shutdown(Shutdown::Write);
        });
        relay_frames(socket, io::stdout().lock())?;
    }
    Ok(0)
}

/// Flush short ACP messages immediately, including the very first handshake.
#[cfg(unix)]
fn relay_frames(mut from: impl io::Read, mut to: impl io::Write) -> io::Result<()> {
    let mut buf = [0u8; 8192];
    loop {
        let n = match from.read(&mut buf) {
            Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
            result => result?,
        };
        if n == 0 {
            return Ok(());
        }
        to.write_all(&buf[..n])?;
        to.flush()?;
    }
}

/// Only reached after the ACP host has checked its live session grant.
pub(crate) fn write_text(params: serde_json::Value, data: &[u8]) -> Result<RpcResponse, RpcError> {
    use std::io::Write;
    let path = params["path"]
        .as_str()
        .map(Path::new)
        .filter(|p| p.is_absolute())
        .ok_or_else(|| RpcError::invalid_request("Expected an absolute target path"))?;
    let parent = path
        .parent()
        .ok_or_else(|| RpcError::invalid_request("Expected a file path"))?;
    let write = || -> io::Result<()> {
        let mut tmp = tempfile::NamedTempFile::new_in(parent)?;
        tmp.write_all(data)?;
        tmp.as_file().sync_all()?;
        tmp.persist(path)?;
        Ok(())
    };
    write().map_err(|err| RpcError::new("session_write_failed", err.to_string()))?;
    RpcResponse::json(serde_json::json!({}))
}

fn terminal_presence(env: &HostEnv, dir: &Path, id: &str) -> &'static str {
    #[cfg(unix)]
    let code = {
        let _ = dir;
        std::process::Command::new("sh")
            .args([
                "-c",
                &format!("{}; cliora_probe", crate::session_mux::remote_mux_probe(id)),
            ])
            .env("HOME", &env.home)
            .output()
            .ok()
            .and_then(|out| out.status.code())
    };
    #[cfg(windows)]
    let code = {
        let _ = env;
        crate::windows_terminal::run("probe", id, &[], dir).ok()
    };
    match code {
        Some(0) => "present",
        Some(1) => "absent",
        _ => "unknown",
    }
}

pub(crate) fn presence(
    env: &HostEnv,
    params: serde_json::Value,
    cancel: &crate::server::CancelToken,
) -> Result<RpcResponse, RpcError> {
    let ids: Vec<String> = serde_json::from_value(params["ids"].clone())
        .map_err(|_| RpcError::invalid_request("Expected session ids"))?;
    if ids.len() > 512 || ids.iter().any(|id| !valid_id("terminal", id)) {
        return Err(RpcError::invalid_request("Invalid terminal identities"));
    }
    let dir =
        private_directory(env).map_err(|e| RpcError::new("session_catalog", e.to_string()))?;
    let mut states = std::collections::BTreeMap::new();
    for id in ids {
        cancel.check()?;
        let state = terminal_presence(env, &dir, &id);
        states.insert(id, state);
    }
    RpcResponse::json(states)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn invalid_catalog_id_cannot_enter_a_mux_command() {
        for id in [
            "",
            "cliora-a;exit",
            "cliora-test\n",
            "cliora-$(whoami)",
            "../cliora-nested",
        ] {
            assert!(!valid_id("terminal", id));
        }
    }

    #[cfg(unix)]
    #[test]
    fn presence_distinguishes_exact_absence_and_probe_errors() {
        use std::os::unix::fs::PermissionsExt;
        let temp = tempfile::tempdir().unwrap();
        let mut env = HostEnv::detect();
        env.home = temp.path().into();
        let bin = env.home.join("bin");
        fs::create_dir(&bin).unwrap();
        let tmux = bin.join("tmux");
        let screen = bin.join("screen");
        fs::write(&screen, "#!/bin/sh\nexit 0\n").unwrap();
        fs::write(&tmux, "#!/bin/sh\necho cliora-existing\n").unwrap();
        for path in [&screen, &tmux] {
            fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
        }
        assert_eq!(
            terminal_presence(&env, temp.path(), "cliora-existing"),
            "present"
        );
        assert_eq!(
            terminal_presence(&env, temp.path(), "cliora-exist"),
            "absent"
        );
        fs::write(&tmux, "#!/bin/sh\nexit 127\n").unwrap();
        assert_eq!(
            terminal_presence(&env, temp.path(), "cliora-existing"),
            "unknown"
        );
    }
}
