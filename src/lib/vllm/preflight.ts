import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { findCachedRepo } from "@/lib/hf/cache";
import { getSettings } from "@/lib/settings";
import type { FlagValue } from "@/lib/vllm/argv";
import { decisionPreflightIssues, isDecisionArchitecture } from "@/lib/vllm/decision";
import { gpuComputeCapability } from "@/lib/telemetry/nvidia";

/**
 * Checks a vLLM launch against what is on disk before spawning anything.
 *
 * A failed launch costs the user a minute of engine start-up and a log to dig
 * through. Most of the failures seen in practice are visible up front: a
 * half-downloaded (usually gated) repo, a checkpoint that isn't a language
 * model, an architecture the installed vLLM doesn't know, a mistyped
 * --chat-template. These come back as warnings the user can override.
 */

export interface PreflightFacts {
  /** The model is a local path or a repo with at least one cached revision. */
  cached: boolean;
  /** Parsed config.json of the newest cached revision; null when missing. */
  config: { architectures?: unknown; auto_map?: unknown; quantization_config?: unknown } | null;
  /** Architectures the installed vLLM registers natively; null when unknown. */
  supportedArchitectures: Set<string> | null;
  /** Compute capability of GPU 0 (8.6 for an RTX 3090); null or absent when unknown. */
  computeCapability?: number | null;
}

export function preflightIssues(
  model: string,
  flags: Record<string, FlagValue>,
  facts: PreflightFacts,
): string[] {
  const issues: string[] = [];
  const trustRemoteCode = flags["trust-remote-code"] === true;

  if (facts.cached && !facts.config) {
    issues.push(
      `${model} is only partly downloaded: there is no config.json. Gated repos look like this when ` +
        "your account has not been granted access — request it on the model's Hugging Face page.",
    );
  }

  if (facts.config) {
    const archs = Array.isArray(facts.config.architectures)
      ? facts.config.architectures.filter((a): a is string => typeof a === "string")
      : [];
    if (archs.length === 0) {
      issues.push(`${model} declares no model architecture, so it is not a model vLLM can serve.`);
    } else if (isDecisionArchitecture(archs)) {
      // Decision models get their own architecture check below: the generic
      // advice here (--trust-remote-code) would send the user the wrong way.
      issues.push(
        ...decisionPreflightIssues(flags, {
          config: facts.config,
          supportedArchitectures: facts.supportedArchitectures,
          computeCapability: facts.computeCapability ?? null,
        }),
      );
    } else if (facts.supportedArchitectures) {
      const unknown = archs.filter((a) => !facts.supportedArchitectures!.has(a));
      if (unknown.length === archs.length) {
        const hasCustomCode = facts.config.auto_map != null;
        issues.push(
          `The installed vLLM does not support ${unknown.join(", ")}.` +
            (hasCustomCode && !trustRemoteCode
              ? " The repo ships its own code: turning on --trust-remote-code may let vLLM's Transformers fallback load it."
              : " vLLM may still load it through its Transformers fallback, but a newer vLLM is the reliable fix."),
        );
      }
    }
  }

  const template = flags["chat-template"];
  if (typeof template === "string" && template.trim()) {
    const t = template.trim();
    const looksInline = /[{}\n]/.test(t);
    // vLLM resolves a bare name against its working directory, not the model's
    // snapshot, so a file that exists only in the repo still fails.
    if (!looksInline && !fs.existsSync(t)) {
      issues.push(
        `--chat-template "${t}" is neither a file nor template text. Leave it empty to use the model's own template.`,
      );
    }
  }

  return issues;
}

/** Gathers the facts for `preflightIssues` from the HF cache and the vLLM install. */
export async function gatherPreflightFacts(model: string): Promise<PreflightFacts> {
  const facts: PreflightFacts = {
    cached: false,
    config: null,
    supportedArchitectures: supportedArchitectures(getSettings().vllmBinDir),
    computeCapability: await gpuComputeCapability(),
  };

  let snapshot: string | null = null;
  if (path.isAbsolute(model)) {
    snapshot = fs.existsSync(model) ? model : null;
  } else {
    const repo = await findCachedRepo(model, "model").catch(() => null);
    snapshot = repo?.revisions[0]?.snapshotPath ?? null;
  }
  if (!snapshot) return facts;

  facts.cached = true;
  try {
    facts.config = JSON.parse(await fsp.readFile(path.join(snapshot, "config.json"), "utf8"));
  } catch {
    facts.config = null;
  }
  return facts;
}

let registryCache: { file: string; mtimeMs: number; archs: Set<string> } | null = null;

/**
 * Architecture names from the installed vLLM's model registry.
 *
 * Read from registry.py rather than by importing vLLM: an import takes ~10 s
 * and initialises CUDA. Anything unexpected returns null, and the check is
 * simply skipped.
 */
export function supportedArchitectures(vllmBinDir: string | null): Set<string> | null {
  if (!vllmBinDir) return null;
  try {
    const lib = path.join(vllmBinDir, "..", "lib");
    const py = fs.readdirSync(lib).find((d) => /^python3\.\d+$/.test(d));
    if (!py) return null;
    const file = path.join(lib, py, "site-packages", "vllm", "model_executor", "models", "registry.py");
    const { mtimeMs } = fs.statSync(file);
    if (registryCache?.file === file && registryCache.mtimeMs === mtimeMs) return registryCache.archs;
    const archs = parseRegistry(fs.readFileSync(file, "utf8"));
    if (archs.size < 50) return null; // the file's shape changed; don't guess
    registryCache = { file, mtimeMs, archs };
    return archs;
  } catch {
    return null;
  }
}

export function parseRegistry(source: string): Set<string> {
  const archs = new Set<string>();
  for (const m of source.matchAll(/^\s+"([A-Z][A-Za-z0-9_]+)":\s*\(/gm)) archs.add(m[1]);
  return archs;
}
