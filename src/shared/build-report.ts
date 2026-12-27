// What a Build reports, shared by the platform and its pages.

/** One error or warning from a Build, with its place when esbuild gives one: a Workspace path, and 1-based lines and columns. */
export interface BuildProblem {
  message: string;
  file: string | null;
  line: number | null;
  column: number | null;
}

/** The outcome of a Build, as the problems list shows it. The Build itself stays on the platform. */
export interface BuildReport {
  ranAt: string;
  ok: boolean;
  /** SHA-256 of the Build's inputs. */
  hash: string;
  /** Whether a recent Build of the same inputs was reused, or its being too big to build remembered. */
  cached: boolean;
  errors: BuildProblem[];
  warnings: BuildProblem[];
}

/**
 * The Build's error when the Builder's isolate goes over its memory limit,
 * twice (#99, docs/findings.md). The page shows it as it is, so it's in the
 * page's words (ADR 0018).
 */
export const tooBigToBuild = "Your app has grown too big to build here. Try removing a ready-made part.";

/** Whether the Build failed because the app is too big to build. */
export const isTooBig = (build: BuildReport): boolean => build.errors.some(({ message }) => message === tooBigToBuild);
