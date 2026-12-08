import { useState, type FormEvent } from "react";
import { api, errorText } from "../api";
import { Alert, Button, Card, Field, Logo, cx } from "../ui";

type Mode = "tunnel" | "public" | "nginx";

interface Inspect {
  zones: { id: string; name: string; account: string }[];
  publicIp: string | null;
  hostIp: string | null;
  hasPublicIp: boolean;
  modes: Mode[];
  suggestedMode: Mode;
}

const STEPS = ["Setup code", "Cloudflare", "Domain & login", "Confirm"];

export function Setup({ onDone }: { onDone: (panelUrl: string) => void }) {
  const [step, setStep] = useState(0);
  const [code, setCode] = useState("");
  const [token, setToken] = useState("");
  const [tunnelToken, setTunnelToken] = useState("");
  const [separate, setSeparate] = useState(false);
  const [info, setInfo] = useState<Inspect | null>(null);
  const [zoneId, setZoneId] = useState("");
  const [mode, setMode] = useState<Mode>("tunnel");
  const [panelHost, setPanelHost] = useState("deploy");
  const [email, setEmail] = useState("");
  const [username, setUsername] = useState("admin");
  const [password, setPassword] = useState("");
  const [password2, setPassword2] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const zone = info?.zones.find((z) => z.id === zoneId);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      if (step === 0) {
        await api("/setup/check", { body: { code } });
        setStep(1);
      } else if (step === 1) {
        const r = await api<Inspect>("/setup/cloudflare", { body: { code, token } });
        setInfo(r);
        setZoneId(r.zones[0]?.id ?? "");
        setMode(r.suggestedMode);
        setStep(2);
      } else if (step === 2) {
        if (password !== password2) throw new Error("The two passwords don't match.");
        setStep(3);
      } else {
        const r = await api<{ panelUrl: string }>("/setup/finish", {
          body: { code, token, tunnelToken: separate ? tunnelToken : null, zoneId, mode, panelHost, email: email || null, username, password },
        });
        onDone(r.panelUrl);
      }
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mx-auto flex min-h-screen max-w-xl flex-col justify-center px-4 py-10">
      <div className="mb-6 flex items-center gap-3">
        <Logo />
        <div>
          <h1 className="text-xl font-semibold text-zinc-50">Set up Tayyem Deploy</h1>
          <p className="text-sm text-zinc-400">A few questions, then you can deploy apps from this page.</p>
        </div>
      </div>

      <ol className="mb-5 flex gap-2 text-xs">
        {STEPS.map((s, i) => (
          <li key={s} className={cx("flex-1 border-t-2 pt-2", i <= step ? "border-indigo-500 text-zinc-200" : "border-zinc-800 text-zinc-500")}>
            {i + 1}. {s}
          </li>
        ))}
      </ol>

      <Card className="p-6">
        <form onSubmit={submit} className="space-y-5">
          {step === 0 && (
            <Field label="Setup code" htmlFor="code" hint="The installer printed it. To see it again on the server: sudo tdp setup-code">
              <input id="code" className="input font-mono uppercase tracking-widest" value={code} onChange={(e) => setCode(e.target.value)} placeholder="XXXX-XXXX" autoFocus required autoComplete="off" />
            </Field>
          )}

          {step === 1 && (
            <>
              <Field
                label="Cloudflare API token"
                htmlFor="token"
                hint={
                  <>
                    Create one at dash.cloudflare.com → My Profile → API Tokens, with <b>Zone → DNS → Edit</b> for your domain. For a home server also add{" "}
                    <b>Account → Cloudflare Tunnel → Edit</b>. It's stored encrypted on this server.
                  </>
                }
              >
                <input id="token" type="password" className="input font-mono" value={token} onChange={(e) => setToken(e.target.value)} autoFocus required autoComplete="off" />
              </Field>
              <label className="flex items-center gap-2 text-sm text-zinc-300">
                <input type="checkbox" checked={separate} onChange={(e) => setSeparate(e.target.checked)} className="size-4 accent-indigo-500" />
                The tunnel permission is on a different token
              </label>
              {separate && (
                <Field label="Tunnel token" htmlFor="tunnelToken" hint="A token with Account → Cloudflare Tunnel → Edit. Only used for the tunnel.">
                  <input id="tunnelToken" type="password" className="input font-mono" value={tunnelToken} onChange={(e) => setTunnelToken(e.target.value)} required autoComplete="off" />
                </Field>
              )}
            </>
          )}

          {step === 2 && info && (
            <>
              <Field label="Domain" htmlFor="zone" hint="Apps get addresses on this domain, like blog.yourdomain.com.">
                <select id="zone" className="input" value={zoneId} onChange={(e) => setZoneId(e.target.value)}>
                  {info.zones.map((z) => (
                    <option key={z.id} value={z.id}>
                      {z.name}
                    </option>
                  ))}
                </select>
              </Field>
              {info.zones.length > 1 && (
                <Alert tone="warn">This token can manage {info.zones.length} domains. Tayyem Deploy only touches the one you pick, but a token limited to that domain is safer.</Alert>
              )}

              <fieldset>
                <legend className="label">How do visitors reach this server?</legend>
                <div className="grid gap-2 sm:grid-cols-2">
                  {(
                    [
                      ["tunnel", "Through a Cloudflare tunnel", "For home servers and anything behind a router. No ports to open, your IP stays hidden."],
                      ["public", "Directly, by its IP address", `For servers with a public or static IP and ports 80 and 443 open${info.publicIp ? ` (${info.publicIp})` : ""}. HTTPS certificates are automatic.`],
                      ["nginx", "Through this server's Nginx", `Nginx already runs here. Tayyem Deploy adds one Nginx site and certificate per address, and never touches your other sites${info.publicIp ? ` (${info.publicIp})` : ""}.`],
                    ] as const
                  )
                    .filter(([value]) => info.modes.includes(value))
                    .map(([value, title, text]) => (
                    <label key={value} className={cx("cursor-pointer rounded-lg border p-3 text-sm", mode === value ? "border-indigo-500 bg-indigo-500/10" : "border-zinc-700 hover:border-zinc-600")}>
                      <input type="radio" name="mode" value={value} checked={mode === value} onChange={() => setMode(value)} className="sr-only" />
                      <span className="block font-medium text-zinc-100">
                        {title}
                        {info.suggestedMode === value && <span className="ml-1.5 text-xs font-normal text-indigo-300">suggested</span>}
                      </span>
                      <span className="mt-1 block text-xs text-zinc-400">{text}</span>
                    </label>
                  ))}
                </div>
              </fieldset>

              <Field label="Address of this panel" htmlFor="panelHost" hint={zone ? `The panel will open at https://${panelHost.includes(".") ? panelHost : `${panelHost}.${zone.name}`}` : undefined}>
                <input id="panelHost" className="input" value={panelHost} onChange={(e) => setPanelHost(e.target.value)} required />
              </Field>

              {info.modes.length === 1 && info.modes[0] === "tunnel" && info.hasPublicIp && (
                <Alert tone="warn">This server has a public IP, but it was installed for a tunnel. To serve visitors directly, run the installer again with TDP_MODE=public (or TDP_MODE=nginx if Nginx runs here).</Alert>
              )}

              {mode !== "tunnel" && (
                <Field label="Email for HTTPS certificates (optional)" htmlFor="email" hint="Let's Encrypt writes to it only if a certificate is about to expire.">
                  <input id="email" type="email" className="input" value={email} onChange={(e) => setEmail(e.target.value)} />
                </Field>
              )}

              <div className="border-t border-zinc-800 pt-5">
                <p className="mb-3 text-sm font-medium text-zinc-200">Your login for this panel</p>
                <div className="space-y-4">
                  <Field label="Username" htmlFor="username">
                    <input id="username" className="input" value={username} onChange={(e) => setUsername(e.target.value)} required autoComplete="username" />
                  </Field>
                  <Field label="Password" htmlFor="password" hint="At least 10 characters. This login controls the whole server, so make it strong.">
                    <input id="password" type="password" className="input" value={password} onChange={(e) => setPassword(e.target.value)} required minLength={10} autoComplete="new-password" />
                  </Field>
                  <Field label="Password again" htmlFor="password2">
                    <input id="password2" type="password" className="input" value={password2} onChange={(e) => setPassword2(e.target.value)} required autoComplete="new-password" />
                  </Field>
                </div>
              </div>
            </>
          )}

          {step === 3 && zone && (
            <div className="space-y-3 text-sm">
              <p className="text-zinc-200">Ready. This will:</p>
              <ul className="list-disc space-y-1.5 pl-5 text-zinc-400">
                {mode === "tunnel" ? (
                  <li>create a Cloudflare tunnel for this server and start it</li>
                ) : mode === "nginx" ? (
                  <li>point new addresses at {info?.publicIp}, and add an Nginx site with an HTTPS certificate for each one</li>
                ) : (
                  <li>point new addresses at {info?.publicIp} and get HTTPS certificates automatically</li>
                )}
                <li>
                  add a DNS record for <b className="text-zinc-200">{panelHost.includes(".") ? panelHost : `${panelHost}.${zone.name}`}</b>
                </li>
                <li>
                  create the user <b className="text-zinc-200">{username}</b>
                </li>
              </ul>
            </div>
          )}

          {error && <Alert>{error}</Alert>}

          <div className="flex items-center justify-between gap-3 pt-1">
            {step > 0 ? (
              <Button variant="ghost" onClick={() => setStep(step === 3 ? 2 : step - 1)} disabled={busy}>
                Back
              </Button>
            ) : (
              <span />
            )}
            <Button type="submit" variant="primary" loading={busy}>
              {step === 3 ? (busy ? "Setting up…" : "Finish setup") : "Continue"}
            </Button>
          </div>
        </form>
      </Card>
    </div>
  );
}
