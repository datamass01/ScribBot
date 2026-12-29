import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import type { z } from "zod";
import type { ImageResult, JsonRequest, LLMProvider } from "../src/summarize/provider.js";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "scrib-story-"));
process.env.DATA_DIR = dataDir;
process.env.CAMPAIGN_DIR = path.join(dataDir, "campaign");
process.env.LLM_PROVIDER = "anthropic";
process.env.ANTHROPIC_API_KEY = "";

type Store = import("../src/db.js").Store;
type ScriptRunner = import("../src/story-write.js").ScriptRunner;
const { sessionPaths } = await import("../src/paths.js");
const { storyPath } = await import("../src/story.js");
const { writeStory, parseVerify, storyMarkdown, withBanner, pythonCommand, SKILL_DIR } = await import("../src/story-write.js");
const { writeStorySession } = await import("../src/pipeline.js");
const { REPO_ROOT } = await import("../src/config.js");

const STORY = "# The Bridge of Teeth\n\n*Session 1*\n\n## High level summary\n\nThorin faced the goblin.\n";

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");

class FakeProvider implements LLMProvider {
  readonly name: string = "fake";
  readonly model = "fake-1";
  requests: JsonRequest<z.ZodType>[] = [];
  constructor(private readonly replies: { title: string; markdown: string }[]) {}
  async generateJson<S extends z.ZodType>(req: JsonRequest<S>): Promise<z.infer<S>> {
    this.requests.push(req);
    return (this.replies[Math.min(this.requests.length - 1, this.replies.length - 1)] ?? { title: "", markdown: "" }) as z.infer<S>;
  }
}

/** A CLI provider: `picture` answers generateImage (an Error: the CLI failed to run). */
class FakeCliProvider extends FakeProvider {
  override readonly name = "codex";
  prompts: string[] = [];
  constructor(replies: { title: string; markdown: string }[], private readonly picture: ImageResult | Error) {
    super(replies);
  }
  async generateImage(prompt: string): Promise<ImageResult> {
    this.prompts.push(prompt);
    if (this.picture instanceof Error) throw this.picture;
    return this.picture;
  }
}

/** prepare.py writes the pack where --out says and prints its JSON line; verify.py answers from `verdicts` in turn. */
function fakeScripts(verdicts: { code: number; stdout: string }[], prepare: { code: number; stderr?: string } = { code: 0 }) {
  const calls: string[][] = [];
  const run: ScriptRunner = async (script, args) => {
    calls.push([script, ...args]);
    if (script === "prepare.py") {
      if (prepare.code !== 0) return { code: prepare.code, stdout: "", stderr: prepare.stderr ?? "" };
      const out = args[args.indexOf("--out") + 1]!;
      fs.mkdirSync(out, { recursive: true });
      fs.writeFileSync(path.join(out, "pack.md"), "# Pack\nL0001 [00:00:01] Thorin: Stand aside!\n");
      fs.writeFileSync(path.join(out, "lines.json"), "{}");
      const json = { out, pack: path.join(out, "pack.md"), lines: path.join(out, "lines.json"), prompt: "You write stories.",
        template: "# <Title>\n\n## High level summary\n\n<note>\n", unconfirmed: ["Becca"] };
      return { code: 0, stdout: `some report line\n${JSON.stringify(json)}\n`, stderr: "" };
    }
    const v = verdicts[Math.min(calls.filter((c) => c[0] === "verify.py").length - 1, verdicts.length - 1)]!;
    // --image-prompt: verify.py fills in the banner's prompt next to the story it checked.
    if (args.includes("--image-prompt")) fs.writeFileSync(path.join(path.dirname(args[0]!), "image-prompt.md"), "A wide banner of the bridge.");
    return { ...v, stderr: "" };
  };
  return { run, calls };
}

const PASS = { code: 0, stdout: "quotes     1 of 1 verified\nPASS\n" };
const FAIL = { code: 1, stdout: "FAIL  'The story' has a subheading\nWARN  a player is named\n1 problem(s): fix the story\n" };

describe("writing the story with the skill's scripts", () => {
  let store: Store;
  let seq = 0;
  const newSession = () => {
    const id = `2026-12-01-w${++seq}`;
    store.createSession({ id, guildId: "g1", channelId: "v1", textChannelId: "t1", startedAt: new Date(Date.UTC(2026, 11, 1, seq)).toISOString() });
    store.setSessionStatus(id, "complete");
    const p = sessionPaths(id);
    fs.mkdirSync(p.dir, { recursive: true });
    fs.writeFileSync(p.transcriptJson, "{}");
    return store.getSession(id)!;
  };

  beforeAll(async () => {
    const { Store } = await import("../src/db.js");
    store = new Store(":memory:");
  });

  it("prepares, writes, has the model fix what verify.py finds, and saves the story", async () => {
    const s = newSession();
    const provider = new FakeProvider([{ title: "Draft", markdown: "# Draft\n\n### Sub\n" }, { title: "The Bridge of Teeth", markdown: STORY }]);
    const { run, calls } = fakeScripts([FAIL, PASS]);
    const r = await writeStory(store, s.id, { provider, run, log: () => {} });

    const dir = path.dirname(storyPath(s.id));
    expect(calls[0]).toEqual(["prepare.py", s.id, "--out", dir, "--unconfirmed-ok", "--json"]);
    expect(calls.filter((c) => c[0] === "verify.py")).toHaveLength(2);
    expect(provider.requests).toHaveLength(2);
    expect(provider.requests[0]!.system).toBe("You write stories.");
    expect(provider.requests[0]!.prompt).toContain("Thorin: Stand aside!");
    expect(provider.requests[0]!.prompt).toContain("## High level summary");
    expect(provider.requests[1]!.prompt).toContain("'The story' has a subheading");
    expect(provider.requests[1]!.prompt).toContain("### Sub");
    expect(r).toMatchObject({ title: "The Bridge of Teeth", pass: true, checked: true, requests: 2, unconfirmed: ["Becca"], previous: null });
    expect(fs.readFileSync(storyPath(s.id), "utf8")).toBe(STORY);
    expect(fs.existsSync(path.join(dir, "draft.story.md"))).toBe(false);
    expect(JSON.parse(fs.readFileSync(path.join(dir, "verify.json"), "utf8"))).toMatchObject({ pass: true, model: "fake-1", requests: 2 });
  });

  it("passes the Console's answer about who each recorded GM is to prepare.py", async () => {
    const s = newSession();
    const { run, calls } = fakeScripts([PASS]);
    await writeStory(store, s.id, { provider: new FakeProvider([{ title: "The Bridge of Teeth", markdown: STORY }]), run, log: () => {}, roleArgs: ["--role", "222222=Sparrow"] });
    expect(calls[0]!.slice(-2)).toEqual(["--role", "222222=Sparrow"]);
  });

  it("keeps a story that still fails after the fixes, with its failures, and keeps the one it replaced", async () => {
    const s = newSession();
    fs.mkdirSync(path.dirname(storyPath(s.id)), { recursive: true });
    fs.writeFileSync(storyPath(s.id), "# Old story, hand-edited\n");
    const provider = new FakeProvider([{ title: "The Bridge of Teeth", markdown: STORY }]);
    const r = await writeStory(store, s.id, { provider, run: fakeScripts([FAIL]).run, log: () => {} });

    expect(provider.requests).toHaveLength(3); // the story and 2 fixes
    expect(r).toMatchObject({ pass: false, checked: true, failures: ["'The story' has a subheading"], warnings: ["a player is named"] });
    expect(fs.readFileSync(storyPath(s.id), "utf8")).toBe(STORY);
    expect(r.previous && fs.readFileSync(r.previous, "utf8")).toBe("# Old story, hand-edited\n");
  });

  it("leaves the story and the session as they were when preparing fails, and says why", async () => {
    const s = newSession();
    fs.mkdirSync(path.dirname(storyPath(s.id)), { recursive: true });
    fs.writeFileSync(storyPath(s.id), "# Old story\n");
    const notices: string[] = [];
    const provider = new FakeProvider([]);
    await expect(
      writeStorySession(store, s.id, { provider, run: fakeScripts([PASS], { code: 1, stderr: "Traceback…\nKeyError: 'lines'" }).run, log: () => {}, notify: (t) => void notices.push(t) }),
    ).rejects.toThrow(/prepare.py failed: .*KeyError/s);
    expect(provider.requests).toHaveLength(0);
    expect(fs.readFileSync(storyPath(s.id), "utf8")).toBe("# Old story\n");
    expect(store.getSession(s.id)).toMatchObject({ status: "complete", error: expect.stringMatching(/^Writing the summary failed: prepare.py failed/) });
    expect(notices[0]).toMatch(/Writing session \d+'s summary failed/);
  });

  it("marks the session summarizing while it writes, and lists verify.py's remaining problems after", async () => {
    const s = newSession();
    const statuses: string[] = [];
    const provider = new FakeProvider([{ title: "T", markdown: STORY }]);
    const run: ScriptRunner = async (script, args) => {
      statuses.push(store.getSession(s.id)!.status);
      return fakeScripts([FAIL]).run(script, args);
    };
    const stories: string[] = [];
    const r = await writeStorySession(store, s.id, { provider, run, log: () => {}, onStory: (x) => void stories.push(x.title) });
    expect(statuses.every((x) => x === "summarizing")).toBe(true);
    expect(stories).toEqual([r.title]);
    expect(store.getSession(s.id)).toMatchObject({ status: "complete", error: expect.stringContaining("verify.py still finds 1 problem(s)") });
    expect(store.getSession(s.id)!.summarized_at).toBeTruthy();
  });

  it("refuses a session without a transcript before doing anything", async () => {
    const s = newSession();
    fs.rmSync(sessionPaths(s.id).transcriptJson);
    const { run, calls } = fakeScripts([PASS]);
    await expect(writeStorySession(store, s.id, { provider: new FakeProvider([]), run, log: () => {} })).rejects.toThrow(/no transcript/);
    expect(calls).toHaveLength(0);
  });

  it("reads verify.py's verdict, and a crash as unchecked", () => {
    expect(parseVerify({ ...PASS, stderr: "" })).toEqual({ checked: true, pass: true, failures: [], warnings: [] });
    expect(parseVerify({ ...FAIL, stderr: "" })).toMatchObject({ checked: true, pass: false, failures: ["'The story' has a subheading"] });
    const crash = parseVerify({ code: 1, stdout: "", stderr: "Traceback (most recent call last):\nValueError: bad" });
    expect(crash).toMatchObject({ checked: false, pass: false });
    expect(crash.warnings[0]).toMatch(/couldn't check the story: .*ValueError: bad/s);
  });

  it("asks a CLI for the banner, saves it next to the story and links it under the title", async () => {
    const s = newSession();
    const dir = path.dirname(storyPath(s.id));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "banner.png"), "old picture");
    const provider = new FakeCliProvider([{ title: "The Bridge of Teeth", markdown: STORY }], { image: { data: PNG, ext: "png" }, reason: "Painted it." });
    const r = await writeStory(store, s.id, { provider, run: fakeScripts([PASS]).run, log: () => {} });

    expect(provider.prompts).toEqual(["A wide banner of the bridge."]);
    expect(r.banner).toEqual({ asked: true, file: "banner.png", note: "Banner made by codex: Painted it." });
    expect(fs.readFileSync(path.join(dir, "banner.png"))).toEqual(PNG);
    expect(fs.readdirSync(path.join(dir, "previous")).find((n) => n.endsWith("-banner.png"))).toBeTruthy(); // the old one, kept
    const story = fs.readFileSync(storyPath(s.id), "utf8");
    expect(story.startsWith("# The Bridge of Teeth\n\n![Banner: The Bridge of Teeth](banner.png)\n\n*Session 1*")).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(dir, "verify.json"), "utf8")).banner.file).toBe("banner.png");
  });

  it("saves the story without a banner when the CLI says it can't, and the session says why", async () => {
    const s = newSession();
    const provider = new FakeCliProvider([{ title: "T", markdown: STORY }], { image: null, reason: "I can't generate images." });
    const r = await writeStorySession(store, s.id, { provider, run: fakeScripts([PASS]).run, log: () => {} });
    expect(r.banner).toEqual({ asked: true, file: null, note: "No banner: codex said: I can't generate images." });
    expect(fs.readFileSync(storyPath(s.id), "utf8")).toBe(STORY);
    expect(store.getSession(s.id)!.error).toBe("No banner: codex said: I can't generate images.");
  });

  it("keeps the story when asking the CLI for a picture fails outright", async () => {
    const s = newSession();
    const provider = new FakeCliProvider([{ title: "T", markdown: STORY }], new Error("codex exited with code 1"));
    const r = await writeStory(store, s.id, { provider, run: fakeScripts([PASS]).run, log: () => {} });
    expect(r.banner).toMatchObject({ asked: true, file: null, note: expect.stringContaining("codex exited with code 1") });
    expect(fs.readFileSync(storyPath(s.id), "utf8")).toBe(STORY);
  });

  it("doesn't ask an API provider for a picture", async () => {
    const s = newSession();
    const r = await writeStory(store, s.id, { provider: new FakeProvider([{ title: "T", markdown: STORY }]), run: fakeScripts([PASS]).run, log: () => {} });
    expect(r.banner).toMatchObject({ asked: false, file: null });
    expect(store.getSession(s.id)!.error).toBeNull();
  });

  it("puts the banner line under the title once", () => {
    const md = "# A $& Title\n\n*byline*\n";
    const once = withBanner(md, "banner.png", "A [x] Title");
    expect(once).toBe("# A $& Title\n\n![Banner: A  x  Title](banner.png)\n\n*byline*\n");
    expect(withBanner(once, "banner.png", "A Title")).toBe(once);
  });

  it("tidies the model's document", () => {
    expect(storyMarkdown({ title: "T", markdown: "```markdown\n# T\n\nText\n```" })).toBe("# T\n\nText\n");
    expect(storyMarkdown({ title: "The Title", markdown: "## High level summary\n\nText" })).toBe("# The Title\n\n## High level summary\n\nText\n");
  });

  // The real scripts on a copy of the committed fixture: the --json contract between prepare.py and the bot.
  const venv = fs.existsSync(pythonCommand().cmd);
  it.skipIf(!venv)("runs the real prepare.py and verify.py", async () => {
    const id = "fixture-tts";
    const src = path.join(REPO_ROOT, "data", "sessions", id);
    store.createSession({ id, guildId: "g1", channelId: "v1", textChannelId: "t1", startedAt: "2026-12-01T20:00:00.000Z" });
    store.setSessionStatus(id, "complete");
    // The store is in memory, so prepare.py (which reads DATA_DIR/scribbot.db) finds the old flat folder instead.
    for (const dst of [path.join(dataDir, "sessions", id), sessionPaths(id).dir]) {
      fs.mkdirSync(dst, { recursive: true });
      for (const f of ["timeline.json", "transcript.json", "transcript.md"]) fs.copyFileSync(path.join(src, f), path.join(dst, f));
    }
    const provider = new FakeProvider([{ title: "The Bridge of Teeth", markdown: STORY }]);
    const r = await writeStory(store, id, { provider, log: () => {} });

    expect(fs.existsSync(SKILL_DIR)).toBe(true);
    expect(provider.requests[0]!.system.length).toBeGreaterThan(500); // the skill's PROMPT.md
    expect(provider.requests[0]!.prompt).toContain("## Stream");
    expect(provider.requests[0]!.prompt).toContain("## Characters in Session");
    expect(r.checked).toBe(true); // verify.py ran and judged it (this short fake story fails it)
    expect(r.pass).toBe(false);
    expect(fs.readFileSync(storyPath(id), "utf8")).toBe(STORY);
  }, 120_000);
});
