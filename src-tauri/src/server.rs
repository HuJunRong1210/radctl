//! 三引擎进程生命周期管理（standard radiance / kvmem / llama-server）：
//! 互斥检测、多卡与 AMD 架构环境变量注入、start / stop / 日志进度解析 / 健康观察。

use crate::models::{load_settings, GpuRuntimeSettings, KvmemSettings, LlamaSettings};
use crate::state::{HealthPayload, Phase, ServerStatus};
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

struct Inner {
    phase: Phase,
    pid: Option<u32>,
    child: Option<tokio::process::Child>,
    error: Option<String>,
    started_at: Option<f64>,
    last_health: Option<HealthPayload>,
    host: String,
    port: u16,
    engine_mode: String,
}

fn read_first_model_from_yaml(config: &str) -> Option<(String, String)> {
    let v = serde_yaml::from_str::<serde_yaml::Value>(
        &std::fs::read_to_string(config).ok()?,
    )
    .ok()?;
    let models = v.get("models")?.as_mapping()?;
    let (k, entry) = models.iter().next()?;
    let name = k.as_str()?.to_string();
    let path = entry.get("model")?.as_str()?.to_string();
    Some((name, path))
}

fn normalize_engine_mode(mode: &str) -> &'static str {
    match mode {
        "kvmem" => "kvmem",
        "llama" => "llama",
        _ => "standard",
    }
}

fn resolve_addr(config: &str) -> (String, String, u16) {
    let settings = load_settings();
    match normalize_engine_mode(&settings.engine_mode) {
        "kvmem" => ("kvmem".into(), settings.kvmem.host, settings.kvmem.port),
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

pub fn build_llama_args(ll: &LlamaSettings) -> Result<Vec<String>, String> {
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

pub fn build_kvmem_args(kv: &KvmemSettings, fallback_model: Option<(String, String)>) -> Result<Vec<String>, String> {
    let (fb_name, fb_path) = fallback_model.unwrap_or_default();
    let model_path = if kv.model_path.trim().is_empty() {
        fb_path
    } else {
        kv.model_path.trim().to_string()
    };
    if model_path.is_empty() {
        return Err("KVMem 模式未配置模型路径，请在「服务」或「模型库」中选择 .rad 模型".into());
    }
    if !Path::new(&model_path).exists() {
        return Err(format!("模型文件不存在: {model_path}"));
    }
    let model_name = if kv.model_name.trim().is_empty() {
        if fb_name.is_empty() {
            "qwen38".into()
        } else {
            fb_name
        }
    } else {
        kv.model_name.trim().to_string()
    };

    let mut args = vec![
        "--model".into(),
        model_path,
        "--radiance-home".into(),
        kv.radiance_home.clone(),
        "--host".into(),
        kv.host.clone(),
        "--port".into(),
        kv.port.to_string(),
        "--served-model-name".into(),
        model_name,
        "--tp".into(),
        "1".into(),
        "--max-model-len".into(),
        kv.max_model_len.to_string(),
        "--max-num-seqs".into(),
        "1".into(),
        "--max-num-batched-tokens".into(),
        kv.max_batched_tokens.to_string(),
        "--gpu-headroom-mib".into(),
        kv.gpu_headroom_mib.to_string(),
        "--kv-cache-dtype".into(),
        kv.kv_cache_dtype.clone(),
        "--state-cache-dtype".into(),
        kv.state_cache_dtype.clone(),
        "--placement".into(),
        "all_vram".into(),
        "--embedding-placement".into(),
        "ram".into(),
        "--host-pool-mib".into(),
        "0".into(),
        "--prefix-cache-mib".into(),
        "0".into(),
        "--mm-max-patches".into(),
        "0".into(),
        "--no-prefix-cache".into(),
        "--http-threads".into(),
        "4".into(),
        "--kvmem-block-tokens".into(),
        "128".into(),
        "--kvmem-budget".into(),
        kv.budget_tokens.to_string(),
        "--kvmem-replay-tokens".into(),
        kv.replay_tokens.to_string(),
        "--kvmem-host-mib".into(),
        kv.host_mib.to_string(),
        "--kvmem-sink-tokens".into(),
        "-1".into(),
        "--kvmem-recent-tokens".into(),
        "-1".into(),
        "--kvmem-rolling-generation".into(),
    ];

    if kv.ssd_enabled {
        let dir = kv.ssd_path.trim();
        if dir.is_empty() {
            return Err("已开启 SSD 溢出，但未设置 SSD 缓存目录".into());
        }
        std::fs::create_dir_all(dir)
            .map_err(|e| format!("创建 SSD 缓存目录失败 ({dir}): {e}"))?;
        args.extend([
            "--kvmem-disk-path".into(),
            dir.to_string(),
            "--kvmem-disk-mib".into(),
            kv.ssd_mib.to_string(),
        ]);
    }

    if kv.drafter == "off" || kv.speculative_tokens == 0 {
        args.extend(["--num-speculative-tokens".into(), "0".into()]);
    } else {
        args.extend([
            "--num-speculative-tokens".into(),
            kv.speculative_tokens.to_string(),
            "--kvmem-drafter".into(),
            kv.drafter.clone(),
        ]);
    }
    Ok(args)
}

/// 读取 `<radiance_home>/architectures/*.so` 的架构前缀（如 `qwen35_w8a8.so` -> `qwen35`）。
pub fn list_kvmem_arch_prefixes(radiance_home: &str) -> Vec<String> {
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

pub fn is_arch_supported_by_kvmem(arch: &str, prefixes: &[String]) -> bool {
    if prefixes.is_empty() {
        return true;
    }
    let a = arch.trim().to_lowercase();
    if a.is_empty() {
        return true;
    }
    prefixes.iter().any(|p| a == *p || a.starts_with(p))
}

fn read_addr_from_yaml(config: &str) -> (String, u16) {
    std::fs::read_to_string(config)
        .ok()
        .and_then(|t| serde_yaml::from_str::<serde_yaml::Value>(&t).ok())
        .map(|v| {
            let server = v.get("server");
            let host = server
                .and_then(|s| s.get("host"))
                .and_then(|h| h.as_str())
                .unwrap_or("127.0.0.1")
                .to_string();
            let port = server
                .and_then(|s| s.get("port"))
                .and_then(|p| p.as_u64())
                .unwrap_or(8000) as u16;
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
            let mut g = self.inner.lock().unwrap();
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
        let g = self.inner.lock().unwrap();
        let h = connect_host(&g.host);
        if h.contains(':') && !h.starts_with('[') {
            format!("http://[{h}]:{}/health", g.port)
        } else {
            format!("http://{h}:{}/health", g.port)
        }
    }

    pub fn dashboard_url(&self) -> String {
        let g = self.inner.lock().unwrap();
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

    pub fn status(&self) -> ServerStatus {
        let g = self.inner.lock().unwrap();
        let settings = load_settings();
        let binary = match g.engine_mode.as_str() {
            "kvmem" => settings.kvmem.binary,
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
            let mut g = self.inner.lock().unwrap();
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
        let mut g = self.inner.lock().unwrap();
        g.last_health = Some(h);
    }

    pub fn last_health(&self) -> Option<HealthPayload> {
        self.inner.lock().unwrap().last_health.clone()
    }

    fn emit_state(&self, app: &AppHandle) {
        let st = self.status();
        crate::tray::update(app, &st);
        let _ = app.emit("server-state", st);
    }

    fn emit_log(&self, app: &AppHandle, level: &str, text: &str) {
        let _ = app.emit(
            "log-line",
            serde_json::json!({ "t": now_ms(), "level": level, "text": text }),
        );
    }

    fn emit_progress(&self, app: &AppHandle, payload: serde_json::Value) {
        let _ = app.emit("load-progress", payload);
    }

    fn fail(&self, app: &AppHandle, msg: &str) {
        {
            let mut g = self.inner.lock().unwrap();
            g.phase = Phase::Failed;
            g.error = Some(msg.to_string());
        }
        self.emit_log(app, "error", msg);
        self.emit_state(app);
    }

    pub async fn start(self: &Arc<Self>, app: AppHandle) -> Result<ServerStatus, String> {
        {
            let g = self.inner.lock().unwrap();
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
            "kvmem" => (settings.kvmem.host.clone(), settings.kvmem.port),
            "llama" => (settings.llama.host.clone(), settings.llama.port),
            _ => read_addr_from_yaml(&self.config),
        };
        {
            let mut g = self.inner.lock().unwrap();
            g.phase = Phase::Starting;
            g.engine_mode = mode.into();
            g.host = host;
            g.port = port;
            g.error = None;
        }
        self.emit_state(&app);

        let mut child = match mode {
            "kvmem" => {
                let kv = &settings.kvmem;
                if !Path::new(&kv.binary).exists() {
                    let msg = format!(
                        "未找到 KVMem 可执行文件: {}（请运行 bash scripts/build-kvmem-radiance.sh 编译，或切至 llama-server）",
                        kv.binary
                    );
                    self.fail(&app, &msg);
                    return Err(msg);
                }
                let args = match build_kvmem_args(kv, read_first_model_from_yaml(&self.config)) {
                    Ok(a) => a,
                    Err(e) => {
                        self.fail(&app, &e);
                        return Err(e);
                    }
                };
                let kv_model_path = args.get(1).cloned().unwrap_or_default();
                let prefixes = list_kvmem_arch_prefixes(&kv.radiance_home);
                if !kv_model_path.is_empty() && !prefixes.is_empty() {
                    let p_clone = kv_model_path.clone();
                    let info = tokio::task::spawn_blocking(move || {
                        crate::models::inspect_rad(Path::new(&p_clone))
                    })
                    .await
                    .ok();
                    if let Some(arch) = info.and_then(|i| i.architecture) {
                        if !is_arch_supported_by_kvmem(&arch, &prefixes) {
                            let msg = format!(
                                "KVMem 模式不支持模型架构 '{arch}'（当前 KVMem 仅提供插件: {}）。请将 KVMem 模型切回 qwen3.5/qwen3.8，或切换到「标准 · Radiance」模式运行该模型。",
                                prefixes.join(", ")
                            );
                            self.fail(&app, &msg);
                            return Err(msg);
                        }
                    }
                }
                self.emit_log(
                    &app,
                    "info",
                    &format!(
                        "[kvmem] {} (SSD 溢出: {})",
                        kv.binary,
                        if kv.ssd_enabled { "开启" } else { "关闭（纯显存+RAM）" }
                    ),
                );
                self.emit_log(&app, "info", &format!("$ {} {}", kv.binary, args.join(" ")));
                let mut cmd = TCommand::new(&kv.binary);
                cmd.args(&args)
                    .stdout(std::process::Stdio::piped())
                    .stderr(std::process::Stdio::piped());
                apply_gpu_env(&mut cmd, &settings.gpu_env, &kv.rocm_path, "rocm");
                match cmd.spawn() {
                    Ok(c) => c,
                    Err(e) => {
                        self.fail(&app, &format!("spawn KVMem 失败: {e}"));
                        return Err(e.to_string());
                    }
                }
            }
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
                apply_gpu_env(&mut cmd, &settings.gpu_env, &settings.kvmem.rocm_path, &ll.backend);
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
                apply_gpu_env(&mut cmd, &settings.gpu_env, &settings.kvmem.rocm_path, "rocm");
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
            let mut g = self.inner.lock().unwrap();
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
            let t2 = throttle.clone();
            tauri::async_runtime::spawn(read_pipe(s, a2, t2));
        }
        if let Some(e) = stderr {
            let a2 = app.clone();
            let t2 = throttle.clone();
            tauri::async_runtime::spawn(read_pipe(e, a2, t2));
        }

        let a2 = app.clone();
        let m2 = Arc::clone(self);
        tauri::async_runtime::spawn(watch_health(m2, a2));

        Ok(self.status())
    }

    pub async fn stop(&self, app: AppHandle) -> Result<ServerStatus, String> {
        let pid = {
            let mut g = self.inner.lock().unwrap();
            let found = g.pid.or_else(find_engine_pid);
            if found.is_some() {
                g.phase = Phase::Stopping;
                g.pid = found;
            }
            found
        };
        let Some(pid) = pid else {
            let mut g = self.inner.lock().unwrap();
            g.phase = Phase::Offline;
            drop(g);
            self.emit_state(&app);
            self.emit_log(&app, "info", "没有发现运行中的推理引擎");
            return Ok(self.status());
        };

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
            let mut g = self.inner.lock().unwrap();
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

async fn read_pipe<R: tokio::io::AsyncRead + Unpin>(
    r: R,
    app: AppHandle,
    throttle: Arc<AtomicI64>,
) {
    let mut lines = BufReader::new(r).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        let lower = line.to_lowercase();
        let level = if lower.contains("error")
            || lower.contains("panic")
            || lower.contains("fatal")
        {
            "error"
        } else if lower.contains("warn") {
            "warn"
        } else {
            "info"
        };
        let _ = app.emit(
            "log-line",
            serde_json::json!({ "t": now_ms(), "level": level, "text": line }),
        );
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

    let Some(i) = lower.find("load:") else {
        return None;
    };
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
            let mut g = mgr.inner.lock().unwrap();
            match g.phase {
                Phase::Offline | Phase::Stopping => return,
                _ => {}
            }
            if let Some(c) = g.child.as_mut() {
                match c.try_wait() {
                    Ok(Some(_)) => {
                        g.phase = Phase::Failed;
                        g.error = Some("推理引擎进程已退出（见日志）".into());
                        g.pid = None;
                        drop(g);
                        mgr.emit_state(&app);
                        return;
                    }
                    _ => {}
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
                let mut g = mgr.inner.lock().unwrap();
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
    fn kvmem_args_omit_ssd_by_default() {
        let tmp = std::env::temp_dir().join(format!("radctl-kvargs-{}.rad", std::process::id()));
        std::fs::write(&tmp, b"").unwrap();
        let mut kv = KvmemSettings::default();
        assert!(!kv.ssd_enabled, "SSD spill must be disabled by default");
        kv.model_path = tmp.display().to_string();
        let args = build_kvmem_args(&kv, None).unwrap();
        assert!(!args.iter().any(|a| a == "--kvmem-disk-path"));
        assert!(!args.iter().any(|a| a == "--kvmem-disk-mib"));
        assert!(args.iter().any(|a| a == "dflash2"));

        kv.ssd_enabled = true;
        kv.ssd_path = std::env::temp_dir()
            .join(format!("radctl-kvssd-{}", std::process::id()))
            .display()
            .to_string();
        let args_ssd = build_kvmem_args(&kv, None).unwrap();
        assert!(args_ssd.iter().any(|a| a == "--kvmem-disk-path"));
        assert!(args_ssd.iter().any(|a| a == "--kvmem-disk-mib"));

        let _ = std::fs::remove_dir_all(&kv.ssd_path);
        let _ = std::fs::remove_file(&tmp);
    }

    #[test]
    fn llama_args_respects_backend_and_tensor_split() {
        let tmp = std::env::temp_dir().join(format!("radctl-llargs-{}.gguf", std::process::id()));
        std::fs::write(&tmp, b"").unwrap();
        let mut ll = LlamaSettings::default();
        ll.model_path = tmp.display().to_string();
        ll.backend = "vulkan".into();
        ll.tensor_split = "40,60".into();
        ll.extra_args = "--no-mmap --temp 0.6".into();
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
    fn kvmem_arch_guard_filters_qwen4exp() {
        let prefixes = vec!["qwen35".to_string()];
        assert!(is_arch_supported_by_kvmem("qwen35", &prefixes));
        assert!(is_arch_supported_by_kvmem("Qwen35", &prefixes));
        assert!(!is_arch_supported_by_kvmem("qwen4exp", &prefixes));
        assert!(is_arch_supported_by_kvmem("qwen4exp", &[]));

        let dir = std::env::temp_dir().join(format!("radctl-kvarch-{}", std::process::id()));
        let arch_dir = dir.join("architectures");
        std::fs::create_dir_all(&arch_dir).unwrap();
        std::fs::write(arch_dir.join("qwen35_w8a8.so"), b"").unwrap();
        std::fs::write(arch_dir.join("qwen35_fp8.so"), b"").unwrap();
        let found = list_kvmem_arch_prefixes(&dir.display().to_string());
        assert_eq!(found, vec!["qwen35".to_string()]);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
