//! Keeps the system from idle sleep while an ACP turn is generating (ADR-8).
//!
//! The ACP host reports every session state it publishes. A session counts as
//! generating while it is `running` or `stopping`; waiting for an approval,
//! ready, closed and failed sessions do not. The first generating session takes
//! one platform hold and the last one to stop releases it. The preference
//! `keep_awake_while_generating` (default on) gates the hold: turning it off
//! releases a hold that is in place and keeps a new one from being taken.
//!
//! A platform call that fails is only logged: a turn never depends on it. Each
//! platform hold is tied to this process, so a crash cannot leave one behind:
//! a thread's execution state ends with the process on Windows, and the macOS
//! and Linux helpers watch this process id and exit with it.

use std::collections::BTreeSet;
use std::sync::{Mutex, MutexGuard, OnceLock};

use tauri::AppHandle;

/// One platform hold. `acquire` is only called while no hold is in place and
/// `release` only after a successful `acquire`.
pub trait Inhibitor: Send {
    fn acquire(&mut self) -> Result<(), String>;
    fn release(&mut self);
}

impl Inhibitor for Box<dyn Inhibitor> {
    fn acquire(&mut self) -> Result<(), String> {
        (**self).acquire()
    }

    fn release(&mut self) {
        (**self).release()
    }
}

/// Whether a published session state is a turn that is producing output.
pub fn is_generating(state: &str) -> bool {
    matches!(state, "running" | "stopping")
}

/// The set of generating sessions and the one hold they share.
pub struct Controller<I: Inhibitor> {
    inhibitor: I,
    enabled: bool,
    remote_keep_awake: bool,
    generating: BTreeSet<String>,
    held: bool,
    /// The last attempt failed; it is not retried on every status report of
    /// the same busy period, only after the set empties or the setting changes.
    failed: bool,
}

impl<I: Inhibitor> Controller<I> {
    pub fn new(inhibitor: I, enabled: bool) -> Self {
        Self {
            inhibitor,
            enabled,
            remote_keep_awake: false,
            generating: BTreeSet::new(),
            held: false,
            failed: false,
        }
    }

    /// Record the state a session published.
    pub fn report(&mut self, session_id: &str, state: &str) {
        if is_generating(state) {
            self.generating.insert(session_id.to_owned());
        } else {
            self.generating.remove(session_id);
        }
        self.sync();
    }

    /// A session left the host without a final state report.
    pub fn forget(&mut self, session_id: &str) {
        self.generating.remove(session_id);
        self.sync();
    }

    pub fn set_enabled(&mut self, enabled: bool) {
        if self.enabled != enabled {
            self.failed = false;
        }
        self.enabled = enabled;
        self.sync();
    }

    /// Independent keep-awake hold for Mobile Remote Control (R1, ADR-5).
    /// Combined via logical OR with `keep_awake_while_generating`.
    pub fn set_remote_keep_awake(&mut self, active: bool) {
        if self.remote_keep_awake != active {
            self.failed = false;
        }
        self.remote_keep_awake = active;
        self.sync();
    }

    #[cfg(test)]
    pub fn held(&self) -> bool {
        self.held
    }

    fn sync(&mut self) {
        let wanted = (self.enabled && !self.generating.is_empty()) || self.remote_keep_awake;
        if wanted {
            if self.held || self.failed {
                return;
            }
            match self.inhibitor.acquire() {
                Ok(()) => self.held = true,
                Err(error) => {
                    self.failed = true;
                    eprintln!("生成期间阻止系统休眠失败：{error}");
                }
            }
        } else {
            if self.held {
                self.inhibitor.release();
                self.held = false;
            }
            self.failed = false;
        }
    }
}

type Shared = Mutex<Controller<Box<dyn Inhibitor>>>;

static CONTROLLER: OnceLock<Shared> = OnceLock::new();

fn controller() -> Option<MutexGuard<'static, Controller<Box<dyn Inhibitor>>>> {
    CONTROLLER.get().map(|shared| shared.lock().unwrap_or_else(|poisoned| poisoned.into_inner()))
}

/// Start tracking with the platform hold. The saved preference is applied by
/// `apply_settings`; until then no hold is taken, while the generating set is
/// already kept so the first application acts on it.
pub fn install() {
    let _ = CONTROLLER.get_or_init(|| Mutex::new(Controller::new(platform_inhibitor(), false)));
}

/// Record a published session state. Without `install` (tests, tools) nothing happens.
pub fn report(session_id: &str, state: &str) {
    if let Some(mut controller) = controller() {
        controller.report(session_id, state);
    }
}

/// A session was removed from the host.
pub fn forget(session_id: &str) {
    if let Some(mut controller) = controller() {
        controller.forget(session_id);
    }
}

/// Read the saved preference and apply it to the hold.
pub fn apply_settings(app: &AppHandle) {
    let enabled = crate::commands::app_database(app)
        .and_then(|database| database.preferences().ok())
        .map(|preferences| preferences.keep_awake_while_generating)
        .unwrap_or(true);
    set_enabled(enabled);
}

pub fn set_enabled(enabled: bool) {
    if let Some(mut controller) = controller() {
        controller.set_enabled(enabled);
    }
}

/// Enable or release the independent remote-control keep-awake hold (R1, ADR-5).
pub fn set_remote_keep_awake(active: bool) {
    if let Some(mut controller) = controller() {
        controller.set_remote_keep_awake(active);
    }
}

fn platform_inhibitor() -> Box<dyn Inhibitor> {
    #[cfg(windows)]
    {
        Box::new(windows::ExecutionState::default())
    }
    #[cfg(target_os = "macos")]
    {
        Box::new(helper::Helper::caffeinate())
    }
    #[cfg(target_os = "linux")]
    {
        Box::new(helper::Helper::systemd_inhibit())
    }
    #[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
    {
        Box::new(Unsupported)
    }
}

#[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
struct Unsupported;

#[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
impl Inhibitor for Unsupported {
    fn acquire(&mut self) -> Result<(), String> {
        Err("此平台不支持阻止系统休眠".to_owned())
    }

    fn release(&mut self) {}
}

#[cfg(windows)]
mod windows {
    use std::sync::mpsc;
    use std::thread::JoinHandle;

    use windows_sys::Win32::System::Power::{SetThreadExecutionState, ES_CONTINUOUS, ES_SYSTEM_REQUIRED};

    /// The execution state belongs to the thread that set it, so one dedicated
    /// thread sets it, waits for the release and clears it again.
    #[derive(Default)]
    pub struct ExecutionState {
        holder: Option<(mpsc::Sender<()>, JoinHandle<()>)>,
    }

    impl super::Inhibitor for ExecutionState {
        fn acquire(&mut self) -> Result<(), String> {
            let (ready_tx, ready_rx) = mpsc::channel::<bool>();
            let (stop_tx, stop_rx) = mpsc::channel::<()>();
            let handle = std::thread::Builder::new()
                .name("cliora-keep-awake".to_owned())
                .spawn(move || {
                    // SAFETY: a plain flag call on the current thread.
                    let previous = unsafe { SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED) };
                    let held = previous != 0;
                    let _ = ready_tx.send(held);
                    if !held {
                        return;
                    }
                    // Returns once the sender is dropped by `release`.
                    let _ = stop_rx.recv();
                    // SAFETY: as above; restores the thread's default state.
                    unsafe { SetThreadExecutionState(ES_CONTINUOUS) };
                })
                .map_err(|error| error.to_string())?;
            if ready_rx.recv().unwrap_or(false) {
                self.holder = Some((stop_tx, handle));
                Ok(())
            } else {
                drop(stop_tx);
                let _ = handle.join();
                Err("SetThreadExecutionState 调用失败".to_owned())
            }
        }

        fn release(&mut self) {
            if let Some((stop, handle)) = self.holder.take() {
                drop(stop);
                let _ = handle.join();
            }
        }
    }
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
mod helper {
    use std::process::{Child, Command, Stdio};

    /// A helper process that holds the inhibition while it runs and watches
    /// this process id, so it ends with the app even after a crash.
    pub struct Helper {
        program: &'static str,
        args: Vec<String>,
        child: Option<Child>,
    }

    impl Helper {
        #[cfg(target_os = "macos")]
        pub fn caffeinate() -> Self {
            Self {
                program: "caffeinate",
                args: vec!["-i".to_owned(), "-w".to_owned(), std::process::id().to_string()],
                child: None,
            }
        }

        #[cfg(target_os = "linux")]
        pub fn systemd_inhibit() -> Self {
            Self {
                program: "systemd-inhibit",
                args: [
                    "--what=idle",
                    "--who=Cliora",
                    "--why=ACP session is generating",
                    "--mode=block",
                    "tail",
                    &format!("--pid={}", std::process::id()),
                    "-f",
                    "/dev/null",
                ]
                .into_iter()
                .map(str::to_owned)
                .collect(),
                child: None,
            }
        }
    }

    impl super::Inhibitor for Helper {
        fn acquire(&mut self) -> Result<(), String> {
            let mut command = Command::new(self.program);
            command.args(&self.args).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
            // systemd-inhibit keeps its command as a child: a group lets the
            // release end both.
            #[cfg(target_os = "linux")]
            {
                use std::os::unix::process::CommandExt;
                command.process_group(0);
            }
            let child = command.spawn().map_err(|error| format!("{} 无法启动：{error}", self.program))?;
            self.child = Some(child);
            Ok(())
        }

        fn release(&mut self) {
            let Some(mut child) = self.child.take() else { return };
            #[cfg(target_os = "linux")]
            {
                let group = format!("-{}", child.id());
                let ended = Command::new("kill")
                    .args(["-TERM", "--", &group])
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status()
                    .is_ok_and(|status| status.success());
                if !ended {
                    let _ = child.kill();
                }
            }
            #[cfg(not(target_os = "linux"))]
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex as StdMutex};

    #[derive(Default)]
    struct Calls {
        acquired: usize,
        released: usize,
        fail: bool,
    }

    /// A platform stub that counts calls and can be told to fail.
    struct Stub(Arc<StdMutex<Calls>>);

    impl Inhibitor for Stub {
        fn acquire(&mut self) -> Result<(), String> {
            let mut calls = self.0.lock().unwrap();
            calls.acquired += 1;
            if calls.fail {
                Err("stub failure".to_owned())
            } else {
                Ok(())
            }
        }

        fn release(&mut self) {
            self.0.lock().unwrap().released += 1;
        }
    }

    fn controller(enabled: bool) -> (Controller<Stub>, Arc<StdMutex<Calls>>) {
        let calls = Arc::new(StdMutex::new(Calls::default()));
        (Controller::new(Stub(calls.clone()), enabled), calls)
    }

    fn counts(calls: &Arc<StdMutex<Calls>>) -> (usize, usize) {
        let calls = calls.lock().unwrap();
        (calls.acquired, calls.released)
    }

    #[test]
    fn generating_states_are_running_and_stopping_only() {
        assert!(is_generating("running"));
        assert!(is_generating("stopping"));
        for state in ["waiting_permission", "ready", "starting", "auth_required", "closed", "failed", ""] {
            assert!(!is_generating(state), "{state} must not keep the system awake");
        }
    }

    #[test]
    fn the_first_generating_session_acquires_once_and_the_last_releases_once() {
        let (mut controller, calls) = controller(true);
        controller.report("a", "ready");
        assert_eq!(counts(&calls), (0, 0));
        controller.report("a", "running");
        assert_eq!(counts(&calls), (1, 0));
        assert!(controller.held());
        // More reports and more sessions share the one hold.
        controller.report("a", "running");
        controller.report("b", "running");
        controller.report("a", "stopping");
        assert_eq!(counts(&calls), (1, 0));
        controller.report("a", "ready");
        assert_eq!(counts(&calls), (1, 0), "b still generates");
        controller.report("b", "closed");
        assert_eq!(counts(&calls), (1, 1));
        assert!(!controller.held());
        controller.report("b", "ready");
        assert_eq!(counts(&calls), (1, 1));
        // A new busy period takes a new hold.
        controller.report("c", "running");
        assert_eq!(counts(&calls), (2, 1));
    }

    #[test]
    fn waiting_for_an_approval_is_not_generating() {
        let (mut controller, calls) = controller(true);
        controller.report("a", "running");
        controller.report("a", "waiting_permission");
        assert_eq!(counts(&calls), (1, 1));
        controller.report("a", "running");
        assert_eq!(counts(&calls), (2, 1));
    }

    #[test]
    fn a_removed_session_leaves_the_set() {
        let (mut controller, calls) = controller(true);
        controller.report("a", "running");
        controller.forget("a");
        assert_eq!(counts(&calls), (1, 1));
        controller.forget("missing");
        assert_eq!(counts(&calls), (1, 1));
    }

    #[test]
    fn the_setting_off_keeps_no_hold_and_releases_one_in_place() {
        let (mut controller, calls) = controller(false);
        controller.report("a", "running");
        assert_eq!(counts(&calls), (0, 0), "disabled: nothing is acquired");
        controller.set_enabled(true);
        assert_eq!(counts(&calls), (1, 0), "enabling during a turn acquires");
        controller.set_enabled(false);
        assert_eq!(counts(&calls), (1, 1), "disabling releases the hold");
        controller.report("a", "running");
        controller.report("b", "running");
        assert_eq!(counts(&calls), (1, 1));
        controller.report("a", "ready");
        controller.report("b", "ready");
        assert_eq!(counts(&calls), (1, 1), "nothing held, nothing released");
    }

    #[test]
    fn a_failed_acquire_is_only_logged() {
        let (mut controller, calls) = controller(true);
        calls.lock().unwrap().fail = true;
        controller.report("a", "running");
        assert!(!controller.held());
        assert_eq!(counts(&calls), (1, 0));
        // The same busy period does not retry on every report.
        controller.report("a", "running");
        controller.report("b", "running");
        assert_eq!(counts(&calls), (1, 0));
        controller.report("a", "ready");
        controller.report("b", "ready");
        assert_eq!(counts(&calls), (1, 0), "a hold that was never taken is not released");
        // The next busy period tries again.
        calls.lock().unwrap().fail = false;
        controller.report("a", "running");
        assert_eq!(counts(&calls), (2, 0));
        assert!(controller.held());
    }

    #[test]
    fn remote_keep_awake_holds_independently_and_shares_single_platform_hold() {
        let (mut controller, calls) = controller(false);
        // Works even when keep_awake_while_generating is off and no sessions are generating.
        controller.set_remote_keep_awake(true);
        assert!(controller.held());
        assert_eq!(counts(&calls), (1, 0));

        // Generating sessions share the already-acquired hold.
        controller.set_enabled(true);
        controller.report("s1", "running");
        assert!(controller.held());
        assert_eq!(counts(&calls), (1, 0));

        // Stopping generation keeps the hold while remote_keep_awake is active.
        controller.report("s1", "ready");
        assert!(controller.held());
        assert_eq!(counts(&calls), (1, 0));

        // Turning off remote_keep_awake releases the hold when idle.
        controller.set_remote_keep_awake(false);
        assert!(!controller.held());
        assert_eq!(counts(&calls), (1, 1));

        // Turning off remote_keep_awake during generation keeps the hold until generation ends.
        controller.set_remote_keep_awake(true);
        controller.report("s2", "running");
        assert_eq!(counts(&calls), (2, 1));
        controller.set_remote_keep_awake(false);
        assert!(controller.held());
        assert_eq!(counts(&calls), (2, 1));
        controller.report("s2", "ready");
        assert!(!controller.held());
        assert_eq!(counts(&calls), (2, 2));
    }

    /// The real Windows call: the dedicated thread takes the execution state
    /// and gives it back when released. Held for a moment only.
    #[cfg(windows)]
    #[test]
    fn the_windows_execution_state_is_taken_and_given_back() {
        let mut state = windows::ExecutionState::default();
        state.acquire().expect("SetThreadExecutionState");
        state.release();
        // A second busy period takes it again.
        state.acquire().expect("SetThreadExecutionState again");
        state.release();
    }
}
