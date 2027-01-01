//! 诊断、实时状态快照、rad-tune 调优执行、内置测速与 OpenCode 一键接入。

use crate::models::find_tool;
use crate::server::{now_ms, ServerManager};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command as TCommand;

#[derive(Serialize, Clone, Debug)]
pub struct SystemSnapshot {
    pub mem_total: u64,
    pub mem_available: u64,
    pub swap_total: u64,
    pub swap_used: u64,
    pub cpu_governor: Option<String>,
    pub cpu_epp: Option<String>,
    pub memlock_bytes: Option<u64>,
}

#[derive(Serialize, Clone, Debug)]
pub struct EnvCheckItem {
    pub key: String,
    pub label: String,
    pub ok: bool,
    pub value: String,
    pub hint: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
pub struct VramSegment {
    pub label: String,
    pub bytes: u64,
    pub color: String,
}

#[derive(Serialize, Clone, Debug)]
pub struct VramBudgetSummary {
    pub total_bytes: u64,
    pub kv_tokens: Option<u64>,
    pub kv_bytes: u64,
    pub weights_bytes: u64,
    pub segments: Vec<VramSegment>,
    pub raw_text: String,
}

#[derive(Serialize, Clone, Debug)]
pub struct RuntimeDiagnostics {
    pub online: bool,
    pub vram: Option<VramBudgetSummary>,
    pub kv_value: Option<String>,
    pub findings: serde_json::Value,
    pub fleet: serde_json::Value,
    pub models: serde_json::Value,
}

#[derive(Serialize, Clone, Debug, Default)]
pub struct LiveMetrics {
    pub online: bool,
    /// 当前窗口的解码速度（tok/s），优先取 /stats 实时值；仅在缺失时回退 /metrics 差分
    pub decode_tps: Option<f64>,
    pub prefill_tps: Option<f64>,
    pub in_flight: u64,
    pub running: Option<u64>,
    pub waiting: Option<u64>,
    /// KV 显存占用比（0.0–1.0）
    pub kv_util: Option<f64>,
    pub kv_tokens_used: Option<u64>,
    pub kv_tokens_total: Option<u64>,
    /// 前缀缓存命中率（0.0–1.0）
    pub prefix_hit_rate: Option<f64>,
    /// 投机解码草稿命中率（0.0–1.0）
    pub draft_accept: Option<f64>,
    pub last_request_at: Option<f64>,
    /// 引擎自身上报的已运行秒数（/stats），优先于 started_at 兜底
    pub uptime_s: Option<f64>,
}

fn finite_non_neg(v: &serde_json::Value, key: &str) -> Option<f64> {
    v.get(key)
        .and_then(|x| x.as_f64())
        .filter(|n| n.is_finite() && *n >= 0.0)
}

fn unit_ratio(v: &serde_json::Value, key: &str) -> Option<f64> {
    finite_non_neg(v, key).map(|n| n.clamp(0.0, 1.0))
}

/// 解析 radiance `/stats` JSON 快照为 LiveMetrics。
/// 注：radiance 2.14 的 /metrics 累计计数器只在请求结束时一次性累加，
/// 推理进行中会冻结为 0、结束瞬间会因包含 prefix cache 命中而爆出假峰值，
/// 因此优先采用 /stats 实时上报的 prefill_tps / decode_tps。
pub(crate) fn parse_stats_metrics(v: &serde_json::Value) -> LiveMetrics {
    let running = v.get("running").and_then(|x| x.as_u64());
    let waiting = v.get("waiting").and_then(|x| x.as_u64());
    let in_flight = v
        .get("in_flight")
        .and_then(|x| x.as_u64())
        .unwrap_or_else(|| running.unwrap_or(0).saturating_add(waiting.unwrap_or(0)));
    LiveMetrics {
        online: true,
        decode_tps: finite_non_neg(v, "decode_tps"),
        prefill_tps: finite_non_neg(v, "prefill_tps"),
        in_flight,
        running,
        waiting,
        kv_util: unit_ratio(v, "kv_util"),
        kv_tokens_used: v.get("kv_tokens_used").and_then(|x| x.as_u64()),
        kv_tokens_total: v.get("kv_tokens_total").and_then(|x| x.as_u64()),
        prefix_hit_rate: unit_ratio(v, "prefix_hit_rate"),
        draft_accept: unit_ratio(v, "draft_accept"),
        last_request_at: None,
        uptime_s: finite_non_neg(v, "uptime_s"),
    }
}

/// 实时指标：radiance 优先取 /stats（实时 tps、running/waiting、KV 占用、缓存/草稿命中率、uptime）；
/// 仅当 /stats 缺失 tps 字段时才回退 /metrics 累计计数器差分。
/// llama 取 /slots 的在飞任务数（llama 不暴露解码速度，tps 留空）。
pub async fn fetch_live_metrics(mgr: &ServerManager) -> LiveMetrics {
    let base = base_url_from(mgr);
    let Ok(client) = reqwest::Client::builder()
        .timeout(Duration::from_secs(3))
        .build()
    else {
        return LiveMetrics::default();
    };
    let mut metrics = LiveMetrics::default();
    // /stats：在线 + 实时 tps + 在飞/排队 + KV/命中率 + uptime（llama 无此端点）
    if let Ok(r) = client.get(format!("{base}/stats")).send().await {
        if r.status().is_success() {
            if let Ok(v) = r.json::<serde_json::Value>().await {
                metrics = parse_stats_metrics(&v);
            }
        }
    }
    // 兜底：仅当 /stats 未提供 prefill_tps / decode_tps 时才用 /metrics 累计计数器差分
    let need_tps_fallback = metrics.decode_tps.is_none() && metrics.prefill_tps.is_none();
    if need_tps_fallback {
        if let Ok(r) = client.get(format!("{base}/metrics")).send().await {
            if r.status().is_success() {
                if let Ok(text) = r.text().await {
                    if let (Some(prompt), Some(generation)) = (
                        parse_prometheus_counter(&text, "vllm:prompt_tokens_total"),
                        parse_prometheus_counter(&text, "vllm:generation_tokens_total"),
                    ) {
                        let now = now_ms() as f64 / 1000.0;
                        let mut update_prev = true;
                        if let Some(prev) = mgr.metrics_prev() {
                            let dt = now - prev.at;
                            let monotonic = prompt >= prev.prompt && generation >= prev.generation;
                            if monotonic && dt >= 0.5 {
                                metrics.decode_tps = Some((generation - prev.generation) / dt);
                                metrics.prefill_tps = Some((prompt - prev.prompt) / dt);
                                metrics.online = true;
                            } else if monotonic && dt >= 0.0 {
                                // 窗口过短：保留旧基线，避免高频/并发轮询把差分窗口吞掉
                                update_prev = false;
                            }
                        }
                        if update_prev {
                            mgr.set_metrics_prev(Some(crate::server::MetricsSample {
                                at: now,
                                prompt,
                                generation,
                            }));
                        }
                    }
                }
            }
        }
    }
    if metrics.online {
        return metrics;
    }
    // 兜底：/history 的 live.models 在飞任务（旧路径，仅在 /stats、/metrics 均不可用时）
    if let Ok(r) = client.get(format!("{base}/history")).send().await {
        if r.status().is_success() {
            if let Ok(v) = r.json::<serde_json::Value>().await {
                let in_flight = v
                    .get("live")
                    .and_then(|l| l.get("models"))
                    .and_then(|m| m.as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|m| m.get("in_flight").and_then(|x| x.as_u64()))
                            .sum()
                    })
                    .unwrap_or(0);
                return LiveMetrics {
                    online: true,
                    in_flight,
                    ..Default::default()
                };
            }
        }
    }
    if let Ok(r) = client.get(format!("{base}/slots")).send().await {
        if r.status().is_success() {
            if let Ok(v) = r.json::<serde_json::Value>().await {
                let in_flight = v
                    .as_array()
                    .map(|arr| {
                        arr.iter()
                            .filter(|s| {
                                s.get("is_processing")
                                    .and_then(|x| x.as_bool())
                                    .unwrap_or(false)
                            })
                            .count() as u64
                    })
                    .unwrap_or(0);
                return LiveMetrics {
                    online: true,
                    in_flight,
                    ..Default::default()
                };
            }
        }
    }
    LiveMetrics::default()
}

/// 解析 Prometheus 文本中某计数器的首个样本值（带或不带标签）。
/// 仅匹配 `name ` 或 `name{...} ` 开头的样本行，跳过同前缀的其他指标与注释行。
fn parse_prometheus_counter(text: &str, name: &str) -> Option<f64> {
    for line in text.lines() {
        let rest = match line.strip_prefix(name) {
            Some(r) if r.starts_with(' ') || r.starts_with('{') => r,
            _ => continue,
        };
        let value = rest.rsplit(' ').next()?;
        return value.trim().parse::<f64>().ok();
    }
    None
}

#[derive(Serialize, Clone, Debug)]
pub struct BenchResult {
    pub id: String,
    pub timestamp: i64,
    pub model: String,
    pub finish_reason: String,
    pub prompt_tokens: u64,
    pub predicted_n: u64,
    pub ttft_ms: f64,
    pub prefill_tps: f64,
    pub decode_tps: f64,
    pub draft_n: u64,
    pub draft_n_accepted: u64,
    pub total_ms: f64,
    pub preview: String,
    /// 测速时生效的配置快照（引擎、后端、ctx、层数等），使 A/B 对比可归因
    pub config_summary: String,
}

#[derive(Serialize, Clone, Debug)]
pub struct TuneStatus {
    pub home_dir: String,
    pub files: Vec<String>,
    pub total_rows: usize,
}

#[derive(Serialize, Clone, Debug)]
pub struct ProcMemInfo {
    pub pid: u32,
    pub uid: u32,
    pub name: String,
    pub cmdline: String,
    pub rss_bytes: u64,
    pub holds_kfd: bool,
    pub is_engine: bool,
    pub protected: bool,
}

#[derive(Serialize, Clone, Debug)]
pub struct MemoryReport {
    pub mem_total: u64,
    pub mem_free: u64,
    pub mem_available: u64,
    pub mem_used: u64,
    pub buffers: u64,
    pub cached: u64,
    pub sreclaimable: u64,
    pub swap_total: u64,
    pub swap_used: u64,
    pub kfd_pids: Vec<u32>,
    pub top_procs: Vec<ProcMemInfo>,
    pub gpus: Vec<crate::models::GpuInfo>,
    pub has_pkexec: bool,
}

fn is_protected_proc(name: &str) -> bool {
    matches!(
        name,
        "systemd"
            | "kwin_wayland"
            | "kwin_x11"
            | "plasmashell"
            | "Xorg"
            | "Xwayland"
            | "dbus-daemon"
            | "dbus-broker"
            | "pipewire"
            | "wireplumber"
            | "sddm"
            | "radctl"
            | "WebKitWebProces"
            | "WebKitNetworkPr"
    )
}

fn read_kfd_pids() -> Vec<u32> {
    let mut out = Vec::new();
    let Ok(entries) = std::fs::read_dir("/sys/class/kfd/kfd/proc") else {
        return out;
    };
    for e in entries.flatten() {
        if let Ok(pid) = e.file_name().to_string_lossy().parse::<u32>() {
            out.push(pid);
        }
    }
    out.sort();
    out
}

fn read_proc_uid(pid: u32) -> Option<u32> {
    let status = std::fs::read_to_string(format!("/proc/{pid}/status")).ok()?;
    for line in status.lines() {
        if let Some(rest) = line.strip_prefix("Uid:") {
            return rest.split_whitespace().next()?.parse::<u32>().ok();
        }
    }
    None
}

fn read_proc_rss_bytes(pid: u32) -> u64 {
    let Ok(statm) = std::fs::read_to_string(format!("/proc/{pid}/statm")) else {
        return 0;
    };
    let pages = statm
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(0);
    pages * 4096
}

/// 解析 /proc/meminfo 为字节值（两处内存快照共用，避免重复解析逻辑）。
#[derive(Default)]
struct MeminfoValues {
    mem_total: u64,
    mem_free: u64,
    mem_available: u64,
    buffers: u64,
    cached: u64,
    sreclaimable: u64,
    swap_total: u64,
    swap_free: u64,
}

fn parse_meminfo(text: &str) -> MeminfoValues {
    let mut v = MeminfoValues::default();
    for line in text.lines() {
        let mut parts = line.split_whitespace();
        let Some(k) = parts.next() else { continue };
        let Some(val) = parts.next().and_then(|s| s.parse::<u64>().ok()) else {
            continue;
        };
        let b = val * 1024;
        match k {
            "MemTotal:" => v.mem_total = b,
            "MemFree:" => v.mem_free = b,
            "MemAvailable:" => v.mem_available = b,
            "Buffers:" => v.buffers = b,
            "Cached:" => v.cached = b,
            "SReclaimable:" => v.sreclaimable = b,
            "SwapTotal:" => v.swap_total = b,
            "SwapFree:" => v.swap_free = b,
            _ => {}
        }
    }
    v
}

pub fn inspect_memory() -> MemoryReport {
    let m = parse_meminfo(&std::fs::read_to_string("/proc/meminfo").unwrap_or_default());
    let mem_total = m.mem_total;
    let mem_free = m.mem_free;
    let mem_available = m.mem_available;
    let buffers = m.buffers;
    let cached = m.cached;
    let sreclaimable = m.sreclaimable;
    let swap_total = m.swap_total;
    let swap_free = m.swap_free;

    let kfd_pids = read_kfd_pids();
    let kfd_set: std::collections::HashSet<u32> = kfd_pids.iter().copied().collect();
    let my_uid = unsafe { libc::getuid() };
    let my_pid = std::process::id();

    let mut procs = Vec::new();
    if let Ok(entries) = std::fs::read_dir("/proc") {
        for e in entries.flatten() {
            let Ok(pid) = e.file_name().to_string_lossy().parse::<u32>() else {
                continue;
            };
            let rss_bytes = read_proc_rss_bytes(pid);
            let holds_kfd = kfd_set.contains(&pid);
            if rss_bytes < 32 * 1024 * 1024 && !holds_kfd {
                continue;
            }
            let uid = read_proc_uid(pid).unwrap_or(0);
            let name = std::fs::read_to_string(format!("/proc/{pid}/comm"))
                .map(|s| s.trim().to_string())
                .unwrap_or_default();
            let exe_name = std::fs::read_link(format!("/proc/{pid}/exe"))
                .ok()
                .and_then(|p| p.file_name().map(|n| n.to_string_lossy().to_string()))
                .unwrap_or_default();
            let clean_exe = exe_name.strip_suffix(" (deleted)").unwrap_or(&exe_name);
            let is_engine = matches!(clean_exe, "radiance" | "radiance-kvmem-server" | "llama-server");
            let cmdline = std::fs::read(format!("/proc/{pid}/cmdline"))
                .ok()
                .map(|b| {
                    String::from_utf8_lossy(&b)
                        .replace('\0', " ")
                        .trim()
                        .chars()
                        .take(120)
                        .collect::<String>()
                })
                .unwrap_or_default();
            let protected = pid <= 1
                || pid == my_pid
                || uid != my_uid
                || is_protected_proc(&name);
            procs.push(ProcMemInfo {
                pid,
                uid,
                name: if clean_exe.is_empty() { name } else { clean_exe.to_string() },
                cmdline,
                rss_bytes,
                holds_kfd,
                is_engine,
                protected,
            });
        }
    }
    procs.sort_by(|a, b| {
        (b.holds_kfd, b.is_engine, b.rss_bytes).cmp(&(a.holds_kfd, a.is_engine, a.rss_bytes))
    });
    procs.truncate(12);

    MemoryReport {
        mem_total,
        mem_free,
        mem_available,
        mem_used: mem_total.saturating_sub(mem_available),
        buffers,
        cached,
        sreclaimable,
        swap_total,
        swap_used: swap_total.saturating_sub(swap_free),
        kfd_pids,
        top_procs: procs,
        gpus: crate::models::detect_gpus(),
        has_pkexec: find_tool("pkexec").is_some(),
    }
}

pub async fn terminate_user_process(pid: u32) -> Result<String, String> {
    if pid <= 1 || pid == std::process::id() {
        return Err("拒绝结束系统关键进程或 radctl 自身".into());
    }
    let my_uid = unsafe { libc::getuid() };
    let uid = read_proc_uid(pid).ok_or_else(|| format!("进程 {pid} 不存在"))?;
    if uid != my_uid {
        return Err(format!("拒绝结束其他用户的进程 (pid {pid})"));
    }
    let comm = std::fs::read_to_string(format!("/proc/{pid}/comm"))
        .map(|s| s.trim().to_string())
        .unwrap_or_default();
    if is_protected_proc(&comm) {
        return Err(format!("进程 {comm} ({pid}) 属于受保护桌面/系统组件，已阻止结束"));
    }
    let rc = unsafe { libc::kill(pid as i32, 15) };
    if rc != 0 {
        return Err(format!("向 pid {pid} 发送 SIGTERM 失败"));
    }
    for _ in 0..15 {
        tokio::time::sleep(Duration::from_millis(100)).await;
        if unsafe { libc::kill(pid as i32, 0) } != 0 {
            return Ok(format!("已优雅结束进程 {comm} (pid {pid})"));
        }
    }
    Ok(format!("已向 {comm} (pid {pid}) 发送 SIGTERM，等待退出中"))
}

pub async fn drop_page_caches() -> Result<String, String> {
    let pkexec = find_tool("pkexec")
        .ok_or_else(|| "未找到 pkexec，请在终端执行: sync && echo 3 | sudo tee /proc/sys/vm/drop_caches".to_string())?;
    let out = TCommand::new(pkexec)
        .args(["sh", "-c", "sync && echo 3 > /proc/sys/vm/drop_caches"])
        .output()
        .await
        .map_err(|e| format!("执行 pkexec 失败: {e}"))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(if err.is_empty() {
            "用户取消了授权或清理失败".into()
        } else {
            err
        });
    }
    Ok("已清空系统页面缓存（drop_caches=3）".into())
}

pub async fn flush_swap_safe() -> Result<String, String> {
    let rep = inspect_memory();
    let safety = 2 * 1024 * 1024 * 1024u64;
    if rep.swap_used == 0 {
        return Ok("当前未使用 Swap，无需回刷".into());
    }
    if rep.mem_available <= rep.swap_used.saturating_add(safety) {
        return Err(format!(
            "可用内存不足以安全回刷 Swap（可用 {:.1} GiB，Swap 已用 {:.1} GiB，需至少多出 2 GiB 余量）",
            rep.mem_available as f64 / 1073741824.0,
            rep.swap_used as f64 / 1073741824.0
        ));
    }
    let pkexec = find_tool("pkexec")
        .ok_or_else(|| "未找到 pkexec，请在终端执行: sudo swapoff -a && sudo swapon -a".to_string())?;
    let out = TCommand::new(pkexec)
        .args(["sh", "-c", "swapoff -a && swapon -a"])
        .output()
        .await
        .map_err(|e| format!("执行 pkexec 失败: {e}"))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(if err.is_empty() {
            "用户取消了授权或 Swap 回刷失败".into()
        } else {
            err
        });
    }
    Ok("已完成 Swap 回刷，内存页已回到物理 RAM".into())
}

fn read_first_line(p: &str) -> Option<String> {
    std::fs::read_to_string(p)
        .ok()
        .and_then(|s| s.lines().next().map(|l| l.trim().to_string()))
}

pub fn system_snapshot() -> SystemSnapshot {
    let m = parse_meminfo(&std::fs::read_to_string("/proc/meminfo").unwrap_or_default());
    let mem_total = m.mem_total;
    let mem_available = m.mem_available;
    let swap_total = m.swap_total;
    let swap_free = m.swap_free;
    let mut lim = libc::rlimit {
        rlim_cur: 0,
        rlim_max: 0,
    };
    let memlock_bytes = unsafe {
        if libc::getrlimit(libc::RLIMIT_MEMLOCK, &mut lim) == 0 && lim.rlim_cur != libc::RLIM_INFINITY
        {
            Some(lim.rlim_cur)
        } else {
            None
        }
    };
    SystemSnapshot {
        mem_total,
        mem_available,
        swap_total,
        swap_used: swap_total.saturating_sub(swap_free),
        cpu_governor: read_first_line("/sys/devices/system/cpu/cpu0/cpufreq/scaling_governor"),
        cpu_epp: read_first_line("/sys/devices/system/cpu/cpu0/cpufreq/energy_performance_preference"),
        memlock_bytes,
    }
}

pub fn user_radiance_home() -> PathBuf {
    let home = std::env::var("HOME").unwrap_or_else(|_| "/tmp".into());
    PathBuf::from(home).join(".local/share/radiance-home")
}

pub fn tune_status() -> TuneStatus {
    let mut files = Vec::new();
    let mut total_rows = 0usize;
    let home = user_radiance_home();
    for dir in [home.join("tune"), PathBuf::from("/usr/share/radiance/tune")] {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for e in entries.flatten() {
            let p = e.path();
            if p.extension().and_then(|x| x.to_str()) == Some("tune") {
                if let Ok(txt) = std::fs::read_to_string(&p) {
                    let rows = txt
                        .lines()
                        .filter(|l| {
                            let t = l.trim();
                            !t.is_empty() && !t.starts_with('#')
                        })
                        .count();
                    total_rows += rows;
                }
                files.push(p.display().to_string());
            }
        }
    }
    TuneStatus {
        home_dir: home.display().to_string(),
        files,
        total_rows,
    }
}

pub fn check_environment(bin: &str) -> Vec<EnvCheckItem> {
    let snap = system_snapshot();
    let tune = tune_status();
    let kfd_ok = Path::new("/dev/kfd").exists();
    let rad_info = find_tool("rad-info");
    let rad_tune = find_tool("rad-tune");
    let kdialog = find_tool("kdialog").or_else(|| find_tool("zenity"));
    let settings = crate::models::load_settings();
    let llama_bin = if Path::new(&settings.llama.binary).exists() {
        Some(settings.llama.binary.clone())
    } else {
        find_tool("llama-server")
    };
    let vk_icd_ok = Path::new("/usr/share/vulkan/icd.d").is_dir()
        && std::fs::read_dir("/usr/share/vulkan/icd.d")
            .map(|mut rd| rd.next().is_some())
            .unwrap_or(false);
    let gpus = crate::models::detect_gpus();
    let gpu_summary = if gpus.is_empty() {
        "未检测到 AMD GPU".to_string()
    } else {
        gpus.iter()
            .map(|g| {
                format!(
                    "GPU{} {} ({})",
                    g.index,
                    g.gfx.as_deref().unwrap_or("?"),
                    g.arch_family
                )
            })
            .collect::<Vec<_>>()
            .join(" · ")
    };

    vec![
        EnvCheckItem {
            key: "amd-gpus".into(),
            label: "已识别 AMD 显卡".into(),
            ok: !gpus.is_empty(),
            value: gpu_summary,
            hint: if gpus.iter().any(|g| !g.radiance_native) {
                Some("含非 RDNA4 显卡：推荐用 llama-server (Vulkan/ROCm) 运行 .gguf 模型".into())
            } else {
                None
            },
        },
        EnvCheckItem {
            key: "radiance".into(),
            label: "radiance 主程序".into(),
            ok: Path::new(bin).exists(),
            value: bin.to_string(),
            hint: if Path::new(bin).exists() { None } else { Some("RDNA4 显卡可安装 radiance-inference；其他 AMD 显卡可用 llama-server".into()) },
        },
        EnvCheckItem {
            key: "llama-server".into(),
            label: "llama-server (通用)".into(),
            ok: llama_bin.is_some(),
            value: llama_bin.clone().unwrap_or_else(|| "未安装".into()),
            hint: if llama_bin.is_some() {
                None
            } else {
                Some("支持全部 AMD 显卡（RDNA1–4、APU、CDNA）与任意 GGUF：yay -S llama.cpp-vulkan".into())
            },
        },
        EnvCheckItem {
            key: "vulkan".into(),
            label: "Vulkan ICD 驱动".into(),
            ok: vk_icd_ok,
            value: if vk_icd_ok { "已就绪".into() } else { "未找到 ICD".into() },
            hint: if vk_icd_ok { None } else { Some("安装 vulkan-radeon / mesa-vulkan-drivers".into()) },
        },
        EnvCheckItem {
            key: "rad-info".into(),
            label: "rad-info 元信息工具".into(),
            ok: rad_info.is_some(),
            value: rad_info.unwrap_or_else(|| "未找到".into()),
            hint: None,
        },
        EnvCheckItem {
            key: "rad-tune".into(),
            label: "rad-tune 调优工具".into(),
            ok: rad_tune.is_some(),
            value: rad_tune.unwrap_or_else(|| "未找到".into()),
            hint: None,
        },
        EnvCheckItem {
            key: "kfd".into(),
            label: "AMD 计算设备 /dev/kfd".into(),
            ok: kfd_ok,
            value: if kfd_ok { "已就绪".into() } else { "缺失".into() },
            hint: if kfd_ok { None } else { Some("ROCm 需 /dev/kfd；Vulkan 可直接走 /dev/dri/renderD*".into()) },
        },
        EnvCheckItem {
            key: "picker".into(),
            label: "原生文件选择器".into(),
            ok: kdialog.is_some(),
            value: kdialog.unwrap_or_else(|| "未找到（仍可目录扫描）".into()),
            hint: None,
        },
        EnvCheckItem {
            key: "cpu-epp".into(),
            label: "CPU 调频偏好 (EPP)".into(),
            ok: snap.cpu_epp.as_deref() == Some("performance"),
            value: snap
                .cpu_epp
                .clone()
                .unwrap_or_else(|| snap.cpu_governor.clone().unwrap_or_else(|| "未知".into())),
            hint: if snap.cpu_epp.as_deref() == Some("performance") {
                None
            } else {
                Some("echo performance | sudo tee /sys/devices/system/cpu/cpu*/cpufreq/energy_performance_preference".into())
            },
        },
        EnvCheckItem {
            key: "memlock".into(),
            label: "memlock 限制".into(),
            ok: snap.memlock_bytes.is_none(),
            value: match snap.memlock_bytes {
                None => "unlimited".into(),
                Some(b) => format!("{:.1} MiB", b as f64 / 1048576.0),
            },
            hint: snap
                .memlock_bytes
                .map(|_| "较低的 memlock 限制可能影响锁定内存页，可在 limits.d 或 systemd 中放开".into()),
        },
        EnvCheckItem {
            key: "tune".into(),
            label: "rad-tune 调优缓存".into(),
            ok: tune.total_rows > 0,
            value: if tune.total_rows > 0 {
                format!("{} 组 ({} 文件)", tune.total_rows, tune.files.len())
            } else {
                "尚未调优".into()
            },
            hint: if tune.total_rows > 0 {
                None
            } else {
                Some("运行一键 rad-tune 可针对本机 gfx 架构选出最快核函数".into())
            },
        },
    ]
}

fn parse_size_bytes(s: &str) -> Option<u64> {
    let mut parts = s.split_whitespace();
    let num: f64 = parts.next()?.parse().ok()?;
    let unit = parts.next()?.to_ascii_uppercase();
    let mult = match unit.as_str() {
        "B" => 1.0,
        "KIB" => 1024.0,
        "MIB" => 1024.0 * 1024.0,
        "GIB" => 1024.0 * 1024.0 * 1024.0,
        "KB" => 1e3,
        "MB" => 1e6,
        "GB" => 1e9,
        _ => return None,
    };
    Some((num * mult) as u64)
}

fn parse_vram_label(raw: &str, label: &str) -> Option<u64> {
    for line in raw.lines() {
        let t = line.trim();
        if let Some(rest) = t.strip_prefix(label) {
            let trimmed = rest.trim();
            let mut ws = trimmed.split_whitespace();
            if let (Some(n), Some(u)) = (ws.next(), ws.next()) {
                return parse_size_bytes(&format!("{n} {u}"));
            }
        }
    }
    None
}

fn parse_kv_tokens(s: &str) -> Option<u64> {
    let lower = s.to_ascii_lowercase();
    let idx = lower.find(" tokens")?;
    let prefix = lower[..idx].trim();
    prefix.split_whitespace().last()?.replace(',', "").parse().ok()
}

pub fn parse_vram_budget(raw: &str, kv_value: Option<&str>) -> VramBudgetSummary {
    let total_bytes = parse_vram_label(raw, "card total").unwrap_or(0);
    let held = parse_vram_label(raw, "already held").unwrap_or(0);
    let arena = parse_vram_label(raw, "activation arena").unwrap_or(0);
    let staging = parse_vram_label(raw, "step staging").unwrap_or(0);
    let queues = parse_vram_label(raw, "hardware queues").unwrap_or(0);
    let drift = parse_vram_label(raw, "driver drift").unwrap_or(0);
    let weights_bytes = parse_vram_label(raw, "vram_weights")
        .or_else(|| parse_vram_label(raw, "static weights"))
        .unwrap_or(0);
    let kv_bytes = parse_vram_label(raw, "vram_kv")
        .or_else(|| parse_vram_label(raw, "kv cache"))
        .unwrap_or(0);
    let unclaimed = parse_vram_label(raw, "unclaimed").unwrap_or(0);
    let kv_tokens = kv_value.and_then(parse_kv_tokens);

    let mut segments = Vec::new();
    for (label, bytes, color) in [
        ("静态权重", weights_bytes, "#4f8cff"),
        ("KV 缓存", kv_bytes, "#34d399"),
        ("激活缓冲", arena, "#f59e0b"),
        ("桌面/驱动已占", held, "#f87171"),
        ("队列/staging", staging + queues + drift, "#a78bfa"),
        ("预留/空闲", unclaimed, "#334155"),
    ] {
        if bytes > 0 {
            segments.push(VramSegment {
                label: label.into(),
                bytes,
                color: color.into(),
            });
        }
    }

    VramBudgetSummary {
        total_bytes,
        kv_tokens,
        kv_bytes,
        weights_bytes,
        segments,
        raw_text: raw.to_string(),
    }
}

fn base_url_from(mgr: &ServerManager) -> String {
    let h = mgr.health_url();
    h.strip_suffix("/health").unwrap_or(&h).to_string()
}

pub async fn fetch_runtime_diagnostics(mgr: &ServerManager) -> RuntimeDiagnostics {
    let base = base_url_from(mgr);
    let Ok(client) = reqwest::Client::builder()
        .timeout(Duration::from_secs(3))
        .build()
    else {
        return RuntimeDiagnostics {
            online: false,
            vram: None,
            kv_value: None,
            findings: serde_json::json!([]),
            fleet: serde_json::Value::Null,
            models: serde_json::Value::Null,
        };
    };

    let models_json: serde_json::Value = match client.get(format!("{base}/v1/models")).send().await {
        Ok(r) if r.status().is_success() => r.json().await.unwrap_or(serde_json::Value::Null),
        _ => serde_json::Value::Null,
    };
    let diag = client
        .get(format!("{base}/diagnostics"))
        .send()
        .await
        .ok()
        .filter(|r| r.status().is_success());
    let Some(resp) = diag else {
        return fetch_llama_diagnostics(&client, &base, models_json).await;
    };
    let djson: serde_json::Value = resp.json().await.unwrap_or(serde_json::Value::Null);
    let fleet_json: serde_json::Value = match client.get(format!("{base}/admin/fleet")).send().await {
        Ok(r) if r.status().is_success() => r.json().await.unwrap_or(serde_json::Value::Null),
        _ => serde_json::Value::Null,
    };

    let mut vram_why = None::<String>;
    let mut kv_value = None::<String>;
    if let Some(arr) = djson.get("derived").and_then(|v| v.as_array()) {
        for item in arr {
            match item.get("topic").and_then(|t| t.as_str()) {
                Some("vram split") => {
                    vram_why = item.get("why").and_then(|w| w.as_str()).map(String::from);
                }
                Some("kv cache") => {
                    kv_value = item.get("value").and_then(|v| v.as_str()).map(String::from);
                }
                _ => {}
            }
        }
    }
    let vram = vram_why.as_deref().map(|raw| parse_vram_budget(raw, kv_value.as_deref()));
    let findings = djson
        .get("findings")
        .cloned()
        .unwrap_or_else(|| serde_json::json!([]));

    RuntimeDiagnostics {
        online: true,
        vram,
        kv_value,
        findings,
        fleet: fleet_json,
        models: models_json,
    }
}

/// llama-server 无 /diagnostics 时，用 /props 与 /slots 构造替代诊断：
/// 取模型别名、每槽上下文容量与槽位数，合成显存摘要与一条信息型 finding。
async fn fetch_llama_diagnostics(
    client: &reqwest::Client,
    base: &str,
    models_json: serde_json::Value,
) -> RuntimeDiagnostics {
    let get_json = async |path: &str| -> serde_json::Value {
        match client.get(format!("{base}{path}")).send().await {
            Ok(r) if r.status().is_success() => r.json().await.unwrap_or(serde_json::Value::Null),
            _ => serde_json::Value::Null,
        }
    };
    let props = get_json("/props").await;
    let slots = get_json("/slots").await;
    let online = !models_json.is_null() || !props.is_null();
    if !online {
        return RuntimeDiagnostics {
            online: false,
            vram: None,
            kv_value: None,
            findings: serde_json::json!([]),
            fleet: serde_json::Value::Null,
            models: models_json,
        };
    }
    let alias = props
        .get("model_alias")
        .or_else(|| props.get("model"))
        .and_then(|v| v.as_str())
        .map(String::from);
    let total_slots = props.get("total_slots").and_then(|v| v.as_u64());
    let first_slot = slots.as_array().and_then(|a| a.first().cloned());
    let slot_ctx = first_slot.as_ref().and_then(|s| s.get("n_ctx")).and_then(|v| v.as_u64());
    let props_ctx = props.get("n_ctx").and_then(|v| v.as_u64());
    let n_ctx = slot_ctx.or(props_ctx);
    let mut raw_lines = vec!["llama-server 诊断（/props + /slots 替代 /diagnostics）".to_string()];
    if let Some(a) = &alias {
        raw_lines.push(format!("模型: {a}"));
    }
    if let Some(c) = n_ctx {
        raw_lines.push(format!("每槽上下文容量: {c} tokens"));
    }
    if let Some(t) = total_slots {
        raw_lines.push(format!("槽位数: {t}"));
    }
    let raw_text = raw_lines.join("\n");
    let vram = Some(VramBudgetSummary {
        total_bytes: 0,
        kv_tokens: n_ctx,
        kv_bytes: 0,
        weights_bytes: 0,
        segments: vec![],
        raw_text: raw_text.clone(),
    });
    RuntimeDiagnostics {
        online: true,
        vram,
        kv_value: n_ctx.map(|c| format!("{c} tokens")),
        findings: serde_json::json!([{
            "id": "llama-server-diag",
            "topic": "llama-server",
            "severity": "info",
            "what": "该引擎不暴露 /diagnostics，已用 /props 与 /slots 构造替代诊断",
            "message": raw_text,
            "suggestion": null,
        }]),
        fleet: serde_json::Value::Null,
        models: models_json,
    }
}

/// 确保用户可写的 `~/.local/share/radiance-home` 存在并软链系统资源。
pub fn ensure_user_radiance_home() -> Result<PathBuf, String> {
    let dir = user_radiance_home();
    std::fs::create_dir_all(dir.join("tune"))
        .map_err(|e| format!("创建 {} 失败: {e}", dir.display()))?;
    let sys = Path::new("/usr/share/radiance");
    if sys.is_dir() {
        let entries = std::fs::read_dir(sys).map_err(|e| format!("读取 /usr/share/radiance 失败: {e}"))?;
        for e in entries.flatten() {
            let name = e.file_name();
            if name == "tune" {
                continue;
            }
            let dst = dir.join(&name);
            if !dst.exists() {
                #[cfg(unix)]
                let _ = std::os::unix::fs::symlink(e.path(), &dst);
            }
        }
    }
    Ok(dir)
}

static TUNE_RUNNING: AtomicBool = AtomicBool::new(false);

struct TuneGuard;
impl Drop for TuneGuard {
    fn drop(&mut self) {
        TUNE_RUNNING.store(false, Ordering::SeqCst);
    }
}

pub async fn run_rad_tune(
    app: AppHandle,
    mgr: Arc<ServerManager>,
    model_path: String,
    max_ctx: u64,
    max_tok: u64,
    kv_dtype: String,
) -> Result<TuneStatus, String> {
    if TUNE_RUNNING
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return Err("已有 rad-tune 任务正在运行，请等待完成".into());
    }
    let _guard = TuneGuard;

    let tune_bin = find_tool("rad-tune").ok_or_else(|| "未找到 rad-tune".to_string())?;
    if !Path::new(&model_path).exists() {
        return Err(format!("模型文件不存在: {model_path}"));
    }

    // 停掉正在运行的 radiance 以释放显存
    let _ = app.emit(
        "tune-log",
        serde_json::json!({ "t": now_ms(), "text": "正在停止 radiance 以释放显存…" }),
    );
    let _ = mgr.stop(app.clone()).await;

    let home = ensure_user_radiance_home()?;
    // rad-tune 的 --kv-cache-dtype 当前支持 bf16 或 i8
    let eff_kv = if kv_dtype == "bf16" { "bf16" } else { "i8" };
    let args = vec![
        "--home".to_string(),
        home.display().to_string(),
        "-m".to_string(),
        model_path,
        "--max-tok".to_string(),
        max_tok.to_string(),
        "--max-seqs".to_string(),
        "1".to_string(),
        "--max-ctx".to_string(),
        max_ctx.to_string(),
        "--kv-cache-dtype".to_string(),
        eff_kv.to_string(),
        "--num-speculative-tokens".to_string(),
        "auto".to_string(),
    ];
    let _ = app.emit(
        "tune-log",
        serde_json::json!({ "t": now_ms(), "text": format!("$ {tune_bin} {}", args.join(" ")) }),
    );

    let mut child = TCommand::new(&tune_bin)
        .args(&args)
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .map_err(|e| format!("启动 rad-tune 失败: {e}"))?;

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let app1 = app.clone();
    let t1 = stdout.map(|s| {
        tokio::spawn(async move {
            let mut lines = BufReader::new(s).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let _ = app1.emit("tune-log", serde_json::json!({ "t": now_ms(), "text": line }));
            }
        })
    });
    let app2 = app.clone();
    let t2 = stderr.map(|s| {
        tokio::spawn(async move {
            let mut lines = BufReader::new(s).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let _ = app2.emit("tune-log", serde_json::json!({ "t": now_ms(), "text": line }));
            }
        })
    });

    let status = child
        .wait()
        .await
        .map_err(|e| format!("等待 rad-tune 结束失败: {e}"))?;
    if let Some(h) = t1 {
        let _ = h.await;
    }
    if let Some(h) = t2 {
        let _ = h.await;
    }

    let ok = status.success();
    let st = tune_status();
    let _ = app.emit(
        "tune-done",
        serde_json::json!({ "ok": ok, "exit_code": status.code().unwrap_or(-1), "status": st }),
    );
    if !ok {
        return Err(format!("rad-tune 失败 (exit {})", status.code().unwrap_or(-1)));
    }
    Ok(st)
}

pub async fn run_quick_bench(
    mgr: &ServerManager,
    model_id: String,
    prompt: String,
    max_tokens: u64,
    temperature: f64,
    config_summary: String,
) -> Result<BenchResult, String> {
    let base = base_url_from(mgr);
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(120))
        .build()
        .map_err(|e| e.to_string())?;
    let body = serde_json::json!({
        "model": model_id,
        "messages": [{"role": "user", "content": prompt}],
        "max_tokens": max_tokens,
        "temperature": temperature,
    });
    let resp = client
        .post(format!("{base}/v1/chat/completions"))
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("请求失败: {e}"))?;
    if !resp.status().is_success() {
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        return Err(format!("HTTP {status}: {text}"));
    }
    let j: serde_json::Value = resp.json().await.map_err(|e| format!("解析响应失败: {e}"))?;
    let timings = j.get("timings").unwrap_or(&serde_json::Value::Null);
    let usage = j.get("usage").unwrap_or(&serde_json::Value::Null);
    let choice = j
        .get("choices")
        .and_then(|c| c.as_array())
        .and_then(|a| a.first())
        .unwrap_or(&serde_json::Value::Null);
    let content = choice
        .get("message")
        .and_then(|m| m.get("content"))
        .and_then(|c| c.as_str())
        .unwrap_or("");
    let reasoning = choice
        .get("message")
        .and_then(|m| m.get("reasoning_content"))
        .and_then(|c| c.as_str())
        .unwrap_or("");
    let preview = if !content.trim().is_empty() {
        content.chars().take(120).collect()
    } else {
        format!("[思考] {}", reasoning.chars().take(100).collect::<String>())
    };

    Ok(BenchResult {
        id: j.get("id").and_then(|v| v.as_str()).unwrap_or("").into(),
        timestamp: now_ms(),
        model: model_id,
        finish_reason: choice
            .get("finish_reason")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .into(),
        prompt_tokens: usage.get("prompt_tokens").and_then(|v| v.as_u64()).unwrap_or(0),
        predicted_n: timings
            .get("predicted_n")
            .or_else(|| usage.get("completion_tokens"))
            .and_then(|v| v.as_u64())
            .unwrap_or(0),
        ttft_ms: timings
            .get("ttft_ms")
            .or_else(|| timings.get("prompt_ms"))
            .and_then(|v| v.as_f64())
            .unwrap_or(0.0),
        prefill_tps: timings.get("prompt_per_second").and_then(|v| v.as_f64()).unwrap_or_else(|| {
            let n = timings.get("prompt_n").and_then(|v| v.as_f64()).unwrap_or(0.0);
            let ms = timings.get("prompt_ms").and_then(|v| v.as_f64()).unwrap_or(0.0);
            if ms > 0.0 { n / (ms / 1000.0) } else { 0.0 }
        }),
        decode_tps: timings
            .get("predicted_per_second")
            .and_then(|v| v.as_f64())
            .unwrap_or_else(|| {
                let n = timings.get("predicted_n").and_then(|v| v.as_f64()).unwrap_or(0.0);
                let ms = timings.get("predicted_ms").and_then(|v| v.as_f64()).unwrap_or(0.0);
                if ms > 0.0 { n / (ms / 1000.0) } else { 0.0 }
            }),
        draft_n: timings.get("draft_n").and_then(|v| v.as_u64()).unwrap_or(0),
        draft_n_accepted: timings
            .get("draft_n_accepted")
            .and_then(|v| v.as_u64())
            .unwrap_or(0),
        total_ms: timings
            .get("total_ms")
            .and_then(|v| v.as_f64())
            .unwrap_or_else(|| {
                let p = timings.get("prompt_ms").and_then(|v| v.as_f64()).unwrap_or(0.0);
                let d = timings.get("predicted_ms").and_then(|v| v.as_f64()).unwrap_or(0.0);
                p + d
            }),
        preview,
        config_summary,
    })
}

pub fn sync_opencode_config(
    mgr: &ServerManager,
    model_id: &str,
    display_name: &str,
    context_limit: u64,
    output_limit: u64,
    has_image: bool,
    reasoning_efforts: Vec<String>,
) -> Result<String, String> {
    let home = std::env::var("HOME").unwrap_or_else(|_| "/tmp".into());
    let path = PathBuf::from(home).join(".config/opencode/opencode.json");
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建 OpenCode 配置目录失败: {e}"))?;
    }

    let mut root: serde_json::Value = if path.exists() {
        let txt = std::fs::read_to_string(&path).map_err(|e| format!("读取 opencode.json 失败: {e}"))?;
        let ts = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let bak = path.with_extension(format!("json.bak-{ts}"));
        let _ = std::fs::copy(&path, &bak);
        serde_json::from_str(&txt).unwrap_or_else(|_| serde_json::json!({}))
    } else {
        serde_json::json!({})
    };

    if !root.is_object() {
        root = serde_json::json!({});
    }
    let obj = root.as_object_mut().unwrap();
    obj.entry("$schema")
        .or_insert_with(|| serde_json::json!("https://opencode.ai/config.json"));

    let base_url = format!("{}/v1", base_url_from(mgr));
    let mut input_mods = vec!["text"];
    if has_image {
        input_mods.push("image");
    }
    let mut caps = serde_json::json!({
        "tools": true,
        "input": input_mods,
        "output": ["text"],
    });
    if !reasoning_efforts.is_empty() {
        caps["reasoning"] = serde_json::json!({
            "supported": true,
            "effort": reasoning_efforts,
        });
    }

    let providers = obj
        .entry("providers")
        .or_insert_with(|| serde_json::json!({}));
    if !providers.is_object() {
        *providers = serde_json::json!({});
    }
    let pmap = providers.as_object_mut().unwrap();
    let rad = pmap
        .entry("radiance")
        .or_insert_with(|| serde_json::json!({}));
    if !rad.is_object() {
        *rad = serde_json::json!({});
    }
    let rm = rad.as_object_mut().unwrap();
    rm.insert("name".into(), serde_json::json!("Radiance (Local)"));
    rm.insert(
        "package".into(),
        serde_json::json!("@opencode/ai/providers/openai-compatible"),
    );
    rm.insert(
        "settings".into(),
        serde_json::json!({ "baseURL": base_url, "apiKey": "local" }),
    );
    let models = rm.entry("models").or_insert_with(|| serde_json::json!({}));
    if !models.is_object() {
        *models = serde_json::json!({});
    }
    models.as_object_mut().unwrap().insert(
        model_id.to_string(),
        serde_json::json!({
            "name": display_name,
            "limit": {
                "context": context_limit,
                "output": output_limit,
            },
            "capabilities": caps,
        }),
    );

    let out = serde_json::to_string_pretty(&root).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, out).map_err(|e| format!("写入临时文件失败: {e}"))?;
    std::fs::rename(&tmp, &path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("覆盖 opencode.json 失败: {e}")
    })?;
    Ok(path.display().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_vram_budget_extracts_segments_and_tokens() {
        let raw = "\
  card total          15.92 GiB
  already held         1.65 GiB   measured
  driver drift        16.00 MiB
  activation arena   594.14 MiB
  step staging        83.70 MiB
  hardware queues    266.08 MiB
  vram_weights        11.95 GiB
  vram_kv              1.29 GiB
  unclaimed           96.91 MiB
";
        let sum = parse_vram_budget(raw, Some("1.29 GiB a card: 71892 tokens, 0.9 sessions at 81920"));
        assert_eq!(sum.kv_tokens, Some(71892));
        assert!(sum.total_bytes > 15_000_000_000);
        assert!(sum.weights_bytes > 11_000_000_000);
        assert!(sum.kv_bytes > 1_200_000_000);
        assert_eq!(sum.segments.len(), 6);
    }

    #[test]
    fn parse_stats_metrics_extracts_live_fields() {
        let v = serde_json::json!({
            "uptime_s": 2813,
            "in_flight": 2,
            "running": 1,
            "waiting": 1,
            "kv_util": 0.9903,
            "kv_tokens_used": 259616,
            "kv_tokens_total": 262160,
            "prefix_hit_rate": 0.9556,
            "draft_accept": 0.3917,
            "prefill_tps": 1707.84,
            "decode_tps": 0.0
        });
        let m = parse_stats_metrics(&v);
        assert!(m.online);
        assert_eq!(m.decode_tps, Some(0.0));
        assert_eq!(m.prefill_tps, Some(1707.84));
        assert_eq!(m.in_flight, 2);
        assert_eq!(m.running, Some(1));
        assert_eq!(m.waiting, Some(1));
        assert_eq!(m.kv_tokens_used, Some(259616));
        assert_eq!(m.kv_tokens_total, Some(262160));
        assert!((m.kv_util.unwrap() - 0.9903).abs() < 1e-6);
        assert!((m.prefix_hit_rate.unwrap() - 0.9556).abs() < 1e-6);
        assert!((m.draft_accept.unwrap() - 0.3917).abs() < 1e-6);
        assert_eq!(m.uptime_s, Some(2813.0));
    }

    #[test]
    fn parse_stats_metrics_clamps_ratios_and_ignores_invalid() {
        let v = serde_json::json!({
            "running": 1,
            "waiting": 2,
            "kv_util": 1.5,
            "prefix_hit_rate": -0.2,
            "prefill_tps": -10.0,
        });
        let m = parse_stats_metrics(&v);
        assert_eq!(m.in_flight, 3);
        assert_eq!(m.kv_util, Some(1.0));
        assert_eq!(m.prefix_hit_rate, None);
        assert_eq!(m.prefill_tps, None);
        assert_eq!(m.decode_tps, None);
    }

    #[test]
    fn parse_prometheus_counter_matches_labeled_and_plain_samples() {
        let text = "# HELP vllm:prompt_tokens_total Prompt tokens processed.\n\
            # TYPE vllm:prompt_tokens_total counter\n\
            vllm:prompt_tokens_total_x{model_name=\"glimmer\"} 999\n\
            vllm:prompt_tokens_total{model_name=\"glimmer\",engine=\"0\"} 28505492\n\
            vllm:generation_tokens_total 126245\n";
        assert_eq!(
            parse_prometheus_counter(text, "vllm:prompt_tokens_total"),
            Some(28505492.0)
        );
        assert_eq!(
            parse_prometheus_counter(text, "vllm:generation_tokens_total"),
            Some(126245.0)
        );
        assert_eq!(parse_prometheus_counter(text, "vllm:missing_total"), None);
    }
}
