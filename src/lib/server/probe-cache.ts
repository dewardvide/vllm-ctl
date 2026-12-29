import "server-only";

import fs from "node:fs";

/**
 * Remembers what an installed executable said about itself.
 *
 * Asking a Python CLI for its `--version` can take seconds, and the answer only
 * changes when the executable does. Results are therefore kept until the file's
 * path, mtime or size changes. An upgrade that leaves the file untouched (an
 * editable install, a swapped shared library) is invisible to that check, which
 * is what `refresh` is for.
 */

interface Entry {
  stamp: string;
  result: Promise<unknown>;
}

declare global {
  // Shared across server bundles, like the other process-wide singletons.
  var __vllmAdminProbes: Map<string, Entry> | undefined;
}

function entries(): Map<string, Entry> {
  return (globalThis.__vllmAdminProbes ??= new Map());
}

/** Follows symlinks, so repointing one counts as a change. */
function stampOf(executable: string): string {
  const s = fs.statSync(executable, { bigint: true });
  return `${executable}:${s.ino}:${s.mtimeNs}:${s.size}`;
}

/**
 * Runs `probe` unless its answer for this exact executable is already known.
 *
 * Concurrent callers share one run. A rejected probe is not kept, so a timeout
 * on a cold disk is retried next time rather than remembered as an answer.
 */
export async function cachedProbe<T>(
  name: string,
  executable: string,
  probe: () => Promise<T>,
  opts: { refresh?: boolean } = {},
): Promise<T> {
  const cache = entries();
  const stamp = stampOf(executable);
  const known = cache.get(name);
  if (known && known.stamp === stamp && !opts.refresh) return known.result as Promise<T>;

  const entry: Entry = { stamp, result: probe() };
  cache.set(name, entry);
  try {
    return (await entry.result) as T;
  } catch (err) {
    // A newer run may have replaced this one while it was failing.
    if (cache.get(name) === entry) cache.delete(name);
    throw err;
  }
}
