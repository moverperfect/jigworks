import { describe, expect, it } from "vitest";
import { projectsOf } from "../src/checker";
import { parseJsonc } from "../src/shared/jsonc";

describe("parseJsonc", () => {
  it("allows comments and trailing commas, and leaves strings as they are", () => {
    expect(parseJsonc('{ // one\n "a": [1, 2, /* two */ ], "b": "[a-z,]+{1,}", "c": "x\\",}", }')).toEqual({ a: [1, 2], b: "[a-z,]+{1,}", c: 'x",}' });
  });

  it("allows a byte order mark, and takes a comment for a space", () => {
    expect(parseJsonc('\uFEFF{ "a": 1 } // one\r')).toEqual({ a: 1 });
    expect(parseJsonc("[1/**/2]")).toBeUndefined();
  });

  it.each(["{} /* never closed", "", "{", "[,]", "{ , }", '{ "a": 1 "b": 2 }', "[1,,]", "{},", '["a",,"b"]'])("gives undefined for %j", (text) => {
    expect(parseJsonc(text)).toBeUndefined();
  });
});

describe("projectsOf", () => {
  const projects = (config: unknown) => projectsOf(new Map([["tsconfig.json", JSON.stringify(config)]]));

  it("lists the projects a tsconfig.json with no files of its own refers to", () => {
    expect(projects({ files: [], references: [{ path: "./tsconfig.app.json" }, { path: "server/" }] })).toEqual(["tsconfig.app.json", "server/tsconfig.json"]);
  });

  it("checks the root project as well when a reference names no project", () => {
    expect(projects({ files: [], references: [null, { path: "./app" }] })).toEqual(["app/tsconfig.json", "tsconfig.json"]);
  });

  it.each([{}, "app", [null], [{}], null])("checks the root project when its references are %j", (references) => {
    expect(projects({ files: [], references })).toEqual(["tsconfig.json"]);
  });
});
