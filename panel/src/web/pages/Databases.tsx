import { useCallback, useEffect, useState, type FormEvent } from "react";
import { api, errorText, fileSize, timeAgo, type Database, type DatabaseDetail, type Engine, type EngineInfo } from "../api";
import { MEMORY_OPTIONS } from "../forms";
import { Link, navigate } from "../router";
import { Alert, Button, Card, Field, LogBox, PageHeader, Section, StatusBadge, cx } from "../ui";

const ENGINE_TEXT: Record<Engine, string> = {
  mysql: "The usual choice for Spring Boot, PHP and WordPress apps.",
  postgres: "Rich SQL database, great with Spring Boot, Django and Node.",
  redis: "In-memory store for caches, sessions and queues.",
};

export function DatabasesList() {
  const [data, setData] = useState<{ engines: Record<Engine, EngineInfo>; databases: Database[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  const load = useCallback(() => {
    api<{ engines: Record<Engine, EngineInfo>; databases: Database[] }>("/databases").then(
      (d) => (setData(d), setError(null)),
      (e) => setError(errorText(e)),
    );
  }, []);
  useEffect(() => {
    load();
    const t = setInterval(load, 5000);
    return () => clearInterval(t);
  }, [load]);

  if (!data) return error ? <Alert>{error}</Alert> : <p className="text-sm text-zinc-500">Loading…</p>;

  return (
    <>
      <PageHeader
        title="Databases"
        subtitle="MySQL, PostgreSQL and Redis on this server, with their data kept on disk and backed up every day."
        actions={!creating && <Button variant="primary" onClick={() => setCreating(true)}>New database</Button>}
      />
      {creating && <NewDatabase engines={data.engines} onCancel={() => setCreating(false)} />}
      {data.databases.length === 0 && !creating ? (
        <Card className="p-8 text-center">
          <p className="text-zinc-200">No databases yet.</p>
          <p className="mt-1 text-sm text-zinc-400">Create one, then link it to an app: its connection settings are added to the app's variables.</p>
          <Button className="mt-4" variant="primary" onClick={() => setCreating(true)}>
            New database
          </Button>
        </Card>
      ) : (
        <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {data.databases.map((d) => (
            <Link key={d.id} href={`/databases/${d.id}`} className="block rounded-xl border border-zinc-800 bg-zinc-900/60 p-4 text-zinc-200 transition hover:border-zinc-700 hover:text-zinc-100">
              <span className="flex items-center justify-between gap-2">
                <span className="font-medium text-zinc-50">{d.name}</span>
                <StatusBadge status={d.status === "starting" ? "starting" : d.status} />
              </span>
              <span className="mt-1 block text-xs text-zinc-500">
                {d.engineLabel} {d.version} · {d.memoryMb} MB
              </span>
              <span className="mt-2 block text-xs text-zinc-400">{d.apps.length ? `Used by ${d.apps.map((a) => a.name).join(", ")}` : "Not linked to an app yet"}</span>
            </Link>
          ))}
        </div>
      )}
    </>
  );
}

function NewDatabase({ engines, onCancel }: { engines: Record<Engine, EngineInfo>; onCancel: () => void }) {
  const [engine, setEngine] = useState<Engine>("mysql");
  const [name, setName] = useState("");
  const [version, setVersion] = useState(engines.mysql.versions[0]);
  const [dbName, setDbName] = useState("");
  const [username, setUsername] = useState("");
  const [memory, setMemory] = useState(engines.mysql.defaultMemoryMb);
  const [localPort, setLocalPort] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const pick = (e: Engine) => {
    setEngine(e);
    setVersion(engines[e].versions[0]);
    setMemory(engines[e].defaultMemoryMb);
  };

  async function submit(ev: FormEvent) {
    ev.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ id: number }>("/databases", {
        body: {
          name,
          engine,
          version,
          dbName: dbName || undefined,
          username: username || undefined,
          memoryMb: memory,
          localPort: localPort ? Number(localPort) : null,
        },
      });
      navigate(`/databases/${r.id}`);
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="mb-6 space-y-4">
      <Section title="New database">
        <div className="mb-5 grid gap-2 sm:grid-cols-3" role="radiogroup" aria-label="Database type">
          {(Object.keys(engines) as Engine[]).map((e) => (
            <button
              key={e}
              type="button"
              role="radio"
              aria-checked={engine === e}
              onClick={() => pick(e)}
              className={cx("rounded-lg border p-3 text-left text-sm transition", engine === e ? "border-indigo-500 bg-indigo-500/10" : "border-zinc-700 hover:border-zinc-600")}
            >
              <span className="block font-medium text-zinc-100">{engines[e].label}</span>
              <span className="mt-1 block text-xs text-zinc-400">{ENGINE_TEXT[e]}</span>
            </button>
          ))}
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Name" htmlFor="db-name" hint="For you; it also becomes the database's address on the server.">
            <input id="db-name" className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="shop-db" required maxLength={60} />
          </Field>
          <Field label="Version" htmlFor="db-version">
            <select id="db-version" className="input" value={version} onChange={(e) => setVersion(e.target.value)}>
              {engines[engine].versions.map((v, i) => (
                <option key={v} value={v}>
                  {engines[engine].label} {v}
                  {i === 0 ? " (recommended)" : ""}
                </option>
              ))}
            </select>
          </Field>
          {engine !== "redis" && (
            <>
              <Field label="Database name" htmlFor="db-db" hint="Leave empty to use the name above.">
                <input id="db-db" className="input font-mono" value={dbName} onChange={(e) => setDbName(e.target.value)} placeholder="shop" />
              </Field>
              <Field label="User name" htmlFor="db-user" hint="Leave empty to use the name above. The password is generated.">
                <input id="db-user" className="input font-mono" value={username} onChange={(e) => setUsername(e.target.value)} placeholder="shop" />
              </Field>
            </>
          )}
          <Field label="Memory limit" htmlFor="db-mem" hint={engine === "mysql" ? "MySQL needs at least 512 MB." : undefined}>
            <select id="db-mem" className="input" value={memory} onChange={(e) => setMemory(Number(e.target.value))}>
              {[...new Set([...MEMORY_OPTIONS, memory])].sort((a, b) => a - b).map((m) => (
                <option key={m} value={m}>
                  {m >= 1024 ? `${m / 1024} GB` : `${m} MB`}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Port for your computer (optional)" htmlFor="db-port" hint="Opens it on this server's localhost only, so you can connect through SSH with a database tool. Never public.">
            <input id="db-port" type="number" min={1024} max={65535} className="input" value={localPort} onChange={(e) => setLocalPort(e.target.value)} placeholder={engine === "mysql" ? "3307" : engine === "postgres" ? "5433" : "6380"} />
          </Field>
        </div>
      </Section>
      {error && <Alert>{error}</Alert>}
      <div className="flex justify-end gap-2">
        <Button variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" variant="primary" loading={busy}>
          Create database
        </Button>
      </div>
    </form>
  );
}

function Secret({ label, value, mono = true }: { label: string; value: string; mono?: boolean }) {
  const [show, setShow] = useState(false);
  const [copied, setCopied] = useState(false);
  return (
    <div>
      <div className="label">{label}</div>
      <div className="flex gap-2">
        <input readOnly className={cx("input text-xs", mono && "font-mono")} type={show ? "text" : "password"} value={value} />
        <Button size="sm" variant="ghost" onClick={() => setShow(!show)}>
          {show ? "Hide" : "Show"}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          onClick={() =>
            void navigator.clipboard.writeText(value).then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            })
          }
        >
          {copied ? "Copied" : "Copy"}
        </Button>
      </div>
    </div>
  );
}

function Plain({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <div className="label">{label}</div>
      <div className="input font-mono text-xs text-zinc-300">{value}</div>
    </div>
  );
}

export function DatabasePage({ id }: { id: number }) {
  const [d, setD] = useState<DatabaseDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [logs, setLogs] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setD(await api<DatabaseDetail>(`/databases/${id}`));
    } catch (err) {
      setError(errorText(err));
    }
  }, [id]);
  useEffect(() => {
    load();
    const t = setInterval(load, 4000);
    return () => clearInterval(t);
  }, [load]);

  async function run(name: string, fn: () => Promise<string | void>) {
    setBusy(name);
    setError(null);
    setNotice(null);
    try {
      const msg = await fn();
      if (msg) setNotice(msg);
      await load();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
    }
  }

  if (!d) return error ? <Alert>{error}</Alert> : <p className="text-sm text-zinc-500">Loading…</p>;
  const c = d.connection;
  const sql = d.engine !== "redis";

  return (
    <div className="space-y-4">
      <PageHeader
        title={d.name}
        subtitle={
          <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <StatusBadge status={d.status === "starting" ? "starting" : d.status} />
            <span>
              {d.engineLabel} {d.version} · {d.memoryMb} MB
            </span>
            <Link href="/databases">All databases</Link>
          </span>
        }
        actions={
          <>
            {d.status === "stopped" || d.status === "failed" ? (
              <Button onClick={() => run("start", () => api(`/databases/${id}/start`, { body: {} }).then(() => {}))} loading={busy === "start"}>
                Start
              </Button>
            ) : (
              <>
                <Button onClick={() => run("restart", () => api(`/databases/${id}/restart`, { body: {} }).then(() => {}))} loading={busy === "restart"}>
                  Restart
                </Button>
                <Button
                  onClick={() =>
                    window.confirm(`Stop ${d.name}? Apps that use it will get errors until it runs again.`) && run("stop", () => api(`/databases/${id}/stop`, { body: {} }).then(() => {}))
                  }
                  loading={busy === "stop"}
                >
                  Stop
                </Button>
              </>
            )}
            <Button variant="ghost" onClick={() => api<{ text: string }>(`/databases/${id}/logs`).then((r) => setLogs(r.text), (e) => setError(errorText(e)))}>
              Logs
            </Button>
          </>
        }
      />
      {d.status === "starting" && <Alert tone="info">Starting. The first start of MySQL takes up to a minute while it prepares its files.</Alert>}
      {d.error && d.status === "failed" && <Alert>{d.error}</Alert>}
      {error && <Alert>{error}</Alert>}
      {notice && <Alert tone="ok">{notice}</Alert>}
      {logs !== null && (
        <Section title="Last 200 log lines" actions={<Button size="sm" variant="ghost" onClick={() => setLogs(null)}>Close</Button>}>
          <LogBox text={logs} className="h-80" empty="No output." />
        </Section>
      )}

      <Section title="Use it in an app" description="The simplest way: open the app's Settings → Database and tick this database. The variables below are added to the app for you.">
        <p className="mb-3 text-sm text-zinc-300">
          {d.apps.length ? (
            <>
              Used by{" "}
              {d.apps.map((a, i) => (
                <span key={a.id}>
                  {i > 0 && ", "}
                  <Link href={`/apps/${a.id}`}>{a.name}</Link>
                </span>
              ))}
              .
            </>
          ) : (
            "Not linked to any app yet."
          )}
        </p>
        <details className="rounded-lg border border-zinc-800 bg-zinc-950/40 px-3 py-2 text-xs">
          <summary className="cursor-pointer text-zinc-300">Variables a linked app gets</summary>
          <pre className="mt-2 overflow-x-auto font-mono text-zinc-400">{Object.keys(c.env).map((k) => `${k}=${/PASSWORD/.test(k) || k === "DATABASE_URL" || k === "REDIS_URL" ? "••••" : c.env[k]}`).join("\n")}</pre>
        </details>
      </Section>

      <Section title="Connection details" description="Apps on this server reach it by this host name. It isn't reachable from the internet.">
        <div className="grid gap-4 sm:grid-cols-2">
          <Plain label="Host" value={c.host} />
          <Plain label="Port" value={String(c.port)} />
          {sql && <Plain label="Database" value={c.database} />}
          {sql && <Plain label="User" value={c.username} />}
          <Secret label="Password" value={c.password} />
          {c.jdbcUrl && <Plain label="JDBC URL (Spring Boot)" value={c.jdbcUrl} />}
          <div className="sm:col-span-2">
            <Secret label="Connection URL" value={c.url} />
          </div>
        </div>
      </Section>

      <AccessSection d={d} onSaved={(msg) => (setNotice(msg), load())} />

      {d.backupsSupported ? (
        <BackupsSection d={d} busy={busy} run={run} />
      ) : (
        <Section title="Backups">
          <p className="text-sm text-zinc-400">Redis writes its data to disk continuously (append-only file), in the database's volume. Use Redis for caches and sessions; keep lasting data in MySQL or PostgreSQL.</p>
        </Section>
      )}

      <Section title="Delete database">
        <p className="mb-3 text-sm text-zinc-400">Unlink it from every app first. Deleting removes the container, the data and the backups on this server.</p>
        <Button
          variant="danger"
          loading={busy === "delete"}
          onClick={() => {
            const typed = window.prompt(`This deletes ${d.name} and all its data. Type the name to confirm:`);
            if (typed !== d.name) return;
            run("delete", async () => {
              await api(`/databases/${id}`, { method: "DELETE" });
              navigate("/databases");
            });
          }}
        >
          Delete database
        </Button>
      </Section>
    </div>
  );
}

function AccessSection({ d, onSaved }: { d: DatabaseDetail; onSaved: (msg: string) => void }) {
  const [memory, setMemory] = useState(d.memoryMb);
  const [localPort, setLocalPort] = useState(d.localPort ? String(d.localPort) : "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <Section title="Settings and access from your computer">
      <form
        className="space-y-4"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError(null);
          try {
            const r = await api<{ restarted: boolean }>(`/databases/${d.id}`, { method: "PATCH", body: { memoryMb: memory, localPort: localPort ? Number(localPort) : null } });
            onSaved(r.restarted ? "Saved. The database is restarting with the new settings; its data is kept." : "Saved.");
          } catch (err) {
            setError(errorText(err));
          } finally {
            setBusy(false);
          }
        }}
      >
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Memory limit" htmlFor="a-mem">
            <select id="a-mem" className="input" value={memory} onChange={(e) => setMemory(Number(e.target.value))}>
              {[...new Set([...MEMORY_OPTIONS, d.memoryMb])].sort((a, b) => a - b).map((m) => (
                <option key={m} value={m}>
                  {m >= 1024 ? `${m / 1024} GB` : `${m} MB`}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Port on the server's localhost" htmlFor="a-port" hint="Empty: not reachable from outside the server at all.">
            <input id="a-port" type="number" min={1024} max={65535} className="input" value={localPort} onChange={(e) => setLocalPort(e.target.value)} />
          </Field>
        </div>
        {d.localPort && (
          <div className="rounded-lg border border-zinc-800 bg-zinc-950/40 p-3 text-sm text-zinc-300">
            <p>To open it in DBeaver, TablePlus, MySQL Workbench or pgAdmin, first run this on your computer:</p>
            <pre className="mt-2 overflow-x-auto font-mono text-xs text-zinc-200">ssh -N -L {d.localPort}:127.0.0.1:{d.localPort} you@your-server</pre>
            <p className="mt-2 text-xs text-zinc-400">
              Then connect the tool to host 127.0.0.1, port {d.localPort}, with the user and password above. Use your server's SSH user and address.
            </p>
          </div>
        )}
        {error && <Alert>{error}</Alert>}
        <div className="flex justify-end">
          <Button type="submit" variant="primary" loading={busy}>
            Save
          </Button>
        </div>
      </form>
    </Section>
  );
}

function BackupsSection({ d, busy, run }: { d: DatabaseDetail; busy: string | null; run: (name: string, fn: () => Promise<string | void>) => void }) {
  const [file, setFile] = useState<File | null>(null);
  return (
    <Section
      title="Backups"
      description="A backup is made every day by itself; the newest 10 are kept in the server's data folder. Download them to keep copies elsewhere."
      actions={
        <Button size="sm" variant="primary" loading={busy === "backup"} disabled={d.status !== "running"} onClick={() => run("backup", () => api(`/databases/${d.id}/backups`, { body: {} }).then(() => "Backup made."))}>
          Back up now
        </Button>
      }
    >
      {d.backups.length === 0 ? (
        <p className="text-sm text-zinc-400">No backups yet.</p>
      ) : (
        <ul className="space-y-1.5">
          {d.backups.map((b) => (
            <li key={b.file} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-zinc-800 px-3 py-2 text-sm">
              <span className="min-w-0 font-mono text-xs text-zinc-300">
                {b.file} <span className="text-zinc-500">· {fileSize(b.size)} · {timeAgo(b.createdAt)}</span>
              </span>
              <span className="flex gap-1">
                <a className="rounded-lg px-2.5 py-1.5 text-xs text-zinc-300 hover:bg-zinc-800" href={`/api/databases/${d.id}/backups/${encodeURIComponent(b.file)}`} download>
                  Download
                </a>
                <Button
                  size="sm"
                  variant="ghost"
                  loading={busy === `restore:${b.file}`}
                  onClick={() =>
                    window.confirm(`Restore ${b.file}? Tables in it replace the current ones. A backup of the current data is made first.`) &&
                    run(`restore:${b.file}`, () => api<{ messages: string[] }>(`/databases/${d.id}/restore`, { body: { file: b.file } }).then((r) => ["Restored.", ...r.messages].join(" ")))
                  }
                >
                  Restore
                </Button>
                <Button size="sm" variant="ghost" aria-label={`Delete ${b.file}`} onClick={() => window.confirm(`Delete ${b.file}?`) && run(`del:${b.file}`, () => api(`/databases/${d.id}/backups/${encodeURIComponent(b.file)}`, { method: "DELETE" }).then(() => {}))}>
                  ✕
                </Button>
              </span>
            </li>
          ))}
        </ul>
      )}
      <div className="mt-4 border-t border-zinc-800 pt-4">
        <Field label="Import a .sql or .sql.gz file" htmlFor="restore-file" hint="For moving an existing database here: a dump from mysqldump or pg_dump (plain SQL). A backup of the current data is made first.">
          <div className="flex flex-wrap gap-2">
            <input id="restore-file" type="file" accept=".sql,.gz,application/sql,application/gzip" className="input flex-1 file:mr-3 file:rounded file:border-0 file:bg-zinc-800 file:px-2 file:py-1 file:text-zinc-200" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
            <Button
              disabled={!file || d.status !== "running"}
              loading={busy === "import"}
              onClick={() => {
                if (!file || !window.confirm(`Import ${file.name} into ${d.name}?`)) return;
                const form = new FormData();
                form.append("file", file);
                run("import", () => api<{ messages: string[] }>(`/databases/${d.id}/restore`, { form }).then((r) => ["Imported.", ...r.messages].join(" ")));
              }}
            >
              Import
            </Button>
          </div>
        </Field>
      </div>
    </Section>
  );
}
