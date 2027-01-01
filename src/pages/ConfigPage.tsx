import { useEffect, useState } from "react";
import { Check, Download, Save, History, AlertTriangle, Cpu } from "lucide-react";
import {
  configBackups,
  configCheckText,
  configLoad,
  configRestore,
  configSave,
  gpuList,
  modelsScan,
  settingsLoad,
  settingsSave,
  type BackupInfo,
  type CheckResult,
  type ConfigLoad,
  type GpuInfo,
  type GpuRuntimeSettings,
  type RadctlSettings,
  type RadModelInfo,
} from "../lib/ipc";
import { Checkbox, Select } from "../components/ui";
import {
  applyForm,
  extractForm,
  yamlEqual,
  type FormState,
  type Unknowns,
} from "../lib/radyaml";
import ConfigForm from "./ConfigForm";
import { useToast } from "../components/Toast";

export default function ConfigPage() {
  const gToast = useToast();
  const [data, setData] = useState<ConfigLoad | null>(null);
  const [yaml, setYaml] = useState("");
  const [dirty, setDirty] = useState(false);
  const [check, setCheck] = useState<CheckResult | null>(null);
  const [backups, setBackups] = useState<BackupInfo[]>([]);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState<"" | "save" | "check" | "load">("");
  const [mode, setMode] = useState<"form" | "yaml">("form");
  const [form, setForm] = useState<FormState | null>(null);
  const [origForm, setOrigForm] = useState<FormState | null>(null);
  const [unknowns, setUnknowns] = useState<Unknowns>({});
  const [baseYaml, setBaseYaml] = useState("");
  const [gpus, setGpus] = useState<GpuInfo[]>([]);
  const [localModels, setLocalModels] = useState<RadModelInfo[]>([]);
  const [appSettings, setAppSettings] = useState<RadctlSettings | null>(null);
  const [gpuEnvDraft, setGpuEnvDraft] = useState<GpuRuntimeSettings | null>(null);
  const [gpuBusy, setGpuBusy] = useState(false);
  const [refreshDraft, setRefreshDraft] = useState<number | null>(null);
  const [refreshBusy, setRefreshBusy] = useState(false);

  const refreshBackups = () =>
    configBackups().then(setBackups).catch(() => {});

  // 从 YAML 原文重建表单状态（进入表单模式 / 重载 / 恢复 / 保存后调用）
  const refreshFormFrom = (text: string): boolean => {
    const r = extractForm(text);
    if (!r.form || !r.unknowns) return false;
    setForm(r.form);
    setOrigForm(r.form);
    setUnknowns(r.unknowns);
    setBaseYaml(text);
    return true;
  };

  const formDirty =
    mode === "form" &&
    form !== null &&
    origForm !== null &&
    JSON.stringify(form) !== JSON.stringify(origForm);

  const loadFromDisk = async () => {
    setBusy("load");
    try {
      const d = await configLoad();
      setData(d);
      setYaml(d.yaml);
      setDirty(false);
      setCheck(null);
      if (!refreshFormFrom(d.yaml)) setMode("yaml");
      await refreshBackups();
    } catch (e) {
      setMsg({ ok: false, text: String(e) });
    } finally {
      setBusy("");
    }
  };

  useEffect(() => {
    loadFromDisk();
    gpuList().then(setGpus).catch(() => {});
    modelsScan().then(setLocalModels).catch(() => {});
    settingsLoad()
      .then((s) => {
        setAppSettings(s);
        setGpuEnvDraft(s.gpu_env);
        setRefreshDraft(s.refresh_interval_s ?? 1);
      })
      .catch(() => {});
  }, []);

  const doCheck = async () => {
    setBusy("check");
    setMsg(null);
    try {
      // 校验编辑器缓冲区（表单先转 YAML），而非磁盘上的旧文件
      let text = yaml;
      if (mode === "form" && form && origForm) {
        const r = applyForm(baseYaml, origForm, form);
        if (r.errors.length > 0 || !r.yaml) {
          setMsg({ ok: false, text: "表单值有问题：" + r.errors.join("；") });
          return;
        }
        text = r.yaml;
      }
      const r = await configCheckText(text);
      setCheck(r);
    } catch (e) {
      setMsg({ ok: false, text: String(e) });
    } finally {
      setBusy("");
    }
  };

  const enterForm = () => {
    if (mode === "form") return;
    if (!refreshFormFrom(yaml)) {
      setMsg({ ok: false, text: "YAML 解析失败，无法进入表单模式，请先在 YAML 模式修正语法。" });
      return;
    }
    setMsg(null);
    setMode("form");
  };

  const enterYaml = () => {
    if (mode === "yaml") return;
    if (form && origForm) {
      const r = applyForm(baseYaml, origForm, form);
      if (r.errors.length > 0 || !r.yaml) {
        setMsg({ ok: false, text: "表单值有问题：" + r.errors.join("；") });
        return;
      }
      // 语义比较：纯排版差异（如 [0] → [ 0 ]）不标记未保存、不改编辑器内容
      if (!yamlEqual(r.yaml, yaml)) {
        setYaml(r.yaml);
        setDirty(true);
        setCheck(null);
      }
    }
    setMsg(null);
    setMode("yaml");
  };

  const doSave = async () => {
    let text = yaml;
    if (mode === "form" && form && origForm) {
      const r = applyForm(baseYaml, origForm, form);
      if (r.errors.length > 0 || !r.yaml) {
        setMsg({ ok: false, text: "表单值有问题：" + r.errors.join("；") });
        return;
      }
      text = r.yaml;
      setYaml(text);
    }
    setBusy("save");
    setMsg(null);
    try {
      const d = await configSave(text);
      setData(d);
      setYaml(d.yaml);
      setDirty(false);
      setCheck(null);
      if (!refreshFormFrom(d.yaml)) setMode("yaml");
      setMsg({
        ok: true,
        text: `已保存（自动备份 + 校验通过）。若服务在运行，请点「服务」页重启生效。`,
      });
      gToast.ok("配置已保存（校验通过 + 已自动备份）");
      await refreshBackups();
    } catch (e) {
      setMsg({ ok: false, text: String(e) });
      gToast.error(String(e));
    } finally {
      setBusy("");
    }
  };

  const doRestore = async (p: string) => {
    setBusy("save");
    setMsg(null);
    try {
      const d = await configRestore(p);
      setData(d);
      setYaml(d.yaml);
      setDirty(false);
      setCheck(null);
      if (!refreshFormFrom(d.yaml)) setMode("yaml");
      setMsg({ ok: true, text: `已从备份恢复：${p}` });
      gToast.ok("已从备份恢复配置");
      await refreshBackups();
    } catch (e) {
      setMsg({ ok: false, text: String(e) });
      gToast.error(String(e));
    } finally {
      setBusy("");
    }
  };

  const gpuEnvDirty = Boolean(
    appSettings && gpuEnvDraft && JSON.stringify(gpuEnvDraft) !== JSON.stringify(appSettings.gpu_env),
  );

  const toggleGpuSel = (idx: number) => {
    if (!gpuEnvDraft) return;
    const cur = gpuEnvDraft.selected_gpus;
    const next = cur.includes(idx) ? cur.filter((x) => x !== idx) : [...cur, idx].sort((a, b) => a - b);
    setGpuEnvDraft({ ...gpuEnvDraft, selected_gpus: next });
  };

  const saveGpuEnv = async () => {
    if (!appSettings || !gpuEnvDraft) return;
    setGpuBusy(true);
    try {
      const next: RadctlSettings = { ...appSettings, gpu_env: gpuEnvDraft };
      await settingsSave(next);
      setAppSettings(next);
      gToast.ok("已保存 GPU 选择与环境变量（重启生效）");
    } catch (e) {
      gToast.error(String(e));
    } finally {
      setGpuBusy(false);
    }
  };

  const refreshDirty = Boolean(
    appSettings && refreshDraft !== null && refreshDraft !== appSettings.refresh_interval_s,
  );

  const saveRefresh = async () => {
    if (!appSettings || refreshDraft === null) return;
    setRefreshBusy(true);
    try {
      const next: RadctlSettings = { ...appSettings, refresh_interval_s: refreshDraft };
      await settingsSave(next);
      setAppSettings(next);
      gToast.ok("已保存刷新间隔（切回各页面后生效）");
    } catch (e) {
      gToast.error(String(e));
    } finally {
      setRefreshBusy(false);
    }
  };

  return (
    <div className="flex h-full flex-col gap-3 overflow-hidden p-4">
      {/* 工具条 */}
      <div className="flex shrink-0 flex-wrap items-center gap-2 rounded-lg border border-ink-800 bg-ink-900 px-3 py-2">
        <span className="font-mono text-xs text-slate-500">
          {data?.path ?? "…"}
        </span>
        <div className="flex rounded-md bg-ink-800 p-0.5">
          {(["form", "yaml"] as const).map((m) => (
            <button
              key={m}
              onClick={m === "form" ? enterForm : enterYaml}
              className={`rounded px-2 py-0.5 text-[11px] font-medium transition-colors ${
                mode === m
                  ? "bg-accent text-white"
                  : "text-slate-500 hover:text-slate-300"
              }`}
            >
              {m === "form" ? "表单" : "YAML"}
            </button>
          ))}
        </div>
        {(dirty || formDirty) && (
          <span className="rounded bg-warn/20 px-1.5 py-0.5 text-[10px] font-medium text-warn">
            未保存
          </span>
        )}
        <div className="ml-auto flex gap-2">
          <ToolBtn onClick={loadFromDisk} busy={busy === "load"}>
            <Download size={13} /> 从磁盘重载
          </ToolBtn>
          <ToolBtn onClick={doCheck} busy={busy === "check"}>
            <Check size={13} /> 校验
          </ToolBtn>
          <ToolBtn
            onClick={doSave}
            busy={busy === "save"}
            disabled={!dirty && !formDirty}
            primary
          >
            <Save size={13} /> 保存
          </ToolBtn>
        </div>
      </div>

      {msg && (
        <div
          className={`shrink-0 rounded px-3 py-2 text-xs ${
            msg.ok ? "bg-ok/10 text-ok" : "bg-err/10 text-err"
          }`}
        >
          {msg.text}
        </div>
      )}

      {/* 左右分栏：左编辑器占满高度、右 340px 侧栏放校验结果 + GPU 与环境变量 + 备份；<lg 时侧栏落到编辑器下方 */}
      <div className="grid min-h-0 flex-1 gap-3 overflow-hidden lg:grid-cols-[minmax(0,1fr)_340px] max-lg:grid-rows-[minmax(0,1fr)_auto]">
        {/* 编辑区：表单 / YAML 双模式 */}
      <div className="flex min-h-0 flex-1 flex-col rounded-lg border border-ink-800 bg-ink-900">
        <div className="border-b border-ink-800 px-3 py-1.5 text-[11px] text-slate-500">
          {mode === "form" ? (
            <>
              表单编辑 · 只改动下列字段；注释、键序与未列出的键原样保留（保存同样先跑{" "}
              <code>radiance --check</code>，不通过拒写）
            </>
          ) : (
            <>
              YAML 原文 · 直接编辑（保存时先跑 <code>radiance --check</code>，
              不通过拒写；通过则先备份 <code>.bak-&lt;时间戳&gt;</code>，保留最近 10 份）
            </>
          )}
        </div>
        {mode === "form" && form ? (
          <ConfigForm
            form={form}
            unknowns={unknowns}
            gpus={gpus}
            localModels={localModels}
            onChange={(next) => setForm(next)}
          />
        ) : (
          <textarea
            value={yaml}
            onChange={(e) => {
              setYaml(e.target.value);
              setDirty(true);
              setCheck(null);
            }}
            spellCheck={false}
            className="min-h-0 flex-1 resize-none bg-surface-panel p-3 font-mono text-xs leading-relaxed text-slate-200 outline-none"
          />
        )}
      </div>

        {/* 右侧栏：校验结果 + GPU 与环境变量 + 备份，独立滚动 */}
        <div className="flex min-h-0 flex-col gap-3 overflow-auto max-lg:max-h-[42vh]">
          {check && (
            <div
              className={`shrink-0 rounded-lg border p-3 text-xs ${
                check.ok
                  ? "border-ok/30 bg-ok/5 text-ok"
                  : "border-err/30 bg-err/5 text-err"
              }`}
            >
              <div className="mb-1 flex items-center gap-1.5 font-medium">
                <AlertTriangle size={12} />
                {check.ok
                  ? `校验通过 (exit ${check.exit_code})`
                  : `校验未通过 (exit ${check.exit_code})`}
              </div>
              <pre className="max-h-32 overflow-auto whitespace-pre-wrap font-mono text-[11px] opacity-80">
                {check.lines.join("\n")}
              </pre>
            </div>
          )}

      {/* 刷新间隔（全局生效，独立于上方 radiance.yaml 的保存） */}
      {refreshDraft !== null && (
        <div className="shrink-0 rounded-lg border border-ink-800 bg-ink-900 p-3 text-[11px]">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <span className="font-semibold text-slate-200">刷新间隔</span>
            <button
              type="button"
              onClick={saveRefresh}
              disabled={refreshBusy}
              className={`flex items-center gap-1 rounded px-2.5 py-1 text-[11px] font-medium ${
                refreshDirty ? "bg-accent text-white" : "bg-accent/20 text-accent"
              } disabled:opacity-40`}
            >
              <Save size={11} /> {refreshDirty ? "保存刷新间隔" : "已保存"}
            </button>
          </div>
          <div className="flex flex-col gap-0.5">
            <span className="text-[10px] text-slate-500">界面轮询间隔（实时指标 / 状态 / 诊断）</span>
            <Select
              size="xs"
              value={String(refreshDraft)}
              onChange={(v) => setRefreshDraft(Number(v))}
              options={[1, 2, 3, 5, 10].map((s) => ({
                value: String(s),
                label: `每 ${s} 秒`,
              }))}
              className="w-full"
            />
          </div>
        </div>
      )}

      {/* 备份 */}
      <div className="shrink-0 rounded-lg border border-ink-800 bg-ink-900 px-3 py-2">
        <div className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-slate-400">
          <History size={12} /> 备份（保留最近 10 份）
        </div>
        {backups.length === 0 ? (
          <div className="text-[11px] text-slate-600">暂无备份</div>
        ) : (
          <div className="flex flex-wrap gap-2">
            {backups.map((b) => (
              <button
                key={b.path}
                onClick={() => doRestore(b.path)}
                disabled={busy !== ""}
                className="rounded bg-ink-800 px-2 py-1 font-mono text-[11px] text-slate-400 hover:bg-ink-700 hover:text-slate-200 disabled:opacity-50"
                title={`恢复 ${b.path}`}
              >
                {new Date(b.mtime * 1000).toLocaleString("zh-CN", {
                  hour12: false,
                })}
              </button>
            ))}
          </div>
        )}
      </div>

      {/* GPU 与环境变量（全局生效，独立于上方 radiance.yaml 的保存） */}
      {gpuEnvDraft && (
        <div className="shrink-0 rounded-lg border border-ink-800 bg-ink-900 p-3 text-[11px]">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <span className="flex items-center gap-1.5 font-semibold text-slate-200">
              <Cpu size={12} className="text-ok" /> GPU 与环境变量（全局生效）
            </span>
            <button
              type="button"
              onClick={saveGpuEnv}
              disabled={gpuBusy}
              className={`flex items-center gap-1 rounded px-2.5 py-1 text-[11px] font-medium ${
                gpuEnvDirty ? "bg-accent text-white" : "bg-accent/20 text-accent"
              } disabled:opacity-40`}
            >
              <Save size={11} /> {gpuEnvDirty ? "保存 GPU 设置" : "已保存"}
            </button>
          </div>
          {gpus.length > 0 && (
            <div className="mb-2.5 flex flex-wrap gap-2">
              {gpus.map((g) => (
                <Checkbox
                  key={g.index}
                  checked={gpuEnvDraft.selected_gpus.includes(g.index)}
                  onChange={() => toggleGpuSel(g.index)}
                  className="rounded border border-ink-700 bg-surface-panel px-2 py-1 text-[10px] text-slate-200"
                >
                  <span>
                    GPU{g.index} {g.name} ({g.gfx ?? "?"}, {g.arch_family})
                    {g.rocm_override_hint && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setGpuEnvDraft({
                            ...gpuEnvDraft,
                            hsa_override_gfx_version: g.rocm_override_hint!,
                          });
                        }}
                        className="ml-1.5 rounded bg-warn/20 px-1 py-0.5 text-[9px] text-warn hover:bg-warn/30"
                        title="点击填入推荐 HSA_OVERRIDE_GFX_VERSION"
                      >
                        覆盖 {g.rocm_override_hint}
                      </button>
                    )}
                  </span>
                </Checkbox>
              ))}
            </div>
          )}
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <label className="flex flex-col gap-0.5">
              <span className="text-[10px] text-slate-500">HIP_VISIBLE_DEVICES (可选)</span>
              <input
                value={gpuEnvDraft.hip_visible_devices}
                onChange={(e) => setGpuEnvDraft({ ...gpuEnvDraft, hip_visible_devices: e.target.value })}
                placeholder="留空 = 跟随勾选"
                className="rounded border border-ink-700 bg-surface px-2 py-1 font-mono text-[11px] text-slate-200 outline-none"
              />
            </label>
            <label className="flex flex-col gap-0.5">
              <span className="text-[10px] text-slate-500">HSA_OVERRIDE_GFX_VERSION</span>
              <input
                value={gpuEnvDraft.hsa_override_gfx_version}
                onChange={(e) => setGpuEnvDraft({ ...gpuEnvDraft, hsa_override_gfx_version: e.target.value })}
                placeholder="如 11.0.0 / 10.3.0"
                className="rounded border border-ink-700 bg-surface px-2 py-1 font-mono text-[11px] text-slate-200 outline-none"
              />
            </label>
            <label className="flex flex-col gap-0.5">
              <span className="text-[10px] text-slate-500">VK_ICD_FILENAMES</span>
              <input
                value={gpuEnvDraft.vk_icd_filenames}
                onChange={(e) => setGpuEnvDraft({ ...gpuEnvDraft, vk_icd_filenames: e.target.value })}
                placeholder="默认自动"
                className="rounded border border-ink-700 bg-surface px-2 py-1 font-mono text-[11px] text-slate-200 outline-none"
              />
            </label>
            <label className="flex flex-col gap-0.5">
              <span className="text-[10px] text-slate-500">ROCM_PATH</span>
              <input
                value={gpuEnvDraft.rocm_path}
                onChange={(e) => setGpuEnvDraft({ ...gpuEnvDraft, rocm_path: e.target.value })}
                placeholder="默认 /opt/rocm"
                className="rounded border border-ink-700 bg-surface px-2 py-1 font-mono text-[11px] text-slate-200 outline-none"
              />
            </label>
          </div>
        </div>
      )}
        </div>
      </div>
    </div>
  );
}

function ToolBtn({
  children,
  onClick,
  busy,
  disabled,
  primary,
}: {
  children: React.ReactNode;
  onClick: () => void;
  busy?: boolean;
  disabled?: boolean;
  primary?: boolean;
}) {
  return (
    <button
      onClick={onClick}
      disabled={busy || disabled}
      className={`flex items-center gap-1.5 rounded px-2.5 py-1 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
        primary
          ? "bg-accent/20 text-accent hover:bg-accent/30"
          : "bg-ink-700 text-slate-300 hover:bg-ink-600"
      }`}
    >
      {children}
    </button>
  );
}
