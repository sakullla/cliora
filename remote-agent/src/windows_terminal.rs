//! A per-user ConPTY remains attached to the remote owner across SSH connections.
use crate::{cli_ops::WindowsJobGuard, session, windows_security};
use portable_pty::{native_pty_system, CommandBuilder, PtySize};
use sha2::{Digest, Sha256};
use std::{
    collections::VecDeque,
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    os::windows::process::CommandExt,
    path::Path,
    process::{Command, Stdio},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::windows::named_pipe::ServerOptions,
    sync::{broadcast, watch},
};
use windows_sys::Win32::System::Console::*;

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
type History = (VecDeque<Arc<[u8]>>, usize, broadcast::Sender<Arc<[u8]>>);

fn pipe(id: &str) -> Result<String> {
    let hash = crate::tx::encode_hex(&Sha256::digest(windows_security::current_sid()?.as_bytes()));
    Ok(format!(r"\\.\pipe\cliora-session-{hash}-{id}"))
}

fn owner_file(dir: &Path, id: &str) -> io::Result<File> {
    OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(dir.join(format!("{id}.owner")))
}

fn alive(dir: &Path, id: &str) -> Result<bool> {
    if !dir.join(format!("{id}.owner")).try_exists()? {
        return Ok(false);
    }
    match owner_file(dir, id)?.try_lock() {
        Ok(()) => Ok(false),
        Err(std::fs::TryLockError::WouldBlock) => Ok(true),
        Err(err) => Err(err.into()),
    }
}

pub(crate) fn run(action: &str, id: &str, args: &[String], dir: &Path) -> Result<i32> {
    let end = dir.join(format!("{id}.end"));
    match action {
        "probe" => return Ok(if alive(dir, id)? { 0 } else { 1 }),
        "end" => {
            if alive(dir, id)? {
                File::create(&end)?;
                let deadline = Instant::now() + Duration::from_secs(6);
                while alive(dir, id)? {
                    if Instant::now() >= deadline {
                        return Err("Remote terminal has not confirmed exit".into());
                    }
                    std::thread::sleep(Duration::from_millis(40));
                }
            }
            println!("CLIORA_REMOTE_ABSENT:{id}");
            return Ok(0);
        }
        "owner" => {
            let owner = owner_file(dir, id)?;
            owner
                .try_lock()
                .map_err(|_| "Terminal identity is already active")?;
            if end.exists() {
                fs::remove_file(&end)?;
            }
            let args: Vec<String> = serde_json::from_reader(io::stdin().lock())?;
            let result = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()?
                .block_on(serve(id, &args, dir, &end));
            session::forget(dir, id)?;
            return result;
        }
        "create" => {
            let mut start = Command::new(std::env::current_exe()?);
            start
                .args(["--session", "terminal", "owner", id])
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null());
            use windows_sys::Win32::System::Threading::{
                CREATE_BREAKAWAY_FROM_JOB, CREATE_NEW_PROCESS_GROUP, DETACHED_PROCESS,
            };
            let flags = CREATE_NEW_PROCESS_GROUP | DETACHED_PROCESS;
            let mut child = match start
                .creation_flags(flags | CREATE_BREAKAWAY_FROM_JOB)
                .spawn()
            {
                Err(err) if err.kind() == io::ErrorKind::PermissionDenied => {
                    start.creation_flags(flags).spawn()?
                }
                other => other?,
            };
            serde_json::to_writer(child.stdin.take().ok_or("Owner input unavailable")?, args)?;
            let mut ready = [0u8; 1];
            child
                .stdout
                .take()
                .ok_or("Owner output unavailable")?
                .read_exact(&mut ready)?;
            if ready != [1] {
                return Err("Terminal owner did not start".into());
            }
        }
        "attach" => {}
        _ => return Err("Unknown Windows terminal operation".into()),
    }
    if !alive(dir, id)? {
        print!("\x1b]777;cliora;{id};ended\x07");
        return Ok(44);
    }
    let _console = RawConsole::new();
    let name = pipe(id)?;
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?
        .block_on(bridge(&name, id))?;
    Ok(0)
}

enum Input {
    Bytes(Vec<u8>),
    Size(u16, u16),
    Detach,
}

async fn bridge(name: &str, id: &str) -> io::Result<()> {
    use tokio::net::windows::named_pipe::ClientOptions;
    let mut pipe = ClientOptions::new()
        .security_qos_flags(windows_sys::Win32::Storage::FileSystem::SECURITY_IDENTIFICATION)
        .open(name)?;
    let (mut from, mut to) = tokio::io::split(&mut pipe);
    let (input, mut events) = tokio::sync::mpsc::channel(32);
    let keyboard = input.clone();
    std::thread::spawn(move || {
        let mut data = [0u8; 8192];
        let mut from = io::stdin().lock();
        while let Ok(n) = from.read(&mut data) {
            if n == 0 {
                break;
            }
            if keyboard
                .blocking_send(Input::Bytes(data[..n].to_vec()))
                .is_err()
            {
                return;
            }
        }
        let _ = keyboard.blocking_send(Input::Detach);
    });
    std::thread::spawn(move || {
        let mut previous = (0, 0);
        while !input.is_closed() {
            if let Some(size) = console_size() {
                if size != previous && input.blocking_send(Input::Size(size.0, size.1)).is_err() {
                    return;
                }
                previous = size;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    });
    print!("\x1b]777;cliora;{id};ready\x07");
    io::stdout().flush()?;
    let send = async {
        while let Some(event) = events.recv().await {
            let (kind, bytes) = match event {
                Input::Bytes(data) => (1, data),
                Input::Size(cols, rows) => (2, [cols.to_be_bytes(), rows.to_be_bytes()].concat()),
                Input::Detach => (3, Vec::new()),
            };
            to.write_u8(kind).await?;
            to.write_u32(bytes.len() as u32).await?;
            to.write_all(&bytes).await?;
            if kind == 3 {
                break;
            }
        }
        Ok::<_, io::Error>(())
    };
    let receive = async {
        let mut data = [0u8; 8192];
        loop {
            match from.read(&mut data).await {
                Ok(0) => break,
                Ok(n) => {
                    let mut out = io::stdout().lock();
                    out.write_all(&data[..n])?;
                    out.flush()?;
                }
                Err(err)
                    if matches!(
                        err.kind(),
                        io::ErrorKind::BrokenPipe | io::ErrorKind::ConnectionReset
                    ) =>
                {
                    break
                }
                Err(err) => return Err(err),
            }
        }
        Ok(())
    };
    tokio::select! { result=send=>result, result=receive=>result }
}

async fn serve(id: &str, args: &[String], dir: &Path, end: &Path) -> Result<i32> {
    let [tool, cwd, mode, request] = args else {
        return Err("Incomplete terminal launch".into());
    };
    let pair = native_pty_system().openpty(PtySize {
        rows: 24,
        cols: 80,
        pixel_width: 0,
        pixel_height: 0,
    })?;
    let descriptor = windows_security::pipe_security()?;
    let mut server = unsafe {
        ServerOptions::new()
            .first_pipe_instance(true)
            .reject_remote_clients(true)
            .create_with_security_attributes_raw(
                pipe(id)?,
                (&descriptor.attributes() as *const _ as *mut std::ffi::c_void).cast(),
            )?
    };
    let mut cmd = CommandBuilder::new("python.exe");
    cmd.args([
        "-I",
        "-c",
        include_str!("twiglane_review_metadata.py"),
        "launch",
        request,
    ]);
    cmd.cwd(cwd);
    let mut child = pair.slave.spawn_command(cmd)?;
    drop(pair.slave);
    let job = child
        .as_raw_handle()
        .and_then(WindowsJobGuard::attach_handle);
    if job.is_none() {
        let _ = child.kill();
        return Err("Unable to supervise terminal process tree".into());
    }
    let _job = job;
    let mut reader = pair.master.try_clone_reader()?;
    let writer = Arc::new(Mutex::new(pair.master.take_writer()?));
    let bootstrap_input = writer.clone();
    let (tx, _) = broadcast::channel(256);
    let history: Arc<Mutex<History>> = Arc::new(Mutex::new((VecDeque::new(), 0, tx)));
    let output = history.clone();
    let (closed, mut stopped) = watch::channel(false);
    std::thread::spawn(move || {
        let mut buf = [0u8; 8192];
        // The fresh ConPTY starts at (1,1). Older conhost versions wait for
        // this inherited-cursor response before starting the CLI.
        let mut prefix = Some(Vec::new());
        while let Ok(n) = reader.read(&mut buf) {
            if n == 0 {
                break;
            }
            let bytes: Arc<[u8]> = if let Some(mut first) = prefix.take() {
                first.extend_from_slice(&buf[..n]);
                let query = b"\x1b[6n";
                if first.len() < query.len() && query.starts_with(&first) {
                    prefix = Some(first);
                    continue;
                }
                if let Some(rest) = first.strip_prefix(query) {
                    let mut input = bootstrap_input.lock().unwrap_or_else(|e| e.into_inner());
                    let _ = input.write_all(b"\x1b[1;1R").and_then(|()| input.flush());
                    if rest.is_empty() {
                        continue;
                    }
                    Arc::from(rest)
                } else {
                    Arc::from(first)
                }
            } else {
                Arc::from(&buf[..n])
            };
            let mut h = output.lock().unwrap_or_else(|e| e.into_inner());
            h.1 += bytes.len();
            h.0.push_back(bytes.clone());
            while h.1 > 4 * 1024 * 1024 {
                if let Some(old) = h.0.pop_front() {
                    h.1 -= old.len();
                }
            }
            let _ = h.2.send(bytes);
        }
        let _ = closed.send(true);
    });
    session::record(
        dir,
        "terminal",
        id,
        &[tool.clone(), cwd.clone(), mode.clone()],
        None,
    )?;
    io::stdout().write_all(&[1])?;
    io::stdout().flush()?;
    let end_requested = async {
        loop {
            if end.exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(75)).await;
        }
    };
    tokio::pin!(end_requested);
    let done = async {
        loop {
            if *stopped.borrow() {
                break;
            }
            tokio::select! { result=server.connect()=>result?, _=stopped.changed()=>break }
            let (replay, mut updates) = {
                let h = history.lock().unwrap_or_else(|e| e.into_inner());
                (h.0.clone(), h.2.subscribe())
            };
            let (mut from, mut to) = tokio::io::split(&mut server);
            let input = async {
                loop {
                    let kind = from.read_u8().await?;
                    let size = from.read_u32().await? as usize;
                    if size > 8192 {
                        return Err(io::Error::other("Oversized input frame"));
                    }
                    let mut data = vec![0; size];
                    from.read_exact(&mut data).await?;
                    match (kind, data.as_slice()) {
                        (1, bytes) => {
                            let mut writer = writer.lock().unwrap_or_else(|e| e.into_inner());
                            writer.write_all(bytes)?;
                            writer.flush()?;
                        }
                        (2, [a, b, c, d]) => {
                            let size = PtySize {
                                cols: u16::from_be_bytes([*a, *b]).clamp(1, 500),
                                rows: u16::from_be_bytes([*c, *d]).clamp(1, 500),
                                pixel_width: 0,
                                pixel_height: 0,
                            };
                            pair.master.resize(size).map_err(io::Error::other)?;
                        }
                        (3, []) => return Ok(()),
                        _ => return Err(io::Error::other("Invalid input frame")),
                    }
                }
            };
            let output = async {
                for bytes in replay {
                    to.write_all(&bytes).await?;
                }
                while let Ok(bytes) = updates.recv().await {
                    to.write_all(&bytes).await?;
                }
                Ok::<_, io::Error>(())
            };
            tokio::select! { _=input=>{},_=output=>{},_=stopped.changed()=>break }
            server.disconnect()?;
        }
        Ok::<_, io::Error>(())
    };
    tokio::select! { result=done=>result?, _=&mut end_requested=>{} }
    let _ = child.kill();
    let _ = child.wait();
    Ok(0)
}

struct RawConsole(Vec<(windows_sys::Win32::Foundation::HANDLE, u32)>);
impl RawConsole {
    fn new() -> Self {
        let mut previous = Vec::new();
        unsafe {
            for (id, flags) in [
                (STD_INPUT_HANDLE, ENABLE_VIRTUAL_TERMINAL_INPUT),
                (
                    STD_OUTPUT_HANDLE,
                    ENABLE_PROCESSED_OUTPUT | ENABLE_VIRTUAL_TERMINAL_PROCESSING,
                ),
            ] {
                let h = GetStdHandle(id);
                let mut old = 0;
                if GetConsoleMode(h, &mut old) != 0 && SetConsoleMode(h, flags) != 0 {
                    previous.push((h, old));
                }
            }
        }
        Self(previous)
    }
}
impl Drop for RawConsole {
    fn drop(&mut self) {
        for (h, mode) in self.0.drain(..) {
            unsafe {
                SetConsoleMode(h, mode);
            }
        }
    }
}
fn console_size() -> Option<(u16, u16)> {
    unsafe {
        let mut info: CONSOLE_SCREEN_BUFFER_INFO = std::mem::zeroed();
        if GetConsoleScreenBufferInfo(GetStdHandle(STD_OUTPUT_HANDLE), &mut info) == 0 {
            return None;
        }
        Some((
            (info.srWindow.Right - info.srWindow.Left + 1) as u16,
            (info.srWindow.Bottom - info.srWindow.Top + 1) as u16,
        ))
    }
}
