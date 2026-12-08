import { getSetting, db } from "./db.ts";
import { decrypt } from "./secrets.ts";
import { deleteRecord, tunnelTarget, upsertRecord } from "./cloudflare.ts";
import { applyRouter, type Mode } from "./router.ts";
import { writeDesired } from "./nginx.ts";

/** Everything decided during setup. */
export interface Platform {
  installId: string;
  mode: Mode;
  zoneId: string;
  zoneName: string;
  accountId: string;
  panelHost: string;
  tunnelId: string | null;
  publicIp: string | null;
  email: string | null;
  panelRecordId: string | null;
}

export const getPlatform = () => getSetting<Platform>("platform");

export function requirePlatform(): Platform {
  const p = getPlatform();
  if (!p) throw new Error("Setup isn't finished yet.");
  return p;
}

/** The tunnel can use its own token; without one, the main token is used. */
export function cloudflareTunnelToken(): string {
  const enc = getSetting<string>("cloudflareTunnelToken");
  return enc ? decrypt(enc) : cloudflareToken();
}

export function cloudflareToken(): string {
  const enc = getSetting<string>("cloudflareToken");
  if (!enc) throw new Error("No Cloudflare token is saved.");
  return decrypt(enc);
}

/** "blog" → "blog.example.com"; a full name must be inside the chosen domain. */
export function normalizeHostname(input: string, zoneName: string): string {
  let h = input.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/\.$/, "");
  if (!h) throw new Error("Enter an address.");
  if (h !== zoneName && !h.endsWith(`.${zoneName}`)) {
    if (h.includes(".")) throw new Error(`The address has to be on ${zoneName}, for example blog.${zoneName}.`);
    h = `${h}.${zoneName}`;
  }
  const labels = h.split(".");
  if (h.length > 253 || labels.some((l) => !/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(l))) {
    throw new Error("Use only letters, numbers and dashes in the address.");
  }
  return h;
}

export async function pointHostname(p: Platform, hostname: string): Promise<string> {
  const target =
    p.mode === "tunnel"
      ? ({ type: "CNAME", content: tunnelTarget(p.tunnelId!) } as const)
      : ({ type: "A", content: p.publicIp! } as const); // public and nginx: straight to this server
  return upsertRecord(cloudflareToken(), p.zoneId, p.installId, hostname, target);
}

export async function forgetHostname(p: Platform, recordId: string | null) {
  if (recordId) await deleteRecord(cloudflareToken(), p.zoneId, recordId);
}

/** Rebuilds the router from the database: one route per running app, plus the panel. */
export async function syncRouter() {
  const p = getPlatform();
  if (p?.mode === "nginx") {
    // Every app with an address gets its Nginx site and certificate, running or not, so a restart
    // or a failed deploy doesn't make the server ask Let's Encrypt again.
    const named = db.prepare("SELECT hostname FROM apps WHERE hostname IS NOT NULL").all() as { hostname: string }[];
    writeDesired(p.email, [{ host: p.panelHost, panel: true }, ...named.map((a) => ({ host: a.hostname, panel: false }))]);
  }
  const apps = db
    .prepare("SELECT hostname, container, port FROM apps WHERE hostname IS NOT NULL AND container IS NOT NULL AND port IS NOT NULL AND status = 'running'")
    .all() as { hostname: string; container: string; port: number }[];
  await applyRouter({
    mode: p?.mode ?? null,
    panelHost: p?.panelHost ?? null,
    email: p?.email ?? null,
    apps: apps.map((a) => ({ hostname: a.hostname, upstream: `${a.container}:${a.port}` })),
  });
}
