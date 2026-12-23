import { ChevronDown, Plus, Trash2 } from "lucide-react";
import {
  MEMORY_FIELDS,
  MODEL_FIELDS,
  SERVER_FIELDS,
  SCHEDULER_FIELDS,
  type FieldSpec,
  type FormState,
  type Unknowns,
} from "../lib/radyaml";

interface Props {
  form: FormState;
  unknowns: Unknowns;
  onChange: (next: FormState) => void;
}

export default function ConfigForm({ form, unknowns, onChange }: Props) {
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
            {form.models.map((m, i) => (
              <div
                key={i}
                className="rounded-lg border border-ink-800 bg-ink-900 p-3"
              >
                <div className="mb-2 flex items-center gap-2">
                  <span className="rounded bg-ink-800 px-2 py-0.5 font-mono text-[11px] text-accent">
                    {m.name}
                  </span>
                  <span className="text-[10px] text-slate-600">
                    模型名不可在此处修改（YAML 模式）
                  </span>
                  <button
                    onClick={() => removeModel(i)}
                    className="ml-auto flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-err/80 hover:bg-err/10"
                    title={`删除模型 ${m.name}`}
                  >
                    <Trash2 size={11} /> 删除
                  </button>
                </div>
                <Grid>
                  {MODEL_FIELDS.map((s) => (
                    <Field
                      key={s.key}
                      spec={s}
                      value={m.fields[s.key] ?? ""}
                      onChange={(v) => setModelField(i, s.key, v)}
                    />
                  ))}
                </Grid>
                <UnknownKeys items={unknowns["model:" + m.name]} />
              </div>
            ))}
            <button
              onClick={addModel}
              className="flex items-center justify-center gap-1.5 rounded-lg border border-dashed border-ink-700 py-2 text-xs text-slate-400 hover:border-accent/40 hover:text-accent"
            >
              <Plus size={13} /> 添加模型
            </button>
          </div>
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
