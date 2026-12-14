package api

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/backspacem/ros-center-go/internal/datapath"
	"github.com/backspacem/ros-center-go/internal/metrics"
)

// ---- /api/settings ----

func (s *Server) handleSettings(w http.ResponseWriter, r *http.Request) {
	d := s.selectedDevice(r)
	if r.Method == "GET" {
		out := map[string]any{
			"host": "", "port": 0, "user": "", "tls": false, "demo": false,
			"mode": "", "connected": false, "error": "", "hostPort": 0, "go": true,
		}
		if d != nil {
			out["host"] = d.Host
			out["port"] = d.Port
			out["user"] = d.User
			out["tls"] = d.TLS
			out["demo"] = d.Mode == "demo"
			out["mode"] = d.Mode
			if d.Enabled && d.Host != "" && d.Host != "127.0.0.1" {
				if _, err := s.deviceClient(d); err == nil {
					out["connected"] = true
				} else {
					out["error"] = err.Error()
				}
			}
		}
		s.json(w, 200, out)
		return
	}
	if r.Method != "POST" {
		s.err(w, 405, "method not allowed")
		return
	}
	b, _ := s.readBody(r, 1<<20)
	reg := s.loadDevices()
	if d == nil || len(reg.devices) == 0 {
		s.err(w, 400, "没有可用设备")
		return
	}
	idx := -1
	for i := range reg.devices {
		if reg.devices[i].ID == d.ID {
			idx = i
			break
		}
	}
	if idx < 0 {
		s.err(w, 400, "设备不存在")
		return
	}
	target := &reg.devices[idx]
	if v, ok := b["host"]; ok {
		host := s.str(v)
		if host == "" || strings.ContainsAny(host, " \t\r\n") {
			s.err(w, 400, "地址格式不正确")
			return
		}
		target.Host = host
	}
	if v, ok := b["port"]; ok {
		p := int(toInt(v))
		if p < 1 || p > 65535 {
			s.err(w, 400, "端口不正确")
			return
		}
		target.Port = p
	}
	if v, ok := b["user"]; ok {
		user := s.str(v)
		if user == "" {
			s.err(w, 400, "账号不能为空")
			return
		}
		target.User = user
	}
	if v, ok := b["password"]; ok && s.str(v) != "" {
		target.Password = s.str(v)
	}
	if v, ok := b["tls"]; ok {
		target.TLS = toBool(v)
	}
	if v, ok := b["demo"]; ok {
		if toBool(v) {
			target.Mode = "demo"
		} else if target.Mode == "demo" {
			target.Mode = ""
		}
	}
	reg.save()
	s.cfg.Pool.Remove(target.ID)
	s.json(w, 200, map[string]any{
		"ok": true, "host": target.Host, "port": target.Port,
		"user": target.User, "tls": target.TLS, "mode": target.Mode,
		"connected": false, "restartRequired": false, "go": true,
	})
}

// ---- /api/data-policy ----

// dataPolicyDoc 保存全局唯一的「天/周/月/年/两年/永久」滚动保留档位，对所有设备生效。
// 采集数据统一存于 SQLite metrics.db，不存在按文件分片，故无 chunkMB/maxFiles。
type dataPolicyDoc struct {
	Policy string `json:"policy"`
}

func (s *Server) policyFile() string { return datapath.Path(s.cfg.DataDir, "data-policy.json") }

// loadPolicy 兼容旧版 keepDays（整数）配置，自动换算为档位。
// 旧版 devices 设备级策略已废弃，加载时直接忽略。
func (s *Server) loadPolicy() dataPolicyDoc {
	p := dataPolicyDoc{Policy: "twoyear"}
	b, err := os.ReadFile(s.policyFile())
	if err != nil {
		return p
	}
	var raw struct {
		Policy   string `json:"policy"`
		KeepDays int    `json:"keepDays"`
	}
	if json.Unmarshal(b, &raw) != nil {
		return p
	}
	if raw.Policy != "" {
		p.Policy = metrics.NormalizePolicy(raw.Policy)
	} else if raw.KeepDays > 0 {
		p.Policy = metrics.PolicyFromDays(raw.KeepDays)
	}
	return p
}

// applyRetentionPolicy 把全局唯一档位下发到采样库，对所有设备生效。
func (s *Server) applyRetentionPolicy() {
	if s.metrics == nil {
		return
	}
	s.metrics.SetPolicy(s.loadPolicy().Policy)
}

func policyCoveredDays(policy string) int {
	// 滚动保留：覆盖天数即档位天数，0 表示不限（永久）。
	return metrics.PolicyDays(policy)
}

func (s *Server) handleDataPolicy(w http.ResponseWriter, r *http.Request) {
	p := s.loadPolicy()
	if r.Method == "GET" {
		stats := []any{}
		for _, d := range s.loadDevices().list() {
			stat := map[string]any{"id": d.ID, "name": d.Name}
			if s.metrics != nil {
				rows, bytes := s.metrics.Stats(d.ID)
				stat["metricsRows"] = rows
				stat["metricsBytes"] = bytes
			}
			stats = append(stats, stat)
		}
		s.json(w, 200, map[string]any{
			"policy": p.Policy, "keepDays": policyCoveredDays(p.Policy),
			"stats": stats, "go": true,
		})
		return
	}
	if r.Method != "POST" {
		s.err(w, 405, "method not allowed")
		return
	}
	b, _ := s.readBody(r, 1<<20)
	// 按设备删除全部采集数据：body.action=clear-data + deviceId。
	if s.str(b["action"]) == "clear-data" {
		deviceID := strings.TrimSpace(s.str(b["deviceId"]))
		if deviceID == "" || !regexp.MustCompile(`^[a-zA-Z0-9_-]+$`).MatchString(deviceID) {
			s.err(w, 400, "设备 ID 不合法")
			return
		}
		if s.metrics == nil {
			s.err(w, 400, "采样库未初始化")
			return
		}
		n, err := s.metrics.DeleteDeviceData(deviceID)
		if err != nil {
			s.err(w, 400, "删除失败: "+err.Error())
			return
		}
		s.json(w, 200, map[string]any{"ok": true, "deleted": n, "go": true})
		return
	}
	// 全局档位：policy=day/week/month/year；keepDays 为旧版兼容。
	policy := ""
	if v, ok := b["policy"]; ok && strings.TrimSpace(s.str(v)) != "" {
		policy = metrics.NormalizePolicy(s.str(v))
	} else if v, ok := b["keepDays"]; ok {
		policy = metrics.PolicyFromDays(int(toInt(v)))
	}
	if policy != "" {
		p.Policy = policy
	}
	out, _ := json.MarshalIndent(p, "", "  ")
	_ = os.MkdirAll(filepath.Dir(s.policyFile()), 0o700)
	if err := os.WriteFile(s.policyFile(), out, 0600); err != nil {
		s.err(w, 400, "策略已应用，但写入失败: "+err.Error())
		return
	}
	s.applyRetentionPolicy()
	s.json(w, 200, map[string]any{
		"ok": true, "policy": p.Policy, "keepDays": policyCoveredDays(p.Policy),
	})
}

// ---- /api/topology ----

type topoDoc struct {
	V       int                   `json:"v"`
	Devices map[string]topoDevice `json:"devices"`
	Icons   []string              `json:"icons"`
}

type topoDevice struct {
	Nodes     []map[string]any `json:"nodes"`
	UpdatedAt int64            `json:"updatedAt"`
}

func (s *Server) topoFile() string { return datapath.Path(s.cfg.DataDir, "topology.json") }

func (s *Server) loadTopo() topoDoc {
	doc := topoDoc{Devices: map[string]topoDevice{}, Icons: []string{}}
	b, err := os.ReadFile(s.topoFile())
	if err != nil {
		return doc
	}
	_ = json.Unmarshal(b, &doc)
	if doc.Devices == nil {
		doc.Devices = map[string]topoDevice{}
	}
	return doc
}

func (s *Server) saveTopo(doc topoDoc) error {
	doc.V = 1
	b, _ := json.MarshalIndent(doc, "", "  ")
	if err := os.MkdirAll(filepath.Dir(s.topoFile()), 0o700); err != nil {
		return err
	}
	return os.WriteFile(s.topoFile(), b, 0600)
}

func (s *Server) handleTopology(w http.ResponseWriter, r *http.Request) {
	d := s.selectedDevice(r)
	doc := s.loadTopo()
	if r.Method == "GET" {
		custom := []any{}
		updatedAt := int64(0)
		if d != nil {
			if store, ok := doc.Devices[d.ID]; ok {
				for _, n := range store.Nodes {
					if deleted, _ := n["deleted"].(bool); !deleted {
						custom = append(custom, n)
					}
				}
				updatedAt = store.UpdatedAt
			}
		}
		demo := d != nil && d.Demo
		auto, leases, notes, counts, ok := s.autoTopology(d, demo)
		if auto == nil {
			auto = []map[string]any{}
		}
		if leases == nil {
			leases = []map[string]any{}
		}
		/* DHCP 租约为权威：按 MAC 校正自定义节点的 IP / 主机名，拓扑地址随租约变化 */
		refreshCustomFromLeases(custom, leases)
		s.json(w, 200, map[string]any{
			"deviceId": idOf(d), "auto": auto, "custom": custom, "leases": leases,
			"discovery": map[string]any{"ok": ok, "notes": notes, "counts": counts},
			"updatedAt": updatedAt, "demo": demo, "go": true,
		})
		return
	}
	if r.Method != "POST" {
		s.err(w, 405, "method not allowed")
		return
	}
	if d == nil {
		s.err(w, 400, "没有可用设备")
		return
	}
	b, _ := s.readBody(r, 4<<20)
	raw, ok := b["nodes"].([]any)
	if !ok {
		s.err(w, 400, "节点格式错误")
		return
	}
	allowed := map[string]bool{"router": true, "switch": true, "ap": true, "nas": true, "dns": true, "proxy": true, "client": true, "other": true}
	clean := []map[string]any{}
	seen := map[string]bool{}
	for _, v := range raw {
		n, ok := v.(map[string]any)
		if !ok {
			continue
		}
		id := truncate(s.str(n["id"]), 80)
		name := truncate(strings.TrimSpace(s.str(n["name"])), 48)
		if id == "" || name == "" || seen[id] {
			continue
		}
		seen[id] = true
		typ := s.str(n["type"])
		if !allowed[typ] {
			typ = "other"
		}
		/* parent 只接受字符串 id：对象/数组等脏类型会让前端层级推导失效，统一收紧为长度受限的字符串 */
		var parent any
		if p := truncate(strings.TrimSpace(s.str(n["parent"])), 80); p != "" {
			parent = p
		}
		row := map[string]any{
			"id": id, "name": name, "type": typ,
			"ip": truncate(s.str(n["ip"]), 64), "mac": truncate(s.str(n["mac"]), 32),
			"parent": parent, "parentPort": truncate(s.str(n["parentPort"]), 32),
			"iface": truncate(s.str(n["iface"]), 64), "ipRate": toBool(n["ipRate"]),
			"anim": s.str(n["anim"]), "deleted": toBool(n["deleted"]),
			"note": truncate(s.str(n["note"]), 120), "icon": cleanTopoIcon(s.str(n["icon"])),
			"bypass": toBool(n["bypass"]), // 旁路设备：显示在目标设备左右下方略低处，连线用旁路虚线样式
		}
		if row["anim"] != "pulse" && row["anim"] != "flow" && row["anim"] != "ripple" {
			row["anim"] = "none"
		}
		row["ports"] = strSlice(n["ports"], 32, 64)
		clean = append(clean, row)
		if len(clean) >= 500 {
			break
		}
	}
	/* 按设备身份(MAC)去重：删除旧设备换新型号时，避免残留两条同 MAC/IP 的记录。
	   IP 不参与身份判断——两台设备交换 IP 时 MAC 不同仍是两条，IP 由租约按 MAC 刷新。 */
	clean = dedupTopoNodes(clean)
	doc.Devices[d.ID] = topoDevice{Nodes: clean, UpdatedAt: time.Now().UnixMilli()}
	if err := s.saveTopo(doc); err != nil {
		s.err(w, 400, "保存拓扑失败: "+err.Error())
		return
	}
	s.json(w, 200, map[string]any{"ok": true, "nodes": clean, "count": len(clean)})
}

func idOf(d *device) string {
	if d == nil {
		return ""
	}
	return d.ID
}

func truncate(s string, n int) string {
	if len(s) <= n {
		return s
	}
	cut := n
	for cut > 0 && !utf8.RuneStart(s[cut]) {
		cut--
	}
	return s[:cut]
}

var topoIconURLRe = regexp.MustCompile(`^/api/topology/icon/(.+)$`)

/*
cleanTopoIcon 只放行图标库里的本地图标地址（或旧数据的裸文件名），

	拒绝外部 URL / 任意字符串：图标会被渲染成 <image href> / <img src>，不能成为外链探针或存储垃圾。
*/
func cleanTopoIcon(v string) string {
	v = strings.TrimSpace(v)
	if v == "" || len(v) > 160 {
		return ""
	}
	name := v
	if m := topoIconURLRe.FindStringSubmatch(v); m != nil {
		dec, err := url.PathUnescape(m[1])
		if err != nil {
			return ""
		}
		name = dec
	}
	if !iconNameRe.MatchString(name) {
		return ""
	}
	return v
}

func strSlice(v any, maxLen, maxCount int) []string {
	out := []string{}
	arr, ok := v.([]any)
	if !ok {
		return out
	}
	for i, x := range arr {
		if i >= maxCount {
			break
		}
		s := truncate(strings.TrimSpace(fmt.Sprint(x)), maxLen)
		if s != "" {
			out = append(out, s)
		}
	}
	return out
}

// ---- /api/topology/icons ----
// 图标统一放在 data/topology-icons/：WebUI 上传，或直接把图片拷进该目录也会被识别。
// index.json 存显示名与内容哈希；上传按 sha256 去重，多台设备复用同一个图标文件。

type iconMeta struct {
	Label     string `json:"label,omitempty"`
	Sha256    string `json:"sha256,omitempty"`
	Size      int64  `json:"size,omitempty"`
	CreatedAt string `json:"createdAt,omitempty"`
}

type iconIndexDoc struct {
	Icons map[string]iconMeta `json:"icons"`
}

var (
	iconNameRe = regexp.MustCompile(`(?i)^[A-Za-z0-9_\-\p{Han} .]+\.(png|jpe?g|webp|gif|svg)$`)
	iconDataRe = regexp.MustCompile(`(?i)^data:image/(png|jpe?g|webp|gif|svg\+xml);base64,(.+)$`)
	iconHashRe = regexp.MustCompile(`^icon_[0-9a-f]{12}\.(png|jpe?g|webp|gif|svg)$`)
)

func (s *Server) iconDir() string { return filepath.Join(s.cfg.DataDir, "topology-icons") }

func (s *Server) readIconIndex() iconIndexDoc {
	doc := iconIndexDoc{Icons: map[string]iconMeta{}}
	if b, err := os.ReadFile(filepath.Join(s.iconDir(), "index.json")); err == nil {
		_ = json.Unmarshal(b, &doc)
	}
	if doc.Icons == nil {
		doc.Icons = map[string]iconMeta{}
	}
	return doc
}

func (s *Server) saveIconIndex(doc iconIndexDoc) error {
	if err := os.MkdirAll(s.iconDir(), 0755); err != nil {
		return err
	}
	b, _ := json.MarshalIndent(doc, "", "  ")
	tmp := filepath.Join(s.iconDir(), "index.json.tmp")
	if err := os.WriteFile(tmp, b, 0600); err != nil {
		return err
	}
	return os.Rename(tmp, filepath.Join(s.iconDir(), "index.json"))
}

func iconLabel(v, fallback string) string {
	s := strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f {
			return ' '
		}
		return r
	}, strings.TrimSpace(v))
	s = strings.TrimSpace(s)
	if r := []rune(s); len(r) > 40 {
		s = string(r[:40])
	}
	if s == "" {
		return fallback
	}
	return s
}

// iconUsage 统计每个图标文件被哪些自定义节点引用，用于图标库展示与删除保护。
func (s *Server) iconUsage() map[string][]string {
	doc := s.loadTopo()
	used := map[string][]string{}
	for _, store := range doc.Devices {
		for _, n := range store.Nodes {
			if toBool(n["deleted"]) {
				continue
			}
			u := strings.TrimSpace(fmt.Sprint(n["icon"]))
			if u == "" || u == "<nil>" {
				continue
			}
			name := u[strings.LastIndex(u, "/")+1:]
			if name == "" {
				continue
			}
			nm := fmt.Sprint(n["name"])
			if nm == "" || nm == "<nil>" {
				nm = fmt.Sprint(n["id"])
			}
			used[name] = append(used[name], nm)
		}
	}
	return used
}

func (s *Server) listTopoIcons() []map[string]any {
	out := []map[string]any{}
	entries, err := os.ReadDir(s.iconDir())
	if err != nil {
		return out
	}
	idx := s.readIconIndex()
	used := s.iconUsage()
	for _, e := range entries {
		if e.IsDir() || !iconNameRe.MatchString(e.Name()) {
			continue
		}
		st, err := e.Info()
		if err != nil {
			continue
		}
		name := e.Name()
		meta := idx.Icons[name]
		ub := used[name]
		if ub == nil {
			ub = []string{}
		}
		out = append(out, map[string]any{
			"name": name, "url": "/api/topology/icon/" + name,
			"label":  iconLabel(meta.Label, strings.TrimSuffix(name, filepath.Ext(name))),
			"sha256": meta.Sha256, "size": st.Size(), "mtime": st.ModTime().UTC().Format(time.RFC3339),
			"usedBy": ub, "managed": meta.Sha256 != "" || meta.Label != "",
		})
	}
	sort.Slice(out, func(i, j int) bool {
		ui, uj := len(out[i]["usedBy"].([]string)), len(out[j]["usedBy"].([]string))
		if ui != uj {
			return ui > uj
		}
		return out[i]["mtime"].(string) > out[j]["mtime"].(string)
	})
	return out
}

func (s *Server) handleTopologyIcons(w http.ResponseWriter, r *http.Request) {
	if r.Method == "GET" {
		s.json(w, 200, map[string]any{"icons": s.listTopoIcons(), "dir": "/data/topology-icons/", "go": true})
		return
	}
	_ = os.MkdirAll(s.iconDir(), 0755)
	b, _ := s.readBody(r, 4<<20)
	switch r.URL.Path {
	case "/api/topology/icon/delete":
		s.iconDelete(w, b)
	case "/api/topology/icon/rename":
		s.iconRename(w, b)
	default:
		s.iconUpload(w, b)
	}
}

func (s *Server) iconUpload(w http.ResponseWriter, b map[string]any) {
	m := iconDataRe.FindStringSubmatch(strings.TrimSpace(s.str(b["data"])))
	if m == nil {
		s.err(w, 400, "仅支持 PNG / JPEG / WebP / GIF / SVG 图片")
		return
	}
	raw, err := decodeBase64(m[2])
	if err != nil || len(raw) == 0 {
		s.err(w, 400, "图标内容不合法")
		return
	}
	if len(raw) > 900*1024 {
		s.err(w, 400, "图片大小需在 900KB 以内")
		return
	}
	ext := strings.ToLower(m[1])
	if ext == "jpeg" {
		ext = "jpg"
	}
	if ext == "svg+xml" {
		ext = "svg"
	}
	sum := sha256.Sum256(raw)
	hash := hex.EncodeToString(sum[:])
	dir := s.iconDir()
	idx := s.readIconIndex()
	replyReused := func(name, label string) {
		s.json(w, 200, map[string]any{"ok": true, "reused": true, "name": name,
			"url": "/api/topology/icon/" + name, "label": label, "icons": s.listTopoIcons()})
	}
	/* 已登记图标按内容哈希去重：同一张图只存一份 */
	for name, meta := range idx.Icons {
		if meta.Sha256 != hash {
			continue
		}
		if _, err := os.Stat(filepath.Join(dir, name)); err == nil {
			replyReused(name, iconLabel(meta.Label, strings.TrimSuffix(name, filepath.Ext(name))))
			return
		}
	}
	/* 手动拷进目录的图片没有登记信息，补算哈希后再比对一次 */
	entries, _ := os.ReadDir(dir)
	iconCount := 0
	for _, e := range entries {
		name := e.Name()
		if e.IsDir() || !iconNameRe.MatchString(name) {
			continue
		}
		iconCount++
		meta := idx.Icons[name]
		if meta.Sha256 != "" {
			continue
		}
		f, err := os.ReadFile(filepath.Join(dir, name))
		if err != nil || len(f) > 8<<20 {
			continue
		}
		h := sha256.Sum256(f)
		meta.Sha256 = hex.EncodeToString(h[:])
		if meta.Label == "" {
			meta.Label = strings.TrimSuffix(name, filepath.Ext(name))
		}
		meta.Size = int64(len(f))
		idx.Icons[name] = meta
		if meta.Sha256 == hash {
			_ = s.saveIconIndex(idx)
			replyReused(name, meta.Label)
			return
		}
	}
	if iconCount >= 500 {
		s.err(w, 400, "图标数量已达上限（500），请先清理不用的图标")
		return
	}
	/* 新图标：文件名带内容哈希前缀，天然不重复 */
	label := iconLabel(s.str(b["label"]), "")
	if label == "" {
		fn := filepath.Base(strings.TrimSpace(s.str(b["fileName"])))
		label = iconLabel(strings.TrimSuffix(fn, filepath.Ext(fn)), "图标")
	}
	name := "icon_" + hash[:12] + "." + ext
	if err := os.WriteFile(filepath.Join(dir, name), raw, 0644); err != nil {
		s.err(w, 400, err.Error())
		return
	}
	idx.Icons[name] = iconMeta{Label: label, Sha256: hash, Size: int64(len(raw)), CreatedAt: time.Now().UTC().Format(time.RFC3339)}
	if err := s.saveIconIndex(idx); err != nil {
		s.err(w, 400, "写入图标索引失败: "+err.Error())
		return
	}
	s.json(w, 200, map[string]any{"ok": true, "reused": false, "name": name,
		"url": "/api/topology/icon/" + name, "label": label, "icons": s.listTopoIcons()})
}

func (s *Server) iconRename(w http.ResponseWriter, b map[string]any) {
	name := filepath.Base(strings.TrimSpace(s.str(b["name"])))
	if !iconNameRe.MatchString(name) {
		s.err(w, 400, "名称不合法")
		return
	}
	if _, err := os.Stat(filepath.Join(s.iconDir(), name)); err != nil {
		s.err(w, 400, "图标不存在")
		return
	}
	idx := s.readIconIndex()
	meta := idx.Icons[name]
	meta.Label = iconLabel(s.str(b["label"]), strings.TrimSuffix(name, filepath.Ext(name)))
	idx.Icons[name] = meta
	if err := s.saveIconIndex(idx); err != nil {
		s.err(w, 400, "写入图标索引失败: "+err.Error())
		return
	}
	s.json(w, 200, map[string]any{"ok": true, "name": name, "label": meta.Label, "icons": s.listTopoIcons()})
}

func (s *Server) iconDelete(w http.ResponseWriter, b map[string]any) {
	name := filepath.Base(strings.TrimSpace(s.str(b["name"])))
	if !iconNameRe.MatchString(name) {
		s.err(w, 400, "名称不合法")
		return
	}
	used := s.iconUsage()[name]
	if used == nil {
		used = []string{}
	}
	if len(used) > 0 && !toBool(b["force"]) {
		lim := len(used)
		if lim > 5 {
			lim = 5
		}
		msg := fmt.Sprintf("还有 %d 台设备在使用该图标：%s", len(used), strings.Join(used[:lim], "、"))
		s.json(w, 409, map[string]any{"error": msg, "usedBy": used})
		return
	}
	_ = os.Remove(filepath.Join(s.iconDir(), name))
	idx := s.readIconIndex()
	delete(idx.Icons, name)
	_ = s.saveIconIndex(idx)
	cleared := 0
	if toBool(b["force"]) && len(used) > 0 {
		doc := s.loadTopo()
		url := "/api/topology/icon/" + name
		for id, store := range doc.Devices {
			changed := false
			for _, n := range store.Nodes {
				if strings.TrimSpace(fmt.Sprint(n["icon"])) == url {
					n["icon"] = ""
					changed = true
					cleared++
				}
			}
			if changed {
				doc.Devices[id] = store
			}
		}
		_ = s.saveTopo(doc)
	}
	s.json(w, 200, map[string]any{"ok": true, "name": name, "clearedNodes": cleared, "icons": s.listTopoIcons()})
}

func (s *Server) serveTopologyIcon(w http.ResponseWriter, r *http.Request) {
	name := filepath.Base(strings.TrimPrefix(r.URL.Path, "/api/topology/icon/"))
	if !iconNameRe.MatchString(name) {
		http.NotFound(w, r)
		return
	}
	fp := filepath.Join(s.iconDir(), name)
	if st, err := os.Stat(fp); err != nil || st.IsDir() {
		http.NotFound(w, r)
		return
	}
	ext := strings.ToLower(filepath.Ext(name))
	mime := "image/svg+xml"
	switch ext {
	case ".png":
		mime = "image/png"
	case ".gif":
		mime = "image/gif"
	case ".webp":
		mime = "image/webp"
	case ".jpg", ".jpeg":
		mime = "image/jpeg"
	}
	w.Header().Set("Content-Type", mime)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	if ext == ".svg" {
		w.Header().Set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'")
	}
	if iconHashRe.MatchString(name) {
		w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	} else {
		w.Header().Set("Cache-Control", "public, max-age=86400")
	}
	http.ServeFile(w, r, fp)
}

// ---- /api/backup/* ----

func (s *Server) backupConfigFile() string { return datapath.Path(s.cfg.DataDir, "backup-config.json") }

func (s *Server) loadBackupConfig() map[string]any {
	b, err := os.ReadFile(s.backupConfigFile())
	out := map[string]any{"name": ""}
	if err == nil {
		_ = json.Unmarshal(b, &out)
	}
	return out
}

// readDirBase64 把目录下的普通文件按 文件名→base64 打包，用于备份图标与头像。
func (s *Server) readDirBase64(rel, nameRe string) map[string]string {
	out := map[string]string{}
	re := regexp.MustCompile(nameRe)
	dir := filepath.Join(s.cfg.DataDir, rel)
	entries, err := os.ReadDir(dir)
	if err != nil {
		return out
	}
	for _, e := range entries {
		if e.IsDir() || !re.MatchString(e.Name()) {
			continue
		}
		if b, err := os.ReadFile(filepath.Join(dir, e.Name())); err == nil && len(b) <= 8<<20 {
			out[e.Name()] = base64.StdEncoding.EncodeToString(b)
		}
	}
	return out
}

// handleRestore 导入 WebUI 全量备份。数据库文件不能覆盖正在使用的句柄，
// 先落为 .pending，进程重启时由 authdb.ApplyPending 替换。
func (s *Server) handleRestore(w http.ResponseWriter, r *http.Request) {
	if r.Method != "POST" {
		s.err(w, 405, "method not allowed")
		return
	}
	b, _ := s.readBody(r, 16<<20)
	if s.str(b["format"]) != "ros-center-backup" {
		s.err(w, 400, "备份文件格式不正确 / Invalid backup file")
		return
	}
	filesMap, _ := b["files"].(map[string]any)
	if filesMap == nil {
		s.err(w, 400, "备份文件格式不正确 / Invalid backup file")
		return
	}
	allowed := map[string]bool{
		"devices.json": true, "topology.json": true, "update.json": true,
		"settings.json": true, "data-policy.json": true, "backup-config.json": true,
		"session.secret": true, "secret.key": true, "auth.json": true,
		"notify.json": true,
	}
	stamp := time.Now().Format("20060102-150405")
	safeDir := filepath.Join(s.cfg.DataDir, "pre-restore-"+stamp)
	_ = os.MkdirAll(safeDir, 0700)
	for name := range allowed {
		if raw, err := datapath.Read(s.cfg.DataDir, name); err == nil {
			_ = os.WriteFile(filepath.Join(safeDir, name), raw, 0600)
		}
	}
	written := 0
	dbPending := false
	for name, v := range filesMap {
		b64, ok := v.(string)
		if !ok || len(b64) > 12<<20 {
			continue
		}
		if name == "ros-center.db" {
			raw, err := decodeBase64(b64)
			if err != nil {
				continue
			}
			if err := os.WriteFile(datapath.Path(s.cfg.DataDir, "ros-center.db")+".pending", raw, 0600); err == nil {
				dbPending = true
			}
			continue
		}
		if !allowed[name] {
			continue
		}
		raw, err := decodeBase64(b64)
		if err != nil {
			continue
		}
		if err := datapath.Write(s.cfg.DataDir, name, raw, 0600); err == nil {
			written++
		}
	}
	restoreDir := func(rel, nameRe string, key string) int {
		m, _ := b[key].(map[string]any)
		re := regexp.MustCompile(nameRe)
		dir := filepath.Join(s.cfg.DataDir, rel)
		_ = os.MkdirAll(dir, 0700)
		n := 0
		for name, v := range m {
			b64, ok := v.(string)
			if !ok || !re.MatchString(name) || len(b64) > 8<<20 {
				continue
			}
			raw, err := decodeBase64(b64)
			if err != nil {
				continue
			}
			if err := os.WriteFile(filepath.Join(dir, name), raw, 0600); err == nil {
				n++
			}
		}
		return n
	}
	icons := restoreDir("topology-icons", `^(index\.json|[a-zA-Z0-9_\-\p{Han} .]+\.(png|jpe?g|webp|gif|svg))$`, "icons")
	avatars := restoreDir(filepath.Join("user", "avatar"), `^[a-zA-Z0-9_-]+\.(png|jpe?g|gif|webp)$`, "avatar")
	familyAvatars := restoreDir(filepath.Join("family", "avatar"), `^[^.\/][^\/]*\.(png|jpe?g|gif|webp)$`, "familyAvatar")
	entAvatars := restoreDir(filepath.Join("enterprise", "avatar"), `^[^.\/][^\/]*\.(png|jpe?g|gif|webp)$`, "enterpriseAvatar")
	s.mon.signal()
	s.json(w, 200, map[string]any{
		"ok": true, "written": written, "icons": icons, "avatars": avatars, "familyAvatars": familyAvatars, "enterpriseAvatars": entAvatars,
		"safeDir": filepath.Base(safeDir), "dbPending": dbPending, "restartRequired": dbPending, "go": true,
	})
}

func (s *Server) handleBackupConfig(w http.ResponseWriter, r *http.Request) {
	if r.Method == "GET" {
		out := s.loadBackupConfig()
		out["ok"] = true
		out["go"] = true
		s.json(w, 200, out)
		return
	}
	b, _ := s.readBody(r, 1<<20)
	name := strings.TrimSpace(s.str(b["name"]))
	if !regexp.MustCompile(`^[\p{Han}a-zA-Z0-9_-]*$`).MatchString(name) {
		s.err(w, 400, "备份名称只能包含字母、数字、汉字、下划线和短横线")
		return
	}
	out, _ := json.MarshalIndent(map[string]any{"name": truncate(name, 48)}, "", "  ")
	if err := os.WriteFile(s.backupConfigFile(), out, 0600); err != nil {
		s.err(w, 400, "写入失败: "+err.Error())
		return
	}
	s.json(w, 200, map[string]any{"ok": true, "name": truncate(name, 48)})
}

func (s *Server) handleBackupFiles(w http.ResponseWriter, r *http.Request) {
	d := s.selectedDevice(r)
	out := map[string]any{"deviceId": idOf(d), "files": []any{}, "updatedAt": time.Now().UnixMilli(), "demo": d != nil && d.Demo, "go": true}
	if d == nil {
		s.json(w, 200, out)
		return
	}
	if d.Demo {
		out["note"] = "演示模式不读取真实备份文件"
		s.json(w, 200, out)
		return
	}
	if st := s.mon.get(d.ID); st == nil || !st.Connected {
		out["error"] = "路由器未连接"
		s.json(w, 200, out)
		return
	}
	c, err := s.deviceClient(d)
	if err != nil {
		out["error"] = err.Error()
		s.json(w, 200, out)
		return
	}
	rows, err := execRows(c, "/file")
	if err != nil {
		out["error"] = err.Error()
		s.json(w, 200, out)
		return
	}
	type bf struct {
		Name    string  `json:"name"`
		Size    float64 `json:"size"`
		Type    string  `json:"type"`
		Method  string  `json:"method"`
		Created string  `json:"created"`
		TS      int64   `json:"ts"`
	}
	files := []bf{}
	for _, row := range rows {
		name := strV(row, "name")
		lower := strings.ToLower(name)
		if !strings.HasSuffix(lower, ".backup") && !strings.HasSuffix(lower, ".rsc") {
			continue
		}
		kind := "config"
		if strings.HasSuffix(lower, ".backup") {
			kind = "system"
		}
		method := "manual"
		if strings.HasPrefix(strings.ToLower(name), "auto") {
			method = "auto"
		}
		created := strV(row, "creation-time")
		files = append(files, bf{
			Name: name, Size: numF(row["size"]), Type: kind, Method: method,
			Created: created, TS: parseRouterTime(created),
		})
	}
	sort.Slice(files, func(i, j int) bool { return files[i].TS > files[j].TS })
	out["files"] = files
	s.json(w, 200, out)
}

func parseRouterTime(v string) int64 {
	v = strings.TrimSpace(v)
	if v == "" {
		return 0
	}
	for _, layout := range []string{"Jan/02/2006 15:04:05", "2006-01-02 15:04:05", time.RFC3339} {
		if t, err := time.Parse(layout, v); err == nil {
			return t.UnixMilli()
		}
	}
	return 0
}

func (s *Server) handleBackupCreate(w http.ResponseWriter, r *http.Request) {
	if r.Method != "POST" {
		s.err(w, 405, "method not allowed")
		return
	}
	b, _ := s.readBody(r, 1<<20)
	d := s.deviceFromBody(r, b)
	if d == nil {
		s.err(w, 400, "目标设备不存在，未创建备份")
		return
	}
	kind := strings.TrimSpace(s.str(b["kind"]))
	if kind == "" {
		kind = "config"
	}
	if kind != "config" && kind != "system" {
		s.err(w, 400, "不支持的备份类型")
		return
	}
	name := strings.TrimSpace(s.str(b["name"]))
	if name == "" {
		name = "export-" + time.Now().Format("2006-01-02")
	}
	if !regexp.MustCompile(`^[\p{L}\p{N}_-]+$`).MatchString(name) {
		s.err(w, 400, "备份名称不合法")
		return
	}
	if d.Demo {
		ext := ".rsc"
		if kind == "system" {
			ext = ".backup"
		}
		s.json(w, 200, map[string]any{"ok": true, "demo": true, "name": name, "kind": kind, "fileName": name + ext})
		return
	}
	c, err := s.deviceClient(d)
	if err != nil {
		s.err(w, 400, err.Error())
		return
	}
	if kind == "system" {
		args := []string{"=name=" + name}
		dontEncrypt, _ := b["dontEncrypt"].(bool)
		password := strings.TrimSpace(s.str(b["password"]))
		encryption := strings.TrimSpace(s.str(b["encryption"]))
		if dontEncrypt || password == "" {
			args = append(args, "=dont-encrypt=yes")
		} else {
			args = append(args, "=password="+password)
			if encryption != "" {
				args = append(args, "=encryption="+encryption)
			}
		}
		reply, err := c.Exec(append([]string{"/system/backup/save"}, args...)...)
		if err != nil {
			s.err(w, 400, err.Error())
			return
		}
		if reply.Type == "trap" {
			s.err(w, 400, reply.Message)
			return
		}
		s.writeBackupStatus(d.ID, name, false, "/flash/"+name+".backup")
		s.json(w, 200, map[string]any{"ok": true, "name": name, "kind": "system", "fileName": name + ".backup"})
		return
	}
	reply, err := c.Exec("/export", "=file="+name, "=show-sensitive=yes")
	if err != nil {
		s.err(w, 400, err.Error())
		return
	}
	if reply.Type == "trap" {
		reply, err = c.Exec("/export", "=file="+name, "=hide-sensitive=no")
		if err != nil {
			s.err(w, 400, err.Error())
			return
		}
		if reply.Type == "trap" {
			s.err(w, 400, reply.Message)
			return
		}
	}
	s.writeBackupStatus(d.ID, name, false, "/flash/"+name+".rsc")
	s.json(w, 200, map[string]any{"ok": true, "name": name, "kind": "config", "fileName": name + ".rsc"})
}

// writeBackupStatus 记录最近一次成功备份；前端读取 location 字段显示位置。
func (s *Server) writeBackupStatus(devID, name string, demo bool, location string) {
	status := map[string]any{}
	if raw, err := datapath.Read(s.cfg.DataDir, "backup-status.json"); err == nil {
		_ = json.Unmarshal(raw, &status)
	}
	status[devID] = map[string]any{"name": name, "at": time.Now().UnixMilli(), "location": location, "demo": demo}
	raw, _ := json.MarshalIndent(status, "", "  ")
	_ = datapath.Write(s.cfg.DataDir, "backup-status.json", raw, 0600)
}

func (s *Server) handleBackupDownload(w http.ResponseWriter, r *http.Request) {
	d := s.selectedDevice(r)
	if d == nil {
		s.err(w, 400, "没有可用设备")
		return
	}
	name := filepath.Base(strings.TrimSpace(r.URL.Query().Get("name")))
	if !regexp.MustCompile(`^[\p{L}\p{N}_.-]+\.(backup|rsc)$`).MatchString(name) {
		s.err(w, 400, "备份文件名不合法")
		return
	}
	if d.Demo {
		s.err(w, 400, "演示模式没有可下载的真实备份")
		return
	}
	if st := s.mon.get(d.ID); st == nil || !st.Connected {
		s.err(w, 400, "路由器未连接")
		return
	}
	buf, err := ftpRetrieveBuffer(d.Host, 21, d.User, d.Password, name, 30*time.Second, true)
	if err != nil {
		msg := "FTP 下载失败: " + err.Error()
		if strings.Contains(err.Error(), "connection refused") {
			msg += "（路由器未开启 FTP 服务，请在 RouterOS /ip/service 中启用 ftp 后重试）"
		}
		s.err(w, 400, msg)
		return
	}
	ct := "application/octet-stream"
	if strings.HasSuffix(strings.ToLower(name), ".rsc") {
		ct = "text/plain; charset=utf-8"
	}
	w.Header().Set("Content-Type", ct)
	w.Header().Set("Content-Disposition", `attachment; filename="`+name+`"`)
	w.Header().Set("Cache-Control", "no-store")
	w.Write(buf)
}

func (s *Server) handleBackupRemove(w http.ResponseWriter, r *http.Request) {
	if r.Method != "POST" {
		s.err(w, 405, "method not allowed")
		return
	}
	b, _ := s.readBody(r, 1<<20)
	d := s.deviceFromBody(r, b)
	if d == nil {
		s.err(w, 400, "目标设备不存在，未删除任何文件")
		return
	}
	name := filepath.Base(strings.TrimSpace(s.str(b["name"])))
	if !regexp.MustCompile(`^[\p{L}\p{N}_.-]+\.(backup|rsc)$`).MatchString(name) {
		s.err(w, 400, "文件名不合法")
		return
	}
	if d.Demo {
		s.json(w, 200, map[string]any{"ok": true, "demo": true, "name": name})
		return
	}
	c, err := s.deviceClient(d)
	if err != nil {
		s.err(w, 400, err.Error())
		return
	}
	rows, err := execRows(c, "/file")
	if err != nil {
		s.err(w, 400, err.Error())
		return
	}
	id := ""
	for _, row := range rows {
		if strV(row, "name") == name {
			id = strV(row, ".id")
			break
		}
	}
	if id == "" {
		s.json(w, 404, map[string]any{"ok": false, "notFound": true, "name": name, "error": "路由器上未找到该文件"})
		return
	}
	reply, err := c.Exec("/file/remove", "=.id="+id)
	if err != nil || reply.Type == "trap" {
		msg := "删除失败"
		if reply.Type == "trap" {
			msg = reply.Message
		} else if err != nil {
			msg = err.Error()
		}
		s.err(w, 400, msg)
		return
	}
	s.json(w, 200, map[string]any{"ok": true, "name": name})
}

func (s *Server) handleBackupStatus(w http.ResponseWriter, r *http.Request) {
	d := s.selectedDevice(r)
	status := map[string]any{}
	if raw, err := datapath.Read(s.cfg.DataDir, "backup-status.json"); err == nil {
		_ = json.Unmarshal(raw, &status)
	}
	var devStatus any
	if d != nil {
		devStatus = status[d.ID]
	}
	s.json(w, 200, map[string]any{"ok": true, "deviceId": idOf(d), "status": devStatus, "go": true})
}
