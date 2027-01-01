//! 本地模型库扫描（.rad + .gguf）、RAD1/RAD2/GGUF 文件头解析、
//! 全系列 AMD GPU KFD 拓扑精确探测、多引擎与 GPU 环境设置持久化。

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::io::{BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::process::Command;

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct ModelPreset {
    pub kv_cache_dtype: Option<String>,
    pub state_cache_dtype: Option<String>,
    pub max_model_len: Option<u64>,
    pub max_num_batched_tokens: Option<u64>,
    pub max_num_seqs: Option<u64>,
    pub embedding_placement: Option<String>,
    pub vision_tower_placement: Option<String>,
    pub prefix_cache_mib: Option<u64>,
    pub draft_coupling: Option<String>,
    pub draft_verify: Option<String>,
    pub tp: Option<u64>,
    pub cards: Option<Vec<u32>>,
    #[serde(default)]
    pub placement: Option<String>,
    #[serde(default)]
    pub ngram_placement: Option<String>,
    #[serde(default)]
    pub host_pool_mib: Option<u64>,
    #[serde(default)]
    pub host_headroom_mib: Option<u64>,
    #[serde(default)]
    pub gpu_headroom_mib: Option<u64>,
    #[serde(default)]
    pub preferred_engine: Option<String>,
    #[serde(default)]
    pub n_gpu_layers: Option<i32>,
}

fn default_engine_mode() -> String {
    "standard".into()
}

/// 界面轮询间隔（秒），默认 1 秒（实时指标、状态与诊断刷新共用）。
fn default_refresh_interval() -> u64 {
    1
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct GpuRuntimeSettings {
    /// 用户显式勾选的 GPU 逻辑编号（空 = 自动 / 全部可用卡）
    #[serde(default)]
    pub selected_gpus: Vec<u32>,
    /// 可选：直接覆盖 HIP_VISIBLE_DEVICES（优先级高于 selected_gpus）
    #[serde(default)]
    pub hip_visible_devices: String,
    /// 可选：覆盖 HSA_OVERRIDE_GFX_VERSION（如 "11.0.0" 或 "10.3.0"）
    #[serde(default)]
    pub hsa_override_gfx_version: String,
    /// 可选：指定 Vulkan ICD JSON 路径（VK_ICD_FILENAMES）
    #[serde(default)]
    pub vk_icd_filenames: String,
    /// 可选：指定 ROCm 根目录（空 = 自动探测 /opt/rocm）
    #[serde(default)]
    pub rocm_path: String,
}

pub fn discover_llama_bin() -> String {
    if let Ok(b) = std::env::var("RADCTL_LLAMA_BIN") {
        if !b.trim().is_empty() {
            return b;
        }
    }
    if let Some(p) = find_tool("llama-server") {
        return p;
    }
    let home = std::env::var("HOME").unwrap_or_else(|_| "/tmp".into());
    for cand in [
        format!("{home}/src/llama.cpp/build/bin/llama-server"),
        format!("{home}/.local/bin/llama-server"),
        "/usr/local/bin/llama-server".to_string(),
        "/usr/bin/llama-server".to_string(),
    ] {
        if Path::new(&cand).exists() {
            return cand;
        }
    }
    "llama-server".into()
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct LlamaSettings {

    #[serde(default)]
    pub binary: String,
    /// auto | vulkan | rocm | cpu
    #[serde(default)]
    pub backend: String,
    #[serde(default)]
    pub host: String,
    #[serde(default)]
    pub port: u16,
    #[serde(default)]
    pub model_name: String,
    #[serde(default)]
    pub model_path: String,
    #[serde(default)]
    pub mmproj_path: String,
    #[serde(default)]
    pub ctx_size: u64,
    /// -1 = 全部层卸载到 GPU；0 = 纯 CPU；>0 = 指定 GPU 层数
    #[serde(default)]
    pub n_gpu_layers: i32,
    /// layer | row | none
    #[serde(default)]
    pub split_mode: String,
    #[serde(default)]
    pub tensor_split: String,
    #[serde(default)]
    pub cache_type_k: String,
    #[serde(default)]
    pub cache_type_v: String,
    #[serde(default)]
    pub flash_attn: bool,
    #[serde(default)]
    pub parallel: u32,
    /// 0 = 自动
    #[serde(default)]
    pub threads: u32,
    #[serde(default)]
    pub batch_size: u32,
    #[serde(default)]
    pub ubatch_size: u32,
    #[serde(default)]
    pub jinja: bool,
    #[serde(default)]
    pub extra_args: String,
}

impl Default for LlamaSettings {
    fn default() -> Self {
        Self {
            binary: discover_llama_bin(),
            backend: "auto".into(),
            host: "127.0.0.1".into(),
            port: 8000,
            model_name: String::new(),
            model_path: String::new(),
            mmproj_path: String::new(),
            ctx_size: 32768,
            n_gpu_layers: -1,
            split_mode: "layer".into(),
            tensor_split: String::new(),
            cache_type_k: "q8_0".into(),
            cache_type_v: "q8_0".into(),
            flash_attn: true,
            parallel: 1,
            threads: 0,
            batch_size: 2048,
            ubatch_size: 512,
            jinja: true,
            extra_args: String::new(),
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct RadctlSettings {
    #[serde(default)]
    pub scan_dirs: Vec<String>,
    #[serde(default)]
    pub presets: BTreeMap<String, ModelPreset>,
    #[serde(default = "default_engine_mode")]
    pub engine_mode: String,
    #[serde(default)]
    pub llama: LlamaSettings,
    #[serde(default)]
    pub gpu_env: GpuRuntimeSettings,
    #[serde(default)]
    pub onboarding_done: bool,
    /// Hugging Face 镜像源 base URL（空 = 官方 https://huggingface.co；环境变量 HF_ENDPOINT 优先）。
    #[serde(default)]
    pub hf_endpoint: String,
    /// 界面轮询间隔（秒）：实时指标、状态与诊断刷新共用，取 1/2/3/5/10。
    #[serde(default = "default_refresh_interval")]
    pub refresh_interval_s: u64,
}

impl Default for RadctlSettings {
    fn default() -> Self {
        let home = std::env::var("HOME").unwrap_or_else(|_| "/tmp".into());
        let mut dirs = vec![format!("{home}/models")];
        let legacy = format!("{home}/文档/ai/Models");
        if Path::new(&legacy).exists() {
            dirs.insert(0, legacy);
        }
        let srv = "/srv/models/rad".to_string();
        if Path::new(&srv).exists() {
            dirs.push(srv);
        }
        Self {
            scan_dirs: dirs,
            presets: BTreeMap::new(),
            engine_mode: default_engine_mode(),
            llama: LlamaSettings::default(),
            gpu_env: GpuRuntimeSettings::default(),
            onboarding_done: false,
            hf_endpoint: String::new(),
            refresh_interval_s: default_refresh_interval(),
        }
    }
}

pub fn settings_exists() -> bool {
    settings_path().exists()
}

#[derive(Serialize, Clone, Debug)]
pub struct RadModelInfo {
    pub path: String,
    pub name: String,
    pub file_size: u64,
    pub declared_size: Option<u64>,
    pub size_ok: bool,
    pub format: Option<String>,
    /// "rad" | "gguf"
    pub format_kind: String,
    pub architecture: Option<String>,
    pub source_quant: Option<String>,
    pub n_layers: Option<u64>,
    pub n_ctx_train: Option<u64>,
    pub n_expert: Option<u64>,
    pub has_vision: bool,
    pub mmproj_path: Option<String>,
    pub draft_arch: Option<String>,
    pub draft_block_size: Option<u64>,
    pub parse_error: Option<String>,
    pub recommended_engine: String,
    pub shard_count: u32,
}

#[derive(Serialize, Clone, Debug)]
pub struct GpuInfo {
    pub index: u32,
    pub drm: String,
    pub bdf: String,
    pub pci_id: String,
    pub name: String,
    pub gfx: Option<String>,
    pub arch_family: String,
    pub vram_total: u64,
    pub vram_used: u64,
    pub vram_visible: u64,
    pub gtt_total: u64,
    pub gtt_used: u64,
    pub is_apu: bool,
    pub rebar_on: bool,
    pub link_speed: Option<String>,
    pub link_width: Option<u32>,
    pub temp_c: Option<f64>,
    pub power_w: Option<f64>,
    pub radiance_native: bool,
    pub rocm_override_hint: Option<String>,
    pub recommended_backend: String,
    pub mocked: bool,
}

pub fn settings_path() -> PathBuf {
    if let Ok(p) = std::env::var("RADCTL_SETTINGS") {
        return PathBuf::from(p);
    }
    let cfg = std::env::var("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|_| {
            PathBuf::from(std::env::var("HOME").unwrap_or_else(|_| "/tmp".into()))
                .join(".config")
        });
    cfg.join("radctl").join("settings.json")
}

pub fn load_settings() -> RadctlSettings {
    let p = settings_path();
    let mut settings = std::fs::read_to_string(&p)
        .ok()
        .and_then(|s| serde_json::from_str::<RadctlSettings>(&s).ok())
        .unwrap_or_default();
    // 一次性迁移（双引擎后）：旧 engine_mode=kvmem 降为 standard；
    // 旧 kvmem.rocm_path 在 gpu_env 未设置时迁入 gpu_env.rocm_path。
    let mut migrated = false;
    if settings.engine_mode == "kvmem" {
        settings.engine_mode = default_engine_mode();
        migrated = true;
    }
    if let Ok(text) = std::fs::read_to_string(&p) {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) {
            let legacy_rocm = v
                .get("kvmem")
                .and_then(|k| k.get("rocm_path"))
                .and_then(|r| r.as_str())
                .unwrap_or("")
                .trim();
            if settings.gpu_env.rocm_path.trim().is_empty() && !legacy_rocm.is_empty() {
                settings.gpu_env.rocm_path = legacy_rocm.to_string();
                migrated = true;
            }
        }
    }
    if migrated {
        let _ = save_settings(&settings);
    }
    settings
}

pub fn save_settings(s: &RadctlSettings) -> Result<(), String> {
    let p = settings_path();
    if let Some(parent) = p.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建配置目录失败: {e}"))?;
    }
    let json = serde_json::to_string_pretty(s).map_err(|e| e.to_string())?;
    let tmp = p.with_extension("json.tmp");
    std::fs::write(&tmp, json).map_err(|e| format!("写入设置失败: {e}"))?;
    std::fs::rename(&tmp, &p).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("保存设置失败: {e}")
    })
}

/// 解析 RAD1/RAD2 文件头中的声明总大小（bytes 8..16, little-endian u64）。
pub fn read_rad_declared_size(path: &Path) -> Option<u64> {
    let mut f = std::fs::File::open(path).ok()?;
    let mut hdr = [0u8; 16];
    f.read_exact(&mut hdr).ok()?;
    if &hdr[0..4] != b"RAD1" && &hdr[0..4] != b"RAD2" {
        return None;
    }
    Some(u64::from_le_bytes(hdr[8..16].try_into().ok()?))
}

/// 解析 `rad-info` 输出的元数据摘要。
pub fn parse_rad_info_output(text: &str, info: &mut RadModelInfo) {
    for line in text.lines() {
        let t = line.trim();
        if t.is_empty() {
            continue;
        }
        if let Some((k, v)) = split_kv(t) {
            match k {
                "format" => {
                    info.format = v.split(',').next().map(|s| s.trim().to_string());
                }
                "architecture" => info.architecture = Some(v.to_string()),
                "source quant" => info.source_quant = Some(v.to_string()),
                "n_layers" => info.n_layers = v.parse().ok(),
                "n_ctx_train" => info.n_ctx_train = v.parse().ok(),
                "n_expert" => info.n_expert = v.parse().ok(),
                "language_model_only" => {
                    if v == "0" {
                        info.has_vision = true;
                    }
                }
                "image_token_id" => info.has_vision = true,
                "draft.architectures" => info.draft_arch = Some(v.to_string()),
                "draft.dflash_config.block_size" => info.draft_block_size = v.parse().ok(),
                "text_config.mtp_num_hidden_layers" | "mtp_num_hidden_layers"
                    if info.draft_arch.is_none() && v.parse::<u64>().unwrap_or(0) > 0 => {
                        info.draft_arch = Some(format!("MTP ({v})"));
                    }
                _ => {}
            }
        }
    }
}

fn split_kv(line: &str) -> Option<(&str, &str)> {
    let idx = line.find("  ")?;
    let key = line[..idx].trim();
    let val = line[idx..].trim();
    if key.is_empty() || val.is_empty() {
        return None;
    }
    Some((key, val))
}

// ---------- 轻量纯 Rust GGUF 元数据解析 ----------

fn read_u32_le<R: Read>(r: &mut R) -> Option<u32> {
    let mut b = [0u8; 4];
    r.read_exact(&mut b).ok()?;
    Some(u32::from_le_bytes(b))
}

fn read_u64_le<R: Read>(r: &mut R) -> Option<u64> {
    let mut b = [0u8; 8];
    r.read_exact(&mut b).ok()?;
    Some(u64::from_le_bytes(b))
}

fn read_gguf_string<R: Read + Seek>(r: &mut R, max_len: u64) -> Option<String> {
    let len = read_u64_le(r)?;
    if len > max_len {
        r.seek(SeekFrom::Current(len as i64)).ok()?;
        return None;
    }
    let mut buf = vec![0u8; len as usize];
    r.read_exact(&mut buf).ok()?;
    Some(String::from_utf8_lossy(&buf).into_owned())
}

fn skip_gguf_value<R: Read + Seek>(r: &mut R, vtype: u32, depth: u8) -> bool {
    if depth > 4 {
        return false;
    }
    match vtype {
        0 | 1 | 7 => r.seek(SeekFrom::Current(1)).is_ok(),
        2 | 3 => r.seek(SeekFrom::Current(2)).is_ok(),
        4 => r.seek(SeekFrom::Current(4)).is_ok(),
        5 | 6 => r.seek(SeekFrom::Current(8)).is_ok(),
        10..=12 => r.seek(SeekFrom::Current(8)).is_ok(),
        8 => {
            let Some(len) = read_u64_le(r) else { return false };
            if len > 256 * 1024 * 1024 {
                return false;
            }
            r.seek(SeekFrom::Current(len as i64)).is_ok()
        }
        9 => {
            let Some(elem_type) = read_u32_le(r) else { return false };
            let Some(count) = read_u64_le(r) else { return false };
            let fixed = match elem_type {
                0 | 1 | 7 => Some(1u64),
                2 | 3 => Some(2u64),
                4 => Some(4u64),
                5 | 6 => Some(8u64),
                10..=12 => Some(8u64),
                _ => None,
            };
            if let Some(sz) = fixed {
                let Some(total) = count.checked_mul(sz) else { return false };
                return total <= 256 * 1024 * 1024 && r.seek(SeekFrom::Current(total as i64)).is_ok();
            }
            // 大字符串数组（如 tokenizer.ggml.tokens）逐条按长度跳过，256 MiB 上限仍兜底
            for _ in 0..count {
                if !skip_gguf_value(r, elem_type, depth + 1) {
                    return false;
                }
            }
            true
        }
        _ => false,
    }
}

fn gguf_file_type_label(ft: u32) -> Option<&'static str> {
    Some(match ft {
        0 => "F32",
        1 => "F16",
        2 => "Q4_0",
        3 => "Q4_1",
        7 => "Q8_0",
        8 => "Q5_0",
        9 => "Q5_1",
        10 => "Q2_K",
        11 => "Q3_K_S",
        12 => "Q3_K_M",
        13 => "Q3_K_L",
        14 => "Q4_K_S",
        15 => "Q4_K_M",
        16 => "Q5_K_S",
        17 => "Q5_K_M",
        18 => "Q6_K",
        19 => "IQ2_XXS",
        20 => "IQ2_XS",
        21 => "Q2_K_S",
        22 => "IQ3_XS",
        23 => "IQ3_XXS",
        24 => "IQ1_S",
        25 => "IQ4_NL",
        26 => "IQ3_S",
        27 => "IQ3_M",
        28 => "IQ2_S",
        29 => "IQ2_M",
        30 => "IQ4_XS",
        31 => "IQ1_M",
        32 => "BF16",
        _ => return None,
    })
}

pub fn extract_quant_from_name(name: &str) -> Option<String> {
    let up = name.to_ascii_uppercase();
    for pat in [
        "UD-IQ1_S", "UD-IQ1_M", "UD-IQ2_XXS", "UD-IQ2_M", "UD-IQ3_XXS", "UD-IQ4_XS",
        "UD-Q2_K_XL", "UD-Q3_K_XL", "UD-Q4_K_XL", "UD-Q5_K_XL", "UD-Q6_K_XL", "UD-Q8_K_XL",
        "IQ4_XS", "IQ4_NL", "IQ3_XXS", "IQ3_XS", "IQ3_M", "IQ3_S", "IQ2_XXS", "IQ2_XS", "IQ2_M", "IQ2_S", "IQ1_M", "IQ1_S",
        "IQ8R", "IQ4R", "IQ3R-V4", "IQ3R", "IQR-V4",
        "Q8_0", "Q6_K", "Q5_K_M", "Q5_K_S", "Q4_K_M", "Q4_K_S", "Q4_0", "Q3_K_L", "Q3_K_M", "Q3_K_S", "Q2_K_S", "Q2_K",
        "MXFP4", "FP8", "BF16", "F16",
    ] {
        if up.contains(pat) {
            return Some(pat.to_string());
        }
    }
    None
}

/// 解析 GGUF 分片文件名，返回 (前缀, 当前分片号, 总分片数)。
pub fn parse_gguf_shard(name: &str) -> Option<(String, u32, u32)> {
    let stem = name.strip_suffix(".gguf").or_else(|| name.strip_suffix(".GGUF"))?;
    // 匹配 -00001-of-00004
    let of_idx = stem.rfind("-of-")?;
    let total_str = &stem[of_idx + 4..];
    if total_str.is_empty() || total_str.len() > 5 || !total_str.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    let before_of = &stem[..of_idx];
    let dash_idx = before_of.rfind('-')?;
    let cur_str = &before_of[dash_idx + 1..];
    if cur_str.is_empty() || cur_str.len() > 5 || !cur_str.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    let prefix = before_of[..dash_idx].to_string();
    let cur = cur_str.parse::<u32>().ok()?;
    let total = total_str.parse::<u32>().ok()?;
    if cur == 0 || total == 0 || cur > total {
        return None;
    }
    Some((prefix, cur, total))
}

/// 在同目录按文件名特征匹配 mmproj：以模型名与 mmproj 名共享的区分性词条
/// （长度 >= 3 的字母数字片段，排除 mmproj/gguf/量化档位等通用词）计分，
/// 唯一最高分才返回；无匹配或并列最高分时返回 None，避免误绑他人的视觉模型。
fn find_sibling_mmproj(model_path: &Path) -> Option<String> {
    let dir = model_path.parent()?;
    let entries = std::fs::read_dir(dir).ok()?;
    let generic = [
        "mmproj", "gguf", "f16", "f32", "bf16", "fp16", "fp32", "iq", "i2", "i3", "i4", "i6", "i8",
        "q2", "q3", "q4", "q5", "q6", "q8", "k", "m", "g", "unsloth", "quantized", "vision",
        "multimodal", "clip", "encoder", "mm",
    ];
    let tokens_of = |name: &str| -> std::collections::HashSet<String> {
        name.split(|c: char| !c.is_ascii_alphanumeric())
            .filter(|t| t.len() >= 3 && !generic.contains(&t.to_ascii_lowercase().as_str()))
            .map(|t| t.to_ascii_lowercase())
            .collect()
    };
    let model_stem = model_path
        .file_stem()
        .and_then(|x| x.to_str())
        .unwrap_or("");
    let model_tokens = tokens_of(model_stem);
    if model_tokens.is_empty() {
        return None;
    }
    let mut best: Option<(usize, PathBuf)> = None;
    let mut best_count = 0usize;
    for e in entries.flatten() {
        let p = e.path();
        if !p.is_file() {
            continue;
        }
        let n = p
            .file_name()
            .and_then(|x| x.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if !n.ends_with(".gguf") || !n.contains("mmproj") {
            continue;
        }
        let score = tokens_of(&n).intersection(&model_tokens).count();
        if score == 0 {
            continue;
        }
        match &best {
            Some((best_score, _)) if score > *best_score => {
                best = Some((score, p));
                best_count = 1;
            }
            Some((best_score, _)) if score == *best_score => {
                best_count += 1;
            }
            _ => {
                best = Some((score, p));
                best_count = 1;
            }
        }
    }
    if best_count == 1 {
        best.map(|(_, p)| p.display().to_string())
    } else {
        None
    }
}

pub fn parse_gguf_metadata(path: &Path, info: &mut RadModelInfo) {
    let Ok(f) = std::fs::File::open(path) else {
        info.parse_error = Some("无法打开 GGUF 文件".into());
        return;
    };
    let mut r = BufReader::new(f);
    let mut magic = [0u8; 4];
    if r.read_exact(&mut magic).is_err() || &magic != b"GGUF" {
        info.size_ok = false;
        info.parse_error = Some("无效的 GGUF 文件头（魔数不匹配）".into());
        return;
    }
    let Some(version) = read_u32_le(&mut r) else {
        info.size_ok = false;
        info.parse_error = Some("GGUF 版本号读取失败".into());
        return;
    };
    let _tensor_count = read_u64_le(&mut r).unwrap_or(0);
    let kv_count = read_u64_le(&mut r).unwrap_or(0);
    info.format = Some(format!("GGUF v{version}"));
    if !(2..=4).contains(&version) {
        info.parse_error = Some(format!("不支持的 GGUF 版本: v{version}"));
        return;
    }

    let max_kv = kv_count.min(256);
    for _ in 0..max_kv {
        let Some(key) = read_gguf_string(&mut r, 512) else {
            break;
        };
        let Some(vtype) = read_u32_le(&mut r) else {
            break;
        };
        match key.as_str() {
            "general.architecture" if vtype == 8 => {
                info.architecture = read_gguf_string(&mut r, 128);
            }
            "general.file_type" if vtype == 4 || vtype == 5 => {
                if let Some(ft) = read_u32_le(&mut r) {
                    if let Some(lbl) = gguf_file_type_label(ft) {
                        info.source_quant = Some(lbl.to_string());
                    }
                }
            }
            // 视觉塔键（clip.* / vision）先处理，避免其 block_count 等覆盖主干层数
            k if k.starts_with("clip.") || k.contains("vision") => {
                info.has_vision = true;
                if !skip_gguf_value(&mut r, vtype, 0) {
                    break;
                }
            }
            k if k.ends_with(".block_count") && (vtype == 4 || vtype == 5) => {
                if info.n_layers.is_none() {
                    info.n_layers = read_u32_le(&mut r).map(|x| x as u64);
                } else if !skip_gguf_value(&mut r, vtype, 0) {
                    break;
                }
            }
            k if k.ends_with(".context_length") && (vtype == 4 || vtype == 5) => {
                if info.n_ctx_train.is_none() {
                    info.n_ctx_train = read_u32_le(&mut r).map(|x| x as u64);
                } else if !skip_gguf_value(&mut r, vtype, 0) {
                    break;
                }
            }
            k if k.ends_with(".expert_count") && (vtype == 4 || vtype == 5) => {
                if info.n_expert.is_none() {
                    info.n_expert = read_u32_le(&mut r).map(|x| x as u64);
                } else if !skip_gguf_value(&mut r, vtype, 0) {
                    break;
                }
            }
            _ => {
                if !skip_gguf_value(&mut r, vtype, 0) {
                    break;
                }
            }
        }
    }

    if info.source_quant.is_none() {
        info.source_quant = extract_quant_from_name(&info.name);
    }
    if let Some(mm) = find_sibling_mmproj(path) {
        info.has_vision = true;
        info.mmproj_path = Some(mm);
    }
}

pub fn find_tool(name: &str) -> Option<String> {
    if let Ok(out) = Command::new("which").arg(name).output() {
        if out.status.success() {
            let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if !s.is_empty() {
                return Some(s);
            }
        }
    }
    for dir in ["/usr/local/bin", "/usr/bin"] {
        let fallback = format!("{dir}/{name}");
        if Path::new(&fallback).exists() {
            return Some(fallback);
        }
    }
    None
}

fn recommend_engine_for_model(format_kind: &str, arch: Option<&str>, name: &str) -> String {
    if format_kind == "gguf" {
        return "llama".into();
    }
    let gpus = detect_gpus();
    let has_rdna4 = gpus.iter().any(|g| g.radiance_native);
    let a = arch.unwrap_or("").to_ascii_lowercase();
    let n = name.to_ascii_lowercase();
    if !has_rdna4 && !gpus.is_empty() {
        // 若本机没有 RDNA4 卡但已装 radiance，仍保留 standard；提示用户可用 llama-server 跑 GGUF
        if find_tool("radiance").is_none() {
            return "llama".into();
        }
    }
    if a.starts_with("qwen35") || n.contains("qwen3.8") || n.contains("qwen38") {
        // standard 默认最快且保留视觉
        return "standard".into();
    }
    "standard".into()
}

pub fn inspect_rad(path: &Path) -> RadModelInfo {
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("")
        .to_string();
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let is_gguf = ext == "gguf";
    let mut file_size = std::fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    let mut shard_count = 1u32;
    let mut shard_incomplete = false;

    if is_gguf {
        if let Some((prefix, 1, total)) = parse_gguf_shard(&name) {
            if let Some(dir) = path.parent() {
                let mut sum = 0u64;
                let mut found = 0u32;
                for idx in 1..=total {
                    let cand = dir.join(format!("{prefix}-{idx:05}-of-{total:05}.gguf"));
                    if let Ok(md) = std::fs::metadata(&cand) {
                        sum += md.len();
                        found += 1;
                    }
                }
                if found > 0 {
                    file_size = sum;
                    shard_count = found;
                    shard_incomplete = found < total;
                }
            }
        }
    }

    let declared_size = if is_gguf {
        None
    } else {
        read_rad_declared_size(path)
    };
    let size_ok = match declared_size {
        Some(decl) => decl == file_size,
        None => file_size > 0 && !shard_incomplete,
    };

    let mut info = RadModelInfo {
        path: path.display().to_string(),
        name: name.clone(),
        file_size,
        declared_size,
        size_ok,
        format: None,
        format_kind: if is_gguf { "gguf".into() } else { "rad".into() },
        architecture: None,
        source_quant: None,
        n_layers: None,
        n_ctx_train: None,
        n_expert: None,
        has_vision: false,
        mmproj_path: None,
        draft_arch: None,
        draft_block_size: None,
        parse_error: None,
        recommended_engine: if is_gguf {
            "llama".into()
        } else {
            "standard".into()
        },
        shard_count,
    };

    if is_gguf {
        parse_gguf_metadata(path, &mut info);
        info.recommended_engine = "llama".into();
        return info;
    }

    if let Some(decl) = declared_size {
        if decl != file_size {
            info.parse_error = Some(format!(
                "文件不完整：实际 {:.2} GiB / 文件头声明 {:.2} GiB",
                file_size as f64 / 1073741824.0,
                decl as f64 / 1073741824.0
            ));
            return info;
        }
    }

    if let Some(bin) = find_tool("rad-info") {
        match Command::new(bin).arg(path).output() {
            Ok(out) if out.status.success() => {
                let text = String::from_utf8_lossy(&out.stdout);
                parse_rad_info_output(&text, &mut info);
            }
            Ok(out) => {
                let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
                info.parse_error = Some(if err.is_empty() {
                    format!("rad-info exit {}", out.status.code().unwrap_or(-1))
                } else {
                    err
                });
            }
            Err(e) => {
                info.parse_error = Some(format!("执行 rad-info 失败: {e}"));
            }
        }
    }
    if info.source_quant.is_none() {
        info.source_quant = extract_quant_from_name(&info.name);
    }
    info.recommended_engine =
        recommend_engine_for_model(&info.format_kind, info.architecture.as_deref(), &info.name);
    info
}

/// 扫描结果缓存：以 (路径, 修改时间秒, 文件大小) 为键，未变时复用上次 inspect 结果。
type ScanCacheMap = std::collections::HashMap<String, (u64, u64, RadModelInfo)>;
static SCAN_CACHE: std::sync::LazyLock<std::sync::Mutex<ScanCacheMap>> =
    std::sync::LazyLock::new(|| std::sync::Mutex::new(ScanCacheMap::new()));

fn cached_inspect(path: &Path) -> RadModelInfo {
    let Ok(md) = std::fs::metadata(path) else {
        return inspect_rad(path);
    };
    let mtime = md
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let size = md.len();
    let key = path.display().to_string();
    {
        let cache = SCAN_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((m, sz, info)) = cache.get(&key) {
            if *m == mtime && *sz == size {
                return info.clone();
            }
        }
    }
    let info = inspect_rad(path);
    SCAN_CACHE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(key, (mtime, size, info.clone()));
    info
}

pub fn scan_models(dirs: &[String]) -> Vec<RadModelInfo> {
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for dir in dirs {
        let p = Path::new(dir);
        if !p.is_dir() {
            continue;
        }
        let Ok(entries) = std::fs::read_dir(p) else {
            continue;
        };
        for entry in entries.flatten() {
            let ep = entry.path();
            if !ep.is_file() {
                continue;
            }
            let fname = ep
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("")
                .to_string();
            let lower = fname.to_ascii_lowercase();
            // 忽略 mmproj 视觉投影器与分片 GGUF 的后续分片
            if lower.contains("mmproj") {
                continue;
            }
            let is_supported = lower.ends_with(".rad") || lower.ends_with(".gguf");
            if !is_supported {
                continue;
            }
            if lower.ends_with(".gguf") {
                if let Some((_, cur, _)) = parse_gguf_shard(&fname) {
                    if cur > 1 {
                        continue;
                    }
                }
            }
            let key = ep.canonicalize().unwrap_or_else(|_| ep.clone());
            if seen.insert(key) {
                out.push(cached_inspect(&ep));
            }
        }
    }
    out.sort_by(|a, b| a.format_kind.cmp(&b.format_kind).then(a.name.cmp(&b.name)));
    out
}

pub fn pick_rad_file(initial_dir: Option<&str>) -> Result<Option<String>, String> {
    let start = initial_dir
        .map(String::from)
        .or_else(|| load_settings().scan_dirs.into_iter().next())
        .unwrap_or_else(|| std::env::var("HOME").unwrap_or_else(|_| "/".into()));

    if let Some(kd) = find_tool("kdialog") {
        let out = Command::new(kd)
            .args([
                "--title",
                "选择模型文件 (.rad / .gguf)",
                "--getopenfilename",
                &start,
                "*.rad *.gguf|AI 模型文件 (*.rad, *.gguf)",
            ])
            .output()
            .map_err(|e| format!("启动 kdialog 失败: {e}"))?;
        if !out.status.success() {
            return Ok(None);
        }
        let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
        return Ok(if s.is_empty() { None } else { Some(s) });
    }
    if let Some(z) = find_tool("zenity") {
        let out = Command::new(z)
            .args([
                "--file-selection",
                "--title=选择模型文件 (.rad / .gguf)",
                "--file-filter=AI 模型 (*.rad, *.gguf) | *.rad *.gguf",
                &format!("--filename={start}/"),
            ])
            .output()
            .map_err(|e| format!("启动 zenity 失败: {e}"))?;
        if !out.status.success() {
            return Ok(None);
        }
        let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
        return Ok(if s.is_empty() { None } else { Some(s) });
    }
    Err("未找到系统文件选择器（kdialog / zenity），请直接输入路径或使用目录扫描。".into())
}

pub fn pick_directory(initial_dir: Option<&str>) -> Result<Option<String>, String> {
    let start = initial_dir
        .map(String::from)
        .unwrap_or_else(|| std::env::var("HOME").unwrap_or_else(|_| "/".into()));

    if let Some(kd) = find_tool("kdialog") {
        let out = Command::new(kd)
            .args(["--title", "选择模型目录", "--getexistingdirectory", &start])
            .output()
            .map_err(|e| format!("启动 kdialog 失败: {e}"))?;
        if !out.status.success() {
            return Ok(None);
        }
        let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
        return Ok(if s.is_empty() { None } else { Some(s) });
    }
    if let Some(z) = find_tool("zenity") {
        let out = Command::new(z)
            .args([
                "--file-selection",
                "--directory",
                "--title=选择模型目录",
                &format!("--filename={start}/"),
            ])
            .output()
            .map_err(|e| format!("启动 zenity 失败: {e}"))?;
        if !out.status.success() {
            return Ok(None);
        }
        let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
        return Ok(if s.is_empty() { None } else { Some(s) });
    }
    Err("未找到系统目录选择器（kdialog / zenity），请手动输入目录路径。".into())
}

// ---------- 全系列 AMD GPU KFD 拓扑精确探测 ----------

#[derive(Debug, Clone)]
struct KfdNode {
    bdf: Option<String>,
    render_minor: Option<u32>,
    gfx: String,
}

fn format_gfx_version(ver: u64) -> String {
    format!("gfx{}{:x}{:x}", ver / 10000, (ver / 100) % 100, ver % 100)
}

fn read_kfd_nodes() -> Vec<KfdNode> {
    let mut out = Vec::new();
    let Ok(entries) = std::fs::read_dir("/sys/class/kfd/kfd/topology/nodes") else {
        return out;
    };
    let mut numbered: Vec<(u32, PathBuf)> = entries
        .flatten()
        .filter_map(|e| {
            let n = e.file_name().to_str()?.parse::<u32>().ok()?;
            Some((n, e.path().join("properties")))
        })
        .collect();
    numbered.sort_by_key(|(n, _)| *n);
    for (_, props) in numbered {
        let Ok(txt) = std::fs::read_to_string(props) else {
            continue;
        };
        let mut ver = 0u64;
        let mut location_id = None::<u64>;
        let mut domain = 0u64;
        let mut render_minor = None::<u32>;
        for line in txt.lines() {
            let mut ws = line.split_whitespace();
            let (Some(k), Some(v)) = (ws.next(), ws.next()) else {
                continue;
            };
            match k {
                "gfx_target_version" => ver = v.parse().unwrap_or(0),
                "location_id" => location_id = v.parse().ok(),
                "domain" => domain = v.parse().unwrap_or(0),
                "drm_render_minor" => {
                    let m = v.parse::<u32>().unwrap_or(0);
                    if m > 0 {
                        render_minor = Some(m);
                    }
                }
                _ => {}
            }
        }
        if ver == 0 {
            continue;
        }
        let bdf = location_id.map(|loc| {
            let bus = (loc >> 8) & 0xff;
            let dev = (loc >> 3) & 0x1f;
            let func = loc & 0x7;
            format!("{domain:04x}:{bus:02x}:{dev:02x}.{func}")
        });
        out.push(KfdNode {
            bdf,
            render_minor,
            gfx: format_gfx_version(ver),
        });
    }
    out
}

fn read_card_render_minor(card: &Path) -> Option<u32> {
    let drm_dir = card.join("device/drm");
    let entries = std::fs::read_dir(drm_dir).ok()?;
    for e in entries.flatten() {
        let n = e.file_name().to_string_lossy().to_string();
        if let Some(num) = n.strip_prefix("renderD") {
            return num.parse::<u32>().ok();
        }
    }
    None
}

fn read_trim(p: &Path) -> Option<String> {
    std::fs::read_to_string(p).ok().map(|s| s.trim().to_string())
}

fn read_u64(p: &Path) -> Option<u64> {
    read_trim(p)?.parse::<u64>().ok()
}

fn read_hwmon_metrics(dev: &Path) -> (Option<f64>, Option<f64>) {
    let hwmon = dev.join("hwmon");
    let Ok(entries) = std::fs::read_dir(hwmon) else {
        return (None, None);
    };
    for e in entries.flatten() {
        let p = e.path();
        let temp_c = read_u64(&p.join("temp1_input"))
            .or_else(|| read_u64(&p.join("temp2_input")))
            .map(|t| t as f64 / 1000.0);
        let power_w = read_u64(&p.join("power1_average"))
            .or_else(|| read_u64(&p.join("power1_input")))
            .map(|w| w as f64 / 1_000_000.0);
        if temp_c.is_some() || power_w.is_some() {
            return (temp_c, power_w);
        }
    }
    (None, None)
}

pub fn classify_amd_gfx(gfx: Option<&str>) -> (&'static str, bool, Option<&'static str>, &'static str) {
    // 返回: (arch_family, radiance_native, rocm_override_hint, recommended_backend)
    let g = gfx.unwrap_or("").to_ascii_lowercase();
    match g.as_str() {
        "gfx1200" | "gfx1201" => ("RDNA4", true, None, "standard"),
        "gfx1151" | "gfx1152" | "gfx1153" => ("RDNA3.5 APU", false, None, "llama-vulkan"),
        "gfx1150" => ("RDNA3.5 APU", false, Some("11.0.0"), "llama-vulkan"),
        "gfx1100" | "gfx1101" | "gfx1102" => ("RDNA3", false, None, "llama-rocm"),
        "gfx1103" => ("RDNA3 APU", false, Some("11.0.0"), "llama-vulkan"),
        "gfx1030" => ("RDNA2", false, None, "llama-vulkan"),
        "gfx1031" | "gfx1032" | "gfx1034" | "gfx1035" | "gfx1036" => {
            ("RDNA2", false, Some("10.3.0"), "llama-vulkan")
        }
        "gfx1010" | "gfx1012" => ("RDNA1", false, Some("10.3.0"), "llama-vulkan"),
        "gfx950" => ("CDNA4", false, None, "llama-rocm"),
        "gfx942" | "gfx940" | "gfx941" => ("CDNA3", false, None, "llama-rocm"),
        "gfx90a" => ("CDNA2", false, None, "llama-rocm"),
        "gfx908" => ("CDNA1", false, None, "llama-rocm"),
        "gfx906" | "gfx900" => ("Vega/GCN5", false, None, "llama-vulkan"),
        "gfx90c" => ("Vega APU", false, Some("9.0.0"), "llama-vulkan"),
        _ if g.starts_with("gfx12") => ("RDNA4", true, None, "standard"),
        _ if g.starts_with("gfx115") => ("RDNA3.5", false, None, "llama-vulkan"),
        _ if g.starts_with("gfx11") => ("RDNA3", false, None, "llama-rocm"),
        _ if g.starts_with("gfx103") => ("RDNA2", false, Some("10.3.0"), "llama-vulkan"),
        _ if g.starts_with("gfx10") => ("RDNA1", false, None, "llama-vulkan"),
        _ if g.starts_with("gfx9") => ("CDNA/Vega", false, None, "llama-vulkan"),
        _ => ("AMD GPU", false, None, "llama-vulkan"),
    }
}

fn lookup_pci_ids_name(device_hex: &str) -> Option<String> {
    let target_dev = device_hex.to_ascii_lowercase();
    for path in ["/usr/share/hwdata/pci.ids", "/usr/share/misc/pci.ids"] {
        let Ok(txt) = std::fs::read_to_string(path) else {
            continue;
        };
        let mut in_amd = false;
        for line in txt.lines() {
            if !line.starts_with('\t') && !line.starts_with('#') && !line.trim().is_empty() {
                in_amd = line.starts_with("1002 ");
                continue;
            }
            if in_amd && line.starts_with('\t') && !line.starts_with("\t\t") {
                let rest = &line[1..];
                if let Some((dev, name)) = rest.split_once("  ") {
                    if dev.trim().eq_ignore_ascii_case(&target_dev) {
                        let cleaned = name.trim();
                        if !cleaned.is_empty() {
                            return Some(format!("AMD {cleaned}"));
                        }
                    }
                }
            }
        }
    }
    None
}

pub fn friendly_amd_name(pci_id: &str, gfx: Option<&str>) -> String {
    let lower = pci_id.to_ascii_lowercase();
    let known = match lower.as_str() {
        // RDNA4
        "1002:7550" => Some("AMD Radeon RX 9070 / 9070 XT"),
        "1002:7551" => Some("AMD Radeon AI PRO R9700"),
        "1002:7590" => Some("AMD Radeon RX 9060 XT"),
        "1002:75a0" => Some("AMD Radeon RX 9070 GRE"),
        // RDNA3.5 APUs
        "1002:1586" => Some("AMD Radeon 8060S / 8050S (Strix Halo)"),
        "1002:150e" => Some("AMD Radeon 890M / 880M (Strix Point)"),
        "1002:1114" => Some("AMD Radeon 860M / 840M (Krackan)"),
        // RDNA3
        "1002:744c" => Some("AMD Radeon RX 7900 XTX / XT / GRE"),
        "1002:7448" => Some("AMD Radeon PRO W7900"),
        "1002:744a" => Some("AMD Radeon PRO W7800"),
        "1002:747e" => Some("AMD Radeon RX 7800 XT / 7700 XT"),
        "1002:7480" => Some("AMD Radeon RX 7600 / 7600 XT"),
        "1002:7460" => Some("AMD Radeon PRO W7600"),
        "1002:7461" => Some("AMD Radeon PRO W7500"),
        "1002:15bf" | "1002:15c8" | "1002:1900" => Some("AMD Radeon 780M / 760M (Phoenix/Hawk)"),
        // RDNA2
        "1002:73af" => Some("AMD Radeon RX 6900 XT / 6950 XT"),
        "1002:73bf" => Some("AMD Radeon RX 6800 / 6800 XT / 6900 XT"),
        "1002:73df" => Some("AMD Radeon RX 6700 XT / 6750 XT"),
        "1002:73ff" => Some("AMD Radeon RX 6600 / 6600 XT / 6650 XT"),
        "1002:743f" => Some("AMD Radeon RX 6500 XT / 6400"),
        "1002:1681" => Some("AMD Radeon 680M / 660M (Rembrandt)"),
        "1002:164e" => Some("AMD Radeon Graphics (Raphael iGPU)"),
        // RDNA1
        "1002:731f" => Some("AMD Radeon RX 5700 / 5700 XT / 5600 XT"),
        "1002:7340" => Some("AMD Radeon RX 5500 XT"),
        // CDNA / Instinct
        "1002:738c" | "1002:738e" => Some("AMD Instinct MI100"),
        "1002:7408" => Some("AMD Instinct MI250X"),
        "1002:740c" => Some("AMD Instinct MI250 / MI250X"),
        "1002:740f" => Some("AMD Instinct MI210"),
        "1002:74a0" => Some("AMD Instinct MI300A"),
        "1002:74a1" => Some("AMD Instinct MI300X"),
        "1002:74a2" => Some("AMD Instinct MI308X"),
        "1002:74a5" => Some("AMD Instinct MI325X"),
        "1002:75a3" => Some("AMD Instinct MI350X / MI355X"),
        // Vega
        "1002:66a1" => Some("AMD Radeon VII / Instinct MI50"),
        "1002:687f" => Some("AMD Radeon RX Vega 56 / 64"),
        _ => None,
    };
    if let Some(n) = known {
        return n.to_string();
    }
    if let Some((_, dev)) = lower.split_once(':') {
        if let Some(n) = lookup_pci_ids_name(dev) {
            return n;
        }
    }
    match gfx {
        Some(g) => format!("AMD GPU ({g}, {pci_id})"),
        None => format!("AMD GPU ({pci_id})"),
    }
}

fn mock_gpu(
    index: u32,
    name: &str,
    pci_id: &str,
    gfx: &str,
    vram_gib: f64,
    gtt_gib: f64,
    is_apu: bool,
) -> GpuInfo {
    let (arch_family, radiance_native, rocm_override_hint, recommended_backend) =
        classify_amd_gfx(Some(gfx));
    let vram_total = (vram_gib * 1073741824.0) as u64;
    let gtt_total = (gtt_gib * 1073741824.0) as u64;
    GpuInfo {
        index,
        drm: format!("card{}", index + 1),
        bdf: format!("0000:0{}:00.0", 3 + index),
        pci_id: pci_id.into(),
        name: name.into(),
        gfx: Some(gfx.into()),
        arch_family: arch_family.into(),
        vram_total,
        vram_used: (0.8 * 1073741824.0) as u64,
        vram_visible: vram_total,
        gtt_total,
        gtt_used: (0.2 * 1073741824.0) as u64,
        is_apu,
        rebar_on: !is_apu,
        link_speed: if is_apu {
            None
        } else {
            Some("16.0 GT/s PCIe".into())
        },
        link_width: if is_apu { None } else { Some(16) },
        temp_c: Some(42.0 + index as f64 * 3.0),
        power_w: Some(16.0 + index as f64 * 8.0),
        radiance_native,
        rocm_override_hint: rocm_override_hint.map(String::from),
        recommended_backend: recommended_backend.into(),
        mocked: true,
    }
}

/// 探测本机全部 AMD GPU（含核显/APU、RDNA1–4、CDNA、Vega）。
/// 设置 `RADCTL_MOCK_GPUS=2|mixed|apu|rdna2` 可模拟对应硬件调试 UI。
pub fn detect_gpus() -> Vec<GpuInfo> {
    if let Ok(mock) = std::env::var("RADCTL_MOCK_GPUS") {
        let m = mock.trim().to_ascii_lowercase();
        if m == "mixed" {
            return vec![
                mock_gpu(0, "AMD Radeon RX 9070 XT (Mock)", "1002:7550", "gfx1201", 16.0, 8.0, false),
                mock_gpu(1, "AMD Radeon RX 7900 XTX (Mock)", "1002:744c", "gfx1100", 24.0, 8.0, false),
                mock_gpu(2, "AMD Radeon Graphics (Mock iGPU)", "1002:164e", "gfx1036", 0.5, 8.0, true),
            ];
        }
        if m == "apu" {
            return vec![mock_gpu(
                0,
                "AMD Radeon 8060S Strix Halo (Mock)",
                "1002:1586",
                "gfx1151",
                4.0,
                96.0,
                true,
            )];
        }
        if m == "rdna2" {
            return vec![mock_gpu(
                0,
                "AMD Radeon RX 6700 XT (Mock)",
                "1002:73df",
                "gfx1031",
                12.0,
                8.0,
                false,
            )];
        }
        if let Ok(n) = m.parse::<u32>() {
            if n > 0 {
                return (0..n.min(8))
                    .map(|i| {
                        mock_gpu(
                            i,
                            &if i == 0 {
                                "AMD Radeon RX 9070 XT (Mock)".to_string()
                            } else {
                                format!("AMD Radeon RX 9070 XT #{i} (Mock)")
                            },
                            "1002:7550",
                            "gfx1201",
                            16.0,
                            8.0,
                            false,
                        )
                    })
                    .collect();
            }
        }
    }

    let kfd_nodes = read_kfd_nodes();
    let Ok(entries) = std::fs::read_dir("/sys/class/drm") else {
        return Vec::new();
    };
    let mut cards: Vec<PathBuf> = entries
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_str()?.to_string();
            if name.starts_with("card")
                && !name.contains('-')
                && name[4..].chars().all(|c| c.is_ascii_digit())
            {
                Some(e.path())
            } else {
                None
            }
        })
        .collect();
    cards.sort();

    let mut out = Vec::new();
    for card in cards {
        let dev = card.join("device");
        let vendor = read_trim(&dev.join("vendor")).unwrap_or_default();
        if !vendor.eq_ignore_ascii_case("0x1002") {
            continue;
        }
        let vram_total = read_u64(&dev.join("mem_info_vram_total")).unwrap_or(0);
        let gtt_total = read_u64(&dev.join("mem_info_gtt_total")).unwrap_or(0);
        // 仅跳过既无 VRAM 也无 GTT 的无效节点（保留核显/APU 统一内存设备）
        if vram_total == 0 && gtt_total == 0 {
            continue;
        }
        let vram_used = read_u64(&dev.join("mem_info_vram_used")).unwrap_or(0);
        let vram_visible = read_u64(&dev.join("mem_info_vis_vram_total")).unwrap_or(0);
        let gtt_used = read_u64(&dev.join("mem_info_gtt_used")).unwrap_or(0);
        let uevent = std::fs::read_to_string(dev.join("uevent")).unwrap_or_default();
        let mut pci_id = String::new();
        let mut bdf = String::new();
        for line in uevent.lines() {
            if let Some(v) = line.strip_prefix("PCI_ID=") {
                pci_id = v.trim().to_string();
            } else if let Some(v) = line.strip_prefix("PCI_SLOT_NAME=") {
                bdf = v.trim().to_string();
            }
        }
        let render_minor = read_card_render_minor(&card);
        let idx = out.len() as u32;

        // 优先按 PCI BDF 精确匹配 KFD 节点，其次按 drm_render_minor，最后回退索引
        let gfx = kfd_nodes
            .iter()
            .find(|n| !bdf.is_empty() && n.bdf.as_deref() == Some(bdf.as_str()))
            .or_else(|| {
                render_minor.and_then(|rm| kfd_nodes.iter().find(|n| n.render_minor == Some(rm)))
            })
            .or_else(|| kfd_nodes.get(idx as usize))
            .map(|n| n.gfx.clone());

        let (arch_family, radiance_native, rocm_override_hint, recommended_backend) =
            classify_amd_gfx(gfx.as_deref());

        let is_apu = arch_family.contains("APU")
            || (vram_total < 1024 * 1024 * 1024 && gtt_total > vram_total.saturating_mul(2))
            || matches!(
                pci_id.to_ascii_lowercase().as_str(),
                "1002:1586" | "1002:150e" | "1002:1114" | "1002:15bf" | "1002:15c8" | "1002:1900" | "1002:1681" | "1002:164e"
            );

        let (temp_c, power_w) = read_hwmon_metrics(&dev);
        let link_speed = read_trim(&dev.join("current_link_speed"));
        let link_width = read_u64(&dev.join("current_link_width")).map(|w| w as u32);
        let drm = card
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("")
            .to_string();

        out.push(GpuInfo {
            index: idx,
            drm,
            bdf,
            pci_id: pci_id.clone(),
            name: friendly_amd_name(&pci_id, gfx.as_deref()),
            gfx,
            arch_family: arch_family.into(),
            vram_total,
            vram_used,
            vram_visible,
            gtt_total,
            gtt_used,
            is_apu,
            rebar_on: vram_total > 0 && vram_visible >= vram_total.saturating_sub(64 * 1024 * 1024),
            link_speed,
            link_width,
            temp_c,
            power_w,
            radiance_native,
            rocm_override_hint: rocm_override_hint.map(String::from),
            recommended_backend: recommended_backend.into(),
            mocked: false,
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_rad_info_extracts_key_fields() {
        let sample = "\
  format        RAD2, 13.28 GiB, little-endian
  architecture  qwen35
  source quant  w8a8_fwht128
  n_layers                                      64
  n_ctx_train                                   262144
  n_expert                                      0
  language_model_only                           0
  image_token_id                                248056
  draft.architectures                           DFlash2DraftModel
  draft.dflash_config.block_size                8
";
        let mut info = RadModelInfo {
            path: "/x/m.rad".into(),
            name: "m.rad".into(),
            file_size: 100,
            declared_size: Some(100),
            size_ok: true,
            format: None,
            format_kind: "rad".into(),
            architecture: None,
            source_quant: None,
            n_layers: None,
            n_ctx_train: None,
            n_expert: None,
            has_vision: false,
            mmproj_path: None,
            draft_arch: None,
            draft_block_size: None,
            parse_error: None,
            recommended_engine: "standard".into(),
            shard_count: 1,
        };
        parse_rad_info_output(sample, &mut info);
        assert_eq!(info.format.as_deref(), Some("RAD2"));
        assert_eq!(info.architecture.as_deref(), Some("qwen35"));
        assert_eq!(info.source_quant.as_deref(), Some("w8a8_fwht128"));
        assert_eq!(info.n_layers, Some(64));
        assert_eq!(info.n_ctx_train, Some(262144));
        assert!(info.has_vision);
        assert_eq!(info.draft_arch.as_deref(), Some("DFlash2DraftModel"));
        assert_eq!(info.draft_block_size, Some(8));
    }

    #[test]
    fn rad_header_detects_truncated_file() {
        let p = std::env::temp_dir().join(format!("radctl-hdr-{}.rad", std::process::id()));
        let mut bytes = vec![0u8; 32];
        bytes[0..4].copy_from_slice(b"RAD1");
        bytes[8..16].copy_from_slice(&14261252096u64.to_le_bytes());
        std::fs::write(&p, &bytes).unwrap();
        let info = inspect_rad(&p);
        assert_eq!(info.declared_size, Some(14261252096));
        assert_eq!(info.file_size, 32);
        assert!(!info.size_ok);
        assert!(info.parse_error.is_some());
        let _ = std::fs::remove_file(&p);
    }

    #[test]
    fn parse_gguf_header_extracts_metadata() {
        let p = std::env::temp_dir().join(format!("radctl-test-Q4_K_M-{}.gguf", std::process::id()));
        let mut buf = Vec::new();
        buf.extend_from_slice(b"GGUF");
        buf.extend_from_slice(&3u32.to_le_bytes()); // version
        buf.extend_from_slice(&10u64.to_le_bytes()); // tensor_count
        buf.extend_from_slice(&4u64.to_le_bytes()); // kv_count
        let push_str = |b: &mut Vec<u8>, s: &str| {
            b.extend_from_slice(&(s.len() as u64).to_le_bytes());
            b.extend_from_slice(s.as_bytes());
        };
        // general.architecture = "qwen2moe"
        push_str(&mut buf, "general.architecture");
        buf.extend_from_slice(&8u32.to_le_bytes());
        push_str(&mut buf, "qwen2moe");
        // general.file_type = 15 (Q4_K_M)
        push_str(&mut buf, "general.file_type");
        buf.extend_from_slice(&4u32.to_le_bytes());
        buf.extend_from_slice(&15u32.to_le_bytes());
        // qwen2moe.block_count = 40
        push_str(&mut buf, "qwen2moe.block_count");
        buf.extend_from_slice(&4u32.to_le_bytes());
        buf.extend_from_slice(&40u32.to_le_bytes());
        // qwen2moe.context_length = 131072
        push_str(&mut buf, "qwen2moe.context_length");
        buf.extend_from_slice(&4u32.to_le_bytes());
        buf.extend_from_slice(&131072u32.to_le_bytes());

        std::fs::write(&p, &buf).unwrap();
        let info = inspect_rad(&p);
        assert_eq!(info.format_kind, "gguf");
        assert_eq!(info.format.as_deref(), Some("GGUF v3"));
        assert_eq!(info.architecture.as_deref(), Some("qwen2moe"));
        assert_eq!(info.source_quant.as_deref(), Some("Q4_K_M"));
        assert_eq!(info.n_layers, Some(40));
        assert_eq!(info.n_ctx_train, Some(131072));
        assert_eq!(info.recommended_engine, "llama");
        assert!(info.size_ok);
        let _ = std::fs::remove_file(&p);
    }

    #[test]
    fn classify_all_amd_generations() {
        assert_eq!(classify_amd_gfx(Some("gfx1201")).0, "RDNA4");
        assert!(classify_amd_gfx(Some("gfx1201")).1);
        assert_eq!(classify_amd_gfx(Some("gfx1151")).0, "RDNA3.5 APU");
        assert_eq!(classify_amd_gfx(Some("gfx1100")).0, "RDNA3");
        assert_eq!(classify_amd_gfx(Some("gfx1100")).3, "llama-rocm");
        assert_eq!(classify_amd_gfx(Some("gfx1031")).2, Some("10.3.0"));
        assert_eq!(classify_amd_gfx(Some("gfx1031")).3, "llama-vulkan");
        assert_eq!(classify_amd_gfx(Some("gfx942")).0, "CDNA3");
        assert_eq!(format_gfx_version(120001), "gfx1201");
        assert_eq!(format_gfx_version(90010), "gfx90a");
    }

    #[test]
    fn mock_gpus_supports_modes() {
        std::env::set_var("RADCTL_MOCK_GPUS", "mixed");
        let gpus = detect_gpus();
        std::env::remove_var("RADCTL_MOCK_GPUS");
        assert_eq!(gpus.len(), 3);
        assert_eq!(gpus[0].arch_family, "RDNA4");
        assert_eq!(gpus[1].arch_family, "RDNA3");
        assert!(gpus[2].is_apu);
    }

    #[test]
    fn gguf_shard_parser_works() {
        assert_eq!(
            parse_gguf_shard("Qwen3-Coder-Q4_K_M-00001-of-00003.gguf"),
            Some(("Qwen3-Coder-Q4_K_M".into(), 1, 3))
        );
        assert_eq!(
            parse_gguf_shard("Qwen3-Coder-Q4_K_M-00002-of-00003.gguf"),
            Some(("Qwen3-Coder-Q4_K_M".into(), 2, 3))
        );
        assert_eq!(parse_gguf_shard("single-model-Q4_K_M.gguf"), None);
    }
}
