# Usage Pace

[![BB](https://img.shields.io/badge/bb-0.44%2B-blue)](https://getbb.app)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

Tells you if the current burn rate lasts until each quota window resets. If the rate does not last, it tells you when the quota runs out and how long you will be without quota.

This fork of [Usage Pace by Charles Lee](https://github.com/chug2k/bb-plugin-usage-pace) adds multiple quota accounts, provider pools, read-only Codex banked resets and Claude limit resets, with account-specific details and an optional server-only view.

Originally a fork of [Usage Bar](https://github.com/dmitriikapustin/bb-plugins-by-kapustin/tree/main/plugins/usage-bar) by Dmitrii Kapustin (MIT). The pace calculation and the usage-card integration are new. The optional footer strip, the dialog, the token totals and the CLI come from Usage Bar. The Grok Build usage comes from [Grok Build Usage](https://github.com/MacHatter1/bb-plugin-grok-build-usage) by MacHatter1 (MIT).

## What it shows

**In bb's usage card** (the built-in Provider usage card in the sidebar footer):

- Each window's bar gets a tick at **even pace**: where the bar would be if you used the quota at an exact even rate.
- The part of the bar between the fill and the tick shows the difference. It is **red** when you are ahead of pace, and light grey (headroom) when you are under pace.
- Hover a row to see the delta under the dates. The row stays open while the pointer is anywhere in the list of rows, so moving between rows does not flicker. On a touch screen (or with the keyboard), tap the row: bb expands it, and the delta shows under bb's reset time:

```
7d    [█████████|██········]  44%   5d 2h
               17% ahead of pace (1d 4h)
        runs out Sun 00:03 · 2d 15h without quota
```

The first line is the difference from even pace, in percentage points and in time. The second line is the time without quota before the reset, or the daily budget that lasts.

Usage Pace also adds a tab for each provider whose bb provider reports no usage. Each tab gets the tick, the band and the hover lines.

- [Grok Build](#grok-build): the credit window.

bb's own Antigravity provider shows Google Antigravity usage, so Usage Pace adds no Antigravity tab. See [Google Antigravity](#google-antigravity).

Usage Pace can also [choose each new thread's model and effort, and adjust the effort before later turns](#model-autopilot), from this usage.

The card belongs to another plugin. Usage Pace only adds nodes to it, and reads the card's own data (`bb--provider-usage` `getUsage`, with the visible provider IDs and cached measurements), so the labels always match. If a bb update changes the card's markup, the tick and the delta stop showing, and nothing else breaks.

**Optional compact footer card.** Turn on *Also show the Usage Pace strip in a sidebar footer card* in the plugin settings, then reload the app UI. Usage Pace registers a disclosure through bb's supported sidebar footer API, not by inserting into bb's footer markup. The host places the bordered card above the footer buttons, including in bb 0.47's macOS desktop layout.

The card is one row until you select it:

```
⚡ Usage pace              OpenCode 96% monthly ⌃
```

The row names the current quota window with the highest used percentage, across every account and window of the card, including windows the details don't list. Stale readings and passed resets are left out. It shows `Usage unknown` when no reading is current, and the figure turns amber when that window has the warning the details show for it: near its limit (80% used) or projected to pass 85% by its reset. Select the row to show the details above it, and select it again to return to one row. In a narrow sidebar the figure wraps under `Usage pace`, and long names wrap instead of being cut off. In the details, each provider account leads with pace, with one compact line per displayed quota window (provider icons represented by letters here):

```
C  W 0.7× pace · 52% used  ↺1
   S 0.5× pace · 32% used
X  W 1.6× pace · 78% used  ↺3
   ▲ 1d 16h short
G  ⌛ resets in 2h 14m
```

- The card opens **once at startup**, as that one row, when `showStrip` is on. bb allows only one footer disclosure open across all plugins and does not remember the choice across reloads. Opening **Provider usage** closes this strip; the **Usage Pace** footer icon brings it back. Background refreshes never expand the row, reopen the card or displace another card, and a reopened card starts as one row. Changing `showStrip` requires a UI reload to add or remove the footer icon; with it off at startup, no footer item is registered. Each device remembers the last `showStrip` it read, so when the startup settings read fails or takes over 5 seconds (a phone waking up, a slow tailnet link), the card still appears if it was on last time.
- Quota usage stays fresh while `showStrip` is on, even with the card closed: five-minute polling while the page is visible, refresh on focus/return to visibility, and a forced refresh when an exhausted account's reset passes. Saved-reset inventory reads run only while the card is expanded or the details dialog is open.
- **1.0× is even pace.** Below 1.0× means less quota consumed than even spending over the elapsed part of that window; above 1.0× means faster spending. For example, 11% used after about 21% of a week is `0.5× pace`. This is the account's average since window start, not recent burn or an exact agent-count recommendation. Shared account quotas can span machines, and session/model limits can override weekly headroom.
- `W` and `S`: weekly and five-hour session windows, shown in that order when present. The secondary percentage is quota **used**, not remaining. Missing windows stay absent. Providers with neither show their first window (`M` for monthly, `D` for daily, otherwise its label).
- Pace carries the existing risk colour; used percentages stay secondary and neutral. `near limit` means current use is at least 80%. `high projected use` means the forecast exceeds 85% by reset, without current usage being near a limit—for example, 5% used early in the week with 95% projected. Both retain a visible warning when no exhaustion countdown is shown. Rounding a multiplier to 1.0× does not change the unrounded forecast or risk verdict.
- `▲ 4h short`: at the reported pace, a window is projected to run out **four hours before reset**. The warning uses the earliest projected exhaustion across **all** windows, including hidden model limits. Hover for the window name and time until it runs out. Shortfall and numeric pace stay anchored to the last usage snapshot and are recalculated on refresh; the tooltip's run-out countdown ticks each minute. `out now (est.)` replaces the shortfall when the run-out estimate has passed, without implying confirmed exhaustion.
- `⌛` (amber hourglass): a window is confirmed exhausted. A countdown **replaces pace and quota percentages on the same line**, updating each minute to the **latest reset among exhausted windows**, including model-specific limits (`resets in 2h 14m`, or `resets in <1m`). Hover for individual window percentages and resets. If any exhausted window has a missing or invalid reset time, it shows `reset unknown`. When the countdown reaches zero, the plugin requests fresh usage once, bypassing its cache, and shows `awaiting refresh` until updated data establishes the new state—even if that refresh fails. The countdown describes scheduled quota renewal, not a guarantee of service availability.
- `too early` or `unknown`: a multiplier cannot be judged or the data may be stale/incomplete. Fresh reported percentages remain visible; stale or unobserved quota shows “usage unknown,” without a numeric pace claim, a zero-usage implication, or a stale forecast. Stale rows' tooltips, dialog details, and CLI text show the last successful reading's age (for example, `last read 29h ago`), or say that no successful reading is known. They name a source that couldn't refresh the account and include its reason when supplied, rather than advising another refresh immediately afterward. A reported exhausted or overshooting window still warns even if another window's pace is unknown. `other pace unknown` keeps uncertainty in an undisplayed window visible beside known selected windows; an undisplayed window that is only too early to judge, such as a monthly window that just reset, does not trigger it.

Status considers **all** reported windows, including model-specific limits not displayed in the strip. Healthy weekly pace never removes their warnings. Hover for full window names, reset times and run-out estimates; click or keyboard-activate the row for the full dialog. Accessible descriptions explain the multiplier and account-level constraints without relying on colour. The dialog opens directly to quota and reset details, with a single-row header. Token totals are available only through `bb usage-pace --tokens`; the UI no longer fetches them.

### Multiple accounts and pools (0.4.0)

Usage Pace discovers every `provider-usage.v1` source, including machine-local providers, Account Pooler, Claude Accounts, and its own Grok Build, Claude Code, and Codex sources. Accounts merge only by the provider-issued `accountKey`, never by email, label, or plan. A merged account prefers the freshest healthy measurement (`status: "ok"`, not stale) and lists all reporting sources and machines, including failed sources' messages. If no healthy measurement remains, it uses the newest observation as before. Unknown identities stay separate. Failed sources keep their last measurements, marked stale; healthy sources still show pace. Known accounts also keep their historical windows, timestamp, and omitted identity metadata through `expired` and `unauthenticated` results, with the source name and state as the reason. Explicit identity changes never inherit another account's windows or metadata. Measurements are fetched at most three at a time, with five-second source timeouts.

**Signed-out machines.** A plugin reports the machines where an account has no usable login through the discoverable `account-sign-ins.v1.listSignedOut` RPC (Claude Accounts 0.3.0 does), listing each machine's `providerId`, `accountKey`, `hostId`, `hostName` and a status of `unauthenticated` or `expired`. Usage Pace calls it on every collection with the same five-second limit as other sources; a failed or slow call adds nothing and never marks usage stale. Machines whose host is unknown or disconnected are skipped, and the live host name wins. When an account is healthy elsewhere, Usage Pace lists that machine under `signedOutHosts` instead of `hosts`. The strip row shows a warning line such as `signed out on scott-beelink-ubuntu` (or `login expired on …`), the dialog card says where to sign in, and `bb usage-pace` prints the same line under the account heading. Autopilot no longer counts the account as usable on that machine.

**Reading freshness (0.4.3).** A passed window reset makes the reading stale. Age alone does not prove a failure: normal polling permits sources to answer from cache. When an `ok` reading is at least one **Cache usage for (minutes)** period old (default five minutes; minimum 30 seconds), or has no observation timestamp, Usage Pace requests `refresh: true` for that resource alone, at most once per cache period. If a forced read still has no observation or returns a reading at least one cache period older than the request's start, it is stale even before any reset passes. A recent reading within that period is accepted; timestamps need not exactly equal the request time. Failed freshness checks and supplied reasons survive subsequent cached reads until a recent observation or a new refresh result replaces them. Manual refresh / `--force` bypasses the probe limit. A healthy on-demand source can therefore return old cached data and then fresh data without ending up stale. Generic refresh advice is reserved for an unknown/passed-reset reading without a reported failure; Usage Pace cannot repair a source's login or renew its credentials.

The strip and dialog use the same account filter. Uninstalled providers and discoveries with no quota windows, account identity, or previous reading are hidden, including subscription errors from providers never used. Known accounts remain visible if their usage fails or login expires; a generic plan label alone is not evidence of an account. Raw CLI account output remains available for diagnosis. Each displayed account has a strip row. With two or more accounts, the provider also has a pool row; the dialog places the pool before that provider's accounts. Account labels use **Account aliases** (`email=Alias` pairs, separated by commas or newlines), then the email prefix, then the resource label. Labels that only repeat the provider name (ignoring case) are omitted from text and UI headings. A failed resource read with no identity keeps that resource's last known `accountKey`. Errors for the same identity also retain its email, plan, and plan label wherever the error omits them; a resource that has never reported an identity stays separate.

Pool weekly use and pace are weighted by each plan's weekly limit: Claude Ultra (formerly Max 20x) weighs 10, Max (formerly Max 5x) weighs 5, and Pro weighs 1. Sources that still report the old names show the new ones. When sources for the same account disagree, the account keeps the freshest plan whose size is known, even if a newer source names a plan without a size; usage still comes from the freshest healthy reading. **Pool weight overrides** accepts `email=weight` pairs. Unknown plans, stale measurements, and missing weekly windows are excluded from weighted values and mark the result **partial**. Pool pace divides weighted consumption by weighted elapsed budget, rather than averaging the account multipliers. Weekly pool figures say **est.** because Anthropic publishes weekly limits only as multiples of Pro, not as absolute sizes. There is no pool run-out forecast.

Pool availability requires readable shared session/weekly quota; unknown accounts are shown separately. Model-family exhaustion does not block shared availability and is listed separately. A pool is exhausted only when every account is confirmed exhausted; it counts down to the earliest account renewal. Each individual account still counts down to its latest exhausted reset.

```sh
bb plugin config usage-pace set accountAliases 'a@example.test=Work,b@example.test=Personal'
bb plugin config usage-pace set poolWeights 'a@example.test=10,b@example.test=5'
```

**Saved resets (Codex and Claude).** A supported account whose host login identity matches also shows `↺ 3` for three saved resets. Hover for the earliest reported expiration; the badge turns amber when a reset expires within seven days. Click the badge to open and focus that provider account's reset details. `↺ 0` is dimmed, `↺ …` is refreshing a previously verified inventory, and `↺ ?` means a verified inventory read failed or expired since reading—not zero. Unread inventories and mismatched account identities have no badge. Claude matches the profile account UUID; identical email addresses never share a balance. Claude and Codex balances remain separate even when their account emails match.

Codex calls these **banked resets**; its count is provider-reported and details may be incomplete. Claude's **limit resets** list one row per grant: its name, a countdown to expiry, and the limits it clears with the usage Claude reported for that grant, such as `Clears weekly · 69% used`. A grant that clears only an unrecognized weekly meter, such as Claude's undocumented `seven_day_overage_included`, reads `Clears a second weekly meter`; hover the tag for Claude's raw meter names. The Claude badge sums remaining uses in current, unpaused grants, not the number of grant records. A saved grant can count even when it is not currently redeemable. An explicit `no_grant` response with an empty grant list confirms zero saved resets; absent, gated, or malformed inventory remains unknown.

Claude's **conditional 5-hour reset availability** is shown separately in the dialog and never added to the badge. It may be available, unavailable with a concise provider-reported reason (for example, `Not available · session limit not reached`), or unknown. A confirmed zero saved balance is shown once; it does not mean the conditional reset status is missing. Its next-availability time is not an expiry, and reaching that time does not prove the offer is available. Session-only resets still count toward the weekly usage limit.

This is read-only: opening details never redeems a reset. Saved resets do not change quota percentages or pace calculations. The expanded footer card and dialog share one inventory, refreshed every five minutes while either is open and the page is visible, on focus/return to visibility, or with the dialog's refresh button. Collapsing the card and closing the dialog stops saved-reset reads, without stopping quota polling when `showStrip` is on.

Reads run on the corresponding **BB host**, not necessarily the machine running the server or UI. Codex uses that host's ChatGPT login and a private Codex inventory endpoint. Claude uses that host's Claude Code subscription login with profile scope, verifies account identity through the profile API, and uses the installed CLI version for its private usage API's client headers. Claude credentials are read from `.credentials.json` under `CLAUDE_SECURESTORAGE_CONFIG_DIR`, `CLAUDE_CONFIG_DIR`, or `~/.claude`; macOS uses the corresponding Claude Code keychain entry. Tokens stay on the host. The plugin does not refresh or rewrite credentials or import browser cookies. If a login expires, refresh Claude Code's login on the signed-in host; a login on the server machine is not required. Private endpoint access can vary; missing or client-gated inventory is unknown, never a guessed zero.

**Dialog.** Click a provider row to open it. Each window shows a bar with a mark at even pace, the rate details, and the result:

```
Weekly limit                    resets in 5d 2h   44%
[██████████████|·······················]
1.6× pace · on track for 161%           2d 15h without quota
· budget 11%/day                   runs out Sun 27 Sep, 00:03
```

`budget` is the rate per day (or per hour, for windows shorter than two days) that lasts exactly until the reset.

## Server-only view

Turn on **Only show providers on the server machine** in Settings → Installed plugins → Usage Pace to limit the compact strip, dialog provider rows, and saved-reset details to the machine running the bb server—not the browser machine or the selected thread's host.

```sh
bb plugin config usage-pace set serverOnly true
```

The setting is off by default, persists across reloads, is shared across browsers, and updates without a reload. Machine-scoped accounts must be available on bb's server-host ID. Shared-scope accounts remain visible because the server serves them, including stale accounts whose source cannot refresh them. These rows show unknown quota and count as unknown in the pool; their tooltip and dialog show the last successful reading's age and any source reason. The same per-resource freshness checks apply in this view. Merged accounts prefer the freshest healthy measurement over stale or failed rows, even when a failed row reports a newer last-success timestamp, and retain their availability on every host. If every row is stale, the newest observation still wins. Location labels show the server machine in this view, all reporting machines in the all-machines view, or “shared” when no machine is associated. Saved-reset details name the machine that actually supplied the matching inventory.

Only an unknown, missing, or offline server host, or an unreadable host list, makes the server scope unavailable. A failed account read stays on that account and never hides healthy accounts. Snapshot warnings are reserved for discovery, host-list, and source-list failures. If the server is missing or offline, machine-only rows disappear with an actionable error; shared rows remain. Saved-reset reads are limited to the server host and require a matching account identity. The view never substitutes another machine.

This is a display filter: all-host quota collection, bb's separately owned Provider Usage card, `bb usage-pace` account output, and CLI token totals remain unchanged. Saved-reset inventory reads in the strip/dialog follow the displayed accounts. To restore the all-machines view, set `serverOnly` to `false`.

## How pace is calculated

Sources report each window's kind, used percentage, model family, and reset time. The kind supplies the duration for five-hour, daily, and weekly windows. For older sources without a kind, the duration comes from the label: `5h`, `7d`, `Weekly`, `5-hour window`, or `session` (5 hours). A window with no length in its label, for example `Fable`, takes the length of a window that resets at the same time. Then:

- start of window = reset − length
- pace = used ÷ (elapsed ÷ length)
- runs out = now + elapsed × (100 − used) ÷ used, if that is before the reset
- time without quota = reset − runs out

A monthly window ("Monthly credits") starts one calendar month before its reset.

**Saved resets that expire first (0.5.8).** A saved Claude limit reset is wasted if it expires before the weekly limit reaches 100%. When the account's host reports a saved reset that clears the weekly limit (`seven_day`) and expires before the window resets, pace aims at that expiry instead: the window runs from its start to the expiry, so pace, projections, budgets, the even-pace tick and autopilot all ask for 100% by then. Reaching 100% before the expiry shows `reaches 100% Wed 21:40 · redeem the saved reset by Thu 22:00` instead of time without quota, and it is not a warning. Below that pace, the line reads `saved reset expires Thu 22:00 · reach 100% first`. The earliest such reset counts. Usage Pace reads saved resets with the same host read as the dialog (cached five minutes on the host) and never redeems one. When the read fails, pace aims at the window reset as before.

This is a straight-line projection. Nights and weekends usually lower the real rate. In the first 5% of a window, the plugin shows "too early to judge pace" only while less than 5% of the quota has been used. Significant early usage still warns: 11% used five hours into a week is about 3.7× pace. A projection requires positive elapsed time; unknown pace never claims "Lasts to reset".

## Which provider failed

When one provider on a machine fails to refresh, bb's card can show “Couldn’t refresh. Showing last update.” (or the older “Couldn't refresh usage. Showing the last available update.”) on every tab, without saying which provider failed. Usage Pace moves the message to the tab of the provider that failed:

- That tab gets a red dot, and shows bb's message with the provider's error, for example "opencode: OpenCode Go usage access was denied.".
- The other tabs, whose data is current, show no message.
- When the failed provider is not known, the message shows on every tab, as bb shows it.

The × dismisses the message until a different provider fails or the error changes.

## Hide providers in the card

bb lists some providers on every machine, installed or not. Cursor is one of them. Set *Hide these providers in bb's usage card* to a comma-separated list of names as the card shows them, for example `Cursor`. The provider picker still lists them.

```sh
bb plugin config usage-pace set hiddenCardProviders "Cursor"
```

## Grok Build

bb runs Grok Build through its built-in ACP provider (`acp-grok`), and that provider reports no usage, so bb's usage card has no Grok tab. Usage Pace adds one:

- It registers a companion provider, `usage-pace-grok` ("Grok Build (usage)"), listed only on hosts where the `grok` command is installed. It runs the same Grok Build agent, and it also answers bb's usage request: it reads the Grok CLI login (`~/.grok/auth.json`, made by `grok login`) and asks xAI's billing service (`cli-chat-proxy.grok.com`) for the credit window and its reset.
- It serves bb's `provider-usage.v1` source contract for that provider, so the card shows a Grok Build tab. The tab gets the tick, the band and the hover lines like every other tab.

Because the companion is a full provider, bb's provider picker shows it next to bb's own "Grok Build". Threads on either one run the same agent.

Turn this off with the *Add Grok Build usage to bb's usage card* setting, then reload the plugin. Do not also install Grok Build Usage: both plugins then add a Grok tab.

## Google Antigravity

bb's own Antigravity provider (`acp-antigravity`) reports Google Antigravity usage on machines with `agy` 1.5.22 or later (get-bb/bb#8425). Its card tab gets the tick, the band and the hover lines like every other tab. Usage Pace registers no Antigravity agent and reads no Antigravity usage itself.

## Announced Codex resets

`bb plugin config usage-pace set codexResetMonitor true` opts in to a server-side check of [NextReset](https://nextreset.org/developers/) every ten minutes. The request sends no account or usage data. Run `bb usage-pace announcements --json` for the source post, expected time, last check and feed freshness. Set the setting to `false` to stop polling and restore regular pacing.

NextReset notices qualify only for scheduled automatic global resets with a verified primary @thsottiaux post, an explicit time and no plan restriction. A deadline is an estimate, not a promise. The plugin ignores banked grants and approximate times. It keeps the last verified notice across temporary errors until the feed is two hours old. A retraction, completion, new weekly window or elapsed deadline ends the adjustment.

If NextReset has no active deadline, the plugin checks [GPT Resets](https://gpt-resets.com/) even when NextReset's data is fresh. A verified NextReset deadline takes priority. The plugin also starts checking the backup before NextReset's data reaches two hours old. It uses a GPT Resets deadline only if the @thsottiaux post states an explicit time and [Codex Resets](https://codex-resets.com/) lists the same deadline. If they disagree, no deadline applies. When the post states only a day, such as “We will reset again tomorrow”, the plugin uses the Codex Resets deadline, normally the end of that day in Pacific time, if both sites list the same post and the sentence that names the reset and the day uses only plain words. Unfamiliar wording in that sentence, or a common expression of doubt anywhere in the post, keeps normal pacing. The reset may land hours earlier; the new week then paces normally. Neither backup publishes evidence or plan restrictions, so a backup deadline is less certain than a NextReset one. `source` in the `--json` output names the feed in use. The monitor is stale only when NextReset and the backup are both unusable.

The provider's `resetsAt` stays intact. On an affected shared Codex week, `announcedResetAt` sets the endpoint for the sidebar, usage card, CLI and Autopilot. The pace target is `announced-reset`. Autopilot allows up to 100% weekly usage instead of 90% only while all eligible Codex weeks have that target. Short-term limits still apply. Effort follows the shortened window's remaining budget from its start.

For optional personal notifications, run `bun scripts/notify-codex-reset.mjs` every ten minutes with `bb` and the configured `alert` router client on PATH. It raises a silent P2 for a new deadline, replaces it on a change, and clears it when the notice ends. It also checks [tokenusage.dev](https://tokenusage.dev/resets) for the newest automatic-reset post under 30 minutes old, including posts that also mention a banked grant. It sends one unverified heads-up per post unless a deadline already covers it. The post can describe a future reset or one that already happened. It never changes pacing. The notifier stores alert state in `$STATE_DIRECTORY` or `~/.local/state/usage-pace-alerts`. After a plugin restart it waits up to 40 seconds for the first check. Stale or unavailable monitoring exits nonzero. The plugin itself needs no alert credentials.

## Model autopilot

Usage Pace can pick the model and effort of every new thread, so nobody picks a model by hand, and then adjust that thread's effort to its subscription's remaining budget. It chooses between Opus (`pi`, `claude-bridge/claude-opus-5-6`) and Astra (`pi`, `openai-codex/gpt-6.3-astra`), using the usage it already reads. It never picks a Google Antigravity model. You can still pick one by hand.

It needs a bb that has the new-thread chooser (`bb.providers.experimental_chooseNewThreadExecution`). Adjusting [later turns](#effort-on-running-threads) also needs the turn chooser (`bb.providers.experimental_chooseTurnReasoningLevel`). A bb can have one and not the other; `bb usage-pace autopilot` says what each does. bb allows one plugin per chooser, so another plugin's chooser makes Usage Pace log a warning and carry on.

**Which threads.** Threads made in the composer, and threads made by the CLI, an agent or a plugin that name no provider and no model. In the composer, autopilot picks while the Auto switch is on. With Auto off, the thread keeps the provider and model the picker shows, changed or not (bb sends them as `explicit` since scowalt/bb#20), and a plugin's embedded composer keeps the model it named. A spawn that names a provider or a model keeps it, and a [subagent](#effort-on-subagents) that names only its model still gets an automatic effort. Follow-up messages and forks keep their thread's model. The effort of later turns can change, [as below](#effort-on-running-threads), but a fork keeps the effort it copied from its source.

**Which model.** The one with the lowest weekly pace wins, so each subscription uses its quota at about the same rate. Pace is the share of the week's quota used divided by the share of the week that has passed.

- Claude uses the plan-weighted pool of your Claude accounts, and Codex the plan-weighted pool of your Codex (ChatGPT) accounts.
- Early in a window the ratio is not shown, so autopilot divides used by elapsed time with elapsed time floored at 5%.
- A subscription is skipped when its 5-hour window is at 85% or more, or its weekly use is at 90% or more. For Claude that means the pool's weekly use, or every account's 5-hour window. When every Claude account has a saved reset that clears its weekly limit, the weekly skip moves to 100%, so the quota gets used before the reset is redeemed.
- A saved Claude reset that expires before the week ends moves Claude's pace target to that expiry (see [How pace is calculated](#how-pace-is-calculated)), which lowers its pace and raises effort. The reason then ends with `Claude paced to use a saved reset by Thu 22:00`.
- Astra is also skipped when it cannot start on the thread's machine: bb's Pi provider is not installed or is disabled there, its model list failed to load, or it does not list `openai-codex/gpt-6.3-astra`. A machine whose Codex login has no subscription usage (an API key, or no login) has no Codex usage, so Astra is skipped there too. Autopilot reads this in the background and keeps a good answer for five minutes, and also an agent that is missing, disabled or does not list the model. It keeps any other failure (a failed read, or a model list that failed to load) for only 30 seconds: the next thread after that waits up to 1.5 seconds for a fresh check, so a failure from a bb restart, when the machine has not reconnected yet, clears by the next thread. The reason gives bb's error detail when there is one, such as `failed: Host is not connected`.
- Unknown Claude usage and every subscription skipped go to Opus. Astra needs known usage. Paces within 0.02 of each other count as a tie, and a tie goes to Opus.

**Which effort.** Autopilot compares the percentage of time left with the percentage of quota left. With 97.5% of the window and 95% of the quota left, budget pressure is 97.5 / 95 = 1.03×. That gives `medium`, even though the historical pace is 2×. An exhausted budget takes the final band. The time left uses the same reset target as the usage card, including an earlier announced or saved reset.

For new threads, divide the weighted sum of time percentages left by the weighted sum of quota percentages left. Each plan has a weight in units of a $20 monthly plan. A Claude Max 20x (Ultra) account counts 10, Max 5x 5, Pro 1; Codex Plus counts 1, Pro $100 (`prolite`) 10, Pro $200 20, from OpenAI's statement that those plans give 10× and 20× Plus. So three Max 20x accounts outweigh Codex Plus 30 to 1. A subscription that was skipped for this thread (at its limit, or Astra unable to start on the machine) and one with unknown usage are left out, so an Opus thread on a machine without Codex takes its effort from Claude's budget alone. When all are skipped, Autopilot pools the known budgets. A spawn that names only an effort keeps it, lowered to the nearest level the chosen model has. The default bands, in the `autopilotEffortBands` setting:

| Budget pressure | Opus and Astra |
| --- | --- |
| below 0.7× | max |
| 0.7× to 0.9× | xhigh |
| 0.9× to 1.0× | high |
| 1.0× to 1.2× | medium |
| 1.2× and up | low |
| unknown | high |

Pi offers up to `max` for Astra. A spawn that names `ultra` or `persistent` gets the band's level instead.

The setting is written `0.7=max,0.9=xhigh,1.0=high,1.2=medium,low`: each number is the budget pressure below which that level applies, and the last entry covers the rest. Text that does not parse is ignored with a logged warning, and the defaults apply. A level the model lacks drops to the nearest lower one.

### Effort on running threads

Before a message starts a new turn on a thread that already exists, bb asks Autopilot for the effort, so the thread follows its subscription's remaining budget.

- **Which threads.** Threads whose effort Autopilot chose when they were created. bb records who chose a thread's effort, so threads started before bb kept that record are not adjusted.
- **A named effort wins.** A spawn that names an effort is never adjusted. When a person or an agent names one later, in a message or in the thread's own setting, Autopilot leaves the thread alone from then on, also if the name came while the setting was off. On bb versions that track effort separately, changing only the model does not pin the effort.
- **Which budget.** Only the thread's own subscription on its machine counts. Autopilot pools its accounts using the plan weights and bands above.
- **Which models.** `pi` on any `claude-bridge/` model is Claude, and Pi on `openai-codex/` follows the Codex subscription. Existing native Codex threads still follow Codex usage. So a thread on last month's model still follows. Anything else keeps its effort.
- **What a change costs.** Claude and Codex keep the conversation cached when the effort changes: 99.9% of it on Opus 5.6 and 95% on Astra, measured in bb on 2026-12-23.
- **When it keeps the effort.** The budget is unknown or the reading is stale. It never falls back to `high`, as a new thread would. A weekly window that just reset has a known budget, so the thread leaves last week's effort on its next turn after Usage Pace reads the new week, even while the card says it is too early to judge pace.

### Effort on subagents

A subagent is a thread with a parent. When one is spawned with the `pi` provider, a `claude-bridge/` or `openai-codex/` model and no effort, Autopilot keeps that model and sets the effort from the model's own subscription, then adjusts it before each later turn. An unknown budget starts it at `high`. Autopilot never gives a subagent more than `xhigh`. A spawn that names an effort keeps it, and one that names a model without the provider, or another provider, is left alone.

`bb usage-pace autopilot --json` lists the model prefixes this covers as `subagentEffortModels`. It is empty when Autopilot is off or either chooser is missing. On a bb with only the new-thread chooser, a subagent still gets an automatic effort when it starts, but later turns keep it. A tool that starts subagents can check it before it leaves the effort out.

A skip at 90% weekly or 85% on the 5-hour window applies to new threads only; a running thread at that point follows its remaining budget. bb ignores a level the thread's agent does not list, and the turn runs as it would have.

Autopilot never waits on a slow read. When usage has not loaded yet, it waits at most 1.5 seconds, then treats usage as unknown. Turn it off with the *Choose each new thread's model, and set effort by remaining budget* setting (`autopilot`). It takes effect at once. While it is off, running threads keep their effort. Turning it on again resumes the threads nobody named an effort for, and registers the choosers if they were not registered at load.

To see what a new thread would get now, run `bb usage-pace autopilot` (add `--host <id-or-name>` for another machine, as `bb machine list` names it, and `--json` for scripts). It prints the choice, the reason and what running threads get, for example:

```
New threads get pi · openai-codex/gpt-6.3-astra at effort xhigh.
Why: Astra: weekly pace 0.40× vs Claude 0.80×; effort xhigh, budget pressure 0.71×
Running threads whose effort Autopilot chose get, before each turn: Claude xhigh (budget pressure 0.83×), Codex max (budget pressure 0.63×).
```

`--json` carries the same under `running`: `active`, and `efforts` with each subscription's historical `pace`, `budgetPressure` (a ratio or `"exhausted"`), and `reasoningLevel`. All three are null when the budget is unknown.

## Claude Code and Codex with bb's provider disabled

bb's Claude Code and Codex providers report their usage only while enabled. After `bb provider disable claude-code` or `bb provider disable codex`, bb's source lists no accounts and the usage would vanish. Usage Pace covers this gap with its own source:

- On each connected machine where bb lists no usage-reporting `claude-code` or `codex` provider, it adds that provider's resource. Machines where bb's own provider is enabled are skipped, so accounts are never read twice.
- The plugin's host entry reads the same local login bb's provider would: `~/.claude/.credentials.json` (or the macOS keychain) and `~/.claude.json` for Claude Code, `~/.codex/auth.json` for Codex. It asks Anthropic (`api.anthropic.com/api/oauth/usage`) or OpenAI (`chatgpt.com/backend-api/wham/usage`) for the session, weekly, and per-model windows. Readings are cached for five minutes unless a refresh is requested.
- Accounts carry the same provider-issued `accountKey` as bb's provider, so they merge with Account Pooler or Claude Accounts readings of the same login. As with other sources, a machine with no login and no earlier reading is hidden.

Because the source is discoverable, bb's usage card may also show these tabs. bb lists no metadata for a disabled provider, so Usage Pace's strip and dialog use the logo bb still serves for it, with bb's Claude Code tint; bb's own card may show the generic provider mark.

## Install

### New installations

```sh
bb plugin install 'https://github.com/scowalt/bb-plugin-usage-pace.git'
bb plugin config usage-pace set showStrip true
```

The compact footer card is off by default; the second command enables it, including Codex and Claude resets. Reload the app UI after changing `showStrip`. This tracks the default branch; `bb plugin update usage-pace` installs its latest commit.

### Upgrades

First inspect the installed source:

```sh
bb plugin source usage-pace
```

For an install tracking the default branch, update in place. This keeps the plugin's settings:

```sh
bb plugin update usage-pace
```

An install pinned to a tag or commit, or tracking a version range, gets nothing new: the release tags stop at v0.4.10. To move it to the default branch, remove it and install again. **Removal deletes the plugin's settings, secrets, and schedules.** Record your configuration first, then restore the settings you need after reinstalling:

```sh
bb plugin config usage-pace
bb plugin remove usage-pace
bb plugin install 'https://github.com/scowalt/bb-plugin-usage-pace.git'
```

Running `plugin install` over an existing managed install is not an upgrade; bb 0.46.1 refuses the duplicate plugin ID.

### Installation details

**Use 0.3.1 or newer for Git installs**: 0.3.0 fails when development dependencies are absent. Release tags include prebuilt bundles, but BB's Git installer rebuilds source with its own build tooling after installing production dependencies. The required SDK runtime is installed automatically; you do not need to install it manually. Sign into Codex with a ChatGPT account or Claude Code with a Claude subscription on each host where you want that provider's reset information. Install `agy` and sign in on each host where you want Google Antigravity usage or threads.

For a new install from a local checkout:

```sh
bb plugin install ./
```

If you turn on the strip, do not also install Usage Bar. Both plugins show similar usage information; Usage Pace now uses bb's managed footer card. With the Grok setting on (the default), do not also install Grok Build Usage.

## From the terminal

```sh
bb usage-pace              # weekly windows, with pace
bb usage-pace --all        # every window
bb usage-pace --json       # each window has a `pace` object
bb usage-pace --tokens     # token totals across BB
bb usage-pace --resets --json # Codex banked resets on the primary host (unchanged)
bb usage-pace autopilot    # the model and effort a new thread would get now, why, and running threads' effort
```

Text output groups by provider and prints the pool before its accounts. JSON contains `accounts[]` (including `accountKey`, `sources`, `hosts`, `observedAt`, and per-window `pace`) and `pools[]`. `providers[]` is a deprecated alias of `accounts[]` for the 0.4 minor series. Unknown pool values and pace remain null rather than zero. Stale account windows retain the last reported values in JSON with `stale: true` and null pace; text and UI show unknown usage, the last successful reading's age, and any source failure reason. A forced refresh that returns an old reading says the named source couldn't refresh the account, not that the user should refresh again. Claude reset details are in the strip/dialog; `--resets` retains its existing Codex-only behavior.

```
Claude Code · Max (MacBook Pro)
  Weekly limit        44%  resets in 5d 2h
                     runs out Sun 00:03, 2d 15h before reset · 1.6× pace · on track for 161% · budget 11%/day
```

## Requirements

bb **0.48.1+** with bundled Plugin SDK **0.6.104+**. The plugin uses the provider authentication that bb already has. Only providers and hosts that report quota information appear. Token totals are not billing data.

## Development

```sh
bun install
bun run check   # tsc
bun run test    # vitest on Bun (pace, reset badge/UI, autopilot, token totals)
bun run build   # bb plugin build
bun run check:install # rebuild an isolated copy with production dependencies only
bun run check:release # includes check:install, metadata/digest and bundle smoke tests
bb plugin reload usage-pace
```

Keep `@get-bb/plugin-sdk` pinned in **dependencies**, not devDependencies: the Grok Build host bridge imports its runtime during install-time bundling. `bb plugin types` repins it to the running bb's SDK but moves it to devDependencies; move it back afterwards. Browser-shared data must not import the backend SDK; host RPC wiring lives separately in `lib/banked-resets-host-contract.ts`.

`check:install` defaults to Bun. Set `BB_INSTALL_NPM_CLI` to the absolute `npm-cli.js` shipped with the BB version under test for exact dependency-install parity (`--ignore-scripts --omit=dev --omit=optional`). Both modes invoke `bb plugin build` in a disposable checkout and make no provider requests. `check:release` honors the same setting.

## Release

Merge to `main`. bb installs this plugin from the default branch and builds it from source, so there is no tag or GitHub release to cut. `bb plugin update usage-pace` installs the latest commit. Woodpecker runs the typecheck, the tests, the build and `check:install` on every push and pull request.

Do not set `BB_CLI`, `BB_CLI_DIR`, or `BB_CLI_LAUNCHER` to another bb, or run an older bb-app launcher from npx: launchers before 0.48.1 re-run whatever `BB_CLI` points at and can spawn copies of themselves until the machine runs out of memory.

---

[MIT](LICENSE) · Charles Lee · based on Usage Bar by Dmitrii Kapustin
