# radctl

**radiance / llama-server 本地推理服务器的 Linux 桌面控制台（v0.5.0）** —— 基于 Rust + [Tauri 2](https://tauri.app) + React + TypeScript 构建，提供全系列 AMD 显卡识别、双引擎切换、浅色/暗色双主题 UI、本地与 Hugging Face 模型库（含镜像加速与四维评分选型，借鉴 `llmfit`）、自适应配参、实时指标与内存/显存检测清理、`rad-tune` 核函数调优、内置测速、在线更新、首次启动环境检测与 OpenCode 一键接入。

仓库同时附带在 **AMD Ryzen 7 9800X3D + RX 9070 XT（16 GiB VRAM + 15.25 GiB RAM）** 上实测调优的 **Qwen4-35B-A3B** 与 **Qwen3.8-27B** 配置模板及从零安装指南。

> 模型权重文件（`.rad`）体积较大，不包含在本仓库中；完整部署步骤见 [docs/INSTALL.md](docs/INSTALL.md)，下载地址与 SHA-256 见 [docs/MODELS.md](docs/MODELS.md)。

---

## 文档导航

| 文档 | 内容 |
| --- | --- |
| **[docs/INSTALL.md](docs/INSTALL.md)** | **从零完整安装流程**：系统依赖 → `radiance` 安装（AUR / 源码）→ 模型下载校验 → `rad-tune` → `radctl` 安装/构建 → OpenCode 接入 → 常见排错 |
| **[docs/MODELS.md](docs/MODELS.md)** | 参考主机配置、`Qwen4-35B-A3B` 与 `Qwen3.8-27B` 内存/显存账单、配置键逐项说明、实测跑分 |
| **[docs/TUNING.md](docs/TUNING.md)** | `rad-tune` 补跑前后对比、`draft-hybrid-match` A/B 测试、`15 GiB RAM` 调参经验与系统级优化 |

---

## 参考主机配置与实测性能速览

- **环境**：CachyOS Linux (`7.4.0-1-cachyos`) · Ryzen 7 9800X3D · **RX 9070 XT (`gfx1201`, 16 GiB VRAM, ReBAR ON, PCIe 4.0 x16)** · `15.25 GiB RAM` + `15.2 GiB zram0` · Predator GM7 1TB NVMe · `ROCm 10.2.0`

| 模型 / 模式 | 上下文 | 量化 / KV / State | Prefill | Decode | 说明 |
| --- | ---: | --- | ---: | ---: | --- |
| **Qwen4-35B-A3B**（`radiance 2.12.1`） | **`128K` (`131,104`)** | `IQ3R-V4` / `i4r` / `f32` | **`5,985 t/s`** | **`329 – 351 t/s`** | `104K` 三针 **3/3**，保留视觉，**零 SSD 写入** |
| **Qwen3.8-27B**（`radiance 2.12.1`） | `70K` (`71,892`) | `IQ3R-V4` / `i4r` / `f16` | `~2,500 t/s` | `110 – 152 t/s` | 纯显存，保留视觉与 `2080 MiB` 前缀缓存 |

---

## 核心功能

5 页侧栏控制台结构：

1. **服务**
   - **双引擎互斥控制**：`标准 · Radiance`（RDNA4 `.rad` 极速）↔ `llama-server`（Vulkan / ROCm / CPU，支持全部 AMD 显卡与任意 `.gguf`）
   - **动态模型信息联动**：切换下拉模型或运行模式时，顶部摘要条实时预览（标 **`待切换`**）实际架构、量化、KV/State、上下文与分层参数，自动隐藏 `(none)` 等无效标签
   - **双主题 UI 与实时指标大框**：支持**浅色 / 暗色双主题切换**（运行后带柔和渐变背景）、纯文字固定宽度侧栏；实时指标直读 `/stats`（含 **`解码速度` / `预填充` / `running & waiting` / `KV 占用` 色条 / `前缀命中率` / `草稿命中率`**，仅缺失时回退 `/metrics` 差分），底部三卡全宽横向铺满
   - **轻量纯 CSS 动效**：页面/卡片/浮层/Toast 平滑过渡、状态呼吸灯与进度条微光（支持 `prefers-reduced-motion`）
   - **全系列 AMD 显卡识别与多卡环境变量**：通过 KFD Topology `location_id` / `drm_render_minor` 精准匹配 BDF，完整识别独立显卡与核显/APU（`VRAM + GTT` 统一内存）；支持按卡勾选、`HIP_VISIBLE_DEVICES`、`HSA_OVERRIDE_GFX_VERSION`（带推荐一键填入）、`VK_ICD_FILENAMES`、`ROCM_PATH`
   - **硬件自适应配参（「智能适配硬件」）**：按本机显存、APU 统一内存、系统 RAM、ReBAR 与显卡代际动态计算真实字节模型下的 `llama-server` 与标准模式参数（支持 KV 预算反推上下文与多卡 `tensor_split` 最大余数分配）
   - **实时加载进度 + 日志抽屉**：后端 `5000` 行环形缓冲（切页不丢）、`I / W / E` 前缀优先级别着色、固定高度滚动与展开自动滚底（500ms 批量渲染）+ 全部 GPU/RAM/CPU EPP 实时遥测 + `.rad`/`.gguf` 统一快捷切换
2. **模型库（2 标签）**
   - **本地模型**：统一扫描 `.rad` + `.gguf`（含 `mtime` 扫描缓存、分片 GGUF 聚合与 `mmproj` 自动关联），纯 Rust 解析 GGUF 文件头与 `RAD1/RAD2` 完整性校验；每张卡片实时显示**硬件匹配度评估与四维评分**，支持一键 **「智能适配启动」**
   - **Hugging Face 搜索**：在线搜索任意仓库、查看所有 `.rad`/`.gguf`/`mmproj` 文件及精确字节大小，**自动高亮 `本机推荐` 量化档位**；内置 **HF 镜像加速**（`hf-mirror` 或自定义地址）、粘贴 `owner/repo` 或直链与 `.part` 断点续传（含 `Content-Range` 校验）下载队列
3. **配置**
   - **左右分栏布局**：左侧表单 / YAML 双模式编辑器（基于 [eemeli/yaml](https://github.com/eemeli/yaml) 保留注释、键序与未知键，直接校验编辑器缓冲区），右侧独立滚动侧栏集中展示**校验结果、全局刷新间隔（`1/2/3/5/10` 秒，默认 `1` 秒）、GPU 与环境变量、备份列表**
   - GPU 显卡图形化勾选（展示 `gfx`、`arch_family`、APU/GTT 与 ReBAR 状态）
   - 支持 `tp` / `cards` / `tp-wire` / `placement` / `ngram-placement` / `host-pool-mib` / `expert-split` / `park` / `draft-window` / `draft-hybrid-match` / `mm-max-patches` 以及 `groups`（`together` / `exclusive`）
   - **安全保存管线**：先写临时文件 → `radiance --check` 校验 → 备份 `.bak-<ts>`（留 10 份）→ 原子 `rename` 替换
4. **调优诊断**
   - **运行时内存与全部 GPU 显存检测 / 清理**：RAM 分段条、Swap、全卡 VRAM/GTT、`/sys/class/kfd/kfd/proc` 真实 KFD 计算进程与 Top 12 高占用进程表
   - 环境自检（已识别 AMD 显卡、`radiance`、`llama-server`、Vulkan ICD、`rad-info`、`rad-tune`、`/dev/kfd`、选择器、CPU EPP、`memlock`、`.tune`）
   - 实时 `/diagnostics` 显存预算拆解分段条（`llama-server` 下优雅回退至 `/health` + `/v1/models`）
   - 一键 `rad-tune` 核函数校准、内置快速测速与 `localStorage` A/B 对比历史表
5. **接入**
   - **OpenCode Desktop 一键同步**：适配双引擎模式（`radiance` / `llama-server`），自动从 `/v1/models`、`/diagnostics` 或 `llama-server` 参数读取上下文上限与能力，安全合并写入 `~/.config/opencode/opencode.json`
   - 一键复制模板：Codex Desktop、OpenAI 兼容客户端、Anthropic `/v1/messages`、`curl`
6. **在线更新、源地址与首次启动环境检测**
   - 侧栏底部版本号（动态读取 `app_version`）旁内置 **`检查更新`** 入口：启动静默检查 GitHub Releases、AppImage 流式下载 + `sha256sum` 校验 + 原子替换升级
   - 同弹窗实时检测 **`radiance` / `llama-server`** 状态与真实版本，提供各自**源仓库链接**及 `llmfit` 参考致谢；首次启动（或双引擎全缺失时）自动弹出本地依赖检测指引
7. **系统托盘常驻 & 单实例**
   - 原生 **`linux-ksni`** KDE `StatusNotifierItem` 托盘（多尺寸任务栏图标、悬停提示、左键唤回），右键菜单随引擎动态显示 `radiance` / `llama-server` 与 `打开 Web UI`；通过 `/proc/<pid>/exe` 精确匹配进程

---

## 快速开始

> 初次搭建请按 [docs/INSTALL.md](docs/INSTALL.md) 逐步操作（含 `radiance-inference` 安装）。

### 方式一：直接使用 Release AppImage

1. 前往 [Releases](https://github.com/HuJunRong1210/radctl/releases) 下载 `radctl_0.5.0_amd64.AppImage` 与 `.sha256` 校验文件：
   ```bash
   sha256sum -c radctl_0.5.0_amd64.AppImage.sha256
   chmod +x radctl_0.5.0_amd64.AppImage
   ./radctl_0.5.0_amd64.AppImage
   ```
2. 按 [docs/MODELS.md](docs/MODELS.md) 下载模型，复制 `configs/` 中对应模板为 `~/radiance.yaml` 并替换占位路径。

### 方式二：从源码构建

环境依赖：Rust、`node`、`webkit2gtk-4.1`、`libayatana-appindicator`、`librsvg`、`openssl`、`pkgconf`，可选 `kdialog`/`zenity`（文件选择器）。

```bash
# 前端测试（含 fast-check 属性测试）、类型检查与构建
npm ci && npm run test && npm run build
# 若系统未装 npm，可直接调用:
# ./node_modules/.bin/vitest run && ./node_modules/.bin/tsc && ./node_modules/.bin/vite build

# Rust 单元测试（含 proptest 属性测试）与 Clippy 检查
(cd src-tauri && cargo test --lib && cargo clippy --all-targets -- -D warnings)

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
├── scripts/                # （预留）Linux 辅助脚本
└── docs/                   # 完整安装指南、模型与硬件实测、调优记录
```

## 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `RADCTL_BIN` | `which radiance` | 指定 `radiance` 可执行文件路径 |
| `RADCTL_LLAMA_BIN` | `which llama-server` | 指定 `llama-server` 可执行文件路径（全 AMD 通用 GGUF 后端） |
| `RADCTL_CONFIG` | `~/radiance.yaml` | 指定配置文件路径 |
| `RADCTL_SETTINGS` | `~/.config/radctl/settings.json` | 指定 `radctl` 设置与预设文件路径 |
| `RADCTL_MOCK_GPUS` | 未设置 | 模拟显卡环境：`2`（双卡）/ `mixed`（混合多卡+核显）/ `apu`（Strix Halo 统一内存）/ `rdna2` |

## License

按原仓库与依赖协议使用（Radiance 为 Apache-2.0）。