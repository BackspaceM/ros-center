package license

import (
	"crypto/ed25519"
	"encoding/hex"
)

// publicKeyHex 是编译进程序的公钥（hex 编码，32 字节）。
// 与私钥成对：私钥保存在签发方本地，绝不进仓库；此处只放公钥，无法反推私钥。
// 指纹 9E9D6E0656B750E4，可用 license-tool pubkey 核对。
const publicKeyHex = "c5298eac3ea01d705f3d551d6ace91899cfdb67d4ff4f145ab4f044d762fdeec"

// PublicKey 返回编译进程序的公钥副本。
func PublicKey() ed25519.PublicKey {
	b, err := hex.DecodeString(publicKeyHex)
	if err != nil || len(b) != ed25519.PublicKeySize {
		panic("license: invalid compiled public key")
	}
	return ed25519.PublicKey(b)
}
