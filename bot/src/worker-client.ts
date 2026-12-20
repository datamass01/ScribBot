import { spawn } from "node:child_process";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { REPO_ROOT, config } from "./config.js";

export interface WorkerJob {
  id: string;
  status: "queued" | "running" | "done" | "failed";
  progress: number;
  error: string | null;
}

/** The worker answered with an HTTP error (as opposed to not answering at all). */
export class WorkerHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/**
 * One request to the worker. `start`: this call carries work, so a local worker that isn't running is
 * started (WORKER_AUTOSTART) and the request sent again. Health checks never start it.
 */
async function call<T>(method: string, path: string, body?: unknown, timeoutMs?: number, start = false): Promise<T> {
  const send = () =>
    fetch(`${config.workerUrl}${path}`, {
      method,
      headers: body ? { "content-type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined,
    });
  const unreachable = (err: unknown) =>
    new Error(`Transcription worker unreachable at ${config.workerUrl} (is it running?): ${(err as Error).message}`);
  let res: Response;
  try {
    res = await send();
  } catch (err) {
    if (!start || !(await ensureWorker())) throw unreachable(err);
    try {
      res = await send();
    } catch (again) {
      throw unreachable(again);
    }
  }
  if (!res.ok) throw new WorkerHttpError(`Worker ${method} ${path} failed: ${res.status} ${await res.text()}`, res.status);
  return (await res.json()) as T;
}

// ---------------------------------------------------------------- on-demand start (WORKER_AUTOSTART)

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
/** How long a started worker gets to answer /health. Loading Python and the model takes a while. */
const START_WAIT_MS = 90_000;
/** After a start that never answered, don't try again for this long. */
const START_RETRY_AFTER_MS = 60_000;

/** The bot starts the worker itself only when it's on this machine and WORKER_AUTOSTART is on. */
export function canAutostart(url = config.workerUrl, enabled = config.workerAutostart): boolean {
  if (!enabled) return false;
  try {
    return LOCAL_HOSTS.has(new URL(url).hostname);
  } catch {
    return false;
  }
}

/** PowerShell single-quoted string literal. */
const psQuote = (s: string) => `'${s.replace(/'/g, "''")}'`;

/**
 * Starts start-worker.ps1 -Headless (Windows) or start-worker.sh --headless with no window, outliving the
 * bot: the Console's System tab shows whether it's up, and its log is data/logs/worker-*.log.
 *
 * Windows: a short-lived PowerShell with a hidden console runs Start-Process -WindowStyle Hidden, which
 * gives the supervisor a hidden console of its own that python.exe inherits. That PowerShell isn't
 * detached: a detached process has no console, so python.exe would open a visible one. The worker still
 * outlives the bot, because Node's job object lets grandchildren break away (only the launcher is in it).
 */
function launchWorker(): void {
  const win = process.platform === "win32";
  let cmd: string;
  let args: string[];
  if (win) {
    const script = path.join(REPO_ROOT, "start-worker.ps1");
    const inner = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", `"${script}"`, "-Headless"].map(psQuote).join(",");
    cmd = "powershell.exe";
    args = [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-Command",
      `Start-Process -FilePath powershell.exe -WindowStyle Hidden -WorkingDirectory ${psQuote(REPO_ROOT)} -ArgumentList ${inner}`,
    ];
  } else {
    cmd = path.join(REPO_ROOT, "start-worker.sh");
    args = ["--headless"];
  }
  const child = spawn(cmd, args, { cwd: REPO_ROOT, detached: !win, stdio: "ignore", windowsHide: true });
  child.on("error", (err) => console.error(`[autostart] could not start the worker: ${err.message}`));
  child.on("exit", (code) => {
    if (win && code) console.error(`[autostart] the worker launcher exited with code ${code}`);
  });
  child.unref();
}

let launcher: () => void = launchWorker;
let starting: Promise<boolean> | null = null;
let lastFailedStart = 0;
let startWaitMs = START_WAIT_MS;

/**
 * When the last on-demand start gave up (ISO), or null: it never failed, or the worker has answered
 * since. /status shows it, so an idle worker isn't mistaken for one that can't start.
 */
export function workerStartFailedAt(): string | null {
  return lastFailedStart ? new Date(lastFailedStart).toISOString() : null;
}

/** Tests: replace the process launch (null restores it) and reset the retry pause. */
export function setWorkerLauncher(fn: (() => void) | null, opts: { waitMs?: number } = {}) {
  launcher = fn ?? launchWorker;
  lastFailedStart = 0;
  startWaitMs = opts.waitMs ?? START_WAIT_MS;
}

/**
 * Make sure a worker is answering, starting a local one if it isn't. Resolves true once /health answers,
 * false if it can't be started (autostart off, a remote WORKER_URL, or it didn't come up). Concurrent
 * callers (a burst of live clips) share one start. Never throws.
 */
export function ensureWorker(): Promise<boolean> {
  if (!canAutostart()) return Promise.resolve(false);
  starting ??= (async () => {
    try {
      await workerHealth(2000);
      lastFailedStart = 0;
      return true;
    } catch {
      // not running: start it below
    }
    if (Date.now() - lastFailedStart < START_RETRY_AFTER_MS) return false;
    console.log(`[autostart] starting the transcription worker at ${config.workerUrl}: there's work for it`);
    try {
      launcher();
    } catch (err) {
      console.error(`[autostart] could not start the worker: ${(err as Error).message}`);
      lastFailedStart = Date.now();
      return false;
    }
    const deadline = Date.now() + startWaitMs;
    while (Date.now() < deadline) {
      try {
        await workerHealth(2000);
        console.log("[autostart] the worker is up");
        lastFailedStart = 0;
        return true;
      } catch {
        await sleep(Math.min(1000, startWaitMs / 10));
      }
    }
    lastFailedStart = Date.now();
    console.warn(`[autostart] the worker did not answer within ${Math.round(startWaitMs / 1000)} s; see data/logs/worker-*.log and data/logs/worker-launch.log`);
    return false;
  })().finally(() => {
    starting = null;
  });
  return starting;
}

export interface WorkerHealth {
  ok: boolean;
  model: string;
  device: string;
  language: string;
  queued?: number;
  liveClips?: { done: number; failed: number };
  paused?: boolean;
  loadError?: string | null;
  recovered?: { sessions: number; clips: number };
  current?: { file: string; seconds: number } | null;
  stats?: { clips: number; clipsPerMin?: number; avgSeconds?: number };
}

/** Minutes the worker needs to clear its queue at its recent rate, or null if unknown. */
export function backlogMinutes(h: Pick<WorkerHealth, "queued" | "stats">): number | null {
  const queued = h.queued ?? 0;
  if (!queued) return 0;
  const rate = h.stats?.clipsPerMin ?? (h.stats?.avgSeconds ? 60 / h.stats.avgSeconds : 0);
  return rate > 0 ? queued / rate : null;
}

export const workerHealth = (timeoutMs?: number) => call<WorkerHealth>("GET", "/health", undefined, timeoutMs);

/** Queue one finished clip for live transcription. Fire-and-forget: missed clips are redone at the end. */
export async function transcribeClip(sessionDir: string, file: string, keywords: string[], deleteAudio: boolean) {
  await call<{ queued: boolean }>("POST", "/clips/transcribe", { sessionDir, file, keywords, deleteAudio }, undefined, true);
}

export interface TranscribeOptions {
  deleteAudio: boolean;
  onProgress?: (fraction: number) => void;
  /** Called (at most every 30 s) while the worker is unreachable or restarting. */
  onWaiting?: (message: string) => void;
  /** Clips in the session; sets the overall deadline (10 min + 5 s per clip). */
  clipCount?: number;
  /** Give up after the worker has been unreachable this long in a row. Default 5 min. */
  retryForMs?: number;
  /** Poll interval. Default 1 s. */
  pollMs?: number;
  /** Waits between failed calls (the last repeats). Default 1, 2, 5, 10, 15, then 30 s. */
  retryDelaysMs?: number[];
}

/** Back off 1, 2, 5, 10, 15 s, then every 30 s, between failed calls. */
const RETRY_DELAYS_MS = [1_000, 2_000, 5_000, 10_000, 15_000, 30_000];

/**
 * Build transcript.json for a session (reusing clips already transcribed live) and wait for it
 * to be written. Survives a worker restart (02 S6, 05 C4): unreachable polls are retried for
 * `retryForMs`, and a job the restarted worker doesn't know (404) is submitted again, which is
 * cheap because every finished clip is cached on disk.
 */
export async function transcribe(sessionDir: string, keywords: string[], opts: TranscribeOptions): Promise<void> {
  const { onProgress } = opts;
  const retryForMs = opts.retryForMs ?? 5 * 60_000;
  const pollMs = opts.pollMs ?? 1000;
  const delays = opts.retryDelaysMs ?? RETRY_DELAYS_MS;
  const deadline = Date.now() + 10 * 60_000 + (opts.clipCount ?? 0) * 5_000;
  let failingSince: number | null = null;
  let failures = 0;
  let lastWaitNote = 0;
  let lastReported = -1;
  let id: string | null = null;

  const failed = (err: unknown) => {
    const now = Date.now();
    failingSince ??= now;
    failures++;
    if (now - failingSince > retryForMs) {
      throw new Error(
        `${(err as Error).message} (gave up after ${Math.round(retryForMs / 60_000)} min of retries; ` +
          "every clip is kept on disk, so running the session again finishes it)",
      );
    }
    if (now - lastWaitNote >= 30_000) {
      lastWaitNote = now;
      opts.onWaiting?.(`waiting for the worker: ${(err as Error).message}`);
    }
    return delays[Math.min(failures - 1, delays.length - 1)]!;
  };
  const ok = () => {
    failingSince = null;
    failures = 0;
  };

  for (;;) {
    if (Date.now() > deadline) throw new Error("Transcription timed out: the worker made no progress before the deadline");
    if (!id) {
      try {
        ({ id } = await call<{ id: string }>("POST", "/jobs/transcribe", { sessionDir, keywords, deleteAudio: opts.deleteAudio }, 30_000, true));
        ok();
      } catch (err) {
        if (err instanceof WorkerHttpError && err.status < 500 && err.status !== 429) throw err; // a real refusal
        await sleep(failed(err));
        continue;
      }
    }
    await sleep(pollMs);
    let job: WorkerJob;
    try {
      job = await call<WorkerJob>("GET", `/jobs/${id}`, undefined, 30_000, true);
      ok();
    } catch (err) {
      if (err instanceof WorkerHttpError && err.status === 404) {
        // The worker restarted and forgot the job; its clips are cached, so resubmitting is cheap.
        opts.onWaiting?.("the worker restarted; resubmitting the transcription job");
        id = null;
        continue;
      }
      await sleep(failed(err));
      continue;
    }
    if (job.status === "done") return;
    if (job.status === "failed") throw new Error(`Transcription failed: ${job.error}`);
    const pct = Math.floor(job.progress * 10);
    if (onProgress && pct !== lastReported) {
      lastReported = pct;
      onProgress(job.progress);
    }
  }
}
