# ROS Center · RouterOS Control Center

[中文](README.md) · A lightweight, dependency-free RouterOS multi-device control center: live traffic, topology, categorized config, quick setup and backup/restore. It talks to RouterOS over API (8728/8729); no scripts or containers are needed on the router.

> **v1.1.44 and earlier were Node.js. Starting with v2.0.0 the project is rewritten in Go** — a single binary with no Node runtime. Desktop builds and the Docker image share the same source.

## Screenshots

| Dashboard | Network topology |
| --- | --- |
| ![Dashboard](docs/screenshots/go-dashboard-en.png) | ![Topology](docs/screenshots/go-topology-en.png) |

| Quick setup (advanced templates) | Interfaces & addresses |
| --- | --- |
| ![Quick setup](docs/screenshots/go-quicksetup.png) | ![Interfaces](docs/screenshots/go-config.png) |

More screenshots: [docs/screenshots](docs/screenshots).

## Features

- **Multi-device**: switch from the top bar; add / edit / test devices; each device has its own connection and cache
- **Dashboard**: `monitor-traffic` streaming, trend charts, connection ranking, device health; drag-to-reorder and show/hide blocks
- **Traffic statistics**: reads real interface counters, accumulated per interface per day; survives PPPoE re-dials
- **Network topology**: auto-discovery via neighbours + DHCP, draggable layout, live rates, per-IP/MAC measurement
- **Categorized config**: interfaces, IP, DHCP, DNS, routes, firewall, WiFi, VPN, queues, users, scripts and more
- **Quick setup**: one-click internet setup; advanced templates for multi-WAN, VLAN + SSID, source NAT, auto re-dial, grouped SOCKS, DDNS and more
- **Backup & restore**: one-click backup/restore of WebUI settings and full RouterOS config
- **Bilingual & themes**: Chinese/English toggle, multiple colour schemes and light/dark/system modes
- **Security**: first-run administrator registration (no default account), session login, credentials encrypted with AES-256-GCM, SQLite storage

## WebUI API

Endpoints, authentication, parameters and response examples: [docs/API.md](docs/API.md).

## Quick start

```bash
mkdir ros-center && cd ros-center
curl -O https://raw.githubusercontent.com/BackspaceM/ros-center/main/docker-compose.yml
mkdir -p data && docker compose up -d
```

Open `http://<host-ip>:10086`, create the first administrator, then add your RouterOS under "Devices & firmware".

Desktop builds for macOS / Windows / Linux (single binary, no terminal window) are on [Releases](https://github.com/BackspaceM/ros-center/releases). Unzip and run — it starts a local service and opens your browser.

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

## License

MIT
