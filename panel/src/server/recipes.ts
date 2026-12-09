import fs from "node:fs";
import path from "node:path";

// Decides how to build a project folder. A Dockerfile always wins; otherwise Java (Maven or
// Gradle), Node apps, built front-ends (Vite, Create React App, ...) and plain HTML sites get a
// generated Dockerfile.

export type BuildKind = "auto" | "dockerfile" | "node" | "static" | "java";
export type Runtime = "docker" | "node" | "static" | "java";

export interface RecipeOptions {
  kind: BuildKind;
  dockerfile?: string;
  buildCommand?: string;
  outputDir?: string;
  /** "" or undefined: read it from the project. */
  javaVersion?: string;
  /** Variables passed to the build; generated Dockerfiles declare them so build steps can read them. */
  buildArgs?: string[];
}

export interface Recipe {
  dockerfile: string; // path relative to the context
  port: number | null;
  summary: string;
  runtime: Runtime;
}

export const JAVA_VERSIONS = [8, 11, 17, 21, 25] as const;
const DEFAULT_JAVA = 21;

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

/** ARG lines for a build stage, so its RUN steps see the build variables. */
function argLines(names: string[] | undefined) {
  return (names ?? []).filter((n) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(n)).map((n) => `ARG ${n}\n`).join("");
}

const read = (file: string) => {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
};

/** The Java version a project asks for, from its build file, rounded up to one we have images for. */
export function detectJavaVersion(ctx: string): number {
  const text = [
    read(path.join(ctx, "pom.xml")),
    read(path.join(ctx, "build.gradle")),
    read(path.join(ctx, "build.gradle.kts")),
    read(path.join(ctx, "system.properties")),
    read(path.join(ctx, ".java-version")),
  ].join("\n");
  const patterns = [
    /<java\.version>\s*(?:1\.)?(\d+)/,
    /<maven\.compiler\.release>\s*(\d+)/,
    /<maven\.compiler\.(?:target|source)>\s*(?:1\.)?(\d+)/,
    /<release>\s*(\d+)\s*<\/release>/,
    /JavaLanguageVersion\.of\(\s*(\d+)/,
    /(?:source|target)Compatibility\s*=\s*(?:JavaVersion\.VERSION_)?['"]?(?:1[._])?(\d+)/,
    /java\.runtime\.version\s*=\s*(?:1\.)?(\d+)/,
    /^\s*(?:1\.)?(\d+)(?:[.\s]|$)/m, // .java-version holds just the number
  ];
  for (const re of patterns) {
    const m = re.exec(text);
    if (m) return roundJava(Number(m[1]));
  }
  return DEFAULT_JAVA;
}

export function roundJava(v: number): number {
  if (!Number.isFinite(v) || v <= 0) return DEFAULT_JAVA;
  return JAVA_VERSIONS.find((s) => s >= v) ?? JAVA_VERSIONS[JAVA_VERSIONS.length - 1];
}

const isMaven = (ctx: string) => exists(path.join(ctx, "pom.xml"));
const isGradle = (ctx: string) => exists(path.join(ctx, "build.gradle")) || exists(path.join(ctx, "build.gradle.kts"));

/**
 * Builds the jar with Maven or Gradle (the project's wrapper when it has one), with the dependency
 * cache kept between builds, then runs it on a small JRE image. The app listens on $PORT, and the
 * JVM sizes its heap from the container's memory limit.
 */
function javaDockerfile(ctx: string, opts: RecipeOptions): { dockerfile: string; summary: string } {
  const v = opts.javaVersion ? roundJava(Number(opts.javaVersion)) : detectJavaVersion(ctx);
  const maven = isMaven(ctx);
  let base: string;
  let build: string;
  let jars: string;
  if (maven) {
    const wrapper = exists(path.join(ctx, "mvnw"));
    base = wrapper ? `eclipse-temurin:${v}-jdk` : `maven:3-eclipse-temurin-${v}`;
    const mvn = wrapper ? "chmod +x mvnw && ./mvnw" : "mvn";
    build = opts.buildCommand ? oneLine(opts.buildCommand, "build command") : `${mvn} -B -DskipTests package`;
    build = `RUN --mount=type=cache,target=/root/.m2 ${build}`;
    jars = "-path '*/target/*'";
  } else {
    const wrapper = exists(path.join(ctx, "gradlew"));
    base = wrapper ? `eclipse-temurin:${v}-jdk` : `gradle:jdk${v}`;
    const gradle = wrapper ? "chmod +x gradlew && ./gradlew" : "gradle";
    build = opts.buildCommand ? oneLine(opts.buildCommand, "build command") : `${gradle} --no-daemon build -x test`;
    build = `RUN --mount=type=cache,target=/root/.gradle ${build}`;
    jars = "-path '*/build/libs/*'";
  }
  // The runnable jar is the biggest one (Spring Boot's includes every dependency); skip the plain,
  // sources and javadoc jars.
  const pick =
    `RUN mkdir -p /out && JAR=$(find . -maxdepth 4 ${jars} -name '*.jar' ! -name '*-plain.jar' ! -name '*-sources.jar' ! -name '*-javadoc.jar' ! -name 'original-*' -printf '%s %p\\n' | sort -rn | head -n 1 | cut -d' ' -f2-) \\\n` +
    `    && if [ -z "$JAR" ]; then echo "The build didn't produce a jar file." >&2; exit 1; fi \\\n` +
    `    && echo "Using $JAR" && cp "$JAR" /out/app.jar`;
  const dockerfile = `FROM ${base} AS build
WORKDIR /src
${argLines(opts.buildArgs)}COPY . .
${build}
${pick}

FROM eclipse-temurin:${v}-jre
WORKDIR /app
COPY --from=build /out/app.jar /app/app.jar
ENV PORT=8080 JAVA_OPTS="-XX:MaxRAMPercentage=75 -XX:+ExitOnOutOfMemoryError"
EXPOSE 8080
ENTRYPOINT ["sh", "-c", "exec java $JAVA_OPTS -Dserver.port=$PORT -jar /app/app.jar"]
`;
  return { dockerfile, summary: `Building a Java ${v} app with ${maven ? "Maven" : "Gradle"}, then running the jar (listening on PORT, 8080 by default).` };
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
    return { dockerfile: customDockerfile, port: exposedPort(dockerfilePath), summary: `Building with the project's ${customDockerfile}.`, runtime: "docker" };
  }
  if (opts.kind === "dockerfile") throw new Error(`There is no ${customDockerfile} in the project.`);

  writeDockerignore(ctx);
  const pkg = readPkg(ctx);

  if (opts.kind === "java" || (opts.kind === "auto" && (isMaven(ctx) || isGradle(ctx)))) {
    if (!isMaven(ctx) && !isGradle(ctx)) throw new Error("There is no pom.xml or build.gradle in the project folder.");
    const java = javaDockerfile(ctx, opts);
    fs.writeFileSync(path.join(ctx, "Dockerfile.tdp"), java.dockerfile);
    return { dockerfile: "Dockerfile.tdp", port: 8080, summary: java.summary, runtime: "java" };
  }

  if (pkg && (opts.kind === "static" || (opts.kind === "auto" && (opts.outputDir || looksLikeFrontend(pkg))))) {
    const out = safeSubdir(opts.outputDir || defaultOutputDir(pkg), "output folder");
    const build = opts.buildCommand ? oneLine(opts.buildCommand, "build command") : "npm run build";
    fs.writeFileSync(path.join(ctx, "Caddyfile.tdp"), STATIC_CADDYFILE);
    fs.writeFileSync(
      path.join(ctx, "Dockerfile.tdp"),
      `FROM node:24-alpine AS build
WORKDIR /app
${argLines(opts.buildArgs)}COPY . .
${INSTALL}
RUN ${build}

FROM caddy:2-alpine
COPY --from=build /app/${out} /srv
COPY Caddyfile.tdp /etc/caddy/Caddyfile
EXPOSE 80
`,
    );
    return { dockerfile: "Dockerfile.tdp", port: 80, summary: `Building a website: "${build}", then serving the "${out}" folder.`, runtime: "static" };
  }

  if (pkg && (opts.kind === "auto" || opts.kind === "node")) {
    const build = opts.buildCommand ? `RUN ${oneLine(opts.buildCommand, "build command")}` : "RUN npm run build --if-present";
    fs.writeFileSync(
      path.join(ctx, "Dockerfile.tdp"),
      `FROM node:24-alpine
WORKDIR /app
${argLines(opts.buildArgs)}COPY . .
${INSTALL}
${build}
ENV NODE_ENV=production PORT=3000
EXPOSE 3000
CMD ["npm", "start"]
`,
    );
    return { dockerfile: "Dockerfile.tdp", port: 3000, summary: "Building a Node.js app (npm start, listening on PORT).", runtime: "node" };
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
    return { dockerfile: "Dockerfile.tdp", port: 80, summary: "Serving a static website.", runtime: "static" };
  }

  throw new Error(
    "Couldn't tell how to run this project. Add a Dockerfile, or make sure it has a pom.xml or build.gradle (Java), a package.json (Node) or an index.html (static site).",
  );
}

function writeDockerignore(ctx: string) {
  const file = path.join(ctx, ".dockerignore");
  if (!exists(file)) fs.writeFileSync(file, "node_modules\n.git\n.env\n.env.*\ntarget\n.gradle\nbuild/libs\n");
}
