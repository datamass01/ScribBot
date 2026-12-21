// What a session is waiting for, in words, and the one thing to do next. The session list, the
// "Continue where you left off" prompt and the session page all use these rules, so a session
// reads the same everywhere. Pure functions (no DOM, no fetch): bot/test/console-state.test.js
// runs them against fixtures. The bot's /admin routes stay the authority on what's allowed; these
// only decide what to offer.

/** "1h 05m", "12m 30s", "45s". */
export function elapsed(sec) {
  sec = Math.max(0, Math.round(sec));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return h ? `${h}h ${String(m).padStart(2, "0")}m` : m ? `${m}m ${String(s).padStart(2, "0")}s` : `${s}s`;
}

/** "Nov 11, 2026" in the browser's language. */
export const day = (iso, locale) => new Date(iso).toLocaleDateString(locale, { year: "numeric", month: "short", day: "numeric" });

/** The session's title, or a name from its date when it has none. */
export const displayTitle = (s, locale) => (s.title && s.title.trim()) || `Game of ${day(s.startedAt, locale)}`;

/**
 * Why a summary can't be written now, from /status (null: it can, or the bot is down and can't say).
 * Same wording as the Settings tab uses.
 */
export function llmProblem(status) {
  const l = status?.llm;
  if (!l || status?.monitor?.bot !== "online") return null;
  if (l.credentialsError || !l.credentials) return "Check access to your summary service in Settings → Summaries.";
  if (!l.model) return "Choose a model in Settings → Summaries.";
  return null;
}

/** Summaries are written automatically after each session (AUTO_SUMMARIZE and a working LLM). */
const autoSummary = (status) => status?.llm?.autoSummarize !== false && !llmProblem(status);

/**
 * Where a summary stands with Foundry, kept apart: approved (by a person, when review is on), sent
 * (the bot handed it over) and confirmed (Foundry's module reported the journal entry).
 *   receipt: "confirmed" | "sent" | null, for the latest send.
 *   stale:   Foundry holds an older version than the one on disk (it changed after it was sent).
 */
export function delivery(s) {
  const review = s.reviewRequired ? s.storyReview : null;
  // "unknown": the list came from the Console's own read of the database (the bot is down), which
  // can't tell whether review is on or what was approved.
  const approval = s.reviewRequired === undefined ? "unknown" : !s.reviewRequired ? "not-required" : !review ? null : review.state; // approved | changed | pending
  const sent = s.storySentAt || null;
  const confirmedAt = s.storyJournalAt || null;
  const confirmed = Boolean(confirmedAt && (!sent || confirmedAt >= sent));
  const receipt = confirmed ? "confirmed" : sent ? "sent" : null;
  return {
    approval,
    approvedAt: review?.approvedAt ?? null,
    sentAt: sent,
    confirmedAt: confirmed ? confirmedAt : null,
    journalName: confirmed ? s.storyJournalName || null : null,
    receipt,
    stale: Boolean(receipt && (approval === "changed" || approval === "pending" ||
      (approval === "approved" && review.approvedAt > (sent || confirmedAt)))),
  };
}

const TONE = { live: "rec", busy: "info", failed: "err", attention: "warn", ready: "info", waiting: "warn", done: "ok", quiet: "skip" };

/**
 * The session's state: a short label, a tone for its colour (always paired with the words), a
 * sentence of detail, and the primary action or null.
 *
 * ctx: { status (from /status), readOnly (the bot is down), now (ms, for elapsed time) }
 * An action is { act, label, title, disabled }; `act` matches the Sessions tab's data-act names.
 */
export function sessionState(s, ctx = {}) {
  const { status = null, readOnly = false, now = Date.now() } = ctx;
  const off = readOnly ? "Start the bot to change sessions." : null;
  const act = (a, label, title = "", why = null) => ({ act: a, label, title: why || title, disabled: Boolean(why) });
  const state = (key, tone, label, detail, action = null) => ({ key, tone: TONE[tone], label, detail, action, attention: ATTENTION.has(key) });

  if (s.deletedAt) {
    return state("trash", "quiet", s.purgedAt ? "Deleted" : "In the trash", s.purgedAt ? "Deleted permanently." : "Restore it to use it again.",
      s.purgedAt ? null : act("restore", "Restore", "", off));
  }
  if (s.mergedInto != null) return state("merged", "quiet", `Part of session ${s.mergedInto}`, `Merged into session ${s.mergedInto}; open that one.`);
  if (s.recording) {
    const since = elapsed((now - Date.parse(s.startedAt)) / 1000);
    return state("live", "live", `Recording · ${since}`, "The bot is in the voice channel, recording.", act("stop", "Stop recording", "", off));
  }
  if (s.processing) {
    const writing = s.status === "summarizing";
    const pct = s.progress != null ? ` ${Math.round(s.progress * 100)}% done.` : "";
    const next = writing
      ? "Review appears when it's ready."
      : autoSummary(status) ? "Then the summary is written automatically." : "Then you can write the summary.";
    return state("busy", "busy", writing ? "Writing summary" : "Transcribing", `${pct.trim()} ${next} It's safe to close this page.`.trim());
  }
  if (s.status === "failed") {
    const step = !s.hasTranscript ? "Transcription failed" : !s.hasStory ? "Summary failed" : "Failed";
    return state("failed", "failed", step, s.error || "Something went wrong; resuming picks up where it stopped.",
      act("process", "Resume", "Run the missing steps again; finished steps are skipped.", off));
  }
  if (!s.hasTranscript) {
    // Stopped but not transcribed (the bot was restarted, or the audio is gone).
    if (s.audioPurged) return state("empty", "quiet", "No transcript", "The audio was deleted before it was transcribed.");
    return state("untranscribed", "attention", "Not transcribed", "The recording hasn't been turned into text yet.",
      act("process", "Transcribe", "Transcribe the recording; finished steps are skipped.", off));
  }
  if (!s.hasStory) {
    const problem = llmProblem(status);
    if (problem && status?.llm?.autoSummarize === false) {
      return state("transcript", "ready", "Transcript ready", "Summaries aren't set up, so there's a transcript to read.",
        act("read-transcript", "Read transcript"));
    }
    return state("transcript", "ready", "Transcript ready", "Create a summary from the transcript and chat log.",
      act("write-story", "Write summary", "Takes a few minutes.", off || problem));
  }
  const d = delivery(s);
  if (d.approval === "pending" || d.approval === "changed") {
    const changed = d.approval === "changed";
    const older = d.receipt === "confirmed" ? " Foundry still has the version sent before." : "";
    return state(changed ? "changed" : "review", "attention", changed ? "Changed since approval" : "Review needed",
      `${changed ? "Edited or rewritten after it was approved." : "Summary ready."} Approve for later or approve and post to Foundry now.${older}`,
      act("review-story", "Review summary", "See it as Foundry will, correct it and approve it.", off));
  }
  if (d.approval === "unknown" && !d.receipt) {
    return state("written", "ready", "Summary written", "Start the bot to see whether it's been reviewed, and to send it to Foundry.", act("read-summary", "Read summary"));
  }
  if (d.stale) return state("ready", "ready", "Ready for Foundry", "Approved since the last post. Send this version to update the journal.", act("post-story", "Post to Foundry", "", off));
  if (d.receipt === "confirmed") {
    return state("confirmed", "done", "In Foundry", `In Foundry as “${d.journalName || "the session's journal"}”.`,
      act("read-summary", "Read summary"));
  }
  if (d.receipt === "sent") {
    return state("waiting", "waiting", "Waiting for Foundry",
      "Sent; Foundry hasn't confirmed it yet. It imports when a GM or the bridge user has the world open.",
      act("check-foundry", "Check connection"));
  }
  return state("ready", "ready", "Ready for Foundry", d.approval === "approved" ? "Approved. Post this version to Foundry when you’re ready." : "You can post this summary without approval.", act("post-story", "Post to Foundry", "Creates or updates its journal entry.", off));
}

/** States that need someone: the Needs attention filter and the outstanding count. Never an optional unwritten summary. */
const ATTENTION = new Set(["failed", "untranscribed", "review", "changed", "ready"]);

const ACTIVE = new Set(["live", "busy"]);
const RANK = { busy: 0, failed: 1, review: 2, changed: 2, untranscribed: 3, ready: 4 };

/**
 * What the landing page leads with.
 *   live:  every recording in progress, whichever campaign (one per Discord server).
 *   task:  the one session to continue in the recording campaign: work in progress, then a
 *          failure, a required review, then its latest session.
 *   other: how many other sessions need attention, in any campaign.
 */
export function nextTask(list, ctx = {}, campaignId = null) {
  const rows = list.filter((s) => !s.deletedAt && s.mergedInto == null).map((s) => ({ s, st: sessionState(s, ctx) }));
  const live = rows.filter((r) => r.st.key === "live");
  const here = rows.filter((r) => campaignId == null || r.s.campaignId === campaignId).filter((r) => r.st.key !== "live");
  const newest = (a, b) => Date.parse(b.s.startedAt) - Date.parse(a.s.startedAt);
  const ranked = here.filter((r) => r.st.key in RANK).sort((a, b) => RANK[a.st.key] - RANK[b.st.key] || newest(a, b));
  const task = ranked[0] ?? [...here].sort(newest)[0] ?? null;
  const other = rows.filter((r) => r !== task && r.st.attention && !ACTIVE.has(r.st.key)).length;
  return { live, task, other };
}

/**
 * One line on whether tonight's game can run, and what's affected when it can't. Each item names
 * the task it blocks and the setup check that fixes it (Settings → Setup checklist).
 *   { tone: "ok" | "warn" | "err", items: [{ tone, text, check, area }] }
 */
export function readiness(status) {
  const items = [];
  const add = (tone, area, text, check = null) => items.push({ tone, area, text, check });
  if (!status) return { tone: "err", headline: "The Console isn't answering.", items };
  if (status.monitor?.bot !== "online") {
    add("err", "bot", "The bot isn't running: sessions are read-only and nothing can be recorded. Start it with .\\start.ps1.", "bot");
  } else if (status.discord && status.discord.ready === false) {
    add("err", "discord", "The bot isn't connected to Discord, so a recording can't start.", "bot");
  } else {
    add("ok", "discord", "Discord connected");
  }
  const w = status.worker || {};
  const live = (status.recordings || []).length > 0;
  if (w.reachable && w.loadError) {
    add("err", "worker", "Transcription couldn't load the speech model. Your audio is saved.", "worker");
  } else if (w.reachable) {
    add(w.paused ? "warn" : "ok", "worker", w.paused ? "Transcription is paused. Resume it in System." : "Transcription ready", w.paused ? "worker" : null);
  } else if (w.autostart && w.startFailedAt) {
    add("err", "worker", "Transcription failed to start. Your recordings are saved.", "worker");
  } else if (w.autostart && !live) {
    add("ok", "worker", "Transcription starts automatically");
  } else if (status.monitor?.bot === "online" || w.url) {
    add("err", "worker", live ? "Transcription stopped responding. Your audio is saved." : "Transcription is unavailable. You can still record.", "worker");
  }
  const problem = llmProblem(status);
  if (problem && status.llm?.autoSummarize !== false) add("warn", "llm", `Summaries can't be written: ${problem}`, "llm");
  if (status.monitor?.bot === "online" && status.foundry && !status.foundry.sockets && live) {
    add("warn", "foundry", "Foundry isn't connected, so the chat and combat log aren't captured.", "foundry");
  }
  const worst = items.some((i) => i.tone === "err") ? "err" : items.some((i) => i.tone === "warn") ? "warn" : "ok";
  return { tone: worst, items };
}

/** Use the same destination for a header warning and its explanation on Sessions. */
export function recoveryLink(issue, status, back) {
  const paused = issue.area === "worker" && status.worker?.paused && !status.worker?.loadError;
  const system = paused || issue.area === "foundry";
  const labels = { bot: "Bot offline", discord: "Discord offline", worker: paused ? "Transcription paused" : "Transcription unavailable",
    llm: "Summaries unavailable", foundry: "Foundry offline" };
  const actions = { bot: "Check startup", discord: "Check Discord", worker: paused ? "View resume controls" : "Check transcription",
    llm: "Set up summaries", foundry: "Check connection" };
  const href = system ? "#system" : `#settings?check=${issue.check}&back=${encodeURIComponent(back || "#sessions")}`;
  return { label: labels[issue.area], action: actions[issue.area], href };
}

// ---------- routes
// #sessions                                  the landing page; ?f=attention|trash&c=<campaign id>&q=<search>
// #sessions/<campaign id or ->/<session id>   one session
// #sessions/<…>/<session id>/review           its review before Foundry
// #campaigns (#campaign), #system (#monitoring), #settings (#configuration); ?check=<id>&back=<hash>
const TAB_ALIASES = { "": "sessions", sessions: "sessions", campaign: "campaign", campaigns: "campaign", monitoring: "monitoring",
  system: "monitoring", configuration: "configuration", settings: "configuration" };

export function parseRoute(hash) {
  const raw = String(hash || "").replace(/^#/, "");
  const [path, query = ""] = raw.split("?");
  const parts = path.split("/").filter((p) => p !== "").map((p) => {
    try { return decodeURIComponent(p); } catch { return p; }
  });
  const params = Object.fromEntries(new URLSearchParams(query));
  const tab = TAB_ALIASES[parts[0] ?? ""] ?? "sessions";
  if (tab === "sessions" && parts.length >= 3) {
    const campaign = parts[1] === "-" ? null : Number(parts[1]);
    return { tab, campaign: Number.isFinite(campaign) ? campaign : null, session: parts[2], view: parts[3] === "review" ? "review" : "detail", params };
  }
  return { tab, campaign: null, session: null, view: "list", params };
}

/** A link to a session's page (or its review), by its campaign and its stable id. */
export const sessionHref = (s, view = "detail") =>
  `#sessions/${s.campaignId ?? "-"}/${encodeURIComponent(s.id)}${view === "review" ? "/review" : ""}`;

/** The list's own link, carrying its filter, campaign and search so Back restores them. */
export function listHref({ filter = "all", campaign = "all", search = "" } = {}) {
  const q = new URLSearchParams();
  if (filter && filter !== "all") q.set("f", filter);
  if (campaign && campaign !== "all") q.set("c", String(campaign));
  if (search) q.set("q", search);
  const s = q.toString();
  return `#sessions${s ? `?${s}` : ""}`;
}

/** Which Settings group fixes each setup check. */
export const CHECK_GROUP = { "discord-config": "Discord", bot: "Discord", "api-token": "Network", worker: "Transcription", "worker-venv": "Transcription",
  llm: "Summaries", foundry: "Foundry", disk: "Storage and retention" };
