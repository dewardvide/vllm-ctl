"use client";

import { useState } from "react";

import { api, ApiError } from "@/lib/client/api";
import { fixed } from "@/lib/format";
import type { LiveDeployment } from "@/lib/types";
import {
  EXAMPLE_DECISION,
  parseStateInput,
  summariseAnswer,
  validateDecisionRequest,
  type AnswerSummary,
  type AttentionLayout,
  type DecisionQuestion,
  type DecisionRequest,
} from "@/lib/vllm/decision";
import { Button, Empty, Meter, Panel, Problem, Readout } from "@/components/ui/primitives";

/**
 * Test a decision-model deployment.
 *
 * Takes the chat panel's place for models that score options instead of
 * generating text. Same position on the page for the same reason: send a
 * request and watch the engine panel above and the log below react to it.
 *
 * Prefilled with the model card's own example so the first request is one
 * whose answer is known to be sensible.
 */

interface Result {
  answers: AnswerSummary[];
  latencyMs: number;
  usage: unknown;
  raw: unknown;
}

const LAYOUTS: { value: AttentionLayout | ""; label: string }[] = [
  { value: "", label: "server default" },
  { value: "state_sees_own_question", label: "state sees own question" },
  { value: "state_sees_no_questions", label: "state sees no questions" },
];

export function DecisionPanel({ runId, deployment }: { runId: number; deployment: LiveDeployment }) {
  const [stateText, setStateText] = useState(() => JSON.stringify(EXAMPLE_DECISION.state, null, 2));
  const [questionsText, setQuestionsText] = useState(() => JSON.stringify(EXAMPLE_DECISION.questions, null, 2));
  const [layout, setLayout] = useState<AttentionLayout | "">("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<Result | null>(null);
  const [showRaw, setShowRaw] = useState(false);

  const ready = deployment.status === "healthy";

  const submit = async () => {
    setError(null);
    let questions: Record<string, DecisionQuestion>;
    try {
      questions = JSON.parse(questionsText);
    } catch (e) {
      setError(`Questions are not valid JSON: ${(e as Error).message}`);
      return;
    }
    const request: DecisionRequest = {
      state: parseStateInput(stateText),
      questions,
      attentionLayout: layout || null,
    };
    const invalid = validateDecisionRequest(request);
    if (invalid) {
      setError(invalid);
      return;
    }

    setBusy(true);
    try {
      const r = await api.post<{ response: { answers?: Record<string, unknown>; usage?: unknown }; latencyMs: number }>(
        "/api/deployments/decide",
        { runId, request },
      );
      const answers = r.response.answers ?? {};
      setResult({
        answers: Object.entries(answers).map(([name, a]) => summariseAnswer(name, a, questions[name])),
        latencyMs: r.latencyMs,
        usage: r.response.usage ?? null,
        raw: r.response,
      });
    } catch (e) {
      setError(e instanceof ApiError ? e.message : (e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const reset = () => {
    setStateText(JSON.stringify(EXAMPLE_DECISION.state, null, 2));
    setQuestionsText(JSON.stringify(EXAMPLE_DECISION.questions, null, 2));
    setLayout("");
    setResult(null);
    setError(null);
  };

  return (
    <Panel
      label="decide"
      actions={
        <span className="flex gap-1 items-center">
          <Button onClick={() => setShowRaw((s) => !s)} tone={showRaw ? "primary" : "default"} disabled={!result}>
            raw
          </Button>
          <Button onClick={reset}>example</Button>
        </span>
      }
    >
      {!ready ? (
        <div className="hairline-t">
          <Empty
            title={`${deployment.name} is not ready to decide.`}
            hint={
              deployment.status === "loading" || deployment.status === "starting"
                ? "It is still coming up. The panel opens as soon as the engine reports healthy."
                : `The engine is ${deployment.status}. Restart it to send a request.`
            }
          />
        </div>
      ) : (
        <>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3 px-3 py-2.5 hairline-t">
            <label className="flex flex-col gap-1">
              <span className="plate">state — text, or a JSON object</span>
              <textarea
                value={stateText}
                onChange={(e) => setStateText(e.target.value)}
                rows={8}
                spellCheck={false}
                className="resize-y font-mono text-[12px]"
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="plate">questions — choice, noul (yes/no) or score</span>
              <textarea
                value={questionsText}
                onChange={(e) => setQuestionsText(e.target.value)}
                rows={8}
                spellCheck={false}
                className="resize-y font-mono text-[12px]"
              />
            </label>
          </div>

          <div className="flex gap-3 items-end px-3 pb-2.5">
            <label className="flex flex-col gap-1">
              <span className="plate">attention layout</span>
              <select value={layout} onChange={(e) => setLayout(e.target.value as AttentionLayout | "")}>
                {LAYOUTS.map((l) => (
                  <option key={l.value} value={l.value}>
                    {l.label}
                  </option>
                ))}
              </select>
            </label>
            <span className="flex-1" />
            <Button tone="primary" onClick={submit} disabled={busy}>
              {busy ? "deciding" : "decide"}
            </Button>
          </div>

          {error && <Problem>{error}</Problem>}

          {result && (
            <div className="hairline-t">
              <div className="flex flex-wrap gap-x-6 gap-y-2 px-3 py-2">
                <Readout label="round trip" value={fixed(result.latencyMs, 0)} unit="ms" size="sm" />
                <Readout label="questions" value={result.answers.length} size="sm" />
                {usageTokens(result.usage) != null && (
                  <Readout label="input tokens" value={usageTokens(result.usage)!} size="sm" />
                )}
              </div>
              {result.answers.length === 0 ? (
                <Empty title="The engine returned no answers." hint="Open raw to see what it sent back." />
              ) : (
                <ol>
                  {result.answers.map((a) => (
                    <AnswerRow key={a.name} answer={a} />
                  ))}
                </ol>
              )}
              {showRaw && (
                <pre className="px-3 py-2 hairline-t text-[11px] overflow-auto" style={{ maxHeight: 320 }}>
                  {JSON.stringify(result.raw, null, 2)}
                </pre>
              )}
            </div>
          )}
        </>
      )}
    </Panel>
  );
}

function AnswerRow({ answer }: { answer: AnswerSummary }) {
  return (
    <li className="flex gap-3 px-3 py-2 hairline-t">
      <span className="plate w-24 shrink-0 pt-0.5 truncate" title={answer.name}>
        {answer.name}
      </span>
      <div className="min-w-0 flex-1 flex flex-col gap-1.5">
        <div className="flex items-baseline gap-3">
          <span className="text-[13px] break-words">{answer.headline}</span>
          <span className="plate">{answer.type}</span>
          {answer.confidence != null && (
            <span className="plate" title="Not a calibrated probability of being correct.">
              confidence {fixed(answer.confidence, 2)}
            </span>
          )}
        </div>
        {answer.probabilities.length > 0 && (
          <div className="grid gap-1" style={{ gridTemplateColumns: "minmax(6rem, max-content) 1fr 3.5rem" }}>
            {answer.probabilities.map((p) => (
              <ProbabilityBar key={p.label} label={p.label} p={p.p} />
            ))}
          </div>
        )}
      </div>
    </li>
  );
}

function ProbabilityBar({ label, p }: { label: string; p: number }) {
  return (
    <>
      <span className="text-[12px] text-ink-dim truncate" title={label}>
        {label}
      </span>
      <span className="self-center">
        <Meter value={p} max={1} height={4} />
      </span>
      <span className="num text-[12px] text-right">{(p * 100).toFixed(1)}%</span>
    </>
  );
}

function usageTokens(usage: unknown): number | null {
  if (!usage || typeof usage !== "object") return null;
  const u = usage as Record<string, unknown>;
  const n = u.prompt_tokens ?? u.input_tokens ?? u.total_tokens;
  return typeof n === "number" ? n : null;
}
