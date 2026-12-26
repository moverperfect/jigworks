import { createApp, createWorker, type Modules } from "@cloudflare/worker-bundler";
import { init as initLexer, parse } from "es-module-lexer/js";
import type { BuildProblem } from "../shared/build-report";
import { parseJsonc } from "../shared/jsonc";
import { platformEnvPrefix } from "../apphost/app-data";
import { bundlerFiles, esbuildProblems, filesOf, missingImports, textFiles, unplaced, type FileContent, type FileSource, type Snapshot } from "./bundling";
import { hashOf } from "./hash";
import { frontEnd, type TailwindFailure } from "./front-end";

export type { BuildProblem, FileContent, FileSource, Snapshot };

/** The `assets` settings in `wrangler.jsonc` the app host follows (ADR 0014). */
export interface AssetSettings {
  notFoundHandling: "single-page-application" | "none";
  /** True, or path patterns such as `/api/*`; a pattern starting `!` excludes. */
  runWorkerFirst: boolean | string[];
}

export interface Build {
  ok: true;
  /** SHA-256 of the inputs, usable as a cache key and a Dynamic Worker ID. */
  hash: string;
  mainModule: string;
  modules: Modules;
  compatibilityDate: string | undefined;
  compatibilityFlags: string[];
  /** Plain-text `vars` from `wrangler.jsonc`. */
  vars: Record<string, string>;
  /**
   * Pathname to content, which the app host serves in front of the Worker:
   * text, or the bytes of a file in `public/` that isn't text, such as an
   * image or a font. Empty without a front end.
   */
  assets: Record<string, string | ArrayBuffer>;
  /** Pathname to each asset's content type, if the bundler knows it, and ETag. */
  assetManifest: Record<string, { contentType?: string; etag: string }>;
  assetSettings: AssetSettings;
  /** How many possible class names the Tailwind step was given, if it ran. */
  tailwindCandidates?: number;
  /** Each Durable Object binding in `wrangler.jsonc`, to the class it binds (ADR 0006). */
  durableObjects: Record<string, string>;
  warnings: BuildProblem[];
}

export interface BuildFailure {
  ok: false;
  hash: string;
  errors: BuildProblem[];
  warnings: BuildProblem[];
  /** Packages the output still imports, which the bundler leaves in place without a word. Counted for the findings. */
  missingPackages: string[];
  /** Why the Tailwind step failed, if it did, counted for the findings. */
  tailwindFailure?: TailwindFailure;
}

export type BuildResult = Build | BuildFailure;

/** A Build as it was made, with what it cost, for the findings. */
export interface MadeBuild {
  result: BuildResult;
  /** How far esbuild's linear memory grew in the Builder. */
  wasmMemoryBytes: Record<string, number>;
  /**
   * How long the Builder took to receive the files, locally. Deployed it reads
   * 0, as the clock doesn't move while the stream arrives (#87, docs/findings.md).
   * Null when no files were sent.
   */
  receivingMs: number | null;
}

/** What the Workspace builds with. */
export interface Builder {
  /**
   * Builds, or reuses a recent Build of the same inputs. `inputs`, if given,
   * names the files, changing whenever they do: when it's the last Build's,
   * the hash is known without reading them all.
   */
  build(files: FileSource, inputs?: string): Promise<MadeBuild & { cached: boolean }>;
}

/**
 * Builds a snapshot with `@cloudflare/worker-bundler`, unmodified. Every
 * Package must already be in the snapshot under `node_modules/`. A Build
 * fails if its output still imports a package the bundler couldn't find,
 * because the bundler otherwise leaves those imports in place without a word.
 * With an `index.html`, the Build has a front end too (see `front-end.ts`).
 * Only text is bundled; a file in `public/` that isn't text is served as its bytes.
 */
export async function build(contents: ReadonlyMap<string, FileContent>, hash?: string): Promise<BuildResult> {
  hash ??= await hashOf(filesOf(contents));
  const snapshot = textFiles(contents);
  const files = bundlerFiles(snapshot);
  const config = (parseJsonc(snapshot.get("wrangler.jsonc") ?? "{}") ?? {}) as {
    compatibility_date?: string;
    compatibility_flags?: string[];
    vars?: Record<string, unknown>;
    assets?: WranglerAssets;
    main?: string;
  };
  // The bindings' problems come with any others, so the Agent sees them all at once.
  const bindings = wranglerBindings(config);
  const fail = (errors: BuildProblem[], more: Partial<BuildFailure> = {}): BuildFailure => ({
    ok: false,
    hash,
    warnings: [],
    missingPackages: [],
    ...more,
    errors: [...bindings.problems, ...errors],
  });

  let mainModule: string;
  let modules: Modules;
  let warningTexts: string[];
  let assets: Build["assets"] = {};
  let assetManifest: Build["assetManifest"] = {};
  let clientBundles: string[] = [];
  let tailwindCandidates: number | undefined;
  try {
    if (snapshot.has("index.html")) {
      const front = await frontEnd(snapshot);
      if (!front.ok) {
        return fail(front.problems, { tailwindFailure: front.tailwindFailure });
      }
      const app = await createApp({
        files,
        client: front.entries,
        assets: { ...publicAssets(contents), "/index.html": front.html, ...front.compiled },
        jsx: "automatic",
        jsxImportSource: "react",
        minify: true,
        define: production,
      });
      ({ mainModule, modules } = app);
      assets = app.assets;
      assetManifest = Object.fromEntries(app.assetManifest);
      warningTexts = app.warnings ?? [];
      clientBundles = (app.clientBundles ?? []).filter((path) => !path.endsWith(".css"));
      tailwindCandidates = front.tailwindCandidates;
    } else {
      const worker = await createWorker({ files, define: production });
      ({ mainModule, modules } = worker);
      warningTexts = worker.warnings ?? [];
    }
  } catch (error) {
    return fail(esbuildProblems(error));
  }
  const warnings = warningTexts.map(unplaced);

  await initLexer();
  const missing = [
    ...Object.entries(modules).flatMap(([name, module]) =>
      missingImports(typeof module === "string" ? module : (module.js ?? "")).map((specifier) => ({ name, specifier })),
    ),
    ...clientBundles.flatMap((path) => {
      const code = assets[path.startsWith("/") ? path : `/${path}`];
      return typeof code === "string" ? missingImports(code, { browser: true }).map((specifier) => ({ name: path, specifier })) : [];
    }),
  ];
  if (missing.length > 0) {
    return fail(
      missing.map(({ name, specifier }) => unplaced(`${name} imports "${specifier}", which isn't in the Workspace's Packages`)),
      { warnings, missingPackages: [...new Set(missing.map(({ specifier }) => specifier))] },
    );
  }
  const main = modules[mainModule];
  const exported = new Set(parse(typeof main === "string" ? main : (main?.js ?? ""))[1].map((name) => ("name" in name ? name.name : "")));
  const unexported = Object.entries(bindings.durableObjects).filter(([, className]) => !exported.has(className));
  if (unexported.length > 0 || bindings.problems.length > 0) {
    return fail(
      unexported.map(([binding, className]) => ({
        message: `${config.main ?? "The Worker"} doesn't export the class "${className}" that ${binding} binds to.`,
        ...inWrangler,
      })),
      { warnings },
    );
  }
  return {
    ok: true,
    hash,
    mainModule,
    modules,
    compatibilityDate: config.compatibility_date,
    compatibilityFlags: config.compatibility_flags ?? [],
    vars: Object.fromEntries(
      Object.entries(config.vars ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
    ),
    assets,
    assetManifest,
    assetSettings: assetSettings(config.assets),
    durableObjects: bindings.durableObjects,
    tailwindCandidates,
    warnings,
  };
}

/**
 * esbuild defines `process.env.NODE_ENV` by itself only for the browser, and
 * as `"production"` only when minifying. So a Worker with `nodejs_compat`,
 * bundled for Node, left it to run time, where it's unset, and a Worker alone
 * without it got `"development"`. Defined here, every Worker holds one build
 * of each Package that picks by `process.env.NODE_ENV`, the same build the
 * front end runs. It's replaced as the Worker is bundled, so a `NODE_ENV` in
 * `vars` doesn't change it (#116). These are the forms wrangler defines.
 */
const production = Object.fromEntries(
  ["process.env.NODE_ENV", "global.process.env.NODE_ENV", "globalThis.process.env.NODE_ENV"].map((name) => [name, '"production"']),
);

type WranglerAssets = { not_found_handling?: unknown; run_worker_first?: unknown };

// What `wrangler.jsonc` can ask for that the platform doesn't have: apps get
// Durable Objects and nothing else (ADR 0006). Each is a list in the config.
const unsupported: { key: string; lists: (config: Record<string, unknown>) => unknown[]; isNot: string }[] = [
  { key: "kv_namespaces", lists: (config) => [config.kv_namespaces], isNot: "KV isn't" },
  { key: "d1_databases", lists: (config) => [config.d1_databases], isNot: "D1 isn't" },
  { key: "r2_buckets", lists: (config) => [config.r2_buckets], isNot: "R2 isn't" },
  {
    key: "queues",
    lists: (config) => {
      const queues = config.queues as { producers?: unknown; consumers?: unknown } | undefined;
      return [queues?.producers, queues?.consumers];
    },
    isNot: "queues aren't",
  },
  { key: "triggers.crons", lists: (config) => [(config.triggers as { crons?: unknown } | undefined)?.crons], isNot: "cron triggers aren't" },
];

const inWrangler = { file: "wrangler.jsonc", line: null, column: null };
const jsName = /^[A-Za-z_$][\w$]*$/;

/**
 * The bindings `wrangler.jsonc` asks for: each Durable Object binding, to
 * the class it binds, and the problems with the rest. Those are anything the
 * platform doesn't have, and Durable Objects it can't run.
 */
function wranglerBindings(config: Record<string, unknown>): { durableObjects: Record<string, string>; problems: BuildProblem[] } {
  const problems: BuildProblem[] = unsupported
    .filter(({ lists }) => lists(config).some((list) => Array.isArray(list) && list.length > 0))
    .map(({ key, isNot }) => ({
      message: `${key} in wrangler.jsonc: ${isNot} available here. Apps get Durable Objects and nothing else.`,
      ...inWrangler,
    }));
  const durableObjects: Record<string, string> = {};
  const declared = (config.durable_objects as { bindings?: unknown } | undefined)?.bindings;
  if (declared !== undefined && !Array.isArray(declared)) {
    problems.push({ message: "durable_objects.bindings in wrangler.jsonc must be a list of Durable Object bindings.", ...inWrangler });
  }
  for (const binding of Array.isArray(declared) ? (declared as unknown[]) : []) {
    const { name, class_name: className, script_name: scriptName } = (binding ?? {}) as Record<string, unknown>;
    if (typeof scriptName === "string" && scriptName !== "") {
      problems.push({
        message: `${String(name)}'s class is in another Worker ("${scriptName}"). An app's Durable Objects must be its own classes.`,
        ...inWrangler,
      });
    } else if (
      typeof name !== "string" ||
      typeof className !== "string" ||
      !jsName.test(name) ||
      !jsName.test(className) ||
      // Not a key a plain object can hold, nor the platform's own, nor the app's default export.
      name === "__proto__" ||
      name.startsWith(platformEnvPrefix) ||
      className === "default"
    ) {
      problems.push({
        message: `A Durable Object binding in wrangler.jsonc needs a name and a class_name, each a JavaScript name: ${JSON.stringify(binding)}.`,
        ...inWrangler,
      });
    } else {
      durableObjects[name] = className;
    }
  }
  return { durableObjects, problems };
}

/** Each file under `public/`, at its path below it. */
function publicAssets(contents: ReadonlyMap<string, FileContent>): Build["assets"] {
  const assets: Build["assets"] = {};
  for (const [path, content] of contents) {
    // A copy, as the bytes may be a view on a larger buffer.
    if (path.startsWith("public/")) assets[`/${path.slice("public/".length)}`] = typeof content === "string" ? content : content.slice().buffer;
  }
  return assets;
}

/** `assets` from `wrangler.jsonc`, with Cloudflare's defaults. Anything the app host can't do is left at its default. */
function assetSettings(assets: WranglerAssets = {}): AssetSettings {
  const first = assets.run_worker_first;
  return {
    notFoundHandling: assets.not_found_handling === "single-page-application" ? "single-page-application" : "none",
    runWorkerFirst:
      typeof first === "boolean" ? first : Array.isArray(first) ? first.filter((pattern) => typeof pattern === "string") : false,
  };
}
