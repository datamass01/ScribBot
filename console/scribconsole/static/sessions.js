// Sessions, the landing page: the campaign new recordings go to and whether tonight's game can run,
// any recording in progress, the one session to continue, then the history. Each session has its
// own page (#sessions/<campaign>/<id>) with its summary first, and its review before Foundry
// (#sessions/<campaign>/<id>/review). Labels and next actions come from state.js, so the list, the
// prompt and the page agree. Every action calls the bot's /admin API through the Console, which runs
// the same code as the matching /scrib command.
import { $, api, attempt, bytes, confirmDialog, dur, esc, openDialog, pill, setHtml, showText, toast, when } from "./util.js";
import { closeReview, confirmLeave, openReview, renderReader, reviewDirty } from "./review.js";
import { displayTitle, delivery, listHref, llmProblem, nextTask, readiness, recoveryLink, sessionHref, sessionState, day } from "./state.js";

const REFRESH_MS = 5000;

let root = null;
let status = null;
let list = [];
let readOnly = false;
let campaigns = [];
let fetchedAt = 0;
let loading = false;
let fetchedTrash = false; // the list holds the trash (the Trash filter) rather than live sessions
let layoutStale = 0; // sessions still in an old folder layout (fixed under System → Maintenance)

// What the page shows: the route, and the list's own filters (also in the URL, so Back restores them).
let route = { view: "list", session: null, params: {} };
let filter = "all";
let campaignFilter = "all";
let search = "";
let detail = null; // GET /admin/sessions/:id for the session shown
let detailKey = "";
let readerKey = "";
let returnTo = null; // { hash, scrollY, id }: where the list was when a session was opened
let tick = null;

const ctx = () => ({ status, readOnly, now: Date.now() });

export function show(el, s, r) {
  root = el;
  status = s;
  if (!root.dataset.ready) {
    root.innerHTML = `
      <div id="s-banner"></div>
      <div id="s-home" class="stack-lg">
        <section class="card start" id="s-start" aria-labelledby="s-start-h"></section>
        <div id="s-live" class="stack"></div>
        <section class="card next" id="s-next" aria-labelledby="s-next-h" hidden></section>
        <section class="card" id="s-history" aria-labelledby="s-history-h">
          <div class="card-head history-head">
            <h2 id="s-history-h">Session history</h2><span class="spacer"></span>
            <div class="toolbar">
              <div class="seg" role="group" aria-label="Show">
                <button data-filter="all" aria-pressed="true">All</button>
                <button data-filter="attention" aria-pressed="false">Needs attention <span id="s-attn-count"></span></button>
                <button data-filter="trash" aria-pressed="false">Trash</button>
              </div>
              <label class="inline-field" id="s-campaign-wrap" hidden><span class="muted small">Campaign</span>
                <select id="s-campaign-filter"></select></label>
              <input type="search" id="s-search" placeholder="Search title or #" aria-label="Search sessions by title or number">
            </div>
          </div>
          <ul class="slist" id="s-list" aria-live="off"><li class="muted">Loading…</li></ul>
        </section>
      </div>
      <section class="card" id="s-detail" hidden></section>
      <section class="card review" id="s-review" hidden></section>
      <div class="menu-list" id="s-menu" hidden role="menu"></div>`;
    root.dataset.ready = "1";
    root.addEventListener("click", onClick);
    $("s-search").addEventListener("input", (e) => { search = e.target.value.trim(); syncListUrl(); renderList(); });
    root.addEventListener("change", (e) => {
      if (e.target.id === "s-campaign-filter") { campaignFilter = e.target.value; syncListUrl(); renderHome(); }
    });
    document.addEventListener("click", (e) => {
      if (!e.target.closest("#s-menu") && !e.target.closest("[data-act=menu]")) closeMenu();
    });
    document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("s-menu").hidden) closeMenu(true); });
  }
  clearInterval(tick);
  tick = setInterval(tickElapsed, 1000);
  applyRoute(r || { view: "list", params: {} });
}

export function hide() {
  closeMenu();
  clearInterval(tick);
  closeReview(false, { silent: true });
}

/** The app asks before leaving a route: unsaved review edits are confirmed first. */
export async function beforeLeave() {
  if (route.view !== "review" || !reviewDirty()) return true;
  return confirmLeave();
}

export function update(s) {
  status = s;
  if (!root || root.hidden) return;
  const busy = list.some((x) => x.recording || x.processing) || (s.recordings || []).length;
  if (Date.now() - fetchedAt > (busy ? 3000 : REFRESH_MS)) refresh();
  else if (route.view === "list") {
    // The recording campaign and readiness come with /status: redraw what depends on them (only what changed is touched).
    renderStart();
    renderNext();
  }
}

// ---------- routes
function applyRoute(r) {
  const prev = route;
  route = r;
  closeMenu();
  if (r.view === "list") {
    const p = r.params || {};
    filter = ["attention", "trash"].includes(p.f) ? p.f : "all";
    campaignFilter = p.c || "all";
    search = p.q || "";
    if ($("s-search").value !== search) $("s-search").value = search;
  }
  if (prev.view === "review" && r.view !== "review") closeReview(false, { silent: true });
  $("s-home").hidden = r.view !== "list";
  $("s-detail").hidden = r.view !== "detail";
  $("s-review").hidden = r.view !== "review";
  if (r.view !== "detail") { detail = null; detailKey = ""; readerKey = ""; }
  if (r.view === "list") {
    if (fetchedTrash !== (filter === "trash")) { list = []; fetchedAt = 0; }
    renderHome();
    restoreListPosition();
  } else if (r.view === "detail") {
    window.scrollTo(0, 0);
    loadDetail(r.session);
  } else if (r.view === "review") {
    openReview($("s-review"), r.session, "story", {
      onDiscord: (what) => { const s = find(r.session); if (s) postToDiscord(s, what); },
      onClose: () => { fetchedAt = 0; go(sessionHref(find(r.session) || { id: r.session, campaignId: r.campaign })); },
    });
  }
  refresh();
}

const go = (hash) => { if (location.hash !== hash) location.hash = hash; };
const find = (id) => list.find((x) => x.id === id) || (detail?.id === id ? detail : null);
const currentListHref = () => listHref({ filter, campaign: campaignFilter, search });

/** Keep the list's filters in the URL without adding history entries for each keystroke. */
function syncListUrl() {
  if (route.view === "list") history.replaceState(null, "", currentListHref());
}

function openSession(s, view = "detail") {
  if (route.view === "list") returnTo = { hash: currentListHref(), scrollY: window.scrollY, id: s.id };
  go(sessionHref(s, view));
}

function restoreListPosition() {
  const back = returnTo;
  if (!back || back.hash !== currentListHref()) return;
  returnTo = null;
  requestAnimationFrame(() => {
    window.scrollTo(0, back.scrollY);
    root.querySelector(`[data-row="${CSS.escape(back.id)}"] .srow-title`)?.focus({ preventScroll: true });
  });
}

// ---------- data
async function refresh() {
  if (loading) return;
  loading = true;
  try {
    const trash = filter === "trash" && route.view === "list" ? true : route.view === "list" ? false : fetchedTrash;
    const r = await api("GET", `/api/admin/sessions?deleted=${trash ? "only" : "exclude"}`);
    list = r.sessions || [];
    fetchedTrash = trash;
    readOnly = Boolean(r.readOnly);
    if (!readOnly) campaigns = (await api("GET", "/api/admin/campaigns").catch(() => ({ campaigns: [] }))).campaigns || [];
    layoutStale = list.filter((s) => (s.legacyLayout || s.numberedFolder) && s.mergedInto == null).length;
    fetchedAt = Date.now();
    if (route.view === "list") renderHome();
    if (route.view === "detail" && route.session) loadDetail(route.session, false);
  } catch (err) {
    setHtml($("s-list"), `<li class="error-text">${esc(err.message)}</li>`);
  } finally {
    loading = false;
  }
}

// ---------- the recording campaign
const playing = () => campaigns.find((c) => c.isDefault) ?? (status?.campaign && !status.campaign.unassigned ? status.campaign : null);
const campaignName = (id) => campaigns.find((c) => c.id === id)?.name ?? null;

function renderStart() {
  const p = playing();
  const auto = p && !(p.chosen ?? false);
  const viewing = campaignFilter !== "all" && p && String(p.id) !== campaignFilter ? campaignName(Number(campaignFilter)) : null;
  const ready = status ? readiness(status) : { tone: "ok", items: [{ tone: "ok", text: "Checking Discord, transcription and summaries…" }] };
  const okItems = ready.items.filter((i) => i.tone === "ok").map((i) => esc(i.text));
  const problems = ready.items.filter((i) => i.tone !== "ok").map((i) => {
    const link = recoveryLink(i, status, location.hash);
    return `<li class="${i.tone}-text">${i.tone === "err" ? "✕" : "!"} ${esc(i.text)} <a href="${esc(link.href)}">${esc(link.action)}</a></li>`;
  }).join("");
  const live = (status?.recordings || []).length;
  const canStart = !readOnly && status?.discord?.ready !== false;
  const html = `
    <div class="start-row">
      <div class="start-campaign">
        <h2 id="s-start-h" class="eyebrow">Recording campaign</h2>
        ${p ? `<div class="campaign-line"><b class="campaign-name">${esc(p.name)}</b>
            ${readOnly ? "" : `<button class="link" data-act="change-campaign">Change…</button>`}</div>
            <p class="muted small">${auto ? "Picked automatically: the Foundry world that synced last. Change it to keep it fixed." : "New recordings are filed and numbered here."}</p>`
          : `<div class="campaign-line"><b class="campaign-name muted">No campaign yet</b>
            ${readOnly ? "" : `<a href="#campaigns">Set one up…</a>`}</div>
            <p class="muted small">Recordings are kept as unassigned until a campaign exists or Foundry syncs a world.</p>`}
      </div>
      <span class="spacer"></span>
      <button class="primary big" data-act="new" ${canStart ? "" : "disabled"} title="${esc(canStart ? (live ? "Start another recording in a different Discord server" : "") : readOnly ? "Start the bot first." : "The bot isn't connected to Discord.")}">● New recording</button>
    </div>
    ${viewing ? `<p class="notice info small">You're viewing <b>${esc(viewing)}</b> below. New recordings go to <b>${esc(p.name)}</b> unless you pick another campaign when you start one.</p>` : ""}
    <div class="readiness">
      ${okItems.length ? `<span class="ok-text">✓</span> ${okItems.join(" · ")}` : ""}
      ${problems ? `<ul class="plain">${problems}</ul>` : ""}
      <a class="small" href="#system">System details</a>
    </div>`;
  setHtml($("s-start"), html);
  renderLive();
}

function renderLive() {
  const recs = status?.recordings || [];
  const html = recs.map((r) => {
    const s = list.find((x) => x.id === r.sessionId);
    const name = s ? displayTitle(s) : `Session ${r.number}`;
    const camp = s?.campaign ? ` · ${esc(s.campaign)}` : "";
    const conn = r.connection === "reconnecting" ? pill("warn", "rejoining voice…") : r.connection === "lost" ? pill("err", "voice lost, retrying") : "";
    const href = s ? sessionHref(s) : `#sessions/-/${encodeURIComponent(r.sessionId)}`;
    return `<section class="card live" aria-label="Recording session ${r.number}">
      <div class="live-row">
        <div class="live-main"><a class="live-title" href="${href}"><span class="dot" aria-hidden="true"></span>Recording session ${r.number}${s?.title ? `: ${esc(s.title)}` : ""}</a>
          <div class="muted small">${esc(r.channel)} in ${esc(r.guild)}${camp} · ${r.clips} clips · ${r.speakers.length} speaker${r.speakers.length === 1 ? "" : "s"} ${conn}</div></div>
        <span class="spacer"></span>
        <b class="elapsed" data-elapsed="${esc(r.startedAt)}" aria-label="Elapsed">${dur((Date.now() - Date.parse(r.startedAt)) / 1000)}</b>
        ${readOnly ? "" : `<button class="danger" data-act="stop" data-id="${esc(r.sessionId)}" aria-label="Stop recording ${esc(name)}">■ Stop recording</button>`}
      </div></section>`;
  }).join("");
  setHtml($("s-live"), html);
}

function tickElapsed() {
  if (!root || root.hidden) return;
  for (const el of root.querySelectorAll("[data-elapsed]")) el.textContent = dur((Date.now() - Date.parse(el.dataset.elapsed)) / 1000);
}

// ---------- continue where you left off
function renderNext() {
  const el = $("s-next");
  const p = playing();
  const { task, other } = nextTask(list, ctx(), p?.id ?? null);
  if (filter === "trash" || !task) { el.hidden = true; setHtml(el, ""); return; }
  el.hidden = false;
  const { s, st } = task;
  const attn = other ? `<a class="small" href="${listHref({ filter: "attention" })}">${other} other session${other === 1 ? " needs" : "s need"} attention</a>` : "";
  setHtml(el, `<div class="card-head"><h2 id="s-next-h" class="eyebrow">Continue where you left off</h2><span class="spacer"></span>${attn}</div>
    <div class="next-row">
      <div class="next-main">
        <a class="next-title" href="${sessionHref(s)}" data-open="${esc(s.id)}">${esc(displayTitle(s))}</a>
        <div class="muted small">Session ${s.number} · ${esc(day(s.startedAt))}${s.campaign && campaigns.length > 1 ? ` · ${esc(s.campaign)}` : ""}</div>
        <p class="next-detail">${stateBadge(st)} ${esc(st.detail)}</p>
        ${busyBar(s)}
      </div>
      <div class="next-action">${actionButton(s, st, "big")}</div>
    </div>`);
}

const stateBadge = (st) => `<span class="pill ${st.tone}">${esc(st.label)}</span>`;
const busyBar = (s) => s.processing && s.progress != null
  ? `<div class="bar wide" role="progressbar" aria-label="Progress" aria-valuenow="${Math.round(s.progress * 100)}" aria-valuemin="0" aria-valuemax="100"><i style="width:${s.progress * 100}%"></i></div>` : "";

function actionButton(s, st, size = "") {
  const a = st.action;
  if (!a) return "";
  const cls = ["stop"].includes(a.act) ? "danger" : ["read-summary", "check-foundry", "read-transcript", "restore"].includes(a.act) ? "" : "primary";
  return `<button class="${cls} ${size}" data-act="${a.act}" data-id="${esc(s.id)}" ${a.disabled ? "disabled" : ""} title="${esc(a.title || "")}">${esc(a.label)}</button>`;
}

// ---------- history
function visible() {
  const q = search.toLowerCase().replace(/^#/, "");
  return list.filter((s) => {
    if (campaignFilter !== "all" && String(s.campaignId) !== campaignFilter) return false;
    if (filter === "attention" && !sessionState(s, ctx()).attention) return false;
    if (!q) return true;
    return String(s.number) === q || displayTitle(s).toLowerCase().includes(q) || s.id.includes(q);
  });
}

function renderHome() {
  renderBanner();
  renderStart();
  renderNext();
  renderFilters();
  renderList();
}

function renderBanner() {
  const off = readOnly ? `<div class="notice readonly-banner">The bot isn't running, so sessions are read-only. Start it with <code>.\\start.ps1</code>.</div>` : "";
  const layout = layoutStale && !readOnly
    ? `<div class="notice warn small">${layoutStale} session folder${layoutStale === 1 ? " uses" : "s use"} an older layout, so ${layoutStale === 1 ? "it" : "they"} can't be merged or moved yet.
        <a href="#system?focus=maintenance">Update the folder layout in System → Maintenance</a>.</div>` : "";
  setHtml($("s-banner"), off + layout);
}

function renderFilters() {
  const attn = list.filter((s) => filter !== "trash" && sessionState(s, ctx()).attention).length;
  $("s-attn-count").textContent = filter === "trash" ? "" : `(${attn})`;
  for (const b of root.querySelectorAll("[data-filter]")) b.setAttribute("aria-pressed", String(b.dataset.filter === filter));
  const wrap = $("s-campaign-wrap");
  wrap.hidden = campaigns.length < 2;
  if (campaigns.length >= 2) {
    setHtml($("s-campaign-filter"), `<option value="all">All campaigns</option>` + campaigns.filter((c) => !c.unassigned || c.sessions)
      .map((c) => `<option value="${c.id}" ${String(c.id) === campaignFilter ? "selected" : ""}>${esc(c.name)} (${c.sessions})</option>`).join(""));
    $("s-campaign-filter").value = campaignFilter;
  }
}

function renderList() {
  const rows = visible();
  const many = campaigns.length > 1 && campaignFilter === "all";
  const html = rows.map((s) => {
    const st = sessionState(s, ctx());
    const end = s.endedAt ? Date.parse(s.endedAt) : null;
    const length = end ? ` · ${dur((end - Date.parse(s.startedAt)) / 1000)}` : "";
    const parts = s.recordings > 1 ? ` · ${s.recordings} recordings` : "";
    const err = st.key === "failed" && s.error ? `<div class="error-text small">${esc(s.error)}</div>` : "";
    const label = st.key === "live"
      ? `<span class="pill rec">Recording · <span data-elapsed="${esc(s.startedAt)}">${dur((Date.now() - Date.parse(s.startedAt)) / 1000)}</span></span>`
      : stateBadge(st);
    return `<li class="srow" data-row="${esc(s.id)}">
      <div class="srow-main">
        <a class="srow-title" href="${sessionHref(s)}" data-open="${esc(s.id)}">${esc(displayTitle(s))}</a>
        <div class="srow-meta muted small">#${s.number} · ${esc(day(s.startedAt))}${length}${many && s.campaign ? ` · ${esc(s.campaign)}` : ""}${parts}</div>
        ${err}
      </div>
      <div class="srow-state">${label}${busyBar(s)}</div>
      <div class="srow-actions">${actionButton(s, st)}
        <button data-act="menu" data-id="${esc(s.id)}" aria-haspopup="menu" aria-label="More for session ${s.number}">⋯</button></div>
    </li>`;
  }).join("");
  const filtered = filter !== "all" || campaignFilter !== "all" || search;
  const empty = filter === "trash" ? "The trash is empty."
    : list.length && filtered ? `No session matches. <button class="link" data-act="clear-filters">Clear filters</button>`
    : list.length ? "No session matches."
    : "No sessions yet. Start one with <b>New recording</b>, or <code>/scrib start</code> in Discord. When it stops, the transcript is made automatically and the session appears here.";
  // Keep focus on a row button that's re-rendered by a poll.
  const focused = document.activeElement?.closest?.("[data-row]") ? [document.activeElement.closest("[data-row]").dataset.row, document.activeElement.dataset.act] : null;
  if (setHtml($("s-list"), html || `<li class="muted empty">${empty}</li>`) && focused) {
    $("s-list").querySelector(`[data-row="${CSS.escape(focused[0])}"] ${focused[1] ? `[data-act="${focused[1]}"]` : ".srow-title"}`)?.focus({ preventScroll: true });
  }
}

// ---------- the ⋯ menu: every action, grouped, each saying why it's unavailable
function actionsFor(s) {
  const off = readOnly ? "Start the bot to change sessions." : null;
  if (s.deletedAt) {
    return [{ group: "Trash", items: [
      { act: "restore", label: "Restore", why: off || (s.purgedAt ? "Deleted permanently." : null) },
      { act: "purge", label: "Delete permanently…", danger: true, hint: "Its folder is removed. This can't be undone.", why: off || (s.purgedAt ? "Already deleted." : null) },
    ] }];
  }
  const busy = s.recording ? "It's recording." : s.processing ? "It's being processed." : null;
  const merged = s.mergedInto != null ? `Merged into session ${s.mergedInto}.` : null;
  const review = s.reviewRequired && s.storyReview && s.storyReview.state !== "approved";
  return [
    { group: "Summary", items: [
      { act: "write-story", label: s.hasStory ? "Rewrite summary…" : "Write summary", hint: "ScribBot writes it from the transcript and chat log. Takes a few minutes.",
        why: off || busy || merged || (!s.hasTranscript ? "No transcript yet." : llmProblem(status)) },
      { act: "review-story", label: review ? "Review summary for Foundry" : "Review and edit summary", hint: "See it as Foundry will, correct it, then approve it.",
        why: off || merged || (!s.hasStory ? "No summary yet." : null) },
      { act: "post-story", label: "Post summary to Foundry", hint: "Creates or updates its journal entry.",
        why: off || merged || (!s.hasStory ? "No summary yet." : review ? "Review and approve it first." : null) },
      { act: "discord", label: "Post to Discord…", hint: "Post the summary or transcript in a channel. Nothing goes to Discord otherwise.",
        why: off || merged || (!s.hasStory && !s.hasTranscript ? "Nothing to post yet." : null) },
    ] },
    { group: "Manage session", items: [
      { act: "open", label: "Open session page", hint: "Title, notes, transcript, speakers and files." },
      { act: "process", label: s.status === "failed" ? "Resume" : "Process again", hint: "Runs what's missing; finished steps are skipped.", why: off || busy || merged },
      { act: "retranscribe", label: "Re-transcribe…", hint: "Replaces the transcript. Takes as long as the first time.",
        why: off || busy || merged || (s.audioPurged ? "The audio was deleted after transcription." : null) },
      { act: "merge", label: "Merge into an earlier session…", hint: "For a game split in two by a restart.", why: off || busy || merged },
      ...(campaigns.length > 1 ? [{ act: "move-campaign", label: "Move to another campaign…", hint: "Renumbers it there; its folder moves with it.",
        why: off || busy || merged || (s.legacyLayout ? "Update the folder layout first (System → Maintenance)." : null) }] : []),
      { act: "trash", label: "Move to trash…", hint: "It can be restored from the Trash filter until it's emptied.", danger: true, why: off || busy },
    ] },
  ];
}

function openMenu(btn, s) {
  const menu = $("s-menu");
  menu.innerHTML = actionsFor(s).map((g) => `<div class="menu-group" role="group" aria-label="${esc(g.group)}"><div class="menu-heading">${esc(g.group)}</div>${g.items.map((a) =>
    `<button role="menuitem" data-act="${a.act}" data-id="${esc(s.id)}" ${a.why ? "disabled" : ""} class="${a.danger ? "danger" : ""}" title="${esc(a.why || "")}">
      ${esc(a.label)}${a.why ? `<small>${esc(a.why)}</small>` : a.hint ? `<small>${esc(a.hint)}</small>` : ""}</button>`).join("")}</div>`).join("");
  menu.dataset.for = s.id;
  const r = btn.getBoundingClientRect();
  menu.style.position = "fixed";
  menu.hidden = false;
  const h = menu.offsetHeight;
  menu.style.top = `${r.bottom + 4 + h > window.innerHeight ? Math.max(8, r.top - h - 4) : r.bottom + 4}px`;
  menu.style.right = `${Math.max(window.innerWidth - r.right, 8)}px`;
  menu.querySelector("button:not(:disabled)")?.focus();
}

function closeMenu(refocus = false) {
  const menu = $("s-menu");
  if (!menu || menu.hidden) return;
  menu.hidden = true;
  if (refocus) root.querySelector(`[data-act=menu][data-id="${CSS.escape(menu.dataset.for || "")}"]`)?.focus();
}

// ---------- clicks
async function onClick(e) {
  const filterBtn = e.target.closest("[data-filter]");
  if (filterBtn) {
    filter = filterBtn.dataset.filter;
    go(currentListHref());
    return;
  }
  const open = e.target.closest("[data-open]");
  if (open && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.button === 0) {
    e.preventDefault();
    const s = find(open.dataset.open);
    if (s) openSession(s);
    return;
  }
  const btn = e.target.closest("[data-act]");
  if (!btn) return;
  e.stopPropagation();
  const s = find(btn.dataset.id);
  closeMenu();
  switch (btn.dataset.act) {
    case "new": return newRecording();
    case "change-campaign": return changeCampaign();
    case "clear-filters": filter = "all"; campaignFilter = "all"; search = ""; $("s-search").value = ""; return go("#sessions");
    case "menu": return s && openMenu(btn, s);
    case "open": return s && openSession(s);
    case "back": return goBack();
    case "stop": return stop(s || { id: btn.dataset.id, number: btn.dataset.number || "" });
    case "process": return s && run(s, "process", {}, `Processing session ${s.number}…`);
    case "retranscribe": return s && retranscribe(s);
    case "write-story": return s && writeStory(s);
    case "review-story": return s && openSession(s, "review");
    case "read-summary": return s && openSession(s);
    case "read-transcript": return s && preview(s, "transcript.md");
    case "check-foundry": return go("#system");
    case "discord": return s && postToDiscord(s);
    case "post-story": return s && post(s);
    case "merge": return s && merge(s);
    case "trash": return s && trash(s);
    case "restore": return s && run(s, "restore", {}, (r) => r?.message || `Session ${s.number} restored.`);
    case "purge": return s && purge(s);
    case "save-labels": return s && saveLabels(s);
    case "preview": return s && preview(s, btn.dataset.name);
    case "move-campaign": return s && moveCampaign(s);
  }
}

/** Back to the list as it was (filters, scroll, focus), or the plain list for a page opened directly. */
function goBack() {
  if (returnTo) go(returnTo.hash);
  else go("#sessions");
}

async function run(s, action, body, okText) {
  const r = await attempt(() => api("POST", `/api/admin/sessions/${encodeURIComponent(s.id)}/${action}`, body), okText);
  fetchedAt = 0;
  refresh();
  return r;
}

async function changeCampaign() {
  const real = campaigns.filter((c) => !c.unassigned);
  if (!real.length) return go("#campaigns");
  const p = playing();
  const auto = !p?.chosen;
  const r = await openDialog(`<form><h3>Recording campaign</h3>
    <p class="muted small" style="margin:0">Where new recordings are filed and numbered, whose character mappings <code>/scrib map</code> changes,
      and whose Foundry server ScribBot joins. A recording in progress keeps its campaign.</p>
    <fieldset class="field plain-fieldset"><legend class="sr-only">Campaign</legend>
      ${real.map((c) => `<label class="check"><input type="radio" name="campaignId" value="${c.id}" ${!auto && c.isDefault ? "checked" : ""}> ${esc(c.name)}
        ${c.worldId ? "" : `<small class="muted">no Foundry world yet</small>`}</label>`).join("")}
      <label class="check"><input type="radio" name="campaignId" value="auto" ${auto ? "checked" : ""}> Automatic
        <small class="muted">the Foundry world that synced last${auto && p ? ` (now ${esc(p.name)})` : ""}</small></label>
    </fieldset>
    <div class="actions"><button value="cancel" formnovalidate>Cancel</button><button class="primary" value="ok">Use this campaign</button></div></form>`);
  if (!r) return;
  const id = r.data.campaignId === "auto" ? null : Number(r.data.campaignId);
  await attempt(() => api("POST", "/api/admin/campaigns/playing", { campaignId: id }),
    (x) => id === null ? `Automatic: now ${x.playing?.name ?? "none"}.` : `New recordings go to ${x.playing?.name ?? "it"}.${x.note ? ` ${x.note}` : ""}`);
  fetchedAt = 0;
  refresh();
}

/**
 * When the recording marks more than one person as GM (a player whose Foundry user has GM rights is
 * one), asks what each of them was in this session before its summary is written: the GM, or the
 * player of a character. Suggests the character the campaign maps them to. Asked for every session.
 * Returns the answers ({discord id: "GM" | character}), false when there is nothing to ask, or null
 * when cancelled.
 */
async function confirmRoles(s) {
  let info;
  try {
    info = await api("GET", `/api/admin/sessions/${encodeURIComponent(s.id)}/roles`);
  } catch {
    return false; // an older bot: it writes the summary with the roles it suggests itself
  }
  if (!info?.ask) return false;
  const pick = (g) => g.chosen ?? g.suggest;
  const r = await openDialog(`<form><h3>Who ran session ${esc(s.number)}?</h3>
    <p class="muted small" style="margin:0">This recording marks ${info.gms.length} people as GM. The GM's lines are read as narration
      and the voices of NPCs, a player's as their character, so the summary needs to know which is which.</p>
    ${info.gms.map((g, i) => `<label class="field"><span>${esc(g.displayName)}</span>
      <select name="role${i}" required>
        <option value="GM" ${pick(g) === "GM" ? "selected" : ""}>Game master${g.suggest === "GM" ? " (suggested)" : ""}</option>
        ${info.characters.map((c) => `<option value="${esc(c)}" ${pick(g) === c ? "selected" : ""}>Plays ${esc(c)}${g.suggest === c ? " (suggested)" : ""}</option>`).join("")}
      </select>
      <small class="muted">Suggested: ${g.suggest === "GM" ? "game master" : esc(g.suggest)}, ${esc(g.reason)}.${
        g.chosen ? " Shown as you set it last time." : ""}</small></label>`).join("")}
    <div class="actions"><button value="cancel" formnovalidate>Cancel</button><button class="primary" value="ok">Write summary</button></div></form>`);
  if (!r) return null;
  return Object.fromEntries(info.gms.map((g, i) => [g.discordId, r.data[`role${i}`]]));
}

/** ScribBot writes the session's summary in the background; the session shows "Writing summary" meanwhile. */
async function writeStory(s) {
  if (s.hasStory) {
    const ok = await confirmDialog(`Rewrite session ${s.number}'s summary?`,
      `<p>ScribBot writes a new summary from the transcript. The current one, with any edits, is kept in the session's
        <code>story\\previous\\</code> folder.</p>${s.storyJournalAt || s.storySentAt
        ? "<p>The version already in Foundry stays there until you approve and post the new one.</p>" : ""}`, { ok: "Rewrite" });
    if (!ok) return;
  }
  const roles = await confirmRoles(s);
  if (roles === null) return;
  await run(s, "story/write", roles ? { roles } : {}, `Writing session ${s.number}'s summary. This takes a few minutes; you can leave this page.`);
}

async function stop(s) {
  const label = s.number ? `session ${s.number}` : "this recording";
  const ok = await confirmDialog(`Stop recording ${label}?`,
    "<p>The bot leaves the voice channel and posts in the session's channel. Transcription starts right away, by itself.</p>", { ok: "Stop recording", danger: true });
  if (!ok) return;
  const r = await run(s, "stop", {}, `Stopped. Transcribing ${label} now.`);
  // Stay with the session: its page shows the transcription and what happens next.
  if (r && r !== true && r.session) openSession(r.session);
}

async function retranscribe(s) {
  const ok = await confirmDialog(`Re-transcribe session ${s.number}?`,
    "<p>Speech-to-text runs again on every clip, replacing the transcript. This takes about as long as the first time. The summary isn't rewritten unless you ask.</p>", { ok: "Re-transcribe" });
  if (ok) run(s, "process", { retranscribe: true }, `Re-transcribing session ${s.number}…`);
}

async function post(s) {
  const r = await run(s, "story/import", {});
  if (r && r !== true) {
    const headless = status?.foundry?.headless && status.foundry.headless.mode !== "off";
    toast(r.foundryConnected
      ? `Sent “${r.title}” to Foundry. The session shows “In Foundry” once Foundry confirms the journal entry.`
      : headless
        ? `ScribBot will connect to Foundry to import “${r.title}”.`
        : `Waiting for Foundry to confirm “${r.title}”. Open the world as GM and check the journal. If it's missing, choose Import ScribBot Session in the journal sidebar.`, r.foundryConnected || headless ? "ok" : "err");
  }
}

/** The bot posts session content to Discord only when asked here: pick what and where. */
async function postToDiscord(s, preselect) {
  let guilds;
  try {
    guilds = (await api("GET", "/api/admin/discord")).guilds || [];
  } catch (err) {
    return toast(err.message, "err");
  }
  const guild = guilds.find((g) => g.id === s.guildId);
  if (!guild) return toast("The bot isn't in this session's Discord server (or isn't logged in).", "err");
  if (!guild.text.length) return toast("The bot can't post in any channel of that server.", "err");
  const kinds = [
    ["story", "Summary", s.hasStory, "attached as Markdown"],
    ["transcript", "Transcript", s.hasTranscript, "the whole session, attached as Markdown"],
  ].filter(([, , ok]) => ok);
  const pick = preselect && kinds.some(([k]) => k === preselect) ? preselect : kinds[0][0];
  const review = (k) => (s.reviewRequired && s[`${k}Review`] && s[`${k}Review`].state !== "approved") ? " (not approved for Foundry yet)" : "";
  const r = await openDialog(`<form><h3>Post session ${s.number} to Discord</h3>
    <fieldset class="field plain-fieldset"><legend>What</legend>
      ${kinds.map(([k, label, , hint]) => `<label class="check"><input type="radio" name="what" value="${k}" ${k === pick ? "checked" : ""}>
        ${esc(label)}${esc(review(k))} <small class="muted">${esc(hint)}</small></label>`).join("")}</fieldset>
    <label class="field"><span>Channel</span><select name="channelId">
      ${channelOptions(guild.text, s.textChannelId)}</select>
      <small>Everyone who can read the channel sees it.</small></label>
    <div class="actions"><button value="cancel" formnovalidate>Cancel</button><button class="primary" value="ok">Post</button></div></form>`);
  if (!r) return;
  await attempt(() => api("POST", `/api/admin/sessions/${encodeURIComponent(s.id)}/discord`, r.data),
    (x) => `Posted to #${x.channelName}.`);
}

/** `<option>`s for the channels the bot can post in: voice channels' chat first (preferred), then text channels. */
function channelOptions(channels, selected) {
  const opt = (t, prefix) => `<option value="${esc(t.id)}" ${t.id === selected ? "selected" : ""}>${prefix}${esc(t.name)}</option>`;
  const voice = channels.filter((t) => t.kind === "voice");
  const text = channels.filter((t) => t.kind !== "voice");
  const group = (label, items, prefix) => items.length ? `<optgroup label="${label}">${items.map((t) => opt(t, prefix)).join("")}</optgroup>` : "";
  return group("Voice channel chat", voice, "🔊 ") + group("Text channels", text, "#");
}

async function merge(s) {
  const candidates = list.filter((x) => x.id !== s.id && x.guildId === s.guildId && !x.deletedAt && x.mergedInto == null && x.startedAt < s.startedAt);
  if (!candidates.length) return toast("There's no earlier session in this server to merge into.", "err");
  const r = await openDialog(`<form><h3>Merge session ${s.number} into…</h3>
    <p class="muted small">Use this when one game was recorded as two sessions (for example after a restart). Session ${s.number}'s lines and chat are
      added to the session you pick, after the gap; its files are kept and the other session's originals are backed up as <code>*.premerge-${s.number}</code>.
      Both must be transcribed. Session ${s.number} then appears as part of the other one.</p>
    <label class="field"><span>The session it continues</span><select name="into" required>
      ${candidates.map((c) => `<option value="${esc(c.id)}">#${c.number} · ${esc(when(c.startedAt))} · ${esc(displayTitle(c))}</option>`).join("")}
    </select></label>
    <div class="actions"><button value="cancel" formnovalidate>Cancel</button><button class="primary" value="ok">Merge</button></div></form>`);
  if (!r) return;
  const res = await run(s, "merge", { into: r.data.into });
  if (res && res !== true) showText("Merged", res.message.replace(/\*\*/g, ""));
}

/** The trash settings from .env (Settings → Storage and retention): how long it keeps a session, and whether to say so first. */
async function trashSettings() {
  try {
    const cfg = await api("GET", "/api/config");
    const value = (key) => {
      const v = cfg.values?.[key]?.value;
      return v === undefined || v === "" ? cfg.settings.find((x) => x.key === key)?.default ?? "" : v;
    };
    const days = Number(value("TRASH_RETENTION_DAYS"));
    return { days: Number.isFinite(days) ? days : 14, confirm: value("TRASH_CONFIRM") !== "false", version: cfg.version };
  } catch {
    return { days: null, confirm: true, version: null }; // couldn't read .env: still ask
  }
}

/** "for 14 days, then deleted permanently" (or until deleted by hand when the trash never empties itself). */
const keptFor = (days) =>
  days === null ? "until the trash is emptied (see Settings → Storage and retention)"
  : days > 0 ? `for ${days} day${days === 1 ? "" : "s"}, then deleted permanently`
  : "until you delete it permanently (the trash never empties itself)";

async function trash(s) {
  const settings = await trashSettings();
  let hidden = false;
  if (settings.confirm) {
    const sent = s.storySentAt || s.storyJournalAt
      ? `<p class="notice warn">Its summary went to Foundry; that journal entry stays there.</p>` : "";
    const r = await openDialog(`<form><h3>Move session ${s.number} to the trash</h3>
      <p>Session ${s.number} will be kept in the trash <b>${esc(keptFor(settings.days))}</b>.
        Until then you can restore it from the Trash filter.</p>${sent}
      <p class="muted small">The number of days is set under Settings → Storage and retention.</p>
      <label class="check"><input type="checkbox" name="hide"> Don't show this again</label>
      <div class="actions"><button value="cancel" formnovalidate>Cancel</button><button class="primary danger" value="ok">Move to trash</button></div></form>`);
    if (!r) return;
    // Saved to .env (TRASH_CONFIRM=false); turned back on under Settings → Storage and retention.
    if (r.data.hide) hidden = await attempt(() => api("POST", "/api/config", { changes: { TRASH_CONFIRM: "false" }, version: settings.version }));
  }
  const kept = settings.days > 0 ? ` It's kept for ${settings.days} day${settings.days === 1 ? "" : "s"}.` : "";
  const again = hidden ? " That message won't be shown again; turn it back on under Settings → Storage and retention." : "";
  const ok = await attempt(() => api("DELETE", `/api/admin/sessions/${encodeURIComponent(s.id)}`), `Session ${s.number} moved to the trash.${kept}${again}`);
  fetchedAt = 0;
  if (ok && route.view !== "list") goBack();
  else refresh();
}

async function purge(s) {
  const ok = await confirmDialog(`Delete session ${s.number} permanently?`,
    "<p>Its folder in the trash is removed. This can't be undone.</p>", { ok: "Delete permanently", danger: true });
  if (!ok) return;
  await attempt(() => api("DELETE", `/api/admin/trash/${encodeURIComponent(s.id)}`), `Session ${s.number} deleted permanently.`);
  fetchedAt = 0;
  if (route.view !== "list") goBack();
  else refresh();
}

// ---------- new recording
async function newRecording() {
  let guilds;
  try {
    guilds = (await api("GET", "/api/admin/discord")).guilds || [];
  } catch (err) {
    return toast(err.message, "err");
  }
  if (!guilds.length) return toast("The bot isn't in any Discord server yet (or isn't logged in).", "err");
  const p = playing();
  const real = campaigns.filter((c) => !c.unassigned);
  const viewing = campaignFilter !== "all" && p && String(p.id) !== campaignFilter ? campaigns.find((c) => String(c.id) === campaignFilter) : null;
  const voiceOptions = (g) => g.voice.map((v) => {
    const who = v.members.length ? `${v.members.length}: ${v.members.map((m) => m.name).join(", ")}` : "empty";
    return `<option value="${esc(v.id)}" ${v.canJoin ? "" : "disabled"}>${esc(v.name)} (${esc(who)})${v.canJoin ? "" : " · no permission"}</option>`;
  }).join("");
  const pick = (g) => [...g.voice].filter((v) => v.canJoin).sort((a, b) => b.members.length - a.members.length)[0]?.id;
  const r = await openDialog(`<form><h3>New recording</h3>
    ${viewing ? `<p class="notice info small" style="margin:0">You were viewing ${esc(viewing.name)}. This recording goes to the campaign picked below.</p>` : ""}
    ${real.length ? `<label class="field"><span>Campaign</span><select name="campaignId" id="nr-campaign">
      ${real.map((c) => `<option value="${c.id}" ${p?.id === c.id ? "selected" : ""}>${esc(c.name)}${c.isDefault ? " (recording campaign)" : ""}${c.worldId ? "" : " · no Foundry world yet"}</option>`).join("")}
      </select><small id="nr-campaign-note">Numbered and filed under this campaign, with its character mappings. Picking another here changes only this recording.</small></label>`
      : `<p class="muted small" style="margin:0">No campaign yet: it's kept as unassigned until one exists. <a href="#campaigns">Set one up</a>.</p>`}
    <label class="field" ${guilds.length > 1 ? "" : "hidden"}><span>Discord server</span><select name="guildId" id="nr-guild">
      ${guilds.map((g) => `<option value="${esc(g.id)}">${esc(g.name)}${g.recording ? ` (recording session ${g.recording.number})` : ""}</option>`).join("")}</select>
      <small class="err-text" id="nr-guild-err" hidden></small></label>
    <label class="field"><span>Voice channel</span><select name="voiceChannelId" id="nr-voice" required></select>
      <small class="err-text" id="nr-voice-err" hidden></small></label>
    <label class="field"><span>Channel for the recording notice</span><select name="textChannelId" id="nr-text" required></select>
      <small id="nr-text-help">The bot posts that it's recording here, as <code>/scrib start</code> would. Everyone who can read this channel sees the notice.</small>
      <small class="err-text" id="nr-text-err" hidden></small></label>
    <p class="notice warn small" style="margin:0">Make sure everyone at the table has agreed to be recorded.</p>
    <div class="actions"><button value="cancel" formnovalidate>Cancel</button><button class="primary" value="ok">● Start recording</button></div></form>`,
  {
    onOpen: (dlg) => {
      const q = (id) => dlg.querySelector(id);
      const say = (id, text) => { q(id).hidden = !text; q(id).textContent = text || ""; };
      const fill = () => {
        const g = guilds.find((x) => x.id === q("#nr-guild").value) || guilds[0];
        q("#nr-voice").innerHTML = voiceOptions(g);
        const best = pick(g);
        if (best) q("#nr-voice").value = best;
        // Default to the chosen voice channel's own chat, then the channel this server used last time.
        const chat = (id) => g.text.some((t) => t.id === id) ? id : null;
        const voiceSel = q("#nr-voice");
        q("#nr-text").innerHTML = channelOptions(g.text, chat(voiceSel.value) ?? g.lastTextChannelId);
        voiceSel.onchange = () => { if (chat(voiceSel.value)) q("#nr-text").value = voiceSel.value; };
        say("#nr-guild-err", g.recording ? `Already recording session ${g.recording.number} in this server. Stop it first, or pick another server.` : "");
        say("#nr-voice-err", !g.voice.length ? "This server has no voice channels the bot can see."
          : !best ? "The bot can't join any voice channel here. Give it the Connect and Speak permissions." : "");
        say("#nr-text-err", g.text.length ? "" : "The bot can't post in any channel here. Give it the Send Messages permission.");
        const blocked = Boolean(g.recording) || !best || !g.text.length;
        q("button.primary").disabled = blocked;
      };
      q("#nr-guild").addEventListener("change", fill);
      fill();
    },
  });
  if (!r) return;
  toast("Joining the voice channel…");
  const body = { ...r.data };
  if (r.data.campaignId) body.campaignId = Number(r.data.campaignId);
  else delete body.campaignId;
  const res = await attempt(() => api("POST", "/api/admin/sessions", body), (x) => `Recording session ${x.session.number}.`);
  fetchedAt = 0;
  if (res && route.view !== "list") go("#sessions");
  refresh();
  return res;
}

// ---------- one session's page
async function loadDetail(id, initial = true) {
  if (initial && detail?.id !== id) {
    detail = list.find((x) => x.id === id) || null;
    detailKey = "";
    readerKey = "";
    // Show what the list already knows at once; the full page (files, speakers) follows.
    if (detail) renderDetail();
    else setHtml($("s-detail"), `<p class="muted">Loading…</p>`);
  }
  try {
    detail = await api("GET", `/api/admin/sessions/${encodeURIComponent(id)}`);
  } catch (err) {
    const known = list.find((x) => x.id === id);
    if (!known) {
      setHtml($("s-detail"), `<div class="card-head"><button data-act="back">← Session history</button></div>
        <p class="notice err">${esc(err.status === 404 ? "There's no such session. It may have been deleted permanently." : err.message)}</p>`);
      return;
    }
    detail = { ...known, files: null, offlineError: err.message };
  }
  if (route.view !== "detail" || route.session !== id) return;
  // A session moved to another campaign keeps its id: fix the link quietly.
  const href = sessionHref(detail);
  if (location.hash !== href) history.replaceState(null, "", href);
  renderDetail();
}

function renderDetail() {
  const s = detail;
  const el = $("s-detail");
  if (!s) return;
  const st = sessionState(s, ctx());
  const d = delivery(s);
  const end = s.endedAt ? Date.parse(s.endedAt) : null;
  if (!el.querySelector("#d-head") || detailKey !== s.id) {
    detailKey = s.id;
    el.innerHTML = `<div class="card-head"><button data-act="back">← Session history</button></div>
      <div id="d-head"></div><div id="d-state"></div>
      <div class="session-workspace">
        <section class="dsec" aria-labelledby="d-sum-h"><div class="card-head"><h2 id="d-sum-h">Summary</h2><span class="spacer"></span><span id="d-sum-actions"></span></div>
        <div id="d-summary"></div></section>
        <div class="session-tools">
          <section class="dsec" aria-labelledby="d-del-h"><div class="card-head"><h2 id="d-del-h">Delivery</h2></div><div id="d-delivery"></div></section>
          <details class="dsec" id="d-more-wrap" ${window.matchMedia("(min-width: 981px)").matches ? "open" : ""}><summary><h2>Transcript, speakers and notes</h2></summary><div id="d-more"></div></details>
          <details class="dsec" id="d-manage-wrap"><summary><h2>Manage session</h2></summary><div id="d-manage"></div></details>
        </div>
      </div>`;
  }
  setHtml($("d-head"), `<div class="detail-head">
      <div><h1 class="detail-title">${esc(displayTitle(s))}</h1>
        <div class="muted">Session ${s.number}${s.campaign ? ` · ${esc(s.campaign)}` : ""} · ${esc(when(s.startedAt))}${end ? ` · ${dur((end - Date.parse(s.startedAt)) / 1000)}` : ""}${s.recordings > 1 ? ` · ${s.recordings} recordings` : ""}</div></div>
      <span class="spacer"></span>
      <div class="row">${st.key === "live" ? `<span class="pill rec">Recording · <span data-elapsed="${esc(s.startedAt)}">${dur((Date.now() - Date.parse(s.startedAt)) / 1000)}</span></span>` : stateBadge(st)}
        ${st.action && !["read-summary"].includes(st.action.act) ? actionButton(s, st) : ""}</div>
    </div>`);
  setHtml($("d-state"), `<p class="state-detail">${esc(st.detail)}</p>${busyBar(s)}
    ${s.error && s.mergedInto == null && st.key !== "failed" ? `<div class="notice warn small">${esc(s.error)}</div>` : ""}
    ${s.offlineError ? `<div class="notice warn small">${esc(s.offlineError)}</div>` : ""}`);

  // The summary leads, read as Foundry shows it; redrawn only when it changes.
  const off = readOnly ? "Start the bot first." : null;
  const busy = s.recording || s.processing;
  const reviewWhy = off || (!s.hasStory ? "No summary yet." : null);
  setHtml($("d-sum-actions"), s.hasStory
    ? `<button data-act="review-story" data-id="${esc(s.id)}" ${reviewWhy ? "disabled" : ""} title="${esc(reviewWhy || "Correct it and approve it for Foundry")}">Review and edit</button>
       <button data-act="write-story" data-id="${esc(s.id)}" ${off || busy || llmProblem(status) ? "disabled" : ""} title="${esc(off || (busy ? "Wait until it's finished." : llmProblem(status)) || "ScribBot writes a new one; this one is kept")}">Rewrite…</button>` : "");
  const key = `${s.id}|${s.hasStory}|${s.storyReview?.state}|${s.storyReview?.approvedAt}|${s.summarizedAt}|${s.status}|${readOnly}`;
  if (key !== readerKey) {
    readerKey = key;
    if (s.hasStory && !s.deletedAt && readOnly) {
      $("d-summary").innerHTML = `<p class="muted">The summary is written. Start the bot to read it here; meanwhile it's <code>story\\summary.story.md</code> in the session's folder.</p>`;
    } else if (s.hasStory && !s.deletedAt) renderReader($("d-summary"), s.id);
    else $("d-summary").innerHTML = `<p class="muted">${esc(s.processing ? "Not written yet: it's on its way." : !s.hasTranscript ? "There's no transcript yet, so no summary." : "No summary yet.")}</p>`;
  }

  setHtml($("d-delivery"), deliveryHtml(s, d));

  // Keep the transcript, speakers, notes and files in place while someone types.
  const more = $("d-more");
  if (!more.contains(document.activeElement) || !document.activeElement.matches("input, textarea")) setHtml(more, moreHtml(s));
  setHtml($("d-manage"), manageHtml(s));
}

function deliveryHtml(s, d) {
  if (!s.hasStory) return `<p class="muted">When the summary is ready, you can review it here and choose when to post it to Foundry. Nothing goes to Discord unless you post it.</p>`;
  const step = (ok, label, text) => `<li class="${ok ? "done" : ""}"><span class="step-icon" aria-hidden="true">${ok ? "✓" : "○"}</span><b>${label}</b> <span class="muted">${text}</span></li>`;
  const approval = d.approval === "unknown" ? step(false, "Approval", "unknown while the bot is down")
    : d.approval === "not-required" ? step(true, "Approval", "optional")
    : d.approval === "approved" ? step(true, "Approved", esc(when(d.approvedAt)))
    : d.approval === "changed" ? step(false, "Approval", `<span class="warn-text">changed since it was approved ${esc(when(d.approvedAt))}; approve it again</span>`)
    : step(false, "Approval", `<span class="warn-text">waiting for your review</span>`);
  const sent = s.storySentAt ? step(true, "Sent", esc(when(s.storySentAt))) : step(false, "Sent", "not yet");
  const confirmed = d.receipt === "confirmed"
    ? step(true, "In Foundry", `as “${esc(d.journalName || "the journal")}”, confirmed ${esc(when(d.confirmedAt))}`)
    : d.receipt === "sent" ? step(false, "In Foundry", `<span class="warn-text">not confirmed yet</span>. A GM or the bridge user needs the world open with “Import summaries automatically” on.`)
    : step(false, "In Foundry", "not yet");
  const stale = d.stale ? `<p class="notice warn small">The last post predates this approval or edit. Post the current version to update Foundry.</p>` : "";
  const off = readOnly ? "Start the bot first." : null;
  const needs = d.approval === "pending" || d.approval === "changed";
  const postWhy = off || (needs ? "Review and approve it first." : null);
  const foundryDown = status?.monitor?.bot === "online" && status?.foundry && !status.foundry.sockets && !(status.foundry.headless && status.foundry.headless.mode !== "off");
  return `<ol class="steps">${approval}${sent}${confirmed}</ol>${stale}
    ${foundryDown ? `<p class="muted small">Foundry isn't connected now. Posting still works: it's imported the next time a GM or the bridge user opens the world, or import it from Foundry's journal sidebar (Import ScribBot Session). <a href="#system">Check the connection</a>.</p>` : ""}
    <div class="row">
      ${needs ? `<button class="primary" data-act="review-story" data-id="${esc(s.id)}" ${off ? "disabled" : ""}>Review summary</button>` : ""}
      <button ${needs ? "" : d.receipt ? "" : `class="primary"`} data-act="post-story" data-id="${esc(s.id)}" ${postWhy ? "disabled" : ""} title="${esc(postWhy || (d.receipt ? "Send it again: updates the same journal entry" : "Creates its journal entry"))}">${d.receipt && !d.stale ? "Post to Foundry again" : "Post to Foundry"}</button>
      <button data-act="discord" data-id="${esc(s.id)}" ${off ? "disabled" : ""} title="Post the summary or transcript in a Discord channel">Post to Discord…</button>
    </div>`;
}

function moreHtml(s) {
  const people = s.participants?.length
    ? `<div class="chips">${s.participants.map((p) => `<div class="chip">${esc(p.displayName)}<small>${p.isGm ? "GM" : esc(p.character || "unmapped")}</small></div>`).join("")}</div>`
    : `<span class="muted">${s.recording ? "Shown on the System tab while recording." : "–"}</span>`;
  const files = s.files
    ? (s.files.length ? `<table><tbody>${s.files.map((f) => `<tr><td><code>${esc(f.name)}</code></td><td style="text-align:right">${bytes(f.bytes)}</td></tr>`).join("")}</tbody></table>` : `<span class="muted">No files.</span>`)
    : `<span class="muted">${esc(s.offlineError || "")}</span>`;
  const can = (name) => (s.previews || []).includes(name);
  const dis = readOnly ? "disabled" : "";
  return `<div class="detail-grid">
      <div class="stack">
        <div class="row"><b>Transcript</b>
          ${can("transcript.md") ? `<button data-act="preview" data-id="${esc(s.id)}" data-name="transcript.md">Read transcript</button>` : `<span class="muted">${s.hasTranscript ? "only as JSON" : "not yet"}</span>`}</div>
        <div class="row"><b>Chat log from Foundry</b> <span class="${s.hasChatlog ? "ok-text" : "muted"}">${s.hasChatlog ? "captured; the summary uses it" : "not captured"}</span></div>
        <div><b>Speakers</b>${people}</div>
        <div class="row small muted">Audio ${s.audioPurged ? "deleted after transcription" : "kept"} · ${s.clips ?? "–"} clips</div>
      </div>
      <div class="stack">
        <label class="field"><span>Title</span><input id="d-title" maxlength="200" value="${esc(s.title || "")}" placeholder="e.g. The Sunken Keep" ${dis}></label>
        <label class="field"><span>Notes</span><textarea id="d-notes" maxlength="5000" style="min-height:90px;font-family:inherit" ${dis}>${esc(s.notes || "")}</textarea></label>
        <div class="row"><button data-act="save-labels" data-id="${esc(s.id)}" ${dis}>Save title and notes</button></div>
      </div>
    </div>
    <details><summary class="muted">Files${s.folder ? ` in <code>${esc(s.folder)}</code>` : ""}</summary>${files}</details>`;
}

function manageHtml(s) {
  const groups = actionsFor(s).filter((g) => g.group !== "Summary");
  return groups.map((g) => `<ul class="manage">${g.items.filter((a) => a.act !== "open").map((a) =>
    `<li><button data-act="${a.act}" data-id="${esc(s.id)}" ${a.why ? "disabled" : ""} class="${a.danger ? "danger" : ""}">${esc(a.label)}</button>
      <span class="muted small">${esc(a.why || a.hint || "")}</span></li>`).join("")}</ul>`).join("");
}

async function saveLabels(s) {
  const body = { title: $("d-title").value, notes: $("d-notes").value };
  const r = await attempt(() => api("PATCH", `/api/admin/sessions/${encodeURIComponent(s.id)}`, body), "Saved.");
  if (r) {
    document.activeElement?.blur();
    fetchedAt = 0;
    refresh();
  }
}

async function preview(s, name) {
  try {
    const r = await api("GET", `/api/admin/sessions/${encodeURIComponent(s.id)}/preview/${encodeURIComponent(name)}`);
    showText(`Session ${s.number}: ${name === "story.md" ? "summary" : name.replace(/\.md$/, "")}`, r.text, r.truncated ? "Only the first 512 KB is shown." : "");
  } catch (err) {
    toast(err.message, "err");
  }
}

async function moveCampaign(s) {
  const others = campaigns.filter((c) => c.id !== s.campaignId && !c.unassigned);
  const r = await openDialog(`<form><h3>Move session ${s.number} to another campaign</h3>
    <p class="muted small">Its folder, with all its recordings, moves to the other campaign, where it gets the next free number.
      Use this for a recording filed under the wrong world, or one made before Foundry was connected. Its Foundry journal, if any, stays where it is.</p>
    <label class="field"><span>Campaign</span><select name="campaignId" required>
      ${others.map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join("")}</select></label>
    <div class="actions"><button value="cancel" formnovalidate>Cancel</button><button class="primary" value="ok">Move</button></div></form>`);
  if (!r) return;
  await run(s, "campaign", { campaignId: Number(r.data.campaignId) }, (x) => `Moved; it is now session ${x.session.number} of ${x.session.campaign}.`);
}
