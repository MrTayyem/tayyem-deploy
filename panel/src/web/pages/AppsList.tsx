import { useEffect, useState } from "react";
import { api, errorText, timeAgo, type App } from "../api";
import { Link } from "../router";
import { Alert, Button, Card, PageHeader, StatusBadge } from "../ui";
import { navigate } from "../router";

const SOURCE_LABEL = { git: "GitHub", image: "Docker image", upload: "Upload" } as const;

function sourceText(a: App) {
  if (a.source.type === "git") return a.source.repo.replace(/^https:\/\/(www\.)?github\.com\//, "");
  if (a.source.type === "image") return a.source.image;
  return a.source.uploadName ?? "No file uploaded yet";
}

export function AppsList() {
  const [apps, setApps] = useState<App[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    const load = () =>
      api<App[]>("/apps")
        .then((a) => alive && (setApps(a), setError(null)))
        .catch((e) => alive && setError(errorText(e)));
    load();
    const t = setInterval(load, 5000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, []);

  return (
    <>
      <PageHeader
        title="Apps"
        subtitle={apps ? `${apps.length} app${apps.length === 1 ? "" : "s"}, ${apps.filter((a) => a.status === "running").length} running` : " "}
        actions={
          <Button variant="primary" onClick={() => navigate("/apps/new")}>
            + New app
          </Button>
        }
      />
      {error && <Alert>{error}</Alert>}
      {apps && apps.length === 0 && (
        <Card className="p-10 text-center">
          <p className="text-lg font-medium text-zinc-100">No apps yet</p>
          <p className="mx-auto mt-2 max-w-md text-sm text-zinc-400">
            Deploy from a GitHub repository, a Docker image or a zip of a website. Tayyem Deploy builds it, gives it an address with HTTPS and keeps it running.
          </p>
          <Button variant="primary" className="mt-5" onClick={() => navigate("/apps/new")}>
            Deploy your first app
          </Button>
        </Card>
      )}
      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
        {apps?.map((a) => (
          <Link key={a.id} href={`/apps/${a.id}`} className="block rounded-xl border border-zinc-800 bg-zinc-900/60 p-4 text-zinc-300 transition hover:border-zinc-600 hover:text-zinc-300">
            <div className="flex items-start justify-between gap-3">
              <p className="truncate font-semibold text-zinc-50">{a.name}</p>
              <StatusBadge status={a.status} />
            </div>
            <p className="mt-1 truncate text-sm text-indigo-300">{a.hostname ?? <span className="text-zinc-500">No address</span>}</p>
            <div className="mt-4 flex items-center justify-between gap-2 text-xs text-zinc-500">
              <span className="truncate">
                {SOURCE_LABEL[a.source.type]} · {sourceText(a)}
              </span>
              <span className="shrink-0">{a.lastDeploy ? `deployed ${timeAgo(a.lastDeploy.started_at)}` : ""}</span>
            </div>
          </Link>
        ))}
      </div>
    </>
  );
}
