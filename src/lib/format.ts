import type { DiagFinding, ModelPreset } from "./ipc";

export function fmtBytes(bytes: number | null | undefined): string {
  if (!bytes || bytes <= 0) return "0 B";
  const gib = bytes / (1024 * 1024 * 1024);
  if (gib >= 1) return `${gib.toFixed(2)} GiB`;
  const mib = bytes / (1024 * 1024);
  if (mib >= 1) return `${mib.toFixed(1)} MiB`;
  const kib = bytes / 1024;
  return `${kib.toFixed(0)} KiB`;
}

export function fmtNum(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return "—";
  return Math.round(n).toLocaleString("en-US");
}

export function baseName(path: string): string {
  const parts = path.split(/[/\\]/);
  return parts[parts.length - 1] || path;
}

/** 展示用模型名：去除目录前缀与 .rad / .gguf 扩展名（含分片后缀），避免与槽位名混淆。 */
export function displayModelName(pathOrName: string | null | undefined): string {
  if (!pathOrName) return "";
  return baseName(pathOrName)
    .replace(/-\d{5}-of-\d{5}\.gguf$/i, "")
    .replace(/\.(rad|gguf)$/i, "");
}

export function fmtEta(secs: number | null | undefined): string {
  if (secs == null || !Number.isFinite(secs) || secs <= 0) return "—";
  if (secs < 60) return `${Math.round(secs)}s`;
  const m = Math.floor(secs / 60);
  const s = Math.round(secs % 60);
  if (m < 60) return `${m}m${s.toString().padStart(2, "0")}s`;
  const h = Math.floor(m / 60);
  return `${h}h${(m % 60).toString().padStart(2, "0")}m`;
}

export function engineLabel(mode: string | undefined): string {
  switch (mode) {
    case "kvmem":
      return "KVMem";
    case "llama":
      return "llama-server";
    default:
      return "标准 · Radiance";
  }
}

export function verdictBadgeCls(verdict: string): string {
  switch (verdict) {
    case "excellent":
    case "multi_gpu":
    case "apu_unified":
      return "bg-ok/15 text-ok";
    case "tiered":
    case "disk_tiered":
      return "bg-accent/15 text-accent";
    case "tight":
      return "bg-warn/15 text-warn";
    default:
      return "bg-err/15 text-err";
  }
}

/**
 * 判断模型是否受当前 KVMem 后端支持。
 * 优先依据后端从 `<radiance_home>/architectures/*.so` 动态读取的 supportedArchs，
 * 缺失时仅作保守兜底。
 */
export function isKvmemModelSupported(
  architecture: string | null | undefined,
  nameOrPath?: string | null,
  supportedArchs?: string[] | null,
): boolean {
  const lowerPath = (nameOrPath ?? "").toLowerCase();
  if (lowerPath.endsWith(".gguf")) return false;
  const arch = (architecture ?? "").trim().toLowerCase();
  if (arch && supportedArchs && supportedArchs.length > 0) {
    return supportedArchs.some((p) => {
      const low = p.toLowerCase();
      return arch === low || arch.startsWith(low);
    });
  }
  if (arch) {
    return arch.startsWith("qwen35") || arch.startsWith("qwen3_5") || arch.startsWith("qwen3.5");
  }
  if (supportedArchs && supportedArchs.length > 0) {
    return supportedArchs.some((p) => lowerPath.includes(p.toLowerCase()));
  }
  return false;
}

/** 按模型训练上下文动态生成常用快捷档位（不超出模型上限）。 */
export function buildCtxQuickValues(
  nCtxTrain?: number | null,
  maxCap?: number,
): Array<{ label: string; value: number }> {
  const candidates: Array<{ label: string; value: number }> = [
    { label: "32K", value: 32768 },
    { label: "64K", value: 65536 },
    { label: "128K", value: 131072 },
    { label: "256K", value: 262144 },
  ];
  const limit =
    maxCap && maxCap > 0
      ? nCtxTrain && nCtxTrain > 0
        ? Math.min(nCtxTrain, maxCap)
        : maxCap
      : nCtxTrain && nCtxTrain > 0
        ? nCtxTrain
        : 262144;
  const filtered = candidates.filter((c) => c.value <= limit);
  return filtered.length > 0 ? filtered.slice(-3) : [candidates[0]];
}

export function parseCardList(raw: string | undefined): number[] {
  if (!raw) return [];
  const cleaned = raw.replace(/[\[\]\s]/g, "");
  if (!cleaned || cleaned.toLowerCase() === "all") return [];
  return cleaned
    .split(",")
    .map((s) => Number(s))
    .filter((n) => Number.isInteger(n) && n >= 0);
}

export function formatCardList(nums: number[]): string {
  const uniq = Array.from(new Set(nums)).sort((a, b) => a - b);
  return uniq.length === 0 ? "" : `[${uniq.join(", ")}]`;
}

export function applyPresetToModelFields(
  fields: Record<string, string>,
  preset?: ModelPreset,
): Record<string, string> {
  if (!preset) return { ...fields };
  const next = { ...fields };
  const setOpt = (k: string, v: string | number | null | undefined) => {
    if (v !== null && v !== undefined && String(v).trim() !== "") {
      next[k] = String(v);
    }
  };
  setOpt("kv-cache-dtype", preset.kv_cache_dtype);
  setOpt("state-cache-dtype", preset.state_cache_dtype);
  setOpt("max-model-len", preset.max_model_len);
  setOpt("max-num-batched-tokens", preset.max_num_batched_tokens);
  setOpt("max-num-seqs", preset.max_num_seqs);
  setOpt("embedding-placement", preset.embedding_placement);
  setOpt("vision-tower-placement", preset.vision_tower_placement);
  setOpt("ngram-placement", preset.ngram_placement);
  setOpt("placement", preset.placement);
  setOpt("host-pool-mib", preset.host_pool_mib);
  setOpt("prefix-cache-mib", preset.prefix_cache_mib);
  setOpt("draft-coupling", preset.draft_coupling);
  setOpt("draft-verify", preset.draft_verify);
  setOpt("tp", preset.tp);
  if (preset.cards && preset.cards.length > 0) {
    next["cards"] = formatCardList(preset.cards);
  }
  // 切换回非分层模型（preset 未指定 ngram/placement/host-pool）时，避免残留上一模型的分层键
  if (preset.ngram_placement === null) delete next["ngram-placement"];
  if (preset.placement === null) delete next["placement"];
  if (preset.host_pool_mib === null) delete next["host-pool-mib"];
  return next;
}

export function emptyPreset(): ModelPreset {
  return {
    kv_cache_dtype: null,
    state_cache_dtype: null,
    max_model_len: null,
    max_num_batched_tokens: null,
    max_num_seqs: null,
    embedding_placement: null,
    vision_tower_placement: null,
    prefix_cache_mib: null,
    draft_coupling: null,
    draft_verify: null,
    tp: null,
    cards: null,
    placement: null,
    ngram_placement: null,
    host_pool_mib: null,
    host_headroom_mib: null,
    gpu_headroom_mib: null,
    preferred_engine: null,
    n_gpu_layers: null,
  };
}

const FINDING_ZH: Array<[RegExp, string]> = [
  [/kv.*exhaust/i, "KV 缓存空间偏紧，长上下文可能提前触顶"],
  [/prefill.*batch|batched.*tokens/i, "Prefill 分块偏大或偏小，影响首字延迟与激活显存"],
  [/headroom/i, "VRAM 预留余量配置建议检查"],
  [/prefix.?cache/i, "前缀缓存命中或容量提示"],
  [/tune|tuning|table|kernel/i, "核函数调优表（rad-tune）状态提示"],
  [/vision/i, "视觉编码器放置位置提示"],
  [/embedding/i, "词表嵌入层放置位置提示"],
  [/draft|speculative/i, "推测解码 / 草稿模型参数提示"],
  [/memlock|pinned/i, "锁定内存页（memlock）限制提示"],
  [/swap/i, "主机 Swap / 内存压力提示"],
  [/rebar|bar/i, "PCIe Resizable BAR 状态提示"],
  [/link-capped/i, "PCIe 链路速率受主板通道限制"],
  [/swap-in-use/i, "Swap 已被使用，缺页可能引起推理卡顿"],
  [/prefix-cache-off/i, "前缀缓存已关闭（KVMem 模式下为正常默认）"],
];

export function translateFinding(f: DiagFinding): {
  severity: string;
  topic: string;
  title: string;
  detail: string;
  suggestion: string | null;
} {
  const severity = String(f.severity ?? f.level ?? "info").toLowerCase();
  const topic = String(f.id ?? f.topic ?? f.code ?? "诊断");
  const rawTitle = String(f.what ?? f.title ?? f.summary ?? f.message ?? topic);
  const rawMsg = String(f.message ?? f.detail ?? f.why ?? "");
  const suggestion = f.suggestion
    ? String(f.suggestion)
    : f.fix
      ? String(f.fix)
      : null;

  const combined = `${topic} ${rawTitle} ${rawMsg}`;
  const matched = FINDING_ZH.find(([re]) => re.test(combined));
  const title = matched ? matched[1] : rawTitle;
  const detail =
    rawTitle !== title
      ? rawMsg
        ? `${rawTitle} — ${rawMsg}`
        : rawTitle
      : rawMsg && rawMsg !== rawTitle
        ? rawMsg
        : rawTitle;
  return { severity, topic, title, detail, suggestion };
}
