import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/settings", () => ({ getSettings: () => ({ vllmBinDir: null }) }));
vi.mock("@/lib/hf/cache", () => ({ findCachedRepo: async () => null }));

import { parseRegistry, preflightIssues, type PreflightFacts } from "./preflight";

const supported = new Set(["Qwen3ForCausalLM", "BailingMoeV3ForCausalLM"]);
const facts = (over: Partial<PreflightFacts>): PreflightFacts => ({
  cached: true,
  config: { architectures: ["Qwen3ForCausalLM"] },
  supportedArchitectures: supported,
  ...over,
});

describe("preflightIssues", () => {
  it("passes a normal cached model", () => {
    expect(preflightIssues("Qwen/Qwen3-8B", {}, facts({}))).toEqual([]);
  });

  it("passes a model that is not downloaded yet", () => {
    expect(preflightIssues("Qwen/Qwen3-8B", {}, facts({ cached: false, config: null }))).toEqual([]);
  });

  it("flags a partly downloaded (gated) repo", () => {
    const [issue] = preflightIssues("google/gemma-3-4b-it", {}, facts({ config: null }));
    expect(issue).toMatch(/no config\.json/);
  });

  it("flags a checkpoint with no architecture", () => {
    const [issue] = preflightIssues("google/timesfm-3.0-pytorch", {}, facts({ config: {} }));
    expect(issue).toMatch(/not a model vLLM can serve/);
  });

  it("flags an unsupported architecture and suggests remote code when the repo ships some", () => {
    const [issue] = preflightIssues(
      "LiquidAI/LFM3-Omni-2B",
      {},
      facts({ config: { architectures: ["Lfm3OmniForConditionalGeneration"], auto_map: {} } }),
    );
    expect(issue).toMatch(/does not support Lfm3OmniForConditionalGeneration/);
    expect(issue).toMatch(/--trust-remote-code/);
  });

  it("skips the architecture check when the registry is unknown", () => {
    expect(
      preflightIssues("x/y", {}, facts({ config: { architectures: ["Anything"] }, supportedArchitectures: null })),
    ).toEqual([]);
  });

  it("flags a bare-word --chat-template", () => {
    const [issue] = preflightIssues("inclusionAI/Ling-3.0-tiny", { "chat-template": "ling3" }, facts({}));
    expect(issue).toMatch(/--chat-template "ling3"/);
  });

  it("accepts an inline template", () => {
    expect(preflightIssues("x/y", { "chat-template": "{{ messages }}" }, facts({}))).toEqual([]);
  });
});

describe("parseRegistry", () => {
  it("reads architecture keys", () => {
    const src = `_TEXT = {\n    "BailingMoeV3ForCausalLM": ("bailing_moe_v3", "BailingMoeV3ForCausalLM"),\n    "Qwen3ForCausalLM": ("qwen3", "Qwen3ForCausalLM"),\n}`;
    expect([...parseRegistry(src)]).toEqual(["BailingMoeV3ForCausalLM", "Qwen3ForCausalLM"]);
  });
});

describe("preflightIssues for decision models", () => {
  const decision = { architectures: ["NemotronForDecision"], auto_map: { AutoModel: "x" } };

  it("replaces the --trust-remote-code advice with the decision-specific check", () => {
    const issues = preflightIssues("nvidia/NVIDIA-Nemotron-3.5-Decision-8B-BF16", {}, facts({ config: decision }));
    expect(issues.join(" ")).not.toMatch(/turning on --trust-remote-code/);
    expect(issues.join(" ")).toMatch(/does not include NemotronForDecision/);
    expect(issues.join(" ")).toMatch(/Set --max-model-len/);
  });

  it("passes a correctly configured launch on a vLLM that supports it", () => {
    const issues = preflightIssues(
      "nvidia/NVIDIA-Nemotron-3.5-Decision-8B-BF16",
      { "max-model-len": 16385, "max-num-batched-tokens": 16385 },
      facts({ config: decision, supportedArchitectures: new Set([...supported, "NemotronForDecision"]) }),
    );
    expect(issues).toEqual([]);
  });
});
