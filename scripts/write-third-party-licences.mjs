// Writes the page the platform serves as /third-party-licences.md: NOTICE.md,
// then every package that Jigworks ships, with its licence text. The client's
// build runs it, so each deploy's page is made from what that deploy ships. It
// lists what the bundles actually contain, rather than every dependency
// installed: some installed packages, such as just-bash's native helpers, never
// reach a bundle. What `pnpm generate` packs reaches the Worker as text, so the
// Worker's own source map leaves it out; a map beside each packed file says
// what went into it.
// usage: pnpm generate && pnpm --filter client build
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
if (!existsSync(join(root, "client/dist")) || !existsSync(join(root, "src/generated"))) {
  console.error("Run `pnpm generate`, then `pnpm --filter client build`: the Worker's dry run needs what both write.");
  process.exit(1);
}
// The Templates and add-ons need no map: they're Jigworks' own, apart from the
// runtime types, which NOTICE.md covers.
const generated = readdirSync(join(root, "src/generated"));
const unmapped = generated.filter((file) => !file.endsWith(".map") && file !== "templates.txt" && !generated.includes(`${file}.map`));
if (unmapped.length > 0) {
  console.error(`No source map in src/generated/ for ${unmapped.join(", ")}: run \`pnpm generate\`, or make its pack script write one.`);
  process.exit(1);
}
const out = mkdtempSync(join(tmpdir(), "jigworks-licences-"));

// The platform Worker, exactly as `wrangler deploy` would upload it.
execFileSync("npx", ["wrangler", "deploy", "--dry-run", "--outdir", out], {
  cwd: root,
  stdio: ["ignore", "ignore", "inherit"],
});
// The pages, built again only to ask Vite what went in: the modules in each
// chunk, and the stylesheets and other files, which no source map names. A
// stylesheet that one of ours brings in with `@import` wouldn't show.
const { build } = await import(createRequire(join(root, "client/package.json")).resolve("vite"));
const inPages = new Set();
await build({
  root: join(root, "client"),
  logLevel: "error",
  build: { write: false },
  plugins: [
    {
      name: "list-files",
      generateBundle(_, bundle) {
        for (const { modules = {}, originalFileNames = [] } of Object.values(bundle)) {
          for (const file of [...Object.keys(modules), ...originalFileNames]) inPages.add(file);
        }
        for (const id of this.getModuleIds()) if (!/\.([cm]?[jt]sx?|json)$/.test(id)) inPages.add(id);
      },
    },
  ],
});

/** The files a directory's source maps name. */
function mapped(dir) {
  const maps = readdirSync(dir, { recursive: true }).filter((file) => String(file).endsWith(".map"));
  return maps.flatMap((file) => JSON.parse(readFileSync(join(dir, String(file)), "utf8")).sources);
}

/** Each package the files are from, as `name@version` → where it's installed. */
function packagesOf(files) {
  const found = new Map();
  for (const file of files) {
    // Credit each file to the installed package that shipped it: pnpm names
    // its directory `<name>@<version>`, with peers after an underscore. A
    // path inside it can be one of that package's own sources, which
    // doesn't exist here.
    const pnpmDir = /node_modules\/\.pnpm\/([^/]+)\//.exec(file)?.[1];
    const spec = pnpmDir && /^((?:@[^+/]+\+)?[^@/]+)@(\d[^_]*)/.exec(pnpmDir);
    if (!spec) {
      // Left out quietly, a package installed some other way would go uncredited.
      if (file?.includes("node_modules/")) throw new Error(`Can't tell which package ${file} is from`);
      continue;
    }
    const name = spec[1].replace("+", "/");
    const key = `${name}@${spec[2]}`;
    if (!found.has(key)) found.set(key, join(root, "node_modules/.pnpm", pnpmDir, "node_modules", name));
  }
  return found;
}

/** A package's name, version, licence name and licence text. */
function describe(dir) {
  const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  const licenceFile = readdirSync(dir).find((file) => /^(licen[cs]e|copying)(\.|$)/i.test(file));
  const repository = typeof manifest.repository === "string" ? manifest.repository : manifest.repository?.url;
  const text = licenceFile
    ? readFileSync(join(dir, licenceFile), "utf8").trim()
    : `The package doesn't include its licence text. Its licence is ${manifest.license}; see ${repository ?? "its source"}.`;
  return { name: manifest.name, version: manifest.version, licence: manifest.license ?? "see below", text };
}

const worker = [...packagesOf([...mapped(out), ...mapped(join(root, "src/generated"))]).values()].map(describe);
const pages = [...packagesOf(inPages).values()].map(describe);
rmSync(out, { recursive: true, force: true });

const byName = (a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version);
const table = (packages) =>
  ["| Package | Version | Licence |", "| --- | --- | --- |"]
    .concat(packages.sort(byName).map((p) => `| \`${p.name}\` | ${p.version} | ${p.licence} |`))
    .join("\n");
const all = new Map([...worker, ...pages].map((p) => [`${p.name}@${p.version}`, p]));
const texts = [...all.values()]
  .sort(byName)
  .map((p) => `### ${p.name} ${p.version}\n\n\`\`\`text\n${p.text}\n\`\`\``)
  .join("\n\n");

const notice = readFileSync(join(root, "NOTICE.md"), "utf8").trimEnd();
const page = `${notice}

## Bundled into the platform Worker

${table(worker)}

## Bundled into the platform's pages

${table(pages)}

## Licence texts

${texts}
`;
writeFileSync(join(root, "client/dist/third-party-licences.md"), page);
console.log(`wrote third-party-licences.md: ${worker.length} packages in the Worker, ${pages.length} in the pages`);
