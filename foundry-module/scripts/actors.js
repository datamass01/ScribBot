// Details of a character or NPC actor, sent with the roster sync and saved per session so
// session write-ups know each character's class(es), level, race, gender, age, build,
// toughness and biography, and the session keeps their portrait. Pure (no Foundry globals), so it is unit-tested from bot/test. Works across systems:
//   pf1:   class items with system.level and system.subType (racial HD are left out);
//          total level in system.details.level.value; race item; details.gender/age/height/weight
//   dnd5e: class items with system.levels; total level in system.details.level;
//          race/species item or details.race; details.gender/age/height/weight
//   pf2e:  one class item without levels; level in system.details.level.value; ancestry item;
//          details.gender/age/height/weight as { value }
//   other: any item of type "class" with a numeric level/levels, and whatever of the above exists
// Max hit points come from system.attributes.hp.max in all three.

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** A sheet field as plain text: strings, numbers, { value, units } and { name } objects; null when empty. */
export function text(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : null;
  if (typeof v === "string") {
    const s = v.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
    return s || null;
  }
  if (typeof v === "object") {
    if ("name" in v && typeof v.name === "string") return text(v.name);
    if ("value" in v) {
      const value = text(v.value);
      const units = typeof v.units === "string" ? v.units.trim() : "";
      return value && units ? `${value} ${units}` : value;
    }
  }
  return null;
}

const RACE_TYPES = new Set(["race", "species", "ancestry"]);

function raceOf(actor, items) {
  const item = items.find((i) => RACE_TYPES.has(i?.type));
  if (item?.name) return text(item.name);
  for (const v of [actor?.race, actor?.ancestry, actor?.system?.details?.race, actor?.system?.details?.species]) {
    if (typeof v === "string") {
      // dnd5e can store the race item's id here.
      const byId = items.find((i) => i?.id === v || i?._id === v);
      if (byId?.name) return text(byId.name);
      if (/^[A-Za-z0-9]{16}$/.test(v)) continue;
    }
    const t = text(v);
    if (t) return t;
  }
  // An NPC with no race: its creature type (dnd5e) is the nearest thing.
  const type = actor?.system?.details?.type;
  return text(type?.subtype) ? `${text(type.value) ?? ""} (${text(type.subtype)})`.trim() : text(type?.value);
}

/** Longest biography sent, in characters; a longer one is cut at a paragraph or word and ends with "…". */
export const BIOGRAPHY_LIMIT = 20_000;

const ENTITIES = { nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", "#39": "'", mdash: "—", ndash: "–", hellip: "…", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“" };

/**
 * Sheet HTML as plain text that keeps its paragraphs (blank line between them). GM-only
 * `secret` blocks are left out, and Foundry links (`@UUID[…]{Name}`) keep only their label.
 */
export function prose(html) {
  if (typeof html !== "string") return null;
  const s = html
    .replace(/<(section|div|p|span)\b[^>]*\bclass\s*=\s*["'][^"']*\bsecret\b[^"']*["'][^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/@\w+\[[^\]]*\]\{([^}]*)\}/g, "$1")
    .replace(/@\w+\[[^\]]*\]/g, "")
    .replace(/\[\[[^\]]*\]\]\{([^}]*)\}/g, "$1")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|h[1-6]|li|tr|blockquote|section|article|ul|ol|table)>/gi, "\n\n")
    .replace(/<[^>]*>/g, " ")
    .replace(/&(#x?[0-9a-f]+|[a-z]+[0-9]*);/gi, (m, e) => {
      const key = e.toLowerCase();
      if (key in ENTITIES) return ENTITIES[key];
      if (key[0] !== "#") return m;
      const code = key[1] === "x" ? parseInt(key.slice(2), 16) : parseInt(key.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : " ";
    })
    .replace(/[^\S\n]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return s || null;
}

const label = (key) => key.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/^./, (c) => c.toUpperCase());

/**
 * The biography written on the sheet, as plain text; null when there is none.
 *   pf1, dnd5e: system.details.biography.value (dnd5e's public biography follows it)
 *   pf2e:       a character's biography is separate fields (appearance, backstory, personality, …),
 *               joined as "Label: text" paragraphs; an NPC has system.details.publicNotes
 *   other:      system.details.biography or system.biography, as a string or { value }
 */
export function biographyOf(actor) {
  const d = actor?.system?.details ?? {};
  const bio = d.biography ?? actor?.system?.biography;
  const parts = [];
  if (typeof bio === "string") parts.push(prose(bio));
  else if (bio && typeof bio === "object") {
    if (typeof bio.value === "string" || typeof bio.public === "string") parts.push(prose(bio.value), prose(bio.public));
    else {
      for (const [key, v] of Object.entries(bio)) {
        const t = prose(v);
        if (t) parts.push(`${label(key)}: ${t}`);
      }
    }
  }
  if (!parts.some(Boolean)) parts.push(prose(typeof d.publicNotes === "string" ? d.publicNotes : d.publicNotes?.value));
  const full = [...new Set(parts.filter(Boolean))].join("\n\n");
  if (full.length <= BIOGRAPHY_LIMIT) return full || null;
  const cut = full.slice(0, BIOGRAPHY_LIMIT - 1);
  const at = Math.max(cut.lastIndexOf("\n\n"), cut.lastIndexOf(" "));
  return `${(at > BIOGRAPHY_LIMIT / 2 ? cut.slice(0, at) : cut).trimEnd()}…`;
}

/** The actor's portrait as Foundry stores it (a path in its data folder, or a URL); never an inline `data:` image. */
export function portraitOf(actor) {
  const img = typeof actor?.img === "string" ? actor.img.trim() : "";
  return img && !img.startsWith("data:") && img.length <= 2000 ? img : null;
}

/**
 * @returns {{ classes: { name: string, level: number | null }[], level: number | null,
 *   race: string | null, gender: string | null, age: string | null, height: string | null,
 *   weight: string | null, hpMax: number | null, biography: string | null }}
 */
export function actorDetails(actor) {
  const items = [...(actor?.items ?? [])];
  const classItems = items.filter((i) => i?.type === "class" && i.system?.subType !== "racial");
  const classes = classItems.map((i) => ({
    name: String(i.name ?? "").trim(),
    level: num(i.system?.level) ?? num(i.system?.levels),
    mythic: i.system?.subType === "mythic",
  })).filter((c) => c.name);

  const sys = actor?.system?.details?.level;
  const summed = classes.filter((c) => !c.mythic && c.level !== null).reduce((n, c) => n + c.level, 0);
  const level = num(sys?.value) ?? num(sys) ?? num(actor?.level) ?? (summed || null);
  // A single class without its own level (pf2e) takes the character's level.
  if (classes.length === 1 && classes[0].level === null && !classes[0].mythic) classes[0].level = level;

  const d = actor?.system?.details ?? {};
  const hp = actor?.system?.attributes?.hp;
  return {
    classes: classes.map((c) => ({ name: c.mythic ? `${c.name} (mythic tier)` : c.name, level: c.level })),
    level,
    race: raceOf(actor, items),
    gender: text(d.gender) ?? text(d.sex),
    age: text(d.age),
    height: text(d.height),
    weight: text(d.weight),
    hpMax: num(hp?.max) ?? (typeof hp?.max === "string" && hp.max.trim() ? num(Number(hp.max)) : null),
    biography: biographyOf(actor),
  };
}

/** Actors whose details are worth sending: player characters and NPCs, not traps, vehicles or loot. */
export function hasDetails(actor) {
  return actor?.type === "character" || actor?.type === "npc" || Boolean(actor?.hasPlayerOwner);
}

/** Does this item change affect an actor's class, level or race (so the roster needs a resync)? */
export function isDetailItem(item) {
  return (item?.type === "class" || RACE_TYPES.has(item?.type)) && item.parent?.documentName === "Actor";
}

/** Does this actor update touch a synced detail (name, portrait, level, race, gender, age, height, weight, biography, max HP)? */
export function changesDetails(changes) {
  return Boolean(changes) && ("name" in changes || "img" in changes || changes.system?.details !== undefined ||
    changes.system?.biography !== undefined || changes.system?.attributes?.hp?.max !== undefined);
}

/** Largest portrait uploaded, in bytes (the bot refuses more). */
export const AVATAR_MAX_BYTES = 8 * 1024 * 1024;

const IMAGE_TYPES = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif", avif: "image/avif", svg: "image/svg+xml" };

/** The image type to upload a portrait as: what the server said, else by file extension; null when it isn't an image the bot keeps. */
export function imageType(contentType, img) {
  const given = String(contentType ?? "").split(";")[0].trim().toLowerCase();
  if (Object.values(IMAGE_TYPES).includes(given)) return given;
  const ext = /\.([a-z0-9]+)(?:[?#].*)?$/i.exec(String(img ?? ""))?.[1]?.toLowerCase();
  return IMAGE_TYPES[ext] ?? null;
}
