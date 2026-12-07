import fs from "node:fs";
import path from "node:path";
import yauzl from "yauzl";

const MAX_FILES = 20_000;
const MAX_TOTAL_BYTES = 1024 * 1024 * 1024;

/**
 * Extracts an uploaded zip safely: no paths outside the target, no links, size and file-count
 * limits. If everything sits in one top-level folder (how most zips are made), that folder's
 * contents become the project.
 */
export async function extractZip(zipPath: string, target: string): Promise<void> {
  fs.mkdirSync(target, { recursive: true });
  const root = path.resolve(target);
  const zip = await new Promise<yauzl.ZipFile>((resolve, reject) =>
    yauzl.open(zipPath, { lazyEntries: true, strictFileNames: false, validateEntrySizes: true }, (err, z) => (err ? reject(err) : resolve(z!))),
  );

  let files = 0;
  let total = 0;
  await new Promise<void>((resolve, reject) => {
    const fail = (err: Error) => {
      zip.close();
      reject(err);
    };
    zip.on("error", (err: Error) =>
      fail(/invalid relative path|absolute path|invalid characters/i.test(err.message) ? new Error(`The zip contains an unsafe path (${err.message.replace(/^.*?: /, "")}).`) : err),
    );
    zip.on("end", resolve);
    zip.on("entry", (entry: yauzl.Entry) => {
      const name = entry.fileName.replace(/\\/g, "/");
      if (name.startsWith("__MACOSX/") || name.endsWith("/.DS_Store") || name === ".DS_Store") return zip.readEntry();
      const dest = path.resolve(root, name);
      if (!dest.startsWith(root + path.sep) && dest !== root) return fail(new Error(`The zip contains an unsafe path: ${name}`));
      const mode = (entry.externalFileAttributes >>> 16) & 0o170000;
      if (mode === 0o120000) return zip.readEntry(); // symbolic link: skipped
      if (name.endsWith("/")) {
        fs.mkdirSync(dest, { recursive: true });
        return zip.readEntry();
      }
      if (++files > MAX_FILES) return fail(new Error(`The zip has more than ${MAX_FILES} files.`));
      total += entry.uncompressedSize;
      if (total > MAX_TOTAL_BYTES) return fail(new Error("The zip is larger than 1 GB when unpacked."));
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      zip.openReadStream(entry, (err, stream) => {
        if (err || !stream) return fail(err ?? new Error("Couldn't read the zip."));
        const out = fs.createWriteStream(dest, { mode: 0o644 });
        stream.on("error", fail);
        out.on("error", fail);
        out.on("finish", () => zip.readEntry());
        stream.pipe(out);
      });
    });
    zip.readEntry();
  });

  // Unwrap a single top-level folder.
  const entries = fs.readdirSync(root).filter((e) => e !== "__MACOSX");
  if (entries.length === 1 && fs.statSync(path.join(root, entries[0])).isDirectory()) {
    const inner = path.join(root, entries[0]);
    const tmp = `${root}.unwrap`;
    fs.renameSync(inner, tmp);
    fs.rmSync(root, { recursive: true, force: true });
    fs.renameSync(tmp, root);
  }
}
