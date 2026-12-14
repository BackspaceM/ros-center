// Package authdb 提供 ros-center 的 SQLite 认证/授权存储层。
// 唯一直接访问数据库的包；零外部 ORM，只用 database/sql + modernc.org/sqlite。
package authdb

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"golang.org/x/crypto/scrypt"
	_ "modernc.org/sqlite"

	"github.com/backspacem/ros-center-go/internal/datapath"
)

// DB 是认证存储。所有方法并发安全（modernc 驱动允许多个连接，写用事务）。
type DB struct {
	path string
	db   *sql.DB
	key  []byte
	mu   sync.RWMutex
}

// Config 用于打开数据库。
type Config struct {
	DataDir string
	Key     []byte // 可选；为空则从 secret.key / ROS_CENTER_KEY 派生
}

var capabilities = []struct{ Key, Desc string }{
	{"view", "查看仪表盘、配置与日志"},
	{"config:write", "修改 RouterOS 配置"},
	{"device:manage", "管理设备连接"},
	{"device:reboot", "重启设备"},
	{"device:backup", "备份与导出配置"},
	{"logs:view", "查看日志中心"},
	{"audit:view", "查看认证审计"},
	{"secrets:view", "查看敏感信息与 2FA 密钥"},
	{"users:manage", "管理用户与组"},
	{"update:apply", "应用系统更新"},
	{"quicksetup:apply", "执行一键配置"},
	{"api:use", "通过 API Token 访问"},
}

type builtinGroup struct {
	caps  []string
	scope string
	desc  string
}

var builtinGroups = map[string]builtinGroup{
	"admin":    {allCaps(), "all", "内置管理员组"},
	"operator": {[]string{"view", "config:write", "device:manage", "device:reboot", "device:backup", "logs:view", "quicksetup:apply"}, "all", "内置运维组"},
	"viewer":   {[]string{"view", "logs:view"}, "all", "内置只读组"},
	"api":      {[]string{"api:use", "view"}, "all", "内置 API 集成组"},
}

// CapabilityCatalog 返回能力清单（key/中文说明），供前端权限编辑器渲染。
func CapabilityCatalog() []struct{ Key, Desc string } {
	out := make([]struct{ Key, Desc string }, len(capabilities))
	copy(out, capabilities)
	return out
}

func allCaps() []string {
	out := make([]string, 0, len(capabilities))
	for _, c := range capabilities {
		out = append(out, c.Key)
	}
	return out
}

// Open 打开（或创建）数据库并建表、种子数据。
// ApplyPending 用 WebUI 恢复写入的 ros-center.db.pending 替换数据库文件。
// 必须在 Open 之前调用（进程未持有 SQLite 句柄时替换才安全）。
func ApplyPending(dataDir string) (bool, error) {
	path := datapath.Path(dataDir, "ros-center.db")
	pending := path + ".pending"
	if _, err := os.Stat(pending); err != nil {
		return false, nil
	}
	for _, suffix := range []string{"-wal", "-shm", "-journal"} {
		_ = os.Remove(path + suffix)
	}
	if err := os.Rename(pending, path); err != nil {
		return false, err
	}
	return true, nil
}

// convertAutoVacuum 把旧库（无 auto_vacuum）一次性转为 incremental：设置模式后
// VACUUM 按新模式重建文件并回收历史空闲页，最后截断 WAL。已是 incremental 时跳过。
func convertAutoVacuum(db *sql.DB) error {
	var mode int
	if err := db.QueryRow(`PRAGMA auto_vacuum`).Scan(&mode); err != nil {
		return err
	}
	if mode == 2 {
		return nil
	}
	if _, err := db.Exec(`PRAGMA auto_vacuum=INCREMENTAL`); err != nil {
		return err
	}
	if _, err := db.Exec(`VACUUM`); err != nil {
		return err
	}
	_, err := db.Exec(`PRAGMA wal_checkpoint(TRUNCATE)`)
	return err
}

func Open(cfg Config) (*DB, error) {
	if err := os.MkdirAll(cfg.DataDir, 0700); err != nil {
		return nil, err
	}
	if ok, err := ApplyPending(cfg.DataDir); err == nil && ok {
		log.Printf("[authdb] restored ros-center.db from pending backup")
	}
	path := datapath.Path(cfg.DataDir, "ros-center.db")
	dsn := fmt.Sprintf("file:%s?_pragma=journal_mode(WAL)&_pragma=auto_vacuum(INCREMENTAL)&_pragma=busy_timeout(5000)&_pragma=foreign_keys(1)&_pragma=synchronous(NORMAL)", path)
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(4)
	if err := db.Ping(); err != nil {
		db.Close()
		return nil, err
	}
	// 旧库一次性转 incremental 并回收历史空闲页；失败不阻断启动，下次再试。
	if cErr := convertAutoVacuum(db); cErr != nil {
		log.Printf("[authdb] auto_vacuum 转换失败（稍后重试）：%v", cErr)
	}
	d := &DB{path: path, db: db}
	d.key = cfg.Key
	if d.key == nil {
		var err error
		d.key, err = resolveKey(cfg.DataDir)
		if err != nil {
			db.Close()
			return nil, err
		}
	}
	if err := d.migrate(); err != nil {
		db.Close()
		return nil, err
	}
	return d, nil
}

func (d *DB) Close() error { return d.db.Close() }
func (d *DB) Path() string { return d.path }

func resolveKey(dataDir string) ([]byte, error) {
	if env := strings.TrimSpace(os.Getenv("ROS_CENTER_KEY")); env != "" {
		if len(env) == 64 {
			if b, err := hex.DecodeString(env); err == nil {
				return b, nil
			}
		}
		return deriveScrypt(env, "ros-center-credential-key-v1"), nil
	}
	fp := datapath.Path(dataDir, "secret.key")
	if raw, err := os.ReadFile(fp); err == nil {
		s := strings.TrimSpace(string(raw))
		if len(s) == 64 {
			if b, e := hex.DecodeString(s); e == nil {
				return b, nil
			}
		}
	}
	key := make([]byte, 32)
	if _, err := rand.Read(key); err != nil {
		return nil, err
	}
	if err := os.MkdirAll(filepath.Dir(fp), 0o700); err != nil {
		return nil, fmt.Errorf("mkdir for secret.key: %w", err)
	}
	if err := os.WriteFile(fp, []byte(hex.EncodeToString(key)+"\n"), 0600); err != nil {
		return nil, fmt.Errorf("write secret.key: %w (set ROS_CENTER_KEY)", err)
	}
	return key, nil
}

func deriveScrypt(pass, salt string) []byte {
	key, _ := scrypt.Key([]byte(pass), []byte(salt), 16384, 8, 1, 32)
	return key
}

func (d *DB) migrate() error {
	stmts := []string{
		`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
		`CREATE TABLE IF NOT EXISTS users (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			username TEXT NOT NULL UNIQUE,
			display_name TEXT NOT NULL DEFAULT '',
			salt TEXT NOT NULL, hash TEXT NOT NULL, pwd_params TEXT NOT NULL,
			totp_enc TEXT NOT NULL DEFAULT '', totp_enabled INTEGER NOT NULL DEFAULT 0,
			status TEXT NOT NULL DEFAULT 'active',
			failed_attempts INTEGER NOT NULL DEFAULT 0, locked_until INTEGER NOT NULL DEFAULT 0,
			created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, last_login_at INTEGER NOT NULL DEFAULT 0)`,
		`CREATE TABLE IF NOT EXISTS groups (
			id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE,
			is_system INTEGER NOT NULL DEFAULT 0, description TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL)`,
		`CREATE TABLE IF NOT EXISTS user_groups (
			user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
			PRIMARY KEY (user_id, group_id))`,
		`CREATE TABLE IF NOT EXISTS capabilities (key TEXT PRIMARY KEY, description TEXT NOT NULL DEFAULT '')`,
		`CREATE TABLE IF NOT EXISTS group_capabilities (
			group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
			cap_key TEXT NOT NULL REFERENCES capabilities(key) ON DELETE CASCADE,
			PRIMARY KEY (group_id, cap_key))`,
		`CREATE TABLE IF NOT EXISTS group_device_scope (
			group_id INTEGER PRIMARY KEY REFERENCES groups(id) ON DELETE CASCADE,
			scope TEXT NOT NULL DEFAULT 'all', devices TEXT NOT NULL DEFAULT '[]')`,
		`CREATE TABLE IF NOT EXISTS sessions (
			token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, revoked_at INTEGER NOT NULL DEFAULT 0,
			ip TEXT NOT NULL DEFAULT '', ua TEXT NOT NULL DEFAULT '')`,
		`CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id)`,
		`CREATE TABLE IF NOT EXISTS api_tokens (
			token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			name TEXT NOT NULL DEFAULT '', scopes TEXT NOT NULL DEFAULT '[]',
			created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL DEFAULT 0,
			last_used INTEGER NOT NULL DEFAULT 0, revoked_at INTEGER NOT NULL DEFAULT 0)`,
		`CREATE INDEX IF NOT EXISTS idx_tokens_user ON api_tokens(user_id)`,
		`CREATE TABLE IF NOT EXISTS auth_events (
			id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL,
			username TEXT NOT NULL DEFAULT '', event TEXT NOT NULL,
			ip TEXT NOT NULL DEFAULT '', detail TEXT NOT NULL DEFAULT '{}')`,
		`CREATE INDEX IF NOT EXISTS idx_events_ts ON auth_events(ts)`,
		`CREATE TABLE IF NOT EXISTS notify_sent (
			key TEXT PRIMARY KEY, ts INTEGER NOT NULL)`,
		`CREATE INDEX IF NOT EXISTS idx_notify_sent_ts ON notify_sent(ts)`,
	}
	tx, err := d.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for _, s := range stmts {
		if _, err := tx.Exec(s); err != nil {
			return fmt.Errorf("schema: %w", err)
		}
	}
	now := time.Now().UnixMilli()
	for _, c := range capabilities {
		if _, err := tx.Exec(`INSERT OR IGNORE INTO capabilities(key,description) VALUES(?,?)`, c.Key, c.Desc); err != nil {
			return err
		}
	}
	for name, g := range builtinGroups {
		if _, err := tx.Exec(`INSERT OR IGNORE INTO groups(name,is_system,description,created_at) VALUES(?,1,?,?)`, name, g.desc, now); err != nil {
			return err
		}
		var gid int64
		if err := tx.QueryRow(`SELECT id FROM groups WHERE name=?`, name).Scan(&gid); err != nil {
			return err
		}
		if _, err := tx.Exec(`INSERT OR IGNORE INTO group_device_scope(group_id,scope,devices) VALUES(?,?,'[]')`, gid, g.scope); err != nil {
			return err
		}
		for _, cap := range g.caps {
			if _, err := tx.Exec(`INSERT OR IGNORE INTO group_capabilities(group_id,cap_key) VALUES(?,?)`, gid, cap); err != nil {
				return err
			}
		}
	}
	if _, err := tx.Exec(`INSERT OR REPLACE INTO meta(key,value) VALUES('schema_version','1')`); err != nil {
		return err
	}
	return tx.Commit()
}

// ---------- 加密 ----------

var totpAAD = []byte("ros-center-auth-totp-v1")

func (d *DB) encrypt(plain string) (string, error) {
	if plain == "" {
		return "", nil
	}
	block, err := aes.NewCipher(d.key)
	if err != nil {
		return "", err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", err
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return "", err
	}
	sealed := gcm.Seal(nonce, nonce, []byte(plain), totpAAD)
	return "enc:v1:" + base64.RawURLEncoding.EncodeToString(sealed), nil
}

func (d *DB) decrypt(value string) string {
	if !strings.HasPrefix(value, "enc:v1:") {
		return ""
	}
	raw, err := base64.RawURLEncoding.DecodeString(strings.TrimPrefix(value, "enc:v1:"))
	if err != nil {
		return ""
	}
	block, err := aes.NewCipher(d.key)
	if err != nil {
		return ""
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil || len(raw) < gcm.NonceSize() {
		return ""
	}
	plain, err := gcm.Open(nil, raw[:gcm.NonceSize()], raw[gcm.NonceSize():], totpAAD)
	if err != nil {
		return ""
	}
	return string(plain)
}

// EncryptSecret / DecryptSecret 暴露通用字符串加解密，供需要安全落盘的模块使用
// （如通知渠道的 token / secret / webhook URL）。与 TOTP 使用同一把派生密钥与 AAD。
func (d *DB) EncryptSecret(plain string) (string, error) { return d.encrypt(plain) }
func (d *DB) DecryptSecret(value string) string          { return d.decrypt(value) }

// ---------- 用户 ----------

type User struct {
	ID             int64
	Username       string
	DisplayName    string
	Salt           string
	Hash           string
	PwdParams      string
	TotpEnabled    bool
	Status         string
	FailedAttempts int
	LockedUntil    int64
	CreatedAt      int64
}

type PwdParams struct {
	Algo   string `json:"algo"`
	N      int    `json:"N"`
	R      int    `json:"r"`
	P      int    `json:"p"`
	KeyLen int    `json:"keyLen"`
}

func DefaultPwdParams() PwdParams {
	return PwdParams{Algo: "scrypt", N: 16384, R: 8, P: 1, KeyLen: 32}
}

// HashPassword 按给定参数生成密码哈希（hex 编码）。
// HashPasswordWithSalt 用指定 salt 生成密码哈希。
func HashPasswordWithSalt(password, salt string, p PwdParams) string {
	if p.Algo == "" {
		p = DefaultPwdParams()
	}
	h, _ := scrypt.Key([]byte(password), []byte(salt), p.N, p.R, p.P, p.KeyLen)
	return hex.EncodeToString(h)
}

func (d *DB) userFromRow(row interface{ Scan(...any) error }) (*User, error) {
	var u User
	var totp int
	err := row.Scan(&u.ID, &u.Username, &u.DisplayName, &u.Salt, &u.Hash, &u.PwdParams,
		&totp, &u.Status, &u.FailedAttempts, &u.LockedUntil, &u.CreatedAt)
	if err != nil {
		return nil, err
	}
	u.TotpEnabled = totp != 0
	return &u, nil
}

const userCols = `id,username,display_name,salt,hash,pwd_params,totp_enabled,status,failed_attempts,locked_until,created_at`

func (d *DB) GetUser(username string) (*User, error) {
	return d.userFromRow(d.db.QueryRow(`SELECT `+userCols+` FROM users WHERE username=?`, username))
}

func (d *DB) ListUsers() ([]User, error) {
	rows, err := d.db.Query(`SELECT ` + userCols + ` FROM users ORDER BY id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []User
	for rows.Next() {
		u, err := d.userFromRow(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, *u)
	}
	return out, rows.Err()
}

// CreateUser 创建新用户。groups 为空时使用 viewer。
func (d *DB) CreateUser(username, hash, salt string, params PwdParams, groups []string, totpSecret string) (int64, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	tx, err := d.db.Begin()
	if err != nil {
		return 0, err
	}
	defer tx.Rollback()
	pj, _ := json.Marshal(params)
	totpEnc, err := d.encrypt(totpSecret)
	if err != nil {
		return 0, err
	}
	now := time.Now().UnixMilli()
	res, err := tx.Exec(`INSERT INTO users(username,display_name,salt,hash,pwd_params,totp_enc,totp_enabled,status,created_at,updated_at)
		VALUES(?,?,?,?,?,?,?,?,?,?)`, username, username, salt, hash, string(pj), totpEnc, boolInt(totpSecret != ""), "active", now, now)
	if err != nil {
		return 0, err
	}
	id, _ := res.LastInsertId()
	if len(groups) == 0 {
		groups = []string{"viewer"}
	}
	for _, g := range groups {
		var gid int64
		if err := tx.QueryRow(`SELECT id FROM groups WHERE name=?`, g).Scan(&gid); err == nil {
			tx.Exec(`INSERT OR IGNORE INTO user_groups(user_id,group_id) VALUES(?,?)`, id, gid)
		}
	}
	return id, tx.Commit()
}

func boolInt(b bool) int {
	if b {
		return 1
	}
	return 0
}

func (d *DB) UpdateUser(id int64, patch map[string]any) error {
	if len(patch) == 0 {
		return nil
	}
	var sets []string
	var args []any
	for k, v := range patch {
		switch k {
		case "hash", "salt", "status", "display_name", "failed_attempts", "locked_until", "last_login_at":
			sets = append(sets, k+"=?")
			args = append(args, v)
		case "pwdParams":
			sets = append(sets, "pwd_params=?")
			b, _ := json.Marshal(v)
			args = append(args, string(b))
		case "totpSecret":
			sets = append(sets, "totp_enc=?", "totp_enabled=?")
			enc, err := d.encrypt(fmt.Sprint(v))
			if err != nil {
				return err
			}
			args = append(args, enc, boolInt(fmt.Sprint(v) != ""))
		}
	}
	sets = append(sets, "updated_at=?")
	args = append(args, time.Now().UnixMilli(), id)
	_, err := d.db.Exec(`UPDATE users SET `+strings.Join(sets, ",")+` WHERE id=?`, args...)
	return err
}

// RenameUser 修改登录名；唯一约束由 users.username 保证。
func (d *DB) RenameUser(id int64, newName string) error {
	_, err := d.db.Exec(`UPDATE users SET username=?, updated_at=? WHERE id=?`, newName, time.Now().UnixMilli(), id)
	return err
}

func (d *DB) SetUserGroups(id int64, groups []string) error {
	tx, err := d.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.Exec(`DELETE FROM user_groups WHERE user_id=?`, id); err != nil {
		return err
	}
	for _, g := range groups {
		var gid int64
		if err := tx.QueryRow(`SELECT id FROM groups WHERE name=?`, g).Scan(&gid); err == nil {
			if _, err := tx.Exec(`INSERT INTO user_groups(user_id,group_id) VALUES(?,?)`, id, gid); err != nil {
				return err
			}
		}
	}
	return tx.Commit()
}

func (d *DB) GetTotpSecret(username string) string {
	var enc string
	if err := d.db.QueryRow(`SELECT totp_enc FROM users WHERE username=?`, username).Scan(&enc); err != nil {
		return ""
	}
	return d.decrypt(enc)
}

// CheckPassword 校验密码并支持 scrypt 参数演进。
func (d *DB) CheckPassword(username, password string) (bool, error) {
	u, err := d.GetUser(username)
	if err != nil || u.Status != "active" {
		return false, err
	}
	var p PwdParams
	json.Unmarshal([]byte(u.PwdParams), &p)
	if p.Algo == "" {
		p = DefaultPwdParams()
	}
	hash, err := scrypt.Key([]byte(password), []byte(u.Salt), p.N, p.R, p.P, p.KeyLen)
	if err != nil {
		return false, err
	}
	expect, err := hex.DecodeString(u.Hash)
	if err != nil {
		return false, err
	}
	return subtle.ConstantTimeCompare(hash, expect) == 1, nil
}

// ---------- 组与能力 ----------

type Group struct {
	ID           int64
	Name         string
	IsSystem     bool
	Description  string
	Capabilities []string
	Scope        string
	Devices      []string
}

func (d *DB) ListGroups() ([]Group, error) {
	rows, err := d.db.Query(`SELECT id,name,is_system,description FROM groups ORDER BY is_system DESC,id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Group
	for rows.Next() {
		var g Group
		var sys int
		if err := rows.Scan(&g.ID, &g.Name, &sys, &g.Description); err != nil {
			return nil, err
		}
		g.IsSystem = sys != 0
		g.Capabilities, _ = d.GroupCapabilities(g.Name)
		g.Scope, g.Devices, _ = d.GroupScope(g.Name)
		out = append(out, g)
	}
	return out, rows.Err()
}

func (d *DB) GroupCapabilities(name string) ([]string, error) {
	rows, err := d.db.Query(`SELECT gc.cap_key FROM group_capabilities gc JOIN groups g ON g.id=gc.group_id WHERE g.name=? ORDER BY gc.cap_key`, name)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var c string
		if err := rows.Scan(&c); err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

func (d *DB) GroupScope(name string) (string, []string, error) {
	var scope, devices string
	err := d.db.QueryRow(`SELECT s.scope,s.devices FROM group_device_scope s JOIN groups g ON g.id=s.group_id WHERE g.name=?`, name).Scan(&scope, &devices)
	if err != nil {
		return "all", nil, err
	}
	var list []string
	json.Unmarshal([]byte(devices), &list)
	return scope, list, nil
}

func (d *DB) SetGroupCapabilities(name string, caps []string) error {
	var gid int64
	if err := d.db.QueryRow(`SELECT id FROM groups WHERE name=?`, name).Scan(&gid); err != nil {
		return err
	}
	tx, err := d.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	tx.Exec(`DELETE FROM group_capabilities WHERE group_id=?`, gid)
	for _, c := range caps {
		tx.Exec(`INSERT OR IGNORE INTO group_capabilities(group_id,cap_key) VALUES(?,?)`, gid, c)
	}
	return tx.Commit()
}

func (d *DB) CreateGroup(name, desc string, caps []string, scope string, devices []string) (int64, error) {
	now := time.Now().UnixMilli()
	tx, err := d.db.Begin()
	if err != nil {
		return 0, err
	}
	defer tx.Rollback()
	res, err := tx.Exec(`INSERT INTO groups(name,is_system,description,created_at) VALUES(?,0,?,?)`, name, desc, now)
	if err != nil {
		return 0, err
	}
	id, _ := res.LastInsertId()
	b, _ := json.Marshal(devices)
	tx.Exec(`INSERT INTO group_device_scope(group_id,scope,devices) VALUES(?,?,?)`, id, scope, string(b))
	for _, c := range caps {
		tx.Exec(`INSERT OR IGNORE INTO group_capabilities(group_id,cap_key) VALUES(?,?)`, id, c)
	}
	return id, tx.Commit()
}

// DeleteGroupByName 按名称删除自定义组；内置组拒绝。
func (d *DB) DeleteGroupByName(name string) error {
	var id int64
	var sys int
	if err := d.db.QueryRow(`SELECT id,is_system FROM groups WHERE name=?`, name).Scan(&id, &sys); err != nil {
		return err
	}
	if sys != 0 {
		return errors.New("内置组不可删除 / built-in group cannot be deleted")
	}
	_, err := d.db.Exec(`DELETE FROM groups WHERE id=?`, id)
	return err
}

type Access struct {
	Groups      []string `json:"groups"`
	Caps        []string `json:"caps"`
	Devices     []string `json:"devices"` // nil 表示全部设备
	Role        string   `json:"role"`    // 兼容前端：admin/write/read
	TokenScopes []string `json:"-"`       // Bearer 令牌声明的 scopes；空表示会话/Basic，不做令牌收窄
}

// HasScope 判断令牌是否具备某项 scope。空 TokenScopes 表示非令牌身份（会话/Basic），不收窄。
func (a Access) HasScope(scope string) bool {
	if len(a.TokenScopes) == 0 {
		return true
	}
	for _, s := range a.TokenScopes {
		if s == scope {
			return true
		}
	}
	return false
}

// TokenAllows 判断令牌身份能否执行某能力操作：必须同时具备 api:use 与该能力。
// 会话/Basic（TokenScopes 为空）不受令牌收窄，返回 true。
func (a Access) TokenAllows(capability string) bool {
	if len(a.TokenScopes) == 0 {
		return true
	}
	return a.HasScope("api:use") && a.HasScope(capability)
}

// EffectiveAccess 汇总用户的能力与设备范围。
func (d *DB) EffectiveAccess(username string) Access {
	a := Access{Devices: []string{}}
	rows, err := d.db.Query(`SELECT g.name FROM user_groups ug JOIN users u ON u.id=ug.user_id JOIN groups g ON g.id=ug.group_id WHERE u.username=? ORDER BY g.id`, username)
	if err != nil {
		a.Role = "read"
		return a
	}
	var groups []string
	for rows.Next() {
		var g string
		if rows.Scan(&g) == nil {
			groups = append(groups, g)
		}
	}
	rows.Close()
	a.Groups = groups
	caps := map[string]bool{}
	allDevices := false
	scoped := map[string]bool{}
	for _, g := range groups {
		cs, _ := d.GroupCapabilities(g)
		for _, c := range cs {
			caps[c] = true
		}
		scope, devs, _ := d.GroupScope(g)
		if scope == "all" {
			allDevices = true
		}
		for _, dev := range devs {
			scoped[dev] = true
		}
	}
	for c := range caps {
		a.Caps = append(a.Caps, c)
	}
	sort.Strings(a.Caps)
	if allDevices {
		a.Devices = nil
	} else {
		for dev := range scoped {
			a.Devices = append(a.Devices, dev)
		}
		sort.Strings(a.Devices)
	}
	// 兼容前端三角色
	switch {
	case hasCap(caps, "users:manage") && hasCap(caps, "update:apply"):
		a.Role = "admin"
	case hasCap(caps, "config:write"):
		a.Role = "write"
	default:
		a.Role = "read"
	}
	return a
}

func hasCap(m map[string]bool, c string) bool { return m[c] }

// ---------- 会话 ----------

func TokenHash(token string) string {
	h := sha256.Sum256([]byte(token))
	return hex.EncodeToString(h[:])
}

func (d *DB) CreateSession(username, token string, ttl time.Duration, ip, ua string) error {
	u, err := d.GetUser(username)
	if err != nil {
		return err
	}
	now := time.Now().UnixMilli()
	_, err = d.db.Exec(`INSERT OR REPLACE INTO sessions(token_hash,user_id,created_at,expires_at,ip,ua) VALUES(?,?,?,?,?,?)`,
		TokenHash(token), u.ID, now, now+ttl.Milliseconds(), ip, ua)
	return err
}

type Session struct {
	Username  string
	UserID    int64
	ExpiresAt int64
}

func (d *DB) GetSession(token string) (*Session, error) {
	var s Session
	var revoked, expires, locked int64
	var status string
	err := d.db.QueryRow(`SELECT u.username,s.user_id,s.expires_at,s.revoked_at,u.status,u.locked_until
		FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=?`, TokenHash(token)).
		Scan(&s.Username, &s.UserID, &expires, &revoked, &status, &locked)
	if err != nil {
		return nil, err
	}
	if revoked != 0 || expires <= time.Now().UnixMilli() || status != "active" || locked > time.Now().UnixMilli() {
		return nil, errors.New("session invalid")
	}
	s.ExpiresAt = expires
	return &s, nil
}

func (d *DB) RevokeSession(token string) error {
	_, err := d.db.Exec(`UPDATE sessions SET revoked_at=? WHERE token_hash=? AND revoked_at=0`, time.Now().UnixMilli(), TokenHash(token))
	return err
}

func (d *DB) RevokeUserSessions(username string) (int64, error) {
	u, err := d.GetUser(username)
	if err != nil {
		return 0, err
	}
	res, err := d.db.Exec(`UPDATE sessions SET revoked_at=? WHERE user_id=? AND revoked_at=0`, time.Now().UnixMilli(), u.ID)
	if err != nil {
		return 0, err
	}
	return res.RowsAffected()
}

func (d *DB) PurgeExpired() {
	now := time.Now().UnixMilli()
	d.db.Exec(`DELETE FROM sessions WHERE expires_at<=? OR revoked_at>0`, now)
	d.db.Exec(`DELETE FROM api_tokens WHERE revoked_at>0 OR (expires_at>0 AND expires_at<=?)`, now)
}

// ---------- 登录失败退避 ----------

func (d *DB) RecordFailure(username string) (locked bool, err error) {
	u, err := d.GetUser(username)
	if err != nil {
		return false, err
	}
	n := u.FailedAttempts + 1
	var until int64
	if n >= 5 {
		// 5 次后指数退避：30s, 60s, 120s, 300s 封顶
		secs := int64(30)
		for i := 5; i < n && secs < 300; i++ {
			secs *= 2
		}
		if secs > 300 {
			secs = 300
		}
		until = time.Now().UnixMilli() + secs*1000
		n = 0
	}
	err = d.UpdateUser(u.ID, map[string]any{"failed_attempts": n, "locked_until": until})
	return until > 0, err
}

func (d *DB) ResetFailures(username string) {
	u, err := d.GetUser(username)
	if err == nil {
		d.UpdateUser(u.ID, map[string]any{"failed_attempts": 0, "locked_until": 0, "last_login_at": time.Now().UnixMilli()})
	}
}

func (d *DB) IsLocked(username string) bool {
	u, err := d.GetUser(username)
	return err == nil && u.LockedUntil > time.Now().UnixMilli()
}

// ---------- API Token ----------

func (d *DB) CreateApiToken(username, token, name string, scopes []string, expiresAt int64) error {
	u, err := d.GetUser(username)
	if err != nil {
		return err
	}
	b, _ := json.Marshal(scopes)
	_, err = d.db.Exec(`INSERT INTO api_tokens(token_hash,user_id,name,scopes,created_at,expires_at) VALUES(?,?,?,?,?,?)`,
		TokenHash(token), u.ID, name, string(b), time.Now().UnixMilli(), expiresAt)
	return err
}

type ApiToken struct {
	Username string
	Scopes   []string
	Name     string
}

func (d *DB) GetApiToken(token string) (*ApiToken, error) {
	var t ApiToken
	var scopes, status string
	var revoked, expires int64
	err := d.db.QueryRow(`SELECT a.scopes,a.name,a.revoked_at,a.expires_at,u.username,u.status
		FROM api_tokens a JOIN users u ON u.id=a.user_id WHERE a.token_hash=?`, TokenHash(token)).
		Scan(&scopes, &t.Name, &revoked, &expires, &t.Username, &status)
	if err != nil {
		return nil, err
	}
	if revoked != 0 || (expires > 0 && expires <= time.Now().UnixMilli()) || status != "active" {
		return nil, errors.New("token invalid")
	}
	json.Unmarshal([]byte(scopes), &t.Scopes)
	d.db.Exec(`UPDATE api_tokens SET last_used=? WHERE token_hash=?`, time.Now().UnixMilli(), TokenHash(token))
	return &t, nil
}

func (d *DB) RevokeApiToken(prefix string) bool {
	rows, err := d.db.Query(`SELECT token_hash FROM api_tokens`)
	if err != nil {
		return false
	}
	defer rows.Close()
	for rows.Next() {
		var h string
		if rows.Scan(&h) == nil && strings.HasPrefix(h, prefix) {
			d.db.Exec(`UPDATE api_tokens SET revoked_at=? WHERE token_hash=?`, time.Now().UnixMilli(), h)
			return true
		}
	}
	return false
}

func (d *DB) ListApiTokens(username string) ([]map[string]any, error) {
	u, err := d.GetUser(username)
	if err != nil {
		return nil, err
	}
	rows, err := d.db.Query(`SELECT token_hash,name,scopes,created_at,expires_at,last_used,revoked_at FROM api_tokens WHERE user_id=? ORDER BY created_at DESC`, u.ID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []map[string]any
	for rows.Next() {
		var h, name, scopes string
		var created, expires, last, revoked int64
		if err := rows.Scan(&h, &name, &scopes, &created, &expires, &last, &revoked); err != nil {
			return nil, err
		}
		var sl []string
		json.Unmarshal([]byte(scopes), &sl)
		out = append(out, map[string]any{
			"prefix": h[:8], "name": name, "scopes": sl, "createdAt": created,
			"expiresAt": expires, "lastUsed": last, "revoked": revoked != 0,
		})
	}
	return out, rows.Err()
}

// ---------- 审计 ----------

func (d *DB) RecordEvent(event, username, ip string, detail any) {
	b, _ := json.Marshal(detail)
	d.db.Exec(`INSERT INTO auth_events(ts,username,event,ip,detail) VALUES(?,?,?,?,?)`,
		time.Now().UnixMilli(), username, event, ip, string(b))
}

func (d *DB) ListEvents(limit, offset int) ([]map[string]any, error) {
	if limit <= 0 || limit > 1000 {
		limit = 100
	}
	rows, err := d.db.Query(`SELECT id,ts,username,event,ip,detail FROM auth_events ORDER BY id DESC LIMIT ? OFFSET ?`, limit, offset)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []map[string]any
	for rows.Next() {
		var id, ts int64
		var username, event, ip, detail string
		if err := rows.Scan(&id, &ts, &username, &event, &ip, &detail); err != nil {
			return nil, err
		}
		var det any
		json.Unmarshal([]byte(detail), &det)
		out = append(out, map[string]any{"id": id, "ts": ts, "username": username, "event": event, "ip": ip, "detail": det})
	}
	return out, rows.Err()
}

// ---------- 通知去重（从 notify.json 迁出，避免大 JSON 反复解析） ----------

// NotifySentLoad 读取全部去重记录。limit<=0 表示不限。
func (d *DB) NotifySentLoad(limit int) map[string]int64 {
	out := map[string]int64{}
	q := `SELECT key,ts FROM notify_sent ORDER BY ts DESC`
	if limit > 0 {
		q += ` LIMIT ?`
	}
	var rows *sql.Rows
	var err error
	if limit > 0 {
		rows, err = d.db.Query(q, limit)
	} else {
		rows, err = d.db.Query(q)
	}
	if err != nil {
		return out
	}
	defer rows.Close()
	for rows.Next() {
		var k string
		var ts int64
		if rows.Scan(&k, &ts) == nil {
			out[k] = ts
		}
	}
	return out
}

// NotifySentSet 写入/更新一条去重记录。
func (d *DB) NotifySentSet(key string, ts int64) error {
	_, err := d.db.Exec(`INSERT INTO notify_sent(key,ts) VALUES(?,?)
		ON CONFLICT(key) DO UPDATE SET ts=excluded.ts`, key, ts)
	return err
}

// NotifySentHas 判断某 key 是否在去重表内（含时间戳）。
func (d *DB) NotifySentHas(key string) (int64, bool) {
	var ts int64
	if err := d.db.QueryRow(`SELECT ts FROM notify_sent WHERE key=?`, key).Scan(&ts); err != nil {
		return 0, false
	}
	return ts, true
}

// NotifySentClear 清空全部去重记录。
func (d *DB) NotifySentClear() error {
	_, err := d.db.Exec(`DELETE FROM notify_sent`)
	return err
}

// NotifySentPrune 清理超过 7 天的记录，并把总量压到 keepMax 条以内（保留最新的）。
// 返回删除的行数，供调用方记录日志。
func (d *DB) NotifySentPrune(before int64, keepMax int) int64 {
	if keepMax <= 0 {
		keepMax = 2000
	}
	res, err := d.db.Exec(`DELETE FROM notify_sent WHERE ts < ? OR key NOT IN (
		SELECT key FROM notify_sent ORDER BY ts DESC LIMIT ?)`, before, keepMax)
	if err != nil {
		return 0
	}
	n, _ := res.RowsAffected()
	return n
}

// ---------- 迁移 ----------

// MigrateFromAuthJSON 从旧 auth.json 导入用户；返回导入数量。
func (d *DB) MigrateFromAuthJSON(path string) (int, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return 0, err
	}
	var cfg struct {
		Disabled bool `json:"disabled"`
		Users    []struct {
			User    string `json:"user"`
			Salt    string `json:"salt"`
			Hash    string `json:"hash"`
			Role    string `json:"role"`
			Created int64  `json:"createdAt"`
		} `json:"users"`
		User      string `json:"user"`
		Salt      string `json:"salt"`
		Hash      string `json:"hash"`
		TwoFactor *struct {
			Enabled bool   `json:"enabled"`
			Secret  string `json:"secret"`
			User    string `json:"user"`
		} `json:"twoFactor"`
	}
	if err := json.Unmarshal(raw, &cfg); err != nil {
		return 0, err
	}
	if cfg.Disabled {
		return 0, nil
	}
	users := cfg.Users
	if len(users) == 0 && cfg.User != "" {
		users = []struct {
			User    string `json:"user"`
			Salt    string `json:"salt"`
			Hash    string `json:"hash"`
			Role    string `json:"role"`
			Created int64  `json:"createdAt"`
		}{{cfg.User, cfg.Salt, cfg.Hash, "admin", 0}}
	}
	roleGroup := map[string]string{"admin": "admin", "write": "operator", "read": "viewer"}
	count := 0
	for _, u := range users {
		if u.User == "" || u.Salt == "" || u.Hash == "" {
			continue
		}
		if _, err := d.GetUser(u.User); err == nil {
			continue
		}
		g := roleGroup[u.Role]
		if g == "" {
			g = "admin"
		}
		if _, err := d.CreateUser(u.User, u.Hash, u.Salt, DefaultPwdParams(), []string{g}, ""); err == nil {
			count++
		}
	}
	if cfg.TwoFactor != nil && cfg.TwoFactor.Enabled && cfg.TwoFactor.Secret != "" {
		target := cfg.TwoFactor.User
		if _, err := d.GetUser(target); err != nil {
			target = ""
			all, _ := d.ListUsers()
			for _, u := range all {
				for _, g := range d.EffectiveAccess(u.Username).Groups {
					if g == "admin" {
						target = u.Username
						break
					}
				}
				if target != "" {
					break
				}
			}
		}
		if u, err := d.GetUser(target); err == nil {
			d.UpdateUser(u.ID, map[string]any{"totpSecret": cfg.TwoFactor.Secret})
			d.RecordEvent("migrate.totp", target, "", map[string]any{"from": "auth.json"})
		}
	}
	d.RecordEvent("migrate.authjson", "", "", map[string]any{"users": count})
	return count, nil
}

// ---------- 备份 ----------

// Snapshot 用 VACUUM INTO 生成一致性快照。
func (d *DB) Snapshot(dest string) error {
	_, err := d.db.Exec(fmt.Sprintf("VACUUM INTO '%s'", strings.ReplaceAll(dest, "'", "''")))
	return err
}

// ---------- meta ----------

func (d *DB) GetMeta(key string) string {
	var v string
	if err := d.db.QueryRow(`SELECT value FROM meta WHERE key=?`, key).Scan(&v); err != nil {
		return ""
	}
	return v
}

// RenameDevice 把授权范围（group_device_scope.devices）里的设备 ID 从 old 改为 new。
func (d *DB) RenameDevice(old, new string) error {
	if old == "" || new == "" || old == new {
		return nil
	}
	rows, err := d.db.Query(`SELECT group_id, devices FROM group_device_scope`)
	if err != nil {
		return err
	}
	type upd struct {
		id   int64
		devs string
	}
	var updates []upd
	for rows.Next() {
		var id int64
		var raw string
		if rows.Scan(&id, &raw) != nil {
			continue
		}
		var ids []string
		if json.Unmarshal([]byte(raw), &ids) != nil {
			continue
		}
		changed := false
		for i, v := range ids {
			if v == old {
				ids[i] = new
				changed = true
			}
		}
		if changed {
			b, _ := json.Marshal(ids)
			updates = append(updates, upd{id: id, devs: string(b)})
		}
	}
	rows.Close()
	tx, err := d.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for _, u := range updates {
		tx.Exec(`UPDATE group_device_scope SET devices=? WHERE group_id=?`, u.devs, u.id)
	}
	return tx.Commit()
}
