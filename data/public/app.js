'use strict';

/* ================= 国际化 ================= */
const I18N = {
  zh: {
    page_title: 'ROS Center', brand: 'ROS', brand_sub: 'Center', search_menu: '搜索菜单…',
    cpu: 'CPU', mem: '内存', disk: '存储', uptime: '运行', export_hint: '导出配置快照',
    overview_title: '系统概览', if_title: '接口详情',
    total_rx: '下行速率', total_tx: '上行速率', active_if: '活跃接口', peak_rx: '峰值下行速率', peak_tx: '峰值上行速率',
    rx_hint: '所有接口接收速率之和', tx_hint: '所有接口发送速率之和', if_hint: '已启用并运行的接口',
    rx_hint_one: '所选接口的接收速率', tx_hint_one: '所选接口的发送速率',
    trend_title: '实时流量趋势', trend_sub: '最近 6 分钟 · 每秒采样', conn_title: '连接状态',
    conn_sub: '活跃连接数 · 来自路由器连接表', conn_total: '连接总数', health_title: '设备健康', health_sub: 'CPU 与内存占用',
    ifdist_title: '接口类型分布', ifdist_sub: '按实际接口类型统计，非估算', wlan_title: '终端概览', wlan_sub: '在线终端与接口分布', top_if: '接口流量排行 (TOP 10)',
    top_if_sub: '按累计流量排序', top_conn: '连接流量排行 (TOP 10)', top_conn_sub: '按连接字节数排序',
    all: '全部接口', legend_rx: '下载 RX', legend_tx: '上传 TX',
    live: '在线', connecting: '连接中', reconnect: '重连中', offline: '离线',
    stream_on: '实时流', stream_off: '轮询',
    add: '新增', refresh: '刷新', save: '保存', cancel: '取消', edit: '编辑', delete: '删除',
    auto_refresh: '自动刷新', auto_on: '自动刷新已开启', auto_off: '自动刷新已关闭',
    conn_total_hint: '当前活跃连接', conn_group_all: '全部', conn_tcp: 'TCP', conn_udp: 'UDP', conn_other: '其他', conn_v4: 'IPv4', conn_v6: 'IPv6',
    link_util_title: '关键链路利用率', link_util_sub: '基于接口真实速率与链路带宽 · 60/85/95% 阈值',
    link_quality_title: '链路质量', link_quality_sub: 'Netwatch 状态优先 · ICMP 延迟 / 抖动 / 丢包',
    security_title: '安全与策略状态', security_sub: '关键丢弃 / 拒绝规则命中计数',
    event_stream_title: '实时事件流', event_stream_sub: '关键事件 · 每 5 秒刷新',
    config_changes_title: '最近配置更改', config_changes_sub: '来自系统日志的变更记录',
    backup_status_title: '最近备份', link_settings: '链路设置', link_capacity: '带宽 (Mbps)', quality_targets: '目标设置',
    th_target: '目标', th_delay: '延迟', th_jitter: '抖动', th_loss: '丢包', th_chain: '链', th_rule: '规则', th_hits: '命中包', th_bytes: '字节',
    normal: '正常', warning_level: '警告', critical: '严重', unknown_status: '未探测', no_data: '暂无数据', seq: '序号',
    device_online: '在线', device_offline: '离线',
    stats_iface_all_short: '全部网口', stats_chart_prefix: '范围', search_hint: '快捷键搜索菜单',
    dash_iface: '速率接口', dash_iface_title: '仪表盘速率接口',
    dash_iface_sub: '上下行速率、趋势与峰值均按所选接口统计',
    dash_iface_all: '全部接口', dash_iface_all_sub: '所有网口速率之和',
    dash_iface_search: '搜索接口…', dash_iface_empty: '没有匹配的接口',
    dash_iface_foot: '选择立即生效，并按设备记住', dash_iface_only: '仅统计 {name}',
    dash_iface_up: '运行中', dash_iface_down: '未运行',
    enable: '启用', disable: '禁用', enabled: '已启用', disabled: '已禁用', yes: '是', no: '否',
    run_script: '运行', run_script_row: '运行此脚本', run_script_none: '请先选择要运行的脚本',
    run_script_ok: '脚本已提交运行', run_script_confirm: '确定立即运行选中的 {n} 个脚本？',
    filter: '筛选', search: '搜索', clear: '清空', close: '关闭', confirm: '确认',
    waiting: '等待数据…', loading: '加载中…', selected: '已选',
    row_one: '条记录', rows: '条记录', page: '页', of: '/', prev: '上一页', next: '下一页',
    edit_title: '编辑', add_title: '新增', readonly_tip: '该页面为只读视图',
    confirm_delete: '确认删除', confirm_delete_msg: '确定要删除选中的记录吗？此操作不可撤销。',
    confirm_action: '确认操作', reboot_title: '重启路由器', reboot_msg: '确定要立即重启路由器吗？重启期间网络将中断约 1-2 分钟。',
    backup_title: '备份配置', backup_msg: '将当前配置保存为备份文件。', backup_name: '备份文件名',
    bak_webui_title: 'ROS Center', bak_webui_sub: '备份 / 还原所有 WebUI 设置：设备连接、拓扑、图标、更新配置与界面偏好',
    bak_webui_export: '备份', bak_webui_import: '导入',
    bak_ros_title: 'RouterOS 配置', bak_ros_sub: '完整导出 RouterOS 配置（含敏感项），导入后完美还原；导入前自动在路由器上留一份回滚备份',
    bak_ros_export: '配置备份', bak_ros_import: '配置导入',
    bak_import_file: '选择备份文件', bak_import_webui_confirm: '导入将覆盖当前所有 WebUI 设置（设备、拓扑、图标等），导入前会自动留存当前设置的副本。确定继续吗？',
    bak_import_ros_confirm: '导入将逐条执行备份中的 RouterOS 配置命令，可能覆盖现有配置。导入前会自动在路由器上生成回滚备份。确定继续吗？',
    bak_export_ok: '备份文件已下载', bak_import_ok: '导入完成', bak_import_result: '已执行 {n} 条命令，失败 {f} 条，回滚备份：{r}',
    ping_title: '网络诊断', ping_addr: '目标地址', ping_run: '开始测试', ping_result: '测试结果',
    system_title: '系统信息',
    resources: '系统资源', system: '系统', note: '说明', warning: '注意',
    write_warn: '所有修改将实时写入 RouterOS。生产环境修改前请先备份配置。',
    demo_mode_tip: '',
    saved_ok: '保存成功', deleted_ok: '删除成功', action_ok: '操作成功', load_fail: '加载失败',
    selected_none: '请先选择记录', required: '请填写必填项', apply: '应用', running: '运行中', stopped: '已停止',
    traffic_title: '实时流量监控', traffic_sub: '接口速率与累计流量', iface: '接口', type: '类型',
    rate_rx: '下载速率', rate_tx: '上传速率', spark: '趋势', total: '累计流量', status: '状态',
    time: '时间', topics: '主题', message: '内容', clear_log: '清空日志',
    count: '数量', name: '名称', value: '值', group: '用户组', comment: '备注',
    devices: '设备与固件', devices_sub: '集中管控多台 RouterOS 设备',
    device_name: '设备名称', device_primary: '设为主设备', device_active: '当前设备', device_add: '新增设备',
    device_edit: '编辑设备', device_del: '删除设备', device_del_msg: '确定删除该设备？其历史数据将一并清除。',
    device_status: '状态', device_test: '测试连接', device_saved: '设备已保存', device_switch: '已切换到',
    device_current: '当前为主设备', device_count: '设备数量', device_hint: '点顶栏设备下拉即可切换；主设备决定默认显示哪台。',
    device_reconnect: '重新连接', device_required: '请填写名称、地址、端口和账号',
    theme_default: '经典蓝', theme_glass: '毛玻璃', theme_porcelain: '青花瓷', theme_liquid: '液态玻璃',
    theme_aurora: '极光', theme_ocean: '深海', theme_sakura: '樱粉', theme_mono: '黑白极简',
    theme_forest: '森林绿', theme_amber: '琥珀金', theme_violet: '紫罗兰', theme_coffee: '咖啡棕', theme_mint: '薄荷绿',
    mode_light: '浅色', mode_dark: '深色', mode_system: '跟随系统',
    theme_title: '配色风格', mode_title: '深浅模式', conn_settings: '连接设置', conn_settings_sub: '直接在网页里填写 RouterOS 地址与账号，无需编辑 .env 文件',
    conn_host: 'RouterOS 地址', conn_port: 'API 端口', conn_user: '账号', conn_password: '密码',
    conn_tls: '使用 API-SSL (TLS)', conn_test: '测试连接',
    conn_save: '保存并连接', conn_saved: '连接设置已保存，正在重新连接', conn_test_ok: '连接成功', conn_test_fail: '连接失败',
    conn_tip: '填写后点"测试连接"验证，再点"保存并连接"。设置保存在容器的 /app/data/devices.json，重启不会丢失。',
    sniff_auto_ok: '已自动配置 RouterOS 流量嗅探（IPFIX + DNS/SNI），无需手动设置', sniff_auto_fail: '流量嗅探自动配置暂未成功，后台会自动重试',
    conn_current: '当前状态', conn_security: '访问安全建议',
    conn_sec_title: 'WebUI 访问安全', conn_login_card: 'WebUI 账户与登录保护', conn_cli_title: 'RouterOS CLI 只读账号配置',
    conn_security_tip: '请在 RouterOS 上为 WebUI 单独建只读账号，并用防火墙限制 API 端口来源，切勿把服务暴露到公网。',
    sidebar_hint: '点击箭头折叠 · 拖动边缘调宽',
    conn_web_port: 'WebUI 监听端口', conn_web_port_hint: '容器内监听端口；修改后需重启容器，并把 compose 的端口映射同步为「外部端口:此端口」',
    conn_host_port: '外部访问端口', conn_restart: '监听端口已保存，请重启容器后生效',
    wg_qr: '扫码添加', wg_qr_title: 'WireGuard 客户端配置', wg_qr_sub: '修改参数后扫描二维码，或在手机客户端导入 .conf 文件',
    wg_addr: '客户端地址', wg_priv: '客户端私钥', wg_dns: 'DNS', wg_pub: '服务端公钥', wg_endpoint: '服务端地址',
    wg_allowed: '允许 IP', wg_keepalive: '持久保活(秒)', wg_copy: '复制配置', wg_download: '下载 .conf',
    wg_qr_tip: '二维码等同于配置文件，客户端私钥请勿泄露。真实模式下请填写客户端生成的私钥，并把对应公钥加到 RouterOS 对端。',
    login: '登录', logout: '退出登录', export_snapshot: '导出配置快照',
    login_title: 'WebUI 登录保护', login_user: '用户名', login_pass: '新密码',
    login_hint: '启用后访问 WebUI 需要先登录。账户保存在容器内 SQLite（/app/data/ros-center.db，密码仅存哈希），会话 Cookie 有效期 7 天。',
    login_user_hint: '1-32 位字母、数字或 _ . -', login_pass_hint: '至少 8 位；修改后当前会话自动续期',
    login_enable: '保存并启用', login_disable: '关闭登录保护',
    login_saved: '登录密码已保存', login_disabled: '登录保护已关闭', login_current: '当前登录账号',
    wg_name: '名称', wg_iface: 'WireGuard 接口', wg_priv_auto: '自动生成密钥对', wg_client_pub: '客户端公钥（写入对端）',
    wg_server_pub: '服务端公钥', wg_endpoint_port: '服务端端口', wg_addr_label: '客户端隧道地址',
    wg_route: '客户端 AllowedIPs', wg_psk: '预共享密钥', wg_responder: '仅响应 (responder)',
    wg_save_peer: '保存到 RouterOS', wg_peer_saved: '对端已保存', wg_auto: '自动', wg_required_wg: '请填写接口、允许地址和私钥',
    sort_hint: '点击排序（升序 / 降序）', singleton_hint: '该页面只有一组配置，点「编辑」直接修改',
    stats_title: '流量统计', stats_sub: '按网口真实计数器差分 · 重拨清零自动续计',
    stats_chart: '流量趋势', stats_detail: '每日明细', stats_from_router: '真实计数器差分',
    stats_scope: '统计网口', stats_scope_all: '全部网口', stats_scope_custom: '指定网口', stats_scope_wait: '读取网口…',
    stats_iface_tip: '可多选；只选 WAN 口避免内外网重复计入。历史按网口分别保存。',
    stats_iface_all: '全部网口', stats_iface_custom: '仅统计勾选的网口',
    stats_iface_manual: '自定义网口名 / 通配符', stats_iface_manual_hint: '支持 * 和 ?，如 pppoe-*、vlan??；多个用逗号或换行分隔',
    stats_iface_no_list: '暂未读取到网口', stats_iface_saved: '统计网口已保存，历史按网口即时重算',
    stats_iface_need_one: '请至少选择一个网口', stats_custom_btn: '自定义',
    stats_iface_matched: '已选', stats_iface_unit: '个网口', stats_iface_none: '当前没有匹配到任何网口，请检查名称',
    stats_range_today: '天', stats_range_week: '周', stats_range_month: '月', stats_range_year: '年', stats_range_total: '累计',
    stats_card_rx: '下载', stats_card_tx: '上传', stats_card_sum: '合计', stats_card_rate: '当前速率',
    stats_series_today: '天 · 按小时', stats_series_week: '周 · 按天', stats_series_month: '月 · 按天', stats_series_year: '年 · 按月', stats_series_total: '累计 · 按月',
    stats_source_real: '真实数据 · rx-byte / tx-byte 按网口差分，每秒采样',
    stats_source_fake: '离线 / 采样：统计不累计，数字不是实时流量',
    stats_updated: '更新于', stats_sample: '最近采样', stats_no_sample: '尚无真实采样',
    stats_reset_notice: '旧版混合统计已清空（无法按网口拆分），从现在起按网口精确记录',
    stats_reset_info: '检测到 {n} 次计数器清零（PPPoE 重拨 / 接口重建），已按清零后的真实计数继续累计',
    stats_gap_info: '服务停机 {n} 次，停机期间的真实差分已计入当日合计（不摊到具体小时）',
    stats_migrated: '历史已从旧版迁移并补出每日每网口数据',
    stats_col_time: '时间', stats_col_iface: '网口', stats_col_sum: '合计', stats_detail_all: '全部网口（小计）',
    stats_detail_hint: '今日按小时、本周/本月按天、累计按月，逐网口列出真实用量',
    stats_detail_empty: '该范围暂无真实采样数据', stats_page: '第', stats_of: '/', stats_page_unit: '页',
    stats_prev: '上一页', stats_next: '下一页',
    shell_collapse: '收起侧栏', shell_conn: '连接设置', shell_newver: '发现新版本',
    shell_export: '获取配置快照', shell_logout: '退出登录', shell_appearance: '外观设置',
    shell_dismiss: '关闭提示', shell_search: '搜索页面、设备或规则…', shell_search_aria: '全局搜索',
    shell_search_menu: '搜索菜单…',
  },
  en: {
    page_title: 'ROS Center', brand: 'ROS', brand_sub: 'Center', search_menu: 'Search menu…',
    cpu: 'CPU', mem: 'Memory', disk: 'Disk', uptime: 'Uptime', export_hint: 'Export config snapshot',
    overview_title: 'Dashboard', if_title: 'Interface details',
    total_rx: 'Download rate', total_tx: 'Upload rate', active_if: 'Active ports', peak_rx: 'Peak download rate', peak_tx: 'Peak upload rate',
    rx_hint: 'Sum of receive rates', tx_hint: 'Sum of transmit rates', if_hint: 'Enabled and running interfaces',
    rx_hint_one: 'Receive rate on the selected interface', tx_hint_one: 'Transmit rate on the selected interface',
    trend_title: 'Live traffic trend', trend_sub: 'Last 6 minutes · 1s sampling', conn_title: 'Connection status',
    conn_sub: 'Active connections · from the router connection table', conn_total: 'Total connections', health_title: 'Device health', health_sub: 'CPU and memory usage',
    ifdist_title: 'Interface types', ifdist_sub: 'Counted by real interface type, not estimated', wlan_title: 'Client overview', wlan_sub: 'Online clients and interface distribution', top_if: 'Interface traffic (TOP 10)',
    top_if_sub: 'Sorted by total traffic', top_conn: 'Connection traffic (TOP 10)', top_conn_sub: 'Sorted by bytes',
    all: 'All interfaces', legend_rx: 'Download RX', legend_tx: 'Upload TX',
    live: 'Online', connecting: 'Connecting', reconnect: 'Reconnecting', offline: 'Offline',
    stream_on: 'STREAM', stream_off: 'POLL',
    add: 'Add', refresh: 'Refresh', save: 'Save', cancel: 'Cancel', edit: 'Edit', delete: 'Delete',
    auto_refresh: 'Auto refresh', auto_on: 'Auto refresh on', auto_off: 'Auto refresh off',
    conn_total_hint: 'Active connections', conn_group_all: 'All', conn_tcp: 'TCP', conn_udp: 'UDP', conn_other: 'Other', conn_v4: 'IPv4', conn_v6: 'IPv6',
    link_util_title: 'Link utilization', link_util_sub: 'Real interface rate vs link speed · 60/85/95% thresholds',
    link_quality_title: 'Link quality', link_quality_sub: 'Netwatch status first · ICMP latency / jitter / loss',
    security_title: 'Security & policy', security_sub: 'Hit counters of key drop / reject rules',
    event_stream_title: 'Event stream', event_stream_sub: 'Key events · refreshed every 5s',
    config_changes_title: 'Recent config changes', config_changes_sub: 'Change records from system log',
    backup_status_title: 'Last backup', link_settings: 'Link settings', link_capacity: 'Capacity (Mbps)', quality_targets: 'Targets',
    th_target: 'Target', th_delay: 'Latency', th_jitter: 'Jitter', th_loss: 'Loss', th_chain: 'Chain', th_rule: 'Rule', th_hits: 'Hits', th_bytes: 'Bytes',
    normal: 'Normal', warning_level: 'Warning', critical: 'Critical', unknown_status: 'Unknown', no_data: 'No data', seq: 'No.',
    device_online: 'Online', device_offline: 'Offline',
    stats_iface_all_short: 'All interfaces', stats_chart_prefix: 'Range', search_hint: 'Search menu shortcut',
    dash_iface: 'Rate source', dash_iface_title: 'Dashboard rate source',
    dash_iface_sub: 'Uplink, downlink, trend and peak all follow the selected interface',
    dash_iface_all: 'All interfaces', dash_iface_all_sub: 'Sum of all interfaces',
    dash_iface_search: 'Search interfaces…', dash_iface_empty: 'No matching interfaces',
    dash_iface_foot: 'Applies instantly and is remembered per device', dash_iface_only: '{name} only',
    dash_iface_up: 'Up', dash_iface_down: 'Down',
    enable: 'Enable', disable: 'Disable', enabled: 'Enabled', disabled: 'Disabled', yes: 'Yes', no: 'No',
    run_script: 'Run', run_script_row: 'Run this script', run_script_none: 'Select the scripts to run first',
    run_script_ok: 'Script run submitted', run_script_confirm: 'Run the {n} selected script(s) now?',
    filter: 'Filter', search: 'Search', clear: 'Clear', close: 'Close', confirm: 'Confirm',
    waiting: 'Waiting for data…', loading: 'Loading…', selected: 'selected',
    row_one: 'record', rows: 'records', page: 'Page', of: '/', prev: 'Prev', next: 'Next',
    edit_title: 'Edit', add_title: 'Add', readonly_tip: 'This page is read-only',
    confirm_delete: 'Confirm delete', confirm_delete_msg: 'Delete the selected records? This cannot be undone.',
    confirm_action: 'Confirm action', reboot_title: 'Reboot router', reboot_msg: 'Reboot the router now? Network will be down for 1-2 minutes.',
    backup_title: 'Backup configuration', backup_msg: 'Save current configuration to a backup file.', backup_name: 'Backup filename',
    bak_webui_title: 'ROS Center', bak_webui_sub: 'Back up / restore all WebUI settings: devices, topology, icons, update config and UI preferences',
    bak_webui_export: 'Backup', bak_webui_import: 'Restore',
    bak_ros_title: 'RouterOS Config', bak_ros_sub: 'Full RouterOS export (including sensitive settings) for exact restore; a rollback backup is saved on the router before import',
    bak_ros_export: 'Config backup', bak_ros_import: 'Config restore',
    bak_import_file: 'Choose backup file', bak_import_webui_confirm: 'Restore will overwrite all current WebUI settings (devices, topology, icons, etc.). A copy of current settings is saved first. Continue?',
    bak_import_ros_confirm: 'Restore will run every RouterOS config command from the backup and may overwrite existing settings. A rollback backup is saved on the router first. Continue?',
    bak_export_ok: 'Backup file downloaded', bak_import_ok: 'Restore complete', bak_import_result: 'Executed {n} commands, {f} failed, rollback backup: {r}',
    ping_title: 'Network diagnostic', ping_addr: 'Target address', ping_run: 'Run test', ping_result: 'Result',
    system_title: 'System information',
    resources: 'System resources', system: 'System', note: 'Note', warning: 'Warning',
    write_warn: 'Changes are written to RouterOS immediately. Back up before production changes.',
    demo_mode_tip: '',
    saved_ok: 'Saved', deleted_ok: 'Deleted', action_ok: 'Done', load_fail: 'Load failed',
    selected_none: 'Select at least one record', required: 'Please fill required fields', apply: 'Apply', running: 'Running', stopped: 'Stopped',
    traffic_title: 'Live traffic monitor', traffic_sub: 'Interface rates and totals', iface: 'Interface', type: 'Type',
    rate_rx: 'Download rate', rate_tx: 'Upload rate', spark: 'Trend', total: 'Total traffic', status: 'Status',
    time: 'Time', topics: 'Topics', message: 'Message', clear_log: 'Clear log',
    count: 'Count', name: 'Name', value: 'Value', group: 'Group', comment: 'Comment',
    devices: 'Devices', devices_sub: 'Manage multiple RouterOS routers in one place',
    device_name: 'Device name', device_primary: 'Set primary', device_active: 'Current device', device_add: 'Add device',
    device_edit: 'Edit device', device_del: 'Delete device', device_del_msg: 'Delete this device? Its history will be removed.',
    device_status: 'Status', device_test: 'Test connection', device_saved: 'Device saved', device_switch: 'Switched to',
    device_current: 'Primary device', device_count: 'Devices', device_hint: 'Use the device dropdown in the top bar to switch; the primary device is shown by default.',
    device_reconnect: 'Reconnect', device_required: 'Name, host, port and user are required',
    theme_default: 'Classic blue', theme_glass: 'Glass', theme_porcelain: 'Porcelain', theme_liquid: 'Liquid glass',
    theme_aurora: 'Aurora', theme_ocean: 'Deep sea', theme_sakura: 'Sakura', theme_mono: 'Mono',
    theme_forest: 'Forest', theme_amber: 'Amber', theme_violet: 'Violet', theme_coffee: 'Coffee', theme_mint: 'Mint',
    mode_light: 'Light', mode_dark: 'Dark', mode_system: 'System',
    theme_title: 'Color theme', mode_title: 'Light / dark mode', conn_settings: 'Connection settings', conn_settings_sub: 'Set RouterOS address and credentials right in the web UI - no .env editing needed',
    conn_host: 'RouterOS address', conn_port: 'API port', conn_user: 'Username', conn_password: 'Password',
    conn_tls: 'Use API-SSL (TLS)', conn_test: 'Test connection',
    conn_save: 'Save & connect', conn_saved: 'Settings saved, reconnecting', conn_test_ok: 'Connection successful', conn_test_fail: 'Connection failed',
    conn_tip: 'Click "Test connection" to verify, then "Save & connect". Settings persist in /app/data/devices.json.',
    sniff_auto_ok: 'RouterOS traffic sniffing auto-configured (IPFIX + DNS/SNI); no manual setup needed', sniff_auto_fail: 'Auto-config of traffic sniffing pending; will retry in the background',
    conn_current: 'Current status', conn_security: 'Security tip',
    conn_sec_title: 'WebUI access security', conn_login_card: 'WebUI account & sign-in', conn_cli_title: 'RouterOS CLI read-only account',
    conn_security_tip: 'Create a dedicated read-only user on RouterOS and restrict the API port with firewall rules. Never expose this service to the internet.',
    sidebar_hint: 'Collapse · drag edge to resize',
    conn_web_port: 'WebUI listen port', conn_web_port_hint: 'Container listen port. Restart the container after changing it and update the compose mapping to "external:this port"',
    conn_host_port: 'External port', conn_restart: 'Port saved. Restart the container to apply',
    wg_qr: 'Scan to add', wg_qr_title: 'WireGuard client config', wg_qr_sub: 'Edit the fields, then scan the QR or import the .conf on your device',
    wg_addr: 'Client address', wg_priv: 'Client private key', wg_dns: 'DNS', wg_pub: 'Server public key', wg_endpoint: 'Server endpoint',
    wg_allowed: 'Allowed IPs', wg_keepalive: 'Persistent keepalive (s)', wg_copy: 'Copy config', wg_download: 'Download .conf',
    wg_qr_tip: 'The QR equals the config file - keep the client private key secret. In live mode, paste the private key generated on the client and add its public key to RouterOS.',
    login: 'Sign in', logout: 'Sign out', export_snapshot: 'Export snapshot',
    login_title: 'WebUI login', login_user: 'Username', login_pass: 'New password',
    login_hint: 'When enabled, signing in is required. Accounts live in SQLite (/app/data/ros-center.db) with hashed passwords; the session cookie lasts 7 days.',
    login_user_hint: '1-32 letters, digits, _ . -', login_pass_hint: 'At least 8 characters; the current session is renewed on change',
    login_enable: 'Save & enable', login_disable: 'Disable login',
    login_saved: 'Login password saved', login_disabled: 'Login protection disabled', login_current: 'Signed in as',
    wg_name: 'Name', wg_iface: 'WireGuard interface', wg_priv_auto: 'Generate keypair', wg_client_pub: 'Client public key (saved to peer)',
    wg_server_pub: 'Server public key', wg_endpoint_port: 'Server port', wg_addr_label: 'Client tunnel address',
    wg_route: 'Client AllowedIPs', wg_psk: 'Preshared key', wg_responder: 'Responder only',
    wg_save_peer: 'Save to RouterOS', wg_peer_saved: 'Peer saved', wg_auto: 'Auto', wg_required_wg: 'Interface, allowed address and private key are required',
    sort_hint: 'Click to sort (ascending / descending)', singleton_hint: 'A single settings block - use Edit to change values',
    stats_title: 'Traffic statistics', stats_sub: 'Real per-interface counter deltas · redial resets carried forward',
    stats_chart: 'Traffic trend', stats_detail: 'Daily details', stats_from_router: 'Real counter deltas',
    stats_scope: 'Interfaces', stats_scope_all: 'All interfaces', stats_scope_custom: 'Selected interfaces', stats_scope_wait: 'Loading interfaces…',
    stats_iface_tip: 'Multi-select; pick only the WAN uplink to avoid double counting. History is stored per interface.',
    stats_iface_all: 'All interfaces', stats_iface_custom: 'Only checked interfaces',
    stats_iface_manual: 'Custom names / wildcards', stats_iface_manual_hint: 'Wildcards * and ? are supported, e.g. pppoe-*, vlan??; separate with commas or new lines',
    stats_iface_no_list: 'No interfaces available yet', stats_iface_saved: 'Interfaces saved. History is recomputed per interface immediately',
    stats_iface_need_one: 'Select at least one interface', stats_custom_btn: 'Custom',
    stats_iface_matched: 'Selected', stats_iface_unit: 'interfaces', stats_iface_none: 'No interface matches the current selection - check the names',
    stats_range_today: 'Day', stats_range_week: 'Week', stats_range_month: 'Month', stats_range_year: 'Year', stats_range_total: 'All time',
    stats_card_rx: 'Download', stats_card_tx: 'Upload', stats_card_sum: 'Total', stats_card_rate: 'Current rate',
    stats_series_today: 'Day · hourly', stats_series_week: 'Week · daily', stats_series_month: 'Month · daily', stats_series_year: 'Year · monthly', stats_series_total: 'All time · monthly',
    stats_source_real: 'Real data · per-interface rx-byte / tx-byte deltas, 1s sampling',
    stats_source_fake: 'Offline / sampled: not accumulating, numbers are not live traffic',
    stats_updated: 'Updated', stats_sample: 'Last sample', stats_no_sample: 'No real sample yet',
    stats_reset_notice: 'Legacy mixed-interface history was cleared (cannot be split per interface); new history is exact',
    stats_reset_info: '{n} counter resets detected (PPPoE redial / interface re-created); post-reset real bytes keep accumulating',
    stats_gap_info: '{n} service gaps: real deltas during downtime were added to the day total (never spread across hours)',
    stats_migrated: 'Legacy history migrated into per-day, per-interface buckets',
    stats_col_time: 'Time', stats_col_iface: 'Interface', stats_col_sum: 'Total', stats_detail_all: 'All interfaces (subtotal)',
    stats_detail_hint: 'Hourly today, daily for week/month, monthly for all time - listed per interface',
    stats_detail_empty: 'No real samples in this range yet', stats_page: 'Page', stats_of: '/', stats_page_unit: '',
    stats_prev: 'Previous', stats_next: 'Next',
    shell_collapse: 'Collapse sidebar', shell_conn: 'Connection settings', shell_newver: 'New version available',
    shell_export: 'Export config snapshot', shell_logout: 'Sign out', shell_appearance: 'Appearance',
    shell_dismiss: 'Dismiss', shell_search: 'Search pages, devices or rules…', shell_search_aria: 'Global search',
    shell_search_menu: 'Search menu…',
  },
};
const urlLang = new URLSearchParams(location.search).get('lang');
let lang = urlLang === 'en' || urlLang === 'zh' ? urlLang : (localStorage.getItem('ros-traffic-lang') === 'en' ? 'en' : 'zh');
const t = (k) => I18N[lang][k] || k;
const tx = (obj) => (obj && (obj[lang] || obj.zh)) || '';
const L = (zh, en) => (lang === 'zh' ? zh : en);
/* 供独立脚本（about.js / tabs-nav.js 等）复用同一套语言状态，避免回退成中文 */
window.L = L;

/* ================= 状态 ================= */
/* 自动刷新开关 UI 已移除：始终默认启用，不再读取/写入历史偏好 */
let autoRefreshPref = true;
const state = {
  schema: null, section: 'dashboard', latest: null, points: [], ifHistory: new Map(),
  resourceHistory: [], connHistory: [], rows: [], rowFilter: '', page: 1, pageSize: 15, selectedIds: new Set(),
  hoverIndex: -1, selectedIface: '__all__', mode: 'connecting', configDemo: false, configOffline: false,
  usageRange: 'today', usageData: null, usageTimer: null, usageLoading: false, usageSeq: 0,
  usageDetailPage: 1, usageIfaceSig: '',
  connRows6: [],
  /* 速率数据统一源：IP 测速行 + 接口实时速率，拓扑/IP监控/统计侧栏/租约/接口页共用 */
  ipRatesRows: [], rateMeta: null,
  security: null, securityAt: 0, securityLoading: false,
  quality: null, qualityAt: 0, qualityLoading: false,
  autoRefresh: autoRefreshPref, autoTimer: null,
  collapsedGroups: new Set(), flyoutGroup: '', devices: [], deviceId: '', devicePrimary: '', webPort: 10086, hostPort: 0,
  authEnabled: false, authUser: '', authRole: 'admin', authCaps: null, canWrite: true, sort: { key: '#', dir: 'asc' },
};
/* 跨脚本共享状态：currentRosVersion() 与 ros-caps.js 都从 window.state 读取，
   若只留顶层 const state，则 RouterOS 版本化 schema 与兼容兜底会静默失效。 */
window.state = state;
try { JSON.parse(localStorage.getItem('ros-traffic-groups') || '[]').forEach((id) => state.collapsedGroups.add(id)); } catch (e) { /* ignore */ }
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/* ================= 连接数据统一入口 =================
   连接配置页 / IP 监控 / 仪表盘 TOP 表格共用同一份 conntrack 行数据。
   之前四处各自请求 /api/config?section=connections，同一份数据重复拉取多次且互不同步。
   这里做 1.2s TTL + 并发去重：短时间内的多次调用只发一次请求，结果写入共享 state，
   并通过 window 事件通知各页面重绘（事件由各页面自行监听，避免模块间耦合）。 */
const CONN_TTL = 1200;
const connShared = { at: 0, seq: 0, pending: null, err: '' };
async function loadConnData(force) {
  const now = Date.now();
  if (!force && state.connRows && state.connRows.length && connShared.at && now - connShared.at < CONN_TTL) return;
  if (connShared.pending) { await connShared.pending; return; }
  const seq = ++connShared.seq;
  const task = (async () => {
    try {
      const [v4, v6] = await Promise.all([
        api('/api/config?section=connections').catch(() => null),
        api('/api/config?section=connections6').catch(() => null),
      ]);
      if (seq !== connShared.seq) return;
      state.connRows = (v4 && Array.isArray(v4.rows)) ? v4.rows : [];
      state.connRows6 = (v6 && Array.isArray(v6.rows)) ? v6.rows : [];
      state.configDemo = !!(v4 && v4.demo);
      state.configOffline = !!(v4 && v4.offline);
      connShared.err = (v4 && v4.error) || (v6 && v6.error) || '';
      connShared.at = Date.now();
      window.dispatchEvent(new CustomEvent('conn-data', { detail: { source: 'http' } }));
    } catch (e) { connShared.err = (e && e.message) || '连接数据加载失败'; }
  })();
  connShared.pending = task;
  try { await task; } finally { if (connShared.pending === task) connShared.pending = null; }
}
window.loadConnData = loadConnData;

/* WS / 快照帧带来的连接行直接写入共享源，避免各页面再用 HTTP 拉同一份数据。 */
function applyWsConnRows(d) {
  if (!d || !d.connRows) return false;
  let changed = false;
  if (Array.isArray(d.connRows.connections)) { state.connRows = d.connRows.connections; changed = true; }
  if (Array.isArray(d.connRows.connections6)) { state.connRows6 = d.connRows.connections6; changed = true; }
  if (!changed) return false;
  connShared.at = Date.now();
  window.dispatchEvent(new CustomEvent('conn-data', { detail: { source: 'ws' } }));
  return true;
}

/* ================= 速率数据统一入口 =================
   拓扑卡片上下行 / IP 流量监控实时流量 / 流量统计侧栏 / DHCP 租约 / 接口页
   读同一份「按 IP 测速行」。后端实时帧本来就带 ipRates + ifaces，
   此前前端仍各自请求 /api/ip-rates（4 处）与 /api/snapshot（3 处）重复拉取同一份数据。
   现在 WS 帧直接写入共享源；WS 不可用时才走 HTTP 兜底（750ms TTL + 并发去重）。 */
const RATE_TTL = 750;
const rateShared = { at: 0, seq: 0, pending: null, err: '' };

function setSharedRateRows(rows) {
  const list = Array.isArray(rows) ? rows : [];
  // 统一补 ipv6 副地址字段：同一设备 IPv4 为主、IPv6 列在其下，不单独成行。
  for (const r of list) {
    if (Array.isArray(r.ips) && r.ips.length > 1) {
      r.ipv6 = r.ips.filter((ip) => String(ip || '').indexOf(':') >= 0).join(' ');
    }
  }
  state.ipRatesRows = list;
  window.__v2IpRates = list; // 兼容统计页侧栏旧变量
}

async function loadRateData(force) {
  const now = Date.now();
  if (!force && rateShared.at && now - rateShared.at < RATE_TTL) return;
  if (rateShared.pending) { await rateShared.pending; return; }
  const seq = ++rateShared.seq;
  const task = (async () => {
    try {
      const d = await api('/api/ip-rates');
      if (seq !== rateShared.seq) return;
      state.rateMeta = d || null;
      setSharedRateRows((d && d.rows) || []);
      rateShared.err = (d && d.error) || '';
      rateShared.at = Date.now();
      window.dispatchEvent(new CustomEvent('rate-data', { detail: { source: 'http' } }));
    } catch (e) { rateShared.err = (e && e.message) || '速率数据加载失败'; }
  })();
  rateShared.pending = task;
  try { await task; } finally { if (rateShared.pending === task) rateShared.pending = null; }
}
window.loadRateData = loadRateData;

/* 实时帧的 ipRates 是按 IP 的 map（后端 ipRatesSnapshot），转换为与 /api/ip-rates
   相同的 rows 结构；已有 HTTP 骨架时只更新数值，避免丢失「开启测速但暂无流量」的主机行。
   同一台设备可能同时有 IPv4 与 ULA/GUA IPv6，后端对每个地址都写了同一份聚合速率；
   这里按设备 id 合并成一行（不再按 IP 拆成多行重复计数），IPv4 作主地址、IPv6 作副地址。 */
const _ipmIsV6 = (ip) => String(ip || '').indexOf(':') >= 0;
const _ipmRowKey = (r) => r.id ? ('id:' + r.id) : ('ip:' + r.ip);
function applyWsRateData(d) {
  if (!d || !('ipRates' in d)) return false;
  const num = (v) => Number(v) || 0;
  const map = d.ipRates && typeof d.ipRates === 'object' ? d.ipRates : {};
  const rowsFromMap = () => {
    const byKey = new Map();
    for (const ip of Object.keys(map)) {
      const v = map[ip] || {};
      const key = _ipmRowKey({ id: v.id || '', ip });
      let r = byKey.get(key);
      if (!r) {
        r = { id: v.id || '', name: v.name || ip, ip, ips: [], ipv6: '', mac: '',
          rxBps: 0, txBps: 0, rx4Bps: 0, tx4Bps: 0, rx6Bps: 0, tx6Bps: 0,
          rxBytes: 0, txBytes: 0, connections: 0, ts: 0 };
        byKey.set(key, r);
      }
      if (r.ips.indexOf(ip) < 0) r.ips.push(ip);
      if (_ipmIsV6(r.ip) && !_ipmIsV6(ip)) r.ip = ip; // 主地址优先 IPv4
      r.rxBps = num(v.rxBps); r.txBps = num(v.txBps);
      r.rx4Bps = num(v.rx4Bps); r.tx4Bps = num(v.tx4Bps);
      r.rx6Bps = num(v.rx6Bps); r.tx6Bps = num(v.tx6Bps);
      r.rxBytes = num(v.rxBytes); r.txBytes = num(v.txBytes);
      r.connections = num(v.connections); r.ts = num(v.ts);
      if (!r.name || r.name === ip || _ipmIsV6(r.name)) r.name = v.name || r.name;
    }
    const out = [];
    for (const r of byKey.values()) {
      r.ipv6 = r.ips.filter(_ipmIsV6).join(' ');
      out.push(r);
    }
    return out;
  };
  if (!Object.keys(map).length) {
    /* 帧明确报告无测速数据：清掉上一帧残留行（例如刚关闭全部测速目标） */
    setSharedRateRows([]);
  } else if (!state.ipRatesRows.length) {
    setSharedRateRows(rowsFromMap());
  } else {
    const rows = state.ipRatesRows;
    const byKey = new Map(rows.map((r) => [_ipmRowKey(r), r]));
    for (const nr of rowsFromMap()) {
      const old = byKey.get(_ipmRowKey(nr));
      if (!old) { rows.push(nr); continue; }
      old.rxBps = nr.rxBps; old.txBps = nr.txBps;
      old.rx4Bps = nr.rx4Bps; old.tx4Bps = nr.tx4Bps;
      old.rx6Bps = nr.rx6Bps; old.tx6Bps = nr.tx6Bps;
      old.rxBytes = nr.rxBytes; old.txBytes = nr.txBytes;
      old.connections = nr.connections; old.ts = nr.ts;
      old.ips = nr.ips; old.ip = nr.ip; old.ipv6 = nr.ipv6;
      if (nr.name) old.name = nr.name;
    }
    setSharedRateRows(rows);
  }
  if (state.rateMeta) state.rateMeta.error = d.error || '';
  else state.rateMeta = d;
  rateShared.at = Date.now();
  rateShared.err = d.error || '';
  window.dispatchEvent(new CustomEvent('rate-data', { detail: { source: 'ws' } }));
  return true;
}

/* ================= 通用共享数据入口 =================
   审计发现的「同一份数据、不同页面不同频率各自拉取」统一收敛到这里。
   按 URL 分桶：TTL 内多次调用只发一次 HTTP；并发调用共享同一个 Promise；
   每次真实拉取后广播 <name> 事件，所有订阅页同步更新，消除时间不一致。
   force=true 用于用户主动刷新 / 写操作后刷新，绕过 TTL。 */
function createSharedLoader(name, urlOf, ttl, opts) {
  const o = opts || {};
  const buckets = new Map();
  /* 读请求超时兜底：后端偶发慢（RouterOS 聚合 / SQLite 锁 / 首次冷查询）时，
     裸 fetch 永不超时，pending 会永久挂起，后续轮询全部 await 它 → 页面卡在"正在加载"。
     这里用 AbortController 在 LOAD_TIMEOUT 后中断；看门狗再兜一层，
     保证 pending 一定在有限时间内释放，下一轮轮询能重新发起请求。
     opts.timeout 可单独缩短超时；opts.throwOnFirstError 让首次无数据的请求把错误
     交给页面显示「重试」而不是无限停在「正在加载…」，已有旧数据时仍保留旧数据。 */
  const LOAD_TIMEOUT = o.timeout || 8000;
  const bucket = (arg) => {
    const url = urlOf(arg);
    let b = buckets.get(url);
    if (!b) { b = { at: 0, data: null, pending: null, err: '', failedAt: 0 }; buckets.set(url, b); }
    return { url, b };
  };
  return {
    async load(force, arg) {
      const { url, b } = bucket(arg);
      if (!force && b.data && Date.now() - b.at < ttl) return b.data;
      if (b.pending) {
        // 看门狗：等待中的请求超过 2×超时仍没释放，强制解绑，避免永久排队
        const waited = Date.now() - (b.pendingAt || 0);
        if (waited > LOAD_TIMEOUT * 2 + 1000) b.pending = null;
        else { await b.pending; return b.data; }
      }
      const ctrl = (typeof AbortController === 'function') ? new AbortController() : null;
      const timer = ctrl ? setTimeout(() => { try { ctrl.abort(); } catch (_) {} }, LOAD_TIMEOUT) : null;
      const task = (async () => {
        try {
          const d = await api(url, ctrl ? { signal: ctrl.signal } : undefined);
          b.data = d; b.at = Date.now(); b.err = (d && d.error) || ''; b.failedAt = 0;
          window.dispatchEvent(new CustomEvent(name, { detail: { source: 'http', url } }));
          return d;
        } catch (e) {
          b.err = (e && e.message) || '加载失败'; b.failedAt = Date.now();
          if (!b.data && o.throwOnFirstError) throw e;
          return b.data;
        }
        finally { if (timer) clearTimeout(timer); }
      })();
      b.pending = task;
      b.pendingAt = Date.now();
      try { return await task; } finally { if (b.pending === task) { b.pending = null; b.pendingAt = 0; } }
    },
    peek(arg) { return bucket(arg).b.data; },
    at(arg) { return bucket(arg).b.at; },
    stale(arg) { return !!bucket(arg).b.failedAt; },
    set(d, arg) { const { b } = bucket(arg); b.data = d; b.at = Date.now(); b.failedAt = 0; },
    clear() { buckets.clear(); },
  };
}
/* TTL 统一：日志 4.5s（原 5s/4.5s/8s 三套）、设备 2.5s（原 2.5s/15s/8s）、
   更新状态 15s（状态变化极慢）、接口配置 8s、链路质量 6s（原 30s/30s/45s/6s 四套）。 */
const logsShared = createSharedLoader('logs-data', () => '/api/config?section=logs', 4500);
const devicesShared = createSharedLoader('devices-data', () => '/api/devices', 2500);
const updateShared = createSharedLoader('update-data', () => '/api/update/status', 15000);
const interfacesShared = createSharedLoader('interfaces-data', () => '/api/config?section=interfaces', 8000);
/* 路由页额外读取的地址表 / Netwatch 原始行也纳入共享源：
   刷新时 TTL 内直接复用，避免每次点击路由页都重新打 RouterOS。 */
const ipAddressesShared = createSharedLoader('ip-addresses-data', () => '/api/config?section=ipAddresses', 8000);
const ipv6AddressesShared = createSharedLoader('ipv6-addresses-data', () => '/api/config?section=ipv6Addresses', 8000);
const netwatchShared = createSharedLoader('netwatch-data', () => '/api/config?section=netwatch', 8000);
/* webUI 审计日志也纳入共享源：铃铛通知与设置页共用同一份，避免各自轮询 /api/audit */
const auditShared = createSharedLoader('audit-data', () => '/api/audit', 15000);
const qualityShared = createSharedLoader('quality-data', (q) => {
  const p = q || {};
  return '/api/link-quality?mode=' + encodeURIComponent(p.mode || 'netwatch')
    + (p.device ? '&device=' + encodeURIComponent(p.device) : '')
    + (p.targets ? '&targets=' + p.targets : '');
}, 6000);
/* DPI 统计/管理读接口也纳入共享源：按 path 分桶（含 query），TTL 内并发去重。
   洞察首次打开慢的主因是缓存反复失效 + 前端 TTL 过短导致切页就真打后端。
   后端已有 30s 响应快照且落库版本递增节流到 10s，前端 TTL 取 4000ms：
   3s 轮询下多数请求直接命中内存，写操作后由 clearDpiData 强制失效保证新鲜。 */
const dpiShared = createSharedLoader('dpi-data', (p) => '/api/dpi' + (p || ''), 4000,
  { timeout: 5000, throwOnFirstError: true });
/* 固件更新进度共享源：后台任务写入唯一快照，多个页面/弹窗共用同一份，避免重复轮询 */
const fwProgressShared = createSharedLoader('fw-progress-data', (id) => '/api/firmware/progress?device=' + encodeURIComponent(id || ''), 1500);
window.sharedData = { logs: logsShared, devices: devicesShared, update: updateShared, interfaces: interfacesShared, quality: qualityShared, ipAddresses: ipAddressesShared, ipv6Addresses: ipv6AddressesShared, netwatch: netwatchShared, audit: auditShared, dpi: dpiShared, fwProgress: fwProgressShared };
/* 切换设备时清空按设备隔离的缓存，避免 TTL 内显示上一台设备的数据 */
window.clearSharedData = () => Object.values(window.sharedData).forEach((x) => x.clear());
window.loadLogsData = (force) => logsShared.load(force);
window.loadDevicesShared = (force) => devicesShared.load(force);
window.loadUpdateStatus = (force) => updateShared.load(force);
window.loadInterfacesData = (force) => interfacesShared.load(force);
window.loadIpAddressesData = (force) => ipAddressesShared.load(force);
window.loadIpv6AddressesData = (force) => ipv6AddressesShared.load(force);
window.loadNetwatchData = (force) => netwatchShared.load(force);
window.loadAuditData = (force) => auditShared.load(force);
window.loadQualityData = (q, force) => qualityShared.load(force, q);
/* DPI：loadDpiData(path, force) 读；写操作后 clearDpiData() 让所有分桶立即失效 */
window.loadDpiData = (p, force) => dpiShared.load(force, p);
window.clearDpiData = () => dpiShared.clear();
window.loadFwProgress = (id, force) => fwProgressShared.load(force, id);

/* ================= 主题：配色风格 × 深浅模式 两套独立维度 =================
   theme = 配色风格；mode = light / dark / system，可任意组合，例如「深色 + 樱粉」。 */
const THEMES = ['default', 'ocean', 'aurora', 'sakura', 'forest', 'amber', 'violet', 'coffee', 'mint', 'mono', 'glass', 'porcelain', 'liquid'];
const MODES = ['light', 'dark', 'system'];
const MODE_ICON = { light: '☀', dark: '☾', system: '◐' };
const qs = new URLSearchParams(location.search);
const urlTheme = qs.get('theme'), urlMode = qs.get('mode');
const legacyTheme = localStorage.getItem('ros-traffic-theme'); // 旧版本单一主题键
/* 默认经典蓝；旧的 unifi 主题已移除，历史偏好自动回落到经典蓝 */
let theme;
if (THEMES.includes(urlTheme)) theme = urlTheme;
else {
  const savedTheme = localStorage.getItem('ros-theme');
  if (savedTheme === 'unifi') theme = 'default';
  else if (THEMES.includes(savedTheme)) theme = savedTheme;
  else if (legacyTheme && THEMES.includes(legacyTheme)) theme = legacyTheme;
  else theme = 'default';
}
let mode = MODES.includes(urlMode) ? urlMode : (MODES.includes(localStorage.getItem('ros-mode')) ? localStorage.getItem('ros-mode')
  : (legacyTheme === 'dark' || legacyTheme === 'light' ? legacyTheme : 'system'));
if (!THEMES.includes(theme)) theme = 'default';
const systemDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)');
function effectiveMode() { return mode === 'system' ? (systemDark && systemDark.matches ? 'dark' : 'light') : mode; }
function cssVar(name, fallback) {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v || fallback;
}
function themeFill(name, fallback, alpha) {
  /* 深色主题的强调色是 color-mix()：自定义属性读出来仍是原始表达式，
     画布无法直接给它加透明度。用隐藏探针取计算后的具体颜色，再统一转 rgba。 */
  let c = cssVar(name, fallback);
  if (/color-mix\(|^color\(|var\(/.test(c)) {
    try {
      const probe = document.createElement('span');
      probe.style.cssText = 'position:absolute;left:-9999px;opacity:0;pointer-events:none';
      probe.style.color = `var(${name}, ${fallback})`;
      document.body.appendChild(probe);
      c = getComputedStyle(probe).color || c;
      probe.remove();
    } catch (e) { /* 老浏览器退回原色 */ }
  }
  let r, g, b;
  if (c.startsWith('#')) {
    let h = c.slice(1);
    if (h.length === 3) h = h.split('').map((x) => x + x).join('');
    if (h.length === 4) h = h.slice(0, 3);
    const n = parseInt(h, 16);
    if (Number.isFinite(n)) { r = (n >> 16) & 255; g = (n >> 8) & 255; b = n & 255; }
  } else {
    const m = c.match(/rgba?\(([^)]+)\)/i);
    if (m) {
      const p = m[1].split(/[,\s/]+/).filter(Boolean).map(Number);
      [r, g, b] = p;
    } else {
      const cm = c.match(/color\(\s*srgb\s+([^)\s]+)\s+([^)\s]+)\s+([^)\s]+)/i);
      if (cm) [r, g, b] = cm.slice(1).map((x) => x.endsWith('%') ? parseFloat(x) * 2.55 : parseFloat(x) * 255);
    }
  }
  if ([r, g, b].every((x) => Number.isFinite(x))) return `rgba(${Math.round(r)},${Math.round(g)},${Math.round(b)},${alpha})`;
  return c;
}
function applyTheme(persist) {
  window.PageRuntime.sync({ theme, mode });
  const root = document.documentElement;
  /* 切换瞬间开启过渡，420ms 后撤掉，避免影响日常 hover / 拖拽性能 */
  root.classList.add('theme-switching');
  clearTimeout(applyTheme._timer);
  applyTheme._timer = setTimeout(() => root.classList.remove('theme-switching'), 420);
  root.dataset.theme = theme;
  root.dataset.mode = mode;
  root.dataset.scheme = effectiveMode(); // 实际生效的深浅，供 CSS 复用
  const sel = $('themeSelect');
  if (sel) {
    const labels = THEMES.map((x) => esc(t('theme_' + x) || x)).join('|');
    if (sel.dataset.labels !== labels) { PageRuntime.patch(sel, THEMES.map((x) => `<option value="${x}">${esc(t('theme_' + x) || x)}</option>`).join('')); sel.dataset.labels = labels; }
    sel.value = theme;
  }
  const mb = $('modeBtn');
  if (mb) {
    mb.dataset.mode = mode;
    if (typeof window.__paintModeBtn === 'function') window.__paintModeBtn();
    else {
      mb.textContent = MODE_ICON[mode];
      mb.title = MODE_ICON[mode] + ' ' + (t('mode_' + mode) || mode);
    }
  }
  if (persist === false) return;
  try { localStorage.setItem('ros-theme', theme); localStorage.setItem('ros-mode', mode); localStorage.setItem('ros-theme-v2', '1'); } catch (e) { /* ignore */ }
}
if (systemDark && systemDark.addEventListener) systemDark.addEventListener('change', () => { if (mode === 'system') { applyTheme(false); if (state.section === 'dashboard') renderDashboard(); } });

/* 动画效果总开关（记忆偏好，关闭后所有 CSS 动画/过渡立即停用） */
/* 动画总开关 UI 已移除：始终默认开启（拓扑图内仍可单独控制） */
let motionOn = true;
function applyMotion() {
  const root = document.documentElement;
  root.dataset.motion = motionOn ? 'on' : 'off';
  const btn = $('motionBtn');
  if (btn) {
    btn.textContent = motionOn ? '✦' : '✧';
    btn.classList.toggle('off', !motionOn);
    btn.title = (motionOn ? L('关闭动画', 'Turn motion off') : L('开启动画', 'Turn motion on')) + ' / Motion';
  }
  try { localStorage.setItem('ros-motion', motionOn ? 'on' : 'off'); } catch (e) { /* ignore */ }
}
applyMotion();

/* ================= 工具 ================= */
function fmtRate(bps) {
  let v = Number(bps) || 0, i = 0; const u = ['bps', 'Kbps', 'Mbps', 'Gbps'];
  while (v >= 1000 && i < 3) { v /= 1000; i++; }
  return { v: v.toFixed(v >= 100 ? 0 : v >= 10 ? 1 : 2), u: u[i] };
}
const fmtRateStr = (b) => { const r = fmtRate(b); return r.v + ' ' + r.u; };
/* 字节速率：拓扑 / IP 监控 / DHCP 租约统一用 B/s、KB/s、MB/s、GB/s（1024 进制），
   与 qBittorrent / Transmission 等客户端口径一致，便于直接对比。入参是 bit/s。 */
function fmtBytesRate(bps) {
  let b = (Number(bps) || 0) / 8, i = 0; const u = ['B/s', 'KB/s', 'MB/s', 'GB/s'];
  while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; }
  if (b === 0) return { v: '0', u: u[i] };
  return { v: b.toFixed(b >= 100 ? 0 : b >= 10 ? 1 : 2), u: u[i] };
}
function splitBytes(b) {
  b = Number(b) || 0; let i = 0; const u = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; }
  return { v: b.toFixed(b >= 100 ? 0 : b >= 10 ? 1 : 2), u: u[i] };
}
function fmtBytes(b) { const p = splitBytes(b); return p.v + ' ' + p.u; }
/* 精确字节（带千分位）：连接表/TOP10 用，每秒递增肉眼可见；悬浮 title 仍显示易读单位 */
function fmtBytesExact(b) { return (Number(b) || 0).toLocaleString('en-US'); }
function fmtUptime(s) {
  if (s == null || !Number.isFinite(Number(s))) return '—';
  s = Math.max(0, Math.floor(Number(s)));
  const d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60), sec = s % 60;
  if (lang === 'zh') {
    if (d) return `${d}天${h}时${m}分`;
    if (h) return `${h}时${m}分`;
    if (m) return `${m}分${sec}秒`;
    return `${sec}秒`;
  }
  if (d) return `${d}d ${h}h ${m}m`;
  if (h) return `${h}h ${m}m`;
  if (m) return `${m}m ${sec}s`;
  return `${sec}s`;
}
function fmtTime(ts) { const d = new Date(ts); return [d.getHours(), d.getMinutes(), d.getSeconds()].map((x) => String(x).padStart(2, '0')).join(':'); }
function toast(msg, kind = '') {
  /* 统一走设计稿 toast：补齐必填项等调用使用 (title, desc, kind) 三参，其余沿用 (msg, kind) */
  if (window.UI && typeof window.UI.toast === 'function') {
    const k = (kind === 'ok' || kind === 'err') ? (kind === 'ok' ? 'success' : 'danger') : kind;
    window.UI.toast(msg, k);
    return;
  }
  const el = document.createElement('div'); el.className = 'toast ' + kind; el.textContent = msg;
  $('toastWrap').appendChild(el);
  setTimeout(() => { el.style.opacity = '0'; el.style.transition = 'opacity .3s'; setTimeout(() => el.remove(), 300); }, 3200);
}
async function api(path, opts) {
  /* 所有配置类接口自动带上当前设备；设备管理/目录接口除外 */
  if (state.deviceId && /^\/api\/(config|action|snapshot|history|status|usage|topology|link-quality)(\?|$)/.test(path)) {
    path += (path.includes('?') ? '&' : '?') + 'device=' + encodeURIComponent(state.deviceId);
  }
  const r = await fetch(path, opts);
  let d; try { d = await r.json(); } catch (e) { throw new Error('HTTP ' + r.status); }
  if (r.status === 401 && d.loginRequired) {
    /* 双保险：仅当服务端确实开启了登录保护时才跳转，避免 auth 关闭时误跳登录页形成死循环 */
    try {
      const au = await fetch('/api/auth').then((x) => x.json());
      if (au && au.enabled === true && !au.authenticated) {
        location.href = '/login.html?next=' + encodeURIComponent(location.pathname + location.search);
        throw new Error('Unauthorized');
      }
    } catch (e) { if (e && e.message === 'Unauthorized') throw e; }
    throw new Error(d.error || 'HTTP 401');
  }
  if (!r.ok || d.error) throw new Error(d.error || ('HTTP ' + r.status));
  return d;
}

/* ---------------------------------------------------------------------------
   DPI 流量嗅探自动接入
   普通用户不需要理解 sniff-target / IPFIX 概念：连接上 RouterOS 后，
   以「当前浏览器访问本服务的局域网 IPv4」作为采集端地址，让 ros-center
   幂等地在 RouterOS 建好 traffic-flow(IPFIX) + DNS/SNI 嗅探规则 + FastTrack 放行。
   - 采集端地址必须是从浏览器访问的地址：ROS 把 UDP 包发回该 IP，与用户访问路径对称；
     用后端/容器 IP 在端口映射部署下会错，因此不要改成服务端推断。
   - 带节流与「已成功配置地址」记忆，避免每次进页面都写路由器；地址变化时才重配。
   - 只读用户 / 演示设备跳过；路由器暂时不可达时静默，后台 reconcile 会持续重试。
   --------------------------------------------------------------------------- */
window.__dpiAutoSetupDone = '';
window.__dpiAutoSetupBusy = false;
window.autoRouterSetup = async function autoRouterSetup(force) {
  if (typeof can === 'function' && !can('config:write')) return; // 只读用户不改路由器
  // 当前连接设备若是演示设备，跳过
  try {
    if (Array.isArray(state.devices) && state.deviceId) {
      const cur = state.devices.find((d) => d.id === state.deviceId);
      if (cur && cur.demo) return;
    }
  } catch (e) { /* ignore */ }
  const host = (location.hostname || '').trim();
  // 只在用局域网 IPv4 访问时自动配置；localhost/IPv6/域名下无法推断采集端地址，交给用户手动
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(host)) return;
  if (!force && window.__dpiAutoSetupDone === host) return;
  if (window.__dpiAutoSetupBusy) return;
  window.__dpiAutoSetupBusy = true;
  try {
    const res = await api('/api/dpi/admin/router/setup', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ host }),
    });
    if (res && res.ok) {
      window.__dpiAutoSetupDone = host;
      if (res.actions && res.actions.length) toast(t('sniff_auto_ok'), 'ok');
    } else {
      toast(t('sniff_auto_fail'), '');
    }
  } catch (e) { /* 路由器暂时不可达：保持静默，后台会定期重试 */ }
  finally { window.__dpiAutoSetupBusy = false; }
};
async function doLogout() {
  try { await fetch('/api/logout', { method: 'POST' }); } catch (e) { /* ignore */ }
  location.href = '/login.html';
}

/* ================= 弹窗 =================
   全量走 UI v2 新式弹窗（.ui-backdrop/.ui-modal），无老式兼容层。
   ESC / 点遮罩 / [data-close] 关闭由 ui-v2.js 内部统一处理。 */

function confirmModal(title, msg, danger, onConfirm) {
  const icon = danger
    ? `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M12 9v4M12 17h.01M10.3 3.9L1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/></svg>`
    : `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 8v5M12 16h.01"/></svg>`;
  UI.openModal({ title: title, body: `<div class="ui-intro${danger ? ' danger' : ''}"><div class="ui-intro-icon">${icon}</div>
      <div><b>${esc(title)}</b><div class="ui-intro-msg">${msg}</div></div></div>`, foot: `<button class="btn" data-close>${t('cancel')}</button><button class="btn ${danger ? 'danger' : 'primary'}" data-ok>${t('confirm')}</button>`, onMount: (m) => {
      m.querySelector('[data-close]').onclick = UI.closeModal;
      m.querySelector('[data-ok]').onclick = async () => { UI.closeModal(); await onConfirm(); };
    } });
}

/* ================= 导航 ================= */
const PLUS_MINUS_SVG = '<svg class="ico-plus" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M8 3.5v9M3.5 8h9"/></svg><svg class="ico-minus" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M3.5 8h9"/></svg>';
function buildNav(filter = '') {
  const nav = $('sideNav'); const f = filter.trim().toLowerCase();
  const groups = state.schema.groups;
  PageRuntime.patch(nav, groups.map((g) => {
    const items = state.schema.sections.filter((s) => s.group === g.id && (!f || tx(s.title).toLowerCase().includes(f) || s.id.includes(f) || tx(g).toLowerCase().includes(f)));
    if (!items.length) return '';
    const activeHere = items.some((s) => s.id === state.section);
    const inlineOpen = !state.collapsedGroups.has(g.id);
    const fly = state.flyoutGroup === g.id ? ' flyout-open' : '';
    return `<div class="nav-group ${activeHere ? 'has-active' : ''}${inlineOpen ? ' inline-open' : ''}${fly}" data-group="${g.id}">
      <button class="nav-group-title" data-group="${g.id}" title="${esc(tx(g))}">
        ${iconSvg(g.icon || 'grid')}<span>${esc(tx(g))}</span><span class="group-chev" aria-hidden="true">${PLUS_MINUS_SVG}</span><span class="group-count">${items.length}</span>
      </button>
      <button class="nav-group-mini" data-group="${g.id}" title="${esc(tx(g))}">
        ${iconSvg(g.icon || 'grid')}<span class="nav-mini-label">${esc(tx(g))}</span>
      </button>
      <div class="nav-items">
        <div class="flyout-head">${iconSvg(g.icon || 'grid')}<span>${esc(tx(g))}</span></div>
        ${items.map((s) =>
        `<button class="nav-item ${s.id === state.section ? 'active' : ''}" data-section="${s.id}" title="${esc(tx(s.title))}">
          ${iconSvg(sectionIconName(s))}<span class="nav-label">${esc(tx(s.title))}</span></button>`).join('')}
      </div></div>`;
  }).join(''));
  nav.querySelectorAll('.nav-item').forEach((b) => b.onclick = () => navigate(b.dataset.section));
  const toggleGroup = (e) => {
    e.stopPropagation();
    if (window.innerWidth <= 1180) return;
    const id = e.currentTarget.dataset.group;
    if (window.PageRuntime && window.PageRuntime.state.sideCollapsed) {
      state.flyoutGroup = state.flyoutGroup === id ? '' : id;
    } else {
      if (state.collapsedGroups.has(id)) state.collapsedGroups.delete(id);
      else state.collapsedGroups.add(id);
      saveCollapsedGroups();
      state.flyoutGroup = '';
    }
    if (window.PageRuntime) window.PageRuntime.sync({ flyoutGroup: state.flyoutGroup });
    buildNav($('navSearch').value);
  };
  nav.querySelectorAll('.nav-group-title, .nav-group-mini').forEach((b) => b.onclick = toggleGroup);
  const fold = $('foldAllBtn');
  if (fold) fold.textContent = groups.every((g) => state.collapsedGroups.has(g.id)) ? '+' : '−';
  renderMobileNav();
}
function saveCollapsedGroups() {
  try { localStorage.setItem('ros-traffic-groups', JSON.stringify([...state.collapsedGroups])); } catch (e) { /* ignore */ }
}
/* 手机端导航：右上角按钮向下弹出菜单，选中一项后自动收起 */
function renderMobileNav(filter = '') {
  const list = $('mnmList'); if (!list || !state.schema) return;
  const f = filter.trim().toLowerCase();
  PageRuntime.patch(list, state.schema.groups.map((g) => {
    const items = state.schema.sections.filter((s) => s.group === g.id &&
      (!f || tx(s.title).toLowerCase().includes(f) || s.id.includes(f) || tx(g).toLowerCase().includes(f)));
    if (!items.length) return '';
    return `<div class="mnm-group">${esc(tx(g))}</div>` + items.map((s) =>
      `<button class="mnm-item ${s.id === state.section ? 'active' : ''}" data-section="${esc(s.id)}" title="${esc(tx(s.title))}">
        ${iconSvg(sectionIconName(s))}<span>${esc(tx(s.title))}</span></button>`).join('');
  }).join('') || `<div class="mnm-group">${esc(L('没有匹配的菜单', 'No matching menu'))}</div>`);
  list.querySelectorAll('.mnm-item').forEach((b) => b.onclick = () => {
    closeMobileNav(); navigate(b.dataset.section);
  });
}
/* 移动端侧栏：设计稿抽屉式（左侧滑出 + 半透明遮罩），不再用右上角下拉菜单 */
function closeMobileNav() {
  const sb = $('sidebar'), bd = $('navBackdrop'), btn = $('mobileNavBtn');
  if (sb) sb.classList.remove('mobile-open');
  if (bd) bd.classList.remove('show');
  document.body.classList.remove('nav-open');
  if (btn) btn.setAttribute('aria-expanded', 'false');
  /* 兼容：若旧的右上角下拉菜单仍被打开，一并收起 */
  const menu = $('mobileNavMenu');
  if (menu) menu.hidden = true;
}
function openMobileNav() {
  const sb = $('sidebar'), bd = $('navBackdrop'), btn = $('mobileNavBtn');
  if (!sb || !btn) return;
  const open = !sb.classList.contains('mobile-open');
  if (open) {
    sb.classList.add('mobile-open');
    if (bd) bd.classList.add('show');
    document.body.classList.add('nav-open');
    btn.setAttribute('aria-expanded', 'true');
    /* 手机端抽屉里搜索框在侧栏顶部侧栏搜索（#navSearch），聚焦它 */
    const inp = $('navSearch');
    if (inp && getComputedStyle(inp).display !== 'none') setTimeout(() => inp.focus(), 30);
  } else closeMobileNav();
}
/* Command+K / Ctrl+K：聚焦侧栏搜索，折叠时自动展开 */
function focusNavSearch() {
  const sb = $('sidebar'), inp = $('navSearch'), box = $('sideSearch');
  if (!sb || !inp) return;
  /* 手机端：快捷键打开右上角菜单的搜索框 */
  if (window.innerWidth <= 720) { if ($('mobileNavMenu') && $('mobileNavMenu').hidden) openMobileNav(); return; }
  if (sb.classList.contains('collapsed')) {
    sb.classList.remove('collapsed');
    try { localStorage.setItem('ros-traffic-collapsed', '0'); } catch (e) { /* ignore */ }
    setTimeout(() => { if (state.section === 'dashboard') renderDashboard(); if (state.section === 'trafficStats') renderTrafficStats(); }, 200);
  }
  inp.focus(); inp.select();
  if (box) { box.classList.remove('shortcut-focus'); void box.offsetWidth; box.classList.add('shortcut-focus'); setTimeout(() => box.classList.remove('shortcut-focus'), 1000); }
}
document.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && (e.key === 'k' || e.key === 'K')) { e.preventDefault(); focusNavSearch(); }
});
/* 按分类 id 匹配图标，未命中时按名称关键字兜底 */
const SECTION_ICONS = {
  dashboard: 'gauge', trafficStats: 'chart', connections: 'link', ipMonitor: 'speed',
  dpiApps: 'layers', dpiPeople: 'users', dpiDestinations: 'globe', dpiProxy: 'route', dpiRules: 'shield',
  quickSetup: 'sliders', updates: 'package',
  interfaces: 'ethernet', ipAddresses: 'ip', dhcpClients: 'monitor', dhcpServers: 'server',
  dhcpNetworks: 'subnet', dhcpLeases: 'clipboard', dhcpOptions: 'tag', dhcpOptionSets: 'clipboard', dns: 'globe', dnsStatic: 'pin',
  routes: 'route', pools: 'database', neighbors: 'radar',
  firewallFilter: 'filter', firewallNat: 'nat', firewallMangle: 'tag', firewallRaw: 'shield', addressLists: 'addressBook', servicePorts: 'ports',
  firewall6Filter: 'filter', firewall6Mangle: 'tag', firewall6Raw: 'shield', addressLists6: 'addressBook', servicePorts6: 'ports',
  wifi: 'wifi', wirelessSec: 'lock', capsmanCtl: 'router', wifiConfig: 'sliders',
  wifiProv: 'code', wifiCap: 'plug', wifiRemote: 'monitor', wifiReg: 'users',
  pppSecrets: 'key', pppProfiles: 'sliders', pppActive: 'userCheck', wireguard: 'tunnel', wgPeers: 'nodes',
  simpleQueues: 'speed', queueTree: 'tree',
  identity: 'router', clock: 'clock', ntp: 'clockSync', users: 'user', userGroups: 'users',
  services: 'toggle', schedulers: 'calendar', scripts: 'code', systemPackage: 'package', logs: 'log',
};
function sectionIconName(s) {
  if (SECTION_ICONS[s.id]) return SECTION_ICONS[s.id];
  const n = (s.id + ' ' + (typeof s.title === 'string' ? s.title : JSON.stringify(s.title || {}))).toLowerCase();
  if (/filter|firewall/.test(n)) return 'filter';
  if (/nat/.test(n)) return 'nat';
  if (/wireguard|tunnel|vpn|ppp/.test(n)) return 'tunnel';
  if (/queue|bandwidth|限速/.test(n)) return 'speed';
  if (/dns|domain/.test(n)) return 'globe';
  if (/user|account/.test(n)) return 'user';
  if (/log/.test(n)) return 'log';
  if (/route/.test(n)) return 'route';
  if (/dhcp|pool|address/.test(n)) return 'ip';
  if (/wifi|wireless/.test(n)) return 'wifi';
  if (/system|setting|config/.test(n)) return 'gear';
  return 'grid';
}
function iconSvg(name) {
  const p = {
    grid: '<rect x="2" y="2" width="5" height="5" rx="1"/><rect x="9" y="2" width="5" height="5" rx="1"/><rect x="2" y="9" width="5" height="5" rx="1"/><rect x="9" y="9" width="5" height="5" rx="1"/>',
    network: '<rect x="1" y="2" width="5" height="4" rx="1"/><rect x="10" y="2" width="5" height="4" rx="1"/><rect x="5.5" y="10" width="5" height="4" rx="1"/><path d="M3.5 6v2h9V6M8 8v2"/>',
    shield: '<path d="M8 1.5 14 4v4c0 3.5-2.5 5.5-6 6.5C4.5 13.5 2 11.5 2 8V4z"/>',
    shield6: '<path d="M8 1.5 14 4v4c0 3.5-2.5 5.5-6 6.5C4.5 13.5 2 11.5 2 8V4z"/><path d="M2.5 7h11M5 4.5h6"/>',
    wifi: '<path d="M1.5 5.5a10 10 0 0 1 13 0M4 8a6.5 6.5 0 0 1 8 0M6.5 10.5a3 3 0 0 1 3 0"/><circle cx="8" cy="13" r="1" fill="currentColor"/>',
    vpn: '<rect x="2" y="7" width="12" height="7" rx="2"/><path d="M5 7V5a3 3 0 0 1 6 0v2"/>',
    queue: '<path d="M2 3h12M2 8h8M2 13h5"/>',
    gear: '<circle cx="8" cy="8" r="2.5"/><path d="M8 1v2M8 13v2M1 8h2M13 8h2M3 3l1.5 1.5M11.5 11.5 13 13M13 3l-1.5 1.5M4.5 11.5 3 13"/>',
    log: '<rect x="2" y="2" width="12" height="12" rx="2"/><path d="M5 5h6M5 8h6M5 11h4"/>',
    gauge: '<path d="M2.5 12a5.5 5.5 0 1 1 11 0"/><path d="M8 11.5 11 7"/><circle cx="8" cy="11.5" r="1" fill="currentColor"/>',
    activity: '<path d="M1 8h3l2-5 3 10 2-5h4"/>',
    chart: '<path d="M2 14V8M6 14V4M10 14v-4M14 14V6" stroke="currentColor" stroke-width="2" fill="none"/>',
    tools: '<path d="M13.2 2.8a3.5 3.5 0 0 0-4.6 4.5L3.4 12.5a1.3 1.3 0 0 0 1.8 1.8l5.2-5.2a3.5 3.5 0 0 0 4.6-4.6l-2.4 2.4-2-.5-.6-1.8z"/>',
    link: '<path d="M6 10l4-4"/><path d="M7.5 4.5 9 3a3 3 0 0 1 4.2 4.2l-1.7 1.7"/><path d="M8.5 11.5 7 13a3 3 0 0 1-4.2-4.2l1.7-1.7"/>',
    layers: '<path d="M8 2 14 5 8 8 2 5z"/><path d="M2 8l6 3 6-3M2 11l6 3 6-3"/>',
    ethernet: '<rect x="2" y="5" width="12" height="7" rx="1"/><path d="M5 2v3M8 2v3M11 2v3M5 12v2M8 12v2M11 12v2"/>',
    ip: '<circle cx="8" cy="8" r="6"/><path d="M2 8h12M8 2c2 2 2 10 0 12M8 2c-2 2-2 10 0 12"/>',
    monitor: '<rect x="2" y="3" width="12" height="8" rx="1"/><path d="M1 13h14M6 11h4"/>',
    server: '<rect x="2" y="2" width="12" height="5" rx="1"/><rect x="2" y="9" width="12" height="5" rx="1"/><circle cx="4" cy="4.5" r=".8" fill="currentColor"/><circle cx="4" cy="11.5" r=".8" fill="currentColor"/><path d="M7 4.5h4M7 11.5h4"/>',
    subnet: '<rect x="1.5" y="2" width="13" height="5" rx="1"/><path d="M4 10h9M4 13h6"/>',
    clipboard: '<rect x="3" y="3" width="10" height="12" rx="1"/><path d="M6 3V1.5h4V3M5.5 7h5M5.5 10h5"/>',
    globe: '<circle cx="8" cy="8" r="6"/><path d="M2 8h12M8 2c2.2 2 2.2 10 0 12"/>',
    pin: '<path d="M8 9.5a3 3 0 1 0 0-6 3 3 0 0 0 0 6z"/><path d="M8 9.5V14"/>',
    route: '<circle cx="3" cy="12.5" r="1.5"/><circle cx="13" cy="3.5" r="1.5"/><path d="M4.5 12.5h4a2.5 2.5 0 0 0 0-5h-1a2.5 2.5 0 0 1 0-5h4"/>',
    database: '<ellipse cx="8" cy="4" rx="5.5" ry="2"/><path d="M2.5 4v8c0 1.1 2.5 2 5.5 2s5.5-.9 5.5-2V4M2.5 8c0 1.1 2.5 2 5.5 2s5.5-.9 5.5-2"/>',
    radar: '<circle cx="8" cy="8" r="6"/><circle cx="8" cy="8" r="2"/><path d="M8 8 12 4"/>',
    filter: '<path d="M2 3h12l-5 5.5V13l-2 1V8.5z"/>',
    nat: '<path d="M2 5h9M8 2l3 3-3 3M14 11H5M8 8l-3 3 3 3"/>',
    tag: '<path d="M8 2H3v5l6 6 5-5z"/><circle cx="5.5" cy="4.5" r=".9" fill="currentColor"/>',
    addressBook: '<rect x="3" y="2" width="11" height="12" rx="1"/><path d="M6 2v12M8 6h4M8 9h4"/>',
    ports: '<rect x="2" y="2" width="12" height="12" rx="1"/><rect x="4" y="4" width="3" height="2"/><rect x="9" y="4" width="3" height="2"/><rect x="4" y="10" width="3" height="2"/><rect x="9" y="10" width="3" height="2"/>',
    lock: '<rect x="3" y="7" width="10" height="7" rx="1"/><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2"/>',
    key: '<circle cx="5" cy="11" r="2.5"/><path d="M6.8 9.2 13 3M11 3h2v2"/>',
    sliders: '<path d="M2 4h12M2 8h12M2 12h12"/><circle cx="5" cy="4" r="1.5" fill="var(--side-2)"/><circle cx="11" cy="8" r="1.5" fill="var(--side-2)"/><circle cx="7" cy="12" r="1.5" fill="var(--side-2)"/>',
    users: '<circle cx="6" cy="5" r="2"/><path d="M2 13c0-2.5 1.8-4 4-4s4 1.5 4 4"/><path d="M11 4.5a2 2 0 0 1 0 4M12 9.5c1.5.6 2 1.9 2 3.5"/>',
    userCheck: '<circle cx="6" cy="5" r="2"/><path d="M2 13c0-2.5 1.8-4 4-4s4 1.5 4 4"/><path d="M10 12l2 2 3.5-4"/>',
    tunnel: '<path d="M2 12c3 0 3-8 6-8s3 8 6 8"/><path d="M2 8h12"/>',
    nodes: '<circle cx="3" cy="8" r="2"/><circle cx="13" cy="4" r="2"/><circle cx="13" cy="12" r="2"/><path d="M5 7l6-2M5 9l6 2"/>',
    speed: '<path d="M2 12a6 6 0 1 1 12 0"/><path d="M8 12l4-5M4 12h8"/>',
    tree: '<rect x="6" y="2" width="4" height="3" rx=".5"/><rect x="1" y="11" width="4" height="3" rx=".5"/><rect x="11" y="11" width="4" height="3" rx=".5"/><path d="M8 5v3M3 11V9h10v2"/>',
    plug: '<path d="M5 2v4M11 2v4"/><path d="M3 6h10v2a5 5 0 0 1-5 5 5 5 0 0 1-5-5z"/><path d="M8 13v2"/>',
    router: '<rect x="1.5" y="6" width="13" height="6" rx="1"/><circle cx="4" cy="9" r=".9" fill="currentColor"/><circle cx="6.5" cy="9" r=".9" fill="currentColor"/><path d="M10 9h2M4 3v3M12 3v3"/>',
    clock: '<circle cx="8" cy="8" r="6"/><path d="M8 4v4l3 2"/>',
    clockSync: '<circle cx="8" cy="8" r="5.5"/><path d="M8 5v3.5l2.5 1.5"/><path d="M12.5 3.5 14 5M3.5 12.5 2 11"/>',
    user: '<circle cx="8" cy="5" r="2.5"/><path d="M3 14c0-3 2.2-5 5-5s5 2 5 5"/>',
    toggle: '<rect x="2" y="5" width="12" height="6" rx="3"/><circle cx="10.5" cy="8" r="1.6" fill="currentColor"/>',
    calendar: '<rect x="2" y="3" width="12" height="11" rx="1"/><path d="M2 6h12M5 1.5v3M11 1.5v3M5 9h2M9 9h2M5 12h2"/>',
    code: '<path d="M6 4 2 8l4 4M10 4l4 4-4 4"/>',
    package: '<path d="M8 1.5 14 4.5v7L8 14.5 2 11.5v-7z"/><path d="M2 4.5 8 8l6-3.5M8 8v6.5"/>',
  };
  return `<svg class="nav-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round">${p[name] || p.grid}</svg>`;
}
/* ================= 多设备切换 ================= */
function renderDevicePicker() {
  const sel = $('deviceSelect'); if (!sel) return;
  PageRuntime.patch(sel, state.devices.map((d) => `<option value="${esc(d.id)}">${esc(d.name)}</option>`).join(''));
  sel.value = state.deviceId;
  const cur = state.devices.find((d) => d.id === state.deviceId);
  $('deviceDot').classList.toggle('live', !!(cur && (cur.status.mode === 'live' || cur.status.connected)));
}
/* v2.0.35 起设备 ID 从 dev-<时间戳> 改成显示名 slug；历史 localStorage 键仍按旧 ID 拼，
   升级后读不到，用户体感像「配置全丢了」。当前键缺失时，把同前缀的 dev-<数字> 旧键搬过来。
   只读拷贝、不删旧键，重复调用安全（当前键已存在就跳过）。 */
function rcv2MigrateKeys() {
  const id = (($('deviceSelect') || {}).value || state.deviceId || '');
  if (!id) return;
  const prefixes = [
    'rosCenter.qualityTargets.', 'rosCenter.topologyQuality.',
    'rosCenter.qualityThresholds.', 'rosCenter.topologyLinkTypes.',
    'rosCenter.topologyCategories.', 'rosCenter.dash.', 'rosCenter.links.',
  ];
  try {
    prefixes.forEach((p) => {
      if (localStorage.getItem(p + id) != null) return;
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.indexOf(p) === 0 && /^dev-\d+$/.test(k.slice(p.length))) {
          localStorage.setItem(p + id, localStorage.getItem(k));
          return;
        }
      }
    });
  } catch (e) { /* ignore */ }
}
async function loadDevices(keepLocal, force) {
  try {
    const d = await loadDevicesShared(force);
    if (!d) return null;
    state.devices = d.devices || [];
    state.devicePrimary = d.activeId || '';
    state.webPort = d.webPort || 10086; state.hostPort = d.hostPort || 0;
    if (!keepLocal && !state.deviceId) {
      const urlDev = new URLSearchParams(location.search).get('device');
      const nameDev = new URLSearchParams(location.search).get('dev');
      const saved = localStorage.getItem('ros-traffic-device');
      const wanted = urlDev || (nameDev && (state.devices.find((x) => x.name === nameDev) || {}).id) || saved;
      state.deviceId = state.devices.some((x) => x.id === wanted) ? wanted : state.devicePrimary;
    }
    if (!state.devices.some((x) => x.id === state.deviceId)) state.deviceId = state.devicePrimary;
    renderDevicePicker();
    return d;
  } catch (e) { return null; }
}
async function switchDevice(id, silent) {
  if (!id || id === state.deviceId || !state.devices.some((d) => d.id === id)) return;
  state.deviceId = id;
  window.PageRuntime.sync({ deviceId: id });
  try { localStorage.setItem('ros-traffic-device', id); } catch (e) { /* ignore */ }
  state.points = []; state.resourceHistory = []; state.connHistory = []; state.ifHistory.clear(); restoreDashIface();
  state.latest = null; state.connRows = []; state.usageData = null; state.usageDetailPage = 1; state.usageIfaceSig = '';
  clearSharedData();
  state.ipRatesRows = []; state.rateMeta = null; rateShared.at = 0;
  renderDevicePicker();
  rcv2MigrateKeys();
  if (socket) { const old = socket; socket = null; old.onclose = null; old.close(); }
  connect();
  await loadSnapshot();
  /* 按新设备 RouterOS 版本重新拉取 schema（后端能力过滤），再重建当前页 */
  try { await loadSchema(); } catch (e) { /* ignore */ }
  filterSchemaByAccess();
  if (!state.schema.sections.some((s) => s.id === state.section)) state.section = 'dashboard';
  await loadRateData(true);
  const sec = state.schema && state.schema.sections.find((s) => s.id === state.section);
  if (sec && sec.path && $('tbody')) { try { await loadRows(sec); } catch (e) { /* ignore */ } }
  try { await loadConnData(true); } catch (e) { /* ignore */ }
  updateCompatBar();
  renderPage();
  if (!silent) { const d = state.devices.find((x) => x.id === id); toast(t('device_switch') + ' ' + (d ? d.name : ''), 'ok'); }
  /* 切换设备后按当前 LAN 地址自动配好该 RouterOS 的流量嗅探（全局函数内按地址去重，地址未变则跳过） */
  if (typeof window.autoRouterSetup === 'function') window.autoRouterSetup();
}

/* RouterOS 版本化 schema：后端按设备主版本下发裁剪后的目录；
   后端未打包 capabilities.json 时回退原始目录，由 ros-caps.js 离线兜底。 */
function currentRosVersion() {
  try {
    const list = (window.state && state.devices) || [];
    const dev = list.find((d) => d.id === state.deviceId) || list.find((d) => d.enabled !== false);
    if (!dev) return '';
    return (dev.status && dev.status.version) || dev.version || '';
  } catch (e) { return ''; }
}
function schemaUrl() {
  const v = currentRosVersion();
  return v ? '/api/schema?version=' + encodeURIComponent(v) : '/api/schema';
}
async function loadSchema() {
  const data = await api(schemaUrl());
  state.schema = data;
  state.schemaCompat = data && data._compat ? data._compat : null;
  return data;
}
function updateCompatBar() {
  const bar = $('compatBar');
  if (!bar) return;
  const c = state.schemaCompat;
  const hidden = c ? ((c.hiddenFields || 0) + (c.hiddenSections || 0)) : 0;
  if (!c || !hidden || sessionStorage.getItem('ros-compat-dismiss') === '1') { bar.hidden = true; return; }
  const ver = currentRosVersion() || ('v' + c.major);
  const txt = L(
    '已按 RouterOS ' + ver + ' 适配：隐藏 ' + (c.hiddenSections || 0) + ' 个仅 v7 菜单、' + (c.hiddenFields || 0) + ' 个不兼容字段',
    'Adapted to RouterOS ' + ver + ': ' + (c.hiddenSections || 0) + ' v7-only menus and ' + (c.hiddenFields || 0) + ' unsupported fields hidden'
  );
  const el = $('compatText');
  if (el) el.textContent = txt;
  bar.title = L('依据 RouterOS 版本能力规则自动适配', 'Auto-adapted using RouterOS version capabilities') +
    ' (schemaVersion ' + (c.schemaVersion || '1.1') + ')';
  bar.hidden = false;
}
/* WebUI 能力模型：users:manage 为超级能力；未启用认证或会话数据缺失时视为全量。 */
function can(cap) {
  if (!state.authEnabled) return true;
  const caps = state.authCaps || [];
  if (!caps.length) return state.authRole === 'admin';
  return caps.indexOf(cap) >= 0 || caps.indexOf('users:manage') >= 0;
}
/* 页面级门控：页面归属能力，未列出的 RouterOS 配置页只要求 view。 */
const PAGE_CAPS = {
  logsCenter: 'logs:view', usersCenter: 'secrets:view', quickSetup: 'quicksetup:apply',
  webuiSettings: 'users:manage', webuiBackup: 'users:manage', dataPolicy: 'users:manage', updates: 'users:manage',
};
function pageCap(id) { return PAGE_CAPS[id] || 'view'; }
function roleHiddenSection(id) {
  const sec = state.schema && state.schema.sections && state.schema.sections.find((s) => s.id === id);
  if (sec && sec.adminOnly && state.authRole !== 'admin') return true;
  return !can(pageCap(id));
}
/* 按能力裁剪目录和菜单；refreshAccess() 会重新拉取 schema 复原。 */
function filterSchemaByAccess() {
  if (!state.schema) return;
  state.schema.sections = state.schema.sections.filter((s) => {
    if (s.adminOnly && state.authRole !== 'admin') return false;
    return can(pageCap(s.id));
  });
  const groupsHave = new Set(state.schema.sections.map((s) => s.group));
  state.schema.groups = state.schema.groups.filter((g) => groupsHave.has(g.id));
  if (!can('config:write')) state.schema.sections.forEach((s) => { s.writable = false; });
  /* 后端已按设备版本下发裁剪后的 schema 时不再重复过滤；
     capabilities.json 未随镜像打包时由 ros-caps.js 离线兜底。 */
  if (!state.schemaCompat && window.RosCaps && typeof window.RosCaps.apply === 'function') window.RosCaps.apply();
}
/* 权限变更（尤其改了自己所属的组）后：重取认证信息与 schema，重建菜单并重绘当前页。 */
async function refreshAccess() {
  try {
    const au = await fetch('/api/auth', { cache: 'no-store' }).then((r) => r.json());
    state.authEnabled = !!au.enabled; state.authUser = au.user || '';
    state.authRole = au.role === 'write' || au.role === 'read' ? au.role : 'admin';
    state.authCaps = Array.isArray(au.caps) ? au.caps : [];
    state.canWrite = can('config:write');
    document.body.classList.toggle('role-read', state.authRole === 'read');
    document.body.classList.toggle('role-write', state.authRole === 'write');
    await loadSchema();
    filterSchemaByAccess();
    if (!state.schema.sections.some((s) => s.id === state.section)) state.section = 'dashboard';
    updateCompatBar();
    buildNav(); renderPage();
  } catch (e) { /* ignore */ }
}
/* WebUI 账户：拥有 config:write 才展示/启用配置写操作 */
function canEditNow() { return can('config:write'); }
function navigate(id) {
  /* 数据持久化 / 备份 / 检查更新已并入 webUI 设置单页；旧入口与旧书签统一落到合并页 */
  if (id === 'dataPolicy' || id === 'webuiBackup' || id === 'updates') id = 'webuiSettings';
  if (roleHiddenSection(id)) return;
  closeMobileNav();
  state.section = id; state.rows = []; state.selectedIds.clear(); state.rowFilter = ''; state.page = 1;
  state.sort = { key: '#', dir: 'asc' };
  window.PageRuntime.sync({ section: id, flyoutGroup: '' });
  /* 分组展开/收缩由 nav-hub.js 统一控制，导航不自动展开父组 */
  buildNav(); renderPage();
  try { localStorage.setItem('ros-traffic-section', id); } catch (e) { /* ignore */ }
}

/* ================= 仪表盘速率接口 =================
   支持多选（多 WAN）：selectedIface = '__all__' 或接口名数组。
   选择结果按设备持久化；历史点带 per（每接口速率），刷新后也能重建多接口聚合趋势。 */
function dashIfaceKey() { return 'ros-dash-iface:' + (state.deviceId || 'default'); }
function dashIfaceAll() { return state.selectedIface === '__all__'; }
function dashIfaceNames() {
  const v = state.selectedIface;
  if (v === '__all__') return [];
  if (Array.isArray(v)) return v.filter(Boolean).map(String);
  return v ? [String(v)] : [];
}
/* 只表示「显式勾选」：选了全部接口时下方各接口不再打勾，避免重复多选；
   统计聚合仍由 dashIfaceAll() 单独控制，互不影响。 */
function dashIfaceHas(name) { return dashIfaceNames().indexOf(String(name)) >= 0; }
function dashIfaceLabel() {
  if (dashIfaceAll()) return t('dash_iface_all');
  const a = dashIfaceNames();
  if (a.length === 1) return a[0];
  if (!a.length) return t('dash_iface_all');
  return (lang === 'en' ? a.length + ' interfaces' : '已选 ' + a.length + ' 个接口');
}
function dashIfaceRate(d) {
  if (dashIfaceAll()) return { rx: num(d && d.totalRx), tx: num(d && d.totalTx) };
  const byName = new Map(((d && d.ifaces) || []).map((i) => [String(i.name), i]));
  let rx = 0, tx = 0;
  for (const n of dashIfaceNames()) {
    const i = byName.get(n);
    if (i) { rx += num(i.rxBps); tx += num(i.txBps); }
  }
  return { rx, tx };
}
function persistDashIface() {
  const v = dashIfaceAll() ? '__all__' : (Array.isArray(state.selectedIface) ? JSON.stringify(state.selectedIface) : state.selectedIface);
  try { localStorage.setItem(dashIfaceKey(), v); } catch (e) { /* ignore */ }
}
function pointForIface(p) {
  const base = { ts: p.ts, per: p.per || null };
  if (dashIfaceAll()) return { ...base, rx: p.rx || 0, tx: p.tx || 0 };
  let rx = 0, tx = 0;
  for (const n of dashIfaceNames()) {
    const v = p.per && p.per[n];
    if (v) { rx += v.rx || 0; tx += v.tx || 0; }
  }
  return { ...base, rx, tx };
}
function restoreDashIface() {
  let saved = '__all__';
  try { saved = localStorage.getItem(dashIfaceKey()) || '__all__'; } catch (e) { /* ignore */ }
  if (saved === '__all__') state.selectedIface = '__all__';
  else if (saved.charAt(0) === '[') {
    try { const a = JSON.parse(saved); state.selectedIface = Array.isArray(a) && a.length ? a.map(String) : '__all__'; }
    catch (e) { state.selectedIface = '__all__'; }
  } else state.selectedIface = saved; /* 兼容旧版单选 */
}
function toggleDashIface(name) {
  if (name === '__all__') state.selectedIface = '__all__';
  else {
    const a = dashIfaceNames(), i = a.indexOf(String(name));
    if (i >= 0) a.splice(i, 1); else a.push(String(name));
    state.selectedIface = a.length ? a : '__all__';
  }
  persistDashIface();
  state.points = state.points.map(pointForIface);
  closeDashIfacePop();
  if (state.section === 'dashboard') renderDashboard();
  paintDashIfacePop();
}
let dashIfacePop = null;
function ensureDashIfacePop() {
  if (dashIfacePop) return dashIfacePop;
  const el = document.createElement('div');
  el.className = 'iface-pop';
  el.id = 'dashIfacePop';
  el.hidden = true;
  PageRuntime.patch(el, `<div class="iface-pop-head">
      <div><b>${esc(t('dash_iface_title'))}</b><small>${esc(t('dash_iface_sub'))}</small></div>
      <button class="iface-pop-close" type="button" aria-label="Close">×</button>
    </div>
    <div class="iface-pop-search"><input type="search" id="dashIfaceSearch" placeholder="${esc(t('dash_iface_search'))}" autocomplete="off"></div>
    <div class="iface-pop-list" id="dashIfaceList"></div>
    <div class="iface-pop-foot">${esc(t('dash_iface_foot'))}</div>`);
  document.body.appendChild(el);
  dashIfacePop = el;
  el.querySelector('.iface-pop-close').onclick = () => closeDashIfacePop();
  el.querySelector('#dashIfaceSearch').oninput = () => renderDashIfaceList();
  el.addEventListener('click', (e) => {
    const opt = e.target.closest('.iface-opt');
    if (opt) toggleDashIface(opt.dataset.name);
  });
  return el;
}
function openDashIfacePop(btn) {
  const el = ensureDashIfacePop();
  el.hidden = false;
  const r = btn.getBoundingClientRect();
  const w = Math.min(340, Math.max(280, window.innerWidth - 24));
  el.style.width = w + 'px';
  el.style.left = Math.max(12, Math.min(r.right - w, window.innerWidth - w - 12)) + 'px';
  el.style.top = Math.min(r.bottom + 8, Math.max(12, window.innerHeight - 400)) + 'px';
  el.dataset.sig = '';
  paintDashIfacePop();
  const s = el.querySelector('#dashIfaceSearch'); s.value = ''; s.focus();
}
function closeDashIfacePop() { if (dashIfacePop) dashIfacePop.hidden = true; }
function renderDashIfaceList() {
  const el = dashIfacePop; if (!el) return;
  const d = state.latest || {};
  const q = (el.querySelector('#dashIfaceSearch').value || '').trim().toLowerCase();
  const ifaces = (d.ifaces || []).slice().sort((a, b) => ((b.rxBps || 0) + (b.txBps || 0)) - ((a.rxBps || 0) + (a.txBps || 0)));
    const allOn = dashIfaceAll();
    let html = `<button class="iface-opt${allOn ? ' active' : ''}" data-name="__all__" type="button">
      <span class="iface-opt-ic all">≡</span>
      <span class="iface-opt-main"><b>${esc(t('dash_iface_all'))}</b><small>${esc(t('dash_iface_all_sub'))}</small></span>
      <span class="iface-opt-rate"></span><span class="iface-opt-check">✓</span></button>`;
  const list = ifaces.filter((i) => !q || String(i.name).toLowerCase().includes(q));
  for (const i of list) {
    const down = i.running !== 'true' || i.disabled === 'true';
    html += `<button class="iface-opt${dashIfaceHas(i.name) ? ' active' : ''}${down ? ' down' : ''}" data-name="${esc(i.name)}" type="button">
      <span class="iface-opt-ic${down ? ' off' : ''}">${esc(String(i.type || 'eth').slice(0, 1).toUpperCase())}</span>
      <span class="iface-opt-main"><b>${esc(i.name)}</b><small>${esc([i.comment || i.type || '', down ? t('dash_iface_down') : ''].filter(Boolean).join(' · '))}</small></span>
      <span class="iface-opt-rate"></span><span class="iface-opt-check">✓</span></button>`;
  }
  if (!list.length && q) html += `<div class="iface-pop-empty">${esc(t('dash_iface_empty'))}</div>`;
  PageRuntime.patch(el.querySelector('#dashIfaceList'), html);
}
function paintDashIfacePop() {
  const d = state.latest || {}, ifaces = d.ifaces || [];
  /* 设备换了 / 部分接口消失时，剔除失效项；全部失效则回到「全部接口」 */
  if (!dashIfaceAll() && ifaces.length) {
    const known = new Set(ifaces.map((i) => String(i.name)));
    const kept = dashIfaceNames().filter((n) => known.has(n));
    if (kept.length !== dashIfaceNames().length) {
      state.selectedIface = kept.length ? kept : '__all__';
      persistDashIface();
      state.points = state.points.map(pointForIface);
    }
  }
  const el = dashIfacePop; if (!el || el.hidden) return;
  const q = (el.querySelector('#dashIfaceSearch').value || '').trim().toLowerCase();
  const sig = ifaces.map((i) => i.name).join('|') + '##' + JSON.stringify(state.selectedIface) + '##' + lang + '##' + q;
  if (el.dataset.sig !== sig) { el.dataset.sig = sig; renderDashIfaceList(); }
  const rate = (rx, tx) => '↓ ' + fmtRateStr(rx) + ' · ↑ ' + fmtRateStr(tx);
  const byName = new Map(ifaces.map((i) => [String(i.name), i]));
  el.querySelectorAll('.iface-opt[data-name]').forEach((o) => {
    o.classList.toggle('active', o.dataset.name === '__all__' ? dashIfaceAll() : dashIfaceHas(o.dataset.name));
    const box = o.querySelector('.iface-opt-rate'); if (!box) return;
    if (o.dataset.name === '__all__') { box.textContent = rate(d.totalRx || 0, d.totalTx || 0); return; }
    const i = byName.get(o.dataset.name);
    if (i) box.textContent = rate(i.rxBps || 0, i.txBps || 0);
  });
}
window.paintDashIfacePop = paintDashIfacePop;
document.addEventListener('click', (e) => {
  const btn = e.target.closest && e.target.closest('#dashIfaceBtn');
  if (btn) {
    e.preventDefault();
    if (dashIfacePop && !dashIfacePop.hidden) closeDashIfacePop();
    else openDashIfacePop(btn);
    return;
  }
  if (dashIfacePop && !dashIfacePop.hidden && !(e.target.closest && e.target.closest('#dashIfacePop'))) closeDashIfacePop();
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeDashIfacePop(); });

/* ================= 实时数据 ================= */
let socket = null, reconnectDelay = 1000, snapshotPoll = null;
async function loadSnapshot() {
  try {
    const d = await api('/api/snapshot');
    if (Array.isArray(d.history)) state.points = d.history.map(pointForIface);
    if (Array.isArray(d.resourceHistory)) state.resourceHistory = d.resourceHistory.slice();
    for (const p of d.history || []) if (p.per) for (const [n, v] of Object.entries(p.per)) pushIfHist(n, p.ts, v);
    if (d.ifaces) applyData(d);
  } catch (e) { /* ws fallback */ }
}
/* 后端暂无 WebSocket 推送：WS 连不上时用短轮询补齐实时帧，
   这样仪表盘、侧栏运行信息和状态点不会一直停在 connecting。 */
function startSnapshotPoll() {
  if (snapshotPoll) return;
  snapshotPoll = window.PageRuntime.register({
    id: 'snapshotFallback',
    live: { interval: 2500, run: async () => {
      if (socket && socket.readyState === 1) return;
      try { const d = await api('/api/snapshot'); applyData(d); } catch (e) { /* 保留上次数据 */ }
      /* WS 断开时 snapshot 不含 ipRates，补一次共享 HTTP 拉取（TTL 去重，各页面不重复请求） */
      if (typeof loadRateData === 'function') loadRateData();
    } }
  });
}
function pushIfHist(name, ts, v) {
  if (!state.ifHistory.has(name)) state.ifHistory.set(name, []);
  const a = state.ifHistory.get(name); a.push({ ts, rx: v.rx, tx: v.tx }); if (a.length > 90) a.shift();
}
function connect() {
  startSnapshotPoll();
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  socket = new WebSocket(proto + '//' + location.host + '/?device=' + encodeURIComponent(state.deviceId || '*'));
  socket.onopen = () => { reconnectDelay = 1000; };
  socket.onmessage = (ev) => {
    let d; try { d = JSON.parse(ev.data); } catch (e) { return; }
    if (d.deviceId && state.deviceId && d.deviceId !== state.deviceId) return;
    applyData(d);
  };
  socket.onclose = () => { setTimeout(connect, reconnectDelay); reconnectDelay = Math.min(10000, reconnectDelay * 1.6); };
  socket.onerror = () => socket.close();
}
function applyData(d) {
  window.PageRuntime.setSource('ws:snapshot');
  if (d.deviceName) { const dev = state.devices.find((x) => x.id === (d.deviceId || state.deviceId)); if (dev) dev.status = dev.status || {}, dev.status.mode = d.mode; }
  state.latest = d;
  state.mode = ['live', 'demo', 'connecting', 'offline', 'reconnect'].includes(d.mode) ? d.mode : 'offline';
  /* 只读暴露当前数据源模式，供 KPI 口径标等全局增强读取（避免各处误标 DEMO） */
  window.__rosMode = state.mode;
  if (Array.isArray(d.resourceHistory) && d.resourceHistory.length) state.resourceHistory = d.resourceHistory.slice();
  if (d.connections) {
    const last = state.connHistory[state.connHistory.length - 1];
    if (!last || last.ts !== d.ts) {
      state.connHistory.push({ ts: d.ts, total: d.connections.total || 0, v4: d.connections.v4 || 0, v6: d.connections.v6 || 0,
        tcp4: d.connections.tcp4 || 0, tcp6: d.connections.tcp6 || 0, udp4: d.connections.udp4 || 0, udp6: d.connections.udp6 || 0 });
      if (state.connHistory.length > 180) state.connHistory.shift();
    }
  }
  const selRate = dashIfaceRate(d);
  const per = {}; for (const i of d.ifaces || []) per[i.name] = { rx: i.rxBps, tx: i.txBps };
  /* 轮询快照会把同一帧同时放进 history 和实时流，按 ts 去重，避免曲线出现重复采样点。 */
  if (!d.ts || !state.points.length || state.points[state.points.length - 1].ts !== d.ts) {
    state.points.push({ ts: d.ts, rx: selRate.rx, tx: selRate.tx, per });
    if (state.points.length > 360) state.points.shift();
    for (const [n, v] of Object.entries(per)) pushIfHist(n, d.ts, v);
  }
  if (state.resourceHistory.length === 0 && d.resource) {
    state.resourceHistory.push({ ts: d.ts, cpu: num(d.resource['cpu-load']), free: num(d.resource['free-memory']), total: num(d.resource['total-memory']) });
  }
  /* 实时帧携带的连接行（DEMO 动态生成）：写入共享源并广播，让连接表/IP监控共用同一份 */
  /* 实时帧的速率数据写入共享源：拓扑卡片 / IP 监控 / 统计侧栏 / 租约 / 接口页共用，
     各页面不再各自请求 /api/ip-rates 与 /api/snapshot */
  applyWsRateData(d);
  const wsConnApplied = applyWsConnRows(d);
  if (wsConnApplied) {
    if (state.section === 'connections' && d.connRows.connections) { state.rows = d.connRows.connections; renderRowsById('connections'); }
    if (state.section === 'connections6' && d.connRows.connections6) { state.rows = d.connRows.connections6; renderRowsById('connections6'); }
  }
  updateTopbar(d);
  /* 仪表盘：WS 每秒帧优先走局部刷新（只更新数字/SVG，不整页重建 DOM），避免图表卡顿；
     局部刷新不可用时（首次渲染/结构未就绪）回退到整页 renderDashboard。 */
  if (state.section === 'dashboard') {
    let patched = false;
    if (typeof v2LivePatch === 'function') { try { patched = v2LivePatch(); } catch (e) { patched = false; } }
    if (!patched) renderDashboard();
  }
  else if (state.section === 'connections' || state.section === 'connections6') {
    /* 真实设备：实时帧不带行数据，仍走 HTTP 拉取；但 demo 刚已更新，跳过重复请求 */
    if (!d.connRows) refreshRowsIfLoaded();
  }
  /* IP监控页需要实时连接行：借 WS 每秒帧节奏触发共享拉取。
     真实设备的帧不带 connRows，这里补一次；loadConnData 的 TTL+并发去重保证
     同一时刻所有页面只发一次请求，demo 帧已写入共享源则跳过。 */
  if (!d.connRows && state.section === 'ipMonitor') loadConnData();
  /* 统计页不随每秒实时帧整页重绘，但 DEMO 徽标必须即时更新 */
  if (state.section === 'trafficStats') updateStatsBadge(d);
}
/* 流量统计：独立轮询后端真实统计（后端每秒采样），局部刷新，不重建 DOM
   seq 保证「切换范围 / 切换网口」后，只采用最后一次请求的结果，不会串到别的时间类型或别的网口 */
async function refreshUsageData() {
  const seq = ++state.usageSeq;
  state.usageLoading = true;
  try {
    const q = '?range=' + encodeURIComponent(state.usageRange);
    const d = await api('/api/usage' + q);
    if (seq !== state.usageSeq) return;
    state.usageData = d;
    if (state.section === 'trafficStats') paintTrafficStats(d);
  } catch (e) {
    if (seq !== state.usageSeq) return;
    const cards = $('statCards');
    if (cards && !cards.querySelector('.card')) PageRuntime.patch(cards, `<div class="empty" style="grid-column:1/-1">${t('load_fail')}: ${esc(e.message)}</div>`);
  } finally { state.usageLoading = false; }
}
/* ================= 自动刷新：一个全局开关，驱动所有需要轮询的页面 =================
   WS 实时帧属于推送流，不受开关影响；开关只控制「表格 / 设备状态 / 统计」的轮询刷新。 */
function paintAutoRefresh() {
  const chk = $('autoRefreshChk'), wrap = $('autoRefresh');
  if (!chk || !wrap) return;
  chk.checked = state.autoRefresh;
  wrap.classList.toggle('on', state.autoRefresh);
  wrap.title = t('auto_refresh') + ' · ' + (state.autoRefresh ? t('auto_on') : t('auto_off'));
}
function refreshCurrentPageNow() {
  if (state.section === 'trafficStats') refreshUsageData();
  else if (typeof window.autoRefreshPage === 'function') window.autoRefreshPage();
}
function setAutoRefresh(on, quiet) {
  state.autoRefresh = !!on;
  window.PageRuntime.sync({ autoRefresh: state.autoRefresh });
  try { localStorage.setItem('ros-auto-refresh', state.autoRefresh ? '1' : '0'); } catch (e) { /* ignore */ }
  paintAutoRefresh();
  ensureAutoTimer();
  ensureUsageTimer(state.section === 'trafficStats');
  if (state.autoRefresh) refreshCurrentPageNow();
  if (!quiet) toast(state.autoRefresh ? t('auto_on') : t('auto_off'), state.autoRefresh ? 'ok' : '');
}
function ensureAutoTimer() {
  if (state.autoRefresh && !state.autoTimer) {
    state.autoTimer = window.PageRuntime.register({
      id: 'autoRefreshPage',
      poll: { interval: 5000, run: () => { if (typeof window.autoRefreshPage === 'function') window.autoRefreshPage(); } }
    });
  } else if (!state.autoRefresh && state.autoTimer) {
    state.autoTimer.unregister(); state.autoTimer = null;
  }
}
function ensureUsageTimer(on) {
  if (on && state.autoRefresh && !state.usageTimer) {
    state.usageTimer = window.PageRuntime.register({
      id: 'usageData',
      sections: ['trafficStats'],
      poll: { interval: 2000, run: () => refreshUsageData() }
    });
  } else if ((!on || !state.autoRefresh) && state.usageTimer) {
    state.usageTimer.unregister(); state.usageTimer = null;
  }
}
/* 演示模式徽标已移除：统计页不再显示 DEMO 提示（statsBadge 元素已不再渲染） */
function updateStatsBadge() { /* no-op：保留函数以兼容调用点 */ }
function num(v, d = 0) { const n = Number(v); return Number.isFinite(n) ? n : d; }
function updateTopbar(d) {
  /* 顶部与侧栏状态点统一以设备实时状态为准：
     快照/轮询帧的 mode 与设备列表里的 status.connected 任一为 live 即点亮。 */
  const cur = (state.devices || []).find((x) => x.id === (d.deviceId || state.deviceId)) || null;
  const curStatus = (cur && cur.status) || {};
  const curOff = curStatus.enabled === false || curStatus.mode === 'disabled';
  const live = !curOff && (d.mode === 'live' || curStatus.mode === 'live' || !!curStatus.connected);
  const devDot = $('deviceDot'); if (devDot) devDot.classList.toggle('live', live);
  /* sideMode 演示徽标已移除，不再显示 DEMO */
  const streamEl = $('sideStream');
  if (streamEl) {
    streamEl.hidden = d.mode !== 'live' || !d.streaming;
    streamEl.textContent = t('stream_on');
    streamEl.classList.toggle('on', !!d.streaming);
  }
  if ($('sideDot')) $('sideDot').parentElement.classList.toggle('live', live);
  if (typeof syncConfigTag === 'function') syncConfigTag();
  const r = d.resource || {};
  const cpu = num(r['cpu-load']), memPct = r['total-memory'] ? Math.round((1 - num(r['free-memory']) / num(r['total-memory'])) * 100) : 0;
  const diskPct = r['total-hdd-space'] ? Math.round((1 - num(r['free-hdd-space']) / num(r['total-hdd-space'])) * 100) : 0;
  $('cpuVal').textContent = cpu + '%'; $('memVal').textContent = memPct + '%'; $('diskVal').textContent = diskPct + '%';
  setBar('cpuBar', cpu); setBar('memBar', memPct); setBar('diskBar', diskPct);
  $('uptimeText').textContent = fmtUptime(d.uptime);
  const metaUp = $('sideMetaUptime');
  if (metaUp) metaUp.textContent = L('已运行 ', 'Uptime ') + fmtUptime(d.uptime);
  if (typeof v2SyncSideDevice === 'function') v2SyncSideDevice();
}
/* 圆环进度：conic-gradient 用 CSS 变量驱动，中心显示百分比 */
function setBar(id, pct) {
  const el = $(id); if (!el) return;
  const p = Math.min(100, Math.max(0, pct));
  el.style.setProperty('--p', p + '%');
  el.classList.toggle('high', p >= 85);
  el.classList.toggle('warn', p >= 65 && p < 85);
}

/* ================= 页面路由 ================= */
function renderPage() {
  window.PageRuntime.setSource('route:render');
  window.PageRuntime.resetPageScope();
  window.PageRuntime.sync({ section: state.section, autoRefresh: state.autoRefresh, deviceId: state.deviceId, theme, mode });
  const sec = state.schema.sections.find((s) => s.id === state.section);
  if (!sec) return;
  document.body.classList.toggle('topology-page', sec.id === 'topology');
  $('content').className = 'content';
  if (sec.id !== 'trafficStats') ensureUsageTimer(false);
  const g = state.schema.groups.find((x) => x.id === sec.group);
  $('crumbGroup').textContent = g ? tx(g) : ''; $('crumbSection').textContent = tx(sec.title);
  if (sec.id === 'dashboard') return renderDashboard();
  if (sec.id === 'trafficStats') return renderTrafficStats();
  if (sec.id === 'topology') return window.renderTopologyPage ? window.renderTopologyPage() : undefined;
  if (sec.id === 'ipMonitor') return window.renderIpMonitorPage ? window.renderIpMonitorPage() : undefined;
  if (sec.id === 'quickSetup') return window.renderQuickSetupPage ? window.renderQuickSetupPage() : undefined;
  if (sec.path) return sec.singleton ? renderSingletonPage(sec) : renderConfigPage(sec);
}
async function refreshRowsIfLoaded() {
  const sec = state.schema.sections.find((s) => s.id === state.section);
  if (!sec || !sec.path || !$('tbody')) return;
  try {
    /* 实时帧每秒拉新数据后必须重绘 tbody，否则连接表的 bytes 变了界面也不动。
       只读表格（连接状态 / 其它 readonly 分类）没有输入框，重绘不会丢焦点。 */
    const sig = liveRowsSignature(sec);
    await loadRows(sec);
    if (liveRowsSignature(sec) !== sig) renderRows(sec);
  } catch (e) { /* ignore */ }
}
/* 连接表实时刷新用的轻量签名：id + 字节 + 状态，避免无变化时空转重绘 */
function liveRowsSignature(sec) {
  const key = sec.id === 'connections' || sec.id === 'connections6' ? 'bytes' : null;
  const rows = state.rows || [];
  if (!key) return rows.length + ':' + rows.map((r) => r && r['.id']).join(',');
  return rows.length + ':' + rows.map((r) => [r && r['.id'], r && r[key], r && r['connection-state']].join('|')).join(',');
}
/* 按 section id 重绘表格（实时帧更新数据源后用，避免再发 HTTP） */
function renderRowsById(id) {
  const sec = state.schema && state.schema.sections.find((s) => s.id === id);
  if (sec && typeof renderRows === 'function' && $('tbody')) renderRows(sec);
}

function applyShellI18n() {
  document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
  document.querySelectorAll('[data-i18n]').forEach((el) => { el.textContent = t(el.dataset.i18n); });
  document.querySelectorAll('[data-i18n-ph]').forEach((el) => { el.placeholder = t(el.dataset.i18nPh); });
  document.querySelectorAll('[data-i18n-title]').forEach((el) => { el.title = t(el.dataset.i18nTitle); });
  document.querySelectorAll('[data-i18n-aria]').forEach((el) => { el.setAttribute('aria-label', t(el.dataset.i18nAria)); });
  $('langLabel').textContent = lang === 'zh' ? 'EN' : '中文';
  applyTheme(false); // 刷新主题下拉的语言标签
}

function applyLang() {
  applyShellI18n();
  paintAutoRefresh();
  updateCompatBar();
  buildNav(); renderPage();
  if (typeof window.__onboardingRerender === 'function') window.__onboardingRerender();
}

/* ================= 启动 ================= */
async function boot() {
  applyShellI18n();
  $('langBtn').onclick = () => {
    lang = lang === 'zh' ? 'en' : 'zh';
    localStorage.setItem('ros-traffic-lang', lang);
    applyLang();
  };
  applyTheme(!(urlTheme || urlMode));
  $('themeSelect').onchange = (e) => { theme = e.target.value; applyTheme(); toast(t('theme_title') + ': ' + e.target.selectedOptions[0].textContent, 'ok'); };
  $('modeBtn').onclick = () => {
    mode = mode === 'light' ? 'dark' : mode === 'dark' ? 'system' : 'light';
    applyTheme();
    toast(t('mode_title') + ': ' + (t('mode_' + mode) || mode), 'ok');
    if (state.section === 'dashboard') renderDashboard();
  };
  /* 动画总开关已移除：默认开启，不再提供顶栏切换（拓扑图内仍可单独控制） */
  const motionBtn = $('motionBtn');
  if (motionBtn) motionBtn.onclick = () => {
    motionOn = !motionOn;
    applyMotion();
    toast(L('动画效果', 'Motion') + ': ' + (motionOn ? L('已开启', 'On') : L('已关闭', 'Off')), 'ok');
  };
  const urlCollapse = new URLSearchParams(location.search).get('collapse');
  const collapsed = urlCollapse === '1' || (urlCollapse !== '0' && localStorage.getItem('ros-traffic-collapsed') === '1');
  $('sidebar').classList.toggle('collapsed', collapsed);
  window.PageRuntime.sync({ sideCollapsed: collapsed });
  const urlWidth = Number(new URLSearchParams(location.search).get('sidebar'));
  const savedWidth = urlWidth >= 160 && urlWidth <= 360 ? urlWidth : Number(localStorage.getItem('ros-traffic-sidebar-w'));
  if (savedWidth >= 160 && savedWidth <= 360) document.documentElement.style.setProperty('--sidebar-w', savedWidth + 'px');
  $('collapseBtn').onclick = () => {
    const c = $('sidebar').classList.toggle('collapsed');
    window.PageRuntime.sync({ sideCollapsed: c });
    try { localStorage.setItem('ros-traffic-collapsed', c ? '1' : '0'); } catch (e) { /* ignore */ }
    setTimeout(() => { if (state.section === 'dashboard') renderDashboard(); if (state.section === 'trafficStats') renderTrafficStats(); }, 200);
  };
  const mBtn = $('mobileNavBtn');
  if (mBtn) mBtn.onclick = (e) => { e.stopPropagation(); openMobileNav(); };
  const mMenu = $('mobileNavMenu');
  if (mMenu) mMenu.onclick = (e) => e.stopPropagation();
  const mSearch = $('mnmSearch');
  if (mSearch) mSearch.oninput = () => renderMobileNav(mSearch.value);
  const navBd = $('navBackdrop');
  if (navBd) navBd.onclick = closeMobileNav;
  document.addEventListener('click', (e) => {
    const menu = $('mobileNavMenu'), btn = $('mobileNavBtn');
    if (menu && !menu.hidden && !menu.contains(e.target) && btn && !btn.contains(e.target)) closeMobileNav();
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeMobileNav(); });
  window.addEventListener('resize', () => { if (window.innerWidth > 720) closeMobileNav(); });
  const rz = $('sideResize');
  rz.onmousedown = (e) => {
    e.preventDefault(); rz.classList.add('dragging');
    const move = (ev) => {
      const w = Math.max(160, Math.min(360, ev.clientX));
      document.documentElement.style.setProperty('--sidebar-w', w + 'px');
    };
    const up = () => {
      rz.classList.remove('dragging');
      document.removeEventListener('mousemove', move); document.removeEventListener('mouseup', up);
      const w = parseInt(getComputedStyle(document.documentElement).getPropertyValue('--sidebar-w')) || 216;
      try { localStorage.setItem('ros-traffic-sidebar-w', String(w)); } catch (e) { /* ignore */ }
      if (state.section === 'dashboard') renderDashboard(); if (state.section === 'trafficStats') renderTrafficStats();
    };
    document.addEventListener('mousemove', move); document.addEventListener('mouseup', up);
  };
  $('navSearch').oninput = (e) => buildNav(e.target.value);
  /* 点击侧栏外部时关闭收缩态的父组浮层 */
  document.addEventListener('click', (e) => {
    if (state.flyoutGroup && !e.target.closest('.nav-group.flyout-open')) {
      state.flyoutGroup = ''; buildNav($('navSearch').value);
    }
  });
  $('navSearch').onkeydown = (e) => {
    if (e.key === 'Enter') {
      const first = $('sideNav').querySelector('.nav-item');
      if (first) { const id = first.dataset.section; e.target.value = ''; buildNav(''); navigate(id); }
    } else if (e.key === 'Escape') { e.target.value = ''; buildNav(''); e.target.blur(); }
  };
  const isMac = /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || '');
  const kbdMod = $('kbdMod');
  if (kbdMod) { kbdMod.textContent = isMac ? '⌘' : 'Ctrl'; kbdMod.classList.toggle('wide', !isMac); }
  const kbdHint = $('searchKbd');
  if (kbdHint) { kbdHint.title = (isMac ? '⌘' : 'Ctrl') + ' + K · ' + t('search_hint'); kbdHint.onclick = focusNavSearch; }
  const arChk = $('autoRefreshChk');
  if (arChk) arChk.onchange = (e) => setAutoRefresh(e.target.checked);
  paintAutoRefresh();
  ensureAutoTimer();
  $('foldAllBtn').onclick = () => {
    const allCollapsed = state.schema.groups.every((g) => state.collapsedGroups.has(g.id));
    state.collapsedGroups = allCollapsed ? new Set() : new Set(state.schema.groups.map((g) => g.id));
    saveCollapsedGroups(); buildNav($('navSearch').value);
  };
  $('settingsShortcut').onclick = () => navigate('devices');
  $('deviceSelect').onchange = (e) => switchDevice(e.target.value);
  $('exportBtn').onclick = async () => {
    try {
      const d = await api('/api/status');
      const statusText = d.mode === 'live' ? t('device_online') : t('device_offline');
      UI.openModal({ title: t('export_hint'), body: `<div class="ui-intro"><div class="ui-intro-icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M12 3v12M7 10l5 5 5-5M4 19h16"/></svg></div>
          <div><b>${esc(t('export_hint'))}</b><p><b>RouterOS:</b> ${esc(d.host)}:${esc(d.port)} · <b>${L('状态', 'Status')}:</b> ${esc(statusText)}</p></div></div>
        <pre class="code">${esc(JSON.stringify({ host: d.host, port: d.port, mode: d.mode, interval: d.interval, uptime: d.uptime }, null, 2))}</pre>`, foot: `<button class="btn" data-close>${t('close')}</button>`, onMount: (m) => { m.querySelector('[data-close]').onclick = UI.closeModal; } });
    } catch (e) { toast(e.message, 'err'); }
  };
  const authLogout = $('authLogoutBtn');
  if (authLogout) authLogout.onclick = doLogout;
  try {
    const au = await fetch('/api/auth').then((r) => r.json());
    state.authEnabled = !!au.enabled; state.authUser = au.user || '';
    state.authRole = au.role === 'write' || au.role === 'read' ? au.role : 'admin';
    state.authCaps = Array.isArray(au.caps) ? au.caps : [];
    state.canWrite = can('config:write');
    document.body.classList.toggle('role-read', state.authRole === 'read');
    document.body.classList.toggle('role-write', state.authRole === 'write');
    if (au.enabled) {
      if (!au.authenticated) { location.href = '/login.html?next=' + encodeURIComponent(location.pathname + location.search); return; }
      if (authLogout) authLogout.hidden = false;
    }
  } catch (e) { /* ignore */ }
  /* 顶栏用户名入口已移除；设备与固件仍可由侧栏 ⚙ 进入 */
  const adminBtn = $('adminBtn');
  if (adminBtn) adminBtn.onclick = () => navigate('devices');
  await loadDevices();
  rcv2MigrateKeys();
  restoreDashIface();
  try { await loadSchema(); }
  catch (e) { PageRuntime.patch(document.body, '<div style="padding:40px;font:14px sans-serif">无法加载配置目录：' + esc(e.message) + '</div>'); return; }
  const compatClose = $('compatClose');
  if (compatClose && !compatClose.dataset.bound) {
    compatClose.dataset.bound = '1';
    compatClose.onclick = () => {
      try { sessionStorage.setItem('ros-compat-dismiss', '1'); } catch (e) { /* ignore */ }
      const bar = $('compatBar'); if (bar) bar.hidden = true;
    };
  }
  /* WebUI 权限：按能力裁剪菜单，缺少 config:write 时关闭所有写操作 */
  filterSchemaByAccess();
  updateCompatBar();
  const urlSection = new URLSearchParams(location.search).get('section');
  const DPI_OLD = { dpiInsight: 'dpiApps' };
  const saved0 = urlSection || localStorage.getItem('ros-traffic-section');
  const saved = DPI_OLD[saved0] || saved0;
  if (saved && state.schema.sections.some((s) => s.id === saved)) state.section = saved;
  if (DPI_OLD[urlSection]) {
    const u = new URL(location.href);
    u.searchParams.set('section', DPI_OLD[urlSection]);
    history.replaceState(null, '', u);
  }
  if (state.section === 'dataPolicy' || state.section === 'webuiBackup' || state.section === 'updates') state.section = 'webuiSettings';
  /* 侧栏父类默认全收缩，状态由 nav-hub.js 初始化并持久化 */
  applyLang();
  const wantAdd = new URLSearchParams(location.search).get('action') === 'add';
  if (wantAdd) {
    const sec = state.schema.sections.find((s) => s.id === state.section);
    if (sec && sec.writable && sec.path) setTimeout(() => openForm(sec, null), 800);
  }
  if (new URLSearchParams(location.search).get('action') === 'wgqr') setTimeout(() => openWireguardQr(), 800);
  if (new URLSearchParams(location.search).get('action') === 'deviceadd' && state.section === 'devices') {
    setTimeout(() => { const b = $('content').querySelector('[data-act="dev-add"]'); if (b) b.click(); }, 600);
  }
  /* 侧栏品牌旁显示当前版本，方便截图识别 */
  fetch('/api/health', { cache: 'no-store' }).then((r) => r.json()).then((h) => {
    const el = $('brandVer');
    if (el && h && h.version) el.textContent = 'v' + String(h.version).replace(/^v/i, '');
  }).catch(() => {});
  await loadSnapshot();   // 首屏先拿到真实运行模式，避免一上来误标 DEMO
  connect();
  // 预加载连接数据供仪表盘 TOP 表格使用（走共享入口，只请求一次）
  loadConnData().then(() => { if (state.section === 'dashboard') renderDashboard(); }).catch(() => {});
  /* 侧栏更新徽标：仅在服务端检查到新版本时出现 */
  const badge = $('updateBadge');
  if (badge) {
    badge.onclick = () => navigate('updates');
    loadUpdateStatus().then((d) => {
      const on = !!(d && d.status && d.status.ok && d.status.hasUpdate);
      badge.hidden = !can('users:manage') || !on;
      if (on) badge.title = L('发现新版本 ', 'Update available ') + (d.status.latest || {}).version;
    }).catch(() => {});
  }
}

/* boot 由最后加载的 config.js 调用，确保所有函数已定义 */

