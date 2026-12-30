use crate::core::tailscale::HOST_LOCAL_PORT;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::Duration;
use tokio::net::TcpStream;

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Keep the normal host and the Windows service on the same private network.
pub fn host_environment(cli: &Path, daemon: &Path, socket: &str) -> HashMap<String, String> {
    HashMap::from([
        (
            "SYREMOTE_TAILSCALE_CLI".into(),
            cli.to_string_lossy().into_owned(),
        ),
        ("SYREMOTE_TAILSCALE_SOCKET".into(), socket.into()),
        (
            "SYREMOTE_TAILSCALED_EXE".into(),
            daemon.to_string_lossy().into_owned(),
        ),
        ("SYREMOTE_DISABLE_UPDATER".into(), "1".into()),
        ("SYREMOTE_HIDE_TRAY".into(), "1".into()),
    ])
}

#[cfg(any(windows, test))]
pub(crate) fn service_environment(vendor: &Path) -> Vec<u16> {
    let env = host_environment(
        &vendor.join("tailscale").join("tailscale.exe"),
        &vendor.join("tailscale").join("tailscaled.exe"),
        crate::core::service::SOCKET_PIPE,
    );
    let mut entries: Vec<_> = env
        .into_iter()
        .map(|(key, value)| format!("{key}={value}"))
        .collect();
    entries.sort();
    entries.join("\0").encode_utf16().chain([0, 0]).collect()
}

#[derive(Debug)]
pub struct HostManager {
    host_exe: PathBuf,
    extra_env: HashMap<String, String>,
    log_file: Option<PathBuf>,
    child: Option<Child>,
    started_by_us: bool,
    #[cfg(windows)]
    unlock: Option<super::unlock::Session>,
}

#[derive(Debug, Clone)]
pub struct HostActionResult {
    pub ok: bool,
    pub reason: String,
    pub pid: Option<u32>,
}

/// Returns the direct embedded-host arguments so TailRemote runs inside SyRemote's
/// process tree without spawning a separate system tray icon or login-item entry.
pub fn host_launch_args() -> &'static [&'static str] {
    #[cfg(target_os = "windows")]
    {
        // Windows `TailRemote.exe --host` runs `tv::serve()` directly without
        // Shell_NotifyIconW, panel window, or ensureDefaultLaunchAtLogin().
        &["--host"]
    }
    #[cfg(target_os = "macos")]
    {
        // Run the bundle binary directly with `--headless` (instead of `start --headless`
        // which uses `open -a` and drops SyRemote env vars) together with SYREMOTE_HIDE_TRAY=1.
        &["--headless"]
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        &["start", "--headless"]
    }
}

impl HostManager {
    pub fn new(
        host_exe: PathBuf,
        extra_env: HashMap<String, String>,
        log_file: Option<PathBuf>,
    ) -> Self {
        Self {
            host_exe,
            extra_env,
            log_file,
            child: None,
            started_by_us: false,
            #[cfg(windows)]
            unlock: None,
        }
    }

    pub fn unlock_active(&self) -> bool {
        #[cfg(windows)]
        {
            self.unlock
                .as_ref()
                .is_some_and(super::unlock::Session::alive)
        }
        #[cfg(not(windows))]
        {
            false
        }
    }

    #[cfg(windows)]
    pub fn enable_unlock(&mut self) -> Result<(), String> {
        if self.unlock_active() {
            return Ok(());
        }
        if !self.is_running() || !self.stop(false) {
            return Err("无法切换普通远控进程，请重新开启本机访问".into());
        }
        let session = super::unlock::Session::launch(&self.host_exe)?;
        let result = session.wait_ready();
        self.unlock = Some(session);
        if result.is_err() && !self.stop(false) {
            return Err("锁屏服务尚未退出，请关闭本机确认框后重试".into());
        }
        result
    }

    pub fn is_running(&mut self) -> bool {
        #[cfg(windows)]
        if self.unlock.is_some() {
            if self.unlock_active() {
                return true;
            }
            self.unlock = None;
        }
        if let Some(child) = self.child.as_mut() {
            match child.try_wait() {
                Ok(None) => return true,
                Err(_) => return true,
                Ok(Some(_)) => {
                    self.child = None;
                }
            }
        }
        false
    }

    pub fn start(&mut self) -> HostActionResult {
        if self.is_running() {
            return HostActionResult {
                ok: true,
                reason: "already-running".into(),
                pid: self.child.as_ref().map(Child::id),
            };
        }
        if !self.host_exe.is_file() {
            return HostActionResult {
                ok: false,
                reason: "executable-not-found".into(),
                pid: None,
            };
        }

        let mut cmd = Command::new(&self.host_exe);
        cmd.args(host_launch_args()).stdin(Stdio::null());

        let mut logged = false;
        if let Some(log_path) = &self.log_file {
            if let Some(parent) = log_path.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            if let Ok(out) = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(log_path)
            {
                if let Ok(err) = out.try_clone() {
                    cmd.stdout(Stdio::from(out)).stderr(Stdio::from(err));
                    logged = true;
                }
            }
        }
        if !logged {
            cmd.stdout(Stdio::null()).stderr(Stdio::null());
        }

        if let Some(parent) = self.host_exe.parent() {
            cmd.current_dir(parent);
        }
        for (k, v) in &self.extra_env {
            cmd.env(k, v);
        }
        #[cfg(target_os = "windows")]
        cmd.creation_flags(CREATE_NO_WINDOW);

        match cmd.spawn() {
            Ok(child) => {
                let pid = child.id();
                self.child = Some(child);
                self.started_by_us = true;
                HostActionResult {
                    ok: true,
                    reason: "started".into(),
                    pid: Some(pid),
                }
            }
            Err(err) => HostActionResult {
                ok: false,
                reason: err.to_string(),
                pid: None,
            },
        }
    }

    pub fn stop(&mut self, force: bool) -> bool {
        #[cfg(windows)]
        if let Some(session) = &self.unlock {
            if !session.stop() {
                return false;
            }
            self.unlock = None;
            return true;
        }
        if !force && !self.started_by_us {
            return true;
        }
        let mut stopped = false;

        if let Some(mut child) = self.child.take() {
            match child.try_wait() {
                Ok(Some(_)) => {
                    stopped = true;
                }
                Ok(None) | Err(_) => {
                    let _ = child.kill();
                    // Managed child was explicitly killed by us; exiting (even via signal) counts as stopped.
                    stopped = wait_child_bounded(&mut child, Duration::from_secs(3), false);
                    if !stopped {
                        // D04: Retain the handle so subsequent stop retries can still wait on or kill it.
                        self.child = Some(child);
                    }
                }
            }
        }

        // Fallback cleanup for any pre-existing detached TailRemote tray instance.
        if force && !stopped {
            if !self.host_exe.is_file() {
                // No managed child and no bundled executable to stop.
                stopped = true;
            } else {
                let mut cmd = Command::new(&self.host_exe);
                cmd.arg("stop")
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null());
                if let Some(parent) = self.host_exe.parent() {
                    cmd.current_dir(parent);
                }
                for (k, v) in &self.extra_env {
                    cmd.env(k, v);
                }
                #[cfg(target_os = "windows")]
                cmd.creation_flags(CREATE_NO_WINDOW);
                // C07: Apply bounded wait to the fallback stop command as well.
                stopped = match cmd.spawn() {
                    Ok(mut helper) => {
                        let ok = wait_child_bounded(&mut helper, Duration::from_secs(3), true);
                        if !ok {
                            let _ = helper.kill();
                            let _ = helper.try_wait();
                        }
                        ok
                    }
                    Err(_) => false,
                };
            }
        }

        // A detached helper exiting does not prove our original child exited.
        if self.child.is_some() {
            stopped = !self.is_running();
        }
        if stopped {
            self.started_by_us = false;
        }
        stopped
    }
}

fn wait_child_bounded(child: &mut Child, timeout: Duration, require_success: bool) -> bool {
    let deadline = std::time::Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return !require_success || status.success(),
            Ok(None) if std::time::Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(50));
            }
            _ => return false,
        }
    }
}

/// TCP health check against the bundled TailRemote host backend on 127.0.0.1:17581.
pub async fn host_health_check(timeout: Duration) -> bool {
    matches!(
        tokio::time::timeout(timeout, TcpStream::connect(("127.0.0.1", HOST_LOCAL_PORT))).await,
        Ok(Ok(_))
    )
}

#[cfg(test)]
mod tests {
    use super::host_launch_args;

    #[test]
    fn service_uses_only_bundled_host_environment() {
        let root = std::path::Path::new("Program Files")
            .join("远程")
            .join("vendor");
        let encoded = super::service_environment(&root);
        let text = String::from_utf16(&encoded).unwrap();
        let entries: Vec<_> = text.strip_suffix("\0\0").unwrap().split('\0').collect();
        assert_eq!(entries.len(), 5);
        for (key, value) in super::host_environment(
            &root.join("tailscale").join("tailscale.exe"),
            &root.join("tailscale").join("tailscaled.exe"),
            crate::core::service::SOCKET_PIPE,
        ) {
            assert!(entries.contains(&format!("{key}={value}").as_str()));
        }
    }

    #[test]
    fn stop_without_child_or_exe_reports_stopped() {
        let mut mgr = super::HostManager::new(
            std::path::PathBuf::from("/nonexistent/tailremote-host-missing"),
            std::collections::HashMap::new(),
            None,
        );
        assert!(mgr.stop(true));
    }

    #[test]
    fn launch_args_match_embedded_host_mode() {
        let args = host_launch_args();
        assert!(!args.is_empty());
        #[cfg(target_os = "windows")]
        assert_eq!(args, &["--host"]);
        #[cfg(target_os = "macos")]
        assert_eq!(args, &["--headless"]);
    }
}
