package dpi

import (
	"context"
	"database/sql"
	"fmt"
	"sort"
	"strings"
	"time"
)

// 统计查询。今日/本周/本月 都从天表汇总（流量落库时同时写分钟/小时/天三张表）。

func sumCols() string { return "COALESCE(SUM(up),0), COALESCE(SUM(down),0), COALESCE(SUM(flows),0)" }

func (e *Engine) hostWhere(base string, args []interface{}, hosts []string) (string, []interface{}) {
	if hosts != nil {
		if len(hosts) == 0 {
			return base + " AND host IN ('-')", args
		}
		ph := strings.TrimSuffix(strings.Repeat("?,", len(hosts)), ",")
		base += " AND host IN (" + ph + ")"
		for _, h := range hosts {
			args = append(args, h)
		}
	}
	return base, args
}

type Totals struct {
	Up, Down, Total, Flows int64
}

func (t Totals) Map() map[string]interface{} {
	return map[string]interface{}{"up": t.Up, "down": t.Down, "total": t.Total, "flows": t.Flows}
}

// Total 从 traffic_day 汇总 [start,end)
func (e *Engine) Total(start, end int64, hosts []string, app string) Totals {
	q := "SELECT " + sumCols() + " FROM traffic_day WHERE ts>=? AND ts<?"
	args := []interface{}{start, end}
	q, args = e.hostWhere(q, args, hosts)
	if app != "" {
		q += " AND app=?"
		args = append(args, app)
	}
	var t Totals
	row := e.svc.DB.DB().QueryRow(q, args...)
	row.Scan(&t.Up, &t.Down, &t.Flows)
	t.Total = t.Up + t.Down
	return t
}

func (e *Engine) Totals3(hosts []string, app string) map[string]map[string]interface{} {
	ts, te := e.svc.Bounds("today")
	ws, we := e.svc.Bounds("week")
	ms, me := e.svc.Bounds("month")
	q := "SELECT " + rangeSumExpr(ts, te) + ", " + rangeSumExpr(ws, we) + ", " + rangeSumExpr(ms, me) +
		" FROM traffic_day WHERE ts>=? AND ts<?"
	args := []interface{}{ms, me}
	q, args = e.hostWhere(q, args, hosts)
	if app != "" {
		q += " AND app=?"
		args = append(args, app)
	}
	var tu, td, tf, wu, wd, wf, mu, md, mf int64
	if err := e.svc.DB.DB().QueryRow(q, args...).Scan(&tu, &td, &tf, &wu, &wd, &wf, &mu, &md, &mf); err != nil {
		tu, td, tf, wu, wd, wf, mu, md, mf = 0, 0, 0, 0, 0, 0, 0, 0, 0
	}
	mk := func(up, down, flows int64) map[string]interface{} {
		return map[string]interface{}{"up": up, "down": down, "total": up + down, "flows": flows}
	}
	return map[string]map[string]interface{}{
		"today": mk(tu, td, tf), "week": mk(wu, wd, wf), "month": mk(mu, md, mf),
	}
}

func (e *Engine) AppMeta(appID string) map[string]interface{} {
	cl := e.svc.Classifier()
	a := cl.AppInfo(appID)
	c := cl.CategoryInfo(a.Category)
	g := cl.GroupInfo(c.Group)
	srcKind, src := cl.AppSource(a.ID)
	return map[string]interface{}{
		"id": a.ID, "name": a.Name, "name_en": a.NameEN, "category": a.Category,
		"category_name": c.Name, "category_name_en": c.NameEN,
		"group": c.Group, "group_name": g.Name, "group_name_en": g.NameEN,
		"source_kind": srcKind, "source": src,
	}
}

func (e *Engine) TopApps(start, end int64, hosts []string, limit int) []map[string]interface{} {
	q := "SELECT app, " + sumCols() + ", COUNT(DISTINCT host) FROM traffic_day WHERE ts>=? AND ts<?"
	args := []interface{}{start, end}
	q, args = e.hostWhere(q, args, hosts)
	q += " GROUP BY app ORDER BY SUM(up)+SUM(down) DESC"
	if limit > 0 {
		q += fmt.Sprintf(" LIMIT %d", limit)
	}
	_, _, appRate, _ := e.Rates()
	rows, err := e.svc.DB.DB().Query(q, args...)
	if err != nil {
		return nil
	}
	defer rows.Close()
	var out []map[string]interface{}
	for rows.Next() {
		var app string
		var up, down, flows, nhosts int64
		if err := rows.Scan(&app, &up, &down, &flows, &nhosts); err != nil {
			return out
		}
		m := e.AppMeta(app)
		m["up"], m["down"], m["total"], m["flows"], m["hosts"] = up, down, up+down, flows, nhosts
		rate := [2]float64{}
		if hosts == nil {
			rate = appRate[app]
		}
		m["rate_up"], m["rate_down"] = rate[0], rate[1]
		out = append(out, m)
	}
	return out
}

func TopCategories(apps []map[string]interface{}) []map[string]interface{} {
	agg := map[string]map[string]interface{}{}
	var order []string
	for _, a := range apps {
		cat := a["category"].(string)
		c := agg[cat]
		if c == nil {
			c = map[string]interface{}{"id": cat, "name": a["category_name"], "name_en": a["category_name_en"],
				"group": a["group"], "up": int64(0), "down": int64(0), "total": int64(0), "apps": int64(0)}
			agg[cat] = c
			order = append(order, cat)
		}
		c["up"] = c["up"].(int64) + a["up"].(int64)
		c["down"] = c["down"].(int64) + a["down"].(int64)
		c["total"] = c["total"].(int64) + a["total"].(int64)
		c["apps"] = c["apps"].(int64) + 1
	}
	out := make([]map[string]interface{}, 0, len(order))
	for _, k := range order {
		out = append(out, agg[k])
	}
	sort.Slice(out, func(i, j int) bool { return out[i]["total"].(int64) > out[j]["total"].(int64) })
	return out
}

func (e *Engine) TopGroups(cats []map[string]interface{}) []map[string]interface{} {
	agg := map[string]map[string]interface{}{}
	var order []string
	cl := e.svc.Classifier()
	for _, c := range cats {
		gid := c["group"].(string)
		g := agg[gid]
		if g == nil {
			gi := cl.GroupInfo(gid)
			g = map[string]interface{}{"id": gid, "name": gi.Name, "name_en": gi.NameEN,
				"up": int64(0), "down": int64(0), "total": int64(0), "apps": int64(0),
				"children": []map[string]interface{}{}}
			agg[gid] = g
			order = append(order, gid)
		}
		for _, k := range []string{"up", "down", "total", "apps"} {
			g[k] = g[k].(int64) + c[k].(int64)
		}
		g["children"] = append(g["children"].([]map[string]interface{}), c)
	}
	out := make([]map[string]interface{}, 0, len(order))
	for _, k := range order {
		out = append(out, agg[k])
	}
	sort.Slice(out, func(i, j int) bool { return out[i]["total"].(int64) > out[j]["total"].(int64) })
	return out
}

func IdentifiedRatio(apps []map[string]interface{}) float64 {
	var known, total int64
	for _, a := range apps {
		total += a["total"].(int64)
		if !unidentifiedCategories[a["category"].(string)] {
			known += a["total"].(int64)
		}
	}
	if total == 0 {
		return 0
	}
	return float64(known) / float64(total)
}

// HostMeta 终端基本信息；hosts 省略时按 keys 查
func (e *Engine) HostMeta(keys []string) map[string]map[string]interface{} {
	out := map[string]map[string]interface{}{}
	if len(keys) == 0 {
		return out
	}
	names := e.LoadNamesMap()
	people, _ := e.svc.DB.LoadPeople(normScene(e.svc.GetInsightConfig().Scenario))
	now := time.Now().Unix()
	hostRate, hostConns, _, _ := e.Rates()

	ph := strings.TrimSuffix(strings.Repeat("?,", len(keys)), ",")
	args := make([]interface{}, len(keys))
	for i, k := range keys {
		args[i] = k
	}
	rows, err := e.svc.DB.DB().Query(`SELECT key, COALESCE(mac,''), COALESCE(ip,''), COALESCE(hostname,''),
		COALESCE(alias,''), first_seen, last_seen, online_since, dtype, dtype_auto, vendor FROM hosts WHERE key IN (`+ph+`)`, args...)
	if err == nil {
		for rows.Next() {
			var key, mac, ip, hostname, alias string
			var firstSeen, lastSeen, onlineSince sql.NullInt64
			var dtype, dtypeAuto, vendor sql.NullString
			if rows.Scan(&key, &mac, &ip, &hostname, &alias, &firstSeen, &lastSeen, &onlineSince, &dtype, &dtypeAuto, &vendor) != nil {
				continue
			}
			aliasName, by := resolveName(names, mac, ip)
			online := lastSeen.Valid && now-lastSeen.Int64 < OnlineSeconds
			dt := dtype.String
			if dt == "" {
				dt = dtypeAuto.String
			}
			if dt == "" {
				dt = "unknown"
			}
			var os interface{}
			if online {
				os = nullInt(onlineSince)
			}
			out[key] = map[string]interface{}{
				"key": key, "mac": nullStrOf(mac), "ip": nullStrOf(ip), "hostname": nullStrOf(hostname),
				"alias": nullStrOf(aliasName), "alias_by": nullStrOf(by),
				"name":       firstNonEmpty(aliasName, hostname, ip, key),
				"first_seen": nullInt(firstSeen), "last_seen": nullInt(lastSeen), "online": online, "online_since": os,
				"dtype": dt, "dtype_manual": nullStr(dtype), "dtype_auto": nullStr(dtypeAuto), "vendor": nullStr(vendor),
			}
		}
		rows.Close()
	}
	for _, k := range keys {
		if _, ok := out[k]; ok {
			continue
		}
		ip := strings.TrimPrefix(k, "IP:")
		alias, by := resolveName(names, "", ip)
		out[k] = map[string]interface{}{
			"key": k, "mac": nil, "ip": ip, "hostname": nil, "alias": nullStrOf(alias), "alias_by": nullStrOf(by),
			"name": firstNonEmpty(alias, ip, k), "first_seen": nil, "last_seen": nil, "online": false,
			"online_since": nil, "dtype": "unknown", "dtype_manual": nil, "dtype_auto": nil, "vendor": nil,
		}
	}
	for k, m := range out {
		rate := hostRate[k]
		m["rate_up"], m["rate_down"] = rate[0], rate[1]
		m["conns"] = hostConns[k]
		if pid, ok := people.Dev[k]; ok {
			if p, ok2 := people.People[pid]; ok2 {
				var dept interface{}
				if name, ok3 := people.Depts[p.DeptID]; ok3 {
					dept = name
				}
				m["person"] = map[string]interface{}{"id": p.ID, "name": p.Name, "dept_id": p.DeptID, "dept": dept}
			} else {
				m["person"] = nil
			}
		} else {
			m["person"] = nil
		}
	}
	// 路由器同步的 DHCP 主机名 / 内网地址：MAC 键直连，IP 键经地址反查
	rhList := e.svc.DB.LoadRouterHosts()
	if len(rhList) > 0 {
		byHost := make(map[string]RouterHost, len(rhList))
		hostByAddr := map[string]string{}
		for _, rh := range rhList {
			byHost[rh.Host] = rh
			for _, a := range rh.Addrs {
				hostByAddr[a] = rh.Host
			}
		}
		for k, m := range out {
			hk := k
			if strings.HasPrefix(k, "IP:") {
				if h, ok := hostByAddr[strings.TrimPrefix(k, "IP:")]; ok {
					hk = h
				}
			}
			rh, ok := byHost[hk]
			if !ok {
				continue
			}
			m["lan_addrs"] = lanDisplayAddrs(rh.Addrs)
			if rh.Hostname != "" {
				if v, _ := m["hostname"].(string); v == "" {
					m["hostname"] = rh.Hostname
					if v, _ := m["alias"].(string); v == "" {
						m["name"] = rh.Hostname
					}
				}
			}
		}
	}
	return out
}

func nullStrOf(s string) interface{} {
	if s == "" {
		return nil
	}
	return s
}

func nullStr(s sql.NullString) interface{} {
	if !s.Valid || s.String == "" {
		return nil
	}
	return s.String
}

func nullInt(n sql.NullInt64) interface{} {
	if !n.Valid {
		return nil
	}
	return n.Int64
}

func firstNonEmpty(xs ...string) string {
	for _, x := range xs {
		if x != "" {
			return x
		}
	}
	return ""
}

func (e *Engine) TopHosts(start, end int64, app string, limit int) []map[string]interface{} {
	q := "SELECT host, " + sumCols() + " FROM traffic_day WHERE ts>=? AND ts<?"
	args := []interface{}{start, end}
	if app != "" {
		q += " AND app=?"
		args = append(args, app)
	}
	q += " GROUP BY host ORDER BY SUM(up)+SUM(down) DESC"
	if limit > 0 {
		q += fmt.Sprintf(" LIMIT %d", limit)
	}
	rows, err := e.svc.DB.DB().Query(q, args...)
	if err != nil {
		return nil
	}
	type row struct {
		host            string
		up, down, flows int64
	}
	var rs []row
	for rows.Next() {
		var r row
		if rows.Scan(&r.host, &r.up, &r.down, &r.flows) == nil {
			rs = append(rs, r)
		}
	}
	rows.Close()
	keys := make([]string, len(rs))
	for i, r := range rs {
		keys[i] = r.host
	}
	meta := e.HostMeta(keys)
	out := make([]map[string]interface{}, 0, len(rs))
	for _, r := range rs {
		m := meta[r.host]
		m2 := map[string]interface{}{}
		for k, v := range m {
			m2[k] = v
		}
		m2["up"], m2["down"], m2["total"], m2["flows"] = r.up, r.down, r.up+r.down, r.flows
		out = append(out, m2)
	}
	return out
}

type granSpec struct {
	table string
	step  int64
}

var granSpecs = map[string]granSpec{"hour": {"traffic_hour", 3600}, "day": {"traffic_day", 86400}}

func (e *Engine) buckets(gran string, start, end int64) []int64 {
	var out []int64
	if gran == "day" {
		cur := e.svc.TU.DayBucket(start)
		for cur < end {
			out = append(out, cur)
			cur = e.svc.TU.DayBucket(cur + 86400 + 3600)
		}
		return out
	}
	step := granSpecs[gran].step
	cur := start / step * step
	for cur < end {
		out = append(out, cur)
		cur += step
	}
	return out
}

func (e *Engine) Trend(gran string, start, end int64, hosts []string, app string) []map[string]interface{} {
	spec, ok := granSpecs[gran]
	if !ok {
		spec = granSpecs["hour"]
	}
	q := "SELECT ts, " + sumCols() + " FROM " + spec.table + " WHERE ts>=? AND ts<?"
	args := []interface{}{start, end}
	q, args = e.hostWhere(q, args, hosts)
	if app != "" {
		q += " AND app=?"
		args = append(args, app)
	}
	q += " GROUP BY ts ORDER BY ts"
	data := map[int64][2]int64{}
	if rows, err := e.svc.DB.DB().Query(q, args...); err == nil {
		for rows.Next() {
			var ts, up, down, flows int64
			if rows.Scan(&ts, &up, &down, &flows) == nil {
				data[ts] = [2]int64{up, down}
			}
		}
		rows.Close()
	}
	out := []map[string]interface{}{}
	for _, ts := range e.buckets(gran, start, end) {
		d := data[ts]
		out = append(out, map[string]interface{}{"ts": ts, "up": d[0], "down": d[1]})
	}
	return out
}

func (e *Engine) TrendGroups(gran string, start, end int64, hosts []string, app string, maxSeries int) map[string]interface{} {
	if maxSeries == 0 {
		maxSeries = 7
	}
	spec, ok := granSpecs[gran]
	if !ok {
		spec = granSpecs["hour"]
	}
	q := "SELECT ts, app, SUM(up)+SUM(down) FROM " + spec.table + " WHERE ts>=? AND ts<?"
	args := []interface{}{start, end}
	q, args = e.hostWhere(q, args, hosts)
	if app != "" {
		q += " AND app=?"
		args = append(args, app)
	}
	q += " GROUP BY ts, app"
	per := map[string]map[int64]int64{}
	tot := map[string]int64{}
	if rows, err := e.svc.DB.DB().Query(q, args...); err == nil {
		cl := e.svc.Classifier()
		for rows.Next() {
			var ts, b int64
			var a string
			if rows.Scan(&ts, &a, &b) == nil {
				g := cl.GroupOfApp(a)
				if per[g] == nil {
					per[g] = map[int64]int64{}
				}
				per[g][ts] += b
				tot[g] += b
			}
		}
		rows.Close()
	}
	buckets := e.buckets(gran, start, end)
	order := make([]string, 0, len(tot))
	for g := range tot {
		order = append(order, g)
	}
	sort.Slice(order, func(i, j int) bool { return tot[order[i]] > tot[order[j]] })
	keep := order
	var rest []string
	if len(order) > maxSeries {
		keep, rest = order[:maxSeries], order[maxSeries:]
	}
	series := []map[string]interface{}{}
	cl := e.svc.Classifier()
	for _, g := range keep {
		gi := cl.GroupInfo(g)
		vals := make([]int64, len(buckets))
		for i, ts := range buckets {
			vals[i] = per[g][ts]
		}
		series = append(series, map[string]interface{}{"id": g, "name": gi.Name, "name_en": gi.NameEN,
			"total": tot[g], "values": vals})
	}
	if len(rest) > 0 {
		vals := make([]int64, len(buckets))
		var sum int64
		for _, g := range rest {
			sum += tot[g]
			for i, ts := range buckets {
				vals[i] += per[g][ts]
			}
		}
		series = append(series, map[string]interface{}{"id": "__other", "name": nil, "name_en": nil,
			"total": sum, "values": vals})
	}
	return map[string]interface{}{"gran": gran, "step": spec.step, "ts": buckets, "series": series}
}

func (e *Engine) OnlineTrend(gran string, start, end int64) []map[string]interface{} {
	spec, ok := granSpecs[gran]
	if !ok {
		spec = granSpecs["hour"]
	}
	data := map[int64]int64{}
	q := "SELECT ts, COUNT(DISTINCT host) FROM " + spec.table + " WHERE ts>=? AND ts<? GROUP BY ts"
	if rows, err := e.svc.DB.DB().Query(q, start, end); err == nil {
		for rows.Next() {
			var ts, n int64
			if rows.Scan(&ts, &n) == nil {
				data[ts] = n
			}
		}
		rows.Close()
	}
	out := []map[string]interface{}{}
	for _, ts := range e.buckets(gran, start, end) {
		out = append(out, map[string]interface{}{"ts": ts, "n": data[ts]})
	}
	return out
}

func (e *Engine) NewHosts(since int64) int64 {
	var n int64
	e.svc.DB.DB().QueryRow(`SELECT COUNT(*) FROM hosts WHERE first_seen >= ?`, since).Scan(&n)
	return n
}

// rangeSumExpr 生成一段条件聚合列：在 [start,end) 内的行累加 up/down/flows，
// 否则记 0。用于一次扫描同时汇总多个嵌套区间，避免每个区间各查一遍天表。
func rangeSumExpr(start, end int64) string {
	return fmt.Sprintf(`COALESCE(SUM(CASE WHEN ts>=%d AND ts<%d THEN up ELSE 0 END),0),
		COALESCE(SUM(CASE WHEN ts>=%d AND ts<%d THEN down ELSE 0 END),0),
		COALESCE(SUM(CASE WHEN ts>=%d AND ts<%d THEN flows ELSE 0 END),0)`,
		start, end, start, end, start, end)
}

// AllHosts 主机监控列表：每台终端的 今日/本周/本月 流量。
// 三个区间嵌套（month ⊇ week ⊇ today），用一次 GROUP BY + 条件聚合同时算出，
// 取代原本 each-range 三次全表扫描。
func (e *Engine) AllHosts() []map[string]interface{} {
	ts, te := e.svc.Bounds("today")
	ws, we := e.svc.Bounds("week")
	ms, me := e.svc.Bounds("month")
	q := "SELECT host, " + rangeSumExpr(ts, te) + ", " + rangeSumExpr(ws, we) + ", " + rangeSumExpr(ms, me) +
		" FROM traffic_day WHERE ts>=? AND ts<? GROUP BY host"
	per := map[string]map[string][3]int64{}
	qrows, err := e.svc.DB.DB().Query(q, ms, me)
	if err == nil {
		for qrows.Next() {
			var h string
			var tu, td, tf, wu, wd, wf, mu, md, mf int64
			if qrows.Scan(&h, &tu, &td, &tf, &wu, &wd, &wf, &mu, &md, &mf) == nil {
				per[h] = map[string][3]int64{
					"today": {tu, td, tf}, "week": {wu, wd, wf}, "month": {mu, md, mf},
				}
			}
		}
		qrows.Close()
	}
	keys := map[string]bool{}
	for h := range per {
		keys[h] = true
	}
	if rows, err := e.svc.DB.DB().Query(`SELECT key FROM hosts`); err == nil {
		for rows.Next() {
			var k string
			if rows.Scan(&k) == nil {
				keys[k] = true
			}
		}
		rows.Close()
	}
	list := make([]string, 0, len(keys))
	for k := range keys {
		list = append(list, k)
	}
	sort.Strings(list)
	meta := e.HostMeta(list)
	zero := map[string]interface{}{"up": int64(0), "down": int64(0), "total": int64(0)}
	rows := make([]map[string]interface{}, 0, len(list))
	for _, k := range list {
		r := meta[k]
		for _, rng := range []string{"today", "week", "month"} {
			if v, ok := per[k][rng]; ok {
				r[rng] = map[string]interface{}{"up": v[0], "down": v[1], "total": v[0] + v[1]}
			} else {
				r[rng] = zero
			}
		}
		rows = append(rows, r)
	}
	sort.Slice(rows, func(i, j int) bool {
		ti := rows[i]["today"].(map[string]interface{})["total"].(int64)
		tj := rows[j]["today"].(map[string]interface{})["total"].(int64)
		if ti != tj {
			return ti > tj
		}
		mi := rows[i]["month"].(map[string]interface{})["total"].(int64)
		mj := rows[j]["month"].(map[string]interface{})["total"].(int64)
		return mi > mj
	})
	return rows
}

// TopAppPerHost 每台终端今日最大流量的具体应用
func (e *Engine) TopAppPerHost(start, end int64) map[string]map[string]interface{} {
	q := "SELECT host, app, SUM(up)+SUM(down) AS b FROM traffic_day WHERE ts>=? AND ts<? GROUP BY host, app"
	rows, err := e.svc.DB.DB().Query(q, start, end)
	if err != nil {
		return nil
	}
	best := map[string]struct {
		app string
		b   int64
	}{}
	for rows.Next() {
		var h, a string
		var b int64
		if rows.Scan(&h, &a, &b) != nil {
			continue
		}
		if genericApps[a] {
			continue
		}
		if cur, ok := best[h]; !ok || b > cur.b {
			best[h] = struct {
				app string
				b   int64
			}{a, b}
		}
	}
	rows.Close()
	out := map[string]map[string]interface{}{}
	for h, v := range best {
		out[h] = e.AppMeta(v.app)
	}
	return out
}

// AppBytesPerHost []{host, app, name, bytes}，只含具体应用
func (e *Engine) AppBytesPerHost(start, end int64, hosts []string) [][4]interface{} {
	if len(hosts) == 0 {
		return nil
	}
	ph := strings.TrimSuffix(strings.Repeat("?,", len(hosts)), ",")
	args := []interface{}{start, end}
	for _, h := range hosts {
		args = append(args, h)
	}
	rows, err := e.svc.DB.DB().Query("SELECT host, app, SUM(up)+SUM(down) FROM traffic_day WHERE ts>=? AND ts<? AND host IN ("+ph+") GROUP BY host, app", args...)
	if err != nil {
		return nil
	}
	defer rows.Close()
	var out [][4]interface{}
	for rows.Next() {
		var h, a string
		var b int64
		if rows.Scan(&h, &a, &b) != nil {
			continue
		}
		if genericApps[a] {
			continue
		}
		name, _ := e.AppMeta(a)["name"].(string)
		out = append(out, [4]interface{}{h, a, name, b})
	}
	return out
}

// HostDomains 主机详情“最近访问域名”
func (e *Engine) HostDomains(host string, start, end int64, limit int) []map[string]interface{} {
	if limit == 0 {
		limit = 100
	}
	rows, err := e.svc.DB.DB().Query(`SELECT domain, app, SUM(bytes), MAX(ts) FROM host_domain_day
		WHERE host=? AND ts>=? AND ts<? GROUP BY domain, app ORDER BY SUM(bytes) DESC LIMIT ?`,
		host, start, end, limit)
	if err != nil {
		return nil
	}
	defer rows.Close()
	var out []map[string]interface{}
	for rows.Next() {
		var d, a string
		var b, ts int64
		if rows.Scan(&d, &a, &b, &ts) == nil {
			out = append(out, map[string]interface{}{"domain": d, "app": e.AppMeta(a), "bytes": b, "last_day": ts})
		}
	}
	return out
}

// UnknownDomains 识别规则页的“未识别域名”
func (e *Engine) UnknownDomains(start, end int64, limit int, skip func(string) bool) []map[string]interface{} {
	if limit == 0 {
		limit = 100
	}
	apps := make([]string, 0, len(genericApps))
	for a := range genericApps {
		apps = append(apps, a)
	}
	ph := strings.TrimSuffix(strings.Repeat("?,", len(apps)), ",")
	args := []interface{}{start, end}
	for _, a := range apps {
		args = append(args, a)
	}
	args = append(args, limit*5)
	rows, err := e.svc.DB.DB().Query(`SELECT domain, SUM(bytes), COUNT(DISTINCT host) FROM host_domain_day
		WHERE ts>=? AND ts<? AND app IN (`+ph+`) GROUP BY domain ORDER BY SUM(bytes) DESC LIMIT ?`, args...)
	if err != nil {
		return nil
	}
	defer rows.Close()
	var out []map[string]interface{}
	for rows.Next() {
		var d string
		var b, h int64
		if rows.Scan(&d, &b, &h) != nil {
			continue
		}
		if isIP(d) || (skip != nil && skip(d)) {
			continue
		}
		out = append(out, map[string]interface{}{"domain": d, "bytes": b, "hosts": h})
		if len(out) >= limit {
			break
		}
	}
	return out
}

const natShare = 0.6

func (e *Engine) NatSuspect(start, end int64) map[string]interface{} {
	tot := e.Total(start, end, nil, "").Total
	if tot <= 0 {
		return nil
	}
	top := e.TopHosts(start, end, "", 1)
	if len(top) == 0 {
		return nil
	}
	h := top[0]
	share := float64(h["total"].(int64)) / float64(tot)
	if share < natShare {
		return nil
	}
	return map[string]interface{}{"key": h["key"], "name": h["name"], "ip": h["ip"], "share": share}
}

// Destinations 访问目标排行
func (e *Engine) Destinations(ctx context.Context, start, end int64, q string, merge bool, kind string, limit int) []map[string]interface{} {
	if limit == 0 {
		limit = 300
	}
	col := "domain"
	if merge {
		col = "COALESCE(base, domain)"
	}
	s := strings.ToLower(strings.TrimSpace(q))
	where := "ts>=? AND ts<?"
	args := []interface{}{start, end}
	if s != "" {
		where += " AND (domain LIKE ? OR base LIKE ?)"
		args = append(args, "%"+s+"%", "%"+s+"%")
	}
	rows, err := e.svc.DB.DB().QueryContext(ctx, "SELECT "+col+" AS dest, SUM(bytes) AS b, COUNT(DISTINCT host) AS h FROM host_domain_day WHERE "+
		where+" GROUP BY "+col+" ORDER BY b DESC LIMIT "+fmt.Sprint(limit*5), args...)
	if err != nil {
		return nil
	}
	type cand struct {
		dest string
		b, h int64
	}
	var cands []cand
	for rows.Next() {
		var c cand
		if rows.Scan(&c.dest, &c.b, &c.h) == nil {
			ip := isIP(c.dest)
			if kind == "all" || (kind == "ip" && ip) || (kind == "domain" && !ip) {
				cands = append(cands, c)
				if len(cands) >= limit {
					break
				}
			}
		}
	}
	rows.Close()
	if len(cands) == 0 {
		return []map[string]interface{}{}
	}
	dests := make([]string, len(cands))
	for i, c := range cands {
		dests[i] = c.dest
	}
	ph := strings.TrimSuffix(strings.Repeat("?,", len(dests)), ",")
	args2 := []interface{}{start, end}
	for _, d := range dests {
		args2 = append(args2, d)
	}
	apps := map[string]map[string]int64{}
	names := map[string]map[string]int64{}
	if rows, err := e.svc.DB.DB().QueryContext(ctx, "SELECT "+col+", app, SUM(up+down) FROM host_domain_day WHERE "+where+" AND "+col+" IN ("+ph+") GROUP BY "+col+", app", append(append([]interface{}{}, args...), args2[2:]...)...); err == nil {
		for rows.Next() {
			var dest, app string
			var b int64
			if rows.Scan(&dest, &app, &b) == nil {
				if apps[dest] == nil {
					apps[dest] = map[string]int64{}
				}
				apps[dest][app] += b
			}
		}
		rows.Close()
	}
	if rows, err := e.svc.DB.DB().QueryContext(ctx, "SELECT "+col+", domain, SUM(bytes) FROM host_domain_day WHERE "+where+" AND "+col+" IN ("+ph+") GROUP BY "+col+", domain", append(append([]interface{}{}, args...), args2[2:]...)...); err == nil {
		for rows.Next() {
			var dest, dom string
			var b int64
			if rows.Scan(&dest, &dom, &b) == nil {
				if names[dest] == nil {
					names[dest] = map[string]int64{}
				}
				names[dest][dom] += b
			}
		}
		rows.Close()
	}
	out := make([]map[string]interface{}, 0, len(cands))
	for _, c := range cands {
		a := apps[c.dest]
		topApp := ""
		var topB int64 = -1
		for k, b := range a {
			if b > topB {
				topApp, topB = k, b
			}
		}
		type nb struct {
			d string
			b int64
		}
		subs := make([]nb, 0, len(names[c.dest]))
		for d, b := range names[c.dest] {
			subs = append(subs, nb{d, b})
		}
		sort.Slice(subs, func(i, j int) bool { return subs[i].b > subs[j].b })
		n := len(subs)
		if n > 20 {
			n = 20
		}
		nameList := make([]string, n)
		for i := 0; i < n; i++ {
			nameList[i] = subs[i].d
		}
		var app interface{}
		if topApp != "" {
			app = e.AppMeta(topApp)
		}
		out = append(out, map[string]interface{}{
			"dest": c.dest, "ip": isIP(c.dest), "bytes": c.b, "hosts": c.h, "names": len(subs),
			"app": app, "name_list": nameList,
		})
	}
	return out
}

// DestinationHosts 某个访问目标被哪些终端访问
func (e *Engine) DestinationHosts(dest string, start, end int64, merge bool) []map[string]interface{} {
	where := "ts>=? AND ts<? AND domain = ?"
	args := []interface{}{start, end, dest}
	if merge {
		where = "ts>=? AND ts<? AND (domain = ? OR domain LIKE ?)"
		args = append(args, "%."+dest)
	}
	rows, err := e.svc.DB.DB().Query("SELECT host, domain, SUM(bytes) FROM host_domain_day WHERE "+where+" GROUP BY host, domain", args...)
	if err != nil {
		return nil
	}
	per := map[string]*struct {
		bytes int64
		names map[string]bool
	}{}
	for rows.Next() {
		var h, d string
		var b int64
		if rows.Scan(&h, &d, &b) != nil {
			continue
		}
		p := per[h]
		if p == nil {
			p = &struct {
				bytes int64
				names map[string]bool
			}{names: map[string]bool{}}
			per[h] = p
		}
		p.bytes += b
		p.names[d] = true
	}
	rows.Close()
	keys := make([]string, 0, len(per))
	for h := range per {
		keys = append(keys, h)
	}
	// 该目标下每台终端访问过的远端 IP（按流量取前 8 个）
	remotes := map[string][]string{}
	if len(keys) > 0 {
		ph := strings.TrimSuffix(strings.Repeat("?,", len(keys)), ",")
		q := `SELECT host, COALESCE(remote,''), SUM(up+down) AS b FROM access_log WHERE ts_start>=? AND ts_start<? AND host IN (` + ph + `) AND remote IS NOT NULL AND remote<>''`
		qargs := []interface{}{start, end}
		for _, k := range keys {
			qargs = append(qargs, k)
		}
		if merge {
			q += ` AND (dest=? OR dest LIKE ?)`
			qargs = append(qargs, dest, "%."+dest)
		} else {
			q += ` AND dest=?`
			qargs = append(qargs, dest)
		}
		q += ` GROUP BY host, remote ORDER BY b DESC`
		if rs, err := e.svc.DB.DB().Query(q, qargs...); err == nil {
			for rs.Next() {
				var h, r string
				var b int64
				if rs.Scan(&h, &r, &b) != nil {
					continue
				}
				if !isIP(r) || zeroAddrs[r] {
					continue
				}
				if len(remotes[h]) < 8 {
					dup := false
					for _, x := range remotes[h] {
						if x == r {
							dup = true
							break
						}
					}
					if !dup {
						remotes[h] = append(remotes[h], r)
					}
				}
			}
			rs.Close()
		}
	}
	meta := e.HostMeta(keys)
	out := make([]map[string]interface{}, 0, len(per))
	for h, p := range per {
		m := meta[h]
		names := make([]string, 0, len(p.names))
		for d := range p.names {
			names = append(names, d)
		}
		sort.Strings(names)
		if len(names) > 5 {
			names = names[:5]
		}
		m2 := map[string]interface{}{}
		for k, v := range m {
			m2[k] = v
		}
		m2["bytes"] = p.bytes
		m2["names"] = names
		if _, ok := m2["lan_addrs"]; !ok {
			if ip, _ := m["ip"].(string); ip != "" {
				m2["lan_addrs"] = lanDisplayAddrs([]string{ip})
			}
		}
		rl := remotes[h]
		if len(rl) == 0 && isIP(dest) {
			rl = []string{dest}
		}
		m2["remote_ips"] = rl
		out = append(out, m2)
	}
	sort.Slice(out, func(i, j int) bool { return out[i]["bytes"].(int64) > out[j]["bytes"].(int64) })
	return out
}

func (e *Engine) OnlineCount() int64 {
	var n int64
	e.svc.DB.DB().QueryRow(`SELECT COUNT(*) FROM hosts WHERE last_seen > ?`, time.Now().Unix()-OnlineSeconds).Scan(&n)
	return n
}

// ---------------------------------------------------------------- 命名

func (e *Engine) LoadNamesMap() map[[2]string]string {
	out := map[[2]string]string{}
	rows, err := e.svc.DB.LoadNames()
	if err != nil {
		return out
	}
	for _, n := range rows {
		out[[2]string{n.Kind, n.Value}] = n.Name
	}
	return out
}

func resolveName(names map[[2]string]string, mac, ip string) (string, string) {
	if mac != "" {
		if n, ok := names[[2]string{"mac", mac}]; ok && n != "" {
			return n, "mac"
		}
	}
	if ip != "" {
		if n, ok := names[[2]string{"ip", ip}]; ok && n != "" {
			return n, "ip"
		}
	}
	return "", ""
}
