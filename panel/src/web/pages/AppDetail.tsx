import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { api, duration, errorText, timeAgo, type AppDetail as Detail, type AppFile, type Deployment, type DnsCheck } from "../api";
import {
  AddressHint,
  BuildSettings,
  DatabasePicker,
  EnvEditor,
  FilesEditor,
  MEMORY_OPTIONS,
  VolumesEditor,
  buildKeysFromRows,
  fromRows,
  toRows,
  useZones,
  type BuildFields,
  type EnvRow,
} from "../forms";
import { AutoDeployToggle, BranchSelect } from "../github";
import { navigate } from "../router";
import { Alert, Button, Field, LogBox, PageHeader, Section, StatusBadge, cx } from "../ui";

type Tab = "deploys" | "logs" | "domains" | "settings";

export function AppDetail({ id }: { id: number }) {
  const [app, setApp] = useState<Detail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>("deploys");
  const [deploys, setDeploys] = useState<Deployment[]>([]);
  const [selected, setSelected] = useState<number | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [a, d] = await Promise.all([api<Detail>(`/apps/${id}`), api<Deployment[]>(`/apps/${id}/deployments`)]);
      setApp(a);
      setDeploys(d);
      setSelected((s) => s ?? d[0]?.id ?? null);
      setError(null);
    } catch (err) {
      setError(errorText(err));
    }
  }, [id]);

  useEffect(() => {
    load();
    const t = setInterval(load, 4000);
    return () => clearInterval(t);
  }, [load]);

  async function action(name: string, fn: () => Promise<unknown>) {
    setBusy(name);
    setNotice(null);
    try {
      await fn();
      await load();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
    }
  }

  const deploy = () =>
    action("deploy", async () => {
      const r = await api<{ deploymentId: number }>(`/apps/${id}/deploy`, { body: {} });
      setSelected(r.deploymentId);
      setTab("deploys");
    });

  if (!app) return error ? <Alert>{error}</Alert> : <p className="text-sm text-zinc-500">Loading…</p>;

  const running = app.status === "running";
  return (
    <>
      <PageHeader
        title={app.name}
        subtitle={
          <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <StatusBadge status={app.status} />
            {app.url && (
              <a href={app.url} target="_blank" rel="noreferrer">
                {app.hostname} ↗
              </a>
            )}
          </span>
        }
        actions={
          <>
            <Button variant="primary" onClick={deploy} loading={busy === "deploy"} disabled={app.status === "building"}>
              {app.status === "building" ? "Deploying…" : "Deploy"}
            </Button>
            {app.container && running && (
              <>
                <Button onClick={() => action("restart", () => api(`/apps/${id}/restart`, { body: {} }))} loading={busy === "restart"}>
                  Restart
                </Button>
                <Button onClick={() => action("stop", () => api(`/apps/${id}/stop`, { body: {} }))} loading={busy === "stop"}>
                  Stop
                </Button>
              </>
            )}
            {app.container && app.status === "stopped" && (
              <Button onClick={() => action("start", () => api(`/apps/${id}/start`, { body: {} }))} loading={busy === "start"}>
                Start
              </Button>
            )}
          </>
        }
      />

      {error && (
        <div className="mb-4">
          <Alert>{error}</Alert>
        </div>
      )}
      {notice && (
        <div className="mb-4">
          <Alert tone="ok">{notice}</Alert>
        </div>
      )}
      {app.source.type === "upload" && !app.source.uploadedAt && <div className="mb-4"><Alert tone="info">Upload a zip in Settings to deploy this app.</Alert></div>}

      <div className="mb-4 flex gap-1 border-b border-zinc-800" role="tablist">
        {(
          [
            ["deploys", "Deploys"],
            ["logs", "Live logs"],
            ["domains", "Addresses"],
            ["settings", "Settings"],
          ] as const
        ).map(([t, label]) => (
          <button
            key={t}
            role="tab"
            aria-selected={tab === t}
            onClick={() => setTab(t)}
            className={cx("-mb-px border-b-2 px-3 py-2 text-sm font-medium", tab === t ? "border-indigo-500 text-zinc-50" : "border-transparent text-zinc-400 hover:text-zinc-200")}
          >
            {label}
          </button>
        ))}
      </div>

      {tab === "deploys" && <Deploys appId={id} deploys={deploys} selected={selected} onSelect={setSelected} current={app.image} onChange={load} />}
      {tab === "logs" && (app.container ? <LiveLogs appId={id} key={app.container} /> : <Alert tone="info">Deploy the app to see its logs.</Alert>)}
      {tab === "domains" && <Addresses app={app} onChange={load} />}
      {tab === "settings" && <AppSettings app={app} onSaved={(msg) => (setNotice(msg), load())} />}
    </>
  );
}

function Deploys({
  appId,
  deploys,
  selected,
  onSelect,
  current,
  onChange,
}: {
  appId: number;
  deploys: Deployment[];
  selected: number | null;
  onSelect: (id: number) => void;
  current: string | null;
  onChange: () => void;
}) {
  const [busy, setBusy] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (deploys.length === 0) return <Alert tone="info">No deploys yet.</Alert>;

  return (
    <div className="grid gap-4 lg:grid-cols-[320px_1fr]">
      <ul className="space-y-1.5">
        {deploys.map((d) => (
          <li key={d.id}>
            <button
              onClick={() => onSelect(d.id)}
              className={cx("w-full rounded-lg border px-3 py-2.5 text-left text-sm transition", selected === d.id ? "border-indigo-500/60 bg-indigo-500/10" : "border-zinc-800 bg-zinc-900/60 hover:border-zinc-700")}
            >
              <span className="flex items-center justify-between gap-2">
                <span className="font-medium text-zinc-100">#{d.id}</span>
                <StatusBadge status={d.status} />
              </span>
              <span className="mt-1 block text-xs text-zinc-500">
                {d.trigger}
                {d.commit_sha ? ` · ${d.commit_sha.slice(0, 7)}` : ""} · {timeAgo(d.started_at)}
                {d.finished_at ? ` · ${duration(d.started_at, d.finished_at)}` : ""}
                {d.image && d.image === current && d.status === "success" ? " · live" : ""}
              </span>
            </button>
            {selected === d.id && d.status === "success" && d.image && d.image !== current && (
              <Button
                size="sm"
                className="mt-1.5 w-full"
                loading={busy === d.id}
                onClick={async () => {
                  setBusy(d.id);
                  setError(null);
                  try {
                    const r = await api<{ deploymentId: number }>(`/apps/${appId}/rollback`, { body: { deploymentId: d.id } });
                    onSelect(r.deploymentId);
                    onChange();
                  } catch (err) {
                    setError(errorText(err));
                  } finally {
                    setBusy(null);
                  }
                }}
              >
                Go back to this version
              </Button>
            )}
          </li>
        ))}
        {error && <Alert>{error}</Alert>}
      </ul>
      {selected && <DeployLog key={selected} id={selected} />}
    </div>
  );
}

function DeployLog({ id }: { id: number }) {
  const [text, setText] = useState("");
  useEffect(() => {
    const es = new EventSource(`/api/deployments/${id}/stream`);
    es.addEventListener("log", (e) => setText((t) => t + JSON.parse((e as MessageEvent).data)));
    es.addEventListener("status", (e) => {
      const s = JSON.parse((e as MessageEvent).data);
      if (s === "success" || s === "failed") es.close();
    });
    es.onerror = () => es.close();
    return () => es.close();
  }, [id]);
  return <LogBox text={text} className="h-[65vh]" empty="Waiting for the build to start…" />;
}

function LiveLogs({ appId }: { appId: number }) {
  const [lines, setLines] = useState<string[]>([]);
  const [ended, setEnded] = useState(false);
  const [paused, setPaused] = useState(false);
  const pausedRef = useRef(paused);
  pausedRef.current = paused;

  useEffect(() => {
    const es = new EventSource(`/api/apps/${appId}/logs/stream`);
    es.addEventListener("lines", (e) => {
      if (pausedRef.current) return;
      const incoming = JSON.parse((e as MessageEvent).data) as string[];
      // Shorten Docker's timestamps to the time of day.
      const tidy = incoming.map((l) => l.replace(/^\d{4}-\d\d-\d\dT(\d\d:\d\d:\d\d)\.\d+Z /, "$1  "));
      setLines((prev) => [...prev, ...tidy].slice(-2000));
    });
    es.addEventListener("end", () => {
      setEnded(true);
      es.close();
    });
    es.onerror = () => setEnded(true);
    return () => es.close();
  }, [appId]);

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between text-xs text-zinc-500">
        <span>{ended ? "The log stream ended (the app stopped or restarted). Reopen this tab to reconnect." : "Live. Times are UTC."}</span>
        <span className="flex gap-2">
          <Button size="sm" variant="ghost" onClick={() => setPaused(!paused)}>
            {paused ? "Resume" : "Pause"}
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setLines([])}>
            Clear
          </Button>
        </span>
      </div>
      <LogBox text={lines.join("\n")} className="h-[65vh]" empty="No output yet." />
    </div>
  );
}

function AppSettings({ app, onSaved }: { app: Detail; onSaved: (msg: string) => void }) {
  const src = app.source;
  const [name, setName] = useState(app.name);
  const [hostname, setHostname] = useState(app.hostname ?? "");
  const [port, setPort] = useState(app.port ? String(app.port) : "");
  const [memory, setMemory] = useState(app.memoryMb);
  const [env, setEnv] = useState<EnvRow[]>(toRows(app.env, app.buildEnv));
  const [databaseIds, setDatabaseIds] = useState<number[]>(app.databaseIds);
  const [files, setFiles] = useState<AppFile[]>(app.files);
  const [volumes, setVolumes] = useState<string[]>(app.volumes);
  const zones = useZones();
  const [repo, setRepo] = useState(src.type === "git" ? src.repo : "");
  const [branch, setBranch] = useState(src.type === "git" ? src.branch : "");
  const [token, setToken] = useState("");
  const [autoDeploy, setAutoDeploy] = useState(src.type === "git" ? Boolean(src.autoDeploy) : false);
  const [image, setImage] = useState(src.type === "image" ? src.image : "");
  const [build, setBuild] = useState<BuildFields>(
    src.type === "image"
      ? { rootDir: "", kind: "auto", buildCommand: "", outputDir: "", dockerfile: "", javaVersion: "" }
      : { rootDir: src.rootDir, kind: src.kind, buildCommand: src.buildCommand, outputDir: src.outputDir, dockerfile: src.type === "git" ? src.dockerfile : "", javaVersion: src.javaVersion ?? "" },
  );
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy("save");
    setError(null);
    try {
      const source =
        src.type === "git"
          ? { type: "git", repo, branch, token: token || undefined, github: src.github ?? null, autoDeploy, ...build }
          : src.type === "image"
            ? { type: "image", image }
            : { type: "upload", rootDir: build.rootDir, kind: build.kind, buildCommand: build.buildCommand, outputDir: build.outputDir, javaVersion: build.javaVersion };
      const r = await api<{ restarted: boolean; needsDeploy: boolean }>(`/apps/${app.id}`, {
        method: "PATCH",
        body: {
          name,
          hostname: hostname || null,
          port: port ? Number(port) : null,
          memoryMb: memory,
          env: fromRows(env),
          buildEnv: buildKeysFromRows(env),
          files: files.filter((f) => f.path.trim()),
          volumes: volumes.map((v) => v.trim()).filter(Boolean),
          source,
        },
      });
      let restarted = r.restarted;
      if ([...databaseIds].sort().join() !== [...app.databaseIds].sort().join()) {
        const d = await api<{ restarted: boolean }>(`/apps/${app.id}/databases`, { method: "PUT", body: { databaseIds } });
        restarted ||= d.restarted;
      }
      setToken("");
      onSaved(
        restarted
          ? "Saved, and the app was restarted with the new settings."
          : r.needsDeploy
            ? "Saved. Source, build and build-variable changes apply on the next deploy."
            : "Saved.",
      );
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
    }
  }

  async function upload() {
    if (!file) return;
    setBusy("upload");
    setError(null);
    try {
      const form = new FormData();
      form.append("file", file);
      await api(`/apps/${app.id}/upload`, { form });
      onSaved("Uploaded. A new deploy has started.");
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
    }
  }

  async function remove() {
    if (!window.confirm(`Delete ${app.name}? Its container, images, saved folders and DNS records are removed. This can't be undone.`)) return;
    setBusy("delete");
    try {
      await api(`/apps/${app.id}`, { method: "DELETE" });
      navigate("/");
    } catch (err) {
      setError(errorText(err));
      setBusy(null);
    }
  }

  return (
    <form onSubmit={save} className="space-y-4">
      <Section title="General">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Name" htmlFor="s-name">
            <input id="s-name" className="input" value={name} onChange={(e) => setName(e.target.value)} required />
          </Field>
          <Field
            label="Main address"
            htmlFor="s-host"
            hint={
              <>
                Changing it moves the DNS record. Empty removes the public address. <AddressHint zones={zones} />
              </>
            }
          >
            <input id="s-host" className="input" value={hostname} onChange={(e) => setHostname(e.target.value)} />
          </Field>
          <Field label="Port" htmlFor="s-port">
            <input id="s-port" type="number" min={1} max={65535} className="input" value={port} onChange={(e) => setPort(e.target.value)} />
          </Field>
          <Field label="Memory limit" htmlFor="s-mem">
            <select id="s-mem" className="input" value={memory} onChange={(e) => setMemory(Number(e.target.value))}>
              {[...new Set([...MEMORY_OPTIONS, app.memoryMb])].sort((a, b) => a - b).map((m) => (
                <option key={m} value={m}>
                  {m >= 1024 ? `${m / 1024} GB` : `${m} MB`}
                </option>
              ))}
            </select>
          </Field>
        </div>
      </Section>

      <Section title="Source" description={src.type === "image" ? "The Docker image to run." : "Changes apply on the next deploy."}>
        <div className="space-y-4">
          {src.type === "git" && (
            <>
              {src.github ? (
                <div className="grid gap-4 sm:grid-cols-2">
                  <Field label="Repository" hint="Picked from GitHub. Create a new app to use another repository.">
                    <div className="input font-mono text-zinc-300">{src.github.fullName}</div>
                  </Field>
                  <Field label="Branch" htmlFor="s-branch">
                    <BranchSelect id="s-branch" link={src.github} value={branch} onChange={setBranch} />
                  </Field>
                </div>
              ) : (
                <Field label="Repository address" htmlFor="s-repo">
                  <input id="s-repo" className="input font-mono" value={repo} onChange={(e) => setRepo(e.target.value)} required />
                </Field>
              )}
              <AutoDeployToggle checked={autoDeploy} onChange={setAutoDeploy} viaGithub={Boolean(src.github)} />
              <div className={src.github ? "hidden" : "grid gap-4 sm:grid-cols-2"}>
                <Field label="Branch" htmlFor="s-branch-url">
                  <input id="s-branch-url" className="input font-mono" value={branch} onChange={(e) => setBranch(e.target.value)} required={!src.github} />
                </Field>
                <Field label="Access token" htmlFor="s-token" hint={src.hasToken ? 'A token is saved. Type a new one to replace it, or "-" to remove it.' : "Only for private repositories."}>
                  <input id="s-token" type="password" className="input font-mono" value={token} onChange={(e) => setToken(e.target.value)} autoComplete="off" placeholder={src.hasToken ? "••••••••" : ""} />
                </Field>
              </div>
            </>
          )}
          {src.type === "image" && (
            <Field label="Image" htmlFor="s-image">
              <input id="s-image" className="input font-mono" value={image} onChange={(e) => setImage(e.target.value)} required />
            </Field>
          )}
          {src.type === "upload" && (
            <Field label="Upload a new version" htmlFor="s-file" hint={src.uploadName ? `Current: ${src.uploadName}, uploaded ${timeAgo(src.uploadedAt)}` : "Nothing uploaded yet."}>
              <div className="flex gap-2">
                <input id="s-file" type="file" accept=".zip,application/zip" className="input file:mr-3 file:rounded file:border-0 file:bg-zinc-800 file:px-2 file:py-1 file:text-zinc-200" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
                <Button onClick={upload} disabled={!file} loading={busy === "upload"}>
                  Upload and deploy
                </Button>
              </div>
            </Field>
          )}
          {src.type !== "image" && <BuildSettings value={build} onChange={setBuild} showDockerfile={src.type === "git"} />}
        </div>
      </Section>

      <Section title="Database" description="Linked databases add their connection settings to the app's variables. Saving restarts the app.">
        <DatabasePicker value={databaseIds} onChange={setDatabaseIds} />
      </Section>

      <Section title="Environment variables" description="Saving restarts the app with the new values (no rebuild). Build variables apply on the next deploy.">
        <EnvEditor rows={env} onChange={setEnv} linked={app.linkedEnv} />
      </Section>

      <Section title="Config files" description="Written into the container each time it starts. Saving restarts the app.">
        <FilesEditor files={files} onChange={setFiles} />
      </Section>

      <Section title="Saved folders" description="Their files are kept across deploys and restarts. Saving restarts the app.">
        <VolumesEditor volumes={volumes} onChange={setVolumes} />
      </Section>

      {error && <Alert>{error}</Alert>}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Button variant="danger" onClick={remove} loading={busy === "delete"}>
          Delete app
        </Button>
        <Button type="submit" variant="primary" loading={busy === "save"}>
          Save changes
        </Button>
      </div>
    </form>
  );
}

/** The app's addresses: the main one, extra ones (same app or a redirect), and whether DNS is ready. */
function Addresses({ app, onChange }: { app: Detail; onChange: () => void }) {
  const zones = useZones();
  const [dns, setDns] = useState<DnsCheck[] | null>(null);
  const [host, setHost] = useState("");
  const [redirect, setRedirect] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const check = useCallback(() => {
    api<{ checks: DnsCheck[] }>(`/apps/${app.id}/dns`).then((r) => setDns(r.checks), () => setDns([]));
  }, [app.id]);
  const hostsKey = [app.hostname, ...app.domains.map((d) => d.hostname)].join(",");
  useEffect(() => {
    check();
  }, [check, hostsKey]);

  async function run(name: string, fn: () => Promise<unknown>) {
    setBusy(name);
    setError(null);
    try {
      await fn();
      onChange();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
    }
  }

  if (!app.hostname)
    return <Alert tone="info">This app has no public address. Set a main address in Settings first; then you can add more here.</Alert>;

  const status = (h: string) => dns?.find((c) => c.hostname === h);
  const external = dns?.filter((c) => !c.managed && !c.ok) ?? [];

  const row = (hostname: string, label: string, extra?: React.ReactNode) => {
    const st = status(hostname);
    return (
      <li key={hostname} className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-zinc-800 bg-zinc-900/60 px-3 py-2.5 text-sm">
        <span className="min-w-0">
          <a href={`https://${hostname}`} target="_blank" rel="noreferrer" className="font-medium">
            {hostname}
          </a>
          <span className="ml-2 text-xs text-zinc-500">{label}</span>
        </span>
        <span className="flex items-center gap-3">
          <span className={cx("text-xs", !st ? "text-zinc-500" : st.ok ? "text-emerald-300" : "text-amber-300")}>
            {!st ? "Checking DNS…" : st.ok ? "DNS ready" : st.managed ? "DNS updating" : "Waiting for your DNS record"}
          </span>
          {extra}
        </span>
      </li>
    );
  };

  return (
    <div className="space-y-4">
      <Section title="Addresses" description="Every address gets HTTPS by itself once its DNS leads here." actions={<Button size="sm" variant="ghost" onClick={check}>Check DNS again</Button>}>
        <ul className="space-y-2">
          {row(app.hostname, "main address")}
          {app.domains.map((d) =>
            row(
              d.hostname,
              d.redirect ? `redirects to ${app.hostname}` : "shows the same app",
              <>
                <Button size="sm" variant="ghost" loading={busy === `r${d.id}`} onClick={() => run(`r${d.id}`, () => api(`/domains/${d.id}`, { method: "PATCH", body: { redirect: !d.redirect } }))}>
                  {d.redirect ? "Show the app instead" : "Redirect instead"}
                </Button>
                <Button size="sm" variant="ghost" aria-label={`Remove ${d.hostname}`} loading={busy === `d${d.id}`} onClick={() => window.confirm(`Remove ${d.hostname}?`) && run(`d${d.id}`, () => api(`/domains/${d.id}`, { method: "DELETE" }))}>
                  ✕
                </Button>
              </>,
            ),
          )}
        </ul>
      </Section>

      {external.length > 0 && (
        <Section title="Add these DNS records" description="These domains' DNS isn't on your Cloudflare account, so add the records where you manage the domain (your registrar's DNS page). It can take a few minutes to an hour to work.">
          <div className="table-wrap overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="text-xs text-zinc-500">
                <tr>
                  <th className="py-1.5 pr-4 font-medium">Type</th>
                  <th className="py-1.5 pr-4 font-medium">Name</th>
                  <th className="py-1.5 pr-4 font-medium">Value</th>
                  <th className="py-1.5 font-medium">Now</th>
                </tr>
              </thead>
              <tbody className="font-mono text-xs">
                {external.map((c) => (
                  <tr key={c.hostname} className="border-t border-zinc-800">
                    <td className="py-2 pr-4">{c.expected?.type}</td>
                    <td className="py-2 pr-4">{c.hostname}</td>
                    <td className="py-2 pr-4">{c.expected?.value}</td>
                    <td className="py-2 text-zinc-500">{c.found.length ? c.found.join(", ") : "no record"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="hint mt-2">Remove any other A or AAAA records for those names, or some visitors will end up elsewhere.</p>
        </Section>
      )}

      <Section title="Add an address">
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            run("add", async () => {
              await api(`/apps/${app.id}/domains`, { body: { hostname: host, redirect } });
              setHost("");
              setRedirect(false);
            });
          }}
        >
          <div className="flex flex-wrap gap-2">
            <input aria-label="Address" className="input flex-1 font-mono" placeholder={`www.${zones?.main ?? "example.com"}`} value={host} onChange={(e) => setHost(e.target.value)} required />
            <Button type="submit" variant="primary" loading={busy === "add"}>
              Add
            </Button>
          </div>
          <label className="flex items-center gap-2 text-sm text-zinc-300">
            <input type="checkbox" className="size-4 accent-indigo-500" checked={redirect} onChange={(e) => setRedirect(e.target.checked)} />
            Send visitors to {app.hostname} (a redirect, for example www → the bare domain)
          </label>
          <p className="hint">
            <AddressHint zones={zones} />
          </p>
        </form>
      </Section>
      {error && <Alert>{error}</Alert>}
    </div>
  );
}
