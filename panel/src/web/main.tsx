import { StrictMode, useCallback, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import { api, errorText, type State } from "./api";
import { AppDetail } from "./pages/AppDetail";
import { AppsList } from "./pages/AppsList";
import { DatabasePage, DatabasesList } from "./pages/Databases";
import { Login } from "./pages/Login";
import { NewApp } from "./pages/NewApp";
import { SettingsPage } from "./pages/SettingsPage";
import { Setup } from "./pages/Setup";
import { Link, navigate, usePath } from "./router";
import { Alert, Button, Card, Logo, cx } from "./ui";

function Shell({ state, onLogout }: { state: State; onLogout: () => void }) {
  const path = usePath();
  const appMatch = /^\/apps\/(\d+)$/.exec(path);
  const dbMatch = /^\/databases\/(\d+)$/.exec(path);

  let page;
  if (path === "/" || path === "/apps") page = <AppsList />;
  else if (path === "/apps/new") page = <NewApp />;
  else if (appMatch) page = <AppDetail id={Number(appMatch[1])} key={appMatch[1]} />;
  else if (path === "/databases") page = <DatabasesList />;
  else if (dbMatch) page = <DatabasePage id={Number(dbMatch[1])} key={dbMatch[1]} />;
  else if (path === "/settings") page = <SettingsPage />;
  else
    page = (
      <Card className="p-8 text-center">
        <p className="text-zinc-200">That page doesn't exist.</p>
        <Button className="mt-4" onClick={() => navigate("/")}>
          Back to apps
        </Button>
      </Card>
    );

  const nav = [
    ["/", "Apps", path === "/" || path.startsWith("/apps")],
    ["/databases", "Databases", path.startsWith("/databases")],
    ["/settings", "Settings", path === "/settings"],
  ] as const;

  return (
    <div className="min-h-screen">
      <header className="border-b border-zinc-800 bg-zinc-950/80 backdrop-blur">
        <div className="mx-auto flex max-w-6xl items-center gap-6 px-4 py-3">
          <Link href="/" className="flex items-center gap-2.5 text-zinc-50 hover:text-zinc-50">
            <Logo />
            <span className="font-semibold">Tayyem Deploy</span>
          </Link>
          <nav className="flex gap-1">
            {nav.map(([href, label, active]) => (
              <Link
                key={href}
                href={href}
                aria-current={active ? "page" : undefined}
                className={cx("rounded-md px-3 py-1.5 text-sm", active ? "bg-zinc-800 text-zinc-50" : "text-zinc-400 hover:text-zinc-100")}
              >
                {label}
              </Link>
            ))}
          </nav>
          <div className="ml-auto flex items-center gap-3 text-sm text-zinc-400">
            <span className="hidden sm:inline">{state.user?.username}</span>
            <Button size="sm" variant="ghost" onClick={onLogout}>
              Log out
            </Button>
          </div>
        </div>
      </header>
      <main className="mx-auto max-w-6xl px-4 py-8">{page}</main>
    </div>
  );
}

function Root() {
  const [state, setState] = useState<State | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [setupDoneUrl, setSetupDoneUrl] = useState<string | null>(null);

  const refresh = useCallback(() => {
    api<State>("/state").then(
      (s) => (setState(s), setError(null)),
      (e) => setError(errorText(e)),
    );
  }, []);

  useEffect(() => {
    refresh();
    const onOut = () => refresh();
    window.addEventListener("tdp:logged-out", onOut);
    return () => window.removeEventListener("tdp:logged-out", onOut);
  }, [refresh]);

  if (error && !state) {
    return (
      <div className="mx-auto max-w-md p-10">
        <Alert>Can't reach the panel: {error}</Alert>
      </div>
    );
  }
  if (!state) return null;

  if (setupDoneUrl) {
    const here = window.location.origin === setupDoneUrl;
    return (
      <div className="mx-auto flex min-h-screen max-w-lg flex-col justify-center px-4">
        <Card className="p-6">
          <div className="mb-3 flex items-center gap-3">
            <Logo />
            <h1 className="text-lg font-semibold text-zinc-50">Setup finished</h1>
          </div>
          <p className="text-sm text-zinc-300">
            Your panel's address is <a href={setupDoneUrl}>{setupDoneUrl}</a>. It can take a minute or two before it opens, while DNS and HTTPS get ready.
          </p>
          <div className="mt-5 flex gap-2">
            {!here && (
              <a href={setupDoneUrl} className="inline-flex items-center rounded-lg bg-indigo-500 px-3.5 py-2 text-sm font-medium text-white hover:bg-indigo-400 hover:text-white">
                Open the panel there
              </a>
            )}
            <Button onClick={() => (setSetupDoneUrl(null), refresh())}>{here ? "Continue" : "Keep using this address"}</Button>
          </div>
        </Card>
      </div>
    );
  }

  if (!state.setupDone) return <Setup onDone={setSetupDoneUrl} />;
  if (!state.user) return <Login onLogin={refresh} />;
  return (
    <Shell
      state={state}
      onLogout={async () => {
        await api("/logout", { body: {} }).catch(() => {});
        navigate("/", true);
        refresh();
      }}
    />
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Root />
  </StrictMode>,
);
