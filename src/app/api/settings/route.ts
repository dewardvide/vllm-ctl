import { resolveLlama } from "@/lib/backends/runtime";
import { guard, ok, readJson } from "@/lib/server/api";
import {
  detectCudaHome,
  detectGuidellmBinDir,
  detectVllmBinDir,
  effectiveHfToken,
  getSettings,
  invalidateSettings,
  saveSettings,
  type Settings,
} from "@/lib/settings";
import { invalidateFlagSchema } from "@/lib/vllm/flag-schema";
import { PINNED_GUIDELLM } from "@/lib/guidellm/argv";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * The settings and whatever the filesystem alone can say about them.
 *
 * Nothing here may start a subprocess: the settings page and the deployment
 * form both wait for this response. Tool versions live in `./environment`.
 */
export async function GET() {
  return guard(async () => {
    const settings = getSettings();

    return ok({
      settings: { ...settings, hfToken: settings.hfToken ? "••••••••" : null },
      environment: {
        llama: findLlama(),
        guidellmPinned: PINNED_GUIDELLM,
        hasHfToken: effectiveHfToken(settings) !== null,
        detectedVllmBinDir: detectVllmBinDir(),
        detectedGuidellmBinDir: detectGuidellmBinDir(),
        cudaHome: settings.cudaHome ?? detectCudaHome(settings.vllmBinDir),
      },
    });
  });
}

/** Where llama.cpp is, or nothing when it is not installed. */
function findLlama() {
  try {
    return resolveLlama();
  } catch {
    return {};
  }
}

export async function PATCH(req: Request) {
  return guard(async () => {
    const patch = await readJson<Partial<Settings>>(req);
    // The masked placeholder must never be written back as a real token.
    if (patch.hfToken && /^•+$/.test(patch.hfToken)) delete patch.hfToken;

    const next = saveSettings(patch);
    // A changed Python environment means a different vLLM, so its option
    // schema is no longer valid.
    if (patch.vllmBinDir !== undefined) invalidateFlagSchema();
    invalidateSettings();

    return ok({ settings: { ...next, hfToken: next.hfToken ? "••••••••" : null } });
  });
}
