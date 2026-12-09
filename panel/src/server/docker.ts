import crypto from "node:crypto";
import { PassThrough, type Readable, type Writable } from "node:stream";
import Docker from "dockerode";
import {
  APP_CONTAINER_PREFIX,
  APP_IMAGE_REPO,
  DOCKER_SOCKET,
  KEEP_IMAGES,
  MAX_CPUS,
  NET_APPS,
  NET_EDGE,
  TUNNEL_CONTAINER,
} from "./config.ts";

export const docker = new Docker({ socketPath: DOCKER_SOCKET });

const isNotFound = (err: unknown) => (err as { statusCode?: number })?.statusCode === 404;

export async function ensureNetwork(name: string) {
  const found = await docker.listNetworks({ filters: { name: [name] } });
  if (found.some((n) => n.Name === name)) return;
  await docker.createNetwork({ Name: name, Driver: "bridge", Labels: { "tdp.managed": "1" } });
}

export async function pullImage(ref: string, log: (line: string) => void) {
  const stream = await docker.pull(ref);
  const seen = new Set<string>();
  await new Promise<void>((resolve, reject) => {
    docker.modem.followProgress(
      stream,
      (err) => (err ? reject(err) : resolve()),
      (event: { status?: string; id?: string; error?: string }) => {
        if (event.error) log(event.error);
        // Only the start and end of each layer, not every progress tick.
        const key = `${event.id ?? ""}:${event.status ?? ""}`;
        if (event.status && !/Downloading|Extracting|Waiting/.test(event.status) && !seen.has(key)) {
          seen.add(key);
          log(event.id ? `${event.id}: ${event.status}` : event.status);
        }
      },
    );
  });
}

export async function imageExists(ref: string) {
  try {
    await docker.getImage(ref).inspect();
    return true;
  } catch (err) {
    if (isNotFound(err)) return false;
    throw err;
  }
}

export interface RunOptions {
  name: string;
  image: string;
  env: Record<string, string>;
  memoryMb: number;
  slug: string;
  port: number;
  /** Written into the container before it starts. */
  files?: { path: string; content: string }[];
  /** Folders kept in a Docker volume, so their files survive deploys. */
  volumes?: string[];
}

/** One Docker volume per app folder; the name stays the same for the same app and path. */
export const appVolumeName = (slug: string, folder: string) =>
  `tdp-vol-${slug}-${crypto.createHash("sha256").update(folder).digest("hex").slice(0, 10)}`;

export async function ensureVolume(name: string, labels: Record<string, string>) {
  try {
    await docker.getVolume(name).inspect();
  } catch (err) {
    if (!isNotFound(err)) throw err;
    await docker.createVolume({ Name: name, Labels: { "tdp.managed": "1", ...labels } });
  }
}

export async function removeVolume(name: string) {
  try {
    await docker.getVolume(name).remove();
  } catch (err) {
    if (!isNotFound(err)) throw err;
  }
}

/** Every volume made for an app's folders. */
export async function appVolumes(slug: string): Promise<string[]> {
  const res = await docker.listVolumes({ filters: { label: [`tdp.app=${slug}`] } });
  return (res.Volumes ?? []).map((v) => v.Name);
}

/** A minimal tar archive (ustar), enough for Docker's "copy files into a container". */
export function tarFiles(files: { path: string; content: string }[]): Buffer {
  const blocks: Buffer[] = [];
  const header = (name: string, size: number, type: "0" | "5", mode: number) => {
    const h = Buffer.alloc(512, 0);
    const nameBytes = Buffer.from(name, "utf8");
    if (nameBytes.length > 100) {
      // Long paths: the first folders go in the 155-byte prefix field.
      const trimmed = name.replace(/\/$/, "");
      let cut = -1;
      for (let i = trimmed.indexOf("/"); i !== -1; i = trimmed.indexOf("/", i + 1)) {
        if (Buffer.byteLength(trimmed.slice(0, i)) <= 155 && Buffer.byteLength(name.slice(i + 1)) <= 100) {
          cut = i;
          break;
        }
      }
      if (cut === -1) throw new Error(`The path ${name} is too long.`);
      const prefix = name.slice(0, cut);
      const rest = name.slice(cut + 1);
      h.write(rest, 0, "utf8");
      h.write(prefix, 345, "utf8");
    } else {
      h.write(name, 0, "utf8");
    }
    h.write(mode.toString(8).padStart(7, "0"), 100, "ascii");
    h.write("0000000", 108, "ascii"); // uid
    h.write("0000000", 116, "ascii"); // gid
    h.write(size.toString(8).padStart(11, "0"), 124, "ascii");
    h.write(Math.floor(Date.now() / 1000).toString(8).padStart(11, "0"), 136, "ascii");
    h.write("        ", 148, "ascii"); // checksum placeholder
    h.write(type, 156, "ascii");
    h.write("ustar\0", 257, "binary");
    h.write("00", 263, "ascii");
    let sum = 0;
    for (const b of h) sum += b;
    h.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
    return h;
  };
  const dirs = new Set<string>();
  for (const f of files) {
    const parts = f.path.replace(/^\/+/, "").split("/");
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
  }
  for (const d of [...dirs].sort()) blocks.push(header(`${d}/`, 0, "5", 0o755));
  for (const f of files) {
    const body = Buffer.from(f.content, "utf8");
    blocks.push(header(f.path.replace(/^\/+/, ""), body.length, "0", 0o644), body, Buffer.alloc((512 - (body.length % 512)) % 512, 0));
  }
  blocks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(blocks);
}

let cpuLimit: number | null = null;
/** CPUs one app (or one build) may use: TDP_MAX_CPUS, or half of the machine, at least 1. */
export async function appCpuLimit(): Promise<number> {
  if (cpuLimit === null) {
    const total = ((await docker.info()) as { NCPU: number }).NCPU || 1;
    cpuLimit = MAX_CPUS > 0 ? Math.min(MAX_CPUS, total) : Math.max(1, Math.floor(total / 2));
  }
  return cpuLimit;
}

/** Starts an app container: its own memory and CPU cap, no extra privileges, only on the apps network. */
export async function runApp(o: RunOptions) {
  const cpus = await appCpuLimit();
  const volumes = o.volumes ?? [];
  for (const folder of volumes) await ensureVolume(appVolumeName(o.slug, folder), { "tdp.app": o.slug, "tdp.path": folder });
  const container = await docker.createContainer({
    name: o.name,
    Image: o.image,
    Env: Object.entries({ PORT: String(o.port), ...o.env }).map(([k, v]) => `${k}=${v}`),
    Labels: { "tdp.managed": "1", "tdp.app": o.slug },
    HostConfig: {
      Memory: o.memoryMb * 1024 * 1024,
      MemorySwap: o.memoryMb * 1024 * 1024,
      NanoCpus: Math.round(cpus * 1e9),
      PidsLimit: 512,
      RestartPolicy: { Name: "unless-stopped" },
      NetworkMode: NET_APPS,
      SecurityOpt: ["no-new-privileges"],
      LogConfig: { Type: "json-file", Config: { "max-size": "10m", "max-file": "3" } },
      Init: true,
      Mounts: volumes.map((folder) => ({ Type: "volume" as const, Source: appVolumeName(o.slug, folder), Target: folder })),
    },
  });
  if (o.files?.length) await container.putArchive(tarFiles(o.files), { path: "/" });
  await container.start();
  return container;
}

/**
 * Runs a command inside a running container, like `docker exec`. Output goes to `stdout` when given
 * (for dumps), else it's collected. `stdin` is streamed in and closed at its end (for restores).
 */
export async function execIn(
  name: string,
  cmd: string[],
  opts: { env?: Record<string, string>; stdout?: Writable; stdin?: Readable; timeoutMs?: number } = {},
): Promise<{ exitCode: number; output: string }> {
  const exec = await docker.getContainer(name).exec({
    Cmd: cmd,
    Env: Object.entries(opts.env ?? {}).map(([k, v]) => `${k}=${v}`),
    AttachStdout: true,
    AttachStderr: true,
    AttachStdin: Boolean(opts.stdin),
  });
  const stream = (await exec.start({ hijack: true, stdin: Boolean(opts.stdin) })) as unknown as NodeJS.ReadWriteStream & Readable;
  let collected = "";
  const keep = (chunk: Buffer) => {
    collected = (collected + chunk.toString("utf8")).slice(-16_000);
  };
  const err = new PassThrough();
  err.on("data", keep);
  const out = opts.stdout ?? new PassThrough();
  if (!opts.stdout) (out as PassThrough).on("data", keep);
  docker.modem.demuxStream(stream, out, err);

  const done = new Promise<void>((resolve, reject) => {
    stream.on("end", resolve);
    stream.on("close", resolve);
    stream.on("error", reject);
  });
  if (opts.stdin) {
    opts.stdin.on("error", (e) => stream.destroy(e));
    opts.stdin.pipe(stream as unknown as Writable); // ends the input when the file is read
  }
  let timer: NodeJS.Timeout | undefined;
  const limit = opts.timeoutMs
    ? new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          stream.destroy();
          reject(new Error("The command took too long."));
        }, opts.timeoutMs);
      })
    : null;
  try {
    await (limit ? Promise.race([done, limit]) : done);
  } finally {
    clearTimeout(timer);
  }
  // The exit code can lag a moment behind the end of the output.
  let info = await exec.inspect();
  for (let i = 0; i < 20 && info.Running; i++) {
    await new Promise((r) => setTimeout(r, 100));
    info = await exec.inspect();
  }
  return { exitCode: info.ExitCode ?? -1, output: collected };
}

export async function containerState(name: string): Promise<{ running: boolean; status: string; exitCode: number; restarting: boolean } | null> {
  try {
    const info = await docker.getContainer(name).inspect();
    return { running: info.State.Running, status: info.State.Status, exitCode: info.State.ExitCode, restarting: info.State.Restarting };
  } catch (err) {
    if (isNotFound(err)) return null;
    throw err;
  }
}

export async function removeContainer(name: string) {
  try {
    await docker.getContainer(name).remove({ force: true });
  } catch (err) {
    if (!isNotFound(err)) throw err;
  }
}

export async function stopContainer(name: string) {
  try {
    await docker.getContainer(name).stop({ t: 10 });
  } catch (err) {
    const code = (err as { statusCode?: number }).statusCode;
    if (code !== 304 && !isNotFound(err)) throw err;
  }
}

export async function startContainer(name: string) {
  try {
    await docker.getContainer(name).start();
  } catch (err) {
    if ((err as { statusCode?: number }).statusCode !== 304) throw err;
  }
}

export async function restartContainer(name: string) {
  await docker.getContainer(name).restart({ t: 10 });
}

/** The last lines a container printed, for showing why it stopped. */
export async function tailLogs(name: string, lines = 40): Promise<string> {
  try {
    const buf = (await docker.getContainer(name).logs({ stdout: true, stderr: true, tail: lines, follow: false })) as unknown as Buffer;
    return demuxBuffer(buf);
  } catch {
    return "";
  }
}

function demuxBuffer(buf: Buffer): string {
  // Docker multiplexes stdout/stderr with an 8-byte header per frame (when no TTY is attached).
  let out = "";
  let i = 0;
  while (i + 8 <= buf.length && (buf[i] === 1 || buf[i] === 2) && buf[i + 1] === 0) {
    const len = buf.readUInt32BE(i + 4);
    out += buf.subarray(i + 8, i + 8 + len).toString("utf8");
    i += 8 + len;
  }
  return i === 0 ? buf.toString("utf8") : out;
}

/** A live stream of a container's output, as plain text. */
export async function followLogs(name: string, tail = 200): Promise<{ stream: Readable; stop: () => void }> {
  const raw = (await docker.getContainer(name).logs({ stdout: true, stderr: true, follow: true, tail, timestamps: true })) as unknown as Readable;
  const out = new PassThrough();
  docker.modem.demuxStream(raw, out, out);
  raw.on("end", () => out.end());
  raw.on("error", () => out.end());
  return { stream: out, stop: () => (raw as Readable & { destroy: () => void }).destroy() };
}

export async function containerStats(name: string): Promise<{ memoryBytes: number; memoryLimit: number; cpuPercent: number } | null> {
  try {
    const s = (await docker.getContainer(name).stats({ stream: false })) as {
      memory_stats: { usage?: number; limit?: number; stats?: { inactive_file?: number } };
      cpu_stats: { cpu_usage: { total_usage: number }; system_cpu_usage?: number; online_cpus?: number };
      precpu_stats: { cpu_usage: { total_usage: number }; system_cpu_usage?: number };
    };
    const mem = (s.memory_stats.usage ?? 0) - (s.memory_stats.stats?.inactive_file ?? 0);
    const cpuDelta = s.cpu_stats.cpu_usage.total_usage - s.precpu_stats.cpu_usage.total_usage;
    const sysDelta = (s.cpu_stats.system_cpu_usage ?? 0) - (s.precpu_stats.system_cpu_usage ?? 0);
    const cpus = s.cpu_stats.online_cpus ?? 1;
    return {
      memoryBytes: Math.max(0, mem),
      memoryLimit: s.memory_stats.limit ?? 0,
      cpuPercent: sysDelta > 0 ? (cpuDelta / sysDelta) * cpus * 100 : 0,
    };
  } catch {
    return null;
  }
}

/** Every container this tool started for an app, newest first. */
export async function appContainers(slug: string) {
  const list = await docker.listContainers({ all: true, filters: { label: [`tdp.app=${slug}`] } });
  return list.sort((a, b) => b.Created - a.Created);
}

export const appImageRepo = (slug: string) => `${APP_IMAGE_REPO}/${slug}`;
export const appContainerName = (slug: string, deployId: number) => `${APP_CONTAINER_PREFIX}${slug}-${deployId}`;

/** Removes an app's old images, keeping the newest few for rollbacks. */
export async function pruneAppImages(slug: string, keepRef: string | null) {
  const images = await docker.listImages({ filters: { reference: [`${appImageRepo(slug)}:*`] } });
  const sorted = images.sort((a, b) => b.Created - a.Created);
  for (const img of sorted.slice(KEEP_IMAGES)) {
    if (keepRef && img.RepoTags?.includes(keepRef)) continue;
    try {
      await docker.getImage(img.Id).remove({ force: false });
    } catch {
      // still in use by a stopped container, or shared: leave it
    }
  }
}

export async function removeAppImages(slug: string) {
  const images = await docker.listImages({ filters: { reference: [`${appImageRepo(slug)}:*`] } });
  for (const img of images) {
    try {
      await docker.getImage(img.Id).remove({ force: true });
    } catch {
      // ignore
    }
  }
}

// ---- The Cloudflare tunnel connector ----------------------------------------------------------------

export async function ensureTunnelContainer(tunnelToken: string) {
  const image = "cloudflare/cloudflared:latest";
  if (!(await imageExists(image))) await pullImage(image, () => {});
  const state = await containerState(TUNNEL_CONTAINER);
  if (state) await removeContainer(TUNNEL_CONTAINER);
  await ensureNetwork(NET_EDGE);
  const container = await docker.createContainer({
    name: TUNNEL_CONTAINER,
    Image: image,
    Cmd: ["tunnel", "--no-autoupdate", "run"],
    Env: [`TUNNEL_TOKEN=${tunnelToken}`],
    Labels: { "tdp.managed": "1", "tdp.role": "tunnel" },
    HostConfig: {
      RestartPolicy: { Name: "unless-stopped" },
      NetworkMode: NET_EDGE,
      Memory: 256 * 1024 * 1024,
      SecurityOpt: ["no-new-privileges"],
      LogConfig: { Type: "json-file", Config: { "max-size": "5m", "max-file": "2" } },
    },
  });
  await container.start();
}

export async function hostInfo() {
  const info = await docker.info();
  return {
    hostname: info.Name as string,
    cpus: info.NCPU as number,
    memoryBytes: info.MemTotal as number,
    arch: info.Architecture as string,
    os: info.OperatingSystem as string,
    dockerVersion: info.ServerVersion as string,
    memoryLimitSupport: info.MemoryLimit as boolean,
  };
}
