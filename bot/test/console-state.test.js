// Tests the Console's shared session rules (console/scribconsole/static/state.js): the label and next
// action the session list, the "Continue where you left off" prompt and the session page all show.
import { describe, expect, it } from "vitest";
import {
  delivery, displayTitle, listHref, nextTask, parseRoute, readiness, recoveryLink, sessionHref, sessionState,
} from "../../console/scribconsole/static/state.js";

const NOW = Date.parse("2026-11-11T21:00:00Z");
const online = {
  monitor: { bot: "online" },
  discord: { ready: true },
  worker: { reachable: true },
  llm: { credentials: "api key", model: "m", autoSummarize: true },
  foundry: { sockets: 1 },
  recordings: [],
};
const ctx = { status: online, now: NOW };

/** A finished, transcribed session with an approved summary that was never sent. */
const base = (over = {}) => ({
  id: "s1", number: 15, title: "The Last Gate", campaignId: 2, startedAt: "2026-11-11T18:00:00Z", status: "complete",
  recording: false, processing: false, progress: null, mergedInto: null, deletedAt: null, purgedAt: null, error: null,
  hasTranscript: true, hasStory: true, audioPurged: false,
  reviewRequired: true, storyReview: { state: "approved", approvedAt: "2026-11-11T20:00:00Z" },
  storySentAt: null, storyJournalAt: null, storyJournalName: null,
  ...over,
});

describe("sessionState", () => {
  const cases = [
    ["live", { recording: true, status: "recording" }, "Recording · 3h 00m", "stop"],
    ["busy", { processing: true, status: "transcribing", hasStory: false, progress: 0.4 }, "Transcribing", null],
    ["busy", { processing: true, status: "summarizing", hasStory: false }, "Writing summary", null],
    ["failed", { status: "failed", hasTranscript: false, hasStory: false, error: "worker down" }, "Transcription failed", "process"],
    ["failed", { status: "failed", hasStory: false, error: "LLM said no" }, "Summary failed", "process"],
    ["transcript", { hasStory: false, storyReview: null }, "Transcript ready", "write-story"],
    ["review", { storyReview: { state: "pending", approvedAt: null } }, "Review needed", "review-story"],
    ["changed", { storyReview: { state: "changed", approvedAt: "2026-11-11T20:00:00Z" } }, "Changed since approval", "review-story"],
    ["ready", {}, "Ready for Foundry", "post-story"],
    ["waiting", { storySentAt: "2026-11-11T20:05:00Z" }, "Waiting for Foundry", "check-foundry"],
    ["confirmed", { storySentAt: "2026-11-11T20:05:00Z", storyJournalAt: "2026-11-11T20:06:00Z", storyJournalName: "Session 15" }, "In Foundry", "read-summary"],
  ];
  for (const [key, over, label, act] of cases) {
    it(`${key}: ${label}`, () => {
      const st = sessionState(base(over), ctx);
      expect(st.key).toBe(key);
      expect(st.label).toBe(label);
      expect(st.action?.act ?? null).toBe(act);
    });
  }

  it("never calls a session complete or done while its review is pending", () => {
    const st = sessionState(base({ status: "complete", storyReview: { state: "pending", approvedAt: null } }), ctx);
    expect(st.tone).not.toBe("ok");
    expect(st.label).not.toMatch(/complete/i);
    expect(st.attention).toBe(true);
  });

  it("doesn't treat an unwritten summary as a problem", () => {
    const st = sessionState(base({ hasStory: false, storyReview: null }), ctx);
    expect(st.attention).toBe(false);
    expect(st.tone).not.toBe("err");
  });

  it("offers the transcript instead when summaries aren't set up and aren't automatic", () => {
    const status = { ...online, llm: { credentials: null, model: "m", autoSummarize: false } };
    const st = sessionState(base({ hasStory: false, storyReview: null }), { status, now: NOW });
    expect(st.action.act).toBe("read-transcript");
  });

  it("disables Write summary with the reason when the LLM can't run", () => {
    const status = { ...online, llm: { credentials: null, model: "m", autoSummarize: true } };
    const st = sessionState(base({ hasStory: false, storyReview: null }), { status, now: NOW });
    expect(st.action.act).toBe("write-story");
    expect(st.action.disabled).toBe(true);
    expect(st.action.title).toContain("Settings → Summaries");
  });

  it("offers nothing that changes a session while the bot is down", () => {
    for (const over of [{ recording: true }, { status: "failed", hasStory: false }, { storyReview: { state: "pending" } }, {}]) {
      const a = sessionState(base(over), { status: online, readOnly: true, now: NOW }).action;
      expect(a?.disabled).toBe(true);
    }
  });

  it("puts trash and merges before anything else", () => {
    expect(sessionState(base({ deletedAt: "x", recording: true }), ctx).key).toBe("trash");
    expect(sessionState(base({ mergedInto: 3, status: "failed" }), ctx).key).toBe("merged");
    expect(sessionState(base({ deletedAt: "x", purgedAt: "y" }), ctx).action).toBeNull();
  });

  it("says when Foundry still has the version from before a change", () => {
    const st = sessionState(base({ storyReview: { state: "changed" }, storySentAt: "a", storyJournalAt: "b" }), ctx);
    expect(st.detail).toMatch(/still has the version sent before/);
  });

  it("doesn't claim a summary is ready for Foundry when the bot is down and review is unknown", () => {
    const offline = base({ reviewRequired: undefined, storyReview: undefined });
    const st = sessionState(offline, { status: { monitor: { bot: "offline" } }, readOnly: true, now: NOW });
    expect(st.key).toBe("written");
    expect(st.attention).toBe(false);
    // A receipt is still known from the database.
    expect(sessionState({ ...offline, storySentAt: "a", storyJournalAt: "b" }, { readOnly: true }).key).toBe("confirmed");
  });

  it("offers to post a new approval even if an earlier version was confirmed", () => {
    const s = base({ storySentAt: "2026-11-10T10:00:00Z", storyJournalAt: "2026-11-10T10:01:00Z" });
    expect(delivery(s).stale).toBe(true);
    expect(sessionState(s, ctx).action.act).toBe("post-story");
  });

  it("without review, a sent summary waits for Foundry and a new one is ready to post", () => {
    expect(sessionState(base({ reviewRequired: false, storyReview: null }), ctx).key).toBe("ready");
    expect(sessionState(base({ reviewRequired: false, storySentAt: "2026-11-12" }), ctx).key).toBe("waiting");
  });
});

describe("delivery", () => {
  it("keeps approval, sending and confirmation apart", () => {
    const d = delivery(base({ storySentAt: "2026-11-11T20:05:00Z" }));
    expect(d).toMatchObject({ approval: "approved", receipt: "sent", confirmedAt: null, stale: false });
  });
  it("an older confirmation doesn't confirm a newer send", () => {
    const d = delivery(base({ storySentAt: "2026-11-12T10:00:00Z", storyJournalAt: "2026-11-11T20:06:00Z" }));
    expect(d.receipt).toBe("sent");
  });
  it("marks the receipt stale when the summary changed after it was sent", () => {
    const d = delivery(base({ storyReview: { state: "changed" }, storySentAt: "a", storyJournalAt: "b", storyJournalName: "S15" }));
    expect(d).toMatchObject({ receipt: "confirmed", stale: true, journalName: "S15" });
  });
});

describe("nextTask", () => {
  const list = [
    base({ id: "old", number: 13, startedAt: "2026-10-14T18:00:00Z", storySentAt: "a", storyJournalAt: "b" }),
    base({ id: "review", number: 14, startedAt: "2026-10-28T18:00:00Z", storyReview: { state: "pending" } }),
    base({ id: "other-campaign", number: 3, campaignId: 9, status: "failed", hasStory: false }),
    base({ id: "live-a", number: 16, recording: true }),
    base({ id: "live-b", number: 4, campaignId: 9, recording: true }),
  ];

  it("lists every live recording, across campaigns", () => {
    expect(nextTask(list, ctx, 2).live.map((r) => r.s.id)).toEqual(["live-a", "live-b"]);
  });

  it("leads with the recording campaign's required review and counts the rest", () => {
    const t = nextTask(list, ctx, 2);
    expect(t.task.s.id).toBe("review");
    expect(t.other).toBe(1); // the other campaign's failure
  });

  it("puts work in progress before failures and reviews", () => {
    const t = nextTask([...list, base({ id: "busy", processing: true, status: "transcribing", hasStory: false })], ctx, 2);
    expect(t.task.s.id).toBe("busy");
  });

  it("falls back to the latest session when nothing is outstanding", () => {
    const t = nextTask([list[0], base({ id: "newer", startedAt: "2026-11-01T18:00:00Z", storySentAt: "a", storyJournalAt: "b" })], ctx, 2);
    expect(t.task.s.id).toBe("newer");
    expect(t.other).toBe(0);
  });

  it("has nothing to offer an empty library", () => {
    expect(nextTask([], ctx, 2)).toEqual({ live: [], task: null, other: 0 });
  });
});

describe("readiness", () => {
  const texts = (s) => readiness(s).items.map((i) => `${i.tone}:${i.text}`);

  it("routes paused transcription to controls and a failed model to setup", () => {
    for (const [worker, href] of [
      [{ reachable: true, paused: true }, "#system"],
      [{ reachable: true, loadError: "failed" }, "#settings?check=worker&back=%23sessions"],
    ]) {
      const status = { ...online, worker };
      const problem = readiness(status).items.find(i => i.tone !== "ok");
      expect(recoveryLink(problem, status, "#sessions").href).toBe(href);
    }
  });

  it("is ready when everything is", () => {
    expect(readiness(online).tone).toBe("ok");
  });

  it("an idle worker the bot starts by itself isn't a fault", () => {
    const r = readiness({ ...online, worker: { reachable: false, autostart: true } });
    expect(r.tone).toBe("ok");
    expect(texts({ ...online, worker: { reachable: false, autostart: true } })).toContain("ok:Transcription starts automatically");
  });

  it("a worker that failed to start is", () => {
    const r = readiness({ ...online, worker: { reachable: false, autostart: true, startFailedAt: "2026-11-11T20:00:00Z" } });
    expect(r.tone).toBe("err");
    expect(r.items.find((i) => i.area === "worker").check).toBe("worker");
  });

  it("a missing worker matters while recording, even with autostart", () => {
    const r = readiness({ ...online, recordings: [{ number: 1 }], worker: { reachable: false, autostart: true } });
    expect(r.tone).toBe("err");
  });

  it("a paused worker is a warning", () => {
    expect(readiness({ ...online, worker: { reachable: true, paused: true } }).tone).toBe("warn");
  });

  it("says the bot is offline and points at its check", () => {
    const r = readiness({ monitor: { bot: "offline" }, worker: { reachable: false, autostart: true } });
    expect(r.tone).toBe("err");
    expect(r.items[0]).toMatchObject({ area: "bot", check: "bot" });
  });

  it("names summaries as the affected task when the LLM isn't set up", () => {
    const r = readiness({ ...online, llm: { credentials: null, model: "m", autoSummarize: true } });
    expect(r.items.find((i) => i.area === "llm").text).toMatch(/^Summaries can't be written/);
    // ...but not when summaries only run when asked
    expect(readiness({ ...online, llm: { credentials: null, model: "m", autoSummarize: false } }).tone).toBe("ok");
  });
});

describe("routes", () => {
  it("round-trips a session link by campaign and id", () => {
    const s = base({ id: "1234/5", campaignId: 2 });
    expect(parseRoute(sessionHref(s))).toMatchObject({ tab: "sessions", campaign: 2, session: "1234/5", view: "detail" });
    expect(parseRoute(sessionHref(s, "review"))).toMatchObject({ session: "1234/5", view: "review" });
    expect(parseRoute(sessionHref({ id: "x", campaignId: null }))).toMatchObject({ campaign: null, session: "x" });
  });

  it("keeps the old tab links working", () => {
    expect(parseRoute("#monitoring").tab).toBe("monitoring");
    expect(parseRoute("#system").tab).toBe("monitoring");
    expect(parseRoute("#configuration").tab).toBe("configuration");
    expect(parseRoute("#settings?check=llm&back=%23sessions").params).toEqual({ check: "llm", back: "#sessions" });
    expect(parseRoute("#campaign").tab).toBe("campaign");
    expect(parseRoute("#campaigns").tab).toBe("campaign");
    expect(parseRoute("").tab).toBe("sessions");
    expect(parseRoute("#nonsense").tab).toBe("sessions");
  });

  it("carries the list's filter, campaign and search", () => {
    const href = listHref({ filter: "attention", campaign: 2, search: "gate" });
    expect(parseRoute(href)).toMatchObject({ tab: "sessions", view: "list", params: { f: "attention", c: "2", q: "gate" } });
    expect(listHref({})).toBe("#sessions");
  });
});

describe("displayTitle", () => {
  it("names an untitled session by its date", () => {
    expect(displayTitle({ title: "", startedAt: "2026-11-11T18:00:00Z" }, "en-US")).toBe("Game of Nov 11, 2026");
    expect(displayTitle({ title: "The Last Gate", startedAt: "2026-11-11T18:00:00Z" })).toBe("The Last Gate");
  });
});
