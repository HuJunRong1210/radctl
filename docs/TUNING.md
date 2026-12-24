# 性能调优与实测记录（CachyOS + RX 9070 XT）

本文档记录在 **Ryzen 7 9800X3D + RX 9070 XT（16 GiB VRAM）+ 15.25 GiB RAM + NVMe** 上做的算子校准、A/B 参数测试、内存压榨策略及系统级优化评估。

---

## 一、为每个新模型补跑专属 `rad-tune`

`rad-tune` 会按当前模型的算子几何形状（`head_dim` / `gqa` / `max_ctx` / `kv_dtype` 等）对本机 GPU 跑一次计时选优，约 30–90 秒，**每个模型只需跑一次**，结果写入 `~/.local/share/radiance-home/tune/<arch>-<gpu>.tune`（无需 `sudo`）。

```bash
# 运行前请先停止正在运行的 radiance / radiance-kvmem-server
# （也可在 radctl「调优诊断」页一键点击运行）
rad-tune \
  --home ~/.local/share/radiance-home \
  -m /path/to/qwen4-35b-a3b-iq3r-v4-df2.rad \
  --max-tok 256 \
  --max-seqs 1 \
  --max-ctx 131072 \
  --kv-cache-dtype i8 \
  --num-speculative-tokens auto
```

### 实测效果

- 参考主机最终 `.tune` 文件（格式 `radtune 2`）共 **37 条**记录（Qwen3.8：17 条 + Qwen4 补跑新增：20 条）。
- Qwen4-35B-A3B 补跑后，**104K Prefill 从 `5,710 t/s` 提升至 `5,985.2 t/s`（`+4.8%`）**。

---

## 二、Qwen4 关键草稿参数 A/B 实测

同题固定参数对比（`temperature=0.0`, `reasoning_effort=low`, `128K`, `i4r`, `draft-window=adaptive`）：

| 测试题 | A 基线 (`depth0=off, match=8`) | B (`depth0=on, match=6`) | 结论 |
| --- | ---: | ---: | --- |
| 代码改写（TS → Zod） | `321.2 t/s`（命中 `55.0%`） | **`345.8 t/s`**（命中 `58.8%`） | **`draft-hybrid-match: 6` 提升 `+7.7%`** |
| 逻辑推理（五盒排序） | **`324.6 t/s`**（命中 `45.4%`） | `301.4 t/s`（命中 `39.0%`） | `draft-depth0: on` 易误降档 **`-7.1%`** |
| Rust 新代码生成 | `321.1 t/s`（命中 `44.5%`） | `319.5 t/s`（命中 `43.1%`） | 持平 |
| **三题均值** | `322.3 t/s` | `322.3 t/s` | **最终取优：`draft-hybrid-match: 6` + `draft-depth0: off`** |

---

## 三、`15.25 GiB RAM` 主机的内存与显存平衡经验

### 3.1 Qwen4 `host-pool-mib` 与 `host-headroom-mib`

- `host-pool-mib`：实测 `128K` 下冷专家池实际使用 **`3.06 GiB`**。
  - 设 `5120` → 预留过大，桌面空闲内存只剩约 `2.0 GiB`，容易抖动。
  - 设 **`3584`（推荐）** → 空闲内存提升至约 **`4.4 GiB`**，跑完 `104K` 仍余 **`3.0 GiB`**。
- `host-headroom-mib`：
  - 默认 `4096` → 开启 `vision-tower-placement: ram` 时启动直接报 OOM。
  - 设 **`2048`（推荐）** → 稳定留出桌面缓冲且不误拦启动。
- **放弃视觉省 `~852 MiB` 内存**：若完全不需要识图，删除 `vision-tower-placement: ram` 并加上 `mm-max-patches: 0`。

### 3.2 `radctl` 运行时内存 / 显存检测与清理

无需重启电脑或手动敲命令，直接在 `radctl`「**调优诊断**」页可操作：
- 查看 RAM 分段条、Swap（`zram0`）、VRAM、`/sys/class/kfd/kfd/proc` 真实 KFD 计算进程与 Top 12 高占用进程。
- 一键优雅结束本用户非受保护高占用进程（或先停推理服务释放显存）。
- 通过 `pkexec` 提权执行 `drop_caches` 清理页面缓存及安全回刷 Swap。

---

## 四、系统级检查与可选调优项

### 4.1 检查当前状态（无侵入只读）

```bash
# 1. CPU 调频策略（推荐 performance）
cat /sys/devices/system/cpu/cpu0/cpufreq/energy_performance_preference

# 2. GPU PCIe 链路速率与宽度（核对桥端与显卡端）
cat /sys/bus/pci/devices/0000:00:01.1/current_link_speed /sys/bus/pci/devices/0000:00:01.1/current_link_width
cat /sys/bus/pci/devices/0000:03:00.0/current_link_speed /sys/bus/pci/devices/0000:03:00.0/current_link_width

# 3. memlock 与内核 amd_iommu 参数
ulimit -l
cat /proc/cmdline
```

> 参考主机实测：`EPP = performance`，上游桥 `00:01.1` 为 `16.0 GT/s PCIe x16`（PCIe 4.0 x16），GPU 端 `32.0 GT/s x16`，`ulimit -l = 8192`，未开启 `amd_iommu=pt`。**上述所有跑分均在此默认内核状态下取得**。

### 4.2 进一步压榨性能的可选项（需自行 `sudo` 评估）

1. **放开 `memlock`**（允许 pinned host memory 锁定更大比例，减少专家池换入抖动）：
   ```bash
   echo "$USER - memlock unlimited" | sudo tee /etc/security/limits.d/99-radiance.conf
   # 注销重新登录生效，ulimit -l 应显示 unlimited
   ```
2. **开启 `amd_iommu=pt`**（直通模式，跳过 GPU DMA 页表翻译）：
   - 在引导器内核参数中加入 `amd_iommu=pt`。
   - 官方参考数据在冷专家搬运 / Prefill 场景约可提升 `10%–21%`，但会降低硬件 DMA 隔离性，请按自身安全需求决定是否启用。
3. **BIOS 中确认开启 Above 4G Decoding + Resizable BAR（ReBAR）**：对大模型权重加载与显存访问至关重要。
4. **主板 PCIe 槽位**：若主板与 GPU 均支持 PCIe 5.0 x16 且当前桥端停在 `16.0 GT/s`（Gen4），可检查 BIOS PCIe 速率设置或 NVMe 分道配置；Gen4 x16 在本机实测已能达成 `5,985 t/s` Prefill 与 `351 t/s` Decode。
