import { useEffect, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  FolderPlus,
  FileSearch,
  HardDrive,
  Play,
  RefreshCw,
  Save,
  SlidersHorizontal,
  Trash2,
  X,
} from "lucide-react";
import {
  configLoad,
  configSave,
  modelInspect,
  modelPickDir,
  modelPickFile,
  modelsScan,
  serverRestart,
  serverStart,
  settingsLoad,
  settingsSave,
  type ModelPreset,
  type RadctlSettings,
  type RadModelInfo,
  type ServerStatus,
} from "../lib/ipc";
import { applyForm, extractForm } from "../lib/radyaml";
import {
  applyPresetToModelFields,
  displayModelName,
  emptyPreset,
  fmtBytes,
  fmtNum,
  isKvmemModelSupported,
} from "../lib/format";
import { Select } from "../components/ui";
import { useToast } from "../components/Toast";

interface Props {
  status: ServerStatus | null;
  onGoConfig?: () => void;
}

export default function ModelsPage({ status, onGoConfig }: Props) {
  const gToast = useToast();
  const [settings, setSettings] = useState<RadctlSettings | null>(null);
  const [models, setModels] = useState<RadModelInfo[]>([]);
  const [extraPaths, setExtraPaths] = useState<string[]>([]);
  const [activeSlot, setActiveSlot] = useState<string>("qwen38");
  const [slots, setSlots] = useState<Array<{ name: string; modelPath: string }>>(
    [],
  );
  const [newDir, setNewDir] = useState("");
  const [editingPath, setEditingPath] = useState<string | null>(null);
  const [draftPreset, setDraftPreset] = useState<ModelPreset>(emptyPreset());
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const loadConfigSlots = async () => {
    try {
      const cfg = await configLoad();
      const ex = extractForm(cfg.yaml);
      if (ex.form && ex.form.models.length > 0) {
        const list = ex.form.models.map((m) => ({
          name: m.name,
          modelPath: m.fields["model"] ?? "",
        }));
        setSlots(list);
        setActiveSlot((prev) =>
          list.some((x) => x.name === prev) ? prev : list[0].name,
        );
      }
    } catch {
      // ignore if config missing
    }
  };

  const scan = async (dirs?: string[], extras?: string[]) => {
    setBusy(true);
    try {
      const scanned = await modelsScan(dirs);
      const exList = extras ?? extraPaths;
      const merged = [...scanned];
      for (const ep of exList) {
        if (!merged.some((m) => m.path === ep)) {
          try {
            merged.push(await modelInspect(ep));
          } catch {
            // ignore bad extra path
          }
        }
      }
      setModels(merged);
    } catch (e) {
      setMsg({ ok: false, text: String(e) });
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    (async () => {
      const s = await settingsLoad().catch(() => null);
      if (s) {
        setSettings(s);
        await loadConfigSlots();
        await scan(s.scan_dirs, []);
      } else {
        await loadConfigSlots();
        await scan([], []);
      }
    })();
  }, []);

  const persistSettings = async (next: RadctlSettings) => {
    setSettings(next);
    try {
      await settingsSave(next);
    } catch (e) {
      setMsg({ ok: false, text: `保存设置失败: ${e}` });
    }
  };

  const addDirPicked = async () => {
    setMsg(null);
    try {
      const dir = await modelPickDir(settings?.scan_dirs[0]);
      if (!dir || !settings) return;
      if (settings.scan_dirs.includes(dir)) {
        await scan(settings.scan_dirs);
        return;
      }
      const next = { ...settings, scan_dirs: [...settings.scan_dirs, dir] };
      await persistSettings(next);
      await scan(next.scan_dirs);
    } catch (e) {
      setMsg({ ok: false, text: String(e) });
    }
  };

  const addDirManual = async () => {
    const d = newDir.trim();
    if (!d || !settings) return;
    setNewDir("");
    if (settings.scan_dirs.includes(d)) return;
    const next = { ...settings, scan_dirs: [...settings.scan_dirs, d] };
    await persistSettings(next);
    await scan(next.scan_dirs);
  };

  const removeDir = async (dir: string) => {
    if (!settings) return;
    const next = {
      ...settings,
      scan_dirs: settings.scan_dirs.filter((d) => d !== dir),
    };
    await persistSettings(next);
    await scan(next.scan_dirs);
  };

  const pickSingleFile = async () => {
    setMsg(null);
    try {
      const fp = await modelPickFile(settings?.scan_dirs[0]);
      if (!fp) return;
      const nextExtras = extraPaths.includes(fp)
        ? extraPaths
        : [...extraPaths, fp];
      setExtraPaths(nextExtras);
      await scan(settings?.scan_dirs, nextExtras);
    } catch (e) {
      setMsg({ ok: false, text: String(e) });
    }
  };

  const openPresetEditor = (path: string) => {
    if (editingPath === path) {
      setEditingPath(null);
      return;
    }
    setEditingPath(path);
    setDraftPreset({ ...emptyPreset(), ...(settings?.presets[path] ?? {}) });
  };

  const savePreset = async (path: string) => {
    if (!settings) return;
    const next: RadctlSettings = {
      ...settings,
      presets: { ...settings.presets, [path]: draftPreset },
    };
    await persistSettings(next);
    setMsg({ ok: true, text: `已保存预设：${path.split("/").pop()}` });
  };

  const switchToModel = async (m: RadModelInfo, restart: boolean) => {
    if (!m.size_ok) {
      setMsg({
        ok: false,
        text: `模型文件不完整，已阻止切换：${m.parse_error ?? "校验失败"}`,
      });
      return;
    }
    setBusy(true);
    setMsg(null);
    try {
      const cfg = await configLoad();
      const ex = extractForm(cfg.yaml);
      if (!ex.form) {
        throw new Error(
          "解析 radiance.yaml 失败：" + ex.errors.join("；"),
        );
      }
      const preset = settings?.presets[m.path];
      const nextMemory = { ...ex.form.memory };
      if (preset?.host_headroom_mib != null) {
        nextMemory["host-headroom-mib"] = String(preset.host_headroom_mib);
      }
      const nextForm = {
        ...ex.form,
        memory: nextMemory,
        models: ex.form.models.map((item) => {
          if (item.name !== activeSlot) return item;
          const updated = applyPresetToModelFields(
            { ...item.fields, model: m.path },
            preset,
          );
          return { ...item, fields: updated };
        }),
      };
      if (!nextForm.models.some((x) => x.name === activeSlot)) {
        nextForm.models.push({
          name: activeSlot,
          fields: applyPresetToModelFields({ model: m.path }, preset),
        });
      }
      const applied = applyForm(cfg.yaml, ex.form, nextForm);
      if (applied.errors.length > 0 || !applied.yaml) {
        throw new Error(applied.errors.join("；"));
      }
      await configSave(applied.yaml);
      if (settings && isKvmemModelSupported(m.architecture, m.path)) {
        const nextSettings: RadctlSettings = {
          ...settings,
          kvmem: { ...settings.kvmem, model_path: m.path },
        };
        await persistSettings(nextSettings);
      }
      await loadConfigSlots();
      if (restart) {
        const running = ["starting", "loading", "running"].includes(
          status?.phase ?? "",
        );
        if (running) await serverRestart();
        else await serverStart();
        const text = `已切换到 ${m.name}（槽位 ${activeSlot}）并触发${running ? "重启" : "启动"}`;
        setMsg({ ok: true, text });
        gToast.ok(text);
      } else {
        const text = `已写入 radiance.yaml（槽位 ${activeSlot} → ${m.name}），通过 --check 并已备份`;
        setMsg({ ok: true, text });
        gToast.ok(text);
      }
    } catch (e) {
      setMsg({ ok: false, text: String(e) });
      gToast.error(String(e));
    } finally {
      setBusy(false);
    }
  };

  const currentPath =
    slots.find((s) => s.name === activeSlot)?.modelPath ?? "";

  return (
    <div className="flex h-full flex-col gap-3 overflow-auto p-4">
      {/* 顶部工具栏 */}
      <div className="flex shrink-0 flex-wrap items-center gap-2 rounded-lg border border-ink-800 bg-ink-900 p-3">
        <div className="flex items-center gap-2">
          <HardDrive size={15} className="text-accent" />
          <span className="text-xs font-semibold text-slate-200">
            本地模型库
          </span>
          <span className="rounded bg-ink-800 px-1.5 py-0.5 text-[10px] text-slate-400">
            共 {models.length} 个 .rad
          </span>
        </div>

        <div className="ml-auto flex flex-wrap items-center gap-2">
          {slots.length > 0 && (
            <div className="flex items-center gap-1.5 text-[11px] text-slate-400">
              <span>标准槽位</span>
              <Select
                size="xs"
                value={activeSlot}
                onChange={setActiveSlot}
                options={slots.map((s) => ({
                  value: s.name,
                  label: s.name,
                  sublabel: displayModelName(s.modelPath),
                }))}
                className="min-w-[110px]"
              />
            </div>
          )}
          <button
            onClick={pickSingleFile}
            disabled={busy}
            className="flex items-center gap-1 rounded bg-ink-800 px-2.5 py-1 text-xs text-slate-300 hover:bg-ink-700 disabled:opacity-40"
          >
            <FileSearch size={13} /> 浏览 .rad…
          </button>
          <button
            onClick={addDirPicked}
            disabled={busy}
            className="flex items-center gap-1 rounded bg-ink-800 px-2.5 py-1 text-xs text-slate-300 hover:bg-ink-700 disabled:opacity-40"
          >
            <FolderPlus size={13} /> 添加目录…
          </button>
          <button
            onClick={() => scan()}
            disabled={busy}
            className="flex items-center gap-1 rounded bg-accent/20 px-2.5 py-1 text-xs font-medium text-accent hover:bg-accent/30 disabled:opacity-40"
          >
            <RefreshCw size={13} className={busy ? "animate-spin" : ""} /> 扫描
          </button>
        </div>
      </div>

      {/* 扫描目录 */}
      <div className="shrink-0 rounded-lg border border-ink-800 bg-ink-900 p-3">
        <div className="mb-2 flex flex-wrap items-center gap-2">
          <span className="text-[11px] font-medium text-slate-400">
            扫描目录
          </span>
          <div className="flex flex-1 flex-wrap gap-1.5">
            {(!settings || settings.scan_dirs.length === 0) && (
              <span className="text-[11px] text-slate-600">未添加目录</span>
            )}
            {(settings?.scan_dirs ?? []).map((d) => (
              <span
                key={d}
                className="flex items-center gap-1 rounded bg-ink-800 px-2 py-0.5 font-mono text-[11px] text-slate-300"
              >
                {d}
                <button
                  onClick={() => removeDir(d)}
                  className="text-slate-500 hover:text-err"
                  title="移除此目录"
                >
                  <X size={11} />
                </button>
              </span>
            ))}
          </div>
          <div className="flex items-center gap-1">
            <input
              value={newDir}
              onChange={(e) => setNewDir(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && addDirManual()}
              placeholder="手动添加目录路径…"
              className="w-52 rounded border border-ink-700 bg-[#070b12] px-2 py-1 font-mono text-[11px] text-slate-200 outline-none placeholder:text-slate-600 focus:border-accent/50"
            />
            <button
              onClick={addDirManual}
              className="rounded bg-ink-800 px-2 py-1 text-[11px] text-slate-300 hover:bg-ink-700"
            >
              添加
            </button>
          </div>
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

      {/* 模型卡片列表 */}
      {models.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-ink-800 bg-ink-900/40 p-8 text-xs text-slate-500">
          <HardDrive size={28} className="text-ink-700" />
          <div>未扫描到 .rad 模型文件</div>
          <div>点击「添加目录…」或「浏览 .rad…」选择本地模型</div>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
          {models.map((m) => {
            const isStdActive = currentPath === m.path;
            const isKvBound = settings?.kvmem?.model_path === m.path;
            const effMode =
              (status?.engine_mode ?? settings?.engine_mode) === "kvmem"
                ? "kvmem"
                : "standard";
            const isRunningThis =
              status?.phase === "running" &&
              ((effMode === "kvmem" && isKvBound) ||
                (effMode === "standard" && isStdActive));
            const isActive = effMode === "kvmem" ? isKvBound : isStdActive;
            const hasPreset = Boolean(settings?.presets[m.path]);
            const editing = editingPath === m.path;
            return (
              <div
                key={m.path}
                className={`rounded-lg border p-3.5 transition-colors ${
                  isRunningThis || isActive
                    ? "border-accent/60 bg-ink-900"
                    : "border-ink-800 bg-ink-900"
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate font-mono text-sm font-semibold text-slate-100">
                        {displayModelName(m.name)}
                      </span>
                      {isRunningThis && (
                        <span className="rounded bg-ok/20 px-1.5 py-0.5 text-[10px] font-medium text-ok">
                          运行中
                        </span>
                      )}
                      {isStdActive && (
                        <span className="rounded bg-accent/20 px-1.5 py-0.5 text-[10px] font-medium text-accent">
                          标准 · {activeSlot}
                        </span>
                      )}
                      {isKvBound && (
                        <span className="rounded bg-accent/15 px-1.5 py-0.5 text-[10px] font-medium text-accent">
                          KVMem 绑定
                        </span>
                      )}
                      {hasPreset && (
                        <span className="rounded bg-ink-700 px-1.5 py-0.5 text-[10px] text-slate-300">
                          已存预设
                        </span>
                      )}
                    </div>
                    <div className="mt-0.5 truncate font-mono text-[10px] text-slate-500" title={m.path}>
                      {m.path}
                    </div>
                  </div>
                  <span
                    className={`flex shrink-0 items-center gap-1 rounded px-2 py-0.5 text-[10px] font-medium ${
                      m.size_ok
                        ? "bg-ok/15 text-ok"
                        : "bg-err/15 text-err"
                    }`}
                  >
                    {m.size_ok ? (
                      <>
                        <CheckCircle2 size={11} /> 完整
                      </>
                    ) : (
                      <>
                        <AlertTriangle size={11} /> 不完整
                      </>
                    )}
                  </span>
                </div>

                {/* 元数据标签 */}
                <div className="mt-2.5 flex flex-wrap gap-1.5 text-[10px]">
                  <Tag label={fmtBytes(m.file_size)} />
                  {m.format && <Tag label={m.format} />}
                  {m.architecture && <Tag label={m.architecture} accent />}
                  {m.source_quant && <Tag label={m.source_quant} />}
                  {m.n_layers != null && <Tag label={`${m.n_layers} 层`} />}
                  {m.n_ctx_train != null && (
                    <Tag label={`训练上下文 ${fmtNum(m.n_ctx_train)}`} />
                  )}
                  {m.n_expert != null && m.n_expert > 0 && (
                    <Tag label={`MoE ${m.n_expert} 专家`} warn />
                  )}
                  {m.has_vision && <Tag label="视觉" ok />}
                  {m.draft_arch && (
                    <Tag
                      label={`${m.draft_arch}${m.draft_block_size ? ` ×${m.draft_block_size}` : ""}`}
                      ok
                    />
                  )}
                </div>

                {m.parse_error && (
                  <div className="mt-2 rounded bg-err/10 px-2 py-1 text-[11px] text-err">
                    {m.parse_error}
                  </div>
                )}

                {/* 操作按钮 */}
                <div className="mt-3 flex flex-wrap items-center gap-2">
                  <button
                    onClick={() => switchToModel(m, true)}
                    disabled={busy || !m.size_ok}
                    className="flex items-center gap-1 rounded bg-ok/20 px-2.5 py-1 text-xs font-medium text-ok hover:bg-ok/30 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <Play size={12} /> 设为当前并重启
                  </button>
                  <button
                    onClick={() => switchToModel(m, false)}
                    disabled={busy || !m.size_ok}
                    className="flex items-center gap-1 rounded bg-ink-800 px-2.5 py-1 text-xs text-slate-300 hover:bg-ink-700 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <Save size={12} /> 仅写入配置
                  </button>
                  <button
                    onClick={() => openPresetEditor(m.path)}
                    className="ml-auto flex items-center gap-1 rounded bg-ink-800 px-2 py-1 text-[11px] text-slate-400 hover:bg-ink-700 hover:text-slate-200"
                  >
                    <SlidersHorizontal size={12} /> {editing ? "收起预设" : "专属预设"}
                  </button>
                </div>

                {/* 内联专属预设编辑 */}
                {editing && (
                  <div className="mt-3 rounded border border-ink-800 bg-[#0a0e18] p-2.5">
                    <div className="mb-2 flex items-center justify-between text-[11px] text-slate-400">
                      <span>切换此模型时自动应用的参数（留空 = 不覆盖）</span>
                      <div className="flex gap-1.5">
                        {settings?.presets[m.path] && (
                          <button
                            onClick={async () => {
                              if (!settings) return;
                              const nextPresets = { ...settings.presets };
                              delete nextPresets[m.path];
                              await persistSettings({
                                ...settings,
                                presets: nextPresets,
                              });
                              setDraftPreset(emptyPreset());
                            }}
                            className="flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] text-err/80 hover:bg-err/10"
                          >
                            <Trash2 size={10} /> 清除
                          </button>
                        )}
                        <button
                          onClick={() => savePreset(m.path)}
                          className="flex items-center gap-1 rounded bg-accent/20 px-2 py-0.5 text-[10px] font-medium text-accent hover:bg-accent/30"
                        >
                          <Save size={10} /> 保存预设
                        </button>
                      </div>
                    </div>
                    <div className="grid grid-cols-2 gap-2 text-[11px] sm:grid-cols-3">
                      <PresetSelect
                        label="kv-cache-dtype"
                        value={draftPreset.kv_cache_dtype ?? ""}
                        options={["bf16", "i8", "i6r", "i4r", "fp8"]}
                        onChange={(v) =>
                          setDraftPreset({
                            ...draftPreset,
                            kv_cache_dtype: v || null,
                          })
                        }
                      />
                      <PresetSelect
                        label="state-cache-dtype"
                        value={draftPreset.state_cache_dtype ?? ""}
                        options={["f32", "f16"]}
                        onChange={(v) =>
                          setDraftPreset({
                            ...draftPreset,
                            state_cache_dtype: v || null,
                          })
                        }
                      />
                      <PresetNum
                        label="max-model-len"
                        value={draftPreset.max_model_len}
                        onChange={(v) =>
                          setDraftPreset({ ...draftPreset, max_model_len: v })
                        }
                      />
                      <PresetNum
                        label="max-num-batched-tokens"
                        value={draftPreset.max_num_batched_tokens}
                        onChange={(v) =>
                          setDraftPreset({
                            ...draftPreset,
                            max_num_batched_tokens: v,
                          })
                        }
                      />
                      <PresetNum
                        label="max-num-seqs"
                        value={draftPreset.max_num_seqs}
                        onChange={(v) =>
                          setDraftPreset({ ...draftPreset, max_num_seqs: v })
                        }
                      />
                      <PresetNum
                        label="prefix-cache-mib"
                        value={draftPreset.prefix_cache_mib}
                        onChange={(v) =>
                          setDraftPreset({
                            ...draftPreset,
                            prefix_cache_mib: v,
                          })
                        }
                      />
                      <PresetSelect
                        label="embedding-placement"
                        value={draftPreset.embedding_placement ?? ""}
                        options={["ram", "vram"]}
                        onChange={(v) =>
                          setDraftPreset({
                            ...draftPreset,
                            embedding_placement: v || null,
                          })
                        }
                      />
                      <PresetSelect
                        label="vision-tower-placement"
                        value={draftPreset.vision_tower_placement ?? ""}
                        options={["vram", "ram"]}
                        onChange={(v) =>
                          setDraftPreset({
                            ...draftPreset,
                            vision_tower_placement: v || null,
                          })
                        }
                      />
                      <PresetSelect
                        label="draft-verify"
                        value={draftPreset.draft_verify ?? ""}
                        options={["token", "block", "traversal"]}
                        onChange={(v) =>
                          setDraftPreset({
                            ...draftPreset,
                            draft_verify: v || null,
                          })
                        }
                      />
                      <PresetSelect
                        label="placement"
                        value={draftPreset.placement ?? ""}
                        options={["all_vram", "expert_tiered", "layer_offload", "auto"]}
                        onChange={(v) =>
                          setDraftPreset({
                            ...draftPreset,
                            placement: v || null,
                          })
                        }
                      />
                      <PresetSelect
                        label="ngram-placement"
                        value={draftPreset.ngram_placement ?? ""}
                        options={["auto", "vram", "ram", "disk"]}
                        onChange={(v) =>
                          setDraftPreset({
                            ...draftPreset,
                            ngram_placement: v || null,
                          })
                        }
                      />
                      <PresetNum
                        label="host-pool-mib"
                        value={draftPreset.host_pool_mib ?? null}
                        onChange={(v) =>
                          setDraftPreset({
                            ...draftPreset,
                            host_pool_mib: v,
                          })
                        }
                      />
                      <PresetNum
                        label="host-headroom-mib"
                        value={draftPreset.host_headroom_mib ?? null}
                        onChange={(v) =>
                          setDraftPreset({
                            ...draftPreset,
                            host_headroom_mib: v,
                          })
                        }
                      />
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {onGoConfig && (
        <div className="shrink-0 text-right text-[11px] text-slate-500">
          需要编辑完整参数或多卡编排？前往{" "}
          <button
            onClick={onGoConfig}
            className="text-accent hover:underline"
          >
            配置页
          </button>
        </div>
      )}
    </div>
  );
}

function Tag({
  label,
  accent,
  ok,
  warn,
}: {
  label: string;
  accent?: boolean;
  ok?: boolean;
  warn?: boolean;
}) {
  const cls = accent
    ? "bg-accent/15 text-accent"
    : ok
      ? "bg-ok/15 text-ok"
      : warn
        ? "bg-warn/15 text-warn"
        : "bg-ink-800 text-slate-300";
  return <span className={`rounded px-1.5 py-0.5 font-mono ${cls}`}>{label}</span>;
}

function PresetSelect({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: string;
  options: string[];
  onChange: (v: string) => void;
}) {
  return (
    <div className="flex flex-col gap-0.5">
      <span className="truncate font-mono text-[10px] text-slate-500">{label}</span>
      <Select
        size="xs"
        value={value}
        onChange={onChange}
        options={[
          { value: "", label: "（不覆盖）" },
          ...options.map((o) => ({ value: o, label: o })),
        ]}
        className="w-full"
      />
    </div>
  );
}

function PresetNum({
  label,
  value,
  onChange,
}: {
  label: string;
  value: number | null;
  onChange: (v: number | null) => void;
}) {
  return (
    <label className="flex flex-col gap-0.5">
      <span className="truncate font-mono text-[10px] text-slate-500">{label}</span>
      <input
        type="number"
        value={value ?? ""}
        onChange={(e) => {
          const s = e.target.value.trim();
          onChange(s === "" ? null : Number(s));
        }}
        placeholder="留空"
        className="rounded border border-ink-700 bg-[#070b12] px-1.5 py-1 font-mono text-[11px] text-slate-200 outline-none placeholder:text-slate-700"
      />
    </label>
  );
}
