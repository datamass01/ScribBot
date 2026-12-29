import cors from "@fastify/cors";
import websocket from "@fastify/websocket";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import { timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import { publishActors, saveAvatar, sessionActors, wantedAvatars } from "../avatars.js";
import { config } from "../config.js";
import { writeFileAtomic } from "../fsutil.js";
import { ALL_CAMPAIGNS, UNASSIGNED_FOLDER, type RosterRow, type SessionRow, type Store } from "../db.js";
import { bus } from "../events.js";
import { composeSession } from "../layout.js";
import { linksToWrite } from "../links.js";
import { logsSince } from "../monitor.js";
import { saveVocabulary } from "../campaign.js";
import { foundryActorsFile, sessionPaths } from "../paths.js";
import { findStoryFile, loadStory, storyAsset, storySessionIds } from "../story.js";
import { announceStory, foundryMayHave, reviewBlocker } from "../review.js";
import { AvatarUploadSchema, ChatLogSchema, JournalAckSchema, RosterPayloadSchema } from "../types.js";
import { adminGuard, registerAdminRoutes, type AdminDeps } from "./admin.js";
import { allowedOrigins, originOf } from "./origins.js";
import { buildStatus, type FoundryActivity, type MonitorSources } from "./status.js";

const DASHBOARD_FILE = new URL("../../public/dashboard.html", import.meta.url);
/** Served without the token: the page holds no data and asks for the token itself. */
const PUBLIC_PATHS = new Set(["/health", "/", "/dashboard"]);

function tokenMatches(given: string | undefined) {
  if (!given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(config.api.token);
  return a.length === b.length && timingSafeEqual(a, b);
}

const publicSession = (store: Store) => (s: SessionRow) => ({
  id: s.id,
  number: s.number,
  status: s.status,
  error: s.error,
  startedAt: s.started_at,
  endedAt: s.ended_at,
  summarizedAt: s.summarized_at,
  hasSummary: fs.existsSync(sessionPaths(s.id).summary),
  hasChatlog: fs.existsSync(sessionPaths(s.id).chatlog),
  hasStory: findStoryFile(s.id) !== null,
  // Review before Foundry: false while it waits for approval (the module's import dialog says so).
  summaryApproved: foundryMayHave(store, s, "summary"),
  storyApproved: foundryMayHave(store, s, "story"),
});

/** `admin`: the Console's routes (/admin/*); left out, they don't exist. */
export async function startApi(store: Store, getRecording: () => SessionRow | null, monitor: MonitorSources = {}, admin?: AdminDeps) {
  const foundry: FoundryActivity = { sockets: 0, lastRosterAt: null, lastRosterWorld: null, lastChatlogAt: null };
  if (config.api.token === "change-me") {
    console.warn("[api] API_TOKEN is still 'change-me': set a real secret in .env");
  }

  const app = Fastify({ bodyLimit: 25 * 1024 * 1024, logger: false });
  await app.register(cors, {
    // FOUNDRY_ORIGINS, plus each campaign's own Foundry server (the Campaigns tab), read per request.
    origin: (origin, cb) => cb(null, Boolean(origin) && allowedOrigins(store).has(originOf(origin!) ?? "")),
    methods: ["GET", "POST"],
    allowedHeaders: ["authorization", "content-type"],
  });
  await app.register(websocket);

  // Browsers cannot set headers on WebSocket upgrades, so ?token= is accepted too.
  app.addHook("onRequest", async (req: FastifyRequest, reply: FastifyReply) => {
    if (req.method === "OPTIONS" || PUBLIC_PATHS.has(req.url.split("?")[0]!)) return;
    const header = req.headers.authorization?.replace(/^Bearer\s+/i, "");
    const query = (req.query as { token?: string } | undefined)?.token;
    if (!tokenMatches(header ?? query)) {
      return reply.code(401).send({ error: "invalid or missing API token" });
    }
    const refused = adminGuard(req);
    if (refused) return reply.code(403).send({ ok: false, error: refused });
  });

  const findSession = (ref: string) => {
    if (ref === "latest") return store.latestSession();
    return store.getSession(ref);
  };

  app.get("/health", async () => ({ ok: true, name: "scribbot" }));

  const dashboard = (_req: FastifyRequest, reply: FastifyReply) =>
    reply.type("text/html; charset=utf-8").header("cache-control", "no-store").send(fs.readFileSync(DASHBOARD_FILE, "utf8"));
  app.get("/", dashboard);
  app.get("/dashboard", dashboard);

  app.get("/status", async () => buildStatus(store, monitor, foundry));

  app.get<{ Querystring: { after?: string } }>("/logs", async (req) => logsSince(Number(req.query.after) || 0));

  app.get("/ws", { websocket: true }, (socket) => {
    const send = (data: unknown) => socket.readyState === socket.OPEN && socket.send(JSON.stringify(data));
    const rec = getRecording();
    send({ type: "hello", recording: rec ? publicSession(store)(rec) : null });
    const off = bus.onEvent(send);
    foundry.sockets++;
    socket.on("close", () => {
      off();
      foundry.sockets--;
    });
  });

  app.post("/roster", async (req, reply) => {
    const parsed = RosterPayloadSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.message });
    const rows: RosterRow[] = parsed.data.users.map((u) => ({
      foundry_user_id: u.id,
      user_name: u.name,
      is_gm: Number(u.isGM),
      actor_id: u.character?.id ?? null,
      actor_name: u.character?.name ?? null,
      actor_img: u.character?.img ?? null,
      discord_id: u.discordId,
    }));
    store.replaceRoster(rows);
    // Each Foundry world is a campaign; without one chosen in the Campaigns tab, the one synced most
    // recently gets new recordings.
    const campaign = parsed.data.world ? store.touchWorld(parsed.data.world, parsed.data.worldTitle ?? null) : store.defaultCampaign({ create: false });
    store.setMeta("roster_world", parsed.data.world ?? null);
    writeFileAtomic(foundryActorsFile(), JSON.stringify(parsed.data.actors, null, 2));
    if (campaign && parsed.data.world) saveVocabulary(campaign.folder, parsed.data);
    // The session's own copy: the session named in the sync (start/stop), else the one recording.
    const session = (parsed.data.sessionId ? findSession(parsed.data.sessionId) : null) ?? getRecording();
    // Portraits the session wants and doesn't have: the module uploads them next (0.10.0+).
    let avatars: string[] = [];
    if (session) {
      const p = sessionPaths(session.id);
      fs.mkdirSync(p.recording, { recursive: true });
      const actors = sessionActors(parsed.data.actors, p.recording);
      writeFileAtomic(p.recordingActors, JSON.stringify(actors, null, 2));
      publishActors(p.recording, p.dir);
      avatars = wantedAvatars(actors, new Set(rows.map((r) => r.actor_id).filter((id): id is string => Boolean(id))));
    }
    foundry.lastRosterAt = new Date().toISOString();
    foundry.lastRosterWorld = parsed.data.world;
    // Fill in Foundry's "Discord ID" flags from /scrib map, including mappings made while Foundry
    // was offline; this repeats on every sync until the flags match (05 C11).
    const links = linksToWrite(store.getCampaignMappings(campaign && campaign.folder !== UNASSIGNED_FOLDER ? campaign.id : ALL_CAMPAIGNS), rows);
    if (links.length) {
      console.log(`[api] asking Foundry to link ${links.length} user(s) to their Discord IDs (from /scrib map)`);
      bus.emitEvent({ type: "roster.link", links });
    }
    return { ok: true, users: rows.length, actors: parsed.data.actors.length, links: links.length, sessionId: session?.id ?? null, avatars };
  });

  // A player character's portrait, read by the bridge client from Foundry and kept with the
  // session (avatars.ts). Sent for the actors the roster reply lists in `avatars`.
  app.post<{ Params: { id: string; actorId: string } }>("/sessions/:id/avatars/:actorId", async (req, reply) => {
    const s = findSession(req.params.id);
    if (!s) return reply.code(404).send({ error: "no such session" });
    const parsed = AvatarUploadSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.message });
    const p = sessionPaths(s.id);
    try {
      const saved = saveAvatar(p.recording, req.params.actorId, parsed.data);
      if (!saved.ok) return reply.code(saved.status).send({ error: saved.error });
      publishActors(p.recording, p.dir);
      return { ok: true, file: saved.file, bytes: saved.bytes };
    } catch (err) {
      console.warn(`[api] couldn't save a portrait for session ${s.number}: ${err}`);
      return reply.code(500).send({ error: "could not save the portrait" });
    }
  });

  if (admin) registerAdminRoutes(app, store, admin, () => foundry.sockets);

  app.get("/sessions", async () => store.listSessions(50).map(publicSession(store)));

  app.get<{ Params: { id: string } }>("/sessions/:id", async (req, reply) => {
    const s = findSession(req.params.id);
    return s ? publicSession(store)(s) : reply.code(404).send({ error: "no such session" });
  });

  app.post<{ Params: { id: string } }>("/sessions/:id/chatlog", async (req, reply) => {
    const s = findSession(req.params.id);
    if (!s) return reply.code(404).send({ error: "no such session" });
    const parsed = ChatLogSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.message });
    // Saved with the recording whose time window it covers; the game's chatlog.json is rebuilt
    // from all its recordings (a merged continuation keeps its own).
    const p = sessionPaths(s.id);
    fs.mkdirSync(p.recording, { recursive: true });
    writeFileAtomic(p.recordingChatlog, JSON.stringify(parsed.data, null, 2));
    if (p.recordingChatlog !== p.chatlog) {
      try {
        composeSession(store, s.id);
      } catch (err) {
        console.warn(`[api] chat log of session ${s.number} saved, but the session's files couldn't be rebuilt: ${err}`);
      }
    }
    foundry.lastChatlogAt = new Date().toISOString();
    bus.emitEvent({ type: "chatlog.received", sessionId: s.id });
    return { ok: true, messages: parsed.data.messages.length, combats: parsed.data.combats.length };
  });

  // The bridge client confirms a journal entry exists (module 0.7.0+), so the Console can say
  // "in Foundry" rather than only "sent". Older modules never call this; nothing depends on it.
  app.post<{ Params: { id: string } }>("/sessions/:id/journal", async (req, reply) => {
    const s = findSession(req.params.id);
    if (!s) return reply.code(404).send({ error: "no such session" });
    const parsed = JournalAckSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.message });
    const { kind, name } = parsed.data;
    const ids = kind === "story" ? storySessionIds(store, s) : [s.id];
    for (const id of ids) store.markJournal(id, kind, name);
    console.log(`[api] Foundry confirmed the ${kind} of session ${s.number} as journal entry "${name}"`);
    return { ok: true, sessions: ids.length };
  });

  const serveJson = (key: "summary" | "transcriptJson") =>
    async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      const s = findSession(req.params.id);
      if (!s) return reply.code(404).send({ error: "no such session" });
      const file = sessionPaths(s.id)[key];
      if (!fs.existsSync(file)) return reply.code(404).send({ error: `${key} not available yet`, status: s.status });
      // Foundry gets a summary only once it's approved (with review on); the Console reads it through /admin.
      const held = key === "summary" ? reviewBlocker(store, s, "summary") : null;
      if (held) return reply.code(409).send({ error: held, review: true });
      return reply.type("application/json").send(fs.readFileSync(file, "utf8"));
    };
  app.get("/sessions/:id/summary", serveJson("summary"));
  app.get("/sessions/:id/transcript", serveJson("transcriptJson"));

  // Story write-ups from the summarize-session skill (bot/src/story.ts).
  app.get<{ Params: { id: string } }>("/sessions/:id/story", async (req, reply) => {
    const s = findSession(req.params.id);
    if (!s) return reply.code(404).send({ error: "no such session" });
    try {
      const story = loadStory(store, s);
      const held = reviewBlocker(store, s, "story");
      if (held) return reply.code(409).send({ error: held, review: true });
      return story;
    } catch (err) {
      return reply.code(404).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });
  app.get<{ Params: { id: string; name: string } }>("/sessions/:id/story/assets/:name", async (req, reply) => {
    const s = findSession(req.params.id);
    const asset = s ? storyAsset(s.id, req.params.name) : null;
    if (!asset) return reply.code(404).send({ error: "no such image" });
    return reply.type(asset.type).header("cache-control", "no-store").send(fs.readFileSync(asset.file));
  });
  app.post<{ Params: { id: string } }>("/sessions/:id/story/import", async (req, reply) => {
    const s = findSession(req.params.id);
    if (!s) return reply.code(404).send({ error: "no such session" });
    try {
      const story = announceStory(store, s);
      return { ok: true, sessionId: story.sessionId, title: story.title, foundryConnected: foundry.sockets > 0 };
    } catch (err) {
      if (reviewBlocker(store, s, "story")) return reply.code(409).send({ error: err instanceof Error ? err.message : String(err), review: true });
      return reply.code(404).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  await app.listen({ host: config.api.host, port: config.api.port });
  console.log(`[api] listening on http://${config.api.host}:${config.api.port}`);
  return app;
}
