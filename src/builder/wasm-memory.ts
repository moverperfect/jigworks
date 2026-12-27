// How far esbuild's linear memory has grown, for the Build's log line. It
// never shrinks, and esbuild starts one instance and keeps it. It doesn't
// cover the JavaScript heap, which workerd doesn't expose.

let memory: WebAssembly.Memory | undefined;

const instantiate = WebAssembly.instantiate.bind(WebAssembly);
// esbuild is given a compiled module, so an instance comes back alone.
WebAssembly.instantiate = async (module: WebAssembly.Module, imports?: WebAssembly.Imports) => {
  const instance = await instantiate(module, imports);
  memory = Object.values(instance.exports).find((value) => value instanceof WebAssembly.Memory);
  return instance;
};

/** The size of esbuild's linear memory, once it has started. */
export const wasmMemory = (): Record<string, number> => (memory ? { esbuild: memory.buffer.byteLength } : {});
