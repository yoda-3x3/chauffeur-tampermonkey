// ==UserScript==
// @name         Chauffeur (standalone)
// @namespace    chauffeur-standalone
// @version      0.1.0
// @description  Runs the Chauffeur AI driver + a ray/lookahead debug panel directly on the real PolyTrack site, without needing PolyModLoader installed.
// @author       (community port, not affiliated with cwcinc)
// @match        *://*.itch.zone/*
// @match        *://*.kodub.com/*
// @match        *://*.crazygames.com/*
// @run-at       document-start
// @grant        none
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

  // Cosmetic/identifying config some PolyTrack builds read; harmless if ignored.
  window.polytrackModConfiguration = { modName: 'Chauffeur', author: 'cwcinc (standalone port)', unblocked: true };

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
  // driver's post-processing live, without touching anything the trained model depends on.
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
      '              return;\n' +
      '            }\n',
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

    const baseDir = originalUrl.slice(0, originalUrl.lastIndexOf('/') + 1);
    patched = buildRelativeUrlShim(baseDir) + patched;

    const blob = new Blob([patched], { type: 'application/javascript' });
    return URL.createObjectURL(blob);
  }

  // ---------------------------------------------------------------------------------------------
  // 2. Intercept creation of the simulation worker and hand back a patched one, without blocking
  //    the game's (synchronous) `new Worker(...)` call while we fetch/patch asynchronously.
  // ---------------------------------------------------------------------------------------------

  const NativeWorker = window.Worker;
  const SIM_WORKER_RE = /simulation_worker[^/]*\.bundle\.js(?:[?#].*)?$/i;

  function registerWithBus(worker) {
    const bus = globalThis.__ptai || (globalThis.__ptai = { workers: [], onWorker: null });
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

  window.Worker = function (scriptURL, options) {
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
  window.Worker.prototype = NativeWorker.prototype;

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
  // 4. Debug panel: visualize + tune what the AI is doing right now.
  // ---------------------------------------------------------------------------------------------
  // See tampermonkey/README.md for what's genuinely safe to tune here vs. what only looks
  // editable. Short version: the ray/lookahead sample points below are fixed by the trained
  // model (changing them would just feed it inputs it was never trained on) - they're shown for
  // visibility only. The sliders control the driver's post-processing of the model's output
  // (steering smoothing, throttle/brake hold timers, etc.), which is safe to retune live.
  window.addEventListener('load', () => setTimeout(injectDebugPanel, 500));

  function injectDebugPanel() {
    if (document.getElementById('chauffeur-debug-panel')) return;

    const panel = document.createElement('div');
    panel.id = 'chauffeur-debug-panel';
    panel.style.cssText =
      'position:fixed;top:12px;right:12px;z-index:999999;width:260px;' +
      'background:#111a3acc;color:#dfe4ff;font:12px/1.4 monospace;' +
      'border:1px solid #4a63a8;border-radius:8px;padding:10px;backdrop-filter:blur(4px);';

    const title = document.createElement('div');
    title.textContent = 'Chauffeur debug';
    title.style.cssText = 'font-weight:bold;margin-bottom:6px;cursor:pointer;';
    let collapsed = false;
    const body = document.createElement('div');
    title.addEventListener('click', () => {
      collapsed = !collapsed;
      body.style.display = collapsed ? 'none' : '';
    });
    panel.appendChild(title);
    panel.appendChild(body);

    const note = document.createElement('div');
    note.style.cssText = 'opacity:0.7;margin-bottom:8px;';
    note.textContent =
      'AI toggle + HUD work on the live game. Ray/lookahead overlay needs a hook (__ptaiEval) ' +
      'the live game doesn\'t expose, so that toggle currently has no visual effect here. ' +
      'Sliders tune post-processing only, never the model\'s own inputs.';
    body.appendChild(note);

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

    function broadcastTuning(params) {
      const bus = globalThis.__ptai;
      if (!bus) return;
      for (const w of bus.workers) w.postMessage({ messageType: 'aiTuning', params });
    }

    const waitForApi = () => {
      const api = globalThis.ptai;
      if (!api) {
        setTimeout(waitForApi, 300);
        return;
      }
      addToggle('AI enabled', (v) => api.setEnabled(v), false);
      addToggle('Show vision rays + lookahead trail', (v) => api.setRays(v), true);
      addToggle('Show decision HUD', (v) => api.setHud(v), true);
      addToggle('Manual-assist guide blending', (v) => api.setGuide(v), true);

      addSlider('Frame skip (decision rate)', 1, 60, 1, 20, (v) => broadcastTuning({ frameSkip: v }));
      addSlider('Steer max', 0.1, 1, 0.01, 0.45, (v) => broadcastTuning({ steerMax: v }));
      addSlider('Steer deadband', 0, 0.2, 0.005, 0.02, (v) => broadcastTuning({ steerDeadband: v }));
      addSlider('Steer min hold (frames)', 0, 20, 1, 0, (v) => broadcastTuning({ steerMinHold: v }));
      addSlider('Throttle/brake min hold (frames)', 0, 20, 1, 0, (v) => broadcastTuning({ longMinHold: v }));
      addSlider('Airborne long hold (frames)', 0, 20, 1, 0, (v) => broadcastTuning({ airLongHold: v }));
    };
    waitForApi();

    document.body.appendChild(panel);
  }
})();
