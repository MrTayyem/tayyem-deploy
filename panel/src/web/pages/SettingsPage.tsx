import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { api, errorText, type NginxStatus, type Settings } from "../api";
import { GithubSection } from "../github";
import { Alert, Button, Field, PageHeader, Section } from "../ui";

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex justify-between gap-4 border-b border-zinc-800/70 py-2 text-sm last:border-0">
      <dt className="text-zinc-400">{label}</dt>
      <dd className="text-right text-zinc-100">{children}</dd>
    </div>
  );
}

const ok = (good: boolean, yes: string, no: string) => <span className={good ? "text-emerald-300" : "text-red-300"}>{good ? yes : no}</span>;

export function SettingsPage() {
  const [s, setS] = useState<Settings | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api<Settings>("/settings").then(setS, (e) => setError(errorText(e)));
  }, []);

  return (
    <>
      <PageHeader title="Settings" />
      {error && <Alert>{error}</Alert>}
      <div className="grid gap-4 lg:grid-cols-2">
        {s && (
          <Section title="This server">
            <dl>
              <Row label="Panel">{s.panelHost}</Row>
              <Row label="Domain">{s.domain}</Row>
              <Row label="Visitors arrive">
                {s.mode === "tunnel" ? "through a Cloudflare tunnel" : s.mode === "nginx" ? `through this server's Nginx at ${s.publicIp}` : `directly at ${s.publicIp}`}
              </Row>
              {s.tunnel && <Row label="Tunnel">{ok(s.tunnel.status === "healthy" && s.tunnel.connectorRunning, "connected", s.tunnel.connectorRunning ? `connector running, Cloudflare says ${s.tunnel.status}` : "connector not running")}</Row>}
              <Row label="Router">{ok(s.routerOk, "working", "not answering")}</Row>
              <Row label="Machine">
                {s.host.hostname} · {s.host.cpus} CPU · {(s.host.memoryBytes / 1024 ** 3).toFixed(1)} GB · {s.host.arch}
              </Row>
              <Row label="System">{s.host.os}</Row>
              <Row label="Docker">{s.host.dockerVersion}</Row>
              <Row label="Memory limits">{ok(s.host.memoryLimitSupport, "supported", "not supported by this system")}</Row>
              <Row label="Version">Tayyem Deploy {s.version}</Row>
            </dl>
          </Section>
        )}
        <div className="space-y-4">
          {s?.mode === "nginx" && <NginxSection status={s.nginx} />}
          <GithubSection />
          <PasswordForm />
          <TokenForm domain={s?.domain} />
        </div>
      </div>
    </>
  );
}

function PasswordForm() {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ tone: "ok" | "error"; text: string } | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setMsg(null);
    try {
      await api("/settings/password", { body: { current, next } });
      setCurrent("");
      setNext("");
      setMsg({ tone: "ok", text: "Password changed. Other devices were logged out." });
    } catch (err) {
      setMsg({ tone: "error", text: errorText(err) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Section title="Change password">
      <form onSubmit={submit} className="space-y-3">
        <Field label="Current password" htmlFor="pw-cur">
          <input id="pw-cur" type="password" className="input" value={current} onChange={(e) => setCurrent(e.target.value)} autoComplete="current-password" required />
        </Field>
        <Field label="New password" htmlFor="pw-new" hint="At least 10 characters.">
          <input id="pw-new" type="password" className="input" value={next} onChange={(e) => setNext(e.target.value)} autoComplete="new-password" required minLength={10} />
        </Field>
        {msg && <Alert tone={msg.tone}>{msg.text}</Alert>}
        <Button type="submit" variant="primary" loading={busy}>
          Change password
        </Button>
      </form>
    </Section>
  );
}

function TokenForm({ domain }: { domain?: string }) {
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ tone: "ok" | "error"; text: string } | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setMsg(null);
    try {
      await api("/settings/cloudflare-token", { body: { token } });
      setToken("");
      setMsg({ tone: "ok", text: "The new token is saved. You can delete the old one in Cloudflare." });
    } catch (err) {
      setMsg({ tone: "error", text: errorText(err) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Section title="Cloudflare token" description={`Replace the token, for example after rotating it. It must still be able to edit DNS for ${domain ?? "your domain"}.`}>
      <form onSubmit={submit} className="space-y-3">
        <input aria-label="New Cloudflare token" type="password" className="input font-mono" value={token} onChange={(e) => setToken(e.target.value)} autoComplete="off" required minLength={20} />
        {msg && <Alert tone={msg.tone}>{msg.text}</Alert>}
        <Button type="submit" loading={busy}>
          Save new token
        </Button>
      </form>
    </Section>
  );
}

const STATE_TEXT = { active: "HTTPS ready", pending: "getting a certificate", error: "problem" } as const;
const STATE_TONE = { active: "text-emerald-300", pending: "text-amber-300", error: "text-red-300" } as const;

function NginxSection({ status }: { status: NginxStatus | null }) {
  const domains = Object.entries(status?.domains ?? {}).sort(([a], [b]) => a.localeCompare(b));
  return (
    <Section title="Nginx sites">
      {!status ? (
        <p className="text-sm text-zinc-400">Waiting for the helper on the server. If this stays, run: sudo tdp nginx</p>
      ) : (
        <>
          {!status.ok && status.error && <Alert>{status.error}</Alert>}
          <dl>
            {domains.map(([host, d]) => (
              <Row key={host} label={host}>
                <span className={STATE_TONE[d.state]} title={d.message}>
                  {STATE_TEXT[d.state]}
                  {d.state === "active" && d.certExpires ? ` · renews before ${new Date(d.certExpires).toLocaleDateString()}` : ""}
                </span>
                {d.state !== "active" && d.message && <span className="block text-xs text-zinc-500">{d.message}</span>}
              </Row>
            ))}
          </dl>
          <p className="mt-3 text-xs text-zinc-500">
            Each address gets its own file in /etc/nginx/tayyem-deploy and a Let's Encrypt certificate. Nginx is only reloaded after its configuration test passes. Updated{" "}
            {new Date(status.updatedAt).toLocaleString()}.
          </p>
        </>
      )}
    </Section>
  );
}
