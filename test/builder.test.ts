import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { build, type FileSource, type Snapshot } from "../src/builder";
import { bundledStream, bundlerFiles, bundlingVersion, filesOf, snapshotFrom } from "../src/builder/bundling";
import { hashOf, nameOf, tailwindVersion } from "../src/builder/hash";
import { cachingBuilder, isolatedBuilder } from "../src/builder/isolated";
import { tooBigToBuild } from "../src/shared/build-report";
import builderWorker from "../src/generated/builder-worker.txt";
import { bundleTests } from "../src/builder/tests";
import testBundler from "../src/generated/test-bundler.txt";

/** A Worker's files, with `config` added to its wrangler.jsonc. */
const project = (source: string, config: Record<string, unknown> = {}) =>
  new Map([
    ["package.json", JSON.stringify({ name: "app", private: true, type: "module" })],
    ["wrangler.jsonc", JSON.stringify({ name: "app", main: "src/index.ts", compatibility_date: "2026-10-01", ...config })],
    ["src/index.ts", source],
  ]);

describe("build", () => {
  it("takes the compatibility settings and plain-text vars from wrangler.jsonc", async () => {
    const files = project('export default { fetch: () => new Response("hi") };');
    files.set(
      "wrangler.jsonc",
      `{
        // Comments are allowed.
        "name": "app",
        "main": "src/index.ts",
        "compatibility_date": "2026-09-01",
        "compatibility_flags": ["nodejs_compat"],
        "vars": { "GREETING": "Hello", "LIMITS": { "max": 3 } },
      }`,
    );
    expect(await build(files)).toMatchObject({
      ok: true,
      compatibilityDate: "2026-09-01",
      compatibilityFlags: ["nodejs_compat"],
      vars: { GREETING: "Hello" },
    });
  });

  it.each([
    ['{ "name": "app" "main": "src/index.ts" }', "wrangler.jsonc isn't valid JSON."],
    ["", "wrangler.jsonc isn't valid JSON."],
    ['["src/index.ts"]', "wrangler.jsonc isn't a JSON object."],
    ["null", "wrangler.jsonc isn't a JSON object."],
    ['{ "compatibility_flags": "nodejs_compat" }', 'compatibility_flags in wrangler.jsonc must be a list of names, such as ["nodejs_compat"].'],
    ['{ "main": "src/main.py" }', "main in wrangler.jsonc must be a JavaScript or TypeScript file."],
    ['{ "compatibility_date": 20261001 }', 'compatibility_date in wrangler.jsonc must be a date in quotes, such as "2026-10-01".'],
  ])("fails when wrangler.jsonc is %j, saying why, and so do the tests", async (text, message) => {
    const files = project('export default { fetch: () => new Response("hi") };').set("wrangler.jsonc", text);
    const errors = [{ message, file: "wrangler.jsonc", line: null, column: null }];
    expect(await build(files)).toMatchObject({ ok: false, errors });
    expect(await bundleTests(files, [], {})).toEqual({ ok: false, errors });
  });

  it("builds the entry point wrangler.jsonc names, trailing comma and all, whatever other files say", async () => {
    const files = new Map([
      ["package.json", '{ "name": "app" }'],
      ["wrangler.jsonc", '{ "main": "src/server/index.ts", "assets": null, }'],
      ["wrangler.json", '{ "main": "src/other.ts" }'],
      ["wrangler.toml", 'main = "src/other.ts"'],
      ["src/server/index.ts", 'export default { fetch: () => new Response("the app") };'],
      ["src/index.ts", 'export default { fetch: () => new Response("another") };'],
      ["src/other.ts", 'export default { fetch: () => new Response("another") };'],
    ]);
    const result = await build(files);
    if (!result.ok) throw new Error(JSON.stringify(result.errors));
    expect(result.modules[result.mainModule]).toContain("the app");
    expect(result.assetSettings).toEqual({ notFoundHandling: "none", runWorkerFirst: false });
  });

  it("gives the bundler only the settings the platform reads too", () => {
    // worker-bundler takes compatibilityFlags as well, and the platform doesn't.
    const settings = { main: "src/index.ts", compatibility_date: "2026-10-01", compatibility_flags: ["nodejs_compat"] };
    const files = bundlerFiles(project(""), { ...settings, compatibilityFlags: ["nodejs_als"], vars: {} });
    expect(JSON.parse(files["wrangler.jsonc"]!)).toEqual(settings);
  });

  it("fails when the output still imports a Package that isn't in the Workspace", async () => {
    const result = await build(
      project('import leftPad from "left-pad";\nexport default { fetch: () => new Response(leftPad("x", 3)) };'),
    );
    expect(result).toMatchObject({
      ok: false,
      errors: [{ message: 'bundle.js imports "left-pad", which isn\'t in the Workspace\'s Packages', file: null }],
      missingPackages: ["left-pad"],
    });
  });

  it("never installs a Package itself, even one package.json lists", async () => {
    // The fake registry has @fake/a, so the bundler's own installer would find it.
    const files = project('import { name } from "@fake/a";\nexport default { fetch: () => new Response(name) };');
    files.set("package.json", JSON.stringify({ name: "app", private: true, type: "module", dependencies: { "@fake/a": "1.0.0" } }));
    expect(await build(files)).toMatchObject({ ok: false, missingPackages: ["@fake/a"] });
  });

  it("builds a Package's Workers or browser code, never the Node build it lists first", async () => {
    const files = project('import { where } from "split";\nexport default { fetch: () => new Response(where) };');
    files.set(
      "node_modules/split/package.json",
      JSON.stringify({ name: "split", exports: { ".": { node: { import: "./node.js" }, browser: "./browser.js", default: "./node.js" } } }),
    );
    files.set("node_modules/split/node.js", 'export const where = "node";\n');
    files.set("node_modules/split/browser.js", 'export const where = "browser";\n');
    const result = await build(files);
    if (!result.ok) throw new Error(JSON.stringify(result.errors));
    expect(result.modules[result.mainModule]).toContain('"browser"');
    expect(result.modules[result.mainModule]).not.toContain('"node"');
  });

  // Before #116, a Worker with nodejs_compat, as both Templates set, was bundled for Node, where esbuild defines no
  // NODE_ENV, and a Worker alone without it wasn't minified, so esbuild defined "development".
  it.each([
    { app: "a Worker alone", nodejsCompat: true, frontEnd: false },
    { app: "a Worker alone without nodejs_compat", nodejsCompat: false, frontEnd: false },
    { app: "an app with a front end", nodejsCompat: true, frontEnd: true },
  ])("bundles only the production build of a Package that picks by NODE_ENV, for $app", async ({ nodejsCompat, frontEnd }) => {
    const files = project('import { which } from "picky";\nexport default { fetch: () => new Response(which) };', {
      ...(nodejsCompat && { compatibility_flags: ["nodejs_compat"] }),
    });
    if (frontEnd) {
      files.set("index.html", '<!doctype html><html><body><script type="module" src="/src/client.ts"></script></body></html>');
      files.set("src/client.ts", 'import { which } from "picky";\ndocument.body.append(which);\n');
    }
    // A Package that picks its build at run time, as React does, reading NODE_ENV each way Packages do.
    files.set("node_modules/picky/package.json", JSON.stringify({ name: "picky", main: "index.js" }));
    files.set(
      "node_modules/picky/index.js",
      [
        'if (process.env.NODE_ENV === "production" && global.process.env.NODE_ENV === "production" && globalThis.process.env.NODE_ENV === "production")',
        '  module.exports = require("./prod.js");',
        'else module.exports = require("./dev.js");',
      ].join("\n"),
    );
    files.set("node_modules/picky/prod.js", 'exports.which = "the production build";\n');
    files.set("node_modules/picky/dev.js", 'exports.which = "the development build";\n');
    const result = await build(files);
    if (!result.ok) throw new Error(JSON.stringify(result.errors));
    const worker = String(result.modules[result.mainModule]);
    expect(worker).toContain("the production build");
    expect(worker).not.toContain("the development build");
    // The front end runs the same build, so a page the server renders hydrates.
    for (const [path, code] of Object.entries(result.assets)) {
      if (path.endsWith(".js")) expect(code).not.toContain("the development build");
    }
  });

  it("allows the runtime's own modules", async () => {
    const result = await build(
      project(
        'import { DurableObject } from "cloudflare:workers";\nimport { Buffer } from "node:buffer";\nexport class A extends DurableObject {}\nexport default { fetch: () => new Response(Buffer.from("hi")) };',
      ),
    );
    expect(result.ok).toBe(true);
  });

  it("fails on bindings and triggers the platform doesn't have, saying so", async () => {
    const files = project('export default { fetch: () => new Response("hi") };', {
      kv_namespaces: [{ binding: "CACHE", id: "x" }],
      d1_databases: [{ binding: "DB", database_id: "x" }],
      r2_buckets: [{ binding: "FILES", bucket_name: "x" }],
      queues: { producers: [{ binding: "JOBS", queue: "x" }] },
      triggers: { crons: ["0 * * * *"] },
    });
    const result = await build(files);
    expect(result.ok).toBe(false);
    const messages = (result as { errors: { message: string; file: string | null }[] }).errors;
    expect(messages.map(({ message }) => message.split(":")[0])).toEqual([
      "kv_namespaces in wrangler.jsonc",
      "d1_databases in wrangler.jsonc",
      "r2_buckets in wrangler.jsonc",
      "queues in wrangler.jsonc",
      "triggers.crons in wrangler.jsonc",
    ]);
    expect(messages.every(({ message, file }) => message.includes("Durable Objects") && file === "wrangler.jsonc")).toBe(true);
  });

  it("fails on a Durable Object binding whose class the app doesn't export, or that's in another Worker", async () => {
    const files = project('export default { fetch: () => new Response("hi") };', {
      durable_objects: {
        bindings: [
          { name: "COUNTER", class_name: "Counter" },
          { name: "OTHER", class_name: "Other", script_name: "another-worker" },
        ],
      },
    });
    const result = await build(files);
    expect(result).toMatchObject({
      ok: false,
      errors: [
        { message: expect.stringContaining('OTHER\'s class is in another Worker ("another-worker")'), file: "wrangler.jsonc" },
        { message: expect.stringContaining('src/index.ts doesn\'t export the class "Counter"'), file: "wrangler.jsonc" },
      ],
    });
  });

  it("reports a malformed Durable Object binding rather than failing to build", async () => {
    for (const binding of [null, "COUNTER", { name: "__proto__", class_name: "Counter" }, { name: "COUNTER", class_name: "default" }]) {
      const files = project('import { DurableObject } from "cloudflare:workers";\nexport class Counter extends DurableObject {}\nexport default { fetch: () => new Response("hi") };', {
        durable_objects: { bindings: [binding] },
      });
      expect(await build(files)).toMatchObject({ ok: false, errors: [{ file: "wrangler.jsonc", message: expect.stringContaining("Durable Object binding") }] });
    }

    // Bindings that aren't a list, rather than a list of one.
    const files = project('export default { fetch: () => new Response("hi") };', { durable_objects: { bindings: { name: "COUNTER", class_name: "Counter" } } });
    expect(await build(files)).toMatchObject({ ok: false, errors: [{ file: "wrangler.jsonc", message: expect.stringContaining("durable_objects.bindings") }] });
  });

  it("records the Durable Object bindings of a Worker that exports their classes", async () => {
    const files = project('import { DurableObject } from "cloudflare:workers";\nexport class Counter extends DurableObject {}\nexport default { fetch: () => new Response("hi") };', {
      durable_objects: { bindings: [{ name: "COUNTER", class_name: "Counter" }] },
    });
    expect(await build(files)).toMatchObject({ ok: true, durableObjects: { COUNTER: "Counter" } });
  });

  it("reports a syntax error with its location", async () => {
    const result = await build(project("export default { fetch: () => new Response( };"));
    expect(result).toMatchObject({ ok: false, errors: [{ file: "src/index.ts", line: 1, column: 45 }] });
  });

  it("counts characters, not bytes, up to an error", async () => {
    const line = 'const a = "é—☕ 👋"; foo(;';
    const result = await build(project(line));
    expect(result).toMatchObject({ ok: false, errors: [{ file: "src/index.ts", line: 1, column: line.indexOf(";", 20) + 1 }] });
  });
});

describe("Builds in a Dynamic Worker (#87)", () => {
  // The hash as it was made before #87, from every file at once.
  const hashAtOnce = async (snapshot: Snapshot) => {
    const parts = [`tailwindcss ${tailwindVersion}`, `bundling ${bundlingVersion}`];
    for (const path of [...snapshot.keys()].sort()) parts.push(path, snapshot.get(path)!);
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(parts.join("\0")));
    return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  };

  it("hashes the files as before, a part at a time", async () => {
    const files = project('export const café = "naïve ☕";\n');
    // Past the megabyte at which the hash takes in a part, with text either side of it.
    files.set("node_modules/big/index.js", `// ${"é".repeat(700_000)}\n`);
    files.set("node_modules/big/index.d.ts", "export {};\n");
    files.set("src/z.ts", "export const z = 1;\n");
    expect(await hashOf(filesOf(files))).toBe(await hashAtOnce(files));
    expect(await hashOf(filesOf(new Map()))).toBe(await hashAtOnce(new Map()));
  });

  it("sends the files a bundle takes in, and no type declarations, source maps or Markdown", async () => {
    const files = project("export {};\n");
    files.set("src/notes.md", "# Kept\n");
    files.set("node_modules/a/index.js", 'export const a = "line one\\nline two";\n');
    files.set("node_modules/a/index.d.ts", "export declare const a: string;\n");
    files.set("node_modules/a/index.js.map", "{}");
    files.set("node_modules/a/README.md", "# Left behind\n");
    const sent = await snapshotFrom(bundledStream(filesOf(files)));
    expect([...sent.keys()].sort()).toEqual(["node_modules/a/index.js", "package.json", "src/index.ts", "src/notes.md", "wrangler.jsonc"]);
    expect(sent.get("node_modules/a/index.js")).toBe(files.get("node_modules/a/index.js"));
  });

  it("sends a file that isn't UTF-8 text as its bytes, and hashes them (#110)", async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0x0a]);
    const files = new Map<string, string | Uint8Array>([...project("export {};\n"), ["public/logo.png", png]]);
    const sent = await snapshotFrom(bundledStream(filesOf(files)));
    expect(sent.get("public/logo.png")).toEqual(png);
    expect(sent.get("src/index.ts")).toBe("export {};\n");
    // Both bytes read as the same text, U+FFFD.
    const changed = new Map(files).set("public/logo.png", png.with(5, 0xfe));
    expect(await hashOf(filesOf(changed))).not.toBe(await hashOf(filesOf(files)));
  });

  it("starts esbuild's Go runtime with GOGC=25 in the Builder and the Test bundler, to lower its peak memory", () => {
    for (const packed of [builderWorker, testBundler]) expect(packed.split('this.env={GOGC:"25"}')).toHaveLength(2);
  });

  it("hands esbuild's Go program its messages without a timer for each, in the Builder and the Test bundler", () => {
    for (const packed of [builderWorker, testBundler]) {
      expect(packed.match(/postMessage:[\w$]+=>setTimeout\(/g)).toBeNull();
      expect(packed.match(/postMessage:[\w$]+=>deliverSoon\(/g)).toHaveLength(1);
    }
  });

  it("makes Builds asked for at once in the one Builder, a failing one among them", async () => {
    const source = (n: number) => project(`export default { fetch: () => new Response("app ${n}") };`);
    const broken = project("export default { fetch: () => new Response( };");
    const builds = [source(1), broken, source(2), source(3)].map((files) => isolatedBuilder(env.LOADER).build(filesOf(files)));
    const results = (await Promise.all(builds)).map(({ result }) => result);
    expect(results.map(({ ok }) => ok)).toEqual([true, false, true, true]);
    expect([results[0], results[2], results[3]]).toEqual([await build(source(1)), await build(source(2)), await build(source(3))]);
  });

  it("makes the same Build as one made in this isolate", async () => {
    const files = project('import { where } from "split";\nexport default { fetch: () => new Response(where) };');
    files.set("node_modules/split/package.json", JSON.stringify({ name: "split", exports: { ".": "./index.js" } }));
    files.set("node_modules/split/index.js", 'export const where = "here";\n');
    files.set("node_modules/split/index.d.ts", "export declare const where: string;\n");
    const { result, cached, wasmMemoryBytes } = await isolatedBuilder(env.LOADER).build(filesOf(files));
    expect(cached).toBe(false);
    expect(result).toEqual(await build(files));
    expect(result.hash).toBe(await hashAtOnce(files));
    expect(wasmMemoryBytes.esbuild).toBeGreaterThan(0);
  });

  it("names files apart that a NUL character would make read the same", async () => {
    const one = new Map([["src/a.ts", "// a\0src/b.ts\0export const b: number = 'x';"]]);
    const two = new Map([["src/a.ts", "// a"], ["src/b.ts", "export const b: number = 'x';"]]);
    expect(await hashOf(filesOf(one))).toBe(await hashOf(filesOf(two)));
    expect(await nameOf(filesOf(one))).not.toBe(await nameOf(filesOf(two)));
    // Bytes, and text that spells the same bytes in base64.
    const bytes = new Map([["public/a", new Uint8Array([0xff, 0xfe])]]);
    expect(await nameOf(filesOf(bytes))).not.toBe(await nameOf(filesOf(new Map([["public/a", "//4="]]))));
    expect(await nameOf(filesOf(bytes))).not.toBe(await nameOf(filesOf(new Map([["public/a", new Uint8Array([0xff, 0xfd])]]))));
  });

  it("knows the hash of the inputs it built last without reading the files again", async () => {
    let reads = 0;
    const source = (files: ReadonlyMap<string, string>): FileSource => ({ ...filesOf(files), read: (path) => (reads++, files.get(path)) });
    const files = project("export {};\n");
    const builder = cachingBuilder(async (_, hash) => ({
      result: { ok: false, hash, errors: [], warnings: [], missingPackages: [] },
      wasmMemoryBytes: {},
    }));
    const first = await builder.build(source(files), "one");
    expect(reads).toBe(files.size);
    expect(await builder.build(source(files), "one")).toMatchObject({ cached: true, result: { hash: first.result.hash } });
    expect(reads).toBe(files.size);
    // Other inputs, or none named, are read.
    const changed = new Map(files).set("src/index.ts", "export const changed = 1;\n");
    expect((await builder.build(source(changed), "two")).result.hash).not.toBe(first.result.hash);
    expect((await builder.build(source(files))).result.hash).toBe(first.result.hash);
    expect(reads).toBe(files.size * 3);
  });

  it("gets more than an RPC call's 32 MiB of files to the Builder", async () => {
    const files = project('export default { fetch: () => new Response("hi") };');
    for (let i = 0; i < 40; i++) files.set(`node_modules/big/part${i}.js`, `export const part = "${String(i % 10).repeat(1_000_000)}";\n`);
    const { result } = await isolatedBuilder(env.LOADER).build(filesOf(files));
    expect(result).toMatchObject({ ok: true });
  });

  it("reports a Builder that fails, or never answers, as a failed Build", async () => {
    const broken = {
      get: () => {
        throw new Error("Worker exceeded memory limit.");
      },
    } as unknown as WorkerLoader;
    const files = filesOf(project("export {};\n"));
    const builder = isolatedBuilder(broken);
    expect(await builder.build(files)).toMatchObject({
      cached: false,
      result: { ok: false, errors: [{ message: tooBigToBuild, file: null, line: null, column: null }] },
    });

    const silent = { get: () => ({ getEntrypoint: () => ({ build: () => new Promise(() => {}) }) }) } as unknown as WorkerLoader;
    // Real timers: this isolate runs the platform's Durable Objects too.
    expect((await isolatedBuilder(silent, 100).build(files)).result).toMatchObject({
      ok: false,
      errors: [{ message: "The Build couldn't run: it took more than 0.1 seconds." }],
    });
  });

  it("tries once more after a Builder goes over its memory limit, which another Workspace's Build can cause, before saying the app is too big", async () => {
    const failures = [new Error("Worker exceeded memory limit.")];
    let made = 0;
    const builder = cachingBuilder(async (_, hash) => {
      made++;
      const failure = failures.shift();
      if (failure) throw failure;
      return { result: { ok: false, hash, errors: [], warnings: [], missingPackages: [] }, wasmMemoryBytes: {} };
    });
    expect((await builder.build(filesOf(project("export {};\n")))).result).toMatchObject({ errors: [] });
    expect(made).toBe(2);

    // Only memory: anything else fails at once.
    failures.push(new Error("Network connection lost."));
    expect((await builder.build(filesOf(project("export { a };\n")))).result).toMatchObject({
      errors: [{ message: "The Build couldn't run: Network connection lost.", file: null, line: null, column: null }],
    });
    expect(made).toBe(3);
  });

  describe("after an app was too big to build (#218)", () => {
    /** A Builder that goes over its memory limit until told to stop, with a clock of its own. */
    const tooBigBuilder = () => {
      const state = { made: 0, now: 0, fits: false };
      const builder = cachingBuilder(
        async (_, hash) => {
          state.made++;
          if (!state.fits) throw new Error("Worker exceeded memory limit.");
          return { result: { ok: false, hash, errors: [], warnings: [], missingPackages: [] }, wasmMemoryBytes: {} };
        },
        () => state.now,
      );
      return { state, builder };
    };
    const [app, edited] = [filesOf(project("export {};\n")), filesOf(project("export { a };\n"))];
    const tooBig = { ok: false, errors: [{ message: tooBigToBuild, file: null, line: null, column: null }] };

    it("says so again for the same files without making the Build, for ten minutes", async () => {
      const { state, builder } = tooBigBuilder();
      expect(await builder.build(app, "app")).toMatchObject({ cached: false, result: tooBig });
      expect(state.made).toBe(2);
      state.now = 10 * 60_000 - 1;
      expect(await builder.build(app, "app")).toMatchObject({ cached: true, result: tooBig });
      expect(state.made).toBe(2);
      state.now += 1;
      expect(await builder.build(app, "app")).toMatchObject({ cached: false, result: tooBig });
      expect(state.made).toBe(4);
    });

    it("makes it once a file changes", async () => {
      const { state, builder } = tooBigBuilder();
      await builder.build(app, "app");
      state.fits = true;
      expect(await builder.build(edited, "edited")).toMatchObject({ cached: false, result: { errors: [] } });
      expect(state.made).toBe(3);
    });

    it("makes it when asked again, and keeps it if it fits this time", async () => {
      const { state, builder } = tooBigBuilder();
      await builder.build(app, "app");
      expect(await builder.build(app, "app", { again: true })).toMatchObject({ cached: false, result: tooBig });
      expect(state.made).toBe(4);
      state.fits = true;
      expect(await builder.build(app, "app", { again: true })).toMatchObject({ cached: false, result: { errors: [] } });
      expect(await builder.build(app, "app")).toMatchObject({ cached: true, result: { errors: [] } });
      expect(state.made).toBe(5);
    });

    it("forgets it once the app has built, though that Build is no longer kept", async () => {
      const { state, builder } = tooBigBuilder();
      await builder.build(app, "app");
      state.fits = true;
      await builder.build(app, "app", { again: true });
      // Enough others that the Build isn't kept, as in a Turn that's then undone.
      for (let i = 0; i < 4; i++) await builder.build(filesOf(project(`export const n = ${i};\n`)), `other ${i}`);
      expect(await builder.build(app, "app")).toMatchObject({ cached: false, result: { errors: [] } });
    });

    it("makes it when it failed for another reason, which the next try may not meet", async () => {
      let made = 0;
      const builder = cachingBuilder(async () => {
        made++;
        throw new Error("Network connection lost.");
      });
      await builder.build(app, "app");
      expect(await builder.build(app, "app")).toMatchObject({ cached: false });
      expect(made).toBe(2);
    });
  });

  it("keeps the Builds it made, and reuses them without esbuild", async () => {
    let made = 0;
    const builder = cachingBuilder(async (_, hash) => {
      made++;
      return { result: { ok: false, hash, errors: [], warnings: [], missingPackages: [] }, wasmMemoryBytes: { esbuild: 1 } };
    });
    const [one, two] = [filesOf(project("export {};\n")), filesOf(project("export { a };\n"))];
    const first = await builder.build(one);
    expect(await builder.build(two)).toMatchObject({ cached: false });
    // Going back and forth between two versions.
    expect(await builder.build(one)).toMatchObject({ cached: true, result: { hash: first.result.hash }, wasmMemoryBytes: {} });
    expect(await builder.build(two)).toMatchObject({ cached: true });
    expect(made).toBe(2);
  });
});
