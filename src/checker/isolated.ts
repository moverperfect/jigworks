import tsRust from "ts-rust-wasm/ts_rust.wasm";
import { beforeDeadline } from "../apphost";
import type { Snapshot } from "../builder/bundling";
import checkerWorker from "../generated/checker-worker.txt";
import { platformWorker } from "../platform-worker";
import type { Problem } from "../shared/check-report";
import { projectsOf } from "./index";
import type { Checker } from "./worker";

/** What a Check in a Dynamic Worker found. */
export interface IsolatedCheck {
  problems: Problem[];
  /** The tsconfig files that were checked, in order. */
  projects: string[];
  /** Whether the checker crashed on a project, so checking the same files again may go differently. */
  crashed: boolean;
}

const checkerWithTsRust = platformWorker("checker", checkerWorker, async () => ({ "ts_rust.wasm": tsRust }));
/** Changes when the Checker does, so no Check from before a deploy that changed it is reused. */
export const checkerId = checkerWithTsRust.id;

// The caller holds the Workspace's lock while it checks, so a Checker that
// never answers mustn't hold it for good.
const checkTimeoutMs = 60_000;

/**
 * Type-checks a snapshot in a Dynamic Worker rather than the caller's isolate,
 * one call per tsconfig, so no two ts-rust runs share an isolate's memory
 * (ADR 0010). The snapshot should hold only what a Check reads: the
 * Workspace's files, and the Packages' type declarations and package.json
 * files. A crash in the checker, or no answer in time, comes back as a
 * problem, not a throw.
 */
export async function checkInDynamicWorker(
  loader: WorkerLoader,
  snapshot: Snapshot,
  timeoutMs = checkTimeoutMs,
): Promise<IsolatedCheck> {
  const files = Object.fromEntries(snapshot);
  const checker = checkerWithTsRust.load(loader).getEntrypoint<Checker>("Checker");
  const projects = projectsOf(snapshot);

  const problems: Problem[] = [];
  let crashed = false;
  for (const project of projects) {
    try {
      const checked = await beforeDeadline(checker.check(files, project), Date.now() + timeoutMs);
      if (!checked) throw new Error(`it took more than ${timeoutMs / 1000} seconds.`);
      problems.push(...checked);
    } catch (error) {
      crashed = true;
      problems.push({
        file: null,
        line: null,
        column: null,
        endLine: null,
        endColumn: null,
        code: 0,
        severity: "error",
        message: `The Check of ${project} crashed: ${error instanceof Error ? error.message : String(error)}`,
        project,
      });
    }
  }
  return { problems, projects, crashed };
}
