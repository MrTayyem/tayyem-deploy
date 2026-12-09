import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { BACKUPS_DIR, BUILDS_DIR, DATA_DIR, DB_FILE, UPLOADS_DIR } from "./config.ts";

for (const dir of [DATA_DIR, UPLOADS_DIR, BUILDS_DIR, BACKUPS_DIR]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

export const db = new DatabaseSync(DB_FILE);

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  PRAGMA busy_timeout = 5000;

  CREATE TABLE IF NOT EXISTS users (
    id            INTEGER PRIMARY KEY,
    username      TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    created_at    TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    id         TEXT PRIMARY KEY,           -- sha256 of the cookie value, never the value itself
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS apps (
    id             INTEGER PRIMARY KEY,
    slug           TEXT NOT NULL UNIQUE,
    name           TEXT NOT NULL,
    source         TEXT NOT NULL,          -- JSON, secrets inside are encrypted
    hostname       TEXT UNIQUE,
    port           INTEGER,
    env            TEXT NOT NULL,          -- encrypted JSON object
    memory_mb      INTEGER NOT NULL,
    status         TEXT NOT NULL,          -- new | building | running | stopped | failed
    container      TEXT,
    image          TEXT,
    dns_record_id  TEXT,
    created_at     TEXT NOT NULL,
    updated_at     TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS deployments (
    id          INTEGER PRIMARY KEY,
    app_id      INTEGER NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
    status      TEXT NOT NULL,             -- queued | building | success | failed
    trigger     TEXT NOT NULL,
    image       TEXT,
    commit_sha  TEXT,
    log         TEXT NOT NULL DEFAULT '',
    started_at  TEXT NOT NULL,
    finished_at TEXT
  );
  CREATE INDEX IF NOT EXISTS deployments_app ON deployments(app_id, id DESC);

  -- Extra addresses of an app, next to its main one (apps.hostname).
  CREATE TABLE IF NOT EXISTS domains (
    id         INTEGER PRIMARY KEY,
    app_id     INTEGER NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
    hostname   TEXT NOT NULL UNIQUE,
    zone_id    TEXT,                       -- Cloudflare zone, or NULL when DNS is elsewhere
    record_id  TEXT,
    redirect   INTEGER NOT NULL DEFAULT 0, -- 1: sends visitors to the main address
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS databases (
    id          INTEGER PRIMARY KEY,
    slug        TEXT NOT NULL UNIQUE,
    name        TEXT NOT NULL,
    engine      TEXT NOT NULL,             -- mysql | postgres | redis
    version     TEXT NOT NULL,
    db_name     TEXT NOT NULL,
    username    TEXT NOT NULL,
    secrets     TEXT NOT NULL,             -- encrypted JSON: password, rootPassword
    memory_mb   INTEGER NOT NULL,
    local_port  INTEGER,                   -- published on 127.0.0.1 only, for SSH tunnels
    status      TEXT NOT NULL,             -- starting | running | stopped | failed
    error       TEXT,
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS app_databases (
    app_id      INTEGER NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
    database_id INTEGER NOT NULL REFERENCES databases(id) ON DELETE CASCADE,
    PRIMARY KEY (app_id, database_id)
  );
`);

/** Adds a column to an existing table, for databases made by an older version. */
function addColumn(table: string, column: string, definition: string) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (!cols.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}
addColumn("apps", "dns_zone_id", "TEXT");
addColumn("apps", "build_env", "TEXT NOT NULL DEFAULT '[]'"); // names of variables also passed to the build
addColumn("apps", "files", "TEXT"); // encrypted JSON: [{ path, content }]
addColumn("apps", "volumes", "TEXT NOT NULL DEFAULT '[]'"); // folders kept across deploys

// A deploy can't survive a panel restart: mark anything that was in flight as failed.
db.prepare(
  `UPDATE deployments SET status = 'failed', finished_at = ?, log = log || ? WHERE status IN ('queued', 'building')`,
).run(new Date().toISOString(), "\n✗ The panel restarted while this deploy was running. Deploy again.\n");
db.prepare(`UPDATE apps SET status = CASE WHEN container IS NULL THEN 'failed' ELSE 'running' END WHERE status = 'building'`).run();

export const now = () => new Date().toISOString();

export function getSetting<T>(key: string): T | undefined {
  const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined;
  return row ? (JSON.parse(row.value) as T) : undefined;
}

export function setSetting(key: string, value: unknown) {
  db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(
    key,
    JSON.stringify(value),
  );
}
