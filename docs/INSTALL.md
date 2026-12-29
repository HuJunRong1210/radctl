# 完整安装与部署流程（从零搭建）

本文档提供从全新 Linux 系统开始部署 **`radiance` + `KVMem` + `Qwen4 / Qwen3.8` + `radctl` + OpenCode** 的完整步骤。所有参数与实测数据均基于以下参考主机验证通过。

---

## 一、参考主机配置与前置要求

### 1.1 本文实测参考配置

| 组件 | 规格 / 版本 | 说明 |
| --- | --- | --- |
| 操作系统 | **CachyOS Linux**（Arch 系） | 内核 `7.4.0-1-cachyos x86_64` |
| CPU | **AMD Ryzen 7 9800X3D**（8C / 16T） | `amd-pstate-epp` 设为 `performance` |
| 显卡（GPU） | **AMD Radeon RX 9070 XT**（Navi 48 / `gfx1201`） | **16 GiB VRAM**，已开启 **ReBAR**，链路 `PCIe 4.0 x16`（桥端 `16.0 GT/s x16`） |
| 内存 / Swap | **15.25 GiB RAM** + **15.2 GiB `zram0` Swap** | 系统可用内存偏紧，Qwen4 配置已专门收紧 `host-pool-mib` / `host-headroom-mib` |
| 存储（SSD） | **Predator SSD GM7 1TB NVMe**（PCIe 4.0） | Qwen4 的 `19.07 GiB` PLE n-gram 表通过 `O_DIRECT` **只读**映射 |
| 驱动 / 计算栈 | **ROCm `10.2.0`**（`rocm-hip-sdk 10.2-3`、`rocminfo 10.2-1.1`） | `mesa 26.3.3`、`vulkan-radeon 26.3.3` |
| 主推理引擎 | **`radiance-inference 2.12.1-2`**（AUR） | 用于 Qwen4 `128K` 与 Qwen3.8 `70K` 标准模式 |
| KVMem 引擎 | **`kvmem/kvmem` (`b04f2d6`) + `radiance 2.2.0`** | 隔离编译于 `~/src/kvmem/build/radiance-linux-gfx120x/`，通用 RDNA4（`gfx1200;gfx1201`） |
| 调优缓存 | `radtune 2`（**37 条**缓存记录） | 覆盖 Qwen3.8（17 条）+ Qwen4（20 条） |
| 默认系统参数 | `ulimit -l = 8192`、`amd_iommu` 未传 `pt` | 下文实测数据均在**未做**激进内核改动前测得 |

### 1.2 最低 / 推荐门槛

- **GPU**：AMD RDNA4（`gfx1200` / `gfx1201`，如 RX 9070 / 9070 XT）或 `radiance` 支持的其他 AMD GPU；KVMem 附带脚本默认针对 RDNA4。
- **显存**：`16 GiB` 可跑 **Qwen4-35B-A3B `128K`** 与 **Qwen3.8-27B `70K` / KVMem `256K`**。
- **内存**：建议 `>= 16 GiB`（`15.25 GiB` 实测可用，关闭多余桌面应用更稳；`32 GiB+` 可进一步增大 `host-pool-mib` 或保留 `prefix-cache-mib`）。
- **磁盘空间**：
  - `qwen4-35b-a3b-iq3r-v4-df2.rad`：`36.10 GiB`（强烈建议放在 **NVMe SSD**）
  - `qwen3.8-27b-iq3r-v4.rad`：`13.28 GiB`
  - KVMem 源码与编译产物：约 `2–4 GiB`
  - `radctl` 源码与构建缓存（若自行编译）：约 `3–5 GiB`

---

## 二、安装系统依赖与 ROCm

### Arch Linux / CachyOS（本文环境）

```bash
# 1. 基础构建工具 + ROCm + 音视频/矩阵库 + radctl 运行/编译依赖
sudo pacman -S --needed \
  base-devel git cmake ninja python curl pkgconf openssl \
  rocm-hip-sdk rocminfo mesa vulkan-radeon ffmpeg openblas \
  webkit2gtk-4.1 libayatana-appindicator librsvg \
  kdialog # 或 zenity，用于原生文件/目录选择对话框

# 2. 将当前用户加入 render 与 video 组（确保可访问 /dev/kfd 与 /dev/dri）
sudo usermod -aG render,video "$USER"
```

> 加入用户组后需要**重新登录或重启**才能生效。

### 验证 GPU 与 ROCm 是否就绪

```bash
# 检查设备节点权限
ls -l /dev/kfd /dev/dri/renderD*

# 检查 ROCm 是否能识别你的 GPU 及 gfx 架构（例如 gfx1201）
rocminfo | grep -E "Name:|Marketing Name:" | head -n 10
```

> 若提示权限不足，确认 `groups` 输出包含 `render` 和 `video`。

---

## 三、安装主推理引擎 `radiance`（标准模式）

`radiance` 负责运行 **Qwen4-35B-A3B（`128K`）** 与 **Qwen3.8-27B（`70K` 纯显存）**。

### 方式 A：通过 AUR 安装（Arch / CachyOS 推荐）

```bash
# 使用 yay（或 paru）
yay -S radiance-inference
```

> 该包来自 [Codeberg: StillDeadcode/radiance](https://codeberg.org/StillDeadcode/radiance)，会自动针对本机检测到的最新 AMD GPU 编译 release 版本。编译过程需要几分钟，请耐心等待。
> 如果在构建后期进度条停留（例如 `858/861`），通常是正在链接大型 GPU `.so` 插件或 HIP kernel，属正常现象，不要提前中断。

### 方式 B：从源码手动构建（其他发行版或需自定义选项）

```bash
mkdir -p ~/src && cd ~/src
git clone https://codeberg.org/StillDeadcode/radiance.git
cd radiance
# 具体 CMake 参数请参考仓库 README（确保指向 /opt/rocm 并指定正确的 GPU arch）
cmake -B build -G Ninja -DCMAKE_BUILD_TYPE=Release
cmake --build build -j"$(nproc)"
```

### 验证安装结果

安装完成后应具备以下命令：

```bash
which radiance rad-info rad-tune rad-yaml rad-kbench
ls -l /usr/bin/radiance /usr/bin/rad-info /usr/bin/rad-tune
```

---

## 四、构建隔离版 `KVMem + radiance 2.2.0`（可选）

> **何时需要？** 只有当你希望在 **Qwen3.5 / Qwen3.8 Dense 模型**上开启 **`256K` 虚拟上下文**（纯显存 + RAM 分页，默认零 SSD 写入）时才需要构建。
> **Qwen4-35B-A3B 请直接使用上面的标准 `radiance 2.12.1`**，不要使用 KVMem 后端（详见 [KVMEM.md](KVMEM.md)）。

### 特点

- 完全隔离在 `~/src/kvmem/build/radiance-linux-gfx120x/`，**不会覆盖**系统 `/usr/bin/radiance`。
- 同时编译 `gfx1200;gfx1201`（RX 9070 / 9070 XT 通用 RDNA4）。
- 自带隔离单头文件 `nlohmann/json.hpp`，无需 `sudo` 安装系统 json 包。

### 一键构建

```bash
cd ~/src/radctl   # 或你克隆本仓库的位置
bash scripts/build-kvmem-radiance.sh
```

可以通过环境变量自定义目录或并行度（15 GiB 内存建议 `JOBS=6`～`8`，避免编译 OOM）：

```bash
JOBS=6 KVMEM_DIR="$HOME/src/kvmem" ROCM_PATH=/opt/rocm \
  bash scripts/build-kvmem-radiance.sh
```

### 构建步骤拆解（脚本自动执行）

1. 浅克隆 `https://github.com/kvmem/kvmem.git` 到 `~/src/kvmem`
2. 下载 `nlohmann/json.hpp` (`v3.11.3`) 到 `build/deps/include/nlohmann/json.hpp`
3. 执行 `python3 backends/radiance/tools/prepare_native.py --destination build/radiance-native` 拉取锁定版 **`radiance 2.2.0`**（ABI `1263927339`）并打上 KVMem 补丁
4. 执行 `python3 backends/radiance/tools/build.py --platform linux ...` 编译：
   - 主程序：`radiance-kvmem-server`（约 `21 MiB`）
   - 插件：`qwen35_w8a8`、`qwen35_fp8`、`libr4d`、`libavx`、`libref`、`spechub`

### 验证构建产物

```bash
ls -lh ~/src/kvmem/build/radiance-linux-gfx120x/bin/radiance-kvmem-server
ls -d ~/src/kvmem/build/radiance-linux-gfx120x/radiance_home
```

---

## 五、下载并校验模型权重（`.rad`）

建议将模型统一放在 NVMe SSD 目录（如 `~/models` 或 `~/文档/ai/Models`）。

### 5.1 Qwen4-35B-A3B IQ3R-V4 + DFlash2（主力推荐，`128K`）

```bash
mkdir -p ~/models
curl -fSL -C - --retry 10 --retry-delay 5 \
  -o ~/models/qwen4-35b-a3b-iq3r-v4-df2.rad.part \
  "https://huggingface.co/davetha/Qwen4-35B-A3B-Radiance-IQ3R-V4-DFlash2/resolve/main/qwen4-35b-a3b-iq3r-v4-df2.rad"

# 校验 SHA-256，必须与下值完全一致:
# f221a7ed6df34e5ba7c93aa8279a630b8e077e51b138b7ab3b29acfd059b27f5
sha256sum ~/models/qwen4-35b-a3b-iq3r-v4-df2.rad.part

# 校验文件字节数（应为 38763888640 字节 / 36.10 GiB）后改名
stat -c '%s %n' ~/models/qwen4-35b-a3b-iq3r-v4-df2.rad.part
mv ~/models/qwen4-35b-a3b-iq3r-v4-df2.rad.part ~/models/qwen4-35b-a3b-iq3r-v4-df2.rad
```

### 5.2 使用 `rad-info` 检查模型完整性与元信息

```bash
rad-info ~/models/qwen4-35b-a3b-iq3r-v4-df2.rad
```

> 使用 `.part` 后缀下载完再 `mv`，可防止 `radctl` 在下载中途扫描到残缺文件。更多模型参数对比与 `Qwen3.8-27B` 详情见 [MODELS.md](MODELS.md)。

---

## 六、初始化配置文件 `~/radiance.yaml`

从仓库 `configs/` 复制对应模板为 `~/radiance.yaml`，并将占位路径替换为你的真实路径：

```bash
# 1. 创建 radiance-home（存放 .tune 调优缓存等）
mkdir -p ~/.local/share/radiance-home

# 2. 复制 Qwen4 128K 配置模板
cp configs/qwen4-35b-a3b-iq3r-v4-df2-128k.radiance.yaml ~/radiance.yaml

# 3. 替换路径占位符（注意确认模型路径正确）
sed -i "s|/path/to/.local/share/radiance-home|${HOME}/.local/share/radiance-home|g" ~/radiance.yaml
sed -i "s|/path/to/models|${HOME}/models|g" ~/radiance.yaml

# 4. 使用 radiance 自带校验器验证语法与键名
radiance --check --config ~/radiance.yaml
```

> **提示**：
> - `configs/qwen3.8-27b-iq3r-v4-70k.radiance.yaml` 为 Qwen3.8-27B 纯显存 `70K` 模板。
> - `configs/settings.example.json` 为 `radctl` 的双模型预设示例，可参考或直接复制到 `~/.config/radctl/settings.json`（同样替换路径占位符）。

---

## 七、为本机运行 `rad-tune` 核函数校准

每个**新模型**首次部署前建议跑一次 `rad-tune`（约 30–90 秒），结果保存在 `~/.local/share/radiance-home/tune/`，无需 `sudo`：

> 运行前请确保没有任何 `radiance` / `radiance-kvmem-server` 正在占用显存。

```bash
rad-tune \
  --home ~/.local/share/radiance-home \
  -m ~/models/qwen4-35b-a3b-iq3r-v4-df2.rad \
  --max-tok 256 \
  --max-seqs 1 \
  --max-ctx 131072 \
  --kv-cache-dtype i8 \
  --num-speculative-tokens auto
```

也可以直接打开 `radctl` →「**调优诊断**」页面一键执行并实时查看进度日志。

验证 `.tune` 是否生成：

```bash
ls -la ~/.local/share/radiance-home/tune/
grep -cvE '^(radtune|machine|#|$)' ~/.local/share/radiance-home/tune/*.tune
```

---

## 八、安装或构建 `radctl` 桌面控制台

### 方式 A：直接使用 Release AppImage（最省事）

```bash
mkdir -p ~/Applications && cd ~/Applications

# 从 GitHub Releases 下载 v0.4.0 与校验文件
curl -fSL -O "https://github.com/HuJunRong1210/radctl/releases/download/v0.4.0/radctl_0.4.0_amd64.AppImage"
curl -fSL -O "https://github.com/HuJunRong1210/radctl/releases/download/v0.4.0/radctl_0.4.0_amd64.AppImage.sha256"

# 校验 SHA-256
sha256sum -c radctl_0.4.0_amd64.AppImage.sha256

# 赋予执行权限并启动
chmod +x radctl_0.4.0_amd64.AppImage
./radctl_0.4.0_amd64.AppImage
```

> 后续新版本可在 `radctl` 左下角点击 **`检查更新`** 自动从 GitHub Releases 下载校验并原子替换 AppImage；弹窗同时显示 `radiance` / `KVMem` / `llama-server` 安装状态。若从旧版手动升级，直接替换 `~/Applications/` 下的 AppImage 即可，原有 `~/.config/radctl/settings.json` 会保留。

### 方式 B：从源码构建与打包 AppImage

前置依赖：Rust (`rustc` / `cargo`)、`nodejs`（含 `npm` 或已有 `node_modules`）、`webkit2gtk-4.1`、`libayatana-appindicator`、`librsvg`、`openssl`、`pkgconf`。

```bash
git clone https://github.com/HuJunRong1210/radctl.git
cd radctl

# 1. 安装前端依赖并构建（检查 TS 类型 + Vite 打包）
npm ci && npm run build
# 若系统未装 npm，可直接调用本地二进制:
# ./node_modules/.bin/tsc && ./node_modules/.bin/vite build

# 2. 运行 Rust 后端单元测试（19 项）
(cd src-tauri && cargo test --lib)

# 3. 打包 AppImage
npm run tauri build
# 或跳过 beforeBuildCommand（前端已提前构建时）:
# ./node_modules/.bin/tauri build --config '{"build":{"beforeBuildCommand":""}}'
```

产物位于：
```text
src-tauri/target/release/bundle/appimage/radctl_0.4.0_amd64.AppImage
```

---

## 九、启动服务并接入客户端

### 9.1 在 `radctl` 中启动

1. 启动 `radctl`，在「**模型库**」页添加你的模型目录（如 `~/models`），确认 `RAD2` 头校验通过且无损坏警告。
2. 切回「**服务**」页，检查启动前自检灯号（显存空闲 / 内存可用 / `.tune` 缓存）。
3. 选择模式：
   - **标准 · Radiance**：运行 Qwen4 `128K` 或 Qwen3.8 `70K`。
   - **⚡ KVMem**：运行 Qwen3.8 等支持 `KVMem` 插件的 `.rad` 模型（默认关闭 SSD 溢出，纯显存 + RAM）。
   - **llama-server**：运行任意 `.gguf` 模型（Arch/CachyOS 可选装 `yay -S llama.cpp-vulkan` 或 `llama.cpp-rocm`）。
4. 点击 **启动**，等待状态变为 `Running` 后，可点击 **Dashboard** 打开 `http://127.0.0.1:8000` 查看实时指标。

### 9.2 命令行快速自检 API

```bash
# 查看已加载模型与 reasoning_efforts
curl -s http://127.0.0.1:8000/v1/models | python3 -m json.tool

# 查看显存预算与可用 KV Tokens
curl -s http://127.0.0.1:8000/diagnostics | python3 -m json.tool

# 发送一条测试对话
curl -s http://127.0.0.1:8000/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "model": "qwen4",
    "messages": [{"role": "user", "content": "用一句话介绍你自己"}],
    "max_tokens": 128
  }' | python3 -m json.tool
```

### 9.3 接入 OpenCode Desktop / CLI

最推荐直接在 `radctl` 的「**接入**」页点击 **同步到 OpenCode**：它会自动从 `/v1/models` 和 `/diagnostics` 读取真实上下文上限、视觉支持及 `reasoning_efforts` 档位，备份原文件（`.bak-<ts>`）后安全合并写入 `~/.config/opencode/opencode.json`。

也可以手动参考 [`configs/opencode-qwen4.example.json`](../configs/opencode-qwen4.example.json) 配置。

> **注意**：Qwen4 的 `reasoning_efforts` 是 `["none", "minimal", "low", "high", "xhigh"]`，**没有 `"medium"`**。手动配置时务必不要填入 `"medium"`，否则会触发 HTTP 400。

### 9.4 接入 Codex Desktop / 其他 OpenAI 兼容工具

- **Base URL**：`http://127.0.0.1:8000/v1`
- **API Key**：任意非空字符串（如 `local`）
- **Model**：`qwen4`（或 `qwen38`，以 `/v1/models` 返回为准）
- `radctl`「接入」页提供 Codex Desktop（`~/.codex/config.toml`）、Anthropic `/v1/messages` 及 `curl` 一键复制模板。

---

## 十、常见故障排查（FAQ）

| 现象 | 原因 | 解决方法 |
| --- | --- | --- |
| 启动 Qwen4 报 OOM / 分配内存失败 | `15 GiB` RAM 下 `host-headroom-mib: 4096` 或 `host-pool-mib: 5120` 过高 | 改用模板推荐值：`host-pool-mib: 3584`、`host-headroom-mib: 2048`；或在「调优诊断」页先清理缓存/关闭高内存后台应用；或删除 `vision-tower-placement: ram` 并设 `mm-max-patches: 0`（再省 `~852 MiB`） |
| Qwen4 启动报错不支持 `state-cache-dtype: f16` | `qwen4exp_fp8.so` 仅支持 `f32` recurrent state | 将 `state-cache-dtype` 改为 `f32` |
| OpenCode 请求返回 HTTP `400`（effort 错误） | Qwen4 不支持 `reasoning_effort: "medium"` | 在 `radctl`「接入」页重新同步，或手动移除 `medium` |
| KVMem 启动后 step 0 报错 `shape this kernel does not serve` | `qwen35_w8a8` 在 `radiance 2.2.0` 中不支持 `i8` / `fp8` KV | KVMem 模式使用 `kv-cache-dtype: bf16`（`state-cache-dtype: f16` 或 `f32`） |
| 启动提示端口 `8000` 被占用或进程冲突 | 残留 `radiance` / `radiance-kvmem-server` 进程 | 在 `radctl`「服务」页点停止，或「调优诊断」页检查 KFD 进程；`radiance-kvmem-server` 与系统 `radiance` 互斥，不可同时运行 |
| 桌面托盘/图标异常或启动崩溃 | 缺少 `libayatana-appindicator` 或 `webkit2gtk-4.1` | Arch/CachyOS 安装 `webkit2gtk-4.1 libayatana-appindicator librsvg` |
| `/dev/kfd` 拒绝访问 | 当前用户不在 `render` / `video` 组 | 执行 `sudo usermod -aG render,video "$USER"` 后重新登录 |
| 编译 `kvmem` 时 OOM 或卡死 | 并行度过高吃满 `15 GiB` 内存 | 使用 `JOBS=4` 或 `JOBS=6` 重试 `bash scripts/build-kvmem-radiance.sh` |
| 文件选择按钮没反应 | 系统缺少原生对话框工具 | 安装 `kdialog`（KDE）或 `zenity`（GNOME/通用） |
