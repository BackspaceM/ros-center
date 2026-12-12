package dpi

import (
	"strings"
	"testing"
)

// TestAccessLogInsightUsesIndex 固化契约：洞察分析的主查询必须走 access_log 的索引，
// 不能退化成全表扫描。access_log 是保留期最长、体量最大的表，一旦退化，
// 人员 / 终端洞察在大保留期下会明显变慢。加此测试防止后续改动误删索引或改写查询。
func TestAccessLogInsightUsesIndex(t *testing.T) {
	st, err := OpenStore(newTestDataDir(t))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	checks := []struct {
		name, query string
		args        []interface{}
	}{
		{
			name:  "全终端区间扫描走 ix_alog_ts",
			query: `SELECT host,app,ts_start,ts_end,dest FROM access_log WHERE ts_start < ? AND ts_start >= ? AND ts_end >= ?`,
			args:  []interface{}{1000, 0, -100},
		},
		{
			name:  "指定终端走 ix_alog_host_ts",
			query: `SELECT host,app,ts_start,ts_end,dest FROM access_log WHERE ts_start < ? AND ts_start >= ? AND ts_end >= ? AND host IN (?,?)`,
			args:  []interface{}{1000, 0, -100, "hostA", "hostB"},
		},
	}
	for _, c := range checks {
		rows, err := st.DB().Query(`EXPLAIN QUERY PLAN `+c.query, c.args...)
		if err != nil {
			t.Fatalf("%s: EXPLAIN 失败：%v", c.name, err)
		}
		var plan strings.Builder
		for rows.Next() {
			var id, parent, notused int
			var detail string
			if err := rows.Scan(&id, &parent, &notused, &detail); err == nil {
				plan.WriteString(detail)
				plan.WriteString("; ")
			}
		}
		rows.Close()
		p := plan.String()
		if !strings.Contains(p, "USING INDEX") {
			t.Errorf("%s: 期望走索引，实际计划：%s", c.name, p)
		}
		if strings.Contains(p, "SCAN access_log") {
			t.Errorf("%s: 出现全表扫描，实际计划：%s", c.name, p)
		}
	}
}
