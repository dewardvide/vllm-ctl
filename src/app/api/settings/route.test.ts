import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, expect, it, vi } from "vitest";

/**
 * The settings page waits for `/api/settings`, so that route must never start
 * a subprocess. Each stand-in tool here logs the arguments of every run.
 */

let dir: string;
let calls: string;
let settingsRoute: typeof import("./route");
let environmentRoute: typeof import("./environment/route");

const runs = () => (fs.existsSync(calls) ? fs.readFileSync(calls, "utf8").trim().split("\n").sort() : []);
const environment = async (query = "") =>
  (await environmentRoute.GET(new Request(`http://localhost/api/settings/environment${query}`))).json();

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "vllm-admin-settings-route-"));
  calls = path.join(dir, "calls");
  process.env.VLLM_ADMIN_DATA_DIR = dir;
  vi.resetModules();
  globalThis.__vllmAdminProbes = undefined;
  for (const [name, version] of [["vllm", "0.26.0"], ["guidellm", "0.7.3"], ["llama-server", "version: 12000"]]) {
    fs.writeFileSync(
      path.join(dir, name),
      `#!${process.execPath}\nrequire("fs").appendFileSync(${JSON.stringify(calls)}, "${name} " + process.argv.slice(2).join(" ") + "\\n");\nconsole.log("${version}");`,
    );
    fs.chmodSync(path.join(dir, name), 0o755);
  }
  const { saveSettings } = await import("@/lib/settings");
  saveSettings({ vllmBinDir: dir, guidellmBinDir: dir, llamaExecutable: path.join(dir, "llama-server") });
  settingsRoute = await import("./route");
  environmentRoute = await import("./environment/route");
});

afterAll(() => {
  globalThis.__vllmAdminDb?.close();
  globalThis.__vllmAdminDb = undefined;
  globalThis.__vllmAdminBench = undefined;
  globalThis.__vllmAdminProbes = undefined;
  delete process.env.VLLM_ADMIN_DATA_DIR;
  fs.rmSync(dir, { recursive: true, force: true });
});

it("returns the settings without running any tool", async () => {
  const body = await (await settingsRoute.GET()).json();
  expect(body.settings.vllmBinDir).toBe(dir);
  expect(body.environment.llama).toEqual({ executable: path.join(dir, "llama-server"), mode: "server" });
  expect(runs()).toEqual([]);
});

it("asks each tool once across visits, and again on refresh", async () => {
  const once = ["guidellm --version", "llama-server --help", "llama-server --version", "vllm --version"];

  const first = await environment();
  expect(first).toMatchObject({ vllmVersion: "0.26.0", guidellmVersion: "0.7.3", llama: { version: "version: 12000", error: null } });
  expect(await environment()).toEqual(first);
  expect(runs()).toEqual(once);

  await environment("?refresh=1");
  expect(runs()).toEqual([...once, ...once].sort());
});
