package api

import (
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/backspacem/ros-center-go/internal/metrics"
	"github.com/backspacem/ros-center-go/internal/routeros"
)

// ---- 设备选择与连接辅助 ----

func (s *Server) selectedDevice(r *http.Request) *device {
	id := r.URL.Query().Get("device")
	if id == "" {
		id = r.URL.Query().Get("deviceId")
	}
	reg := s.loadDevices()
	devs := reg.list()
	if id == "" {
		id = reg.activeID
	}
	if id != "" {
		for i := range devs {
			if devs[i].ID == id {
				return &devs[i]
			}
		}
		return nil
	}
	for i := range devs {
		if devs[i].Enabled && devs[i].Host != "" && devs[i].Host != "127.0.0.1" {
			return &devs[i]
		}
	}
	for i := range devs {
		if devs[i].Enabled {
			return &devs[i]
		}
	}
	if len(devs) > 0 {
		return &devs[0]
	}
	return nil
}

// deviceFromBody 写操作目标设备：body.device 优先于 URL ?device，均无时回退活动设备。
// 前端的设备菜单操作会把真实目标放在正文里，查询参数仍是当前选中设备。
func (s *Server) deviceFromBody(r *http.Request, body map[string]any) *device {
	id := ""
	if body != nil {
		id = strings.TrimSpace(s.str(body["device"]))
	}
	if id == "" {
		id = strings.TrimSpace(r.URL.Query().Get("device"))
	}
	if id == "" {
		return s.selectedDevice(r)
	}
	reg := s.loadDevices()
	devs := reg.list()
	for i := range devs {
		if devs[i].ID == id {
			return &devs[i]
		}
	}
	return nil
}

func (s *Server) deviceClient(d *device) (*routeros.Client, error) {
	if d == nil || !d.Enabled || d.Host == "" || d.Host == "127.0.0.1" {
		return nil, errNoDevice
	}
	// 后台 poller 已判定离线时直接失败，避免每个 API 各自同步拨号
	// 造成前端并发请求被超时拖住（连接中/页面空白的根因之一）。
	if st := s.mon.get(d.ID); st != nil && st.Mode == "offline" {
		return nil, apiError("设备离线 / offline: " + st.Error)
	}
	return s.cfg.Pool.Get(d.ID, routerosCfg(*d))
}

type apiError string

func (e apiError) Error() string { return string(e) }

const errNoDevice = apiError("没有可用设备 / no device configured")

func execRows(c *routeros.Client, path string) ([]map[string]string, error) {
	reply, err := c.Exec(path + "/print")
	if err != nil {
		return nil, err
	}
	if reply.Type == "trap" {
		return nil, apiError(reply.Message)
	}
	return reply.Items, nil
}

func numF(v any) float64 {
	switch x := v.(type) {
	case float64:
		return x
	case float32:
		return float64(x)
	case int:
		return float64(x)
	case int64:
		return float64(x)
	case json.Number:
		f, _ := x.Float64()
		return f
	case string:
		f, _ := strconv.ParseFloat(strings.TrimSpace(x), 64)
		return f
	}
	return 0
}

func strV(m map[string]string, keys ...string) string {
	for _, k := range keys {
		if v, ok := m[k]; ok {
			return v
		}
	}
	return ""
}

// normalizeConnectionRow 与 Node 版一致：合并多值 bytes 字段，缺失时补 connection-state。
func normalizeConnectionRow(row map[string]any) map[string]any {
	out := copyRow(row)
	sum := func(v any) float64 {
		total := 0.0
		for _, part := range strings.Split(fmt.Sprint(v), "/") {
			if f, err := strconv.ParseFloat(strings.TrimSpace(part), 64); err == nil {
				total += f
			}
		}
		return total
	}
	if raw, ok := row["bytes"]; ok && raw != nil && fmt.Sprint(raw) != "" {
		out["bytes"] = fmt.Sprintf("%.0f", sum(raw))
	} else {
		out["bytes"] = fmt.Sprintf("%.0f", sum(row["orig-bytes"])+sum(row["repl-bytes"]))
	}
	if strings.TrimSpace(fmt.Sprint(out["connection-state"])) == "" {
		tcp := strings.TrimSpace(fmt.Sprint(row["tcp-state"]))
		flags := strings.ToUpper(firstNonEmpty(fmt.Sprint(row["flags"]), fmt.Sprint(row[".id"])))
		replied := false
		if v, ok := row["seen-reply"]; ok && v != nil {
			sv := strings.ToLower(fmt.Sprint(v))
			replied = sv == "true" || sv == "yes" || sv == "1"
		}
		switch {
		case tcp != "":
			out["connection-state"] = tcp
		case replied || strings.ContainsAny(flags, "SA"):
			out["connection-state"] = "established"
		case strings.Contains(flags, "D"):
			out["connection-state"] = "time-wait"
		default:
			out["connection-state"] = "new"
		}
	}
	return out
}

// String 把 map[string]any 里的字符串值取出来，避免到处写类型断言。
func String(v any) string {
	if s, ok := v.(string); ok {
		return s
	}
	return ""
}

// ---- /api/snapshot ----

func (s *Server) handleSnapshot(w http.ResponseWriter, r *http.Request) {
	d := s.selectedDevice(r)
	if d == nil {
		s.json(w, 200, map[string]any{
			"deviceId": "", "deviceName": "", "mode": "", "host": "",
			"ifaces": []any{}, "history": []any{}, "resourceHistory": []any{}, "go": true,
		})
		return
	}
	out := s.snapshotFor(d.ID)
	out["deviceName"] = d.Name
	out["host"] = d.Host
	out["go"] = true
	out["streaming"] = false
	out["interval"] = 1000
	mode := String(out["mode"])
	if st := s.mon.get(d.ID); st != nil {
		if st.Mode != "" {
			mode = st.Mode
			out["mode"] = mode
		}
		if st.Error != "" {
			out["error"] = st.Error
		}
		if st.Uptime != "" {
			out["uptime"] = parseRosUptime(st.Uptime)
			out["version"] = st.Version
		}
	}
	out["dataReal"] = mode == "live" && !d.Demo
	out["connectionsReal"] = out["dataReal"]
	if _, ok := out["resource"]; !ok {
		out["resource"] = map[string]any{}
	}
	if _, ok := out["connections"]; !ok {
		out["connections"] = map[string]any{"v4": 0, "v6": 0, "total": 0, "tcp": 0, "udp": 0}
	}
	if _, ok := out["ifaces"]; !ok {
		out["ifaces"] = []any{}
	}
	s.json(w, 200, out)
}

// ---- /api/usage ----

func (s *Server) handleUsage(w http.ResponseWriter, r *http.Request) {
	if r.Method == "POST" {
		b, _ := s.readBody(r, 1<<20)
		d := s.selectedDevice(r)
		if d == nil {
			s.json(w, 400, map[string]any{"error": "没有可用设备"})
			return
		}
		raw, _ := b["interfaces"].([]any)
		names := []string{}
		seen := map[string]bool{}
		for _, v := range raw {
			name, _ := v.(string)
			name = strings.TrimSpace(name)
			if name != "" && len(name) <= 64 && !seen[name] {
				seen[name] = true
				names = append(names, name)
			}
		}
		if len(names) > 64 {
			names = names[:64]
		}
		if s.metrics != nil {
			if err := s.metrics.SetUsageSelection(d.ID, names); err != nil {
				s.err(w, 500, "接口选择保存失败 / failed to save interface selection")
				return
			}
		}
		res := s.usageSummary(d, names, "today")
		res["ok"] = true
		s.json(w, 200, res)
		return
	}
	d := s.selectedDevice(r)
	if d == nil {
		s.json(w, 200, emptyUsage())
		return
	}
	var names []string
	if s.metrics != nil {
		names = s.metrics.UsageSelection(d.ID)
	}
	s.json(w, 200, s.usageSummary(d, names, r.URL.Query().Get("range")))
}

func emptyUsage() map[string]any {
	return map[string]any{
		"deviceId": "", "ts": time.Now().UnixMilli(), "mode": "offline", "demo": false,
		"dataReal": false, "source": "", "interval": 1000, "sampleTs": 0,
		"resets": 0, "resetLog": []any{}, "gaps": 0, "migrated": true, "resetNotice": false,
		"today":     map[string]any{"rx": 0, "tx": 0},
		"week":      map[string]any{"rx": 0, "tx": 0},
		"month":     map[string]any{"rx": 0, "tx": 0},
		"total":     map[string]any{"rx": 0, "tx": 0},
		"yesterday": map[string]any{"rx": 0, "tx": 0},
		"rate":      map[string]any{"rx": 0, "tx": 0, "real": false},
		"peak":      map[string]any{"rx": 0, "tx": 0, "total": 0, "at": 0},
		"series": map[string]any{
			"today": []any{}, "week": []any{}, "month": []any{}, "total": []any{},
		},
		"detail": []any{}, "detailRange": "today", "interfaces": []any{},
		"scope": "all", "available": []any{}, "matched": 0, "hours": 0, "days": 0, "go": true,
	}
}

func (s *Server) usageSummary(d *device, sel []string, rangeKey string) map[string]any {
	out := emptyUsage()
	rangeKey = strings.ToLower(strings.TrimSpace(rangeKey))
	if rangeKey != "week" && rangeKey != "month" && rangeKey != "total" {
		rangeKey = "today"
	}
	out["detailRange"] = rangeKey
	out["deviceId"] = d.ID
	if sel == nil {
		sel = []string{}
	}
	out["interfaces"] = sel
	if len(sel) > 0 {
		out["scope"] = "custom"
	}
	rt := s.getRuntime(d.ID)
	rt.mu.Lock()
	packet := rt.packet
	rates := make(map[string]ifaceRates, len(rt.rates))
	for k, v := range rt.rates {
		rates[k] = v
	}
	hist := append([]any{}, rt.history...)
	countersAt := rt.countersAt
	rt.mu.Unlock()

	mode := "offline"
	demo := d.Demo
	if packet != nil {
		if m := String(packet["mode"]); m != "" {
			mode = m
		}
		demo = demo || mode == "demo"
	}
	out["mode"] = mode
	out["demo"] = demo
	out["dataReal"] = mode == "live" && !d.Demo
	out["source"] = "RouterOS /interface/print rx-byte / tx-byte 计数器差分（真实值，无估算）"
	if !countersAt.IsZero() {
		out["sampleTs"] = countersAt.UnixMilli()
	}

	available := []map[string]any{}
	if packet != nil {
		if ifs, ok := packet["ifaces"].([]any); ok {
			for _, x := range ifs {
				m, ok := x.(map[string]any)
				if !ok {
					continue
				}
				available = append(available, map[string]any{
					"name": fmt.Sprint(m["name"]), "type": fmt.Sprint(m["type"]),
					"comment": fmt.Sprint(m["comment"]), "running": fmt.Sprint(m["running"]) == "true",
				})
			}
		}
	}
	out["available"] = available
	resolved := []string{}
	if len(sel) > 0 {
		for _, a := range available {
			name := fmt.Sprint(a["name"])
			if stringInPatterns(name, sel) {
				resolved = append(resolved, name)
			}
		}
		if len(resolved) == 0 {
			resolved = append(resolved, sel...)
		}
	}
	matched := len(available)
	if len(sel) > 0 {
		matched = len(resolved)
	}
	out["matched"] = matched

	now := time.Now()
	loc := now.Location()
	todayStart := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, loc)
	weekdayOffset := (int(now.Weekday()) + 6) % 7
	monday := todayStart.AddDate(0, 0, -weekdayOffset)
	monthStart := time.Date(now.Year(), now.Month(), 1, 0, 0, 0, 0, loc)
	to := now.Unix()
	totalOf := func(from int64) map[string]any {
		rx, tx := 0.0, 0.0
		if s.metrics != nil {
			rx, tx = s.metrics.UsageTotals(d.ID, from, to, resolved)
		}
		return map[string]any{"rx": int64(math.Round(rx)), "tx": int64(math.Round(tx))}
	}
	out["today"] = totalOf(todayStart.Unix())
	out["week"] = totalOf(monday.Unix())
	out["month"] = totalOf(monthStart.Unix())
	out["total"] = totalOf(0)
	yStart := todayStart.AddDate(0, 0, -1)
	out["yesterday"] = totalOf(yStart.Unix())

	series := map[string]any{"today": []any{}, "week": []any{}, "month": []any{}, "total": []any{}}
	addPoint := func(key string, label string, rx, tx float64) {
		series[key] = append(series[key].([]any), map[string]any{
			"label": label, "rx": int64(math.Round(rx)), "tx": int64(math.Round(tx)),
		})
	}
	if s.metrics != nil {
		todayPts := map[string]metrics.UsagePoint{}
		for _, p := range s.metrics.UsageSeries(d.ID, todayStart.Unix(), to, resolved, false, loc) {
			todayPts[p.Label] = p
		}
		for h := 0; h <= now.Hour(); h++ {
			label := fmt.Sprintf("%02d:00", h)
			p := todayPts[label]
			addPoint("today", label, p.Rx, p.Tx)
		}
		weekPts := map[string]metrics.UsagePoint{}
		for _, p := range s.metrics.UsageSeries(d.ID, monday.Unix(), to, resolved, true, loc) {
			weekPts[p.Label] = p
		}
		for i := 0; i <= weekdayOffset; i++ {
			day := monday.AddDate(0, 0, i)
			if day.After(now) {
				break
			}
			p := weekPts[day.Format("01-02")]
			addPoint("week", day.Format("01-02"), p.Rx, p.Tx)
		}
		monthPts := map[string]metrics.UsagePoint{}
		for _, p := range s.metrics.UsageSeries(d.ID, monthStart.Unix(), to, resolved, true, loc) {
			monthPts[p.Label] = p
		}
		for i := 0; ; i++ {
			day := monthStart.AddDate(0, 0, i)
			if day.After(now) {
				break
			}
			p := monthPts[day.Format("01-02")]
			addPoint("month", day.Format("01-02"), p.Rx, p.Tx)
		}
		// 累计按月聚合（最多最近 24 个月）
		bymonth := map[string][2]float64{}
		order := []string{}
		for _, p := range s.metrics.UsageSeries(d.ID, 0, to, resolved, true, loc) {
			mon := time.Unix(p.Ts, 0).In(loc).Format("2006-01")
			if _, ok := bymonth[mon]; !ok {
				order = append(order, mon)
			}
			v := bymonth[mon]
			v[0] += p.Rx
			v[1] += p.Tx
			bymonth[mon] = v
		}
		sort.Strings(order)
		if len(order) > 24 {
			order = order[len(order)-24:]
		}
		for _, mon := range order {
			v := bymonth[mon]
			addPoint("total", mon, v[0], v[1])
		}
	}
	out["series"] = series
	out["hours"] = len(series["today"].([]any))
	out["days"] = len(series["total"].([]any))

	// 明细：今日按小时，本周/本月按天，累计按月；每段先小计后逐网口。
	detail := []any{}
	if s.metrics != nil {
		type bucket struct {
			label string
			total [2]float64
			per   map[string][2]float64
			order []string
		}
		buckets := map[string]*bucket{}
		keys := []string{}
		add := func(ts int64, iface string, rx, tx float64) {
			var label string
			switch rangeKey {
			case "today":
				label = time.Unix(ts, 0).In(loc).Format("2006-01-02 15:00")
			case "total":
				label = time.Unix(ts, 0).In(loc).Format("2006-01")
			default:
				label = time.Unix(ts, 0).In(loc).Format("2006-01-02")
			}
			b := buckets[label]
			if b == nil {
				b = &bucket{label: label, per: map[string][2]float64{}}
				buckets[label] = b
				keys = append(keys, label)
			}
			b.total[0] += rx
			b.total[1] += tx
			v := b.per[iface]
			v[0] += rx
			v[1] += tx
			b.per[iface] = v
		}
		var from int64
		byDay := true
		switch rangeKey {
		case "today":
			from, byDay = todayStart.Unix(), false
		case "week":
			from = monday.Unix()
		case "month":
			from = monthStart.Unix()
		case "total":
			from = 0
		}
		for _, r := range s.metrics.UsageBreakdown(d.ID, from, to, resolved, byDay, loc) {
			add(r.Ts, r.Iface, r.Rx, r.Tx)
		}
		sort.Strings(keys)
		for i := len(keys) - 1; i >= 0; i-- {
			b := buckets[keys[i]]
			if b.total[0] <= 0 && b.total[1] <= 0 {
				continue
			}
			if rangeKey == "today" {
				detail = append(detail, map[string]any{
					"label": b.label, "iface": "", "rx": int64(math.Round(b.total[0])), "tx": int64(math.Round(b.total[1])),
				})
			} else {
				detail = append(detail, map[string]any{
					"label": b.label, "iface": "", "rx": int64(math.Round(b.total[0])), "tx": int64(math.Round(b.total[1])),
				})
			}
			ifaces := make([]string, 0, len(b.per))
			for name := range b.per {
				ifaces = append(ifaces, name)
			}
			sort.Slice(ifaces, func(i, j int) bool {
				vi, vj := b.per[ifaces[i]], b.per[ifaces[j]]
				return (vi[0] + vi[1]) > (vj[0] + vj[1])
			})
			for _, name := range ifaces {
				v := b.per[name]
				detail = append(detail, map[string]any{
					"label": b.label, "iface": name, "rx": int64(math.Round(v[0])), "tx": int64(math.Round(v[1])),
				})
				if len(detail) >= 400 {
					break
				}
			}
			if len(detail) >= 400 {
				break
			}
		}
	}
	out["detail"] = detail

	// 当前速率：直接取 poller 最近一次计数器差分（bps），不做推算。
	rate := map[string]any{"rx": 0, "tx": 0, "real": false}
	if mode == "live" && !d.Demo {
		var rx, tx float64
		found := false
		for name, r := range rates {
			if len(sel) > 0 && !stringInPatterns(name, sel) {
				continue
			}
			rx += r.Rx
			tx += r.Tx
			found = true
		}
		if found {
			rate = map[string]any{"rx": int64(math.Round(rx)), "tx": int64(math.Round(tx)), "real": true}
		}
	}
	out["rate"] = rate

	// 峰值：取内存历史中最大的瞬时总速率（与仪表盘同源）。
	peakRx, peakTx, peakAt := 0.0, 0.0, int64(0)
	for _, x := range hist {
		p, ok := x.(map[string]any)
		if !ok {
			continue
		}
		var rx, tx float64
		if len(sel) == 0 {
			rx, tx = numF(p["rx"]), numF(p["tx"])
		} else if per, ok := p["per"].(map[string]any); ok {
			for name, v := range per {
				if !stringInPatterns(name, sel) {
					continue
				}
				m, _ := v.(map[string]any)
				rx += numF(m["rx"])
				tx += numF(m["tx"])
			}
		}
		if rx+tx > peakRx+peakTx {
			peakRx, peakTx = rx, tx
			peakAt = int64(numF(p["ts"]))
		}
	}
	out["peak"] = map[string]any{
		"rx": int64(math.Round(peakRx)), "tx": int64(math.Round(peakTx)),
		"total": int64(math.Round(peakRx + peakTx)), "at": peakAt,
	}
	return out
}

func stringInPatterns(name string, patterns []string) bool {
	for _, p := range patterns {
		if p == name {
			return true
		}
		if strings.HasSuffix(p, "*") && strings.HasPrefix(name, strings.TrimSuffix(p, "*")) {
			return true
		}
		if strings.HasSuffix(p, "?") && len(name) == len(p) {
			matched := true
			for i := 0; i < len(p)-1; i++ {
				if p[i] != name[i] {
					matched = false
					break
				}
			}
			if matched {
				return true
			}
		}
	}
	return false
}

// ---- /api/history ----

func (s *Server) handleHistory(w http.ResponseWriter, r *http.Request) {
	d := s.selectedDevice(r)
	out := map[string]any{"points": []any{}, "resource": []any{}, "go": true}
	if d == nil {
		s.json(w, 200, out)
		return
	}
	rangeKey := strings.ToLower(r.URL.Query().Get("range"))
	if rangeKey == "" {
		rangeKey = "1h"
	}
	now := time.Now()
	var from time.Time
	step := metrics.Step10
	switch rangeKey {
	case "24h":
		from = now.Add(-24 * time.Hour)
	case "7d":
		from, step = now.AddDate(0, 0, -7), metrics.StepHour
	case "30d":
		from, step = now.AddDate(0, 0, -30), metrics.StepHour
	default:
		rangeKey = "1h"
		from = now.Add(-time.Hour)
	}
	out["range"] = rangeKey
	out["updatedAt"] = now.UnixMilli()

	points := []any{}
	resources := []any{}
	if s.metrics != nil {
		rows, _ := s.metrics.History(d.ID, from.Unix(), now.Unix(), step)
		type agg struct {
			rx, tx float64
			per    map[string]any
		}
		byTS := map[int64]*agg{}
		order := []int64{}
		for _, row := range rows {
			a := byTS[row.Ts]
			if a == nil {
				a = &agg{per: map[string]any{}}
				byTS[row.Ts] = a
				order = append(order, row.Ts)
			}
			a.rx += row.RxBps
			a.tx += row.TxBps
			a.per[row.Iface] = map[string]any{"rx": row.RxBps, "tx": row.TxBps}
		}
		sort.Slice(order, func(i, j int) bool { return order[i] < order[j] })
		for _, ts := range order {
			a := byTS[ts]
			points = append(points, map[string]any{
				"ts": ts * 1000, "rx": a.rx, "tx": a.tx, "per": a.per,
			})
		}
		res, _ := s.metrics.ResourceHistory(d.ID, from.Unix(), now.Unix())
		for _, rr := range res {
			resources = append(resources, map[string]any{
				"ts": rr.Ts * 1000, "cpu": rr.Cpu, "free": rr.Free, "total": rr.Total,
			})
		}
	}
	if len(points) == 0 {
		rt := s.getRuntime(d.ID)
		rt.mu.Lock()
		for _, p := range rt.history {
			if m, ok := p.(map[string]any); ok {
				if numF(m["ts"]) >= float64(from.UnixMilli()) {
					points = append(points, m)
				}
			}
		}
		for _, p := range rt.resourceHistory {
			if m, ok := p.(map[string]any); ok {
				if numF(m["ts"]) >= float64(from.UnixMilli()) {
					resources = append(resources, m)
				}
			}
		}
		rt.mu.Unlock()
	}
	out["points"] = points
	out["resource"] = resources
	s.json(w, 200, out)
}

// ---- /api/security ----

func (s *Server) handleSecurity(w http.ResponseWriter, r *http.Request) {
	d := s.selectedDevice(r)
	out := map[string]any{"ok": true, "ts": time.Now().UnixMilli(), "total": 0, "rows": []any{}, "go": true}
	if d == nil {
		s.json(w, 200, out)
		return
	}
	if d.Demo {
		/* 与 Node 版 demoSnapshot 一致：固定 4 条代表性拦截记录 */
		type demoHit struct {
			ID        string `json:"id"`
			Chain     string `json:"chain"`
			Action    string `json:"action"`
			Comment   string `json:"comment"`
			Interface string `json:"interface"`
			Packets   int    `json:"packets"`
			Bytes     int64  `json:"bytes"`
		}
		rows := []demoHit{
			{"*1", "input", "drop", "拒绝外网 SSH", "ether1", 18422, 2147483648},
			{"*2", "forward", "drop", "阻断恶意地址", "", 9321, 1073741824},
			{"*3", "input", "drop", "WAN 入站默认丢弃", "", 5128, 536870912},
			{"*4", "forward", "reject", "拒绝 LAN→访客网", "", 204, 18874368},
		}
		out["total"] = len(rows)
		out["rows"] = rows
		out["demo"] = true
		s.json(w, 200, out)
		return
	}
	c, err := s.deviceClient(d)
	if err != nil {
		out["error"] = err.Error()
		s.json(w, 200, out)
		return
	}
	rows, err := execRows(c, "/ip/firewall/filter")
	if err != nil {
		out["error"] = err.Error()
		s.json(w, 200, out)
		return
	}
	type hit struct {
		ID        string  `json:"id"`
		Chain     string  `json:"chain"`
		Action    string  `json:"action"`
		Comment   string  `json:"comment"`
		Interface string  `json:"interface"`
		Packets   float64 `json:"packets"`
		Bytes     float64 `json:"bytes"`
	}
	hits := []hit{}
	for _, row := range rows {
		action := strings.ToLower(strV(row, "action"))
		if action != "drop" && action != "reject" {
			continue
		}
		if strings.EqualFold(strV(row, "disabled"), "true") {
			continue
		}
		hits = append(hits, hit{
			ID: strV(row, ".id"), Chain: strV(row, "chain"), Action: action,
			Comment: strV(row, "comment"), Interface: strV(row, "in-interface"),
			Packets: numF(row["packets"]), Bytes: numF(row["bytes"]),
		})
	}
	sort.Slice(hits, func(i, j int) bool { return hits[i].Packets > hits[j].Packets })
	out["total"] = len(hits)
	if len(hits) > 10 {
		hits = hits[:10]
	}
	out["rows"] = hits
	s.json(w, 200, out)
}

// ---- /api/link-quality ----

var reHost = regexp.MustCompile(`^[a-zA-Z0-9_.:-]+$`)

type qualityTarget struct {
	Host     string
	Label    string
	NWStat   string
	Since    string
	NWAvg    float64
	NWJitter float64
	NWLoss   float64
	HasAvg   bool
	HasJit   bool
	HasLoss  bool
}

func (s *Server) handleLinkQuality(w http.ResponseWriter, r *http.Request) {
	d := s.selectedDevice(r)
	mode := r.URL.Query().Get("mode")
	if mode != "netwatch" && mode != "icmp" {
		mode = "legacy"
	}
	out := map[string]any{
		"ok": true, "ts": time.Now().UnixMilli(), "mode": mode, "rows": []any{}, "go": true,
	}
	parseNetwatch := func(rows []map[string]string) []qualityTarget {
		out := []qualityTarget{}
		for _, row := range rows {
			host := strV(row, "host")
			if host == "" {
				continue
			}
			label := strV(row, "comment")
			if label == "" {
				label = host
			}
			t := qualityTarget{
				Host: host, Label: label,
				NWStat: strings.ToLower(strV(row, "status")),
				Since:  strV(row, "since"),
			}
			if ms, ok := rosTimeMs(strV(row, "rtt-avg")); ok {
				t.NWAvg, t.HasAvg = ms, true
			}
			if ms, ok := rosTimeMs(strV(row, "rtt-jitter")); ok {
				t.NWJitter, t.HasJit = ms, true
			}
			if raw := strings.TrimSuffix(strings.TrimSpace(strV(row, "loss-percent")), "%"); raw != "" {
				if f, err := strconv.ParseFloat(raw, 64); err == nil {
					t.NWLoss, t.HasLoss = f, true
				}
			}
			out = append(out, t)
		}
		return out
	}
	custom := []qualityTarget{}
	for _, part := range strings.Split(r.URL.Query().Get("targets"), ",") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		p := strings.SplitN(part, "|", 2)
		host := strings.TrimSpace(p[0])
		if !reHost.MatchString(host) {
			continue
		}
		label := host
		if len(p) == 2 && strings.TrimSpace(p[1]) != "" {
			label = strings.TrimSpace(p[1])
		}
		custom = append(custom, qualityTarget{Host: host, Label: label})
		if len(custom) >= 5 {
			break
		}
	}
	netwatch := []qualityTarget{}
	var c *routeros.Client
	/* ICMP 模式必须通过 RouterOS API 执行 /ping，因此同样需要建连；
	   只有 Netwatch 状态读取需要按模式区分（icmp 模式不读 Netwatch，避免用探针状态覆盖实时 ping）。 */
	if d != nil {
		if d.Demo {
			if mode != "icmp" {
				netwatch = parseNetwatch(s.demoTopoRows(d.ID, "netwatch"))
			}
		} else if cl, err := s.deviceClient(d); err == nil {
			c = cl
			if mode != "icmp" {
				if rows, err := execRows(cl, "/tool/netwatch"); err == nil {
					netwatch = parseNetwatch(rows)
				}
			}
		}
	}
	targets := append([]qualityTarget{}, custom...)
	for _, n := range netwatch {
		found := false
		for _, t := range targets {
			if t.Host == n.Host {
				found = true
				break
			}
		}
		if !found {
			targets = append(targets, n)
		}
	}
	if len(targets) == 0 && d != nil && d.Demo {
		targets = []qualityTarget{
			{Host: "10.0.0.1", Label: "网关"},
			{Host: "223.5.5.5", Label: "DNS"},
			{Host: "1.1.1.1", Label: "外部网站"},
		}
	}
	if len(targets) == 0 {
		out["note"] = "未配置 Netwatch 目标，也未传入 targets 参数"
		s.json(w, 200, out)
		return
	}
	if len(targets) > 5 {
		targets = targets[:5]
	}
	rows := []map[string]any{}
	for _, t := range targets {
		var nw *qualityTarget
		for i := range netwatch {
			if netwatch[i].Host == t.Host {
				nw = &netwatch[i]
				break
			}
		}
		hasNW := nw != nil && nw.NWStat != "" && nw.NWStat != "unknown"
		row := map[string]any{"host": t.Host, "label": t.Label, "avg": nil, "jitter": nil, "loss": nil}
		avg, jitter, loss := 0.0, 0.0, 0.0
		hasProbe := false
		errMsg := ""
		switch {
		case d != nil && d.Demo:
			avg, jitter, loss = demoPingValues(t.Host)
			hasProbe = true
		case hasNW && nw.HasAvg:
			avg, jitter, loss = nw.NWAvg, nw.NWJitter, nw.NWLoss
			hasProbe = true
		case mode == "netwatch" && len(custom) > 0 && nw == nil:
			errMsg = "尚未同步到 Netwatch，请在目标设置中保存"
		case c != nil:
			a, j, l, ok, e := pingRouter(c, t.Host)
			if ok {
				avg, jitter, loss = a, j, l
				hasProbe = true
			} else {
				errMsg = e
			}
		default:
			errMsg = "路由器未连接 / router offline"
		}
		if hasProbe {
			row["avg"], row["jitter"], row["loss"] = avg, jitter, loss
			if hasNW && nw.HasAvg {
				if !nw.HasJit {
					row["jitter"] = nil
				}
				if !nw.HasLoss {
					row["loss"] = nil
				}
			}
		}
		if errMsg != "" {
			row["error"] = errMsg
		}
		if hasNW {
			row["nwStatus"] = nw.NWStat
			row["since"] = nw.Since
			row["source"] = "netwatch"
		} else {
			row["source"] = "ping"
		}
		row["state"] = qualityState(nw, row)
		rows = append(rows, row)
	}
	out["rows"] = rows
	s.json(w, 200, out)
}

// rosTimeMs 把 RouterOS 时间值（23ms544us / 1s500ms / 401us / 裸数字）换算成毫秒。
var reRosTime = regexp.MustCompile(`([0-9]+(?:\.[0-9]+)?)\s*(ms|us|µs|h|m|s)`)

func rosTimeMs(v string) (float64, bool) {
	s := strings.TrimSpace(strings.ToLower(v))
	if s == "" {
		return 0, false
	}
	if f, err := strconv.ParseFloat(s, 64); err == nil {
		return f, true
	}
	total, found := 0.0, false
	for _, m := range reRosTime.FindAllStringSubmatch(s, -1) {
		n, err := strconv.ParseFloat(m[1], 64)
		if err != nil {
			continue
		}
		switch m[2] {
		case "ms":
			total += n
		case "us", "µs":
			total += n / 1000
		case "h":
			total += n * 3600000
		case "m":
			total += n * 60000
		case "s":
			total += n * 1000
		}
		found = true
	}
	return total, found
}

// demoPingValues 与 Node 版 pingOne 的演示分支一致：同一主机稳定返回同一组数值。
func demoPingValues(host string) (avg, jitter, loss float64) {
	seed := (len(host) * 37) % 17
	avg = 2 + float64(seed)*1.7
	jitter = 0.4 + float64(seed%5)*0.6
	if seed == 0 {
		loss = 20
	} else if seed == 3 {
		loss = 10
	}
	return math.Round(avg*10) / 10, math.Round(jitter*10) / 10, loss
}

// pingRouter 通过 RouterOS API 做 6 次 100ms 间隔的 ICMP，返回均值/抖动/丢包（毫秒与百分比）。
func pingRouter(c *routeros.Client, host string) (avg, jitter, loss float64, ok bool, errMsg string) {
	reply, err := c.Exec("/ping", "=address="+host, "=count=6", "=interval=100ms")
	if err != nil {
		return 0, 0, 0, false, err.Error()
	}
	if reply.Type == "trap" {
		msg := reply.Message
		lower := strings.ToLower(msg)
		if strings.Contains(lower, "permission") || strings.Contains(lower, "not enough") {
			return 0, 0, 0, false, "API 用户缺少 test 策略，无法 ping / needs \"test\" policy"
		}
		return 0, 0, 0, false, msg
	}
	times := []float64{}
	for _, item := range reply.Items {
		if ms, ok2 := rosTimeMs(item["time"]); ok2 && ms > 0 {
			times = append(times, ms)
		}
	}
	if len(times) == 0 {
		return 0, 0, 0, false, "无 ICMP 响应 / no ICMP reply"
	}
	sum := 0.0
	for _, t := range times {
		sum += t
	}
	avg = sum / float64(len(times))
	devSum := 0.0
	for _, t := range times {
		devSum += math.Abs(t - avg)
	}
	jitter = devSum / float64(len(times))
	loss = math.Round(float64(6-len(times)) / 6 * 100)
	if len(reply.Items) > 0 {
		raw := strings.TrimSuffix(strings.TrimSpace(reply.Items[len(reply.Items)-1]["packet-loss"]), "%")
		if f, err := strconv.ParseFloat(raw, 64); err == nil {
			loss = math.Round(f)
		}
	}
	return avg, jitter, loss, true, ""
}

// qualityState 复刻 Node 版 qualityState：Netwatch 状态优先，其次按探测值分级。
func qualityState(nw *qualityTarget, row map[string]any) string {
	if nw != nil {
		switch strings.ToLower(nw.NWStat) {
		case "up", "ok", "reachable", "true", "yes", "enabled":
			return "ok"
		case "down", "fail", "failed", "false", "no", "unreachable", "error", "timeout", "unknown":
			return "bad"
		}
	}
	if _, hasErr := row["error"]; hasErr {
		return "unknown"
	}
	lossv, hasLoss := row["loss"].(float64)
	if !hasLoss {
		return "unknown"
	}
	avgv, _ := row["avg"].(float64)
	jitv, _ := row["jitter"].(float64)
	if lossv >= 10 || avgv >= 100 {
		return "bad"
	}
	if lossv > 0 || jitv >= 10 || avgv >= 50 {
		return "warn"
	}
	return "ok"
}

// ---- /api/dhcp/leases ----

func (s *Server) handleDHCPLeases(w http.ResponseWriter, r *http.Request) {
	d := s.selectedDevice(r)
	emptyCounts := map[string]any{"total": 0, "bound": 0, "waiting": 0, "dynamic": 0, "matched": 0}
	out := map[string]any{
		"deviceId": "", "leases": []any{}, "counts": emptyCounts,
		"updatedAt": time.Now().UnixMilli(), "go": true,
	}
	if d == nil {
		s.json(w, 200, out)
		return
	}
	out["deviceId"] = d.ID
	var rows []map[string]string
	if d.Demo {
		rows = s.demoLeaseRows(d.ID)
	} else {
		c, err := s.deviceClient(d)
		if err != nil {
			out["error"] = err.Error()
			s.json(w, 200, out)
			return
		}
		rows, err = execRows(c, "/ip/dhcp-server/lease")
		if err != nil {
			out["error"] = err.Error()
			s.json(w, 200, out)
			return
		}
	}
	leases := []map[string]any{}
	for i, row := range rows {
		if l := normalizeLeaseRow(row, i); l != nil {
			leases = append(leases, l)
		}
	}
	s.annotateLeaseNodes(d.ID, leases)
	bound, waiting, dynamic, matched := 0, 0, 0, 0
	for _, l := range leases {
		if fmt.Sprint(l["status"]) == "bound" {
			bound++
		}
		if fmt.Sprint(l["status"]) == "waiting" {
			waiting++
		}
		if b, _ := l["dynamic"].(bool); b {
			dynamic++
		}
		if fmt.Sprint(l["nodeId"]) != "" {
			matched++
		}
	}
	out["leases"] = leases
	out["counts"] = map[string]any{
		"total": len(leases), "bound": bound, "waiting": waiting,
		"dynamic": dynamic, "matched": matched,
	}
	s.json(w, 200, out)
}

// ---- /api/ip-rates ----

func (s *Server) handleIPRates(w http.ResponseWriter, r *http.Request) {
	d := s.selectedDevice(r)
	out := map[string]any{
		"ok": true, "deviceId": "", "deviceName": "", "interval": 1500,
		"error": "", "rows": []any{}, "go": true,
	}
	if d == nil {
		s.json(w, 200, out)
		return
	}
	out["deviceId"] = d.ID
	out["deviceName"] = d.Name
	rt := s.getRuntime(d.ID)
	rt.mu.Lock()
	targets := append([]ipTarget{}, rt.ipRateTargets...)
	rates := make(map[string]ipRateRec, len(rt.ipRates))
	for k, v := range rt.ipRates {
		rates[k] = v
	}
	errMsg := rt.ipRateErr
	mode := rt.mode
	rt.mu.Unlock()
	out["error"] = errMsg
	out["mode"] = mode
	out["demo"] = mode == "demo"
	out["dataReal"] = mode == "live"
	rows := []map[string]any{}
	for _, t := range targets {
		if len(t.IPs) == 0 {
			continue
		}
		rec, ok := rates[t.IPs[0]]
		if !ok {
			rec = ipRateRec{Ts: time.Now().UnixMilli(), Name: t.Name, ID: t.ID}
		}
		rows = append(rows, map[string]any{
			"id": t.ID, "name": t.Name, "ip": t.IPs[0], "ips": t.IPs, "mac": t.Mac,
			"rxBps": rec.RxBps, "txBps": rec.TxBps, "rxBytes": rec.RxBytes, "txBytes": rec.TxBytes,
			"connections": rec.Connections, "ts": rec.Ts,
		})
	}
	out["rows"] = rows
	s.json(w, 200, out)
}
