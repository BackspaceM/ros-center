// Package datapath 统一 DATA_DIR 下运行时数据文件的物理存放位置。
//
// 历史版本把所有 JSON / 密钥直接散放在数据卷根目录，文件一多就难以分辨。
// 本包提供两级能力：
//   - Path(name)：把「逻辑文件名」映射到分类子目录里的真实路径；
//   - Migrate(dir)：启动时把根目录里的旧文件平滑迁移到分类目录。
//
// 关键点：对上层（尤其备份/恢复）仍以扁平的逻辑文件名表示，只有本包知道
// 它落在哪个子目录，因此备份格式完全不变，老备份也能正常恢复。
package datapath

import (
	"os"
	"path/filepath"
	"sort"
	"strings"
)

// 分类子目录名（相对 DATA_DIR）。
const (
	DirConfig  = "config"  // 配置类：设备、拓扑、设置、策略、备份配置
	DirState   = "state"   // 运行状态：更新状态、备份状态、链路质量
	DirSecret  = "secret"  // 密钥：会话密钥、加密密钥、旧认证
	DirDB      = "db"      // SQLite 数据库及其 WAL/SHM  companion 文件
	DirArchive = "archive" // 一次性迁移后的旧文件归档（*.migrated）
)

// categories 逻辑文件名 → 分类子目录。未列出的文件保持原位（如 ros-center.db、catalog.json）。
var categories = map[string]string{
	// 配置类
	"devices.json":       DirConfig,
	"topology.json":      DirConfig,
	"settings.json":      DirConfig,
	"data-policy.json":   DirConfig,
	"backup-config.json": DirConfig,
	"usage.json":         DirConfig,
	// 运行状态类
	"backup-status.json":         DirState,
	"update-state.json":          DirState,
	"update.json":                DirState,
	"quality-netwatch.json":      DirState,
	"docker-update-pending.json": DirState,
	"docker-update-result.json":  DirState,
	"app-update-pending.json":    DirState,
	"app-update-result.json":     DirState,
	// 密钥类
	"session.secret": DirSecret,
	"secret.key":     DirSecret,
	"auth.json":      DirSecret,
	// SQLite 数据库：WAL/SHM/journal/pending 必须与主库同目录，统一归类。
	"ros-center.db":         DirDB,
	"ros-center.db-wal":     DirDB,
	"ros-center.db-shm":     DirDB,
	"ros-center.db-journal": DirDB,
	"metrics.db":            DirDB,
	"metrics.db-wal":        DirDB,
	"metrics.db-shm":        DirDB,
	"metrics.db-journal":    DirDB,
	"dpi.db":                DirDB,
	"dpi.db-wal":            DirDB,
	"dpi.db-shm":            DirDB,
	"dpi.db-journal":        DirDB,
	".backup-snapshot.db":   DirState,
}

// EnsureDirs 在进程启动时一次性创建所有分类子目录。
// 全新数据卷首次启动时目录为空，SQLite / 配置文件直接写分类路径会因父目录
// 不存在而失败（"unable to open database file"），必须在任何组件打开前建好。
func EnsureDirs(dataDir string) error {
	subs := []string{DirConfig, DirState, DirSecret, DirDB, DirArchive, "libraries", "icons", "asn"}
	for _, sub := range subs {
		if err := os.MkdirAll(filepath.Join(dataDir, sub), 0o700); err != nil {
			return err
		}
	}
	return nil
}

// Path 返回逻辑文件名在 dataDir 下的真实路径。
func Path(dataDir, name string) string {
	if sub, ok := categories[name]; ok {
		return filepath.Join(dataDir, sub, name)
	}
	return filepath.Join(dataDir, name)
}

// LegacyPath 返回旧版（根目录）路径，仅用于兼容读取与迁移。
func LegacyPath(dataDir, name string) string {
	return filepath.Join(dataDir, name)
}

// Read 读取逻辑文件：优先新路径，不存在时回退旧根目录路径（平滑兼容，避免迁移前升级丢数据）。
func Read(dataDir, name string) ([]byte, error) {
	b, err := os.ReadFile(Path(dataDir, name))
	if err == nil {
		return b, nil
	}
	if _, ok := categories[name]; ok {
		if b2, err2 := os.ReadFile(LegacyPath(dataDir, name)); err2 == nil {
			return b2, nil
		}
	}
	return nil, err
}

// Write 写逻辑文件到分类路径，并自动创建分类目录。
func Write(dataDir, name string, data []byte, perm os.FileMode) error {
	p := Path(dataDir, name)
	if sub, ok := categories[name]; ok {
		if err := os.MkdirAll(filepath.Join(dataDir, sub), 0o700); err != nil {
			return err
		}
	}
	return os.WriteFile(p, data, perm)
}

// Exists 判断逻辑文件在新路径或旧路径是否存在。
func Exists(dataDir, name string) bool {
	if _, err := os.Stat(Path(dataDir, name)); err == nil {
		return true
	}
	if _, ok := categories[name]; ok {
		if _, err := os.Stat(LegacyPath(dataDir, name)); err == nil {
			return true
		}
	}
	return false
}

// Remove 删除逻辑文件（新路径优先，旧路径也删）。
func Remove(dataDir, name string) {
	if _, ok := categories[name]; ok {
		_ = os.Remove(LegacyPath(dataDir, name))
	}
	_ = os.Remove(Path(dataDir, name))
}

// Rename 把逻辑文件改名（同一分类目录内），用于历史文件归档为 .migrated。
func Rename(dataDir, oldName, newName string) error {
	oldP := Path(dataDir, oldName)
	if _, err := os.Stat(oldP); err != nil {
		oldP = LegacyPath(dataDir, oldName)
	}
	return os.Rename(oldP, Path(dataDir, newName))
}

// moveLegacy 把根目录旧文件移动到分类目录；新位置已存在时不覆盖。
func moveLegacy(dataDir, name string) bool {
	old := LegacyPath(dataDir, name)
	newPath := Path(dataDir, name)
	if old == newPath {
		return false
	}
	info, err := os.Stat(old)
	if err != nil || info.IsDir() {
		return false
	}
	if _, err := os.Stat(newPath); err == nil {
		return false // 新位置已存在，说明迁移过或用户已放好，不覆盖
	}
	if err := os.MkdirAll(filepath.Dir(newPath), 0o700); err != nil {
		return false
	}
	return os.Rename(old, newPath) == nil
}

// Migrate 启动时把根目录的旧文件移动到分类目录，保证升级不丢数据。
// 规则：仅当旧文件存在、新路径不存在时才移动；移动失败保留原文件，绝不覆盖。
// 返回被迁移的逻辑文件名列表（已排序，便于日志稳定）。
func Migrate(dataDir string) []string {
	var moved []string
	for name := range categories {
		if moveLegacy(dataDir, name) {
			moved = append(moved, name)
		}
	}
	sort.Strings(moved)
	return moved
}

// MigrateDBFiles 在任何数据库被打开之前调用，把根目录的 SQLite 主库及 WAL/SHM
// 一起移进 db/。必须在打开 SQLite 句柄前执行，避免运行中搬动导致数据损坏。
func MigrateDBFiles(dataDir string) []string {
	var moved []string
	for name, dir := range categories {
		if dir != DirDB && name != "usage.json" {
			continue
		}
		if moveLegacy(dataDir, name) {
			moved = append(moved, name)
		}
	}
	sort.Strings(moved)
	return moved
}

// MigrateArchives 把散落在根目录和分类目录里的 *.migrated 归档统一放进 archive/。
func MigrateArchives(dataDir string) []string {
	dirs := []string{dataDir}
	for _, d := range []string{DirConfig, DirState, DirSecret, DirDB} {
		dirs = append(dirs, filepath.Join(dataDir, d))
	}
	var moved []string
	for _, dir := range dirs {
		entries, err := os.ReadDir(dir)
		if err != nil {
			continue
		}
		for _, e := range entries {
			if e.IsDir() || !strings.HasSuffix(e.Name(), ".migrated") {
				continue
			}
			if archiveOne(dataDir, filepath.Join(dir, e.Name())) {
				moved = append(moved, e.Name())
			}
		}
	}
	sort.Strings(moved)
	return moved
}

// Archive 把一次性迁移完成的旧文件放进 archive/，供主程序归档 auth.json / usage.json。
func Archive(dataDir, file string) bool { return archiveOne(dataDir, file) }

func archiveOne(dataDir, file string) bool {
	name := filepath.Base(file)
	dir := filepath.Join(dataDir, DirArchive)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return false
	}
	dst := filepath.Join(dir, name)
	if _, err := os.Stat(dst); err == nil {
		return false
	}
	return os.Rename(file, dst) == nil
}
