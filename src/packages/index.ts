import { filesOf, type FileSource } from "../builder/bundling";
import { nameOf } from "../builder/hash";
import type { PackageStatus } from "../shared/check-report";
import { registryClient, type Registry } from "./registry";
import { manifestFields, newestVersion, noVersionMessage, resolve, type Manifest } from "./resolve";
import { downloadTarball, TarballBudget, unpack } from "./tarball";

export type { PackageStatus };

/** The `package.json` that adds a Package, or why it can't be added. */
export type AddResult =
  | { ok: true; name: string; version: string; packageJson: string }
  | { ok: false; error: string };

/** An install that has started and not ended. */
interface RunningInstall {
  fingerprint: string;
  /** How many times it has started. */
  tries: number;
}

interface InstallRecord {
  /** The dependency fields the installed Packages were resolved from. */
  fingerprint: string;
  outcome: "installed" | "failed";
  warnings: string[];
  error: string | null;
}

// Kept in the Durable Object's own key-value storage, which is part of its
// SQLite database (not Workers KV, which ADR 0004 rules out).
const recordKey = "packages:install";
// Kept while an install runs, so one that's cut off, by a restart or by running
// out of memory, is known about afterwards.
const runningKey = "packages:installing";
// How many times an install that keeps being cut off is tried without anyone asking.
const maxCutOff = 2;
// The Package files a Check reads, and the Agent can: type declarations and package.json files.
const declarationFilter = "path LIKE '%.d.ts' OR path LIKE '%.d.mts' OR path LIKE '%.d.cts' OR path = 'package.json' OR path LIKE '%/package.json'";
const packageName = /^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;

/**
 * A Workspace's Packages, kept in its Durable Object's own SQLite, one row per
 * file (ADR 0004). An install resolves `package.json` once per change to its
 * dependency fields, and fetches only the Packages whose version changed, from
 * the Package cache that every Workspace shares or else from npm. Packages are
 * never Workspace files.
 */
export class Packages {
  constructor(
    private readonly storage: DurableObjectStorage,
    private readonly cache: R2Bucket,
  ) {
    storage.sql.exec(`CREATE TABLE IF NOT EXISTS workspace_packages (name TEXT PRIMARY KEY, version TEXT NOT NULL)`);
    storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS workspace_package_files (name TEXT NOT NULL, path TEXT NOT NULL, content TEXT NOT NULL, PRIMARY KEY (name, path))`,
    );
    // The digest of a Package's files, once worked out (see `digest`). Tables made before it get the column now.
    if (!storage.sql.exec<{ name: string }>("PRAGMA table_info(workspace_packages)").toArray().some(({ name }) => name === "digest")) {
      storage.sql.exec("ALTER TABLE workspace_packages ADD COLUMN digest TEXT");
    }
  }

  /** What's installed, and how the last install went. */
  status(): PackageStatus {
    const record = this.storage.kv.get<InstallRecord>(recordKey);
    return {
      state: record?.outcome ?? "none",
      packages: this.storage.sql
        .exec<{ name: string; version: string }>("SELECT name, version FROM workspace_packages ORDER BY name")
        .toArray(),
      warnings: record?.warnings ?? [],
      error: record?.error ?? null,
    };
  }

  /** Every Package file, at `node_modules/<name>/<path>`, each read only when asked for (see `FileSource`). */
  files(): FileSource<string> {
    let listed: Map<string, readonly [string, string]> | undefined;
    // Listed when first asked for, as a Build that's reused never asks.
    const rows = () =>
      (listed ??= new Map(
        this.storage.sql
          .exec<{ name: string; path: string }>("SELECT name, path FROM workspace_package_files")
          .toArray()
          .map(({ name, path }) => [`node_modules/${name}/${path}`, [name, path]] as const),
      ));
    return {
      paths: () => [...rows().keys()],
      read: (path) => {
        const row = rows().get(path);
        return row && this.content(...row);
      },
    };
  }

  /** How many files the Packages have. */
  fileCount(): number {
    return this.storage.sql.exec<{ files: number }>("SELECT COUNT(*) AS files FROM workspace_package_files").one().files;
  }

  /**
   * A digest of every Package's files, which changes whenever they do. An
   * install replaces a Package's row along with its files, so each Package's
   * files are read for it once, not each time it's asked for.
   */
  async digest(): Promise<string> {
    const { sql } = this.storage;
    const digests = new Map<string, string>();
    for (const { name, digest } of sql.exec<{ name: string; digest: string | null }>("SELECT name, digest FROM workspace_packages").toArray()) {
      let known = digest;
      if (known === null) {
        const paths = sql.exec<{ path: string }>("SELECT path FROM workspace_package_files WHERE name = ?", name).toArray().map(({ path }) => path);
        known = await nameOf({ paths: () => paths, read: (path) => this.content(name, path) });
        sql.exec("UPDATE workspace_packages SET digest = ? WHERE name = ?", known, name);
      }
      digests.set(name, known);
    }
    return nameOf(filesOf(digests));
  }

  private content(name: string, path: string): string | undefined {
    return this.storage.sql.exec<{ content: string }>("SELECT content FROM workspace_package_files WHERE name = ? AND path = ?", name, path).toArray()[0]?.content;
  }

  /** Only the files a Check reads: type declarations and each Package's package.json. */
  declarations(): Map<string, string> {
    return this.select(`WHERE ${declarationFilter}`);
  }

  /** The paths, from its own folder, of `name`'s type declarations and package.json files, sorted. */
  declarationPaths(name: string): string[] {
    return this.storage.sql
      .exec<{ path: string }>(`SELECT path FROM workspace_package_files WHERE name = ? AND (${declarationFilter}) ORDER BY path`, name)
      .toArray()
      .map(({ path }) => path);
  }

  /** One of `name`'s type declarations or package.json files, by its path from the Package's folder. */
  declaration(name: string, path: string): string | null {
    const [row] = this.storage.sql
      .exec<{ content: string }>(`SELECT content FROM workspace_package_files WHERE name = ? AND path = ? AND (${declarationFilter})`, name, path)
      .toArray();
    return row?.content ?? null;
  }

  private select(where: string): Map<string, string> {
    return new Map(
      this.storage.sql
        .exec<{ name: string; path: string; content: string }>(`SELECT name, path, content FROM workspace_package_files ${where}`)
        .toArray()
        .map(({ name, path, content }) => [`node_modules/${name}/${path}`, content]),
    );
  }

  /**
   * Installs what `packageJson` lists, unless that's already installed. A
   * failure is recorded, not thrown. With `retryFailed` false, a failed
   * install of the same dependency fields isn't tried again (a Check doesn't
   * wait on npm for something that failed before), nor is one that was cut
   * off twice. The Packages change all together, or not at all.
   */
  async install(
    packageJson: string,
    {
      registry = registryClient(),
      retryFailed = true,
      workspace,
    }: { registry?: Registry; retryFailed?: boolean; workspace?: string } = {},
  ): Promise<PackageStatus> {
    const manifest = parseManifest(packageJson);
    if (typeof manifest === "string") {
      this.finish({ fingerprint: "", outcome: "failed", warnings: [], error: manifest });
      return this.status();
    }
    const fingerprint = JSON.stringify(manifestFields.map((field) => Object.entries(manifest[field] ?? {}).sort()));
    const previous = this.storage.kv.get<InstallRecord>(recordKey);
    const running = this.storage.kv.get<RunningInstall>(runningKey);
    const tries = running?.fingerprint === fingerprint ? running.tries : 0;
    if (previous?.fingerprint === fingerprint && (previous.outcome === "installed" || (!retryFailed && tries === 0))) return this.status();

    if (tries >= maxCutOff && !retryFailed) {
      this.finish({
        fingerprint,
        outcome: "failed",
        warnings: [],
        error: "the install was cut off before it finished, more than once. The Packages may be too large to install here.",
      });
      return this.status();
    }
    this.storage.kv.put<RunningInstall>(runningKey, { fingerprint, tries: tries + 1 });

    // How long resolving and fetching took, for the install's log line. The
    // clock moves only during I/O, which is most of both.
    const started = Date.now();
    try {
      const { versions, warnings } = await resolve(manifest, registry);
      const resolved = Date.now();
      const installed = new Map(this.status().packages.map((p) => [p.name, p.version]));
      const wanted = [...versions.values()].filter((v) => installed.get(v.name) !== v.version);
      const budget = new TarballBudget();
      // Workers queue connections beyond six, so every download can start at once.
      const downloads = await allOrStop(
        wanted.map(async (version) => ({
          version,
          tarball: await downloadTarball(version.dist.tarball, version.dist, { cache: this.cache, budget }),
        })),
        () => budget.stop(),
      );
      const fetched = Date.now();
      this.storage.transactionSync(() => {
        for (const [name, version] of installed) {
          if (versions.get(name)?.version === version) continue;
          this.storage.sql.exec("DELETE FROM workspace_package_files WHERE name = ?", name);
          this.storage.sql.exec("DELETE FROM workspace_packages WHERE name = ?", name);
        }
        for (const { version, tarball } of downloads) {
          const { name } = version;
          this.storage.sql.exec("INSERT INTO workspace_packages (name, version) VALUES (?, ?)", name, version.version);
          // Stored as they're unpacked, so no more than one is held.
          for (const { path, text } of unpack(tarball, version.dist.tarball)) {
            if (text === null) warnings.push(`${name}@${version.version}: ${path} is too large to keep.`);
            else this.storage.sql.exec("INSERT OR REPLACE INTO workspace_package_files (name, path, content) VALUES (?, ?, ?)", name, path, text);
          }
        }
        this.finish({ fingerprint, outcome: "installed", warnings, error: null });
      });
      console.log(
        JSON.stringify({
          event: "install",
          workspace,
          packages: versions.size,
          fetched: downloads.length,
          fromCache: downloads.filter(({ tarball }) => tarball.source === "cache").length,
          tarballBytes: downloads.reduce((sum, { tarball }) => sum + tarball.bytes.length, 0),
          resolveMs: resolved - started,
          fetchMs: fetched - resolved,
          databaseBytes: this.storage.sql.databaseSize,
        }),
      );
    } catch (error) {
      this.finish({
        fingerprint,
        outcome: "failed",
        warnings: [],
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return this.status();
  }

  /** Records how an install ended. */
  private finish(record: InstallRecord): void {
    this.storage.kv.put<InstallRecord>(recordKey, record);
    this.storage.kv.delete(runningKey);
  }

  /**
   * Works out the `package.json` that adds `name` at the newest version
   * that's at least a day old and matches `range`. `@types/` Packages go in
   * devDependencies unless `dev` says otherwise. Installing is the caller's
   * next step, once it has saved the file.
   */
  async add(
    packageJson: string,
    name: string,
    { range = "", dev, registry = registryClient() }: { range?: string; dev?: boolean; registry?: Registry } = {},
  ): Promise<AddResult> {
    if (!packageName.test(name)) return { ok: false, error: `${name} isn't a valid Package name.` };
    const manifest = parseManifest(packageJson);
    if (typeof manifest === "string") return { ok: false, error: manifest };
    const document = await registry.document(name);
    if (!document) return { ok: false, error: `${name} isn't in the npm registry.` };
    const version = await newestVersion(document, range, registry);
    if (!version) return { ok: false, error: noVersionMessage(document, range) };

    const field = (dev ?? name.startsWith("@types/")) ? "devDependencies" : "dependencies";
    for (const other of manifestFields) if (other !== field) delete manifest[other]?.[name];
    const entries = Object.entries({ ...manifest[field], [name]: version }).sort(([a], [b]) => a.localeCompare(b));
    manifest[field] = Object.fromEntries(entries);
    return { ok: true, name, version, packageJson: `${JSON.stringify(manifest, null, 2)}\n` };
  }
}

/** What every one of `work` gives, or the first error, once none is still running: at that error, `stop` is called to end the others early. */
async function allOrStop<T>(work: Promise<T>[], stop: () => void): Promise<T[]> {
  try {
    return await Promise.all(work);
  } catch (error) {
    stop();
    await Promise.allSettled(work);
    throw error;
  }
}

/** The parsed package.json, or why it can't be used. */
function parseManifest(packageJson: string): (Manifest & Record<string, unknown>) | string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(packageJson);
  } catch {
    return "package.json isn't valid JSON.";
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "package.json isn't a JSON object.";
  for (const field of manifestFields) {
    const value = (parsed as Record<string, unknown>)[field];
    const isMap =
      value === undefined ||
      (value !== null && typeof value === "object" && !Array.isArray(value) && Object.values(value).every((v) => typeof v === "string"));
    if (!isMap) return `package.json's ${field} must map Package names to versions.`;
  }
  return parsed as Manifest & Record<string, unknown>;
}
