//! Windows Job Object wrapper with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`.
//! Ensures spawned child daemons (`tailscaled.exe`, `TailRemote.exe`) are
//! automatically terminated by the Windows kernel even if SyRemote crashes or
//! is force-killed via Task Manager.

#[cfg(target_os = "windows")]
mod imp {
    use std::mem::{size_of, zeroed};
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows_sys::Win32::System::Threading::{
        OpenProcess, PROCESS_SET_QUOTA, PROCESS_TERMINATE,
    };

    #[derive(Debug)]
    pub struct WindowsJobObject {
        handle: HANDLE,
    }

    // Win32 job handles are safe to share across threads for AssignProcessToJobObject.
    unsafe impl Send for WindowsJobObject {}
    unsafe impl Sync for WindowsJobObject {}

    impl WindowsJobObject {
        pub fn new() -> Option<Self> {
            unsafe {
                let handle = CreateJobObjectW(std::ptr::null(), std::ptr::null());
                if handle == 0 {
                    return None;
                }
                let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = zeroed();
                info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                let ok = SetInformationJobObject(
                    handle,
                    JobObjectExtendedLimitInformation,
                    (&info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                    size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                );
                if ok == 0 {
                    CloseHandle(handle);
                    return None;
                }
                Some(Self { handle })
            }
        }

        pub fn assign_pid(&self, pid: u32) -> bool {
            unsafe {
                let proc_handle = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid);
                if proc_handle == 0 {
                    return false;
                }
                let ok = AssignProcessToJobObject(self.handle, proc_handle) != 0;
                CloseHandle(proc_handle);
                ok
            }
        }
    }

    impl Drop for WindowsJobObject {
        fn drop(&mut self) {
            unsafe {
                if self.handle != 0 {
                    CloseHandle(self.handle);
                    self.handle = 0;
                }
            }
        }
    }
}

#[cfg(not(target_os = "windows"))]
mod imp {
    #[derive(Debug)]
    pub struct WindowsJobObject;

    impl WindowsJobObject {
        pub fn new() -> Option<Self> {
            None
        }

        pub fn assign_pid(&self, _pid: u32) -> bool {
            false
        }
    }
}

pub use imp::WindowsJobObject;
