package main

import (
	"context"
	"log"
	"net/http"
	"os"
	"os/signal"
	"runtime/debug"
	"strconv"
	"syscall"
	"time"

	"github.com/backspacem/ros-center-go/internal/api"
	"github.com/backspacem/ros-center-go/internal/authdb"
	"github.com/backspacem/ros-center-go/internal/datapath"
	"github.com/backspacem/ros-center-go/internal/dpi"
	"github.com/backspacem/ros-center-go/internal/license"
	"github.com/backspacem/ros-center-go/internal/metrics"
	"github.com/backspacem/ros-center-go/internal/routeros"
)

func main() {
	dataDir := os.Getenv("DATA_DIR")
	if dataDir == "" {
		dataDir = "/app/data"
	}
	port := os.Getenv("PORT")
	if port == "" {
		port = "10086"
	}

	// Go 内存软上限（GOMEMLIMIT）：默认 1.5GiB，可用 GOMEMLIMIT_MB 覆盖。
	// 让 GC 在逼近容器内存上限前主动回收，避免 OOMKill；这是软限制，不影响短期峰值。
	memMB := 1536
	if v := os.Getenv("GOMEMLIMIT_MB"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n >= 256 {
			memMB = n
		}
	}
	debug.SetMemoryLimit(int64(memMB) * 1024 * 1024)
	log.Printf("[mem] GOMEMLIMIT=%dMB", memMB)

	// 全新数据卷首次启动：先建好全部分类子目录，否则 SQLite 直接写 db/ 会因父目录缺失失败。
	if err := datapath.EnsureDirs(dataDir); err != nil {
		log.Fatalf("[datapath] 创建数据目录失败：%v", err)
	}

	/* 一次性整理数据目录：把历史上散放在根目录的 JSON / 密钥按用途归入
	   config/ state/ secret/ 子目录，避免宿主机上一大堆文件难以分辨。
	   必须在任何组件读取这些文件之前执行；幂等且不覆盖已有文件。 */
	if moved := datapath.Migrate(dataDir); len(moved) > 0 {
		log.Printf("[datapath] organized %d file(s) into subfolders: %v", len(moved), moved)
	}
	// SQLite 主库和 WAL/SHM 必须在任何连接打开前一起搬进 db/，否则会破坏数据库。
	if moved := datapath.MigrateDBFiles(dataDir); len(moved) > 0 {
		log.Printf("[datapath] organized %d database file(s) into db/: %v", len(moved), moved)
	}
	if moved := datapath.MigrateArchives(dataDir); len(moved) > 0 {
		log.Printf("[datapath] archived %d legacy file(s): %v", len(moved), moved)
	}

	db, err := authdb.Open(authdb.Config{DataDir: dataDir})
	if err != nil {
		log.Fatalf("[authdb] open failed: %v", err)
	}
	defer db.Close()

	// 旧 auth.json 迁移（仅在 DB 空且文件存在时）
	authFile := datapath.Path(dataDir, "auth.json")
	if len(listUsers(db)) == 0 {
		if _, err := os.Stat(authFile); err == nil {
			if n, err := db.MigrateFromAuthJSON(authFile); err == nil && n > 0 {
				log.Printf("[authdb] migrated %d user(s) from auth.json", n)
				datapath.Archive(dataDir, authFile)
			}
		}
	}

	pool := routeros.NewPool()
	defer pool.CloseAll()

	var store *metrics.Store
	if st, err := metrics.Open(dataDir); err == nil {
		store = st
		defer store.Close()
		// 一次性导入旧 usage.json 的小时累计与接口选择，升级后用量页不归零。
		if legacy := metrics.LegacyUsageHours(dataDir); legacy != nil {
			for dev, hours := range legacy {
				if n := store.ImportUsage(dev, hours); n > 0 {
					log.Printf("[metrics] imported %d hour bucket(s) for device %s", n, dev)
				}
			}
		}
		if n := store.ImportLegacyUsageSelections(dataDir); n > 0 {
			log.Printf("[metrics] migrated interface selection for %d device(s)", n)
		}
		// 旧文件已完成导入，改名归档，之后用量只写 metrics.db。
		usageFile := datapath.Path(dataDir, "usage.json")
		if _, err := os.Stat(usageFile); err == nil {
			if datapath.Archive(dataDir, usageFile) {
				log.Printf("[metrics] legacy usage.json archived as archive/usage.json.migrated")
			}
		}
	} else {
		log.Printf("[metrics] history disabled: %v", err)
	}

	// 流量识别（内置 IPFIX/TZSP 采集 + 识别库），随主程序启动，不再需要单独容器。
	var dpiSvc *dpi.Service
	if svc, err := dpi.Open(dataDir); err == nil {
		dpiSvc = svc
		svc.Start()
		defer svc.Close()
	} else {
		log.Printf("[dpi] disabled: %v", err)
	}

	licMgr, err := license.New(dataDir, license.PublicKey())
	if err != nil {
		log.Fatalf("[license] init failed: %v", err)
	}
	if licSt := licMgr.Status(); licSt.Required {
		log.Printf("[license] machine=%s licensed=%v tier=%s reason=%s",
			licSt.MachineID, licSt.Licensed, licSt.Tier, licSt.Reason)
	} else {
		log.Printf("[license] gate disabled (ROS_LICENSE_OFF=1 + secret/license-off.allow) — emergency bypass active")
	}

	srv := api.NewServer(api.Config{
		DB:        db,
		Pool:      pool,
		Metrics:   store,
		DPI:       dpiSvc,
		DataDir:   dataDir,
		PublicDir: os.Getenv("PUBLIC_DIR"),
		Version:   api.Version,
		License:   licMgr,
	})

	httpServer := &http.Server{
		Addr:              "0.0.0.0:" + port,
		Handler:           srv,
		ReadHeaderTimeout: 10 * time.Second,
	}
	// SIGTERM（docker stop）不再直接杀进程：先停接新请求、等在途请求结束，
	// main 正常返回后按 defer 逆序关闭各组件（dpi 会做最后一次落库）。
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, os.Interrupt)
	defer stop()
	shutdownDone := make(chan struct{})
	go func() {
		defer close(shutdownDone)
		<-ctx.Done()
		log.Printf("[ros-center-go] shutting down...")
		shCtx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
		defer cancel()
		if err := httpServer.Shutdown(shCtx); err != nil {
			log.Printf("[server] shutdown: %v", err)
		}
	}()

	log.Printf("[ros-center-go] listening on %s (data=%s)", httpServer.Addr, dataDir)
	if err := httpServer.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		log.Fatalf("[server] %v", err)
	}
	<-shutdownDone
}

func listUsers(db *authdb.DB) []authdb.User {
	users, _ := db.ListUsers()
	return users
}
