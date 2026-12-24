# 模型配置、硬件参考与实测报告

本文档记录在 **AMD RX 9070 XT（16 GiB VRAM）+ 15.25 GiB RAM** 平台上实测调优的两套主力模型配置、显存/内存账单及详细跑分数据，供同级别硬件参考。

> 从零安装软件与下载模型步骤见 [INSTALL.md](INSTALL.md)。

---

## 一、实测参考主机环境

| 项目 | 配置 |
| --- | --- |
| 操作系统 / 内核 | CachyOS Linux，`Linux 7.4.0-1-cachyos x86_64` |
| CPU | AMD Ryzen 7 9800X3D（8C / 16T，`amd-pstate-epp` = `performance`） |
| GPU | AMD Radeon RX 9070 XT（Navi 48 / `gfx1201`，`16 GiB VRAM`，ReBAR ON，上游桥 `PCIe 4.0 x16`） |
| 内存 / Swap | `15.25 GiB RAM` + `15.2 GiB zram0` |
| NVMe SSD | Predator SSD GM7 1TB（PCIe 4.0） |
| ROCm / 驱动 | `ROCm 10.2.0`（`rocm-hip-sdk 10.2-3`、`rocminfo 10.2-1.1`），`mesa 26.3.3` |
| 引擎版本 | `radiance-inference 2.12.1-2`（标准模式）；`kvmem b04f2d6 + radiance 2.2.0`（KVMem 模式） |
| 调优缓存 | `radtune 2` 共 **37 条**记录（Qwen3.8：17 条 + Qwen4：20 条） |
| 未启用的激进选项 | `ulimit -l = 8192`（默认）、未设置 `amd_iommu=pt` |

---

## 二、主力模型对比总览

| 模型 | 运行模式 | 最大上下文 | 量化 / KV / State | Prefill | Decode | 视觉 | SSD 写入 | 适用场景 |
| --- | --- | ---: | --- | ---: | ---: | :---: | :---: | --- |
| **Qwen4-35B-A3B** | 标准 (`2.12.1`) | **`128K`** (`131,104`) | `IQ3R-V4` / `i4r` / `f32` | **`5,985 t/s`** | **`329 – 351 t/s`** | 保留 | **0**（只读查表） | **日常主力**：代码、Agent、长文分析 |
| **Qwen3.8-27B** | 标准 (`2.12.1`) | `70K` (`71,892`) | `IQ3R-V4` / `i4r` / `f16` | `~2,500 t/s` | `110 – 152 t/s`（峰 `225`） | 保留 | **0** | Dense 基线、需要 `prefix-cache` |
| **Qwen3.8-27B** | KVMem (`2.2.0`) | **`256K`** (`262,144`) | `IQ3R-V4` / `bf16` / `f16` | `~1,919 t/s` | `72 – 122 t/s` | 关闭 | **0**（默认关溢出） | 超长上下文跨页检索（纯 RAM） |

---

## 三、Qwen4-35B-A3B IQ3R-V4 + DFlash2（日常主力推荐）

- **来源**：[`davetha/Qwen4-35B-A3B-Radiance-IQ3R-V4-DFlash2`](https://huggingface.co/davetha/Qwen4-35B-A3B-Radiance-IQ3R-V4-DFlash2)
- **文件名**：`qwen4-35b-a3b-iq3r-v4-df2.rad`
- **精确大小**：`38,763,888,640` 字节（`36.10 GiB`）
- **SHA-256**：`f221a7ed6df34e5ba7c93aa8279a630b8e077e51b138b7ab3b29acfd059b27f5`
- **模型结构**：`RAD2` / `qwen4exp` / 40 层 / **256 路由专家（top-8 + 1 shared）** / 原生 `1M` 训练上下文 / 含视觉塔与 DFlash2 草稿模型

### 3.1 为什么 `16 GiB VRAM + 15.25 GiB RAM` 能跑下 `36.10 GiB` 模型？

| 模块 | 体积 | 存放位置 / 策略 | 说明 |
| --- | ---: | --- | --- |
| PLE n-gram 查找表（E4M3） | `19.07 GiB` | `ngram-placement: disk` | 通过 NVMe `O_DIRECT` **只读**按需读取，**零 SSD 写入** |
| 静态主干权重 | `2.54 GiB` | VRAM 常驻 | 注意力/归一化/路由器等热权重 |
| 256 个路由专家 | `~11.4 GiB` | `placement: expert_tiered` | **`10.16 GiB` 热专家常驻 VRAM** + `1.28 GiB` 冷专家放 RAM 池 |
| 词表 Embedding + 视觉编码器 | `~1.78 GiB` | `ram`（`embedding` + `vision-tower`） | 保留多模态识图；若不用视觉可删掉省 `~852 MiB` |
| `128K` `i4r` KV 缓存 | `861 MiB` | VRAM（动态借用） | 对比：`64K` `i4r` 为 `496 MiB`；空闲时借回给专家池 |

### 3.2 配套模板与关键字段说明

- 模板：[`configs/qwen4-35b-a3b-iq3r-v4-df2-128k.radiance.yaml`](../configs/qwen4-35b-a3b-iq3r-v4-df2-128k.radiance.yaml)
- OpenCode 示例：[`configs/opencode-qwen4.example.json`](../configs/opencode-qwen4.example.json)

| 配置键 | 推荐值 | 为什么这样设 |
| --- | --- | --- |
| `placement` | `expert_tiered` | 把高频专家留在 16GB 显存，冷专家放内存池 |
| `ngram-placement` | `disk` | 把 `19.07 GiB` 只读查表留在 NVMe，直接绕开内存限制 |
| `host-pool-mib` | `3584` | 实测 `128K` 下冷专家池实际占用 **`3.06 GiB`**；设为 `5120` 会无谓挤占桌面内存 |
| `host-headroom-mib` | `2048` | 在 `15.25 GiB` RAM 上，默认 `4096` 会导致保留视觉时启动 OOM |
| `gpu-headroom-mib` | `96` | 单卡独占，预留 `96 MiB` 给显示/桌面即可最大化专家与 KV 空间 |
| `max-model-len` | `131072` | 实测实际可用 `131,104` tokens |
| `kv-cache-dtype` | `i4r` | `128K` 仅占 `861 MiB` 显存 |
| `state-cache-dtype` | `f32` | **`qwen4exp_fp8.so` 强制要求 `f32`**，不支持 `f16` |
| `prefix-cache-mib` | `0` | 让位给专家池与 `128K` KV |
| `draft-coupling` | `on` | 启用 DFlash2 投机解码 |
| `draft-verify` | `traversal` | 遍历验证路径 |
| `draft-window` | `adaptive` | 自适应草稿窗口 |
| `draft-hybrid-match` | `6` | A/B 实测比默认 `8` 在代码改写场景快 **`+7.7%`** |
| `vision-tower-placement` | `ram` | 保留图片识别能力；不需要时移除并设 `mm-max-patches: 0` |

### 3.3 实测跑分与真实体验

全部数据在 `128K` + `i4r` + `draft-window: adaptive` + `draft-hybrid-match: 6` + 37 行 `.tune` 下测得：

| 测试场景 | 上下文长度 | Prefill | Decode | 草稿命中 | 结果 / 剩余内存 |
| --- | ---: | ---: | ---: | ---: | --- |
| Rust 代码生成（1,024 tokens） | `55 → 1,079` | — | **`350.7 t/s`** | `804/1439` (`55.9%`) | 结构完整 |
| 代码改写（TS → Zod） | 短/中 | `1,850 t/s` | **`345.8 t/s`** | `789/1341` (`58.8%`) | 相比 `match=8` **`+7.7%`** |
| 逻辑推理（五盒排序，`depth0=off`） | 短/中 | — | **`324.6 t/s`** | `45.4%` | 避开 `depth0=on` 的 `-7.1%` 退化 |
| **104K 三针大海捞针** | **`104,477`** | **`5,985.2 t/s`**（`17.5s`） | **`329.1 t/s`** | `104/209` | **3/3 精确命中**；跑完剩 **`3.0 GiB` RAM**（空闲约 `4.4 GiB`） |
| 真实 OpenCode 15 轮会话 | `9K – 32K` | `5,212 – 5,610 t/s` | `236 – 344 t/s` | — | TTFT **`412 – 643 ms`** |

> **客户端兼容性提醒**：Qwen4 `/v1/models` 返回的 `reasoning_efforts` 是 `["none", "minimal", "low", "high", "xhigh"]`，**不包含 `"medium"`**。传入 `"medium"` 会返回 HTTP `400`。

---

## 四、Qwen3.8-27B IQ3R-V4 + DFlash2（纯显存 70K / KVMem 256K）

- **文件名**：`qwen3.8-27b-iq3r-v4.rad`
- **精确大小**：`14,261,252,096` 字节（`13.28 GiB`）
- **模型结构**：`RAD2` / `qwen35` / `w8a8_fwht128` / 64 层 / `262K` 训练上下文 / 含视觉与 `DFlash2DraftModel`（`block_size=8`）
- **配套模板**：[`configs/qwen3.8-27b-iq3r-v4-70k.radiance.yaml`](../configs/qwen3.8-27b-iq3r-v4-70k.radiance.yaml)

| 运行模式 | 上下文上限 | KV / State | Prefill | Decode | 特性 / 备注 |
| --- | ---: | --- | ---: | ---: | --- |
| **标准模式**（`radiance 2.12.1`） | **`71,892`** | `i4r` / `f16` | `~2,500 t/s` | `110 – 152 t/s`（峰 `225 t/s`） | 纯显存，保留视觉与 **`prefix-cache-mib: 2080`** |
| **KVMem 模式**（`radiance 2.2.0`） | **`262,144` (`256K`)** | `bf16` / `f16` 或 `f32` | `~1,919 t/s`（25K） | `72 – 122 t/s` | 纯显存 + RAM 分页，默认零 SSD 写入（见 [KVMEM.md](KVMEM.md)） |

### 历史实测参考（OpenCode 真实任务）

- **70K 标准模式**：在 `test_70k.log`（2,400 行 / 230,804 字节）3 条隐藏记录提取任务中，14 轮工具调用平均 Decode **`152 t/s`**，中位 TTFT `1.4s`，3 处记录全部准确命中；跑完系统尚余 `~4.7 GiB` 内存。
- **对比之前配置**：`i4r` 相比 `i8` 在不降速前提下，纯显存上限直接从 `~64K` 扩展到 `71,892`（配 `81,920` 设定可探到显存物理极限）。

---

## 五、下载与校验通用步骤

```bash
# 推荐先下到 .part，确认 SHA-256 与字节数无误再 mv，防止 radctl 扫到残缺文件
curl -fSL -C - --retry 10 --retry-delay 5 \
  -o /path/to/models/qwen4-35b-a3b-iq3r-v4-df2.rad.part \
  "https://huggingface.co/davetha/Qwen4-35B-A3B-Radiance-IQ3R-V4-DFlash2/resolve/main/qwen4-35b-a3b-iq3r-v4-df2.rad"

sha256sum /path/to/models/qwen4-35b-a3b-iq3r-v4-df2.rad.part
mv /path/to/models/qwen4-35b-a3b-iq3r-v4-df2.rad.part /path/to/models/qwen4-35b-a3b-iq3r-v4-df2.rad

# 用 rad-info 快速查看架构、量化与层数
rad-info /path/to/models/qwen4-35b-a3b-iq3r-v4-df2.rad
```
