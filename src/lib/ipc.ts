import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

// ---------- 类型 ----------

export interface ServerStatus {
  phase: string; // offline | starting | loading | running | stopping | failed
  pid: number | null;
  config_path: string;
  binary: string;
  error: string | null;
  started_at: number | null; // 秒
  address: string;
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
  read: string | null; // 如 "12.4 GiB"
  total: string | null;
  rate: string | null; // 如 "1.3 GB/s"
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
