package dpi

import (
	"bufio"
	"compress/gzip"
	"crypto/sha256"
	"encoding/binary"
	"fmt"
	"io"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// IP → ASN（自治系统，即 IP 段属于哪家公司 / 运营商）与国家。
// 数据来自 iptoasn.com 的 ip2asn-combined.tsv.gz（公有领域），运行时下载到数据目录，每天更新一次；
// 下载失败时继续用已有的文件，没有文件就不启用。

const asnURL = "https://iptoasn.com/data/ip2asn-combined.tsv.gz"
const asnMaxAge = 86400

// AsnDB 全局一份，分类器和接口都用它
type AsnDB struct {
	mu       sync.Mutex
	v4Starts []uint32
	v4Ends   []uint32
	v4ASN    []uint32
	v4CC     []string
	v6Starts []byte
	v6Ends   []byte
	v6ASN    []uint32
	v6CC     []string
	names    map[uint32]string
	Rows     int
	Updated  int64
	Err      string
	cache    map[string]asnHit

	fileMu     sync.Mutex
	loadedFile [4]interface{}
	version    atomic.Int64
}

type asnHit struct {
	ASN uint32
	CC  string
	Name string
}

func NewAsnDB() *AsnDB {
	return &AsnDB{names: map[uint32]string{}, cache: map[string]asnHit{}}
}

func asnPath(dataDir string) string {
	return filepath.Join(dataDir, "ip2asn-combined.tsv.gz")
}

func (a *AsnDB) signature(path string) ([4]interface{}, bool) {
	st, err := os.Stat(path)
	if err != nil {
		return [4]interface{}{}, false
	}
	return [4]interface{}{path, st.Size(), st.ModTime().UnixNano(), st.Mode()}, true
}

func (a *AsnDB) Version() int64 { return a.version.Load() }

func (a *AsnDB) Load(path string) bool {
	a.fileMu.Lock()
	defer a.fileMu.Unlock()
	return a.loadIfChanged(path)
}

// loadIfChanged 假设调用方已持有 fileMu（Update 下载流程内部使用，避免自锁）。
func (a *AsnDB) loadIfChanged(path string) bool {
	sig, ok := a.signature(path)
	if !ok {
		return false
	}
	loaded := a.loadedFile[0] != nil && a.loadedFile == sig
	if loaded {
		return true
	}
	return a.loadLocked(path, sig)
}

func (a *AsnDB) loadLocked(path string, sig [4]interface{}) bool {
	f, err := os.Open(path)
	if err != nil {
		a.setErr(err.Error())
		return false
	}
	defer f.Close()
	gz, err := gzip.NewReader(f)
	if err != nil {
		a.setErr(err.Error())
		return false
	}
	defer gz.Close()

	v4s, v4e, v4a := []uint32{}, []uint32{}, []uint32{}
	v4c := []string{}
	var v6s, v6e []byte
	v6a := []uint32{}
	v6c := []string{}
	names := map[uint32]string{}
	labelSet := map[string]string{}
	ccSet := map[string]string{}
	n := 0
	sc := bufio.NewScanner(gz)
	sc.Buffer(make([]byte, 1<<20), 1<<20)
	for sc.Scan() {
		p := strings.SplitN(sc.Text(), "\t", 6)
		if len(p) < 5 {
			continue
		}
		var asn uint64
		if _, err := fmt.Sscanf(p[2], "%d", &asn); err != nil || asn == 0 {
			continue
		}
		start, err1 := netip.ParseAddr(p[0])
		end, err2 := netip.ParseAddr(p[1])
		if err1 != nil || err2 != nil {
			continue
		}
		if start.Is4() && end.Is4() {
			s4 := binary.BigEndian.Uint32(start.AsSlice())
			e4 := binary.BigEndian.Uint32(end.AsSlice())
			v4s = append(v4s, s4)
			v4e = append(v4e, e4)
			v4a = append(v4a, uint32(asn))
			v4c = append(v4c, intern(ccSet, p[3]))
		} else if start.Is6() && end.Is6() {
			v6s = append(v6s, start.AsSlice()...)
			v6e = append(v6e, end.AsSlice()...)
			v6a = append(v6a, uint32(asn))
			v6c = append(v6c, intern(ccSet, p[3]))
		} else {
			continue
		}
		if _, ok := names[uint32(asn)]; !ok {
			names[uint32(asn)] = intern(labelSet, p[4])
		}
		n++
	}
	if err := sc.Err(); err != nil {
		a.setErr(err.Error())
		return false
	}

	a.mu.Lock()
	a.v4Starts, a.v4Ends, a.v4ASN, a.v4CC = v4s, v4e, v4a, v4c
	a.v6Starts, a.v6Ends, a.v6ASN, a.v6CC = v6s, v6e, v6a, v6c
	a.names = names
	a.Rows = n
	a.cache = map[string]asnHit{}
	a.Err = ""
	if mt, ok2 := sig[2].(int64); ok2 {
		a.Updated = mt / int64(time.Second)
	}
	a.mu.Unlock()
	a.loadedFile = sig
	a.version.Add(1) // 分类结果缓存按它失效
	return true
}

func intern(d map[string]string, s string) string {
	if v, ok := d[s]; ok {
		return v
	}
	d[s] = s
	return s
}

func (a *AsnDB) setErr(s string) {
	if len(s) > 160 {
		s = s[:160]
	}
	a.mu.Lock()
	a.Err = s
	a.mu.Unlock()
}

// Lookup 返回 (ASN, 国家代码, 名称)；查不到返回 false
func (a *AsnDB) Lookup(ip string) (uint32, string, string, bool) {
	a.mu.Lock()
	if a.Rows == 0 {
		a.mu.Unlock()
		return 0, "", "", false
	}
	if hit, ok := a.cache[ip]; ok {
		a.mu.Unlock()
		return hit.ASN, hit.CC, hit.Name, true
	}
	v4s, v4e, v4a, v4c := a.v4Starts, a.v4Ends, a.v4ASN, a.v4CC
	v6s, v6e, v6a, v6c := a.v6Starts, a.v6Ends, a.v6ASN, a.v6CC
	names := a.names
	a.mu.Unlock()

	addr, err := netip.ParseAddr(ip)
	if err != nil {
		return 0, "", "", false
	}
	var hit asnHit
	found := false
	if addr.Is4() {
		x := binary.BigEndian.Uint32(addr.AsSlice())
		i := sort.Search(len(v4s), func(j int) bool { return v4s[j] > x }) - 1
		if i >= 0 && x <= v4e[i] {
			hit = asnHit{v4a[i], v4c[i], names[v4a[i]]}
			found = true
		}
	} else {
		p := addr.AsSlice()
		if len(p) != 16 {
			return 0, "", "", false
		}
		n := len(v6a)
		i := sort.Search(n, func(j int) bool {
			return bytesLess(p, v6s[j*16:(j+1)*16])
		}) - 1
		if i >= 0 && bytesLE(p, v6e[i*16:(i+1)*16]) {
			hit = asnHit{v6a[i], v6c[i], names[v6a[i]]}
			found = true
		}
	}
	a.mu.Lock()
	if len(a.cache) > 200000 {
		a.cache = map[string]asnHit{}
	}
	if found {
		a.cache[ip] = hit
	}
	a.mu.Unlock()
	return hit.ASN, hit.CC, hit.Name, found
}

func bytesLess(a, b []byte) bool {
	for i := range a {
		if a[i] != b[i] {
			return a[i] < b[i]
		}
	}
	return false
}

func bytesLE(a, b []byte) bool {
	return !bytesLess(b, a)
}

// Update 文件超过一天就重新下载（先写临时文件，成功后替换）。返回是否有新数据。
func (a *AsnDB) Update(dataDir string, force bool) bool {
	return a.UpdateFrom(dataDir, force, "")
}

// UpdateFrom 同 Update，但允许指定下载源（用户自定义 URL；空则用官方源）。
// 这样在官方源不可达时，用户可换用任意可访问的 tsv.gz 地址。
func (a *AsnDB) UpdateFrom(dataDir string, force bool, source string) bool {
	a.fileMu.Lock()
	defer a.fileMu.Unlock()
	path := asnPath(dataDir)
	sig, ok := a.signature(path)
	if !force && ok {
		if mt, _ := sig[2].(int64); time.Since(time.Unix(0, mt)) < asnMaxAge*time.Second {
			a.loadIfChanged(path)
			return false
		}
	}
	tmp := path + ".part"
	if err := os.MkdirAll(dataDir, 0o755); err != nil {
		a.setErr(err.Error())
		return false
	}
	src := strings.TrimSpace(source)
	if src == "" {
		src = asnURL
	}
	if err := downloadTo(src, tmp); err != nil {
		a.setErr(err.Error())
		os.Remove(tmp)
		if a.loadedFile[0] == nil {
			a.loadIfChanged(path)
		}
		return false
	}
	downloaded, err := fileDigest(tmp)
	if err != nil {
		a.setErr(err.Error())
		os.Remove(tmp)
		return false
	}
	previous, prevErr := fileDigest(path)
	if prevErr == nil && string(downloaded) == string(previous) {
		os.Remove(tmp)
		now := time.Now()
		os.Chtimes(path, now, now)
		if sig2, ok2 := a.signature(path); ok2 {
			a.loadedFile = sig2
			a.mu.Lock()
			a.Updated = now.Unix()
			a.mu.Unlock()
		}
		return false
	}
	if err := os.Rename(tmp, path); err != nil {
		a.setErr(err.Error())
		os.Remove(tmp)
		return false
	}
	a.mu.Lock()
	a.Err = ""
	a.mu.Unlock()
	return a.loadIfChanged(path)
}

func downloadTo(url, dst string) error {
	client := &http.Client{Timeout: 120 * time.Second}
	resp, err := client.Get(url)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	f, err := os.Create(dst)
	if err != nil {
		return err
	}
	defer f.Close()
	_, err = io.Copy(f, resp.Body)
	return err
}

// fileDigest 校验完整 gzip 内容（忽略压缩包头部的时间等字段）
func fileDigest(path string) ([]byte, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	gz, err := gzip.NewReader(f)
	if err != nil {
		return nil, err
	}
	defer gz.Close()
	h := sha256.New()
	if _, err := io.Copy(h, gz); err != nil {
		return nil, err
	}
	return h.Sum(nil), nil
}

func (a *AsnDB) Status() map[string]interface{} {
	a.mu.Lock()
	out := map[string]interface{}{"rows": a.Rows, "updated": a.Updated, "error": a.Err, "asns": len(a.names)}
	a.mu.Unlock()
	return out
}
