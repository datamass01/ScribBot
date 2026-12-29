import fs from "node:fs";
import path from "node:path";
import type { SessionRow, Store } from "./db.js";
import { sessionTimeline } from "./layout.js";
import { storyPath } from "./story.js";

/**
 * Who runs the game when its recordings mark more than one person as GM.
 *
 * Someone is recorded as GM when `/scrib gm` says so or their Foundry user has GM rights, so an
 * assistant GM who plays a character is a second GM: the story would read every line they speak
 * as narration and leave their character without a player. Before a summary is written, the
 * Console asks what each of them is in this game and suggests the character the campaign maps
 * them to. The answers go to `prepare.py --role`, which keeps them beside the story
 * (`story/roles.json`) for the next time it is written.
 */
export const GM_ROLE = "GM";
/** ScribBot is never one of the table's GMs, whatever a recording says. */
const BOTS = new Set(["scribbot"]);

export interface RoleChoice {
  discordId: string;
  displayName: string;
  /** `GM`, or the character suggested for them. */
  suggest: string;
  reason: string;
  /** What was confirmed for this game the last time its summary was written, if anything. */
  chosen: string | null;
}

export interface SessionRoles {
  /** More than one GM was recorded: ask before writing the summary. */
  ask: boolean;
  gms: RoleChoice[];
  /** The characters a GM can be said to play. */
  characters: string[];
}

function savedRoles(sessionId: string): Record<string, string> {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(path.dirname(storyPath(sessionId)), "roles.json"), "utf8")) as Record<
      string,
      { is?: string; character?: string | null }
    >;
    const out: Record<string, string> = {};
    for (const [id, r] of Object.entries(raw)) {
      if (r?.is === GM_ROLE) out[id] = GM_ROLE;
      else if (r?.is === "player" && r.character) out[id] = r.character;
    }
    return out;
  } catch {
    return {};
  }
}

/** The GMs a game's recordings name, with a suggested role for each. Never call it for a session that is recording. */
export function sessionRoles(store: Store, session: SessionRow): SessionRoles {
  let participants;
  try {
    participants = sessionTimeline(store, session.id).participants;
  } catch {
    return { ask: false, gms: [], characters: [] };
  }
  const mappings = store.getMappings(session.guild_id, session.campaign_id ?? 0);
  const roster = store.getRoster();
  const saved = savedRoles(session.id);
  const gms = participants
    .filter((p) => p.isGm && !BOTS.has(p.discordId) && !BOTS.has(p.displayName.trim().toLowerCase()))
    .map((p): RoleChoice => {
      const mapped = mappings.find((m) => m.discord_id === p.discordId)?.character_name;
      const owned = roster.find((r) => r.discord_id === p.discordId)?.actor_name;
      const [suggest, reason] = mapped
        ? [mapped, "mapped to this character in the campaign"]
        : p.character
          ? [p.character, "the recording has this character for them"]
          : owned
            ? [owned, "their Foundry user owns this character"]
            : [GM_ROLE, "no character is mapped to them"];
      return { discordId: p.discordId, displayName: p.displayName, suggest, reason, chosen: saved[p.discordId] ?? null };
    });
  const names = [
    ...gms.map((g) => g.suggest).filter((s) => s !== GM_ROLE),
    ...participants.map((p) => p.character),
    ...mappings.map((m) => m.character_name),
    ...roster.map((r) => r.actor_name),
  ].filter((c): c is string => Boolean(c));
  const characters = [...new Set(names)].sort((a, b) => a.localeCompare(b));
  // A role confirmed earlier that is no longer on offer (the character was renamed) isn't preselected.
  for (const g of gms) if (g.chosen && g.chosen !== GM_ROLE && !characters.includes(g.chosen)) g.chosen = null;
  return { ask: gms.length > 1, gms, characters };
}

/** The roles the Console sent, as `prepare.py --role` values. Throws on a person or a role it wasn't offered. */
export function roleArgs(info: SessionRoles, roles: Record<string, string>): string[] {
  const args: string[] = [];
  for (const [discordId, who] of Object.entries(roles)) {
    if (!info.gms.some((g) => g.discordId === discordId)) throw new Error("That person isn't recorded as a GM of this session.");
    if (who !== GM_ROLE && !info.characters.includes(who)) throw new Error(`"${who}" isn't a character of this campaign.`);
    args.push("--role", `${discordId}=${who}`);
  }
  return args;
}
