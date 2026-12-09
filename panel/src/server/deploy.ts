import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { getApp, getAppEnv, getAppFiles, updateApp, type AppRecord } from "./apps.ts";
import { runtimeEnv } from "./databases.ts";
import { BUILD_MEMORY_MB, BUILDS_DIR, DATA_DIR, MAX_LOG_BYTES, UPLOADS_DIR } from "./config.ts";
import { db, now } from "./db.ts";
import {
  appContainerName,
  appContainers,
  appImageRepo,
  containerState,
  imageExists,
  pruneAppImages,
  pullImage,
  appCpuLimit,
  removeContainer,
  runApp,
  tailLogs,
} from "./docker.ts";
import { syncRouter } from "./platform.ts";
import { prepareRecipe } from "./recipes.ts";
import { decrypt } from "./secrets.ts";
import { extractZip } from "./unzip.ts";
import { githubRepoUrl, installationToken } from "./github.ts";

export type DeployStatus = "queued" | "building" | "success" | "failed";

export interface DeploymentRow {
  id: number;
  app_id: number;
  status: DeployStatus;
  trigger: string;
  image: string | null;
  commit_sha: string | null;
  log: string;
  started_at: string;
  finished_at: string | null;
}

/** Live log lines and status changes, for the browser's streaming view. */
export const deployEvents = new EventEmitter();
deployEvents.setMaxListeners(200);

export const uploadPath = (slug: string) => path.join(UPLOADS_DIR, `${slug}.zip`);

let queue: Promise<void> = Promise.resolve();

/** Queues a deploy. One build runs at a time, so a small server isn't overwhelmed. */
export function startDeploy(appId: number, trigger: string, commit?: string): number {
  const app = getApp(appId);
  if (!app) throw new Error("App not found.");
  const busy = db.prepare("SELECT id FROM deployments WHERE app_id = ? AND status IN ('queued','building')").get(appId) as { id: number } | undefined;
  if (busy) return busy.id;
  const id = Number(
    db.prepare("INSERT INTO deployments (app_id, status, trigger, commit_sha, started_at) VALUES (?, 'queued', ?, ?, ?)").run(appId, trigger, commit ?? null, now())
      .lastInsertRowid,
  );
  const run = () => runDeploy(id, appId);
  queue = queue.then(run, run);
  return id;
}

function appendLog(id: number, text: string) {
  db.prepare(
    `UPDATE deployments SET log = CASE WHEN length(log) > ? THEN log ELSE log || ? END WHERE id = ?`,
  ).run(MAX_LOG_BYTES, text, id);
  deployEvents.emit(`log:${id}`, text);
}

function setStatus(id: number, status: DeployStatus, extra: { image?: string; commit?: string } = {}) {
  const finished = status === "success" || status === "failed" ? now() : null;
  db.prepare(
    "UPDATE deployments SET status = ?, image = COALESCE(?, image), commit_sha = COALESCE(?, commit_sha), finished_at = COALESCE(?, finished_at) WHERE id = ?",
  ).run(status, extra.image ?? null, extra.commit ?? null, finished, id);
  deployEvents.emit(`status:${id}`, status);
}

/** Runs a program without a shell, streaming its output into the deploy log. Secrets are masked. */
function run(cmd: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; log: (s: string) => void; mask?: string[] }): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, env: { ...process.env, ...opts.env }, stdio: ["ignore", "pipe", "pipe"] });
    let tail = "";
    const onData = (chunk: Buffer) => {
      let text = chunk.toString("utf8");
      for (const secret of opts.mask ?? []) if (secret) text = text.split(secret).join("••••");
      tail = (tail + text).slice(-4000);
      opts.log(text);
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(tail) : reject(new Error(`${cmd} ${args[0]} failed (exit code ${code}).`))));
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Builds run in a separate BuildKit container with its own memory and CPU limits, so building a
// big app can't slow down everything else on the server. Its state lives in the data folder so the
// panel finds it again after a restart.
export const BUILDER = "tdp-builder";
const BUILDX_ENV = { DOCKER_CONFIG: path.join(DATA_DIR, "docker") };
let builderReady: Promise<boolean> | null = null;

export function builderOptions(cpus: number, memoryMb: number): string[] {
  const opts = [`memory=${memoryMb}m`, `memory-swap=${memoryMb}m`, "cpu-period=100000", `cpu-quota=${Math.round(cpus * 100000)}`];
  return opts.flatMap((o) => ["--driver-opt", o]);
}

/** True when the limited builder is available; false falls back to Docker's normal build. */
function ensureBuilder(log: (s: string) => void): Promise<boolean> {
  builderReady ??= (async () => {
    const quiet = () => {};
    try {
      await run("docker", ["buildx", "inspect", BUILDER], { env: BUILDX_ENV, log: quiet });
      return true;
    } catch {
      // not created yet
    }
    try {
      const cpus = await appCpuLimit();
      await run("docker", ["buildx", "create", "--name", BUILDER, "--driver", "docker-container", ...builderOptions(cpus, BUILD_MEMORY_MB)], { env: BUILDX_ENV, log: quiet });
      log(`  Builds are limited to ${cpus} CPU and ${BUILD_MEMORY_MB} MB of memory.`);
      return true;
    } catch (err) {
      log(`  Couldn't create the limited builder (${err instanceof Error ? err.message : err}); using Docker's normal build.`);
      return false;
    }
  })();
  const ready = builderReady;
  ready.then((ok) => {
    if (!ok) builderReady = null; // try again next time
  });
  return ready;
}

async function runDeploy(id: number, appId: number) {
  const log = (text: string) => appendLog(id, text.endsWith("\n") ? text : `${text}\n`);
  const raw = (text: string) => appendLog(id, text);
  const work = path.join(BUILDS_DIR, String(id));
  let app = getApp(appId);
  if (!app) return setStatus(id, "failed");
  const previousStatus = app.status;
  const previousContainer = app.container;

  setStatus(id, "building");
  updateApp(appId, { status: "building" });
  const started = Date.now();
  log(`▶ Deploy #${id} of ${app.name} (${new Date().toUTCString()})`);

  try {
    let image: string;
    let port = app.port;
    let commit: string | undefined;
    // Java apps take longer to start, and to fail (a wrong database password shows after ~20 s).
    let watchSeconds = 8;

    if (app.source.type === "image") {
      log(`\n▶ Pulling ${app.source.image}`);
      await pullImage(app.source.image, log);
      image = app.source.image;
      if (!port) throw new Error("Set the port the image listens on (App settings → Port), then deploy again.");
    } else {
      fs.rmSync(work, { recursive: true, force: true });
      fs.mkdirSync(work, { recursive: true });
      const src = path.join(work, "src");

      if (app.source.type === "git") {
        const s = app.source;
        const token = s.github ? await installationToken(s.github.installationId) : s.tokenEnc ? decrypt(s.tokenEnc) : null;
        const repo = s.github ? githubRepoUrl(s.github.fullName) : s.repo;
        log(`\n▶ Fetching ${s.github ? s.github.fullName : s.repo} (branch ${s.branch})`);
        const auth = token ? ["-c", `http.extraHeader=Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`] : [];
        await run("git", [...auth, "clone", "--depth", "1", "--single-branch", "--branch", s.branch, "--", repo, src], {
          env: { GIT_TERMINAL_PROMPT: "0" },
          log: raw,
          mask: token ? [token, Buffer.from(`x-access-token:${token}`).toString("base64")] : [],
        });
        commit = (await run("git", ["-C", src, "rev-parse", "HEAD"], { log: () => {} })).trim();
        const subject = (await run("git", ["-C", src, "log", "-1", "--format=%s"], { log: () => {} })).trim();
        log(`  Commit ${commit.slice(0, 7)}: ${subject}`);
        fs.rmSync(path.join(src, ".git"), { recursive: true, force: true });
      } else {
        const zip = uploadPath(app.slug);
        if (!fs.existsSync(zip)) throw new Error("Upload a zip of the site first (App settings → Upload).");
        log(`\n▶ Unpacking ${app.source.uploadName ?? "the uploaded zip"}`);
        await extractZip(zip, src);
      }

      const s = app.source;
      const ctx = s.rootDir ? path.join(src, s.rootDir.replace(/^\/+/, "")) : src;
      if (!path.resolve(ctx).startsWith(path.resolve(src)) || !fs.existsSync(ctx)) throw new Error(`The project folder "${s.rootDir}" doesn't exist.`);

      const userEnv = getAppEnv(appId);
      const buildArgs = app.buildEnv.filter((k) => k in userEnv);
      const recipe = prepareRecipe(ctx, {
        kind: s.kind,
        dockerfile: s.type === "git" ? s.dockerfile || undefined : undefined,
        buildCommand: s.buildCommand || undefined,
        outputDir: s.outputDir || undefined,
        javaVersion: s.javaVersion || undefined,
        buildArgs,
      });
      log(`\n▶ ${recipe.summary}`);
      if (buildArgs.length) log(`  Build variables: ${buildArgs.join(", ")}`);
      if (recipe.runtime === "java") {
        watchSeconds = 30;
        if (app.memoryMb < 512) log(`  Note: Java apps usually need 512 MB to 1 GB of memory; this one has ${app.memoryMb} MB (App settings → Memory limit).`);
      }
      if (!port) {
        port = recipe.port;
        if (!port) throw new Error("Couldn't find which port the app listens on. Set it in App settings → Port, then deploy again.");
        updateApp(appId, { port });
        log(`  The app listens on port ${port}.`);
      }

      image = `${appImageRepo(app.slug)}:${id}`;
      log(`\n▶ Building the image`);
      const dockerfile = path.join(ctx, recipe.dockerfile);
      const argFlags = buildArgs.flatMap((k) => ["--build-arg", `${k}=${userEnv[k]}`]);
      const mask = buildArgs.map((k) => userEnv[k]).filter((v) => v.length >= 4);
      if (await ensureBuilder(log)) {
        await run("docker", ["buildx", "build", "--builder", BUILDER, "--progress=plain", "--pull", "--load", ...argFlags, "-t", image, "-f", dockerfile, ctx], {
          env: BUILDX_ENV,
          log: raw,
          mask,
        });
      } else {
        await run("docker", ["build", "--progress=plain", "--pull", ...argFlags, "-t", image, "-f", dockerfile, ctx], { env: { DOCKER_BUILDKIT: "1" }, log: raw, mask });
      }
    }

    // Start the new version next to the old one, switch traffic, then remove the old one.
    app = getApp(appId)!;
    const name = appContainerName(app.slug, id);
    log(`\n▶ Starting the new version`);
    await removeContainer(name);
    await runApp(runOptions(app, name, image, port!));

    // A few seconds to catch apps that crash straight away.
    if (watchSeconds > 8) log(`  Watching it for ${watchSeconds} s while it starts…`);
    for (let i = 0; i < watchSeconds; i++) {
      await sleep(1000);
      const st = await containerState(name);
      if (!st || (!st.running && !st.restarting) || (st.restarting && i >= 2)) {
        const output = await tailLogs(name, 40);
        await removeContainer(name);
        throw new Error(`The app stopped right after starting${st ? ` (exit code ${st.exitCode})` : ""}.${output ? `\nIts last output:\n${output}` : ""}`);
      }
    }

    updateApp(appId, { container: name, image, status: "running" });
    await syncRouter();
    log(app.hostname ? `  Live at https://${app.hostname}` : "  Running. Add an address in App settings to open it in a browser.");

    for (const c of await appContainers(app.slug)) {
      const cname = c.Names[0]?.replace(/^\//, "");
      if (cname && cname !== name) await removeContainer(cname);
    }
    await pruneAppImages(app.slug, image);

    setStatus(id, "success", { image, commit });
    log(`\n✓ Deployed in ${Math.round((Date.now() - started) / 1000)} s`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log(`\n✗ ${message}`);
    // The previous version, if there was one, keeps serving.
    const stillRunning = previousContainer ? await containerState(previousContainer) : null;
    updateApp(appId, { status: stillRunning?.running ? "running" : previousStatus === "stopped" ? "stopped" : "failed" });
    setStatus(id, "failed");
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

/** What every start of an app's container gets: variables (with linked databases), files and folders. */
function runOptions(app: AppRecord, name: string, image: string, port: number) {
  return { name, image, env: runtimeEnv(app.id), memoryMb: app.memoryMb, slug: app.slug, port, files: getAppFiles(app.id), volumes: app.volumes };
}

/** Restarts the app from an earlier successful image, without rebuilding. */
export async function rollback(appId: number, deploymentId: number): Promise<number> {
  const app = getApp(appId);
  const dep = db.prepare("SELECT * FROM deployments WHERE id = ? AND app_id = ? AND status = 'success'").get(deploymentId, appId) as DeploymentRow | undefined;
  if (!app || !dep?.image) throw new Error("That deploy can't be restored.");
  if (!(await imageExists(dep.image))) throw new Error("That version's image was already cleaned up, so it can't be restored. Deploy instead.");
  const id = Number(
    db.prepare("INSERT INTO deployments (app_id, status, trigger, image, commit_sha, started_at) VALUES (?, 'building', ?, ?, ?, ?)")
      .run(appId, `rollback to #${deploymentId}`, dep.image, dep.commit_sha, now()).lastInsertRowid,
  );
  const log = (t: string) => appendLog(id, `${t}\n`);
  try {
    log(`▶ Restoring the version from deploy #${deploymentId}`);
    const name = appContainerName(app.slug, id);
    await runApp(runOptions(app, name, dep.image, app.port!));
    await sleep(3000);
    const st = await containerState(name);
    if (!st?.running) {
      await removeContainer(name);
      throw new Error("That version didn't stay running.");
    }
    updateApp(appId, { container: name, image: dep.image, status: "running" });
    await syncRouter();
    for (const c of await appContainers(app.slug)) {
      const cname = c.Names[0]?.replace(/^\//, "");
      if (cname && cname !== name) await removeContainer(cname);
    }
    setStatus(id, "success");
    log("✓ Restored");
  } catch (err) {
    log(`✗ ${err instanceof Error ? err.message : String(err)}`);
    setStatus(id, "failed");
  }
  return id;
}

/** Applies new variables, files, folders, databases or memory to the running version, without rebuilding. */
export async function recreateContainer(app: AppRecord) {
  if (!app.image || !app.port) return;
  const id = Number(
    db.prepare("INSERT INTO deployments (app_id, status, trigger, image, started_at) VALUES (?, 'building', 'settings changed', ?, ?)")
      .run(app.id, app.image, now()).lastInsertRowid,
  );
  try {
    const name = appContainerName(app.slug, id);
    await runApp(runOptions(app, name, app.image, app.port));
    await sleep(2000);
    if (!(await containerState(name))?.running) {
      const output = await tailLogs(name, 30);
      await removeContainer(name);
      throw new Error(`The app didn't start with the new settings.${output ? `\n${output}` : ""}`);
    }
    updateApp(app.id, { container: name, status: "running" });
    await syncRouter();
    for (const c of await appContainers(app.slug)) {
      const cname = c.Names[0]?.replace(/^\//, "");
      if (cname && cname !== name) await removeContainer(cname);
    }
    appendLog(id, "✓ Restarted with the new settings\n");
    setStatus(id, "success");
  } catch (err) {
    appendLog(id, `✗ ${err instanceof Error ? err.message : String(err)}\n`);
    setStatus(id, "failed");
    throw err;
  }
}
