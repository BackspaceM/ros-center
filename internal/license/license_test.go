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

func TestEmergencyOff(t *testing.T) {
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
	if !st.Licensed || st.Required || st.Reason != ReasonDisabled {
		t.Fatalf("emergency off should be licensed+disabled: %+v", st)
	}
}

func TestEmergencyOffRequiresAllowFile(t *testing.T) {
	pub, _ := testKeys(t)
	t.Setenv("ROS_LICENSE_OFF", "1")
	m, _ := newManager(t, pub) // 临时目录里没有 license-off.allow
	st := m.Status()
	if !st.Required || st.Licensed || st.Reason != ReasonMissing {
		t.Fatalf("env alone must not bypass the gate: %+v", st)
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
