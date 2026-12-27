import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { strFromU8, unzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { Packages } from "../src/packages";
import { registryClient, type Registry } from "../src/packages/registry";
import { cacheKey } from "../src/packages/tarball";
import { templateHono } from "./fixtures/template-packages";
import type { PackageStatus } from "../src/shared/check-report";
import { call, create } from "./helpers/api";
import { sha512, tgz, type Entry } from "./helpers/tgz";

// Installing Packages, through the platform's API. The npm registry is the
// fake one in test/fixtures/registry-data.ts.

type Added = PackageStatus & { package: { name: string; version: string } };

const status = async (id: string) => (await call(`/api/workspaces/${id}/packages`)).json<PackageStatus>();

async function add(id: string, body: { name: string; range?: string; dev?: boolean }): Promise<Added> {
  const response = await call(`/api/workspaces/${id}/packages`, { method: "POST", body });
  expect(response.status).toBe(200);
  return response.json<Added>();
}

async function packageJson(id: string): Promise<Record<string, Record<string, string>>> {
  const zip = unzipSync(new Uint8Array(await (await call(`/api/workspaces/${id}/export`)).arrayBuffer()));
  return JSON.parse(strFromU8(zip["package.json"]!));
}

const installed = (result: PackageStatus) => Object.fromEntries(result.packages.map((p) => [p.name, p.version]));

describe("installing a new Workspace's Packages", () => {
  it("installs the Template's Packages when the Workspace is created", async () => {
    const workspace = await create("Fresh");
    expect(await status(workspace.id)).toEqual({
      state: "installed",
      packages: [{ name: "hono", version: templateHono }],
      warnings: [],
      error: null,
    });
  });

  it("keeps only the file types a Check or a Build reads", async () => {
    const workspace = await create("Filtered");
    const files = await env.WORKSPACES.getByName(workspace.id).packageFiles();
    const paths = Object.keys(files);
    expect(paths).toEqual(
      expect.arrayContaining(["node_modules/hono/dist/types/index.d.ts", "node_modules/hono/dist/index.js", "node_modules/hono/package.json"]),
    );
    // Hono's README is in the tarball, but not kept.
    expect(paths.filter((path) => !/(\.js|\.d\.ts|\/package\.json)$/.test(path))).toEqual([]);
  });

  it("never puts Packages in the Workspace's files", async () => {
    const workspace = await create("No node_modules");
    const zip = unzipSync(new Uint8Array(await (await call(`/api/workspaces/${workspace.id}/export`)).arrayBuffer()));
    expect(Object.keys(zip).filter((path) => path.startsWith("node_modules"))).toEqual([]);
  });
});

describe("adding a Package", () => {
  it("picks the newest version that's at least a day old, and writes it exactly", async () => {
    const workspace = await create("Add");
    const result = await add(workspace.id, { name: "@fake/a" });
    expect(result.package).toEqual({ name: "@fake/a", version: "1.0.0" });
    // @fake/shared 1.3.0 is too new as well, even though only @fake/a asked for it.
    expect(installed(result)).toEqual({ "@fake/a": "1.0.0", "@fake/shared": "1.2.0", hono: templateHono });
    expect((await packageJson(workspace.id)).dependencies).toEqual({ "@fake/a": "1.0.0", hono: templateHono });
  });

  it("treats a version without a publish time as too new", async () => {
    const workspace = await create("Untimed");
    const result = await add(workspace.id, { name: "@fake/untimed" });
    expect(result.package.version).toBe("1.0.0");
  });

  it("honours a version range", async () => {
    const workspace = await create("Range");
    const result = await add(workspace.id, { name: "@fake/shared", range: "~1.0.0" });
    expect(result.package.version).toBe("1.0.0");
  });

  it("puts type Packages in devDependencies", async () => {
    const workspace = await create("Types");
    await add(workspace.id, { name: "@types/fake" });
    expect((await packageJson(workspace.id)).devDependencies).toEqual({ "@types/fake": "1.0.0" });
  });

  it.each([
    [{ name: "@fake/too-new" }, "No version of @fake/too-new is at least a day old."],
    [{ name: "@fake/missing" }, "@fake/missing isn't in the npm registry."],
    [{ name: "Not A Name" }, "Not A Name isn't a valid Package name."],
    [{ name: "@fake/a", range: "^9.0.0" }, "No version of @fake/a matches ^9.0.0."],
  ])("refuses %j", async (body, error) => {
    const workspace = await create("Refused");
    const response = await call(`/api/workspaces/${workspace.id}/packages`, { method: "POST", body });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error });
  });
});

describe("the Package cache", () => {
  const tarball = (name: string, version: string) => `https://registry.npmjs.org/${name}/-/${name.split("/").pop()}-${version}.tgz`;

  it("keeps the tarballs a Workspace installs, for every Workspace", async () => {
    await create("Fills the cache");
    expect(await env.PACKAGE_CACHE.head(cacheKey(tarball("hono", templateHono)))).not.toBeNull();
  });

  it("never chooses a version for being in the cache: the minimum age still applies", async () => {
    // @fake/a 1.1.0 is two hours old.
    const tooNew = tarball("@fake/a", "1.1.0");
    await env.PACKAGE_CACHE.put(cacheKey(tooNew), await (await fetch(tooNew)).arrayBuffer());
    const workspace = await create("Too new, but cached");
    expect((await add(workspace.id, { name: "@fake/a" })).package.version).toBe("1.0.0");
  });
});

describe("an install that doesn't finish", () => {
  const listing = (dependencies: Record<string, string>) => JSON.stringify({ name: "app", dependencies });

  /** Runs `test` with a Workspace's Packages, whose install the test drives itself. */
  const withPackages = async (name: string, test: (packages: Packages) => Promise<void>, cache = env.PACKAGE_CACHE) => {
    const workspace = await create(name);
    await runInDurableObject(env.WORKSPACES.getByName(workspace.id), (_instance, { storage }) => test(new Packages(storage, cache)));
  };
  const owners = (packages: Packages) => [...new Set(packages.files().paths().map((path) => /^node_modules\/((?:@[^/]+\/)?[^/]+)/.exec(path)![1]!))].sort();

  /** The registry, but with `integrity` for `name`'s tarballs, which by default none matches. */
  const without = (name: string, integrity = `sha512-${btoa("wrong")}`): Registry => {
    const registry = registryClient();
    return {
      ...registry,
      document: async (wanted) => {
        const document = await registry.document(wanted);
        if (wanted !== name || !document) return document;
        return { ...document, versions: new Map([...document.versions].map(([v, entry]) => [v, { ...entry, dist: { ...entry.dist, integrity } }])) };
      },
    };
  };

  it("changes none of the Packages when one can't be downloaded", async () => {
    await withPackages("All or none", async (packages) => {
      const before = await packages.install(listing({ "@fake/shared": "1.0.0" }));
      const files = packages.files().paths();
      const both = listing({ "@fake/b": "2.0.0", "@fake/host": "2.0.0" });
      const failed = await packages.install(both, { registry: without("@fake/shared") });
      expect(failed).toMatchObject({ state: "failed", error: expect.stringContaining("sha512"), packages: before.packages });
      expect(packages.files().paths()).toEqual(files);

      expect(installed(await packages.install(both))).toEqual({ "@fake/b": "2.0.0", "@fake/host": "2.0.0", "@fake/shared": "2.0.0" });
      expect(owners(packages)).toEqual(["@fake/b", "@fake/host", "@fake/shared"]);
    });
  });

  /** The registry, but with `entries` as the tarball of `name` at `version`, which the Package cache holds. */
  const withTarball = async (name: string, version: string, entries: Entry[]): Promise<Registry> => {
    const tarball = await tgz(entries);
    await env.PACKAGE_CACHE.put(cacheKey(`https://registry.npmjs.org/${name}/-/${name.split("/")[1]}-${version}.tgz`), tarball);
    return without(name, await sha512(tarball));
  };

  it("changes none of them when one stops unpacking partway", async () => {
    await withPackages("Half unpacked", async (packages) => {
      await packages.install(listing({ "@fake/shared": "1.0.0" }));
      const before = packages.declarations();
      const registry = await withTarball("@fake/shared", "2.0.0", [
        { path: "package/index.js", content: "export const name = 'new';\n" },
        { path: "package/broken.js", sizeField: "-1000" },
      ]);
      const failed = await packages.install(listing({ "@fake/shared": "2.0.0" }), { registry });
      expect(failed).toMatchObject({ state: "failed", error: expect.stringContaining("isn't a whole number") });
      expect(installed(failed)).toEqual({ "@fake/shared": "1.0.0" });
      expect(packages.declarations()).toEqual(before);
      expect(owners(packages)).toEqual(["@fake/shared"]);
    });
  });

  it("ends only once no download is still running", async () => {
    const gate = Promise.withResolvers<null>();
    const kept: string[] = [];
    // The cache answers for @fake/host only when told, long after @fake/shared has failed.
    const cache = {
      get: async (key: string) => (key.includes("host") ? gate.promise : null),
      put: async (key: string) => void kept.push(key),
    } as unknown as R2Bucket;
    await withPackages("Ends together", async (packages) => {
      let ended = false;
      const install = packages.install(listing({ "@fake/host": "2.0.0", "@fake/shared": "2.0.0" }), { registry: without("@fake/shared") });
      void install.then(() => (ended = true));
      await scheduler.wait(500);
      expect(ended).toBe(false);
      gate.resolve(null);
      expect(await install).toMatchObject({ state: "failed", error: expect.stringContaining("sha512") });
      // The one still to come stopped, rather than finish for nothing.
      expect(kept).toEqual([]);
    }, cache);
  });

  it("is tried once more by itself after being cut off, then only when asked", async () => {
    await withPackages("Cut off", async (packages) => {
      const wanted = listing({ "@fake/host": "2.0.0" });
      /** Starts an install that never gets past the registry, as one the isolate's end cuts off. */
      const cutOff = (options: { retryFailed?: boolean } = {}) => {
        let asked = false;
        const stuck: Registry = { ...registryClient(), document: () => ((asked = true), new Promise(() => {})) };
        void packages.install(wanted, { registry: stuck, ...options });
        return asked;
      };
      // Even one that had failed before, and was asked for again.
      expect(await packages.install(wanted, { registry: without("@fake/host") })).toMatchObject({ state: "failed" });
      expect(cutOff({ retryFailed: false })).toBe(false);
      expect(cutOff()).toBe(true);
      expect(cutOff({ retryFailed: false })).toBe(true);
      expect(cutOff({ retryFailed: false })).toBe(false);
      expect(packages.status()).toMatchObject({ state: "failed", error: expect.stringContaining("cut off before it finished") });
      expect(cutOff({ retryFailed: false })).toBe(false);

      expect(installed(await packages.install(wanted))).toEqual({ "@fake/host": "2.0.0" });
    });
  });

});

describe("one version of each Package", () => {
  it("warns when two Packages need different versions of a third", async () => {
    const workspace = await create("Conflict");
    await add(workspace.id, { name: "@fake/a" });
    const result = await add(workspace.id, { name: "@fake/b" });
    expect(installed(result)["@fake/shared"]).toBe("1.2.0");
    expect(result.warnings).toEqual(["@fake/shared@1.2.0 is installed, but @fake/b@2.0.0 wants ^2.0.0."]);
  });

  it("lets a version listed in package.json win", async () => {
    const workspace = await create("Direct wins");
    await add(workspace.id, { name: "@fake/a" });
    const result = await add(workspace.id, { name: "@fake/shared", range: "2.0.0" });
    expect(installed(result)["@fake/shared"]).toBe("2.0.0");
    expect(result.warnings).toEqual(["@fake/shared@2.0.0 is installed, but @fake/a@1.0.0 wants ^1.0.0."]);
  });

  it("counts a requirement for a tag such as latest when it warns", async () => {
    const workspace = await create("Tag");
    await add(workspace.id, { name: "@fake/shared", range: "1.0.0" });
    const result = await add(workspace.id, { name: "@fake/tag-user" });
    expect(result.warnings).toEqual(["@fake/shared@1.0.0 is installed, but @fake/tag-user@1.0.0 wants latest."]);
  });

  it("still installs a Package for the others when one asks for it in a way the platform can't read", async () => {
    const workspace = await create("Alias");
    await add(workspace.id, { name: "@fake/a" });
    const result = await add(workspace.id, { name: "@fake/aliased" });
    expect(installed(result)["@fake/shared"]).toBe("1.2.0");
    expect(result.warnings).toEqual([
      "@fake/aliased@1.0.0 asks for @fake/shared@npm:@fake/host@2.0.0, a kind of version the platform can't install.",
    ]);
  });

  it("warns about a peer requirement no version can meet", async () => {
    const workspace = await create("Peer");
    const result = await add(workspace.id, { name: "@fake/plugin" });
    expect(result.warnings).toEqual(["No version of @fake/host matches ^3.0.0."]);
  });

  it("skips Packages built for one operating system or CPU", async () => {
    const workspace = await create("Native");
    const result = await add(workspace.id, { name: "@fake/with-native" });
    expect(installed(result)).toEqual({ "@fake/with-native": "1.0.0", hono: templateHono });
    expect(result.warnings).toEqual([]);
  });
});

describe("changing package.json by hand", () => {
  it("removes Packages it no longer lists", async () => {
    const workspace = await create("Remove");
    await add(workspace.id, { name: "@fake/a" });
    const saved = await call(`/api/workspaces/${workspace.id}/files/package.json`, {
      method: "PUT",
      text: JSON.stringify({ name: "app", dependencies: { hono: templateHono } }),
    });
    expect(saved.status).toBe(204);
    expect(installed(await status(workspace.id))).toEqual({ hono: templateHono });
    const files = await env.WORKSPACES.getByName(workspace.id).packageFiles();
    expect(Object.keys(files).some((path) => path.startsWith("node_modules/@fake/"))).toBe(false);
  });

  it("records a package.json that isn't valid JSON as a failed install", async () => {
    const workspace = await create("Broken");
    await call(`/api/workspaces/${workspace.id}/files/package.json`, { method: "PUT", text: "{ not json" });
    expect(await status(workspace.id)).toMatchObject({ state: "failed", error: "package.json isn't valid JSON." });
  });

  it("records dependency fields that aren't maps of versions as a failed install", async () => {
    const workspace = await create("Null");
    const saved = await call(`/api/workspaces/${workspace.id}/files/package.json`, {
      method: "PUT",
      text: JSON.stringify({ name: "app", dependencies: null }),
    });
    expect(saved.status).toBe(204);
    expect(await status(workspace.id)).toMatchObject({
      state: "failed",
      error: "package.json's dependencies must map Package names to versions.",
    });
  });

  it("refuses a path outside the Workspace, kept for the Conversation, or among the Packages", async () => {
    const workspace = await create("Paths");
    for (const path of ["..%2Fescape.ts", "attachments/photo.txt", "node_modules/hono/index.d.ts"]) {
      const response = await call(`/api/workspaces/${workspace.id}/files/${path}`, { method: "PUT", text: "x" });
      expect(response.status).toBe(400);
      await response.text();
    }
  });
});
