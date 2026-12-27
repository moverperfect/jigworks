# ts-rust's WebAssembly module

Nobody publishes ts-rust's WebAssembly module, so we build it ourselves (ADR 0002) on a Linux build machine with at least 8 GB and 8 CPUs. The result goes in `vendor/ts-rust-wasm`, with a `BUILD.md` recording the commit, the toolchain, the size and the hash.

The pinned ts-rust commit and the toolchain versions are at the top of `build.sh`. Rebuild only when we decide to move the pin.

## Rebuild

The build machine needs at least 8 GB of memory for the fat-LTO step. On a Linux machine, from the repo root:

```sh
bash tools/ts-rust-wasm/build.sh
rm -rf vendor/ts-rust-wasm
cp -r ~/ts-rust-build/out/ts-rust-wasm vendor/ts-rust-wasm
pnpm generate && pnpm exec vitest run test/checks.test.ts
```

To build on another Linux host, run `build.sh` there and copy `~/ts-rust-build/out/ts-rust-wasm` back.

`build.sh` installs rustup, Rust, Node and binaryen into the build machine's home directory the first time, and nothing system-wide. It refuses to build if the checkout isn't exactly the pinned commit.
