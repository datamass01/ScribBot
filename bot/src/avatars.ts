/**
 * Character portraits kept with a session (docs/design.md §6.1).
 *
 * The roster sync reports every actor's `img` (a path on the Foundry server). For player
 * characters the bot asks the module for the image itself and saves it as
 * `avatars/<actor id>.<ext>` beside the recording's actors.json, whose `avatar` field names it.
 * The game's folder gets a copy, like its actors.json.
 */
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { writeFileAtomic } from "./fsutil.js";
import { SessionActorSchema, type AvatarUpload, type RosterActor, type SessionActor } from "./types.js";

export const AVATARS_DIR = "avatars";
/** Largest portrait kept (the module checks the same limit before uploading). */
export const AVATAR_MAX_BYTES = 8 * 1024 * 1024;

const EXTENSIONS: Record<AvatarUpload["type"], string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/avif": "avif",
  "image/svg+xml": "svg",
};
/** Foundry document ids are 16 letters and digits; anything else never becomes a file name. */
const ACTOR_ID = /^[A-Za-z0-9_-]{1,64}$/;
const AVATAR_FILE = /^avatars\/[A-Za-z0-9_-]{1,64}\.[a-z0-9]{2,5}$/;
/** Foundry's placeholder portrait: nothing worth keeping. */
const DEFAULT_ICON = /(^|\/)icons\/svg\/mystery-man\.svg(\?.*)?$/;

export const actorsFile = (folder: string) => path.join(folder, "actors.json");

/** A folder's actors.json; empty when it is missing or unreadable. Files from before portraits have no `avatar`. */
export function readSessionActors(folder: string): SessionActor[] {
  try {
    const parsed = z.array(SessionActorSchema).safeParse(JSON.parse(fs.readFileSync(actorsFile(folder), "utf8")));
    return parsed.success ? parsed.data : [];
  } catch {
    return [];
  }
}

/**
 * Does a session keep this actor's portrait? Player characters only: actors of type
 * "character" and whichever actor a Foundry user plays. A world's NPCs can run to hundreds of
 * images per session; their `img` path is still recorded.
 */
export function keepsAvatar(actor: RosterActor, assigned: ReadonlySet<string>) {
  if (!actor.img || actor.img.startsWith("data:") || DEFAULT_ICON.test(actor.img) || !ACTOR_ID.test(actor.id)) return false;
  return actor.type === "character" || assigned.has(actor.id);
}

/** The actors of a roster sync as the session's copy: a portrait already saved in `folder` stays while the actor's `img` is the same. */
export function sessionActors(actors: RosterActor[], folder: string): SessionActor[] {
  const before = new Map(readSessionActors(folder).map((a) => [a.id, a]));
  return actors.map((a) => {
    const old = before.get(a.id);
    const file = old?.avatar && old.img === a.img && AVATAR_FILE.test(old.avatar) ? old.avatar : null;
    return { ...a, avatar: file && fs.existsSync(path.join(folder, file)) ? file : null };
  });
}

/** The actors whose portrait the session wants and doesn't have yet. */
export function wantedAvatars(actors: SessionActor[], assigned: ReadonlySet<string>) {
  return actors.filter((a) => !a.avatar && keepsAvatar(a, assigned)).map((a) => a.id);
}

export type AvatarResult = { ok: true; file: string; bytes: number } | { ok: false; status: 400 | 404 | 409 | 413; error: string };

/**
 * Saves an uploaded portrait in `folder/avatars/` and names it in the folder's actors.json.
 * Refused when the actor isn't in that file, or its portrait has changed since the module read it
 * (the next sync asks again).
 */
export function saveAvatar(folder: string, actorId: string, upload: AvatarUpload): AvatarResult {
  if (!ACTOR_ID.test(actorId)) return { ok: false, status: 400, error: "not an actor id" };
  const bytes = Buffer.from(upload.data, "base64");
  if (!bytes.length) return { ok: false, status: 400, error: "the image is empty or not base64" };
  if (bytes.length > AVATAR_MAX_BYTES) return { ok: false, status: 413, error: `the image is over ${AVATAR_MAX_BYTES / 1024 / 1024} MB` };
  const actors = readSessionActors(folder);
  const actor = actors.find((a) => a.id === actorId);
  if (!actor) return { ok: false, status: 404, error: "no such actor in this session's actors.json" };
  if (actor.img !== upload.img) return { ok: false, status: 409, error: "the actor's portrait has changed since this one was read" };

  const dir = path.join(folder, AVATARS_DIR);
  fs.mkdirSync(dir, { recursive: true });
  const name = `${actorId}.${EXTENSIONS[upload.type]}`;
  writeFileAtomic(path.join(dir, name), bytes);
  // An earlier portrait of another type (a .png replaced by a .webp).
  for (const other of fs.readdirSync(dir)) {
    if (other !== name && other.startsWith(`${actorId}.`) && !other.endsWith(".tmp")) fs.rmSync(path.join(dir, other), { force: true });
  }
  actor.avatar = `${AVATARS_DIR}/${name}`;
  writeFileAtomic(actorsFile(folder), JSON.stringify(actors, null, 2));
  return { ok: true, file: actor.avatar, bytes: bytes.length };
}

/**
 * Copies a recording's actors.json and its portraits to the game's folder, removing portraits the
 * recording no longer has. Nothing to do when they are the same folder (the old flat layout).
 */
export function publishActors(recording: string, game: string) {
  if (path.resolve(recording) === path.resolve(game) || !fs.existsSync(actorsFile(recording))) return;
  fs.mkdirSync(game, { recursive: true });
  const from = path.join(recording, AVATARS_DIR);
  const to = path.join(game, AVATARS_DIR);
  const files = fs.existsSync(from) ? fs.readdirSync(from).filter((f) => !f.endsWith(".tmp")) : [];
  if (files.length) fs.mkdirSync(to, { recursive: true });
  for (const f of files) writeFileAtomic(path.join(to, f), fs.readFileSync(path.join(from, f)));
  if (fs.existsSync(to)) {
    for (const f of fs.readdirSync(to)) if (!files.includes(f)) fs.rmSync(path.join(to, f), { force: true });
  }
  writeFileAtomic(actorsFile(game), fs.readFileSync(actorsFile(recording), "utf8"));
}
