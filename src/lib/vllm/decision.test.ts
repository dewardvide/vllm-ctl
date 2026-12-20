import { describe, expect, it } from "vitest";

import bf16Config from "./__fixtures__/nemotron-3.5-decision-8b-bf16.config.json";
import {
  buildDecisionBody,
  decisionPreflightIssues,
  decisionPresetFlags,
  defaultMaxModelLen,
  EXAMPLE_DECISION,
  hasNvfp4Weights,
  parseStateInput,
  summariseAnswer,
  taskForArchitectures,
  validateDecisionRequest,
  type DecisionPreflightFacts,
} from "./decision";

// The NVFP4 checkpoint's quantization_config, trimmed to two layers.
const nvfp4Config = {
  ...bf16Config,
  quantization_config: {
    quant_method: "modelopt",
    quant_algo: "MIXED_PRECISION",
    quantized_layers: {
      "model.layers.0.self_attn.q_proj": { quant_algo: "FP8" },
      "model.layers.4.mlp.gate_proj": { quant_algo: "NVFP4", group_size: 16 },
    },
  },
};

const facts = (over: Partial<DecisionPreflightFacts> = {}): DecisionPreflightFacts => ({
  config: bf16Config,
  supportedArchitectures: new Set(["NemotronForDecision", "LlamaForCausalLM"]),
  computeCapability: 8.6,
  ...over,
});

const preset = decisionPresetFlags();

describe("detection", () => {
  it("recognises the real checkpoint's architecture", () => {
    expect(taskForArchitectures(bf16Config.architectures)).toBe("decision");
    expect(taskForArchitectures(["Qwen3ForCausalLM"])).toBe("generate");
    expect(taskForArchitectures(undefined)).toBe("generate");
  });

  it("defaults decision reads to the card's 131,072 + 1, not max_position_embeddings", () => {
    expect(defaultMaxModelLen({ architectures: bf16Config.architectures, maxPositionEmbeddings: 262144 })).toBe(131073);
    expect(defaultMaxModelLen({ architectures: ["Qwen3ForCausalLM"], maxPositionEmbeddings: 40960 })).toBe(40960);
  });

  it("finds NVFP4 layers in a mixed-precision export", () => {
    expect(hasNvfp4Weights(nvfp4Config)).toBe(true);
    expect(hasNvfp4Weights(bf16Config)).toBe(false);
  });
});

describe("decisionPresetFlags", () => {
  it("sets both token limits to input + 1 and BF16", () => {
    expect(preset).toEqual({ dtype: "bfloat16", "max-model-len": 16385, "max-num-batched-tokens": 16385 });
    expect(decisionPresetFlags(32768)["max-model-len"]).toBe(32769);
    expect(decisionPresetFlags(1_000_000)["max-model-len"]).toBe(131073);
  });
});

describe("decisionPreflightIssues", () => {
  it("passes the preset on a supported install", () => {
    expect(decisionPreflightIssues(preset, facts())).toEqual([]);
  });

  it("ignores other models", () => {
    expect(decisionPreflightIssues({}, facts({ config: { architectures: ["Qwen3ForCausalLM"] } }))).toEqual([]);
  });

  it("says which vLLM is needed, and not to reach for --trust-remote-code", () => {
    const [issue] = decisionPreflightIssues(preset, facts({ supportedArchitectures: new Set(["LlamaForCausalLM"]) }));
    expect(issue).toMatch(/does not include NemotronForDecision/);
    expect(issue).toMatch(/--trust-remote-code will not help/);
  });

  it("stops NVFP4 on a pre-Blackwell GPU and points at BF16", () => {
    const issues = decisionPreflightIssues(preset, facts({ config: nvfp4Config }));
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatch(/Blackwell/);
    expect(issues[0]).toMatch(/Decision-8B-BF16/);
    expect(decisionPreflightIssues(preset, facts({ config: nvfp4Config, computeCapability: 12.0 }))).toEqual([]);
    expect(decisionPreflightIssues(preset, facts({ config: nvfp4Config, computeCapability: null }))).toEqual([]);
  });

  it("asks for an explicit --max-model-len", () => {
    expect(decisionPreflightIssues({}, facts())[0]).toMatch(/Set --max-model-len.*16,385/);
  });

  it("rejects a length over the model's limit", () => {
    const issues = decisionPreflightIssues({ "max-model-len": 200000, "max-num-batched-tokens": 200000 }, facts());
    expect(issues[0]).toMatch(/above the model's limit of 131,073/);
  });

  it("requires a read to fit in one scheduling step", () => {
    expect(decisionPreflightIssues({ "max-model-len": 16385 }, facts())[0]).toMatch(/max-num-batched-tokens.*default is smaller/);
    expect(decisionPreflightIssues({ "max-model-len": "16385", "max-num-batched-tokens": "8192" }, facts())[0]).toMatch(
      /at least --max-model-len \(16,385\)/,
    );
  });
});

describe("requests", () => {
  it("accepts the model card's example", () => {
    expect(validateDecisionRequest(EXAMPLE_DECISION)).toBeNull();
  });

  it.each([
    [{ state: "", questions: EXAMPLE_DECISION.questions }, /State is empty/],
    [{ state: [1], questions: EXAMPLE_DECISION.questions }, /text or a JSON object/],
    [{ state: "x", questions: {} }, /at least one question/],
    [{ state: "x", questions: { q: { type: "rank", instructions: "?" } } }, /use "choice", "noul"/],
    [{ state: "x", questions: { q: { type: "noul", instructions: " " } } }, /needs instructions/],
    [{ state: "x", questions: { q: { type: "score", instructions: "?", criteria: { a: "b" } } } }, /list of levels/],
    [{ state: "x", questions: { q: { type: "choice", instructions: "?", criteria: ["only"] } } }, /at least two/],
    [
      { state: "x", questions: { q: { type: "choice", instructions: "?", criteria: Array.from({ length: 257 }, (_, i) => `o${i}`) } } },
      /at most 256/,
    ],
  ])("rejects %j", (req, message) => {
    expect(validateDecisionRequest(req)).toMatch(message);
  });

  it("puts the attention layout in read_kwargs only when chosen", () => {
    expect(buildDecisionBody("m", { ...EXAMPLE_DECISION })).not.toHaveProperty("read_kwargs");
    expect(buildDecisionBody("m", { ...EXAMPLE_DECISION, attentionLayout: "state_sees_no_questions" }).read_kwargs).toEqual({
      decision_attention_layout: "state_sees_no_questions",
    });
  });

  it("sends a JSON object as JSON and anything else as text", () => {
    expect(parseStateInput('{"ticket": "down"}')).toEqual({ ticket: "down" });
    expect(parseStateInput("{not json")).toBe("{not json");
    expect(parseStateInput("The service is down.")).toBe("The service is down.");
  });
});

describe("summariseAnswer", () => {
  const q = EXAMPLE_DECISION.questions;

  it("labels a choice's probability vector with the request's options", () => {
    const s = summariseAnswer("team", { choice: "operations", probabilities: [0.1, 0.9], confidence: 0.8 }, q.team);
    expect(s.headline).toBe("operations");
    expect(s.probabilities).toEqual([
      { label: "billing", p: 0.1 },
      { label: "operations", p: 0.9 },
    ]);
    expect(s.confidence).toBe(0.8);
  });

  it("reads a yes/no probability", () => {
    expect(summariseAnswer("urgent", { noul: 0.934 }, q.urgent).headline).toBe("P(true) = 93.4%");
  });

  it("names the nearest level of a score", () => {
    const s = summariseAnswer("severity", { score: 1.8, probabilities: [0.05, 0.1, 0.85] }, q.severity);
    expect(s.headline).toBe("level 1.80 — nearest: Service unavailable");
    expect(s.probabilities[2]).toEqual({ label: "Service unavailable", p: 0.85 });
  });

  it("falls back to raw JSON for a shape it does not know", () => {
    const s = summariseAnswer("mystery", { verdict: "yes" }, undefined);
    expect(s.type).toBe("unknown");
    expect(s.headline).toBe('{"verdict":"yes"}');
  });
});
