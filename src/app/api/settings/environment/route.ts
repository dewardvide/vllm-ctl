import { probeLlama, resolveLlama } from "@/lib/backends/runtime";
import { benchmarks } from "@/lib/guidellm/runner";
import { guard, ok } from "@/lib/server/api";
import { cachedProbe } from "@/lib/server/probe-cache";
import { nvidiaSmiAvailable } from "@/lib/telemetry/nvidia";
import { getVllmVersion } from "@/lib/vllm/flag-schema";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * What the installed tools report about themselves.
 *
 * Separate from `/api/settings` because every field here costs a subprocess,
 * and the settings form must not wait for any of them. `?refresh=1` asks the
 * tools again even if their executables look unchanged.
 */
export async function GET(req: Request) {
  return guard(async () => {
    const refresh = new URL(req.url).searchParams.get("refresh") === "1";
    const [vllmVersion, guidellmVersion, gpuAvailable, llama] = await Promise.all([
      getVllmVersion({ refresh }),
      benchmarks().guidellmVersion({ refresh }),
      nvidiaSmiAvailable(),
      describeLlama(refresh),
    ]);
    return ok({ vllmVersion, guidellmVersion, gpuAvailable, llama });
  });
}

/** Cached for display only — a launch always probes the binary afresh. */
async function describeLlama(refresh: boolean) {
  try {
    const { executable, mode } = resolveLlama();
    const { version } = await cachedProbe(`llama:${mode}`, executable, probeLlama, { refresh });
    return { executable, version, error: null };
  } catch (err) {
    return { error: (err as Error).message };
  }
}
