import { afterEach, expect, it, vi } from "vitest";

const live = [
  { runId: 1, backend: "vllm", task: "decision", name: "decider", model: "nvidia/NVIDIA-Nemotron-3.5-Decision-8B-BF16", servedName: null, status: "healthy", host: "0.0.0.0", port: 8000 },
  { runId: 2, backend: "vllm", task: "generate", name: "chatter", model: "Qwen/Qwen3-8B", servedName: null, status: "healthy", host: "127.0.0.1", port: 8001 },
];
vi.mock("@/lib/vllm/supervisor", () => ({ supervisor: () => ({ list: () => live }) }));

import { POST } from "./route";
import { EXAMPLE_DECISION } from "@/lib/vllm/decision";

afterEach(() => vi.unstubAllGlobals());

const request = (runId = 1, body: unknown = { ...EXAMPLE_DECISION, attentionLayout: "state_sees_no_questions" }) =>
  new Request("http://localhost/api/deployments/decide", { method: "POST", body: JSON.stringify({ runId, request: body }) });

it("proxies to /v1/systemone with the model name and layout, and times the round trip", async () => {
  const answers = { answers: { team: { choice: "operations" } }, usage: { prompt_tokens: 120 } };
  const fetcher = vi.fn().mockResolvedValue(new Response(JSON.stringify(answers)));
  vi.stubGlobal("fetch", fetcher);

  const res = await POST(request());
  expect(res.status).toBe(200);
  const out = await res.json();
  expect(out.response).toEqual(answers);
  expect(typeof out.latencyMs).toBe("number");

  const [url, init] = fetcher.mock.calls[0];
  expect(url).toBe("http://127.0.0.1:8000/v1/systemone");
  const body = JSON.parse(init.body);
  expect(body.model).toBe("nvidia/NVIDIA-Nemotron-3.5-Decision-8B-BF16");
  expect(body.read_kwargs).toEqual({ decision_attention_layout: "state_sees_no_questions" });
  expect(body).not.toHaveProperty("attentionLayout");
});

it("refuses generation deployments and invalid requests before calling the engine", async () => {
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  expect((await POST(request(2))).status).toBe(409);
  const bad = await POST(request(1, { state: "x", questions: {} }));
  expect(bad.status).toBe(400);
  expect((await bad.json()).error).toMatch(/at least one question/);
  expect(fetcher).not.toHaveBeenCalled();
});

it("explains a missing endpoint and passes FastAPI validation errors through", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("Not Found", { status: 404 })));
  const missing = await POST(request());
  expect(missing.status).toBe(502);
  expect((await missing.json()).error).toMatch(/NemotronForDecision support/);

  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue(new Response(JSON.stringify({ detail: [{ msg: "input exceeds 16384 tokens" }] }), { status: 400 })),
  );
  const tooLong = await POST(request());
  expect(tooLong.status).toBe(400);
  expect((await tooLong.json()).error).toBe("input exceeds 16384 tokens");
});
