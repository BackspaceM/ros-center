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
	retain    atomic.Int64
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
	s.retain.Store(30)
	if err := s.migrate(); err != nil {
		db.Close()
		return nil, err
	}
	go s.loop()
	return s, nil
}

func (s *Store) Path() string { return s.path }

func (s *Store) SetRetentionDays(days int) {
	if days < 1 {
		days = 1
	}
	if days > 3650 {
		days = 3650
	}
	s.retain.Store(int64(days))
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
	return nil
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
		b.rxBps += ev.rxBps
		b.txBps += ev.txBps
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
			rows = append(rows, row{parts[0], parts[1], ts, b.rxB, b.txB, b.rxBps / b.n, b.txBps / b.n})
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
	hStmt, err := tx.Prepare(`INSERT INTO traffic(device,iface,step,ts,rx_bytes,tx_bytes,rx_bps,tx_bps)
		VALUES(?,?,?,?,?,?,0,0)
		ON CONFLICT(device,iface,step,ts) DO UPDATE SET
		rx_bytes=rx_bytes+excluded.rx_bytes, tx_bytes=tx_bytes+excluded.tx_bytes`)
	if err != nil {
		tStmt.Close()
		return
	}
	for _, r := range rows {
		tStmt.Exec(r.dev, r.iface, Step10, r.ts, r.rxB, r.txB, r.rxBps, r.txBps)
		hour := r.ts - r.ts%StepHour
		hStmt.Exec(r.dev, r.iface, StepHour, hour, r.rxB, r.txB)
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
	days := s.retain.Load()
	s.db.Exec(`DELETE FROM traffic WHERE step=? AND ts<?`, StepHour, now.AddDate(0, 0, -int(days)).Unix())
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
	b, err := os.ReadFile(filepath.Join(dataDir, "usage.json"))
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
	b, err := os.ReadFile(filepath.Join(dataDir, "usage.json"))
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
