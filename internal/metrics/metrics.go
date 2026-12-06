// Package metrics 提供基于 SQLite 的历史采样存储。
// 单写协程 + 10 秒聚合 + WAL：采样写入不阻塞 HTTP，读查询直接从数据库聚合。
package metrics

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	_ "modernc.org/sqlite"

	"github.com/backspacem/ros-center-go/internal/datapath"
)

const (
	Step10   = 10
	StepHour = 3600
	fastKeep = 7 * 24 * time.Hour
)

type event struct {
	kind                   byte // 't' traffic, 'r' resource
	dev, iface             string
	ts                     int64
	rxB, txB, rxBps, txBps float64
	cpu, free, total       float64
}

type bucket struct {
	rxB, txB, rxBps, txBps float64
	n                      float64
}

type resBucket struct {
	cpu, free, total float64
	n                float64
}

type row struct {
	dev, iface             string
	ts                     int64
	rxB, txB, rxBps, txBps float64
}

type rrow struct {
	dev              string
	ts               int64
	cpu, free, total float64
}

// Store 是历史采样库。所有方法并发安全。
type Store struct {
	db        *sql.DB
	path      string
	ch        chan event
	stop      chan struct{}
	done      chan struct{}
	policy    atomic.Value // string：全局唯一保留档位（day/week/month/year），对所有设备生效
	agg       map[string]*bucket
	resAgg    map[string]*resBucket
	lastPrune time.Time
}

func Open(dir string) (*Store, error) {
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, err
	}
	path := filepath.Join(dir, "metrics.db")
	dsn := fmt.Sprintf("file:%s?_pragma=journal_mode(WAL)&_pragma=busy_timeout(5000)&_pragma=synchronous(NORMAL)", path)
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(4)
	if err := db.Ping(); err != nil {
		db.Close()
		return nil, err
	}
	s := &Store{
		db: db, path: path, ch: make(chan event, 4096),
		stop: make(chan struct{}), done: make(chan struct{}),
		agg: map[string]*bucket{}, resAgg: map[string]*resBucket{},
	}
	s.policy.Store("month")
	if err := s.migrate(); err != nil {
		db.Close()
		return nil, err
	}
	go s.loop()
	return s, nil
}

func (s *Store) Path() string { return s.path }

// NormalizePolicy 把保留档位归一化为 day/week/month/year/twoyear/forever。
// twoyear=本年+去年；forever=不清理（仅小时桶，10 秒桶仍固定短期保留）。
func NormalizePolicy(v string) string {
	switch strings.ToLower(strings.TrimSpace(v)) {
	case "day", "week", "month", "year", "twoyear", "forever":
		return strings.ToLower(strings.TrimSpace(v))
	default:
		return "month"
	}
}

// PolicyFromDays 兼容旧的天数配置，映射成最接近的档位。
func PolicyFromDays(days int) string {
	switch {
	case days <= 1:
		return "day"
	case days <= 7:
		return "week"
	case days <= 31:
		return "month"
	case days <= 366:
		return "year"
	case days <= 731:
		return "twoyear"
	default:
		return "forever"
	}
}

// PolicyCutoff 返回保留起点（本地时区）。
// day=今日00:00、week=本周一00:00、month=本月1号00:00、year=本年1月1号00:00、
// twoyear=去年1月1号00:00（本年+去年）、forever=永不清理（返回极小时间）。
// 跨周期后旧数据在下次清理时删除；统计页各档位只看当前周期。
func PolicyCutoff(policy string, now time.Time) time.Time {
	loc := now.Location()
	y, m, d := now.Date()
	midnight := time.Date(y, m, d, 0, 0, 0, 0, loc)
	switch NormalizePolicy(policy) {
	case "day":
		return midnight
	case "week":
		wd := (int(now.Weekday()) + 6) % 7 // 周一为 0
		return midnight.AddDate(0, 0, -wd)
	case "year":
		return time.Date(y, time.January, 1, 0, 0, 0, 0, loc)
	case "twoyear":
		return time.Date(y-1, time.January, 1, 0, 0, 0, 0, loc)
	case "forever":
		return time.Unix(0, 0).In(loc)
	default:
		return time.Date(y, m, 1, 0, 0, 0, 0, loc)
	}
}

// SetPolicy 设置全局唯一的保留档位，对所有设备生效。
func (s *Store) SetPolicy(policy string) {
	p := NormalizePolicy(policy)
	if p == "" {
		p = "month"
	}
	s.policy.Store(p)
}

// Policy 返回当前全局保留档位。
func (s *Store) Policy() string {
	if v := s.policy.Load(); v != nil {
		if p, ok := v.(string); ok && p != "" {
			return p
		}
	}
	return "month"
}

func (s *Store) migrate() error {
	stmts := []string{
		`CREATE TABLE IF NOT EXISTS traffic (
			device TEXT NOT NULL, iface TEXT NOT NULL, step INTEGER NOT NULL, ts INTEGER NOT NULL,
			rx_bytes REAL NOT NULL DEFAULT 0, tx_bytes REAL NOT NULL DEFAULT 0,
			rx_bps REAL NOT NULL DEFAULT 0, tx_bps REAL NOT NULL DEFAULT 0,
			PRIMARY KEY(device, iface, step, ts)) WITHOUT ROWID`,
		`CREATE INDEX IF NOT EXISTS idx_traffic ON traffic(device, step, ts)`,
		`CREATE TABLE IF NOT EXISTS resource (
			device TEXT NOT NULL, ts INTEGER NOT NULL,
			cpu REAL NOT NULL DEFAULT 0, free REAL NOT NULL DEFAULT 0, total REAL NOT NULL DEFAULT 0,
			PRIMARY KEY(device, ts)) WITHOUT ROWID`,
		`CREATE INDEX IF NOT EXISTS idx_resource ON resource(device, ts)`,
		`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
		`CREATE TABLE IF NOT EXISTS usage_selection (
			device TEXT PRIMARY KEY, interfaces TEXT NOT NULL DEFAULT '[]',
			updated_at INTEGER NOT NULL DEFAULT 0)`,
	}
	for _, stmt := range stmts {
		if _, err := s.db.Exec(stmt); err != nil {
			return fmt.Errorf("schema: %w", err)
		}
	}
	/* 一次性回填：旧版小时桶 bps 写死 0，用 10 秒桶的最大瞬时值补齐，
	   使峰值速率在升级后即可正确显示（10 秒桶仅保留 7 天，更早历史无法恢复）。 */
	var filled string
	_ = s.db.QueryRow(`SELECT value FROM meta WHERE key='hour_bps_backfilled'`).Scan(&filled)
	if filled != "1" {
		s.backfillHourBps()
		_, _ = s.db.Exec(`INSERT INTO meta(key,value) VALUES('hour_bps_backfilled','1')
			ON CONFLICT(key) DO UPDATE SET value=excluded.value`)
	}
	return nil
}

// backfillHourBps 把 10 秒桶里每小时的最大瞬时 bps 回填到旧版为 0 的小时桶。
func (s *Store) backfillHourBps() {
	rows, err := s.db.Query(`SELECT device, iface, ts, MAX(rx_bps), MAX(tx_bps) FROM traffic
		WHERE step=? AND (rx_bps>0 OR tx_bps>0) GROUP BY device, iface, ts/3600`, Step10)
	if err != nil {
		return
	}
	type peak struct{ rx, tx float64 }
	m := map[string]peak{}
	for rows.Next() {
		var dev, iface string
		var ts int64
		var rx, tx float64
		if rows.Scan(&dev, &iface, &ts, &rx, &tx) != nil {
			continue
		}
		hour := ts - ts%StepHour
		key := dev + "|" + iface + "|" + strconv.FormatInt(hour, 10)
		if p, ok := m[key]; !ok || rx+tx > p.rx+p.tx {
			m[key] = peak{rx, tx}
		}
	}
	rows.Close()
	tx, err := s.db.Begin()
	if err != nil {
		return
	}
	defer tx.Rollback()
	st, err := tx.Prepare(`UPDATE traffic SET rx_bps=?, tx_bps=?
		WHERE device=? AND iface=? AND step=? AND ts=? AND rx_bps=0 AND tx_bps=0`)
	if err != nil {
		return
	}
	for key, p := range m {
		parts := strings.Split(key, "|")
		if len(parts) != 3 {
			continue
		}
		hour, _ := strconv.ParseInt(parts[2], 10, 64)
		_, _ = st.Exec(p.rx, p.tx, parts[0], parts[1], StepHour, hour)
	}
	st.Close()
	_ = tx.Commit()
}

// RecordTraffic 记录一次接口计数器增量与实时速率（bps）。不阻塞调用方。
func (s *Store) RecordTraffic(dev, iface string, ts time.Time, rxBytes, txBytes, rxBps, txBps float64) {
	if dev == "" || iface == "" {
		return
	}
	select {
	case s.ch <- event{kind: 't', dev: dev, iface: iface, ts: ts.Unix(), rxB: rxBytes, txB: txBytes, rxBps: rxBps, txBps: txBps}:
	default:
	}
}

// RecordResource 记录一次资源采样。
func (s *Store) RecordResource(dev string, ts time.Time, cpu, free, total float64) {
	if dev == "" {
		return
	}
	select {
	case s.ch <- event{kind: 'r', dev: dev, ts: ts.Unix(), cpu: cpu, free: free, total: total}:
	default:
	}
}

func (s *Store) loop() {
	defer close(s.done)
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	for {
		select {
		case <-s.stop:
			s.drain()
			s.flush(time.Now(), true)
			return
		case ev := <-s.ch:
			s.add(ev)
		case now := <-tick.C:
			s.drain()
			s.flush(now, false)
		}
	}
}

func (s *Store) drain() {
	for {
		select {
		case ev := <-s.ch:
			s.add(ev)
		default:
			return
		}
	}
}

func (s *Store) add(ev event) {
	bts := ev.ts - ev.ts%Step10
	if ev.kind == 't' {
		key := ev.dev + "|" + ev.iface + "|" + strconv.FormatInt(bts, 10)
		b := s.agg[key]
		if b == nil {
			b = &bucket{}
			s.agg[key] = b
		}
		b.rxB += ev.rxB
		b.txB += ev.txB
		/* bps 存该 10 秒桶内的最大瞬时值（峰值语义），字节仍累加（均速语义）。 */
		if ev.rxBps > b.rxBps {
			b.rxBps = ev.rxBps
		}
		if ev.txBps > b.txBps {
			b.txBps = ev.txBps
		}
		b.n++
		return
	}
	rkey := ev.dev + "|" + strconv.FormatInt(bts, 10)
	r := s.resAgg[rkey]
	if r == nil {
		r = &resBucket{}
		s.resAgg[rkey] = r
	}
	r.cpu += ev.cpu
	r.free += ev.free
	r.total += ev.total
	r.n++
}

// flush 把已闭合的 10 秒桶写入数据库，并同步累计到小时桶。
func (s *Store) flush(now time.Time, all bool) {
	cut := now.Unix() - now.Unix()%Step10
	if all {
		cut = math.MaxInt64
	}
	rows := []row{}
	for k, b := range s.agg {
		parts := strings.Split(k, "|")
		if len(parts) != 3 {
			delete(s.agg, k)
			continue
		}
		ts, err := strconv.ParseInt(parts[2], 10, 64)
		if err != nil {
			delete(s.agg, k)
			continue
		}
		if !all && ts >= cut {
			continue
		}
		if b.n > 0 {
			rows = append(rows, row{parts[0], parts[1], ts, b.rxB, b.txB, b.rxBps, b.txBps})
		}
		delete(s.agg, k)
	}
	rrows := []rrow{}
	for k, r := range s.resAgg {
		parts := strings.Split(k, "|")
		if len(parts) != 2 {
			delete(s.resAgg, k)
			continue
		}
		ts, err := strconv.ParseInt(parts[1], 10, 64)
		if err != nil {
			delete(s.resAgg, k)
			continue
		}
		if !all && ts >= cut {
			continue
		}
		if r.n > 0 {
			rrows = append(rrows, rrow{parts[0], ts, r.cpu / r.n, r.free / r.n, r.total / r.n})
		}
		delete(s.resAgg, k)
	}
	if len(rows) == 0 && len(rrows) == 0 {
		if now.Sub(s.lastPrune) > 10*time.Minute {
			s.prune(now)
			s.lastPrune = now
		}
		return
	}
	tx, err := s.db.Begin()
	if err != nil {
		return
	}
	defer tx.Rollback()
	tStmt, err := tx.Prepare(`INSERT INTO traffic(device,iface,step,ts,rx_bytes,tx_bytes,rx_bps,tx_bps)
		VALUES(?,?,?,?,?,?,?,?)
		ON CONFLICT(device,iface,step,ts) DO UPDATE SET
		rx_bytes=rx_bytes+excluded.rx_bytes, tx_bytes=tx_bytes+excluded.tx_bytes,
		rx_bps=excluded.rx_bps, tx_bps=excluded.tx_bps`)
	if err != nil {
		return
	}
	/* 小时桶同时保存该小时内的最大瞬时 bps，供天/周/月/年档计算真实峰值速率。 */
	hStmt, err := tx.Prepare(`INSERT INTO traffic(device,iface,step,ts,rx_bytes,tx_bytes,rx_bps,tx_bps)
		VALUES(?,?,?,?,?,?,?,?)
		ON CONFLICT(device,iface,step,ts) DO UPDATE SET
		rx_bytes=rx_bytes+excluded.rx_bytes, tx_bytes=tx_bytes+excluded.tx_bytes,
		rx_bps=MAX(rx_bps,excluded.rx_bps), tx_bps=MAX(tx_bps,excluded.tx_bps)`)
	if err != nil {
		tStmt.Close()
		return
	}
	for _, r := range rows {
		tStmt.Exec(r.dev, r.iface, Step10, r.ts, r.rxB, r.txB, r.rxBps, r.txBps)
		hour := r.ts - r.ts%StepHour
		hStmt.Exec(r.dev, r.iface, StepHour, hour, r.rxB, r.txB, r.rxBps, r.txBps)
	}
	tStmt.Close()
	hStmt.Close()
	if len(rrows) > 0 {
		st, err := tx.Prepare(`INSERT INTO resource(device,ts,cpu,free,total) VALUES(?,?,?,?,?)
			ON CONFLICT(device,ts) DO UPDATE SET cpu=excluded.cpu, free=excluded.free, total=excluded.total`)
		if err == nil {
			for _, r := range rrows {
				st.Exec(r.dev, r.ts, r.cpu, r.free, r.total)
			}
			st.Close()
		}
	}
	if tx.Commit() != nil {
		return
	}
	if now.Sub(s.lastPrune) > 10*time.Minute {
		s.prune(now)
		s.lastPrune = now
	}
}

func (s *Store) prune(now time.Time) {
	fastCut := now.Add(-fastKeep).Unix()
	s.db.Exec(`DELETE FROM traffic WHERE step=? AND ts<?`, Step10, fastCut)
	s.db.Exec(`DELETE FROM resource WHERE ts<?`, fastCut)
	/* 小时桶按全局唯一策略的自然周期起点清理，对所有设备一视同仁。 */
	cut := PolicyCutoff(s.Policy(), now).Unix()
	s.db.Exec(`DELETE FROM traffic WHERE step=? AND ts<?`, StepHour, cut)
}

// DeleteDeviceData 删除指定设备的全部采样数据（10 秒桶、小时桶与资源采样）。
func (s *Store) DeleteDeviceData(dev string) (int64, error) {
	if strings.TrimSpace(dev) == "" {
		return 0, fmt.Errorf("device id required")
	}
	var total int64
	tx, err := s.db.Begin()
	if err != nil {
		return 0, err
	}
	defer tx.Rollback()
	for _, table := range []string{"traffic", "resource"} {
		res, err := tx.Exec(`DELETE FROM `+table+` WHERE device=?`, dev)
		if err != nil {
			return 0, err
		}
		n, _ := res.RowsAffected()
		total += n
	}
	if err := tx.Commit(); err != nil {
		return 0, err
	}
	return total, nil
}

// RenameDevice 把历史采样数据里的设备标识从 old 改为 new（设备改名时用），
// 保持趋势/用量数据连续，避免改名后统计归零。usage_selection 主键冲突时丢弃旧的。
func (s *Store) RenameDevice(old, new string) (int64, error) {
	if old == "" || new == "" || old == new {
		return 0, nil
	}
	var total int64
	for _, table := range []string{"traffic", "resource", "usage_selection"} {
		res, err := s.db.Exec(`UPDATE OR IGNORE `+table+` SET device=? WHERE device=?`, new, old)
		if err != nil {
			continue
		}
		if n, e := res.RowsAffected(); e == nil {
			total += n
		}
	}
	return total, nil
}

func (s *Store) Close() error {
	select {
	case <-s.stop:
	default:
		close(s.stop)
	}
	<-s.done
	return s.db.Close()
}

// ---- 查询 ----

type TrafficRow struct {
	Ts    int64
	Iface string
	RxBps float64
	TxBps float64
}

// History 返回指定时间窗口内的历史速率点。
func (s *Store) History(dev string, from, to int64, step int) ([]TrafficRow, error) {
	rows, err := s.db.Query(`SELECT ts, iface, rx_bps, tx_bps FROM traffic
		WHERE device=? AND step=? AND ts>=? AND ts<=? ORDER BY ts`, dev, step, from, to)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []TrafficRow
	for rows.Next() {
		var r TrafficRow
		if err := rows.Scan(&r.Ts, &r.Iface, &r.RxBps, &r.TxBps); err == nil {
			out = append(out, r)
		}
	}
	return out, rows.Err()
}

type ResourceRow struct {
	Ts               int64
	Cpu, Free, Total float64
}

func (s *Store) ResourceHistory(dev string, from, to int64) ([]ResourceRow, error) {
	rows, err := s.db.Query(`SELECT ts,cpu,free,total FROM resource WHERE device=? AND ts>=? AND ts<=? ORDER BY ts`, dev, from, to)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []ResourceRow
	for rows.Next() {
		var r ResourceRow
		if err := rows.Scan(&r.Ts, &r.Cpu, &r.Free, &r.Total); err == nil {
			out = append(out, r)
		}
	}
	return out, rows.Err()
}

func ifaceFilter(ifaces []string) (string, []any) {
	if len(ifaces) == 0 {
		return "", nil
	}
	ph := make([]string, len(ifaces))
	args := make([]any, len(ifaces))
	for i, v := range ifaces {
		ph[i] = "?"
		args[i] = v
	}
	return " AND iface IN (" + strings.Join(ph, ",") + ")", args
}

// UsageTotals 统计时间窗口内的累计字节数。
func (s *Store) UsageTotals(dev string, from, to int64, ifaces []string) (rx, tx float64) {
	cond, args := ifaceFilter(ifaces)
	q := `SELECT COALESCE(SUM(rx_bytes),0),COALESCE(SUM(tx_bytes),0) FROM traffic
		WHERE device=? AND step=? AND ts>=? AND ts<=?` + cond
	all := append([]any{dev, StepHour, from, to}, args...)
	s.db.QueryRow(q, all...).Scan(&rx, &tx)
	return
}

type UsagePoint struct {
	Ts    int64
	Label string
	Rx    float64
	Tx    float64
}

// UsageSeries 按小时或按天返回累计曲线。
func (s *Store) UsageSeries(dev string, from, to int64, ifaces []string, byDay bool, loc *time.Location) []UsagePoint {
	cond, args := ifaceFilter(ifaces)
	q := `SELECT ts, COALESCE(SUM(rx_bytes),0), COALESCE(SUM(tx_bytes),0) FROM traffic
		WHERE device=? AND step=? AND ts>=? AND ts<=?` + cond + ` GROUP BY ts ORDER BY ts`
	all := append([]any{dev, StepHour, from, to}, args...)
	rows, err := s.db.Query(q, all...)
	if err != nil {
		return nil
	}
	defer rows.Close()
	agg := map[int64]*UsagePoint{}
	order := []int64{}
	for rows.Next() {
		var ts int64
		var rx, tx float64
		if rows.Scan(&ts, &rx, &tx) != nil {
			continue
		}
		key := ts
		if byDay {
			t := time.Unix(ts, 0).In(loc)
			key = time.Date(t.Year(), t.Month(), t.Day(), 0, 0, 0, 0, loc).Unix()
		}
		p := agg[key]
		if p == nil {
			p = &UsagePoint{Ts: key}
			agg[key] = p
			order = append(order, key)
		}
		p.Rx += rx
		p.Tx += tx
	}
	out := make([]UsagePoint, 0, len(order))
	for _, k := range order {
		p := agg[k]
		t := time.Unix(k, 0).In(loc)
		if byDay {
			p.Label = t.Format("01-02")
		} else {
			p.Label = t.Format("15") + ":00"
		}
		out = append(out, *p)
	}
	return out
}

type DetailRow struct {
	Ts     int64
	Iface  string
	Rx, Tx float64
}

// UsageBreakdown 返回按小时/天 × 接口聚合的累计用量，用于用量明细表。
func (s *Store) UsageBreakdown(dev string, from, to int64, ifaces []string, byDay bool, loc *time.Location) []DetailRow {
	cond, args := ifaceFilter(ifaces)
	q := `SELECT ts, iface, COALESCE(SUM(rx_bytes),0), COALESCE(SUM(tx_bytes),0) FROM traffic
		WHERE device=? AND step=? AND ts>=? AND ts<=?` + cond + ` GROUP BY ts, iface ORDER BY ts`
	all := append([]any{dev, StepHour, from, to}, args...)
	rows, err := s.db.Query(q, all...)
	if err != nil {
		return nil
	}
	defer rows.Close()
	agg := map[string]*DetailRow{}
	order := []string{}
	for rows.Next() {
		var ts int64
		var iface string
		var rx, tx float64
		if rows.Scan(&ts, &iface, &rx, &tx) != nil {
			continue
		}
		keyTs := ts
		if byDay {
			t := time.Unix(ts, 0).In(loc)
			keyTs = time.Date(t.Year(), t.Month(), t.Day(), 0, 0, 0, 0, loc).Unix()
		}
		key := fmt.Sprintf("%d|%s", keyTs, iface)
		r := agg[key]
		if r == nil {
			r = &DetailRow{Ts: keyTs, Iface: iface}
			agg[key] = r
			order = append(order, key)
		}
		r.Rx += rx
		r.Tx += tx
	}
	out := make([]DetailRow, 0, len(order))
	for _, k := range order {
		out = append(out, *agg[k])
	}
	return out
}

// UsageSelection 返回某设备保存的用量接口选择（无记录时为 nil）。
func (s *Store) UsageSelection(dev string) []string {
	var raw string
	if err := s.db.QueryRow(`SELECT interfaces FROM usage_selection WHERE device=?`, dev).Scan(&raw); err != nil {
		return nil
	}
	var out []string
	if json.Unmarshal([]byte(raw), &out) != nil {
		return nil
	}
	return out
}

// SetUsageSelection 覆盖保存某设备的用量接口选择。
func (s *Store) SetUsageSelection(dev string, ifaces []string) error {
	if ifaces == nil {
		ifaces = []string{}
	}
	b, err := json.Marshal(ifaces)
	if err != nil {
		return err
	}
	_, err = s.db.Exec(`INSERT INTO usage_selection(device,interfaces,updated_at) VALUES(?,?,?)
		ON CONFLICT(device) DO UPDATE SET interfaces=excluded.interfaces, updated_at=excluded.updated_at`,
		dev, string(b), time.Now().UnixMilli())
	return err
}

// Stats 返回单设备的历史行数与体积估算。
func (s *Store) Stats(dev string) (rows int64, bytes int64) {
	s.db.QueryRow(`SELECT COUNT(*) FROM traffic WHERE device=?`, dev).Scan(&rows)
	bytes = rows * 64
	return
}

// matchIface 与 API 层的 stringInPatterns 语义一致：精确名 / 前缀* / 定长?。
func matchIface(iface string, patterns []string) bool {
	if len(patterns) == 0 {
		return true
	}
	for _, p := range patterns {
		if p == iface {
			return true
		}
		if strings.HasSuffix(p, "*") && strings.HasPrefix(iface, strings.TrimSuffix(p, "*")) {
			return true
		}
		if strings.HasSuffix(p, "?") && len(iface) == len(p) {
			ok := true
			for i := 0; i < len(p)-1; i++ {
				if p[i] != iface[i] {
					ok = false
					break
				}
			}
			if ok {
				return true
			}
		}
	}
	return false
}

// PeakRate 返回 [from,to] 内真实的瞬时总速率峰值（bps）及发生时刻（秒）。
// 10 秒桶保留近 7 天的高精度瞬时值，小时桶保留每小时最大瞬时值以覆盖长周期；
// 同一时刻按所选接口累加，再取所有时刻中的最大值。
func (s *Store) PeakRate(dev string, from, to int64, patterns []string) (rx, tx float64, at int64) {
	best := -1.0
	for _, step := range []int{Step10, StepHour} {
		rows, err := s.db.Query(`SELECT ts, iface, rx_bps, tx_bps FROM traffic
			WHERE device=? AND step=? AND ts>=? AND ts<=?`, dev, step, from, to)
		if err != nil {
			continue
		}
		byTS := map[int64][2]float64{}
		for rows.Next() {
			var ts int64
			var iface string
			var r, t float64
			if rows.Scan(&ts, &iface, &r, &t) != nil || !matchIface(iface, patterns) {
				continue
			}
			v := byTS[ts]
			v[0] += r
			v[1] += t
			byTS[ts] = v
		}
		rows.Close()
		for ts, v := range byTS {
			if v[0]+v[1] > best {
				best = v[0] + v[1]
				rx, tx, at = v[0], v[1], ts
			}
		}
	}
	if best < 0 {
		return 0, 0, 0
	}
	return
}

// PeakRates 一次扫描采样库，返回多个时间窗口各自的真实瞬时峰值。
// froms: 窗口 key → 起始 unix 秒；所有窗口共用 to。返回 [rx, tx, ts]。
// 相比循环调用 PeakRate，这里只查询一次小时桶，避免年/全量档反复全表扫描。
// 注意 max 必须独立于 at：at 存的是发生时刻（unix 秒，约 1.8e9），
// 若拿它当"当前最大值"比较，任何 bps（几十 M）都小于它，峰值会停在第一条数据上不再替换。
func (s *Store) PeakRates(dev string, froms map[string]int64, to int64, patterns []string) map[string][3]float64 {
	type acc struct{ rx, tx, at, max float64 }
	best := make(map[string]acc, len(froms))
	for key := range froms {
		best[key] = acc{max: -1}
	}
	/* 小时桶已存该小时的最大瞬时 bps（与累计字节同源、遵循保留策略），
	   只查小时桶即可：扫描量约为 10 秒桶的 1/360，也避免"选天策略却显示上周峰值"。 */
	rows, err := s.db.Query(`SELECT ts, iface, rx_bps, tx_bps FROM traffic
		WHERE device=? AND step=? AND ts<=?`, dev, StepHour, to)
	if err == nil {
		byTS := map[int64][2]float64{}
		for rows.Next() {
			var ts int64
			var iface string
			var r, t float64
			if rows.Scan(&ts, &iface, &r, &t) != nil || !matchIface(iface, patterns) {
				continue
			}
			v := byTS[ts]
			v[0] += r
			v[1] += t
			byTS[ts] = v
		}
		rows.Close()
		for ts, v := range byTS {
			for key, from := range froms {
				if ts >= from && v[0]+v[1] > best[key].max {
					best[key] = acc{v[0], v[1], float64(ts), v[0] + v[1]}
				}
			}
		}
	}
	out := make(map[string][3]float64, len(froms))
	for key, v := range best {
		if v.max < 0 {
			out[key] = [3]float64{}
		} else {
			out[key] = [3]float64{v.rx, v.tx, v.at}
		}
	}
	return out
}

// ImportUsage 把旧 usage.json 的小时累计导入小时桶（每设备仅一次）。
func (s *Store) ImportUsage(dev string, hours map[string]map[string]map[string]float64) int {
	if len(hours) == 0 {
		return 0
	}
	var done string
	s.db.QueryRow(`SELECT value FROM meta WHERE key=?`, "usage_imported:"+dev).Scan(&done)
	if done == "1" {
		return 0
	}
	tx, err := s.db.Begin()
	if err != nil {
		return 0
	}
	defer tx.Rollback()
	st, err := tx.Prepare(`INSERT INTO traffic(device,iface,step,ts,rx_bytes,tx_bytes,rx_bps,tx_bps)
		VALUES(?,?,?,?,?,?,0,0)
		ON CONFLICT(device,iface,step,ts) DO UPDATE SET
		rx_bytes=excluded.rx_bytes, tx_bytes=excluded.tx_bytes`)
	if err != nil {
		return 0
	}
	n := 0
	for hourKey, ifaces := range hours {
		t, err := time.ParseInLocation("2006-01-02 15", hourKey, time.Local)
		if err != nil {
			continue
		}
		for iface, v := range ifaces {
			rx, txv := v["rx"], v["tx"]
			if rx <= 0 && txv <= 0 {
				continue
			}
			if _, err := st.Exec(dev, iface, StepHour, t.Unix(), rx, txv); err == nil {
				n++
			}
		}
	}
	st.Close()
	tx.Exec(`INSERT OR REPLACE INTO meta(key,value) VALUES(?, '1')`, "usage_imported:"+dev)
	if tx.Commit() != nil {
		return 0
	}
	return n
}

// LegacyUsageSelections 读取旧 usage.json 中每台设备保存的接口选择。
func LegacyUsageSelections(dataDir string) map[string][]string {
	b, err := datapath.Read(dataDir, "usage.json")
	if err != nil {
		return nil
	}
	var raw map[string]struct {
		Interfaces []string `json:"interfaces"`
	}
	if json.Unmarshal(b, &raw) != nil {
		return nil
	}
	out := map[string][]string{}
	for dev, v := range raw {
		if len(v.Interfaces) > 0 {
			out[dev] = v.Interfaces
		}
	}
	return out
}

// ImportLegacyUsageSelections 把旧 usage.json 的接口选择迁入 usage_selection（已有选择则跳过）。
func (s *Store) ImportLegacyUsageSelections(dataDir string) int {
	n := 0
	for dev, names := range LegacyUsageSelections(dataDir) {
		if len(names) == 0 || len(s.UsageSelection(dev)) > 0 {
			continue
		}
		if s.SetUsageSelection(dev, names) == nil {
			n++
		}
	}
	return n
}

// LegacyUsageHours 读取 data/usage.json 并返回每台设备的 hours 映射。
func LegacyUsageHours(dataDir string) map[string]map[string]map[string]map[string]float64 {
	b, err := datapath.Read(dataDir, "usage.json")
	if err != nil {
		return nil
	}
	var raw map[string]struct {
		Hours map[string]map[string]map[string]float64 `json:"hours"`
	}
	if json.Unmarshal(b, &raw) != nil {
		return nil
	}
	out := map[string]map[string]map[string]map[string]float64{}
	for dev, v := range raw {
		if len(v.Hours) > 0 {
			out[dev] = v.Hours
		}
	}
	return out
}
