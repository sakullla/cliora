//! POSIX terminal lifecycle owned by the remote agent.
fn remote_shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

const REMOTE_TERMINAL_ENV: &str = "export TERM=xterm-256color COLORTERM=truecolor; case \"${LC_ALL:-${LC_CTYPE:-$LANG}}\" in *.UTF-8|*.utf8) ;; *) export LANG=C.UTF-8 LC_ALL=C.UTF-8 ;; esac";

pub(crate) const REMOTE_USER_PATH: &str = "export PATH=\"$HOME/.local/bin:$HOME/bin:$PATH\"";
pub(crate) const LINUX_TMUX_INSTALL: &str = "if ! command -v tmux >/dev/null 2>&1 && ! command -v screen >/dev/null 2>&1 && [ \"$(uname -s)\" = Linux ]; then if [ \"$(id -u)\" -eq 0 ]; then CLIORA_PRIV=; elif command -v sudo >/dev/null 2>&1; then CLIORA_PRIV='sudo -n'; else CLIORA_PRIV=:; fi; if command -v apt-get >/dev/null 2>&1; then $CLIORA_PRIV env DEBIAN_FRONTEND=noninteractive apt-get update -qq && $CLIORA_PRIV env DEBIAN_FRONTEND=noninteractive apt-get install -y tmux; elif command -v dnf >/dev/null 2>&1; then $CLIORA_PRIV dnf install -y tmux; elif command -v yum >/dev/null 2>&1; then $CLIORA_PRIV yum install -y tmux; elif command -v pacman >/dev/null 2>&1; then $CLIORA_PRIV pacman -Sy --noconfirm tmux; elif command -v apk >/dev/null 2>&1; then $CLIORA_PRIV apk add --no-cache tmux; elif command -v zypper >/dev/null 2>&1; then $CLIORA_PRIV zypper --non-interactive install tmux; fi; hash -r 2>/dev/null || true; fi";

pub fn create(path: &str, session: &str, command: &str) -> String {
    // OpenSSH on Windows may allocate a `dumb` terminal. tmux then exports
    // its own TERM value, which is not sufficient for full-screen CLIs.
    // Run the payload through a shell that advertises the PTY we provide.
    let interactive = remote_shell_quote(&format!("{REMOTE_TERMINAL_ENV}; {command}"));
    // Detached panes can run and exit before attach, dropping the CLI's
    // startup diagnostics along with the last tmux session. Wait for a client
    // before starting the CLI, so interactive setup and failures are visible.
    // Keep a failed CLI's diagnostics on screen until Enter; otherwise tmux
    // can destroy the pane before the attached client receives its final output.
    let tmux_interactive = remote_shell_quote(&format!("{REMOTE_TMUX_STARTUP_GATE}; {REMOTE_TERMINAL_ENV}; ({command}); cliora_exit=$?; if [ \"$cliora_exit\" -ne 0 ]; then printf '\\nCliora: CLI exited with status %s. Press Enter to close this session.\\n' \"$cliora_exit\"; read -r cliora_close; fi; exit \"$cliora_exit\""));
    let session_q = remote_shell_quote(session);
    let path_q = remote_shell_quote(path);
    format!(
        "{}; if command -v tmux >/dev/null 2>&1; then tmux -u set-option -g status off >/dev/null 2>&1 || true; tmux -u set-window-option -g status off >/dev/null 2>&1 || true; tmux -u set-environment -g COLORTERM truecolor >/dev/null 2>&1 || true; tmux -u new-session -d -s {session_q} -c {path_q} -- sh -lc {tmux_interactive} || exit $?; elif command -v screen >/dev/null 2>&1; then if screen -list | grep -Fq -- {session_q}; then echo 'Cliora remote session identity already exists' >&2; exit 45; fi; screen -U -dmS {session_q} sh -lc {interactive} || exit $?; else echo 'Cliora requires tmux or screen for persistent remote sessions' >&2; exit 42; fi; {}",
        LINUX_TMUX_INSTALL, remote_reattach_command(session)
    )
}

// TMUX_PANE targets this pane even if another session is current on the server.
pub(crate) const REMOTE_TMUX_STARTUP_GATE: &str = "while :; do cliora_attached=$(tmux -u display-message -p -t \"$TMUX_PANE\" '#{session_attached}') || exit 46; case \"$cliora_attached\" in 0) sleep 0.05 ;; *) break ;; esac; done";

/// Minimum tmux escape-time for remote sessions; see `remote_reattach_command`.
pub(crate) const REMOTE_TMUX_ESCAPE_TIME_MS: u32 = 150;

/// tmux title format for the outer terminal: the pane title the CLI writes (OSC 0/2), or empty
/// while it is still tmux's default, the host name, so a bare host never reads as a task title.
pub(crate) const REMOTE_TMUX_TITLE_FORMAT: &str = "#{?#{==:#{pane_title},#{host}},,#{pane_title}}";

pub(crate) fn remote_reattach_command(session: &str) -> String {
    let session_q = remote_shell_quote(session);
    let session_target_q = remote_shell_quote(&format!("={session}"));
    // set-option parses a target-pane, unlike attach-session's target-session.
    // The colon makes the exact session component explicit for the pane lookup.
    let pane_target_q = remote_shell_quote(&format!("={session}:"));
    // tmux owns the history while its client uses xterm's alternate screen.
    // Enable its existing wheel/copy-mode bindings only for this exact session,
    // on both first attach and reconnect. Keep CLI mouse reporting untouched.
    //
    // Windows OpenSSH reads at most 16 console records per pass, so one wheel
    // burst (several 11-byte SGR reports) reaches the server in pieces ~35 ms
    // apart. tmux 3.5 defaults to a 10 ms escape-time and then delivers the
    // dangling `ESC[<64` as a bare Escape, which interrupts Claude Code and
    // types the remainder. escape-time is server-wide: raise it to 150 ms (the
    // pre-3.5 default was 500) only when lower, never lower a user's value, and
    // never fail the attach over it.
    //
    // The workbench draws its own chrome, so this session hides tmux's status line, and
    // forwards the CLI's own title to the client so the session can be named by its task.
    // The global `status off` at creation is a no-op before the first server starts.
    // Neither is worth failing an attach over.
    // A CLI can exit between the presence probe and mouse setup. Confirm
    // absence again on failure so a short-lived session reports ended instead
    // of an unknown scrolling failure. Probe errors still remain unknown.
    let ended_signal = remote_state_signal(session, "ended");
    let title_q = remote_shell_quote(REMOTE_TMUX_TITLE_FORMAT);
    format!(
        "{REMOTE_TERMINAL_ENV}; {}; cliora_probe; cliora_status=$?; if [ \"$cliora_status\" -eq 1 ]; then {}; exit 44; elif [ \"$cliora_status\" -ne 0 ]; then exit 46; fi; if [ \"$cliora_mux\" = tmux ]; then tmux -u set-option -t {pane_target_q} mouse on || {{ cliora_probe; cliora_status=$?; if [ \"$cliora_status\" -eq 1 ]; then {ended_signal}; exit 44; fi; echo 'Cliora could not enable remote session history scrolling' >&2; exit 46; }}; tmux -u set-option -t {pane_target_q} status off 2>/dev/null || :; tmux -u set-option -t {pane_target_q} destroy-unattached off 2>/dev/null || :; tmux -u set-window-option -t {pane_target_q} allow-passthrough on 2>/dev/null || :; tmux -u set-option -t {pane_target_q} set-titles on 2>/dev/null || :; tmux -u set-option -t {pane_target_q} set-titles-string {title_q} 2>/dev/null || :; cliora_escape=$(tmux -u show-options -sv escape-time 2>/dev/null) || cliora_escape=; case \"$cliora_escape\" in ''|*[!0-9]*) ;; *) if [ \"$cliora_escape\" -lt {REMOTE_TMUX_ESCAPE_TIME_MS} ]; then tmux -u set-option -s escape-time {REMOTE_TMUX_ESCAPE_TIME_MS} 2>/dev/null || :; fi ;; esac; fi; {}; if [ \"$cliora_mux\" = tmux ]; then tmux -u attach-session -d -t {session_target_q}; else screen -U -d -r {session_q}; fi; cliora_probe; cliora_status=$?; if [ \"$cliora_status\" -eq 1 ]; then {}; elif [ \"$cliora_status\" -eq 0 ]; then {}; else exit 46; fi",
        remote_mux_probe(session), remote_state_signal(session, "ended"), remote_state_signal(session, "ready"),
        remote_state_signal(session, "ended"), remote_state_signal(session, "disconnected")
    )
}

fn remote_state_signal(session: &str, state: &str) -> String {
    format!("printf '\\033]777;cliora;{session};{state}\\007'")
}

/// An exact identity probe. An SSH/mux error must never count as confirmed absence.
/// All session names originate in the validated durable index or our UUID generator.
/// Absence diagnostics must have the mux's expected exit status and complete,
/// single-line shape; a loader/permission error containing a phrase is unknown.
/// Screen can append CRLF/blank lines even without a PTY. Normalize only line
/// endings and blank padding; keep multiple nonempty lines and embedded controls.
pub(crate) fn remote_mux_probe(session: &str) -> String {
    let session_q = remote_shell_quote(session);
    format!(
        "{}; cliora_clean_absence() {{ printf '%s\\n' \"$1\" | sed -e \"$(printf 's/\\r$//')\" -e '/^[[:space:]]*$/d'; }}; cliora_probe() {{ cliora_known=0; cliora_unknown=0; if command -v tmux >/dev/null 2>&1; then cliora_known=1; cliora_list=$(LC_ALL=C tmux -u list-sessions -F '#{{session_name}}' 2>&1); cliora_rc=$?; if [ \"$cliora_rc\" -eq 0 ]; then if printf '%s\\n' \"$cliora_list\" | grep -Fxq -- {session_q}; then cliora_mux=tmux; return 0; fi; elif [ \"$cliora_rc\" -eq 1 ]; then cliora_list=$(cliora_clean_absence \"$cliora_list\"); case \"$cliora_list\" in *[[:cntrl:]]*) cliora_unknown=1 ;; 'no server running on '?*|'no sessions'|'error connecting to '?*' (No such file or directory)') ;; *) cliora_unknown=1 ;; esac; else cliora_unknown=1; fi; fi; if command -v screen >/dev/null 2>&1; then cliora_known=1; cliora_list=$(LC_ALL=C screen -ls 2>&1); cliora_rc=$?; if [ \"$cliora_rc\" -eq 0 ]; then if printf '%s\\n' \"$cliora_list\" | grep -Eq '[.]{session}[[:space:]]'; then cliora_mux=screen; return 0; fi; elif [ \"$cliora_rc\" -eq 1 ]; then cliora_list=$(cliora_clean_absence \"$cliora_list\"); case \"$cliora_list\" in *[[:cntrl:]]*) cliora_unknown=1 ;; 'No Sockets found'|'No Sockets found in '?*) ;; *) cliora_unknown=1 ;; esac; else cliora_unknown=1; fi; fi; if [ \"$cliora_known\" -eq 0 ] || [ \"$cliora_unknown\" -ne 0 ]; then return 2; fi; return 1; }}",
        REMOTE_USER_PATH
    )
}

#[allow(dead_code)]
pub(crate) fn remote_detach_command(session: &str) -> String {
    let session_q = remote_shell_quote(session);
    let session_target_q = remote_shell_quote(&format!("={session}"));
    format!(
        "{REMOTE_USER_PATH}; if command -v tmux >/dev/null 2>&1; then tmux -u detach-client -s {session_target_q} >/dev/null 2>&1 || :; fi; if command -v screen >/dev/null 2>&1; then screen -d {session_q} >/dev/null 2>&1 || :; fi"
    )
}

pub(crate) fn remote_end_command(session: &str) -> String {
    // Never replay the kill. Use the existing five read-only confirmations for
    // transient unknowns too; only an explicit absence observation is success.
    format!(
        "{}; cliora_probe; cliora_status=$?; if [ \"$cliora_status\" -eq 0 ]; then if [ \"$cliora_mux\" = tmux ]; then tmux -u kill-session -t '={session}' || exit 47; else screen -S {} -X quit || exit 47; fi; elif [ \"$cliora_status\" -ne 1 ]; then exit 46; fi; cliora_attempt=0; while [ \"$cliora_attempt\" -lt 5 ]; do cliora_probe; cliora_status=$?; if [ \"$cliora_status\" -eq 1 ]; then printf '%s\\n' 'CLIORA_REMOTE_ABSENT:{session}'; exit 0; fi; cliora_attempt=$((cliora_attempt + 1)); sleep 1; done; if [ \"$cliora_status\" -ne 0 ]; then exit 46; fi; exit 47",
        remote_mux_probe(session), remote_shell_quote(session)
    )
}
