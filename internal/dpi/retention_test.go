package dpi

import (
	"testing"
	"time"

	"github.com/backspacem/ros-center-go/internal/datapath"
)

// TestRetentionRoundTripAndCleanup 固化保留期配置的读写与清理契约：
// 保存后 Cleanup 按新值删除过期数据；绑定人员 / 设置别名的终端元数据不被清掉。
func TestRetentionRoundTripAndCleanup(t *testing.T) {
	dir := t.TempDir()
	if err := datapath.EnsureDirs(dir); err != nil {
		t.Fatalf("ensure dirs: %v", err)
	}
	st, err := OpenStore(dir)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	def := st.Retention()
	if def.Hour != 2 || def.Unmatched != 2 || def.Log != 31 {
		t.Fatalf("默认保留期不符：%+v", def)
	}
	want := Retention{Hour: 7, Day: 14, Domain: 3, Log: 5, Unmatched: 1}
	if err := st.SaveRetention(want); err != nil {
		t.Fatalf("save retention: %v", err)
	}
	got := st.Retention()
	if got != want {
		t.Fatalf("保留期回读不符：got %+v want %+v", got, want)
	}

	now := time.Now().Unix()
	oldHost := now - 200*86400
	mustExec := func(q string, args ...interface{}) {
		t.Helper()
		if _, err := st.db.Exec(q, args...); err != nil {
			t.Fatalf("exec %q: %v", q, err)
		}
	}
	// 匿名旧终端会被清掉；有别名、绑定人员、最近在线的保留
	mustExec(`INSERT INTO hosts(key,first_seen,last_seen) VALUES('h-anon',?,?)`, oldHost, oldHost)
	mustExec(`INSERT INTO hosts(key,first_seen,last_seen,alias) VALUES('h-alias',?,?,'电视')`, oldHost, oldHost)
	mustExec(`INSERT INTO hosts(key,first_seen,last_seen) VALUES('h-bound',?,?)`, oldHost, oldHost)
	mustExec(`INSERT INTO person_devices(host,person_id) VALUES('h-bound',1)`)
	mustExec(`INSERT INTO hosts(key,first_seen,last_seen) VALUES('h-fresh',?,?)`, now-3600, now-3600)

	// access_log 保留 5 天：10 天前删除、1 天前保留
	mustExec(`INSERT INTO access_log(ts_start,ts_end,host,dest,app) VALUES(?,?,?,?,?)`, now-10*86400, now-10*86400, "h-fresh", "a.com", "app")
	mustExec(`INSERT INTO access_log(ts_start,ts_end,host,dest,app) VALUES(?,?,?,?,?)`, now-86400, now-86400, "h-fresh", "b.com", "app")
	// unmatched_day 保留 1 天：10 天前删除
	mustExec(`INSERT INTO unmatched_day(ts,host,proto,port,kind,app) VALUES(?,?,?,?,?,?)`, now-10*86400, "h-fresh", 6, 443, "tcp", "other")
	// traffic_day 保留 14 天：10 天前保留
	mustExec(`INSERT INTO traffic_day(ts,host,app,up,down,flows) VALUES(?,?,?,?,?,?)`, now-10*86400, "h-fresh", "app", 1, 1, 1)

	if err := st.Cleanup(nil); err != nil {
		t.Fatalf("cleanup: %v", err)
	}

	count := func(q string, args ...interface{}) int {
		t.Helper()
		var n int
		if err := st.db.QueryRow(q, args...).Scan(&n); err != nil {
			t.Fatalf("count %q: %v", q, err)
		}
		return n
	}
	if n := count(`SELECT COUNT(*) FROM hosts WHERE key='h-anon'`); n != 0 {
		t.Fatalf("匿名旧终端应被清理")
	}
	if n := count(`SELECT COUNT(*) FROM hosts WHERE key IN ('h-alias','h-bound','h-fresh')`); n != 3 {
		t.Fatalf("别名/绑定人员/在线终端应保留")
	}
	if n := count(`SELECT COUNT(*) FROM access_log`); n != 1 {
		t.Fatalf("access_log 应只保留 1 行，实际 %d", n)
	}
	if n := count(`SELECT COUNT(*) FROM unmatched_day`); n != 0 {
		t.Fatalf("unmatched_day 过期行应被清理")
	}
	if n := count(`SELECT COUNT(*) FROM traffic_day`); n != 1 {
		t.Fatalf("traffic_day 未过期行应保留")
	}
}
