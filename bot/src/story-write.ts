import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { writeLooks } from "./character-looks.js";
import { REPO_ROOT, config } from "./config.js";
import type { Store } from "./db.js";
import { renameWithRetry, writeFileAtomic } from "./fsutil.js";
import { sessionPaths } from "./paths.js";
import { storyPath } from "./story.js";
import { createProvider, type ImageResult, type LLMProvider } from "./summarize/provider.js";

/**
 * The bot writes a session's story (the Console's "Summary") with the summarize-session skill's own
 * scripts, so the agent path (docs/design.md §8.1) and this one share one hallucination filter, one
 * template, one prompt and one checker:
 *
 * 1. `prepare.py <id> --unconfirmed-ok --json` builds the evidence pack in the game's `story/` folder.
 * 2. The configured LLM gets the campaign's writing prompt as instructions and the pack plus the
 *    filled-in template as material, and returns the whole story.
 * 3. `verify.py` checks it; failures go back to the model to fix, up to `FIX_TRIES` times. A story
 *    that still fails is kept (approving it is the reviewer's call) with its failures in `verify.json`.
 * 4. With a CLI provider, the CLI is asked to make the banner from the campaign's image prompt with its
 *    own image tool (each character's look in it is condensed from their biography first: character-looks.ts); a picture is saved next to the story and linked under its title. A CLI that can't
 *    says so, and the story is saved without one.
 * 5. `summary.story.md` is written atomically; one already there is copied to `story/previous/` first.
 */

export const SKILL_DIR = path.join(REPO_ROOT, ".claude", "skills", "summarize-session");
const FIX_TRIES = 2;
const SCRIPT_TIMEOUT_MS = 10 * 60_000;
/** A long session's story can need 8–16k tokens; the adapters allow this much (anthropic.ts sets a 20 min timeout). */
const STORY_MAX_TOKENS = 32_000;

export interface ScriptResult {
  code: number;
  stdout: string;
  stderr: string;
}
export type ScriptRunner = (script: "prepare.py" | "verify.py", args: string[]) => Promise<ScriptResult>;

export interface StoryCheck {
  /** verify.py ran and gave a verdict (false: it couldn't run; see `warnings`). */
  checked: boolean;
  pass: boolean;
  failures: string[];
  warnings: string[];
}

export interface StoryWriteResult extends StoryCheck {
  sessionId: string;
  sessionNumber: number;
  title: string;
  file: string;
  provider: string;
  model: string;
  /** Requests to the model: 1 for the story, plus one per fix. */
  requests: number;
  /** Names the table used that nobody has confirmed (prepare.py --unconfirmed-ok treats them as real people). */
  unconfirmed: string[];
  /** Where the story it replaced was moved, if there was one. */
  previous: string | null;
  banner: BannerResult;
}

export interface BannerResult {
  /** A CLI was asked (API providers aren't: ScribBot asks only a CLI for a picture). */
  asked: boolean;
  /** The picture's file name next to the story (`banner.png`), or null. */
  file: string | null;
  /** What happened, in the CLI's words when it answered. */
  note: string;
}

/** What `prepare.py --json` prints as its last line. */
const PrepareOutput = z.object({
  out: z.string(),
  pack: z.string(),
  lines: z.string(),
  prompt: z.string(),
  template: z.string(),
  unconfirmed: z.array(z.string()).default([]),
  /** More than one GM was recorded and nobody has said who is who: the role prepare.py took for each, from the mappings. */
  unconfirmedRoles: z.array(z.object({ displayName: z.string(), role: z.string() })).default([]),
});

const StoryReply = z.object({
  title: z.string().min(1).describe("The story's title: the text of its '# ' heading"),
  markdown: z.string().min(1).describe("The whole finished document, from the '# ' title line to the end"),
});

/**
 * The Python that runs the scripts: worker/.venv's when it exists (the worker needs Python anyway),
 * else `py -3` on Windows and `python3` elsewhere.
 */
export function pythonCommand(): { cmd: string; args: string[] } {
  const win = process.platform === "win32";
  const venv = path.join(REPO_ROOT, "worker", ".venv", win ? "Scripts" : "bin", win ? "python.exe" : "python");
  if (fs.existsSync(venv)) return { cmd: venv, args: [] };
  return win ? { cmd: "py", args: ["-3"] } : { cmd: "python3", args: [] };
}

/** Only what Python needs, plus where the bot keeps its data: none of the bot's secrets. */
function scriptEnv(): NodeJS.ProcessEnv {
  const keep = ["PATH", "Path", "SYSTEMROOT", "SystemRoot", "WINDIR", "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "LANG", "LC_ALL"];
  const env: NodeJS.ProcessEnv = {};
  for (const k of keep) if (process.env[k] !== undefined) env[k] = process.env[k];
  return { ...env, DATA_DIR: config.dataDir, CAMPAIGN_DIR: config.campaignDir, PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1" };
}

/** Runs one of the skill's scripts, without a shell. Never rejects for a non-zero exit; only when Python can't start. */
export const runSkillScript: ScriptRunner = (script, args) =>
  new Promise((resolve, reject) => {
    const py = pythonCommand();
    const child = spawn(py.cmd, [...py.args, path.join(SKILL_DIR, script), ...args], {
      cwd: REPO_ROOT,
      env: scriptEnv(),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
    const timer = setTimeout(() => child.kill(), SCRIPT_TIMEOUT_MS);
    timer.unref();
    child.on("error", (err: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      reject(
        err.code === "ENOENT"
          ? new Error(`Python wasn't found (${py.cmd}). Set up the worker (worker\\.venv) or install Python 3.10+.`)
          : err,
      );
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr });
    });
  });

const tail = (text: string, n = 400) => {
  const t = text.trim();
  return t.length > n ? `…${t.slice(-n)}` : t;
};

/** verify.py's verdict from its exit code and its `FAIL  …` / `WARN  …` lines. */
export function parseVerify(r: ScriptResult): StoryCheck {
  const lines = r.stdout.split(/\r?\n/);
  const pick = (prefix: string) => lines.filter((l) => l.startsWith(prefix)).map((l) => l.slice(prefix.length).trim());
  const failures = pick("FAIL ");
  const warnings = pick("WARN ");
  if (r.code === 0) return { checked: true, pass: true, failures: [], warnings };
  if (r.code === 1 && failures.length) return { checked: true, pass: false, failures, warnings };
  return { checked: false, pass: false, failures: [], warnings: [...warnings, `verify.py couldn't check the story: ${tail(r.stderr || r.stdout) || `exit code ${r.code}`}`] };
}

/** The model's document, tidied: no code fence around it, and starting with its `# ` title. */
export function storyMarkdown(reply: { title: string; markdown: string }): string {
  let md = reply.markdown.trim();
  const fenced = md.match(/^```(?:markdown|md)?\s*\n([\s\S]*?)\n```$/);
  if (fenced) md = fenced[1]!.trim();
  if (!/^#\s+\S/.test(md)) md = `# ${reply.title.trim()}\n\n${md}`;
  return `${md}\n`;
}

const TEMPLATE_HEADING = "# Template: fill this in, keeping every heading in this order";

export function writePrompt(pack: string, template: string): string {
  return [
    pack.trim(),
    "---",
    TEMPLATE_HEADING,
    template.trim(),
    "---",
    "Write the story of this session now, following your instructions: fill in every section of the template above, " +
      "replacing each <note> with what it asks for, keeping every heading exactly as it is and in this order, and keeping " +
      "the character table as it was filled in. Never write line IDs. " +
      'Answer with JSON: "title" is the story\'s title (the text of its "# " heading) and "markdown" is the whole finished ' +
      'document, from the "# " title line to the end.',
  ].join("\n\n");
}

export function fixPrompt(pack: string, draft: string, failures: string[]): string {
  return [
    pack.trim(),
    "---",
    "# The story as written",
    draft.trim(),
    "---",
    "verify.py checked this story against the session above and found these problems:",
    failures.map((f) => `- ${f}`).join("\n"),
    "Fix these problems and change nothing else: keep every heading, its order and everything that isn't wrong. " +
      'Answer with JSON as before: "title" and "markdown" (the whole corrected document).',
  ].join("\n\n");
}

/** Writes (or rewrites) a session's story. Throws, leaving any story already there as it was, if it can't. */
export async function writeStory(
  store: Store,
  sessionId: string,
  opts: { provider?: LLMProvider; run?: ScriptRunner; log?: (msg: string) => void; roleArgs?: string[] } = {},
): Promise<StoryWriteResult> {
  const session = store.getSession(sessionId);
  if (!session) throw new Error("No such session.");
  if (!fs.existsSync(sessionPaths(sessionId).transcriptJson)) throw new Error(`Session ${session.number} has no transcript yet.`);
  const run = opts.run ?? runSkillScript;
  const log = opts.log ?? console.log;
  const target = storyPath(sessionId);
  const dir = path.dirname(target);

  // 1. Prepare: --out keeps the pack where the bot looks for the story.
  log(`[story] session ${session.number}: preparing the evidence pack`);
  //    roleArgs: who the Console said each recorded GM is (`--role <discord id>=<GM|character>`, see roles.ts).
  const prep = await run("prepare.py", [sessionId, "--out", dir, "--unconfirmed-ok", "--json", ...(opts.roleArgs ?? [])]);
  if (prep.code !== 0) throw new Error(`prepare.py failed: ${tail(prep.stderr || prep.stdout) || `exit code ${prep.code}`}`);
  const last = prep.stdout.trim().split(/\r?\n/).pop() ?? "";
  let prepared: z.infer<typeof PrepareOutput>;
  try {
    prepared = PrepareOutput.parse(JSON.parse(last));
  } catch {
    throw new Error(`prepare.py gave no result the bot could read: ${tail(prep.stdout) || "(no output)"}`);
  }
  if (prepared.unconfirmed.length) {
    log(`[story] session ${session.number}: unconfirmed names, treated as real people: ${prepared.unconfirmed.join(", ")}`);
  }
  if (prepared.unconfirmedRoles.length) {
    const roles = prepared.unconfirmedRoles.map((r) => `${r.displayName} as ${r.role === "GM" ? "the GM" : `${r.role}'s player`}`);
    log(`[story] session ${session.number}: more than one GM was recorded; unconfirmed roles, taken from the mappings: ${roles.join(", ")}`);
  }
  const pack = fs.readFileSync(prepared.pack, "utf8");

  // 2. Write.
  const provider = opts.provider ?? (await createProvider());
  const ask = async (prompt: string, schemaName: string) =>
    storyMarkdown(
      await provider.generateJson({ system: prepared.prompt, prompt, schema: StoryReply, schemaName, effort: "high", maxTokens: STORY_MAX_TOKENS }),
    );
  log(`[story] session ${session.number}: writing with ${provider.name} (${provider.model})`);
  let markdown = await ask(writePrompt(pack, prepared.template), "session_story");
  let requests = 1;

  // 3. Check, and have the model fix what verify.py finds. --image-prompt: the banner's prompt even if it fails.
  //    First each character's look, condensed from their biography, for verify.py to put in that prompt.
  await writeLooks(provider, prepared.lines, dir, log);
  const draft = path.join(dir, "draft.story.md");
  const imagePrompt = path.join(dir, "image-prompt.md");
  fs.rmSync(imagePrompt, { force: true }); // an older story's
  let check: StoryCheck = { checked: false, pass: false, failures: [], warnings: [] };
  try {
    for (;;) {
      writeFileAtomic(draft, markdown);
      check = parseVerify(await run("verify.py", [draft, "--lines", prepared.lines, "--image-prompt"]));
      if (check.pass || !check.checked || requests > FIX_TRIES) break;
      log(`[story] session ${session.number}: verify.py found ${check.failures.length} problem(s); asking for fixes (try ${requests})`);
      markdown = await ask(fixPrompt(pack, markdown, check.failures), "session_story_fix");
      requests++;
    }
  } finally {
    fs.rmSync(draft, { force: true });
  }

  // 4. The banner picture, from the CLI if it can make one. Never fails the story.
  const title = markdown.match(/^#\s+(.+)$/m)?.[1]?.trim() ?? `Session ${session.number}`;
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const banner = await makeBanner(provider, dir, imagePrompt, stamp, log, session.number);
  if (banner.file) markdown = withBanner(markdown, banner.file, title);

  // 5. Save, keeping the story it replaces.
  let previous: string | null = null;
  if (fs.existsSync(target)) {
    previous = path.join(dir, "previous", `${stamp}.story.md`);
    fs.mkdirSync(path.dirname(previous), { recursive: true });
    fs.copyFileSync(target, previous);
  }
  writeFileAtomic(target, markdown);
  writeFileAtomic(
    path.join(dir, "verify.json"),
    JSON.stringify({ checkedAt: new Date().toISOString(), provider: provider.name, model: provider.model, requests, unconfirmed: prepared.unconfirmed, unconfirmedRoles: prepared.unconfirmedRoles, banner, ...check }, null, 2),
  );
  const verdict = check.pass ? "passed verify.py" : check.checked ? `${check.failures.length} verify.py problem(s) left` : "not checked";
  log(`[story] session ${session.number}: "${title}" written (${requests} request(s), ${verdict})`);
  return { sessionId, sessionNumber: session.number, title, file: target, provider: provider.name, model: provider.model, requests, unconfirmed: prepared.unconfirmed, previous, banner, ...check };
}

const BANNER = "banner";

/** Asks a CLI provider for the banner and saves it next to the story; an older banner moves to `previous/`. */
async function makeBanner(
  provider: LLMProvider,
  dir: string,
  promptFile: string,
  stamp: string,
  log: (msg: string) => void,
  number: number,
): Promise<BannerResult> {
  if (!provider.generateImage) {
    return { asked: false, file: null, note: `No banner: ${provider.name} is an API provider, and ScribBot asks only a CLI (codex, antigravity, claude-code, grok-cli) for a picture.` };
  }
  let prompt: string;
  try {
    prompt = fs.readFileSync(promptFile, "utf8");
  } catch {
    return { asked: false, file: null, note: "No banner: verify.py wrote no image prompt." };
  }
  log(`[story] session ${number}: asking ${provider.name} for the banner picture`);
  let made: ImageResult;
  try {
    made = await provider.generateImage(prompt);
  } catch (err) {
    const note = `No banner: asking ${provider.name} failed: ${err instanceof Error ? err.message : String(err)}`;
    log(`[story] session ${number}: ${note}`);
    return { asked: true, file: null, note };
  }
  if (!made.image) {
    log(`[story] session ${number}: no banner; ${provider.name} said: ${made.reason}`);
    return { asked: true, file: null, note: `No banner: ${provider.name} said: ${made.reason}` };
  }
  const file = `${BANNER}.${made.image.ext}`;
  for (const old of fs.readdirSync(dir).filter((n) => new RegExp(`^${BANNER}\\.(png|jpe?g|webp|gif)$`, "i").test(n))) {
    fs.mkdirSync(path.join(dir, "previous"), { recursive: true });
    renameWithRetry(path.join(dir, old), path.join(dir, "previous", `${stamp}-${old}`));
  }
  const tmp = path.join(dir, `${file}.tmp`);
  fs.writeFileSync(tmp, made.image.data);
  renameWithRetry(tmp, path.join(dir, file));
  log(`[story] session ${number}: banner saved as ${file} (${Math.round(made.image.data.length / 1024)} KB)`);
  return { asked: true, file, note: `Banner made by ${provider.name}: ${made.reason}` };
}

/** The banner on its own line under the story's `# ` title, where the Foundry import puts it on the first page. */
export function withBanner(markdown: string, file: string, title: string): string {
  if (markdown.includes(`](${file})`)) return markdown;
  const alt = `Banner: ${title}`.replace(/[[\]\n]/g, " ");
  const line = `![${alt}](${file})`;
  return /^#\s+.+$/m.test(markdown) ? markdown.replace(/^#\s+.+$/m, (heading) => `${heading}\n\n${line}`) : `${line}\n\n${markdown}`;
}
