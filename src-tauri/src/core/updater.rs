use futures_util::StreamExt;
use semver::Version;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::Duration;
use thiserror::Error;
use tokio::io::AsyncWriteExt;

pub const DEFAULT_RELEASES_API: &str =
    "https://api.github.com/repos/xiaoguan521/syremote/releases/latest";

#[derive(Debug, Error)]
pub enum UpdateError {
    #[error("network error while checking updates: {0}")]
    Network(String),
    #[error("no published release found yet")]
    NoRelease,
    #[error("portable update requires a verified SHA256SUMS.txt entry for {0}")]
    MissingChecksum(String),
    #[error("SHA-256 verification failed: expected {expected}, got {actual}")]
    ChecksumMismatch { expected: String, actual: String },
    #[error("portable update is only supported when running from the portable exe")]
    NotPortable,
    #[error("IO error: {0}")]
    Io(String),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckResult {
    pub current_version: String,
    pub latest_version: String,
    pub update_available: bool,
    pub release_url: String,
    pub release_notes: String,
    pub asset_name: Option<String>,
    pub download_url: Option<String>,
    pub checksums_url: Option<String>,
    pub mode: String,
}

#[derive(Debug, Deserialize)]
struct GitHubRelease {
    tag_name: String,
    html_url: String,
    #[serde(default)]
    body: String,
    #[serde(default)]
    assets: Vec<GitHubAsset>,
}

#[derive(Debug, Deserialize)]
struct GitHubAsset {
    name: String,
    browser_download_url: String,
}

pub fn parse_semver_loose(raw: &str) -> Option<Version> {
    let cleaned = raw.trim().trim_start_matches(['v', 'V']);
    Version::parse(cleaned).ok()
}

pub fn is_newer_version(current: &str, latest: &str) -> bool {
    match (parse_semver_loose(current), parse_semver_loose(latest)) {
        (Some(cur), Some(lat)) => lat > cur,
        _ => false,
    }
}

/// Parses standard `SHA256SUMS.txt` lines (`<64-hex>  <filename>`).
pub fn parse_sha256sums(content: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for line in content.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let mut parts = trimmed.split_whitespace();
        if let (Some(hash), Some(name)) = (parts.next(), parts.next()) {
            let clean_name = name.trim_start_matches('*');
            if hash.len() == 64 && hash.chars().all(|c| c.is_ascii_hexdigit()) {
                map.insert(clean_name.to_string(), hash.to_ascii_lowercase());
            }
        }
    }
    map
}

pub async fn check_github_release(
    client: &reqwest::Client,
    current_version: &str,
    api_url: &str,
    is_portable: bool,
) -> Result<UpdateCheckResult, UpdateError> {
    let resp = client
        .get(api_url)
        .header("User-Agent", format!("SyRemote/{current_version}"))
        .header("Accept", "application/vnd.github+json")
        .timeout(Duration::from_secs(12))
        .send()
        .await
        .map_err(|e| UpdateError::Network(e.to_string()))?;

    if resp.status().as_u16() == 404 {
        return Err(UpdateError::NoRelease);
    }
    if !resp.status().is_success() {
        return Err(UpdateError::Network(format!("HTTP {}", resp.status())));
    }

    let release: GitHubRelease = resp
        .json()
        .await
        .map_err(|e| UpdateError::Network(e.to_string()))?;

    let latest_version = release.tag_name.trim_start_matches(['v', 'V']).to_string();
    let update_available = is_newer_version(current_version, &latest_version);

    let expected_sums_name = if cfg!(target_os = "macos") {
        "SHA256SUMS-macos.txt"
    } else {
        "SHA256SUMS.txt"
    };
    let checksums_url = release
        .assets
        .iter()
        .find(|a| a.name.eq_ignore_ascii_case(expected_sums_name))
        .or_else(|| {
            release
                .assets
                .iter()
                .find(|a| a.name.eq_ignore_ascii_case("SHA256SUMS.txt"))
        })
        .map(|a| a.browser_download_url.clone());

    let preferred_asset = if cfg!(target_os = "macos") {
        release
            .assets
            .iter()
            .find(|a| a.name.to_ascii_lowercase().ends_with("-macos-arm64.app.zip"))
            .or_else(|| {
                release
                    .assets
                    .iter()
                    .find(|a| a.name.to_ascii_lowercase().ends_with("-macos-arm64.dmg"))
            })
    } else if is_portable {
        release.assets.iter().find(|a| {
            let lower = a.name.to_ascii_lowercase();
            lower.ends_with("-portable.exe") || (lower.contains("portable") && lower.ends_with(".exe"))
        })
    } else {
        release.assets.iter().find(|a| {
            let lower = a.name.to_ascii_lowercase();
            lower.ends_with("-setup.exe") || lower.ends_with(".exe")
        })
    };

    let mode = match preferred_asset {
        Some(asset) if cfg!(target_os = "macos") => {
            if asset.name.to_ascii_lowercase().ends_with(".app.zip")
                && current_macos_app_bundle().is_some()
            {
                "macos-app"
            } else {
                "browser"
            }
        }
        Some(_) if is_portable => "portable",
        Some(asset) if cfg!(target_os = "windows")
            && asset.name.to_ascii_lowercase().ends_with(".exe") =>
        {
            "installer"
        }
        _ => "browser",
    };

    Ok(UpdateCheckResult {
        current_version: current_version.to_string(),
        latest_version,
        update_available,
        release_url: release.html_url,
        release_notes: release.body,
        asset_name: preferred_asset.map(|a| a.name.clone()),
        download_url: preferred_asset.map(|a| a.browser_download_url.clone()),
        checksums_url,
        mode: mode.into(),
    })
}

/// Validates that a release URL points strictly to this repository's GitHub Releases over HTTPS.
pub fn validate_release_url(raw: &str) -> Result<String, UpdateError> {
    let trimmed = raw.trim();
    let parsed = url::Url::parse(trimmed)
        .map_err(|_| UpdateError::Io("invalid release URL".into()))?;
    if parsed.scheme() != "https"
        || parsed.host_str() != Some("github.com")
        || !parsed.path().starts_with("/xiaoguan521/syremote/releases")
    {
        return Err(UpdateError::Io("release URL host or path not allowed".into()));
    }
    Ok(parsed.to_string())
}

/// Opens the verified GitHub Release page in the system browser without shell interpolation.
pub fn open_release_in_browser(raw_url: &str) -> Result<(), UpdateError> {
    let safe_url = validate_release_url(raw_url)?;
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&safe_url)
            .spawn()
            .map_err(|e| UpdateError::Io(e.to_string()))?;
    }
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("rundll32.exe")
            .args(["url.dll,FileProtocolHandler", &safe_url])
            .spawn()
            .map_err(|e| UpdateError::Io(e.to_string()))?;
    }
    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    {
        std::process::Command::new("xdg-open")
            .arg(&safe_url)
            .spawn()
            .map_err(|e| UpdateError::Io(e.to_string()))?;
    }
    Ok(())
}

/// Downloads a portable release executable and verifies its SHA-256 against `SHA256SUMS.txt`.
pub async fn download_verified_portable_update(
    client: &reqwest::Client,
    check: &UpdateCheckResult,
    updates_dir: &Path,
) -> Result<PathBuf, UpdateError> {
    let asset_name = check
        .asset_name
        .as_deref()
        .ok_or(UpdateError::NoRelease)?;
    let download_url = check
        .download_url
        .as_deref()
        .ok_or(UpdateError::NoRelease)?;
    let checksums_url = check
        .checksums_url
        .as_deref()
        .ok_or_else(|| UpdateError::MissingChecksum(asset_name.to_string()))?;

    let sums_text = client
        .get(checksums_url)
        .header("User-Agent", format!("SyRemote/{}", check.current_version))
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .map_err(|e| UpdateError::Network(e.to_string()))?
        .error_for_status()
        .map_err(|e| UpdateError::Network(e.to_string()))?
        .text()
        .await
        .map_err(|e| UpdateError::Network(e.to_string()))?;

    let sums = parse_sha256sums(&sums_text);
    let expected = sums
        .get(asset_name)
        .cloned()
        .ok_or_else(|| UpdateError::MissingChecksum(asset_name.to_string()))?;

    tokio::fs::create_dir_all(updates_dir)
        .await
        .map_err(|e| UpdateError::Io(e.to_string()))?;

    let dest = updates_dir.join(format!("pending-{asset_name}"));
    let mut file = tokio::fs::File::create(&dest)
        .await
        .map_err(|e| UpdateError::Io(e.to_string()))?;

    let resp = client
        .get(download_url)
        .header("User-Agent", format!("SyRemote/{}", check.current_version))
        .timeout(Duration::from_secs(300))
        .send()
        .await
        .map_err(|e| UpdateError::Network(e.to_string()))?
        .error_for_status()
        .map_err(|e| UpdateError::Network(e.to_string()))?;

    let mut hasher = Sha256::new();
    let mut stream = resp.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let bytes = chunk.map_err(|e| UpdateError::Network(e.to_string()))?;
        hasher.update(&bytes);
        file.write_all(&bytes)
            .await
            .map_err(|e| UpdateError::Io(e.to_string()))?;
    }
    file.flush()
        .await
        .map_err(|e| UpdateError::Io(e.to_string()))?;
    drop(file);

    let actual = format!("{:x}", hasher.finalize());
    if actual != expected {
        let _ = tokio::fs::remove_file(&dest).await;
        return Err(UpdateError::ChecksumMismatch { expected, actual });
    }

    Ok(dest)
}

/// Schedules an atomic portable exe swap on Windows after the current process exits.
#[cfg(target_os = "windows")]
pub fn launch_windows_portable_swap(
    pending_exe: &Path,
    target_portable_exe: &Path,
    current_pid: u32,
) -> Result<(), UpdateError> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    let script_path = pending_exe.with_extension("update.cmd");
    let script = format!(
        "@echo off\r\n\
         setlocal\r\n\
         :wait\r\n\
         tasklist /FI \"PID eq {pid}\" 2>NUL | find \"{pid}\" >NUL\r\n\
         if not errorlevel 1 (\r\n\
           timeout /t 1 /nobreak >NUL\r\n\
           goto wait\r\n\
         )\r\n\
         move /Y \"{src}\" \"{dst}\" >NUL\r\n\
         start \"\" \"{dst}\"\r\n\
         del \"%~f0\" >NUL 2>&1\r\n",
        pid = current_pid,
        src = pending_exe.display(),
        dst = target_portable_exe.display(),
    );
    std::fs::write(&script_path, script).map_err(|e| UpdateError::Io(e.to_string()))?;

    std::process::Command::new("cmd.exe")
        .args(["/C", &script_path.to_string_lossy()])
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .map_err(|e| UpdateError::Io(e.to_string()))?;
    Ok(())
}

#[cfg(not(target_os = "windows"))]
pub fn launch_windows_portable_swap(
    _pending_exe: &Path,
    _target_portable_exe: &Path,
    _current_pid: u32,
) -> Result<(), UpdateError> {
    Err(UpdateError::NotPortable)
}

/// Launches a downloaded Windows NSIS installer executable.
#[cfg(target_os = "windows")]
pub fn launch_windows_installer(installer_exe: &Path) -> Result<(), UpdateError> {
    std::process::Command::new(installer_exe)
        .spawn()
        .map_err(|e| UpdateError::Io(e.to_string()))?;
    Ok(())
}

#[cfg(not(target_os = "windows"))]
pub fn launch_windows_installer(_installer_exe: &Path) -> Result<(), UpdateError> {
    Err(UpdateError::Io("Windows installer is only supported on Windows".into()))
}

/// Returns the enclosing `.app` bundle path when running inside a macOS app bundle.
pub fn current_macos_app_bundle() -> Option<PathBuf> {
    if !cfg!(target_os = "macos") {
        return None;
    }
    let exe = std::env::current_exe().ok()?;
    // Typical path: /Applications/SyRemote.app/Contents/MacOS/SyRemote
    let macos_dir = exe.parent()?;
    let contents_dir = macos_dir.parent()?;
    let app_dir = contents_dir.parent()?;
    if macos_dir.file_name()?.to_str()? == "MacOS"
        && contents_dir.file_name()?.to_str()? == "Contents"
        && app_dir.extension()?.to_str()? == "app"
    {
        return Some(app_dir.to_path_buf());
    }
    None
}

/// Schedules an atomic `.app` bundle swap on macOS after the current process exits.
#[cfg(target_os = "macos")]
pub fn launch_macos_app_swap(
    pending_zip: &Path,
    target_app: &Path,
    current_pid: u32,
) -> Result<(), UpdateError> {
    use std::os::unix::fs::PermissionsExt;

    let script_path = pending_zip.with_extension("update.sh");
    let stage_dir = pending_zip.with_extension("stage");
    let script = format!(
        "#!/bin/sh\n\
         set -e\n\
         PID=\"{pid}\"\n\
         ZIP=\"{zip}\"\n\
         STAGE=\"{stage}\"\n\
         TARGET=\"{target}\"\n\
         while kill -0 \"$PID\" 2>/dev/null; do\n\
           sleep 0.5\n\
         done\n\
         rm -rf \"$STAGE\"\n\
         mkdir -p \"$STAGE\"\n\
         ditto -x -k \"$ZIP\" \"$STAGE\"\n\
         NEW_APP=$(find \"$STAGE\" -maxdepth 2 -name '*.app' | head -n 1)\n\
         if [ -z \"$NEW_APP\" ]; then\n\
           exit 1\n\
         fi\n\
         rm -rf \"$TARGET\"\n\
         ditto \"$NEW_APP\" \"$TARGET\"\n\
         xattr -dr com.apple.quarantine \"$TARGET\" 2>/dev/null || true\n\
         open \"$TARGET\"\n\
         rm -rf \"$STAGE\" \"$ZIP\" \"$0\"\n",
        pid = current_pid,
        zip = shell_escape_double(&pending_zip.to_string_lossy()),
        stage = shell_escape_double(&stage_dir.to_string_lossy()),
        target = shell_escape_double(&target_app.to_string_lossy()),
    );
    std::fs::write(&script_path, script).map_err(|e| UpdateError::Io(e.to_string()))?;
    let mut perms = std::fs::metadata(&script_path)
        .map_err(|e| UpdateError::Io(e.to_string()))?
        .permissions();
    perms.set_mode(0o700);
    std::fs::set_permissions(&script_path, perms).map_err(|e| UpdateError::Io(e.to_string()))?;

    std::process::Command::new("/bin/sh")
        .arg(&script_path)
        .spawn()
        .map_err(|e| UpdateError::Io(e.to_string()))?;
    Ok(())
}

#[cfg(target_os = "macos")]
fn shell_escape_double(s: &str) -> String {
    s.replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('$', "\\$")
        .replace('`', "\\`")
}

#[cfg(not(target_os = "macos"))]
pub fn launch_macos_app_swap(
    _pending_zip: &Path,
    _target_app: &Path,
    _current_pid: u32,
) -> Result<(), UpdateError> {
    Err(UpdateError::Io("macOS app swap is only supported on macOS".into()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compares_semver_versions() {
        assert!(is_newer_version("0.2.0", "0.2.1"));
        assert!(is_newer_version("0.2.0", "v0.3.0"));
        assert!(!is_newer_version("0.2.0", "v0.2.0"));
        assert!(!is_newer_version("0.2.1", "0.2.0"));
    }

    #[test]
    fn parses_sha256sums_file() {
        let raw = "\
# comment
0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef  SyRemote-0.2.1-portable.exe
ABCDEF0123456789abcdef0123456789abcdef0123456789abcdef0123456789 *SyRemote-0.2.1-windows-x64.zip
invalid-line
";
        let map = parse_sha256sums(raw);
        assert_eq!(map.len(), 2);
        assert_eq!(
            map.get("SyRemote-0.2.1-portable.exe").unwrap(),
            "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
        );
        assert_eq!(
            map.get("SyRemote-0.2.1-windows-x64.zip").unwrap(),
            "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789"
        );
    }

    #[test]
    fn validates_release_url_strictly() {
        assert!(validate_release_url("https://github.com/xiaoguan521/syremote/releases/tag/v0.2.5").is_ok());
        assert!(validate_release_url("http://github.com/xiaoguan521/syremote/releases").is_err());
        assert!(validate_release_url("https://evil.example/xiaoguan521/syremote/releases").is_err());
        assert!(validate_release_url("https://github.com/other/repo/releases").is_err());
    }
}
