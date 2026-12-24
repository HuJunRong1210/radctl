import { useEffect, useState } from "react";
import { ChevronDown, ChevronRight, FolderOpen, Layers, Plus, Trash2 } from "lucide-react";
import {
  MEMORY_FIELDS,
  MODEL_FIELDS,
  MULTI_GPU_MODEL_KEYS,
  SERVER_FIELDS,
  SCHEDULER_FIELDS,
  type FieldSpec,
  type FormState,
  type GroupForm,
  type Unknowns,
} from "../lib/radyaml";
import { modelPickFile, type GpuInfo, type RadModelInfo } from "../lib/ipc";
import { fmtBytes, formatCardList, parseCardList } from "../lib/format";

interface Props {
  form: FormState;
  unknowns: Unknowns;
  gpus?: GpuInfo[];
  localModels?: RadModelInfo[];
  onChange: (next: FormState) => void;
}

export default function ConfigForm({
  form,
  unknowns,
  gpus = [],
  localModels = [],
  onChange,
}: Props) {
  const isMultiGpu = gpus.length >= 2;
  const [showMultiGpu, setShowMultiGpu] = useState(isMultiGpu);

  useEffect(() => {
    if (isMultiGpu) setShowMultiGpu(true);
  }, [isMultiGpu]);

  const setField = (
    group: "server" | "scheduler" | "memory",
    key: string,
    value: string,
  ) =>
    onChange({
      ...form,
      [group]: { ...form[group], [key]: value },
    });

  const setModelField = (idx: number, key: string, value: string) =>
    onChange({
      ...form,
      models: form.models.map((m, i) =>
        i === idx ? { ...m, fields: { ...m.fields, [key]: value } } : m,
      ),
    });

  const addModel = () => {
    let n = form.models.length + 1;
    let name = `model${n}`;
    while (form.models.some((m) => m.name === name)) name = `model${++n}`;
    onChange({ ...form, models: [...form.models, { name, fields: { model: "" } }] });
  };

  const removeModel = (idx: number) =>
    onChange({
      ...form,
      models: form.models.filter((_, i) => i !== idx),
    });

  const addGroup = () => {
    const groups = form.groups ?? [];
    let n = groups.length + 1;
    let name = `group${n}`;
    while (groups.some((g) => g.name === name)) name = `group${++n}`;
    onChange({
      ...form,
      groups: [
        ...groups,
        {
          name,
          type: "together",
          models: form.models.slice(0, 1).map((m) => m.name),
        },
      ],
    });
  };

  const updateGroup = (idx: number, next: GroupForm) =>
    onChange({
      ...form,
      groups: (form.groups ?? []).map((g, i) => (i === idx ? next : g)),
    });

  const removeGroup = (idx: number) =>
    onChange({
      ...form,
      groups: (form.groups ?? []).filter((_, i) => i !== idx),
    });

  const toggleCard = (currentRaw: string, idx: number): string => {
    const list = parseCardList(currentRaw);
    const next = list.includes(idx)
      ? list.filter((x) => x !== idx)
      : [...list, idx];
    return formatCardList(next);
  };

  const basicModelFields = MODEL_FIELDS.filter(
    (s) => !MULTI_GPU_MODEL_KEYS.has(s.key),
  );
  const multiModelFields = MODEL_FIELDS.filter((s) =>
    MULTI_GPU_MODEL_KEYS.has(s.key),
  );

  return (
    <div className="min-h-0 flex-1 overflow-auto bg-[#0a0e18] p-3">
      <div className="flex flex-col gap-3">
        <Section
          title="服务器"
          hint="server: 监听地址、鉴权与日志"
          unknowns={unknowns["server"]}
        >
          <Grid>
            {SERVER_FIELDS.map((s) => (
              <Field
                key={s.key}
                spec={s}
                value={form.server[s.key] ?? ""}
                onChange={(v) => setField("server", s.key, v)}
              />
            ))}
          </Grid>
        </Section>

        <Section
          title="调度"
          hint="scheduler: 并发与换入换出"
          unknowns={unknowns["scheduler"]}
        >
          <Grid>
            {SCHEDULER_FIELDS.map((s) => (
              <Field
                key={s.key}
                spec={s}
                value={form.scheduler[s.key] ?? ""}
                onChange={(v) => setField("scheduler", s.key, v)}
              />
            ))}
          </Grid>
        </Section>

        <Section
          title="内存与显存"
          hint="memory: 全局 GPU/主机内存预算"
          unknowns={unknowns["memory"]}
        >
          {gpus.length > 0 && (
            <div className="mb-3 rounded border border-ink-800 bg-[#0a0e18] p-2.5">
              <div className="mb-1.5 flex items-center gap-2 text-[11px] text-slate-400">
                <span>GPU 显卡勾选（自动写入 cards）</span>
                {gpus.some((g) => g.mocked) && (
                  <span className="rounded bg-warn/20 px-1.5 py-0.5 text-[10px] text-warn">
                    Mock 多卡模式
                  </span>
                )}
              </div>
              <div className="flex flex-wrap gap-2">
                {gpus.map((g) => {
                  const selected = parseCardList(form.memory["cards"]).includes(
                    g.index,
                  );
                  return (
                    <label
                      key={g.index}
                      className={`flex cursor-pointer items-center gap-2 rounded border px-2.5 py-1.5 text-[11px] transition-colors ${
                        selected
                          ? "border-accent/60 bg-accent/10 text-slate-100"
                          : "border-ink-700 bg-[#070b12] text-slate-400 hover:border-ink-600"
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={selected}
                        onChange={() =>
                          setField(
                            "memory",
                            "cards",
                            toggleCard(form.memory["cards"] ?? "", g.index),
                          )
                        }
                        className="accent-[#4f8cff]"
                      />
                      <span>
                        <span className="font-mono font-semibold">
                          GPU{g.index}
                        </span>{" "}
                        {g.name} · {fmtBytes(g.vram_total)}
                        {g.rebar_on ? " · ReBAR" : ""}
                        {g.temp_c != null ? ` · ${g.temp_c.toFixed(0)}°C` : ""}
                      </span>
                    </label>
                  );
                })}
              </div>
            </div>
          )}
          <Grid>
            {MEMORY_FIELDS.map((s) => (
              <Field
                key={s.key}
                spec={s}
                value={form.memory[s.key] ?? ""}
                onChange={(v) => setField("memory", s.key, v)}
              />
            ))}
          </Grid>
        </Section>

        <div>
          <div className="mb-2 flex items-center gap-2">
            <span className="text-xs font-semibold text-slate-300">模型</span>
            <span className="text-[10px] text-slate-600">
              models: 每个模型一张卡，可多模型共存
            </span>
          </div>
          <div className="flex flex-col gap-3">
            {form.models.map((m, i) => {
              const info = localModels.find(
                (lm) => lm.path === m.fields["model"],
              );
              return (
                <div
                  key={i}
                  className="rounded-lg border border-ink-800 bg-ink-900 p-3"
                >
                  <div className="mb-2 flex items-center gap-2">
                    <span className="rounded bg-ink-800 px-2 py-0.5 font-mono text-[11px] text-accent">
                      {m.name}
                    </span>
                    {info && (
                      <span
                        className={`rounded px-1.5 py-0.5 font-mono text-[10px] ${
                          info.size_ok
                            ? "bg-ok/15 text-ok"
                            : "bg-err/15 text-err"
                        }`}
                      >
                        {info.size_ok ? "完整" : "不完整"} ·{" "}
                        {info.architecture ?? "?"} · {info.source_quant ?? "?"}
                        {info.has_vision ? " · 视觉" : ""}
                        {info.draft_arch ? " · 草稿" : ""}
                      </span>
                    )}
                    <button
                      onClick={() => removeModel(i)}
                      className="ml-auto flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-err/80 hover:bg-err/10"
                      title={`删除模型 ${m.name}`}
                    >
                      <Trash2 size={11} /> 删除
                    </button>
                  </div>

                  {/* model 路径选择器 */}
                  <div className="mb-3 flex flex-wrap items-end gap-2">
                    <label className="flex min-w-[260px] flex-1 flex-col gap-1">
                      <span className="text-[11px] text-slate-500">
                        模型文件 model
                      </span>
                      <input
                        type="text"
                        value={m.fields["model"] ?? ""}
                        onChange={(e) =>
                          setModelField(i, "model", e.target.value)
                        }
                        placeholder=".rad 容器 / HF 目录 / HF repo id"
                        className="w-full rounded border border-ink-700 bg-[#070b12] px-2 py-1 font-mono text-xs text-slate-200 outline-none placeholder:text-slate-700 focus:border-accent/50"
                      />
                    </label>
                    <button
                      type="button"
                      onClick={async () => {
                        const p = await modelPickFile().catch(() => null);
                        if (p) setModelField(i, "model", p);
                      }}
                      className="flex h-[26px] items-center gap-1 rounded bg-ink-800 px-2.5 text-xs text-slate-300 hover:bg-ink-700"
                    >
                      <FolderOpen size={12} /> 浏览…
                    </button>
                    {localModels.length > 0 && (
                      <select
                        value=""
                        onChange={(e) => {
                          if (e.target.value)
                            setModelField(i, "model", e.target.value);
                        }}
                        className="h-[26px] max-w-[220px] rounded border border-ink-700 bg-[#070b12] px-2 font-mono text-[11px] text-slate-300 outline-none"
                      >
                        <option value="">从模型库选…</option>
                        {localModels.map((lm) => (
                          <option key={lm.path} value={lm.path}>
                            {lm.name} ({fmtBytes(lm.file_size)})
                          </option>
                        ))}
                      </select>
                    )}
                  </div>

                  <Grid>
                    {basicModelFields
                      .filter((s) => s.key !== "model")
                      .map((s) => (
                        <Field
                          key={s.key}
                          spec={s}
                          value={m.fields[s.key] ?? ""}
                          onChange={(v) => setModelField(i, s.key, v)}
                        />
                      ))}
                  </Grid>

                  {/* 多卡 / 分层 / 编排折叠区 */}
                  <div className="mt-3 border-t border-ink-800 pt-2">
                    <button
                      type="button"
                      onClick={() => setShowMultiGpu((v) => !v)}
                      className="flex items-center gap-1 text-[11px] font-medium text-slate-400 hover:text-slate-200"
                    >
                      {showMultiGpu ? (
                        <ChevronDown size={13} />
                      ) : (
                        <ChevronRight size={13} />
                      )}
                      多卡 / 分层 / 编排高级参数（tp / cards / tp-wire / placement / expert-split / park）
                      {!isMultiGpu && (
                        <span className="ml-1 rounded bg-ink-800 px-1.5 py-0.5 text-[10px] text-slate-500">
                          当前单卡
                        </span>
                      )}
                    </button>
                    {showMultiGpu && (
                      <div className="mt-2.5 space-y-2.5">
                        {gpus.length > 0 && (
                          <div className="flex flex-wrap gap-1.5">
                            {gpus.map((g) => {
                              const sel = parseCardList(
                                m.fields["cards"],
                              ).includes(g.index);
                              return (
                                <label
                                  key={g.index}
                                  className={`flex cursor-pointer items-center gap-1.5 rounded border px-2 py-1 text-[10px] ${
                                    sel
                                      ? "border-accent/60 bg-accent/10 text-slate-200"
                                      : "border-ink-700 bg-[#070b12] text-slate-500"
                                  }`}
                                >
                                  <input
                                    type="checkbox"
                                    checked={sel}
                                    onChange={() =>
                                      setModelField(
                                        i,
                                        "cards",
                                        toggleCard(
                                          m.fields["cards"] ?? "",
                                          g.index,
                                        ),
                                      )
                                    }
                                    className="accent-[#4f8cff]"
                                  />
                                  GPU{g.index} ({fmtBytes(g.vram_total)})
                                </label>
                              );
                            })}
                          </div>
                        )}
                        <Grid>
                          {multiModelFields.map((s) => (
                            <Field
                              key={s.key}
                              spec={s}
                              value={m.fields[s.key] ?? ""}
                              onChange={(v) => setModelField(i, s.key, v)}
                            />
                          ))}
                        </Grid>
                      </div>
                    )}
                  </div>
                  <UnknownKeys items={unknowns["model:" + m.name]} />
                </div>
              );
            })}
            <button
              onClick={addModel}
              className="flex items-center justify-center gap-1.5 rounded-lg border border-dashed border-ink-700 py-2 text-xs text-slate-400 hover:border-accent/40 hover:text-accent"
            >
              <Plus size={13} /> 添加模型
            </button>
          </div>
        </div>

        {/* groups 共存 / 互斥组 */}
        <div className="rounded-lg border border-ink-800 bg-ink-900 p-3">
          <div className="mb-2 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Layers size={13} className="text-accent" />
              <span className="text-xs font-semibold text-slate-300">
                模型组（共存 / 互斥）
              </span>
              <span className="text-[10px] text-slate-600">
                groups: together 常驻共存 · exclusive 互斥切换
              </span>
            </div>
            <button
              type="button"
              onClick={addGroup}
              className="flex items-center gap-1 rounded bg-ink-800 px-2 py-1 text-[11px] text-slate-300 hover:bg-ink-700"
            >
              <Plus size={11} /> 添加组
            </button>
          </div>
          {(form.groups ?? []).length === 0 ? (
            <div className="text-[11px] text-slate-600">
              未配置模型组（单模型无需配置）。
            </div>
          ) : (
            <div className="space-y-2">
              {(form.groups ?? []).map((g, gi) => (
                <div
                  key={gi}
                  className="flex flex-wrap items-center gap-2 rounded border border-ink-800 bg-[#0a0e18] p-2 text-xs"
                >
                  <input
                    value={g.name}
                    onChange={(e) =>
                      updateGroup(gi, { ...g, name: e.target.value })
                    }
                    className="w-28 rounded border border-ink-700 bg-[#070b12] px-2 py-1 font-mono text-[11px] text-accent outline-none"
                  />
                  <select
                    value={g.type}
                    onChange={(e) =>
                      updateGroup(gi, {
                        ...g,
                        type: e.target.value as "together" | "exclusive",
                      })
                    }
                    className="rounded border border-ink-700 bg-[#070b12] px-2 py-1 text-[11px] text-slate-200 outline-none"
                  >
                    <option value="together">together（共存）</option>
                    <option value="exclusive">exclusive（互斥）</option>
                  </select>
                  <div className="flex flex-wrap gap-1.5">
                    {form.models.map((m) => {
                      const checked = g.models.includes(m.name);
                      return (
                        <label
                          key={m.name}
                          className="flex cursor-pointer items-center gap-1 rounded bg-ink-800 px-2 py-0.5 font-mono text-[11px] text-slate-300"
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() =>
                              updateGroup(gi, {
                                ...g,
                                models: checked
                                  ? g.models.filter((x) => x !== m.name)
                                  : [...g.models, m.name],
                              })
                            }
                            className="accent-[#4f8cff]"
                          />
                          {m.name}
                        </label>
                      );
                    })}
                  </div>
                  <button
                    type="button"
                    onClick={() => removeGroup(gi)}
                    className="ml-auto rounded p-1 text-err/80 hover:bg-err/10"
                  >
                    <Trash2 size={12} />
                  </button>
                  {g.models.length < 2 && (
                    <div className="w-full text-[10px] text-warn">
                      提示：radiance 要求每个模型组至少包含 2 个模型，否则 --check 会拒绝保存。
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function Section({
  title,
  hint,
  unknowns,
  children,
}: {
  title: string;
  hint?: string;
  unknowns?: [string, string][];
  children: React.ReactNode;
}) {
  return (
    <div className="rounded-lg border border-ink-800 bg-ink-900 p-3">
      <div className="mb-2 flex items-baseline gap-2">
        <span className="text-xs font-semibold text-slate-300">{title}</span>
        {hint && <span className="text-[10px] text-slate-600">{hint}</span>}
      </div>
      {children}
      <UnknownKeys items={unknowns} />
    </div>
  );
}

function Grid({ children }: { children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-1 gap-x-4 gap-y-3 sm:grid-cols-2 lg:grid-cols-3">
      {children}
    </div>
  );
}

function Field({
  spec,
  value,
  onChange,
}: {
  spec: FieldSpec;
  value: string;
  onChange: (v: string) => void;
}) {
  const inputCls =
    "w-full rounded border border-ink-700 bg-[#070b12] px-2 py-1 font-mono text-xs text-slate-200 outline-none placeholder:text-slate-700 focus:border-accent/50";

  return (
    <label className="flex flex-col gap-1">
      <span
        className="text-[11px] text-slate-500"
        title={spec.hint ?? spec.key}
      >
        {spec.label}
      </span>
      {spec.kind === "bool" ? (
        <label className="flex h-[26px] cursor-pointer items-center gap-2 text-xs text-slate-300">
          <input
            type="checkbox"
            checked={value === "true"}
            onChange={(e) => onChange(e.target.checked ? "true" : "false")}
            className="h-3.5 w-3.5 accent-[#4f8cff]"
          />
          {value === "true" ? "开启" : "关闭"}
        </label>
      ) : spec.kind === "select" ? (
        <div className="relative">
          <select
            value={value}
            onChange={(e) => onChange(e.target.value)}
            className={
              inputCls +
              " cursor-pointer appearance-none bg-[#070b12] pr-7 text-slate-200"
            }
          >
            <option value="">（默认）</option>
            {spec.options!.map((o) => (
              <option key={o} value={o}>
                {o}
              </option>
            ))}
          </select>
          <ChevronDown
            size={13}
            className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 text-slate-500"
          />
        </div>
      ) : (
        <input
          type={spec.kind === "number" ? "number" : "text"}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={spec.hint ?? ""}
          className={inputCls}
        />
      )}
      {spec.hint && spec.kind !== "text" && (
        <span className="text-[10px] text-slate-600">{spec.hint}</span>
      )}
    </label>
  );
}

function UnknownKeys({ items }: { items?: [string, string][] }) {
  if (!items || items.length === 0) return null;
  return (
    <div className="mt-2 rounded bg-ink-950/60 p-2">
      <div className="mb-1 text-[10px] text-slate-600">
        其他键（表单不管理，在 YAML 模式编辑，保存时原样保留）
      </div>
      {items.map(([k, v]) => (
        <div key={k} className="font-mono text-[10px] text-slate-500">
          <span className="text-accent/60">{k}</span>
          {v !== "" && <span>: {v}</span>}
        </div>
      ))}
    </div>
  );
}
