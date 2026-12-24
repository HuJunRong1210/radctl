//! 本地模型库扫描、RAD1 文件头完整性校验、rad-info 元信息解析、GPU 探测与预设持久化。

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::io::Read;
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
}

fn default_engine_mode() -> String {
    "standard".into()
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct KvmemSettings {
    pub binary: String,
    pub radiance_home: String,
    pub rocm_path: String,
    pub host: String,
    pub port: u16,
    pub model_name: String,
    pub model_path: String,
    pub max_model_len: u64,
    pub budget_tokens: u64,
    pub replay_tokens: u64,
    pub max_batched_tokens: u64,
    pub host_mib: u64,
    pub gpu_headroom_mib: u64,
    pub kv_cache_dtype: String,
    pub state_cache_dtype: String,
    pub drafter: String,
    pub speculative_tokens: u64,
    /// SSD 溢出默认关闭，由用户按需开启。
    pub ssd_enabled: bool,
    pub ssd_path: String,
    pub ssd_mib: u64,
}

impl Default for KvmemSettings {
    fn default() -> Self {
        let home = std::env::var("HOME").unwrap_or_else(|_| "/tmp".into());
        let build = format!("{home}/src/kvmem/build/radiance-linux-gfx120x");
        Self {
            binary: format!("{build}/bin/radiance-kvmem-server"),
            radiance_home: format!("{build}/radiance_home"),
            rocm_path: std::env::var("ROCM_PATH").unwrap_or_else(|_| "/opt/rocm".into()),
            host: "127.0.0.1".into(),
            port: 8000,
            model_name: "qwen38".into(),
            model_path: String::new(),
            max_model_len: 262144,
            budget_tokens: 13312,
            replay_tokens: 4096,
            max_batched_tokens: 256,
            host_mib: 3584,
            gpu_headroom_mib: 96,
            kv_cache_dtype: "bf16".into(),
            state_cache_dtype: "f16".into(),
            drafter: "dflash2".into(),
            speculative_tokens: 7,
            ssd_enabled: false,
            ssd_path: format!("{home}/.local/share/kvmem-ssd"),
            ssd_mib: 8192,
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct RadctlSettings {
    pub scan_dirs: Vec<String>,
    #[serde(default)]
    pub presets: BTreeMap<String, ModelPreset>,
    #[serde(default = "default_engine_mode")]
    pub engine_mode: String,
    #[serde(default)]
    pub kvmem: KvmemSettings,
}

impl Default for RadctlSettings {
    fn default() -> Self {
        let home = std::env::var("HOME").unwrap_or_else(|_| "/tmp".into());
        let mut dirs = vec![format!("{home}/文档/ai/Models")];
        let srv = "/srv/models/rad".to_string();
        if Path::new(&srv).exists() {
            dirs.push(srv);
        }
        Self {
            scan_dirs: dirs,
            presets: BTreeMap::new(),
            engine_mode: default_engine_mode(),
            kvmem: KvmemSettings::default(),
        }
    }
}

#[derive(Serialize, Clone, Debug)]
pub struct RadModelInfo {
    pub path: String,
    pub name: String,
    pub file_size: u64,
    pub declared_size: Option<u64>,
    pub size_ok: bool,
    pub format: Option<String>,
    pub architecture: Option<String>,
    pub source_quant: Option<String>,
    pub n_layers: Option<u64>,
    pub n_ctx_train: Option<u64>,
    pub n_expert: Option<u64>,
    pub has_vision: bool,
    pub draft_arch: Option<String>,
    pub draft_block_size: Option<u64>,
    pub parse_error: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
pub struct GpuInfo {
    pub index: u32,
    pub drm: String,
    pub bdf: String,
    pub name: String,
    pub gfx: Option<String>,
    pub vram_total: u64,
    pub vram_used: u64,
    pub vram_visible: u64,
    pub rebar_on: bool,
    pub link_speed: Option<String>,
    pub link_width: Option<u32>,
    pub temp_c: Option<f64>,
    pub power_w: Option<f64>,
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
    std::fs::read_to_string(&p)
        .ok()
        .and_then(|s| serde_json::from_str::<RadctlSettings>(&s).ok())
        .unwrap_or_default()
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

/// 解析 RAD1 文件头中的声明总大小（bytes 8..16, little-endian u64）。
pub fn read_rad_declared_size(path: &Path) -> Option<u64> {
    let mut f = std::fs::File::open(path).ok()?;
    let mut hdr = [0u8; 16];
    f.read_exact(&mut hdr).ok()?;
    if &hdr[0..4] != b"RAD1" {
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
                "text_config.mtp_num_hidden_layers" | "mtp_num_hidden_layers" => {
                    if info.draft_arch.is_none() && v.parse::<u64>().unwrap_or(0) > 0 {
                        info.draft_arch = Some(format!("MTP ({v})"));
                    }
                }
                _ => {}
            }
        }
    }
}

fn split_kv(line: &str) -> Option<(&str, &str)> {
    // rad-info 使用 2 个以上空格分隔键值
    let idx = line.find("  ")?;
    let key = line[..idx].trim();
    let val = line[idx..].trim();
    if key.is_empty() || val.is_empty() {
        return None;
    }
    Some((key, val))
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
    let fallback = format!("/usr/bin/{name}");
    if Path::new(&fallback).exists() {
        return Some(fallback);
    }
    None
}

pub fn inspect_rad(path: &Path) -> RadModelInfo {
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("")
        .to_string();
    let file_size = std::fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    let declared_size = read_rad_declared_size(path);
    let size_ok = match declared_size {
        Some(decl) => decl == file_size,
        None => file_size > 0,
    };

    let mut info = RadModelInfo {
        path: path.display().to_string(),
        name,
        file_size,
        declared_size,
        size_ok,
        format: None,
        architecture: None,
        source_quant: None,
        n_layers: None,
        n_ctx_train: None,
        n_expert: None,
        has_vision: false,
        draft_arch: None,
        draft_block_size: None,
        parse_error: None,
    };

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
            if ep.is_file()
                && ep
                    .extension()
                    .and_then(|e| e.to_str())
                    .map(|e| e.eq_ignore_ascii_case("rad"))
                    .unwrap_or(false)
            {
                let key = ep.canonicalize().unwrap_or_else(|_| ep.clone());
                if seen.insert(key) {
                    out.push(inspect_rad(&ep));
                }
            }
        }
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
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
                "选择 Radiance 模型 (.rad)",
                "--getopenfilename",
                &start,
                "*.rad|Radiance 模型 (*.rad)",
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
                "--title=选择 Radiance 模型 (.rad)",
                "--file-filter=Radiance 模型 (*.rad) | *.rad",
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

fn read_trim(p: &Path) -> Option<String> {
    std::fs::read_to_string(p).ok().map(|s| s.trim().to_string())
}

fn read_u64(p: &Path) -> Option<u64> {
    read_trim(p)?.parse::<u64>().ok()
}

fn read_kfd_gfx_list() -> Vec<String> {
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
        for line in txt.lines() {
            if let Some(v) = line.strip_prefix("gfx_target_version ") {
                ver = v.trim().parse().unwrap_or(0);
                break;
            }
        }
        if ver > 0 {
            out.push(format!(
                "gfx{}{:x}{:x}",
                ver / 10000,
                (ver / 100) % 100,
                ver % 100
            ));
        }
    }
    out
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

fn friendly_amd_name(pci_id: &str, gfx: Option<&str>) -> String {
    match pci_id.to_ascii_lowercase().as_str() {
        "1002:7550" => "AMD Radeon RX 9070 / 9070 XT".into(),
        "1002:7551" => "AMD Radeon AI PRO R9700".into(),
        "1002:7590" => "AMD Radeon RX 9060 XT".into(),
        _ => match gfx {
            Some(g) => format!("AMD GPU ({g}, {pci_id})"),
            None => format!("AMD GPU ({pci_id})"),
        },
    }
}

/// 探测本机 AMD GPU（设置 `RADCTL_MOCK_GPUS=N` 可模拟多卡用于调试 UI）。
pub fn detect_gpus() -> Vec<GpuInfo> {
    if let Ok(mock) = std::env::var("RADCTL_MOCK_GPUS") {
        if let Ok(n) = mock.trim().parse::<u32>() {
            if n > 0 {
                return (0..n.min(8))
                    .map(|i| GpuInfo {
                        index: i,
                        drm: format!("card{}", i + 1),
                        bdf: format!("0000:0{}:00.0", 3 + i),
                        name: if i == 0 {
                            "AMD Radeon RX 9070 XT (Mock)".into()
                        } else {
                            format!("AMD Radeon RX 9070 XT #{i} (Mock)")
                        },
                        gfx: Some("gfx1201".into()),
                        vram_total: 17095983104,
                        vram_used: if i == 0 { 1600_000_000 } else { 200_000_000 },
                        vram_visible: 17095983104,
                        rebar_on: true,
                        link_speed: Some("32.0 GT/s PCIe".into()),
                        link_width: Some(16),
                        temp_c: Some(42.0 + i as f64 * 2.0),
                        power_w: Some(18.0 + i as f64 * 5.0),
                        mocked: true,
                    })
                    .collect();
            }
        }
    }

    let gfx_list = read_kfd_gfx_list();
    let Ok(entries) = std::fs::read_dir("/sys/class/drm") else {
        return Vec::new();
    };
    let mut cards: Vec<PathBuf> = entries
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_str()?.to_string();
            if name.starts_with("card") && !name.contains('-') && name[4..].chars().all(|c| c.is_ascii_digit()) {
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
        if vendor != "0x1002" {
            continue;
        }
        let vram_total = read_u64(&dev.join("mem_info_vram_total")).unwrap_or(0);
        if vram_total == 0 {
            continue;
        }
        let vram_used = read_u64(&dev.join("mem_info_vram_used")).unwrap_or(0);
        let vram_visible = read_u64(&dev.join("mem_info_vis_vram_total")).unwrap_or(0);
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
        let idx = out.len() as u32;
        let gfx = gfx_list.get(idx as usize).cloned();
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
            name: friendly_amd_name(&pci_id, gfx.as_deref()),
            gfx,
            vram_total,
            vram_used,
            vram_visible,
            rebar_on: vram_visible >= vram_total.saturating_sub(64 * 1024 * 1024),
            link_speed,
            link_width,
            temp_c,
            power_w,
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
            architecture: None,
            source_quant: None,
            n_layers: None,
            n_ctx_train: None,
            n_expert: None,
            has_vision: false,
            draft_arch: None,
            draft_block_size: None,
            parse_error: None,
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
    fn mock_gpus_returns_requested_count() {
        std::env::set_var("RADCTL_MOCK_GPUS", "2");
        let gpus = detect_gpus();
        std::env::remove_var("RADCTL_MOCK_GPUS");
        assert_eq!(gpus.len(), 2);
        assert!(gpus[0].mocked);
        assert_eq!(gpus[1].index, 1);
    }
}
