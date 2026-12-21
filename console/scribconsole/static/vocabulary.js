import { api, esc, when } from "./util.js";

const categories = { actors: "Actors & NPCs", scenes: "Scenes", spells: "Spells", items: "Items", journals: "Journal titles" };
const key = name => name.normalize("NFC").trim().replace(/\s+/g, " ").toLowerCase();

export function duplicates(text, synced) {
  const seen = new Set();
  const repeated = new Map();
  for (const line of text.replace(/<!--[\s\S]*?-->/g, "").split(/\r?\n/)) {
    if (/^\s*#/.test(line)) continue;
    const name = line.replace(/^\s*[-*]\s*/, "").split(":")[0].trim();
    const id = key(name);
    if (!id) continue;
    if (seen.has(id) || synced.has(id)) repeated.set(id, name);
    seen.add(id);
  }
  return [...repeated.values()];
}

// Refresh only the read-only list. Never replace the user's editor during a sync.
export function vocabularyPanel(panel, campaign) {
  panel.querySelector(".card-head").insertAdjacentHTML("afterend", `<div class="cp-synced">
    <div class="card-head"><h2>From Foundry</h2><span class="spacer"></span><button type="button">Refresh list</button></div>
    <p class="muted small" role="status">Checking last sync…</p>
    <div class="row"><input type="search" placeholder="Search names" aria-label="Search Foundry vocabulary">
      <select aria-label="Vocabulary category"><option value="">All categories</option>
      ${Object.entries(categories).map(([id, title]) => `<option value="${id}">${title}</option>`).join("")}</select></div>
    <p class="small cp-count"></p><ul tabindex="0" aria-label="Foundry vocabulary"></ul>
    <p class="muted small">Only names and titles are collected here. A selection helps with spelling in transcripts and summaries.</p>
  </div>`);
  const box = panel.querySelector(".cp-synced");
  const search = box.querySelector("input");
  const category = box.querySelector("select");
  const button = box.querySelector("button");
  const status = box.querySelector('[role="status"]');
  const list = box.querySelector("ul");
  const view = { refresh, check, world: campaign.worldId };
  let requestId = 0;
  let rows = [];
  let synced = new Set();
  function check() {
    const note = panel.querySelector("#cp-note-glossary");
    if (!note) return;
    const names = duplicates(note.value, synced);
    const hint = panel.querySelector(".cp-duplicates");
    hint.hidden = !names.length;
    hint.textContent = names.length ? `Already listed here or in Foundry: ${names.slice(0, 5).join(", ")}${names.length > 5 ? "…" : ""}. Keep entries that add context or deserve priority.` : "";
  }
  function render() {
    const query = key(search.value);
    const matches = rows.filter(r => (!category.value || r.group === category.value) && key(r.name).includes(query));
    box.querySelector(".cp-count").textContent = matches.length > 200
      ? `Showing 200 of ${matches.length} matches. Refine your search to see more.`
      : `${matches.length} of ${rows.length} entries`;
    list.innerHTML = matches.slice(0, 200).map(r => `<li><span>${esc(r.name)}</span><small>${categories[r.group]}</small></li>`).join("");
    list.hidden = !matches.length;
    list.scrollTop = 0;
  }
  async function refresh() {
    const request = ++requestId;
    button.disabled = true;
    try {
      const data = await api("GET", "/api/campaign/vocabulary?campaign=" + encodeURIComponent(campaign.folder));
      if (request !== requestId) return;
      const valid = data.syncedAt && data.world === view.world;
      status.textContent = valid
        ? `Last synced ${when(data.syncedAt)}.${data.extended ? "" : " Actors only. Update ScribBot Bridge to 0.9.0 for more categories."}`
        : "No sync yet. Open this campaign’s world in Foundry with ScribBot Bridge enabled.";
      rows = valid ? Object.keys(categories).flatMap(group => (data.groups[group] || []).map(name => ({ name, group }))) : [];
      rows.sort((a, b) => a.name.localeCompare(b.name));
      synced = new Set(rows.map(r => key(r.name)));
      render();
      check();
    } catch (err) {
      if (request !== requestId) return;
      status.textContent = err.status === 404 ? "Restart the updated Console to enable Foundry vocabulary." : "Could not refresh the list. " + err.message;
    } finally {
      if (request === requestId) button.disabled = false;
    }
  }
  search.oninput = render;
  category.onchange = render;
  button.onclick = refresh;
  panel.oninput = e => { if (e.target.id === "cp-note-glossary") check(); };
  refresh();
  return view;
}
