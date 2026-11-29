import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { effectiveBytesPerWeight } from "@/lib/vram/estimate";
import { fetchConfig } from "./search";

/**
 * A model whose safetensors index declares a wildly wrong `total_size` (the
 * real-world inclusionAI/Ling-3.0-tiny case). `fetchConfig` must size the
 * checkpoint from the real blob bytes, never from that figure.
 */
const BOGUS_INDEX_SIZE = 3_869_925_683_584; // 3604 GiB
const REAL_WEIGHT_BYTES = 15_787_992_416; // 14.7 GiB, the true shard sum

const REPO = "inclusionAI/Ling-3.0-tiny";

const CONFIG_JSON = {
  architectures: ["BailingMoeV3ForCausalLM"],
  model_type: "bailing_moe_v3",
  num_hidden_layers: 24,
  hidden_size: 1536,
  num_attention_heads: 16,
  num_key_value_heads: 16,
  head_dim: 128,
  vocab_size: 157184,
  torch_dtype: "bfloat16",
};

let dir: string;

beforeEach(() => {
  // Keep getSettings()/effectiveHfToken() reading from a throwaway data dir.
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "vllm-admin-search-"));
  process.env.VLLM_ADMIN_DATA_DIR = dir;
});

afterEach(() => {
  delete process.env.VLLM_ADMIN_DATA_DIR;
  fs.rmSync(dir, { recursive: true, force: true });
  vi.unstubAllGlobals();
});

function jsonResponse(body: unknown): Response {
  return { ok: true, status: 200, json: async () => body } as unknown as Response;
}

/** Routes the three endpoints fetchConfig touches, and counts blob lookups. */
function stubFetch(opts: { siblingBytes?: number } = {}) {
  const calls = { modelInfo: 0 };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url.includes("/config.json")) return jsonResponse(CONFIG_JSON);
      if (url.includes("model.safetensors.index.json")) {
        return jsonResponse({ metadata: { total_size: BOGUS_INDEX_SIZE } });
      }
      if (url.includes("?blobs=true")) {
        calls.modelInfo += 1;
        return jsonResponse({
          siblings: [
            { rfilename: "model-00001-of-00002.safetensors", size: opts.siblingBytes ?? 0 },
          ],
        });
      }
      return { ok: false, status: 404, json: async () => ({}) } as unknown as Response;
    }),
  );
  return calls;
}

describe("fetchConfig weight sizing", () => {
  it("uses a caller-supplied measured size and ignores the index total_size", async () => {
    const calls = stubFetch();

    const arch = await fetchConfig(REPO, REAL_WEIGHT_BYTES);

    expect(arch?.weightBytes).toBe(REAL_WEIGHT_BYTES);
    expect(arch?.numParams).toBe(Math.round(REAL_WEIGHT_BYTES / effectiveBytesPerWeight(arch!)));
    // No need to ask the hub for blob sizes when the caller already measured them.
    expect(calls.modelInfo).toBe(0);
  });

  it("falls back to summed hub blob sizes rather than the index total_size", async () => {
    const calls = stubFetch({ siblingBytes: REAL_WEIGHT_BYTES });

    const arch = await fetchConfig(REPO);

    expect(arch?.weightBytes).toBe(REAL_WEIGHT_BYTES);
    expect(arch?.weightBytes).not.toBe(BOGUS_INDEX_SIZE);
    expect(calls.modelInfo).toBe(1);
  });
});
