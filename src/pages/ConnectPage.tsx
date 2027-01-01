import { useEffect, useState } from "react";
import { Check, Copy, Plug, RefreshCw, Sparkles } from "lucide-react";
import {
  configLoad,
  modelInspect,
  opencodeSync,
  runtimeDiagnostics,
  settingsLoad,
  type ServerStatus,
} from "../lib/ipc";
import { extractForm } from "../lib/radyaml";
import { displayModelName, fmtNum, normalizeEngineMode } from "../lib/format";
import { PillToggle, Toggle } from "../components/ui";
import { useToast } from "../components/Toast";

export default function ConnectPage({
  status,
  online,
}: {
  status: ServerStatus | null;
  online: boolean;
}) {
  const gToast = useToast();
  const [modelId, setModelId] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [contextLimit, setContextLimit] = useState(0);
  const [outputLimit, setOutputLimit] = useState(16384);
  const [hasImage, setHasImage] = useState(false);
  const [efforts, setEfforts] = useState<string[]>([]);
  const [providerLabel, setProviderLabel] = useState("Local");
  const [detectedKv, setDetectedKv] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [copied, setCopied] = useState<string | null>(null);

  const addr = status?.address || "127.0.0.1:8000";
  const baseUrl = `http://${addr}/v1`;
  const rootUrl = `http://${addr}`;

  const autoDetect = async () => {
    let isNonStandard = false;
    let detectedId = "";
    try {
      const s = await settingsLoad();
      const rawMode = status?.engine_mode ?? s.engine_mode;
      const effMode = normalizeEngineMode(rawMode);
      if (effMode === "llama") {
        isNonStandard = true;
        setProviderLabel("llama-server");
        const dn = displayModelName(s.llama.model_path) || s.llama.model_name;
        detectedId = s.llama.model_name || dn;
        setModelId(detectedId);
        setContextLimit(s.llama.ctx_size || 0);
        setHasImage(Boolean(s.llama.mmproj_path));
        setDisplayName(dn || "");
      } else {
        setProviderLabel("Radiance");
      }
    } catch {
      // ignore
    }
    try {
      const cfg = await configLoad();
      const ex = extractForm(cfg.yaml);
      const first = ex.form?.models[0];
      if (first && !isNonStandard) {
        detectedId = first.name;
        setModelId(first.name);
        if (first.fields["model"]) {
          const info = await modelInspect(first.fields["model"]).catch(
            () => null,
          );
          if (info) {
            setHasImage(info.has_vision);
            setDisplayName(displayModelName(info.name));
          }
        }
        const maxLen = Number(first.fields["max-model-len"] ?? 0);
        if (Number.isFinite(maxLen) && maxLen > 0) {
          setContextLimit(Math.max(4096, Math.floor((maxLen - 1680) / 1000) * 1000));
        }
      }
    } catch {
      // ignore
    }
    try {
      const d = await runtimeDiagnostics();
      const kv = d.vram?.kv_tokens ?? null;
      setDetectedKv(kv);
      if (!isNonStandard && kv && kv > 4096) {
        setContextLimit(Math.floor((kv - 1800) / 1000) * 1000);
      }
      const mData = (d.models as { data?: Array<{ id?: string; capabilities?: { reasoning_efforts?: string[]; image?: boolean } }> } | null)?.data;
      const hit = (detectedId ? mData?.find((m) => m.id === detectedId) : undefined) ?? mData?.[0];
      if (hit?.id && !detectedId) setModelId(hit.id);
      if (hit?.capabilities) {
        if (typeof hit.capabilities.image === "boolean") {
          setHasImage(hit.capabilities.image);
        }
        if (Array.isArray(hit.capabilities.reasoning_efforts)) {
          setEfforts(hit.capabilities.reasoning_efforts);
        }
      }
    } catch {
      setMsg({ ok: false, text: "未检测到当前引擎的模型信息，可手动填写上方字段。" });
    }
  };

  useEffect(() => {
    autoDetect();
  }, [online, status?.engine_mode]);

  const toggleEffort = (e: string) =>
    setEfforts((prev) =>
      prev.includes(e) ? prev.filter((x) => x !== e) : [...prev, e],
    );

  const syncOpenCode = async () => {
    if (!modelId.trim()) {
      const t = "请先填写模型 ID（可点击「重新检测」自动识别，或手动输入）。";
      setMsg({ ok: false, text: t });
      gToast.error(t);
      return;
    }
    if (!(contextLimit > 0)) {
      const t = "上下文上限需大于 0，请先填写或重新检测。";
      setMsg({ ok: false, text: t });
      gToast.error(t);
      return;
    }
    setBusy(true);
    setMsg(null);
    try {
      const path = await opencodeSync({
        modelId: modelId.trim() || "local",
        displayName: displayName.trim() || modelId.trim() || "Local Model",
        contextLimit,
        outputLimit,
        hasImage,
        reasoningEfforts: efforts,
      });
      const text = `已安全合并写入 ${path}（原文件已自动备份为 .bak-<时间戳>），重启 OpenCode 即可生效。`;
      setMsg({ ok: true, text });
      gToast.ok("已同步 OpenCode 配置（原文件已备份）");
    } catch (e) {
      setMsg({ ok: false, text: String(e) });
      gToast.error(String(e));
    } finally {
      setBusy(false);
    }
  };

  const copy = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(id);
      gToast.ok("已复制到剪贴板");
      setTimeout(() => setCopied(null), 1500);
    } catch {
      gToast.error("复制失败，请手动选取文本后复制");
    }
  };

  const providerKey =
    providerLabel === "llama-server" ? "llama" : providerLabel.toLowerCase();
  const codexSnippet = `model = "${modelId}"
model_provider = "${providerKey}"

[model_providers.${providerKey}]
name = "${providerLabel} (Local)"
base_url = "${baseUrl}"
wire_api = "responses"`;

  const anthropicSnippet = `export ANTHROPIC_BASE_URL="${rootUrl}"
export ANTHROPIC_API_KEY="local"
export ANTHROPIC_MODEL="${modelId}"`;

  const openaiSnippet = `Base URL : ${baseUrl}
API Key  : local
Model ID : ${modelId}
Context  : ${contextLimit}`;

  const curlSnippet = `curl ${baseUrl}/chat/completions \\
  -H "Content-Type: application/json" \\
  -d '{
    "model": "${modelId}",
    "messages": [{"role": "user", "content": "你好，介绍一下你自己"}],
    "max_tokens": 256
  }'`;

  return (
    <div className="flex h-full flex-col gap-3 overflow-auto p-4">
      <div className="flex shrink-0 flex-wrap items-center gap-2 rounded-lg border border-ink-800 bg-ink-900 px-3 py-2.5">
        <Plug size={15} className="text-accent" />
        <span className="text-xs font-semibold text-slate-200">
          客户端一键接入
        </span>
        <span className="rounded bg-ink-800 px-2 py-0.5 font-mono text-[11px] text-slate-400">
          {baseUrl}
        </span>
        <button
          onClick={autoDetect}
          className="ml-auto flex items-center gap-1 rounded bg-ink-800 px-2.5 py-1 text-xs text-slate-300 hover:bg-ink-700"
        >
          <RefreshCw size={12} /> 自动读取实测容量
        </button>
      </div>

      {/* OpenCode 一键同步 */}
      <section className="rounded-lg border border-accent/30 bg-ink-900 p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="flex items-center gap-2 text-sm font-semibold text-slate-100">
              <Sparkles size={15} className="text-accent" /> OpenCode Desktop 一键同步
            </div>
            <div className="mt-0.5 text-[11px] text-slate-500">
              安全合并写入{" "}
              <code className="text-slate-400">~/.config/opencode/opencode.json</code>
              （自动备份，保留其他 Provider 和设置）
            </div>
          </div>
          {detectedKv != null && (
            <span className="rounded bg-ok/15 px-2 py-0.5 font-mono text-[11px] text-ok">
              实测 KV 上限 {fmtNum(detectedKv)} tokens
            </span>
          )}
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <Field label="模型 ID">
            <input
              value={modelId}
              onChange={(e) => setModelId(e.target.value)}
              className="w-full rounded border border-ink-700 bg-surface px-2 py-1 font-mono text-xs text-slate-200 outline-none focus:border-accent/50"
            />
          </Field>
          <Field label="显示名称">
            <input
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              className="w-full rounded border border-ink-700 bg-surface px-2 py-1 text-xs text-slate-200 outline-none focus:border-accent/50"
            />
          </Field>
          <Field label="上下文上限 limit.context">
            <input
              type="number"
              value={contextLimit}
              onChange={(e) => setContextLimit(Number(e.target.value) || 0)}
              className="w-full rounded border border-ink-700 bg-surface px-2 py-1 font-mono text-xs text-slate-200 outline-none focus:border-accent/50"
            />
          </Field>
          <Field label="最大输出 limit.output">
            <input
              type="number"
              value={outputLimit}
              onChange={(e) => setOutputLimit(Number(e.target.value) || 0)}
              className="w-full rounded border border-ink-700 bg-surface px-2 py-1 font-mono text-xs text-slate-200 outline-none focus:border-accent/50"
            />
          </Field>
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-4 text-xs text-slate-300">
          <Toggle
            checked={hasImage}
            onChange={setHasImage}
            label="支持图片输入 (vision)"
          />
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="mr-0.5 text-slate-500">推理档位:</span>
            {["none", "minimal", "low", "medium", "high", "xhigh"].map((e) => (
              <PillToggle
                key={e}
                active={efforts.includes(e)}
                onClick={() => toggleEffort(e)}
              >
                {e}
              </PillToggle>
            ))}
          </div>
          <button
            onClick={syncOpenCode}
            disabled={busy}
            className="ml-auto flex items-center gap-1.5 rounded-md bg-accent/20 px-3.5 py-1.5 text-xs font-medium text-accent hover:bg-accent/30 disabled:opacity-40"
          >
            <Plug size={13} /> {busy ? "同步中…" : "同步到 opencode.json"}
          </button>
        </div>

        {msg && (
          <div
            className={`mt-3 rounded px-3 py-2 text-xs ${
              msg.ok ? "bg-ok/10 text-ok" : "bg-err/10 text-err"
            }`}
          >
            {msg.text}
          </div>
        )}
      </section>

      {/* 其他客户端复制模板 */}
      <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
        <SnippetCard
          title="Codex Desktop"
          subtitle="~/.codex/config.toml"
          code={codexSnippet}
          copied={copied === "codex"}
          onCopy={() => copy("codex", codexSnippet)}
        />
        <SnippetCard
          title="OpenAI 兼容客户端"
          subtitle="Cherry Studio / Chatbox / Cline / Roo Code"
          code={openaiSnippet}
          copied={copied === "openai"}
          onCopy={() => copy("openai", openaiSnippet)}
        />
        <SnippetCard
          title="Anthropic /v1/messages"
          subtitle="Claude Code 等 Anthropic 协议客户端"
          code={anthropicSnippet}
          copied={copied === "anthropic"}
          onCopy={() => copy("anthropic", anthropicSnippet)}
        />
        <SnippetCard
          title="curl 快速验证"
          subtitle="终端直接测试推理接口"
          code={curlSnippet}
          copied={copied === "curl"}
          onCopy={() => copy("curl", curlSnippet)}
        />
      </div>
    </div>
  );
}

function Field({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <label className="flex flex-col gap-1">
      <span className="text-[11px] text-slate-500">{label}</span>
      {children}
    </label>
  );
}

function SnippetCard({
  title,
  subtitle,
  code,
  copied,
  onCopy,
}: {
  title: string;
  subtitle: string;
  code: string;
  copied: boolean;
  onCopy: () => void;
}) {
  return (
    <div className="flex flex-col rounded-lg border border-ink-800 bg-ink-900 p-3">
      <div className="mb-2 flex items-center justify-between gap-2">
        <div>
          <div className="text-xs font-semibold text-slate-200">{title}</div>
          <div className="text-[10px] text-slate-500">{subtitle}</div>
        </div>
        <button
          onClick={onCopy}
          className="flex items-center gap-1 rounded bg-ink-800 px-2 py-1 text-[11px] text-slate-300 hover:bg-ink-700"
        >
          {copied ? (
            <>
              <Check size={12} className="text-ok" /> 已复制
            </>
          ) : (
            <>
              <Copy size={12} /> 复制
            </>
          )}
        </button>
      </div>
      <pre className="flex-1 overflow-auto rounded bg-surface-panel p-2.5 font-mono text-[11px] leading-relaxed text-slate-300">
        {code}
      </pre>
    </div>
  );
}
