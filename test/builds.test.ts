import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { Builder } from "../src/builder";
import { cachingBuilder, isolatedBuilder } from "../src/builder/isolated";
import { tooBigToBuild, type BuildReport } from "../src/shared/build-report";
import { templateHono } from "./fixtures/template-packages";
import type { CheckReport } from "../src/shared/check-report";
import { build, call, create, save, waitFor } from "./helpers/api";

// Builds, through the platform's API. The Builder runs in a Dynamic Worker
// (ADR 0010), with the Packages the fake registry serves.

const worker = (body: string) => `${body}\nexport default { fetch: () => new Response("hi") };\n`;

describe("Builds", () => {
  it("has no report before the first Build", async () => {
    const workspace = await create("Unbuilt");
    expect(await (await call(`/api/workspaces/${workspace.id}/build`)).json()).toBeNull();
  });

  it("builds a fresh Workspace made from the Worker Template, reuses the Build for the same inputs, and keeps the report", async () => {
    const workspace = await create("Built");
    const first = await build(workspace.id);
    expect(first).toMatchObject({ ok: true, cached: false, errors: [] });
    const second = await build(workspace.id);
    expect(second).toMatchObject({ ok: true, cached: true, hash: first.hash });
    expect(await (await call(`/api/workspaces/${workspace.id}/build`)).json()).toEqual(second);

    // New inputs make a new Build. The save starts one itself, within a second
    // (the Agents SDK rounds a schedule down to the second), so wait for it
    // rather than race it: the next Build reuses it.
    await save(workspace.id, "src/notes.ts", "export const notes = 1;\n");
    const saved = await waitFor(
      async () => (await call(`/api/workspaces/${workspace.id}/build`)).json<BuildReport>(),
      (latest) => latest.hash !== first.hash,
    );
    expect(saved).toMatchObject({ ok: true, cached: false });
    expect(await build(workspace.id)).toMatchObject({ ok: true, cached: true, hash: saved.hash });
  });

  it("says an app is too big once for the same files, and builds it when the Developer tries again (#218)", async () => {
    const workspace = await create("Too big");
    let made = 0;
    let fits = false;
    await runInDurableObject(env.WORKSPACES.getByName(workspace.id), (instance) => {
      const real = isolatedBuilder(env.LOADER);
      (instance as unknown as { builder: Builder }).builder = cachingBuilder(async (files) => {
        made++;
        if (!fits) throw new Error("Worker exceeded memory limit.");
        return real.build(files);
      });
    });
    const tooBig = { ok: false, errors: [{ message: tooBigToBuild }] };
    expect(await build(workspace.id)).toMatchObject({ ...tooBig, cached: false });
    fits = true;
    // As the page does by itself, on opening and after a save's own Build.
    expect(await build(workspace.id)).toMatchObject({ ...tooBig, cached: true });
    expect(made).toBe(2);
    const again = await call(`/api/workspaces/${workspace.id}/build`, { method: "POST", body: { again: true } });
    expect(await again.json()).toMatchObject({ ok: true, cached: false });
    expect(await build(workspace.id)).toMatchObject({ ok: true, cached: true });
    expect(made).toBe(3);
  });

  it("goes ahead when the Check has errors", async () => {
    const workspace = await create("Type error");
    await save(workspace.id, "src/count.ts", 'export const count: number = "many";\n');
    const check = await (await call(`/api/workspaces/${workspace.id}/check`, { method: "POST" })).json<CheckReport>();
    expect(check.counts.error).toBe(1);
    expect(await build(workspace.id)).toMatchObject({ ok: true });
  });

  it("fails when the output still imports a package that isn't installed, naming it", async () => {
    const workspace = await create("Missing package");
    await save(workspace.id, "src/index.ts", worker('import leftPad from "left-pad";\nconsole.log(leftPad);'));
    expect(await build(workspace.id)).toMatchObject({
      ok: false,
      errors: [{ message: 'bundle.js imports "left-pad", which isn\'t in the Workspace\'s Packages' }],
    });
  });

  it("installs Packages first when package.json changed without a save, as Think's tools change it", async () => {
    const workspace = await create("Tools");
    await runInDurableObject(env.WORKSPACES.getByName(workspace.id), async (instance) => {
      const manifest = { name: "app", private: true, type: "module", dependencies: { "@fake/a": "1.0.0", hono: templateHono } };
      await instance.workspace.writeFile("/package.json", JSON.stringify(manifest));
      await instance.workspace.writeFile("/src/index.ts", worker('import { name } from "@fake/a";\nconsole.log(name);'));
    });
    expect(await build(workspace.id)).toMatchObject({ ok: true, errors: [] });
  });
});
