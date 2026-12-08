import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import { createUser, passwordProblem, userCount, type User } from "./auth.ts";
import {
  CloudflareError,
  configureTunnel,
  createTunnel,
  listZones,
  publicIp,
  tunnelExists,
  tunnelToken,
} from "./cloudflare.ts";
import { ROUTER_CONTAINER, ROUTER_MODE, SETUP_CODE_FILE } from "./config.ts";
import { getSetting, setSetting } from "./db.ts";
import { ensureTunnelContainer } from "./docker.ts";
import { normalizeHostname, pointHostname, syncRouter, type Platform } from "./platform.ts";
import type { Mode } from "./router.ts";
import { encrypt } from "./secrets.ts";

// First start: the panel writes a one-time setup code to a file only root on the server can read,
// and the installer prints it. Nobody else on the network can finish setup without it.

const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export function ensureSetupCode(): string | null {
  if (userCount() > 0) {
    fs.rmSync(SETUP_CODE_FILE, { force: true });
    return null;
  }
  try {
    return fs.readFileSync(SETUP_CODE_FILE, "utf8").trim();
  } catch {
    const bytes = crypto.randomBytes(8);
    const code = Array.from(bytes, (b) => ALPHABET[b % ALPHABET.length]).join("").replace(/^(.{4})/, "$1-");
    fs.writeFileSync(SETUP_CODE_FILE, `${code}\n`, { mode: 0o600 });
    return code;
  }
}

export function setupCodeValid(code: unknown): boolean {
  if (typeof code !== "string" || userCount() > 0) return false;
  let expected: string;
  try {
    expected = fs.readFileSync(SETUP_CODE_FILE, "utf8").trim();
  } catch {
    return false;
  }
  const a = Buffer.from(code.trim().toUpperCase());
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** The installer passes the machine's own main IP; if the internet sees the same address, it has a public IP. */
export async function inspectCloudflare(token: string) {
  const zones = await listZones(token);
  if (zones.length === 0) throw new CloudflareError("This token can't see any domains. Give it Zone → DNS → Edit for your domain.");
  const ip = await publicIp();
  const hostIp = process.env.TDP_HOST_IP ?? null;
  const hasPublicIp = Boolean(ip && hostIp && ip === hostIp);
  return {
    zones: zones.map((z) => ({ id: z.id, name: z.name, account: z.accountName })),
    publicIp: ip,
    hostIp,
    hasPublicIp,
    modes: availableModes(),
    suggestedMode: ROUTER_MODE,
  };
}

/**
 * What this install can do depends on how the installer connected the router: a tunnel always
 * works; "public" and "nginx" also need visitors to reach this machine on ports 80 and 443.
 */
export function availableModes(): Mode[] {
  if (ROUTER_MODE === "public") return ["public", "tunnel"];
  if (ROUTER_MODE === "nginx") return ["nginx", "tunnel"];
  return ["tunnel"];
}

export interface FinishInput {
  username: string;
  password: string;
  token: string;
  /** Optional separate token with Account → Cloudflare Tunnel → Edit. */
  tunnelToken?: string | null;
  zoneId: string;
  mode: Mode;
  panelHost: string;
  email?: string | null;
}

export async function finishSetup(input: FinishInput, log: (msg: string) => void): Promise<{ user: User; platform: Platform }> {
  if (userCount() > 0) throw new Error("Setup is already finished.");
  if (!availableModes().includes(input.mode)) {
    throw new Error(
      input.mode === "tunnel"
        ? "This server can't use a tunnel."
        : "This server wasn't installed for direct visitors. Run the installer again with TDP_MODE=public (or TDP_MODE=nginx if Nginx already runs here).",
    );
  }
  const username = input.username.trim();
  if (!/^[a-zA-Z0-9._-]{3,40}$/.test(username)) throw new Error("The username can use letters, numbers, dots, dashes and _ (3 to 40 characters).");
  const problem = passwordProblem(input.password, username);
  if (problem) throw new Error(problem);

  const zones = await listZones(input.token);
  const zone = zones.find((z) => z.id === input.zoneId);
  if (!zone) throw new Error("That domain isn't available to this token.");
  const panelHost = normalizeHostname(input.panelHost, zone.name);

  const installId = getSetting<string>("setupInstallId") ?? crypto.randomBytes(6).toString("hex");
  setSetting("setupInstallId", installId);

  let tunnelId: string | null = null;
  let ip: string | null = null;
  const tt = input.tunnelToken?.trim() || input.token;
  if (input.mode === "tunnel") {
    // A retry after a failed attempt reuses the tunnel it already made.
    tunnelId = getSetting<string>("setupTunnelId") ?? null;
    if (!tunnelId || !(await tunnelExists(tt, zone.accountId, tunnelId))) {
      log("Creating the Cloudflare tunnel");
      try {
        tunnelId = await createTunnel(tt, zone.accountId, `tayyem-deploy-${os.hostname()}-${installId}`.slice(0, 60));
      } catch (err) {
        if (err instanceof CloudflareError && /not allowed|authentication/i.test(err.message)) {
          throw new CloudflareError(
            "The token can't create Cloudflare tunnels. In Cloudflare, add an Account policy with Cloudflare Tunnel → Edit to the token, or enter a separate tunnel token in step 2. Then press Finish setup again.",
          );
        }
        throw err;
      }
      setSetting("setupTunnelId", tunnelId);
    }
    await configureTunnel(tt, zone.accountId, tunnelId, `http://${ROUTER_CONTAINER}:80`);
    log("Starting the tunnel connector");
    await ensureTunnelContainer(await tunnelToken(tt, zone.accountId, tunnelId));
  } else {
    ip = await publicIp();
    if (!ip) throw new Error("Couldn't find this server's public IP address.");
  }

  const platform: Platform = {
    installId,
    mode: input.mode,
    zoneId: zone.id,
    zoneName: zone.name,
    accountId: zone.accountId,
    panelHost,
    tunnelId,
    publicIp: ip,
    email: input.email?.trim() || null,
    panelRecordId: null,
  };

  setSetting("cloudflareToken", encrypt(input.token));
  if (input.tunnelToken?.trim()) setSetting("cloudflareTunnelToken", encrypt(input.tunnelToken.trim()));
  log(`Pointing ${panelHost} at this server`);
  platform.panelRecordId = await pointHostname(platform, panelHost);
  setSetting("platform", platform);
  // The router has to accept the configuration before the login exists: if it fails, setup can
  // simply be run again with the same code.
  await syncRouter();

  const user = await createUser(username, input.password);
  fs.rmSync(SETUP_CODE_FILE, { force: true });
  return { user, platform };
}
