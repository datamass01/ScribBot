/**
 * Refreshes the biographies and portraits in a past session's actors.json from Foundry as it is
 * now. Everything else in the session's copy (class, level, race, max HP…) stays as it was when
 * the session was played, and nothing but actors.json and avatars/ is written: not the
 * transcript, the summary or the story.
 *
 *   npx tsx scripts/refresh-actors.ts <session id> [--dry-run] [--headed]
 *
 * Logs in to the session's campaign's Foundry server as the bridge user (as `npm run foundry`
 * does) and reads the sheets directly, so it works whatever module version the world runs. It
 * posts nothing in Foundry. Don't run it while the bot itself is joined: Foundry allows one
 * login per user.
 */
import fs from "node:fs";
import { actorsFile, publishActors, readSessionActors, saveAvatar, wantedAvatars } from "../src/avatars.js";
import { config } from "../src/config.js";
import { Store } from "../src/db.js";
import { JoinError } from "../src/foundry/client.js";
import { foundryTarget } from "../src/foundry/index.js";
import { openWorld } from "../src/foundry/playwright.js";
import { writeFileAtomic } from "../src/fsutil.js";
import { sessionPaths } from "../src/paths.js";
import { AvatarUploadSchema } from "../src/types.js";

interface SheetTools {
  biographyOf(actor: unknown): string | null;
  portraitOf(actor: unknown): string | null;
  imageType(contentType: string, img: string): string | null;
}
const sheetModule: string = "../../foundry-module/scripts/actors.js";
const { biographyOf, portraitOf, imageType } = (await import(sheetModule)) as SheetTools;

const argv = process.argv.slice(2);
const flags = new Set(argv.filter((a) => a.startsWith("--")));
const id = argv.find((a) => !a.startsWith("--"));
const log = (m: string) => console.log(`[refresh-actors] ${m}`);
const fail = (m: string): never => {
  console.error(`[refresh-actors] ${m}`);
  process.exit(1);
};
if (!id) fail("usage: npx tsx scripts/refresh-actors.ts <session id> [--dry-run] [--headed]");

const store = new Store();
const session = store.getSession(id!) ?? fail(`no session ${id}`);
const campaign = session.campaign_id == null ? null : store.getCampaign(session.campaign_id);
const p = sessionPaths(session.id);
const actors = readSessionActors(p.recording);
if (!actors.length) fail(`session ${session.number} has no actors.json in ${p.recording}`);

const target = foundryTarget(store);
if (!target.url) fail("the campaign being played has no Foundry address (the Console's Campaigns tab)");
if (campaign?.world_id && target.world && campaign.world_id !== target.world) {
  fail(`session ${session.number} belongs to world ${campaign.world_id}, but the campaign being played is ${target.world}`);
}

log(`session ${session.number} (${session.id}): ${actors.length} actors; joining ${target.url} as ${target.user}`);
let world: Awaited<ReturnType<typeof openWorld>>;
try {
  world = await openWorld({ url: target.url!, user: target.user, password: target.password ?? config.foundry.password, browser: config.foundry.browser, headed: flags.has("--headed") });
} catch (err) {
  const kind = err instanceof JoinError ? ` (${err.kind})` : "";
  throw fail(`could not join${kind}: ${err instanceof Error ? err.message : err}`);
}

interface Sheet {
  id: string;
  name: string;
  img: string | null;
  system: { details: unknown; biography: unknown };
}
try {
  const read = await world.evaluate<{ world: string; assigned: string[]; actors: Sheet[] }>(`(() => {
    const g = globalThis.game;
    return {
      world: g.world.id,
      assigned: g.users.contents.map((u) => u.character && u.character.id).filter(Boolean),
      actors: g.actors.contents.map((a) => {
        const o = a.toObject();
        return { id: a.id, name: a.name, img: a.img || null, system: { details: (o.system && o.system.details) || null, biography: (o.system && o.system.biography) || null } };
      }),
    };
  })()`);
  if (campaign?.world_id && read.world !== campaign.world_id) fail(`Foundry is running world ${read.world}, not ${campaign.world_id}`);

  const sheets = new Map(read.actors.map((a) => [a.id, a]));
  let bios = 0;
  let portraits = 0;
  let gone = 0;
  for (const a of actors) {
    const sheet = sheets.get(a.id);
    if (!sheet) {
      gone++;
      continue;
    }
    const biography = biographyOf(sheet);
    const img = portraitOf(sheet);
    if (biography !== a.biography) bios++;
    if (img !== a.img) {
      portraits++;
      a.avatar = null; // a saved picture of the old portrait
    }
    a.biography = biography;
    a.img = img;
  }
  const wanted = wantedAvatars(actors, new Set(read.assigned));
  log(`${bios} biography(ies) and ${portraits} portrait path(s) changed; ${actors.filter((a) => a.biography).length} actors now have a biography; ` +
    `${wanted.length} portrait(s) to fetch${gone ? `; ${gone} actor(s) no longer in Foundry left as they were` : ""}`);
  if (flags.has("--dry-run")) {
    for (const a of actors.filter((x) => wanted.includes(x.id))) log(`  would fetch ${a.name}: ${a.img} (biography: ${a.biography?.length ?? 0} characters)`);
    log("dry run: nothing written");
  } else {
    writeFileAtomic(actorsFile(p.recording), JSON.stringify(actors, null, 2));
    let saved = 0;
    for (const actorId of wanted) {
      const a = actors.find((x) => x.id === actorId)!;
      try {
        const got = await world.evaluate<{ type: string; data: string } | { error: string }>(`(async () => {
          const img = ${JSON.stringify(a.img)};
          const url = /^[a-z][a-z0-9+.-]*:|^\\/\\//i.test(img) ? img : foundry.utils.getRoute(img);
          const res = await fetch(url);
          if (!res.ok) return { error: "HTTP " + res.status };
          const blob = await res.blob();
          if (blob.size > 8 * 1024 * 1024) return { error: "over 8 MB" };
          const dataUrl = await new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result));
            reader.onerror = () => reject(reader.error || new Error("could not read the image"));
            reader.readAsDataURL(blob);
          });
          return { type: blob.type, data: dataUrl.slice(dataUrl.indexOf(",") + 1) };
        })()`);
        if ("error" in got) throw new Error(got.error);
        const upload = AvatarUploadSchema.safeParse({ img: a.img, type: imageType(got.type, a.img!), data: got.data });
        if (!upload.success) throw new Error(`not an image ScribBot keeps (${got.type || "unknown type"})`);
        const r = saveAvatar(p.recording, actorId, upload.data);
        if (!r.ok) throw new Error(r.error);
        saved++;
        log(`  ${a.name}: ${r.file} (${Math.round(r.bytes / 1024)} KB)`);
      } catch (err) {
        log(`  ${a.name}: portrait not saved (${a.img}): ${err instanceof Error ? err.message : err}`);
      }
    }
    publishActors(p.recording, p.dir);
    log(`saved ${saved} of ${wanted.length} portrait(s); ${fs.existsSync(p.actors) ? p.actors : p.recordingActors} updated`);
  }
} finally {
  await world.close().catch(() => {});
  log("logged out");
}
