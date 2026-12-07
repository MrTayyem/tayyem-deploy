import crypto from "node:crypto";
import { getSetting, setSetting, db } from "./db.ts";
import { decrypt, encrypt, randomToken } from "./secrets.ts";

// Connects the panel to GitHub through a GitHub App that the user creates with one click (the
// "manifest" flow). The app can only read the code of the repositories the user picks; the panel
// gets a fresh one-hour key from it whenever it fetches code.

const API = "https://api.github.com";

export class GithubError extends Error {}

export interface GithubApp {
  id: number;
  slug: string;
  name: string;
  htmlUrl: string;
  owner: string;
  pemEnc: string;
  webhookSecretEnc: string;
}

export const getGithubApp = () => getSetting<GithubApp>("githubApp");

async function gh<T>(path: string, opts: { token?: string; jwt?: boolean; method?: string; body?: unknown } = {}): Promise<T> {
  const auth = opts.jwt ? `Bearer ${appJwt()}` : opts.token ? `token ${opts.token}` : undefined;
  let res: Response;
  try {
    res = await fetch(`${API}${path}`, {
      method: opts.method ?? "GET",
      headers: {
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "tayyem-deploy",
        ...(auth ? { Authorization: auth } : {}),
        ...(opts.body ? { "Content-Type": "application/json" } : {}),
      },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw new GithubError("Couldn't reach GitHub. Check this server's internet connection.");
  }
  const data = (await res.json().catch(() => ({}))) as T & { message?: string };
  if (!res.ok) throw new GithubError(`GitHub: ${data.message ?? `HTTP ${res.status}`}`);
  return data;
}

// ---- Creating the app (manifest flow) ---------------------------------------------------------

const STATE_TTL_MS = 30 * 60_000;

/** What the browser posts to GitHub to create the app. Only "read code" and "push" events. */
export function startManifest(panelHost: string) {
  const state = randomToken(24);
  setSetting("githubManifestState", { state, expires: Date.now() + STATE_TTL_MS });
  const base = `https://${panelHost}`;
  const manifest = {
    name: `Tayyem Deploy ${panelHost.split(".")[0]}-${crypto.randomBytes(2).toString("hex")}`.slice(0, 34),
    url: base,
    description: `Deploys your repositories to ${panelHost}.`,
    hook_attributes: { url: `${base}/api/github/webhook`, active: true },
    redirect_url: `${base}/api/github/callback`,
    setup_url: `${base}/settings?github=installed`,
    setup_on_update: true,
    public: false,
    default_permissions: { contents: "read", metadata: "read" },
    default_events: ["push"],
  };
  return { state, manifest };
}

export function checkManifestState(state: string) {
  const saved = getSetting<{ state: string; expires: number }>("githubManifestState");
  if (!saved || saved.expires < Date.now()) return false;
  const a = Buffer.from(state);
  const b = Buffer.from(saved.state);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export async function finishManifest(code: string): Promise<GithubApp> {
  if (!/^[\w-]{1,100}$/.test(code)) throw new GithubError("Invalid code from GitHub.");
  const r = await gh<{ id: number; slug: string; name: string; html_url: string; owner: { login: string }; pem: string; webhook_secret: string }>(
    `/app-manifests/${code}/conversions`,
    { method: "POST" },
  );
  const app: GithubApp = {
    id: r.id,
    slug: r.slug,
    name: r.name,
    htmlUrl: r.html_url,
    owner: r.owner.login,
    pemEnc: encrypt(r.pem),
    webhookSecretEnc: encrypt(r.webhook_secret),
  };
  setSetting("githubApp", app);
  db.prepare("DELETE FROM settings WHERE key = 'githubManifestState'").run();
  return app;
}

export function disconnectGithub() {
  db.prepare("DELETE FROM settings WHERE key IN ('githubApp', 'githubManifestState')").run();
  tokenCache.clear();
}

// ---- Keys ------------------------------------------------------------------------------------------

function requireApp(): GithubApp {
  const app = getGithubApp();
  if (!app) throw new GithubError("GitHub isn't connected. Connect it in Settings.");
  return app;
}

const b64url = (v: Buffer | string) => Buffer.from(v).toString("base64url");

/** A 9-minute key that proves we are the app, used to ask for installation keys. */
function appJwt(): string {
  const app = requireApp();
  const now = Math.floor(Date.now() / 1000);
  const head = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const body = b64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: String(app.id) }));
  const sig = crypto.sign("RSA-SHA256", Buffer.from(`${head}.${body}`), decrypt(app.pemEnc));
  return `${head}.${body}.${b64url(sig)}`;
}

const tokenCache = new Map<number, { token: string; expires: number }>();

/** A one-hour key for reading the repositories of one installation. */
export async function installationToken(installationId: number): Promise<string> {
  const cached = tokenCache.get(installationId);
  if (cached && cached.expires - Date.now() > 5 * 60_000) return cached.token;
  const r = await gh<{ token: string; expires_at: string }>(`/app/installations/${installationId}/access_tokens`, { jwt: true, method: "POST" });
  tokenCache.set(installationId, { token: r.token, expires: new Date(r.expires_at).getTime() });
  return r.token;
}

// ---- Repositories ------------------------------------------------------------------------------

export interface Installation {
  id: number;
  account: string;
  selection: "all" | "selected";
}

export async function listInstallations(): Promise<Installation[]> {
  const r = await gh<{ id: number; account: { login: string }; repository_selection: "all" | "selected" }[]>("/app/installations?per_page=100", { jwt: true });
  return r.map((i) => ({ id: i.id, account: i.account.login, selection: i.repository_selection }));
}

export interface Repo {
  fullName: string;
  private: boolean;
  defaultBranch: string;
  installationId: number;
  pushedAt: string | null;
}

export async function listRepos(): Promise<Repo[]> {
  const repos: Repo[] = [];
  for (const inst of await listInstallations()) {
    const token = await installationToken(inst.id);
    for (let page = 1; page <= 10; page++) {
      const r = await gh<{ total_count: number; repositories: { full_name: string; private: boolean; default_branch: string; pushed_at: string | null }[] }>(
        `/installation/repositories?per_page=100&page=${page}`,
        { token },
      );
      for (const repo of r.repositories) {
        repos.push({ fullName: repo.full_name, private: repo.private, defaultBranch: repo.default_branch, installationId: inst.id, pushedAt: repo.pushed_at });
      }
      if (repos.length >= r.total_count || r.repositories.length < 100) break;
    }
  }
  return repos.sort((a, b) => (b.pushedAt ?? "").localeCompare(a.pushedAt ?? ""));
}

const REPO_NAME = /^[\w.-]+\/[\w.-]+$/;

export async function listBranches(installationId: number, fullName: string): Promise<string[]> {
  if (!REPO_NAME.test(fullName)) throw new GithubError("Invalid repository name.");
  const token = await installationToken(installationId);
  const r = await gh<{ name: string }[]>(`/repos/${fullName}/branches?per_page=100`, { token });
  return r.map((b) => b.name);
}

// ---- Webhooks ----------------------------------------------------------------------------------------

/** GitHub signs each delivery with the app's webhook secret; anything else is rejected. */
export function verifySignature(raw: Buffer, header: unknown): boolean {
  const app = getGithubApp();
  if (!app || typeof header !== "string" || !header.startsWith("sha256=")) return false;
  const expected = Buffer.from(`sha256=${crypto.createHmac("sha256", decrypt(app.webhookSecretEnc)).update(raw).digest("hex")}`);
  const given = Buffer.from(header);
  return expected.length === given.length && crypto.timingSafeEqual(expected, given);
}

export const githubRepoUrl = (fullName: string) => `https://github.com/${fullName}.git`;

/** "https://github.com/You/App.git" and "you/app" both become "you/app", for matching pushes to apps. */
export function repoKey(urlOrName: string): string {
  return urlOrName
    .trim()
    .toLowerCase()
    .replace(/^https:\/\/(www\.)?github\.com\//, "")
    .replace(/\.git$/, "")
    .replace(/\/+$/, "");
}
