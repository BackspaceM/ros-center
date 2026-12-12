package dpi

import (
	"testing"
	"time"
)

// TestRangeSumMatchesSeparateQueries 固化 AllHosts/Totals3 的条件聚合改写：
// 一次扫描算出的三区间结果，必须与原来“每个区间各查一次天表”完全一致。
func TestRangeSumMatchesSeparateQueries(t *testing.T) {
	st, err := OpenStore(newTestDataDir(t))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	svc := &Service{DB: st, TU: NewTimeUtil("Asia/Shanghai")}
	e := &Engine{svc: svc}

	now := time.Now().Unix()
	ts, te := svc.Bounds("today")
	ws, we := svc.Bounds("week")
	ms, me := svc.Bounds("month")

	// 造几天的数据：今天、本周内非今天、本月内非本周、上月（应被 month 区间排除）
	type row struct {
		ts, up, down, flows int64
		host, app           string
	}
	day := func(base int64, deltaDays int) int64 {
		return svc.TU.DayBucket(base+int64(deltaDays)*86400) + 3600
	}
	rows := []row{
		{day(now, 0), 10, 20, 1, "hostA", "app1"},
		{day(now, -1), 100, 200, 2, "hostA", "app1"}, // 本周内（若今天不是周一）
		{day(now, -3), 1000, 2000, 3, "hostB", "app2"},
		{day(now, -40), 99999, 99999, 99, "hostA", "app1"}, // 上月，超出 month
	}
	for _, r := range rows {
		if _, err := st.DB().Exec(`INSERT OR REPLACE INTO traffic_day(ts,host,app,up,down,flows) VALUES(?,?,?,?,?,?)`,
			r.ts, r.host, r.app, r.up, r.down, r.flows); err != nil {
			t.Fatal(err)
		}
	}

	// 参考值：逐区间独立查询（改写前的逻辑）
	separate := func(start, end int64, host string) [3]int64 {
		var up, down, flows int64
		err := st.DB().QueryRow(`SELECT `+sumCols()+` FROM traffic_day WHERE ts>=? AND ts<? AND host=?`, start, end, host).
			Scan(&up, &down, &flows)
		if err != nil {
			t.Fatalf("separate query: %v", err)
		}
		return [3]int64{up, down, flows}
	}
	// 被测：Totals3 对单 host 用条件聚合（hostWhere 走 host IN）
	got := e.Totals3([]string{"hostA"}, "app1")
	wantRanges := map[string][2]int64{"today": {ts, te}, "week": {ws, we}, "month": {ms, me}}
	for rng, b := range wantRanges {
		w := separate(b[0], b[1], "hostA")
		g := got[rng]
		if g["up"].(int64) != w[0] || g["down"].(int64) != w[1] || g["flows"].(int64) != w[2] {
			t.Errorf("%s: 条件聚合=%v 独立查询=%v", rng, g, w)
		}
	}
}
