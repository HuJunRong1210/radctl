import { useEffect, useState } from "react";
import { Moon, Radio, Sun } from "lucide-react";
import {
  appCheckUpdate,
  appVersion,
  configLoad,
  getServerStatus,
  healthLast,
  onHealth,
  onLoadProgress,
  onServerState,
  onboardingCheck,
  runtimeDiagnostics,
  settingsLoad,
  type HealthPayload,
  type LoadProgress,
  type OnboardingCheck,
  type ServerStatus,
  type UpdateCheckResult,
} from "./lib/ipc";
import { extractForm } from "./lib/radyaml";
import { displayModelName, normalizeEngineMode } from "./lib/format";
import ServicePage from "./pages/ServicePage";
import ModelsPage from "./pages/ModelsPage";
import ConfigPage from "./pages/ConfigPage";
import TunePage from "./pages/TunePage";
import ConnectPage from "./pages/ConnectPage";
import UpdateModal from "./components/UpdateModal";
import OnboardingModal from "./components/OnboardingModal";

export type PageId = "service" | "models" | "config" | "tune" | "connect";

function loadProgressLabel(phase: string, p: LoadProgress | null): string {
  if (p?.kind === "done") return "模型已加载";
  if (p?.kind === "warming") return "预热中…";
  if (p?.frac != null) return `加载模型 ${Math.min(100, Math.round(p.frac * 100))}%`;
  return phase === "starting" ? "启动中…" : "加载模型…";
}

const PHASE_LABEL: Record<string, { text: string; cls: string }> = {
  offline: { text: "离线", cls: "bg-ink-700 text-ink-300" },
  starting: { text: "启动中", cls: "bg-accent/20 text-accent" },
  loading: { text: "加载模型", cls: "bg-warn/20 text-warn" },
  running: { text: "运行中", cls: "bg-ok/20 text-ok" },
  stopping: { text: "停止中", cls: "bg-warn/20 text-warn" },
  failed: { text: "失败", cls: "bg-err/20 text-err" },
};

export default function App() {
  const [page, setPage] = useState<PageId>("service");
  const [theme, setTheme] = useState<"light" | "dark">(
    () => (localStorage.getItem("radctl-theme") === "dark" ? "dark" : "light"),
  );
  const [status, setStatus] = useState<ServerStatus | null>(null);
  const [health, setHealth] = useState<HealthPayload | null>(null);
  const [loadProgress, setLoadProgress] = useState<LoadProgress | null>(null);
  const [headerModel, setHeaderModel] = useState<{ mode: "standard" | "llama"; label: string } | null>(null);
  const [modelTick, setModelTick] = useState(0);
  const [refreshSec, setRefreshSec] = useState(1);

  useEffect(() => {
    settingsLoad()
      .then((s) => setRefreshSec(s.refresh_interval_s ?? 1))
      .catch(() => {});
  }, []);

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    localStorage.setItem("radctl-theme", theme);
  }, [theme]);

  useEffect(() => {
    const running = ["starting", "loading", "running"].includes(status?.phase ?? "");
    document.documentElement.setAttribute("data-running", running ? "on" : "off");
  }, [status?.phase]);

  useEffect(() => {
    const onChanged = () => setModelTick((n) => n + 1);
    window.addEventListener("radctl-model-changed", onChanged);
    return () => window.removeEventListener("radctl-model-changed", onChanged);
  }, []);
  const [updateInfo, setUpdateInfo] = useState<UpdateCheckResult | null>(null);
  const [showUpdate, setShowUpdate] = useState(false);
  const [onboarding, setOnboarding] = useState<OnboardingCheck | null>(null);
  const [showOnboarding, setShowOnboarding] = useState(false);
  const [version, setVersion] = useState("");

  useEffect(() => {
    appVersion().then(setVersion).catch(() => {});
    onboardingCheck()
      .then((res) => {
        setOnboarding(res);
        if (res.should_show) setShowOnboarding(true);
      })
      .catch(() => {});
    const timer = window.setTimeout(() => {
      appCheckUpdate()
        .then((r) => {
          if (!r.error) setUpdateInfo(r);
        })
        .catch(() => {});
    }, 3000);
    return () => window.clearTimeout(timer);
  }, []);

  useEffect(() => {
    const inFlight = { current: false };
    const poll = () => {
      if (inFlight.current) return;
      inFlight.current = true;
      Promise.all([
        getServerStatus().then(setStatus).catch(() => {}),
        healthLast().then(setHealth).catch(() => {}),
      ]).finally(() => {
        inFlight.current = false;
      });
    };
    poll();
    const timer = setInterval(poll, refreshSec * 1000);
    const unsubs = [
      onServerState((s) => {
        setStatus(s);
        if (!["starting", "loading"].includes(s.phase)) setLoadProgress(null);
      }),
      onHealth(setHealth),
      onLoadProgress(setLoadProgress),
    ];
    return () => {
      clearInterval(timer);
      unsubs.forEach((p) =>
        p.then((f) => f()).catch(() => {}),
      );
    };
  }, [refreshSec]);

  const phase = status?.phase ?? "offline";
  const phaseInfo = PHASE_LABEL[phase] ?? PHASE_LABEL.offline;
  const online = health?.online ?? false;

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const s = await settingsLoad();
        const rawMode = status?.engine_mode ?? s.engine_mode;
        const mode = normalizeEngineMode(rawMode);
        let label = "";
        if (mode === "llama") {
          label = displayModelName(s.llama?.model_path) || s.llama?.model_name || "未选 GGUF";
        } else {
          const cfg = await configLoad().catch(() => null);
          const first = cfg ? extractForm(cfg.yaml).form?.models[0] : undefined;
          label = displayModelName(first?.fields["model"]) || first?.name || "";
        }
        if (!label && online) {
          const d = await runtimeDiagnostics().catch(() => null);
          const id = (d?.models as { data?: Array<{ id?: string }> } | null)?.data?.[0]?.id;
          if (id) label = id;
        }
        if (!label) label = "未配置模型";
        if (!cancelled) setHeaderModel({ mode, label });
      } catch {
        // ignore
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [online, status?.engine_mode, status?.phase, page, modelTick]);
  const loadPct =
    loadProgress?.frac != null
      ? Math.min(100, Math.round(loadProgress.frac * 100))
      : null;

  const nav: { id: PageId; label: string }[] = [
    { id: "service", label: "服务" },
    { id: "models", label: "模型库" },
    { id: "config", label: "配置" },
    { id: "tune", label: "调优诊断" },
    { id: "connect", label: "接入" },
  ];

  return (
    <div className="flex h-full bg-ink-950 text-slate-200">
      {/* 侧边栏 */}
      <aside className="flex w-44 shrink-0 flex-col border-r border-ink-800 bg-ink-900">
        <div className="px-4 py-4">
          <span className="text-sm font-semibold tracking-wide">radctl</span>
        </div>
        <nav className="flex flex-col gap-1 px-2">
          {nav.map(({ id, label }) => (
            <button
              key={id}
              onClick={() => setPage(id)}
              className={`rounded-md px-3 py-2 text-left text-sm transition-colors ${
                page === id
                  ? "bg-accent text-white"
                  : "text-slate-400 hover:bg-ink-800 hover:text-slate-200"
              }`}
            >
              {label}
            </button>
          ))}
        </nav>
        <div className="mt-auto border-t border-ink-800/80 px-3 py-2.5">
          <div className="mb-2 flex items-center justify-between">
            <span className="text-[11px] text-slate-400">{theme === "dark" ? "暗色" : "浅色"}</span>
            <button
              type="button"
              onClick={() => setTheme(theme === "dark" ? "light" : "dark")}
              title={theme === "dark" ? "切换到浅色主题" : "切换到暗色主题"}
              aria-label="切换主题"
              className="rounded bg-ink-800 p-1.5 text-slate-300 transition-colors hover:bg-ink-700 hover:text-slate-200"
            >
              {theme === "dark" ? <Sun size={14} /> : <Moon size={14} />}
            </button>
          </div>
          <div className="flex items-center justify-between gap-1">
            <span className="font-mono text-[11px] text-slate-400">
              {version ? `v${version}` : "…"}
            </span>
            <button
              type="button"
              onClick={() => setShowUpdate(true)}
              className="relative flex items-center gap-1 rounded bg-ink-800 px-2 py-0.5 text-[10px] text-slate-300 transition-colors hover:bg-ink-700 hover:text-slate-200"
              title={
                updateInfo?.has_update
                  ? `发现新版本 v${updateInfo.latest_version}`
                  : "检查更新与引擎状态"
              }
            >
              {updateInfo?.has_update && (
                <span className="pulse-dot-accent inline-block h-1.5 w-1.5 rounded-full bg-accent" />
              )}
              检查更新
            </button>
          </div>
        </div>
      </aside>

      {/* 主区域 */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* 顶栏状态条 */}
        <header className="flex h-12 shrink-0 items-center gap-3 border-b border-ink-800 bg-ink-900 px-4">
          <span className="text-sm font-medium text-slate-300">
            {nav.find((n) => n.id === page)?.label}
          </span>
          {headerModel && (
            <span
              className="hidden items-center gap-1.5 rounded border border-ink-700 bg-ink-800/70 px-2 py-0.5 font-mono text-[11px] text-slate-300 sm:flex"
              title={`${headerModel.mode === "llama" ? "llama-server" : "标准 · radiance"} · ${headerModel.label}`}
            >
              <span
                className={
                  headerModel.mode === "llama" ? "text-ok" : "text-slate-400"
                }
              >
                {headerModel.mode === "llama"
                    ? "llama"
                    : "标准"}
              </span>
              <span className="text-ink-600">·</span>
              <span className="max-w-[260px] truncate text-slate-200">
                {headerModel.label}
              </span>
            </span>
          )}
          <div className="ml-auto flex items-center gap-2">
            {status?.pid != null && (
              <span className="rounded bg-ink-800 px-2 py-0.5 text-[11px] text-slate-400">
                pid {status.pid}
              </span>
            )}
            {status && (
              <span
                className={`rounded px-2 py-0.5 text-[11px] font-medium ${phaseInfo.cls}`}
              >
                {phaseInfo.text}
              </span>
            )}
            {status && (phase === "starting" || phase === "loading") && (
              <span className="flex items-center gap-2 rounded bg-ink-800 px-2 py-0.5 text-[11px]">
                <span className="text-slate-300">
                  {loadProgressLabel(phase, loadProgress)}
                </span>
                {loadPct != null && (
                  <span className="h-1 w-14 overflow-hidden rounded bg-ink-600">
                    <span
                      className="progress-shimmer block h-full rounded-r bg-accent transition-[width] duration-300"
                      style={{ width: `${loadPct}%` }}
                    />
                  </span>
                )}
              </span>
            )}
            <span
              className={`flex items-center gap-1.5 rounded px-2 py-0.5 text-[11px] font-medium ${
                online
                  ? "bg-ok/20 text-ok"
                  : "bg-ink-700 text-slate-400"
              }`}
            >
              {online && (
                <span className="pulse-dot-ok inline-block h-1.5 w-1.5 rounded-full bg-ok" />
              )}
              <Radio size={12} className={online ? "text-ok" : ""} />
              {online
                ? `在线 ${status?.address ?? ""}`
                : `离线 ${status?.address ?? ""}`}
            </span>
          </div>
        </header>

        <main className="min-h-0 flex-1 overflow-auto">
          <div key={page} className="anim-page-in h-full">
            {page === "service" && (
              <ServicePage
                status={status}
                health={health}
                onNavigate={setPage}
              />
            )}
            {page === "models" && (
              <ModelsPage
                status={status}
                onGoConfig={() => setPage("config")}
              />
            )}
            {page === "config" && <ConfigPage />}
            {page === "tune" && <TunePage online={online} />}
            {page === "connect" && (
              <ConnectPage status={status} online={online} />
            )}
          </div>
        </main>
      </div>

      {showUpdate && (
        <UpdateModal
          initialUpdate={updateInfo}
          onUpdateResult={setUpdateInfo}
          onOpenOnboarding={() => {
            setShowUpdate(false);
            setShowOnboarding(true);
          }}
          onClose={() => setShowUpdate(false)}
        />
      )}

      {showOnboarding && (
        <OnboardingModal
          initialData={onboarding}
          onClose={() => setShowOnboarding(false)}
        />
      )}
    </div>
  );
}
