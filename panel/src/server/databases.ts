import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import zlib from "node:zlib";
import { z } from "zod";
import { getAppEnv } from "./apps.ts";
import { BACKUPS_DIR, DB_CONTAINER_PREFIX, KEEP_BACKUPS, NET_APPS } from "./config.ts";
import { db, now } from "./db.ts";
import {
  appCpuLimit,
  containerState,
  docker,
  ensureVolume,
  execIn,
  imageExists,
  pullImage,
  removeContainer,
  removeVolume,
  startContainer,
  stopContainer,
  tailLogs,
} from "./docker.ts";
import { decryptJson, encryptJson } from "./secrets.ts";

// Databases run as their own containers on the apps network, with their data in a Docker volume.
// Apps reach them by a fixed name (tdp-db-<slug>); nothing is published to the internet. Linking
// a database to an app adds its connection settings to the app's environment.

export type Engine = "mysql" | "postgres" | "redis";
export type DbStatus = "starting" | "running" | "stopped" | "failed";

interface EngineInfo {
  label: string;
  versions: string[];
  port: number;
  defaultMemoryMb: number;
  image: (version: string) => string;
  /** Where the data lives inside the container. */
  dataDir: (version: string) => string;
  sql: boolean;
}

export const ENGINES: Record<Engine, EngineInfo> = {
  mysql: {
    label: "MySQL",
    versions: ["8.4", "8.0", "9"],
    port: 3306,
    defaultMemoryMb: 512,
    image: (v) => `mysql:${v}`,
    dataDir: () => "/var/lib/mysql",
    sql: true,
  },
  postgres: {
    label: "PostgreSQL",
    versions: ["17", "16", "18"],
    port: 5432,
    defaultMemoryMb: 256,
    image: (v) => `postgres:${v}-alpine`,
    // From version 18 the image keeps its data one level up, per major version.
    dataDir: (v) => (Number(v) >= 18 ? "/var/lib/postgresql" : "/var/lib/postgresql/data"),
    sql: true,
  },
  redis: {
    label: "Redis",
    versions: ["7", "8"],
    port: 6379,
    defaultMemoryMb: 128,
    image: (v) => `redis:${v}-alpine`,
    dataDir: () => "/data",
    sql: false,
  },
};

export interface DatabaseRecord {
  id: number;
  slug: string;
  name: string;
  engine: Engine;
  version: string;
  dbName: string;
  username: string;
  memoryMb: number;
  localPort: number | null;
  status: DbStatus;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

interface Secrets {
  password: string;
  rootPassword: string;
}

interface Row {
  id: number;
  slug: string;
  name: string;
  engine: Engine;
  version: string;
  db_name: string;
  username: string;
  secrets: string;
  memory_mb: number;
  local_port: number | null;
  status: DbStatus;
  error: string | null;
  created_at: string;
  updated_at: string;
}

const fromRow = (r: Row): DatabaseRecord => ({
  id: r.id,
  slug: r.slug,
  name: r.name,
  engine: r.engine,
  version: r.version,
  dbName: r.db_name,
  username: r.username,
  memoryMb: r.memory_mb,
  localPort: r.local_port,
  status: r.status,
  error: r.error,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

export const dbContainerName = (slug: string) => `${DB_CONTAINER_PREFIX}${slug}`;
export const dbVolumeName = (slug: string) => `${DB_CONTAINER_PREFIX}${slug}-data`;
const backupDir = (slug: string) => path.join(BACKUPS_DIR, slug);

export function listDatabases(): DatabaseRecord[] {
  return (db.prepare("SELECT * FROM databases ORDER BY name COLLATE NOCASE").all() as unknown as Row[]).map(fromRow);
}

export function getDatabase(id: number): DatabaseRecord | null {
  const r = db.prepare("SELECT * FROM databases WHERE id = ?").get(id) as Row | undefined;
  return r ? fromRow(r) : null;
}

function getSecrets(id: number): Secrets {
  const r = db.prepare("SELECT secrets FROM databases WHERE id = ?").get(id) as { secrets: string } | undefined;
  if (!r) throw new Error("Database not found.");
  return decryptJson<Secrets>(r.secrets);
}

function setStatus(id: number, status: DbStatus, error: string | null = null) {
  db.prepare("UPDATE databases SET status = ?, error = ?, updated_at = ? WHERE id = ?").run(status, error, now(), id);
}

// Letters and digits only: safe in URLs, JDBC strings and shell-free commands alike.
const password = () => crypto.randomBytes(18).toString("base64url").replace(/[^A-Za-z0-9]/g, "").slice(0, 24).padEnd(24, "x");

function slugFor(name: string) {
  const base =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 30)
      .replace(/-+$/, "") || "db";
  let slug = base;
  for (let i = 2; db.prepare("SELECT 1 FROM databases WHERE slug = ?").get(slug); i++) slug = `${base}-${i}`;
  return slug;
}

// ---- Validation ---------------------------------------------------------------------------------

const identifier = z
  .string()
  .trim()
  .regex(/^[a-z][a-z0-9_]{0,31}$/, "Use lowercase letters, numbers and _ (starting with a letter, up to 32).");

export const localPortSchema = z
  .number()
  .int()
  .min(1024, "Use a port from 1024 up.")
  .max(65535)
  .nullable()
  .optional();

export const databaseInput = z
  .object({
    name: z.string().trim().min(1, "Give the database a name.").max(60),
    engine: z.enum(["mysql", "postgres", "redis"]),
    version: z.string().trim().max(10).optional(),
    dbName: identifier.optional(),
    username: identifier.optional(),
    memoryMb: z.number().int().min(64).max(16384).optional(),
    localPort: localPortSchema,
  })
  .refine((d) => !d.version || ENGINES[d.engine].versions.includes(d.version), "That version isn't offered.")
  .refine((d) => d.engine !== "mysql" || !d.username || d.username !== "root", "Pick a user name other than root.")
  .refine((d) => d.engine !== "postgres" || !d.username || !d.username.startsWith("pg_"), "PostgreSQL user names can't start with pg_.");

export const databasePatch = z.object({
  name: z.string().trim().min(1).max(60).optional(),
  memoryMb: z.number().int().min(64).max(16384).optional(),
  localPort: localPortSchema,
});

function portInUse(port: number, exceptId?: number) {
  const r = db.prepare("SELECT id FROM databases WHERE local_port = ?").get(port) as { id: number } | undefined;
  return r !== undefined && r.id !== exceptId;
}

// ---- Containers -----------------------------------------------------------------------------------

async function createContainer(rec: DatabaseRecord, secrets: Secrets) {
  const info = ENGINES[rec.engine];
  const image = info.image(rec.version);
  if (!(await imageExists(image))) await pullImage(image, () => {});
  const volume = dbVolumeName(rec.slug);
  await ensureVolume(volume, { "tdp.db": rec.slug });

  let env: Record<string, string> = {};
  let cmd: string[] | undefined;
  if (rec.engine === "mysql") {
    env = { MYSQL_ROOT_PASSWORD: secrets.rootPassword, MYSQL_DATABASE: rec.dbName, MYSQL_USER: rec.username, MYSQL_PASSWORD: secrets.password };
    // Performance schema costs a few hundred MB that small servers can't spare.
    cmd = rec.memoryMb < 1024 ? ["--performance-schema=OFF"] : undefined;
  } else if (rec.engine === "postgres") {
    env = { POSTGRES_USER: rec.username, POSTGRES_PASSWORD: secrets.password, POSTGRES_DB: rec.dbName };
  } else {
    cmd = ["redis-server", "--appendonly", "yes", "--requirepass", secrets.password, "--maxmemory", `${Math.max(32, Math.floor(rec.memoryMb * 0.8))}mb`];
  }

  const name = dbContainerName(rec.slug);
  await removeContainer(name);
  const portKey = `${info.port}/tcp`;
  const cpus = await appCpuLimit();
  const container = await docker.createContainer({
    name,
    Image: image,
    Env: Object.entries(env).map(([k, v]) => `${k}=${v}`),
    Cmd: cmd,
    Labels: { "tdp.managed": "1", "tdp.db": rec.slug },
    ExposedPorts: rec.localPort ? { [portKey]: {} } : undefined,
    HostConfig: {
      Memory: rec.memoryMb * 1024 * 1024,
      MemorySwap: rec.memoryMb * 1024 * 1024,
      NanoCpus: Math.round(cpus * 1e9),
      RestartPolicy: { Name: "unless-stopped" },
      NetworkMode: NET_APPS,
      SecurityOpt: ["no-new-privileges"],
      LogConfig: { Type: "json-file", Config: { "max-size": "10m", "max-file": "3" } },
      Mounts: [{ Type: "volume", Source: volume, Target: info.dataDir(rec.version) }],
      // Only on the server's own loopback: reachable through an SSH tunnel, never from outside.
      PortBindings: rec.localPort ? { [portKey]: [{ HostIp: "127.0.0.1", HostPort: String(rec.localPort) }] } : undefined,
    },
  });
  await container.start();
}

/** Asks the database itself whether it accepts connections. */
async function ping(rec: DatabaseRecord, secrets: Secrets): Promise<boolean> {
  const name = dbContainerName(rec.slug);
  try {
    if (rec.engine === "mysql") {
      // During its first start MySQL runs a temporary server without networking, so this only
      // succeeds once the real one is up (and the app user exists).
      const r = await execIn(name, ["mysqladmin", "ping", "-h", "127.0.0.1", "-uroot", "--silent"], { env: { MYSQL_PWD: secrets.rootPassword }, timeoutMs: 10_000 });
      return r.exitCode === 0;
    }
    if (rec.engine === "postgres") {
      const r = await execIn(name, ["pg_isready", "-h", "127.0.0.1", "-U", rec.username, "-d", rec.dbName], { timeoutMs: 10_000 });
      return r.exitCode === 0;
    }
    const r = await execIn(name, ["redis-cli", "--no-auth-warning", "-a", secrets.password, "ping"], { timeoutMs: 10_000 });
    return r.exitCode === 0 && r.output.includes("PONG");
  } catch {
    return false;
  }
}

const waiting = new Set<number>();

/** Waits in the background until the database answers (a first MySQL start takes up to a minute). */
function watchStartup(id: number) {
  if (waiting.has(id)) return;
  waiting.add(id);
  void (async () => {
    try {
      const deadline = Date.now() + 4 * 60_000;
      let restarts = 0;
      while (Date.now() < deadline) {
        const rec = getDatabase(id);
        if (!rec || rec.status !== "starting") return;
        const st = await containerState(dbContainerName(rec.slug));
        if (st?.restarting) restarts++;
        // Stopped, or crashing again and again: show why instead of waiting out the clock.
        if (!st || (!st.running && !st.restarting) || restarts >= 3) {
          const out = await tailLogs(dbContainerName(rec.slug), 30);
          return setStatus(id, "failed", `The database stopped while starting.${out ? `\n${out}` : ""}`);
        }
        if (await ping(rec, getSecrets(id))) return setStatus(id, "running");
        await new Promise((r) => setTimeout(r, 2500));
      }
      const rec = getDatabase(id);
      if (rec?.status === "starting") {
        const out = await tailLogs(dbContainerName(rec.slug), 30);
        setStatus(id, "failed", `The database didn't become ready in 4 minutes.${out ? `\n${out}` : ""}`);
      }
    } finally {
      waiting.delete(id);
    }
  })();
}

export async function createDatabase(input: z.infer<typeof databaseInput>): Promise<number> {
  const info = ENGINES[input.engine];
  if (input.localPort && portInUse(input.localPort)) throw new Error(`Port ${input.localPort} is already used by another database.`);
  const slug = slugFor(input.name);
  // Names starting with pg_ are reserved by PostgreSQL; "mysql" and the like are system schemas.
  let defaultName = slug.replace(/-/g, "_").replace(/^[^a-z]+/, "") || "app";
  if (/^pg_/.test(defaultName) || ["mysql", "sys", "information_schema", "performance_schema", "postgres", "template0", "template1"].includes(defaultName)) defaultName = `app_${defaultName}`;
  const rec = {
    slug,
    name: input.name,
    engine: input.engine,
    version: input.version || info.versions[0],
    dbName: input.engine === "redis" ? "0" : (input.dbName ?? defaultName).slice(0, 32),
    username: input.engine === "redis" ? "default" : (input.username ?? defaultName).slice(0, 32),
    memoryMb: input.memoryMb ?? info.defaultMemoryMb,
    localPort: input.localPort ?? null,
  };
  const secrets: Secrets = { password: password(), rootPassword: password() };
  const t = now();
  const id = Number(
    db
      .prepare(
        `INSERT INTO databases (slug, name, engine, version, db_name, username, secrets, memory_mb, local_port, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'starting', ?, ?)`,
      )
      .run(rec.slug, rec.name, rec.engine, rec.version, rec.dbName, rec.username, encryptJson(secrets), rec.memoryMb, rec.localPort, t, t).lastInsertRowid,
  );
  try {
    await createContainer(getDatabase(id)!, secrets);
  } catch (err) {
    setStatus(id, "failed", err instanceof Error ? err.message : String(err));
    throw err;
  }
  watchStartup(id);
  return id;
}

/** Applies a new memory limit or local port: the container is made again, the data stays. */
export async function updateDatabase(id: number, patch: z.infer<typeof databasePatch>) {
  const rec = getDatabase(id);
  if (!rec) throw new Error("Database not found.");
  if (patch.localPort && portInUse(patch.localPort, id)) throw new Error(`Port ${patch.localPort} is already used by another database.`);
  const memoryMb = patch.memoryMb ?? rec.memoryMb;
  const localPort = patch.localPort === undefined ? rec.localPort : patch.localPort;
  db.prepare("UPDATE databases SET name = ?, memory_mb = ?, local_port = ?, updated_at = ? WHERE id = ?").run(patch.name ?? rec.name, memoryMb, localPort, now(), id);
  if (memoryMb !== rec.memoryMb || localPort !== rec.localPort) {
    setStatus(id, "starting");
    await createContainer(getDatabase(id)!, getSecrets(id));
    watchStartup(id);
    return true;
  }
  return false;
}

export function linkedApps(databaseId: number): { id: number; name: string }[] {
  return db
    .prepare("SELECT a.id, a.name FROM apps a JOIN app_databases l ON l.app_id = a.id WHERE l.database_id = ? ORDER BY a.name")
    .all(databaseId) as { id: number; name: string }[];
}

export async function deleteDatabase(id: number, keepData: boolean) {
  const rec = getDatabase(id);
  if (!rec) throw new Error("Database not found.");
  const apps = linkedApps(id);
  if (apps.length) throw new Error(`Unlink it from ${apps.map((a) => a.name).join(", ")} first.`);
  await removeContainer(dbContainerName(rec.slug));
  if (!keepData) {
    await removeVolume(dbVolumeName(rec.slug));
    fs.rmSync(backupDir(rec.slug), { recursive: true, force: true });
  }
  db.prepare("DELETE FROM databases WHERE id = ?").run(id);
}

export async function databaseAction(id: number, action: "start" | "stop" | "restart") {
  const rec = getDatabase(id);
  if (!rec) throw new Error("Database not found.");
  const name = dbContainerName(rec.slug);
  if (action === "stop") {
    await stopContainer(name);
    return setStatus(id, "stopped");
  }
  if (!(await containerState(name))) await createContainer(rec, getSecrets(id));
  else if (action === "restart") await docker.getContainer(name).restart({ t: 20 });
  else await startContainer(name);
  setStatus(id, "starting");
  watchStartup(id);
}

/** After a panel restart: check databases that were starting, and notice ones that stopped. */
export async function checkDatabases() {
  for (const rec of listDatabases()) {
    const st = await containerState(dbContainerName(rec.slug));
    if (rec.status === "starting") watchStartup(rec.id);
    else if (rec.status === "running" && !st?.running) setStatus(rec.id, st ? "stopped" : "failed", st ? null : "The container is missing. Press Start to make it again (the data is kept).");
  }
}

// ---- Connection settings ----------------------------------------------------------------------------

export interface Connection {
  host: string;
  port: number;
  database: string;
  username: string;
  password: string;
  url: string;
  jdbcUrl: string | null;
  env: Record<string, string>;
}

export function connection(rec: DatabaseRecord): Connection {
  const s = getSecrets(rec.id);
  const host = dbContainerName(rec.slug);
  const port = ENGINES[rec.engine].port;
  if (rec.engine === "redis") {
    const url = `redis://:${s.password}@${host}:${port}`;
    return {
      host,
      port,
      database: "0",
      username: "default",
      password: s.password,
      url,
      jdbcUrl: null,
      env: {
        REDIS_URL: url,
        REDIS_HOST: host,
        REDIS_PORT: String(port),
        REDIS_PASSWORD: s.password,
        SPRING_DATA_REDIS_HOST: host,
        SPRING_DATA_REDIS_PORT: String(port),
        SPRING_DATA_REDIS_PASSWORD: s.password,
      },
    };
  }
  const scheme = rec.engine === "mysql" ? "mysql" : "postgresql";
  const url = `${scheme}://${rec.username}:${s.password}@${host}:${port}/${rec.dbName}`;
  const jdbcUrl = `jdbc:${scheme}://${host}:${port}/${rec.dbName}`;
  return {
    host,
    port,
    database: rec.dbName,
    username: rec.username,
    password: s.password,
    url,
    jdbcUrl,
    env: {
      DATABASE_URL: url,
      DB_HOST: host,
      DB_PORT: String(port),
      DB_NAME: rec.dbName,
      DB_USERNAME: rec.username,
      DB_PASSWORD: s.password,
      SPRING_DATASOURCE_URL: jdbcUrl,
      SPRING_DATASOURCE_USERNAME: rec.username,
      SPRING_DATASOURCE_PASSWORD: s.password,
    },
  };
}

// ---- Linking to apps ----------------------------------------------------------------------------------

export function appDatabaseIds(appId: number): number[] {
  return (db.prepare("SELECT database_id FROM app_databases WHERE app_id = ?").all(appId) as { database_id: number }[]).map((r) => r.database_id);
}

/** An app can use one SQL database and one Redis: their variable names would clash otherwise. */
export function setAppDatabases(appId: number, ids: number[]) {
  const recs = [...new Set(ids)].map((id) => {
    const r = getDatabase(id);
    if (!r) throw new Error("Database not found.");
    return r;
  });
  if (recs.filter((r) => ENGINES[r.engine].sql).length > 1) throw new Error("An app can use one MySQL or PostgreSQL database.");
  if (recs.filter((r) => r.engine === "redis").length > 1) throw new Error("An app can use one Redis.");
  db.prepare("DELETE FROM app_databases WHERE app_id = ?").run(appId);
  for (const r of recs) db.prepare("INSERT INTO app_databases (app_id, database_id) VALUES (?, ?)").run(appId, r.id);
}

/** Settings that come from linked databases. The app's own variables win over these. */
export function linkedEnv(appId: number): Record<string, string> {
  const out: Record<string, string> = {};
  for (const id of appDatabaseIds(appId)) {
    const rec = getDatabase(id);
    if (rec) Object.assign(out, connection(rec).env);
  }
  return out;
}

/** Everything the app's container gets: linked databases first, then the app's own variables. */
export function runtimeEnv(appId: number): Record<string, string> {
  return { ...linkedEnv(appId), ...getAppEnv(appId) };
}

// ---- Backups ------------------------------------------------------------------------------------------

export interface BackupFile {
  file: string;
  size: number;
  createdAt: string;
}

const BACKUP_NAME = /^[a-z0-9-]+-\d{8}-\d{6}(-[a-z]+)?\.sql\.gz$/;

export function listBackups(rec: DatabaseRecord): BackupFile[] {
  const dir = backupDir(rec.slug);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => BACKUP_NAME.test(f))
    .map((file) => {
      const st = fs.statSync(path.join(dir, file));
      return { file, size: st.size, createdAt: st.mtime.toISOString() };
    })
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function backupPath(rec: DatabaseRecord, file: string): string | null {
  if (!BACKUP_NAME.test(file)) return null;
  const p = path.join(backupDir(rec.slug), file);
  return fs.existsSync(p) ? p : null;
}

const stamp = () => new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
const running = new Set<number>();

/** Dumps the database into a gzipped SQL file in the data folder. */
export async function backupDatabase(id: number, label = ""): Promise<BackupFile> {
  const rec = getDatabase(id);
  if (!rec) throw new Error("Database not found.");
  if (!ENGINES[rec.engine].sql) throw new Error("Redis saves its data to disk by itself; there's nothing to dump.");
  if (rec.status !== "running") throw new Error("Start the database first.");
  if (running.has(id)) throw new Error("A backup or restore of this database is already running.");
  running.add(id);
  const dir = backupDir(rec.slug);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = `${rec.slug}-${stamp()}${label ? `-${label}` : ""}.sql.gz`;
  const target = path.join(dir, file);
  const tmp = `${target}.part`;
  try {
    const s = getSecrets(id);
    const name = dbContainerName(rec.slug);
    const gzip = zlib.createGzip();
    const out = fs.createWriteStream(tmp, { mode: 0o600 });
    const written = pipeline(gzip, out);
    let r: { exitCode: number; output: string };
    try {
      r =
      rec.engine === "mysql"
        ? await execIn(name, ["mysqldump", "-uroot", "--single-transaction", "--routines", "--triggers", "--events", "--no-tablespaces", "--set-gtid-purged=OFF", rec.dbName], {
            env: { MYSQL_PWD: s.rootPassword },
            stdout: gzip,
            timeoutMs: 60 * 60_000,
          })
        : await execIn(name, ["pg_dump", "-h", "127.0.0.1", "-U", rec.username, "--no-owner", "--no-privileges", rec.dbName], {
            env: { PGPASSWORD: s.password },
            stdout: gzip,
            timeoutMs: 60 * 60_000,
          });
    } finally {
      gzip.end();
      await written.catch(() => {});
    }
    if (r.exitCode !== 0) throw new Error(`The backup failed: ${r.output.trim().slice(-800) || `exit code ${r.exitCode}`}`);
    fs.renameSync(tmp, target);
    for (const old of listBackups(rec).slice(KEEP_BACKUPS)) fs.rmSync(path.join(dir, old.file), { force: true });
    const st = fs.statSync(target);
    return { file, size: st.size, createdAt: st.mtime.toISOString() };
  } finally {
    fs.rmSync(tmp, { force: true });
    running.delete(id);
  }
}

/** Loads a .sql or .sql.gz file into the database. A backup of the current data is made first. */
export async function restoreDatabase(id: number, file: string, log: (s: string) => void): Promise<void> {
  const rec = getDatabase(id);
  if (!rec) throw new Error("Database not found.");
  if (!ENGINES[rec.engine].sql) throw new Error("Only MySQL and PostgreSQL databases can be restored from a file.");
  if (rec.status !== "running") throw new Error("Start the database first.");
  const before = await backupDatabase(id, "before");
  log(`Saved the current data as ${before.file}.`);
  if (running.has(id)) throw new Error("A backup or restore of this database is already running.");
  running.add(id);
  try {
    const s = getSecrets(id);
    const name = dbContainerName(rec.slug);
    const head = Buffer.alloc(2);
    const fd = fs.openSync(file, "r");
    fs.readSync(fd, head, 0, 2, 0);
    fs.closeSync(fd);
    const gz = head[0] === 0x1f && head[1] === 0x8b;
    const input = gz ? fs.createReadStream(file).pipe(zlib.createGunzip()) : fs.createReadStream(file);
    const r =
      rec.engine === "mysql"
        ? await execIn(name, ["mysql", "-uroot", "--default-character-set=utf8mb4", rec.dbName], { env: { MYSQL_PWD: s.rootPassword }, stdin: input, timeoutMs: 60 * 60_000 })
        : await execIn(name, ["psql", "-h", "127.0.0.1", "-U", rec.username, "-v", "ON_ERROR_STOP=1", "-q", "-d", rec.dbName], {
            env: { PGPASSWORD: s.password },
            stdin: input,
            timeoutMs: 60 * 60_000,
          });
    if (r.exitCode !== 0) throw new Error(`The restore stopped with an error: ${r.output.trim().slice(-800) || `exit code ${r.exitCode}`}\nThe data from before is in ${before.file}.`);
  } finally {
    running.delete(id);
  }
}

/** Once an hour: any running SQL database without a backup in the last day gets one. */
export function startBackupSchedule(warn: (msg: string) => void) {
  const tick = async () => {
    for (const rec of listDatabases()) {
      if (!ENGINES[rec.engine].sql || rec.status !== "running") continue;
      const newest = listBackups(rec)[0];
      if (newest && Date.now() - new Date(newest.createdAt).getTime() < 24 * 3600_000) continue;
      try {
        await backupDatabase(rec.id, "auto");
      } catch (err) {
        warn(`Backup of ${rec.name} failed: ${err instanceof Error ? err.message : err}`);
      }
    }
  };
  setTimeout(() => void tick(), 10 * 60_000).unref();
  setInterval(() => void tick(), 3600_000).unref();
}

export function publicDatabase(rec: DatabaseRecord) {
  return { ...rec, engineLabel: ENGINES[rec.engine].label, host: dbContainerName(rec.slug), port: ENGINES[rec.engine].port };
}
