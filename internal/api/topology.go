package api

import (
	"fmt"
	"regexp"
	"strings"
)

// customTopoNodes 返回某设备的自定义拓扑节点（已过滤墓碑）。
func (s *Server) customTopoNodes(devID string) []map[string]any {
	doc := s.loadTopo()
	store, ok := doc.Devices[devID]
	if !ok {
		return nil
	}
	out := make([]map[string]any, 0, len(store.Nodes))
	for _, n := range store.Nodes {
		if toBool(n["deleted"]) {
			continue
		}
		out = append(out, n)
	}
	return out
}

// demoIPTargets 为演示模式生成测速目标：优先自定义节点，否则给几个固定演示终端。
func (s *Server) demoIPTargets(devID string) []ipTarget {
	nodes := s.customTopoNodes(devID)
	out := []ipTarget{}
	for _, n := range nodes {
		if !toBool(n["ipRate"]) {
			continue
		}
		ip := ipOnly(fmt.Sprint(n["ip"]))
		mac := macKey(fmt.Sprint(n["mac"]))
		t := ipTarget{ID: fmt.Sprint(n["id"]), Name: fmt.Sprint(n["name"]), Mac: mac}
		if ip != "" {
			t.IPs = append(t.IPs, ip)
		}
		out = append(out, t)
	}
	if len(out) > 0 {
		return out
	}
	seed := []struct{ id, name, ip string }{
		{"demo-node-nas", "NAS 存储", "10.0.0.31"},
		{"demo-node-pc", "MacBook-Pro", "10.0.0.23"},
		{"demo-node-ap", "客厅 AP", "10.0.0.52"},
	}
	for _, x := range seed {
		out = append(out, ipTarget{ID: x.id, Name: x.name, IPs: []string{x.ip}})
	}
	return out
}

// leaseStatusActive 是拓扑统一采用的“有效租约”口径：bound / waiting 为正常状态，
// 状态为空（RouterOS 未上报，归一化后为 unknown）同样算有效；busy / expired / offered 等其余状态不算设备。
// 自动节点生成、自定义节点校正、租约与节点关联都走这一个判断。
func leaseStatusActive(status string) bool {
	switch strings.ToLower(strings.TrimSpace(status)) {
	case "", "unknown", "bound", "waiting":
		return true
	}
	return false
}

// refreshCustomFromLeases 以 DHCP 租约为权威校正自定义节点的地址与主机名。
// 拓扑节点以 MAC 为唯一锚点：租约里同 MAC 的记录其 address / host-name 覆盖节点里
// 保存的旧值，确保「拓扑 IP 随 DHCP 租约变化」。没有租约的节点保留原值。
// 注意：只改返回值里的副本，不改写已保存的 topology.json。
func refreshCustomFromLeases(custom []any, leases []map[string]any) {
	byMac := map[string]map[string]any{}
	for _, l := range leases {
		if !leaseStatusActive(fmt.Sprint(l["status"])) {
			continue
		}
		if mk := macKey(fmt.Sprint(l["mac"])); mk != "" {
			byMac[mk] = l
		}
	}
	for _, v := range custom {
		n, ok := v.(map[string]any)
		if !ok {
			continue
		}
		l := byMac[macKey(fmt.Sprint(n["mac"]))]
		if l == nil {
			continue
		}
		if addr := strings.TrimSpace(fmt.Sprint(l["address"])); addr != "" {
			n["ip"] = ipOnly(addr)
		}
		if host := strings.TrimSpace(fmt.Sprint(l["hostname"])); host != "" {
			n["name"] = host
		}
	}
}

func (s *Server) annotateLeaseNodes(devID string, leases []map[string]any) {
	custom := s.customTopoNodes(devID)
	byMac := map[string]string{}
	byIP := map[string]string{}
	for _, n := range custom {
		if mk := macKey(fmt.Sprint(n["mac"])); mk != "" {
			byMac[mk] = fmt.Sprint(n["id"])
		}
		if ip := ipOnly(fmt.Sprint(n["ip"])); ip != "" {
			byIP[ip] = fmt.Sprint(n["id"])
		}
	}
	s.topoMu.Lock()
	cached := s.topoNodes[devID]
	s.topoMu.Unlock()
	for _, n := range cached {
		if mk := macKey(fmt.Sprint(n["mac"])); mk != "" {
			if _, exists := byMac[mk]; !exists {
				byMac[mk] = fmt.Sprint(n["id"])
			}
		}
		if ip := ipOnly(fmt.Sprint(n["ip"])); ip != "" {
			if _, exists := byIP[ip]; !exists {
				byIP[ip] = fmt.Sprint(n["id"])
			}
		}
	}
	for _, l := range leases {
		if !leaseStatusActive(fmt.Sprint(l["status"])) {
			continue
		}
		mk := macKey(fmt.Sprint(l["mac"]))
		ip := ipOnly(fmt.Sprint(l["address"]))
		id := ""
		if mk != "" {
			id = byMac[mk]
		}
		if id == "" && ip != "" {
			id = byIP[ip]
		}
		l["nodeId"] = id
	}
}

var (
	reDNS   = regexp.MustCompile(`(?i)dns|unbound|bind|adguard|pihole`)
	reProxy = regexp.MustCompile(`(?i)proxy|squid|clash|mitm`)
	/* 按“字母边界”匹配，避免 laptop 命中 ap、capacity 命中 cap、apex 命中 ap；
	   不用 \b 是因为它把数字/下划线当单词字符，AP1、ap_2 这类常见命名会匹配不到。
	   GrooveA-52 这类型号允许 groove 后跟一个字母；wifi/wlan 较长，保持子串匹配。 */
	reAP  = regexp.MustCompile(`(?i)(^|[^a-z])(ap|cap|groove[a-z]?)([^a-z]|$)|wifi|wlan`)
	reNAS = regexp.MustCompile(`(?i)nas|linux|server|storage`)
)

func topoTypeFromHint(hint string) string {
	switch {
	case reDNS.MatchString(hint):
		return "dns"
	case reProxy.MatchString(hint):
		return "proxy"
	case reAP.MatchString(hint):
		return "ap"
	case reNAS.MatchString(hint):
		return "nas"
	}
	return "switch"
}

func leaseTypeFromName(name string) string {
	switch {
	case reDNS.MatchString(name):
		return "dns"
	case reProxy.MatchString(name):
		return "proxy"
	case reAP.MatchString(name):
		return "ap"
	case reNAS.MatchString(name):
		return "nas"
	}
	return "client"
}

// autoTopology 发现路由器 + 邻居 + 租约节点；任一路失败只降级提示。
func (s *Server) autoTopology(d *device, demo bool) ([]map[string]any, []map[string]any, []string, map[string]any, bool) {
	nodes := []map[string]any{}
	notes := []string{}
	leases := []map[string]any{}
	if d == nil {
		return nodes, leases, []string{"没有可用设备"}, map[string]any{}, false
	}
	rt := s.getRuntime(d.ID)
	rt.mu.Lock()
	rootName := d.Name
	if rt.packet != nil {
		if res, ok := rt.packet["resource"].(map[string]any); ok {
			if bn := String(res["board-name"]); bn != "" {
				rootName = bn
			}
		}
	}
	rootIface := ""
	if rt.packet != nil {
		if ifs, ok := rt.packet["ifaces"].([]any); ok {
			best := 0.0
			for _, x := range ifs {
				m, ok := x.(map[string]any)
				if !ok {
					continue
				}
				score := numF(m["rxBps"]) + numF(m["txBps"])
				if score >= best {
					best = score
					rootIface = fmt.Sprint(m["name"])
				}
			}
		}
	}
	rt.mu.Unlock()
	root := map[string]any{
		"id": "root", "name": rootName, "type": "router", "ip": d.Host,
		"parent": nil, "parentPort": "", "ports": []string{}, "auto": true,
		"note": d.Name, "iface": rootIface,
	}
	nodes = append(nodes, root)

	var neighborRows, leaseRows, serverRows []map[string]string
	if demo || d.Demo {
		neighborRows = s.demoNeighborRows(d.ID)
		leaseRows = s.demoLeaseRows(d.ID)
		serverRows = s.demoServerRows(d.ID)
	} else if c, err := s.deviceClient(d); err == nil {
		if rows, e := execRows(c, "/ip/neighbor"); e == nil {
			neighborRows = rows
		} else {
			notes = append(notes, "邻居发现不可用："+e.Error())
		}
		if rows, e := execRows(c, "/ip/dhcp-server/lease"); e == nil {
			leaseRows = rows
		} else {
			notes = append(notes, "DHCP 租约不可用："+e.Error())
		}
		serverRows, _ = execRows(c, "/ip/dhcp-server")
	} else {
		notes = append(notes, "设备当前不可达，仅显示自定义节点")
	}

	serverIface := map[string]string{}
	for _, row := range serverRows {
		if name, iface := strV(row, "name"), strV(row, "interface"); name != "" && iface != "" {
			serverIface[name] = iface
		}
	}
	custom := s.customTopoNodes(d.ID)
	customByID := map[string]map[string]any{}
	customByMac := map[string]string{}
	customByIP := map[string]string{}
	for _, n := range custom {
		id := fmt.Sprint(n["id"])
		customByID[id] = n
		if mk := macKey(fmt.Sprint(n["mac"])); mk != "" {
			customByMac[mk] = id
		}
		if ip := ipOnly(fmt.Sprint(n["ip"])); ip != "" {
			customByIP[ip] = id
		}
	}
	byMac := map[string]string{}
	byIP := map[string]string{}
	for _, r := range neighborRows {
		mac := macKey(strV(r, "mac-address"))
		addr := strV(r, "address")
		name := strV(r, "identity")
		if name == "" {
			name = addr
		}
		if name == "" && len(mac) >= 8 {
			name = mac[:8]
		}
		if name == "" {
			name = "邻居设备"
		}
		hint := name + " " + strV(r, "platform") + " " + strV(r, "interface")
		node := map[string]any{
			"id": "auto_n_" + firstNonEmpty(mac, name), "name": name,
			"type": topoTypeFromHint(hint), "ip": addr, "mac": strV(r, "mac-address"),
			"parent": "root", "parentPort": strV(r, "interface"), "ports": []string{},
			"auto": true, "note": strV(r, "platform"), "iface": strV(r, "interface"),
		}
		nodes = append(nodes, node)
		if mac != "" {
			byMac[mac] = fmt.Sprint(node["id"])
		}
		if addr != "" {
			byIP[addr] = fmt.Sprint(node["id"])
		}
	}
	for _, row := range leaseRows {
		status := strings.ToLower(strV(row, "status"))
		if !leaseStatusActive(status) {
			continue
		}
		mac := macKey(strV(row, "mac-address"))
		if mac != "" && byMac[mac] != "" {
			continue
		}
		addr := strV(row, "address")
		hostName := strV(row, "host-name")
		name := hostName
		if name == "" {
			name = addr
		}
		if name == "" && len(mac) >= 8 {
			name = mac[:8]
		}
		if name == "" {
			name = "终端"
		}
		customID := ""
		if mac != "" {
			customID = customByMac[mac]
		}
		var cn map[string]any
		if customID != "" {
			cn = customByID[customID]
		}
		nodeName := name
		typ := leaseTypeFromName(name)
		if cn != nil {
			/* 终端上报了 host-name 时主机名以 DHCP 为准；没上报才用本地自定义名 */
			if hostName == "" {
				if v := fmt.Sprint(cn["name"]); v != "" {
					nodeName = v
				}
			}
			if v := fmt.Sprint(cn["type"]); v != "" && v != "<nil>" {
				typ = v
			}
		}
		nodeID := customID
		if nodeID == "" {
			nodeID = "auto_l_" + firstNonEmpty(mac, name)
		}
		parent := ""
		if mac != "" {
			parent = byMac[mac]
		}
		if parent == "" {
			parent = "root"
		}
		iface := strV(row, "interface")
		if iface == "" {
			iface = serverIface[strV(row, "server")]
		}
		node := map[string]any{
			"id": nodeID, "name": nodeName, "type": typ, "ip": addr,
			"mac": strV(row, "mac-address"), "parent": parent, "parentPort": "",
			"iface": iface, "ports": []string{}, "auto": true,
			"note": func() string {
				if status == "waiting" {
					return "等待中"
				}
				return ""
			}(),
		}
		if cn != nil {
			if v, ok := cn["icon"]; ok {
				node["icon"] = v
			}
			if v, ok := cn["anim"]; ok {
				node["anim"] = v
			}
			if v, ok := cn["note"]; ok && fmt.Sprint(v) != "" {
				node["note"] = v
			}
		}
		nodes = append(nodes, node)
		if mac != "" {
			byMac[mac] = nodeID
		}
		if addr != "" {
			byIP[addr] = nodeID
		}
	}
	leases = make([]map[string]any, 0, len(leaseRows))
	for i, row := range leaseRows {
		l := normalizeLeaseRow(row, i)
		if l == nil {
			continue
		}
		mk := macKey(fmt.Sprint(l["mac"]))
		ip := fmt.Sprint(l["address"])
		id := ""
		if leaseStatusActive(fmt.Sprint(l["status"])) {
			if mk != "" {
				id = customByMac[mk]
			}
			if id == "" && ip != "" {
				id = customByIP[ip]
			}
			if id == "" && mk != "" {
				id = byMac[mk]
			}
			if id == "" && ip != "" {
				id = byIP[ip]
			}
		}
		l["nodeId"] = id
		leases = append(leases, l)
	}
	bound, waiting, matched := 0, 0, 0
	for _, l := range leases {
		switch l["status"] {
		case "bound":
			bound++
		case "waiting":
			waiting++
		}
		if fmt.Sprint(l["nodeId"]) != "" {
			matched++
		}
	}
	ok := len(neighborRows) > 0 || len(leaseRows) > 0
	s.topoMu.Lock()
	s.topoNodes[d.ID] = nodes
	s.topoMu.Unlock()
	return nodes, leases, notes, map[string]any{
		"neighbors": countVisibleNeighbors(neighborRows, leaseRows), "neighborsDiscovered": len(neighborRows),
		"leases": len(leases), "bound": bound, "waiting": waiting, "matched": matched,
	}, ok
}

// countVisibleNeighbors 统计邻居表里能匹配上有效租约（按 MAC，其次按 IP）的条数：
// 没有有效租约的邻居会被前端门禁隐藏，不应计入“自动发现 N 邻居”的展示数字。
func countVisibleNeighbors(neighborRows, leaseRows []map[string]string) int {
	leaseMacs := map[string]bool{}
	leaseIPs := map[string]bool{}
	for _, row := range leaseRows {
		if !leaseStatusActive(strV(row, "status")) {
			continue
		}
		if mk := macKey(strV(row, "mac-address")); mk != "" {
			leaseMacs[mk] = true
		}
		if ip := ipOnly(strV(row, "address")); ip != "" {
			leaseIPs[ip] = true
		}
	}
	visible := 0
	for _, r := range neighborRows {
		mk := macKey(strV(r, "mac-address"))
		ip := ipOnly(strV(r, "address"))
		if (mk != "" && leaseMacs[mk]) || (ip != "" && leaseIPs[ip]) {
			visible++
		}
	}
	return visible
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if strings.TrimSpace(v) != "" {
			return v
		}
	}
	return ""
}

func normalizeLeaseRow(row map[string]string, i int) map[string]any {
	id := strV(row, ".id")
	if id == "" {
		id = fmt.Sprintf("lease-%d", i)
	}
	address := strV(row, "address")
	mac := strV(row, "mac-address")
	if address == "" && mac == "" {
		return nil
	}
	status := strings.ToLower(strV(row, "status"))
	if status == "" {
		status = "unknown"
	}
	return map[string]any{
		"id": id, "address": address, "mac": mac, "hostname": strV(row, "host-name"),
		"status": status, "server": strV(row, "server"), "comment": strV(row, "comment"),
		"dynamic":  strings.EqualFold(strV(row, "dynamic"), "true"),
		"disabled": strings.EqualFold(strV(row, "disabled"), "true"),
		"blocked":  strings.EqualFold(firstNonEmpty(strV(row, "block-access"), strV(row, "blocked")), "true"),
		"expires":  strV(row, "expires-after"), "lastSeen": strV(row, "last-seen"),
		"nodeId": "",
	}
}

// demoTopoRows 从演示种子读取拓扑所需的只读行（邻居/租约/DHCP 服务），
// 保证拓扑、DHCP 租约接口与配置页展示同一份数据。
func (s *Server) demoTopoRows(devID, section string) []map[string]string {
	rows := s.demoRowsFor(devID, section)
	out := make([]map[string]string, 0, len(rows))
	for _, r := range rows {
		m := make(map[string]string, len(r))
		for k, v := range r {
			if v == nil {
				continue
			}
			m[k] = fmt.Sprint(v)
		}
		out = append(out, m)
	}
	return out
}

func (s *Server) demoNeighborRows(devID string) []map[string]string {
	if rows := s.demoTopoRows(devID, "neighbors"); len(rows) > 0 {
		return rows
	}
	return []map[string]string{
		{"identity": "NAS", "address": "10.0.0.31", "mac-address": "3C:22:FB:71:0D:92", "interface": "ether3", "platform": "Linux"},
		{"identity": "AP-Living", "address": "10.0.0.52", "mac-address": "B8:27:EB:41:9C:03", "interface": "ether4", "platform": "RouterOS"},
	}
}

func (s *Server) demoLeaseRows(devID string) []map[string]string {
	if rows := s.demoTopoRows(devID, "dhcpLeases"); len(rows) > 0 {
		return rows
	}
	return []map[string]string{
		{".id": "*1", "address": "10.0.0.23", "mac-address": "A4:83:E7:2C:91:0A", "host-name": "MacBook-Pro", "status": "bound", "server": "dhcp-lan", "dynamic": "true"},
		{".id": "*2", "address": "10.0.0.31", "mac-address": "3C:22:FB:71:0D:92", "host-name": "NAS", "status": "bound", "server": "dhcp-lan", "dynamic": "false"},
		{".id": "*3", "address": "10.0.0.52", "mac-address": "B8:27:EB:41:9C:03", "host-name": "AP-Living", "status": "waiting", "server": "dhcp-lan", "dynamic": "true"},
	}
}

func (s *Server) demoServerRows(devID string) []map[string]string {
	if rows := s.demoTopoRows(devID, "dhcpServers"); len(rows) > 0 {
		return rows
	}
	return []map[string]string{{"name": "dhcp-lan", "interface": "bridge-lan"}}
}
