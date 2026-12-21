// System → Maintenance: jobs a GM runs rarely, kept off the Sessions tab. Purging expired audio
// now, and moving sessions into the current folder layout. Both go through the bot's /admin API.
import { api, attempt, esc, openDialog, toast } from "./util.js";

export async function purgeAudio() {
  return attempt(() => api("POST", "/api/admin/maintenance/purge-audio", {}), (r) => `Audio purged for ${r.purged} session(s).`);
}

/** How many sessions the folder layout update would move or rename (null: the bot can't say). */
export async function layoutPending() {
  try {
    return (await api("GET", "/api/admin/layout")).pending ?? 0;
  } catch {
    return null;
  }
}

export async function migrateLayout() {
  let plan;
  try {
    plan = await api("GET", "/api/admin/layout");
  } catch (err) {
    toast(err.message, "err");
    return null;
  }
  if (!plan.pending) {
    toast("Every session already uses the current folder layout.", "ok");
    return null;
  }
  const mb = Math.max(1, Math.round(plan.backupBytes / 1024 / 1024));
  const rowsHtml = plan.plan.map((g) => `<tr><td>${g.number}${g.newNumber !== g.number ? ` → ${g.newNumber}` : ""}</td>
      <td><code>${esc(g.campaign)}\\sessions\\${esc(g.id)}</code>${g.inTrash ? " <span class=\"muted\">(in the trash)</span>" : ""}${g.kind === "rename" ? " <span class=\"muted\">(renamed)</span>" : ""}</td>
      <td>${g.merged.length ? `+ session ${g.merged.join(", ")}` : ""}${g.notes.map((n) => `<div class="muted small">${esc(n)}</div>`).join("")}</td></tr>`).join("");
  const r = await openDialog(`<form><h3>Update folder layout</h3>
    <p>Each session's folder is <code>data\\campaigns\\&lt;world&gt;\\sessions\\&lt;session id&gt;\\</code>: in its campaign (named after
      the Foundry world) and named after its first recording's id, so renumbering never moves it. Sessions still in
      <code>data\\sessions\\&lt;id&gt;</code> move there; folders still named by number (<code>sessions\\012</code>) are renamed.
      Summaries and transcripts sit in that folder; each Discord recording goes in its <code>recordings\\</code> sub-folder,
      and merged recordings move in with the game they continue. Numbers, ids, Foundry journals and Discord stay as they are.</p>
    <p class="notice ok small" style="margin:0">${plan.backupBytes
      ? `Everything is copied to <code>${esc(plan.backupDir)}</code> first (about ${mb} MB).`
      : `The database is copied to <code>${esc(plan.backupDir)}</code> first; renamed folders keep their files as they are.`}</p>
    ${plan.warnings.map((w) => `<p class="notice warn small" style="margin:0">${esc(w)}</p>`).join("")}
    ${plan.busy ? `<p class="notice err small" style="margin:0">Not now: ${esc(plan.busy)}</p>` : ""}
    <div class="table-wrap" style="max-height:40vh;overflow:auto"><table><thead><tr><th>#</th><th>Folder</th><th></th></tr></thead><tbody>${rowsHtml}</tbody></table></div>
    <div class="actions"><button value="cancel" formnovalidate>Cancel</button>
      <button class="primary" value="ok" ${plan.busy ? "disabled" : ""}>Back up and update ${plan.pending} session${plan.pending === 1 ? "" : "s"}</button></div></form>`, { wide: true });
  if (!r) return null;
  toast("Backing up and updating…");
  return attempt(() => api("POST", "/api/admin/layout/migrate", {}), (x) => `Updated ${x.moved} session(s). Backup: ${x.backupDir}`);
}
