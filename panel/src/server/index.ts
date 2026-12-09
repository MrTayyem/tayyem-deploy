import dns from "node:dns/promises";
import fs from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import cookie from "@fastify/cookie";
import multipart from "@fastify/multipart";
import fastifyStatic from "@fastify/static";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import { z } from "zod";
import {
  appInput,
  appPatch,
  deleteAppRow,
  getApp,
  getAppEnv,
  getAppFiles,
  hostnameTaken,
  insertApp,
  listApps,
  publicApp,
  slugify,
  toSource,
  updateApp,
  type Source,
} from "./apps.ts";
import {
  changePassword,
  checkLogin,
  clearLoginFailures,
  endSession,
  loginBlocked,
  recordLoginFailure,
  sessionUser,
  startSession,
  userCount,
  type User,
} from "./auth.ts";
import { CloudflareError, listZones, tunnelStatus } from "./cloudflare.ts";
import { MAX_UPLOAD_BYTES, NET_APPS, NET_EDGE, NET_PANEL, PORT, ROUTER_CONTAINER, TUNNEL_CONTAINER, UPLOADS_DIR, VERSION } from "./config.ts";
import { db, setSetting } from "./db.ts";
import { deployEvents, recreateContainer, rollback, startDeploy, uploadPath, type DeploymentRow } from "./deploy.ts";
import {
  appContainers,
  containerState,
  containerStats,
  ensureNetwork,
  ensureTunnelContainer,
  followLogs,
  hostInfo,
  appVolumes,
  removeAppImages,
  removeContainer,
  removeVolume,
  tailLogs,
  restartContainer,
  startContainer,
  stopContainer,
} from "./docker.ts";
import {
  checkDns,
  cloudflareTunnelToken,
  cloudflareZones,
  forgetHostname,
  getPlatform,
  pointHostname,
  requirePlatform,
  resolveHostname,
  syncRouter,
} from "./platform.ts";
import {
  appDatabaseIds,
  backupDatabase,
  backupPath,
  checkDatabases,
  connection,
  createDatabase,
  databaseAction,
  databaseInput,
  databasePatch,
  dbContainerName,
  updateDatabase,
  deleteDatabase,
  ENGINES,
  getDatabase,
  linkedApps,
  linkedEnv,
  listBackups,
  listDatabases,
  publicDatabase,
  restoreDatabase,
  setAppDatabases,
  startBackupSchedule,
} from "./databases.ts";
import { routerReachable } from "./router.ts";
import { encrypt } from "./secrets.ts";
import { handlePush, startPoller } from "./autodeploy.ts";
import {
  checkManifestState,
  disconnectGithub,
  finishManifest,
  getGithubApp,
  GithubError,
  listBranches,
  listInstallations,
  listRepos,
  startManifest,
  verifySignature,
} from "./github.ts";
import { ensureSetupCode, finishSetup, inspectCloudflare, setupCodeValid } from "./setup.ts";
import { readStatus } from "./nginx.ts";

const app = Fastify({ logger: { level: process.env.TDP_LOG_LEVEL ?? "info" }, bodyLimit: 1024 * 1024, disableRequestLogging: true });

await app.register(cookie);

// JSON bodies are kept as bytes too: GitHub's webhook signature is checked against the exact bytes.
app.removeContentTypeParser("application/json");
app.addContentTypeParser("application/json", { parseAs: "buffer" }, (request, body, done) => {
  (request as FastifyRequest & { rawBody?: Buffer }).rawBody = body as Buffer;
  if ((body as Buffer).length === 0) return done(null, undefined);
  try {
    done(null, JSON.parse((body as Buffer).toString("utf8")));
  } catch {
    const err = new Error("The request body isn't valid JSON.") as Error & { statusCode: number };
    err.statusCode = 400;
    done(err, undefined);
  }
});
await app.register(multipart, { limits: { fileSize: MAX_UPLOAD_BYTES, files: 1 } });

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

app.setErrorHandler((err, request, reply) => {
  if (err instanceof z.ZodError) {
    return reply.status(400).send({ error: err.issues[0]?.message ?? "Invalid input." });
  }
  if (err instanceof HttpError) return reply.status(err.status).send({ error: err.message });
  if (err instanceof CloudflareError || err instanceof GithubError) return reply.status(502).send({ error: err.message });
  const status = (err as { statusCode?: number }).statusCode;
  if (status && status < 500) return reply.status(status).send({ error: (err as Error).message });
  request.log.error(err);
  return reply.status(500).send({ error: err instanceof Error ? err.message : "Something went wrong." });
});

// ---- Who is asking -----------------------------------------------------------------------------

let routerIp: { value: string | null; at: number } = { value: null, at: 0 };
async function fromRouter(request: FastifyRequest) {
  if (Date.now() - routerIp.at > 60_000) {
    routerIp = { value: await dns.lookup(ROUTER_CONTAINER).then((r) => r.address, () => null), at: Date.now() };
  }
  const remote = request.socket.remoteAddress?.replace(/^::ffff:/, "");
  return routerIp.value !== null && remote === routerIp.value;
}

/** The visitor's real IP: from Cloudflare or the router when the request came through them, else the socket. */
async function clientIp(request: FastifyRequest) {
  if (await fromRouter(request)) {
    const cf = request.headers["cf-connecting-ip"];
    if (typeof cf === "string" && getPlatform()?.mode === "tunnel") return cf;
    const xff = request.headers["x-forwarded-for"];
    if (typeof xff === "string") return xff.split(",")[0].trim();
  }
  return request.socket.remoteAddress ?? "unknown";
}

const OPEN_ROUTES = new Set(["/api/state", "/api/login", "/api/setup/check", "/api/setup/cloudflare", "/api/setup/finish", "/api/github/callback", "/api/github/webhook"]);
/** Called by GitHub, not the browser: checked by its signature instead of the header and session. */
const WEBHOOK_ROUTE = "/api/github/webhook";

declare module "fastify" {
  interface FastifyRequest {
    user: User | null;
  }
}
app.decorateRequest("user", null);

app.addHook("onRequest", async (request, reply) => {
  // Through the tunnel, Cloudflare tells us the visitor used http: send them to https.
  const visitor = request.headers["cf-visitor"];
  if (typeof visitor === "string" && visitor.includes('"http"') && (await fromRouter(request))) {
    return reply.redirect(`https://${request.headers.host}${request.url}`, 301);
  }
  if (!request.url.startsWith("/api/")) return;
  const route = request.url.split("?")[0];
  if (route === WEBHOOK_ROUTE) return;
  // Every change needs this header; a form on another website can't add it.
  if (request.method !== "GET" && request.headers["x-tdp"] !== "1") {
    return reply.status(403).send({ error: "Missing request header." });
  }
  request.user = sessionUser(request);
  if (!OPEN_ROUTES.has(route) && !request.user) return reply.status(401).send({ error: "Please log in." });
});

app.addHook("onSend", async (_request, reply) => {
  reply.header("X-Content-Type-Options", "nosniff");
  reply.header("X-Frame-Options", "DENY");
  reply.header("Referrer-Policy", "same-origin");
});

const idParam = (request: FastifyRequest) => {
  const id = Number((request.params as { id: string }).id);
  if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, "Invalid id.");
  return id;
};

const findApp = (request: FastifyRequest) => {
  const a = getApp(idParam(request));
  if (!a) throw new HttpError(404, "App not found.");
  return a;
};

// ---- State, login, setup -----------------------------------------------------------------------

app.get("/api/state", async (request) => {
  const p = getPlatform();
  return {
    setupDone: userCount() > 0,
    user: request.user ? { username: request.user.username } : null,
    version: VERSION,
    panelHost: p?.panelHost ?? null,
    domain: p?.zoneName ?? null,
  };
});

app.post("/api/login", async (request, reply) => {
  const body = z.object({ username: z.string().max(100), password: z.string().max(300) }).parse(request.body);
  const ip = await clientIp(request);
  const keys = [`ip:${ip}`, `user:${body.username.toLowerCase()}`];
  if (loginBlocked(keys)) throw new HttpError(429, "Too many failed attempts. Wait 15 minutes and try again.");
  const user = await checkLogin(body.username.trim(), body.password);
  if (!user) {
    recordLoginFailure(keys);
    request.log.warn({ ip, username: body.username }, "failed login");
    throw new HttpError(401, "Wrong username or password.");
  }
  clearLoginFailures(keys);
  startSession(reply, user.id, await fromRouter(request));
  return { username: user.username };
});

app.post("/api/logout", async (request, reply) => {
  endSession(request, reply);
  return { ok: true };
});

async function guardSetup(request: FastifyRequest, code: unknown) {
  const ip = await clientIp(request);
  const keys = [`setup:${ip}`];
  if (loginBlocked(keys)) throw new HttpError(429, "Too many wrong codes. Wait 15 minutes.");
  if (!setupCodeValid(code)) {
    recordLoginFailure(keys);
    throw new HttpError(403, userCount() > 0 ? "Setup is already finished." : "That setup code is wrong.");
  }
}

app.post("/api/setup/check", async (request) => {
  const { code } = z.object({ code: z.string().max(20) }).parse(request.body);
  await guardSetup(request, code);
  return { ok: true };
});

app.post("/api/setup/cloudflare", async (request) => {
  const body = z.object({ code: z.string().max(20), token: z.string().trim().min(20).max(200) }).parse(request.body);
  await guardSetup(request, body.code);
  return inspectCloudflare(body.token);
});

app.post("/api/setup/finish", async (request, reply) => {
  const body = z
    .object({
      code: z.string().max(20),
      username: z.string().max(40),
      password: z.string().max(200),
      token: z.string().trim().min(20).max(200),
      tunnelToken: z.string().trim().max(200).optional().nullable(),
      zoneId: z.string().max(64),
      mode: z.enum(["tunnel", "public", "nginx"]),
      panelHost: z.string().max(253),
      email: z.string().trim().max(200).optional().nullable(),
    })
    .parse(request.body);
  await guardSetup(request, body.code);
  const { user, platform } = await finishSetup(body, (msg) => request.log.info(msg));
  startSession(reply, user.id, await fromRouter(request));
  return { ok: true, panelUrl: `https://${platform.panelHost}` };
});

// ---- Apps ----------------------------------------------------------------------------------------

function lastDeploys() {
  const rows = db
    .prepare(
      `SELECT d.app_id, d.id, d.status, d.started_at, d.finished_at, d.commit_sha FROM deployments d
       JOIN (SELECT app_id, MAX(id) AS id FROM deployments GROUP BY app_id) m ON m.id = d.id`,
    )
    .all() as { app_id: number; id: number; status: string; started_at: string; finished_at: string | null; commit_sha: string | null }[];
  return new Map(rows.map((r) => [r.app_id, r]));
}

app.get("/api/apps", async () => {
  const last = lastDeploys();
  return listApps().map((a) => ({ ...publicApp(a), lastDeploy: last.get(a.id) ?? null }));
});

interface DomainRow {
  id: number;
  app_id: number;
  hostname: string;
  zone_id: string | null;
  record_id: string | null;
  redirect: number;
  created_at: string;
}
const appDomains = (appId: number) => db.prepare("SELECT * FROM domains WHERE app_id = ? ORDER BY id").all(appId) as unknown as DomainRow[];

app.get("/api/apps/:id", async (request) => {
  const a = findApp(request);
  const live = a.container ? await containerState(a.container) : null;
  return {
    ...publicApp(a),
    env: getAppEnv(a.id),
    linkedEnv: linkedEnv(a.id),
    databaseIds: appDatabaseIds(a.id),
    files: getAppFiles(a.id),
    domains: appDomains(a.id).map((d) => ({ id: d.id, hostname: d.hostname, redirect: Boolean(d.redirect), managed: Boolean(d.zone_id) })),
    mainManaged: a.dnsRecordId !== null,
    live,
    lastDeploy: lastDeploys().get(a.id) ?? null,
  };
});

/** Checks an address isn't the panel's or another app's. */
function assertFree(p: { panelHost: string }, hostname: string, appId?: number) {
  if (hostname === p.panelHost || hostnameTaken(hostname, appId)) throw new HttpError(409, `${hostname} is already in use.`);
}

app.post("/api/apps", async (request) => {
  const p = requirePlatform();
  const input = appInput.parse(request.body);
  const host = input.hostname ? await resolveHostname(p, input.hostname) : null;
  if (host) assertFree(p, host.hostname);

  const slug = slugify(input.name);
  const source = toSource(input.source);
  const id = insertApp({
    slug,
    name: input.name,
    source,
    hostname: host?.hostname ?? null,
    port: input.port ?? null,
    env: input.env,
    memoryMb: input.memoryMb,
    buildEnv: input.buildEnv,
    files: input.files,
    volumes: input.volumes,
  });
  try {
    setAppDatabases(id, input.databaseIds);
    if (host) updateApp(id, { dnsRecordId: await pointHostname(p, host.hostname, host.zoneId), dnsZoneId: host.zoneId });
  } catch (err) {
    deleteAppRow(id);
    throw err instanceof CloudflareError ? err : new HttpError(400, (err as Error).message);
  }
  const deploymentId = source.type === "upload" ? null : startDeploy(id, "created");
  return { id, deploymentId };
});

app.patch("/api/apps/:id", async (request) => {
  const p = requirePlatform();
  const a = findApp(request);
  const input = appPatch.parse(request.body);
  let source: Source | undefined;
  if (input.source) {
    if (input.source.type !== a.source.type) throw new HttpError(400, "The source type can't be changed. Create a new app instead.");
    source = toSource(input.source, a.source);
  }

  let hostname = a.hostname;
  let dnsRecordId = a.dnsRecordId;
  let dnsZoneId = a.dnsZoneId;
  if (input.hostname !== undefined) {
    const next = input.hostname ? await resolveHostname(p, input.hostname) : null;
    if ((next?.hostname ?? null) !== a.hostname) {
      if (!next && appDomains(a.id).length) throw new HttpError(400, "Remove the app's other addresses first, or keep a main address.");
      if (next && db.prepare("SELECT 1 FROM domains WHERE hostname = ? AND app_id = ?").get(next.hostname, a.id)) {
        throw new HttpError(409, `${next.hostname} is already one of this app's other addresses. Remove it there first.`);
      }
      if (next) assertFree(p, next.hostname, a.id);
      const newRecord = next ? await pointHostname(p, next.hostname, next.zoneId) : null;
      await forgetHostname(p, a.dnsRecordId, a.dnsZoneId);
      hostname = next?.hostname ?? null;
      dnsRecordId = newRecord;
      dnsZoneId = next?.zoneId ?? null;
    }
  }

  const oldFiles = JSON.stringify(getAppFiles(a.id));
  updateApp(a.id, {
    name: input.name,
    source,
    hostname,
    dnsRecordId,
    dnsZoneId,
    port: input.port,
    env: input.env,
    memoryMb: input.memoryMb,
    buildEnv: input.buildEnv,
    files: input.files,
    volumes: input.volumes,
  });
  await syncRouter();

  const runtimeChanged =
    input.env !== undefined ||
    (input.memoryMb !== undefined && input.memoryMb !== a.memoryMb) ||
    (input.port !== undefined && input.port !== a.port) ||
    (input.files !== undefined && JSON.stringify(input.files) !== oldFiles) ||
    (input.volumes !== undefined && JSON.stringify(input.volumes) !== JSON.stringify(a.volumes));
  let restarted = false;
  if (runtimeChanged && a.status === "running" && a.container) {
    await recreateContainer(getApp(a.id)!);
    restarted = true;
  }
  const buildEnvChanged = input.buildEnv !== undefined && JSON.stringify(input.buildEnv) !== JSON.stringify(a.buildEnv);
  return { ok: true, restarted, needsDeploy: Boolean(source) || buildEnvChanged };
});

app.delete("/api/apps/:id", async (request) => {
  const p = requirePlatform();
  const a = findApp(request);
  const { keepData } = z.object({ keepData: z.coerce.boolean().default(false) }).parse(request.query ?? {});
  for (const c of await appContainers(a.slug)) await removeContainer(c.Names[0].replace(/^\//, ""));
  await removeAppImages(a.slug);
  if (!keepData) for (const v of await appVolumes(a.slug)) await removeVolume(v).catch((err) => request.log.warn(err, "volume not removed"));
  await forgetHostname(p, a.dnsRecordId, a.dnsZoneId).catch((err) => request.log.warn(err, "DNS record not removed"));
  for (const d of appDomains(a.id)) await forgetHostname(p, d.record_id, d.zone_id).catch((err) => request.log.warn(err, "DNS record not removed"));
  fs.rmSync(uploadPath(a.slug), { force: true });
  deleteAppRow(a.id);
  await syncRouter();
  return { ok: true };
});

// ---- Extra addresses ------------------------------------------------------------------------------

app.post("/api/apps/:id/domains", async (request) => {
  const p = requirePlatform();
  const a = findApp(request);
  const body = z.object({ hostname: z.string().trim().min(1).max(253), redirect: z.boolean().default(false) }).parse(request.body);
  if (!a.hostname) throw new HttpError(400, "Give the app a main address first (Settings → Address).");
  if (appDomains(a.id).length >= 20) throw new HttpError(400, "An app can have at most 20 other addresses.");
  const host = await resolveHostname(p, body.hostname);
  if (host.hostname === a.hostname) throw new HttpError(409, "That's already the app's main address.");
  assertFree(p, host.hostname);
  const recordId = await pointHostname(p, host.hostname, host.zoneId);
  db.prepare("INSERT INTO domains (app_id, hostname, zone_id, record_id, redirect, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(
    a.id,
    host.hostname,
    host.zoneId,
    recordId,
    body.redirect ? 1 : 0,
    new Date().toISOString(),
  );
  await syncRouter();
  return { ok: true, hostname: host.hostname, managed: Boolean(host.zoneId) };
});

const findDomain = (request: FastifyRequest) => {
  const d = db.prepare("SELECT * FROM domains WHERE id = ?").get(idParam(request)) as DomainRow | undefined;
  if (!d) throw new HttpError(404, "Address not found.");
  return d;
};

app.patch("/api/domains/:id", async (request) => {
  const d = findDomain(request);
  const { redirect } = z.object({ redirect: z.boolean() }).parse(request.body);
  db.prepare("UPDATE domains SET redirect = ? WHERE id = ?").run(redirect ? 1 : 0, d.id);
  await syncRouter();
  return { ok: true };
});

app.delete("/api/domains/:id", async (request) => {
  const p = requirePlatform();
  const d = findDomain(request);
  await forgetHostname(p, d.record_id, d.zone_id);
  db.prepare("DELETE FROM domains WHERE id = ?").run(d.id);
  await syncRouter();
  return { ok: true };
});

/** Whether each of the app's addresses already leads to this server. */
app.get("/api/apps/:id/dns", async (request) => {
  const p = requirePlatform();
  const a = findApp(request);
  const hosts: { hostname: string; managed: boolean }[] = [];
  if (a.hostname) hosts.push({ hostname: a.hostname, managed: a.dnsRecordId !== null });
  for (const d of appDomains(a.id)) hosts.push({ hostname: d.hostname, managed: Boolean(d.zone_id) });
  return { mode: p.mode, publicIp: p.publicIp, checks: await Promise.all(hosts.map((h) => checkDns(p, h.hostname, h.managed))) };
});

/** The Cloudflare domains the saved token can manage, for the address hints. */
app.get("/api/zones", async () => {
  const p = requirePlatform();
  try {
    const zones = await cloudflareZones();
    return { mode: p.mode, main: p.zoneName, zones: zones.filter((z) => p.mode !== "tunnel" || z.accountId === p.accountId).map((z) => z.name), externalAllowed: p.mode !== "tunnel", publicIp: p.publicIp };
  } catch {
    return { mode: p.mode, main: p.zoneName, zones: [p.zoneName], externalAllowed: p.mode !== "tunnel", publicIp: p.publicIp };
  }
});

// ---- Databases linked to an app ---------------------------------------------------------------------

app.put("/api/apps/:id/databases", async (request) => {
  const a = findApp(request);
  const { databaseIds } = z.object({ databaseIds: z.array(z.number().int().positive()).max(5) }).parse(request.body);
  const before = JSON.stringify(appDatabaseIds(a.id).sort());
  try {
    setAppDatabases(a.id, databaseIds);
  } catch (err) {
    throw new HttpError(400, (err as Error).message);
  }
  let restarted = false;
  if (before !== JSON.stringify(appDatabaseIds(a.id).sort()) && a.status === "running" && a.container) {
    await recreateContainer(getApp(a.id)!);
    restarted = true;
  }
  return { ok: true, restarted };
});

app.post("/api/apps/:id/deploy", async (request) => {
  const a = findApp(request);
  return { deploymentId: startDeploy(a.id, "manual") };
});

app.post("/api/apps/:id/rollback", async (request) => {
  const a = findApp(request);
  const { deploymentId } = z.object({ deploymentId: z.number().int() }).parse(request.body);
  return { deploymentId: await rollback(a.id, deploymentId) };
});

app.post("/api/apps/:id/:action", async (request) => {
  const a = findApp(request);
  const action = (request.params as { action: string }).action;
  if (!a.container) throw new HttpError(409, "The app hasn't been deployed yet.");
  if (action === "restart") {
    await restartContainer(a.container);
    updateApp(a.id, { status: "running" });
  } else if (action === "stop") {
    await stopContainer(a.container);
    updateApp(a.id, { status: "stopped" });
  } else if (action === "start") {
    await startContainer(a.container);
    updateApp(a.id, { status: "running" });
  } else {
    throw new HttpError(404, "Unknown action.");
  }
  await syncRouter();
  return { ok: true };
});

app.post("/api/apps/:id/upload", async (request) => {
  const a = findApp(request);
  if (a.source.type !== "upload") throw new HttpError(400, "This app isn't deployed from uploads.");
  const file = await request.file();
  if (!file) throw new HttpError(400, "Choose a zip file.");
  if (!/\.zip$/i.test(file.filename)) throw new HttpError(400, "Upload a .zip file.");
  const tmp = path.join(UPLOADS_DIR, `${a.slug}.${Date.now()}.part`);
  try {
    await pipeline(file.file, fs.createWriteStream(tmp, { mode: 0o600 }));
    if (file.file.truncated) throw new HttpError(413, `The file is larger than ${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)} MB.`);
    fs.renameSync(tmp, uploadPath(a.slug));
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  updateApp(a.id, { source: { ...a.source, uploadedAt: new Date().toISOString(), uploadName: file.filename.slice(0, 200) } });
  return { deploymentId: startDeploy(a.id, "upload") };
});

app.get("/api/apps/:id/stats", async (request) => {
  const a = findApp(request);
  return a.container ? ((await containerStats(a.container)) ?? {}) : {};
});

app.get("/api/apps/:id/deployments", async (request) => {
  const a = findApp(request);
  return db
    .prepare("SELECT id, status, trigger, image, commit_sha, started_at, finished_at FROM deployments WHERE app_id = ? ORDER BY id DESC LIMIT 50")
    .all(a.id);
});

app.get("/api/deployments/:id", async (request) => {
  const row = db.prepare("SELECT * FROM deployments WHERE id = ?").get(idParam(request)) as DeploymentRow | undefined;
  if (!row) throw new HttpError(404, "Deploy not found.");
  return row;
});

// ---- Live streams (server-sent events) -----------------------------------------------------------

function openStream(request: FastifyRequest, reply: FastifyReply) {
  reply.hijack();
  const res = reply.raw;
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  const ping = setInterval(() => res.write(": ping\n\n"), 20_000);
  const closed = new Promise<void>((resolve) => request.raw.on("close", resolve));
  closed.then(() => clearInterval(ping));
  return { send, end: () => res.end(), closed };
}

app.get("/api/deployments/:id/stream", async (request, reply) => {
  const id = idParam(request);
  const row = db.prepare("SELECT status, log FROM deployments WHERE id = ?").get(id) as { status: string; log: string } | undefined;
  if (!row) throw new HttpError(404, "Deploy not found.");
  const s = openStream(request, reply);
  s.send("log", row.log);
  s.send("status", row.status);
  if (row.status === "success" || row.status === "failed") return s.end();
  const onLog = (text: string) => s.send("log", text);
  const onStatus = (status: string) => {
    s.send("status", status);
    if (status === "success" || status === "failed") s.end();
  };
  deployEvents.on(`log:${id}`, onLog);
  deployEvents.on(`status:${id}`, onStatus);
  await s.closed;
  deployEvents.off(`log:${id}`, onLog);
  deployEvents.off(`status:${id}`, onStatus);
});

app.get("/api/apps/:id/logs/stream", async (request, reply) => {
  const a = findApp(request);
  if (!a.container) throw new HttpError(409, "The app hasn't been deployed yet.");
  const logs = await followLogs(a.container, 300);
  const s = openStream(request, reply);
  let buffer = "";
  logs.stream.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    if (lines.length) s.send("lines", lines);
  });
  logs.stream.on("end", () => {
    s.send("end", null);
    s.end();
  });
  await s.closed;
  logs.stop();
});

// ---- Databases ---------------------------------------------------------------------------------------

const findDatabase = (request: FastifyRequest) => {
  const d = getDatabase(idParam(request));
  if (!d) throw new HttpError(404, "Database not found.");
  return d;
};

app.get("/api/databases", async () => {
  const engines = Object.fromEntries(Object.entries(ENGINES).map(([k, e]) => [k, { label: e.label, versions: e.versions, defaultMemoryMb: e.defaultMemoryMb, port: e.port }]));
  return {
    engines,
    databases: listDatabases().map((d) => ({ ...publicDatabase(d), apps: linkedApps(d.id) })),
  };
});

app.post("/api/databases", async (request) => {
  const input = databaseInput.parse(request.body);
  try {
    return { id: await createDatabase(input) };
  } catch (err) {
    throw new HttpError(400, (err as Error).message);
  }
});

app.get("/api/databases/:id", async (request) => {
  const d = findDatabase(request);
  const live = await containerState(dbContainerName(d.slug));
  return { ...publicDatabase(d), live, connection: connection(d), apps: linkedApps(d.id), backups: listBackups(d), backupsSupported: ENGINES[d.engine].sql };
});

app.patch("/api/databases/:id", async (request) => {
  const d = findDatabase(request);
  try {
    return { ok: true, restarted: await updateDatabase(d.id, databasePatch.parse(request.body)) };
  } catch (err) {
    if (err instanceof z.ZodError) throw err;
    throw new HttpError(400, (err as Error).message);
  }
});

app.delete("/api/databases/:id", async (request) => {
  const d = findDatabase(request);
  const { keepData } = z.object({ keepData: z.coerce.boolean().default(false) }).parse(request.query ?? {});
  try {
    await deleteDatabase(d.id, keepData);
  } catch (err) {
    throw new HttpError(400, (err as Error).message);
  }
  return { ok: true };
});

app.post("/api/databases/:id/:action(start|stop|restart)", async (request) => {
  const d = findDatabase(request);
  await databaseAction(d.id, (request.params as { action: "start" | "stop" | "restart" }).action);
  return { ok: true };
});

app.get("/api/databases/:id/logs", async (request) => {
  const d = findDatabase(request);
  return { text: await tailLogs(dbContainerName(d.slug), 200) };
});

app.post("/api/databases/:id/backups", async (request) => {
  const d = findDatabase(request);
  try {
    return await backupDatabase(d.id, "manual");
  } catch (err) {
    throw new HttpError(400, (err as Error).message);
  }
});

app.get("/api/databases/:id/backups/:file", async (request, reply) => {
  const d = findDatabase(request);
  const file = (request.params as { file: string }).file;
  const p = backupPath(d, file);
  if (!p) throw new HttpError(404, "Backup not found.");
  reply.header("Content-Type", "application/gzip");
  reply.header("Content-Disposition", `attachment; filename="${file}"`);
  return reply.send(fs.createReadStream(p));
});

app.delete("/api/databases/:id/backups/:file", async (request) => {
  const d = findDatabase(request);
  const p = backupPath(d, (request.params as { file: string }).file);
  if (!p) throw new HttpError(404, "Backup not found.");
  fs.rmSync(p, { force: true });
  return { ok: true };
});

/** Restores from an uploaded .sql or .sql.gz file, or from one of the saved backups. */
app.post("/api/databases/:id/restore", async (request) => {
  const d = findDatabase(request);
  const lines: string[] = [];
  if (request.isMultipart()) {
    const file = await request.file();
    if (!file) throw new HttpError(400, "Choose a .sql or .sql.gz file.");
    if (!/\.sql(\.gz)?$/i.test(file.filename)) throw new HttpError(400, "Upload a .sql or .sql.gz file.");
    const tmp = path.join(UPLOADS_DIR, `restore-${d.slug}-${Date.now()}.part`);
    try {
      await pipeline(file.file, fs.createWriteStream(tmp, { mode: 0o600 }));
      if (file.file.truncated) throw new HttpError(413, `The file is larger than ${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)} MB.`);
      await restoreDatabase(d.id, tmp, (l) => lines.push(l));
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(400, (err as Error).message);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  } else {
    const { file } = z.object({ file: z.string().max(200) }).parse(request.body);
    const p = backupPath(d, file);
    if (!p) throw new HttpError(404, "Backup not found.");
    try {
      await restoreDatabase(d.id, p, (l) => lines.push(l));
    } catch (err) {
      throw new HttpError(400, (err as Error).message);
    }
  }
  return { ok: true, messages: lines };
});

// ---- Settings --------------------------------------------------------------------------------------

app.get("/api/settings", async () => {
  const p = requirePlatform();
  const [host, router, tunnelContainer] = await Promise.all([hostInfo(), routerReachable(), containerState(TUNNEL_CONTAINER)]);
  const tunnel = p.mode === "tunnel" && p.tunnelId ? await tunnelStatus(cloudflareTunnelToken(), p.accountId, p.tunnelId) : null;
  return {
    version: VERSION,
    mode: p.mode,
    domain: p.zoneName,
    panelHost: p.panelHost,
    publicIp: p.publicIp,
    email: p.email,
    tunnel: p.mode === "tunnel" ? { status: tunnel, connectorRunning: Boolean(tunnelContainer?.running) } : null,
    nginx: p.mode === "nginx" ? readStatus() : null,
    routerOk: router,
    host,
  };
});

app.post("/api/settings/password", async (request, reply) => {
  const body = z.object({ current: z.string().max(300), next: z.string().max(300) }).parse(request.body);
  const problem = await changePassword(request.user!.id, body.current, body.next);
  if (problem) throw new HttpError(400, problem);
  startSession(reply, request.user!.id, await fromRouter(request));
  return { ok: true };
});

app.post("/api/settings/cloudflare-token", async (request) => {
  const p = requirePlatform();
  const { token } = z.object({ token: z.string().trim().min(20).max(200) }).parse(request.body);
  const zones = await listZones(token);
  if (!zones.some((z) => z.id === p.zoneId)) throw new HttpError(400, `The new token can't manage ${p.zoneName}.`);
  setSetting("cloudflareToken", encrypt(token));
  await cloudflareZones(true).catch(() => {});
  return { ok: true };
});

// ---- GitHub ----------------------------------------------------------------------------------------

app.get("/api/github", async () => {
  const gh = getGithubApp();
  if (!gh) return { connected: false };
  let installations: Awaited<ReturnType<typeof listInstallations>> = [];
  let problem: string | null = null;
  try {
    installations = await listInstallations();
  } catch (err) {
    problem = (err as Error).message;
  }
  return {
    connected: true,
    app: { name: gh.name, slug: gh.slug, owner: gh.owner, htmlUrl: gh.htmlUrl },
    installUrl: `https://github.com/apps/${gh.slug}/installations/new`,
    installations,
    problem,
  };
});

/** The browser posts this manifest to GitHub, which creates the app and comes back to /callback. */
app.post("/api/github/manifest", async (request) => {
  const p = requirePlatform();
  if (getGithubApp()) throw new HttpError(400, "GitHub is already connected.");
  const { org } = z.object({ org: z.string().trim().regex(/^[\w-]{1,39}$/, "That isn't a GitHub organization name.").optional().or(z.literal("")) }).parse(request.body ?? {});
  const { state, manifest } = startManifest(p.panelHost);
  const base = org ? `https://github.com/organizations/${org}/settings/apps/new` : "https://github.com/settings/apps/new";
  return { action: `${base}?state=${state}`, manifest: JSON.stringify(manifest) };
});

// GitHub sends the browser here after the app is created. The login cookie isn't sent on this
// redirect from another site, so the one-time state from /manifest is what proves it's ours.
app.get("/api/github/callback", async (request, reply) => {
  const q = z.object({ code: z.string().max(100), state: z.string().max(100) }).safeParse(request.query);
  if (!q.success || !checkManifestState(q.data.state)) return reply.redirect("/settings?github=expired");
  try {
    await finishManifest(q.data.code);
  } catch (err) {
    request.log.warn(err, "github manifest");
    return reply.redirect("/settings?github=failed");
  }
  return reply.redirect("/settings?github=created");
});

app.delete("/api/github", async () => {
  const gh = getGithubApp();
  disconnectGithub();
  return { ok: true, htmlUrl: gh?.htmlUrl ?? null };
});

app.get("/api/github/repos", async () => ({ repos: await listRepos() }));

app.get("/api/github/branches", async (request) => {
  const q = z.object({ installationId: z.coerce.number().int().positive(), repo: z.string().max(200) }).parse(request.query);
  return { branches: await listBranches(q.installationId, q.repo) };
});

app.post(WEBHOOK_ROUTE, async (request, reply) => {
  const raw = (request as FastifyRequest & { rawBody?: Buffer }).rawBody;
  if (!raw || !verifySignature(raw, request.headers["x-hub-signature-256"])) return reply.status(401).send({ error: "Bad signature." });
  const event = request.headers["x-github-event"];
  if (event === "push") {
    const started = handlePush(request.body);
    if (started.length) request.log.info(`GitHub push: started deploys ${started.join(", ")}`);
    return reply.status(202).send({ deploys: started });
  }
  return { ok: true };
});

// ---- The web app -----------------------------------------------------------------------------------

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../dist/web");
if (fs.existsSync(webRoot)) {
  await app.register(fastifyStatic, { root: webRoot, wildcard: false, index: ["index.html"], maxAge: "1h" });
}
app.setNotFoundHandler((request, reply) => {
  if (request.url.startsWith("/api/") || !fs.existsSync(webRoot)) return reply.status(404).send({ error: "Not found." });
  return reply.header("Cache-Control", "no-cache").sendFile("index.html");
});

// ---- Start ---------------------------------------------------------------------------------------

async function bootstrap() {
  for (const net of [NET_APPS, NET_PANEL, NET_EDGE]) await ensureNetwork(net).catch((err) => app.log.warn(err, `network ${net}`));
  const code = ensureSetupCode();
  if (code) app.log.info(`Setup code: ${code}  (open this panel in a browser to finish setup)`);

  // The router may still be starting; keep trying until it takes the configuration.
  for (let attempt = 1; ; attempt++) {
    try {
      await syncRouter();
      break;
    } catch (err) {
      if (attempt === 1 || attempt % 10 === 0) app.log.warn(`Router not ready yet: ${(err as Error).message}`);
      await new Promise((r) => setTimeout(r, Math.min(attempt, 5) * 1000));
    }
  }

  startPoller((msg) => app.log.warn(msg));
  await checkDatabases().catch((err) => app.log.warn(err, "databases"));
  startBackupSchedule((msg) => app.log.warn(msg));

  const p = getPlatform();
  if (p?.mode === "tunnel" && p.tunnelId) {
    const st = await containerState(TUNNEL_CONTAINER);
    if (!st?.running) {
      app.log.info("Starting the tunnel connector");
      const { tunnelToken } = await import("./cloudflare.ts");
      await ensureTunnelContainer(await tunnelToken(cloudflareTunnelToken(), p.accountId, p.tunnelId)).catch((err) => app.log.error(err, "tunnel"));
    }
  }
}

await app.listen({ host: "0.0.0.0", port: PORT });
bootstrap().catch((err) => app.log.error(err, "startup"));
