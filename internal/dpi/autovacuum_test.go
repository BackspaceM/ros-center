package dpi

import (
	"database/sql"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/backspacem/ros-center-go/internal/datapath"
	_ "modernc.org/sqlite"
)

// newTestDataDir 建好 dpi.db 所需的 db/ 子目录（生产环境由 datapath.Migrate 完成）。
func newTestDataDir(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(dir, datapath.DirDB), 0o750); err != nil {
		t.Fatal(err)
	}
	return dir
}

func dbFileSize(path string) int64 {
	var total int64
	for _, suffix := range []string{"", "-wal"} {
		if st, err := os.Stat(path + suffix); err == nil {
			total += st.Size()
		}
	}
	return total
}

// 新库在 OpenStore 时应已在建表前设好 auto_vacuum=INCREMENTAL。
func TestOpenStoreAutoVacuumIncremental(t *testing.T) {
	st, err := OpenStore(newTestDataDir(t))
	if err != nil {
		t.Fatalf("OpenStore: %v", err)
	}
	defer st.Close()
	mode, err := st.AutoVacuumMode()
	if err != nil {
		t.Fatalf("AutoVacuumMode: %v", err)
	}
	if mode != 2 {
		t.Fatalf("新库 auto_vacuum=%d，期望 2(incremental)", mode)
	}
}

// 构造一个旧的 auto_vacuum=none 库，验证 ConvertAutoVacuum 能转成 2
// 并回收历史空闲页（主库+WAL 总量下降）。
func TestConvertAutoVacuumFromNone(t *testing.T) {
	dir := newTestDataDir(t)
	path := datapath.Path(dir, "dpi.db")
	// 用最朴素的 DSN 建一个 none 模式库，写入再删除制造大量空闲页。
	db, err := sql.Open("sqlite", "file:"+path)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`PRAGMA journal_mode=DELETE; CREATE TABLE junk(k INTEGER PRIMARY KEY, v TEXT);`); err != nil {
		t.Fatal(err)
	}
	tx, err := db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	stmt, _ := tx.Prepare(`INSERT INTO junk(v) VALUES(?)`)
	blob := strings.Repeat("x", 2000)
	for i := 0; i < 20000; i++ {
		if _, err := stmt.Exec(blob); err != nil {
			t.Fatal(err)
		}
	}
	stmt.Close()
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`DELETE FROM junk`); err != nil {
		t.Fatal(err)
	}
	var mode int
	if err := db.QueryRow(`PRAGMA auto_vacuum`).Scan(&mode); err != nil {
		t.Fatal(err)
	}
	if mode != 0 {
		t.Fatalf("构造的旧库 auto_vacuum=%d，期望 0(none)", mode)
	}
	before := dbFileSize(path)
	db.Close()

	// 用正式路径打开并转换。
	st, err := OpenStore(dir)
	if err != nil {
		t.Fatalf("OpenStore: %v", err)
	}
	defer st.Close()
	converted, err := st.ConvertAutoVacuum()
	if err != nil {
		t.Fatalf("ConvertAutoVacuum: %v", err)
	}
	if !converted {
		t.Fatal("期望发生转换，实际未转换")
	}
	mode, err = st.AutoVacuumMode()
	if err != nil || mode != 2 {
		t.Fatalf("转换后 auto_vacuum=%d err=%v，期望 2", mode, err)
	}
	after := dbFileSize(path)
	if after >= before {
		t.Fatalf("VACUUM 后文件未缩小：before=%d after=%d", before, after)
	}
	// 再次转换应幂等跳过。
	converted, err = st.ConvertAutoVacuum()
	if err != nil || converted {
		t.Fatalf("二次转换应跳过，得到 converted=%v err=%v", converted, err)
	}
}

// 验证 incremental_vacuum 能回收删除后产生的空闲页，且分批接口可用。
func TestIncrementalVacuumReclaims(t *testing.T) {
	st, err := OpenStore(newTestDataDir(t))
	if err != nil {
		t.Fatalf("OpenStore: %v", err)
	}
	defer st.Close()
	blob := strings.Repeat("y", 2000)
	tx, _ := st.db.Begin()
	stmt, _ := tx.Prepare(`INSERT INTO access_log(id,ts_start,ts_end,host,dest,app) VALUES(?,?,?,?,?,?)`)
	for i := 0; i < 20000; i++ {
		if _, err := stmt.Exec(i, 1, 2, "h", blob, "app"); err != nil {
			t.Fatal(err)
		}
	}
	stmt.Close()
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	if _, err := st.db.Exec(`DELETE FROM access_log`); err != nil {
		t.Fatal(err)
	}
	freeBefore, err := st.FreelistPages()
	if err != nil {
		t.Fatal(err)
	}
	if freeBefore <= 0 {
		t.Fatal("删除后 freelist_count 应大于 0")
	}
	path := datapath.Path(st.DataDir, "dpi.db")
	sizeBefore := dbFileSize(path)
	compacted, err := st.Compact()
	if err != nil {
		t.Fatalf("Compact: %v", err)
	}
	if !compacted {
		t.Fatal("有空闲页时应执行压缩")
	}
	freeAfter, err := st.FreelistPages()
	if err != nil {
		t.Fatal(err)
	}
	if freeAfter != 0 {
		t.Fatalf("压缩后 freelist_count=%d，期望 0", freeAfter)
	}
	sizeAfter := dbFileSize(path)
	if sizeAfter >= sizeBefore {
		t.Fatalf("压缩后文件未缩小：before=%d after=%d", sizeBefore, sizeAfter)
	}
	// 无空闲页时 Compact 应跳过。
	compacted, err = st.Compact()
	if err != nil || compacted {
		t.Fatalf("无空闲页时应跳过压缩，得到 compacted=%v err=%v", compacted, err)
	}
	fmt.Printf("  压缩：freelist %d → %d，文件 %d → %d 字节\n", freeBefore, freeAfter, sizeBefore, sizeAfter)
}
