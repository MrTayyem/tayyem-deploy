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
const dockerMod = await import("./docker.ts");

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

// ---- 0.3: Java, databases, files, domains --------------------------------------------------------

test("java: a Maven project with the wrapper builds with ./mvnw on the version from pom.xml", () => {
  const dir = project({ "pom.xml": "<project><properties><java.version>17</java.version></properties></project>", mvnw: "#!/bin/sh" });
  const r = prepareRecipe(dir, { kind: "auto" });
  assert.equal(r.runtime, "java");
  assert.equal(r.port, 8080);
  const df = fs.readFileSync(path.join(dir, r.dockerfile), "utf8");
  assert.match(df, /^FROM eclipse-temurin:17-jdk AS build/m);
  assert.match(df, /\.\/mvnw -B -DskipTests package/);
  assert.match(df, /--mount=type=cache,target=\/root\/\.m2/);
  assert.match(df, /^FROM eclipse-temurin:17-jre$/m);
  assert.match(df, /-Dserver\.port=\$PORT/);
});

test("java: Gradle without a wrapper uses the gradle image; versions round up to an LTS", async () => {
  const { roundJava, detectJavaVersion } = await import("./recipes.ts");
  const dir = project({ "build.gradle.kts": "java { toolchain { languageVersion = JavaLanguageVersion.of(23) } }" });
  assert.equal(detectJavaVersion(dir), 25);
  const r = prepareRecipe(dir, { kind: "auto" });
  const df = fs.readFileSync(path.join(dir, r.dockerfile), "utf8");
  assert.match(df, /^FROM gradle:jdk25 AS build/m);
  assert.match(df, /gradle --no-daemon build -x test/);
  assert.equal(roundJava(1), 8);
  assert.equal(roundJava(11), 11);
  assert.equal(roundJava(99), 25);
  assert.equal(detectJavaVersion(project({ "pom.xml": "<project/>" })), 21);
  assert.equal(detectJavaVersion(project({ "build.gradle": "sourceCompatibility = '1.8'" })), 8);
  assert.equal(detectJavaVersion(project({ "build.gradle": "sourceCompatibility = JavaVersion.VERSION_11" })), 11);
});

test("java: a chosen version wins, and a Dockerfile still wins over everything", () => {
  const dir = project({ "pom.xml": "<java.version>17</java.version>" });
  const df = fs.readFileSync(path.join(dir, prepareRecipe(dir, { kind: "java", javaVersion: "21" }).dockerfile), "utf8");
  assert.match(df, /maven:3-eclipse-temurin-21/);
  assert.equal(prepareRecipe(project({ "pom.xml": "<x/>", Dockerfile: "FROM x\nEXPOSE 9000" }), { kind: "auto" }).port, 9000);
  assert.throws(() => prepareRecipe(project({ "index.html": "x" }), { kind: "java" }), /no pom\.xml or build\.gradle/);
});

test("build variables are declared in generated Dockerfiles", () => {
  const dir = project({ "package.json": JSON.stringify({ scripts: { build: "vite build" }, devDependencies: { vite: "^7" } }) });
  const df = fs.readFileSync(path.join(dir, prepareRecipe(dir, { kind: "auto", buildArgs: ["VITE_API_URL", "bad name"] }).dockerfile), "utf8");
  assert.match(df, /^ARG VITE_API_URL$/m);
  assert.doesNotMatch(df, /bad name/);
});

test("files: the tar archive is readable by tar, with folders and long paths", () => {
  const { tarFiles } = dockerMod;
  const long = `/app/${"deep/".repeat(25)}application.properties`;
  const tar = tarFiles([
    { path: "/app/config/application.properties", content: "server.port=8080\n" },
    { path: long, content: "x" },
  ]);
  const file = path.join(tmp, "t.tar");
  fs.writeFileSync(file, tar);
  const listed = execFileSync("tar", ["-tf", file], { encoding: "utf8" });
  assert.match(listed, /^app\/config\/application\.properties$/m);
  assert.ok(listed.includes(long.slice(1)));
  const out = fs.mkdtempSync(path.join(tmp, "x-"));
  execFileSync("tar", ["-xf", file, "-C", out]);
  assert.equal(fs.readFileSync(path.join(out, "app/config/application.properties"), "utf8"), "server.port=8080\n");
});

test("files and folders: container paths are checked", async () => {
  const { filesSchema, volumesSchema } = await import("./apps.ts");
  assert.ok(filesSchema.safeParse([{ path: "/app/config/application.yml", content: "a: 1" }]).success);
  for (const bad of ["app/x", "/app/../etc/passwd", "/proc/x", "/etc/hosts", "/a b"]) assert.equal(filesSchema.safeParse([{ path: bad, content: "" }]).success, false, bad);
  assert.equal(filesSchema.safeParse([{ path: "/a", content: "" }, { path: "/a", content: "" }]).success, false);
  assert.deepEqual(volumesSchema.parse(["/app/uploads", "/app/uploads"]), ["/app/uploads"]);
  assert.equal(volumesSchema.safeParse(["/"]).success, false);
});

test("domains: the longest matching Cloudflare zone is picked", async () => {
  const { pickZone } = await import("./platform.ts");
  const zones = [{ name: "example.com" }, { name: "shop.example.com" }, { name: "other.org" }];
  assert.equal(pickZone("a.shop.example.com", zones)?.name, "shop.example.com");
  assert.equal(pickZone("example.com", zones)?.name, "example.com");
  assert.equal(pickZone("www.other.org", zones)?.name, "other.org");
  assert.equal(pickZone("notexample.com", zones), null);
  assert.equal(pickZone("elsewhere.net", zones), null);
});

test("router: extra addresses show the app, redirect addresses send to the main one", () => {
  const cfg = buildConfig({
    mode: "public",
    panelHost: "deploy.example.com",
    apps: [{ hostname: "example.com", upstream: "tdp-app-site-1:80", aliases: ["shop.other.org"], redirects: ["www.example.com"] }],
  }) as { apps: { http: { servers: { main: { routes: { match?: { host: string[] }[]; handle: Record<string, unknown>[] }[] } } } } };
  const routes = cfg.apps.http.servers.main.routes;
  const redirect = routes.find((r) => r.match?.[0].host.includes("www.example.com"))!;
  assert.equal(redirect.handle[0].status_code, 308);
  assert.deepEqual((redirect.handle[0].headers as Record<string, string[]>).Location, ["https://example.com{http.request.uri}"]);
  const proxy = routes.find((r) => r.match?.[0].host.includes("example.com"))!;
  assert.deepEqual(proxy.match![0].host, ["example.com", "shop.other.org"]);
});

test("databases: connection settings for Spring Boot and others", async () => {
  const { db } = await import("./db.ts");
  const { encryptJson } = await import("./secrets.ts");
  const { connection, getDatabase, setAppDatabases, linkedEnv } = await import("./databases.ts");
  const t = new Date().toISOString();
  const mk = (slug: string, engine: string) =>
    Number(
      db
        .prepare(`INSERT INTO databases (slug, name, engine, version, db_name, username, secrets, memory_mb, status, created_at, updated_at) VALUES (?, ?, ?, '1', 'shop', 'shop', ?, 256, 'running', ?, ?)`)
        .run(slug, slug, engine, encryptJson({ password: "pw123", rootPassword: "root123" }), t, t).lastInsertRowid,
    );
  const my = mk("shop-db", "mysql");
  const pg = mk("pg-db", "postgres");
  const rd = mk("cache", "redis");
  const c = connection(getDatabase(my)!);
  assert.equal(c.env.SPRING_DATASOURCE_URL, "jdbc:mysql://tdp-db-shop-db:3306/shop");
  assert.equal(c.env.DATABASE_URL, "mysql://shop:pw123@tdp-db-shop-db:3306/shop");
  assert.equal(connection(getDatabase(pg)!).env.SPRING_DATASOURCE_URL, "jdbc:postgresql://tdp-db-pg-db:5432/shop");
  assert.equal(connection(getDatabase(rd)!).env.SPRING_DATA_REDIS_HOST, "tdp-db-cache");

  const appId = Number(
    db.prepare(`INSERT INTO apps (slug, name, source, env, memory_mb, status, created_at, updated_at) VALUES ('a', 'a', '{}', ?, 512, 'new', ?, ?)`).run(encryptJson({}), t, t).lastInsertRowid,
  );
  assert.throws(() => setAppDatabases(appId, [my, pg]), /one MySQL or PostgreSQL/);
  setAppDatabases(appId, [my, rd]);
  const env = linkedEnv(appId);
  assert.equal(env.SPRING_DATASOURCE_USERNAME, "shop");
  assert.equal(env.REDIS_HOST, "tdp-db-cache");
});
