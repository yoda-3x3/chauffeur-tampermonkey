// ==UserScript==
// @name         Chauffeur multi-session dashboard
// @namespace    chauffeur-standalone
// @version      0.1.0
// @description  Compares best lap times across every browser tab running chauffeur.user.js (e.g. several offline/local PolyTrack accounts racing in parallel). Open https://example.com/#chauffeur-dashboard to view it.
// @author       (community port, not affiliated with cwcinc)
// @match        https://example.com/*
// @run-at       document-idle
// @grant        GM_listValues
// @grant        GM_getValue
// @grant        GM_deleteValue
// @updateURL    https://raw.githubusercontent.com/yoda-3x3/chauffeur-tampermonkey/main/chauffeur-dashboard.user.js
// @downloadURL  https://raw.githubusercontent.com/yoda-3x3/chauffeur-tampermonkey/main/chauffeur-dashboard.user.js
// ==/UserScript==

/*
 * WHAT THIS IS
 * ------------
 * A companion to chauffeur.user.js. That script, running in any number of other tabs (each, say,
 * a different offline/local PolyTrack account), writes a small status record - label, best lap
 * time, attempt count, last outcome - into Tampermonkey's own GM_setValue store every few
 * seconds. GM's store is shared across tabs/origins within the same userscript manager install
 * (unlike localStorage, which is per-origin, so same-origin tabs would collide on one key), so
 * this script just reads that shared store and renders it as a live-updating table. It does not
 * talk to chauffeur.user.js directly and does not need to run on the same page as the game.
 *
 * WHY https://example.com
 * ------------------------
 * Tampermonkey needs a real https(s) page to inject into (about:blank and data: URLs are not
 * reliably supported by @match across userscript managers). example.com is a stable, content-free
 * page that loads fast and isn't used for anything else here - this script only activates when
 * the URL's fragment is exactly "#chauffeur-dashboard", so visiting example.com normally (no
 * fragment) does nothing.
 *
 * UNVERIFIED - read before relying on this
 * -----------------------------------------
 * Not tested live: whether GM_addValueChangeListener actually fires across tabs the way this
 * assumes (it's documented to, but hasn't been exercised here with real concurrent tabs), and
 * whether running several tabs of the real game at once is itself practical (CPU/GPU contention
 * may make "simultaneous" instances slower than running them one at a time). Falls back to a
 * 2-second poll via GM_listValues regardless, so the table stays live either way.
 */

(function () {
  'use strict';

  if (location.hash !== '#chauffeur-dashboard') return;

  const KEY_PREFIX = 'chauffeur-dash:';
  const STALE_MS = 15000; // a tab that hasn't reported in this long is treated as closed/idle

  function readAll() {
    const rows = [];
    let keys = [];
    try {
      keys = GM_listValues().filter((k) => k.startsWith(KEY_PREFIX));
    } catch (e) {
      return rows;
    }
    for (const k of keys) {
      try {
        const raw = GM_getValue(k);
        if (!raw) continue;
        const rec = JSON.parse(raw);
        rows.push({ id: k.slice(KEY_PREFIX.length), ...rec });
      } catch (e) {
        /* one bad record shouldn't take down the whole table */
      }
    }
    return rows;
  }

  function fmtLap(sec) {
    return Number.isFinite(sec) ? `${sec.toFixed(2)}s` : '-';
  }
  function fmtAge(ms) {
    const s = Math.round(ms / 1000);
    return s < 60 ? `${s}s ago` : `${Math.round(s / 60)}m ago`;
  }

  function render() {
    const rows = readAll();
    const now = Date.now();
    rows.sort((a, b) => {
      const al = Number.isFinite(a.bestLapSec) ? a.bestLapSec : Infinity;
      const bl = Number.isFinite(b.bestLapSec) ? b.bestLapSec : Infinity;
      return al - bl;
    });

    const fastest = rows.find((r) => Number.isFinite(r.bestLapSec));

    const tbody = rows
      .map((r) => {
        const age = now - (r.updatedAt || 0);
        const stale = age > STALE_MS;
        const isFastest = fastest && r === fastest;
        return `<tr style="opacity:${stale ? 0.45 : 1}${isFastest ? ';font-weight:bold' : ''}">
          <td>${isFastest ? '\u{1F3C1} ' : ''}${escapeHtml(r.label || r.id)}</td>
          <td>${fmtLap(r.bestLapSec)}</td>
          <td>${r.attempts ?? 0}</td>
          <td>${escapeHtml(r.lastKind || '-')}${r.lastKind === 'lap' ? ` (${fmtLap(r.lastLapSec)})` : ''}</td>
          <td>${stale ? 'stale/closed' : 'live'} - ${fmtAge(age)}</td>
        </tr>`;
      })
      .join('');

    document.getElementById('cd-body').innerHTML =
      tbody || '<tr><td colspan="5" style="opacity:0.6;">No sessions reporting yet. Open the game in another tab with chauffeur.user.js installed and enable exploration.</td></tr>';
    document.getElementById('cd-count').textContent = String(rows.length);
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function build() {
    document.title = 'Chauffeur dashboard';
    document.body.innerHTML = `
      <div style="font:14px/1.4 system-ui, sans-serif; background:#0a0f28; color:#dfe4ff; min-height:100vh; padding:20px; box-sizing:border-box;">
        <h2 style="margin:0 0 4px;">Chauffeur multi-session dashboard</h2>
        <div style="opacity:0.7; margin-bottom:14px;">
          <span id="cd-count">0</span> session(s) reporting. Label each tab from its own debug panel
          ("Multi-session dashboard" section) to tell them apart here.
        </div>
        <table style="width:100%; border-collapse:collapse;">
          <thead>
            <tr style="text-align:left; border-bottom:1px solid #4a63a8;">
              <th style="padding:6px;">Account / tab</th>
              <th style="padding:6px;">Best lap</th>
              <th style="padding:6px;">Attempts</th>
              <th style="padding:6px;">Last result</th>
              <th style="padding:6px;">Status</th>
            </tr>
          </thead>
          <tbody id="cd-body"></tbody>
        </table>
      </div>`;
    render();
    // GM_addValueChangeListener only watches ONE key registered ahead of time, not "any key
    // matching a prefix" - no API for that here - so a plain poll is the real update mechanism.
    // 2s keeps the table feeling live without hammering GM's storage from a background tab.
    setInterval(render, 2000);
  }

  if (document.body) build();
  else window.addEventListener('DOMContentLoaded', build);
})();
