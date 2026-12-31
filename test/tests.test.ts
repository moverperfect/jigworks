import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { countProblems, summariseTests, testProblems } from "../client/src/problems";
import { describeBuild, describeCheck, describeTests } from "../src/agent";
import { filesOf } from "../src/builder/bundling";
import { bundleTests, type TestBundle } from "../src/builder/tests";
import { testReportWithin, type TestFileReport, type TestReport } from "../src/shared/test-report";
import { bundleTestsInDynamicWorker, isTestFile, testInDynamicWorkers, vitestModule } from "../src/tester";
import { call, create } from "./helpers/api";

// Tests a Workspace's own tests: they run in Dynamic Workers on a runner
// built from vitest's parts (ADR 0017).

const workspace = (files: Record<string, string>) =>
  new Map(
    Object.entries({
      "package.json": JSON.stringify({ name: "app", private: true, type: "module" }),
      "wrangler.jsonc": '{ "name": "app", "main": "src/index.ts", "compatibility_date": "2026-10-01" }',
      "src/index.ts": "export const add = (a: number, b: number) => a + b;\n",
      ...files,
    }),
  );

/** Bundles and runs a Workspace's tests, and reports each file. */
async function run(files: Record<string, string>): Promise<TestFileReport[]> {
  const snapshot = workspace(files);
  const testFiles = [...snapshot.keys()].filter(isTestFile).sort();
  const bundle = await bundleTests(snapshot, testFiles, { vitest: vitestModule });
  if (!bundle.ok) throw new Error(`The tests didn't bundle: ${JSON.stringify(bundle.errors)}`);
  return testInDynamicWorkers(env.LOADER, bundle as TestBundle, testFiles);
}

const only = async (files: Record<string, string>) => (await run(files))[0]!;

describe("the Tester", () => {
  it("runs describe, it and expect, and says which tests passed and which failed, why, and where", async () => {
    const report = await only({
      "src/index.test.ts": [
        'import { describe, expect, it } from "vitest";',
        'import { add } from "./index";',
        "",
        'describe("add", () => {',
        '  it("adds", () => {',
        "    expect(add(1, 2)).toBe(3);",
        "  });",
        "",
        '  it("adds wrongly", () => {',
        "    expect(add(1, 2)).toEqual(4);",
        "  });",
        "});",
        "",
        'it.skip("is skipped", () => {});',
        'it.todo("is to do");',
        "",
      ].join("\n"),
    });
    expect(report.errors).toEqual([]);
    expect(report.tests).toEqual([
      { name: ["add", "adds"], state: "passed", line: 5, failure: null },
      {
        name: ["add", "adds wrongly"],
        state: "failed",
        line: 9,
        failure: {
          message: "AssertionError: expected 3 to deeply equal 4",
          diff: expect.stringContaining("- 4\n+ 3"),
          file: "src/index.test.ts",
          line: 10,
          column: expect.any(Number),
        },
      },
      { name: ["is skipped"], state: "skipped", line: 14, failure: null },
      { name: ["is to do"], state: "todo", line: 15, failure: null },
    ]);
  });

  it("has vi.fn, vi.spyOn, hooks and fake timers", async () => {
    const report = await only({
      "src/vi.test.ts": [
        'import { afterEach, beforeEach, expect, it, vi } from "vitest";',
        "",
        "const calls: string[] = [];",
        'beforeEach(() => calls.push("before"));',
        "afterEach(() => {",
        "  vi.useRealTimers();",
        "  vi.restoreAllMocks();",
        "});",
        "",
        'it("records calls", () => {',
        "  const greet = vi.fn((name: string) => `Hi ${name}`);",
        '  expect(greet("Ada")).toBe("Hi Ada");',
        '  expect(greet).toHaveBeenCalledWith("Ada");',
        '  expect(calls).toEqual(["before"]);',
        "});",
        "",
        'it("spies on a method", () => {',
        '  const notes = { list: () => ["real"] };',
        '  vi.spyOn(notes, "list").mockReturnValue(["fake"]);',
        '  expect(notes.list()).toEqual(["fake"]);',
        "  expect(notes.list).toHaveBeenCalledTimes(1);",
        "});",
        "",
        'it("moves time on", async () => {',
        "  vi.useFakeTimers();",
        '  vi.setSystemTime(new Date("2030-01-01T00:00:00Z"));',
        "  const done = vi.fn();",
        "  setTimeout(done, 10_000);",
        "  vi.advanceTimersByTime(9_999);",
        "  expect(done).not.toHaveBeenCalled();",
        "  vi.advanceTimersByTime(1);",
        "  expect(done).toHaveBeenCalledOnce();",
        '  expect(new Date().toISOString()).toBe("2030-01-01T00:00:10.000Z");',
        "  let resolved = false;",
        "  new Promise((resolve) => setTimeout(resolve, 500)).then(() => (resolved = true));",
        "  await vi.runAllTimersAsync();",
        "  expect(resolved).toBe(true);",
        "});",
        "",
        'it("runs thousands of timers, and clears a real one set before", async () => {',
        "  const real = vi.fn();",
        "  const timer = setTimeout(real, 20);",
        "  vi.useFakeTimers();",
        "  clearTimeout(timer);",
        "  let left = 5_000;",
        "  const next = () => void (--left > 0 && setTimeout(next, 1));",
        "  setTimeout(next, 1);",
        "  vi.runAllTimers();",
        "  expect(left).toBe(0);",
        "  vi.useRealTimers();",
        "  await new Promise((resolve) => setTimeout(resolve, 50));",
        "  expect(real).not.toHaveBeenCalled();",
        "});",
        "",
        'it("waits for real time with the timers back", async () => {',
        "  await new Promise((resolve) => setTimeout(resolve, 5));",
        "  expect(vi.isFakeTimers()).toBe(false);",
        "});",
        "",
      ].join("\n"),
    });
    expect(report.errors).toEqual([]);
    expect(report.tests.map(({ name, state, failure }) => [name[0], state, failure?.message])).toEqual([
      ["records calls", "passed", undefined],
      ["spies on a method", "passed", undefined],
      ["moves time on", "passed", undefined],
      ["runs thousands of timers, and clears a real one set before", "passed", undefined],
      ["waits for real time with the timers back", "passed", undefined],
    ]);
  });

  it("counts a test's assertions afresh for each repeat, with the test's own expect too", async () => {
    const report = await only({
      "src/repeats.test.ts": [
        'import { it } from "vitest";',
        'it("asserts once", { repeats: 2 }, ({ expect }) => {',
        "  expect.assertions(1);",
        "  expect(1).toBe(1);",
        "});",
        "",
      ].join("\n"),
    });
    expect(report.tests.map(({ state, failure }) => [state, failure?.message])).toEqual([["passed", undefined]]);
  });

  it("fails vi.mock and snapshots with a clear message that they aren't supported", async () => {
    const [mocked, snapshot] = await run({
      "src/a-mock.test.ts": [
        'import { expect, it, vi } from "vitest";',
        'vi.mock("./index", () => ({ add: () => 0 }));',
        'it("adds", () => expect(1).toBe(1));',
        "",
      ].join("\n"),
      "src/b-snapshot.test.ts": [
        'import { expect, it } from "vitest";',
        'it("matches", () => expect({ a: 1 }).toMatchSnapshot());',
        'it("matches inline", () => expect("text").toMatchInlineSnapshot());',
        'it("serialises", () => expect.addSnapshotSerializer({}));',
        "",
      ].join("\n"),
    });
    expect(mocked!.errors).toEqual([
      expect.objectContaining({
        message: expect.stringMatching(/^Replacing modules \(vi\.mock and its kin\) isn't supported here\. Pass a fake in/),
        file: "src/a-mock.test.ts",
        line: 2,
      }),
    ]);
    expect(snapshot!.tests.map(({ state, failure }) => [state, failure?.message, failure?.line])).toEqual([
      ["failed", "toMatchSnapshot isn't supported here. There's nowhere to keep snapshots. Compare with toEqual, toContain or toMatch instead.", 2],
      ["failed", expect.stringMatching(/^toMatchInlineSnapshot isn't supported here\. There's nowhere to keep snapshots/), 3],
      ["failed", expect.stringMatching(/^expect\.addSnapshotSerializer isn't supported here/), 4],
    ]);
  });

  it("runs each file in a fresh isolate, and keeps what the tests logged", async () => {
    const counter = [
      'import { expect, it } from "vitest";',
      'import { count } from "./counter";',
      'it("counts from one", () => {',
      '  console.log("counted", { to: count() });',
      "  expect(count()).toBe(2);",
      "});",
      "",
    ].join("\n");
    const reports = await run({
      "src/counter.ts": "let calls = 0;\nexport const count = () => ++calls;\n",
      "src/one.test.ts": counter,
      "src/two.test.ts": counter,
    });
    expect(reports.map(({ file, tests, console }) => [file, tests[0]!.state, console])).toEqual([
      ["src/one.test.ts", "passed", ["log: counted { to: 1 }"]],
      ["src/two.test.ts", "passed", ["log: counted { to: 1 }"]],
    ]);
  });

  // Local workerd doesn't enforce CPU limits, and runs every isolate on one
  // thread, so a test that never yields can't be tried here.
  it("reports a file that throws as it loads, and a test that never ends, without losing the others", async () => {
    const reports = await run({
      "src/a.test.ts": 'import { it } from "vitest";\nthrow new Error("broken at the top");\nit("never runs", () => {});\n',
      "src/b.test.ts": 'import { it } from "vitest";\nit("waits", () => new Promise(() => {}), 50);\n',
      "src/c.test.ts": 'import { expect, it } from "vitest";\nit("passes", () => expect(true).toBe(true));\n',
    });
    expect(reports[0]!.errors).toEqual([expect.objectContaining({ message: "broken at the top", file: "src/a.test.ts", line: 2 })]);
    expect(reports[1]!.tests).toEqual([
      expect.objectContaining({ state: "failed", failure: expect.objectContaining({ message: expect.stringContaining("Test timed out in 50ms") }) }),
    ]);
    expect(reports[2]!.tests).toEqual([expect.objectContaining({ state: "passed" })]);
  });

  it("has each, only and a fetch that tests can replace", async () => {
    const report = await only({
      "src/more.test.ts": [
        'import { describe, expect, it, vi } from "vitest";',
        "",
        'describe("each", () => {',
        '  it.each([[1, 2], [2, 4]])("doubles %i", (n, doubled) => expect(n * 2).toBe(doubled));',
        "});",
        "",
        'describe.only("only", () => {',
        '  it("fetches a fake", async () => {',
        '    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("faked"));',
        '    expect(await (await fetch("https://example.com/")).text()).toBe("faked");',
        "  });",
        "});",
        "",
      ].join("\n"),
    });
    expect(report.tests.map(({ name, state }) => [name.join(" > "), state])).toEqual([
      ["each > doubles 1", "skipped"],
      ["each > doubles 2", "skipped"],
      ["only > fetches a fake", "passed"],
    ]);
  });

  it("reports a file whose Worker won't start, such as for a compatibility flag workerd doesn't know", async () => {
    const report = await only({
      "wrangler.jsonc": '{ "name": "app", "compatibility_date": "2026-10-01", "compatibility_flags": ["no_such_flag"] }',
      "src/index.test.ts": 'import { it } from "vitest";\nit("runs", () => {});\n',
    });
    expect(report.errors).toEqual([expect.objectContaining({ message: expect.stringContaining("no_such_flag") })]);
  });

  it("can't reach the network", async () => {
    const report = await only({
      "src/fetch.test.ts": [
        'import { expect, it } from "vitest";',
        'it("fetches", async () => {',
        '  await expect(fetch("https://example.com/")).rejects.toThrow();',
        "});",
        "",
      ].join("\n"),
    });
    expect(report.tests[0]!.state).toBe("passed");
  });
});

describe("a Workspace's tests", () => {
  it("run from the API, where the latest run of them all is kept, starting with the Worker Template's", async () => {
    const workspace = await create("Tested");
    expect(await (await call(`/api/workspaces/${workspace.id}/tests`)).json()).toBeNull();
    const response = await call(`/api/workspaces/${workspace.id}/tests`, { method: "POST" });
    expect(response.status).toBe(200);
    const report = await response.json<TestReport>();
    expect(report).toMatchObject({
      bundleErrors: [],
      counts: { passed: 1, failed: 0, skipped: 0, todo: 0 },
      files: [{ file: "src/index.test.ts", tests: [{ name: ["the app", "greets by name"], state: "passed", line: 8 }], errors: [] }],
    });
    expect(await (await call(`/api/workspaces/${workspace.id}/tests`)).json()).toEqual(report);
  });

  it("keep the run that read the files last, whichever finishes last", async () => {
    const workspace = await create("Overlapping runs");
    // One stub, so the calls arrive in order.
    const stub = env.WORKSPACES.getByName(workspace.id);
    const save = (text: string) => stub.writeFile("src/index.test.ts", text);
    await save('import { it } from "vitest";\nit("is slow", () => new Promise((resolve) => setTimeout(resolve, 1_500)));\n');
    const slow = stub.runTests();
    // The save waits for the slow run to read the files, and the quick run for the save.
    const saved = save('import { it } from "vitest";\nit("is quick", () => {});\n');
    const quick = await stub.runTests();
    expect((await saved).ok).toBe(true);
    expect((await slow).files[0]!.tests[0]!.name).toEqual(["is slow"]);
    const kept = await (await call(`/api/workspaces/${workspace.id}/tests`)).json<TestReport>();
    expect(kept.files[0]!.tests[0]!.name).toEqual(["is quick"]);
    expect(kept.ranAt).toBe(quick.ranAt);
  });

  describe("at the end of a Turn", () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    /** A Workspace, how a Turn's end runs its tests, and whether each run since was reused, from the log. */
    const app = async (name: string) => {
      const { id } = await create(name);
      const stub = env.WORKSPACES.getByName(id);
      const logged = vi.spyOn(console, "log");
      const reused = () =>
        logged.mock.calls
          .map(([line]) => String(line))
          .filter((line) => line.startsWith('{"event":"test",') && line.includes(id))
          .map((line) => (JSON.parse(line) as { reused: boolean }).reused);
      const save = (path: string, text: string) => runInDurableObject(stub, (instance) => instance.workspace.writeFile(`/${path}`, text));
      return { id, stub, reused, save, endOfTurn: () => stub.runTests("turn") };
    };

    it("aren't run again when nothing has changed since every one passed", async () => {
      const { id, reused, endOfTurn } = await app("Unchanged");
      const first = await endOfTurn();
      expect(first.counts).toMatchObject({ passed: 1, failed: 0 });
      // The same report, with the time the tests last ran.
      expect(await endOfTurn()).toEqual(first);
      expect(await (await call(`/api/workspaces/${id}/tests`)).json()).toEqual(first);
      expect(reused()).toEqual([false, true]);
    });

    it("aren't run again after the Agent ran them all, but run whenever the Developer or the Agent asks", async () => {
      const { stub, reused, endOfTurn } = await app("Asked for");
      await stub.runTests("agent");
      await endOfTurn();
      await stub.runTests("developer");
      await stub.runTests("agent");
      expect(reused()).toEqual([false, true, false, false]);
    });

    it("run again once a file changes, however it was written, or a Package's files do", async () => {
      const { stub, reused, save, endOfTurn } = await app("Changed");
      await endOfTurn();
      await save("src/greeting.ts", "export const greeting = 1;\n");
      await endOfTurn();
      await endOfTurn();
      // As an install does, replacing the Package's row along with its files.
      await runInDurableObject(stub, (_, state) => {
        state.storage.sql.exec("UPDATE workspace_package_files SET content = content || ' ' WHERE name = 'hono' AND path = 'package.json'");
        state.storage.sql.exec("INSERT OR REPLACE INTO workspace_packages (name, version) VALUES ('hono', '4.13.19')");
      });
      await endOfTurn();
      expect(reused()).toEqual([false, false, true, false]);
    });

    it("run again after a run that failed, or didn't bundle", async () => {
      const { reused, save, endOfTurn } = await app("Failing");
      await save("src/fails.test.ts", 'import { expect, it } from "vitest";\nit("fails", () => expect(1).toBe(2));\n');
      expect((await endOfTurn()).counts.failed).toBe(1);
      expect((await endOfTurn()).counts.failed).toBe(1);
      await save("src/fails.test.ts", 'import "./missing";\n');
      expect((await endOfTurn()).bundleErrors).not.toEqual([]);
      expect((await endOfTurn()).bundleErrors).not.toEqual([]);
      expect(reused()).toEqual([false, false, false, false]);
    });

    it("run again after a run of some of the files, and after one that was cut off", async () => {
      const { stub, reused, endOfTurn } = await app("Cut off");
      await endOfTurn();
      await stub.runTests("agent", ["src/index.test.ts"]);
      await endOfTurn();
      expect(reused()).toEqual([false, false, false]);
      // Stopped as it installs, and once it has read the files, as when the Workspace restarts, so it reports nothing.
      for (const step of ["install", "withPackages"]) {
        await runInDurableObject(stub, async (instance) => {
          const stopping = instance as unknown as Record<string, unknown>;
          stopping[step] = () => {
            throw new Error("cut off");
          };
          await expect(instance.runTests("developer")).rejects.toThrow("cut off");
          delete stopping[step];
        });
        await endOfTurn();
      }
      expect(reused()).toEqual([false, false, false, false, false]);
    });

    it("run again after a deploy that changed the Tester or the platform's vitest types", async () => {
      const { stub, reused, endOfTurn } = await app("Deployed");
      await endOfTurn();
      for (const [part, before] of [[/ tester-\w+/, " tester-before"], [/( tester-\w+) \w+/, "$1 before"]] as const) {
        await runInDurableObject(stub, (_, { storage }) => {
          storage.kv.put("test:inputs", storage.kv.get<string>("test:inputs")!.replace(part, before));
        });
        await endOfTurn();
      }
      expect(reused()).toEqual([false, false, false]);
    });

    it("aren't run again for a skipped test, which nothing would change", async () => {
      const { reused, save, endOfTurn } = await app("Skipped");
      await save("src/later.test.ts", 'import { it } from "vitest";\nit.skip("later", () => {});\n');
      expect((await endOfTurn()).counts).toMatchObject({ passed: 1, skipped: 1 });
      await endOfTurn();
      expect(reused()).toEqual([false, true]);
    });

    it("run again when an older run passes while a newer one is still going", async () => {
      const { stub, reused, save, endOfTurn } = await app("Overlapping");
      await save("src/index.test.ts", 'import { it } from "vitest";\nit("passes", () => new Promise((resolve) => setTimeout(resolve, 300)));\n');
      const older = stub.runTests("developer");
      const newer = stub.runTests("agent", ["src/index.test.ts"]);
      await older;
      await newer;
      await endOfTurn();
      expect(reused()).toEqual([false, false, false]);
    });
  });

  it("keep a run too large to keep whole, without the passing tests' detail but with every count", async () => {
    const workspace = await create("Many failures");
    // About 2.4 MB of failures, more than a stored report can hold.
    const failing = [
      'import { it } from "vitest";',
      'it.each(Array.from({ length: 1_200 }, (_, n) => n))("fails %i", () => {',
      '  throw new Error("x".repeat(1_990));',
      "});",
      'it("passes", () => {});',
      "",
    ].join("\n");
    await call(`/api/workspaces/${workspace.id}/files/src/index.test.ts`, { method: "PUT", text: failing });
    const response = await call(`/api/workspaces/${workspace.id}/tests`, { method: "POST" });
    expect(response.status).toBe(200);
    expect((await response.json<TestReport>()).counts).toEqual({ passed: 1, failed: 1_200, skipped: 0, todo: 0 });
    const kept = await (await call(`/api/workspaces/${workspace.id}/tests`)).json<TestReport>();
    expect(kept.counts).toEqual({ passed: 1, failed: 1_200, skipped: 0, todo: 0 });
    expect(JSON.stringify(kept).length).toBeLessThanOrEqual(1_000_000);
  });

  it("report why they couldn't be bundled, and nothing when there are none", async () => {
    const workspace = await create("Untestable");
    const save = (path: string, text: string) => call(`/api/workspaces/${workspace.id}/files/${path}`, { method: "PUT", text });
    await save("src/index.test.ts", 'import { it } from "vitest";\nimport { gone } from "@fake/missing";\nit("x", () => gone());\n');
    const failed = await (await call(`/api/workspaces/${workspace.id}/tests`, { method: "POST" })).json<TestReport>();
    expect(failed.files).toEqual([]);
    expect(failed.bundleErrors).toEqual([expect.objectContaining({ message: expect.stringContaining("@fake/missing") })]);

    await runInDurableObject(env.WORKSPACES.getByName(workspace.id), (instance) => instance.workspace.rm("/src/index.test.ts"));
    const none = await (await call(`/api/workspaces/${workspace.id}/tests`, { method: "POST" })).json<TestReport>();
    expect(none).toMatchObject({ files: [], bundleErrors: [], counts: { passed: 0, failed: 0 } });
  });
});

describe("a problem with a whole file, as the Agent reads it", () => {
  it("names the file, with no line", () => {
    const place = { file: "wrangler.jsonc", line: null, column: null };
    const build = { ranAt: "", ok: false, hash: "", cached: false, warnings: [], errors: [{ message: "It isn't valid JSON.", ...place }, { message: "Unexpected }", file: "src/a.ts", line: 2, column: 3 }] };
    expect(describeBuild(build)).toBe("The Build failed:\n/wrangler.jsonc: It isn't valid JSON.\n/src/a.ts:2:3: Unexpected }");
    const problem = { ...place, endLine: null, endColumn: null, code: 5023, severity: "error" as const, message: "Unknown option.", project: "tsconfig.json" };
    const check = { ranAt: "", projects: [], problems: [problem], counts: { error: 1, warning: 0, suggestion: 0, message: 0 }, packages: { state: "installed" as const, packages: [], warnings: [], error: null } };
    expect(describeCheck(check)).toBe("/wrangler.jsonc error TS5023: Unknown option.");
  });
});

describe("bundling the tests", () => {
  it("fails with the Build's errors when a test imports what isn't there", async () => {
    const snapshot = workspace({ "src/index.test.ts": 'import { it } from "vitest";\nimport { missing } from "./missing";\nit("x", () => missing());\n' });
    const result = await bundleTests(snapshot, ["src/index.test.ts"], { vitest: vitestModule });
    expect(result).toEqual({
      ok: false,
      errors: [{ file: "src/index.test.ts", line: 2, column: 25, message: 'The tests import "./missing", which isn\'t in the Workspace or its Packages' }],
    });
  });

  it("points at the import, not at the same text elsewhere", async () => {
    const snapshot = workspace({
      "src/a.test.ts": 'import { it } from "vitest";\nconst wanted = "./gone";\nit("x", () => wanted);\n',
      "src/b.test.ts": 'import { it } from "vitest";\nimport { gone } from "./gone";\nit("y", () => gone());\n',
    });
    expect(await bundleTests(snapshot, ["src/a.test.ts", "src/b.test.ts"], { vitest: vitestModule })).toMatchObject({
      ok: false,
      errors: [{ file: "src/b.test.ts", line: 2, column: 22 }],
    });
  });

  it('sets NODE_ENV to "test", as vitest does, so a Package that picks its code by it brings in only its development code', async () => {
    const snapshot = workspace({
      "wrangler.jsonc": '{ "name": "app", "main": "src/index.ts", "compatibility_date": "2026-10-01", "compatibility_flags": ["nodejs_compat"] }',
      "node_modules/fake-react/package.json": JSON.stringify({ name: "fake-react", version: "1.0.0", main: "index.js" }),
      "node_modules/fake-react/index.js":
        'if (process.env.NODE_ENV === "production") module.exports = require("./production.js");\nelse module.exports = require("./development.js");\n',
      "node_modules/fake-react/production.js": 'module.exports = "the production code";\n',
      "node_modules/fake-react/development.js": 'module.exports = "the development code";\n',
      "src/index.test.ts": [
        'import { expect, it } from "vitest";',
        'import code from "fake-react";',
        'it("sees the test environment", () => {',
        '  expect(code).toBe("the development code");',
        '  expect(process.env.NODE_ENV).toBe("test");',
        "});",
        "",
      ].join("\n"),
    });
    const bundle = await bundleTests(snapshot, ["src/index.test.ts"], { vitest: vitestModule });
    if (!bundle.ok) throw new Error(`The tests didn't bundle: ${JSON.stringify(bundle.errors)}`);
    expect(bundle.code).toContain("the development code");
    expect(bundle.code).not.toContain("the production code");
    const [report] = await testInDynamicWorkers(env.LOADER, bundle, ["src/index.test.ts"]);
    expect(report!.tests).toEqual([{ name: ["sees the test environment"], state: "passed", line: 3, failure: null }]);
  });

  it("reports a Test bundler that fails, or never answers, as a bundling error", async () => {
    const broken = {
      get: () => {
        throw new Error("Worker exceeded memory limit.");
      },
    } as unknown as WorkerLoader;
    expect(await bundleTestsInDynamicWorker(broken, filesOf(workspace({})), ["src/index.test.ts"])).toEqual({
      ok: false,
      errors: [{ message: "The tests couldn't be bundled: Worker exceeded memory limit.", file: null, line: null, column: null }],
    });

    const silent = { get: () => ({ getEntrypoint: () => ({ bundle: () => new Promise(() => {}) }) }) } as unknown as WorkerLoader;
    // Real timers: this isolate runs the platform's Durable Objects too.
    expect(await bundleTestsInDynamicWorker(silent, filesOf(workspace({})), ["src/index.test.ts"], 100)).toEqual({
      ok: false,
      errors: [{ message: "The tests couldn't be bundled: it took more than 0.1 seconds.", file: null, line: null, column: null }],
    });
  });

  it("finds test files as vitest does", () => {
    const paths = ["src/a.test.ts", "src/b.spec.tsx", "test/c.test.mjs", "src/d.ts", "src/test.ts", "node_modules/x/e.test.js"];
    expect(paths.filter(isTestFile)).toEqual(["src/a.test.ts", "src/b.spec.tsx", "test/c.test.mjs"]);
  });
});

describe("the problems list's tests", () => {
  const failure = { message: "AssertionError: expected 2 to be 3", diff: "- 3\n+ 2", file: "src/sum.ts", line: 4, column: 3 };
  const report: TestReport = {
    ranAt: "2026-10-31T12:00:00.000Z",
    bundleErrors: [],
    counts: { passed: 1, failed: 2, skipped: 1, todo: 0 },
    files: [
      {
        file: "src/sum.test.ts",
        tests: [
          { name: ["sum", "adds"], state: "failed", line: 5, failure },
          { name: ["sum", "adds again"], state: "failed", line: 9, failure: { ...failure, diff: null, file: null, line: null, column: null } },
          { name: ["passes"], state: "passed", line: 12, failure: null },
          { name: ["skips"], state: "skipped", line: 13, failure: null },
        ],
        errors: [{ message: "Unhandled rejection: boom", diff: null, file: null, line: null, column: null }],
        console: [],
      },
    ],
  };

  it("tells the Agent which of the files it named aren't test files", () => {
    const none: TestReport = { ...report, files: [], counts: { passed: 0, failed: 0, skipped: 0, todo: 0 } };
    expect(describeTests(none, ["src/sum.ts"])).toBe(
      "Not test files, so not run: /src/sum.ts. Test files are named like /src/index.test.ts.\nThere are no test files to run.",
    );
  });

  it("lists each failure where it happened, or else where its test or file is, and counts them as errors", () => {
    expect(testProblems(report)).toEqual([
      { severity: "error", message: "Unhandled rejection: boom", diff: null, file: "src/sum.test.ts", line: null, column: null },
      { severity: "error", message: "sum > adds: AssertionError: expected 2 to be 3", diff: "- 3\n+ 2", file: "src/sum.ts", line: 4, column: 3 },
      { severity: "error", message: "sum > adds again: AssertionError: expected 2 to be 3", diff: null, file: "src/sum.test.ts", line: 9, column: null },
    ]);
    expect(countProblems(null, null, report).error).toBe(3);
    expect(summariseTests(report)).toBe("1 passed, 2 failed, 1 skipped");
    expect(summariseTests({ ...report, files: [] })).toBe("No tests");
    const unbundled = { ...report, files: [], bundleErrors: [{ message: "x", file: null, line: null, column: null }] };
    expect(summariseTests(unbundled)).toBe("The tests couldn't be bundled");
  });
});

describe("a test report too large to keep whole", () => {
  const counts = { passed: 0, failed: 100, skipped: 0, todo: 0 };
  const failure = (n: number) => ({ message: `failure ${n} ${"x".repeat(80)}`, diff: "-".repeat(50), file: null, line: null, column: null });

  it("keeps the first failures that fit, rather than dropping whole files", () => {
    const files = ["src/a.test.ts", "src/b.test.ts"].map((file) => ({
      file,
      tests: Array.from({ length: 50 }, (_, n) => ({ name: [`fails ${n}`], state: "failed" as const, line: n + 1, failure: failure(n) })),
      errors: [],
      console: ["log: hi"],
    }));
    const kept = testReportWithin({ ranAt: "", files, bundleErrors: [], counts }, 6_000);
    expect(JSON.stringify(kept).length).toBeLessThanOrEqual(6_000);
    expect(kept.counts).toEqual(counts);
    expect(kept.files.map(({ file }) => file)).toEqual(["src/a.test.ts", "src/b.test.ts"]);
    expect(kept.files[0]!.tests[0]).toEqual({ name: ["fails 0"], state: "failed", line: 1, failure: { ...failure(0), diff: null } });
  });

  it("counts bytes, not characters", () => {
    const tests = Array.from({ length: 50 }, (_, n) => ({
      name: [`fails ${n}`],
      state: "failed" as const,
      line: n + 1,
      failure: { ...failure(n), message: "✗".repeat(80) },
    }));
    const kept = testReportWithin({ ranAt: "", files: [{ file: "src/a.test.ts", tests, errors: [], console: [] }], bundleErrors: [], counts }, 6_000);
    expect(new TextEncoder().encode(JSON.stringify(kept)).byteLength).toBeLessThanOrEqual(6_000);
  });

  it("keeps the first bundling errors that fit, however many there are", () => {
    const bundleErrors = Array.from({ length: 200 }, (_, n) => ({ message: `missing ${n} ${"x".repeat(80)}`, file: null, line: null, column: null }));
    const kept = testReportWithin({ ranAt: "", files: [], bundleErrors, counts }, 6_000);
    expect(JSON.stringify(kept).length).toBeLessThanOrEqual(6_000);
    expect(kept.bundleErrors[0]).toEqual(bundleErrors[0]);
  });
});
