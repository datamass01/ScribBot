import fs from "node:fs";
import path from "node:path";
import { config } from "./config.js";
import { writeFileAtomic } from "./fsutil.js";
import type { RosterPayload } from "./types.js";
import { foundryActorsFile } from "./paths.js";

/** Committed templates; the real files are git-ignored so a campaign is never pushed by accident. */
const CAMPAIGN_FILES = ["context.md", "glossary.md"] as const;

/**
 * Create campaign/context.md and glossary.md from their `.example.md` templates when missing,
 * so there is a local file to edit. Never overwrites. Returns the files it created.
 */
export function ensureCampaignFiles(dir = config.campaignDir): string[] {
  const created: string[] = [];
  for (const name of CAMPAIGN_FILES) {
    const file = path.join(dir, name);
    const template = path.join(dir, name.replace(/\.md$/, ".example.md"));
    if (fs.existsSync(file) || !fs.existsSync(template)) continue;
    try {
      fs.copyFileSync(template, file, fs.constants.COPYFILE_EXCL);
      created.push(file);
    } catch {
      // created meanwhile, or the folder is read-only: the bot works without it
    }
  }
  return created;
}

/** Read a campaign file, dropping <!-- comments --> (template instructions). */
const readIfExists = (file: string) =>
  fs.existsSync(file) ? fs.readFileSync(file, "utf8").replace(/<!--[\s\S]*?-->/g, "").trim() : "";

export type CampaignNote = "context.md" | "glossary.md";

/**
 * Where a campaign's note lives: CAMPAIGN_DIR/<campaign folder>/<name> (the Campaigns tab writes
 * it), falling back to the shared CAMPAIGN_DIR/<name> when the campaign has none of its own.
 * The same rule is in the worker (notes_file), the Console and the story skill's prepare.py.
 */
export function campaignNoteFile(name: CampaignNote, folder?: string | null, dir = config.campaignDir) {
  if (folder && isSafeFolder(folder)) {
    const own = path.join(dir, folder, name);
    if (fs.existsSync(own)) return own;
  }
  return path.join(dir, name);
}

const isSafeFolder = (folder: string) => /^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(folder);

/** The campaign folder of a session or recording folder (DATA_DIR/campaigns/<folder>/sessions/…), or null (old flat layout). */
export function campaignFolderOfPath(dir: string) {
  return /(?:^|[\\/])campaigns[\\/]([^\\/]+)[\\/]sessions(?:[\\/]|$)/.exec(dir)?.[1] ?? null;
}

const termKey = (name: string) => name.normalize("NFC").trim().replace(/\s+/g, " ").toLowerCase();

function uniqueNames(names: string[]) {
  const seen = new Set<string>();
  return names.filter(name => {
    const key = termKey(name);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function vocabularyFile(folder: string) {
  if (!isSafeFolder(folder)) throw new Error("Invalid campaign folder");
  return path.join(config.dataDir, "campaigns", folder, "foundry-vocabulary.json");
}

// Live transcription requests keywords for each speech clip. Keep only the short list in memory.
const keywordCache = new Map<string, string[]>();

export function clearVocabulary(folder: string) {
  keywordCache.delete(folder);
  fs.rmSync(vocabularyFile(folder), { force: true });
}

/** Keep the full categorized list for browsing. Mix categories so a large bestiary
 * doesn't crowd every place, spell and item out of the shorter speech prompt. */
export function saveVocabulary(folder: string, roster: RosterPayload) {
  const extra = roster.vocabulary;
  const groups = {
    actors: uniqueNames(roster.actors.map(a => a.name.replace(/\s+/g, " ").trim())),
    scenes: uniqueNames(extra?.scenes ?? []), spells: uniqueNames(extra?.spells ?? []),
    items: uniqueNames(extra?.items ?? []), journals: uniqueNames(extra?.journals ?? []),
  };
  const lists = Object.values(groups);
  const mixed: string[] = [];
  for (let i = 0; i < 300; i++) {
    for (const list of lists) {
      const name = list[i];
      if (name && name.length <= 100) mixed.push(name);
    }
  }
  const names = uniqueNames(mixed).slice(0, 300);
  const file = vocabularyFile(folder);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeFileAtomic(file, JSON.stringify({ world: roster.world, syncedAt: new Date().toISOString(), extended: !!extra, groups, names }));
  keywordCache.set(folder, names);
}

function syncedNames(folder: string): string[] {
  const cached = keywordCache.get(folder);
  if (cached) return cached;
  try {
    const { names } = JSON.parse(fs.readFileSync(vocabularyFile(folder), "utf8"));
    const terms = Array.isArray(names) ? names.filter(n => typeof n === "string") : [];
    keywordCache.set(folder, terms);
    return terms;
  } catch {
    return [];
  }
}

/**
 * Campaign knowledge from context.md (world description, lore, the story so far) and glossary.md
 * (names, one per line or "- Name: note") for a campaign (its folder; none: the shared notes),
 * plus the campaign’s synced vocabulary. Only legacy flat sessions use the global actor list.
 */
export function loadCampaign(folder?: string | null) {
  const context = readIfExists(campaignNoteFile("context.md", folder));
  const glossaryFile = readIfExists(campaignNoteFile("glossary.md", folder));
  const manual = new Set(glossaryNames(glossaryFile).map(termKey));
  const names = (folder ? syncedNames(folder) : loadActorNames()).filter(n => !manual.has(termKey(n)));
  const glossary = names.length
    ? `${glossaryFile}\n\nFoundry spelling reference only (not evidence of events): ${JSON.stringify(names)}`
    : glossaryFile;
  return { context, glossary, glossaryFile, names };
}

function loadActorNames(): string[] {
  const file = foundryActorsFile();
  if (!fs.existsSync(file)) return [];
  try {
    const actors = JSON.parse(fs.readFileSync(file, "utf8")) as { name: string }[];
    return [...new Set(actors.map((a) => a.name))].slice(0, 300);
  } catch {
    return []; // a corrupt cache is rewritten on the next roster sync
  }
}

/** The names in a glossary: each list item or line, up to any ":" note. */
export function glossaryNames(glossary: string) {
  return glossary.replace(/<!--[\s\S]*?-->/g, "")
    .split(/\r?\n/)
    .filter((l) => !l.trim().startsWith("#"))
    .map((l) => l.replace(/^\s*[-*]\s*/, "").split(":")[0]!.trim())
    .filter((n) => n && n.length <= 40);
}

/** Proper nouns for Whistle's keyword biasing, so it spells fantasy names right. */
export function sttKeywords(extraNames: string[], folder?: string | null) {
  const { glossaryFile, names } = loadCampaign(folder);
  // Party and glossary first: if the list is long, those matter most.
  return uniqueNames([...extraNames, ...glossaryNames(glossaryFile), ...names.filter(n => n.length <= 40)]).slice(0, 150);
}
