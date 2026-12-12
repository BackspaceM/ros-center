package dpi

import (
	"testing"

	"github.com/backspacem/ros-center-go/internal/datapath"
)

// TestRulesUnionPagedTotal 固化合并规则视图的分页契约：
// 总数通过窗口计数与分页共用一次扫描；越界页仍能返回正确总数。
func TestRulesUnionPagedTotal(t *testing.T) {
	dir := t.TempDir()
	if err := datapath.EnsureDirs(dir); err != nil {
		t.Fatalf("ensure dirs: %v", err)
	}
	st, err := OpenStore(dir)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	if _, err := st.db.Exec(`INSERT INTO lib_sources(id,name,url,fmt,enabled,entries,apps) VALUES(1,'libA','https://example.com/a','',1,3,2)`); err != nil {
		t.Fatalf("insert lib source: %v", err)
	}
	for _, e := range [][2]string{{"app1", "a.com"}, {"app1", "b.com"}, {"app2", "c.com"}} {
		if _, err := st.db.Exec(`INSERT INTO lib_entries(lib_id,app_id,app_name,category,kind,pattern) VALUES(1,?,?,?,?,?)`,
			e[0], e[0], "test", "domain", e[1]); err != nil {
			t.Fatalf("insert lib entry: %v", err)
		}
	}
	for _, r := range [][2]string{{"customapp1", "d.com"}, {"customapp2", "e.com"}} {
		if _, err := st.db.Exec(`INSERT INTO custom_rules(kind,pattern,app_id,app_name,category,created,share) VALUES('domain',?,?,?,'test',1,0)`,
			r[1], r[0], r[0]); err != nil {
			t.Fatalf("insert custom rule: %v", err)
		}
	}

	cases := []struct {
		name   string
		offset int
		limit  int
		rows   int
	}{
		{"first page", 0, 2, 2},
		{"middle page", 2, 2, 2},
		{"last page", 4, 2, 1},
		{"beyond end", 10, 2, 0},
	}
	for _, c := range cases {
		rows, total, err := st.RulesUnion("", "", "", c.offset, c.limit)
		if err != nil {
			t.Fatalf("%s: %v", c.name, err)
		}
		if total != 5 {
			t.Fatalf("%s: total=%d, want 5", c.name, total)
		}
		if len(rows) != c.rows {
			t.Fatalf("%s: rows=%d, want %d", c.name, len(rows), c.rows)
		}
	}
}
