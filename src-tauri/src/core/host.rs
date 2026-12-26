use crate::core::tailscale::HOST_LOCAL_PORT;
use std::collections::HashMap;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::time::Duration;
use tokio::net::TcpStream;

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Debug)]
pub struct HostManager {
    host_exe: PathBuf,
    extra_env: HashMap<String, String>,
    log_file: Option<PathBuf>,
    child: Option<Child>,
    started_by_us: bool,
}

#[derive(Debug, Clone)]
pub struct HostActionResult {
    pub ok: bool,
    pub reason: String,
    pub pid: Option<u32>,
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
        }
    }

    pub fn is_running(&mut self) -> bool {
        if let Some(child) = self.child.as_mut() {
            match child.try_wait() {
                Ok(None) => return true,
                Ok(Some(_)) | Err(_) => {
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
        cmd.args(["start", "--headless"]).stdin(Stdio::null());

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
        if !force && !self.started_by_us {
            return false;
        }
        let mut stopped = false;

        if let Some(mut child) = self.child.take() {
            let _ = child.kill();
            let _ = child.wait();
            stopped = true;
        }

        if self.host_exe.is_file() {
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
            if cmd.status().is_ok() {
                stopped = true;
            }
        }

        self.started_by_us = false;
        stopped
    }
}

/// TCP health check against the bundled TailRemote host backend on 127.0.0.1:17581.
pub async fn host_health_check(timeout: Duration) -> bool {
    matches!(
        tokio::time::timeout(timeout, TcpStream::connect(("127.0.0.1", HOST_LOCAL_PORT))).await,
        Ok(Ok(_))
    )
}
