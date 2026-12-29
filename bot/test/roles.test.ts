import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "scrib-roles-"));
process.env.DATA_DIR = dataDir;

type Store = import("../src/db.js").Store;
const { sessionPaths } = await import("../src/paths.js");
const { storyPath } = await import("../src/story.js");
const { roleArgs, sessionRoles } = await import("../src/roles.js");

const person = (discordId: string, displayName: string, character: string | null, isGm: boolean) => ({ discordId, displayName, character, actorId: null, isGm });

describe("who runs a game recorded with more than one GM", () => {
  let store: Store;
  let seq = 0;
  const newSession = (participants: ReturnType<typeof person>[]) => {
    const id = `2026-12-02-r${++seq}`;
    const startedAt = new Date(Date.UTC(2026, 11, 2, seq)).toISOString();
    store.createSession({ id, guildId: "g1", channelId: "v1", textChannelId: "t1", startedAt });
    store.setSessionStatus(id, "complete");
    const p = sessionPaths(id);
    fs.mkdirSync(p.recording, { recursive: true });
    fs.writeFileSync(p.timeline, JSON.stringify({ sessionId: id, guildId: "g1", channelId: "v1", startedAt, endedAt: startedAt, sampleRate: 48000, channels: 1, participants, segments: [] }));
    return store.getSession(id)!;
  };

  beforeAll(async () => {
    const { Store } = await import("../src/db.js");
    store = new Store(":memory:");
    store.upsertMapping({ campaignId: 0, guildId: "g1", discordId: "222222", characterName: "Alessandra Deiana" });
    store.upsertMapping({ campaignId: 0, guildId: "g1", discordId: "333333", characterName: "Sparrow" });
  });

  it("asks nothing when one GM was recorded", () => {
    const r = sessionRoles(store, newSession([person("111111", "Brett", null, true), person("333333", "James", "Sparrow", false)]));
    expect(r.ask).toBe(false);
    expect(r.gms.map((g) => g.displayName)).toEqual(["Brett"]);
  });

  it("suggests the campaign's character for a GM who has one, and GM for one who has none", () => {
    const s = newSession([person("111111", "Brett", null, true), person("222222", "Tony", "Alessandra Deiana", true), person("333333", "James", "Sparrow", false)]);
    const r = sessionRoles(store, s);
    expect(r.ask).toBe(true);
    expect(r.gms).toEqual([
      { discordId: "111111", displayName: "Brett", suggest: "GM", reason: "no character is mapped to them", chosen: null },
      { discordId: "222222", displayName: "Tony", suggest: "Alessandra Deiana", reason: "mapped to this character in the campaign", chosen: null },
    ]);
    expect(r.characters).toEqual(["Alessandra Deiana", "Sparrow"]);
    expect(roleArgs(r, { "111111": "GM", "222222": "Alessandra Deiana" })).toEqual(["--role", "111111=GM", "--role", "222222=Alessandra Deiana"]);
    expect(() => roleArgs(r, { "333333": "GM" })).toThrow(/isn't recorded as a GM/);
    expect(() => roleArgs(r, { "222222": "Nobody" })).toThrow(/isn't a character/);
  });

  it("leaves ScribBot out, and shows what was confirmed for this game the last time", () => {
    const s = newSession([person("111111", "Brett", null, true), person("222222", "Tony", null, true), person("999999", "ScribBot", null, true)]);
    fs.mkdirSync(path.dirname(storyPath(s.id)), { recursive: true });
    fs.writeFileSync(path.join(path.dirname(storyPath(s.id)), "roles.json"), JSON.stringify({ "222222": { is: "player", character: "Sparrow" }, "111111": { is: "GM" } }));
    const r = sessionRoles(store, s);
    expect(r.gms.map((g) => [g.displayName, g.chosen])).toEqual([["Brett", "GM"], ["Tony", "Sparrow"]]);
    expect(r.ask).toBe(true); // asked for every session, with the earlier answers shown
  });
});
