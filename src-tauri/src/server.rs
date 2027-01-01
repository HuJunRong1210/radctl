//! 双引擎进程生命周期管理（standard radiance / llama-server）：
//! 互斥检测、多卡与 AMD 架构环境变量注入、start / stop / 日志进度解析 / 健康观察。

use crate::models::{load_settings, GpuRuntimeSettings, LlamaSettings};
use crate::state::{HealthPayload, Phase, ServerStatus};
use serde::Serialize;
use std::collections::VecDeque;
use std::path::Path;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command as TCommand;

pub struct ServerManager {
    inner: Mutex<Inner>,
    bin: String,
    config: String,
}

/// /metrics 上一轮采样（unix 秒 + 累计计数器），用于差分算出 tok/s 速率。
#[derive(Clone, Copy, Debug)]
pub struct MetricsSample {
    pub at: f64,
    pub prompt: f64,
    pub generation: f64,
}

const MAX_LOG_LINES: usize = 5000;

#[derive(Serialize, Clone, Debug)]
pub struct LogEntry {
    pub t: i64,
    pub level: String,
    pub text: String,
}

struct Inner {
    phase: Phase,
    pid: Option<u32>,
    child: Option<tokio::process::Child>,
    error: Option<String>,
    started_at: Option<f64>,
    last_health: Option<HealthPayload>,
    metrics_prev: Option<MetricsSample>,
    log_buf: VecDeque<LogEntry>,
    host: String,
    port: u16,
    engine_mode: String,
}

fn normalize_engine_mode(mode: &str) -> &'static str {
    match mode {
        "llama" => "llama",
        _ => "standard",
    }
}

fn resolve_addr(config: &str) -> (String, String, u16) {
    let settings = load_settings();
    match normalize_engine_mode(&settings.engine_mode) {
        "llama" => ("llama".into(), settings.llama.host, settings.llama.port),
        _ => {
            let (host, port) = read_addr_from_yaml(config);
            ("standard".into(), host, port)
        }
    }
}

/// 简易空格/引号分词，供 llama-server extra_args 使用。
fn split_shell_args(raw: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut quote: Option<char> = None;
    let mut escaped = false;
    for ch in raw.chars() {
        if escaped {
            cur.push(ch);
            escaped = false;
            continue;
        }
        if ch == '\\' && quote != Some('\'') {
            escaped = true;
            continue;
        }
        if let Some(q) = quote {
            if ch == q {
                quote = None;
            } else {
                cur.push(ch);
            }
            continue;
        }
        if ch == '"' || ch == '\'' {
            quote = Some(ch);
        } else if ch.is_whitespace() {
            if !cur.is_empty() {
                out.push(std::mem::take(&mut cur));
            }
        } else {
            cur.push(ch);
        }
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

/// 检查字符串中是否存在未闭合的引号（与 split_shell_args 使用相同的引号状态机）。
fn has_unclosed_quote(raw: &str) -> bool {
    let mut quote: Option<char> = None;
    let mut escaped = false;
    for ch in raw.chars() {
        if escaped {
            escaped = false;
            continue;
        }
        if ch == '\\' && quote != Some('\'') {
            escaped = true;
            continue;
        }
        if let Some(q) = quote {
            if ch == q {
                quote = None;
            }
        } else if ch == '"' || ch == '\'' {
            quote = Some(ch);
        }
    }
    quote.is_some()
}

/// 启动前参数预检：非法枚举、tensor_split 之和、ubatch>batch、重复关键标志等
/// 在 spawn 前即报错，避免只靠日志事后发现。
fn validate_llama_settings(ll: &LlamaSettings) -> Result<(), String> {
    if !matches!(ll.backend.as_str(), "auto" | "vulkan" | "rocm" | "cpu") {
        return Err(format!("llama 后端必须是 auto/vulkan/rocm/cpu，当前为 {}", ll.backend));
    }
    if !ll.split_mode.trim().is_empty()
        && !matches!(ll.split_mode.trim(), "none" | "row" | "layer" | "tensor")
    {
        return Err(format!("split_mode 必须是 none/row/layer/tensor，当前为 {}", ll.split_mode));
    }
    if !ll.tensor_split.trim().is_empty() {
        let parts: Vec<&str> = ll.tensor_split.split(',').collect();
        let mut sum = 0u32;
        for part in &parts {
            let v: u32 = part
                .trim()
                .parse()
                .map_err(|_| format!("tensor_split 段不是整数: {}", ll.tensor_split))?;
            if v > 100 {
                return Err(format!("tensor_split 每段须在 0..=100，当前为 {}", ll.tensor_split));
            }
            sum += v;
        }
        if sum != 100 {
            return Err(format!("tensor_split 各段之和须为 100，当前为 {sum}"));
        }
    }
    for (field, v) in [("cache_type_k", &ll.cache_type_k), ("cache_type_v", &ll.cache_type_v)] {
        if !v.trim().is_empty()
            && !matches!(v.trim(), "f32" | "f16" | "q8_0" | "q4_0" | "i8" | "i4")
        {
            return Err(format!("{field} 必须是 f32/f16/q8_0/q4_0/i8/i4，当前为 {v}"));
        }
    }
    if !(1..=65535).contains(&ll.port) {
        return Err(format!("端口须在 1..=65535，当前为 {}", ll.port));
    }
    if ll.host.trim().is_empty() || (ll.host.contains(':') && !ll.host.trim_start().starts_with('[')) {
        return Err(format!("host 须为 IP 或域名且不含端口，当前为 {:?}", ll.host));
    }
    if ll.n_gpu_layers < -1 {
        return Err(format!("n_gpu_layers 须不小于 -1，当前为 {}", ll.n_gpu_layers));
    }
    if ll.ubatch_size.max(32) > ll.batch_size.max(64) {
        return Err(format!(
            "ubatch_size({}) 不应大于 batch_size({})",
            ll.ubatch_size, ll.batch_size
        ));
    }
    if !ll.mmproj_path.trim().is_empty() && !Path::new(ll.mmproj_path.trim()).exists() {
        return Err(format!("视觉投影器文件不存在: {}", ll.mmproj_path));
    }
    if !ll.extra_args.trim().is_empty() {
        if has_unclosed_quote(&ll.extra_args) {
            return Err("extra_args 中存在未闭合的引号".into());
        }
        const DUP_FLAGS: [&str; 12] = [
            "-m", "--model", "-c", "--ctx-size", "--port", "-b", "-ub", "-ngl", "--split-mode",
            "--tensor-split", "-ctk", "-ctv",
        ];
        for tok in split_shell_args(&ll.extra_args) {
            // 含等号形式（如 --port=9000）同样视为重复关键标志。
            let head = tok.split('=').next().unwrap_or("");
            if DUP_FLAGS.contains(&head) {
                return Err(format!("extra_args 中重复设置了关键标志 {tok}，请只在上方字段配置"));
            }
        }
    }
    Ok(())
}

pub fn build_llama_args(ll: &LlamaSettings) -> Result<Vec<String>, String> {
    validate_llama_settings(ll)?;
    let model_path = ll.model_path.trim();
    if model_path.is_empty() {
        return Err("llama-server 模式未选择模型，请在「服务」或「模型库」中选择 .gguf 模型".into());
    }
    if !Path::new(model_path).exists() {
        return Err(format!("GGUF 模型文件不存在: {model_path}"));
    }

    let mut args = vec![
        "-m".into(),
        model_path.to_string(),
        "--host".into(),
        ll.host.trim().to_string(),
        "--port".into(),
        ll.port.to_string(),
        "-c".into(),
        ll.ctx_size.max(512).to_string(),
        "-np".into(),
        ll.parallel.max(1).to_string(),
        "-b".into(),
        ll.batch_size.max(64).to_string(),
        "-ub".into(),
        ll.ubatch_size.max(32).to_string(),
    ];

    if !ll.model_name.trim().is_empty() {
        args.extend(["--alias".into(), ll.model_name.trim().to_string()]);
    }

    let eff_ngl = if ll.backend == "cpu" {
        0
    } else {
        ll.n_gpu_layers
    };
    args.extend(["-ngl".into(), eff_ngl.to_string()]);

    if !ll.split_mode.trim().is_empty() {
        args.extend(["--split-mode".into(), ll.split_mode.trim().to_string()]);
    }
    if !ll.tensor_split.trim().is_empty() {
        args.extend(["--tensor-split".into(), ll.tensor_split.trim().to_string()]);
    }
    if !ll.cache_type_k.trim().is_empty() {
        args.extend(["-ctk".into(), ll.cache_type_k.trim().to_string()]);
    }
    if !ll.cache_type_v.trim().is_empty() {
        args.extend(["-ctv".into(), ll.cache_type_v.trim().to_string()]);
    }
    args.extend([
        "-fa".into(),
        if ll.flash_attn && ll.backend != "cpu" {
            "on".into()
        } else {
            "off".into()
        },
    ]);
    if ll.threads > 0 {
        args.extend(["-t".into(), ll.threads.to_string()]);
    }
    if ll.jinja {
        args.push("--jinja".into());
    }
    if !ll.mmproj_path.trim().is_empty() && Path::new(ll.mmproj_path.trim()).exists() {
        args.extend(["--mmproj".into(), ll.mmproj_path.trim().to_string()]);
    }
    if !ll.extra_args.trim().is_empty() {
        args.extend(split_shell_args(&ll.extra_args));
    }
    Ok(args)
}

/// 统一向子进程注入 AMD GPU / ROCm / Vulkan 环境变量。
fn apply_gpu_env(
    cmd: &mut TCommand,
    gpu_env: &GpuRuntimeSettings,
    rocm_fallback: &str,
    backend: &str,
) {
    let rocm_path = if !gpu_env.rocm_path.trim().is_empty() {
        gpu_env.rocm_path.trim().to_string()
    } else if !rocm_fallback.trim().is_empty() {
        rocm_fallback.trim().to_string()
    } else {
        "/opt/rocm".to_string()
    };

    if backend != "vulkan" && backend != "cpu" && Path::new(&rocm_path).is_dir() {
        let ld = match std::env::var("LD_LIBRARY_PATH") {
            Ok(existing) if !existing.is_empty() => {
                format!("{rocm_path}/lib:{rocm_path}/llvm/lib:{existing}")
            }
            _ => format!("{rocm_path}/lib:{rocm_path}/llvm/lib"),
        };
        cmd.env("ROCM_PATH", &rocm_path)
            .env("HIP_PATH", &rocm_path)
            .env("LD_LIBRARY_PATH", ld);
    }

    let hip_vis = if !gpu_env.hip_visible_devices.trim().is_empty() {
        Some(gpu_env.hip_visible_devices.trim().to_string())
    } else if !gpu_env.selected_gpus.is_empty() {
        Some(
            gpu_env
                .selected_gpus
                .iter()
                .map(|i| i.to_string())
                .collect::<Vec<_>>()
                .join(","),
        )
    } else {
        None
    };

    if let Some(vis) = &hip_vis {
        if backend == "vulkan" {
            cmd.env("GGML_VK_VISIBLE_DEVICES", vis);
        } else if backend != "cpu" {
            cmd.env("HIP_VISIBLE_DEVICES", vis);
            cmd.env("ROCR_VISIBLE_DEVICES", vis);
        }
    }

    if backend == "cpu" {
        cmd.env("HIP_VISIBLE_DEVICES", "");
        cmd.env("GGML_VK_VISIBLE_DEVICES", "");
    }

    if !gpu_env.hsa_override_gfx_version.trim().is_empty() && backend != "vulkan" && backend != "cpu" {
        cmd.env(
            "HSA_OVERRIDE_GFX_VERSION",
            gpu_env.hsa_override_gfx_version.trim(),
        );
    }

    if !gpu_env.vk_icd_filenames.trim().is_empty() {
        cmd.env("VK_ICD_FILENAMES", gpu_env.vk_icd_filenames.trim());
    }
}

/// 读取 `<radiance_home>/architectures/*.so` 的架构前缀（如 `qwen35_w8a8.so` -> `qwen35`）。
pub fn list_arch_prefixes(radiance_home: &str) -> Vec<String> {
    let dir = Path::new(radiance_home).join("architectures");
    let Ok(rd) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in rd.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("so") {
            continue;
        }
        let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
            continue;
        };
        let prefix = stem.split('_').next().unwrap_or(stem).to_lowercase();
        if !prefix.is_empty() && !out.contains(&prefix) {
            out.push(prefix);
        }
    }
    out.sort();
    out
}

fn read_addr_from_yaml(config: &str) -> (String, u16) {
    std::fs::read_to_string(config)
        .ok()
        .and_then(|t| serde_yaml::from_str::<serde_yaml::Value>(&t).ok())
        .map(|v| {
            let server = v.get("server");
            // host 含未加括号的冒号（即误把端口写进了 host）时回退默认，避免生成非法 URL。
            let host = server
                .and_then(|s| s.get("host"))
                .and_then(|h| h.as_str())
                .filter(|h| !h.trim().is_empty() && !(h.contains(':') && !h.trim_start().starts_with('[')))
                .unwrap_or("127.0.0.1")
                .to_string();
            // 端口越界（如 99999 / 65536）不再 as u16 截断，回退默认 8000。
            let port = server
                .and_then(|s| s.get("port"))
                .and_then(|p| p.as_u64())
                .filter(|p| (1..=65535).contains(p))
                .map(|p| p as u16)
                .unwrap_or(8000);
            (host, port)
        })
        .unwrap_or_else(|| ("127.0.0.1".into(), 8000))
}

fn connect_host(host: &str) -> &str {
    match host.trim() {
        "" | "0.0.0.0" => "127.0.0.1",
        "::" | "[::]" => "[::1]",
        other if other.contains(':') && !other.starts_with('[') => other,
        other => other,
    }
}

pub(crate) fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 校验指定 PID 是否仍是引擎进程（防 PID 复用误杀无关进程）。
fn is_engine_pid(pid: u32) -> bool {
    std::fs::read_link(format!("/proc/{pid}/exe"))
        .map(|exe| matches_engine_exe(&exe))
        .unwrap_or(false)
}

/// 查找任何来源启动的 radiance / radiance-kvmem-server / llama-server 进程。
fn find_engine_pid() -> Option<u32> {
    let my_pid = std::process::id();
    let entries = std::fs::read_dir("/proc").ok()?;
    for entry in entries.flatten() {
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        let Ok(pid) = name.parse::<u32>() else {
            continue;
        };
        if pid == my_pid {
            continue;
        }
        let Ok(exe) = std::fs::read_link(entry.path().join("exe")) else {
            continue;
        };
        if matches_engine_exe(&exe) {
            return Some(pid);
        }
    }
    None
}

pub fn matches_engine_exe(exe: &Path) -> bool {
    let base = exe
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("");
    let clean = base.strip_suffix(" (deleted)").unwrap_or(base);
    matches!(clean, "radiance" | "radiance-kvmem-server" | "llama-server")
}

impl ServerManager {
    pub fn new(bin: String, config: String) -> Arc<Self> {
        let (engine_mode, host, port) = resolve_addr(&config);

        Arc::new(Self {
            inner: Mutex::new(Inner {
                phase: Phase::Offline,
                pid: None,
                child: None,
                error: None,
                started_at: None,
                last_health: None,
                metrics_prev: None,
                log_buf: VecDeque::new(),
                host,
                port,
                engine_mode,
            }),
            bin,
            config,
        })
    }

    pub fn reload_address(&self, app: &AppHandle) {
        let (mode, host, port) = resolve_addr(&self.config);
        let changed = {
            let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            let changed = g.host != host || g.port != port || g.engine_mode != mode;
            g.engine_mode = mode;
            g.host = host;
            g.port = port;
            changed
        };
        if changed {
            self.emit_state(app);
        }
    }

    pub fn health_url(&self) -> String {
        let g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let h = connect_host(&g.host);
        if h.contains(':') && !h.starts_with('[') {
            format!("http://[{h}]:{}/health", g.port)
        } else {
            format!("http://{h}:{}/health", g.port)
        }
    }

    pub fn dashboard_url(&self) -> String {
        let g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let h = connect_host(&g.host);
        if h.contains(':') && !h.starts_with('[') {
            format!("http://[{h}]:{}/", g.port)
        } else {
            format!("http://{h}:{}/", g.port)
        }
    }

    pub fn config_path(&self) -> &str {
        &self.config
    }

    pub fn binary_path(&self) -> &str {
        &self.bin
    }

    pub fn metrics_prev(&self) -> Option<MetricsSample> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner()).metrics_prev
    }

    pub fn set_metrics_prev(&self, sample: Option<MetricsSample>) {
        self.inner.lock().unwrap_or_else(|e| e.into_inner()).metrics_prev = sample;
    }

    pub fn status(&self) -> ServerStatus {
        let g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let settings = load_settings();
        let binary = match g.engine_mode.as_str() {
            "llama" => settings.llama.binary,
            _ => self.bin.clone(),
        };
        ServerStatus {
            phase: g.phase.as_str().to_string(),
            pid: g.pid,
            config_path: self.config.clone(),
            binary,
            error: g.error.clone(),
            started_at: g.started_at,
            address: format!("{}:{}", g.host, g.port),
            engine_mode: g.engine_mode.clone(),
        }
    }

    pub fn sync_external_health(&self, app: &AppHandle, online: bool) {
        let mut emit = false;
        {
            let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if online && matches!(g.phase, Phase::Offline | Phase::Failed) {
                g.phase = Phase::Running;
                g.pid = g.pid.or_else(find_engine_pid);
                g.error = None;
                emit = true;
            } else if !online && g.phase == Phase::Running && g.child.is_none() {
                g.phase = Phase::Offline;
                g.pid = None;
                g.started_at = None;
                emit = true;
            }
        }
        if emit {
            self.emit_state(app);
        }
    }

    pub fn set_health(&self, h: HealthPayload) {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        g.last_health = Some(h);
    }

    pub fn last_health(&self) -> Option<HealthPayload> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner()).last_health.clone()
    }

    fn emit_state(&self, app: &AppHandle) {
        let st = self.status();
        crate::tray::update(app, &st);
        let _ = app.emit("server-state", st);
    }

    pub fn logs_snapshot(&self) -> Vec<LogEntry> {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .log_buf
            .iter()
            .cloned()
            .collect()
    }

    pub fn logs_clear(&self) {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .log_buf
            .clear();
    }

    fn emit_log(&self, app: &AppHandle, level: &str, text: &str) {
        let entry = LogEntry {
            t: now_ms(),
            level: level.to_string(),
            text: text.to_string(),
        };
        {
            let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            g.log_buf.push_back(entry.clone());
            while g.log_buf.len() > MAX_LOG_LINES {
                g.log_buf.pop_front();
            }
        }
        let _ = app.emit("log-line", entry);
    }

    fn emit_progress(&self, app: &AppHandle, payload: serde_json::Value) {
        let _ = app.emit("load-progress", payload);
    }

    fn fail(&self, app: &AppHandle, msg: &str) {
        {
            let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            g.phase = Phase::Failed;
            g.error = Some(msg.to_string());
        }
        self.emit_log(app, "error", msg);
        self.emit_state(app);
    }

    pub async fn start(self: &Arc<Self>, app: AppHandle) -> Result<ServerStatus, String> {
        {
            let g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            match g.phase {
                Phase::Running | Phase::Starting | Phase::Loading => {
                    return Err(format!("推理服务正在运行 ({})", g.phase.as_str()));
                }
                _ => {}
            }
        }
        if let Some(pid) = find_engine_pid() {
            return Err(format!(
                "检测到推理引擎已在运行 (pid {pid})。请先在「服务」页停止它，或手动停掉后再启动。"
            ));
        }

        let settings = load_settings();
        let mode = normalize_engine_mode(&settings.engine_mode);
        let (host, port) = match mode {
            "llama" => (settings.llama.host.clone(), settings.llama.port),
            _ => read_addr_from_yaml(&self.config),
        };
        {
            let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            g.phase = Phase::Starting;
            g.engine_mode = mode.into();
            g.host = host;
            g.port = port;
            g.error = None;
        }
        self.emit_state(&app);

        let mut child = match mode {
            "llama" => {
                let ll = &settings.llama;
                let bin = if Path::new(&ll.binary).exists() {
                    ll.binary.clone()
                } else if let Some(found) = crate::models::find_tool("llama-server") {
                    found
                } else {
                    let msg = format!(
                        "未找到 llama-server 可执行文件 ({})。请安装 llama.cpp（如 Arch: yay -S llama.cpp-vulkan 或 llama.cpp-rocm）后重试。",
                        ll.binary
                    );
                    self.fail(&app, &msg);
                    return Err(msg);
                };
                let args = match build_llama_args(ll) {
                    Ok(a) => a,
                    Err(e) => {
                        self.fail(&app, &e);
                        return Err(e);
                    }
                };
                self.emit_log(
                    &app,
                    "info",
                    &format!("[llama-server] backend={} · $ {} {}", ll.backend, bin, args.join(" ")),
                );
                let mut cmd = TCommand::new(&bin);
                cmd.args(&args)
                    .stdout(std::process::Stdio::piped())
                    .stderr(std::process::Stdio::piped());
                apply_gpu_env(&mut cmd, &settings.gpu_env, &settings.gpu_env.rocm_path, &ll.backend);
                match cmd.spawn() {
                    Ok(c) => c,
                    Err(e) => {
                        self.fail(&app, &format!("spawn llama-server 失败: {e}"));
                        return Err(e.to_string());
                    }
                }
            }
            _ => {
                if !Path::new(&self.bin).exists() {
                    let msg = format!(
                        "未找到 radiance 主程序 ({})。非 RDNA4 显卡或无 radiance 环境请切换至「llama-server」运行 .gguf 模型。",
                        self.bin
                    );
                    self.fail(&app, &msg);
                    return Err(msg);
                }
                self.emit_log(&app, "info", &format!("$ {} --check {}", self.bin, self.config));
                let check = tokio::time::timeout(
                    Duration::from_secs(120),
                    TCommand::new(&self.bin)
                        .arg("--config")
                        .arg(&self.config)
                        .arg("--check")
                        .output(),
                )
                .await;
                let out = match check {
                    Err(_) => {
                        self.fail(&app, "--check 校验超时 (120s)");
                        return Err("--check 校验超时".into());
                    }
                    Ok(Err(e)) => {
                        self.fail(&app, &format!("无法执行 {}: {e}", self.bin));
                        return Err(format!("无法执行 {}: {e}", self.bin));
                    }
                    Ok(Ok(o)) => o,
                };
                for line in String::from_utf8_lossy(&out.stdout)
                    .lines()
                    .chain(String::from_utf8_lossy(&out.stderr).lines())
                    .filter(|l| !l.trim().is_empty())
                {
                    self.emit_log(&app, "info", &format!("[check] {line}"));
                }
                if !out.status.success() {
                    let code = out.status.code().unwrap_or(-1);
                    self.fail(
                        &app,
                        &format!("配置校验失败 (exit {code})，未启动。见上方 [check] 日志。"),
                    );
                    return Err("配置校验未通过，未启动".into());
                }

                let mut cmd = TCommand::new(&self.bin);
                cmd.arg("--config")
                    .arg(&self.config)
                    .env("RADIANCE_LOG", "debug")
                    .env("RADIANCE_DEBUG_LOAD_EVERY_MIB", "256")
                    .stdout(std::process::Stdio::piped())
                    .stderr(std::process::Stdio::piped());
                apply_gpu_env(&mut cmd, &settings.gpu_env, &settings.gpu_env.rocm_path, "rocm");
                match cmd.spawn() {
                    Ok(c) => c,
                    Err(e) => {
                        self.fail(&app, &format!("spawn 失败: {e}"));
                        return Err(e.to_string());
                    }
                }
            }
        };

        let pid = child.id().unwrap_or(0);
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        {
            let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            g.phase = Phase::Loading;
            g.pid = Some(pid);
            g.child = Some(child);
            g.error = None;
        }
        self.emit_state(&app);
        self.emit_log(&app, "info", &format!("引擎 [{mode}] 已启动 (pid {pid})，等待模型加载…"));
        self.emit_progress(
            &app,
            serde_json::json!({
                "t": now_ms(),
                "kind": "start",
                "frac": 0.0,
                "read": serde_json::Value::Null,
                "total": serde_json::Value::Null,
                "rate": serde_json::Value::Null,
            }),
        );

        let throttle = Arc::new(AtomicI64::new(0));
        if let Some(s) = stdout {
            let a2 = app.clone();
            let m2 = Arc::clone(self);
            let t2 = throttle.clone();
            tauri::async_runtime::spawn(read_pipe(s, a2, m2, t2));
        }
        if let Some(e) = stderr {
            let a2 = app.clone();
            let m2 = Arc::clone(self);
            let t2 = throttle.clone();
            tauri::async_runtime::spawn(read_pipe(e, a2, m2, t2));
        }

        let a2 = app.clone();
        let m2 = Arc::clone(self);
        tauri::async_runtime::spawn(watch_health(m2, a2));

        Ok(self.status())
    }

    pub async fn stop(&self, app: AppHandle) -> Result<ServerStatus, String> {
        let pid = {
            let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            let found = g.pid.or_else(find_engine_pid);
            if found.is_some() {
                g.phase = Phase::Stopping;
                g.pid = found;
            }
            found
        };
        let Some(pid) = pid else {
            let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            g.phase = Phase::Offline;
            drop(g);
            self.emit_state(&app);
            self.emit_log(&app, "info", "没有发现运行中的推理引擎");
            return Ok(self.status());
        };

        if !is_engine_pid(pid) {
            self.emit_log(&app, "warn", &format!("pid {pid} 已不是引擎进程（可能已被复用），跳过终止"));
            let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            g.phase = Phase::Offline;
            g.pid = None;
            drop(g);
            self.emit_state(&app);
            return Ok(self.status());
        }
        self.emit_log(&app, "info", &format!("向 pid {pid} 发送 SIGTERM，等待优雅退出（最多 30s）…"));
        let _ = unsafe { libc::kill(pid as i32, 15) };
        let deadline = Instant::now() + Duration::from_secs(30);
        loop {
            let alive = unsafe { libc::kill(pid as i32, 0) } == 0;
            if !alive {
                break;
            }
            if Instant::now() > deadline {
                self.emit_log(&app, "warn", &format!("30s 内未退出，向 pid {pid} 发送 SIGKILL"));
                let _ = unsafe { libc::kill(pid as i32, 9) };
                tokio::time::sleep(Duration::from_secs(3)).await;
                break;
            }
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
        {
            let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            g.phase = Phase::Offline;
            g.pid = None;
            g.child = None;
            g.started_at = None;
            g.error = None;
        }
        self.emit_state(&app);
        self.emit_log(&app, "info", "推理引擎已停止");
        Ok(self.status())
    }
}

/// 根据行首级别前缀（如 radiance 的 `I ` / `W ` / `E `）或关键字判定日志级别。
pub fn classify_log_level(line: &str) -> &'static str {
    let trimmed = line.trim_start();
    if trimmed.starts_with("E ") || trimmed.starts_with("[ERROR]") || trimmed.starts_with("ERROR:") {
        return "error";
    }
    if trimmed.starts_with("W ") || trimmed.starts_with("[WARN]") || trimmed.starts_with("WARN:") {
        return "warn";
    }
    if trimmed.starts_with("I ") || trimmed.starts_with("D ") || trimmed.starts_with("[INFO]") {
        return "info";
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.contains("panic")
        || lower.contains("fatal")
        || lower.contains("error:")
        || lower.contains("failed to")
        || lower.starts_with("error ")
    {
        "error"
    } else if lower.contains("warn:") || lower.contains("warning:") || lower.starts_with("warning ") {
        "warn"
    } else {
        "info"
    }
}

async fn read_pipe<R: tokio::io::AsyncRead + Unpin>(
    r: R,
    app: AppHandle,
    mgr: Arc<ServerManager>,
    throttle: Arc<AtomicI64>,
) {
    let mut lines = BufReader::new(r).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        let level = classify_log_level(&line);
        mgr.emit_log(&app, level, &line);
        maybe_emit_progress(&app, &line, &throttle);
    }
}

struct LoadProgress {
    kind: &'static str,
    frac: Option<f64>,
    read: Option<String>,
    total: Option<String>,
    rate: Option<String>,
}

fn parse_load_progress(line: &str) -> Option<LoadProgress> {
    let lower = line.to_ascii_lowercase();

    // llama-server 就绪与加载阶段
    if lower.contains("server is listening on") || lower.contains("http server listening") {
        return Some(LoadProgress {
            kind: "done",
            frac: Some(1.0),
            read: None,
            total: None,
            rate: None,
        });
    }
    if lower.contains("llama_kv_cache") || lower.contains("graph_reserve") {
        return Some(LoadProgress {
            kind: "warming",
            frac: Some(0.9),
            read: None,
            total: None,
            rate: None,
        });
    }

    if lower.contains(": loaded on card") {
        return Some(LoadProgress {
            kind: "done",
            frac: Some(1.0),
            read: None,
            total: None,
            rate: extract_rate(line),
        });
    }
    if lower.contains("warm-up: loading") {
        return Some(LoadProgress {
            kind: "warming",
            frac: Some(1.0),
            read: None,
            total: None,
            rate: None,
        });
    }

    let i = lower.find("load:")?;
    let rest = &line[i + "load:".len()..];
    let lrest = rest.to_ascii_lowercase();

    if lrest.contains("one pass over the container") {
        return Some(LoadProgress {
            kind: "done",
            frac: Some(1.0),
            read: None,
            total: None,
            rate: extract_rate(rest),
        });
    }

    let of = lrest.find(" of ")?;
    let read_at = lrest.find(" read")?;
    if read_at < of {
        return None;
    }
    let read = rest[..of].trim().to_string();
    let total = rest[of + 4..read_at].trim().to_string();
    let read_b = human_size_to_bytes(&read)?;
    let total_b = human_size_to_bytes(&total)?;
    if total_b <= 0.0 {
        return None;
    }
    Some(LoadProgress {
        kind: "read",
        frac: Some((read_b / total_b).clamp(0.0, 1.0)),
        read: Some(read),
        total: Some(total),
        rate: extract_rate(rest),
    })
}

fn human_size_to_bytes(s: &str) -> Option<f64> {
    let s = s.trim();
    let (num, unit) = match s.split_once(' ') {
        Some(p) => p,
        None => {
            let i = s
                .find(|c: char| !c.is_ascii_digit() && c != '.')
                .unwrap_or(0);
            if i == 0 {
                return None;
            }
            (&s[..i], &s[i..])
        }
    };
    let v: f64 = num.parse().ok()?;
    let u = unit.to_ascii_uppercase();
    let mult = match u.as_str() {
        "B" => 1.0,
        "KB" => 1e3,
        "MB" => 1e6,
        "GB" => 1e9,
        "TB" => 1e12,
        "KIB" => 1024.0,
        "MIB" => 1024.0 * 1024.0,
        "GIB" => 1024.0 * 1024.0 * 1024.0,
        "TIB" => 1024.0 * 1024.0 * 1024.0 * 1024.0,
        _ => return None,
    };
    Some(v * mult)
}

fn extract_rate(s: &str) -> Option<String> {
    let lower = s.to_ascii_lowercase();
    for unit in ["tb/s", "gb/s", "mb/s", "kb/s"] {
        let Some(i) = lower.find(unit) else {
            continue;
        };
        let b = lower.as_bytes();
        let mut j = i;
        while j > 0 && b[j - 1] == b' ' {
            j -= 1;
        }
        while j > 0
            && (b[j - 1].is_ascii_digit()
                || b[j - 1] == b'.'
                || b[j - 1] == b'e'
                || b[j - 1] == b'-')
        {
            j -= 1;
        }
        let num = s[j..i].trim_end();
        if !num.is_empty() {
            let unit_orig = &s[i..i + unit.len()];
            return Some(format!("{num} {unit_orig}"));
        }
    }
    None
}

fn maybe_emit_progress(app: &AppHandle, line: &str, throttle: &AtomicI64) {
    let Some(p) = parse_load_progress(line) else {
        return;
    };
    let now = now_ms();
    let last = throttle.load(Ordering::Relaxed);
    if p.kind == "read" && now.saturating_sub(last) < 250 {
        return;
    }
    let _ = throttle.compare_exchange(last, now, Ordering::Relaxed, Ordering::Relaxed);
    let _ = app.emit(
        "load-progress",
        serde_json::json!({
            "t": now,
            "kind": p.kind,
            "frac": p.frac,
            "read": p.read,
            "total": p.total,
            "rate": p.rate,
        }),
    );
}

async fn watch_health(mgr: Arc<ServerManager>, app: AppHandle) {
    let url = mgr.health_url();
    let Ok(client) = reqwest::Client::builder()
        .timeout(Duration::from_secs(2))
        .build()
    else {
        return;
    };
    let deadline = Instant::now() + Duration::from_secs(600);
    loop {
        tokio::time::sleep(Duration::from_secs(1)).await;
        {
            let mut g = mgr.inner.lock().unwrap_or_else(|e| e.into_inner());
            match g.phase {
                Phase::Offline | Phase::Stopping => return,
                _ => {}
            }
            if let Some(c) = g.child.as_mut() {
                if let Ok(Some(_)) = c.try_wait() {
                    g.phase = Phase::Failed;
                    g.error = Some("推理引擎进程已退出（见日志）".into());
                    g.pid = None;
                    drop(g);
                    mgr.emit_state(&app);
                    return;
                }
            }
        }
        match client.get(&url).send().await {
            Ok(r) if r.status().is_success() => {
                let status = r
                    .json::<serde_json::Value>()
                    .await
                    .ok()
                    .and_then(|v| {
                        v.get("status")
                            .and_then(|s| s.as_str())
                            .map(String::from)
                    });
                let mut g = mgr.inner.lock().unwrap_or_else(|e| e.into_inner());
                if g.phase != Phase::Running {
                    g.phase = Phase::Running;
                    g.started_at = Some(now_ms() as f64 / 1000.0);
                    drop(g);
                    mgr.emit_state(&app);
                    app.emit(
                        "load-progress",
                        serde_json::json!({
                            "t": now_ms(),
                            "kind": "done",
                            "frac": 1.0,
                            "read": serde_json::Value::Null,
                            "total": serde_json::Value::Null,
                            "rate": serde_json::Value::Null,
                        }),
                    )
                    .ok();
                }
                let _ = app.emit(
                    "log-line",
                    serde_json::json!({
                        "t": now_ms(),
                        "level": "ok",
                        "text": format!("服务就绪：{url} 返回 ok (status={:?})", status)
                    }),
                );
                return;
            }
            _ => {}
        }
        if Instant::now() > deadline {
            let _ = app.emit(
                "log-line",
                serde_json::json!({
                    "t": now_ms(),
                    "level": "warn",
                    "text": "10 分钟仍未就绪，继续等待中（模型加载可能很耗时，观察日志）"
                }),
            );
            return;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_progress_read_line() {
        let p = parse_load_progress(
            "2026-12-23 load: 12.4 GiB of 19.8 GiB read, 1.3 GB/s, at container offset 90000000000",
        )
        .unwrap();
        assert_eq!(p.kind, "read");
        assert!((p.frac.unwrap() - 12.4 / 19.8).abs() < 1e-6);
        assert_eq!(p.read.as_deref(), Some("12.4 GiB"));
        assert_eq!(p.total.as_deref(), Some("19.8 GiB"));
        assert_eq!(p.rate.as_deref(), Some("1.3 GB/s"));
    }

    #[test]
    fn parse_progress_gb_units() {
        let p = parse_load_progress("load: 8.3 GB of 41.5 GB read, 2.1 GB/s, at container offset 123")
            .unwrap();
        assert_eq!(p.kind, "read");
        assert!((p.frac.unwrap() - 8.3 / 41.5).abs() < 1e-6);
        assert_eq!(p.rate.as_deref(), Some("2.1 GB/s"));
    }

    #[test]
    fn classify_log_level_prefers_radiance_prefix() {
        assert_eq!(classify_log_level("I FINDINGS -- 0 warnings, 6 notes"), "info");
        assert_eq!(classify_log_level("I req done finished_reason=\"error\""), "info");
        assert_eq!(classify_log_level("W note swap-in-use: 1.0 GiB"), "warn");
        assert_eq!(classify_log_level("E startup stopped: unsupported"), "error");
        assert_eq!(classify_log_level("llama_model_load: error: bad file"), "error");
        assert_eq!(classify_log_level("WARNING: fallback to CPU"), "warn");
    }

    #[test]
    fn parse_done_lines() {
        let d1 = parse_load_progress(
            "load: one pass over the container, 19.8 GiB read in 14.2 s (1.4 GB/s) for 1 rank(s); ...",
        )
        .unwrap();
        assert_eq!(d1.kind, "done");
        assert_eq!(d1.frac, Some(1.0));
        assert_eq!(d1.rate.as_deref(), Some("1.4 GB/s"));

        let d2 = parse_load_progress(
            "model qwen38: loaded on card(s) 0 in 21.5 s, holding 18.2 GiB a card (paging owner 0)",
        )
        .unwrap();
        assert_eq!(d2.kind, "done");
        assert_eq!(d2.frac, Some(1.0));

        let d3 = parse_load_progress("main: server is listening on http://127.0.0.1:8000").unwrap();
        assert_eq!(d3.kind, "done");
    }

    #[test]
    fn parse_warming_line() {
        let p = parse_load_progress("warm-up: loading qwen38 (2 more after it)").unwrap();
        assert_eq!(p.kind, "warming");
    }

    #[test]
    fn parse_ignores_other_lines() {
        assert!(parse_load_progress("load a model's control vector at this exact file, instead")
            .is_none());
    }

    #[test]
    fn llama_precheck_rejects_bad_tensor_split_and_duplicate_flags() {
        let tmp = std::env::temp_dir().join(format!("radctl-llpre-{}.gguf", std::process::id()));
        std::fs::write(&tmp, b"").unwrap();
        let mut ll = LlamaSettings {
            model_path: tmp.display().to_string(),
            tensor_split: "40,50".into(),
            ..Default::default()
        }; // 和为 90
        assert!(build_llama_args(&ll).is_err());
        ll.tensor_split = "40,60".into();
        ll.extra_args = "--port 9000".into(); // 重复关键标志
        assert!(build_llama_args(&ll).is_err());
        ll.extra_args.clear();
        ll.ubatch_size = 9999;
        assert!(build_llama_args(&ll).is_err());
    }

    #[test]
    fn llama_args_respects_backend_and_tensor_split() {
        let tmp = std::env::temp_dir().join(format!("radctl-llargs-{}.gguf", std::process::id()));
        std::fs::write(&tmp, b"").unwrap();
        let mut ll = LlamaSettings {
            model_path: tmp.display().to_string(),
            backend: "vulkan".into(),
            tensor_split: "40,60".into(),
            extra_args: "--no-mmap --temp 0.6".into(),
            ..Default::default()
        };
        let args = build_llama_args(&ll).unwrap();
        assert!(args.contains(&"--tensor-split".to_string()));
        assert!(args.contains(&"40,60".to_string()));
        assert!(args.contains(&"--no-mmap".to_string()));
        assert!(args.contains(&"-fa".to_string()));

        ll.backend = "cpu".into();
        let cpu_args = build_llama_args(&ll).unwrap();
        let ngl_idx = cpu_args.iter().position(|a| a == "-ngl").unwrap();
        assert_eq!(cpu_args[ngl_idx + 1], "0");
        let _ = std::fs::remove_file(&tmp);
    }

    #[test]
    fn matches_engine_exe_handles_all_backends() {
        assert!(matches_engine_exe(Path::new("/usr/bin/radiance")));
        assert!(matches_engine_exe(Path::new(
            "/opt/kvmem/build/radiance-linux-gfx120x/bin/radiance-kvmem-server"
        )));
        assert!(matches_engine_exe(Path::new(
            "/opt/kvmem/bin/radiance-kvmem-server (deleted)"
        )));
        assert!(matches_engine_exe(Path::new("/usr/bin/llama-server")));
        assert!(!matches_engine_exe(Path::new("/usr/bin/radctl")));
        assert!(!matches_engine_exe(Path::new("/usr/bin/bash")));
    }

    #[test]
    fn arch_prefixes_lists_stems() {
        let dir = std::env::temp_dir().join(format!("radctl-kvarch-{}", std::process::id()));
        let arch_dir = dir.join("architectures");
        std::fs::create_dir_all(&arch_dir).unwrap();
        std::fs::write(arch_dir.join("qwen35_w8a8.so"), b"").unwrap();
        std::fs::write(arch_dir.join("qwen35_fp8.so"), b"").unwrap();
        let found = list_arch_prefixes(&dir.display().to_string());
        assert_eq!(found, vec!["qwen35".to_string()]);
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod prop_tests {
    use super::*;
    use crate::models::LlamaSettings;
    use proptest::prelude::*;

    proptest! {
        #[test]
        fn split_args_space_roundtrip(tokens in proptest::collection::vec("[a-zA-Z0-9_-]{1,8}", 1..6)) {
            let raw = tokens.join(" ");
            prop_assert_eq!(split_shell_args(&raw), tokens);
        }

        #[test]
        fn unclosed_quote_detected(s in "[^\"\\\\']*") {
            // s 不含引号/反斜杠时，恰好一个开引号必检出，补一个闭引号后必不检出
            let unclosed = format!("--x \"{}", s);
            let closed = format!("--x \"{}\"", s);
            prop_assert!(has_unclosed_quote(&unclosed));
            prop_assert!(!has_unclosed_quote(&closed));
        }

        #[test]
        fn validate_rejects_bad_llama(n_gpu_layers in -100i32..-1) {
            let ll = LlamaSettings { n_gpu_layers, ..Default::default() };
            prop_assert!(validate_llama_settings(&ll).is_err());
        }

        #[test]
        fn validate_rejects_host_with_port(p in 1u16..=65535) {
            let ll = LlamaSettings {
                host: format!("127.0.0.1:{p}"),
                ..Default::default()
            };
            prop_assert!(validate_llama_settings(&ll).is_err());
        }

        #[test]
        fn validate_rejects_tensor_split_sum(sum in 1u32..200u32) {
            if sum == 100 {
                return Ok(());
            }
            let ll = LlamaSettings {
                tensor_split: format!("{sum},0"),
                ..Default::default()
            };
            prop_assert!(validate_llama_settings(&ll).is_err());
        }
    }
}
