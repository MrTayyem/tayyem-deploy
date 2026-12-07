import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { api, duration, errorText, timeAgo, type AppDetail as Detail, type Deployment } from "../api";
import { BuildSettings, EnvEditor, MEMORY_OPTIONS, fromRows, toRows, type BuildFields, type EnvRow } from "../forms";
import { AutoDeployToggle, BranchSelect } from "../github";
import { navigate } from "../router";
import { Alert, Button, Field, LogBox, PageHeader, Section, StatusBadge, cx } from "../ui";

type Tab = "deploys" | "logs" | "settings";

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
  const [env, setEnv] = useState<EnvRow[]>(toRows(app.env));
  const [repo, setRepo] = useState(src.type === "git" ? src.repo : "");
  const [branch, setBranch] = useState(src.type === "git" ? src.branch : "");
  const [token, setToken] = useState("");
  const [autoDeploy, setAutoDeploy] = useState(src.type === "git" ? Boolean(src.autoDeploy) : false);
  const [image, setImage] = useState(src.type === "image" ? src.image : "");
  const [build, setBuild] = useState<BuildFields>(
    src.type === "image" ? { rootDir: "", kind: "auto", buildCommand: "", outputDir: "", dockerfile: "" } : { dockerfile: "", ...src, ...(src.type === "git" ? { dockerfile: src.dockerfile } : {}) },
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
          ? { type: "git", repo, branch, token: token || undefined, github: src.github ?? null, autoDeploy, rootDir: build.rootDir, dockerfile: build.dockerfile, kind: build.kind, buildCommand: build.buildCommand, outputDir: build.outputDir }
          : src.type === "image"
            ? { type: "image", image }
            : { type: "upload", rootDir: build.rootDir, kind: build.kind, buildCommand: build.buildCommand, outputDir: build.outputDir };
      const r = await api<{ restarted: boolean; needsDeploy: boolean }>(`/apps/${app.id}`, {
        method: "PATCH",
        body: { name, hostname: hostname || null, port: port ? Number(port) : null, memoryMb: memory, env: fromRows(env), source },
      });
      setToken("");
      onSaved(r.restarted ? "Saved, and the app was restarted with the new settings." : "Saved. Source and build changes apply on the next deploy.");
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
    if (!window.confirm(`Delete ${app.name}? Its container, images and DNS record are removed. This can't be undone.`)) return;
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
          <Field label="Address" htmlFor="s-host" hint="Changing it moves the DNS record. Empty removes the public address.">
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

      <Section title="Environment variables" description="Saving restarts the app with the new values (no rebuild).">
        <EnvEditor rows={env} onChange={setEnv} />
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
