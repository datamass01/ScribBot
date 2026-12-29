import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import type { JsonRequest, LLMProvider } from "../src/summarize/provider.js";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "scrib-looks-"));
process.env.LLM_PROVIDER = "anthropic";
process.env.ANTHROPIC_API_KEY = "";

const { writeLooks, tidyLook, LOOKS_FILE, LOOK_MAX_CHARS } = await import("../src/character-looks.js");
const { pythonCommand, SKILL_DIR } = await import("../src/story-write.js");

/** Answers each request with `look(prompt)`; an Error is thrown. */
class LookProvider implements LLMProvider {
  readonly name = "fake";
  readonly model = "fake-1";
  requests: JsonRequest<z.ZodType>[] = [];
  constructor(private readonly look: (prompt: string) => string | Error) {}
  async generateJson<S extends z.ZodType>(req: JsonRequest<S>): Promise<z.infer<S>> {
    this.requests.push(req);
    const look = this.look(req.prompt);
    if (look instanceof Error) throw look;
    return { look } as z.infer<S>;
  }
}

const sheet = (name: string, biography: string | null, more: object = {}) => ({ id: name, name, type: "character", race: "Half-Elf", gender: "female", classes: [{ name: "Rogue", level: 5 }], biography, ...more });

function folder(party: object[]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "scrib-looks-story-"));
  const lines = path.join(dir, "lines.json");
  const write = (p: object[]) => fs.writeFileSync(lines, JSON.stringify({ characters: [], actorDetails: { source: "test", party: p, npcs: [] } }));
  write(party);
  const read = () => JSON.parse(fs.readFileSync(path.join(dir, LOOKS_FILE), "utf8")) as { maxChars: number; characters: Record<string, { look: string; sheet: string }> };
  return { dir, lines, write, read };
}

describe("character looks for the banner's image prompt", () => {
  it("asks once per character with a biography and keeps every look in one file", async () => {
    const f = folder([
      sheet("Sparrow", "Appearance: Lean, cropped black hair, a scar on her cheek.\n\nBackstory: Raised by thieves in Absalom."),
      sheet("Thorin", "A broad dwarf with a braided red beard.", { race: "Dwarf", gender: "male", classes: [{ name: "Fighter", level: 5 }] }),
      sheet("Elara", null),
    ]);
    const provider = new LookProvider((p) => (p.includes("Character: Sparrow") ? " Lean, cropped black hair,\na scar on her cheek. " : "Broad, braided red beard"));
    const r = await writeLooks(provider, f.lines, f.dir, () => {});

    expect(r).toEqual({ looks: 2, requests: 2 });
    expect(provider.requests).toHaveLength(2);
    expect(provider.requests[0]!.system).toContain(`at most ${LOOK_MAX_CHARS} characters`);
    expect(provider.requests[0]!.prompt).toContain("Race or ancestry: Half-Elf");
    expect(provider.requests[0]!.prompt).toContain("Backstory: Raised by thieves");
    expect(provider.requests[0]!.effort).toBe("low");
    const file = f.read();
    expect(file.maxChars).toBe(LOOK_MAX_CHARS);
    expect(Object.keys(file.characters)).toEqual(["Sparrow", "Thorin"]);
    expect(file.characters.Sparrow!.look).toBe("Lean, cropped black hair, a scar on her cheek");
  });

  it("asks again only for a sheet that changed, and drops a character who has left", async () => {
    const f = folder([sheet("Sparrow", "Lean."), sheet("Thorin", "Broad.")]);
    await writeLooks(new LookProvider(() => "first"), f.lines, f.dir, () => {});

    f.write([sheet("Sparrow", "Lean."), sheet("Elara", "Tall, silver hair.")]);
    const provider = new LookProvider(() => "second");
    expect(await writeLooks(provider, f.lines, f.dir, () => {})).toEqual({ looks: 2, requests: 1 });
    expect(provider.requests[0]!.prompt).toContain("Character: Elara");
    const { characters } = f.read();
    expect(characters.Sparrow!.look).toBe("first");
    expect(characters.Elara!.look).toBe("second");
    expect(characters.Thorin).toBeUndefined();
  });

  it("remembers a sheet that says nothing about looks, and retries one the model failed on", async () => {
    const f = folder([sheet("Sparrow", "Raised by thieves."), sheet("Thorin", "Broad.")]);
    const logs: string[] = [];
    const first = new LookProvider((p) => (p.includes("Character: Thorin") ? new Error("rate limited") : ""));
    expect(await writeLooks(first, f.lines, f.dir, (m) => void logs.push(m))).toEqual({ looks: 0, requests: 2 });
    expect(logs.some((l) => l.includes("no look for Thorin: rate limited"))).toBe(true);
    expect(f.read().characters).toEqual({ Sparrow: { look: "", sheet: expect.any(String) } });

    const second = new LookProvider(() => "Broad");
    expect(await writeLooks(second, f.lines, f.dir, () => {})).toEqual({ looks: 1, requests: 1 });
    expect(second.requests[0]!.prompt).toContain("Character: Thorin");
  });

  it("asks nothing, and removes an old file, when no sheet has a biography", async () => {
    const f = folder([sheet("Sparrow", null), sheet("Thorin", "  ")]);
    fs.writeFileSync(path.join(f.dir, LOOKS_FILE), JSON.stringify({ characters: { Sparrow: { look: "old" } } }));
    const provider = new LookProvider(() => "x");
    expect(await writeLooks(provider, f.lines, f.dir, () => {})).toEqual({ looks: 0, requests: 0 });
    expect(provider.requests).toHaveLength(0);
    expect(fs.existsSync(path.join(f.dir, LOOKS_FILE))).toBe(false);

    fs.writeFileSync(f.lines, "{}"); // an older lines.json
    expect(await writeLooks(provider, f.lines, f.dir, () => {})).toEqual({ looks: 0, requests: 0 });
    fs.writeFileSync(f.lines, "not json");
    expect(await writeLooks(provider, f.lines, f.dir, () => {})).toEqual({ looks: 0, requests: 0 });
  });

  it("cuts a look that runs over at a phrase", () => {
    const long = `${"tall and lean, ".repeat(30)}end.`;
    const cut = tidyLook(long);
    expect(cut.length).toBeLessThanOrEqual(LOOK_MAX_CHARS);
    expect(cut.endsWith("tall and lean")).toBe(true);
    expect(tidyLook('"Short, stout."')).toBe("Short, stout");
  });

  // The file's other reader: verify.py puts each look after its character in {{CHARACTERS}}.
  const py = pythonCommand();
  it.skipIf(!fs.existsSync(py.cmd))("verify.py adds the looks to the image prompt's characters", () => {
    const f = folder([sheet("Sparrow", "Lean.")]);
    fs.writeFileSync(path.join(f.dir, LOOKS_FILE), JSON.stringify({ characters: { Sparrow: { look: "Lean; cropped black hair." }, Ghost: { look: "unused" } } }));
    const code = [
      "import json, sys, pathlib",
      "sys.path.insert(0, sys.argv[1])",
      "import verify",
      "d = pathlib.Path(sys.argv[2])",
      "data = json.loads((d / 'lines.json').read_text(encoding='utf-8'))",
      "data['characterRows'] = [{'character': 'Sparrow', 'classes': [{'name': 'Rogue', 'level': 5}]}, {'character': 'Thorin'}]",
      "print(json.dumps(verify.party_descriptions(data, verify.character_looks(d))))",
    ].join("\n");
    const r = spawnSync(py.cmd, [...py.args, "-c", code, SKILL_DIR, f.dir], { encoding: "utf8" });
    expect(r.stderr).toBe("");
    const [sparrow, thorin] = JSON.parse(r.stdout) as string[];
    expect(sparrow).toMatch(/^Sparrow, a Half-Elf female Rogue.*: Lean, cropped black hair$/);
    expect(thorin).toBe("Thorin");
  });
});
