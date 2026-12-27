const compatibilityDate = "2026-10-01";

/**
 * One of the platform's own Dynamic Workers, with no network: `code`, packed
 * in src/generated/, beside its WebAssembly modules. The Worker Loader reuses
 * an isolate by ID, so esbuild starts once per isolate. The ID follows the
 * code, which records its WebAssembly module's hash (see scripts/), so a
 * deploy that changes either gets a new isolate. `wasm` is called only when
 * an isolate starts.
 */
export function platformWorker(name: string, code: string, wasm: () => Promise<Record<string, WebAssembly.Module>>, limits?: { cpuMs: number }) {
  const id = `${name}-${fnv1a(code + compatibilityDate)}`;
  const mainModule = `${name}.js`;
  const load = (loader: WorkerLoader): WorkerStub =>
    loader.get(id, async () => ({
      compatibilityDate,
      mainModule,
      modules: { [mainModule]: code, ...Object.fromEntries(Object.entries(await wasm()).map(([path, module]) => [path, { wasm: module }])) },
      globalOutbound: null,
      limits,
    }));
  return { id, load };
}

/** esbuild's module, which the Builder and the Test bundler share. Imported only when needed, as an isolate compiles a module it imports as it starts. */
export const esbuildWasm = async () => ({
  "esbuild.wasm": (await import("../node_modules/@cloudflare/worker-bundler/dist/esbuild.wasm")).default,
});

/** A short, stable hash of a string. */
export function fnv1a(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  return (hash >>> 0).toString(36);
}
