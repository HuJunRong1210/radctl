import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Copy,
  Cpu,
  ExternalLink,
  Gauge,
  LayoutDashboard,
  Play,
  RefreshCw,
  Square,
  Terminal,
  Trash2,
  Wrench,
  XCircle,
} from "lucide-react";
import {
  benchRun,
  configLoad,
  dashboardClose,
  dashboardOpen,
  dashboardOpened,
  envCheck,
  gpuPlanModel,
  memoryDropCaches,
  memoryFlushSwap,
  memoryInspect,
  modelPickFile,
  modelsScan,
  onTuneDone,
  onTuneLog,
  processStopGraceful,
  runtimeDiagnostics,
  settingsLoad,
  serverStop,
  tuneRun,
  tuneStatus,
  type BenchResult,
  type EnvCheckItem,
  type MemoryReport,
  type RadModelInfo,
  type RuntimeDiagnostics,
  type TuneLogLine,
  type TuneStatus,
} from "../lib/ipc";
import { extractForm } from "../lib/radyaml";
import {
  buildCtxQuickValues,
  displayModelName,
  fmtBytes,
  fmtNum,
  translateFinding,
} from "../lib/format";
import { NumberInput, Select } from "../components/ui";
import { useToast } from "../components/Toast";

const BENCH_STORAGE_KEY = "radctl_bench_history_v1";

const PROMPT_PRESETS: Array<{ label: string; prompt: string; maxTokens: number }> = [
  {
    label: "短问答测速",
    prompt: "用 3 条简洁要点解释什么是 KV Cache 量化，不要废话。",
    maxTokens: 256,
  },
  {
    label: "代码生成",
    prompt: "用 Rust 写一个线程安全的简易 LRU 缓存，包含 get 和 put，附简短注释。",
    maxTokens: 512,
  },
  {
    label: "逻辑推理",
    prompt: "一个房间有三盏灯，门外有三个开关，只能进门一次，如何判断对应关系？简洁回答。",
    maxTokens: 384,
  },
];

function loadBenchHistory(): BenchResult[] {
  try {
    const raw = localStorage.getItem(BENCH_STORAGE_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

export default function TunePage({ online }: { online: boolean }) {
  const gToast = useToast();
  const [checks, setChecks] = useState<EnvCheckItem[]>([]);
  const [localModels, setLocalModels] = useState<RadModelInfo[]>([]);
  const [diag, setDiag] = useState<RuntimeDiagnostics | null>(null);
  const [mem, setMem] = useState<MemoryReport | null>(null);
  const [memBusy, setMemBusy] = useState(false);
  const [memMsg, setMemMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [showRawVram, setShowRawVram] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // rad-tune
  const [tStatus, setTStatus] = useState<TuneStatus | null>(null);
  const [tuneModel, setTuneModel] = useState("");
  const [tuneCtx, setTuneCtx] = useState(0);
  const [tuneMaxTok, setTuneMaxTok] = useState(512);
  const [tuneKv, setTuneKv] = useState<"i8" | "bf16">("i8");
  const [tuning, setTuning] = useState(false);
  const [tuneLogs, setTuneLogs] = useState<TuneLogLine[]>([]);
  const [tuneMsg, setTuneMsg] = useState<{ ok: boolean; text: string } | null>(
    null,
  );
  const logBoxRef = useRef<HTMLDivElement>(null);

  // bench
  const [modelId, setModelId] = useState("");
  const [benchPrompt, setBenchPrompt] = useState(PROMPT_PRESETS[0].prompt);
  const [benchMaxTok, setBenchMaxTok] = useState(PROMPT_PRESETS[0].maxTokens);
  const [benchTemp, setBenchTemp] = useState(0.2);
  const [benching, setBenching] = useState(false);
  const [benchErr, setBenchErr] = useState<string | null>(null);
  const [history, setHistory] = useState<BenchResult[]>(loadBenchHistory);

  // Official Dashboard
  const [dashOpened, setDashOpened] = useState(false);
  const [dashErr, setDashErr] = useState<string | null>(null);

  const refreshAll = async () => {
    const [c, ts, d, opened, m, scanned] = await Promise.all([
      envCheck().catch(() => []),
      tuneStatus().catch(() => null),
      runtimeDiagnostics().catch(() => null),
      dashboardOpened().catch(() => false),
      memoryInspect().catch(() => null),
      modelsScan().catch(() => [] as RadModelInfo[]),
    ]);
    setChecks(c);
    setTStatus(ts);
    setDiag(d);
    setDashOpened(opened);
    setMem(m);
    setLocalModels(scanned);
  };

  const runMemAction = async (fn: () => Promise<string>) => {
    setMemBusy(true);
    setMemMsg(null);
    try {
      const text = await fn();
      setMemMsg({ ok: true, text });
      gToast.ok(text);
      setMem(await memoryInspect().catch(() => null));
    } catch (e) {
      setMemMsg({ ok: false, text: String(e) });
      gToast.error(String(e));
    } finally {
      setMemBusy(false);
    }
  };

  const [refreshSec, setRefreshSec] = useState(1);

  useEffect(() => {
    settingsLoad()
      .then((s) => setRefreshSec(s.refresh_interval_s ?? 1))
      .catch(() => {});
  }, []);

  useEffect(() => {
    refreshAll();
    const timer = setInterval(refreshAll, refreshSec * 1000);
    return () => clearInterval(timer);
  }, [refreshSec]);

  useEffect(() => {
    configLoad()
      .then((cfg) => {
        const ex = extractForm(cfg.yaml);
        const first = ex.form?.models[0];
        if (first) {
          setModelId(first.name);
          if (first.fields["model"]) setTuneModel(first.fields["model"]);
          if (first.fields["max-model-len"]) {
            const n = Number(first.fields["max-model-len"]);
            if (Number.isFinite(n) && n > 0) setTuneCtx(n);
          }
          if (first.fields["max-num-batched-tokens"]) {
            const n = Number(first.fields["max-num-batched-tokens"]);
            if (Number.isFinite(n) && n > 0) setTuneMaxTok(n);
          }
          if (first.fields["kv-cache-dtype"] === "bf16") setTuneKv("bf16");
        }
      })
      .catch(() => {});
  }, [online]);

  useEffect(() => {
    const u1 = onTuneLog((l) =>
      setTuneLogs((prev) => [...prev.slice(-800), l]),
    );
    const u2 = onTuneDone((p) => {
      setTuning(false);
      setTStatus(p.status);
      setTuneMsg({
        ok: p.ok,
        text: p.ok
          ? `rad-tune 完成，当前共有 ${p.status.total_rows} 组核函数缓存`
          : `rad-tune 退出 (exit ${p.exit_code})`,
      });
      envCheck().then(setChecks).catch(() => {});
    });
    return () => {
      u1.then((f) => f()).catch(() => {});
      u2.then((f) => f()).catch(() => {});
    };
  }, []);

  useEffect(() => {
    const el = logBoxRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [tuneLogs]);

  const copyText = (key: string, text: string) => {
    navigator.clipboard.writeText(text).catch(() => {});
    setCopiedKey(key);
    setTimeout(() => setCopiedKey(null), 1500);
  };

  const startTune = async () => {
    if (!tuneModel.trim()) {
      setTuneMsg({ ok: false, text: "请先选择 .rad 模型路径" });
      return;
    }
    setTuning(true);
    setTuneLogs([]);
    setTuneMsg(null);
    try {
      const st = await tuneRun({
        modelPath: tuneModel.trim(),
        maxCtx: tuneCtx,
        maxTok: tuneMaxTok,
        kvDtype: tuneKv,
      });
      setTStatus(st);
    } catch (e) {
      setTuning(false);
      setTuneMsg({ ok: false, text: String(e) });
    }
  };

  const runBench = async () => {
    setBenching(true);
    setBenchErr(null);
    try {
      const res = await benchRun({
        modelId,
        prompt: benchPrompt,
        maxTokens: benchMaxTok,
        temperature: benchTemp,
      });
      const next = [res, ...history].slice(0, 20);
      setHistory(next);
      try {
        localStorage.setItem(BENCH_STORAGE_KEY, JSON.stringify(next));
      } catch {
        // ignore quota
      }
    } catch (e) {
      setBenchErr(String(e));
    } finally {
      setBenching(false);
    }
  };

  const clearHistory = () => {
    setHistory([]);
    localStorage.removeItem(BENCH_STORAGE_KEY);
  };

  const openDash = async () => {
    setDashErr(null);
    try {
      await dashboardOpen();
      setDashOpened(true);
    } catch (e) {
      setDashErr(String(e));
    }
  };

  const closeDash = async () => {
    try {
      await dashboardClose();
      setDashOpened(false);
    } catch (e) {
      setDashErr(String(e));
    }
  };

  const copyDiagSummary = () => {
    const lines = [
      "### radctl 诊断摘要",
      `- 在线状态: ${online ? "在线" : "离线"}`,
      `- 调优缓存: ${tStatus?.total_rows ?? 0} 条 (${tStatus?.files.length ?? 0} 文件)`,
    ];
    if (mem) {
      lines.push(
        `- 内存: 总计 ${fmtBytes(mem.mem_total)} / 可用 ${fmtBytes(mem.mem_available)} / Swap 已用 ${fmtBytes(mem.swap_used)} / KFD 进程 ${mem.kfd_pids.length}`,
      );
      for (const g of mem.gpus) {
        lines.push(
          `- GPU${g.index}: ${g.name} · VRAM ${fmtBytes(g.vram_used)} / ${fmtBytes(g.vram_total)}${g.rebar_on ? " · ReBAR" : ""}`,
        );
      }
    }
    if (checks.length > 0) {
      lines.push("", "#### 环境检查");
      for (const c of checks) {
        lines.push(`- ${c.ok ? "[OK]" : "[WARN]"} ${c.label}: ${c.value}`);
      }
    }
    if (diag?.vram) {
      lines.push(
        "",
        "#### /diagnostics 显存预算",
        `- 可用 KV Tokens: ${diag.vram.kv_tokens != null ? fmtNum(diag.vram.kv_tokens) : "—"}`,
        `- 原始说明: ${diag.vram.raw_text}`,
      );
    }
    if (Array.isArray(diag?.findings) && diag.findings.length > 0) {
      lines.push("", "#### Findings");
      for (const f of diag.findings) {
        const t = translateFinding(f);
        lines.push(`- [${t.severity}] ${t.topic}: ${t.title}`);
      }
    }
    navigator.clipboard
      ?.writeText(lines.join("\n"))
      .then(() => gToast.ok("已复制诊断摘要（Markdown）"))
      .catch((e) => gToast.error(`复制失败: ${e}`));
  };

  const vram = diag?.vram ?? null;
  const vramTotal =
    vram?.total_bytes && vram.total_bytes > 0
      ? vram.total_bytes
      : vram?.segments.reduce((s, x) => s + x.bytes, 0) ?? 0;

  return (
    <div className="flex h-full flex-col gap-3 overflow-auto p-4">
      {/* 顶部栏 + 官方 Dashboard 控制 */}
      <div className="flex shrink-0 flex-wrap items-center gap-2 rounded-lg border border-ink-800 bg-ink-900 px-3 py-2.5">
        <Wrench size={15} className="text-accent" />
        <span className="text-xs font-semibold text-slate-200">
          调优与诊断
        </span>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <button
            onClick={openDash}
            disabled={!online}
            title={!online ? "radiance 不在线，先启动服务" : ""}
            className="flex items-center gap-1 rounded bg-accent/15 px-2.5 py-1 text-xs font-medium text-accent hover:bg-accent/25 disabled:opacity-40"
          >
            <ExternalLink size={12} /> 官方 Dashboard
          </button>
          {dashOpened && (
            <button
              onClick={closeDash}
              className="flex items-center gap-1 rounded bg-ink-800 px-2 py-1 text-xs text-slate-300 hover:bg-ink-700"
            >
              <XCircle size={12} /> 关闭窗口
            </button>
          )}
          <button
            onClick={copyDiagSummary}
            className="flex items-center gap-1 rounded bg-ink-800 px-2.5 py-1 text-xs text-slate-300 hover:bg-ink-700"
            title="复制包含硬件、环境检查与 /diagnostics 的 Markdown 摘要"
          >
            <Copy size={12} /> 复制诊断摘要
          </button>
          <button
            onClick={refreshAll}
            className="flex items-center gap-1 rounded bg-ink-800 px-2.5 py-1 text-xs text-slate-300 hover:bg-ink-700"
          >
            <RefreshCw size={12} /> 刷新
          </button>
        </div>
      </div>

      {dashErr && (
        <div className="rounded bg-err/10 px-3 py-2 text-xs text-err">
          {dashErr}
        </div>
      )}

      {/* 锚点导航：长页一键跳转各分区 */}
      <div className="flex shrink-0 flex-wrap gap-1 rounded-lg border border-ink-800 bg-ink-900 p-2">
        {[
          ["tune-mem", "内存与显存"],
          ["tune-env", "环境自检"],
          ["tune-vram", "显存预算"],
          ["tune-radtune", "核函数调优"],
          ["tune-bench", "测速 A/B"],
        ].map(([id, label]) => (
          <button
            key={id}
            type="button"
            onClick={() => document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" })}
            className="rounded bg-ink-800 px-2.5 py-1 text-[11px] text-slate-300 hover:bg-ink-700"
          >
            {label}
          </button>
        ))}
      </div>

      {/* 运行时内存与显存检测 / 清理 */}
      {mem && (
        <section id="tune-mem" className="anim-card-in rounded-lg border border-ink-800 bg-ink-900 p-3">
          <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs font-semibold text-slate-300">
              <Cpu size={14} className="text-accent" /> 运行时内存与显存检测 / 清理
              <span className="rounded bg-ink-800 px-1.5 py-0.5 font-mono text-[10px] text-slate-400">
                KFD 计算进程 {mem.kfd_pids.length}
              </span>
            </div>
            <div className="flex flex-wrap gap-1.5">
              <button
                onClick={() => {
                  if (!window.confirm("将停止推理引擎并释放显存，当前会话会被中断。确认执行？")) return;
                  runMemAction(async () => {
                    await serverStop();
                    return "已停止推理引擎并释放显存";
                  });
                }}
                disabled={memBusy || (!online && mem.kfd_pids.length === 0)}
                className="flex items-center gap-1 rounded bg-err/15 px-2 py-1 text-[11px] font-medium text-err hover:bg-err/25 disabled:opacity-40"
              >
                <Square size={11} /> 释放引擎显存
              </button>
              <button
                onClick={() => {
                  if (!window.confirm("将通过 pkexec 授权执行 sync && drop_caches（释放全部页面缓存）。确认执行？")) return;
                  runMemAction(memoryDropCaches);
                }}
                disabled={memBusy}
                title="通过系统 pkexec 授权执行 sync && echo 3 > /proc/sys/vm/drop_caches"
                className="flex items-center gap-1 rounded bg-accent/15 px-2 py-1 text-[11px] font-medium text-accent hover:bg-accent/25 disabled:opacity-40"
              >
                <Trash2 size={11} /> 清理系统缓存
              </button>
              <button
                onClick={() => {
                  if (!window.confirm("将把 Swap 中的已换出页回刷到内存，可能短暂占用 CPU。确认执行？")) return;
                  runMemAction(memoryFlushSwap);
                }}
                disabled={
                  memBusy ||
                  mem.swap_used === 0 ||
                  mem.mem_available <= mem.swap_used + 2 * 1024 * 1024 * 1024
                }
                title="仅当可用内存 > Swap 已用 + 2 GiB 时可安全回刷"
                className="flex items-center gap-1 rounded bg-warn/15 px-2 py-1 text-[11px] font-medium text-warn hover:bg-warn/25 disabled:opacity-40"
              >
                <RefreshCw size={11} /> 回刷 Swap
              </button>
              <button
                onClick={() =>
                  memoryInspect().then(setMem).catch(() => {})
                }
                disabled={memBusy}
                className="flex items-center gap-1 rounded bg-ink-800 px-2 py-1 text-[11px] text-slate-300 hover:bg-ink-700"
              >
                <RefreshCw size={11} /> 重新检测
              </button>
            </div>
          </div>

          <div className="mb-2.5 grid grid-cols-1 gap-2 sm:grid-cols-3">
            <div className="rounded bg-surface-panel p-2.5">
              <div className="flex justify-between text-[11px] text-slate-400">
                <span>系统内存 (RAM)</span>
                <span className="font-mono text-slate-200">
                  可用 {fmtBytes(mem.mem_available)} / {fmtBytes(mem.mem_total)}
                </span>
              </div>
              <div className="mt-1.5 flex h-2.5 overflow-hidden rounded bg-ink-800">
                <div
                  style={{
                    width: `${mem.mem_total ? (mem.mem_used / mem.mem_total) * 100 : 0}%`,
                    backgroundColor: "#4f8cff",
                  }}
                  title={`进程已用: ${fmtBytes(mem.mem_used)}`}
                />
                <div
                  style={{
                    width: `${mem.mem_total ? ((mem.cached + mem.buffers) / mem.mem_total) * 100 : 0}%`,
                    backgroundColor: "#f59e0b",
                  }}
                  title={`页面缓存（可回收）: ${fmtBytes(mem.cached + mem.buffers)}`}
                />
              </div>
              <div className="mt-1 flex justify-between font-mono text-[10px] text-slate-500">
                <span>已用 {fmtBytes(mem.mem_used)}</span>
                <span>可回收缓存 {fmtBytes(mem.cached + mem.buffers)}</span>
              </div>
            </div>

            <div className="rounded bg-surface-panel p-2.5">
              <div className="flex justify-between text-[11px] text-slate-400">
                <span>交换分区 (Swap)</span>
                <span className="font-mono text-slate-200">
                  {fmtBytes(mem.swap_used)} / {fmtBytes(mem.swap_total)}
                </span>
              </div>
              <div className="mt-1.5 flex h-2.5 overflow-hidden rounded bg-ink-800">
                <div
                  style={{
                    width: `${mem.swap_total ? (mem.swap_used / mem.swap_total) * 100 : 0}%`,
                    backgroundColor: mem.swap_used > 1024 * 1024 * 1024 ? "#f59e0b" : "#34d399",
                  }}
                />
              </div>
              <div className="mt-1 font-mono text-[10px] text-slate-500">
                {mem.swap_used > 0
                  ? "标准模式建议保持较低 Swap 占用"
                  : "当前 Swap 为空"}
              </div>
            </div>

            <div className="rounded bg-surface-panel p-2.5">
              <div className="flex justify-between text-[11px] text-slate-400">
                <span>AMD GPU 显存 ({mem.gpus.length})</span>
                <span className="font-mono text-slate-200">
                  {mem.gpus.length > 0
                    ? `${fmtBytes(mem.gpus.reduce((s, g) => s + g.vram_used, 0))} / ${fmtBytes(mem.gpus.reduce((s, g) => s + g.vram_total, 0))}`
                    : "—"}
                </span>
              </div>
              {mem.gpus.length > 0 && (
                <div className="mt-1.5 space-y-1.5">
                  {mem.gpus.map((g) => (
                    <div key={g.index}>
                      <div className="flex h-2 overflow-hidden rounded bg-ink-800">
                        <div
                          style={{
                            width: `${g.vram_total ? Math.min(100, (g.vram_used / g.vram_total) * 100) : 0}%`,
                            backgroundColor: g.radiance_native ? "#34d399" : "#4f8cff",
                          }}
                        />
                      </div>
                      <div className="mt-0.5 flex justify-between font-mono text-[10px] text-slate-500">
                        <span className="truncate">
                          GPU{g.index} {g.gfx ?? "?"} ({g.arch_family}){g.is_apu ? " APU" : ""}
                        </span>
                        <span className="shrink-0">
                          {g.is_apu
                            ? `GTT ${fmtBytes(g.gtt_total)}`
                            : `空 ${fmtBytes(Math.max(0, g.vram_total - g.vram_used))}`}
                          {g.temp_c != null ? ` · ${g.temp_c.toFixed(0)}°C` : ""}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>

          {memMsg && (
            <div
              className={`mb-2 rounded px-2.5 py-1.5 text-xs ${
                memMsg.ok ? "bg-ok/10 text-ok" : "bg-err/10 text-err"
              }`}
            >
              {memMsg.text}
            </div>
          )}

          {mem.top_procs.length > 0 && (
            <div className="overflow-auto rounded border border-ink-800">
              <table className="w-full text-left font-mono text-[11px]">
                <thead className="bg-ink-800/70 text-slate-400">
                  <tr>
                    <th className="px-2 py-1">PID</th>
                    <th className="px-2 py-1">进程</th>
                    <th className="px-2 py-1">内存 (RSS)</th>
                    <th className="px-2 py-1">标签</th>
                    <th className="px-2 py-1 text-right">操作</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-ink-800 bg-surface-panel text-slate-300">
                  {mem.top_procs.map((p) => (
                    <tr key={p.pid}>
                      <td className="px-2 py-1 text-slate-500">{p.pid}</td>
                      <td className="max-w-[240px] truncate px-2 py-1" title={p.cmdline || p.name}>
                        {p.name}
                      </td>
                      <td className="px-2 py-1">{fmtBytes(p.rss_bytes)}</td>
                      <td className="px-2 py-1">
                        <div className="flex flex-wrap gap-1 font-sans text-[10px]">
                          {p.holds_kfd && (
                            <span className="rounded bg-warn/20 px-1.5 py-0.5 text-warn">
                              占用显存
                            </span>
                          )}
                          {p.is_engine && (
                            <span className="rounded bg-accent/20 px-1.5 py-0.5 text-accent">
                              推理引擎
                            </span>
                          )}
                          {p.protected && (
                            <span className="rounded bg-ink-800 px-1.5 py-0.5 text-slate-500">
                              受保护
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="px-2 py-1 text-right">
                        <button
                          disabled={memBusy || p.protected}
                          onClick={() => {
                            if (!window.confirm(`将优雅结束进程 ${p.pid}（${p.name}），其占用的显存/内存将被释放。确认执行？`)) return;
                            runMemAction(() => processStopGraceful(p.pid));
                          }}
                          className="rounded bg-err/15 px-2 py-0.5 font-sans text-[10px] text-err hover:bg-err/25 disabled:cursor-not-allowed disabled:opacity-30"
                        >
                          结束
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {/* 环境自检 */}
      <section id="tune-env" className="anim-card-in rounded-lg border border-ink-800 bg-ink-900 p-3">
        <div className="mb-2 flex items-center gap-2 text-xs font-semibold text-slate-300">
          <CheckCircle2 size={14} className="text-ok" /> 环境自检
        </div>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
          {checks.map((c) => (
            <div
              key={c.key}
              className={`rounded border p-2.5 text-xs ${
                c.ok
                  ? "border-ink-800 bg-surface-panel"
                  : "border-warn/40 bg-warn/5"
              }`}
            >
              <div className="flex items-center justify-between gap-1">
                <span className="font-medium text-slate-300">{c.label}</span>
                {c.ok ? (
                  <CheckCircle2 size={12} className="shrink-0 text-ok" />
                ) : (
                  <AlertTriangle size={12} className="shrink-0 text-warn" />
                )}
              </div>
              <div className="mt-1 truncate font-mono text-[11px] text-slate-400" title={c.value}>
                {c.value}
              </div>
              {c.hint && (
                <div className="mt-1.5 flex items-start gap-1 text-[10px] text-warn/90">
                  <span className="min-w-0 flex-1 break-all font-mono">
                    {c.hint}
                  </span>
                  {c.hint.includes("sudo") && (
                    <button
                      onClick={() => copyText(c.key, c.hint!)}
                      className="shrink-0 rounded bg-ink-800 px-1.5 py-0.5 text-[10px] text-slate-300 hover:bg-ink-700"
                    >
                      {copiedKey === c.key ? "已复制" : <Copy size={10} />}
                    </button>
                  )}
                </div>
              )}
            </div>
          ))}
        </div>
      </section>

      {/* VRAM 预算拆解 + diagnostics findings */}
      <section id="tune-vram" className="anim-card-in rounded-lg border border-ink-800 bg-ink-900 p-3">
        <div className="mb-2 flex items-center justify-between">
          <div className="flex items-center gap-2 text-xs font-semibold text-slate-300">
            <LayoutDashboard size={14} className="text-accent" /> 显存预算与诊断
          </div>
          {vram?.raw_text && (
            <button
              onClick={() => setShowRawVram((v) => !v)}
              className="text-[11px] text-slate-500 hover:text-slate-300"
            >
              {showRawVram ? "隐藏原始输出" : "查看原始拆解"}
            </button>
          )}
        </div>
        {!online || !vram ? (
          <div className="rounded bg-surface-panel p-3 text-xs text-slate-500">
            服务不在线或暂未返回 /diagnostics 数据。启动服务后可查看实时显存拆解与真实 KV 容量上限。
          </div>
        ) : (
          <div className="space-y-3">
            <div className="flex flex-wrap items-end justify-between gap-3">
              <div>
                <div className="text-[10px] uppercase tracking-wider text-slate-500">
                  实际可用 KV Tokens
                </div>
                <div className="font-mono text-2xl font-bold text-ok">
                  {vram.kv_tokens != null ? fmtNum(vram.kv_tokens) : "—"}
                  <span className="ml-1.5 text-xs font-normal text-slate-400">
                    tokens
                  </span>
                </div>
                {diag?.kv_value && (
                  <div className="font-mono text-[11px] text-slate-400">
                    {diag.kv_value}
                  </div>
                )}
              </div>
              <div className="text-right font-mono text-xs text-slate-400">
                总显存 {fmtBytes(vramTotal)} · 权重 {fmtBytes(vram.weights_bytes)} · KV{" "}
                {fmtBytes(vram.kv_bytes)}
              </div>
            </div>

            {/* 分段条 */}
            <div className="flex h-3.5 overflow-hidden rounded bg-ink-800">
              {vram.segments.map((seg) => {
                const pct = vramTotal > 0 ? (seg.bytes / vramTotal) * 100 : 0;
                return (
                  <div
                    key={seg.label}
                    style={{ width: `${pct}%`, backgroundColor: seg.color }}
                    title={`${seg.label}: ${fmtBytes(seg.bytes)} (${pct.toFixed(1)}%)`}
                    className="h-full transition-[width] duration-300"
                  />
                );
              })}
            </div>
            <div className="flex flex-wrap gap-3 text-[11px]">
              {vram.segments.map((seg) => (
                <span key={seg.label} className="flex items-center gap-1.5 text-slate-300">
                  <span
                    className="inline-block h-2 w-2 rounded-sm"
                    style={{ backgroundColor: seg.color }}
                  />
                  {seg.label}
                  <span className="font-mono text-slate-500">
                    {fmtBytes(seg.bytes)}
                  </span>
                </span>
              ))}
            </div>

            {showRawVram && (
              <pre className="max-h-40 overflow-auto rounded bg-surface-panel p-2 font-mono text-[11px] text-slate-400">
                {vram.raw_text}
              </pre>
            )}
          </div>
        )}

        {/* Findings */}
        {diag?.findings && diag.findings.length > 0 && (
          <div className="mt-3 space-y-1.5 border-t border-ink-800 pt-3">
            <div className="text-[11px] font-medium text-slate-400">
              诊断建议（{diag.findings.length}）
            </div>
            {diag.findings.map((f, i) => {
              const t = translateFinding(f);
              const isWarn =
                t.severity.includes("warn") || t.severity.includes("err");
              return (
                <div
                  key={i}
                  className={`rounded px-2.5 py-2 text-xs ${
                    isWarn ? "bg-warn/10 text-warn" : "bg-ink-800/70 text-slate-300"
                  }`}
                >
                  <div className="font-medium">
                    [{t.topic}] {t.title}
                  </div>
                  <div className="mt-0.5 text-[11px] opacity-80">{t.detail}</div>
                  {t.suggestion && (
                    <div className="mt-0.5 font-mono text-[10px] opacity-75">
                      建议：{t.suggestion}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* 一键 rad-tune */}
      <section id="tune-radtune" className="anim-card-in rounded-lg border border-ink-800 bg-ink-900 p-3">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-xs font-semibold text-slate-300">
            <Terminal size={14} className="text-accent" /> 一键核函数调优（rad-tune）
          </div>
          <span className="font-mono text-[11px] text-slate-400">
            当前缓存：{tStatus?.total_rows ?? 0} 组 ·{" "}
            {tStatus?.files.length ?? 0} 个文件
          </span>
        </div>

        <div className="grid grid-cols-1 gap-2 sm:grid-cols-12">
          <div className="flex gap-1.5 sm:col-span-5">
            {localModels.length > 0 ? (
              <Select
                size="xs"
                value={tuneModel}
                placeholder="从模型库选择 .rad…"
                onChange={(v) => {
                  setTuneModel(v);
                  const m = localModels.find((x) => x.path === v);
                  if (!m) return;
                  gpuPlanModel({
                    file_size: m.file_size,
                    format_kind: m.format_kind,
                    architecture: m.architecture,
                    n_layers: m.n_layers,
                    n_ctx_train: m.n_ctx_train,
                    n_expert: m.n_expert,
                    has_vision: m.has_vision,
                    draft_arch: m.draft_arch,
                    preferred_engine: "standard",
                  })
                    .then((plan) => {
                      if (plan.recommended_ctx > 0) setTuneCtx(plan.recommended_ctx);
                      const bt = plan.standard_preset?.max_num_batched_tokens;
                      if (bt && bt > 0) setTuneMaxTok(bt);
                      setTuneKv(
                        plan.standard_preset?.kv_cache_dtype === "bf16" ? "bf16" : "i8",
                      );
                    })
                    .catch(() => {
                      if (m.n_ctx_train) setTuneCtx(m.n_ctx_train);
                    });
                }}
                options={[
                  ...(tuneModel && !localModels.some((m) => m.path === tuneModel)
                    ? [{ value: tuneModel, label: displayModelName(tuneModel) }]
                    : []),
                  ...localModels.map((m) => ({
                    value: m.path,
                    label: displayModelName(m.name),
                    sublabel: `${fmtBytes(m.file_size)}${m.architecture ? ` · ${m.architecture}` : ""}`,
                  })),
                ]}
                className="min-w-0 flex-1"
              />
            ) : (
              <input
                value={tuneModel}
                onChange={(e) => setTuneModel(e.target.value)}
                placeholder="/path/to/model.rad"
                className="min-w-0 flex-1 rounded border border-ink-700 bg-surface px-2 py-1 font-mono text-xs text-slate-200 outline-none focus:border-accent/50"
              />
            )}
            <button
              onClick={async () => {
                const p = await modelPickFile().catch(() => null);
                if (p) setTuneModel(p);
              }}
              className="shrink-0 rounded bg-ink-800 px-2 py-1 text-xs text-slate-300 hover:bg-ink-700"
            >
              浏览…
            </button>
          </div>
          <div className="sm:col-span-3">
            <NumberInput
              value={tuneCtx}
              step={8192}
              min={4096}
              title="max-ctx"
              placeholder="max-ctx"
              onChange={setTuneCtx}
              quickValues={buildCtxQuickValues(
                localModels.find((m) => m.path === tuneModel)?.n_ctx_train,
                131072,
              )}
            />
          </div>
          <div className="sm:col-span-2">
            <NumberInput
              value={tuneMaxTok}
              step={128}
              min={64}
              title="max-tok"
              placeholder="max-tok"
              onChange={setTuneMaxTok}
              quickValues={[
                { label: "256", value: 256 },
                { label: "512", value: 512 },
              ]}
            />
          </div>
          <Select
            size="xs"
            value={tuneKv}
            onChange={(v) => setTuneKv(v as "i8" | "bf16")}
            options={[
              { value: "i8", label: "i8" },
              { value: "bf16", label: "bf16" },
            ]}
            className="sm:col-span-1"
          />
          <button
            onClick={startTune}
            disabled={tuning}
            className="flex h-[26px] items-center justify-center gap-1 rounded bg-accent/20 px-2.5 text-xs font-medium text-accent hover:bg-accent/30 disabled:opacity-40 sm:col-span-1"
          >
            <Play size={12} /> {tuning ? "中…" : "调优"}
          </button>
        </div>
        <div className="mt-1.5 text-[10px] text-slate-500">
          运行前会自动停止 radiance 以释放显存；结果写入{" "}
          <code className="text-slate-400">{tStatus?.home_dir ?? "~/.local/share/radiance-home"}/tune/</code>
          （无需 sudo）。rad-tune 当前支持 i8 / bf16，i4r 会以 i8 测核。
        </div>

        {tuneMsg && (
          <div
            className={`mt-2 rounded px-2.5 py-1.5 text-xs ${
              tuneMsg.ok ? "bg-ok/10 text-ok" : "bg-err/10 text-err"
            }`}
          >
            {tuneMsg.text}
          </div>
        )}

        {tuneLogs.length > 0 && (
          <div
            ref={logBoxRef}
            className="mt-2 max-h-48 overflow-auto rounded bg-surface-panel p-2 font-mono text-[11px] leading-relaxed text-slate-300"
          >
            {tuneLogs.map((l, i) => (
              <div key={i}>{l.text}</div>
            ))}
          </div>
        )}
      </section>

      {/* 快速测速 & A/B 对比 */}
      <section id="tune-bench" className="anim-card-in rounded-lg border border-ink-800 bg-ink-900 p-3">
        <div className="mb-2 flex items-center justify-between">
          <div className="flex items-center gap-2 text-xs font-semibold text-slate-300">
            <Gauge size={14} className="text-ok" /> 快速测速 & A/B 对比历史
          </div>
          {history.length > 0 && (
            <button
              onClick={clearHistory}
              className="flex items-center gap-1 text-[11px] text-slate-500 hover:text-err"
            >
              <Trash2 size={11} /> 清空历史
            </button>
          )}
        </div>

        <div className="mb-2 flex flex-wrap gap-1.5">
          {PROMPT_PRESETS.map((p) => (
            <button
              key={p.label}
              onClick={() => {
                setBenchPrompt(p.prompt);
                setBenchMaxTok(p.maxTokens);
              }}
              className="rounded bg-ink-800 px-2 py-0.5 text-[11px] text-slate-300 hover:bg-ink-700"
            >
              {p.label}
            </button>
          ))}
        </div>

        <div className="grid grid-cols-1 gap-2 sm:grid-cols-12">
          <input
            value={benchPrompt}
            onChange={(e) => setBenchPrompt(e.target.value)}
            className="rounded border border-ink-700 bg-surface px-2 py-1 text-xs text-slate-200 outline-none sm:col-span-6"
          />
          <input
            value={modelId}
            onChange={(e) => setModelId(e.target.value)}
            title="模型 ID"
            className="rounded border border-ink-700 bg-surface px-2 py-1 font-mono text-xs text-slate-200 outline-none sm:col-span-2"
          />
          <input
            type="number"
            value={benchMaxTok}
            onChange={(e) => setBenchMaxTok(Number(e.target.value) || 256)}
            title="max_tokens"
            className="rounded border border-ink-700 bg-surface px-2 py-1 font-mono text-xs text-slate-200 outline-none sm:col-span-1"
          />
          <input
            type="number"
            step="0.1"
            value={benchTemp}
            onChange={(e) => setBenchTemp(Number(e.target.value) || 0)}
            title="temperature"
            className="rounded border border-ink-700 bg-surface px-2 py-1 font-mono text-xs text-slate-200 outline-none sm:col-span-1"
          />
          <button
            onClick={runBench}
            disabled={benching || !online}
            title={!online ? "服务不在线" : ""}
            className="flex items-center justify-center gap-1 rounded bg-ok/20 px-2.5 py-1 text-xs font-medium text-ok hover:bg-ok/30 disabled:opacity-40 sm:col-span-2"
          >
            <Play size={12} /> {benching ? "测速中…" : "运行测速"}
          </button>
        </div>

        {benchErr && (
          <div className="mt-2 rounded bg-err/10 px-2.5 py-1.5 text-xs text-err">
            {benchErr}
          </div>
        )}

        {history.length > 0 && (
          <div className="mt-3 overflow-auto rounded border border-ink-800">
            <table className="w-full text-left font-mono text-[11px]">
              <thead className="bg-ink-800/70 text-slate-400">
                <tr>
                  <th className="px-2 py-1.5">时间</th>
                  <th className="px-2 py-1.5">模型</th>
                  <th className="px-2 py-1.5">TTFT</th>
                  <th className="px-2 py-1.5">Prefill</th>
                  <th className="px-2 py-1.5">Decode</th>
                  <th className="px-2 py-1.5">输出</th>
                  <th className="px-2 py-1.5">草稿命中</th>
                  <th className="px-2 py-1.5">摘要</th>
                  <th className="px-2 py-1.5">配置快照</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-ink-800 bg-surface-panel text-slate-300">
                {history.map((h) => {
                  const accept =
                    h.draft_n > 0
                      ? `${h.draft_n_accepted}/${h.draft_n} (${Math.round(
                          (h.draft_n_accepted / h.draft_n) * 100,
                        )}%)`
                      : "—";
                  return (
                    <tr key={`${h.id}-${h.timestamp}`}>
                      <td className="whitespace-nowrap px-2 py-1.5 text-slate-500">
                        {new Date(h.timestamp).toLocaleTimeString("zh-CN", {
                          hour12: false,
                        })}
                      </td>
                      <td className="px-2 py-1.5 text-accent">{h.model}</td>
                      <td className="px-2 py-1.5">{h.ttft_ms.toFixed(0)} ms</td>
                      <td className="px-2 py-1.5">
                        {h.prefill_tps.toFixed(0)} t/s
                      </td>
                      <td className="px-2 py-1.5 font-semibold text-ok">
                        {h.decode_tps.toFixed(1)} t/s
                      </td>
                      <td className="px-2 py-1.5">{h.predicted_n}</td>
                      <td className="px-2 py-1.5">{accept}</td>
                      <td className="max-w-[200px] truncate px-2 py-1.5 font-sans text-slate-500" title={h.preview}>
                        {h.preview}
                      </td>
                      <td className="max-w-[220px] truncate px-2 py-1.5 font-sans text-slate-500" title={h.config_summary ?? "—"}>
                        {h.config_summary ?? "—"}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
