// ==UserScript==
// @name         Chauffeur (standalone)
// @namespace    chauffeur-standalone
// @version      0.4.3
// @description  Runs the Chauffeur AI driver + a ray/lookahead debug panel directly on the real PolyTrack site, without needing PolyModLoader installed.
// @author       (community port, not affiliated with cwcinc)
// @match        *://*.itch.zone/*
// @match        *://*.kodub.com/*
// @match        *://*.crazygames.com/*
// @run-at       document-start
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_deleteValue
// @grant        GM_listValues
// @grant        unsafeWindow
// @updateURL    https://raw.githubusercontent.com/yoda-3x3/chauffeur-tampermonkey/main/chauffeur.user.js
// @downloadURL  https://raw.githubusercontent.com/yoda-3x3/chauffeur-tampermonkey/main/chauffeur.user.js
// ==/UserScript==

/*
 * WHAT THIS IS
 * ------------
 * "Chauffeur" (https://github.com/cwcinc/chauffeur) is an AI-driver mod for the browser game
 * PolyTrack. Upstream ships it two ways:
 *   1. As a pre-built standalone site (chauffeur.cwcinc.dev) with the AI baked into its own
 *      copy of the game's bundles at build time.
 *   2. As a PolyModLoader mod (the versioned main.mod.js files in this repo), which patches the
 *      REAL game's bundles live by splicing known snippets ("mixins") into their source text,
 *      because PolyTrack's web-worker-based physics simulation has no official hook for mods.
 *
 * This script is a third option: it does the same live source-splicing PolyModLoader does,
 * but on its own, directly from a Tampermonkey userscript, with no PolyModLoader install needed.
 * It reads the mixins straight out of upstream's own main.mod.js at runtime (rather than
 * duplicating a frozen copy here), so it keeps working as long as upstream's mixins still match
 * the live game's source.
 *
 * HOW IT WORKS
 * ------------
 * - PolyTrack's physics simulation runs in a separate Web Worker with no mod hook at all. That's
 *   what PolyModLoader's "sim worker mixins" are for: inserting the actual AI decision code into
 *   the worker's source before it runs. This script fetches the worker's own source, applies
 *   those mixins itself (read straight out of upstream's own main.mod.js at runtime, not a frozen
 *   copy kept here), and hands the browser a patched copy (via a Blob URL) instead of the
 *   original. This part is verified working against the real, live game (see below).
 * - Upstream's own `ai_mod/page.js` (loaded here as-is) provides the AI toggle button and decision
 *   HUD, and does NOT need anything beyond the worker-patching above.
 * - page.js *also* tries to use a `globalThis.__ptaiEval` hook for a 3D ray-cast overlay and a
 *   TAS-leaderboard merge. That hook is something cwcinc bakes into their own self-hosted build of
 *   the game (chauffeur.cwcinc.dev) at build time - **it does not exist on the real, live game**
 *   (confirmed by fetching and inspecting the live main.bundle.js directly). So those two features
 *   will not activate here; page.js fails soft when they don't (a console warning, nothing more).
 *   Reproducing them against the live site would mean redoing to main.bundle.js's *main thread*
 *   code what this script already does to the worker - out of scope for now (see README).
 *
 * VERIFIED AGAINST THE REAL GAME
 * -------------------------------
 * The worker-patching path above (mixin matching, applying them, and the relative-URL shim below)
 * was tested directly against the actual live game at html-classic.itch.zone (kodub.itch.io's
 * embed) on 2026-11-26: all 5 sim-worker mixins matched, the patched worker loaded its physics
 * WASM module and ran with no errors. The main-thread __ptaiEval limitation above was *also*
 * confirmed live, not assumed.
 *
 * KNOWN FRAGILITY (read this before filing a "it broke" issue)
 * --------------------------------------------------------------
 * Every mixin here matches by literal source snippets copied out of a *specific* build of the
 * game (targets PolyTrack 0.6.3 per upstream's 1.3.1/version.json - confirmed to be the live
 * game's current version too). Matching is whitespace- and trailing-comma-insensitive (needed:
 * the live minified bundle has neither, while upstream's snippets are pretty-printed), which
 * absorbs most harmless reformatting - but if the live game updates to a new version and the
 * *code itself* changes, the snippets may stop matching, and the AI will silently never attach
 * to the car (console warning from this script, nothing else breaks).
 *
 * @match is based on where this script was actually verified (itch.io's game-hosting domain,
 * itch.zone). kodub.com and crazygames.com are included as unverified guesses for PolyTrack's
 * other known distribution channels - if the game doesn't light up there, check the real origin
 * in the URL bar (including any embedding iframe's own URL) and add a matching @match line.
 */

(function () {
  'use strict';

  // Pinned to a specific commit of cwcinc/chauffeur for reproducibility. Swap the commit for
  // "main" below if you want to always track upstream's latest (and accept it may change under
  // you without warning).
  const REPO_REF = '62043cc4ef1b99acb074d58e5e85cd0b879d1fcc';
  const CDN_BASE = `https://cdn.jsdelivr.net/gh/cwcinc/chauffeur@${REPO_REF}`;
  const MOD_VERSION = '1.3.1'; // the versioned mod folder this script reads mixins/data from
  const MOD_BASE = `${CDN_BASE}/${MOD_VERSION}`;
  const PAGE_GLUE_URL = `${CDN_BASE}/ai_mod/page.js`;

  const log = (...a) => console.log('[chauffeur-standalone]', ...a);
  const warn = (...a) => console.warn('[chauffeur-standalone]', ...a);

  // v0.4.0 added @grant'ed GM_* calls for the dashboard below - Tampermonkey (and most other
  // userscript managers) respond to ANY non-"none" @grant by moving the WHOLE script into a
  // sandboxed JS realm, where `window`/`globalThis` stop being the real page's: `window.Worker =`
  // would then only override the SANDBOX's own copy, and `globalThis.ptai` would read undefined
  // forever even though the real page's `window.ptai` (set by page.js, a real injected <script>
  // tag, so it always runs in the real page world) is genuinely there - confirmed live: this
  // silently broke the AI entirely (debug panel rendered, but `waitForApi()` never found `ptai`,
  // and no worker was ever intercepted). `unsafeWindow` is the sandbox's own escape hatch back to
  // the real page's window; `document`/`location` are untouched by sandboxing (always the real
  // page's) so they don't need this.
  const UW = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;

  // Cosmetic/identifying config some PolyTrack builds read; harmless if ignored.
  UW.polytrackModConfiguration = { modName: 'Chauffeur', author: 'cwcinc (standalone port)', unblocked: true };

  // ---------------------------------------------------------------------------------------------
  // 1. Pull the sim-worker mixins straight out of upstream's own main.mod.js.
  // ---------------------------------------------------------------------------------------------

  async function fetchSimWorkerMixins() {
    const src = await (await fetch(`${MOD_BASE}/main.mod.js`)).text();
    // Strip the ESM import of PolyModLoader's own types (we provide stand-ins below instead of
    // actually depending on PolyModLoader) and the trailing `export const polyMod = ...` line
    // that instantiates it for PolyModLoader's own benefit - both are ESM syntax `new Function`
    // can't parse, and we construct/run the class ourselves below anyway.
    const body = src.replace(/^import[^\n]*\n/m, '').replace(/^export\s+const\s+polyMod\s*=.*$/m, '');

    const simMixins = [];
    class PolyModStub {}
    const MixinType = { INSERT: 'INSERT', REPLACEBETWEEN: 'REPLACEBETWEEN' };
    const SettingType = { BOOL: 'BOOL' };
    const pml = {
      registerSimWorkerMixin(m) { simMixins.push(m); },
      // Everything else main.mod.js registers is either PolyModLoader-only plumbing or
      // main-thread stuff page.js already covers via __ptaiEval - safe to no-op here.
      registerGlobalMixin() {},
      registerSettingCategory() {},
      registerSetting() {},
      registerBindCategory() {},
      registerKeybind() {},
      getFromPolyTrack() {},
    };

    // eslint-disable-next-line no-new-func
    const ChauffeurMod = new Function('PolyMod', 'MixinType', 'SettingType', body + '\nreturn ChauffeurMod;')(
      PolyModStub,
      MixinType,
      SettingType
    );
    const mod = new ChauffeurMod();
    mod.baseUrl = CDN_BASE;
    mod.modVersion = MOD_VERSION;
    mod.preInit(pml); // registerSimWorkerMixin calls happen here; init() is PolyModLoader/DOM-only, skip it.
    return simMixins;
  }

  // Our own addition, not in upstream's main.mod.js: lets the debug panel (below) retune the
  // driver's post-processing live, without touching anything the trained model depends on - and,
  // separately, lets it edit the model's own lookahead sample distances (`trailOffsets`), which
  // IS touching what the model was trained on (see README: this one can make the AI drive worse,
  // it's exposed because it was asked for, not because it's risk-free).
  // `aiDriver` (the public API object) and `aiDriver.backend.assets.consts` (the loaded
  // consts.json, holding `trailOffsets`) are both plain properties confirmed by reading
  // ai_mod/polytrack-ai.classic.js and polytrack-ai-local-v3.classic.js directly - not guessed.
  const TUNING_MIXIN = {
    type: 'INSERT',
    token: 'function r(i) {\n            const r = i.data;',
    func:
      '\n            if ("aiTuning" === r.messageType) {\n' +
      '              if (aiDriver && aiDriver.controller) {\n' +
      '                const c = aiDriver.controller, p = r.params || {};\n' +
      '                if ("frameSkip" in p) c.frameSkip = p.frameSkip | 0;\n' +
      '                if ("steerMax" in p) c.steerMax = +p.steerMax;\n' +
      '                if ("steerDeadband" in p) c.steerDeadband = +p.steerDeadband;\n' +
      '                if ("brakeMinSpeed" in p) c.brakeMinSpeed = +p.brakeMinSpeed;\n' +
      '                if ("steerMinHold" in p) c.steerMinHold = p.steerMinHold | 0;\n' +
      '                if ("longMinHold" in p) c.longMinHold = p.longMinHold | 0;\n' +
      '                if ("airLongHold" in p) c.airLongHold = p.airLongHold | 0;\n' +
      '                if ("allowReset" in p) c.allowReset = !!p.allowReset;\n' +
      '              }\n' +
      '              if (Array.isArray(r.trailOffsets) && aiDriver && aiDriver.backend && aiDriver.backend.assets && aiDriver.backend.assets.consts) {\n' +
      '                aiDriver.backend.assets.consts.trailOffsets = r.trailOffsets.map(Number);\n' +
      '              }\n' +
      '              return;\n' +
      '            }\n',
  };

  // ---------------------------------------------------------------------------------------------
  // Experimental: online exploration. NOT part of upstream, and NOT verified through actual
  // live multi-attempt play the way everything above was (that would mean driving the car to
  // failure dozens of times to watch it learn - impractical to do here). It's implemented
  // directly against the confirmed real signatures below (read from source, not guessed) and
  // fails safe (every tick is wrapped in try/catch; a bug here can never break driving or crash
  // the worker), but treat it as a first pass that will likely need live tuning. See README.
  //
  // Confirmed from ai_mod/polytrack-ai.classic.js:
  //   - the per-decision call is `this.controller.beginDecision(carState, decision)`, where
  //     `decision.steer` is the model's raw continuous steering output (-1..1) and `carState` has
  //     `.nextCheckpointIndex`. That's the one point where a bias can be added to *what the AI is
  //     trying to do* before it's converted to bang-bang left/right key presses.
  //   - `tickInputs`'s own `reset` parameter only *notifies* the AI that a reset already
  //     happened elsewhere; it does not itself cause one. So actually restarting a stuck/crashed
  //     attempt has to happen from the main thread (simulating the game's own R/Enter restart
  //     key), not from inside the worker - see wireUpExploreListener() below.
  //
  // Learning rule: a plain per-checkpoint evolution-strategy search. Each attempt, a random
  // steering bias is sampled once per checkpoint segment reached; if the attempt's reward (how
  // far it got, time-penalized) beats the running average, that bias is nudged permanently toward
  // what was sampled (classic REINFORCE-style update) - the mechanism by which it can gradually
  // learn to cut corners tighter (or wider) than the trained model alone would, including,
  // possibly, finding an actual shortcut if one exists near a checkpoint. It only persists for
  // the current page session (see README for why cross-session persistence isn't in this pass).
  //
  // v0.4.0 adds two more reward signals on top of "how far before stuck", both read from data the
  // trained backend already computes (not reverse-engineered): a positive, time-scaled reward for
  // actually finishing a lap (`kind: "lap"`, reward dominated by lap time, not just checkpoints),
  // and a running penalty on `decision.diag.lateral` - the AI's own lateral distance from
  // whatever centerline it's currently tracking. Confirmed from main.mod.js's own
  // `_worldRecordCenterline()`: when the attached track has a leaderboard entry and a *verified*
  // replay of it exists, that centerline IS the world-record line (not the trained model's
  // learned-average line) - so `lateral` doubles as "distance from the WR ghost" for free,
  // whenever the backend picked a WR-based centerline (see TRACKINFO_MIXIN below for how we
  // learn which one it picked). No separate ghost-decode pipeline needed: upstream's own
  // leaderboard-fetch + replay-decode + centerline-build chain already runs before every attach
  // if `t.id`/`t.code` are set (confirmed: they are, from aiAttach's own `track.getId()` call) -
  // this just teaches the exploration loop to care about its output.
  const EXPLORE_INIT_MIXIN = {
    type: 'INSERT',
    token: '',
    func:
      'let __explore = { enabled: false, sigma: 0.08, alpha: 0.15, stuckMs: 8000, lapBonus: 50, ' +
      'timeWeight: 1, lateralWeight: 0.3, wrapped: false, theta: new Map(), attempt: null, ' +
      'baseline: 0, attempts: 0, bestReward: -Infinity, bestLapSec: null };\n' +
      'function __exploreStartAttempt() {\n' +
      '  __explore.attempt = { lastProgressAt: Date.now(), startedAt: Date.now(), maxCkpt: -1, ' +
      'epsilon: new Map(), sumAbsLateral: 0, lateralSamples: 0, finished: false };\n' +
      '}\n' +
      'function __exploreSample(bin) {\n' +
      '  if (!__explore.attempt.epsilon.has(bin)) {\n' +
      '    const r1 = Math.random(), r2 = Math.random();\n' +
      '    const gauss = Math.sqrt(-2 * Math.log(Math.max(1e-9, r1))) * Math.cos(2 * Math.PI * r2);\n' +
      '    __explore.attempt.epsilon.set(bin, gauss * __explore.sigma);\n' +
      '  }\n' +
      '  return __explore.attempt.epsilon.get(bin);\n' +
      '}\n' +
      'function __exploreEndAttempt(reward, kind, lapSec) {\n' +
      '  const a = __explore.attempt;\n' +
      '  if (!a) return;\n' +
      '  const advantage = reward - __explore.baseline;\n' +
      '  for (const [bin, eps] of a.epsilon) {\n' +
      '    const base = __explore.theta.get(bin) || 0;\n' +
      '    __explore.theta.set(bin, Math.max(-0.6, Math.min(0.6, base + __explore.alpha * eps * advantage)));\n' +
      '  }\n' +
      '  __explore.baseline = __explore.baseline * 0.9 + reward * 0.1;\n' +
      '  __explore.attempts += 1;\n' +
      '  if (reward > __explore.bestReward) __explore.bestReward = reward;\n' +
      '  if (kind === "lap" && Number.isFinite(lapSec) && (__explore.bestLapSec == null || lapSec < __explore.bestLapSec)) {\n' +
      '    __explore.bestLapSec = lapSec;\n' +
      '  }\n' +
      '  try {\n' +
      '    postMessage({ messageType: "aiExploreStats", attempts: __explore.attempts, baseline: __explore.baseline, ' +
      'bestReward: __explore.bestReward, thetaSize: __explore.theta.size, lastReward: reward, ' +
      'lastKind: kind || "stuck", lastLapSec: Number.isFinite(lapSec) ? lapSec : null, bestLapSec: __explore.bestLapSec });\n' +
      '  } catch (e) {}\n' +
      '  __exploreStartAttempt();\n' +
      '}\n',
  };
  // `__exploreWrap` (below) is deliberately NOT part of this mixin: it reads the bundle's own
  // `aiDriver` variable, and this mixin's empty INSERT token puts its code at the very top of the
  // worker file, outside whatever closure the real bundle wraps itself in. A function defined
  // there closes over *that* top-level scope regardless of where it's later called from, so if
  // `aiDriver` only exists inside the bundle's own closure, this function would never see it -
  // silently never wrapping, with no error (confirmed live: exploration's stuck-detect/restart
  // never fired, with zero aiExplore* messages and no worker errors, across several clean runs).
  // Fixed by inlining the wrap logic directly into EXPLORE_MSG_MIXIN below, which inserts at the
  // same token as TUNING_MIXIN - i.e. genuinely inside the scope that can see `aiDriver`.

  const EXPLORE_MSG_MIXIN = {
    type: 'INSERT',
    token: 'function r(i) {\n            const r = i.data;',
    func:
      '\n            if ("aiExplore" === r.messageType) {\n' +
      '              const p = r.params || {};\n' +
      '              if ("sigma" in p) __explore.sigma = +p.sigma;\n' +
      '              if ("alpha" in p) __explore.alpha = +p.alpha;\n' +
      '              if ("stuckMs" in p) __explore.stuckMs = +p.stuckMs;\n' +
      '              if ("lapBonus" in p) __explore.lapBonus = +p.lapBonus;\n' +
      '              if ("timeWeight" in p) __explore.timeWeight = +p.timeWeight;\n' +
      '              if ("lateralWeight" in p) __explore.lateralWeight = +p.lateralWeight;\n' +
      '              if (r.resetLearning) {\n' +
      '                __explore.theta = new Map();\n' +
      '                __explore.baseline = 0;\n' +
      '                __explore.attempts = 0;\n' +
      '                __explore.bestReward = -Infinity;\n' +
      '              }\n' +
      '              if ("enabled" in p) {\n' +
      '                __explore.enabled = !!p.enabled;\n' +
      '                if (__explore.enabled && !__explore.wrapped && aiDriver && aiDriver.controller && ' +
      'typeof aiDriver.controller.beginDecision === "function") {\n' +
      '                  __explore.wrapped = true;\n' +
      '                  const orig = aiDriver.controller.beginDecision.bind(aiDriver.controller);\n' +
      '                  __exploreStartAttempt();\n' +
      '                  aiDriver.controller.beginDecision = function (carState, decision) {\n' +
      '                    try {\n' +
      // `carState` here is a minimal object (just speedKmh/wheelContact) - it does NOT carry
      // nextCheckpointIndex despite that being the documented shape elsewhere in upstream's
      // source. Confirmed live (v0.3.4's one-shot diagnostic): the checkpoint index this build
      // actually exposes at this call site lives on `decision.diag.nci` instead - `diag` is the
      // same object upstream's own decision-HUD reads from, built as `nci: i.nextCheckpointIndex`
      // in the real (richer) carState upstream calls `i` elsewhere. Only populated while the
      // decision HUD is on (same default as this panel's "Show decision HUD" toggle), so this
      // reads from `decision`, not `carState`.
      '                      const nci = decision && decision.diag ? decision.diag.nci : undefined;\n' +
      // `decision.diag.lateral` is the AI's own lateral distance from whatever centerline the
      // backend picked for this track (trained-average OR, when a verified WR replay exists for
      // it, the world-record line itself - see TRACKINFO_MIXIN/README). Accumulated here so both
      // ending paths below can penalize "far from the line" the same way they penalize "stuck".
      '                      const lateral = decision && decision.diag ? decision.diag.lateral : undefined;\n' +
      '                      if (__explore.enabled && Number.isFinite(nci)) {\n' +
      '                        const bin = nci;\n' +
      '                        if (Number.isFinite(lateral)) {\n' +
      '                          __explore.attempt.sumAbsLateral += Math.abs(lateral);\n' +
      '                          __explore.attempt.lateralSamples += 1;\n' +
      '                        }\n' +
      '                        if (bin > __explore.attempt.maxCkpt) {\n' +
      '                          __explore.attempt.maxCkpt = bin;\n' +
      '                          __explore.attempt.lastProgressAt = Date.now();\n' +
      '                        }\n' +
      '                        const eps = __exploreSample(bin);\n' +
      '                        const bias = (__explore.theta.get(bin) || 0) + eps;\n' +
      '                        const biasedSteer = Math.max(-1, Math.min(1, (decision.steer || 0) + bias));\n' +
      '                        decision = Object.assign({}, decision, { steer: biasedSteer });\n' +
      '                        const avgLateral = __explore.attempt.lateralSamples ? ' +
      '__explore.attempt.sumAbsLateral / __explore.attempt.lateralSamples : 0;\n' +
      // Lap-finish detection: nci wrapping back to (near) 0 after the attempt has visibly made it
      // partway round the track is the only finish signal available here - carState/decision never
      // carry an explicit "lap complete" flag live (same gap as the missing nextCheckpointIndex
      // that v0.3.5 worked around). The age/maxCkpt guards exist only to not mistake "just
      // started, nci is still 0" for "just finished a lap". Unverified against a real multi-lap
      // run - see README.
      '                        const age = Date.now() - __explore.attempt.startedAt;\n' +
      '                        if (!__explore.attempt.finished && bin === 0 && __explore.attempt.maxCkpt >= 2 && age > 3000) {\n' +
      '                          __explore.attempt.finished = true;\n' +
      '                          const lapSec = age / 1000;\n' +
      '                          const reward = __explore.lapBonus + __explore.attempt.maxCkpt - ' +
      'lapSec * __explore.timeWeight - avgLateral * __explore.lateralWeight;\n' +
      '                          __exploreEndAttempt(reward, "lap", lapSec);\n' +
      '                          try { postMessage({ messageType: "aiExploreRestart", reason: "lap" }); } catch (e) {}\n' +
      '                        } else if (!__explore.attempt.finished) {\n' +
      '                          const stuckFor = Date.now() - __explore.attempt.lastProgressAt;\n' +
      '                          if (stuckFor > __explore.stuckMs) {\n' +
      '                            const reward = __explore.attempt.maxCkpt - stuckFor / 60000 - ' +
      'avgLateral * __explore.lateralWeight;\n' +
      '                            __exploreEndAttempt(reward, "stuck");\n' +
      '                            try { postMessage({ messageType: "aiExploreRestart", reason: "stuck" }); } catch (e) {}\n' +
      '                          }\n' +
      '                        }\n' +
      '                      }\n' +
      '                    } catch (err) {\n' +
      '                      try { postMessage({ messageType: "aiExploreError", message: String((err && err.message) || err) }); } catch (e2) {}\n' +
      '                    }\n' +
      '                    return orig(carState, decision);\n' +
      '                  };\n' +
      '                }\n' +
      '                if (aiDriver && aiDriver.controller) aiDriver.controller.allowReset = true;\n' +
      '              }\n' +
      '              return;\n' +
      '            }\n',
  };

  // Surfaces what centerline the trained backend actually picked for the current track, so the
  // debug panel can show whether exploration's `lateral` reward (above) is tracking the trained
  // model's own line or - when a verified world-record replay exists for this track - the WR
  // ghost's line instead. Targets the exact `aiLog(2, info.model + " / " + info.centerlineSource +
  // ...)` call inside upstream's own `aiAttach()` (itself one of the sim-worker mixins we already
  // splice in above, at the token's own position in the ALREADY-PATCHED source - hence this mixin
  // is applied after `mixins.forEach(...)` below, not inside it). `info.centerlineSource` is
  // upstream's own string, e.g. "route from run <id>, verified" for a WR-derived line vs.
  // "cached-empirical" / "model" for a fallback - read directly from `_worldRecordCenterline()`'s
  // own return value, not guessed. Unverified against a real track with existing leaderboard
  // entries - see README.
  const TRACKINFO_MIXIN = {
    type: 'INSERT',
    token:
      'aiLog(2,info.model+" / "+info.centerlineSource+(info.degraded?" (degraded)":"")+' +
      '" / "+info.arcLength+" m"+(aiEnabled?"":" - off"))',
    func:
      ';try { postMessage({ messageType: "aiTrackInfo", model: info.model, centerlineSource: info.centerlineSource, ' +
      'degraded: !!info.degraded, arcLength: info.arcLength }); } catch (e) {}',
  };

  // ---------------------------------------------------------------------------------------------
  // Fuzzy token matching: upstream's mixin tokens are copied from a pretty-printed build of the
  // game, but the live game ships fully minified (no whitespace, and property lists sometimes
  // drop a trailing comma the formatted copy still has). Verified live: matching on whitespace-
  // and trailing-comma-stripped text, then mapping back to the original string's offsets, is what
  // makes every mixin below actually find its target in the real minified source.
  // ---------------------------------------------------------------------------------------------

  function buildNormalizedIndex(src) {
    let norm = '';
    const map = []; // map[normIndex] = index into src of that character
    const n = src.length;
    for (let i = 0; i < n; i++) {
      const ch = src[i];
      if (/\s/.test(ch)) continue;
      if (ch === ',') {
        let j = i + 1;
        while (j < n && /\s/.test(src[j])) j++;
        if (j < n && (src[j] === '}' || src[j] === ')' || src[j] === ']')) continue; // drop trailing comma
      }
      norm += ch;
      map.push(i);
    }
    return { norm, map };
  }

  function normalizeStr(s) {
    return buildNormalizedIndex(s).norm;
  }

  // Finds `token`'s span in `src` (both as original-string offsets), searching from `fromOrig`
  // onward if given. Returns null if not found.
  function findSpan(src, token, fromOrig) {
    const { norm, map } = buildNormalizedIndex(src);
    const normTok = normalizeStr(token);
    let fromNorm = 0;
    if (fromOrig != null) {
      fromNorm = map.findIndex((o) => o >= fromOrig);
      if (fromNorm < 0) fromNorm = norm.length;
    }
    const idx = norm.indexOf(normTok, fromNorm);
    if (idx < 0) return null;
    return { origStart: map[idx], origEndExclusive: map[idx + normTok.length - 1] + 1 };
  }

  function applyMixin(src, m, label) {
    if (m.type === 'INSERT') {
      if (m.token === '') return m.func + src;
      const span = findSpan(src, m.token);
      if (!span) {
        warn(`mixin "${label}" token not found - skipping (this mixin's effect will be missing)`);
        return src;
      }
      return src.slice(0, span.origEndExclusive) + m.func + src.slice(span.origEndExclusive);
    }
    if (m.type === 'REPLACEBETWEEN') {
      const s1 = findSpan(src, m.tokenStart);
      if (!s1) {
        warn(`mixin "${label}" tokenStart not found - skipping`);
        return src;
      }
      const s2 = findSpan(src, m.tokenEnd, s1.origEndExclusive);
      if (!s2) {
        warn(`mixin "${label}" tokenEnd not found - skipping`);
        return src;
      }
      return src.slice(0, s1.origStart) + m.func + src.slice(s2.origEndExclusive);
    }
    return src;
  }

  // The patched worker still contains `importScripts("lib/polytrack_physics.js")` and, inside
  // that script, a relative fetch/XHR for the .wasm binary - both resolved against the worker's
  // *own* URL. A Blob URL has no real path, so those relative loads 404/error out. Verified live:
  // prepending this shim (which rewrites any plainly-relative URL against the ORIGINAL worker
  // URL's directory, before handing it to the real importScripts/XHR/fetch) fixes it completely.
  function buildRelativeUrlShim(baseDir) {
    return `(function(){
  var BASE = ${JSON.stringify(baseDir)};
  function fix(u) {
    if (typeof u !== 'string') return u;
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(u) || u.startsWith('//') || u.startsWith('/')) return u;
    return BASE + u;
  }
  var nativeImportScripts = self.importScripts;
  self.importScripts = function () {
    return nativeImportScripts.apply(self, Array.prototype.map.call(arguments, fix));
  };
  var nativeOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url) {
    var args = Array.prototype.slice.call(arguments);
    args[1] = fix(url);
    return nativeOpen.apply(this, args);
  };
  var nativeFetch = self.fetch;
  if (nativeFetch) {
    self.fetch = function (input, init) {
      return nativeFetch.call(self, typeof input === 'string' ? fix(input) : input, init);
    };
  }
})();\n`;
  }

  async function buildPatchedWorkerBlobUrl(originalUrl) {
    const [workerSrc, mixins] = await Promise.all([
      fetch(originalUrl).then((r) => r.text()),
      fetchSimWorkerMixins(),
    ]);

    // The real payload mixin (index 0 in upstream) hardcodes modBase + "/" + modVersion + "/data"
    // as AI_DATA_URL. We don't control that string directly (it comes from upstream's own code),
    // so just make sure our CDN_BASE/MOD_VERSION resolve to the same AI_DATA_URL we computed above.
    let patched = workerSrc;
    mixins.forEach((m, idx) => {
      patched = applyMixin(patched, m, `sim#${idx}`);
    });
    patched = applyMixin(patched, TUNING_MIXIN, 'aiTuning (local addition)');
    patched = applyMixin(patched, EXPLORE_INIT_MIXIN, 'explore init (local addition)');
    patched = applyMixin(patched, EXPLORE_MSG_MIXIN, 'explore message handler (local addition)');
    patched = applyMixin(patched, TRACKINFO_MIXIN, 'track info readout (local addition)');

    const baseDir = originalUrl.slice(0, originalUrl.lastIndexOf('/') + 1);
    patched = buildRelativeUrlShim(baseDir) + patched;

    const blob = new Blob([patched], { type: 'application/javascript' });
    return URL.createObjectURL(blob);
  }

  // ---------------------------------------------------------------------------------------------
  // 2. Intercept creation of the simulation worker and hand back a patched one, without blocking
  //    the game's (synchronous) `new Worker(...)` call while we fetch/patch asynchronously.
  // ---------------------------------------------------------------------------------------------

  const NativeWorker = UW.Worker;
  const SIM_WORKER_RE = /simulation_worker[^/]*\.bundle\.js(?:[?#].*)?$/i;

  function registerWithBus(worker) {
    const bus = UW.__ptai || (UW.__ptai = { workers: [], onWorker: null });
    bus.workers.push(worker);
    if (bus.onWorker) bus.onWorker(worker);
  }

  // A drop-in stand-in for the real Worker while the patched source is still being fetched. Once
  // the real one is ready, we replay anything queued and forward all its events/messages.
  class DeferredWorker extends EventTarget {
    constructor(readyPromise) {
      super();
      this._queue = [];
      this._real = null;
      this.onmessage = null;
      this.onerror = null;
      readyPromise.then((real) => {
        this._real = real;
        real.addEventListener('message', (e) => this._relay('message', e));
        real.addEventListener('error', (e) => this._relay('error', e));
        for (const args of this._queue) real.postMessage(...args);
        this._queue.length = 0;
      });
    }
    _relay(type, e) {
      const handler = type === 'message' ? this.onmessage : this.onerror;
      if (typeof handler === 'function') handler.call(this, e);
      this.dispatchEvent(new MessageEvent(type, { data: e.data }));
    }
    postMessage(...args) {
      if (this._real) this._real.postMessage(...args);
      else this._queue.push(args);
    }
    terminate() {
      if (this._real) this._real.terminate();
    }
  }

  UW.Worker = function (scriptURL, options) {
    let resolved;
    try {
      resolved = new URL(scriptURL, location.href).href;
    } catch {
      resolved = String(scriptURL);
    }
    if (!SIM_WORKER_RE.test(resolved)) {
      return new NativeWorker(scriptURL, options);
    }
    log('intercepted simulation worker creation, patching in the AI driver...');
    const deferred = new DeferredWorker(
      buildPatchedWorkerBlobUrl(resolved)
        .then((blobUrl) => {
          log('worker patched successfully, AI driver is live');
          const w = new NativeWorker(blobUrl, options);
          registerWithBus(w);
          return w;
        })
        .catch((err) => {
          warn('failed to patch simulation worker, falling back to the unmodified game (no AI):', err);
          const w = new NativeWorker(scriptURL, options);
          return w;
        })
    );
    registerWithBus(deferred);
    return deferred;
  };
  UW.Worker.prototype = NativeWorker.prototype;

  // ---------------------------------------------------------------------------------------------
  // 3. Load upstream's own main-thread glue: gives us the AI toggle button and decision HUD for
  //    free. Its ray-overlay and TAS-leaderboard-merge features need `__ptaiEval`, which (verified
  //    live) the real game does not expose - those two stay inactive, logging their own warning;
  //    everything else here works without it.
  // ---------------------------------------------------------------------------------------------

  function injectScript(src) {
    const s = document.createElement('script');
    s.src = src;
    s.defer = true;
    (document.head || document.documentElement).appendChild(s);
    return s;
  }

  injectScript(PAGE_GLUE_URL);

  // ---------------------------------------------------------------------------------------------
  // 4. Vision/path map: a 2D top-down canvas showing the AI's sensor rays and the lookahead path
  //    it's currently following, fed straight from the worker's own `aiRaysData` messages - no
  //    __ptaiEval/three.js scene needed at all (that was only ever needed for drawing the lines
  //    as 3D overlays *in the game world*; the underlying ray/path data was always just a plain
  //    postMessage, independent of that hook). This is what actually fixes "can't see vision
  //    lines": the data was reaching the page the whole time, nothing was drawing it.
  // ---------------------------------------------------------------------------------------------

  // Mirrors ai_mod/page.js's own `_toCar`: turns a world-space point into a point relative to
  // the car (position subtracted, then rotated by the car's orientation's inverse). Every
  // position in an `aiRaysData` message (ray origins/ends, trail nodes, the next-gate point) is
  // in world space; this is what makes them plottable relative to a car drawn at a fixed spot.
  function makeToCarFrame(pose) {
    if (!pose) return (p) => p;
    const [px, py, pz] = pose.position;
    const [qx, qy, qz, qw] = pose.quaternion;
    const c = [
      1 - 2 * (qy * qy + qz * qz), 2 * (qx * qy - qz * qw), 2 * (qx * qz + qy * qw),
      2 * (qx * qy + qz * qw), 1 - 2 * (qx * qx + qz * qz), 2 * (qy * qz - qx * qw),
      2 * (qx * qz - qy * qw), 2 * (qy * qz + qx * qw), 1 - 2 * (qx * qx + qy * qy),
    ];
    return (p) => {
      const dx = p[0] - px, dy = p[1] - py, dz = p[2] - pz;
      return [c[0] * dx + c[3] * dy + c[6] * dz, c[1] * dx + c[4] * dy + c[7] * dz, c[2] * dx + c[5] * dy + c[8] * dz];
    };
  }

  // Same material-color / distance-ramp palette as upstream's 3D overlay (ai_mod/page.js's `c`
  // object), just reused for 2D lines instead of three.js LineSegments.
  const RAY_COLORS = ['#737380', '#40f266', '#ff4733', '#59a6ff'];
  function rayRamp(dist) {
    const t = 3.7 * Math.min(1, Math.max(0, dist));
    const f = (shift) => {
      const n = (shift + t) % 6;
      return Math.round(255 * (1 - Math.max(0, Math.min(n, 4 - n, 1))));
    };
    return `rgb(${f(5)},${f(3)},${f(1)})`;
  }

  class RayMap {
    constructor(canvas) {
      this.canvas = canvas;
      this.ctx = canvas.getContext('2d');
      this.scale = 6; // pixels per world unit
      this.latest = null;
    }
    onRaysData(d) {
      this.latest = d;
      this.draw();
    }
    onRaysClear() {
      this.latest = null;
      this.draw();
    }
    draw() {
      const { ctx, canvas } = this;
      const w = canvas.width, h = canvas.height;
      ctx.clearRect(0, 0, w, h);
      ctx.fillStyle = '#0a0f28';
      ctx.fillRect(0, 0, w, h);
      const cx = w / 2, cy = h * 0.72; // car sits a bit below center so more of the look-ahead fits on screen
      const toScreen = (p) => [cx + p[0] * this.scale, cy - p[2] * this.scale];

      const d = this.latest;
      if (d) {
        const toCar = makeToCarFrame(d.pose);
        const n = d.mats.length;
        for (let i = 0; i < n; i++) {
          let origin = i < d.nNear ? d.nearOrigin : d.lookOrigin;
          if (d.groups) {
            for (const g of d.groups) {
              if (i >= g.start && i < g.start + g.count) {
                origin = g.origin;
                break;
              }
            }
          }
          const end = [d.ends[3 * i], d.ends[3 * i + 1], d.ends[3 * i + 2]];
          const [ox, oy] = toScreen(toCar(origin));
          const [ex, ey] = toScreen(toCar(end));
          ctx.strokeStyle = d.dists ? rayRamp(d.dists[i]) : RAY_COLORS[d.mats[i]] || RAY_COLORS[0];
          ctx.globalAlpha = d.weights ? Math.max(0.15, d.weights[i]) : 0.85;
          ctx.beginPath();
          ctx.moveTo(ox, oy);
          ctx.lineTo(ex, ey);
          ctx.stroke();
        }
        ctx.globalAlpha = 1;

        // The planned path: from the car's near-ray origin, through the next gate, through each
        // lookahead node in order - this is literally what the AI is steering toward.
        if (d.trail) {
          const pts = [d.nearOrigin, d.trail.gate, ...(d.trail.nodes || [])].map((p) => toScreen(toCar(p)));
          ctx.strokeStyle = '#bf80ff';
          ctx.lineWidth = 2;
          ctx.beginPath();
          pts.forEach(([x, y], i) => (i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
          ctx.stroke();
          ctx.lineWidth = 1;
          ctx.fillStyle = '#ffd966';
          for (const [x, y] of pts.slice(1)) {
            ctx.beginPath();
            ctx.arc(x, y, 3, 0, Math.PI * 2);
            ctx.fill();
          }
        }
      }

      // The car itself, drawn fixed (everything above is already car-relative), facing up.
      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      ctx.moveTo(cx, cy - 9);
      ctx.lineTo(cx - 6, cy + 7);
      ctx.lineTo(cx + 6, cy + 7);
      ctx.closePath();
      ctx.fill();

      if (!d) {
        ctx.fillStyle = '#dfe4ffaa';
        ctx.font = '12px monospace';
        ctx.fillText('waiting for ray data (enable AI + rays)...', 10, 16);
      }
    }
  }

  let rayMap = null;
  function wireUpRayMapListener() {
    const bus = UW.__ptai || (UW.__ptai = { workers: [], onWorker: null });
    const attach = (worker) => {
      worker.addEventListener('message', (e) => {
        const msg = e.data;
        if (!msg || typeof msg.messageType !== 'string' || !rayMap) return;
        if (msg.messageType === 'aiRaysData') rayMap.onRaysData(msg);
        else if (msg.messageType === 'aiRaysClear') rayMap.onRaysClear();
      });
    };
    bus.workers.forEach(attach);
    const prevOnWorker = bus.onWorker;
    bus.onWorker = (worker) => {
      if (prevOnWorker) prevOnWorker(worker);
      attach(worker);
    };
  }

  // ---------------------------------------------------------------------------------------------
  // Main-thread half of the experimental explorer (see EXPLORE_INIT_MIXIN and EXPLORE_MSG_MIXIN
  // above for the worker half). The worker can decide an attempt is stuck and ask for a restart,
  // but it genuinely cannot trigger one itself (confirmed by reading `tickInputs` - its own
  // `reset` flag only notifies the AI a reset already happened, it doesn't request one). So
  // "restarting" here means simulating the same key the game's own instructions name for it: R.
  // Confirmed live: dispatching that synthetic keydown/keyup while the game's own "stuck" prompt
  // is showing does make it respawn at the last checkpoint, same as a real keypress would.
  //
  // v0.4.0: a restart can now also be requested with `reason: "lap"` (the worker finished a full
  // lap rather than getting stuck). What screen/prompt the game shows after crossing the finish
  // line live has NOT been confirmed the way the "stuck" prompt + R was - so this also tries
  // Enter, in case finishing shows a results/continue screen R doesn't dismiss. Fails soft either
  // way: worst case this is a no-op keypress and the user restarts that one lap manually.
  // ---------------------------------------------------------------------------------------------
  const exploreStats = {
    attempts: 0, baseline: 0, bestReward: -Infinity, thetaSize: 0, lastReward: null, lastError: null,
    lastKind: null, lastLapSec: null, bestLapSec: null,
  };
  const trackInfoStats = { model: null, centerlineSource: null, degraded: false, arcLength: null };
  let exploreStatsListeners = [];
  let trackInfoListeners = [];
  function wireUpExploreListener() {
    const bus = UW.__ptai || (UW.__ptai = { workers: [], onWorker: null });
    const attach = (worker) => {
      worker.addEventListener('message', (e) => {
        const msg = e.data;
        if (!msg || typeof msg.messageType !== 'string') return;
        if (msg.messageType === 'aiExploreStats') {
          Object.assign(exploreStats, msg);
          exploreStatsListeners.forEach((fn) => fn(exploreStats));
        } else if (msg.messageType === 'aiTrackInfo') {
          Object.assign(trackInfoStats, msg);
          trackInfoListeners.forEach((fn) => fn(trackInfoStats));
        } else if (msg.messageType === 'aiExploreRestart') {
          try {
            const codes = msg.reason === 'lap' ? ['KeyR', 'Enter'] : ['KeyR'];
            for (const code of codes) {
              const key = code === 'Enter' ? 'Enter' : 'r';
              for (const type of ['keydown', 'keyup']) {
                document.dispatchEvent(new KeyboardEvent(type, { code, key, bubbles: true, cancelable: true }));
              }
            }
            // Confirmed live (2026-11-27): a restart can leave the race fully frozen - no further
            // aiRaysData/decisions at all (raysReceived stops incrementing), the exact same
            // frozen state the car sits in right after the very first page load, until something
            // sends an actual throttle keypress. R/Enter alone don't do this (they dismiss
            // whatever screen follows a finish/respawn, but don't themselves kick off driving).
            // Inconsistent live across both "stuck" and "lap" restarts - sometimes a restart
            // resumes driving on its own, sometimes it doesn't - so this kick now runs after
            // every restart rather than only "lap", since scoping it to one reason didn't match
            // what was actually observed.
            setTimeout(() => {
              document.dispatchEvent(new KeyboardEvent('keydown', { code: 'ArrowUp', key: 'ArrowUp', bubbles: true, cancelable: true }));
              setTimeout(() => {
                document.dispatchEvent(new KeyboardEvent('keyup', { code: 'ArrowUp', key: 'ArrowUp', bubbles: true, cancelable: true }));
              }, 300);
            }, 400);
          } catch (err) {
            warn('could not synthesize the restart keypress:', err);
          }
        } else if (msg.messageType === 'aiExploreError') {
          exploreStats.lastError = msg.message;
          warn('explorer error (caught, driving unaffected):', msg.message);
        }
      });
    };
    bus.workers.forEach(attach);
    const prevOnWorker = bus.onWorker;
    bus.onWorker = (worker) => {
      if (prevOnWorker) prevOnWorker(worker);
      attach(worker);
    };
  }

  // ---------------------------------------------------------------------------------------------
  // 5a. Multi-session dashboard reporting: lets a separate dashboard page (chauffeur-dashboard
  //    .user.js, same repo) show every tab running this script in this browser side by side -
  //    e.g. several PolyTrack accounts each racing for their own fastest lap. GM_setValue's store
  //    is shared across tabs/origins within the same userscript manager install (unlike
  //    localStorage, which is per-origin and would collide between same-origin tabs anyway), so
  //    it's used purely as a small cross-tab bulletin board: each tab writes its own row, keyed by
  //    a per-tab id, on every stats update plus a slow heartbeat; nothing here is read back by
  //    this script itself, and a missing GM_* (e.g. a userscript manager that denied the grant)
  //    just silently disables reporting rather than breaking anything else.
  // ---------------------------------------------------------------------------------------------
  const DASHBOARD_KEY_PREFIX = 'chauffeur-dash:';
  const DASHBOARD_URL_HINT = 'https://example.com/#chauffeur-dashboard';
  const hasGM = typeof GM_setValue === 'function' && typeof GM_deleteValue === 'function';

  let dashboardSessionId;
  try {
    dashboardSessionId = sessionStorage.getItem('chauffeur-session-id');
    if (!dashboardSessionId) {
      dashboardSessionId = Math.random().toString(36).slice(2, 10);
      sessionStorage.setItem('chauffeur-session-id', dashboardSessionId);
    }
  } catch (e) {
    dashboardSessionId = Math.random().toString(36).slice(2, 10);
  }

  let dashboardLabel;
  try {
    dashboardLabel = sessionStorage.getItem('chauffeur-dashboard-label') || `Tab ${dashboardSessionId}`;
  } catch (e) {
    dashboardLabel = `Tab ${dashboardSessionId}`;
  }

  function updateDashboardRecord(s) {
    if (!hasGM) return;
    try {
      GM_setValue(
        DASHBOARD_KEY_PREFIX + dashboardSessionId,
        JSON.stringify({
          label: dashboardLabel,
          attempts: s.attempts || 0,
          bestReward: Number.isFinite(s.bestReward) ? s.bestReward : null,
          bestLapSec: Number.isFinite(s.bestLapSec) ? s.bestLapSec : null,
          lastKind: s.lastKind || null,
          lastLapSec: Number.isFinite(s.lastLapSec) ? s.lastLapSec : null,
          updatedAt: Date.now(),
        })
      );
    } catch (e) {}
  }

  if (hasGM) {
    setInterval(() => updateDashboardRecord(exploreStats), 3000);
    UW.addEventListener('beforeunload', () => {
      try {
        GM_deleteValue(DASHBOARD_KEY_PREFIX + dashboardSessionId);
      } catch (e) {}
    });
  }

  // ---------------------------------------------------------------------------------------------
  // 5. Debug panel: the map above, plus controls to tune the AI and (separately) edit the
  //    model's own lookahead points. See tampermonkey/README.md for which of these is "safe"
  //    tuning (the driver's post-processing) vs. which one genuinely feeds the trained model
  //    something it never saw in training (the lookahead distances) - both are here because
  //    both were asked for, with that distinction called out instead of hidden.
  // ---------------------------------------------------------------------------------------------
  UW.addEventListener('load', () => setTimeout(injectDebugPanel, 500));

  function injectDebugPanel() {
    if (document.getElementById('chauffeur-debug-panel')) return;

    const panel = document.createElement('div');
    panel.id = 'chauffeur-debug-panel';
    panel.style.cssText =
      'position:fixed;top:12px;right:12px;z-index:999999;width:280px;' +
      'background:#111a3acc;color:#dfe4ff;font:12px/1.4 monospace;' +
      'border:1px solid #4a63a8;border-radius:8px;padding:10px;backdrop-filter:blur(4px);' +
      'max-height:92vh;overflow:auto;transition:width 0.15s ease;';

    const titleRow = document.createElement('div');
    titleRow.style.cssText =
      'display:flex;align-items:center;justify-content:space-between;margin-bottom:6px;' +
      'cursor:pointer;user-select:none;';
    const titleText = document.createElement('span');
    titleText.textContent = 'Chauffeur debug';
    titleText.style.cssText = 'font-weight:bold;';
    const chevron = document.createElement('span');
    chevron.style.cssText = 'font-weight:bold;opacity:0.8;margin-left:8px;';
    titleRow.append(titleText, chevron);

    const body = document.createElement('div');
    let collapsed = false;
    try {
      collapsed = localStorage.getItem('chauffeur-panel-collapsed') === '1';
    } catch (e) {}

    function applyCollapsed() {
      body.style.display = collapsed ? 'none' : '';
      chevron.textContent = collapsed ? '▸' : '▾';
      panel.style.width = collapsed ? 'auto' : '280px';
      titleRow.style.marginBottom = collapsed ? '0' : '6px';
    }
    applyCollapsed();

    titleRow.addEventListener('click', () => {
      collapsed = !collapsed;
      applyCollapsed();
      try {
        localStorage.setItem('chauffeur-panel-collapsed', collapsed ? '1' : '0');
      } catch (e) {}
    });
    panel.appendChild(titleRow);
    panel.appendChild(body);

    const canvas = document.createElement('canvas');
    canvas.width = 256;
    canvas.height = 256;
    canvas.style.cssText = 'width:100%;border-radius:4px;margin-bottom:8px;';
    body.appendChild(canvas);
    rayMap = new RayMap(canvas);
    rayMap.draw();
    wireUpRayMapListener();
    wireUpExploreListener();

    const mapLegend = document.createElement('div');
    mapLegend.style.cssText = 'opacity:0.7;margin-bottom:8px;';
    mapLegend.textContent =
      'White triangle = car. Colored lines = vision rays (what it currently senses). ' +
      'Purple line + yellow dots = the lookahead path it is steering toward.';
    body.appendChild(mapLegend);

    function addToggle(labelText, onChange, initial) {
      const row = document.createElement('label');
      row.style.cssText = 'display:flex;align-items:center;gap:6px;margin:4px 0;';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = initial;
      cb.addEventListener('change', () => onChange(cb.checked));
      row.append(cb, labelText);
      body.appendChild(row);
      return cb;
    }

    function addSlider(labelText, min, max, step, initial, onInput) {
      const row = document.createElement('div');
      row.style.cssText = 'margin:6px 0;';
      const span = document.createElement('div');
      span.textContent = `${labelText}: ${initial}`;
      const input = document.createElement('input');
      input.type = 'range';
      input.min = String(min);
      input.max = String(max);
      input.step = String(step);
      input.value = String(initial);
      input.style.width = '100%';
      input.addEventListener('input', () => {
        span.textContent = `${labelText}: ${input.value}`;
        onInput(Number(input.value));
      });
      row.append(span, input);
      body.appendChild(row);
    }

    function sendAiMessage(extra) {
      const bus = UW.__ptai;
      if (!bus) return;
      for (const w of bus.workers) w.postMessage({ messageType: 'aiTuning', ...extra });
    }
    const broadcastTuning = (params) => sendAiMessage({ params });

    const waitForApi = () => {
      const api = UW.ptai;
      if (!api) {
        setTimeout(waitForApi, 300);
        return;
      }
      addToggle('AI enabled', (v) => api.setEnabled(v), false);
      addToggle('Show vision rays + lookahead trail (feeds the map above)', (v) => api.setRays(v), true);
      addToggle('Show decision HUD', (v) => api.setHud(v), true);
      addToggle('Manual-assist guide blending', (v) => api.setGuide(v), true);

      const sep1 = document.createElement('div');
      sep1.style.cssText = 'margin:10px 0 4px;font-weight:bold;opacity:0.85;';
      sep1.textContent = 'Driver tuning (safe - never changes model inputs)';
      body.appendChild(sep1);

      addSlider('Frame skip (decision rate)', 1, 60, 1, 20, (v) => broadcastTuning({ frameSkip: v }));
      addSlider('Steer max', 0.1, 1, 0.01, 0.45, (v) => broadcastTuning({ steerMax: v }));
      addSlider('Steer deadband', 0, 0.2, 0.005, 0.02, (v) => broadcastTuning({ steerDeadband: v }));
      addSlider('Steer min hold (frames)', 0, 20, 1, 0, (v) => broadcastTuning({ steerMinHold: v }));
      addSlider('Throttle/brake min hold (frames)', 0, 20, 1, 0, (v) => broadcastTuning({ longMinHold: v }));
      addSlider('Airborne long hold (frames)', 0, 20, 1, 0, (v) => broadcastTuning({ airLongHold: v }));

      const sep2 = document.createElement('div');
      sep2.style.cssText = 'margin:10px 0 2px;font-weight:bold;opacity:0.85;';
      sep2.textContent = 'Lookahead points (edits the model\'s own inputs)';
      body.appendChild(sep2);
      const warn2 = document.createElement('div');
      warn2.style.cssText = 'opacity:0.7;margin-bottom:6px;';
      warn2.textContent =
        'Distances (world units) ahead of the car the AI samples for its path trail (purple ' +
        'line above). The model was trained on the defaults below - moving these feeds it inputs ' +
        'it never saw, which can make it drive worse, not smarter.';
      body.appendChild(warn2);

      const DEFAULT_TRAIL_OFFSETS = [10, 25, 45, 75, 115, 165]; // from upstream's 1.3.1/data/consts.json
      const offsetsRow = document.createElement('div');
      offsetsRow.style.cssText = 'display:flex;flex-wrap:wrap;gap:4px;margin-bottom:6px;';
      const offsetInputs = DEFAULT_TRAIL_OFFSETS.map((val) => {
        const inp = document.createElement('input');
        inp.type = 'number';
        inp.value = String(val);
        inp.style.cssText = 'width:48px;background:#0a0f28;color:#dfe4ff;border:1px solid #4a63a8;border-radius:3px;';
        offsetsRow.appendChild(inp);
        return inp;
      });
      body.appendChild(offsetsRow);
      const applyBtn = document.createElement('button');
      applyBtn.textContent = 'Apply lookahead points';
      applyBtn.style.cssText =
        'width:100%;margin-bottom:4px;background:#4a63a8;color:#fff;border:none;border-radius:4px;padding:6px;cursor:pointer;';
      applyBtn.addEventListener('click', () => {
        const trailOffsets = offsetInputs.map((inp) => Number(inp.value)).filter((n) => Number.isFinite(n));
        sendAiMessage({ trailOffsets });
      });
      body.appendChild(applyBtn);
      const resetBtn = document.createElement('button');
      resetBtn.textContent = 'Reset to trained defaults';
      resetBtn.style.cssText =
        'width:100%;background:#2a3356;color:#dfe4ff;border:1px solid #4a63a8;border-radius:4px;padding:6px;cursor:pointer;';
      resetBtn.addEventListener('click', () => {
        offsetInputs.forEach((inp, i) => (inp.value = String(DEFAULT_TRAIL_OFFSETS[i])));
        sendAiMessage({ trailOffsets: DEFAULT_TRAIL_OFFSETS });
      });
      body.appendChild(resetBtn);

      const sep3 = document.createElement('div');
      sep3.style.cssText = 'margin:10px 0 2px;font-weight:bold;opacity:0.85;';
      sep3.textContent = 'Autonomous exploration (experimental)';
      body.appendChild(sep3);
      const warn3 = document.createElement('div');
      warn3.style.cssText = 'opacity:0.7;margin-bottom:6px;';
      warn3.textContent =
        'Learns a per-checkpoint steering bias from repeated attempts. Reward = checkpoints ' +
        'reached before getting stuck, OR (if a lap is actually finished) a time-scored bonus - ' +
        'both penalized by average distance from the line the AI is tracking (the track\'s own ' +
        'line, or the world-record ghost\'s line when one is available - see readout below). May ' +
        'find tighter lines or glitchy shortcuts over many attempts; may also just drive worse for ' +
        'a while. Auto-restart simulates R (stuck) or R+Enter (lap finished) - unverified against ' +
        'a real play session, restart manually if it doesn\'t fire. Resets when you reload the page.';
      body.appendChild(warn3);
      addToggle('Enable exploration (needs AI enabled above)', (v) => sendAiMessage({ messageType: 'aiExplore', params: { enabled: v } }), false);
      addSlider('Exploration noise (sigma)', 0.01, 0.3, 0.01, 0.08, (v) => sendAiMessage({ messageType: 'aiExplore', params: { sigma: v } }));
      addSlider('Learning rate (alpha)', 0.01, 0.5, 0.01, 0.15, (v) => sendAiMessage({ messageType: 'aiExplore', params: { alpha: v } }));
      addSlider('Stuck timeout (seconds)', 2, 30, 1, 8, (v) => sendAiMessage({ messageType: 'aiExplore', params: { stuckMs: v * 1000 } }));
      addSlider('Lap-finish bonus', 0, 200, 5, 50, (v) => sendAiMessage({ messageType: 'aiExplore', params: { lapBonus: v } }));
      addSlider('Lap time penalty weight', 0, 5, 0.1, 1, (v) => sendAiMessage({ messageType: 'aiExplore', params: { timeWeight: v } }));
      addSlider('Off-line (WR/track) penalty weight', 0, 2, 0.05, 0.3, (v) => sendAiMessage({ messageType: 'aiExplore', params: { lateralWeight: v } }));

      const trackInfoEl = document.createElement('div');
      trackInfoEl.style.cssText = 'margin-top:4px;opacity:0.7;';
      body.appendChild(trackInfoEl);
      const renderTrackInfo = (t) =>
        (trackInfoEl.textContent = t.centerlineSource
          ? `Line source: ${t.centerlineSource}${t.degraded ? ' (degraded)' : ''}`
          : 'Line source: (waiting for track attach...)');
      renderTrackInfo(trackInfoStats);
      trackInfoListeners.push(renderTrackInfo);

      const statsEl = document.createElement('div');
      statsEl.style.cssText = 'margin-top:6px;opacity:0.85;white-space:pre-line;';
      body.appendChild(statsEl);
      const fmtLap = (sec) => (Number.isFinite(sec) ? `${sec.toFixed(2)}s` : '-');
      const renderStats = (s) =>
        (statsEl.textContent =
          `Attempts: ${s.attempts}  Best: ${Number.isFinite(s.bestReward) ? s.bestReward.toFixed(1) : '-'}\n` +
          `Running avg: ${s.baseline.toFixed(1)}  Learned biases: ${s.thetaSize}\n` +
          `Best lap: ${fmtLap(s.bestLapSec)}  Last: ${s.lastKind || '-'}${s.lastKind === 'lap' ? ` (${fmtLap(s.lastLapSec)})` : ''}` +
          (s.lastError ? `\n! ${s.lastError}` : ''));
      renderStats(exploreStats);
      exploreStatsListeners.push(renderStats);
      exploreStatsListeners.push(updateDashboardRecord);

      const resetLearnBtn = document.createElement('button');
      resetLearnBtn.textContent = 'Forget everything it has learned';
      resetLearnBtn.style.cssText =
        'width:100%;margin-top:4px;background:#2a3356;color:#dfe4ff;border:1px solid #4a63a8;border-radius:4px;padding:6px;cursor:pointer;';
      resetLearnBtn.addEventListener('click', () => {
        sendAiMessage({ messageType: 'aiExplore', resetLearning: true, params: {} });
        Object.assign(exploreStats, {
          attempts: 0, baseline: 0, bestReward: -Infinity, thetaSize: 0, lastReward: null, lastError: null,
          lastKind: null, lastLapSec: null, bestLapSec: null,
        });
        renderStats(exploreStats);
        updateDashboardRecord(exploreStats);
      });
      body.appendChild(resetLearnBtn);

      const sep4 = document.createElement('div');
      sep4.style.cssText = 'margin:10px 0 2px;font-weight:bold;opacity:0.85;';
      sep4.textContent = 'Multi-session dashboard';
      body.appendChild(sep4);
      const warn4 = document.createElement('div');
      warn4.style.cssText = 'opacity:0.7;margin-bottom:6px;';
      warn4.textContent =
        'Label this tab/account, then open ' + DASHBOARD_URL_HINT + ' in another tab to compare ' +
        'best lap times across every tab running this script in this browser side by side.';
      body.appendChild(warn4);
      const labelRow = document.createElement('div');
      labelRow.style.cssText = 'margin:4px 0;';
      const labelInput = document.createElement('input');
      labelInput.type = 'text';
      labelInput.value = dashboardLabel;
      labelInput.placeholder = 'Account label for the dashboard';
      labelInput.style.cssText =
        'width:100%;background:#0a0f28;color:#dfe4ff;border:1px solid #4a63a8;border-radius:3px;padding:4px;box-sizing:border-box;';
      labelInput.addEventListener('change', () => {
        dashboardLabel = labelInput.value.trim() || dashboardLabel;
        try {
          sessionStorage.setItem('chauffeur-dashboard-label', dashboardLabel);
        } catch (e) {}
        updateDashboardRecord(exploreStats);
      });
      labelRow.appendChild(labelInput);
      body.appendChild(labelRow);
    };
    waitForApi();

    document.body.appendChild(panel);
  }
})();
