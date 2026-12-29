//! 轻量在线更新（GitHub Releases API + AppImage SHA-256 原子替换）与依赖引擎状态检测。

use crate::config::radiance_bin;
use crate::models::{discover_kvmem_build_dir, find_tool, load_settings};
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::process::Command;
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use tokio::io::AsyncWriteExt;

pub const RELEASES_PAGE_URL: &str = "https://github.com/HuJunRong1210/radctl/releases";
const RELEASES_LATEST_API: &str =
    "https://api.github.com/repos/HuJunRong1210/radctl/releases/latest";

#[derive(Serialize, Clone, Debug)]
pub struct UpdateCheckResult {
    pub current_version: String,
    pub latest_version: Option<String>,
    pub has_update: bool,
    pub release_url: String,
    pub published_at: Option<String>,
    pub notes: Option<String>,
    pub asset_name: Option<String>,
    pub asset_url: Option<String>,
    pub asset_size: Option<u64>,
    pub sha256_url: Option<String>,
    pub is_appimage: bool,
    pub appimage_path: Option<String>,
    pub error: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
pub struct UpdateProgress {
    /// downloading | verifying | installing | done | error
    pub phase: String,
    pub downloaded: u64,
    pub total: u64,
    pub message: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
pub struct EngineStatus {
    pub key: String,
    pub label: String,
    pub installed: bool,
    pub path: Option<String>,
    pub version: Option<String>,
    pub note: Option<String>,
    pub supported_archs: Vec<String>,
    pub source_url: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
pub struct OnboardingCheck {
    pub should_show: bool,
    pub is_first_run: bool,
    pub missing_all_engines: bool,
    pub is_arch_linux: bool,
    pub has_kfd_access: bool,
    pub has_sha256: bool,
    pub has_dialog: bool,
    pub gpus: Vec<crate::models::GpuInfo>,
    pub mem_total: u64,
    pub mem_available: u64,
    pub engines: Vec<EngineStatus>,
}

#[derive(Deserialize, Debug)]
struct GhRelease {
    tag_name: Option<String>,
    html_url: Option<String>,
    published_at: Option<String>,
    body: Option<String>,
    #[serde(default)]
    assets: Vec<GhAsset>,
}

#[derive(Deserialize, Debug, Clone)]
struct GhAsset {
    name: String,
    browser_download_url: String,
    size: u64,
}

fn http_client(timeout_secs: u64) -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(timeout_secs))
        .user_agent(concat!("radctl/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| format!("初始化 HTTP 客户端失败: {e}"))
}

pub fn parse_semver(raw: &str) -> Option<(u64, u64, u64)> {
    let cleaned = raw
        .trim()
        .strip_prefix('v')
        .or_else(|| raw.trim().strip_prefix('V'))
        .unwrap_or(raw.trim());
    let core = cleaned.split('-').next()?.split('+').next()?;
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next().unwrap_or("0").parse::<u64>().ok()?;
    let patch = parts.next().unwrap_or("0").parse::<u64>().ok()?;
    Some((major, minor, patch))
}

pub fn is_newer_version(current: &str, latest: &str) -> bool {
    match (parse_semver(current), parse_semver(latest)) {
        (Some(c), Some(l)) => l > c,
        _ => false,
    }
}

fn pick_appimage_assets<'a>(assets: &'a [GhAsset]) -> (Option<&'a GhAsset>, Option<&'a GhAsset>) {
    let app = assets
        .iter()
        .find(|a| a.name.ends_with("_amd64.AppImage"))
        .or_else(|| assets.iter().find(|a| a.name.ends_with(".AppImage")));
    let sha = app
        .and_then(|ap| {
            assets
                .iter()
                .find(|a| a.name == format!("{}.sha256", ap.name))
        })
        .or_else(|| assets.iter().find(|a| a.name.ends_with(".sha256")));
    (app, sha)
}

pub fn parse_sha256_text(raw: &str) -> Option<String> {
    raw.split_whitespace()
        .find(|tok| tok.len() == 64 && tok.chars().all(|c| c.is_ascii_hexdigit()))
        .map(|s| s.to_ascii_lowercase())
}

fn current_appimage_path() -> Option<String> {
    std::env::var("APPIMAGE")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

pub async fn check_update() -> UpdateCheckResult {
    let current = env!("CARGO_PKG_VERSION").to_string();
    let appimage_path = current_appimage_path();
    let is_appimage = appimage_path.is_some();

    let client = match http_client(15) {
        Ok(c) => c,
        Err(e) => {
            return UpdateCheckResult {
                current_version: current,
                latest_version: None,
                has_update: false,
                release_url: RELEASES_PAGE_URL.into(),
                published_at: None,
                notes: None,
                asset_name: None,
                asset_url: None,
                asset_size: None,
                sha256_url: None,
                is_appimage,
                appimage_path,
                error: Some(e),
            };
        }
    };

    let resp = match client
        .get(RELEASES_LATEST_API)
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
    {
        Ok(r) => r,
        Err(e) => {
            return UpdateCheckResult {
                current_version: current,
                latest_version: None,
                has_update: false,
                release_url: RELEASES_PAGE_URL.into(),
                published_at: None,
                notes: None,
                asset_name: None,
                asset_url: None,
                asset_size: None,
                sha256_url: None,
                is_appimage,
                appimage_path,
                error: Some(format!("连接 GitHub Releases 失败: {e}")),
            };
        }
    };

    if !resp.status().is_success() {
        return UpdateCheckResult {
            current_version: current,
            latest_version: None,
            has_update: false,
            release_url: RELEASES_PAGE_URL.into(),
            published_at: None,
            notes: None,
            asset_name: None,
            asset_url: None,
            asset_size: None,
            sha256_url: None,
            is_appimage,
            appimage_path,
            error: Some(format!("GitHub API 返回 HTTP {}", resp.status().as_u16())),
        };
    }

    let rel: GhRelease = match resp.json().await {
        Ok(r) => r,
        Err(e) => {
            return UpdateCheckResult {
                current_version: current,
                latest_version: None,
                has_update: false,
                release_url: RELEASES_PAGE_URL.into(),
                published_at: None,
                notes: None,
                asset_name: None,
                asset_url: None,
                asset_size: None,
                sha256_url: None,
                is_appimage,
                appimage_path,
                error: Some(format!("解析 Release 响应失败: {e}")),
            };
        }
    };

    let tag = rel.tag_name.unwrap_or_default();
    let latest_clean = tag
        .trim()
        .strip_prefix('v')
        .or_else(|| tag.trim().strip_prefix('V'))
        .unwrap_or(tag.trim())
        .to_string();
    let has_update = !latest_clean.is_empty() && is_newer_version(&current, &latest_clean);
    let (app_asset, sha_asset) = pick_appimage_assets(&rel.assets);

    UpdateCheckResult {
        current_version: current,
        latest_version: if latest_clean.is_empty() {
            None
        } else {
            Some(latest_clean)
        },
        has_update,
        release_url: rel.html_url.unwrap_or_else(|| RELEASES_PAGE_URL.into()),
        published_at: rel.published_at,
        notes: rel.body,
        asset_name: app_asset.map(|a| a.name.clone()),
        asset_url: app_asset.map(|a| a.browser_download_url.clone()),
        asset_size: app_asset.map(|a| a.size),
        sha256_url: sha_asset.map(|a| a.browser_download_url.clone()),
        is_appimage,
        appimage_path,
        error: None,
    }
}

fn sha256_file(path: &Path) -> Result<String, String> {
    let tool = find_tool("sha256sum").ok_or_else(|| "系统未找到 sha256sum 工具".to_string())?;
    let out = Command::new(tool)
        .arg(path)
        .output()
        .map_err(|e| format!("执行 sha256sum 失败: {e}"))?;
    if !out.status.success() {
        return Err("sha256sum 校验执行失败".into());
    }
    let text = String::from_utf8_lossy(&out.stdout);
    parse_sha256_text(&text).ok_or_else(|| "无法解析 sha256sum 输出".into())
}

pub async fn download_and_apply_update(
    app: AppHandle,
    asset_url: String,
    sha256_url: Option<String>,
) -> Result<String, String> {
    if !asset_url.starts_with("https://") {
        return Err("拒绝从非 HTTPS 地址下载更新".into());
    }
    let target = current_appimage_path()
        .ok_or_else(|| "当前并非通过 AppImage 运行，请前往 GitHub Releases 页面手动更新。".to_string())?;
    let target_path = Path::new(&target);
    let part_path = target_path.with_extension("AppImage.update.part");

    let client = http_client(300)?;

    // 1) 可选拉取预期 SHA-256
    let expected_sha = if let Some(su) = sha256_url.as_deref() {
        if su.starts_with("https://") {
            match client.get(su).send().await {
                Ok(r) if r.status().is_success() => {
                    let txt = r.text().await.unwrap_or_default();
                    parse_sha256_text(&txt)
                }
                _ => None,
            }
        } else {
            None
        }
    } else {
        None
    };

    // 2) 流式下载到同目录 .update.part
    let mut resp = client
        .get(&asset_url)
        .send()
        .await
        .map_err(|e| format!("下载更新失败: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("下载更新返回 HTTP {}", resp.status().as_u16()));
    }
    let total = resp.content_length().unwrap_or(0);
    let mut downloaded: u64 = 0;

    let mut file = tokio::fs::File::create(&part_path)
        .await
        .map_err(|e| format!("创建临时更新文件失败 ({}): {e}", part_path.display()))?;

    let mut last_emit = std::time::Instant::now();
    loop {
        match resp.chunk().await {
            Ok(Some(chunk)) => {
                file.write_all(&chunk)
                    .await
                    .map_err(|e| format!("写入更新文件失败: {e}"))?;
                downloaded += chunk.len() as u64;
                if last_emit.elapsed() >= Duration::from_millis(120) {
                    let _ = app.emit(
                        "update-progress",
                        UpdateProgress {
                            phase: "downloading".into(),
                            downloaded,
                            total,
                            message: None,
                        },
                    );
                    last_emit = std::time::Instant::now();
                }
            }
            Ok(None) => break,
            Err(e) => {
                let _ = tokio::fs::remove_file(&part_path).await;
                return Err(format!("读取更新流失败: {e}"));
            }
        }
    }
    file.flush()
        .await
        .map_err(|e| format!("刷新更新文件失败: {e}"))?;
    drop(file);

    // 3) SHA-256 完整性校验
    if let Some(exp) = expected_sha {
        let _ = app.emit(
            "update-progress",
            UpdateProgress {
                phase: "verifying".into(),
                downloaded,
                total: total.max(downloaded),
                message: Some("正在校验 SHA-256…".into()),
            },
        );
        let p_clone = part_path.clone();
        let actual = tokio::task::spawn_blocking(move || sha256_file(&p_clone))
            .await
            .map_err(|e| format!("校验任务异常: {e}"))??;
        if actual != exp {
            let _ = tokio::fs::remove_file(&part_path).await;
            return Err(format!("SHA-256 校验失败（预期 {exp}，实际 {actual}），已丢弃更新文件。"));
        }
    }

    // 4) 赋执行权限并原子替换 AppImage
    let _ = app.emit(
        "update-progress",
        UpdateProgress {
            phase: "installing".into(),
            downloaded,
            total: total.max(downloaded),
            message: Some("正在替换 AppImage…".into()),
        },
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let perms = std::fs::Permissions::from_mode(0o755);
        std::fs::set_permissions(&part_path, perms)
            .map_err(|e| format!("设置执行权限失败: {e}"))?;
    }
    std::fs::rename(&part_path, target_path).map_err(|e| {
        let _ = std::fs::remove_file(&part_path);
        format!("替换 AppImage 失败（请检查 {} 是否可写）: {e}", target_path.display())
    })?;

    let msg = format!("已更新 {}，请退出并重新启动 radctl 生效。", target_path.display());
    let _ = app.emit(
        "update-progress",
        UpdateProgress {
            phase: "done".into(),
            downloaded,
            total: total.max(downloaded),
            message: Some(msg.clone()),
        },
    );
    Ok(msg)
}

fn cmd_first_line(bin: &str, args: &[&str]) -> Option<String> {
    let out = Command::new(bin).args(args).output().ok()?;
    let combined = if out.stdout.is_empty() {
        String::from_utf8_lossy(&out.stderr).to_string()
    } else {
        String::from_utf8_lossy(&out.stdout).to_string()
    };
    combined
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .map(|s| s.chars().take(120).collect())
}

fn is_arch_linux() -> bool {
    let Ok(txt) = std::fs::read_to_string("/etc/os-release") else {
        return false;
    };
    txt.lines().any(|l| {
        let low = l.to_ascii_lowercase();
        (low.starts_with("id=") || low.starts_with("id_like=")) && low.contains("arch")
    })
}

pub fn parse_radiance_cmake_version(cmake_text: &str) -> Option<String> {
    for line in cmake_text.lines() {
        let t = line.trim();
        if let Some(rest) = t.strip_prefix("project(radiance") {
            let mut toks = rest.split_whitespace();
            while let Some(tok) = toks.next() {
                if tok.eq_ignore_ascii_case("VERSION") {
                    if let Some(v) = toks.next() {
                        let clean = v.trim_end_matches(')');
                        if !clean.is_empty() {
                            return Some(clean.to_string());
                        }
                    }
                }
            }
        }
    }
    None
}

fn read_kvmem_meta(kv_binary: &str) -> (Option<String>, Vec<String>) {
    let Some(build_dir) = Path::new(kv_binary).parent().and_then(|p| p.parent()) else {
        return (None, Vec::new());
    };
    let inputs_path = build_dir.join("kvmem-build-inputs.json");
    let mut version = None;
    let mut targets = Vec::new();
    if let Ok(txt) = std::fs::read_to_string(&inputs_path) {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(&txt) {
            if let Some(arr) = v.get("architectures").and_then(|x| x.as_array()) {
                targets = arr
                    .iter()
                    .filter_map(|x| x.as_str().map(String::from))
                    .collect();
            }
            if let Some(src) = v.get("source").and_then(|x| x.as_str()) {
                if let Ok(cm) = std::fs::read_to_string(Path::new(src).join("CMakeLists.txt")) {
                    version = parse_radiance_cmake_version(&cm);
                }
            }
        }
    }
    (version, targets)
}

pub fn check_engine_statuses() -> Vec<EngineStatus> {
    let settings = load_settings();
    let arch_os = is_arch_linux();

    // 1) radiance (标准模式)
    let rad_bin = radiance_bin();
    let rad_exists = Path::new(&rad_bin).exists() || find_tool("radiance").is_some();
    let rad_path = if Path::new(&rad_bin).exists() {
        Some(rad_bin.clone())
    } else {
        find_tool("radiance")
    };
    let rad_ver = if rad_exists {
        Command::new("pacman")
            .args(["-Q", "radiance-inference"])
            .output()
            .ok()
            .filter(|o| o.status.success())
            .and_then(|o| {
                String::from_utf8_lossy(&o.stdout)
                    .split_whitespace()
                    .nth(1)
                    .map(String::from)
            })
            .or_else(|| {
                rad_path
                    .as_deref()
                    .and_then(|p| cmd_first_line(p, &["--version"]))
            })
    } else {
        None
    };
    let rad_archs = crate::server::list_kvmem_arch_prefixes("/usr/share/radiance");

    // 2) KVMem (radiance-kvmem-server)
    let kv_path_str = if !settings.kvmem.binary.trim().is_empty()
        && Path::new(&settings.kvmem.binary).exists()
    {
        Some(settings.kvmem.binary.clone())
    } else {
        let p = discover_kvmem_build_dir()
            .join("bin")
            .join("radiance-kvmem-server");
        if p.exists() {
            Some(p.display().to_string())
        } else {
            None
        }
    };
    let kv_installed = kv_path_str.is_some();
    let (kv_rad_ver, kv_targets) = kv_path_str
        .as_deref()
        .map(read_kvmem_meta)
        .unwrap_or_default();
    let kv_archs = crate::server::list_kvmem_arch_prefixes(&settings.kvmem.radiance_home);
    let kv_ver_label = if kv_installed {
        let mut parts = Vec::new();
        if let Some(v) = kv_rad_ver {
            parts.push(format!("radiance {v}"));
        }
        if !kv_targets.is_empty() {
            parts.push(kv_targets.join("/"));
        }
        if parts.is_empty() {
            None
        } else {
            Some(parts.join(" · "))
        }
    } else {
        None
    };

    // 3) llama-server (通用 GGUF 后端)
    let llama_path = if !settings.llama.binary.trim().is_empty()
        && Path::new(&settings.llama.binary).exists()
    {
        Some(settings.llama.binary.clone())
    } else {
        find_tool(&settings.llama.binary).or_else(|| find_tool("llama-server"))
    };
    let llama_installed = llama_path.is_some();
    let llama_ver = llama_path
        .as_deref()
        .and_then(|p| cmd_first_line(p, &["--version"]));

    vec![
        EngineStatus {
            key: "radiance".into(),
            label: "radiance".into(),
            installed: rad_exists,
            path: rad_path,
            version: rad_ver,
            note: if rad_exists {
                None
            } else if arch_os {
                Some("未安装：yay -S radiance-inference".into())
            } else {
                Some("未检测到 radiance".into())
            },
            supported_archs: rad_archs,
            source_url: Some("https://codeberg.org/StillDeadcode/radiance".into()),
        },
        EngineStatus {
            key: "kvmem".into(),
            label: "KVMem".into(),
            installed: kv_installed,
            path: kv_path_str,
            version: kv_ver_label,
            note: if kv_installed {
                if !kv_archs.is_empty() {
                    Some(format!("支持架构：{}", kv_archs.join(", ")))
                } else {
                    None
                }
            } else {
                Some("未构建：bash scripts/build-kvmem-radiance.sh".into())
            },
            supported_archs: kv_archs,
            source_url: Some("https://github.com/kvmem/kvmem".into()),
        },
        EngineStatus {
            key: "llama".into(),
            label: "llama-server".into(),
            installed: llama_installed,
            path: llama_path,
            version: llama_ver,
            note: if llama_installed {
                None
            } else if arch_os {
                Some("未安装：yay -S llama.cpp-vulkan 或 llama.cpp-rocm".into())
            } else {
                Some("未检测到 llama-server".into())
            },
            supported_archs: Vec::new(),
            source_url: Some("https://github.com/ggml-org/llama.cpp".into()),
        },
    ]
}

pub fn check_onboarding() -> OnboardingCheck {
    let is_first_run = !crate::models::settings_exists();
    let settings = load_settings();
    let engines = check_engine_statuses();
    let missing_all_engines = engines.iter().all(|e| !e.installed);
    let should_show = !settings.onboarding_done && (is_first_run || missing_all_engines);
    let kfd_ok = Path::new("/dev/kfd").exists()
        && std::fs::OpenOptions::new().read(true).open("/dev/kfd").is_ok();
    let snap = crate::ops::system_snapshot();
    OnboardingCheck {
        should_show,
        is_first_run,
        missing_all_engines,
        is_arch_linux: is_arch_linux(),
        has_kfd_access: kfd_ok,
        has_sha256: find_tool("sha256sum").is_some(),
        has_dialog: find_tool("kdialog").is_some() || find_tool("zenity").is_some(),
        gpus: crate::models::detect_gpus(),
        mem_total: snap.mem_total,
        mem_available: snap.mem_available,
        engines,
    }
}

pub fn open_external_url(url: &str) -> Result<(), String> {
    let trimmed = url.trim();
    if !(trimmed.starts_with("https://") || trimmed.starts_with("http://")) {
        return Err("仅允许打开 http/https 链接".into());
    }
    Command::new("xdg-open")
        .arg(trimmed)
        .spawn()
        .map_err(|e| format!("无法打开浏览器: {e}"))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_semver_and_compare() {
        assert_eq!(parse_semver("v0.3.0"), Some((0, 3, 0)));
        assert_eq!(parse_semver("0.3.1-beta.1"), Some((0, 3, 1)));
        assert!(is_newer_version("0.3.0", "0.3.1"));
        assert!(is_newer_version("0.2.2", "v0.3.0"));
        assert!(!is_newer_version("0.3.0", "v0.3.0"));
        assert!(!is_newer_version("0.3.0", "0.2.9"));
    }

    #[test]
    fn pick_appimage_and_sha_assets() {
        let assets = vec![
            GhAsset {
                name: "radctl_0.3.1_amd64.AppImage".into(),
                browser_download_url: "https://example.com/a".into(),
                size: 123,
            },
            GhAsset {
                name: "radctl_0.3.1_amd64.AppImage.sha256".into(),
                browser_download_url: "https://example.com/s".into(),
                size: 94,
            },
        ];
        let (app, sha) = pick_appimage_assets(&assets);
        assert_eq!(app.unwrap().name, "radctl_0.3.1_amd64.AppImage");
        assert_eq!(sha.unwrap().name, "radctl_0.3.1_amd64.AppImage.sha256");
    }

    #[test]
    fn parse_sha256_text_extracts_hash() {
        let s = "1f1de8c0924c4c93ae70329ca78e8874abd50c8fcbe5773cb0e166f5f72e9a2b  radctl_0.2.2_amd64.AppImage\n";
        assert_eq!(
            parse_sha256_text(s).as_deref(),
            Some("1f1de8c0924c4c93ae70329ca78e8874abd50c8fcbe5773cb0e166f5f72e9a2b")
        );
        assert!(parse_sha256_text("not-a-hash").is_none());
    }

    #[test]
    fn parse_radiance_cmake_version_works() {
        let cm = "cmake_minimum_required(VERSION 3.21)\nproject(radiance VERSION 2.2.0 LANGUAGES C CXX)\n";
        assert_eq!(parse_radiance_cmake_version(cm).as_deref(), Some("2.2.0"));
        assert!(parse_radiance_cmake_version("project(other VERSION 1.0.0)").is_none());
    }
}
