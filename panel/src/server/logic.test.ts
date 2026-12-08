import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

// The modules below open the database on import, so point them at a throwaway folder first.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tdp-test-"));
process.env.TDP_DATA_DIR = tmp;

const { prepareRecipe } = await import("./recipes.ts");
const { normalizeHostname } = await import("./platform.ts");
const { buildConfig } = await import("./router.ts");
const { extractZip } = await import("./unzip.ts");
const { encrypt, decrypt } = await import("./secrets.ts");
const { hashPassword, verifyPassword, passwordProblem } = await import("./auth.ts");
const { repoUrl, imageRef, branchName } = await import("./apps.ts");

function project(files: Record<string, string>) {
  const dir = fs.mkdtempSync(path.join(tmp, "p-"));
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), content);
  }
  return dir;
}

test("a Dockerfile in the project is used as is, with its EXPOSE port", () => {
  const dir = project({ Dockerfile: "FROM nginx\nEXPOSE 8080\n" });
  const r = prepareRecipe(dir, { kind: "auto" });
  assert.equal(r.dockerfile, "Dockerfile");
  assert.equal(r.port, 8080);
});

test("a Vite project becomes a static site served on port 80", () => {
  const dir = project({ "package.json": JSON.stringify({ scripts: { build: "vite build" }, devDependencies: { vite: "^7" } }) });
  const r = prepareRecipe(dir, { kind: "auto" });
  assert.equal(r.port, 80);
  const df = fs.readFileSync(path.join(dir, r.dockerfile), "utf8");
  assert.match(df, /COPY --from=build \/app\/dist \/srv/);
});

test("an Express app runs with npm start on port 3000", () => {
  const dir = project({ "package.json": JSON.stringify({ scripts: { start: "node server.js" }, dependencies: { express: "^5" } }) });
  const r = prepareRecipe(dir, { kind: "auto" });
  assert.equal(r.port, 3000);
  assert.match(fs.readFileSync(path.join(dir, r.dockerfile), "utf8"), /CMD \["npm", "start"\]/);
});

test("a folder with index.html is served as a static site", () => {
  const dir = project({ "index.html": "<h1>hi</h1>" });
  assert.equal(prepareRecipe(dir, { kind: "auto" }).port, 80);
});

test("unknown projects get a clear error", () => {
  assert.throws(() => prepareRecipe(project({ "main.go": "package main" }), { kind: "auto" }), /Couldn't tell how to run/);
});

test("build settings can't inject Dockerfile lines or leave the project", () => {
  const dir = project({ "package.json": "{}" });
  assert.throws(() => prepareRecipe(dir, { kind: "static", outputDir: "../../etc" }), /folder inside the project/);
  assert.throws(() => prepareRecipe(dir, { kind: "node", buildCommand: "npm run build\nRUN curl evil" }), /line breaks/);
});

test("addresses are completed and checked against the domain", () => {
  assert.equal(normalizeHostname("blog", "tayyem.dev"), "blog.tayyem.dev");
  assert.equal(normalizeHostname("https://Blog.Tayyem.dev/path", "tayyem.dev"), "blog.tayyem.dev");
  assert.throws(() => normalizeHostname("blog.other.com", "tayyem.dev"), /has to be on tayyem.dev/);
  assert.throws(() => normalizeHostname("bad_name", "tayyem.dev"), /letters, numbers and dashes/);
  assert.throws(() => normalizeHostname("-x", "tayyem.dev"), /letters, numbers and dashes/);
});

test("the router config has one route per app, the panel, and a 404 fallback", () => {
  const tunnel = buildConfig({ mode: "tunnel", panelHost: "deploy.x.dev", apps: [{ hostname: "a.x.dev", upstream: "tdp-app-a-1:3000" }] });
  const server = tunnel.apps.http.servers.main as { listen: string[]; routes: { match?: { host: string[] }[] }[]; automatic_https?: unknown };
  assert.deepEqual(server.listen, [":80"]);
  assert.ok(server.automatic_https, "tunnel mode must not try to get certificates");
  assert.equal(server.routes.length, 3);
  assert.deepEqual(server.routes[1].match?.[0].host, ["a.x.dev"]);
  assert.match(tunnel.admin.listen, /^unix\//, "the router admin API must stay on the Unix socket");

  const pub = buildConfig({ mode: "public", panelHost: "deploy.x.dev", apps: [] });
  assert.deepEqual((pub.apps.http.servers.main as { listen: string[] }).listen, [":443"]);
});

test("zips with paths that escape the folder are refused", async () => {
  const work = fs.mkdtempSync(path.join(tmp, "z-"));
  const zipFile = path.join(work, "evil.zip");
  // Python's zipfile writes the entry name exactly as given.
  execFileSync("python3", ["-c", `import zipfile; z=zipfile.ZipFile(${JSON.stringify(zipFile)},'w'); z.writestr('../escape.txt','x'); z.close()`]);
  await assert.rejects(extractZip(zipFile, path.join(work, "out")), /unsafe path/);
  assert.equal(fs.existsSync(path.join(work, "escape.txt")), false);
});

test("a zip with one top-level folder is unwrapped", async () => {
  const work = fs.mkdtempSync(path.join(tmp, "z-"));
  const zipFile = path.join(work, "site.zip");
  execFileSync("python3", ["-c", `import zipfile; z=zipfile.ZipFile(${JSON.stringify(zipFile)},'w'); z.writestr('site/index.html','<h1>x</h1>'); z.writestr('site/css/a.css','a{}'); z.close()`]);
  const out = path.join(work, "out");
  await extractZip(zipFile, out);
  assert.ok(fs.existsSync(path.join(out, "index.html")));
  assert.ok(fs.existsSync(path.join(out, "css/a.css")));
});

test("secrets round-trip and tampering is detected", () => {
  const enc = encrypt("cloudflare-token-123");
  assert.notEqual(enc, "cloudflare-token-123");
  assert.equal(decrypt(enc), "cloudflare-token-123");
  const raw = Buffer.from(enc.slice(3), "base64");
  raw[raw.length - 1] ^= 1;
  assert.throws(() => decrypt(`v1:${raw.toString("base64")}`));
});

test("passwords are hashed and checked", async () => {
  const h = await hashPassword("correct horse battery");
  assert.ok(await verifyPassword("correct horse battery", h));
  assert.equal(await verifyPassword("wrong password!!", h), false);
  assert.match(passwordProblem("short", "admin") ?? "", /10 characters/);
  assert.equal(passwordProblem("a-much-longer-pass", "admin"), null);
});

test("repo addresses, images and branches are validated", () => {
  assert.ok(repoUrl.safeParse("https://github.com/you/app").success);
  assert.equal(repoUrl.safeParse("http://github.com/you/app").success, false);
  assert.equal(repoUrl.safeParse("https://user:tok@github.com/you/app").success, false);
  assert.equal(repoUrl.safeParse("file:///etc").success, false);
  assert.ok(imageRef.safeParse("ghcr.io/you/app:1.2").success);
  assert.equal(imageRef.safeParse("--privileged").success, false);
  assert.equal(branchName.safeParse("--upload-pack=x").success, false);
  assert.ok(branchName.safeParse("feature/x-1").success);
});

test("GitHub webhooks are checked by signature and matched to apps by repo", async () => {
  const crypto = await import("node:crypto");
  const { setSetting } = await import("./db.ts");
  const { verifySignature, repoKey } = await import("./github.ts");
  const { handlePush } = await import("./autodeploy.ts");

  assert.equal(repoKey("https://github.com/You/App.git"), "you/app");
  assert.equal(repoKey("you/app"), "you/app");

  const body = Buffer.from('{"zen":"hi"}');
  assert.equal(verifySignature(body, "sha256=abc"), false, "no app connected yet");
  setSetting("githubApp", { id: 1, slug: "s", name: "n", htmlUrl: "", owner: "o", pemEnc: encrypt("x"), webhookSecretEnc: encrypt("hook-secret") });
  const good = `sha256=${crypto.createHmac("sha256", "hook-secret").update(body).digest("hex")}`;
  assert.equal(verifySignature(body, good), true);
  assert.equal(verifySignature(Buffer.from('{"zen":"ho"}'), good), false);
  assert.equal(verifySignature(body, undefined), false);

  // Tags, deleted branches and unknown repositories start nothing.
  assert.deepEqual(handlePush({ ref: "refs/tags/v1", after: "a".repeat(40), repository: { full_name: "you/app" } }), []);
  assert.deepEqual(handlePush({ ref: "refs/heads/main", after: "0".repeat(40), deleted: true, repository: { full_name: "you/app" } }), []);
  assert.deepEqual(handlePush({ ref: "refs/heads/main", after: "a".repeat(40), repository: { full_name: "nobody/else" } }), []);
});

// ---- Nginx mode, build limits -----------------------------------------------------------------------

const { desiredFile, writeDesired, readStatus } = await import("./nginx.ts");
const { builderOptions } = await import("./deploy.ts");

test("nginx: desired list is sorted, lower-cased and de-duplicated, keeping the panel flag", () => {
  const text = desiredFile("me@example.com", [
    { host: "Blog.example.com", panel: false },
    { host: "deploy.example.com", panel: true },
    { host: "blog.example.com", panel: false },
  ]);
  const d = JSON.parse(text);
  assert.deepEqual(d, {
    version: 1,
    email: "me@example.com",
    domains: [
      { host: "blog.example.com", panel: false },
      { host: "deploy.example.com", panel: true },
    ],
  });
});

test("nginx: desired.json is only rewritten when it changes", () => {
  assert.equal(writeDesired(null, [{ host: "a.example.com", panel: true }]), true);
  assert.equal(writeDesired(null, [{ host: "a.example.com", panel: true }]), false);
  assert.equal(writeDesired(null, [{ host: "a.example.com", panel: true }, { host: "b.example.com", panel: false }]), true);
  assert.equal(readStatus(), null);
});

test("router: nginx mode serves plain HTTP and trusts the proxy's forwarded headers", () => {
  const cfg = buildConfig({ mode: "nginx", panelHost: "deploy.example.com", apps: [{ hostname: "a.example.com", upstream: "tdp-app-a-1:3000" }] }) as any;
  const main = cfg.apps.http.servers.main;
  assert.deepEqual(main.listen, [":80"]);
  assert.equal(main.automatic_https.disable, true);
  assert.equal(main.trusted_proxies.source, "static");
  assert.ok(main.trusted_proxies.ranges.includes("172.16.0.0/12"));
  assert.ok(main.trusted_proxies.ranges.every((r: string) => r.includes("/")));
  assert.equal(cfg.apps.tls, undefined);
});

test("builds: the builder gets memory and CPU limits", () => {
  assert.deepEqual(builderOptions(1.5, 2048), [
    "--driver-opt", "memory=2048m",
    "--driver-opt", "memory-swap=2048m",
    "--driver-opt", "cpu-period=100000",
    "--driver-opt", "cpu-quota=150000",
  ]);
});
