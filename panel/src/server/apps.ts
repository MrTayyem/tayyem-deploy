import { z } from "zod";
import { db, now } from "./db.ts";
import { decryptJson, encrypt, encryptJson } from "./secrets.ts";
import type { BuildKind } from "./recipes.ts";

export interface GitSource {
  type: "git";
  repo: string;
  branch: string;
  tokenEnc: string | null;
  /** Set when the repo was picked through the connected GitHub App. */
  github: { installationId: number; fullName: string } | null;
  /** Deploy by itself when the branch gets a new commit. */
  autoDeploy: boolean;
  rootDir: string;
  dockerfile: string;
  kind: BuildKind;
  buildCommand: string;
  outputDir: string;
}
export interface ImageSource {
  type: "image";
  image: string;
}
export interface UploadSource {
  type: "upload";
  rootDir: string;
  kind: BuildKind;
  buildCommand: string;
  outputDir: string;
  uploadedAt: string | null;
  uploadName: string | null;
}
export type Source = GitSource | ImageSource | UploadSource;

export type AppStatus = "new" | "building" | "running" | "stopped" | "failed";

export interface AppRecord {
  id: number;
  slug: string;
  name: string;
  source: Source;
  hostname: string | null;
  port: number | null;
  memoryMb: number;
  status: AppStatus;
  container: string | null;
  image: string | null;
  dnsRecordId: string | null;
  createdAt: string;
  updatedAt: string;
}

interface Row {
  id: number;
  slug: string;
  name: string;
  source: string;
  hostname: string | null;
  port: number | null;
  env: string;
  memory_mb: number;
  status: AppStatus;
  container: string | null;
  image: string | null;
  dns_record_id: string | null;
  created_at: string;
  updated_at: string;
}

const fromRow = (r: Row): AppRecord => ({
  id: r.id,
  slug: r.slug,
  name: r.name,
  source: JSON.parse(r.source) as Source,
  hostname: r.hostname,
  port: r.port,
  memoryMb: r.memory_mb,
  status: r.status,
  container: r.container,
  image: r.image,
  dnsRecordId: r.dns_record_id,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

export function listApps(): AppRecord[] {
  return (db.prepare("SELECT * FROM apps ORDER BY name COLLATE NOCASE").all() as unknown as Row[]).map(fromRow);
}

export function getApp(id: number): AppRecord | null {
  const r = db.prepare("SELECT * FROM apps WHERE id = ?").get(id) as Row | undefined;
  return r ? fromRow(r) : null;
}

export function getAppEnv(id: number): Record<string, string> {
  const r = db.prepare("SELECT env FROM apps WHERE id = ?").get(id) as { env: string } | undefined;
  return r ? decryptJson<Record<string, string>>(r.env) : {};
}

export function hostnameTaken(hostname: string, exceptId?: number) {
  const r = db.prepare("SELECT id FROM apps WHERE hostname = ?").get(hostname) as { id: number } | undefined;
  return r !== undefined && r.id !== exceptId;
}

export function slugify(name: string) {
  const base =
    name
      .normalize("NFKD")
      .replace(/\p{M}/gu, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40)
      .replace(/-+$/, "") || "app";
  let slug = base;
  for (let i = 2; db.prepare("SELECT 1 FROM apps WHERE slug = ?").get(slug); i++) slug = `${base}-${i}`;
  return slug;
}

export function insertApp(a: { slug: string; name: string; source: Source; hostname: string | null; port: number | null; env: Record<string, string>; memoryMb: number }) {
  const t = now();
  const info = db
    .prepare(
      `INSERT INTO apps (slug, name, source, hostname, port, env, memory_mb, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'new', ?, ?)`,
    )
    .run(a.slug, a.name, JSON.stringify(a.source), a.hostname, a.port, encryptJson(a.env), a.memoryMb, t, t);
  return Number(info.lastInsertRowid);
}

type Patch = Partial<{
  name: string;
  source: Source;
  hostname: string | null;
  port: number | null;
  env: Record<string, string>;
  memoryMb: number;
  status: AppStatus;
  container: string | null;
  image: string | null;
  dnsRecordId: string | null;
}>;

const COLUMNS: Record<keyof Patch, string> = {
  name: "name",
  source: "source",
  hostname: "hostname",
  port: "port",
  env: "env",
  memoryMb: "memory_mb",
  status: "status",
  container: "container",
  image: "image",
  dnsRecordId: "dns_record_id",
};

export function updateApp(id: number, patch: Patch) {
  const sets: string[] = [];
  const values: (string | number | null)[] = [];
  for (const [key, value] of Object.entries(patch) as [keyof Patch, unknown][]) {
    if (value === undefined) continue;
    sets.push(`${COLUMNS[key]} = ?`);
    if (key === "source") values.push(JSON.stringify(value));
    else if (key === "env") values.push(encryptJson(value));
    else values.push(value as string | number | null);
  }
  if (!sets.length) return;
  sets.push("updated_at = ?");
  values.push(now(), id);
  db.prepare(`UPDATE apps SET ${sets.join(", ")} WHERE id = ?`).run(...values);
}

export function deleteAppRow(id: number) {
  db.prepare("DELETE FROM apps WHERE id = ?").run(id);
}

/** What the browser sees: never the git token or the environment values' encryption. */
export function publicApp(a: AppRecord) {
  const source =
    a.source.type === "git" ? { ...a.source, tokenEnc: undefined, hasToken: Boolean(a.source.tokenEnc) } : a.source;
  return { ...a, source, url: a.hostname ? `https://${a.hostname}` : null };
}

// ---- Validation ---------------------------------------------------------------------------------

const kind = z.enum(["auto", "dockerfile", "node", "static"]).default("auto");
const optionalText = (max: number) => z.string().trim().max(max).default("");

export const repoUrl = z
  .string()
  .trim()
  .max(500)
  .refine((v) => {
    try {
      const u = new URL(v);
      return u.protocol === "https:" && !u.username && !u.password && u.hostname.includes(".");
    } catch {
      return false;
    }
  }, "Use the repository's https address, like https://github.com/you/project (put a token in the token field, not in the address).");

export const branchName = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^(?!-)[\w./-]+$/, "That branch name isn't valid.");

export const imageRef = z
  .string()
  .trim()
  .min(1)
  .max(300)
  .regex(/^(?!-)[a-z0-9][a-z0-9._\-/:@]*$/i, "That image name isn't valid, use something like nginx:alpine or ghcr.io/you/app:latest.");

export const envSchema = z
  .record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "Variable names use letters, numbers and _ and can't start with a number."), z.string().max(20_000))
  .refine((e) => Object.keys(e).length <= 200, "Too many variables.");

export const sourceInput = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("git"),
    repo: repoUrl,
    github: z.object({ installationId: z.number().int().positive(), fullName: z.string().regex(/^[\w.-]+\/[\w.-]+$/) }).nullable().optional(),
    autoDeploy: z.boolean().default(true),
    branch: branchName.default("main"),
    token: z.string().trim().max(500).optional(),
    rootDir: optionalText(200),
    dockerfile: optionalText(200),
    kind,
    buildCommand: optionalText(300),
    outputDir: optionalText(200),
  }),
  z.object({ type: z.literal("image"), image: imageRef }),
  z.object({
    type: z.literal("upload"),
    rootDir: optionalText(200),
    kind,
    buildCommand: optionalText(300),
    outputDir: optionalText(200),
  }),
]);

export function toSource(input: z.infer<typeof sourceInput>, previous?: Source): Source {
  if (input.type === "git") {
    const prevToken = previous?.type === "git" ? previous.tokenEnc : null;
    // An empty token field keeps the saved token; "-" removes it.
    const tokenEnc = input.token === "-" ? null : input.token ? encrypt(input.token) : prevToken;
    return {
      type: "git",
      repo: input.repo,
      branch: input.branch,
      tokenEnc: input.github ? null : tokenEnc,
      github: input.github ?? null,
      autoDeploy: input.autoDeploy,
      rootDir: input.rootDir,
      dockerfile: input.dockerfile,
      kind: input.kind,
      buildCommand: input.buildCommand,
      outputDir: input.outputDir,
    };
  }
  if (input.type === "image") return { type: "image", image: input.image };
  const prev = previous?.type === "upload" ? previous : null;
  return {
    type: "upload",
    rootDir: input.rootDir,
    kind: input.kind,
    buildCommand: input.buildCommand,
    outputDir: input.outputDir,
    uploadedAt: prev?.uploadedAt ?? null,
    uploadName: prev?.uploadName ?? null,
  };
}

export const appInput = z.object({
  name: z.string().trim().min(1, "Give the app a name.").max(60),
  source: sourceInput,
  hostname: z.string().trim().max(253).optional().nullable(),
  port: z.number().int().min(1).max(65535).optional().nullable(),
  env: envSchema.default({}),
  memoryMb: z.number().int().min(32).max(16384).default(512),
});

export const appPatch = z.object({
  name: z.string().trim().min(1).max(60).optional(),
  source: sourceInput.optional(),
  hostname: z.string().trim().max(253).optional().nullable(),
  port: z.number().int().min(1).max(65535).optional().nullable(),
  env: envSchema.optional(),
  memoryMb: z.number().int().min(32).max(16384).optional(),
});
