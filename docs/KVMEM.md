# KVMem + Radiance（Linux 通用 RDNA4）构建与运行指南

`radctl v0.2.0` 已集成 **KVMem 256K 模式**（**默认关闭 SSD 溢出**，纯显存 + 系统 RAM，零 SSD 写入；如需 SSD 分层可按需勾选开启）。

> **重要兼容性与互斥说明**
> - 当前 `kvmem/kvmem`（参考提交 `b04f2d6`）的 Radiance 后端基于锁定版 **`radiance 2.2.0`（ABI `1263927339`）**，本仓库脚本编译支持 **RDNA4（`gfx1200;gfx1201`）**。
> - **支持**：`Qwen3.5 / Qwen3.8` Dense `.rad` 模型（如 `qwen3.8-27b-iq3r-v4.rad`）。
> - **不支持**：`Qwen4-35B-A3B` MoE 模型（Qwen4 请使用 `radctl` 的「标准 · Radiance」模式，详见 [MODELS.md](MODELS.md)）。
> - **单进程合体运行**：`radiance-kvmem-server` 本身就是 **KVMem + Radiance 合体进程**，**无需**同时开两个启动器。
> - **进程互斥**：与系统 `/usr/bin/radiance` 互斥，不可同时运行。`radctl` 通过扫描 `/proc/<pid>/exe` basename 精确识别 `radiance` 与 `radiance-kvmem-server`（避免 Linux `comm` 15 字符截断漏检）。

---

## 一、构建流程（通用 `gfx1200;gfx1201`）

### 1.1 前置依赖

- `git`、`cmake >= 3.24`、`ninja`、`python3`、`curl`
- ROCm HIP SDK（默认 `/opt/rocm`，已在 `ROCm 10.2.0` 验证）
- **不会修改或覆盖**系统 `/usr/bin/radiance`，全部源码与产物隔离在 `~/src/kvmem/`

### 1.2 一键脚本编译

```bash
bash scripts/build-kvmem-radiance.sh
```

可选环境变量：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `KVMEM_DIR` | `~/src/kvmem` | `kvmem` 仓库存放目录 |
| `ROCM_PATH` | `/opt/rocm` | ROCm 安装根目录 |
| `JOBS` | `8` | 编译并发数（`15 GiB` RAM 若吃紧可改为 `4` 或 `6`） |

### 1.3 脚本实际执行的 4 个步骤

1. 浅克隆 `https://github.com/kvmem/kvmem.git` 到 `${KVMEM_DIR}`。
2. 下载 `nlohmann/json.hpp` (`v3.11.3`) 到 `build/deps/include/nlohmann/json.hpp`（无需 `sudo`）。
3. 调用 `backends/radiance/tools/prepare_native.py --destination build/radiance-native` 拉取锁定版 **`radiance 2.2.0`** 并打上 KVMem 补丁。
4. 调用 `backends/radiance/tools/build.py --platform linux` 针对 `gfx1200;gfx1201` 编译：
   - `radiance-kvmem-server`（约 `21 MiB`）
   - `qwen35_w8a8`、`qwen35_fp8`、`libr4d`、`libavx`、`libref`、`spechub`

编译产物路径：
- 可执行文件：`~/src/kvmem/build/radiance-linux-gfx120x/bin/radiance-kvmem-server`
- 插件目录：`~/src/kvmem/build/radiance-linux-gfx120x/radiance_home`

---

## 二、运行方式

### 2.1 在 `radctl` 中运行（推荐）

1. 打开 `radctl` →「**服务**」页。
2. 在运行模式中切换为 **`⚡ KVMem (256K)`**（若标准 `radiance` 正在运行，会自动先停后起）。
3. **SSD 溢出默认关闭**，支持一键预设按钮：`推荐 f16` / `无损 f32` / `高吞吐 512`。
4. 15 GiB RAM 主机建议保持 `host_mib: 3584`、`budget_tokens: 13312`、`replay_tokens: 4096`、`max_batched_tokens: 256`。

### 2.2 使用独立脚本启动（不依赖 `radctl`）

```bash
# 默认：127.0.0.1:8000，logical_context=262144，SSD 溢出关闭（纯显存 + RAM）
bash scripts/start-kvmem-radiance.sh /path/to/qwen3.8-27b-iq3r-v4.rad

# 临时开启 SSD 溢出（允许超长历史进一步换出到 SSD）
KVMEM_SSD_ENABLED=1 KVMEM_DISK_MIB=8192 \
  bash scripts/start-kvmem-radiance.sh /path/to/qwen3.8-27b-iq3r-v4.rad

# 切换到无损 f32 state 预设
KVMEM_STATE_DTYPE=f32 KVMEM_BUDGET=11264 \
  bash scripts/start-kvmem-radiance.sh /path/to/qwen3.8-27b-iq3r-v4.rad
```

### 2.3 启动脚本全部环境变量

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `KVMEM_ROOT` | `~/src/kvmem` | `kvmem` 根目录 |
| `KVMEM_BUILD_DIR` | `${KVMEM_ROOT}/build/radiance-linux-gfx120x` | 编译产物目录 |
| `ROCM_PATH` / `HIP_PATH` | `/opt/rocm` | ROCm 路径（同时注入 `LD_LIBRARY_PATH`） |
| `KVMEM_MODEL` | 首个位置参数 | `.rad` 模型路径 |
| `KVMEM_HOST` / `KVMEM_PORT` | `127.0.0.1` / `8000` | 监听地址与端口 |
| `KVMEM_MODEL_NAME` | `qwen38` | `/v1/models` 暴露的模型名 |
| `KVMEM_MAX_CTX` | `262144` | 逻辑上下文上限（`256K`） |
| `KVMEM_BUDGET` | `13312` | 显存驻留槽位预算（tokens） |
| `KVMEM_REPLAY` | `4096` | 换页时的 Query Replay 窗口 |
| `KVMEM_MAX_BATCHED_TOKENS` | `256` | Prefill 批处理大小（可调 `512`） |
| `KVMEM_HOST_MIB` | `3584` | 系统 RAM 换页池上限（MiB） |
| `KVMEM_SSD_ENABLED` | `0` | 是否启用 SSD 溢出（`0`=关，`1`=开） |
| `KVMEM_DISK_MIB` | `8192` | 开启 SSD 溢出时的磁盘预算（MiB） |
| `KVMEM_DISK_PATH` | `~/.local/share/kvmem-ssd` | SSD 溢出目录 |
| `KVMEM_KV_DTYPE` | `bf16` | **必须为 `bf16`**（`i8` / `fp8` 不兼容） |
| `KVMEM_STATE_DTYPE` | `f16` | 可选 `f16` 或 `f32` |
| `KVMEM_DRAFTER` | `dflash2` | `dflash2` 或 `off` |
| `KVMEM_SPEC_TOKENS` | `7` | 投机草稿步数（关闭时设 `0`） |

---

## 三、RX 9070 XT 实测兼容矩阵与成绩

测试模型：`qwen3.8-27b-iq3r-v4.rad`（`13.28 GiB`），逻辑上下文 `262,144`（`256K`），**SSD 溢出关闭**：

| 组合 | 状态 | 驻留槽位 | 短对话 Decode | Prefill | 备注 |
| --- | :---: | ---: | ---: | ---: | --- |
| `bf16` + `f16` + `dflash2`（**默认推荐**） | 通过 | **`18,176`** | `71.8 – 89.1 t/s` | `504.6 t/s` | `batch=256`, `host_mib=3584`，纯 RAM |
| `bf16` + `f32` + `dflash2`（无损状态） | 通过 | `16,128` | **`77.4 – 96.7 t/s`** | `422.5 t/s` | `batch=256`, `budget=11264` |
| `bf16` + `f16` + `dflash2` (`batch=512`) | 通过 | `17,664` | `69.6 t/s` | **`552.9 t/s`** | 更高 Prefill 吞吐 |
| `bf16` + `f32`/`f16` + `off` | 通过 | `17,664` | `40 – 43 t/s` | `260 – 292 t/s` | 无草稿稳定基线 |
| `i8`（任意组合） | 失败 | — | — | — | `qwen35_w8a8` 报错 `shape this kernel does not serve` |
| `fp8` | 失败 | — | — | — | `qwen35_w8a8` 拒绝加载 |

### 纯 RAM（零 SSD 写入）25K 跨页大海捞针实测

- 参数：`budget=10240`, `replay=4096`, `bf16 + f32 + dflash2`, `host_mib=2048`, **`disk_bytes=0`**
- 换页行为：触发 5 轮 `prefill-pressure-attention` + 1 轮 `page-softmax` Query replay（`spill=149`, `restore=33`, `avoided_bytes=1.16 GiB`）
- 速度：**Prefill `1,919.1 t/s`**，**Decode `116.8 t/s`**（草稿命中 `61/112`）
- 准确率：**100% 精确命中**

---

## 四、常见问题

- **启动失败 / 找不到 `libamdhip64.so`**：确认 `ROCM_PATH=/opt/rocm` 且已通过 `scripts/start-kvmem-radiance.sh`（或 `radctl`）启动，脚本会自动设置 `LD_LIBRARY_PATH`。
- **想看 KVMem 是否真的只用内存**：保持 `KVMEM_SSD_ENABLED=0`（默认），启动日志会显示 `ssd=关闭（纯显存+RAM）`，不会传 `--kvmem-disk-path` 参数。
- **同时开了系统 `radiance` 报错端口占用**：先停掉另一个引擎再切换。
- **与其他显卡兼容性**：若有其他 RDNA4 或 AMD 架构，可在 `scripts/build-kvmem-radiance.sh` 中调整 `ARCH_ARGS=(--arch gfx1200 --arch gfx1201)` 后重编。
