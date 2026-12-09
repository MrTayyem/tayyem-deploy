import http from "node:http";
import { CADDY_SOCKET, PANEL_CONTAINER, PORT } from "./config.ts";

// The router is Caddy. The panel rebuilds its whole configuration from the database and loads it
// in one call, so the router always matches what the panel shows: no files to edit by hand.

export type Mode = "tunnel" | "public" | "nginx";

export interface RouteTarget {
  hostname: string;
  /** host:port on the apps network */
  upstream: string;
  /** More addresses that show the same app. */
  aliases?: string[];
  /** Addresses that send visitors to the main one (like www → the bare domain). */
  redirects?: string[];
}

export interface RouterState {
  mode: Mode | null;
  panelHost: string | null;
  email?: string | null;
  apps: RouteTarget[];
}

const NOT_DEPLOYED = `<!doctype html><meta charset="utf-8"><title>Nothing here yet</title>
<style>body{font:16px system-ui,sans-serif;background:#0b0b0f;color:#d4d4d8;display:grid;place-items:center;min-height:100vh;margin:0}
main{text-align:center}h1{font-size:20px;color:#fafafa}</style>
<main><h1>Nothing is deployed at this address</h1><p>Served by Tayyem Deploy.</p></main>`;

/** Caddy's JSON config needs the ranges spelled out ("private_ranges" only exists in Caddyfiles). */
const PRIVATE_RANGES = ["127.0.0.0/8", "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "::1/128", "fc00::/7"];

export function buildConfig(state: RouterState) {
  const routes: unknown[] = [];
  if (state.panelHost) {
    routes.push({
      match: [{ host: [state.panelHost] }],
      handle: [{ handler: "reverse_proxy", upstreams: [{ dial: `${PANEL_CONTAINER}:${PORT}` }], flush_interval: -1 }],
      terminal: true,
    });
  }
  for (const app of state.apps) {
    if (app.redirects?.length) {
      routes.push({
        match: [{ host: app.redirects }],
        handle: [{ handler: "static_response", status_code: 308, headers: { Location: [`https://${app.hostname}{http.request.uri}`] } }],
        terminal: true,
      });
    }
    routes.push({
      match: [{ host: [app.hostname, ...(app.aliases ?? [])] }],
      handle: [{ handler: "reverse_proxy", upstreams: [{ dial: app.upstream }] }],
      terminal: true,
    });
  }
  routes.push({
    handle: [{ handler: "static_response", status_code: 404, headers: { "Content-Type": ["text/html; charset=utf-8"] }, body: NOT_DEPLOYED }],
  });

  // Servers with a public IP: the router gets certificates from Let's Encrypt itself. Behind the
  // Cloudflare tunnel or the server's own Nginx, HTTPS is done in front of it and the router only
  // speaks plain HTTP. Nginx passes the visitor's address in X-Forwarded-For, so trust it from
  // private addresses (Nginx reaches the router through Docker's bridge).
  const server =
    state.mode === "public"
      ? { listen: [":443"], routes }
      : {
          listen: [":80"],
          routes,
          automatic_https: { disable: true },
          ...(state.mode === "nginx" ? { trusted_proxies: { source: "static", ranges: PRIVATE_RANGES } } : {}),
        };

  return {
    admin: { listen: `unix/${CADDY_SOCKET}` },
    logging: { logs: { default: { level: "WARN" } } },
    apps: {
      http: { servers: { main: server } },
      ...(state.mode === "public" && state.email
        ? { tls: { automation: { policies: [{ issuers: [{ module: "acme", email: state.email }] }] } } }
        : {}),
    },
  };
}

function request(method: string, path: string, body?: string): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { socketPath: CADDY_SOCKET, path, method, headers: body ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) } : {} },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (text += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
      },
    );
    req.setTimeout(30_000, () => req.destroy(new Error("The router didn't answer in time.")));
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

let pending: Promise<void> = Promise.resolve();

/** Loads a full configuration. Calls are queued so two changes never race. */
export function applyRouter(state: RouterState): Promise<void> {
  const run = async () => {
    const res = await request("POST", "/load", JSON.stringify(buildConfig(state)));
    if (res.status >= 300) throw new Error(`The router rejected the configuration: ${res.text.slice(0, 500)}`);
  };
  const next = pending.then(run, run);
  pending = next.catch(() => {});
  return next;
}

export async function routerReachable() {
  try {
    return (await request("GET", "/config/")).status === 200;
  } catch {
    return false;
  }
}
