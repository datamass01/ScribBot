import fs from "node:fs";
import { campaignFolderOfPath, sttKeywords } from "./campaign.js";
import type { SessionRow, Store } from "./db.js";
import { bus } from "./events.js";
import { composeSession } from "./layout.js";
import { sessionPaths, sessionRecordings } from "./paths.js";
import { announceSummary } from "./review.js";
import { reviseSummary, summarizeSession } from "./summarize/summarize.js";
import type { LLMProvider } from "./summarize/provider.js";
import type { SummaryFile } from "./summarize/schema.js";
import { readTimeline } from "./timeline.js";
import { writeStory, type ScriptRunner, type StoryWriteResult } from "./story-write.js";
import { config } from "./config.js";
import { unusableReason } from "./merge.js";
import { transcribe, transcribeClip } from "./worker-client.js";

export interface PipelineHooks {
  notify?: (text: string) => Promise<unknown> | void;
  /** `held`: review is on, so it waits for approval instead of going to Foundry. */
  onSummary?: (file: SummaryFile, info: { held: boolean }) => Promise<unknown> | void;
  /** Runs before summarizing, e.g. to wait for the Foundry chat log of a session just stopped. */
  beforeSummary?: () => Promise<unknown>;
  log?: (msg: string) => void;
}

const running = new Set<string>();
/** Transcription progress (0..1) of sessions currently being transcribed. */
const progress = new Map<string, number>();

export function isProcessing(sessionId: string) {
  return running.has(sessionId);
}

export function processingProgress(sessionId: string) {
  return progress.get(sessionId) ?? null;
}

/**
 * Why `processSession` would refuse this session right now, or null. The one statement of these
 * rules: the pipeline enforces them, and the commands check them first to answer before starting.
 */
export function processBlocker(session: SessionRow | undefined, opts: { retranscribe?: boolean } = {}): string | null {
  if (!session) return "No such session.";
  const unusable = unusableReason(session);
  if (unusable) return unusable;
  if (running.has(session.id)) return `Session ${session.number} is already being processed.`;
  if (opts.retranscribe && session.audio_purged) {
    return `Session ${session.number}'s audio was already deleted, so it can't be re-transcribed.`;
  }
  return null;
}

/**
 * Transcribe (unless transcript.json already exists) and summarize a finished
 * session. Every step writes its output to disk, so a failed run can be resumed.
 */
export async function processSession(
  store: Store,
  sessionId: string,
  opts: PipelineHooks & { retranscribe?: boolean; skipSummary?: boolean; provider?: LLMProvider } = {},
) {
  const session = store.getSession(sessionId);
  const blocker = processBlocker(session, opts);
  if (blocker || !session) throw new Error(blocker ?? "No such session.");
  running.add(sessionId);
  const log = opts.log ?? console.log;
  const notify = async (text: string) => {
    try {
      await opts.notify?.(text);
    } catch (err) {
      log(`[pipeline] notify failed: ${err}`);
    }
  };
  const setStatus = (status: Parameters<Store["setSessionStatus"]>[1], error: string | null = null) => {
    store.setSessionStatus(sessionId, status, error);
    bus.emitEvent({ type: "session.status", sessionId, status, error });
  };

  try {
    const paths = sessionPaths(sessionId);
    // A game is one or more recordings (a merged continuation keeps its own folder); each is
    // transcribed by the worker in its own folder, then the game's files are built from them.
    const recordings = sessionRecordings(sessionId)
      .map((rid) => ({ rid, p: sessionPaths(rid) }))
      .filter(({ p }) => fs.existsSync(p.timeline) || fs.existsSync(p.segmentsJournal));
    const todo = recordings.filter(({ p }) => opts.retranscribe || !fs.existsSync(p.recordingTranscript));
    if (todo.length) {
      const timelines = todo.map(({ p }) => readTimeline(p.recording));
      const total = timelines.reduce((n, t) => n + t.segments.length, 0);
      if (!total) throw new Error("No speech was recorded in this session");
      setStatus("transcribing");
      const started = Date.now();
      const deleteAudio = config.deleteAudioAfterTranscribe;
      progress.set(sessionId, 0);
      let toldTable = false;
      let done = 0;
      for (const [i, { p }] of todo.entries()) {
        const timeline = timelines[i]!;
        if (!timeline.segments.length) continue;
        const names = timeline.participants.flatMap((x) => (x.character ? [x.character] : []));
        await transcribe(p.recording, sttKeywords(names, campaignFolderOfPath(p.recording)), {
          deleteAudio,
          clipCount: timeline.segments.length,
          onWaiting: (msg) => {
            log(`[pipeline] session ${session.number}: ${msg}`);
            if (!toldTable) {
              toldTable = true;
              void notify(
                `⏳ Session ${session.number}: ${msg}. Retrying for a few minutes; nothing is lost if it doesn't come back.`,
              );
            }
          },
          onProgress: (f) => {
            const overall = (done + f * timeline.segments.length) / total;
            progress.set(sessionId, overall);
            log(`[pipeline] session ${session.number}: transcribing ${Math.round(overall * 100)}%`);
          },
        });
        done += timeline.segments.length;
        if (deleteAudio) {
          // Every clip's text is in the recording's transcript.json; only empty folders are left.
          fs.rmSync(p.audio, { recursive: true, force: true });
        }
      }
      progress.delete(sessionId);
      if (deleteAudio) store.markAudioPurged(sessionId);
      composeSession(store, sessionId);
      const secs = Math.round((Date.now() - started) / 1000);
      const took = secs < 120 ? `${secs} s` : `${Math.round(secs / 60)} min`;
      await notify(`📝 Session ${session.number} transcribed (${total} clips in ${took}).`);
    } else if (!fs.existsSync(paths.transcriptJson)) {
      if (!recordings.length) throw new Error("No speech was recorded in this session");
      composeSession(store, sessionId);
    }

    if (opts.skipSummary) {
      setStatus("complete");
      await notify(
        `📄 Session ${session.number}'s transcript is saved on the host at \`${paths.transcriptMd}\` ` +
          `(Markdown any LLM can read; \`transcript.json\` beside it has the same lines as data). ` +
          `No summary was written. Run \`/scrib summarize\` if you want one.`,
      );
      return null;
    }

    await opts.beforeSummary?.();
    setStatus("summarizing");
    const file = await summarizeSession(store, sessionId, { log, provider: opts.provider });
    store.markSummarized(sessionId);
    bus.emitEvent({ type: "session.status", sessionId, status: "complete" });
    const held = deliver(store, sessionId, log);
    await opts.onSummary?.(file, { held });
    return file;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const number = store.getSession(sessionId)?.number ?? "?";
    log(`[pipeline] session ${number} (${sessionId}) failed: ${err instanceof Error ? err.stack : err}`);
    setStatus("failed", message);
    const transcribed = fs.existsSync(sessionPaths(sessionId).transcriptJson);
    const resume = transcribed && !opts.retranscribe ? `/scrib summarize session:${number}` : `/scrib process session:${number}`;
    await notify(
      `⚠️ Processing session ${number} failed: ${message}\n` +
        `${transcribed ? "The transcript is saved." : "Every recorded clip is kept on disk."} ` +
        `Fix the problem, then run \`${resume}\` to resume.`,
    );
    throw err;
  } finally {
    running.delete(sessionId);
    progress.delete(sessionId);
  }
}

/** Sends a new summary to Foundry, unless review holds it for approval. Returns whether it was held. */
function deliver(store: Store, sessionId: string, log: (msg: string) => void) {
  const session = store.getSession(sessionId)!;
  if (config.reviewBeforeFoundry) {
    log(`[pipeline] session ${session.number}: summary held for review before Foundry`);
    return true;
  }
  announceSummary(store, session);
  return false;
}

/**
 * Review: has the LLM correct a session's summary as `feedback` says (summarize.ts `reviseSummary`).
 * Runs under the same guard as processing, so nothing else summarizes it meanwhile. A failure
 * leaves the summary as it was: the session stays complete, with the reason in its error.
 */
export async function reviseSession(
  store: Store,
  sessionId: string,
  feedback: string,
  opts: Omit<PipelineHooks, "beforeSummary"> & { provider?: LLMProvider } = {},
) {
  const session = store.getSession(sessionId);
  const blocker = processBlocker(session);
  if (blocker || !session) throw new Error(blocker ?? "No such session.");
  if (!fs.existsSync(sessionPaths(sessionId).summary)) throw new Error(`Session ${session.number} has no summary to revise.`);
  running.add(sessionId);
  const log = opts.log ?? console.log;
  const notify = async (text: string) => {
    try {
      await opts.notify?.(text);
    } catch (err) {
      log(`[pipeline] notify failed: ${err}`);
    }
  };
  const setStatus = (status: Parameters<Store["setSessionStatus"]>[1], error: string | null = null) => {
    store.setSessionStatus(sessionId, status, error);
    bus.emitEvent({ type: "session.status", sessionId, status, error });
  };
  try {
    setStatus("summarizing");
    const file = await reviseSummary(store, sessionId, feedback, { log, provider: opts.provider });
    setStatus("complete");
    const held = deliver(store, sessionId, log);
    await opts.onSummary?.(file, { held });
    return file;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log(`[pipeline] session ${session.number}: revising the summary failed: ${err instanceof Error ? err.stack : err}`);
    setStatus("complete", `Revising the summary failed: ${message}. The summary is unchanged.`);
    await notify(`⚠️ Revising session ${session.number}'s summary failed: ${message}\nThe summary is unchanged.`);
    throw err;
  } finally {
    running.delete(sessionId);
  }
}

/**
 * Has the LLM write the session's story (the Console's Summary) with the summarize-session skill's
 * scripts (story-write.ts). Runs under the same guard as processing, so nothing else summarizes it
 * meanwhile. A failure leaves any story as it was, with the reason in the session's error.
 */
export async function writeStorySession(
  store: Store,
  sessionId: string,
  opts: Pick<PipelineHooks, "notify" | "log"> & {
    provider?: LLMProvider;
    run?: ScriptRunner;
    onStory?: (result: StoryWriteResult) => Promise<unknown> | void;
    /** `prepare.py --role` values, when the Console confirmed who each recorded GM is. */
    roleArgs?: string[];
  } = {},
) {
  const session = store.getSession(sessionId);
  const blocker = processBlocker(session);
  if (blocker || !session) throw new Error(blocker ?? "No such session.");
  if (!fs.existsSync(sessionPaths(sessionId).transcriptJson)) throw new Error(`Session ${session.number} has no transcript yet.`);
  running.add(sessionId);
  const log = opts.log ?? console.log;
  const before = session.status === "failed" ? "failed" : "complete";
  const setStatus = (status: Parameters<Store["setSessionStatus"]>[1], error: string | null = null) => {
    store.setSessionStatus(sessionId, status, error);
    bus.emitEvent({ type: "session.status", sessionId, status, error });
  };
  try {
    setStatus("summarizing");
    const result = await writeStory(store, sessionId, { log, provider: opts.provider, run: opts.run, roleArgs: opts.roleArgs });
    store.markSummarized(sessionId);
    // verify.py's remaining problems are the reviewer's call, and a CLI that made no banner says why:
    // the session's notice lists both.
    const notes = [
      result.checked && !result.pass
        ? `The summary was written, but verify.py still finds ${result.failures.length} problem(s); check them when reviewing: ` +
          result.failures.slice(0, 3).join(" · ") + (result.failures.length > 3 ? " · …" : "")
        : null,
      result.banner.asked && !result.banner.file ? result.banner.note : null,
    ].filter(Boolean);
    setStatus("complete", notes.length ? notes.join(" ") : null);
    try {
      await opts.onStory?.(result);
    } catch (err) {
      log(`[pipeline] notify failed: ${err}`);
    }
    return result;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log(`[pipeline] session ${session.number}: writing the story failed: ${err instanceof Error ? err.stack : err}`);
    setStatus(before, `Writing the summary failed: ${message}`);
    try {
      await opts.notify?.(`⚠️ Writing session ${session.number}'s summary failed: ${message}`);
    } catch (e) {
      log(`[pipeline] notify failed: ${e}`);
    }
    throw err;
  } finally {
    running.delete(sessionId);
  }
}

/**
 * Hand a just-finished clip to the worker while the session is still running.
 * Failures are only logged: the end-of-session job picks up anything missed.
 */
export function makeLiveTranscriber(recordingDir: string, log: (msg: string) => void = console.log) {
  let warned = false;
  const campaign = campaignFolderOfPath(recordingDir);
  return (file: string, characterNames: string[]) => {
    transcribeClip(recordingDir, file, sttKeywords(characterNames, campaign), config.deleteAudioAfterTranscribe).catch((err) => {
      if (!warned) log(`[live] could not reach the worker; clips will be transcribed at /scrib stop: ${err.message}`);
      warned = true;
    });
  };
}

/** Delete raw audio for sessions summarized more than `days` ago. */
export function purgeExpiredAudio(store: Store, days: number, log: (msg: string) => void = console.log) {
  if (days <= 0) return;
  const cutoff = new Date(Date.now() - days * 86_400_000);
  for (const s of store.sessionsWithExpiredAudio(cutoff)) {
    for (const rid of sessionRecordings(s.id)) fs.rmSync(sessionPaths(rid).audio, { recursive: true, force: true });
    store.markAudioPurged(s.id);
    log(`[retention] purged audio for session ${s.number} (${s.id})`);
  }
}
