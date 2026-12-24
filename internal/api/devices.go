package api

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/backspacem/ros-center-go/internal/datapath"
	"github.com/backspacem/ros-center-go/internal/routeros"
)

/*
deviceIDFromName 用设备显示名生成可读 ID：保留中文、字母数字、_ -，其余换成 -。

	例：「主路由」→ "主路由"，"Office Router #1" → "Office-Router-1"。
*/
func deviceIDFromName(name string) string {
	var b strings.Builder
	dash := false
	for _, r := range strings.TrimSpace(name) {
		ok := unicode.IsLetter(r) || unicode.IsDigit(r) || r == '_' || r == '-'
		if ok {
			b.WriteRune(r)
			dash = false
		} else if !dash && b.Len() > 0 {
			b.WriteRune('-')
			dash = true
		}
	}
	id := strings.Trim(b.String(), "-_")
	if id == "" {
		return fmt.Sprintf("dev-%d", time.Now().UnixMilli())
	}
	return id
}

func deviceIDExists(devices []device, id string) bool {
	for i := range devices {
		if devices[i].ID == id {
			return true
		}
	}
	return false
}

// validDeviceID 校验设备 ID 是否合法。规则必须与 deviceIDFromName 保持一致：
// 设备 ID 是保留中文的可读名称，仅允许 Unicode 字母、数字、_ 和 -。
// 注意不能用 ASCII 正则（^[a-zA-Z0-9_-]+$），否则中文名设备（如「测试路由1」）会被误判为非法。
func validDeviceID(id string) bool {
	id = strings.TrimSpace(id)
	if id == "" {
		return false
	}
	for _, r := range id {
		if !unicode.IsLetter(r) && !unicode.IsDigit(r) && r != '_' && r != '-' {
			return false
		}
	}
	return true
}

type device struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	Host     string `json:"host"`
	Port     int    `json:"port"`
	User     string `json:"user"`
	Password string `json:"password"`
	TLS      bool   `json:"tls"`
	Demo     bool   `json:"demo"`
	Enabled  bool   `json:"enabled"`
	Mode     string `json:"mode"`
	DPIDst   string `json:"dpiDst,omitempty"` // 手动指定的流量采集目标 IPv4；留空为自动推断
}

type deviceRegistry struct {
	mu       sync.RWMutex
	file     string
	devices  []device
	activeID string
}

func (s *Server) loadDevices() *deviceRegistry {
	reg := &deviceRegistry{file: datapath.Path(s.cfg.DataDir, "devices.json")}
	if b, err := os.ReadFile(reg.file); err == nil {
		var raw struct {
			Devices  []device `json:"devices"`
			ActiveID string   `json:"activeId"`
		}
		if json.Unmarshal(b, &raw) == nil {
			reg.devices = raw.Devices
			reg.activeID = raw.ActiveID
		}
	}
	return reg
}

func (reg *deviceRegistry) save() {
	reg.mu.RLock()
	defer reg.mu.RUnlock()
	b, _ := json.MarshalIndent(map[string]any{
		"devices": reg.devices, "activeId": reg.activeID,
	}, "", "  ")
	_ = os.MkdirAll(filepath.Dir(reg.file), 0o700)
	// 临时文件 + rename，避免进程在写入中途退出时留下半截 devices.json。
	tmp, err := os.CreateTemp(filepath.Dir(reg.file), ".devices-*.tmp")
	if err != nil {
		return
	}
	name := tmp.Name()
	_, werr := tmp.Write(b)
	if werr == nil {
		werr = tmp.Sync()
	}
	if cerr := tmp.Close(); werr == nil {
		werr = cerr
	}
	if werr == nil {
		if os.Rename(name, reg.file) == nil {
			return
		}
	}
	_ = os.Remove(name)
}

func (reg *deviceRegistry) list() []device {
	reg.mu.RLock()
	defer reg.mu.RUnlock()
	out := make([]device, len(reg.devices))
	copy(out, reg.devices)
	return out
}

// deviceSnapshot 生成前端期望的设备对象：顶层配置字段 + 嵌套 status 对象。
// 实时运行状态来自后台 monitor；monitor 尚无数据时退回基于配置的推断值。
func (s *Server) deviceSnapshot(d device) map[string]any {
	mode := ""
	connected, version, board, uptime, errMsg := false, "", "", "", ""
	dataReal := false
	if st := s.mon.get(d.ID); st != nil {
		mode = st.Mode
		connected = st.Connected
		version, board, uptime, errMsg = st.Version, st.Board, st.Uptime, st.Error
		dataReal = st.Mode == "live"
	}
	if mode == "" {
		if !d.Enabled {
			mode = "disabled"
		} else if d.Demo {
			mode = "demo"
		} else {
			mode = "connecting"
		}
	}
	status := map[string]any{
		"id": d.ID, "name": d.Name, "mode": mode, "host": d.Host, "port": d.Port,
		"tls": d.TLS, "user": d.User, "connected": connected, "enabled": d.Enabled,
		"error": errMsg, "points": 0, "forceDemo": d.Demo,
		"version": version, "board": board, "uptime": parseRosUptime(uptime), "interval": 1000, "dataReal": dataReal,
	}
	return map[string]any{
		"id": d.ID, "name": d.Name, "host": d.Host, "port": d.Port,
		"user": d.User, "hasPassword": d.Password != "", "passwordLength": len([]rune(d.Password)), "tls": d.TLS,
		"demo": d.Demo, "enabled": d.Enabled, "mode": mode, "dpiDst": d.DPIDst,
		"status": status,
	}
}

func (s *Server) deviceListResponse(reg *deviceRegistry) map[string]any {
	devices := reg.list()
	out := make([]map[string]any, 0, len(devices))
	for _, d := range devices {
		out = append(out, s.deviceSnapshot(d))
	}
	active := reg.activeID
	if active == "" {
		active = firstEnabled(devices)
	}
	return map[string]any{
		"devices": out, "activeId": active, "selected": active,
		"webPort": 10086, "hostPort": 0,
	}
}

func (s *Server) handleDevices(w http.ResponseWriter, r *http.Request) {
	s.json(w, 200, s.deviceListResponse(s.loadDevices()))
}

func firstEnabled(devices []device) string {
	for _, d := range devices {
		if d.Enabled {
			return d.ID
		}
	}
	if len(devices) > 0 {
		return devices[0].ID
	}
	return ""
}

// handleDeviceWrite 处理 POST /api/devices（新增）与 POST /api/devices/<id>/<action>。
func (s *Server) handleDeviceWrite(w http.ResponseWriter, r *http.Request) {
	path := strings.TrimSuffix(r.URL.Path, "/")
	parts := strings.Split(path, "/")
	// parts: ["", "api", "devices"] 或 ["", "api", "devices", "<id>", "<action>"]
	if len(parts) < 4 {
		// 新增设备：body 直接是 {name,host,port,user,password,tls,demo,enabled}
		b, _ := s.readBody(r, 1<<20)
		name := strings.TrimSpace(s.str(b["name"]))
		host := strings.TrimSpace(s.str(b["host"]))
		user := strings.TrimSpace(s.str(b["user"]))
		port := int(toInt(b["port"]))
		if name == "" || len(name) > 60 {
			s.err(w, 400, "设备名称不能为空且不能超过 60 字符")
			return
		}
		if host == "" {
			s.err(w, 400, "地址格式不正确")
			return
		}
		if port < 1 || port > 65535 {
			s.err(w, 400, "端口必须在 1-65535 之间")
			return
		}
		if user == "" {
			s.err(w, 400, "账号不能为空")
			return
		}
		/* 设备 ID 直接用可读名称（支持中文），便于在数据库 / 趋势数据里分辨；
		   重名时追加短随机后缀，避免覆盖。 */
		id := deviceIDFromName(name)
		{
			reg0 := s.loadDevices()
			base := id
			for n := 2; deviceIDExists(reg0.devices, id); n++ {
				id = fmt.Sprintf("%s-%d", base, n)
			}
		}
		dpiDst, err := normalizeDPIDst(s.str(b["dpiDst"]))
		if err != nil {
			s.err(w, 400, err.Error())
			return
		}
		d := device{
			ID: id, Name: name, Host: host, Port: port, User: user,
			Password: s.str(b["password"]), TLS: toBool(b["tls"]), Demo: toBool(b["demo"]),
			Enabled: toBool(b["enabled"]), DPIDst: dpiDst,
		}
		if d.Enabled {
			d.Mode = "connecting"
		} else {
			d.Mode = "disabled"
		}
		reg := s.loadDevices()
		reg.mu.Lock()
		reg.devices = append(reg.devices, d)
		if reg.activeID == "" {
			reg.activeID = id
		}
		reg.mu.Unlock()
		reg.save()
		s.mon.signal()
		if dpiDst != "" && d.Enabled && !d.Demo && s.routerAutoSetupEnabled() {
			snap := d
			go s.applyRouterDPIConfigForDevice(&snap, dpiDst)
		}
		s.json(w, 200, s.deviceListResponse(reg))
		return
	}

	id := parts[3]
	action := ""
	if len(parts) >= 5 {
		action = parts[4]
	}
	reg := s.loadDevices()
	idx := -1
	for i := range reg.devices {
		if reg.devices[i].ID == id {
			idx = i
			break
		}
	}
	if idx < 0 {
		s.err(w, 400, "设备不存在")
		return
	}

	switch action {
	case "active":
		reg.activeID = id
		reg.save()
		s.mon.signal()
		s.json(w, 200, s.deviceListResponse(reg))

	case "enable", "disable":
		on := action == "enable"
		reg.devices[idx].Enabled = on
		if on {
			reg.devices[idx].Mode = "connecting"
		} else {
			reg.devices[idx].Mode = "disabled"
			s.cfg.Pool.Remove(id)
		}
		reg.save()
		s.mon.signal()
		s.json(w, 200, s.deviceListResponse(reg))

	case "reconnect":
		s.cfg.Pool.Remove(id)
		s.mon.signal()
		s.json(w, 200, map[string]any{"ok": true, "status": s.deviceSnapshot(reg.devices[idx])["status"]})

	case "edit":
		b, _ := s.readBody(r, 1<<20)
		d := &reg.devices[idx]
		oldID := d.ID
		if v, ok := b["name"]; ok {
			n := strings.TrimSpace(s.str(v))
			if n == "" || len(n) > 60 {
				s.err(w, 400, "设备名称不正确")
				return
			}
			d.Name = n
			/* 名称变更时，同步把数据标识改成新名称，并迁移历史数据，
			   避免数据库 / 趋势里仍显示旧名字。 */
			newID := deviceIDFromName(n)
			if newID != "" && newID != oldID && !deviceIDExists(reg.devices, newID) {
				d.ID = newID
				if reg.activeID == oldID {
					reg.activeID = newID
				}
				s.renameDeviceData(oldID, newID)
			}
		}
		if v, ok := b["host"]; ok {
			h := strings.TrimSpace(s.str(v))
			if h == "" {
				s.err(w, 400, "地址格式不正确")
				return
			}
			d.Host = h
		}
		if v, ok := b["port"]; ok {
			p := int(toInt(v))
			if p < 1 || p > 65535 {
				s.err(w, 400, "端口不正确")
				return
			}
			d.Port = p
		}
		if v, ok := b["user"]; ok {
			u := strings.TrimSpace(s.str(v))
			if u == "" {
				s.err(w, 400, "账号不能为空")
				return
			}
			d.User = u
		}
		if v, ok := b["password"]; ok && s.str(v) != "" {
			d.Password = s.str(v)
		}
		if v, ok := b["tls"]; ok {
			d.TLS = toBool(v)
		}
		if v, ok := b["demo"]; ok {
			d.Demo = toBool(v)
		}
		if v, ok := b["enabled"]; ok {
			d.Enabled = toBool(v)
			if d.Enabled {
				d.Mode = "connecting"
			} else {
				d.Mode = "disabled"
			}
		}
		if v, ok := b["dpiDst"]; ok {
			dst, err := normalizeDPIDst(s.str(v))
			if err != nil {
				s.err(w, 400, err.Error())
				return
			}
			d.DPIDst = dst
		}
		snap := d
		s.cfg.Pool.Remove(id)
		reg.save()
		s.mon.signal()
		if d.DPIDst != "" && d.Enabled && !d.Demo && s.routerAutoSetupEnabled() {
			go s.applyRouterDPIConfigForDevice(snap, snap.DPIDst)
		}
		s.json(w, 200, s.deviceListResponse(reg))

	default:
		s.err(w, 400, "不支持的设备操作: "+action)
	}
}

// handleDeviceDelete 处理 DELETE /api/devices/<id>。
func (s *Server) handleDeviceDelete(w http.ResponseWriter, r *http.Request) {
	id := strings.Trim(strings.TrimPrefix(r.URL.Path, "/api/devices/"), "/")
	reg := s.loadDevices()
	idx := -1
	for i := range reg.devices {
		if reg.devices[i].ID == id {
			idx = i
			break
		}
	}
	if idx < 0 {
		s.err(w, 400, "设备不存在")
		return
	}
	if len(reg.devices) == 1 {
		s.err(w, 400, "至少保留一台设备")
		return
	}
	reg.devices = append(reg.devices[:idx], reg.devices[idx+1:]...)
	if reg.activeID == id {
		reg.activeID = firstEnabled(reg.devices)
	}
	reg.save()
	s.cfg.Pool.Remove(id)
	s.mon.signal()
	s.json(w, 200, s.deviceListResponse(reg))
}

func (s *Server) statusSnapshot() map[string]any {
	reg := s.loadDevices()
	devices := reg.list()
	connected, offline, demo := 0, 0, 0
	for _, d := range devices {
		if !d.Enabled {
			continue
		}
		if d.Demo {
			demo++
			connected++
			continue
		}
		if st := s.mon.get(d.ID); st != nil {
			if st.Mode == "live" && st.Connected {
				connected++
			} else if st.Mode == "offline" {
				offline++
			}
		} else if d.Host != "" && d.Host != "127.0.0.1" {
			connected++
		}
	}
	return map[string]any{
		"devices": len(devices), "connected": connected, "offline": offline, "demo": demo,
		"version": s.cfg.Version, "go": true,
		"time": time.Now().UnixMilli(),
	}
}

func (s *Server) handleConfigGet(w http.ResponseWriter, r *http.Request) {
	section := r.URL.Query().Get("section")
	id := r.URL.Query().Get("device")
	reg := s.loadDevices()
	var target *device
	for i := range reg.devices {
		if reg.devices[i].ID == id {
			target = &reg.devices[i]
			break
		}
	}
	if target == nil {
		for i := range reg.devices {
			if reg.devices[i].ID == reg.activeID {
				target = &reg.devices[i]
				break
			}
		}
	}
	if target == nil {
		s.json(w, 200, map[string]any{"rows": []any{}, "section": section, "offline": true, "error": "没有可用设备 / No device", "go": true})
		return
	}
	if target.Demo {
		rows := s.demoRowsFor(target.ID, section)
		if section == "connections" || section == "connections6" {
			rows = s.demoConnectionRows(target.ID, section)
		}
		s.json(w, 200, map[string]any{
			"deviceId": target.ID, "rows": rows, "section": section,
			"demo": true, "offline": false, "go": true,
		})
		return
	}
	if !target.Enabled || target.Host == "127.0.0.1" {
		s.json(w, 200, map[string]any{"deviceId": target.ID, "rows": []any{}, "section": section, "offline": true, "error": "路由器未连接，无法读取真实配置 / Router offline", "go": true})
		return
	}
	if st := s.mon.get(target.ID); st != nil && st.Mode == "offline" {
		s.json(w, 200, map[string]any{"rows": []any{}, "section": section, "offline": true, "error": "设备离线 / offline: " + st.Error, "go": true})
		return
	}
	c, err := s.cfg.Pool.Get(target.ID, routeros.Config{
		Host: target.Host, Port: target.Port, User: target.User,
		Password: target.Password, TLS: target.TLS,
		Timeout: 2500 * time.Millisecond, CmdTimeout: 4 * time.Second,
	})
	if err != nil {
		s.json(w, 200, map[string]any{"rows": []any{}, "section": section, "error": err.Error(), "go": true})
		return
	}
	/* 优先使用 catalog.json 的 sectionMap，覆盖全部 70+ 个配置分类；
	   sectionPath 仅作为 catalog 缺失时的兜底。 */
	sec := s.sectionMap[section]
	path := sec.Path
	if path == "" {
		path = sectionPath(section)
	}
	if path == "" {
		s.json(w, 400, map[string]any{"rows": []any{}, "section": section, "error": "未知配置分类 / unknown section", "go": true})
		return
	}
	reply, err := c.Exec(path + "/print")
	if err != nil || reply.Type == "trap" {
		msg := ""
		if err != nil {
			msg = err.Error()
		} else {
			msg = reply.Message
		}
		s.json(w, 200, map[string]any{"rows": []any{}, "section": section, "error": msg, "go": true})
		return
	}
	rows := make([]map[string]any, 0, len(reply.Items))
	for _, item := range reply.Items {
		row := map[string]any{}
		for k, v := range item {
			row[k] = v
		}
		rows = append(rows, row)
	}
	/* WireGuard peer 在 RouterOS 里的真实字段是 endpoint-address，而前端 schema
	   历史上用的是 endpoint。这里补一个别名，保证列表与编辑回填能读到对端地址，
	   同时保留原始 endpoint-address 字段不变，不影响其它 section。 */
	if section == "wgPeers" {
		for i := range rows {
			if v, ok := rows[i]["endpoint-address"]; ok {
				rows[i]["endpoint"] = v
			}
		}
	}
	if section == "connections" || section == "connections6" {
		for i := range rows {
			rows[i] = normalizeConnectionRow(rows[i])
		}
	}
	s.json(w, 200, map[string]any{
		"deviceId": target.ID, "rows": rows, "section": section,
		"demo": target.Demo, "offline": false, "go": true,
	})
}

// handleConfigPost 实现通用配置写入：add / set / enable / disable / remove / run。
// 路径、可写性、管理员限制全部来自 catalog.json，保持与 Node 版行为一致。
func (s *Server) handleConfigPost(w http.ResponseWriter, r *http.Request) {
	b, _ := s.readBody(r, 1<<20)
	section := s.str(b["section"])
	sec := s.sectionMap[section]
	path := sec.Path
	if path == "" {
		path = sectionPath(section)
	}
	if path == "" {
		s.err(w, 400, "未知配置分类 / unknown section")
		return
	}
	if !sec.Writable && s.sectionMap[section].Path != "" {
		s.err(w, 400, "该分类为只读 / read-only section")
		return
	}
	if sec.AdminOnly && s.access(r).Role != "admin" {
		s.err(w, 403, "仅管理员可修改 / Admins only")
		return
	}
	action := s.str(b["action"])
	if !stringInSlice(action, []string{"add", "set", "enable", "disable", "remove", "run", "move"}) {
		s.err(w, 400, "不支持的操作 / unsupported action")
		return
	}
	ids, _ := b["ids"].([]any)
	idList := []string{}
	for _, v := range ids {
		if id, ok2 := v.(string); ok2 && strings.TrimSpace(id) != "" {
			idList = append(idList, id)
		}
	}
	if action != "add" && len(idList) == 0 && !(action == "set" && sec.Singleton) {
		s.err(w, 400, "请至少选择一条记录 / no record selected")
		return
	}
	reg := s.loadDevices()
	devID := s.str(b["device"])
	if devID == "" {
		devID = r.URL.Query().Get("device")
	}
	var target *device
	if devID != "" {
		for i := range reg.devices {
			if reg.devices[i].ID == devID {
				target = &reg.devices[i]
				break
			}
		}
	}
	if target == nil {
		for i := range reg.devices {
			if reg.devices[i].ID == reg.activeID {
				target = &reg.devices[i]
				break
			}
		}
	}
	if target == nil {
		for i := range reg.devices {
			if reg.devices[i].Enabled {
				target = &reg.devices[i]
				break
			}
		}
	}
	if target == nil {
		s.err(w, 400, "没有可用设备 / no active device")
		return
	}
	values, _ := b["values"].(map[string]any)
	if target.Demo {
		out, err := s.demoApply(target.ID, section, action, idList, values)
		if err != nil {
			s.err(w, 400, err.Error())
			return
		}
		resp := map[string]any{"ok": true, "deviceId": target.ID, "demo": true, "go": true}
		for k, v := range out {
			resp[k] = v
		}
		s.json(w, 200, resp)
		return
	}
	if !target.Enabled || target.Host == "127.0.0.1" {
		s.err(w, 400, "路由器未连接，未写入任何配置 / Router offline - nothing was changed")
		return
	}
	c, err := s.cfg.Pool.Get(target.ID, routeros.Config{
		Host: target.Host, Port: target.Port, User: target.User,
		Password: target.Password, TLS: target.TLS,
		Timeout: 2500 * time.Millisecond, CmdTimeout: 4 * time.Second,
	})
	if err != nil {
		s.err(w, 400, err.Error())
		return
	}
	runPath := sec.RunPath
	if action == "run" && runPath == "" {
		runPath = path
	}
	commandPath := path + "/" + action
	if action == "run" {
		commandPath = runPath
	}
	words := []string{commandPath}
	if len(idList) > 0 {
		words = append(words, "=.id="+idList[0])
	}
	keys := make([]string, 0, len(values))
	for k := range values {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		if strings.TrimSpace(k) == "" || strings.Contains(k, "=") {
			continue
		}
		/* WireGuard peer 的 endpoint 在 RouterOS 里叫 endpoint-address；
		   前端 schema 沿用历史键名 endpoint，这里在写命令时映射，避免
		   “unknown parameter endpoint”。空值照常提交以便清空该字段。 */
		key := k
		if section == "wgPeers" && k == "endpoint" {
			key = "endpoint-address"
		}
		words = append(words, "="+key+"="+s.str(values[k]))
	}
	reply, err := c.Exec(words...)
	if err != nil {
		s.err(w, 400, err.Error())
		return
	}
	if reply.Type == "trap" {
		s.err(w, 400, reply.Message)
		return
	}
	changed := len(idList)
	if changed == 0 {
		changed = 1
	}
	out := map[string]any{"ok": true, "changed": changed, "deviceId": target.ID, "go": true}
	if action == "add" && len(reply.Attrs["ret"]) > 0 {
		out["id"] = reply.Attrs["ret"]
	}
	s.cfg.DB.RecordEvent("config.write", s.currentUser(r), r.RemoteAddr, map[string]any{
		"section": section, "action": action, "device": target.ID,
	})
	s.json(w, 200, out)
}

func stringInSlice(v string, list []string) bool {
	for _, x := range list {
		if x == v {
			return true
		}
	}
	return false
}

// sectionPath 把前端 section id 映射到 RouterOS API 路径。
func sectionPath(section string) string {
	m := map[string]string{
		"interfaces": "/interface", "ipAddresses": "/ip/address", "routes": "/ip/route",
		"dhcpServer": "/ip/dhcp-server", "dhcpClient": "/ip/dhcp-client", "dhcpClients6": "/ipv6/dhcp-client", "dns": "/ip/dns",
		"firewall": "/ip/firewall/filter", "firewallNat": "/ip/firewall/nat",
		"firewallMangle": "/ip/firewall/mangle", "firewallRaw": "/ip/firewall/raw",
		"firewall6Raw": "/ipv6/firewall/raw",
		"users":        "/user", "userGroups": "/user/group", "userActive": "/user/active",
		"wireless": "/interface/wireless", "wireguard": "/interface/wireguard",
		"openvpn": "/interface/openvpn", "pptp": "/interface/pptp-server",
		"l2tp": "/interface/l2tp-server", "ipsec": "/ip/ipsec",
		"system": "/system", "identity": "/system/identity", "ntp": "/system/ntp/client",
		"packages": "/system/package", "resources": "/system/resource",
	}
	return m[section]
}

func (s *Server) handleBackup(w http.ResponseWriter, r *http.Request) {
	files := map[string]string{}
	// 配置型 JSON / 会话密钥（恢复后登录态不失效）
	for _, name := range []string{"devices.json", "topology.json", "update.json", "settings.json", "data-policy.json", "backup-config.json", "session.secret", "secret.key", "auth.json", "notify.json"} {
		if b, err := datapath.Read(s.cfg.DataDir, name); err == nil {
			files[name] = base64.StdEncoding.EncodeToString(b)
		}
	}
	// SQLite 一致性快照
	snap := datapath.Path(s.cfg.DataDir, ".backup-snapshot.db")
	if err := s.cfg.DB.Snapshot(snap); err == nil {
		if b, err := os.ReadFile(snap); err == nil {
			files["ros-center.db"] = base64.StdEncoding.EncodeToString(b)
		}
		os.Remove(snap)
	}
	s.json(w, 200, map[string]any{
		"format": "ros-center-backup", "version": s.cfg.Version,
		"createdAt": time.Now().Format(time.RFC3339), "files": files,
		"icons":            s.readDirBase64("topology-icons", `^(index\.json|[a-zA-Z0-9_\-\p{Han} .]+\.(png|jpe?g|webp|gif|svg))$`),
		"avatar":           s.readDirBase64(filepath.Join("user", "avatar"), `^[a-zA-Z0-9_-]+\.(png|jpe?g|gif|webp)$`),
		"familyAvatar":     s.readDirBase64(filepath.Join("family", "avatar"), `^[^.\/][^\/]*\.(png|jpe?g|gif|webp)$`),
		"enterpriseAvatar": s.readDirBase64(filepath.Join("enterprise", "avatar"), `^[^.\/][^\/]*\.(png|jpe?g|gif|webp)$`),
		"go":               true,
	})
}

/*
migrateDeviceIDs 启动时把历史随机 ID 的设备改成「显示名」作为 ID。

	判定：ID 以 "dev-" 开头或形如 d_xxx，且对应的可读名称尚未被占用。
	只迁移一次（迁移后 ID 即等于名称，不会被再次判定为随机 ID）。
*/
func (s *Server) migrateDeviceIDs() {
	reg := s.loadDevices()
	if len(reg.devices) == 0 {
		return
	}
	changed := false
	reg.mu.Lock()
	for i := range reg.devices {
		d := &reg.devices[i]
		oldID := d.ID
		isRandom := strings.HasPrefix(oldID, "dev-") || strings.HasPrefix(oldID, "d_")
		if !isRandom || strings.TrimSpace(d.Name) == "" {
			continue
		}
		newID := deviceIDFromName(d.Name)
		if newID == "" || newID == oldID || deviceIDExists(reg.devices, newID) {
			continue
		}
		d.ID = newID
		if reg.activeID == oldID {
			reg.activeID = newID
		}
		s.renameDeviceData(oldID, newID)
		changed = true
	}
	reg.mu.Unlock()
	if changed {
		reg.save()
	}
}

/*
renameDeviceData 在设备改名（ID 随之改变）后，把各处引用旧 ID 的数据迁移到新 ID，

	保证历史趋势 / 用量 / 授权 / 拓扑不丢失。
*/
func (s *Server) renameDeviceData(oldID, newID string) {
	if oldID == "" || newID == "" || oldID == newID {
		return
	}
	// 历史采样与用量
	if s.cfg.Metrics != nil {
		s.cfg.Metrics.RenameDevice(oldID, newID)
	}
	// 授权范围
	if s.cfg.DB != nil {
		s.cfg.DB.RenameDevice(oldID, newID)
	}
	// 拓扑：devices map 的 key
	doc := s.loadTopo()
	if v, ok := doc.Devices[oldID]; ok {
		if doc.Devices == nil {
			doc.Devices = map[string]topoDevice{}
		}
		if _, exists := doc.Devices[newID]; !exists {
			doc.Devices[newID] = v
		}
		delete(doc.Devices, oldID)
		s.saveTopo(doc)
	}
	// 断开旧 ID 的连接池条目；新 ID 会按需重连
	s.cfg.Pool.Remove(oldID)
}
