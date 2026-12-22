'use strict';
/* 一键配置向导：上网方式 / 内网 DHCP / 防火墙 / 管理员账号 -> 脚本预览、下载、应用 */
(function () {
  let previewTimer = null;
  /* combo 输入框显示的是 label，真实值存 data-combo-value；普通输入框读 value */
  const val = (id) => {
    const el = $(id); if (!el) return '';
    const real = el.getAttribute('data-combo-value');
    return String((real !== null ? real : el.value) || '').trim();
  };
  const checked = (id) => { const el = $(id); return !!(el && el.checked); };
  const num = (id, d) => Number(val(id)) || d;
  /* LAN 二选一：新建 bridge-lan 网桥，或直接使用现有接口 */
  const lanMode = () => {
    const r = document.querySelector('input[name="qsLanMode"]:checked');
    return r ? r.value : 'bridge';
  };
  function toggleLanMode() {
    const bridge = lanMode() === 'bridge';
    const bp = $('qsBridgePortsRow'), lr = $('qsLanIfaceRow');
    if (bp) bp.style.display = bridge ? '' : 'none';
    if (lr) lr.style.display = bridge ? 'none' : '';
    /* 与旧字段保持同步，兼容其它读取 qsBridge 的地方 */
    const cb = $('qsBridge'); if (cb) cb.checked = bridge;
  }

  function collect() {
    return {
      device: state.deviceId || '',
      mode: val('qsMode') || 'pppoe',
      wanInterface: val('qsWan') || 'ether1',
      lanInterface: lanMode() === 'bridge' ? 'bridge-lan' : (val('qsLan') || 'bridge-lan'),
      createBridge: lanMode() === 'bridge',
      bridgePorts: val('qsBridgePorts'),
      lanCidr: val('qsLanCidr') || '192.168.88.1/24',
      poolStart: val('qsPoolStart'), poolEnd: val('qsPoolEnd'),
      dns: val('qsDns') || '223.5.5.5,119.29.29.29',
      dnsForClients: val('qsDnsForClients') || 'gateway',
      customClientDns: val('qsCustomDns'),
      domain: val('qsDomain') || 'lan',
      leaseTime: val('qsLease') || '1d',
      dhcpOptionSet: val('qsOptionSet'),
      pppoe: {
        name: val('qsPppoeName') || 'pppoe-out1', user: val('qsPppoeUser'), password: val('qsPppoePass'),
        service: val('qsPppoeService'), mtu: val('qsPppoeMtu') || '1480', mru: val('qsPppoeMru') || '1480',
        usePeerDns: checked('qsPppoePeerDns'),
      },
      wan: { usePeerDns: checked('qsWanPeerDns'), addDefaultRoute: checked('qsWanDefaultRoute') },
      static: { address: val('qsStaticAddr'), gateway: val('qsStaticGw') },
      multiwan: {
        lines: String(($('qsMultiWanList') || {}).value || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean),
        mode: val('qsMultiWanMode') || 'balance', probe: val('qsMultiWanProbe') || '223.5.5.5',
        lan: val('qsMultiWanLan') || 'bridge-lan',
      },
      firewall: {
        basic: checked('qsFwBasic'), fasttrack: checked('qsFwFasttrack'),
        dropWanInput: checked('qsFwDropWan'), allowWanPing: checked('qsFwAllowPing'),
      },
      managementSources: val('qsMgmtSource'),
      services: { disableTelnet: checked('qsSvcTelnet'), disableFtp: checked('qsSvcFtp'), disableWww: checked('qsSvcWww') },
      identity: val('qsIdentity'),
      admin: {
        enabled: checked('qsAdminEnabled'), currentUser: val('qsAdminCurrent') || 'admin',
        newUser: val('qsAdminNewUser'), newPassword: val('qsAdminNewPass'),
        confirmPassword: val('qsAdminConfirm'), syncCredentials: checked('qsAdminSync'),
      },
      clean: checked('qsClean'),
    };
  }

  function toggleMode() {
    const m = val('qsMode');
    for (const [id, mode] of [['qsPppoeRow', 'pppoe'], ['qsDhcpRow', 'dhcp'], ['qsStaticRow', 'static'], ['qsMultiWanRow', 'multiwan']]) {
      const el = $(id);
      if (el) el.style.display = m === mode ? '' : 'none';
    }
    const custom = $('qsCustomDnsRow');
    if (custom) custom.style.display = val('qsDnsForClients') === 'custom' ? '' : 'none';
  }

  async function refreshPreview() {
    const box = $('qsScript');
    if (!box) return;
    try {
      const d = await api('/api/quicksetup/preview', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(collect()) });
      box.textContent = d.script || '';
      $('qsSteps').textContent = String(d.steps || 0);
      const s = d.summaryView || (Array.isArray(d.summary) ? {} : (d.summary || {}));
      $('qsSummary').textContent = `LAN ${s.lanCidr || '—'} · ${L('网关', 'gateway')} ${s.gateway || '—'} · ${L('地址池', 'pool')} ${s.pool || '—'} · WAN ${s.wanIface || '—'}`;
      const rw = $('qsReviewWan'), rl = $('qsReviewLan');
      if (rw) rw.textContent = (s.wanIface || '—') + ' · ' + (val('qsMode') || 'pppoe').toUpperCase();
      if (rl) rl.textContent = s.lanCidr || '—';
      const warns = d.warnings || [];
      PageRuntime.patch($('qsWarn'), warns.length
        ? `<b>${esc(L('注意事项', 'Notes'))}</b><ul>${warns.map((w) => `<li>${esc(w)}</li>`).join('')}</ul>`
        : '');
      $('qsWarn').style.display = warns.length ? '' : 'none';
      PageRuntime.patch($('qsResult'), '');
    } catch (e) {
      box.textContent = '// ' + (e.message || L('预览失败', 'preview failed'));
      $('qsSteps').textContent = '';
      $('qsSummary').textContent = '';
    }
  }
  function schedulePreview() {
    clearTimeout(previewTimer);
    previewTimer = setTimeout(refreshPreview, 350);
  }

  async function downloadScript() {
    try {
      const d = await api('/api/quicksetup/script', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(collect()) });
      const blob = new Blob([d.script || ''], { type: 'text/plain;charset=utf-8' });
      const href = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = href; a.download = 'ros-center-quicksetup.rsc';
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(href), 1500);
      toast(L('脚本含明文密码，请妥善保管', 'The script contains plaintext passwords — keep it safe'), 'ok');
    } catch (e) { toast(e.message, 'err'); }
  }

  function renderResult(r) {
    const box = $('qsResult');
    if (!box) return;
    const kind = r.demo ? 'demo' : (r.ok ? 'ok' : 'bad');
    const lines = [
      r.demo ? L('仅生成脚本，未写入路由器。', 'Script generated, nothing was written.')
        : L(`已执行 ${r.executed || 0} 条命令`, `${r.executed || 0} commands applied`) + (r.removed ? ` · ${L('清理旧配置', 'removed old entries')} ${r.removed}` : ''),
      r.credentialsSynced ? L('已同步更新 ROS Center 的连接凭据并重连。', 'ROS Center credentials updated and reconnected.') : '',
      ...(r.errors || []).map((e) => '⚠ ' + e),
      ...(r.warnings || []).slice(0, 8).map((w) => '· ' + w),
    ].filter(Boolean);
    box.className = 'qs-result ' + kind;
    PageRuntime.patch(box, `<b>${esc(r.ok ? L('执行完成', 'Done') : L('执行结果', 'Result'))}</b><ul>${lines.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>`);
  }

  function apply() {
    const c = collect();
    const danger = L('此操作会修改路由器的网络、防火墙与管理员配置，可能导致当前连接中断。',
      'This changes network, firewall and admin settings on the router and may drop the current connection.');
    confirmModal(L('确认一键应用', 'Confirm one-click apply'),
      `<b>${esc(danger)}</b><br><span class="form-hint">${esc(L('建议先自行导出并留存路由器配置备份；确认后才会写入。', 'Export and keep a router config backup first; nothing is written until you confirm.'))}</span>`,
      true, async () => {
        const btn = $('qsApply');
        if (btn) { btn.disabled = true; btn.textContent = L('执行中…', 'Applying…'); }
        try {
          const r = await api('/api/quicksetup/apply', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(c) });
          renderResult(r);
          toast(r.ok ? (r.demo ? L('仅生成脚本，未写入', 'Script generated, nothing written') : L('配置已应用', 'Configuration applied')) : L('部分命令执行失败', 'Some commands failed'), r.ok ? 'ok' : 'err');
        } catch (e) { toast(e.message, 'err'); renderResult({ ok: false, errors: [e.message] }); }
        if (btn) { btn.disabled = false; btn.textContent = L('一键应用', 'Apply now'); }
      });
  }

  async function loadInterfaces() {
    let names = [], live = false;
    try {
      /* api() 自动带当前 state.deviceId：接口列表只来自当前选中的路由器，不会串到别的设备 */
      const d = await loadInterfacesData();
      if (!d.offline) { names = (d.rows || []).map((r) => r.name).filter(Boolean); live = names.length > 0; }
    } catch (e) { /* 离线/未连接：用默认接口列表 */ }
    const cur = (state.devices || []).find((x) => x.id === state.deviceId) || {};
    const devName = cur.name || L('当前设备', 'Current device');
    /* 无真实接口时用常见默认值，菜单始终可用 */
    const all = live ? [...new Set(names)] : [...new Set(['ether1', 'ether2', 'ether3', 'ether4', 'ether5', 'bridge-lan'])];
    const head = `<div class="qs-combo-head">${esc(L('来自', 'From'))} <b>${esc(devName)}</b>${live ? '' : ' · ' + esc(L('未连接，显示常用接口', 'Offline — common ports'))}</div>`;
    /* 只填接口类 combo；DNS 等固定选项的菜单不要覆盖 */
    document.querySelectorAll('[data-combo-menu="qsWan"], [data-combo-menu="qsLan"], [data-combo-menu="advWan"]').forEach((menu) => {
      PageRuntime.patch(menu, head + (all.map((n) => `<button type="button" class="qs-combo-opt" data-val="${esc(n)}">${esc(n)}</button>`).join('')
        || `<div class="qs-combo-empty">${esc(L('没有扫描到接口，可直接输入', 'No interfaces found — type a name'))}</div>`));
    });
  }

  /* ---------- 进阶设置：客户端生成 RouterOS 脚本，不直接写路由器 ---------- */
  const rq = (s) => '"' + String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
  const isIpv4 = (s) => /^(\d{1,3}\.){3}\d{1,3}$/.test(s) && s.split('.').every((n) => Number(n) <= 255);
  const lineList = (id) => String(($(id) || {}).value || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  /* ================= 扩展模块 6/7/8/9/10/11/12/13/15/17/18（数据驱动） =================
     每个模块独立生成 .rsc、独立撤销注释标记；统一支持「下发前备份 + 回滚提示」。 */
  const TL = (s) => { const p = String(s).split('|'); return L(p[0], p[1] || p[0]); };
  /* ---- fake-ip + 静态路由（置于进阶配置第一位）----
     原理：ROS 把指定域名的 DNS 查询 FWD 到网关上的 fake-ip DNS（如 198.18.0.2）→
     客户端拿到假 IP → 主表静态路由把整个假 IP 段交给旁路由 → srcnat masquerade 保证回包。 */
  const TGW_MODULE = {
    id: 'tgw', icon: 'i-route', tag: 'webui-tgw',
    title: 'fake-ip + 静态路由|fake-ip + static route',
    sub: '域名交给网关 fake-ip DNS，假 IP 段走静态路由|Forward domains to gateway fake-ip DNS, route the fake-IP range via a static route',
    fields: [
      { id: 'tgwDomains', t: 'area', l: '分流域名（一行一个，自动覆盖子域）|Domains (one per line, subdomains included)', d: 'google.com', rows: 6, ph: 'google.com\nyoutube.com' },
      { id: 'tgwDns', t: 'text', l: 'fake-ip DNS 地址（网关监听）|fake-ip DNS address (listening on gateway)', d: '198.18.0.2', ph: '198.18.0.2' },
      { id: 'tgwGateway', t: 'text', l: '旁路网关 IP（静态路由下一跳）|Bypass gateway IP (static route next hop)', d: '192.168.88.66', ph: '192.168.88.66' },
      { id: 'tgwFakeCidr', t: 'text', l: 'fake-ip 地址段|fake-ip address range', d: '198.18.0.0/15', ph: '198.18.0.0/15' },
    ],
    note: '生成 /ip dns static FWD（match-subdomain=yes）+ 假 IP 段静态路由 + srcnat masquerade。网关需运行 Clash/Mihomo 等支持 fake-ip 的程序并监听该 DNS 地址；ROS 需开启 allow-remote-requests（脚本内给提示）。客户端 DoH/DoT 会绕过 DNS 转发，本方案对其不生效。规则统一注释 #webui-tgw，可精准撤销。',
    gen: (g) => {
      const { v, c, rq, L, lines, warns, lineList } = g;
      const fakeDns = String(v('tgwDns') || '').trim();
      const gw = String(v('tgwGateway') || '').trim();
      const cidr = String(v('tgwFakeCidr') || '').trim();
      const domains = lineList('tgwDomains')
        .map((d) => d.replace(/^\*\./, ''))
        .filter((d) => /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(d));
      if (!isIpv4(fakeDns)) { warns.push('# ⚠ ' + L('fake-ip DNS 地址无效，已跳过', 'Invalid fake-ip DNS address — skipped')); return { skip: true }; }
      if (!isIpv4(gw)) { warns.push('# ⚠ ' + L('旁路网关 IP 无效，已跳过', 'Invalid bypass gateway IP — skipped')); return { skip: true }; }
      const cparts = cidr.split('/');
      if (cparts.length !== 2 || !isIpv4(cparts[0]) || !/^\d{1,2}$/.test(cparts[1]) || Number(cparts[1]) > 32) {
        warns.push('# ⚠ ' + L('fake-ip 地址段无效（示例 198.18.0.0/15），已跳过', 'Invalid fake-ip range (e.g. 198.18.0.0/15) — skipped')); return { skip: true };
      }
      if (!domains.length) { warns.push('# ⚠ ' + L('未填写合法域名，已跳过', 'No valid domains — skipped')); return { skip: true }; }
      const TAG = '#webui-tgw';
      lines.push('# ' + L('fake-ip + 静态路由：域名 DNS → ' + fakeDns + '，假 IP 段 ' + cidr + ' → 网关 ' + gw, 'fake-ip + static route: domains → ' + fakeDns + ', range ' + cidr + ' via ' + gw));
      lines.push('# ' + L('前提：网关 ' + gw + ' 上运行 Clash/Mihomo 等 fake-ip DNS，并监听 ' + fakeDns + ':53。', 'Prerequisite: gateway ' + gw + ' runs a fake-ip DNS (Clash/Mihomo) listening on ' + fakeDns + ':53.'));
      lines.push('# ' + L('ROS 需允许局域网 DNS 查询：/ip dns set allow-remote-requests=yes（已开启可忽略）。', 'ROS must allow LAN DNS queries: /ip dns set allow-remote-requests=yes (skip if already set).'));
      lines.push('# ' + L('客户端 DoH/DoT 会绕过 DNS 转发，本方案对其不生效。', 'Client DoH/DoT bypasses DNS forwarding and is not covered by this split.'));
      /* 清理旧规则（幂等） */
      lines.push('/ip dns static remove [find comment~"' + TAG + '"]');
      lines.push('/ip route remove [find comment~"' + TAG + '"]');
      lines.push('/ip firewall nat remove [find comment~"' + TAG + '"]');
      /* 域名 → fake-ip DNS；match-subdomain=yes 覆盖所有子域 */
      lines.push('# ' + L('域名 DNS 转发到 fake-ip DNS（子域自动覆盖）', 'Forward domain DNS to fake-ip DNS (subdomains included)'));
      domains.forEach((d) => lines.push('/ip dns static add name=' + rq(d) + ' type=FWD forward-to=' + rq(fakeDns) + ' match-subdomain=yes comment="' + TAG + ' openwrt ' + d + '"'));
      /* 假 IP 段 → 旁路网关 */
      lines.push('/ip route add dst-address=' + rq(cidr) + ' gateway=' + rq(gw) + ' distance=10 comment="' + TAG + ' openwrt route"');
      lines.push('/ip firewall nat add chain=srcnat dst-address=' + rq(cidr) + ' action=masquerade comment="' + TAG + ' openwrt nat"');
      lines.push('# ' + L('撤销：按 comment~"' + TAG + '" 清理 dns static / route / nat。', 'Undo: remove dns static / route / nat by comment~"' + TAG + '".'));
      return {};
    },
  };
  /* ---- 子网 SOCKS5 / L2TP 出口路由（紧跟 fake-ip 之后）----
     来源：RouterOS 基于子网的 SOCKS5 / L2TP 出口路由方案。
     原理：按子网/VLAN 分组 → mangle 打 routing-mark → 独立 routing table
           默认路由指向 L2TP 接口或 SOCKS5 容器 veth 网关；lookup-only-in-table
           保证隧道/容器断了不回落主 WAN；MSS clamp 与组间隔离可选。 */
  const SUBEG_MODULE = {
    id: 'subeg', icon: 'i-route', tag: 'webui-subeg', apply: true,
    title: '子网 SOCKS5 / L2TP 出口路由|Subnet SOCKS5 / L2TP egress',
    sub: '按子网/VLAN 分组，每组独立出口；断线即断网防 IP 漂移|Per-subnet/VLAN groups, independent egress; fail-close prevents IP drift',
    fields: [
      { id: 'subegMode', t: 'sel', l: '出口模式|Egress mode', d: 'both', o: [
        ['both', 'L2TP + SOCKS5（SOCKS5 自动建容器）|L2TP + SOCKS5 (auto-create container)'],
        ['l2tp', '仅 L2TP|L2TP only'],
        ['socks', '仅 SOCKS5（自动建容器）|SOCKS5 only (auto-create container)'],
      ] },
      { id: 'subegTrunk', t: 'text', l: 'LAN trunk 接口（接 AP/交换机）|LAN trunk interface (to AP/switch)', d: 'ether2', ph: 'ether2' },
      { id: 'subegWan', t: 'text', l: 'WAN 接口|WAN interface', d: 'ether1', ph: 'ether1' },
      { id: 'subegRows', t: 'area', rows: 8,
        l: '出口分组（每行：组名,VLAN ID,网段,网关IP,出口类型,出口端点）<br>l2tp 端点=接口名；socks 端点留空=自动用容器 IP|Groups (name,vlan,cidr,gateway,type,endpoint)<br>l2tp: interface name; socks: blank endpoint = auto container IP',
        d: 'l2tp-1,12,10.1.1.0/24,10.1.1.1,l2tp,l2tp-01\nsocks-1,11,10.0.1.0/24,10.0.1.1,socks,' },
      /* ---- L2TP：仅 L2TP / 两者都支持时显示 ---- */
      { id: 'subegL2tpServer', t: 'text', l: 'L2TP 服务器（留空则复用已建接口）|L2TP server (blank = reuse existing interface)', d: '', ph: '1.2.3.4', show: { id: 'subegMode', in: ['both', 'l2tp'] } },
      { id: 'subegL2tpUser', t: 'text', l: 'L2TP 账号|L2TP username', d: '', ph: 'user01', show: { id: 'subegMode', in: ['both', 'l2tp'] } },
      { id: 'subegL2tpPass', t: 'pass', l: 'L2TP 密码|L2TP password', d: '', ph: '', show: { id: 'subegMode', in: ['both', 'l2tp'] } },
      { id: 'subegL2tpSecret', t: 'text', l: 'IPsec PSK（use-ipsec=yes 时必填）|IPsec PSK (required with use-ipsec)', d: '', ph: '', show: { id: 'subegMode', in: ['both', 'l2tp'] } },
      /* ---- SOCKS5 容器：仅 SOCKS5 / 两者都支持时显示 ---- */
      { id: 'subegSocksImage', t: 'text', l: 'SOCKS5 隧道容器镜像|Container image', d: 'wiktorbgu/hev-socks5-tunnel-mikrotik:latest', ph: 'wiktorbgu/hev-socks5-tunnel-mikrotik:latest', show: { id: 'subegMode', in: ['both', 'socks'] } },
      { id: 'subegSocksAddr', t: 'text', l: '上游 SOCKS5 地址（必填）|Upstream SOCKS5 address (required)', d: '', ph: '1.2.3.4', show: { id: 'subegMode', in: ['both', 'socks'] } },
      { id: 'subegSocksPort', t: 'num', l: '上游 SOCKS5 端口|Upstream SOCKS5 port', d: '1080', show: { id: 'subegMode', in: ['both', 'socks'] } },
      { id: 'subegSocksUser', t: 'text', l: '上游 SOCKS5 账号（可选）|Upstream username (optional)', d: '', ph: '', show: { id: 'subegMode', in: ['both', 'socks'] } },
      { id: 'subegSocksPass', t: 'pass', l: '上游 SOCKS5 密码（可选）|Upstream password (optional)', d: '', ph: '', show: { id: 'subegMode', in: ['both', 'socks'] } },
      { id: 'subegSocksUdp', t: 'sel', l: 'UDP 转发模式|UDP mode', d: 'udp', o: [['udp', 'UDP（推荐）|UDP (recommended)'], ['tcp', 'TCP']], show: { id: 'subegMode', in: ['both', 'socks'] } },
      { id: 'subegSocksNet', t: 'text', l: '容器网段（网关=.1 / 容器=.2）|Container subnet (gw=.1 / container=.2)', d: '172.18.1.0/24', ph: '172.18.1.0/24', show: { id: 'subegMode', in: ['both', 'socks'] } },
      { id: 'subegSocksBridge', t: 'text', l: '容器桥名|Container bridge', d: 'br-subeg-s5', ph: 'br-subeg-s5', show: { id: 'subegMode', in: ['both', 'socks'] } },
      { id: 'subegSocksVeth', t: 'text', l: '容器 veth 接口|Container veth interface', d: 'veth-subeg-s5', ph: 'veth-subeg-s5', show: { id: 'subegMode', in: ['both', 'socks'] } },
      { id: 'subegSocksRoot', t: 'text', l: '容器 root-dir（按实际存储改，如 disk1/subeg-s5）|Container root-dir (match your storage)', d: 'disk1/subeg-s5', ph: 'disk1/subeg-s5', show: { id: 'subegMode', in: ['both', 'socks'] } },
      /* ---- 通用 ---- */
      { id: 'subegDns', t: 'text', l: ' DHCP 下发给客户端的 DNS|DNS served to DHCP clients', d: '223.5.5.5,119.29.29.29', ph: '223.5.5.5' },
      { id: 'subegMss', t: 'text', l: 'TCP MSS 钳制值（0=不启用）|TCP MSS clamp (0 = disabled)', d: '1360', ph: '1360' },
      { id: 'subegFailClose', t: 'check', l: '断线即断网（防出口 IP 漂移）|Fail-close (prevent egress IP drift)', d: true },
      { id: 'subegIsolate', t: 'check', l: '禁止出口组之间互访|Block traffic between egress groups', d: false },
    ],
    note: '一键应用会把整段脚本交给 RouterOS 原生执行（支持 [find]）：建 VLAN/地址池/DHCP、L2TP 客户端、SOCKS5 隧道容器、routing table、mangle、默认路由、NAT 与可选 MSS。出口模式可选 L2TP+SOCKS5 / 仅 L2TP / 仅 SOCKS5。SOCKS5 会自动拉取 hev-socks5-tunnel 容器并按填好的上游地址/端口/账号密码配置，网关指向容器 IP；首次需你在 ROS 上手工执行 /system/device-mode/update container=yes 并重启确认（device-mode 是 ROS 安全机制，脚本无法代做），合同步生成好容器只需下发后启动。隧道断了用 lookup-only-in-table 阻止回落主 WAN。统一注释 #webui-subeg 可精准撤销。',
    gen: (g) => {
      const { v, c, rq, rs, L, lines, warns, lineList, isCidr, isIpv4 } = g;
      const mode = String(v('subegMode') || 'both');
      const wantL2tp = mode !== 'socks';
      const wantSocks = mode !== 'l2tp';
      const trunk = String(v('subegTrunk') || '').trim() || 'ether2';
      const wan = String(v('subegWan') || '').trim() || 'ether1';
      const l2tpServer = String(v('subegL2tpServer') || '').trim();
      const l2tpUser = String(v('subegL2tpUser') || '').trim();
      const l2tpPass = String(v('subegL2tpPass') || '').trim();
      const l2tpSecret = String(v('subegL2tpSecret') || '').trim();
      const dns = String(v('subegDns') || '').trim() || '223.5.5.5';
      const mss = Number(v('subegMss')) || 0;
      const failClose = !!c('subegFailClose');
      const isolate = !!c('subegIsolate');
      const TAG = '#webui-subeg';
      /* SOCKS5 容器参数 */
      const s5Image = String(v('subegSocksImage') || '').trim() || 'wiktorbgu/hev-socks5-tunnel-mikrotik:latest';
      const s5Addr = String(v('subegSocksAddr') || '').trim();
      const s5Port = Number(v('subegSocksPort')) || 1080;
      const s5User = String(v('subegSocksUser') || '').trim();
      const s5Pass = String(v('subegSocksPass') || '').trim();
      const s5Udp = String(v('subegSocksUdp') || 'udp') || 'udp';
      const s5Net = String(v('subegSocksNet') || '').trim() || '172.18.1.0/24';
      const s5Bridge = String(v('subegSocksBridge') || '').trim() || 'br-subeg-s5';
      const s5Veth = String(v('subegSocksVeth') || '').trim() || 'veth-subeg-s5';
      const s5Root = String(v('subegSocksRoot') || '').trim() || 'disk1/subeg-s5';
      const s5Parts = s5Net.split('/');
      const s5Base = s5Parts[0].split('.').slice(0, 3).join('.');
      const s5Mask = s5Parts[1] || '24';
      const s5Gw = s5Base + '.1';        /* ROS 桥地址 */
      const s5ContainerIp = s5Base + '.2'; /* 容器 veth 地址 = 分组出口网关 */
      const s5Env = 'subeg-s5';          /* /container/envs 配置名 */
      if (wantSocks && !isCidr(s5Net)) { warns.push('# ⚠ ' + L('容器网段无效，SOCKS5 部分已跳过', 'Invalid container subnet — SOCKS5 skipped')); }
      if (wantSocks && !s5Addr) { warns.push('# ⚠ ' + L('未填写上游 SOCKS5 地址，SOCKS5 部分已跳过', 'No upstream SOCKS5 address — SOCKS5 skipped')); }
      /* 分组解析与校验 */
      const raw = lineList('subegRows').map((s) => s.split(',').map((x) => x.trim()));
      const groups = raw.filter((p) => {
        if (p.length < 6) { warns.push('# ⚠ ' + L('分组行字段不足，已跳过：', 'Group row has too few fields — skipped: ') + p.join(',')); return false; }
        if (!/^[A-Za-z0-9_-]+$/.test(p[0])) { warns.push('# ⚠ ' + L('组名只能用字母数字/下划线/连字符，已跳过：', 'Invalid group name — skipped: ') + p[0]); return false; }
        if (p[1] && (!/^\d+$/.test(p[1]) || Number(p[1]) < 1 || Number(p[1]) > 4094)) { warns.push('# ⚠ ' + L('VLAN ID 无效，已跳过：', 'Invalid VLAN ID — skipped: ') + p[0]); return false; }
        if (!isCidr(p[2]) || !isIpv4(p[3])) { warns.push('# ⚠ ' + L('网段或网关无效，已跳过：', 'Invalid subnet or gateway — skipped: ') + p[0]); return false; }
        const ty = p[4].toLowerCase();
        if (['l2tp', 'socks'].indexOf(ty) < 0) { warns.push('# ⚠ ' + L('出口类型须为 l2tp 或 socks，已跳过：', 'Egress type must be l2tp or socks — skipped: ') + p[0]); return false; }
        /* 按出口模式过滤：仅 L2TP 时忽略 socks 组，反之亦然 */
        if (ty === 'l2tp' && !wantL2tp) return false;
        if (ty === 'socks' && (!wantSocks || !s5Addr || !isCidr(s5Net))) return false;
        if (ty === 'l2tp' && !p[5]) { warns.push('# ⚠ ' + L('L2TP 组出口端点为空，已跳过：', 'L2TP group has empty endpoint — skipped: ') + p[0]); return false; }
        return true;
      }).map((p) => {
        const ty = p[4].toLowerCase();
        return { name: p[0].replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 20), vlan: p[1], cidr: p[2], gw: p[3], type: ty,
          ep: ty === 'socks' ? (p[5] || s5ContainerIp) : p[5] };
      });
      if (!groups.length) { warns.push('# ⚠ ' + L('没有合法的出口分组，已跳过。', 'No valid egress groups — skipped.')); return { skip: true }; }
      if (groups.some((x) => x.type === 'l2tp' && l2tpServer && !l2tpUser)) {
        warns.push('# ⚠ ' + L('填写了 L2TP 服务器但账号为空，将复用已建接口。', 'L2TP server set without username — reusing existing interfaces.'));
      }
      lines.push('# ' + L('子网出口路由：按 VLAN/子网分流到 L2TP / SOCKS5 出口', 'Subnet egress: steer VLAN/subnet groups to L2TP / SOCKS5 exits'));
      lines.push('# ' + L('出口模式：', 'Egress mode: ') + (mode === 'both' ? 'L2TP + SOCKS5' : mode.toUpperCase()));
      /* 幂等清理：按 comment 精准移除旧规则 */
      ['/ip/firewall/mangle', '/ip/firewall/nat', '/ip/firewall/filter', '/ip/route', '/routing/rule', '/routing/table',
        '/ip/dhcp-server', '/ip/pool', '/ip/dhcp-server/network', '/ip/address', '/interface/vlan', '/interface/l2tp-client'].forEach((path) => {
        lines.push(path + ' remove [find comment~"' + TAG + '"]');
      });
      /* L2TP 客户端：按组创建，接口名取分组端点 */
      if (wantL2tp && l2tpServer && l2tpUser) {
        groups.filter((x) => x.type === 'l2tp').forEach((x) => {
          const cmd = '/interface/l2tp-client add name=' + rs(x.ep) + ' connect-to=' + rs(l2tpServer) + ' user=' + rs(l2tpUser) + ' password=' + rs(l2tpPass) + ' use-ipsec=yes ipsec-secret=' + rs(l2tpSecret);
          lines.push(cmd + ' comment="' + TAG + ' l2tp ' + x.name + '"');
        });
      }
      /* SOCKS5 容器：bridge + veth + env + container，自动拉取镜像 */
      if (wantSocks && s5Addr && isCidr(s5Net)) {
        lines.push('# ' + L('SOCKS5 隧道容器：自动拉取镜像并把上游 SOCKS5 暴露为 veth 网关', 'SOCKS5 tunnel container: pull image and expose upstream SOCKS5 as veth gateway'));
        lines.push('# ' + L('前提（仅需一次）：/system/device-mode/update container=yes 然后重启并在 30 秒内确认。', 'One-time prerequisite: /system/device-mode/update container=yes, reboot and confirm within 30s.'));
        lines.push('/interface/bridge add name=' + rs(s5Bridge) + ' port-cost-mode=short comment="' + TAG + ' s5-bridge"');
        lines.push('/ip/address add address=' + rs(s5Gw + '/' + s5Mask) + ' interface=' + rs(s5Bridge) + ' comment="' + TAG + ' s5-gw"');
        lines.push('/interface/veth add name=' + rs(s5Veth) + ' address=' + rs(s5ContainerIp + '/' + s5Mask) + ' gateway=' + rs(s5Gw) + ' comment="' + TAG + ' s5-veth"');
        lines.push('/interface/bridge/port add bridge=' + rs(s5Bridge) + ' interface=' + rs(s5Veth) + ' comment="' + TAG + ' s5-port"');
        lines.push('/container/config set registry-url=https://registry-1.docker.io');
        lines.push('/container/envs remove [find name="' + s5Env + '"]');
        lines.push('/container/envs add key=SOCKS5_ADDR name=' + rs(s5Env) + ' value=' + rs(s5Addr));
        lines.push('/container/envs add key=SOCKS5_PORT name=' + rs(s5Env) + ' value=' + rs(String(s5Port)));
        lines.push('/container/envs add key=SOCKS5_UDP_MODE name=' + rs(s5Env) + ' value=' + rs(s5Udp));
        if (s5User) lines.push('/container/envs add key=SOCKS5_USERNAME name=' + rs(s5Env) + ' value=' + rs(s5User));
        if (s5Pass) lines.push('/container/envs add key=SOCKS5_PASSWORD name=' + rs(s5Env) + ' value=' + rs(s5Pass));
        lines.push('/container/remove [find comment~"' + TAG + ' s5-container"]');
        lines.push('/container/add remote-image=' + rs(s5Image) + ' interface=' + rs(s5Veth) + ' root-dir=' + rs(s5Root) + ' envlist=' + rs(s5Env) + ' start-on-boot=yes comment="' + TAG + ' s5-container"');
        /* 容器回程：从桥走 WAN 出去 */
        lines.push('/ip/firewall/nat add chain=srcnat out-interface=' + rs(wan) + ' src-address=' + rs(s5Net) + ' action=masquerade comment="' + TAG + ' s5-nat"');
      }
      /* 通用：主 WAN masquerade（仅一条，保证回包） */
      lines.push('/ip/firewall/nat add chain=srcnat out-interface=' + rs(wan) + ' action=masquerade comment="' + TAG + ' wan-masquerade"');
      groups.forEach((x) => {
        const iface = x.vlan ? ('v-' + x.name) : x.name;
        const rt = 'rt-' + x.name;
        const mask = x.cidr.split('/')[1] || '24';
        lines.push('# ' + L('出口组', 'Egress group') + ' ' + x.name + ' (' + x.type + ')');
        if (x.vlan) lines.push('/interface/vlan add name=' + rs(iface) + ' vlan-id=' + Number(x.vlan) + ' interface=' + rs(trunk) + ' comment="' + TAG + ' ' + x.name + '"');
        lines.push('/ip/address add address=' + rs(x.gw + '/' + mask) + ' interface=' + rs(iface) + ' comment="' + TAG + ' ' + x.name + '"');
        const poolLast = x.cidr.split('/')[0].split('.').slice(0, 3).join('.');
        lines.push('/ip/pool add name=' + rs('pool-' + x.name) + ' ranges=' + rs(poolLast + '.10-' + poolLast + '.200') + ' comment="' + TAG + ' ' + x.name + '"');
        lines.push('/ip/dhcp-server add name=' + rs('dhcp-' + x.name) + ' interface=' + rs(iface) + ' address-pool=' + rs('pool-' + x.name) + ' comment="' + TAG + ' ' + x.name + '"');
        lines.push('/ip/dhcp-server/network add address=' + rs(x.cidr) + ' gateway=' + rs(x.gw) + ' dns-server=' + rs(dns) + ' comment="' + TAG + ' ' + x.name + '"');
        lines.push('/routing/table add name=' + rs(rt) + ' fib comment="' + TAG + ' ' + x.name + '"');
        lines.push('/ip/firewall/mangle add chain=prerouting in-interface=' + rs(iface) + ' action=mark-routing new-routing-mark=' + rs(rt) + ' passthrough=no comment="' + TAG + ' ' + x.name + '"');
        lines.push('/ip/route add dst-address=0.0.0.0/0 gateway=' + rs(x.ep) + ' routing-table=' + rs(rt) + ' comment="' + TAG + ' ' + x.name + '"');
        if (failClose) lines.push('/routing/rule add action=lookup-only-in-table routing-mark=' + rs(rt) + ' table=' + rs(rt) + ' comment="' + TAG + ' ' + x.name + '"');
        if (mss > 0) {
          const outIf = x.type === 'socks' ? s5Veth : x.ep;
          lines.push('/ip/firewall/mangle add chain=forward out-interface=' + rs(outIf) + ' protocol=tcp tcp-flags=syn action=change-mss new-mss=' + mss + ' passthrough=yes comment="' + TAG + ' ' + x.name + ' mss"');
        }
      });
      if (isolate && groups.length > 1) {
        lines.push('# ' + L('禁止出口组之间互访', 'Block traffic between egress groups'));
        for (let i = 0; i < groups.length; i++) for (let j = i + 1; j < groups.length; j++) {
          lines.push('/ip/firewall/filter add chain=forward src-address=' + rs(groups[i].cidr) + ' dst-address=' + rs(groups[j].cidr) + ' action=drop comment="' + TAG + ' isolate"');
          lines.push('/ip/firewall/filter add chain=forward src-address=' + rs(groups[j].cidr) + ' dst-address=' + rs(groups[i].cidr) + ' action=drop comment="' + TAG + ' isolate"');
        }
      }
      lines.push('# ' + L('撤销：按 comment~"' + TAG + '" 清理以上所有条目；容器需额外 /container/remove 与 /container/envs remove。', 'Undo: remove all entries by comment~"' + TAG + '"; also remove container and envs.'));
      return { secret: !!(l2tpPass || l2tpSecret || s5Pass) };
    },
  };
  const EXTRA_MODULES = [
    /* ---- 6. DDNS 动态域名 ---- */
    {
      id: 'ddns', icon: 'i-globe', tag: 'webui-ddns',
      title: 'DDNS 动态域名|DDNS dynamic DNS', sub: '公网 IP 变化自动更新域名解析（Cloudflare / No-IP / DuckDNS / MikroTik）|Auto-update DNS records when the public IP changes',
      fields: [
        { id: 'ddnsProvider', t: 'sel', l: '服务商|Provider', d: 'cloudflare', o: [['cloudflare', 'Cloudflare'], ['noip', 'No-IP'], ['duckdns', 'DuckDNS'], ['mikrotik', 'MikroTik DDNS']] },
        { id: 'ddnsDomain', t: 'text', l: '域名|Domain', d: '', ph: 'home.example.com / myname.ddns.net' },
        { id: 'ddnsToken', t: 'pass', l: '账号 / Token|Account / token', d: '', ph: 'Cloudflare Token / No-IP user:pass / DuckDNS token' },
        { id: 'ddnsWan', t: 'text', l: 'WAN 接口|WAN interface', d: 'ether1' },
        { id: 'ddnsInterval', t: 'num', l: '更新间隔（分钟）|Interval (min)', d: '5' },
        { id: 'ddnsPublicOnly', t: 'check', l: '仅公网 IP 才更新|Only update on public IP', d: true },
        { id: 'ddnsZone', t: 'text', l: 'Zone ID（可选，留空自动发现）|Zone ID (optional)', d: '', ph: 'Cloudflare', show: { id: 'ddnsProvider', in: ['cloudflare'] } },
        { id: 'ddnsRec', t: 'text', l: 'Record ID（可选，留空自动发现）|Record ID (optional)', d: '', ph: 'Cloudflare', show: { id: 'ddnsProvider', in: ['cloudflare'] } },
      ],
      note: '生成 /system script + scheduler 定时更新，脚本内自动读取 WAN 口当前 IP。Cloudflare 未填 Zone/Record ID 时通过 API 按域名自动发现。',
      gen: (g) => {
        const { v, c, n, rq, rs, L, lines, warns } = g;
        const p = v('ddnsProvider') || 'cloudflare', dom = v('ddnsDomain'), tok = v('ddnsToken');
        const wan = v('ddnsWan') || 'ether1', itv = Math.max(1, n('ddnsInterval', 5));
        if (!dom) { warns.push('# ⚠ ' + L('缺少域名，已跳过', 'No domain — skipped')); return { skip: true }; }
        if (p === 'mikrotik') {
          lines.push('/ip cloud set ddns-enabled=yes ddns-update-interval=' + itv + 'm');
          lines.push('# ' + L('MikroTik 自带 DDNS 的实际域名请查看 /ip cloud print，无需 Token。', 'Check /ip cloud print for the assigned MikroTik DDNS name; no token needed.'));
          return {};
        }
        if (!tok) { warns.push('# ⚠ ' + L('缺少账号/Token，已跳过', 'No account/token — skipped')); return { skip: true }; }
        const name = 'ddns-' + p;
        const ipLine = ':local a [/ip address get [find interface=' + wan + '] address];:local ip [:pick $a 0 [:find $a "/"]];';
        const guarded = c('ddnsPublicOnly')
          ? ':if ([:find $ip "10."]=0 || [:find $ip "172.16."]=0 || [:find $ip "192.168."]=0) do={:log info "DDNS: private IP, skip"} else={'
          : '';
        const tail = c('ddnsPublicOnly') ? '}' : '';
        let src = ipLine + guarded;
        if (p === 'cloudflare') {
          const zone = v('ddnsZone'), rec = v('ddnsRec');
          src += ':local tok "' + tok + '";:local hdr "Authorization: Bearer $tok";';
          if (zone && rec) {
            src += '/tool fetch mode=https http-method=put url="https://api.cloudflare.com/client/v4/zones/' + zone + '/dns_records/' + rec + '" http-header-field="$hdr,Content-Type: application/json" http-data="{\\"type\\":\\"A\\",\\"name\\":\\"' + dom + '\\",\\"content\\":\\"$ip\\",\\"ttl\\":1}" output=none;';
          } else {
            src += ':local zs [/tool fetch url="https://api.cloudflare.com/client/v4/zones?name=' + dom.split('.').slice(-2).join('.') + '" http-header-field="$hdr" output=user as-value];:local zd [:tostr ($zs->"data")];:local zi [:find $zd "\\"id\\":\\""];:local zid [:pick $zd ($zi+7) [:find $zd "\\"" ($zi+7)]];';
            src += ':local rs [/tool fetch url="https://api.cloudflare.com/client/v4/zones/$zid/dns_records?name=' + dom + '" http-header-field="$hdr" output=user as-value];:local rd [:tostr ($rs->"data")];:local ri [:find $rd "\\"id\\":\\""];:local rid [:pick $rd ($ri+7) [:find $rd "\\"" ($ri+7)]];';
            src += '/tool fetch mode=https http-method=put url="https://api.cloudflare.com/client/v4/zones/$zid/dns_records/$rid" http-header-field="$hdr,Content-Type: application/json" http-data="{\\"type\\":\\"A\\",\\"name\\":\\"' + dom + '\\",\\"content\\":\\"$ip\\",\\"ttl\\":1}" output=none;';
          }
        } else if (p === 'noip') {
          src += '/tool fetch mode=https url="https://' + tok + '@dynupdate.no-ip.com/nic/update?hostname=' + dom + '&myip=$ip" output=none;';
        } else {
          const dn = dom.replace(/\.duckdns\.org$/i, '');
          src += '/tool fetch mode=https url="https://www.duckdns.org/update?domains=' + dn + '&token=' + tok + '&ip=$ip" output=none;';
        }
        src += ':log info ("DDNS updated ' + dom + ' -> $ip");' + tail;
        lines.push('/system script remove [find name=' + rq(name) + ']');
        lines.push('/system script add name=' + rq(name) + ' policy=ftp,reboot,read,write,policy,test,password,sniff,sensitive source=' + rs(src));
        lines.push('/system scheduler remove [find name=' + rq(name) + ']');
        lines.push('/system scheduler add name=' + rq(name) + ' interval=' + itv + 'm on-event=' + rq(name) + ' comment="#webui-ddns ' + dom + '"');
        lines.push('# ' + L('撤销：/system scheduler remove [find name=' + name + '] ; /system script remove [find name=' + name + ']', 'Undo: /system scheduler remove [find name=' + name + '] ; /system script remove [find name=' + name + ']'));
        return { secret: true };
      },
    },
    /* ---- 7. 简易访问控制（防火墙放行/阻断） ---- */
    {
      id: 'acl', icon: 'i-shield', tag: 'webui-acl',
      title: '简易访问控制（放行/阻断）|Simple access control', sub: '比端口映射更通用：入站/出站/转发 + 允许/拒绝/丢弃 + 优先级|WAN/LAN/forward filter rules with priority',
      fields: [
        { id: 'aclNote', t: 'text', l: '备注|Note', d: 'webui rule', ph: 'block-scan' },
        { id: 'aclDir', t: 'sel', l: '方向|Direction', d: 'in', o: [['in', '入站 WAN→ROS|WAN→ROS'], ['out', '出站 ROS→WAN|ROS→WAN'], ['fwd', '转发 LAN↔WAN|LAN↔WAN']] },
        { id: 'aclAction', t: 'sel', l: '动作|Action', d: 'drop', o: [['accept', '允许|Accept'], ['reject', '拒绝|Reject'], ['drop', '丢弃|Drop']] },
        { id: 'aclProto', t: 'sel', l: '协议|Protocol', d: 'all', o: [['all', '全部|All'], ['tcp', 'TCP'], ['udp', 'UDP'], ['icmp', 'ICMP']] },
        { id: 'aclSrc', t: 'text', l: '源地址 CIDR（空=任意）|Source CIDR (empty=any)', d: '', ph: '192.168.88.0/24' },
        { id: 'aclDst', t: 'text', l: '目的地址 CIDR（空=任意）|Destination CIDR (empty=any)', d: '', ph: '10.0.0.0/8' },
        { id: 'aclPort', t: 'text', l: '目的端口范围（空=任意）|Destination port (empty=any)', d: '', ph: '80,443 / 1000-2000' },
        { id: 'aclLog', t: 'check', l: '记录日志|Log matches', d: false },
        { id: 'aclPrio', t: 'num', l: '优先级（链内顺序，越小越靠前；0=追加末尾）|Priority (0=append)', d: '0' },
      ],
      note: '生成单条 filter 规则并带 #webui-acl 注释。多条规则可用不同备注重复生成，清理时按 comment 精确删除。',
      gen: (g) => {
        const { v, c, n, rq, L, lines, warns, isCidr } = g;
        const chain = ({ in: 'input', out: 'output', fwd: 'forward' })[v('aclDir')] || 'input';
        const src = v('aclSrc'), dst = v('aclDst'), port = v('aclPort');
        if (src && !isCidr(src)) { warns.push('# ⚠ ' + L('源地址不是合法 CIDR，已忽略', 'Invalid source CIDR — ignored')); }
        if (dst && !isCidr(dst)) { warns.push('# ⚠ ' + L('目的地址不是合法 CIDR，已忽略', 'Invalid destination CIDR — ignored')); }
        const note = v('aclNote') || 'webui';
        let cmd = '/ip firewall filter add chain=' + chain + ' action=' + (v('aclAction') || 'drop');
        const proto = v('aclProto') || 'all';
        if (proto !== 'all') cmd += ' protocol=' + proto;
        if (src && isCidr(src)) cmd += ' src-address=' + rq(src);
        if (dst && isCidr(dst)) cmd += ' dst-address=' + rq(dst);
        if (port && (proto === 'tcp' || proto === 'udp')) cmd += ' dst-port=' + rq(port);
        if (c('aclLog')) cmd += ' log=yes log-prefix=' + rq('ACL ' + note);
        const prio = n('aclPrio', 0);
        if (prio > 0) cmd += ' place-before=' + prio;
        cmd += ' comment=' + rq('#webui-acl ' + note);
        lines.push(cmd);
        lines.push('# ' + L('撤销：/ip firewall filter remove [find comment="' + '#webui-acl ' + note + '"]', 'Undo: /ip firewall filter remove [find comment="' + '#webui-acl ' + note + '"]'));
        return {};
      },
    },
    /* ---- 8. 父路由 / 旁路模式 ---- */
    {
      id: 'bp', icon: 'i-route', tag: 'webui-bypass',
      title: '父路由 / 旁路模式|Parent router / bypass mode', sub: 'ROS 作为旁路网关：静态 IP、关闭自身 DHCP、DNS 代理、回程路由提示|Bypass gateway with return-route hint',
      fields: [
        { id: 'bpIp', t: 'text', l: '旁路网关 IP（含掩码）|Bypass gateway IP (CIDR)', d: '192.168.1.2/24' },
        { id: 'bpUp', t: 'text', l: '上游主路由网关 IP|Upstream gateway IP', d: '192.168.1.1' },
        { id: 'bpLan', t: 'text', l: 'ROS 内网接口|LAN interface', d: 'bridge-lan' },
        { id: 'bpLanCidr', t: 'text', l: '内网网段（用于回程提示）|LAN subnet (for return route)', d: '192.168.1.0/24' },
        { id: 'bpNoDhcp', t: 'check', l: '关闭 ROS 自身 DHCP|Disable ROS DHCP server', d: true },
        { id: 'bpDns', t: 'check', l: '启用 ROS DNS 缓存代理|Enable DNS proxy', d: true },
      ],
      note: '旁路模式下 ROS 不应做网关/NAT；本模板只配置静态 IP、可选关闭 DHCP、DNS 代理，并生成给主路由的回程静态路由「仅供复制，不下发到 ROS」。',
      gen: (g) => {
        const { v, c, rq, L, lines, warns, isCidr } = g;
        const ip = v('bpIp'), up = v('bpUp'), lan = v('bpLan') || 'bridge-lan', cidr = v('bpLanCidr');
        if (!isCidr(ip)) { warns.push('# ⚠ ' + L('旁路 IP 不是合法 CIDR，已跳过', 'Invalid bypass IP CIDR — skipped')); return { skip: true }; }
        lines.push('/ip address add address=' + rq(ip) + ' interface=' + rq(lan) + ' comment="#webui-bypass gateway"');
        if (up) lines.push('/ip route add dst-address=0.0.0.0/0 gateway=' + rq(up) + ' comment="#webui-bypass upstream"');
        if (c('bpNoDhcp')) lines.push('/ip dhcp-server set [find] disabled=yes comment="#webui-bypass dhcp-off"');
        if (c('bpDns')) lines.push('/ip dns set allow-remote-requests=yes cache-size=512KiB');
        lines.push('# ' + L('请在【主路由】上添加回程静态路由（仅展示，本脚本不会下发到 ROS）：', 'Add this static route on the MAIN router (display only — not pushed to ROS):'));
        lines.push('#   /ip route add dst-address=' + (cidr || '192.168.1.0/24') + ' gateway=' + (ip.split('/')[0] || '192.168.1.2'));
        lines.push('# ' + L('提醒：旁路模式请确认主路由把网关指向本 ROS，且 ROS 上不再做 masquerade，否则会出现双 NAT。', 'Note: point clients’ gateway to this ROS and disable masquerade on ROS to avoid double NAT.'));
        lines.push('# ' + L('撤销：/ip address remove [find comment="#webui-bypass gateway"]', 'Undo: /ip address remove [find comment="#webui-bypass gateway"]'));
        return {};
      },
    },
    /* ---- 9. DNS 增强 ---- */
    {
      id: 'dns', icon: 'i-dns', tag: 'webui-dns',
      title: 'DNS 增强（缓存/转发/DoH/DoT）|DNS boost (cache / forward / DoH / DoT)', sub: 'DNS 缓存、上游转发、防外泄、53 端口劫持、查询日志|Cache, upstream, leak guard, port-53 redirect',
      fields: [
        { id: 'dnsMode', t: 'sel', l: '模式|Mode', d: 'forward', o: [['forward', '普通转发|Plain forward'], ['doh', 'DoH|DNS over HTTPS'], ['dot', 'DoT|DNS over TLS']] },
        { id: 'dnsServers', t: 'area', l: '上游 DNS（一行一个）|Upstream DNS (one per line)', d: '223.5.5.5\n119.29.29.29', rows: 3 },
        { id: 'dnsCache', t: 'num', l: '缓存大小（KiB）|Cache size (KiB)', d: '512' },
        { id: 'dnsDohUrl', t: 'text', l: 'DoH 地址|DoH URL', d: 'https://cloudflare-dns.com/dns-query', show: { id: 'dnsMode', in: ['doh'] } },
        { id: 'dnsNoLeak', t: 'check', l: '禁止 DNS 外泄（阻断 WAN 出站 53）|Block DNS leaks to WAN', d: true },
        { id: 'dnsHijack', t: 'check', l: '劫持 53 端口（强制走 ROS DNS）|Redirect port 53 to ROS', d: false },
        { id: 'dnsLog', t: 'check', l: '记录 DNS 查询日志|Log DNS queries', d: false },
      ],
      note: '生成 /ip dns 配置；DoH 使用 ROS 7.5+ 的 use-doh-server；DoT 在 ROS 7 上通过受限出站 853 提示实现。防外泄/劫持用 filter + dst-nat。',
      gen: (g) => {
        const { v, c, n, rq, L, lines, warns, lineList, isIpv4 } = g;
        const servers = lineList('dnsServers').filter(isIpv4);
        if (!servers.length) { warns.push('# ⚠ ' + L('没有合法的上游 DNS，已跳过', 'No valid upstream DNS — skipped')); return { skip: true }; }
        const mode = v('dnsMode') || 'forward';
        let dnsCmd = '/ip dns set servers=' + rq(servers.join(',')) + ' allow-remote-requests=yes cache-size=' + n('dnsCache', 512) + 'KiB';
        if (mode === 'doh') {
          const url = v('dnsDohUrl') || 'https://cloudflare-dns.com/dns-query';
          dnsCmd += ' use-doh-server=' + rq(url) + ' verify-doh-cert=yes';
          lines.push('# ' + L('DoH 需要 ROS 7.5+；如解析失败请检查系统时间（NTP）。', 'DoH requires ROS 7.5+ and correct system clock (NTP).'));
        } else if (mode === 'dot') {
          lines.push('# ' + L('DoT：ROS 7 原生支持有限；建议上游填支持 DoT 的本地转发器，或用 1.1.1.1 + 防火墙仅放行 853。', 'DoT support is limited on ROS 7; use a local DoT forwarder or allow only port 853.'));
        }
        lines.push(dnsCmd);
        if (c('dnsNoLeak')) {
          ['udp', 'tcp'].forEach((p) => lines.push('/ip firewall filter add chain=output protocol=' + p + ' dst-port=53 action=drop place-before=0 comment="#webui-dns no-leak ' + p + '"'));
        }
        if (c('dnsHijack')) {
          ['udp', 'tcp'].forEach((p) => lines.push('/ip firewall nat add chain=dstnat protocol=' + p + ' dst-port=53 action=redirect to-ports=53 comment="#webui-dns hijack ' + p + '"'));
        }
        if (c('dnsLog')) lines.push('/system logging add topics=dns prefix="webui-dns" action=memory comment="#webui-dns log"');
        lines.push('# ' + L('撤销：/system logging remove [find comment="#webui-dns log"] 并按 comment 清理 filter/nat 规则。', 'Undo: remove logging by comment and clean filter/nat rules with #webui-dns.'));
        return {};
      },
    },
    /* ---- 10. 上网行为管控（时段 + 阻断/限速） ---- */
    {
      id: 'bh', icon: 'i-clock', tag: 'webui-behavior',
      title: '上网行为管控|Internet behavior control', sub: '按 IP/网段 + 多时间段 阻断上网或限速|Time-based block or speed limit per IP/subnet',
      fields: [
        { id: 'bhType', t: 'sel', l: '管控对象|Target type', d: 'subnet', o: [['ip', '单 IP|Single IP'], ['subnet', '网段|Subnet']] },
        { id: 'bhTarget', t: 'text', l: 'IP / 网段|IP / subnet', d: '192.168.88.0/24', ph: '192.168.88.10 或 192.168.88.0/24' },
        { id: 'bhTimes', t: 'area', l: '生效时段（每行一段，如 08:00-12:00 或 mon-fri 20:00-22:00）|Time windows (one per line)', d: '08:00-12:00\n20:00-23:00', rows: 3 },
        { id: 'bhAction', t: 'sel', l: '动作|Action', d: 'block', o: [['block', '阻断上网|Block internet'], ['limit', '限速|Speed limit']] },
        { id: 'bhLimit', t: 'text', l: '限速值（如 2M/4M）|Speed limit (e.g. 2M/4M)', d: '2M/4M', show: { id: 'bhAction', in: ['limit'] } },
        { id: 'bhNote', t: 'text', l: '备注|Note', d: 'study' },
      ],
      note: 'ROS 的 filter/queue 支持 time 参数（如 08:00-12:00、mon,fri 20:00-22:00）。每个时间段生成一条规则，带 #webui-behavior 注释便于撤销。',
      gen: (g) => {
        const { v, c, rq, L, lines, warns, lineList, isCidr, isIpv4 } = g;
        const target = v('bhTarget');
        const ok = v('bhType') === 'ip' ? isIpv4(target) : isCidr(target);
        if (!ok) { warns.push('# ⚠ ' + L('管控对象地址无效，已跳过', 'Invalid target address — skipped')); return { skip: true }; }
        const times = lineList('bhTimes');
        if (!times.length) { warns.push('# ⚠ ' + L('未填写生效时段，已跳过', 'No time window — skipped')); return { skip: true }; }
        const note = v('bhNote') || 'webui';
        const field = v('bhType') === 'ip' ? 'src-address' : 'src-address';
        times.forEach((t, i) => {
          const rosTime = /\d{1,2}:\d{2}-\d{1,2}:\d{2}/.test(t)
            ? t.replace(/^(\d):/, '0$1').replace(/-(\d):/, '-0$1').replace(/:(\d)(-\s|$)/, ':0$1$2')
            : t;
          const cmt = '#webui-behavior ' + note + ' t' + i;
          if (v('bhAction') === 'block') {
            lines.push('/ip firewall filter add chain=forward ' + field + '=' + rq(target) + ' time=' + rq(rosTime) + ' action=drop comment=' + rq(cmt));
          } else {
            lines.push('/queue simple add name=' + rq('bh-' + note + '-' + i) + ' target=' + rq(target) + ' max-limit=' + rq(v('bhLimit') || '2M/4M') + ' time=' + rq(rosTime) + ' comment=' + rq(cmt));
          }
        });
        lines.push('# ' + L('撤销：按 comment~"#webui-behavior ' + note + '" 删除 filter / queue。', 'Undo: remove filter/queue entries matching #webui-behavior ' + note + '.'));
        return {};
      },
    },
    /* ---- 11. PCC 多宽带 / 双线备份 ---- */
    {
      id: 'pcc', icon: 'i-route', tag: 'webui-pcc',
      title: '多宽带负载均衡 / 双线备份（PCC）|Multi-WAN PCC / failover', sub: '隐藏复杂 mangle：按连接分流或主备切换；探测线路、故障恢复自动切回|Simplified PCC with probes and failover',
      fields: [
        { id: 'pccMode', t: 'sel', l: '模式|Mode', d: 'balance', o: [['balance', '负载均衡（按连接分流）|Load balance'], ['failover', '主备故障切换|Active/backup failover']] },
        { id: 'pccLan', t: 'text', l: '内网接口 / 网段|LAN interface / subnet', d: 'bridge-lan', ph: 'bridge-lan' },
        { id: 'pccWans', t: 'area', l: 'WAN 列表（每行：接口,网关）|WAN list (per line: iface,gateway)', d: 'ether1,192.0.2.1\nether2,198.51.100.1', rows: 3 },
        { id: 'pccProbe', t: 'text', l: '探测目标 IP|Probe host', d: '223.5.5.5' },
        { id: 'pccInterval', t: 'text', l: '探测间隔|Probe interval', d: '10s' },
        { id: 'pccRecover', t: 'check', l: '故障恢复检测（自动切回）|Auto-recover on link up', d: true },
      ],
      note: '使用 per-connection-classifier（PCC）按连接分流，不用 ECMP，避免同会话跳 IP。每条 WAN 生成独立路由标记与默认路由；主备模式用 netwatch 探测切换。',
      gen: (g) => {
        const { v, c, n, rq, L, lines, warns, lineList, isIpv4 } = g;
        const wans = lineList('pccWans').map((l) => l.split(',').map((x) => x.trim())).filter((a) => a.length >= 2 && a[0] && isIpv4(a[1]));
        if (wans.length < 2) { warns.push('# ⚠ ' + L('至少需要两条有效 WAN（接口,网关），已跳过', 'Need at least 2 valid WAN lines (iface,gateway) — skipped')); return { skip: true }; }
        const lan = v('pccLan') || 'bridge-lan', mode = v('pccMode') || 'balance';
        const probe = v('pccProbe') || '223.5.5.5', interval = v('pccInterval') || '10s';
        lines.push('# ' + L('PCC 按连接分流（非 ECMP，同会话不会跳 IP；网关绑定接口）', 'PCC per-connection steering (not ECMP — gateway bound to interface)'));
        const gwRef = (w) => (w[0] && !String(w[1]).includes('%') ? w[1] + '%' + w[0] : w[1]);
        wans.forEach((w, i) => {
          const mk = 'pcc' + (i + 1);
          lines.push('/ip firewall mangle add chain=prerouting connection-state=new in-interface=' + rq(lan) + ' action=mark-connection new-connection-mark=' + mk + ' passthrough=yes per-connection-classifier=both-addresses:' + wans.length + '/' + i + ' comment="#webui-pcc ' + mk + '"');
          lines.push('/ip firewall mangle add chain=prerouting connection-mark=' + mk + ' action=mark-routing new-routing-mark=' + mk + ' passthrough=no comment="#webui-pcc ' + mk + '"');
          lines.push('/ip route add dst-address=0.0.0.0/0 gateway=' + rq(gwRef(w)) + ' routing-mark=' + mk + ' distance=' + (1 + i) + ' comment="#webui-pcc ' + mk + '"');
        });
        if (mode === 'failover') {
          wans.slice(1).forEach((w, i) => {
            lines.push('/ip route add dst-address=0.0.0.0/0 gateway=' + rq(gwRef(w)) + ' distance=' + (10 + i) + ' comment="#webui-pcc backup' + (i + 1) + '"');
          });
          const down = ':foreach r in=[/ip/route/find comment~"webui-pcc backup"] do={/ip/route/set $r disabled=no}';
          const up = c('pccRecover') ? ':foreach r in=[/ip/route/find comment~"webui-pcc backup"] do={/ip/route/set $r disabled=yes}' : '';
          lines.push('/tool netwatch add host=' + rq(probe) + ' interval=' + rq(interval) + ' down-script=' + rq(down) + (up ? ' up-script=' + rq(up) : '') + ' comment="#webui-pcc probe"');
        }
        lines.push('# ' + L('撤销：按 comment~"#webui-pcc" 删除 mangle / route / netwatch。', 'Undo: remove mangle/route/netwatch entries matching #webui-pcc.'));
        return {};
      },
    },
    /* ---- 12. 无线简易统一管理 ---- */
    {
      id: 'wifi', icon: 'i-wifi', tag: 'webui-wifi',
      title: '无线简易统一管理|Simple WiFi management', sub: '单 AP 场景：SSID / 密码 / 频段 / 信道 / 带宽 / 客户端隔离|Single-AP SSID, band, channel, width, client isolation',
      fields: [
        { id: 'wifiIface', t: 'text', l: '无线接口|Wireless interface', d: 'wifi1', ph: 'wifi1 / wlan1' },
        { id: 'wifiSsid', t: 'text', l: 'SSID', d: '', ph: 'Studio-Game' },
        { id: 'wifiPass', t: 'pass', l: '密码|Password', d: '', ph: '≥8 位' },
        { id: 'wifiBand', t: 'sel', l: '频段|Band', d: '5ghz', o: [['2ghz', '2.4 GHz'], ['5ghz', '5 GHz']] },
        { id: 'wifiChannel', t: 'sel', l: '信道|Channel', d: 'auto', o: [['auto', '自动|Auto'], ['1', '1'], ['6', '6'], ['11', '11'], ['36', '36'], ['40', '40'], ['44', '44'], ['48', '48']] },
        { id: 'wifiWidth', t: 'sel', l: '带宽|Channel width', d: '80MHz', o: [['20MHz', '20 MHz'], ['40MHz', '40 MHz'], ['80MHz', '80 MHz']] },
        { id: 'wifiIsolate', t: 'check', l: '隔离客户端（AP 客户端之间不能互访）|Client isolation', d: false },
        { id: 'wifiHidden', t: 'check', l: '隐藏 SSID|Hide SSID', d: false },
      ],
      note: '使用 ROS 7 的 /interface wifi；执行前请确认接口名正确（/interface wifi print）。含明文密码，请妥善保管脚本。',
      gen: (g) => {
        const { v, c, rq, L, lines, warns } = g;
        const iface = v('wifiIface') || 'wifi1', ssid = v('wifiSsid'), pass = v('wifiPass');
        if (!ssid) { warns.push('# ⚠ ' + L('缺少 SSID，已跳过', 'No SSID — skipped')); return { skip: true }; }
        if (pass && pass.length < 8) warns.push('# ⚠ ' + L('WiFi 密码少于 8 位，可能导致配置失败', 'WiFi password shorter than 8 chars may fail'));
        let cmd = '/interface wifi set [find name=' + rq(iface) + '] ssid=' + rq(ssid) + ' band=' + rq(v('wifiBand') || '5ghz');
        if (pass) cmd += ' password=' + rq(pass);
        const ch = v('wifiChannel') || 'auto';
        if (ch !== 'auto') cmd += ' channel=' + rq(ch);
        cmd += ' width=' + rq(v('wifiWidth') || '80MHz');
        if (c('wifiIsolate')) cmd += ' client-isolation=yes';
        if (c('wifiHidden')) cmd += ' hide-ssid=yes';
        cmd += ' disabled=no comment="#webui-wifi ' + ssid + '"';
        lines.push(cmd);
        lines.push('# ' + L('撤销：/interface wifi set [find name=' + iface + '] comment="" ; 按需恢复原 SSID/密码。', 'Undo: /interface wifi set [find name=' + iface + '] comment="" and restore previous SSID/password.'));
        return { secret: !!pass };
      },
    },
    /* ---- 13. SSH / Winbox 访问安全加固 ---- */
    {
      id: 'sec', icon: 'i-lock', tag: 'webui-sec',
      title: 'SSH / Winbox 安全加固|SSH / Winbox hardening', sub: '自定义管理端口、限制来源网段、禁止 WAN 管理、暴破封禁|Custom ports, source ACL, no WAN management, brute-force ban',
      fields: [
        { id: 'secSshPort', t: 'num', l: 'SSH 端口|SSH port', d: '22' },
        { id: 'secWinPort', t: 'num', l: 'Winbox 端口|Winbox port', d: '8291' },
        { id: 'secSources', t: 'area', l: '允许管理的来源网段（一行一个，空=任意）|Allowed source subnets (one per line, empty=any)', d: '192.168.88.0/24', rows: 3 },
        { id: 'secNoWan', t: 'check', l: '禁止 WAN 访问管理端口（推荐）|Block management from WAN (recommended)', d: true },
        { id: 'secTimeout', t: 'num', l: '空闲超时提示（分钟）|Idle timeout hint (min)', d: '5' },
        { id: 'secBrute', t: 'check', l: '启用暴力破解防护|Enable brute-force protection', d: true },
        { id: 'secFail', t: 'num', l: '失败次数阈值|Failure threshold', d: '3' },
        { id: 'secBan', t: 'text', l: '封禁时长|Ban duration', d: '1h' },
      ],
      note: '先确认已把新管理端口/来源加入允许列表，再执行本脚本，否则可能把自己锁在门外；建议先在 safe-mode 下执行。',
      gen: (g) => {
        const { v, c, n, rq, L, lines, warns, lineList, isCidr } = g;
        const ssh = n('secSshPort', 22), win = n('secWinPort', 8291);
        if (ssh < 1 || ssh > 65535 || win < 1 || win > 65535) { warns.push('# ⚠ ' + L('管理端口无效，已跳过', 'Invalid management port — skipped')); return { skip: true }; }
        const sources = lineList('secSources').filter(isCidr);
        if (lineList('secSources').length && !sources.length) warns.push('# ⚠ ' + L('来源网段无效，已按「任意」处理', 'Invalid sources — treated as any'));
        const addr = sources.length ? ' address=' + rq(sources.join(',')) : '';
        lines.push('/ip service set ssh port=' + ssh + addr);
        lines.push('/ip service set winbox port=' + win + addr);
        if (c('secNoWan')) {
          lines.push('/ip firewall filter add chain=input in-interface-list=WAN protocol=tcp dst-port=' + ssh + ',' + win + ' action=drop place-before=0 comment="#webui-sec no-wan-mgmt"');
        }
        if (c('secBrute')) {
          const thr = Math.max(2, n('secFail', 3)), ban = v('secBan') || '1h';
          lines.push('/ip firewall filter add chain=input protocol=tcp dst-port=' + ssh + ' connection-state=new action=add-src-to-address-list address-list=sec-attempt address-list-timeout=' + rq(ban) + ' comment="#webui-sec attempt"');
          lines.push('/ip firewall filter add chain=input protocol=tcp dst-port=' + ssh + ' src-address-list=sec-attempt action=add-src-to-address-list address-list=sec-block address-list-timeout=' + rq(ban) + ' comment="#webui-sec ban"');
          lines.push('/ip firewall filter add chain=input protocol=tcp dst-port=' + ssh + ' src-address-list=sec-block action=drop comment="#webui-sec blocked"');
          lines.push('# ' + L('注：以上为基于新连接频率的近似防护（' + thr + ' 次），ROS 无法直接统计 SSH 认证失败次数。', 'Note: approximate protection based on new connection rate (' + thr + '); ROS cannot count SSH auth failures directly.'));
        }
        lines.push('# ' + L('空闲超时（' + n('secTimeout', 5) + ' 分钟）：RouterOS 无原生 SSH 空闲断开参数，请用 /system user 会话策略或定期轮换凭据。', 'Idle timeout (' + n('secTimeout', 5) + ' min): ROS has no native SSH idle timeout; use user session policy or rotate credentials.'));
        lines.push('# ' + L('撤销：/ip service set ssh port=22 address="" ; /ip service set winbox port=8291 address="" ; 按 comment 删除 filter 规则。', 'Undo: reset service ports/address and remove filter rules by comment #webui-sec.'));
        return {};
      },
    },
    /* ---- 15. NTP 时间同步 ---- */
    {
      id: 'ntp', icon: 'i-clock', tag: 'webui-ntp',
      title: 'NTP 时间同步|NTP time sync', sub: '时间同步、时区、作为内网 NTP 服务器|Time sync, timezone, serve LAN clients',
      fields: [
        { id: 'ntpServers', t: 'area', l: 'NTP 服务器（一行一个）|NTP servers (one per line)', d: 'time.cloudflare.com\nntp.aliyun.com', rows: 3 },
        { id: 'ntpTz', t: 'sel', l: '时区|Timezone', d: 'Asia/Shanghai', o: [['Asia/Shanghai', 'Asia/Shanghai (UTC+8)'], ['Asia/Hong_Kong', 'Asia/Hong_Kong'], ['Asia/Tokyo', 'Asia/Tokyo'], ['UTC', 'UTC'], ['America/New_York', 'America/New_York'], ['Europe/London', 'Europe/London']] },
        { id: 'ntpServe', t: 'check', l: '本地时间作为服务器（内网设备同步 ROS）|Serve time to LAN', d: true },
      ],
      note: 'DoH / 证书校验依赖正确时间，建议把本模块与 DNS 模块一起下发。',
      gen: (g) => {
        const { v, c, rq, L, lines, warns, lineList } = g;
        const servers = lineList('ntpServers');
        if (!servers.length) { warns.push('# ⚠ ' + L('未填写 NTP 服务器，已跳过', 'No NTP server — skipped')); return { skip: true }; }
        lines.push('/system ntp client set enabled=yes server=' + rq(servers.join(',')));
        lines.push('/system clock set time-zone-name=' + rq(v('ntpTz') || 'Asia/Shanghai'));
        if (c('ntpServe')) lines.push('/system ntp server set enabled=yes broadcast=yes');
        lines.push('# ' + L('撤销：/system ntp client set enabled=no ; /system ntp server set enabled=no', 'Undo: /system ntp client set enabled=no ; /system ntp server set enabled=no'));
        return {};
      },
    },
    /* ---- 17. MAC 过滤（白名单/黑名单） ---- */
    {
      id: 'mac', icon: 'i-filter', tag: 'webui-mac',
      title: 'MAC 过滤（白名单/黑名单）|MAC filtering', sub: '按 MAC 控制上网：白名单仅列表内可上网，黑名单禁止列表内|Allowlist / blocklist by MAC',
      fields: [
        { id: 'macMode', t: 'sel', l: '模式|Mode', d: 'black', o: [['white', '白名单（仅列表内允许上网）|Allowlist'], ['black', '黑名单（列表内禁止上网）|Blocklist']] },
        { id: 'macList', t: 'area', l: 'MAC 列表（每行：MAC,备注）|MAC list (per line: MAC,note)', d: 'AA:BB:CC:DD:EE:FF,game-pc', rows: 4 },
        { id: 'macIface', t: 'text', l: '生效接口（内网桥/接口）|LAN interface', d: 'bridge-lan' },
      ],
      note: '白名单模式会先为列表内 MAC 生成 accept（place-before=0），再追加一条针对该接口的 drop，执行前请确认列表完整，否则会阻断全网。',
      gen: (g) => {
        const { v, c, rq, L, lines, warns, lineList } = g;
        const iface = v('macIface') || 'bridge-lan';
        const entries = lineList('macList').map((l) => l.split(',').map((x) => x.trim())).filter((a) => /^([0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}$/.test(a[0]));
        if (!entries.length) { warns.push('# ⚠ ' + L('没有合法 MAC，已跳过', 'No valid MAC — skipped')); return { skip: true }; }
        const white = v('macMode') === 'white';
        entries.forEach(([m, note], i) => {
          const cmt = '#webui-mac ' + (white ? 'allow' : 'block') + ' ' + (note || m);
          const base = '/ip firewall filter add chain=forward in-interface=' + rq(iface) + ' src-mac-address=' + rq(m) + ' action=' + (white ? 'accept' : 'drop');
          lines.push(base + (white ? ' place-before=0' : '') + ' comment=' + rq(cmt));
        });
        if (white) lines.push('/ip firewall filter add chain=forward in-interface=' + rq(iface) + ' action=drop comment="#webui-mac deny-rest"');
        lines.push('# ' + L('撤销：按 comment~"#webui-mac" 删除 filter 规则。', 'Undo: remove filter rules matching #webui-mac.'));
        return {};
      },
    },
    /* ---- 18. 简单 QoS 流量优先 ---- */
    {
      id: 'qos', icon: 'i-gauge', tag: 'webui-qos',
      title: '简单 QoS 流量优先|Simple QoS priority', sub: '游戏 / 视频 / VoIP / 自定义端口 打优先级，mangle + queue tree|Game / video / VoIP / custom ports with mangle + queue tree',
      fields: [
        { id: 'qosType', t: 'sel', l: '优先类型（选择后自动填端口）|Priority type', d: 'game', o: [['game', '游戏|Game'], ['video', '视频|Video'], ['voip', 'VoIP'], ['custom', '自定义端口|Custom']] },
        { id: 'qosProto', t: 'sel', l: '协议|Protocol', d: 'udp', o: [['udp', 'UDP'], ['tcp', 'TCP']] },
        { id: 'qosPorts', t: 'text', l: '端口范围（可手动修改）|Port range (editable)', d: '3478-3480,5000-6000,7000-9000' },
        { id: 'qosPrio', t: 'num', l: '优先级 1~8（越小越高）|Priority 1-8 (lower=higher)', d: '1' },
        { id: 'qosWan', t: 'text', l: '出口 WAN（queue tree parent）|Egress WAN (queue tree parent)', d: 'ether1' },
      ],
      note: 'queue tree 的 priority 只在同一 parent 内生效；上传优先请填 WAN 接口，下载优先需另建 parent= global-in（本模板不覆盖复杂场景）。',
      gen: (g) => {
        const { v, c, n, rq, L, lines, warns } = g;
        const ports = v('qosPorts'), prio = n('qosPrio', 1), wan = v('qosWan') || 'ether1';
        if (!ports) { warns.push('# ⚠ ' + L('未填写端口范围，已跳过', 'No port range — skipped')); return { skip: true }; }
        if (prio < 1 || prio > 8) { warns.push('# ⚠ ' + L('优先级应为 1~8，已按 1 处理', 'Priority must be 1-8 — using 1')); }
        const p = Math.min(8, Math.max(1, prio));
        const proto = v('qosProto') || 'udp', pm = 'qos-p' + p;
        lines.push('/ip firewall mangle add chain=prerouting protocol=' + proto + ' dst-port=' + rq(ports) + ' action=mark-packet new-packet-mark=' + pm + ' passthrough=no comment="#webui-qos mark"');
        lines.push('/queue tree add name=' + rq('qos-' + p) + ' parent=' + rq(wan) + ' packet-mark=' + pm + ' priority=' + p + ' queue=default comment="#webui-qos tree"');
        lines.push('# ' + L('撤销：按 comment~"#webui-qos" 删除 mangle / queue tree。', 'Undo: remove mangle/queue tree matching #webui-qos.'));
        return {};
      },
    },
    /* ---- 19. WireGuard 点对点组网 ---- */
    {
      id: 'wg', icon: 'i-conn', tag: 'webui-wg', apply: true,
      title: 'WireGuard 点对点组网|WireGuard site-to-site',
      sub: '一键建接口 / peer / 隧道地址 / 路由，打通两端内网|Interface, peer, tunnel address and routes in one go',
      fields: [
        { id: 'wgIf', t: 'text', l: '接口名|Interface name', d: 'wireguard1', ph: 'wireguard1' },
        { id: 'wgPort', t: 'num', l: '监听端口|Listen port', d: '13231' },
        { id: 'wgMtu', t: 'num', l: 'MTU', d: '1420' },
        { id: 'wgPriv', t: 'text', l: '本端私钥（留空=由 ROS 自动生成）|Local private key (blank = auto-generated)', d: '', ph: '' },
        { id: 'wgPub', t: 'text', l: '对端公钥|Peer public key', d: '', ph: 'Base64 公钥' },
        { id: 'wgTunnel', t: 'text', l: '本端隧道地址|Local tunnel address', d: '10.9.0.1/30', ph: '10.9.0.1/30' },
        { id: 'wgAllowed', t: 'area', l: '对端内网网段（一行一个）|Peer LAN subnets (one per line)', d: '192.168.2.0/24', rows: 3 },
        { id: 'wgEndpoint', t: 'text', l: '对端地址:端口（留空=被动模式）|Peer endpoint host:port (blank = passive)', d: '', ph: '1.2.3.4:13231' },
        { id: 'wgKeepalive', t: 'num', l: '持久保持秒数（0=关闭）|Persistent keepalive seconds (0 = off)', d: '25' },
        { id: 'wgFirewall', t: 'check', l: '防火墙放行监听端口（UDP）|Allow listen port on firewall (UDP)', d: true },
      ],
      note: '两端各生成一次，把对端公钥填进「对端公钥」、隧道地址用同段不同 IP（如 A=10.9.0.1/30、B=10.9.0.2/30）。私钥留空时 /interface/wireguard/add 会让 ROS 自动生成，用 /interface/wireguard/print 查看 public-key 给对端。本模板不配置 endpoint 指向的公网 IP 白名单。',
      secret: true,
      gen: (g) => {
        const { v, n, c, rq, L, lines, warns, lineList } = g;
        const TAG_WG = '#webui-wg';
        const ifName = v('wgIf') || 'wireguard1';
        const port = n('wgPort', 13231), mtu = n('wgMtu', 1420);
        const pub = String(v('wgPub') || '').trim();
        const tunnel = String(v('wgTunnel') || '').trim();
        const allowed = lineList('wgAllowed').filter(Boolean);
        if (!pub) { warns.push('# ⚠ ' + L('未填写对端公钥，已跳过', 'No peer public key — skipped')); return { skip: true }; }
        if (!tunnel) { warns.push('# ⚠ ' + L('未填写本端隧道地址，已跳过', 'No tunnel address — skipped')); return { skip: true }; }
        if (!allowed.length) { warns.push('# ⚠ ' + L('未填写对端内网网段，已跳过', 'No peer subnets — skipped')); return { skip: true }; }
        const ka = n('wgKeepalive', 25);
        /* 幂等清理：只删本模板打标记的资源 */
        lines.push('/interface/wireguard/remove [find comment~"' + TAG_WG + '"]');
        lines.push('/ip/address/remove [find comment~"' + TAG_WG + '"]');
        lines.push('/ip/route/remove [find comment~"' + TAG_WG + '"]');
        lines.push('/ip/firewall/filter/remove [find comment~"' + TAG_WG + '"]');
        let add = '/interface/wireguard/add name=' + rq(ifName) + ' listen-port=' + port + ' mtu=' + mtu + ' comment="' + TAG_WG + ' if"';
        if (String(v('wgPriv') || '').trim()) add += ' private-key=' + rq(v('wgPriv').trim());
        lines.push(add);
        lines.push('/ip/address/add address=' + rq(tunnel) + ' interface=' + rq(ifName) + ' comment="' + TAG_WG + ' tunnel"');
        let peer = '/interface/wireguard/peers/add interface=' + rq(ifName) + ' public-key=' + rq(pub) + ' allowed-address=' + rq(allowed.join(','));
        if (String(v('wgEndpoint') || '').trim()) peer += ' endpoint-address=' + rq(v('wgEndpoint').trim());
        if (ka > 0) peer += ' persistent-keepalive=' + ka + 's';
        peer += ' comment="' + TAG_WG + ' peer"';
        lines.push(peer);
        allowed.forEach((sub) => lines.push('/ip/route/add dst-address=' + rq(sub) + ' gateway=' + rq(ifName) + ' comment="' + TAG_WG + ' route"'));
        if (c('wgFirewall')) lines.push('/ip/firewall/filter/add chain=input protocol=udp dst-port=' + port + ' action=accept comment="' + TAG_WG + ' input" place-before=0');
        lines.push('# ' + L('撤销：按 comment~"#webui-wg" 删除 interface / address / route / filter。', 'Undo: remove interface / address / route / filter matching #webui-wg.'));
        return { secret: !!String(v('wgPriv') || '').trim() };
      },
    },
  ];
  /* 一键安全基线：把「关闭 WAN 管理 + DNS 防护 + NTP」合并生成，适合一键加固 */
  const EXTRA_BASELINE = {
    id: 'baseline', icon: 'i-shield', tag: 'webui-baseline',
    title: '一键安全基线|One-click security baseline',
    sub: '合并下发：关闭 WAN 管理 + DNS 防泄漏/劫持 + NTP 时间同步|WAN mgmt off + DNS guard + NTP in one script',
    fields: [],
    note: '按现有模块参数合并生成；会先执行 NTP 保证时间正确。执行前请确认管理端口未暴露在 WAN，否则可能断连。',
    gen: (g) => {
      const { v, L, lines, warns } = g;
      /* 基线默认强制启用相关模块，并给空的上游填安全默认值，保证「一键」即可用 */
      const force = (id) => { const el = $(id); if (el) el.checked = true; };
      const def = (id, value) => { const el = $(id); if (el && !String(el.value || '').trim()) el.value = value; };
      force('dnsNoLeak'); force('secNoWan');
      def('ntpServers', 'time.cloudflare.com\nntp.aliyun.com');
      def('dnsServers', '223.5.5.5\n119.29.29.29');
      const byId = (id) => EXTRA_MODULES.find((m) => m.id === id);
      /* NTP 先下发，保证 DNS/证书校验时间正确 */
      const ntp = byId('ntp');
      const dns = byId('dns');
      const sec = byId('sec');
      if (ntp) { lines.push('# ---- NTP ----'); ntp.gen(g); }
      if (dns) { lines.push('# ---- DNS guard ----'); dns.gen(g); }
      if (sec) { lines.push('# ---- WAN management lock ----'); sec.gen(g); }
      lines.push('# ' + L('基线完成。如需撤销，请按各模块注释 #webui-ntp / #webui-dns / #webui-sec 分别清理。', 'Baseline applied. Undo per module via #webui-ntp / #webui-dns / #webui-sec comments.'));
      return {};
    },
  };
  const ALL_EXTRA = [TGW_MODULE, SUBEG_MODULE, EXTRA_BASELINE].concat(EXTRA_MODULES);
  /* 模板分类与色标：与左侧图标同色系，便于在网格中区分用途 */
  const ADV_META = {
    tgw: { tone: 'blue', cat: '出口 · fake-ip|Egress · fake-ip' },
    subeg: { tone: 'blue', cat: '出口 · 子网分流|Egress · subnet steering' },
    baseline: { tone: 'green', cat: '安全 · 基线|Security · baseline' },
    ddns: { tone: 'violet', cat: 'DNS · 域名|DNS · domains' },
    acl: { tone: 'red', cat: '安全 · 访问控制|Security · access control' },
    bp: { tone: 'slate', cat: '组网 · 旁路|Routing · bypass' },
    dns: { tone: 'violet', cat: 'DNS · 解析|DNS · resolver' },
    bh: { tone: 'amber', cat: '管控 · 行为|Control · behavior' },
    pcc: { tone: 'blue', cat: '出口 · 多线|Egress · multi-WAN' },
    wifi: { tone: 'teal', cat: '无线 · SSID|Wireless · SSID' },
    sec: { tone: 'green', cat: '安全 · 加固|Security · hardening' },
    ntp: { tone: 'slate', cat: '系统 · 时间|System · time' },
    mac: { tone: 'red', cat: '安全 · MAC|Security · MAC' },
    qos: { tone: 'amber', cat: '优化 · QoS|Optimize · QoS' },
    wg: { tone: 'blue', cat: '组网 · VPN|Networking · VPN' },
  };
  const extraCardsHtml = (list) => (list || ALL_EXTRA).map((m) => {
    const meta = ADV_META[m.id] || { tone: 'blue', cat: '进阶模板|Advanced' };
    const fld = (f) => {
      const sh = f.show ? ` data-sh-id="${f.show.id}" data-sh-in="${f.show.in.join(',')}"` : '';
      const label = `<label>${esc(TL(f.l))}</label>`;
      if (f.t === 'check') {
        return `<div class="qs-field ex-field ex-check"${sh}>${label}<label class="qs-check ex-checkbox"><input type="checkbox" id="${f.id}"${f.d ? ' checked' : ''}><span>${esc(L('启用', 'On'))}</span></label></div>`;
      }
      let ctl;
      if (f.t === 'sel') ctl = `<select id="${f.id}">${f.o.map(([v2, l2]) => `<option value="${esc(v2)}"${v2 === f.d ? ' selected' : ''}>${esc(TL(l2))}</option>`).join('')}</select>`;
      else if (f.t === 'area') ctl = `<textarea class="qs-adv-textarea" id="${f.id}" rows="${f.rows || 3}" spellcheck="false" placeholder="${esc(f.ph || '')}">${esc(f.d || '')}</textarea>`;
      else ctl = `<input type="${f.t === 'pass' ? 'password' : 'text'}" id="${f.id}" value="${esc(f.d || '')}" placeholder="${esc(f.ph || '')}"${f.t === 'num' ? ' inputmode="numeric"' : ''}>`;
      return `<div class="qs-field ex-field${f.t === 'area' ? ' ex-wide' : ''}"${sh}>${label}${ctl}</div>`;
    };
    return `<article class="qs-adv-item ex-tool" id="${m.id}Tool" data-tone="${meta.tone}">
      <button class="qs-adv-toggle" id="${m.id}Toggle" type="button" aria-expanded="false" aria-controls="${m.id}Body">
        <span class="qs-adv-ico"><svg class="i" aria-hidden="true"><use href="#${m.icon}"/></svg></span>
        <span class="qs-adv-title"><span class="qs-adv-kicker">${esc(TL(meta.cat))}</span><b>${esc(TL(m.title))}</b><small>${esc(TL(m.sub))}</small></span>
        <span class="qs-adv-chev" aria-hidden="true"><svg class="i"><use href="#i-chevron"/></svg></span>
      </button>
      <div class="qs-adv-panel" id="${m.id}Body" hidden>
        <div class="qs-adv-note" style="margin-top:2px">${esc(TL(m.note))}</div>
        <div class="qs-adv-inline qs-adv-inline-2">${m.fields.map(fld).join('')}</div>
        <div class="ex-common">
          <label class="qs-check"><input type="checkbox" id="${m.id}Backup" checked><span>${esc(L('下发前备份（脚本头部生成 /system backup save）', 'Backup before apply (prepend /system backup save)'))}</span></label>
          <label class="qs-check"><input type="checkbox" id="${m.id}Rollback" checked><span>${esc(L('30 秒回滚提示（附 safe-mode 操作说明）', '30s rollback hint (safe-mode instructions)'))}</span></label>
        </div>
        <div class="qs-adv-actions">
          <button class="btn primary" id="${m.id}Gen" type="button">${esc(L('生成脚本', 'Generate script'))}</button>
          <span class="qs-adv-spacer"></span>
          <button class="btn" id="${m.id}Apply" type="button" disabled>${esc(L('一键应用', 'Apply now'))}</button>
          <button class="btn" id="${m.id}Copy" type="button" disabled>${esc(L('复制', 'Copy'))}</button>
          <button class="btn" id="${m.id}Dl" type="button" disabled>${esc(L('下载 .rsc', 'Download .rsc'))}</button>
        </div>
        <div class="qs-out" id="${m.id}OutWrap" hidden>
          <div class="qs-out-head"><span>${esc(L('RouterOS 脚本（预览，手动执行）', 'RouterOS script (preview, run manually)'))}</span><span class="badge info">7.x</span></div>
          <pre class="qs-code qs-adv-out" id="${m.id}Out"></pre>
        </div>
      </div>
    </article>`;
  }).join('');
  async function copyAdv(text, btn) {
    try { await navigator.clipboard.writeText(text); }
    catch (e) {
      const ta = document.createElement('textarea');
      ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      try { document.execCommand('copy'); } catch (x) { /* ignore */ }
      ta.remove();
    }
    if (btn) {
      const old = btn.textContent;
      btn.textContent = L('已复制', 'Copied');
      setTimeout(() => { btn.textContent = old; }, 1200);
    }
  }
  function downloadAdv(name, text) {
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    const href = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = href; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(href), 1500);
  }
  function advHeader(title) {
    return [
      `# ROS Center · ${title}`,
      `# ${L('生成时间', 'Generated')}: ${new Date().toLocaleString()}`,
      `# ${L('脚本由 WebUI 生成，需在 RouterOS 终端手动执行；执行前请先备份配置。', 'Generated by the WebUI — run it manually in the RouterOS terminal after taking a backup.')}`,
      '',
    ].join('\n');
  }
  function advOutput(outId, text, ok) {
    const pre = $(outId);
    const wrap = $(outId + 'Wrap');
    if (pre) { pre.hidden = !ok; pre.textContent = text; }
    if (wrap) wrap.hidden = !ok;
  }
  /* ---------- 进阶设置：四个工作室专用模板（客户端生成 RouterOS 脚本，不直接写路由器） ---------- */
  function bindAdvancedTools() {
    /* 展开卡片占满整行（grid-column:1/-1）时，右列卡片若留在原位会在网格里留下空洞、
       同行左卡被挤到下一行。这里在每次折叠状态变化后用 CSS order 调整显示顺序：
       展开项挪到它原本所在行的行首（同行左卡顺延），关闭时全部恢复原始顺序。
       用 order 而非 appendChild 移动 DOM——不改变节点位置，按钮不会失焦、页面不会往上弹。 */
    const advStack = document.querySelector('.pg-quickset .qs-adv-stack');
    let advOrder = [];
    if (advStack) {
      advOrder = Array.prototype.slice.call(advStack.querySelectorAll('.qs-adv-item'));
      advOrder.forEach((el, i) => { el.dataset.qsOrder = String(i); });
    }
    const arrangeAdv = () => {
      if (!advStack || !advOrder.length) return;
      const openSet = advOrder.filter((el) => {
        const b = el.querySelector('.qs-adv-toggle');
        return b && b.getAttribute('aria-expanded') === 'true';
      });
      let result;
      if (!openSet.length) {
        result = advOrder;
      } else {
        const opened = {};
        result = [];
        openSet.forEach((el) => { opened[el.dataset.qsOrder] = true; });
        advOrder.forEach((el, i) => {
          if (opened[String(i)]) {
            if (result.indexOf(el) < 0) {
              const rowHead = i % 2 === 0 ? i : i - 1;
              result.splice(Math.min(rowHead, result.length), 0, el);
            }
          } else result.push(el);
        });
      }
      result.forEach((el, i) => { el.style.order = String(i); });
    };
    window.__qsArrangeAdv = arrangeAdv;
    /* 一键应用：只下发真正的 ROS 命令（以 / 开头），剔除所有 # 说明、
       备份提示、safe-mode 回滚提示——那些是给人看的，ROS 脚本里多余。
       一次性交给 RouterOS 原生脚本执行，支持 [find] / :if 等语法。 */
    const applyScript = async (cmdLines, btn) => {
      const script = (cmdLines || []).filter((l) => /^\s*\//.test(String(l))).join('\n');
      if (!script) { toast(L('没有可下发的命令', 'No commands to apply'), 'err'); return; }
      const danger = L('此操作会立即修改所选路由器的网络、防火墙、NAT 与 DNS 等配置，可能导致当前连接中断。',
        'This immediately changes network, firewall, NAT and DNS on the selected router and may drop the connection.');
      const target = (state.devices || []).find((x) => x.id === state.deviceId);
      const devName = target ? target.name : L('当前设备', 'current device');
      const containerTip = /\/container\/add/.test(script)
        ? `<br><b style="color:var(--v2-amber, #d99b2b)">${esc(L('⚠ 本脚本含容器创建：请先在 ROS 上手工执行 /system/device-mode/update container=yes，重启后 30 秒内物理确认；否则容器命令会被拒绝。', '⚠ This script creates a container: first run /system/device-mode/update container=yes on the router, reboot and physically confirm within 30s — otherwise container commands will be rejected.'))}</b>`
        : '';
      confirmModal(L('确认一键应用', 'Confirm one-click apply'),
        `<b>${esc(danger)}</b>${containerTip}<br><span class="form-hint">${esc(L('目标设备：', 'Target: ') + devName + ' · ' + L('请先自行导出配置备份；脚本由 RouterOS 原生执行，取消请去掉待下发命令。', 'Export a config backup first; commands run natively on RouterOS.'))}</span>`,
        true, async () => {
          if (btn) { btn.disabled = true; btn.textContent = L('执行中…', 'Applying…'); }
          try {
            const r = await api('/api/quicksetup/apply-script', {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ script, device: state.deviceId || '' }),
            });
            toast(r.ok ? (r.demo ? L('仅生成脚本，未写入', 'Script generated, nothing written') : L(`已下发 ${r.executed || 0} 条命令`, `Applied ${r.executed || 0} commands`))
              : L('下发失败', 'Apply failed'), r.ok ? 'ok' : 'err');
            if (!r.ok && r.error) toast(String(r.error), 'err');
          } catch (e) { toast(e.message || L('下发失败', 'Apply failed'), 'err'); }
          if (btn) { btn.disabled = false; btn.textContent = L('一键应用', 'Apply now'); }
        });
    };
    const finish = (outId, copyId, dlId, title, lines, warns, secret, filename) => {
      const warnings = (warns || []).filter(Boolean);
      const cmds = (lines || []).filter(Boolean);
      if (!cmds.some((l) => l.startsWith('/'))) {
        advOutput(outId, (warnings.length ? warnings.join('\n') + '\n' : '') + '# ⚠ ' + L('没有可生成的命令，请检查输入。', 'No commands generated — check your input.'), true);
        const c = $(copyId), d = $(dlId), a = $(dlId.replace(/Dl$/, 'Apply'));
        if (c) c.disabled = true;
        if (d) d.disabled = true;
        if (a) a.disabled = true;
        return;
      }
      const text = advHeader(title) + (warnings.length ? warnings.join('\n') + '\n\n' : '') + cmds.join('\n') + '\n';
      advOutput(outId, text, true);
      const applyId = dlId.replace(/Dl$/, 'Apply');
      const apply = $(applyId);
      if (apply) {
        apply.disabled = false;
        apply.onclick = () => applyScript(cmds, apply);
      }
      const copy = $(copyId), dl = $(dlId);
      if (copy) { copy.disabled = false; copy.onclick = () => copyAdv(text, copy); }
      if (dl) {
        dl.disabled = false;
        dl.onclick = () => {
          downloadAdv(filename, text);
          toast(secret ? L('脚本含敏感信息，请妥善保管', 'Script contains sensitive data — keep it safe') : L('脚本已下载', 'Script downloaded'), 'ok');
        };
      }
    };
    const mark = (s) => 'rc_' + String(s || '').replace(/[^A-Za-z0-9_]/g, '_').slice(0, 24);
    const isCidr = (s) => {
      const m = String(s).match(/^(\d{1,3}\.){3}\d{1,3}\/(\d{1,2})$/);
      return !!m && m[1].split('.').every((n) => Number(n) <= 255) && Number(m[2]) <= 32;
    };
    const renumber = (box) => {
      if (box) box.querySelectorAll('.qs-chain-idx').forEach((r, i) => { r.textContent = i + 1; });
    };
    /* 规则行统一带 .qs-rule-row 外壳：生成、克隆、删除、计数都依赖这个外壳 */
    const rowWrap = (html) => /^\s*<div[^>]*class="[^"]*qs-rule-row/.test(html)
      ? html : '<div class="qs-rule-row">' + html + '</div>';
    const setDelHidden = (d, hide) => {
      if (!d) return;
      d.hidden = hide;
      if (hide) d.setAttribute('hidden', '');
      else d.removeAttribute('hidden');
    };
    const bindTable = (boxId, addId, genBtnId, rowHtml, onGen) => {
      const box = $(boxId), add = $(addId), gen = $(genBtnId);
      if (!box) return;
      const syncDel = () => {
        const rows = box.querySelectorAll('.qs-rule-row');
        rows.forEach((r) => {
          setDelHidden(r.querySelector('.qs-rule-del'), rows.length <= 1);
        });
      };
      if (!box.querySelector('.qs-rule-row')) PageRuntime.append(box, rowWrap(rowHtml));
      syncDel();
      if (add) add.onclick = () => {
        const first = box.querySelector('.qs-rule-row');
        if (!first) return;
        const clone = first.cloneNode(true);
        clone.querySelectorAll('input').forEach((el) => {
          if (el.type === 'checkbox') el.checked = false;
          else el.value = el.defaultValue || '';
        });
        clone.querySelectorAll('select').forEach((el) => { el.selectedIndex = 0; });
        box.appendChild(clone);
        renumber(box); syncDel();
      };
      box.onclick = (e) => {
        const del = e.target.closest('.qs-rule-del');
        if (!del) return;
        const row = del.closest('.qs-rule-row');
        if (!row) return;
        const rows = box.querySelectorAll('.qs-rule-row');
        if (rows.length <= 1) return;            // 最后一行不允许删除，避免出现“点了没反应”的 X
        row.remove();
        renumber(box); syncDel();
      };
      if (gen) gen.onclick = onGen;
    };

    /* ---- 1. 多 WAN 负载均衡 + 策略路由分流（mark-routing + netwatch，非 ECMP） ---- */
    const mwanRowHtml = `
      <div class="qs-rule-top">
        <span class="qs-chain-idx">1</span>
        <div class="qs-cell"><label>${esc(L('名称', 'Name'))}</label><input class="r-name" type="text" value="" placeholder="wan1"></div>
        <div class="qs-cell"><label>${esc(L('目标网段 / SSID / 接口', 'Subnet / SSID / iface'))}</label><input class="r-target" type="text" value="" placeholder="192.168.10.0/24"></div>
        <div class="qs-cell"><label>${esc(L('出口类型', 'Exit type'))}</label><select class="r-type"><option value="wan">${esc(L('物理 WAN', 'Physical WAN'))}</option><option value="socks">${esc(L('已有 SOCKS 标记', 'Existing SOCKS mark'))}</option></select></div>
        <div class="qs-cell"><label>${esc(L('网关 / 链式标记', 'Gateway / chain mark'))}</label><input class="r-exit" type="text" value="" placeholder="192.0.2.1 或 socks1"></div>
        <button class="qs-rule-del" type="button" aria-label="${esc(L('删除', 'Remove'))}">×</button>
      </div>
      <label class="qs-check"><input class="r-backup" type="checkbox"><span>${esc(L('备用链路（主链路断开时接管）', 'Backup link (takes over when primary is down)'))}</span></label>`;
    const genMwan = () => {
      const rows = Array.from(document.querySelectorAll('#mwanRows .qs-rule-row'));
      const lines = [], warns = [], wanRules = [];
      const mode = (document.querySelector('input[name="mwanMode"]:checked') || {}).value || 'fixed';
      const probe = (val('mwanProbe') || '223.5.5.5').trim();
      const interval = (val('mwanInterval') || '10s').trim();
      const fail = num('mwanFail', 3);
      const used = new Set();
      rows.forEach((r, i) => {
        const name = (r.querySelector('.r-name').value || '').trim() || ('wan' + (i + 1));
        const target = (r.querySelector('.r-target').value || '').trim();
        const type = r.querySelector('.r-type').value;
        const exit = (r.querySelector('.r-exit').value || '').trim();
        const backup = !!r.querySelector('.r-backup').checked;
        const key = mark(name);
        if (used.has(key)) warns.push('# ⚠ ' + L('名称重复：', 'Duplicate name: ') + name);
        used.add(key);
        if (!target) { warns.push('# ⚠ ' + L('第', 'Rule') + ' ' + (i + 1) + ' ' + L('缺少目标，已跳过', 'has no target — skipped')); return; }
        if (!exit) { warns.push('# ⚠ ' + L('第', 'Rule') + ' ' + (i + 1) + ' ' + L('缺少出口，已跳过', 'has no exit — skipped')); return; }
        const match = isCidr(target) ? 'src-address=' + rq(target) : 'in-interface=' + rq(target);
        if (type === 'wan') {
          if (!isIpv4(exit)) { warns.push('# ⚠ ' + L('第', 'Rule') + ' ' + (i + 1) + ' ' + L('网关不是合法 IPv4，已跳过', 'gateway is not a valid IPv4 — skipped')); return; }
          lines.push('/routing table add name=' + rq(key) + ' fib comment="ros-center mwan ' + name + '"');
          lines.push('/ip route add dst-address=0.0.0.0/0 gateway=' + rq(exit) + ' routing-table=' + rq(key) + (backup ? ' distance=5 disabled=yes' : '') + ' comment=' + key + '_' + (backup ? 'backup' : 'primary'));
          lines.push('/ip firewall mangle add chain=prerouting ' + match + ' action=mark-routing new-routing-mark=' + rq(key) + ' passthrough=yes comment="ros-center ' + name + '"');
          wanRules.push({ key, backup, name });
        } else {
          const mk = mark(exit);
          lines.push('/ip firewall mangle add chain=prerouting ' + match + ' action=mark-routing new-routing-mark=' + rq(mk) + ' passthrough=yes comment="ros-center ' + name + ' -> socks ' + exit + '"');
          lines.push('/ip firewall nat add chain=srcnat ' + match + ' action=socksify socksify-name=' + rq(exit) + ' comment="ros-center ' + name + ' -> socks ' + exit + '"');
        }
      });
      if (mode === 'backup') {
        const primaries = wanRules.filter((x) => !x.backup);
        const backups = wanRules.filter((x) => x.backup);
        lines.push('# ' + L('链路备份：route mark + netwatch 联动；达到失败阈值后启用备用路由，恢复自动切回。不使用 ECMP。', 'Failover: route mark + netwatch; switch after N failed probes and switch back on recovery. No ECMP.'));
        primaries.forEach((p, i) => {
          const b = backups[i] || backups[0];
          if (!b || b.key === p.key) return;
          const d = ':global rc_f_' + p.key + ';:set rc_f_' + p.key + ' ($rc_f_' + p.key + '+1);:if ($rc_f_' + p.key + ' >= ' + fail + ') do={/ip/route/set [find comment=' + p.key + '_primary] disabled=yes;/ip/route/set [find comment=' + b.key + '_backup] disabled=no}';
          const u = ':global rc_f_' + p.key + ';:set rc_f_' + p.key + ' 0;/ip/route/set [find comment=' + p.key + '_primary] disabled=no;/ip/route/set [find comment=' + b.key + '_backup] disabled=yes';
          lines.push('/tool netwatch add host=' + rq(probe) + ' interval=' + rq(interval) + ' timeout=1s down-script=' + rq(d) + ' up-script=' + rq(u) + ' comment="ros-center failover ' + p.name + '"');
        });
        if (!primaries.length || !backups.length) warns.push('# ⚠ ' + L('链路备份需要至少一条主链路和一条备用链路（均需物理 WAN 出口）。', 'Failover needs at least one primary and one backup physical-WAN rule.'));
      } else {
        lines.push('# ' + L('固定分组分流：按 mark-routing 指定出口，同会话不跳 IP（不使用 ECMP）。', 'Fixed groups: steer by mark-routing; no IP flip within a session (no ECMP).'));
      }
      finish('mwanOut', 'mwanCopy', 'mwanDl', L('多 WAN 负载均衡 + 策略路由分流', 'Multi-WAN policy routing'), lines, warns, false, 'ros-center-mwan-policy.rsc');
    };
    bindTable('mwanRows', 'mwanAdd', 'mwanGen', mwanRowHtml, genMwan);

    /* ---- 2. VLAN + SSID 隔离（独立网段 + 禁止互访 + 出口标记） ---- */
    const vlanRowHtml = `
      <div class="qs-rule-top">
        <span class="qs-chain-idx">1</span>
        <div class="qs-cell qs-cell-sm"><label>VLAN ID</label><input class="v-id" type="text" value="100" inputmode="numeric"></div>
        <div class="qs-cell"><label>${esc(L('网段', 'Subnet'))}</label><input class="v-sub" type="text" value="" placeholder="192.168.100.0/24"></div>
        <div class="qs-cell"><label>${esc(L('网关', 'Gateway'))}</label><input class="v-gw" type="text" value="" placeholder="192.168.100.1"></div>
        <button class="qs-rule-del" type="button" aria-label="${esc(L('删除', 'Remove'))}">×</button>
      </div>
      <div class="qs-rule-sub">
        <div class="qs-cell"><label>${esc(L('SSID（可留空）', 'SSID (optional)'))}</label><input class="v-ssid" type="text" value="" placeholder="Studio-A"></div>
        <div class="qs-cell"><label>${esc(L('DHCP 起止', 'DHCP range'))}</label><input class="v-pool" type="text" value="" placeholder="192.168.100.10-192.168.100.200"></div>
        <div class="qs-cell"><label>${esc(L('出口标记（socks）', 'Exit mark (socks)'))}</label><input class="v-mark" type="text" value="" placeholder="socks1"></div>
        <label class="qs-check"><input class="v-thin" type="checkbox"><span>${esc(L('瘦 AP（只建 VLAN）', 'Thin AP (VLAN only)'))}</span></label>
      </div>`;
    const genVlan = () => {
      const rows = Array.from(document.querySelectorAll('#vlanRows .qs-rule-row'));
      const lines = [], warns = [], nets = [];
      const trunk = (val('vlanTrunk') || 'ether2').trim();
      const isolate = checked('vlanIsolate'), mgmt = checked('vlanMgmt');
      const mgmtIp = (val('vlanMgmtIp') || '').trim();
      const dns = (val('vlanDns') || '223.5.5.5').trim();
      rows.forEach((r, i) => {
        const id = (r.querySelector('.v-id').value || '').trim();
        const sub = (r.querySelector('.v-sub').value || '').trim();
        const gw = (r.querySelector('.v-gw').value || '').trim();
        const ssid = (r.querySelector('.v-ssid').value || '').trim();
        const pool = (r.querySelector('.v-pool').value || '').trim();
        const m = (r.querySelector('.v-mark').value || '').trim();
        const thin = !!r.querySelector('.v-thin').checked;
        if (!/^\d+$/.test(id) || Number(id) < 1 || Number(id) > 4094) { warns.push('# ⚠ ' + L('第', 'VLAN') + ' ' + (i + 1) + ' ' + L('VLAN ID 无效，已跳过', 'has an invalid VLAN ID — skipped')); return; }
        if (!isCidr(sub)) { warns.push('# ⚠ ' + L('第', 'VLAN') + ' ' + (i + 1) + ' ' + L('网段无效，已跳过', 'has an invalid subnet — skipped')); return; }
        if (!isIpv4(gw)) { warns.push('# ⚠ ' + L('第', 'VLAN') + ' ' + (i + 1) + ' ' + L('网关无效，已跳过', 'has an invalid gateway — skipped')); return; }
        const name = 'vlan' + id;
        nets.push(sub);
        lines.push('/interface vlan add name=' + rq(name) + ' vlan-id=' + Number(id) + ' interface=' + rq(trunk) + ' comment="ros-center ' + name + '"');
        lines.push('/ip address add address=' + rq(gw + '/' + sub.split('/')[1]) + ' interface=' + rq(name) + ' comment="ros-center ' + name + '"');
        if (pool) {
          lines.push('/ip pool add name=pool-' + name + ' ranges=' + rq(pool) + ' comment="ros-center ' + name + '"');
          lines.push('/ip dhcp-server add name=dhcp-' + name + ' interface=' + rq(name) + ' address-pool=pool-' + name);
          lines.push('/ip dhcp-server network add address=' + rq(sub) + ' gateway=' + rq(gw) + ' dns-server=' + rq(dns));
        }
        if (ssid && !thin) {
          lines.push('# ' + L('ROS 自带无线：把 SSID 桥接到该 VLAN；瘦 AP 请在 AP 侧把 SSID 打上相同 VLAN ID', 'ROS wireless: bridge the SSID to this VLAN; for thin AP, tag the SSID with the same VLAN ID on the AP'));
          lines.push('/interface wireless add name=wlan-' + name + ' ssid=' + rq(ssid) + ' mode=ap-bridge master-interface=' + rq('wlan1') + ' comment="ros-center ' + name + '"');
        }
        if (m) {
          const mk = mark(m);
          lines.push('/ip firewall mangle add chain=prerouting src-address=' + rq(sub) + ' action=mark-routing new-routing-mark=' + rq(mk) + ' passthrough=yes comment="ros-center ' + name + ' -> ' + m + '"');
          lines.push('/ip firewall nat add chain=srcnat src-address=' + rq(sub) + ' action=socksify socksify-name=' + rq(m) + ' comment="ros-center ' + name + ' -> socks ' + m + '"');
        }
      });
      if (isolate) {
        lines.push('# ' + L('禁止 VLAN 间互通：forward 链丢弃跨网段流量', 'Block inter-VLAN traffic on the forward chain'));
        nets.forEach((a, i) => nets.forEach((b, j) => {
          if (i >= j) return;
          lines.push('/ip firewall filter add chain=forward src-address=' + rq(a) + ' dst-address=' + rq(b) + ' action=drop comment="ros-center vlan-isolate"');
          lines.push('/ip firewall filter add chain=forward src-address=' + rq(b) + ' dst-address=' + rq(a) + ' action=drop comment="ros-center vlan-isolate"');
        }));
        if (mgmt && mgmtIp) {
          nets.forEach((n) => lines.push('/ip firewall filter add chain=forward src-address=' + rq(n) + ' dst-address=' + rq(mgmtIp) + ' action=accept place-before=0 comment="ros-center vlan-mgmt"'));
        } else if (mgmt) {
          warns.push('# ⚠ ' + L('勾选了允许访问路由器管理口但未填写管理口 IP，已跳过放行规则。', 'Management access checked but no management IP given — skipped.'));
        }
      }
      if (!nets.length) warns.push('# ⚠ ' + L('没有生成任何 VLAN，请检查输入。', 'No VLAN generated — check your input.'));
      finish('vlanOut', 'vlanCopy', 'vlanDl', L('VLAN + SSID 隔离', 'VLAN + SSID isolation'), lines, warns, false, 'ros-center-vlan-isolation.rsc');
    };
    bindTable('vlanRows', 'vlanAdd', 'vlanGen', vlanRowHtml, genVlan);

    /* ---- 3. 源 NAT 伪装精细化控制 ---- */
    const snatRowHtml = `
      <div class="qs-rule-top">
        <span class="qs-chain-idx">1</span>
        <div class="qs-cell"><label>${esc(L('内网网段 / 标记', 'Subnet / mark'))}</label><input class="s-sub" type="text" value="" placeholder="192.168.88.0/24"></div>
        <div class="qs-cell"><label>${esc(L('指定公网 IP', 'Public IP'))}</label><input class="s-pub" type="text" value="" placeholder="203.0.113.10"></div>
        <div class="qs-cell qs-cell-sm"><label>TCP MSS</label><input class="s-mss" type="text" value="" placeholder="1352"></div>
        <button class="qs-rule-del" type="button" aria-label="${esc(L('删除', 'Remove'))}">×</button>
      </div>
      <label class="qs-check"><input class="s-udp" type="checkbox"><span>${esc(L('强制 UDP 会话保持', 'Force UDP session persistence'))}</span></label>`;
    const genSnat = () => {
      const rows = Array.from(document.querySelectorAll('#snatRows .qs-rule-row'));
      const lines = [], warns = [];
      const noRandom = checked('snatNoRandom'), mssFix = checked('snatMssFix');
      const mssGlobal = num('snatMss', 1352);
      let udpAny = false;
      rows.forEach((r, i) => {
        const sub = (r.querySelector('.s-sub').value || '').trim();
        const pub = (r.querySelector('.s-pub').value || '').trim();
        const mss = (r.querySelector('.s-mss').value || '').trim();
        const udp = !!r.querySelector('.s-udp').checked;
        if (!isCidr(sub) || !isIpv4(pub)) { warns.push('# ⚠ ' + L('第', 'Rule') + ' ' + (i + 1) + ' ' + L('网段或公网 IP 无效，已跳过', 'has an invalid subnet or public IP — skipped')); return; }
        lines.push('/ip firewall nat add chain=srcnat src-address=' + rq(sub) + ' action=src-nat to-addresses=' + rq(pub) + ' comment="ros-center snat ' + sub + '"');
        if (mss && /^\d+$/.test(mss) && Number(mss) > 0 && Number(mss) < 1500) {
          lines.push('/ip firewall mangle add chain=forward protocol=tcp tcp-flags=syn src-address=' + rq(sub) + ' action=change-mss new-mss=' + Number(mss) + ' comment="ros-center mss ' + sub + '"');
        } else if (mss) {
          warns.push('# ⚠ ' + L('第', 'Rule') + ' ' + (i + 1) + ' ' + L('TCP MSS 无效，已跳过', 'has an invalid TCP MSS — skipped'));
        }
        if (udp) {
          udpAny = true;
          lines.push('/ip firewall filter add chain=forward protocol=udp src-address=' + rq(sub) + ' action=accept comment="ros-center udp ' + sub + '"');
        }
      });
      if (noRandom) lines.push('# ' + L('禁用端口随机化：使用 src-nat 保留源端口，不使用 masquerade', 'Disable port randomization: src-nat preserves the source port, unlike masquerade'));
      if (mssFix) lines.push('/ip firewall mangle add chain=forward protocol=tcp tcp-flags=syn action=change-mss new-mss=' + mssGlobal + ' comment="ros-center mss-fix"');
      if (udpAny) lines.push('/ip/firewall/connection/tracking set udp-timeout=5m');
      warns.push('# ' + L('MSS 修复对游戏 / UDP 手游丢包有效；src-nat 需公网 IP 已路由到该 WAN。', 'MSS fix helps game/UDP packet loss; src-nat requires the public IP to be routed to this WAN.'));
      finish('snatOut', 'snatCopy', 'snatDl', L('源 NAT 伪装精细化控制', 'Fine-grained source NAT control'), lines, warns, false, 'ros-center-snat-control.rsc');
    };
    bindTable('snatRows', 'snatAdd', 'snatGen', snatRowHtml, genSnat);

    /* ---- 4. PPPoE 自动重拨 + 定时换 IP ---- */
    const genRedial = () => {
      const lines = [], warns = [];
      const iface = (val('redialIface') || 'pppoe-out1').trim();
      const cycle = (document.querySelector('input[name="redialCycle"]:checked') || {}).value || '4h';
      const interval = cycle === 'custom' ? (val('redialCustom') || '6h').trim() : cycle;
      const cool = num('redialCool', 30);
      const retry = num('redialRetry', 3);
      const probe = (val('redialProbe') || '223.5.5.5').trim();
      const probeInterval = (val('redialProbeInterval') || '30s').trim();
      const webhook = (val('redialWebhook') || '').trim();
      const marks = lineList('redialMarks');
      const notify = (txt) => webhook
        ? '/tool/fetch url=' + rq(webhook) + ' mode=post http-data=' + rq('text=' + txt)
        : ':log info ' + rq(txt);
      const body = [
        '/interface/pppoe-client disconnect [find name=' + rq(iface) + ']',
        ':delay ' + cool + 's',
        '/system script run rc-redial-retry',
        ':delay 3s',
        ':local ok [/interface/pppoe-client get [find name=' + rq(iface) + '] running]',
        ':if ($ok) do={' + notify('ROS Center: PPPoE ' + iface + ' redial OK') + '} else={' + notify('ROS Center: PPPoE ' + iface + ' redial FAILED') + '}',
      ];
      const retrySrc = ':for i=1 to=' + retry + ' do={/interface/pppoe-client connect [find name=' + rq(iface) + '];:delay 5s;:if ([/interface/pppoe-client get [find name=' + rq(iface) + '] running]) do={:log info "redial ok";:break}}';
      const refresh = ':local gw [/ip/route/get [find dynamic=yes] gateway];:foreach r in=[/ip/route/find comment~"^rc_"] do={/ip/route/set $r gateway=$gw}';
      lines.push('# ' + L('PPPoE 重拨：定时 + 失败自动重试 + 冷却；重拨后同步 rc_ 标记路由的网关', 'PPPoE redial: scheduled + auto-retry + cooldown; sync rc_ marked routes after redial'));
      lines.push('/system script add name=rc-redial-retry owner=admin policy=read,write,api source=' + rq(retrySrc));
      lines.push('/system script add name=rc-redial-refresh owner=admin policy=read,write,api source=' + rq(refresh));
      lines.push('/system script add name=rc-redial owner=admin policy=read,write,api,test source=' + rq(body.join(';')));
      lines.push('/system scheduler add name=rc-redial-timer interval=' + rq(interval) + ' on-event=rc-redial start-time=startup comment="ros-center pppoe redial"');
      lines.push('/tool netwatch add host=' + rq(probe) + ' interval=' + rq(probeInterval) + ' timeout=2s down-script="/system script run rc-redial" comment="ros-center redial on link down"');
      if (marks.length) {
        lines.push('# ' + L('需随重拨刷新的路由标记：', 'Routing marks to refresh after redial: ') + marks.join(', '));
        lines.push('# ' + L('这些标记由「多 WAN 分流」模板生成，重拨后 rc-redial-refresh 会自动同步网关。', 'These marks come from the multi-WAN template; rc-redial-refresh syncs their gateway after redial.'));
      } else {
        warns.push('# ⚠ ' + L('未填写路由标记；重拨不会同步自定义分流路由的网关。', 'No routing marks given; custom steering routes will not be refreshed after redial.'));
      }
      if (webhook) warns.push('# ' + L('通知 Webhook 写在脚本中，请妥善保管脚本文件。', 'The notification webhook is embedded in the script — keep the file safe.'));
      finish('redialOut', 'redialCopy', 'redialDl', L('PPPoE 自动重拨 + 定时换 IP', 'PPPoE auto-redial'), lines, warns, !!webhook, 'ros-center-pppoe-redial.rsc');
    };
    const gRedial = $('redialGen');
    if (gRedial) gRedial.onclick = genRedial;

    /* ---- 5. 分组独立 Socks 出口（有线/无线通用）----
       接入载体(WiFi/外接AP/独立LAN口/Trunk VLAN) → 网段 → 路由标记 → socksify；
       一套底座复用，组间隔离 + 故障切换；统一注释标记便于精准删除单组。 */
    const SG_TAG = 'webui-studio-group-socks';
    const sgTypeLabel = (t) => ({ wifi: L('ROS自带WiFi', 'ROS WiFi'), ap: L('外接AP(VLAN)', 'External AP'), lan: L('独立有线LAN口', 'Dedicated LAN port'), trunk: L('Trunk VLAN', 'Trunk VLAN') })[t] || t;
    const sgSel = (cur, opts) => opts.map(([v, l]) => `<option value="${esc(v)}"${v === cur ? ' selected' : ''}>${esc(l)}</option>`).join('');
    const sgRowHtml = (d) => {
      d = d || {};
      const v = (k, def) => esc(String(d[k] !== undefined && d[k] !== null ? d[k] : (def || '')));
      const chk = (k, def) => (d[k] !== undefined ? !!d[k] : def) ? ' checked' : '';
      const type = d.type !== undefined ? d.type : 'trunk';
      const traffic = d.traffic !== undefined ? d.traffic : 'all';
      return `
      <div class="qs-rule-top sg-top">
        <span class="qs-chain-idx">1</span>
        <div class="qs-cell"><label>${esc(L('分组名称', 'Group name'))}</label><input class="g-name" type="text" value="${v('name', L('分组', 'Group'))}" placeholder="游戏组A"></div>
        <div class="qs-cell"><label>${esc(L('接入类型', 'Access type'))}</label><select class="g-type">${sgSel(type, [
          ['wifi', L('ROS自带WiFi', 'ROS WiFi')], ['ap', L('外接AP(VLAN标签)', 'External AP (VLAN)')],
          ['lan', L('独立有线LAN口', 'Dedicated LAN port')], ['trunk', L('Trunk VLAN', 'Trunk VLAN')],
        ])}</select></div>
        <div class="qs-cell qs-cell-sm"><label>VLAN ID</label><input class="g-vlan" type="text" value="${v('vlan', '10')}" inputmode="numeric"></div>
        <div class="qs-cell"><label>${esc(L('内网网段', 'Subnet'))}</label><input class="g-cidr" type="text" value="${v('cidr', '192.168.10.0/24')}"></div>
        <button class="qs-rule-del" type="button" aria-label="${esc(L('删除', 'Remove'))}">×</button>
      </div>
      <div class="sg-cond sg-cond-wifi">
        <div class="qs-cell"><label>SSID</label><input class="g-ssid" type="text" value="${v('ssid', '')}" placeholder="Studio-A"></div>
        <div class="qs-cell"><label>${esc(L('WiFi 密码', 'WiFi password'))}</label><input class="g-pass" type="text" value="${v('pass', '')}" placeholder="≥8 位"></div>
        <div class="qs-cell"><label>${esc(L('频段', 'Band'))}</label><select class="g-band">${sgSel(d.band || '5ghz', [['2ghz', '2.4 GHz'], ['5ghz', '5 GHz'], ['2ghz-5ghz', '2.4+5 GHz']])}</select></div>
      </div>
      <div class="sg-cond sg-cond-iface">
        <div class="qs-cell"><label>${esc(L('绑定物理网口', 'Physical interface'))}</label><input class="g-iface" type="text" value="${v('iface', 'ether2')}" placeholder="ether2 / ether3"><div class="form-hint">${esc(L('独立LAN口=整口划归本组(untagged)；Trunk/外接AP=上联口打标签。', 'LAN port = whole port untagged for this group; Trunk/AP = tagged uplink.'))}</div></div>
      </div>
      <div class="qs-rule-sub">
        <div class="qs-cell"><label>${esc(L('DHCP 起止', 'DHCP range'))}</label><input class="g-dhcp" type="text" value="${v('dhcp', '192.168.10.10-192.168.10.200')}"></div>
        <div class="qs-cell"><label>${esc(L('DNS（空=全局）', 'DNS (empty=global)'))}</label><input class="g-dns" type="text" value="${v('dns', '')}" placeholder="223.5.5.5"></div>
        <div class="qs-cell"><label>Socks5 ${esc(L('地址', 'host'))}</label><input class="g-host" type="text" value="${v('host', '')}" placeholder="10.0.0.5"></div>
        <div class="qs-cell qs-cell-sm"><label>${esc(L('端口', 'Port'))}</label><input class="g-port" type="text" value="${v('port', '1080')}" inputmode="numeric"></div>
      </div>
      <div class="qs-rule-sub">
        <div class="qs-cell"><label>Socks ${esc(L('账号', 'user'))}</label><input class="g-user" type="text" value="${v('user', '')}" placeholder="—"></div>
        <div class="qs-cell"><label>Socks ${esc(L('密码', 'password'))}</label><input class="g-spass" type="password" value="${v('spass', '')}" placeholder="—"></div>
        <div class="qs-cell"><label>${esc(L('故障备用', 'On node failure'))}</label><select class="g-failover">${sgSel(d.failover || 'drop', [['drop', L('断网（不切换）', 'Drop traffic')], ['wan', L('自动切默认 WAN', 'Failover to default WAN')]])}</select></div>
        <div class="qs-cell"><label>${esc(L('流量模式', 'Traffic mode'))}</label><select class="g-traffic">${sgSel(traffic, [['all', L('全部走 Socks', 'All via Socks')], ['include', L('名单内走代理', 'Listed via proxy')], ['exclude', L('名单内不走代理', 'Listed bypass')]])}</select></div>
      </div>
      <div class="sg-cond sg-cond-list">
        <div class="qs-cell"><label>${esc(L('目标名单（每行一个 IP / CIDR，配合流量模式）', 'Target list (one IP / CIDR per line)'))}</label>
          <textarea class="g-list qs-adv-textarea" rows="2" spellcheck="false" placeholder="192.168.10.0/24&#10;10.0.0.0/8">${v('list', '')}</textarea></div>
      </div>
      <div class="qs-rule-sub">
        <div class="qs-cell qs-cell-sm"><label>TCP MSS</label><input class="g-mss" type="text" value="${v('mss', '1420')}" inputmode="numeric"></div>
        <div class="qs-cell"><label>${esc(L('MAC 白名单（可选，逗号分隔）', 'MAC allowlist (optional)'))}</label><input class="g-macs" type="text" value="${v('macs', '')}" placeholder="AA:BB:CC:DD:EE:FF"></div>
        <div class="qs-cell"><label>${esc(L('组限速（可选，如 10M/20M）', 'Group limit (e.g. 10M/20M)'))}</label><input class="g-limit" type="text" value="${v('limit', '')}" placeholder="10M/20M"></div>
      </div>
      <div class="sg-flags">
        <label class="qs-check"><input class="g-isolate" type="checkbox"${chk('isolate', true)}><span>${esc(L('组间隔离', 'Isolate groups'))}</span></label>
        <label class="qs-check"><input class="g-enabled" type="checkbox"${chk('enabled', true)}><span>${esc(L('启用分组', 'Enabled'))}</span></label>
      </div>`;
    };
    const sgWrap = (html) => '<div class="qs-rule-row">' + html + '</div>';
    const syncSgRow = (row) => {
      if (!row) return;
      const t = (row.querySelector('.g-type') || {}).value || 'trunk';
      const tm = (row.querySelector('.g-traffic') || {}).value || 'all';
      const wifi = row.querySelector('.sg-cond-wifi'), iface = row.querySelector('.sg-cond-iface'), list = row.querySelector('.sg-cond-list');
      if (wifi) wifi.hidden = t !== 'wifi';
      if (iface) iface.hidden = t === 'wifi';
      if (list) list.hidden = tm === 'all';
    };
    const sgBox = $('sgRows');
    const sgCountRefresh = () => {
      const cnt = $('sgCount');
      if (cnt && sgBox) cnt.textContent = sgBox.querySelectorAll('.qs-rule-row').length + L(' 组', ' groups');
    };
    if (sgBox) {
      const sgSyncDel = () => {
        const rows = sgBox.querySelectorAll('.qs-rule-row');
        rows.forEach((r) => setDelHidden(r.querySelector('.qs-rule-del'), rows.length <= 1));
      };
      if (!sgBox.querySelector('.qs-rule-row')) PageRuntime.append(sgBox, sgWrap(sgRowHtml()));
      sgBox.querySelectorAll('.qs-rule-row').forEach(syncSgRow);
      sgCountRefresh(); sgSyncDel();
      sgBox.onchange = (e) => {
        if (e.target.classList.contains('g-type') || e.target.classList.contains('g-traffic')) syncSgRow(e.target.closest('.qs-rule-row'));
      };
      if ($('sgAdd')) $('sgAdd').onclick = () => {
        PageRuntime.append(sgBox, sgWrap(sgRowHtml()));
        const rows = sgBox.querySelectorAll('.qs-rule-row');
        syncSgRow(rows[rows.length - 1]); renumber(sgBox); sgCountRefresh(); sgSyncDel();
      };
      sgBox.onclick = (e) => {
        const del = e.target.closest('.qs-rule-del'); if (!del) return;
        const row = del.closest('.qs-rule-row'); if (!row) return;
        if (sgBox.querySelectorAll('.qs-rule-row').length <= 1) return;   // 保留最后一行
        row.remove(); renumber(sgBox); sgCountRefresh(); sgSyncDel();
      };
      /* CSV 批量导入：名称,接入类型,绑定网口,VLAN ID,内网网段,DHCP起止,DNS,Socks地址,端口,账号,密码,故障备用,组间隔离,流量模式,名单,MSS,MAC白名单,限速,启用 */
      if ($('sgCsvImport')) $('sgCsvImport').onclick = () => {
        const text = ($('sgCsv') || {}).value || '';
        const parseLine = (line) => {
          const out = []; let cur = '', q = false;
          for (let i = 0; i < line.length; i++) {
            const c = line[i];
            if (c === '"') { if (q && line[i + 1] === '"') { cur += '"'; i++; } else q = !q; }
            else if (c === ',' && !q) { out.push(cur.trim()); cur = ''; }
            else cur += c;
          }
          out.push(cur.trim()); return out;
        };
        const lines = text.split(/\r?\n/).filter((l) => l.trim());
        const typeMap = { 'ros自带wifi': 'wifi', 'wifi': 'wifi', '外接ap': 'ap', 'ap': 'ap', '独立有线lan口': 'lan', 'lan': 'lan', 'lan口': 'lan', 'trunk': 'trunk', 'trunk vlan': 'trunk' };
        const trafficMap = { '全部走socks': 'all', '全部': 'all', '名单内走代理': 'include', '名单内不走代理': 'exclude' };
        const failMap = { '断网': 'drop', '断网（不切换）': 'drop', '切wan': 'wan', '自动切默认wan': 'wan' };
        const added = [];
        lines.forEach((line, idx) => {
          const c = parseLine(line);
          if (idx === 0 && /名称|name|分组/i.test(c[0])) return;
          if (!c.length || !c[0]) return;
          const tRaw = (c[1] || '').toLowerCase();
          added.push({
            name: c[0], type: typeMap[tRaw] || 'trunk', iface: c[2] || 'ether2', vlan: c[3] || String(10 + idx),
            cidr: c[4] || ('192.168.' + (10 + idx) + '.0/24'), dhcp: c[5] || '', dns: c[6] || '',
            host: c[7] || '', port: c[8] || '1080', user: c[9] || '', spass: c[10] || '',
            failover: failMap[c[11]] || 'drop', isolate: c[12] !== '否' && c[12] !== 'false' && c[12] !== '0',
            traffic: trafficMap[c[13]] || 'all', list: (c[14] || '').replace(/\\n/g, '\n'),
            mss: c[15] || '1420', macs: c[16] || '', limit: c[17] || '',
            enabled: c[18] !== '否' && c[18] !== 'false' && c[18] !== '0',
          });
        });
        if (!added.length) { toast(L('CSV 没有可导入的行', 'No importable rows in CSV'), 'err'); return; }
        PageRuntime.patch(sgBox, added.map((d) => sgWrap(sgRowHtml(d))).join(''));
        sgBox.querySelectorAll('.qs-rule-row').forEach(syncSgRow);
        renumber(sgBox); sgCountRefresh(); sgSyncDel();
        toast(L(`已导入 ${added.length} 个分组`, `Imported ${added.length} groups`), 'ok');
      };
    }
    const genSg = () => {
      const rows = Array.from(document.querySelectorAll('#sgRows .qs-rule-row'));
      const lines = [], warns = [], groups = [];
      const bridge = (val('sgBridge') || 'bridge').trim();
      const dnsGlobal = (val('sgDns') || '223.5.5.5').trim();
      const probe = (val('sgProbe') || '223.5.5.5').trim();
      const probeInterval = (val('sgProbeInterval') || '30s').trim();
      const sessionKeep = checked('sgSession');
      const isolateAll = checked('sgIsolate');
      const usedVlan = new Set(), usedSubnet = new Set();
      rows.forEach((r, i) => {
        const g = (cls) => (r.querySelector(cls) || {});
        const name = String(g('.g-name').value || '').trim() || ('group' + (i + 1));
        const type = g('.g-type').value || 'trunk';
        const vlan = String(g('.g-vlan').value || '').trim();
        const cidr = String(g('.g-cidr').value || '').trim();
        const iface = String(g('.g-iface').value || '').trim();
        const host = String(g('.g-host').value || '').trim();
        const port = String(g('.g-port').value || '1080').trim();
        const mss = String(g('.g-mss').value || '').trim();
        const enabled = !!g('.g-enabled').checked;
        const isolate = !!g('.g-isolate').checked;
        const failover = g('.g-failover').value || 'drop';
        const traffic = g('.g-traffic').value || 'all';
        const list = String((g('.g-list') || {}).value || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
        /* 标记用 VLAN 号保证唯一且稳定（中文名会被 mark() 塌缩成同一下划线串） */
        const mk = 'rc_sg_v' + (/^\d+$/.test(vlan) ? vlan : 'x' + i);
        const bad = [];
        if (!/^\d+$/.test(vlan) || Number(vlan) < 1 || Number(vlan) > 4094) bad.push(L('VLAN ID 无效', 'invalid VLAN ID'));
        if (!isCidr(cidr)) bad.push(L('网段无效', 'invalid subnet'));
        if (type !== 'wifi' && !iface) bad.push(L('缺少绑定网口', 'no interface'));
        if (type === 'wifi' && !String(g('.g-ssid').value || '').trim()) bad.push(L('缺少 SSID', 'no SSID'));
        if (!host) bad.push(L('缺少 Socks5 地址', 'no SOCKS5 host'));
        if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) bad.push(L('端口无效', 'invalid port'));
        if (usedVlan.has(vlan)) bad.push(L('VLAN ID 重复', 'duplicate VLAN ID'));
        if (usedSubnet.has(cidr)) bad.push(L('网段重复', 'duplicate subnet'));
        usedVlan.add(vlan); usedSubnet.add(cidr);
        if (bad.length) { warns.push(`# ⚠ ${L('分组', 'Group')} ${name}: ${bad.join(', ')} — ${L('已跳过', 'skipped')}`); return; }
        const vlanIface = 'vlan' + vlan;
        /* 所有类型最终都在 VLAN 接口上配 IP/起 DHCP：LAN 口是 untagged 加入网桥并设 PVID，
           IP 配在 vlanIface 上（RouterOS 不能同时在桥成员口和 VLAN 子接口配同网段）。 */
        const accessIface = vlanIface;
        const cPrefix = '#' + SG_TAG + ' ' + name;
        lines.push(`# ---- ${L('分组', 'Group')} ${name} · ${sgTypeLabel(type)} · VLAN ${vlan} · ${cidr} ----`);
        /* 接入层：只有这里按类型分支，后面底座完全通用 */
        if (type === 'wifi') {
          lines.push(`/interface wifi/datapath add name=dp-${mk} vlan-id=${vlan} comment="${cPrefix} datapath"`);
          const pw = String(g('.g-pass').value || '').trim();
          lines.push(`/interface wifi add name=${rq('wifi-' + mk)} ssid=${rq(g('.g-ssid').value)} band=${rq(g('.g-band').value || '5ghz')}${pw ? ' password=' + rq(pw) : ''} datapath=dp-${mk} comment="${cPrefix} wifi"`);
          lines.push(`/interface vlan add name=${rq(vlanIface)} vlan-id=${vlan} interface=${rq(bridge)} comment="${cPrefix} vlan"`);
        } else if (type === 'lan') {
          lines.push(`# ${L('独立有线口：整口划归本组(untagged)，该口原 LAN 设备会断网', 'Dedicated port: entire port moved to this group (untagged); existing LAN devices on it will drop')}`);
          lines.push(`/interface bridge port remove [find interface=${rq(iface)}]`);
          lines.push(`/interface bridge port add bridge=${rq(bridge)} interface=${rq(iface)} pvid=${vlan} comment="${cPrefix} lan-port"`);
          lines.push(`/interface vlan add name=${rq(vlanIface)} vlan-id=${vlan} interface=${rq(bridge)} comment="${cPrefix} vlan"`);
        } else {
          lines.push(`/interface vlan add name=${rq(vlanIface)} vlan-id=${vlan} interface=${rq(iface)} comment="${cPrefix} vlan"`);
          if (type === 'ap') lines.push(`# ${L('外接AP：VLAN 标签由 AP 打，ROS 侧只做 VLAN 路由/DHCP/分流', 'External AP: VLAN tag set on AP; ROS only does VLAN routing/DHCP/steering')}`);
          else lines.push(`# ${L('Trunk：交换机侧把接入口设为 Access VLAN ' + vlan + '，插网线即进本组', 'Trunk: set switch ports to Access VLAN ' + vlan + '; wired clients join this group automatically')}`);
        }
        /* 统一底座：IP + DHCP */
        lines.push(`/ip address add address=${rq(g('.g-cidr').value)} interface=${rq(accessIface)} comment="${cPrefix} address"`);
        const dhcp = String(g('.g-dhcp').value || '').trim();
        if (dhcp) {
          lines.push(`/ip pool add name=pool-${mk} ranges=${rq(dhcp)} comment="${cPrefix} pool"`);
          lines.push(`/ip dhcp-server add name=dhcp-${mk} interface=${rq(accessIface)} address-pool=pool-${mk} comment="${cPrefix} dhcp"`);
          lines.push(`/ip dhcp-server network add address=${rq(cidr)} gateway=${rq(cidr.replace(/\d+\/\d+$/, '' ) + '1')} dns-server=${rq(String(g('.g-dns').value || '').trim() || dnsGlobal)} comment="${cPrefix} dhcp-network"`);
        }
        /* 统一底座：socksify + 路由标记 + NAT */
        const sockName = 'socks-' + mk;
        const user = String(g('.g-user').value || '').trim(), spass = String(g('.g-spass').value || '').trim();
        lines.push(`/ip socksify add name=${rq(sockName)} address=${rq(host)} port=${port}${user ? ' user=' + rq(user) : ''}${spass ? ' password=' + rq(spass) : ''} comment="${cPrefix} socks"`);
        lines.push(`/ip firewall mangle add chain=prerouting in-interface=${rq(accessIface)} action=mark-routing new-routing-mark=${rq(mk)} passthrough=yes comment="${cPrefix} mark"`);
        /* comment 必须含 mk，故障切换时 netwatch 才能用 find 精确定位到本组 NAT 规则 */
        const natComment = mk + ' ' + SG_TAG + ' ' + name + ' socks-nat';
        lines.push(`/ip firewall nat add chain=srcnat in-interface=${rq(accessIface)} action=socksify socksify-name=${rq(sockName)} comment="${natComment}"`);
        if (traffic === 'include' || traffic === 'exclude') {
          const listName = 'sg-list-' + mk;
          list.forEach((ip) => lines.push(`/ip firewall address-list add list=${rq(listName)} address=${rq(ip)} comment="${cPrefix} list"`));
          if (traffic === 'include') {
            /* 名单内走代理：在通用 socksify 规则前插入仅名单匹配的规则，并关闭通用规则 */
            lines.push(`/ip firewall nat add chain=srcnat in-interface=${rq(accessIface)} dst-address-list=${rq(listName)} action=socksify socksify-name=${rq(sockName)} place-before=0 comment="${natComment} include"`);
            lines.push(`/ip firewall nat set [find comment="${natComment}"] disabled=yes`);
          } else {
            /* 名单内不走代理：放行规则置于 socksify 之前，跳过代理 */
            lines.push(`/ip firewall nat add chain=srcnat in-interface=${rq(accessIface)} dst-address-list=${rq(listName)} action=accept place-before=0 comment="${cPrefix} bypass"`);
          }
        }
        if (mss) lines.push(`/ip firewall mangle add chain=forward protocol=tcp tcp-flags=syn in-interface=${rq(accessIface)} action=change-mss new-mss=${/^\d+$/.test(mss) ? Number(mss) : rq(mss)} comment="${cPrefix} mss"`);
        const macs = String(g('.g-macs').value || '').split(',').map((s) => s.trim()).filter(Boolean);
        macs.forEach((m) => lines.push(`/ip firewall filter add chain=forward in-interface=${rq(accessIface)} src-mac-address=!${m} action=drop comment="${cPrefix} mac"`));
        const limit = String(g('.g-limit').value || '').trim();
        if (limit) lines.push(`/queue simple add name=sg-${mk} target=${rq(cidr)} max-limit=${rq(limit)} comment="${cPrefix} limit"`);
        if (!enabled) lines.push(`/interface vlan set [find name=${rq(vlanIface)}] disabled=yes`);
        groups.push({ name, cidr, accessIface, mk, natComment, failover, sockName });
      });
      /* 会话保持：已建立连接优先 accept，避免被隔离/代理规则打断 */
      if (sessionKeep) lines.push(`/ip firewall filter add chain=forward connection-state=established,related action=accept place-before=0 comment="#${SG_TAG} session-keep"`);
      /* 组间隔离：两两双向 drop，统一注释标记 */
      if (isolateAll && groups.length > 1) {
        lines.push(`# ${L('组间隔离：禁止分组内网互访（风控核心）', 'Inter-group isolation: block LAN traffic between groups')}`);
        groups.forEach((a, i) => groups.forEach((b, j) => {
          if (i >= j) return;
          lines.push(`/ip firewall filter add chain=forward in-interface=${rq(a.accessIface)} out-interface=${rq(b.accessIface)} action=drop comment="#${SG_TAG} isolate"`);
          lines.push(`/ip firewall filter add chain=forward in-interface=${rq(b.accessIface)} out-interface=${rq(a.accessIface)} action=drop comment="#${SG_TAG} isolate"`);
        }));
      }
      /* 故障切换：netwatch 探测 Socks 节点，down 时禁用该组 NAT(切默认 WAN)，up 恢复 */
      groups.filter((g) => g.failover === 'wan').forEach((g) => {
        const down = `:foreach r in=[/ip/firewall/nat/find comment~"${g.mk}"] do={/ip/firewall/nat/set $r disabled=yes}`;
        const up = `:foreach r in=[/ip/firewall/nat/find comment~"${g.mk}"] do={/ip/firewall/nat/set $r disabled=no}`;
        lines.push(`# ${L('故障切换：', 'Failover: ')}${g.name} ${L('节点断自动切默认 WAN，恢复自动切回', 'node down → default WAN, up → Socks')}`);
        lines.push(`/tool netwatch add host=${rq(probe)} interval=${rq(probeInterval)} timeout=2s down-script=${rq(down)} up-script=${rq(up)} comment="#${SG_TAG} failover ${g.name}"`);
      });
      if (!groups.length) warns.push('# ⚠ ' + L('没有生成任何分组，请检查输入。', 'No group generated — check your input.'));
      warns.push('# ' + L('风险提示：原生 socksify 主要支持 TCP；UDP 游戏（模拟器/手游）需 redsocks 旁挂方案。独立 LAN 口模式会把该口从原 LAN 划走。', 'Note: native socksify mainly supports TCP; UDP games need a redsocks sidecar. Dedicated LAN port mode removes that port from the original LAN.'));
      finish('sgOut', 'sgCopy', 'sgDl', L('分组独立 Socks 出口（有线/无线通用）', 'Per-group independent Socks exit (wired/wireless)'), lines, warns, rows.some((r) => (r.querySelector('.g-spass') || {}).value), 'ros-center-group-socks.rsc');
    };
    const gSg = $('sgGen');
    if (gSg) gSg.onclick = genSg;

    /* ---- 扩展模块：折叠 / 条件显示 / 生成绑定 ---- */
    const rs = (s) => '"' + String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\$/g, '\\$') + '"';
    const condRefresh = () => {
      document.querySelectorAll('.ex-field[data-sh-id]').forEach((el) => {
        const src = $(el.dataset.shId);
        if (!src) return;
        el.hidden = el.dataset.shIn.split(',').indexOf(String(src.value || '')) < 0;
      });
    };
    document.querySelectorAll('.ex-field[data-sh-id]').forEach((el) => {
      const src = $(el.dataset.shId);
      if (src) { src.addEventListener('change', condRefresh); src.addEventListener('input', condRefresh); }
    });
    condRefresh();
    /* 优先类型 → 自动填端口 */
    const qosPresets = { game: '3478-3480,5000-6000,7000-9000', video: '80,443', voip: '5060,10000-20000', custom: '' };
    const qosSel = $('qosType');
    if (qosSel) qosSel.onchange = () => { const p = $('qosPorts'); if (p) p.value = qosPresets[qosSel.value] || ''; };
    ALL_EXTRA.forEach((m) => {
      const btn = $(m.id + 'Toggle'), body = $(m.id + 'Body'), tool = btn && btn.closest('.qs-adv-item');
      if (btn && body) btn.onclick = () => {
        const open = btn.getAttribute('aria-expanded') !== 'true';
        btn.setAttribute('aria-expanded', open ? 'true' : 'false');
        body.hidden = !open;
        if (tool) tool.classList.toggle('open', open);
        arrangeAdv();
      };
      const gen = $(m.id + 'Gen');
      if (!gen) return;
      gen.onclick = () => {
        const lines = [], warns = [];
        const g = { v: (id) => val(id), c: (id) => checked(id), n: (id, d) => num(id, d), rq, rs, lineList, isCidr, isIpv4, L, lines, warns };
        let meta = {};
        try { meta = m.gen(g) || {}; }
        catch (e) { warns.push('# ⚠ ' + L('生成失败：' + (e.message || e), 'Generation error: ' + (e.message || e))); }
        const cmds = lines.filter(Boolean);
        if (!cmds.some((l) => l.startsWith('/'))) {
          const msg = warns.length ? warns.join('\n') : '# ⚠ ' + L('没有可生成的命令，请检查输入字段（例如域名、SSID、目标地址）。', 'No commands generated — check required fields (domain, SSID, target, etc.).');
          advOutput(m.id + 'Out', msg + '\n\n# ' + L('提示：点“生成脚本”会按当前填写内容预览。', 'Tip: Generate previews from current fields'), true);
          const cp = $(m.id + 'Copy'), dl = $(m.id + 'Dl'), ap = $(m.id + 'Apply');
          if (cp) cp.disabled = true;
          if (dl) dl.disabled = true;
          if (ap) ap.disabled = true;
          return;
        }
        const head = [];
        if (checked(m.id + 'Backup')) {
          head.push('# ' + L('下发前备份（取消请去掉本行）', 'Backup before apply (remove this line to skip)'));
          head.push('/system backup save name=pre-' + m.tag);
        }
        if (checked(m.id + 'Rollback')) {
          head.push('# ' + L('回滚：在终端按 Ctrl+O 进入 safe-mode，执行脚本，30 秒内未再次按 Ctrl+O 确认则自动回退。', 'Rollback: press Ctrl+O for safe-mode, run the script, press Ctrl+O again within 30s to commit — otherwise config auto-reverts.'));
        }
        finish(m.id + 'Out', m.id + 'Copy', m.id + 'Dl', TL(m.title), head.concat(cmds), warns, !!meta.secret, 'ros-center-' + m.id + '.rsc');
      };
    });
  }

  /* ---------- 向导步骤 ---------- */
  let currentStep = 1;
  const TOTAL_STEPS = 5;
  function goStep(n) {
    currentStep = Math.max(1, Math.min(TOTAL_STEPS, n));
    document.querySelectorAll('.qs-step-pane').forEach((p) => {
      p.classList.toggle('active', Number(p.dataset.qsStep) === currentStep);
    });
    document.querySelectorAll('.qs-step-tab').forEach((tab) => {
      const i = Number(tab.dataset.qsStep);
      tab.classList.toggle('active', i === currentStep);
      tab.classList.toggle('done', i < currentStep);
    });
    const prev = $('qsStepPrev'), next = $('qsStepNext');
    if (prev) prev.disabled = currentStep === 1;
    if (next) { next.hidden = currentStep === TOTAL_STEPS; next.textContent = currentStep === TOTAL_STEPS - 1
      ? L('生成预览', 'Preview') : L('下一步', 'Next'); }
    const bar = $('qsStepBar');
    if (bar) bar.style.width = (currentStep / TOTAL_STEPS * 100) + '%';
    const cnt = $('qsStepCount'); if (cnt) cnt.textContent = currentStep + ' / ' + TOTAL_STEPS;
    if (currentStep === TOTAL_STEPS) refreshPreview();
  }

  window.renderQuickSetupPage = function renderQuickSetupPage() {
    /* 组合控件：输入框可手填 + ▾ 按钮展开接口菜单（菜单由 loadInterfaces 填充，确保点一下就有反应） */
    const ifaceInput = (inputId, def, help) => `<div class="qs-combo" data-combo="${inputId}">
      <input type="text" id="${inputId}" value="${def}" aria-label="${esc(L('接口名', 'Interface'))}"
        placeholder="${esc(L('选择或输入接口名', 'Select or type an interface'))}" autocomplete="off">
      <button type="button" class="qs-combo-btn" data-combo-btn="${inputId}" aria-label="${esc(L('展开接口列表', 'Show interfaces'))}">▾</button>
      <div class="qs-combo-menu" data-combo-menu="${inputId}" hidden></div>
    </div>
    ${help ? `<div class="form-hint">${esc(help)}</div>` : ''}`;
    /* 固定选项的下拉也用同样的 combo 风格（与接口下拉一致） */
    const selectCombo = (id, def, options, help) => {
      const hit = options.find(([v]) => v === def) || options[0];
      return `<div class="qs-combo" data-combo="${id}">
      <input type="text" id="${id}" value="${esc(hit ? hit[1] : def)}" data-combo-value="${esc(hit ? hit[0] : def)}" readonly aria-label="${esc(id)}" placeholder="${esc(L('请选择', 'Select'))}" autocomplete="off">
      <button type="button" class="qs-combo-btn" data-combo-btn="${id}" aria-label="${esc(L('展开选项', 'Show options'))}">▾</button>
      <div class="qs-combo-menu" data-combo-menu="${id}" hidden>${options.map(([v, label]) => `<button type="button" class="qs-combo-opt${v === def ? ' selected' : ''}" data-val="${esc(v)}" data-label="${esc(label)}">${esc(label)}</button>`).join('')}</div>
    </div>${help ? `<div class="form-hint">${esc(help)}</div>` : ''}`;
    };
    $('content').className = 'content dash pg-quickset';
    PageRuntime.patch($('content'), `
      <div class="page-head">
        <div><h1>${esc(L('快速配置', 'Quick setup'))}</h1></div>
      </div>

      <section class="card qs-fold" id="qsMainFold">
        <div class="card-head qs-fold-head" role="button" tabindex="0" aria-expanded="false" aria-controls="qsMainBody">
          <div><h2 class="card-title">${esc(L('一键配置', 'Quick setup'))}</h2>
            <div class="card-sub">${esc(L('WAN 接入 · 内网 DHCP · 防火墙 · 管理员账号', 'WAN, LAN & DHCP, firewall, admin account'))}</div></div>
          <div class="card-head-actions">
            <span class="badge info">5 STEPS</span>
            <span class="qs-fold-chev" aria-hidden="true"><svg class="i"><use href="#i-chevron"/></svg></span>
          </div>
        </div>
        <div class="qs-fold-body" id="qsMainBody" hidden>
      <div class="qs-wizard" id="qsForm">
        <div class="qs-stepper">
          <div class="qs-step-bar"><i id="qsStepBar"></i></div>
          ${[
            [1, L('上网方式', 'WAN'), L('WAN 接入', 'WAN uplink')],
            [2, L('内网 DHCP', 'LAN'), L('网段与地址池', 'Subnet & pool')],
            [3, L('防火墙系统', 'Firewall'), L('安全与服务', 'Security & services')],
            [4, L('管理员账号', 'Account'), L('用户名密码', 'Credentials')],
            [5, L('预览应用', 'Review'), L('检查并应用', 'Review & apply')],
          ].map(([n, t1, t2]) => `<button type="button" class="qs-step-tab" data-qs-step="${n}"><span class="qs-step-dot">${n}</span><span class="qs-step-txt"><b>${esc(t1)}</b><small>${esc(t2)}</small></span></button>`).join('')}
        </div>

        <div class="qs-step-pane active" data-qs-step="1">
          <div class="qs-pane-head"><span class="qs-pane-num">1</span><div><h2>${esc(L('上网方式', 'WAN / uplink'))}</h2><p>${esc(L('选择路由器如何接入互联网', 'How the router connects to the internet'))}</p></div></div>
          <div class="qs-field"><label>${esc(L('接入类型', 'Connection type'))}</label>
            <div class="qs-mode-cards">
              <label class="qs-mode-card"><input type="radio" name="qsModeRadio" value="pppoe" checked><span class="qs-mode-ic">PPP</span><span><b>PPPoE</b><small>${esc(L('拨号上网', 'Dial-up'))}</small></span></label>
              <label class="qs-mode-card"><input type="radio" name="qsModeRadio" value="dhcp"><span class="qs-mode-ic">DHCP</span><span><b>DHCP</b><small>${esc(L('自动获取', 'Auto'))}</small></span></label>
              <label class="qs-mode-card"><input type="radio" name="qsModeRadio" value="static"><span class="qs-mode-ic">IP</span><span><b>${esc(L('静态 IP', 'Static'))}</b><small>${esc(L('固定地址', 'Fixed address'))}</small></span></label>
              <label class="qs-mode-card"><input type="radio" name="qsModeRadio" value="multiwan"><span class="qs-mode-ic">≋</span><span><b>${esc(L('多 WAN', 'Multi-WAN'))}</b><small>${esc(L('负载均衡 / 备份', 'Balance / failover'))}</small></span></label>
            </div>
            <select id="qsMode" hidden><option value="pppoe">PPPoE</option><option value="dhcp">DHCP</option><option value="static">Static</option><option value="multiwan">Multi-WAN</option></select>
          </div>
          <div class="qs-field"><label>${esc(L('WAN 接口', 'WAN interface'))}</label>
            ${ifaceInput('qsWan', 'ether1', L('点击下拉选择已检测接口，或直接输入接口名。', 'Click to pick a detected interface, or just type a name.'))}</div>
          <div class="qs-sub" id="qsPppoeRow">
            <div class="qs-inline2">
              <div class="qs-field"><label>${esc(L('PPPoE 账号', 'Username'))}</label><input type="text" id="qsPppoeUser" autocomplete="off" placeholder="user@isp"></div>
              <div class="qs-field"><label>${esc(L('PPPoE 密码', 'Password'))}</label><input type="password" id="qsPppoePass" autocomplete="new-password"></div>
            </div>
            <div class="qs-inline3">
              <div><label>${esc(L('接口名', 'Name'))}</label><input type="text" id="qsPppoeName" value="pppoe-out1"></div>
              <div><label>MTU</label><input type="number" id="qsPppoeMtu" value="1480" min="576" max="1500"></div>
              <div><label>MRU</label><input type="number" id="qsPppoeMru" value="1480" min="576" max="1500"></div>
            </div>
            <div class="qs-field"><label>${esc(L('服务名', 'Service name'))}</label><input type="text" id="qsPppoeService" placeholder="${esc(L('可留空', 'optional'))}"></div>
            <label class="qs-check"><input type="checkbox" id="qsPppoePeerDns"><span>${esc(L('使用运营商下发的 DNS', 'Use peer DNS'))}</span></label>
          </div>
          <div class="qs-sub" id="qsDhcpRow" style="display:none">
            <label class="qs-check"><input type="checkbox" id="qsWanPeerDns" checked><span>${esc(L('使用对端 DNS', 'Use peer DNS'))}</span></label>
            <label class="qs-check"><input type="checkbox" id="qsWanDefaultRoute" checked><span>${esc(L('添加默认路由', 'Add default route'))}</span></label>
          </div>
          <div class="qs-sub" id="qsStaticRow" style="display:none">
            <div class="qs-inline2">
              <div class="qs-field"><label>${esc(L('WAN 地址', 'WAN address'))}</label><input type="text" id="qsStaticAddr" placeholder="10.0.1.2/30"></div>
              <div class="qs-field"><label>${esc(L('默认网关', 'Gateway'))}</label><input type="text" id="qsStaticGw" placeholder="10.0.1.1"></div>
            </div>
          </div>
          <div class="qs-sub" id="qsMultiWanRow" style="display:none">
            <div class="qs-field"><label>${esc(L('WAN 列表（每行：接口, 网关）', 'WAN list (one per line: interface, gateway)'))}</label>
              <textarea class="qs-adv-textarea" id="qsMultiWanList" rows="3" spellcheck="false" placeholder="ether1,192.0.2.1&#10;ether2,198.51.100.1">ether1,192.0.2.1
ether2,198.51.100.1</textarea>
              <div class="form-hint">${esc(L('至少两条 WAN；网关会自动按对应接口绑定（gateway%interface），按连接分流避免同一会话跳 IP。', 'At least two WAN lines; each gateway is bound to its interface (gateway%interface), and per-connection steering avoids session IP flapping.'))}</div></div>
            <div class="qs-inline2">
              <div class="qs-field"><label>${esc(L('模式', 'Mode'))}</label>
                <select id="qsMultiWanMode"><option value="balance">${esc(L('负载均衡（PCC）', 'Load balance (PCC)'))}</option><option value="failover">${esc(L('主备切换', 'Active/backup failover'))}</option></select></div>
              <div class="qs-field"><label>${esc(L('探测目标', 'Probe host'))}</label><input type="text" id="qsMultiWanProbe" value="223.5.5.5"></div>
            </div>
            <div class="qs-field"><label>${esc(L('内网接口', 'LAN interface'))}</label><input type="text" id="qsMultiWanLan" value="bridge-lan"></div>
          </div>
        </div>

        <div class="qs-step-pane" data-qs-step="2">
          <div class="qs-pane-head"><span class="qs-pane-num">2</span><div><h2>${esc(L('内网与 DHCP', 'LAN & DHCP'))}</h2><p>${esc(L('配置内网网段、地址池与 DNS', 'Subnet, address pool and DNS'))}</p></div></div>
          <div class="qs-field"><label>${esc(L('内网网段（网关 IP/前缀）', 'LAN subnet (gateway IP/prefix)'))}</label>
            <input type="text" id="qsLanCidr" value="192.168.88.1/24" placeholder="192.168.88.1/24">
            <div class="form-hint">${esc(L('如 10.10.0.1/16；地址池自动推算，也可手动指定。', 'e.g. 10.10.0.1/16; pool derived automatically unless overridden.'))}</div></div>
          <div class="qs-inline3">
            <div><label>${esc(L('地址池起', 'Pool start'))}</label><input type="text" id="qsPoolStart" placeholder="${esc(L('自动', 'auto'))}"></div>
            <div><label>${esc(L('地址池止', 'Pool end'))}</label><input type="text" id="qsPoolEnd" placeholder="${esc(L('自动', 'auto'))}"></div>
            <div><label>${esc(L('租约', 'Lease'))}</label><input type="text" id="qsLease" value="1d"></div>
          </div>
          <div class="qs-field"><label>${esc(L('LAN 接口方式', 'LAN interface mode'))}</label>
            <div class="qs-mode-cards qs-lan-mode">
              <label class="qs-mode-card"><input type="radio" name="qsLanMode" value="bridge" checked><span class="qs-mode-ic">▦</span><span><b>bridge-lan</b><small>${esc(L('新建网桥，聚合多个端口', 'Create a bridge with ports'))}</small></span></label>
              <label class="qs-mode-card"><input type="radio" name="qsLanMode" value="existing"><span class="qs-mode-ic">▤</span><span><b>${esc(L('现有接口', 'Existing interface'))}</b><small>${esc(L('直接用 ether/bridge 接口', 'Use an existing interface'))}</small></span></label>
            </div>
            <input type="checkbox" id="qsBridge" checked hidden>
          </div>
          <div class="qs-field" id="qsBridgePortsRow"><label>${esc(L('桥接端口（加入 bridge-lan）', 'Bridge ports (joined to bridge-lan)'))}</label>
            <input type="text" id="qsBridgePorts" value="ether2,ether3,ether4,ether5" placeholder="ether2,ether3"></div>
          <div class="qs-field" id="qsLanIfaceRow" style="display:none"><label>${esc(L('LAN 接口', 'LAN interface'))}</label>
            ${ifaceInput('qsLan', 'bridge-lan', L('从下拉选择，或直接输入接口名。', 'Pick from the list or type an interface name.'))}</div>
          <div class="qs-inline2">
            <div class="qs-field"><label>${esc(L('上游 DNS', 'Upstream DNS'))}</label><input type="text" id="qsDns" value="223.5.5.5,119.29.29.29"></div>
            <div class="qs-field"><label>${esc(L('下发给客户端的 DNS', 'DNS for clients'))}</label>
              ${selectCombo('qsDnsForClients', 'gateway', [
                ['gateway', L('网关自身（DNS 缓存）', 'Router itself (DNS cache)')],
                ['upstream', L('直接上游 DNS', 'Upstream DNS')],
                ['custom', L('自定义', 'Custom')],
              ])}</div>
          </div>
          <div class="qs-field" id="qsCustomDnsRow" style="display:none"><label>${esc(L('自定义 DNS', 'Custom DNS'))}</label><input type="text" id="qsCustomDns" placeholder="10.0.0.2,10.0.0.3"></div>
          <div class="qs-inline2">
            <div class="qs-field"><label>${esc(L('域名', 'Domain'))}</label><input type="text" id="qsDomain" value="lan"></div>
            <div class="qs-field"><label>${esc(L('DHCP 选项集（可选）', 'DHCP option set (optional)'))}</label><input type="text" id="qsOptionSet" placeholder="lan-extras"></div>
          </div>
          <div class="form-hint">${esc(L('选项集在「网络设置 → DHCP 选项集」创建，这里填名称关联。', 'Create option sets under Network → DHCP options, then reference by name.'))}</div>
        </div>

        <div class="qs-step-pane" data-qs-step="3">
          <div class="qs-pane-head"><span class="qs-pane-num">3</span><div><h2>${esc(L('防火墙与系统', 'Firewall & system'))}</h2><p>${esc(L('基础防护、设备名与不安全服务', 'Basic protection, identity and insecure services'))}</p></div></div>
          <div class="qs-check-list">
            <label class="qs-check"><input type="checkbox" id="qsFwBasic" checked><span>${esc(L('常用防火墙模板（input/forward + NAT 伪装）', 'Common firewall template (input/forward + NAT masquerade)'))}</span></label>
            <label class="qs-check"><input type="checkbox" id="qsFwFasttrack" checked><span>FastTrack ${esc(L('加速已建立连接', 'for established connections'))}</span></label>
            <label class="qs-check"><input type="checkbox" id="qsFwDropWan" checked><span>${esc(L('丢弃来自 WAN 的入站管理流量（自动保留 API）', 'Drop inbound WAN management traffic (API kept)'))}</span></label>
            <label class="qs-check"><input type="checkbox" id="qsFwAllowPing"><span>${esc(L('允许 WAN 侧 Ping', 'Allow WAN ping'))}</span></label>
          </div>
          <div class="form-hint">${esc(L('勾选 WAN 丢弃时会自动放行 ROS Center 到 API 8728/8729 的连接，避免 DHCP 接入时把本 UI 踢下线。', 'WAN drop keeps ROS Center API 8728/8729 reachable so DHCP uplink cannot lock this UI out.'))}</div>
          <div class="qs-field"><label>${esc(L('ROS Center 管理源 IP（可选）', 'ROS Center source IP (optional)'))}</label><input type="text" id="qsMgmtSource" placeholder="${esc(L('留空自动检测，多个用逗号分隔', 'Auto-detect; comma-separated for multiple'))}"><div class="form-hint">${esc(L('留空时由服务端按当前路由器自动识别；填写后仅放行指定来源访问 API。', 'Blank = detected server-side; otherwise only listed sources may reach the API.'))}</div></div>
          <div class="qs-field"><label>${esc(L('设备名称', 'Device identity'))}</label><input type="text" id="qsIdentity" placeholder="ROS-Center"></div>
          <div class="qs-field"><label>${esc(L('关闭不安全服务', 'Disable insecure services'))}</label>
            <div class="qs-checks-inline">
              <label class="qs-check"><input type="checkbox" id="qsSvcTelnet"><span>telnet</span></label>
              <label class="qs-check"><input type="checkbox" id="qsSvcFtp" checked><span>ftp</span></label>
              <label class="qs-check"><input type="checkbox" id="qsSvcWww"><span>www</span></label></div>
            <div class="form-hint">${esc(L('API / SSH / WinBox 不会被禁用，避免把 ROS Center 踢下线。', 'API / SSH / WinBox are never disabled, so ROS Center stays connected.'))}</div></div>
        </div>

        <div class="qs-step-pane" data-qs-step="4">
          <div class="qs-pane-head"><span class="qs-pane-num">4</span><div><h2>${esc(L('管理员账号', 'Administrator account'))}</h2><p>${esc(L('可选：修改路由器登录用户名与密码', 'Optionally change the router login'))}</p></div></div>
          <label class="qs-check"><input type="checkbox" id="qsAdminEnabled"><span>${esc(L('修改用户名 / 密码', 'Change username / password'))}</span></label>
          <div class="qs-inline2">
            <div class="qs-field"><label>${esc(L('当前用户名', 'Current username'))}</label><input type="text" id="qsAdminCurrent" value="admin"></div>
            <div class="qs-field"><label>${esc(L('新用户名', 'New username'))}</label><input type="text" id="qsAdminNewUser" placeholder="${esc(L('留空只改密码', 'blank = password only'))}"></div>
          </div>
          <div class="qs-inline2">
            <div class="qs-field"><label>${esc(L('新密码（≥8）', 'New password (≥8)'))}</label><input type="password" id="qsAdminNewPass" autocomplete="new-password"></div>
            <div class="qs-field"><label>${esc(L('确认密码', 'Confirm password'))}</label><input type="password" id="qsAdminConfirm" autocomplete="new-password"></div>
          </div>
          <label class="qs-check"><input type="checkbox" id="qsAdminSync" checked><span>${esc(L('同步更新 ROS Center 连接凭据并自动重连', 'Sync ROS Center credentials and reconnect'))}</span></label>
          <div class="qs-divider"></div>
          <label class="qs-check"><input type="checkbox" id="qsClean"><span>${esc(L('重新应用前清理本工具之前生成的条目', 'Remove entries previously created by this tool'))}</span></label>
          <div class="form-hint">${esc(L('默认按 comment 幂等更新；勾选清理会删除带本工具标记的旧条目（LAN 地址与网桥除外）。', 'Default updates in place by comment; cleaning removes marked entries except LAN address/bridge.'))}</div>
        </div>

        <div class="qs-step-pane" data-qs-step="5">
          <div class="qs-pane-head"><span class="qs-pane-num">5</span><div><h2>${esc(L('预览与应用', 'Review & apply'))}</h2><p>${esc(L('检查生成的脚本，确认后再写入路由器', 'Review the generated script before writing'))}</p></div></div>
          <div class="qs-review-cards">
            <div class="qs-review-card"><small>${esc(L('上网方式', 'WAN'))}</small><b id="qsReviewWan">—</b></div>
            <div class="qs-review-card"><small>${esc(L('内网网段', 'LAN'))}</small><b id="qsReviewLan">—</b></div>
            <div class="qs-review-card"><small>${esc(L('命令数', 'Commands'))}</small><b><span id="qsSteps">—</span><em>${esc(L('条', 'cmds'))}</em></b></div>
          </div>
          <div class="qs-preview">
            <div class="qs-preview-head"><span>${esc(L('生成的 RouterOS 脚本', 'Generated RouterOS script'))}</span><span class="topo-hint" id="qsSummary">—</span></div>
            <div id="qsWarn" class="qs-warn" style="display:none"></div>
            <pre class="qs-code" id="qsScript">${esc(L('加载中…', 'Loading…'))}</pre>
            <div class="form-hint">${esc(L('预览密码已遮蔽；下载的 .rsc 与实际应用使用真实值。', 'Passwords masked in preview; real values used on download/apply.'))}</div>
          </div>
          <div class="qs-actions">
            <button class="btn" id="qsPreview" type="button">${esc(L('重新生成', 'Regenerate'))}</button>
            <button class="btn" id="qsDownload" type="button">${esc(L('下载 .rsc', 'Download .rsc'))}</button>
            <button class="btn primary" id="qsApply" type="button">${esc(L('一键应用', 'Apply now'))}</button>
          </div>
          <div id="qsResult"></div>
        </div>

        <div class="qs-wizard-nav">
          <button class="btn" id="qsStepPrev" type="button">← ${esc(L('上一步', 'Back'))}</button>
          <span class="qs-step-count" id="qsStepCount">1 / 5</span>
          <button class="btn primary" id="qsStepNext" type="button">${esc(L('下一步', 'Next'))} →</button>
        </div>
      </div>
        </div>
      </section>

      <section class="card qs-adv-card" id="qsAdvFold">
        <div class="card-head qs-adv-card-head">
          <div><h2 class="card-title">${esc(L('进阶配置', 'Advanced config'))}</h2>
            <div class="card-sub">${esc(L('fake-ip + 静态路由 · 多 WAN · VLAN · 源 NAT · 重拨 · 分组出口 · DDNS · DNS · 安全加固 · NTP · QoS 等 18 个模块', 'fake-ip + static route · multi-WAN · VLAN · NAT · redial · group exit · DDNS · DNS · security · NTP · QoS and more'))}</div></div>
          <span class="badge neutral">ADVANCED</span>
        </div>
        <div class="qs-adv-risk" role="alert">
          <svg class="i" aria-hidden="true"><use href="#i-alert"/></svg>
          <div>
            <b>${esc(L('⚠ 高风险操作 · 配置前请先备份', '⚠ HIGH RISK · BACK UP BEFORE APPLYING'))}</b>
            <div>${esc(L('进阶配置会修改路由器网络、防火墙、NAT 与 DNS 等核心设置，错误配置可能导致断网、设备失联或需重置路由器。下发前请务必先自行导出并留存配置备份，并确认可在 30 秒内物理接触设备。', 'Advanced templates change core network, firewall, NAT and DNS settings. A wrong setting can cut connectivity or require a factory reset. ALWAYS export and keep a config backup first, and make sure you can physically access the device within 30 seconds.'))}</div>
            <div>${esc(L('我已清楚进阶模式存在风险，因直接使用本功能造成的任何损失由使用者自行承担，作者不承担相应责任。', 'I understand these advanced templates are risky. Any loss caused by using them is the sole responsibility of the user; the author accepts no liability.'))}</div>
          </div>
        </div>
        <div class="qs-adv-body" id="qsAdvBody">
          <div class="qs-adv-stack">
            ${extraCardsHtml([TGW_MODULE, SUBEG_MODULE])}
            <article class="qs-adv-item" id="mwanTool" data-tone="blue">
              <button class="qs-adv-toggle" id="mwanToggle" type="button" aria-expanded="false" aria-controls="mwanBody">
                <span class="qs-adv-ico"><svg class="i" aria-hidden="true"><use href="#i-route"/></svg></span>
                <span class="qs-adv-title"><span class="qs-adv-kicker">${esc(L('出口 · 分流', 'Egress · steering'))}</span><b>${esc(L('多 WAN 负载均衡 + 策略路由分流', 'Multi-WAN load balancing + policy routing'))}</b><small>${esc(L('按标记分流 + 链路探测自动切换，不做 ECMP', 'Mark-based steering + probe failover, no ECMP'))}</small></span>
                <span class="qs-adv-chev" aria-hidden="true"><svg class="i"><use href="#i-chevron"/></svg></span>
              </button>
              <div class="qs-adv-panel" id="mwanBody" hidden>
                <div class="qs-field"><label>${esc(L('子模板', 'Sub-template'))}</label>
                  <label class="qs-check"><input type="radio" name="mwanMode" value="fixed" checked><span>${esc(L('固定分组分流：SSID / 网段 → 指定出口', 'Fixed groups: SSID / subnet → fixed exit'))}</span></label>
                  <label class="qs-check"><input type="radio" name="mwanMode" value="backup"><span>${esc(L('链路备份：主 WAN 断了自动切备用，恢复切回', 'Link backup: failover on primary down, failback on recovery'))}</span></label>
                </div>
                <div class="qs-adv-inline qs-adv-inline-2">
                  <div class="qs-field"><label>${esc(L('探测 IP', 'Probe host'))}</label><input type="text" id="mwanProbe" value="223.5.5.5"></div>
                  <div class="qs-field"><label>${esc(L('探测间隔 / 失败阈值', 'Interval / failure threshold'))}</label><div class="qs-adv-mini-grid"><input type="text" id="mwanInterval" value="10s"><input type="text" id="mwanFail" value="3" inputmode="numeric" aria-label="${esc(L('失败阈值', 'Failure threshold'))}"></div></div>
                </div>
                <div class="qs-adv-rows" id="mwanRows"></div>
                <div class="qs-adv-rowbtns"><button class="btn" id="mwanAdd" type="button">+ ${esc(L('添加分流规则', 'Add rule'))}</button></div>
                <div class="qs-adv-actions">
                  <button class="btn primary" id="mwanGen" type="button">${esc(L('生成脚本', 'Generate script'))}</button>
                  <span class="qs-adv-spacer"></span>
                  <button class="btn" id="mwanCopy" type="button" disabled>${esc(L('复制', 'Copy'))}</button>
                  <button class="btn" id="mwanApply" type="button" disabled>${esc(L('一键应用', 'Apply now'))}</button>
                  <button class="btn" id="mwanDl" type="button" disabled>${esc(L('下载 .rsc', 'Download .rsc'))}</button>
                </div>
                <div class="qs-out" id="mwanOutWrap" hidden>
                  <div class="qs-out-head"><span>${esc(L('RouterOS 脚本', 'RouterOS script'))}</span><span class="badge info">7.x</span></div>
                  <pre class="qs-code qs-adv-out" id="mwanOut"></pre>
                </div>
                <div class="qs-adv-note">${esc(L('按 mark-routing 分流，不使用 ECMP（同会话不会跳 IP）；出口可选物理 WAN 或已有 SOCKS 链式标记，可二选一 / 混合。生成后手动执行。', 'Steer by mark-routing, never ECMP (no IP flip within a session). Exit can be a physical WAN or an existing SOCKS chain mark; mix or match. Run the script manually.'))}</div>
              </div>
            </article>
            <article class="qs-adv-item" id="vlanTool" data-tone="teal">
              <button class="qs-adv-toggle" id="vlanToggle" type="button" aria-expanded="false" aria-controls="vlanBody">
                <span class="qs-adv-ico"><svg class="i" aria-hidden="true"><use href="#i-globe"/></svg></span>
                <span class="qs-adv-title"><span class="qs-adv-kicker">${esc(L('网络 · 隔离', 'Network · isolation'))}</span><b>${esc(L('VLAN + SSID 隔离', 'VLAN + SSID isolation'))}</b><small>${esc(L('多 WiFi 独立网段，组间完全隔离', 'Independent subnets per WiFi group, fully isolated'))}</small></span>
                <span class="qs-adv-chev" aria-hidden="true"><svg class="i"><use href="#i-chevron"/></svg></span>
              </button>
              <div class="qs-adv-panel" id="vlanBody" hidden>
                <div class="qs-adv-inline qs-adv-inline-2">
                  <div class="qs-field"><label>${esc(L('上联 / Trunk 接口', 'Trunk interface'))}</label><input type="text" id="vlanTrunk" value="ether2"></div>
                  <div class="qs-field"><label>DNS</label><input type="text" id="vlanDns" value="223.5.5.5"></div>
                </div>
                <div class="qs-adv-rows" id="vlanRows"></div>
                <div class="qs-adv-rowbtns"><button class="btn" id="vlanAdd" type="button">+ ${esc(L('添加 VLAN', 'Add VLAN'))}</button></div>
                <label class="qs-check"><input type="checkbox" id="vlanIsolate" checked><span>${esc(L('禁止 VLAN 间互通', 'Block inter-VLAN traffic'))}</span></label>
                <label class="qs-check"><input type="checkbox" id="vlanMgmt" checked><span>${esc(L('允许访问路由器管理口', 'Allow router management access'))}</span></label>
                <div class="qs-field"><label>${esc(L('管理口 IP', 'Management IP'))}</label><input type="text" id="vlanMgmtIp" value="192.168.88.1"><div class="form-hint">${esc(L('放行规则会插在隔离规则之前；不填则跳过放行。', 'Allow rules are inserted before isolation rules; skipped if empty.'))}</div></div>
                <div class="qs-adv-actions">
                  <button class="btn primary" id="vlanGen" type="button">${esc(L('生成脚本', 'Generate script'))}</button>
                  <span class="qs-adv-spacer"></span>
                  <button class="btn" id="vlanCopy" type="button" disabled>${esc(L('复制', 'Copy'))}</button>
                  <button class="btn" id="vlanApply" type="button" disabled>${esc(L('一键应用', 'Apply now'))}</button>
                  <button class="btn" id="vlanDl" type="button" disabled>${esc(L('下载 .rsc', 'Download .rsc'))}</button>
                </div>
                <div class="qs-out" id="vlanOutWrap" hidden>
                  <div class="qs-out-head"><span>${esc(L('RouterOS 脚本', 'RouterOS script'))}</span><span class="badge">7.x</span></div>
                  <pre class="qs-code qs-adv-out" id="vlanOut"></pre>
                </div>
                <div class="qs-adv-note">${esc(L('VLAN 网段自动打路由标记，可对接 SOCKS 出口；瘦 AP 只需在 AP 侧把 SSID 打相同 VLAN ID。', 'VLAN subnets are auto-marked for routing and can use a SOCKS exit; for thin APs, tag the SSID with the same VLAN ID on the AP.'))}</div>
              </div>
            </article>
            <article class="qs-adv-item" id="snatTool" data-tone="violet">
              <button class="qs-adv-toggle" id="snatToggle" type="button" aria-expanded="false" aria-controls="snatBody">
                <span class="qs-adv-ico"><svg class="i" aria-hidden="true"><use href="#i-shield"/></svg></span>
                <span class="qs-adv-title"><span class="qs-adv-kicker">${esc(L('NAT · 映射', 'NAT · mapping'))}</span><b>${esc(L('源 NAT 伪装精细化控制', 'Fine-grained source NAT control'))}</b><small>${esc(L('固定公网 IP 出口 · MSS 修复 · UDP 会话保持', 'Fixed public IP exit · MSS fix · UDP persistence'))}</small></span>
                <span class="qs-adv-chev" aria-hidden="true"><svg class="i"><use href="#i-chevron"/></svg></span>
              </button>
              <div class="qs-adv-panel" id="snatBody" hidden>
                <div class="qs-adv-rows" id="snatRows"></div>
                <div class="qs-adv-rowbtns"><button class="btn" id="snatAdd" type="button">+ ${esc(L('添加映射', 'Add mapping'))}</button></div>
                <label class="qs-check"><input type="checkbox" id="snatNoRandom" checked><span>${esc(L('禁用端口随机化（src-nat 保留源端口，不用 masquerade）', 'Disable port randomization (src-nat keeps source port, no masquerade)'))}</span></label>
                <label class="qs-check"><input type="checkbox" id="snatMssFix"><span>${esc(L('一键修复 MSS（游戏 / UDP 丢包卡顿）', 'One-click MSS fix (game / UDP packet loss)'))}</span></label>
                <div class="qs-field"><label>${esc(L('全局 TCP MSS 值', 'Global TCP MSS'))}</label><input type="text" id="snatMss" value="1352" inputmode="numeric"><div class="form-hint">${esc(L('PPPoE 常用 1352；上面单行规则里填了 MSS 则只对该网段生效。', 'PPPoE typically uses 1352; a per-row MSS overrides for that subnet only.'))}</div></div>
                <div class="qs-adv-actions">
                  <button class="btn primary" id="snatGen" type="button">${esc(L('生成脚本', 'Generate script'))}</button>
                  <span class="qs-adv-spacer"></span>
                  <button class="btn" id="snatCopy" type="button" disabled>${esc(L('复制', 'Copy'))}</button>
                  <button class="btn" id="snatApply" type="button" disabled>${esc(L('一键应用', 'Apply now'))}</button>
                  <button class="btn" id="snatDl" type="button" disabled>${esc(L('下载 .rsc', 'Download .rsc'))}</button>
                </div>
                <div class="qs-out" id="snatOutWrap" hidden>
                  <div class="qs-out-head"><span>${esc(L('RouterOS 脚本', 'RouterOS script'))}</span><span class="badge">7.x</span></div>
                  <pre class="qs-code qs-adv-out" id="snatOut"></pre>
                </div>
                <div class="qs-adv-note">${esc(L('多公网 IP 场景：不同设备组绑定不同公网 IP，而不是随机；MSS 修复可单独勾选。脚本需手动执行。', 'With multiple public IPs, bind each device group to a fixed IP instead of random; MSS fix can be toggled on its own. Run the script manually.'))}</div>
              </div>
            </article>
            <article class="qs-adv-item" id="redialTool" data-tone="amber">
              <button class="qs-adv-toggle" id="redialToggle" type="button" aria-expanded="false" aria-controls="redialBody">
                <span class="qs-adv-ico"><svg class="i" aria-hidden="true"><use href="#i-refresh"/></svg></span>
                <span class="qs-adv-title"><span class="qs-adv-kicker">${esc(L('自动化 · 拨号', 'Automation · dial-up'))}</span><b>${esc(L('自动重拨 + 定时换 IP', 'Auto-redial + scheduled IP change'))}</b><small>${esc(L('PPPoE 宽带池 · 定时重拨 · 失败重试 · 冷却', 'PPPoE pool · scheduled redial · retry · cooldown'))}</small></span>
                <span class="qs-adv-chev" aria-hidden="true"><svg class="i"><use href="#i-chevron"/></svg></span>
              </button>
              <div class="qs-adv-panel" id="redialBody" hidden>
                <div class="qs-adv-inline qs-adv-inline-2">
                  <div class="qs-field"><label>${esc(L('PPPoE 接口', 'PPPoE interface'))}</label><input type="text" id="redialIface" value="pppoe-out1"></div>
                  <div class="qs-field"><label>${esc(L('探测 IP / 间隔', 'Probe host / interval'))}</label><div class="qs-adv-mini-grid"><input type="text" id="redialProbe" value="223.5.5.5"><input type="text" id="redialProbeInterval" value="30s"></div></div>
                </div>
                <div class="qs-field"><label>${esc(L('定时周期', 'Schedule'))}</label>
                  <label class="qs-check"><input type="radio" name="redialCycle" value="4h" checked><span>4h</span></label>
                  <label class="qs-check"><input type="radio" name="redialCycle" value="6h"><span>6h</span></label>
                  <label class="qs-check"><input type="radio" name="redialCycle" value="12h"><span>12h</span></label>
                  <label class="qs-check"><input type="radio" name="redialCycle" value="custom"><span>${esc(L('自定义', 'Custom'))}</span></label>
                  <input type="text" id="redialCustom" value="6h" placeholder="6h">
                </div>
                <div class="qs-adv-inline qs-adv-inline-2">
                  <div class="qs-field"><label>${esc(L('重拨冷却（秒）', 'Cooldown (seconds)'))}</label><input type="text" id="redialCool" value="30" inputmode="numeric"></div>
                  <div class="qs-field"><label>${esc(L('失败重试次数', 'Retry count'))}</label><input type="text" id="redialRetry" value="3" inputmode="numeric"></div>
                </div>
                <div class="qs-field"><label>${esc(L('需刷新的路由标记（逗号分隔）', 'Routing marks to refresh (comma-separated)'))}</label><input type="text" id="redialMarks" value="rc_wan1,rc_wan2" placeholder="rc_wan1,rc_wan2"><div class="form-hint">${esc(L('重拨后自动同步这些标记路由的网关，对应 WiFi / 设备组自动切到新 IP。', 'After redial, gateway of these marked routes is synced so WiFi / device groups switch to the new IP automatically.'))}</div></div>
                <div class="qs-field"><label>${esc(L('通知 Webhook（可选）', 'Notification webhook (optional)'))}</label><input type="text" id="redialWebhook" value="" placeholder="https://..."><div class="form-hint">${esc(L('填写后重拨成功 / 失败会推送；留空则写系统日志。', 'If set, redial success/failure is pushed; otherwise logged to the system log.'))}</div></div>
                <div class="qs-adv-actions">
                  <button class="btn primary" id="redialGen" type="button">${esc(L('生成脚本', 'Generate script'))}</button>
                  <span class="qs-adv-spacer"></span>
                  <button class="btn" id="redialCopy" type="button" disabled>${esc(L('复制', 'Copy'))}</button>
                  <button class="btn" id="redialApply" type="button" disabled>${esc(L('一键应用', 'Apply now'))}</button>
                  <button class="btn" id="redialDl" type="button" disabled>${esc(L('下载 .rsc', 'Download .rsc'))}</button>
                </div>
                <div class="qs-out" id="redialOutWrap" hidden>
                  <div class="qs-out-head"><span>${esc(L('RouterOS 脚本', 'RouterOS script'))}</span><span class="badge">7.x</span></div>
                  <pre class="qs-code qs-adv-out" id="redialOut"></pre>
                </div>
                <div class="qs-adv-note">${esc(L('生成的是 RouterOS script + scheduler + netwatch，手动执行后生效；重拨期间网络会短暂中断。', 'Generates RouterOS scripts, scheduler and netwatch; takes effect after manual execution; network briefly drops during redial.'))}</div>
              </div>
            </article>
            <article class="qs-adv-item" id="sgTool" data-tone="blue">
              <button class="qs-adv-toggle" id="sgToggle" type="button" aria-expanded="false" aria-controls="sgBody">
                <span class="qs-adv-ico"><svg class="i" aria-hidden="true"><use href="#i-route"/></svg></span>
                <span class="qs-adv-title"><span class="qs-adv-kicker">${esc(L('出口 · Socks', 'Egress · Socks'))}</span><b>${esc(L('分组独立 Socks 出口（有线/无线通用）', 'Per-group independent Socks exit (wired/wireless)'))}</b><small>${esc(L('WiFi / 外接AP / 有线LAN口 / Trunk VLAN → 独立网段 + 独立出口 IP + 组间隔离', 'WiFi / AP / LAN port / Trunk VLAN → separate subnet + exit IP + isolation'))}</small></span>
                <span class="qs-adv-chev" aria-hidden="true"><svg class="i"><use href="#i-chevron"/></svg></span>
              </button>
              <div class="qs-adv-panel" id="sgBody" hidden>
                <div class="qs-adv-note" style="margin-top:2px">${esc(L('功能说明：支持 ROS 自带 WiFi、外接 AP、独立有线网口、Trunk VLAN；每一组独立网段隔离，同组设备共用一个 Socks5 出口 IP，不同分组出口 IP 不同。底层是「接入载体 → 网段 → 路由标记 → Socks5」，有线无线一套逻辑。', 'Supports ROS WiFi, external AP, dedicated LAN port and Trunk VLAN; each group gets an isolated subnet and a shared Socks5 exit IP. Wired and wireless share one steering engine.'))}</div>
                <div class="sg-global">
                  <div class="qs-adv-inline qs-adv-inline-2">
                    <div class="qs-field"><label>${esc(L('默认 DNS（分组留空时继承）', 'Default DNS'))}</label><input type="text" id="sgDns" value="223.5.5.5"></div>
                    <div class="qs-field"><label>${esc(L('WiFi VLAN 承载网桥', 'Bridge for WiFi VLANs'))}</label><input type="text" id="sgBridge" value="bridge"></div>
                  </div>
                  <div class="qs-adv-inline qs-adv-inline-2">
                    <div class="qs-field"><label>${esc(L('节点探测 IP / 间隔', 'Probe host / interval'))}</label><div class="qs-adv-mini-grid"><input type="text" id="sgProbe" value="223.5.5.5"><input type="text" id="sgProbeInterval" value="30s"></div></div>
                    <div class="qs-field"><label>${esc(L('全局开关', 'Global switches'))}</label>
                      <label class="qs-check"><input type="checkbox" id="sgIsolate" checked><span>${esc(L('组间隔离（默认开）', 'Isolate groups (on)'))}</span></label>
                      <label class="qs-check"><input type="checkbox" id="sgSession" checked><span>${esc(L('会话保持（游戏必开）', 'Session keep-alive'))}</span></label>
                    </div>
                  </div>
                </div>
                <div class="qs-adv-map-head"><span>${esc(L('分组列表（一行 = 一组 = 一个出口 IP）', 'Groups (one row = one group = one exit IP)'))}</span><span class="card-sub" id="sgCount"></span></div>
                <div class="qs-adv-rows" id="sgRows"></div>
                <div class="qs-adv-rowbtns"><button class="btn" id="sgAdd" type="button">+ ${esc(L('添加分组', 'Add group'))}</button></div>
                <div class="sg-csv">
                  <div class="qs-field"><label>${esc(L('批量导入 CSV（粘贴内容，点导入；列顺序见占位符）', 'Bulk import CSV (paste then import; column order below)'))}</label>
                    <textarea class="qs-adv-textarea" id="sgCsv" rows="3" spellcheck="false" placeholder="${esc(L('名称,接入类型,绑定网口,VLAN,网段,DHCP起止,DNS,Socks地址,端口,账号,密码,故障备用,组间隔离,流量模式,名单,MSS,MAC,限速,启用', 'name,type,iface,vlan,cidr,dhcp,dns,socks,port,user,pass,failover,isolate,traffic,list,mss,mac,limit,enabled'))}&#10;游戏组A,trunk,ether2,10,192.168.10.0/24,192.168.10.10-192.168.10.200,,10.0.0.5,1080,,,,是,all,,1420,,,是"></textarea></div>
                  <button class="btn" id="sgCsvImport" type="button">${esc(L('导入 CSV', 'Import CSV'))}</button>
                </div>
                <div class="qs-adv-actions">
                  <button class="btn primary" id="sgGen" type="button">${esc(L('生成脚本', 'Generate script'))}</button>
                  <span class="qs-adv-spacer"></span>
                  <button class="btn" id="sgCopy" type="button" disabled>${esc(L('复制', 'Copy'))}</button>
                  <button class="btn" id="sgApply" type="button" disabled>${esc(L('一键应用', 'Apply now'))}</button>
                  <button class="btn" id="sgDl" type="button" disabled>${esc(L('下载 .rsc', 'Download .rsc'))}</button>
                </div>
                <div class="qs-out" id="sgOutWrap" hidden>
                  <div class="qs-out-head"><span>${esc(L('RouterOS 脚本', 'RouterOS script'))}</span><span class="badge info">7.x</span></div>
                  <pre class="qs-code qs-adv-out" id="sgOut"></pre>
                </div>
                <div class="qs-adv-note">${esc(L('⚠ 风险：原生 socksify 主要支持 TCP，UDP 游戏（模拟器/手游）需 redsocks 旁挂；独立 LAN 口模式会把该网口从原 LAN 划走，其下设备会断网重连。所有规则统一注释 #webui-studio-group-socks，可精准删除单组。', 'Warning: native socksify mainly handles TCP; UDP games need a redsocks sidecar. Dedicated LAN port mode removes that port from the original LAN. All rules carry #webui-studio-group-socks for precise per-group removal.'))}</div>
              </div>
            </article>
            ${extraCardsHtml(ALL_EXTRA.filter((m) => m.id !== 'tgw' && m.id !== 'subeg'))}
          </div>
        </div>
      </section>`);

    /* 接入类型卡片 → 同步隐藏的 select（collect 依赖 qsMode） */
    document.querySelectorAll('input[name="qsModeRadio"]').forEach((r) => {
      r.onchange = () => { const m = $('qsMode'); if (m) { m.value = r.value; m.dispatchEvent(new Event('change')); } };
    });
    /* LAN 二选一切换 */
    document.querySelectorAll('input[name="qsLanMode"]').forEach((r) => {
      r.onchange = () => { toggleLanMode(); schedulePreview(); };
    });
    toggleLanMode();
    /* 接口组合控件：点 ▾ 展开菜单，点选项填入；点外部收起 */
    const closeMenus = () => document.querySelectorAll('[data-combo-menu]').forEach((m) => { m.hidden = true; });
    const toggleCombo = (menu) => {
      if (!menu) return;
      const willOpen = menu.hidden;
      closeMenus();
      menu.hidden = !willOpen;
    };
    document.querySelectorAll('[data-combo-btn]').forEach((btn) => {
      btn.onclick = (e) => {
        e.preventDefault(); e.stopPropagation();
        toggleCombo(document.querySelector(`[data-combo-menu="${btn.dataset.comboBtn}"]`));
      };
    });
    /* 点击整个输入框即可展开下拉（箭头太小不易点中）；可输入的接口框仍保留键盘输入 */
    document.querySelectorAll('.qs-combo').forEach((combo) => {
      const input = combo.querySelector('input[type=text]');
      if (!input) return;
      input.addEventListener('click', (e) => {
        const menu = combo.querySelector('[data-combo-menu]');
        if (!menu || !menu.hidden) return;
        e.preventDefault(); e.stopPropagation();
        toggleCombo(menu);
      });
    });
    document.querySelectorAll('[data-combo-menu]').forEach((menu) => {
      menu.onclick = (e) => {
        const opt = e.target.closest('[data-val]'); if (!opt) return;
        const input = $(menu.dataset.comboMenu);
        if (input) {
          input.value = opt.dataset.label !== undefined ? opt.dataset.label : opt.dataset.val;
          input.setAttribute('data-combo-value', opt.dataset.val);
          menu.querySelectorAll('.qs-combo-opt').forEach((x) => x.classList.toggle('selected', x === opt));
          input.dispatchEvent(new Event('input'));
          input.dispatchEvent(new Event('change'));   // 触发 toggleMode 等联动（DNS 选自定义要显示输入框）
        }
        menu.hidden = true;
      };
    });
    if (!window.__qsComboDocBound) {
      window.__qsComboDocBound = true;
      document.addEventListener('click', (e) => { if (!e.target.closest('.qs-combo')) closeMenus(); });
    }
    /* 一键配置：顶部主卡片展开收起；进阶设置内的两张子卡各自独立展开收起 */
    const setQsFold = (card, open) => {
      if (!card) return;
      const head = card.querySelector('.qs-fold-head');
      const body = card.querySelector('.qs-fold-body');
      card.classList.toggle('open', open);
      if (body) body.hidden = !open;
      if (head) head.setAttribute('aria-expanded', open ? 'true' : 'false');
    };
    ['qsMainFold'].forEach((id) => {
      const card = $(id); if (!card) return;
      const head = card.querySelector('.qs-fold-head'); if (!head) return;
      const toggle = (e) => {
        if (e.target.closest('button, a, input, select, label, summary')) return;
        setQsFold(card, !card.classList.contains('open'));
      };
      head.onclick = toggle;
      head.onkeydown = (e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        if (e.target.closest('button, a, input, select, label, summary')) return;
        e.preventDefault();
        toggle(e);
      };
    });
    [['mwanToggle', 'mwanBody'], ['vlanToggle', 'vlanBody'], ['snatToggle', 'snatBody'], ['redialToggle', 'redialBody'], ['sgToggle', 'sgBody']].forEach(([btnId, bodyId]) => {
      const btn = $(btnId), body = $(bodyId), tool = btn && btn.closest('.qs-adv-item');
      if (!btn || !body) return;
      btn.onclick = () => {
        const open = btn.getAttribute('aria-expanded') !== 'true';
        btn.setAttribute('aria-expanded', open ? 'true' : 'false');
        body.hidden = !open;
        if (tool) tool.classList.toggle('open', open);
        if (typeof window.__qsArrangeAdv === 'function') window.__qsArrangeAdv();
      };
    });
    /* 步骤导航 */
    document.querySelectorAll('.qs-step-tab').forEach((tab) => { tab.onclick = () => goStep(Number(tab.dataset.qsStep)); });
    $('qsStepPrev').onclick = () => goStep(currentStep - 1);
    $('qsStepNext').onclick = () => goStep(currentStep + 1);

    bindAdvancedTools();

    $('qsMode').onchange = () => { toggleMode(); schedulePreview(); };
    $('qsDnsForClients').onchange = () => { toggleMode(); schedulePreview(); };
    $('qsForm').querySelectorAll('input,select').forEach((el) => {
      el.addEventListener('input', schedulePreview);
      el.addEventListener('change', schedulePreview);
    });
    $('qsPreview').onclick = refreshPreview;
    $('qsDownload').onclick = downloadScript;
    $('qsApply').onclick = apply;
    loadInterfaces();
    currentStep = 1; goStep(1);
    refreshPreview();
  };
})();
