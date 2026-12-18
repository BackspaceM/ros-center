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
	"sync"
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

// handleUsageHeatmap 返回近 7 天 × 24 小时的流量矩阵（rx+tx 字节），供热力图渲染。
// 数据来自 traffic 的小时桶（step=3600），按 Asia/Shanghai 落位；未采样小时为 0。
func (s *Server) handleUsageHeatmap(w http.ResponseWriter, r *http.Request) {
	d := s.selectedDevice(r)
	if d == nil || s.metrics == nil {
		s.json(w, 200, map[string]any{"ok": false, "days": []any{}, "hours": 24})
		return
	}
	loc, locErr := time.LoadLocation("Asia/Shanghai")
	if locErr != nil {
		loc = time.FixedZone("CST", 8*3600)
	}
	now := time.Now().In(loc)
	todayStart := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, loc)
	var names []string
	names = s.metrics.UsageSelection(d.ID)

	type dayRow struct {
		Label string  `json:"label"`
		Date  string  `json:"date"`
		Vals  []int64 `json:"vals"`
	}
	days := make([]dayRow, 0, 7)
	max := int64(0)
	for ago := 6; ago >= 0; ago-- {
		dayStart := todayStart.AddDate(0, 0, -ago)
		dayEnd := dayStart.AddDate(0, 0, 1)
		vals := make([]int64, 24)
		// 逐小时桶取该天数据，label 形如 "HH:00"，用小时数字定位槽位。
		for _, p := range s.metrics.UsageSeries(d.ID, dayStart.Unix(), dayEnd.Unix()-1, names, false, loc) {
			h := 0
			if _, err := fmt.Sscanf(p.Label, "%d:", &h); err == nil && h >= 0 && h < 24 {
				vals[h] = int64(math.Round(p.Rx + p.Tx))
				if vals[h] > max {
					max = vals[h]
				}
			}
		}
		days = append(days, dayRow{
			Label: dayStart.Format("01-02"),
			Date:  dayStart.Format("2006-01-02"),
			Vals:  vals,
		})
	}
	s.json(w, 200, map[string]any{"ok": true, "days": days, "hours": 24, "max": max})
}

func emptyUsage() map[string]any {
	return map[string]any{
		"deviceId": "", "ts": time.Now().UnixMilli(), "mode": "offline", "demo": false,
		"dataReal": false, "source": "", "interval": 1000, "sampleTs": 0,
		"resets": 0, "resetLog": []any{}, "gaps": 0, "migrated": true, "resetNotice": false,
		"today":     map[string]any{"rx": 0, "tx": 0},
		"week":      map[string]any{"rx": 0, "tx": 0},
		"month":     map[string]any{"rx": 0, "tx": 0},
		"year":      map[string]any{"rx": 0, "tx": 0},
		"total":     map[string]any{"rx": 0, "tx": 0},
		"yesterday": map[string]any{"rx": 0, "tx": 0},
		"compare": map[string]any{
			"today": map[string]any{"rx": 0, "tx": 0},
			"week":  map[string]any{"rx": 0, "tx": 0},
			"month": map[string]any{"rx": 0, "tx": 0},
			"year":  map[string]any{"rx": 0, "tx": 0},
		},
		"rate": map[string]any{"rx": 0, "tx": 0, "real": false},
		"peak": map[string]any{"rx": 0, "tx": 0, "total": 0, "at": 0},
		"peaks": map[string]any{
			"today": map[string]any{"rx": 0, "tx": 0, "total": 0, "at": 0},
			"week":  map[string]any{"rx": 0, "tx": 0, "total": 0, "at": 0},
			"month": map[string]any{"rx": 0, "tx": 0, "total": 0, "at": 0},
			"year":  map[string]any{"rx": 0, "tx": 0, "total": 0, "at": 0},
			"total": map[string]any{"rx": 0, "tx": 0, "total": 0, "at": 0},
		},
		"series": map[string]any{
			"today": []any{}, "week": []any{}, "month": []any{}, "year": []any{}, "total": []any{},
		},
		"detail": []any{}, "detailRange": "today", "interfaces": []any{},
		"scope": "all", "available": []any{}, "matched": 0, "hours": 0, "days": 0,
		"go": true,
	}
}

func (s *Server) usageSummary(d *device, sel []string, rangeKey string) map[string]any {
	out := emptyUsage()
	rangeKey = strings.ToLower(strings.TrimSpace(rangeKey))
	if rangeKey != "week" && rangeKey != "month" && rangeKey != "year" && rangeKey != "total" {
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

	/* 流量按「本地时区」分桶（页面副标题即如此标注）。容器常为 UTC，直接用
	   now.Location() 会让亚洲用户在北京 08:xx 时得到 now.Hour()=0，today 只生成
	   1 个 00:00 桶（折线图一个点、柱状图一根柱）。固定到 Asia/Shanghai，与 DPI
	   模块及快速配置默认值一致；存储层按绝对 epoch 对齐，查询层换时区即可正确分桶。 */
	loc, locErr := time.LoadLocation("Asia/Shanghai")
	if locErr != nil {
		loc = time.FixedZone("CST", 8*3600)
	}
	now := time.Now().In(loc)
	todayStart := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, loc)
	weekdayOffset := (int(now.Weekday()) + 6) % 7
	weekStart := todayStart.AddDate(0, 0, -weekdayOffset)
	monthStart := time.Date(now.Year(), now.Month(), 1, 0, 0, 0, 0, loc)
	yearStart := time.Date(now.Year(), 1, 1, 0, 0, 0, 0, loc)
	dayStart := func(daysAgo int) int64 { return todayStart.AddDate(0, 0, -daysAgo).Unix() }
	to := now.Unix()
	totalRange := func(from, end int64) (int64, int64) {
		rx, tx := 0.0, 0.0
		if s.metrics != nil {
			rx, tx = s.metrics.UsageTotals(d.ID, from, end, resolved)
		}
		return int64(math.Round(rx)), int64(math.Round(tx))
	}
	totalOf := func(from int64) map[string]any {
		rx, tx := totalRange(from, to)
		return map[string]any{"rx": rx, "tx": tx}
	}
	/* 自然周期：week=本周一至今、month=本月1号至今、year=本年1月1号至今、total=全量累计。 */
	out["today"] = totalOf(dayStart(0))
	out["week"] = totalOf(weekStart.Unix())
	out["month"] = totalOf(monthStart.Unix())
	out["year"] = totalOf(yearStart.Unix())
	out["total"] = totalOf(0)
	yrx, ytx := totalRange(dayStart(1), dayStart(0))
	out["yesterday"] = map[string]any{"rx": yrx, "tx": ytx}
	/* 同期对比：当前档位「周期至今」对比「上一自然周期的同一时段」，时长对等才有可比性。
	   today=昨日同时段、week=上周同期、month=上月同期、year=去年同期。
	   注意：小时桶按保留策略清理，若上一周期已被清掉则对比值为 0，前端据此显示「无可比数据」。 */
	// addMonthsClamped 回退 months 个月；目标月若没有同一天（如 31 号遇到 2 月），
	// 取该月最后一天，避免 time.AddDate 溢出到下个月导致对比窗口漂移。
	addMonthsClamped := func(t time.Time, months int) time.Time {
		first := time.Date(t.Year(), t.Month()-time.Month(months), 1, 0, 0, 0, 0, t.Location())
		last := time.Date(first.Year(), first.Month()+1, 0, 0, 0, 0, 0, t.Location()).Day()
		d := t.Day()
		if d > last {
			d = last
		}
		return time.Date(first.Year(), first.Month(), d, t.Hour(), t.Minute(), t.Second(), t.Nanosecond(), t.Location())
	}
	compareRange := func(key string) (int64, int64) {
		switch key {
		case "today":
			return dayStart(1), now.AddDate(0, 0, -1).Unix()
		case "week":
			return weekStart.AddDate(0, 0, -7).Unix(), now.AddDate(0, 0, -7).Unix()
		case "month":
			return monthStart.AddDate(0, -1, 0).Unix(), addMonthsClamped(now, 1).Unix()
		case "year":
			return yearStart.AddDate(-1, 0, 0).Unix(), addMonthsClamped(now, 12).Unix()
		}
		return 0, 0
	}
	compare := map[string]any{}
	for _, key := range []string{"today", "week", "month", "year"} {
		from, end := compareRange(key)
		crx, ctx := totalRange(from, end)
		compare[key] = map[string]any{"rx": crx, "tx": ctx}
	}
	out["compare"] = compare

	series := map[string]any{"today": []any{}, "week": []any{}, "month": []any{}, "year": []any{}, "total": []any{}}
	// spanSec = 该点覆盖的秒数，供前端按点计算速率；峰值另由 peaks 提供真实瞬时值。
	addPoint := func(key string, label string, rx, tx float64, spanSec int64) {
		series[key] = append(series[key].([]any), map[string]any{
			"label": label, "rx": int64(math.Round(rx)), "tx": int64(math.Round(tx)), "spanSec": spanSec,
		})
	}
	monthSpan := func(mon string) int64 {
		t, err := time.ParseInLocation("2006-01", mon, loc)
		if err != nil {
			return 30 * 86400
		}
		return int64(time.Date(t.Year(), t.Month()+1, 0, 0, 0, 0, 0, loc).Day()) * 86400
	}
	if s.metrics != nil {
		todayPts := map[string]metrics.UsagePoint{}
		for _, p := range s.metrics.UsageSeries(d.ID, dayStart(0), to, resolved, false, loc) {
			todayPts[p.Label] = p
		}
		for h := 0; h <= now.Hour(); h++ {
			label := fmt.Sprintf("%02d:00", h)
			p := todayPts[label]
			addPoint("today", label, p.Rx, p.Tx, 3600)
		}
		// week：本周一至今，按天。
		weekPts := map[string]metrics.UsagePoint{}
		for _, p := range s.metrics.UsageSeries(d.ID, weekStart.Unix(), to, resolved, true, loc) {
			weekPts[p.Label] = p
		}
		for i := 0; i <= weekdayOffset; i++ {
			day := weekStart.AddDate(0, 0, i)
			if day.After(now) {
				break
			}
			p := weekPts[day.Format("01-02")]
			addPoint("week", day.Format("01-02"), p.Rx, p.Tx, 86400)
		}
		// month：本月1号至今，按天。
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
			addPoint("month", day.Format("01-02"), p.Rx, p.Tx, 86400)
		}
		// year：本年1月至今，按自然月聚合，label 为「1月 … 12月」。
		byYearMonth := map[string][2]float64{}
		yearDayMax := map[string]float64{}  // 每月内的单日峰值流量，供前端算峰值速率（月均会低估约30倍）
		yearDayLabel := map[string]string{} // 峰值日 label
		for m := 1; m <= int(now.Month()); m++ {
			mon := fmt.Sprintf("%04d-%02d", now.Year(), m)
			byYearMonth[mon] = [2]float64{}
		}
		for _, p := range s.metrics.UsageSeries(d.ID, yearStart.Unix(), to, resolved, true, loc) {
			mon := time.Unix(p.Ts, 0).In(loc).Format("2006-01")
			v := byYearMonth[mon]
			v[0] += p.Rx
			v[1] += p.Tx
			byYearMonth[mon] = v
			if dayTotal := p.Rx + p.Tx; dayTotal > yearDayMax[mon] {
				yearDayMax[mon] = dayTotal
				yearDayLabel[mon] = p.Label
			}
		}
		for m := 1; m <= int(now.Month()); m++ {
			mon := fmt.Sprintf("%04d-%02d", now.Year(), m)
			v := byYearMonth[mon]
			series["year"] = append(series["year"].([]any), map[string]any{
				"label": fmt.Sprintf("%d月", m), "rx": int64(math.Round(v[0])), "tx": int64(math.Round(v[1])),
				"spanSec": monthSpan(mon),
				"dayPeak": int64(math.Round(yearDayMax[mon])), "dayPeakLabel": yearDayLabel[mon],
			})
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
			addPoint("total", mon, v[0], v[1], monthSpan(mon))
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
			case "year", "total":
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
			from, byDay = dayStart(0), false
		case "week":
			from = weekStart.Unix()
		case "month":
			from = monthStart.Unix()
		case "year":
			from = yearStart.Unix()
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

	// 峰值：一次扫描采样库，按各自然周期窗口取真实瞬时最高速率（不做除法）。
	peakFrom := map[string]int64{
		"today": dayStart(0), "week": weekStart.Unix(), "month": monthStart.Unix(),
		"year": yearStart.Unix(), "total": 0,
	}
	peakVals := map[string][3]float64{}
	if s.metrics != nil {
		peakVals = s.metrics.PeakRates(d.ID, peakFrom, to, sel)
	}
	peaks := map[string]any{}
	for _, key := range []string{"today", "week", "month", "year", "total"} {
		v := peakVals[key]
		peaks[key] = map[string]any{
			"rx": int64(math.Round(v[0])), "tx": int64(math.Round(v[1])),
			"total": int64(math.Round(v[0] + v[1])), "at": int64(v[2]) * 1000,
		}
	}
	out["peaks"] = peaks
	// 兼容：peak 指向当前所选范围的真实峰值。
	if cur, ok := peaks[rangeKey].(map[string]any); ok {
		out["peak"] = cur
	} else {
		out["peak"] = map[string]any{"rx": 0, "tx": 0, "total": 0, "at": 0}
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

// ---- /api/link-quality ----

/* 允许 % 以兼容 IPv6 link-local 网关（fe80::1%pppoe-out1）作为探测目标 */
var reHost = regexp.MustCompile(`^[a-zA-Z0-9_.:%-]+$`)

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
	/* ICMP 目标改并发探测：每个目标独立拨号，不复用共享长连接，避免 5 个目标串行 ping
	   累加成 2~3 秒。最多 5 个拨号，RouterOS 负载可控。 */
	type pingOutcome struct {
		avg, jitter, loss float64
		ok                bool
		errMsg            string
	}
	outcomes := make([]pingOutcome, len(targets))
	if d != nil && !d.Demo && c != nil {
		var wg sync.WaitGroup
		for i, t := range targets {
			var nw *qualityTarget
			for j := range netwatch {
				if netwatch[j].Host == t.Host {
					nw = &netwatch[j]
					break
				}
			}
			hasNW := nw != nil && nw.NWStat != "" && nw.NWStat != "unknown"
			if (hasNW && nw.HasAvg) || (mode == "netwatch" && len(custom) > 0 && nw == nil) {
				continue
			}
			wg.Add(1)
			go func(i int, host string) {
				defer wg.Done()
				cl, err := routeros.Dial(routerosCfg(*d))
				if err != nil {
					outcomes[i] = pingOutcome{errMsg: err.Error()}
					return
				}
				defer cl.Close()
				a, j, l, ok, e := pingRouter(cl, host)
				outcomes[i] = pingOutcome{avg: a, jitter: j, loss: l, ok: ok, errMsg: e}
			}(i, t.Host)
		}
		wg.Wait()
	}
	rows := []map[string]any{}
	for i, t := range targets {
		var nw *qualityTarget
		for j := range netwatch {
			if netwatch[j].Host == t.Host {
				nw = &netwatch[j]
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
			o := outcomes[i]
			if o.ok {
				avg, jitter, loss = o.avg, o.jitter, o.loss
				hasProbe = true
			} else {
				errMsg = o.errMsg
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
	/* IPv6 link-local 必须带 zone（fe80::1%pppoe-out1）：RouterOS API 用 interface 参数指定出口，
	   address 只传纯地址；普通 IPv4/IPv6 全球地址保持原样。 */
	pingAddr, iface := host, ""
	if i := strings.IndexByte(host, '%'); i > 0 {
		pingAddr, iface = host[:i], host[i+1:]
	}
	words := []string{"/ping", "=address=" + pingAddr, "=count=6", "=interval=100ms"}
	if iface != "" {
		words = append(words, "=interface="+iface)
	}
	reply, err := c.Exec(words...)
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
			"rxBps": rec.RxBps, "txBps": rec.TxBps,
			"rx4Bps": rec.Rx4Bps, "tx4Bps": rec.Tx4Bps,
			"rx6Bps": rec.Rx6Bps, "tx6Bps": rec.Tx6Bps,
			"rxBytes": rec.RxBytes, "txBytes": rec.TxBytes,
			"connections": rec.Connections, "ts": rec.Ts,
		})
	}
	out["rows"] = rows
	s.json(w, 200, out)
}
