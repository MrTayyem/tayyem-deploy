import { useState } from "react";
import type { BuildKind } from "./api";
import { Button, Field } from "./ui";

export interface BuildFields {
  rootDir: string;
  kind: BuildKind;
  buildCommand: string;
  outputDir: string;
  dockerfile: string;
}

export const emptyBuild: BuildFields = { rootDir: "", kind: "auto", buildCommand: "", outputDir: "", dockerfile: "" };

const KINDS: [BuildKind, string][] = [
  ["auto", "Detect automatically"],
  ["dockerfile", "Use the project's Dockerfile"],
  ["node", "Node.js app (npm start)"],
  ["static", "Website (static files)"],
];

/** The optional "how to build" settings shared by GitHub and upload apps. */
export function BuildSettings({ value, onChange, showDockerfile }: { value: BuildFields; onChange: (v: BuildFields) => void; showDockerfile: boolean }) {
  const set = (patch: Partial<BuildFields>) => onChange({ ...value, ...patch });
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      <Field label="How to build" htmlFor="kind">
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
      {(value.kind === "auto" || value.kind === "node" || value.kind === "static") && (
        <Field label="Build command" htmlFor="buildCommand" hint="Leave empty for npm run build.">
          <input id="buildCommand" className="input font-mono" placeholder="npm run build" value={value.buildCommand} onChange={(e) => set({ buildCommand: e.target.value })} />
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

export type EnvRow = { key: string; value: string };

export const toRows = (env: Record<string, string>): EnvRow[] => Object.entries(env).map(([key, value]) => ({ key, value }));

export function fromRows(rows: EnvRow[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const r of rows) if (r.key.trim()) out[r.key.trim()] = r.value;
  return out;
}

/** Environment variables, with values hidden until you choose to show them. Pasting a .env file works too. */
export function EnvEditor({ rows, onChange }: { rows: EnvRow[]; onChange: (rows: EnvRow[]) => void }) {
  const [show, setShow] = useState(false);
  const [bulk, setBulk] = useState<string | null>(null);

  const update = (i: number, patch: Partial<EnvRow>) => onChange(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));

  if (bulk !== null) {
    return (
      <div className="space-y-2">
        <textarea className="input min-h-40 font-mono text-xs" value={bulk} onChange={(e) => setBulk(e.target.value)} placeholder={"DATABASE_URL=...\nAPI_KEY=..."} />
        <div className="flex gap-2">
          <Button
            size="sm"
            variant="primary"
            onClick={() => {
              const parsed: EnvRow[] = [];
              for (const line of bulk.split(/\r?\n/)) {
                const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
                if (!m) continue;
                let v = m[2];
                if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
                parsed.push({ key: m[1], value: v });
              }
              const merged = [...rows.filter((r) => !parsed.some((p) => p.key === r.key)), ...parsed];
              onChange(merged);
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

  return (
    <div className="space-y-2">
      {rows.map((r, i) => (
        <div key={i} className="flex gap-2">
          <input aria-label="Name" className="input w-2/5 font-mono text-xs" placeholder="NAME" value={r.key} onChange={(e) => update(i, { key: e.target.value })} />
          <input
            aria-label="Value"
            className="input flex-1 font-mono text-xs"
            type={show ? "text" : "password"}
            placeholder="value"
            value={r.value}
            onChange={(e) => update(i, { value: e.target.value })}
            autoComplete="off"
          />
          <Button size="sm" variant="ghost" aria-label={`Remove ${r.key || "variable"}`} onClick={() => onChange(rows.filter((_, j) => j !== i))}>
            ✕
          </Button>
        </div>
      ))}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" onClick={() => onChange([...rows, { key: "", value: "" }])}>
          + Add variable
        </Button>
        <Button size="sm" variant="ghost" onClick={() => setBulk("")}>
          Paste a .env file
        </Button>
        {rows.length > 0 && (
          <Button size="sm" variant="ghost" onClick={() => setShow(!show)}>
            {show ? "Hide values" : "Show values"}
          </Button>
        )}
      </div>
    </div>
  );
}

export const MEMORY_OPTIONS = [128, 256, 512, 1024, 2048, 4096];
