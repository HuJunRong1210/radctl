//! 精选模型目录（.rad + .gguf）、Hugging Face 在线搜索、文件列举与断点续传下载器。

use crate::models::find_tool;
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
            description: "Qwen3.8-27B Dense 旋转 int8 容器，兼容标准模式与 KVMem 256K 模式。".into(),
            tags: vec!["RAD2".into(), "Dense".into(), "视觉".into(), "KVMem兼容".into()],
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
        .get("https://huggingface.co/api/models")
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
    let url = format!("https://huggingface.co/api/models/{repo}/tree/main?recursive=true");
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
        let download_url = format!("https://huggingface.co/{repo}/resolve/main/{path}");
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

fn verify_sha256_file(path: &Path, expected: &str) -> Result<bool, String> {
    let tool = find_tool("sha256sum").ok_or_else(|| "未找到 sha256sum 工具".to_string())?;
    let out = std::process::Command::new(tool)
        .arg(path)
        .output()
        .map_err(|e| format!("执行 sha256sum 失败: {e}"))?;
    if !out.status.success() {
        return Err("sha256sum 执行失败".into());
    }
    let line = String::from_utf8_lossy(&out.stdout);
    let actual = line.split_whitespace().next().unwrap_or("");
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
        self.tasks.lock().unwrap().clone()
    }

    pub fn cancel(&self, id: &str) -> bool {
        if let Some(flag) = self.cancels.lock().unwrap().get(id) {
            flag.store(true, Ordering::SeqCst);
            true
        } else {
            false
        }
    }

    pub fn remove(&self, id: &str) {
        self.cancel(id);
        self.tasks.lock().unwrap().retain(|t| t.id != id);
    }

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

        // 防止重复下载同一个目标文件
        {
            let tasks = self.tasks.lock().unwrap();
            if tasks.iter().any(|t| {
                t.dest_path == final_path.display().to_string()
                    && matches!(t.status.as_str(), "queued" | "downloading" | "verifying")
            }) {
                return Err(format!("已在下载队列中: {safe_name}"));
            }
        }

        let id = format!("dl-{}-{}", now_ms(), safe_name.len());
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
        self.tasks.lock().unwrap().insert(0, task.clone());
        let _ = app.emit("download-progress", task.clone());

        let tasks_ref = self.tasks.clone();
        let cancels_ref = self.cancels.clone();
        let task_id = id.clone();

        tauri::async_runtime::spawn(async move {
            let update = |f: &dyn Fn(&mut DownloadTask)| {
                let snap = {
                    let mut g = tasks_ref.lock().unwrap();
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
                .build()
            {
                Ok(c) => c,
                Err(e) => {
                    update(&|t| {
                        t.status = "failed".into();
                        t.error = Some(format!("HTTP 客户端初始化失败: {e}"));
                    });
                    cancels_ref.lock().unwrap().remove(&task_id);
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
                    cancels_ref.lock().unwrap().remove(&task_id);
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
                cancels_ref.lock().unwrap().remove(&task_id);
                return;
            } else {
                let resumed = resp.status() == reqwest::StatusCode::PARTIAL_CONTENT;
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
                        cancels_ref.lock().unwrap().remove(&task_id);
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
                        cancels_ref.lock().unwrap().remove(&task_id);
                        return;
                    }
                    match resp.chunk().await {
                        Ok(Some(chunk)) => {
                            if let Err(e) = file.write_all(&chunk).await {
                                update(&|t| {
                                    t.status = "failed".into();
                                    t.error = Some(format!("写入磁盘失败: {e}"));
                                });
                                cancels_ref.lock().unwrap().remove(&task_id);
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
                            cancels_ref.lock().unwrap().remove(&task_id);
                            return;
                        }
                    }
                }
                if let Err(e) = file.flush().await {
                    update(&|t| {
                        t.status = "failed".into();
                        t.error = Some(format!("刷盘失败: {e}"));
                    });
                    cancels_ref.lock().unwrap().remove(&task_id);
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
                            cancels_ref.lock().unwrap().remove(&task_id);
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
                cancels_ref.lock().unwrap().remove(&task_id);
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
            cancels_ref.lock().unwrap().remove(&task_id);
        });

        Ok(task)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
