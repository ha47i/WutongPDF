//! Tauri 后端：文件关联、冷启动路径、macOS open 事件、fs 作用域。
//!
//! 设计要点：
//! 1. 多实例：**不注册** `tauri-plugin-single-instance`。Windows/Linux 每次双击
//!    都是一次独立进程，每个进程一个窗口、一份独立的 documentStore/annotator，
//!    互不干扰。窗口内的“打开”仍然是切换当前窗口的文档。
//! 2. 冷启动：Windows/Linux 双击关联文件时路径在 argv 里，先解析并存入 managed state，
//!    前端启动后通过 `get_initial_pdf_path` 取走。
//! 3. macOS：文件关联由 LaunchServices 以 `RunEvent::Opened` 形式送到**已运行实例**，
//!    这里把路径 emit 给当前窗口（或先缓存，等 `frontend_ready` 冲刷），
//!    所以 macOS 上表现为“当前窗口打开新文件”；Windows/Linux 才是真正的多进程多窗口。
//! 4. 来自 argv / macOS open 事件 / 拖拽的路径不在 fs 插件默认作用域内，这里统一调用
//!    `fs_scope().allow_file()` 精确放行（dialog 选中的路径由插件自动放行）。

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};

use tauri::{Emitter, Manager};
use tauri_plugin_fs::FsExt;

const OPEN_PDF_EVENT: &str = "open-pdf";

/// 冷启动/热启动路径的前端交接状态。
#[derive(Default)]
struct OpenState {
    /// 冷启动时传入的路径（只保留第一个）。
    initial: Mutex<Option<String>>,
    /// 前端尚未就绪时收到的热启动路径（macOS open 事件）。
    pending: Mutex<Vec<String>>,
    /// 前端是否已经注册 `open-pdf` 监听（由 `frontend_ready` 置位）。
    ready: AtomicBool,
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
#[derive(Clone, serde::Serialize)]
struct OpenPdfPayload {
    path: String,
}

fn debug_log(message: impl AsRef<str>) {
    #[cfg(debug_assertions)]
    eprintln!("[wutong-pdf] {}", message.as_ref());
}

fn has_pdf_extension(path: &Path) -> bool {
    path.extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| extension.eq_ignore_ascii_case("pdf"))
}

/// 把命令行参数解析成绝对路径。
/// 支持 `C:\a b\c.pdf`、`"/home/a b/c.pdf"`、`file:///C:/a.pdf` 三种形态。
fn path_from_argument(raw: &str, cwd: Option<&Path>) -> Option<PathBuf> {
    let trimmed = raw.trim().trim_matches('"');
    if trimmed.is_empty() || trimmed.starts_with('-') {
        return None;
    }

    let path = if trimmed.starts_with("file:") {
        tauri::Url::parse(trimmed)
            .ok()
            .and_then(|url| url.to_file_path().ok())?
    } else {
        let candidate = PathBuf::from(trimmed);
        match (candidate.is_absolute(), cwd) {
            (true, _) => candidate,
            (false, Some(dir)) => dir.join(candidate),
            (false, None) => candidate,
        }
    };

    if !has_pdf_extension(&path) {
        return None;
    }
    Some(path)
}

/// 从一组参数里提取真实存在的 .pdf 文件路径（去重、转绝对路径）。
fn collect_pdf_paths<I, S>(args: I, cwd: Option<&Path>) -> Vec<String>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let mut paths: Vec<String> = Vec::new();
    for argument in args {
        let Some(path) = path_from_argument(argument.as_ref(), cwd) else {
            continue;
        };
        if !path.is_file() {
            debug_log(format!("忽略不存在的文件参数: {}", path.display()));
            continue;
        }
        let path = std::path::absolute(&path).unwrap_or(path);
        let text = path.to_string_lossy().to_string();
        if !paths.contains(&text) {
            paths.push(text);
        }
    }
    paths
}

/// 把路径加入 fs 插件作用域，让前端可以用 plugin-fs 读写它。
fn allow_fs_path(app: &tauri::AppHandle, path: &str) {
    match app.fs_scope().allow_file(path) {
        Ok(()) => debug_log(format!("fs scope += {path}")),
        Err(error) => eprintln!("[wutong-pdf] 加入文件作用域失败 {path}: {error}"),
    }
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn focus_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

/// 操作系统送来一个/多个 PDF（仅 macOS 的 RunEvent::Opened 会走这里）。
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn handle_os_open(app: &tauri::AppHandle, paths: Vec<String>) {
    if paths.is_empty() {
        // 没有文件参数也是“再次启动应用”：把已有窗口提到前台。
        focus_main_window(app);
        return;
    }

    let state = app.state::<OpenState>();
    for path in paths {
        allow_fs_path(app, &path);

        // 先判 ready 只能作为快路径；真正的判定要在 pending 锁内再做一次：
        // 否则 frontend_ready 可能刚好在这个窗口里置位并取走空队列，导致路径丢失。
        let mut queued = false;
        if !state.ready.load(Ordering::SeqCst) {
            if let Ok(mut pending) = state.pending.lock() {
                if !state.ready.load(Ordering::SeqCst) {
                    debug_log(format!("前端未就绪，缓存路径: {path}"));
                    pending.push(path.clone());
                    queued = true;
                }
            }
        }

        if !queued {
            debug_log(format!("emit {OPEN_PDF_EVENT}: {path}"));
            if let Err(error) = app.emit(OPEN_PDF_EVENT, OpenPdfPayload { path: path.clone() }) {
                eprintln!("[wutong-pdf] emit {OPEN_PDF_EVENT} 失败: {error}");
            }
        }
    }
    focus_main_window(app);
}

/// 冷启动路径：前端启动时调用一次，读取后清空。
#[tauri::command]
fn get_initial_pdf_path(state: tauri::State<'_, OpenState>) -> Option<String> {
    state
        .initial
        .lock()
        .ok()
        .and_then(|mut initial| initial.take())
}

/// 前端已注册 `open-pdf` 监听：返回并清空期间缓存的热启动路径。
#[tauri::command]
fn frontend_ready(app: tauri::AppHandle, state: tauri::State<'_, OpenState>) -> Vec<String> {
    // 置位和取队列必须在同一把锁内，避免与 handle_os_open 的“检查 ready”交错。
    let pending = match state.pending.lock() {
        Ok(mut pending) => {
            state.ready.store(true, Ordering::SeqCst);
            std::mem::take(&mut *pending)
        }
        Err(_) => {
            state.ready.store(true, Ordering::SeqCst);
            Vec::new()
        }
    };
    for path in &pending {
        allow_fs_path(&app, path);
    }
    debug_log(format!(
        "frontend_ready，冲刷 {} 个待打开路径",
        pending.len()
    ));
    pending
}

/// 把任意前端传来的路径（拖拽、另存为目标）加入 fs 作用域。
/// 保存目标文件可能还不存在，因此这里不要求 `is_file()`。
#[tauri::command]
fn allow_pdf_path(app: tauri::AppHandle, path: String) -> Result<String, String> {
    let candidate =
        path_from_argument(&path, None).ok_or_else(|| format!("不是有效的 PDF 路径：{path}"))?;
    let candidate = std::path::absolute(&candidate).unwrap_or(candidate);
    app.fs_scope()
        .allow_file(&candidate)
        .map_err(|error| error.to_string())?;
    Ok(candidate.to_string_lossy().to_string())
}

/// 新开一个独立应用窗口（多实例模式下等同于再启动一个进程）。
#[tauri::command]
fn open_new_window() -> Result<(), String> {
    let executable = std::env::current_exe().map_err(|error| error.to_string())?;
    std::process::Command::new(executable)
        .spawn()
        .map(|_| ())
        .map_err(|error| error.to_string())
}

/// 用系统默认浏览器打开 http(s) 链接（关于页的占位链接）。
#[tauri::command]
fn open_external_url(url: String) -> Result<(), String> {
    let url = url.trim().to_string();
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err("只允许打开 http/https 链接".to_string());
    }
    #[cfg(target_os = "windows")]
    let result = std::process::Command::new("rundll32")
        .args(["url.dll,FileProtocolHandler", &url])
        .spawn();
    #[cfg(target_os = "macos")]
    let result = std::process::Command::new("open").arg(&url).spawn();
    #[cfg(all(unix, not(target_os = "macos")))]
    let result = std::process::Command::new("xdg-open").arg(&url).spawn();
    result.map(|_| ()).map_err(|error| error.to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let cwd = std::env::current_dir().ok();
    let initial_paths = collect_pdf_paths(std::env::args().skip(1), cwd.as_deref());
    debug_log(format!(
        "冷启动参数: {:?} -> {:?}",
        std::env::args().collect::<Vec<_>>(),
        initial_paths
    ));

    let mut initial = initial_paths.into_iter();
    let state = OpenState {
        initial: Mutex::new(initial.next()),
        pending: Mutex::new(initial.collect()),
        ready: AtomicBool::new(false),
    };

    // 多实例：不注册 single-instance 插件。每次启动都是独立进程和窗口。
    let app = tauri::Builder::default()
        .manage(state)
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![
            get_initial_pdf_path,
            frontend_ready,
            allow_pdf_path,
            open_new_window,
            open_external_url
        ])
        .setup(|app| {
            // 前端启动前先把冷启动路径放进作用域，避免第一次 readFile 被拒。
            let state = app.state::<OpenState>();
            let initial = state.initial.lock().ok().and_then(|path| path.clone());
            let pending = state
                .pending
                .lock()
                .map(|paths| paths.clone())
                .unwrap_or_default();
            for path in initial.into_iter().chain(pending) {
                allow_fs_path(app.handle(), &path);
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    app.run(|app_handle, event| {
        // macOS 的文件关联不走 argv，而是通过 open-url 变成 RunEvent::Opened。
        #[cfg(target_os = "macos")]
        if let tauri::RunEvent::Opened { urls } = event {
            let paths: Vec<String> = urls
                .iter()
                .filter_map(|url| url.to_file_path().ok())
                .filter(|path| path.is_file())
                .filter(|path| has_pdf_extension(path))
                .map(|path| {
                    std::path::absolute(&path)
                        .unwrap_or(path)
                        .to_string_lossy()
                        .to_string()
                })
                .collect();
            handle_os_open(app_handle, paths);
        }

        #[cfg(not(target_os = "macos"))]
        {
            let _ = (app_handle, event);
        }
    });
}
