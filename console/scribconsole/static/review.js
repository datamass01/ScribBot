// Review before Foundry: a session's summary as Foundry's journal will show it, built with
// the Foundry module's own journal.js, beside an editor. The summary shown is the
// summarize-session skill's write-up (the bot calls it the story); the bot's older structured
// summary isn't offered, though its editor below is kept for now. Corrections are saved to the bot; the LLM
// can be asked to revise the summary with feedback; approving sends it to Foundry. Everything goes
// through the bot's /admin review routes (bot/src/api/admin.ts), which check what was approved.
import { buildJournalPages, buildStoryPages } from "/static/foundry/journal.js";
import { api, attempt, confirmDialog, esc, pill, toast, when } from "./util.js";

const POLL_MS = 3000;

/** The summary's sections in the order Foundry's pages show them, and how each item is edited. */
const SECTIONS = [
  { key: "recap", label: "Recap", page: "Recap", kind: "markdown", hint: "Markdown: blank lines between paragraphs, **bold**, *italics*, - lists." },
  { key: "scenes", label: "Scenes", page: "Scenes", add: "Add a scene",
    fields: [["title", "Title", "text"], ["location", "Location", "text?"], ["summary", "What happened", "area"]],
    blank: () => ({ title: "", location: null, summary: "" }) },
  { key: "combats", label: "Combats", page: "Combats", add: "Add a combat",
    fields: [["name", "Name", "text"], ["location", "Location", "text?"], ["participants", "Party (comma-separated)", "list"],
      ["enemies", "Enemies (comma-separated)", "list"], ["rounds", "Rounds", "number?"], ["keyMoments", "Key moments (one per line)", "lines"],
      ["outcome", "Outcome", "area"]],
    blank: () => ({ name: "", location: null, participants: [], enemies: [], rounds: null, keyMoments: [], outcome: "" }) },
  { key: "quotes", label: "Quotes", page: "Quotes", add: "Add a quote",
    fields: [["character", "Character", "text"], ["t", "Time (HH:MM:SS)", "time"], ["text", "Words, as spoken", "area"], ["context", "Context", "text"]],
    blank: () => ({ t: "00:00:00", character: "", text: "", context: "", seconds: 0, verified: false }) },
  { key: "characterHighlights", label: "Characters", page: "Characters", add: "Add a character",
    fields: [["character", "Character", "text"], ["highlights", "Highlights (one per line)", "lines"]],
    blank: () => ({ character: "", highlights: [] }) },
  { key: "npcs", label: "NPCs", page: "NPCs, Loot & Threads", add: "Add an NPC",
    fields: [["name", "Name", "text"], ["description", "Who they are, what they did", "area"]], blank: () => ({ name: "", description: "" }) },
  { key: "loot", label: "Loot", page: "NPCs, Loot & Threads", add: "Add an item",
    fields: [["item", "Item", "text"], ["recipient", "Taken by", "text?"]], blank: () => ({ item: "", recipient: null }) },
  { key: "hooks", label: "Open threads", page: "NPCs, Loot & Threads", kind: "lines", hint: "One per line." },
];

const clone = (v) => JSON.parse(JSON.stringify(v));
const secondsOf = (t) => {
  const m = String(t ?? "").trim().match(/^(?:(\d+):)?(\d{1,2}):(\d{2})$/);
  return m ? Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + Number(m[3]) : 0;
};

/** A stand-in for each story image: Foundry gets the real one when the story is imported. */
function placeholderImages(names) {
  const out = {};
  for (const name of names) {
    const label = name.replace(/[<>&"']/g, "");
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="120"><rect width="100%" height="100%" fill="#d9cfb8"/>` +
      `<text x="50%" y="50%" font-family="sans-serif" font-size="16" fill="#5b4a2f" text-anchor="middle" dominant-baseline="middle">🖼 ${label}: copied into Foundry on import</text></svg>`;
    out[name] = `data:image/svg+xml,${encodeURIComponent(svg)}`;
  }
  return out;
}

/** Foundry renders @UUID[Actor.id]{Name} as a content link; so does the preview. */
const contentLinks = (html) => html.replace(/@UUID\[Actor\.[^\]]+\]\{([^}]*)\}/g, '<a class="content-link" title="Opens the actor sheet in Foundry">$1</a>');

let state = null;

/**
 * Opens the review for a session in `el` (the Sessions tab hides its list meanwhile).
 * `onClose(changed)` is called when it's closed.
 */
export async function openReview(el, sessionId, kind, { onClose, onDiscord } = {}) {
  if (state?.sessionId === sessionId && state.el === el) { el.hidden = false; return; } // already open (a reload of the route)
  state = { el, sessionId, kind, onClose, onDiscord, data: null, draft: null, dirty: false, page: 0, poll: null, saving: false, images: {}, mode: "edit" };
  el.hidden = false;
  el.innerHTML = `<div class="muted">Loading…</div>`;
  el.onclick = onClick;
  el.oninput = onInput;
  el.onchange = onInput;
  window.scrollTo(0, 0);
  await load();
}

/**
 * Closes the review. `silent`: the page is already going elsewhere (the route changed), so
 * `onClose` isn't called to navigate again.
 */
export function closeReview(changed = false, { silent = false } = {}) {
  if (!state) return;
  clearTimeout(state.poll);
  const { el, onClose } = state;
  state = null;
  el.hidden = true;
  el.innerHTML = "";
  if (!silent) onClose?.(changed);
}

/** Unsaved edits in the review (leaving asks first; closing the browser tab warns). */
export const reviewDirty = () => Boolean(state?.dirty);
window.addEventListener("beforeunload", (e) => {
  if (state?.dirty) e.preventDefault();
});

/** Leaving with unsaved edits asks first. */
export async function confirmLeave() {
  if (!state?.dirty) return true;
  return confirmDialog("Discard your changes?", "<p>Your edits haven't been saved.</p>", { ok: "Discard", danger: true });
}

async function load({ keepDraft = false } = {}) {
  const s = state;
  let data;
  try {
    data = await api("GET", `/api/admin/sessions/${encodeURIComponent(s.sessionId)}/review`);
  } catch (err) {
    s.el.innerHTML = `<div class="notice err">${esc(err.message)}</div><div class="row"><button data-r="close">← Back to the session</button></div>`;
    return;
  }
  if (state !== s) return;
  s.data = data;
  s.images = {}; // the story may have a new banner since
  s.kind = "story";
  if (!keepDraft || !s.dirty) {
    s.draft = s.kind === "summary" ? clone(data.summary?.file.summary ?? null) : data.story?.file.markdown ?? "";
    s.dirty = false;
  }
  render();
  clearTimeout(s.poll);
  if (data.busy) s.poll = setTimeout(() => state === s && load({ keepDraft: true }), POLL_MS);
}

// ---------- rendering

function render() {
  const s = state;
  const d = s.data;
  const item = d[s.kind];
  const number = d.session.number;
  const tabs = d.story ? `<button data-r="kind" data-kind="story" aria-pressed="true">Summary ${stateBadge(d.story)}</button>` : "";
  s.el.innerHTML = `
    <div class="card-head">
      <button data-r="close">← Session ${number}</button>
      <h2>Review session ${number}${d.session.title ? ` · ${esc(d.session.title)}` : ""}</h2>
      <span class="spacer"></span>
      <div class="seg review-mode" role="group" aria-label="Show">
        <button data-r="mode" data-mode="edit" aria-pressed="${s.mode === "edit"}">Edit</button>
        <button data-r="mode" data-mode="preview" aria-pressed="${s.mode === "preview"}">Preview</button></div>
      <div class="seg" role="group" aria-label="What to review" hidden>${tabs}</div>
    </div>
    ${!item ? `<div class="notice warn">Session ${number} has nothing to review yet.</div>` : `
    ${banner(d, item)}
    <div class="review-grid mode-${s.mode}">
      <div class="review-edit">
        <div class="review-pane-head"><h3>Edit</h3><span class="spacer"></span><span class="muted small" id="r-dirty"></span></div>
        <div id="r-editor">${s.kind === "summary" ? summaryEditor() : storyEditor()}</div>
      </div>
      <div class="review-preview">
        <div class="review-pane-head"><h3>As it will look in Foundry</h3></div>
        <div id="r-preview"></div>
      </div>
    </div>
    <div class="review-actions" id="r-actions"></div>
    ${s.kind === "summary" ? reviseBox(item) : ""}`}`;
  if (item) {
    renderPreview();
    renderActions();
  }
}

function stateBadge(item) {
  if (!item) return "";
  if (item.approved) return `<span class="ok-text small">✓</span>`;
  return `<span class="warn-text small">●</span>`;
}

function postedSinceApproval(data, kind) {
  const sent = data.session[`${kind}SentAt`];
  return Boolean(sent && (!data.required || (data[kind].approved && sent >= data[kind].approvedAt)));
}

function banner(d, item) {
  const what = state.kind;
  const out = [];
  if (d.busy) out.push(`<div class="notice info">ScribBot is revising this summary. The new version will appear here automatically.</div>`);
  else if (d.session.error && /^Revising/.test(d.session.error)) out.push(`<div class="notice err">${esc(d.session.error)}</div>`);
  if (!d.required) out.push(`<div class="notice">Approval is optional. Choose Post to Foundry when you're ready to share.</div>`);
  else if (item.approved) out.push(`<div class="notice ok">Approved ${esc(when(item.approvedAt))}. ${postedSinceApproval(d, what) ? "See the session page for delivery status." : "Choose Post to Foundry to send this version."}</div>`);
  else out.push(`<div class="notice warn">${item.changedSinceApproval ? "This summary changed after approval. " : ""}<strong>Approve only</strong> saves your approval without sending. <strong>Approve and post to Foundry</strong> also sends the summary now.</div>`);
  if (what === "story" && item.file.problem) out.push(`<div class="notice err">${esc(item.file.problem)}</div>`);
  return out.join("");
}

// ---------- the summary editor

function field(path, label, type, value) {
  const attr = `data-path="${esc(path)}" data-type="${type}"`;
  const v = value ?? "";
  if (type === "area") return `<label class="field"><span>${esc(label)}</span><textarea class="prose" rows="3" ${attr}>${esc(v)}</textarea></label>`;
  if (type === "lines") return `<label class="field"><span>${esc(label)}</span><textarea class="prose" rows="3" ${attr}>${esc((value ?? []).join("\n"))}</textarea></label>`;
  if (type === "list") return `<label class="field"><span>${esc(label)}</span><input ${attr} value="${esc((value ?? []).join(", "))}"></label>`;
  if (type === "number?") return `<label class="field"><span>${esc(label)}</span><input type="number" min="0" step="1" ${attr} value="${esc(v)}"></label>`;
  if (type === "time") return `<label class="field"><span>${esc(label)}</span><input ${attr} value="${esc(v)}" pattern="(\\d+:)?\\d{1,2}:\\d{2}" placeholder="01:23:45"></label>`;
  return `<label class="field"><span>${esc(label)}${type === "text?" ? ' <small>(optional)</small>' : ""}</span><input ${attr} value="${esc(v)}"></label>`;
}

function summaryEditor() {
  const d = state.draft;
  const name = `Session ${state.data.session.number}: `;
  const head = `<details open class="review-section"><summary>Journal entry</summary>
    <label class="field"><span>Title</span><div class="row"><span class="muted">${esc(name)}</span><input style="flex:1" data-path="title" data-type="text" value="${esc(d.title)}" maxlength="200"></div></label>
  </details>`;
  return head + SECTIONS.map((sec) => {
    const value = d[sec.key];
    let body;
    if (sec.kind === "markdown") {
      body = `<textarea class="prose" rows="10" data-path="${sec.key}" data-type="area">${esc(value)}</textarea><small class="muted">${esc(sec.hint)}</small>`;
    } else if (sec.kind === "lines") {
      body = `<textarea class="prose" rows="4" data-path="${sec.key}" data-type="lines">${esc(value.join("\n"))}</textarea><small class="muted">${esc(sec.hint)}</small>`;
    } else {
      body = value.map((it, i) => `<fieldset class="review-item">
          <legend>${esc(sec.label.replace(/s$/, ""))} ${i + 1}${sec.key === "quotes" ? quoteTag(it) : ""}
            <button type="button" class="link danger" data-r="remove" data-key="${sec.key}" data-i="${i}">Remove</button></legend>
          ${sec.fields.map(([k, label, type]) => field(`${sec.key}.${i}.${k}`, label, type, it[k])).join("")}
        </fieldset>`).join("") +
        `<button type="button" data-r="add" data-key="${sec.key}">+ ${esc(sec.add)}</button>`;
    }
    const count = Array.isArray(value) ? ` <span class="muted small">(${value.length})</span>` : "";
    return `<details class="review-section" ${sec.kind === "markdown" ? "open" : ""} data-section="${sec.key}">
      <summary>${esc(sec.label)}${count}</summary>${body}</details>`;
  }).join("");
}

function quoteTag(q) {
  return q.verified
    ? ` <span class="ok-text small" title="Found in the transcript">verified</span>`
    : ` <span class="warn-text small" title="Not found in the transcript: kept because a person added or changed it">not in transcript</span>`;
}

function storyEditor() {
  return `<p class="muted small" style="margin-top:0">Start a heading with <code>## </code> to create a journal page.</p>
    <textarea class="story-md" data-path="markdown" data-type="story" spellcheck="true">${esc(state.draft)}</textarea>`;
}

function reviseBox(item) {
  const revisions = item.file.revisions ?? [];
  const history = revisions.length
    ? `<details><summary class="muted small">Asked before (${revisions.length})</summary><ul class="small">${revisions.map((r) =>
        `<li><span class="muted">${esc(when(r.at))} · ${esc(r.model)}:</span> ${esc(r.feedback)}</li>`).join("")}</ul></details>` : "";
  const busy = state.data.busy;
  return `<section class="review-revise">
    <h3>Request changes</h3>
    <p class="muted small">Say what's wrong, as you would to a person: “The innkeeper is Brannoc, not Brandon”, “Elara cast the sleep spell, not Thorin”,
      “Leave out the scene about snacks”. ScribBot rewrites the summary from its notes and the current text, your edits included, and changes only what you asked.
      Earlier requests are sent along so they aren't undone. Review the new version before posting.</p>
    <textarea id="r-feedback" class="prose" rows="3" maxlength="4000" placeholder="What should be corrected?" ${busy ? "disabled" : ""}></textarea>
    <div class="row"><button data-r="revise" ${busy ? "disabled" : ""}>${busy ? "Revising…" : "Revise summary"}</button>
      <span class="muted small">Uses your AI service in Settings → Summaries. This may take a few minutes.</span></div>
    ${history}
  </section>`;
}

// ---------- preview

function previewPages() {
  const s = state;
  const d = s.data;
  if (s.kind === "summary") {
    const file = d.summary.file;
    const summary = { ...s.draft, quotes: s.draft.quotes.map((q) => ({ ...q, seconds: secondsOf(q.t) })) };
    return {
      name: `Session ${file.sessionNumber}: ${summary.title}`,
      pages: buildJournalPages({ ...file, summary }, null, d.actors),
      note: "Plus a Transcript page when “Include transcript” is on in Foundry's module settings.",
    };
  }
  const story = d.story.file;
  const title = s.draft.match(/^#\s+(.+)$/m)?.[1]?.trim() ?? "Session summary";
  const assets = [...s.draft.matchAll(/!\[[^\]\n]*\]\(\s*<?([^)\s>]+)>?\s*\)/g)].map((m) => m[1]);
  fetchImages(assets);
  const real = Object.fromEntries(assets.filter((n) => s.images[n]).map((n) => [n, s.images[n]]));
  const missing = assets.filter((n) => !s.images[n]);
  return {
    name: title,
    pages: buildStoryPages({ ...story, markdown: s.draft }, d.actors, { ...placeholderImages(missing), ...real }),
    note: missing.length ? "A picture that isn't saved next to the story yet is shown as a placeholder." : "",
  };
}

/** Loads each picture the story shows from the bot once (null: not there), then draws the preview again. */
function fetchImages(names) {
  const s = state;
  for (const name of names) {
    if (name in s.images) continue;
    s.images[name] = null;
    api("GET", `/api/admin/sessions/${encodeURIComponent(s.sessionId)}/story/assets/${encodeURIComponent(name)}`)
      .then((r) => { if (state === s && r?.dataUrl) { s.images[name] = r.dataUrl; renderPreview(); } })
      .catch(() => {});
  }
}

function renderPreview() {
  const s = state;
  const box = s.el.querySelector("#r-preview");
  if (!box) return;
  let built;
  try {
    built = previewPages();
  } catch (err) {
    box.innerHTML = `<div class="notice err">The preview couldn't be built: ${esc(err.message)}</div>`;
    return;
  }
  const { name, pages, note } = built;
  s.page = Math.min(s.page, Math.max(pages.length - 1, 0));
  const page = pages[s.page];
  box.innerHTML = `<div class="fvtt-journal">
      <div class="fvtt-titlebar"><span>📖</span><span class="fvtt-title">${esc(name)}</span></div>
      <div class="fvtt-body">
        <nav class="fvtt-toc" aria-label="Pages">${pages.map((p, i) =>
          `<button data-r="page" data-i="${i}" aria-current="${i === s.page}"><span class="n">${i + 1}</span>${esc(p.name)}</button>`).join("") || `<span class="muted">No pages</span>`}</nav>
        <article class="fvtt-page">${page ? `<h1 class="fvtt-page-title">${esc(page.name)}</h1>${contentLinks(page.text.content)}` : `<p class="muted">Nothing to show: every section is empty.</p>`}</article>
      </div>
    </div>
    ${note ? `<p class="muted small">${esc(note)}</p>` : ""}`;
}

function renderActions() {
  const s = state;
  const box = s.el.querySelector("#r-actions");
  if (!box) return;
  const item = s.data[s.kind];
  const busy = s.data.busy;
  const why = busy ? "Wait for the revision to finish." : s.dirty ? "Save your changes before approving or posting." : "";
  const approveLabel = s.data.required && !item.approved ? "Approve and post to Foundry"
    : postedSinceApproval(s.data, s.kind) ? "Post to Foundry again" : "Post to Foundry";
  box.innerHTML = `
    <button data-r="save" ${!s.dirty || busy ? "disabled" : ""}>Save changes</button>
    <button data-r="discard" ${!s.dirty ? "disabled" : ""}>Discard changes</button>
    <button data-r="discord" ${s.dirty ? "disabled" : ""} title="${s.dirty ? "Save your changes first." : "Post this to a Discord channel through the bot. Never automatic."}">Post to Discord…</button>
    <span class="spacer"></span>
    ${item.approved || !s.data.required ? "" : `<button data-r="approve-only" ${why ? "disabled" : ""} title="${esc(why || "Approve without sending it now; post it later from the session's page.")}">Approve only</button>`}
    <button class="primary" data-r="approve" ${why ? "disabled" : ""} title="${esc(why)}">${approveLabel}</button>`;
  const dirty = s.el.querySelector("#r-dirty");
  if (dirty) dirty.textContent = s.dirty ? "Unsaved changes" : "";
}

// ---------- editing

function setPath(obj, path, value) {
  const keys = path.split(".");
  let o = obj;
  for (const k of keys.slice(0, -1)) o = o[/^\d+$/.test(k) ? Number(k) : k];
  o[keys.at(-1)] = value;
}

function readInput(el) {
  const v = el.value;
  switch (el.dataset.type) {
    case "text?": return v.trim() ? v : null;
    case "number?": return v.trim() === "" ? null : Math.max(0, Math.round(Number(v)) || 0);
    case "list": return v.split(",").map((x) => x.trim()).filter(Boolean);
    case "lines": return v.split("\n").map((x) => x.trim()).filter(Boolean);
    default: return v;
  }
}

let previewTimer = null;
function onInput(e) {
  const el = e.target.closest("[data-path]");
  if (!el || !state) return;
  if (el.dataset.type === "story") state.draft = el.value;
  else setPath(state.draft, el.dataset.path, readInput(el));
  if (!state.dirty) {
    state.dirty = true;
    renderActions();
  }
  clearTimeout(previewTimer);
  previewTimer = setTimeout(() => state && renderPreview(), 150);
}

/** Re-renders the editor, keeping which sections are open and where the page is scrolled. */
function rerenderEditor() {
  const ed = state.el.querySelector("#r-editor");
  const open = new Set([...ed.querySelectorAll("details[open][data-section]")].map((x) => x.dataset.section));
  ed.innerHTML = summaryEditor();
  for (const det of ed.querySelectorAll("details[data-section]")) det.open = open.has(det.dataset.section);
  renderPreview();
  renderActions();
}

async function onClick(e) {
  const btn = e.target.closest("[data-r]");
  if (!btn || !state) return;
  const s = state;
  switch (btn.dataset.r) {
    case "close":
      if (await confirmLeave()) closeReview(true);
      return;
    case "kind":
      if (btn.dataset.kind === s.kind || !(await confirmLeave())) return;
      s.kind = btn.dataset.kind;
      s.page = 0;
      s.dirty = false;
      s.draft = s.kind === "summary" ? clone(s.data.summary.file.summary) : s.data.story.file.markdown;
      return render();
    case "page":
      s.page = Number(btn.dataset.i);
      return renderPreview();
    case "mode": {
      // Narrow screens show one pane at a time. Only a class changes, so the draft, the cursor and
      // the scroll position in the editor stay as they were.
      s.mode = btn.dataset.mode;
      const grid = s.el.querySelector(".review-grid");
      grid?.classList.remove("mode-edit", "mode-preview");
      grid?.classList.add(`mode-${s.mode}`);
      for (const b of s.el.querySelectorAll("[data-r=mode]")) b.setAttribute("aria-pressed", String(b.dataset.mode === s.mode));
      if (s.mode === "preview") renderPreview();
      return;
    }
    case "add": {
      const sec = SECTIONS.find((x) => x.key === btn.dataset.key);
      s.draft[sec.key].push(sec.blank());
      s.dirty = true;
      rerenderEditor();
      s.el.querySelector(`details[data-section="${sec.key}"]`).open = true;
      return;
    }
    case "remove":
      s.draft[btn.dataset.key].splice(Number(btn.dataset.i), 1);
      s.dirty = true;
      return rerenderEditor();
    case "discard":
      s.draft = s.kind === "summary" ? clone(s.data.summary.file.summary) : s.data.story.file.markdown;
      s.dirty = false;
      return render();
    case "save":
      return save();
    case "approve":
    case "approve-only":
      return approve(btn.dataset.r === "approve");
    case "revise":
      return revise();
    case "discord":
      return s.onDiscord?.(s.kind);
  }
}

async function save() {
  const s = state;
  if (s.saving) return false;
  const form = s.el.querySelector("#r-editor");
  for (const input of form.querySelectorAll("input")) if (!input.reportValidity()) return false;
  s.saving = true;
  const item = s.data[s.kind];
  const body = s.kind === "summary" ? { summary: s.draft, hash: item.hash } : { markdown: s.draft, hash: item.hash };
  const r = await attempt(() => api("PUT", `/api/admin/sessions/${encodeURIComponent(s.sessionId)}/${s.kind}`, body), "Saved.");
  s.saving = false;
  if (!r || state !== s) return false;
  s.data = r;
  s.draft = s.kind === "summary" ? clone(r.summary.file.summary) : r.story.file.markdown;
  s.dirty = false;
  render();
  return true;
}

async function approve(post) {
  const s = state;
  const item = s.data[s.kind];
  const r = await attempt(() => api("POST", `/api/admin/sessions/${encodeURIComponent(s.sessionId)}/${s.kind}/approve`, { hash: item.hash, post }));
  if (state !== s) return;
  if (!r) return load(); // changed meanwhile (the message says so): show what's there now
  if (!post) toast(`Approved without sending. Choose Post to Foundry on the session page when ready.`, "ok");
  else if (r.foundryConnected) toast(`Sent “${r.title}” to Foundry. The session's page shows when Foundry confirms the journal entry.`, "ok");
  else toast(`Waiting for Foundry to confirm “${r.title}”. Open the world as GM to check the journal.`, "ok");
  closeReview(true);
}

async function revise() {
  const s = state;
  const box = s.el.querySelector("#r-feedback");
  const feedback = box.value.trim();
  if (!feedback) return toast("Say what to correct first.", "err");
  // The LLM starts from the saved summary: save edits first, so they're part of it.
  if (s.dirty && !(await save())) return;
  const r = await attempt(() => api("POST", `/api/admin/sessions/${encodeURIComponent(s.sessionId)}/summary/revise`, { feedback }),
    "Revision started. The new version will appear here automatically.");
  if (!r || state !== s) return;
  await load();
}

// ---------- reading: the summary as Foundry shows it, without the editor (the session's page)

/**
 * Shows the session's summary in `el` as Foundry's journal will, read-only, with its pages. Resolves
 * false when there's no summary to show.
 */
export async function renderReader(el, sessionId) {
  let d;
  try {
    d = await api("GET", `/api/admin/sessions/${encodeURIComponent(sessionId)}/review`);
  } catch (err) {
    el.innerHTML = `<p class="muted">${esc(err.message)}</p>`;
    return false;
  }
  if (!d.story) {
    el.innerHTML = `<p class="muted">No summary yet.</p>`;
    return false;
  }
  const story = d.story.file;
  const images = {};
  let page = 0;
  const draw = () => {
    const assets = [...story.markdown.matchAll(/!\[[^\]\n]*\]\(\s*<?([^)\s>]+)>?\s*\)/g)].map((m) => m[1]);
    const missing = assets.filter((n) => !images[n]);
    let pages;
    try {
      pages = buildStoryPages(story, d.actors, { ...placeholderImages(missing), ...images });
    } catch (err) {
      el.innerHTML = `<div class="notice err">The summary couldn't be shown: ${esc(err.message)}</div>`;
      return;
    }
    page = Math.min(page, Math.max(pages.length - 1, 0));
    const p = pages[page];
    const title = story.markdown.match(/^#\s+(.+)$/m)?.[1]?.trim() ?? "Session summary";
    el.innerHTML = `<div class="fvtt-journal reader">
        <div class="fvtt-titlebar"><span>📖</span><span class="fvtt-title">${esc(title)}</span></div>
        <div class="fvtt-body">
          <nav class="fvtt-toc" aria-label="Summary pages">${pages.map((x, i) =>
            `<button data-page="${i}" aria-current="${i === page}"><span class="n">${i + 1}</span>${esc(x.name)}</button>`).join("")}</nav>
          <article class="fvtt-page" tabindex="0">${p ? `<h1 class="fvtt-page-title">${esc(p.name)}</h1>${contentLinks(p.text.content)}` : `<p class="muted">Empty.</p>`}</article>
        </div></div>`;
    for (const name of missing) {
      if (name in images) continue;
      images[name] = null;
      api("GET", `/api/admin/sessions/${encodeURIComponent(sessionId)}/story/assets/${encodeURIComponent(name)}`)
        .then((r) => { if (r?.dataUrl) { images[name] = r.dataUrl; draw(); } })
        .catch(() => {});
    }
  };
  el.onclick = (e) => {
    const b = e.target.closest("[data-page]");
    if (!b) return;
    page = Number(b.dataset.page);
    draw();
    el.querySelector(`[data-page="${page}"]`)?.focus();
  };
  draw();
  return true;
}
