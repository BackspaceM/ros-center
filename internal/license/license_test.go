package license

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func testKeys(t *testing.T) (ed25519.PublicKey, ed25519.PrivateKey) {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	return pub, priv
}

func signToken(t *testing.T, priv ed25519.PrivateKey, p Payload) string {
	t.Helper()
	b, _ := json.Marshal(p)
	sig := ed25519.Sign(priv, b)
	return base64.RawURLEncoding.EncodeToString(b) + "." + base64.RawURLEncoding.EncodeToString(sig)
}

func newManager(t *testing.T, pub ed25519.PublicKey) (*Manager, string) {
	t.Helper()
	dir := t.TempDir()
	m, err := New(dir, pub)
	if err != nil {
		t.Fatal(err)
	}
	return m, dir
}

func validPayload(mid string) Payload {
	return Payload{
		V: 1, MID: mid, Tier: TierPro,
		Exp: time.Now().AddDate(1, 0, 0).Format("2006-01-02"),
		Iat: time.Now().Unix(), Note: "test",
	}
}

func TestMachineIDPersists(t *testing.T) {
	pub, _ := testKeys(t)
	m, dir := newManager(t, pub)
	id := m.MachineID()
	if !strings.HasPrefix(id, "RC-") {
		t.Fatalf("machine id should start with RC-: %s", id)
	}
	// 重新创建 Manager 应读取到同一机器码
	m2, err := New(dir, pub)
	if err != nil {
		t.Fatal(err)
	}
	if m2.MachineID() != id {
		t.Fatalf("machine id changed: %s -> %s", id, m2.MachineID())
	}
}

func TestActivateAndStatus(t *testing.T) {
	pub, priv := testKeys(t)
	m, _ := newManager(t, pub)
	st := m.Status()
	if st.Licensed || st.Reason != ReasonMissing {
		t.Fatalf("fresh manager should be unlicensed/missing: %+v", st)
	}
	token := signToken(t, priv, validPayload(m.MachineID()))
	st, err := m.Activate(token)
	if err != nil {
		t.Fatal(err)
	}
	if !st.Licensed || st.Tier != TierPro {
		t.Fatalf("activate failed: %+v", st)
	}
	if !m.Status().Licensed {
		t.Fatal("status should be licensed after activate")
	}
}

func TestActivatePersistsToDisk(t *testing.T) {
	pub, priv := testKeys(t)
	m, dir := newManager(t, pub)
	token := signToken(t, priv, validPayload(m.MachineID()))
	if _, err := m.Activate(token); err != nil {
		t.Fatal(err)
	}
	m2, err := New(dir, pub)
	if err != nil {
		t.Fatal(err)
	}
	if !m2.Status().Licensed {
		t.Fatalf("license not persisted: %+v", m2.Status())
	}
}

func TestBadSignature(t *testing.T) {
	pub, priv := testKeys(t)
	_, otherPriv := testKeys(t)
	m, _ := newManager(t, pub)
	token := signToken(t, otherPriv, validPayload(m.MachineID()))
	_ = priv
	st, err := m.Activate(token)
	if err == nil || st.Reason != ReasonBadSignature {
		t.Fatalf("expected bad_signature, got %+v err=%v", st, err)
	}
}

func TestMachineMismatch(t *testing.T) {
	pub, priv := testKeys(t)
	m, _ := newManager(t, pub)
	token := signToken(t, priv, validPayload("RC-WRONGMACHINE"))
	st, err := m.Activate(token)
	if err == nil || st.Reason != ReasonMachineMismatch {
		t.Fatalf("expected machine_mismatch, got %+v err=%v", st, err)
	}
}

func TestExpired(t *testing.T) {
	pub, priv := testKeys(t)
	m, _ := newManager(t, pub)
	p := validPayload(m.MachineID())
	p.Exp = time.Now().AddDate(0, 0, -1).Format("2006-01-02")
	st, err := m.Activate(signToken(t, priv, p))
	if err == nil || st.Reason != ReasonExpired {
		t.Fatalf("expected expired, got %+v err=%v", st, err)
	}
}

func TestMalformed(t *testing.T) {
	pub, _ := testKeys(t)
	m, _ := newManager(t, pub)
	for _, text := range []string{"", "abc", "a.b.c", "!!!.???"} {
		st, _ := m.Activate(text)
		if st.Reason != ReasonMalformed {
			t.Errorf("text %q: expected malformed, got %s", text, st.Reason)
		}
	}
}

func TestFilterCapsByTier(t *testing.T) {
	pub, priv := testKeys(t)
	m, _ := newManager(t, pub)
	all := []string{"view", "users:manage", "secrets:view", "config:write", "update:apply"}
	// 未授权时不裁剪
	if got := m.FilterCaps(all); len(got) != len(all) {
		t.Fatalf("unlicensed should not filter: %v", got)
	}
	// standard 裁剪掉管理类能力
	p := validPayload(m.MachineID())
	p.Tier = TierStandard
	if _, err := m.Activate(signToken(t, priv, p)); err != nil {
		t.Fatal(err)
	}
	got := m.FilterCaps(all)
	for _, c := range got {
		if c == "users:manage" || c == "secrets:view" || c == "update:apply" {
			t.Fatalf("standard tier should not include %s: %v", c, got)
		}
	}
	if len(got) != 2 {
		t.Fatalf("standard tier expected 2 caps, got %v", got)
	}
	// pro 不裁剪
	p.Tier = TierPro
	if _, err := m.Activate(signToken(t, priv, p)); err != nil {
		t.Fatal(err)
	}
	if got := m.FilterCaps(all); len(got) != len(all) {
		t.Fatalf("pro tier should keep all caps: %v", got)
	}
}

func TestNoEmergencyBackdoor(t *testing.T) {
	pub, _ := testKeys(t)
	t.Setenv("ROS_LICENSE_OFF", "1")
	dir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(dir, "secret"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "secret", "license-off.allow"), []byte("allow\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	m, err := New(dir, pub)
	if err != nil {
		t.Fatal(err)
	}
	st := m.Status()
	if st.Licensed || !st.Required || st.Reason != ReasonMissing {
		t.Fatalf("no built-in switch may bypass the gate: %+v", st)
	}
}

func TestInternalTierLicense(t *testing.T) {
	pub, priv := testKeys(t)
	m, _ := newManager(t, pub)
	p := validPayload(m.MachineID())
	p.Tier = TierInternal
	p.Ver = PayloadVersion
	st, err := m.Activate(signToken(t, priv, p))
	if err != nil {
		t.Fatal(err)
	}
	if !st.Licensed || st.Tier != TierInternal || st.Version != PayloadVersion {
		t.Fatalf("internal tier activation failed: %+v", st)
	}
	all := []string{"view", "users:manage", "secrets:view", "update:apply"}
	if got := m.FilterCaps(all); len(got) != len(all) {
		t.Fatalf("internal tier should keep all caps: %v", got)
	}
}

func TestVersionAndCaps(t *testing.T) {
	pub, priv := testKeys(t)
	m, _ := newManager(t, pub)
	p := validPayload(m.MachineID())
	p.Ver = PayloadVersion
	p.Caps = []string{"view", "api:use", "users:manage"} // users:manage 超出 standard 上限，应被裁剪
	p.Tier = TierStandard
	st, err := m.Activate(signToken(t, priv, p))
	if err != nil {
		t.Fatal(err)
	}
	if st.Version != PayloadVersion || len(st.Caps) != 2 {
		t.Fatalf("unexpected version/caps: %+v", st)
	}
	got := m.FilterCaps([]string{"view", "api:use", "users:manage", "secrets:view"})
	if len(got) != 2 || got[0] != "api:use" || got[1] != "view" {
		t.Fatalf("cap filtering failed: %v", got)
	}
}

func TestHostBindingSoft(t *testing.T) {
	pub, priv := testKeys(t)
	m, dir := newManager(t, pub)
	if m.Status().HostChanged {
		t.Fatal("fresh manager should not report host change")
	}
	token := signToken(t, priv, validPayload(m.MachineID()))
	if _, err := m.Activate(token); err != nil {
		t.Fatal(err)
	}
	// 同数据卷重建容器：软绑定不变，不误报
	if same, err := New(dir, pub); err != nil || same.Status().HostChanged {
		t.Fatalf("recreate on same volume should not warn: %+v err=%v", same, err)
	}
	// 复制整套授权文件到另一数据卷路径：提示环境变化，但不阻断授权
	dir2 := t.TempDir()
	secretDir := filepath.Join(dir2, "secret")
	if err := os.MkdirAll(secretDir, 0o700); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"machine-id", "license.txt", "host-sig"} {
		src, _ := os.ReadFile(filepath.Join(dir, "secret", name))
		if err := os.WriteFile(filepath.Join(secretDir, name), src, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	m2, err := New(dir2, pub)
	if err != nil {
		t.Fatal(err)
	}
	st := m2.Status()
	if !st.Licensed || !st.HostChanged {
		t.Fatalf("soft binding should warn without blocking: %+v", st)
	}
}

func TestCheckActiveDetectsFileChange(t *testing.T) {
	pub, priv := testKeys(t)
	m, dir := newManager(t, pub)
	if m.CheckActive() {
		t.Fatal("unlicensed manager CheckActive should be false")
	}
	token := signToken(t, priv, validPayload(m.MachineID()))
	if _, err := m.Activate(token); err != nil {
		t.Fatal(err)
	}
	if !m.CheckActive() {
		t.Fatal("CheckActive should pass after activation")
	}
	// 运行中删除 license 文件，二次校验点应立即发现
	if err := os.Remove(filepath.Join(dir, "secret", "license.txt")); err != nil {
		t.Fatal(err)
	}
	if m.CheckActive() || m.Status().Licensed {
		t.Fatal("CheckActive should detect removed license")
	}
}

func TestExpiryEnforcedWithoutRestart(t *testing.T) {
	pub, priv := testKeys(t)
	m, _ := newManager(t, pub)
	p := validPayload(m.MachineID())
	p.Exp = time.Now().Format("2006-01-02") // 当天到期（含当日）
	token := signToken(t, priv, p)
	if _, err := m.Activate(token); err != nil {
		t.Fatal(err)
	}
	if !m.CheckActive() {
		t.Fatal("active license should pass on its expiry date")
	}
	// 模拟服务持续运行跨过到期日：license 文件未改动、未重启，时钟进入次日
	expDay, err := time.ParseInLocation("2006-01-02", p.Exp, time.Local)
	if err != nil {
		t.Fatal(err)
	}
	m.nowFn = func() time.Time { return expDay.AddDate(0, 0, 1).Add(time.Minute) }
	if m.CheckActive() {
		t.Fatal("CheckActive must reject expired license without restart")
	}
	st := m.Status()
	if st.Licensed || st.Reason != ReasonExpired || st.Expire != p.Exp {
		t.Fatalf("expected expired status, got %+v", st)
	}
	// 续期后可重新激活恢复
	m.nowFn = nil
	p.Exp = time.Now().AddDate(0, 0, 1).Format("2006-01-02")
	if _, err := m.Activate(signToken(t, priv, p)); err != nil {
		t.Fatal(err)
	}
	if !m.CheckActive() || m.Status().Reason != ReasonOK {
		t.Fatal("renewed license should recover")
	}
}

func TestPermanentLicenseNotExpired(t *testing.T) {
	pub, priv := testKeys(t)
	m, _ := newManager(t, pub)
	p := validPayload(m.MachineID())
	p.Exp = ""
	token := signToken(t, priv, p)
	if _, err := m.Activate(token); err != nil {
		t.Fatal(err)
	}
	if !m.expireAt.IsZero() {
		t.Fatal("permanent license should have zero expireAt")
	}
	m.nowFn = func() time.Time { return time.Now().AddDate(10, 0, 0) }
	if !m.CheckActive() || m.Status().Reason != ReasonOK {
		t.Fatal("permanent license should stay active")
	}
}

func TestCompiledPublicKeyMatches(t *testing.T) {
	pub := PublicKey()
	if len(pub) != ed25519.PublicKeySize {
		t.Fatalf("bad compiled key size: %d", len(pub))
	}
	want, _ := hex.DecodeString("c5298eac3ea01d705f3d551d6ace91899cfdb67d4ff4f145ab4f044d762fdeec")
	if string(pub) != string(want) {
		t.Fatal("compiled public key mismatch")
	}
	// 确认私钥文件不在仓库内（防止误提交）
	_, err := os.Stat(filepath.Join("..", "..", "ros-center-license.key"))
	if err == nil {
		t.Fatal("private key found inside repo tree!")
	}
}
