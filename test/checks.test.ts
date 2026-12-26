import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkInDynamicWorker } from "../src/checker/isolated";
import { Packages } from "../src/packages";
import type { Registry } from "../src/packages/registry";
import type { CheckReport } from "../src/workspace";
import { templateHono } from "./fixtures/template-packages";
import { call, create } from "./helpers/api";

// The Workspace page's files and Checks, through the platform's API. Checks
// run ts-rust in a Dynamic Worker, as they do deployed.

const check = async (id: string) => {
  const response = await call(`/api/workspaces/${id}/check`, { method: "POST" });
  expect(response.status).toBe(200);
  return response.json<CheckReport>();
};

const save = async (id: string, path: string, text: string) => {
  const response = await call(`/api/workspaces/${id}/files/${path}`, { method: "PUT", text });
  expect(response.status).toBe(204);
};

describe("a Workspace's files", () => {
  it("lists their paths, without Packages or Conversation attachments", async () => {
    const workspace = await create("Files");
    await runInDurableObject(env.WORKSPACES.getByName(workspace.id), async (instance) => {
      await instance.workspace.writeFile("/attachments/photo.txt", "a Conversation attachment");
    });
    const { files } = await (await call(`/api/workspaces/${workspace.id}/files`)).json<{ files: string[] }>();
    expect(files).toEqual([
      "AGENTS.md",
      "package.json",
      "src/index.test.ts",
      "src/index.ts",
      "tsconfig.json",
      "worker-configuration.d.ts",
      "wrangler.jsonc",
    ]);
  });

  it("reads one file as text", async () => {
    const workspace = await create("Read");
    await save(workspace.id, "src/notes/café.md", "# Notes\n");
    const response = await call(`/api/workspaces/${workspace.id}/files/src/notes/${encodeURIComponent("café.md")}`);
    expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(await response.text()).toBe("# Notes\n");
  });

  it("answers 415 for a file that isn't text", async () => {
    const workspace = await create("Binary");
    await runInDurableObject(env.WORKSPACES.getByName(workspace.id), async (instance) => {
      await instance.workspace.writeFileBytes("/public/logo.png", new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0xff, 0x00]));
    });
    const response = await call(`/api/workspaces/${workspace.id}/files/public/logo.png`);
    expect(response.status).toBe(415);
    await response.text();
  });

  it.each(["src/missing.ts", "attachments/photo.txt", "..%2Fescape.ts"])("answers 404 for %s", async (path) => {
    const workspace = await create("Missing");
    // There, but the Conversation's, so not one of the Workspace's files.
    await runInDurableObject(env.WORKSPACES.getByName(workspace.id), (instance) => instance.workspace.writeFile("/attachments/photo.txt", "a photo"));
    const response = await call(`/api/workspaces/${workspace.id}/files/${path}`);
    expect(response.status).toBe(404);
    await response.text();
  });
});

describe("Checks", () => {
  it("has no report before the first Check", async () => {
    const workspace = await create("Unchecked");
    expect(await (await call(`/api/workspaces/${workspace.id}/check`)).json()).toBeNull();
  });

  it("finds no problems in a fresh Workspace made from the Worker Template, and keeps the report", async () => {
    const workspace = await create("Clean");
    const report = await check(workspace.id);
    expect(report).toMatchObject({
      projects: ["tsconfig.json"],
      problems: [],
      counts: { error: 0, warning: 0, suggestion: 0, message: 0 },
      packages: { state: "installed", packages: [{ name: "hono", version: templateHono }] },
    });
    expect(await (await call(`/api/workspaces/${workspace.id}/check`)).json()).toEqual(report);
  });

  it("type-checks tests against the platform's vitest", async () => {
    const workspace = await create("Typed tests");
    await save(
      workspace.id,
      "src/typed.test.ts",
      'import { expect, it, vi } from "vitest";\nit("spies", () => {\n  const spy = vi.fn((n: number) => n);\n  expect(spy(1)).toBeTheAnswer();\n});\n',
    );
    const report = await check(workspace.id);
    expect(report.problems).toEqual([
      expect.objectContaining({ file: "src/typed.test.ts", line: 4, code: 2339, message: expect.stringContaining("toBeTheAnswer") }),
    ]);
  });

  it("reports a type error in a saved file", async () => {
    const workspace = await create("Broken");
    await save(workspace.id, "src/broken.ts", "export const count: number = 'many';\n");
    const report = await check(workspace.id);
    expect(report.problems).toEqual([
      expect.objectContaining({ file: "src/broken.ts", line: 1, column: 14, code: 2322, severity: "error" }),
    ]);
    expect(report.counts.error).toBe(1);
  });

  it("stops waiting for a checker that never answers, and says so for each project", async () => {
    const silent = { get: () => ({ getEntrypoint: () => ({ check: () => new Promise(() => {}) }) }) } as unknown as WorkerLoader;
    const { problems } = await checkInDynamicWorker(silent, {} as WebAssembly.Module, new Map(), ["a.json", "b.json"], 100);
    expect(problems.map(({ message }) => message)).toEqual([
      "The Check of a.json crashed: it took more than 0.1 seconds.",
      "The Check of b.json crashed: it took more than 0.1 seconds.",
    ]);
  });

  it("installs Packages first when package.json changed without a save, as Think's tools change it", async () => {
    const workspace = await create("Tools");
    await runInDurableObject(env.WORKSPACES.getByName(workspace.id), async (instance) => {
      const manifest = { name: "app", private: true, type: "module", dependencies: { "@fake/a": "1.0.0", hono: templateHono } };
      await instance.workspace.writeFile("/package.json", JSON.stringify(manifest));
    });
    const report = await check(workspace.id);
    expect(report.packages.packages.map((p) => p.name)).toEqual(["@fake/a", "@fake/shared", "hono"]);
  });

  it("runs after a failed install without trying that install again", async () => {
    const workspace = await create("Failed");
    await runInDurableObject(env.WORKSPACES.getByName(workspace.id), async (instance, state) => {
      const manifest = JSON.stringify({ name: "app", private: true, dependencies: { "@fake/a": "1.0.0" } });
      await instance.workspace.writeFile("/package.json", manifest);
      const down: Registry = {
        document: () => Promise.reject(new Error("npm is down")),
        publishTimes: () => Promise.reject(new Error("npm is down")),
      };
      expect(await new Packages(state.storage, env.PACKAGE_CACHE).install(manifest, { registry: down })).toMatchObject({ state: "failed" });
    });
    // The fake registry is up, so a retry would install @fake/a.
    const report = await check(workspace.id);
    expect(report.packages).toMatchObject({ state: "failed", error: "npm is down" });
    expect(report.projects).toEqual(["tsconfig.json"]);
  });
});

describe("a Check of the same files as the last", () => {
  // Each Check's log line says whether it gave the last one's report again.
  const reuses = () => {
    const logged = vi.spyOn(console, "log");
    return () =>
      logged.mock.calls
        .map(([line]) => String(line))
        .filter((line) => line.startsWith('{"event":"check",'))
        .map((line) => (JSON.parse(line) as { reused: boolean }).reused);
  };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("gives its report again, as run now, without running the checker", async () => {
    const workspace = await create("Same");
    await save(workspace.id, "src/broken.ts", "export const count: number = 'many';\n");
    const reused = reuses();
    const first = await check(workspace.id);
    const second = await check(workspace.id);
    expect(reused()).toEqual([false, true]);
    expect(second).toEqual({ ...first, ranAt: second.ranAt });
    expect(first.counts.error).toBe(1);
    expect(Date.parse(second.ranAt)).toBeGreaterThanOrEqual(Date.parse(first.ranAt));
    expect(await (await call(`/api/workspaces/${workspace.id}/check`)).json()).toEqual(second);
  });

  it("runs again once a file changes, however it was written, and once it changes back", async () => {
    const workspace = await create("Changed");
    const reused = reuses();
    const write = (text: string) =>
      runInDurableObject(env.WORKSPACES.getByName(workspace.id), (instance) => instance.workspace.writeFile("/src/count.ts", text));
    await write("export const count: number = 1;\n");
    expect((await check(workspace.id)).counts.error).toBe(0);
    await write("export const count: number = 'many';\n");
    expect((await check(workspace.id)).counts.error).toBe(1);
    await write("export const count: number = 1;\n");
    expect((await check(workspace.id)).counts.error).toBe(0);
    expect(reused()).toEqual([false, false, false]);
  });

  it("runs again after a Check whose checker crashed", async () => {
    const workspace = await create("Crashed");
    await runInDurableObject(env.WORKSPACES.getByName(workspace.id), async (instance) => {
      const crashing = { get: () => ({ getEntrypoint: () => ({ check: () => Promise.reject(new Error("out of memory")) }) }) };
      Object.defineProperty(instance, "env", { value: { ...env, LOADER: crashing }, configurable: true, writable: true });
      expect((await instance.check()).problems).toEqual([expect.objectContaining({ message: "The Check of tsconfig.json crashed: out of memory" })]);
      Object.defineProperty(instance, "env", { value: env, configurable: true, writable: true });
      expect((await instance.check()).problems).toEqual([]);
    });
  });

  it("runs again once a Package's files change, although no Workspace file did", async () => {
    const workspace = await create("Packages changed");
    const reused = reuses();
    expect((await check(workspace.id)).counts.error).toBe(0);
    // As an install does, replacing the Package's row along with its files.
    await runInDurableObject(env.WORKSPACES.getByName(workspace.id), (_, state) => {
      state.storage.sql.exec("DELETE FROM workspace_package_files WHERE name = 'hono' AND path LIKE '%.d.ts'");
      state.storage.sql.exec("INSERT OR REPLACE INTO workspace_packages (name, version) VALUES ('hono', ?)", templateHono);
    });
    expect((await check(workspace.id)).counts.error).toBeGreaterThan(0);
    expect(reused()).toEqual([false, false]);
  });
});

describe("the Packages' digest", () => {
  it("follows what's installed, and reads each Package's files once", async () => {
    const workspace = await create("Digest");
    await runInDurableObject(env.WORKSPACES.getByName(workspace.id), async (_, state) => {
      const packages = new Packages(state.storage, env.PACKAGE_CACHE);
      const hono = await packages.digest();
      expect(await packages.digest()).toBe(hono);
      await packages.install(JSON.stringify({ dependencies: { "@fake/a": "1.0.0", hono: templateHono } }));
      const both = await packages.digest();
      expect(both).not.toBe(hono);
      // Its files aren't read again, so a change behind the install's back isn't seen.
      state.storage.sql.exec("UPDATE workspace_package_files SET content = 'x' WHERE name = 'hono'");
      expect(await packages.digest()).toBe(both);
      await packages.install(JSON.stringify({ dependencies: { "@fake/a": "1.0.0" } }));
      expect(await packages.digest()).not.toBe(both);
    });
  });

  it("is worked out for Packages installed before there was one", async () => {
    const workspace = await create("Old table");
    await runInDurableObject(env.WORKSPACES.getByName(workspace.id), async (_, state) => {
      const digest = await new Packages(state.storage, env.PACKAGE_CACHE).digest();
      state.storage.sql.exec("ALTER TABLE workspace_packages DROP COLUMN digest");
      expect(await new Packages(state.storage, env.PACKAGE_CACHE).digest()).toBe(digest);
    });
  });
});
