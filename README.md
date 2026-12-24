# radctl

**radiance / KVMem 本地推理服务器的 Linux 桌面控制台（v0.2.0）** —— 基于 Rust + [Tauri 2](https://tauri.app) + React + TypeScript 构建，提供模型库管理、单/多卡编排、KVMem 256K 双模式切换、运行时内存/显存检测清理、`rad-tune` 核函数调优、内置测速与 OpenCode 一键接入。

仓库同时附带在 **AMD Ryzen 7 9800X3D + RX 9070 XT（16 GiB VRAM + 15.25 GiB RAM）** 上实测调优的 **Qwen4-35B-A3B** 与 **Qwen3.8-27B** 配置模板、KVMem Linux 编译/启动脚本及从零安装指南。

> 模型权重文件（`.rad`）体积较大，不包含在本仓库中；完整部署步骤见 [docs/INSTALL.md](docs/INSTALL.md)，下载地址与 SHA-256 见 [docs/MODELS.md](docs/MODELS.md)。

---

## 文档导航

| 文档 | 内容 |
| --- | --- |
| **[docs/INSTALL.md](docs/INSTALL.md)** | **从零完整安装流程**：系统依赖 → `radiance` 安装（AUR / 源码）→ `KVMem` 编译 → 模型下载校验 → `rad-tune` → `radctl` 安装/构建 → OpenCode 接入 → 常见排错 |
| **[docs/MODELS.md](docs/MODELS.md)** | 参考主机配置、`Qwen4-35B-A3B` 与 `Qwen3.8-27B` 内存/显存账单、配置键逐项说明、实测跑分 |
| **[docs/KVMEM.md](docs/KVMEM.md)** | `KVMem + radiance 2.2.0` 通用 RDNA4 构建、全部环境变量、兼容矩阵与纯 RAM `256K` 实测 |
| **[docs/TUNING.md](docs/TUNING.md)** | `rad-tune` 补跑前后对比、`draft-hybrid-match` A/B 测试、`15 GiB RAM` 调参经验与系统级优化 |

---

## 参考主机配置与实测性能速览

- **环境**：CachyOS Linux (`7.4.0-1-cachyos`) · Ryzen 7 9800X3D · **RX 9070 XT (`gfx1201`, 16 GiB VRAM, ReBAR ON, PCIe 4.0 x16)** · `15.25 GiB RAM` + `15.2 GiB zram0` · Predator GM7 1TB NVMe · `ROCm 10.2.0`

| 模型 / 模式 | 上下文 | 量化 / KV / State | Prefill | Decode | 说明 |
| --- | ---: | --- | ---: | ---: | --- |
| **Qwen4-35B-A3B**（`radiance 2.12.1`） | **`128K` (`131,104`)** | `IQ3R-V4` / `i4r` / `f32` | **`5,985 t/s`** | **`329 – 351 t/s`** | `104K` 三针 **3/3**，保留视觉，**零 SSD 写入** |
| **Qwen3.8-27B**（`radiance 2.12.1`） | `70K` (`71,892`) | `IQ3R-V4` / `i4r` / `f16` | `~2,500 t/s` | `110 – 152 t/s` | 纯显存，保留视觉与 `2080 MiB` 前缀缓存 |
| **Qwen3.8-27B**（KVMem `2.2.0`） | **`256K` (`262,144`)** | `IQ3R-V4` / `bf16` / `f16` | `~1,919 t/s` | `72 – 122 t/s` | 纯显存 + RAM 分页，默认关溢出，25K 针 **100%** |

---

## 核心功能

5 页侧栏控制台结构：

1. **服务**
   - **运行控制**：启动 / 停止 / 重启、**`标准 · Radiance` ↔ `⚡ KVMem (256K)`** 一键互斥切换（自动先停后起）
   - **动态模型信息条**：实时展示当前模型名、架构/量化、`KV / State` 精度、上下文长度、分层模式（`expert_tiered` / `ngram:disk`）、草稿与视觉状态
   - **启动前自检灯号**：显存空闲、内存可用、`.tune` 缓存条数；快捷按钮直达官方 Dashboard 与一键复制 API Base URL
   - **KVMem 256K 参数卡片**：**默认关闭 SSD 溢出**（纯显存 + RAM，零 SSD 写入），支持按需勾选开启；内置实测预设按钮（`推荐 f16` / `无损 f32` / `高吞吐 512`）与低内存预警
   - **实时加载进度 + 日志流**（500ms 批量渲染，上限 5000 行）+ GPU/RAM/CPU EPP 实时遥测 + 模型快捷切换
2. **模型库**
   - 多目录 `.rad` 扫描与原生 `kdialog`/`zenity` 文件/目录选择器
   - `RAD1/RAD2` 文件头声明大小与实际文件大小完整性校验（自动拦截残缺文件）
   - `rad-info` 元信息解析（架构、量化、层数、训练上下文、MoE 专家数、视觉、DFlash2/MTP）
   - 每模型专属预设（含 `placement`、`ngram-placement`、`host-pool-mib`、`host-headroom-mib` 等分层参数），一键安全切换并重启
3. **配置**
   - 表单 / YAML 双模式，基于 [eemeli/yaml](https://github.com/eemeli/yaml) 保留注释、键序与未知键
   - GPU 显卡图形化勾选（单卡自动折叠多卡参数区，检测到 2+ 卡或 `RADCTL_MOCK_GPUS=2` 时自动展开）
   - 支持 `tp` / `cards` / `tp-wire` / `placement` / `ngram-placement` / `host-pool-mib` / `expert-split` / `park` / `draft-window` / `draft-hybrid-match` / `mm-max-patches` 以及 `groups`（`together` / `exclusive`）
   - **安全保存管线**：先写临时文件 → `radiance --check` 校验 → 备份 `.bak-<ts>`（留 10 份）→ 原子 `rename` 替换
4. **调优诊断**
   - **运行时内存与显存检测 / 清理**：RAM 分段条、Swap、VRAM、`/sys/class/kfd/kfd/proc` 真实 KFD 计算进程与 Top 12 高占用进程表；支持优雅结束本用户非受保护进程、释放引擎显存、`pkexec` 清理页面缓存及安全回刷 Swap
   - 环境自检（`radiance` / `rad-info` / `rad-tune` / `/dev/kfd` / 选择器 / CPU EPP / `memlock` / `.tune`）
   - 实时 `/diagnostics` 显存预算拆解分段条、实际可用 KV Tokens 大字读数及中文 `findings` 说明
   - 一键 `rad-tune` 核函数校准（实时流式日志，写入 `~/.local/share/radiance-home/tune/`，无需 `sudo`）
   - 内置快速测速与 `localStorage` A/B 对比历史表 + 官方 Dashboard 窗口开关
5. **接入**
   - **OpenCode Desktop 一键同步**：安全合并写入 `~/.config/opencode/opencode.json`（自动备份 `.bak-<ts>`），自动从 `/v1/models` 与 `/diagnostics` 读取真实上下文上限、视觉支持与 `reasoning_efforts`
   - 一键复制模板：Codex Desktop（`~/.codex/config.toml`）、OpenAI 兼容客户端、Anthropic `/v1/messages`、`curl`
6. **系统托盘常驻 & 单实例**
   - 托盘图标随状态变色，左键唤起主窗口，右键完整启停菜单；通过 `/proc/<pid>/exe` 精确匹配 `radiance` 与 `radiance-kvmem-server`（避免 Linux `comm` 15 字符截断漏检）

---

## 快速开始

> 初次搭建请按 [docs/INSTALL.md](docs/INSTALL.md) 逐步操作（含 `radiance-inference` 安装与 `KVMem` 编译）。

### 方式一：直接使用 Release AppImage

1. 前往 [Releases](https://github.com/HuJunRong1210/radctl/releases) 下载 `radctl_0.2.0_amd64.AppImage` 与 `.sha256` 校验文件：
   ```bash
   sha256sum -c radctl_0.2.0_amd64.AppImage.sha256
   chmod +x radctl_0.2.0_amd64.AppImage
   ./radctl_0.2.0_amd64.AppImage
   ```
2. 按 [docs/MODELS.md](docs/MODELS.md) 下载模型，复制 `configs/` 中对应模板为 `~/radiance.yaml` 并替换占位路径。
3. 如需使用 **KVMem 256K 模式**，按 [docs/KVMEM.md](docs/KVMEM.md) 运行 `bash scripts/build-kvmem-radiance.sh`。

### 方式二：从源码构建

环境依赖：Rust、`node`、`webkit2gtk-4.1`、`libayatana-appindicator`、`librsvg`、`openssl`、`pkgconf`，可选 `kdialog`/`zenity`（文件选择器）。

```bash
# 前端构建与类型检查
npm ci && npm run build
# 若系统未装 npm，可直接调用:
# ./node_modules/.bin/tsc && ./node_modules/.bin/vite build

# Rust 单元测试
(cd src-tauri && cargo test --lib)

# 打包 AppImage
./node_modules/.bin/tauri build --config '{"build":{"beforeBuildCommand":""}}'
```

单卡机器预览多卡 UI：
```bash
RADCTL_MOCK_GPUS=2 ./src-tauri/target/release/radctl
```

---

## 目录结构

```text
.
├── src/                    # React 18 + TypeScript + Tailwind 前端（5 页）
├── src-tauri/              # Rust + Tauri 2 后端（进程管理、模型库、GPU、诊断、调优、托盘）
├── configs/                # 脱敏后的 Qwen4 / Qwen3.8 / radctl / OpenCode 配置模板
├── scripts/                # KVMem + Radiance Linux 编译与启动脚本
└── docs/                   # 完整安装指南、模型与硬件实测、KVMem 指南、调优记录
```

## 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `RADCTL_BIN` | `which radiance` | 指定 `radiance` 可执行文件路径 |
| `RADCTL_CONFIG` | `~/radiance.yaml` | 指定配置文件路径 |
| `RADCTL_SETTINGS` | `~/.config/radctl/settings.json` | 指定 `radctl` 设置与预设文件路径 |
| `RADCTL_MOCK_GPUS` | 未设置 | 模拟多卡数量（如 `2`），用于单卡调试多卡 UI |

## License

按原仓库与依赖协议使用（Radiance / KVMem 均为 Apache-2.0）。