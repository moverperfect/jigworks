import { memoryFileSystem, type HostFileSystem } from "ts-rust-wasm/core";

type Kind = "file" | "directory";

/**
 * The files a Check gives ts-rust: its own in-memory file system, with the
 * folders worked out once. ts-rust's looks through every file each time it's
 * asked about a folder, and resolving a large app's imports asks thousands
 * of times (docs/findings.md). `files` maps absolute paths to text.
 */
export function checkerFiles(files: Map<string, string>): HostFileSystem {
  const fs = memoryFileSystem(files);
  // Worked out again after a write, which a tsconfig with `incremental` can make even with --noEmit.
  let folders: Map<string, Map<string, Kind>> | null = null;
  const folder = (path: string) => (folders ??= foldersOf(files)).get(path.replace(/\/$/, ""));
  return {
    ...fs,
    stat: (path) => (files.has(path) ? fs.stat(path) : folder(path) && { isDirectory: true, size: 0, mtimeMs: 0 }),
    readDirectory(path) {
      const entries = folder(path);
      return entries && [...entries].map(([name, kind]) => ({ name, kind }));
    },
    realpath: (path) => (files.has(path) || folder(path) ? path : undefined),
    writeFile(...args) {
      folders = null;
      return fs.writeFile!(...args);
    },
    remove(path) {
      folders = null;
      return fs.remove!(path);
    },
  };
}

/** Each folder, without a trailing slash so the root is "", to the names in it, in the files' order. */
function foldersOf(files: ReadonlyMap<string, string>): Map<string, Map<string, Kind>> {
  const folders = new Map<string, Map<string, Kind>>();
  for (const path of files.keys()) {
    let kind: Kind = "file";
    // Up from the file, until a folder that's already there, whose own folders are too.
    for (let child = path, known = false; child !== "" && !known; kind = "directory") {
      const slash = child.lastIndexOf("/");
      const parent = child.slice(0, Math.max(slash, 0));
      const entries = folders.get(parent);
      known = entries !== undefined;
      const name = child.slice(slash + 1);
      if (!entries) folders.set(parent, new Map([[name, kind]]));
      else if (!entries.has(name)) entries.set(name, kind);
      child = parent;
    }
  }
  return folders;
}
