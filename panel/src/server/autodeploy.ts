import { execFile } from "node:child_process";
import { listApps, type AppRecord, type GitSource } from "./apps.ts";
import { db } from "./db.ts";
import { startDeploy } from "./deploy.ts";
import { githubRepoUrl, installationToken, repoKey } from "./github.ts";
import { decrypt } from "./secrets.ts";

// New commits reach apps two ways: GitHub tells us right away (webhook), and every minute the panel
// also asks each repository for its newest commit. The second way works for any git host and for
// servers GitHub can't reach, and it catches pushes a missed webhook would lose.

export const POLL_INTERVAL_MS = 60_000;

type GitApp = AppRecord & { source: GitSource };
const isAutoGitApp = (a: AppRecord): a is GitApp => a.source.type === "git" && a.source.autoDeploy === true && a.status !== "stopped";

/** True when this commit was already deployed, tried, or is on its way. */
function alreadyHandled(appId: number, commit: string) {
  const busy = db.prepare("SELECT 1 FROM deployments WHERE app_id = ? AND status IN ('queued','building')").get(appId);
  if (busy) return true;
  const last = db.prepare("SELECT commit_sha FROM deployments WHERE app_id = ? ORDER BY id DESC LIMIT 1").get(appId) as { commit_sha: string | null } | undefined;
  return last?.commit_sha === commit;
}

const appRepoKey = (s: GitSource) => repoKey(s.github ? s.github.fullName : s.repo);

/** A push from GitHub: deploy every auto-deploy app that follows this repository and branch. */
export function handlePush(payload: unknown): number[] {
  const p = payload as { ref?: string; after?: string; deleted?: boolean; repository?: { full_name?: string } };
  if (!p.ref?.startsWith("refs/heads/") || !p.after || p.deleted || /^0+$/.test(p.after) || !p.repository?.full_name) return [];
  const branch = p.ref.slice("refs/heads/".length);
  const key = repoKey(p.repository.full_name);
  const started: number[] = [];
  for (const a of listApps().filter(isAutoGitApp)) {
    if (a.source.branch !== branch || appRepoKey(a.source) !== key) continue;
    if (alreadyHandled(a.id, p.after)) continue;
    started.push(startDeploy(a.id, `push ${p.after.slice(0, 7)}`, p.after));
  }
  return started;
}

function lsRemote(repo: string, branch: string, token: string | null): Promise<string | null> {
  const auth = token ? ["-c", `http.extraHeader=Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`] : [];
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      [...auth, "ls-remote", "--", repo, `refs/heads/${branch}`],
      { env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, timeout: 30_000 },
      (err, stdout) => {
        if (err) return reject(new Error("git ls-remote failed"));
        const sha = stdout.split(/\s/)[0];
        resolve(/^[0-9a-f]{40}$/.test(sha) ? sha : null);
      },
    );
  });
}

async function checkApp(a: GitApp) {
  const s = a.source;
  const token = s.github ? await installationToken(s.github.installationId) : s.tokenEnc ? decrypt(s.tokenEnc) : null;
  const head = await lsRemote(s.github ? githubRepoUrl(s.github.fullName) : s.repo, s.branch, token);
  if (!head || alreadyHandled(a.id, head)) return;
  // Apps that were never deployed wait for the first deploy by hand.
  const any = db.prepare("SELECT 1 FROM deployments WHERE app_id = ?").get(a.id);
  if (!any) return;
  startDeploy(a.id, `new commit ${head.slice(0, 7)}`, head);
}

const failures = new Map<number, number>();

export function startPoller(warn: (msg: string) => void) {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      for (const a of listApps().filter(isAutoGitApp)) {
        try {
          await checkApp(a);
          failures.delete(a.id);
        } catch (err) {
          const n = (failures.get(a.id) ?? 0) + 1;
          failures.set(a.id, n);
          // Say it once, then every hour, so a broken repo doesn't flood the log.
          if (n === 1 || n % 60 === 0) warn(`Couldn't check ${a.name} for new commits: ${(err as Error).message}`);
        }
      }
    } finally {
      running = false;
    }
  };
  const timer = setInterval(tick, POLL_INTERVAL_MS);
  timer.unref();
  setTimeout(tick, 15_000).unref();
}
