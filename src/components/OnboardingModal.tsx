import { useEffect, useState } from "react";
import {
  CheckCircle2,
  Copy,
  Cpu,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  X,
} from "lucide-react";
import {
  onboardingCheck,
  onboardingComplete,
  openExternalUrl,
  type OnboardingCheck,
} from "../lib/ipc";
import { fmtBytes } from "../lib/format";
import { useToast } from "./Toast";

export default function OnboardingModal({
  initialData,
  onClose,
}: {
  initialData: OnboardingCheck | null;
  onClose: () => void;
}) {
  const gToast = useToast();
  const [data, setData] = useState<OnboardingCheck | null>(initialData);
  const [loading, setLoading] = useState(!initialData);
  const [saving, setSaving] = useState(false);

  const refresh = async () => {
    setLoading(true);
    try {
      const next = await onboardingCheck();
      setData(next);
    } catch (e) {
      gToast.error(String(e));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!initialData) refresh();
  }, []);

  const copyCmd = (cmd: string) => {
    navigator.clipboard
      ?.writeText(cmd)
      .then(() => gToast.ok("已复制命令"))
      .catch((e) => gToast.error(String(e)));
  };

  const finish = async () => {
    setSaving(true);
    try {
      await onboardingComplete();
      onClose();
    } catch (e) {
      gToast.error(String(e));
      onClose();
    } finally {
      setSaving(false);
    }
  };

  const archOs = data?.is_arch_linux ?? false;
  const tips: Array<{ label: string; cmd: string }> = [];
  if (data) {
    if (!data.has_kfd_access) {
      tips.push({
        label: "开启 /dev/kfd GPU 访问权限（需重新登录生效）",
        cmd: 'sudo usermod -aG render,video "$USER"',
      });
    }
    const rad = data.engines.find((e) => e.key === "radiance");
    const llama = data.engines.find((e) => e.key === "llama");
    if (rad && !rad.installed && archOs) {
      tips.push({
        label: "安装 radiance（RDNA4 原生极速推理）",
        cmd: "yay -S radiance-inference",
      });
    }
    if (llama && !llama.installed && archOs) {
      tips.push({
        label: "安装 llama-server（全 AMD 显卡 GGUF 通用后端）",
        cmd: "yay -S llama.cpp-vulkan",
      });
    }
    if (!data.has_dialog && archOs) {
      tips.push({
        label: "可选：安装原生文件选择对话框",
        cmd: "sudo pacman -S --needed kdialog",
      });
    }
  }

  return (
    <div className="anim-fade-in fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4 backdrop-blur-sm">
      <div className="anim-modal-in flex max-h-[88vh] w-full max-w-xl flex-col overflow-hidden rounded-xl border border-ink-700 bg-ink-900 shadow-2xl shadow-black/70">
        <div className="flex items-center justify-between border-b border-ink-800 px-4 py-3">
          <div className="flex items-center gap-2">
            <Sparkles size={15} className="text-accent" />
            <span className="text-sm font-semibold text-slate-100">
              欢迎使用 radctl
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={refresh}
              disabled={loading}
              className="flex items-center gap-1 rounded bg-ink-800 px-2.5 py-1 text-xs text-slate-300 hover:bg-ink-700 disabled:opacity-40"
            >
              <RefreshCw size={12} className={loading ? "animate-spin" : ""} />
              重新检测
            </button>
            <button
              type="button"
              onClick={onClose}
              className="rounded p-1 text-slate-400 hover:bg-ink-800 hover:text-slate-200"
              aria-label="关闭（不标记完成，下次仍会弹出）"
              title="关闭（不标记完成）"
            >
              <X size={15} />
            </button>
          </div>
        </div>

        <div className="space-y-3 overflow-y-auto p-4 text-xs">
          {/* 三步上路 */}
          <section className="rounded-lg border border-accent/30 bg-accent/5 p-3">
            <div className="mb-2 font-semibold text-slate-200">快速上路 · 三步走</div>
            <ol className="space-y-1.5 text-[11px] text-slate-300">
              <li className="flex items-center gap-2">
                <span className="rounded bg-accent/20 px-1.5 py-0.5 font-mono text-accent">1</span>
                安装推理引擎：{data ? (data.engines.filter((e) => e.installed).length > 0 ? "已检测到引擎，可直接进入第 2 步。" : "下方未检测到引擎，请按「建议补齐的依赖」安装后再重新检测。") : "检测中…"}
              </li>
              <li className="flex items-center gap-2">
                <span className="rounded bg-accent/20 px-1.5 py-0.5 font-mono text-accent">2</span>
                在「模型库」选择或下载模型（.rad 适合 RDNA4，.gguf 适合全 AMD 显卡）。
              </li>
              <li className="flex items-center gap-2">
                <span className="rounded bg-accent/20 px-1.5 py-0.5 font-mono text-accent">3</span>
                回「服务」页点「启动」即可开始推理。
              </li>
            </ol>
          </section>

          {/* 硬件摘要 */}
          <section className="rounded-lg border border-ink-800 bg-surface-panel p-3">
            <div className="mb-2 flex items-center gap-1.5 font-semibold text-slate-200">
              <Cpu size={13} className="text-ok" /> 本机硬件识别
            </div>
            {data ? (
              <div className="space-y-1 font-mono text-[11px] text-slate-300">
                {data.gpus.length === 0 ? (
                  <div className="text-warn">未检测到 AMD GPU（/sys/class/drm）</div>
                ) : (
                  data.gpus.map((g) => (
                    <div key={g.index} className="flex flex-wrap items-center gap-1.5">
                      <span className="text-accent">GPU{g.index}</span>
                      <span>{g.name}</span>
                      {g.gfx && (
                        <span className="rounded bg-ink-800 px-1 py-0.5 text-[10px] text-slate-400">
                          {g.gfx}
                        </span>
                      )}
                      <span className="text-slate-400">
                        {g.is_apu
                          ? `统一内存 ${fmtBytes(g.vram_total + g.gtt_total)}`
                          : `VRAM ${fmtBytes(g.vram_total)}`}
                      </span>
                      {g.rebar_on && !g.is_apu && (
                        <span className="rounded bg-ok/15 px-1 py-0.5 text-[10px] text-ok">
                          ReBAR
                        </span>
                      )}
                    </div>
                  ))
                )}
                <div className="text-slate-400">
                  系统内存：{fmtBytes(data.mem_total)}（当前可用 {fmtBytes(data.mem_available)}）
                </div>
              </div>
            ) : (
              <div className="text-slate-500">正在检测硬件…</div>
            )}
          </section>

          {/* 系统依赖 & 引擎 */}
          <section className="rounded-lg border border-ink-800 bg-surface-panel p-3">
            <div className="mb-2 font-semibold text-slate-200">核心依赖与推理引擎</div>
            {data ? (
              <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                <CheckRow ok={data.has_kfd_access} label="/dev/kfd GPU 权限" />
                <CheckRow ok={data.has_sha256} label="sha256sum 校验工具" />
                <CheckRow ok={data.has_dialog} label="原生文件选择框 (kdialog/zenity)" />
                {data.engines.map((e) => (
                  <div
                    key={e.key}
                    className="flex items-center justify-between gap-2 rounded border border-ink-800 bg-surface px-2 py-1.5"
                  >
                    <CheckRow ok={e.installed} label={e.label} plain />
                    {e.source_url && (
                      <button
                        type="button"
                        onClick={() =>
                          openExternalUrl(e.source_url!).catch((err) =>
                            gToast.error(String(err)),
                          )
                        }
                        className="shrink-0 text-[10px] text-accent hover:underline"
                      >
                        源仓库 ↗
                      </button>
                    )}
                  </div>
                ))}
              </div>
            ) : (
              <div className="text-slate-500">正在检测…</div>
            )}
          </section>

          {!archOs && data && data.engines.some((e) => !e.installed) && (
            <section className="rounded-lg border border-ink-800 bg-surface-panel p-3 text-[11px] text-slate-400">
              当前不是 Arch 系统：请点击上方引擎行右侧的「源仓库 ↗」下载预编译包，或按项目 README 源码构建后重新检测。
            </section>
          )}

          {/* 缺项安装指引 */}
          {tips.length > 0 && (
            <section className="space-y-2 rounded-lg border border-warn/30 bg-warn/5 p-3">
              <div className="flex items-center gap-1.5 font-semibold text-warn">
                <ShieldAlert size={13} /> 建议补齐的依赖（点击复制命令手动执行）
              </div>
              <div className="space-y-1.5">
                {tips.map((t) => (
                  <div
                    key={t.cmd}
                    className="flex items-center gap-2 rounded border border-ink-800 bg-surface px-2 py-1.5"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="text-[10px] text-slate-400">{t.label}</div>
                      <code className="block truncate font-mono text-[11px] text-slate-200">
                        {t.cmd}
                      </code>
                    </div>
                    <button
                      type="button"
                      onClick={() => copyCmd(t.cmd)}
                      className="flex shrink-0 items-center gap-1 rounded bg-ink-800 px-2 py-1 text-[10px] text-slate-300 hover:bg-ink-700"
                    >
                      <Copy size={11} /> 复制
                    </button>
                  </div>
                ))}
              </div>
            </section>
          )}
        </div>

        <div className="flex items-center justify-between border-t border-ink-800 px-4 py-2.5">
          <span className="text-[10px] text-slate-500">
            以后可随时从左下角「检查更新」弹窗再次打开
          </span>
          <button
            type="button"
            onClick={finish}
            disabled={saving}
            className="rounded-md bg-accent px-3.5 py-1.5 text-xs font-medium text-white hover:bg-accent/90 disabled:opacity-45"
          >
            进入控制台
          </button>
        </div>
      </div>
    </div>
  );
}

function CheckRow({
  ok,
  label,
  plain,
}: {
  ok: boolean;
  label: string;
  plain?: boolean;
}) {
  return (
    <div
      className={`flex items-center gap-1.5 text-[11px] ${
        plain ? "" : "rounded border border-ink-800 bg-surface px-2 py-1.5"
      }`}
    >
      {ok ? (
        <CheckCircle2 size={13} className="shrink-0 text-ok" />
      ) : (
        <ShieldAlert size={13} className="shrink-0 text-warn" />
      )}
      <span className={ok ? "text-slate-200" : "text-slate-400"}>{label}</span>
    </div>
  );
}
