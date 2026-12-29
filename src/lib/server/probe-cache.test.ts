import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { cachedProbe } from "./probe-cache";

let dir: string;
let exe: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "vllm-admin-probe-"));
  exe = path.join(dir, "tool");
  fs.writeFileSync(exe, "v1");
  globalThis.__vllmAdminProbes = undefined;
});

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

it("runs once per executable, including for concurrent callers", async () => {
  const probe = vi.fn(async () => "1.0.0");
  const both = await Promise.all([cachedProbe("t", exe, probe), cachedProbe("t", exe, probe)]);
  expect(both).toEqual(["1.0.0", "1.0.0"]);
  expect(await cachedProbe("t", exe, probe)).toBe("1.0.0");
  expect(probe).toHaveBeenCalledTimes(1);
});

it("runs again when the executable changes", async () => {
  await cachedProbe("t", exe, async () => "1.0.0");
  fs.writeFileSync(exe, "version two");
  expect(await cachedProbe("t", exe, async () => "2.0.0")).toBe("2.0.0");
});

it("runs again on refresh", async () => {
  await cachedProbe("t", exe, async () => "1.0.0");
  expect(await cachedProbe("t", exe, async () => "2.0.0", { refresh: true })).toBe("2.0.0");
  expect(await cachedProbe("t", exe, async () => "unused")).toBe("2.0.0");
});

it("does not remember a failure", async () => {
  await expect(
    cachedProbe("t", exe, async () => {
      throw new Error("timed out");
    }),
  ).rejects.toThrow("timed out");
  expect(await cachedProbe("t", exe, async () => "1.0.0")).toBe("1.0.0");
});

it("keeps a refreshed answer when the run it replaced fails late", async () => {
  let failOld!: (e: Error) => void;
  const old = cachedProbe("t", exe, () => new Promise<string>((_, reject) => (failOld = reject)));
  await cachedProbe("t", exe, async () => "2.0.0", { refresh: true });
  failOld(new Error("late"));
  await expect(old).rejects.toThrow("late");
  expect(await cachedProbe("t", exe, async () => "unused")).toBe("2.0.0");
});
