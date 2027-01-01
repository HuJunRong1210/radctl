import { useEffect, useState } from "react";
import { Check, Download, Save, History, AlertTriangle } from "lucide-react";
import {
  configBackups,
  configCheckText,
  configLoad,
  configRestore,
  configSave,
  gpuList,
  modelsScan,
  type BackupInfo,
  type CheckResult,
  type ConfigLoad,
  type GpuInfo,
  type RadModelInfo,
} from "../lib/ipc";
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

  return (
    <div className="flex h-full flex-col gap-3 p-4">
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
                  ? "bg-ink-600 text-slate-100"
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

      {check && (
        <div
          className={`shrink-0 rounded border p-2 text-xs ${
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
            className="min-h-0 flex-1 resize-none bg-[#0a0e18] p-3 font-mono text-xs leading-relaxed text-slate-200 outline-none"
          />
        )}
      </div>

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
