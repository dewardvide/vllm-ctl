import { fail, guard, ok, readJson } from "@/lib/server/api";
import { chatErrorMessage } from "@/lib/vllm/chat";
import {
  buildDecisionBody,
  DECISION_ENDPOINT,
  validateDecisionRequest,
  type DecisionRequest,
} from "@/lib/vllm/decision";
import { baseUrl } from "@/lib/vllm/host";
import { supervisor } from "@/lib/vllm/supervisor";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * One decision request against a live decision-model deployment, proxied to
 * the engine's `/v1/systemone`.
 *
 * Proxied for the same reasons as `chat`: the engine may be bound where the
 * browser cannot reach it, and it sends no CORS headers. A flat route taking
 * `runId` in the body, like its neighbours.
 *
 * Answers come back whole (the model streams nothing), so the latency measured
 * here is the full round trip the way an agent calling the model would see it.
 */
export async function POST(req: Request) {
  return guard(async () => {
    const { runId, request } = await readJson<{ runId: number; request: DecisionRequest }>(req);

    if (!Number.isInteger(runId)) return fail("Invalid run id.");
    const invalid = validateDecisionRequest(request);
    if (invalid) return fail(invalid);

    const live = supervisor().list().find((d) => d.runId === runId);
    if (!live) return fail("That deployment is no longer running.", 409);
    if (live.status !== "healthy") return fail(`${live.name} is not ready yet (${live.status}).`, 409);
    if (live.task !== "decision") {
      return fail(`${live.name} is not a decision model. Use the chat panel instead.`, 409);
    }

    const started = performance.now();
    let upstream: Response;
    try {
      upstream = await fetch(`${baseUrl(live.host, live.port)}${DECISION_ENDPOINT}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(buildDecisionBody(live.servedName ?? live.model, request)),
        signal: req.signal,
      });
    } catch (err) {
      if (req.signal.aborted) return fail("Cancelled.", 499);
      return fail(`Could not reach ${live.name} on ${live.host}:${live.port} — ${(err as Error).message}`, 502);
    }

    const text = await upstream.text().catch(() => "");
    const latencyMs = performance.now() - started;

    if (!upstream.ok) {
      if (upstream.status === 404) {
        return fail(
          `${live.name} has no ${DECISION_ENDPOINT} endpoint. The installed vLLM loaded the model but ` +
            "does not serve decisions; it needs a build with NemotronForDecision support.",
          502,
        );
      }
      return fail(decisionErrorMessage(text, upstream.status), upstream.status);
    }

    let response: unknown;
    try {
      response = JSON.parse(text);
    } catch {
      return fail("The engine answered with something that is not JSON.", 502);
    }
    return ok({ response, latencyMs });
  });
}

/** FastAPI validation errors arrive as `{ detail }`; the rest as OpenAI-style errors. */
function decisionErrorMessage(body: string, status: number): string {
  try {
    const { detail } = JSON.parse(body) as { detail?: unknown };
    if (typeof detail === "string" && detail) return detail;
    if (Array.isArray(detail) && detail.length > 0) {
      return detail
        .map((d) => (d && typeof d === "object" && "msg" in d ? String((d as { msg: unknown }).msg) : JSON.stringify(d)))
        .join("; ");
    }
  } catch {
    /* fall through */
  }
  return chatErrorMessage(body, status);
}
