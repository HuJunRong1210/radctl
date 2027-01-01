//! radiance.yaml 的读取 / 校验 / 安全保存（备份 + --check 拒写）。

use serde::Serialize;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

#[derive(Serialize, Clone, Debug)]
pub struct ConfigLoad {
    pub path: String,
    pub yaml: String,
    pub mtime: i64,
}

#[derive(Serialize, Clone, Debug)]
pub struct CheckResult {
    pub ok: bool,
    pub exit_code: i32,
    pub lines: Vec<String>,
}

#[derive(Serialize, Clone, Debug)]
pub struct BackupInfo {
    pub path: String,
    pub mtime: i64,
}

fn mtime_of(p: &Path) -> i64 {
    std::fs::metadata(p)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

pub fn config_path() -> PathBuf {
    if let Ok(p) = std::env::var("RADCTL_CONFIG") {
        return PathBuf::from(p);
    }
    let home = std::env::var("HOME").unwrap_or_else(|_| "/tmp".into());
    PathBuf::from(home).join("radiance.yaml")
}

pub fn radiance_bin() -> String {
    if let Ok(b) = std::env::var("RADCTL_BIN") {
        return b;
    }
    match std::process::Command::new("which").arg("radiance").output() {
        Ok(o) if o.status.success() => {
            let s = String::from_utf8_lossy(&o.stdout).trim().to_string();
            if !s.is_empty() {
                return s;
            }
        }
        _ => {}
    }
    "/usr/bin/radiance".to_string()
}

pub fn load(path: &Path) -> Result<ConfigLoad, String> {
    let yaml = std::fs::read_to_string(path)
        .map_err(|e| format!("读取 {} 失败: {e}", path.display()))?;
    Ok(ConfigLoad {
        path: path.display().to_string(),
        yaml,
        mtime: mtime_of(path),
    })
}

/// 运行 `radiance --config FILE --check`，只校验不启动。
pub async fn check(bin: &str, path: &Path) -> CheckResult {
    let out = tokio::time::timeout(
        Duration::from_secs(120),
        tokio::process::Command::new(bin)
            .arg("--config")
            .arg(path)
            .arg("--check")
            .output(),
    )
    .await;
    match out {
        Err(_) => CheckResult {
            ok: false,
            exit_code: -1,
            lines: vec!["--check 超时 (120s)".into()],
        },
        Ok(Err(e)) => CheckResult {
            ok: false,
            exit_code: -1,
            lines: vec![format!("无法执行 {bin}: {e}")],
        },
        Ok(Ok(o)) => {
            let mut lines: Vec<String> = String::from_utf8_lossy(&o.stdout)
                .lines()
                .chain(String::from_utf8_lossy(&o.stderr).lines())
                .map(|l| l.to_string())
                .filter(|l| !l.trim().is_empty())
                .collect();
            if lines.is_empty() {
                lines.push(format!(
                    "exit {}",
                    o.status.code().unwrap_or(-1)
                ));
            }
            CheckResult {
                ok: o.status.success(),
                exit_code: o.status.code().unwrap_or(-1),
                lines,
            }
        }
    }
}

/// 校验编辑器缓冲区内容（写临时文件后 --check，校验完即清理，不动真身）。
pub async fn check_text(bin: &str, path: &Path, yaml: &str) -> CheckResult {
    let tmp = path.with_extension("yaml.check-tmp");
    match std::fs::write(&tmp, yaml) {
        Ok(()) => {
            let res = check(bin, &tmp).await;
            let _ = std::fs::remove_file(&tmp);
            res
        }
        Err(e) => CheckResult {
            ok: false,
            exit_code: -1,
            lines: vec![format!("写入校验临时文件失败: {e}")],
        },
    }
}

/// 保存流程：先 --check 新内容（写临时文件），通过才动真身。
/// 备份 `.bak-<unix-ts>`，最多保留 10 份，然后原子替换。
pub async fn save(bin: &str, path: &Path, yaml: &str) -> Result<ConfigLoad, String> {
    let tmp = path.with_extension("yaml.tmp");
    std::fs::write(&tmp, yaml)
        .map_err(|e| format!("写入临时文件失败: {e}"))?;

    let res = check(bin, &tmp).await;
    if !res.ok {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!(
            "配置校验未通过 (exit {})，未保存。问题：\n{}",
            res.exit_code,
            res.lines.join("\n")
        ));
    }

    // 备份当前文件（如果存在）
    if path.exists() {
        let ts = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let bak = path.with_extension(format!("yaml.bak-{ts}"));
        std::fs::copy(path, &bak)
            .map_err(|e| {
                let _ = std::fs::remove_file(&tmp);
                format!("备份失败: {e}")
            })?;
        prune_backups(path, 10);
    }

    // 原子替换（同文件系统 rename，避免写入中途截断）
    if let Err(e) = std::fs::rename(&tmp, path) {
        let write_res = std::fs::write(path, yaml);
        let _ = std::fs::remove_file(&tmp);
        write_res.map_err(|we| format!("写入配置失败: {e}; 回退写入也失败: {we}"))?;
    }
    load(path)
}

fn prune_backups(path: &Path, keep: usize) {
    let stem = backup_stem(path);
    let dir = path.parent().unwrap_or(Path::new(".")).to_path_buf();
    let mut baks: Vec<(i64, PathBuf)> = std::fs::read_dir(&dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().to_string();
            let prefix = format!("{stem}.yaml.bak-");
            let ts = name.strip_prefix(&prefix)?.parse::<i64>().ok()?;
            Some((ts, e.path()))
        })
        .collect();
    baks.sort_by_key(|(ts, _)| std::cmp::Reverse(*ts));
    for (_, p) in baks.into_iter().skip(keep) {
        let _ = std::fs::remove_file(p);
    }
}

fn backup_stem(path: &Path) -> String {
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("")
        .to_string();
    file_name
        .strip_suffix(".yaml")
        .unwrap_or(&file_name)
        .to_string()
}

/// 备份名形如 `<stem>.yaml.bak-<unix-ts>`（由 `path.with_extension("yaml.bak-…")` 生成）。
pub fn backups(path: &Path) -> Vec<BackupInfo> {
    let stem = backup_stem(path);
    let dir = path.parent().unwrap_or(Path::new(".")).to_path_buf();
    let mut out: Vec<BackupInfo> = std::fs::read_dir(&dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| {
            let p = e.path();
            let name = p.file_name()?.to_str()?.to_string();
            let ts = name
                .strip_prefix(&format!("{stem}.yaml.bak-"))?
                .parse::<i64>()
                .ok()?;
            Some(BackupInfo {
                path: p.display().to_string(),
                mtime: ts,
            })
        })
        .collect();
    out.sort_by_key(|b| std::cmp::Reverse(b.mtime));
    out
}

/// 从指定备份恢复（会先给当前文件再备份一次）。
pub async fn restore(bin: &str, path: &Path, from: &str) -> Result<ConfigLoad, String> {
    let src = PathBuf::from(from);
    if !src.exists() {
        return Err(format!("备份不存在: {from}"));
    }
    let content = std::fs::read_to_string(&src)
        .map_err(|e| format!("读取备份失败: {e}"))?;
    save(bin, path, &content).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmpdir() -> PathBuf {
        let ts = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let d = std::env::temp_dir().join(format!("radctl-cfgtest-{}-{ts}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn seeded(dir: &Path) -> (PathBuf, String) {
        let p = dir.join("radiance.yaml");
        let content = match std::env::var("RADCTL_TEST_BASE") {
            Ok(base) => std::fs::read_to_string(base).unwrap(),
            Err(_) => {
                let dummy = dir.join("dummy.rad");
                std::fs::write(&dummy, b"").unwrap();
                format!(
                    "server:\n  host: 127.0.0.1\n  port: 8000\nscheduler:\n  warm-up: false\nmodels:\n  dummy:\n    model: {}\n    tp: 1\n",
                    dummy.display()
                )
            }
        };
        std::fs::write(&p, &content).unwrap();
        (p, content)
    }

    #[tokio::test]
    async fn save_valid_backs_up_and_updates() {
        let d = tmpdir();
        let (p, old) = seeded(&d);
        let new = old.replace("port: 8000", "port: 8001");
        assert_ne!(new, old, "seed yaml should contain port 8000");

        let r = save(radiance_bin().as_str(), &p, &new).await.unwrap();
        assert_eq!(r.yaml, new);
        assert_eq!(std::fs::read_to_string(&p).unwrap(), new);

        // 备份恰有一份，内容是旧配置；无残留 tmp
        let baks = backups(&p);
        assert_eq!(baks.len(), 1, "expected exactly one backup, got {baks:?}");
        assert_eq!(std::fs::read_to_string(&baks[0].path).unwrap(), old);
        assert!(!p.with_extension("yaml.tmp").exists());

        std::fs::remove_dir_all(&d).ok();
    }

    #[tokio::test]
    async fn save_invalid_is_rejected_without_side_effects() {
        let d = tmpdir();
        let (p, old) = seeded(&d);
        let bad = old.replace("port: 8000", "port: not_a_number\n  garbage: [unclosed");

        let r = save(radiance_bin().as_str(), &p, &bad).await;
        assert!(r.is_err(), "bad config must be rejected: {r:?}");
        assert_eq!(std::fs::read_to_string(&p).unwrap(), old, "file must be untouched");
        assert!(backups(&p).is_empty(), "no backup may be created");
        assert!(!p.with_extension("yaml.tmp").exists(), "tmp must be cleaned");

        std::fs::remove_dir_all(&d).ok();
    }

    #[tokio::test]
    async fn prune_keeps_only_newest_10_backups() {
        let d = tmpdir();
        let (p, old) = seeded(&d);
        for i in 1..=12 {
            std::fs::write(p.with_extension(format!("yaml.bak-{i}")), "x").unwrap();
        }
        save(radiance_bin().as_str(), &p, &old).await.unwrap();

        let baks = backups(&p);
        assert_eq!(baks.len(), 10, "expected 10 backups, got {baks:?}");
        // 最新 10 个 = 本次 save 的 + 12 个假备份里 ts 最大的 9 个
        // 13 份（12 假 + 1 新）留 10 → 假备份 1..=3 应被删掉
        let kept: Vec<i64> = baks.iter().map(|b| b.mtime).collect();
        assert!(
            !kept.iter().any(|ts| (1..=3).contains(ts)),
            "fake backups 1..=3 should be pruned: {kept:?}"
        );
        assert!(
            kept.iter().any(|ts| *ts > 1_000_000_000),
            "the fresh backup should be kept: {kept:?}"
        );

        std::fs::remove_dir_all(&d).ok();
    }
}
