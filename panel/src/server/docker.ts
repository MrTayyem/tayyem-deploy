import { PassThrough, type Readable } from "node:stream";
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
    },
  });
  await container.start();
  return container;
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
