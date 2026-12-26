import { afterEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error A build script, so it has no types.
import { deliverSoon } from "../scripts/deliver-soon.mjs";

// The Builder's and the Test bundler's bundles hold this function
// (scripts/pack-tester.mjs), which test/builder.test.ts checks.

describe("how esbuild's Go program gets its messages", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("delivers them without a timer for each, but lets go of the thread now and then", async () => {
    const timers = vi.spyOn(globalThis, "setTimeout");
    const delivered = await new Promise<number[]>((resolve) => {
      const got: number[] = [];
      for (let i = 0; i < 160; i++) deliverSoon(() => got.push(i) === 160 && resolve(got));
    });
    expect(delivered.sort((a, b) => a - b)).toEqual(Array.from({ length: 160 }, (_, i) => i));
    expect(timers).toHaveBeenCalledTimes(10);
  });

  it("holds up nobody else's when a timer never fires, as a cancelled request's doesn't", async () => {
    const timers = vi.spyOn(globalThis, "setTimeout").mockReturnValue(0 as never);
    for (let i = 0; i < 16; i++) deliverSoon(() => {});
    expect(timers).toHaveBeenCalledTimes(1);
    timers.mockRestore();
    let got = 0;
    for (let i = 0; i < 160; i++) deliverSoon(() => got++);
    await vi.waitFor(() => expect(got).toBe(160));
  });
});
