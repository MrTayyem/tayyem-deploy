import fs from "node:fs";
import path from "node:path";
import { NGINX_DIR } from "./config.ts";

// Nginx mode: the server already runs Nginx on ports 80 and 443. The panel can't (and shouldn't)
// touch Nginx itself from inside its container. Instead it writes the domains it wants to
// desired.json; a small helper on the server (tdp-nginx-sync, run by systemd whenever that file
// changes) writes one Nginx site per domain into its own folder, gets the certificate, checks the
// whole configuration with `nginx -t` and only then reloads. It reports back in status.json.

export interface NginxDomain {
  host: string;
  /** The panel streams logs, so Nginx must not buffer its responses. */
  panel: boolean;
}

export interface NginxDesired {
  version: 1;
  email: string | null;
  domains: NginxDomain[];
}

export type NginxDomainState = "active" | "pending" | "error";

export interface NginxStatus {
  updatedAt: string;
  ok: boolean;
  error?: string;
  domains: Record<string, { state: NginxDomainState; message?: string; certExpires?: string }>;
}

const DESIRED = () => path.join(NGINX_DIR, "desired.json");
const STATUS = () => path.join(NGINX_DIR, "status.json");

/** The same domain list always gives the same file, so unchanged lists don't wake the helper. */
export function desiredFile(email: string | null, domains: NginxDomain[]): string {
  const unique = new Map<string, NginxDomain>();
  for (const d of domains) {
    const host = d.host.toLowerCase();
    unique.set(host, { host, panel: d.panel || unique.get(host)?.panel === true });
  }
  const list = [...unique.values()].sort((a, b) => a.host.localeCompare(b.host));
  const desired: NginxDesired = { version: 1, email, domains: list };
  return `${JSON.stringify(desired, null, 2)}\n`;
}

/** Writes desired.json only when it changed. Returns true if it did. */
export function writeDesired(email: string | null, domains: NginxDomain[]): boolean {
  const text = desiredFile(email, domains);
  fs.mkdirSync(NGINX_DIR, { recursive: true });
  let current = "";
  try {
    current = fs.readFileSync(DESIRED(), "utf8");
  } catch {
    // first time
  }
  if (current === text) return false;
  const tmp = `${DESIRED()}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o644 });
  fs.renameSync(tmp, DESIRED());
  return true;
}

export function readStatus(): NginxStatus | null {
  try {
    return JSON.parse(fs.readFileSync(STATUS(), "utf8")) as NginxStatus;
  } catch {
    return null;
  }
}
