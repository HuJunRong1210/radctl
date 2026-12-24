import { ExternalLink, XCircle, LayoutDashboard } from "lucide-react";
import {
  dashboardClose,
  dashboardOpen,
  dashboardOpened,
} from "../lib/ipc";
import { useEffect, useState } from "react";

export default function DashboardPage({ online }: { online: boolean }) {
  const [opened, setOpened] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // 外部关掉窗口时同步状态
  const sync = async () => {
    setOpened(await dashboardOpened().catch(() => false));
  };

  useEffect(() => {
    sync();
  }, []);

  const open = async () => {
    setBusy(true);
    setErr(null);
    try {
      await dashboardOpen();
      setOpened(true);
    } catch (e) {
      setErr(String(e));
    } finally {
      setBusy(false);
    }
  };

  const close = async () => {
    setBusy(true);
    try {
      await dashboardClose();
      setOpened(false);
    } catch (e) {
      setErr(String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex h-full flex-col items-center justify-center gap-4 p-8">
      <LayoutDashboard size={48} className="text-ink-600" />
      <h2 className="text-lg font-semibold text-slate-200">官方 Dashboard</h2>
      <p className="max-w-md text-center text-sm leading-relaxed text-slate-500">
        radiance 自带的实时监控页（GPU 显存/功耗、会话、历史、诊断）在独立窗口中打开，
        与主窗口互不影响。窗口状态：
        <span className="ml-1 font-medium text-slate-300">
          {opened ? "已打开" : "未打开"}
        </span>
      </p>
      <div className="flex gap-2">
        <button
          onClick={open}
          disabled={busy || !online}
          title={!online ? "radiance 不在线，先启动服务" : ""}
          className="flex items-center gap-2 rounded-md bg-accent/20 px-4 py-2 text-sm font-medium text-accent transition-colors hover:bg-accent/30 disabled:cursor-not-allowed disabled:opacity-40"
        >
          <ExternalLink size={14} />
          打开 Dashboard
        </button>
        <button
          onClick={close}
          disabled={busy || !opened}
          className="flex items-center gap-2 rounded-md bg-ink-700 px-4 py-2 text-sm font-medium text-slate-300 transition-colors hover:bg-ink-600 disabled:cursor-not-allowed disabled:opacity-40"
        >
          <XCircle size={14} />
          关闭窗口
        </button>
      </div>
      {err && (
        <div className="max-w-md rounded bg-err/10 px-3 py-2 text-xs text-err">
          {err}
        </div>
      )}
      <button
        onClick={sync}
        className="text-[11px] text-slate-600 underline-offset-2 hover:text-slate-400 hover:underline"
      >
        同步窗口状态
      </button>
    </div>
  );
}
