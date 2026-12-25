# Notices

SyRemote combines two upstream projects into one application. Their code
remains under their own licenses; SyRemote as a whole is distributed under
AGPL-3.0 (see LICENSE).

- **tailremote** (https://github.com/LewisOrton/tailremote) — AGPL-3.0.
  The remote-desktop host and viewer. SyRemote builds the host from the
  xiaoguan521/tailremote fork; modifications are published in that fork.
- **Tailscale** (https://github.com/tailscale/tailscale) — BSD-3-Clause.
  The `tailscaled` daemon and `tailscale` CLI are bundled unmodified and
  run as a dedicated system service. Wintun (https://www.wintun.net) is
  bundled for the Windows TUN adapter under its own license terms.
- **Headscale** (https://github.com/juanfont/headscale) — BSD-3-Clause.
  Server-side control plane, deployed separately, not bundled in the client.
