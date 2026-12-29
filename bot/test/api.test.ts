import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "scrib-api-"));
process.env.DATA_DIR = dataDir;
process.env.API_TOKEN = "secret-token";
process.env.API_PORT = "0"; // any free port
process.env.WORKER_URL = "http://127.0.0.1:9"; // nothing listens here: the worker reads as unreachable
// No Anthropic credentials anywhere: empty values stop dotenv filling them from a real .env,
// and an empty config dir hides any `ant auth login` profile on this machine.
process.env.LLM_PROVIDER = "anthropic";
process.env.REVIEW_BEFORE_FOUNDRY = "false"; // these test sending as such; review.test.ts covers the review gate
process.env.AUTO_SUMMARIZE = "true"; // the credential warnings only apply to automatic summaries (see status-manual.test.ts)
process.env.ANTHROPIC_API_KEY = "";
process.env.ANTHROPIC_AUTH_TOKEN = "";
delete process.env.ANTHROPIC_PROFILE;
process.env.ANTHROPIC_CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "scrib-ant-"));

describe("resolveAnthropicCredentials", () => {
  const none = async () => null;
  it("follows the SDK's order and never returns the secret", async () => {
    const { resolveAnthropicCredentials: resolve } = await import("../src/summarize/readiness.js");
    expect(await resolve({ apiKey: "sk-ant-x", authToken: "tok" }, none)).toEqual({ credentials: "api key", error: null });
    expect(await resolve({ authToken: "tok" }, none)).toEqual({ credentials: "auth token", error: null });
    expect(await resolve({}, async () => ({ authentication: { type: "user_oauth" } }))).toEqual({
      credentials: "ant profile (user_oauth)",
      error: null,
    });
    expect(await resolve({}, none)).toEqual({ credentials: null, error: null });
  });
  it("reports a broken profile as missing credentials with the reason", async () => {
    const { resolveAnthropicCredentials: resolve } = await import("../src/summarize/readiness.js");
    const broken = async () => {
      throw new Error('profile "work" not found');
    };
    expect(await resolve({}, broken)).toEqual({ credentials: null, error: 'profile "work" not found' });
  });
});

describe("Foundry API", () => {
  let app: Awaited<ReturnType<typeof import("../src/api/server.js").startApi>>;
  let store: import("../src/db.js").Store;
  let base: string;
  const auth = { authorization: "Bearer secret-token", "content-type": "application/json" };

  beforeAll(async () => {
    const { Store } = await import("../src/db.js");
    const { startApi } = await import("../src/api/server.js");
    store = new Store(":memory:");
    app = await startApi(store, () => null);
    const addr = app.server.address();
    base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
  });
  afterAll(() => app?.close());

  it("requires the token except for /health", async () => {
    expect((await fetch(`${base}/health`)).status).toBe(200);
    expect((await fetch(`${base}/sessions`)).status).toBe(401);
    expect((await fetch(`${base}/sessions`, { headers: { authorization: "Bearer nope" } })).status).toBe(401);
    expect((await fetch(`${base}/sessions?token=secret-token`)).status).toBe(200);
  });

  it("stores the roster and actor names", async () => {
    const res = await fetch(`${base}/roster`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        world: "w",
        users: [
          { id: "u1", name: "Alice", isGM: false, discordId: "111", character: { id: "a1", name: "Thorin", img: "t.png" } },
          { id: "u2", name: "GM", isGM: true },
        ],
        actors: [
          { id: "a1", name: "Thorin", type: "character", classes: [{ name: "Fighter", level: 3 }, { name: "Rogue", level: 2 }], level: 5 },
          { id: "a2", name: "Grubnak" },
        ],
      }),
    });
    expect(await res.json()).toEqual({ ok: true, users: 2, actors: 2, links: 0, sessionId: null, avatars: [] });
    expect(store.getRoster().find((r) => r.foundry_user_id === "u1")).toMatchObject({ actor_name: "Thorin", discord_id: "111" });
    const saved = JSON.parse(fs.readFileSync(path.join(dataDir, "foundry-actors.json"), "utf8"));
    expect(saved[0]).toMatchObject({ name: "Thorin", classes: [{ name: "Fighter", level: 3 }, { name: "Rogue", level: 2 }], level: 5 });
    expect(saved[1]).toMatchObject({ name: "Grubnak", classes: [], level: null, race: null, hpMax: null, img: null, biography: null });
    const cache = path.join(dataDir, "campaigns", store.campaignByWorld("w")!.folder, "foundry-vocabulary.json");
    expect(JSON.parse(fs.readFileSync(cache, "utf8"))).toMatchObject({ extended: false, groups: { actors: ["Thorin", "Grubnak"] } });
  });

  it("asks Foundry to correct a stale Discord ID flag after a roster sync (05 C11)", async () => {
    const { bus } = await import("../src/events.js");
    const roster = store.getRoster();
    store.upsertMapping({ campaignId: 0, guildId: "g", discordId: "222222", foundryUserId: "u1", characterName: "Thorin" });
    const events: unknown[] = [];
    const off = bus.onEvent((e) => events.push(e));
    const res = await fetch(`${base}/roster`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ world: "w", users: [{ id: "u1", name: "Alice", isGM: false, discordId: "111" }], actors: [] }),
    });
    off();
    store.deleteMapping("g", "222222", 0);
    store.replaceRoster(roster);
    expect(await res.json()).toMatchObject({ links: 1 });
    expect(events).toContainEqual({ type: "roster.link", links: [{ foundryUserId: "u1", discordId: "222222" }] });
  });

  it("accepts a chat log for a session and reports missing summaries", async () => {
    const s = store.createSession({ id: "s1", guildId: "g", channelId: "c", textChannelId: null, startedAt: new Date().toISOString() });
    const { bus } = await import("../src/events.js");
    const events: unknown[] = [];
    const off = bus.onEvent((e) => events.push(e));
    const res = await fetch(`${base}/sessions/latest/chatlog`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ messages: [{ id: "m1", timestamp: Date.now(), content: "<p>hi</p>" }], combats: [] }),
    });
    off();
    expect(await res.json()).toMatchObject({ ok: true, messages: 1 });
    // The headless Foundry client waits for this before letting the summary run.
    expect(events).toContainEqual({ type: "chatlog.received", sessionId: "s1" });
    const { sessionPaths } = await import("../src/paths.js");
    // Saved with the recording, and the game's chatlog.json rebuilt from its recordings.
    expect(fs.existsSync(sessionPaths(s.id).recordingChatlog)).toBe(true);
    expect(sessionPaths(s.id).recordingChatlog).toContain(path.join("sessions", s.id, "recordings", s.id));
    // Older modules send no game system; it is stored as null.
    expect(JSON.parse(fs.readFileSync(sessionPaths(s.id).chatlog, "utf8")).system).toBeNull();

    const summary = await fetch(`${base}/sessions/s1/summary`, { headers: auth });
    expect(summary.status).toBe(404);
    const info = await (await fetch(`${base}/sessions/s1`, { headers: auth })).json();
    expect(info).toMatchObject({ number: 1, status: "recording", hasChatlog: true, hasSummary: false });
  });

  it("keeps the game system sent with a chat log", async () => {
    const s = { id: "s1" }; // the session from the previous test; a newer one would change "latest" for later tests
    const system = { id: "pf1", title: "Pathfinder 1", version: "11.8" };
    const res = await fetch(`${base}/sessions/${s.id}/chatlog`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ world: "w", system, messages: [], combats: [] }),
    });
    expect(res.status).toBe(200);
    const { sessionPaths } = await import("../src/paths.js");
    expect(JSON.parse(fs.readFileSync(sessionPaths(s.id).chatlog, "utf8")).system).toEqual(system);
  });

  it("serves the dashboard page without the token", async () => {
    const res = await fetch(`${base}/`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(await res.text()).toContain("ScribBot Monitor");
  });

  it("reports component status behind the token, without secrets", async () => {
    expect((await fetch(`${base}/status`)).status).toBe(401);
    const status = await (await fetch(`${base}/status`, { headers: auth })).json();
    expect(status.worker).toMatchObject({ reachable: false });
    expect(status.warnings).toContain("Transcription worker is unreachable.");
    expect(status.foundry).toMatchObject({ rosterUsers: 2, rosterLinked: 1, lastRosterWorld: "w" });
    expect(status.foundry.lastChatlogAt).toBeTruthy();
    expect(status.sessions[0]).toMatchObject({ id: "s1", status: "recording", hasChatlog: true, processing: false });
    expect(JSON.stringify(status)).not.toContain("secret-token");
  });

  it("warns when automatic summaries use the Anthropic provider without credentials", async () => {
    const status = await (await fetch(`${base}/status`, { headers: auth })).json();
    expect(status.llm).toMatchObject({ provider: "anthropic", credentials: null, autoSummarize: true });
    expect(status.warnings.some((w: string) => w.includes("no credentials for LLM provider 'anthropic'"))).toBe(true);
    expect(status.warnings.some((w: string) => w.includes("ant auth login"))).toBe(true);
  });

  it("returns captured log lines after a sequence number", async () => {
    const { record } = await import("../src/monitor.js");
    record("warn", "first");
    record("error", "second");
    const all = await (await fetch(`${base}/logs`, { headers: auth })).json();
    const first = all.find((e: { msg: string }) => e.msg === "first");
    expect(first).toMatchObject({ level: "warn" });
    const after = await (await fetch(`${base}/logs?after=${first.seq}`, { headers: auth })).json();
    expect(after.map((e: { msg: string }) => e.msg)).toEqual(["second"]);
  });

  it("saves the actor details as the session's copy when a sync names the session", async () => {
    store.createSession({ id: "s-actors", guildId: "g", channelId: "c", textChannelId: null, startedAt: new Date().toISOString() });
    const roster = store.getRoster();
    const actor = { id: "n1", name: "Mayor Vell", type: "npc", race: "Human", gender: "Male", age: "58", height: null, weight: null, hpMax: 14 };
    const res = await fetch(`${base}/roster`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ world: "w", users: [], actors: [actor], sessionId: "s-actors" }),
    });
    store.replaceRoster(roster);
    expect(res.status).toBe(200);
    const { sessionPaths } = await import("../src/paths.js");
    for (const file of [sessionPaths("s-actors").recordingActors, sessionPaths("s-actors").actors]) {
      expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual([{ ...actor, classes: [], level: null, img: null, biography: null, avatar: null }]);
    }
  });

  it("keeps the biography and the player characters' portraits with the session", async () => {
    store.createSession({ id: "s-avatars", guildId: "g", channelId: "c", textChannelId: null, startedAt: new Date().toISOString() });
    const roster = store.getRoster();
    const { sessionPaths } = await import("../src/paths.js");
    const p = sessionPaths("s-avatars");
    const pc = { id: "pc1", name: "Elara", type: "character", img: "worlds/w/elara.webp", biography: "Born in Vell.\n\nHunts the Eye." };
    const actors = [
      pc,
      { id: "npc1", name: "Mayor Vell", type: "npc", img: "worlds/w/vell.png", biography: "The mayor." },
      { id: "pet1", name: "Ash", type: "npc", img: "worlds/w/ash.png" }, // a user's assigned actor
      { id: "pc2", name: "New Hero", type: "character", img: "icons/svg/mystery-man.svg" },
    ];
    const users = [{ id: "u9", name: "Bo", character: { id: "pet1", name: "Ash" } }];
    const sync = async (list: unknown[] = actors) =>
      (await fetch(`${base}/roster`, { method: "POST", headers: auth, body: JSON.stringify({ world: "w", users, actors: list, sessionId: "s-avatars" }) })).json();
    const upload = (actorId: string, body: unknown) =>
      fetch(`${base}/sessions/s-avatars/avatars/${actorId}`, { method: "POST", headers: auth, body: JSON.stringify(body) });
    const read = (file: string) => JSON.parse(fs.readFileSync(file, "utf8")) as { id: string; avatar: string | null; biography: string | null }[];

    // Player characters and assigned actors only; never NPCs or Foundry's placeholder icon.
    expect(await sync()).toMatchObject({ sessionId: "s-avatars", avatars: ["pc1", "pet1"] });
    expect(read(p.actors)[0]).toMatchObject({ biography: pc.biography, img: pc.img, avatar: null });

    const png = Buffer.from("not really a png");
    const res = await upload("pc1", { img: pc.img, type: "image/webp", data: png.toString("base64") });
    expect(await res.json()).toEqual({ ok: true, file: "avatars/pc1.webp", bytes: png.length });
    for (const [file, dir] of [[p.recordingActors, p.recordingAvatars], [p.actors, p.avatars]] as const) {
      expect(read(file)[0]!.avatar).toBe("avatars/pc1.webp");
      expect(fs.readFileSync(path.join(dir, "pc1.webp"))).toEqual(png);
    }

    // Refused: a portrait read before the actor's image changed, an unknown actor, a bad id, a bad type.
    expect((await upload("pc1", { img: "old.webp", type: "image/webp", data: "AAAA" })).status).toBe(409);
    expect((await upload("nobody", { img: "x.png", type: "image/png", data: "AAAA" })).status).toBe(404);
    expect((await upload("..%2F..%2Fevil", { img: "x.png", type: "image/png", data: "AAAA" })).status).toBe(400);
    expect((await upload("pc1", { img: pc.img, type: "text/html", data: "AAAA" })).status).toBe(400);

    // The next sync keeps the saved portrait and asks only for what is missing.
    expect(await sync()).toMatchObject({ avatars: ["pet1"] });
    expect(read(p.recordingActors)[0]!.avatar).toBe("avatars/pc1.webp");

    // A new image on the sheet: asked for again, and the new file replaces the old one.
    const changed = [{ ...pc, img: "worlds/w/elara-2.png" }, ...actors.slice(1)];
    expect(await sync(changed)).toMatchObject({ avatars: ["pc1", "pet1"] });
    expect(read(p.actors)[0]!.avatar).toBeNull();
    expect((await upload("pc1", { img: "worlds/w/elara-2.png", type: "image/png", data: png.toString("base64") })).status).toBe(200);
    expect(fs.readdirSync(p.recordingAvatars)).toEqual(["pc1.png"]);
    expect(fs.readdirSync(p.avatars)).toEqual(["pc1.png"]);
    store.replaceRoster(roster);
  });

});

describe("story API", () => {
  let app: Awaited<ReturnType<typeof import("../src/api/server.js").startApi>>;
  let store: import("../src/db.js").Store;
  let base: string;
  const auth = { authorization: "Bearer secret-token", "content-type": "application/json" };
  const story = "# The Eye and the Diamond\n\n![Banner](banner.png)\n\n*Session 12 + 13*\n\n## High level summary\n\nIt went well.\n\n![Missing](gone.png)\n";

  beforeAll(async () => {
    const { Store } = await import("../src/db.js");
    const { startApi } = await import("../src/api/server.js");
    store = new Store(":memory:");
    app = await startApi(store, () => null);
    const addr = app.server.address();
    base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
    store.createSession({ id: "st-a", guildId: "g", channelId: "c", textChannelId: null, startedAt: "2026-10-31T20:00:00.000Z" });
    store.createSession({ id: "st-b", guildId: "g", channelId: "c", textChannelId: null, startedAt: "2026-10-31T21:00:00.000Z" });
    store.createSession({ id: "st-c", guildId: "g", channelId: "c", textChannelId: null, startedAt: "2026-11-02T20:00:00.000Z" });
    // A story stitched from st-a and st-b, written into st-b's folder (prepare.py --out).
    const { sessionPaths } = await import("../src/paths.js");
    const dir = path.join(sessionPaths("st-b").dir, "story");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "summary.story.md"), story);
    fs.writeFileSync(path.join(dir, "lines.json"), JSON.stringify({ sessions: [{ id: "st-a", number: 1 }, { id: "st-b", number: 2 }] }));
    fs.writeFileSync(path.join(dir, "banner.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    fs.writeFileSync(path.join(dir, "secret.png"), Buffer.from([1, 2, 3])); // next to the story, but not in it
    // st-c's story is still the unfilled template.
    fs.mkdirSync(path.join(sessionPaths("st-c").dir, "story"), { recursive: true });
    fs.writeFileSync(path.join(sessionPaths("st-c").dir, "story", "summary.story.md"), "# T\n\n## High level summary\n\n<One paragraph>\n");
  });
  afterAll(() => app?.close());

  it("serves a stitched story from any session it covers", async () => {
    for (const id of ["st-a", "st-b"]) {
      const res = await fetch(`${base}/sessions/${id}/story`, { headers: auth });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        sessionId: "st-b",
        sessionNumbers: [1, 2],
        startedAt: "2026-10-31T20:00:00.000Z",
        title: "The Eye and the Diamond",
        markdown: story,
        assets: ["banner.png"], // gone.png doesn't exist
      });
    }
    const list = (await (await fetch(`${base}/sessions`, { headers: auth })).json()) as { id: string; hasStory: boolean }[];
    expect(Object.fromEntries(list.map((s) => [s.id, s.hasStory]))).toMatchObject({ "st-a": true, "st-b": true, "st-c": true });
  });

  it("serves only the images the story shows, with the token", async () => {
    const ok = await fetch(`${base}/sessions/st-a/story/assets/banner.png`, { headers: auth });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await ok.arrayBuffer())).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    expect((await fetch(`${base}/sessions/st-a/story/assets/banner.png`)).status).toBe(401);
    for (const name of ["secret.png", "lines.json", "..%2F..%2Fscribbot.db", "gone.png"]) {
      expect((await fetch(`${base}/sessions/st-a/story/assets/${name}`, { headers: auth })).status).toBe(404);
    }
  });

  it("refuses a story that still has template notes", async () => {
    const res = await fetch(`${base}/sessions/st-c/story`, { headers: auth });
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: string }).error).toMatch(/template notes/);
  });

  it("announces a story to Foundry on request", async () => {
    const { bus } = await import("../src/events.js");
    const events: unknown[] = [];
    const off = bus.onEvent((e) => events.push(e));
    const res = await fetch(`${base}/sessions/st-a/story/import`, { method: "POST", headers: auth, body: "{}" });
    off();
    expect(await res.json()).toMatchObject({ ok: true, sessionId: "st-b", title: "The Eye and the Diamond", foundryConnected: false });
    expect(events).toContainEqual({ type: "story.ready", sessionId: "st-b", number: 1, title: "The Eye and the Diamond" });
  });
});
