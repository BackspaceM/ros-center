package api

import (
	"encoding/json"
	"fmt"
	"math/rand"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/backspacem/ros-center-go/internal/routeros"
)

// ---- /api/action ----

var actionRe = regexp.MustCompile(`^[a-zA-Z0-9_-]+$`)

func (s *Server) handleAction(w http.ResponseWriter, r *http.Request) {
	if r.Method != "POST" {
		s.err(w, 405, "method not allowed")
		return
	}
	b, _ := s.readBody(r, 1<<20)
	action := s.str(b["action"])
	if !actionRe.MatchString(action) {
		s.err(w, 400, "不支持的操作")
		return
	}
	d := s.deviceFromBody(r, b)
	if d == nil {
		s.err(w, 400, "目标设备不存在，已取消操作")
		return
	}
	params, _ := b["params"].(map[string]any)
	if d.Demo {
		s.handleDemoAction(w, d, action, params)
		return
	}
	c, err := s.deviceClient(d)
	if err != nil {
		s.err(w, 400, err.Error())
		return
	}
	switch action {
	case "reboot", "shutdown":
		path := "/system/reboot"
		if action == "shutdown" {
			path = "/system/shutdown"
		}
		reply, err := c.Exec(path)
		if err != nil {
			s.err(w, 400, err.Error())
			return
		}
		if reply.Type == "trap" {
			s.err(w, 400, reply.Message)
			return
		}
		s.cfg.Pool.Remove(d.ID)
		s.json(w, 200, map[string]any{"ok": true, "action": action})

	case "fwCheck":
		_, _ = c.Exec("/system/package/update/check-for-updates")
		rows, err := execRows(c, "/system/package/update")
		if err != nil {
			s.err(w, 400, err.Error())
			return
		}
		if len(rows) == 0 {
			s.json(w, 200, map[string]any{"ok": true, "status": "", "available": false})
			return
		}
		row := rows[0]
		installed := strV(row, "installed-version")
		latest := strV(row, "latest-version")
		s.json(w, 200, map[string]any{
			"ok": true, "installedVersion": installed, "latestVersion": latest,
			"status": strV(row, "status"), "available": installed != "" && latest != "" && installed != latest,
		})

	case "fwInstall":
		reply, err := c.Exec("/system/package/update/install")
		if err != nil {
			s.err(w, 400, err.Error())
			return
		}
		if reply.Type == "trap" {
			s.err(w, 400, reply.Message)
			return
		}
		s.json(w, 200, map[string]any{"ok": true, "rebooting": true})

	case "backup":
		name := s.str(params["name"])
		name = regexp.MustCompile(`[^a-zA-Z0-9_-]`).ReplaceAllString(name, "")
		if name == "" {
			name = "backup-" + time.Now().Format("2006-01-02")
		}
		reply, err := c.Exec("/system/backup/save", "=name="+name)
		if err != nil {
			s.err(w, 400, err.Error())
			return
		}
		if reply.Type == "trap" {
			s.err(w, 400, reply.Message)
			return
		}
		s.writeBackupStatus(d.ID, name, false, "/flash/"+name+".backup")
		s.json(w, 200, map[string]any{"ok": true, "name": name})

	case "ping":
		address := strings.TrimSpace(s.str(params["address"]))
		if address == "" {
			address = d.Host
		}
		if !reHost.MatchString(address) {
			s.err(w, 400, "地址格式不正确")
			return
		}
		reply, err := c.Exec("/ping", "=address="+address, "=count=5")
		if err != nil {
			s.err(w, 400, err.Error())
			return
		}
		if reply.Type == "trap" {
			s.err(w, 400, reply.Message)
			return
		}
		rows := make([]map[string]string, 0, len(reply.Items))
		rows = append(rows, reply.Items...)
		s.json(w, 200, map[string]any{"ok": true, "rows": rows})

	case "log-clear":
		reply, err := c.Exec("/log/clear")
		if err != nil {
			s.err(w, 400, err.Error())
			return
		}
		if reply.Type == "trap" {
			s.err(w, 400, reply.Message)
			return
		}
		s.json(w, 200, map[string]any{"ok": true})

	default:
		s.err(w, 400, "不支持的操作: "+action)
	}
}

// handleDemoAction 复刻 Node 版 SPECIAL 的演示分支：只做模拟，不对任何真实设备写入。
func (s *Server) handleDemoAction(w http.ResponseWriter, d *device, action string, params map[string]any) {
	switch action {
	case "reboot", "shutdown", "fwInstall":
		s.json(w, 200, map[string]any{"ok": true, "demo": true, "simulated": true})
	case "fwCheck":
		s.json(w, 200, map[string]any{"ok": true, "demo": true, "version": "7.25.2", "available": false})
	case "backup":
		name := s.str(params["name"])
		name = regexp.MustCompile(`[^a-zA-Z0-9_-]`).ReplaceAllString(name, "")
		if name == "" {
			name = "backup-" + time.Now().Format("2006-01-02")
		}
		s.writeBackupStatus(d.ID, name, true, "/flash/"+name+".backup")
		s.json(w, 200, map[string]any{"ok": true, "name": name, "demo": true, "simulated": true})
	case "ping":
		address := strings.TrimSpace(s.str(params["address"]))
		if address == "" {
			address = d.Host
		}
		if !reHost.MatchString(address) {
			s.err(w, 400, "地址格式不正确")
			return
		}
		rows := make([]map[string]string, 0, 5)
		for i := 1; i <= 5; i++ {
			rows = append(rows, map[string]string{
				"seq": strconv.Itoa(i), "host": address,
				"time": fmt.Sprintf("%.2fms", 1+rand.Float64()*3),
				"ttl":  "64", "size": "56",
			})
		}
		s.json(w, 200, map[string]any{"ok": true, "rows": rows, "demo": true, "simulated": true})
	case "log-clear":
		s.demoLogClear(d.ID)
		s.json(w, 200, map[string]any{"ok": true, "demo": true, "simulated": true})
	default:
		s.err(w, 400, "不支持的操作: "+action)
	}
}

// ---- /api/routeros/export|import ----

func (s *Server) handleRouterOSExport(w http.ResponseWriter, r *http.Request) {
	d := s.selectedDevice(r)
	if d == nil {
		s.err(w, 400, "没有可用设备 / No device")
		return
	}
	name := regexp.MustCompile(`[^a-zA-Z0-9_-]`).ReplaceAllString(r.URL.Query().Get("name"), "")
	if name == "" {
		name = "routeros-full-" + time.Now().Format("2006-01-02")
	}
	if d.Demo {
		s.json(w, 200, map[string]any{
			"name": name, "demo": true,
			"text": "# ROS Center DEMO - RouterOS full export\n/interface print\n", "go": true,
		})
		return
	}
	c, err := s.deviceClient(d)
	if err != nil {
		s.err(w, 400, err.Error())
		return
	}
	/* RouterOS v7 的 /export 经 API 只回空 !done；标准做法是导出到文件后用 FTP 读回全文。 */
	fileName := "ros-center-export-" + strconv.FormatInt(time.Now().UnixMilli(), 36)
	reply, err := c.Exec("/export", "=file="+fileName, "=show-sensitive=yes")
	if err != nil {
		s.err(w, 400, err.Error())
		return
	}
	if reply.Type == "trap" {
		reply, err = c.Exec("/export", "=file="+fileName, "=hide-sensitive=no")
		if err != nil {
			s.err(w, 400, err.Error())
			return
		}
		if reply.Type == "trap" {
			s.err(w, 400, reply.Message)
			return
		}
	}
	buf, err := ftpRetrieveBuffer(d.Host, 21, d.User, d.Password, fileName+".rsc", 30*time.Second, false)
	if err != nil {
		s.err(w, 400, "读取导出文件失败: "+err.Error())
		return
	}
	text := strings.TrimRight(string(buf), "\n")
	if strings.TrimSpace(text) == "" {
		s.err(w, 400, "路由器未返回配置内容（检查 read 权限及 FTP 服务是否开启）")
		return
	}
	s.writeBackupStatus(d.ID, name, false, "完整导出 / Full export · "+name+".rsc")
	s.json(w, 200, map[string]any{"name": name, "text": text + "\n", "sensitive": true, "go": true})
}

func splitCommandWords(line string) []string {
	line = strings.TrimSpace(strings.TrimSuffix(strings.TrimSpace(line), ";"))
	if line == "" || strings.HasPrefix(line, "#") {
		return nil
	}
	var out []string
	var cur strings.Builder
	inQuote := false
	for _, ch := range line {
		switch {
		case ch == '"':
			inQuote = !inQuote
			cur.WriteRune(ch)
		case (ch == ' ' || ch == '\t') && !inQuote:
			if cur.Len() > 0 {
				out = append(out, cur.String())
				cur.Reset()
			}
		default:
			cur.WriteRune(ch)
		}
	}
	if cur.Len() > 0 {
		out = append(out, cur.String())
	}
	for i := range out {
		out[i] = strings.Trim(out[i], `"`)
	}
	return out
}

func (s *Server) rollbackName() string {
	return "ros-center-before-import-" + time.Now().Format("20060102-150405")
}

func (s *Server) handleRouterOSImport(w http.ResponseWriter, r *http.Request) {
	if r.Method != "POST" {
		s.err(w, 405, "method not allowed")
		return
	}
	b, _ := s.readBody(r, 8<<20)
	text := s.str(b["text"])
	if strings.TrimSpace(text) == "" {
		s.err(w, 400, "配置内容为空")
		return
	}
	d := s.deviceFromBody(r, b)
	if d == nil {
		s.err(w, 400, "没有可用设备")
		return
	}
	if d.Demo {
		s.json(w, 200, map[string]any{"ok": true, "demo": true, "simulated": true, "lines": len(strings.Split(text, "\n"))})
		return
	}
	c, err := s.deviceClient(d)
	if err != nil {
		s.err(w, 400, err.Error())
		return
	}
	roll := s.rollbackName()
	_, _ = c.Exec("/system/backup/save", "=name="+roll)
	executed := 0
	failed := []map[string]string{}
	lines := strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n")
	for _, line := range lines {
		words := splitCommandWords(line)
		if len(words) == 0 || !strings.HasPrefix(words[0], "/") {
			continue
		}
		reply, err := c.Exec(words...)
		if err != nil {
			failed = append(failed, map[string]string{"line": line, "error": err.Error()})
		} else if reply.Type == "trap" {
			failed = append(failed, map[string]string{"line": line, "error": reply.Message})
		} else {
			executed++
		}
	}
	s.json(w, 200, map[string]any{
		"ok": len(failed) == 0, "executed": executed, "failed": failed,
		"rollback": roll, "total": len(lines),
	})
}

func (s *Server) handleRouterOSImportFile(w http.ResponseWriter, r *http.Request) {
	if r.Method != "POST" {
		s.err(w, 405, "method not allowed")
		return
	}
	b, _ := s.readBody(r, 1<<20)
	file := filepath.Base(strings.TrimSpace(s.str(b["file"])))
	if !regexp.MustCompile(`^[a-zA-Z0-9_.-]+\.rsc$`).MatchString(file) {
		s.err(w, 400, "请选择路由 flash 中的 .rsc 文件")
		return
	}
	d := s.deviceFromBody(r, b)
	if d == nil {
		s.err(w, 400, "目标设备不存在")
		return
	}
	if d.Demo {
		s.json(w, 200, map[string]any{"ok": true, "demo": true, "simulated": true, "file": file})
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
	found := false
	for _, row := range rows {
		if strV(row, "name") == file {
			found = true
			break
		}
	}
	if !found {
		s.err(w, 400, "路由器上未找到该文件: "+file)
		return
	}
	roll := s.rollbackName()
	_, _ = c.Exec("/system/backup/save", "=name="+roll)
	reply, err := c.Exec("/import", "=file-name="+file)
	if err != nil || reply.Type == "trap" {
		msg := "导入失败"
		if reply.Type == "trap" {
			msg = reply.Message
		} else if err != nil {
			msg = err.Error()
		}
		s.err(w, 400, msg)
		return
	}
	s.json(w, 200, map[string]any{"ok": true, "file": file, "rollback": roll})
}

// ---- /api/quicksetup ----

func quickScript(b map[string]any) (string, []string, []string) {
	lines := []string{}
	warnings := []string{}
	summary := []string{}
	if v := strings.TrimSpace(fmt.Sprint(b["identity"])); v != "" && v != "<nil>" {
		lines = append(lines, "/system/identity/set name="+quote(v))
		summary = append(summary, "设置设备名称: "+v)
	}
	if v := strings.TrimSpace(fmt.Sprint(b["ip"])); v != "" && v != "<nil>" {
		lines = append(lines, "/ip/address/add address="+quote(v)+" interface="+quote(fmt.Sprint(b["interface"])))
		summary = append(summary, "设置 IP: "+v)
	}
	if v := strings.TrimSpace(fmt.Sprint(b["gateway"])); v != "" && v != "<nil>" {
		lines = append(lines, "/ip/route/add dst-address=0.0.0.0/0 gateway="+quote(v))
		summary = append(summary, "设置网关: "+v)
	}
	if v := strings.TrimSpace(fmt.Sprint(b["dns"])); v != "" && v != "<nil>" {
		lines = append(lines, "/ip/dns/set servers="+quote(v))
		summary = append(summary, "设置 DNS: "+v)
	}
	if toBool(b["dhcpServer"]) {
		lines = append(lines, "/ip/dhcp-server/add name=ros-center-dhcp interface="+quote(fmt.Sprint(b["dhcpInterface"]))+" address-pool=default-dhcp")
		summary = append(summary, "启用 DHCP 服务器")
	}
	if toBool(b["dhcpClient"]) {
		lines = append(lines, "/ip/dhcp-client/add interface="+quote(fmt.Sprint(b["wanInterface"])))
		summary = append(summary, "启用 DHCP 客户端")
	}
	if toBool(b["firewall"]) {
		lines = append(lines,
			"/ip/firewall/filter/add chain=input action=drop connection-state=invalid",
			"/ip/firewall/filter/add chain=forward action=drop connection-state=invalid")
		summary = append(summary, "添加基础防火墙规则")
		warnings = append(warnings, "防火墙规则会拦截无效连接，请确认业务不受影响")
	}
	if v := strings.TrimSpace(fmt.Sprint(b["newPassword"])); v != "" && v != "<nil>" {
		lines = append(lines, "/user/set 0 password="+quote(v))
		summary = append(summary, "修改管理员密码")
		warnings = append(warnings, "执行后会同步更新 ros-center 中保存的连接凭据")
	}
	if len(lines) == 0 {
		warnings = append(warnings, "未识别到任何配置项，脚本为空")
	}
	return strings.Join(lines, "\n"), summary, warnings
}

func quote(v string) string {
	v = strings.TrimSpace(v)
	if v == "<nil>" {
		return ""
	}
	if strings.ContainsAny(v, " \t") && !strings.HasPrefix(v, `"`) {
		return `"` + strings.ReplaceAll(v, `"`, `\"`) + `"`
	}
	return v
}

func (s *Server) handleQuickSetup(w http.ResponseWriter, r *http.Request) {
	if r.Method != "POST" {
		s.err(w, 405, "method not allowed")
		return
	}
	b, _ := s.readBody(r, 1<<20)
	script, summary, warnings := quickScript(b)
	masked := regexp.MustCompile(`(?i)(password=)[^\s]+`).ReplaceAllString(script, "${1}******")
	switch r.URL.Path {
	case "/api/quicksetup/preview":
		s.json(w, 200, map[string]any{
			"ok": true, "summary": summary, "warnings": warnings,
			"steps": len(strings.Split(script, "\n")), "script": masked, "go": true,
		})
	case "/api/quicksetup/script":
		s.json(w, 200, map[string]any{
			"ok": true, "name": "ros-center-quicksetup", "script": script,
			"warnings": warnings, "go": true,
		})
	case "/api/quicksetup/apply":
		d := s.deviceFromBody(r, b)
		if d == nil {
			s.err(w, 400, "没有可用设备")
			return
		}
		if d.Demo {
			s.json(w, 200, map[string]any{
				"ok": true, "demo": true, "simulated": true, "executed": 0, "removed": 0,
				"credentialsSynced": false, "summary": summary, "script": masked,
				"warnings": append(warnings, "演示模式：仅生成脚本，不会对路由器写入任何配置"),
				"errors":   []string{}, "go": true,
			})
			return
		}
		c, err := s.deviceClient(d)
		if err != nil {
			s.err(w, 400, "路由器未连接，未写入任何配置: "+err.Error())
			return
		}
		executed := 0
		errors := []string{}
		for _, line := range strings.Split(script, "\n") {
			words := splitCommandWords(line)
			if len(words) == 0 {
				continue
			}
			reply, err := c.Exec(words...)
			if err != nil {
				errors = append(errors, err.Error())
			} else if reply.Type == "trap" {
				errors = append(errors, reply.Message)
			} else {
				executed++
			}
		}
		credSynced := false
		if newUser := s.str(b["newUser"]); newUser != "" && len(errors) == 0 {
			reg := s.loadDevices()
			for i := range reg.devices {
				if reg.devices[i].ID == d.ID {
					reg.devices[i].User = newUser
					if p := s.str(b["newPassword"]); p != "" {
						reg.devices[i].Password = p
					}
					reg.save()
					s.cfg.Pool.Remove(d.ID)
					credSynced = true
					break
				}
			}
		}
		s.json(w, 200, map[string]any{
			"ok": len(errors) == 0, "executed": executed, "removed": 0,
			"skipped": 0, "credentialsSynced": credSynced,
			"errors": errors, "warnings": warnings, "summary": summary, "script": masked,
		})
	default:
		s.err(w, 404, "unknown quicksetup action")
	}
}

// ---- /api/update/* ----

func (s *Server) updateStateFile() string {
	return filepath.Join(s.cfg.DataDir, "update-state.json")
}

func (s *Server) loadUpdateState() map[string]any {
	out := map[string]any{}
	if b, err := os.ReadFile(s.updateStateFile()); err == nil {
		_ = json.Unmarshal(b, &out)
	}
	return out
}

func (s *Server) updateConfig() map[string]any {
	state := s.loadUpdateState()
	cfg := map[string]any{"enabled": true, "channel": "stable", "source": "dockerhub", "intervalHours": 6}
	if v, ok := state["config"].(map[string]any); ok {
		for k, x := range v {
			cfg[k] = x
		}
	}
	for k, v := range state {
		if k == "config" || k == "status" {
			continue
		}
		cfg[k] = v
	}
	return cfg
}

func (s *Server) updateStatus() map[string]any {
	state := s.loadUpdateState()
	st := map[string]any{
		"ok": true, "currentVersion": s.cfg.Version,
		"latest":    map[string]any{"version": s.cfg.Version, "publishedAt": 0},
		"hasUpdate": false, "updateAvailable": false, "checkedAt": int64(0),
		"error": "", "state": "idle",
	}
	if v, ok := state["status"].(map[string]any); ok {
		for k, x := range v {
			st[k] = x
		}
	}
	return st
}

func (s *Server) handleUpdateStatus(w http.ResponseWriter, r *http.Request) {
	s.json(w, 200, map[string]any{
		"config":  s.updateConfig(),
		"status":  s.updateStatus(),
		"runtime": map[string]any{"runtime": "docker", "selfUpdate": "docker", "version": s.cfg.Version, "platform": "linux/amd64"},
		"limits": map[string]any{
			"selfReplace": false, "selfUpdateKind": "docker", "source": "dockerhub",
			"dockerCommand": "docker pull <image> && docker compose up -d",
		},
		"go": true,
	})
}

func (s *Server) handleUpdateCheck(w http.ResponseWriter, r *http.Request) {
	// 当前 Go 构建没有独立发布源：以二进制版本为准，避免“永远提示有更新”。
	checkedAt := time.Now().UnixMilli()
	status := map[string]any{
		"ok": true, "currentVersion": s.cfg.Version,
		"latest":    map[string]any{"version": s.cfg.Version, "publishedAt": 0, "notes": ""},
		"hasUpdate": false,
		"checkedAt": checkedAt,
		"error":     "",
		"state":     "idle",
	}
	state := s.loadUpdateState()
	state["status"] = status
	state["checkedAt"] = checkedAt
	if raw, err := json.MarshalIndent(state, "", "  "); err == nil {
		_ = os.WriteFile(s.updateStateFile(), raw, 0600)
	}
	s.json(w, 200, map[string]any{
		"ok": true, "status": status, "config": s.updateConfig(),
		"runtime": map[string]any{"runtime": "docker", "selfUpdate": "docker", "version": s.cfg.Version, "platform": "linux/amd64"},
		"go":      true,
	})
}

func (s *Server) handleUpdateConfig(w http.ResponseWriter, r *http.Request) {
	b, _ := s.readBody(r, 1<<20)
	out := map[string]any{"enabled": true, "channel": "stable", "source": "local"}
	for _, k := range []string{"enabled", "channel", "proxy", "interval"} {
		if v, ok := b[k]; ok {
			out[k] = v
		}
	}
	raw, _ := json.MarshalIndent(out, "", "  ")
	_ = os.WriteFile(filepath.Join(s.cfg.DataDir, "update-state.json"), raw, 0600)
	s.json(w, 200, map[string]any{"ok": true, "config": out})
}

func (s *Server) handleSelfUpdate(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path == "/api/update/self/status" {
		s.json(w, 200, map[string]any{
			"ok": true, "kind": "docker", "available": false,
			"reason":  "Go 版请通过 docker pull 更新 / update via docker pull",
			"runtime": map[string]any{"runtime": "docker"}, "go": true,
		})
		return
	}
	s.json(w, 200, map[string]any{
		"ok": false, "kind": "docker", "applied": false,
		"reason": "Go 版不支持容器内置自更新，请在宿主机执行 docker pull ros-center-go:v1 && docker compose up -d",
		"go":     true,
	})
}

// ---- /api/ping/stream (SSE) ----

func (s *Server) handlePingStream(w http.ResponseWriter, r *http.Request) {
	address := strings.TrimSpace(r.URL.Query().Get("address"))
	if address == "" {
		s.err(w, 400, "请填写目标地址 / Address is required")
		return
	}
	if !reHost.MatchString(address) {
		s.err(w, 400, "地址格式不正确")
		return
	}
	count := int(toInt(r.URL.Query().Get("count")))
	if count < 1 {
		count = 5
	}
	d := s.selectedDevice(r)
	if d == nil {
		s.err(w, 400, "没有可用设备 / No device")
		return
	}
	flusher, ok := w.(http.Flusher)
	if !ok {
		s.err(w, 500, "streaming unsupported")
		return
	}
	w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")
	w.WriteHeader(200)
	send := func(v any) {
		b, _ := json.Marshal(v)
		fmt.Fprintf(w, "data: %s\n\n", b)
		flusher.Flush()
	}
	if d.Demo {
		for i := 1; i <= count; i++ {
			select {
			case <-r.Context().Done():
				return
			case <-time.After(650 * time.Millisecond):
			}
			send(map[string]any{"row": map[string]string{
				"seq": strconv.Itoa(i), "host": address,
				"time": fmt.Sprintf("%.2fms", 1+rand.Float64()*3),
				"ttl":  "64", "size": "56",
			}})
		}
		send(map[string]any{"done": true, "demo": true})
		return
	}
	cl, err := routeros.Dial(routeros.Config{
		Host: d.Host, Port: d.Port, User: d.User, Password: d.Password, TLS: d.TLS,
		Timeout: 2500 * time.Millisecond, CmdTimeout: time.Duration(count+10) * time.Second,
	})
	if err != nil {
		send(map[string]any{"error": "路由器未连接，无法执行真实 ping / Router offline"})
		return
	}
	defer cl.Close()
	reply, err := cl.ExecStream(func(item map[string]string) {
		if item["seq"] != "" || item["time"] != "" {
			send(map[string]any{"row": item})
		}
	}, "/ping", "=address="+address, "=count="+strconv.Itoa(count))
	if err != nil {
		send(map[string]any{"error": err.Error()})
		return
	}
	if reply.Type == "trap" {
		send(map[string]any{"error": reply.Message})
		return
	}
	send(map[string]any{"done": true})
}

// ---- /api/wifi/scan ----

func (s *Server) handleWifiScan(w http.ResponseWriter, r *http.Request) {
	if r.Method != "POST" {
		s.err(w, 405, "method not allowed")
		return
	}
	b, _ := s.readBody(r, 1<<20)
	iface := strings.TrimSpace(s.str(b["interface"]))
	if !regexp.MustCompile(`^[A-Za-z0-9_.:-]+$`).MatchString(iface) {
		s.err(w, 400, "请选择无线接口")
		return
	}
	d := s.deviceFromBody(r, b)
	if d == nil {
		s.err(w, 404, "设备不存在")
		return
	}
	if d.Demo {
		s.json(w, 200, map[string]any{"ok": true, "demo": true, "interface": iface, "rows": []any{}, "note": "演示模式未连接设备，无法执行真实扫描"})
		return
	}
	c, err := s.deviceClient(d)
	if err != nil {
		s.json(w, 200, map[string]any{"ok": false, "interface": iface, "rows": []any{}, "error": "路由器未连接，无法扫描"})
		return
	}
	duration := int(toInt(b["duration"]))
	if duration < 3 {
		duration = 5
	}
	if duration > 15 {
		duration = 15
	}
	reply, err := c.Exec("/interface/wifi/scan", "=interface="+iface, "=duration="+strconv.Itoa(duration)+"s")
	if err != nil || reply.Type == "trap" {
		reply, err = c.Exec("/interface/wireless/scan", "=interface="+iface, "=duration="+strconv.Itoa(duration))
	}
	if err != nil || reply.Type == "trap" {
		msg := "扫描失败"
		if reply.Type == "trap" {
			msg = reply.Message
		} else if err != nil {
			msg = err.Error()
		}
		s.json(w, 200, map[string]any{"ok": false, "interface": iface, "rows": []any{}, "error": msg})
		return
	}
	rows := []map[string]any{}
	for _, item := range reply.Items {
		row := map[string]any{}
		for k, v := range item {
			row[k] = v
		}
		rows = append(rows, row)
	}
	s.json(w, 200, map[string]any{"ok": true, "interface": iface, "duration": duration, "rows": rows})
}

// ---- /api/link-quality/netwatch ----

// qualityManaged 读取本程序创建/托管的 Netwatch 条目（host + .id），
// 用于精确更新与删除，避免误删用户手工添加的探测目标。
func (s *Server) qualityManaged() map[string][]map[string]any {
	m := map[string][]map[string]any{}
	raw, err := os.ReadFile(filepath.Join(s.cfg.DataDir, "quality-netwatch.json"))
	if err == nil {
		_ = json.Unmarshal(raw, &m)
	}
	return m
}

func (s *Server) saveQualityManaged(m map[string][]map[string]any) {
	raw, _ := json.MarshalIndent(m, "", "  ")
	_ = os.WriteFile(filepath.Join(s.cfg.DataDir, "quality-netwatch.json"), append(raw, '\n'), 0600)
}

var netwatchIntervalRe = regexp.MustCompile(`^\d+\s*(?:ms|s|m|h)$`)

func (s *Server) handleQualityNetwatch(w http.ResponseWriter, r *http.Request) {
	if r.Method != "POST" {
		s.err(w, 405, "method not allowed")
		return
	}
	b, _ := s.readBody(r, 1<<20)
	d := s.deviceFromBody(r, b)
	if d == nil {
		s.err(w, 400, "没有可用设备")
		return
	}
	type qTarget struct{ Host, Label string }
	list := []qTarget{}
	if raw, ok := b["targets"].([]any); ok {
		for _, v := range raw {
			t, ok := v.(map[string]any)
			if !ok {
				continue
			}
			host := strings.TrimSpace(s.str(t["host"]))
			if !reHost.MatchString(host) {
				continue
			}
			list = append(list, qTarget{Host: host, Label: strings.TrimSpace(s.str(t["label"]))})
			if len(list) >= 5 {
				break
			}
		}
	}
	iv := strings.TrimSpace(s.str(b["interval"]))
	if !netwatchIntervalRe.MatchString(iv) {
		iv = "1m"
	}
	var c *routeros.Client
	rows := []map[string]string{}
	if d.Demo {
		rows = s.demoTopoRows(d.ID, "netwatch")
	} else {
		cl, err := s.deviceClient(d)
		if err != nil {
			s.err(w, 400, "路由器未连接，无法写入 Netwatch / Router offline")
			return
		}
		c = cl
		rows, err = execRows(c, "/tool/netwatch")
		if err != nil {
			s.err(w, 400, "读取 Netwatch 失败: "+err.Error())
			return
		}
	}
	findByID := func(id string) map[string]string {
		for _, row := range rows {
			if strV(row, ".id") == id {
				return row
			}
		}
		return nil
	}
	findByHost := func(host string) map[string]string {
		for _, row := range rows {
			if strV(row, "host") == host {
				return row
			}
		}
		return nil
	}
	execCmd := func(words ...string) error {
		if d.Demo {
			return nil
		}
		reply, err := c.Exec(words...)
		if err != nil {
			return err
		}
		if reply.Type == "trap" {
			return apiError(reply.Message)
		}
		return nil
	}
	all := s.qualityManaged()
	owned := all[d.ID]
	wanted := map[string]bool{}
	for _, t := range list {
		wanted[t.Host] = true
	}
	ownedIDs := map[string]bool{}
	for _, rec := range owned {
		if id := fmt.Sprint(rec["id"]); id != "" && id != "<nil>" {
			ownedIDs[id] = true
		}
	}
	added, updated, removed := 0, 0, 0
	/* 1) 移除从列表删除且由本程序托管的条目 */
	for _, rec := range owned {
		host := fmt.Sprint(rec["host"])
		if wanted[host] {
			continue
		}
		id := fmt.Sprint(rec["id"])
		row := findByID(id)
		if row == nil {
			continue
		}
		if d.Demo {
			_, _ = s.demoApply(d.ID, "netwatch", "remove", []string{id}, nil)
		} else if err := execCmd("/tool/netwatch/remove", "=.id="+id); err != nil {
			s.err(w, 400, err.Error())
			return
		}
		delete(ownedIDs, id)
		removed++
	}
	/* 2) 已存在则按托管关系更新备注/间隔，不存在则新增 */
	for _, t := range list {
		row := findByHost(t.Host)
		comment := t.Label
		if comment == "" {
			comment = t.Host
		}
		if len(comment) > 100 {
			comment = comment[:100]
		}
		if row != nil {
			id := strV(row, ".id")
			if ownedIDs[id] && (strV(row, "comment") != comment || strV(row, "interval") != iv) {
				if d.Demo {
					_, _ = s.demoApply(d.ID, "netwatch", "set", []string{id}, map[string]any{"comment": comment, "interval": iv})
				} else if err := execCmd("/tool/netwatch/set", "=.id="+id, "=comment="+comment, "=interval="+iv); err != nil {
					s.err(w, 400, err.Error())
					return
				}
				updated++
			}
			if !ownedIDs[id] {
				ownedIDs[id] = true
				updated++
			}
			continue
		}
		if d.Demo {
			_, _ = s.demoApply(d.ID, "netwatch", "add", nil, map[string]any{
				"host": t.Host, "type": "icmp", "interval": iv, "comment": comment,
				"status": "up", "since": "00:00:01",
			})
		} else if err := execCmd("/tool/netwatch/add", "=host="+t.Host, "=type=icmp", "=interval="+iv, "=comment="+comment); err != nil {
			s.err(w, 400, err.Error())
			return
		}
		added++
	}
	/* 3) 重新读取，按 host 回填新增条目的 .id，供下次精确更新/删除 */
	fresh := rows
	if d.Demo {
		fresh = s.demoTopoRows(d.ID, "netwatch")
	} else if rr, err := execRows(c, "/tool/netwatch"); err == nil {
		fresh = rr
	}
	next := []map[string]any{}
	for _, t := range list {
		for _, row := range fresh {
			if strV(row, "host") == t.Host {
				next = append(next, map[string]any{"host": t.Host, "id": strV(row, ".id")})
				break
			}
		}
	}
	all[d.ID] = next
	s.saveQualityManaged(all)
	s.json(w, 200, map[string]any{
		"ok": true, "added": added, "updated": updated, "removed": removed,
		"total": len(next), "interval": iv, "go": true,
	})
}
