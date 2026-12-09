import dns from "node:dns/promises";
import { getSetting, db } from "./db.ts";
import { decrypt } from "./secrets.ts";
import { deleteRecord, listZones, tunnelTarget, upsertRecord, type Zone } from "./cloudflare.ts";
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

/** Checks a full address's letters and length. */
function checkLabels(h: string) {
  const labels = h.split(".");
  if (h.length > 253 || labels.length < 2 || labels.some((l) => !/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(l))) {
    throw new Error("Use only letters, numbers and dashes in the address, like app.example.com.");
  }
}

/** The Cloudflare zone an address belongs to: the longest zone name it ends with. */
export function pickZone<Z extends { name: string }>(hostname: string, zones: Z[]): Z | null {
  let best: Z | null = null;
  for (const z of zones) {
    if ((hostname === z.name || hostname.endsWith(`.${z.name}`)) && (!best || z.name.length > best.name.length)) best = z;
  }
  return best;
}

let zoneCache: { at: number; zones: Zone[] } | null = null;

/** The domains the saved Cloudflare token can manage (cached for a few minutes). */
export async function cloudflareZones(fresh = false): Promise<Zone[]> {
  if (!fresh && zoneCache && Date.now() - zoneCache.at < 5 * 60_000) return zoneCache.zones;
  const zones = await listZones(cloudflareToken());
  zoneCache = { at: Date.now(), zones };
  return zones;
}

export interface ResolvedHost {
  hostname: string;
  /** Cloudflare zone that gets the DNS record; null when the domain's DNS is somewhere else. */
  zoneId: string | null;
}

/**
 * Turns what the user typed into a full address. "blog" means blog.<setup domain>. Any domain on the
 * Cloudflare account works; other domains too, except through a tunnel (Cloudflare has to own the
 * DNS for that), and the user adds the DNS record themselves.
 */
export async function resolveHostname(p: Platform, input: string): Promise<ResolvedHost> {
  let h = input.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/\.$/, "");
  if (!h) throw new Error("Enter an address.");
  if (!h.includes(".")) h = `${h}.${p.zoneName}`;
  checkLabels(h);
  let zones: Zone[];
  try {
    zones = await cloudflareZones();
  } catch {
    zones = [{ id: p.zoneId, name: p.zoneName, accountId: p.accountId, accountName: "" }];
  }
  const zone = pickZone(h, zones);
  if (p.mode === "tunnel") {
    if (!zone) throw new Error(`${h} isn't on your Cloudflare account. With a tunnel, the domain's DNS has to be on Cloudflare: add the domain there, or give the token access to it (Settings → Cloudflare token).`);
    if (zone.accountId !== p.accountId) throw new Error(`${zone.name} is on another Cloudflare account than this server's tunnel.`);
  }
  return { hostname: h, zoneId: zone?.id ?? null };
}

export async function pointHostname(p: Platform, hostname: string, zoneId: string | null = p.zoneId): Promise<string | null> {
  if (!zoneId) return null; // DNS elsewhere: the user adds the record
  const target =
    p.mode === "tunnel"
      ? ({ type: "CNAME", content: tunnelTarget(p.tunnelId!) } as const)
      : ({ type: "A", content: p.publicIp! } as const); // public and nginx: straight to this server
  return upsertRecord(cloudflareToken(), zoneId, p.installId, hostname, target);
}

export async function forgetHostname(p: Platform, recordId: string | null, zoneId: string | null = null) {
  if (recordId) await deleteRecord(cloudflareToken(), zoneId ?? p.zoneId, recordId);
}

export interface DnsCheck {
  hostname: string;
  managed: boolean;
  ok: boolean;
  /** What the record should be, for domains whose DNS is elsewhere. */
  expected: { type: "A" | "CNAME"; name: string; value: string } | null;
  found: string[];
}

const resolver = new dns.Resolver({ timeout: 4000, tries: 2 });
resolver.setServers(["1.1.1.1", "8.8.8.8"]);

/** Whether the address already leads to this server, asked from public DNS servers. */
export async function checkDns(p: Platform, hostname: string, managed: boolean): Promise<DnsCheck> {
  if (p.mode === "tunnel") return { hostname, managed, ok: managed, expected: null, found: [] };
  const expected = { type: "A" as const, name: hostname, value: p.publicIp ?? "" };
  let found: string[] = [];
  try {
    found = await resolver.resolve4(hostname);
  } catch {
    found = [];
  }
  return { hostname, managed, ok: Boolean(p.publicIp && found.includes(p.publicIp)), expected: managed ? null : expected, found };
}

/** Rebuilds the router from the database: one route per running app, plus the panel. */
export async function syncRouter() {
  const p = getPlatform();
  const extra = db.prepare("SELECT app_id, hostname, redirect FROM domains ORDER BY hostname").all() as { app_id: number; hostname: string; redirect: number }[];
  if (p?.mode === "nginx") {
    // Every app with an address gets its Nginx site and certificate, running or not, so a restart
    // or a failed deploy doesn't make the server ask Let's Encrypt again.
    const named = db.prepare("SELECT hostname FROM apps WHERE hostname IS NOT NULL").all() as { hostname: string }[];
    writeDesired(p.email, [
      { host: p.panelHost, panel: true },
      ...named.map((a) => ({ host: a.hostname, panel: false })),
      ...extra.map((d) => ({ host: d.hostname, panel: false })),
    ]);
  }
  const apps = db
    .prepare("SELECT id, hostname, container, port FROM apps WHERE hostname IS NOT NULL AND container IS NOT NULL AND port IS NOT NULL AND status = 'running'")
    .all() as { id: number; hostname: string; container: string; port: number }[];
  await applyRouter({
    mode: p?.mode ?? null,
    panelHost: p?.panelHost ?? null,
    email: p?.email ?? null,
    apps: apps.map((a) => {
      const mine = extra.filter((d) => d.app_id === a.id);
      return {
        hostname: a.hostname,
        upstream: `${a.container}:${a.port}`,
        aliases: mine.filter((d) => !d.redirect).map((d) => d.hostname),
        redirects: mine.filter((d) => d.redirect).map((d) => d.hostname),
      };
    }),
  });
}
