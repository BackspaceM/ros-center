package api

/* 应用内更新执行器：Docker 版经 Engine API 拉取镜像并用一次性 helper 容器重建自身；
   桌面版优先下载 public 前端资源增量包，后端版本变化时再下载对应平台整包替换。
   网络请求复用更新配置里的代理 / 镜像源，因此天然支持「网络与高级选项」。 */

import (
	"archive/tar"
	"archive/zip"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"regexp"
	"runtime"
	"strings"
	"time"
)

const (
	dockerSockPath = "/var/run/docker.sock"
	workerArg      = "--update-worker"
	dockerPending  = "docker-update-pending.json"
	dockerResult   = "docker-update-result.json"
	desktopPending = "app-update-pending.json"
	desktopResult  = "app-update-result.json"
	restartCode    = 75
)

type dockerInfo struct {
	Available     bool   `json:"available"`
	CanAutoUpdate bool   `json:"canAutoUpdate"`
	Reason        string `json:"reason"`
	Socket        string `json:"socket"`
	SocketExists  bool   `json:"socketExists"`
	SocketIsSock  bool   `json:"socketIsSocket"`
	SocketGid     int    `json:"socketGid"`
	ProcessUid    int    `json:"processUid"`
	ProcessGid    int    `json:"processGid"`
	ContainerID   string `json:"containerId,omitempty"`
	ContainerName string `json:"containerName,omitempty"`
	Image         string `json:"image,omitempty"`
	ImageID       string `json:"imageId,omitempty"`
	DataMounted   bool   `json:"dataMounted"`
	DataMount     string `json:"dataMount,omitempty"`
	RestartPolicy string `json:"restartPolicy,omitempty"`
	ApiVersion    string `json:"apiVersion,omitempty"`
	// 应用内替换（MoviePilot 式）能力：不依赖 docker.sock，只要程序文件可写
	InplaceAvailable bool   `json:"inplaceAvailable"`
	InplaceReason    string `json:"inplaceReason,omitempty"`
	BinaryPath       string `json:"binaryPath,omitempty"`
}

type dockerPlan struct {
	CreatedAt    string         `json:"createdAt"`
	Name         string         `json:"name"`
	OldID        string         `json:"oldId"`
	OldImageRef  string         `json:"oldImageRef"`
	OldImageTag  string         `json:"oldImageTag"`
	NewImageRef  string         `json:"newImageRef"`
	NewDigest    string         `json:"newDigest"`
	Version      string         `json:"version"`
	Config       map[string]any `json:"config"`
	Socket       string         `json:"socket"`
}

type workerPayload struct {
	PendingFile string `json:"pendingFile"`
}

/* ---------- Docker Engine API over unix socket ---------- */

func dockerClient() *http.Client {
	tr := &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{Timeout: 6 * time.Second}).DialContext(ctx, "unix", dockerSockPath)
		},
	}
	return &http.Client{Transport: tr}
}

type dockerResp struct {
	Status int
	Text   string
	JSON   map[string]any
	List   []map[string]any
}

func dockerReq(ctx context.Context, method, path string, body any, version string) (dockerResp, error) {
	var rdr io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return dockerResp{}, err
		}
		rdr = strings.NewReader(string(b))
	}
	v := version
	if v == "" {
		v = "1.41"
	}
	req, err := http.NewRequestWithContext(ctx, method, "http://docker/v"+v+path, rdr)
	if err != nil {
		return dockerResp{}, err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := dockerClient().Do(req)
	if err != nil {
		return dockerResp{}, err
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 32<<20))
	if err != nil {
		return dockerResp{}, err
	}
	out := dockerResp{Status: resp.StatusCode, Text: string(raw)}
	var obj map[string]any
	if json.Unmarshal(raw, &obj) == nil {
		out.JSON = obj
	} else {
		var arr []map[string]any
		if json.Unmarshal(raw, &arr) == nil {
			out.List = arr
		}
	}
	return out, nil
}

func assertDockerOK(r dockerResp, what string) error {
	if r.Status >= 400 {
		msg := r.Text
		if r.JSON != nil {
			if m, ok := r.JSON["message"].(string); ok {
				msg = m
			}
		}
		return fmt.Errorf("%s失败 (HTTP %d): %s", what, r.Status, clipText(msg, 240))
	}
	return nil
}

var cgroupIDRe = regexp.MustCompile(`(?i)(?:docker|cri-containerd|kubepods)[-/]([0-9a-f]{64})|([0-9a-f]{64})(?:\.scope)?$`)
var hexIDRe = regexp.MustCompile(`(?i)^[0-9a-f]{12,64}$`)

func selfContainerID() string {
	if explicit := strings.TrimSpace(os.Getenv("ROS_DOCKER_CONTAINER")); explicit != "" {
		return explicit
	}
	if host, err := os.Hostname(); err == nil && hexIDRe.MatchString(host) {
		return host
	}
	if b, err := os.ReadFile("/proc/self/cgroup"); err == nil {
		if m := cgroupIDRe.FindStringSubmatch(string(b)); len(m) > 0 {
			if m[1] != "" {
				return m[1]
			}
			if m[2] != "" {
				return m[2]
			}
		}
	}
	return ""
}

func socketModeHint(gid, uid, pgid, puid int, mode os.FileMode) string {
	return fmt.Sprintf(
		"在 compose 里任选其一后执行 docker compose up -d --force-recreate：\n"+
			"  user: \"0:0\"          # 最简单，容器以 root 运行\n"+
			"  group_add: [\"%d\"]   # 保留非 root；宿主机可执行 stat -c '%%g' /var/run/docker.sock 核对 GID\n"+
			"socket 属 uid=%d/gid=%d 权限 0%o，进程 uid=%d/gid=%d",
		gid, uid, gid, mode.Perm(), puid, pgid)
}

func probeDocker() dockerInfo {
	st, err := os.Stat(dockerSockPath)
	info := dockerInfo{Socket: dockerSockPath, ProcessUid: os.Getuid(), ProcessGid: os.Getgid()}
	if err != nil {
		info.Reason = "容器内找不到 " + dockerSockPath + "，请在 compose 的 volumes 里映射 - /var/run/docker.sock:/var/run/docker.sock 后重建容器"
		return info
	}
	info.SocketExists = true
	info.SocketIsSock = st.Mode()&os.ModeSocket != 0
	// 跨平台读取 socket 的 gid（syscall.Stat_t 在 Windows 交叉编译下不存在）
	if v := reflect.ValueOf(st.Sys()); v.IsValid() && v.Kind() == reflect.Ptr && !v.IsNil() {
		f := v.Elem().FieldByName("Gid")
		if f.IsValid() && f.CanInterface() {
			switch g := f.Interface().(type) {
			case uint32:
				info.SocketGid = int(g)
			case int:
				info.SocketGid = g
			}
		}
	}
	if !info.SocketIsSock {
		info.Reason = dockerSockPath + " 存在但不是 Unix socket，请检查映射路径"
		return info
	}
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	ver, err := dockerReq(ctx, "GET", "/version", nil, "")
	if err != nil || ver.Status >= 400 {
		msg := "连接 Docker 失败"
		if err != nil {
			msg += ": " + err.Error()
		} else {
			msg += ": HTTP " + fmt.Sprint(ver.Status)
		}
		lower := strings.ToLower(msg)
		if strings.Contains(lower, "permission") || strings.Contains(lower, "eacces") || strings.Contains(lower, "forbidden") || strings.Contains(lower, "401") || strings.Contains(lower, "403") {
			msg += "\n" + socketModeHint(info.SocketGid, -1, info.ProcessGid, info.ProcessUid, st.Mode())
		}
		info.Reason = msg
		return info
	}
	if v, ok := ver.JSON["ApiVersion"].(string); ok {
		info.ApiVersion = v
	}
	id := selfContainerID()
	if id == "" {
		info.Reason = "无法定位当前容器，请设置环境变量 ROS_DOCKER_CONTAINER=<容器名或ID>"
		return info
	}
	ins, err := dockerReq(ctx, "GET", "/containers/"+url.PathEscape(id)+"/json", nil, info.ApiVersion)
	if err != nil {
		info.Reason = "读取当前容器配置失败: " + err.Error()
		return info
	}
	if ins.Status == 404 {
		list, err := dockerReq(ctx, "GET", "/containers/json?all=1", nil, info.ApiVersion)
		if err != nil {
			info.Reason = "定位容器失败: " + err.Error()
			return info
		}
		if err := assertDockerOK(list, "列举容器"); err != nil {
			info.Reason = "定位容器失败: " + err.Error()
			return info
		}
		var hit string
		for _, c := range list.List {
			cid := anyStr(c["Id"])
			if strings.HasPrefix(cid, id) {
				hit = cid
				break
			}
			if names, ok := c["Names"].([]any); ok {
				for _, n := range names {
					if strings.TrimPrefix(anyStr(n), "/") == id {
						hit = cid
						break
					}
				}
			}
			if hit != "" {
				break
			}
		}
		if hit == "" {
			info.Reason = "无法定位当前容器，请设置环境变量 ROS_DOCKER_CONTAINER=<容器名或ID>"
			return info
		}
		ins, err = dockerReq(ctx, "GET", "/containers/"+url.PathEscape(hit)+"/json", nil, info.ApiVersion)
		if err != nil {
			info.Reason = "读取容器配置失败: " + err.Error()
			return info
		}
	}
	if err := assertDockerOK(ins, "读取容器配置"); err != nil {
		info.Reason = err.Error()
		return info
	}
	d := ins.JSON
	info.Available = true
	info.ContainerID = anyStr(d["Id"])
	info.ContainerName = strings.TrimPrefix(anyStr(d["Name"]), "/")
	info.ImageID = anyStr(d["Image"])
	if cfg, ok := d["Config"].(map[string]any); ok {
		info.Image = anyStr(cfg["Image"])
	}
	if hc, ok := d["HostConfig"].(map[string]any); ok {
		if rp, ok := hc["RestartPolicy"].(map[string]any); ok {
			info.RestartPolicy = anyStr(rp["Name"])
		}
		if binds, ok := hc["Binds"].([]any); ok {
			for _, raw := range binds {
				parts := strings.Split(anyStr(raw), ":")
				if len(parts) >= 2 && parts[1] == "/app/data" {
					info.DataMounted = true
					info.DataMount = parts[0]
					break
				}
			}
		}
	}
	if mounts, ok := d["Mounts"].([]any); ok {
		for _, raw := range mounts {
			if m, ok := raw.(map[string]any); ok && anyStr(m["Destination"]) == "/app/data" {
				info.DataMounted = true
				if info.DataMount == "" {
					info.DataMount = anyStr(m["Source"])
				}
			}
		}
	}
	info.CanAutoUpdate = info.Available && info.DataMounted
	if !info.DataMounted {
		info.Reason = "数据目录 /app/data 未挂载到宿主机，自动重建会丢失配置，请先添加 volume 映射"
	}
	// 应用内替换能力（MoviePilot 式，不依赖 docker.sock）：
	// 只要程序文件可写且容器带自动重启策略，就能替换二进制后靠 restart policy 拉起新版本。
	probeDockerInplace(&info)
	return info
}

/* 探测“应用内替换二进制”能力，写入 dockerInfo 的 Inplace* 字段。 */
func probeDockerInplace(info *dockerInfo) {
	exe, err := os.Executable()
	if err != nil {
		info.InplaceReason = "无法定位当前程序文件"
		return
	}
	exe, _ = filepath.Abs(exe)
	info.BinaryPath = exe
	if runtime.GOARCH != "amd64" && runtime.GOARCH != "arm64" {
		info.InplaceReason = "暂不支持的架构 " + runtime.GOARCH
		return
	}
	// 检查程序所在目录可写（同目录 rename 覆盖需要目录写权限）
	f, err := os.OpenFile(filepath.Dir(exe), os.O_RDONLY, 0)
	if err != nil {
		info.InplaceReason = "程序目录不可读: " + err.Error()
		return
	}
	_ = f.Close()
	tmp := exe + ".writetest"
	if w, e := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0600); e == nil {
		_ = w.Close()
		_ = os.Remove(tmp)
	} else {
		info.InplaceReason = "程序目录不可写，无法应用内替换二进制"
		return
	}
	// restart policy 需为 unless-stopped / always，否则进程退出后容器不会自动拉起
	rp := info.RestartPolicy
	if rp != "unless-stopped" && rp != "always" {
		info.InplaceReason = "容器未设置 restart: unless-stopped/always，替换后无法自动重启"
		return
	}
	info.InplaceAvailable = true
}

func splitImageRef(ref string) (repo, tag string) {
	if at := strings.LastIndex(ref, "@"); at > strings.LastIndex(ref, ":") {
		return ref[:at], ""
	}
	if i := strings.LastIndex(ref, ":"); i > strings.LastIndex(ref, "/") {
		return ref[:i], ref[i+1:]
	}
	return ref, "latest"
}

func pruneUndefined(m map[string]any) map[string]any {
	for k, v := range m {
		if v == nil {
			delete(m, k)
		}
	}
	return m
}

/* 由 inspect 结果构造新容器配置：复用卷、端口、网络、环境变量，剔除身份字段 */
func containerConfig(inspect map[string]any, imageRef, version, digest string) map[string]any {
	c, _ := inspect["Config"].(map[string]any)
	hc, _ := inspect["HostConfig"].(map[string]any)
	if c == nil {
		c = map[string]any{}
	}
	if hc == nil {
		hc = map[string]any{}
	}
	binds := []string{}
	if raw, ok := hc["Binds"].([]any); ok {
		for _, b := range raw {
			binds = append(binds, anyStr(b))
		}
	}
	if mounts, ok := inspect["Mounts"].([]any); ok {
		for _, raw := range mounts {
			m, ok := raw.(map[string]any)
			if !ok {
				continue
			}
			typ, src, dst := anyStr(m["Type"]), anyStr(m["Source"]), anyStr(m["Destination"])
			if (typ == "bind" || typ == "volume") && src != "" && dst != "" {
				spec := src + ":" + dst + ":rw"
				if m["RW"] == false {
					spec = src + ":" + dst + ":ro"
				}
				dup := false
				for _, b := range binds {
					if strings.HasPrefix(b, src+":"+dst) {
						dup = true
						break
					}
				}
				if !dup {
					binds = append(binds, spec)
				}
			}
		}
	}
	hostname := anyStr(c["Hostname"])
	if hexIDRe.MatchString(hostname) {
		hostname = ""
	}
	env := []string{}
	if raw, ok := c["Env"].([]any); ok {
		for _, e := range raw {
			env = append(env, anyStr(e))
		}
	}
	setEnv := func(k, v string) {
		if v == "" {
			return
		}
		for i := range env {
			if strings.HasPrefix(env[i], k+"=") {
				env[i] = k + "=" + v
				return
			}
		}
		env = append(env, k+"="+v)
	}
	setEnv("ROS_CENTER_DIGEST", digest)
	if semverTagRe.MatchString(strings.TrimPrefix(version, "v")) || semverTagRe.MatchString(version) {
		setEnv("ROS_CENTER_VERSION", strings.TrimPrefix(version, "v"))
	}
	host := pruneUndefined(map[string]any{
		"Binds":         binds,
		"PortBindings":  hc["PortBindings"],
		"RestartPolicy": hc["RestartPolicy"],
		"NetworkMode":   hc["NetworkMode"],
		"Dns":           hc["Dns"],
		"DnsSearch":     hc["DnsSearch"],
		"ExtraHosts":    hc["ExtraHosts"],
		"Privileged":    hc["Privileged"],
		"CapAdd":        hc["CapAdd"],
		"CapDrop":       hc["CapDrop"],
		"Devices":       hc["Devices"],
		"LogConfig":     hc["LogConfig"],
		"ShmSize":       hc["ShmSize"],
		"Memory":        hc["Memory"],
		"NanoCpus":      hc["NanoCpus"],
		"GroupAdd":      hc["GroupAdd"],
		"SecurityOpt":   hc["SecurityOpt"],
		"ReadonlyRootfs": hc["ReadonlyRootfs"],
		"Tmpfs":         hc["Tmpfs"],
		"Sysctls":       hc["Sysctls"],
	})
	cfg := pruneUndefined(map[string]any{
		"Image":        imageRef,
		"Hostname":     hostname,
		"Domainname":   c["Domainname"],
		"User":         c["User"],
		"Env":          env,
		"Cmd":          c["Cmd"],
		"Entrypoint":   c["Entrypoint"],
		"WorkingDir":   c["WorkingDir"],
		"Labels":       c["Labels"],
		"ExposedPorts": c["ExposedPorts"],
		"Healthcheck":  c["Healthcheck"],
		"StopSignal":   c["StopSignal"],
		"HostConfig":   host,
	})
	if nets, ok := inspect["NetworkSettings"].(map[string]any); ok {
		if networks, ok := nets["Networks"].(map[string]any); ok {
			ec := map[string]any{}
			for name, raw := range networks {
				if name == "bridge" || name == "host" || name == "none" {
					continue
				}
				if nm, ok := raw.(map[string]any); ok {
					if aliases, ok := nm["Aliases"].([]any); ok && len(aliases) > 0 {
						ec[name] = map[string]any{"Aliases": aliases}
					}
				}
			}
			if len(ec) > 0 {
				cfg["NetworkingConfig"] = map[string]any{"EndpointsConfig": ec}
			}
		}
	}
	return cfg
}

func dockerPullImage(ctx context.Context, repo, tag, apiVersion string, onProgress func(stage, msg string, extra map[string]any)) error {
	path := "/images/create?fromImage=" + url.QueryEscape(repo) + "&tag=" + url.QueryEscape(tag)
	if auth := strings.TrimSpace(os.Getenv("DOCKER_REGISTRY_AUTH")); auth != "" {
		path += "&X-Registry-Auth=" + url.QueryEscape(base64.StdEncoding.EncodeToString([]byte(auth)))
	}
	r, err := dockerReq(ctx, "POST", path, nil, apiVersion)
	if err != nil {
		return err
	}
	if err := assertDockerOK(r, "拉取镜像"); err != nil {
		return err
	}
	for _, line := range strings.Split(r.Text, "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		var ev map[string]any
		if json.Unmarshal([]byte(line), &ev) != nil {
			continue
		}
		if msg, ok := ev["error"].(string); ok && msg != "" {
			return errors.New("拉取镜像失败: " + msg)
		}
		if status, ok := ev["status"].(string); ok && onProgress != nil {
			extra := map[string]any{}
			if detail, ok := ev["progressDetail"].(map[string]any); ok {
				cur, cOK := toFloat(detail["current"])
				tot, tOK := toFloat(detail["total"])
				if cOK && cur > 0 {
					extra["loaded"] = int64(cur)
					extra["layer"] = anyStr(ev["id"])
					if tOK && tot > 0 {
						extra["total"] = int64(tot)
						pct := int(cur * 100 / tot)
						if pct > 99 {
							pct = 99
						}
						extra["percent"] = pct
					}
				}
			}
			onProgress("pull", status, extra)
		}
	}
	return nil
}

func toFloat(v any) (float64, bool) {
	switch x := v.(type) {
	case float64:
		return x, true
	case int:
		return float64(x), true
	case json.Number:
		f, err := x.Float64()
		return f, err == nil
	}
	return 0, false
}

/* ---------- 状态文件 ---------- */

func (s *Server) updateFilePath(name string) string {
	return filepath.Join(s.cfg.DataDir, name)
}

func readJSONFile(path string, out any) bool {
	b, err := os.ReadFile(path)
	if err != nil {
		return false
	}
	return json.Unmarshal(b, out) == nil
}

func writeJSONFile(path string, v any) {
	b, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, append(b, '\n'), 0600); err == nil {
		_ = os.Rename(tmp, path)
	}
}

func (s *Server) clearUpdateIO() {
	_ = os.Remove(s.updateFilePath(dockerPending))
	_ = os.Remove(s.updateFilePath(dockerResult))
	_ = os.Remove(s.updateFilePath(desktopPending))
	_ = os.Remove(s.updateFilePath(desktopResult))
}

func (s *Server) readUpdateResult() map[string]any {
	out := map[string]any{}
	if readJSONFile(s.updateFilePath(dockerResult), &out) {
		return out
	}
	if readJSONFile(s.updateFilePath(desktopResult), &out) {
		return out
	}
	return nil
}

func (s *Server) setUpdateBusy(busy bool, version, msg string) {
	state := map[string]any{}
	_ = readJSONFile(s.updateFilePath("update-state.json"), &state)
	st, _ := state["status"].(map[string]any)
	if st == nil {
		st = map[string]any{}
	}
	st["busy"] = busy
	if busy {
		st["progress"] = map[string]any{"stage": "prepare", "message": msg, "at": time.Now().UTC().Format(time.RFC3339)}
		if version != "" {
			st["result"] = nil
		}
	} else {
		st["progress"] = nil
	}
	state["status"] = st
	writeJSONFile(s.updateFilePath("update-state.json"), state)
}

/* 把 update-state.json 的 busy/progress 复位为 idle。
   更新流程结束（helper 写完结果）或进程重启时调用，防止卡在 "busy=true + pull" 的假更新中状态。
   helper 容器内没有 Server 对象，因此用 dataDir 直接定位状态文件。 */
func writeUpdateStateIdle(dataDir string) {
	path := filepath.Join(dataDir, "update-state.json")
	state := map[string]any{}
	if !readJSONFile(path, &state) {
		return
	}
	st, _ := state["status"].(map[string]any)
	if st == nil {
		st = map[string]any{}
	}
	st["busy"] = false
	st["progress"] = nil
	state["status"] = st
	writeJSONFile(path, state)
}

/* ---------- Docker 更新（MoviePilot 式）：容器内替换二进制 + 进程重启 ----------
   不重建容器、不依赖 docker.sock / helper：
   1) 从 GitHub Release 下载 linux 服务端二进制包并校验 sha256；
   2) 原子替换容器可写层的 /app/ros-center；
   3) 主进程延迟优雅退出，由 Docker restart: unless-stopped 重新执行新二进制。
   配置/数据都在挂载的 /app/data，替换过程不受影响。 */

func (s *Server) applyDockerInplaceUpdate(cfg map[string]any, version string) (map[string]any, error) {
	proxy := strings.TrimSpace(anyStr(cfg["proxy"]))
	arch := runtime.GOARCH // amd64 / arm64，与 release 产物命名一致
	if arch != "amd64" && arch != "arm64" {
		return nil, fmt.Errorf("暂不支持的架构 %s（仅 amd64/arm64）", arch)
	}
	exe, err := os.Executable()
	if err != nil {
		exe = "/app/ros-center"
	}
	exe, _ = filepath.Abs(exe)
	base := filepath.Dir(exe) // 通常是 /app
	workDir := filepath.Join(s.cfg.DataDir, "updates")
	_ = os.MkdirAll(workDir, 0700)

	asset := "ros-center-linux-" + arch + ".tar.gz"
	url := "https://github.com/" + updateRepo + "/releases/download/" + version + "/" + asset
	pkgPath := filepath.Join(workDir, asset)
	s.setUpdateProgress(map[string]any{"stage": "download", "message": "正在下载 " + version + " 更新包", "at": time.Now().UTC().Format(time.RFC3339)})
	if err := httpDownload(url, proxy, pkgPath); err != nil {
		return nil, err
	}
	// sha256 校验（配套 .sha256 资源）
	shaURL := url + ".sha256"
	shaPath := filepath.Join(workDir, asset+".sha256")
	if err := httpDownload(shaURL, proxy, shaPath); err == nil {
		want := ""
		if b, e := os.ReadFile(shaPath); e == nil {
			fields := strings.Fields(string(b))
			if len(fields) > 0 {
				want = strings.TrimSpace(fields[0])
			}
		}
		if want != "" {
			if got, e := sha256File(pkgPath); e == nil && !strings.EqualFold(got, want) {
				return nil, errors.New("更新包校验失败（SHA256 不匹配）")
			}
		}
	}

	// 解压到临时目录，取出新二进制
	stage := filepath.Join(workDir, "docker-stage")
	_ = os.RemoveAll(stage)
	if err := untargzTo(pkgPath, stage); err != nil {
		return nil, err
	}
	newBin := filepath.Join(stage, "ros-center")
	if st, e := os.Stat(newBin); e != nil || st.Size() == 0 {
		return nil, errors.New("更新包内未找到 ros-center 二进制")
	}
	// 校验新二进制可执行（ELF 头），避免误替换损坏文件
	if f, e := os.Open(newBin); e == nil {
		head := make([]byte, 4)
		_, _, _ = f.ReadAt(head, 0)
		f.Close()
		if head[0] != 0x7f || head[1] != 'E' || head[2] != 'L' || head[3] != 'F' {
			return nil, errors.New("更新包二进制格式不正确（非 ELF）")
		}
	}

	// 原子替换：写同目录临时文件后 rename，保证跨文件系统也安全
	_ = os.Chmod(newBin, 0755)
	tmp := exe + ".new"
	_ = os.Remove(tmp)
	if err := os.WriteFile(tmp, mustReadFile(newBin), 0755); err != nil {
		return nil, err
	}
	if err := os.Rename(tmp, exe); err != nil {
		_ = os.Remove(tmp)
		return nil, fmt.Errorf("替换程序文件失败: %v", err)
	}
	writeJSONFile(s.updateFilePath(dockerResult), map[string]any{
		"ok": true, "mode": "docker-inplace", "version": version,
		"message": "程序已替换，进程正在重启", "finishedAt": time.Now().UTC().Format(time.RFC3339),
	})
	// 清 busy（写入结果即代表已就绪），随后让进程退出由 restart policy 拉起
	writeUpdateStateIdle(s.cfg.DataDir)
	go func() {
		time.Sleep(1500 * time.Millisecond)
		os.Exit(restartCode)
	}()
	return map[string]any{"ok": true, "busy": false, "mode": "docker-inplace", "version": version,
		"message": "程序已更新，正在重启生效"}, nil
}

func mustReadFile(path string) []byte {
	b, _ := os.ReadFile(path)
	return b
}

/* ---------- Docker 更新（旧）：拉镜像 + 生成计划 + 启动 helper ---------- */

func (s *Server) applyDockerUpdate(cfg map[string]any, version string) (map[string]any, error) {
	info := probeDocker()
	if !info.Available {
		return nil, errors.New(info.Reason)
	}
	if !info.DataMounted {
		return nil, errors.New(info.Reason)
	}
	imageRef := strings.TrimSpace(anyStr(cfg["image"]))
	if imageRef == "" {
		imageRef = info.Image
	}
	repo, tag := splitImageRef(imageRef)
	if cfgTag := strings.TrimSpace(anyStr(cfg["tag"])); cfgTag != "" {
		tag = cfgTag
	}
	if repo == "" {
		return nil, errors.New("未指定镜像仓库")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
	defer cancel()
	s.setUpdateBusy(true, version, "正在拉取新镜像")
	if err := dockerPullImage(ctx, repo, tag, info.ApiVersion, func(stage, msg string, extra map[string]any) {
		p := map[string]any{"stage": stage, "message": msg, "at": time.Now().UTC().Format(time.RFC3339)}
		for k, v := range extra {
			p[k] = v
		}
		s.setUpdateProgress(p)
	}); err != nil {
		s.setUpdateBusy(false, "", "")
		s.writeDockerResult(map[string]any{"ok": false, "mode": "docker", "error": err.Error(), "finishedAt": time.Now().UTC().Format(time.RFC3339)})
		return nil, err
	}
	ins, err := dockerReq(ctx, "GET", "/containers/"+url.PathEscape(info.ContainerID)+"/json", nil, info.ApiVersion)
	if err != nil || assertDockerOK(ins, "读取容器配置") != nil {
		s.setUpdateBusy(false, "", "")
		return nil, errors.New("重建前读取容器配置失败")
	}
	ref := repo + ":" + tag
	imageID := ref
	newDigest := ""
	if img, err := dockerReq(ctx, "GET", "/images/"+url.PathEscape(ref)+"/json", nil, info.ApiVersion); err == nil && img.Status == 200 && img.JSON != nil {
		imageID = anyStr(img.JSON["Id"])
		if digests, ok := img.JSON["RepoDigests"].([]any); ok && len(digests) > 0 {
			parts := strings.SplitN(anyStr(digests[0]), "@", 2)
			if len(parts) == 2 {
				newDigest = parts[1]
			}
		}
	}
	cfgNew := containerConfig(ins.JSON, imageID, version, newDigest)
	plan := dockerPlan{
		CreatedAt:   time.Now().UTC().Format(time.RFC3339),
		Name:        info.ContainerName,
		OldID:       info.ContainerID,
		OldImageRef: info.ImageID,
		OldImageTag: info.Image,
		NewImageRef: imageID,
		NewDigest:   newDigest,
		Version:     version,
		Config:      cfgNew,
		Socket:      dockerSockPath,
	}
	pendingPath := s.updateFilePath(dockerPending)
	writeJSONFile(pendingPath, plan)
	_ = os.Remove(s.updateFilePath(dockerResult))

	workerName := fmt.Sprintf("ros-center-updater-%d", time.Now().Unix())
	binds := []string{}
	if hc, ok := cfgNew["HostConfig"].(map[string]any); ok {
		switch raw := hc["Binds"].(type) {
		case []string:
			binds = append(binds, raw...)
		case []any:
			for _, b := range raw {
				binds = append(binds, anyStr(b))
			}
		}
	}
	// 保险：helper 必须能访问 docker.sock 与数据卷，显式补齐，避免继承时遗漏。
	hasSock, hasData := false, false
	for _, b := range binds {
		if strings.HasPrefix(b, dockerSockPath+":") || b == dockerSockPath {
			hasSock = true
		}
		if strings.Contains(b, ":/app/data") {
			hasData = true
		}
	}
	if !hasSock {
		binds = append(binds, dockerSockPath+":"+dockerSockPath)
	}
	if !hasData && info.DataMount != "" {
		binds = append(binds, info.DataMount+":/app/data:rw")
	}
	workerCfg := map[string]any{
		"Image":        imageID,
		"Entrypoint":   []any{},
		"Cmd":          []string{"/app/ros-center", workerArg, base64.StdEncoding.EncodeToString([]byte(pendingPath))},
		"WorkingDir":   "/app",
		"Env":          []any{},
		"HostConfig":   map[string]any{"Binds": binds, "AutoRemove": true, "RestartPolicy": map[string]any{"Name": "no"}, "NetworkMode": "none"},
		"Labels":       map[string]any{"ros-center.updater": "1"},
	}
	created, err := dockerReq(ctx, "POST", "/containers/create?name="+url.QueryEscape(workerName), workerCfg, info.ApiVersion)
	if err != nil || assertDockerOK(created, "创建更新助手容器") != nil {
		s.setUpdateBusy(false, "", "")
		s.writeDockerResult(map[string]any{"ok": false, "mode": "docker", "error": "创建更新助手容器失败", "finishedAt": time.Now().UTC().Format(time.RFC3339)})
		return nil, errors.New("创建更新助手容器失败")
	}
	workerID := anyStr(created.JSON["Id"])
	started, err := dockerReq(ctx, "POST", "/containers/"+url.PathEscape(workerID)+"/start", nil, info.ApiVersion)
	if err != nil || assertDockerOK(started, "启动更新助手容器") != nil {
		s.setUpdateBusy(false, "", "")
		s.writeDockerResult(map[string]any{"ok": false, "mode": "docker", "error": "启动更新助手容器失败", "finishedAt": time.Now().UTC().Format(time.RFC3339)})
		return nil, errors.New("启动更新助手容器失败")
	}
	return map[string]any{"ok": true, "busy": true, "mode": "docker", "version": version,
		"message": "镜像已拉取，更新助手已接管，服务即将短暂中断"}, nil
}

func (s *Server) setUpdateProgress(p map[string]any) {
	state := map[string]any{}
	_ = readJSONFile(s.updateFilePath("update-state.json"), &state)
	st, _ := state["status"].(map[string]any)
	if st == nil {
		st = map[string]any{}
	}
	st["progress"] = p
	state["status"] = st
	writeJSONFile(s.updateFilePath("update-state.json"), state)
}

func (s *Server) writeDockerResult(result map[string]any) {
	writeJSONFile(s.updateFilePath(dockerResult), result)
}

/* 助手容器内执行：等待响应发出后停旧建新，失败用旧镜像 ID 回滚 */
func RunUpdateWorker(payloadB64 string) {
	// 早期失败也要落盘：否则 helper 静默退出，UI 永远卡在 pull 且没有结果可查。
	fail := func(msg string) {
		fmt.Fprintln(os.Stderr, msg)
	}

	raw, err := base64.StdEncoding.DecodeString(payloadB64)
	if err != nil {
		fail("decode worker payload: " + err.Error())
		return
	}
	var p workerPayload
	if json.Unmarshal(raw, &p) != nil {
		fail("parse worker payload failed")
		return
	}
	var plan dockerPlan
	if !readJSONFile(p.PendingFile, &plan) {
		fail("read pending plan failed: " + p.PendingFile)
		// 尽量把错误写到 pending 同目录，让 UI 能看到失败原因并解除 busy
		dir := filepath.Dir(p.PendingFile)
		writeJSONFile(filepath.Join(dir, dockerResult), map[string]any{
			"ok": false, "mode": "docker", "error": "更新助手读不到计划文件（数据卷未挂载？）",
			"finishedAt": time.Now().UTC().Format(time.RFC3339),
		})
		writeUpdateStateIdle(dir)
		return
	}
	resultDir := filepath.Dir(p.PendingFile)
	resultFile := filepath.Join(resultDir, dockerResult)
	writeResult := func(r map[string]any) {
		writeJSONFile(resultFile, r)
		_ = os.Remove(p.PendingFile)
		// 重建已结束：无论成败都清除 busy，避免数据卷里的陈旧状态被新容器继承
		writeUpdateStateIdle(resultDir)
	}

	time.Sleep(3500 * time.Millisecond)
	ctx := context.Background()
	apiVer := ""
	if v, err := dockerReq(ctx, "GET", "/version", nil, ""); err == nil && v.JSON != nil {
		apiVer = anyStr(v.JSON["ApiVersion"])
	} else {
		writeResult(map[string]any{"ok": false, "mode": "docker", "error": "更新助手无法访问 docker.sock，请确认容器已映射 /var/run/docker.sock", "finishedAt": time.Now().UTC().Format(time.RFC3339)})
		return
	}
	call := func(method, path string, body any) dockerResp {
		r, _ := dockerReq(ctx, method, path, body, apiVer)
		return r
	}
	stop := call("POST", "/containers/"+url.PathEscape(plan.OldID)+"/stop?t=15", nil)
	if stop.Status >= 400 && stop.Status != 304 && stop.Status != 404 {
		writeResult(map[string]any{"ok": false, "error": "停止旧容器失败", "finishedAt": time.Now().UTC().Format(time.RFC3339)})
		return
	}
	rm := call("DELETE", "/containers/"+url.PathEscape(plan.OldID)+"?force=1", nil)
	if rm.Status != 204 && rm.Status != 404 {
		writeResult(map[string]any{"ok": false, "error": "删除旧容器失败", "finishedAt": time.Now().UTC().Format(time.RFC3339)})
		return
	}
	create := call("POST", "/containers/create?name="+url.QueryEscape(plan.Name), plan.Config)
	if create.Status >= 400 || create.JSON == nil || anyStr(create.JSON["Id"]) == "" {
		for _, ref := range []string{plan.OldImageRef, plan.OldImageTag} {
			if ref == "" {
				continue
			}
			cfg := plan.Config
			cfg["Image"] = ref
			rb := call("POST", "/containers/create?name="+url.QueryEscape(plan.Name), cfg)
			if rb.Status < 400 && rb.JSON != nil {
				id := anyStr(rb.JSON["Id"])
				if call("POST", "/containers/"+url.PathEscape(id)+"/start", nil).Status < 400 {
					writeResult(map[string]any{"ok": false, "rolledBack": true, "error": "新容器创建失败，已回滚到旧镜像", "finishedAt": time.Now().UTC().Format(time.RFC3339)})
					return
				}
			}
		}
		writeResult(map[string]any{"ok": false, "error": "新容器创建失败且回滚失败", "finishedAt": time.Now().UTC().Format(time.RFC3339)})
		return
	}
	newID := anyStr(create.JSON["Id"])
	start := call("POST", "/containers/"+url.PathEscape(newID)+"/start", nil)
	if start.Status >= 400 {
		_ = call("DELETE", "/containers/"+url.PathEscape(newID)+"?force=1", nil)
		for _, ref := range []string{plan.OldImageRef, plan.OldImageTag} {
			if ref == "" {
				continue
			}
			cfg := plan.Config
			cfg["Image"] = ref
			rb := call("POST", "/containers/create?name="+url.QueryEscape(plan.Name), cfg)
			if rb.Status < 400 && rb.JSON != nil {
				id := anyStr(rb.JSON["Id"])
				if call("POST", "/containers/"+url.PathEscape(id)+"/start", nil).Status < 400 {
					writeResult(map[string]any{"ok": false, "rolledBack": true, "error": "新容器启动失败，已回滚到旧镜像", "finishedAt": time.Now().UTC().Format(time.RFC3339)})
					return
				}
			}
		}
		writeResult(map[string]any{"ok": false, "error": "新容器启动失败且回滚失败", "finishedAt": time.Now().UTC().Format(time.RFC3339)})
		return
	}
	writeResult(map[string]any{"ok": true, "mode": "docker", "version": plan.Version,
		"image": plan.NewImageRef, "digest": plan.NewDigest,
		"finishedAt": time.Now().UTC().Format(time.RFC3339)})
}

/* ---------- 桌面更新：前端资源增量 + 整包兜底 ---------- */

type desktopInfo struct {
	Available    bool   `json:"available"`
	Reason       string `json:"reason"`
	AppDir       string `json:"appDir"`
	DataDir      string `json:"dataDir"`
	Launcher     bool   `json:"launcher"`
	Writable     bool   `json:"writable"`
	Mode         string `json:"mode"`
	Platform     string `json:"platform"`
	RestartCode  int    `json:"restartCode"`
}

func detectDesktop() desktopInfo {
	exe, err := os.Executable()
	if err != nil {
		exe, _ = os.Getwd()
	}
	appDir := filepath.Dir(exe)
	dataDir := os.Getenv("DATA_DIR")
	if dataDir == "" {
		dataDir = filepath.Join(appDir, "data")
	}
	writable := false
	if f, err := os.OpenFile(filepath.Join(appDir, ".write-test"), os.O_CREATE|os.O_WRONLY, 0600); err == nil {
		f.Close()
		_ = os.Remove(filepath.Join(appDir, ".write-test"))
		writable = true
	}
	info := desktopInfo{AppDir: appDir, DataDir: dataDir, Writable: writable,
		Mode: "desktop", Platform: runtime.GOOS + "/" + runtime.GOARCH, RestartCode: restartCode,
		Launcher: os.Getenv("ROS_LAUNCHER") == "1"}
	if !writable {
		info.Reason = "应用目录不可写，请移动程序到可写目录或以管理员身份运行"
		return info
	}
	info.Available = true
	return info
}

func httpDownload(src, proxy, dst string) error {
	tr := &http.Transport{TLSHandshakeTimeout: 15 * time.Second}
	if proxy != "" {
		pu, err := url.Parse(proxy)
		if err != nil || pu.Host == "" || pu.Scheme != "http" {
			return errors.New("代理地址无效，仅支持 http://[user:pass@]host:port")
		}
		tr.Proxy = http.ProxyURL(pu)
	}
	client := &http.Client{Timeout: 5 * time.Minute, Transport: tr}
	req, err := http.NewRequest("GET", src, nil)
	if err != nil {
		return err
	}
	req.Header.Set("User-Agent", "ros-center-updater/1.0")
	resp, err := client.Do(req)
	if err != nil {
		return errors.New(friendlyNetErr(err))
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("下载更新包返回 HTTP %d", resp.StatusCode)
	}
	f, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0600)
	if err != nil {
		return err
	}
	defer f.Close()
	_, err = io.Copy(f, resp.Body)
	return err
}

func sha256File(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func unzipTo(src, dst string) error {
	z, err := zip.OpenReader(src)
	if err != nil {
		return err
	}
	defer z.Close()
	for _, f := range z.File {
		target := filepath.Join(dst, f.Name)
		rel, err := filepath.Rel(dst, target)
		if err != nil || strings.HasPrefix(rel, "..") {
			return errors.New("更新包包含非法路径: " + f.Name)
		}
		if f.FileInfo().IsDir() {
			_ = os.MkdirAll(target, 0755)
			continue
		}
		_ = os.MkdirAll(filepath.Dir(target), 0755)
		rc, err := f.Open()
		if err != nil {
			continue
		}
		out, err := os.OpenFile(target, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, f.Mode())
		if err != nil {
			rc.Close()
			continue
		}
		_, _ = io.Copy(out, rc)
		out.Close()
		rc.Close()
	}
	return nil
}

func untargzTo(src, dst string) error {
	f, err := os.Open(src)
	if err != nil {
		return err
	}
	defer f.Close()
	gz, err := gzip.NewReader(f)
	if err != nil {
		return err
	}
	defer gz.Close()
	tr := tar.NewReader(gz)
	for {
		h, err := tr.Next()
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
		target := filepath.Join(dst, h.Name)
		rel, err := filepath.Rel(dst, target)
		if err != nil || strings.HasPrefix(rel, "..") {
			return errors.New("更新包包含非法路径: " + h.Name)
		}
		if h.Typeflag == tar.TypeDir {
			_ = os.MkdirAll(target, 0755)
		} else if h.Typeflag == tar.TypeReg {
			_ = os.MkdirAll(filepath.Dir(target), 0755)
			out, err := os.OpenFile(target, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, os.FileMode(h.Mode))
			if err != nil {
				continue
			}
			_, _ = io.Copy(out, tr)
			out.Close()
		}
	}
}

func findAsset(latest map[string]any, want string) map[string]any {
	if assets, ok := latest["assets"].([]map[string]any); ok {
		for _, a := range assets {
			if anyStr(a["name"]) == want {
				return a
			}
		}
	}
	return nil
}

func versionPartsEqual(a, b string) bool {
	if a == "" || b == "" {
		return false
	}
	c, ok := compareVersions(a, b)
	return ok && c == 0
}

func assetNameFor(goos, goarch string) string {
	if goos == "darwin" {
		return "ros-center-desktop-darwin-" + goarch + ".zip"
	}
	if goos == "windows" {
		return "ros-center-desktop-windows-" + goarch + ".zip"
	}
	return "ros-center-desktop-" + goos + "-" + goarch + ".tar.gz"
}

/* 桌面版：优先 public 增量包（只替换前端资源），后端版本变化时下载整包替换 exe */
func (s *Server) applyDesktopUpdate(cfg map[string]any, latest map[string]any, version string) (map[string]any, error) {
	info := detectDesktop()
	if !info.Available {
		return nil, errors.New(info.Reason)
	}
	proxy := strings.TrimSpace(anyStr(cfg["proxy"]))
	goos, goarch := runtime.GOOS, runtime.GOARCH
	workDir := filepath.Join(info.DataDir, "updates")
	_ = os.MkdirAll(workDir, 0700)

	// 增量：仅当运行版本已是最新（说明只是前端资源热更新）时才用 public 包，
	// 不碰正在运行的 exe。新版本发布时后端也变了，必须走整包替换。
	sameVersion := versionPartsEqual(version, s.cfg.Version)
	asset := findAsset(latest, "public-bundle.zip")
	if sameVersion && asset != nil {
		path := filepath.Join(workDir, "public-bundle.zip")
		if err := httpDownload(anyStr(asset["url"]), proxy, path); err != nil {
			return nil, err
		}
		if want := strings.TrimSpace(anyStr(asset["sha256"])); want != "" {
			if got, err := sha256File(path); err == nil && !strings.EqualFold(got, want) {
				return nil, errors.New("前端资源包校验失败（SHA256 不匹配）")
			}
		}
		stage := filepath.Join(workDir, "public-stage")
		_ = os.RemoveAll(stage)
		if err := unzipTo(path, stage); err != nil {
			return nil, err
		}
		writeJSONFile(s.updateFilePath(desktopResult), map[string]any{
			"ok": true, "mode": "desktop-assets", "version": version,
			"message": "前端资源已下载，刷新页面即生效",
			"finishedAt": time.Now().UTC().Format(time.RFC3339),
		})
		return map[string]any{"ok": true, "busy": false, "mode": "desktop-assets", "version": version,
			"message": "前端资源已更新，请刷新页面"}, nil
	}

	// 兜底：整包替换。只有后端版本真的变化时才需要
	wanted := assetNameFor(goos, goarch)
	asset = findAsset(latest, wanted)
	if asset == nil {
		return nil, fmt.Errorf("未找到适配 %s/%s 的更新包（%s）", goos, goarch, wanted)
	}
	path := filepath.Join(workDir, wanted)
	if err := httpDownload(anyStr(asset["url"]), proxy, path); err != nil {
		return nil, err
	}
	stage := filepath.Join(workDir, "full-stage")
	_ = os.RemoveAll(stage)
	if strings.HasSuffix(wanted, ".zip") {
		if err := unzipTo(path, stage); err != nil {
			return nil, err
		}
	} else {
		if err := untargzTo(path, stage); err != nil {
			return nil, err
		}
	}
	pending := map[string]any{
		"createdAt": time.Now().UTC().Format(time.RFC3339),
		"sourceDir": stage, "appDir": info.AppDir, "dataDir": info.DataDir,
		"version": version, "platform": info.Platform,
	}
	writeJSONFile(s.updateFilePath(desktopPending), pending)
	_ = os.Remove(s.updateFilePath(desktopResult))
	go func() {
		time.Sleep(1200 * time.Millisecond)
		if err := spawnDesktopSwapper(info, stage); err != nil {
			writeJSONFile(s.updateFilePath(desktopResult), map[string]any{
				"ok": false, "mode": "desktop-full", "error": err.Error(),
				"finishedAt": time.Now().UTC().Format(time.RFC3339),
			})
		}
	}()
	return map[string]any{"ok": true, "busy": true, "mode": "desktop-full", "version": version,
		"message": "更新包已下载，程序即将替换并重启"}, nil
}

/* 生成平台替换脚本：等待主进程退出后复制新文件并重启 */
func spawnDesktopSwapper(info desktopInfo, stage string) error {
	isWin := strings.HasPrefix(info.Platform, "windows")
	isMac := strings.HasPrefix(info.Platform, "darwin")
	srcBin := filepath.Join(stage, "ros-center-desktop")
	if isWin {
		srcBin += ".exe"
	}
	dstBin := filepath.Join(info.AppDir, "ros-center-desktop")
	if isWin {
		dstBin += ".exe"
	}
	if isMac {
		srcBin = filepath.Join(stage, "Contents", "MacOS", "ros-center-desktop")
		dstBin = filepath.Join(info.AppDir, "Contents", "MacOS", "ros-center-desktop")
	}
	q := func(s string) string { return "'" + strings.ReplaceAll(s, "'", "'\\''") + "'" }
	var script, name string
	var args []string
	if isWin {
		wd := func(s string) string { return strings.ReplaceAll(s, "/", "\\") }
		name = filepath.Join(os.TempDir(), fmt.Sprintf("ros-center-update-%d.bat", time.Now().Unix()))
		script = "@echo off\r\nping -n 4 127.0.0.1 >nul\r\n" +
			fmt.Sprintf("copy /Y \"%s\" \"%s\" >nul\r\n", wd(srcBin), wd(dstBin)) +
			fmt.Sprintf("xcopy /E /Y /I \"%s\" \"%s\" >nul\r\n", wd(filepath.Join(stage, "public")), wd(filepath.Join(info.AppDir, "public"))) +
			fmt.Sprintf("start \"\" \"%s\"\r\ndel \"%%~f0\"\r\n", wd(dstBin))
		args = []string{"/c", name}
	} else {
		name = filepath.Join(os.TempDir(), fmt.Sprintf("ros-center-update-%d.sh", time.Now().Unix()))
		script = "#!/bin/sh\nsleep 3\n" +
			fmt.Sprintf("cp -f %s %s\n", q(srcBin), q(dstBin)) +
			fmt.Sprintf("chmod +x %s\n", q(dstBin)) +
			fmt.Sprintf("cp -R %s/. %s/ 2>/dev/null\n", q(filepath.Join(stage, "public")), q(filepath.Join(info.AppDir, "public"))) +
			fmt.Sprintf("nohup %s >/dev/null 2>&1 &\n", q(dstBin)) +
			"rm -f \"$0\"\n"
		args = []string{name}
	}
	if err := os.WriteFile(name, []byte(script), 0700); err != nil {
		return err
	}
	cmd := exec.Command("sh", args...)
	if isWin {
		cmd = exec.Command("cmd", args...)
	}
	return cmd.Start()
}

/* ---------- 启动参数：helper 模式 ---------- */

func HandleCLI(args []string) bool {
	if len(args) >= 2 && args[0] == workerArg {
		RunUpdateWorker(args[1])
		return true
	}
	return false
}

/* ---------- 自动更新调度：服务端定时检查并应用，不依赖浏览器 ---------- */

var lastAutoApplyKey = ""

/* 启动自愈：清理数据卷中遗留的“假更新中”状态。
   判定为陈旧的条件：busy=true 且没有任何未完成的 pending 计划文件。
   （正常更新进行中一定存在 docker/app update-pending.json；helper 完成后会删除它。） */
func (s *Server) recoverStaleUpdateState() {
	state := map[string]any{}
	if !readJSONFile(s.updateFilePath("update-state.json"), &state) {
		return
	}
	st, _ := state["status"].(map[string]any)
	if st == nil || !toBoolVal(st["busy"], false) {
		return
	}
	for _, name := range []string{dockerPending, desktopPending} {
		if _, err := os.Stat(s.updateFilePath(name)); err == nil {
			return // 仍有进行中的更新计划，保留 busy
		}
	}
	// 有结果文件且标记完成，或没有任何 pending：陈旧状态，复位
	st["busy"] = false
	st["progress"] = nil
	state["status"] = st
	writeJSONFile(s.updateFilePath("update-state.json"), state)
}

func (s *Server) startAutoUpdate() {
	// 启动自愈：若上次更新中断遗留 busy=true，但 pending 计划已不在（说明重建早已结束或服务被中断），
	// 清掉陈旧 busy/progress，避免数据卷继承导致 UI 永远显示“更新中 / 已下载新镜像”。
	s.recoverStaleUpdateState()
	go func() {
		// 启动后先等一小段时间再首次检查，避免与启动流程争抢资源
		time.Sleep(20 * time.Second)
		s.autoUpdateTick()
		t := time.NewTicker(10 * time.Minute)
		defer t.Stop()
		for range t.C {
			s.autoUpdateTick()
		}
	}()
}

func (s *Server) autoUpdateTick() {
	cfg := s.updateConfig(false)
	if !toBoolVal(cfg["enabled"], true) || !toBoolVal(cfg["autoApply"], false) {
		return
	}
	status := s.updateStatus()
	if toBoolVal(status["busy"], false) {
		return
	}
	latest, _ := status["latest"].(map[string]any)
	key := anyStr(latest["version"]) + "|" + anyStr(latest["digest"])
	if !toBoolVal(status["hasUpdate"], false) {
		return
	}
	if key == "" || key == lastAutoApplyKey {
		return
	}
	kind := detectRuntimeKind()
	if kind == "docker" {
		dk := probeDocker()
		if !dk.InplaceAvailable {
			return
		}
	} else if kind == "desktop" {
		dt := detectDesktop()
		if !dt.Available {
			return
		}
	} else {
		return
	}
	version := anyStr(latest["version"])
	var err error
	if kind == "docker" {
		_, err = s.applyDockerInplaceUpdate(cfg, version)
	} else {
		_, err = s.applyDesktopUpdate(cfg, latest, version)
	}
	if err == nil {
		lastAutoApplyKey = key
	}
}
