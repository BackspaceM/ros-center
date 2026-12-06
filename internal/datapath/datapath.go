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
)

// 分类子目录名（相对 DATA_DIR）。
const (
	DirConfig = "config" // 配置类：设备、拓扑、设置、策略、备份配置
	DirState  = "state"  // 运行状态：更新状态、备份状态、链路质量
	DirSecret = "secret" // 密钥：会话密钥、加密密钥、旧认证
)

// categories 逻辑文件名 → 分类子目录。未列出的文件保持原位（如 ros-center.db、catalog.json）。
var categories = map[string]string{
	// 配置类
	"devices.json":       DirConfig,
	"topology.json":      DirConfig,
	"settings.json":      DirConfig,
	"data-policy.json":   DirConfig,
	"backup-config.json": DirConfig,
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

// Migrate 启动时把根目录的旧文件移动到分类目录，保证升级不丢数据。
// 规则：仅当旧文件存在、新路径不存在时才移动；移动失败保留原文件，绝不覆盖。
// 返回被迁移的逻辑文件名列表（已排序，便于日志稳定）。
func Migrate(dataDir string) []string {
	var moved []string
	for name := range categories {
		old := LegacyPath(dataDir, name)
		info, err := os.Stat(old)
		if err != nil || info.IsDir() {
			continue
		}
		newPath := Path(dataDir, name)
		if _, err := os.Stat(newPath); err == nil {
			continue // 新位置已存在，说明迁移过或用户已放好，不覆盖
		}
		if err := os.MkdirAll(filepath.Dir(newPath), 0o700); err != nil {
			continue
		}
		if err := os.Rename(old, newPath); err == nil {
			moved = append(moved, name)
		}
	}
	sort.Strings(moved)
	return moved
}
