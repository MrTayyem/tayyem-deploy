// The small part of the Cloudflare API this tool needs: check the token, list zones, manage the
// DNS records it created, and create the tunnel used by home servers.

const API = "https://api.cloudflare.com/client/v4";

export class CloudflareError extends Error {}

interface Envelope<T> {
  success: boolean;
  errors?: { code: number; message: string }[];
  result: T;
}

async function cf<T>(token: string, method: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${API}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw new CloudflareError("Couldn't reach Cloudflare. Check this server's internet connection.");
  }
  let data: Envelope<T>;
  try {
    data = (await res.json()) as Envelope<T>;
  } catch {
    throw new CloudflareError(`Cloudflare answered with an unexpected response (HTTP ${res.status}).`);
  }
  if (!data.success) {
    const msg = data.errors?.map((e) => e.message).join("; ") || `HTTP ${res.status}`;
    if (res.status === 401 || res.status === 403) throw new CloudflareError(`The Cloudflare token isn't allowed to do this: ${msg}`);
    throw new CloudflareError(`Cloudflare: ${msg}`);
  }
  return data.result;
}

export interface Zone {
  id: string;
  name: string;
  accountId: string;
  accountName: string;
}

export async function listZones(token: string): Promise<Zone[]> {
  const zones = await cf<{ id: string; name: string; status: string; account: { id: string; name: string } }[]>(
    token,
    "GET",
    "/zones?per_page=50&status=active",
  );
  return zones.map((z) => ({ id: z.id, name: z.name, accountId: z.account.id, accountName: z.account.name }));
}

/**
 * The IPv4 address this server reaches the internet from. Asked at 1.1.1.1 so the answer is always
 * IPv4: DNS A records need it, and on servers with IPv6 the hostname would answer over IPv6.
 */
export async function publicIp(): Promise<string | null> {
  try {
    const res = await fetch("https://1.1.1.1/cdn-cgi/trace", { signal: AbortSignal.timeout(8000) });
    const ip = /^ip=(.+)$/m.exec(await res.text())?.[1]?.trim();
    return ip && /^\d{1,3}(\.\d{1,3}){3}$/.test(ip) ? ip : null;
  } catch {
    return null;
  }
}

// ---- DNS ---------------------------------------------------------------------------------------

interface DnsRecord {
  id: string;
  type: string;
  name: string;
  content: string;
  proxied: boolean;
  comment: string | null;
}

export const recordComment = (installId: string) => `tayyem-deploy:${installId}`;

/**
 * Points `hostname` at this server: a proxied CNAME to the tunnel (home servers) or a DNS-only A
 * record to the public IP (servers with their own address). Records this install didn't create
 * are never overwritten.
 */
export async function upsertRecord(
  token: string,
  zoneId: string,
  installId: string,
  hostname: string,
  target: { type: "CNAME"; content: string } | { type: "A"; content: string },
): Promise<string> {
  const existing = await cf<DnsRecord[]>(token, "GET", `/zones/${zoneId}/dns_records?name=${encodeURIComponent(hostname)}`);
  const mine = recordComment(installId);
  const foreign = existing.filter((r) => r.comment !== mine);
  if (foreign.length > 0) {
    throw new CloudflareError(
      `${hostname} already has a ${foreign[0].type} record in Cloudflare that this tool didn't create. Pick another name, or delete that record first.`,
    );
  }
  const body = { ...target, name: hostname, proxied: target.type === "CNAME", ttl: 1, comment: mine };
  const own = existing.find((r) => r.comment === mine);
  if (own) {
    const updated = await cf<DnsRecord>(token, "PUT", `/zones/${zoneId}/dns_records/${own.id}`, body);
    for (const extra of existing.filter((r) => r.id !== own.id)) await deleteRecord(token, zoneId, extra.id);
    return updated.id;
  }
  return (await cf<DnsRecord>(token, "POST", `/zones/${zoneId}/dns_records`, body)).id;
}

export async function deleteRecord(token: string, zoneId: string, recordId: string) {
  try {
    await cf(token, "DELETE", `/zones/${zoneId}/dns_records/${recordId}`);
  } catch (err) {
    // Already gone is fine.
    if (!(err instanceof CloudflareError) || !/not found|does not exist|81044/i.test(err.message)) throw err;
  }
}

// ---- Tunnel (home servers) ------------------------------------------------------------------------

export async function createTunnel(token: string, accountId: string, name: string): Promise<string> {
  const tunnel = await cf<{ id: string }>(token, "POST", `/accounts/${accountId}/cfd_tunnel`, { name, config_src: "cloudflare" });
  return tunnel.id;
}

export async function tunnelExists(token: string, accountId: string, tunnelId: string) {
  try {
    const t = await cf<{ id: string; deleted_at: string | null }>(token, "GET", `/accounts/${accountId}/cfd_tunnel/${tunnelId}`);
    return !t.deleted_at;
  } catch {
    return false;
  }
}

/** Sends every hostname to the router; the router decides which app answers. */
export async function configureTunnel(token: string, accountId: string, tunnelId: string, routerUrl: string) {
  await cf(token, "PUT", `/accounts/${accountId}/cfd_tunnel/${tunnelId}/configurations`, {
    config: { ingress: [{ service: routerUrl }] },
  });
}

export async function tunnelToken(token: string, accountId: string, tunnelId: string): Promise<string> {
  return cf<string>(token, "GET", `/accounts/${accountId}/cfd_tunnel/${tunnelId}/token`);
}

export async function tunnelStatus(token: string, accountId: string, tunnelId: string): Promise<string> {
  try {
    const t = await cf<{ status: string }>(token, "GET", `/accounts/${accountId}/cfd_tunnel/${tunnelId}`);
    return t.status; // healthy | degraded | down | inactive
  } catch {
    return "unknown";
  }
}

export const tunnelTarget = (tunnelId: string) => `${tunnelId}.cfargotunnel.com`;
