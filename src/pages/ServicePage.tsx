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
  Square,
  Terminal,
  Trash2,
  Zap,
} from "lucide-react";
import {
  configLoad,
  configSave,
  dashboardOpen,
  engineSwitchMode,
  gpuList,
  modelPickDir,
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
  type GpuInfo,
  type HealthPayload,
  type KvmemSettings,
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
  baseName,
  displayModelName,
  fmtBytes,
  fmtNum,
  isKvmemModelSupported,
} from "../lib/format";
import { NumberInput, Select, Toggle } from "../components/ui";
import { useToast } from "../components/Toast";
import type { PageId } from "../App";

const MAX_LINES = 5000;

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
  const [tuneInfo, setTuneInfo] = useState<TuneStatus | null>(null);
  const [apiCopied, setApiCopied] = useState(false);
  const [localModels, setLocalModels] = useState<RadModelInfo[]>([]);
  const [selectedModel, setSelectedModel] = useState<string>("");
  const [appSettings, setAppSettings] = useState<RadctlSettings | null>(null);
  const [kvDraft, setKvDraft] = useState<KvmemSettings | null>(null);
  const [kvSavedMsg, setKvSavedMsg] = useState<string | null>(null);
  const pending = useRef<LogLine[]>([]);
  const boxRef = useRef<HTMLDivElement>(null);
  const stickBottom = useRef(true);

  // 500ms 批量渲染日志
  useEffect(() => {
    const flush = () => {
      if (pending.current.length > 0) {
        const batch = pending.current;
        pending.current = [];
        setLines((prev) => {
          const next = prev.concat(batch);
          return next.length > MAX_LINES
            ? next.slice(next.length - MAX_LINES)
            : next;
        });
      }
    };
    const timer = setInterval(flush, 500);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    let un: (() => void) | undefined;
    onLogLine((l) => {
      pending.current.push(l);
    })
      .then((f) => {
        un = f;
      })
      .catch(() => {});
    return () => un?.();
  }, []);

  // 日志滚动：贴底时自动跟随
  useEffect(() => {
    const el = boxRef.current;
    if (el && stickBottom.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [lines]);

  const onScroll = () => {
    const el = boxRef.current;
    if (!el) return;
    stickBottom.current =
      el.scrollHeight - el.scrollTop - el.clientHeight < 40;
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

  // 实时 GPU / 系统状态 + 模型列表
  const refreshTelemetry = () => {
    gpuList().then(setGpus).catch(() => {});
    systemSnapshot().then(setSys).catch(() => {});
  };

  useEffect(() => {
    refreshTelemetry();
    const timer = setInterval(refreshTelemetry, 3000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    Promise.all([
      configLoad().catch(() => null),
      settingsLoad().catch(() => null),
      modelsScan().catch(() => [] as RadModelInfo[]),
      tuneStatus().catch(() => null),
    ]).then(([cfg, s, scanned, tune]) => {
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
        setKvDraft(s.kvmem);
        const effMode =
          (status?.engine_mode ?? s.engine_mode) === "kvmem"
            ? "kvmem"
            : "standard";
        setSelectedModel(
          effMode === "kvmem" ? s.kvmem.model_path || stdPath : stdPath,
        );
      } else if (stdPath) {
        setSelectedModel(stdPath);
      }
    });
  }, [status?.phase, status?.engine_mode]);

  const engineMode: "standard" | "kvmem" =
    (status?.engine_mode ?? appSettings?.engine_mode) === "kvmem"
      ? "kvmem"
      : "standard";

  const switchMode = async (mode: "standard" | "kvmem") => {
    if (mode === engineMode) return;
    setBusy(true);
    setToast(null);
    const shouldRestart = ["starting", "loading", "running"].includes(
      status?.phase ?? "",
    );
    try {
      await engineSwitchMode(mode, shouldRestart);
      const s = await settingsLoad();
      setAppSettings(s);
      setKvDraft(s.kvmem);
      setSelectedModel(mode === "kvmem" ? s.kvmem.model_path || activePath : activePath);
    } catch (e) {
      setToast(String(e));
    } finally {
      setBusy(false);
    }
  };

  const kvDirty = Boolean(
    appSettings &&
      kvDraft &&
      JSON.stringify(kvDraft) !== JSON.stringify(appSettings.kvmem),
  );

  const saveKvmem = async () => {
    if (!appSettings || !kvDraft) return;
    setBusy(true);
    setKvSavedMsg(null);
    setToast(null);
    try {
      const next: RadctlSettings = { ...appSettings, kvmem: kvDraft };
      await settingsSave(next);
      setAppSettings(next);
      setKvSavedMsg("已保存 KVMem 参数（重启服务生效）");
      gToast.ok("已保存 KVMem 参数（重启服务生效）");
      setTimeout(() => setKvSavedMsg(null), 2500);
    } catch (e) {
      setToast(String(e));
      gToast.error(String(e));
    } finally {
      setBusy(false);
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
    const kvSupported = isKvmemModelSupported(
      target?.architecture,
      selectedModel,
    );
    if (engineMode === "kvmem") {
      if (kvSupported) {
        setBusy(true);
        setToast(null);
        try {
          const settings = await settingsLoad();
          const nextSettings: RadctlSettings = {
            ...settings,
            kvmem: { ...settings.kvmem, model_path: selectedModel },
          };
          await settingsSave(nextSettings);
          setAppSettings(nextSettings);
          setKvDraft(nextSettings.kvmem);
          const running = ["starting", "loading", "running"].includes(
            status?.phase ?? "",
          );
          if (running) await serverRestart();
          else await serverStart();
          gToast.ok(
            `已切换 KVMem 模型为 ${displayModelName(selectedModel)} 并${running ? "重启" : "启动"}`,
          );
        } catch (e) {
          setToast(String(e));
          gToast.error(String(e));
        } finally {
          setBusy(false);
        }
        return;
      }
      // 选择了仅支持标准模式的模型（如 qwen4）：一键切回标准模式并写入 radiance.yaml 后启动
      if (!activeSlot) return;
      setBusy(true);
      setToast(null);
      try {
        await engineSwitchMode("standard", false);
        const [cfg, settings] = await Promise.all([configLoad(), settingsLoad()]);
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
                  fields: applyPresetToModelFields(
                    { ...item.fields, model: selectedModel },
                    preset,
                  ),
                }
              : item,
          ),
        };
        const applied = applyForm(cfg.yaml, ex.form, nextForm);
        if (applied.errors.length > 0 || !applied.yaml) {
          throw new Error(applied.errors.join("；"));
        }
        await configSave(applied.yaml);
        setAppSettings(settings);
        setKvDraft(settings.kvmem);
        setActivePath(selectedModel);
        const updatedModel = nextForm.models.find((m) => m.name === activeSlot);
        if (updatedModel) setActiveFields(updatedModel.fields);
        const running = ["starting", "loading", "running"].includes(
          status?.phase ?? "",
        );
        if (running) await serverRestart();
        else await serverStart();
        gToast.ok(
          `已切回标准模式并${running ? "重启" : "启动"} ${displayModelName(selectedModel)}`,
        );
      } catch (e) {
        setToast(String(e));
        gToast.error(String(e));
      } finally {
        setBusy(false);
      }
      return;
    }
    if (!activeSlot) return;
    setBusy(true);
    setToast(null);
    try {
      const [cfg, settings] = await Promise.all([
        configLoad(),
        settingsLoad(),
      ]);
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
                fields: applyPresetToModelFields(
                  { ...item.fields, model: selectedModel },
                  preset,
                ),
              }
            : item,
        ),
      };
      const applied = applyForm(cfg.yaml, ex.form, nextForm);
      if (applied.errors.length > 0 || !applied.yaml) {
        throw new Error(applied.errors.join("；"));
      }
      await configSave(applied.yaml);
      if (kvSupported) {
        const nextSettings: RadctlSettings = {
          ...settings,
          kvmem: { ...settings.kvmem, model_path: selectedModel },
        };
        await settingsSave(nextSettings);
        setAppSettings(nextSettings);
        setKvDraft(nextSettings.kvmem);
      }
      setActivePath(selectedModel);
      const updatedModel = nextForm.models.find((m) => m.name === activeSlot);
      if (updatedModel) setActiveFields(updatedModel.fields);
      const running = ["starting", "loading", "running"].includes(
        status?.phase ?? "",
      );
      if (running) await serverRestart();
      else await serverStart();
    } catch (e) {
      setToast(String(e));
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

  const progressPct =
    progress?.frac != null ? Math.min(100, Math.round(progress.frac * 100)) : 0;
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

  return (
    <div className="flex h-full flex-col gap-4 p-4">
      {/* 状态卡 + 控制 */}
      <div className="grid shrink-0 grid-cols-2 gap-4">
        <div className="rounded-lg border border-ink-800 bg-ink-900 p-4">
          <div className="mb-3 text-xs font-medium uppercase tracking-wider text-slate-500">
            服务状态
          </div>
          <dl className="space-y-1.5 text-sm">
            <Row k="地址" v={status?.address ?? "—"} />
            <Row k="PID" v={status?.pid != null ? String(status.pid) : "—"} />
            <Row k="已运行" v={fmtUptime(status?.started_at ?? null)} />
            <Row
              k="健康"
              v={
                health?.online
                  ? `ok${health.status ? ` (${health.status})` : ""}`
                  : "未探测到"
              }
            />
            <Row k="配置" v={status?.config_path ?? "—"} mono />
            {status?.error && <Row k="错误" v={status.error} cls="text-err" />}
          </dl>
        </div>

        <div className="rounded-lg border border-ink-800 bg-ink-900 p-4">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <span className="flex items-center gap-1.5 text-xs font-medium uppercase tracking-wider text-slate-500">
              <span
                className={`inline-block h-1.5 w-1.5 rounded-full ${
                  online
                    ? "bg-ok"
                    : phase === "failed"
                      ? "bg-err"
                      : "bg-slate-600"
                }`}
              />
              运行控制
            </span>
            <div className="flex rounded-md bg-ink-800 p-0.5 text-[11px]">
              <button
                onClick={() => switchMode("standard")}
                disabled={busy}
                className={`rounded px-2 py-0.5 font-medium transition-colors ${
                  engineMode === "standard"
                    ? "bg-ink-600 text-white"
                    : "text-slate-400 hover:text-slate-200"
                }`}
              >
                标准 · Radiance
              </button>
              <button
                onClick={() => switchMode("kvmem")}
                disabled={busy}
                className={`flex items-center gap-1 rounded px-2 py-0.5 font-medium transition-colors ${
                  engineMode === "kvmem"
                    ? "bg-accent/30 text-accent"
                    : "text-slate-400 hover:text-slate-200"
                }`}
              >
                <Zap size={11} /> KVMem (256K)
              </button>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Btn
              onClick={() => run(serverStart)}
              disabled={busy || !canStart}
              cls="bg-ok/20 text-ok hover:bg-ok/30"
              icon={<Play size={14} />}
            >
              启动
            </Btn>
            <Btn
              onClick={() => run(serverStop)}
              disabled={busy || !canStop}
              cls="bg-err/20 text-err hover:bg-err/30"
              icon={<Square size={14} />}
            >
              停止
            </Btn>
            <Btn
              onClick={() => run(serverRestart)}
              disabled={busy || !canStop}
              cls="bg-accent/20 text-accent hover:bg-accent/30"
              icon={<RotateCw size={14} />}
            >
              重启
            </Btn>
            <div className="ml-auto flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => dashboardOpen().catch((e) => setToast(String(e)))}
                disabled={!online}
                title={online ? "打开官方 Dashboard 窗口" : "服务在线后可用"}
                className="flex items-center gap-1 rounded bg-ink-800 px-2 py-1.5 text-[11px] text-slate-300 hover:bg-ink-700 disabled:cursor-not-allowed disabled:opacity-35"
              >
                <ExternalLink size={12} /> Dashboard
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

          {toast && (
            <div className="mt-2.5 rounded bg-err/10 px-3 py-1.5 text-xs text-err">
              {toast}
            </div>
          )}

          {/* 当前模型信息标签（量化 / 精度 / 上下文 / 分层 / 草稿） */}
          {(() => {
            const kvTargetPath =
              kvDraft?.model_path || activePath || "";
            const infoPath =
              engineMode === "kvmem" ? kvTargetPath : activePath;
            const info = localModels.find((m) => m.path === infoPath);
            const fmtCtx = (raw: string | number | undefined) => {
              const n = Number(raw);
              if (!Number.isFinite(n) || n <= 0) return "—";
              return n >= 1024 ? `${Math.round(n / 1024)}K (${fmtNum(n)})` : fmtNum(n);
            };
            const isKvmemOnQwen4 =
              engineMode === "kvmem" &&
              (info?.architecture === "qwen4exp" ||
                infoPath.toLowerCase().includes("qwen4"));
            const gpu0 = gpus[0];
            const vramFree = gpu0 ? gpu0.vram_total - gpu0.vram_used : null;
            const vramOk = vramFree == null || vramFree >= 13 * 1024 ** 3 || online;
            const ramOk = !sys || sys.mem_available >= 2.5 * 1024 ** 3 || online;

            const liveModelId = online
              ? (diag?.models as { data?: Array<{ id?: string }> } | null)?.data?.[0]?.id
              : undefined;
            const titleModel =
              displayModelName(info?.name || infoPath) ||
              (engineMode === "kvmem"
                ? kvDraft?.model_name || "未选模型"
                : activeSlot || "未配置模型");
            const badgeSlot =
              engineMode === "kvmem"
                ? liveModelId || kvDraft?.model_name || "kvmem"
                : liveModelId || activeSlot || "";
            return (
              <div className="mt-3 space-y-2 border-t border-ink-800 pt-2.5 text-[11px]">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-mono font-semibold text-slate-100" title={infoPath}>
                    {titleModel}
                  </span>
                  {badgeSlot && (
                    <span className="rounded bg-ink-800 px-1.5 py-0.5 font-mono text-[10px] text-slate-400">
                      {engineMode === "kvmem" ? `KVMem · ${badgeSlot}` : `槽位 ${badgeSlot}`}
                    </span>
                  )}
                  {info?.architecture && (
                    <InfoChip text={info.architecture} tone="accent" />
                  )}
                  {info?.source_quant && (
                    <InfoChip text={info.source_quant} />
                  )}
                  {engineMode === "kvmem" ? (
                    <>
                      <InfoChip
                        text={`KV ${kvDraft?.kv_cache_dtype ?? "bf16"} / State ${kvDraft?.state_cache_dtype ?? "f16"}`}
                        tone="ok"
                      />
                      <InfoChip
                        text={`上下文 ${fmtCtx(kvDraft?.max_model_len)}`}
                      />
                      <InfoChip
                        text={kvDraft?.ssd_enabled ? "RAM+SSD" : `RAM ${fmtBytes((kvDraft?.host_mib ?? 0) * 1048576)}`}
                      />
                      <InfoChip
                        text={
                          kvDraft?.drafter === "off"
                            ? "无草稿"
                            : `${kvDraft?.drafter ?? "dflash2"}×${kvDraft?.speculative_tokens ?? 7}`
                        }
                      />
                    </>
                  ) : (
                    <>
                      <InfoChip
                        text={`KV ${activeFields["kv-cache-dtype"] || "bf16"} / State ${activeFields["state-cache-dtype"] || "f32"}`}
                        tone="ok"
                      />
                      <InfoChip
                        text={`上下文 ${fmtCtx(activeFields["max-model-len"] || info?.n_ctx_train || undefined)}`}
                      />
                      {activeFields["placement"] && (
                        <InfoChip text={activeFields["placement"]} />
                      )}
                      {activeFields["ngram-placement"] && (
                        <InfoChip text={`ngram:${activeFields["ngram-placement"]}`} />
                      )}
                      {info?.draft_arch && (
                        <InfoChip
                          text={`${info.draft_arch.replace("DraftModel", "")}${info.draft_block_size ? `×${info.draft_block_size}` : ""}${activeFields["draft-window"] === "adaptive" ? " adaptive" : ""}`}
                        />
                      )}
                      {info?.has_vision && activeFields["mm-max-patches"] !== "0" && (
                        <InfoChip text="视觉" />
                      )}
                    </>
                  )}
                </div>

                {isKvmemOnQwen4 && (
                  <div className="rounded bg-warn/10 px-2 py-1 text-[10px] text-warn">
                    提示：当前 KVMem 引擎（radiance 2.2.0）仅支持 Qwen3.5/3.8，不支持 Qwen4；请切回「标准」模式或更换模型。
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-3 text-[10px] text-slate-400">
                  {vramFree != null && (
                    <span className="flex items-center gap-1">
                      <span
                        className={`inline-block h-1.5 w-1.5 rounded-full ${
                          vramOk ? "bg-ok" : "bg-warn"
                        }`}
                      />
                      {online
                        ? `显存已用 ${fmtBytes(gpu0!.vram_used)}`
                        : `显存空闲 ${fmtBytes(vramFree)}`}
                    </span>
                  )}
                  {sys && (
                    <button
                      type="button"
                      onClick={() => onNavigate?.("tune")}
                      className="flex items-center gap-1 hover:text-slate-200"
                      title="点击前往调优诊断页查看或清理内存"
                    >
                      <span
                        className={`inline-block h-1.5 w-1.5 rounded-full ${
                          ramOk ? "bg-ok" : "bg-warn"
                        }`}
                      />
                      内存可用 {fmtBytes(sys.mem_available)}
                    </button>
                  )}
                  <span className="flex items-center gap-1">
                    <span
                      className={`inline-block h-1.5 w-1.5 rounded-full ${
                        (tuneInfo?.total_rows ?? 0) > 0 ? "bg-ok" : "bg-warn"
                      }`}
                    />
                    调优表 {tuneInfo?.total_rows ?? 0} 条
                  </span>
                  <span
                    className="ml-auto flex cursor-help items-center gap-1 text-slate-600"
                    title="停止 = SIGTERM 优雅退出（30s 后 SIGKILL）；启动前自动 --check 校验配置，与外部 radiance / radiance-kvmem-server 互斥。"
                  >
                    <Info size={11} /> 优雅退出
                  </span>
                </div>
              </div>
            );
          })()}
        </div>
      </div>

      {engineMode === "kvmem" && kvDraft && (
        <div className="shrink-0 rounded-lg border border-accent/30 bg-ink-900 p-3">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2 text-xs font-semibold text-slate-200">
              <Zap size={13} className="text-accent" /> KVMem 256K 参数
              <span
                className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                  kvDraft.ssd_enabled
                    ? "bg-warn/20 text-warn"
                    : "bg-ok/15 text-ok"
                }`}
              >
                {kvDraft.ssd_enabled ? "SSD 溢出已开启" : "纯显存 + RAM（无 SSD 写入）"}
              </span>
              {kvDraft.model_path && (() => {
                const km = localModels.find((m) => m.path === kvDraft.model_path);
                const ok = isKvmemModelSupported(km?.architecture, kvDraft.model_path);
                return (
                  <span
                    className={`rounded px-1.5 py-0.5 font-mono text-[10px] font-normal ${
                      ok ? "bg-ink-800 text-slate-300" : "bg-err/15 text-err"
                    }`}
                    title={kvDraft.model_path}
                  >
                    绑定: {baseName(kvDraft.model_path)}
                    {!ok ? "（架构不兼容）" : ""}
                  </span>
                );
              })()}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {kvDirty && (
                <span className="rounded bg-warn/20 px-1.5 py-0.5 text-[10px] font-medium text-warn">
                  未保存（重启后生效）
                </span>
              )}
              {kvSavedMsg && !kvDirty && (
                <span className="text-[11px] text-ok">{kvSavedMsg}</span>
              )}
              <button
                type="button"
                onClick={() =>
                  setKvDraft({
                    ...kvDraft,
                    max_batched_tokens: 256,
                    state_cache_dtype: "f16",
                    budget_tokens: 13312,
                    replay_tokens: 4096,
                    host_mib: 3584,
                    kv_cache_dtype: "bf16",
                    drafter: "dflash2",
                    ssd_enabled: false,
                  })
                }
                className="rounded bg-ink-800 px-2 py-1 text-[10px] text-slate-300 hover:bg-ink-700"
                title="RX 9070 XT 16GB + 15GB RAM 实测最大纯显存 KV（18,176 槽位，无 SSD 写入）"
              >
                推荐 f16
              </button>
              <button
                type="button"
                onClick={() =>
                  setKvDraft({
                    ...kvDraft,
                    max_batched_tokens: 256,
                    state_cache_dtype: "f32",
                    budget_tokens: 11264,
                    replay_tokens: 4096,
                    host_mib: 3584,
                    kv_cache_dtype: "bf16",
                    drafter: "dflash2",
                    ssd_enabled: false,
                  })
                }
                className="rounded bg-ink-800 px-2 py-1 text-[10px] text-slate-300 hover:bg-ink-700"
                title="无损 recurrent state（16,128 槽位，解码最快，无 SSD 写入）"
              >
                无损 f32
              </button>
              <button
                type="button"
                onClick={() =>
                  setKvDraft({
                    ...kvDraft,
                    max_batched_tokens: 512,
                    state_cache_dtype: "f16",
                    budget_tokens: 12288,
                    replay_tokens: 4096,
                    host_mib: 3584,
                    kv_cache_dtype: "bf16",
                    drafter: "dflash2",
                    ssd_enabled: false,
                  })
                }
                className="rounded bg-ink-800 px-2 py-1 text-[10px] text-slate-300 hover:bg-ink-700"
                title="Prefill 吞吐更高（17,664 槽位，无 SSD 写入）"
              >
                高吞吐 512
              </button>
              <button
                onClick={saveKvmem}
                disabled={busy}
                className={`flex items-center gap-1 rounded px-2.5 py-1 text-[11px] font-medium transition-colors disabled:opacity-40 ${
                  kvDirty
                    ? "bg-accent text-white hover:bg-accent/90"
                    : "bg-accent/20 text-accent hover:bg-accent/30"
                }`}
              >
                <Save size={11} /> {kvDirty ? "保存更改" : "保存 KVMem 配置"}
              </button>
            </div>
          </div>
          {sys && sys.mem_available < (kvDraft.host_mib + 2500) * 1024 * 1024 && (
            <div className="mb-2 flex items-center justify-between gap-2 rounded bg-warn/10 px-2.5 py-1.5 text-[11px] text-warn">
              <span>
                当前可用内存仅 {fmtBytes(sys.mem_available)}，建议先清理内存或调低 RAM 池后再启动纯内存 KVMem。
              </span>
              {onNavigate && (
                <button
                  onClick={() => onNavigate("tune")}
                  className="shrink-0 font-medium underline hover:text-amber-200"
                >
                  去检测清理 →
                </button>
              )}
            </div>
          )}

          <div className="grid grid-cols-2 gap-2.5 text-[11px] sm:grid-cols-4 lg:grid-cols-8">
            <div className="flex flex-col gap-0.5 lg:col-span-2">
              <span className="text-[10px] text-slate-500">逻辑上下文</span>
              <NumberInput
                value={kvDraft.max_model_len}
                step={8192}
                min={8192}
                onChange={(v) => setKvDraft({ ...kvDraft, max_model_len: v })}
                quickValues={[
                  { label: "64K", value: 65536 },
                  { label: "128K", value: 131072 },
                  { label: "256K", value: 262144 },
                ]}
              />
            </div>
            <div className="flex flex-col gap-0.5">
              <span className="text-[10px] text-slate-500">显存 KV 预算</span>
              <NumberInput
                value={kvDraft.budget_tokens}
                step={512}
                min={1024}
                onChange={(v) => setKvDraft({ ...kvDraft, budget_tokens: v })}
              />
            </div>
            <div className="flex flex-col gap-0.5">
              <span className="text-[10px] text-slate-500">生成预留</span>
              <NumberInput
                value={kvDraft.replay_tokens}
                step={512}
                min={512}
                onChange={(v) => setKvDraft({ ...kvDraft, replay_tokens: v })}
              />
            </div>
            <div className="flex flex-col gap-0.5">
              <span className="text-[10px] text-slate-500">RAM 池 (MiB)</span>
              <NumberInput
                value={kvDraft.host_mib}
                step={256}
                min={0}
                onChange={(v) => setKvDraft({ ...kvDraft, host_mib: v })}
                quickValues={[
                  { label: "2G", value: 2048 },
                  { label: "3.5G", value: 3584 },
                  { label: "6G", value: 6144 },
                ]}
              />
            </div>
            <div className="flex flex-col gap-0.5">
              <span className="text-[10px] text-slate-500">Prefill 块</span>
              <NumberInput
                value={kvDraft.max_batched_tokens}
                step={128}
                min={64}
                onChange={(v) =>
                  setKvDraft({ ...kvDraft, max_batched_tokens: v })
                }
                quickValues={[
                  { label: "256", value: 256 },
                  { label: "512", value: 512 },
                ]}
              />
            </div>
            <div className="flex flex-col gap-0.5">
              <span className="text-[10px] text-slate-500">端口</span>
              <NumberInput
                value={kvDraft.port}
                step={1}
                min={1024}
                max={65535}
                onChange={(v) => setKvDraft({ ...kvDraft, port: v })}
              />
            </div>
            <div className="flex flex-col gap-2">
              <div className="flex flex-col gap-0.5">
                <span className="text-[10px] text-slate-500">State 精度</span>
                <Select
                  size="xs"
                  value={kvDraft.state_cache_dtype}
                  onChange={(v) =>
                    setKvDraft({ ...kvDraft, state_cache_dtype: v })
                  }
                  options={[
                    { value: "f32", label: "f32 (无损)" },
                    { value: "f16", label: "f16 (省显存)" },
                  ]}
                />
              </div>
              <div className="flex flex-col gap-0.5">
                <span className="text-[10px] text-slate-500">草稿加速</span>
                <Select
                  size="xs"
                  value={kvDraft.drafter}
                  onChange={(v) => setKvDraft({ ...kvDraft, drafter: v })}
                  options={[
                    { value: "dflash2", label: "dflash2 ×7" },
                    { value: "off", label: "关闭" },
                  ]}
                />
              </div>
            </div>
          </div>

          <div className="mt-2.5 flex flex-wrap items-center gap-3 border-t border-ink-800 pt-2 text-[11px]">
            <Toggle
              checked={kvDraft.ssd_enabled}
              onChange={(checked) =>
                setKvDraft({ ...kvDraft, ssd_enabled: checked })
              }
              label="启用 SSD 溢出（默认关闭）"
            />
            {kvDraft.ssd_enabled && (
              <>
                <div className="flex min-w-[220px] flex-1 items-center gap-1">
                  <input
                    value={kvDraft.ssd_path}
                    onChange={(e) =>
                      setKvDraft({ ...kvDraft, ssd_path: e.target.value })
                    }
                    placeholder="SSD 缓存目录"
                    className="min-w-0 flex-1 rounded border border-ink-700 bg-[#070b12] px-2 py-1 font-mono text-[11px] text-slate-200 outline-none"
                  />
                  <button
                    type="button"
                    onClick={async () => {
                      const d = await modelPickDir(kvDraft.ssd_path).catch(
                        () => null,
                      );
                      if (d) setKvDraft({ ...kvDraft, ssd_path: d });
                    }}
                    className="flex items-center gap-1 rounded bg-ink-800 px-2 py-1 text-[11px] text-slate-300 hover:bg-ink-700"
                  >
                    <FolderOpen size={11} /> 目录…
                  </button>
                </div>
                <div className="flex items-center gap-1.5 text-slate-400">
                  <span>上限 (MiB)</span>
                  <NumberInput
                    value={kvDraft.ssd_mib}
                    step={1024}
                    min={1024}
                    onChange={(v) =>
                      setKvDraft({ ...kvDraft, ssd_mib: v })
                    }
                    className="w-28"
                  />
                </div>
              </>
            )}
            <span className="ml-auto text-[10px] text-slate-500">
              KV 精度固定 <code className="text-slate-400">bf16</code>（当前 qwen35_w8a8 暂不支持 i8）
            </span>
          </div>
        </div>
      )}

      {/* 模型快捷切换 + 实时硬件 & VRAM 预算 */}
      <div className="grid shrink-0 grid-cols-1 gap-3 lg:grid-cols-3">
        {(() => {
          const cardPath =
            engineMode === "kvmem"
              ? kvDraft?.model_path || activePath
              : activePath;
          const cardOptions = [
            ...(cardPath && !localModels.some((m) => m.path === cardPath)
              ? [
                  {
                    value: cardPath,
                    label: displayModelName(cardPath),
                    badge: "当前",
                  },
                ]
              : []),
            ...localModels.map((m) => {
              const kvOk = isKvmemModelSupported(m.architecture, m.path);
              const needSwitchStd = engineMode === "kvmem" && !kvOk;
              return {
                value: m.path,
                label: displayModelName(m.name),
                sublabel: `${fmtBytes(m.file_size)}${m.architecture ? ` · ${m.architecture}` : ""}${m.size_ok ? "" : " · 不完整"}${needSwitchStd ? " · 选择后可一键切回标准模式" : ""}`,
                badge: needSwitchStd
                  ? "切至标准"
                  : m.path === cardPath
                    ? "当前"
                    : undefined,
              };
            }),
          ];
          const pickedInfo = localModels.find((m) => m.path === selectedModel);
          const pickedNeedsStd =
            engineMode === "kvmem" &&
            Boolean(selectedModel) &&
            !isKvmemModelSupported(pickedInfo?.architecture, selectedModel);
          return (
            <div className="rounded-lg border border-ink-800 bg-ink-900 p-3">
              <div className="mb-2 flex items-center justify-between text-[11px] font-medium text-slate-400">
                <span className="flex items-center gap-1.5">
                  <HardDrive size={12} className="text-accent" /> 当前模型
                  <span
                    className={`rounded px-1.5 py-0.5 font-mono text-[10px] ${
                      engineMode === "kvmem"
                        ? "bg-accent/15 text-accent"
                        : "bg-ink-800 text-slate-300"
                    }`}
                  >
                    {engineMode === "kvmem"
                      ? `KVMem · ${kvDraft?.model_name || "kvmem"}`
                      : activeSlot || "standard"}
                  </span>
                </span>
                {onNavigate && (
                  <button
                    onClick={() => onNavigate("models")}
                    className="text-[10px] text-accent hover:underline"
                  >
                    管理模型库 →
                  </button>
                )}
              </div>
              <div className="flex gap-1.5">
                <Select
                  size="xs"
                  value={selectedModel}
                  onChange={setSelectedModel}
                  options={cardOptions}
                  placeholder="选择模型…"
                  className="min-w-0 flex-1"
                />
                <button
                  onClick={quickSwitch}
                  disabled={busy || !selectedModel || selectedModel === cardPath}
                  className={`shrink-0 rounded px-2.5 py-1 text-[11px] font-medium disabled:opacity-40 ${
                    pickedNeedsStd
                      ? "bg-warn/20 text-warn hover:bg-warn/30"
                      : "bg-accent/20 text-accent hover:bg-accent/30"
                  }`}
                >
                  {pickedNeedsStd ? "切标准启动" : "切换重启"}
                </button>
              </div>
              {cardPath && (
                <div
                  className="mt-1.5 truncate font-mono text-[10px] text-slate-500"
                  title={cardPath}
                >
                  {cardPath}
                </div>
              )}
            </div>
          );
        })()}

        <div className="rounded-lg border border-ink-800 bg-ink-900 p-3">
          <div className="mb-2 flex items-center gap-1.5 text-[11px] font-medium text-slate-400">
            <Cpu size={12} className="text-ok" /> 硬件实时状态
          </div>
          <div className="space-y-1 font-mono text-[11px]">
            {gpus.length === 0 ? (
              <div className="text-slate-500">未检测到 AMD GPU</div>
            ) : (
              gpus.slice(0, 2).map((g) => (
                <div key={g.index} className="flex items-center justify-between gap-2 text-slate-300">
                  <span className="truncate">
                    GPU{g.index} {g.gfx ?? ""}{g.mocked ? " [Mock]" : ""}
                  </span>
                  <span className="shrink-0 text-slate-400">
                    {fmtBytes(g.vram_used)}/{fmtBytes(g.vram_total)}
                    {g.temp_c != null ? ` · ${g.temp_c.toFixed(0)}°C` : ""}
                    {g.power_w != null ? ` · ${g.power_w.toFixed(0)}W` : ""}
                  </span>
                </div>
              ))
            )}
            {sys && (
              <div className="flex items-center justify-between gap-2 text-slate-400">
                <span>RAM / EPP</span>
                <span>
                  {fmtBytes(sys.mem_available)} 可用 / {fmtBytes(sys.mem_total)} ·{" "}
                  <span
                    className={
                      sys.cpu_epp === "performance" ? "text-ok" : "text-warn"
                    }
                  >
                    {sys.cpu_epp ?? sys.cpu_governor ?? "—"}
                  </span>
                </span>
              </div>
            )}
          </div>
        </div>

        <div className="rounded-lg border border-ink-800 bg-ink-900 p-3">
          <div className="mb-1 flex items-center justify-between text-[11px] font-medium text-slate-400">
            <span>实际可用 KV Tokens</span>
            {onNavigate && (
              <button
                onClick={() => onNavigate("tune")}
                className="text-[10px] text-accent hover:underline"
              >
                调优诊断 →
              </button>
            )}
          </div>
          {diag?.vram ? (
            <>
              <div className="font-mono text-xl font-bold leading-tight text-ok">
                {diag.vram.kv_tokens != null
                  ? fmtNum(diag.vram.kv_tokens)
                  : "—"}
                <span className="ml-1 text-[10px] font-normal text-slate-500">
                  tokens
                </span>
              </div>
              <div className="mt-1.5 flex h-2 overflow-hidden rounded bg-ink-800">
                {diag.vram.segments.map((seg) => {
                  const total =
                    diag.vram!.total_bytes > 0
                      ? diag.vram!.total_bytes
                      : diag.vram!.segments.reduce((s, x) => s + x.bytes, 0);
                  const pct = total > 0 ? (seg.bytes / total) * 100 : 0;
                  return (
                    <div
                      key={seg.label}
                      style={{ width: `${pct}%`, backgroundColor: seg.color }}
                      title={`${seg.label}: ${fmtBytes(seg.bytes)}`}
                      className="h-full"
                    />
                  );
                })}
              </div>
            </>
          ) : (
            <div className="mt-2 text-[11px] text-slate-500">
              {online ? "读取 /diagnostics 中…" : "启动服务后显示实测显存与 KV 上限"}
            </div>
          )}
        </div>
      </div>

      {/* 加载进度 */}
      {["starting", "loading"].includes(phase) && (
        <div className="shrink-0 rounded-lg border border-ink-800 bg-ink-900 px-4 py-3">
          <div className="mb-2 flex items-baseline justify-between gap-3 text-xs">
            <span className="font-medium text-slate-200">{progressTitle}</span>
            {progressDetail && (
              <span className="text-slate-400">{progressDetail}</span>
            )}
          </div>
          <div className="h-2 overflow-hidden rounded bg-ink-700">
            <div
              className="h-full rounded bg-accent transition-[width] duration-300"
              style={{ width: `${progressPct}%` }}
            />
          </div>
        </div>
      )}

      {/* 日志 */}
      <div className="flex min-h-0 flex-1 flex-col rounded-lg border border-ink-800 bg-ink-900">
        <div className="flex items-center gap-2 border-b border-ink-800 px-3 py-2">
          <Terminal size={14} className="text-slate-500" />
          <span className="text-xs font-medium text-slate-400">
            日志 · 最近 {lines.length} 行（上限 {MAX_LINES}）
          </span>
          <button
            onClick={() => setLines([])}
            className="ml-auto flex items-center gap-1 rounded px-2 py-1 text-[11px] text-slate-500 hover:bg-ink-800 hover:text-slate-300"
          >
            <Trash2 size={12} /> 清空
          </button>
        </div>
        <div
          ref={boxRef}
          onScroll={onScroll}
          className="min-h-0 flex-1 overflow-auto bg-[#0a0e18] p-3"
        >
          {lines.length === 0 ? (
            <div className="text-xs text-slate-600">
              暂无日志。启动服务后，radiance 的 stdout/stderr 会实时显示在这里。
            </div>
          ) : (
            lines.map((l, i) => (
              <div
                key={i}
                className={`log-line ${LEVEL_CLS[l.level] ?? "text-slate-300"}`}
              >
                <span className="text-slate-600">
                  {new Date(l.t).toLocaleTimeString("zh-CN", { hour12: false })}
                </span>{" "}
                {l.text}
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}

function InfoChip({
  text,
  tone,
}: {
  text: string;
  tone?: "accent" | "ok";
}) {
  const cls =
    tone === "accent"
      ? "bg-accent/15 text-accent"
      : tone === "ok"
        ? "bg-ok/15 text-ok"
        : "bg-ink-800 text-slate-300";
  return (
    <span className={`rounded px-1.5 py-0.5 font-mono text-[10px] ${cls}`}>
      {text}
    </span>
  );
}

function Row({
  k,
  v,
  mono,
  cls,
}: {
  k: string;
  v: string;
  mono?: boolean;
  cls?: string;
}) {
  return (
    <div className="flex gap-2">
      <dt className="w-12 shrink-0 text-slate-500">{k}</dt>
      <dd
        className={`min-w-0 break-all ${cls ?? "text-slate-200"} ${
          mono ? "font-mono text-xs" : ""
        }`}
      >
        {v}
      </dd>
    </div>
  );
}

function Btn({
  children,
  onClick,
  disabled,
  cls,
  icon,
}: {
  children: React.ReactNode;
  onClick: () => void;
  disabled?: boolean;
  cls: string;
  icon: React.ReactNode;
}) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      className={`flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${cls}`}
    >
      {icon}
      {children}
    </button>
  );
}
