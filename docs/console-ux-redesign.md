# ScribBot Console redesign plan

## Design goal

A GM returning after months away should be able to identify the campaign, start tonight's recording, or finish last game's recap without remembering how ScribBot works. Keep Sessions as the landing page. Put the current task above the archive so there is no extra dashboard to navigate through.

## What gets in the way today

I inspected the Console source and rendered Sessions in Edge with synthetic data, including two campaigns, long titles and a worker configured to start on demand. These are usability findings to test with returning GMs. Live recording and delivery were outside this review.

| Observation | Consequence | Priority |
| --- | --- | --- |
| The header names the campaign being played, the list defaults to all campaigns, and the recording dialog defaults to the campaign being played. | Filtering to an older campaign can leave the next recording pointed elsewhere. | 1 |
| The header showed “worker offline” for an idle, auto-starting worker. Monitoring already explains this state. | A GM may troubleshoot a healthy setup right before play. | 1 |
| One desktop row read “complete”, “T C S”, “summary: review” and “Review”. Needs attention only catches failures and required reviews. | The user has to work out what finished and what still needs doing. | 1 |
| At 390 px the sticky header grew from 54 to 127 px. The table needed 355 px inside 324 px, even with Files and Foundry hidden. | Actions can fall outside the visible area and delivery status disappears. | 1 |
| Details and review open below the list. The URL identifies only the tab. The action menu mixes posting, processing, editing and trash. | Returning to one session or finding the right command takes extra work. | 2 |

## Proposed first screen

Illustrative desktop layout with no recording in progress

```text
ScribBot    Sessions    Campaigns                      System    Settings

Recording campaign   Sunken Keep ▾                     [New recording]
Discord connected · Transcription starts automatically

Continue where you left off
#15  The Last Gate                                  [Review summary]
Nov 11 · Summary ready · Waiting for your approval before Foundry can import it

Session history                  [All campaigns ▾] [Search title or #]
All    Needs attention (1)    Trash
#15  The Last Gate      Nov 11     Awaiting review    [Review summary]
#14  Glass Harbor       Oct 28     Foundry confirmed  [Read summary]
#13  The Crossing       Oct 14     Transcript ready   [Write summary]
```

Keep the history filter independent and explicitly labeled. Changing the recording default is a deliberate action. Explain when Foundry selected it automatically. Always show the destination in the start dialog. If the history filter differs, show “Viewing Winter. Recording will go to Sunken Keep” with a campaign selector. A one-session override leaves the default alone.

Show one prominent task for the recording campaign. Prioritize live recordings across all campaigns, then work in progress, failures, required reviews and finally the latest recap. Show each live server separately. Include a count linking to other outstanding items across campaigns. Never treat an optional unwritten summary as a failure. With no history, explain where the first transcript will appear. With no search results, offer Clear filters.

## Three paths to prototype

1. **Start tonight's game.** New recording opens one short form with campaign, Discord server, voice channel and notice channel. Keep the consent reminder and explain who sees the notice. Show missing permissions or unavailable channels beside the affected field. On success replace the prompt with the live session number, campaign, channel, elapsed time and Stop recording. Keep a compact link back to the live session on every tab.
2. **Finish last game.** After stopping, stay on the session. Show transcription progress and what happens automatically next. Open the existing editor and Foundry preview from Review summary. Retain draft protection, explicit approval and separate Discord sharing. After sending, keep the receipt visible through refresh. A GM should know whether it is safe to leave or whether action is required.
3. **Find an old recap.** Search by title or number, narrow by campaign and open a session via a real link. Lead with the readable summary when available. Put transcript, chat log, speakers and notes one level below. Back restores the search, filter, scroll and focus. Keep merge, move, re-transcribe and trash under Manage session with consequences explained before confirmation.

### One shared rule for session labels and actions

Use the same calculation in the list, continuation prompt and detail view. Apply read-only, deleted, merged and busy restrictions before offering actions. Keep backend permissions authoritative.

| Situation | Main label | Primary action or feedback |
| --- | --- | --- |
| Live | Recording · elapsed time | Stop recording |
| Processing | Transcribing or Writing summary | Show available progress and automatic next step |
| Failed | Name the failed step when known | Resume if available, otherwise explain how to fix it |
| Transcript only | Transcript ready | Write summary, or Read transcript if summaries are disabled |
| Approval required | Review needed or Changed since approval | Review summary |
| Ready to send, no current delivery | Ready for Foundry | Post to Foundry |
| Sent without acknowledgement | Waiting for Foundry | Show sent time and Check connection. Avoid prompting a duplicate send |
| Confirmed | In Foundry | Read summary with journal name and confirmation time |

Keep approval, sending and confirmation distinct. Preserve Approve only where available. If the current version differs from the confirmed one, label the older receipt accordingly. For disconnected or unconfigured Foundry, keep the recap readable and explain delivery options. Never post to Discord automatically.

## Layout and navigation

- Use the session title as the strongest text in history, with date, number and campaign secondary. Give untitled sessions a date-based name. Replace file initials with named links in detail. Reserve the accent color for the next action, red for errors and destructive controls. Pair color with words.
- At narrow widths use stacked rows with the action and delivery state on their own line. Keep the header compact. Switch the review editor between Edit and Preview without losing the cursor or draft. Ensure sticky controls never cover focused fields.
- Keep Campaigns focused on the default campaign, players and characters. Group Foundry connection details below them. Rename Monitoring to System and Configuration to Settings, retaining existing URLs. Move audio cleanup and folder migration into System maintenance with contextual links when needed.
- Use one readiness message with a link to diagnostics. Distinguish an idle worker from a failed start. Explain the affected task when Discord, transcription, summary generation or Foundry is unavailable. Keep unaffected tasks accessible. Link directly to the relevant setup check and provide a route back.

## Delivery order and acceptance checks

1. **Clarify status first.** Extract shared display rules from `app.js`, `monitoring.js` and `sessions.js`. Add fixture tests for the table above plus offline, auto-start, paused, multiple live servers, changed approval and stale receipts. Verify that no row says complete while review is pending.
2. **Prototype the landing page and recording flow.** Update `index.html`, `sessions.js` and `app.css`. Reuse the current APIs. Check empty, busy and populated libraries at 390, 768 and 1366 px, at 200% zoom and with keyboard alone. No horizontal scrolling for core actions. Polling must preserve focus and avoid repeated screen reader announcements.
3. **Connect history, review and delivery.** Add campaign-qualified session routes in `app.js` using stable identifiers. Preserve existing tab links. Integrate `review.js` and verify Back, reload, unsaved changes, approval without sending, delayed acknowledgement and manual sharing with simulated endpoints.
4. **Simplify administration.** Update `campaign.js`, `config.js` and `monitoring.js`. Test that a user can correct a missing setting, see whether a restart is needed and return to the original task. Update Console documentation and screenshots after validation.

### Validate before committing to the full redesign

Run the current UI and prototype with five occasional GMs using equivalent sample campaigns and alternate the order. Give goals without naming controls. Ask them to start a game while viewing another campaign, finish a pending recap, explain whether it reached Foundry, and retrieve an older transcript. Record first clicks, time, wrong turns and requests for help.

Proposed targets are four of five identifying the correct campaign and next step within ten seconds, four of five locating an old transcript within thirty seconds, and all five distinguishing sent from confirmed. Treat any wrong-campaign recording or accidental post as a release blocker. Rework the first point of confusion before expanding the redesign.

## Implementation status (2026-12-20)

Built, behind the same `/admin` API (one bot change: `/status` reports `worker.startFailedAt`).

1. **Status rules.** `console/scribconsole/static/state.js` holds the shared rules: session label and next action (`sessionState`), delivery steps (`delivery`), the landing task (`nextTask`), readiness (`readiness`) and routes. `bot/test/console-state.test.js` covers the table above plus offline, auto-start, a failed worker start, paused, several live servers, changed approval, stale receipts and an unknown review state while the bot is down. No row says complete while review is pending.
2. **Landing page and recording.** The Sessions tab now shows, in order: the recording campaign (with **Change…**), the readiness line (**Fix…** links go to the setup check, with a way back), one card per live recording, **Continue where you left off**, and the history. History rows stack at narrow widths. The start dialog names its campaign, warns when you're viewing another one, and shows missing permissions next to the field they affect.
3. **History, review and delivery.** Each session has a route (`#sessions/<campaign id>/<session id>`, `…/review`). Each session page shows the summary first, then the delivery steps, then the transcript, speakers and notes, then **Manage session**. Back restores the filter, search, scroll and focus. Leaving the review with unsaved edits asks first, and narrow screens switch between **Edit** and **Preview**.
4. **Administration.** The tabs are renamed to Campaigns, System and Settings, and the old links still work. Maintenance (purge audio, folder layout) moved to System. Campaigns puts the Foundry connection below players and characters.

Checked with a mock API in Edge at 390, 768 and 1366 px, and at 683 px as a stand-in for 200% zoom. Keyboard flows covered: open and back, the review leave prompt, the menu with Escape, and focus surviving polls. No core page scrolls sideways. The header is 83 px at 390 px (was 127).

**Not done yet:** the five-GM usability study and its targets, which need real people; and new screenshots in the Console documentation, which should follow that study.
