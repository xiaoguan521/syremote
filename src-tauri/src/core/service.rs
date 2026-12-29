use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

pub const SERVICE_NAME: &str = "SyRemoteNet";
pub const SOCKET_PIPE: &str = r"\\.\pipe\ProtectedPrefix\Administrators\SyRemote\tailscaled";
pub const MACOS_SOCKET_PATH: &str = "/var/run/syremote-tailscaled.sock";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppPaths {
    pub is_portable: bool,
    pub portable_exe: Option<PathBuf>,
    pub vendor_dir: PathBuf,
    pub tailscaled: PathBuf,
    pub tailscale_cli: PathBuf,
    pub wintun: PathBuf,
    pub host_exe: PathBuf,
    pub data_dir: PathBuf,
    pub state_dir: PathBuf,
    pub config_file: PathBuf,
    pub session_file: PathBuf,
    pub quota_file: PathBuf,
    pub log_file: PathBuf,
    pub host_log_file: PathBuf,
}

impl AppPaths {
    pub fn resolve(resource_dir: Option<&Path>, fallback_app_data: &Path) -> Self {
        let exe_path = std::env::current_exe().ok();
        let exe_dir = exe_path.as_deref().and_then(Path::parent);

        let portable_dir_env = std::env::var_os("SYREMOTE_PORTABLE_DIR")
            .or_else(|| std::env::var_os("PORTABLE_EXECUTABLE_DIR"))
            .filter(|v| !v.is_empty())
            .map(PathBuf::from);

        let portable_exe = std::env::var_os("SYREMOTE_PORTABLE_EXE")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from);

        let vendor_dir = resolve_vendor_dir(exe_dir, resource_dir);

        let (is_portable, data_dir) = if let Some(pdir) = portable_dir_env {
            let candidate = pdir.join("SyRemoteData");
            if ensure_writable_dir(&candidate) {
                (true, candidate)
            } else {
                (true, fallback_local_data(fallback_app_data))
            }
        } else if is_portable_folder(exe_dir) {
            let candidate = exe_dir.unwrap().join("SyRemoteData");
            if ensure_writable_dir(&candidate) {
                (true, candidate)
            } else {
                (true, fallback_local_data(fallback_app_data))
            }
        } else {
            #[cfg(target_os = "windows")]
            {
                let program_data = std::env::var_os("ProgramData")
                    .map(PathBuf::from)
                    .unwrap_or_else(|| PathBuf::from(r"C:\ProgramData"));
                let candidate = program_data.join("SyRemote");
                if ensure_writable_dir(&candidate) {
                    (false, candidate)
                } else {
                    (false, fallback_local_data(fallback_app_data))
                }
            }
            #[cfg(not(target_os = "windows"))]
            {
                (false, fallback_app_data.to_path_buf())
            }
        };

        Self::from_roots(is_portable, portable_exe, vendor_dir, data_dir)
    }

    pub fn from_roots(
        is_portable: bool,
        portable_exe: Option<PathBuf>,
        vendor_dir: PathBuf,
        data_dir: PathBuf,
    ) -> Self {
        let ts_dir = vendor_dir.join("tailscale");
        let tr_dir = vendor_dir.join("tailremote");

        #[cfg(target_os = "windows")]
        let (tailscaled_name, cli_name, host_exe) = (
            "tailscaled.exe",
            "tailscale.exe",
            tr_dir.join("TailRemote.exe"),
        );

        #[cfg(target_os = "macos")]
        let (tailscaled_name, cli_name, host_exe) = {
            let app_bin = tr_dir
                .join("TailRemote.app")
                .join("Contents")
                .join("MacOS")
                .join("TailRemote");
            let flat_bin = tr_dir.join("TailRemote");
            let resolved_host = if app_bin.is_file() {
                app_bin
            } else if flat_bin.is_file() {
                flat_bin
            } else {
                app_bin
            };
            ("tailscaled", "tailscale", resolved_host)
        };

        #[cfg(not(any(target_os = "windows", target_os = "macos")))]
        let (tailscaled_name, cli_name, host_exe) = (
            "tailscaled",
            "tailscale",
            tr_dir.join("tailremote"),
        );

        Self {
            is_portable,
            portable_exe,
            tailscaled: ts_dir.join(tailscaled_name),
            tailscale_cli: ts_dir.join(cli_name),
            wintun: ts_dir.join("wintun.dll"),
            host_exe,
            vendor_dir,
            state_dir: data_dir.join("state"),
            config_file: data_dir.join("config.json"),
            session_file: data_dir.join("account-session.json"),
            quota_file: data_dir.join("quota.json"),
            #[cfg(target_os = "macos")]
            log_file: PathBuf::from("/var/log/syremote-tailscaled.log"),
            #[cfg(not(target_os = "macos"))]
            log_file: data_dir.join("logs").join("tailscaled.log"),
            host_log_file: data_dir.join("logs").join("tailremote.log"),
            data_dir,
        }
    }

    pub fn socket_path(&self) -> String {
        #[cfg(target_os = "windows")]
        {
            SOCKET_PIPE.to_string()
        }
        #[cfg(target_os = "macos")]
        {
            // macOS Unix socket paths have a 104-byte sun_path limit; keep it short and fixed.
            MACOS_SOCKET_PATH.to_string()
        }
        #[cfg(not(any(target_os = "windows", target_os = "macos")))]
        {
            self.state_dir
                .join("tailscaled.sock")
                .to_string_lossy()
                .to_string()
        }
    }

    pub fn cli_socket_args(&self) -> Vec<String> {
        vec![format!("--socket={}", self.socket_path())]
    }

    pub fn tailscaled_args(&self) -> Vec<String> {
        let state_file = self.state_dir.join("tailscaled.state");
        #[cfg(target_os = "macos")]
        let tun_arg = "--tun=utun".to_string();
        #[cfg(target_os = "windows")]
        let tun_arg = "--tun=Tailscale".to_string();
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        let tun_arg = "--tun=SyRemote".to_string();

        vec![
            format!("--state={}", state_file.to_string_lossy()),
            format!("--statedir={}", self.state_dir.to_string_lossy()),
            format!("--socket={}", self.socket_path()),
            tun_arg,
            "--no-logs-no-support".to_string(),
        ]
    }

    pub fn has_existing_state(&self, configured_login_server: &str) -> bool {
        let state_file = self.state_dir.join("tailscaled.state");
        if let Ok(meta) = fs::metadata(&state_file) {
            if meta.len() > 0 {
                return true;
            }
        }
        !configured_login_server.trim().is_empty()
    }
}

fn resolve_vendor_dir(exe_dir: Option<&Path>, resource_dir: Option<&Path>) -> PathBuf {
    let mut candidates = Vec::new();
    if let Some(dir) = exe_dir {
        candidates.push(dir.join("vendor"));
    }
    if let Some(res) = resource_dir {
        candidates.push(res.join("vendor"));
        candidates.push(res.join("_up_").join("vendor"));
    }
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join("vendor"));
        if let Some(parent) = cwd.parent() {
            candidates.push(parent.join("vendor"));
        }
    }
    for candidate in &candidates {
        if candidate.is_dir() {
            return candidate.clone();
        }
    }
    candidates
        .into_iter()
        .next()
        .unwrap_or_else(|| PathBuf::from("vendor"))
}

fn is_portable_folder(exe_dir: Option<&Path>) -> bool {
    let Some(dir) = exe_dir else {
        return false;
    };
    let has_marker = dir.join("SyRemote.portable").exists();
    #[cfg(target_os = "windows")]
    {
        if has_marker {
            return true;
        }
        let lower = dir.to_string_lossy().to_ascii_lowercase();
        let in_program_files = lower.contains(r"\program files");
        !in_program_files && dir.join("vendor").is_dir()
    }
    #[cfg(not(target_os = "windows"))]
    {
        has_marker
    }
}

fn fallback_local_data(fallback_app_data: &Path) -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        std::env::var_os("LOCALAPPDATA")
            .map(|p| PathBuf::from(p).join("SyRemoteData"))
            .unwrap_or_else(|| fallback_app_data.to_path_buf())
    }
    #[cfg(not(target_os = "windows"))]
    {
        fallback_app_data.to_path_buf()
    }
}

fn ensure_writable_dir(dir: &Path) -> bool {
    if fs::create_dir_all(dir).is_err() {
        return false;
    }
    let probe = dir.join(".syremote_write_probe");
    if fs::write(&probe, b"ok").is_ok() {
        let _ = fs::remove_file(&probe);
        true
    } else {
        false
    }
}

pub fn build_service_query_args() -> Vec<String> {
    vec!["query".to_string(), SERVICE_NAME.to_string()]
}

pub fn parse_service_status(output: &str) -> String {
    if output.trim().is_empty() {
        return "UNKNOWN".to_string();
    }
    let upper = output.to_ascii_uppercase();
    if upper.contains("FAILED 1060") || upper.contains("DOES NOT EXIST") {
        return "NOT_INSTALLED".to_string();
    }
    for line in output.lines() {
        let trimmed = line.trim();
        if trimmed.to_ascii_uppercase().starts_with("STATE") {
            if let Some(after_colon) = trimmed.split(':').nth(1) {
                let parts: Vec<&str> = after_colon.split_whitespace().collect();
                if parts.len() >= 2 {
                    return parts[1].to_ascii_uppercase();
                }
            }
        }
    }
    "UNKNOWN".to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_windows_sc_query_output() {
        let running = "SERVICE_NAME: SyRemoteNet\n        TYPE : 10 WIN32_OWN_PROCESS\n        STATE : 4 RUNNING\n";
        assert_eq!(parse_service_status(running), "RUNNING");

        let stopped = "        STATE              : 1  STOPPED \n";
        assert_eq!(parse_service_status(stopped), "STOPPED");

        let missing = "[SC] EnumQueryServicesStatus:OpenService FAILED 1060:\nThe specified service does not exist as an installed service.";
        assert_eq!(parse_service_status(missing), "NOT_INSTALLED");
    }

    #[test]
    fn builds_expected_tailscaled_args() {
        let paths = AppPaths::from_roots(
            true,
            None,
            PathBuf::from("/app/vendor"),
            PathBuf::from("/app/SyRemoteData"),
        );
        let args = paths.tailscaled_args();
        assert_eq!(args.len(), 5);
        assert!(args[0].starts_with("--state="));
        assert!(args[0].ends_with("tailscaled.state"));
        assert!(args[1].starts_with("--statedir="));
        assert!(args[2].starts_with("--socket="));
        #[cfg(target_os = "macos")]
        assert_eq!(args[3], "--tun=utun");
        #[cfg(target_os = "windows")]
        assert_eq!(args[3], "--tun=Tailscale");
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        assert_eq!(args[3], "--tun=SyRemote");
        assert_eq!(args[4], "--no-logs-no-support");
    }

    #[test]
    fn windows_socket_pipe_uses_protected_administrators_prefix() {
        assert!(
            SOCKET_PIPE
                .to_ascii_lowercase()
                .starts_with(r"\\.\pipe\protectedprefix\administrators\"),
            "Tailscale v1.106.6 requires Windows sockets under ProtectedPrefix\\Administrators"
        );
    }
}
