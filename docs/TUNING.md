# 性能调优与实测记录（CachyOS + RX 9070 XT）

## 1. 为每个新模型补跑专属 `rad-tune`

`rad-tune` 会根据当前模型算子形状对本机 GPU 跑一次计时选优（约 30–90 秒，只需跑一次，结果保存在 `~/.local/share/radiance-home/tune/`）：

```bash
# 运行前请先停止正在运行的 radiance 服务（或在 radctl「调优诊断」页一键执行）
rad-tune \
  --home ~/.local/share/radiance-home \
  -m /path/to/qwen4-35b-a3b-iq3r-v4-df2.rad \
  --max-tok 256 \
  --max-seqs 1 \
  --max-ctx 131072 \
  --kv-cache-dtype i8 \
  --num-speculative-tokens auto
```

实测为 Qwen4-35B-A3B 补跑后新增 20 组形状（合计 37 条缓存），104K Prefill 从 `5,710 t/s` 升至 **`5,985 t/s`**。

---

## 2. Qwen4 关键参数 A/B 实测（`depth0` 与 `hybrid-match`）

同题测试（`temperature=0.0`, `reasoning_effort=low`）：

| 测试题 | A 基线 (`depth0=off, match=8`) | B (`depth0=on, match=6`) | 结论 |
| --- | ---: | ---: | --- |
| 代码改写（TS → Zod） | `321.2 t/s` (`55.0%`) | **`345.8 t/s`** (`58.8%`) | **`match=6` 提升 `+7.7%`** |
| 逻辑推理（五盒排序） | **`324.6 t/s`** (`45.4%`) | `301.4 t/s` (`39.0%`) | `depth0=on` 易误降档 `-7.1%` |
| Rust 新代码 | `321.1 t/s` (`44.5%`) | `319.5 t/s` (`43.1%`) | 持平 |
| **均值** | `322.3 t/s` | `322.3 t/s` | **取优：`draft-hybrid-match: 6` + `draft-depth0: off`** |

---

## 3. 进一步压榨性能的可选选项

- **放弃视觉省 `852 MiB` 内存**：删除 `vision-tower-placement: ram`，加上 `mm-max-patches: 0`。
- **释放内存 / 回刷 Swap**：在 `radctl`「调优诊断」页可查看 Top 12 内存进程与 KFD 显存进程，支持安全结束本用户进程、通过 `pkexec` 清理页面缓存及安全回刷 Swap。
- **系统级可选项（需自行 `sudo` 评估）**：
  - 放开 `memlock`：新建 `/etc/security/limits.d/99-radiance.conf` 写入 `<你的用户名> - memlock unlimited`，重新登录生效。
  - 内核参数 `amd_iommu=pt`：关闭 GPU DMA 页表翻译，可进一步提升冷专家搬运与 Prefill（官方数据约 10%–21%），但会降低 DMA 硬件隔离。
