use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::time::Duration;
use thiserror::Error;
use url::Url;

pub const HOST_LOCAL_PORT: u16 = 17581;
pub const SERVE_PORTS: [u16; 2] = [443, 7443];

#[derive(Debug, Error)]
pub enum TailscaleError {
    #[error("{0}")]
    InvalidInput(String),
    #[error("unexpected tailscale status JSON: {0}")]
    ParseStatus(String),
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NodeInfo {
    pub id: String,
    #[serde(default)]
    pub public_key: String,
    pub host_name: String,
    pub dns_name: String,
    pub os: String,
    pub online: bool,
    pub active: bool,
    pub ips: Vec<String>,
    pub ipv4: String,
    pub ipv6: String,
    pub relay: String,
    pub cur_addr: String,
    pub is_direct: Option<bool>,
    pub rx_bytes: u64,
    pub tx_bytes: u64,
    pub last_seen: String,
    pub exit_node_option: bool,
    pub exit_node: bool,
    /// Authorized ACL tags on this node (e.g. "tag:relay-metered", "tag:host").
    pub tags: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TailscaleStatus {
    pub backend_state: String,
    pub self_node: Option<NodeInfo>,
    pub peers: Vec<NodeInfo>,
    pub cert_domains: Vec<String>,
    pub health: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct EnrollOptions {
    #[serde(default)]
    pub login_server: String,
    #[serde(default)]
    pub auth_key: String,
    #[serde(default)]
    pub hostname: String,
    #[serde(default)]
    pub exit_node: String,
    #[serde(default)]
    pub advertise_exit_node: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ParsedEnroll {
    pub login_server: String,
    pub auth_key: String,
    pub hostname: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ProbeResult {
    #[serde(default)]
    pub failure: Option<String>,
    pub reachable: bool,
    pub url: Option<String>,
    pub status: u16,
    pub info: Option<Value>,
    #[serde(default)]
    pub active_sessions: usize,
    #[serde(default)]
    pub sessions_known: bool,
    #[serde(default)]
    pub controller_peer_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceEntry {
    #[serde(flatten)]
    pub node: NodeInfo,
    pub probe: ProbeResult,
}

pub fn trim_dns_name(name: &str) -> String {
    name.trim().trim_end_matches('.').to_string()
}

fn null_as_default<'de, D, T>(deserializer: D) -> Result<T, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Default + Deserialize<'de>,
{
    Ok(Option::<T>::deserialize(deserializer)?.unwrap_or_default())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "PascalCase")]
struct RawStatus {
    #[serde(default)]
    backend_state: String,
    #[serde(rename = "Self")]
    self_node: Option<RawNode>,
    #[serde(default, deserialize_with = "null_as_default")]
    peer: HashMap<String, RawNode>,
    #[serde(default, deserialize_with = "null_as_default")]
    cert_domains: Vec<String>,
    #[serde(default, deserialize_with = "null_as_default")]
    health: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "PascalCase")]
struct RawNode {
    #[serde(rename = "ID", default)]
    id: String,
    #[serde(rename = "PublicKey", default)]
    public_key: String,
    #[serde(default)]
    host_name: String,
    #[serde(rename = "DNSName", default)]
    dns_name: String,
    #[serde(rename = "OS", default)]
    os: String,
    #[serde(default)]
    online: bool,
    #[serde(default)]
    active: bool,
    #[serde(rename = "TailscaleIPs", default, deserialize_with = "null_as_default")]
    tailscale_ips: Vec<String>,
    #[serde(default)]
    relay: String,
    #[serde(default)]
    cur_addr: String,
    #[serde(default)]
    rx_bytes: i64,
    #[serde(default)]
    tx_bytes: i64,
    #[serde(default)]
    last_seen: String,
    #[serde(default)]
    exit_node_option: bool,
    #[serde(default)]
    exit_node: bool,
    #[serde(rename = "AllowedIPs", default, deserialize_with = "null_as_default")]
    allowed_ips: Vec<String>,
    #[serde(default)]
    tags: Option<Vec<String>>,
}

impl From<RawNode> for NodeInfo {
    fn from(raw: RawNode) -> Self {
        let dns_name = trim_dns_name(&raw.dns_name);
        let ipv4 = raw
            .tailscale_ips
            .iter()
            .find(|ip| ip.contains('.'))
            .cloned()
            .unwrap_or_default();
        let ipv6 = raw
            .tailscale_ips
            .iter()
            .find(|ip| ip.contains(':'))
            .cloned()
            .unwrap_or_default();
        let cur_addr = raw.cur_addr.trim().to_string();
        let relay = raw.relay.trim().to_string();
        // In Tailscale status --json, Relay is the peer's home DERP region (often
        // populated even on direct P2P links); CurAddr non-empty indicates direct UDP.
        let is_direct = if !cur_addr.is_empty() {
            Some(true)
        } else if raw.online && raw.active && !relay.is_empty() {
            Some(false)
        } else {
            None
        };
        let host_name = if !raw.host_name.trim().is_empty() {
            raw.host_name.trim().to_string()
        } else {
            dns_name.split('.').next().unwrap_or_default().to_string()
        };

        let exit_node_option = raw.exit_node_option
            || raw
                .allowed_ips
                .iter()
                .any(|ip| ip == "0.0.0.0/0" || ip == "::/0");
        Self {
            id: raw.id,
            public_key: raw.public_key,
            host_name,
            dns_name,
            os: raw.os,
            online: raw.online,
            active: raw.active,
            ips: raw.tailscale_ips,
            ipv4,
            ipv6,
            relay,
            cur_addr,
            is_direct,
            rx_bytes: u64::try_from(raw.rx_bytes).unwrap_or(0),
            tx_bytes: u64::try_from(raw.tx_bytes).unwrap_or(0),
            last_seen: raw.last_seen,
            exit_node_option,
            exit_node: raw.exit_node,
            tags: raw.tags.unwrap_or_default(),
        }
    }
}

pub fn parse_status(json_str: &str) -> Result<TailscaleStatus, TailscaleError> {
    let raw: RawStatus =
        serde_json::from_str(json_str).map_err(|e| TailscaleError::ParseStatus(e.to_string()))?;

    let mut peers: Vec<NodeInfo> = raw.peer.into_values().map(NodeInfo::from).collect();
    peers.sort_by(|a, b| {
        b.online
            .cmp(&a.online)
            .then_with(|| a.host_name.to_lowercase().cmp(&b.host_name.to_lowercase()))
    });

    Ok(TailscaleStatus {
        backend_state: raw.backend_state,
        self_node: raw.self_node.map(NodeInfo::from),
        peers,
        cert_domains: raw.cert_domains,
        health: raw.health,
    })
}

pub fn device_urls(node: &NodeInfo) -> Vec<String> {
    if !is_valid_magic_dns_host(&node.dns_name) {
        return Vec::new();
    }
    SERVE_PORTS
        .iter()
        .map(|&port| {
            if port == 443 {
                format!("https://{}", node.dns_name)
            } else {
                format!("https://{}:{}", node.dns_name, port)
            }
        })
        .collect()
}

pub fn is_valid_hostname(name: &str) -> bool {
    if name.is_empty() || name.len() > 63 {
        return false;
    }
    let bytes = name.as_bytes();
    if bytes[0] == b'-' || bytes[bytes.len() - 1] == b'-' {
        return false;
    }
    bytes
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || *b == b'-')
}

pub fn build_up_args(opts: &EnrollOptions) -> Result<Vec<String>, TailscaleError> {
    let mut login_server = opts.login_server.trim().trim_end_matches('/').to_string();
    let mut auth_key = opts.auth_key.trim().to_string();
    let mut hostname = opts.hostname.trim().to_string();

    if auth_key.contains("://") || auth_key.starts_with('{') || auth_key.contains("key=") {
        if let Some(parsed) = parse_enroll_string(&auth_key) {
            if !parsed.auth_key.is_empty() {
                auth_key = parsed.auth_key;
            }
            if login_server.is_empty() && !parsed.login_server.is_empty() {
                login_server = parsed.login_server.trim_end_matches('/').to_string();
            }
            if hostname.is_empty() && !parsed.hostname.is_empty() {
                hostname = parsed.hostname;
            }
        }
        if auth_key.contains("://") {
            return Err(TailscaleError::InvalidInput(
                "auth key must be a raw key, not an invite URL".into(),
            ));
        }
    }

    let login_server = login_server.as_str();
    if !login_server.is_empty() {
        let parsed = Url::parse(login_server)
            .map_err(|_| TailscaleError::InvalidInput("loginServer must be a valid URL".into()))?;
        if parsed.scheme() != "https" {
            return Err(TailscaleError::InvalidInput(
                "loginServer must use https".into(),
            ));
        }
    }

    let hostname = hostname.as_str();
    if !hostname.is_empty() && !is_valid_hostname(hostname) {
        return Err(TailscaleError::InvalidInput(
            "hostname must be a single DNS label".into(),
        ));
    }

    let mut args = vec![
        "up".to_string(),
        "--accept-dns=true".to_string(),
        "--accept-routes=false".to_string(),
        "--timeout=30s".to_string(),
    ];
    #[cfg(target_os = "windows")]
    args.push("--unattended".to_string());
    if !login_server.is_empty() {
        args.push(format!("--login-server={login_server}"));
    }
    let auth_key = auth_key.as_str();
    if !auth_key.is_empty() {
        args.push(format!("--auth-key={auth_key}"));
    }
    if !hostname.is_empty() {
        args.push(format!("--hostname={hostname}"));
    }
    let exit_node = opts.exit_node.trim();
    if !exit_node.is_empty() {
        args.push(format!("--exit-node={exit_node}"));
    }
    if opts.advertise_exit_node {
        args.push("--advertise-exit-node".to_string());
    }
    Ok(args)
}

pub fn redact_args(args: &[String]) -> Vec<String> {
    args.iter()
        .map(|arg| {
            if arg.starts_with("--auth-key=") {
                "--auth-key=***".to_string()
            } else {
                arg.clone()
            }
        })
        .collect()
}

/// Redacts Headscale auth keys and URL query credentials from CLI error text.
pub fn redact_sensitive_text(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;

    while !rest.is_empty() {
        let next_hskey = rest.find("hskey-auth-");
        let next_key_param = find_key_query_param(rest);
        let next = match (next_hskey, next_key_param) {
            (Some(a), Some((b, len))) => {
                if a <= b {
                    Some((a, 0, true))
                } else {
                    Some((b, len, false))
                }
            }
            (Some(a), None) => Some((a, 0, true)),
            (None, Some((b, len))) => Some((b, len, false)),
            (None, None) => None,
        };

        let Some((idx, prefix_len, is_hskey)) = next else {
            out.push_str(rest);
            break;
        };

        if is_hskey {
            out.push_str(&rest[..idx]);
            out.push_str("hskey-auth-***");
            let after = &rest[idx + "hskey-auth-".len()..];
            let skip = after
                .bytes()
                .take_while(|b| b.is_ascii_alphanumeric() || *b == b'-' || *b == b'_')
                .count();
            rest = &after[skip..];
        } else {
            out.push_str(&rest[..idx + prefix_len]);
            out.push_str("***");
            let after = &rest[idx + prefix_len..];
            let skip = after
                .bytes()
                .take_while(|b| {
                    !b.is_ascii_whitespace()
                        && !matches!(b, b'&' | b'\\' | b'"' | b'\'' | b')' | b'>')
                })
                .count();
            rest = &after[skip..];
        }
    }

    out
}

fn find_key_query_param(s: &str) -> Option<(usize, usize)> {
    const PATTERNS: &[&str] = &[
        "?key=",
        "&key=",
        "?auth_key=",
        "&auth_key=",
        "?authkey=",
        "&authkey=",
    ];
    let lower = s.to_ascii_lowercase();
    PATTERNS
        .iter()
        .filter_map(|p| lower.find(p).map(|i| (i, p.len())))
        .min_by_key(|(i, _)| *i)
}

/// Builds a one-shot retry argument list when `tailscale up` refuses because
/// existing non-default flags (such as `--exit-node-allow-lan-access`) were omitted.
pub fn non_default_flags_retry_args(base_args: &[String], stderr: &str) -> Option<Vec<String>> {
    if !stderr
        .contains("changing settings via 'tailscale up' requires mentioning all non-default flags")
    {
        return None;
    }

    let mut retry = base_args.to_vec();
    if stderr.contains("--exit-node-allow-lan-access")
        && !retry.iter().any(|a| {
            a == "--exit-node-allow-lan-access" || a.starts_with("--exit-node-allow-lan-access=")
        })
    {
        retry.push("--exit-node-allow-lan-access=true".to_string());
        return Some(retry);
    }

    if !retry.iter().any(|a| a == "--reset") {
        retry.push("--reset".to_string());
        return Some(retry);
    }

    None
}

pub fn build_serve_args(port: u16) -> Result<Vec<String>, TailscaleError> {
    if !SERVE_PORTS.contains(&port) {
        return Err(TailscaleError::InvalidInput(format!(
            "unsupported serve port {port}"
        )));
    }
    Ok(vec![
        "serve".to_string(),
        "--bg".to_string(),
        format!("--https={port}"),
        format!("http://127.0.0.1:{HOST_LOCAL_PORT}"),
    ])
}

pub fn build_serve_off_args(port: u16) -> Result<Vec<String>, TailscaleError> {
    if !SERVE_PORTS.contains(&port) {
        return Err(TailscaleError::InvalidInput(format!(
            "unsupported serve port {port}"
        )));
    }
    Ok(vec![
        "serve".to_string(),
        format!("--https={port}"),
        "off".to_string(),
    ])
}

pub fn build_set_exit_node_args(
    target: &str,
    allow_lan: bool,
) -> Result<Vec<String>, TailscaleError> {
    let trimmed = target.trim();
    if trimmed.is_empty() {
        return Err(TailscaleError::InvalidInput(
            "exit-node target must be a non-empty string".into(),
        ));
    }
    let mut args = vec!["set".to_string(), format!("--exit-node={trimmed}")];
    if allow_lan {
        args.push("--exit-node-allow-lan-access=true".to_string());
    }
    Ok(args)
}

pub fn build_clear_exit_node_args() -> Vec<String> {
    vec!["set".to_string(), "--exit-node=".to_string()]
}

pub fn build_advertise_exit_node_args(enabled: bool) -> Vec<String> {
    vec![
        "set".to_string(),
        if enabled {
            "--advertise-exit-node=true".to_string()
        } else {
            "--advertise-exit-node=false".to_string()
        },
    ]
}

pub fn build_down_args() -> Vec<String> {
    vec!["down".to_string()]
}

pub fn build_logout_args() -> Vec<String> {
    vec!["logout".to_string()]
}

/// Parses invite URLs (from Headscale key_issuer Telegram/WeChat bot), JSON snippets, or raw keys.
pub fn parse_enroll_string(input: &str) -> Option<ParsedEnroll> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return None;
    }

    if trimmed.starts_with('{') && trimmed.ends_with('}') {
        if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
            let login_server = val
                .get("loginServer")
                .or_else(|| val.get("login_server"))
                .and_then(Value::as_str)
                .unwrap_or_default()
                .trim()
                .to_string();
            let auth_key = val
                .get("authKey")
                .or_else(|| val.get("auth_key"))
                .or_else(|| val.get("key"))
                .and_then(Value::as_str)
                .unwrap_or_default()
                .trim()
                .to_string();
            let hostname = val
                .get("hostname")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .trim()
                .to_string();
            return Some(ParsedEnroll {
                login_server,
                auth_key,
                hostname,
            });
        }
    }

    // Also handle multi-line Telegram/WeChat bot replies by extracting the first https://...?key=... URL.
    let candidate = trimmed
        .split_whitespace()
        .find(|tok| {
            let lower = tok.to_ascii_lowercase();
            (lower.starts_with("https://") || lower.starts_with("http://"))
                && (lower.contains("key=") || lower.contains("authkey=") || lower.contains("auth_key="))
        })
        .unwrap_or(trimmed);

    let lower = candidate.to_ascii_lowercase();
    if lower.starts_with("https://") || lower.starts_with("http://") {
        if let Ok(parsed) = Url::parse(candidate) {
            let mut auth_key = String::new();
            let mut hostname = String::new();
            for (k, v) in parsed.query_pairs() {
                match k.as_ref() {
                    "key" | "authkey" | "auth_key" if auth_key.is_empty() => {
                        auth_key = v.trim().to_string();
                    }
                    "hostname" if hostname.is_empty() => {
                        hostname = v.trim().to_string();
                    }
                    _ => {}
                }
            }
            let origin = parsed.origin().ascii_serialization();
            return Some(ParsedEnroll {
                login_server: if origin == "null" {
                    String::new()
                } else {
                    origin
                },
                auth_key,
                hostname,
            });
        }
    }

    Some(ParsedEnroll {
        login_server: String::new(),
        auth_key: trimmed.to_string(),
        hostname: String::new(),
    })
}

/// Validates a viewer URL before opening it in an isolated WebView window.
/// Enforces https, MagicDNS hostname, port 443/7443 only, no credentials, and known tailnet peer allowlist.
pub fn validate_viewer_url(
    input: &str,
    allowed_hosts: Option<&HashSet<String>>,
) -> Result<Url, TailscaleError> {
    let mut parsed =
        Url::parse(input).map_err(|_| TailscaleError::InvalidInput("invalid viewer URL".into()))?;
    if parsed.scheme() != "https" {
        return Err(TailscaleError::InvalidInput(
            "viewer URL must use https".into(),
        ));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(TailscaleError::InvalidInput(
            "viewer URL must not carry credentials".into(),
        ));
    }
    if let Some(port) = parsed.port() {
        if port != 443 && port != 7443 {
            return Err(TailscaleError::InvalidInput(
                "viewer URL port must be 443 or 7443".into(),
            ));
        }
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| TailscaleError::InvalidInput("viewer URL host is missing".into()))?
        .to_ascii_lowercase();
    if !is_valid_magic_dns_host(&host) {
        return Err(TailscaleError::InvalidInput(
            "viewer URL host must be a MagicDNS name".into(),
        ));
    }
    if let Some(allowed) = allowed_hosts {
        let normalized_allowed: HashSet<String> = allowed
            .iter()
            .map(|h| trim_dns_name(h).to_ascii_lowercase())
            .filter(|h| !h.is_empty())
            .collect();
        if !normalized_allowed.contains(&host) {
            return Err(TailscaleError::InvalidInput(
                "viewer URL host is not a known tailnet device".into(),
            ));
        }
    }
    parsed.set_fragment(None);
    Ok(parsed)
}

fn is_valid_magic_dns_host(host: &str) -> bool {
    if !host.contains('.') {
        return false;
    }
    host.split('.').all(is_valid_hostname)
}

/// Returns true when a `/api/device` HTTP status + parsed JSON body matches a TailRemote host.
fn is_tailremote_device_response(status: u16, info: Option<&Value>) -> bool {
    if status == 401 {
        return true;
    }
    (200..300).contains(&status) && info.is_some_and(Value::is_object)
}

/// Parses active remote desktop session count and peer IDs from TailRemote's `/api/status`.
pub fn parse_tailremote_session_summary(val: &Value) -> (usize, Vec<String>) {
    let mut session_count = 0usize;
    let mut peer_ids = Vec::new();
    let mut seen = HashSet::new();

    if let Some(sessions) = val.get("sessions").and_then(Value::as_array) {
        for sess in sessions {
            let state = sess
                .get("connectionState")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_ascii_lowercase();
            if matches!(state.as_str(), "closed" | "failed") {
                continue;
            }
            session_count += 1;
            if let Some(pid) = sess.get("peerId").and_then(Value::as_str) {
                let trimmed = pid.trim();
                if !trimmed.is_empty() && seen.insert(trimmed.to_string()) {
                    peer_ids.push(trimmed.to_string());
                }
            }
        }
    }

    let connections = val
        .get("connections")
        .and_then(Value::as_u64)
        .and_then(|n| usize::try_from(n).ok())
        .unwrap_or(0);

    let active = if session_count > 0 {
        session_count
    } else {
        connections
    };
    (active, peer_ids)
}

// Use the current tailnet map for split DNS. Keep the DNS name for TLS and Serve.
fn peer_client(node: &NodeInfo) -> Result<reqwest::Client, reqwest::Error> {
    let mut builder = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none());
    if let Ok(ip) = node.ipv4.parse::<std::net::Ipv4Addr>() {
        if matches!(ip.octets(), [100, 64..=127, _, _]) {
            builder = builder.resolve(&node.dns_name, (ip, 0).into());
        }
    }
    builder.build()
}

/// Probes a peer's `/api/device` endpoint on 443 first, then 7443, and enriches with `/api/status`
/// active session counts so non-controller peers can display live UU-style "被控中" indicators.
pub async fn probe_device(node: &NodeInfo, timeout: Duration) -> ProbeResult {
    let urls = device_urls(node);
    let mut result = ProbeResult {
        failure: Some("缺少有效的组网域名".into()),
        ..Default::default()
    };
    if urls.is_empty() {
        return result;
    }
    let Ok(client) = peer_client(node) else {
        result.failure = Some("无法初始化远控探测".into());
        return result;
    };
    for base in &urls {
        let target = format!("{base}/api/device");
        match client.get(&target).timeout(timeout).send().await {
            Err(err) => {
                if result.status == 0 {
                    result.failure = Some(
                        if err.is_timeout() {
                            "远控探测超时，请重新检测"
                        } else {
                            "远控连接失败，请检查本机访问、网络或证书"
                        }
                        .into(),
                    );
                }
            }
            Ok(resp) => {
                let status = resp.status().as_u16();
                result.status = status;
                result.failure = Some(format!("远控服务响应异常（HTTP {status}）"));
                if resp.status().is_success() || status == 401 {
                    let info = resp.json::<Value>().await.ok();
                    if is_tailremote_device_response(status, info.as_ref()) {
                        let mut active_sessions = 0;
                        let mut sessions_known = false;
                        let mut controller_peer_ids = Vec::new();
                        if status != 401 {
                            let status_url = format!("{base}/api/status");
                            if let Ok(st_resp) =
                                client.get(&status_url).timeout(timeout).send().await
                            {
                                if st_resp.status().is_success() {
                                    if let Ok(st_val) = st_resp.json::<Value>().await {
                                        let (cnt, pids) = parse_tailremote_session_summary(&st_val);
                                        sessions_known = st_val["sessions"].is_array()
                                            || st_val["connections"].is_u64();
                                        active_sessions = cnt;
                                        controller_peer_ids = pids;
                                    }
                                }
                            }
                        }
                        return ProbeResult {
                            reachable: true,
                            failure: None,
                            url: Some(base.clone()),
                            status,
                            info,
                            active_sessions,
                            sessions_known,
                            controller_peer_ids,
                        };
                    }
                }
            }
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_status_with_direct_and_relay_and_tags() {
        let raw = r#"{
            "BackendState": "Running",
            "Self": {
                "ID": "self-1",
                "HostName": "my-pc",
                "DNSName": "my-pc.tailnet.yosyou.com.",
                "OS": "windows",
                "Online": true,
                "TailscaleIPs": ["100.64.0.1"],
                "Tags": ["tag:admin", "tag:relay-metered"]
            },
            "Peer": {
                "k1": {
                    "ID": "peer-direct",
                    "HostName": "office",
                    "DNSName": "office.tailnet.yosyou.com.",
                    "OS": "windows",
                    "Online": true,
                    "Active": true,
                    "TailscaleIPs": ["100.64.0.2"],
                    "Relay": "hkg",
                    "CurAddr": "1.2.3.4:41641",
                    "RxBytes": 1000,
                    "TxBytes": 2000,
                    "Tags": ["tag:host"]
                },
                "k2": {
                    "ID": "peer-relay",
                    "HostName": "laptop",
                    "DNSName": "laptop.tailnet.yosyou.com.",
                    "OS": "windows",
                    "Online": true,
                    "Active": true,
                    "TailscaleIPs": ["100.64.0.3"],
                    "Relay": "hkg",
                    "CurAddr": "",
                    "RxBytes": 500,
                    "TxBytes": 500
                }
            }
        }"#;

        let st = parse_status(raw).unwrap();
        assert_eq!(st.backend_state, "Running");
        let me = st.self_node.unwrap();
        assert_eq!(me.dns_name, "my-pc.tailnet.yosyou.com");
        assert_eq!(me.tags, vec!["tag:admin", "tag:relay-metered"]);
        assert_eq!(st.peers.len(), 2);

        let laptop = st.peers.iter().find(|p| p.id == "peer-relay").unwrap();
        assert_eq!(laptop.is_direct, Some(false));
        let office = st.peers.iter().find(|p| p.id == "peer-direct").unwrap();
        assert_eq!(office.is_direct, Some(true));
        assert_eq!(office.tags, vec!["tag:host"]);
    }

    #[test]
    fn parses_telegram_bot_reply_and_invite_url() {
        let msg = "已生成一次性短期入网凭证：\nhttps://tail.201807.xyz?hostname=alice-pc&key=hskey-auth-abc123\n有效期：15m";
        let parsed = parse_enroll_string(msg).unwrap();
        assert_eq!(parsed.login_server, "https://tail.201807.xyz");
        assert_eq!(parsed.auth_key, "hskey-auth-abc123");
        assert_eq!(parsed.hostname, "alice-pc");
    }

    #[test]
    fn validates_viewer_url_strictly() {
        let mut allowed = HashSet::new();
        allowed.insert("office.tailnet.yosyou.com".to_string());

        assert!(validate_viewer_url("https://office.tailnet.yosyou.com", Some(&allowed)).is_ok());
        assert!(validate_viewer_url("https://office.tailnet.yosyou.com:7443", Some(&allowed)).is_ok());
        assert!(validate_viewer_url("http://office.tailnet.yosyou.com", Some(&allowed)).is_err());
        assert!(validate_viewer_url("https://office.tailnet.yosyou.com:8080", Some(&allowed)).is_err());
        assert!(validate_viewer_url("https://evil.example.com", Some(&allowed)).is_err());
        assert!(validate_viewer_url("https://user:pass@office.tailnet.yosyou.com", Some(&allowed)).is_err());
    }

    #[test]
    fn redacts_auth_key_in_args() {
        let args = build_up_args(&EnrollOptions {
            login_server: "https://tail.201807.xyz".into(),
            auth_key: "hskey-auth-secret".into(),
            hostname: "work-pc".into(),
            exit_node: String::new(),
            advertise_exit_node: false,
        })
        .unwrap();
        let redacted = redact_args(&args);
        assert!(redacted.iter().any(|a| a == "--auth-key=***"));
        assert!(!redacted.iter().any(|a| a.contains("secret")));
    }

    #[test]
    fn build_up_args_unwraps_invite_url_and_rejects_url_without_key() {
        let args = build_up_args(&EnrollOptions {
            login_server: String::new(),
            auth_key: "https://hs.201807.xyz?hostname=e490&key=hskey-auth-abc123".into(),
            hostname: String::new(),
            exit_node: String::new(),
            advertise_exit_node: false,
        })
        .unwrap();
        assert!(args.iter().any(|a| a == "--login-server=https://hs.201807.xyz"));
        assert!(args.iter().any(|a| a == "--auth-key=hskey-auth-abc123"));
        assert!(args.iter().any(|a| a == "--hostname=e490"));

        let err = build_up_args(&EnrollOptions {
            login_server: "https://hs.201807.xyz".into(),
            auth_key: "https://hs.201807.xyz/no-key".into(),
            hostname: String::new(),
            exit_node: String::new(),
            advertise_exit_node: false,
        });
        assert!(err.is_err());
    }

    #[test]
    fn redacts_auth_keys_and_query_params_in_stderr() {
        let raw = "tailscale up --auth-key=https://hs.201807.xyz\\?hostname=e490\\&key=hskey-auth-be325331ce5c-secret --exit-node-allow-lan-access";
        let redacted = redact_sensitive_text(raw);
        assert!(!redacted.contains("be325331ce5c-secret"));
        assert!(redacted.contains("&key=***"));

        let raw_hskey = "invalid key hskey-auth-be325331ce5c-secret rejected";
        let redacted_hskey = redact_sensitive_text(raw_hskey);
        assert!(!redacted_hskey.contains("be325331ce5c-secret"));
        assert!(redacted_hskey.contains("hskey-auth-***"));

        let raw_plain = "failed with ?key=supersecret&foo=bar";
        let redacted_plain = redact_sensitive_text(raw_plain);
        assert!(!redacted_plain.contains("supersecret"));
        assert!(redacted_plain.contains("?key=***&foo=bar"));
    }

    #[test]
    fn parses_status_with_null_peer_and_null_slices() {
        let json = r#"{
            "BackendState": "Running",
            "Self": {
                "ID": "n1",
                "PublicKey": "nodekey:self",
                "HostName": "my-pc",
                "DNSName": "my-pc.example.ts.net.",
                "OS": "windows",
                "Online": true,
                "TailscaleIPs": null
            },
            "Peer": null,
            "CertDomains": null,
            "Health": null
        }"#;
        let status = parse_status(json).unwrap();
        assert_eq!(status.backend_state, "Running");
        assert!(status.peers.is_empty());
        assert!(status.cert_domains.is_empty());
        assert!(status.health.is_empty());
        assert_eq!(status.self_node.unwrap().id, "n1");
    }

    #[test]
    fn builds_retry_args_for_non_default_flags_error() {
        let base = vec!["up".to_string(), "--accept-dns=true".to_string()];
        let err = "Error: changing settings via 'tailscale up' requires mentioning all non-default flags. To proceed, either re-run your command with --reset or use: tailscale up --exit-node-allow-lan-access";
        let retry = non_default_flags_retry_args(&base, err).unwrap();
        assert!(retry.iter().any(|a| a == "--exit-node-allow-lan-access=true"));
        assert!(non_default_flags_retry_args(&retry, err)
            .unwrap()
            .iter()
            .any(|a| a == "--reset"));
    }

    #[test]
    fn probe_response_requires_json_object_or_401() {
        assert!(is_tailremote_device_response(401, None));
        assert!(is_tailremote_device_response(
            200,
            Some(&serde_json::json!({"hostname": "e490", "os": "windows"}))
        ));
        assert!(!is_tailremote_device_response(200, None));
        assert!(!is_tailremote_device_response(200, Some(&serde_json::json!("not-an-object"))));
        assert!(!is_tailremote_device_response(404, Some(&serde_json::json!({"error": "not found"}))));
    }

    #[test]
    fn parses_active_session_summary_from_tailremote_status() {
        let win = serde_json::json!({
            "connections": 2,
            "sessions": [
                { "id": "s1", "connectionState": "connected", "peerId": "node-1" },
                { "id": "s2", "connectionState": "closed", "peerId": "node-old" },
                { "id": "s3", "connectionState": "connecting", "peerId": "node-2" }
            ]
        });
        let (cnt, pids) = parse_tailremote_session_summary(&win);
        assert_eq!(cnt, 2);
        assert_eq!(pids, vec!["node-1".to_string(), "node-2".to_string()]);

        let mac = serde_json::json!({
            "connections": 1,
            "sessions": [{ "id": "s9", "connectionState": "connected" }]
        });
        let (cnt2, pids2) = parse_tailremote_session_summary(&mac);
        assert_eq!(cnt2, 1);
        assert!(pids2.is_empty());

        let idle = serde_json::json!({ "connections": 0, "sessions": [] });
        let (cnt3, pids3) = parse_tailremote_session_summary(&idle);
        assert_eq!(cnt3, 0);
        assert!(pids3.is_empty());
    }
}

#[cfg(test)]
#[tokio::test]
async fn probe_requires_dns_even_when_peer_has_ip() {
    let status =
        parse_status(r#"{"Peer":{"p":{"ID":"17","TailscaleIPs":["100.64.0.13"]}}}"#).unwrap();
    let result = probe_device(&status.peers[0], Duration::from_secs(1)).await;
    assert!(!result.reachable);
    assert!(result.url.is_none());
    assert!(result.failure.is_some());
}

#[cfg(test)]
#[tokio::test]
#[ignore = "requires a connected Tailscale CLI and SYREMOTE_TEST_PEER_ID"]
async fn live_peer_probe_keeps_https_hostname() {
    let id = std::env::var("SYREMOTE_TEST_PEER_ID").unwrap();
    let raw = std::process::Command::new("tailscale")
        .args(["status", "--json"])
        .output()
        .unwrap();
    assert!(raw.status.success());
    let status = parse_status(std::str::from_utf8(&raw.stdout).unwrap()).unwrap();
    let node = status.peers.iter().find(|n| n.id == id).unwrap();
    let result = probe_device(node, Duration::from_secs(4)).await;
    assert!(result.reachable, "{:?}", result.failure);
    assert!(device_urls(node).contains(&result.url.unwrap()));
}
