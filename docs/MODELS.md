# 模型配置与实测参考（RX 9070 XT 16GB + 15GB RAM）

本文档记录在 **AMD Ryzen 7 9800X3D + Radeon RX 9070 XT (`gfx1201`, 16 GiB VRAM, ReBAR ON) + 15.25 GiB RAM + NVMe**（CachyOS Linux / ROCm 7.17 / `radiance 2.12.1`）上实测通过的两套主力模型配置，供同级别硬件参考。

---

## 1. Qwen4-35B-A3B IQ3R-V4 + DFlash2（日常主力推荐）

- **来源**：[`davetha/Qwen4-35B-A3B-Radiance-IQ3R-V4-DFlash2`](https://huggingface.co/davetha/Qwen4-35B-A3B-Radiance-IQ3R-V4-DFlash2)
- **文件**：`qwen4-35b-a3b-iq3r-v4-df2.rad`
- **大小**：`38,763,888,640` 字节（`36.10 GiB`）
- **SHA-256**：`f221a7ed6df34e5ba7c93aa8279a630b8e077e51b138b7ab3b29acfd059b27f5`
- **架构摘要**：`RAD2` / `qwen4exp` / 40 层 / **256 路由专家（top-8 + 1 shared）** / 原生 `1M` 训练上下文 / 含视觉与 DFlash2

### 为什么 16GB 显存 + 15GB 内存能跑 36.1 GiB 的模型？

`36.10 GiB` 容器内部结构：

| 部分 | 大小 | 存放位置 |
| --- | ---: | --- |
| PLE n-gram 查找表（E4M3） | `19.07 GiB` | `ngram-placement: disk`（NVMe `O_DIRECT` **只读**查表，零 SSD 写入） |
| 静态主干权重 | `2.54 GiB` | VRAM 常驻 |
| 256 个路由专家 | `~11.4 GiB` | `placement: expert_tiered`（**`10.16 GiB` 热专家常驻 VRAM** + `1.28 GiB` 冷专家放 RAM 池） |
| 词表 Embedding + 视觉编码器 | `~1.78 GiB` | `embedding-placement: ram` + `vision-tower-placement: ram` |
| `128K` `i4r` KV 缓存 | `861 MiB` | VRAM（空闲时自动借回给专家池） |

### 配套配置模板

- [`configs/qwen4-35b-a3b-iq3r-v4-df2-128k.radiance.yaml`](../configs/qwen4-35b-a3b-iq3r-v4-df2-128k.radiance.yaml)
- [`configs/opencode-qwen4.example.json`](../configs/opencode-qwen4.example.json)

### 实测注意事项

1. **`state-cache-dtype` 必须为 `f32`**：`qwen4exp_fp8.so` 暂不支持 `f16` recurrent state。
2. **`host-headroom-mib: 2048`**：15 GiB 内存环境下，默认 `4096` 会导致 `vision-tower-placement: ram` 启动时报 OOM。
3. **`host-pool-mib: 3584`**：实测冷专家池实际使用 `3.06 GiB`，预留 `5120` 会无谓挤占桌面可用内存。
4. **`reasoning_effort` 档位**：Qwen4 返回 `["none", "minimal", "low", "high", "xhigh"]`，**不支持 `"medium"`**（传 `medium` 会返回 HTTP 400）。用 `radctl` 的「接入」页会自动读取 `/v1/models` 真实档位。

### 实测成绩（`128K` + `i4r` + `draft-window: adaptive` + `draft-hybrid-match: 6` + 37 行 `.tune`）

| 测试场景 | 上下文 | Prefill | Decode | 草稿命中 | 结果 |
| --- | ---: | ---: | ---: | ---: | --- |
| Rust 代码生成（1,024 tokens） | 55 → 1,079 | — | **`350.7 t/s`** | `804/1439` (`55.9%`) | 质量优秀 |
| 代码改写（TS → Zod） | — | `1,850 t/s` | **`345.8 t/s`** | `789/1341` (`58.8%`) | 相比 `match=8` 快 **`+7.7%`** |
| **104K 三针大海捞针** | **`104,477`** | **`5,985.2 t/s`**（`17.5s`） | **`329.1 t/s`** | `104/209` | **3/3 精确命中**，跑完剩 `3.0 GiB` RAM |
| 真实 OpenCode 15 轮会话 | `9K – 32K` | `5,212 – 5,610 t/s` | `236 – 344 t/s` | — | TTFT `412 – 643 ms` |

---

## 2. Qwen3.8-27B IQ3R-V4 + DFlash2（纯显存 70K / KVMem 256K）

- **文件**：`qwen3.8-27b-iq3r-v4.rad`（`14,261,252,096` 字节 / `13.28 GiB`）
- **架构摘要**：`RAD2` / `qwen35` / `w8a8_fwht128` / 64 层 / 262K 训练上下文 / 含视觉与 `DFlash2DraftModel`（`block_size=8`）
- **配套配置模板**：[`configs/qwen3.8-27b-iq3r-v4-70k.radiance.yaml`](../configs/qwen3.8-27b-iq3r-v4-70k.radiance.yaml)

| 运行模式 | 上下文 | KV / State | Decode | 备注 |
| --- | ---: | --- | ---: | --- |
| 标准模式（`radiance 2.12.1`） | **`71,892`** | `i4r` / `f16` | `110 – 152 t/s`（峰值 `225 t/s`） | 支持视觉与前缀缓存 `2080 MiB` |
| KVMem 模式（`radiance 2.2.0`） | **`262,144` (`256K`)** | `bf16` / `f16` 或 `f32` | `72 – 122 t/s` | 纯显存 + RAM，零 SSD 写入（见 [KVMEM.md](KVMEM.md)） |

---

## 3. 下载模型建议

推荐使用支持断点续传的方式下载 `.rad` 文件，并在完成后校验字节数和 SHA-256：

```bash
curl -fSL -C - --retry 10 --retry-delay 5 \
  -o /path/to/models/qwen4-35b-a3b-iq3r-v4-df2.rad.part \
  "https://huggingface.co/davetha/Qwen4-35B-A3B-Radiance-IQ3R-V4-DFlash2/resolve/main/qwen4-35b-a3b-iq3r-v4-df2.rad"

sha256sum /path/to/models/qwen4-35b-a3b-iq3r-v4-df2.rad.part
# 确认一致后重命名（避免 radctl 提前扫描到未下完的文件）
mv /path/to/models/qwen4-35b-a3b-iq3r-v4-df2.rad.part /path/to/models/qwen4-35b-a3b-iq3r-v4-df2.rad
```
