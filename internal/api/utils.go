package api

import (
	"crypto/rand"
	"encoding/base32"
	"encoding/base64"
	"encoding/hex"
)

func cryptoRandRead(b []byte) { rand.Read(b) }

func base32Encode(b []byte) string {
	return base32.StdEncoding.WithPadding(base32.NoPadding).EncodeToString(b)
}

func hexEncode(b []byte) string { return hex.EncodeToString(b) }

func base64Decode(s string) ([]byte, error) {
	// 兼容标准 base64 与 rawurl base64
	if b, err := base64.StdEncoding.DecodeString(s); err == nil {
		return b, nil
	}
	if b, err := base64.RawURLEncoding.DecodeString(s); err == nil {
		return b, nil
	}
	return base64.URLEncoding.DecodeString(s)
}
