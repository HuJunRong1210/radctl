import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

// ---------- 类型 ----------

export type EngineMode = "standard" | "kvmem" | "llama";

export interface ServerStatus {
  phase: string; // offline | starting | loading | running | stopping | failed
  pid: number | null;
  config_path: string;
  binary: string;
  error: string | null;
  started_at: number | null; // 秒
  address: string;
  engine_mode?: string;
}

export interface HealthPayload {
  online: boolean;
  status: string | null;
  models: unknown;
}

export interface LogLine {
  t: number;
  level: string;
  text: string;
}

export interface LoadProgress {
  t: number;
  kind: "start" | "read" | "done" | "warming";
  frac: number | null; // 0..1
  read: string | null;
  total: string | null;
  rate: string | null;
}

export interface ConfigLoad {
  path: string;
  yaml: string;
  mtime: number;
}

export interface CheckResult {
  ok: boolean;
  exit_code: number;
  lines: string[];
}

export interface BackupInfo {
  path: string;
  mtime: number;
}

export interface ModelPreset {
  kv_cache_dtype: string | null;
  state_cache_dtype: string | null;
  max_model_len: number | null;
  max_num_batched_tokens: number | null;
  max_num_seqs: number | null;
  embedding_placement: string | null;
  vision_tower_placement: string | null;
  prefix_cache_mib: number | null;
  draft_coupling: string | null;
  draft_verify: string | null;
  tp: number | null;
  cards: number[] | null;
  placement?: string | null;
  ngram_placement?: string | null;
  host_pool_mib?: number | null;
  host_headroom_mib?: number | null;
  gpu_headroom_mib?: number | null;
  preferred_engine?: string | null;
  n_gpu_layers?: number | null;
}

export interface GpuRuntimeSettings {
  selected_gpus: number[];
  hip_visible_devices: string;
  hsa_override_gfx_version: string;
  vk_icd_filenames: string;
  rocm_path: string;
}

export interface KvmemSettings {
  binary: string;
  radiance_home: string;
  rocm_path: string;
  host: string;
  port: number;
  model_name: string;
  model_path: string;
  max_model_len: number;
  budget_tokens: number;
  replay_tokens: number;
  max_batched_tokens: number;
  host_mib: number;
  gpu_headroom_mib: number;
  kv_cache_dtype: string;
  state_cache_dtype: string;
  drafter: string;
  speculative_tokens: number;
  ssd_enabled: boolean;
  ssd_path: string;
  ssd_mib: number;
}

export interface LlamaSettings {
  binary: string;
  backend: "auto" | "vulkan" | "rocm" | "cpu" | string;
  host: string;
  port: number;
  model_name: string;
  model_path: string;
  mmproj_path: string;
  ctx_size: number;
  n_gpu_layers: number;
  split_mode: string;
  tensor_split: string;
  cache_type_k: string;
  cache_type_v: string;
  flash_attn: boolean;
  parallel: number;
  threads: number;
  batch_size: number;
  ubatch_size: number;
  jinja: boolean;
  extra_args: string;
}

export interface RadctlSettings {
  scan_dirs: string[];
  presets: Record<string, ModelPreset>;
  engine_mode: EngineMode;
  kvmem: KvmemSettings;
  llama: LlamaSettings;
  gpu_env: GpuRuntimeSettings;
}

export interface RadModelInfo {
  path: string;
  name: string;
  file_size: number;
  declared_size: number | null;
  size_ok: boolean;
  format: string | null;
  format_kind: "rad" | "gguf" | string;
  architecture: string | null;
  source_quant: string | null;
  n_layers: number | null;
  n_ctx_train: number | null;
  n_expert: number | null;
  has_vision: boolean;
  mmproj_path: string | null;
  draft_arch: string | null;
  draft_block_size: number | null;
  parse_error: string | null;
  recommended_engine: string;
  shard_count: number;
}

export interface GpuInfo {
  index: number;
  drm: string;
  bdf: string;
  pci_id: string;
  name: string;
  gfx: string | null;
  arch_family: string;
  vram_total: number;
  vram_used: number;
  vram_visible: number;
  gtt_total: number;
  gtt_used: number;
  is_apu: boolean;
  rebar_on: boolean;
  link_speed: string | null;
  link_width: number | null;
  temp_c: number | null;
  power_w: number | null;
  radiance_native: boolean;
  rocm_override_hint: string | null;
  recommended_backend: string;
  mocked: boolean;
}

export interface PlanInput {
  file_size: number;
  format_kind: string;
  architecture: string | null;
  n_layers: number | null;
  n_ctx_train: number | null;
  n_expert: number | null;
  has_vision: boolean;
  draft_arch: string | null;
  preferred_engine?: string | null;
}

export interface KvmemPlanPatch {
  max_model_len: number;
  budget_tokens: number;
  replay_tokens: number;
  max_batched_tokens: number;
  host_mib: number;
  gpu_headroom_mib: number;
  kv_cache_dtype: string;
  state_cache_dtype: string;
  drafter: string;
  speculative_tokens: number;
}

export interface LlamaPlanPatch {
  backend: string;
  ctx_size: number;
  n_gpu_layers: number;
  split_mode: string;
  tensor_split: string;
  cache_type_k: string;
  cache_type_v: string;
  flash_attn: boolean;
  batch_size: number;
  ubatch_size: number;
}

export interface FitScores {
  fit: number;
  speed: number;
  quality: number;
  context: number;
  total: number;
}

export interface FitPlan {
  verdict: string;
  verdict_label: string;
  recommended_engine: EngineMode;
  recommended_llama_backend: string | null;
  reason: string;
  est_vram_bytes: number;
  est_ram_bytes: number;
  recommended_ctx: number;
  est_tps: number | null;
  scores: FitScores;
  selected_gpu_indices: number[];
  notes: string[];
  standard_preset: ModelPreset | null;
  kvmem_patch: KvmemPlanPatch | null;
  llama_patch: LlamaPlanPatch | null;
}

export interface CatalogModel {
  id: string;
  display_name: string;
  repo_id: string;
  file_name: string | null;
  format_kind: "rad" | "gguf" | string;
  architecture: string;
  quant: string;
  approx_size_bytes: number;
  n_ctx_train: number;
  n_expert: number;
  has_vision: boolean;
  draft_arch: string | null;
  sha256: string | null;
  category: string;
  min_tier_label: string;
  description: string;
  tags: string[];
}

export interface HfRepoSummary {
  repo_id: string;
  author: string;
  downloads: number;
  likes: number;
  updated_at: string;
  pipeline_tag: string;
  tags: string[];
  detected_format: string;
}

export interface HfFileInfo {
  repo_id: string;
  path: string;
  file_name: string;
  size_bytes: number;
  sha256: string | null;
  download_url: string;
  kind: "rad" | "gguf" | "mmproj" | string;
  quant: string | null;
}

export interface DownloadTask {
  id: string;
  repo_id: string;
  file_name: string;
  url: string;
  dest_path: string;
  status: "queued" | "downloading" | "verifying" | "completed" | "cancelled" | "failed" | string;
  downloaded_bytes: number;
  total_bytes: number;
  speed_bps: number;
  eta_secs: number | null;
  sha256_expected: string | null;
  sha256_ok: boolean | null;
  error: string | null;
  started_at: number;
}

export interface SystemSnapshot {
  mem_total: number;
  mem_available: number;
  swap_total: number;
  swap_used: number;
  cpu_governor: string | null;
  cpu_epp: string | null;
  memlock_bytes: number | null;
}

export interface ProcMemInfo {
  pid: number;
  uid: number;
  name: string;
  cmdline: string;
  rss_bytes: number;
  holds_kfd: boolean;
  is_engine: boolean;
  protected: boolean;
}

export interface MemoryReport {
  mem_total: number;
  mem_free: number;
  mem_available: number;
  mem_used: number;
  buffers: number;
  cached: number;
  sreclaimable: number;
  swap_total: number;
  swap_used: number;
  kfd_pids: number[];
  top_procs: ProcMemInfo[];
  gpus: GpuInfo[];
  has_pkexec: boolean;
}

export interface EnvCheckItem {
  key: string;
  label: string;
  ok: boolean;
  value: string;
  hint: string | null;
}

export interface VramSegment {
  label: string;
  bytes: number;
  color: string;
}

export interface VramBudgetSummary {
  total_bytes: number;
  kv_tokens: number | null;
  kv_bytes: number;
  weights_bytes: number;
  segments: VramSegment[];
  raw_text: string;
}

export interface DiagFinding {
  severity?: string;
  topic?: string;
  title?: string;
  message?: string;
  suggestion?: string;
  [k: string]: unknown;
}

export interface RuntimeDiagnostics {
  online: boolean;
  vram: VramBudgetSummary | null;
  kv_value: string | null;
  findings: DiagFinding[];
  fleet: unknown;
  models: unknown;
}

export interface TuneStatus {
  home_dir: string;
  files: string[];
  total_rows: number;
}

export interface TuneLogLine {
  t: number;
  text: string;
}

export interface TuneDonePayload {
  ok: boolean;
  exit_code: number;
  status: TuneStatus;
}

export interface BenchResult {
  id: string;
  timestamp: number;
  model: string;
  finish_reason: string;
  prompt_tokens: number;
  predicted_n: number;
  ttft_ms: number;
  prefill_tps: number;
  decode_tps: number;
  draft_n: number;
  draft_n_accepted: number;
  total_ms: number;
  preview: string;
}

// ---------- 服务 ----------

export const getServerStatus = () => invoke<ServerStatus>("server_status");
export const healthLast = () => invoke<HealthPayload | null>("health_last");
export const serverStart = () => invoke<ServerStatus>("server_start");
export const serverStop = () => invoke<ServerStatus>("server_stop");
export const serverRestart = () => invoke<ServerStatus>("server_restart");

// ---------- 配置 ----------

export const configLoad = () => invoke<ConfigLoad>("config_load");
export const configCheck = () => invoke<CheckResult>("config_check");
export const configSave = (yaml: string) => invoke<ConfigLoad>("config_save", { yaml });
export const configBackups = () => invoke<BackupInfo[]>("config_backups");
export const configRestore = (path: string) =>
  invoke<ConfigLoad>("config_restore", { path });

// ---------- Dashboard ----------

export const dashboardOpen = () => invoke<string>("dashboard_open");
export const dashboardClose = () => invoke<void>("dashboard_close");
export const dashboardOpened = () => invoke<boolean>("dashboard_opened");

// ---------- 设置、模型库、GPU 与自适应规划 ----------

export const settingsLoad = () => invoke<RadctlSettings>("settings_load");
export const settingsSave = (settings: RadctlSettings) =>
  invoke<void>("settings_save", { settings });
export const engineSwitchMode = (mode: EngineMode, restart: boolean) =>
  invoke<ServerStatus>("engine_switch_mode", { mode, restart });
export const modelsScan = (dirs?: string[]) =>
  invoke<RadModelInfo[]>("models_scan", { dirs: dirs ?? null });
export const modelInspect = (path: string) =>
  invoke<RadModelInfo>("model_inspect", { path });
export const modelPickFile = (initialDir?: string) =>
  invoke<string | null>("model_pick_file", { initialDir: initialDir ?? null });
export const modelPickDir = (initialDir?: string) =>
  invoke<string | null>("model_pick_dir", { initialDir: initialDir ?? null });
export const gpuList = () => invoke<GpuInfo[]>("gpu_list");
export const gpuPlanModel = (input: PlanInput) =>
  invoke<FitPlan>("gpu_plan_model", { input });
export const llamaAutoDetect = () => invoke<string>("llama_auto_detect");

// ---------- 模型目录、HF 搜索与下载 ----------

export const catalogList = () => invoke<CatalogModel[]>("catalog_list");
export const diskFreeSpace = (dir: string) =>
  invoke<number | null>("disk_free_space", { dir });
export const hfSearchModels = (
  query: string,
  formatFilter: string,
  limit?: number,
) =>
  invoke<HfRepoSummary[]>("hf_search_models", {
    query,
    formatFilter,
    limit: limit ?? 20,
  });
export const hfListFiles = (repoId: string) =>
  invoke<HfFileInfo[]>("hf_list_files", { repoId });
export const downloadStart = (args: {
  repoId: string;
  fileName: string;
  url: string;
  destDir: string;
  expectedSize: number;
  sha256Expected?: string | null;
}) =>
  invoke<DownloadTask>("download_start", {
    repoId: args.repoId,
    fileName: args.fileName,
    url: args.url,
    destDir: args.destDir,
    expectedSize: args.expectedSize,
    sha256Expected: args.sha256Expected ?? null,
  });
export const downloadList = () => invoke<DownloadTask[]>("download_list");
export const downloadCancel = (id: string) =>
  invoke<boolean>("download_cancel", { id });
export const downloadRemove = (id: string) =>
  invoke<void>("download_remove", { id });

// ---------- 诊断、调优、测速与客户端接入 ----------

export const systemSnapshot = () => invoke<SystemSnapshot>("system_snapshot");
export const memoryInspect = () => invoke<MemoryReport>("memory_inspect");
export const processStopGraceful = (pid: number) =>
  invoke<string>("process_stop_graceful", { pid });
export const memoryDropCaches = () => invoke<string>("memory_drop_caches");
export const memoryFlushSwap = () => invoke<string>("memory_flush_swap");
export const envCheck = () => invoke<EnvCheckItem[]>("env_check");
export const runtimeDiagnostics = () =>
  invoke<RuntimeDiagnostics>("runtime_diagnostics");
export const tuneStatus = () => invoke<TuneStatus>("tune_status");
export const tuneRun = (args: {
  modelPath: string;
  maxCtx: number;
  maxTok: number;
  kvDtype: string;
}) => invoke<TuneStatus>("tune_run", args);
export const benchRun = (args: {
  modelId: string;
  prompt: string;
  maxTokens: number;
  temperature: number;
}) => invoke<BenchResult>("bench_run", args);
export const opencodeSync = (args: {
  modelId: string;
  displayName: string;
  contextLimit: number;
  outputLimit: number;
  hasImage: boolean;
  reasoningEfforts: string[];
}) => invoke<string>("opencode_sync", args);

// ---------- 事件 ----------

export function onServerState(cb: (s: ServerStatus) => void): Promise<UnlistenFn> {
  return listen<ServerStatus>("server-state", (e) => cb(e.payload));
}

export function onLogLine(cb: (l: LogLine) => void): Promise<UnlistenFn> {
  return listen<LogLine>("log-line", (e) => cb(e.payload));
}

export function onHealth(cb: (h: HealthPayload) => void): Promise<UnlistenFn> {
  return listen<HealthPayload>("health", (e) => cb(e.payload));
}

export function onLoadProgress(cb: (p: LoadProgress) => void): Promise<UnlistenFn> {
  return listen<LoadProgress>("load-progress", (e) => cb(e.payload));
}

export function onTuneLog(cb: (l: TuneLogLine) => void): Promise<UnlistenFn> {
  return listen<TuneLogLine>("tune-log", (e) => cb(e.payload));
}

export function onTuneDone(cb: (p: TuneDonePayload) => void): Promise<UnlistenFn> {
  return listen<TuneDonePayload>("tune-done", (e) => cb(e.payload));
}

export function onDownloadProgress(
  cb: (t: DownloadTask) => void,
): Promise<UnlistenFn> {
  return listen<DownloadTask>("download-progress", (e) => cb(e.payload));
}

// ---------- 在线更新 & 引擎状态 ----------

export interface UpdateCheckResult {
  current_version: string;
  latest_version: string | null;
  has_update: boolean;
  release_url: string;
  published_at: string | null;
  notes: string | null;
  asset_name: string | null;
  asset_url: string | null;
  asset_size: number | null;
  sha256_url: string | null;
  is_appimage: boolean;
  appimage_path: string | null;
  error: string | null;
}

export interface UpdateProgress {
  phase: "downloading" | "verifying" | "installing" | "done" | "error";
  downloaded: number;
  total: number;
  message: string | null;
}

export interface EngineStatus {
  key: string;
  label: string;
  installed: boolean;
  path: string | null;
  version: string | null;
  note: string | null;
  supported_archs: string[];
  source_url: string | null;
}

export interface OnboardingCheck {
  should_show: boolean;
  is_first_run: boolean;
  missing_all_engines: boolean;
  is_arch_linux: boolean;
  has_kfd_access: boolean;
  has_sha256: boolean;
  has_dialog: boolean;
  gpus: GpuInfo[];
  mem_total: number;
  mem_available: number;
  engines: EngineStatus[];
}

export const appVersion = () => invoke<string>("app_version");
export const appCheckUpdate = () =>
  invoke<UpdateCheckResult>("app_check_update");
export const appApplyUpdate = (assetUrl: string, sha256Url: string | null) =>
  invoke<string>("app_apply_update", { assetUrl, sha256Url });
export const engineStatuses = () => invoke<EngineStatus[]>("engine_statuses");
export const openExternalUrl = (url: string) =>
  invoke<void>("open_external_url", { url });
export const onboardingCheck = () =>
  invoke<OnboardingCheck>("onboarding_check");
export const onboardingComplete = () => invoke<void>("onboarding_complete");

export function onUpdateProgress(
  cb: (p: UpdateProgress) => void,
): Promise<UnlistenFn> {
  return listen<UpdateProgress>("update-progress", (e) => cb(e.payload));
}
