//! Temporary, locally approved use of the bundled TailRemote Windows service.
//! The elevated process handles only a parent PID, never paths, commands or credentials.
use super::{host::service_environment, tailscale::HOST_LOCAL_PORT};
use std::{
    io,
    mem::{size_of, zeroed},
    net::{Ipv4Addr, TcpStream},
    os::windows::fs::MetadataExt,
    path::{Path, PathBuf},
    ptr::{null, null_mut},
    time::{Duration, Instant},
};
use windows_sys::Win32::{
    Foundation::*,
    Security::SC_HANDLE,
    System::{Registry::*, RemoteDesktop::*, Services::*, Threading::*},
    UI::{Shell::*, WindowsAndMessaging::*},
};

const ARG: &str = "--syremote-unlock-session";
fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain([0]).collect()
}
fn check(ok: i32) -> io::Result<()> {
    if ok == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

#[derive(Debug)]
struct Handle(HANDLE);
impl Handle {
    fn take(h: HANDLE) -> io::Result<Self> {
        if h == 0 {
            Err(io::Error::last_os_error())
        } else {
            Ok(Self(h))
        }
    }
}
impl Drop for Handle {
    fn drop(&mut self) {
        unsafe {
            CloseHandle(self.0);
        }
    }
}

fn strip_verbatim(s: &str) -> &str {
    s.strip_prefix(r"\\?\").unwrap_or(s)
}

fn same_path(a: &Path, b: &Path) -> bool {
    let a = a.to_string_lossy();
    let b = b.to_string_lossy();
    strip_verbatim(&a).eq_ignore_ascii_case(strip_verbatim(&b))
}

fn installation() -> io::Result<(PathBuf, PathBuf)> {
    let mut buf = [0u16; 260];
    if unsafe { SHGetFolderPathW(0, CSIDL_PROGRAM_FILES as i32, 0, 0, buf.as_mut_ptr()) } != 0 {
        return Err(io::Error::from(io::ErrorKind::NotFound));
    }
    let pf = PathBuf::from(String::from_utf16_lossy(
        &buf[..buf.iter().position(|&x| x == 0).unwrap_or(buf.len())],
    ));
    let root = pf.join("SyRemote");
    let exe = std::env::current_exe()?;
    let denied = || io::Error::from(io::ErrorKind::PermissionDenied);
    if !exe
        .parent()
        .is_some_and(|p| p.as_os_str().eq_ignore_ascii_case(root.as_os_str()))
    {
        return Err(denied());
    }
    let vendor = [root.join("vendor"), root.join(r"_up_\vendor")]
        .into_iter()
        .find(|p| p.is_dir())
        .ok_or_else(denied)?;
    for file in [
        &exe,
        &vendor.join(r"tailremote\TailRemote.exe"),
        &vendor.join(r"tailscale\tailscale.exe"),
        &vendor.join(r"tailscale\tailscaled.exe"),
    ] {
        if !file.is_file() {
            return Err(denied());
        }
        for part in file.ancestors().take_while(|p| *p != pf) {
            if part.as_os_str().eq_ignore_ascii_case(pf.as_os_str()) {
                break;
            }
            if part.symlink_metadata()?.file_attributes() & 0x400 != 0 {
                return Err(denied());
            }
        }
    }
    Ok((exe, vendor))
}
fn event(pid: u32, kind: &str) -> Vec<u16> {
    wide(&format!(r"Local\SyRemote.Unlock.{pid}.{kind}"))
}
fn new_event(kind: &str) -> io::Result<Handle> {
    unsafe {
        let h = Handle::take(CreateEventW(
            null(),
            1,
            0,
            event(std::process::id(), kind).as_ptr(),
        ))?;
        if GetLastError() == ERROR_ALREADY_EXISTS {
            return Err(io::Error::from(io::ErrorKind::AlreadyExists));
        }
        Ok(h)
    }
}

#[derive(Debug)]
pub struct Session {
    process: Handle,
    stop: Handle,
    ready: Handle,
}
impl Session {
    pub fn launch(host: &Path) -> Result<Self, String> {
        let (exe, vendor) =
            installation().map_err(|_| "请使用默认 Program Files 目录下的 SyRemote 安装版")?;
        if !same_path(host, &vendor.join(r"tailremote\TailRemote.exe")) {
            return Err("安装目录与本机远控组件不匹配".into());
        }
        let stop = new_event("stop").map_err(|e| e.to_string())?;
        let ready = new_event("ready").map_err(|e| e.to_string())?;
        let file = wide(&exe.to_string_lossy());
        let dir = wide(&exe.parent().unwrap().to_string_lossy());
        let args = wide(&format!("{ARG} {}", std::process::id()));
        let verb = wide("runas");
        unsafe {
            let mut info: SHELLEXECUTEINFOW = zeroed();
            info.cbSize = size_of::<SHELLEXECUTEINFOW>() as u32;
            info.fMask = SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC;
            info.lpVerb = verb.as_ptr();
            info.lpFile = file.as_ptr();
            info.lpDirectory = dir.as_ptr();
            info.lpParameters = args.as_ptr();
            info.nShow = SW_SHOWNORMAL;
            check(ShellExecuteExW(&mut info)).map_err(|e| format!("未取得管理员授权：{e}"))?;
            let process = Handle::take(info.hProcess).map_err(|e| e.to_string())?;
            Ok(Self {
                process,
                stop,
                ready,
            })
        }
    }
    pub fn wait_ready(&self) -> Result<(), String> {
        let handles = [self.process.0, self.ready.0];
        unsafe {
            match WaitForMultipleObjects(2, handles.as_ptr(), 0, 60000) {
                WAIT_OBJECT_0 => {
                    let mut code = 0;
                    GetExitCodeProcess(self.process.0, &mut code);
                    Err(match code {
                        ERROR_CANCELLED => "已取消锁屏控制".into(),
                        ERROR_SERVICE_EXISTS | ERROR_SERVICE_MARKED_FOR_DELETE => {
                            "已存在 TailRemote 服务，未覆盖。请检查独立安装或稍后重试".into()
                        }
                        _ => format!("锁屏服务启动失败（Windows 错误 {code}）"),
                    })
                }
                1 => Ok(()),
                _ => Err("等待本机确认或锁屏服务启动超时".into()),
            }
        }
    }
    pub fn alive(&self) -> bool {
        unsafe { WaitForSingleObject(self.process.0, 0) == WAIT_TIMEOUT }
    }
    pub fn stop(&self) -> bool {
        unsafe {
            SetEvent(self.stop.0);
            WaitForSingleObject(self.process.0, 12000) == WAIT_OBJECT_0
        }
    }
}
impl Drop for Session {
    fn drop(&mut self) {
        unsafe {
            SetEvent(self.stop.0);
        }
    }
}

struct ScHandle(SC_HANDLE);
impl ScHandle {
    fn take(h: SC_HANDLE) -> io::Result<Self> {
        if h == 0 {
            Err(io::Error::last_os_error())
        } else {
            Ok(Self(h))
        }
    }
    fn state(&self) -> io::Result<u32> {
        unsafe {
            let mut status = zeroed();
            check(QueryServiceStatus(self.0, &mut status))?;
            Ok(status.dwCurrentState)
        }
    }
}
impl Drop for ScHandle {
    fn drop(&mut self) {
        unsafe {
            CloseServiceHandle(self.0);
        }
    }
}

// Only a freshly created service handle can enter this guard. Never adopt or reconfigure
// the user's standalone installation, including after a failed start.
struct Service {
    handle: ScHandle,
}
impl Service {
    fn start(vendor: &Path) -> io::Result<Self> {
        let binary = wide(&format!(
            r#""{}" --service"#,
            vendor.join(r"tailremote\TailRemote.exe").display()
        ));
        let env = service_environment(vendor);
        unsafe {
            let scm = ScHandle::take(OpenSCManagerW(
                null(),
                null(),
                SC_MANAGER_CONNECT | SC_MANAGER_CREATE_SERVICE,
            ))?;
            let svc = Self {
                handle: ScHandle::take(CreateServiceW(
                    scm.0,
                    wide("TailRemote").as_ptr(),
                    wide("SyRemote - TailRemote (temporary)").as_ptr(),
                    SERVICE_ALL_ACCESS,
                    SERVICE_WIN32_OWN_PROCESS,
                    SERVICE_DEMAND_START,
                    SERVICE_ERROR_NORMAL,
                    binary.as_ptr(),
                    null(),
                    null_mut(),
                    null(),
                    null(),
                    null(),
                ))?,
            };
            let status = RegSetKeyValueW(
                HKEY_LOCAL_MACHINE,
                wide(r"SYSTEM\CurrentControlSet\Services\TailRemote").as_ptr(),
                wide("Environment").as_ptr(),
                REG_MULTI_SZ,
                env.as_ptr().cast(),
                (env.len() * 2) as u32,
            );
            if status != 0 {
                return Err(io::Error::from_raw_os_error(status as i32));
            }
            check(StartServiceW(svc.handle.0, 0, null()))?;
            // SCM keeps the service alive until stopped, and removes it on final close.
            check(DeleteService(svc.handle.0))?;
            Ok(svc)
        }
    }
}
impl Drop for Service {
    fn drop(&mut self) {
        unsafe {
            DeleteService(self.handle.0);
            let deadline = Instant::now() + Duration::from_secs(15);
            while Instant::now() < deadline {
                match self.handle.state() {
                    Ok(SERVICE_STOPPED) => break,
                    Ok(SERVICE_STOP_PENDING) => (),
                    _ => {
                        ControlService(self.handle.0, SERVICE_CONTROL_STOP, &mut zeroed());
                    }
                }
                std::thread::sleep(Duration::from_millis(150));
            }
        }
    }
}

fn listener() -> bool {
    TcpStream::connect_timeout(
        &(Ipv4Addr::LOCALHOST, HOST_LOCAL_PORT).into(),
        Duration::from_millis(150),
    )
    .is_ok()
}
fn supervise(pid: u32) -> io::Result<()> {
    let (exe, vendor) = installation()?;
    unsafe {
        let owner = Handle::take(OpenProcess(
            PROCESS_SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION,
            0,
            pid,
        ))?;
        let mut buf = [0u16; 512];
        let mut len = buf.len() as u32;
        check(QueryFullProcessImageNameW(
            owner.0,
            0,
            buf.as_mut_ptr(),
            &mut len,
        ))?;
        let mut session = 0;
        check(ProcessIdToSessionId(pid, &mut session))?;
        let mut own = 0;
        check(ProcessIdToSessionId(std::process::id(), &mut own))?;
        if session != own
            || session != WTSGetActiveConsoleSessionId()
            || !same_path(Path::new(&String::from_utf16_lossy(&buf[..len as usize])), &exe)
        {
            return Err(io::Error::from(io::ErrorKind::PermissionDenied));
        }
        let stop = Handle::take(OpenEventW(
            SYNCHRONIZATION_SYNCHRONIZE,
            0,
            event(pid, "stop").as_ptr(),
        ))?;
        let ready = Handle::take(OpenEventW(
            EVENT_MODIFY_STATE,
            0,
            event(pid, "ready").as_ptr(),
        ))?;
        let handles = [owner.0, stop.0];
        let cancelled = |ms| {
            WaitForMultipleObjects(2, handles.as_ptr(), 0, ms) != WAIT_TIMEOUT
                || session != WTSGetActiveConsoleSessionId()
        };
        // Keep watching the owner while the dialog is open so a timeout or parent
        // exit cannot leave a pending approval that could start the service later.
        let prompt = std::thread::spawn(|| {
            let message = wide(concat!(
                "允许已授权设备在本次本机访问期间操作 Windows 锁屏和管理员提示吗？",
                "仍须通过 Windows 身份验证。\n\n",
                "TailRemote 可能修改防火墙规则和 Ctrl+Alt+Del 策略，这些设置可能保留。"
            ));
            MessageBoxW(
                0,
                message.as_ptr(),
                wide("SyRemote · 允许锁屏远程控制").as_ptr(),
                MB_YESNO | MB_DEFBUTTON2 | MB_ICONWARNING | MB_SETFOREGROUND,
            )
        });
        while !prompt.is_finished() {
            if cancelled(100) {
                return Err(io::Error::from_raw_os_error(ERROR_CANCELLED as i32));
            }
        }
        if prompt.join().ok() != Some(IDYES) || cancelled(0) {
            return Err(io::Error::from_raw_os_error(ERROR_CANCELLED as i32));
        }
        if listener() {
            return Err(io::Error::from_raw_os_error(
                ERROR_ADDRESS_ALREADY_ASSOCIATED as i32,
            ));
        }
        let svc = Service::start(&vendor)?;
        let deadline = Instant::now() + Duration::from_secs(15);
        while !cancelled(100) {
            match svc.handle.state()? {
                SERVICE_RUNNING if listener() => {
                    check(SetEvent(ready.0))?;
                    while !cancelled(250) && svc.handle.state()? == SERVICE_RUNNING {}
                    return Ok(());
                }
                SERVICE_START_PENDING | SERVICE_RUNNING if Instant::now() < deadline => (),
                _ => break,
            }
        }
        Err(io::Error::from_raw_os_error(
            ERROR_SERVICE_REQUEST_TIMEOUT as i32,
        ))
    }
}
pub fn run_helper_if_requested() {
    let mut args = std::env::args_os().skip(1);
    if args.next().as_deref() != Some(std::ffi::OsStr::new(ARG)) {
        return;
    }
    let result = args
        .next()
        .and_then(|p| p.to_str()?.parse::<u32>().ok())
        .filter(|_| args.next().is_none())
        .ok_or_else(|| io::Error::from(io::ErrorKind::InvalidInput))
        .and_then(supervise);
    std::process::exit(result.err().map_or(0, |e| e.raw_os_error().unwrap_or(1)))
}

#[cfg(test)]
mod tests {
    use super::*;

    // Substitute local events for the elevated process. No UAC or SCM changes in CI.
    fn test_event() -> Handle {
        Handle::take(unsafe { CreateEventW(null(), 1, 0, null()) }).unwrap()
    }

    #[test]
    fn readiness_does_not_override_process_exit() {
        let session = Session {
            process: test_event(),
            stop: test_event(),
            ready: test_event(),
        };
        assert!(session.alive());
        unsafe { SetEvent(session.ready.0) };
        assert!(session.wait_ready().is_ok());
        unsafe { SetEvent(session.process.0) };
        assert!(!session.alive());
        assert!(session.wait_ready().is_err());
        assert!(session.stop());
        assert_eq!(
            unsafe { WaitForSingleObject(session.stop.0, 0) },
            WAIT_OBJECT_0
        );
    }

    #[test]
    fn session_drop_requests_shutdown() {
        let session = Session {
            process: test_event(),
            stop: new_event("test-drop").unwrap(),
            ready: test_event(),
        };
        let observer = Handle::take(unsafe {
            OpenEventW(
                SYNCHRONIZATION_SYNCHRONIZE,
                0,
                event(std::process::id(), "test-drop").as_ptr(),
            )
        })
        .unwrap();
        drop(session);
        assert_eq!(unsafe { WaitForSingleObject(observer.0, 0) }, WAIT_OBJECT_0);
    }

    #[test]
    fn same_path_ignores_windows_verbatim_prefix() {
        assert!(same_path(
            Path::new(r"\\?\C:\Program Files\SyRemote\_up_\vendor\tailremote\TailRemote.exe"),
            Path::new(r"C:\Program Files\SyRemote\_up_\vendor\tailremote\TailRemote.exe"),
        ));
        assert!(!same_path(
            Path::new(r"\\?\C:\Users\demo\SyRemote\vendor\tailremote\TailRemote.exe"),
            Path::new(r"C:\Program Files\SyRemote\_up_\vendor\tailremote\TailRemote.exe"),
        ));
    }
}
