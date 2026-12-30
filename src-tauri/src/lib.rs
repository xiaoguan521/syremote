pub mod core;
mod tray;

use crate::core::account::{
    self, AccountDeviceInfo, AccountSession, AssistConnectResponse, AssistSelfResponse,
    PublicAccountSession, ServerHealth,
};
use crate::core::config::{RecentPartner, SyRemoteConfig};
use crate::core::host::{host_health_check, HostManager};
use crate::core::localapi;
use crate::core::quota::{resolve_relay_limit_bytes, QuotaSnapshot, RelayQuotaTracker};
use crate::core::service::AppPaths;
#[cfg(target_os = "windows")]
use crate::core::service::{build_service_query_args, parse_service_status};
use crate::core::tailscale::{
    build_advertise_exit_node_args, build_clear_exit_node_args, build_down_args,
    build_logout_args, build_serve_args, build_serve_off_args, build_set_exit_node_args,
    build_up_args, device_urls, parse_enroll_string, parse_status,
    probe_device, redact_args, redact_sensitive_text,
    validate_viewer_url, DeviceEntry, EnrollOptions, ParsedEnroll, ProbeResult, TailscaleStatus,
};
use crate::core::updater::{
    check_github_release, current_macos_app_bundle, download_verified_portable_update,
    launch_macos_app_swap, launch_windows_installer, launch_windows_portable_swap,
    open_release_in_browser, UpdateCheckResult, DEFAULT_RELEASES_API,
};
use crate::core::winjob::WindowsJobObject;
use futures_util::future::join_all;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs;
use std::fs::OpenOptions;
use std::io::Write;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::menu::CheckMenuItem;
#[cfg(not(target_os = "windows"))]
use tauri::webview::NewWindowResponse;
#[cfg(not(target_os = "windows"))]
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder, WindowEvent};
#[cfg(target_os = "windows")]
use tauri::{AppHandle, Emitter, Manager, State, WindowEvent};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

pub(crate) struct AppState {
    paths: AppPaths,
    http_client: reqwest::Client,
    pub(crate) config: Mutex<SyRemoteConfig>,
    account_session: Mutex<account::SessionStore>,
    auth_change: tokio::sync::Mutex<()>,
    host_change: tokio::sync::Mutex<()>,
    quota: Mutex<RelayQuotaTracker>,
    host: Mutex<HostManager>,
    service_start: tokio::sync::Mutex<()>,
    daemon_child: Mutex<Option<Child>>,
    job_object: Option<WindowsJobObject>,
    last_daemon_hint: Mutex<String>,
    last_serve_hint: Mutex<String>,
    known_peer_hosts: Mutex<HashSet<String>>,
    pub(crate) tray_host_item: Mutex<Option<CheckMenuItem<tauri::Wry>>>,
    pub(crate) is_quitting: AtomicBool,
    quota_expiry_in_flight: AtomicBool,
    viewer_counter: AtomicU64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct AppMeta {
    version: String,
    is_portable: bool,
    portable_exe: String,
    data_dir: String,
    platform: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ServiceStartResult {
    success: bool,
    status: String,
    mode: String,
    reason: String,
    hint: String,
    log_tail: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct StatusResponse {
    ok: bool,
    data: Option<TailscaleStatus>,
    error: Option<String>,
    host_healthy: bool,
    service_status: String,
    daemon_hint: String,
    serve_hint: String,
    self_urls: Vec<String>,
    quota: QuotaSnapshot,
    config: SyRemoteConfig,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct DevicesResponse {
    ok: bool,
    status: Option<TailscaleStatus>,
    devices: Vec<DeviceEntry>,
    unlock_active: bool,
    error: Option<String>,
    host_healthy: bool,
    service_status: String,
    daemon_hint: String,
    serve_hint: String,
    quota: QuotaSnapshot,
    self_urls: Vec<String>,
    config: SyRemoteConfig,
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct ConfigPatch {
    login_server: Option<String>,
    hostname: Option<String>,
    exit_node: Option<String>,
    advertise_exit_node: Option<bool>,
    auto_check_updates: Option<bool>,
    theme: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct OpenDeviceResult {
    opened: bool,
    url: String,
    label: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct InstallUpdateResult {
    started: bool,
    mode: String,
    message: String,
}

impl AppState {
    fn cli_path(&self) -> String {
        if self.paths.tailscale_cli.is_file() {
            self.paths.tailscale_cli.to_string_lossy().to_string()
        } else if cfg!(target_os = "windows") {
            "tailscale.exe".to_string()
        } else {
            "tailscale".to_string()
        }
    }

    async fn run_cli(&self, args: Vec<String>, timeout: Duration) -> Result<String, String> {
        let mut full_args = self.paths.cli_socket_args();
        full_args.extend(args);
        let cli = self.cli_path();

        let mut cmd = tokio::process::Command::new(&cli);
        cmd.args(&full_args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(target_os = "windows")]
        cmd.creation_flags(CREATE_NO_WINDOW);

        let output = tokio::time::timeout(timeout, cmd.output())
            .await
            .map_err(|_| {
                format!(
                    "tailscale command timed out: {}",
                    redact_args(&full_args).join(" ")
                )
            })?
            .map_err(|e| {
                format!(
                    "failed to run {}: {} ({})",
                    cli,
                    e,
                    redact_args(&full_args).join(" ")
                )
            })?;

        if output.status.success() {
            Ok(String::from_utf8_lossy(&output.stdout).to_string())
        } else {
            let stderr = redact_sensitive_text(String::from_utf8_lossy(&output.stderr).trim());
            Err(format!(
                "tailscale exited with {}: {}\n{}",
                output.status,
                redact_args(&full_args).join(" "),
                stderr
            ))
        }
    }

    /// Fetches `tailscale status --json` directly via the daemon LocalAPI pipe/socket
    /// to avoid spawning a subprocess on every poll, falling back to the CLI on error.
    async fn fetch_status_raw(&self, timeout: Duration) -> Result<String, String> {
        let sock = self.paths.socket_path();
        #[cfg(target_os = "macos")]
        if !mac_socket_ready(&sock) {
            return Err("本机网络服务尚未完成授权".into());
        }
        if let Ok(raw) = localapi::fetch_status_json(&sock, timeout).await {
            return Ok(raw);
        }
        self.run_cli(vec!["status".into(), "--json".into()], timeout)
            .await
    }

    fn start_host_attached(&self) -> crate::core::host::HostActionResult {
        let res = self.host.lock().unwrap().start();
        if let (Some(pid), Some(job)) = (res.pid, self.job_object.as_ref()) {
            let _ = job.assign_pid(pid);
        }
        res
    }

    fn is_daemon_running(&self) -> bool {
        let mut guard = self.daemon_child.lock().unwrap();
        if let Some(child) = guard.as_mut() {
            match child.try_wait() {
                Ok(None) => return true,
                Ok(Some(_)) | Err(_) => {
                    *guard = None;
                }
            }
        }
        false
    }

    async fn get_service_status(&self) -> String {
        if self.is_daemon_running() {
            return "RUNNING".to_string();
        }
        let sock = self.paths.socket_path();
        #[cfg(target_os = "macos")]
        if !mac_socket_ready(&sock) {
            return "STOPPED".to_string();
        }
        if localapi::fetch_status_json(&sock, Duration::from_secs(1))
            .await
            .is_ok()
        {
            return "RUNNING".to_string();
        }
        #[cfg(target_os = "macos")]
        {
            "STOPPED".to_string()
        }
        #[cfg(not(target_os = "windows"))]
        #[cfg(not(target_os = "macos"))]
        {
            "NOT_APPLICABLE".to_string()
        }
        #[cfg(target_os = "windows")]
        {
            Self::query_windows_service_status(crate::core::service::SERVICE_NAME).await
        }
    }

    #[cfg(target_os = "windows")]
    async fn query_windows_service_status(service_name: &str) -> String {
        let mut cmd = tokio::process::Command::new("sc.exe");
        let args = if service_name == crate::core::service::SERVICE_NAME {
            build_service_query_args()
        } else {
            vec!["query".to_string(), service_name.to_string()]
        };
        cmd.args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        cmd.creation_flags(CREATE_NO_WINDOW);

        match tokio::time::timeout(Duration::from_secs(10), cmd.output()).await {
            Ok(Ok(out)) => {
                let text = if !out.stdout.is_empty() {
                    String::from_utf8_lossy(&out.stdout).to_string()
                } else {
                    String::from_utf8_lossy(&out.stderr).to_string()
                };
                parse_service_status(&text)
            }
            _ => "UNKNOWN".to_string(),
        }
    }

    fn log_tail(&self, lines: usize) -> String {
        match fs::read_to_string(&self.paths.log_file) {
            Ok(content) => {
                let all: Vec<&str> = content.lines().collect();
                let start = all.len().saturating_sub(lines);
                all[start..].join("\n")
            }
            Err(_) => String::new(),
        }
    }

    #[cfg(target_os = "macos")]
    async fn start_daemon_macos(&self) -> ServiceStartResult {
        use std::os::unix::fs::PermissionsExt;
        let fail = |reason: &str, message: &str| {
            let hint = message.to_owned();
            *self.last_daemon_hint.lock().unwrap() = hint.clone();
            ServiceStartResult {
                success: false,
                status: "STOPPED".into(),
                mode: "macos-daemon".into(),
                reason: reason.into(),
                hint,
                log_tail: self.log_tail(20),
            }
        };
        for bin in [&self.paths.tailscaled, &self.paths.tailscale_cli] {
            if !fs::metadata(bin).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
            {
                return fail(
                    "invalid-bundle",
                    "内置网络组件缺失或不可执行，请重新安装完整的 macOS 应用。",
                );
            }
        }
        if fs::create_dir_all(&self.paths.state_dir).is_err() {
            return fail(
                "state-directory",
                "无法创建本机网络数据目录，请检查磁盘空间和目录权限。",
            );
        }
        let Ok(user) = tokio::process::Command::new("/usr/bin/id")
            .arg("-un")
            .output()
            .await
        else {
            return fail("operator", "无法确定当前 macOS 用户。");
        };
        let user_name = String::from_utf8_lossy(&user.stdout);
        let user_name = user_name.trim();
        if !user.status.success() || user_name.is_empty() {
            return fail("operator", "无法确定当前 macOS 用户。");
        }
        let script = mac_daemon_script(&self.paths, user_name);
        // Pass the shell program as data, including paths with spaces and quotes.
        let result = tokio::process::Command::new("/usr/bin/osascript")
            .args([
                "-e",
                "on run argv",
                "-e",
                "do shell script (item 1 of argv) with administrator privileges",
                "-e",
                "end run",
                &script,
            ])
            .stdin(Stdio::null())
            .output()
            .await;
        let Ok(out) = result else {
            return fail(
                "authorization-unavailable",
                "无法打开 macOS 管理员授权窗口。",
            );
        };
        if !out.status.success() {
            let err = String::from_utf8_lossy(&out.stderr);
            let (reason, message) = mac_start_failure(&err);
            return fail(reason, message);
        }
        let socket = self.paths.socket_path();
        for _ in 0..12 {
            if let Ok(raw) = localapi::fetch_status_json(&socket, Duration::from_secs(1)).await {
                if parse_status(&raw).is_ok() {
                    self.last_daemon_hint.lock().unwrap().clear();
                    return ServiceStartResult {
                        success: true,
                        status: "RUNNING".into(),
                        mode: "macos-daemon".into(),
                        reason: String::new(),
                        hint: String::new(),
                        log_tail: String::new(),
                    };
                }
            }
            tokio::time::sleep(Duration::from_millis(300)).await;
        }
        fail(
            "localapi-timeout",
            "内置网络服务已启动，但本机状态接口未响应。请检查 /var/log/syremote-tailscaled.log。",
        )
    }

    async fn start_daemon_directly(&self) -> ServiceStartResult {
        if self.is_daemon_running() {
            *self.last_daemon_hint.lock().unwrap() = String::new();
            return ServiceStartResult {
                success: true,
                status: "RUNNING".into(),
                mode: "portable-daemon".into(),
                reason: String::new(),
                hint: String::new(),
                log_tail: String::new(),
            };
        }

        if !self.paths.tailscaled.is_file() {
            let hint = "未找到内置 tailscaled，请使用完整安装包或先运行 npm run fetch-vendor"
                .to_string();
            *self.last_daemon_hint.lock().unwrap() = hint.clone();
            return ServiceStartResult {
                success: false,
                status: "STOPPED".into(),
                mode: "portable-daemon".into(),
                reason: "tailscaled-not-found".into(),
                hint,
                log_tail: String::new(),
            };
        }

        #[cfg(target_os = "macos")]
        {
            self.start_daemon_macos().await
        }

        #[cfg(not(target_os = "macos"))]
        {
            // If a previous SyRemote tailscaled is already answering on our isolated pipe, adopt it.
            let sock = self.paths.socket_path();
            if localapi::fetch_status_json(&sock, Duration::from_secs(1))
                .await
                .is_ok()
            {
                #[cfg(target_os = "windows")]
                {
                    let _ = self
                        .run_cli(
                            vec!["set".into(), "--unattended=true".into()],
                            Duration::from_secs(5),
                        )
                        .await;
                }
                *self.last_daemon_hint.lock().unwrap() = String::new();
                return ServiceStartResult {
                    success: true,
                    status: "RUNNING".into(),
                    mode: "portable-daemon".into(),
                    reason: String::new(),
                    hint: String::new(),
                    log_tail: String::new(),
                };
            }

            #[cfg(target_os = "windows")]
            {
                let official_ts = Self::query_windows_service_status("Tailscale").await;
                if official_ts == "RUNNING" || official_ts == "START_PENDING" {
                    let hint = "检测到系统正在运行官方 Tailscale 后台服务，会占用 Wintun 虚拟网卡。请先在管理员终端执行 net stop Tailscale 停止官方服务后再试。".to_string();
                    *self.last_daemon_hint.lock().unwrap() = hint.clone();
                    return ServiceStartResult {
                        success: false,
                        status: "STOPPED".into(),
                        mode: "portable-daemon".into(),
                        reason: "official-tailscale-running".into(),
                        hint,
                        log_tail: String::new(),
                    };
                }
            }

            let _ = fs::create_dir_all(&self.paths.state_dir);
            if let Some(parent) = self.paths.log_file.parent() {
                let _ = fs::create_dir_all(parent);
            }

            let log_stdout = OpenOptions::new()
                .create(true)
                .append(true)
                .open(&self.paths.log_file);
            let log_stderr = log_stdout.as_ref().ok().and_then(|f| f.try_clone().ok());

            let mut cmd = Command::new(&self.paths.tailscaled);
            cmd.args(self.paths.tailscaled_args()).stdin(Stdio::null());
            // Lock working directory to vendor/tailscale so Windows loads our bundled
            // wintun.dll 0.14.1 instead of any stale copy left in System32 (Issue #10023).
            if let Some(parent) = self.paths.tailscaled.parent() {
                cmd.current_dir(parent);
            }
            if let (Ok(out), Some(err)) = (log_stdout, log_stderr) {
                cmd.stdout(Stdio::from(out)).stderr(Stdio::from(err));
            } else {
                cmd.stdout(Stdio::null()).stderr(Stdio::null());
            }
            #[cfg(target_os = "windows")]
            cmd.creation_flags(CREATE_NO_WINDOW);

            match cmd.spawn() {
                Ok(child) => {
                    if let Some(job) = self.job_object.as_ref() {
                        let _ = job.assign_pid(child.id());
                    }
                    *self.daemon_child.lock().unwrap() = Some(child);
                }
                Err(err) => {
                    let hint = format!("无法启动内置 tailscaled: {err}");
                    *self.last_daemon_hint.lock().unwrap() = hint.clone();
                    return ServiceStartResult {
                        success: false,
                        status: "STOPPED".into(),
                        mode: "portable-daemon".into(),
                        reason: "spawn-failed".into(),
                        hint,
                        log_tail: self.log_tail(20),
                    };
                }
            }

            // Verify the daemon actually answers on the dedicated socket before reporting success.
            for _ in 0..20 {
                if !self.is_daemon_running() {
                    break;
                }
                if self.fetch_status_raw(Duration::from_secs(3)).await.is_ok() {
                    #[cfg(target_os = "windows")]
                    {
                        // Keep Windows tailscaled online after CLI calls exit (without official GUI).
                        let _ = self
                            .run_cli(
                                vec!["set".into(), "--unattended=true".into()],
                                Duration::from_secs(5),
                            )
                            .await;
                    }
                    *self.last_daemon_hint.lock().unwrap() = String::new();
                    return ServiceStartResult {
                        success: true,
                        status: "RUNNING".into(),
                        mode: "portable-daemon".into(),
                        reason: String::new(),
                        hint: String::new(),
                        log_tail: String::new(),
                    };
                }
                tokio::time::sleep(Duration::from_millis(500)).await;
            }

            let tail = self.log_tail(20);
            self.stop_daemon_child();
            let hint = if tail.contains("0x800700B7") || tail.contains("Error creating interface") {
                "Wintun 虚拟网卡创建冲突（0x800700B7）：请确认已停止官方 Tailscale 服务（管理员执行 net stop Tailscale）且没有残留 tailscaled 进程；日志见 SyRemoteData\\logs\\tailscaled.log".to_string()
            } else {
                "内置网络守护进程未能启动，请以管理员身份运行并检查日志 SyRemoteData\\logs\\tailscaled.log".to_string()
            };
            *self.last_daemon_hint.lock().unwrap() = hint.clone();
            ServiceStartResult {
                success: false,
                status: "STOPPED".into(),
                mode: "portable-daemon".into(),
                reason: "daemon-did-not-start".into(),
                hint,
                log_tail: tail,
            }
        }
    }

    /// Runs `tailscale --socket=<sock> down` synchronously (bounded to ~3s) so
    /// tailscaled cleanly restores system DNS (removing 100.100.100.100) and
    /// firewall rules before the daemon process is terminated.
    fn graceful_down_sync(&self) {
        if !self.paths.tailscale_cli.is_file() {
            return;
        }
        let mut full_args = self.paths.cli_socket_args();
        full_args.extend(build_down_args());

        let mut cmd = Command::new(&self.paths.tailscale_cli);
        cmd.args(&full_args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        #[cfg(target_os = "windows")]
        cmd.creation_flags(CREATE_NO_WINDOW);

        if let Ok(mut child) = cmd.spawn() {
            let deadline = std::time::Instant::now() + Duration::from_secs(3);
            while std::time::Instant::now() < deadline {
                if matches!(child.try_wait(), Ok(Some(_)) | Err(_)) {
                    return;
                }
                std::thread::sleep(Duration::from_millis(100));
            }
            let _ = child.kill();
            let _ = child.wait();
        }
    }

    fn stop_daemon_child(&self) {
        if let Some(mut child) = self.daemon_child.lock().unwrap().take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }

    async fn start_service(&self) -> ServiceStartResult {
        let _start = self.service_start.lock().await;
        let svc_status = self.get_service_status().await;
        if svc_status == "RUNNING" || svc_status == "START_PENDING" {
            *self.last_daemon_hint.lock().unwrap() = String::new();
            return ServiceStartResult {
                success: true,
                status: svc_status,
                mode: "service".into(),
                reason: String::new(),
                hint: String::new(),
                log_tail: String::new(),
            };
        }
        self.start_daemon_directly().await
    }

    async fn ensure_serve(&self) -> Result<(), String> {
        let (enabled, ports) = {
            let cfg = self.config.lock().unwrap();
            (cfg.host_enabled, cfg.serve_ports.clone())
        };
        if !enabled {
            *self.last_serve_hint.lock().unwrap() = String::new();
            return Ok(());
        }

        // Wait briefly for tailscaled to finish transitioning out of NoState/Starting on boot.
        let mut ready_status: Option<TailscaleStatus> = None;
        for _ in 0..30 {
            if let Ok(raw) = self.fetch_status_raw(Duration::from_secs(3)).await {
                if let Ok(parsed) = parse_status(&raw) {
                    if parsed.backend_state == "Running" {
                        ready_status = Some(parsed);
                        break;
                    }
                    if matches!(
                        parsed.backend_state.as_str(),
                        "NeedsLogin" | "Stopped" | "NeedsMachineAuth"
                    ) {
                        *self.last_serve_hint.lock().unwrap() = String::new();
                        return Err("网络尚未就绪，暂无法发布本机 HTTPS 转发".to_string());
                    }
                }
            }
            tokio::time::sleep(Duration::from_millis(500)).await;
        }

        let Some(parsed) = ready_status else {
            let msg = "等待网络就绪超时，暂无法发布本机 HTTPS 转发".to_string();
            *self.last_serve_hint.lock().unwrap() = msg.clone();
            return Err(msg);
        };

        if parsed.cert_domains.is_empty() {
            let msg = "控制面未下发 HTTPS 证书域名（CertDomains 为空），tailscale serve 无法启用远程被控 HTTPS 端口；请检查 Headscale 的 MagicDNS/TLS 配置并确认 ACL 放行 443/7443 端口".to_string();
            *self.last_serve_hint.lock().unwrap() = msg.clone();
            return Err(msg);
        }

        let mut any_ok = false;
        let mut last_err = String::new();
        for port in ports {
            if let Ok(args) = build_serve_args(port) {
                match self.run_cli(args, Duration::from_secs(20)).await {
                    Ok(_) => any_ok = true,
                    Err(err) => last_err = err,
                }
            }
        }

        if any_ok {
            *self.last_serve_hint.lock().unwrap() = String::new();
            Ok(())
        } else {
            let first_line = last_err
                .lines()
                .last()
                .unwrap_or(&last_err)
                .trim()
                .to_string();
            let msg = format!(
                "开启被控 HTTPS 转发（tailscale serve）失败：{first_line}（请检查 Headscale HTTPS/MagicDNS 与 ACL 配置）"
            );
            *self.last_serve_hint.lock().unwrap() = msg.clone();
            Err(msg)
        }
    }

    async fn stop_serve(&self) -> Result<(), String> {
        let ports = self.config.lock().unwrap().serve_ports.clone();
        let mut last_err = String::new();
        for port in ports {
            if let Ok(args) = build_serve_off_args(port) {
                if let Err(err) = self.run_cli(args, Duration::from_secs(10)).await {
                    last_err = err;
                }
            }
        }
        if last_err.is_empty() {
            *self.last_serve_hint.lock().unwrap() = String::new();
            Ok(())
        } else {
            let first_line = last_err
                .lines()
                .last()
                .unwrap_or(&last_err)
                .trim()
                .to_string();
            let msg = format!("停止 HTTPS 转发（tailscale serve off）失败：{first_line}");
            *self.last_serve_hint.lock().unwrap() = msg.clone();
            Err(msg)
        }
    }

    fn update_known_peer_hosts(&self, parsed: &TailscaleStatus) {
        let mut set = self.known_peer_hosts.lock().unwrap();
        set.clear();
        if let Some(me) = &parsed.self_node {
            if !me.dns_name.is_empty() {
                set.insert(me.dns_name.to_ascii_lowercase());
            }
        }
        for peer in &parsed.peers {
            if !peer.dns_name.is_empty() {
                set.insert(peer.dns_name.to_ascii_lowercase());
            }
        }
    }

    fn sync_tray_host_checked(&self, checked: bool) {
        if let Some(item) = self.tray_host_item.lock().unwrap().as_ref() {
            let _ = item.set_checked(checked);
        }
    }

    pub(crate) fn cleanup_on_quit(&self, app: &AppHandle) {
        close_all_viewer_windows(app);
        let _ = self.host.lock().unwrap().stop(false);
        // Restore OS DNS and firewall rules cleanly before terminating our managed daemon.
        let has_managed_daemon = self.is_daemon_running();
        if has_managed_daemon || cfg!(target_os = "macos") {
            self.graceful_down_sync();
            std::thread::sleep(Duration::from_millis(250));
        }
        self.stop_daemon_child();
    }

    async fn enforce_relay_quota_expiry(&self, app: &AppHandle) {
        let _host = self.host_change.lock().await;
        if self
            .account_session
            .lock()
            .unwrap()
            .snapshot()
            .1
            .as_ref()
            .is_some_and(|s| s.plan.eq_ignore_ascii_case("pro"))
        {
            return;
        }
        if !self.quota.lock().unwrap().snapshot().expired {
            return;
        }
        if self
            .quota_expiry_in_flight
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return;
        }

        close_all_viewer_windows(app);
        let serve_err = self.stop_serve().await.err();
        let host_stopped = self.host.lock().unwrap().stop(true);
        let logout_err = self
            .run_cli(build_logout_args(), Duration::from_secs(15))
            .await
            .err();
        if let Some(err) = serve_err {
            eprintln!("[syremote] quota expiry stop_serve failed: {err}");
        }
        if !host_stopped {
            eprintln!("[syremote] quota expiry host stop unconfirmed");
        }
        if let Some(err) = logout_err {
            eprintln!("[syremote] quota expiry logout failed: {err}");
        }

        let snapshot = self.quota.lock().unwrap().snapshot();
        let _ = app.emit("syremote:quota-expired", &snapshot);
        if let Some(win) = app.get_webview_window("main") {
            let _ = win.show();
            let _ = win.set_focus();
        }

        self.quota_expiry_in_flight.store(false, Ordering::SeqCst);
    }

    async fn get_status_internal(&self, app: &AppHandle) -> StatusResponse {
        match self.fetch_status_raw(Duration::from_secs(10)).await {
            Ok(out) => match parse_status(&out) {
                Ok(parsed) => {
                    self.update_known_peer_hosts(&parsed);
                    let quota_update = self.quota.lock().unwrap().ingest_status(&parsed);
                    if quota_update.should_enforce_expiry {
                        let app_clone = app.clone();
                        let state = app.state::<Arc<AppState>>().inner().clone();
                        tauri::async_runtime::spawn(async move {
                            state.enforce_relay_quota_expiry(&app_clone).await;
                        });
                    }
                    *self.last_daemon_hint.lock().unwrap() = String::new();
                    let host_healthy = host_health_check(Duration::from_millis(800)).await;
                    let service_status = self.get_service_status().await;
                    let serve_hint = self.last_serve_hint.lock().unwrap().clone();
                    let self_urls = parsed
                        .self_node
                        .as_ref()
                        .map(device_urls)
                        .unwrap_or_default();
                    let cfg = self.config.lock().unwrap().clone();
                    StatusResponse {
                        ok: true,
                        data: Some(parsed),
                        error: None,
                        host_healthy,
                        service_status,
                        daemon_hint: String::new(),
                        serve_hint,
                        self_urls,
                        quota: quota_update.snapshot,
                        config: cfg,
                    }
                }
                Err(err) => self.error_status(err.to_string()).await,
            },
            Err(err) => self.error_status(err).await,
        }
    }

    async fn error_status(&self, error: String) -> StatusResponse {
        let service_status = self.get_service_status().await;
        let daemon_hint = self.last_daemon_hint.lock().unwrap().clone();
        let serve_hint = self.last_serve_hint.lock().unwrap().clone();
        let quota = self.quota.lock().unwrap().snapshot();
        let cfg = self.config.lock().unwrap().clone();
        StatusResponse {
            ok: false,
            data: None,
            error: Some(error),
            host_healthy: false,
            service_status,
            daemon_hint,
            serve_hint,
            self_urls: Vec::new(),
            quota,
            config: cfg,
        }
    }

    pub(crate) async fn toggle_host_internal(
        &self,
        app: &AppHandle,
        enabled: bool,
    ) -> Result<StatusResponse, String> {
        let _guard = self.host_change.lock().await;
        self.set_host_locked(app, enabled).await
    }

    async fn set_host_locked(
        &self,
        app: &AppHandle,
        enabled: bool,
    ) -> Result<StatusResponse, String> {
        let updated = {
            let mut cfg = self.config.lock().unwrap().clone();
            cfg.host_enabled = enabled;
            cfg.save(&self.paths.config_file)
                .map_err(|e| format!("failed to save config: {e}"))?
        };
        *self.config.lock().unwrap() = updated;
        self.sync_tray_host_checked(enabled);

        if enabled {
            let host_res = self.start_host_attached();
            if !host_res.ok {
                let rollback = {
                    let mut cfg = self.config.lock().unwrap();
                    cfg.host_enabled = false;
                    cfg.save(&self.paths.config_file).ok()
                };
                if let Some(rb) = rollback {
                    *self.config.lock().unwrap() = rb;
                }
                self.sync_tray_host_checked(false);
                let _ = app.emit("syremote:trigger-refresh", ());
                let msg = if host_res.reason.trim().is_empty() {
                    "启动本机远控服务失败".to_string()
                } else {
                    host_res.reason
                };
                return Err(format!("开启本机访问失败：{msg}"));
            }
            if let Err(err) = self.ensure_serve().await {
                let _ = app.emit("syremote:trigger-refresh", ());
                return Err(format!("本机远控服务已启动，但发布转发失败：{err}"));
            }
        } else {
            let serve_err = self.stop_serve().await.err();
            let stop_ok = self.host.lock().unwrap().stop(true);
            if !stop_ok || serve_err.is_some() {
                // G04/B02: Always preserve the user's OFF intent so restart never auto-re-enables host.
                let _ = app.emit("syremote:trigger-refresh", ());
                let mut parts = Vec::new();
                if let Some(se) = serve_err {
                    parts.push(se);
                }
                if !stop_ok {
                    parts.push("远控进程停止未确认，请手动检查后台进程".to_string());
                }
                return Err(format!("已保存关闭意愿，但{}", parts.join("；")));
            }
        }

        let _ = app.emit("syremote:trigger-refresh", ());
        Ok(self.get_status_internal(app).await)
    }
}

fn close_all_viewer_windows(app: &AppHandle) {
    for (label, window) in app.webview_windows() {
        if label.starts_with("viewer-") {
            let _ = window.close();
        }
    }
}

#[tauri::command]
fn get_app_meta(state: State<'_, Arc<AppState>>, app: AppHandle) -> AppMeta {
    AppMeta {
        version: app.package_info().version.to_string(),
        is_portable: state.paths.is_portable,
        portable_exe: state
            .paths
            .portable_exe
            .as_ref()
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_default(),
        data_dir: state.paths.data_dir.to_string_lossy().to_string(),
        platform: std::env::consts::OS.to_string(),
    }
}

#[tauri::command]
fn get_config(state: State<'_, Arc<AppState>>) -> SyRemoteConfig {
    state.config.lock().unwrap().clone()
}

#[tauri::command]
fn save_config(
    state: State<'_, Arc<AppState>>,
    patch: ConfigPatch,
) -> Result<SyRemoteConfig, String> {
    let _host = state
        .host_change
        .try_lock()
        .map_err(|_| "正在更新本机访问，请稍后重试".to_string())?;
    let mut cfg = state.config.lock().unwrap();
    if let Some(v) = patch.login_server {
        cfg.login_server = v;
    }
    if let Some(v) = patch.hostname {
        cfg.hostname = v;
    }
    if let Some(v) = patch.exit_node {
        cfg.exit_node = v;
    }
    if let Some(v) = patch.advertise_exit_node {
        cfg.advertise_exit_node = v;
    }
    if let Some(v) = patch.auto_check_updates {
        cfg.auto_check_updates = v;
    }
    if let Some(v) = patch.theme {
        cfg.theme = v;
    }
    let saved = cfg
        .save(&state.paths.config_file)
        .map_err(|e| format!("failed to save config: {e}"))?;
    *cfg = saved.clone();
    Ok(saved)
}

#[tauri::command]
async fn get_status(state: State<'_, Arc<AppState>>, app: AppHandle) -> Result<StatusResponse, String> {
    Ok(state.get_status_internal(&app).await)
}

#[tauri::command]
fn get_quota(state: State<'_, Arc<AppState>>) -> QuotaSnapshot {
    state.quota.lock().unwrap().snapshot()
}

#[tauri::command]
async fn list_devices(
    state: State<'_, Arc<AppState>>,
    app: AppHandle,
) -> Result<DevicesResponse, String> {
    let res = state.get_status_internal(&app).await;
    if !res.ok {
        return Ok(DevicesResponse {
            ok: false,
            status: None,
            devices: Vec::new(),
            unlock_active: state.host.lock().unwrap().unlock_active(),
            error: res.error,
            host_healthy: false,
            service_status: res.service_status,
            daemon_hint: res.daemon_hint,
            serve_hint: res.serve_hint,
            quota: res.quota,
            self_urls: Vec::new(),
            config: res.config,
        });
    }

    let status = res.data.unwrap();
    let probe_futures = status.peers.iter().cloned().map(|peer| async move {
        let probe = if peer.online {
            probe_device(&peer, Duration::from_secs(4)).await
        } else {
            ProbeResult::default()
        };
        DeviceEntry { node: peer, probe }
    });
    let devices = join_all(probe_futures).await;

    Ok(DevicesResponse {
        ok: true,
        status: Some(status),
        devices,
        unlock_active: state.host.lock().unwrap().unlock_active(),
        error: None,
        host_healthy: res.host_healthy,
        service_status: res.service_status,
        daemon_hint: String::new(),
        serve_hint: res.serve_hint,
        quota: res.quota,
        self_urls: res.self_urls,
        config: res.config,
    })
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct AccountAuthActionResult {
    session: PublicAccountSession,
    enrolled: bool,
    enroll_error: Option<String>,
    status: Option<StatusResponse>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct AssistConnectActionResult {
    active_sessions: Option<usize>,
    url: String,
    grant_id: u64,
    expires_at: String,
    target: crate::core::account::AssistTargetInfo,
    config: SyRemoteConfig,
}

impl AppState {
    fn require_session(&self) -> Result<AccountSession, String> {
        self.account_session
            .lock()
            .unwrap()
            .snapshot()
            .1
            .ok_or_else(|| "请先登录 SyRemote 账号".to_string())
    }

    async fn local_self_identity(&self) -> Result<(u64, String), String> {
        let raw = self
            .fetch_status_raw(Duration::from_secs(5))
            .await
            .map_err(|_| "本机尚未连接网络，请先登录账号并完成入网".to_string())?;
        let status = parse_status(&raw).map_err(|e| e.to_string())?;
        let self_node = status
            .self_node
            .ok_or_else(|| "未检测到本机节点状态，请先完成入网".to_string())?;
        let node_id = self_node.id.trim().parse::<u64>().unwrap_or(0);
        let node_key = self_node.public_key.trim().to_string();
        if node_id == 0 && node_key.is_empty() {
            return Err("无法获取本机节点标识，请稍后刷新重试".to_string());
        }
        Ok((node_id, node_key))
    }

    async fn enroll_internal(
        &self,
        app: &AppHandle,
        opts: EnrollOptions,
    ) -> Result<StatusResponse, String> {
        let _host = self.host_change.lock().await;
        let merged = {
            let cfg = self.config.lock().unwrap();
            EnrollOptions {
                login_server: if opts.login_server.trim().is_empty() {
                    cfg.login_server.clone()
                } else {
                    opts.login_server.trim().to_string()
                },
                auth_key: opts.auth_key.trim().to_string(),
                hostname: if opts.hostname.trim().is_empty() {
                    cfg.hostname.clone()
                } else {
                    opts.hostname.trim().to_string()
                },
                exit_node: cfg.exit_node.clone(),
                advertise_exit_node: cfg.advertise_exit_node,
            }
        };

        let args = build_up_args(&merged).map_err(|e| e.to_string())?;
        let svc = self.start_service().await;
        if !svc.success {
            return Err(if !svc.hint.is_empty() {
                svc.hint
            } else {
                format!("网络守护进程未能启动: {}", svc.reason)
            });
        }

        self.run_cli(args, Duration::from_secs(60)).await?;
        self.quota.lock().unwrap().reset_for_new_enrollment("");

        let host_enabled = {
            let mut cfg = self.config.lock().unwrap();
            if !opts.login_server.trim().is_empty() {
                cfg.login_server = opts.login_server.trim().to_string();
            }
            if !opts.hostname.trim().is_empty() {
                cfg.hostname = opts.hostname.trim().to_string();
            }
            let saved = cfg
                .save(&self.paths.config_file)
                .map_err(|e| format!("failed to save config: {e}"))?;
            *cfg = saved;
            cfg.host_enabled
        };

        if host_enabled {
            let _ = self.start_host_attached();
            if let Err(err) = self.ensure_serve().await {
                eprintln!("[syremote] enroll ensure_serve warning: {err}");
            }
        }

        Ok(self.get_status_internal(app).await)
    }

    async fn open_device_internal(
        &self,
        #[cfg_attr(target_os = "windows", allow(unused_variables))] app: &AppHandle,
        raw_url: &str,
        #[cfg_attr(target_os = "windows", allow(unused_variables))] title: Option<&str>,
    ) -> Result<OpenDeviceResult, String> {
        let quota_snap = self.quota.lock().unwrap().snapshot();
        if quota_snap.expired {
            let limit_mb = (quota_snap.limit_bytes as f64) / (1024.0 * 1024.0);
            return Err(format!(
                "中转流量已达 {limit_mb:.0} MB 上限，本机已失效，请重新申请预授权 Key 入网"
            ));
        }

        let known = self.known_peer_hosts.lock().unwrap().clone();
        let validated = validate_viewer_url(raw_url, Some(&known)).map_err(|e| e.to_string())?;

        let seq = self.viewer_counter.fetch_add(1, Ordering::Relaxed) + 1;
        let label = format!("viewer-{seq}");

        #[cfg(target_os = "windows")]
        {
            open_windows_viewer_window(&validated)?;
        }

        #[cfg(not(target_os = "windows"))]
        {
            let allowed_origin = validated.origin();
            let win_title = format!(
                "SyRemote — {}",
                title
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or("Remote Desktop")
            );

            WebviewWindowBuilder::new(app, &label, WebviewUrl::External(validated.clone()))
                .title(win_title)
                .inner_size(1280.0, 800.0)
                .min_inner_size(800.0, 600.0)
                .center()
                .focused(true)
                .background_color(tauri::window::Color(9, 9, 11, 255))
                .disable_drag_drop_handler()
                .on_navigation(move |target_url| {
                    is_allowed_viewer_navigation(target_url, &allowed_origin)
                })
                .on_new_window(|_, _| NewWindowResponse::Deny)
                .build()
                .map_err(|e| format!("无法打开远程窗口: {e}"))?;
        }

        Ok(OpenDeviceResult {
            opened: true,
            url: validated.to_string(),
            label,
        })
    }

    fn persist_auth_session(
        &self,
        server_url: &str,
        auth: &account::AuthResponse,
    ) -> Result<AccountSession, String> {
        let sess = AccountSession {
            server_url: server_url.to_string(),
            token: auth.token.clone(),
            username: auth.account.username.clone(),
            display_name: auth.account.display_name.clone(),
            plan: auth.account.plan.clone(),
            is_admin: auth.account.is_admin,
            must_change_password: auth.account.must_change_password,
            headscale_user_id: auth.account.headscale_user_id,
        };
        self.account_session.lock().unwrap().commit(
            &self.paths.session_file,
            None,
            sess.clone(),
        )?;

        {
            let mut cfg = self.config.lock().unwrap();
            cfg.login_server = server_url.to_string();
            if let Ok(saved) = cfg.save(&self.paths.config_file) {
                *cfg = saved;
            }
        }

        Ok(sess)
    }

    fn record_recent_partner(&self, partner_id: &str, label: &str) -> SyRemoteConfig {
        let mut cfg = self.config.lock().unwrap();
        cfg.recent_partners.retain(|p| p.partner_id != partner_id);
        cfg.recent_partners.insert(
            0,
            RecentPartner {
                partner_id: partner_id.to_string(),
                label: label.trim().to_string(),
                last_used_at: chrono::Utc::now().to_rfc3339(),
            },
        );
        if let Ok(saved) = cfg.save(&self.paths.config_file) {
            *cfg = saved.clone();
            return saved;
        }
        cfg.clone()
    }
}

#[tauri::command]
async fn enroll(
    state: State<'_, Arc<AppState>>,
    app: AppHandle,
    opts: EnrollOptions,
) -> Result<StatusResponse, String> {
    state.enroll_internal(&app, opts).await
}

#[tauri::command]
async fn disconnect(
    state: State<'_, Arc<AppState>>,
    app: AppHandle,
) -> Result<StatusResponse, String> {
    let _host_change = state.host_change.lock().await;
    let serve_err = state.stop_serve().await.err();
    #[cfg(windows)]
    let unlock_result = state.switch_unlock(false);
    let down_err = state
        .run_cli(build_down_args(), Duration::from_secs(15))
        .await
        .err();
    if let Some(err) = down_err {
        return Err(match serve_err {
            Some(se) => format!("暂停网络失败：{err}；同时{se}"),
            None => err,
        });
    }
    #[cfg(windows)]
    unlock_result?;
    if let Some(se) = serve_err {
        return Err(format!("已暂停网络，但{se}"));
    }
    Ok(state.get_status_internal(&app).await)
}

#[tauri::command]
async fn logout(state: State<'_, Arc<AppState>>, app: AppHandle) -> Result<StatusResponse, String> {
    let _host_change = state.host_change.lock().await;
    close_all_viewer_windows(&app);
    let serve_err = state.stop_serve().await.err();
    let host_stopped = state.host.lock().unwrap().stop(false);
    let logout_err = state
        .run_cli(build_logout_args(), Duration::from_secs(15))
        .await
        .err();

    let mut errs = Vec::new();
    if let Some(se) = serve_err {
        errs.push(se);
    }
    if !host_stopped {
        errs.push("停止本机远控服务未确认".to_string());
    }
    if let Some(le) = logout_err {
        errs.push(format!("退出网络失败：{le}"));
    }
    if !errs.is_empty() {
        return Err(errs.join("；"));
    }
    Ok(state.get_status_internal(&app).await)
}

#[tauri::command]
async fn set_exit_node(
    state: State<'_, Arc<AppState>>,
    app: AppHandle,
    target: String,
    allow_lan: Option<bool>,
) -> Result<StatusResponse, String> {
    let trimmed = target.trim().to_string();
    if !trimmed.is_empty() {
        let args =
            build_set_exit_node_args(&trimmed, allow_lan.unwrap_or(true)).map_err(|e| e.to_string())?;
        state.run_cli(args, Duration::from_secs(15)).await?;
    } else {
        state
            .run_cli(build_clear_exit_node_args(), Duration::from_secs(15))
            .await?;
    }

    {
        let mut cfg = state.config.lock().unwrap();
        cfg.exit_node = trimmed;
        let saved = cfg
            .save(&state.paths.config_file)
            .map_err(|e| format!("failed to save config: {e}"))?;
        *cfg = saved;
    }

    Ok(state.get_status_internal(&app).await)
}

#[tauri::command]
async fn toggle_advertise_exit_node(
    state: State<'_, Arc<AppState>>,
    app: AppHandle,
    enabled: bool,
) -> Result<StatusResponse, String> {
    state
        .run_cli(
            build_advertise_exit_node_args(enabled),
            Duration::from_secs(15),
        )
        .await?;

    {
        let mut cfg = state.config.lock().unwrap();
        cfg.advertise_exit_node = enabled;
        let saved = cfg
            .save(&state.paths.config_file)
            .map_err(|e| format!("failed to save config: {e}"))?;
        *cfg = saved;
    }

    Ok(state.get_status_internal(&app).await)
}

#[cfg(windows)]
impl AppState {
    // Caller serializes against host, logout, quota and network changes.
    fn switch_unlock(&self, enabled: bool) -> Result<(), String> {
        let host_on = self.config.lock().unwrap().host_enabled;
        if enabled && (self.paths.is_portable || !host_on || self.is_quitting.load(Ordering::SeqCst)) {
            return Err("请先使用 Windows 安装版接入网络并开启本机访问".into());
        }
        let mut host = self.host.lock().unwrap();
        if enabled == host.unlock_active() {
            return Ok(());
        }
        let result = if enabled {
            host.enable_unlock()
        } else if host.stop(false) {
            Ok(())
        } else {
            Err("未确认锁屏服务停止，请重试".into())
        };
        let restore = host_on && !host.unlock_active() && !self.is_quitting.load(Ordering::SeqCst);
        drop(host);
        if restore {
            let normal = self.start_host_attached();
            if !normal.ok {
                return Err(format!("恢复普通远控失败：{}", normal.reason));
            }
        }
        result
    }
}

#[tauri::command]
async fn toggle_remote_unlock(
    window: tauri::WebviewWindow,
    state: State<'_, Arc<AppState>>,
    enabled: bool,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("仅允许本机主窗口操作".into());
    }
    #[cfg(windows)]
    {
        let _guard = state.host_change.lock().await;
        if enabled {
            let raw = state.fetch_status_raw(Duration::from_secs(3)).await?;
            if parse_status(&raw).map_err(|e| e.to_string())?.backend_state != "Running"
                || !host_health_check(Duration::from_millis(800)).await
            {
                return Err("请等待网络和普通远控服务就绪".into());
            }
        }
        let app = state.inner().clone();
        tauri::async_runtime::spawn_blocking(move || app.switch_unlock(enabled))
            .await
            .map_err(|e| e.to_string())?
    }
    #[cfg(not(windows))]
    {
        let _ = (state, enabled);
        Err("仅支持 Windows 安装版".into())
    }
}

#[tauri::command]
async fn toggle_host(
    state: State<'_, Arc<AppState>>,
    app: AppHandle,
    enabled: bool,
) -> Result<StatusResponse, String> {
    state.toggle_host_internal(&app, enabled).await
}

#[cfg(any(not(target_os = "windows"), test))]
fn is_allowed_viewer_navigation(target_url: &url::Url, allowed_origin: &url::Origin) -> bool {
    target_url.origin() == *allowed_origin || target_url.as_str() == "about:blank"
}

#[cfg(target_os = "windows")]
fn find_windows_app_mode_browser() -> Option<PathBuf> {
    let roots: Vec<PathBuf> = ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"]
        .into_iter()
        .filter_map(std::env::var_os)
        .map(PathBuf::from)
        .collect();

    let rel_candidates = [
        r"Google\Chrome\Application\chrome.exe",
        r"Microsoft\Edge\Application\msedge.exe",
        r"BraveSoftware\Brave-Browser\Application\brave.exe",
        r"Chromium\Application\chrome.exe",
        r"Vivaldi\Application\vivaldi.exe",
    ];

    for rel in rel_candidates {
        for root in &roots {
            let candidate = root.join(rel);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

#[cfg(target_os = "windows")]
fn open_windows_viewer_window(url: &url::Url) -> Result<(), String> {
    if let Some(browser) = find_windows_app_mode_browser() {
        let mut cmd = Command::new(&browser);
        cmd.arg(format!("--app={}", url.as_str()))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        cmd.spawn()
            .map_err(|e| format!("无法启动浏览器应用窗口 ({}): {e}", browser.display()))?;
        return Ok(());
    }

    Command::new("rundll32.exe")
        .args(["url.dll,FileProtocolHandler", url.as_str()])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("无法打开默认浏览器: {e}"))?;
    Ok(())
}

#[tauri::command]
async fn open_device(
    state: State<'_, Arc<AppState>>,
    app: AppHandle,
    raw_url: String,
    title: Option<String>,
) -> Result<OpenDeviceResult, String> {
    state
        .open_device_internal(&app, &raw_url, title.as_deref())
        .await
}

#[tauri::command]
async fn account_server_health(
    state: State<'_, Arc<AppState>>,
    server_url: String,
) -> Result<ServerHealth, String> {
    account::fetch_health(&state.http_client, &server_url).await
}

#[tauri::command]
async fn account_get_session(
    state: State<'_, Arc<AppState>>,
    refresh: Option<bool>,
) -> Result<PublicAccountSession, String> {
    let (revision, current) = state.account_session.lock().unwrap().snapshot();
    let Some(mut sess) = current else {
        return Ok(PublicAccountSession::default());
    };

    let mut public = PublicAccountSession::from(&sess);
    if refresh.unwrap_or(false) {
        if let Ok(info) = account::fetch_me(&state.http_client, &sess).await {
            sess.username = info.username.clone();
            sess.display_name = info.display_name.clone();
            sess.plan = info.plan.clone();
            sess.is_admin = info.is_admin;
            sess.must_change_password = info.must_change_password;
            sess.headscale_user_id = info.headscale_user_id;
            let mut store = state.account_session.lock().unwrap();
            if !store.commit(&state.paths.session_file, Some(revision), sess.clone())? {
                return Ok(store
                    .snapshot()
                    .1
                    .as_ref()
                    .map(PublicAccountSession::from)
                    .unwrap_or_default());
            }
            public = PublicAccountSession::from(&sess);
            public.devices_count = info.devices_count;
        }
    }
    Ok(public)
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
async fn account_register(
    state: State<'_, Arc<AppState>>,
    app: AppHandle,
    server_url: String,
    username: String,
    password: String,
    display_name: Option<String>,
    invite_code: Option<String>,
    auto_enroll: Option<bool>,
) -> Result<AccountAuthActionResult, String> {
    let _auth = state.auth_change.lock().await;
    let base = account::normalize_server_url(&server_url)?;
    let auth = account::register(
        &state.http_client,
        &base,
        &username,
        &password,
        display_name.as_deref().unwrap_or(""),
        invite_code.as_deref().unwrap_or(""),
    )
    .await?;

    let sess = state.persist_auth_session(&base, &auth)?;
    let mut public = PublicAccountSession::from(&sess);
    public.devices_count = auth.account.devices_count;

    let mut enrolled = false;
    let mut enroll_error = None;
    let mut status = None;

    if auto_enroll.unwrap_or(true) && !auth.account.must_change_password {
        match account::request_enroll_key(&state.http_client, &sess).await {
            Ok(ek) => {
                match state
                    .enroll_internal(
                        &app,
                        EnrollOptions {
                            login_server: ek.login_server,
                            auth_key: ek.auth_key,
                            hostname: String::new(),
                            exit_node: String::new(),
                            advertise_exit_node: false,
                        },
                    )
                    .await
                {
                    Ok(st) => {
                        enrolled = true;
                        status = Some(st);
                    }
                    Err(err) => {
                        enroll_error = Some(err);
                    }
                }
            }
            Err(err) => {
                enroll_error = Some(err);
            }
        }
    }

    Ok(AccountAuthActionResult {
        session: public,
        enrolled,
        enroll_error,
        status,
    })
}

#[tauri::command]
async fn account_login(
    state: State<'_, Arc<AppState>>,
    app: AppHandle,
    server_url: String,
    username: String,
    password: String,
    auto_enroll: Option<bool>,
) -> Result<AccountAuthActionResult, String> {
    let _auth = state.auth_change.lock().await;
    let base = account::normalize_server_url(&server_url)?;
    let auth = account::login(&state.http_client, &base, &username, &password).await?;
    let sess = state.persist_auth_session(&base, &auth)?;
    let mut public = PublicAccountSession::from(&sess);
    public.devices_count = auth.account.devices_count;

    let mut enrolled = false;
    let mut enroll_error = None;
    let mut status = None;

    if auto_enroll.unwrap_or(true) && !auth.account.must_change_password {
        let already_running = state
            .fetch_status_raw(Duration::from_secs(2))
            .await
            .ok()
            .and_then(|raw| parse_status(&raw).ok())
            .map(|st| st.backend_state == "Running" && st.self_node.is_some())
            .unwrap_or(false);

        let owns_current = if already_running {
            if let Ok((nid, nkey)) = state.local_self_identity().await {
                account::assist_get_self(&state.http_client, &sess, nid, &nkey)
                    .await
                    .is_ok()
            } else {
                false
            }
        } else {
            false
        };

        if owns_current {
            enrolled = true;
            status = Some(state.get_status_internal(&app).await);
        } else {
            match account::request_enroll_key(&state.http_client, &sess).await {
                Ok(ek) => {
                    match state
                        .enroll_internal(
                            &app,
                            EnrollOptions {
                                login_server: ek.login_server,
                                auth_key: ek.auth_key,
                                hostname: String::new(),
                                exit_node: String::new(),
                                advertise_exit_node: false,
                            },
                        )
                        .await
                    {
                        Ok(st) => {
                            enrolled = true;
                            status = Some(st);
                        }
                        Err(err) => {
                            enroll_error = Some(err);
                        }
                    }
                }
                Err(err) => {
                    enroll_error = Some(err);
                }
            }
        }
    }

    Ok(AccountAuthActionResult {
        session: public,
        enrolled,
        enroll_error,
        status,
    })
}

#[tauri::command]
async fn account_change_password(
    state: State<'_, Arc<AppState>>,
    app: AppHandle,
    current_password: String,
    new_password: String,
    auto_enroll: Option<bool>,
) -> Result<AccountAuthActionResult, String> {
    let _auth = state.auth_change.lock().await;
    let sess = state.require_session()?;
    let auth = account::change_password(
        &state.http_client,
        &sess,
        &current_password,
        &new_password,
    )
    .await?;
    let next_sess = state.persist_auth_session(&sess.server_url, &auth)?;
    let mut public = PublicAccountSession::from(&next_sess);
    public.devices_count = auth.account.devices_count;

    let mut enrolled = false;
    let mut enroll_error = None;
    let mut status = None;

    if auto_enroll.unwrap_or(true) {
        match account::request_enroll_key(&state.http_client, &next_sess).await {
            Ok(ek) => {
                match state
                    .enroll_internal(
                        &app,
                        EnrollOptions {
                            login_server: ek.login_server,
                            auth_key: ek.auth_key,
                            hostname: String::new(),
                            exit_node: String::new(),
                            advertise_exit_node: false,
                        },
                    )
                    .await
                {
                    Ok(st) => {
                        enrolled = true;
                        status = Some(st);
                    }
                    Err(err) => {
                        enroll_error = Some(err);
                    }
                }
            }
            Err(err) => {
                enroll_error = Some(err);
            }
        }
    }

    Ok(AccountAuthActionResult {
        session: public,
        enrolled,
        enroll_error,
        status,
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LogoutOutcome {
    local_cleared: bool,
    disk_error: Option<String>,
    cleanup_errors: Vec<String>,
}

#[tauri::command]
async fn account_logout(
    state: State<'_, Arc<AppState>>,
    app: AppHandle,
    disconnect_network: Option<bool>,
) -> Result<LogoutOutcome, String> {
    let _auth = state.auth_change.lock().await;
    let _host = state.host_change.lock().await;
    let disk_error = state
        .account_session
        .lock()
        .unwrap()
        .logout(&state.paths.session_file)
        .err();
    let mut cleanup_errs = Vec::new();
    if disconnect_network.unwrap_or(false) {
        close_all_viewer_windows(&app);
        if let Err(se) = state.stop_serve().await {
            cleanup_errs.push(se);
        }
        if !state.host.lock().unwrap().stop(false) {
            cleanup_errs.push("停止本机远控服务未确认".to_string());
        }
        if let Err(le) = state
            .run_cli(build_logout_args(), Duration::from_secs(15))
            .await
        {
            cleanup_errs.push(format!("退出网络失败：{le}"));
        }
    }

    Ok(LogoutOutcome {
        local_cleared: true,
        disk_error,
        cleanup_errors: cleanup_errs,
    })
}

#[tauri::command]
async fn account_auto_enroll(
    state: State<'_, Arc<AppState>>,
    app: AppHandle,
    hostname: Option<String>,
) -> Result<StatusResponse, String> {
    let _auth_change = state.auth_change.lock().await;
    let sess = state.require_session()?;
    #[cfg(target_os = "macos")]
    {
        // Never spend a short-lived enrollment key while waiting for admin consent.
        let service = state.start_service().await;
        if !service.success {
            return Err(service.hint);
        }
    }
    let ek = account::request_enroll_key(&state.http_client, &sess).await?;
    state
        .enroll_internal(
            &app,
            EnrollOptions {
                login_server: ek.login_server,
                auth_key: ek.auth_key,
                hostname: hostname.unwrap_or_default(),
                exit_node: String::new(),
                advertise_exit_node: false,
            },
        )
        .await
}

#[tauri::command]
async fn account_list_devices(
    state: State<'_, Arc<AppState>>,
) -> Result<Vec<AccountDeviceInfo>, String> {
    let sess = state.require_session()?;
    let devices = account::list_devices(&state.http_client, &sess).await?;
    if let Ok((id, key)) = state.local_self_identity().await {
        let same_server = state
            .config
            .lock()
            .unwrap()
            .login_server
            .trim_end_matches('/')
            == sess.server_url.trim_end_matches('/');
        if same_server && id > 0 && !key.is_empty() {
            if let Some(device) = devices
                .iter()
                .find(|d| d.id == id && d.node_key == key && !d.device_id.is_empty())
            {
                state.quota.lock().unwrap().set_authority(
                    &id.to_string(),
                    &device.quota_source,
                    device.relay_quota.clone(),
                );
            }
        }
    }
    Ok(devices)
}

#[tauri::command]
async fn account_rename_device(
    state: State<'_, Arc<AppState>>,
    binding: account::DeviceExpectation,
    node_id: u64,
    name: String,
) -> Result<AccountDeviceInfo, String> {
    let sess = state.require_session()?;
    account::rename_device(&state.http_client, &sess, &binding, node_id, &name).await
}

#[tauri::command]
async fn account_delete_device(
    state: State<'_, Arc<AppState>>,
    binding: account::DeviceExpectation,
    node_id: u64,
) -> Result<(), String> {
    let sess = state.require_session()?;
    account::delete_device(&state.http_client, &sess, &binding, node_id).await
}

#[tauri::command]
async fn assist_get_self(state: State<'_, Arc<AppState>>) -> Result<AssistSelfResponse, String> {
    let sess = state.require_session()?;
    let (node_id, node_key) = state.local_self_identity().await?;
    account::assist_get_self(&state.http_client, &sess, node_id, &node_key).await
}

#[tauri::command]
async fn assist_update_config(
    state: State<'_, Arc<AppState>>,
    app: AppHandle,
    assist_enabled: Option<bool>,
    refresh_code: Option<bool>,
    custom_code: Option<String>,
    close_host: Option<bool>,
) -> Result<AssistSelfResponse, String> {
    let _auth_change = state.auth_change.lock().await;
    // Prepare the local endpoint first. Never undo a remote write from
    // another client. Only undo a host that this operation turned on.
    let _guard = state.host_change.lock().await;
    let sess = state.require_session()?;
    let (node_id, node_key) = state.local_self_identity().await?;
    let enabling = assist_enabled == Some(true);
    let expected_revision = if enabling {
        let previous =
            account::assist_get_self(&state.http_client, &sess, node_id, &node_key).await?;
        if previous.revision == 0 {
            return Err("请先升级服务端，再开启远程协助".into());
        }
        Some(previous.revision)
    } else {
        None
    };
    let host_on = state.config.lock().unwrap().host_enabled;
    let result = async {
        if enabling {
            if !host_on {
                state.set_host_locked(&app, true).await?;
            } else {
                let host = state.start_host_attached();
                if !host.ok {
                    return Err(format!("本机远控服务启动失败：{}", host.reason));
                }
                state.ensure_serve().await?;
            }
        }
        if enabling {
            let mut ready = false;
            for _ in 0..12 {
                if host_health_check(Duration::from_millis(200)).await {
                    ready = true;
                    break;
                }
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
            if !ready {
                return Err("本机远控服务未通过就绪检查".to_string());
            }
        }
        account::assist_update_config(
            &state.http_client,
            &sess,
            node_id,
            &node_key,
            account::AssistUpdate {
                assist_enabled,
                refresh_code: refresh_code.unwrap_or(false),
                custom_code,
                expected_revision,
            },
        )
        .await
    }
    .await;
    let resp = match result {
        Ok(resp) => resp,
        Err(err) => {
            let rollback = enabling && !host_on && state.config.lock().unwrap().host_enabled;
            if rollback {
                if let Err(stop) = state.set_host_locked(&app, false).await {
                    return Err(format!("{err}。恢复本机访问状态失败：{stop}"));
                }
            }
            return Err(err);
        }
    };
    if assist_enabled == Some(false) && close_host == Some(true) && host_on {
        state.set_host_locked(&app, false).await?;
    }
    Ok(resp)
}

#[tauri::command]
async fn assist_connect(
    state: State<'_, Arc<AppState>>,
    partner_id: String,
    code: String,
) -> Result<AssistConnectActionResult, String> {
    let sess = state.require_session()?;
    let (helper_node_id, helper_node_key) = state.local_self_identity().await?;

    let conn: AssistConnectResponse = account::assist_connect(
        &state.http_client,
        &sess,
        helper_node_id,
        &helper_node_key,
        &partner_id,
        &code,
    )
    .await?;

    let target_label = if !conn.target.given_name.trim().is_empty() {
        conn.target.given_name.clone()
    } else if !conn.target.name.trim().is_empty() {
        conn.target.name.clone()
    } else {
        conn.target.partner_id.clone()
    };

    let updated_cfg = state.record_recent_partner(&conn.target.partner_id, &target_label);

    let target_dns = conn
        .target
        .dns_name
        .trim()
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if !target_dns.is_empty() {
        state
            .known_peer_hosts
            .lock()
            .unwrap()
            .insert(target_dns.clone());
    }

    let mut destination = None;

    for _ in 0..10 {
        if let Ok(raw) = state.fetch_status_raw(Duration::from_secs(2)).await {
            if let Ok(parsed) = parse_status(&raw) {
                state.update_known_peer_hosts(&parsed);
                if let Some(peer) = parsed.peers.iter().find(|p| {
                    p.id == conn.target.node_id.to_string()
                        || (!target_dns.is_empty()
                            && p.dns_name
                                .trim_end_matches('.')
                                .eq_ignore_ascii_case(&target_dns))
                }) {
                    let probe = probe_device(peer, Duration::from_secs(2)).await;
                    if probe.reachable {
                        if let Some(u) = probe.url {
                            destination =
                                Some((u, probe.sessions_known.then_some(probe.active_sessions)));
                            break;
                        }
                    }
                }
            }
        }
        tokio::time::sleep(Duration::from_millis(800)).await;
    }

    let (url, active_sessions) = destination.ok_or_else(|| {
        format!(
            "已获临时授权（#{}），但目标「{}」暂不可达，请稍后重试或在「远程协助」中结束授权",
            conn.grant_id, target_label
        )
    })?;

    // The UI must decide on occupied and unknown targets before opening a viewer.
    Ok(AssistConnectActionResult {
        active_sessions,
        url,
        grant_id: conn.grant_id,
        expires_at: conn.expires_at,
        target: conn.target,
        config: updated_cfg,
    })
}

#[tauri::command]
async fn assist_revoke_grant(state: State<'_, Arc<AppState>>, grant_id: u64) -> Result<(), String> {
    let sess = state.require_session()?;
    account::assist_revoke_grant(&state.http_client, &sess, grant_id).await
}

#[tauri::command]
fn assist_remove_recent(
    state: State<'_, Arc<AppState>>,
    partner_id: String,
) -> Result<SyRemoteConfig, String> {
    let digits: String = partner_id.chars().filter(|c| c.is_ascii_digit()).collect();
    let mut cfg = state.config.lock().unwrap();
    cfg.recent_partners.retain(|p| p.partner_id != digits);
    let saved = cfg
        .save(&state.paths.config_file)
        .map_err(|e| format!("保存记录失败: {e}"))?;
    *cfg = saved.clone();
    Ok(saved)
}

#[tauri::command]
fn assist_clear_recent(state: State<'_, Arc<AppState>>) -> Result<SyRemoteConfig, String> {
    let mut cfg = state.config.lock().unwrap();
    cfg.recent_partners.clear();
    let saved = cfg
        .save(&state.paths.config_file)
        .map_err(|e| format!("清空记录失败: {e}"))?;
    *cfg = saved.clone();
    Ok(saved)
}

#[tauri::command]
async fn start_service(state: State<'_, Arc<AppState>>) -> Result<ServiceStartResult, String> {
    Ok(state.start_service().await)
}

#[tauri::command]
fn parse_enroll(input: String) -> Option<ParsedEnroll> {
    parse_enroll_string(&input)
}

#[tauri::command]
async fn check_for_updates(
    state: State<'_, Arc<AppState>>,
    app: AppHandle,
) -> Result<UpdateCheckResult, String> {
    let current = app.package_info().version.to_string();

    match check_github_release(
        &state.http_client,
        &current,
        DEFAULT_RELEASES_API,
        state.paths.is_portable,
    )
    .await
    {
        Ok(res) => Ok(res),
        Err(crate::core::updater::UpdateError::NoRelease) => Ok(UpdateCheckResult {
            current_version: current.clone(),
            latest_version: current,
            update_available: false,
            release_url: "https://github.com/xiaoguan521/syremote/releases".into(),
            release_notes: String::new(),
            asset_name: None,
            download_url: None,
            checksums_url: None,
            mode: if state.paths.is_portable {
                "portable".into()
            } else {
                "installed".into()
            },
        }),
        Err(err) => Err(err.to_string()),
    }
}

#[tauri::command]
async fn install_update(
    state: State<'_, Arc<AppState>>,
    app: AppHandle,
) -> Result<InstallUpdateResult, String> {
    let current = app.package_info().version.to_string();
    let is_portable = state.paths.portable_exe.is_some();

    let check = check_github_release(
        &state.http_client,
        &current,
        DEFAULT_RELEASES_API,
        is_portable,
    )
    .await
    .map_err(|e| e.to_string())?;

    if !check.update_available {
        return Ok(InstallUpdateResult {
            started: false,
            mode: if is_portable { "portable" } else { "installed" }.into(),
            message: format!("当前已是最新版本 v{current}"),
        });
    }

    let updates_dir = state.paths.data_dir.join("updates");

    if let Some(target_portable_exe) = state.paths.portable_exe.clone() {
        let pending = download_verified_portable_update(&state.http_client, &check, &updates_dir)
            .await
            .map_err(|e| e.to_string())?;

        launch_windows_portable_swap(&pending, &target_portable_exe, std::process::id())
            .map_err(|e| e.to_string())?;

        state.is_quitting.store(true, Ordering::SeqCst);
        state.cleanup_on_quit(&app);
        let app_clone = app.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_millis(300)).await;
            app_clone.exit(0);
        });

        return Ok(InstallUpdateResult {
            started: true,
            mode: "portable".into(),
            message: format!("已校验 SHA-256，正在更新至 v{} 并重启...", check.latest_version),
        });
    }

    if check.mode == "installer" && cfg!(target_os = "windows") {
        let pending = download_verified_portable_update(&state.http_client, &check, &updates_dir)
            .await
            .map_err(|e| e.to_string())?;

        launch_windows_installer(&pending).map_err(|e| e.to_string())?;

        state.is_quitting.store(true, Ordering::SeqCst);
        state.cleanup_on_quit(&app);
        let app_clone = app.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_millis(300)).await;
            app_clone.exit(0);
        });

        return Ok(InstallUpdateResult {
            started: true,
            mode: "installer".into(),
            message: format!("已校验 SHA-256，正在启动 v{} 安装程序...", check.latest_version),
        });
    }

    if check.mode == "macos-app" && cfg!(target_os = "macos") {
        if let Some(target_app) = current_macos_app_bundle() {
            let writable = target_app
                .parent()
                .map(|p| std::fs::metadata(p).map(|m| !m.permissions().readonly()).unwrap_or(false))
                .unwrap_or(false);
            if writable {
                let pending =
                    download_verified_portable_update(&state.http_client, &check, &updates_dir)
                        .await
                        .map_err(|e| e.to_string())?;

                launch_macos_app_swap(&pending, &target_app, std::process::id())
                    .map_err(|e| e.to_string())?;

                state.is_quitting.store(true, Ordering::SeqCst);
                state.cleanup_on_quit(&app);
                let app_clone = app.clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(300)).await;
                    app_clone.exit(0);
                });

                return Ok(InstallUpdateResult {
                    started: true,
                    mode: "macos-app".into(),
                    message: format!("已校验 SHA-256，正在替换更新至 v{} 并重启...", check.latest_version),
                });
            }
        }
    }

    open_release_in_browser(&check.release_url).map_err(|e| e.to_string())?;
    Ok(InstallUpdateResult {
        started: true,
        mode: "browser".into(),
        message: format!(
            "已在浏览器打开 v{} 发布页，请下载对应安装包覆盖升级",
            check.latest_version
        ),
    })
}

fn spawn_background_tasks(app: AppHandle, state: Arc<AppState>) {
    // 1. Auto-start daemon + host if node has previously enrolled.
    {
        let state_boot = state.clone();
        tauri::async_runtime::spawn(async move {
            let _host = state_boot.host_change.lock().await;
            let (login_server, host_enabled) = {
                let cfg = state_boot.config.lock().unwrap();
                (cfg.login_server.clone(), cfg.host_enabled)
            };
            let expired = state_boot.quota.lock().unwrap().snapshot().expired;

            if state_boot.paths.has_existing_state(&login_server)
                || (cfg!(target_os = "macos") && state_boot.require_session().is_ok() && !expired)
            {
                let res = state_boot.start_service().await;
                if res.success && host_enabled && !expired {
                    let _ = state_boot.start_host_attached();
                    if let Err(err) = state_boot.ensure_serve().await {
                        eprintln!("[syremote] boot ensure_serve warning: {err}");
                    }
                }
            } else if state_boot.get_service_status().await == "RUNNING"
                && host_enabled
                && !expired
            {
                let _ = state_boot.start_host_attached();
            }
        });
    }

    // 2. Local fallback meter. A server-managed node is enforced only by DERP.
    // Uses direct LocalAPI over Named Pipe / Unix Socket (zero subprocess spawns).
    {
        let state_mon = state.clone();
        let app_mon = app.clone();
        tauri::async_runtime::spawn(async move {
            let mut ticker = tokio::time::interval(Duration::from_secs(3));
            loop {
                ticker.tick().await;
                if state_mon.is_quitting.load(Ordering::SeqCst) {
                    break;
                }
                if state_mon.quota_expiry_in_flight.load(Ordering::SeqCst) {
                    continue;
                }
                let login_server = state_mon.config.lock().unwrap().login_server.clone();
                if !state_mon.is_daemon_running()
                    && !state_mon.paths.has_existing_state(&login_server)
                {
                    continue;
                }
                if let Ok(out) = state_mon.fetch_status_raw(Duration::from_secs(8)).await {
                    if let Ok(parsed) = parse_status(&out) {
                        state_mon.update_known_peer_hosts(&parsed);
                        let update = state_mon.quota.lock().unwrap().ingest_status(&parsed);
                        if update.should_enforce_expiry {
                            state_mon.enforce_relay_quota_expiry(&app_mon).await;
                        }
                    }
                }
            }
        });
    }
}

fn crash_log_path() -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        if let Some(local) = std::env::var_os("LOCALAPPDATA") {
            return PathBuf::from(local).join("SyRemote").join("crash.log");
        }
    }
    #[cfg(target_os = "macos")]
    {
        if let Some(home) = std::env::var_os("HOME") {
            return PathBuf::from(home)
                .join("Library")
                .join("Logs")
                .join("SyRemote")
                .join("crash.log");
        }
    }
    std::env::temp_dir().join("syremote-crash.log")
}

fn append_crash_log(kind: &str, message: &str) -> PathBuf {
    let path = crash_log_path();
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let ts = chrono::Utc::now().to_rfc3339();
    if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(&path) {
        let _ = writeln!(f, "[{ts}] [{kind}] {message}");
    }
    path
}

#[cfg(target_os = "windows")]
fn show_fatal_error_dialog(title: &str, message: &str) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONERROR};

    let text_wide: Vec<u16> = message.encode_utf16().chain(std::iter::once(0)).collect();
    let title_wide: Vec<u16> = title.encode_utf16().chain(std::iter::once(0)).collect();
    unsafe {
        MessageBoxW(0, text_wide.as_ptr(), title_wide.as_ptr(), MB_ICONERROR);
    }
}

#[cfg(not(target_os = "windows"))]
fn show_fatal_error_dialog(title: &str, message: &str) {
    eprintln!("{title}: {message}");
}

fn install_crash_hook() {
    let prev = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let msg = info.to_string();
        let log_path = append_crash_log("PANIC", &msg);
        show_fatal_error_dialog(
            "SyRemote 启动异常",
            &format!(
                "SyRemote 遇到未预期错误：\n{msg}\n\n错误日志已保存至：\n{}",
                log_path.display()
            ),
        );
        prev(info);
    }));
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(windows)]
    core::unlock::run_helper_if_requested();
    install_crash_hook();

    let result = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.show();
                let _ = win.unminimize();
                let _ = win.set_focus();
            }
        }))
        .plugin(tauri_plugin_clipboard_manager::init())
        .setup(|app| {
            let fallback_data = app
                .path()
                .app_data_dir()
                .unwrap_or_else(|_| std::env::temp_dir().join("SyRemoteData"));
            let resource_dir = app.path().resource_dir().ok();
            let paths = AppPaths::resolve(resource_dir.as_deref(), &fallback_data);

            let cfg = SyRemoteConfig::load(&paths.config_file);
            let account_session = account::load_session(&paths.session_file);
            let quota = RelayQuotaTracker::new(
                Some(paths.quota_file.clone()),
                resolve_relay_limit_bytes(),
            );

            let host_env = core::host::host_environment(
                &paths.tailscale_cli,
                &paths.tailscaled,
                &paths.socket_path(),
            );
            let host = HostManager::new(
                paths.host_exe.clone(),
                host_env,
                Some(paths.host_log_file.clone()),
            );
            let http_client = reqwest::Client::builder()
                .timeout(Duration::from_secs(10))
                .build()
                .unwrap_or_else(|_| reqwest::Client::new());

            let state = Arc::new(AppState {
                paths,
                http_client,
                config: Mutex::new(cfg),
                account_session: Mutex::new(account::SessionStore::new(account_session)),
                auth_change: tokio::sync::Mutex::new(()),
                host_change: tokio::sync::Mutex::new(()),
                quota: Mutex::new(quota),
                host: Mutex::new(host),
                service_start: tokio::sync::Mutex::new(()),
                daemon_child: Mutex::new(None),
                job_object: WindowsJobObject::new(),
                last_daemon_hint: Mutex::new(String::new()),
                last_serve_hint: Mutex::new(String::new()),
                known_peer_hosts: Mutex::new(HashSet::new()),
                tray_host_item: Mutex::new(None),
                is_quitting: AtomicBool::new(false),
                quota_expiry_in_flight: AtomicBool::new(false),
                viewer_counter: AtomicU64::new(0),
            });

            app.manage(state.clone());
            if let Err(err) = tray::setup_tray(app.handle(), &state) {
                append_crash_log("TRAY_WARN", &err.to_string());
            }
            spawn_background_tasks(app.handle().clone(), state);
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == "main" {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    let state = window.app_handle().state::<Arc<AppState>>();
                    if !state.is_quitting.load(Ordering::SeqCst) {
                        api.prevent_close();
                        let _ = window.hide();
                    }
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_app_meta,
            get_config,
            save_config,
            get_status,
            get_quota,
            list_devices,
            enroll,
            disconnect,
            logout,
            set_exit_node,
            toggle_advertise_exit_node,
            toggle_host,
            toggle_remote_unlock,
            open_device,
            start_service,
            open_mac_privacy,
            parse_enroll,
            check_for_updates,
            install_update,
            account_server_health,
            account_get_session,
            account_register,
            account_login,
            account_change_password,
            account_logout,
            account_auto_enroll,
            account_list_devices,
            account_rename_device,
            account_delete_device,
            assist_get_self,
            assist_update_config,
            assist_connect,
            assist_revoke_grant,
            assist_remove_recent,
            assist_clear_recent,
        ])
        .run(tauri::generate_context!());

    if let Err(err) = result {
        let log_path = append_crash_log("STARTUP_ERROR", &err.to_string());
        show_fatal_error_dialog(
            "SyRemote 启动失败",
            &format!(
                "SyRemote 无法启动：\n{err}\n\n错误日志已保存至：\n{}",
                log_path.display()
            ),
        );
    }
}

// tailscaled exposes its socket before the privileged setup finishes.
// Only consume it after the operator has been set and access restricted.
#[cfg(target_os = "macos")]
fn mac_socket_ready(path: &str) -> bool {
    use std::os::unix::fs::{FileTypeExt, PermissionsExt};
    fs::symlink_metadata(path)
        .is_ok_and(|m| m.file_type().is_socket() && m.permissions().mode() & 0o777 == 0o600)
}

#[cfg(target_os = "macos")]
fn mac_daemon_script(paths: &AppPaths, user: &str) -> String {
    // A one-shot launchd job survives osascript exiting. No installation at
    // boot or automatic restarts. Only replace a job that has already exited.
    let job = serde_json::json!({
        "Label": "com.xiaoguan521.syremote.tailscaled",
        "ProgramArguments": std::iter::once(paths.tailscaled.to_string_lossy().into_owned())
            .chain(paths.tailscaled_args()).collect::<Vec<_>>(),
        "RunAtLoad": true,
        "StandardErrorPath": paths.log_file,
        "StandardOutPath": paths.log_file,
    });
    let body = include_str!("core/start_macos.sh");
    format!(
        "job={}\ncli={}\nsock={}\noperator={}\n{body}",
        shell_quote(&job.to_string()),
        shell_quote(&paths.tailscale_cli.to_string_lossy()),
        shell_quote(&paths.socket_path()),
        shell_quote(user)
    )
}

#[cfg(any(target_os = "macos", test))]
fn mac_start_failure(err: &str) -> (&'static str, &'static str) {
    if err.contains("(-128)") {
        (
            "authorization-cancelled",
            "管理员授权已取消。点击「重试启动」并允许创建 VPN 虚拟网卡。",
        )
    } else if err.contains("SY_OPERATOR") {
        (
            "operator",
            "网络服务已启动，但未能授权当前用户管理网络，请重试启动。",
        )
    } else if err.contains("SY_SOCKET") {
        (
            "socket",
            "内置网络服务未能建立通信，请检查 /var/log/syremote-tailscaled.log。",
        )
    } else if err.contains("SY_LAUNCH") {
        (
            "launchd",
            "macOS 未能加载内置网络服务，请从「应用程序」目录运行完整安装包。",
        )
    } else {
        (
            "authorization-failed",
            "macOS 授权或启动失败，请检查管理员权限后重试。",
        )
    }
}

#[tauri::command]
fn open_mac_privacy(state: State<'_, Arc<AppState>>, kind: String) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    if kind == "host" {
        let bundle = state
            .paths
            .host_exe
            .ancestors()
            .nth(3)
            .filter(|path| path.file_name().is_some_and(|n| n == "TailRemote.app"))
            .ok_or("找不到内置 TailRemote 应用")?;
        if !state.config.lock().unwrap().host_enabled || !state.host.lock().unwrap().is_running() {
            return Err("请先启动本机访问".into());
        }
        return std::process::Command::new("/usr/bin/open")
            .arg(bundle)
            .status()
            .ok()
            .filter(|s| s.success())
            .map(|_| ())
            .ok_or_else(|| "无法打开 TailRemote 权限窗口".to_string());
    }
    #[cfg(not(target_os = "macos"))]
    let _ = state;
    let pane = match kind.as_str() {
        "screen" => "Privacy_ScreenCapture",
        "control" => "Privacy_Accessibility",
        _ => return Err("未知权限".into()),
    };
    if !cfg!(target_os = "macos") {
        return Err("仅支持 macOS".into());
    }
    std::process::Command::new("/usr/bin/open")
        .arg(format!(
            "x-apple.systempreferences:com.apple.preference.security?{pane}"
        ))
        .status()
        .ok()
        .filter(|s| s.success())
        .map(|_| ())
        .ok_or_else(|| "请手动打开系统设置中的隐私与安全性".to_string())
}

#[cfg(any(target_os = "macos", test))]
fn shell_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\"'\"'"))
}

#[cfg(test)]
mod tests {
    use super::{is_allowed_viewer_navigation, shell_quote};
    use tauri::image::Image;
    use url::Url;

    #[test]
    fn viewer_navigation_allows_same_origin_and_about_blank() {
        let base = Url::parse("https://mac-mini.tail.201807.xyz:7443/").unwrap();
        let allowed = base.origin();

        assert!(is_allowed_viewer_navigation(
            &Url::parse("https://mac-mini.tail.201807.xyz:7443/session").unwrap(),
            &allowed
        ));
        assert!(is_allowed_viewer_navigation(
            &Url::parse("about:blank").unwrap(),
            &allowed
        ));
        assert!(!is_allowed_viewer_navigation(
            &Url::parse("https://mac-mini.tail.201807.xyz/").unwrap(),
            &allowed
        ));
        assert!(!is_allowed_viewer_navigation(
            &Url::parse("https://evil.example.com/").unwrap(),
            &allowed
        ));
    }

    #[test]
    #[cfg(target_os = "macos")]
    fn mac_launch_job_preserves_paths_and_has_no_persistent_restart() {
        let paths = super::AppPaths::from_roots(
            false,
            None,
            "/Applications/O'Neil Test.app/Contents/Resources/vendor".into(),
            "/Users/test/Library/Application Support/SyRemote".into(),
        );
        let script = super::mac_daemon_script(&paths, "test");
        let (vars, _) = script.split_once("set -eu").unwrap();
        let out = std::process::Command::new("/bin/sh")
            .args([
                "-c",
                &format!(r#"{vars}printf '%s' "$job" | /usr/bin/plutil -convert json -o - -"#),
            ])
            .output()
            .unwrap();
        assert!(out.status.success());
        let job: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
        assert_eq!(
            job["ProgramArguments"][0],
            paths.tailscaled.to_str().unwrap()
        );
        assert_eq!(job["ProgramArguments"][1], paths.tailscaled_args()[0]);
        assert_eq!(job["RunAtLoad"], true);
        assert!(job.get("KeepAlive").is_none());
    }

    #[test]
    fn mac_start_failures_preserve_recovery_action() {
        for (error, expected) in [
            ("User canceled. (-128)", "authorization-cancelled"),
            ("SY_OPERATOR", "operator"),
            ("SY_SOCKET", "socket"),
            ("SY_LAUNCH", "launchd"),
        ] {
            assert_eq!(super::mac_start_failure(error).0, expected);
        }
    }

    #[test]
    fn shell_quote_handles_spaces_and_single_quotes() {
        assert_eq!(
            shell_quote("/Applications/SyRemote.app"),
            "'/Applications/SyRemote.app'"
        );
        assert_eq!(
            shell_quote("/Users/o'neil/app dir"),
            "'/Users/o'\"'\"'neil/app dir'"
        );
    }

    #[test]
    fn embedded_tray_icon_decodes_cleanly() {
        let img = Image::from_bytes(include_bytes!("../icons/32x32.png"))
            .expect("32x32 tray PNG must decode");
        assert_eq!(img.width(), 32);
        assert_eq!(img.height(), 32);
    }

    #[test]
    fn tauri_conf_has_no_unconfigured_updater_plugin() {
        let raw = include_str!("../tauri.conf.json");
        let parsed: serde_json::Value =
            serde_json::from_str(raw).expect("tauri.conf.json must be valid JSON");
        if let Some(updater) = parsed.pointer("/plugins/updater") {
            let pubkey = updater
                .get("pubkey")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("");
            assert!(
                !pubkey.trim().is_empty(),
                "plugins.updater requires a non-empty pubkey or must be omitted"
            );
        }
    }
}
