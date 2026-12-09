import { useEffect, useRef, useState } from "react";
import { api, type AppFile, type BuildKind, type Database, type Zones } from "./api";
import { Link } from "./router";
import { Button, Field, cx } from "./ui";

export interface BuildFields {
  rootDir: string;
  kind: BuildKind;
  buildCommand: string;
  outputDir: string;
  dockerfile: string;
  javaVersion: string;
}

export const emptyBuild: BuildFields = { rootDir: "", kind: "auto", buildCommand: "", outputDir: "", dockerfile: "", javaVersion: "" };

const KINDS: [BuildKind, string][] = [
  ["auto", "Detect automatically"],
  ["dockerfile", "Use the project's Dockerfile"],
  ["java", "Java: Spring Boot and others (Maven or Gradle)"],
  ["node", "Node.js app (npm start)"],
  ["static", "Website (static files)"],
];

const JAVA_VERSIONS = ["8", "11", "17", "21", "25"];

/** The optional "how to build" settings shared by GitHub and upload apps. */
export function BuildSettings({ value, onChange, showDockerfile }: { value: BuildFields; onChange: (v: BuildFields) => void; showDockerfile: boolean }) {
  const set = (patch: Partial<BuildFields>) => onChange({ ...value, ...patch });
  const java = value.kind === "java";
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      <Field label="How to build" htmlFor="kind" hint={value.kind === "auto" ? "A Dockerfile wins; then pom.xml or build.gradle (Java), package.json (Node), index.html (website)." : undefined}>
        <select id="kind" className="input" value={value.kind} onChange={(e) => set({ kind: e.target.value as BuildKind })}>
          {KINDS.map(([k, label]) => (
            <option key={k} value={k}>
              {label}
            </option>
          ))}
        </select>
      </Field>
      <Field label="Project folder" htmlFor="rootDir" hint="Only if the app is in a subfolder of the repository.">
        <input id="rootDir" className="input font-mono" placeholder="(the top folder)" value={value.rootDir} onChange={(e) => set({ rootDir: e.target.value })} />
      </Field>
      {(value.kind === "auto" || java) && (
        <Field label="Java version" htmlFor="javaVersion" hint="Java projects only. Detected from pom.xml or build.gradle when left on automatic.">
          <select id="javaVersion" className="input" value={value.javaVersion} onChange={(e) => set({ javaVersion: e.target.value })}>
            <option value="">Automatic</option>
            {JAVA_VERSIONS.map((v) => (
              <option key={v} value={v}>
                Java {v}
              </option>
            ))}
          </select>
        </Field>
      )}
      {(value.kind === "auto" || value.kind === "node" || value.kind === "static" || java) && (
        <Field label="Build command" htmlFor="buildCommand" hint={java ? "Leave empty for mvn package or gradle build (tests skipped)." : "Leave empty for npm run build."}>
          <input id="buildCommand" className="input font-mono" placeholder={java ? "./mvnw -B -DskipTests package" : "npm run build"} value={value.buildCommand} onChange={(e) => set({ buildCommand: e.target.value })} />
        </Field>
      )}
      {(value.kind === "auto" || value.kind === "static") && (
        <Field label="Output folder" htmlFor="outputDir" hint="For websites: the folder the build creates, like dist.">
          <input id="outputDir" className="input font-mono" placeholder="dist" value={value.outputDir} onChange={(e) => set({ outputDir: e.target.value })} />
        </Field>
      )}
      {showDockerfile && (value.kind === "auto" || value.kind === "dockerfile") && (
        <Field label="Dockerfile path" htmlFor="dockerfile">
          <input id="dockerfile" className="input font-mono" placeholder="Dockerfile" value={value.dockerfile} onChange={(e) => set({ dockerfile: e.target.value })} />
        </Field>
      )}
    </div>
  );
}

// ---- Environment variables -------------------------------------------------------------------------

export type EnvRow = { key: string; value: string; build: boolean };

/** Front-end tools read these prefixes while building, so they're passed to the build by default. */
const BUILD_PREFIX = /^(VITE_|NEXT_PUBLIC_|REACT_APP_|PUBLIC_|NUXT_PUBLIC_|EXPO_PUBLIC_)/;

export const toRows = (env: Record<string, string>, buildKeys: string[] = []): EnvRow[] =>
  Object.entries(env).map(([key, value]) => ({ key, value, build: buildKeys.includes(key) }));

export function fromRows(rows: EnvRow[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const r of rows) if (r.key.trim()) out[r.key.trim()] = r.value;
  return out;
}

export const buildKeysFromRows = (rows: EnvRow[]) => [...new Set(rows.filter((r) => r.build && r.key.trim()).map((r) => r.key.trim()))];

/** Reads a .env file's text: KEY=value lines, with optional "export" and quotes; comments skipped. */
export function parseDotenv(text: string): { key: string; value: string }[] {
  const out: { key: string; value: string }[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"') && v.length >= 2) || (v.startsWith("'") && v.endsWith("'") && v.length >= 2)) {
      const quote = v[0];
      v = v.slice(1, -1);
      if (quote === '"') v = v.replace(/\\n/g, "\n").replace(/\\"/g, '"');
    } else {
      v = v.replace(/\s+#.*$/, ""); // trailing comment
    }
    out.push({ key: m[1], value: v });
  }
  return out;
}

function toDotenv(rows: EnvRow[]) {
  return rows
    .filter((r) => r.key.trim())
    .map((r) => `${r.key.trim()}=${/[\s#"'\\]/.test(r.value) || r.value.includes("\n") ? `"${r.value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n")}"` : r.value}`)
    .join("\n");
}

/**
 * Environment variables, with values hidden until you choose to show them. A .env file can be
 * pasted, uploaded or downloaded. "Build" also passes a variable to the build.
 */
export function EnvEditor({ rows, onChange, linked }: { rows: EnvRow[]; onChange: (rows: EnvRow[]) => void; linked?: Record<string, string> }) {
  const [show, setShow] = useState(false);
  const [bulk, setBulk] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  const update = (i: number, patch: Partial<EnvRow>) =>
    onChange(
      rows.map((r, j) => {
        if (j !== i) return r;
        const next = { ...r, ...patch };
        // Typing a front-end name turns "Build" on once; the user can still turn it off.
        if (patch.key !== undefined && BUILD_PREFIX.test(next.key) && !BUILD_PREFIX.test(r.key)) next.build = true;
        return next;
      }),
    );

  const merge = (parsed: { key: string; value: string }[]) => {
    const old = new Map(rows.map((r) => [r.key, r]));
    const added: EnvRow[] = parsed.map((p) => ({ ...p, build: old.get(p.key)?.build ?? BUILD_PREFIX.test(p.key) }));
    onChange([...rows.filter((r) => !parsed.some((p) => p.key === r.key)), ...added]);
  };

  if (bulk !== null) {
    return (
      <div className="space-y-2">
        <textarea className="input min-h-40 font-mono text-xs" value={bulk} onChange={(e) => setBulk(e.target.value)} placeholder={"DATABASE_URL=...\nAPI_KEY=..."} autoFocus />
        <div className="flex gap-2">
          <Button
            size="sm"
            variant="primary"
            onClick={() => {
              merge(parseDotenv(bulk));
              setBulk(null);
            }}
          >
            Add these
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setBulk(null)}>
            Cancel
          </Button>
        </div>
      </div>
    );
  }

  const shadowed = linked ? Object.keys(linked).filter((k) => rows.some((r) => r.key.trim() === k)) : [];

  return (
    <div className="space-y-2">
      {rows.length > 0 && (
        <div className="flex gap-2 px-0.5 text-[11px] uppercase tracking-wide text-zinc-500">
          <span className="w-2/5 shrink-0">Name</span>
          <span className="min-w-0 flex-1">Value</span>
          <span className="w-14 text-center" title="Also available while the app is built">
            Build
          </span>
          <span className="w-8" />
        </div>
      )}
      {rows.map((r, i) => (
        <div key={i} className="flex items-center gap-2">
          {/* .input is width: 100%, so the wrappers set the widths. */}
          <div className="w-2/5 shrink-0">
            <input aria-label="Name" className="input font-mono text-xs" placeholder="NAME" value={r.key} onChange={(e) => update(i, { key: e.target.value })} />
          </div>
          <div className="min-w-0 flex-1">
            <input
              aria-label="Value"
              className="input font-mono text-xs"
              type={show ? "text" : "password"}
              placeholder="value"
              value={r.value}
              onChange={(e) => update(i, { value: e.target.value })}
              autoComplete="off"
            />
          </div>
          <label className="flex w-14 justify-center" title="Also pass this variable to the build">
            <input type="checkbox" className="size-4 accent-indigo-500" checked={r.build} onChange={(e) => update(i, { build: e.target.checked })} aria-label={`Use ${r.key || "this variable"} while building`} />
          </label>
          <Button size="sm" variant="ghost" className="w-8" aria-label={`Remove ${r.key || "variable"}`} onClick={() => onChange(rows.filter((_, j) => j !== i))}>
            ✕
          </Button>
        </div>
      ))}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" onClick={() => onChange([...rows, { key: "", value: "", build: false }])}>
          + Add variable
        </Button>
        <Button size="sm" variant="ghost" onClick={() => setBulk("")}>
          Paste a .env file
        </Button>
        <Button size="sm" variant="ghost" onClick={() => fileInput.current?.click()}>
          Upload a .env file
        </Button>
        <input
          ref={fileInput}
          type="file"
          className="hidden"
          accept=".env,text/plain,*"
          onChange={async (e) => {
            const f = e.target.files?.[0];
            e.target.value = "";
            if (f) merge(parseDotenv(await f.text()));
          }}
        />
        {rows.length > 0 && (
          <>
            <Button size="sm" variant="ghost" onClick={() => setShow(!show)}>
              {show ? "Hide values" : "Show values"}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                const url = URL.createObjectURL(new Blob([`${toDotenv(rows)}\n`], { type: "text/plain" }));
                const a = document.createElement("a");
                a.href = url;
                a.download = ".env";
                a.click();
                URL.revokeObjectURL(url);
              }}
            >
              Download .env
            </Button>
          </>
        )}
      </div>
      <p className="hint">Values are stored encrypted. "Build" variables are also passed to the build (for example VITE_ or NEXT_PUBLIC_ settings); they end up in the built files, so don't mark secrets.</p>
      {linked && Object.keys(linked).length > 0 && (
        <details className="rounded-lg border border-zinc-800 bg-zinc-950/40 px-3 py-2 text-xs text-zinc-400">
          <summary className="cursor-pointer text-zinc-300">
            {Object.keys(linked).length} more variables come from linked databases
          </summary>
          <div className="mt-2 space-y-0.5 font-mono">
            {Object.keys(linked).map((k) => (
              <div key={k} className={cx(shadowed.includes(k) && "text-amber-300")}>
                {k}
                {shadowed.includes(k) ? " (your own value above is used instead)" : ""}
              </div>
            ))}
          </div>
        </details>
      )}
    </div>
  );
}

// ---- Files and folders ---------------------------------------------------------------------------------

/** Config files written into the container when it starts, like /app/config/application.properties. */
export function FilesEditor({ files, onChange }: { files: AppFile[]; onChange: (f: AppFile[]) => void }) {
  const update = (i: number, patch: Partial<AppFile>) => onChange(files.map((f, j) => (j === i ? { ...f, ...patch } : f)));
  return (
    <div className="space-y-3">
      {files.map((f, i) => (
        <div key={i} className="space-y-2 rounded-lg border border-zinc-800 p-3">
          <div className="flex gap-2">
            <input aria-label="Path in the container" className="input min-w-0 font-mono text-xs" placeholder="/app/config/application.properties" value={f.path} onChange={(e) => update(i, { path: e.target.value })} />
            <label className="inline-flex cursor-pointer items-center rounded-lg border border-zinc-700 px-2.5 text-xs text-zinc-300 hover:bg-zinc-800">
              Load file
              <input
                type="file"
                className="hidden"
                onChange={async (e) => {
                  const file = e.target.files?.[0];
                  e.target.value = "";
                  if (file) update(i, { content: await file.text(), path: f.path || `/app/${file.name}` });
                }}
              />
            </label>
            <Button size="sm" variant="ghost" aria-label="Remove file" onClick={() => onChange(files.filter((_, j) => j !== i))}>
              ✕
            </Button>
          </div>
          <textarea aria-label="File contents" className="input min-h-28 font-mono text-xs" value={f.content} onChange={(e) => update(i, { content: e.target.value })} placeholder={"spring.jpa.hibernate.ddl-auto=update\nserver.servlet.context-path=/"} />
        </div>
      ))}
      <Button size="sm" onClick={() => onChange([...files, { path: "", content: "" }])}>
        + Add file
      </Button>
      <p className="hint">
        Written into the container every time it starts, stored encrypted. Spring Boot reads <span className="font-mono">/app/config/application.properties</span> (or .yml) by itself and it
        overrides the one inside the jar.
      </p>
    </div>
  );
}

/** Folders whose files survive deploys and restarts (uploads, SQLite files, ...). */
export function VolumesEditor({ volumes, onChange }: { volumes: string[]; onChange: (v: string[]) => void }) {
  return (
    <div className="space-y-2">
      {volumes.map((v, i) => (
        <div key={i} className="flex gap-2">
          <input aria-label="Folder in the container" className="input min-w-0 font-mono text-xs" placeholder="/app/uploads" value={v} onChange={(e) => onChange(volumes.map((x, j) => (j === i ? e.target.value : x)))} />
          <Button size="sm" variant="ghost" aria-label="Remove folder" onClick={() => onChange(volumes.filter((_, j) => j !== i))}>
            ✕
          </Button>
        </div>
      ))}
      <Button size="sm" onClick={() => onChange([...volumes, ""])}>
        + Add folder
      </Button>
      <p className="hint">Everything else in the container is replaced on each deploy. Files in these folders are kept, on this server's disk.</p>
    </div>
  );
}

// ---- Databases -------------------------------------------------------------------------------------------

/** Pick the databases an app uses: their connection settings are added to its variables. */
export function DatabasePicker({ value, onChange }: { value: number[]; onChange: (ids: number[]) => void }) {
  const [list, setList] = useState<Database[] | null>(null);
  useEffect(() => {
    api<{ databases: Database[] }>("/databases").then((r) => setList(r.databases), () => setList([]));
  }, []);
  if (!list) return <p className="text-sm text-zinc-500">Loading…</p>;
  if (list.length === 0)
    return (
      <p className="text-sm text-zinc-400">
        No databases yet. <Link href="/databases">Create one</Link> (MySQL, PostgreSQL or Redis), then link it here.
      </p>
    );
  return (
    <div className="space-y-2">
      {list.map((d) => {
        const on = value.includes(d.id);
        return (
          <label key={d.id} className={cx("flex cursor-pointer items-center gap-3 rounded-lg border px-3 py-2.5 text-sm", on ? "border-indigo-500/60 bg-indigo-500/10" : "border-zinc-800 hover:border-zinc-700")}>
            <input type="checkbox" className="size-4 accent-indigo-500" checked={on} onChange={(e) => onChange(e.target.checked ? [...value, d.id] : value.filter((x) => x !== d.id))} />
            <span className="font-medium text-zinc-100">{d.name}</span>
            <span className="text-xs text-zinc-500">
              {d.engineLabel} {d.version}
            </span>
          </label>
        );
      })}
      <p className="hint">
        Adds SPRING_DATASOURCE_URL, SPRING_DATASOURCE_USERNAME and SPRING_DATASOURCE_PASSWORD, DATABASE_URL and DB_HOST, DB_PORT, DB_NAME, DB_USERNAME, DB_PASSWORD (Redis: REDIS_URL and
        SPRING_DATA_REDIS_*). One SQL database and one Redis per app.
      </p>
    </div>
  );
}

// ---- Addresses --------------------------------------------------------------------------------------------

let zonesPromise: Promise<Zones> | null = null;
export function useZones() {
  const [zones, setZones] = useState<Zones | null>(null);
  useEffect(() => {
    zonesPromise ??= api<Zones>("/zones");
    zonesPromise.then(setZones, () => (zonesPromise = null));
  }, []);
  return zones;
}

/** A hint listing the domains that work, under an address field. */
export function AddressHint({ zones }: { zones: Zones | null }) {
  if (!zones) return null;
  return (
    <>
      A name like <span className="font-mono">blog</span> becomes blog.{zones.main}. Full addresses work on {zones.zones.length > 1 ? `your Cloudflare domains (${zones.zones.join(", ")})` : zones.main}
      {zones.externalAllowed ? ", and on any other domain: you'll see the DNS record to add." : "."}
    </>
  );
}

export const MEMORY_OPTIONS = [128, 256, 512, 768, 1024, 1536, 2048, 4096];
