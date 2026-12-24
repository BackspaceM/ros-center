# ROS Center · RouterOS Control Center

[中文](README.md) · A lightweight, dependency-free RouterOS multi-device control center: live traffic, topology, categorized config, quick setup and backup/restore. It talks to RouterOS over API (8728/8729); standard deployments need no scripts or containers on the router, and running the container directly on RouterOS is also supported.

> **v1.1.44 and earlier were Node.js. Starting with v2.0.0 the project is rewritten in Go** — a single binary with no Node runtime. Desktop builds and the Docker image share the same source.
>
> Community: [GitHub](https://github.com/BackspaceM/ros-center) · [Gitee](https://gitee.com/backspace613/MikroTikPatch) · [Telegram channel](https://t.me/ros_center) (release notifications are posted automatically) · [Telegram group](https://t.me/c/5356650211)

## Screenshots

| Dashboard | Network topology |
| --- | --- |
| ![Dashboard](https://github.com/BackspaceM/ros-center/releases/download/v2.0.45/go-dashboard-en.png) | ![Topology](https://github.com/BackspaceM/ros-center/releases/download/v2.0.45/go-topology-en.png) |

| Quick setup (advanced templates) | Interfaces & addresses |
| --- | --- |
| ![Quick setup](https://github.com/BackspaceM/ros-center/releases/download/v2.0.45/go-quicksetup.png) | ![Interfaces](https://github.com/BackspaceM/ros-center/releases/download/v2.0.45/go-config.png) |

## Features

- **Multi-device**: switch from the top bar; add / edit / test devices; each device has its own connection and cache
- **Dashboard**: `monitor-traffic` streaming, trend charts, connection ranking, device health; compact, responsive layout
- **Traffic statistics**: reads real interface counters, accumulated per interface per day; survives PPPoE re-dials
- **Network topology**: auto-discovery via neighbours + DHCP, draggable layout, live rates, per-IP/MAC measurement
- **Categorized config**: interfaces, IP, DHCP, DNS, routes, firewall, WiFi, VPN, queues, users, scripts and more
- **Quick setup**: one-click internet setup; advanced templates for multi-WAN, VLAN + SSID, source NAT, auto re-dial, grouped SOCKS, DDNS and more
- **Backup & restore**: one-click backup/restore of WebUI settings and full RouterOS config
- **Bilingual & themes**: Chinese/English toggle, multiple colour schemes and light/dark/system modes
- **Updates & notifications**: server-side automatic check every 24 hours, manual confirmation required to apply, optional HTTP proxy; release notices are pushed to the Telegram channel
- **About & community**: in-app "UI → About" page with version status, source repositories and community links
- **Commercial licensing**: offline Ed25519 signature activation, machine ID bound to the persistent ID on the `data` volume, capability tiers (Standard / Pro / Enterprise); upgrading the image or recreating the container keeps the activation
- **Security**: first-run administrator registration (no default account), session login, credentials encrypted with AES-256-GCM, SQLite storage

## WebUI API

Endpoints, authentication, parameters and response examples: [docs/API.md](docs/API.md).

## Quick start

```bash
mkdir ros-center && cd ros-center
curl -O https://raw.githubusercontent.com/BackspaceM/ros-center/main/docker-compose.yml
mkdir -p data && docker compose up -d
```

Open `http://<host-ip>:10086`:

1. **Activate your license**: the first visit shows the license gate. Copy the machine code displayed there, request a matching License from the administrator, paste it and click "Activate". Activation works fully offline, then continues to administrator registration.
2. **Create the administrator**: no default account — register the first admin, then add your RouterOS under "Devices & firmware".

The machine code is stored in `data/secret/machine-id` and persists with the `data` volume. Backing up/restoring the whole `data` directory or recreating the container with the same volume keeps the activation; switching to a new data volume or migrating the environment requires a re-issued License.

Desktop builds for macOS / Windows / Linux (single binary, no terminal window) are on [Releases](https://github.com/BackspaceM/ros-center/releases). Unzip and run — it starts the service and opens `http://127.0.0.1:10086`; it listens on all interfaces by default so other LAN devices can use `http://<host-ip>:10086` (set `HOST=127.0.0.1` for localhost-only). On Windows, running `install-service.bat` as Administrator also opens inbound TCP 10086 (WebUI) and UDP 2055 / 37008 (IPFIX / TZSP collection).

## One-click deploy on RouterOS (advanced)

If your RouterOS is **x86_64 (CHR or x86 hardware) and ≥ 7.24**, you can run ROS Center directly on the router without a separate Docker host:

1. Download `ros-center-setup.rsc` and `ros-center-ros.tar` (offline image, no Docker Hub access needed) from [Releases](https://github.com/BackspaceM/ros-center/releases/latest).
2. In WinBox → **Files**, drag both files into the router root.
3. Run in the terminal:

```routeros
/import file=ros-center-setup.rsc
```

The script auto-detects your LAN bridge, gateway and a free IP, creates the container with `ros-center/data` mounted, points IPFIX (2055) and TZSP (37008) collectors at it, and prints the access URL (e.g. `ros-center installed: http://10.0.0.240:10086`). **Re-importing upgrades** the container while keeping the data volume and your license.

You can also skip WinBox and fetch the files from the ROS terminal (GitHub may be unreachable in mainland China — swap in a mirror URL if needed):

```routeros
/tool/fetch url=https://github.com/BackspaceM/ros-center/releases/latest/download/ros-center-setup.rsc dst-path=ros-center-setup.rsc
/tool/fetch url=https://github.com/BackspaceM/ros-center/releases/latest/download/ros-center-ros.tar dst-path=ros-center-ros.tar
/import file=ros-center-setup.rsc
```

**Two prerequisites**: (1) enabling container mode for the first time requires `/system/device-mode/update container=yes` and **one cold reboot of the router** (the script runs the update and tells you to reboot; it never reboots automatically); (2) RouterOS containers have no dockerd, so in-app "one-click image update" is unavailable — upgrade by re-importing the newer script and offline tar.

> Licensing: a fresh container generates a new machine code. To keep your existing License, copy `data/secret/machine-id` and `data/secret/license.txt` into `ros-center/data/secret/` on the router.

## RouterOS preparation

A read-only account is enough for monitoring:

```routeros
/user group add name=webui policy=read,api
/user add name=webui group=webui password=change-me
/ip service set api address=10.0.0.0/24
/ip firewall filter add chain=input protocol=tcp dst-port=8728 src-address=10.0.0.0/24 action=accept place-before=0
```

Grant only the required menus to accounts that need write access; never use a full-privilege account.

## FAQ

### Why don't the up/down totals in "Traffic Recognition" and "Traffic Stats" match?

They are **two independent collectors with different scopes**, so they are not expected to be exactly equal — as a rule, **Traffic Stats ≥ Traffic Recognition**:

| Aspect | Traffic Stats | Traffic Recognition (DPI) |
| --- | --- | --- |
| Source | RouterOS `/interface` `rx-byte` / `tx-byte` counter deltas (real values, no estimation) | RouterOS IPFIX (2055) + TZSP sniffing (37008) packets |
| Scope | **All bytes** passing through the selected interface(s) | **Unicast bidirectional flows** attributable to a LAN client |
| Direction | rx = download, tx = upload (interface view) | up = LAN→WAN, down = WAN→LAN (client view) |
| Time range | Today / week / month / year / all-time | Today / week / month |

The gap comes from:

- **Traffic Stats includes traffic DPI ignores**: LAN-to-LAN transfers, multicast / broadcast, and flows not attributable to any single client still count toward the interface counter, but never enter DPI statistics;
- **Proxy de-duplication**: with mihomo / Clash enabled, proxied traffic is excluded from IPFIX and reported via the Clash API instead (to avoid double counting); the two reporting cadences can drift briefly;
- **Collection method**: interface counters accumulate continuously on the router and are precise; DPI relies on UDP packet capture, so IPFIX export timeouts, dropped packets, and service-restart gaps all reduce its totals;
- **Collector target**: auto-detected as the local LAN IPv4 by default. For remote RouterOS devices, set "Traffic collector target" in Edit device to a routable IPv4 (public IP or WireGuard tunnel address; hostnames are not supported) — configured per device;
- **Different direction viewpoint**: DPI is client-centric (LAN→WAN = up), Traffic Stats is interface-centric (rx in / tx out). With 1:1 NAT they roughly correspond; multi-WAN, port forwarding, and proxy setups introduce differences;
- **Time boundaries and retention**: Traffic Stats uses the host's local timezone and keeps historical hourly buckets; DPI buckets by its own timezone, and `traffic_day` is pruned at the retention limit, leaving only today / week / month.

In short: **Traffic Stats answers "how many bytes passed through this interface in total", while Traffic Recognition answers "of those, how much belongs to which client and which app"** — the former is the link total, the latter an identifiable subset, so a mismatch is expected.

## Security notes

API (8728) is plain text by default — use it only on a trusted LAN, and enable API-SSL (8729) with a certificate for public networks. Put an HTTPS reverse proxy in front before exposing the WebUI to the internet. `data/` holds all settings and statistics: persist it and restrict its permissions.

The data directory is organized by purpose and legacy files are migrated on startup; the backup format is unchanged:

```
data/
  config/     # devices, topology, settings, backup config JSON
  state/      # update, backup and link-quality state
  secret/     # session and encryption keys
  db/         # ros-center.db / metrics.db / dpi.db with WAL and SHM
  libraries/  # downloaded sources: libraries/<id>/, ASN in libraries/asn/
  dpi-icons/  # application icons
  archive/    # one-time migrated legacy files (*.migrated)
```

If a source file under `libraries/` is deleted on the host, entries remain in the database but the Identification rules page shows a "File missing" badge. Re-download to restore it.

## Acknowledgements

The built-in DPI application signatures and category structure were inspired by [suyijun8182/ros-dpi](https://github.com/suyijun8182/ros-dpi), whose aggregated `apps.yaml` / `apps_v2fly.yaml` rule format is also supported. The rule files under `data/rules/` come from that project (MIT license). Thanks to the author.

## License & activation

The source code is published under the MIT license; official pre-built binaries and Docker images use commercial licensing and require a License matching the machine ID of your `data` volume. Licenses are offline Ed25519 signatures, the public key is compiled into the binary, and the signing private key is never distributed with the repository. For commercial licensing or renewal, contact the author via [GitHub Issues](https://github.com/BackspaceM/ros-center/issues) or Telegram.
