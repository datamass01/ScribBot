// Campaigns: which campaign new recordings go to (the recording campaign; the bot calls it the one
// "being played"), and what each campaign is: its name and Foundry world, who plays which character,
// then its Foundry connection, the world description and glossary, and how its summaries are
// written (the summary prompt, template and image generation prompt).
// Campaign changes go through the bot's /admin API (the same code as the /scrib commands); the
// notes are files the Console writes itself (CAMPAIGN_DIR/<campaign folder>/). Foundry passwords
// never come to the page: only whether one is set.
import { $, api, attempt, confirmDialog, esc, openDialog, pill, toast, when } from "./util.js";

import { vocabularyPanel } from "./vocabulary.js";

let vocabulary = null;
let root = null;
let status = null;
let data = null; // GET /api/admin/campaigns
let selectedId = null; // the campaign shown below the list
let mappings = null; // GET /api/admin/mappings?campaign=<selected>
let loading = false;

const NOTES = {
  context: { card: "notes", file: "context.md", label: "World description", help: "The setting, the party and the story so far. The summarizer reads it with every session of this campaign." },
  glossary: { card: "vocabulary", file: "glossary.md", label: "Additional vocabulary", help: "Optional. Add one name per line, with a note if helpful. For example, “Kael: often heard as Kale”. These names take priority over Foundry suggestions." },
  // How the summary is written (the summarize-session skill reads them; see its layout.py).
  "summary-prompt": { card: "writing", file: "summary-prompt.md", label: "Summary prompt", spell: true,
    help: "The instructions the writing model gets with each session's evidence pack: voice, what to leave out, how to tell battles and magic. It starts as ScribBot's own prompt." },
  "summary-template": { card: "writing", file: "summary-template.md", label: "Summary template",
    help: "The summary's skeleton. Each “## ” heading is a section, kept in this order, and each <note> tells the writer what goes there. A “---” line separates the story from the table notes. Placeholders: {{BYLINE}}, {{CHARACTER_TABLE}} (the roster from Foundry, needed under “## Characters in Session”), {{DEEDS}} and {{SUMMARY_MAX_CHARS}}. ScribBot checks the sections it knows (High level summary, Characters and NPCs in Session, Objectives Completed) only when the template has them. <!-- comments --> are notes to yourself and are left out." },
  "image-prompt": { card: "writing", file: "image-prompt.md", label: "Image generation prompt", spell: true,
    help: "The prompt for a banner picture for each summary. Once a summary passes its check, ScribBot fills in {{TITLE}}, {{SUMMARY}} and {{CHARACTERS}} (each character's race, gender and class, and how they look, condensed from the biography on their Foundry sheet) and saves it next to the summary as story/image-prompt.md, ready for an image generator. Save the picture as banner.png beside it to show it in Foundry." },
};
const CARDS = {
  vocabulary: { id: "cp-vocabulary", title: "Campaign vocabulary", when: "Applies to new transcripts and summaries" },
  notes: { id: "cp-notes", title: "Campaign background", when: "used from the next recording or summary on" },
  writing: { id: "cp-writing", when: "Applies to future summaries. Work already in progress keeps its sections." },
};

const sections = {
  detail: "Overview", mappings: "Players & characters", foundry: "Foundry",
  notes: "World notes", vocabulary: "Vocabulary", writing: "Summary writing",
};
let section = "detail";
let writingField = "summary-prompt";
let loadId = 0;
const href = (id, part = "detail") => `#campaigns?c=${id}&section=${part}`;
const dirty = (el) => [...el.querySelectorAll("input:not([type=search]), textarea")].some(f => f.value !== f.defaultValue);

export async function beforeLeave(route) {
  if (route.tab === "campaign" && (!route.params.c || route.params.c === String(selectedId))) return true;
  return !dirty(root) || confirmDialog("Discard unsaved campaign edits?",
    "<p>Changing campaigns or leaving this page will discard your unsaved changes.</p>", { ok: "Discard", danger: true });
}

export function show(el, s, route) {
  root = el;
  status = s;
  const id = route.params.c ? Number(route.params.c) : selectedId;
  section = Object.hasOwn(sections, route.params.section) ? route.params.section : "detail";
  if (!root.dataset.ready) {
    root.innerHTML = `
      <aside class="card" id="cp-list" aria-label="Campaigns">Loading campaigns…</aside>
      <div class="cp-workspace" hidden>
        <div id="cp-header"></div>
        ${Object.keys(sections).map(key => `<section class="card" id="cp-${key}" hidden></section>`).join("")}
      </div>`;
    root.dataset.ready = "1";
    root.addEventListener("click", onClick);
    root.addEventListener("submit", (e) => { e.preventDefault(); save(e.target.id); });
    root.addEventListener("input", markEdits);
    window.addEventListener("beforeunload", e => {
      if (!root.hidden && dirty(root)) e.preventDefault();
    });
  }
  if (current() && id === selectedId && !root.querySelector(".cp-workspace").hidden) {
    showSection();
    for (const link of $("cp-list").querySelectorAll("nav a")) {
      link.href = href(link.dataset.campaign, section);
    }
  } else {
    hide();
    load(true, id);
  }
}

export function hide() {
  loadId++;
  root.querySelector(".cp-workspace").hidden = true;
  // Discard confirmed edits, including any password typed into the connection form.
  for (const key of Object.keys(sections)) $("cp-" + key).replaceChildren();
}

function markEdits() {
  for (const link of root.querySelectorAll('[data-section], [data-act="writing-file"]')) {
    const field = link.dataset.section ? "cp-" + link.dataset.section : "cp-field-" + link.dataset.name;
    const changed = dirty($(field));
    link.classList.toggle("edited", changed);
    link.title = changed ? "Unsaved changes" : "";
    link.setAttribute("aria-label", link.textContent + (changed ? ", unsaved changes" : ""));
  }
}

function showSection() {
  // Make Back return to this campaign even when the user entered through the main tab.
  const target = href(selectedId, section);
  if (location.hash !== target) location.replace(target);
  for (const key of Object.keys(sections)) $("cp-" + key).hidden = key !== section;
  for (const link of root.querySelectorAll("[data-section]")) {
    if (link.dataset.section === section) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  window.scrollTo(0, 0);
}

export function update(s) {
  const lastSync = status?.foundry?.lastRosterAt;
  const before = status?.campaign?.id;
  status = s;
  if (!root || root.hidden) return;
  if (lastSync !== s.foundry?.lastRosterAt) vocabulary?.refresh();
  // The bot can change the campaign being played by itself (a roster sync claims a world).
  if (s.campaign?.id !== before && !loading) load(false);
}

const playing = () => data?.campaigns.find((c) => c.isDefault) ?? null;
const current = () => data?.campaigns.find((c) => c.id === selectedId) ?? null;

async function load(full = true, id = selectedId) {
  const request = ++loadId;
  loading = true;
  try {
    const result = await api("GET", "/api/admin/campaigns");
    if (request !== loadId) return;
    data = result;
  } catch (err) {
    if (request === loadId) $("cp-list").innerHTML = `<p class="error-text">${esc(err.message)}</p><button data-act="retry">Retry</button>`;
    return;
  } finally {
    if (request === loadId) loading = false;
  }
  const previousWorld = vocabulary?.world;
  const campaigns = data.campaigns.filter(c => !c.unassigned || c.sessions);
  const next = campaigns.find(c => c.id === id) ?? campaigns.find(c => c.isDefault) ?? campaigns[0];
  full ||= selectedId !== next?.id;
  selectedId = next?.id ?? null;
  renderList(campaigns);
  root.querySelector(".cp-workspace").hidden = !next;
  if (!next) return;
  if (full) vocabulary = null;
  else if (vocabulary && previousWorld !== next.worldId) {
    vocabulary.world = next.worldId;
    vocabulary.refresh();
  }
  renderHeader(next);
  renderDetail(full);
  if (full) {
    writingField = "summary-prompt";
    for (const key of ["mappings", "notes", "vocabulary", "writing"]) $("cp-" + key).textContent = "Loading…";
    showSection();
    loadMappings();
    loadNotes();
  }
  markEdits();
}

function renderList(campaigns) {
  const rows = campaigns.map(c => `
    <a data-campaign="${c.id}" href="${href(c.id, section)}" ${c.id === selectedId ? 'aria-current="true"' : ""}>
      <strong>${esc(c.name)}</strong>
      <span class="small">${c.sessions} session${c.sessions === 1 ? "" : "s"}${c.isDefault ? ' · <b class="ok-text">Recording campaign</b>' : ""}</span>
    </a>`).join("");
  $("cp-list").innerHTML = `
    <div class="card-head"><h2>Campaigns</h2><span class="spacer"></span>
      ${data.readOnly ? "" : '<button data-act="new">+ New</button>'}</div>
    ${data.readOnly ? '<p class="notice warn">Start the bot to manage campaigns. You can still edit notes.</p>' : ""}
    <nav aria-label="Choose a campaign">${rows || '<p>No campaigns yet. Create one or sync a Foundry world.</p>'}</nav>
    <div class="cp-default"><b>New recordings</b>
      <div>${esc(playing()?.name || "No campaign selected")}</div>
      <small class="muted">${data.chosenId == null ? "Automatic · last world synced with Foundry" : "Manually selected"}</small>
      ${data.chosenId != null && !data.readOnly ? '<button class="link small" data-act="auto">Use last synced world instead</button>' : ""}
    </div>`;
}

function renderHeader(c) {
  $("cp-header").innerHTML = `
    <div class="row"><h1>${esc(c.name)}</h1>
      ${c.isDefault ? pill("ok", "Recording campaign") : ""}
      <span class="spacer"></span>
      <a href="#sessions?c=${c.id}">View sessions (${c.sessions})</a>
      ${!data.readOnly && !c.unassigned && (!c.isDefault || data.chosenId == null)
        ? `<button class="primary" data-act="play" data-id="${c.id}">${c.isDefault ? "Keep as recording campaign" : "Use for new recordings"}</button>` : ""}
    </div>
    <nav aria-label="Campaign sections">${Object.entries(sections).map(([key, label]) =>
      `<a data-section="${key}" href="${href(c.id, key)}" ${key === section ? 'aria-current="page"' : ""}>${label}</a>`).join("")}</nav>`;
}

// Campaign identity and Foundry login are saved independently.
function renderDetail(full) {
  const el = $("cp-detail");
  const c = current();
  const ro = data.readOnly;
  const d = data.foundryDefaults || {};
  const dis = ro ? "disabled" : "";
  const locked = c.unassigned ? "disabled" : dis;
  const pwState = c.foundry.passwordSet ? pill("ok", "saved")
    : d.passwordSet ? pill("skip", "using shared password") : pill("warn", "not set");
  if (full || !dirty(el)) el.innerHTML = `<div>
    <div class="card-head"><h2>Campaign details</h2></div>
    <form id="cp-form" class="detail-grid" autocomplete="off">
      <div class="stack">
        <label class="field"><span>Name</span><input name="alias" maxlength="100" value="${esc(c.alias || "")}" placeholder="${esc(c.title || c.folder)}" ${dis}>
          <small>${c.title ? `Foundry calls the world “${esc(c.title)}”. ` : ""}Blank uses the world's title.</small></label>
        <label class="field"><span>Foundry world</span><input name="worldId" maxlength="200" value="${esc(c.worldId || "")}" placeholder="e.g. curse-of-strahd" spellcheck="false" ${locked}>
          <small>Enter the folder name from Foundry’s Data/worlds, or leave blank to link the first world synced while recording to this campaign.
            ${data.rosterWorld ? `Foundry last synced <code>${esc(data.rosterWorld)}</code>.` : ""}</small></label>
        <div class="small muted">Files in <code>${esc(c.folderPath)}</code> · ${c.sessions} session${c.sessions === 1 ? "" : "s"}${c.lastSeenAt ? ` · last synced ${esc(when(c.lastSeenAt))}` : ""}</div>
      </div>
    </form>
    ${ro || c.unassigned ? "" : `<div class="row" style="margin-top:12px"><button class="primary" data-act="save" data-form="cp-form">Save campaign</button>
      ${c.rows === 0 ? '<button class="danger" data-act="delete">Delete campaign…</button>' : ""}</div>`}
    </div>
    <div class="cp-guide"><h2>Set up this campaign</h2>
      ${[
        ["mappings", "Match Discord players to characters and choose the GM."],
        ["foundry", c.foundry.url || "Connect the server that receives journal entries."],
        ["notes", "Describe the setting and the party’s history."],
        ["vocabulary", "Browse Foundry names and add missing terms or corrections."],
        ["writing", "Customize the summary instructions, layout and image prompt."],
      ].map(([key, help]) => `<a href="${href(c.id, key)}"><strong>${sections[key]}</strong><span>${esc(help)}</span></a>`).join("")}
    </div>`;
  if (!full && dirty($("cp-foundry"))) return;
  $("cp-foundry").innerHTML = c.unassigned ? `<div class="card-head"><h2>Foundry connection</h2></div><p class="muted">Not for unassigned recordings.</p>` : `
    <div class="card-head"><h2>Foundry connection</h2></div>
    <form id="cp-foundry-form" class="detail-grid" autocomplete="off">
      <div class="stack">
        <label class="field"><span>Address</span><input name="foundryUrl" maxlength="500" value="${esc(c.foundry.url || "")}" placeholder="https://foundry.example.com" spellcheck="false" ${locked}>
          <small>ScribBot connects here when this campaign is selected for recording. Leave blank to disable the connection. Use a trusted address because pages here can call the bot.</small></label>
        <label class="field"><span>ScribBot's Foundry user</span><input name="foundryUser" autocomplete="username" maxlength="100" value="${esc(c.foundry.user || "")}" placeholder="${esc(d.user ? `blank = ${d.user}` : "ScribBot")}" ${locked}>
          <small>The player ScribBot logs in as; the GM makes it the module's <b>Bridge user</b>.</small></label>
        <div class="field"><span>Password</span>
          <div class="row">${pwState}
            <input name="foundryPassword" type="password" autocomplete="new-password" aria-label="Foundry password" maxlength="500" placeholder="${c.foundry.passwordSet ? "type to replace" : "password"}" ${locked} style="flex:1;min-width:140px">
            ${c.foundry.passwordSet && !ro ? `<button type="button" class="danger" data-act="clear-password">Clear</button>` : ""}</div>
          <small>Kept by the bot, never shown again. ${d.headless === "off" ? "ScribBot doesn't join Foundry itself now (<code>FOUNDRY_HEADLESS=off</code> in Settings)." : ""}</small></div>
      </div>
    </form>
    ${ro ? "" : `<div class="row" style="margin-top:12px"><button class="primary" data-act="save" data-form="cp-foundry-form">Save Foundry connection</button>
      <span class="muted small">Applies at ScribBot's next join; a recording in progress keeps its server until it ends.</span></div>`}`;
}

async function save(formId = "cp-form") {
  const c = current();
  const form = $(formId);
  if (!c || !form) return;
  const f = Object.fromEntries(new FormData(form));
  const body = {};
  const norm = (v) => (v ?? "").trim();
  if (f.alias !== undefined && norm(f.alias) !== (c.alias || "")) body.alias = norm(f.alias) || null;
  if (f.worldId !== undefined && norm(f.worldId) !== (c.worldId || "")) body.worldId = norm(f.worldId) || null;
  if (f.foundryUrl !== undefined && norm(f.foundryUrl) !== (c.foundry.url || "")) body.foundryUrl = norm(f.foundryUrl) || null;
  if (f.foundryUser !== undefined && norm(f.foundryUser) !== (c.foundry.user || "")) body.foundryUser = norm(f.foundryUser) || null;
  if (f.foundryPassword) body.foundryPassword = f.foundryPassword;
  if (!Object.keys(body).length) return toast("Nothing changed.");
  const ok = await attempt(() => api("PATCH", `/api/admin/campaigns/${c.id}`, body), "Campaign saved.");
  if (ok && selectedId === c.id && form.isConnected) {
    for (const field of form.querySelectorAll("input")) {
      if (field.value !== f[field.name]) continue;
      if (field.type === "password") field.value = "";
      field.defaultValue = field.value;
    }
    markEdits();
    load(false);
  }
}

async function newCampaign() {
  const r = await openDialog(`<form><h3>New campaign</h3>
    <label class="field"><span>Name</span><input name="name" maxlength="100" required placeholder="e.g. Curse of Strahd"></label>
    <label class="field"><span>Foundry world (optional)</span><input name="worldId" maxlength="200" spellcheck="false" placeholder="the world's id, e.g. curse-of-strahd">
      <small>Leave blank to have it filled in the first time Foundry syncs while this campaign is the recording campaign.</small></label>
    <label class="check"><input type="checkbox" name="play" value="1" checked> Make it the recording campaign</label>
    <p class="muted small" style="margin:0">The new campaign will open on Overview.</p>
    <div class="actions"><button value="cancel" formnovalidate>Cancel</button><button class="primary" value="ok">Create</button></div></form>`);
  if (!r) return;
  const res = await attempt(() => api("POST", "/api/admin/campaigns", { name: r.data.name.trim(), worldId: r.data.worldId?.trim() || null }),
    (x) => `Campaign “${x.campaign.name}” created.`);
  if (!res) return;
  if (r.data.play) await choose(res.campaign.id, true);
  location.hash = href(res.campaign.id);
}

async function choose(id, quiet = false) {
  const said = (x) => id === null
    ? `Back to automatic${x.playing ? `: now ${x.playing.name}, the world Foundry synced last` : ""}.`
    : `New recordings go to ${x.playing?.name ?? "it"}.${x.note ? ` ${x.note}` : ""}`;
  const res = await attempt(() => api("POST", "/api/admin/campaigns/playing", { campaignId: id }), quiet ? undefined : said);
  if (res && !quiet) load(false);
  return res;
}

async function deleteCampaign(c) {
  const ok = await confirmDialog(`Delete “${c.name}”?`,
    `<p>It has no sessions. Its character mappings go with it; its notes in <code>campaign\\${esc(c.folder)}</code> stay on disk.</p>`,
    { ok: "Delete", danger: true });
  if (!ok) return;
  if (await attempt(() => api("DELETE", `/api/admin/campaigns/${c.id}`), "Campaign deleted.")) {
    selectedId = null;
    location.hash = "#campaigns";
  }
}

// ---------- players and characters (/scrib map, unmap, gm), for the campaign shown

const q = () => `campaign=${encodeURIComponent(current()?.id ?? "")}`;

async function loadMappings() {
  const el = $("cp-mappings");
  const c = current();
  if (!c) return;
  try {
    const result = await api("GET", `/api/admin/mappings?${q()}`);
    if (selectedId !== c.id) return;
    mappings = result;
  } catch (err) {
    if (selectedId !== c.id) return;
    mappings = null;
    el.innerHTML = `<div class="card-head"><h2>Players and characters</h2></div><p class="muted">${esc(err.body?.offline ? "Needs the bot to be running." : err.message)}</p>`;
    return;
  }
  const rowsHtml = mappings.mappings.map((m) => `<tr>
      <td>${m.name ? esc(m.name) : `<span class="muted">${esc(m.discordId)}</span>`}</td>
      <td>${m.isGm ? "<b>GM</b>" : esc(m.character || "–")}${m.foundryUserId ? ` <span class="muted small">(Foundry linked)</span>` : ""}
        ${m.shared ? ` <span class="pill skip" title="Made before campaigns had their own mappings, so it applies in every campaign. Changing it here makes one for this campaign only.">every campaign</span>` : ""}</td>
      <td class="actions-cell">
        <button data-act="map-edit" data-guild="${esc(m.guildId)}" data-discord="${esc(m.discordId)}">Change</button>
        <button data-act="map-gm" data-guild="${esc(m.guildId)}" data-discord="${esc(m.discordId)}" data-value="${!m.isGm}">${m.isGm ? "Not GM" : "Make GM"}</button>
        <button class="danger" data-act="map-remove" data-guild="${esc(m.guildId)}" data-discord="${esc(m.discordId)}" data-shared="${m.shared}">Remove</button></td></tr>`).join("");
  const rosterNote = mappings.rosterMatches ? ""
    : `<div class="notice warn small" style="margin-bottom:8px">The Foundry roster ScribBot has is from the world <code>${esc(mappings.rosterWorld)}</code>,
        not this campaign's, so its Foundry users can't be picked here. Open this campaign's world in Foundry, or type a character name.</div>`;
  el.innerHTML = `<div class="card-head"><h2>Players and characters</h2><span class="muted small">in ${esc(c.name)}</span><span class="spacer"></span>
      <button data-act="map-refresh">Refresh</button><button data-act="map-add">Map a player…</button></div>
    <p class="muted small" style="margin-top:0">Who speaks for which character in this campaign. <code>/scrib map</code> and <code>/scrib gm</code> change the recording campaign.
      Picking a Foundry user also stores the Discord ID in Foundry. A change applies to people who haven't spoken yet in a running recording.</p>
    ${rosterNote}
    <div class="table-wrap"><table><thead><tr><th>Discord user</th><th>Character</th><th></th></tr></thead>
    <tbody>${rowsHtml || `<tr><td colspan="3" class="muted">Nobody is mapped yet. Linked Foundry users are recognized without a mapping.</td></tr>`}</tbody></table></div>`;
}

async function mapDialog(existing) {
  let guilds = [];
  try {
    guilds = (await api("GET", "/api/admin/discord")).guilds || [];
  } catch (err) {
    return toast(err.message, "err");
  }
  if (!guilds.length) return toast("The bot isn't in any Discord server.", "err");
  const people = new Map();
  for (const g of guilds) for (const v of g.voice) for (const m of v.members) people.set(`${g.id}:${m.id}`, { guildId: g.id, id: m.id, name: m.name });
  for (const m of mappings?.mappings || []) people.set(`${m.guildId}:${m.discordId}`, { guildId: m.guildId, id: m.discordId, name: m.name || m.discordId });
  const roster = mappings?.rosterMatches ? (mappings?.roster || []).filter((r) => r.actorName || r.isGm) : [];
  const r = await openDialog(`<form><h3>${existing ? `Change ${esc(existing.name || existing.discordId)}` : "Map a player"} <span class="muted small">in ${esc(current()?.name)}</span></h3>
    <label class="field" ${guilds.length > 1 && !existing ? "" : "hidden"}><span>Server</span><select name="guildId">
      ${guilds.map((g) => `<option value="${esc(g.id)}" ${existing?.guildId === g.id ? "selected" : ""}>${esc(g.name)}</option>`).join("")}</select></label>
    <label class="field" ${existing ? "hidden" : ""}><span>Discord user</span><select name="person">
      ${[...people.values()].map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join("")}
      <option value="">Someone else (enter their user ID)…</option></select>
      <small>People in voice channels right now, and everyone already mapped.</small></label>
    <label class="field" ${existing ? "hidden" : ""}><span>…or their Discord user ID</span><input name="discordId" inputmode="numeric" pattern="\\d{5,25}" placeholder="Right-click the user → Copy User ID"></label>
    <label class="field"><span>Character</span><select name="character">
      ${roster.map((x) => `<option value="foundry:${esc(x.foundryUserId)}">${esc(x.actorName ? `${x.actorName} (Foundry user ${x.userName})` : `${x.userName} (GM)`)}</option>`).join("")}
      <option value="">Another name…</option></select></label>
    <label class="field"><span>…or a character name</span><input name="name" maxlength="100" placeholder="Not linked to a Foundry actor"></label>
    <div class="actions"><button value="cancel" formnovalidate>Cancel</button><button class="primary" value="ok">Save</button></div></form>`);
  if (!r) return;
  const guildId = existing?.guildId || r.data.guildId || guilds[0].id;
  const discordId = existing?.discordId || r.data.discordId?.trim() || r.data.person;
  const character = r.data.character || r.data.name?.trim();
  if (!discordId) return toast("Pick a Discord user or enter their ID.", "err");
  if (!character) return toast("Pick a character or enter a name.", "err");
  await attempt(() => api("PUT", `/api/admin/mappings/${encodeURIComponent(guildId)}/${encodeURIComponent(discordId)}?${q()}`, { character }),
    (x) => `Mapped to ${x.mapped.replace(/\*\*/g, "")}.`);
  loadMappings();
}

async function unmap(guildId, discordId, shared) {
  const body = shared
    ? "<p>This mapping is shared by <b>every campaign</b>, so it goes from all of them. They'll be labelled by their Foundry link, or else their Discord name.</p>"
    : "<p>They'll be labelled by their Foundry link, or else their Discord name.</p>";
  const ok = await confirmDialog("Remove this mapping?", body, { ok: "Remove", danger: true });
  if (!ok) return;
  await attempt(() => api("DELETE", `/api/admin/mappings/${encodeURIComponent(guildId)}/${encodeURIComponent(discordId)}?${q()}`), "Removed.");
  loadMappings();
}

async function setGm(guildId, discordId, isGm) {
  await attempt(() => api("POST", `/api/admin/mappings/${encodeURIComponent(guildId)}/${encodeURIComponent(discordId)}/gm?${q()}`, { isGm }),
    isGm ? "Marked as GM." : "No longer GM.");
  loadMappings();
}

// ---------- campaign files in CAMPAIGN_DIR/<folder>/: the world description and glossary, and
// how the summary is written (prompt, template, image prompt)

async function loadNotes(only = null) {
  const c = current();
  if (!c) return;
  const folder = c.folder;
  const parts = await Promise.all((only ? [only] : Object.keys(NOTES)).map(async (name) => {
    try {
      return [name, await api("GET", `/api/campaign/${name}?campaign=${encodeURIComponent(folder)}`)];
    } catch (err) {
      return [name, { error: err.message }];
    }
  }));
  if (selectedId !== c.id || current()?.folder !== folder) return; // another campaign was picked meanwhile
  if (only) {
    const field = $("cp-field-" + only);
    if (field && !dirty(field)) field.outerHTML = noteField(only, parts[0][1], CARDS[NOTES[only].card]);
    if (only === "glossary") vocabulary?.check();
    markEdits();
    return;
  }
  for (const [key, card] of Object.entries(CARDS)) {
    const fields = parts.filter(([name]) => NOTES[name].card === key);
    $(card.id).innerHTML = key === "writing"
      ? `<div class="row" role="group" aria-label="Choose a writing file">${fields.map(([name]) =>
        `<button data-act="writing-file" data-name="${name}" aria-pressed="${name === writingField}">${NOTES[name].label}</button>`).join("")}</div>`
      : `<div class="card-head"><h2>${esc(card.title)}</h2></div>`;
    $(card.id).insertAdjacentHTML("beforeend", fields.map(([name, f]) => noteField(name, f, card)).join(""));
  }
  vocabulary = vocabularyPanel($("cp-vocabulary"), c);
}

function noteField(name, f, card) {
  const n = NOTES[name];
  const source = f.inherited
    ? `<div class="notice info small">This campaign has no ${n.file} of its own yet, so it uses the shared one (<code>${esc(f.sharedPath)}</code>), shown below.
        Saving makes a copy for this campaign only.</div>`
    : f.default
      ? `<div class="notice info small">This campaign uses ScribBot's default ${esc(n.label.toLowerCase())} (<code>${esc(f.defaultPath)}</code>), shown below.
        Saving makes a copy for this campaign only; the default is never changed.</div>`
      : "";
  const reset = card === CARDS.writing && f.exists
    ? `<button class="danger" data-act="reset-note" data-name="${name}">Reset to default</button>` : "";
  return `<div class="field" id="cp-field-${name}" ${card === CARDS.writing && name !== writingField ? "hidden" : ""}><label for="cp-note-${name}">${esc(n.label)}</label>
    <small>${esc(n.help)}</small>
    ${f.error ? `<p class="error-text">${esc(f.error)}</p>` : `${source}
    <textarea id="cp-note-${name}" spellcheck="${Boolean(n.spell || name === "context")}">${esc(f.text ?? "")}</textarea>
    ${name === "glossary" ? '<div class="cp-duplicates notice warn small" role="status" hidden></div>' : ""}
    <div class="row"><button data-act="save-note" class="primary" data-name="${name}">Save ${esc(n.label.toLowerCase())}</button>${reset}
      <span class="muted small"><code>${esc(f.path)}</code> · ${esc(card.when)}.</span></div>`}</div>`;
}

async function saveNote(name) {
  const c = current();
  if (!c) return;
  const field = $("cp-note-" + name);
  const text = field.value;
  const ok = await attempt(() => api("PUT", `/api/campaign/${name}?campaign=${encodeURIComponent(c.folder)}`, { text }),
    `${NOTES[name].label} saved for ${c.name}.`);
  if (ok && field.isConnected) {
    field.defaultValue = text;
    markEdits();
    loadNotes(name);
  }
}

async function resetNote(name) {
  const c = current();
  if (!c) return;
  const n = NOTES[name];
  const ok = await confirmDialog(`Reset the ${n.label.toLowerCase()} for “${c.name}”?`,
    `<p>This deletes <code>campaign\\${esc(c.folder)}\\${n.file}</code>, so the campaign goes back to the shared ${n.file}, or else ScribBot's default.
      Summaries already started keep their sections.</p>`, { ok: "Reset", danger: true });
  if (!ok) return;
  if (await attempt(() => api("DELETE", `/api/campaign/${name}?campaign=${encodeURIComponent(c.folder)}`), `${n.label} reset for ${c.name}.`) && selectedId === c.id) {
    const field = $("cp-note-" + name);
    if (field) field.value = field.defaultValue;
    loadNotes(name);
  }
}

// ---------- events

async function onClick(e) {
  const btn = e.target.closest("[data-act]");
  if (!btn) return;
  const c = current();
  switch (btn.dataset.act) {
    case "writing-file":
      writingField = btn.dataset.name;
      for (const link of $("cp-writing").querySelectorAll('[data-act="writing-file"]')) {
        const active = link.dataset.name === writingField;
        link.setAttribute("aria-pressed", String(active));
        $("cp-field-" + link.dataset.name).hidden = !active;
      }
      return;
    case "retry": return load();
    case "new": return newCampaign();
    case "play": return choose(Number(btn.dataset.id));
    case "auto": return choose(null);
    case "save": e.preventDefault(); return save(btn.dataset.form);
    case "clear-password": {
      const ok = await confirmDialog("Clear this campaign's Foundry password?",
        `<p>${data.foundryDefaults?.passwordSet ? "It goes back to FOUNDRY_PASSWORD from .env." : "ScribBot can't log in to Foundry until a password is set."}</p>`, { ok: "Clear", danger: true });
      if (ok && await attempt(() => api("PATCH", `/api/admin/campaigns/${c.id}`, { foundryPassword: null }), "Password cleared.")) load(false);
      return;
    }
    case "delete": return c && deleteCampaign(c);
    case "map-add": return mapDialog(null);
    case "map-edit": return mapDialog(mappings?.mappings.find((m) => m.discordId === btn.dataset.discord && m.guildId === btn.dataset.guild));
    case "map-remove": return unmap(btn.dataset.guild, btn.dataset.discord, btn.dataset.shared === "true");
    case "map-gm": return setGm(btn.dataset.guild, btn.dataset.discord, btn.dataset.value === "true");
    case "map-refresh": return loadMappings();
    case "save-note": return saveNote(btn.dataset.name);
    case "reset-note": return resetNote(btn.dataset.name);
  }
}
