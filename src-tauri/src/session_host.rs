use std::collections::{HashMap, VecDeque};
use std::io::{Read, Write};
use std::sync::atomic::{AtomicBool, AtomicU8, AtomicU64, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError, SyncSender};
use std::sync::{Arc, LazyLock, Mutex, OnceLock, mpsc};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::Engine;
use portable_pty::{Child, ChildKiller, CommandBuilder, MasterPty, PtySize, native_pty_system};
use serde::Serialize;
use tauri::{AppHandle, Emitter};

use crate::adapters::LaunchMode;
use crate::launch::{LaunchPlan, LaunchResult, TerminalId};
use crate::terminal_program_resume::{self, ProgramResume};
use crate::terminal_replay::ReplayBuffer;

const REPLAY_LIMIT: usize = 256 * 1024;
/// PTY reads arrive as thousands of small chunks; one IPC event per read floods the
/// bridge with JSON and base64. Aggregate bursts for a few milliseconds instead.
const OUTPUT_FLUSH_WINDOW: Duration = Duration::from_millis(8);
const OUTPUT_FLUSH_BYTES: usize = 64 * 1024;
const OUTPUT_CHANNEL_CAPACITY: usize = 256;
const OUTPUT_EVENT: &str = "cliora:session-output";
const EXIT_EVENT: &str = "cliora:session-exit";
const STATE_EVENT: &str = "cliora:session-state";
const CREATED_EVENT: &str = "cliora:session-created";
const GRID_EVENT: &str = "cliora:session-grid";
const CONNECTING: u8 = 0;
const CONNECTED: u8 = 1;
const DISCONNECTED: u8 = 2;
const REMOTE_ENDED: u8 = 3;
const UNKNOWN: u8 = 4;
/// The reattach command's confirmed-absent status (`cliora_probe` returned 1):
/// the exact remote session this attachment addresses no longer exists.
const REMOTE_ATTACH_ABSENT_EXIT: i32 = 44;

/// How long a closed terminal's processes may take to leave: first after the hangup, then after SIGTERM.
#[cfg(unix)]
const HANGUP_GRACE: Duration = Duration::from_millis(3000);
#[cfg(unix)]
const TERMINATE_GRACE: Duration = Duration::from_millis(1500);
/// Quitting waits for all terminals at once, so its first step is shorter.
#[cfg(unix)]
const QUIT_GRACE: Duration = Duration::from_millis(1200);

static APP: OnceLock<AppHandle> = OnceLock::new();
static SESSIONS: LazyLock<Mutex<HashMap<String, Arc<Session>>>> = LazyLock::new(|| Mutex::new(HashMap::new()));
static NEXT_SEQUENCE: AtomicU64 = AtomicU64::new(1);

/// `TerminateProcess` only reaches the direct child, but npm shims run `cmd.exe` →
/// `node.exe` and CLIs spawn MCP servers of their own. Ending a session must tear
/// down the whole tree, so the child is assigned to a kill-on-close job object.
#[cfg(windows)]
pub(crate) mod process_tree {
    use std::os::raw::c_void;
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        SetInformationJobObject, TerminateJobObject, QueryInformationJobObject, JobObjectBasicAccountingInformation, JOBOBJECT_BASIC_ACCOUNTING_INFORMATION,
    };

    mod thread_snapshot {
        use super::*;
        use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
        use windows_sys::Win32::{Foundation::ERROR_NO_MORE_ITEMS, System::{
            Diagnostics::ProcessSnapshotting::*,
            Threading::{GetCurrentProcess, GetProcessIdOfThread, OpenThread, THREAD_QUERY_LIMITED_INFORMATION, THREAD_SUSPEND_RESUME},
        }};

        #[derive(Clone, Copy)]
        pub(super) struct Api {
            pub capture: unsafe extern "system" fn(HANDLE, PSS_CAPTURE_FLAGS, u32, *mut HPSS) -> u32,
            pub marker: unsafe extern "system" fn(*const PSS_ALLOCATOR, *mut HPSSWALK) -> u32,
            pub walk: unsafe extern "system" fn(HPSS, PSS_WALK_INFORMATION_CLASS, HPSSWALK, *mut c_void, u32) -> u32,
            pub free_marker: unsafe extern "system" fn(HPSSWALK) -> u32,
            pub free_snapshot: unsafe extern "system" fn(HANDLE, HPSS) -> u32,
        }

        pub(super) const API: Api = Api { capture: PssCaptureSnapshot, marker: PssWalkMarkerCreate, walk: PssWalkSnapshot, free_marker: PssWalkMarkerFree, free_snapshot: PssFreeSnapshot };

        struct Lookup<'a> { api: &'a Api, snapshot: HPSS, marker: HPSSWALK }
        impl Lookup<'_> {
            fn release(&mut self) -> bool {
                // Local capture descriptors belong to this process, not the child.
                // Disarm before freeing: a reported error must not cause a second
                // free of a descriptor with uncertain lifetime.
                let marker = std::mem::replace(&mut self.marker, std::ptr::null_mut());
                let snapshot = std::mem::replace(&mut self.snapshot, std::ptr::null_mut());
                let marker_ok = marker.is_null() || unsafe { (self.api.free_marker)(marker) == 0 };
                let snapshot_ok = snapshot.is_null() || unsafe { (self.api.free_snapshot)(GetCurrentProcess(), snapshot) == 0 };
                marker_ok && snapshot_ok
            }

            fn finish(mut self, result: Result<OwnedHandle, &'static str>) -> Result<OwnedHandle, &'static str> {
                if !self.release() {
                    return Err("无法确认挂起线程核查资源已释放，远程进程未恢复");
                }
                result
            }
        }
        impl Drop for Lookup<'_> { fn drop(&mut self) { let _ = self.release(); } }

        pub(super) fn primary_thread(child: HANDLE, pid: u32, api: &Api) -> Result<OwnedHandle, &'static str> {
            let mut lookup = Lookup { api, snapshot: std::ptr::null_mut(), marker: std::ptr::null_mut() };
            let result = (|| unsafe {
                let mut snapshot = std::ptr::null_mut();
                // IDs only; never clone memory, capture handles or thread contexts.
                if (api.capture)(child, PSS_CAPTURE_THREADS, 0, &mut snapshot) != 0 {
                    return Err("无法捕获远程挂起进程的线程快照");
                }
                lookup.snapshot = snapshot;
                let mut marker = std::ptr::null_mut();
                if (api.marker)(std::ptr::null(), &mut marker) != 0 {
                    return Err("无法建立远程挂起线程的核查游标");
                }
                lookup.marker = marker;
                let mut found = None;
                loop {
                    let mut entry: PSS_THREAD_ENTRY = std::mem::zeroed();
                    let code = (api.walk)(snapshot, PSS_WALK_THREADS, marker, &mut entry as *mut _ as *mut c_void, std::mem::size_of_val(&entry) as u32);
                    if code == ERROR_NO_MORE_ITEMS { break; }
                    if code != 0 { return Err("无法完整核查远程挂起进程的线程"); }
                    if entry.ProcessId != pid { return Err("远程挂起线程快照不属于本次请求"); }
                    if found.replace(entry.ThreadId).is_some() { return Err("远程挂起进程的主线程身份不唯一"); }
                }
                let id = found.ok_or("无法核查远程进程的挂起主线程")?;
                let raw = OpenThread(THREAD_SUSPEND_RESUME | THREAD_QUERY_LIMITED_INFORMATION, 0, id);
                if raw.is_null() { return Err("无法访问远程进程的挂起主线程"); }
                let thread = OwnedHandle::from_raw_handle(raw);
                if GetProcessIdOfThread(thread.as_raw_handle()) != pid { return Err("远程挂起主线程不属于本次请求"); }
                Ok(thread)
            })();
            // Free failures are observable before ResumeThread, while the Job
            // still owns a suspended process. Drop is only an unwind fallback.
            lookup.finish(result)
        }
    }

    pub struct Job(HANDLE);

    // Ownership is exclusive; a job handle may be closed from any thread.
    unsafe impl Send for Job {}

    impl Job {
        pub fn active_processes(&self) -> Option<u32> {
            unsafe {
                let mut accounting: JOBOBJECT_BASIC_ACCOUNTING_INFORMATION = std::mem::zeroed();
                (QueryInformationJobObject(self.0, JobObjectBasicAccountingInformation,
                    &mut accounting as *mut _ as *mut c_void,
                    std::mem::size_of_val(&accounting) as u32, std::ptr::null_mut()) != 0)
                    .then_some(accounting.ActiveProcesses)
            }
        }

        /// Job termination is asynchronous. Drain its active process count
        /// before remote pipe readers are joined and the operation completes.
        pub fn terminate_and_wait(&self) -> bool {
            use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
            use windows_sys::Win32::{
                Foundation::WAIT_OBJECT_0,
                System::{JobObjects::{JobObjectBasicProcessIdList, JOBOBJECT_BASIC_PROCESS_ID_LIST},
                    Threading::{OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE}},
            };
            unsafe {
                // ActiveProcesses may reach zero before a process handle is
                // signalled. Capture actual member handles before termination;
                // accounting alone did not close that final teardown window.
                let mut buffer = vec![0usize; 1026];
                let listed = QueryInformationJobObject(self.0, JobObjectBasicProcessIdList,
                    buffer.as_mut_ptr() as *mut c_void, (buffer.len() * std::mem::size_of::<usize>()) as u32,
                    std::ptr::null_mut()) != 0;
                let mut processes: Vec<OwnedHandle> = Vec::new();
                if listed {
                    let list = &*(buffer.as_ptr() as *const JOBOBJECT_BASIC_PROCESS_ID_LIST);
                    let ids = std::slice::from_raw_parts(list.ProcessIdList.as_ptr(), (list.NumberOfProcessIdsInList as usize).min(1024));
                    for pid in ids {
                        let handle = OpenProcess(PROCESS_SYNCHRONIZE, 0, *pid as u32);
                        if !handle.is_null() { processes.push(OwnedHandle::from_raw_handle(handle)); }
                    }
                }
                if TerminateJobObject(self.0, 1) == 0 { return false; }
                let deadline = std::time::Instant::now() + std::time::Duration::from_secs(1);
                for process in &processes {
                    let remaining = deadline.saturating_duration_since(std::time::Instant::now()).as_millis() as u32;
                    if WaitForSingleObject(process.as_raw_handle(), remaining) != WAIT_OBJECT_0 { return false; }
                }
                loop {
                    let mut accounting: JOBOBJECT_BASIC_ACCOUNTING_INFORMATION = std::mem::zeroed();
                    if QueryInformationJobObject(self.0, JobObjectBasicAccountingInformation,
                        &mut accounting as *mut _ as *mut c_void,
                        std::mem::size_of_val(&accounting) as u32, std::ptr::null_mut()) == 0 { return false; }
                    if accounting.ActiveProcesses == 0 { return listed; }
                    if std::time::Instant::now() >= deadline { return false; }
                    std::thread::sleep(std::time::Duration::from_millis(5));
                }
            }
        }

        /// Command creates this process suspended, so no askpass/helper child
        /// can escape between process creation and job assignment.
        pub fn resume_child(child: &mut std::process::Child) -> Result<Job, &'static str> {
            Self::resume_child_with(child, None, Self::assign, |thread| unsafe {
                windows_sys::Win32::System::Threading::ResumeThread(thread)
            })
        }

        fn resume_child_with(child: &mut std::process::Child, expected_pid: Option<u32>, assign: impl FnOnce(HANDLE) -> Option<Job>, resume: impl FnOnce(HANDLE) -> u32) -> Result<Job, &'static str> {
            use std::os::windows::io::AsRawHandle;
            let result = Self::assign_suspended_with(child.as_raw_handle(), expected_pid.unwrap_or_else(|| child.id()), assign, resume);
            if result.is_err() { let _ = child.kill(); let _ = child.wait(); }
            result
        }

        fn assign_suspended_with(child: HANDLE, pid: u32, assign: impl FnOnce(HANDLE) -> Option<Job>, resume: impl FnOnce(HANDLE) -> u32) -> Result<Job, &'static str> {
            Self::assign_suspended_snapshot_with(child, pid, assign, resume, &thread_snapshot::API)
        }

        fn assign_suspended_snapshot_with(child: HANDLE, pid: u32, assign: impl FnOnce(HANDLE) -> Option<Job>, resume: impl FnOnce(HANDLE) -> u32, api: &thread_snapshot::Api) -> Result<Job, &'static str> {
            use std::os::windows::io::AsRawHandle;
            let job = assign(child).ok_or("无法建立远程进程清理边界")?;
            let result = thread_snapshot::primary_thread(child, pid, api).and_then(|thread| {
                if resume(thread.as_raw_handle()) != 1 { return Err("无法安全恢复远程进程的挂起主线程"); }
                Ok(())
            });
            if let Err(error) = result {
                if !job.terminate_and_wait() { return Err("挂起进程启动失败，无法确认清理完成"); }
                return Err(error);
            }
            Ok(job)
        }

        pub fn assign(child: HANDLE) -> Option<Job> {
            unsafe {
                let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
                if job.is_null() {
                    return None;
                }
                let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
                limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                let configured = SetInformationJobObject(
                    job,
                    JobObjectExtendedLimitInformation,
                    &limits as *const _ as *const c_void,
                    std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                );
                let assigned = AssignProcessToJobObject(job, child);
                if configured == 0 || assigned == 0 {
                    CloseHandle(job);
                    return None;
                }
                Some(Job(job))
            }
        }
    }

    impl Drop for Job {
        fn drop(&mut self) {
            unsafe { CloseHandle(self.0) };
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use std::os::windows::{process::CommandExt, io::AsRawHandle};
        use windows_sys::Win32::{Foundation::{ERROR_NO_MORE_ITEMS, HANDLE}, System::{
            Diagnostics::ProcessSnapshotting::*, Threading::{GetCurrentProcess, GetCurrentThreadId, ResumeThread},
        }};

        #[derive(Default)]
        struct SnapshotProbe {
            fault: &'static str,
            captures: usize,
            markers: usize,
            snapshot_frees: usize,
            marker_frees: usize,
            actual_free_errors: usize,
            invalid_parameters: bool,
            walk_calls: usize,
            first: Option<PSS_THREAD_ENTRY>,
            resumes: usize,
        }
        thread_local! { static SNAPSHOT_PROBE: std::cell::RefCell<SnapshotProbe> = std::cell::RefCell::new(SnapshotProbe::default()); }

        unsafe extern "system" fn capture_probe(process: HANDLE, flags: PSS_CAPTURE_FLAGS, context: u32, snapshot: *mut HPSS) -> u32 {
            let fault = SNAPSHOT_PROBE.with(|s| {
                let mut s = s.borrow_mut();
                s.invalid_parameters |= flags != PSS_CAPTURE_THREADS || context != 0;
                s.fault
            });
            let code = PssCaptureSnapshot(if fault == "capture" { std::ptr::null_mut() } else { process }, flags, context, snapshot);
            if code == 0 { SNAPSHOT_PROBE.with(|s| s.borrow_mut().captures += 1); }
            code
        }

        unsafe extern "system" fn failed_marker_allocate(_: *mut c_void, _: u32) -> *mut c_void { std::ptr::null_mut() }
        unsafe extern "system" fn failed_marker_free(_: *mut c_void, _: *mut c_void) {}

        unsafe extern "system" fn marker_probe(allocator: *const PSS_ALLOCATOR, marker: *mut HPSSWALK) -> u32 {
            let failed = PSS_ALLOCATOR { Context: std::ptr::null_mut(), AllocRoutine: failed_marker_allocate as *const () as isize, FreeRoutine: failed_marker_free as *const () as isize };
            let fault = SNAPSHOT_PROBE.with(|s| s.borrow().fault);
            let code = PssWalkMarkerCreate(if fault == "marker" { &failed } else { allocator }, marker);
            if code == 0 { SNAPSHOT_PROBE.with(|s| s.borrow_mut().markers += 1); }
            code
        }

        unsafe extern "system" fn walk_probe(snapshot: HPSS, class: PSS_WALK_INFORMATION_CLASS, marker: HPSSWALK, buffer: *mut c_void, size: u32) -> u32 {
            let (fault, call, first) = SNAPSHOT_PROBE.with(|s| {
                let mut s = s.borrow_mut();
                s.walk_calls += 1;
                (s.fault, s.walk_calls, s.first)
            });
            if fault == "zero" { return ERROR_NO_MORE_ITEMS; }
            if fault == "many" && call == 2 {
                if let Some(first) = first { *(buffer as *mut PSS_THREAD_ENTRY) = first; return 0; }
            }
            let code = PssWalkSnapshot(snapshot, class, marker, buffer, if fault == "walk" { 0 } else { size });
            if code == 0 {
                let entry = &mut *(buffer as *mut PSS_THREAD_ENTRY);
                if fault == "pid" { entry.ProcessId = u32::MAX; }
                if fault == "open" { entry.ThreadId = u32::MAX; }
                if fault == "owner" { entry.ThreadId = GetCurrentThreadId(); }
                SNAPSHOT_PROBE.with(|s| s.borrow_mut().first = Some(*entry));
            }
            code
        }

        unsafe extern "system" fn free_marker_probe(marker: HPSSWALK) -> u32 {
            let code = PssWalkMarkerFree(marker);
            SNAPSHOT_PROBE.with(|s| {
                let mut s = s.borrow_mut();
                s.marker_frees += 1;
                if code != 0 { s.actual_free_errors += 1; }
                if s.fault == "free_marker" { 5 } else { code }
            })
        }

        unsafe extern "system" fn free_snapshot_probe(process: HANDLE, snapshot: HPSS) -> u32 {
            let code = PssFreeSnapshot(process, snapshot);
            SNAPSHOT_PROBE.with(|s| {
                let mut s = s.borrow_mut();
                s.snapshot_frees += 1;
                s.invalid_parameters |= process != GetCurrentProcess();
                if code != 0 { s.actual_free_errors += 1; }
                if s.fault == "free_snapshot" { 5 } else { code }
            })
        }

        #[test]
        fn suspended_fixture_child() {
            if let Some(marker) = std::env::var_os("CLIORA_SUSPENDED_CHILD_MARKER") {
                std::fs::write(marker, b"executed").unwrap();
                std::thread::sleep(std::time::Duration::from_secs(10));
            }
        }

        #[test]
        fn failed_assignment_thread_lookup_and_resume_reclaim_suspended_children() {
            let directory = tempfile::tempdir().unwrap();
            for failure in ["assignment", "lookup", "resume", "suspend_count"] {
                let marker = directory.path().join(failure);
                let mut child = std::process::Command::new(std::env::current_exe().unwrap())
                    .args(["--exact", "session_host::process_tree::tests::suspended_fixture_child"])
                    .env("CLIORA_SUSPENDED_CHILD_MARKER", &marker)
                    .creation_flags(0x0800_0004).spawn().unwrap();
                let expected = if failure == "lookup" { Some(u32::MAX) } else { None };
                let result = Job::resume_child_with(&mut child, expected,
                    |handle| if failure == "assignment" { None } else { Job::assign(handle) },
                    |_| if failure == "suspend_count" { 2 } else { u32::MAX });
                assert!(result.is_err(), "{failure}");
                assert!(child.try_wait().unwrap().is_some(), "{failure} left a suspended process");
                assert!(!marker.exists(), "{failure} executed before the containment boundary");
            }
        }

        #[test]
        fn process_snapshot_failures_release_descriptors_before_refusing_resume() {
            let directory = tempfile::tempdir().unwrap();
            let api = thread_snapshot::Api { capture: capture_probe, marker: marker_probe, walk: walk_probe, free_marker: free_marker_probe, free_snapshot: free_snapshot_probe };
            for fault in ["capture", "marker", "walk", "zero", "many", "pid", "open", "owner", "free_marker", "free_snapshot"] {
                SNAPSHOT_PROBE.with(|s| *s.borrow_mut() = SnapshotProbe { fault, ..Default::default() });
                let marker = directory.path().join(fault);
                let mut child = std::process::Command::new(std::env::current_exe().unwrap())
                    .args(["--exact", "session_host::process_tree::tests::suspended_fixture_child"])
                    .env("CLIORA_SUSPENDED_CHILD_MARKER", &marker)
                    .creation_flags(0x0800_0004).spawn().unwrap();
                let result = Job::assign_suspended_snapshot_with(child.as_raw_handle(), child.id(), Job::assign,
                    |_| { SNAPSHOT_PROBE.with(|s| s.borrow_mut().resumes += 1); u32::MAX }, &api);
                assert!(result.is_err(), "{fault}");
                if fault.starts_with("free_") { assert!(result.err().unwrap().contains("资源已释放"), "{fault}"); }
                assert!(child.try_wait().unwrap().is_some(), "{fault} left the child suspended");
                assert!(!marker.exists(), "{fault} executed before validation/descriptor cleanup");
                SNAPSHOT_PROBE.with(|s| {
                    let s = s.borrow();
                    assert_eq!(s.resumes, 0, "{fault}");
                    assert_eq!(s.captures, s.snapshot_frees, "{fault}");
                    assert_eq!(s.markers, s.marker_frees, "{fault}");
                    assert_eq!(s.actual_free_errors, 0, "{fault}");
                    assert!(!s.invalid_parameters, "{fault}");
                });
            }
        }

        #[test]
        fn process_snapshot_releases_resources_then_resumes_the_owned_thread_once() {
            let directory = tempfile::tempdir().unwrap();
            let marker = directory.path().join("validated");
            SNAPSHOT_PROBE.with(|s| *s.borrow_mut() = SnapshotProbe::default());
            let api = thread_snapshot::Api { capture: capture_probe, marker: marker_probe, walk: walk_probe, free_marker: free_marker_probe, free_snapshot: free_snapshot_probe };
            let mut child = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "session_host::process_tree::tests::suspended_fixture_child"])
                .env("CLIORA_SUSPENDED_CHILD_MARKER", &marker)
                .creation_flags(0x0800_0004).spawn().unwrap();
            let job = Job::assign_suspended_snapshot_with(child.as_raw_handle(), child.id(), Job::assign, |thread| {
                SNAPSHOT_PROBE.with(|s| {
                    let mut s = s.borrow_mut();
                    assert_eq!((s.captures, s.markers, s.snapshot_frees, s.marker_frees), (1, 1, 1, 1));
                    assert_eq!(s.actual_free_errors, 0);
                    assert!(!s.invalid_parameters);
                    s.resumes += 1;
                });
                unsafe { ResumeThread(thread) }
            }, &api).unwrap();
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
            while !marker.exists() && std::time::Instant::now() < deadline { std::thread::sleep(std::time::Duration::from_millis(10)); }
            let executed = marker.exists();
            assert!(job.terminate_and_wait());
            assert!(child.try_wait().unwrap().is_some());
            assert!(executed);
            SNAPSHOT_PROBE.with(|s| assert_eq!(s.borrow().resumes, 1));
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompanionTerminalSnapshot {
    pub id: String,
    pub owner_session_id: String,
    pub directory: String,
    pub shell: String,
    pub running: bool,
    pub exit_code: Option<i32>,
    pub started_at: u64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSnapshot {
    pub id: String,
    pub tool_id: String,
    pub project_id: Option<String>,
    pub directory: String,
    pub mode: LaunchMode,
    pub running: bool,
    pub exit_code: Option<i32>,
    pub started_at: u64,
    pub connection_state: &'static str,
    pub exit_reason: &'static str,
    pub reattachable: bool,
    pub remote_session_id: Option<String>,
    pub remote_end_result: Option<RemoteEndResult>,
    pub state_revision: u64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteEndResult {
    pub outcome: &'static str,
    pub stage: String,
    pub exit_code: Option<i32>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SessionBytes {
    session_id: String,
    data_base64: String,
    /// Stream offset of the first byte, so a view can skip what its replay already held.
    offset: u64,
}

/// Recent output for a view that mounts after the session started.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplaySnapshot {
    /// Mode prelude plus the retained output.
    pub data_base64: String,
    /// Stream offset just past the newest byte in `data_base64`.
    pub end_offset: u64,
    pub cols: u16,
    pub rows: u16,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SessionExit {
    session_id: String,
    exit_code: Option<i32>,
    state_revision: u64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SessionGridEvent {
    session_id: String,
    cols: u16,
    rows: u16,
    owner: mobile_protocol::PtyWidthOwner,
}

/// Bounded raw-byte ring buffer tracking exact stream offsets for mobile PTY delta replay (ADR-3).
struct RawOffsetBuffer {
    bytes: VecDeque<u8>,
    end: u64,
    limit: usize,
}

impl RawOffsetBuffer {
    fn new(limit: usize) -> Self {
        Self {
            bytes: VecDeque::new(),
            end: 0,
            limit,
        }
    }

    fn push(&mut self, data: &[u8]) {
        self.end = self.end.saturating_add(data.len() as u64);
        if data.len() >= self.limit {
            self.bytes.clear();
            self.bytes.extend(&data[data.len() - self.limit..]);
            return;
        }
        let overflow = self
            .bytes
            .len()
            .saturating_add(data.len())
            .saturating_sub(self.limit);
        if overflow > 0 {
            self.bytes.drain(..overflow);
        }
        self.bytes.extend(data);
    }

    fn start_offset(&self) -> u64 {
        self.end.saturating_sub(self.bytes.len() as u64)
    }

    /// Return `Some(delta_bytes)` if `after_offset` is still retained in this buffer,
    /// or `None` when the buffer has wrapped past `after_offset` (caller falls back to full snapshot).
    fn delta_since(&self, after_offset: u64) -> Option<Vec<u8>> {
        let start = self.start_offset();
        if after_offset < start || after_offset > self.end {
            return None;
        }
        let skip = usize::try_from(after_offset - start).ok()?;
        let mut out = Vec::with_capacity(self.bytes.len().saturating_sub(skip));
        let (first, second) = self.bytes.as_slices();
        if skip < first.len() {
            out.extend_from_slice(&first[skip..]);
            out.extend_from_slice(second);
        } else {
            out.extend_from_slice(&second[skip - first.len()..]);
        }
        Some(out)
    }
}

struct Session {
    id: String,
    sequence: u64,
    started_at: u64,
    tool_id: String,
    project_id: Option<String>,
    companion_owner: Option<String>,
    directory: Mutex<String>,
    paste_files: Mutex<Vec<tempfile::TempDir>>,
    secret_session: Mutex<Option<crate::secrets::session::LocalSession>>,
    program_resume: Option<Mutex<ProgramResume>>,
    mode: LaunchMode,
    running: AtomicBool,
    exit_code: Mutex<Option<i32>>,
    master: Mutex<Option<Box<dyn MasterPty + Send>>>,
    writer: Mutex<Option<Box<dyn Write + Send>>>,
    grid: Mutex<PtySize>,
    width_owner: Mutex<mobile_protocol::PtyWidthOwner>,
    transport_generation: AtomicU64,
    child: Mutex<Box<dyn Child + Send + Sync>>,
    killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
    replay: Mutex<ReplayBuffer>,
    raw_replay: Mutex<RawOffsetBuffer>,
    remote: bool,
    executable: std::path::PathBuf,
    remote_session_id: Option<String>,
    remote_end_args: Option<Vec<String>>,
    environment: Vec<(String, String)>,
    connection: AtomicU8,
    state_revision: AtomicU64,
    remote_end_result: Mutex<Option<RemoteEndResult>>,
    operation: Mutex<()>,
    /// The local CLI's process group; none for a remote session, whose processes are not here.
    #[cfg(unix)]
    group: Option<ProcessGroup>,
    #[cfg(windows)]
    job: Mutex<Option<process_tree::Job>>,
}

pub fn install(app: AppHandle) {
    let _ = APP.set(app);
}

pub fn start(plan: LaunchPlan, credential: Option<&(String, String)>) -> Result<LaunchResult, String> {
    start_with_baseline(plan, credential, None)
}

pub(crate) fn start_with_baseline(plan: LaunchPlan, credential: Option<&(String, String)>, restored: Option<Option<crate::session_baseline::SessionBaseline>>) -> Result<LaunchResult, String> {
    let remote = plan.project_id.as_deref().is_some_and(|id| id.starts_with("remote:"));
    if !remote && !plan.executable.is_file() {
        return Err("CLI 可执行文件不存在，请在工具页重新检测".into());
    }
    if !remote && !plan.directory.is_dir() {
        return Err("工作目录不存在".into());
    }
    let size = PtySize { rows: 24, cols: 80, pixel_width: 0, pixel_height: 0 };
    let pair = native_pty_system().openpty(size).map_err(|error| format!("无法创建会话终端：{error}"))?;
    // Canonical Windows paths carry the `\\?\` prefix. cmd.exe (npm `.cmd` shims) rejects
    // such a working directory and silently falls back to C:\Windows.
    let directory = crate::launch::terminal_path(&plan.directory)?;
    let (program, args) = hosted_command(&plan)?;
    let mut command = CommandBuilder::new(&program);
    if !remote {
        command.cwd(&directory);
    }
    command.args(args);
    // Windows OpenSSH sends TERM=dumb when Cliora itself has no TERM
    // environment variable. That makes interactive remote CLIs such as
    // Codex prompt for a fallback or exit before the workbench can attach.
    // The PTY is a real xterm-compatible terminal, so advertise it explicitly.
    if remote {
        command.env("TERM", "xterm-256color");
    }
    apply_environment(&mut command, &plan, credential);
    command.env_remove(terminal_program_resume::ENV);
    let program_resume = if remote {
        None
    } else {
        crate::adapters::Registry::builtins().get(&plan.tool_id)
            .and_then(|adapter| adapter.program_resume_parser())
            .map(|parser| ProgramResume::new(directory.clone(), parser))
    };
    if let Some(resume) = &program_resume {
        command.env(terminal_program_resume::ENV, resume.token());
    }
    let secret_session = if remote {
        command.env_remove(crate::secrets::session::ENV);
        None
    } else {
        let session = crate::secrets::session::LocalSession::new();
        command.env(crate::secrets::session::ENV, session.token());
        Some(session)
    };
    let id = uuid::Uuid::new_v4().to_string();
    // Record where this session starts before the CLI can change anything, so
    // "changes" and the review baseline later mean what this session did.
    if !remote {
        match restored {
            Some(baseline) => crate::session_baseline::restore(&id, baseline),
            None => crate::session_baseline::capture(&id, &plan.directory),
        }
    }
    let context = if remote { crate::remote::operations::current() } else { None };
    let slot = context.as_ref().map(|context| crate::remote::operations::acquire_bound(context)).transpose().map_err(|error| error.to_string())?;
    if let Some(context) = &context { context.check().map_err(|error| error.to_string())?; }
    let mut child = match pair.slave.spawn_command(command) {
        Ok(child) => child,
        Err(error) => {
            crate::session_baseline::forget(&id);
            return Err(format!("无法在工作台启动 CLI：{error}"));
        }
    };
    #[cfg(target_os = "macos")]
    if let (Some(session), Some(pid)) = (&secret_session, child.process_id()) {
        session.bind_root(pid);
    }
    if let Some(context) = &context { context.dispatched(); }
    // A persistent PTY is not a short remote read; only admission/spawn uses
    // the ordinary scheduler slot, never its long-lived connection.
    drop(slot);
    let reader = match pair.master.try_clone_reader() {
        Ok(reader) => reader,
        Err(error) => {
            let _ = child.kill();
            return Err(format!("无法读取会话输出：{error}"));
        }
    };
    let writer = match pair.master.take_writer() {
        Ok(writer) => writer,
        Err(error) => {
            let _ = child.kill();
            return Err(format!("无法写入会话：{error}"));
        }
    };
    let started_at = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0);
    #[cfg(windows)]
    let job = child.as_raw_handle().and_then(process_tree::Job::assign);
    #[cfg(unix)]
    let group = child.process_id().and_then(ProcessGroup::new);
    let session = Arc::new(Session {
        id: id.clone(),
        sequence: NEXT_SEQUENCE.fetch_add(1, Ordering::SeqCst),
        started_at,
        tool_id: plan.tool_id.clone(),
        project_id: plan.project_id.clone(),
        companion_owner: None,
        directory: Mutex::new(directory),
        paste_files: Mutex::new(Vec::new()),
        secret_session: Mutex::new(secret_session),
        mode: plan.mode,
        running: AtomicBool::new(true),
        exit_code: Mutex::new(None),
        master: Mutex::new(Some(pair.master)),
        writer: Mutex::new(Some(writer)),
        grid: Mutex::new(size),
        width_owner: Mutex::new(mobile_protocol::PtyWidthOwner::Desktop),
        transport_generation: AtomicU64::new(0),
        killer: Mutex::new(child.clone_killer()),
        child: Mutex::new(child),
        replay: Mutex::new(ReplayBuffer::new(REPLAY_LIMIT)),
        raw_replay: Mutex::new(RawOffsetBuffer::new(REPLAY_LIMIT)),
        program_resume: program_resume.map(Mutex::new),
        remote,
        executable: program,
        remote_session_id: plan.remote_session_id.clone(),
        remote_end_args: plan.remote_end_args.clone(),
        environment: plan.environment.clone(),
        connection: AtomicU8::new(if remote { CONNECTING } else { CONNECTED }),
        state_revision: AtomicU64::new(0),
        remote_end_result: Mutex::new(None),
        operation: Mutex::new(()),
        #[cfg(unix)]
        group,
        #[cfg(windows)]
        job: Mutex::new(job),
    });
    sessions().insert(id.clone(), Arc::clone(&session));
    if let Err(error) = attach_reader(Arc::clone(&session), reader) {
        sessions().remove(&id);
        crate::session_baseline::forget(&id);
        end_child(&session);
        return Err(error);
    }
    let created_snapshot = session.snapshot();
    emit(CREATED_EVENT, created_snapshot.clone());
    crate::mobile_remote::events::publish_pty_created(&created_snapshot);
    Ok(LaunchResult {
        tool_id: plan.tool_id,
        project_id: plan.project_id,
        mode: plan.mode,
        terminal: TerminalId::Workbench,
        interaction: plan.interaction,
        status: "session_started",
        session_id: Some(id),
        remote_session_id: plan.remote_session_id,
        warnings: Vec::new(),
    })
}

fn hosted_command(plan: &LaunchPlan) -> Result<(std::path::PathBuf, Vec<String>), String> {
    let executable = crate::launch::terminal_path(&plan.executable)?;
    let script = plan.executable.extension().and_then(|ext| ext.to_str()).is_some_and(|ext| ext.eq_ignore_ascii_case("ps1"));
    #[cfg(windows)]
    if script {
        let mut args = vec!["-NoProfile".into(), "-ExecutionPolicy".into(), "Bypass".into(), "-File".into(), executable];
        args.extend(plan.cli_args.iter().cloned());
        return Ok((std::path::PathBuf::from("powershell.exe"), args));
    }
    #[cfg(not(windows))]
    let _ = script;
    Ok((std::path::PathBuf::from(executable), plan.cli_args.clone()))
}

fn attach_reader(session: Arc<Session>, reader: Box<dyn Read + Send>) -> Result<(), String> {
    #[cfg(test)]
    if REJECT_READER_THREAD.load(Ordering::SeqCst) {
        return Err("无法接收会话输出：测试拒绝创建读取线程".into());
    }
    let generation = session.transport_generation.load(Ordering::SeqCst);
    let name = format!("cliora-session-{}", session.id);
    let reading = Arc::clone(&session);
    thread::Builder::new()
        .name(name)
        .spawn(move || read_output(reading, reader, generation))
        .map_err(|error| format!("无法接收会话输出：{error}"))?;
    // ConPTY keeps its output pipe open until the master closes, even after
    // a process exits. Windows local sessions need the same close handshake;
    // the watcher also waits for descendants when a launch shim hands off.
    thread::Builder::new()
        .name(format!("cliora-session-exit-{}", session.id))
        .spawn(move || watch_child(session, generation))
        .map_err(|error| format!("无法监视会话进程：{error}"))?;
    Ok(())
}

fn watch_child(session: Arc<Session>, generation: u64) {
    {
        let Ok(mut child) = session.child.lock() else { return };
        if session.transport_generation.load(Ordering::SeqCst) != generation { return; }
        if child.wait().is_err() { let _ = child.kill(); }
        #[cfg(unix)]
        if let Some(group) = &session.group { group.reaped.store(true, Ordering::SeqCst); }
    }
    #[cfg(windows)]
    if !session.remote {
        loop {
            if session.transport_generation.load(Ordering::SeqCst) != generation
                || !session.running.load(Ordering::SeqCst) { return; }
            let drained = match session.job.lock() {
                Ok(job) => job.as_ref().is_none_or(|job| job.active_processes() == Some(0)),
                Err(_) => return,
            };
            if drained { break; }
            // Never hold the operation or job lock while waiting: explicit end
            // must still be able to stop an active descendant.
            thread::sleep(Duration::from_millis(50));
        }
    }
    let Ok(_operation) = session.operation.lock() else { return };
    if session.transport_generation.load(Ordering::SeqCst) == generation {
        // The ended session stays in the UI for replay. Its read authorization
        // ends with the processes, even if a descendant still has the Unix PTY.
        session.end_secret_access();
        #[cfg(windows)]
        if let Ok(mut job) = session.job.lock() { *job = None; }
        if session.remote || cfg!(windows) { close_pty(&session); }
    }
}

fn close_pty(session: &Session) {
    if let Ok(mut writer) = session.writer.lock() { *writer = None; }
    let master = session.master.lock().ok().and_then(|mut master| master.take());
    // Drop without holding a Session lock: ClosePseudoConsole drains its final
    // output while the reader continues forwarding it in stream order.
    drop(master);
}

/// Open an isolated local companion PTY terminal bound to `owner_session_id`.
/// Companion terminals are strictly excluded from `list()`, `cliora:session-created`,
/// `mobile_remote`, and `workbench_restore`, and are torn down automatically via
/// `close_for_owner` and `shutdown`.
pub fn open_companion(
    owner_session_id: &str,
    directory: &std::path::Path,
) -> Result<CompanionTerminalSnapshot, String> {
    let (program, args, shell_label) = default_interactive_shell()?;
    open_companion_with_command(owner_session_id, directory, program, args, shell_label)
}

fn open_companion_with_command(
    owner_session_id: &str,
    directory: &std::path::Path,
    program: std::path::PathBuf,
    args: Vec<String>,
    shell_label: String,
) -> Result<CompanionTerminalSnapshot, String> {
    let owner = owner_session_id.trim();
    if owner.is_empty() {
        return Err("缺少所属会话 ID，无法打开伴随终端".into());
    }
    if is_companion(owner) {
        return Err("伴随终端不能作为另一个伴随终端的所属会话".into());
    }
    let canonical = directory
        .canonicalize()
        .map_err(|_| "工作目录不存在或无法访问，无法打开伴随终端".to_string())?;
    if !canonical.is_dir() {
        return Err("目标路径不是有效目录，无法打开伴随终端".into());
    }
    if !program.is_file() {
        return Err("找不到可用的系统 Shell，无法打开伴随终端".into());
    }
    let size = PtySize { rows: 24, cols: 80, pixel_width: 0, pixel_height: 0 };
    let pair = native_pty_system()
        .openpty(size)
        .map_err(|error| format!("无法创建伴随终端：{error}"))?;
    let directory_text = crate::launch::terminal_path(&canonical)?;
    let mut command = CommandBuilder::new(&program);
    command.cwd(&directory_text);
    command.args(args);
    if let Some(path) = crate::process_environment::path() {
        command.env("PATH", path);
    }
    command.env_remove("NO_COLOR");
    command.env("TERM", "xterm-256color");
    command.env("COLORTERM", "truecolor");
    command.env("TERM_PROGRAM", "Cliora");
    if matches!(std::env::var("FORCE_COLOR").as_deref(), Ok("0") | Ok("false")) {
        command.env_remove("FORCE_COLOR");
    }
    command.env_remove(crate::secrets::session::ENV);
    command.env_remove(terminal_program_resume::ENV);

    let mut child = pair
        .slave
        .spawn_command(command)
        .map_err(|error| format!("无法启动伴随终端 Shell：{error}"))?;
    let reader = match pair.master.try_clone_reader() {
        Ok(reader) => reader,
        Err(error) => {
            let _ = child.kill();
            return Err(format!("无法读取伴随终端输出：{error}"));
        }
    };
    let writer = match pair.master.take_writer() {
        Ok(writer) => writer,
        Err(error) => {
            let _ = child.kill();
            return Err(format!("无法写入伴随终端：{error}"));
        }
    };
    let id = uuid::Uuid::new_v4().to_string();
    let started_at = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0);
    #[cfg(windows)]
    let job = child.as_raw_handle().and_then(process_tree::Job::assign);
    #[cfg(unix)]
    let group = child.process_id().and_then(ProcessGroup::new);
    let session = Arc::new(Session {
        id: id.clone(),
        sequence: NEXT_SEQUENCE.fetch_add(1, Ordering::SeqCst),
        started_at,
        tool_id: shell_label,
        project_id: None,
        companion_owner: Some(owner.to_owned()),
        directory: Mutex::new(directory_text),
        paste_files: Mutex::new(Vec::new()),
        secret_session: Mutex::new(None),
        mode: LaunchMode::Normal,
        running: AtomicBool::new(true),
        exit_code: Mutex::new(None),
        master: Mutex::new(Some(pair.master)),
        writer: Mutex::new(Some(writer)),
        grid: Mutex::new(size),
        width_owner: Mutex::new(mobile_protocol::PtyWidthOwner::Desktop),
        transport_generation: AtomicU64::new(0),
        killer: Mutex::new(child.clone_killer()),
        child: Mutex::new(child),
        replay: Mutex::new(ReplayBuffer::new(REPLAY_LIMIT)),
        raw_replay: Mutex::new(RawOffsetBuffer::new(REPLAY_LIMIT)),
        program_resume: None,
        remote: false,
        executable: program,
        remote_session_id: None,
        remote_end_args: None,
        environment: Vec::new(),
        connection: AtomicU8::new(CONNECTED),
        state_revision: AtomicU64::new(0),
        remote_end_result: Mutex::new(None),
        operation: Mutex::new(()),
        #[cfg(unix)]
        group,
        #[cfg(windows)]
        job: Mutex::new(job),
    });
    sessions().insert(id.clone(), Arc::clone(&session));
    if let Err(error) = attach_reader(Arc::clone(&session), reader) {
        sessions().remove(&id);
        end_child(&session);
        return Err(error);
    }
    Ok(session.companion_snapshot())
}

/// List companion terminals currently bound to `owner_session_id`.
pub fn list_companions(owner_session_id: &str) -> Vec<CompanionTerminalSnapshot> {
    let mut items: Vec<_> = sessions()
        .values()
        .filter(|session| session.companion_owner.as_deref() == Some(owner_session_id))
        .cloned()
        .collect();
    items.sort_by_key(|session| session.sequence);
    items.into_iter().map(|session| session.companion_snapshot()).collect()
}

/// Close one companion terminal by its terminal id. Refuses non-companion sessions.
pub fn close_companion(terminal_id: &str) -> Result<(), String> {
    let session = lookup(terminal_id)?;
    if session.companion_owner.is_none() {
        return Err("目标会话不是伴随终端".into());
    }
    let _operation = session.operation.lock().map_err(|_| "会话状态不可用")?;
    end_child(&session);
    session.paste_files.lock().map_err(|_| "会话状态不可用")?.clear();
    sessions().remove(terminal_id);
    Ok(())
}

/// Cascade-close all companion terminals owned by `owner_session_id`.
/// Returns the number of companion terminals closed.
pub fn close_for_owner(owner_session_id: &str) -> usize {
    let owned: Vec<Arc<Session>> = {
        let mut map = sessions();
        let ids: Vec<String> = map
            .iter()
            .filter(|(_, session)| session.companion_owner.as_deref() == Some(owner_session_id))
            .map(|(id, _)| id.clone())
            .collect();
        ids.into_iter().filter_map(|id| map.remove(&id)).collect()
    };
    let count = owned.len();
    for session in owned {
        let _operation = session.operation.lock().unwrap_or_else(|error| error.into_inner());
        end_child(&session);
        if let Ok(mut files) = session.paste_files.lock() {
            files.clear();
        }
    }
    count
}

fn default_interactive_shell() -> Result<(std::path::PathBuf, Vec<String>, String), String> {
    #[cfg(windows)]
    {
        for dir in crate::process_environment::directories() {
            let candidate = dir.join("pwsh.exe");
            if candidate.is_file() {
                return Ok((candidate, vec!["-NoLogo".into()], "pwsh".into()));
            }
        }
        for env_key in ["ProgramFiles", "ProgramW6432"] {
            if let Some(root) = std::env::var_os(env_key) {
                let candidate = std::path::PathBuf::from(root).join(r"PowerShell\7\pwsh.exe");
                if candidate.is_file() {
                    return Ok((candidate, vec!["-NoLogo".into()], "pwsh".into()));
                }
            }
        }
        for dir in crate::process_environment::directories() {
            let candidate = dir.join("powershell.exe");
            if candidate.is_file() {
                return Ok((candidate, vec!["-NoLogo".into()], "powershell".into()));
            }
        }
        let comspec = std::env::var_os("ComSpec")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(|| std::path::PathBuf::from(r"C:\Windows\System32\cmd.exe"));
        if comspec.is_file() {
            return Ok((comspec, vec!["/Q".into()], "cmd".into()));
        }
        Err("找不到可用的系统 Shell".into())
    }
    #[cfg(not(windows))]
    {
        if let Some(raw) = std::env::var_os("SHELL") {
            let candidate = std::path::PathBuf::from(raw);
            if candidate.is_absolute() && candidate.is_file() {
                let label = candidate
                    .file_name()
                    .and_then(|name| name.to_str())
                    .unwrap_or("shell")
                    .to_owned();
                let args = if label == "sh" { vec!["-i".into()] } else { Vec::new() };
                return Ok((candidate, args, label));
            }
        }
        for (path, label) in [("/bin/zsh", "zsh"), ("/bin/bash", "bash"), ("/bin/sh", "sh")] {
            let candidate = std::path::PathBuf::from(path);
            if candidate.is_file() {
                let args = if label == "sh" { vec!["-i".into()] } else { Vec::new() };
                return Ok((candidate, args, label.to_owned()));
            }
        }
        Err("找不到可用的系统 Shell".into())
    }
}

pub fn list() -> Vec<SessionSnapshot> {
    let mut items: Vec<_> = sessions()
        .values()
        .filter(|session| session.companion_owner.is_none())
        .cloned()
        .collect();
    items.sort_by_key(|session| session.sequence);
    items.into_iter().map(|session| session.snapshot()).collect()
}

pub fn replay(id: &str) -> Result<String, String> {
    Ok(replay_snapshot(id)?.data_base64)
}

/// Whether `id` is an isolated companion terminal session.
pub fn is_companion(id: &str) -> bool {
    sessions()
        .get(id)
        .is_some_and(|session| session.companion_owner.is_some())
}

/// Working directory of a local session. Remote sessions run elsewhere, so they have none here.
pub fn local_directory(id: &str) -> Result<Option<std::path::PathBuf>, String> {
    let session = lookup(id)?;
    let directory = session.directory.lock().map_err(|_| "会话状态不可用")?.clone();
    if session.remote || directory.trim().is_empty() {
        return Ok(None);
    }
    Ok(Some(std::path::PathBuf::from(directory)))
}

/// Working directory of a top-level local session eligible to own companion
/// terminals. Rejects companion sessions so companion terminals can never nest.
pub fn local_owner_directory(id: &str) -> Result<Option<std::path::PathBuf>, String> {
    let session = lookup(id)?;
    if session.companion_owner.is_some() {
        return Err("伴随终端不能作为另一个伴随终端的所属会话".into());
    }
    let directory = session.directory.lock().map_err(|_| "会话状态不可用")?.clone();
    if session.remote || directory.trim().is_empty() {
        return Ok(None);
    }
    Ok(Some(std::path::PathBuf::from(directory)))
}

/// Accept a shell-reported current directory for local sessions. The path is
/// canonicalized before it becomes visible to the workbench, so OSC directory
/// metadata cannot make the UI display a missing or malformed location.
pub fn set_directory(id: &str, directory: &str) -> Result<String, String> {
    let session = lookup(id)?;
    if session.remote {
        return Err("远程会话的目录由远端终端管理".into());
    }
    let path = std::path::Path::new(directory);
    let canonical = path.canonicalize().map_err(|_| "终端报告的工作目录不存在或无法访问".to_owned())?;
    if !canonical.is_dir() {
        return Err("终端报告的路径不是目录".into());
    }
    let value = crate::launch::terminal_path(&canonical)?;
    *session.directory.lock().map_err(|_| "会话状态不可用")? = value.clone();
    Ok(value)
}

pub fn replay_snapshot(id: &str) -> Result<ReplaySnapshot, String> {
    let session = lookup(id)?;
    let size = *session.grid.lock().map_err(|_| "会话状态不可用")?;
    let (bytes, end_offset) = session.replay.lock().map_err(|_| "会话状态不可用")?.snapshot();
    Ok(ReplaySnapshot { data_base64: base64::engine::general_purpose::STANDARD.encode(bytes), end_offset, cols: size.cols, rows: size.rows })
}

/// Replay PTY bytes for mobile remote clients with exact offset catch-up or full snapshot fallback (R2, R6, ADR-3).
pub fn replay_since(id: &str, after_offset: Option<u64>) -> Result<mobile_protocol::PtyReplayPayload, String> {
    let session = lookup(id)?;
    if session.companion_owner.is_some() {
        return Err("会话不存在".into());
    }
    let size = *session.grid.lock().map_err(|_| "会话状态不可用")?;
    let owner = session
        .width_owner
        .lock()
        .map_err(|_| "会话状态不可用")?
        .clone();
    if let Some(cursor) = after_offset {
        let raw = session.raw_replay.lock().map_err(|_| "会话状态不可用")?;
        if let Some(delta) = raw.delta_since(cursor) {
            return Ok(mobile_protocol::PtyReplayPayload {
                session_id: id.to_owned(),
                data_base64: base64::engine::general_purpose::STANDARD.encode(delta),
                start_offset: cursor,
                end_offset: raw.end,
                cols: size.cols,
                rows: size.rows,
                truncated: false,
                owner,
            });
        }
    }
    let (bytes, end_offset) = session.replay.lock().map_err(|_| "会话状态不可用")?.snapshot();
    let raw_start = session
        .raw_replay
        .lock()
        .map_err(|_| "会话状态不可用")?
        .start_offset();
    let truncated = match after_offset {
        Some(cursor) => cursor < raw_start || cursor > end_offset,
        None => raw_start > 0,
    };
    Ok(mobile_protocol::PtyReplayPayload {
        session_id: id.to_owned(),
        data_base64: base64::engine::general_purpose::STANDARD.encode(bytes),
        start_offset: raw_start,
        end_offset,
        cols: size.cols,
        rows: size.rows,
        truncated,
        owner,
    })
}

/// Return current grid size and width ownership for one PTY session (R6, ADR-4).
pub fn grid_state(id: &str) -> Result<mobile_protocol::PtyGridState, String> {
    let session = lookup(id)?;
    if session.companion_owner.is_some() {
        return Err("会话不存在".into());
    }
    let size = *session.grid.lock().map_err(|_| "会话状态不可用")?;
    let owner = session
        .width_owner
        .lock()
        .map_err(|_| "会话状态不可用")?
        .clone();
    Ok(mobile_protocol::PtyGridState {
        session_id: id.to_owned(),
        cols: size.cols,
        rows: size.rows,
        owner,
    })
}

/// Return grid states for all live/retained PTY sessions.
pub fn list_grid_states() -> Vec<mobile_protocol::PtyGridState> {
    let mut items: Vec<_> = sessions()
        .values()
        .filter(|session| session.companion_owner.is_none())
        .cloned()
        .collect();
    items.sort_by_key(|session| session.sequence);
    items
        .into_iter()
        .filter_map(|session| {
            let size = *session.grid.lock().ok()?;
            let owner = session.width_owner.lock().ok()?.clone();
            Some(mobile_protocol::PtyGridState {
                session_id: session.id.clone(),
                cols: size.cols,
                rows: size.rows,
                owner,
            })
        })
        .collect()
}

/// Explicitly transfer PTY terminal column width ownership (desktop vs mobile) and optionally resize (R6, ADR-4).
pub fn set_width_owner(
    id: &str,
    owner: mobile_protocol::PtyWidthOwner,
    requested_size: Option<(u16, u16)>,
) -> Result<mobile_protocol::PtyGridState, String> {
    let session = lookup(id)?;
    if session.companion_owner.is_some() {
        return Err("会话不存在".into());
    }
    if !session.running.load(Ordering::SeqCst) {
        return Err("会话已经结束".into());
    }
    *session.width_owner.lock().map_err(|_| "会话状态不可用")? = owner.clone();
    if let Some((cols, rows)) = requested_size {
        resize_inner(&session, cols, rows)?;
    }
    let state = grid_state(id)?;
    emit_grid_state(&state);
    Ok(state)
}

/// Resize a PTY session only when `requester` currently owns terminal width (R6).
pub fn resize_owned(
    id: &str,
    cols: u16,
    rows: u16,
    requester: &mobile_protocol::PtyWidthOwner,
) -> Result<mobile_protocol::PtyGridState, String> {
    let session = lookup(id)?;
    if session.companion_owner.is_some() {
        return Err("会话不存在".into());
    }
    if !session.running.load(Ordering::SeqCst) {
        return Err("会话已经结束".into());
    }
    let current_owner = session
        .width_owner
        .lock()
        .map_err(|_| "会话状态不可用")?
        .clone();
    if &current_owner != requester {
        return Err("当前终端列宽由另一端控制，请先切换宽度归属".into());
    }
    resize_inner(&session, cols, rows)?;
    let state = grid_state(id)?;
    emit_grid_state(&state);
    Ok(state)
}

/// Release width ownership back to Desktop for all PTY sessions owned by a disconnected mobile device.
pub fn release_mobile_width_owner(device_id: &str) {
    let all: Vec<Arc<Session>> = sessions()
        .values()
        .filter(|session| session.companion_owner.is_none())
        .cloned()
        .collect();
    for session in all {
        let released = if let Ok(mut owner) = session.width_owner.lock() {
            match &*owner {
                mobile_protocol::PtyWidthOwner::Mobile { device_id: held } if held == device_id => {
                    *owner = mobile_protocol::PtyWidthOwner::Desktop;
                    true
                }
                _ => false,
            }
        } else {
            false
        };
        if released {
            if let Ok(state) = grid_state(&session.id) {
                emit_grid_state(&state);
            }
        }
    }
}

fn emit_grid_state(state: &mobile_protocol::PtyGridState) {
    emit(
        GRID_EVENT,
        SessionGridEvent {
            session_id: state.session_id.clone(),
            cols: state.cols,
            rows: state.rows,
            owner: state.owner.clone(),
        },
    );
    crate::mobile_remote::events::publish_pty_grid(state.clone());
}

pub fn write(id: &str, data_base64: &str) -> Result<(), String> {
    write_bytes(id, &decode_input(data_base64)?)
}

pub(crate) fn write_bytes(id: &str, bytes: &[u8]) -> Result<(), String> {
    if bytes.len() > MAX_INPUT_BASE64 / 4 * 3 {
        return Err("输入过长".into());
    }
    let session = lookup(id)?;
    if !session.running.load(Ordering::SeqCst) {
        return Err("会话已经结束".into());
    }
    let mut writer = session.writer.lock().map_err(|_| "会话状态不可用")?;
    let writer = writer.as_mut().ok_or("会话连接已关闭")?;
    writer.write_all(bytes).map_err(|error| format!("无法写入会话：{error}"))?;
    writer.flush().map_err(|error| format!("无法写入会话：{error}"))?;
    Ok(())
}

fn resize_inner(session: &Session, cols: u16, rows: u16) -> Result<bool, String> {
    if !(1..=500).contains(&cols) || !(1..=500).contains(&rows) {
        return Err("会话尺寸无效".into());
    }
    if !session.running.load(Ordering::SeqCst) {
        return Err("会话已经结束".into());
    }
    let master = session.master.lock().map_err(|_| "会话状态不可用")?;
    let master = master.as_ref().ok_or("会话连接已关闭")?;
    // A resize to the grid the PTY already has is not a no-op for the CLI: ConPTY and
    // SIGWINCH both make full-screen CLIs redraw their live region, and switching back to
    // a session re-sends its unchanged grid. Inline TUIs (Kiro, Ink-based CLIs) then
    // repaint below the previous frame and the status lines appear twice.
    if master.get_size().is_ok_and(|size| size.cols == cols && size.rows == rows) {
        return Ok(false);
    }
    master
        .resize(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 })
        .map_err(|error| format!("无法调整会话尺寸：{error}"))?;
    *session.grid.lock().map_err(|_| "会话状态不可用")? = PtySize { rows, cols, pixel_width: 0, pixel_height: 0 };
    Ok(true)
}

pub fn resize(id: &str, cols: u16, rows: u16) -> Result<(), String> {
    let session = lookup(id)?;
    if session.companion_owner.is_some() {
        let _ = resize_inner(&session, cols, rows)?;
        return Ok(());
    }
    // Enforce PTY width ownership (R6, ADR-4): while a mobile device explicitly owns
    // terminal column width, automatic desktop resize events do not overwrite the PTY
    // until desktop explicitly reclaims ownership via `set_width_owner`.
    if session
        .width_owner
        .lock()
        .is_ok_and(|owner| *owner != mobile_protocol::PtyWidthOwner::Desktop)
    {
        return Ok(());
    }
    let changed = resize_inner(&session, cols, rows)?;
    if changed {
        if let Ok(state) = grid_state(id) {
            emit_grid_state(&state);
        }
    }
    Ok(())
}

pub fn close(id: &str) -> Result<(), String> {
    close_with_cleanup(id, || Ok(()))
}

pub fn retain_paste_files(id: &str, directory: tempfile::TempDir) -> Result<(), String> {
    let session = lookup(id)?;
    let _operation = session.operation.lock().map_err(|_| "会话状态不可用")?;
    if session.remote || !session.running.load(Ordering::SeqCst) || !sessions().contains_key(id) {
        return Err("会话不是活动本地会话，无法粘贴文件".into());
    }
    session.paste_files.lock().map_err(|_| "会话状态不可用")?.push(directory);
    Ok(())
}

/// Upload and session-end cleanup share the session operation lock. Closing a
/// session cannot recycle its files before an in-flight upload records them.
pub fn with_remote_upload<T>(id: &str, project_id: &str, upload: impl FnOnce(&str) -> T) -> Result<T, String> {
    let session = lookup(id)?;
    let _operation = session.operation.lock().map_err(|_| "会话状态不可用")?;
    if !session.remote || !session.running.load(Ordering::SeqCst)
        || session.connection.load(Ordering::SeqCst) == REMOTE_ENDED
        || session.project_id.as_deref() != Some(project_id) || !sessions().contains_key(id)
    {
        return Err("会话不是该项目的活动远程会话，无法上传文件".into());
    }
    let remote_id = session.remote_session_id.as_deref().ok_or("远程会话缺少上传归属身份")?;
    Ok(upload(remote_id))
}

pub(crate) fn with_upload_cleanup(id: &str, cleanup: impl FnOnce() -> Result<(), String>) -> Result<(), String> {
    // An already-removed session has finished its locked close. Otherwise wait
    // for any upload to record its files before background recovery reads them.
    let session = lookup(id).ok();
    let _operation = session.as_ref().map(|session| session.operation.lock())
        .transpose().map_err(|_| "会话状态不可用")?;
    cleanup()
}

pub(crate) fn with_remote_upload_cleanup(remote_id: &str, cleanup: impl FnOnce() -> Result<(), String>) -> Result<(), String> {
    let id = sessions().values().find(|session| session.remote_session_id.as_deref() == Some(remote_id))
        .map(|session| session.id.clone());
    match id {
        Some(id) => with_upload_cleanup(&id, cleanup),
        None => cleanup(),
    }
}

pub fn close_with_cleanup(id: &str, cleanup: impl FnOnce() -> Result<(), String>) -> Result<(), String> {
    let session = lookup(id)?;
    let _operation = session.operation.lock().map_err(|_| "会话状态不可用")?;
    if let Some(args) = session.remote_end_args.as_ref().filter(|_| session.remote) {
        let result = crate::remote::run_session_control(&session.executable, args, &session.environment);
        let (end_result, error) = remote_end_outcome(result, session.remote_session_id.as_deref().unwrap_or_default());
        let confirmed = end_result.outcome == "confirmed_absent";
        *session.remote_end_result.lock().map_err(|_| "会话状态不可用")? = Some(end_result);
        if !confirmed {
            session.connection.store(UNKNOWN, Ordering::SeqCst);
            session.notify_state();
            return Err(error.unwrap_or_else(|| "远程结束结果未知，记录已保留，请重试结束以核查".into()));
        }
        session.connection.store(REMOTE_ENDED, Ordering::SeqCst);
    } else if session.remote && session.connection.load(Ordering::SeqCst) != REMOTE_ENDED {
        return Err("无法确认 Windows SSH 会话已结束。请先在终端退出 CLI；若连接已断开，请在远端核查进程。".into());
    }
    // Keep the attachment addressable if persistent cleanup fails. A retry can
    // verify absence again and finish storage cleanup without losing recovery.
    cleanup()?;
    end_child(&session);
    session.paste_files.lock().map_err(|_| "会话状态不可用")?.clear();
    sessions().remove(id);
    crate::session_baseline::forget(id);
    if session.companion_owner.is_none() {
        close_for_owner(id);
    }
    Ok(())
}

fn remote_end_outcome(result: Result<std::process::Output, crate::remote::RemoteError>, remote_id: &str) -> (RemoteEndResult, Option<String>) {
    match result {
        Ok(output) => {
            let code = output.status.code();
            let confirmed = output.status.success() && String::from_utf8_lossy(&output.stdout).lines()
                .any(|line| line == format!("CLIORA_REMOTE_ABSENT:{remote_id}"));
            if confirmed {
                (RemoteEndResult { outcome: "confirmed_absent", stage: "verify_absence".into(), exit_code: code }, None)
            } else {
                let outcome = if matches!(code, Some(47)) { "failed" } else { "unknown" };
                let message = format!("未确认远程会话已结束（退出码 {}），记录已保留；请核查目标状态", code.map_or_else(|| "未知".into(), |code| code.to_string()));
                let context = crate::remote::operations::current().unwrap_or_else(|| crate::remote::operations::Context::local(crate::remote::operations::Kind::Write, Duration::from_secs(1)));
                let crate::remote::RemoteError::Operation(mut failure) = context.failure_with_exit("verify_absence", &message, code) else { unreachable!() };
                failure.outcome = outcome.into();
                if outcome == "unknown" {
                    failure.code = "remote_unknown".into();
                    failure.action = "远端可能已执行；请核查目标状态，不要直接重复提交。".into();
                }
                (RemoteEndResult { outcome, stage: "verify_absence".into(), exit_code: code }, Some(failure.to_string()))
            }
        }
        Err(error) => {
            use crate::remote::{operations::{Context, Kind}, RemoteError};
            let mut failure = match error {
                RemoteError::Operation(failure) => failure,
                RemoteError::Transport { stage, detail } => {
                    let context = Context::local(Kind::Write, Duration::from_secs(1));
                    context.dispatched();
                    let RemoteError::Operation(mut failure) = context.failure(stage, &detail) else { unreachable!() };
                    failure.stage = stage.into();
                    failure
                }
                other => {
                    let context = Context::local(Kind::Write, Duration::from_secs(1));
                    let RemoteError::Operation(failure) = context.failure("remote_control", &other.to_string()) else { unreachable!() };
                    failure
                }
            };
            failure.message.push_str("；结束未获确认，记录已保留，请核查目标状态");
            let outcome = if failure.outcome == "unknown" { "unknown" } else { "failed" };
            (RemoteEndResult { outcome, stage: failure.stage.clone(), exit_code: failure.exit_code }, Some(failure.to_string()))
        }
    }
}

/// Return the persistent remote session name before the local transport is
/// removed. Commands use it to remove the durable index entry as well.
pub fn remote_session_id(id: &str) -> Option<String> {
    sessions().get(id).and_then(|session| session.remote_session_id.clone())
}

/// Reattach a disconnected SSH transport to the persistent tmux/screen session.
/// The remote process is never recreated; only the local PTY attachment changes.
pub fn reattach(id: &str, requested_size: Option<(u16, u16)>) -> Result<(), String> {
    let session = lookup(id)?;
    let _operation = session.operation.lock().map_err(|_| "会话状态不可用")?;
    if !session.remote {
        return Err("仅远程会话支持重新附着".into());
    }
    if session.running.load(Ordering::SeqCst) {
        return Err("会话仍已连接".into());
    }
    let mut args = session.remote_end_args.clone().ok_or("Windows SSH 会话无法重新附着，请启动新的会话")?;
    let _ = args.pop();
    if let Some(tty) = args.iter_mut().find(|arg| arg.as_str() == "-T") { *tty = "-tt".into(); }
    let remote_id = session.remote_session_id.clone().ok_or("远程会话缺少稳定 ID")?;
    args.push(if crate::twiglane::remote_review::windows_path(session.directory.lock().map_err(|_| "会话目录不可用")?.as_str()) {
        crate::remote::session_kernel::windows("attach", &remote_id, &["--takeover"])?
    } else { crate::launch::remote_takeover_reattach_command(&remote_id) });
    // ConPTY inherits the mounted terminal's cursor through DSR. Its response
    // may be outside 80x24 after a real session has grown; keep the same grid
    // so that the new console can accept that response before SSH starts.
    let size = if let Some((cols, rows)) = requested_size {
        if !(1..=500).contains(&cols) || !(1..=500).contains(&rows) { return Err("会话尺寸无效".into()); }
        PtySize { rows, cols, pixel_width: 0, pixel_height: 0 }
    } else { *session.grid.lock().map_err(|_| "会话状态不可用")? };
    let pair = native_pty_system().openpty(size).map_err(|error| format!("无法创建重新附着终端：{error}"))?;
    let mut command = CommandBuilder::new(&session.executable);
    command.args(args);
    command.env("TERM", "xterm-256color");
    for (key, value) in &session.environment {
        command.env(key, value);
    }
    command.env_remove(crate::secrets::session::ENV);
    command.env_remove(terminal_program_resume::ENV);
    let mut child = pair.slave.spawn_command(command).map_err(|error| format!("无法重新附着远程会话：{error}"))?;
    let reader = pair.master.try_clone_reader().map_err(|error| { let _ = child.kill(); format!("无法读取重新附着输出：{error}") })?;
    let writer = pair.master.take_writer().map_err(|error| { let _ = child.kill(); format!("无法写入重新附着会话：{error}") })?;
    #[cfg(windows)]
    let job = child.as_raw_handle().and_then(process_tree::Job::assign);
    session.transport_generation.fetch_add(1, Ordering::SeqCst);
    *session.master.lock().map_err(|_| "会话状态不可用")? = Some(pair.master);
    *session.writer.lock().map_err(|_| "会话状态不可用")? = Some(writer);
    *session.grid.lock().map_err(|_| "会话状态不可用")? = size;
    *session.killer.lock().map_err(|_| "会话状态不可用")? = child.clone_killer();
    *session.child.lock().map_err(|_| "会话状态不可用")? = child;
    #[cfg(windows)]
    { *session.job.lock().map_err(|_| "会话状态不可用")? = job; }
    *session.exit_code.lock().map_err(|_| "会话状态不可用")? = None;
    session.connection.store(CONNECTING, Ordering::SeqCst);
    session.running.store(true, Ordering::SeqCst);
    // Publish the transport's input availability before its first query can
    // enter the output channel. Remote readiness still requires its signal.
    session.notify_state();
    if let Err(error) = attach_reader(Arc::clone(&session), reader) {
        end_child(&session);
        session.connection.store(DISCONNECTED, Ordering::SeqCst);
        session.notify_state();
        return Err(error);
    }
    Ok(())
}

pub fn shutdown() {
    let taken: Vec<_> = sessions().drain().map(|(_, session)| session).collect();
    #[cfg(unix)]
    let groups: Vec<i32> = taken.iter().filter_map(|session| session.live_group()).collect();
    for session in &taken {
        hang_up(session);
    }
    // No thread outlives the app, so this is the only chance to see them leave.
    #[cfg(unix)]
    stop_groups(groups, QUIT_GRACE);
}

pub(crate) fn enable_program_resume_checkpoint(db: &crate::database::Database, id: &str) -> Result<(), String> {
    let session = lookup(id)?;
    if let Some(resume) = &session.program_resume {
        let mut resume = resume.lock().map_err(|_| "会话恢复状态不可用")?;
        resume.checkpoint_ready = true;
        if let Some(hint) = &resume.hint {
            crate::workbench_restore::record_program_resume(db, id, hint)?;
        }
    }
    Ok(())
}

fn sessions() -> std::sync::MutexGuard<'static, HashMap<String, Arc<Session>>> {
    SESSIONS.lock().unwrap_or_else(|error| error.into_inner())
}

fn lookup(id: &str) -> Result<Arc<Session>, String> {
    sessions().get(id).cloned().ok_or_else(|| "会话不存在".into())
}

/// A CLI in a terminal of ours leads a process group of its own (the PTY starts it with setsid), and
/// the MCP servers it starts are normally in that group.
#[cfg(unix)]
struct ProcessGroup {
    id: i32,
    /// The leader is gone and its number may belong to someone else by now.
    reaped: AtomicBool,
}

#[cfg(unix)]
impl ProcessGroup {
    fn new(pid: u32) -> Option<Self> {
        i32::try_from(pid).ok().filter(|id| *id > 1).map(|id| Self { id, reaped: AtomicBool::new(false) })
    }
}

#[cfg(unix)]
impl Session {
    /// The group to stop, only while its leader still holds the number.
    fn live_group(&self) -> Option<i32> {
        self.group.as_ref().filter(|group| !self.remote && !group.reaped.load(Ordering::SeqCst)).map(|group| group.id)
    }
}

/// Wait for these groups to leave, then insist: SIGTERM, and SIGKILL for what ignores that too. A
/// group is dropped the moment it is empty, so a number that is used again is never signalled.
#[cfg(unix)]
fn stop_groups(mut groups: Vec<i32>, grace: Duration) {
    for (signal, wait) in [(libc::SIGTERM, grace), (libc::SIGKILL, TERMINATE_GRACE)] {
        let deadline = std::time::Instant::now() + wait;
        loop {
            // SAFETY: signal 0 only asks whether the group has a process we may signal.
            groups.retain(|id| unsafe { libc::kill(-id, 0) } == 0);
            if groups.is_empty() { return; }
            if std::time::Instant::now() >= deadline { break; }
            thread::sleep(Duration::from_millis(50));
        }
        for id in &groups {
            // SAFETY: a plain signal to a group seen alive a moment ago.
            unsafe { libc::kill(-id, signal); }
        }
    }
}

fn end_child(session: &Session) {
    #[cfg(unix)]
    let group = session.live_group();
    hang_up(session);
    // The hangup reaches the CLI alone and may be ignored. Closing a tab does not wait for the rest.
    #[cfg(unix)]
    if let Some(id) = group {
        let _ = thread::Builder::new().name("cliora-session-stop".into()).spawn(move || stop_groups(vec![id], HANGUP_GRACE));
    }
}

fn hang_up(session: &Session) {
    session.end_secret_access();
    if let Ok(mut killer) = session.killer.lock() {
        let _ = killer.kill();
    }
    // Closing the job handle terminates whatever the process tree still runs.
    #[cfg(windows)]
    if let Ok(mut job) = session.job.lock() {
        *job = None;
    }
    session.running.store(false, Ordering::SeqCst);
    close_pty(session);
}

static OUTPUT_CHANNEL: LazyLock<SyncSender<(String, Vec<u8>)>> = LazyLock::new(|| {
    // Backpressure keeps a CLI that produces output faster than the WebView can
    // consume it from growing an unbounded native queue.
    let (sender, receiver) = mpsc::sync_channel(OUTPUT_CHANNEL_CAPACITY);
    let _ = thread::Builder::new()
        .name("cliora-session-output".into())
        .spawn(move || coalesce_output(receiver));
    sender
});

fn forward_output(id: &str, bytes: Vec<u8>) {
    let _ = OUTPUT_CHANNEL.send((id.to_owned(), bytes));
}

fn coalesce_output(receiver: Receiver<(String, Vec<u8>)>) {
    let mut pending: HashMap<String, Vec<u8>> = HashMap::new();
    while let Ok((id, bytes)) = receiver.recv() {
        let mut pending_bytes = bytes.len();
        pending.insert(id, bytes);
        let deadline = std::time::Instant::now() + OUTPUT_FLUSH_WINDOW;
        while pending_bytes < OUTPUT_FLUSH_BYTES {
            let remaining = deadline.saturating_duration_since(std::time::Instant::now());
            if remaining.is_zero() { break; }
            match receiver.recv_timeout(remaining) {
                Ok((id, bytes)) => {
                    pending_bytes += bytes.len();
                    match pending.entry(id) {
                        std::collections::hash_map::Entry::Vacant(entry) => { entry.insert(bytes); }
                        std::collections::hash_map::Entry::Occupied(mut entry) => entry.get_mut().extend_from_slice(&bytes),
                    }
                }
                Err(RecvTimeoutError::Timeout) => break,
                Err(RecvTimeoutError::Disconnected) => break,
            }
        }
        for (id, bytes) in pending.drain() {
            flush_output(&id, &bytes);
        }
    }
}

fn flush_output(id: &str, bytes: &[u8]) {
    let Ok(session) = lookup(id) else { return };
    let offset = {
        let Ok(mut replay) = session.replay.lock() else { return };
        replay.push(bytes)
    };
    if let Ok(mut raw) = session.raw_replay.lock() {
        raw.push(bytes);
    }
    let data_base64 = base64::engine::general_purpose::STANDARD.encode(bytes);
    let forward_mobile = session.companion_owner.is_none() && crate::mobile_remote::events::has_subscribers();
    let mobile_payload = forward_mobile.then(|| data_base64.clone());
    emit(OUTPUT_EVENT, SessionBytes {
        session_id: id.to_owned(),
        data_base64,
        offset,
    });
    if let Some(payload) = mobile_payload {
        crate::mobile_remote::events::publish_pty_output(id, offset, payload);
    }
}

/// Strip only this attachment's bounded control sequences, including split reads.
/// Bytes that merely resemble a signal are forwarded unchanged and retain order.
struct RemoteControlParser {
    signals: Vec<(Vec<u8>, u8)>,
    pending: Vec<u8>,
}

impl RemoteControlParser {
    fn new(remote_id: Option<&str>) -> Self {
        let signals = remote_id.map(|id| [("ready", CONNECTED), ("ended", REMOTE_ENDED), ("disconnected", DISCONNECTED)]
            .into_iter().map(|(state, value)| (format!("\x1b]777;cliora;{id};{state}\x07").into_bytes(), value)).collect()).unwrap_or_default();
        Self { signals, pending: Vec::new() }
    }

    fn push(&mut self, bytes: &[u8]) -> (Vec<u8>, Vec<u8>) {
        // Keep only an unfinished marker between reads. Ordinary ANSI output
        // can go straight to the coalescer in the same allocation.
        let mut output = std::mem::take(&mut self.pending);
        output.extend_from_slice(bytes);
        if self.signals.is_empty() || (!output.ends_with(b"\x1b") && memchr::memmem::find(&output, b"\x1b]").is_none()) {
            return (output, Vec::new());
        }

        let mut states = Vec::new();
        let mut written = 0;
        let mut cursor = 0;
        while cursor < output.len() {
            let rest = &output[cursor..];
            if let Some((signal, state)) = self.signals.iter().find(|(signal, _)| rest.starts_with(signal)) {
                states.push(*state);
                cursor += signal.len();
            } else if self.signals.iter().any(|(signal, _)| signal.starts_with(rest)) {
                self.pending.extend_from_slice(rest);
                break;
            } else {
                let length = 1 + memchr::memchr(0x1b, &rest[1..]).unwrap_or(rest.len() - 1);
                if written != cursor { output.copy_within(cursor..cursor + length, written); }
                written += length;
                cursor += length;
            }
        }
        output.truncate(written);
        (output, states)
    }
}

/// The reattach command's exact-identity probe reported this remote session
/// gone: the `ended` control signal, or transport exit 44 (the probe's
/// confirmed-absent status). The session is ended and its recorded uploads are
/// recovered in the background. A lost connection (exit 255) and application
/// shutdown never reach this point, so a disconnected or quit session keeps
/// its files and its index entry.
fn consume_remote_absence(session: &Session) {
    #[cfg(test)]
    {
        let mut calls = upload_recovery_calls()
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        calls.push((
            session.project_id.clone().unwrap_or_default(),
            session.remote_session_id.clone().unwrap_or_default(),
        ));
    }
    if let (Some(app), Some(project_id), Some(remote_id)) =
        (APP.get(), session.project_id.as_deref(), session.remote_session_id.as_deref())
    {
        if project_id.starts_with("remote:") {
            crate::commands::recover_ended_session_uploads(app, &session.id, project_id, remote_id);
        }
    }
}

#[cfg(test)]
fn upload_recovery_calls() -> &'static Mutex<Vec<(String, String)>> {
    static CALLS: OnceLock<Mutex<Vec<(String, String)>>> = OnceLock::new();
    CALLS.get_or_init(|| Mutex::new(Vec::new()))
}

fn read_output(session: Arc<Session>, mut reader: Box<dyn Read + Send>, generation: u64) {
    let mut buffer = [0_u8; 32 * 1024];
    let mut control = RemoteControlParser::new(session.remote_session_id.as_deref());
    let mut absence_consumed = false;
    loop {
        match reader.read(&mut buffer) {
            Ok(0) => break,
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => break,
            Ok(size) => {
                if session.transport_generation.load(Ordering::SeqCst) != generation { return; }
                if !session.remote {
                    if let Some(resume) = &session.program_resume {
                        let mut resume = resume.lock().unwrap_or_else(|error| error.into_inner());
                        if resume.feed(&buffer[..size]) && resume.checkpoint_ready {
                            if let (Some(app), Some(hint)) = (APP.get(), &resume.hint) {
                                let _ = crate::commands::record_terminal_resume(app, &session.id, hint);
                            }
                        }
                    }
                    forward_output(&session.id, buffer[..size].to_vec());
                    continue;
                }
                let (output, states) = control.push(&buffer[..size]);
                for state in states {
                    session.connection.store(state, Ordering::SeqCst);
                    if state == REMOTE_ENDED && !absence_consumed {
                        absence_consumed = true;
                        consume_remote_absence(&session);
                    }
                    session.notify_state();
                }
                if !output.is_empty() { forward_output(&session.id, output); }
            }
        }
    }
    if session.transport_generation.load(Ordering::SeqCst) != generation { return; }
    let code = session.child.lock().ok().and_then(|mut child| child.wait().ok()).map(|status| status.exit_code() as i32);
    if !control.pending.is_empty() { forward_output(&session.id, std::mem::take(&mut control.pending)); }
    if session.remote && session.connection.load(Ordering::SeqCst) != REMOTE_ENDED {
        let state = if code == Some(REMOTE_ATTACH_ABSENT_EXIT) {
            REMOTE_ENDED
        } else if code == Some(255) || session.connection.load(Ordering::SeqCst) == DISCONNECTED {
            DISCONNECTED
        } else {
            UNKNOWN
        };
        session.connection.store(state, Ordering::SeqCst);
        if state == REMOTE_ENDED && !absence_consumed {
            consume_remote_absence(&session);
        }
    }
    // The attach script and SSH return transport statuses. A confirmed remote
    // end only proves that the mux no longer holds the CLI.
    let code = if session.remote && session.connection.load(Ordering::SeqCst) == REMOTE_ENDED { None } else { code };
    session.end_secret_access();
    session.running.store(false, Ordering::SeqCst);
    if let Ok(mut exit_code) = session.exit_code.lock() {
        *exit_code = code;
    }
    let revision = session.notify_state();
    emit_exit(&session.id, code, revision, session.companion_owner.is_some());
}

fn emit_exit(id: &str, exit_code: Option<i32>, state_revision: u64, is_companion: bool) {
    emit(EXIT_EVENT, SessionExit { session_id: id.to_owned(), exit_code, state_revision });
    if !is_companion {
        crate::mobile_remote::events::publish_pty_exit(id, exit_code, state_revision);
    }
}

fn emit<T: Serialize + Clone>(event: &str, payload: T) {
    if let Some(app) = APP.get() {
        let _ = app.emit(event, payload);
    }
}

const MAX_INPUT_BASE64: usize = 1_400_000;

fn decode_input(data_base64: &str) -> Result<Vec<u8>, String> {
    if data_base64.len() > MAX_INPUT_BASE64 {
        return Err("输入过长".into());
    }
    base64::engine::general_purpose::STANDARD.decode(data_base64).map_err(|_| "输入格式无法识别".into())
}

fn apply_environment(command: &mut CommandBuilder, plan: &LaunchPlan, credential: Option<&(String, String)>) {
    if let Some(path) = crate::process_environment::path() {
        command.env("PATH", path);
    }
    command.env_remove("NO_COLOR");
    command.env("TERM", "xterm-256color");
    command.env("COLORTERM", "truecolor");
    command.env("TERM_PROGRAM", "Cliora");
    if matches!(std::env::var("FORCE_COLOR").as_deref(), Ok("0") | Ok("false")) {
        command.env_remove("FORCE_COLOR");
    }
    for name in plan.session_markers {
        command.env_remove(*name);
    }
    if let Some((_, context)) = &plan.account_context {
        for key in &context.remove_environment {
            command.env_remove(key);
        }
        for (key, value) in &context.environment {
            command.env(key, value);
        }
    }
    for (key, value) in &plan.environment {
        command.env(key, value);
    }
    if let Some((name, value)) = credential {
        command.env(name, value);
    }
}

impl Session {
    fn end_secret_access(&self) {
        self.secret_session.lock().unwrap_or_else(|error| error.into_inner()).take();
    }

    fn notify_state(&self) -> u64 {
        let revision = self.state_revision.fetch_add(1, Ordering::SeqCst) + 1;
        if self.companion_owner.is_some() {
            return revision;
        }
        let snapshot = self.snapshot();
        emit(STATE_EVENT, snapshot.clone());
        crate::mobile_remote::events::publish_pty_state(&snapshot);
        revision
    }

    fn companion_snapshot(&self) -> CompanionTerminalSnapshot {
        CompanionTerminalSnapshot {
            id: self.id.clone(),
            owner_session_id: self.companion_owner.clone().unwrap_or_default(),
            directory: self.directory.lock().map(|value| value.clone()).unwrap_or_default(),
            shell: self.tool_id.clone(),
            running: self.running.load(Ordering::SeqCst),
            exit_code: self.exit_code.lock().ok().and_then(|code| *code),
            started_at: self.started_at,
        }
    }

    fn snapshot(&self) -> SessionSnapshot {
        let running = self.running.load(Ordering::SeqCst);
        let connection = self.connection.load(Ordering::SeqCst);
        SessionSnapshot {
            id: self.id.clone(),
            tool_id: self.tool_id.clone(),
            project_id: self.project_id.clone(),
            directory: self.directory.lock().map(|value| value.clone()).unwrap_or_default(),
            mode: self.mode,
            running,
            exit_code: self.exit_code.lock().ok().and_then(|code| *code),
            started_at: self.started_at,
            connection_state: if !self.remote { if running { "connected" } else { "closed" } } else { match connection { CONNECTING => "connecting", CONNECTED => "connected", DISCONNECTED => "disconnected", REMOTE_ENDED => "remote_ended", _ => "unknown" } },
            exit_reason: if running { "running" } else if !self.remote { "process_exit" } else { match connection { DISCONNECTED => "connection_lost", REMOTE_ENDED => "remote_ended", _ => "unknown" } },
            reattachable: self.remote && self.remote_end_args.is_some() && !running && connection != REMOTE_ENDED,
            remote_session_id: self.remote_session_id.clone(),
            remote_end_result: self.remote_end_result.lock().ok().and_then(|result| result.clone()),
            state_revision: self.state_revision.load(Ordering::SeqCst),
        }
    }
}

#[cfg(test)]
pub(crate) fn wait_for_replay(id: &str, marker: &str) -> Result<(), String> {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(8);
    let mut answered = 0;
    while std::time::Instant::now() < deadline {
        if let Ok(encoded) = replay(id) {
            if let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(encoded) {
                let text = String::from_utf8_lossy(&bytes);
                if text.contains(marker) {
                    return Ok(());
                }
                // A real terminal view answers cursor queries. The test host has no view yet.
                let queries = text.matches("[6n").count();
                while answered < queries && answered < 8 {
                    let _ = write(id, &base64::engine::general_purpose::STANDARD.encode("\u{1b}[1;1R".as_bytes()));
                    answered += 1;
                }
            }
        }
        thread::sleep(std::time::Duration::from_millis(50));
    }
    let seen = replay(id).ok().and_then(|encoded| base64::engine::general_purpose::STANDARD.decode(encoded).ok()).unwrap_or_default();
    Err(format!("会话没有返回预期输出：{}", String::from_utf8_lossy(&seen)))
}

#[cfg(test)]
pub(crate) fn shell_executable() -> Result<(std::path::PathBuf, Vec<String>), String> {
    #[cfg(windows)]
    {
        let program = std::env::var_os("ComSpec").map(std::path::PathBuf::from).unwrap_or_else(|| std::path::PathBuf::from(r"C:\Windows\System32\cmd.exe"));
        if !program.is_file() {
            return Err("找不到命令提示符".into());
        }
        Ok((program, vec!["/d".into(), "/q".into(), "/k".into()]))
    }
    #[cfg(not(windows))]
    {
        let program = std::path::PathBuf::from("/bin/sh");
        if !program.is_file() {
            return Err("找不到 shell".into());
        }
        Ok((program, vec!["-i".into()]))
    }
}

#[cfg(test)]
static REJECT_READER_THREAD: AtomicBool = AtomicBool::new(false);

#[cfg(test)]
pub(crate) fn reject_reader_thread(reject: bool) {
    REJECT_READER_THREAD.store(reject, Ordering::SeqCst);
}

#[cfg(all(test, windows))]
pub(crate) fn detach_for_tests(id: &str) {
    if let Some(session) = sessions().remove(id) { end_child(&session); }
}


#[cfg(all(test, windows))]
fn replay_text(id: &str) -> String {
    replay(id)
        .ok()
        .and_then(|encoded| base64::engine::general_purpose::STANDARD.decode(encoded).ok())
        .map(|bytes| String::from_utf8_lossy(&bytes).to_string())
        .unwrap_or_default()
}

#[cfg(all(test, windows))]
#[test]
fn local_process_exit_closes_conpty_and_preserves_the_tail() {
    let _guard = lock_for_tests();
    let directory = tempfile::tempdir().unwrap();
    let script = directory.path().join("exit.ps1");
    let marker = crate::secrets::session::ENV;
    std::fs::write(&script, format!("if (!$env:{marker}) {{ exit 43 }}\n[Console]::WriteLine('LOCAL_READY')\n$null = [Console]::ReadLine()\n[Console]::WriteLine('LOCAL_EXIT_TAIL')\nexit 42\n")).unwrap();
    let plan = LaunchPlan {
        resume_native_id: None, account_version: None, account_context: None,
        tool_id: "controlled".into(), project_id: None, mode: LaunchMode::Normal,
        executable: script, cli_args: vec![], directory: directory.path().into(),
        terminal: TerminalId::Workbench, session_markers: &[], credential: None,
        remote_session_id: None, remote_end_args: None, environment: vec![],
        protocol: crate::acp::ProtocolPreference::V1Only,
        session_environment: crate::acp::SessionEnvironment::default(),
        remote_target: None,
        interaction: crate::launch::InteractionMode::Terminal,
        acp: None,
        initial_prompt: None,
        initial_attachments: Vec::new(),
    };
    let id = start(plan, None).unwrap().session_id.unwrap();
    struct Cleanup(String);
    impl Drop for Cleanup { fn drop(&mut self) { detach_for_tests(&self.0); } }
    let _cleanup = Cleanup(id.clone());
    wait_for_replay(&id, "LOCAL_READY").unwrap();
    let session = lookup(&id).unwrap();
    assert!(session.snapshot().running);
    write(&id, &base64::engine::general_purpose::STANDARD.encode(b"\r")).unwrap();
    wait_for_replay(&id, "LOCAL_EXIT_TAIL").unwrap();
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    while session.snapshot().running {
        assert!(std::time::Instant::now() < deadline, "exited local process still reported running");
        thread::sleep(Duration::from_millis(20));
    }
    let snapshot = session.snapshot();
    assert!(session.secret_session.lock().unwrap().is_none());
    assert_eq!(snapshot.exit_code, Some(42));
    assert_eq!(snapshot.connection_state, "closed");
    assert_eq!(snapshot.exit_reason, "process_exit");
    assert!(write(&id, "YQ==").is_err());
}

#[cfg(all(test, windows))]
#[test]
fn local_shim_handoff_stays_live_until_its_descendant_exits() {
    let _guard = lock_for_tests();
    let directory = tempfile::tempdir().unwrap();
    let script = directory.path().join("descendant.ps1");
    std::fs::write(&script, "[Console]::WriteLine('DESCENDANT_READY')\n$null = [Console]::ReadLine()\n[Console]::WriteLine('DESCENDANT_TAIL')\n").unwrap();
    let (program, _) = shell_executable().unwrap();
    let plan = LaunchPlan {
        resume_native_id: None, account_version: None, account_context: None,
        tool_id: "controlled".into(), project_id: None, mode: LaunchMode::Normal,
        executable: program,
        cli_args: vec!["/d".into(), "/q".into(), "/c".into(), "start /b powershell.exe -NoProfile -ExecutionPolicy Bypass -File descendant.ps1".into()],
        directory: directory.path().into(), terminal: TerminalId::Workbench,
        session_markers: &[], credential: None, remote_session_id: None,
        remote_end_args: None, environment: vec![],
        protocol: crate::acp::ProtocolPreference::V1Only,
        session_environment: crate::acp::SessionEnvironment::default(),
        remote_target: None,
        interaction: crate::launch::InteractionMode::Terminal,
        acp: None,
        initial_prompt: None,
        initial_attachments: Vec::new(),
    };
    let id = start(plan, None).unwrap().session_id.unwrap();
    struct Cleanup(String);
    impl Drop for Cleanup { fn drop(&mut self) { detach_for_tests(&self.0); } }
    let _cleanup = Cleanup(id.clone());
    wait_for_replay(&id, "DESCENDANT_READY").unwrap();
    let session = lookup(&id).unwrap();
    // The watcher has reaped the shim; the live child still owns the terminal.
    assert!(session.child.lock().unwrap().try_wait().unwrap().is_some());
    assert!(session.snapshot().running);
    write(&id, &base64::engine::general_purpose::STANDARD.encode(b"\r")).unwrap();
    wait_for_replay(&id, "DESCENDANT_TAIL").unwrap();
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    while session.snapshot().running {
        assert!(std::time::Instant::now() < deadline, "finished descendant left its session running");
        thread::sleep(Duration::from_millis(20));
    }
    assert_eq!(session.snapshot().exit_code, Some(0));
}

/// `start /b` leaves a grandchild attached to the pty while the shim child exits;
/// ending the session must terminate that grandchild too (kill-on-close job object).
#[cfg(all(test, windows))]
#[test]
fn ending_a_session_terminates_the_process_tree() {
    let _guard = lock_for_tests();
    let (program, _) = shell_executable().expect("shell available");
    let plan = LaunchPlan {
        resume_native_id: None,
        account_version: None,
        account_context: None,
        tool_id: "cliora-test".into(),
        project_id: None,
        mode: LaunchMode::Normal,
        executable: program,
        cli_args: vec![
            "/d".into(),
            "/q".into(),
            "/c".into(),
            "start /b ping -n 45 127.0.0.1".into(),
        ],
        directory: std::env::temp_dir(),
        terminal: TerminalId::Workbench,
        session_markers: &[],
        credential: None,
        remote_session_id: None,
        remote_end_args: None,
        environment: Vec::new(),
        protocol: crate::acp::ProtocolPreference::V1Only,
        session_environment: crate::acp::SessionEnvironment::default(),
        remote_target: None,
        interaction: crate::launch::InteractionMode::Terminal,
        acp: None,
        initial_prompt: None,
        initial_attachments: Vec::new(),
    };
    let result = start(plan, None).expect("session started");
    let id = result.session_id.expect("session id");
    // Parallel test suites load the machine heavily; process startup needs headroom.
    let deadline = std::time::Instant::now() + Duration::from_secs(30);
    let mut answered = 0;
    while !process_name_running("PING.EXE") {
        assert!(
            std::time::Instant::now() < deadline,
            "grandchild never started; replay: {:?}",
            replay_text(&id)
        );
        // A real terminal view answers cursor queries; the test host has none,
        // and cmd's startup stalls until the position report arrives.
        let queries = replay_text(&id).matches("[6n").count();
        while answered < queries && answered < 8 {
            let _ = write(&id, &base64::engine::general_purpose::STANDARD.encode("\u{1b}[1;1R".as_bytes()));
            answered += 1;
        }
        thread::sleep(Duration::from_millis(250));
    }
    close(&id).expect("session closed");
    let deadline = std::time::Instant::now() + Duration::from_secs(30);
    while process_name_running("PING.EXE") {
        assert!(
            std::time::Instant::now() < deadline,
            "ending the session left the grandchild process alive"
        );
        thread::sleep(Duration::from_millis(250));
    }
}

/// Ending a session stops its process. The working directory, including a
/// worktree Cliora created, stays on disk.
#[cfg(test)]
#[test]
fn ending_a_session_leaves_its_directory_in_place() {
    let _guard = lock_for_tests();
    let temp = tempfile::tempdir().unwrap();
    let directory = temp.path().join("tree");
    std::fs::create_dir(&directory).unwrap();
    std::fs::write(directory.join("keep.txt"), "still\n").unwrap();
    let (program, args) = if cfg!(windows) {
        let (program, _) = shell_executable().expect("shell");
        (program, vec!["/d".into(), "/q".into(), "/c".into(), "ping -n 30 127.0.0.1".into()])
    } else {
        (std::path::PathBuf::from("/bin/sh"), vec!["-c".into(), "sleep 30".into()])
    };
    let plan = LaunchPlan {
        resume_native_id: None,
        account_version: None,
        account_context: None,
        tool_id: "cliora-test".into(),
        project_id: None,
        mode: LaunchMode::Normal,
        executable: program,
        cli_args: args,
        directory: directory.clone(),
        terminal: TerminalId::Workbench,
        session_markers: &[],
        credential: None,
        remote_session_id: None,
        remote_end_args: None,
        environment: Vec::new(),
        protocol: crate::acp::ProtocolPreference::V1Only,
        session_environment: crate::acp::SessionEnvironment::default(),
        remote_target: None,
        interaction: crate::launch::InteractionMode::Terminal,
        acp: None,
        initial_prompt: None,
        initial_attachments: Vec::new(),
    };
    let id = start(plan, None).expect("session started").session_id.expect("session id");
    close(&id).expect("session closed");
    assert!(directory.is_dir());
    assert_eq!(std::fs::read(directory.join("keep.txt")).unwrap(), b"still\n");
    assert!(lookup(&id).is_err());
}

#[cfg(test)]
pub(crate) fn lock_for_tests() -> std::sync::MutexGuard<'static, ()> {
    static LOCK: Mutex<()> = Mutex::new(());
    LOCK.lock().unwrap_or_else(|error| error.into_inner())
}

#[cfg(all(test, windows))]
fn process_name_running(name: &str) -> bool {
    std::process::Command::new("tasklist")
        .args(["/FI", &format!("IMAGENAME eq {name}")])
        .output()
        .is_ok_and(|output| String::from_utf8_lossy(&output.stdout).to_lowercase().contains(&name.to_lowercase()))
}

#[cfg(test)]
mod remote_state_tests {
    use super::*;

    #[test]
    fn control_signals_survive_every_read_boundary_and_never_enter_output() {
        let signal = b"\x1b]777;cliora;cliora-test;ready\x07";
        for split in 0..=signal.len() {
            let mut parser = RemoteControlParser::new(Some("cliora-test"));
            let mut output = parser.push(b"before\r\n").0;
            let (first, mut states) = parser.push(&signal[..split]);
            output.extend(first);
            let (second, next) = parser.push(&signal[split..]);
            output.extend(second);
            states.extend(next);
            output.extend(parser.push(b"after\r\n").0);
            assert_eq!(states, [CONNECTED], "split {split}");
            assert_eq!(output, b"before\r\nafter\r\n", "split {split}");
            assert!(parser.pending.is_empty());
        }
        let mut parser = RemoteControlParser::new(Some("cliora-test"));
        let other = b"\x1b]777;cliora;cliora-other;ready\x07\x1b[6n";
        assert_eq!(parser.push(other), (other.to_vec(), vec![]));
        assert_eq!(parser.push(b"\x1b]777;cliora;cliora-test;ended\x07").1, [REMOTE_ENDED]);
    }

    #[test]
    fn control_parser_only_retains_a_partial_marker_after_a_large_read() {
        let mut parser = RemoteControlParser::new(Some("cliora-test"));
        let text = "\x1b[32m中文\x1b[0m".repeat(2048);
        let suffix = b"\x1b]777;cliora;";
        let chunk = [text.as_bytes(), suffix].concat();
        assert_eq!(parser.push(&chunk), (text.into_bytes(), vec![]));
        assert_eq!(parser.pending, suffix);
        assert!(parser.pending.capacity() <= parser.signals.iter().map(|(signal, _)| signal.len()).max().unwrap());
        assert_eq!(parser.push(b"cliora-test;ready\x07ok"), (b"ok".to_vec(), vec![CONNECTED]));
    }

    #[test]
    fn control_parser_preserves_bulk_utf8_and_unrelated_escape_sequences() {
        let text = "长输出 abc\r\n\x1b[32mgreen\x1b[0m\x1b]777;other\x07".repeat(2048).into_bytes();
        let signal = b"\x1b]777;cliora;cliora-test;ready\x07";
        let stream = [text.as_slice(), signal, text.as_slice()].concat();
        for size in [1, 7, 32 * 1024] {
            let mut parser = RemoteControlParser::new(Some("cliora-test"));
            let mut output = Vec::new();
            let mut states = Vec::new();
            for chunk in stream.chunks(size) {
                let (bytes, changes) = parser.push(chunk);
                output.extend(bytes);
                states.extend(changes);
            }
            assert_eq!(output, [text.as_slice(), text.as_slice()].concat());
            assert_eq!(states, [CONNECTED]);
            assert!(parser.pending.is_empty());
        }
    }

    #[test]
    fn remote_end_requires_success_and_matching_absence_confirmation() {
        fn output(code: i32, stdout: &str) -> std::process::Output {
            #[cfg(windows)]
            let status = { use std::os::windows::process::ExitStatusExt; std::process::ExitStatus::from_raw(code as u32) };
            #[cfg(unix)]
            let status = { use std::os::unix::process::ExitStatusExt; std::process::ExitStatus::from_raw(code << 8) };
            std::process::Output { status, stdout: stdout.as_bytes().to_vec(), stderr: vec![] }
        }
        for (code, marker, expected) in [
            (0, "CLIORA_REMOTE_ABSENT:cliora-test\n", "confirmed_absent"),
            (0, "CLIORA_REMOTE_ABSENT:cliora-other\n", "unknown"),
            (0, "", "unknown"),
            (255, "CLIORA_REMOTE_ABSENT:cliora-test\n", "unknown"),
            (47, "", "failed"),
        ] {
            let (result, error) = remote_end_outcome(Ok(output(code, marker)), "cliora-test");
            assert_eq!(result.outcome, expected);
            assert_eq!(result.exit_code, Some(code));
            assert_eq!(error.is_none(), expected == "confirmed_absent");
        }
        let (result, error) = remote_end_outcome(Err(crate::remote::RemoteError::Transport { stage: "timeout", detail: "controlled".into() }), "cliora-test");
        assert_eq!(result.outcome, "unknown");
        assert_eq!(result.stage, "timeout");
        assert_eq!(result.exit_code, None);
        assert!(error.unwrap().contains("记录已保留"));
    }

    #[cfg(windows)]
    #[test]
    fn native_pty_ready_signal_changes_connecting_without_rendering_control_text() {
        let _guard = lock_for_tests();
        let directory = tempfile::tempdir().unwrap();
        let script = directory.path().join("controlled-ready.ps1");
        std::fs::write(&script, r#"
[Console]::WriteLine('WAITING_FOR_REMOTE')
$null = [Console]::ReadLine()
[Console]::Write([char]27 + ']777;cliora;cliora-controlled;ready' + [char]7)
[Console]::WriteLine('PAYLOAD_READY')
$null = [Console]::ReadLine()
[Console]::WriteLine('TAIL_BEFORE_EXIT')
exit 255
"#).unwrap();
        let plan = LaunchPlan {
            resume_native_id: None, account_version: None, account_context: None,
            tool_id: "controlled".into(), project_id: Some("remote:controlled".into()),
            mode: LaunchMode::Normal, executable: script, cli_args: vec![], directory: directory.path().into(),
            terminal: TerminalId::Workbench, session_markers: &[], credential: None,
            remote_session_id: Some("cliora-controlled".into()), remote_end_args: Some(vec!["-NoProfile".into(), "-Command".into(), "unused".into()]), environment: vec![],
            protocol: crate::acp::ProtocolPreference::V1Only,
            session_environment: crate::acp::SessionEnvironment::default(),
            remote_target: None,
            interaction: crate::launch::InteractionMode::Terminal,
            acp: None,
            initial_prompt: None,
        initial_attachments: Vec::new(),
        };
        let id = start(plan, None).unwrap().session_id.unwrap();
        struct Cleanup(String);
        impl Drop for Cleanup { fn drop(&mut self) { detach_for_tests(&self.0); } }
        let _cleanup = Cleanup(id.clone());
        wait_for_replay(&id, "WAITING_FOR_REMOTE").unwrap();
        assert_eq!(lookup(&id).unwrap().snapshot().connection_state, "connecting");
        write(&id, &base64::engine::general_purpose::STANDARD.encode(b"\r")).unwrap();
        wait_for_replay(&id, "PAYLOAD_READY").unwrap();
        assert_eq!(lookup(&id).unwrap().snapshot().connection_state, "connected");
        assert!(!replay_text(&id).contains("777;cliora"));
        let session = lookup(&id).unwrap();
        write(&id, &base64::engine::general_purpose::STANDARD.encode(b"\r")).unwrap();
        wait_for_replay(&id, "TAIL_BEFORE_EXIT").unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        while session.running.load(Ordering::SeqCst) {
            assert!(std::time::Instant::now() < deadline);
            thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(session.snapshot().connection_state, "disconnected");
        assert_eq!(session.snapshot().exit_code, Some(255));
        reject_reader_thread(true);
        assert!(reattach(&id, Some((0, 30))).unwrap_err().contains("尺寸无效"));
        let result = reattach(&id, Some((104, 30)));
        reject_reader_thread(false);
        assert!(result.unwrap_err().contains("测试拒绝"));
        let snapshot = session.snapshot();
        assert!(!snapshot.running);
        assert!(snapshot.reattachable);
        assert_eq!(snapshot.connection_state, "disconnected");
        let replay = replay_snapshot(&id).unwrap();
        assert_eq!((replay.cols, replay.rows), (104, 30));
    }

    #[cfg(windows)]
    #[test]
    fn reattach_absence_is_consumed_as_ended_while_a_lost_connection_is_not() {
        let _guard = lock_for_tests();
        upload_recovery_calls()
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .clear();
        let directory = tempfile::tempdir().unwrap();
        // The reattach command's confirmed-absent path: the `ended` control
        // signal followed by transport exit 44.
        let absent_script = directory.path().join("absent-session.ps1");
        std::fs::write(&absent_script, r#"
[Console]::WriteLine('ABSENT_WAITING')
$null = [Console]::ReadLine()
[Console]::Write([char]27 + ']777;cliora;cliora-absent;ended' + [char]7)
exit 44
"#).unwrap();
        // A lost connection: transport exit 255.
        let lost_script = directory.path().join("lost-session.ps1");
        std::fs::write(&lost_script, r#"
[Console]::WriteLine('LOST_WAITING')
$null = [Console]::ReadLine()
exit 255
"#).unwrap();
        let session_plan = |script: std::path::PathBuf, remote_id: &str| LaunchPlan {
            resume_native_id: None, account_version: None, account_context: None,
            tool_id: "controlled".into(), project_id: Some(format!("remote:controlled-{remote_id}")),
            mode: LaunchMode::Normal, executable: script, cli_args: vec![], directory: directory.path().into(),
            terminal: TerminalId::Workbench, session_markers: &[], credential: None,
            remote_session_id: Some(remote_id.into()), remote_end_args: Some(vec!["-NoProfile".into(), "-Command".into(), "unused".into()]), environment: vec![],
            protocol: crate::acp::ProtocolPreference::V1Only,
            session_environment: crate::acp::SessionEnvironment::default(),
            remote_target: None,
            interaction: crate::launch::InteractionMode::Terminal,
            acp: None,
            initial_prompt: None,
        initial_attachments: Vec::new(),
        };
        struct Cleanup(String);
        impl Drop for Cleanup { fn drop(&mut self) { detach_for_tests(&self.0); } }

        let absent = start(session_plan(absent_script, "cliora-absent"), None).unwrap().session_id.unwrap();
        let _absent_cleanup = Cleanup(absent.clone());
        wait_for_replay(&absent, "ABSENT_WAITING").unwrap();
        write(&absent, &base64::engine::general_purpose::STANDARD.encode(b"\r")).unwrap();
        let session = lookup(&absent).unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        while session.running.load(Ordering::SeqCst) {
            assert!(std::time::Instant::now() < deadline);
            thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(session.snapshot().connection_state, "remote_ended", "exit 44 is consumed as a confirmed absence");
        assert!(!session.snapshot().reattachable);

        let lost = start(session_plan(lost_script, "cliora-lost"), None).unwrap().session_id.unwrap();
        let _lost_cleanup = Cleanup(lost.clone());
        wait_for_replay(&lost, "LOST_WAITING").unwrap();
        write(&lost, &base64::engine::general_purpose::STANDARD.encode(b"\r")).unwrap();
        let session = lookup(&lost).unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        while session.running.load(Ordering::SeqCst) {
            assert!(std::time::Instant::now() < deadline);
            thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(session.snapshot().connection_state, "disconnected", "a lost connection stays reattachable");
        assert!(session.snapshot().reattachable);

        let calls = upload_recovery_calls()
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .clone();
        assert_eq!(
            calls,
            vec![("remote:controlled-cliora-absent".to_owned(), "cliora-absent".to_owned())],
            "only the consumed absence signal recovers uploads, exactly once"
        );
    }

    #[cfg(windows)]
    #[test]
    fn paste_files_live_until_close_and_remote_uploads_share_the_cleanup_lock() {
        let _guard = lock_for_tests();
        let directory = tempfile::tempdir().unwrap();
        let script = directory.path().join("paste-session.ps1");
        std::fs::write(&script, "[Console]::WriteLine('PASTE_READY'); while ($null -ne [Console]::ReadLine()) {}").unwrap();
        for remote in [false, true] {
            let plan = LaunchPlan {
                resume_native_id: None, account_version: None, account_context: None,
                tool_id: "controlled".into(), project_id: remote.then(|| "remote:paste".into()),
                mode: LaunchMode::Normal, executable: script.clone(), cli_args: vec![], directory: directory.path().into(),
                terminal: TerminalId::Workbench, session_markers: &[], credential: None,
                remote_session_id: remote.then(|| "cliora-paste".into()),
                remote_end_args: remote.then(|| vec!["-NoProfile".into(), "-Command".into(), "unused".into()]), environment: vec![],
                protocol: crate::acp::ProtocolPreference::V1Only,
                session_environment: crate::acp::SessionEnvironment::default(),
                remote_target: None,
                interaction: crate::launch::InteractionMode::Terminal,
                acp: None,
                initial_prompt: None,
        initial_attachments: Vec::new(),
            };
            let id = start(plan, None).unwrap().session_id.unwrap();
            struct Cleanup(String);
            impl Drop for Cleanup { fn drop(&mut self) { detach_for_tests(&self.0); } }
            let _cleanup = Cleanup(id.clone());
            wait_for_replay(&id, "PASTE_READY").unwrap();
            let session = lookup(&id).unwrap();
            let staged = tempfile::tempdir().unwrap();
            let path = staged.path().join("clipboard.png");
            std::fs::write(&path, b"retained bytes").unwrap();
            if remote {
                assert!(retain_paste_files(&id, staged).is_err());
                assert!(!path.exists());
                assert!(with_remote_upload(&id, "remote:wrong", |_| panic!("wrong project must not upload")).is_err());
                with_remote_upload(&id, "remote:paste", |remote_id| {
                    assert_eq!(remote_id, "cliora-paste");
                    assert!(session.operation.try_lock().is_err(), "upload must exclude close and recovery");
                }).unwrap();
                with_upload_cleanup(&id, || {
                    assert!(session.operation.try_lock().is_err(), "background recovery must exclude upload");
                    Ok(())
                }).unwrap();
                with_remote_upload_cleanup("cliora-paste", || {
                    assert!(session.operation.try_lock().is_err(), "pending sweeps must exclude upload");
                    Ok(())
                }).unwrap();
                session.connection.store(REMOTE_ENDED, Ordering::SeqCst);
                assert!(with_remote_upload(&id, "remote:paste", |_| panic!("ended remote must not upload")).is_err());
            } else {
                assert!(with_remote_upload(&id, "remote:paste", |_| panic!("local session must not upload")).is_err());
                retain_paste_files(&id, staged).unwrap();
                assert_eq!(std::fs::read(&path).unwrap(), b"retained bytes");
                close(&id).unwrap();
                assert!(!path.exists(), "close releases paste files even while the Session Arc is retained");
            }
        }
    }

    #[cfg(windows)]
    #[test]
    fn quitting_the_application_kills_only_the_local_child_without_recovery() {
        let _guard = lock_for_tests();
        upload_recovery_calls()
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .clear();
        let directory = tempfile::tempdir().unwrap();
        let script = directory.path().join("running-session.ps1");
        std::fs::write(&script, r#"
[Console]::WriteLine('QUIT_WAITING')
while ($null -ne [Console]::ReadLine()) {}
"#).unwrap();
        let plan = LaunchPlan {
            resume_native_id: None, account_version: None, account_context: None,
            tool_id: "controlled".into(), project_id: Some("remote:controlled-quit".into()),
            mode: LaunchMode::Normal, executable: script, cli_args: vec![], directory: directory.path().into(),
            terminal: TerminalId::Workbench, session_markers: &[], credential: None,
            remote_session_id: Some("cliora-quit".into()),
            remote_end_args: Some(vec!["-NoProfile".into(), "-Command".into(), "unused".into()]), environment: vec![],
            protocol: crate::acp::ProtocolPreference::V1Only,
            session_environment: crate::acp::SessionEnvironment::default(),
            remote_target: None,
            interaction: crate::launch::InteractionMode::Terminal,
            acp: None,
            initial_prompt: None,
        initial_attachments: Vec::new(),
        };
        let id = start(plan, None).unwrap().session_id.unwrap();
        wait_for_replay(&id, "QUIT_WAITING").unwrap();
        shutdown();
        assert!(lookup(&id).is_err(), "shutdown removes the local sessions");
        thread::sleep(Duration::from_millis(300));
        assert!(
            upload_recovery_calls()
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .is_empty(),
            "quit_app never ends the remote session or recovers its uploads"
        );
    }

    #[cfg(windows)]
    #[test]
    fn failed_end_preserves_attachment_and_cleanup_runs_only_after_confirmed_absence() {
        let _guard = lock_for_tests();
        let directory = tempfile::tempdir().unwrap();
        let control = directory.path().join("end-status.txt");
        std::fs::write(&control, "47").unwrap();
        let script = directory.path().join("controlled-session.ps1");
        std::fs::write(&script, "[Console]::WriteLine('CONTROLLED_RUNNING'); while ($null -ne [Console]::ReadLine()) {}").unwrap();
        let plan = LaunchPlan {
            resume_native_id: None, account_version: None, account_context: None,
            tool_id: "controlled".into(), project_id: Some("remote:controlled".into()),
            mode: LaunchMode::Normal, executable: script, cli_args: vec![], directory: directory.path().into(),
            terminal: TerminalId::Workbench, session_markers: &[], credential: None,
            remote_session_id: Some("cliora-controlled".into()),
            remote_end_args: Some(vec!["-NoProfile".into(), "-Command".into(), "$code=[int](Get-Content -LiteralPath $env:CLIORA_TEST_END_STATUS); if ($code -eq 0) { [Console]::WriteLine('CLIORA_REMOTE_ABSENT:cliora-controlled') }; exit $code".into()]),
            environment: vec![("CLIORA_TEST_END_STATUS".into(), control.display().to_string())],
            protocol: crate::acp::ProtocolPreference::V1Only,
            session_environment: crate::acp::SessionEnvironment::default(),
            remote_target: None,
            interaction: crate::launch::InteractionMode::Terminal,
            acp: None,
            initial_prompt: None,
        initial_attachments: Vec::new(),
        };
        let id = start(plan, None).unwrap().session_id.unwrap();
        struct Cleanup(String);
        impl Drop for Cleanup { fn drop(&mut self) { detach_for_tests(&self.0); } }
        let _cleanup = Cleanup(id.clone());
        wait_for_replay(&id, "CONTROLLED_RUNNING").unwrap();
        let called = AtomicBool::new(false);
        let result = close_with_cleanup(&id, || { called.store(true, Ordering::SeqCst); Ok(()) });
        assert!(result.unwrap_err().contains("47"));
        assert!(!called.load(Ordering::SeqCst));
        let snapshot = lookup(&id).unwrap().snapshot();
        assert!(snapshot.running);
        assert_eq!(snapshot.connection_state, "unknown");
        assert_eq!(snapshot.remote_end_result.unwrap().outcome, "failed");
        std::fs::write(&control, "255").unwrap();
        assert!(close(&id).unwrap_err().contains("255"));
        assert_eq!(lookup(&id).unwrap().snapshot().remote_end_result.unwrap().outcome, "unknown");
        std::fs::write(&control, "0").unwrap();
        assert_eq!(close_with_cleanup(&id, || Err("controlled storage failure".into())).unwrap_err(), "controlled storage failure");
        assert_eq!(lookup(&id).unwrap().snapshot().connection_state, "remote_ended");
        close_with_cleanup(&id, || { called.store(true, Ordering::SeqCst); Ok(()) }).unwrap();
        assert!(called.load(Ordering::SeqCst));
        assert!(lookup(&id).is_err());
    }

    /// A CLI that ignores the hangup, and a helper of it that does as well.
    #[cfg(unix)]
    fn stubborn_terminal(owner: &str, directory: &std::path::Path) -> (CompanionTerminalSnapshot, i32) {
        let script = "trap '' HUP TERM; (trap '' HUP TERM; while :; do sleep 1; done) & echo READY_$((40+2)); while :; do sleep 1; done";
        let terminal = open_companion_with_command(owner, directory, "/bin/sh".into(), vec!["-c".into(), script.into()], "stubborn".into()).unwrap();
        wait_for_replay(&terminal.id, "READY_42").unwrap();
        let group = lookup(&terminal.id).unwrap().live_group().unwrap();
        (terminal, group)
    }

    #[cfg(unix)]
    fn group_left_within(group: i32, limit: Duration) -> bool {
        let deadline = std::time::Instant::now() + limit;
        while std::time::Instant::now() < deadline {
            if unsafe { libc::kill(-group, 0) } != 0 { return true; }
            thread::sleep(Duration::from_millis(50));
        }
        false
    }

    #[cfg(unix)]
    #[test]
    fn closing_a_terminal_stops_a_tree_that_ignores_the_hangup_and_leaves_other_sessions() {
        let _guard = lock_for_tests();
        let directory = tempfile::tempdir().unwrap();
        let (closed, group) = stubborn_terminal("owner-stop", directory.path());
        let (kept, other) = stubborn_terminal("owner-kept", directory.path());
        let before = std::time::Instant::now();
        close_companion(&closed.id).unwrap();
        assert!(before.elapsed() < Duration::from_millis(1000), "closing must not wait for the processes");
        assert!(group_left_within(group, Duration::from_secs(10)), "the tree outlived its terminal");
        assert_eq!(unsafe { libc::kill(-other, 0) }, 0, "another session was stopped");
        close_companion(&kept.id).unwrap();
        assert!(group_left_within(other, Duration::from_secs(10)));
    }

    #[cfg(unix)]
    #[test]
    fn a_group_whose_leader_was_reaped_is_never_signalled() {
        let _guard = lock_for_tests();
        let directory = tempfile::tempdir().unwrap();
        let terminal = open_companion_with_command("owner-gone", directory.path(), "/bin/sh".into(), vec!["-c".into(), "exit 0".into()], "short".into()).unwrap();
        let session = lookup(&terminal.id).unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while session.live_group().is_some() && std::time::Instant::now() < deadline { thread::sleep(Duration::from_millis(20)); }
        assert!(session.live_group().is_none());
        close_companion(&terminal.id).unwrap();
    }

    #[test]
    fn companion_terminals_are_isolated_from_sidebar_mobile_and_cascade_closed() {
        let _guard = lock_for_tests();
        let directory = tempfile::tempdir().unwrap();
        let (shell, args) = shell_executable().unwrap();

        let first = open_companion_with_command(
            "owner-a",
            directory.path(),
            shell.clone(),
            args.clone(),
            "test-shell".into(),
        )
        .unwrap();
        let second = open_companion_with_command(
            "owner-a",
            directory.path(),
            shell.clone(),
            args.clone(),
            "test-shell".into(),
        )
        .unwrap();
        let other = open_companion_with_command(
            "owner-b",
            directory.path(),
            shell,
            args,
            "test-shell".into(),
        )
        .unwrap();

        // Strictly excluded from main workbench session list and mobile grid states/RPCs.
        assert!(list().iter().all(|s| s.id != first.id && s.id != second.id && s.id != other.id));
        assert!(list_grid_states().iter().all(|g| g.session_id != first.id));
        assert!(replay_since(&first.id, None).is_err());
        assert!(grid_state(&first.id).is_err());
        assert!(set_width_owner(&first.id, mobile_protocol::PtyWidthOwner::Desktop, None).is_err());

        // Still supports full desktop PTY I/O (write, replay, resize).
        let cmd = if cfg!(windows) { "echo COMPANION_ALIVE\r\n" } else { "echo COMPANION_ALIVE\n" };
        write(&first.id, &base64::engine::general_purpose::STANDARD.encode(cmd.as_bytes())).unwrap();
        wait_for_replay(&first.id, "COMPANION_ALIVE").unwrap();
        resize(&first.id, 100, 30).unwrap();

        let owner_a_list = list_companions("owner-a");
        assert_eq!(owner_a_list.len(), 2);
        assert_eq!(list_companions("owner-b").len(), 1);

        // Single companion close works.
        close_companion(&first.id).unwrap();
        assert_eq!(list_companions("owner-a").len(), 1);
        assert!(lookup(&first.id).is_err());

        // Cascading owner close tears down remaining companions for owner-a without affecting owner-b.
        assert_eq!(close_for_owner("owner-a"), 1);
        assert!(list_companions("owner-a").is_empty());
        assert_eq!(list_companions("owner-b").len(), 1);

        // Shutdown cleans up all remaining companions.
        shutdown();
        assert!(list_companions("owner-b").is_empty());
        assert!(lookup(&other.id).is_err());
    }

    #[test]
    fn companion_rejects_missing_directory_and_empty_owner() {
        let dir = tempfile::tempdir().unwrap();
        assert!(open_companion("", dir.path()).is_err());
        assert!(open_companion("owner-1", &dir.path().join("does-not-exist")).is_err());
    }

    #[test]
    fn local_owner_directory_and_open_companion_reject_nested_companion_owner() {
        let _guard = lock_for_tests();
        let dir = tempfile::tempdir().unwrap();
        let (shell, args) = shell_executable().unwrap();
        let companion = open_companion_with_command(
            "owner-top",
            dir.path(),
            shell.clone(),
            args.clone(),
            "test-shell".into(),
        )
        .unwrap();

        assert!(is_companion(&companion.id));
        assert!(local_directory(&companion.id).unwrap().is_some());
        let owner_err = local_owner_directory(&companion.id).unwrap_err();
        assert!(owner_err.contains("伴随终端"), "{owner_err}");
        let nested_err = open_companion_with_command(
            &companion.id,
            dir.path(),
            shell,
            args,
            "test-shell".into(),
        )
        .unwrap_err();
        assert!(nested_err.contains("伴随终端"), "{nested_err}");
        assert!(list_companions(&companion.id).is_empty());

        close_companion(&companion.id).unwrap();
    }
}
