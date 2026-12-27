//! Windows Job Object process-tree containment.
//!
//! TerminateProcess only reaches the direct child, but npm shims run cmd.exe ->
//! node.exe and CLIs spawn MCP servers of their own. Ending a session must tear
//! down the whole tree, so the child is assigned to a kill-on-close job object.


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

    #[allow(clippy::not_unsafe_ptr_arg_deref)]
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
                .args(["--exact", "process_tree::tests::suspended_fixture_child"])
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
                .args(["--exact", "process_tree::tests::suspended_fixture_child"])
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
            .args(["--exact", "process_tree::tests::suspended_fixture_child"])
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
