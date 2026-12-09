export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function api<T>(path: string, init: { method?: string; body?: unknown; form?: FormData } = {}): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method: init.method ?? (init.body || init.form ? "POST" : "GET"),
    credentials: "same-origin",
    headers: {
      "X-TDP": "1",
      ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: init.form ?? (init.body !== undefined ? JSON.stringify(init.body) : undefined),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && !path.startsWith("/login")) window.dispatchEvent(new Event("tdp:logged-out"));
    throw new ApiError(res.status, (data as { error?: string }).error ?? `Request failed (${res.status}).`);
  }
  return data as T;
}

export const errorText = (err: unknown) => (err instanceof Error ? err.message : "Something went wrong.");

// ---- Types shared with the server ----------------------------------------------------------------

export type BuildKind = "auto" | "dockerfile" | "node" | "static" | "java";
export type AppStatus = "new" | "building" | "running" | "stopped" | "failed";

export type Source =
  | { type: "git"; repo: string; branch: string; hasToken: boolean; github: GithubLink | null; autoDeploy?: boolean; rootDir: string; dockerfile: string; kind: BuildKind; buildCommand: string; outputDir: string; javaVersion?: string }
  | { type: "image"; image: string }
  | { type: "upload"; rootDir: string; kind: BuildKind; buildCommand: string; outputDir: string; javaVersion?: string; uploadedAt: string | null; uploadName: string | null };

export interface DeploySummary {
  id: number;
  status: "queued" | "building" | "success" | "failed";
  started_at: string;
  finished_at: string | null;
  commit_sha: string | null;
}

export interface App {
  id: number;
  slug: string;
  name: string;
  source: Source;
  hostname: string | null;
  url: string | null;
  port: number | null;
  memoryMb: number;
  status: AppStatus;
  container: string | null;
  image: string | null;
  buildEnv: string[];
  volumes: string[];
  createdAt: string;
  updatedAt: string;
  lastDeploy: DeploySummary | null;
}

export interface AppFile {
  path: string;
  content: string;
}

export interface AppDomain {
  id: number;
  hostname: string;
  redirect: boolean;
  managed: boolean;
}

export interface AppDetail extends App {
  env: Record<string, string>;
  linkedEnv: Record<string, string>;
  databaseIds: number[];
  files: AppFile[];
  domains: AppDomain[];
  mainManaged: boolean;
  live: { running: boolean; status: string; exitCode: number; restarting: boolean } | null;
}

export interface DnsCheck {
  hostname: string;
  managed: boolean;
  ok: boolean;
  expected: { type: "A" | "CNAME"; name: string; value: string } | null;
  found: string[];
}

export interface Zones {
  mode: "tunnel" | "public" | "nginx";
  main: string;
  zones: string[];
  externalAllowed: boolean;
  publicIp: string | null;
}

export type Engine = "mysql" | "postgres" | "redis";
export type DbStatus = "starting" | "running" | "stopped" | "failed";

export interface EngineInfo {
  label: string;
  versions: string[];
  defaultMemoryMb: number;
  port: number;
}

export interface Database {
  id: number;
  slug: string;
  name: string;
  engine: Engine;
  engineLabel: string;
  version: string;
  dbName: string;
  username: string;
  memoryMb: number;
  localPort: number | null;
  status: DbStatus;
  error: string | null;
  host: string;
  port: number;
  createdAt: string;
  apps: { id: number; name: string }[];
}

export interface DatabaseDetail extends Database {
  live: { running: boolean; status: string } | null;
  connection: { host: string; port: number; database: string; username: string; password: string; url: string; jdbcUrl: string | null; env: Record<string, string> };
  backups: { file: string; size: number; createdAt: string }[];
  backupsSupported: boolean;
}

export interface Deployment {
  id: number;
  status: DeploySummary["status"];
  trigger: string;
  image: string | null;
  commit_sha: string | null;
  started_at: string;
  finished_at: string | null;
}

export interface State {
  setupDone: boolean;
  user: { username: string } | null;
  version: string;
  panelHost: string | null;
  domain: string | null;
}

export interface NginxStatus {
  updatedAt: string;
  ok: boolean;
  error?: string;
  domains: Record<string, { state: "active" | "pending" | "error"; message?: string; certExpires?: string }>;
}

export interface Settings {
  version: string;
  mode: "tunnel" | "public" | "nginx";
  domain: string;
  panelHost: string;
  publicIp: string | null;
  email: string | null;
  tunnel: { status: string | null; connectorRunning: boolean } | null;
  nginx: NginxStatus | null;
  routerOk: boolean;
  host: { hostname: string; cpus: number; memoryBytes: number; arch: string; os: string; dockerVersion: string; memoryLimitSupport: boolean };
}

export interface GithubLink {
  installationId: number;
  fullName: string;
}

export interface GithubRepo extends GithubLink {
  private: boolean;
  defaultBranch: string;
  pushedAt: string | null;
}

export type GithubStatus =
  | { connected: false }
  | {
      connected: true;
      app: { name: string; slug: string; owner: string; htmlUrl: string };
      installUrl: string;
      installations: { id: number; account: string; selection: "all" | "selected" }[];
      problem: string | null;
    };

export function fileSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function timeAgo(iso: string | null | undefined) {
  if (!iso) return "—";
  const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 45) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}

export function duration(start: string, end: string | null) {
  if (!end) return "";
  const s = Math.round((new Date(end).getTime() - new Date(start).getTime()) / 1000);
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
}
