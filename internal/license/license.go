// Package license 提供离线可验证的商业授权：Ed25519 签名 + 机器码绑定 + 套餐分级。
//
// 设计要点：
//   - 私钥只在签发方（cmd/license-tool）手中，程序内只编译公钥，无法伪造 license。
//   - 机器码取数据卷内的持久 ID（secret/machine-id），重建容器/升级镜像都不变。
//   - 未授权时由 api 层拦在登录页，只允许访问 health 与 license 相关端点。
//   - 应急开关需 ROS_LICENSE_OFF=1 且数据卷内存在 secret/license-off.allow 标记文件；
//     双条件避免仅凭一个环境变量就绕过门禁，同时保留部署者把自己解锁的能力。
package license

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	// machineIDFile 机器码持久文件，位于数据卷 secret/ 子目录。
	machineIDFile = "secret/machine-id"
	// licenseFile 已激活的 license 文本，同样位于 secret/ 子目录。
	licenseFile = "secret/license.txt"
	// licenseOffAllowFile 应急关闭门禁的二次确认标记，必须由部署者在数据卷内创建。
	licenseOffAllowFile = "secret/license-off.allow"
)

// 套餐等级。tier 决定 capability 上限，见 TierCaps。
const (
	TierStandard   = "standard"   // 标准版：日常运维，不含用户管理/密钥/审计/系统更新
	TierPro        = "pro"        // 专业版：全部能力
	TierEnterprise = "enterprise" // 企业版：全部能力（预留多站点等扩展）
)

// 状态原因（供前端展示与排查）。
const (
	ReasonOK              = ""
	ReasonDisabled        = "disabled"         // 应急开关关闭了门禁
	ReasonMissing         = "missing"          // 无 license 文件
	ReasonMalformed       = "malformed"        // 文本格式错误
	ReasonBadSignature    = "bad_signature"    // 签名无效或被篡改
	ReasonMachineMismatch = "machine_mismatch" // 机器码不匹配
	ReasonExpired         = "expired"          // 已过期
	ReasonUnsupported     = "unsupported"      // 未知套餐
)

// Payload 是 license 明文内容（会被签名）。
type Payload struct {
	V    int    `json:"v"`              // 格式版本，当前 1
	MID  string `json:"mid"`            // 绑定的机器码
	Tier string `json:"tier"`           // 套餐等级
	Exp  string `json:"exp"`            // 到期日 YYYY-MM-DD（含当日）
	Iat  int64  `json:"iat"`            // 签发时间 unix 秒
	Note string `json:"note,omitempty"` // 备注（客户名等）
}

// Status 是对外暴露的授权状态。
type Status struct {
	Licensed        bool   `json:"licensed"`
	MachineID       string `json:"machineId"`
	Tier            string `json:"tier,omitempty"`
	Expire          string `json:"expire,omitempty"`
	Reason          string `json:"reason,omitempty"`
	Note            string `json:"note,omitempty"`
	Required        bool   `json:"required"` // 门禁是否启用（应急开关关闭时为 false）
	Error           string `json:"error,omitempty"`
	LicenseRequired bool   `json:"licenseRequired,omitempty"` // 未授权拒绝标记，供前端识别
}

// Manager 持有机器码与授权状态，线程安全（激活时写盘 + 更新内存）。
type Manager struct {
	mu        sync.RWMutex
	dataDir   string
	pub       ed25519.PublicKey
	machineID string
	required  bool // 门禁是否启用；应急开关生效时为 false
	status    Status
}

// emergencyOff 判断应急关闭是否生效：环境变量 + 数据卷标记文件双条件。
// 标记文件必须由能写数据卷的部署者创建，避免公开源码后仅凭 env 即可关闭门禁。
func emergencyOff(dataDir string) bool {
	if os.Getenv("ROS_LICENSE_OFF") != "1" {
		return false
	}
	st, err := os.Stat(filepath.Join(dataDir, "secret", filepath.Base(licenseOffAllowFile)))
	return err == nil && !st.IsDir()
}

// New 加载或创建机器码，并读取校验已有 license。
// 应急开关生效时门禁关闭，所有请求视为已授权（保底解锁）。
func New(dataDir string, pub ed25519.PublicKey) (*Manager, error) {
	if len(pub) != ed25519.PublicKeySize {
		return nil, errors.New("license: invalid public key size")
	}
	if dataDir == "" {
		dataDir = "/app/data"
	}
	secretDir := filepath.Join(dataDir, "secret")
	if err := os.MkdirAll(secretDir, 0o700); err != nil {
		return nil, fmt.Errorf("license: create secret dir: %w", err)
	}

	m := &Manager{dataDir: dataDir, pub: pub, required: !emergencyOff(dataDir)}
	mid, err := loadOrCreateMachineID(filepath.Join(secretDir, filepath.Base(machineIDFile)))
	if err != nil {
		return nil, err
	}
	m.machineID = mid
	m.status = Status{MachineID: mid, Required: m.required}

	if !m.required {
		m.status.Licensed = true
		m.status.Tier = TierPro
		m.status.Reason = ReasonDisabled
		return m, nil
	}

	raw, err := os.ReadFile(filepath.Join(secretDir, filepath.Base(licenseFile)))
	if err != nil || len(strings.TrimSpace(string(raw))) == 0 {
		m.status.Reason = ReasonMissing
		return m, nil
	}
	st, _ := m.verify(string(raw))
	m.status = st
	m.status.MachineID = mid
	m.status.Required = true
	return m, nil
}

// loadOrCreateMachineID 读取持久机器码；不存在则生成随机 ID 并写盘。
func loadOrCreateMachineID(path string) (string, error) {
	if b, err := os.ReadFile(path); err == nil {
		if id := strings.TrimSpace(string(b)); id != "" {
			return id, nil
		}
	}
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		return "", fmt.Errorf("license: generate machine id: %w", err)
	}
	id := "RC-" + strings.ToUpper(hex.EncodeToString(b))
	if err := os.WriteFile(path, []byte(id+"\n"), 0o600); err != nil {
		return "", fmt.Errorf("license: write machine id: %w", err)
	}
	return id, nil
}

// Status 返回当前授权状态副本。
func (m *Manager) Status() Status {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.status
}

// MachineID 返回机器码。
func (m *Manager) MachineID() string {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.machineID
}

// Required 返回门禁是否启用。
func (m *Manager) Required() bool {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.required
}

// Activate 校验并激活 license 文本。成功时写入数据卷（原子替换）并更新内存状态。
func (m *Manager) Activate(text string) (Status, error) {
	if !m.required {
		return m.Status(), nil
	}
	st, _ := m.verify(text)
	if !st.Licensed {
		return st, fmt.Errorf("license: %s", st.Reason)
	}
	secretDir := filepath.Join(m.dataDir, "secret")
	tmp := filepath.Join(secretDir, ".license.tmp")
	if err := os.WriteFile(tmp, []byte(strings.TrimSpace(text)+"\n"), 0o600); err != nil {
		return st, fmt.Errorf("license: write temp: %w", err)
	}
	if err := os.Rename(tmp, filepath.Join(secretDir, filepath.Base(licenseFile))); err != nil {
		_ = os.Remove(tmp)
		return st, fmt.Errorf("license: commit: %w", err)
	}
	m.mu.Lock()
	m.status = st
	m.mu.Unlock()
	return st, nil
}

// verify 校验 license 文本，返回状态与明文（失败时 p 为 nil）。
func (m *Manager) verify(text string) (Status, *Payload) {
	st := Status{MachineID: m.machineID, Required: m.required}
	text = strings.TrimSpace(text)
	parts := strings.Split(text, ".")
	if len(parts) != 2 {
		st.Reason = ReasonMalformed
		return st, nil
	}
	payloadBytes, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		st.Reason = ReasonMalformed
		return st, nil
	}
	sig, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil || len(sig) != ed25519.SignatureSize {
		st.Reason = ReasonMalformed
		return st, nil
	}
	if !ed25519.Verify(m.pub, payloadBytes, sig) {
		st.Reason = ReasonBadSignature
		return st, nil
	}
	var p Payload
	if err := json.Unmarshal(payloadBytes, &p); err != nil || p.V != 1 {
		st.Reason = ReasonMalformed
		return st, nil
	}
	if p.MID != m.machineID {
		st.Reason = ReasonMachineMismatch
		return st, nil
	}
	if _, ok := TierCaps(p.Tier); !ok {
		st.Reason = ReasonUnsupported
		return st, nil
	}
	if p.Exp != "" {
		// 到期日按部署环境的本地时区解释（容器 TZ），避免 UTC 午夜解析导致
		// 东八区等时区把有效期整体推迟数小时。
		exp, err := time.ParseInLocation("2006-01-02", p.Exp, time.Local)
		if err != nil {
			st.Reason = ReasonMalformed
			return st, nil
		}
		// 到期日含当日：当天 23:59:59 之前都有效。
		if time.Now().After(exp.Add(24*time.Hour - time.Nanosecond)) {
			st.Reason = ReasonExpired
			st.Tier = p.Tier
			st.Expire = p.Exp
			st.Note = p.Note
			return st, nil
		}
	}
	st.Licensed = true
	st.Reason = ReasonOK
	st.Tier = p.Tier
	st.Expire = p.Exp
	st.Note = p.Note
	return st, &p
}

// TierCaps 返回套餐允许的能力集合（返回副本，防止调用方篡改）。
// 第二返回值为 false 表示未知套餐。
func TierCaps(tier string) (map[string]bool, bool) {
	var caps []string
	switch tier {
	case TierStandard:
		caps = []string{
			"view", "config:write", "device:manage", "device:reboot",
			"device:backup", "logs:view", "quicksetup:apply", "api:use",
			"family:avatar", "notify:dispatch",
		}
	case TierPro, TierEnterprise:
		caps = []string{
			"view", "config:write", "device:manage", "device:reboot",
			"device:backup", "logs:view", "audit:view", "secrets:view",
			"users:manage", "update:apply", "quicksetup:apply", "api:use",
			"family:avatar", "notify:dispatch",
		}
	default:
		return nil, false
	}
	out := make(map[string]bool, len(caps))
	for _, c := range caps {
		out[c] = true
	}
	return out, true
}

// FilterCaps 按当前套餐裁剪能力集合。门禁关闭或套餐未知时不裁剪（避免误伤）。
func (m *Manager) FilterCaps(caps []string) []string {
	m.mu.RLock()
	st := m.status
	m.mu.RUnlock()
	if !st.Licensed || !st.Required {
		return caps
	}
	allowed, ok := TierCaps(st.Tier)
	if !ok {
		return caps
	}
	out := make([]string, 0, len(caps))
	for _, c := range caps {
		if allowed[c] {
			out = append(out, c)
		}
	}
	sort.Strings(out)
	return out
}

// Fingerprint 返回公钥指纹（前 8 字节 hex），便于核对签发方。
func Fingerprint(pub ed25519.PublicKey) string {
	s := sha256.Sum256(pub)
	return strings.ToUpper(hex.EncodeToString(s[:8]))
}
