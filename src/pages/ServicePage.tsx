import { useEffect, useRef, useState } from "react";
import {
  Play,
  RotateCw,
  Square,
  Terminal,
  Trash2,
} from "lucide-react";
import {
  onLoadProgress,
  onLogLine,
  serverRestart,
  serverStart,
  serverStop,
  type HealthPayload,
  type LoadProgress,
  type LogLine,
  type ServerStatus,
} from "../lib/ipc";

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
}: {
  status: ServerStatus | null;
  health: HealthPayload | null;
}) {
  const [lines, setLines] = useState<LogLine[]>([]);
  const [progress, setProgress] = useState<LoadProgress | null>(null);
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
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

  const phase = status?.phase ?? "offline";
  useEffect(() => {
    if (!["starting", "loading"].includes(phase)) setProgress(null);
  }, [phase]);

  const canStop = ["starting", "loading", "running"].includes(phase);
  const canStart = ["offline", "failed", "stopping"].includes(phase);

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
          <div className="mb-3 text-xs font-medium uppercase tracking-wider text-slate-500">
            控制
          </div>
          <div className="flex flex-wrap gap-2">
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
          </div>
          {toast && (
            <div className="mt-3 rounded bg-err/10 px-3 py-2 text-xs text-err">
              {toast}
            </div>
          )}
          <p className="mt-3 text-[11px] leading-relaxed text-slate-500">
            停止 = SIGTERM 优雅退出（30s 后 SIGKILL）。启动前自动{" "}
            <code className="text-slate-400">--check</code> 校验配置，并与其他来源的 radiance
            进程（如 start-radiance.sh）互斥。
          </p>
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
