use serde::{Deserialize, Serialize};
use std::fs;
use std::path::Path;

pub const DEFAULT_SERVE_PORTS: [u16; 2] = [443, 7443];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RecentPartner {
    pub partner_id: String,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub last_used_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SyRemoteConfig {
    /// Headscale control server URL. Empty means Tailscale official control plane.
    #[serde(default)]
    pub login_server: String,

    /// Optional hostname override passed during enrollment.
    #[serde(default)]
    pub hostname: String,

    /// Whether this machine allows incoming remote desktop control (TailRemote Host + Serve).
    /// Defaults to false (controller-only) so users must explicitly confirm before exposing remote access.
    #[serde(default)]
    pub host_enabled: bool,

    /// HTTPS ports exposed via `tailscale serve` (443 primary bare domain, 7443 compat).
    #[serde(default = "default_serve_ports")]
    pub serve_ports: Vec<u16>,

    /// Preferred exit node DNS name or IP (empty if disabled).
    #[serde(default)]
    pub exit_node: String,

    /// Whether this node advertises itself as an exit node.
    #[serde(default)]
    pub advertise_exit_node: bool,

    /// Automatically check for updates on startup.
    #[serde(default = "default_true")]
    pub auto_check_updates: bool,

    /// UI theme: "light" | "dark" | "system".
    #[serde(default = "default_theme")]
    pub theme: String,

    /// Recently connected remote-assistance 9-digit partner IDs (non-secret history).
    #[serde(default)]
    pub recent_partners: Vec<RecentPartner>,
}

fn default_true() -> bool {
    true
}

fn default_serve_ports() -> Vec<u16> {
    DEFAULT_SERVE_PORTS.to_vec()
}

fn default_theme() -> String {
    "system".to_string()
}

impl Default for SyRemoteConfig {
    fn default() -> Self {
        Self {
            login_server: String::new(),
            hostname: String::new(),
            host_enabled: false,
            serve_ports: DEFAULT_SERVE_PORTS.to_vec(),
            exit_node: String::new(),
            advertise_exit_node: false,
            auto_check_updates: true,
            theme: "system".to_string(),
            recent_partners: Vec::new(),
        }
    }
}

impl SyRemoteConfig {
    pub fn normalize(mut self) -> Self {
        self.login_server = self.login_server.trim().trim_end_matches('/').to_string();
        self.hostname = self.hostname.trim().to_string();
        self.exit_node = self.exit_node.trim().to_string();

        self.serve_ports.retain(|p| *p == 443 || *p == 7443);
        self.serve_ports.sort_unstable();
        self.serve_ports.dedup();
        if self.serve_ports.is_empty() {
            self.serve_ports = DEFAULT_SERVE_PORTS.to_vec();
        }

        if !matches!(self.theme.as_str(), "light" | "dark" | "system") {
            self.theme = "system".to_string();
        }

        let mut deduped: Vec<RecentPartner> = Vec::with_capacity(self.recent_partners.len().min(8));
        for mut item in self.recent_partners.drain(..) {
            let digits: String = item
                .partner_id
                .chars()
                .filter(|c| c.is_ascii_digit())
                .collect();
            if digits.len() != 9 {
                continue;
            }
            if deduped.iter().any(|p| p.partner_id == digits) {
                continue;
            }
            item.partner_id = digits;
            item.label = item.label.trim().to_string();
            deduped.push(item);
            if deduped.len() >= 8 {
                break;
            }
        }
        self.recent_partners = deduped;

        self
    }

    pub fn load(path: &Path) -> Self {
        match fs::read_to_string(path) {
            Ok(raw) => serde_json::from_str::<Self>(&raw)
                .unwrap_or_default()
                .normalize(),
            Err(_) => Self::default(),
        }
    }

    pub fn save(&self, path: &Path) -> std::io::Result<Self> {
        let normalized = self.clone().normalize();
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        let mut json = serde_json::to_string_pretty(&normalized)
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
        json.push('\n');
        fs::write(path, json)?;
        Ok(normalized)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn defaults_and_normalization() {
        let cfg = SyRemoteConfig {
            login_server: "  https://tail.201807.xyz/  ".into(),
            hostname: " office-pc ".into(),
            host_enabled: false,
            serve_ports: vec![80, 7443, 443, 443],
            exit_node: " exit-1 ".into(),
            advertise_exit_node: true,
            auto_check_updates: true,
            theme: "invalid".into(),
            recent_partners: vec![
                RecentPartner {
                    partner_id: "495 836 426".into(),
                    label: " Bob PC ".into(),
                    last_used_at: String::new(),
                },
                RecentPartner {
                    partner_id: "495836426".into(),
                    label: "dup".into(),
                    last_used_at: String::new(),
                },
            ],
        }
        .normalize();

        assert_eq!(cfg.login_server, "https://tail.201807.xyz");
        assert_eq!(cfg.hostname, "office-pc");
        assert!(!cfg.host_enabled);
        assert_eq!(cfg.serve_ports, vec![443, 7443]);
        assert_eq!(cfg.exit_node, "exit-1");
        assert_eq!(cfg.theme, "system");
        assert_eq!(cfg.recent_partners.len(), 1);
        assert_eq!(cfg.recent_partners[0].partner_id, "495836426");
    }

    #[test]
    fn unknown_secret_fields_are_stripped_on_load_and_save() {
        let dir = tempdir().unwrap();
        let file = dir.path().join("config.json");
        fs::write(
            &file,
            r#"{"loginServer":"https://hs.example.com","authKey":"secret-key","auth_key":"secret2","hostEnabled":false}"#,
        )
        .unwrap();

        let loaded = SyRemoteConfig::load(&file);
        assert_eq!(loaded.login_server, "https://hs.example.com");
        assert!(!loaded.host_enabled);

        loaded.save(&file).unwrap();
        let saved = fs::read_to_string(&file).unwrap();
        assert!(!saved.contains("secret-key"));
        assert!(!saved.contains("authKey"));
    }
}
