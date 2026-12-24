// license-tool 是离线签发工具：生成 Ed25519 密钥对、签发 license 文本。
//
// 私钥只保存在签发方本地（默认读取当前目录 ros-center-license.key，
// 可用 ROS_LICENSE_KEY 环境变量或 -key 覆盖），绝不进代码仓库；
// 公钥由 genkey 输出后编译进 internal/license/pubkey.go。
//
// 用法：
//
//	license-tool genkey -out <私钥文件>
//	license-tool pubkey -key <私钥文件>
//	license-tool sign -key <私钥文件> -machine <机器码> -tier pro -exp 2027-12-31 [-note "客户名"] [-ver 2] [-caps view,api:use]
package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"strings"
	"time"

	"github.com/backspacem/ros-center-go/internal/license"
)

// defaultKeyPath 返回本机私钥路径：优先 ROS_LICENSE_KEY，否则当前目录。
func defaultKeyPath() string {
	if p := os.Getenv("ROS_LICENSE_KEY"); p != "" {
		return p
	}
	return "ros-center-license.key"
}

func main() {
	if len(os.Args) < 2 {
		usage()
		os.Exit(2)
	}
	switch os.Args[1] {
	case "genkey":
		genkey(os.Args[2:])
	case "pubkey":
		pubkey(os.Args[2:])
	case "sign":
		sign(os.Args[2:])
	case "verify":
		verify(os.Args[2:])
	default:
		usage()
		os.Exit(2)
	}
}

func usage() {
	fmt.Fprintln(os.Stderr, `用法:
  license-tool genkey  -out <私钥文件>                     生成密钥对
  license-tool pubkey  -key <私钥文件>                     打印公钥（hex，编译进程序）
  license-tool sign    -key <私钥文件> -machine <机器码> -tier pro -exp 2027-12-31 [-note 备注] [-ver 2] [-caps a,b]
  license-tool verify  -pub <公钥hex> <license文本>         本地校验 license

套餐: standard / pro / enterprise / internal（内部、自用或测试，正式签名，非后门）
到期: 留空表示永久；caps 为空时按套餐默认能力位`)
}

// loadPrivateKey 读取 64 字节 Ed25519 私钥（hex 文本）。
func loadPrivateKey(path string) (ed25519.PrivateKey, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	raw, err := hex.DecodeString(strings.TrimSpace(string(b)))
	if err != nil {
		return nil, fmt.Errorf("私钥文件不是合法 hex: %w", err)
	}
	if len(raw) != ed25519.PrivateKeySize {
		return nil, fmt.Errorf("私钥长度错误: got %d want %d", len(raw), ed25519.PrivateKeySize)
	}
	return ed25519.PrivateKey(raw), nil
}

func genkey(args []string) {
	fs := flag.NewFlagSet("genkey", flag.ExitOnError)
	out := fs.String("out", "", "新私钥输出路径（必填，避免误覆盖）")
	_ = fs.Parse(args)
	if *out == "" {
		fatal(fmt.Errorf("请用 -out 指定新私钥输出路径，避免覆盖现有私钥"))
	}
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		fatal(err)
	}
	if err := os.MkdirAll(dirOf(*out), 0o700); err != nil {
		fatal(err)
	}
	if err := os.WriteFile(*out, []byte(hex.EncodeToString(priv)+"\n"), 0o600); err != nil {
		fatal(err)
	}
	fmt.Println("私钥已写入:", *out, "(权限 600，请勿提交到仓库)")
	fmt.Println("公钥 hex:", hex.EncodeToString(pub))
	fmt.Println("公钥指纹:", license.Fingerprint(pub))
}

func pubkey(args []string) {
	fs := flag.NewFlagSet("pubkey", flag.ExitOnError)
	key := fs.String("key", defaultKeyPath(), "私钥文件")
	_ = fs.Parse(args)
	priv, err := loadPrivateKey(*key)
	if err != nil {
		fatal(err)
	}
	pub := priv.Public().(ed25519.PublicKey)
	fmt.Println(hex.EncodeToString(pub))
	fmt.Fprintln(os.Stderr, "指纹:", license.Fingerprint(pub))
}

func sign(args []string) {
	fs := flag.NewFlagSet("sign", flag.ExitOnError)
	key := fs.String("key", defaultKeyPath(), "私钥文件")
	machine := fs.String("machine", "", "客户机器码（RC- 开头）")
	tier := fs.String("tier", license.TierPro, "套餐: standard/pro/enterprise/internal")
	exp := fs.String("exp", "", "到期日 YYYY-MM-DD（留空为永久）")
	note := fs.String("note", "", "备注（客户名）")
	ver := fs.Int("ver", license.PayloadVersion, "许可版本")
	capsStr := fs.String("caps", "", "能力位白名单（逗号分隔，留空按套餐默认）")
	_ = fs.Parse(args)

	priv, err := loadPrivateKey(*key)
	if err != nil {
		fatal(err)
	}
	if !strings.HasPrefix(*machine, "RC-") {
		fatal(fmt.Errorf("机器码格式错误，应以 RC- 开头"))
	}
	defaultCaps, ok := license.TierCaps(*tier)
	if !ok {
		fatal(fmt.Errorf("未知套餐: %s", *tier))
	}
	if *exp != "" {
		if _, err := time.Parse("2006-01-02", *exp); err != nil {
			fatal(fmt.Errorf("到期日格式错误，应为 YYYY-MM-DD: %w", err))
		}
	}
	var caps []string
	if strings.TrimSpace(*capsStr) != "" {
		for _, c := range strings.Split(*capsStr, ",") {
			c = strings.TrimSpace(c)
			if c == "" {
				continue
			}
			if !defaultCaps[c] {
				fatal(fmt.Errorf("能力位 %q 不属于套餐 %s", c, *tier))
			}
			caps = append(caps, c)
		}
		if len(caps) == 0 {
			fatal(fmt.Errorf("caps 参数为空"))
		}
	}

	p := license.Payload{
		V:    1,
		Ver:  *ver,
		MID:  strings.TrimSpace(*machine),
		Tier: *tier,
		Exp:  *exp,
		Iat:  time.Now().Unix(),
		Note: *note,
		Caps: caps,
	}
	payloadBytes, err := json.Marshal(p)
	if err != nil {
		fatal(err)
	}
	sig := ed25519.Sign(priv, payloadBytes)
	token := base64.RawURLEncoding.EncodeToString(payloadBytes) + "." + base64.RawURLEncoding.EncodeToString(sig)
	fmt.Println(token)
	fmt.Fprintln(os.Stderr, "套餐:", *tier, "版本:", p.Ver, "到期:", expOrForever(*exp), "机器码:", p.MID)
}

func verify(args []string) {
	fs := flag.NewFlagSet("verify", flag.ExitOnError)
	pubHex := fs.String("pub", "", "公钥 hex")
	_ = fs.Parse(args)
	token := strings.TrimSpace(fs.Arg(0))
	if token == "" {
		fmt.Fprintln(os.Stderr, "请提供 license 文本作为位置参数")
		os.Exit(2)
	}
	pubRaw, err := hex.DecodeString(*pubHex)
	if err != nil || len(pubRaw) != ed25519.PublicKeySize {
		fatal(fmt.Errorf("公钥 hex 无效"))
	}
	parts := strings.Split(token, ".")
	if len(parts) != 2 {
		fatal(fmt.Errorf("license 格式错误"))
	}
	payloadBytes, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		fatal(err)
	}
	sig, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		fatal(err)
	}
	if !ed25519.Verify(ed25519.PublicKey(pubRaw), payloadBytes, sig) {
		fatal(fmt.Errorf("签名无效"))
	}
	var p license.Payload
	if err := json.Unmarshal(payloadBytes, &p); err != nil {
		fatal(err)
	}
	ver := p.Ver
	if ver == 0 {
		ver = 1
	}
	fmt.Printf("签名有效 · 机器码=%s 套餐=%s 版本=%d 到期=%s 备注=%s 能力位=%v\n", p.MID, p.Tier, ver, expOrForever(p.Exp), p.Note, p.Caps)
}

func expOrForever(exp string) string {
	if exp == "" {
		return "永久"
	}
	return exp
}

func dirOf(path string) string {
	i := strings.LastIndexAny(path, "/\\")
	if i < 0 {
		return "."
	}
	return path[:i]
}

func fatal(err error) {
	fmt.Fprintln(os.Stderr, "错误:", err)
	os.Exit(1)
}
