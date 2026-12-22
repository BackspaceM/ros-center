# ROS Center WebUI HTTP API

本文档描述 **v2.0.11** WebUI 实际使用的 HTTP 接口，基于后端 `internal/api/*.go` 的 handler 与前端 `data/public/*.js` 的调用点整理。所有响应均为 `application/json; charset=utf-8`（二进制接口除外）。

## 1. 通用约定

- Base URL：`http://<host>:10086`（默认端口 10086）。
- 请求体：除特殊说明外均为 JSON object。本文中的字段名区分大小写。
- 时间：时间戳 `ts` 一般为**毫秒**；`expiresIn` 使用 Go duration 字符串（如 `720h`）。
- 设备范围：大部分数据接口支持 `?device=<id>`（或 body 中 `device` / `deviceId`），不传时服务端使用当前激活设备。带 `?device=` 的请求会校验账号的设备范围，越界返回 403。
- 错误：
  - `401`：`{"error":"Unauthorized","loginRequired":true}`（未登录）
  - `403`：`{"error":"权限不足 / insufficient capability: <cap>"}` 或设备越界
  - `400`：`{"error":"..."}`（参数/校验失败）
  - `501`：`{"ok":false,"error":"接口尚未实现 / not implemented","path":"..."}`（路径已匹配 `/api/` 但无 handler）

### 认证

公开端点（无需登录）：`GET /api/health`、`GET /api/auth`、`POST /api/setup/register`、`POST /api/login`、`POST /api/login/2fa`。其余 `/api/*` 必须满足以下任一身份：

| 方式 | 说明 |
| --- | --- |
| Session Cookie | `POST /api/login`（+ 可选 `POST /api/login/2fa`）成功后由服务端写入 `HttpOnly` Cookie；浏览器 WebUI 使用此方式。 |
| HTTP Basic | `Authorization: Basic base64(user:password)`，按账号密码校验。 |
| Bearer API Token | `Authorization: Bearer rc_xxx`，令牌由 `POST /api/api-tokens` 创建；创建时一次性明文返回，之后只显示前缀。 |

未启用鉴权时（`auth_disabled=1`）所有 `/api/*` 可直接访问，当前用户按 `admin` 处理。

### 能力（capability）

接口按 `routeCaps` 校验能力；拥有 `users:manage` 的账号可绕过全部能力检查。常用能力：

- `view`：读取状态、配置、拓扑、日志等
- `config:write`：写 RouterOS 配置、更新设置、网管动作
- `device:manage`：设备增删改、连接测试
- `device:backup`：创建/下载/删除备份、WebUI 备份还原
- `quicksetup:apply`：执行快速配置
- `update:apply`：应用自更新
- `audit:view`：查看审计日志
- `users:manage`：用户/组/令牌管理（同时为超级权限）
- `secrets:view`：2FA 密钥设置

## 2. 认证与会话

| 方法 / 路径 | 参数 | 响应关键字段 |
| --- | --- | --- |
| `GET /api/health` | 无 | `ok`, `app:"ros-center-go"`, `version`, `ts` |
| `GET /api/auth` | 无 | `enabled`, `authenticated`, `setupRequired`, `user`, `role`, `caps[]`, `groups[]`, `devices`, `users[]` |
| `POST /api/setup/register` | `user`, `password`（≥8 位；仅首次可用，否则 409） | `ok`, `user` |
| `POST /api/login` | `user`, `password` | 成功：`ok`, `user`；开启 2FA：`ok:false`, `need2fa:true`, `pending`（10 分钟有效）；未启用鉴权：`ok:true`, `enabled:false` |
| `POST /api/login/2fa` | `pending`, `code`（6 位 TOTP） | `ok`, `user` |
| `POST /api/logout` | 无 | `ok:true`（吊销会话、清 Cookie） |

示例：

```bash
curl -c cookies.txt -H 'Content-Type: application/json' \
  -d '{"user":"admin","password":"..."}' http://127.0.0.1:10086/api/login
curl -b cookies.txt 'http://127.0.0.1:10086/api/status'
```

## 3. 状态与实时监控

| 方法 / 路径 | 参数 | 响应关键字段 | 能力 |
| --- | --- | --- | --- |
| `GET /api/status` | `device` | `devices`, `connected`, `offline`, `demo`, `version`, `go`, `time` | `view` |
| `GET /api/devices` | 无 | `devices[]`（`id`,`name`,`host`,`port`,`user`,`hasPassword`,`tls`,`demo`,`enabled`,`mode`,`status{...}`）, `activeId`, `selected`, `webPort`, `hostPort` | `view` |
| `GET /api/snapshot` | `device` / `deviceId` | `deviceId`,`deviceName`,`host`,`ts`,`mode`,`uptime`,`error`,`ifaces[]`,`resource`,`connections{v4,v6,total,tcp,udp}`,`history[]`,`resourceHistory[]`,`dataReal`,`streaming`,`interval:1000` | `view` |
| `GET /api/history` | `range=1h\|24h\|7d\|30d`, `device` | `points[{ts,rx,tx,per{iface:{rx,tx}}}]`, `resource[{ts,cpu,free,total}]`, `range`, `updatedAt` | `view` |
| `GET /api/usage` | `range=today\|week\|month\|year\|total`, `device` | `today/week/month/year/total/yesterday{rx,tx}`, `compare{}`, `rate{rx,tx,real}`, `peak{}`, `peaks{}`, `series{}`, `detail[]`, `interfaces[]`, `resets`, `gaps`, `source`, `dataReal` | `view` |
| `POST /api/usage` | `interfaces[]`（≤64） | 同 `/api/usage` 的 today 汇总 + `ok`（`range` 字段被忽略） | `config:write` |
| `GET /api/ip-rates` | `device` | `ok`, `rows[{id,name,ip,ips,mac,rxBps,txBps,rx4Bps,tx4Bps,rx6Bps,tx6Bps,rxBytes,txBytes,connections,ts}]`, `interval:1500`, `dataReal` | `view` |
| `GET /api/link-quality` | `mode=netwatch\|icmp\|legacy`, `targets=host\|label,...`（≤5）, `device` | `ok`, `ts`, `mode`, `rows[{host,label,avg,jitter,loss,error?,nwStatus?,source,state}]` | `view` |
| `GET /api/dhcp/leases` | `device` | `deviceId`, `leases[]`, `counts{total,bound,waiting,dynamic,matched}`, `updatedAt`, `error?` | `view` |
| `GET /api/schema` | 无 | `data/catalog.json` 原文：`groups`, `sections`, `sectionMap` | `view` |
| `GET /api/config` | `section=<key>`, `device` | `deviceId`, `rows[]`, `section`, `demo?`, `offline?`, `error?` | `view` |
| `POST /api/config` | `section`, `action=add\|set\|enable\|disable\|remove\|run`, `ids[]`, `values{}`, `device` | `ok`, `changed`, `deviceId`, `id?`（add）, `demo?` | `config:write` |

`section` 可用值见 [第 8 节](#8-apiconfigsection-可用值)。虚拟 section（如 `dashboard`、`trafficStats`、`quickSetup`）没有 RouterOS 表路径，仅用于前端页面组织。

## 4. 设备与配置动作

| 方法 / 路径 | 参数 | 响应关键字段 | 能力 |
| --- | --- | --- | --- |
| `POST /api/devices` | `name`,`host`,`port`,`user`,`password`,`tls`,`demo`,`enabled` | 同 `GET /api/devices` | `device:manage` |
| `POST /api/devices/test` | `host`,`port`(默认 8728),`user`,`password`,`tls` | `ok`,`resource[]`；失败 `ok:false`,`error` | `device:manage` |
| `POST /api/devices/<id>/active\|enable\|disable\|reconnect\|edit` | `edit` 支持 `name`,`host`,`port`,`user`,`password`,`tls`,`demo`,`enabled` 增量；其余无 body | 设备列表；`reconnect` 另含 `ok`,`status` | `device:manage` |
| `DELETE /api/devices/<id>` | 无（至少保留一台） | 设备列表 | `device:manage` |
| `GET /api/settings` | `device` | `host`,`port`,`user`,`tls`,`demo`,`mode`,`connected`,`error`,`hostPort` | 仅登录 |
| `POST /api/settings` | `host`,`port`,`user`,`password`,`tls`,`demo` | `ok`,`host`,`port`,`user`,`tls`,`mode`,`connected:false` | `config:write` |
| `GET /api/data-policy` | 无 | `policy`,`keepDays`,`stats[]` | 仅登录 |
| `POST /api/data-policy` | `action:"clear-data"` + `deviceId`；或 `policy=day\|week\|month\|year\|forever`,`keepDays` | `ok`,`deleted?` 或 `ok`,`policy`,`keepDays` | `config:write` |
| `POST /api/action` | `action=reboot\|shutdown\|fwCheck\|fwInstall\|backup\|ping\|log-clear`,`device`,`params{name,address}` | `ok`,`action?`；`fwCheck` 返回 `installedVersion`,`latestVersion`,`status`,`available`,`checking`；`backup` 返回 `name`；`ping` 返回 `rows[]` | `config:write` |
| `POST /api/link-quality/netwatch` | `targets[{host,label}]`（≤5）,`interval`（如 `1m`）,`device` | `ok`,`added`,`updated`,`removed`,`total`,`interval` | `config:write` |
| `POST /api/wifi/scan` | `interface`（必填）,`duration`（3–15s，默认 5）,`device` | `ok`,`interface`,`duration`,`rows[]`；失败 `ok:false`,`error` | `view` |
| `POST /api/routeros/import-file` | `file`（flash 中 `.rsc`）,`device` | `ok`,`file`,`rollback`（导入前自动备份名） | `config:write` |

## 5. 快速配置

| 方法 / 路径 | 参数 | 响应关键字段 | 能力 |
| --- | --- | --- | --- |
| `POST /api/quicksetup/preview` | 见下方字段表 | `ok`,`summary[]`,`warnings[]`,`steps`,`script`（密码打码） | `view` |
| `POST /api/quicksetup/script` | 同上 | `ok`,`name:"ros-center-quicksetup"`,`script`,`warnings[]` | `config:write` |
| `POST /api/quicksetup/apply` | 同上 + `device`,`newUser`,`newPassword` | `ok`,`executed`,`removed`,`skipped`,`credentialsSynced`,`errors[]`,`warnings[]`,`summary[]`,`script`；demo 另含 `simulated` | `quicksetup:apply` |

后端脚本生成器读取的字段：`identity`, `ip`, `interface`, `gateway`, `dns`, `dhcpServer`, `dhcpInterface`, `dhcpClient`, `wanInterface`, `firewall`, `newUser`, `newPassword`。前端进阶模板还会发送 `mode`, `lanInterface`, `createBridge`, `bridgePorts`, `lanCidr`, `poolStart`, `poolEnd`, `dnsForClients`, `customClientDns`, `domain`, `leaseTime`, `dhcpOptionSet`, `pppoe{}`, `wan{}`, `static{}`, `managementSources`, `services{}`, `admin{}`, `clean` 等字段；其中部分尚未被后端脚本生成器消费（见 [第 9 节](#9-已知的前后端字段差异)）。

## 6. 拓扑与图标

| 方法 / 路径 | 参数 | 响应关键字段 | 能力 |
| --- | --- | --- | --- |
| `GET /api/topology` | `device` | `deviceId`,`auto[]`,`custom[]`,`leases[]`,`discovery{ok,notes,counts}`,`updatedAt`,`demo` | 仅登录 |
| `POST /api/topology` | `nodes[]`，节点含 `id`,`name`,`type`,`ip`,`mac`,`parent`,`parentPort`,`iface`,`ipRate`,`anim`,`deleted`,`note`,`x`,`y`,`order`,`icon`,`calcFrom[]`,`ports[]` | `ok`,`nodes[]`,`count` | `config:write` |
| `GET /api/topology/icons` | 无 | `icons[{name,url,label,sha256,size,mtime,usedBy[],managed}]`,`dir` | 仅登录 |
| `POST /api/topology/icon` | `data`(data URL，≤900KB),`label`,`fileName` | `ok`,`reused`,`name`,`url`,`label`,`icons[]` | `config:write` |
| `POST /api/topology/icon/rename` | `name`,`label` | `ok`,`name`,`label`,`icons[]` | `config:write` |
| `POST /api/topology/icon/delete` | `name`,`force` | `ok`,`name`,`clearedNodes`,`icons[]`；被引用且未 `force` 时 409 + `usedBy[]` | `config:write` |
| `GET /api/topology/icon/<name>` | 文件名（路径） | 图片二进制；哈希文件名带长缓存，SVG 带 CSP | 仅登录 |

## 7. 备份、更新、账户与安全

### 备份 / 还原

| 方法 / 路径 | 参数 | 响应关键字段 | 能力 |
| --- | --- | --- | --- |
| `GET /api/backup/config` | 无 | `name`,`ok` | 仅登录 |
| `POST /api/backup/config` | `name` | `ok`,`name` | `config:write` |
| `GET /api/backup/status` | `device` | `ok`,`deviceId`,`status{name,at,location,demo}` | `view` |
| `GET /api/backup/files` | `device` | `deviceId`,`files[{name,size,type,method,created,ts}]`,`updatedAt`,`error?` | `view` |
| `POST /api/backup/create` | `device`,`kind=config\|system`,`name`,`dontEncrypt`,`password`,`encryption` | `ok`,`name`,`kind`,`fileName` | `device:backup` |
| `POST /api/backup/remove` | `device`,`name` | `ok`,`name`；未找到 404 + `notFound` | `device:backup` |
| `GET /api/backup/download` | `name`,`device` | 文件二进制（`Content-Disposition: attachment`） | 仅登录 |
| `GET /api/webui/backup` | 无 | `format:"ros-center-backup"`,`version`,`createdAt`,`files{}`,`icons{}`,`avatar{}` | `device:backup` |
| `POST /api/webui/restore` | `format`,`files{}`,`icons{}`,`avatar{}` | `ok`,`written`,`icons`,`avatars`,`restartRequired` | `device:backup` |

### 更新

| 方法 / 路径 | 参数 | 响应关键字段 | 能力 |
| --- | --- | --- | --- |
| `GET /api/update/status` | 无 | `config`,`status`,`runtime`,`limits` | `view` |
| `POST /api/update/check` | `{}` | `ok`,`status{currentVersion,latest,hasUpdate,checkedAt,error,state,source,...}`,`config`,`runtime` | `config:write` |
| `POST /api/update/config` | `enabled`,`autoApply`,`source`,`intervalHours`(1–720),`channel`,`endpoint`,`proxy`,`image`,`tag` | `ok`,`config`（代理密码回显 `***`） | `config:write` |
| `GET /api/update/self/status` | 无 | `ok`,`available`,`reason`,`docker`,`desktop`,`busy`,`result`,`progress`,`kind`,`runtime` | `view` |
| `POST /api/update/self/apply` | `force` | `ok`,`busy`,`mode`,`version`,`message`；无更新 400，busy 409 | `update:apply` |
| `POST /api/update/download` | 无 | 固定 400：Docker 部署请直接拉取新镜像 | 仅登录 |

WebUI 仅开放自动检查、检测源、检查周期与 HTTP 代理；`channel`、`endpoint`、`image`、`tag` 仅保留为 API / 部署环境变量兼容字段（后端仍用于更新检查），不在界面中展示。

Docker 版 `available` 由「程序目录可写 + 容器自动重启策略」决定，**不需要**映射 `docker.sock`；未映射 socket 时需在 compose 里设置 `ROS_RESTART_POLICY: unless-stopped`（或 `always`），否则 `self/apply` 会因无法确认重启策略而拒绝。

`POST /api/update/self/apply`（`mode=docker-inplace`）会同时替换服务端二进制与同版本 `public-bundle.zip` 中的前端资源（返回/上次结果含 `assets:true`）；只重建容器镜像不会影响数据卷里的更新结果。若旧版本一键更新只替换过二进制、导致版本号已变但页面仍是旧 JS/CSS，需要在生产机上执行一次 `docker compose pull && docker compose up -d`，或用已修复的版本重新执行一次应用内更新。

### 用户 / 组 / 审计 / 令牌 / 头像

| 方法 / 路径 | 参数 | 响应关键字段 | 能力 |
| --- | --- | --- | --- |
| `GET /api/audit` | 无 | `events[]`（最多 200 条，含 `ts`,`event`,`username`,`ip`,`detail`） | `audit:view` |
| `GET /api/api-tokens` | 无 | `tokens[]` | `view` |
| `POST /api/api-tokens` | `name`,`scopes[]`,`expiresIn`（Go duration） | `ok`,`token`（`rc_` + 48 hex，仅此一次返回） | `view` |
| `POST /api/api-tokens/revoke` | `prefix` | `ok`；非本人 403，不存在 404 | `view` |
| `GET /api/auth/2fa/status` | 无 | `enabled`,`configured` | `view` |
| `POST /api/auth/2fa/setup` | 无 | `secret`,`otpauth` | `secrets:view` |
| `POST /api/auth/2fa/enable` | `secret`,`code` | `ok`,`enabled:true` | `secrets:view` |
| `POST /api/auth/2fa/disable` | `code` | `ok`,`enabled:false` | `secrets:view` |
| `POST /api/auth/password` | `user`,`password`（≥8 位） | `ok`,`user`；改自己会重签 Cookie | `users:manage` |
| `GET /api/webui/users` | 无 | `users[{user,role,groups[],createdAt}]` | `users:manage` |
| `POST /api/webui/users` | `user`,`password`,`groups[]`（空时按 `role=admin\|write` 映射） | `ok`,`users[]` | `users:manage` |
| `POST /api/webui/users/edit` | `user`,`newName`,`password`,`groups[]` | `ok`,`user`,`users[]` | `users:manage` |
| `GET /api/groups` | 无 | `groups[]`,`capabilities[{key,desc}]` | `users:manage` |
| `POST /api/groups` | `name`,`description`,`caps[]`,`scope`(默认 `all`),`devices[]` | `ok` | `users:manage` |
| `POST /api/groups/caps` | `name`（`admin` 不可改）,`caps[]` | `ok` | `users:manage` |
| `POST /api/groups/delete` | `name` | `ok` | `users:manage` |
| `GET /api/user/avatar` | `user`（缺省当前用户） | 图片二进制（png/jpg/gif/webp），无图 404 | `view` |
| `POST /api/user/avatar` | `data`（`data:image/...;base64,...`，≤2MB，按文件头判格式） | `ok`,`user`,`ext`,`url` | `view` |

## 8. `/api/config?section=` 可用值

共 73 个 section，由 `data/catalog.json` 的 `sectionMap` 定义：

```
dashboard, trafficStats, topology, ipMonitor, devices, usersCenter, logsCenter,
connections, connections6,
interfaces, bridgeIfaces, vlanIfaces, vethIfaces, bridgePorts,
ipAddresses, ipv6Addresses,
dhcpClients, dhcpServers, dhcpNetworks, dhcpLeases, dhcpOptions, dhcpOptionSets,
dns, dnsStatic,
routes, ipv6Routes, pools, neighbors, arp, ipv6Neighbors,
firewallFilter, firewallNat, firewallMangle, addressLists, servicePorts,
firewall6Filter, firewall6Mangle, addressLists6, servicePorts6,
wifi, wirelessSec, capsmanCtl, wifiConfig, wifiProv, wifiCap, wifiRemote, wifiReg,
pppSecrets, pppProfiles, pppActive,
wireguard, wgPeers, simpleQueues, queueTree,
quickSetup, updates, dataPolicy, interfacesCenter, webuiSettings, webuiBackup,
identity, clock, ntp, cloud, users, activeUsers, userGroups, services,
schedulers, scripts, systemPackage, netwatch, logs
```

其中 `users` 为 `adminOnly`，`systemPackage` 等为只读，虚拟 section（无 RouterOS 路径）不可写入。完整字段定义以 `GET /api/schema` 返回为准。

## 9. WebSocket 实时推送

- 端点：`GET /ws?device=<id>` 或 `GET /?device=<id>`（Upgrade: websocket），WebUI 实际连接 `/?device=...`。鉴权不满足返回 401，无 capability 检查。
- 客户端可在连接后发送文本帧 `{"device":"<id>"}` 切换订阅；`device:"*"` 表示订阅全部。
- 连接建立时若该设备有快照，立即推一帧 `snapshot`；之后按设备轮询间隔推实时帧。
- 帧**没有 `type` 字段**，用 `mode` 区分：

| mode | 关键字段 |
| --- | --- |
| `live` | `deviceId`,`deviceName`,`ts`,`host`,`interval:1000`,`streaming:true`,`uptime`,`dataReal:true`,`totalRx`,`totalTx`,`ifaces[]`,`resource`,`connections`,`connectionsReal` |
| `offline` | 结构与 live 相近，`dataReal:false`,`streaming:false`,`totalRx/totalTx=0`、接口速率清零 |
| `demo` | 同 live + `connRows{connections,connections6}`，`dataReal:false`,`connectionsReal:false` |
| 初始快照 | 上述结构 + `history[]`,`resourceHistory[]` |

## 10. 前端调用约定（共享源）

WebUI 通过 `window.sharedData` 与 `window.loadXxxData()` 复用同一份数据，避免各页面重复请求 RouterOS。外部集成建议参考相同频率，不要高频轮询：

| 数据 | 接口 | TTL |
| --- | --- | --- |
| 日志 | `/api/config?section=logs` | 4.5s |
| 设备 | `/api/devices` | 2.5s |
| 更新状态 | `/api/update/status` | 15s |
| 接口 / IPv4 / IPv6 地址 / Netwatch | `/api/config?section=...` | 8s |
| 链路质量 | `/api/link-quality?...` | 6s |
| 审计日志 | `/api/audit` | 15s |
| 连接表 | `/api/config?section=connections` + `connections6` | 1.2s |
| 速率 | `/api/ip-rates` | 750ms |

同一 TTL 内的重复调用会复用缓存并通过 `window` 事件广播刷新（如 `conn-data`、`rate-data`、`quality-data`、`audit-data`）。

## 11. 已知的前后端字段差异

以下为当前代码事实，调用时请以后端 handler 实际读取的字段为准：

1. `POST /api/quicksetup/*`：前端 `quicksetup.js` 发送的高级字段（如 `lanCidr`、`pppoe{}`、`services{}`）与后端 `opsapi.go` 读取的字段大量不一致，后端仅消费 `identity`/`ip`/`interface`/`gateway`/`dns`/`dhcpServer`/`dhcpInterface`/`dhcpClient`/`wanInterface`/`firewall`/`newUser`/`newPassword` 等。
2. `POST /api/settings`：前端只传 `webPort`，后端读取 `host`/`port`/`user`/`password`/`tls`/`demo`，因此该调用不会修改 WebUI 端口。
3. `DELETE /api/auth/password`：后端只有 `POST`；`DELETE` 会落到 501。
4. `GET /api/health` 在 `handleAPI` 中还有一处简化实现，但被前置路由拦截，外部实际拿到的是带 `app`/`version`/`ts` 的版本。

## 12. 安全提示

- API（8728）默认明文，仅用于可信内网；公网请启用 API-SSL（8729）并给 WebUI 前置 HTTPS。
- API Token 创建时一次性返回，请勿写入前端代码或提交到仓库。
- WebUI 备份包含加密凭据，请按敏感文件保管。
