import { useEffect, useMemo, useRef, useState } from "react";
import { api, errorText, type GithubLink, type GithubRepo, type GithubStatus } from "./api";
import { navigate } from "./router";
import { Alert, Button, Field, Section, Spinner, cx } from "./ui";

/** Lists the repositories the connected GitHub App can read, newest push first. */
export function RepoPicker({
  value,
  onPick,
}: {
  value: GithubLink | null;
  onPick: (repo: GithubRepo) => void;
}) {
  const [status, setStatus] = useState<GithubStatus | null>(null);
  const [repos, setRepos] = useState<GithubRepo[] | null>(null);
  const [filter, setFilter] = useState("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api<GithubStatus>("/github").then(
      (s) => {
        setStatus(s);
        if (s.connected) api<{ repos: GithubRepo[] }>("/github/repos").then((r) => setRepos(r.repos), (e) => setError(errorText(e)));
      },
      (e) => setError(errorText(e)),
    );
  }, []);

  const shown = useMemo(() => {
    const f = filter.trim().toLowerCase();
    return (repos ?? []).filter((r) => !f || r.fullName.toLowerCase().includes(f)).slice(0, 50);
  }, [repos, filter]);

  if (error) return <Alert>{error}</Alert>;
  if (!status) return <Spinner />;
  if (!status.connected) {
    return (
      <Alert tone="info">
        GitHub isn't connected yet.{" "}
        <button type="button" className="underline" onClick={() => navigate("/settings")}>
          Connect it in Settings
        </button>
        , or use “Any repository address”.
      </Alert>
    );
  }
  if (!repos) return <Spinner />;
  if (repos.length === 0) {
    return (
      <Alert tone="info">
        The GitHub App can't see any repositories yet.{" "}
        <a className="underline" href={status.installUrl} target="_blank" rel="noreferrer">
          Choose repositories on GitHub
        </a>
        , then come back and reload this page.
      </Alert>
    );
  }

  return (
    <div className="space-y-2">
      <input aria-label="Search repositories" className="input" placeholder="Search repositories" value={filter} onChange={(e) => setFilter(e.target.value)} />
      <ul className="max-h-64 divide-y divide-zinc-800 overflow-y-auto rounded-lg border border-zinc-700" role="listbox" aria-label="Repositories">
        {shown.map((r) => {
          const selected = value?.fullName === r.fullName;
          return (
            <li key={`${r.installationId}/${r.fullName}`}>
              <button
                type="button"
                role="option"
                aria-selected={selected}
                onClick={() => onPick(r)}
                className={cx("flex w-full items-center justify-between gap-3 px-3 py-2 text-left text-sm transition", selected ? "bg-indigo-500/15 text-zinc-50" : "text-zinc-200 hover:bg-zinc-800")}
              >
                <span className="truncate font-mono">{r.fullName}</span>
                <span className="shrink-0 text-xs text-zinc-500">{r.private ? "private" : "public"}</span>
              </button>
            </li>
          );
        })}
        {shown.length === 0 && <li className="px-3 py-2 text-sm text-zinc-500">No repository matches.</li>}
      </ul>
      <p className="text-xs text-zinc-500">
        Missing one?{" "}
        <a className="underline" href={status.installUrl} target="_blank" rel="noreferrer">
          Give the app access on GitHub
        </a>
        .
      </p>
    </div>
  );
}

/** Branch names of a picked repository, with free typing as a fallback. */
export function BranchSelect({ link, value, onChange, id }: { link: GithubLink | null; value: string; onChange: (v: string) => void; id: string }) {
  const [branches, setBranches] = useState<string[] | null>(null);
  useEffect(() => {
    setBranches(null);
    if (!link) return;
    api<{ branches: string[] }>(`/github/branches?installationId=${link.installationId}&repo=${encodeURIComponent(link.fullName)}`).then(
      (r) => setBranches(r.branches),
      () => setBranches([]),
    );
  }, [link?.installationId, link?.fullName]);

  if (link && branches && branches.length > 0) {
    const options = branches.includes(value) ? branches : [value, ...branches];
    return (
      <select id={id} className="input font-mono" value={value} onChange={(e) => onChange(e.target.value)}>
        {options.map((b) => (
          <option key={b} value={b}>
            {b}
          </option>
        ))}
      </select>
    );
  }
  return <input id={id} className="input font-mono" value={value} onChange={(e) => onChange(e.target.value)} required />;
}

export function AutoDeployToggle({ checked, onChange, viaGithub }: { checked: boolean; onChange: (v: boolean) => void; viaGithub: boolean }) {
  return (
    <label className="flex items-start gap-3 text-sm">
      <input type="checkbox" className="mt-0.5 size-4 accent-indigo-500" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span>
        <span className="block text-zinc-100">Deploy automatically when this branch changes</span>
        <span className="block text-xs text-zinc-400">
          {viaGithub ? "GitHub tells the panel about each push right away." : "The panel checks the repository for new commits every minute."}
        </span>
      </span>
    </label>
  );
}

// ---- Settings ------------------------------------------------------------------------------------

const RESULT: Record<string, { tone: "ok" | "error" | "info"; text: string }> = {
  created: { tone: "ok", text: "The GitHub App was created. Now choose which repositories it can read." },
  installed: { tone: "ok", text: "Done. The chosen repositories can now be picked when you create an app." },
  expired: { tone: "error", text: "That GitHub link was too old or already used. Press Connect GitHub again." },
  failed: { tone: "error", text: "GitHub created the app but the panel couldn't finish connecting. Press Connect GitHub again." },
};

export function GithubSection() {
  const [status, setStatus] = useState<GithubStatus | null>(null);
  const [org, setOrg] = useState("");
  const [useOrg, setUseOrg] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ tone: "ok" | "error" | "info"; text: string } | null>(() => {
    const r = new URLSearchParams(window.location.search).get("github");
    return r ? (RESULT[r] ?? null) : null;
  });
  const formRef = useRef<HTMLFormElement>(null);
  const [post, setPost] = useState<{ action: string; manifest: string } | null>(null);

  const load = () => api<GithubStatus>("/github").then(setStatus, (e) => setMsg({ tone: "error", text: errorText(e) }));
  useEffect(() => {
    load();
    if (window.location.search) window.history.replaceState(null, "", window.location.pathname);
  }, []);
  // The manifest has to reach GitHub as a normal form post from the browser.
  useEffect(() => {
    if (post) formRef.current?.submit();
  }, [post]);

  async function connect() {
    setBusy(true);
    setMsg(null);
    try {
      setPost(await api<{ action: string; manifest: string }>("/github/manifest", { body: { org: useOrg ? org : "" } }));
    } catch (err) {
      setMsg({ tone: "error", text: errorText(err) });
      setBusy(false);
    }
  }

  async function disconnect() {
    if (!window.confirm("Disconnect GitHub? Apps picked from GitHub stop getting new code until it's connected again.")) return;
    setBusy(true);
    try {
      const r = await api<{ htmlUrl: string | null }>("/github", { method: "DELETE" });
      setMsg({ tone: "info", text: r.htmlUrl ? `Disconnected. You can also delete the app on GitHub: ${r.htmlUrl}` : "Disconnected." });
      await load();
    } catch (err) {
      setMsg({ tone: "error", text: errorText(err) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Section title="GitHub" description="Pick repositories from your GitHub account, and deploy each push by itself.">
      <div className="space-y-3">
        {msg && <Alert tone={msg.tone}>{msg.text}</Alert>}
        {!status && <Spinner />}
        {status && !status.connected && (
          <>
            <p className="text-sm text-zinc-400">
              This creates a private GitHub App in your account that can only read the code of the repositories you choose. Nothing else on your account is shared.
            </p>
            <label className="flex items-center gap-2 text-sm text-zinc-300">
              <input type="checkbox" className="size-4 accent-indigo-500" checked={useOrg} onChange={(e) => setUseOrg(e.target.checked)} />
              Create it in an organization instead
            </label>
            {useOrg && (
              <Field label="Organization name" htmlFor="gh-org">
                <input id="gh-org" className="input font-mono" value={org} onChange={(e) => setOrg(e.target.value)} placeholder="my-company" />
              </Field>
            )}
            <Button variant="primary" onClick={connect} loading={busy}>
              Connect GitHub
            </Button>
          </>
        )}
        {status?.connected && (
          <>
            <dl className="text-sm">
              <div className="flex justify-between gap-4 py-1">
                <dt className="text-zinc-400">App</dt>
                <dd>
                  <a className="text-indigo-300 underline" href={status.app.htmlUrl} target="_blank" rel="noreferrer">
                    {status.app.name}
                  </a>
                </dd>
              </div>
              <div className="flex justify-between gap-4 py-1">
                <dt className="text-zinc-400">Installed on</dt>
                <dd className="text-right text-zinc-100">
                  {status.installations.length === 0 ? "nothing yet" : status.installations.map((i) => `${i.account} (${i.selection === "all" ? "all repos" : "chosen repos"})`).join(", ")}
                </dd>
              </div>
            </dl>
            {status.problem && <Alert>{status.problem}</Alert>}
            <div className="flex flex-wrap gap-2">
              <a href={status.installUrl} target="_blank" rel="noreferrer" className="inline-flex items-center rounded-lg bg-indigo-500 px-3.5 py-2 text-sm font-medium text-white hover:bg-indigo-400">
                {status.installations.length === 0 ? "Choose repositories" : "Change repositories"}
              </a>
              <Button variant="danger" onClick={disconnect} loading={busy}>
                Disconnect
              </Button>
            </div>
          </>
        )}
        {post && (
          <form ref={formRef} method="post" action={post.action} className="hidden">
            <input type="hidden" name="manifest" value={post.manifest} />
          </form>
        )}
      </div>
    </Section>
  );
}
