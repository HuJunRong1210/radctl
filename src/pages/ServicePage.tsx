import { useEffect, useRef, useState } from "react";
import {
  Check,
  Copy,
  Cpu,
  ExternalLink,
  FolderOpen,
  HardDrive,
  Info,
  Play,
  RotateCw,
  Save,
  Sparkles,
  Square,
  Terminal,
  Trash2,
} from "lucide-react";
import {
  configLoad,
  configSave,
  dashboardOpen,
  engineStatuses,
  engineSwitchMode,
  gpuList,
  liveMetrics,
  logsClear,
  logsSnapshot,
  gpuPlanModel,
  llamaAutoDetect,
  modelPickFile,
  modelsScan,
  onLoadProgress,
  onLogLine,
  runtimeDiagnostics,
  serverRestart,
  serverStart,
  serverStop,
  settingsLoad,
  settingsSave,
  systemSnapshot,
  tuneStatus,
  type EngineMode,
  type EngineStatus,
  type FitPlan,
  type GpuInfo,
  type HealthPayload,
  type LiveMetrics,
  type LlamaSettings,
  type LoadProgress,
  type LogLine,
  type RadctlSettings,
  type RadModelInfo,
  type RuntimeDiagnostics,
  type ServerStatus,
  type SystemSnapshot,
  type TuneStatus,
} from "../lib/ipc";
import { applyForm, extractForm } from "../lib/radyaml";
import {
  applyPresetToModelFields,
  displayModelName,
  fmtBytes,
  fmtNum,
  normalizeEngineMode,
} from "../lib/format";
import { NumberInput, Select, Toggle } from "../components/ui";
import { useToast } from "../components/Toast";
import type { PageId } from "../App";

const MAX_LINES = 5000;

function fmtDuration(secs: number): string {
  const s = Math.max(0, Math.floor(secs));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${sec}s`;
  return `${sec}s`;
}

function fmtUptime(startedAt: number | null): string {
  if (!startedAt) return "—";
  const s = Math.max(0, Math.floor(Date.now() / 1000 - startedAt));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${sec}s`;
  return `${sec}s`;
}

const LEVEL_CLS: Record<string, string> = {
  error: "text-err",
  warn: "text-warn",
  ok: "text-ok",
  info: "text-slate-300",
};

export default function ServicePage({
  status,
  health,
  onNavigate,
}: {
  status: ServerStatus | null;
  health: HealthPayload | null;
  onNavigate?: (p: PageId) => void;
}) {
  const gToast = useToast();
  const [lines, setLines] = useState<LogLine[]>([]);
  const [progress, setProgress] = useState<LoadProgress | null>(null);
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [gpus, setGpus] = useState<GpuInfo[]>([]);
  const [sys, setSys] = useState<SystemSnapshot | null>(null);
  const [diag, setDiag] = useState<RuntimeDiagnostics | null>(null);
  const [activeSlot, setActiveSlot] = useState<string>("");
  const [activePath, setActivePath] = useState<string>("");
  const [activeFields, setActiveFields] = useState<Record<string, string>>({});
  const [activePlan, setActivePlan] = useState<FitPlan | null>(null);
  const [tuneInfo, setTuneInfo] = useState<TuneStatus | null>(null);
  const [apiCopied, setApiCopied] = useState(false);
  const [localModels, setLocalModels] = useState<RadModelInfo[]>([]);
  const [selectedModel, setSelectedModel] = useState<string>("");
  const [appSettings, setAppSettings] = useState<RadctlSettings | null>(null);
  const [llDraft, setLlDraft] = useState<LlamaSettings | null>(null);
  const [engines, setEngines] = useState<EngineStatus[]>([]);
  const [live, setLive] = useState<LiveMetrics | null>(null);
  const [logOpen, setLogOpen] = useState(false);
  const [savedMsg, setSavedMsg] = useState<string | null>(null);
  const pending = useRef<LogLine[]>([]);
  const boxRef = useRef<HTMLDivElement>(null);
  const stickBottom = useRef(true);

  useEffect(() => {
    const flush = () => {
      if (pending.current.length > 0) {
        const batch = pending.current;
        pending.current = [];
        setLines((prev) => {
          const next = prev.concat(batch);
          return next.length > MAX_LINES ? next.slice(next.length - MAX_LINES) : next;
        });
      }
    };
    const timer = setInterval(flush, 500);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    let alive = true;
    let un: (() => void) | undefined;
    let cleared = false;
    onLogLine((l) => {
      pending.current.push(l);
    })
      .then((f) => {
        if (alive) un = f;
        else f();
      })
      .catch(() => {});
    logsSnapshot()
      .then((snap) => {
        if (!alive || cleared || snap.length === 0) return;
        const seen = new Set(snap.map((x) => `${x.t}\0${x.text}`));
        const extra = pending.current.filter((x) => !seen.has(`${x.t}\0${x.text}`));
        pending.current = [];
        setLines((prev) => {
          const rest = prev.filter((x) => !seen.has(`${x.t}\0${x.text}`));
          const merged = snap.concat(rest, extra);
          return merged.length > MAX_LINES ? merged.slice(merged.length - MAX_LINES) : merged;
        });
      })
      .catch(() => {
        cleared = true;
      });
    return () => {
      alive = false;
      un?.();
    };
  }, []);

  useEffect(() => {
    if (!logOpen) return;
    const el = boxRef.current;
    if (el && stickBottom.current) el.scrollTop = el.scrollHeight;
  }, [lines, logOpen]);

  const onScroll = () => {
    const el = boxRef.current;
    if (!el) return;
    stickBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
  };

  const run = async (fn: () => Promise<ServerStatus>) => {
    setBusy(true);
    setToast(null);
    try {
      await fn();
    } catch (e) {
      setToast(String(e));
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    let un: (() => void) | undefined;
    onLoadProgress(setProgress)
      .then((f) => {
        un = f;
      })
      .catch(() => {});
    return () => un?.();
  }, []);

  const [refreshSec, setRefreshSec] = useState(1);
  const telemetryInFlight = useRef(false);
  const refreshTelemetry = () => {
    if (telemetryInFlight.current) return;
    telemetryInFlight.current = true;
    Promise.all([
      gpuList().then(setGpus).catch(() => {}),
      systemSnapshot().then(setSys).catch(() => {}),
      liveMetrics().then(setLive).catch(() => {}),
    ]).finally(() => {
      telemetryInFlight.current = false;
    });
  };

  useEffect(() => {
    refreshTelemetry();
    const timer = setInterval(refreshTelemetry, refreshSec * 1000);
    return () => clearInterval(timer);
  }, [refreshSec]);

  useEffect(() => {
    Promise.all([
      configLoad().catch(() => null),
      settingsLoad().catch(() => null),
      modelsScan().catch(() => [] as RadModelInfo[]),
      tuneStatus().catch(() => null),
      engineStatuses().catch(() => []),
    ]).then(([cfg, s, scanned, tune, eng]) => {
      setEngines(eng ?? []);
      let stdPath = "";
      const first = cfg ? extractForm(cfg.yaml).form?.models[0] : undefined;
      if (first) {
        setActiveSlot(first.name);
        stdPath = first.fields["model"] ?? "";
        setActivePath(stdPath);
        setActiveFields(first.fields);
      }
      setLocalModels(scanned);
      if (tune) setTuneInfo(tune);
      if (s) {
        setAppSettings(s);
        setRefreshSec(s.refresh_interval_s ?? 1);
        setLlDraft(s.llama);
        const rawMode = status?.engine_mode ?? s.engine_mode;
        const effMode: EngineMode = normalizeEngineMode(rawMode);
        setSelectedModel(effMode === "llama" ? s.llama.model_path : stdPath);
      } else if (stdPath) {
        setSelectedModel(stdPath);
      }
    });
    // 只依赖 engine_mode：phase 变化（starting→loading→running）不应重置用户未保存的 llDraft。
  }, [status?.engine_mode]);

  const rawEngineMode = status?.engine_mode ?? appSettings?.engine_mode;
  const engineMode: EngineMode = normalizeEngineMode(rawEngineMode);

  const activeInfoPath =
    selectedModel || (engineMode === "llama" ? llDraft?.model_path || "" : activePath);

  const isPreviewingOther =
    Boolean(selectedModel) &&
    selectedModel !==
      (engineMode === "llama" ? llDraft?.model_path || "" : activePath);

  useEffect(() => {
    const m = localModels.find((x) => x.path === activeInfoPath);
    if (!m) {
      setActivePlan(null);
      return;
    }
    gpuPlanModel({
      file_size: m.file_size,
      format_kind: m.format_kind,
      architecture: m.architecture,
      n_layers: m.n_layers,
      n_ctx_train: m.n_ctx_train,
      n_expert: m.n_expert,
      has_vision: m.has_vision,
      draft_arch: m.draft_arch,
      preferred_engine: engineMode,
    })
      .then(setActivePlan)
      .catch(() => setActivePlan(null));
  }, [activeInfoPath, engineMode, localModels, appSettings?.gpu_env]);

  const switchMode = async (mode: EngineMode) => {
    if (mode === engineMode) return;
    setBusy(true);
    setToast(null);
    const shouldRestart = ["starting", "loading", "running"].includes(status?.phase ?? "");
    try {
      await engineSwitchMode(mode, shouldRestart);
      const s = await settingsLoad();
      setAppSettings(s);
      setLlDraft(s.llama);
      setSelectedModel(mode === "llama" ? s.llama.model_path : activePath);
    } catch (e) {
      setToast(String(e));
    } finally {
      setBusy(false);
    }
  };

  const llDirty = Boolean(
    appSettings && llDraft && JSON.stringify(llDraft) !== JSON.stringify(appSettings.llama),
  );
  const saveLlama = async () => {
    if (!appSettings || !llDraft) return;
    setBusy(true);
    setSavedMsg(null);
    setToast(null);
    try {
      const next: RadctlSettings = { ...appSettings, llama: llDraft };
      await settingsSave(next);
      setAppSettings(next);
      setSavedMsg("已保存 llama-server 参数（重启生效）");
      gToast.ok("已保存 llama-server 参数（重启生效）");
      setTimeout(() => setSavedMsg(null), 2500);
    } catch (e) {
      setToast(String(e));
      gToast.error(String(e));
    } finally {
      setBusy(false);
    }
  };

  const autoFitLlama = async () => {
    if (!llDraft) return;
    const m = localModels.find((x) => x.path === llDraft.model_path);
    try {
      const plan = await gpuPlanModel({
        file_size: m?.file_size ?? 8 * 1024 ** 3,
        format_kind: "gguf",
        architecture: m?.architecture ?? null,
        n_layers: m?.n_layers ?? 36,
        n_ctx_train: m?.n_ctx_train ?? 65536,
        n_expert: m?.n_expert ?? 0,
        has_vision: m?.has_vision ?? false,
        draft_arch: null,
        preferred_engine: "llama",
      });
      if (plan.llama_patch) {
        setLlDraft({ ...llDraft, ...plan.llama_patch });
        gToast.ok(
          `已适配本机硬件：${plan.llama_patch.backend.toUpperCase()} / ngl=${plan.llama_patch.n_gpu_layers} / ctx=${Math.round(plan.llama_patch.ctx_size / 1024)}K（记得保存）`,
        );
      }
    } catch (e) {
      gToast.error(String(e));
    }
  };

  const online = health?.online ?? false;
  useEffect(() => {
    if (!online) {
      setDiag(null);
      return;
    }
    runtimeDiagnostics().then(setDiag).catch(() => {});
  }, [online]);

  const quickSwitch = async () => {
    if (!selectedModel) return;
    const target = localModels.find((m) => m.path === selectedModel);
    if (target && !target.size_ok) {
      setToast(`模型文件不完整：${target.parse_error ?? "校验失败"}`);
      return;
    }
    const isGguf = target?.format_kind === "gguf" || selectedModel.toLowerCase().endsWith(".gguf");
    const running = ["starting", "loading", "running"].includes(status?.phase ?? "");

    setBusy(true);
    setToast(null);
    try {
      const settings = await settingsLoad();
      if (isGguf) {
        const nextSettings: RadctlSettings = {
          ...settings,
          engine_mode: "llama",
          llama: {
            ...settings.llama,
            model_path: selectedModel,
            model_name: displayModelName(selectedModel),
            mmproj_path: target?.mmproj_path ?? "",
          },
        };
        await settingsSave(nextSettings);
        setAppSettings(nextSettings);
        setLlDraft(nextSettings.llama);
        await engineSwitchMode("llama", false);
        window.dispatchEvent(new Event("radctl-model-changed"));
        if (running) await serverRestart();
        else await serverStart();
        gToast.ok(`已切至 llama-server 并${running ? "重启" : "启动"} ${displayModelName(selectedModel)}`);
        return;
      }

      // .rad → standard 模式
      const cfg = await configLoad();
      const ex = extractForm(cfg.yaml);
      if (!ex.form) throw new Error(ex.errors.join("；"));
      const preset = settings.presets[selectedModel];
      const nextMemory = { ...ex.form.memory };
      if (preset?.host_headroom_mib != null) {
        nextMemory["host-headroom-mib"] = String(preset.host_headroom_mib);
      }
      const nextForm = {
        ...ex.form,
        memory: nextMemory,
        models: ex.form.models.map((item) =>
          item.name === activeSlot
            ? {
                ...item,
                fields: applyPresetToModelFields({ ...item.fields, model: selectedModel }, preset),
              }
            : item,
        ),
      };
      const applied = applyForm(cfg.yaml, ex.form, nextForm);
      if (applied.errors.length > 0 || !applied.yaml) throw new Error(applied.errors.join("；"));
      await configSave(applied.yaml);
      await engineSwitchMode("standard", false);
      const refreshed = await settingsLoad();
      setAppSettings(refreshed);
      setActivePath(selectedModel);
      const updatedModel = nextForm.models.find((m) => m.name === activeSlot);
      if (updatedModel) setActiveFields(updatedModel.fields);
      window.dispatchEvent(new Event("radctl-model-changed"));
      if (running) await serverRestart();
      else await serverStart();
      gToast.ok(`已切换至 ${displayModelName(selectedModel)}（标准模式）并${running ? "重启" : "启动"}`);
    } catch (e) {
      setToast(String(e));
      gToast.error(String(e));
    } finally {
      setBusy(false);
    }
  };

  const phase = status?.phase ?? "offline";
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!["starting", "loading"].includes(phase)) setProgress(null);
  }, [phase]);
  useEffect(() => {
    if (phase !== "running" || !status?.started_at) return;
    const t = setInterval(() => setTick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [phase, status?.started_at]);

  const canStop = ["starting", "loading", "running"].includes(phase);
  const canStart = ["offline", "failed"].includes(phase);

  // 启动前检查：引擎未装 / 模型未选 / 模型未在扫描结果中找到时内联提示并禁用启动
  const startTargetPath =
    engineMode === "llama" ? (llDraft?.model_path ?? "") : activePath;
  const preflightIssues: string[] = [];
  if (engines.length > 0) {
    const eng = engines.find((e) => e.key === (engineMode === "llama" ? "llama" : "radiance"));
    if (eng && !eng.installed) {
      preflightIssues.push(
        engineMode === "llama" ? "未检测到 llama-server，请先安装后重试" : "未检测到 radiance，请先安装后重试",
      );
    }
  }
  if (!startTargetPath.trim()) {
    preflightIssues.push(engineMode === "llama" ? "未选择 GGUF 模型，请在下方选择或去模型库下载" : "未配置模型，请在下方选择或去模型库下载");
  } else if (localModels.length > 0 && !localModels.some((m) => m.path === startTargetPath)) {
    preflightIssues.push("当前模型未在扫描结果中找到，请确认路径是否正确，或去模型库重新扫描");
  }
  const startBlocked = preflightIssues.length > 0;

  const progressPct = progress?.frac != null ? Math.min(100, Math.round(progress.frac * 100)) : 0;
  const progressTitle =
    progress?.kind === "done"
      ? "模型已加载"
      : progress?.kind === "warming"
        ? "预热中…"
        : progress?.frac != null
          ? `加载模型 ${progressPct}%`
          : phase === "starting"
            ? "启动中…"
            : "加载模型…";
  const progressDetail =
    progress?.kind === "read"
      ? [progress.read, progress.total].filter(Boolean).join(" / ") +
        (progress.rate ? ` · ${progress.rate}` : "")
      : "";

  useEffect(() => {
    if (phase === "running") {
      try {
        localStorage.setItem("radctl-first-run-done", "1");
      } catch {
        // ignore
      }
    }
  }, [phase]);

  const firstRunDone = (() => {
    try {
      return localStorage.getItem("radctl-first-run-done") === "1";
    } catch {
      return true;
    }
  })();

  return (
    <div className="flex h-full flex-col gap-3 p-4 overflow-auto">
      {!firstRunDone && (
        <div className="flex shrink-0 flex-wrap items-center gap-2 rounded-lg border border-accent/30 bg-accent/5 px-3 py-2 text-xs text-slate-300">
          <span className="font-medium text-accent">首次上路：</span>
          <span>1. 在「模型库」选好模型 → 2. 点下方「启动」 → 3. 在「接入」复制配置给客户端</span>
          <span className="text-slate-500">（首次成功启动后此条自动消失）</span>
        </div>
      )}
      {/* 实时指标大框：全宽置顶，运行中用渐变、离线为纯色 */}
      {(() => {
        const running = ["starting", "loading", "running"].includes(phase);
        const fmtTokK = (n: number) =>
          n >= 1000 ? `${(n / 1000).toFixed(n >= 100000 ? 0 : 1)}K` : String(n);
        const inFlightSub =
          live?.running != null && live?.waiting != null
            ? `${live.running} 运行 / ${live.waiting} 排队`
            : null;
        const tiles: { k: string; v: string; unit: string; sub?: string | null }[] = [
          { k: "解码速度", v: live?.decode_tps != null ? live.decode_tps.toFixed(1) : "—", unit: "tok/s" },
          { k: "预填充", v: live?.prefill_tps != null ? live.prefill_tps.toFixed(1) : "—", unit: "tok/s" },
          { k: "在飞任务", v: live ? String(live.in_flight) : "—", unit: "", sub: inFlightSub },
          {
            k: "已运行",
            v:
              live?.uptime_s != null
                ? fmtDuration(live.uptime_s)
                : fmtUptime(status?.started_at ?? null),
            unit: "",
          },
        ];
        const hasExtraStats =
          live?.kv_util != null ||
          live?.prefix_hit_rate != null ||
          live?.draft_accept != null;
        const kvPct = live?.kv_util != null ? Math.min(100, Math.max(0, live.kv_util * 100)) : null;
        const kvBarCls =
          kvPct == null ? "bg-slate-600" : kvPct >= 92 ? "bg-err" : kvPct >= 75 ? "bg-warn" : "bg-ok";
        const kvTextCls =
          kvPct == null ? "text-slate-400" : kvPct >= 92 ? "text-err" : kvPct >= 75 ? "text-warn" : "text-ok";
        return (
          <section
            className="anim-card-in shrink-0 rounded-xl border border-ink-800 p-4"
            style={running ? { background: "var(--hero-grad)" } : undefined}
          >
            <div className="mb-3 flex items-center gap-2 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
              <span className={`inline-block h-2 w-2 rounded-full ${running ? "bg-ok" : "bg-slate-600"}`} />
              实时指标
            </div>
            <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
              {tiles.map((t) => (
                <div
                  key={t.k}
                  className="rounded-lg border border-ink-800 bg-surface-panel px-3.5 py-3"
                >
                  <div className="mb-1.5 flex items-center justify-between gap-2 text-[11px] text-slate-500">
                    <span>{t.k}</span>
                    {t.sub && <span className="truncate font-mono text-[10px] text-slate-400">{t.sub}</span>}
                  </div>
                  <div className="font-mono text-2xl font-bold leading-tight text-slate-100">
                    {t.v}
                    {t.unit && (
                      <span className="ml-1 text-xs font-normal text-slate-500">{t.unit}</span>
                    )}
                  </div>
                </div>
              ))}
            </div>
            {hasExtraStats && (
              <div className="mt-2.5 grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                <div className="rounded-lg border border-ink-800 bg-surface-panel px-3.5 py-2">
                  <div className="mb-1 flex items-center justify-between gap-2 text-[11px] text-slate-500">
                    <span>KV 占用</span>
                    <span className={`font-mono font-semibold ${kvTextCls}`}>
                      {kvPct != null ? `${kvPct.toFixed(1)}%` : "—"}
                      {live?.kv_tokens_used != null && live?.kv_tokens_total != null && (
                        <span className="ml-1.5 font-normal text-slate-500">
                          {fmtTokK(live.kv_tokens_used)} / {fmtTokK(live.kv_tokens_total)}
                        </span>
                      )}
                    </span>
                  </div>
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-ink-800">
                    <div
                      className={`h-full rounded-full transition-all duration-300 ${kvBarCls}`}
                      style={{ width: `${kvPct ?? 0}%` }}
                    />
                  </div>
                </div>
                <div className="flex items-center justify-between rounded-lg border border-ink-800 bg-surface-panel px-3.5 py-2 text-[11px]">
                  <span className="text-slate-500">前缀命中率</span>
                  <span className="font-mono text-sm font-semibold text-ok">
                    {live?.prefix_hit_rate != null ? `${(live.prefix_hit_rate * 100).toFixed(1)}%` : "—"}
                  </span>
                </div>
                <div className="flex items-center justify-between rounded-lg border border-ink-800 bg-surface-panel px-3.5 py-2 text-[11px]">
                  <span className="text-slate-500">草稿命中率</span>
                  <span className="font-mono text-sm font-semibold text-accent">
                    {live?.draft_accept != null ? `${(live.draft_accept * 100).toFixed(1)}%` : "—"}
                  </span>
                </div>
              </div>
            )}
          </section>
        );
      })()}
      {/* 状态卡 + 双引擎运行控制 */}
      <div className="grid shrink-0 grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="anim-card-in rounded-lg border border-ink-800 bg-ink-900 p-4">
          <div className="mb-1 text-xs font-medium uppercase tracking-wider text-slate-500">
            当前模型
          </div>
          <div className="mb-3 text-sm font-semibold text-slate-100">
            {displayModelName(localModels.find((m) => m.path === activeInfoPath)?.name || activeInfoPath) || "未选模型"}
          </div>
          <dl className="space-y-1.5 text-sm">
            <Row k="引擎" v={engineMode === "llama" ? "llama-server" : "标准 · radiance"} />
            <Row k="地址" v={status?.address ?? "—"} />
            <Row k="PID" v={status?.pid != null ? String(status.pid) : "—"} />
            <Row
              k="健康"
              v={health?.online ? `ok${health.status ? ` (${health.status})` : ""}` : "未探测到"}
            />
            <Row
              k={engineMode === "standard" ? "配置" : "程序"}
              v={engineMode === "standard" ? status?.config_path ?? "—" : status?.binary ?? "—"}
              mono
            />
            {status?.error && <Row k="错误" v={status.error} cls="text-err" />}
          </dl>
        </div>

        <div className="anim-card-in rounded-lg border border-ink-800 bg-ink-900 p-4">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <span className="flex items-center gap-1.5 text-xs font-medium uppercase tracking-wider text-slate-500">
              <span
                className={`inline-block h-1.5 w-1.5 rounded-full ${
                  online ? "bg-ok" : phase === "failed" ? "bg-err" : "bg-slate-600"
                }`}
              />
              运行控制
            </span>
            <div className="flex flex-wrap rounded-md bg-ink-800 p-0.5 text-[11px]">
              <button
                onClick={() => switchMode("standard")}
                disabled={busy}
                className={`rounded px-2 py-0.5 font-medium transition-colors ${
                  engineMode === "standard" ? "bg-accent text-white" : "text-slate-400 hover:text-slate-200"
                }`}
              >
                标准 · Radiance
              </button>
              <button
                onClick={() => switchMode("llama")}
                disabled={busy}
                className={`rounded px-2 py-0.5 font-medium transition-colors ${
                  engineMode === "llama" ? "bg-ok/25 text-ok" : "text-slate-400 hover:text-slate-200"
                }`}
                title="适配全部 AMD 显卡（RDNA1/2/3/3.5 APU/4、CDNA、Vega）与任意 .gguf 模型"
              >
                llama-server
              </button>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Btn
              onClick={() => run(serverStart)}
              disabled={busy || !canStart || startBlocked}
              title={
                startBlocked
                  ? preflightIssues.join("；")
                  : !canStart
                    ? "服务已在运行或正在启动，无法重复启动"
                    : "启动当前引擎"
              }
              cls="bg-ok/20 text-ok hover:bg-ok/30"
              icon={<Play size={14} />}
            >
              启动
            </Btn>
            <Btn
              onClick={() => run(serverStop)}
              disabled={busy || !canStop}
              title={!canStop ? "服务未运行，无法停止" : "停止服务（先优雅退出）"}
              cls="bg-err/20 text-err hover:bg-err/30"
              icon={<Square size={14} />}
            >
              停止
            </Btn>
            <Btn
              onClick={() => run(serverRestart)}
              disabled={busy || !canStop}
              title={!canStop ? "服务未运行，无法重启" : "重启服务"}
              cls="bg-accent/20 text-accent hover:bg-accent/30"
              icon={<RotateCw size={14} />}
            >
              重启
            </Btn>
          </div>
          {startBlocked && canStart && (
            <div className="mt-2 flex flex-wrap items-center gap-2 rounded-md border border-warn/30 bg-warn/10 px-3 py-2 text-xs text-warn">
              <span>{preflightIssues.join("；")}</span>
              {onNavigate && (
                <button
                  type="button"
                  onClick={() => onNavigate("models")}
                  className="rounded bg-warn/20 px-2 py-0.5 font-medium text-warn hover:bg-warn/30"
                >
                  去模型库
                </button>
              )}
            </div>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <div className="ml-auto flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => dashboardOpen().catch((e) => setToast(String(e)))}
                disabled={!online}
                title={online ? "打开服务 Web 页面" : "服务在线后可用"}
                className="flex items-center gap-1 rounded bg-ink-800 px-2 py-1.5 text-[11px] text-slate-300 hover:bg-ink-700 disabled:cursor-not-allowed disabled:opacity-35"
              >
                <ExternalLink size={12} /> Web UI
              </button>
              <button
                type="button"
                onClick={() => {
                  const url = `http://${status?.address || "127.0.0.1:8000"}/v1`;
                  navigator.clipboard.writeText(url).catch(() => {});
                  setApiCopied(true);
                  setTimeout(() => setApiCopied(false), 1500);
                }}
                title="复制 API Base URL"
                className="flex items-center gap-1 rounded bg-ink-800 px-2 py-1.5 text-[11px] text-slate-300 hover:bg-ink-700"
              >
                {apiCopied ? (
                  <>
                    <Check size={12} className="text-ok" /> 已复制
                  </>
                ) : (
                  <>
                    <Copy size={12} /> API
                  </>
                )}
              </button>
            </div>
          </div>

          {toast && <div className="mt-2.5 rounded bg-err/10 px-3 py-1.5 text-xs text-err">{toast}</div>}

          {/* 参数 + 显卡与环境：统一在一个框下展示 */}
          <div className="shrink-0 rounded-lg border border-ink-800 bg-ink-900 p-3">
          {/* 动态当前模型摘要与硬件自检灯号 */}
          {(() => {
            const info = localModels.find((m) => m.path === activeInfoPath);
            const fmtCtx = (raw: string | number | undefined) => {
              const n = Number(raw);
              if (!Number.isFinite(n) || n <= 0) return "—";
              return n >= 1024 ? `${Math.round(n / 1024)}K (${fmtNum(n)})` : fmtNum(n);
            };
            const gpu0 = gpus[0];
            const totalFreeVram = gpus
              .filter((g) => !g.is_apu || gpus.every((x) => x.is_apu))
              .reduce((sum, g) => sum + Math.max(0, g.vram_total - g.vram_used), 0);
            const estNeed = activePlan?.est_vram_bytes ?? 0;
            const vramOk = online || !gpu0 || (estNeed > 0 ? totalFreeVram >= estNeed * 0.85 : totalFreeVram >= 4 * 1024 ** 3);
            const ramNeed = activePlan?.est_ram_bytes ?? 2 * 1024 ** 3;
            const ramOk = online || !sys || sys.mem_available >= Math.min(ramNeed, sys.mem_total * 0.85);
            const liveModelId = online
              ? (diag?.models as { data?: Array<{ id?: string }> } | null)?.data?.[0]?.id
              : undefined;
            const titleModel =
              displayModelName(info?.name || activeInfoPath) ||
              (engineMode === "llama"
                  ? llDraft?.model_name || "未选 GGUF"
                  : activeSlot || "未配置模型");
            const cleanQuant =
              info?.source_quant &&
              !["(none)", "none", "—", "-"].includes(info.source_quant.trim().toLowerCase())
                ? info.source_quant
                : null;
            const previewPreset = isPreviewingOther
              ? appSettings?.presets[activeInfoPath]
              : undefined;
            const effKv = isPreviewingOther
              ? previewPreset?.kv_cache_dtype ||
                activePlan?.standard_preset?.kv_cache_dtype ||
                ""
              : activeFields["kv-cache-dtype"] || "";
            const effState = isPreviewingOther
              ? previewPreset?.state_cache_dtype ||
                activePlan?.standard_preset?.state_cache_dtype ||
                ""
              : activeFields["state-cache-dtype"] || "";
            const effCtx = isPreviewingOther
              ? previewPreset?.max_model_len ??
                activePlan?.recommended_ctx ??
                info?.n_ctx_train ??
                undefined
              : activeFields["max-model-len"] || info?.n_ctx_train || undefined;
            const effPlacement = isPreviewingOther
              ? previewPreset?.placement ||
                activePlan?.standard_preset?.placement ||
                ""
              : activeFields["placement"] || "";
            const effNgram = isPreviewingOther
              ? previewPreset?.ngram_placement ||
                activePlan?.standard_preset?.ngram_placement ||
                ""
              : activeFields["ngram-placement"] || "";

            return (
              <div
                key={`${engineMode}-${activeInfoPath}`}
                className="anim-card-in space-y-2 text-[11px]"
              >
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-mono font-semibold text-slate-100" title={activeInfoPath}>
                    {titleModel}
                  </span>
                  {isPreviewingOther && (
                    <span className="rounded bg-warn/20 px-1.5 py-0.5 text-[10px] font-medium text-warn">
                      待切换
                    </span>
                  )}
                  {liveModelId && !isPreviewingOther && (
                    <span className="rounded bg-ink-800 px-1.5 py-0.5 font-mono text-[10px] text-slate-400">
                      {liveModelId}
                    </span>
                  )}
                  {info?.architecture && <InfoChip text={info.architecture} tone="accent" />}
                  {cleanQuant && <InfoChip text={cleanQuant} />}
                  {engineMode === "llama" && (
                    <>
                      <InfoChip text={`${(llDraft?.backend ?? "auto").toUpperCase()}`} tone="ok" />
                      <InfoChip text={`ngl ${llDraft?.n_gpu_layers ?? -1}`} />
                      <InfoChip text={`KV ${llDraft?.cache_type_k ?? "q8_0"}`} />
                      <InfoChip text={`上下文 ${fmtCtx(llDraft?.ctx_size)}`} />
                    </>
                  )}
                  {engineMode === "standard" && (
                    <>
                      <InfoChip
                        text={`KV ${effKv || "默认"} / State ${effState || "默认"}`}
                        tone="ok"
                      />
                      <InfoChip text={`上下文 ${fmtCtx(effCtx)}`} />
                      {effPlacement && <InfoChip text={effPlacement} />}
                      {effNgram && <InfoChip text={`ngram:${effNgram}`} />}
                    </>
                  )}
                </div>

                {activePlan && activePlan.notes.length > 0 && (
                  <div className="rounded bg-ink-800/70 px-2 py-1 text-[10px] text-slate-300">
                    {activePlan.notes[0]}
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-3 text-[10px] text-slate-400">
                  {gpus.length > 0 && (
                    <span className="flex items-center gap-1">
                      <span className={`inline-block h-1.5 w-1.5 rounded-full ${vramOk ? "bg-ok" : "bg-warn"}`} />
                      {online
                        ? `显存已用 ${fmtBytes(gpus.reduce((s, g) => s + g.vram_used, 0))}`
                        : `可用显存 ${fmtBytes(totalFreeVram)}`}
                    </span>
                  )}
                  {sys && (
                    <button
                      type="button"
                      onClick={() => onNavigate?.("tune")}
                      className="flex items-center gap-1 hover:text-slate-200"
                    >
                      <span className={`inline-block h-1.5 w-1.5 rounded-full ${ramOk ? "bg-ok" : "bg-warn"}`} />
                      内存可用 {fmtBytes(sys.mem_available)}
                    </button>
                  )}
                  {engineMode !== "llama" && (
                    <span className="flex items-center gap-1">
                      <span className={`inline-block h-1.5 w-1.5 rounded-full ${(tuneInfo?.total_rows ?? 0) > 0 ? "bg-ok" : "bg-warn"}`} />
                      调优表 {tuneInfo?.total_rows ?? 0} 条
                    </span>
                  )}
                  <span
                    className="ml-auto flex cursor-help items-center gap-1 text-slate-600"
                    title="双引擎互斥运行；停止时先发送 SIGTERM 优雅退出（30s 后 SIGKILL）。"
                  >
                    <Info size={11} /> 优雅退出
                  </span>
                </div>
              </div>
            );
          })()}
        </div>
      </div>

      {/* ---------- llama-server 参数卡片（全 AMD 显卡通用）---------- */}
      {engineMode === "llama" && llDraft && (
        <div
          key="llama-card"
          className="anim-card-in shrink-0 rounded-lg border border-ok/30 bg-ink-900 p-3"
        >
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2 text-xs font-semibold text-slate-200">
              <Cpu size={13} className="text-ok" /> llama-server 参数
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {llDirty && <span className="rounded bg-warn/20 px-1.5 py-0.5 text-[10px] font-medium text-warn">未保存</span>}
              {savedMsg && !llDirty && <span className="text-[11px] text-ok">{savedMsg}</span>}
              <button
                type="button"
                onClick={autoFitLlama}
                className="flex items-center gap-1 rounded bg-ok/15 px-2 py-1 text-[10px] font-medium text-ok hover:bg-ok/25"
              >
                <Sparkles size={11} /> 智能适配硬件
              </button>
              <button
                onClick={saveLlama}
                disabled={busy}
                className={`flex items-center gap-1 rounded px-2.5 py-1 text-[11px] font-medium disabled:opacity-40 ${
                  llDirty ? "bg-ok text-ink-950 hover:bg-ok/90" : "bg-ok/20 text-ok hover:bg-ok/30"
                }`}
              >
                <Save size={11} /> {llDirty ? "保存更改" : "保存 llama 配置"}
              </button>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-2.5 text-[11px] sm:grid-cols-4 lg:grid-cols-6">
            <div className="flex flex-col gap-0.5">
              <span className="text-[10px] text-slate-500">加速后端</span>
              <Select
                size="xs"
                value={llDraft.backend}
                onChange={(v) => setLlDraft({ ...llDraft, backend: v })}
                options={[
                  { value: "auto", label: "auto (自动)" },
                  { value: "vulkan", label: "Vulkan (全AMD推荐)" },
                  { value: "rocm", label: "ROCm / HIP" },
                  { value: "cpu", label: "纯 CPU" },
                ]}
              />
            </div>
            <div className="flex flex-col gap-0.5">
              <span className="text-[10px] text-slate-500">上下文 (-c)</span>
              <NumberInput
                value={llDraft.ctx_size}
                step={4096}
                min={512}
                onChange={(v) => setLlDraft({ ...llDraft, ctx_size: v })}
                quickValues={[
                  { label: "16K", value: 16384 },
                  { label: "32K", value: 32768 },
                  { label: "64K", value: 65536 },
                ]}
              />
            </div>
            <div className="flex flex-col gap-0.5">
              <span className="text-[10px] text-slate-500">GPU 层数 (-ngl, -1=全)</span>
              <NumberInput
                value={llDraft.n_gpu_layers}
                step={1}
                min={-1}
                onChange={(v) => setLlDraft({ ...llDraft, n_gpu_layers: v })}
              />
            </div>
            <div className="flex flex-col gap-0.5">
              <span className="text-[10px] text-slate-500">KV 精度 K / V</span>
              <div className="flex gap-1">
                <Select
                  size="xs"
                  value={llDraft.cache_type_k}
                  onChange={(v) => setLlDraft({ ...llDraft, cache_type_k: v })}
                  options={[
                    { value: "f16", label: "f16" },
                    { value: "q8_0", label: "q8_0" },
                    { value: "q4_0", label: "q4_0" },
                  ]}
                  className="flex-1"
                />
                <Select
                  size="xs"
                  value={llDraft.cache_type_v}
                  onChange={(v) => setLlDraft({ ...llDraft, cache_type_v: v })}
                  options={[
                    { value: "f16", label: "f16" },
                    { value: "q8_0", label: "q8_0" },
                    { value: "q4_0", label: "q4_0" },
                  ]}
                  className="flex-1"
                />
              </div>
            </div>
            <div className="flex flex-col gap-0.5">
              <span className="text-[10px] text-slate-500">多卡切分 / 比例</span>
              <div className="flex gap-1">
                <Select
                  size="xs"
                  value={llDraft.split_mode}
                  onChange={(v) => setLlDraft({ ...llDraft, split_mode: v })}
                  options={[
                    { value: "layer", label: "layer" },
                    { value: "row", label: "row" },
                    { value: "none", label: "none" },
                  ]}
                  className="w-20"
                />
                <input
                  value={llDraft.tensor_split}
                  onChange={(e) => setLlDraft({ ...llDraft, tensor_split: e.target.value })}
                  placeholder="如 40,60"
                  className="min-w-0 flex-1 rounded border border-ink-700 bg-surface px-1.5 py-1 font-mono text-[11px] text-slate-200 outline-none"
                />
              </div>
            </div>
            <div className="flex flex-col gap-0.5">
              <span className="text-[10px] text-slate-500">端口</span>
              <NumberInput value={llDraft.port} step={1} min={1024} max={65535} onChange={(v) => setLlDraft({ ...llDraft, port: v })} />
            </div>
          </div>

          <div className="mt-2.5 flex flex-wrap items-center gap-2 border-t border-ink-800 pt-2 text-[11px]">
            <input
              value={llDraft.binary}
              onChange={(e) => setLlDraft({ ...llDraft, binary: e.target.value })}
              placeholder="llama-server 可执行文件路径"
              className="w-52 rounded border border-ink-700 bg-surface px-2 py-1 font-mono text-[10px] text-slate-200 outline-none"
            />
            <button
              type="button"
              onClick={async () => {
                const p = await llamaAutoDetect().catch(() => "");
                if (p) setLlDraft({ ...llDraft, binary: p });
              }}
              className="rounded bg-ink-800 px-2 py-1 text-[10px] text-slate-300 hover:bg-ink-700"
            >
              自动探测
            </button>
            <input
              value={llDraft.extra_args}
              onChange={(e) => setLlDraft({ ...llDraft, extra_args: e.target.value })}
              placeholder="附加参数，如 --no-mmap --temp 0.6"
              className="min-w-[180px] flex-1 rounded border border-ink-700 bg-surface px-2 py-1 font-mono text-[10px] text-slate-200 outline-none"
            />
            <Toggle checked={llDraft.flash_attn} onChange={(v) => setLlDraft({ ...llDraft, flash_attn: v })} label="Flash Attn" />
            <Toggle checked={llDraft.jinja} onChange={(v) => setLlDraft({ ...llDraft, jinja: v })} label="Jinja" />
            <button
              type="button"
              onClick={async () => {
                const f = await modelPickFile().catch(() => null);
                if (f) setLlDraft({ ...llDraft, model_path: f, model_name: displayModelName(f) });
              }}
              className="flex items-center gap-1 rounded bg-ink-800 px-2 py-1 text-[10px] text-slate-300 hover:bg-ink-700"
            >
              <FolderOpen size={11} /> 选 GGUF…
            </button>
          </div>
        </div>
      )}


      </div>

      {/* 模型快捷切换 + 全 AMD 显卡列表 & 多卡环境 + 实时显存预算 */}
      <div className="grid shrink-0 grid-cols-3 gap-3">
        {(() => {
          const cardPath = activeInfoPath;
          const cardOptions = [
            ...(cardPath && !localModels.some((m) => m.path === cardPath)
              ? [{ value: cardPath, label: displayModelName(cardPath), badge: "当前" }]
              : []),
            ...localModels.map((m) => {
              const isGguf = m.format_kind === "gguf";
              const badge = isGguf
                ? "GGUF·llama"
                : m.path === cardPath
                  ? "当前"
                  : "RAD";
              return {
                value: m.path,
                label: displayModelName(m.name),
                sublabel: `${fmtBytes(m.file_size)}${m.architecture ? ` · ${m.architecture}` : ""}${m.size_ok ? "" : " · 不完整"}`,
                badge,
              };
            }),
          ];
          return (
            <div className="anim-card-in rounded-lg border border-ink-800 bg-ink-900 p-3">
              <div className="mb-2 flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-[11px] font-medium text-slate-400">
                <span className="flex shrink-0 items-center gap-1.5 whitespace-nowrap">
                  <HardDrive size={12} className="text-accent" /> 当前模型
                </span>
                {onNavigate && (
                  <button onClick={() => onNavigate("models")} className="shrink-0 whitespace-nowrap text-[10px] text-accent hover:underline">
                    模型库 / 下载 →
                  </button>
                )}
              </div>
              <div className="flex gap-1.5">
                <Select
                  size="xs"
                  value={selectedModel}
                  onChange={setSelectedModel}
                  options={cardOptions}
                  placeholder="自由选择任意 .rad / .gguf…"
                  className="min-w-0 flex-1"
                />
                <button
                  onClick={quickSwitch}
                  disabled={busy || !selectedModel || selectedModel === cardPath}
                  className="shrink-0 rounded bg-accent/20 px-2.5 py-1 text-[11px] font-medium text-accent hover:bg-accent/30 disabled:opacity-40"
                >
                  切换重启
                </button>
              </div>
              {cardPath && (
                <div className="mt-1.5 truncate font-mono text-[10px] text-slate-500" title={cardPath}>
                  {cardPath}
                </div>
              )}
            </div>
          );
        })()}

        {/* 全 AMD 显卡列表（多卡与环境变量设置在配置页） */}
        <div className="anim-card-in rounded-lg border border-ink-800 bg-ink-900 p-3">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-[11px] font-medium text-slate-400">
            <span className="flex shrink-0 items-center gap-1.5 whitespace-nowrap">
              <Cpu size={12} className="text-ok" /> AMD 显卡与内存 ({gpus.length})
            </span>
            {onNavigate && (
              <button
                onClick={() => onNavigate("config")}
                className="shrink-0 whitespace-nowrap text-[10px] text-accent hover:underline"
              >
                多卡 / 环境变量 →
              </button>
            )}
          </div>
          <div className="max-h-24 space-y-1.5 overflow-auto font-mono text-[10px]">
            {gpus.length === 0 ? (
              <div className="text-slate-500">未检测到 AMD GPU</div>
            ) : (
              gpus.map((g) => (
                <div key={g.index} className="flex items-center justify-between gap-2 text-slate-300">
                  <span className="min-w-0 flex-1 truncate whitespace-nowrap" title={`${g.name} · ${g.is_apu ? "APU" : g.arch_family}`}>
                    GPU{g.index} {g.gfx ?? "?"}
                  </span>
                  <span className="shrink-0 whitespace-nowrap text-slate-400">
                    {g.is_apu
                      ? `GTT ${(g.gtt_total / 1024 ** 3).toFixed(0)}G`
                      : `${(g.vram_used / 1024 ** 3).toFixed(1)}/${(g.vram_total / 1024 ** 3).toFixed(0)}G`}
                    {g.temp_c != null ? ` · ${g.temp_c.toFixed(0)}°C` : ""}
                  </span>
                </div>
              ))
            )}
            {sys && (
              <div className="flex items-center justify-between gap-2 border-t border-ink-800 pt-1 text-slate-400">
                <span className="shrink-0">RAM / EPP</span>
                <span className="shrink-0 whitespace-nowrap">
                  {(sys.mem_available / 1024 ** 3).toFixed(1)}G / {(sys.mem_total / 1024 ** 3).toFixed(1)}G ·{" "}
                  <span className={sys.cpu_epp === "performance" ? "text-ok" : "text-warn"}>
                    {sys.cpu_epp ?? sys.cpu_governor ?? "—"}
                  </span>
                </span>
              </div>
            )}
          </div>
        </div>

        <div className="anim-card-in rounded-lg border border-ink-800 bg-ink-900 p-3">
          <div className="mb-1 flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-[11px] font-medium text-slate-400">
            <span className="shrink-0 whitespace-nowrap">{diag?.vram ? "实际可用 KV Tokens" : "硬件匹配评估"}</span>
            {onNavigate && (
              <button onClick={() => onNavigate("tune")} className="shrink-0 whitespace-nowrap text-[10px] text-accent hover:underline">
                调优诊断 →
              </button>
            )}
          </div>
          {diag?.vram ? (
            <>
              <div className="font-mono text-xl font-bold leading-tight text-ok">
                {diag.vram.kv_tokens != null ? fmtNum(diag.vram.kv_tokens) : "—"}
                <span className="ml-1 text-[10px] font-normal text-slate-500">tokens</span>
              </div>
              <div className="mt-1.5 flex h-2 overflow-hidden rounded bg-ink-800">
                {diag.vram.segments.map((seg) => {
                  const total =
                    diag.vram!.total_bytes > 0
                      ? diag.vram!.total_bytes
                      : diag.vram!.segments.reduce((s, x) => s + x.bytes, 0);
                  return (
                    <div
                      key={seg.label}
                      style={{ width: `${total > 0 ? (seg.bytes / total) * 100 : 0}%`, backgroundColor: seg.color }}
                      title={`${seg.label}: ${fmtBytes(seg.bytes)}`}
                      className="h-full"
                    />
                  );
                })}
              </div>
            </>
          ) : activePlan ? (
            <div className="mt-1 space-y-1">
              <div className="text-sm font-semibold text-accent">{activePlan.verdict_label}</div>
              <div className="text-[10px] text-slate-400 line-clamp-2">{activePlan.reason}</div>
            </div>
          ) : (
            <div className="mt-2 text-[11px] text-slate-500">
              {online ? "运行中（该引擎不暴露 /diagnostics）" : "选择模型或启动服务后显示评估与 KV 上限"}
            </div>
          )}
        </div>
      </div>

      {/* 加载进度 */}
      {["starting", "loading"].includes(phase) && (
        <div className="shrink-0 rounded-lg border border-ink-800 bg-ink-900 px-4 py-3">
          <div className="mb-2 flex items-baseline justify-between gap-3 text-xs">
            <span className="font-medium text-slate-200">{progressTitle}</span>
            {progressDetail && <span className="text-slate-400">{progressDetail}</span>}
          </div>
          <div className="h-2 overflow-hidden rounded bg-ink-700">
            <div className="progress-shimmer h-full rounded bg-accent transition-[width] duration-300" style={{ width: `${progressPct}%` }} />
          </div>
        </div>
      )}

      {/* 日志：默认收起为抽屉，点标题栏展开 */}
      <div className="shrink-0 rounded-lg border border-ink-800 bg-ink-900">
        <div
          className="flex cursor-pointer items-center gap-2 px-3 py-2"
          onClick={() =>
            setLogOpen((v) => {
              if (!v) stickBottom.current = true;
              return !v;
            })
          }
          title={logOpen ? "收起日志" : "展开日志"}
        >
          <Terminal size={14} className="text-slate-500" />
          <span className="text-xs font-medium text-slate-400">
            日志 · 最近 {lines.length} 行（上限 {MAX_LINES}）
          </span>
          <span className="ml-auto text-[11px] text-slate-500">{logOpen ? "收起" : "展开"}</span>
        </div>
        {logOpen && (
        <div className="flex flex-col border-t border-ink-800">
          <div className="flex items-center justify-end border-b border-ink-800 px-3 py-1.5">
            <button
              onClick={() => {
                pending.current = [];
                setLines([]);
                logsClear().catch(() => {});
              }}
              className="flex items-center gap-1 rounded px-2 py-1 text-[11px] text-slate-500 hover:bg-ink-800 hover:text-slate-300"
            >
              <Trash2 size={12} /> 清空
            </button>
          </div>
          <div ref={boxRef} onScroll={onScroll} className="h-[300px] max-h-[45vh] overflow-auto bg-surface-panel p-3">
          {lines.length === 0 ? (
            <div className="text-xs text-slate-600">
              {online
                ? `当前运行中的 ${engineMode === "llama" ? "llama-server" : "radiance"} 不是由本 radctl 窗口启动的（无法接管旧的 stdout/stderr 管道）；如需查看实时日志，请点上方「重启」。`
                : `暂无日志。启动服务后，${engineMode === "llama" ? "llama-server" : "radiance"} 的 stdout/stderr 会实时显示在这里。`}
            </div>
          ) : (
            lines.map((l, i) => (
              <div key={i} className={`log-line ${LEVEL_CLS[l.level] ?? "text-slate-300"}`}>
                <span className="text-slate-600">{new Date(l.t).toLocaleTimeString("zh-CN", { hour12: false })}</span>{" "}
                {l.text}
              </div>
            ))
          )}
        </div>
        </div>
        )}
      </div>
    </div>
  );
}

function InfoChip({ text, tone }: { text: string; tone?: "accent" | "ok" }) {
  const cls =
    tone === "accent"
      ? "bg-accent/15 text-accent"
      : tone === "ok"
        ? "bg-ok/15 text-ok"
        : "bg-ink-800 text-slate-300";
  return <span className={`rounded px-1.5 py-0.5 font-mono text-[10px] ${cls}`}>{text}</span>;
}

function Row({ k, v, mono, cls }: { k: string; v: string; mono?: boolean; cls?: string }) {
  return (
    <div className="flex gap-2">
      <dt className="w-16 shrink-0 whitespace-nowrap text-slate-500">{k}</dt>
      <dd className={`min-w-0 break-all ${cls ?? "text-slate-200"} ${mono ? "font-mono text-xs" : ""}`}>{v}</dd>
    </div>
  );
}

function Btn({
  children,
  onClick,
  disabled,
  cls,
  icon,
  title,
}: {
  children: React.ReactNode;
  onClick: () => void;
  disabled?: boolean;
  cls: string;
  icon: React.ReactNode;
  title?: string;
}) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      title={title}
      className={`flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${cls}`}
    >
      {icon}
      {children}
    </button>
  );
}
