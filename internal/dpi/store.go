package dpi

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"log"
	"net/netip"
	"os"
	"sort"
	"strconv"
	"strings"
	"time"

	_ "modernc.org/sqlite"

	"github.com/backspacem/ros-center-go/internal/datapath"
)

// Store 是 DPI 的 SQLite 存储层（dpi.db，放在 DATA_DIR 里）。
// 引擎每 10 秒通过一次事务写入分钟窗口；接口读取走同一连接（MaxOpenConns(1)）。

type Store struct {
	db      *sql.DB
	DataDir string
}

const dpiSchema = `
CREATE TABLE IF NOT EXISTS traffic_hour (ts INTEGER NOT NULL, host TEXT NOT NULL, app TEXT NOT NULL,
  up INTEGER NOT NULL DEFAULT 0, down INTEGER NOT NULL DEFAULT 0, flows INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (ts, host, app)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS ix_thour_host_ts ON traffic_hour(host, ts);
CREATE INDEX IF NOT EXISTS ix_thour_app_ts ON traffic_hour(app, ts);
CREATE TABLE IF NOT EXISTS traffic_day (ts INTEGER NOT NULL, host TEXT NOT NULL, app TEXT NOT NULL,
  up INTEGER NOT NULL DEFAULT 0, down INTEGER NOT NULL DEFAULT 0, flows INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (ts, host, app)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS ix_tday_host_ts ON traffic_day(host, ts);
CREATE INDEX IF NOT EXISTS ix_tday_app_ts ON traffic_day(app, ts);
CREATE TABLE IF NOT EXISTS host_domain_day (ts INTEGER NOT NULL, host TEXT NOT NULL, domain TEXT NOT NULL,
  app TEXT NOT NULL, base TEXT, bytes INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (ts, host, domain)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS ix_hdd_host_ts ON host_domain_day(host, ts);
CREATE INDEX IF NOT EXISTS ix_hdd_app_ts ON host_domain_day(app, ts);
CREATE INDEX IF NOT EXISTS ix_hdd_base_ts ON host_domain_day(base, ts);
CREATE TABLE IF NOT EXISTS unmatched_day (ts INTEGER NOT NULL, host TEXT NOT NULL, proto INTEGER NOT NULL,
  port INTEGER NOT NULL, kind TEXT NOT NULL, app TEXT NOT NULL, up INTEGER NOT NULL DEFAULT 0,
  down INTEGER NOT NULL DEFAULT 0, flows INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (ts, host, proto, port, kind, app)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS ix_unm_ts ON unmatched_day(ts);
CREATE TABLE IF NOT EXISTS hosts (key TEXT PRIMARY KEY, mac TEXT, ip TEXT, ipv6 TEXT, hostname TEXT, alias TEXT,
  first_seen INTEGER, last_seen INTEGER, online_since INTEGER, dtype TEXT, dtype_auto TEXT, vendor TEXT);
CREATE TABLE IF NOT EXISTS host_names (kind TEXT NOT NULL, value TEXT NOT NULL, name TEXT NOT NULL,
  updated INTEGER, PRIMARY KEY (kind, value)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS router_hosts (host TEXT PRIMARY KEY, hostname TEXT, addrs TEXT, updated INTEGER) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS dns_cache (ip TEXT PRIMARY KEY, name TEXT NOT NULL, cname TEXT,
  expires INTEGER NOT NULL) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS ix_dns_expires ON dns_cache(expires);
CREATE TABLE IF NOT EXISTS domain_geo (domain TEXT PRIMARY KEY, ip TEXT, cc TEXT, updated INTEGER) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS ix_geo_updated ON domain_geo(updated);
CREATE TABLE IF NOT EXISTS custom_rules (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL,
  pattern TEXT NOT NULL, app_id TEXT NOT NULL, app_name TEXT, category TEXT, created INTEGER, share INTEGER);
CREATE INDEX IF NOT EXISTS ix_rules_kind ON custom_rules(kind, pattern);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS access_log (id INTEGER PRIMARY KEY AUTOINCREMENT, ts_start INTEGER NOT NULL,
  ts_end INTEGER NOT NULL, host TEXT NOT NULL, host_ip TEXT, dest TEXT NOT NULL, remote TEXT, app TEXT NOT NULL,
  port INTEGER, proto INTEGER, conns INTEGER NOT NULL DEFAULT 0, up INTEGER NOT NULL DEFAULT 0,
  down INTEGER NOT NULL DEFAULT 0, source TEXT);
CREATE INDEX IF NOT EXISTS ix_alog_host_ts ON access_log(host, ts_start);
CREATE INDEX IF NOT EXISTS ix_alog_ts ON access_log(ts_start);
/* destRemoteIPs（访问目标排行首次打开的最大开销）按 ts_start+dest 过滤、按 dest+remote 分组，
   单列 ix_alog_ts/ix_alog_dest 需回表取 dest/remote/up/down。覆盖索引让整条聚合走索引，
   生产 access_log 11.4 万行实测从 363ms 大幅下降。 */
CREATE INDEX IF NOT EXISTS ix_alog_ts_dest_remote ON access_log(ts_start, dest, remote, up, down);
CREATE INDEX IF NOT EXISTS ix_alog_app_ts ON access_log(app, ts_start);
CREATE INDEX IF NOT EXISTS ix_alog_dest ON access_log(dest);
/* 成员三表在 dpiSchema 里只保留旧结构（无 scene），由 migratePeopleScene 统一升级：
   旧库执行本 schema 时若含 scene 索引会因旧表无该列而报错，故索引只在迁移里建。 */
CREATE TABLE IF NOT EXISTS departments (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE);
CREATE TABLE IF NOT EXISTS people (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL,
  dept_id INTEGER, note TEXT, created INTEGER);
CREATE INDEX IF NOT EXISTS ix_people_dept ON people(dept_id);
CREATE TABLE IF NOT EXISTS person_devices (host TEXT PRIMARY KEY, person_id INTEGER NOT NULL) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS ix_pdev_person ON person_devices(person_id);
CREATE TABLE IF NOT EXISTS lib_sources (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL,
  url TEXT NOT NULL UNIQUE, fmt TEXT, enabled INTEGER NOT NULL DEFAULT 1,
  entries INTEGER NOT NULL DEFAULT 0, apps INTEGER NOT NULL DEFAULT 0, bytes INTEGER NOT NULL DEFAULT 0,
  updated INTEGER, error TEXT, created INTEGER);
CREATE TABLE IF NOT EXISTS lib_entries (lib_id INTEGER NOT NULL, app_id TEXT NOT NULL, app_name TEXT,
  category TEXT, kind TEXT NOT NULL DEFAULT 'domain', pattern TEXT NOT NULL,
  PRIMARY KEY (lib_id, kind, pattern)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS ix_libent_app ON lib_entries(app_id);
`

func OpenStore(dataDir string) (*Store, error) {
	if err := os.MkdirAll(dataDir, 0o750); err != nil {
		return nil, err
	}
	path := datapath.Path(dataDir, "dpi.db")
	// auto_vacuum(INCREMENTAL) 放进 DSN，确保每个连接建库/连接时就生效：
	// 新库在首次建表前即处于 incremental 模式，此后删除（识别库 / 过期流量）
	// 产生的空闲页可由 incremental_vacuum 分批回收，文件能真正缩小。
	// 旧库已有表时该 pragma 被忽略，交给 ConvertAutoVacuum 做一次性转换。
	dsn := fmt.Sprintf("file:%s?_pragma=journal_mode(WAL)&_pragma=auto_vacuum(INCREMENTAL)&_pragma=busy_timeout(8000)&_pragma=synchronous(NORMAL)", path)
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, err
	}
	// WAL 模式下读写可并发。此前限制为 1 个连接，导致后台每 5s 落库 / 规则重算 /
	// 识别库更新等写入占住唯一连接时，洞察分组的并发读请求全部排队等待，
	// 前端表现为"一直加载中"。放开到 4（与其他库一致），写事务仍由 SQLite 串行化。
	db.SetMaxOpenConns(4)
	if err := db.Ping(); err != nil {
		db.Close()
		return nil, err
	}
	if _, err := db.Exec(dpiSchema); err != nil {
		db.Close()
		return nil, err
	}
	/* 分钟明细已停写：早期版本每秒级窗口会为「终端×应用」落一行，但从未有页面
	   或接口按分钟读取。旧库启动时直接删表，释放占用；失败不影响启动（下次再试）。 */
	_, _ = db.Exec(`DROP TABLE IF EXISTS traffic_minute`)
	// 旧库补齐成员数据的 scene 维度（历史数据全部归 home，保证升级后家庭场景不丢人）。
	if err := migratePeopleScene(db); err != nil {
		log.Printf("[dpi] 成员场景迁移失败: %v", err)
		db.Close()
		return nil, err
	}
	// 成员组用途（general / study）：旧库补列，默认普通组，不影响已有分组。
	if err := migrateDeptKind(db); err != nil {
		log.Printf("[dpi] 成员组用途迁移失败: %v", err)
		db.Close()
		return nil, err
	}
	return &Store{db: db, DataDir: dataDir}, nil
}

// hasColumnTx 判断表是否已有指定列（用于幂等迁移）。必须在事务内检测：
// 事务中 RENAME/CREATE 未提交前，其他连接看不到，用 tx 查询才不会误判。
type colQuerier interface {
	Query(query string, args ...interface{}) (*sql.Rows, error)
}

func hasColumnTx(q colQuerier, table, col string) bool {
	rows, err := q.Query(`PRAGMA table_info(` + table + `)`)
	if err != nil {
		return false
	}
	defer rows.Close()
	for rows.Next() {
		var cid int
		var name, typ string
		var notnull, pk int
		var dflt interface{}
		if rows.Scan(&cid, &name, &typ, &notnull, &dflt, &pk) == nil && name == col {
			return true
		}
	}
	return false
}

// migratePeopleScene 为旧库的三张成员表补上 scene 列。新库由 dpiSchema 直接建好，这里跳过。
// 采用「备份表 → 重建 → 回填 → 删备份」，不依赖 ALTER TABLE RENAME（modernc 驱动在 WAL 下行为不一致）。
// 全部历史数据 scene='home'，企业场景从空开始。
func migratePeopleScene(db *sql.DB) error {
	// 用 db.Query 预先检测（表结构与事务无关），避免事务内 PRAGMA 在某些驱动下的行为差异。
	needDept := !hasColumnDB(db, "departments", "scene")
	needPeople := !hasColumnDB(db, "people", "scene")
	needDev := !hasColumnDB(db, "person_devices", "scene")
	if !needDept && !needPeople && !needDev {
		return nil
	}
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if needDept {
		if _, err = tx.Exec(`CREATE TABLE departments_bak AS SELECT id, name FROM departments`); err != nil {
			return fmt.Errorf("dept backup: %w", err)
		}
		if _, err = tx.Exec(`DROP TABLE departments`); err != nil {
			return fmt.Errorf("dept drop: %w", err)
		}
		if _, err = tx.Exec(`CREATE TABLE departments (id INTEGER PRIMARY KEY AUTOINCREMENT, scene TEXT NOT NULL DEFAULT 'home', name TEXT NOT NULL, UNIQUE(scene, name))`); err != nil {
			return fmt.Errorf("dept create: %w", err)
		}
		if _, err = tx.Exec(`INSERT INTO departments(id, scene, name) SELECT id, 'home', name FROM departments_bak`); err != nil {
			return fmt.Errorf("dept fill: %w", err)
		}
		if _, err = tx.Exec(`DROP TABLE departments_bak`); err != nil {
			return fmt.Errorf("dept dropbak: %w", err)
		}
	}
	if needPeople {
		if _, err = tx.Exec(`CREATE TABLE people_bak AS SELECT id, name, dept_id, note, created FROM people`); err != nil {
			return fmt.Errorf("people backup: %w", err)
		}
		if _, err = tx.Exec(`DROP TABLE people`); err != nil {
			return fmt.Errorf("people drop: %w", err)
		}
		if _, err = tx.Exec(`CREATE TABLE people (id INTEGER PRIMARY KEY AUTOINCREMENT, scene TEXT NOT NULL DEFAULT 'home', name TEXT NOT NULL, dept_id INTEGER, note TEXT, created INTEGER)`); err != nil {
			return fmt.Errorf("people create: %w", err)
		}
		if _, err = tx.Exec(`INSERT INTO people(id, scene, name, dept_id, note, created) SELECT id, 'home', name, dept_id, note, created FROM people_bak`); err != nil {
			return fmt.Errorf("people fill: %w", err)
		}
		if _, err = tx.Exec(`DROP TABLE people_bak`); err != nil {
			return fmt.Errorf("people dropbak: %w", err)
		}
		if _, err = tx.Exec(`CREATE INDEX IF NOT EXISTS ix_people_scene ON people(scene)`); err != nil {
			return fmt.Errorf("people idx1: %w", err)
		}
		if _, err = tx.Exec(`CREATE INDEX IF NOT EXISTS ix_people_dept ON people(dept_id)`); err != nil {
			return fmt.Errorf("people idx2: %w", err)
		}
	}
	if needDev {
		if _, err = tx.Exec(`CREATE TABLE person_devices_bak AS SELECT host, person_id FROM person_devices`); err != nil {
			return fmt.Errorf("dev backup: %w", err)
		}
		if _, err = tx.Exec(`DROP TABLE person_devices`); err != nil {
			return fmt.Errorf("dev drop: %w", err)
		}
		if _, err = tx.Exec(`CREATE TABLE person_devices (scene TEXT NOT NULL DEFAULT 'home', host TEXT NOT NULL, person_id INTEGER NOT NULL, PRIMARY KEY (scene, host)) WITHOUT ROWID`); err != nil {
			return fmt.Errorf("dev create: %w", err)
		}
		if _, err = tx.Exec(`INSERT INTO person_devices(scene, host, person_id) SELECT 'home', host, person_id FROM person_devices_bak`); err != nil {
			return fmt.Errorf("dev fill: %w", err)
		}
		if _, err = tx.Exec(`DROP TABLE person_devices_bak`); err != nil {
			return fmt.Errorf("dev dropbak: %w", err)
		}
		if _, err = tx.Exec(`CREATE INDEX IF NOT EXISTS ix_pdev_person ON person_devices(person_id)`); err != nil {
			return fmt.Errorf("dev idx: %w", err)
		}
	}
	return tx.Commit()
}

// hasColumnDB 在普通连接上判断表是否有某列（PRAGMA 对不存在的表返回空，不报错）。
func hasColumnDB(db *sql.DB, table, col string) bool {
	return hasColumnTx(db, table, col)
}

// AutoVacuumMode 返回当前 auto_vacuum 模式：0=none，1=full，2=incremental。
func (s *Store) AutoVacuumMode() (int, error) {
	var mode int
	err := s.db.QueryRow(`PRAGMA auto_vacuum`).Scan(&mode)
	return mode, err
}

// ConvertAutoVacuum 把旧库（auto_vacuum=none）转成 incremental 并顺带做一次完整 VACUUM，
// 一次性回收历史积累的空闲页。转换需要独占锁，只在启动阶段、服务对外前调用。
// 已是 incremental 时跳过；VACUUM 期间库不可读写，耗时随库大小增长（百万条约数秒）。
func (s *Store) ConvertAutoVacuum() (converted bool, err error) {
	mode, err := s.AutoVacuumMode()
	if err != nil {
		return false, err
	}
	if mode == 2 {
		return false, nil
	}
	// auto_vacuum 必须在 VACUUM 前设置，VACUUM 会按新模式重建文件。
	if _, err := s.db.Exec(`PRAGMA auto_vacuum=INCREMENTAL`); err != nil {
		return false, err
	}
	if _, err := s.db.Exec(`VACUUM`); err != nil {
		return false, err
	}
	// WAL 模式下 VACUUM 的结果先落在 wal 文件，需 checkpoint(TRUNCATE) 才会把
	// 缩小后的库写回主文件并清空 wal（顺带回收历史遗留的大 WAL）。
	if _, err := s.db.Exec(`PRAGMA wal_checkpoint(TRUNCATE)`); err != nil {
		return false, err
	}
	mode, err = s.AutoVacuumMode()
	if err != nil {
		return false, err
	}
	return mode == 2, nil
}

// Compact 通过完整 VACUUM 重建数据库回收空闲页，并 checkpoint 让磁盘文件真正缩小。
// 实测 272MB 库 VACUUM 仅约 6ms（纯页复制），远快于 modernc 驱动下每次只回收 1 页的
// incremental_vacuum，因此日常回收直接用 VACUUM。free=0 时跳过，避免无谓重建。
// 返回 (是否执行了压缩, 错误)。
func (s *Store) Compact() (bool, error) {
	free, err := s.FreelistPages()
	if err != nil {
		return false, err
	}
	// 少量空闲页不值得重建（阈值 256 页 ≈ 1MB）。
	if free < 256 {
		return false, nil
	}
	if _, err := s.db.Exec(`VACUUM`); err != nil {
		return false, err
	}
	// WAL 模式下 VACUUM 结果先落在 wal，checkpoint(TRUNCATE) 才写回主库并清空 wal。
	if _, err := s.db.Exec(`PRAGMA wal_checkpoint(TRUNCATE)`); err != nil {
		return false, err
	}
	return true, nil
}

// CheckpointWAL 把 WAL 合并回主库并截断 -wal 文件。WAL 的自动 checkpoint 是 PASSIVE，
// 只复用帧、从不缩小文件；定期 TRUNCATE 才能让 -wal 的磁盘占用归零。
// 有活跃读者时 TRUNCATE 可能返回 busy（checkpoint 部分仍生效，不报错），下次再试即可。
func (s *Store) CheckpointWAL() {
	_, _ = s.db.Exec(`PRAGMA wal_checkpoint(TRUNCATE)`)
}

// FreelistPages 返回当前空闲页数，供按需求判断是否需要回收。
func (s *Store) FreelistPages() (int64, error) {
	var n int64
	err := s.db.QueryRow(`PRAGMA freelist_count`).Scan(&n)
	return n, err
}

func (s *Store) Close() error { return s.db.Close() }

func (s *Store) DB() *sql.DB { return s.db }

// ---------------------------------------------------------------- 设置

func (s *Store) GetSetting(key string) (string, bool) {
	var v string
	err := s.db.QueryRow(`SELECT value FROM settings WHERE key=?`, key).Scan(&v)
	return v, err == nil
}

func (s *Store) PutSetting(key, value string) error {
	_, err := s.db.Exec(`INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, key, value)
	return err
}

// ---------------------------------------------------------------- 自定义规则

func (s *Store) ListRules() ([]CustomRule, error) {
	rows, err := s.db.Query(`SELECT id, kind, pattern, app_id, app_name, category, created, share FROM custom_rules ORDER BY id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []CustomRule
	for rows.Next() {
		var r CustomRule
		var name, cat sql.NullString
		var created, share sql.NullInt64
		if err := rows.Scan(&r.ID, &r.Kind, &r.Pattern, &r.AppID, &name, &cat, &created, &share); err != nil {
			return nil, err
		}
		r.AppName, r.Category, r.Created = name.String, cat.String, created.Int64
		if share.Valid {
			v := int(share.Int64)
			r.Share = &v
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

func (s *Store) AddRule(r CustomRule) (int64, error) {
	var share interface{}
	if r.Share != nil {
		share = *r.Share
	}
	res, err := s.db.Exec(`INSERT INTO custom_rules(kind,pattern,app_id,app_name,category,created,share) VALUES(?,?,?,?,?,?,?)`,
		r.Kind, r.Pattern, r.AppID, emptyToNull(r.AppName), emptyToNull(r.Category), r.Created, share)
	if err != nil {
		return 0, err
	}
	return res.LastInsertId()
}

func (s *Store) UpdateRule(id int64, appID, appName, category string, share *int) error {
	var sh interface{}
	if share != nil {
		sh = *share
	}
	_, err := s.db.Exec(`UPDATE custom_rules SET app_id=?, app_name=?, category=?, share=? WHERE id=?`,
		appID, emptyToNull(appName), emptyToNull(category), sh, id)
	return err
}

func (s *Store) DeleteRule(id int64) (CustomRule, error) {
	var r CustomRule
	var name, cat sql.NullString
	var created, share sql.NullInt64
	err := s.db.QueryRow(`SELECT id,kind,pattern,app_id,app_name,category,created,share FROM custom_rules WHERE id=?`, id).
		Scan(&r.ID, &r.Kind, &r.Pattern, &r.AppID, &name, &cat, &created, &share)
	if err != nil {
		return r, err
	}
	r.AppName, r.Category = name.String, cat.String
	if _, err := s.db.Exec(`DELETE FROM custom_rules WHERE id=?`, id); err != nil {
		return r, err
	}
	return r, nil
}

// UpsertDomainRule 按 (kind='domain', pattern) 更新或插入
func (s *Store) UpsertDomainRule(pattern string, r CustomRule) error {
	var id int64
	err := s.db.QueryRow(`SELECT id FROM custom_rules WHERE kind='domain' AND pattern=?`, pattern).Scan(&id)
	var share interface{}
	if r.Share != nil {
		share = *r.Share
	}
	if err == sql.ErrNoRows {
		_, err = s.db.Exec(`INSERT INTO custom_rules(kind,pattern,app_id,app_name,category,created,share) VALUES('domain',?,?,?,?,?,?)`,
			pattern, r.AppID, emptyToNull(r.AppName), emptyToNull(r.Category), r.Created, share)
		return err
	}
	if err != nil {
		return err
	}
	_, err = s.db.Exec(`UPDATE custom_rules SET app_id=?, app_name=?, category=?, share=? WHERE id=?`,
		r.AppID, emptyToNull(r.AppName), emptyToNull(r.Category), share, id)
	return err
}

func emptyToNull(s string) interface{} {
	if s == "" {
		return nil
	}
	return s
}

// UpdateRulesAppMeta 自定义应用改名/改分类时同步其全部规则
func (s *Store) UpdateRulesAppMeta(appID, appName, category string) error {
	_, err := s.db.Exec(`UPDATE custom_rules SET app_name=?, category=? WHERE app_id=?`,
		emptyToNull(appName), emptyToNull(category), appID)
	return err
}

// DeleteRulesByApp 删除自定义应用的全部规则，并返回被删规则（用于重算识别）
func (s *Store) DeleteRulesByApp(appID string) ([]CustomRule, error) {
	rows, err := s.db.Query(`SELECT id, kind, pattern, app_id, app_name, category, created, share FROM custom_rules WHERE app_id=? ORDER BY id`, appID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []CustomRule
	for rows.Next() {
		var r CustomRule
		var name, cat sql.NullString
		var created, share sql.NullInt64
		if err := rows.Scan(&r.ID, &r.Kind, &r.Pattern, &r.AppID, &name, &cat, &created, &share); err != nil {
			return nil, err
		}
		r.AppName, r.Category, r.Created = name.String, cat.String, created.Int64
		if share.Valid {
			v := int(share.Int64)
			r.Share = &v
		}
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if _, err := s.db.Exec(`DELETE FROM custom_rules WHERE app_id=?`, appID); err != nil {
		return nil, err
	}
	return out, nil
}

// ---------------------------------------------------------------- 命名 / 人员

type HostName struct {
	Kind, Value, Name string
	Updated           int64
}

func (s *Store) LoadNames() ([]HostName, error) {
	rows, err := s.db.Query(`SELECT kind, value, name, COALESCE(updated,0) FROM host_names`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []HostName
	for rows.Next() {
		var n HostName
		if err := rows.Scan(&n.Kind, &n.Value, &n.Name, &n.Updated); err != nil {
			return nil, err
		}
		out = append(out, n)
	}
	return out, rows.Err()
}

func (s *Store) PutName(kind, value, name string) error {
	name = strings.TrimSpace(name)
	if name == "" {
		_, err := s.db.Exec(`DELETE FROM host_names WHERE kind=? AND value=?`, kind, value)
		return err
	}
	_, err := s.db.Exec(`INSERT INTO host_names(kind,value,name,updated) VALUES(?,?,?,?)
		ON CONFLICT(kind,value) DO UPDATE SET name=excluded.name, updated=excluded.updated`,
		kind, value, name, time.Now().Unix())
	return err
}

type Person struct {
	ID      int64
	Scene   string
	Name    string
	DeptID  int64
	Note    string
	Created int64
}

type Dept struct {
	ID   int64
	Name string
}

// ---------------------------------------------------------------- 路由器同步的终端信息（DHCP / ARP / IPv6 邻居）

type RouterHost struct {
	Host     string   `json:"host"`
	Hostname string   `json:"hostname"`
	Addrs    []string `json:"addrs"`
	Updated  int64    `json:"updated"` // 租约/邻居最后一次从 RouterOS 同步的时间（Unix 秒）
}

func (s *Store) ReplaceRouterHosts(list []RouterHost) error {
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.Exec(`DELETE FROM router_hosts`); err != nil {
		return err
	}
	now := time.Now().Unix()
	stmt, err := tx.Prepare(`INSERT OR REPLACE INTO router_hosts(host,hostname,addrs,updated) VALUES(?,?,?,?)`)
	if err != nil {
		return err
	}
	defer stmt.Close()
	for _, h := range list {
		if h.Host == "" {
			continue
		}
		if _, err := stmt.Exec(h.Host, h.Hostname, strings.Join(h.Addrs, " "), now); err != nil {
			return err
		}
	}
	// DHCP 租约里的主机名同步进 hosts 表（自定义别名优先级更高，读取时仍按别名 > 主机名 > IP）
	for _, h := range list {
		if h.Hostname == "" || strings.HasPrefix(h.Host, "IP:") {
			continue
		}
		if _, err := tx.Exec(`UPDATE hosts SET hostname=? WHERE mac=? AND (hostname IS NULL OR hostname<>?)`, h.Hostname, h.Host, h.Hostname); err != nil {
			return err
		}
	}
	return tx.Commit()
}

func (s *Store) LoadRouterHosts() []RouterHost {
	rows, err := s.db.Query(`SELECT host, COALESCE(hostname,''), COALESCE(addrs,''), COALESCE(updated,0) FROM router_hosts`)
	if err != nil {
		return nil
	}
	defer rows.Close()
	var out []RouterHost
	for rows.Next() {
		var h RouterHost
		var addrs string
		if rows.Scan(&h.Host, &h.Hostname, &addrs, &h.Updated) != nil {
			continue
		}
		if addrs != "" {
			h.Addrs = strings.Split(addrs, " ")
		}
		out = append(out, h)
	}
	return out
}

type PeopleSnapshot struct {
	Depts     map[int64]string
	DeptKinds map[int64]string // general / study；学习组成员按独立学习时段判定 study_leisure 标签
	People    map[int64]Person
	Dev       map[string]int64
}

// migrateDeptKind 为旧库 departments 表补 kind 列（默认 general）。
func migrateDeptKind(db *sql.DB) error {
	if hasColumnDB(db, "departments", "kind") {
		return nil
	}
	_, err := db.Exec(`ALTER TABLE departments ADD COLUMN kind TEXT NOT NULL DEFAULT 'general'`)
	return err
}

// normDeptKind 规整成员组用途，未知值按普通组处理。
func normDeptKind(v string) string {
	if strings.EqualFold(strings.TrimSpace(v), "study") {
		return "study"
	}
	return "general"
}

// LoadPeople 读取指定场景的成员快照。scene 为空时按 home 处理（兼容旧调用）。
func (s *Store) LoadPeople(scene string) (PeopleSnapshot, error) {
	if scene == "" {
		scene = "home"
	}
	out := PeopleSnapshot{Depts: map[int64]string{}, DeptKinds: map[int64]string{}, People: map[int64]Person{}, Dev: map[string]int64{}}
	rows, err := s.db.Query(`SELECT id, name, COALESCE(kind,'general') FROM departments WHERE scene = ? ORDER BY id`, scene)
	if err != nil {
		return out, err
	}
	for rows.Next() {
		var id int64
		var name, kind string
		if err := rows.Scan(&id, &name, &kind); err != nil {
			rows.Close()
			return out, err
		}
		out.Depts[id] = name
		out.DeptKinds[id] = normDeptKind(kind)
	}
	rows.Close()
	rows, err = s.db.Query(`SELECT id, scene, name, COALESCE(dept_id,0), COALESCE(note,''), COALESCE(created,0) FROM people WHERE scene = ? ORDER BY id`, scene)
	if err != nil {
		return out, err
	}
	for rows.Next() {
		var p Person
		if err := rows.Scan(&p.ID, &p.Scene, &p.Name, &p.DeptID, &p.Note, &p.Created); err != nil {
			rows.Close()
			return out, err
		}
		out.People[p.ID] = p
	}
	rows.Close()
	rows, err = s.db.Query(`SELECT host, person_id FROM person_devices WHERE scene = ?`, scene)
	if err != nil {
		return out, err
	}
	for rows.Next() {
		var h string
		var pid int64
		if err := rows.Scan(&h, &pid); err != nil {
			rows.Close()
			return out, err
		}
		out.Dev[h] = pid
	}
	rows.Close()
	return out, rows.Err()
}

// ---------------------------------------------------------------- IPv6 / 地址工具

func isIP(s string) bool {
	_, err := netip.ParseAddr(s)
	return err == nil
}

func isGlobalIP(s string) bool {
	a, err := netip.ParseAddr(s)
	if err != nil || !a.IsGlobalUnicast() || a.IsPrivate() || a.IsLinkLocalUnicast() {
		return false
	}
	// 100.64.0.0/10（CGNAT）与文档地址段不算公网
	if a.Is4() {
		b := a.As4()
		if b[0] == 100 && b[1]&0xC0 == 64 {
			return false
		}
	}
	return true
}

func baseDomain(name string) string {
	if isIP(name) {
		return name
	}
	p := strings.Split(name, ".")
	n := 2
	if len(p) >= 3 && strings.Contains(" com net org gov edu co ac ", " "+p[len(p)-2]+" ") && len(p[len(p)-1]) == 2 {
		n = 3
	}
	if len(p) < n {
		return name
	}
	return strings.Join(p[len(p)-n:], ".")
}

// ---------------------------------------------------------------- 写入一次 flush

type seenRow struct {
	IP  string
	MAC string
	TS  int64
}

func (s *Store) WritePayload(p *Payload) error {
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	h, d := p.TS[1], p.TS[2]

	// 流量表（按小时 / 天两级；分钟明细已停写）
	type appBuf struct {
		host, app       string
		up, down, flows int64
	}
	rows := make([]appBuf, 0, len(p.Buf))
	for k, v := range p.Buf {
		rows = append(rows, appBuf{k.Host, k.App, v[0], v[1], v[2]})
	}
	for _, spec := range []struct {
		table string
		ts    int64
	}{{"traffic_hour", h}, {"traffic_day", d}} {
		stmt, err := tx.Prepare(`INSERT INTO ` + spec.table + `(ts,host,app,up,down,flows) VALUES(?,?,?,?,?,?)
			ON CONFLICT(ts,host,app) DO UPDATE SET up=up+excluded.up, down=down+excluded.down, flows=flows+excluded.flows`)
		if err != nil {
			return err
		}
		for _, r := range rows {
			if _, err := stmt.Exec(spec.ts, r.host, r.app, r.up, r.down, r.flows); err != nil {
				stmt.Close()
				return err
			}
		}
		stmt.Close()
	}

	// 域名（含每台终端每分钟流量最大的 30 个纯 IP 目标）
	type domRow struct {
		host, domain, app string
		bytes             int64
	}
	var drows []domRow
	for k, n := range p.Dom {
		name := k.Domain
		if len(name) > 255 {
			name = name[:255]
		}
		drows = append(drows, domRow{k.Host, name, k.App, n})
	}
	perHost := map[string][]domRow{}
	for k, n := range p.IPDest {
		perHost[k.Host] = append(perHost[k.Host], domRow{k.Host, k.IP, k.App, n})
	}
	for _, lst := range perHost {
		sort.Slice(lst, func(i, j int) bool { return lst[i].bytes > lst[j].bytes })
		if len(lst) > IPDestPerHost {
			lst = lst[:IPDestPerHost]
		}
		drows = append(drows, lst...)
	}
	stmt, err := tx.Prepare(`INSERT INTO host_domain_day(ts,host,domain,app,bytes,base) VALUES(?,?,?,?,?,?)
		ON CONFLICT(ts,host,domain) DO UPDATE SET bytes=bytes+excluded.bytes, app=excluded.app, base=excluded.base`)
	if err != nil {
		return err
	}
	for _, r := range drows {
		if _, err := stmt.Exec(d, r.host, r.domain, r.app, r.bytes, baseDomain(r.domain)); err != nil {
			stmt.Close()
			return err
		}
	}
	stmt.Close()

	// 终端
	stmt, err = tx.Prepare(`INSERT INTO hosts(key,mac,ip,hostname,first_seen,last_seen,online_since) VALUES(?,?,?,?,?,?,?)
		ON CONFLICT(key) DO UPDATE SET
		  online_since=CASE WHEN hosts.last_seen IS NULL OR hosts.online_since IS NULL
		    OR excluded.last_seen - hosts.last_seen > 300 THEN excluded.online_since ELSE hosts.online_since END,
		  ip=excluded.ip, last_seen=excluded.last_seen,
		  first_seen=COALESCE(hosts.first_seen, excluded.first_seen),
		  mac=COALESCE(hosts.mac, excluded.mac),
		  hostname=COALESCE(excluded.hostname, hosts.hostname)`)
	if err != nil {
		return err
	}
	for key, r := range p.Seen {
		if _, err := stmt.Exec(key, emptyToNull(r.MAC), emptyToNull(r.IP), nil, r.TS, r.TS, r.TS); err != nil {
			stmt.Close()
			return err
		}
	}
	stmt.Close()

	// 访问日志：新行插入，进行中的行更新
	if len(p.Visits) > 0 {
		stmt, err = tx.Prepare(`INSERT OR REPLACE INTO access_log(id,ts_start,ts_end,host,host_ip,dest,remote,app,port,proto,conns,up,down,source)
			VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
		if err != nil {
			return err
		}
		for _, v := range p.Visits {
			if _, err := stmt.Exec(v.ID, v.TSStart, v.TSEnd, v.Host, emptyToNull(v.HostIP), clip255(v.Dest), emptyToNull(clip255(v.Remote)),
				v.App, v.Port, v.Proto, v.Conns, v.Up, v.Down, emptyToNull(v.Source)); err != nil {
				stmt.Close()
				return err
			}
		}
		stmt.Close()
	}
	if len(p.VisitUpd) > 0 {
		stmt, err = tx.Prepare(`UPDATE access_log SET remote=?, ts_end=?, conns=?, up=?, down=? WHERE id=?`)
		if err != nil {
			return err
		}
		for _, v := range p.VisitUpd {
			if _, err := stmt.Exec(emptyToNull(clip255(v.Remote)), v.TSEnd, v.Conns, v.Up, v.Down, v.ID); err != nil {
				stmt.Close()
				return err
			}
		}
		stmt.Close()
	}

	// DNS 缓存
	if len(p.DNS) > 0 {
		stmt, err = tx.Prepare(`INSERT INTO dns_cache(ip,name,cname,expires) VALUES(?,?,?,?)
			ON CONFLICT(ip) DO UPDATE SET name=excluded.name, cname=excluded.cname, expires=excluded.expires`)
		if err != nil {
			return err
		}
		for ip, v := range p.DNS {
			if _, err := stmt.Exec(ip, clip255(v.Name), emptyToNull(clip255(v.CName)), v.Expire); err != nil {
				stmt.Close()
				return err
			}
		}
		stmt.Close()
	}

	// 域名国家
	type geoRow struct{ domain, ip, cc string }
	var geos []geoRow
	now := time.Now().Unix()
	for name, ip := range p.DomIP {
		if !isGlobalIP(ip) {
			continue
		}
		if _, cc, _, ok := asndbLookup(ip); ok && cc != "" {
			geos = append(geos, geoRow{clip255(name), ip, cc})
		}
	}
	if len(geos) > 0 {
		stmt, err = tx.Prepare(`INSERT INTO domain_geo(domain,ip,cc,updated) VALUES(?,?,?,?)
			ON CONFLICT(domain) DO UPDATE SET ip=excluded.ip, cc=excluded.cc, updated=excluded.updated`)
		if err != nil {
			return err
		}
		for _, g := range geos {
			if _, err := stmt.Exec(g.domain, g.ip, g.cc, now); err != nil {
				stmt.Close()
				return err
			}
		}
		stmt.Close()
	}

	// 未匹配诊断
	if len(p.Unm) > 0 {
		stmt, err = tx.Prepare(`INSERT INTO unmatched_day(ts,host,proto,port,kind,app,up,down,flows) VALUES(?,?,?,?,?,?,?,?,?)
			ON CONFLICT(ts,host,proto,port,kind,app) DO UPDATE SET up=up+excluded.up, down=down+excluded.down, flows=flows+excluded.flows`)
		if err != nil {
			return err
		}
		for k, v := range p.Unm {
			if _, err := stmt.Exec(d, k.Host, k.Proto, k.Port, k.Kind, k.App, v[0], v[1], v[2]); err != nil {
				stmt.Close()
				return err
			}
		}
		stmt.Close()
	}
	return tx.Commit()
}

func clip255(s string) string {
	if len(s) > 255 {
		return s[:255]
	}
	return s
}

// asndbLookup 由服务层注入（写入时查国家）
var asndbLookup = func(ip string) (uint32, string, string, bool) { return 0, "", "", false }

func SetAsnLookup(fn func(ip string) (uint32, string, string, bool)) { asndbLookup = fn }

// ---------------------------------------------------------------- 启动恢复 / 清理

type dnsRow struct {
	IP     string
	Name   string
	CName  string
	Expire int64
}

func (s *Store) LoadDNS(now int64) ([]dnsRow, error) {
	rows, err := s.db.Query(`SELECT ip, name, COALESCE(cname,''), expires FROM dns_cache WHERE expires > ? ORDER BY expires, ip`, now)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []dnsRow
	for rows.Next() {
		var r dnsRow
		if err := rows.Scan(&r.IP, &r.Name, &r.CName, &r.Expire); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

func (s *Store) DumpDNS(now int64) (map[string]dnsEntry, error) {
	rows, err := s.db.Query(`SELECT ip, name, COALESCE(cname,''), expires FROM dns_cache WHERE expires > ?`, now)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]dnsEntry{}
	for rows.Next() {
		var ip string
		var e dnsEntry
		if err := rows.Scan(&ip, &e.Name, &e.CName, &e.Expire); err != nil {
			return nil, err
		}
		out[ip] = e
	}
	return out, rows.Err()
}

// Retention 天：小时 2 / 天 31 / 域名 31 / 日志 31 / 未匹配诊断 2；网页设置里的留存可覆盖。
// 小时明细只服务「今日 / 昨日」趋势；天、域名、日志需覆盖「本月 / 近 30 天」。
type Retention struct {
	Hour, Day, Domain, Log, Unmatched int
}

func (s *Store) Retention() Retention {
	r := Retention{Hour: 2, Day: 31, Domain: 31, Log: 31, Unmatched: 2}
	if v, ok := s.GetSetting("retention"); ok {
		var saved map[string]int
		if json.Unmarshal([]byte(v), &saved) == nil {
			for k, dst := range map[string]*int{
				"hour": &r.Hour, "day": &r.Day,
				"domain": &r.Domain, "log": &r.Log, "unmatched": &r.Unmatched,
			} {
				if n, ok := saved[k]; ok && n > 0 {
					*dst = n
				}
			}
		}
	}
	return r
}

// SaveRetention 持久化网页上配置的保留天数；保存后 flushLoop 会立即清理一次，之后按整点执行。
func (s *Store) SaveRetention(r Retention) error {
	raw, err := json.Marshal(map[string]int{
		"hour": r.Hour, "day": r.Day,
		"domain": r.Domain, "log": r.Log, "unmatched": r.Unmatched,
	})
	if err != nil {
		return err
	}
	return s.PutSetting("retention", string(raw))
}

func (s *Store) Cleanup(retentionOverride *Retention) error {
	r := s.Retention()
	if retentionOverride != nil {
		r = *retentionOverride
	}
	now := time.Now().Unix()
	specs := []struct {
		table string
		col   string
		days  int
		pk    []string
	}{
		{"traffic_hour", "ts", r.Hour, []string{"ts", "host", "app"}},
		{"traffic_day", "ts", r.Day, []string{"ts", "host", "app"}},
		{"host_domain_day", "ts", r.Domain, []string{"ts", "host", "domain"}},
		{"unmatched_day", "ts", r.Unmatched, []string{"ts", "host", "proto", "port", "kind", "app"}},
		{"domain_geo", "updated", r.Domain, []string{"domain"}},
		{"access_log", "ts_start", r.Log, []string{"id"}},
	}
	for _, spec := range specs {
		if spec.days <= 0 {
			continue
		}
		cut := now - int64(spec.days)*86400
		for {
			cond := spec.col + " < ?"
			args := []interface{}{cut}
			var sel string
			if len(spec.pk) == 1 {
				k := spec.pk[0]
				sel = fmt.Sprintf(`DELETE FROM %s WHERE %s IN (SELECT %s FROM %s WHERE %s LIMIT 5000)`,
					spec.table, k, k, spec.table, cond)
			} else if spec.table == "access_log" {
				sel = fmt.Sprintf(`DELETE FROM access_log WHERE id IN (SELECT id FROM access_log WHERE %s LIMIT 5000)`, cond)
			} else {
				keys := strings.Join(spec.pk, ",")
				sel = fmt.Sprintf(`DELETE FROM %s WHERE (%s) IN (SELECT %s FROM %s WHERE %s LIMIT 5000)`,
					spec.table, keys, keys, spec.table, cond)
			}
			res, err := s.db.Exec(sel, args...)
			if err != nil {
				break
			}
			n, _ := res.RowsAffected()
			if n < 5000 {
				break
			}
		}
	}
	// 终端元数据：90 天（或 2 倍天级保留）内没再出现的匿名终端可以清掉，
	// 避免 IPv6 隐私地址轮换等场景无限积累；绑定过人员或设置过别名的保留。
	hostDays := 90
	if r.Day*2 > hostDays {
		hostDays = r.Day * 2
	}
	hostCut := now - int64(hostDays)*86400
	_, _ = s.db.Exec(`DELETE FROM hosts WHERE COALESCE(last_seen, first_seen, 0) < ?
		AND COALESCE(alias,'')=''
		AND key NOT IN (SELECT host FROM person_devices)`, hostCut)
	_, err := s.db.Exec(`DELETE FROM dns_cache WHERE expires < ?`, now)
	return err
}

// ---------------------------------------------------------------- 识别库订阅

type LibSource struct {
	ID      int64  `json:"id"`
	Name    string `json:"name"`
	URL     string `json:"url"`
	Fmt     string `json:"fmt"`
	Enabled bool   `json:"enabled"`
	Entries int    `json:"entries"`
	Apps    int    `json:"apps"`
	Bytes   int64  `json:"bytes"`
	Updated int64  `json:"updated"`
	Error   string `json:"error"`
	Created int64  `json:"created"`
}

func scanLibSource(sc interface{ Scan(...interface{}) error }) (*LibSource, error) {
	var r LibSource
	var enabled int64
	var fmtStr, errStr sql.NullString
	var updated, created sql.NullInt64
	if err := sc.Scan(&r.ID, &r.Name, &r.URL, &fmtStr, &enabled, &r.Entries, &r.Apps, &r.Bytes, &updated, &errStr, &created); err != nil {
		return nil, err
	}
	r.Enabled = enabled != 0
	r.Fmt, r.Error = fmtStr.String, errStr.String
	r.Updated, r.Created = updated.Int64, created.Int64
	return &r, nil
}

const libSourceCols = `id, name, url, fmt, enabled, entries, apps, bytes, updated, error, created`

func (s *Store) ListLibSources() ([]LibSource, error) {
	rows, err := s.db.Query(`SELECT ` + libSourceCols + ` FROM lib_sources ORDER BY id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []LibSource{}
	for rows.Next() {
		r, err := scanLibSource(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, *r)
	}
	return out, rows.Err()
}

func (s *Store) GetLibSource(id int64) (*LibSource, error) {
	return scanLibSource(s.db.QueryRow(`SELECT `+libSourceCols+` FROM lib_sources WHERE id=?`, id))
}

func (s *Store) LibSourceByURL(url string) (*LibSource, error) {
	return scanLibSource(s.db.QueryRow(`SELECT `+libSourceCols+` FROM lib_sources WHERE url=?`, url))
}

func (s *Store) AddLibSource(name, url string) (int64, error) {
	res, err := s.db.Exec(`INSERT INTO lib_sources(name,url,enabled,created) VALUES(?,?,1,?)`, name, url, time.Now().Unix())
	if err != nil {
		return 0, err
	}
	return res.LastInsertId()
}

func (s *Store) UpdateLibSourceRow(id int64, name, url string) error {
	_, err := s.db.Exec(`UPDATE lib_sources SET name=?, url=? WHERE id=?`, name, url, id)
	return err
}

func (s *Store) SetLibSourceEnabled(id int64, enabled bool) error {
	v := 0
	if enabled {
		v = 1
	}
	_, err := s.db.Exec(`UPDATE lib_sources SET enabled=? WHERE id=?`, v, id)
	return err
}

func (s *Store) SetLibSourceError(id int64, msg string) error {
	_, err := s.db.Exec(`UPDATE lib_sources SET error=? WHERE id=?`, emptyToNull(msg), id)
	return err
}

func (s *Store) DeleteLibSourceRow(id int64) error {
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.Exec(`DELETE FROM lib_entries WHERE lib_id=?`, id); err != nil {
		return err
	}
	if _, err := tx.Exec(`DELETE FROM lib_sources WHERE id=?`, id); err != nil {
		return err
	}
	return tx.Commit()
}

// ReplaceLibEntries 整体替换一个识别库的条目并更新统计
func (s *Store) ReplaceLibEntries(id int64, fmtStr string, entries []LibEntry, size int64) error {
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.Exec(`DELETE FROM lib_entries WHERE lib_id=?`, id); err != nil {
		return err
	}
	stmt, err := tx.Prepare(`INSERT OR REPLACE INTO lib_entries(lib_id,app_id,app_name,category,kind,pattern) VALUES(?,?,?,?,?,?)`)
	if err != nil {
		return err
	}
	apps := map[string]bool{}
	for _, e := range entries {
		if _, err := stmt.Exec(id, e.AppID, emptyToNull(e.AppName), emptyToNull(e.Category), e.Kind, e.Pattern); err != nil {
			stmt.Close()
			return err
		}
		apps[e.AppID] = true
	}
	stmt.Close()
	if _, err := tx.Exec(`UPDATE lib_sources SET fmt=?, entries=?, apps=?, bytes=?, updated=?, error=NULL WHERE id=?`,
		fmtStr, len(entries), len(apps), size, time.Now().Unix(), id); err != nil {
		return err
	}
	return tx.Commit()
}

// EnabledLibEntries 所有启用库的条目（附带库 ID / 名称，供优先级与来源归属使用）
func (s *Store) EnabledLibEntries() ([]LibEntry, error) {
	rows, err := s.db.Query(`SELECT e.lib_id, s.name, e.app_id, COALESCE(e.app_name,''), COALESCE(e.category,''), e.kind, e.pattern
		FROM lib_entries e JOIN lib_sources s ON s.id=e.lib_id WHERE s.enabled=1
		ORDER BY e.lib_id, e.kind, e.pattern`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []LibEntry
	for rows.Next() {
		var e LibEntry
		if err := rows.Scan(&e.LibID, &e.LibName, &e.AppID, &e.AppName, &e.Category, &e.Kind, &e.Pattern); err != nil {
			return nil, err
		}
		out = append(out, e)
	}
	return out, rows.Err()
}

// RuleRow 是「识别规则」合并视图的一行：自定义规则（src=custom）或启用识别库的条目（src=lib）
type RuleRow struct {
	Src      string `json:"src"`
	ID       int64  `json:"id,omitempty"`
	LibID    int64  `json:"lib_id,omitempty"`
	LibName  string `json:"lib_name,omitempty"`
	Kind     string `json:"kind"`
	Pattern  string `json:"pattern"`
	AppID    string `json:"app_id"`
	AppName  string `json:"app_name"`
	Category string `json:"category"`
	Created  int64  `json:"created,omitempty"`
	Share    int    `json:"share,omitempty"`
	// Claims 仅在同一域名被多个来源分类出不同应用时返回：
	// 自定义规则在前（如有），其后按库 id 升序（越靠后优先级越高）。
	Claims []RuleClaim `json:"claims,omitempty"`
}

// RuleClaim 一个来源（自定义规则 / 某个识别库）对某条域名的分类主张
type RuleClaim struct {
	Src     string `json:"src"` // custom | lib
	LibID   int64  `json:"lib_id,omitempty"`
	LibName string `json:"lib_name,omitempty"`
	AppID   string `json:"app_id"`
	AppName string `json:"app_name"`
}

// PatternClaims 查询一组域名在各来源（自定义规则 + 启用识别库）的分类主张。
// 返回顺序：自定义规则在前，其后按库 id 升序（越靠后的库优先级越高）。
func (s *Store) PatternClaims(patterns []string) (map[string][]RuleClaim, error) {
	out := map[string][]RuleClaim{}
	for i := 0; i < len(patterns); i += 300 {
		chunk := patterns[i:]
		if len(chunk) > 300 {
			chunk = chunk[:300]
		}
		ph := strings.TrimSuffix(strings.Repeat("?,", len(chunk)), ",")
		args := make([]interface{}, len(chunk))
		for j, p := range chunk {
			args[j] = p
		}
		rs, err := s.db.Query(`SELECT pattern, app_id, COALESCE(app_name,'') FROM custom_rules
			WHERE kind='domain' AND pattern IN (`+ph+`)`, args...)
		if err != nil {
			return nil, err
		}
		for rs.Next() {
			var p string
			c := RuleClaim{Src: "custom"}
			if rs.Scan(&p, &c.AppID, &c.AppName) == nil {
				out[p] = append(out[p], c)
			}
		}
		rs.Close()
		rs, err = s.db.Query(`SELECT e.pattern, e.lib_id, s.name, e.app_id, COALESCE(e.app_name,'')
			FROM lib_entries e JOIN lib_sources s ON s.id=e.lib_id
			WHERE s.enabled=1 AND e.kind='domain' AND e.pattern IN (`+ph+`)
			ORDER BY e.lib_id`, args...)
		if err != nil {
			return nil, err
		}
		for rs.Next() {
			var p string
			c := RuleClaim{Src: "lib"}
			if rs.Scan(&p, &c.LibID, &c.LibName, &c.AppID, &c.AppName) == nil {
				out[p] = append(out[p], c)
			}
		}
		rs.Close()
	}
	return out, nil
}

// RulesUnion 分页查询自定义规则 + 启用识别库条目的合并列表。
// source: all / custom / <lib_id>；kind: all / domain / cidr / port；q: 模糊匹配。
func (s *Store) RulesUnion(source, kind, q string, offset, limit int) ([]RuleRow, int, error) {
	where := []string{"1=1"}
	var args []interface{}
	switch {
	case source == "custom":
		where = append(where, "src='custom'")
	case source != "" && source != "all":
		id, err := strconv.ParseInt(source, 10, 64)
		if err != nil || id <= 0 {
			return nil, 0, fmt.Errorf("source 参数不正确")
		}
		where = append(where, "src='lib' AND lib_id=?")
		args = append(args, id)
	}
	if kind != "" && kind != "all" {
		where = append(where, "kind=?")
		args = append(args, kind)
	}
	if q != "" {
		like := "%" + q + "%"
		where = append(where, "(pattern LIKE ? OR app_id LIKE ? OR app_name LIKE ? OR category LIKE ? OR lib_name LIKE ?)")
		args = append(args, like, like, like, like, like)
	}
	from := `(SELECT 'custom' AS src, id AS rid, 0 AS lib_id, '' AS lib_name, kind, pattern, app_id,
		COALESCE(app_name,'') AS app_name, COALESCE(category,'') AS category, COALESCE(created,0) AS created, COALESCE(share,0) AS share
		FROM custom_rules
		UNION ALL
		SELECT 'lib', 0, e.lib_id, s.name, e.kind, e.pattern, e.app_id,
		COALESCE(e.app_name,''), COALESCE(e.category,''), 0, 0
		FROM lib_entries e JOIN lib_sources s ON s.id=e.lib_id WHERE s.enabled=1)`
	whereSQL := strings.Join(where, " AND ")
	// COUNT(*) OVER() 与分页共用一次扫描/排序（lib_entries 百万行时省掉整趟 COUNT），
	// SQLite 会在 LIMIT 之前按 WHERE 后的全集计算窗口计数。
	rows, err := s.db.Query(`SELECT src, rid, lib_id, lib_name, kind, pattern, app_id, app_name, category, created, share,
		COUNT(*) OVER() AS total
		FROM `+from+` WHERE `+whereSQL+` ORDER BY (src='lib'), lib_id, app_id, pattern LIMIT ? OFFSET ?`,
		append(args, limit, offset)...)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()
	var out []RuleRow
	total := 0
	for rows.Next() {
		var r RuleRow
		var n int64
		if err := rows.Scan(&r.Src, &r.ID, &r.LibID, &r.LibName, &r.Kind, &r.Pattern, &r.AppID,
			&r.AppName, &r.Category, &r.Created, &r.Share, &n); err != nil {
			return nil, 0, err
		}
		total = int(n)
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, 0, err
	}
	// 越界页没有行，窗口计数拿不到，退回 COUNT 查询补齐总数（低频路径）。
	if total == 0 && offset > 0 {
		_ = s.db.QueryRow(`SELECT COUNT(*) FROM `+from+` WHERE `+whereSQL, args...).Scan(&total)
	}
	return out, total, nil
}
