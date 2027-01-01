import { useEffect, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  FileSearch,
  FolderPlus,
  HardDrive,
  Link2,
  Play,
  RefreshCw,
  Save,
  Search,
  SlidersHorizontal,
  Sparkles,
  Square,
  Trash2,
  X,
} from "lucide-react";
import {
  catalogList,
  configLoad,
  configSave,
  diskFreeSpace,
  downloadCancel,
  downloadList,
  downloadRemove,
  downloadStart,
  engineSwitchMode,
  gpuPlanModel,
  gpuPlanBatch,
  hfListFiles,
  hfSearchModels,
  modelInspect,
  modelPickDir,
  modelPickFile,
  modelsScan,
  onDownloadProgress,
  serverRestart,
  serverStart,
  settingsLoad,
  settingsSave,
  type CatalogModel,
  type DownloadTask,
  type FitPlan,
  type HfFileInfo,
  type HfRepoSummary,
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
  fmtEta,
  fmtNum,
  verdictBadgeCls,
} from "../lib/format";
import { EmptyState, Select } from "../components/ui";
import { useToast } from "../components/Toast";

type TabId = "local" | "catalog" | "hf";

interface Props {
  status: ServerStatus | null;
  onGoConfig?: () => void;
}

export default function ModelsPage({ status, onGoConfig }: Props) {
  const gToast = useToast();
  const [tab, setTab] = useState<TabId>("local");
  const [settings, setSettings] = useState<RadctlSettings | null>(null);
  const [models, setModels] = useState<RadModelInfo[]>([]);
  const [plans, setPlans] = useState<Record<string, FitPlan>>({});
  const [extraPaths, setExtraPaths] = useState<string[]>([]);
  const [activeSlot, setActiveSlot] = useState<string>("");
  const [slots, setSlots] = useState<Array<{ name: string; modelPath: string }>>([]);
  const [newDir, setNewDir] = useState("");
  const [localQuery, setLocalQuery] = useState("");
  const [localFormat, setLocalFormat] = useState<"all" | "rad" | "gguf">("all");
  const [localSort, setLocalSort] = useState<"score" | "size" | "name">("score");
  const [hfLimit, setHfLimit] = useState(24);
  const [hfCustomDraft, setHfCustomDraft] = useState<string | null>(null);
  const [editingPath, setEditingPath] = useState<string | null>(null);
  const [draftPreset, setDraftPreset] = useState<ModelPreset>(emptyPreset());
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  // 下载与目标目录
  const [downloads, setDownloads] = useState<DownloadTask[]>([]);
  const [dlDir, setDlDir] = useState("");
  const [freeBytes, setFreeBytes] = useState<number | null>(null);

  // 精选目录
  const [catalog, setCatalog] = useState<CatalogModel[]>([]);
  const [catFilter, setCatFilter] = useState<"all" | "rad" | "gguf">("all");
  const [catUseCase, setCatUseCase] = useState<"all" | "code" | "reason" | "vision" | "light">("all");
  const [catSort, setCatSort] = useState<"score" | "speed" | "size" | "ctx">("score");
  const [catSearch, setCatSearch] = useState("");
  const [catPlans, setCatPlans] = useState<Record<string, FitPlan>>({});
  const [filePlans, setFilePlans] = useState<Record<string, FitPlan>>({});

  // HF 搜索与仓库文件展开
  const [hfQuery, setHfQuery] = useState("");
  const [hfFormat, setHfFormat] = useState<"all" | "rad" | "gguf">("all");
  const [hfResults, setHfResults] = useState<HfRepoSummary[]>([]);
  const [hfBusy, setHfBusy] = useState(false);
  const [customInput, setCustomInput] = useState("");
  const [expandedRepo, setExpandedRepo] = useState<string | null>(null);
  const [repoFiles, setRepoFiles] = useState<Record<string, HfFileInfo[]>>({});
  const [repoFilesLoading, setRepoFilesLoading] = useState<string | null>(null);
  const [repoFileError, setRepoFileError] = useState<Record<string, string>>({});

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
      // config may not exist yet on fresh non-RDNA4 machines
    }
  };

  const refreshPlansForLocal = async (list: RadModelInfo[]) => {
    if (list.length === 0) {
      setPlans({});
      return;
    }
    try {
      const plansArr = await gpuPlanBatch(
        list.map((m) => ({
          file_size: m.file_size,
          format_kind: m.format_kind,
          architecture: m.architecture,
          n_layers: m.n_layers,
          n_ctx_train: m.n_ctx_train,
          n_expert: m.n_expert,
          has_vision: m.has_vision,
          draft_arch: m.draft_arch,
          preferred_engine: settings?.presets[m.path]?.preferred_engine ?? "auto",
        })),
      );
      const map: Record<string, FitPlan> = {};
      list.forEach((m, i) => {
        if (plansArr[i]) map[m.path] = plansArr[i];
      });
      setPlans(map);
    } catch {
      // ignore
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
      void refreshPlansForLocal(merged);
    } catch (e) {
      setMsg({ ok: false, text: String(e) });
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    (async () => {
      const [s, cat, dls] = await Promise.all([
        settingsLoad().catch(() => null),
        catalogList().catch(() => [] as CatalogModel[]),
        downloadList().catch(() => [] as DownloadTask[]),
      ]);
      setCatalog(cat);
      setDownloads(dls);
      if (s) {
        setSettings(s);
        const firstDir = s.scan_dirs[0] ?? "";
        setDlDir(firstDir);
        if (firstDir) {
          diskFreeSpace(firstDir).then(setFreeBytes).catch(() => {});
        }
        await loadConfigSlots();
        await scan(s.scan_dirs, []);
      } else {
        await loadConfigSlots();
        await scan([], []);
      }
      // 预计算精选目录硬件匹配度
      try {
        const plansArr = await gpuPlanBatch(
          cat.map((c) => ({
            file_size: c.approx_size_bytes,
            format_kind: c.format_kind,
            architecture: c.architecture,
            n_layers: null,
            n_ctx_train: c.n_ctx_train,
            n_expert: c.n_expert,
            has_vision: c.has_vision,
            draft_arch: c.draft_arch,
            preferred_engine: "auto",
          })),
        );
        const cmap: Record<string, FitPlan> = {};
        cat.forEach((c, i) => {
          if (plansArr[i]) cmap[c.id] = plansArr[i];
        });
        setCatPlans(cmap);
      } catch {
        // ignore
      }
    })();
  }, []);

  useEffect(() => {
    if (!dlDir) {
      setFreeBytes(null);
      return;
    }
    diskFreeSpace(dlDir).then(setFreeBytes).catch(() => setFreeBytes(null));
  }, [dlDir]);

  useEffect(() => {
    const un = onDownloadProgress((task) => {
      setDownloads((prev) => {
        const idx = prev.findIndex((x) => x.id === task.id);
        if (idx >= 0) {
          const next = [...prev];
          const prevStatus = prev[idx].status;
          next[idx] = task;
          if (prevStatus !== "completed" && task.status === "completed") {
            gToast.ok(`下载完成：${task.file_name}`);
            void scan();
          } else if (prevStatus !== "failed" && task.status === "failed") {
            gToast.error(`下载失败：${task.file_name}（${task.error ?? "未知错误"}）`);
          }
          return next;
        }
        return [task, ...prev];
      });
    });
    return () => {
      un.then((f) => f()).catch(() => {});
    };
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
      if (!dlDir) setDlDir(dir);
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
    if (!dlDir) setDlDir(d);
    if (settings.scan_dirs.includes(d)) return;
    const next = { ...settings, scan_dirs: [...settings.scan_dirs, d] };
    await persistSettings(next);
    await scan(next.scan_dirs);
  };

  const removeDir = async (dir: string) => {
    if (!settings) return;
    const nextDirs = settings.scan_dirs.filter((d) => d !== dir);
    const next = { ...settings, scan_dirs: nextDirs };
    await persistSettings(next);
    if (dlDir === dir) setDlDir(nextDirs[0] ?? "");
    await scan(nextDirs);
  };

  const pickSingleFile = async () => {
    setMsg(null);
    try {
      const fp = await modelPickFile(settings?.scan_dirs[0]);
      if (!fp) return;
      const nextExtras = extraPaths.includes(fp) ? extraPaths : [...extraPaths, fp];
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

  const startOrRestart = async () => {
    const running = ["starting", "loading", "running"].includes(status?.phase ?? "");
    if (running) await serverRestart();
    else await serverStart();
    window.dispatchEvent(new Event("radctl-model-changed"));
    return running;
  };

  /** 智能适配当前硬件：自动计算最佳引擎与参数并写入配置后启动/重启。 */
  const smartFitAndRun = async (m: RadModelInfo) => {
    if (!m.size_ok) {
      setMsg({ ok: false, text: `模型文件不完整，已阻止启动：${m.parse_error ?? "校验失败"}` });
      return;
    }
    setBusy(true);
    setMsg(null);
    try {
      const s = await settingsLoad();
      const prefEngine = s.presets[m.path]?.preferred_engine ?? "auto";
      const plan = await gpuPlanModel({
        file_size: m.file_size,
        format_kind: m.format_kind,
        architecture: m.architecture,
        n_layers: m.n_layers,
        n_ctx_train: m.n_ctx_train,
        n_expert: m.n_expert,
        has_vision: m.has_vision,
        draft_arch: m.draft_arch,
        preferred_engine: prefEngine,
      });

      if (plan.recommended_engine === "llama" && plan.llama_patch) {
        const nextSettings: RadctlSettings = {
          ...s,
          engine_mode: "llama",
          llama: {
            ...s.llama,
            backend: plan.llama_patch.backend,
            model_path: m.path,
            model_name: displayModelName(m.name),
            mmproj_path: m.mmproj_path ?? "",
            ctx_size: plan.llama_patch.ctx_size,
            n_gpu_layers: plan.llama_patch.n_gpu_layers,
            split_mode: plan.llama_patch.split_mode,
            tensor_split: plan.llama_patch.tensor_split,
            cache_type_k: plan.llama_patch.cache_type_k,
            cache_type_v: plan.llama_patch.cache_type_v,
            flash_attn: plan.llama_patch.flash_attn,
            batch_size: plan.llama_patch.batch_size,
            ubatch_size: plan.llama_patch.ubatch_size,
          },
        };
        await settingsSave(nextSettings);
        setSettings(nextSettings);
        await engineSwitchMode("llama", false);
        const running = await startOrRestart();
        const text = `已智能适配 ${displayModelName(m.name)} → llama-server (${plan.llama_patch.backend.toUpperCase()}, ngl=${plan.llama_patch.n_gpu_layers}, ctx=${Math.round(plan.llama_patch.ctx_size / 1024)}K) 并${running ? "重启" : "启动"}`;
        setMsg({ ok: true, text });
        gToast.ok(text);
        return;
      }

      // standard radiance 路径
      const cfg = await configLoad();
      const ex = extractForm(cfg.yaml);
      if (!ex.form) throw new Error("解析 radiance.yaml 失败：" + ex.errors.join("；"));
      const preset = plan.standard_preset ?? s.presets[m.path];
      const nextMemory = { ...ex.form.memory };
      if (preset?.host_headroom_mib != null) {
        nextMemory["host-headroom-mib"] = String(preset.host_headroom_mib);
      }
      if (preset?.gpu_headroom_mib != null) {
        nextMemory["gpu-headroom-mib"] = String(preset.gpu_headroom_mib);
      }
      const nextForm = {
        ...ex.form,
        memory: nextMemory,
        models: ex.form.models.map((item) => {
          if (item.name !== activeSlot) return item;
          return {
            ...item,
            fields: applyPresetToModelFields({ ...item.fields, model: m.path }, preset),
          };
        }),
      };
      if (!nextForm.models.some((x) => x.name === activeSlot)) {
        nextForm.models.push({
          name: activeSlot,
          fields: applyPresetToModelFields({ model: m.path }, preset),
        });
      }
      const applied = applyForm(cfg.yaml, ex.form, nextForm);
      if (applied.errors.length > 0 || !applied.yaml) throw new Error(applied.errors.join("；"));
      await configSave(applied.yaml);
      await engineSwitchMode("standard", false);
      const nextSettings: RadctlSettings = { ...s, engine_mode: "standard" };
      await settingsSave(nextSettings);
      setSettings(nextSettings);
      await loadConfigSlots();
      const running = await startOrRestart();
      const text = `已智能适配 ${displayModelName(m.name)} → 标准 Radiance (${plan.verdict_label}) 并${running ? "重启" : "启动"}`;
      setMsg({ ok: true, text });
      gToast.ok(text);
    } catch (e) {
      setMsg({ ok: false, text: String(e) });
      gToast.error(String(e));
    } finally {
      setBusy(false);
    }
  };

  const switchToModel = async (m: RadModelInfo, restart: boolean) => {
    if (!m.size_ok) {
      setMsg({ ok: false, text: `模型文件不完整，已阻止切换：${m.parse_error ?? "校验失败"}` });
      return;
    }
    setBusy(true);
    setMsg(null);
    try {
      const s = await settingsLoad();
      if (m.format_kind === "gguf") {
        const nextSettings: RadctlSettings = {
          ...s,
          engine_mode: "llama",
          llama: {
            ...s.llama,
            model_path: m.path,
            model_name: displayModelName(m.name),
            mmproj_path: m.mmproj_path ?? "",
          },
        };
        await settingsSave(nextSettings);
        setSettings(nextSettings);
        await engineSwitchMode("llama", false);
        if (restart) {
          const running = await startOrRestart();
          const text = `已切换到 GGUF 模型 ${displayModelName(m.name)} (llama-server) 并${running ? "重启" : "启动"}`;
          setMsg({ ok: true, text });
          gToast.ok(text);
        } else {
          const text = `已绑定 llama-server 模型为 ${displayModelName(m.name)}`;
          setMsg({ ok: true, text });
          gToast.ok(text);
        }
        return;
      }

      const cfg = await configLoad();
      const ex = extractForm(cfg.yaml);
      if (!ex.form) throw new Error("解析 radiance.yaml 失败：" + ex.errors.join("；"));
      const preset = s.presets[m.path];
      const nextMemory = { ...ex.form.memory };
      if (preset?.host_headroom_mib != null) {
        nextMemory["host-headroom-mib"] = String(preset.host_headroom_mib);
      }
      const nextForm = {
        ...ex.form,
        memory: nextMemory,
        models: ex.form.models.map((item) => {
          if (item.name !== activeSlot) return item;
          return {
            ...item,
            fields: applyPresetToModelFields({ ...item.fields, model: m.path }, preset),
          };
        }),
      };
      if (!nextForm.models.some((x) => x.name === activeSlot)) {
        nextForm.models.push({
          name: activeSlot,
          fields: applyPresetToModelFields({ model: m.path }, preset),
        });
      }
      const applied = applyForm(cfg.yaml, ex.form, nextForm);
      if (applied.errors.length > 0 || !applied.yaml) throw new Error(applied.errors.join("；"));
      await configSave(applied.yaml);
      await loadConfigSlots();
      if (restart) {
        await engineSwitchMode("standard", false);
        const running = await startOrRestart();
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

  const toggleRepoFiles = async (repoId: string) => {
    if (expandedRepo === repoId) {
      setExpandedRepo(null);
      return;
    }
    setExpandedRepo(repoId);
    if (repoFiles[repoId]) return;
    setRepoFilesLoading(repoId);
    setRepoFileError((prev) => ({ ...prev, [repoId]: "" }));
    try {
      const files = await hfListFiles(repoId);
      setRepoFiles((prev) => ({ ...prev, [repoId]: files }));
      // 为每个非 mmproj 模型文件批量计算本机 FitPlan（一次探测算多模型）
      const modelFiles = files
        .filter((f) => f.kind !== "mmproj" && f.size_bytes > 0)
        .slice(0, 32);
      try {
        const plans = await gpuPlanBatch(
          modelFiles.map((f) => ({
            file_size: f.size_bytes,
            format_kind: f.kind === "rad" ? "rad" : "gguf",
            architecture: null,
            n_layers: null,
            n_ctx_train: null,
            n_expert: null,
            has_vision: false,
            draft_arch: null,
            preferred_engine: "auto",
          })),
        );
        setFilePlans((prev) => {
          const next = { ...prev };
          modelFiles.forEach((f, i) => {
            if (plans[i]) next[f.path] = plans[i];
          });
          return next;
        });
      } catch {
        // 评分失败不阻断文件列表展示
      }
    } catch (e) {
      setRepoFileError((prev) => ({ ...prev, [repoId]: String(e) }));
    } finally {
      setRepoFilesLoading(null);
    }
  };

  const triggerDownload = async (args: {
    repoId: string;
    fileName: string;
    url: string;
    expectedSize: number;
    sha256?: string | null;
  }) => {
    const dest = dlDir.trim() || settings?.scan_dirs[0] || "";
    if (!dest) {
      gToast.error("请先添加或选择下载目标目录");
      return;
    }
    setMsg(null);
    try {
      const task = await downloadStart({
        repoId: args.repoId,
        fileName: args.fileName,
        url: args.url,
        destDir: dest,
        expectedSize: args.expectedSize,
        sha256Expected: args.sha256 ?? null,
      });
      setDownloads((prev) => [task, ...prev.filter((x) => x.id !== task.id)]);
      gToast.ok(`已开始下载：${args.fileName}`);
    } catch (e) {
      setMsg({ ok: false, text: String(e) });
      gToast.error(String(e));
    }
  };

  const runHfSearch = async (limit = hfLimit) => {
    setHfBusy(true);
    setMsg(null);
    try {
      const res = await hfSearchModels(hfQuery, hfFormat, limit);
      setHfResults(res);
    } catch (e) {
      setMsg({ ok: false, text: String(e) });
    } finally {
      setHfBusy(false);
    }
  };

  const handleCustomRepoOrUrl = async () => {
    const raw = customInput.trim();
    if (!raw) return;
    if (raw.startsWith("http://") || raw.startsWith("https://")) {
      const fileName = raw.split("?")[0].split("/").pop() || "model.gguf";
      await triggerDownload({
        repoId: "custom-url",
        fileName,
        url: raw,
        expectedSize: 0,
      });
      setCustomInput("");
      return;
    }
    const repo = raw.replace(/^https?:\/\/huggingface\.co\//i, "").replace(/\/$/, "");
    if (repo.includes("/")) {
      setTab("hf");
      if (!hfResults.some((r) => r.repo_id === repo)) {
        setHfResults((prev) => [
          {
            repo_id: repo,
            author: repo.split("/")[0],
            downloads: 0,
            likes: 0,
            updated_at: "",
            pipeline_tag: "",
            tags: [],
            detected_format: "unknown",
          },
          ...prev,
        ]);
      }
      await toggleRepoFiles(repo);
      setCustomInput("");
    } else {
      setMsg({ ok: false, text: "请输入 owner/repo 格式的 HF 仓库名，或以 https:// 开头的直链。" });
    }
  };

  const currentPath = slots.find((s) => s.name === activeSlot)?.modelPath ?? "";
  const activeDownloads = downloads.filter((d) =>
    ["queued", "downloading", "verifying"].includes(d.status),
  );
  const filteredCatalog = catalog
    .filter((c) => {
      if (catFilter !== "all" && c.format_kind !== catFilter) return false;
      const hay = `${c.category} ${c.tags.join(" ")} ${c.description}`.toLowerCase();
      if (catUseCase === "code" && !(hay.includes("代码") || hay.includes("coder") || hay.includes("主力"))) return false;
      if (catUseCase === "reason" && !(hay.includes("推理") || hay.includes("moe") || hay.includes("高质量"))) return false;
      if (catUseCase === "vision" && !c.has_vision) return false;
      if (catUseCase === "light" && c.approx_size_bytes > 10 * 1024 ** 3) return false;
      const q = catSearch.trim().toLowerCase();
      if (!q) return true;
      return (
        c.display_name.toLowerCase().includes(q) ||
        c.repo_id.toLowerCase().includes(q) ||
        c.description.toLowerCase().includes(q) ||
        c.tags.some((t) => t.toLowerCase().includes(q))
      );
    })
    .sort((a, b) => {
      const pa = catPlans[a.id];
      const pb = catPlans[b.id];
      if (catSort === "speed") return (pb?.est_tps ?? -1) - (pa?.est_tps ?? -1);
      if (catSort === "size") return a.approx_size_bytes - b.approx_size_bytes;
      if (catSort === "ctx") return b.n_ctx_train - a.n_ctx_train;
      return (pb?.scores?.total ?? -1) - (pa?.scores?.total ?? -1);
    });

  const filteredModels = models
    .filter((m) => {
      if (localFormat !== "all" && m.format_kind !== localFormat) return false;
      const q = localQuery.trim().toLowerCase();
      if (!q) return true;
      return (
        m.name.toLowerCase().includes(q) ||
        m.path.toLowerCase().includes(q) ||
        (m.architecture ?? "").toLowerCase().includes(q)
      );
    })
    .sort((a, b) => {
      if (localSort === "size") return a.file_size - b.file_size;
      if (localSort === "name") return a.name.localeCompare(b.name);
      return (plans[b.path]?.scores?.total ?? -1) - (plans[a.path]?.scores?.total ?? -1);
    });

  return (
    <div className="flex h-full flex-col gap-3 overflow-auto p-4">
      {/* 顶部工具栏与 3 标签切换 */}
      <div className="flex shrink-0 flex-wrap items-center gap-2 rounded-lg border border-ink-800 bg-ink-900 p-3">
        <div className="flex rounded-md bg-ink-800 p-0.5 text-xs">
          <TabBtn active={tab === "local"} onClick={() => setTab("local")}>
            本地模型 ({models.length})
          </TabBtn>
          <TabBtn active={tab === "catalog"} onClick={() => setTab("catalog")}>
            精选目录 ({catalog.length})
          </TabBtn>
          <TabBtn active={tab === "hf"} onClick={() => setTab("hf")}>
            Hugging Face 搜索
          </TabBtn>
        </div>

        {activeDownloads.length > 0 && (
          <span className="rounded bg-accent/20 px-2 py-0.5 font-mono text-[10px] text-accent">
            下载中 {activeDownloads.length}
          </span>
        )}

        <div className="ml-auto flex flex-wrap items-center gap-2">
          {tab === "local" ? (
            <>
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
                <FileSearch size={13} /> 浏览模型…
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
            </>
          ) : (
            <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-400">
              <span>下载至</span>
              <Select
                size="xs"
                value={dlDir}
                onChange={setDlDir}
                options={(settings?.scan_dirs ?? []).map((d) => ({ value: d, label: d }))}
                placeholder="选择目录"
                className="max-w-[240px]"
              />
              {freeBytes != null && (
                <span className="rounded bg-ink-800 px-2 py-0.5 font-mono text-[10px] text-slate-300">
                  剩余 {fmtBytes(freeBytes)}
                </span>
              )}
              <button
                onClick={addDirPicked}
                className="flex items-center gap-1 rounded bg-ink-800 px-2 py-1 text-[11px] text-slate-300 hover:bg-ink-700"
              >
                <FolderPlus size={12} /> 新建/添加目录
              </button>
              <span className="ml-2">HF 来源</span>
              <Select
                size="xs"
                value={
                  hfCustomDraft !== null
                    ? "custom"
                    : settings?.hf_endpoint === "https://hf-mirror.com"
                      ? "https://hf-mirror.com"
                      : settings?.hf_endpoint
                        ? "custom"
                        : ""
                }
                onChange={(v) => {
                  if (v === "custom") {
                    setHfCustomDraft(settings?.hf_endpoint ?? "");
                    return;
                  }
                  setHfCustomDraft(null);
                  persistSettings({ ...(settings ?? ({} as RadctlSettings)), hf_endpoint: v });
                }}
                options={[
                  { value: "", label: "官方 huggingface.co" },
                  { value: "https://hf-mirror.com", label: "hf-mirror（国内镜像）" },
                  { value: "custom", label: "自定义…" },
                ]}
                className="max-w-[200px]"
              />
              {hfCustomDraft !== null && (
                <>
                  <input
                    value={hfCustomDraft}
                    onChange={(e) => setHfCustomDraft(e.target.value)}
                    placeholder="https://…"
                    className="min-w-[180px] flex-1 rounded border border-ink-700 bg-surface px-2 py-1 font-mono text-[11px] text-slate-200 outline-none focus:border-accent/50"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      const v = hfCustomDraft.trim();
                      if (!/^https?:\/\//.test(v)) {
                        gToast.error("自定义镜像地址需以 http:// 或 https:// 开头");
                        return;
                      }
                      persistSettings({ ...(settings ?? ({} as RadctlSettings)), hf_endpoint: v });
                      setHfCustomDraft(null);
                      gToast.ok("已应用自定义 HF 镜像源（仅影响新任务）");
                    }}
                    className="rounded bg-accent/20 px-2.5 py-1 text-[11px] font-medium text-accent hover:bg-accent/30"
                  >
                    应用
                  </button>
                </>
              )}
              <span className="text-[10px] text-slate-500">切换仅影响新任务，HF_ENDPOINT 环境变量优先</span>
            </div>
          )}
        </div>
      </div>

      {/* 全局下载队列条 */}
      {downloads.length > 0 && (
        <div className="shrink-0 space-y-2 rounded-lg border border-accent/30 bg-ink-900 p-3">
          <div className="flex items-center justify-between text-[11px] font-medium text-slate-300">
            <span className="flex items-center gap-1.5">
              <Download size={13} className="text-accent" /> 下载任务 ({downloads.length})
            </span>
            <span className="text-[10px] text-slate-500">支持断点续传（.part）与 SHA-256 校验</span>
          </div>
          {downloads.map((d) => {
            const pct =
              d.total_bytes > 0
                ? Math.min(100, Math.round((d.downloaded_bytes / d.total_bytes) * 100))
                : 0;
            const active = ["queued", "downloading", "verifying"].includes(d.status);
            return (
              <div key={d.id} className="rounded border border-ink-800 bg-[#0a0e18] p-2 text-[11px]">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="truncate font-mono text-slate-200">{d.file_name}</span>
                  <span
                    className={`rounded px-1.5 py-0.5 text-[10px] ${
                      d.status === "completed"
                        ? "bg-ok/20 text-ok"
                        : d.status === "failed"
                          ? "bg-err/20 text-err"
                          : d.status === "cancelled"
                            ? "bg-ink-700 text-slate-400"
                            : "bg-accent/20 text-accent"
                    }`}
                  >
                    {d.status === "downloading"
                      ? `下载中 ${pct}%`
                      : d.status === "verifying"
                        ? "校验 SHA-256…"
                        : d.status === "completed"
                          ? d.sha256_ok === true
                            ? "已完成 · 哈希通过"
                            : "已完成"
                          : d.status === "cancelled"
                            ? "已暂停"
                            : "失败"}
                  </span>
                  <span className="ml-auto font-mono text-[10px] text-slate-400">
                    {fmtBytes(d.downloaded_bytes)}
                    {d.total_bytes > 0 ? ` / ${fmtBytes(d.total_bytes)}` : ""}
                    {d.speed_bps > 0 ? ` · ${fmtBytes(d.speed_bps)}/s` : ""}
                    {d.eta_secs != null && active ? ` · 剩 ${fmtEta(d.eta_secs)}` : ""}
                  </span>
                  {active && (
                    <button
                      onClick={() => downloadCancel(d.id).catch(() => {})}
                      className="flex items-center gap-0.5 rounded bg-warn/20 px-1.5 py-0.5 text-[10px] text-warn hover:bg-warn/30"
                    >
                      <Square size={9} /> 暂停
                    </button>
                  )}
                  {!active && (d.status === "cancelled" || d.status === "failed") && (
                    <button
                      onClick={() =>
                        triggerDownload({
                          repoId: d.repo_id,
                          fileName: d.file_name,
                          url: d.url,
                          expectedSize: d.total_bytes,
                          sha256: d.sha256_expected,
                        })
                      }
                      className="flex items-center gap-0.5 rounded bg-accent/20 px-1.5 py-0.5 text-[10px] text-accent hover:bg-accent/30"
                    >
                      <Play size={9} /> 续传
                    </button>
                  )}
                  <button
                    onClick={() => {
                      downloadRemove(d.id).catch(() => {});
                      setDownloads((prev) => prev.filter((x) => x.id !== d.id));
                    }}
                    className="rounded p-0.5 text-slate-500 hover:text-err"
                    title="从列表移除"
                  >
                    <X size={12} />
                  </button>
                </div>
                {active && (
                  <div className="mt-1.5 h-1.5 overflow-hidden rounded bg-ink-800">
                    <div
                      className="h-full rounded bg-accent transition-[width] duration-300"
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                )}
                {d.error && <div className="mt-1 text-[10px] text-err">{d.error}</div>}
              </div>
            );
          })}
        </div>
      )}

      {msg && (
        <div
          className={`shrink-0 rounded px-3 py-2 text-xs ${
            msg.ok ? "bg-ok/10 text-ok" : "bg-err/10 text-err"
          }`}
        >
          {msg.text}
        </div>
      )}

      {/* ---------- Tab 1: 本地模型 ---------- */}
      {tab === "local" && (
        <>
          <div className="shrink-0 rounded-lg border border-ink-800 bg-ink-900 p-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[11px] font-medium text-slate-400">扫描目录</span>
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

          {models.length > 0 && (
            <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-400">
              <div className="relative flex-1 min-w-[200px]">
                <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-500" />
                <input
                  value={localQuery}
                  onChange={(e) => setLocalQuery(e.target.value)}
                  placeholder="筛选本地模型名、路径或架构…"
                  className="w-full rounded border border-ink-700 bg-surface py-1 pl-8 pr-2 text-xs text-slate-200 outline-none focus:border-accent/50"
                />
              </div>
              <Select
                size="xs"
                value={localFormat}
                onChange={(v) => setLocalFormat(v as "all" | "rad" | "gguf")}
                options={[
                  { value: "all", label: "全部格式" },
                  { value: "rad", label: "仅 .rad" },
                  { value: "gguf", label: "仅 .gguf" },
                ]}
              />
              <Select
                size="xs"
                value={localSort}
                onChange={(v) => setLocalSort(v as "score" | "size" | "name")}
                options={[
                  { value: "score", label: "按评分" },
                  { value: "size", label: "按体积" },
                  { value: "name", label: "按名称" },
                ]}
              />
            </div>
          )}

          {filteredModels.length === 0 ? (
            <EmptyState
              icon={<HardDrive size={28} className="text-ink-700" />}
              className="flex-1 justify-center p-8"
              action={
                models.length > 0 ? (
                  <button
                    onClick={() => {
                      setLocalQuery("");
                      setLocalFormat("all");
                      setLocalSort("score");
                    }}
                    className="rounded bg-ink-800 px-3 py-1 text-slate-300 hover:bg-ink-700"
                  >
                    清除筛选
                  </button>
                ) : (
                  <div className="flex gap-2">
                    <button
                      onClick={() => setTab("catalog")}
                      className="rounded bg-accent/20 px-3 py-1 text-accent hover:bg-accent/30"
                    >
                      去精选目录下载 →
                    </button>
                    <button
                      onClick={pickSingleFile}
                      className="rounded bg-ink-800 px-3 py-1 text-slate-300 hover:bg-ink-700"
                    >
                      浏览本地文件…
                    </button>
                  </div>
                )
              }
            >
              {models.length === 0
                ? "未扫描到 .rad 或 .gguf 模型文件"
                : "没有符合当前筛选的模型（试试清除筛选）"}
            </EmptyState>
          ) : (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {filteredModels.map((m) => {
                const isGguf = m.format_kind === "gguf";
                const isStdActive = !isGguf && currentPath === m.path;
                const isLlBound = isGguf && settings?.llama?.model_path === m.path;
                const rawMode = status?.engine_mode ?? settings?.engine_mode;
                const effMode = rawMode === "llama" ? "llama" : "standard";
                const isRunningThis =
                  status?.phase === "running" &&
                  ((effMode === "llama" && isLlBound) ||
                    (effMode === "standard" && isStdActive));
                const isActive =
                  (effMode === "llama" && isLlBound) ||
                  (effMode === "standard" && isStdActive);
                const hasPreset = Boolean(settings?.presets[m.path]);
                const editing = editingPath === m.path;
                const plan = plans[m.path];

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
                          <span
                            className={`rounded px-1.5 py-0.5 font-mono text-[10px] font-medium ${
                              isGguf ? "bg-ok/15 text-ok" : "bg-accent/15 text-accent"
                            }`}
                          >
                            {isGguf ? "GGUF" : "RAD"}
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
                          {isLlBound && (
                            <span className="rounded bg-ok/15 px-1.5 py-0.5 text-[10px] font-medium text-ok">
                              llama-server 绑定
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
                          m.size_ok ? "bg-ok/15 text-ok" : "bg-err/15 text-err"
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
                      {m.shard_count > 1 && <Tag label={`${m.shard_count} 分片`} />}
                      {m.format && <Tag label={m.format} />}
                      {m.architecture && <Tag label={m.architecture} accent />}
                      {m.source_quant && <Tag label={m.source_quant} />}
                      {m.n_layers != null && <Tag label={`${m.n_layers} 层`} />}
                      {m.n_ctx_train != null && <Tag label={`训练上下文 ${fmtNum(m.n_ctx_train)}`} />}
                      {m.n_expert != null && m.n_expert > 0 && (
                        <Tag label={`MoE ${m.n_expert} 专家`} warn />
                      )}
                      {m.has_vision && <Tag label={m.mmproj_path ? "视觉 (已含mmproj)" : "视觉"} ok />}
                      {m.draft_arch && (
                        <Tag
                          label={`${m.draft_arch}${m.draft_block_size ? ` ×${m.draft_block_size}` : ""}`}
                          ok
                        />
                      )}
                    </div>

                    {/* 硬件自适应评估结果条 */}
                    {plan && (
                      <div className="mt-2.5 rounded border border-ink-800 bg-[#0a0e18] px-2.5 py-1.5 text-[11px]">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${verdictBadgeCls(plan.verdict)}`}>
                            {plan.verdict_label}
                          </span>
                          <span className="font-mono text-[10px] text-slate-400">
                            推荐上下文 {Math.round(plan.recommended_ctx / 1024)}K
                            {plan.recommended_llama_backend
                              ? ` · ${plan.recommended_llama_backend.toUpperCase()}`
                              : ""}
                          </span>
                          <span className="ml-auto font-mono text-[10px] text-slate-500">
                            估 VRAM {fmtBytes(plan.est_vram_bytes)} / RAM {fmtBytes(plan.est_ram_bytes)}
                          </span>
                        </div>
                        <div className="mt-1 text-[10px] text-slate-400">{plan.reason}</div>
                      </div>
                    )}

                    {m.parse_error && (
                      <div className="mt-2 rounded bg-err/10 px-2 py-1 text-[11px] text-err">
                        {m.parse_error}
                      </div>
                    )}

                    {/* 操作按钮 */}
                    <div className="mt-3 flex flex-wrap items-center gap-2">
                      <button
                        onClick={() => smartFitAndRun(m)}
                        disabled={busy || !m.size_ok}
                        className="flex items-center gap-1 rounded bg-accent/20 px-2.5 py-1 text-xs font-medium text-accent hover:bg-accent/30 disabled:cursor-not-allowed disabled:opacity-40"
                        title="按当前显卡与内存自动生成最优参数并启动"
                      >
                        <Sparkles size={12} /> 智能适配启动
                      </button>
                      <button
                        onClick={() => switchToModel(m, true)}
                        disabled={busy || !m.size_ok}
                        className="flex items-center gap-1 rounded bg-ok/20 px-2.5 py-1 text-xs font-medium text-ok hover:bg-ok/30 disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        <Play size={12} /> 直接启动
                      </button>
                      {!isGguf && (
                        <button
                          onClick={() => switchToModel(m, false)}
                          disabled={busy || !m.size_ok}
                          className="flex items-center gap-1 rounded bg-ink-800 px-2.5 py-1 text-xs text-slate-300 hover:bg-ink-700 disabled:cursor-not-allowed disabled:opacity-40"
                        >
                          <Save size={12} /> 仅写入配置
                        </button>
                      )}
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
                                  await persistSettings({ ...settings, presets: nextPresets });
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
                            label="preferred_engine"
                            value={draftPreset.preferred_engine ?? ""}
                            options={isGguf ? ["llama"] : ["standard"]}
                            onChange={(v) =>
                              setDraftPreset({ ...draftPreset, preferred_engine: v || null })
                            }
                          />
                          {!isGguf ? (
                            <>
                              <PresetSelect
                                label="kv-cache-dtype"
                                value={draftPreset.kv_cache_dtype ?? ""}
                                options={["bf16", "i8", "i6r", "i4r", "fp8"]}
                                onChange={(v) =>
                                  setDraftPreset({ ...draftPreset, kv_cache_dtype: v || null })
                                }
                              />
                              <PresetSelect
                                label="state-cache-dtype"
                                value={draftPreset.state_cache_dtype ?? ""}
                                options={["f32", "f16"]}
                                onChange={(v) =>
                                  setDraftPreset({ ...draftPreset, state_cache_dtype: v || null })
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
                                  setDraftPreset({ ...draftPreset, max_num_batched_tokens: v })
                                }
                              />
                              <PresetNum
                                label="prefix-cache-mib"
                                value={draftPreset.prefix_cache_mib}
                                onChange={(v) =>
                                  setDraftPreset({ ...draftPreset, prefix_cache_mib: v })
                                }
                              />
                              <PresetSelect
                                label="placement"
                                value={draftPreset.placement ?? ""}
                                options={["all_vram", "expert_tiered", "layer_offload", "auto"]}
                                onChange={(v) =>
                                  setDraftPreset({ ...draftPreset, placement: v || null })
                                }
                              />
                              <PresetSelect
                                label="ngram-placement"
                                value={draftPreset.ngram_placement ?? ""}
                                options={["auto", "vram", "ram", "disk"]}
                                onChange={(v) =>
                                  setDraftPreset({ ...draftPreset, ngram_placement: v || null })
                                }
                              />
                              <PresetNum
                                label="host-pool-mib"
                                value={draftPreset.host_pool_mib ?? null}
                                onChange={(v) =>
                                  setDraftPreset({ ...draftPreset, host_pool_mib: v })
                                }
                              />
                              <PresetNum
                                label="host-headroom-mib"
                                value={draftPreset.host_headroom_mib ?? null}
                                onChange={(v) =>
                                  setDraftPreset({ ...draftPreset, host_headroom_mib: v })
                                }
                              />
                            </>
                          ) : (
                            <>
                              <PresetNum
                                label="max-model-len (ctx)"
                                value={draftPreset.max_model_len}
                                onChange={(v) =>
                                  setDraftPreset({ ...draftPreset, max_model_len: v })
                                }
                              />
                              <PresetNum
                                label="n_gpu_layers (-1=全)"
                                value={draftPreset.n_gpu_layers ?? null}
                                onChange={(v) =>
                                  setDraftPreset({ ...draftPreset, n_gpu_layers: v })
                                }
                              />
                            </>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}

      {/* ---------- Tab 2: 精选目录 ---------- */}
      {tab === "catalog" && (
        <>
          <div className="flex shrink-0 flex-wrap items-center gap-2 rounded-lg border border-ink-800 bg-ink-900 p-3 text-xs">
            <div className="flex rounded bg-ink-800 p-0.5 text-[11px]">
              {(
                [
                  ["all", "全部"],
                  ["gguf", "GGUF · 全 AMD 通用"],
                  ["rad", "RAD · RDNA4 极速"],
                ] as const
              ).map(([k, lbl]) => (
                <button
                  key={k}
                  onClick={() => setCatFilter(k)}
                  className={`rounded px-2 py-0.5 ${
                    catFilter === k ? "bg-ink-600 text-white" : "text-slate-400 hover:text-slate-200"
                  }`}
                >
                  {lbl}
                </button>
              ))}
            </div>
            <div className="flex flex-wrap rounded bg-ink-800 p-0.5 text-[11px]">
              {(
                [
                  ["all", "全用途"],
                  ["code", "代码"],
                  ["reason", "推理"],
                  ["vision", "多模态"],
                  ["light", "轻量"],
                ] as const
              ).map(([k, lbl]) => (
                <button
                  key={k}
                  onClick={() => setCatUseCase(k)}
                  className={`rounded px-2 py-0.5 ${
                    catUseCase === k ? "bg-accent/25 text-accent" : "text-slate-400 hover:text-slate-200"
                  }`}
                >
                  {lbl}
                </button>
              ))}
            </div>
            <Select
              size="xs"
              value={catSort}
              onChange={(v) => setCatSort(v as "score" | "speed" | "size" | "ctx")}
              options={[
                { value: "score", label: "按综合评分" },
                { value: "speed", label: "按预估速度" },
                { value: "size", label: "按体积升序" },
                { value: "ctx", label: "按上下文" },
              ]}
              className="w-28"
            />
            <div className="relative flex-1 min-w-[180px]">
              <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-500" />
              <input
                value={catSearch}
                onChange={(e) => setCatSearch(e.target.value)}
                placeholder="筛选精选模型名、架构或标签…"
                className="w-full rounded border border-ink-700 bg-[#070b12] py-1 pl-8 pr-2 text-xs text-slate-200 outline-none focus:border-accent/50"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {filteredCatalog.map((c) => {
              const plan = catPlans[c.id];
              const isExp = expandedRepo === c.repo_id;
              const files = repoFiles[c.repo_id];
              return (
                <div key={c.id} className="rounded-lg border border-ink-800 bg-ink-900 p-3.5">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-sm font-semibold text-slate-100" title={c.display_name}>
                          {c.display_name}
                        </span>
                        <span
                          className={`shrink-0 rounded px-1.5 py-0.5 font-mono text-[10px] ${
                            c.format_kind === "gguf"
                              ? "bg-ok/15 text-ok"
                              : "bg-accent/15 text-accent"
                          }`}
                        >
                          {c.format_kind.toUpperCase()}
                        </span>
                      </div>
                      <div className="mt-0.5 truncate font-mono text-[10px] text-slate-500">{c.repo_id}</div>
                    </div>
                    {plan && (
                      <span
                        className={`shrink-0 rounded px-2 py-0.5 text-[10px] font-medium ${verdictBadgeCls(plan.verdict)}`}
                        title={plan.reason}
                      >
                        {plan.verdict_label}
                      </span>
                    )}
                  </div>

                  <p className="mt-2 text-xs text-slate-400">{c.description}</p>

                  <div className="mt-2 flex flex-wrap gap-1.5 text-[10px]">
                    <Tag label={`约 ${fmtBytes(c.approx_size_bytes)}`} />
                    <Tag label={c.quant} />
                    <Tag label={c.category} />
                    <Tag label={c.min_tier_label} accent />
                    {c.has_vision && <Tag label="视觉" ok />}
                    {c.draft_arch && <Tag label={c.draft_arch} ok />}
                  </div>

                  {plan && (
                    <div className="mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-1 rounded border border-ink-800/80 bg-[#070b12] px-2 py-1.5 text-[10px]">
                      <span className="font-mono font-semibold text-slate-100">
                        综合 {plan.scores.total}
                      </span>
                      {plan.est_tps != null && (
                        <span className="font-mono text-ok">
                          估算 ~{plan.est_tps.toFixed(0)} t/s
                        </span>
                      )}
                      <span className="text-slate-400">
                        适配 <b className="font-mono text-slate-200">{plan.scores.fit}</b>
                      </span>
                      <span className="text-slate-400">
                        速度 <b className="font-mono text-slate-200">{plan.scores.speed}</b>
                      </span>
                      <span className="text-slate-400">
                        质量 <b className="font-mono text-slate-200">{plan.scores.quality}</b>
                      </span>
                      <span className="text-slate-400">
                        上下文 <b className="font-mono text-slate-200">{plan.scores.context}</b>
                      </span>
                    </div>
                  )}

                  <div className="mt-3 flex flex-wrap items-center gap-2">
                    {c.file_name && (
                      <button
                        onClick={() =>
                          triggerDownload({
                            repoId: c.repo_id,
                            fileName: c.file_name!,
                            url: `https://huggingface.co/${c.repo_id}/resolve/main/${c.file_name}`,
                            expectedSize: c.approx_size_bytes,
                            sha256: c.sha256,
                          })
                        }
                        className="flex items-center gap-1 rounded bg-accent/20 px-2.5 py-1 text-xs font-medium text-accent hover:bg-accent/30"
                      >
                        <Download size={12} /> 一键下载
                      </button>
                    )}
                    <button
                      onClick={() => toggleRepoFiles(c.repo_id)}
                      className="flex items-center gap-1 rounded bg-ink-800 px-2.5 py-1 text-xs text-slate-300 hover:bg-ink-700"
                    >
                      <FileSearch size={12} /> {isExp ? "收起文件" : "查看文件 / 选量化"}
                    </button>
                  </div>

                  {isExp && (
                    <RepoFilesPanel
                      loading={repoFilesLoading === c.repo_id}
                      error={repoFileError[c.repo_id]}
                      files={files}
                      filePlans={filePlans}
                      onDownload={(f) =>
                        triggerDownload({
                          repoId: f.repo_id,
                          fileName: f.file_name,
                          url: f.download_url,
                          expectedSize: f.size_bytes,
                          sha256: f.sha256,
                        })
                      }
                    />
                  )}
                </div>
              );
            })}
          </div>
        </>
      )}

      {/* ---------- Tab 3: Hugging Face 搜索 ---------- */}
      {tab === "hf" && (
        <>
          <div className="space-y-2 rounded-lg border border-ink-800 bg-ink-900 p-3">
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative flex-1 min-w-[220px]">
                <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-500" />
                <input
                  value={hfQuery}
                  onChange={(e) => setHfQuery(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && runHfSearch()}
                  placeholder="搜索 Hugging Face 模型（如 qwen3、gemma4、deepseek、coder）…"
                  className="w-full rounded border border-ink-700 bg-[#070b12] py-1.5 pl-8 pr-2 text-xs text-slate-200 outline-none focus:border-accent/50"
                />
              </div>
              <Select
                size="xs"
                value={hfFormat}
                onChange={(v) => setHfFormat(v as "all" | "rad" | "gguf")}
                options={[
                  { value: "all", label: "全部格式" },
                  { value: "gguf", label: "仅 .gguf" },
                  { value: "rad", label: "仅 .rad (Radiance)" },
                ]}
              />
              <button
                onClick={() => runHfSearch()}
                disabled={hfBusy}
                className="flex items-center gap-1 rounded bg-accent/20 px-3 py-1.5 text-xs font-medium text-accent hover:bg-accent/30 disabled:opacity-40"
              >
                <Search size={12} /> {hfBusy ? "搜索中…" : "搜索"}
              </button>
              {hfResults.length > 0 && hfLimit < 50 && (
                <button
                  onClick={() => {
                    const next = Math.min(50, hfLimit + 24);
                    setHfLimit(next);
                    runHfSearch(next);
                  }}
                  disabled={hfBusy}
                  className="rounded bg-ink-800 px-3 py-1.5 text-xs text-slate-300 hover:bg-ink-700 disabled:opacity-40"
                >
                  加载更多（当前 {hfLimit} 条）
                </button>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2 border-t border-ink-800 pt-2">
              <Link2 size={13} className="text-slate-500" />
              <input
                value={customInput}
                onChange={(e) => setCustomInput(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && handleCustomRepoOrUrl()}
                placeholder="或直接粘贴 HF 仓库名（owner/repo）或模型直链（https://…）"
                className="min-w-[240px] flex-1 rounded border border-ink-700 bg-[#070b12] px-2 py-1 font-mono text-[11px] text-slate-200 outline-none focus:border-accent/50"
              />
              <button
                onClick={handleCustomRepoOrUrl}
                className="rounded bg-ink-800 px-2.5 py-1 text-[11px] text-slate-300 hover:bg-ink-700"
              >
                解析 / 下载
              </button>
            </div>
          </div>

          {hfResults.length === 0 ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-ink-800 bg-ink-900/40 p-8 text-xs text-slate-500">
              <Search size={26} className="text-ink-700" />
              <div>输入关键词搜索 Hugging Face，或直接粘贴 owner/repo 自由挑选任意 .rad / .gguf 量化文件。</div>
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {hfResults.map((r) => {
                const isExp = expandedRepo === r.repo_id;
                return (
                  <div key={r.repo_id} className="rounded-lg border border-ink-800 bg-ink-900 p-3.5">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="truncate font-mono text-sm font-semibold text-slate-100">
                          {r.repo_id}
                        </div>
                        <div className="mt-1 flex flex-wrap gap-1.5 text-[10px]">
                          <Tag
                            label={
                              r.detected_format === "rad"
                                ? "RAD"
                                : r.detected_format === "gguf"
                                  ? "GGUF"
                                  : r.detected_format
                            }
                            accent={r.detected_format === "rad"}
                            ok={r.detected_format === "gguf"}
                          />
                          <Tag label={`下载 ${fmtNum(r.downloads)}`} />
                          <Tag label={`❤ ${fmtNum(r.likes)}`} />
                          {r.pipeline_tag && <Tag label={r.pipeline_tag} />}
                        </div>
                      </div>
                      <button
                        onClick={() => toggleRepoFiles(r.repo_id)}
                        className="shrink-0 rounded bg-accent/20 px-2.5 py-1 text-[11px] font-medium text-accent hover:bg-accent/30"
                      >
                        {isExp ? "收起文件" : "查看文件"}
                      </button>
                    </div>
                    {isExp && (
                      <RepoFilesPanel
                        loading={repoFilesLoading === r.repo_id}
                        error={repoFileError[r.repo_id]}
                        files={repoFiles[r.repo_id]}
                        filePlans={filePlans}
                        onDownload={(f) =>
                          triggerDownload({
                            repoId: f.repo_id,
                            fileName: f.file_name,
                            url: f.download_url,
                            expectedSize: f.size_bytes,
                            sha256: f.sha256,
                          })
                        }
                      />
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}

      {onGoConfig && (
        <div className="shrink-0 text-right text-[11px] text-slate-500">
          需要编辑完整 radiance.yaml 或多卡编排？前往{" "}
          <button onClick={onGoConfig} className="text-accent hover:underline">
            配置页
          </button>
        </div>
      )}
    </div>
  );
}

function RepoFilesPanel({
  loading,
  error,
  files,
  filePlans,
  onDownload,
}: {
  loading: boolean;
  error?: string;
  files?: HfFileInfo[];
  filePlans: Record<string, FitPlan>;
  onDownload: (f: HfFileInfo) => void;
}) {
  if (loading) {
    return <div className="mt-2.5 rounded bg-[#0a0e18] p-2 text-[11px] text-slate-400">正在从 Hugging Face 读取文件列表…</div>;
  }
  if (error) {
    return <div className="mt-2.5 rounded bg-err/10 p-2 text-[11px] text-err">{error}</div>;
  }
  if (!files || files.length === 0) {
    return <div className="mt-2.5 rounded bg-[#0a0e18] p-2 text-[11px] text-slate-500">该仓库中未发现 .rad 或 .gguf 文件。</div>;
  }
  let bestPath: string | null = null;
  let bestScore = -1;
  for (const f of files) {
    if (f.kind === "mmproj") continue;
    const sc = filePlans[f.path]?.scores?.total ?? -1;
    if (sc > bestScore) {
      bestScore = sc;
      bestPath = f.path;
    }
  }
  return (
    <div className="mt-2.5 max-h-60 space-y-1 overflow-auto rounded border border-ink-800 bg-[#0a0e18] p-2">
      {files.map((f) => {
        const fp = filePlans[f.path];
        const isBest = bestPath === f.path && bestScore > 0;
        return (
          <div
            key={f.path}
            className={`flex items-center gap-2 rounded px-1.5 py-1 text-[11px] ${
              isBest ? "bg-accent/10 ring-1 ring-accent/30" : "hover:bg-ink-900"
            }`}
          >
            <span
              className={`shrink-0 rounded px-1 py-0.5 font-mono text-[9px] ${
                f.kind === "rad"
                  ? "bg-accent/20 text-accent"
                  : f.kind === "mmproj"
                    ? "bg-warn/20 text-warn"
                    : "bg-ok/20 text-ok"
              }`}
            >
              {f.kind.toUpperCase()}
            </span>
            <span className="min-w-0 flex-1 truncate font-mono text-slate-200" title={f.path}>
              {f.file_name}
            </span>
            {isBest && (
              <span className="shrink-0 rounded bg-accent px-1.5 py-0.5 text-[9px] font-medium text-white">
                本机推荐
              </span>
            )}
            {fp && fp.est_tps != null && (
              <span className="shrink-0 font-mono text-[10px] text-ok" title={`综合评分 ${fp.scores.total} · ${fp.verdict_label}`}>
                ~{fp.est_tps.toFixed(0)} t/s
              </span>
            )}
            {f.quant && (
              <span className="shrink-0 rounded bg-ink-800 px-1.5 py-0.5 font-mono text-[9px] text-slate-300">
                {f.quant}
              </span>
            )}
            <span className="shrink-0 font-mono text-[10px] text-slate-400">
              {fmtBytes(f.size_bytes)}
            </span>
            <button
              onClick={() => onDownload(f)}
              className="flex shrink-0 items-center gap-1 rounded bg-accent/20 px-2 py-0.5 text-[10px] font-medium text-accent hover:bg-accent/30"
            >
              <Download size={10} /> 下载
            </button>
          </div>
        );
      })}
    </div>
  );
}

function TabBtn({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      onClick={onClick}
      className={`rounded px-2.5 py-1 font-medium transition-colors ${
        active ? "bg-ink-600 text-white" : "text-slate-400 hover:text-slate-200"
      }`}
    >
      {children}
    </button>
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
