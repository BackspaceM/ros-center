package api

/* 应用内更新执行器：Docker 版下载发布包并原子替换容器内的 ros-center 二进制（由 Docker 重启策略拉起新进程）；
   桌面版优先下载 public 前端资源增量包，后端版本变化时再下载对应平台整包替换。
   网络请求复用更新配置里的代理 / 镜像源，因此天然支持「网络与高级选项」。 */

import (
	"archive/tar"
	"archive/zip"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/backspacem/ros-center-go/internal/datapath"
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

func envInplaceRestartPolicy() string {
	for _, key := range []string{"ROS_RESTART_POLICY", "ROS_DOCKER_RESTART_POLICY"} {
		if v := strings.TrimSpace(os.Getenv(key)); v != "" {
			return v
		}
	}
	return ""
}

func probeDocker() dockerInfo {
	st, err := os.Stat(dockerSockPath)
	info := dockerInfo{Socket: dockerSockPath, ProcessUid: os.Getuid(), ProcessGid: os.Getgid()}
	/* 应用内替换二进制不依赖 docker.sock，但必须知道容器有自动重启策略。
	   先用 compose 显式声明的策略探测，即使没映射 socket 也能显示更新按钮；
	   后面若 socket 可用，再用 Docker 实际返回的策略覆盖复核。 */
	if rp := envInplaceRestartPolicy(); rp != "" {
		info.RestartPolicy = rp
	}
	probeDockerInplace(&info)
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
	// 这里用 Docker 实际返回的策略覆盖 compose 环境变量，避免声明与实际不一致时误判。
	probeDockerInplace(&info)
	return info
}

/* 探测“应用内替换二进制”能力，写入 dockerInfo 的 Inplace* 字段。 */
func probeDockerInplace(info *dockerInfo) {
	info.InplaceAvailable = false
	info.InplaceReason = ""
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
	if rp == "" {
		info.InplaceReason = "无法读取容器 restart 策略；请在 compose 设置 ROS_RESTART_POLICY=unless-stopped，或映射 /var/run/docker.sock"
		return
	}
	if rp != "unless-stopped" && rp != "always" {
		info.InplaceReason = "容器未设置 restart: unless-stopped/always，替换后无法自动重启"
		return
	}
	info.InplaceAvailable = true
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
	return datapath.Path(s.cfg.DataDir, name)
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
	_ = os.MkdirAll(filepath.Dir(path), 0o700)
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, append(b, '\n'), 0600); err == nil {
		_ = os.Rename(tmp, path)
	}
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

/*
把 update-state.json 的 busy/progress 复位为 idle。

	更新流程结束（helper 写完结果）或进程重启时调用，防止卡在 "busy=true + pull" 的假更新中状态。
	helper 容器内没有 Server 对象，因此用 dataDir 直接定位状态文件。
*/
func writeUpdateStateIdle(dataDir string) {
	path := datapath.Path(dataDir, "update-state.json")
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

/* ---------- Docker 更新（MoviePilot 式）：容器内替换二进制与前端资源 + 进程重启 ----------
   不重建容器、不依赖 docker.sock / helper：
   1) 从 GitHub Release 下载 linux 服务端二进制包与 public-bundle.zip，分别校验 sha256；
   2) 原子替换容器可写层的 /app/ros-center，并把前端资源覆盖到 cfg.PublicDir（通常为 /app/public）；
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
		_, _ = f.ReadAt(head, 0)
		f.Close()
		if head[0] != 0x7f || head[1] != 'E' || head[2] != 'L' || head[3] != 'F' {
			return nil, errors.New("更新包二进制格式不正确（非 ELF）")
		}
	}

	// 前端资源：与二进制同版本的 public-bundle.zip 覆盖到容器可写层。
	// 旧逻辑只替换二进制，导致版本号已更新但页面仍是镜像里打包的旧 JS/CSS。
	pubAsset := "public-bundle.zip"
	pubURL := "https://github.com/" + updateRepo + "/releases/download/" + version + "/" + pubAsset
	pubPath := filepath.Join(workDir, pubAsset)
	s.setUpdateProgress(map[string]any{"stage": "download", "message": "正在下载 " + version + " 前端资源", "at": time.Now().UTC().Format(time.RFC3339)})
	if err := httpDownload(pubURL, proxy, pubPath); err != nil {
		return nil, err
	}
	pubSHAURL, pubSHAPath := pubURL+".sha256", filepath.Join(workDir, pubAsset+".sha256")
	if err := httpDownload(pubSHAURL, proxy, pubSHAPath); err == nil {
		if b, e := os.ReadFile(pubSHAPath); e == nil {
			fields := strings.Fields(string(b))
			if len(fields) > 0 {
				want := strings.TrimSpace(fields[0])
				if got, e := sha256File(pubPath); e == nil && want != "" && !strings.EqualFold(got, want) {
					return nil, errors.New("前端资源包校验失败（SHA256 不匹配）")
				}
			}
		}
	}
	publicStage := filepath.Join(workDir, "public-stage")
	_ = os.RemoveAll(publicStage)
	if err := unzipTo(pubPath, publicStage); err != nil {
		return nil, err
	}
	s.setUpdateProgress(map[string]any{"stage": "apply", "message": "正在替换前端资源", "at": time.Now().UTC().Format(time.RFC3339)})
	if err := copyStaticAssets(filepath.Join(publicStage, "public"), s.cfg.PublicDir); err != nil {
		return nil, fmt.Errorf("替换前端资源失败: %v", err)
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
	// 二进制与前端都已替换成功，清理下载的更新包与解压临时目录，避免反复更新越攒越多。
	cleanupUpdateDownloads(workDir, true)
	writeJSONFile(s.updateFilePath(dockerResult), map[string]any{
		"ok": true, "mode": "docker-inplace", "version": version, "assets": true,
		"message": "程序与前端资源已替换，进程正在重启", "finishedAt": time.Now().UTC().Format(time.RFC3339),
	})
	// 清 busy（写入结果即代表已就绪），随后让进程退出由 restart policy 拉起
	writeUpdateStateIdle(s.cfg.DataDir)
	go func() {
		time.Sleep(1500 * time.Millisecond)
		os.Exit(restartCode)
	}()
	return map[string]any{"ok": true, "busy": false, "mode": "docker-inplace", "version": version,
		"assets": true, "message": "程序与前端资源已更新，正在重启生效"}, nil
}

/*
把更新包中的 public 目录覆盖到运行中的静态资源目录；逐文件原子替换。

	先覆盖更新包内的全部文件，再删除目标目录里更新包已不含的旧文件，
	避免旧版本遗留下来的 JS/CSS 越积越多、甚至被浏览器误加载。
*/
func copyStaticAssets(src, dst string) error {
	st, err := os.Stat(src)
	if err != nil || !st.IsDir() {
		return errors.New("更新包内未找到 public 目录")
	}
	if err := os.MkdirAll(dst, 0755); err != nil {
		return err
	}
	// 记录更新包内的相对路径（含文件与目录），用于后面清理已移除的旧文件。
	incoming := map[string]bool{}
	if err := filepath.Walk(src, func(path string, info os.FileInfo, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		rel, err := filepath.Rel(src, path)
		if err != nil {
			return err
		}
		if rel != "." {
			incoming[filepath.ToSlash(rel)] = true
		}
		return nil
	}); err != nil {
		return err
	}
	err = filepath.Walk(src, func(path string, info os.FileInfo, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		rel, err := filepath.Rel(src, path)
		if err != nil {
			return err
		}
		// filepath.Walk 会先访问 src 根目录本身，此时 rel 为 "."。
		// 这是遍历起点，不是更新包内的条目，应跳过而不是判为非法路径。
		if rel == "." {
			if info.IsDir() {
				return nil
			}
			return errors.New("更新包包含非法路径: " + path)
		}
		if rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
			return errors.New("更新包包含非法路径: " + path)
		}
		target := filepath.Join(dst, rel)
		if info.IsDir() {
			return os.MkdirAll(target, 0755)
		}
		b, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		if err := os.MkdirAll(filepath.Dir(target), 0755); err != nil {
			return err
		}
		mode := info.Mode().Perm()
		if mode == 0 {
			mode = 0644
		}
		tmp := target + ".new"
		if err := os.WriteFile(tmp, b, mode); err != nil {
			return err
		}
		return os.Rename(tmp, target)
	})
	if err != nil {
		return err
	}
	// 清理目标目录里更新包已不含的旧文件（含 .new 残留与空目录），
	// 只删文件/空目录，不动目录本身，避免误伤；失败不阻断更新，仅忽略。
	_ = filepath.Walk(dst, func(path string, info os.FileInfo, walkErr error) error {
		if walkErr != nil || path == dst {
			return nil
		}
		rel, err := filepath.Rel(dst, path)
		if err != nil {
			return nil
		}
		r := filepath.ToSlash(rel)
		if incoming[r] {
			return nil
		}
		if info.IsDir() {
			// 空目录才删；非空目录留给下轮（其内文件被删后会变空）。
			entries, e := os.ReadDir(path)
			if e == nil && len(entries) == 0 {
				_ = os.Remove(path)
			}
			return nil
		}
		_ = os.Remove(path)
		return nil
	})
	return nil
}

/*
清理更新缓存：删除 data/updates 下下载的安装包、校验文件与解压临时目录。

	这些文件只用于本次更新，更新成功后不再需要；保留会随每次更新越积越多。
	状态/结果文件（docker-result.json 等）在 DataDir 根，不在此目录，不受影响。
	保守起见只删除本更新器产生的已知文件名与 stage 目录，不递归清空整个目录。
*/
func cleanupUpdateDownloads(workDir string, includeStages bool) {
	_ = os.MkdirAll(workDir, 0700)
	entries, err := os.ReadDir(workDir)
	if err != nil {
		return
	}
	for _, e := range entries {
		name := e.Name()
		keep := false
		// 状态/计划类文件保留（兼容放在 updates 目录内的旧布局）
		for _, k := range []string{"docker-result.json", "desktop-result.json", "desktop-pending.json",
			"update-state.json", "update-pending.json", "app-update-pending.json", "app-update-result.json"} {
			if name == k {
				keep = true
				break
			}
		}
		if keep {
			continue
		}
		// 下载包（.tar.gz / .zip / .sha256）与解压目录（*-stage）均可清理
		isDownload := strings.HasSuffix(name, ".tar.gz") || strings.HasSuffix(name, ".zip") ||
			strings.HasSuffix(name, ".sha256")
		isStage := includeStages && e.IsDir() && (strings.HasSuffix(name, "-stage") || strings.HasSuffix(name, "-stage-new"))
		if isDownload || isStage {
			_ = os.RemoveAll(filepath.Join(workDir, name))
		}
	}
}

func mustReadFile(path string) []byte {
	b, _ := os.ReadFile(path)
	return b
}

/* ---------- Docker 更新（旧）：拉镜像 + 生成计划 + 启动 helper ---------- */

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

/* ---------- 桌面更新：前端资源增量 + 整包兜底 ---------- */

type desktopInfo struct {
	Available   bool   `json:"available"`
	Reason      string `json:"reason"`
	AppDir      string `json:"appDir"`
	DataDir     string `json:"dataDir"`
	Launcher    bool   `json:"launcher"`
	Writable    bool   `json:"writable"`
	Mode        string `json:"mode"`
	Platform    string `json:"platform"`
	RestartCode int    `json:"restartCode"`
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
		// 下载包已解压使用，清掉安装包本体；stage 可能仍需被页面刷新使用，暂不删。
		cleanupUpdateDownloads(workDir, false)
		writeJSONFile(s.updateFilePath(desktopResult), map[string]any{
			"ok": true, "mode": "desktop-assets", "version": version,
			"message":    "前端资源已下载，刷新页面即生效",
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
	// 整包已解压到 stage，下载的安装包不再需要；stage 供替换脚本使用，保留到下次更新覆盖。
	cleanupUpdateDownloads(workDir, false)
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

/* ---------- 自动更新调度：服务端定时检查并应用，不依赖浏览器 ---------- */

var lastAutoApplyKey = ""

/*
启动自愈：清理数据卷中遗留的“假更新中”状态。

	判定为陈旧的条件：busy=true 且没有任何未完成的 pending 计划文件。
	（兼容旧版本遗留的 docker/app update-pending.json；当前二进制替换路径不写 pending。）
*/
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
