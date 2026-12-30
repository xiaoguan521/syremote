use serde::{Deserialize, Serialize};
use std::fs;
use std::path::Path;
use url::Url;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AccountSession {
    pub server_url: String,
    pub token: String,
    pub username: String,
    #[serde(default)]
    pub display_name: String,
    #[serde(default = "default_plan")]
    pub plan: String,
    #[serde(default)]
    pub is_admin: bool,
    #[serde(default)]
    pub must_change_password: bool,
    #[serde(default)]
    pub headscale_user_id: u64,
}

fn default_plan() -> String {
    "free".to_string()
}

/// Sanitized view of `AccountSession` safe to send over IPC to the frontend
/// (never exposes the raw bearer token).
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PublicAccountSession {
    pub logged_in: bool,
    pub server_url: String,
    pub username: String,
    pub display_name: String,
    pub plan: String,
    pub is_admin: bool,
    pub must_change_password: bool,
    pub headscale_user_id: u64,
    pub devices_count: usize,
}

impl From<&AccountSession> for PublicAccountSession {
    fn from(s: &AccountSession) -> Self {
        Self {
            logged_in: !s.token.is_empty(),
            server_url: s.server_url.clone(),
            username: s.username.clone(),
            display_name: if s.display_name.is_empty() {
                s.username.clone()
            } else {
                s.display_name.clone()
            },
            plan: if s.plan.is_empty() {
                "free".to_string()
            } else {
                s.plan.clone()
            },
            is_admin: s.is_admin,
            must_change_password: s.must_change_password,
            headscale_user_id: s.headscale_user_id,
            devices_count: 0,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerHealth {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub require_invite_code: bool,
    #[serde(default)]
    pub version: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountInfo {
    pub id: u64,
    pub username: String,
    #[serde(default)]
    pub display_name: String,
    #[serde(default)]
    pub headscale_user_id: u64,
    #[serde(default = "default_plan")]
    pub plan: String,
    #[serde(default)]
    pub is_admin: bool,
    #[serde(default)]
    pub must_change_password: bool,
    #[serde(default)]
    pub devices_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthResponse {
    pub token: String,
    #[serde(default)]
    pub expires_at: String,
    pub account: AccountInfo,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnrollKeyResponse {
    pub login_server: String,
    pub auth_key: String,
    #[serde(default)]
    pub expires_at: String,
    #[serde(default)]
    pub username: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountDeviceInfo {
    #[serde(default)]
    pub display_name: String,
    #[serde(default)]
    pub os: String,
    #[serde(default)]
    pub pending_removal: Option<DeviceExpectation>,
    #[serde(default)]
    pub quota_source: String,
    #[serde(default)]
    pub relay_quota: Option<super::quota::ServerQuota>,
    pub id: u64,
    #[serde(default)]
    pub device_id: String,
    #[serde(default)]
    pub binding_generation: u64,
    #[serde(default)]
    pub hostname: String,
    #[serde(default)]
    pub given_name: String,
    #[serde(default)]
    pub dns_name: String,
    #[serde(default)]
    pub node_key: String,
    #[serde(default)]
    pub online: bool,
    #[serde(default)]
    pub exit_node_option: bool,
    #[serde(default)]
    pub last_seen: Option<String>,
    #[serde(default)]
    pub partner_id: String,
    #[serde(default)]
    pub assist_enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssistGrantInfo {
    pub id: u64,
    #[serde(default)]
    pub direction: String,
    #[serde(default)]
    pub helper_node_id: u64,
    #[serde(default)]
    pub target_node_id: u64,
    #[serde(default)]
    pub peer_name: String,
    #[serde(default)]
    pub peer_username: String,
    #[serde(default)]
    pub peer_partner_id: String,
    #[serde(default)]
    pub peer_dns_name: String,
    #[serde(default)]
    pub expires_at: String,
    #[serde(default)]
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssistSelfResponse {
    #[serde(default)]
    pub revision: u64,
    pub node_id: u64,
    pub partner_id: String,
    pub assist_enabled: bool,
    pub code: String,
    #[serde(default)]
    pub is_custom_code: bool,
    #[serde(default)]
    pub active_grants: Vec<AssistGrantInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssistTargetInfo {
    pub node_id: u64,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub given_name: String,
    #[serde(default)]
    pub dns_name: String,
    #[serde(default)]
    pub partner_id: String,
    #[serde(default)]
    pub online: bool,
    #[serde(default)]
    pub urls: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssistConnectResponse {
    pub grant_id: u64,
    #[serde(default)]
    pub expires_at: String,
    pub target: AssistTargetInfo,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiErrorPayload {
    #[serde(default)]
    pub error: String,
    #[serde(default)]
    pub error_code: String,
}

/// Normalizes and validates a SyRemote / Headscale server origin URL.
pub fn normalize_server_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return Err("请先填写控制服务器地址（例如 https://hs.example.com）".to_string());
    }
    let parsed = Url::parse(trimmed).map_err(|_| "控制服务器地址格式无效".to_string())?;
    let host = parsed.host_str().unwrap_or("");
    let is_loopback = host.eq_ignore_ascii_case("localhost") || host == "127.0.0.1" || host == "::1";
    if parsed.scheme() != "https" && !(parsed.scheme() == "http" && is_loopback) {
        return Err("控制服务器地址必须使用 https:// 协议".to_string());
    }
    if host.is_empty() {
        return Err("控制服务器地址缺少主机名".to_string());
    }
    Ok(trimmed.to_string())
}

/// Strips non-digits from a partner ID and validates that it has exactly 9 digits.
pub fn normalize_partner_id(raw: &str) -> Result<String, String> {
    let digits: String = raw.chars().filter(|c| c.is_ascii_digit()).collect();
    if digits.len() != 9 {
        return Err("伙伴 ID 应为 9 位数字".to_string());
    }
    Ok(digits)
}

pub fn load_session(path: &Path) -> Option<AccountSession> {
    let raw = fs::read_to_string(path).ok()?;
    let sess: AccountSession = serde_json::from_str(&raw).ok()?;
    if sess.token.trim().is_empty() || sess.server_url.trim().is_empty() {
        return None;
    }
    Some(sess)
}

pub fn save_session(path: &Path, session: &AccountSession) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let mut json = serde_json::to_string_pretty(session)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
    json.push('\n');
    // Replace atomically in the same directory. NamedTempFile is private on Unix.
    use std::io::Write;
    let mut file = tempfile::NamedTempFile::new_in(path.parent().unwrap_or(Path::new(".")))?;
    file.write_all(json.as_bytes())?;
    file.as_file().sync_all()?;
    file.persist(path).map_err(|err| err.error)?;
    Ok(())
}

/// Held under one mutex for both disk and memory commits, never across HTTP.
pub struct SessionStore {
    current: Option<AccountSession>,
    revision: u64,
}

impl SessionStore {
    pub fn new(current: Option<AccountSession>) -> Self {
        Self {
            current,
            revision: 0,
        }
    }
    pub fn snapshot(&self) -> (u64, Option<AccountSession>) {
        (self.revision, self.current.clone())
    }
    pub fn commit(
        &mut self,
        path: &Path,
        expected: Option<u64>,
        session: AccountSession,
    ) -> Result<bool, String> {
        if expected.is_some_and(|rev| rev != self.revision) {
            return Ok(false);
        }
        save_session(path, &session).map_err(|e| format!("保存登录凭据失败: {e}"))?;
        self.current = Some(session);
        self.revision += 1;
        Ok(true)
    }
    pub fn logout(&mut self, path: &Path) -> Result<(), String> {
        self.revision += 1;
        self.current = None;
        clear_session(path)
    }
}

pub fn clear_session(path: &Path) -> Result<(), String> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(format!("删除本机会话文件失败: {err}")),
    }
}

async fn parse_response<T: for<'de> Deserialize<'de>>(
    resp: reqwest::Response,
) -> Result<T, String> {
    let status = resp.status();
    let body = resp
        .text()
        .await
        .map_err(|e| format!("读取服务器响应失败: {e}"))?;

    if status.is_success() {
        return serde_json::from_str::<T>(&body)
            .map_err(|e| format!("解析服务器响应失败: {e}"));
    }

    if let Ok(err_payload) = serde_json::from_str::<ApiErrorPayload>(&body) {
        if !err_payload.error.trim().is_empty() {
            if !err_payload.error_code.trim().is_empty() {
                return Err(format!("[{}] {}", err_payload.error_code, err_payload.error));
            }
            return Err(err_payload.error);
        }
    }

    if status.as_u16() == 404 {
        return Err("服务器尚未启用 SyRemote 多用户服务（请在 Headscale 配置中开启 syremote.enabled: true）".to_string());
    }

    Err(format!("服务器返回错误 ({}): {}", status.as_u16(), body.trim()))
}

pub async fn fetch_health(
    client: &reqwest::Client,
    server_url: &str,
) -> Result<ServerHealth, String> {
    let base = normalize_server_url(server_url)?;
    let resp = client
        .get(format!("{base}/syremote/api/health"))
        .send()
        .await
        .map_err(|e| format!("无法连接服务器: {e}"))?;
    parse_response(resp).await
}

pub async fn register(
    client: &reqwest::Client,
    server_url: &str,
    username: &str,
    password: &str,
    display_name: &str,
    invite_code: &str,
) -> Result<AuthResponse, String> {
    let base = normalize_server_url(server_url)?;
    let resp = client
        .post(format!("{base}/syremote/api/auth/register"))
        .json(&serde_json::json!({
            "username": username.trim(),
            "password": password,
            "displayName": display_name.trim(),
            "inviteCode": invite_code.trim(),
        }))
        .send()
        .await
        .map_err(|e| format!("注册请求失败: {e}"))?;
    parse_response(resp).await
}

pub async fn login(
    client: &reqwest::Client,
    server_url: &str,
    username: &str,
    password: &str,
) -> Result<AuthResponse, String> {
    let base = normalize_server_url(server_url)?;
    let resp = client
        .post(format!("{base}/syremote/api/auth/login"))
        .json(&serde_json::json!({
            "username": username.trim(),
            "password": password,
        }))
        .send()
        .await
        .map_err(|e| format!("登录请求失败: {e}"))?;
    parse_response(resp).await
}

pub async fn change_password(
    client: &reqwest::Client,
    session: &AccountSession,
    current_password: &str,
    new_password: &str,
) -> Result<AuthResponse, String> {
    let base = normalize_server_url(&session.server_url)?;
    let resp = client
        .post(format!("{base}/syremote/api/auth/change-password"))
        .bearer_auth(&session.token)
        .json(&serde_json::json!({
            "currentPassword": current_password,
            "newPassword": new_password,
        }))
        .send()
        .await
        .map_err(|e| format!("修改密码请求失败: {e}"))?;
    parse_response(resp).await
}

#[derive(Deserialize)]
struct MeEnvelope {
    account: AccountInfo,
}

pub async fn fetch_me(
    client: &reqwest::Client,
    session: &AccountSession,
) -> Result<AccountInfo, String> {
    let base = normalize_server_url(&session.server_url)?;
    let resp = client
        .get(format!("{base}/syremote/api/auth/me"))
        .bearer_auth(&session.token)
        .send()
        .await
        .map_err(|e| format!("获取账号状态失败: {e}"))?;
    let env: MeEnvelope = parse_response(resp).await?;
    Ok(env.account)
}

pub async fn request_enroll_key(
    client: &reqwest::Client,
    session: &AccountSession,
) -> Result<EnrollKeyResponse, String> {
    let base = normalize_server_url(&session.server_url)?;
    let resp = client
        .post(format!("{base}/syremote/api/devices/enroll"))
        .bearer_auth(&session.token)
        .send()
        .await
        .map_err(|e| format!("申请设备入网凭据失败: {e}"))?;
    parse_response(resp).await
}

#[derive(Deserialize)]
struct DevicesEnvelope {
    devices: Vec<AccountDeviceInfo>,
}

pub async fn list_devices(
    client: &reqwest::Client,
    session: &AccountSession,
) -> Result<Vec<AccountDeviceInfo>, String> {
    let base = normalize_server_url(&session.server_url)?;
    let resp = client
        .get(format!("{base}/syremote/api/devices"))
        .bearer_auth(&session.token)
        .send()
        .await
        .map_err(|e| format!("获取设备列表失败: {e}"))?;
    let env: DevicesEnvelope = parse_response(resp).await?;
    Ok(env.devices)
}

#[derive(Deserialize)]
struct DeviceEnvelope {
    device: AccountDeviceInfo,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceExpectation {
    pub node_key: String,
    pub device_id: String,
    pub binding_generation: u64,
}

pub async fn rename_device(
    client: &reqwest::Client,
    session: &AccountSession,
    binding: &DeviceExpectation,
    node_id: u64,
    new_name: &str,
) -> Result<AccountDeviceInfo, String> {
    let base = normalize_server_url(&session.server_url)?;
    let resp = client
        .patch(format!("{base}/syremote/api/devices/{node_id}"))
        .bearer_auth(&session.token)
        .json(&serde_json::json!({ "displayName": new_name.trim(), "binding":binding }))
        .send()
        .await
        .map_err(|e| format!("重命名设备失败: {e}"))?;
    let env: DeviceEnvelope = parse_response(resp).await?;
    Ok(env.device)
}

pub async fn delete_device(
    client: &reqwest::Client,
    session: &AccountSession,
    binding: &DeviceExpectation,
    node_id: u64,
) -> Result<(), String> {
    let base = normalize_server_url(&session.server_url)?;
    let resp = client
        .delete(format!("{base}/syremote/api/devices/{node_id}"))
        .bearer_auth(&session.token)
        .json(&serde_json::json!({"binding":binding}))
        .send()
        .await
        .map_err(|e| format!("移除设备失败: {e}"))?;
    let _: serde_json::Value = parse_response(resp).await?;
    Ok(())
}

pub async fn assist_get_self(
    client: &reqwest::Client,
    session: &AccountSession,
    node_id: u64,
    node_key: &str,
) -> Result<AssistSelfResponse, String> {
    let base = normalize_server_url(&session.server_url)?;
    let mut url = Url::parse(&format!("{base}/syremote/api/assist/self"))
        .map_err(|e| format!("URL 构造失败: {e}"))?;
    {
        let mut pairs = url.query_pairs_mut();
        if node_id > 0 {
            pairs.append_pair("nodeId", &node_id.to_string());
        }
        if !node_key.trim().is_empty() {
            pairs.append_pair("nodeKey", node_key.trim());
        }
    }
    let resp = client
        .get(url)
        .bearer_auth(&session.token)
        .send()
        .await
        .map_err(|e| format!("获取远程协助信息失败: {e}"))?;
    parse_response(resp).await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AssistUpdate {
    pub assist_enabled: Option<bool>,
    pub refresh_code: bool,
    pub custom_code: Option<String>,
    pub expected_revision: Option<u64>,
}

pub async fn assist_update_config(
    client: &reqwest::Client,
    session: &AccountSession,
    node_id: u64,
    node_key: &str,
    update: AssistUpdate,
) -> Result<AssistSelfResponse, String> {
    let base = normalize_server_url(&session.server_url)?;
    let mut body = serde_json::to_value(update).map_err(|err| err.to_string())?;
    body["nodeId"] = node_id.into();
    body["nodeKey"] = node_key.trim().into();

    let resp = client
        .post(format!("{base}/syremote/api/assist/config"))
        .bearer_auth(&session.token)
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("更新远程协助设置失败: {e}"))?;
    parse_response(resp).await
}

pub async fn assist_connect(
    client: &reqwest::Client,
    session: &AccountSession,
    helper_node_id: u64,
    helper_node_key: &str,
    partner_id: &str,
    code: &str,
) -> Result<AssistConnectResponse, String> {
    let base = normalize_server_url(&session.server_url)?;
    let normalized_pid = normalize_partner_id(partner_id)?;
    let resp = client
        .post(format!("{base}/syremote/api/assist/connect"))
        .bearer_auth(&session.token)
        .json(&serde_json::json!({
            "helperNodeId": helper_node_id,
            "helperNodeKey": helper_node_key.trim(),
            "partnerId": normalized_pid,
            "code": code.trim(),
        }))
        .send()
        .await
        .map_err(|e| format!("发起远程协助失败: {e}"))?;
    parse_response(resp).await
}

pub async fn assist_revoke_grant(
    client: &reqwest::Client,
    session: &AccountSession,
    grant_id: u64,
) -> Result<(), String> {
    let base = normalize_server_url(&session.server_url)?;
    let resp = client
        .delete(format!("{base}/syremote/api/assist/grants/{grant_id}"))
        .bearer_auth(&session.token)
        .send()
        .await
        .map_err(|e| format!("断开远程协助失败: {e}"))?;
    let _: serde_json::Value = parse_response(resp).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn normalizes_urls_and_partner_ids() {
        assert_eq!(
            normalize_server_url(" https://hs.201807.xyz/ ").unwrap(),
            "https://hs.201807.xyz"
        );
        assert_eq!(
            normalize_server_url("http://127.0.0.1:8080/").unwrap(),
            "http://127.0.0.1:8080"
        );
        assert!(normalize_server_url("http://hs.201807.xyz").is_err());

        assert_eq!(normalize_partner_id("495 836 426").unwrap(), "495836426");
        assert_eq!(normalize_partner_id("495-836-426").unwrap(), "495836426");
        assert!(normalize_partner_id("12345").is_err());
    }

    #[test]
    fn session_persists_separately_and_masks_public_view() {
        let dir = tempdir().unwrap();
        let file = dir.path().join("account-session.json");
        let sess = AccountSession {
            server_url: "https://hs.example.com".into(),
            token: "secret-bearer-token".into(),
            username: "alice".into(),
            display_name: "Alice".into(),
            plan: "pro".into(),
            is_admin: false,
            must_change_password: false,
            headscale_user_id: 7,
        };
        save_session(&file, &sess).unwrap();
        let loaded = load_session(&file).unwrap();
        assert_eq!(loaded, sess);

        let public = PublicAccountSession::from(&loaded);
        assert!(public.logged_in);
        assert_eq!(public.username, "alice");
        assert_eq!(public.plan, "pro");
        let pub_json = serde_json::to_string(&public).unwrap();
        assert!(!pub_json.contains("secret-bearer-token"));

        let mut store = SessionStore::new(Some(loaded));
        let (rev, _) = store.snapshot();
        store.logout(&file).unwrap();
        assert!(!store.commit(&file, Some(rev), sess.clone()).unwrap());
        assert!(load_session(&file).is_none());
        let mut other = sess.clone();
        other.username = "bob".into();
        store.commit(&file, None, other.clone()).unwrap();
        assert!(!store.commit(&file, Some(rev), sess.clone()).unwrap());
        assert_eq!(load_session(&file), Some(other.clone()));
        assert!(store.commit(dir.path(), None, sess).is_err());
        assert_eq!(store.snapshot().1, Some(other));
        assert!(store.logout(dir.path()).is_err());
        assert!(store.snapshot().1.is_none());
        clear_session(&file).unwrap();
        assert!(load_session(&file).is_none());
    }
}
