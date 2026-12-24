// Package license 提供离线可验证的商业授权：Ed25519 签名 + 机器码绑定 + 套餐分级。
//
// 设计要点：
//   - 私钥只在签发方（cmd/license-tool / cmd/license-server）手中，程序内只编译公钥，无法伪造 license。
//   - 机器码取数据卷内的持久 ID（secret/machine-id），重建容器/升级镜像都不变。
//   - 未授权时由 api 层拦在登录页，只允许访问 health 与 license 相关端点。
//   - 所有启用路径都必须经过签名校验：不存在环境变量/标记文件形式的内置后门；
//     内部测试与自用环境由签发方签发 internal 套餐 license，与正式授权走同一套验签。
//   - 机器码附带运行环境软绑定（secret/host-sig）：仅用于提示克隆/迁移异常，不硬锁，
//     避免容器重建或正常迁移误伤授权。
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
	// hostSigFile 运行环境软绑定记录（机器码 + 首次生成时的主机特征摘要）。
	hostSigFile = "secret/host-sig"
	// PayloadVersion 当前签发的许可载荷版本；旧版 V=1 且无 version/caps 的 token 继续兼容。
	PayloadVersion = 2
)

// 套餐等级。tier 决定 capability 上限，见 TierCaps。
const (
	TierStandard   = "standard"   // 标准版：日常运维，不含用户管理/密钥/审计/系统更新
	TierPro        = "pro"        // 专业版：全部能力
	TierEnterprise = "enterprise" // 企业版：全部能力（预留多站点等扩展）
	TierInternal   = "internal"   // 内部/自用/测试：全部能力，由签发方正式签名，替代二进制后门
)

// 状态原因（供前端展示与排查）。
const (
	ReasonOK              = ""
	ReasonDisabled        = "disabled"         // 未接入 Manager（开发/测试构建），门禁不适用
	ReasonMissing         = "missing"          // 无 license 文件
	ReasonMalformed       = "malformed"        // 文本格式错误
	ReasonBadSignature    = "bad_signature"    // 签名无效或被篡改
	ReasonMachineMismatch = "machine_mismatch" // 机器码不匹配
	ReasonExpired         = "expired"          // 已过期
	ReasonUnsupported     = "unsupported"      // 未知套餐
)

// Payload 是 license 明文内容（会被签名）。
type Payload struct {
	V    int      `json:"v"`              // 格式版本，固定 1（token 结构版本）
	Ver  int      `json:"ver,omitempty"`  // 许可版本，当前 PayloadVersion；0 视为 1
	MID  string   `json:"mid"`            // 绑定的机器码
	Tier string   `json:"tier"`           // 套餐等级
	Exp  string   `json:"exp"`            // 到期日 YYYY-MM-DD（含当日，空为永久）
	Iat  int64    `json:"iat"`            // 签发时间 unix 秒
	Note string   `json:"note,omitempty"` // 备注（客户名等）
	Caps []string `json:"caps,omitempty"` // 可选能力位白名单；为空时按套餐默认
}

// Status 是对外暴露的授权状态。
type Status struct {
	Licensed        bool     `json:"licensed"`
	MachineID       string   `json:"machineId"`
	Tier            string   `json:"tier,omitempty"`
	Expire          string   `json:"expire,omitempty"`
	Reason          string   `json:"reason,omitempty"`
	Note            string   `json:"note,omitempty"`
	Version         int      `json:"version,omitempty"`
	Caps            []string `json:"caps,omitempty"`
	Required        bool     `json:"required"`              // 门禁是否启用（接入 Manager 后恒为 true）
	HostChanged     bool     `json:"hostChanged,omitempty"` // 运行环境与首次生成机器码时不同（软绑定提示）
	Error           string   `json:"error,omitempty"`
	LicenseRequired bool     `json:"licenseRequired,omitempty"` // 未授权拒绝标记，供前端识别
}

// hostBinding 记录首次生成机器码时的环境指纹，用于克隆/迁移提示。
type hostBinding struct {
	MID string `json:"mid"`
	Sig string `json:"sig"`
}

// Manager 持有机器码与授权状态，线程安全（激活时写盘 + 更新内存）。
type Manager struct {
	mu          sync.RWMutex
	dataDir     string
	pub         ed25519.PublicKey
	machineID   string
	required    bool // 接入 Manager 后恒为 true
	hostChanged bool // 运行环境软绑定变化提示
	statSig     string
	expireAt    time.Time // 当前已激活 license 的到期时刻（含当日）；零值表示永久或未激活
	nowFn       func() time.Time // 仅用于测试注入时钟；nil 时使用 time.Now
	status      Status
}

func (m *Manager) now() time.Time {
	if m.nowFn != nil {
		return m.nowFn()
	}
	return time.Now()
}

// New 加载或创建机器码，读取校验已有 license，并建立运行环境软绑定。
// 门禁始终启用；任何合法启用路径都必须提供有效签名 license。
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

	m := &Manager{dataDir: dataDir, pub: pub, required: true}
	midPath := filepath.Join(secretDir, filepath.Base(machineIDFile))
	mid, err := loadOrCreateMachineID(midPath)
	if err != nil {
		return nil, err
	}
	m.machineID = mid
	m.hostChanged = ensureHostBinding(dataDir, secretDir, mid)
	m.status = Status{MachineID: mid, Required: true, HostChanged: m.hostChanged}

	raw, err := os.ReadFile(filepath.Join(secretDir, filepath.Base(licenseFile)))
	if err != nil || len(strings.TrimSpace(string(raw))) == 0 {
		m.status.Reason = ReasonMissing
		return m, nil
	}
	st, _ := m.verify(string(raw))
	st.MachineID = mid
	st.Required = true
	st.HostChanged = m.hostChanged
	m.status = st
	m.statSig = statSignature(filepath.Join(secretDir, filepath.Base(licenseFile)))
	m.expireAt = expiryOf(st)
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

// ensureHostBinding 首次记录机器码与主机特征；此后仅比对并报告变化，不阻断授权。
func ensureHostBinding(dataDir, secretDir, mid string) bool {
	path := filepath.Join(secretDir, filepath.Base(hostSigFile))
	cur := hostFingerprint(dataDir)
	if b, err := os.ReadFile(path); err == nil {
		var hb hostBinding
		if json.Unmarshal(b, &hb) == nil && hb.MID != "" {
			return hb.MID != mid || hb.Sig != cur
		}
	}
	// 绑定记录缺失（新部署或旧版本首次升级）：静默补写，避免误报。
	b, _ := json.Marshal(hostBinding{MID: mid, Sig: cur})
	_ = os.WriteFile(path, append(b, '\n'), 0o600)
	return false
}

// hostFingerprint 取数据卷绝对路径的摘要，仅作软绑定提示。
// 不纳入容器 hostname/MAC（重建容器必然变化），避免正常升级/重建误报；
// 与 host-sig 文件配套后，只复制 machine-id + license.txt 而不带绑定记录会触发提示。
// 该值绝不用于拒绝授权。
func hostFingerprint(dataDir string) string {
	absDir, err := filepath.Abs(dataDir)
	if err != nil {
		absDir = dataDir
	}
	sum := sha256.Sum256([]byte(absDir))
	return strings.ToUpper(hex.EncodeToString(sum[:8]))
}

// licenseExpiry 解析 YYYY-MM-DD 到期日，返回该日最后一纳秒（含当日）。
func licenseExpiry(exp string) (time.Time, error) {
	d, err := time.ParseInLocation("2006-01-02", exp, time.Local)
	if err != nil {
		return time.Time{}, err
	}
	return d.Add(24*time.Hour - time.Nanosecond), nil
}

// expiryOf 取当前授权状态对应的到期时刻；未激活或永久授权返回零值。
func expiryOf(st Status) time.Time {
	if !st.Licensed || st.Expire == "" {
		return time.Time{}
	}
	t, err := licenseExpiry(st.Expire)
	if err != nil {
		return time.Time{}
	}
	return t
}

func statSignature(path string) string {
	fi, err := os.Stat(path)
	if err != nil {
		return ""
	}
	return fmt.Sprintf("%d:%d", fi.Size(), fi.ModTime().UnixNano())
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

// CheckActive 执行二次校验点：除内存状态外，核对磁盘 license 文件是否仍有效。
// 文件未变化且未跨过到期日时不重复验签；文件被改动、删除或跨过到期日时立即同步状态。
func (m *Manager) CheckActive() bool {
	if m == nil {
		return true
	}
	path := filepath.Join(m.dataDir, "secret", filepath.Base(licenseFile))
	sig := statSignature(path)
	now := m.now()
	m.mu.RLock()
	same := m.status.Licensed && m.statSig == sig && sig != "" &&
		(m.expireAt.IsZero() || !now.After(m.expireAt))
	m.mu.RUnlock()
	if same {
		return true
	}
	if sig == "" {
		m.mu.Lock()
		if m.status.Licensed {
			m.status.Licensed = false
			m.status.Reason = ReasonMissing
			m.status.Caps = nil
		}
		m.statSig = ""
		m.expireAt = time.Time{}
		m.mu.Unlock()
		return false
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return false
	}
	st, _ := m.verify(string(raw))
	st.MachineID = m.machineID
	st.Required = true
	st.HostChanged = m.hostChanged
	m.mu.Lock()
	m.status = st
	m.statSig = sig
	m.expireAt = expiryOf(st)
	m.mu.Unlock()
	return st.Licensed
}

// Activate 校验并激活 license 文本。成功时写入数据卷（原子替换）并更新内存状态。
func (m *Manager) Activate(text string) (Status, error) {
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
	m.statSig = statSignature(filepath.Join(secretDir, filepath.Base(licenseFile)))
	m.expireAt = expiryOf(st)
	m.mu.Unlock()
	return st, nil
}

// verify 校验 license 文本，返回状态与明文（失败时 p 为 nil）。
func (m *Manager) verify(text string) (Status, *Payload) {
	st := Status{MachineID: m.machineID, Required: m.required, HostChanged: m.hostChanged}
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
	defaultCaps, ok := TierCaps(p.Tier)
	if !ok {
		st.Reason = ReasonUnsupported
		return st, nil
	}
	if p.Exp != "" {
		// 到期日按部署环境的本地时区解释（容器 TZ），避免 UTC 午夜解析导致
		// 东八区等时区把有效期整体推迟数小时。
		// 到期日含当日：当天 23:59:59 之前都有效。
		end, err := licenseExpiry(p.Exp)
		if err != nil {
			st.Reason = ReasonMalformed
			return st, nil
		}
		if m.now().After(end) {
			st.Reason = ReasonExpired
			st.Tier = p.Tier
			st.Expire = p.Exp
			st.Note = p.Note
			return st, nil
		}
	}
	ver := p.Ver
	if ver == 0 {
		ver = 1
	}
	st.Licensed = true
	st.Reason = ReasonOK
	st.Tier = p.Tier
	st.Expire = p.Exp
	st.Note = p.Note
	st.Version = ver
	st.Caps = effectiveCaps(p, defaultCaps)
	return st, &p
}

// effectiveCaps 计算 token 生效能力位：未指定时取套餐默认，指定时裁剪到套餐上限内。
func effectiveCaps(p Payload, defaultCaps map[string]bool) []string {
	if len(p.Caps) == 0 {
		out := make([]string, 0, len(defaultCaps))
		for c := range defaultCaps {
			out = append(out, c)
		}
		sort.Strings(out)
		return out
	}
	out := make([]string, 0, len(p.Caps))
	seen := map[string]bool{}
	for _, c := range p.Caps {
		if defaultCaps[c] && !seen[c] {
			seen[c] = true
			out = append(out, c)
		}
	}
	sort.Strings(out)
	return out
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
	case TierPro, TierEnterprise, TierInternal:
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

// FilterCaps 按当前套餐与 token 能力位裁剪能力集合。门禁未启用或套餐未知时不裁剪（避免误伤）。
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
	if len(st.Caps) > 0 {
		allowed = make(map[string]bool, len(st.Caps))
		for _, c := range st.Caps {
			allowed[c] = true
		}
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
