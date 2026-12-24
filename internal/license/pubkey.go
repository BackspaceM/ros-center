package license

import (
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/hex"
	"strconv"
)

// 编译进程序的验签公钥（指纹 9E9D6E0656B750E4，可用 license-tool pubkey 核对）。
// 公钥不以明文常量存放：拆成 3 段，与固定标签派生的掩码异或后分别保存，运行时组合。
// 这只是提高在二进制中直接定位/替换公钥的成本，不构成额外的密码学保护。
var keyShards = []string{
	"3bb0d91ee8b5fa2681cc9b",
	"64e09b9428c6993334e9b5",
	"d8dc4d0b4bfa41fc9977",
}

// PublicKey 返回编译进程序的公钥副本。
func PublicKey() ed25519.PublicKey {
	out := make([]byte, 0, ed25519.PublicKeySize)
	for i, s := range keyShards {
		enc, err := hex.DecodeString(s)
		if err != nil {
			panic("license: invalid compiled public key shard")
		}
		mask := sha256.Sum256([]byte("ros-center-license-shard-" + strconv.Itoa(i)))
		for j := range enc {
			enc[j] ^= mask[j]
		}
		out = append(out, enc...)
	}
	if len(out) != ed25519.PublicKeySize {
		panic("license: invalid compiled public key")
	}
	return ed25519.PublicKey(out)
}
