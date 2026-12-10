package dpi

import (
	"database/sql"
	"fmt"
	"math"
	"net/netip"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// 历史分类重算：规则 / 识别库变化后，把 host_domain_day 里的历史行按当前规则重新分类，
// 并把 traffic_day 对应 (天, 终端, 旧应用) 的上下行按字节占比搬到新应用。
// 只重算今天以前的数据；只升级不降级（force 模式除外）；纯 IP 行用 dns_cache 反查域名。

const (
	reclassFPKey = "reclass_fp"
	reclassBatch = 1000
)

var reclassMu sync.Mutex

type reclassScope struct {
	fromApp string
	hasFrom bool
	domains []string
	nets    []netip.Prefix
	force   bool
}

func (sc *reclassScope) matchDom(dom string) bool {
	if sc == nil {
		return true
	}
	if len(sc.domains) == 0 && len(sc.nets) == 0 {
		return true
	}
	for _, d := range sc.domains {
		if dom == d || strings.HasSuffix(dom, "."+d) {
			return true
		}
	}
	if len(sc.nets) > 0 {
		if a, err := netip.ParseAddr(dom); err == nil {
			for _, n := range sc.nets {
				if n.Contains(a) {
					return true
				}
			}
		}
	}
	return false
}

// sqlFilter 返回能下推到 SQL 的过滤条件；有 CIDR 规则时不加域名条件（要 OR 匹配，留给内存判断）
func (sc *reclassScope) sqlFilter() (string, []any) {
	var conds []string
	var args []any
	if sc == nil {
		return "", nil
	}
	if sc.hasFrom && sc.fromApp != "" {
		conds = append(conds, "app = ?")
		args = append(args, sc.fromApp)
	}
	if len(sc.nets) == 0 && len(sc.domains) > 0 {
		ors := make([]string, 0, len(sc.domains))
		for _, d := range sc.domains {
			ors = append(ors, "(domain = ? OR domain LIKE ?)")
			args = append(args, d, "%."+d)
		}
		conds = append(conds, "("+strings.Join(ors, " OR ")+")")
	}
	if len(conds) == 0 {
		return "", nil
	}
	return " AND " + strings.Join(conds, " AND "), args
}

func dnsDomainMap(db *sql.DB, now int64) (map[string]string, error) {
	rows, err := db.Query(`SELECT ip, name FROM dns_cache WHERE expires > ?`, now)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]string{}
	for rows.Next() {
		var ip, name string
		if err := rows.Scan(&ip, &name); err != nil {
			return nil, err
		}
		out[ip] = name
	}
	return out, rows.Err()
}

func reclassNewApp(cl *Classifier, dom, oldApp string, dns map[string]string) string {
	qname := dom
	var newApp string
	if isIP(dom) {
		qname = dns[dom]
		newApp = cl.Classify(dom, 6, 0, qname, "")
	} else {
		newApp = cl.Classify("0.0.0.0", 6, 443, dom, "")
	}
	if newApp == "" || newApp == oldApp {
		return ""
	}
	// 国内云/IDC 虽然也算笼统分类，但比「国内网络」具体
	if newApp == idcApp && oldApp == cnNetApp {
		return newApp
	}
	if cl.Vague(newApp) {
		return ""
	}
	if cl.Vague(oldApp) {
		return newApp
	}
	// 原来已是具体应用：只认域名规则的直接证据
	if qname != "" && cl.MatchDomain(qname) == newApp {
		return newApp
	}
	return ""
}

func reclassForcedApp(cl *Classifier, dom, oldApp string, dns map[string]string) string {
	var newApp string
	if isIP(dom) {
		newApp = cl.Classify(dom, 6, 0, dns[dom], "")
	} else {
		newApp = cl.Classify("0.0.0.0", 6, 443, dom, "")
	}
	if newApp != "" && newApp != oldApp {
		return newApp
	}
	return ""
}

type moveKey struct {
	ts        int64
	host, app string
}

type flowDelta struct{ up, down, flows int64 }

// Reclassify 重算 before（默认今天零点）以前的历史分类；since>0 时只算 [since, before)。
func (s *Service) Reclassify(scope *reclassScope, before, since int64) (map[string]interface{}, error) {
	reclassMu.Lock()
	defer reclassMu.Unlock()
	var lastErr error
	for i := 0; i < 3; i++ {
		res, err := s.reclassifyOnce(scope, before, since)
		if err == nil {
			return res, nil
		}
		lastErr = err
		if !reclassRetryable(err) {
			break
		}
		time.Sleep(time.Duration(2+i*2) * time.Second)
	}
	return nil, lastErr
}

func reclassRetryable(err error) bool {
	s := strings.ToLower(err.Error())
	return strings.Contains(s, "database is locked") || strings.Contains(s, "busy") ||
		strings.Contains(s, "constraint")
}

func (s *Service) reclassifyOnce(scope *reclassScope, before, since int64) (map[string]interface{}, error) {
	t0 := time.Now()
	now := time.Now().Unix()
	if before == 0 {
		before = s.TU.DayBucket(now)
	}
	db := s.DB.DB()
	dnsMap, err := dnsDomainMap(db, now)
	if err != nil {
		return nil, err
	}
	cl := s.Classifier()

	base := `SELECT ts, host, domain, app, bytes FROM host_domain_day WHERE ts < ?`
	args := []any{before}
	if since > 0 {
		base += ` AND ts >= ?`
		args = append(args, since)
	}
	if f, fa := scope.sqlFilter(); f != "" {
		base += f
		args = append(args, fa...)
	}

	tx, err := db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()

	moves := map[moveKey]map[string]int64{}
	var lastTS int64
	var lastHost, lastDom string
	hasLast := false
	scanned := 0
	for {
		q := base
		qArgs := append([]any{}, args...)
		if hasLast {
			q += ` AND (ts > ? OR (ts = ? AND host > ?) OR (ts = ? AND host = ? AND domain > ?))`
			qArgs = append(qArgs, lastTS, lastTS, lastHost, lastTS, lastHost, lastDom)
		}
		q += ` ORDER BY ts, host, domain LIMIT ?`
		qArgs = append(qArgs, reclassBatch)
		rows, err := tx.Query(q, qArgs...)
		if err != nil {
			return nil, err
		}
		type row struct {
			ts             int64
			host, dom, app string
			b              int64
		}
		var page []row
		for rows.Next() {
			var r row
			if err := rows.Scan(&r.ts, &r.host, &r.dom, &r.app, &r.b); err != nil {
				rows.Close()
				return nil, err
			}
			page = append(page, r)
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return nil, err
		}
		if len(page) == 0 {
			break
		}
		lastTS, lastHost, lastDom = page[len(page)-1].ts, page[len(page)-1].host, page[len(page)-1].dom
		hasLast = true

		type mark struct {
			ts             int64
			host, dom, app string
		}
		var marks []mark
		for _, r := range page {
			if !scope.matchDom(r.dom) {
				continue
			}
			scanned++
			if r.b <= 0 {
				continue
			}
			var newApp string
			if scope != nil && scope.force {
				newApp = reclassForcedApp(cl, r.dom, r.app, dnsMap)
			} else {
				newApp = reclassNewApp(cl, r.dom, r.app, dnsMap)
			}
			if newApp == "" {
				continue
			}
			k := moveKey{r.ts, r.host, r.app}
			m := moves[k]
			if m == nil {
				m = map[string]int64{}
				moves[k] = m
			}
			m[newApp] += r.b
			marks = append(marks, mark{r.ts, r.host, r.dom, newApp})
		}
		for _, mk := range marks {
			if _, err := tx.Exec(`UPDATE host_domain_day SET app = ? WHERE ts = ? AND host = ? AND domain = ?`,
				mk.app, mk.ts, mk.host, mk.dom); err != nil {
				return nil, err
			}
		}
	}

	srcs := map[moveKey]flowDelta{}
	dsts := map[moveKey]flowDelta{}
	keys := make([]moveKey, 0, len(moves))
	for k := range moves {
		keys = append(keys, k)
	}
	sort.Slice(keys, func(i, j int) bool {
		if keys[i].ts != keys[j].ts {
			return keys[i].ts < keys[j].ts
		}
		if keys[i].host != keys[j].host {
			return keys[i].host < keys[j].host
		}
		return keys[i].app < keys[j].app
	})
	for _, k := range keys {
		var up, down, flows int64
		err := tx.QueryRow(`SELECT up, down, flows FROM traffic_day WHERE ts = ? AND host = ? AND app = ?`,
			k.ts, k.host, k.app).Scan(&up, &down, &flows)
		if err == sql.ErrNoRows {
			continue
		}
		if err != nil {
			return nil, err
		}
		totalOld := up + down
		if totalOld <= 0 {
			continue
		}
		ratioUp := float64(up) / float64(totalOld)
		flowsPerByte := float64(flows) / float64(totalOld)
		remain := totalOld
		upLeft, downLeft, flowsLeft := up, down, flows
		tgts := make([]string, 0, len(moves[k]))
		for t := range moves[k] {
			tgts = append(tgts, t)
		}
		sort.Strings(tgts)
		for _, newApp := range tgts {
			mv := moves[k][newApp]
			if mv > remain {
				mv = remain
			}
			if mv <= 0 {
				break
			}
			remain -= mv
			mvUp := int64(math.Round(float64(mv) * ratioUp))
			if mvUp > upLeft {
				mvUp = upLeft
			}
			mvDown := mv - mvUp
			if mvDown > downLeft {
				mvDown = downLeft
			}
			mvFlows := int64(math.Round(float64(mv) * flowsPerByte))
			if mvFlows > flowsLeft {
				mvFlows = flowsLeft
			}
			upLeft -= mvUp
			downLeft -= mvDown
			flowsLeft -= mvFlows
			d := dsts[moveKey{k.ts, k.host, newApp}]
			d.up += mvUp
			d.down += mvDown
			d.flows += mvFlows
			dsts[moveKey{k.ts, k.host, newApp}] = d
			s := srcs[k]
			s.up += mvUp
			s.down += mvDown
			s.flows += mvFlows
			srcs[k] = s
		}
	}
	applyDelta := func(k moveKey, d flowDelta) error {
		_, err := tx.Exec(`INSERT INTO traffic_day(ts, host, app, up, down, flows) VALUES(?,?,?,?,?,?)
			ON CONFLICT(ts, host, app) DO UPDATE SET up = up + excluded.up, down = down + excluded.down,
			flows = flows + excluded.flows`, k.ts, k.host, k.app, d.up, d.down, d.flows)
		return err
	}
	for k, d := range srcs {
		if err := applyDelta(k, flowDelta{-d.up, -d.down, -d.flows}); err != nil {
			return nil, err
		}
	}
	for k, d := range dsts {
		if err := applyDelta(k, d); err != nil {
			return nil, err
		}
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}

	var bytesMoved, flowsMoved int64
	for _, d := range dsts {
		bytesMoved += d.up + d.down
		flowsMoved += d.flows
	}
	secs := math.Round(time.Since(t0).Seconds()*10) / 10
	return map[string]interface{}{
		"scanned": scanned, "rows_moved": len(dsts),
		"bytes_moved": bytesMoved, "flows_moved": flowsMoved, "seconds": secs,
	}, nil
}

// ---------- 规则 / 识别库变化后的定向重算 ----------

type ruleItem struct {
	kind, pattern string
	fromApp       *string
}

func (s *Service) ReclassifyRules(items []ruleItem) map[string]interface{} {
	type group struct {
		from    string
		hasFrom bool
		domains []string
		nets    []netip.Prefix
	}
	gmap := map[string]*group{}
	var order []string
	for _, it := range items {
		if it.kind == "port" {
			continue
		}
		old := ""
		has := it.fromApp != nil
		if has {
			old = *it.fromApp
		}
		key := "~" + old
		g := gmap[key]
		if g == nil {
			g = &group{from: old, hasFrom: has}
			gmap[key] = g
			order = append(order, key)
		}
		switch it.kind {
		case "domain":
			g.domains = append(g.domains, strings.Trim(strings.ToLower(it.pattern), "."))
		case "cidr":
			if p, err := netip.ParsePrefix(it.pattern); err == nil {
				g.nets = append(g.nets, p.Masked())
			}
		}
	}
	total := map[string]interface{}{"bytes_moved": int64(0), "rows_moved": 0, "scanned": 0, "flows_moved": int64(0), "seconds": 0.0}
	for _, key := range order {
		g := gmap[key]
		sc := &reclassScope{fromApp: g.from, hasFrom: g.hasFrom, domains: g.domains, nets: g.nets, force: g.hasFrom}
		res, err := s.Reclassify(sc, 0, 0)
		if err != nil {
			continue
		}
		if v, ok := res["bytes_moved"].(int64); ok {
			total["bytes_moved"] = total["bytes_moved"].(int64) + v
		}
		if v, ok := res["flows_moved"].(int64); ok {
			total["flows_moved"] = total["flows_moved"].(int64) + v
		}
		if v, ok := res["rows_moved"].(int); ok {
			total["rows_moved"] = total["rows_moved"].(int) + v
		}
		if v, ok := res["scanned"].(int); ok {
			total["scanned"] = total["scanned"].(int) + v
		}
		if v, ok := res["seconds"].(float64); ok {
			total["seconds"] = total["seconds"].(float64) + v
		}
	}
	return total
}

// ReclassifyRule 新增 / 修改 / 删除一条规则后只重算它涉及的历史行；端口规则直接跳过。
func (s *Service) ReclassifyRule(kind, pattern string, fromApp *string) {
	if kind == "port" {
		return
	}
	s.ReclassifyRules([]ruleItem{{kind: kind, pattern: pattern, fromApp: fromApp}})
}

// ---------- 自动重算 ----------

func (s *Service) libFingerprint() string {
	return fmt.Sprintf("asn%d|apps%d", s.Asn.Rows, len(s.Classifier().Apps()))
}

func (s *Service) reclassFingerprint() string {
	return fmt.Sprintf("day%d|%s", s.TU.DayBucket(time.Now().Unix()), s.libFingerprint())
}

// AutoReclassify 识别库更新或过了零点后自动重算；指纹没变就什么都不做。
func (s *Service) AutoReclassify() {
	fp := s.reclassFingerprint()
	old, ok := s.DB.GetSetting(reclassFPKey)
	if ok && old == fp {
		return
	}
	var since int64
	if strings.HasPrefix(old, "day") {
		if i := strings.IndexByte(old, '|'); i > 3 {
			if d, err := strconv.ParseInt(old[3:i], 10, 64); err == nil && old[i+1:] == s.libFingerprint() {
				since = d
			}
		}
	}
	if _, err := s.Reclassify(nil, 0, since); err != nil {
		return
	}
	_ = s.DB.PutSetting(reclassFPKey, fp)
}
