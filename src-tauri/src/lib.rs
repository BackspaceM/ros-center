use std::env;
use std::fs;
use std::io::Read;
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Listener, Manager, State};

pub struct AppState {
    child: Mutex<Option<Child>>,
    port: Mutex<u16>,
}

fn settings_path() -> PathBuf {
    let base = if cfg!(windows) {
        env::var("LOCALAPPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(|_| dirs_home())
            .join("ROS Center")
    } else {
        dirs_home().join(".ros-center")
    };
    base.join("desktop-settings.json")
}

fn dirs_home() -> PathBuf {
    PathBuf::from(env::var("HOME").or_else(|_| env::var("USERPROFILE")).unwrap_or_else(|_| ".".into()))
}

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(default)]
struct DesktopSettings {
    close_to_tray: bool,
}
impl Default for DesktopSettings {
    fn default() -> Self { Self { close_to_tray: true } }
}

fn load_settings() -> DesktopSettings {
    fs::read_to_string(settings_path())
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}
fn save_settings(s: &DesktopSettings) {
    let p = settings_path();
    if let Some(d) = p.parent() { let _ = fs::create_dir_all(d); }
    let _ = fs::write(&p, serde_json::to_string_pretty(s).unwrap_or_default());
}

#[tauri::command]
fn get_close_to_tray() -> bool { load_settings().close_to_tray }
#[tauri::command]
fn set_close_to_tray(value: bool) { let mut s = load_settings(); s.close_to_tray = value; save_settings(&s); }
#[tauri::command]
fn get_server_port(state: State<'_, AppState>) -> u16 { *state.port.lock().unwrap() }
fn kill_server(state: &State<'_, AppState>) {
    let mut guard = state.child.lock().unwrap();
    if let Some(c) = guard.as_mut() {
        #[cfg(windows)]
        {
            /* Windows 下 Child::kill() 只结束 launcher，node server 会变成孤儿进程继续占端口。
               taskkill /T 结束整棵进程树；CREATE_NO_WINDOW 保证不会闪出 CMD 黑框。 */
            use std::os::windows::process::CommandExt;
            const NO_WINDOW: u32 = 0x0800_0000;
            let pid = c.id().to_string();
            let _ = Command::new("taskkill")
                .args(["/PID", &pid, "/T", "/F"])
                .creation_flags(NO_WINDOW)
                .output();
        }
        #[cfg(not(windows))]
        {
            let _ = c.kill();
        }
    }
}
#[tauri::command]
fn quit_app(app: tauri::AppHandle) {
    let st: State<'_, AppState> = app.state();
    kill_server(&st);
    app.exit(0);
}

fn resource_dir(app: &tauri::AppHandle) -> PathBuf {
    /* 本地调试/绿色版可用环境变量覆盖资源目录 */
    if let Ok(p) = env::var("ROS_TAURI_RESOURCES") { return PathBuf::from(p); }
    app.path().resource_dir().unwrap_or_else(|_| PathBuf::from("."))
}

fn data_dir(app: &tauri::AppHandle) -> PathBuf {
    if let Ok(p) = env::var("ROS_TAURI_DATA") { return PathBuf::from(p); }
    let res = resource_dir(app);
    /* 绿色版：resources 里带 data/；安装版：用系统数据目录 */
    let portable = res.join("data");
    if portable.exists() { return portable; }
    if cfg!(windows) {
        env::var("LOCALAPPDATA").map(PathBuf::from).unwrap_or_else(|_| dirs_home())
            .join("ROS Center")
    } else {
        dirs_home().join("Library").join("Application Support").join("ROS Center")
    }
}

fn sync_app_files(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let res = resource_dir(app);
    let src = res.join("app");
    let data = data_dir(app);
    let dst = data.join("app");
    fs::create_dir_all(&dst).map_err(|e| e.to_string())?;
    /* 首次或 version.json 变化时同步程序源码（保留 data 其它内容） */
    let need = !dst.join("server.js").exists()
        || fs::read_to_string(src.join("version.json")).ok()
            != fs::read_to_string(dst.join("version.json")).ok();
    if need {
        copy_dir(&src, &dst)?;
    }
    Ok(dst)
}

fn copy_dir(src: &PathBuf, dst: &PathBuf) -> Result<(), String> {
    for e in fs::read_dir(src).map_err(|e| e.to_string())? {
        let e = e.map_err(|e| e.to_string())?;
        let to = dst.join(e.file_name());
        if e.path().is_dir() {
            fs::create_dir_all(&to).map_err(|x| x.to_string())?;
            copy_dir(&e.path(), &to)?;
        } else {
            fs::copy(e.path(), &to).map_err(|x| x.to_string())?;
        }
    }
    Ok(())
}

/* 真正确认端口后面是 ROS Center：旧的「只看 TCP 可连 + 首行含 200」会误连其它本地服务。 */
fn health_ok(port: u16) -> bool {
    use std::io::Write;
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    let Ok(mut s) = TcpStream::connect_timeout(&addr, Duration::from_millis(600)) else { return false; };
    let _ = s.set_read_timeout(Some(Duration::from_millis(1200)));
    let _ = s.set_write_timeout(Some(Duration::from_millis(1200)));
    let req = format!("GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\n\r\n", port);
    if s.write_all(req.as_bytes()).is_err() { return false; }
    /* 服务端可能保持 keep-alive：读到目标字段就返回，不等 EOF（否则会白等一个读超时）。 */
    let mut bytes = Vec::new();
    let mut buf = [0u8; 1024];
    loop {
        match s.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                bytes.extend_from_slice(&buf[..n]);
                if String::from_utf8_lossy(&bytes).contains("\"app\":\"ros-center\"") { break; }
            }
            Err(_) => break,
        }
    }
    let resp = String::from_utf8_lossy(&bytes);
    (resp.starts_with("HTTP/1.1 200") || resp.starts_with("HTTP/1.0 200"))
        && resp.contains("\"app\":\"ros-center\"")
}

/* 服务端把真实监听端口写进 data/app-runtime.json；用户改过端口或端口顺延时必须以此为准。 */
fn runtime_port(base: &Path) -> Option<u16> {
    let raw = fs::read_to_string(base.join("data").join("app-runtime.json")).ok()?;
    let v: serde_json::Value = serde_json::from_str(&raw).ok()?;
    if v.get("app").and_then(|x| x.as_str()) != Some("ros-center") { return None; }
    let p = v.get("port")?.as_u64()?;
    if p > 0 && p <= u16::MAX as u64 { Some(p as u16) } else { None }
}

/* 子进程输出写入数据目录，启动失败时用户/我们可以直接看日志。 */
fn server_log(base: &Path) -> Option<fs::File> {
    let dir = base.join("data");
    fs::create_dir_all(&dir).ok()?;
    fs::OpenOptions::new().create(true).append(true).open(dir.join("desktop-server.log")).ok()
}

fn wait_for_server(deadline: Duration, preferred: Option<u16>) -> Option<u16> {
    let t0 = Instant::now();
    let mut ports: Vec<u16> = preferred.into_iter().collect();
    ports.extend(10086..10111u16);
    while t0.elapsed() < deadline {
        for p in &ports {
            if health_ok(*p) { return Some(*p); }
        }
        thread::sleep(Duration::from_millis(250));
    }
    None
}

fn show_startup_error(win: &tauri::WebviewWindow, port: u16) {
    let text = format!(
        "本地服务在 10086–10110 端口上没有响应（最后尝试 {}）。\n\
         请查看日志：Windows %LOCALAPPDATA%\\ROS Center\\data\\desktop-server.log；\
         macOS ~/Library/Application Support/ROS Center/data/desktop-server.log。\n\
         若曾手动改过 WebUI 端口，请确认 data/app-runtime.json 中的 port 与实际一致。",
        port
    );
    let escaped = text.replace('\\', "\\\\").replace('\'', "\\'").replace('\n', "\\n");
    let js = format!(
        "document.body.style.cssText='background:#0b1220;color:#e6e6e6;font:14px/1.8 system-ui;padding:36px';document.body.innerHTML='<h2>ROS Center 启动失败</h2><pre>{}</pre>';",
        escaped
    );
    let _ = win.eval(&js);
}

fn spawn_server(app: &tauri::AppHandle, state: &State<'_, AppState>) -> Result<(), String> {
    let res = resource_dir(app);
    let app_dir = sync_app_files(app)?;
    let (node, launcher) = if cfg!(windows) {
        (res.join("bin").join("node.exe"), app_dir.join("launcher.js"))
    } else {
        (res.join("bin").join("node"), app_dir.join("launcher.js"))
    };
    if !node.exists() { return Err(format!("内置运行时缺失: {}", node.display())); }
    if !launcher.exists() { return Err(format!("程序文件缺失: {}", launcher.display())); }

    let data = data_dir(app);
    let mut cmd = Command::new(&node);
    cmd.arg(&launcher)
        .current_dir(&app_dir)
        .env("ROS_BASE_DIR", &data)
        .env("ROS_DESKTOP", "1")
        .env("HOST", "127.0.0.1")
        .env("ROS_NO_BROWSER", "1")
        .stdin(Stdio::null());
    if let Some(log) = server_log(&data) {
        if let Ok(out) = log.try_clone() { cmd.stdout(Stdio::from(out)); }
        cmd.stderr(Stdio::from(log));
    } else {
        cmd.stdout(Stdio::null()).stderr(Stdio::null());
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        /* CREATE_NO_WINDOW：彻底消除 CMD 黑框 */
        cmd.creation_flags(0x08000000);
    }
    let child = cmd.spawn().map_err(|e| e.to_string())?;
    *state.child.lock().unwrap() = Some(child);
    Ok(())
}

fn show_window(app: &tauri::AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.set_focus();
    }
}

/* Windows：检测 WebView2 Runtime 是否安装；缺失时引导用户安装。
   NSIS 安装器已配置 webview2=download，这里是绿色版/运行时的兜底。 */
#[cfg(windows)]
fn ensure_webview2() {
    use std::os::windows::process::CommandExt;
    use std::process::Command;
    /* CREATE_NO_WINDOW：reg / cmd 均为控制台子系统，不加标志会在启动时闪出黑框 */
    const NO_WINDOW: u32 = 0x08000000;
    let installed = Command::new("reg")
        .args(["query", r"HKLM\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"])
        .creation_flags(NO_WINDOW)
        .output().map(|o| o.status.success()).unwrap_or(false)
        || Command::new("reg")
        .args(["query", r"HKCU\SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"])
        .creation_flags(NO_WINDOW)
        .output().map(|o| o.status.success()).unwrap_or(false);
    if !installed {
        eprintln!("[ros-center] 未检测到 WebView2 Runtime，正在打开安装引导页");
        let _ = Command::new("cmd")
            .args(["/c", "start", "", "https://go.microsoft.com/fwlink/p/?LinkId=2124703"])
            .creation_flags(NO_WINDOW)
            .spawn();
    }
}
#[cfg(not(windows))]
fn ensure_webview2() {}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(AppState { child: Mutex::new(None), port: Mutex::new(10086) })
        .invoke_handler(tauri::generate_handler![
            get_close_to_tray, set_close_to_tray, get_server_port, quit_app
        ])
        .setup(|app| {
            ensure_webview2();
            let handle = app.handle().clone();
            let state: State<'_, AppState> = app.state();
            let base = data_dir(&handle);
            /* 单实例：运行态文件里若已有健康的 ROS Center，直接复用，不再拉起第二个服务。
               同时也解决用户改过 WebUI 端口后桌面壳只扫默认端口导致「连不上」的问题。 */
            let running = runtime_port(&base).filter(|p| health_ok(*p));
            if running.is_none() {
                if let Err(e) = spawn_server(&handle, &state) {
                    eprintln!("[ros-center] 启动服务失败: {}", e);
                }
            }
            let port = running
                .or_else(|| wait_for_server(Duration::from_secs(30), runtime_port(&base)))
                .unwrap_or(10086);
            *state.port.lock().unwrap() = port;

            let win = app.get_webview_window("main").unwrap();
            if health_ok(port) {
                let url = format!("http://127.0.0.1:{}", port);
                match url.parse::<tauri::Url>() {
                    Ok(u) => { let _ = win.navigate(u); }
                    Err(e) => eprintln!("[ros-center] 无效地址 {}: {}", url, e),
                }
            } else {
                /* 不跳到必然失败的 URL：留在内置占位页，直接写明诊断信息。 */
                show_startup_error(&win, port);
            }

            /* 关闭策略：默认最小化到托盘（每次读取设置，WebUI 改后立即生效） */
            let w = win.clone();
            win.on_window_event(move |event| {
                if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                    if load_settings().close_to_tray {
                        api.prevent_close();
                        let _ = w.hide();
                    }
                }
            });

            /* 托盘：左键显示，菜单「打开 / 退出」 */
            let open = MenuItem::with_id(&handle, "open", "打开 ROS Center", true, None::<&str>).unwrap();
            let quit = MenuItem::with_id(&handle, "quit", "退出", true, None::<&str>).unwrap();
            let sep = PredefinedMenuItem::separator(&handle).unwrap();
            let menu = Menu::with_items(&handle, &[&open, &sep, &quit]).unwrap();
            let tray = TrayIconBuilder::new()
                .icon(app.default_window_icon().unwrap().clone())
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, ev| match ev.id.as_ref() {
                    "open" => show_window(app),
                    "quit" => {
                        let st: State<'_, AppState> = app.state();
                        kill_server(&st);
                        app.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, ev| {
                    if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = ev {
                        show_window(tray.app_handle());
                    }
                })
                .build(&handle).unwrap();
            let _ = tray;

            /* 退出时 kill 本地服务子进程（兜底；菜单退出已主动 kill） */
            let h = handle.clone();
            app.listen("tauri://destroyed", move |_| {
                let st: State<'_, AppState> = h.state();
                kill_server(&st);
            });

            show_window(&handle);
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running ROS Center");
}
