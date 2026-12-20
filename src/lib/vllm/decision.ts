/**
 * Decision models: checkpoints that score options instead of generating text.
 *
 * NVIDIA's Nemotron 3.5 Decision is the first of these the app knows about. It
 * reads `state` plus named `questions` in one forward pass and returns
 * probabilities through `/v1/systemone`; it has no chat endpoint, streams
 * nothing and produces no tokens. Almost every assumption the rest of the app
 * makes about a deployment (a chat panel, tokens per second, GuideLLM) is wrong
 * for it, so this module is where the differences live.
 *
 * Pure and dependency-free, like `argv.ts` and `chat.ts`: the route handlers,
 * the preflight check and the browser panel all share one definition.
 *
 * Source for every limit below: the Hugging Face model cards for
 * nvidia/NVIDIA-Nemotron-3.5-Decision-8B-BF16 and -NVFP4 (December 2026).
 */

import type { FlagValue } from "@/lib/vllm/argv";

/** What a deployment does with a request. Everything before this was "generate". */
export type ModelTask = "generate" | "decision";

/** `architectures` entries that mark a decision model. */
export const DECISION_ARCHITECTURES: readonly string[] = ["NemotronForDecision"];

/** The model card's per-read input ceiling, in tokens. */
export const DECISION_MAX_INPUT_TOKENS = 131_072;

/**
 * vLLM reserves one position for the readout step, so `--max-model-len` must
 * be the input budget plus one. A read must also fit in one scheduling step,
 * so `--max-num-batched-tokens` has to be at least as large.
 */
export const DECISION_READOUT_TOKENS = 1;

/** The card's upper bound on options per `choice` or `score` question in vLLM. */
export const DECISION_MAX_OPTIONS = 256;

/**
 * Where the preset starts. The card's example uses 32,768, but on a 24 GiB
 * card that leaves almost nothing once ~17 GB of BF16 weights are resident;
 * 16,384 input tokens is the size that reliably fits.
 */
export const DECISION_PRESET_INPUT_TOKENS = 16_384;

export const DECISION_ENDPOINT = "/v1/systemone";

export function isDecisionArchitecture(architectures: readonly unknown[] | null | undefined): boolean {
  if (!Array.isArray(architectures)) return false;
  return architectures.some((a) => typeof a === "string" && DECISION_ARCHITECTURES.includes(a));
}

export function taskForArchitectures(architectures: readonly unknown[] | null | undefined): ModelTask {
  return isDecisionArchitecture(architectures) ? "decision" : "generate";
}

/** `--max-model-len` vLLM will use when none is passed. */
export function defaultMaxModelLen(arch: {
  architectures?: readonly unknown[] | null;
  maxPositionEmbeddings: number | null;
}): number {
  if (isDecisionArchitecture(arch.architectures)) {
    return DECISION_MAX_INPUT_TOKENS + DECISION_READOUT_TOKENS;
  }
  return arch.maxPositionEmbeddings ?? 8192;
}

/** The flags the model card's vLLM command uses, sized for `inputTokens`. */
export function decisionPresetFlags(
  inputTokens: number = DECISION_PRESET_INPUT_TOKENS,
): Record<string, FlagValue> {
  const len = Math.min(inputTokens, DECISION_MAX_INPUT_TOKENS) + DECISION_READOUT_TOKENS;
  return {
    dtype: "bfloat16",
    "max-model-len": len,
    "max-num-batched-tokens": len,
  };
}

/** True when a checkpoint's quantization config carries NVFP4 layers. */
export function hasNvfp4Weights(config: object | null): boolean {
  const q = (config as { quantization_config?: unknown } | null)?.quantization_config;
  if (!q || typeof q !== "object") return false;
  return JSON.stringify(q).includes("NVFP4");
}

function flagNumber(flags: Record<string, FlagValue>, key: string): number | null {
  const v = flags[key];
  const n = typeof v === "number" ? v : Number.parseFloat(String(v ?? ""));
  return Number.isFinite(n) ? n : null;
}

export interface DecisionPreflightFacts {
  config: { architectures?: unknown; quantization_config?: unknown } | null;
  /** Architectures the installed vLLM registers; null when unknown. */
  supportedArchitectures: Set<string> | null;
  /** Compute capability of GPU 0, e.g. 8.6 for an RTX 3090; null when unknown. */
  computeCapability: number | null;
}

/**
 * Launch problems specific to decision models, worded for the person about to
 * press start. Returns [] for any other model.
 *
 * The architecture check replaces the generic one in `preflight.ts`: for this
 * model, turning on --trust-remote-code is the wrong advice. vLLM's
 * Transformers fallback cannot serve `/v1/systemone`; only a vLLM build with
 * native `NemotronForDecision` support can.
 */
export function decisionPreflightIssues(
  flags: Record<string, FlagValue>,
  facts: DecisionPreflightFacts,
): string[] {
  const archs = Array.isArray(facts.config?.architectures) ? facts.config.architectures : [];
  if (!isDecisionArchitecture(archs)) return [];

  const issues: string[] = [];

  if (facts.supportedArchitectures) {
    const missing = DECISION_ARCHITECTURES.filter(
      (a) => archs.includes(a) && !facts.supportedArchitectures!.has(a),
    );
    if (missing.length > 0) {
      issues.push(
        `The installed vLLM does not include ${missing.join(", ")}. NVIDIA ships it in the ` +
          "vllm/vllm-openai:nemotron-3.5-decision-8b image; upgrade the vLLM in your virtualenv to a " +
          "release that registers it. --trust-remote-code will not help: the Transformers fallback " +
          `cannot serve ${DECISION_ENDPOINT}.`,
      );
    }
  }

  if (hasNvfp4Weights(facts.config) && facts.computeCapability != null && facts.computeCapability < 10) {
    issues.push(
      `This is the NVFP4 build, which needs a Blackwell GPU (compute capability 10.0 or newer); this ` +
        `GPU is ${facts.computeCapability.toFixed(1)}. Use nvidia/NVIDIA-Nemotron-3.5-Decision-8B-BF16 instead.`,
    );
  }

  const maxLen = flagNumber(flags, "max-model-len");
  const batched = flagNumber(flags, "max-num-batched-tokens");
  const ceiling = DECISION_MAX_INPUT_TOKENS + DECISION_READOUT_TOKENS;
  const preset = DECISION_PRESET_INPUT_TOKENS + DECISION_READOUT_TOKENS;

  if (maxLen == null) {
    issues.push(
      `Set --max-model-len. Left unset, vLLM sizes for ${ceiling.toLocaleString("en-US")}-token reads, ` +
        `which will not fit on most single GPUs. Start with ${preset.toLocaleString("en-US")} ` +
        `(${DECISION_PRESET_INPUT_TOKENS.toLocaleString("en-US")} input tokens plus one for the readout step).`,
    );
  } else if (maxLen > ceiling) {
    issues.push(
      `--max-model-len ${maxLen.toLocaleString("en-US")} is above the model's limit of ` +
        `${ceiling.toLocaleString("en-US")} (${DECISION_MAX_INPUT_TOKENS.toLocaleString("en-US")} input tokens plus one).`,
    );
  }

  if (maxLen != null && (batched == null || batched < maxLen)) {
    issues.push(
      `Each read must fit in one scheduling step: set --max-num-batched-tokens to at least ` +
        `--max-model-len (${maxLen.toLocaleString("en-US")}).` +
        (batched == null ? " vLLM's default is smaller, so long inputs would be rejected." : ""),
    );
  }

  return issues;
}

/* -------------------------------------------------------------------------- */
/* the /v1/systemone wire format                                              */
/* -------------------------------------------------------------------------- */

export type DecisionQuestion =
  | { type: "choice"; instructions: string; criteria: Record<string, string> | string[] }
  | { type: "noul"; instructions: string }
  | { type: "score"; instructions: string; criteria: string[] };

export type AttentionLayout = "state_sees_own_question" | "state_sees_no_questions";

export interface DecisionRequest {
  state: string | Record<string, unknown>;
  questions: Record<string, DecisionQuestion>;
  /** Per-request override; omitted means the server's default layout. */
  attentionLayout?: AttentionLayout | null;
}

export interface DecisionRequestBody {
  model: string;
  state: string | Record<string, unknown>;
  questions: Record<string, DecisionQuestion>;
  read_kwargs?: { decision_attention_layout: AttentionLayout };
}

/** The model card's own example, used to prefill the test panel. */
export const EXAMPLE_DECISION: { state: Record<string, unknown>; questions: Record<string, DecisionQuestion> } = {
  state: { ticket: "The service is down." },
  questions: {
    team: {
      type: "choice",
      instructions: "Which team should handle this ticket?",
      criteria: { billing: "Payments and invoices", operations: "Service outages" },
    },
    urgent: { type: "noul", instructions: "Does the ticket need urgent attention?" },
    severity: {
      type: "score",
      instructions: "How severe is the service impact?",
      criteria: ["Low impact", "Degraded service", "Service unavailable"],
    },
  },
};

function optionLabels(q: DecisionQuestion): string[] {
  if (q.type === "noul") return ["false", "true"];
  return Array.isArray(q.criteria) ? q.criteria : Object.keys(q.criteria);
}

/**
 * Checks a request before it leaves the app. Returns a message for the first
 * problem, or null. The engine would reject these too, but with an error
 * written for an API client rather than for someone typing into a form.
 */
export function validateDecisionRequest(req: unknown): string | null {
  if (!req || typeof req !== "object") return "Send a decision request.";
  const { state, questions } = req as Partial<DecisionRequest>;

  if (typeof state === "string") {
    if (!state.trim()) return "State is empty. Give the model something to decide about.";
  } else if (!state || typeof state !== "object" || Array.isArray(state)) {
    return "State must be text or a JSON object.";
  }

  if (!questions || typeof questions !== "object" || Array.isArray(questions)) {
    return "Questions must be a JSON object keyed by question name.";
  }
  const entries = Object.entries(questions);
  if (entries.length === 0) return "Ask at least one question.";

  for (const [name, q] of entries) {
    if (!q || typeof q !== "object") return `Question "${name}" must be an object.`;
    const { type, instructions } = q as Partial<DecisionQuestion>;
    if (type !== "choice" && type !== "noul" && type !== "score") {
      return `Question "${name}" has type ${JSON.stringify(type)}; use "choice", "noul" (yes/no) or "score".`;
    }
    if (typeof instructions !== "string" || !instructions.trim()) {
      return `Question "${name}" needs instructions.`;
    }
    if (type === "noul") continue;

    const criteria = (q as { criteria?: unknown }).criteria;
    const valid =
      type === "score"
        ? Array.isArray(criteria) && criteria.every((c) => typeof c === "string")
        : (Array.isArray(criteria) && criteria.every((c) => typeof c === "string")) ||
          (!!criteria &&
            typeof criteria === "object" &&
            !Array.isArray(criteria) &&
            Object.values(criteria).every((c) => typeof c === "string"));
    if (!valid) {
      return type === "score"
        ? `Question "${name}" needs criteria: a list of levels, lowest first.`
        : `Question "${name}" needs criteria: a list of options, or an object of option: description.`;
    }
    const n = optionLabels(q as DecisionQuestion).length;
    if (n < 2) return `Question "${name}" needs at least two options.`;
    if (n > DECISION_MAX_OPTIONS) {
      return `Question "${name}" has ${n} options; vLLM accepts at most ${DECISION_MAX_OPTIONS}.`;
    }
  }
  return null;
}

export function buildDecisionBody(model: string, req: DecisionRequest): DecisionRequestBody {
  const body: DecisionRequestBody = { model, state: req.state, questions: req.questions };
  if (req.attentionLayout) body.read_kwargs = { decision_attention_layout: req.attentionLayout };
  return body;
}

/**
 * Text typed into the state box: a JSON object when it parses as one,
 * otherwise the text itself. The model accepts both.
 */
export function parseStateInput(text: string): string | Record<string, unknown> {
  const t = text.trim();
  if (t.startsWith("{")) {
    try {
      const v = JSON.parse(t);
      if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
    } catch {
      /* not JSON: send it as text */
    }
  }
  return text;
}

/* -------------------------------------------------------------------------- */
/* reading answers                                                            */
/* -------------------------------------------------------------------------- */

export interface AnswerSummary {
  name: string;
  type: DecisionQuestion["type"] | "unknown";
  /** The one-line result: the chosen option, P(true), or the expected level. */
  headline: string;
  /** Per-option probabilities, in the request's option order when known. */
  probabilities: { label: string; p: number }[];
  confidence: number | null;
}

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function readProbabilities(raw: unknown, labels: string[]): { label: string; p: number }[] {
  if (Array.isArray(raw)) {
    return raw
      .map((p, i) => ({ label: labels[i] ?? String(i), p: num(p) }))
      .filter((x): x is { label: string; p: number } => x.p != null);
  }
  if (raw && typeof raw === "object") {
    return Object.entries(raw as Record<string, unknown>)
      .map(([label, p]) => ({ label, p: num(p) }))
      .filter((x): x is { label: string; p: number } => x.p != null);
  }
  return [];
}

/**
 * Turns one entry of the response's `answers` into something a panel can draw.
 *
 * Deliberately tolerant. The card documents the fields (`choice`, `noul`,
 * `score`, `probabilities`, `confidence`) but not every shape, and the format
 * is NVIDIA's own and young; an unexpected answer should still render, as raw
 * JSON in the worst case, rather than break the panel.
 */
export function summariseAnswer(
  name: string,
  answer: unknown,
  question: DecisionQuestion | undefined,
): AnswerSummary {
  const a = (answer && typeof answer === "object" ? answer : {}) as Record<string, unknown>;
  const type = question?.type ?? ("choice" in a ? "choice" : "noul" in a ? "noul" : "score" in a ? "score" : "unknown");
  const labels = question ? optionLabels(question) : [];
  const probabilities = readProbabilities(a.probabilities ?? a.level_probabilities, labels);
  const confidence = num(a.confidence);

  let headline: string;
  if (type === "choice" && a.choice != null) {
    headline = String(a.choice);
  } else if (type === "noul" && num(a.noul) != null) {
    headline = `P(true) = ${(num(a.noul)! * 100).toFixed(1)}%`;
  } else if (type === "score" && num(a.score) != null) {
    const s = num(a.score)!;
    const nearest = labels[Math.round(s)];
    headline = `level ${s.toFixed(2)}` + (nearest ? ` — nearest: ${nearest}` : "");
  } else {
    headline = JSON.stringify(answer);
  }

  return { name, type, headline, probabilities, confidence };
}
