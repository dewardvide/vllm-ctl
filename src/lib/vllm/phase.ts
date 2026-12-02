import type { DeploymentStatus } from "@/lib/types";

/**
 * Turns vLLM's own log output into a short phase label.
 *
 * Weight loading and CUDA graph capture can take minutes, during which /health
 * refuses connections. Without this the UI would show an unchanging "starting"
 * and look hung; with it, the user sees the engine actually making progress.
 *
 * Patterns are matched in order, most specific first.
 */

interface PhaseRule {
  re: RegExp;
  phase: string;
  /** Set when a line proves the process has moved past bare spawn. */
  status?: DeploymentStatus;
}

const RULES: PhaseRule[] = [
  { re: /Application startup complete|Uvicorn running on/i, phase: "serving", status: "healthy" },
  { re: /Starting vLLM API server|Route: \/v1/i, phase: "starting api server", status: "loading" },
  { re: /Capturing CUDA graph|capturing cudagraphs|Graph capturing finished/i, phase: "capturing cuda graphs", status: "loading" },
  { re: /torch\.compile|Compiling a graph|Dynamo bytecode transform/i, phase: "compiling graphs", status: "loading" },
  { re: /GPU KV cache size|Available KV cache memory|# GPU blocks:/i, phase: "sizing kv cache", status: "loading" },
  { re: /Memory profiling|determine_available_memory/i, phase: "profiling memory", status: "loading" },
  { re: /Loading weights took|Model loading took|Loading safetensors checkpoint/i, phase: "loading weights", status: "loading" },
  { re: /Starting to load model|init engine|Initializing a V\d+ LLM engine/i, phase: "initialising engine", status: "loading" },
  { re: /Downloading|Fetching \d+ files/i, phase: "downloading weights", status: "loading" },
];

/** Log lines that mean the launch has definitively failed. */
const FATAL: Array<{ re: RegExp; message: string }> = [
  {
    re: /torch\.OutOfMemoryError|CUDA out of memory|No available memory for the cache blocks/i,
    message:
      "Out of GPU memory. Lower --gpu-memory-utilization or --max-model-len, or stop another deployment.",
  },
  {
    re: /The model's max seq len \((\d+)\) is larger than the maximum number of tokens/i,
    message:
      "Requested --max-model-len does not fit in the KV cache. Reduce it, or raise --gpu-memory-utilization.",
  },
  {
    re: /No such file or directory: 'ninja'|Ninja is required to load C\+\+ extensions/i,
    message:
      "The `ninja` build tool is missing, so torch cannot compile its C++ extensions. " +
      "Install it into the vLLM environment with `pip install ninja`.",
  },
  {
    re: /Could not find nvcc|cuda_home=.*doesn't exist|CUDA_HOME.*not set/i,
    message:
      "The CUDA toolkit (nvcc) is not installed, so vLLM cannot compile kernels. " +
      "Set --enforce-eager to skip compilation, or install a CUDA toolkit matching your driver.",
  },
  {
    re: /Failed to find C compiler|cannot execute .cc1plus./i,
    message:
      "No C/C++ compiler is available, and vLLM needs one to build kernels at start-up. " +
      "Install g++ where the app runs (in Docker, inside the image).",
  },
  {
    re: /address already in use|Address already in use/i,
    message: "Port is already in use by another process.",
  },
  {
    re: /does not appear to have a file named config\.json|is not a local folder and is not a valid model identifier/i,
    message: "Model not found. Check the repo id, or download it first.",
  },
  {
    re: /Model architectures \[.*\] are not supported|Cannot find model module/i,
    message:
      "The installed vLLM does not support this model's architecture. A newer vLLM may, " +
      "or the model may need --trust-remote-code.",
  },
  {
    // Not a bare `trust_remote_code=True`: vLLM's engine-config line prints
    // that on every launch that already has the flag on.
    re: /contains custom code which must be executed/i,
    message:
      "This model needs custom code to load. Turn on --trust-remote-code — or, if its " +
      "architecture is newer than the installed vLLM, upgrade vLLM.",
  },
  {
    re: /chat template string .* appears path-like, but doesn't exist/i,
    message:
      "--chat-template must be a file path or the template text itself. Leave it empty to use the model's own template.",
  },
  {
    re: /invalid tool call parser/i,
    message: "The installed vLLM has no tool-call parser by that name. Check --tool-call-parser.",
  },
  {
    // A token was sent, but the account has not been granted access.
    re: /GatedRepoError|not in the authorized list|Access to model .* is restricted/i,
    message:
      "Hugging Face refused access: this repo is gated and your account has not been granted access. " +
      "Request access on the model's page, then try again.",
  },
  {
    re: /401 Client Error|You are trying to access a gated repo/i,
    message: "Hugging Face needs a token for this repo. Add one in Settings.",
  },
  {
    re: /ValueError: Unsupported quantization|Quantization method .* is not supported/i,
    message: "This quantization format is not supported by the installed vLLM build.",
  },
];

export interface PhaseHint {
  phase?: string;
  status?: DeploymentStatus;
  fatal?: string;
}

export function classifyLogLine(text: string): PhaseHint | null {
  for (const f of FATAL) {
    if (f.re.test(text)) return { fatal: f.message };
  }
  for (const r of RULES) {
    if (r.re.test(text)) return { phase: r.phase, status: r.status };
  }
  return null;
}

/**
 * The most telling error line in a log tail, for crashes no FATAL rule names.
 *
 * Python ends a failed launch with the exception line (`ValueError: …`), and
 * llama.cpp marks errors with ` E `. Pointing at that line turns "exited with
 * code 1" into something the user can act on without opening the log.
 */
export function lastErrorLine(lines: string[]): string | null {
  const exception = /^(?:\([A-Za-z]+ pid=\d+\)\s+)?(?:[\w.]+\.)?([A-Z]\w*(?:Error|Exception)): (.+)$/;
  const llama = /^\s*[\d.]+ E\s+(.+)$/;
  for (let i = lines.length - 1; i >= 0; i--) {
    const text = lines[i].trim();
    const py = exception.exec(text);
    if (py) return clip(`${py[1]}: ${py[2]}`);
    const ll = llama.exec(lines[i]);
    if (ll) return clip(ll[1].trim());
  }
  return null;
}

function clip(s: string, max = 300): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}
