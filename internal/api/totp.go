package api

import (
	"crypto/hmac"
	"crypto/sha1"
	"encoding/base32"
	"fmt"
	"strconv"
	"time"
)

func decodeTOTP(secret string) ([]byte, error) {
	s := secret
	for len(s)%8 != 0 {
		s += "="
	}
	return base32.StdEncoding.WithPadding(base32.NoPadding).DecodeString(s)
}

func totpCode(secretB32 string, at time.Time) (string, error) {
	key, err := decodeTOTP(secretB32)
	if err != nil {
		return "", err
	}
	counter := uint64(at.Unix() / 30)
	buf := make([]byte, 8)
	for i := 7; i >= 0; i-- {
		buf[i] = byte(counter)
		counter >>= 8
	}
	mac := hmac.New(sha1.New, key)
	mac.Write(buf)
	sum := mac.Sum(nil)
	offset := sum[len(sum)-1] & 0x0f
	num := ((int(sum[offset]) & 0x7f) << 24) |
		((int(sum[offset+1]) & 0xff) << 16) |
		((int(sum[offset+2]) & 0xff) << 8) |
		(int(sum[offset+3]) & 0xff)
	code := num % 1000000
	return fmt.Sprintf("%06d", code), nil
}

func verifyTOTPInner(secret, code string) bool {
	if secret == "" || len(code) != 6 {
		return false
	}
	if _, err := strconv.Atoi(code); err != nil {
		return false
	}
	now := time.Now()
	for d := -2; d <= 2; d++ {
		want, err := totpCode(secret, now.Add(time.Duration(d)*30*time.Second))
		if err == nil && hmac.Equal([]byte(want), []byte(code)) {
			return true
		}
	}
	return false
}

func genTOTPURL(issuer, account, secret string) string {
	return fmt.Sprintf("otpauth://totp/%s:%s?secret=%s&issuer=%s&algorithm=SHA1&digits=6&period=30",
		urlEncode(issuer), urlEncode(account), secret, urlEncode(issuer))
}

func urlEncode(s string) string {
	out := ""
	const hexchars = "0123456789ABCDEF"
	for _, b := range []byte(s) {
		if (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || (b >= '0' && b <= '9') || b == '-' || b == '_' || b == '.' || b == '~' {
			out += string(b)
		} else {
			out += "%" + string(hexchars[b>>4]) + string(hexchars[b&0x0f])
		}
	}
	return out
}
