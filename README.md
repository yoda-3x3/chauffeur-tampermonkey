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

## The debug panel: what's real tuning vs. what's just a label

The user asked for a GUI to see and edit "the points the AI looks for". After reading the
model's actual code (`ai_mod/polytrack-ai-local-v3.classic.js`, `1.3.1/data/consts.json`), here's
what's really going on and why the panel is scoped the way it is:

- The AI is a trained neural network. Its only inputs are: distances from a fixed set of
  raycasts around the car (`consts.json`'s `rayDirs`, baked in per model architecture), and a
  handful of forward "lookahead" points sampled at **fixed** distances ahead along the track's
  precomputed centerline (`consts.json`'s `trailOffsets`: `[10, 25, 45, 75, 115, 165]` units).
  Those offsets are fed directly into the network's observation vector — the model was trained
  expecting exactly those distances. Making them "editable" wouldn't aim the AI somewhere new;
  it would just feed the trained network data it's never seen, and it would drive worse, not
  smarter. So the panel **shows** these (via the existing ray/trail overlay, upstream's own
  code) but doesn't expose them as draggable points — that would be cosmetic, not functional.
- What *is* safe to retune live is the layer between the model's output and the actual
  keypresses: `frameSkip` (how often it re-decides), `steerMax`/`steerDeadband` (how hard and
  how twitchily it steers), and the min-hold timers for steering/throttle/brake (debounce against
  flip-flopping). These are plain mutable fields on the driver's post-processing object
  (`aiDriver.controller` in the worker) that upstream itself mutates the same way for its
  `setSteerMode`/`setStyle` calls — so the panel's sliders send a small custom message
  (`aiTuning`, not part of upstream's mod — added here) that the patched worker applies directly
  to that object, the same way upstream's own code already does it internally.

If you want real path-level control (e.g. a different racing line), that lives in
`1.3.1/data/centerlines.json`/`farhint.json`/`rayonly.json` — per-track trained model data keyed
by track hash, not a list of edit-friendly waypoints. Reshaping those would mean retraining or
hand-editing per-track model weights, well beyond "add a GUI slider".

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
