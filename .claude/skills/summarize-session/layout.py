"""The layout of a session story, shared by prepare.py (writes each session's summary.story.md)
and verify.py (checks a story against it), and the campaign's writing files.

The skeleton lives in template.md next to this file: its "## " headings, in order, are the
sections, and a "---" line splits the story side from the table side. A campaign can replace
it, the writing prompt (PROMPT.md) and the banner image prompt (IMAGE_PROMPT.md) with its own
files, edited on the Console's Campaigns tab (CAMPAIGN_FILES below). Call use(<campaign folder>)
before reading SECTIONS or calling template(). Limits and table columns are here. Standard
library only.
"""
from __future__ import annotations

import os
import re
from pathlib import Path

SKILL_DIR = Path(__file__).resolve().parent
REPO = SKILL_DIR.parents[2]

# A campaign's own writing files (CAMPAIGN_DIR/<campaign folder>/<name>), else the shared
# CAMPAIGN_DIR/<name>, else the skill's default. The Console's Campaigns tab uses the same rule.
CAMPAIGN_FILES = {
    "summary-prompt.md": SKILL_DIR / "PROMPT.md",
    "summary-template.md": SKILL_DIR / "template.md",
    "image-prompt.md": SKILL_DIR / "IMAGE_PROMPT.md",
}
SAFE_FOLDER = re.compile(r"[A-Za-z0-9_][A-Za-z0-9._-]*")
TEMPLATE_PLACEHOLDERS = {"BYLINE", "SUMMARY_MAX_CHARS", "CHARACTER_TABLE", "DEEDS"}
IMAGE_PLACEHOLDERS = {"TITLE", "SUMMARY", "CHARACTERS"}
# How each character looks, condensed from their biography for the image prompt: the story folder's
# file, and the longest look used (bot/src/character-looks.ts holds the same two).
LOOKS_FILE = "character-looks.json"
LOOK_MAX_CHARS = 300


def campaign_dir() -> Path:
    """CAMPAIGN_DIR as the bot reads it (relative paths start at the repo root); default campaign/."""
    return (REPO / os.environ["CAMPAIGN_DIR"]).resolve() if os.environ.get("CAMPAIGN_DIR") else REPO / "campaign"


def campaign_folder_of(folder: Path | str) -> str | None:
    """The campaign folder of a session, recording or story folder (data/campaigns/<folder>/sessions/...)."""
    m = re.search(r"(?:^|[\\/])campaigns[\\/]([^\\/]+)[\\/]sessions(?:[\\/]|$)", str(folder))
    return m.group(1) if m else None


def campaign_file(name: str, folder: str | None = None) -> Path:
    """Where a campaign's writing file comes from: its own, the shared one, or the skill's default."""
    base = campaign_dir()
    if folder and SAFE_FOLDER.fullmatch(folder) and (base / folder / name).exists():
        return base / folder / name
    if (base / name).exists():
        return base / name
    return CAMPAIGN_FILES[name]


def read_campaign_file(name: str, folder: str | None = None) -> tuple[Path, str]:
    """(path, text) of a writing file, with <!-- comments --> (notes to the editor) removed."""
    path = campaign_file(name, folder)
    return path, re.sub(r"<!--.*?-->", "", path.read_text(encoding="utf-8"), flags=re.S).strip() + "\n"


def _headings(text: str) -> list[str]:
    return [m.group(1).strip() for m in re.finditer(r"^##\s+(.+?)\s*$", text, re.M)]


def _sections(text: str) -> tuple[list[str], list[str]]:
    """(story side, table side). With no "---" line, every section is on the story side."""
    rule = re.search(r"^---\s*$", text, re.M)
    if not rule:
        return _headings(text), []
    return _headings(text[:rule.start()]), _headings(text[rule.end():])


def template_problems(text: str) -> list[str]:
    """Why a story template can't be used, or []. The Console checks a template with this before saving it."""
    problems = []
    found = _headings(text)
    if not found:
        problems.append('needs at least one "## " section heading')
    dupes = sorted({h for h in found if [x.lower() for x in found].count(h.lower()) > 1})
    if dupes:
        problems.append("each section heading may appear only once: " + ", ".join(dupes))
    unknown = sorted(set(re.findall(r"\{\{([A-Z_]+)\}\}", text)) - TEMPLATE_PLACEHOLDERS)
    if unknown:
        problems.append("unknown placeholder(s) " + ", ".join("{{%s}}" % u for u in unknown)
                        + "; the template may use " + ", ".join("{{%s}}" % p for p in sorted(TEMPLATE_PLACEHOLDERS)))
    # verify.py checks these two tables by their columns.
    for name, cols in (("NPCs in Session", NPC_COLUMNS), ("Characters in Session", None)):
        if name.lower() not in {h.lower() for h in found}:
            continue
        if cols and "| " + " | ".join(cols) + " |" not in text:
            problems.append(f'the "{name}" section needs a table with columns {" | ".join(cols)}')
        if cols is None and "{{CHARACTER_TABLE}}" not in text:
            problems.append(f'the "{name}" section needs {{{{CHARACTER_TABLE}}}} (the roster from Foundry)')
    return problems


def image_prompt_problems(text: str) -> list[str]:
    """Why an image prompt can't be used, or []."""
    problems = []
    if not re.sub(r"<!--.*?-->", "", text, flags=re.S).strip():
        problems.append("is empty")
    unknown = sorted(set(re.findall(r"\{\{([A-Z_]+)\}\}", text)) - IMAGE_PLACEHOLDERS)
    if unknown:
        problems.append("unknown placeholder(s) " + ", ".join("{{%s}}" % u for u in unknown)
                        + "; the image prompt may use " + ", ".join("{{%s}}" % p for p in sorted(IMAGE_PLACEHOLDERS)))
    return problems


# Story-side sections where a player's name is expected (the roster says who plays whom).
PLAYER_NAMES_ALLOWED = {"Characters in Session"}

SUMMARY_MAX_CHARS = 800
# Readability of "The story" (warnings only; its length follows the session).
PARAGRAPH_MAX_WORDS = 180
CHARACTER_COLUMNS = ["Character", "Class(es)", "Level", "Player"]
# Named NPCs only. Generic monsters ("a duergar taskmaster", "Black Pudding") are Foes in "Battles".
NPC_COLUMNS = ["NPC", "Race", "Class(es)", "Level", "Part in the session"]
UNKNOWN = "Unknown"
# Words that make a name a description rather than a name: roles and creature kinds. An NPC row
# made only of these (plus Foundry's races) is a monster or a nameless extra, not a named NPC.
GENERIC_NAME_WORDS = {
    "the", "a", "an", "of", "and", "old", "young", "elder", "greater", "lesser", "giant", "ancient",
    "adult", "black", "white", "red", "green", "blue", "violet", "surviving", "unknown",
    "captain", "taskmaster", "guard", "guards", "soldier", "warrior", "priest", "shaman", "bodyguard",
    "civilian", "merchant", "delegation", "clan", "chief", "warchief", "leader", "envoy", "veteran",
    "honorguard", "sorcerer", "cleric", "wizard", "rogue", "fighter", "bandit", "cultist",
    "beholder", "pudding", "puddings", "ooze", "oozes", "fungus", "fungi", "fisher", "fishers",
    "hulk", "hulks", "umber", "dragon", "elemental", "shadow", "ghost", "slug", "ant", "spider",
    "goblin", "orc", "orcs", "troll", "ogre", "wolf", "rat", "skeleton", "zombie", "undead",
    "demon", "devil", "golem", "duergar", "dwarf", "elf", "human", "cave", "frost", "earth",
}

TEMPLATE_PATH: Path
TEMPLATE = ""
STORY_SECTIONS: list[str] = []
TABLE_SECTIONS: list[str] = []
SECTIONS: list[str] = []


def use(folder: str | None = None) -> Path:
    """Load the story template a campaign uses (see campaign_file); returns its path."""
    global TEMPLATE_PATH, TEMPLATE, STORY_SECTIONS, TABLE_SECTIONS, SECTIONS
    path = campaign_file("summary-template.md", folder)
    text = re.sub(r"<!--.*?-->\n?", "", path.read_text(encoding="utf-8"), flags=re.S)   # notes to the editor
    problems = template_problems(text)
    if problems:
        raise SystemExit(f"{path}: " + "; ".join(problems))
    TEMPLATE_PATH, TEMPLATE = path, text
    STORY_SECTIONS, TABLE_SECTIONS = _sections(text)
    SECTIONS = STORY_SECTIONS + TABLE_SECTIONS
    return path


def has_section(name: str) -> bool:
    """Whether the template in use has this section (verify.py checks a section only if it does)."""
    return name.lower() in {s.lower() for s in SECTIONS}


# Words that read as engineering or software rather than storytelling. Allowed when the
# campaign is science fiction (prepare.py --style sci-fi).
JARGON = re.compile(
    r"\b(mechanics?|mechanically|data|output|process(ed|ing)?|optimi[sz](e|ed|ing|ation)|"
    r"deploy(ed|ing|s)?|parameters?|"
    r"metrics?|algorithm|interface|module|config(ured|uration)?|bandwidth|throughput|"
    r"debuff(ed|s)?|buff(ed|s)?|aggro|dps|tank(ed|ing)?|nerf(ed)?|cooldown|proc(ced|s)?|"
    r"stats?|bonus(es)?|modifier|action economy|turn order|round \d+|initiative|hit points?|"
    r"utili[sz](e|ed|ing)|leverag(e|ed|ing)|implement(ed|ing)?|functionality|efficient(ly)?)\b",
    re.I,
)


# The recording itself, which never belongs in the story: gaps are bridged, not announced.
RECORDING_TALK = re.compile(
    r"\b(recording|recorded|transcri(?:pt|bed|ption)s?|scribbot|the bot|"
    r"(?:lost|missing|unrecorded) (?:minutes|stretch|part)|(?:minutes|stretch) (?:of [\w ]{1,20})?(?:was|were) lost|"
    r"never (?:caught|captured)|not captured|the (?:tale|thread|record) (?:breaks|broke)(?: off)?)\b",
    re.I,
)

# A stand-in name made from how a creature moves ("the floater", "the walker", "the crawling
# thing"), which drops what kind of creature it is (PROMPT.md: a second name keeps the kind).
CREATURE_STANDIN = re.compile(
    r"\bthe (?:(?:float|fl[iy]|walk|crawl|swimm?|slither|hover|drift|creep|glid|lurk|stalk|"
    r"shambl|lumber|scuttl|skitter|burrow|climb)(?:er|ers|ing (?:thing|one|shape)s?)|flyers?)\b",
    re.I,
)

# Three or more Title Case names in a comma/"and" list: "Shield, Fly, See Invisibility and
# Invisibility". verify.py drops people from the items before counting them as spells.
_TITLE = r"[A-Z][\w'/-]*(?:\s+(?:of|from|to|the|[A-Z][\w'/-]*))*"
TITLE_LIST = re.compile(rf"\b{_TITLE}(?:,\s*{_TITLE})+,?\s+and\s+{_TITLE}")


def class_text(classes: list[dict]) -> str:
    """'Rogue 5 / Shadowdancer 4' from Foundry's class list; Unknown when there is none."""
    parts = [f"{c['name']} {c['level']}" if c.get("level") is not None else c["name"] for c in classes or []]
    return " / ".join(parts) or UNKNOWN


def character_table(rows: list[dict]) -> list[str]:
    """rows: {character, classes, level, player}. Markdown table lines for "Characters in Session"."""
    out = ["| " + " | ".join(CHARACTER_COLUMNS) + " |", "|" + "---|" * len(CHARACTER_COLUMNS)]
    for r in rows:
        level = str(r["level"]) if r.get("level") is not None else UNKNOWN
        out.append(f"| {r['character']} | {class_text(r.get('classes', []))} | {level} | {r['player']} |")
    return out


def template(byline: str, characters: list[dict]) -> str:
    """template.md with this session's byline, Foundry roster and Deeds rows filled in. Headings
    and order are fixed; everything in <angle brackets> is for the writer to replace."""
    deeds = [f"- **{c['character']}:** <1–3 notable deeds this session>" for c in characters]
    fill = {
        "{{BYLINE}}": byline,
        "{{SUMMARY_MAX_CHARS}}": str(SUMMARY_MAX_CHARS),
        "{{CHARACTER_TABLE}}": "\n".join(character_table(characters)),
        "{{DEEDS}}": "\n".join(deeds) or "- **<Character>:** <1–3 notable deeds this session>",
    }
    out = TEMPLATE
    for token, value in fill.items():
        out = out.replace(token, value)
    left = re.findall(r"\{\{[A-Z_]+\}\}", out)
    if left:
        raise SystemExit(f"{TEMPLATE_PATH}: unknown placeholder(s) {', '.join(sorted(set(left)))}")
    return out


def headings(story: str) -> list[str]:
    """Level-2 headings in the order they appear."""
    return _headings(story)


def section(story: str, name: str) -> str:
    m = re.search(rf"^##\s+{re.escape(name)}\s*$(.*?)(?=^##\s|^---\s*$|\Z)", story, re.M | re.S | re.I)
    return m.group(1) if m else ""


def image_prompt(story: str, characters: list[str], folder: str | None = None) -> tuple[Path, str]:
    """The campaign's banner image prompt (image-prompt.md) filled in from a finished story:
    {{TITLE}} (its "# " line), {{SUMMARY}} (High level summary, else the start of The story or the first section)
    and {{CHARACTERS}} (e.g. "Sparrow, a half-elf Rogue 5: lean, a scar on her cheek"). Returns (source file, prompt)."""
    path, text = read_campaign_file("image-prompt.md", folder)
    problems = image_prompt_problems(text)
    if problems:
        raise SystemExit(f"{path}: " + "; ".join(problems))
    title = (re.search(r"^#\s+(.+?)\s*$", story, re.M) or [None, "Untitled"])[1]
    first = _headings(story)[:1]
    summary = (section(story, "High level summary").strip() or section(story, "The story").strip()
               or (section(story, first[0]).strip() if first else ""))[:SUMMARY_MAX_CHARS]
    summary = re.sub(r"\s+", " ", re.sub(r"<!--.*?-->|\[L\d{4}\]", "", summary, flags=re.S)).strip()
    fill = {"{{TITLE}}": title, "{{SUMMARY}}": summary, "{{CHARACTERS}}": "; ".join(characters) or "the adventuring party"}
    for token, value in fill.items():
        text = text.replace(token, value)
    return path, text
