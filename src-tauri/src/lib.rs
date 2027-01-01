//! radctl — 全系列 AMD GPU 双引擎本地推理桌面控制台（radiance / llama-server）。

use crate::config::{BackupInfo, CheckResult, ConfigLoad};
use crate::server::ServerManager;
use crate::state::{HealthPayload, ServerStatus};
use std::path::Path;
use std::sync::Arc;
use tauri::{Manager, Url as TUrl, WebviewUrl, WebviewWindowBuilder};

mod catalog;
mod config;
mod models;
mod ops;
mod planner;
mod poller;
mod server;
mod state;
mod tray;
mod updater;

struct AppInner {
    mgr: Arc<ServerManager>,
    dl: Arc<catalog::DownloadManager>,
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
async fn config_check_text(
    state: tauri::State<'_, AppInner>,
    yaml: String,
) -> Result<CheckResult, String> {
    Ok(
        config::check_text(
            state.mgr.binary_path(),
            Path::new(state.mgr.config_path()),
            &yaml,
        )
        .await,
    )
}

#[tauri::command]
async fn config_save(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppInner>,
    yaml: String,
) -> Result<ConfigLoad, String> {
    let loaded = config::save(
        state.mgr.binary_path(),
        Path::new(state.mgr.config_path()),
        &yaml,
    )
    .await?;
    state.mgr.reload_address(&app);
    Ok(loaded)
}

#[tauri::command]
fn config_backups(state: tauri::State<'_, AppInner>) -> Vec<BackupInfo> {
    config::backups(Path::new(state.mgr.config_path()))
}

#[tauri::command]
async fn config_restore(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppInner>,
    path: String,
) -> Result<ConfigLoad, String> {
    let loaded = config::restore(
        state.mgr.binary_path(),
        Path::new(state.mgr.config_path()),
        &path,
    )
    .await?;
    state.mgr.reload_address(&app);
    Ok(loaded)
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
        return Err("推理服务当前不在线，先启动服务再打开 Dashboard".into());
    }
    let turl = TUrl::parse(&url).map_err(|e| e.to_string())?;
    WebviewWindowBuilder::new(&app, "dashboard", WebviewUrl::External(turl))
        .title("radctl dashboard")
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

// ---------- 设置、模型库、GPU 与硬件自适应规划 ----------

#[tauri::command]
fn settings_load() -> models::RadctlSettings {
    models::load_settings()
}

#[tauri::command]
fn settings_save(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppInner>,
    settings: models::RadctlSettings,
) -> Result<(), String> {
    models::save_settings(&settings)?;
    state.mgr.reload_address(&app);
    Ok(())
}

#[tauri::command]
async fn engine_switch_mode(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppInner>,
    mode: String,
    restart: bool,
) -> Result<ServerStatus, String> {
    let norm = match mode.as_str() {
        "llama" => "llama",
        _ => "standard",
    };
    let mut settings = models::load_settings();
    settings.engine_mode = norm.to_string();
    models::save_settings(&settings)?;

    if restart {
        let _ = state.mgr.stop(app.clone()).await;
        state.mgr.reload_address(&app);
        state.mgr.start(app).await
    } else {
        state.mgr.reload_address(&app);
        Ok(state.mgr.status())
    }
}

#[tauri::command]
async fn models_scan(dirs: Option<Vec<String>>) -> Result<Vec<models::RadModelInfo>, String> {
    let list = dirs.unwrap_or_else(|| models::load_settings().scan_dirs);
    tauri::async_runtime::spawn_blocking(move || models::scan_models(&list))
        .await
        .map_err(|e| format!("扫描模型失败: {e}"))
}

#[tauri::command]
async fn model_inspect(path: String) -> Result<models::RadModelInfo, String> {
    tauri::async_runtime::spawn_blocking(move || models::inspect_rad(Path::new(&path)))
        .await
        .map_err(|e| format!("读取模型信息失败: {e}"))
}

#[tauri::command]
async fn model_pick_file(initial_dir: Option<String>) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || models::pick_rad_file(initial_dir.as_deref()))
        .await
        .map_err(|e| format!("选择文件失败: {e}"))?
}

#[tauri::command]
async fn model_pick_dir(initial_dir: Option<String>) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || models::pick_directory(initial_dir.as_deref()))
        .await
        .map_err(|e| format!("选择目录失败: {e}"))?
}

#[tauri::command]
fn gpu_list() -> Vec<models::GpuInfo> {
    models::detect_gpus()
}

#[tauri::command]
fn gpu_plan_model(input: planner::PlanInput) -> planner::FitPlan {
    let gpus = models::detect_gpus();
    let settings = models::load_settings();
    let snap = ops::system_snapshot();
    planner::plan_model_fit(
        &input,
        &gpus,
        &settings.gpu_env.selected_gpus,
        snap.mem_total,
        snap.mem_available,
    )
}

#[tauri::command]
fn gpu_plan_batch(inputs: Vec<planner::PlanInput>) -> Vec<planner::FitPlan> {
    // 一次探测 GPU / 设置 / 内存快照，批量算多模型，避免 N+1 次重复探测。
    let gpus = models::detect_gpus();
    let settings = models::load_settings();
    let snap = ops::system_snapshot();
    inputs
        .iter()
        .map(|input| {
            planner::plan_model_fit(
                input,
                &gpus,
                &settings.gpu_env.selected_gpus,
                snap.mem_total,
                snap.mem_available,
            )
        })
        .collect()
}

#[tauri::command]
fn llama_auto_detect() -> String {
    models::discover_llama_bin()
}

// ---------- Hugging Face 搜索与断点续传下载 ----------

#[tauri::command]
fn disk_free_space(dir: String) -> Option<u64> {
    catalog::free_disk_bytes(Path::new(&dir))
}

#[tauri::command]
async fn hf_search_models(
    query: String,
    format_filter: String,
    limit: Option<usize>,
) -> Result<Vec<catalog::HfRepoSummary>, String> {
    catalog::hf_search_models(&query, &format_filter, limit.unwrap_or(20)).await
}

#[tauri::command]
async fn hf_list_files(repo_id: String) -> Result<Vec<catalog::HfFileInfo>, String> {
    catalog::hf_list_repo_files(&repo_id).await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
fn download_start(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppInner>,
    repo_id: String,
    file_name: String,
    url: String,
    dest_dir: String,
    expected_size: u64,
    sha256_expected: Option<String>,
) -> Result<catalog::DownloadTask, String> {
    state.dl.start(
        app,
        repo_id,
        file_name,
        url,
        dest_dir,
        expected_size,
        sha256_expected,
    )
}

#[tauri::command]
fn download_list(state: tauri::State<'_, AppInner>) -> Vec<catalog::DownloadTask> {
    state.dl.list()
}

#[tauri::command]
fn download_cancel(state: tauri::State<'_, AppInner>, id: String) -> bool {
    state.dl.cancel(&id)
}

#[tauri::command]
fn download_remove(state: tauri::State<'_, AppInner>, id: String) {
    state.dl.remove(&id);
}

// ---------- 诊断、调优、测速与客户端接入 ----------

#[tauri::command]
fn system_snapshot() -> ops::SystemSnapshot {
    ops::system_snapshot()
}

#[tauri::command]
fn memory_inspect() -> ops::MemoryReport {
    ops::inspect_memory()
}

#[tauri::command]
async fn process_stop_graceful(pid: u32) -> Result<String, String> {
    ops::terminate_user_process(pid).await
}

#[tauri::command]
async fn memory_drop_caches() -> Result<String, String> {
    ops::drop_page_caches().await
}

#[tauri::command]
async fn memory_flush_swap() -> Result<String, String> {
    ops::flush_swap_safe().await
}

#[tauri::command]
fn env_check(state: tauri::State<'_, AppInner>) -> Vec<ops::EnvCheckItem> {
    ops::check_environment(state.mgr.binary_path())
}

#[tauri::command]
async fn runtime_diagnostics(
    state: tauri::State<'_, AppInner>,
) -> Result<ops::RuntimeDiagnostics, String> {
    Ok(ops::fetch_runtime_diagnostics(&state.mgr).await)
}

#[tauri::command]
async fn live_metrics(state: tauri::State<'_, AppInner>) -> Result<ops::LiveMetrics, String> {
    Ok(ops::fetch_live_metrics(&state.mgr).await)
}

#[tauri::command]
fn logs_snapshot(state: tauri::State<'_, AppInner>) -> Vec<server::LogEntry> {
    state.mgr.logs_snapshot()
}

#[tauri::command]
fn logs_clear(state: tauri::State<'_, AppInner>) {
    state.mgr.logs_clear();
}

#[tauri::command]
fn tune_status() -> ops::TuneStatus {
    ops::tune_status()
}

#[tauri::command]
async fn tune_run(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppInner>,
    model_path: String,
    max_ctx: u64,
    max_tok: u64,
    kv_dtype: String,
) -> Result<ops::TuneStatus, String> {
    ops::run_rad_tune(app, state.mgr.clone(), model_path, max_ctx, max_tok, kv_dtype).await
}

#[tauri::command]
async fn bench_run(
    state: tauri::State<'_, AppInner>,
    model_id: String,
    prompt: String,
    max_tokens: u64,
    temperature: f64,
) -> Result<ops::BenchResult, String> {
    let settings = models::load_settings();
    let summary = if settings.engine_mode == "llama" {
        let l = &settings.llama;
        format!(
            "llama-server backend={} ctx={} ngl={} model={}",
            l.backend, l.ctx_size, l.n_gpu_layers, l.model_path
        )
    } else {
        format!("standard config={} engine_mode={}", state.mgr.config_path(), settings.engine_mode)
    };
    ops::run_quick_bench(&state.mgr, model_id, prompt, max_tokens, temperature, summary).await
}

#[tauri::command]
fn opencode_sync(
    state: tauri::State<'_, AppInner>,
    model_id: String,
    display_name: String,
    context_limit: u64,
    output_limit: u64,
    has_image: bool,
    reasoning_efforts: Vec<String>,
) -> Result<String, String> {
    ops::sync_opencode_config(
        &state.mgr,
        &model_id,
        &display_name,
        context_limit,
        output_limit,
        has_image,
        reasoning_efforts,
    )
}

// ---------- 在线更新 & 引擎状态 ----------

#[tauri::command]
fn app_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

#[tauri::command]
async fn app_check_update() -> updater::UpdateCheckResult {
    updater::check_update().await
}

#[tauri::command]
async fn app_apply_update(
    app: tauri::AppHandle,
    asset_url: String,
    sha256_url: Option<String>,
) -> Result<String, String> {
    updater::download_and_apply_update(app, asset_url, sha256_url).await
}

#[tauri::command]
fn engine_statuses() -> Vec<updater::EngineStatus> {
    updater::check_engine_statuses()
}

#[tauri::command]
fn open_external_url(url: String) -> Result<(), String> {
    updater::open_external_url(&url)
}

#[tauri::command]
fn onboarding_check() -> updater::OnboardingCheck {
    updater::check_onboarding()
}

#[tauri::command]
fn onboarding_complete() -> Result<(), String> {
    let mut s = models::load_settings();
    s.onboarding_done = true;
    models::save_settings(&s)
}

pub fn run() {
    let mgr = ServerManager::new(
        config::radiance_bin(),
        config::config_path().display().to_string(),
    );
    let dl = Arc::new(catalog::DownloadManager::default());

    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.show();
                let _ = w.unminimize();
                let _ = w.set_focus();
            }
        }))
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" && !tray::is_quitting() {
                    let _ = window.hide();
                    api.prevent_close();
                }
            }
        })
        .manage(AppInner {
            mgr: mgr.clone(),
            dl,
        })
        .invoke_handler(tauri::generate_handler![
            server_start,
            server_stop,
            server_restart,
            server_status,
            health_last,
            config_load,
            config_check_text,
            config_save,
            config_backups,
            config_restore,
            dashboard_open,
            dashboard_close,
            dashboard_opened,
            settings_load,
            settings_save,
            engine_switch_mode,
            models_scan,
            model_inspect,
            model_pick_file,
            model_pick_dir,
            gpu_list,
            gpu_plan_model,
            gpu_plan_batch,
            llama_auto_detect,
            disk_free_space,
            hf_search_models,
            hf_list_files,
            download_start,
            download_list,
            download_cancel,
            download_remove,
            system_snapshot,
            memory_inspect,
            process_stop_graceful,
            memory_drop_caches,
            memory_flush_swap,
            env_check,
            runtime_diagnostics,
            live_metrics,
            logs_snapshot,
            logs_clear,
            tune_status,
            tune_run,
            bench_run,
            opencode_sync,
            app_version,
            app_check_update,
            app_apply_update,
            engine_statuses,
            open_external_url,
            onboarding_check,
            onboarding_complete
        ])
        .setup(move |app| {
            if let Some(w) = app.get_webview_window("main") {
                if let Some(icon) = app.default_window_icon() {
                    let _ = w.set_icon(icon.clone());
                }
            }
            let handle = app.handle().clone();
            poller::start(handle, mgr);
            tray::init(app)?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running radctl");
}
