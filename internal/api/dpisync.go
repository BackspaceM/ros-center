package api

import (
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"net/netip"
	"sort"
	"strings"
	"time"

	"github.com/backspacem/ros-center-go/internal/dpi"
	"github.com/backspacem/ros-center-go/internal/routeros"
)

const (
	dpiIPFIXPort        = "2055"
	dpiTZSPPort         = "37008"
	routerDstKey        = "router_setup_dst"
	routerAutoSetupKey  = "router_auto_setup"
)

// routerAutoSetupEnabled 与 dpi.Service.RouterAutoSetupEnabled 共用同一设置键：
// 默认开启；设为 "0" 后停止一切向 RouterOS 自动下发 / 校正采集配置的行为。
func (s *Server) routerAutoSetupEnabled() bool {
	if s.cfg.DPI == nil || s.cfg.DPI.DB == nil {
		return false
	}
	v, ok := s.cfg.DPI.DB.GetSetting(routerAutoSetupKey)
	if !ok {
		return true
	}
	t := strings.ToLower(strings.TrimSpace(v))
	return t != "0" && t != "false" && t != "off"
}

// 定期把路由器上的 DHCP 租约 / ARP / IPv6 邻居同步进 DPI 终端库，
// 用于展示设备主机名与内网地址（IPv4 + ULA IPv6）；
// 同时每 10 分钟按保存的采集端地址校正一次 RouterOS 流量采集配置。
func (s *Server) startDPIHostSync() {
	if s.cfg.DPI == nil {
		return
	}
	go func() {
		time.Sleep(20 * time.Second)
		for i := 0; ; i++ {
			s.syncDPIHostsOnce()
			if i%10 == 0 {
				s.reconcileRouterSetup()
			}
			time.Sleep(60 * time.Second)
		}
	}()
}

func (s *Server) dpiTargetDevice() *device {
	reg := s.loadDevices()
	devs := reg.list()
	var d *device
	for i := range devs {
		if devs[i].ID == reg.activeID {
			d = &devs[i]
			break
		}
	}
	if d == nil {
		for i := range devs {
			if devs[i].Enabled {
				d = &devs[i]
				break
			}
		}
	}
	if d == nil || d.Demo || !d.Enabled {
		return nil
	}
	return d
}

func (s *Server) syncDPIHostsOnce() {
	d := s.dpiTargetDevice()
	if d == nil {
		return
	}
	c, err := s.deviceClient(d)
	if err != nil {
		return
	}
	s.syncDPIWANAddrs(c)
	leases, err1 := execRows(c, "/ip/dhcp-server/lease")
	arp, err2 := execRows(c, "/ip/arp")
	neigh, err3 := execRows(c, "/ipv6/neighbor")
	if err1 != nil || err2 != nil || err3 != nil {
		return // 任一来源失败就保持上一份数据，避免把名字 / 地址清空
	}
	byMac := map[string]*dpi.RouterHost{}
	var order []string
	add := func(mac, name, addr string) {
		mk, ok := dpi.NormMAC(mac)
		if !ok {
			return
		}
		h := byMac[mk]
		if h == nil {
			h = &dpi.RouterHost{Host: mk}
			byMac[mk] = h
			order = append(order, mk)
		}
		if name != "" {
			h.Hostname = strings.TrimSpace(name)
		}
		if a, ok := dpi.NormIP(addr); ok {
			h.Addrs = append(h.Addrs, a)
		}
	}
	for _, row := range leases {
		st := strings.ToLower(strV(row, "status"))
		if st != "" && st != "bound" && st != "waiting" {
			continue
		}
		add(strV(row, "mac-address"), strV(row, "host-name"), strV(row, "address"))
	}
	for _, row := range arp {
		add(strV(row, "mac-address"), "", strV(row, "address"))
	}
	for _, row := range neigh {
		add(strV(row, "mac-address"), "", strV(row, "address"))
	}
	list := make([]dpi.RouterHost, 0, len(order))
	for _, k := range order {
		list = append(list, *byMac[k])
	}
	if err := s.cfg.DPI.IngestRouterHosts(list); err != nil {
		log.Printf("[dpi-sync] 写入终端信息失败: %v", err)
	}
}

// syncDPIWANAddrs 识别路由器 WAN 侧（默认路由出口）的接口地址并交给 DPI 引擎排除：
// 光猫 / 运营商 CGNAT 下发的 WAN 地址常落在私网段，默认 LAN 网段会误把它当成终端统计。
func (s *Server) syncDPIWANAddrs(c *routeros.Client) {
	routes, err := execRows(c, "/ip/route")
	if err != nil {
		return
	}
	addrs, err := execRows(c, "/ip/address")
	if err != nil {
		return
	}
	routes6, _ := execRows(c, "/ipv6/route")
	addrs6, _ := execRows(c, "/ipv6/address")

	ifaces := map[string]bool{}
	collect := func(gw string) {
		gw = strings.TrimSpace(gw)
		if gw == "" {
			return
		}
		if i := strings.IndexByte(gw, '%'); i >= 0 {
			if face := strings.TrimSpace(gw[i+1:]); face != "" {
				ifaces[face] = true
			}
			gw = strings.TrimSpace(gw[:i])
		}
		gwIP, perr := netip.ParseAddr(gw)
		if perr != nil {
			ifaces[gw] = true // 点到点链路（PPPoE 等）的网关直接是接口名
			return
		}
		if gwIP.IsUnspecified() {
			return
		}
		for _, a := range addrs {
			if pfx, e := netip.ParsePrefix(strings.TrimSpace(strV(a, "address"))); e == nil && pfx.Contains(gwIP) {
				ifaces[strV(a, "interface")] = true
			}
		}
	}
	active := func(r map[string]string) bool {
		return !strings.EqualFold(strV(r, "disabled"), "true") && !strings.EqualFold(strV(r, "active"), "false")
	}
	for _, r := range routes {
		if strings.TrimSpace(strV(r, "dst-address")) != "0.0.0.0/0" || !active(r) {
			continue
		}
		for _, gw := range strings.Split(strV(r, "gateway"), ",") {
			collect(gw)
		}
	}
	for _, r := range routes6 {
		if strings.TrimSpace(strV(r, "dst-address")) != "::/0" || !active(r) {
			continue
		}
		for _, gw := range strings.Split(strV(r, "gateway"), ",") {
			collect(gw)
		}
	}
	if len(ifaces) == 0 {
		return
	}
	ips := map[string]bool{}
	take := func(rows []map[string]string) {
		for _, a := range rows {
			if ifaces[strV(a, "interface")] && !strings.EqualFold(strV(a, "disabled"), "true") {
				if ip, _, ok := strings.Cut(strings.TrimSpace(strV(a, "address")), "/"); ok && ip != "" {
					ips[ip] = true
				}
			}
		}
	}
	take(addrs)
	take(addrs6)
	out := make([]string, 0, len(ips))
	for ip := range ips {
		out = append(out, ip)
	}
	sort.Strings(out)
	s.cfg.DPI.SetWANExclude(out)
}

// ---- RouterOS 流量采集自动接入 ----

func execTrap(c *routeros.Client, words ...string) error {
	reply, err := c.Exec(words...)
	if err != nil {
		return err
	}
	if reply.Type == "trap" {
		return apiError(reply.Message)
	}
	return nil
}

// normalizeDPIDst 校验设备级手动采集目标：留空表示自动推断；
// 非空必须是 RouterOS 可达的 IPv4（RouterOS 的 traffic-flow / sniff-target 不支持域名）。
func normalizeDPIDst(raw string) (string, error) {
	dst := strings.TrimSpace(raw)
	if dst == "" {
		return "", nil
	}
	a, err := netip.ParseAddr(dst)
	if err != nil || !a.Is4() || a.IsLoopback() || a.IsUnspecified() ||
		a.IsMulticast() || a.IsLinkLocalUnicast() {
		return "", fmt.Errorf("采集目标必须是 RouterOS 可达的 IPv4，不支持域名、回环或链路本地地址")
	}
	return a.String(), nil
}

// reconcileRouterSetup 后台幂等校正 RouterOS 采集配置：
//   - 对每台设置了手动采集目标的设备，逐台按各自的目标下发；
//   - 未设置手动目标的活跃设备，仍按保存的自动地址校正（过滤回环地址）。
func (s *Server) reconcileRouterSetup() {
	if s.cfg.DPI == nil || !s.routerAutoSetupEnabled() {
		return
	}
	devs := s.loadDevices().list()
	manual := map[string]bool{}
	for i := range devs {
		d := &devs[i]
		if d.DPIDst == "" || !d.Enabled || d.Demo {
			continue
		}
		manual[d.ID] = true
		if actions, err := s.applyRouterDPIConfigForDevice(d, d.DPIDst); err != nil {
			log.Printf("[dpi-setup] 设备 %s 手动采集目标下发失败: %v", d.Name, err)
		} else if len(actions) > 0 {
			log.Printf("[dpi-setup] 设备 %s 采集配置已更新: %s", d.Name, strings.Join(actions, "；"))
		}
	}
	dst, ok := s.cfg.DPI.DB.GetSetting(routerDstKey)
	if !ok || strings.TrimSpace(dst) == "" {
		return
	}
	clean, ok := dpi.ResolveSetupDst(dst, s.cfg.DPI.LANIP)
	if !ok {
		return
	}
	active := s.dpiTargetDevice()
	if active == nil || manual[active.ID] {
		return
	}
	actions, err := s.applyRouterDPIConfigForDevice(active, clean)
	if err != nil {
		if err.Error() != "没有可用的 RouterOS 设备" {
			log.Printf("[dpi-setup] 自动接入校正失败: %v", err)
		}
		return
	}
	if len(actions) > 0 {
		log.Printf("[dpi-setup] 已自动完成 RouterOS 采集配置: %s", strings.Join(actions, "；"))
	}
}

// applyRouterDPIConfig 供 DPI 自动接入回调使用；设备设置了手动采集目标时优先手动值，
// 防止前端自动推断的地址覆盖用户配置。
func (s *Server) applyRouterDPIConfig(dst string) ([]string, error) {
	if !s.routerAutoSetupEnabled() {
		return nil, nil
	}
	d := s.dpiTargetDevice()
	if d == nil {
		return nil, apiError("没有可用的 RouterOS 设备")
	}
	if d.DPIDst != "" {
		dst = d.DPIDst
	}
	return s.applyRouterDPIConfigForDevice(d, dst)
}

// applyRouterDPIConfigForDevice 在指定 RouterOS 上幂等创建流量采集：
// IPv4/IPv6 traffic-flow（IPFIX → 本机端口）、DNS/SNI 嗅探 mangle 规则（TZSP → 本机端口），
// 并给 FastTrack 规则加上 connection-bytes=10000-0：握手前 10KB 不走 FastTrack，
// 否则 SNI/DNS 嗅探拿不到连接开头的握手包。
// 已存在的配置不会重复添加；返回本次实际执行的变更描述。
func (s *Server) applyRouterDPIConfigForDevice(d *device, dst string) ([]string, error) {
	c, err := s.deviceClient(d)
	if err != nil {
		return nil, err
	}
	var actions []string

	// IPv4 流量采集
	if rows, err := execRows(c, "/ip/traffic-flow"); err == nil && len(rows) > 0 {
		r := rows[0]
		en := strings.ToLower(strV(r, "enabled"))
		ifaces := strings.TrimSpace(strV(r, "interfaces"))
		active := strings.TrimSpace(strV(r, "active-flow-timeout"))
		inactive := strings.TrimSpace(strV(r, "inactive-flow-timeout"))
		if (en != "yes" && en != "true") || !strings.EqualFold(ifaces, "all") ||
			active != "1m" || inactive != "15s" {
			if err := execTrap(c, "/ip/traffic-flow/set", "=enabled=yes", "=interfaces=all",
				"=active-flow-timeout=1m", "=inactive-flow-timeout=15s"); err != nil {
				return actions, err
			}
			actions = append(actions, "校正 IPv4 流量采集参数")
		}
	} else if err != nil {
		return actions, err
	}
	if added, err := ensureFlowTarget(c, "/ip/traffic-flow/target", dst, false); err != nil {
		return actions, err
	} else if added {
		actions = append(actions, "添加 IPv4 IPFIX 目标 → "+dst+":"+dpiIPFIXPort)
	}
	n, err := ensureSniffRules(c, "/ip/firewall/mangle", dst, false)
	if err != nil {
		return actions, err
	}
	if n > 0 {
		actions = append(actions, "添加 DNS/SNI 嗅探规则 ×"+itoa(n))
	}
	if n, err := ensureFastTrackException(c, "/ip/firewall/filter", false); err != nil {
		return actions, err
	} else if n > 0 {
		actions = append(actions, "FastTrack 放行首包 ×"+itoa(n))
	}

	// IPv6 采集（设备不支持时静默跳过，不影响 IPv4 结果）
	if rows, err := execRows(c, "/ipv6/traffic-flow"); err == nil && len(rows) > 0 {
		r := rows[0]
		en := strings.ToLower(strV(r, "enabled"))
		ifaces := strings.TrimSpace(strV(r, "interfaces"))
		active := strings.TrimSpace(strV(r, "active-flow-timeout"))
		inactive := strings.TrimSpace(strV(r, "inactive-flow-timeout"))
		if (en != "yes" && en != "true") || !strings.EqualFold(ifaces, "all") ||
			active != "1m" || inactive != "15s" {
			if err := execTrap(c, "/ipv6/traffic-flow/set", "=enabled=yes", "=interfaces=all",
				"=active-flow-timeout=1m", "=inactive-flow-timeout=15s"); err == nil {
				actions = append(actions, "校正 IPv6 流量采集参数")
			}
		}
	}
	if added, _ := ensureFlowTarget(c, "/ipv6/traffic-flow/target", dst, true); added {
		actions = append(actions, "添加 IPv6 IPFIX 目标 → "+dst+":"+dpiIPFIXPort)
	}
	if n, _ := ensureSniffRules(c, "/ipv6/firewall/mangle", dst, true); n > 0 {
		actions = append(actions, "添加 IPv6 DNS/SNI 嗅探规则 ×"+itoa(n))
	}
	if n, _ := ensureFastTrackException(c, "/ipv6/firewall/filter", true); n > 0 {
		actions = append(actions, "IPv6 FastTrack 放行首包 ×"+itoa(n))
	}
	return actions, nil
}

// ensureFastTrackException 给已有的 fasttrack-connection 规则加
// connection-bytes=10000-0：连接前 10KB 不加速，保证握手包能被 TZSP 镜像到。
// 不新建规则；找不到规则时静默跳过。
func ensureFastTrackException(c *routeros.Client, base string, tolerant bool) (int, error) {
	rows, err := execRows(c, base)
	if err != nil {
		if tolerant {
			return 0, nil
		}
		return 0, err
	}
	changed := 0
	for _, r := range rows {
		if strV(r, "action") != "fasttrack-connection" {
			continue
		}
		if strings.TrimSpace(strV(r, "connection-bytes")) == "10000-0" {
			continue
		}
		id := strV(r, ".id")
		if id == "" {
			continue
		}
		if err := execTrap(c, base+"/set", "=.id="+id, "=connection-bytes=10000-0"); err != nil {
			if tolerant {
				continue
			}
			return changed, err
		}
		changed++
	}
	return changed, nil
}

func itoa(n int) string {
	if n <= 0 {
		return "0"
	}
	var b [8]byte
	i := len(b)
	for n > 0 {
		i--
		b[i] = byte('0' + n%10)
		n /= 10
	}
	return string(b[i:])
}

// ensureFlowTarget 确认 IPFIX 目标已指向采集端，返回是否新增。
func ensureFlowTarget(c *routeros.Client, base, dst string, tolerant bool) (bool, error) {
	rows, err := execRows(c, base)
	if err != nil {
		if tolerant {
			return false, nil
		}
		return false, err
	}
	for _, r := range rows {
		if strings.EqualFold(strings.TrimSpace(strV(r, "dst-address")), dst) &&
			strV(r, "port") == dpiIPFIXPort {
			return false, nil
		}
	}
	if err := execTrap(c, base+"/add", "=dst-address="+dst, "=port="+dpiIPFIXPort, "=version=ipfix"); err != nil {
		if tolerant {
			return false, nil
		}
		return false, err
	}
	return true, nil
}

// ensureSniffRules 按 comment 识别自己创建过的嗅探规则，缺少才补，返回新增数量。
// DNS：udp src-port 53（output + forward）；SNI：443 新连接首包（TCP + QUIC）。
func ensureSniffRules(c *routeros.Client, base, dst string, tolerant bool) (int, error) {
	rows, err := execRows(c, base)
	if err != nil {
		if tolerant {
			return 0, nil
		}
		return 0, err
	}
	type sniff struct{ comment, chain, proto, portKey, portVal, extra string }
	wanted := []sniff{
		{"ROSDPI-DNS", "output", "udp", "src-port", "53", ""},
		{"ROSDPI-DNS", "forward", "udp", "src-port", "53", ""},
		{"ROSDPI-SNI", "forward", "tcp", "dst-port", "443", "connection-bytes=0-4000"},
		{"ROSDPI-SNI", "forward", "udp", "dst-port", "443", "connection-bytes=0-4000"},
	}
	find := func(w sniff) map[string]string {
		for _, r := range rows {
			if strV(r, "comment") == w.comment && strV(r, "chain") == w.chain &&
				strV(r, "protocol") == w.proto && strV(r, w.portKey) == w.portVal {
				return r
			}
		}
		return nil
	}
	changed := 0
	for _, w := range wanted {
		args := []string{"=chain=" + w.chain, "=protocol=" + w.proto, "=" + w.portKey + "=" + w.portVal}
		if w.extra != "" {
			args = append(args, "="+w.extra)
		}
		args = append(args, "=action=sniff-tzsp", "=sniff-target="+dst,
			"=sniff-target-port="+dpiTZSPPort, "=comment="+w.comment)
		if old := find(w); old != nil {
			// comment/chain/proto/端口匹配但目标地址或握手范围变了：就地校正，避免重复规则。
			ok := strV(old, "action") == "sniff-tzsp" &&
				strV(old, "sniff-target") == dst &&
				strV(old, "sniff-target-port") == dpiTZSPPort
			if w.extra != "" {
				kv := strings.SplitN(w.extra, "=", 2)
				ok = ok && len(kv) == 2 && strV(old, kv[0]) == kv[1]
			}
			if ok {
				continue
			}
			id := strV(old, ".id")
			if id == "" {
				continue
			}
			words := append([]string{base + "/set", "=.id=" + id}, args...)
			if err := execTrap(c, words...); err != nil {
				if tolerant {
					continue
				}
				return changed, err
			}
			changed++
			continue
		}
		words := append([]string{base + "/add"}, args...)
		if err := execTrap(c, words...); err != nil {
			if tolerant {
				continue
			}
			return changed, err
		}
		changed++
	}
	return changed, nil
}

// apiRouterCleanup 移除本实例在 RouterOS 上下发的采集配置（只删指向本实例地址的条目）：
// IPFIX 目标（UDP 2055）与 ROSDPI-DNS / ROSDPI-SNI 嗅探规则（sniff-target 为本实例地址）。
// 不动其他实例的目标/规则，也不动 FastTrack 例外规则。
func (s *Server) apiRouterCleanup(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Host string `json:"host"`
	}
	_ = json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<16)).Decode(&body)
	dst := strings.TrimSpace(body.Host)
	if dst == "" && s.cfg.DPI != nil && s.cfg.DPI.DB != nil {
		if v, ok := s.cfg.DPI.DB.GetSetting(routerDstKey); ok {
			dst = strings.TrimSpace(v)
		}
	}
	clean, ok := dpi.ResolveSetupDst(dst, s.cfg.DPI.LANIP)
	if !ok {
		s.err(w, 400, "清理目标必须是 RouterOS 可达的 IPv4")
		return
	}
	var actions []string
	devs := s.loadDevices().list()
	for i := range devs {
		d := &devs[i]
		if !d.Enabled || d.Demo {
			continue
		}
		c, err := s.deviceClient(d)
		if err != nil {
			continue
		}
		got, err := cleanupRouterDPIConfigForDevice(c, clean)
		if err == nil && len(got) > 0 {
			actions = append(actions, d.Name+"："+strings.Join(got, "；"))
		}
	}
	s.json(w, 200, map[string]interface{}{"ok": true, "dst": clean, "actions": actions})
}

func cleanupRouterDPIConfigForDevice(c *routeros.Client, dst string) ([]string, error) {
	var actions []string
	for _, base := range []string{"/ip/traffic-flow/target", "/ipv6/traffic-flow/target"} {
		rows, err := execRows(c, base)
		if err != nil {
			continue
		}
		for _, r := range rows {
			if strings.EqualFold(strings.TrimSpace(strV(r, "dst-address")), dst) &&
				strV(r, "port") == dpiIPFIXPort {
				if execTrap(c, base+"/remove", "=.id="+strV(r, ".id")) == nil {
					actions = append(actions, "移除 IPFIX 目标 → "+dst)
				}
			}
		}
	}
	for _, base := range []string{"/ip/firewall/mangle", "/ipv6/firewall/mangle"} {
		rows, err := execRows(c, base)
		if err != nil {
			continue
		}
		for _, r := range rows {
			cm := strV(r, "comment")
			if (cm != "ROSDPI-DNS" && cm != "ROSDPI-SNI") ||
				!strings.EqualFold(strings.TrimSpace(strV(r, "sniff-target")), dst) {
				continue
			}
			if execTrap(c, base+"/remove", "=.id="+strV(r, ".id")) == nil {
				actions = append(actions, "移除嗅探规则 "+cm)
			}
		}
	}
	return actions, nil
}
