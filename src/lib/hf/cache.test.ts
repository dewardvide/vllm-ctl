import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { ModelArchInfo } from "@/lib/types";
import { countParams, measureWeights } from "./cache";

/**
 * inclusionAI/Ling-3.0-tiny ships a `model.safetensors.index.json` whose
 * `metadata.total_size` claims 3604 GiB for a 14.7 GiB checkpoint. Trusting it
 * made the "will it fit" panel report the model as 245x too large, so the real
 * weight files must win over the index's self-reported figure.
 */
const BOGUS_INDEX_SIZE = 3_869_925_683_584; // 3604 GiB

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "vllm-admin-cache-"));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function writeIndex(size: number | undefined, params?: number): void {
  const metadata: Record<string, number> = {};
  if (size !== undefined) metadata.total_size = size;
  if (params !== undefined) metadata.total_parameters = params;
  fs.writeFileSync(
    path.join(dir, "model.safetensors.index.json"),
    JSON.stringify({ metadata, weight_map: {} }),
  );
}

function writeShards(...sizes: number[]): number {
  let total = 0;
  sizes.forEach((bytes, i) => {
    fs.writeFileSync(path.join(dir, `model-0000${i}-of-00002.safetensors`), Buffer.alloc(bytes));
    total += bytes;
  });
  return total;
}

describe("measureWeights", () => {
  it("sums the real shard files instead of the index's inflated total_size", async () => {
    writeIndex(BOGUS_INDEX_SIZE);
    const realBytes = writeShards(1000, 2000);

    expect(await measureWeights(dir)).toBe(realBytes);
  });

  it("falls back to the index total_size when no weight files are present", async () => {
    writeIndex(BOGUS_INDEX_SIZE);

    expect(await measureWeights(dir)).toBe(BOGUS_INDEX_SIZE);
  });

  it("returns null when neither files nor an index are available", async () => {
    expect(await measureWeights(dir)).toBeNull();
  });
});

describe("countParams", () => {
  const arch: ModelArchInfo = {
    architectures: ["BailingMoeV3ForCausalLM"],
    modelType: "bailing_moe_v3",
    numParams: null,
    weightBytes: null,
    numHiddenLayers: 24,
    hiddenSize: 1536,
    numAttentionHeads: 16,
    numKeyValueHeads: 16,
    headDim: 128,
    vocabSize: 157184,
    maxPositionEmbeddings: 131072,
    torchDtype: "bfloat16",
    quantization: null,
    slidingWindow: null,
  };

  it("prefers the index's stated total_parameters when present", async () => {
    writeIndex(undefined, 8_000_000_000);
    writeShards(1000, 2000);

    expect(await countParams(dir, arch, 3000)).toBe(8_000_000_000);
  });

  it("derives the count from the measured weight bytes when the index omits it", async () => {
    writeIndex(BOGUS_INDEX_SIZE); // no total_parameters
    const realBytes = writeShards(2000, 2000);

    // bf16 ⇒ 2 bytes/param, so the count tracks the real size, not the index.
    expect(await countParams(dir, arch, realBytes)).toBe(realBytes / 2);
  });
});
