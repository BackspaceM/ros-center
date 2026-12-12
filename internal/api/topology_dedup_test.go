package api

import "testing"

func node(id, name, ip, mac, parent string, extra map[string]any) map[string]any {
	n := map[string]any{
		"id": id, "name": name, "ip": ip, "mac": mac,
		"parent": parent, "type": "dns", "deleted": false,
	}
	for k, v := range extra {
		n[k] = v
	}
	return n
}

func findByID(nodes []map[string]any, id string) map[string]any {
	for _, n := range nodes {
		if strVal(n["id"]) == id {
			return n
		}
	}
	return nil
}

func TestDedupSameMACDifferentIP(t *testing.T) {
	// 同一台设备（同 MAC）换了 IP，两条记录应合并成一条（删 mosdns 换 AdGuard 场景）
	in := []map[string]any{
		node("old-mosdns", "mosdns", "10.0.0.2", "BC:24:11:E8:05:AE", "root", nil),
		node("new-adguard", "DNS1", "10.0.0.2", "bc:24:11:e8:05:ae", "root", map[string]any{"icon": "adguard.png"}),
	}
	out := dedupTopoNodes(in)
	if len(out) != 1 {
		t.Fatalf("同 MAC 应合并成 1 条, got %d: %v", len(out), out)
	}
	// 保留信息更全（有图标）的那条
	if strVal(out[0]["id"]) != "new-adguard" {
		t.Fatalf("应保留有图标的记录, got %s", strVal(out[0]["id"]))
	}
	if strVal(out[0]["icon"]) != "adguard.png" {
		t.Fatalf("图标应保留, got %s", strVal(out[0]["icon"]))
	}
}

func TestDedupSwapIPNotMerged(t *testing.T) {
	// 两台设备交换 IP：MAC 不同，必须仍是两条独立记录，各自保留自己的 IP
	in := []map[string]any{
		node("dns-a", "DNS-A", "10.0.0.3", "AA:BB:CC:00:00:01", "root", nil),
		node("dns-b", "DNS-B", "10.0.0.2", "AA:BB:CC:00:00:02", "root", nil),
	}
	out := dedupTopoNodes(in)
	if len(out) != 2 {
		t.Fatalf("交换 IP 的两台设备不应合并, got %d", len(out))
	}
	if findByID(out, "dns-a") == nil || findByID(out, "dns-b") == nil {
		t.Fatal("两台设备都应保留")
	}
	if strVal(findByID(out, "dns-a")["ip"]) != "10.0.0.3" || strVal(findByID(out, "dns-b")["ip"]) != "10.0.0.2" {
		t.Fatal("各自 IP 应保持不变，由租约后续按 MAC 刷新")
	}
}

func TestDedupNoMACRootNotMerged(t *testing.T) {
	// 根路由器无 MAC，且多台无 MAC 设备（类型+IP 各异）不应被误合并
	in := []map[string]any{
		{"id": "root", "name": "Router", "ip": "10.0.0.1", "mac": "", "type": "router", "parent": nil},
		node("manual1", "手工设备1", "", "", "root", map[string]any{"type": "client"}),
		node("manual2", "手工设备2", "", "", "root", map[string]any{"type": "client"}),
	}
	out := dedupTopoNodes(in)
	if len(out) != 3 {
		t.Fatalf("无 MAC 且无完整身份的节点应各自保留, got %d", len(out))
	}
}

func TestDedupFixParentReference(t *testing.T) {
	// 子节点指向被合并掉的旧 id，应改指保留 id
	in := []map[string]any{
		node("old-ap", "AP-old", "10.0.0.50", "AA:BB:CC:00:00:09", "root", nil),
		node("new-ap", "AP", "10.0.0.50", "aa:bb:cc:00:00:09", "root", map[string]any{"icon": "ap.png"}),
		node("client", "Client", "10.0.0.51", "AA:BB:CC:00:00:0A", "old-ap", nil),
	}
	out := dedupTopoNodes(in)
	if len(out) != 2 {
		t.Fatalf("应合并成 2 条(AP+Client), got %d", len(out))
	}
	c := findByID(out, "client")
	if c == nil || strVal(c["parent"]) != "new-ap" {
		t.Fatalf("子节点的 parent 应改指 new-ap, got %v", c)
	}
}

func TestDedupTopoDocAndIdempotent(t *testing.T) {
	doc := topoDoc{Devices: map[string]topoDevice{}}
	doc.Devices["dev1"] = topoDevice{Nodes: []map[string]any{
		node("old", "mosdns", "10.0.0.2", "BC:24:11:E8:05:AE", "root", nil),
		node("new", "DNS1", "10.0.0.2", "BC:24:11:E8:05:AE", "root", map[string]any{"icon": "adguard.png"}),
		{"id": "root", "name": "R", "ip": "10.0.0.1", "mac": "", "type": "router", "parent": nil},
	}}
	cleaned, changed := dedupTopoDoc(doc)
	if !changed || len(cleaned.Devices["dev1"].Nodes) != 2 {
		t.Fatalf("应检测到变化并去重到 2 条, changed=%v nodes=%d", changed, len(cleaned.Devices["dev1"].Nodes))
	}
	// 幂等：对去重结果再去重应无变化
	_, changed2 := dedupTopoDoc(cleaned)
	if changed2 {
		t.Fatal("去重应是幂等的，第二次不应再报变化")
	}
}

func TestDedupMergeFlags(t *testing.T) {
	// 合并时 bypass / ipRate 取并集
	in := []map[string]any{
		node("a", "DNS", "10.0.0.2", "BC:24:11:E8:05:AE", "", map[string]any{"bypass": true, "ipRate": false}),
		node("b", "DNS", "10.0.0.2", "BC:24:11:E8:05:AE", "root", map[string]any{"bypass": false, "ipRate": true, "note": "主 DNS"}),
	}
	out := dedupTopoNodes(in)
	if len(out) != 1 {
		t.Fatalf("应合并成 1 条, got %d", len(out))
	}
	if !boolVal(out[0]["bypass"]) {
		t.Fatal("bypass 应取并集为 true")
	}
	if !boolVal(out[0]["ipRate"]) {
		t.Fatal("ipRate 应取并集为 true")
	}
}
