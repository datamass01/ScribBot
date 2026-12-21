// The Console shell: routes, the shared /status poll and the header (any live recording, and one
// readiness pill). Polling stops while the page is hidden, so an idle tab costs the bot nothing.
// Routes are in state.js: #sessions (and each session's page), #campaigns, #system and #settings;
// the old #campaign, #monitoring and #configuration links still work.
import { $, api, esc, setHtml } from "./util.js";
import { parseRoute, readiness, recoveryLink, sessionHref } from "./state.js";
import * as sessions from "./sessions.js";
import * as campaign from "./campaign.js";
import * as monitoring from "./monitoring.js";
import * as configuration from "./config.js";

const TABS = { sessions, campaign, monitoring, configuration };
const POLL_MS = 3000;
let current = null;
let timer = null;
let status = null;
let lastHash = location.hash;

function showRoute(route) {
  const name = TABS[route.tab] ? route.tab : "sessions";
  if (current && current !== name) TABS[current].hide?.();
  for (const [key, mod] of Object.entries(TABS)) {
    const active = key === name;
    $(`tab-${key}`).hidden = !active;
    const link = document.querySelector(`[data-tab="${key}"]`);
    if (active) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
    if (active) mod.show($(`tab-${key}`), status, route);
  }
  current = name;
  document.title = `${document.querySelector(`[data-tab="${name}"]`).dataset.title} · ScribBot Console`;
}

function renderHeader(s) {
  const recs = s.recordings || [];
  // One compact link back to the live session from every page (or to Sessions when there are several).
  setHtml($("live-link"), recs.length === 1
    ? `<a class="pill rec" href="${sessionHref({ id: recs[0].sessionId, campaignId: null })}" title="Recording in ${esc(recs[0].channel)} (${esc(recs[0].guild)})">Recording #${recs[0].number}</a>`
    : recs.length ? `<a class="pill rec" href="#sessions" title="${esc(recs.map((r) => `Session ${r.number}: ${r.channel} (${r.guild})`).join("\n"))}">${recs.length} recording</a>` : "");
  const ready = readiness(s);
  const problems = ready.items.filter((i) => i.tone !== "ok");
  const issue = problems.find((p) => p.tone === ready.tone);
  const link = issue && recoveryLink(issue, s, current === "configuration" ? "#sessions" : location.hash);
  const label = link ? link.label + (problems.length > 1 ? ` +${problems.length - 1}` : "") : "Ready";
  const href = problems.length > 1 ? "#sessions" : link?.href || "#system";
  const hint = problems.map((p) => p.text).join("\n") || "View system status";
  setHtml($("health"), `<a class="pill ${ready.tone}" href="${esc(href)}" title="${esc(hint)}">${esc(label)}</a>`);
  const alerts = (s.warnings || []).length;
  $("alert-count").hidden = !alerts;
  $("alert-count").textContent = alerts;
  $("alert-count").title = `${alerts} warning${alerts === 1 ? "" : "s"}`;
  const pending = Object.keys(s.console?.pendingRestart || {}).length;
  $("config-badge").hidden = !pending;
  $("config-badge").textContent = "restart";
}

async function poll() {
  clearTimeout(timer);
  if (document.visibilityState === "hidden") return;
  try {
    status = await api("GET", "/status");
    renderHeader(status);
    TABS[current]?.update?.(status);
  } catch {
    setHtml($("health"), `<span class="pill err">Console not answering</span>`);
  }
  timer = setTimeout(poll, POLL_MS);
}

// Leaving a page with unsaved review edits asks first; saying no puts the address back.
window.addEventListener("hashchange", async () => {
  const route = parseRoute(location.hash);
  const ok = await (TABS[current]?.beforeLeave?.(route) ?? true);
  if (!ok) {
    history.replaceState(null, "", lastHash);
    return;
  }
  lastHash = location.hash;
  showRoute(route);
});
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") poll();
  else clearTimeout(timer);
});

// The skip link moves focus without touching the address (a #main hash would be read as a route).
$("skip-link").addEventListener("click", (e) => {
  e.preventDefault();
  $("main").focus();
});

showRoute(parseRoute(location.hash));
poll();
