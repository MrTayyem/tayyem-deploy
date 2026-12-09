import { useEffect, useState, type FormEvent } from "react";
import { api, errorText, type AppFile, type GithubLink, type State } from "../api";
import { AutoDeployToggle, BranchSelect, RepoPicker } from "../github";
import {
  AddressHint,
  BuildSettings,
  DatabasePicker,
  EnvEditor,
  FilesEditor,
  MEMORY_OPTIONS,
  VolumesEditor,
  buildKeysFromRows,
  emptyBuild,
  fromRows,
  useZones,
  type BuildFields,
  type EnvRow,
} from "../forms";
import { navigate } from "../router";
import { Alert, Button, Field, PageHeader, Section, cx } from "../ui";

type Kind = "git" | "image" | "upload";

const SOURCES: { kind: Kind; title: string; text: string }[] = [
  { kind: "git", title: "Git repository", text: "Build from GitHub or any git host. Redeploys on every push." },
  { kind: "image", title: "Docker image", text: "Run a ready image, like nginx or ghcr.io/you/app." },
  { kind: "upload", title: "Upload a zip", text: "A website or project from your computer." },
];

export function NewApp() {
  const [kind, setKind] = useState<Kind>("git");
  const [name, setName] = useState("");
  const [repo, setRepo] = useState("");
  const [branch, setBranch] = useState("main");
  const [token, setToken] = useState("");
  const [gitFrom, setGitFrom] = useState<"github" | "url">("github");
  const [github, setGithub] = useState<GithubLink | null>(null);
  const [autoDeploy, setAutoDeploy] = useState(true);
  const [image, setImage] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [build, setBuild] = useState<BuildFields>(emptyBuild);
  const [hostname, setHostname] = useState("");
  const [port, setPort] = useState("");
  const [memory, setMemory] = useState(512);
  const [env, setEnv] = useState<EnvRow[]>([]);
  const [databaseIds, setDatabaseIds] = useState<number[]>([]);
  const [files, setFiles] = useState<AppFile[]>([]);
  const [volumes, setVolumes] = useState<string[]>([]);
  const [more, setMore] = useState(false);
  const [advanced, setAdvanced] = useState(false);
  const zones = useZones();
  const [domain, setDomain] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api<State>("/state").then((s) => setDomain(s.domain), () => {});
  }, []);

  // Suggest a name and address from the repository.
  useEffect(() => {
    if (kind !== "git") return;
    const m = /\/([^/#?]+?)(?:\.git)?\/?$/.exec(repo.trim());
    if (m) {
      setName((n) => n || m[1]);
      setHostname((h) => h || m[1].toLowerCase().replace(/[^a-z0-9-]+/g, "-"));
    }
  }, [repo, kind]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (kind === "upload" && !file) return setError("Choose a zip file to upload.");
    if (kind === "image" && !port) return setError("Enter the port the image listens on.");
    if (kind === "git" && gitFrom === "github" && !github) return setError("Pick a repository.");
    setBusy(true);
    try {
      const source =
        kind === "git"
          ? gitFrom === "github" && github
            ? { type: "git", repo: `https://github.com/${github.fullName}.git`, github, branch, autoDeploy, ...build }
            : { type: "git", repo, branch, token: token || undefined, autoDeploy, ...build }
          : kind === "image"
            ? { type: "image", image }
            : { type: "upload", rootDir: build.rootDir, kind: build.kind, buildCommand: build.buildCommand, outputDir: build.outputDir, javaVersion: build.javaVersion };
      const res = await api<{ id: number; deploymentId: number | null }>("/apps", {
        body: {
          name,
          source,
          hostname: hostname || null,
          port: port ? Number(port) : null,
          memoryMb: memory,
          env: fromRows(env),
          buildEnv: buildKeysFromRows(env),
          databaseIds,
          files: files.filter((f) => f.path.trim()),
          volumes: volumes.map((v) => v.trim()).filter(Boolean),
        },
      });
      if (kind === "upload" && file) {
        const form = new FormData();
        form.append("file", file);
        await api(`/apps/${res.id}/upload`, { form });
      }
      navigate(`/apps/${res.id}`);
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="space-y-4">
      <PageHeader title="New app" subtitle="Pick where the app comes from and choose its address. Building and HTTPS are automatic." />

      <Section title="Source">
        <div className="mb-5 grid gap-2 sm:grid-cols-3" role="radiogroup" aria-label="Source">
          {SOURCES.map((s) => (
            <button
              key={s.kind}
              type="button"
              role="radio"
              aria-checked={kind === s.kind}
              onClick={() => setKind(s.kind)}
              className={cx("rounded-lg border p-3 text-left text-sm transition", kind === s.kind ? "border-indigo-500 bg-indigo-500/10" : "border-zinc-700 hover:border-zinc-600")}
            >
              <span className="block font-medium text-zinc-100">{s.title}</span>
              <span className="mt-1 block text-xs text-zinc-400">{s.text}</span>
            </button>
          ))}
        </div>

        <div className="space-y-4">
          {kind === "git" && (
            <>
              <div className="inline-flex rounded-lg border border-zinc-700 p-0.5 text-sm" role="tablist" aria-label="Repository from">
                {(
                  [
                    ["github", "From my GitHub"],
                    ["url", "Any repository address"],
                  ] as const
                ).map(([k, label]) => (
                  <button
                    key={k}
                    type="button"
                    role="tab"
                    aria-selected={gitFrom === k}
                    onClick={() => setGitFrom(k)}
                    className={cx("rounded-md px-3 py-1.5 transition", gitFrom === k ? "bg-zinc-800 text-zinc-50" : "text-zinc-400 hover:text-zinc-200")}
                  >
                    {label}
                  </button>
                ))}
              </div>
              {gitFrom === "github" ? (
                <>
                  <RepoPicker
                    value={github}
                    onPick={(r) => {
                      setGithub({ installationId: r.installationId, fullName: r.fullName });
                      setBranch(r.defaultBranch);
                      setRepo(`https://github.com/${r.fullName}`);
                    }}
                  />
                  {github && (
                    <Field label="Branch" htmlFor="branch">
                      <BranchSelect id="branch" link={github} value={branch} onChange={setBranch} />
                    </Field>
                  )}
                </>
              ) : (
                <>
                  <Field label="Repository address" htmlFor="repo">
                    <input id="repo" className="input font-mono" placeholder="https://github.com/you/project" value={repo} onChange={(e) => setRepo(e.target.value)} required />
                  </Field>
                  <div className="grid gap-4 sm:grid-cols-2">
                    <Field label="Branch" htmlFor="branch">
                      <input id="branch" className="input font-mono" value={branch} onChange={(e) => setBranch(e.target.value)} required />
                    </Field>
                    <Field label="Access token (private repos only)" htmlFor="token" hint="A token with read access to this repo's contents.">
                      <input id="token" type="password" className="input font-mono" value={token} onChange={(e) => setToken(e.target.value)} autoComplete="off" />
                    </Field>
                  </div>
                </>
              )}
              <AutoDeployToggle checked={autoDeploy} onChange={setAutoDeploy} viaGithub={gitFrom === "github"} />
            </>
          )}
          {kind === "image" && (
            <Field label="Image" htmlFor="image" hint="From Docker Hub or any public registry.">
              <input id="image" className="input font-mono" placeholder="nginx:alpine" value={image} onChange={(e) => setImage(e.target.value)} required />
            </Field>
          )}
          {kind === "upload" && (
            <Field label="Zip file" htmlFor="file" hint="A built website (with index.html), or a project with a package.json or Dockerfile. Up to 300 MB.">
              <input id="file" type="file" accept=".zip,application/zip" className="input file:mr-3 file:rounded file:border-0 file:bg-zinc-800 file:px-2 file:py-1 file:text-zinc-200" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
            </Field>
          )}
          {kind !== "image" && (
            <div>
              <button type="button" className="text-sm text-indigo-300 hover:text-indigo-200" onClick={() => setAdvanced(!advanced)} aria-expanded={advanced}>
                {advanced ? "▾" : "▸"} Build settings (optional)
              </button>
              {advanced && (
                <div className="mt-3">
                  <BuildSettings value={build} onChange={setBuild} showDockerfile={kind === "git"} />
                </div>
              )}
            </div>
          )}
        </div>
      </Section>

      <Section title="App">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Name" htmlFor="name">
            <input id="name" className="input" value={name} onChange={(e) => setName(e.target.value)} required maxLength={60} />
          </Field>
          <Field
            label="Address"
            htmlFor="hostname"
            hint={
              hostname && domain && !hostname.includes(".") ? (
                `https://${hostname}.${domain}`
              ) : hostname ? (
                <AddressHint zones={zones} />
              ) : (
                <>
                  Leave empty to run it without a public address. <AddressHint zones={zones} />
                </>
              )
            }
          >
            <div className="flex items-center">
              <input id="hostname" className="input rounded-r-none" placeholder="blog" value={hostname} onChange={(e) => setHostname(e.target.value)} />
              {domain && !hostname.includes(".") && <span className="rounded-r-lg border border-l-0 border-zinc-700 bg-zinc-800 px-3 py-2 text-sm text-zinc-400">.{domain}</span>}
            </div>
          </Field>
          <Field label="Port the app listens on" htmlFor="port" hint={kind === "image" ? "Required for images, for example 80 for nginx." : "Leave empty to detect it."}>
            <input id="port" type="number" min={1} max={65535} className="input" value={port} onChange={(e) => setPort(e.target.value)} required={kind === "image"} />
          </Field>
          <Field label="Memory limit" htmlFor="memory" hint="The app is restarted if it goes over this. Java apps: 512 MB to 1 GB.">
            <select id="memory" className="input" value={memory} onChange={(e) => setMemory(Number(e.target.value))}>
              {MEMORY_OPTIONS.map((m) => (
                <option key={m} value={m}>
                  {m >= 1024 ? `${m / 1024} GB` : `${m} MB`}
                </option>
              ))}
            </select>
          </Field>
        </div>
      </Section>

      <Section title="Database" description="Link a database and its connection settings are added to the app's variables.">
        <DatabasePicker value={databaseIds} onChange={setDatabaseIds} />
      </Section>

      <Section title="Environment variables" description="Settings and secrets the app reads. Stored encrypted.">
        <EnvEditor rows={env} onChange={setEnv} />
      </Section>

      <div>
        <button type="button" className="text-sm text-indigo-300 hover:text-indigo-200" onClick={() => setMore(!more)} aria-expanded={more}>
          {more ? "▾" : "▸"} Config files and saved folders (optional)
        </button>
        {more && (
          <div className="mt-3 space-y-4">
            <Section title="Config files" description="Files written into the container, like an application.properties or a credentials file.">
              <FilesEditor files={files} onChange={setFiles} />
            </Section>
            <Section title="Saved folders" description="Folders that keep their files across deploys, like uploads.">
              <VolumesEditor volumes={volumes} onChange={setVolumes} />
            </Section>
          </div>
        )}
      </div>

      {error && <Alert>{error}</Alert>}
      <div className="flex justify-end gap-2">
        <Button variant="ghost" onClick={() => navigate("/")}>
          Cancel
        </Button>
        <Button type="submit" variant="primary" loading={busy}>
          Create and deploy
        </Button>
      </div>
    </form>
  );
}
