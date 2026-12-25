import { afterEach, describe, expect, it, vi } from "vitest";
import { registryClient, type PackageDocument, type Registry } from "../src/packages/registry";
import { resolve } from "../src/packages/resolve";

// How an install asks the registry for what it needs: many documents at once,
// but no more requests than Workers can have open.

/** A document with one version, published long ago, which needs `dependencies`. */
const documentOf = (name: string, dependencies: string[] = []): PackageDocument => ({
  name,
  distTags: { latest: "1.0.0" },
  versions: new Map([["1.0.0", { name, version: "1.0.0", dependencies: Object.fromEntries(dependencies.map((need) => [need, "^1.0.0"])), dist: { tarball: "" } }]]),
  modified: "2020-01-01T00:00:00Z",
});

const names = (count: number) => Array.from({ length: count }, (_, i) => `need-${i}`);

afterEach(() => {
  vi.restoreAllMocks();
});

describe("resolving Packages", () => {
  it("asks for everything a version needs at once, not one after another", async () => {
    const asked: string[] = [];
    const answer = Promise.withResolvers<void>();
    const registry: Registry = {
      document: async (name) => {
        asked.push(name);
        if (name === "app-kit") return documentOf(name, names(20));
        await answer.promise;
        return documentOf(name);
      },
      publishTimes: async () => ({}),
    };
    const resolved = resolve({ dependencies: { "app-kit": "1.0.0" } }, registry);
    // Nothing has answered for app-kit's needs yet.
    await vi.waitFor(() => expect(new Set(asked)).toEqual(new Set(["app-kit", ...names(20)])));
    answer.resolve();
    expect([...(await resolved).versions.keys()]).toEqual(["app-kit", ...names(20)]);
  });

  it("fails with the registry's error when a document can't be read", async () => {
    const registry: Registry = {
      document: async (name) => {
        if (name === "app-kit") return documentOf(name, names(3));
        throw new Error(`no answer for ${name}`);
      },
      publishTimes: async () => ({}),
    };
    await expect(resolve({ dependencies: { "app-kit": "1.0.0" } }, registry)).rejects.toThrow("no answer for need-0");
  });
});

describe("the registry client", () => {
  /** Answers `fetch`, and counts the requests made and the most open at once. */
  const answering = (answer: (name: string) => Response) => {
    const requests = { made: 0, open: 0, most: 0 };
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      requests.made += 1;
      requests.open += 1;
      requests.most = Math.max(requests.most, requests.open);
      await scheduler.wait(1);
      requests.open -= 1;
      return answer(String(input).split("/").at(-1)!);
    });
    return requests;
  };

  it("has at most six requests open, however many documents are asked for", async () => {
    const requests = answering((name) => Response.json({ name, versions: {} }));
    const registry = registryClient();
    const documents = await Promise.all(names(30).map((name) => registry.document(name)));
    expect(documents.map((document) => document?.name)).toEqual(names(30));
    expect(requests).toEqual({ made: 30, open: 0, most: 6 });
  });

  it("asks for nothing more once a request fails, and lets go of its connection", async () => {
    const down = new Response("busy", { status: 503 });
    const cancelled = vi.spyOn(down.body!, "cancel");
    const requests = answering((name) => (name === "need-0" ? down : Response.json({ name, versions: {} })));
    const registry = registryClient();
    const results = await Promise.allSettled(names(30).map((name) => registry.document(name)));
    expect(cancelled).toHaveBeenCalled();
    // The six already open, and any that took a place before the failure was read.
    expect(requests.made).toBeLessThanOrEqual(11);
    expect(results.at(-1)).toMatchObject({ status: "rejected", reason: new Error("The npm registry answered 503 for need-0") });
  });
});
