// radiance.yaml 表单工具：基于 eemeli/yaml 的 Document，
// 保留注释、键序与所有表单未覆盖的未知键。
import { parse, parseDocument, isMap, YAMLMap, type Document } from "yaml";

// ---------- 字段规格 ----------

export type FieldKind = "text" | "number" | "select" | "bool";

export interface FieldSpec {
  key: string;
  label: string;
  kind: FieldKind;
  options?: string[]; // select 选项
  optional?: boolean; // 空值 = 删除该键
  list?: boolean; // text 按 YAML 列表解析（cards 等）
  hint?: string;
}

export const SERVER_FIELDS: FieldSpec[] = [
  { key: "host", label: "监听地址 host", kind: "text", hint: "127.0.0.1 仅本机 / 0.0.0.0 所有网卡" },
  { key: "port", label: "端口 port", kind: "number" },
  { key: "radiance-home", label: "核函数/调优目录 radiance-home", kind: "text", optional: true, hint: "可多个用 : 分隔，首个优先" },
  { key: "log", label: "日志级别 log", kind: "select", options: ["info", "debug", "trace"], optional: true },
  { key: "api-key", label: "API 密钥 api-key", kind: "text", optional: true, hint: "留空 = 不启用鉴权（仅限本机使用）" },
];

export const SCHEDULER_FIELDS: FieldSpec[] = [
  { key: "warm-up", label: "加载时预热 warm-up", kind: "bool" },
  { key: "max-in-flight", label: "全局并发上限 max-in-flight", kind: "number", optional: true, hint: "1–4096，留空 = 不限" },
  { key: "swap-hold", label: "驻留保持 swap-hold", kind: "text", optional: true, hint: '时长，如 "30s"' },
];

export const MEMORY_FIELDS: FieldSpec[] = [
  { key: "cards", label: "GPU 卡 cards", kind: "text", optional: true, list: true, hint: 'all 或列表，如 "0,1"' },
  { key: "gpu-headroom-mib", label: "每卡 VRAM 余量 gpu-headroom-mib", kind: "number", optional: true },
  { key: "gpu-memory-mib", label: "每卡 VRAM 预算 gpu-memory-mib", kind: "number", optional: true, hint: "与 headroom 互斥" },
  { key: "host-headroom-mib", label: "主机内存余量 host-headroom-mib", kind: "number", optional: true, hint: "保留给系统与桌面的内存余量（MiB），小内存机器可适当调低" },
  { key: "disk-tier", label: "磁盘分层目录 disk-tier", kind: "text", optional: true },
];

export const MODEL_FIELDS: FieldSpec[] = [
  { key: "model", label: "模型文件 model", kind: "text", hint: ".rad 容器 / HF 目录 / HF repo id" },
  { key: "max-num-seqs", label: "并发序列数 max-num-seqs", kind: "number", optional: true, hint: "默认 32；混合/MoE 大模型建议 4–8" },
  { key: "max-num-batched-tokens", label: "Prefill 块 max-num-batched-tokens", kind: "number", optional: true, hint: "默认 8192" },
  { key: "max-model-len", label: "最大上下文 max-model-len", kind: "number", optional: true },
  { key: "kv-cache-dtype", label: "KV 精度 kv-cache-dtype", kind: "select", options: ["bf16", "i8", "i6r", "i4r", "fp8"], optional: true, hint: "i8 减半 / i4r 约 1/4 VRAM" },
  { key: "state-cache-dtype", label: "状态精度 state-cache-dtype", kind: "select", options: ["f32", "f16"], optional: true },
  { key: "embedding-placement", label: "词表位置 embedding-placement", kind: "select", options: ["ram", "vram"], optional: true, hint: "ram = 放主机内存，省 VRAM" },
  { key: "vision-tower-placement", label: "视觉编码器 vision-tower-placement", kind: "select", options: ["vram", "ram"], optional: true, hint: "ram = 放主机内存，省 VRAM" },
  { key: "ngram-placement", label: "n-gram 表位置 ngram-placement", kind: "select", options: ["auto", "vram", "ram", "disk"], optional: true, hint: "Qwen4 大表建议 disk（只读 NVMe，省 19G 内存）" },
  { key: "num-speculative-tokens", label: "推测解码 num-speculative-tokens", kind: "text", optional: true, hint: "auto = 用容器自带 drafter；0 = 关闭" },
  { key: "draft-coupling", label: "草稿耦合 draft-coupling", kind: "select", options: ["off", "on"], optional: true, hint: "采样请求无损提升草稿接受率" },
  { key: "draft-verify", label: "草稿校验 draft-verify", kind: "select", options: ["token", "block", "traversal"], optional: true, hint: "block/traversal 会自动开启 coupling" },
  { key: "draft-window", label: "草稿窗口 draft-window", kind: "select", options: ["fixed", "adaptive"], optional: true, hint: "Qwen4 + DFlash2 推荐 adaptive" },
  { key: "draft-hybrid-match", label: "混合草稿匹配 draft-hybrid-match", kind: "number", optional: true, hint: "默认 8；改代码场景建议 6" },
  { key: "mm-max-patches", label: "视觉分片上限 mm-max-patches", kind: "number", optional: true, hint: "0 = 关闭视觉编码器（省 ~852 MiB 内存）" },
  { key: "prefix-cache-mib", label: "前缀缓存 prefix-cache-mib", kind: "number", optional: true, hint: "主机 RAM 预算（MiB）" },
  // 多卡 / 编排 / 分层字段
  { key: "tp", label: "张量并行 tp", kind: "select", options: ["1", "2", "3", "4", "8"], optional: true, hint: "多卡并行度，单卡保持 1" },
  { key: "cards", label: "所用卡 cards", kind: "text", optional: true, list: true, hint: '如 "0" 或 "0,1"，留空 = 跟随全局' },
  { key: "tp-wire", label: "跨卡通信 tp-wire", kind: "select", options: ["exact", "wht6"], optional: true, hint: "wht6 可降低多卡通信带宽" },
  { key: "placement", label: "放置策略 placement", kind: "select", options: ["all_vram", "layer_offload", "expert_tiered", "auto"], optional: true, hint: "大模型可分层卸载到主机 RAM" },
  { key: "host-pool-mib", label: "主机池 host-pool-mib", kind: "number", optional: true, hint: "RAM 层缓冲池预算（MiB）" },
  { key: "expert-split", label: "专家切分 expert-split", kind: "text", optional: true, hint: "MoE 跨卡专家切分比例" },
  { key: "park", label: "空闲驻留 park", kind: "select", options: ["ram", "disk", "unload"], optional: true, hint: "多模型切换时模型停放位置" },
];

export const MULTI_GPU_MODEL_KEYS = new Set([
  "tp",
  "cards",
  "tp-wire",
  "placement",
  "host-pool-mib",
  "expert-split",
  "park",
]);

const GROUPS: Array<["server" | "scheduler" | "memory", FieldSpec[]]> = [
  ["server", SERVER_FIELDS],
  ["scheduler", SCHEDULER_FIELDS],
  ["memory", MEMORY_FIELDS],
];

// ---------- 表单状态 ----------

export interface ModelForm {
  name: string;
  fields: Record<string, string>;
}

export interface GroupForm {
  name: string;
  type: "together" | "exclusive";
  models: string[];
}

export interface FormState {
  server: Record<string, string>;
  scheduler: Record<string, string>;
  memory: Record<string, string>;
  models: ModelForm[];
  groups: GroupForm[];
}

// group（或 "model:<name>"）→ [键, 渲染值]
export type Unknowns = Record<string, [string, string][]>;

function yamlFlowItem(x: unknown): string {
  if (x === null) return "null";
  if (typeof x === "string") return JSON.stringify(x);
  if (typeof x === "number" || typeof x === "boolean") return String(x);
  return JSON.stringify(x); // JSON 是 YAML 子集
}

function render(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (Array.isArray(v)) {
    return "[" + v.map(yamlFlowItem).join(", ") + "]";
  }
  const s = typeof v === "object" ? JSON.stringify(v) : String(v);
  return s.replace(/\s+$/g, "").replace(/\n/g, " ");
}

function valToText(v: unknown, kind: FieldKind): string {
  if (v === null || v === undefined) return "";
  if (kind === "bool") return v ? "true" : "false";
  if (kind === "number") {
    const n = typeof v === "number" ? v : Number(v);
    return Number.isFinite(n) ? String(n) : String(v);
  }
  if (kind === "select") return String(v);
  // text：标量直接转，序列/映射保留 YAML 写法（回填时再 parse）
  if (Array.isArray(v) || (typeof v === "object")) return render(v);
  return String(v);
}

// ---------- 抽取：YAML 原文 → 表单 ----------

export function extractForm(
  yamlText: string,
): { form?: FormState; unknowns?: Unknowns; errors: string[] } {
  const doc = parseDocument(yamlText);
  if (doc.errors.length > 0) return { errors: doc.errors.map((e) => e.message) };
  const root = (doc.toJS() ?? {}) as Record<string, unknown>;

  const form: FormState = {
    server: {},
    scheduler: {},
    memory: {},
    models: [],
    groups: [],
  };
  const unknowns: Unknowns = {};

  for (const [g, specs] of GROUPS) {
    const obj = (root[g] ?? {}) as Record<string, unknown>;
    const known = new Set(specs.map((s) => s.key));
    const unk: [string, string][] = [];
    for (const [k, v] of Object.entries(obj)) {
      if (!known.has(k)) unk.push([k, render(v)]);
    }
    unknowns[g] = unk;
    for (const s of specs) {
      const v = obj[s.key];
      form[g][s.key] = v === undefined || v === null ? "" : valToText(v, s.kind);
    }
  }

  const modelsObj = (root.models ?? {}) as Record<string, Record<string, unknown>>;
  for (const [name, entry] of Object.entries(modelsObj)) {
    const fields: Record<string, string> = {};
    const unk: [string, string][] = [];
    for (const [k, v] of Object.entries(entry)) {
      const spec = MODEL_FIELDS.find((s) => s.key === k);
      if (spec) fields[k] = valToText(v, spec.kind);
      else unk.push([k, render(v)]);
    }
    unknowns["model:" + name] = unk;
    form.models.push({ name, fields });
  }

  const groupsObj = (root.groups ?? {}) as Record<string, Record<string, unknown>>;
  if (groupsObj && typeof groupsObj === "object") {
    for (const [name, entry] of Object.entries(groupsObj)) {
      if (!entry || typeof entry !== "object") continue;
      if (Array.isArray(entry.exclusive)) {
        form.groups.push({
          name,
          type: "exclusive",
          models: entry.exclusive.map(String),
        });
      } else if (Array.isArray(entry.together)) {
        form.groups.push({
          name,
          type: "together",
          models: entry.together.map(String),
        });
      }
    }
  }

  return { form, unknowns, errors: [] };
}

// ---------- 回填：表单 → YAML（基于原文，未触及的键原样保留） ----------

export function applyForm(
  baseYaml: string,
  orig: FormState,
  form: FormState,
): { yaml?: string; errors: string[] } {
  const errors: string[] = [];
  const doc: Document = parseDocument(baseYaml);
  if (doc.errors.length > 0) {
    return { errors: doc.errors.map((e) => e.message) };
  }

  const writeValue = (
    path: (string | number)[],
    raw: string,
    kind: FieldKind,
    list?: boolean,
  ): boolean => {
    if (list) {
      // "0,1" / "0" / "[0, 1]" 都解析为列表
      const src = raw.trim().startsWith("[") ? raw.trim() : "[" + raw + "]";
      try {
        const v = parse(src);
        if (!Array.isArray(v)) {
          errors.push(`列表格式无效：${raw}`);
          return false;
        }
        // 显式建 flow 序列，保持 cards: [0] 的流式写法
        doc.setIn(path, doc.createNode(v, { flow: true }));
        return true;
      } catch {
        errors.push(`列表格式无效：${raw}`);
        return false;
      }
    }
    if (kind === "number") {
      const n = Number(raw);
      if (!Number.isFinite(n) || /[^0-9.\-eE+]/.test(raw.trim())) {
        errors.push(`数值无效：${raw}`);
        return false;
      }
      doc.setIn(path, n);
      return true;
    }
    if (kind === "bool") {
      doc.setIn(path, raw === "true");
      return true;
    }
    if (kind === "select" && /^-?\d+$/.test(raw)) {
      // 原配置里是数字（如 tp: 1）→ 保持数字，避免变成 tp: "2"
      doc.setIn(path, Number(raw));
      return true;
    }
    if (raw.trim().startsWith("[")) {
      try {
        doc.setIn(path, parse(raw));
      } catch {
        errors.push(`列表格式无效：${raw}`);
        return false;
      }
      return true;
    }
    doc.setIn(path, raw);
    return true;
  };

  const applyGroup = (
    g: "server" | "scheduler" | "memory",
    specs: FieldSpec[],
  ) => {
    for (const s of specs) {
      const before = orig[g]?.[s.key] ?? "";
      const after = (form[g]?.[s.key] ?? "").trim();
      if (before === after) continue;
      if (after === "") {
        if (!s.optional) {
          errors.push(`「${s.label}」不能为空`);
          continue;
        }
        doc.deleteIn([g, s.key]);
        continue;
      }
      writeValue([g, s.key], after, s.kind, s.list);
    }
  };

  for (const [g, specs] of GROUPS) applyGroup(g, specs);

  // 模型：确保 models 为映射（setIn 塞裸 {} 只会存下普通 JS 值，
  // 深层路径会报错，这里显式建 YAMLMap 节点）
  const root = doc.contents;
  let modelsMap: YAMLMap | null = null;
  if (form.models.length > 0) {
    if (!root || !isMap(root)) {
      errors.push("顶层不是映射，无法编辑模型（请切到 YAML 模式检查）");
    } else {
      const mn = root.get("models", true);
      if (mn !== undefined && !isMap(mn)) {
        errors.push("models 不是映射结构，请切到 YAML 模式检查");
      } else if (isMap(mn)) {
        modelsMap = mn;
      } else {
        modelsMap = new YAMLMap(doc.schema);
        root.set("models", modelsMap);
      }
    }
  }

  for (const m of form.models) {
    const name = m.name.trim();
    if (!name) {
      errors.push("模型名不能为空");
      continue;
    }
    if (!modelsMap) continue;
    let mm: unknown = modelsMap.get(name, true);
    if (!isMap(mm)) {
      mm = new YAMLMap(doc.schema);
      modelsMap.set(name, mm);
    }
    const before = orig.models.find((o) => o.name === name)?.fields;
    for (const s of MODEL_FIELDS) {
      const b = before?.[s.key] ?? "";
      const a = (m.fields[s.key] ?? "").trim();
      if (b === a) continue;
      if (a === "") {
        if (s.key === "model") {
          errors.push(`模型 ${name}：「${s.label}」不能为空`);
          continue;
        }
        doc.deleteIn(["models", name, s.key]);
        continue;
      }
      writeValue(["models", name, s.key], a, s.kind, s.list);
    }
  }
  // 表单里已删掉的模型 → 从文档移除
  const currentModels = (doc.toJS()?.models ?? {}) as Record<string, unknown>;
  for (const name of Object.keys(currentModels)) {
    if (!form.models.some((m) => m.name.trim() === name)) {
      doc.deleteIn(["models", name]);
    }
  }

  // 共存/互斥组 groups
  const groupsChanged =
    JSON.stringify(orig.groups ?? []) !== JSON.stringify(form.groups ?? []);
  if (groupsChanged && root && isMap(root)) {
    if (form.groups.length === 0) {
      doc.deleteIn(["groups"]);
    } else {
      let groupsMap: YAMLMap;
      const gn = root.get("groups", true);
      if (isMap(gn)) {
        groupsMap = gn;
      } else {
        groupsMap = new YAMLMap(doc.schema);
        root.set("groups", groupsMap);
      }
      const seenNames = new Set<string>();
      for (const g of form.groups) {
        const gname = g.name.trim();
        if (!gname) {
          errors.push("组名不能为空");
          continue;
        }
        seenNames.add(gname);
        const opp = g.type === "together" ? "exclusive" : "together";
        let gm: unknown = groupsMap.get(gname, true);
        if (!isMap(gm)) {
          gm = new YAMLMap(doc.schema);
          groupsMap.set(gname, gm);
        }
        doc.deleteIn(["groups", gname, opp]);
        doc.setIn(
          ["groups", gname, g.type],
          doc.createNode(g.models, { flow: true }),
        );
      }
      const curGroups = (doc.toJS()?.groups ?? {}) as Record<string, unknown>;
      for (const gnKey of Object.keys(curGroups)) {
        if (!seenNames.has(gnKey)) doc.deleteIn(["groups", gnKey]);
      }
    }
  }

  if (errors.length > 0) return { errors };
  return { yaml: doc.toString(), errors: [] };
}

// ---------- 语义比较 ----------

// 两段 YAML 解析后内容是否一致（忽略注释、缩进、流式/块式等格式差异）。
// 用于判断"表单回填 vs 当前原文"是否只是排版差异，是则不标记未保存。
/** 递归排序键后序列化，使键序不同的语义相同文档比较为相等。 */
function stableStringify(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  if (v !== null && typeof v === "object") {
    return `{${Object.keys(v as Record<string, unknown>)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableStringify((v as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}

export function yamlEqual(a: string, b: string): boolean {
  if (a === b) return true;
  try {
    const da = parseDocument(a);
    const db = parseDocument(b);
    if (da.errors.length > 0 || db.errors.length > 0) return false;
    return stableStringify(da.toJS() ?? null) === stableStringify(db.toJS() ?? null);
  } catch {
    return false;
  }
}
