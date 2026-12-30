# Notice

Jigworks uses third-party code, and each part keeps its own licence. Jigworks' own licence is in `LICENSE.md`. This file covers the third-party code kept in the repo. The platform serves it at `/third-party-licences.md`, followed by every package that the platform Worker and its pages ship, each with its licence. `scripts/write-third-party-licences.mjs` adds those from the bundles themselves, each time the pages are built.

## ts-rust

The Checker runs ts-rust's WebAssembly module (`vendor/ts-rust-wasm`): MIT, copyright T3 Tools Inc. The module includes code from TypeScript (Apache-2.0, with its `NOTICE`), Go (BSD-3-Clause), Unicode data (Unicode License v3) and vscode-languageserver-node (MIT). Those licences, and TypeScript's `NOTICE`, are in `vendor/ts-rust-wasm/licenses/`.

## Workers runtime types

The Templates' `worker-configuration.d.ts` includes the Workers runtime types, which `wrangler types` generates: Apache-2.0, copyright Cloudflare and Microsoft Corporation. The file keeps their notices, and the Apache License's full text is in `vendor/ts-rust-wasm/licenses/TypeScript-LICENSE.txt`.

## vitest

The Tester's `src/tester/runtime.ts` and `src/tester/types/vitest.d.ts` copy parts of vitest:

```text
MIT License

Copyright (c) 2021-Present VoidZero Inc. and Vitest contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
