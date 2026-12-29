use crate::core::tailscale::TailscaleStatus;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

pub const DEFAULT_RELAY_LIMIT_MB: u64 = 200;
pub const DEFAULT_RELAY_LIMIT_BYTES: u64 = DEFAULT_RELAY_LIMIT_MB * 1024 * 1024;

pub fn resolve_relay_limit_bytes() -> u64 {
    if let Ok(raw) = std::env::var("SYREMOTE_RELAY_LIMIT_MB") {
        if let Ok(mb) = raw.trim().parse::<f64>() {
            if mb.is_finite() && mb > 0.0 {
                return (mb * 1024.0 * 1024.0).round() as u64;
            }
        }
    }
    DEFAULT_RELAY_LIMIT_BYTES
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaPersistedState {
    #[serde(default)]
    pub server_managed: bool,
    #[serde(default)]
    pub node_id: String,
    #[serde(default = "default_limit_bytes")]
    pub limit_bytes: u64,
    #[serde(default)]
    pub relay_bytes_used: u64,
    #[serde(default)]
    pub direct_bytes_used: u64,
    #[serde(default)]
    pub expired: bool,
    #[serde(default)]
    pub expired_at: String,
    #[serde(default)]
    pub updated_at: String,
}

fn default_limit_bytes() -> u64 {
    DEFAULT_RELAY_LIMIT_BYTES
}

impl QuotaPersistedState {
    fn normalized(mut self, limit_bytes: u64) -> Self {
        let limit = if limit_bytes > 0 {
            limit_bytes
        } else {
            DEFAULT_RELAY_LIMIT_BYTES
        };
        self.node_id = self.node_id.trim().to_string();
        self.limit_bytes = limit;
        if self.relay_bytes_used >= limit {
            self.expired = true;
        }
        self
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerQuota {
    pub used_bytes: u64,
    pub limit_bytes: u64,
    pub metered: bool,
    pub blocked: bool,
    pub generation: u64,
    pub action: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaSnapshot {
    pub server_managed: bool,
    pub server_status: Option<ServerQuota>,
    pub node_id: String,
    pub limit_bytes: u64,
    pub relay_bytes_used: u64,
    pub direct_bytes_used: u64,
    pub remaining_bytes: u64,
    pub percent: f64,
    pub expired: bool,
    pub expired_at: String,
    pub updated_at: String,
    pub active_direct_peers: usize,
    pub active_relayed_peers: usize,
}

#[derive(Debug, Clone)]
pub struct QuotaUpdate {
    pub changed: bool,
    pub added_relay_bytes: u64,
    pub added_direct_bytes: u64,
    pub newly_expired: bool,
    pub should_enforce_expiry: bool,
    pub snapshot: QuotaSnapshot,
}

#[derive(Debug, Clone, Copy)]
struct PeerBaseline {
    rx: u64,
    tx: u64,
}

#[derive(Debug)]
pub struct RelayQuotaTracker {
    file_path: Option<PathBuf>,
    limit_bytes: u64,
    state: QuotaPersistedState,
    server_status: Option<ServerQuota>,
    peer_baselines: HashMap<String, PeerBaseline>,
    active_direct_peers: usize,
    active_relayed_peers: usize,
}

impl RelayQuotaTracker {
    pub fn new(file_path: Option<PathBuf>, limit_bytes: u64) -> Self {
        let limit = if limit_bytes > 0 {
            limit_bytes
        } else {
            DEFAULT_RELAY_LIMIT_BYTES
        };
        let state = file_path
            .as_deref()
            .and_then(load_state)
            .unwrap_or_else(|| QuotaPersistedState {
                node_id: String::new(),
                server_managed: false,
                limit_bytes: limit,
                relay_bytes_used: 0,
                direct_bytes_used: 0,
                expired: false,
                expired_at: String::new(),
                updated_at: String::new(),
            })
            .normalized(limit);

        Self {
            file_path,
            limit_bytes: limit,
            state,
            server_status: None,
            peer_baselines: HashMap::new(),
            active_direct_peers: 0,
            active_relayed_peers: 0,
        }
    }

    // Only the authenticated directory can select the authority. A missing
    // ledger sample does not make a server-controlled node locally metered.
    pub fn set_authority(&mut self, node: &str, source: &str, report: Option<ServerQuota>) {
        if node.is_empty() || self.state.node_id != node || !matches!(source, "server" | "local") {
            return;
        }
        let managed = source == "server";
        if self.state.server_managed != managed {
            self.state.server_managed = managed;
            self.peer_baselines.clear();
            self.persist();
        }
        self.server_status = if managed { report } else { None };
    }

    pub fn snapshot(&self) -> QuotaSnapshot {
        let (used, limit) = if self.state.server_managed {
            self.server_status
                .as_ref()
                .map_or((0, 0), |q| (q.used_bytes, q.limit_bytes))
        } else {
            (self.state.relay_bytes_used, self.state.limit_bytes)
        };
        let remaining_bytes = limit.saturating_sub(used);
        let percent = if limit > 0 {
            let pct = (used as f64 / limit as f64) * 100.0;
            (pct.min(100.0) * 10.0).round() / 10.0
        } else {
            0.0
        };

        QuotaSnapshot {
            node_id: self.state.node_id.clone(),
            limit_bytes: limit,
            relay_bytes_used: used,
            direct_bytes_used: self.state.direct_bytes_used,
            remaining_bytes,
            percent,
            server_managed: self.state.server_managed,
            server_status: self.server_status.clone(),
            expired: !self.state.server_managed && self.state.expired,
            expired_at: self.state.expired_at.clone(),
            updated_at: self.state.updated_at.clone(),
            active_direct_peers: self.active_direct_peers,
            active_relayed_peers: self.active_relayed_peers,
        }
    }

    fn persist(&mut self) {
        self.state.updated_at = Utc::now().to_rfc3339();
        if let Some(path) = &self.file_path {
            if let Some(parent) = path.parent() {
                let _ = fs::create_dir_all(parent);
            }
            if let Ok(mut json) = serde_json::to_string_pretty(&self.state) {
                json.push('\n');
                let _ = fs::write(path, json);
            }
        }
    }

    pub fn reset_for_new_enrollment(&mut self, node_id: &str) -> QuotaSnapshot {
        self.peer_baselines.clear();
        self.server_status = None;
        self.active_direct_peers = 0;
        self.active_relayed_peers = 0;
        self.state = QuotaPersistedState {
            node_id: node_id.trim().to_string(),
            server_managed: false,
            limit_bytes: self.limit_bytes,
            relay_bytes_used: 0,
            direct_bytes_used: 0,
            expired: false,
            expired_at: String::new(),
            updated_at: String::new(),
        }
        .normalized(self.limit_bytes);
        self.persist();
        self.snapshot()
    }

    pub fn ingest_status(&mut self, status: &TailscaleStatus) -> QuotaUpdate {
        let mut changed = false;

        if let Some(self_node) = &status.self_node {
            let self_id = self_node.id.trim();
            if !self_id.is_empty() {
                if self.state.node_id.is_empty() {
                    self.state.node_id = self_id.to_string();
                    changed = true;
                } else if self.state.node_id != self_id {
                    self.reset_for_new_enrollment(self_id);
                    changed = true;
                }
            }
        }

        let mut added_relay_bytes: u64 = 0;
        let mut added_direct_bytes: u64 = 0;
        let mut active_direct = 0usize;
        let mut active_relayed = 0usize;

        for peer in &status.peers {
            let key = if !peer.id.is_empty() {
                peer.id.clone()
            } else if !peer.dns_name.is_empty() {
                peer.dns_name.clone()
            } else if !peer.host_name.is_empty() {
                peer.host_name.clone()
            } else {
                continue;
            };

            if peer.online && peer.active {
                if peer.is_direct == Some(true) {
                    active_direct += 1;
                } else if peer.is_direct == Some(false) {
                    active_relayed += 1;
                }
            }

            let Some(prev) = self.peer_baselines.get(&key).copied() else {
                self.peer_baselines.insert(
                    key,
                    PeerBaseline {
                        rx: peer.rx_bytes,
                        tx: peer.tx_bytes,
                    },
                );
                continue;
            };

            let delta_rx = if peer.rx_bytes >= prev.rx {
                peer.rx_bytes - prev.rx
            } else {
                peer.rx_bytes
            };
            let delta_tx = if peer.tx_bytes >= prev.tx {
                peer.tx_bytes - prev.tx
            } else {
                peer.tx_bytes
            };
            let delta_total = delta_rx.saturating_add(delta_tx);

            self.peer_baselines.insert(
                key,
                PeerBaseline {
                    rx: peer.rx_bytes,
                    tx: peer.tx_bytes,
                },
            );

            if delta_total > 0 {
                if peer.is_direct == Some(true) {
                    added_direct_bytes = added_direct_bytes.saturating_add(delta_total);
                } else if peer.is_direct == Some(false) && !self.state.server_managed {
                    added_relay_bytes = added_relay_bytes.saturating_add(delta_total);
                }
            }
        }

        self.active_direct_peers = active_direct;
        self.active_relayed_peers = active_relayed;

        if added_direct_bytes > 0 {
            self.state.direct_bytes_used = self
                .state
                .direct_bytes_used
                .saturating_add(added_direct_bytes);
            changed = true;
        }
        if added_relay_bytes > 0 {
            self.state.relay_bytes_used = self
                .state
                .relay_bytes_used
                .saturating_add(added_relay_bytes);
            changed = true;
        }

        let mut newly_expired = false;
        if !self.state.expired && self.state.relay_bytes_used >= self.state.limit_bytes {
            self.state.expired = true;
            self.state.expired_at = Utc::now().to_rfc3339();
            newly_expired = true;
            changed = true;
        }

        if changed {
            self.persist();
        }

        let running = status.backend_state == "Running";
        let should_enforce_expiry = !self.state.server_managed && self.state.expired && running;

        QuotaUpdate {
            changed,
            added_relay_bytes,
            added_direct_bytes,
            newly_expired,
            should_enforce_expiry,
            snapshot: self.snapshot(),
        }
    }
}

fn load_state(path: &Path) -> Option<QuotaPersistedState> {
    let raw = fs::read_to_string(path).ok()?;
    serde_json::from_str::<QuotaPersistedState>(&raw).ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::tailscale::NodeInfo;
    use tempfile::tempdir;

    fn make_peer(id: &str, is_direct: bool, rx: u64, tx: u64) -> NodeInfo {
        NodeInfo {
            id: id.into(),
            public_key: String::new(),
            host_name: id.into(),
            dns_name: format!("{id}.tailnet.internal"),
            os: "windows".into(),
            online: true,
            active: true,
            ips: vec!["100.64.0.2".into()],
            ipv4: "100.64.0.2".into(),
            ipv6: String::new(),
            relay: "hkg".into(),
            cur_addr: if is_direct {
                "1.2.3.4:41641".into()
            } else {
                String::new()
            },
            is_direct: Some(is_direct),
            rx_bytes: rx,
            tx_bytes: tx,
            last_seen: String::new(),
            exit_node_option: false,
            exit_node: false,
            tags: vec![],
        }
    }

    fn make_status(self_id: &str, peers: Vec<NodeInfo>) -> TailscaleStatus {
        TailscaleStatus {
            backend_state: "Running".into(),
            self_node: Some(make_peer(self_id, true, 0, 0)),
            peers,
            cert_domains: vec![],
            health: vec![],
        }
    }

    #[test]
    fn direct_traffic_is_free_and_relay_traffic_expires_at_limit() {
        let dir = tempdir().unwrap();
        let file = dir.path().join("quota.json");
        let mut tracker = RelayQuotaTracker::new(Some(file.clone()), 1_000);

        // Baseline tick
        let u0 = tracker.ingest_status(&make_status(
            "self-1",
            vec![
                make_peer("p-direct", true, 100, 100),
                make_peer("p-relay", false, 50, 50),
            ],
        ));
        assert!(!u0.should_enforce_expiry);
        assert_eq!(u0.snapshot.relay_bytes_used, 0);

        // Huge direct traffic never counts against relay quota
        let u1 = tracker.ingest_status(&make_status(
            "self-1",
            vec![
                make_peer("p-direct", true, 50_100, 50_100),
                make_peer("p-relay", false, 50, 50),
            ],
        ));
        assert_eq!(u1.added_direct_bytes, 100_000);
        assert_eq!(u1.added_relay_bytes, 0);
        assert!(!u1.snapshot.expired);

        // Relayed traffic crosses 1,000 byte limit -> expires
        let u2 = tracker.ingest_status(&make_status(
            "self-1",
            vec![
                make_peer("p-direct", true, 50_100, 50_100),
                make_peer("p-relay", false, 650, 550),
            ],
        ));
        assert_eq!(u2.added_relay_bytes, 1_100);
        assert!(u2.newly_expired);
        assert!(u2.should_enforce_expiry);
        assert!(u2.snapshot.expired);

        // Reloading from disk preserves expired state
        let reloaded = RelayQuotaTracker::new(Some(file), 1_000);
        assert!(reloaded.snapshot().expired);
    }

    #[test]
    fn new_node_id_resets_quota() {
        let mut tracker = RelayQuotaTracker::new(None, 500);
        tracker.ingest_status(&make_status("node-a", vec![make_peer("p", false, 0, 0)]));
        let exp = tracker.ingest_status(&make_status("node-a", vec![make_peer("p", false, 600, 0)]));
        assert!(exp.snapshot.expired);

        let fresh = tracker.ingest_status(&make_status("node-b", vec![make_peer("p", false, 10, 0)]));
        assert!(!fresh.snapshot.expired);
        assert_eq!(fresh.snapshot.relay_bytes_used, 0);
    }

    #[test]
    fn server_quota_never_triggers_local_logout() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("quota.json");
        let mut q = RelayQuotaTracker::new(Some(path.clone()), 100);
        q.ingest_status(&make_status("me", vec![make_peer("p", false, 0, 0)]));
        let mut unknown = make_peer("p", false, 1000, 0);
        unknown.is_direct = None;
        assert_eq!(
            q.ingest_status(&make_status("me", vec![unknown]))
                .added_relay_bytes,
            0
        );
        q.set_authority(
            "me",
            "server",
            Some(ServerQuota {
                used_bytes: 500,
                limit_bytes: 500,
                metered: true,
                blocked: true,
                generation: 1,
                action: "deny-relay".into(),
            }),
        );
        assert_eq!(q.snapshot().limit_bytes, 500);
        assert!(!q.snapshot().expired);
        let mut q = RelayQuotaTracker::new(Some(path), 100);
        assert!(q.snapshot().server_managed);
        q.ingest_status(&make_status("me", vec![make_peer("p", false, 0, 0)]));
        let sample = q.ingest_status(&make_status("me", vec![make_peer("p", false, 500, 0)]));
        assert!(!sample.should_enforce_expiry);
        assert_eq!(sample.added_relay_bytes, 0);
        q.set_authority("me", "local", None);
        assert!(!q.snapshot().server_managed);
    }
}
