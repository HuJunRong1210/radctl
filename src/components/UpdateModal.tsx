import { useEffect, useState } from "react";
import {
  CheckCircle2,
  Download,
  ExternalLink,
  RefreshCw,
  X,
  XCircle,
} from "lucide-react";
import {
  appApplyUpdate,
  appCheckUpdate,
  engineStatuses,
  onUpdateProgress,
  openExternalUrl,
  type EngineStatus,
  type UpdateCheckResult,
  type UpdateProgress,
} from "../lib/ipc";
import { fmtBytes } from "../lib/format";
import { useToast } from "./Toast";

export default function UpdateModal({
  initialUpdate,
  onUpdateResult,
  onOpenOnboarding,
  onClose,
}: {
  initialUpdate: UpdateCheckResult | null;
  onUpdateResult: (r: UpdateCheckResult) => void;
  onOpenOnboarding?: () => void;
  onClose: () => void;
}) {
  const gToast = useToast();
  const [update, setUpdate] = useState<UpdateCheckResult | null>(initialUpdate);
  const [engines, setEngines] = useState<EngineStatus[]>([]);
  const [checking, setChecking] = useState(false);
  const [updating, setUpdating] = useState(false);
  const [progress, setProgress] = useState<UpdateProgress | null>(null);
  const [doneMsg, setDoneMsg] = useState<string | null>(null);
  const [errMsg, setErrMsg] = useState<string | null>(null);

  const runCheck = async () => {
    setChecking(true);
    setErrMsg(null);
    try {
      const [u, es] = await Promise.all([
        appCheckUpdate(),
        engineStatuses().catch(() => [] as EngineStatus[]),
      ]);
      setUpdate(u);
      onUpdateResult(u);
      setEngines(es);
    } catch (e) {
      setErrMsg(String(e));
    } finally {
      setChecking(false);
    }
  };

  useEffect(() => {
    engineStatuses().then(setEngines).catch(() => {});
    if (!initialUpdate) {
      runCheck();
    }
    let un: (() => void) | undefined;
    onUpdateProgress((p) => {
      setProgress(p);
    })
      .then((f) => {
        un = f;
      })
      .catch(() => {});
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !updating) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      un?.();
      window.removeEventListener("keydown", onKey);
    };
  }, []);

  const applyUpdate = async () => {
    if (!update?.asset_url) return;
    setUpdating(true);
    setErrMsg(null);
    setDoneMsg(null);
    setProgress({ phase: "downloading", downloaded: 0, total: update.asset_size ?? 0, message: null });
    try {
      const msg = await appApplyUpdate(update.asset_url, update.sha256_url);
      setDoneMsg(msg);
      gToast.ok("更新已下载并完成 SHA-256 校验，重启 radctl 生效");
    } catch (e) {
      const s = String(e);
      setErrMsg(s);
      gToast.error(s);
    } finally {
      setUpdating(false);
    }
  };

  const openRelease = () => {
    const url =
      update?.release_url ||
      "https://github.com/HuJunRong1210/radctl/releases";
    openExternalUrl(url).catch((e) => gToast.error(String(e)));
  };

  const pct =
    progress && progress.total > 0
      ? Math.min(100, Math.round((progress.downloaded / progress.total) * 100))
      : 0;

  return (
    <div
      className="anim-fade-in fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !updating) onClose();
      }}
    >
      <div className="anim-modal-in flex max-h-[85vh] w-full max-w-xl flex-col overflow-hidden rounded-xl border border-ink-700 bg-ink-900 shadow-2xl shadow-black/70">
        {/* 标题栏 */}
        <div className="flex items-center justify-between border-b border-ink-800 px-4 py-3">
          <div className="flex items-center gap-2">
            <span className="text-sm font-semibold text-slate-100">
              版本更新与引擎状态
            </span>
            {update && (
              <span className="rounded bg-ink-800 px-1.5 py-0.5 font-mono text-[10px] text-slate-300">
                v{update.current_version}
              </span>
            )}
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={runCheck}
              disabled={checking || updating}
              className="flex items-center gap-1 rounded bg-ink-800 px-2.5 py-1 text-xs text-slate-300 hover:bg-ink-700 disabled:opacity-40"
            >
              <RefreshCw size={12} className={checking ? "animate-spin" : ""} />
              {checking ? "检查中…" : "重新检查"}
            </button>
            <button
              type="button"
              onClick={onClose}
              disabled={updating}
              className="rounded p-1 text-slate-400 hover:bg-ink-800 hover:text-slate-200 disabled:opacity-40"
              aria-label="关闭"
            >
              <X size={15} />
            </button>
          </div>
        </div>

        <div className="space-y-4 overflow-y-auto p-4 text-xs">
          {/* Section 1: radctl 本体更新 */}
          <section className="space-y-2.5 rounded-lg border border-ink-800 bg-surface-panel p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-semibold text-slate-200">radctl 本体</span>
              {checking && !update ? (
                <span className="text-[11px] text-slate-400">正在查询 GitHub Releases…</span>
              ) : update?.error ? (
                <span className="rounded bg-warn/15 px-1.5 py-0.5 text-[10px] text-warn">
                  检查失败
                </span>
              ) : update?.has_update ? (
                <span className="rounded bg-accent/20 px-1.5 py-0.5 font-mono text-[10px] font-medium text-accent">
                  发现新版本 v{update.latest_version}
                </span>
              ) : update?.latest_version ? (
                <span className="rounded bg-ok/15 px-1.5 py-0.5 font-mono text-[10px] text-ok">
                  已是最新 (v{update.latest_version})
                </span>
              ) : null}
            </div>

            {update?.error && (
              <div className="rounded bg-warn/10 px-2.5 py-1.5 text-[11px] text-warn">
                {update.error}
              </div>
            )}

            {update?.published_at && (
              <div className="text-[11px] text-slate-500">
                最新发布：{update.published_at.slice(0, 10)}
                {update.asset_size ? ` · 大小 ${fmtBytes(update.asset_size)}` : ""}
                {!update.is_appimage ? " · 当前为源码/非 AppImage 运行" : ""}
              </div>
            )}

            {update?.notes && (
              <pre className="max-h-40 overflow-y-auto whitespace-pre-wrap rounded border border-ink-800 bg-surface p-2.5 font-sans text-[11px] leading-relaxed text-slate-300">
                {update.notes}
              </pre>
            )}

            {progress && (
              <div className="space-y-1">
                <div className="flex items-center justify-between text-[11px] text-slate-400">
                  <span>
                    {progress.phase === "downloading"
                      ? `下载中… ${fmtBytes(progress.downloaded)}${progress.total > 0 ? ` / ${fmtBytes(progress.total)}` : ""}`
                      : progress.phase === "verifying"
                        ? "校验 SHA-256…"
                        : progress.phase === "installing"
                          ? "替换 AppImage…"
                          : "更新完成"}
                  </span>
                  {progress.total > 0 && (
                    <span className="font-mono text-slate-300">{pct}%</span>
                  )}
                </div>
                <div className="h-1.5 w-full overflow-hidden rounded bg-ink-800">
                  <div
                    className={`h-full rounded transition-[width] duration-150 ${
                      progress.phase === "done" ? "bg-ok" : "progress-shimmer bg-accent"
                    }`}
                    style={{ width: `${progress.total > 0 ? pct : 100}%` }}
                  />
                </div>
              </div>
            )}

            {doneMsg && (
              <div className="flex items-start gap-1.5 rounded bg-ok/10 px-2.5 py-2 text-[11px] text-ok">
                <CheckCircle2 size={14} className="mt-0.5 shrink-0" />
                <span>{doneMsg}</span>
              </div>
            )}

            {errMsg && (
              <div className="flex items-start gap-1.5 rounded bg-err/10 px-2.5 py-2 text-[11px] text-err">
                <XCircle size={14} className="mt-0.5 shrink-0" />
                <span className="break-all">{errMsg}</span>
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2 pt-1">
              {update?.has_update && update.is_appimage && update.asset_url && !doneMsg && (
                <button
                  type="button"
                  onClick={applyUpdate}
                  disabled={updating}
                  className="flex items-center gap-1.5 rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-white hover:bg-accent/90 disabled:opacity-45"
                >
                  <Download size={13} />
                  {updating ? "更新中…" : `下载并更新 v${update.latest_version}`}
                </button>
              )}
              <button
                type="button"
                onClick={openRelease}
                className="flex items-center gap-1.5 rounded-md bg-ink-800 px-3 py-1.5 text-xs text-slate-200 hover:bg-ink-700"
              >
                <ExternalLink size={13} /> 打开 Release 页面
              </button>
              {update?.has_update && !update.is_appimage && (
                <span className="text-[11px] text-slate-500">
                  非 AppImage 运行环境，请点击右侧打开 Release 下载或使用 git pull 更新。
                </span>
              )}
            </div>
          </section>

          {/* Section 2: 依赖引擎状态 */}
          <section className="space-y-2 rounded-lg border border-ink-800 bg-surface-panel p-3">
            <div className="font-semibold text-slate-200">依赖推理引擎状态</div>
            <div className="space-y-2">
              {engines.map((eng) => (
                <div
                  key={eng.key}
                  className="rounded border border-ink-800 bg-surface px-2.5 py-2"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      className={`inline-block h-2 w-2 rounded-full ${
                        eng.installed ? "bg-ok" : "bg-warn"
                      }`}
                    />
                    <span className="font-medium text-slate-200">{eng.label}</span>
                    {eng.version ? (
                      <span className="rounded bg-ink-800 px-1.5 py-0.5 font-mono text-[10px] text-slate-300">
                        {eng.version}
                      </span>
                    ) : (
                      <span
                        className={`rounded px-1.5 py-0.5 text-[10px] ${
                          eng.installed
                            ? "bg-ok/15 text-ok"
                            : "bg-warn/15 text-warn"
                        }`}
                      >
                        {eng.installed ? "已安装" : "未安装"}
                      </span>
                    )}
                    {eng.source_url && (
                      <button
                        type="button"
                        onClick={() =>
                          openExternalUrl(eng.source_url!).catch((e) =>
                            gToast.error(String(e)),
                          )
                        }
                        className="ml-auto flex items-center gap-0.5 text-[10px] text-accent hover:underline"
                        title={eng.source_url}
                      >
                        源仓库 <ExternalLink size={10} />
                      </button>
                    )}
                  </div>
                  {eng.path && (
                    <div
                      className="mt-1 truncate font-mono text-[10px] text-slate-500"
                      title={eng.path}
                    >
                      {eng.path}
                    </div>
                  )}
                  {eng.note && (
                    <div className="mt-0.5 text-[10px] text-slate-400">
                      {eng.note}
                    </div>
                  )}
                </div>
              ))}
              {engines.length === 0 && (
                <div className="text-[11px] text-slate-500">正在检测引擎…</div>
              )}
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-ink-800/80 pt-2 text-[10px] text-slate-500">
              <div className="flex flex-wrap items-center gap-2">
                <span>参考致谢：</span>
                <button
                  type="button"
                  onClick={() =>
                    openExternalUrl("https://github.com/AlexsJones/llmfit").catch(
                      (e) => gToast.error(String(e)),
                    )
                  }
                  className="text-slate-300 hover:text-accent hover:underline"
                >
                  llmfit ↗
                </button>
                <span className="text-ink-700">·</span>
                <button
                  type="button"
                  onClick={() =>
                    openExternalUrl("https://github.com/HuJunRong1210/radctl").catch(
                      (e) => gToast.error(String(e)),
                    )
                  }
                  className="text-slate-300 hover:text-accent hover:underline"
                >
                  radctl ↗
                </button>
              </div>
              {onOpenOnboarding && (
                <button
                  type="button"
                  onClick={onOpenOnboarding}
                  className="text-accent hover:underline"
                >
                  重跑依赖检测
                </button>
              )}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
