package api

import (
	"fmt"
	"sort"
	"strings"
)

// dedupTopoNodes 按「设备身份」合并拓扑节点，从源头避免同一台设备留下多条记录
// （典型症状：删掉 mosdns 换成 AdGuard 后，出现两个 10.0.0.2）。
//
// 身份锚点是 MAC——它是设备的物理身份，稳定不变；IP 只是 DHCP 租约属性，会变化、
// 也会在两台设备之间交换。因此：
//   - 有 MAC 的节点：以规范化 MAC 为身份。两台设备即使交换 IP，MAC 不同仍是两条独立
//     记录，各自的 IP 由 refreshCustomFromLeases 按 MAC 从租约刷新，互不干扰。
//   - 无 MAC 的节点（如根路由器、手工添加未填 MAC 的设备）：以「类型+IP」为身份，
//     且仅当类型与 IP 都非空时才合并，避免把多台无 MAC 设备误合并。
//
// 合并策略：同身份只保留信息最完整的一条（优先未删除、有图标、有父节点、有备注），
// 并把被合并节点的层级/图标等设置并集到保留节点；parent 引用同步改指保留 id。
func dedupTopoNodes(nodes []map[string]any) []map[string]any {
	keyOf := func(n map[string]any) string {
		mk := macKey(strVal(n["mac"]))
		if mk != "" {
			return "mac:" + mk
		}
		ip := ipOnly(strVal(n["ip"]))
		typ := strVal(n["type"])
		if ip != "" && typ != "" {
			return "noMac:" + typ + "|" + ip
		}
		// 无 MAC 又无完整身份：用 id 兜底，保证自身唯一、不被误合并
		return "id:" + strVal(n["id"])
	}
	// score 越高信息越完整，合并时保留最高分那条
	score := func(n map[string]any) int {
		s := 0
		if !boolVal(n["deleted"]) {
			s += 100
		}
		if strVal(n["icon"]) != "" {
			s += 20
		}
		if strVal(n["parent"]) != "" {
			s += 10
		}
		if strVal(n["note"]) != "" {
			s += 5
		}
		return s
	}
	mergeInto := func(dst, src map[string]any) {
		if boolVal(src["deleted"]) {
			return
		}
		if boolVal(dst["bypass"]) || boolVal(src["bypass"]) {
			dst["bypass"] = true
		}
		for _, k := range []string{"parent", "parentPort", "iface", "icon", "note", "ip", "mac"} {
			if strVal(dst[k]) == "" && strVal(src[k]) != "" {
				dst[k] = src[k]
			}
		}
		if b, ok := src["ipRate"].(bool); ok && b {
			dst["ipRate"] = true
		}
	}

	type group struct {
		keep    map[string]any
		members []map[string]any
	}
	order := []string{}
	groups := map[string]*group{}
	// 记录被合并掉的 id -> 保留 id，用于修正 parent 引用
	alias := map[string]string{}
	for _, n := range nodes {
		key := keyOf(n)
		g, exists := groups[key]
		if !exists {
			g = &group{keep: n}
			groups[key] = g
			order = append(order, key)
			continue
		}
		g.members = append(g.members, n)
		if score(n) > score(g.keep) {
			// 换保留者：把旧 keep 及其已合并成员并入新 keep
			old := g.keep
			nid := strVal(n["id"])
			mergeInto(n, old)
			for _, m := range g.members {
				if strVal(m["id"]) != nid {
					mergeInto(n, m)
				}
			}
			alias[strVal(old["id"])] = nid
			for _, m := range g.members {
				if strVal(m["id"]) != nid {
					alias[strVal(m["id"])] = nid
				}
			}
			g.keep = n
		} else {
			mergeInto(g.keep, n)
			alias[strVal(n["id"])] = strVal(g.keep["id"])
		}
	}

	out := make([]map[string]any, 0, len(order))
	for _, key := range order {
		g := groups[key]
		out = append(out, g.keep)
	}
	// 修正 parent：指向被合并 id 的改指保留 id；若父被合并掉且 alias 不存在则置空
	for _, n := range out {
		if pid := strVal(n["parent"]); pid != "" {
			if keep, ok := alias[pid]; ok {
				n["parent"] = keep
			}
		}
	}
	return out
}

// 稳定的字符串/布尔取值，避免重复类型断言。
func strVal(v any) string {
	if v == nil {
		return ""
	}
	if s, ok := v.(string); ok {
		return s
	}
	return fmt.Sprint(v)
}

func boolVal(v any) bool {
	b, _ := v.(bool)
	return b
}

// sortNodeIDs 仅用于测试与可复现输出：按 id 排序节点切片。
func sortNodeIDs(nodes []map[string]any) {
	sort.SliceStable(nodes, func(i, j int) bool {
		return strings.Compare(strVal(nodes[i]["id"]), strVal(nodes[j]["id"])) < 0
	})
}

// dedupTopoDoc 对整个拓扑文档的每个设备组做身份去重，返回去重后的文档和是否发生变化。
func dedupTopoDoc(doc topoDoc) (topoDoc, bool) {
	changed := false
	for id, dev := range doc.Devices {
		cleaned := dedupTopoNodes(dev.Nodes)
		if len(cleaned) != len(dev.Nodes) || nodesDiffer(cleaned, dev.Nodes) {
			changed = true
			dev.Nodes = cleaned
			doc.Devices[id] = dev
		}
	}
	return doc, changed
}

// nodesDiffer 比较两个节点切片的 id 序列是否不同（去重只增删节点、不修改字段值顺序以外的语义）。
func nodesDiffer(a, b []map[string]any) bool {
	if len(a) != len(b) {
		return true
	}
	for i := range a {
		if strVal(a[i]["id"]) != strVal(b[i]["id"]) {
			return true
		}
	}
	return false
}

// migrateTopoDedup 启动时一次性清理历史重复节点并回写，让数据库层面的重复也被根治。
func (s *Server) migrateTopoDedup() {
	doc := s.loadTopo()
	cleaned, changed := dedupTopoDoc(doc)
	if !changed {
		return
	}
	if err := s.saveTopo(cleaned); err != nil {
		return
	}
}
