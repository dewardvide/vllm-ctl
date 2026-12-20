import "server-only";
import { deploymentEnvironment, deploymentLogHint, deploymentHealth } from "@/lib/backends/adapters";
import { lastErrorLine } from "@/lib/vllm/phase";
import { prepareLaunch } from "@/lib/backends/runtime";

import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";

import { PATHS } from "@/lib/paths";
import { getDb } from "@/lib/server/db";
import { hub } from "@/lib/server/broadcast";
import { getSettings } from "@/lib/settings";
import { sampler } from "@/lib/telemetry/sampler";
import type { DeploymentStatus, LiveDeployment } from "@/lib/types";

import { LogRing, LineSplitter, type LogLine } from "@/lib/vllm/log-ring";
import { type LaunchSpec } from "@/lib/vllm/argv";
import type { ModelTask } from "@/lib/vllm/decision";

/**
 * Supervises `vllm serve` child processes.
 *
 * One registry per Node process, holding every running deployment. Deliberately
 * *not* backed by request-scoped state: a start request returns as soon as the
 * process is spawned, and the lifecycle continues under this singleton while
 * the UI watches through SSE.
 */

export const DEPLOYMENTS_TOPIC = "deployments";
export const logTopic = (runId: number) => `deployment-logs:${runId}`;

/** How long a launch may sit below `healthy` before we give up on it. */
const READY_TIMEOUT_MS = 20 * 60_000; // first run may download tens of GB
const HEALTH_POLL_MS = 1500;
/** Grace period between SIGINT and SIGKILL when stopping. */
const STOP_GRACE_MS = 20_000;

interface Supervised {
  backend: "vllm" | "llamacpp";
  runId: number;
  deploymentId: number | null;
  name: string;
  model: string;
  servedName: string | null;
  task: ModelTask;
  /**
   * The address this run was launched on. Held per run rather than read from
   * settings on demand, so a bind address changed mid-flight cannot rewrite the
   * history of a process that is already listening somewhere else.
   */
  host: string;
  port: number;
  proc: ChildProcess;
  status: DeploymentStatus;
  phase: string | null;
  error: string | null;
  startedAt: number;
  readyAt: number | null;
  logs: LogRing;
  logFile: fs.WriteStream | null;
  healthTimer: ReturnType<typeof setInterval> | null;
  readyDeadline: ReturnType<typeof setTimeout> | null;
  /** Set once the user asked to stop, so exit is reported as intentional. */
  stopping: boolean;
}

export class Supervisor {
  constructor(private timing = { readyTimeoutMs: READY_TIMEOUT_MS, healthPollMs: HEALTH_POLL_MS, stopGraceMs: STOP_GRACE_MS }) {}
  private procs = new Map<number, Supervised>();

  /* ---------------------------------------------------------------------- */
  /* lifecycle                                                               */
  /* ---------------------------------------------------------------------- */

  private launchQueue: Promise<unknown> = Promise.resolve();

  start(spec: LaunchSpec): Promise<{ runId: number; port: number }> {
    // Allocation and registration must be atomic across simultaneous requests.
    const task = this.launchQueue.then(() => this.startOne(spec));
    this.launchQueue = task.catch(() => undefined);
    return task;
  }

  private async startOne(spec: LaunchSpec): Promise<{ runId: number; port: number }> {
    const settings = getSettings();
    const backend = spec.backend ?? "vllm";
    const host = spec.host ?? settings.serveHost;
    const port = spec.port ?? (await this.allocatePort());
    if (await isPortBusy(host, port)) {
      throw new Error(`Port ${port} is already in use.`);
    }

    const { executable, argv } = await prepareLaunch(spec, { host, port });

    const db = getDb();
    const now = Date.now();
    const info = db
      .prepare(
        `INSERT INTO deployment_runs
           (deployment_id, port, argv, status, started_at, backend, model, host)
         VALUES (?,?,?,?,?,?,?,?)`,
      )
      .run(spec.deploymentId ?? null, port, JSON.stringify([executable, ...argv]), "starting", now, backend, spec.model, host);
    const runId = Number(info.lastInsertRowid);

    fs.mkdirSync(PATHS.logs, { recursive: true });
    const logPath = path.join(PATHS.logs, `run-${runId}.log`);
    db.prepare("UPDATE deployment_runs SET log_path = ? WHERE id = ?").run(logPath, runId);

    const env = deploymentEnvironment(backend, spec.env);

    const proc = spawn(executable, argv, {
      env,
      stdio: ["ignore", "pipe", "pipe"],
      // Own process group, so stopping kills the engine's worker children too.
      detached: true,
    });

    const sup: Supervised = {
      runId,
      backend,
      deploymentId: spec.deploymentId ?? null,
      name: spec.name,
      model: spec.model,
      servedName: spec.servedName ?? (backend === "llamacpp" ? spec.model : null),
      task: spec.task ?? "generate",
      host,
      port,
      proc,
      status: "starting",
      phase: null,
      error: null,
      startedAt: now,
      readyAt: null,
      logs: new LogRing(),
      logFile: fs.createWriteStream(logPath, { flags: "a" }),
      healthTimer: null,
      readyDeadline: null,
      stopping: false,
    };
    this.procs.set(runId, sup);

    db.prepare("UPDATE deployment_runs SET pid = ? WHERE id = ?").run(proc.pid ?? null, runId);
    this.writePidFile();

    this.wireOutput(sup, "stdout");
    this.wireOutput(sup, "stderr");

    proc.on("error", (err) => {
      this.fail(sup, `Failed to launch: ${err.message}`);
      if (!proc.pid) this.onExit(sup, null, null);
    });

    proc.on("exit", (code, signal) => {
      this.onExit(sup, code, signal);
    });

    sup.healthTimer = setInterval(() => void this.pollHealth(sup), this.timing.healthPollMs);
    sup.readyDeadline = setTimeout(() => {
      if (sup.status === "starting" || sup.status === "loading") {
        this.fail(sup, `Did not become healthy within ${Math.round(READY_TIMEOUT_MS / 60000)} minutes.`);
        void this.stop(runId);
      }
    }, this.timing.readyTimeoutMs);

    this.publish();
    return { runId, port };
  }

  async stop(runId: number): Promise<void> {
    const sup = this.procs.get(runId);
    if (!sup) return;
    if (sup.stopping) return;

    sup.stopping = true;
    if (sup.status !== "failed") this.setStatus(sup, "stopping");

    // SIGINT to the whole process group: vLLM installs a handler for it and
    // shuts the engine down cleanly, releasing VRAM. SIGTERM leaves workers.
    killGroup(sup.proc.pid, "SIGINT");

    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        killGroup(sup.proc.pid, "SIGKILL");
        resolve();
      }, this.timing.stopGraceMs);
      sup.proc.once("exit", () => {
        clearTimeout(timer);
        // Workers may outlive their parent; complete shutdown of the group.
        killGroup(sup.proc.pid, "SIGKILL");
        resolve();
      });
    });
  }

  async restart(runId: number): Promise<{ runId: number; port: number } | null> {
    const sup = this.procs.get(runId);
    if (!sup) return null;
    const spec = this.specFromRun(sup);
    await this.stop(runId);
    return this.start(spec);
  }

  private specFromRun(sup: Supervised): LaunchSpec {
    const row = getDb()
      .prepare("SELECT argv FROM deployment_runs WHERE id = ?")
      .get(sup.runId) as { argv: string } | undefined;
    return {
      backend: sup.backend,
      host: sup.host,
      executable: row ? JSON.parse(row.argv)[0] : undefined,
      deploymentId: sup.deploymentId,
      name: sup.name,
      model: sup.model,
      servedName: sup.servedName,
      task: sup.task,
      port: sup.port,
      flags: {},
      // Reuse the exact argv from the original launch so a restart is faithful
      // even if the saved profile has been edited since.
      rawArgv: row ? (JSON.parse(row.argv) as string[]).slice(1) : undefined,
    };
  }

  /* ---------------------------------------------------------------------- */
  /* process plumbing                                                        */
  /* ---------------------------------------------------------------------- */

  private wireOutput(sup: Supervised, stream: "stdout" | "stderr") {
    const src = stream === "stdout" ? sup.proc.stdout : sup.proc.stderr;
    if (!src) return;
    const splitter = new LineSplitter();
    src.setEncoding("utf8");

    // Coalesce SSE frames: a burst of a hundred lines becomes one flush rather
    // than a hundred, which is what stops CUDA graph capture stalling the loop.
    let queued: LogLine[] = [];
    let flushTimer: ReturnType<typeof setTimeout> | null = null;
    const flush = () => {
      flushTimer = null;
      if (queued.length === 0) return;
      const batch = queued;
      queued = [];
      hub().publish(logTopic(sup.runId), "lines", batch);
    };

    src.on("data", (chunk: string) => {
      // Weight-download and graph-capture progress bars are redrawn with \r and
      // carry no newline until they finish. Splitting on \n alone would buffer
      // the entire download as one unterminated line, so the log would sit
      // silent for minutes during exactly the phase the user wants to watch.
      for (const text of splitter.push(chunk.replace(/\r/g, "\n"))) {
        const line = sup.logs.append(stream, text);
        sup.logFile?.write(text + "\n");
        queued.push(line);
        this.applyHint(sup, text);
      }
      if (!flushTimer) flushTimer = setTimeout(flush, 100);
    });

    src.on("end", () => {
      for (const text of splitter.flush()) {
        const line = sup.logs.append(stream, text);
        sup.logFile?.write(text + "\n");
        queued.push(line);
      }
      flush();
    });
  }

  private applyHint(sup: Supervised, text: string) {
    const hint = deploymentLogHint(sup.backend, text);
    if (!hint) return;
    if (hint.fatal) {
      // Keep the first: the root cause prints first, and what follows is
      // usually its fallout ("failed to load model", "engine init failed").
      if (!sup.error) {
        sup.error = hint.fatal;
        this.publish();
      }
      return;
    }
    let changed = false;
    if (sup.status !== "healthy" && hint.phase && hint.phase !== sup.phase) {
      sup.phase = hint.phase;
      changed = true;
    }
    // A log line may promote starting → loading, but never claims `healthy`:
    // only a real /health response does that.
    if (hint.status === "loading" && sup.status === "starting") {
      sup.status = "loading";
      this.persistStatus(sup);
      changed = true;
    }
    if (changed) this.publish();
  }

  private async pollHealth(sup: Supervised) {
    if (sup.status === "stopping" || sup.status === "stopped") return;
    const ok = await deploymentHealth(sup.backend, sup.host, sup.port);
    if (!ok || sup.stopping || !this.procs.has(sup.runId) || sup.status === "failed") return;

    if (sup.status !== "healthy") {
      sup.status = "healthy";
      sup.readyAt = Date.now();
      sup.phase = "serving";
      sup.error = null;
      getDb()
        .prepare("UPDATE deployment_runs SET status = 'healthy', ready_at = ? WHERE id = ?")
        .run(sup.readyAt, sup.runId);
      if (sup.readyDeadline) {
        clearTimeout(sup.readyDeadline);
        sup.readyDeadline = null;
      }
      this.publish();
    }
  }

  private onExit(sup: Supervised, code: number | null, signal: NodeJS.Signals | null) {
    killGroup(sup.proc.pid, "SIGKILL");
    if (sup.healthTimer) clearInterval(sup.healthTimer);
    if (sup.readyDeadline) clearTimeout(sup.readyDeadline);
    sup.logFile?.end();
    sup.logFile = null;

    const intentional = sup.stopping;
    sup.status = sup.error && (sup.readyAt === null || sup.status === "failed") ? "failed" : intentional ? "stopped" : code === 0 ? "stopped" : "crashed";
    if (!intentional && !sup.error) {
      sup.error =
        signal != null
          ? `Process was killed by ${signal}.`
          : exitMessage(code, sup.logs.tail(200).map((l) => l.text));
    }

    getDb()
      .prepare(
        `UPDATE deployment_runs
            SET status = ?, stopped_at = ?, exit_code = ?, exit_signal = ?, error = ?
          WHERE id = ?`,
      )
      .run(sup.status, Date.now(), code, signal, sup.error, sup.runId);

    this.procs.delete(sup.runId);
    this.writePidFile();
    // Publish the terminal state, then again so the UI settles on the list
    // without the exited entry still occupying a slot.
    hub().publish(DEPLOYMENTS_TOPIC, "exited", {
      runId: sup.runId,
      backend: sup.backend,
      status: sup.status,
      error: sup.error,
    });
    this.publish();
  }

  private fail(sup: Supervised, message: string) {
    sup.error = message;
    sup.status = "failed";
    this.persistStatus(sup);
    this.publish();
  }

  private setStatus(sup: Supervised, status: DeploymentStatus) {
    sup.status = status;
    this.persistStatus(sup);
    this.publish();
  }

  private persistStatus(sup: Supervised) {
    try {
      getDb()
        .prepare("UPDATE deployment_runs SET status = ?, error = ? WHERE id = ?")
        .run(sup.status, sup.error, sup.runId);
    } catch {
      /* status persistence is advisory; the in-memory view is authoritative */
    }
  }

  /* ---------------------------------------------------------------------- */
  /* views                                                                   */
  /* ---------------------------------------------------------------------- */

  list(): LiveDeployment[] {
    const s = sampler();
    return [...this.procs.values()]
      .sort((a, b) => a.startedAt - b.startedAt)
      .map((d) => ({
        runId: d.runId,
        backend: d.backend,
        deploymentId: d.deploymentId,
        name: d.name,
        model: d.model,
        servedName: d.servedName,
        task: d.task,
        host: d.host,
        port: d.port,
        pid: d.proc.pid ?? null,
        status: d.status,
        startedAt: d.startedAt,
        readyAt: d.readyAt,
        phase: d.phase,
        error: d.error,
        vramMiB: s.vramForPid(d.proc.pid ?? null),
        // Read through the global rather than importing the poller: the poller
        // imports this module, and a static cycle between them would leave one
        // of the two singletons undefined at module-eval time.
        metrics: globalThis.__vllmAdminMetrics?.get(d.runId) ?? null,
      }));
  }

  get(runId: number): Supervised | undefined {
    return this.procs.get(runId);
  }

  logsFor(runId: number, count = 500): LogLine[] {
    return this.procs.get(runId)?.logs.tail(count) ?? [];
  }

  /** MiB of VRAM currently held by all supervised processes. */
  attributedVramMiB(): number {
    const s = sampler();
    let total = 0;
    for (const d of this.procs.values()) {
      total += s.vramForPid(d.proc.pid ?? null) ?? 0;
    }
    return total;
  }

  publish(): void {
    hub().publish(DEPLOYMENTS_TOPIC, "state", { live: this.list() });
  }

  /* ---------------------------------------------------------------------- */
  /* ports and orphans                                                       */
  /* ---------------------------------------------------------------------- */

  async allocatePort(): Promise<number> {
    const { portRangeStart, portRangeEnd, serveHost } = getSettings();
    const taken = new Set([...this.procs.values()].map((d) => d.port));
    for (let p = portRangeStart; p <= portRangeEnd; p++) {
      if (taken.has(p)) continue;
      if (!(await isPortBusy(serveHost, p))) return p;
    }
    throw new Error(
      `No free port in range ${portRangeStart}–${portRangeEnd}. Widen the range in Settings.`,
    );
  }

  private writePidFile() {
    try {
      fs.mkdirSync(PATHS.dataDir, { recursive: true });
      const entries = [...this.procs.values()].map((d) => ({
        runId: d.runId,
        pid: d.proc.pid,
        port: d.port,
      }));
      fs.writeFileSync(PATHS.pidFile, JSON.stringify(entries, null, 2));
    } catch {
      /* the pid file is a recovery aid, not a source of truth */
    }
  }

  /**
   * Cleans up after an unclean shutdown of this app.
   *
   * Any vLLM process we started is now unparented and still holding VRAM, and
   * we can no longer stream its logs, so re-adopting it is not possible.
   * Killing it is the honest outcome: it keeps the rail truthful and stops
   * phantom deployments appearing in the UI.
   */
  async reconcileOrphans(): Promise<void> {
    let entries: Array<{ runId: number; pid: number; port: number }> = [];
    try {
      entries = JSON.parse(fs.readFileSync(PATHS.pidFile, "utf8"));
    } catch {
      entries = [];
    }

    for (const e of entries) {
      if (!e.pid || !isAlive(e.pid)) continue;
      killGroup(e.pid, "SIGKILL");
    }

    try {
      fs.writeFileSync(PATHS.pidFile, "[]");
    } catch {
      /* best effort */
    }

    // Any run still marked live in the DB certainly is not.
    try {
      getDb()
        .prepare(
          `UPDATE deployment_runs
              SET status = 'crashed',
                  stopped_at = COALESCE(stopped_at, ?),
                  error = COALESCE(error, 'Interrupted by an app restart.')
            WHERE status IN ('starting','loading','healthy','stopping')`,
        )
        .run(Date.now());
    } catch {
      /* best effort */
    }
  }
}

/* -------------------------------------------------------------------------- */
/* helpers                                                                     */
/* -------------------------------------------------------------------------- */

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Signals the process *group*. vLLM spawns engine-core workers; signalling only
 * the parent leaves them alive and holding VRAM.
 */
function killGroup(pid: number | undefined, signal: NodeJS.Signals) {
  if (!pid) return;
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      /* already gone */
    }
  }
}

/**
 * Whether `vllm serve` would fail to bind this port.
 *
 * Probed on the same address vLLM will use: a port free on loopback can still
 * be taken on another interface, and a wildcard bind collides with both.
 */
export function isPortBusy(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once("error", () => resolve(true));
    srv.once("listening", () => srv.close(() => resolve(false)));
    srv.listen(port, bindTarget(host));
  });
}

/** `listen` wants a bare address, and treats undefined as "every interface". */
function bindTarget(host: string): string | undefined {
  const h = host.trim();
  if (h === "" || h === "0.0.0.0" || h === "::" || h === "[::]") return undefined;
  return h.startsWith("[") && h.endsWith("]") ? h.slice(1, -1) : h;
}

declare global {
  var __vllmAdminSupervisor: Supervisor | undefined;
}

export function supervisor(): Supervisor {
  if (!globalThis.__vllmAdminSupervisor) {
    globalThis.__vllmAdminSupervisor = new Supervisor();
  }
  return globalThis.__vllmAdminSupervisor;
}

/** Exit text for a crash: the log's own last error line when it has one. */
export function exitMessage(code: number | null, tail: string[]): string {
  const line = lastErrorLine(tail);
  return line
    ? `Process exited with code ${code}: ${line}`
    : `Process exited with code ${code}. See the log for details.`;
}
