//! The ACP terminal capability: commands an agent runs through the client.
//!
//! A command with arguments, or a single program name, never goes through a
//! shell: the program is resolved on the planned PATH and started directly,
//! with the agent's own environment (the same isolation its launch received,
//! its broker session included) plus the variables the agent passed. A Windows
//! batch file runs through the command interpreter exactly like an ACP entry
//! does.
//!
//! ADR-9 revision (user decision 2026-11-27): many agents send a whole command
//! line in `command` with no `args` (`echo ok`, `head -n 1 README.md`). When
//! `args` is empty, `command` contains whitespace and does not name a program
//! as a whole, the line runs through the system shell: `cmd /D /V:OFF /S /C
//! "<line>"` on Windows (the outer quotes are the only ones the host adds, and
//! `/S` strips exactly them, so the line reaches cmd verbatim and is parsed
//! once), `/bin/sh -c <line>` on Unix. Everything around the start is the same
//! for both paths: the out-of-directory approval, YOLO, the environment rules,
//! the output limit and the process-tree cleanup.
//!
//! A `rejects_system_program` entry only concerns the program an ACP entry
//! resolves to; a terminal's explicit program is resolved as before.
//!
//! Every command is a process tree the host can end: on Windows the child is
//! created suspended, placed in a kill-on-close job object and only then
//! resumed; on Unix it leads its own process group. Killing, releasing or
//! closing the session ends the whole tree. Standard output and standard error
//! are merged into one bounded buffer that drops its oldest text once it
//! exceeds the agent's byte limit, always on a character boundary. Output is
//! decoded as UTF-8; on Windows a stream that turns out not to be UTF-8 is read
//! in the system ANSI code page, so cmd output on a Chinese system stays legible.
//!
//! An agent that runs commands itself (not through `terminal/create`) may
//! still describe them on its tool calls with `_meta.terminal_info`,
//! `_meta.terminal_output` and `_meta.terminal_exit`. The host keeps such a
//! terminal as a read-only, agent-owned record: it has no process here, takes
//! no live slot, answers no terminal request and cannot be stopped; its output
//! keeps the same bounded tail and its record the same released retention.
//! Only the protocol fields decide this, never the agent's identity. When the
//! tool call that embeds such a record completes or fails without a
//! `terminal_exit`, the record is released with no exit status.
//!
//! A record dropped past the retention bound leaves its id in a bounded
//! omitted list, so a card that still names it says the output was omitted
//! instead of claiming the command printed nothing.

use std::collections::VecDeque;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Child, Stdio};
use std::sync::mpsc::channel;
use std::sync::Arc;
use std::time::Duration;

use serde::Serialize;
use serde_json::{json, Value};

use super::access::AccessKind;
use super::timeline::{AcpToolCall, AcpToolContent};
use super::{guard, AcpUpdate, Session};
use crate::safe_fs::Expect;

/// Live terminals one session may hold at a time.
pub const MAX_TERMINALS: usize = 16;
/// Output kept when the agent names no limit.
pub const DEFAULT_OUTPUT_BYTES: usize = 1024 * 1024;
/// The host's own ceiling on any terminal's output.
pub const MAX_OUTPUT_BYTES: usize = 4 * 1024 * 1024;
/// Released terminals whose output stays visible in the conversation.
pub(crate) const MAX_RELEASED: usize = 32;
/// Retained characters of a command line or working directory.
const MAX_LABEL_CHARS: usize = 2_000;
/// How long the exit report waits for the output pipes to drain after the
/// process itself exited (a descendant may still hold them).
const DRAIN_WAIT: Duration = Duration::from_secs(2);
/// Retained characters of an agent-owned terminal id, the same bound a tool
/// call's terminal content keeps.
const MAX_TERMINAL_ID_CHARS: usize = 200;
/// Ids of dropped terminal records the snapshot still reports as omitted. Ids
/// no timeline item names any more leave the list first (see
/// `Terminals::retain_omitted`); this is only the hard ceiling.
pub(crate) const MAX_OMITTED: usize = 1_024;
/// The refusal for a terminal request on an agent-owned record.
const AGENT_OWNED: &str = "该终端由 agent 自行运行，Cliora 只能显示其输出，不能操作或终止";

/// How a terminal's command ended.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AcpTerminalExit {
    pub exit_code: Option<i32>,
    pub signal: Option<String>,
}

/// One terminal as the conversation shows it. The output is the bounded tail
/// the agent can also read.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AcpTerminal {
    pub terminal_id: String,
    /// The command line, for display.
    pub command: String,
    pub cwd: String,
    pub output: String,
    /// Older output was dropped to stay within the byte limit.
    pub truncated: bool,
    /// None while the command runs.
    pub exit_status: Option<AcpTerminalExit>,
    /// The agent released the terminal (or the session ended); its id no
    /// longer answers terminal requests, but its output stays visible.
    pub released: bool,
    pub subagent: Option<String>,
    /// The agent ran the command itself and reported it through `_meta`; the
    /// host only shows it and cannot stop it.
    pub agent_owned: bool,
    /// The agent published `cancel` for this terminal object: only then may the
    /// user ask the agent to stop it. A later update that drops the capability
    /// clears it, and the action disappears at once.
    pub cancel: bool,
}

/// The handle that ends a terminal's process tree.
struct Tree {
    #[cfg(windows)]
    job: std::sync::Mutex<Option<crate::session_host::process_tree::Job>>,
    #[cfg(unix)]
    pid: u32,
}

impl Tree {
    /// End every process of the tree. Returns once the tree is gone (Windows
    /// waits for the job to drain) or the signal was delivered (Unix).
    fn kill(&self) {
        #[cfg(windows)]
        if let Some(job) = guard(&self.job).as_ref() {
            let _ = job.terminate_and_wait();
        }
        #[cfg(unix)]
        let _ = crate::background_process::kill_process_group(self.pid);
    }

    /// End the tree for good. The job handle itself closes when the last
    /// reference goes, and kill-on-close ends anything that started since.
    fn close(&self) {
        self.kill();
    }

    #[cfg(test)]
    fn alive(&self) -> bool {
        #[cfg(windows)]
        {
            guard(&self.job).as_ref().and_then(|job| job.active_processes()).unwrap_or(0) > 0
        }
        #[cfg(unix)]
        {
            crate::background_process::command("/bin/kill")
                .args(["-0", "--", &format!("-{}", self.pid)])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .is_ok_and(|status| status.success())
        }
    }
}

struct Entry {
    state: AcpTerminal,
    limit: usize,
    tree: Option<Arc<Tree>>,
    /// Bytes of a display terminal's last chunk that ended mid-character: they
    /// wait for the next chunk instead of becoming a replacement character.
    carry: Vec<u8>,
    /// Fallback console code page selected once a display stream emits non-UTF-8
    /// bytes on Windows; `None` while the stream remains valid UTF-8.
    code_page: Option<u32>,
}

/// Every terminal of one session.
#[derive(Default)]
pub(crate) struct Terminals {
    entries: VecDeque<Entry>,
    next: u64,
    /// Ids of records `prune` dropped, oldest first, bounded by `MAX_OMITTED`.
    omitted: VecDeque<String>,
}

impl Terminals {
    pub fn states(&self) -> Vec<AcpTerminal> {
        self.entries.iter().map(|entry| entry.state.clone()).collect()
    }

    fn get_mut(&mut self, id: &str) -> Option<&mut Entry> {
        self.entries.iter_mut().find(|entry| entry.state.terminal_id == id)
    }

    /// Terminals whose process the host runs: an agent-owned record has none.
    fn live(&self) -> usize {
        self.entries.iter().filter(|entry| !entry.state.released && !entry.state.agent_owned).count()
    }

    /// Ids of dropped records that a card may still name.
    pub fn omitted_ids(&self) -> Vec<String> {
        self.omitted.iter().cloned().collect()
    }

    /// Keep only the omitted ids some timeline item still names: once its card
    /// is trimmed from the timeline, nobody asks about a dropped record.
    pub fn retain_omitted(&mut self, named: impl Fn(&str) -> bool) {
        self.omitted.retain(|id| named(id));
    }

    /// Remember a dropped record's id, within the hard ceiling.
    fn omit(&mut self, id: String) {
        if self.omitted.iter().any(|known| *known == id) {
            return;
        }
        self.omitted.push_back(id);
        while self.omitted.len() > MAX_OMITTED {
            self.omitted.pop_front();
        }
    }

    /// Drop the oldest retained records past the retention bound. Released
    /// terminals and agent-owned records share it; a released one goes first.
    /// A dropped id joins the omitted list.
    fn prune(&mut self) {
        let retained = |entry: &Entry| entry.state.released || entry.state.agent_owned;
        while self.entries.iter().filter(|entry| retained(entry)).count() > MAX_RELEASED {
            let index = self
                .entries
                .iter()
                .position(|entry| entry.state.released)
                .or_else(|| self.entries.iter().position(|entry| entry.state.agent_owned));
            let Some(index) = index else { break };
            if let Some(entry) = self.entries.remove(index) {
                self.omit(entry.state.terminal_id);
            }
        }
    }

    /// Open (or find) the display record of a terminal the agent owns, for the
    /// v2 `terminal_update`/`terminal_output_chunk` events. Nothing is executed
    /// and no process is created here: the record only shows what the agent
    /// reported. An id that names a terminal this host itself started is left
    /// alone and reported back as a conflict.
    pub fn open_display(&mut self, id: &str, command: &str, cwd: Option<&str>, fallback_cwd: &str, subagent: Option<&str>) -> Result<(AcpTerminal, bool), ()> {
        if let Some(entry) = self.get_mut(id) {
            if !entry.state.agent_owned {
                return Err(());
            }
            let mut changed = false;
            if !command.is_empty() {
                let next = label(command);
                if entry.state.command != next {
                    entry.state.command = next;
                    changed = true;
                }
            }
            if let Some(cwd) = cwd.filter(|value| !value.is_empty()) {
                let next = label(cwd);
                if entry.state.cwd != next {
                    entry.state.cwd = next;
                    changed = true;
                }
            }
            return Ok((entry.state.clone(), changed));
        }
        let state = AcpTerminal {
            terminal_id: id.to_owned(),
            command: label(command),
            cwd: label(cwd.filter(|value| !value.is_empty()).unwrap_or(fallback_cwd)),
            output: String::new(),
            truncated: self.omitted.iter().any(|known| known == id),
            exit_status: None,
            released: false,
            subagent: subagent.map(ToOwned::to_owned),
            agent_owned: true,

            cancel: false,
        };
        self.omitted.retain(|known| known != id);
        self.entries.push_back(Entry { state: state.clone(), limit: MAX_OUTPUT_BYTES, tree: None, carry: Vec::new(), code_page: None });
        self.prune();
        Ok((state, true))
    }

    /// Append bytes the agent reported for a display terminal. A chunk may end
    /// in the middle of a UTF-8 character; that tail waits for the next chunk,
    /// so no character is ever replaced or split. Returns the text the view can
    /// append, the UTF-16 code units it must drop from the head, and whether the
    /// record is now truncated.
    pub fn display_output(&mut self, id: &str, bytes: &[u8]) -> Option<(String, usize, bool)> {
        let limit = self.get_mut(id)?.limit;
        let text = {
            let entry = self.get_mut(id)?;
            let mut stream = TextStream::new(console_fallback());
            stream.carry = std::mem::take(&mut entry.carry);
            stream.code_page = entry.code_page;
            let text = stream.push(bytes);
            entry.carry = std::mem::take(&mut stream.carry);
            entry.code_page = stream.code_page;
            text
        };
        let entry = self.get_mut(id)?;
        let dropped = append_bounded(&mut entry.state.output, &text, limit);
        if dropped > 0 {
            entry.state.truncated = true;
        }
        Some((text, dropped, entry.state.truncated))
    }

    /// Flush any incomplete byte tail left in a display terminal when it exits
    /// or is released.
    pub fn display_flush(&mut self, id: &str) -> Option<(String, usize, bool)> {
        let limit = self.get_mut(id)?.limit;
        let text = {
            let entry = self.get_mut(id)?;
            if entry.carry.is_empty() {
                return None;
            }
            let mut stream = TextStream::new(console_fallback());
            stream.carry = std::mem::take(&mut entry.carry);
            stream.code_page = entry.code_page;
            let text = stream.finish();
            entry.code_page = stream.code_page;
            text
        };
        if text.is_empty() {
            return None;
        }
        let entry = self.get_mut(id)?;
        let dropped = append_bounded(&mut entry.state.output, &text, limit);
        if dropped > 0 {
            entry.state.truncated = true;
        }
        Some((text, dropped, entry.state.truncated))
    }

    /// Replace a display terminal's output with an authoritative `terminal_update`
    /// snapshot (`output.data`), decoding UTF-8 or the console fallback code page.
    pub fn display_replace(&mut self, id: &str, bytes: &[u8], truncated: bool) -> Option<AcpTerminal> {
        let entry = self.get_mut(id)?;
        if !entry.state.agent_owned {
            return None;
        }
        let mut stream = TextStream::new(console_fallback());
        let mut text = stream.push(bytes);
        text.push_str(&stream.finish());
        entry.carry.clear();
        entry.code_page = stream.code_page;
        entry.state.output.clear();
        let dropped = append_bounded(&mut entry.state.output, &text, entry.limit);
        entry.state.truncated = truncated || dropped > 0;
        Some(entry.state.clone())
    }

    /// Record what the agent reported about a display terminal's exit, and
    /// whether it released it. A second exit report never overwrites the first.
    pub fn display_exit(&mut self, id: &str, exit: AcpTerminalExit, released: bool) -> Option<AcpTerminal> {
        let entry = self.get_mut(id)?;
        if entry.state.exit_status.is_none() {
            entry.state.exit_status = Some(exit);
        }
        entry.state.released |= released;
        Some(entry.state.clone())
    }

    /// Release a display terminal the agent finished with, keeping its output
    /// visible: nothing more will arrive for it.
    pub fn release_display(&mut self, id: &str) -> Option<AcpTerminal> {
        let entry = self.get_mut(id)?;
        if !entry.state.agent_owned || entry.state.released {
            return None;
        }
        entry.state.released = true;
        Some(entry.state.clone())
    }

    /// Record what the terminal object published about cancellation. Only an
    /// agent-owned record can change: the host already decides for its own.
    pub fn set_cancel(&mut self, id: &str, cancel: bool) -> Option<AcpTerminal> {
        let entry = self.get_mut(id)?;
        if !entry.state.agent_owned || entry.state.cancel == cancel {
            return None;
        }
        entry.state.cancel = cancel;
        Some(entry.state.clone())
    }

    /// Whether this agent-owned terminal published `cancel`.
    pub fn may_cancel(&self, id: &str) -> bool {
        self.entries
            .iter()
            .any(|entry| entry.state.terminal_id == id && entry.state.agent_owned && entry.state.cancel && !entry.state.released)
    }

    /// The next id of a terminal the host starts, never one an agent-owned
    /// record already uses or a dropped record left behind.
    fn next_id(&mut self) -> String {        loop {
            self.next += 1;
            let id = format!("term-{}", self.next);
            if !self.entries.iter().any(|entry| entry.state.terminal_id == id) && !self.omitted.contains(&id) {
                return id;
            }
        }
    }
}

/// Append text to a bounded output. Returns the UTF-16 code units dropped from
/// the head of (previous output + text), which is exactly what a view holding
/// the previous output must drop after appending the same text.
fn append_bounded(output: &mut String, text: &str, limit: usize) -> usize {
    output.push_str(text);
    if output.len() <= limit {
        return 0;
    }
    let mut cut = output.len() - limit;
    while !output.is_char_boundary(cut) {
        cut += 1;
    }
    let dropped = output[..cut].encode_utf16().count();
    output.drain(..cut);
    dropped
}

/// Decode a byte stream incrementally. Output is read as UTF-8: an incomplete
/// trailing sequence waits for the next read. On Windows, many console programs
/// (cmd built-ins among them) write in the console (OEM) code page instead, so
/// the first invalid UTF-8 sequence switches the rest of the stream to that
/// code page (`fallback`, see `console_fallback`); a lead byte split across
/// reads waits for its second byte. Text already read as UTF-8 before the
/// switch is kept as it was, not decoded again. Without a fallback (other
/// platforms, or a UTF-8 code page) invalid bytes become U+FFFD.
struct TextStream {
    carry: Vec<u8>,
    fallback: Option<u32>,
    code_page: Option<u32>,
}

impl TextStream {
    fn new(fallback: Option<u32>) -> Self {
        Self { carry: Vec::new(), fallback, code_page: None }
    }

    fn push(&mut self, bytes: &[u8]) -> String {
        self.carry.extend_from_slice(bytes);
        let mut text = String::new();
        loop {
            if let Some(code_page) = self.code_page {
                let complete = complete_prefix(code_page, &self.carry);
                text.push_str(&decode_code_page(code_page, &self.carry[..complete]));
                self.carry.drain(..complete);
                return text;
            }
            match std::str::from_utf8(&self.carry) {
                Ok(valid) => {
                    text.push_str(valid);
                    self.carry.clear();
                    return text;
                }
                Err(error) => {
                    let valid = error.valid_up_to();
                    text.push_str(std::str::from_utf8(&self.carry[..valid]).unwrap_or_default());
                    match error.error_len() {
                        Some(_) if self.fallback.is_some() => {
                            // Not UTF-8 after all: the rest is in the system code page.
                            self.carry.drain(..valid);
                            self.code_page = self.fallback;
                        }
                        Some(length) => {
                            text.push('\u{FFFD}');
                            self.carry.drain(..valid + length);
                        }
                        None => {
                            self.carry.drain(..valid);
                            return text;
                        }
                    }
                }
            }
        }
    }

    fn finish(&mut self) -> String {
        // What is left over is either a code page tail or a UTF-8 sequence the
        // stream never completed, which was not UTF-8 after all.
        let rest = match self.code_page.or(self.fallback) {
            Some(code_page) if !self.carry.is_empty() => decode_code_page(code_page, &self.carry),
            _ => String::from_utf8_lossy(&self.carry).into_owned(),
        };
        self.carry.clear();
        rest
    }
}

/// The code page a console program writing into a pipe most likely used: the
/// console output code page when there is a console, else the OEM code page
/// (what a new console starts with, and what cmd built-ins write), else the
/// ANSI code page. None when the choice is UTF-8 already.
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn pick_code_page(console_output: u32, oem: u32, ansi: u32) -> Option<u32> {
    let chosen = [console_output, oem, ansi].into_iter().find(|code_page| *code_page != 0)?;
    (chosen != 65001).then_some(chosen)
}

#[cfg(windows)]
fn console_fallback() -> Option<u32> {
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetConsoleOutputCP() -> u32;
    }
    // SAFETY: these take no arguments and only read process state;
    // GetConsoleOutputCP returns 0 when the process has no console.
    let (console, oem, ansi) = unsafe {
        (
            GetConsoleOutputCP(),
            windows_sys::Win32::Globalization::GetOEMCP(),
            windows_sys::Win32::Globalization::GetACP(),
        )
    };
    pick_code_page(console, oem, ansi)
}

#[cfg(not(windows))]
fn console_fallback() -> Option<u32> {
    None
}

/// How many leading bytes form whole characters in a (possibly double-byte)
/// code page: a lead byte without its trail byte waits for the next read.
#[cfg(windows)]
fn complete_prefix(code_page: u32, bytes: &[u8]) -> usize {
    use windows_sys::Win32::Globalization::IsDBCSLeadByteEx;
    let mut index = 0;
    while index < bytes.len() {
        // SAFETY: a plain query on a byte value.
        let lead = unsafe { IsDBCSLeadByteEx(code_page, bytes[index]) } != 0;
        if !lead {
            index += 1;
        } else if index + 1 < bytes.len() {
            index += 2;
        } else {
            break;
        }
    }
    index
}

#[cfg(not(windows))]
fn complete_prefix(_code_page: u32, bytes: &[u8]) -> usize {
    bytes.len()
}

#[cfg(windows)]
fn decode_code_page(code_page: u32, bytes: &[u8]) -> String {
    use windows_sys::Win32::Globalization::MultiByteToWideChar;
    if bytes.is_empty() {
        return String::new();
    }
    let Ok(length) = i32::try_from(bytes.len()) else {
        return String::from_utf8_lossy(bytes).into_owned();
    };
    // SAFETY: the input pointer and length describe `bytes`; the first call
    // only measures, the second writes at most `needed` units into `wide`.
    unsafe {
        let needed = MultiByteToWideChar(code_page, 0, bytes.as_ptr(), length, std::ptr::null_mut(), 0);
        if needed <= 0 {
            return String::from_utf8_lossy(bytes).into_owned();
        }
        let mut wide = vec![0u16; needed as usize];
        let written = MultiByteToWideChar(code_page, 0, bytes.as_ptr(), length, wide.as_mut_ptr(), needed);
        if written <= 0 {
            return String::from_utf8_lossy(bytes).into_owned();
        }
        String::from_utf16_lossy(&wide[..written as usize])
    }
}

#[cfg(not(windows))]
fn decode_code_page(_code_page: u32, bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).into_owned()
}

fn label(text: &str) -> String {
    super::timeline::cap(text, MAX_LABEL_CHARS).0
}

/// A display form of a command line: each part quoted when it needs to be.
fn command_line(command: &str, args: &[String]) -> String {
    std::iter::once(command)
        .chain(args.iter().map(String::as_str))
        .map(|part| {
            if part.is_empty() || part.chars().any(|c| c.is_whitespace() || c == '"') {
                format!("\"{}\"", part.replace('"', "\\\""))
            } else {
                part.to_owned()
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

/// Resolve the program a terminal runs: an absolute path as given, a relative
/// path against the working directory, a bare name on the planned PATH.
pub(super) fn resolve_program(command: &str, cwd: &Path) -> Result<PathBuf, String> {
    if command.trim().is_empty() || command.chars().any(char::is_control) {
        return Err("命令为空或包含无效字符".into());
    }
    let path = Path::new(command);
    let candidates: Vec<PathBuf> = if path.is_absolute() {
        vec![path.to_path_buf()]
    } else if path.components().count() > 1 {
        vec![cwd.join(path)]
    } else {
        crate::process_environment::directories().into_iter().map(|directory| directory.join(command)).collect()
    };
    for candidate in candidates {
        #[cfg(windows)]
        {
            let has_extension = candidate.extension().is_some_and(|extension| {
                crate::process_environment::windows_spawn_suffixes()
                    .iter()
                    .any(|suffix| suffix.trim_start_matches('.').eq_ignore_ascii_case(&extension.to_string_lossy()))
            });
            if has_extension && candidate.is_file() {
                return Ok(candidate);
            }
            for suffix in crate::process_environment::windows_spawn_suffixes() {
                let mut name = candidate.clone().into_os_string();
                name.push(suffix);
                let with_suffix = PathBuf::from(name);
                if with_suffix.is_file() {
                    return Ok(with_suffix);
                }
            }
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if candidate.metadata().is_ok_and(|meta| meta.is_file() && meta.permissions().mode() & 0o111 != 0) {
                return Ok(candidate);
            }
        }
    }
    Err(format!("找不到要运行的程序：{command}（单个程序名或带 args 的命令不经过 shell，请给出程序名或完整路径）"))
}

/// Whether a terminal request is a whole command line for the shell: no
/// arguments and whitespace inside the command itself.
fn is_shell_line(command: &str, args: &[String]) -> bool {
    args.is_empty() && command.trim().chars().any(char::is_whitespace)
}

/// The process that runs a whole command line through the system shell. The
/// line is the agent's own; the host adds nothing that cmd or sh would parse
/// a second time.
fn shell_command(line: &str) -> Result<std::process::Command, String> {
    let line = line.trim();
    if line.is_empty() || line.chars().any(char::is_control) {
        return Err("命令为空或包含无效字符".into());
    }
    let mut shell = crate::background_process::command(super::interpreter_program());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // /S removes the first and the last quote only, which are these two.
        shell.raw_arg(format!("/D /V:OFF /S /C \"{line}\""));
    }
    #[cfg(not(windows))]
    shell.arg("-c").arg(line);
    Ok(shell)
}

/// The process a terminal (or an ACP entry) starts. A Windows batch file runs
/// through the command interpreter with its arguments kept literal; anything
/// else is the program itself.
pub(crate) fn program_command(program: &Path, args: &[String]) -> std::process::Command {
    if crate::adapters::acp_needs_command_interpreter(program) {
        let line = format!(
            "\"{}\" {}",
            program.display(),
            args.iter()
                .map(|arg| format!("\"{}\"", arg.replace('"', "\"\"")))
                .collect::<Vec<_>>()
                .join(" ")
        );
        let mut interpreter = crate::background_process::command(super::interpreter_program());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            interpreter.raw_arg(format!("/D /V:OFF /S /C \"{line}\""));
        }
        #[cfg(not(windows))]
        interpreter.arg(line);
        interpreter
    } else {
        let mut command = crate::background_process::command(program);
        command.args(args);
        command
    }
}

/// Start a command as its own process tree.
fn spawn_tree(
    mut command: std::process::Command,
    cwd: &Path,
    environment: &super::ChildEnvironment,
    token: Option<&str>,
    extra: &[(String, String)],
) -> Result<(Child, Tree), String> {
    command
        .current_dir(crate::launch::terminal_path(cwd)?)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for name in &environment.remove {
        command.env_remove(name);
    }
    for (name, value) in &environment.set {
        command.env(name, value);
    }
    for (name, value) in extra {
        command.env(name, value);
    }
    // The broker session is the agent's own; whatever the agent passed for the
    // name, the command runs under the session that owns this conversation.
    match token {
        Some(token) => {
            command.env(crate::secrets::session::ENV, token);
        }
        None => {
            command.env_remove(crate::secrets::session::ENV);
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // CREATE_NO_WINDOW | CREATE_SUSPENDED: nothing runs before the job
        // owns the process.
        command.creation_flags(0x0800_0000 | 0x0000_0004);
        let mut child = command.spawn().map_err(|error| format!("无法启动命令：{error}"))?;
        let job = crate::session_host::process_tree::Job::resume_child(&mut child)
            .map_err(|error| format!("无法建立命令的进程边界：{error}"))?;
        Ok((child, Tree { job: std::sync::Mutex::new(Some(job)) }))
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
        let child = command.spawn().map_err(|error| format!("无法启动命令：{error}"))?;
        let pid = child.id();
        Ok((child, Tree { pid }))
    }
}

#[cfg(unix)]
fn signal_name(status: &std::process::ExitStatus) -> Option<String> {
    use std::os::unix::process::ExitStatusExt;
    status.signal().map(|signal| match signal {
        1 => "SIGHUP".to_owned(),
        2 => "SIGINT".to_owned(),
        9 => "SIGKILL".to_owned(),
        15 => "SIGTERM".to_owned(),
        other => format!("SIG{other}"),
    })
}

fn exit_of(status: &std::process::ExitStatus) -> AcpTerminalExit {
    AcpTerminalExit {
        exit_code: status.code(),
        #[cfg(unix)]
        signal: signal_name(status),
        #[cfg(not(unix))]
        signal: None,
    }
}

fn param_str<'a>(params: &'a Value, name: &str) -> Result<&'a str, String> {
    params.get(name).and_then(Value::as_str).ok_or_else(|| format!("缺少参数 {name}"))
}

impl Session {
    /// terminal/create. Runs on a worker thread: an out-of-directory working
    /// directory may wait for the user's approval.
    pub(super) fn create_terminal(self: &Arc<Self>, subagent: Option<&str>, params: &Value, rpc_id: Option<&Value>) -> Result<Value, String> {
        let command = param_str(params, "command")?.to_owned();
        let args: Vec<String> = match params.get("args") {
            None | Some(Value::Null) => Vec::new(),
            Some(Value::Array(items)) => items
                .iter()
                .map(|item| item.as_str().map(ToOwned::to_owned).ok_or("args 只能包含字符串"))
                .collect::<Result<_, _>>()?,
            Some(_) => return Err("args 必须是字符串数组".into()),
        };
        let mut extra: Vec<(String, String)> = Vec::new();
        for item in params.get("env").and_then(Value::as_array).into_iter().flatten() {
            let name = item.get("name").and_then(Value::as_str).ok_or("env 项缺少 name")?;
            let value = item.get("value").and_then(Value::as_str).unwrap_or_default();
            if name.is_empty() || name.contains('=') || name.contains('\0') || value.contains('\0') {
                return Err("env 名称或取值无效".into());
            }
            extra.push((name.to_owned(), value.to_owned()));
        }
        let limit = params
            .get("outputByteLimit")
            .and_then(Value::as_u64)
            .map(|limit| (limit as usize).min(MAX_OUTPUT_BYTES))
            .unwrap_or(DEFAULT_OUTPUT_BYTES);
        let shell_line = is_shell_line(&command, &args);
        // A shell line is shown as the agent sent it.
        let line = if shell_line { command.trim().to_owned() } else { command_line(&command, &args) };
        // Refusals that need no answer come first, so the user is never asked
        // about a command that could not start anyway.
        if guard(&self.terminals).live() >= MAX_TERMINALS {
            return Err(format!("每个会话最多同时保留 {MAX_TERMINALS} 个终端，请先释放不再需要的终端"));
        }
        if guard(&self.writer).is_none() {
            return Err("会话已结束".into());
        }
        // Count before the start: a refused start leaves nothing behind.
        if guard(&self.terminals).live() >= MAX_TERMINALS {
            return Err(format!("每个会话最多同时保留 {MAX_TERMINALS} 个终端，请先释放不再需要的终端"));
        }
        if guard(&self.writer).is_none() {
            return Err("会话已结束".into());
        }
        // Where the command runs. A local session starts it here; an SSH target
        // runs it through a fixed wrapper on the target, and the only thing this
        // machine starts is the transport itself. The local environment and the
        // broker token never cross to a target.
        let (process, spawn_dir, cwd_text, token, environment) = match self.channel() {
            Some(channel) => {
                let cwd = match params.get("cwd").and_then(Value::as_str).filter(|cwd| !cwd.is_empty()) {
                    None => channel.root().to_owned(),
                    Some(requested) => {
                        let resolved = channel.resolve(requested)?;
                        if !resolved.inside {
                            self.authorize_outside(
                                AccessKind::Execute,
                                subagent,
                                &resolved.path,
                                Some(label(&line)),
                                rpc_id,
                            )?;
                            let again = channel.resolve(requested)?;
                            if again.path != resolved.path {
                                return Err("审批期间工作目录指向发生变化，已拒绝".into());
                            }
                        }
                        resolved.path
                    }
                };
                (channel.command(&cwd, &command, &args, shell_line), std::env::temp_dir(), cwd, None, super::ChildEnvironment::default())
            }
            None => {
                let cwd = match params.get("cwd").and_then(Value::as_str).filter(|cwd| !cwd.is_empty()) {
                    None => crate::safe_fs::canonical_root(&self.directory)?,
                    Some(requested) => {
                        let resolved = crate::safe_fs::resolve_target(&self.directory, Path::new(requested), Expect::Directory)?;
                        let target = resolved.path().to_path_buf();
                        if !resolved.inside() {
                            self.authorize_outside(
                                AccessKind::Execute,
                                subagent,
                                &crate::safe_fs::display(&target),
                                Some(label(&line)),
                                rpc_id,
                            )?;
                            let again =
                                crate::safe_fs::resolve_target(&self.directory, Path::new(requested), Expect::Directory)?;
                            if again.path() != target {
                                return Err("审批期间工作目录指向发生变化，已拒绝".into());
                            }
                        }
                        target
                    }
                };
                if !cwd.is_dir() {
                    return Err("工作目录不存在或不是目录".into());
                }
                // A whole line that is not itself a program (a path with spaces is)
                // runs through the shell; anything else must name a program.
                let process = match resolve_program(&command, &cwd) {
                    Ok(program) => program_command(&program, &args),
                    Err(_) if shell_line => shell_command(&command)?,
                    Err(error) => return Err(error),
                };
                let token = guard(&self.secret_session).as_ref().map(|session| session.token().to_owned());
                let cwd_text = crate::safe_fs::display(&cwd);
                (process, cwd.clone(), cwd_text, token, self.terminal_environment.clone())
            }
        };
        let (mut child, tree) = spawn_tree(process, &spawn_dir, &environment, token.as_deref(), &extra)?;
        let tree = Arc::new(tree);
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        let state = {
            // The publication order comes before the terminal lock: the event
            // is emitted while both are held.
            let _order = self.order();
            let mut terminals = guard(&self.terminals);
            // The session may have ended while the command started.
            if guard(&self.writer).is_none() || terminals.live() >= MAX_TERMINALS {
                drop(terminals);
                tree.close();
                let _ = child.wait();
                return Err("会话已结束或终端数已满，命令未保留".into());
            }
            let state = AcpTerminal {
                terminal_id: terminals.next_id(),
                command: label(&line),
                cwd: label(&cwd_text),
                output: String::new(),
                truncated: false,
                exit_status: None,
                released: false,
                subagent: subagent.map(ToOwned::to_owned),
                agent_owned: false,

                cancel: false,
            };
            terminals.entries.push_back(Entry { state: state.clone(), limit, tree: Some(Arc::clone(&tree)), carry: Vec::new(), code_page: None });
            terminals.prune();
            // Emitted under the lock: output of this terminal can only follow it.
            self.emit_update(AcpUpdate::Terminal { terminal: state.clone() });
            state
        };
        let id = state.terminal_id.clone();
        let (done_tx, done_rx) = channel::<()>();
        for stream in [stdout.map(|s| Box::new(s) as Box<dyn Read + Send>), stderr.map(|s| Box::new(s) as Box<dyn Read + Send>)]
            .into_iter()
            .flatten()
        {
            let session = Arc::clone(self);
            let id = id.clone();
            let done = done_tx.clone();
            std::thread::spawn(move || {
                session.pump_output(&id, stream);
                let _ = done.send(());
            });
        }
        drop(done_tx);
        let session = Arc::clone(self);
        std::thread::spawn(move || {
            let status = child.wait();
            // Let the pipes drain so the exit report follows the last output;
            // a descendant that keeps them open does not hold the report back.
            let deadline = std::time::Instant::now() + DRAIN_WAIT;
            loop {
                let remaining = deadline.saturating_duration_since(std::time::Instant::now());
                match done_rx.recv_timeout(remaining) {
                    Ok(()) => continue,
                    Err(_) => break,
                }
            }
            let exit = match status {
                Ok(status) => exit_of(&status),
                Err(_) => AcpTerminalExit { exit_code: None, signal: None },
            };
            session.terminal_exited(&id, exit);
        });
        Ok(json!({ "terminalId": state.terminal_id }))
    }

    fn pump_output(&self, id: &str, mut stream: Box<dyn Read + Send>) {
        let mut decoder = TextStream::new(console_fallback());
        let mut buffer = [0u8; 8 * 1024];
        loop {
            match stream.read(&mut buffer) {
                Ok(0) | Err(_) => break,
                Ok(read) => {
                    let text = decoder.push(&buffer[..read]);
                    self.append_output(id, &text);
                }
            }
        }
        let rest = decoder.finish();
        self.append_output(id, &rest);
    }

    fn append_output(&self, id: &str, text: &str) {
        if text.is_empty() {
            return;
        }
        let _order = self.order();
        let mut terminals = guard(&self.terminals);
        let Some(entry) = terminals.get_mut(id) else { return };
        let limit = entry.limit;
        let dropped = append_bounded(&mut entry.state.output, text, limit);
        if dropped > 0 {
            entry.state.truncated = true;
        }
        let update = AcpUpdate::TerminalOutput {
            terminal_id: id.to_owned(),
            text: text.to_owned(),
            dropped,
            truncated: entry.state.truncated,
            exit_status: entry.state.exit_status.clone(),
            released: entry.state.released,
        };
        // Emitted under the lock, so two streams' events keep the order in
        // which their text entered the buffer.
        self.emit_update(update);
    }

    fn terminal_exited(&self, id: &str, exit: AcpTerminalExit) {
        {
            let _order = self.order();
            let mut terminals = guard(&self.terminals);
            let Some(entry) = terminals.get_mut(id) else { return };
            if entry.state.exit_status.is_none() {
                entry.state.exit_status = Some(exit);
            }
            let update = AcpUpdate::TerminalOutput {
                terminal_id: id.to_owned(),
                text: String::new(),
                dropped: 0,
                truncated: entry.state.truncated,
                exit_status: entry.state.exit_status.clone(),
                released: entry.state.released,
            };
            self.emit_update(update);
        }
        self.terminal_changed.notify_all();
    }

    fn live_entry<T>(&self, id: &str, read: impl FnOnce(&mut Entry) -> T) -> Result<T, String> {
        let mut terminals = guard(&self.terminals);
        let entry = terminals.get_mut(id).ok_or("终端不存在")?;
        if entry.state.agent_owned {
            return Err(AGENT_OWNED.into());
        }
        if entry.state.released {
            return Err("终端已释放".into());
        }
        Ok(read(entry))
    }

    /// terminal/output: the retained output and, once known, the exit status.
    pub(super) fn terminal_output(&self, params: &Value) -> Result<Value, String> {
        let id = param_str(params, "terminalId")?;
        self.live_entry(id, |entry| {
            json!({
                "output": entry.state.output,
                "truncated": entry.state.truncated,
                "exitStatus": entry.state.exit_status.as_ref().map(|exit| json!({ "exitCode": exit.exit_code, "signal": exit.signal })),
            })
        })
    }

    /// terminal/wait_for_exit: blocks this worker until the command exits, the
    /// terminal is released or the session ends.
    pub(super) fn wait_for_exit(&self, params: &Value) -> Result<Value, String> {
        let id = param_str(params, "terminalId")?;
        let mut terminals = guard(&self.terminals);
        loop {
            let entry = terminals.get_mut(id).ok_or("终端不存在")?;
            if entry.state.agent_owned {
                return Err(AGENT_OWNED.into());
            }
            if let Some(exit) = &entry.state.exit_status {
                return Ok(json!({ "exitCode": exit.exit_code, "signal": exit.signal }));
            }
            if entry.state.released {
                return Err("终端已释放".into());
            }
            terminals = self
                .terminal_changed
                .wait_timeout(terminals, Duration::from_millis(500))
                .map(|(guard, _)| guard)
                .unwrap_or_else(|error| error.into_inner().0);
        }
    }

    /// End a terminal's process tree; the terminal stays valid for output.
    pub(super) fn kill_terminal(&self, id: &str) -> Result<(), String> {
        let tree = self.live_entry(id, |entry| entry.tree.clone())?;
        if let Some(tree) = tree {
            tree.kill();
        }
        Ok(())
    }

    /// terminal/release: end the command and free the id. Its output stays
    /// for the conversation.
    pub(super) fn release_terminal(&self, id: &str) -> Result<(), String> {
        let tree = self.live_entry(id, |entry| {
            entry.state.released = true;
            entry.tree.take()
        })?;
        if let Some(tree) = tree {
            tree.close();
        }
        {
            let _order = self.order();
            let mut terminals = guard(&self.terminals);
            if let Some(entry) = terminals.get_mut(id) {
                let update = AcpUpdate::TerminalOutput {
                    terminal_id: id.to_owned(),
                    text: String::new(),
                    dropped: 0,
                    truncated: entry.state.truncated,
                    exit_status: entry.state.exit_status.clone(),
                    released: true,
                };
                self.emit_update(update);
            }
            terminals.prune();
        }
        self.terminal_changed.notify_all();
        Ok(())
    }

    /// End every terminal: the session is closing.
    pub(super) fn close_terminals(&self) {
        let trees: Vec<Arc<Tree>> = {
            let mut terminals = guard(&self.terminals);
            terminals
                .entries
                .iter_mut()
                .filter_map(|entry| {
                    entry.state.released = true;
                    entry.tree.take()
                })
                .collect()
        };
        for tree in trees {
            tree.close();
        }
        self.terminal_changed.notify_all();
    }

    /// Record what a tool call's `_meta` reports about a command the agent ran
    /// itself: `terminal_info` opens the record, `terminal_output` appends to it
    /// (opening it when no info came first) and `terminal_exit` ends it, in that
    /// order when one update carries several. An id that names a terminal the
    /// host started is left alone. The events go out before the tool call's
    /// own, so the card that embeds the terminal finds it.
    ///
    /// Once `call` has completed or failed, an agent-owned record it embeds
    /// that never got a `terminal_exit` is released without an exit status:
    /// nothing more will arrive for it.
    pub(super) fn observe_agent_terminal(&self, update: &Value, call: &AcpToolCall, subagent: Option<&str>) {
        let null = Value::Null;
        let meta = update.get("_meta").filter(|meta| meta.is_object()).unwrap_or(&null);
        let id_of = |key: &str| {
            meta.get(key)
                .and_then(|value| value.get("terminal_id"))
                .and_then(Value::as_str)
                .filter(|id| !id.trim().is_empty())
                .map(|id| super::timeline::cap(id, MAX_TERMINAL_ID_CHARS).0)
        };
        let info = id_of("terminal_info");
        let output = id_of("terminal_output");
        let exit = id_of("terminal_exit");
        let ended = matches!(call.status, "completed" | "failed");
        let embedded: Vec<&str> = call
            .content
            .iter()
            .filter_map(|content| match content {
                AcpToolContent::Terminal { terminal_id } => Some(terminal_id.as_str()),
                _ => None,
            })
            .chain(info.as_deref())
            .chain(output.as_deref())
            .collect();
        if info.is_none() && output.is_none() && exit.is_none() && !(ended && !embedded.is_empty()) {
            return;
        }
        let command = call.title.as_str();
        let mut conflicts: Vec<String> = Vec::new();
        {
            let _order = self.order();
            let mut terminals = guard(&self.terminals);
            let cwd = meta
                .get("terminal_info")
                .and_then(|value| value.get("cwd"))
                .and_then(Value::as_str)
                .filter(|cwd| !cwd.is_empty())
                .map(label)
                .unwrap_or_else(|| label(&crate::safe_fs::display(&self.directory)));
            // Open (or find) the record; None when the id is the host's own.
            let mut open = |terminals: &mut Terminals, id: &str| -> bool {
                if let Some(entry) = terminals.get_mut(id) {
                    if !entry.state.agent_owned {
                        if !conflicts.iter().any(|known| known == id) {
                            conflicts.push(id.to_owned());
                        }
                        return false;
                    }
                    return true;
                }
                // A late report for a record already dropped starts over without
                // its earlier output, and says so.
                let reopened = terminals.omitted.iter().any(|known| known == id);
                terminals.omitted.retain(|known| known != id);
                let state = AcpTerminal {
                    terminal_id: id.to_owned(),
                    command: label(command),
                    cwd: cwd.clone(),
                    output: String::new(),
                    truncated: reopened,
                    exit_status: None,
                    released: false,
                    subagent: subagent.map(ToOwned::to_owned),
                    agent_owned: true,

                    cancel: false,
                };
                terminals.entries.push_back(Entry { state: state.clone(), limit: MAX_OUTPUT_BYTES, tree: None, carry: Vec::new(), code_page: None });
                self.emit_update(AcpUpdate::Terminal { terminal: state });
                true
            };
            if let Some(id) = &info {
                open(&mut terminals, id);
            }
            if let Some(id) = &output {
                let text = meta["terminal_output"].get("data").and_then(Value::as_str).unwrap_or_default();
                if open(&mut terminals, id) && !text.is_empty() {
                    if let Some(entry) = terminals.get_mut(id) {
                        let dropped = append_bounded(&mut entry.state.output, text, entry.limit);
                        if dropped > 0 {
                            entry.state.truncated = true;
                        }
                        self.emit_update(AcpUpdate::TerminalOutput {
                            terminal_id: id.clone(),
                            text: text.to_owned(),
                            dropped,
                            truncated: entry.state.truncated,
                            exit_status: entry.state.exit_status.clone(),
                            released: entry.state.released,
                        });
                    }
                }
            }
            if let Some(id) = &exit {
                let report = &meta["terminal_exit"];
                let status = AcpTerminalExit {
                    exit_code: report.get("exit_code").and_then(Value::as_i64).and_then(|code| i32::try_from(code).ok()),
                    signal: report.get("signal").and_then(Value::as_str).map(|signal| super::timeline::cap(signal, 100).0),
                };
                if open(&mut terminals, id) {
                    if let Some(entry) = terminals.get_mut(id) {
                        if entry.state.exit_status.is_none() {
                            entry.state.exit_status = Some(status);
                        }
                        entry.state.released = true;
                        self.emit_update(AcpUpdate::TerminalOutput {
                            terminal_id: id.clone(),
                            text: String::new(),
                            dropped: 0,
                            truncated: entry.state.truncated,
                            exit_status: entry.state.exit_status.clone(),
                            released: true,
                        });
                    }
                }
            }
            if ended {
                for id in &embedded {
                    let Some(entry) = terminals.get_mut(id) else { continue };
                    if !entry.state.agent_owned || entry.state.released {
                        continue;
                    }
                    entry.state.released = true;
                    self.emit_update(AcpUpdate::TerminalOutput {
                        terminal_id: (*id).to_owned(),
                        text: String::new(),
                        dropped: 0,
                        truncated: entry.state.truncated,
                        exit_status: entry.state.exit_status.clone(),
                        released: true,
                    });
                }
            }
            terminals.prune();
        }
        for id in conflicts {
            self.diagnostic(&format!("工具调用报告的终端 {id} 与 Cliora 启动的终端同名，已忽略其终端信息"));
        }
    }

    /// Whether any process of a terminal's tree is still running. Tests use it
    /// to prove that ending a terminal or a session leaves nothing behind.
    #[cfg(test)]
    fn terminal_tree(&self, id: &str) -> Option<Arc<Tree>> {
        guard(&self.terminals).get_mut(id).and_then(|entry| entry.tree.clone())
    }
}

/// A handle to a terminal's process tree that outlives its release, for tests.
#[cfg(test)]
pub(crate) struct TreeProbe(Arc<Tree>);

#[cfg(test)]
impl TreeProbe {
    pub fn of(session: &Session, id: &str) -> Option<Self> {
        session.terminal_tree(id).map(Self)
    }

    pub fn alive(&self) -> bool {
        self.0.alive()
    }
}

/// Release `count` agent-owned records named `{prefix}{index}` through the
/// retention bound, then keep only the omitted ids `named` accepts; returns
/// the omitted list and the next host id.
#[cfg(test)]
pub(crate) fn omitted_for_tests(prefix: &str, count: usize, named: impl Fn(&str) -> bool) -> (Vec<String>, String) {
    let mut terminals = Terminals::default();
    for index in 0..count {
        let state = AcpTerminal {
            terminal_id: format!("{prefix}{index}"),
            command: String::new(),
            cwd: String::new(),
            output: String::new(),
            truncated: false,
            exit_status: None,
            released: true,
            subagent: None,
            agent_owned: true,

            cancel: false,
        };
        terminals.entries.push_back(Entry { state, limit: MAX_OUTPUT_BYTES, tree: None, carry: Vec::new(), code_page: None });
        terminals.prune();
    }
    terminals.retain_omitted(named);
    let next = terminals.next_id();
    (terminals.omitted_ids(), next)
}

#[cfg(test)]
pub(crate) fn bounded_for_tests(output: &mut String, text: &str, limit: usize) -> usize {
    append_bounded(output, text, limit)
}

/// Decode `chunks` as one stream with an explicit fallback code page.
#[cfg(test)]
pub(crate) fn decode_for_tests(fallback: Option<u32>, chunks: &[&[u8]]) -> String {
    let mut stream = TextStream::new(fallback);
    let mut text: String = chunks.iter().map(|chunk| stream.push(chunk)).collect();
    text.push_str(&stream.finish());
    text
}
