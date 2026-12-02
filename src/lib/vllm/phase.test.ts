import { describe, expect, it } from "vitest";
import { classifyLogLine, lastErrorLine } from "./phase";

// Lines copied from real failed launches.
const fatal = (line: string) => classifyLogLine(line)?.fatal ?? null;

describe("classifyLogLine fatal rules", () => {
  it("names a model that needs custom code", () => {
    expect(
      fatal(
        "(APIServer pid=1)   Value error, The repository inclusionAI/Ling-3.0-tiny contains custom code which must be executed to correctly load the model.",
      ),
    ).toMatch(/trust-remote-code/);
  });

  it("names an architecture the installed vLLM lacks", () => {
    expect(fatal("ValueError: Model architectures ['FooForCausalLM'] are not supported for now.")).toMatch(
      /does not support this model's architecture/,
    );
  });

  it("explains a bare-word --chat-template", () => {
    expect(
      fatal(
        "ValueError: The supplied chat template string (ling3) appears path-like, but doesn't exist! Tried: ling3",
      ),
    ).toMatch(/--chat-template must be a file path/);
  });

  it("names an unknown tool-call parser", () => {
    expect(fatal("KeyError: invalid tool call parser: ling4 (chose from { hermes })")).toMatch(/tool-call parser/);
  });

  it("tells a gated-repo refusal apart from a missing token", () => {
    const gated = fatal(
      "Access to model google/gemma-3-4b-it is restricted and you are not in the authorized list. Visit https://huggingface.co/google/gemma-3-4b-it to ask for access.",
    );
    expect(gated).toMatch(/Request access/);
    expect(gated).not.toMatch(/Add one in Settings/);
    expect(fatal("huggingface_hub.errors.GatedRepoError: 403 Client Error.")).toBe(gated);
    expect(fatal("requests.exceptions.HTTPError: 401 Client Error: Unauthorized")).toMatch(/Add one in Settings/);
  });

  it("names a missing C compiler", () => {
    expect(
      fatal(
        "torch._inductor.exc.InductorError: RuntimeError: Failed to find C compiler. Please specify via CC environment variable",
      ),
    ).toMatch(/No C\/C\+\+ compiler/);
    expect(fatal("gcc: fatal error: cannot execute ‘cc1plus’: posix_spawnp: No such file or directory")).toMatch(
      /No C\/C\+\+ compiler/,
    );
  });

  it("ignores the engine-config line of a launch that already trusts remote code", () => {
    expect(
      fatal(
        "(EngineCore pid=1) INFO [core.py:153] Initializing a V1 LLM engine (v0.34.0) with config: model='x', trust_remote_code=True, dtype=torch.bfloat16",
      ),
    ).toBeNull();
  });

  it("still classifies out-of-memory", () => {
    expect(fatal("torch.OutOfMemoryError: CUDA out of memory. Tried to allocate 20.00 MiB.")).toMatch(/Out of GPU memory/);
  });
});

describe("lastErrorLine", () => {
  it("picks the final Python exception line", () => {
    expect(
      lastErrorLine([
        "Traceback (most recent call last):",
        '  File "x.py", line 1, in <module>',
        "TypeError: Field 'kda_lower_bound' expected float, got int (value: -5)",
        "huggingface_hub.errors.StrictDataclassFieldValidationError: Validation error for field 'kda_lower_bound':",
        "    TypeError: Field 'kda_lower_bound' expected float, got int (value: -5)",
      ]),
    ).toBe("TypeError: Field 'kda_lower_bound' expected float, got int (value: -5)");
  });

  it("handles vLLM's process prefix", () => {
    expect(lastErrorLine(["(APIServer pid=12) RuntimeError: Engine core initialization failed."])).toBe(
      "RuntimeError: Engine core initialization failed.",
    );
  });

  it("reads llama.cpp error lines", () => {
    expect(lastErrorLine(["0.00.579.988 E srv  llama_server: exiting due to model loading error"])).toBe(
      "srv  llama_server: exiting due to model loading error",
    );
  });

  it("returns null when nothing looks like an error", () => {
    expect(lastErrorLine(["INFO starting", "INFO done"])).toBeNull();
  });
});
