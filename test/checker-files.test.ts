import { memoryFileSystem } from "ts-rust-wasm/core";
import { describe, expect, it } from "vitest";
import { checkerFiles } from "../src/checker/files";

// The files a Check gives ts-rust, against ts-rust's own in-memory file
// system, whose answers they must match.

const paths = [
  "/workspace/package.json",
  "/workspace/src/index.ts",
  "/workspace/src/café/menu.ts",
  "/workspace/node_modules/@scope/one/index.d.ts",
  "/workspace/node_modules/@scope/one/lib/deep/part.d.ts",
  "/workspace/node_modules/one/index.d.ts",
  // A file and a folder of the same name, which a snapshot could hold.
  "/workspace/src/both",
  "/workspace/src/both/inside.ts",
];
const files = () => new Map(paths.map((path, i) => [path, `// ${i} é\n`]));
const asked = [
  ...paths,
  "",
  "/",
  "/workspace",
  "/workspace/",
  "/workspace/src",
  "/workspace/src/",
  "/workspace/sr",
  "/workspace/src/café",
  "/workspace/src/index.ts/",
  "/workspace/src/index",
  "/workspace/node_modules",
  "/workspace/node_modules/@scope",
  "/workspace/node_modules/@scope/one/lib/",
  "/workspace/node_modules/missing",
  "/elsewhere",
];

describe("the files a Check reads", () => {
  it("answers as ts-rust's own in-memory file system does", () => {
    const ours = checkerFiles(files());
    const theirs = memoryFileSystem(files());
    for (const path of asked) {
      expect([path, ours.stat(path)]).toEqual([path, theirs.stat(path)]);
      expect([path, ours.readDirectory(path)]).toEqual([path, theirs.readDirectory(path)]);
      expect([path, ours.realpath!(path)]).toEqual([path, theirs.realpath!(path)]);
      expect([path, ours.readFile(path)]).toEqual([path, theirs.readFile(path)]);
    }
  });

  it("sees what a run writes and removes, as tsc does with `incremental`", () => {
    const ours = checkerFiles(files());
    const theirs = memoryFileSystem(files());
    for (const fs of [ours, theirs]) {
      fs.stat("/workspace/out");
      fs.writeFile!("/workspace/out/tsconfig.tsbuildinfo", new TextEncoder().encode("{}"), false);
      fs.remove!("/workspace/node_modules/@scope");
    }
    for (const path of [...asked, "/workspace/out", "/workspace/out/tsconfig.tsbuildinfo"]) {
      expect([path, ours.stat(path)]).toEqual([path, theirs.stat(path)]);
      expect([path, ours.readDirectory(path)]).toEqual([path, theirs.readDirectory(path)]);
    }
  });

  it("goes through the files once, however many folders ts-rust asks about", () => {
    let scans = 0;
    class Counted extends Map<string, string> {
      override keys() {
        scans += 1;
        return super.keys();
      }
    }
    const ours = checkerFiles(new Counted(files()));
    for (let i = 0; i < 100; i++) {
      ours.stat(`/workspace/node_modules/missing-${i}`);
      ours.readDirectory("/workspace/src");
      ours.realpath!("/workspace/node_modules/one");
    }
    expect(scans).toBe(1);
  });
});
