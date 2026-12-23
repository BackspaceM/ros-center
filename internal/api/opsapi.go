package api

import (
	"encoding/json"
	"fmt"
	"math/rand"
	"net/http"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/backspacem/ros-center-go/internal/datapath"
	"github.com/backspacem/ros-center-go/internal/routeros"
)

// ---- /api/action ----

/*
RouterOS 的 /system/package/update/check-for-updates 只是触发后台查询，

	命令本身立即返回；此时 latest-version 为空、status 形如
	"finding out latest version..." / "checking for updates..."。
	若立刻读表会把「正在检查」当成「已是最新」。这里轮询等结果落库，
	直到 latest-version 有值、或 status 进入终态（含 up to date / new version /
	failed 等），最多等 15 秒；超时则返回最后一次读到的行，由调用方按空值处理。
*/
func waitFirmwareUpdate(c *routeros.Client) map[string]string {
	var row map[string]string
	deadline := time.Now().Add(20 * time.Second)
	for {
		rows, err := execRows(c, "/system/package/update")
		if err == nil && len(rows) > 0 {
			row = rows[0]
			latest := strV(row, "latest-version")
			status := strings.ToLower(strV(row, "status"))
			pending := strings.Contains(status, "finding out") ||
				strings.Contains(status, "checking") ||
				strings.Contains(status, "updating")
			if latest != "" && !pending {
				return row
			}
			/* status 明确报错也是终态，无需继续等待 */
			if status != "" && !pending && (strings.Contains(status, "fail") ||
				strings.Contains(status, "error") || strings.Contains(status, "unable")) {
				return row
			}
		}
		if time.Now().After(deadline) {
			if row == nil {
				row = map[string]string{}
			}
			return row
		}
		time.Sleep(2 * time.Second)
	}
}

// fwInstallJob 是固件更新进度的共享快照：后台任务是唯一写入方，
// 所有页面通过 /api/firmware/progress 读同一份，避免各自轮询 RouterOS。
type fwInstallJob struct {
	DeviceID         string `json:"deviceId"`
	StartedAt        int64  `json:"startedAt"`
	UpdatedAt        int64  `json:"updatedAt"`
	Phase            string `json:"phase"` // starting / downloading / installing / rebooting / done / error
	Pct              int    `json:"pct"`   // -1 表示未知
	Downloaded       string `json:"downloaded"`
	Status           string `json:"status"`
	Error            string `json:"error"`
	TargetVersion    string `json:"targetVersion,omitempty"`
	InstalledVersion string `json:"installedVersion,omitempty"`
	sawActivity      bool   // 是否真实观察到下载/安装/重启活动，防止把断连误报为成功
}

const (
	fwJobKeepAfterDone = 10 * time.Minute
	fwJobWatchEvery    = 2 * time.Second
	fwInstallTimeout   = 5 * time.Minute
	fwRebootWait       = 3 * time.Minute
	fwInstallPoolKey   = "#fwInstall"
	fwStatusPoolKey    = "#fwStatus"
	/* 安装/重启阶段没有可信百分比，进度条封顶到 95%，100% 只留给版本核验通过 */
	fwPendingPct = 95
)

var (
	fwPctRe  = regexp.MustCompile(`(?i)(?:downloaded|downloading)[^\d]*(\d{1,3})\s*%`)
	fwSizeRe = regexp.MustCompile(`(?i)\(([\d.]+\s*[KMGT]i?B)\)`)
)

// parseFwStatus 从 RouterOS 的 status 文案解析阶段、下载百分比和已下载大小。
// 只有 download 阶段有真实百分比；installing/rebooting 返回 -1，避免伪造 100%。
func parseFwStatus(status string) (phase string, pct int, downloaded string) {
	s := strings.TrimSpace(status)
	low := strings.ToLower(s)
	pct = -1
	if low == "" {
		return "starting", -1, ""
	}
	if strings.Contains(low, "fail") || strings.Contains(low, "error") || strings.Contains(low, "unable") {
		return "error", -1, ""
	}
	if m := fwPctRe.FindStringSubmatch(s); len(m) == 2 {
		if n, e := strconv.Atoi(m[1]); e == nil && n >= 0 && n <= 100 {
			pct = n
		}
	}
	if m := fwSizeRe.FindStringSubmatch(s); len(m) == 2 {
		downloaded = m[1]
	}
	switch {
	case strings.Contains(low, "download"):
		return "downloading", pct, downloaded
	case strings.Contains(low, "reboot"):
		return "rebooting", -1, downloaded
	case strings.Contains(low, "install") || strings.Contains(low, "updating"):
		return "installing", -1, downloaded
	default:
		return "starting", pct, downloaded
	}
}

func (s *Server) fwStartInstallJob(d *device) bool {
	id := d.ID
	now := time.Now().UnixMilli()
	s.fwMu.Lock()
	defer s.fwMu.Unlock()
	if s.fwJobs == nil {
		s.fwJobs = map[string]*fwInstallJob{}
	}
	if cur := s.fwJobs[id]; cur != nil {
		/* 只拦截进行中的任务；终态（done/error）允许立即重试，
		   否则失败后 10 分钟内会被静默当作「已在后台进行」而无法重试。 */
		if cur.Phase != "done" && cur.Phase != "error" {
			return false
		}
	}
	s.fwJobs[id] = &fwInstallJob{DeviceID: id, StartedAt: now, UpdatedAt: now, Phase: "starting", Pct: -1}
	return true
}

// fwUpdateProgress 更新共享快照；终态后不再被后台轮询覆盖。
func (s *Server) fwUpdateProgress(id string, fn func(*fwInstallJob)) {
	s.fwMu.Lock()
	defer s.fwMu.Unlock()
	j := s.fwJobs[id]
	if j == nil || j.Phase == "done" || j.Phase == "error" {
		return
	}
	fn(j)
	j.UpdatedAt = time.Now().UnixMilli()
}

// fwFinishProgress 写入终态（done / error）；已终态时不重复覆盖。
func (s *Server) fwFinishProgress(id, phase, status, errMsg, installed string) {
	s.fwMu.Lock()
	defer s.fwMu.Unlock()
	j := s.fwJobs[id]
	if j == nil || j.Phase == "done" || j.Phase == "error" {
		return
	}
	j.Phase = phase
	j.Status = status
	j.Error = errMsg
	if installed != "" {
		j.InstalledVersion = installed
	}
	if phase == "done" {
		j.Pct = 100
	}
	j.UpdatedAt = time.Now().UnixMilli()
}

func (s *Server) fwProgressSnapshot(id string) map[string]any {
	s.fwMu.Lock()
	defer s.fwMu.Unlock()
	j := s.fwJobs[id]
	if j == nil || time.Since(time.UnixMilli(j.UpdatedAt)) > fwJobKeepAfterDone {
		return map[string]any{"active": false, "phase": "idle", "pct": -1}
	}
	active := j.Phase != "done" && j.Phase != "error"
	return map[string]any{
		"active": active, "deviceId": j.DeviceID, "phase": j.Phase, "pct": j.Pct,
		"downloaded": j.Downloaded, "status": j.Status, "error": j.Error,
		"targetVersion": j.TargetVersion, "installedVersion": j.InstalledVersion,
		"startedAt": j.StartedAt, "updatedAt": j.UpdatedAt,
	}
}

// fwReadUpdate 通过共享连接池的独立状态槽位读取更新表，
// 不受 poller 的离线标志影响（重启期间需要主动复核）。
func (s *Server) fwReadUpdate(d *device) (map[string]string, error) {
	c, err := s.cfg.Pool.Get(d.ID+fwStatusPoolKey, routerosCfg(*d))
	if err != nil {
		return nil, err
	}
	rows, err := execRows(c, "/system/package/update")
	if err != nil {
		return nil, err
	}
	if len(rows) == 0 {
		return map[string]string{}, nil
	}
	return rows[0], nil
}

// fwWatchProgress 通过共享连接池每 2 秒读一次更新表，刷新共享进度快照。
func (s *Server) fwWatchProgress(d *device, stop <-chan struct{}) {
	tick := time.NewTicker(fwJobWatchEvery)
	defer tick.Stop()
	for {
		select {
		case <-stop:
			return
		case <-tick.C:
		}
		row, err := s.fwReadUpdate(d)
		if err != nil {
			continue // 重启期间连接短暂不可用，保留上次进度
		}
		status := strV(row, "status")
		phase, pct, downloaded := parseFwStatus(status)
		if phase == "error" {
			continue // 终态只由 install 主任务判定
		}
		s.fwUpdateProgress(d.ID, func(j *fwInstallJob) {
			if fwInstallStatusInProgress(status) {
				j.sawActivity = true
			}
			if v := strV(row, "latest-version"); v != "" {
				j.TargetVersion = v
			}
			if v := strV(row, "installed-version"); v != "" {
				j.InstalledVersion = v
			}
			if j.sawActivity && (phase == "installing" || phase == "rebooting") {
				j.Phase = phase
				if j.Pct < 0 {
					j.Pct = 0
				}
				if j.Pct > fwPendingPct {
					j.Pct = fwPendingPct
				}
			} else if phase == "downloading" && j.Phase != "installing" && j.Phase != "rebooting" {
				j.Phase = phase
			}
			if pct >= 0 && j.Phase == "downloading" {
				/* RouterOS 分组件下载时百分比会回零（78% → 2%），取单调峰值 */
				if pct > j.Pct {
					j.Pct = pct
				}
			}
			j.Downloaded = downloaded
			j.Status = status
		})
	}
}

func (s *Server) fwSawActivity(id string) bool {
	s.fwMu.Lock()
	defer s.fwMu.Unlock()
	j := s.fwJobs[id]
	return j != nil && j.sawActivity
}

// fwAwaitReboot 等待设备重启回来，并用 installed-version 核验升级是否真的成功。
// 只有版本号确实变化/等于目标版本才写 done，否则写 error，绝不假报 100%。
func (s *Server) fwAwaitReboot(d *device, target, baseInstalled string) {
	deadline := time.Now().Add(fwRebootWait)
	tick := time.NewTicker(fwJobWatchEvery)
	defer tick.Stop()
	for {
		select {
		case <-tick.C:
		}
		row, err := s.fwReadUpdate(d)
		if err == nil {
			installed := strV(row, "installed-version")
			latest := strV(row, "latest-version")
			status := strV(row, "status")
			upgraded := (target != "" && installed == target) ||
				(baseInstalled != "" && installed != "" && installed != baseInstalled) ||
				(installed != "" && latest != "" && installed == latest && target == "")
			if upgraded {
				s.fwFinishProgress(d.ID, "done", "已更新到 "+installed, "", installed)
				return
			}
			if installed != "" && !fwInstallStatusInProgress(status) {
				s.fwFinishProgress(d.ID, "error", status,
					"设备重启后版本仍为 "+installed+"，固件未安装成功", installed)
				return
			}
		}
		if time.Now().After(deadline) {
			s.fwFinishProgress(d.ID, "error", "", "等待设备重启超时，请检查路由器版本", "")
			return
		}
	}
}

// runFwInstall 在后台维持 install 长连接，直到下载/安装完成或重启断连，随后核验版本。
func (s *Server) runFwInstall(d *device) {
	defer s.cfg.Pool.Remove(d.ID + fwStatusPoolKey)
	key := d.ID + fwInstallPoolKey
	defer s.cfg.Pool.Remove(key)
	c, err := s.cfg.Pool.Get(key, routerosCfg(*d))
	if err != nil {
		s.fwFinishProgress(d.ID, "error", "", "无法连接设备："+err.Error(), "")
		return
	}
	base, _ := s.fwReadUpdate(d)
	baseInstalled := strV(base, "installed-version")
	target := strV(base, "latest-version")
	s.fwUpdateProgress(d.ID, func(j *fwInstallJob) {
		j.TargetVersion = target
		j.InstalledVersion = baseInstalled
	})
	stop := make(chan struct{})
	go s.fwWatchProgress(d, stop)

	reply, err := c.ExecWithTimeout(fwInstallTimeout, "/system/package/update/install")
	close(stop)
	if err == nil && reply.Type == "trap" {
		s.fwFinishProgress(d.ID, "error", reply.Message, reply.Message, "")
		return
	}
	cur, curErr := s.fwReadUpdate(d)
	status := strV(cur, "status")
	installed := strV(cur, "installed-version")
	if target == "" {
		target = strV(cur, "latest-version")
	}
	evidenced := s.fwSawActivity(d.ID) || fwInstallStatusInProgress(status)
	if target != "" && installed == target && (evidenced || installed != baseInstalled) {
		s.fwFinishProgress(d.ID, "done", "已更新到 "+installed, "", installed)
		return
	}
	if !evidenced {
		msg := "固件更新未生效"
		if err != nil {
			msg += "：" + err.Error()
		} else if curErr != nil {
			msg += "：" + curErr.Error()
		}
		if status != "" {
			msg += "（" + status + "）"
		}
		s.fwFinishProgress(d.ID, "error", status, msg, installed)
		return
	}
	s.fwUpdateProgress(d.ID, func(j *fwInstallJob) {
		j.Phase = "rebooting"
		j.Pct = fwPendingPct
		j.Status = "固件已安装，等待设备重启完成"
		j.TargetVersion = target
	})
	s.fwAwaitReboot(d, target, baseInstalled)
}

func (s *Server) handleFwProgress(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.URL.Query().Get("device"))
	if id == "" {
		if d := s.selectedDevice(r); d != nil {
			id = d.ID
		}
	}
	if id == "" {
		s.json(w, 200, map[string]any{"active": false, "phase": "idle", "pct": -1})
		return
	}
	s.json(w, 200, s.fwProgressSnapshot(id))
}

// fwInstallStatusInProgress 判断 RouterOS 更新状态是否表明安装指令已生效。
// RouterOS v7 下载期间 status 形如 "Downloaded 14% (6.8MiB)" / "Downloading..."。
func fwInstallStatusInProgress(status string) bool {
	s := strings.ToLower(strings.TrimSpace(status))
	if s == "" {
		return false
	}
	if strings.Contains(s, "fail") || strings.Contains(s, "error") || strings.Contains(s, "unable") {
		return false
	}
	return strings.Contains(s, "download") || strings.Contains(s, "install") ||
		strings.Contains(s, "reboot") || strings.Contains(s, "updating")
}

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
		/* check-for-updates 只触发后台查询；命令返回时 latest-version 可能仍为空、
		   status 还是 "finding out latest version..."。必须轮询等结果落库再读，
		   否则会把「正在检查」误判为「已是最新」（见 issue: 7.23.3 显示 up to date）。 */
		/* check-for-updates 会阻塞等待 MikroTik 更新服务器响应，慢速网络下
		   可超过默认 15 秒命令超时，这里放宽到 60 秒。 */
		if reply, e := c.ExecWithTimeout(60*time.Second, "/system/package/update/check-for-updates"); e != nil {
			s.err(w, 400, e.Error())
			return
		} else if reply.Type == "trap" {
			s.err(w, 400, reply.Message)
			return
		}
		row := waitFirmwareUpdate(c)
		installed := strV(row, "installed-version")
		latest := strV(row, "latest-version")
		status := strV(row, "status")
		s.json(w, 200, map[string]any{
			"ok": true, "installedVersion": installed, "latestVersion": latest,
			"status": status, "available": installed != "" && latest != "" && installed != latest,
			"checking": latest == "",
		})

	case "fwInstall":
		/* 立即返回并转后台任务：/system/package/update/install 会阻塞直到下载完整 NPK，
		   后台用共享连接池的独立槽位（#fwInstall）维持这条长连接，同时每 2 秒
		   读共享更新表刷新进度快照；前端从 /api/firmware/progress 读同一份进度。 */
		started := s.fwStartInstallJob(d)
		if started {
			go s.runFwInstall(d)
		}
		s.json(w, 200, map[string]any{"ok": true, "started": true, "alreadyRunning": !started})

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
		// RouterOS 7.20+：/system/logging/action/clear action=memory（直接清空内存日志缓冲）
		// 7.20 之前没有该命令：退回“把 memory-lines 设为 1 再恢复”的老办法。
		// 两条命令都不存在时（旧版且 action=memory 无权限），才返回错误。
		reply, err := c.Exec("/system/logging/action/clear", "=action=memory")
		if err != nil || reply.Type == "trap" {
			// 老办法：把内存缓冲行数临时设为 1，再恢复原值，触发日志被挤出。
			origLines := ""
			if pr, e := c.Exec("/system/logging/action/print", "?name=memory", "=.proplist=memory-lines"); e == nil && len(pr.Items) > 0 {
				origLines = pr.Items[0]["memory-lines"]
			}
			if origLines == "" {
				origLines = "1000"
			}
			_, _ = c.Exec("/system/logging/action/set", "=numbers=memory", "=memory-lines=1")
			_, _ = c.Exec("/system/logging/action/set", "=numbers=memory", "=memory-lines="+origLines)
			s.json(w, 200, map[string]any{"ok": true, "method": "memory-lines"})
			return
		}
		s.json(w, 200, map[string]any{"ok": true, "method": "clear"})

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

// quickMultiWanScript 生成多 WAN 脚本：PCC 按连接分流（balance）或主备故障切换（failover）。
// 输入 b["multiwan"] = { lines: ["iface,gateway", ...], mode, probe, lan }。
func quickMultiWanScript(b map[string]any) ([]string, []string, []string) {
	lines, summary, warnings := []string{}, []string{}, []string{}
	mw, _ := b["multiwan"].(map[string]any)
	type wan struct{ iface, gw string }
	// RouterOS 路由网关写成 gateway%interface，确保网关绑定到用户填写的那条 WAN，
	// 避免多 WAN 同网段/同网关时走错接口；已自带 % 的写法保持原样。
	gatewayRef := func(w wan) string {
		if w.iface != "" && !strings.Contains(w.gw, "%") {
			return w.gw + "%" + w.iface
		}
		return w.gw
	}
	var wans []wan
	if raw, ok := mw["lines"].([]any); ok {
		for _, item := range raw {
			parts := strings.Split(strings.TrimSpace(fmt.Sprint(item)), ",")
			if len(parts) >= 2 {
				iface, gw := strings.TrimSpace(parts[0]), strings.TrimSpace(parts[1])
				if iface != "" && gw != "" {
					wans = append(wans, wan{iface, gw})
				}
			}
		}
	}
	if len(wans) < 2 {
		warnings = append(warnings, "多 WAN 至少需要两条有效线路（接口,网关），已跳过")
		return lines, summary, warnings
	}
	mode := strings.TrimSpace(fmt.Sprint(mw["mode"]))
	probe := strings.TrimSpace(fmt.Sprint(mw["probe"]))
	lan := strings.TrimSpace(fmt.Sprint(mw["lan"]))
	if probe == "" || probe == "<nil>" {
		probe = "223.5.5.5"
	}
	if lan == "" || lan == "<nil>" {
		lan = "bridge-lan"
	}
	const tag = "#webui-mwan"
	lines = append(lines, "# 多 WAN：PCC 按连接分流（同会话不跳 IP，网关绑定接口）")
	// 幂等清理：按 comment 精确移除旧规则
	for _, path := range []string{"/ip/firewall/mangle", "/ip/route", "/tool/netwatch"} {
		lines = append(lines, path+" remove [find comment~\""+tag+"\"]")
	}
	for i, w := range wans {
		mk := "mwan" + strconv.Itoa(i+1)
		lines = append(lines,
			"/ip/firewall/mangle add chain=prerouting connection-state=new in-interface="+quote(lan)+" action=mark-connection new-connection-mark="+mk+" passthrough=yes per-connection-classifier=both-addresses:"+strconv.Itoa(len(wans))+"/"+strconv.Itoa(i)+" comment=\""+tag+" "+mk+"\"",
			"/ip/firewall/mangle add chain=prerouting connection-mark="+mk+" action=mark-routing new-routing-mark="+mk+" passthrough=no comment=\""+tag+" "+mk+"\"",
			"/ip/route add dst-address=0.0.0.0/0 gateway="+quote(gatewayRef(w))+" routing-mark="+mk+" distance="+strconv.Itoa(1+i)+" comment=\""+tag+" "+mk+"\"")
	}
	if mode == "failover" {
		for i, w := range wans[1:] {
			lines = append(lines, "/ip/route add dst-address=0.0.0.0/0 gateway="+quote(gatewayRef(w))+" distance="+strconv.Itoa(10+i)+" comment=\""+tag+" backup"+strconv.Itoa(i+1)+"\"")
		}
		down := ":foreach r in=[/ip/route/find comment~\"" + tag + " backup\"] do={/ip/route/set $r disabled=no}"
		up := ":foreach r in=[/ip/route/find comment~\"" + tag + " backup\"] do={/ip/route/set $r disabled=yes}"
		lines = append(lines, "/tool/netwatch add host="+quote(probe)+" interval=10s down-script="+quote(down)+" up-script="+quote(up)+" comment=\""+tag+" probe\"")
		summary = append(summary, "多 WAN 主备切换（"+strconv.Itoa(len(wans))+" 条线路）")
	} else {
		summary = append(summary, "多 WAN 负载均衡 PCC（"+strconv.Itoa(len(wans))+" 条线路）")
	}
	lines = append(lines, "# 撤销：按 comment~\""+tag+"\" 删除 mangle / route / netwatch")
	return lines, summary, warnings
}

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
	/* 多 WAN：PCC 按连接分流 / 主备故障切换（与进阶模板同口径） */
	if strings.EqualFold(strings.TrimSpace(fmt.Sprint(b["mode"])), "multiwan") {
		mwLines, mwSummary, mwWarn := quickMultiWanScript(b)
		lines = append(lines, mwLines...)
		summary = append(summary, mwSummary...)
		warnings = append(warnings, mwWarn...)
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

// quickSummaryView 把新旧两种一键配置入参归一成前端预览条需要的字段。
// 旧版 quickScript 返回 []string 摘要；前端新版向导需要 lanCidr/gateway/pool/wanIface 四个键。
func quickSummaryView(b map[string]any) map[string]any {
	get := func(keys ...string) string {
		for _, k := range keys {
			if v, ok := b[k]; ok && v != nil {
				if s := strings.TrimSpace(fmt.Sprint(v)); s != "" && s != "<nil>" {
					return s
				}
			}
		}
		return ""
	}
	lanCIDR := get("lanCidr", "ip")
	gateway := get("gateway")
	if i := strings.IndexByte(lanCIDR, '/'); i > 0 {
		gateway = lanCIDR[:i]
	}
	pool := ""
	if start, end := get("poolStart"), get("poolEnd"); start != "" || end != "" {
		pool = strings.TrimSpace(start + " - " + end)
	} else if parts := strings.Split(gateway, "."); len(parts) == 4 {
		base := strings.Join(parts[:3], ".")
		pool = base + ".100-" + base + ".200"
	}
	wanIface := get("wanInterface")
	if strings.EqualFold(strings.TrimSpace(get("mode")), "multiwan") {
		if mw, ok := b["multiwan"].(map[string]any); ok {
			if raw, ok := mw["lines"].([]any); ok && len(raw) > 0 {
				if parts := strings.Split(strings.TrimSpace(fmt.Sprint(raw[0])), ","); len(parts) > 0 {
					wanIface = strings.TrimSpace(parts[0])
				}
			}
		}
	}
	return map[string]any{"lanCidr": lanCIDR, "gateway": gateway, "pool": pool, "wanIface": wanIface}
}

func (s *Server) handleQuickSetup(w http.ResponseWriter, r *http.Request) {
	if r.Method != "POST" {
		s.err(w, 405, "method not allowed")
		return
	}
	b, _ := s.readBody(r, 1<<20)
	script, summary, warnings := quickScript(b)
	masked := regexp.MustCompile(`(?i)(password=)[^\s]+`).ReplaceAllString(script, "${1}******")
	steps := 0
	for _, line := range strings.Split(script, "\n") {
		if strings.TrimSpace(line) != "" {
			steps++
		}
	}
	switch r.URL.Path {
	case "/api/quicksetup/preview":
		s.json(w, 200, map[string]any{
			"ok": true, "summary": summary, "summaryView": quickSummaryView(b), "warnings": warnings,
			"steps": steps, "script": masked, "go": true,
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

// ---- /api/quicksetup/apply-script：把整段 RouterOS 脚本下发到选中设备 ----
// 进阶模板的脚本含 [find ...]、:if 等脚本语法，不能用逐行 c.Exec 执行；
// 这里用 /system/script 建一个临时脚本再 run，让 RouterOS 自己解释，执行后删除临时脚本。
func (s *Server) handleApplyScript(w http.ResponseWriter, r *http.Request) {
	if r.Method != "POST" {
		s.err(w, 405, "method not allowed")
		return
	}
	b, _ := s.readBody(r, 1<<20)
	script := strings.TrimSpace(s.str(b["script"]))
	if script == "" {
		s.err(w, 400, "脚本为空")
		return
	}
	d := s.deviceFromBody(r, b)
	if d == nil {
		s.err(w, 400, "没有可用设备")
		return
	}
	if d.Demo {
		s.json(w, 200, map[string]any{"ok": true, "demo": true, "simulated": true, "executed": 0})
		return
	}
	c, err := s.deviceClient(d)
	if err != nil {
		s.err(w, 400, "路由器未连接，未写入任何配置: "+err.Error())
		return
	}
	name := "webui-apply-" + time.Now().Format("20060102150405") + "-" + strconv.Itoa(rand.Intn(100000))
	// 清理可能残留的同名脚本（幂等）
	rows, _ := execRows(c, "/system/script")
	for _, row := range rows {
		if strV(row, "name") == name {
			_, _ = c.Exec("/system/script/remove", "=.id="+strV(row, ".id"))
		}
	}
	// 备份：把 save 命令保留在脚本里（前端生成时已按勾选加入）
	reply, err := c.Exec("/system/script/add", "=name="+name, "=source="+script, "=dont-require-permissions=no")
	if err != nil || reply.Type == "trap" {
		msg := "创建临时脚本失败"
		if reply.Type == "trap" {
			msg = reply.Message
		} else if err != nil {
			msg = err.Error()
		}
		s.err(w, 400, msg)
		return
	}
	runReply, runErr := c.Exec("/system/script/run", "=number="+name)
	// 无论执行成功与否都清理临时脚本
	_, _ = c.Exec("/system/script/remove", "=numbers="+name)
	if runErr != nil || runReply.Type == "trap" {
		msg := "脚本执行失败"
		if runReply.Type == "trap" {
			msg = runReply.Message
		} else if runErr != nil {
			msg = runErr.Error()
		}
		s.err(w, 400, msg)
		return
	}
	// 统计实际执行的命令数（去掉注释/空行）
	lines := strings.Split(script, "\n")
	executed := 0
	for _, line := range lines {
		t := strings.TrimSpace(line)
		if t != "" && !strings.HasPrefix(t, "#") {
			executed++
		}
	}
	s.json(w, 200, map[string]any{"ok": true, "executed": executed, "script": name})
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
	raw, err := datapath.Read(s.cfg.DataDir, "quality-netwatch.json")
	if err == nil {
		_ = json.Unmarshal(raw, &m)
	}
	return m
}

func (s *Server) saveQualityManaged(m map[string][]map[string]any) {
	raw, _ := json.MarshalIndent(m, "", "  ")
	_ = datapath.Write(s.cfg.DataDir, "quality-netwatch.json", append(raw, '\n'), 0600)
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
