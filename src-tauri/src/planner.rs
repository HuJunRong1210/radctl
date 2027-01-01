//! 硬件自适应配参规划器（类 Strata）：
//! 根据目标模型大小/架构/格式、本机 AMD GPU（VRAM/GTT/架构/多卡/ReBAR）与系统 RAM，
//! 自动评估兼容性并生成可直接套用的 standard / llama-server 推荐参数。

use crate::models::{GpuInfo, ModelPreset};
use serde::{Deserialize, Serialize};

const GIB: u64 = 1024 * 1024 * 1024;
const MIB: u64 = 1024 * 1024;

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct PlanInput {
    pub file_size: u64,
    /// "rad" | "gguf"
    pub format_kind: String,
    pub architecture: Option<String>,
    pub n_layers: Option<u64>,
    pub n_ctx_train: Option<u64>,
    pub n_expert: Option<u64>,
    pub has_vision: bool,
    pub draft_arch: Option<String>,
    /// "auto" | "standard" | "llama"
    #[serde(default)]
    pub preferred_engine: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
pub struct LlamaPlanPatch {
    /// "vulkan" | "rocm" | "cpu"
    pub backend: String,
    pub ctx_size: u64,
    pub n_gpu_layers: i32,
    pub split_mode: String,
    pub tensor_split: String,
    pub cache_type_k: String,
    pub cache_type_v: String,
    pub flash_attn: bool,
    pub batch_size: u32,
    pub ubatch_size: u32,
}

#[derive(Serialize, Clone, Debug)]
pub struct FitScores {
    /// 内存/显存适配度 (0..=100)
    pub fit: u8,
    /// 预估解码速度得分 (0..=100)
    pub speed: u8,
    /// 估算模型能力/量化质量分 (0..=100)
    pub quality: u8,
    /// 推荐上下文长度得分 (0..=100)
    pub context: u8,
    /// 加权综合分 (0..=100)
    pub total: u8,
}

#[derive(Serialize, Clone, Debug)]
pub struct FitPlan {
    /// excellent | tiered | disk_tiered | multi_gpu | apu_unified | tight | incompatible
    pub verdict: String,
    pub verdict_label: String,
    /// "standard" | "llama"
    pub recommended_engine: String,
    pub recommended_llama_backend: Option<String>,
    pub reason: String,
    pub est_vram_bytes: u64,
    pub est_ram_bytes: u64,
    pub recommended_ctx: u64,
    /// 理论估算解码速度 (tok/s)，仅供参考
    pub est_tps: Option<f64>,
    pub scores: FitScores,
    pub selected_gpu_indices: Vec<u32>,
    pub notes: Vec<String>,
    pub standard_preset: Option<ModelPreset>,
    pub llama_patch: Option<LlamaPlanPatch>,
}

/// 依据显卡代际/型号估算单卡显存带宽（GB/s），用于速度相对估算。
fn estimate_gpu_bw_gbps(g: &GpuInfo) -> f64 {
    if g.is_apu {
        // 统一内存 APU（如 Strix Halo ~256 GB/s，常规 DDR5 双通道 ~90 GB/s）
        if g.vram_total + g.gtt_total >= 48 * GIB {
            return 256.0;
        }
        return 96.0;
    }
    let name = g.name.to_ascii_lowercase();
    let vram_gib = g.vram_total as f64 / GIB as f64;
    match g.arch_family.as_str() {
        "RDNA4" => {
            if name.contains("9070") || name.contains("r9700") || vram_gib >= 15.0 {
                640.0
            } else {
                320.0
            }
        }
        "RDNA3" => {
            if name.contains("7900 xtx") || vram_gib >= 22.0 {
                960.0
            } else if name.contains("7900") || vram_gib >= 18.0 {
                800.0
            } else if vram_gib >= 15.0 {
                624.0
            } else {
                432.0
            }
        }
        "RDNA2" => {
            if vram_gib >= 15.0 {
                512.0
            } else if vram_gib >= 11.0 {
                384.0
            } else {
                256.0
            }
        }
        "CDNA" | "CDNA2" | "CDNA3" => 1600.0,
        _ => 320.0,
    }
}

#[allow(clippy::too_many_arguments)]
fn compute_scores_and_tps(
    input: &PlanInput,
    verdict: &str,
    engine: &str,
    eff_gpus: &[GpuInfo],
    rec_ctx: u64,
    active_gib: f64,
    is_qwen4_exp: bool,
    is_moe: bool,
    n_gpu_layers: Option<i32>,
    n_layers: Option<u64>,
) -> (Option<f64>, FitScores) {
    let fit_score: u8 = match verdict {
        "excellent" => 96,
        "multi_gpu" => 92,
        "apu_unified" => 88,
        "disk_tiered" => 82,
        "tiered" => 74,
        "tight" => 52,
        _ => 18,
    };

    // 活跃权重量估算（GB）
    let active_bytes_gib = if is_qwen4_exp {
        // ~3B/35B 激活 + 共享主干
        (active_gib * 0.24).max(1.8)
    } else if is_moe {
        (active_gib * 0.28).max(1.8)
    } else {
        active_gib.max(1.0)
    };

    // 多卡时不能线性求和：跨卡需经 PCIe 交换激活，按主卡全速、其余卡打折建模。
    let total_bw: f64 = if eff_gpus.is_empty() {
        48.0
    } else if eff_gpus.len() == 1 {
        estimate_gpu_bw_gbps(&eff_gpus[0])
    } else {
        let mut bw = estimate_gpu_bw_gbps(&eff_gpus[0]);
        for g in &eff_gpus[1..] {
            // 有链路数据时按 PCIe 带宽折算（32 GB/s 约为全速），否则默认 0.55
            // link_speed 为字符串（如 "8.0 GT/s"），取首个数值 × 链路宽度折算为 GB/s
            let link_gbps: Option<f64> = g.link_speed.as_ref().and_then(|s| {
                let num: String = s
                    .chars()
                    .take_while(|c| c.is_ascii_digit() || *c == '.')
                    .collect();
                num.parse::<f64>().ok().map(|v| v * g.link_width.unwrap_or(0) as f64)
            });
            let link_factor = match link_gbps {
                // v 为 GT/s × 链路宽度；16 GT/s × 16 宽为全速参考（256），折算恒落在 [0.4, 1.0]。
                Some(v) if v > 0.0 => (v / 256.0).clamp(0.4, 1.0),
                _ => 0.55,
            };
            bw += estimate_gpu_bw_gbps(g) * link_factor;
        }
        bw
    };

    let has_draft = input.draft_arch.as_deref().map(|s| !s.is_empty()).unwrap_or(false);
    let est_tps = if verdict == "incompatible" {
        None
    } else if eff_gpus.is_empty() || n_gpu_layers == Some(0) {
        Some(((48.0 / active_bytes_gib) * 0.65).clamp(0.5, 45.0))
    } else {
        let engine_eff = match engine {
            "standard" => {
                let base = if is_qwen4_exp { 0.72 } else { 0.62 };
                if has_draft { base * 1.95 } else { base }
            }
            _ => 0.58, // llama-server
        };
        let offload_factor = match (n_gpu_layers, n_layers) {
            (Some(ngl), Some(nl)) if ngl > 0 && nl > 0 && (ngl as u64) < nl => {
                let ratio = (ngl as f64 / nl as f64).clamp(0.1, 1.0);
                ratio * ratio * 0.85 + 0.15
            }
            _ => match verdict {
                // NVMe 读 n-gram 表实测约 3–7 GB/s，相对 GPU 带宽远低于 0.86
                "disk_tiered" => 0.45,
                "tiered" => 0.58,
                "tight" => 0.68,
                _ => 1.0,
            },
        };
        let raw = (total_bw / active_bytes_gib) * engine_eff * offload_factor;
        Some((raw.clamp(1.0, 500.0) * 10.0).round() / 10.0)
    };

    let speed_score: u8 = match est_tps {
        None => 0,
        Some(t) => {
            // 5 t/s -> ~25, 30 t/s -> ~55, 100 t/s -> ~78, 250+ t/s -> 95+
            let s = (t.max(1.0).ln() / 320.0_f64.ln()) * 98.0;
            s.round().clamp(5.0, 99.0) as u8
        }
    };

    // 质量分：综合模型有效规模（扣除 n-gram 查表后仍保留 MoE 能力奖励）
    let model_gib = input.file_size as f64 / GIB as f64;
    let q_base: f64 = if is_qwen4_exp {
        90.0
    } else if is_moe && model_gib >= 24.0 {
        86.0
    } else if is_moe && model_gib >= 14.0 {
        80.0
    } else if model_gib >= 20.0 {
        85.0
    } else if model_gib >= 12.0 {
        78.0
    } else if model_gib >= 7.0 {
        68.0
    } else if model_gib >= 4.0 {
        58.0
    } else {
        48.0
    };
    let quality_score = (q_base + if input.has_vision { 3.0 } else { 0.0 })
        .round()
        .clamp(35.0, 98.0) as u8;

    let context_score: u8 = if rec_ctx >= 262_144 {
        98
    } else if rec_ctx >= 131_072 {
        90
    } else if rec_ctx >= 65_536 {
        80
    } else if rec_ctx >= 32_768 {
        68
    } else if rec_ctx >= 16_384 {
        55
    } else {
        40
    };

    let total = (fit_score as f64 * 0.40
        + speed_score as f64 * 0.25
        + quality_score as f64 * 0.25
        + context_score as f64 * 0.10)
        .round()
        .clamp(0.0, 100.0) as u8;

    (
        est_tps,
        FitScores {
            fit: fit_score,
            speed: speed_score,
            quality: quality_score,
            context: context_score,
            total,
        },
    )
}

/// 若未显式选择卡，且同时存在独立显卡与核显，则自动过滤掉小显存核显。
pub fn pick_effective_gpus(gpus: &[GpuInfo], selected_indices: &[u32]) -> Vec<GpuInfo> {
    if gpus.is_empty() {
        return Vec::new();
    }
    if !selected_indices.is_empty() {
        let filtered: Vec<GpuInfo> = gpus
            .iter()
            .filter(|g| selected_indices.contains(&g.index))
            .cloned()
            .collect();
        if !filtered.is_empty() {
            return filtered;
        }
        // 显式选择全部不命中时不再静默回退全部独显：返回空，交由上层按无 GPU 处理。
        return Vec::new();
    }
    let dgpu: Vec<GpuInfo> = gpus.iter().filter(|g| !g.is_apu).cloned().collect();
    if !dgpu.is_empty() {
        return dgpu;
    }
    // 纯核显 / APU（如 Strix Halo）
    gpus.to_vec()
}

pub fn effective_gpu_mem_bytes(g: &GpuInfo, sys_mem_total: u64) -> u64 {
    if g.is_apu {
        // 统一内存 APU：可安全使用的内存取 (VRAM + GTT) 与 (系统内存 * 0.78) 的较小值
        let pool = g.vram_total.saturating_add(g.gtt_total);
        let safe_sys = if sys_mem_total > 0 {
            (sys_mem_total as f64 * 0.78) as u64
        } else {
            pool
        };
        // 池为 0（VRAM 与 GTT 均未上报）时不再按系统内存兜底，避免高估可用显存
        pool.min(safe_sys)
    } else {
        g.vram_total
    }
}

fn compute_tensor_split(gpus: &[GpuInfo], sys_mem_total: u64) -> String {
    if gpus.len() < 2 {
        return String::new();
    }
    let weights: Vec<f64> = gpus
        .iter()
        .map(|g| (effective_gpu_mem_bytes(g, sys_mem_total) as f64).max(1.0))
        .collect();
    let total: f64 = weights.iter().sum();
    if total <= 0.0 {
        return String::new();
    }
    // 若所有卡显存几乎一致（差 <1%），留空由引擎均分
    let max_w = weights.iter().fold(0.0_f64, |a, &w| a.max(w));
    let min_w = weights.iter().fold(f64::INFINITY, |a, &w| a.min(w));
    if max_w - min_w < max_w * 0.01 {
        return String::new();
    }
    // 最大余数法：先取整，再按小数余数从大到小补足，使百分比之和恒为 100
    let mut shares: Vec<u64> = weights
        .iter()
        .map(|w| ((w / total) * 100.0).floor() as u64)
        .collect();
    let mut remainder: i64 = 100 - shares.iter().sum::<u64>() as i64;
    let mut order: Vec<usize> = (0..weights.len()).collect();
    order.sort_by(|&a, &b| {
        let ra = (weights[a] / total) * 100.0 - shares[a] as f64;
        let rb = (weights[b] / total) * 100.0 - shares[b] as f64;
        rb.partial_cmp(&ra).unwrap_or(std::cmp::Ordering::Equal)
    });
    let mut idx = 0;
    while remainder > 0 && !order.is_empty() {
        shares[order[idx % order.len()]] += 1;
        remainder -= 1;
        idx += 1;
    }
    shares.iter().map(|v| v.to_string()).collect::<Vec<_>>().join(",")
}

fn best_llama_backend(gpus: &[GpuInfo]) -> String {
    if gpus.is_empty() {
        return "cpu".into();
    }
    // 若全部为 RDNA3 / RDNA4 / CDNA，优先 ROCm；混合或 RDNA2/RDNA1/APU/Vega 优先 Vulkan
    let all_rocm_strong = gpus.iter().all(|g| {
        matches!(
            g.arch_family.as_str(),
            "RDNA4" | "RDNA3" | "CDNA1" | "CDNA2" | "CDNA3" | "CDNA4"
        )
    });
    if all_rocm_strong {
        "rocm".into()
    } else {
        "vulkan".into()
    }
}

/// 每 token 的 KV 占用字节数：2(K+V) × 层数 × 隐藏维(按典型 4096 估算) × 每元素字节数。
/// 用于按真实 KV 预算反推上下文上限，避免固定档位推荐本身就 OOM。
fn kv_bytes_per_token(n_layers: u64, kv_dtype: &str) -> u64 {
    let bpe: u64 = match kv_dtype {
        "f16" => 2,
        "f32" => 4,
        "q8_0" | "i8" | "q4_0" | "i4r" => 1, // 4-bit 打包后约 0.5 字节/元素，取 1 保守
        _ => 2,
    };
    2 * n_layers.max(1) * 4096 * bpe
}

/// 在 KV 预算与训练上限内取最大档位上下文：先按预算算可容纳 token，再与 n_ctx_train 求 min。
fn ctx_by_kv_budget(budget_bytes: u64, n_layers: u64, kv_dtype: &str, train_ctx: u64) -> u64 {
    let per = kv_bytes_per_token(n_layers, kv_dtype).max(1);
    let cap = (budget_bytes / per).min(train_ctx);
    // 预算或训练上限不足一个最小档位时不强行抬到 4096（会 OOM 或超训练上限），如实返回上限本身。
    if cap < 4096 {
        return cap;
    }
    round_ctx_down(cap)
}

fn round_ctx_down(tokens: u64) -> u64 {
    const TIERS: [u64; 10] = [
        4096, 8192, 16384, 32768, 65536, 71680, 98304, 131072, 204800, 262144,
    ];
    let mut best = 4096;
    for t in TIERS {
        if t <= tokens {
            best = t;
        }
    }
    best
}

fn calc_headroom_mib(mem_total: u64) -> u64 {
    let gib = mem_total / GIB;
    if gib <= 16 {
        2048
    } else if gib <= 24 {
        3072
    } else {
        4096
    }
}

fn calc_gpu_headroom_mib(single_vram: u64) -> u64 {
    if single_vram <= 8 * GIB {
        256
    } else if single_vram <= 12 * GIB {
        192
    } else if single_vram <= 16 * GIB {
        96
    } else {
        256
    }
}

/// 生成硬件自适应配置方案。
pub fn plan_model_fit(
    input: &PlanInput,
    all_gpus: &[GpuInfo],
    selected_indices: &[u32],
    mem_total: u64,
    mem_available: u64,
) -> FitPlan {
    let eff_gpus = pick_effective_gpus(all_gpus, selected_indices);
    let gpu_indices: Vec<u32> = eff_gpus.iter().map(|g| g.index).collect();
    let total_gpu_mem: u64 = eff_gpus
        .iter()
        .map(|g| effective_gpu_mem_bytes(g, mem_total))
        .sum();
    let any_apu = eff_gpus.iter().any(|g| g.is_apu);
    let all_rdna4 = !eff_gpus.is_empty() && eff_gpus.iter().all(|g| g.radiance_native);
    let is_multi = eff_gpus.len() >= 2;
    let min_gpu_vram = eff_gpus
        .iter()
        .map(|g| effective_gpu_mem_bytes(g, mem_total))
        .min()
        .unwrap_or(0);

    let arch = input.architecture.as_deref().unwrap_or("").to_ascii_lowercase();
    let is_qwen4_exp = arch == "qwen4exp" || arch.contains("qwen4");
    let is_moe = input.n_expert.unwrap_or(0) > 0 || is_qwen4_exp;

    let mut notes = Vec::new();
    for g in &eff_gpus {
        if !g.is_apu && !g.rebar_on {
            notes.push(format!(
                "GPU{} ({}) 未开启 Resizable BAR，建议在 BIOS 开启以提升大模型加载与分层性能。",
                g.index, g.name
            ));
        }
        if let Some(hint) = &g.rocm_override_hint {
            notes.push(format!(
                "GPU{} ({}) 如使用 ROCm 后端遇到兼容问题，可尝试设置 HSA_OVERRIDE_GFX_VERSION={hint}。",
                g.index, g.gfx.as_deref().unwrap_or("unknown")
            ));
        }
    }

    let pref = input.preferred_engine.as_deref().unwrap_or("auto");
    let llama_backend = best_llama_backend(&eff_gpus);
    let sys_usable_ram = if mem_available > 2 * GIB {
        mem_available.saturating_sub(2 * GIB)
    } else if mem_total > 4 * GIB {
        mem_total.saturating_sub(4 * GIB)
    } else {
        mem_total / 2
    };
    let host_headroom_mib = calc_headroom_mib(mem_total);
    let gpu_headroom_mib = calc_gpu_headroom_mib(min_gpu_vram);

    // GGUF 路径（通用全 AMD 显卡，走 llama-server）。
    // .rad 容器只能走标准 radiance：即使偏好为 llama，也落到下面的 .rad 分支，
    // 不再返回可套用的 llama patch，避免把 .rad 绑进 llama-server。
    if input.format_kind == "gguf" {
        // KV 类型先按显存规模定，再按真实 KV 字节预算反推上下文上限
        let kv_type = if total_gpu_mem >= 24 * GIB {
            "f16"
        } else if total_gpu_mem >= 12 * GIB {
            "q8_0"
        } else {
            "q4_0"
        };
        let layers = input.n_layers.unwrap_or(32).max(1);
        let kv_reserve = kv_bytes_per_token(layers, kv_type) * 16_384; // 至少预留 16K 上下文的 KV
        let avail_for_weights = total_gpu_mem.saturating_sub(kv_reserve + (gpu_headroom_mib * MIB));
        let model_sz = input.file_size;
        let max_train = input.n_ctx_train.unwrap_or(131072).max(4096);

        let (n_gpu_layers, est_vram, est_ram, ctx_target, verdict, verdict_label, reason) =
            if eff_gpus.is_empty() {
                let ctx = round_ctx_down(16384.min(max_train));
                let fits_ram = model_sz + 2 * GIB <= mem_total;
                (
                    0,
                    0,
                    model_sz + 2 * GIB,
                    ctx,
                    if fits_ram { "tiered" } else { "tight" }.to_string(),
                    if fits_ram { "纯 CPU 推理" } else { "内存偏紧 (CPU)" }.to_string(),
                    "未检测到 AMD GPU，将回退到 CPU 推理模式。".to_string(),
                )
            } else if model_sz <= avail_for_weights {
                // 剩余显存全部用作 KV 预算，按 dtype 字节数反推可容纳上下文
                let kv_budget = avail_for_weights.saturating_sub(model_sz);
                let rec_ctx = ctx_by_kv_budget(kv_budget, layers, kv_type, max_train);
                let (v, lbl, r) = if any_apu {
                    (
                        "apu_unified",
                        "APU 统一内存运行",
                        format!(
                            "模型 {:.1} GiB 可直接常驻统一内存（有效池 {:.1} GiB），推荐 {} 后端。",
                            model_sz as f64 / GIB as f64,
                            total_gpu_mem as f64 / GIB as f64,
                            llama_backend.to_uppercase()
                        ),
                    )
                } else if is_multi {
                    (
                        "multi_gpu",
                        "多卡并行运行",
                        format!(
                            "模型 {:.1} GiB 可完整装入 {} 张卡（合计 {:.1} GiB 显存），自动按显存比例切分。",
                            model_sz as f64 / GIB as f64,
                            eff_gpus.len(),
                            total_gpu_mem as f64 / GIB as f64
                        ),
                    )
                } else {
                    (
                        "excellent",
                        "纯显存高速运行",
                        format!(
                            "模型 {:.1} GiB 可全部卸载到显存（{:.1} GiB），推荐 {} 后端。",
                            model_sz as f64 / GIB as f64,
                            total_gpu_mem as f64 / GIB as f64,
                            llama_backend.to_uppercase()
                        ),
                    )
                };
                (
                    -1,
                    model_sz.saturating_add(kv_bytes_per_token(layers, kv_type) * rec_ctx),
                    GIB,
                    rec_ctx,
                    v.to_string(),
                    lbl.to_string(),
                    r,
                )
            } else if model_sz <= avail_for_weights.saturating_add(sys_usable_ram) {
                let layers = input.n_layers.unwrap_or(32).max(1);
                let per_layer = (model_sz / layers).max(1);
                let ngl = (avail_for_weights / per_layer).min(layers.saturating_sub(1)) as i32;
                let spill = model_sz.saturating_sub((ngl as u64) * per_layer);
                let kv_budget = avail_for_weights.saturating_sub((ngl.max(0) as u64) * per_layer);
                let ctx = ctx_by_kv_budget(kv_budget.max(256 * MIB), layers, kv_type, max_train);
                (
                    ngl.max(1),
                    (ngl as u64) * per_layer + kv_reserve / 2,
                    spill + GIB,
                    ctx,
                    "tiered".to_string(),
                    "GPU + RAM 分层卸载".to_string(),
                    format!(
                        "显存不足以全量容纳 {:.1} GiB 模型，自动卸载 {}/{} 层至 GPU，其余放系统 RAM。",
                        model_sz as f64 / GIB as f64,
                        ngl.max(1),
                        layers
                    ),
                )
            } else {
                let ctx = round_ctx_down(8192.min(max_train));
                notes.push("建议选择更低量化版本（如 IQ3_M / IQ4_XS / Q4_K_M）或启用更多显卡。".into());
                (
                    0,
                    0,
                    model_sz,
                    ctx,
                    "tight".to_string(),
                    "显存与内存均偏紧".to_string(),
                    format!(
                        "模型 {:.1} GiB 超过可用显存 ({:.1} GiB) + 可用内存 ({:.1} GiB) 之和，可能触发 Swap 或 OOM。",
                        model_sz as f64 / GIB as f64,
                        total_gpu_mem as f64 / GIB as f64,
                        sys_usable_ram as f64 / GIB as f64
                    ),
                )
            };

        let tensor_split = compute_tensor_split(&eff_gpus, mem_total);

        if llama_backend == "vulkan" && !eff_gpus.is_empty() {
            notes.push(format!(
                "当前卡 ({}) 优先推荐使用 Vulkan 后端，免折腾 ROCm 架构覆盖且跨代兼容性最好。",
                eff_gpus[0].arch_family
            ));
        }

        let is_q4 = arch == "qwen4exp" || arch.contains("qwen4");
        let is_m = input.n_expert.unwrap_or(0) > 0 || is_q4;
        let model_gib_ll = input.file_size as f64 / GIB as f64;
        let (est_tps, scores) = compute_scores_and_tps(
            input,
            &verdict,
            "llama",
            &eff_gpus,
            ctx_target,
            model_gib_ll,
            is_q4,
            is_m,
            Some(n_gpu_layers),
            input.n_layers,
        );

        return FitPlan {
            verdict,
            verdict_label,
            recommended_engine: "llama".into(),
            recommended_llama_backend: Some(llama_backend.clone()),
            reason,
            est_vram_bytes: est_vram,
            est_ram_bytes: est_ram,
            recommended_ctx: ctx_target,
            est_tps,
            scores,
            selected_gpu_indices: gpu_indices,
            notes,
            standard_preset: None,
            llama_patch: Some(LlamaPlanPatch {
                backend: llama_backend,
                ctx_size: ctx_target,
                n_gpu_layers,
                split_mode: if is_multi { "layer".into() } else { "none".into() },
                tensor_split,
                cache_type_k: kv_type.into(),
                cache_type_v: kv_type.into(),
                flash_attn: true,
                batch_size: if total_gpu_mem >= 16 * GIB { 2048 } else { 1024 },
                ubatch_size: if total_gpu_mem >= 16 * GIB { 512 } else { 256 },
            }),
        };
    }

    // ---------- .rad 路径（radiance） ----------
    if pref == "llama" {
        notes.push(".rad 容器仅受 radiance 支持，不能直接由 llama-server 加载；已按标准模式规划，请下载对应 GGUF 版本改用 llama-server。".into());
    }
    if !eff_gpus.is_empty() && !all_rdna4 {
        notes.push(
            "检测到非 RDNA4 AMD 显卡：radiance 主力针对 gfx1200/gfx1201 优化。若启动报错或缺少核函数，建议在「模型库」选择对应的 .gguf 模型改用 llama-server（Vulkan/ROCm）。".into(),
        );
    }

    let total_vram_gib = total_gpu_mem as f64 / GIB as f64;
    let mem_total_gib = mem_total as f64 / GIB as f64;

    // Qwen4-35B-A3B 类似大 MoE（含 ~19 GiB PLE n-gram 表）
    let model_gib = input.file_size as f64 / GIB as f64;
    // 大 MoE（专家数 >= 64 且体积 >= 28 GiB）才按含 PLE n-gram 表处理；无上限，避免 64 GiB 旗舰漏判
    let has_large_ngram =
        is_qwen4_exp || (is_moe && model_gib >= 28.0 && input.n_expert.unwrap_or(0) >= 64);
    let active_no_ngram_gib = if has_large_ngram {
        (model_gib - 19.0).max(10.0)
    } else {
        model_gib
    };

    let (verdict, verdict_label, reason, rec_ctx, kv_dtype, state_dtype, placement, ngram_placement, host_pool_mib, prefix_cache_mib, est_vram_bytes, est_ram_bytes) =
        if eff_gpus.is_empty() {
            (
                "incompatible",
                "需要 AMD GPU",
                "radiance 引擎需要 AMD GPU (/dev/kfd)；当前未检测到显卡。".into(),
                8192,
                "i8",
                "f32",
                "all_vram",
                None,
                0,
                0,
                input.file_size,
                4 * GIB,
            )
        } else if has_large_ngram {
            // 大 MoE + n-gram 查表（如 Qwen4-35B-A3B）
            let ngram_disk = total_vram_gib + mem_total_gib < model_gib + 12.0;
            let ngram_pos = if ngram_disk { "disk" } else { "ram" };
            let host_pool = if total_vram_gib >= active_no_ngram_gib + 4.0 {
                0
            } else if mem_total_gib <= 16.5 {
                3584
            } else if mem_total_gib <= 24.5 {
                5120
            } else {
                8192
            };
            let ctx = if total_vram_gib >= 30.0 {
                262144
            } else if total_vram_gib >= 15.0 {
                131072
            } else if total_vram_gib >= 11.0 {
                65536
            } else {
                32768
            }
            .min(input.n_ctx_train.unwrap_or(262_144));
            let (v, lbl) = if is_multi && total_vram_gib >= active_no_ngram_gib + 4.0 {
                ("multi_gpu", "多卡并行 + 分层")
            } else if ngram_disk {
                ("disk_tiered", "VRAM+RAM+NVMe 分层")
            } else {
                ("tiered", "VRAM+RAM 分层运行")
            };
            (
                v,
                lbl,
                format!(
                    "检测到带大 n-gram 表的 MoE 模型 ({model_gib:.1} GiB)，推荐 placement=expert_tiered + ngram={ngram_pos}，{host_pool} MiB 冷专家 RAM 池。"
                ),
                round_ctx_down(ctx),
                "i4r",
                "f32", // qwen4exp_fp8.so 强制 f32 state
                "expert_tiered",
                Some(ngram_pos.to_string()),
                host_pool,
                0,
                total_gpu_mem.saturating_sub(gpu_headroom_mib * MIB),
                (host_pool + 2048) * MIB,
            )
        } else if active_no_ngram_gib + 2.0 <= total_vram_gib {
            let surplus = total_vram_gib - active_no_ngram_gib;
            let ctx = if surplus >= 12.0 {
                262144
            } else if surplus >= 6.0 {
                131072
            } else if surplus >= 2.5 {
                71680
            } else {
                32768
            }
            .min(input.n_ctx_train.unwrap_or(262144));
            let prefix_mib = if mem_total_gib >= 15.0 && surplus >= 2.0 {
                2048
            } else {
                0
            };
            let (v, lbl) = if any_apu {
                ("apu_unified", "APU 统一内存运行")
            } else if is_multi {
                ("multi_gpu", "多卡并行高速运行")
            } else {
                ("excellent", "纯显存高速运行")
            };
            (
                v,
                lbl,
                format!(
                    "模型 {model_gib:.1} GiB 可完整常驻显存（{total_vram_gib:.1} GiB），建议上下文 {}K。",
                    round_ctx_down(ctx) / 1024
                ),
                round_ctx_down(ctx),
                if surplus >= 6.0 { "i8" } else { "i4r" },
                if is_qwen4_exp { "f32" } else { "f16" },
                "all_vram",
                None,
                0,
                prefix_mib,
                input.file_size.saturating_add(1536 * MIB),
                (prefix_mib + 1024) * MIB,
            )
        } else if active_no_ngram_gib <= total_vram_gib + (sys_usable_ram as f64 / GIB as f64) {
            let spill_mib = (((active_no_ngram_gib - total_vram_gib + 1.5).max(1.0)) * 1024.0) as u64;
            let host_pool = spill_mib.min(((mem_total_gib - 3.0).max(1.0) * 1024.0) as u64);
            (
                "tiered",
                "VRAM + RAM 分层运行",
                format!(
                    "显存 ({total_vram_gib:.1} GiB) 不足以全量装入 {model_gib:.1} GiB，自动启用 {} + {host_pool} MiB RAM 池。",
                    if is_moe { "expert_tiered" } else { "layer_offload" }
                ),
                round_ctx_down(
                    (if total_vram_gib >= 12.0 { 65536 } else { 32768 }).min(input.n_ctx_train.unwrap_or(262_144)),
                ),
                "i4r",
                if is_qwen4_exp { "f32" } else { "f16" },
                if is_moe { "expert_tiered" } else { "layer_offload" },
                None,
                host_pool,
                0,
                total_gpu_mem.saturating_sub(gpu_headroom_mib * MIB),
                (host_pool + 1536) * MIB,
            )
        } else {
            notes.push("该模型体积超过本机显存 + 系统内存总和，建议选择更小的量化或改用多卡。".into());
            (
                "tight",
                "显存与内存均偏紧",
                format!(
                    "模型 {model_gib:.1} GiB 超过可用显存 ({total_vram_gib:.1} GiB) + 系统 RAM ({mem_total_gib:.1} GiB)。"
                ),
                16384,
                "i4r",
                if is_qwen4_exp { "f32" } else { "f16" },
                if is_moe { "expert_tiered" } else { "layer_offload" },
                Some("disk".into()),
                3584,
                0,
                total_gpu_mem.saturating_sub(gpu_headroom_mib * MIB),
                4 * GIB,
            )
        };

    if is_qwen4_exp {
        notes.push("qwen4exp 架构需要 state-cache-dtype: f32（fp8 插件不支持 f16 recurrent state）。".into());
    }
    let tp = if is_multi { eff_gpus.len() as u64 } else { 1 };
    let cards_opt = if !selected_indices.is_empty() || is_multi {
        Some(gpu_indices.clone())
    } else {
        None
    };

    let standard_preset = ModelPreset {
        kv_cache_dtype: Some(kv_dtype.to_string()),
        state_cache_dtype: Some(state_dtype.to_string()),
        max_model_len: Some(rec_ctx),
        max_num_batched_tokens: Some(if is_qwen4_exp {
            256
        } else if total_vram_gib >= 24.0 {
            1024
        } else {
            512
        }),
        max_num_seqs: Some(1),
        embedding_placement: Some(if total_vram_gib >= 32.0 { "vram" } else { "ram" }.into()),
        vision_tower_placement: if input.has_vision {
            Some(if total_vram_gib >= 32.0 { "vram" } else { "ram" }.into())
        } else {
            None
        },
        prefix_cache_mib: Some(prefix_cache_mib),
        draft_coupling: input.draft_arch.as_ref().map(|_| "on".into()),
        draft_verify: input.draft_arch.as_ref().map(|_| "traversal".into()),
        tp: Some(tp),
        cards: cards_opt,
        placement: Some(placement.to_string()),
        ngram_placement,
        host_pool_mib: if host_pool_mib > 0 { Some(host_pool_mib) } else { None },
        host_headroom_mib: Some(host_headroom_mib),
        gpu_headroom_mib: Some(gpu_headroom_mib),
        preferred_engine: Some("standard".into()),
        n_gpu_layers: None,
    };

    let rec_engine = "standard";
    let (est_tps, scores) = compute_scores_and_tps(
        input,
        verdict,
        rec_engine,
        &eff_gpus,
        rec_ctx,
        active_no_ngram_gib,
        is_qwen4_exp,
        is_moe,
        None,
        input.n_layers,
    );

    FitPlan {
        verdict: verdict.into(),
        verdict_label: verdict_label.into(),
        recommended_engine: rec_engine.into(),
        recommended_llama_backend: None,
        reason,
        est_vram_bytes,
        est_ram_bytes,
        recommended_ctx: rec_ctx,
        est_tps,
        scores,
        selected_gpu_indices: gpu_indices,
        notes,
        standard_preset: Some(standard_preset),
        llama_patch: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::classify_amd_gfx;

    fn mk_gpu(idx: u32, gfx: &str, vram_gib: f64, gtt_gib: f64, is_apu: bool) -> GpuInfo {
        let (fam, native, hint, rec) = classify_amd_gfx(Some(gfx));
        GpuInfo {
            index: idx,
            drm: format!("card{idx}"),
            bdf: format!("0000:0{idx}:00.0"),
            pci_id: "1002:0000".into(),
            name: format!("Test {gfx}"),
            gfx: Some(gfx.into()),
            arch_family: fam.into(),
            vram_total: (vram_gib * GIB as f64) as u64,
            vram_used: 0,
            vram_visible: (vram_gib * GIB as f64) as u64,
            gtt_total: (gtt_gib * GIB as f64) as u64,
            gtt_used: 0,
            is_apu,
            rebar_on: true,
            link_speed: None,
            link_width: None,
            temp_c: None,
            power_w: None,
            radiance_native: native,
            rocm_override_hint: hint.map(String::from),
            recommended_backend: rec.into(),
            mocked: true,
        }
    }

    #[test]
    fn gguf_on_rdna2_selects_vulkan_and_partial_offload() {
        let gpu = mk_gpu(0, "gfx1031", 12.0, 8.0, false);
        let inp = PlanInput {
            file_size: 16 * GIB,
            format_kind: "gguf".into(),
            architecture: Some("llama".into()),
            n_layers: Some(40),
            n_ctx_train: Some(131072),
            n_expert: Some(0),
            has_vision: false,
            draft_arch: None,
            preferred_engine: Some("auto".into()),
        };
        let plan = plan_model_fit(&inp, &[gpu], &[], 32 * GIB, 26 * GIB);
        assert_eq!(plan.recommended_engine, "llama");
        assert_eq!(plan.recommended_llama_backend.as_deref(), Some("vulkan"));
        assert_eq!(plan.verdict, "tiered");
        let lp = plan.llama_patch.unwrap();
        assert!(lp.n_gpu_layers > 0 && lp.n_gpu_layers < 40);
        assert!(plan.est_tps.unwrap() > 0.0);
        assert!(plan.scores.total > 0 && plan.scores.total <= 100);
    }

    #[test]
    fn qwen4_on_16gb_rdna4_uses_disk_ngram_and_f32_state() {
        let gpu = mk_gpu(0, "gfx1201", 16.0, 8.0, false);
        let inp = PlanInput {
            file_size: 36 * GIB,
            format_kind: "rad".into(),
            architecture: Some("qwen4exp".into()),
            n_layers: Some(40),
            n_ctx_train: Some(1048576),
            n_expert: Some(256),
            has_vision: true,
            draft_arch: Some("DFlash2DraftModel".into()),
            preferred_engine: Some("auto".into()),
        };
        let plan = plan_model_fit(&inp, &[gpu], &[], 16 * GIB, 11 * GIB);
        assert_eq!(plan.recommended_engine, "standard");
        assert_eq!(plan.verdict, "disk_tiered");
        let preset = plan.standard_preset.unwrap();
        assert_eq!(preset.ngram_placement.as_deref(), Some("disk"));
        assert_eq!(preset.state_cache_dtype.as_deref(), Some("f32"));
        assert_eq!(preset.host_pool_mib, Some(3584));
        assert_eq!(preset.host_headroom_mib, Some(2048));
    }

    #[test]
    fn mixed_multi_gpu_computes_tensor_split_and_ignores_igpu() {
        let g0 = mk_gpu(0, "gfx1201", 16.0, 8.0, false);
        let g1 = mk_gpu(1, "gfx1100", 24.0, 8.0, false);
        let igpu = mk_gpu(2, "gfx1036", 0.5, 8.0, true);
        let inp = PlanInput {
            file_size: 20 * GIB,
            format_kind: "gguf".into(),
            architecture: Some("qwen3".into()),
            n_layers: Some(48),
            n_ctx_train: Some(65536),
            n_expert: Some(0),
            has_vision: false,
            draft_arch: None,
            preferred_engine: Some("auto".into()),
        };
        let plan = plan_model_fit(&inp, &[g0, g1, igpu], &[], 64 * GIB, 52 * GIB);
        assert_eq!(plan.selected_gpu_indices, vec![0, 1]);
        assert_eq!(plan.verdict, "multi_gpu");
        let lp = plan.llama_patch.unwrap();
        assert_eq!(lp.tensor_split, "40,60");
    }

    #[test]
    fn kv_budget_caps_ctx_below_train_limit() {
        // 16 GiB 单卡 + 10 GiB 模型：剩余显存不足以撑 f16/q8 的 131072 上下文，须被 KV 预算压住
        let gpu = mk_gpu(0, "gfx1201", 16.0, 8.0, false);
        let inp = PlanInput {
            file_size: 10 * GIB,
            format_kind: "gguf".into(),
            architecture: Some("qwen3".into()),
            n_layers: Some(40),
            n_ctx_train: Some(131072),
            n_expert: Some(0),
            has_vision: false,
            draft_arch: None,
            preferred_engine: Some("auto".into()),
        };
        let plan = plan_model_fit(&inp, &[gpu], &[], 32 * GIB, 26 * GIB);
        assert!(plan.recommended_ctx < 131_072, "ctx 应被 KV 预算压住，实际 {}", plan.recommended_ctx);
        assert!(plan.est_vram_bytes <= 16 * GIB);
    }

    #[test]
    fn tensor_split_sums_to_100_for_unequal_cards() {
        let gpus: Vec<GpuInfo> = (0..3)
            .map(|i| mk_gpu(i, "gfx1201", [8.0, 16.0, 24.0][i as usize], 8.0, false))
            .collect();
        let split = compute_tensor_split(&gpus, 64 * GIB);
        let parts: Vec<u64> = split.split(',').filter_map(|x| x.parse().ok()).collect();
        assert_eq!(parts.len(), 3, "三卡应输出三段，实际 {split}");
        assert_eq!(parts.iter().sum::<u64>(), 100, "百分比之和须为 100，实际 {split}");
    }

    #[test]
    fn strix_halo_apu_runs_unified_memory() {
        let apu = mk_gpu(0, "gfx1151", 4.0, 96.0, true);
        let inp = PlanInput {
            file_size: 22 * GIB,
            format_kind: "gguf".into(),
            architecture: Some("qwen3moe".into()),
            n_layers: Some(48),
            n_ctx_train: Some(131072),
            n_expert: Some(128),
            has_vision: false,
            draft_arch: None,
            preferred_engine: Some("auto".into()),
        };
        let plan = plan_model_fit(&inp, &[apu], &[], 128 * GIB, 110 * GIB);
        assert_eq!(plan.verdict, "apu_unified");
        assert_eq!(plan.llama_patch.unwrap().n_gpu_layers, -1);
    }
}

#[cfg(test)]
mod prop_tests {
    use super::*;
    use proptest::prelude::*;

    fn gpu(index: u32, vram_gib: u64, gtt_gib: u64, is_apu: bool) -> GpuInfo {
        GpuInfo {
            index,
            drm: String::new(),
            bdf: String::new(),
            pci_id: String::new(),
            name: String::new(),
            gfx: Some("gfx1201".into()),
            arch_family: "RDNA4".into(),
            vram_total: vram_gib * GIB,
            vram_used: 0,
            vram_visible: vram_gib * GIB,
            gtt_total: gtt_gib * GIB,
            gtt_used: 0,
            is_apu,
            rebar_on: true,
            link_speed: Some("16 GT/s".into()),
            link_width: Some(16),
            temp_c: None,
            power_w: None,
            radiance_native: true,
            rocm_override_hint: None,
            recommended_backend: "rocm".into(),
            mocked: false,
        }
    }

    proptest! {
        #[test]
        fn kv_dtype_ordering(n_layers in 1u64..200) {
            prop_assert!(kv_bytes_per_token(n_layers, "f32") == 2 * kv_bytes_per_token(n_layers, "f16"));
            prop_assert!(kv_bytes_per_token(n_layers, "f16") >= kv_bytes_per_token(n_layers, "q8_0"));
            prop_assert!(kv_bytes_per_token(n_layers, "q8_0") >= kv_bytes_per_token(n_layers, "q4_0"));
        }

        #[test]
        fn ctx_budget_monotonic_and_capped(budget in 0u64..=64 * GIB, train in 0u64..=262144, layers in 1u64..128) {
            let a = ctx_by_kv_budget(budget, layers, "f16", train);
            let b = ctx_by_kv_budget(budget.saturating_add(1), layers, "f16", train);
            prop_assert!(a <= b);
            prop_assert!(a <= train);
        }

        #[test]
        fn tensor_split_sums_to_100(vrams in proptest::collection::vec(1u64..64, 2..=8)) {
            let gpus: Vec<GpuInfo> = vrams.iter().enumerate().map(|(i, v)| gpu(i as u32, *v, 0, false)).collect();
            let out = compute_tensor_split(&gpus, 64 * GIB);
            if !out.is_empty() {
                let parts: Vec<u64> = out.split(',').map(|p| p.parse().unwrap()).collect();
                prop_assert_eq!(parts.len(), gpus.len());
                prop_assert_eq!(parts.iter().sum::<u64>(), 100);
                prop_assert!(parts.iter().all(|p| *p <= 100));
            }
        }

        #[test]
        fn apu_mem_never_exceeds_78pct_sys(vram in 0u64..64, gtt in 0u64..128, sys in 1u64..128) {
            let g = gpu(0, vram, gtt, true);
            let eff = effective_gpu_mem_bytes(&g, sys * GIB);
            prop_assert!((eff as f64) <= sys as f64 * GIB as f64 * 0.78 + 1.0);
            prop_assert!(eff <= (vram + gtt) * GIB);
        }

        #[test]
        fn invalid_selection_returns_empty(idx in 100u32..1000) {
            let gpus = vec![gpu(0, 16, 0, false), gpu(1, 24, 0, false)];
            prop_assert!(pick_effective_gpus(&gpus, &[idx]).is_empty());
        }
    }
}
