# KVMem + Radiance（Linux 通用 RDNA4）构建与运行指南

`radctl v0.2.0` 已集成 **KVMem 256K 模式**（**默认关闭 SSD 溢出**，纯显存 + 系统 RAM，零 SSD 写入；如需 SSD 分层可按需勾选开启）。

> **重要兼容性说明**
> - 当前 `kvmem/kvmem` 的 Radiance 后端基于锁定版 **`radiance 2.2.0`（ABI `1263927339`）**，仅编译支持 **RDNA4（`gfx1200;gfx1201`）**。
> - 该后端**支持 `Qwen3.5 / Qwen3.8` Dense `.rad`**（如 `qwen3.8-27b-iq3r-v4.rad`），**不支持 `Qwen4-35B-A3B`**（Qwen4 请使用 `radctl` 的「标准 · Radiance」模式）。
> - `radiance-kvmem-server` 本身是 **KVMem + Radiance 合体单进程**，无需开两个启动器；与系统 `/usr/bin/radiance` 互斥，不可同时启动。

---

## 一、一键编译（通用 `gfx1200;gfx1201`）

本机需要：`git`、`cmake >= 3.24`、`ninja`、`python3`、`curl`、ROCm HIP SDK（`/opt/rocm`）。
编译产物完全隔离在 `~/src/kvmem/build/radiance-linux-gfx120x/`，不会覆盖系统 `/usr/bin/radiance`。

```bash
bash scripts/build-kvmem-radiance.sh
```

脚本会自动完成：
1. 浅克隆 `https://github.com/kvmem/kvmem.git` 到 `~/src/kvmem`
2. 下载隔离单头文件 `nlohmann/json.hpp`（无需 `sudo` 安装系统包）
3. 调用 `backends/radiance/tools/prepare_native.py` 拉取并打补丁 `radiance 2.2.0`
4. 编译 `radiance-kvmem-server` 与插件（`qwen35_w8a8`、`qwen35_fp8`、`libr4d`、`libavx`、`libref`、`spechub`）

---

## 二、独立启动（不使用 `radctl`）

```bash
# 默认: 127.0.0.1:8000, logical_context=262144, SSD 溢出关闭（纯显存 + RAM）
bash scripts/start-kvmem-radiance.sh /path/to/qwen3.8-27b-iq3r-v4.rad

# 如需临时开启 SSD 溢出:
KVMEM_SSD_ENABLED=1 KVMEM_DISK_MIB=8192 bash scripts/start-kvmem-radiance.sh /path/to/qwen3.8-27b-iq3r-v4.rad
```

---

## 三、RX 9070 XT 实测兼容矩阵（`qwen3.8-27b-iq3r-v4.rad`, `256K`）

| 组合 | 状态 | 驻留槽位 | 短对话 Decode | Prefill | 备注 |
| --- | --- | ---: | ---: | ---: | --- |
| `bf16` + `f16` + `dflash2`（**默认推荐**） | 通过 | **`18,176`** | `71.8 – 89.1 t/s` | `504.6 t/s` | `batch=256`, `host_mib=3584`，纯 RAM |
| `bf16` + `f32` + `dflash2`（无损状态） | 通过 | `16,128` | **`77.4 – 96.7 t/s`** | `422.5 t/s` | `batch=256`, `budget=11264` |
| `bf16` + `f16` + `dflash2` (`batch=512`) | 通过 | `17,664` | `69.6 t/s` | **`552.9 t/s`** | 更高 Prefill 吞吐 |
| `bf16` + `f32`/`f16` + `off` | 通过 | `17,664` | `40 – 43 t/s` | `260 – 292 t/s` | 无草稿稳定基线 |
| `i8`（任意组合） | 不支持 | — | — | — | `qwen35_w8a8` 报错 `shape this kernel does not serve` |

### 纯 RAM（零 SSD 写入）25K 跨页大海捞针实测

- 参数：`budget=10240`, `replay=4096`, `bf16 + f32 + dflash2`, `host_mib=2048`, **`disk_bytes=0`**
- 换页：触发 5 轮 `prefill-pressure-attention` + 1 轮 `page-softmax` Query replay（`spill=149`, `restore=33`, `avoided_bytes=1.16 GiB`）
- 速度：**Prefill `1,919.1 t/s`**，**Decode `116.8 t/s`**（草稿命中 `61/112`）
- 召回：**100% 精确命中**
