import fs from "node:fs";
import path from "node:path";

// Decides how to build a project folder. A Dockerfile always wins; otherwise Node apps, built
// front-ends (Vite, Create React App, ...) and plain HTML sites get a generated Dockerfile.

export type BuildKind = "auto" | "dockerfile" | "node" | "static";

export interface RecipeOptions {
  kind: BuildKind;
  dockerfile?: string;
  buildCommand?: string;
  outputDir?: string;
}

export interface Recipe {
  dockerfile: string; // path relative to the context
  port: number | null;
  summary: string;
}

const STATIC_CADDYFILE = `:80 {
\troot * /srv
\tencode zstd gzip
\ttry_files {path} {path}/ {path}.html /index.html
\tfile_server
\theader /assets/* Cache-Control "public, max-age=31536000, immutable"
}
`;

const INSTALL = `RUN if [ -f package-lock.json ]; then npm ci; \\
    elif [ -f pnpm-lock.yaml ]; then corepack enable && pnpm install --frozen-lockfile; \\
    elif [ -f yarn.lock ]; then corepack enable && yarn install --frozen-lockfile; \\
    else npm install; fi`;

const exists = (p: string) => fs.existsSync(p);

interface Pkg {
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

function readPkg(dir: string): Pkg | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")) as Pkg;
  } catch {
    return null;
  }
}

/** A safe value for a Dockerfile line: no newlines, so it can't add instructions. */
function oneLine(value: string, what: string) {
  if (/[\r\n]/.test(value)) throw new Error(`The ${what} can't contain line breaks.`);
  return value.trim();
}

function safeSubdir(value: string, what: string) {
  const v = oneLine(value, what).replace(/^\.?\/+/, "").replace(/\/+$/, "");
  if (!v || v.split("/").some((part) => part === ".." || part === "") || !/^[\w./@-]+$/.test(v)) {
    throw new Error(`The ${what} must be a folder inside the project, like "dist".`);
  }
  return v;
}

function exposedPort(dockerfile: string): number | null {
  try {
    const m = /^\s*EXPOSE\s+(\d+)/im.exec(fs.readFileSync(dockerfile, "utf8"));
    return m ? Number(m[1]) : null;
  } catch {
    return null;
  }
}

function looksLikeFrontend(pkg: Pkg) {
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  const frontend = ["vite", "react-scripts", "@angular/cli", "@vue/cli-service", "parcel", "astro"].some((d) => d in deps);
  const serverish = ["express", "fastify", "koa", "@nestjs/core", "next", "hono", "@remix-run/serve", "nuxt"].some((d) => d in deps);
  return frontend && !serverish && !pkg.scripts?.start?.includes("node ");
}

function defaultOutputDir(pkg: Pkg) {
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  if ("react-scripts" in deps) return "build";
  if ("@angular/cli" in deps) return "dist";
  return "dist";
}

export function prepareRecipe(ctx: string, opts: RecipeOptions): Recipe {
  const customDockerfile = opts.dockerfile ? oneLine(opts.dockerfile, "Dockerfile path") : "Dockerfile";
  if (opts.dockerfile) safeSubdir(customDockerfile, "Dockerfile path");
  const dockerfilePath = path.join(ctx, customDockerfile);

  if ((opts.kind === "auto" || opts.kind === "dockerfile") && exists(dockerfilePath)) {
    return { dockerfile: customDockerfile, port: exposedPort(dockerfilePath), summary: `Building with the project's ${customDockerfile}.` };
  }
  if (opts.kind === "dockerfile") throw new Error(`There is no ${customDockerfile} in the project.`);

  writeDockerignore(ctx);
  const pkg = readPkg(ctx);

  if (pkg && (opts.kind === "static" || (opts.kind === "auto" && (opts.outputDir || looksLikeFrontend(pkg))))) {
    const out = safeSubdir(opts.outputDir || defaultOutputDir(pkg), "output folder");
    const build = opts.buildCommand ? oneLine(opts.buildCommand, "build command") : "npm run build";
    fs.writeFileSync(path.join(ctx, "Caddyfile.tdp"), STATIC_CADDYFILE);
    fs.writeFileSync(
      path.join(ctx, "Dockerfile.tdp"),
      `FROM node:24-alpine AS build
WORKDIR /app
COPY . .
${INSTALL}
RUN ${build}

FROM caddy:2-alpine
COPY --from=build /app/${out} /srv
COPY Caddyfile.tdp /etc/caddy/Caddyfile
EXPOSE 80
`,
    );
    return { dockerfile: "Dockerfile.tdp", port: 80, summary: `Building a website: "${build}", then serving the "${out}" folder.` };
  }

  if (pkg && (opts.kind === "auto" || opts.kind === "node")) {
    const build = opts.buildCommand ? `RUN ${oneLine(opts.buildCommand, "build command")}` : "RUN npm run build --if-present";
    fs.writeFileSync(
      path.join(ctx, "Dockerfile.tdp"),
      `FROM node:24-alpine
WORKDIR /app
COPY . .
${INSTALL}
${build}
ENV NODE_ENV=production PORT=3000
EXPOSE 3000
CMD ["npm", "start"]
`,
    );
    return { dockerfile: "Dockerfile.tdp", port: 3000, summary: "Building a Node.js app (npm start, listening on PORT)." };
  }

  const staticRoot = opts.outputDir ? safeSubdir(opts.outputDir, "output folder") : ".";
  if ((opts.kind === "auto" || opts.kind === "static") && exists(path.join(ctx, staticRoot, "index.html"))) {
    fs.writeFileSync(path.join(ctx, "Caddyfile.tdp"), STATIC_CADDYFILE);
    fs.writeFileSync(
      path.join(ctx, "Dockerfile.tdp"),
      `FROM caddy:2-alpine
COPY ${staticRoot === "." ? "." : staticRoot} /srv
COPY Caddyfile.tdp /etc/caddy/Caddyfile
EXPOSE 80
`,
    );
    return { dockerfile: "Dockerfile.tdp", port: 80, summary: "Serving a static website." };
  }

  throw new Error(
    "Couldn't tell how to run this project. Add a Dockerfile, or make sure it has a package.json (Node) or an index.html (static site).",
  );
}

function writeDockerignore(ctx: string) {
  const file = path.join(ctx, ".dockerignore");
  if (!exists(file)) fs.writeFileSync(file, "node_modules\n.git\n.env\n.env.*\n");
}
