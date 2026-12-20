import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { worldVocabulary } from "../../foundry-module/scripts/vocabulary.js";
import { duplicates } from "../../console/scribconsole/static/vocabulary.js";

const data = fs.mkdtempSync(path.join(os.tmpdir(), "scrib-vocabulary-"));
process.env.DATA_DIR = data;
process.env.CAMPAIGN_DIR = path.join(data, "notes");

describe("Foundry vocabulary", () => {
  const vocabulary = worldVocabulary({
    scenes: { contents: [{ name: "Sunken Keep" }, { name: "Secret", visible: false }] },
    actors: { contents: [{ items: [{ type: "spell", name: "Ice Storm" }, { name: "Sword" }] }] },
    items: { contents: [{ name: "Sword" }, { name: "Skipped", pack: "pack" }] },
    journal: { contents: [{ name: "The Gate", pages: [{ text: "Hidden history" }] }] },
  });
  it("collects visible names only, including owned items", () => {
    expect(vocabulary).toEqual({ scenes: ["Sunken Keep"], items: ["Sword"], spells: ["Ice Storm"], journals: ["The Gate"] });
  });
  it("spots duplicates without counting comments or annotations", () => {
    expect(duplicates("# Header\n- Sword: a relic\nKael\n* KAEL\n<!-- Sword -->", new Set(["sword"]))).toEqual(["Sword", "KAEL"]);
  });
  it("isolates worlds, prioritizes manual terms, and drops deleted names on resync", async () => {
    const { RosterPayloadSchema } = await import("../src/types.js");
    const { saveVocabulary, clearVocabulary, loadCampaign, sttKeywords } = await import("../src/campaign.js");
    const roster = RosterPayloadSchema.parse({ users: [], actors: [{ id: "1", name: "Kael" }], world: "keep", vocabulary });
    fs.mkdirSync(path.join(data, "notes", "keep"), { recursive: true });
    fs.writeFileSync(path.join(data, "notes", "keep", "glossary.md"), "- SWORD: a relic\nLyra");
    saveVocabulary("keep", roster);
    expect(sttKeywords(["Kael"], "keep")).toEqual(["Kael", "SWORD", "Lyra", "Sunken Keep", "Ice Storm", "The Gate"]);
    expect(loadCampaign("keep").glossary).toContain("The Gate");
    expect(loadCampaign("winter").glossary).not.toContain("The Gate");
    saveVocabulary("keep", { ...roster, vocabulary: { ...vocabulary, journals: [] } });
    expect(loadCampaign("keep").glossary).not.toContain("The Gate");
    clearVocabulary("keep");
    expect(sttKeywords([], "keep")).toEqual(["SWORD", "Lyra"]);
  });
});
