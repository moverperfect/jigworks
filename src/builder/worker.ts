// The Builder as the main module of a Dynamic Worker, so Builds run in an
// isolate of their own, as Checks and the tests' bundling do (ADR 0010).
// esbuild never gives memory back, and a large app's Build put the
// Workspace's Durable Object over its memory limit (#87). The host passes
// esbuild's compiled module in as `esbuild.wasm`, where worker-bundler
// imports it from, and sends the files as a stream (see `bundledStream`).
import { WorkerEntrypoint } from "cloudflare:workers";
import { snapshotFrom } from "./bundling";
import { build, type MadeBuild } from "./index";
import { wasmMemory } from "./wasm-memory";

export class Builder extends WorkerEntrypoint {
  /** Builds the files the stream carries. The host has already hashed them all, type declarations included. */
  async build(files: ReadableStream<Uint8Array>, hash: string): Promise<MadeBuild> {
    return { result: await build(await snapshotFrom(files), hash), wasmMemoryBytes: wasmMemory() };
  }
}

export default {
  fetch: () => new Response("Not used", { status: 404 }),
};
