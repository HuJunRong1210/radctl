//! 精选模型目录（.rad + .gguf）、Hugging Face 在线搜索、文件列举与断点续传下载器。


use crate::server::now_ms;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter};
use tokio::io::AsyncWriteExt;

#[derive(Serialize, Clone, Debug)]
pub struct CatalogModel {
    pub id: String,
    pub display_name: String,
    pub repo_id: String,
    /// 若已知确切文件名可直接一键下载；为空则先列举仓库文件供自由挑选量化
    pub file_name: Option<String>,
    /// "rad" | "gguf"
    pub format_kind: String,
    pub architecture: String,
    pub quant: String,
    pub approx_size_bytes: u64,
    pub n_ctx_train: u64,
    pub n_expert: u64,
    pub has_vision: bool,
    pub draft_arch: Option<String>,
    pub sha256: Option<String>,
    pub category: String,
    pub min_tier_label: String,
    pub description: String,
    pub tags: Vec<String>,
}

#[derive(Serialize, Clone, Debug)]
pub struct HfRepoSummary {
    pub repo_id: String,
    pub author: String,
    pub downloads: u64,
    pub likes: u64,
    pub updated_at: String,
    pub pipeline_tag: String,
    pub tags: Vec<String>,
    /// "rad" | "gguf" | "mixed"
    pub detected_format: String,
}

#[derive(Serialize, Clone, Debug)]
pub struct HfFileInfo {
    pub repo_id: String,
    pub path: String,
    pub file_name: String,
    pub size_bytes: u64,
    pub sha256: Option<String>,
    pub download_url: String,
    /// "rad" | "gguf" | "mmproj"
    pub kind: String,
    pub quant: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct DownloadTask {
    pub id: String,
    pub repo_id: String,
    pub file_name: String,
    pub url: String,
    pub dest_path: String,
    /// queued | downloading | verifying | completed | cancelled | failed
    pub status: String,
    pub downloaded_bytes: u64,
    pub total_bytes: u64,
    pub speed_bps: f64,
    pub eta_secs: Option<u64>,
    pub sha256_expected: Option<String>,
    pub sha256_ok: Option<bool>,
    pub error: Option<String>,
    pub started_at: i64,
}

pub fn curated_catalog() -> Vec<CatalogModel> {
    const GIB: u64 = 1024 * 1024 * 1024;
    vec![
        // --- .rad（Radiance / RDNA4 原生极速）---
        CatalogModel {
            id: "qwen4-35b-a3b-iq3r-v4-df2".into(),
            display_name: "Qwen4-35B-A3B IQ3R-V4 + DFlash2".into(),
            repo_id: "davetha/Qwen4-35B-A3B-Radiance-IQ3R-V4-DFlash2".into(),
            file_name: Some("qwen4-35b-a3b-iq3r-v4-df2.rad".into()),
            format_kind: "rad".into(),
            architecture: "qwen4exp".into(),
            quant: "IQ3R-V4".into(),
            approx_size_bytes: 38_763_888_640,
            n_ctx_train: 1_048_576,
            n_expert: 256,
            has_vision: true,
            draft_arch: Some("DFlash2DraftModel".into()),
            sha256: Some("f221a7ed6df34e5ba7c93aa8279a630b8e077e51b138b7ab3b29acfd059b27f5".into()),
            category: "主力 / 代码".into(),
            min_tier_label: "16G+ RDNA4 (NVMe)".into(),
            description: "16G 显存 + 16G 内存实测 128K 上下文、330-350 t/s 解码，n-gram 表只读走 NVMe。".into(),
            tags: vec!["RAD2".into(), "MoE".into(), "视觉".into(), "DFlash2".into(), "推荐".into()],
        },
        CatalogModel {
            id: "qwen4-35b-a3b-iq8r-rtn".into(),
            display_name: "Qwen4-35B-A3B IQ8R + DFlash2".into(),
            repo_id: "StillDeadcode/qwen4-35b-a3b-iq8r-rtn".into(),
            file_name: Some("qwen4-35b-a3b-iq8r-df2-1215.rad".into()),
            format_kind: "rad".into(),
            architecture: "qwen4exp".into(),
            quant: "IQ8R".into(),
            approx_size_bytes: 54 * GIB,
            n_ctx_train: 1_048_576,
            n_expert: 256,
            has_vision: true,
            draft_arch: Some("DFlash2DraftModel".into()),
            sha256: None,
            category: "高质量 / 大显存".into(),
            min_tier_label: "32G+ RDNA4 / 双卡".into(),
            description: "旋转 int8 高精度版本，附带 DFlash2 长上下文草稿与视觉塔。".into(),
            tags: vec!["RAD2".into(), "MoE".into(), "视觉".into(), "DFlash2".into()],
        },
        CatalogModel {
            id: "gemma4-26b-a4b-iq8r-rad".into(),
            display_name: "Gemma 4 26B-A4B IQ8R".into(),
            repo_id: "1337Hero/gemma4-26b-a4b-iq8r-radiance".into(),
            file_name: None,
            format_kind: "rad".into(),
            architecture: "gemma4".into(),
            quant: "IQ8R".into(),
            approx_size_bytes: 28 * GIB,
            n_ctx_train: 131_072,
            n_expert: 128,
            has_vision: true,
            draft_arch: None,
            sha256: None,
            category: "通用 / 多模态".into(),
            min_tier_label: "24G-32G RDNA4".into(),
            description: "1337Hero 制作的 Gemma 4 MoE 旋转 int8 容器，点击查看文件选择具体量化。".into(),
            tags: vec!["RAD2".into(), "MoE".into(), "视觉".into()],
        },
        CatalogModel {
            id: "inkling-2-mini-i8-u6e".into(),
            display_name: "Inkling 2 Mini i8/u6e + DFlash2".into(),
            repo_id: "kr4ckhe4d/inkling-2-mini-i8-u6e-dflash2-radiance".into(),
            file_name: None,
            format_kind: "rad".into(),
            architecture: "inkling2".into(),
            quant: "i8+u6e".into(),
            approx_size_bytes: 24 * GIB,
            n_ctx_train: 131_072,
            n_expert: 64,
            has_vision: true,
            draft_arch: Some("DFlash2DraftModel".into()),
            sha256: None,
            category: "主力 / 代码".into(),
            min_tier_label: "24G-32G RDNA4".into(),
            description: "int8 注意力 + 6-bit 专家 + DFlash2 + 视觉，R9700 单卡 164 t/s。".into(),
            tags: vec!["RAD2".into(), "MoE".into(), "视觉".into(), "DFlash2".into()],
        },
        CatalogModel {
            id: "qwen3.8-27b-uncensored-iq8r".into(),
            display_name: "Qwen3.8-27B Uncensored IQ8R".into(),
            repo_id: "1337Hero/qwen3.8-27b-uncensored-iq8r-radiance".into(),
            file_name: None,
            format_kind: "rad".into(),
            architecture: "qwen35".into(),
            quant: "IQ8R".into(),
            approx_size_bytes: 28 * GIB,
            n_ctx_train: 262_144,
            n_expert: 0,
            has_vision: true,
            draft_arch: Some("DFlash2DraftModel".into()),
            sha256: None,
            category: "Dense / 高精度".into(),
            min_tier_label: "32G RDNA4".into(),
            description: "Qwen3.8-27B Dense 旋转 int8 容器，兼容标准模式。".into(),
            tags: vec!["RAD2".into(), "Dense".into(), "视觉".into()],
        },
        CatalogModel {
            id: "qwen3.8-next-flash-iqr-v4".into(),
            display_name: "Qwen3.8-Flash-Next IQR-V4 (超大 MoE)".into(),
            repo_id: "StillDeadcode/qwen3.8-next-flash-iqr-v4".into(),
            file_name: None,
            format_kind: "rad".into(),
            architecture: "qwen3next".into(),
            quant: "IQR-V4".into(),
            approx_size_bytes: 64 * GIB,
            n_ctx_train: 262_144,
            n_expert: 512,
            has_vision: true,
            draft_arch: Some("MTP (3)".into()),
            sha256: None,
            category: "高质量 / 大显存".into(),
            min_tier_label: "双卡 R9700 / 32G+ RAM".into(),
            description: "旗舰级 MoE 模型，内置 MTP depth-3 投机头与视觉塔，支持专家分层与磁盘 n-gram。".into(),
            tags: vec!["RAD2".into(), "超大MoE".into(), "视觉".into(), "MTP".into()],
        },
        // --- .gguf（llama-server 全 AMD 显卡通用：RDNA1/2/3/3.5/4、APU、CDNA、Vega）---
        CatalogModel {
            id: "qwen3-8b-gguf".into(),
            display_name: "Qwen3-8B (GGUF 自由选量化)".into(),
            repo_id: "unsloth/Qwen3-8B-GGUF".into(),
            file_name: None,
            format_kind: "gguf".into(),
            architecture: "qwen3".into(),
            quant: "多档可选".into(),
            approx_size_bytes: 5 * GIB,
            n_ctx_train: 131_072,
            n_expert: 0,
            has_vision: false,
            draft_arch: None,
            sha256: None,
            category: "轻量 / 入门".into(),
            min_tier_label: "6G-8G 全 AMD 显卡".into(),
            description: "适配 RX 6600/6700/7600 及核显 APU，Vulkan/ROCm 均可流畅运行。".into(),
            tags: vec!["GGUF".into(), "全AMD通用".into(), "Vulkan".into(), "轻量".into()],
        },
        CatalogModel {
            id: "qwen3-14b-gguf".into(),
            display_name: "Qwen3-14B (GGUF 自由选量化)".into(),
            repo_id: "unsloth/Qwen3-14B-GGUF".into(),
            file_name: None,
            format_kind: "gguf".into(),
            architecture: "qwen3".into(),
            quant: "多档可选".into(),
            approx_size_bytes: 9 * GIB,
            n_ctx_train: 131_072,
            n_expert: 0,
            has_vision: false,
            draft_arch: None,
            sha256: None,
            category: "主流 / 均衡".into(),
            min_tier_label: "12G-16G 全 AMD 显卡".into(),
            description: "适合 RX 6700 XT / 7700 XT / 9060 XT 等 12-16GB 显卡的均衡主力模型。".into(),
            tags: vec!["GGUF".into(), "全AMD通用".into(), "Vulkan".into()],
        },
        CatalogModel {
            id: "qwen3-30b-a3b-gguf".into(),
            display_name: "Qwen3-30B-A3B MoE (GGUF 自由选量化)".into(),
            repo_id: "unsloth/Qwen3-30B-A3B-GGUF".into(),
            file_name: None,
            format_kind: "gguf".into(),
            architecture: "qwen3moe".into(),
            quant: "多档可选".into(),
            approx_size_bytes: 18 * GIB,
            n_ctx_train: 131_072,
            n_expert: 128,
            has_vision: false,
            draft_arch: None,
            sha256: None,
            category: "主力 / 代码".into(),
            min_tier_label: "16G+ / Strix Halo APU".into(),
            description: "高性价比 30B MoE 模型，RDNA2/3/3.5 APU/RDNA4 均可通过 llama-server 分层跑起。".into(),
            tags: vec!["GGUF".into(), "MoE".into(), "全AMD通用".into(), "APU推荐".into()],
        },
        CatalogModel {
            id: "gemma-3-12b-it-gguf".into(),
            display_name: "Gemma 3 12B IT (GGUF + 视觉)".into(),
            repo_id: "unsloth/gemma-3-12b-it-GGUF".into(),
            file_name: None,
            format_kind: "gguf".into(),
            architecture: "gemma3".into(),
            quant: "多档可选".into(),
            approx_size_bytes: 8 * GIB,
            n_ctx_train: 131_072,
            n_expert: 0,
            has_vision: true,
            draft_arch: None,
            sha256: None,
            category: "通用 / 多模态".into(),
            min_tier_label: "10G-16G 全 AMD 显卡".into(),
            description: "多语言与视觉理解兼顾，可顺带下载 mmproj 文件启用图片输入。".into(),
            tags: vec!["GGUF".into(), "全AMD通用".into(), "视觉".into()],
        },
        CatalogModel {
            id: "qwen2.5-coder-7b-gguf".into(),
            display_name: "Qwen2.5-Coder-7B-Instruct (GGUF)".into(),
            repo_id: "bartowski/Qwen2.5-Coder-7B-Instruct-GGUF".into(),
            file_name: None,
            format_kind: "gguf".into(),
            architecture: "qwen2".into(),
            quant: "多档可选".into(),
            approx_size_bytes: 5 * GIB,
            n_ctx_train: 32_768,
            n_expert: 0,
            has_vision: false,
            draft_arch: None,
            sha256: None,
            category: "轻量 / 入门".into(),
            min_tier_label: "6G-8G 全 AMD 显卡".into(),
            description: "经典轻量化代码补全与本地助手，几乎所有老款 AMD 显卡和笔记本核显都能跑。".into(),
            tags: vec!["GGUF".into(), "代码".into(), "全AMD通用".into()],
        },
    ]
}

/// Hugging Face 镜像源解析：环境变量 HF_ENDPOINT 优先，其次设置文件 hf_endpoint，最后官方。
/// 返回不带尾斜杠的 base URL。
pub fn hf_base_url() -> String {
    let env = std::env::var("HF_ENDPOINT").unwrap_or_default();
    let v = env.trim();
    if !v.is_empty() {
        return normalize_hf_base(v);
    }
    let settings = crate::models::load_settings();
    let v = settings.hf_endpoint.trim();
    if !v.is_empty() {
        return normalize_hf_base(v);
    }
    "https://huggingface.co".to_string()
}

/// 规范化镜像 base：缺 scheme 时补 https://，去掉尾斜杠。
fn normalize_hf_base(v: &str) -> String {
    let v = v.trim().trim_end_matches('/');
    if v.starts_with("http://") || v.starts_with("https://") {
        v.to_string()
    } else {
        format!("https://{v}")
    }
}

/// 把 huggingface.co 的 URL 改写为当前镜像 base（非 HF 直链原样放行）。
/// 在 DownloadManager::start() 入库前调用，使任务存储的 url 即为镜像地址。
pub fn rewrite_hf_url(url: &str) -> String {
    let base = hf_base_url();
    if base == "https://huggingface.co" {
        return url.to_string();
    }
    let lower = url.to_ascii_lowercase();
    for scheme in ["https://huggingface.co", "http://huggingface.co"] {
        if lower.strip_prefix(scheme).is_some() {
            // 按原 URL 的 scheme 长度切分，保留路径部分原始大小写
            return format!("{base}{}", &url[scheme.len()..]);
        }
    }
    url.to_string()
}

fn hf_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(20))
        .user_agent("radctl/0.3.0")
        .build()
        .map_err(|e| format!("初始化 HTTP 客户端失败: {e}"))
}

pub async fn hf_search_models(
    query: &str,
    format_filter: &str,
    limit: usize,
) -> Result<Vec<HfRepoSummary>, String> {
    let client = hf_client()?;
    let trimmed = query.trim();
    let effective_query = if trimmed.is_empty() {
        match format_filter {
            "rad" => "radiance".to_string(),
            "gguf" => "GGUF".to_string(),
            _ => "qwen".to_string(),
        }
    } else if format_filter == "rad" && !trimmed.to_ascii_lowercase().contains("rad") {
        format!("{trimmed} radiance")
    } else if format_filter == "gguf" && !trimmed.to_ascii_lowercase().contains("gguf") {
        format!("{trimmed} gguf")
    } else {
        trimmed.to_string()
    };

    let lim = limit.clamp(5, 50);
    let resp = client
        .get(format!("{}/api/models", hf_base_url()))
        .query(&[
            ("search", effective_query.as_str()),
            ("sort", "downloads"),
            ("direction", "-1"),
            ("limit", &lim.to_string()),
        ])
        .send()
        .await
        .map_err(|e| format!("连接 Hugging Face 失败: {e}"))?;

    if !resp.status().is_success() {
        return Err(format!("Hugging Face API 返回 HTTP {}", resp.status()));
    }
    let arr: Vec<serde_json::Value> = resp
        .json()
        .await
        .map_err(|e| format!("解析 Hugging Face 响应失败: {e}"))?;
    let mut out = Vec::new();
    for item in arr {
        let repo_id = item
            .get("id")
            .or_else(|| item.get("modelId"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        if repo_id.is_empty() {
            continue;
        }
        let author = item
            .get("author")
            .and_then(|v| v.as_str())
            .unwrap_or_else(|| repo_id.split('/').next().unwrap_or(""))
            .to_string();
        let downloads = item.get("downloads").and_then(|v| v.as_u64()).unwrap_or(0);
        let likes = item.get("likes").and_then(|v| v.as_u64()).unwrap_or(0);
        let updated_at = item
            .get("lastModified")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let pipeline_tag = item
            .get("pipeline_tag")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let tags: Vec<String> = item
            .get("tags")
            .and_then(|v| v.as_array())
            .map(|a| {
                a.iter()
                    .filter_map(|x| x.as_str().map(String::from))
                    .take(12)
                    .collect()
            })
            .unwrap_or_default();

        let lower_id = repo_id.to_ascii_lowercase();
        let has_rad = lower_id.contains("rad")
            || tags.iter().any(|t| t.eq_ignore_ascii_case("radiance"));
        let has_gguf = lower_id.contains("gguf")
            || tags.iter().any(|t| t.eq_ignore_ascii_case("gguf"));
        let detected_format = match (has_rad, has_gguf) {
            (true, true) => "mixed",
            (true, false) => "rad",
            (false, true) => "gguf",
            (false, false) => "unknown",
        }
        .to_string();

        out.push(HfRepoSummary {
            repo_id,
            author,
            downloads,
            likes,
            updated_at,
            pipeline_tag,
            tags,
            detected_format,
        });
    }
    Ok(out)
}

pub async fn hf_list_repo_files(repo_id: &str) -> Result<Vec<HfFileInfo>, String> {
    let repo = repo_id.trim().trim_matches('/');
    if repo.is_empty() || !repo.contains('/') {
        return Err("无效的 Hugging Face 仓库 ID，格式应为 owner/repo".into());
    }
    let client = hf_client()?;
    let url = format!("{}/api/models/{repo}/tree/main?recursive=true", hf_base_url());
    let resp = client
        .get(&url)
        .send()
        .await
        .map_err(|e| format!("获取仓库文件列表失败: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("获取 {repo} 文件列表失败: HTTP {}", resp.status()));
    }
    let arr: Vec<serde_json::Value> = resp
        .json()
        .await
        .map_err(|e| format!("解析仓库文件列表失败: {e}"))?;

    let mut out = Vec::new();
    for item in arr {
        if item.get("type").and_then(|v| v.as_str()) != Some("file") {
            continue;
        }
        let path = item
            .get("path")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let lower = path.to_ascii_lowercase();
        let kind = if lower.ends_with(".rad") {
            "rad"
        } else if lower.ends_with(".gguf") {
            if lower.contains("mmproj") {
                "mmproj"
            } else {
                "gguf"
            }
        } else {
            continue;
        };
        let file_name = path
            .rsplit('/')
            .next()
            .unwrap_or(&path)
            .to_string();
        let lfs_size = item
            .get("lfs")
            .and_then(|l| l.get("size"))
            .and_then(|v| v.as_u64());
        let size_bytes = lfs_size
            .or_else(|| item.get("size").and_then(|v| v.as_u64()))
            .unwrap_or(0);
        let sha256 = item
            .get("lfs")
            .and_then(|l| l.get("oid"))
            .and_then(|v| v.as_str())
            .map(|s| s.strip_prefix("sha256:").unwrap_or(s).to_string());
        let download_url = format!("{}/{repo}/resolve/main/{path}", hf_base_url());
        let quant = crate::models::extract_quant_from_name(&file_name);

        out.push(HfFileInfo {
            repo_id: repo.to_string(),
            path,
            file_name,
            size_bytes,
            sha256,
            download_url,
            kind: kind.into(),
            quant,
        });
    }
    out.sort_by(|a, b| a.kind.cmp(&b.kind).then(a.size_bytes.cmp(&b.size_bytes)));
    Ok(out)
}

/// 查询目标目录所在分区的剩余可用字节数。
#[cfg(unix)]
pub fn free_disk_bytes(dir: &Path) -> Option<u64> {
    use std::ffi::CString;
    let probe = if dir.exists() {
        dir.to_path_buf()
    } else {
        dir.ancestors().find(|p| p.exists())?.to_path_buf()
    };
    let cpath = CString::new(probe.to_string_lossy().as_bytes()).ok()?;
    let mut st: libc::statvfs = unsafe { std::mem::zeroed() };
    let rc = unsafe { libc::statvfs(cpath.as_ptr(), &mut st) };
    if rc == 0 {
        Some((st.f_bavail as u64).saturating_mul(st.f_frsize as u64))
    } else {
        None
    }
}

#[cfg(not(unix))]
pub fn free_disk_bytes(_dir: &Path) -> Option<u64> {
    None
}

/// 内嵌 SHA-256 实现（标准 FIPS 180-4），不再依赖系统 sha256sum。
/// 校验失败或读取失败时返回 Err，调用方一律不 rename 落盘。
struct Sha256 {
    state: [u32; 8],
    buf: [u8; 64],
    buf_len: usize,
    total_len: u64,
}

const SHA256_K: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
];

impl Sha256 {
    fn new() -> Self {
        Self {
            state: [
                0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
                0x5be0cd19,
            ],
            buf: [0u8; 64],
            buf_len: 0,
            total_len: 0,
        }
    }

    fn compress(state: &mut [u32; 8], block: &[u8; 64]) {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes(block[i * 4..i * 4 + 4].try_into().unwrap());
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }
        let (mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h) = (
            state[0], state[1], state[2], state[3], state[4], state[5], state[6], state[7],
        );
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let t1 = h
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(SHA256_K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let t2 = s0.wrapping_add(maj);
            h = g;
            g = f;
            f = e;
            e = d.wrapping_add(t1);
            d = c;
            c = b;
            b = a;
            a = t1.wrapping_add(t2);
        }
        state[0] = state[0].wrapping_add(a);
        state[1] = state[1].wrapping_add(b);
        state[2] = state[2].wrapping_add(c);
        state[3] = state[3].wrapping_add(d);
        state[4] = state[4].wrapping_add(e);
        state[5] = state[5].wrapping_add(f);
        state[6] = state[6].wrapping_add(g);
        state[7] = state[7].wrapping_add(h);
    }

    fn update(&mut self, mut data: &[u8]) {
        self.total_len = self.total_len.wrapping_add(data.len() as u64);
        while !data.is_empty() {
            let take = (64 - self.buf_len).min(data.len());
            self.buf[self.buf_len..self.buf_len + take].copy_from_slice(&data[..take]);
            self.buf_len += take;
            data = &data[take..];
            if self.buf_len == 64 {
                let block = self.buf;
                Self::compress(&mut self.state, &block);
                self.buf_len = 0;
            }
        }
    }

    fn finalize(mut self) -> [u8; 32] {
        let bit_len = self.total_len.wrapping_mul(8);
        self.update(&[0x80]);
        while self.buf_len != 56 {
            self.update(&[0]);
        }
        let mut len_block = [0u8; 8];
        len_block.copy_from_slice(&bit_len.to_be_bytes());
        self.update(&len_block);
        let mut out = [0u8; 32];
        for (i, word) in self.state.iter().enumerate() {
            out[i * 4..i * 4 + 4].copy_from_slice(&word.to_be_bytes());
        }
        out
    }
}

#[cfg(test)]
fn sha256_hex(data: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(data);
    h.finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn verify_sha256_file(path: &Path, expected: &str) -> Result<bool, String> {
    let mut file = std::fs::File::open(path).map_err(|e| format!("打开文件失败: {e}"))?;
    let mut h = Sha256::new();
    let mut chunk = [0u8; 65536];
    loop {
        let n = std::io::Read::read(&mut file, &mut chunk)
            .map_err(|e| format!("读取文件失败: {e}"))?;
        if n == 0 {
            break;
        }
        h.update(&chunk[..n]);
    }
    let actual = h
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    Ok(actual.eq_ignore_ascii_case(expected.trim()))
}

pub struct DownloadManager {
    tasks: Arc<Mutex<Vec<DownloadTask>>>,
    cancels: Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>,
}

impl Default for DownloadManager {
    fn default() -> Self {
        Self {
            tasks: Arc::new(Mutex::new(Vec::new())),
            cancels: Arc::new(Mutex::new(HashMap::new())),
        }
    }
}

impl DownloadManager {
    pub fn list(&self) -> Vec<DownloadTask> {
        self.tasks.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    pub fn cancel(&self, id: &str) -> bool {
        if let Some(flag) = self.cancels.lock().unwrap_or_else(|e| e.into_inner()).get(id) {
            flag.store(true, Ordering::SeqCst);
            true
        } else {
            false
        }
    }

    pub fn remove(&self, id: &str) {
        self.cancel(id);
        self.tasks.lock().unwrap_or_else(|e| e.into_inner()).retain(|t| t.id != id);
    }

    #[allow(clippy::too_many_arguments)]
    pub fn start(
        &self,
        app: AppHandle,
        repo_id: String,
        file_name: String,
        url: String,
        dest_dir: String,
        expected_size: u64,
        sha256_expected: Option<String>,
    ) -> Result<DownloadTask, String> {
        let safe_name = Path::new(&file_name)
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or_else(|| "无效的文件名".to_string())?
            .to_string();
        let url = rewrite_hf_url(&url);
        if !url.starts_with("http://") && !url.starts_with("https://") {
            return Err("下载链接必须以 http:// 或 https:// 开头".into());
        }
        let dir = PathBuf::from(dest_dir.trim());
        std::fs::create_dir_all(&dir)
            .map_err(|e| format!("创建模型目录失败 ({}): {e}", dir.display()))?;
        let final_path = dir.join(&safe_name);
        let part_path = dir.join(format!("{safe_name}.part"));

        let existing = std::fs::metadata(&part_path).map(|m| m.len()).unwrap_or(0);
        if expected_size > 0 {
            let need = expected_size.saturating_sub(existing);
            if let Some(free) = free_disk_bytes(&dir) {
                let margin = 256 * 1024 * 1024u64;
                if free < need.saturating_add(margin) {
                    return Err(format!(
                        "目标磁盘剩余空间不足（剩余 {:.2} GiB，还需下载 {:.2} GiB）",
                        free as f64 / 1073741824.0,
                        need as f64 / 1073741824.0
                    ));
                }
            }
        }

        // 并发上限：同时下载/校验任务至多 2 个
        {
            let tasks = self.tasks.lock().unwrap_or_else(|e| e.into_inner());
            let active = tasks
                .iter()
                .filter(|t| matches!(t.status.as_str(), "downloading" | "verifying"))
                .count();
            if active >= 2 {
                return Err("同时下载任务已达上限（2 个），请等待当前任务完成后再试".into());
            }
        }

        // 防止重复下载同一个目标文件
        {
            let tasks = self.tasks.lock().unwrap_or_else(|e| e.into_inner());
            if tasks.iter().any(|t| {
                t.dest_path == final_path.display().to_string()
                    && matches!(t.status.as_str(), "queued" | "downloading" | "verifying")
            }) {
                return Err(format!("已在下载队列中: {safe_name}"));
            }
        }

        static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let seq = SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let id = format!("dl-{}-{}-{}", now_ms(), safe_name.len(), seq);
        let task = DownloadTask {
            id: id.clone(),
            repo_id,
            file_name: safe_name,
            url: url.clone(),
            dest_path: final_path.display().to_string(),
            status: "downloading".into(),
            downloaded_bytes: existing,
            total_bytes: expected_size,
            speed_bps: 0.0,
            eta_secs: None,
            sha256_expected: sha256_expected.clone(),
            sha256_ok: None,
            error: None,
            started_at: now_ms(),
        };

        let cancel_flag = Arc::new(AtomicBool::new(false));
        self.cancels
            .lock()
            .unwrap()
            .insert(id.clone(), cancel_flag.clone());
        self.tasks.lock().unwrap_or_else(|e| e.into_inner()).insert(0, task.clone());
        let _ = app.emit("download-progress", task.clone());

        let tasks_ref = self.tasks.clone();
        let cancels_ref = self.cancels.clone();
        let task_id = id.clone();

        tauri::async_runtime::spawn(async move {
            let update = |f: &dyn Fn(&mut DownloadTask)| {
                let snap = {
                    let mut g = tasks_ref.lock().unwrap_or_else(|e| e.into_inner());
                    if let Some(t) = g.iter_mut().find(|x| x.id == task_id) {
                        f(t);
                        Some(t.clone())
                    } else {
                        None
                    }
                };
                if let Some(s) = snap {
                    let _ = app.emit("download-progress", s);
                }
            };

            let client = match reqwest::Client::builder()
                .user_agent("radctl/0.3.0")
                .connect_timeout(std::time::Duration::from_secs(20))
                .build()
            {
                Ok(c) => c,
                Err(e) => {
                    update(&|t| {
                        t.status = "failed".into();
                        t.error = Some(format!("HTTP 客户端初始化失败: {e}"));
                    });
                    cancels_ref.lock().unwrap_or_else(|e| e.into_inner()).remove(&task_id);
                    return;
                }
            };

            let mut req = client.get(&url);
            let mut offset = existing;
            if offset > 0 {
                req = req.header(reqwest::header::RANGE, format!("bytes={offset}-"));
            }

            let mut resp = match req.send().await {
                Ok(r) => r,
                Err(e) => {
                    update(&|t| {
                        t.status = "failed".into();
                        t.error = Some(format!("下载请求失败: {e}"));
                    });
                    cancels_ref.lock().unwrap_or_else(|e| e.into_inner()).remove(&task_id);
                    return;
                }
            };

            if resp.status() == reqwest::StatusCode::RANGE_NOT_SATISFIABLE && expected_size > 0 && offset >= expected_size {
                // .part 已经完整
            } else if !resp.status().is_success() {
                update(&|t| {
                    t.status = "failed".into();
                    t.error = Some(format!("服务器返回 HTTP {}", resp.status()));
                });
                cancels_ref.lock().unwrap_or_else(|e| e.into_inner()).remove(&task_id);
                return;
            } else {
                let mut resumed = resp.status() == reqwest::StatusCode::PARTIAL_CONTENT;
                if resumed {
                    // 校验 Content-Range 起点：镜像/代理返回错位 206 时从 0 重写，避免数据重复追加污染 .part
                    let range_ok = resp
                        .headers()
                        .get(reqwest::header::CONTENT_RANGE)
                        .and_then(|v| v.to_str().ok())
                        .and_then(|v| v.strip_prefix("bytes "))
                        .and_then(|v| v.split('-').next())
                        .and_then(|v| v.trim().parse::<u64>().ok())
                        .map(|start| start == offset)
                        .unwrap_or(false);
                    if !range_ok {
                        resumed = false;
                    }
                }
                if !resumed {
                    offset = 0;
                }
                let cl = resp.content_length().unwrap_or(0);
                let total = if resumed && cl > 0 {
                    offset + cl
                } else if cl > 0 {
                    cl
                } else {
                    expected_size
                };
                update(&|t| {
                    t.downloaded_bytes = offset;
                    if total > 0 {
                        t.total_bytes = total;
                    }
                });

                let file_res = if resumed {
                    tokio::fs::OpenOptions::new()
                        .create(true)
                        .append(true)
                        .open(&part_path)
                        .await
                } else {
                    tokio::fs::File::create(&part_path).await
                };
                let mut file = match file_res {
                    Ok(f) => f,
                    Err(e) => {
                        update(&|t| {
                            t.status = "failed".into();
                            t.error = Some(format!("打开临时文件失败: {e}"));
                        });
                        cancels_ref.lock().unwrap_or_else(|e| e.into_inner()).remove(&task_id);
                        return;
                    }
                };

                let t_start = std::time::Instant::now();
                let start_offset = offset;
                let mut last_emit = std::time::Instant::now();

                loop {
                    if cancel_flag.load(Ordering::SeqCst) {
                        let _ = file.flush().await;
                        update(&|t| {
                            t.status = "cancelled".into();
                            t.downloaded_bytes = offset;
                            t.speed_bps = 0.0;
                            t.eta_secs = None;
                        });
                        cancels_ref.lock().unwrap_or_else(|e| e.into_inner()).remove(&task_id);
                        return;
                    }
                    match resp.chunk().await {
                        Ok(Some(chunk)) => {
                            if let Err(e) = file.write_all(&chunk).await {
                                update(&|t| {
                                    t.status = "failed".into();
                                    t.error = Some(format!("写入磁盘失败: {e}"));
                                });
                                cancels_ref.lock().unwrap_or_else(|e| e.into_inner()).remove(&task_id);
                                return;
                            }
                            offset += chunk.len() as u64;
                            if last_emit.elapsed().as_millis() >= 250 {
                                let elapsed = t_start.elapsed().as_secs_f64().max(0.1);
                                let speed = (offset.saturating_sub(start_offset)) as f64 / elapsed;
                                let eta = if total > offset && speed > 1.0 {
                                    Some(((total - offset) as f64 / speed) as u64)
                                } else {
                                    None
                                };
                                update(&|t| {
                                    t.downloaded_bytes = offset;
                                    t.speed_bps = speed;
                                    t.eta_secs = eta;
                                });
                                last_emit = std::time::Instant::now();
                            }
                        }
                        Ok(None) => break,
                        Err(e) => {
                            let _ = file.flush().await;
                            update(&|t| {
                                t.status = "failed".into();
                                t.downloaded_bytes = offset;
                                t.error = Some(format!("网络传输中断（可继续断点续传）: {e}"));
                            });
                            cancels_ref.lock().unwrap_or_else(|e| e.into_inner()).remove(&task_id);
                            return;
                        }
                    }
                }
                if let Err(e) = file.flush().await {
                    update(&|t| {
                        t.status = "failed".into();
                        t.error = Some(format!("刷盘失败: {e}"));
                    });
                    cancels_ref.lock().unwrap_or_else(|e| e.into_inner()).remove(&task_id);
                    return;
                }
            }

            // 落盘后大小校验（expected_size > 0 时）：与服务端声明不符则保留 .part 并失败
            if expected_size > 0 {
                let actual = tokio::fs::metadata(&part_path).await.map(|m| m.len()).unwrap_or(0);
                if actual != expected_size {
                    update(&|t| {
                        t.status = "failed".into();
                        t.error = Some(format!(
                            "下载后大小校验不匹配（实际 {actual} 字节，预期 {expected_size} 字节），已保留 .part 文件"
                        ));
                    });
                    cancels_ref.lock().unwrap_or_else(|e| e.into_inner()).remove(&task_id);
                    return;
                }
            }

            // SHA-256 校验（若有预期哈希且系统有 sha256sum）
            let mut sha_ok = None;
            if let Some(ref exp) = sha256_expected {
                if !exp.trim().is_empty() {
                    update(&|t| {
                        t.status = "verifying".into();
                        t.downloaded_bytes = offset;
                        t.speed_bps = 0.0;
                        t.eta_secs = None;
                    });
                    let pp = part_path.clone();
                    let exp_c = exp.clone();
                    match tokio::task::spawn_blocking(move || verify_sha256_file(&pp, &exp_c)).await {
                        Ok(Ok(true)) => sha_ok = Some(true),
                        Ok(Ok(false)) => {
                            update(&|t| {
                                t.status = "failed".into();
                                t.sha256_ok = Some(false);
                                t.error = Some("SHA-256 校验不匹配，已保留 .part 文件供排查".into());
                            });
                            cancels_ref.lock().unwrap_or_else(|e| e.into_inner()).remove(&task_id);
                            return;
                        }
                        _ => sha_ok = None,
                    }
                }
            }

            if let Err(e) = tokio::fs::rename(&part_path, &final_path).await {
                update(&|t| {
                    t.status = "failed".into();
                    t.error = Some(format!("重命名 .part 文件失败: {e}"));
                });
                cancels_ref.lock().unwrap_or_else(|e| e.into_inner()).remove(&task_id);
                return;
            }

            update(&|t| {
                t.status = "completed".into();
                t.downloaded_bytes = offset;
                if t.total_bytes < offset {
                    t.total_bytes = offset;
                }
                t.speed_bps = 0.0;
                t.eta_secs = Some(0);
                t.sha256_ok = sha_ok;
                t.error = None;
            });
            cancels_ref.lock().unwrap_or_else(|e| e.into_inner()).remove(&task_id);
        });

        Ok(task)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sha256_known_vectors() {
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(
            sha256_hex(b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"),
            "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
        );
    }

    #[test]
    fn curated_catalog_covers_rad_and_gguf() {
        let items = curated_catalog();
        assert!(items.iter().any(|m| m.format_kind == "rad"));
        assert!(items.iter().any(|m| m.format_kind == "gguf"));
        assert!(items.iter().any(|m| m.id.contains("qwen4")));
    }

    #[test]
    fn free_disk_bytes_returns_some_for_tmp() {
        let free = free_disk_bytes(&std::env::temp_dir());
        assert!(free.unwrap_or(0) > 0);
    }
}
