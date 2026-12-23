//! radctl — radiance 本地推理服务器桌面控制台。

use crate::config::{BackupInfo, CheckResult, ConfigLoad};
use crate::server::ServerManager;
use crate::state::{HealthPayload, ServerStatus};
use std::path::Path;
use std::sync::Arc;
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder, Url as TUrl};

mod config;
mod poller;
mod server;
mod state;
mod tray;

struct AppInner {
    mgr: Arc<ServerManager>,
}

// ---------- 服务控制 ----------

#[tauri::command]
async fn server_start(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppInner>,
) -> Result<ServerStatus, String> {
    state.mgr.start(app).await
}

#[tauri::command]
async fn server_stop(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppInner>,
) -> Result<ServerStatus, String> {
    state.mgr.stop(app).await
}

#[tauri::command]
async fn server_restart(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppInner>,
) -> Result<ServerStatus, String> {
    state.mgr.stop(app.clone()).await?;
    state.mgr.start(app).await
}

#[tauri::command]
fn server_status(state: tauri::State<'_, AppInner>) -> ServerStatus {
    state.mgr.status()
}

#[tauri::command]
fn health_last(state: tauri::State<'_, AppInner>) -> Option<HealthPayload> {
    state.mgr.last_health()
}

// ---------- 配置 ----------

#[tauri::command]
fn config_load(state: tauri::State<'_, AppInner>) -> Result<ConfigLoad, String> {
    config::load(Path::new(state.mgr.config_path()))
}

#[tauri::command]
async fn config_check(state: tauri::State<'_, AppInner>) -> Result<CheckResult, String> {
    Ok(
        config::check(
            &state.mgr.binary_path(),
            Path::new(state.mgr.config_path()),
        )
        .await,
    )
}

#[tauri::command]
async fn config_save(
    state: tauri::State<'_, AppInner>,
    yaml: String,
) -> Result<ConfigLoad, String> {
    config::save(
        &state.mgr.binary_path(),
        Path::new(state.mgr.config_path()),
        &yaml,
    )
    .await
}

#[tauri::command]
fn config_backups(state: tauri::State<'_, AppInner>) -> Vec<BackupInfo> {
    config::backups(Path::new(state.mgr.config_path()))
}

#[tauri::command]
async fn config_restore(
    state: tauri::State<'_, AppInner>,
    path: String,
) -> Result<ConfigLoad, String> {
    config::restore(
        &state.mgr.binary_path(),
        Path::new(state.mgr.config_path()),
        &path,
    )
    .await
}

// ---------- Dashboard 嵌入窗口 ----------

#[tauri::command]
fn dashboard_open(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppInner>,
) -> Result<String, String> {
    if app.get_webview_window("dashboard").is_some() {
        if let Some(w) = app.get_webview_window("dashboard") {
            let _ = w.set_focus();
        }
        return Ok(state.mgr.dashboard_url());
    }
    let url = state.mgr.dashboard_url();
    let health = state.mgr.last_health();
    if health.as_ref().is_none_or(|h| !h.online) {
        return Err("radiance 当前不在线，先启动服务再打开 Dashboard".into());
    }
    let turl = TUrl::parse(&url).map_err(|e| e.to_string())?;
    WebviewWindowBuilder::new(&app, "dashboard", WebviewUrl::External(turl))
        .title("radiance dashboard")
        .inner_size(1280.0, 860.0)
        .min_inner_size(800.0, 600.0)
        .build()
        .map_err(|e| e.to_string())?;
    Ok(url)
}

#[tauri::command]
fn dashboard_close(app: tauri::AppHandle) -> Result<(), String> {
    if let Some(w) = app.get_webview_window("dashboard") {
        let _ = w.close();
    }
    Ok(())
}

#[tauri::command]
fn dashboard_opened(app: tauri::AppHandle) -> bool {
    app.get_webview_window("dashboard").is_some()
}

pub fn run() {
    let mgr = ServerManager::new(
        config::radiance_bin(),
        config::config_path().display().to_string(),
    );

    tauri::Builder::default()
        // 已常驻时再次启动 → 聚焦已有主窗口，不起第二实例
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.show();
                let _ = w.unminimize();
                let _ = w.set_focus();
            }
        }))
        // 关主窗口 = 隐藏到托盘，radiance 服务继续跑；「退出并停止服务」置位后放行
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" && !tray::is_quitting() {
                    let _ = window.hide();
                    api.prevent_close();
                }
            }
        })
        .manage(AppInner { mgr: mgr.clone() })
        .invoke_handler(tauri::generate_handler![
            server_start,
            server_stop,
            server_restart,
            server_status,
            health_last,
            config_load,
            config_check,
            config_save,
            config_backups,
            config_restore,
            dashboard_open,
            dashboard_close,
            dashboard_opened
        ])
        .setup(move |app| {
            let handle = app.handle().clone();
            poller::start(handle, mgr);
            tray::init(app)?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running radctl");
}
