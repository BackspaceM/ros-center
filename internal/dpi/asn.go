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

// 下载的识别库统一放在 data/libraries 下：ASN 单独占一个子目录，避免数据卷根目录再散落文件。
const asnDirName = "libraries/asn"
const asnFileName = "ip2asn-combined.tsv.gz"

func asnPath(dataDir string) string       { return filepath.Join(dataDir, asnDirName, asnFileName) }
func legacyAsnPath(dataDir string) string { return filepath.Join(dataDir, asnFileName) }

// migrateAsnFile 把历史版本放在数据根目录的 ASN 文件移到专用目录，不覆盖新位置已有文件。
func migrateAsnFile(dataDir string) {
	old := legacyAsnPath(dataDir)
	newPath := asnPath(dataDir)
	if _, err := os.Stat(newPath); err == nil {
		return
	}
	info, err := os.Stat(old)
	if err != nil || info.IsDir() {
		return
	}
	if err := os.MkdirAll(filepath.Dir(newPath), 0o750); err != nil {
		return
	}
	_ = os.Rename(old, newPath)
}

// AsnDB 全局一份，分类器和接口都用它
type AsnDB struct {
	mu        sync.Mutex
	v4Starts  []uint32
	v4Ends    []uint32
	v4ASN     []uint32
	v4CC      []string
	v6Starts  []byte
	v6Ends    []byte
	v6ASN     []uint32
	v6CC      []string
	names     map[uint32]string
	Rows      int
	Updated   int64
	Err       string // 库本身不可用（无文件 / 解析失败）——真正影响识别
	UpdateErr string // 自动更新失败，但本地库仍可用——仅作提示，不算失败
	cache     map[string]asnHit

	fileMu     sync.Mutex
	loadedFile [4]interface{}
	version    atomic.Int64

	dlMu sync.Mutex
	dl   asnProgress
}

// asnProgress 手动下载时的实时状态，供 UI 显示进度条和失败原因。
type asnProgress struct {
	Active  bool   `json:"active"`
	Stage   string `json:"stage"`
	Bytes   int64  `json:"bytes"`
	Total   int64  `json:"total"`
	Percent int    `json:"percent"`
	Error   string `json:"error"`
	At      int64  `json:"at"`
}

type asnHit struct {
	ASN  uint32
	CC   string
	Name string
}

func NewAsnDB() *AsnDB {
	return &AsnDB{names: map[uint32]string{}, cache: map[string]asnHit{}}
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
	// updateFail 记录“下载/更新失败”：本地库若已可用，只作提示，不标成失败（Err 留给真正的加载失败）。
	updateFail := func(errMsg string) {
		a.mu.Lock()
		if a.Rows > 0 {
			a.UpdateErr = errMsg
		} else {
			a.Err = errMsg
		}
		a.mu.Unlock()
		a.setProgress(asnProgress{Stage: "error", Error: errMsg})
	}
	if err := os.MkdirAll(filepath.Dir(tmp), 0o750); err != nil {
		updateFail(err.Error())
		return false
	}
	src := strings.TrimSpace(source)
	if src == "" {
		src = asnURL
	}
	a.setProgress(asnProgress{Stage: "downloading", Active: true})
	if err := downloadTo(src, tmp, func(done, total int64) {
		a.setProgress(asnProgress{Stage: "downloading", Bytes: done, Total: total, Percent: progressPercent(done, total), Active: true})
	}); err != nil {
		os.Remove(tmp)
		if a.loadedFile[0] == nil {
			a.loadIfChanged(path)
		}
		updateFail(err.Error())
		return false
	}
	a.setProgress(asnProgress{Stage: "verifying", Active: true})
	downloaded, err := fileDigest(tmp)
	if err != nil {
		os.Remove(tmp)
		updateFail(err.Error())
		return false
	}
	if err := validateAsnFile(tmp); err != nil {
		os.Remove(tmp)
		updateFail(err.Error())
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
			a.Err = ""
			a.UpdateErr = ""
			a.mu.Unlock()
		}
		a.setProgress(asnProgress{Stage: "done", Percent: 100})
		return false
	}
	if err := os.Rename(tmp, path); err != nil {
		os.Remove(tmp)
		updateFail(err.Error())
		return false
	}
	a.mu.Lock()
	a.Err = ""
	a.UpdateErr = ""
	a.mu.Unlock()
	a.setProgress(asnProgress{Stage: "loading", Active: true})
	ok = a.loadIfChanged(path)
	if ok {
		a.setProgress(asnProgress{Stage: "done", Percent: 100})
	} else {
		a.mu.Lock()
		msg := a.Err
		a.mu.Unlock()
		if msg == "" {
			msg = "文件解析失败"
		}
		a.setProgress(asnProgress{Stage: "error", Error: msg})
	}
	return ok
}

type progressWriter struct {
	w      io.Writer
	done   int64
	total  int64
	report func(done, total int64)
}

func (p *progressWriter) Write(b []byte) (int, error) {
	n, err := p.w.Write(b)
	p.done += int64(n)
	if p.report != nil {
		p.report(p.done, p.total)
	}
	return n, err
}

func progressPercent(done, total int64) int {
	if total <= 0 {
		return -1
	}
	if done >= total {
		return 100
	}
	return int(done * 100 / total)
}

func (a *AsnDB) setProgress(p asnProgress) {
	p.At = time.Now().Unix()
	a.dlMu.Lock()
	a.dl = p
	a.dlMu.Unlock()
}

// Progress 返回最近一次下载的进度快照，供前端画进度条。
func (a *AsnDB) Progress() map[string]interface{} {
	a.dlMu.Lock()
	p := a.dl
	a.dlMu.Unlock()
	return map[string]interface{}{
		"active": p.Active, "stage": p.Stage, "bytes": p.Bytes, "total": p.Total,
		"percent": p.Percent, "error": p.Error, "at": p.At,
	}
}

// downloadTo 边下载边回报字节数；大文件下载超时放宽到 10 分钟。
func downloadTo(url, dst string, report func(done, total int64)) error {
	client := &http.Client{Timeout: 10 * time.Minute}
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
	pw := &progressWriter{w: f, total: resp.ContentLength, report: report}
	if report != nil {
		report(0, resp.ContentLength)
	}
	_, err = io.Copy(pw, resp.Body)
	return err
}

// validateAsnFile 在替换旧文件前确认压缩包里确实有可用的 IP 段，
// 避免下载到一个能解压但没有数据的文件时把原有库冲掉。
func validateAsnFile(path string) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	gz, err := gzip.NewReader(f)
	if err != nil {
		return err
	}
	defer gz.Close()
	sc := bufio.NewScanner(gz)
	sc.Buffer(make([]byte, 1<<20), 1<<20)
	for sc.Scan() {
		p := strings.SplitN(sc.Text(), "\t", 6)
		if len(p) < 5 {
			continue
		}
		var asn uint64
		if _, e := fmt.Sscanf(p[2], "%d", &asn); e != nil || asn == 0 {
			continue
		}
		start, e1 := netip.ParseAddr(p[0])
		end, e2 := netip.ParseAddr(p[1])
		if e1 == nil && e2 == nil && start.Is4() == end.Is4() {
			return nil
		}
	}
	if err := sc.Err(); err != nil {
		return err
	}
	return fmt.Errorf("文件中没有可用的 IP 段")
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

func (a *AsnDB) Status(dataDir string) map[string]interface{} {
	a.mu.Lock()
	err := a.Err
	updateErr := a.UpdateErr
	out := map[string]interface{}{
		"rows": a.Rows, "updated": a.Updated, "asns": len(a.names),
		"error": err, "update_error": updateErr,
		"loaded": a.Rows > 0 && err == "",
	}
	a.mu.Unlock()
	_, statErr := os.Stat(asnPath(dataDir))
	out["file"] = "data/" + asnDirName + "/" + asnFileName
	out["file_present"] = statErr == nil
	// 数据库里还留有条目但宿主机把源文件删了：UI 要明确提示，避免误以为仍然会自动更新。
	out["file_missing"] = a.Rows > 0 && statErr != nil
	return out
}
