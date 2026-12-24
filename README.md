# ROS Center · RouterOS 管理中心

[English](README_EN.md) · 轻量、零运行时依赖的 RouterOS 多设备管理中心：实时流量、拓扑、分类配置、快速配置、备份还原。通过 RouterOS API（8728/8729）读写；常规部署无需在路由器安装脚本或容器，也支持在 RouterOS 本机一键运行容器。

> **v1.1.44 及之前为 Node.js 版本；从 v2.0.0 起改用 Go 语言重写**，单二进制、无需 Node 运行时，桌面版与 Docker 镜像同源。
>
> 社区：[GitHub](https://github.com/BackspaceM/ros-center) · [Gitee](https://gitee.com/backspace613/MikroTikPatch) · [Telegram 频道](https://t.me/ros_center)（新版本发布自动推送） · [Telegram 群组](https://t.me/c/5356650211)

## 界面预览

| 仪表盘 | 网络拓扑 |
| --- | --- |
| ![仪表盘](https://github.com/BackspaceM/ros-center/releases/download/v2.0.45/go-dashboard.png) | ![网络拓扑](https://github.com/BackspaceM/ros-center/releases/download/v2.0.45/go-topology.png) |

| 快速配置（进阶模板） | 接口与地址 |
| --- | --- |
| ![快速配置](https://github.com/BackspaceM/ros-center/releases/download/v2.0.45/go-quicksetup.png) | ![接口与地址](https://github.com/BackspaceM/ros-center/releases/download/v2.0.45/go-config.png) |

| 设备与固件 | 英文界面 |
| --- | --- |
| ![设备与固件](https://github.com/BackspaceM/ros-center/releases/download/v2.0.45/go-devices.png) | ![英文界面](https://github.com/BackspaceM/ros-center/releases/download/v2.0.45/go-dashboard-en.png) |

## 功能

- **多设备**：顶栏切换，设备增删改查 / 测试连接；每台设备独立连接与缓存
- **仪表盘**：`monitor-traffic` 实时推流、趋势曲线、连接排行、设备健康；区块紧凑排布，深浅主题自适应
- **流量统计**：读取真实计数器，按网口按天累计，重拨自动续计
- **网络拓扑**：邻居 + DHCP 自动发现、层级拖拽、实时速率、按 IP/MAC 测速
- **分类配置**：接口 / IP / DHCP / DNS / 路由 / 防火墙 / WiFi / VPN / 队列 / 用户 / 脚本等增删改查
- **快速配置**：一键配置上网，进阶模板含多 WAN、VLAN + SSID、源 NAT、自动重拨、分组 Socks 出口、DDNS 等
- **备份还原**：一键备份 / 还原 WebUI 设置与 RouterOS 完整配置
- **双语与主题**：中英一键切换，多套配色与浅色/深色/跟随系统
- **版本更新与通知**：服务端每 24 小时自动检查更新，更新需手动确认，支持 HTTP 代理；新版本发布自动推送到 Telegram 频道
- **关于与社区**：面板内「UI → 关于」集中展示版本状态、源码仓库与社区入口
- **商业授权**：Ed25519 离线签名激活，机器码绑定 `data` 卷持久 ID，按套餐（Standard / Pro / Enterprise）裁剪能力；升级镜像或重建容器无需重新激活
- **安全**：首次安装注册管理员（无默认账号），会话登录，凭据 AES-256-GCM 落盘，SQLite 存储

## WebUI API

接口清单、认证方式、参数与响应示例见 [docs/API.md](docs/API.md)。

## 快速开始

Docker Compose：

```bash
mkdir ros-center && cd ros-center
curl -O https://raw.githubusercontent.com/BackspaceM/ros-center/main/docker-compose.yml
mkdir -p data && docker compose up -d
```

打开 `http://<宿主机IP>:10086`：

1. **授权激活**：首次访问显示授权页，复制页面上的机器码，向管理员获取对应机器码的 License 文本，粘贴后点击「激活」。离线环境同样可用，激活后进入管理员注册。
2. **创建管理员**：首次注册管理员账户（无默认账号），然后在「设备与固件」添加 RouterOS。

机器码保存在 `data/secret/machine-id`，随 `data` 卷持久化。整体备份/恢复 `data` 目录或重建容器（沿用同一数据卷）无需重新激活；更换数据卷或迁移环境需重新签发 License。

桌面版（macOS / Windows / Linux 单文件，无终端黑框）见 [Releases](https://github.com/BackspaceM/ros-center/releases)。解压后直接运行，程序会启动服务并打开 `http://127.0.0.1:10086`；默认监听所有网卡，局域网其它设备可用 `http://<本机IP>:10086` 访问（设 `HOST=127.0.0.1` 可仅本机监听）。Windows 下以管理员运行 `install-service.bat` 安装为服务时，会自动放行 TCP 10086（WebUI）与 UDP 2055 / 37008（IPFIX / TZSP 采集）入站。

## 在 RouterOS 本机一键部署（进阶）

如果你的 RouterOS 是 **x86_64（CHR 或 x86 硬件）且 ≥ 7.24**，可直接把 ROS Center 跑在路由器里，不必另配 Docker 宿主机。三步完成：

1. 在 [Releases](https://github.com/BackspaceM/ros-center/releases/latest) 下载 `ros-center-setup.rsc` 与 `ros-center-ros.tar`（离线镜像，免连 Docker Hub）；
2. WinBox → **Files**，把两个文件拖进路由器根目录；
3. 终端执行：

```routeros
/import file=ros-center-setup.rsc
```

脚本自动探测 LAN 网桥、网关与空闲 IP，创建容器并挂载 `ros-center/data`，把 IPFIX（2055）与 TZSP（37008）采集指向容器，最后打印访问地址（如 `ros-center installed: http://10.0.0.240:10086`）。**重复 `/import` 即升级**，数据卷与 License 保持不变。

也可以不碰 WinBox，在 ROS 终端直接下载（国内 GitHub 可能不通，可换成可达的镜像地址）：

```routeros
/tool/fetch url=https://github.com/BackspaceM/ros-center/releases/latest/download/ros-center-setup.rsc dst-path=ros-center-setup.rsc
/tool/fetch url=https://github.com/BackspaceM/ros-center/releases/latest/download/ros-center-ros.tar dst-path=ros-center-ros.tar
/import file=ros-center-setup.rsc
```

**两个前提**：① 首次开启容器功能需执行 `/system/device-mode/update container=yes` 并**冷重启一次路由器**（脚本会自动执行该命令并提示重启，不会擅自重启）；② ROS 容器内没有 dockerd，应用内「一键更新镜像」不可用，升级方式是重新导入新版本脚本与离线 tar。

> 授权：新容器会生成新机器码；想沿用现有 License，把原 `data/secret/machine-id` 与 `data/secret/license.txt` 复制到 ROS 的 `ros-center/data/secret/` 即可。

## RouterOS 侧准备

仅监控可用只读账号：

```routeros
/user group add name=webui policy=read,api
/user add name=webui group=webui password=改成强密码
/ip service set api address=10.0.0.0/24
/ip firewall filter add chain=input protocol=tcp dst-port=8728 src-address=10.0.0.0/24 action=accept place-before=0
```

需写配置时再授权对应菜单，不要用 full 权限账号。

## 常见问题（FAQ）

### 为什么「流量识别」和「流量统计」的上下行总额对不上？

这是**两套独立采集、口径不同**的数据，天然不会精确相等，通常**流量统计 ≥ 流量识别**：

| 维度 | 流量统计 | 流量识别（DPI） |
| --- | --- | --- |
| 数据来源 | RouterOS `/interface` 的 `rx-byte` / `tx-byte` 计数器差分（真实值，无估算） | RouterOS IPFIX（2055）+ TZSP 嗅探（37008）收包 |
| 统计对象 | 选定网口上经过的**全部字节** | 能归属到 LAN 终端的**单播双向流** |
| 方向 | rx = 下载、tx = 上传（接口视角） | up = 内网→外网、down = 外网→内网（终端视角） |
| 时间范围 | 今日 / 本周 / 本月 / 本年 / 累计 | 今日 / 本周 / 本月 |

差异主要来自：

- **流量统计包含 DPI 不计的流量**：LAN 内网互访、组播 / 广播、无法归属到某台终端的流，都不进入 DPI 识别统计，但照样计入接口计数器；
- **代理流量去重**：启用 mihomo / Clash 后，代理流量从 IPFIX 中排除、改由 Clash API 上报以避免双算，两边上报节奏不同会短暂错位；
- **采集方式差异**：接口计数器由路由器持续累计、精确；DPI 靠 UDP 收包，存在 IPFIX 导出超时、收包丢包、服务重启期间的空窗；
- **采集目标**：默认自动推断采集端本机 IPv4；管理外网 RouterOS 时可在「编辑设备 → 流量采集目标」手动填 RouterOS 可达的 IPv4（公网 IP 或 WireGuard 隧道地址，不支持域名），每台设备独立生效；
- **方向视角不同**：DPI 以终端为视角（LAN→WAN 为上行），流量统计以接口为视角（rx 入 / tx 出）；一对一 NAT 下大体对应，多 WAN / 端口转发 / 代理场景会有偏差；
- **时间边界与保留期**：流量统计按本机时区切自然日并保留历史小时桶，DPI 按自身时区分桶，`traffic_day` 到保留期会被清理，只提供今日 / 本周 / 本月。

一句话概括：**流量统计回答「这个网口总共跑了多少字节」，流量识别回答「其中能识别出属于哪台终端、什么应用的流量有多少」**——前者是链路总量，后者是可识别子集，两者对不上是正常现象。

## 安全提醒

API（8728）默认明文，仅用于可信内网；公网请启用 API-SSL（8729）并配置证书，WebUI 前置 HTTPS 反向代理。`data/` 保存全部设置与统计，请整体持久化并限制权限。

数据目录按用途自动分类，旧文件在启动时平滑迁移，备份格式保持不变：

```
data/
  config/     # 设备、拓扑、设置、备份配置等 JSON
  state/      # 更新、备份、链路质量等运行状态
  secret/     # 会话密钥、加密密钥
  db/         # ros-center.db / metrics.db / dpi.db 及 WAL、SHM
  libraries/  # 下载的识别库源文件：libraries/<id>/，ASN 在 libraries/asn/
  dpi-icons/  # 应用图标
  archive/    # 一次性迁移后的旧文件（*.migrated）
```

在宿主机上删除 `libraries/` 里的源文件后，识别条目仍会保留在数据库中，但“识别规则”页会显示“源文件缺失”，重新下载即可恢复。

## 致谢

内置流量识别（DPI）的应用规则库与分类结构参考了 [suyijun8182/ros-dpi](https://github.com/suyijun8182/ros-dpi)，并兼容其 `apps.yaml` / `apps_v2fly.yaml` 聚合规则库格式。仓库 `data/rules/` 中的规则库文件源自该项目（MIT 许可），在此表示感谢。

## 许可与授权

源码以 MIT 许可公开；官方预编译发行版与 Docker 镜像采用商业授权，需使用与本机 `data` 卷机器码匹配的 License 激活后方可使用。授权为离线 Ed25519 签名，公钥内置于程序，签发私钥不随仓库分发。如需商用授权或续期，请通过 [GitHub Issues](https://github.com/BackspaceM/ros-center/issues) 或 Telegram 联系作者。
