import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { writeFileAtomic } from "./fsutil.js";
import type { LLMProvider } from "./summarize/provider.js";

/**
 * How each player character looks, for the banner's image prompt. A sheet's biography is mostly
 * backstory and can run to 20,000 characters, so the model condenses each one to a short look
 * (one request per character who played the session), and they are all kept in one file in the
 * session's `story/` folder. `verify.py` adds each look to that character in `{{CHARACTERS}}`.
 *
 * A look is asked for again only when the sheet changes, so rewriting a story costs no extra requests.
 */

/** Long enough for build, coloring, dress, gear and a mark or two; a party of six adds under 2,000 characters to the prompt. */
export const LOOK_MAX_CHARS = 300;
export const LOOKS_FILE = "character-looks.json";

const LOOK_SYSTEM = [
  "You prepare notes for an illustrator. Given a tabletop RPG character's sheet, describe how the character looks, for an image generator.",
  "Cover what the sheet gives of: build and height as the eye sees them, skin, hair, eyes, face, clothing, armor, weapons and gear carried, and distinguishing marks.",
  'A paragraph labelled "Appearance" is the best source. Use only what the sheet states or plainly shows; never invent a detail.',
  "Leave out the character's name, backstory, personality, relationships, and every game number.",
  `Write one line of plain descriptive phrases, at most ${LOOK_MAX_CHARS} characters, with no line breaks.`,
  "If the sheet says nothing about how the character looks, answer with an empty string.",
].join("\n");

const LookReply = z.object({ look: z.string().describe(`How the character looks, at most ${LOOK_MAX_CHARS} characters; "" when the sheet doesn't say`) });

const LooksFile = z.object({
  maxChars: z.number().optional(),
  characters: z.record(z.string(), z.object({ look: z.string(), sheet: z.string().optional() })).default({}),
});
export type Looks = z.infer<typeof LooksFile>;

/** A party member's Foundry sheet as prepare.py copies it into lines.json (`actorDetails.party`). */
const SheetSchema = z.object({
  name: z.string(),
  biography: z.string().nullish(),
  race: z.string().nullish(),
  gender: z.string().nullish(),
  age: z.string().nullish(),
  height: z.string().nullish(),
  weight: z.string().nullish(),
  classes: z.array(z.object({ name: z.string() })).nullish(),
});
type Sheet = z.infer<typeof SheetSchema>;
const Lines = z.object({ actorDetails: z.object({ party: z.array(SheetSchema).default([]) }).optional() });

/** One line, no trailing full stop, cut at a word when the model ran over. */
export function tidyLook(text: string, max = LOOK_MAX_CHARS): string {
  let s = text.replace(/\s+/g, " ").trim().replace(/^["'“]+|["'”]+$/g, "");
  if (s.length > max) {
    const cut = s.slice(0, max);
    const at = Math.max(cut.lastIndexOf(", "), cut.lastIndexOf("; "), cut.lastIndexOf(". "));
    s = at > max / 2 ? cut.slice(0, at) : cut.slice(0, Math.max(cut.lastIndexOf(" "), 1));
  }
  return s.replace(/[\s.,;:]+$/, "");
}

function sheetText(a: Sheet): string {
  const facts = [
    ["Race or ancestry", a.race],
    ["Sex/gender", a.gender],
    ["Age", a.age],
    ["Height", a.height],
    ["Weight", a.weight],
    ["Class", (a.classes ?? []).map((c) => c.name).join(", ")],
  ].filter(([, v]) => v);
  return [`Character: ${a.name}`, ...facts.map(([k, v]) => `${k}: ${v}`), "", "Biography from the sheet:", "", (a.biography ?? "").trim()].join("\n");
}

function readLooks(file: string): Looks {
  try {
    return LooksFile.parse(JSON.parse(fs.readFileSync(file, "utf8")));
  } catch {
    return { characters: {} };
  }
}

/**
 * Writes `<dir>/character-looks.json` from the party's biographies in lines.json. Never throws:
 * a character whose look can't be had is left out (and asked for again next time), and the
 * banner's prompt then describes them by race, gender and class alone.
 * Resolves with how many looks the file holds and how many requests were made.
 */
export async function writeLooks(
  provider: LLMProvider,
  linesFile: string,
  dir: string,
  log: (msg: string) => void = console.log,
): Promise<{ looks: number; requests: number }> {
  const file = path.join(dir, LOOKS_FILE);
  let party: Sheet[] = [];
  try {
    party = Lines.parse(JSON.parse(fs.readFileSync(linesFile, "utf8"))).actorDetails?.party ?? [];
  } catch (err) {
    log(`[story] character looks skipped: lines.json couldn't be read (${err instanceof Error ? err.message : String(err)})`);
    return { looks: 0, requests: 0 };
  }
  const withBio = party.filter((a) => a.biography?.trim());
  if (!withBio.length) {
    fs.rmSync(file, { force: true }); // looks from sheets that have since lost their biography
    return { looks: 0, requests: 0 };
  }

  const before = readLooks(file).characters;
  const characters: Looks["characters"] = {};
  let requests = 0;
  for (const a of withBio) {
    const prompt = sheetText(a);
    const sheet = createHash("sha256").update(`${LOOK_MAX_CHARS}\n${prompt}`).digest("hex").slice(0, 16);
    const had = before[a.name];
    if (had?.sheet === sheet) {
      characters[a.name] = had;
      continue;
    }
    try {
      requests++;
      const reply = await provider.generateJson({ system: LOOK_SYSTEM, prompt, schema: LookReply, schemaName: "character_look", effort: "low", maxTokens: 1000 });
      characters[a.name] = { look: tidyLook(reply.look), sheet };
    } catch (err) {
      log(`[story] no look for ${a.name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  try {
    writeFileAtomic(file, `${JSON.stringify({ maxChars: LOOK_MAX_CHARS, characters }, null, 2)}\n`);
  } catch (err) {
    log(`[story] character looks not saved: ${err instanceof Error ? err.message : String(err)}`);
    return { looks: 0, requests };
  }
  const looks = Object.values(characters).filter((c) => c.look).length;
  log(`[story] character looks: ${looks} of ${party.length} in the party described (${requests} request(s))`);
  return { looks, requests };
}
