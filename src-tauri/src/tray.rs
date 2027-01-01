//! 系统托盘：状态色图标 + 右键菜单（服务控制 / 窗口 / 退出）。
//!
//! 图标随状态机变色，菜单项按当前阶段启用/禁用；
//! 状态更新统一走 `update()`，由 ServerManager 的状态变迁（emit_state）触发。

use crate::server::ServerManager;
use crate::state::ServerStatus;
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
use std::sync::Arc;
use tauri::menu::{Menu, MenuBuilder, MenuEvent, MenuItem, PredefinedMenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Emitter, Manager};

pub const TRAY_ID: &str = "tray";

/// 退出意图标记：置位后主窗口 close-requested 不再拦截，app.exit() 才能真正结束。
static QUITTING: AtomicBool = AtomicBool::new(false);
/// 上一次更新过的阶段（idx），阶段没变就不重复 set_icon，减少 SNI D-Bus 抖动。
static LAST_PHASE: AtomicU8 = AtomicU8::new(99);
static LAST_ADDR: std::sync::OnceLock<std::sync::Mutex<String>> = std::sync::OnceLock::new();
static LAST_ENGINE: std::sync::OnceLock<std::sync::Mutex<String>> = std::sync::OnceLock::new();

// 状态图标（32x32 PNG，脚本生成：tools 见 make-tray-icons）
const ICON_RUNNING: &[u8] = include_bytes!("../icons/tray/running.png");
const ICON_ACTIVE: &[u8] = include_bytes!("../icons/tray/active.png");
const ICON_FAILED: &[u8] = include_bytes!("../icons/tray/failed.png");
const ICON_OFFLINE: &[u8] = include_bytes!("../icons/tray/offline.png");

/// 阶段 → 图标文件名（可单测的映射）。
pub fn icon_file(phase: &str) -> &'static str {
    match phase {
        "running" => "running.png",
        "failed" => "failed.png",
        "offline" | "stopping" => "offline.png",
        // starting / loading
        _ => "active.png",
    }
}

fn icon_bytes(phase: &str) -> &'static [u8] {
    match icon_file(phase) {
        "running.png" => ICON_RUNNING,
        "active.png" => ICON_ACTIVE,
        "failed.png" => ICON_FAILED,
        _ => ICON_OFFLINE,
    }
}

fn icon_image(phase: &str) -> Option<tauri::image::Image<'static>> {
    // 运行时解码 PNG → RGBA（图标由脚本一次性生成，尺寸 32x32）
    let decoder = png::Decoder::new(std::io::Cursor::new(icon_bytes(phase)));
    let mut reader = decoder.read_info().ok()?;
    let buf_size = reader.output_buffer_size()?;
    let mut buf = vec![0u8; buf_size];
    let info = reader.next_frame(&mut buf).ok()?;
    buf.truncate(info.buffer_size());
    Some(tauri::image::Image::new_owned(buf, info.width, info.height))
}

/// 阶段 → 内部索引（用于"是否变化"的比较，可单测）。
pub fn phase_idx(phase: &str) -> u8 {
    match phase {
        "offline" => 0,
        "starting" => 1,
        "loading" => 2,
        "running" => 3,
        "stopping" => 4,
        "failed" => 5,
        _ => 0,
    }
}

/// 引擎模式 → 托盘显示名称（可单测）。
pub fn engine_label(engine_mode: &str) -> &'static str {
    if engine_mode == "llama" {
        "llama-server"
    } else {
        "radiance"
    }
}

/// 托盘提示 / 菜单状态行文案。
pub fn status_text(status: &ServerStatus) -> String {
    let eng = engine_label(status.engine_mode.as_str());
    match status.phase.as_str() {
        "running" => format!("{eng}: 运行中 ({})", status.address),
        "starting" => format!("{eng}: 启动中…"),
        "loading" => format!("{eng}: 加载模型中…"),
        "stopping" => format!("{eng}: 停止中…"),
        "failed" => format!("{eng}: 失败"),
        _ => format!("{eng}: 离线"),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MenuFlags {
    pub start: bool,
    pub stop: bool,
    pub restart: bool,
    pub web_ui: bool,
}

/// 阶段 → 菜单启用矩阵。
pub fn menu_flags(phase: &str) -> MenuFlags {
    match phase {
        "offline" | "failed" => MenuFlags {
            start: true,
            stop: false,
            restart: false,
            web_ui: false,
        },
        "running" => MenuFlags {
            start: false,
            stop: true,
            restart: true,
            web_ui: true,
        },
        "starting" | "loading" => MenuFlags {
            start: false,
            stop: true,
            restart: true,
            web_ui: false,
        },
        // stopping
        _ => MenuFlags {
            start: false,
            stop: false,
            restart: false,
            web_ui: false,
        },
    }
}

fn set_quitting() {
    QUITTING.store(true, Ordering::Relaxed);
}

/// 主窗口 close-requested 处理用：正在退出时放行真实关闭。
pub fn is_quitting() -> bool {
    QUITTING.load(Ordering::Relaxed)
}

/// 状态变迁后调用：阶段变化时换图标 + 重建菜单（状态行与启用矩阵）+ tooltip。
/// 阶段未变则完全跳过，避免 SNI D-Bus 抖动（健康轮询会反复触发本函数）。
pub fn update(app: &AppHandle, status: &ServerStatus) {
    let idx = phase_idx(status.phase.as_str());
    let addr_cell = LAST_ADDR.get_or_init(|| std::sync::Mutex::new(String::new()));
    let addr_changed = {
        let mut g = addr_cell.lock().unwrap_or_else(|e| e.into_inner());
        if *g != status.address {
            *g = status.address.clone();
            true
        } else {
            false
        }
    };
    let eng_cell = LAST_ENGINE.get_or_init(|| std::sync::Mutex::new(String::new()));
    let eng_changed = {
        let mut g = eng_cell.lock().unwrap_or_else(|e| e.into_inner());
        if *g != status.engine_mode {
            *g = status.engine_mode.clone();
            true
        } else {
            false
        }
    };
    let phase_changed = LAST_PHASE.load(Ordering::Relaxed) != idx;
    if !phase_changed && !addr_changed && !eng_changed {
        return;
    }
    let Some(tray) = app.tray_by_id(TRAY_ID) else {
        return;
    };
    if phase_changed {
        if let Some(img) = icon_image(status.phase.as_str()) {
            let _ = tray.set_icon(Some(img));
        }
    }
    let _ = tray.set_tooltip(Some(status_text(status)));
    // 重建整个菜单：状态行文案、引擎名与启停启用矩阵随阶段变化
    if let Ok(menu) = build_menu(app, status) {
        let _ = tray.set_menu(Some(menu));
    }
    LAST_PHASE.store(idx, Ordering::Relaxed);
}

fn build_menu(
    manager: &impl Manager<tauri::Wry>,
    status: &ServerStatus,
) -> tauri::Result<Menu<tauri::Wry>> {
    let text = status_text(status);
    let eng = engine_label(status.engine_mode.as_str());
    let flags = menu_flags(status.phase.as_str());
    MenuBuilder::new(manager)
        .item(&MenuItem::with_id(manager, "tray-status", text, false, None::<&str>)?)
        .item(&PredefinedMenuItem::separator(manager)?)
        .item(&MenuItem::with_id(manager, "tray-start", format!("启动 {eng}"), flags.start, None::<&str>)?)
        .item(&MenuItem::with_id(manager, "tray-stop", format!("停止 {eng}"), flags.stop, None::<&str>)?)
        .item(&MenuItem::with_id(manager, "tray-restart", format!("重启 {eng}"), flags.restart, None::<&str>)?)
        .item(&PredefinedMenuItem::separator(manager)?)
        .item(&MenuItem::with_id(manager, "tray-open-main", "打开主窗口", true, None::<&str>)?)
        .item(&MenuItem::with_id(manager, "tray-open-dash", "打开 Web UI", flags.web_ui, None::<&str>)?)
        .item(&PredefinedMenuItem::separator(manager)?)
        .item(&MenuItem::with_id(manager, "tray-quit-stop", "退出并停止服务", true, None::<&str>)?)
        .item(&MenuItem::with_id(manager, "tray-quit-keep", "退出（保留服务后台运行）", true, None::<&str>)?)
        .build()
}

fn on_menu_event(app: &AppHandle, event: MenuEvent) {
    let id = event.id().0.as_str();
    match id {
        "tray-start" => {
            let mgr = app.state::<crate::AppInner>().mgr.clone();
            let a2 = app.clone();
            tauri::async_runtime::spawn(async move {
                // 失败路径已由 mgr.start 内部写日志 + 置 Failed；
                // 个别提前返回的错误（如检测到已有进程）只提示不炸状态
                if let Err(e) = mgr.start(a2.clone()).await {
                    if a2.state::<crate::AppInner>().mgr.status().phase != "failed" {
                        let _ = a2.emit(
                            "log-line",
                            serde_json::json!({
                                "t": crate::server::now_ms(),
                                "level": "warn",
                                "text": format!("启动失败: {e}")
                            }),
                        );
                    }
                }
            });
        }
        "tray-stop" => {
            let mgr = app.state::<crate::AppInner>().mgr.clone();
            let a2 = app.clone();
            tauri::async_runtime::spawn(async move {
                let _ = mgr.stop(a2).await;
            });
        }
        "tray-restart" => {
            let mgr: Arc<ServerManager> = app.state::<crate::AppInner>().mgr.clone();
            let a2 = app.clone();
            tauri::async_runtime::spawn(async move {
                let m2 = Arc::clone(&mgr);
                let _ = mgr.stop(a2.clone()).await;
                let _ = m2.start(a2).await;
            });
        }
        "tray-open-main" => {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.show();
                let _ = w.unminimize();
                let _ = w.set_focus();
            }
        }
        "tray-open-dash" => {
            let state = app.state::<crate::AppInner>();
            if let Err(e) = crate::dashboard_open(app.clone(), state) {
                let _ = app.emit(
                    "log-line",
                    serde_json::json!({
                        "t": crate::server::now_ms(),
                        "level": "warn",
                        "text": format!("打开 dashboard 失败: {e}")
                    }),
                );
            }
        }
        "tray-quit-stop" => {
            set_quitting();
            let mgr = app.state::<crate::AppInner>().mgr.clone();
            let a2 = app.clone();
            tauri::async_runtime::spawn(async move {
                // 走完整停止管线（SIGTERM → 30s drain → SIGKILL）再退出
                let _ = mgr.stop(a2.clone()).await;
                a2.exit(0);
            });
        }
        "tray-quit-keep" => {
            // 客户端退出，已拉起的服务留在后台
            set_quitting();
            app.exit(0);
        }
        _ => {}
    }
}

/// setup 阶段调用一次：建菜单 + 托盘图标。
pub fn init(app: &tauri::App) -> tauri::Result<()> {
    let status = app.state::<crate::AppInner>().mgr.status();
    let menu = build_menu(app, &status)?;
    // 图标为编译期内嵌的脚本生成产物，解码失败只会发生在产物被手工篡改时
    let icon = icon_image(status.phase.as_str())
        .expect("embedded tray icon failed to decode");
    let _tray = TrayIconBuilder::with_id(TRAY_ID)
        .icon(icon)
        .title("radctl")
        .tooltip(status_text(&status))
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_tray_icon_event(|tray, event| {
            if let tauri::tray::TrayIconEvent::Click {
                button: tauri::tray::MouseButton::Left,
                button_state: tauri::tray::MouseButtonState::Up,
                ..
            } = event
            {
                let app = tray.app_handle();
                if let Some(w) = app.get_webview_window("main") {
                    let _ = w.show();
                    let _ = w.unminimize();
                    let _ = w.set_focus();
                }
            }
        })
        .on_menu_event(on_menu_event)
        .build(app)?;
    LAST_PHASE.store(phase_idx(status.phase.as_str()), Ordering::Relaxed);
    let _ = LAST_ADDR.set(std::sync::Mutex::new(status.address.clone()));
    let _ = LAST_ENGINE.set(std::sync::Mutex::new(status.engine_mode.clone()));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn st(phase: &str) -> ServerStatus {
        ServerStatus {
            phase: phase.into(),
            pid: None,
            config_path: "cfg".into(),
            binary: "bin".into(),
            error: None,
            started_at: None,
            address: "127.0.0.1:8000".into(),
            engine_mode: "standard".into(),
        }
    }

    #[test]
    fn icon_mapping() {
        assert_eq!(icon_file("running"), "running.png");
        assert_eq!(icon_file("starting"), "active.png");
        assert_eq!(icon_file("loading"), "active.png");
        assert_eq!(icon_file("stopping"), "offline.png");
        assert_eq!(icon_file("offline"), "offline.png");
        assert_eq!(icon_file("failed"), "failed.png");
    }

    #[test]
    fn menu_flags_matrix() {
        let off = menu_flags("offline");
        assert!(off.start && !off.stop && !off.restart && !off.web_ui);
        let fail = menu_flags("failed");
        assert!(fail.start && !fail.stop && !fail.restart && !fail.web_ui);
        for p in ["starting", "loading"] {
            let f = menu_flags(p);
            assert!(!f.start && f.stop && f.restart && !f.web_ui, "phase {p}");
        }
        let run = menu_flags("running");
        assert!(!run.start && run.stop && run.restart && run.web_ui);
        let stop = menu_flags("stopping");
        assert!(!stop.start && !stop.stop && !stop.restart && !stop.web_ui);
    }

    #[test]
    fn status_text_shows_address_when_running() {
        assert!(status_text(&st("running")).contains("127.0.0.1:8000"));
        assert_eq!(status_text(&st("offline")), "radiance: 离线");
        assert_eq!(status_text(&st("failed")), "radiance: 失败");
        let mut ll = st("running");
        ll.engine_mode = "llama".into();
        assert_eq!(engine_label("llama"), "llama-server");
        assert_eq!(status_text(&ll), "llama-server: 运行中 (127.0.0.1:8000)");
    }

    #[test]
    fn phase_idx_values() {
        let pairs = [
            ("offline", 0u8),
            ("starting", 1),
            ("loading", 2),
            ("running", 3),
            ("stopping", 4),
            ("failed", 5),
        ];
        for (s, i) in pairs {
            assert_eq!(phase_idx(s), i, "phase {s}");
        }
    }

    #[test]
    fn all_embedded_tray_icons_decode() {
        for phase in ["offline", "starting", "loading", "running", "stopping", "failed"] {
            let img = icon_image(phase).unwrap_or_else(|| panic!("icon {phase} failed to decode"));
            assert_eq!(img.width(), 32);
            assert_eq!(img.height(), 32);
            assert_eq!(img.rgba().len(), 32 * 32 * 4);
        }
    }
}
