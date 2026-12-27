import workerReact from "../../templates/worker-react/package.json" with { type: "json" };
import worker from "../../templates/worker/package.json" with { type: "json" };

// The versions the Templates' own package.json files ask for, so that a pull
// request that updates a Template's Packages needs no change to the tests.

/** Hono's version in the Worker Template, which the tests' Workspaces start from. */
export const templateHono = worker.dependencies.hono;

/** The versions of `name` the Templates ask for. */
export const templateVersions = (name: string): string[] =>
  [worker.dependencies, workerReact.dependencies, workerReact.devDependencies].flatMap(
    (dependencies: Record<string, string>) => dependencies[name] ?? [],
  );
