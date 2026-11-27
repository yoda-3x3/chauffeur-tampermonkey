# Chauffeur, as a standalone Tampermonkey userscript

`chauffeur.user.js` runs the [Chauffeur](https://github.com/cwcinc/chauffeur) AI driver directly
on the real PolyTrack game, without installing PolyModLoader. It reimplements what PolyModLoader
does for this mod specifically: splicing the AI driver's code into the game's physics-simulation
Web Worker at runtime, by matching known snippets of that worker's source (the same snippets
upstream's own `1.3.1/main.mod.js` uses — this script fetches that file from GitHub and reads them
out of it directly, rather than keeping a second hand-copied version here that could drift out of
sync).

**Not affiliated with cwcinc or Kodub.** This repo contains only the loader/patcher code below,
all written here — none of Chauffeur's own mod files (its code, trained model weights, or other
data, all "Copyright (c) cwcinc, all rights reserved" per its own `COPYRIGHT.txt`) are copied or
redistributed in this repo. At runtime the script fetches those files directly from cwcinc's own
public `cwcinc/chauffeur` GitHub repository (the same repository PolyModLoader itself reads them
from) — it never bundles or mirrors them. PolyTrack itself belongs to Kodub.

## Install

1. Install the [Tampermonkey](https://www.tampermonkey.net/) browser extension.
2. Click this install link (or paste it into your browser): **[chauffeur.user.js](https://raw.githubusercontent.com/yoda-3x3/chauffeur-tampermonkey/main/chauffeur.user.js)**
   — Tampermonkey detects the `.user.js` file and opens its install screen automatically.
3. Play PolyTrack (e.g. from [kodub.itch.io/polytrack](https://kodub.itch.io/polytrack)). An "AI"
   button should appear in the in-game toolbar, and a small "Chauffeur debug" panel in the
   top-right corner of the page.

## Why this needed real reverse-engineering, and what's fragile about it

PolyTrack's physics simulation runs in a separate Web Worker with no exposed way to run extra
code in it. Upstream's real solution (PolyModLoader) works by string-matching known snippets of
that worker's *source code* and inserting/replacing them before the worker runs. This script does
exactly that itself: it fetches the worker's script text, fetches upstream's `main.mod.js` (which
contains those same snippets, meant for PolyModLoader to apply), runs a tiny stand-in for
PolyModLoader's API just far enough to collect the registered snippets, applies them to the
worker text itself, and hands the browser the patched copy via a `Blob` URL instead of the
original — all before the game ever gets the real worker.

**This was verified directly against the real, live game**, not just assumed to work:

- The live worker's source is fully minified (no whitespace at all), while upstream's snippets in
  `main.mod.js` are copied from a pretty-printed build and sometimes include a trailing comma the
  minified version drops. A literal substring match would fail on this alone — so matching here
  strips whitespace and insignificant trailing commas from both sides before comparing, then maps
  the match back to the original text's offsets. Tested live: all 5 of upstream's sim-worker
  mixins matched this way against the actual deployed worker.
- A patched worker loaded from a `Blob` URL has no real path, but its code still does
  `importScripts("lib/polytrack_physics.js")`, and that script in turn does a relative
  fetch/XHR for its `.wasm` binary — both normally resolved against the worker's *own* URL, which
  a `Blob` URL doesn't have. This script prepends a small shim into the patched worker that
  rewrites any plainly-relative URL against the real worker's original directory before handing
  it to the real `importScripts`/`XMLHttpRequest`/`fetch`. Tested live: the patched worker loads
  its WASM physics module and runs with no errors.
- Upstream's `ai_mod/page.js` (loaded here as-is, unmodified) gives the AI toggle button and
  decision HUD "for free" — no patching needed for that. It *also* tries to use a
  `globalThis.__ptaiEval` hook, which turned out **not to exist on the real game at all** — that
  hook is something cwcinc bakes into their own self-hosted build (chauffeur.cwcinc.dev) at build
  time, confirmed by fetching the live game's own `main.bundle.js` and finding no trace of it. So
  page.js's ray-cast 3D overlay and TAS-leaderboard merge stay inactive here (each fails soft with
  its own console warning); the AI toggle, the actual driving, and the decision HUD all work fine
  without that hook.

This is **inherently coupled to the exact PolyTrack build upstream targeted** (version `0.6.3`,
per `1.3.1/version.json` — confirmed to match the live game's own reported version too). If the
live game updates and the worker's *code itself* changes (not just reformatting, which the fuzzy
matching already absorbs), the snippets may stop matching, and the AI just never attaches — a
soft failure (`console.warn` from this script), never a page break.

As a final check, the script's actual `Worker`-interception code (not a reimplementation of it —
the real file, copy-pasted into the live page and exercised exactly as the game itself would call
it) was run directly against `https://html-classic.itch.zone/html/19260993/` end-to-end: it
intercepted the simulation-worker creation, fetched and patched the real worker, and the patched
worker came up with no errors.

## The debug panel: the vision/path map, and what's real tuning vs. what can make it drive worse

**Vision lines.** Upstream's own ray overlay draws its lines as 3D objects *in the game world*,
via the `__ptaiEval` hook — which (as covered above) doesn't exist on the real game, so that
overlay was always going to be invisible here, independent of anything else. But the underlying
ray data was never actually gated by that hook — the worker sends it as a plain `aiRaysData`
`postMessage`, the same message upstream's 3D overlay itself listens for. So the panel now
listens for that message directly and draws it on its own 2D top-down `<canvas>` instead of
relying on any 3D scene access: colored lines for each vision raycast (material-colored, same
palette upstream uses), a white triangle for the car, and a purple line through yellow dots for
the lookahead path (the next gate, then each lookahead node in order) — literally the path the AI
is currently planning to follow.

**The lookahead points — now genuinely editable, with the honest tradeoff spelled out.** The AI
is a trained neural network; its only inputs are raycast distances and a handful of forward
"lookahead" points sampled at distances from `1.3.1/data/consts.json`'s `trailOffsets`
(`[10, 25, 45, 75, 115, 165]` by default). The model was trained expecting exactly those
distances fed into its observation vector. Editing them doesn't "aim it somewhere new" the way
moving a real waypoint would — it changes what the model is asked to look at, and since it never
saw those distances in training, it can genuinely drive worse. The panel exposes number inputs
for each distance plus an Apply/Reset pair anyway (sent as a custom `aiTuning` message, applied
to `aiDriver.backend.assets.consts.trailOffsets` in the patched worker — a plain mutable property
on the already-loaded model data, confirmed by reading `ai_mod/polytrack-ai-local-v3.classic.js`
directly), because it was asked for twice; the warning text next to it in the panel is there so
using it is an informed choice, not a surprise when lap times get worse.

**What's still risk-free to retune** is the layer between the model's raw output and the actual
keypresses: `frameSkip` (how often it re-decides), `steerMax`/`steerDeadband` (how hard and how
twitchily it steers), and the min-hold timers for steering/throttle/brake (debounce against
flip-flopping). These are plain mutable fields on the driver's post-processing object
(`aiDriver.controller`) that upstream itself mutates the same way for its own `setSteerMode`/
`setStyle` calls — never touches what the model sees, only how its decision gets turned into
input.

If you want to reshape the actual *racing line* rather than just how far ahead the AI samples
it, that's `1.3.1/data/centerlines.json`/`farhint.json`/`rayonly.json` — per-track trained model
data keyed by track hash, not a list of waypoints. Changing those means retraining or
hand-editing per-track model weights, a different project from a GUI slider.

## Autonomous exploration (experimental — read this before turning it on)

A separate, optional feature: the "Autonomous exploration" section of the panel adds an online
learning layer on top of the pretrained model, instead of just running it. The model itself is
never retrained or modified — this adds a small per-checkpoint steering bias on top of its output
and learns that bias from repeated attempts, so it can gradually find a tighter (or, sometimes,
just worse) line than the trained model alone would drive, including — possibly, given enough
attempts — an actual shortcut, if a track geometry quirk allows one within what the physics
engine permits (it can't clip through solid geometry; it can potentially find things like an
early apex, a wall-grazing line, or a ramp that cuts a corner).

**How it learns:** a plain evolution-strategy / REINFORCE search, not deep RL. For each checkpoint
segment it reaches, it samples a random steering nudge once per attempt; the attempt's reward
(checkpoints reached before getting stuck, time-penalized) is compared against a running average,
and if it beat the average, that nudge is kept and nudged further in future attempts — otherwise
it fades back out. Learned biases live only in the worker's memory for the current page session;
reloading forgets everything (there's a "Forget everything it has learned" button for the same
effect without reloading).

**How attempts restart automatically:** reading `ai_mod/polytrack-ai.classic.js`'s `tickInputs`
confirmed its own `reset` input only *notifies* the AI a reset already happened elsewhere — it
can't actually request one. So when the worker decides an attempt is stuck (no checkpoint
progress for the configured timeout), it asks the main thread to simulate the game's own restart
key (`R`, per the game's own on-page instructions) via a synthetic `KeyboardEvent`.

**What's been verified live, and a bug that was fixed.** The restart keypress itself is confirmed:
with the game's own "stuck" prompt showing, dispatching the same synthetic `KeyboardEvent`
sequence this script uses does make the real game respawn at the last checkpoint, same as a real
keypress. Vision is confirmed too: `aiRaysData`/`aiDecision` stream continuously once AI is
enabled, and the debug panel's ray map matches the car's actual line in real time.

The stuck-detection → learning-update → auto-restart pipeline itself, however, did **not** fire in
several live tests (clean runs and forced-crash runs alike: zero `aiExploreStats`/
`aiExploreRestart`/`aiExploreError` messages, no worker errors either, even well past the
configured stuck timeout). The cause was a closure bug: the wrapping function that patches
`aiDriver.controller.beginDecision` was defined at the very top of the worker file (an empty-token
insert, landing outside whatever closure the real bundle wraps itself in), so it could never see
the bundle's own `aiDriver` variable when called — silently never wrapping, with no error either.
Fixed by moving that wrap logic inline into the same insertion point used for the tuning sliders,
which is genuinely inside the scope that can see `aiDriver`. Re-verify this fix against a real
multi-attempt play session before relying on it; everything above it in this section describes the
design as intended, not yet re-confirmed end-to-end after the fix.

## v0.4.x: learning from lap time and the world-record ghost

Two more reward signals on top of the checkpoints-before-stuck one above, both read from data the
trained backend already computes rather than reverse-engineered from scratch:

- **Finishing a lap.** Reading `main.mod.js`'s own `aiAttach()` confirmed `carState`/`decision`
  never carry an explicit "lap complete" flag live (the same gap v0.3.5 found for
  `nextCheckpointIndex`). So a finish is inferred: the checkpoint index (`decision.diag.nci`)
  wrapping back to (near) zero after the attempt visibly made it partway round the track. When
  that fires, the reward is a lap-time-scored bonus (`lapBonus + checkpoints - lapSeconds *
  timeWeight`, all three tunable in the panel) instead of the usual "distance before stuck"
  reward — large and positive enough that finishing, especially finishing *fast*, always beats
  getting stuck. **Confirmed live (2026-11-27)** on an official track (Summer 1): an exploring
  attempt genuinely finished a lap, was correctly classified `kind: "lap"` (not `"stuck"`), and
  recorded a real lap time in the stats readout.
- **The world-record ghost.** This did **not** need a new replay-decode pipeline: reading
  `main.mod.js`'s `LocalBackend` class found it already has one. `_worldRecordCenterline()`
  fetches the track's leaderboard entries, fetches and replays each recording through the same
  physics worker, and — if a replay is verified (its decoded frame count matches the recording's
  claimed length) — builds a centerline directly from *that* trajectory instead of the model's own
  trained-average line. This already runs on every attach where the track has an `id`/`code`
  (confirmed true for a real attach, from `aiAttach`'s own `track.getId()` call) — it was never
  gated behind anything this script controls. What *is* new: `decision.diag.lateral` (the AI's
  live distance from whatever centerline got picked) is now fed into the exploration reward as a
  penalty, and a small mixin (`TRACKINFO_MIXIN`) surfaces which centerline source got picked (a
  `"route from run <id>, verified"` string means it's genuinely tracking the WR ghost; anything
  else means the normal trained-model line) as a one-line readout in the panel. **Confirmed live**:
  the readout renders (showed `"wr-empirical"` on Summer 1, a fallback source — that track's
  leaderboard entries didn't yield a *verified* replay, so this hasn't yet been seen picking the
  WR line itself; try a track with more/cleaner leaderboard entries to see that case).

**A real bug found and fixed along the way (v0.4.0 → v0.4.1, commit `281ac6e`):** adding any
`@grant` (needed for the dashboard below) makes Tampermonkey sandbox the whole script into its own
JS realm, where `window`/`globalThis` stop being the real page's. That silently broke the AI
*entirely* for one version — the debug panel still rendered, but `waitForApi()` never found the
real `window.ptai`, and the simulation worker was never intercepted. Fixed by routing every
real-page access through `unsafeWindow` (aliased as `UW` at the top of the script).

**A second real bug (v0.4.2, commit `06916fb`):** confirmed live that a restart (either kind) can
leave the race fully frozen — no further `aiRaysData`/decisions at all — exactly like the car sits
right after the very first page load, until an actual throttle keypress arrives. `R`/`Enter` alone
don't do that; they only dismiss whatever screen follows a finish or respawn. Fixed by also
synthesizing a brief `ArrowUp` keydown/keyup ~400ms after every restart. This was inconsistent live
across both "stuck" and "lap" restarts (sometimes a restart resumed driving on its own, sometimes
it didn't), so the kick now runs unconditionally rather than being scoped to one reason.

Separately (not a regression — already true before this round of changes, and still true):
whether the simulation worker gets intercepted *at all* on a given page load is flaky — confirmed
live across several reloads of the same page, ranging from working cleanly to `workers: 0` three
times in a row. Reload if `ptai.state().workers` reads `0`.

All of the above only changes the *reward*, not how exploration itself works (same per-checkpoint
bias search described above) — see `EXPLORE_INIT_MIXIN`/`EXPLORE_MSG_MIXIN`/`TRACKINFO_MIXIN` in
`chauffeur.user.js` for the exact mixin code and the comments explaining each confirmed vs. assumed
piece.

## Multi-session dashboard (experimental, not yet live-tested with multiple tabs)

`chauffeur-dashboard.user.js` is a second, independent userscript: open
`https://example.com/#chauffeur-dashboard` in any tab (install link:
[chauffeur-dashboard.user.js](https://raw.githubusercontent.com/yoda-3x3/chauffeur-tampermonkey/main/chauffeur-dashboard.user.js))
and it renders a live table of every other tab currently running `chauffeur.user.js` in the same
browser — e.g. several offline/local PolyTrack accounts, each racing for their own fastest lap —
sorted by best lap time, with attempt count and live/stale status. Give each tab a name first,
from its own debug panel's new "Multi-session dashboard" section.

It works by having `chauffeur.user.js` write its stats into Tampermonkey's `GM_setValue` store
every few seconds (that store, unlike `localStorage`, is shared across tabs/origins within the
same userscript-manager install, which is what lets a dashboard on a completely different origin
see it) and having the dashboard script poll that store twice a second. `example.com` was picked
only because it's a stable, content-free page Tampermonkey can actually inject a `@match` script
into (`about:blank`/`data:` URLs aren't reliably supported for that) — nothing is sent there, read
from there, or cares what that page contains; the fragment check (`#chauffeur-dashboard`) means the
script does nothing on a normal visit to that page.

**Unverified:** actually running several tabs of the real game simultaneously - whether that's
even practical given GPU/CPU contention between tabs is untested here, independent of whether the
dashboard code itself works.

## `@match` — confirmed for itch.io, guessed elsewhere

Playing PolyTrack from its itch.io page (`kodub.itch.io/polytrack`) actually loads the game from
an embedded iframe at `https://html-classic.itch.zone/html/<id>/index.html` — confirmed directly
by driving a real browser there, finding that iframe's `src`, and fetching its `main.bundle.js`
and `simulation_worker.bundle.js` to test against. The script's `*://*.itch.zone/*` match covers
this. A direct `kodub.com/apps/polytrack` lookup 404'd, and PolyTrack is also distributed via
CrazyGames — both are included in `@match` as unverified guesses for those other channels. If the
AI button doesn't show up there, check the actual URL you're playing on (including the embedding
iframe's own URL, if any — right-click → Inspect → the iframe's `src`) and add a matching
`@match` line in Tampermonkey's script editor.

## Updating

The script pins a specific commit of `cwcinc/chauffeur` (`REPO_REF` near the top) via jsDelivr,
so it won't silently change under you. Bump that commit (or point `REPO_REF` at `main`) to pick
up upstream changes — but re-check the mixin matching still works after upstream updates, since
that's exactly the fragile part described above.
