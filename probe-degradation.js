#!/usr/bin/env node
'use strict';

// Watches a long-lived CDP connection for the failure modes that would make
// auto-accept silently stop working: stale page handles, leaked CDP sessions,
// growing frame counts, and evaluate() latency.

const puppeteer = require('puppeteer-core');
const CDP_PORT = process.env.CDP_PORT || 9222;
const DURATION_MS = parseInt(process.env.DURATION_MS, 10) || 120000;
const TICK_MS = parseInt(process.env.TICK_MS, 10) || 5000;

function ts() { return new Date().toLocaleTimeString(); }

(async () => {
  const browser = await puppeteer.connect({
    browserURL: `http://127.0.0.1:${CDP_PORT}`,
    defaultViewport: null,
  });

  const start = Date.now();
  let tick = 0;
  let firstWorkbench = null;
  let evalFailures = 0;

  while (Date.now() - start < DURATION_MS) {
    tick++;
    const t0 = Date.now();

    let targets = [];
    try { targets = browser.targets(); } catch {}

    const byType = {};
    for (const t of targets) byType[t.type()] = (byType[t.type()] || 0) + 1;

    // Attach the way collectPages() does.
    const entries = [];
    const seen = new Set();
    try {
      for (const p of await browser.pages()) { seen.add(p); entries.push({ page: p, target: null }); }
    } catch {}
    for (const t of targets) {
      const ty = t.type();
      if (ty !== 'page' && ty !== 'webview' && ty !== 'background_page') continue;
      try {
        const p = await t.page();
        if (p && !seen.has(p)) { seen.add(p); entries.push({ page: p, target: t }); }
      } catch {}
    }
    const attachMs = Date.now() - t0;

    // Identify the workbench page and check handle identity over time.
    let workbench = null;
    for (const e of entries) {
      const u = e.target ? e.target.url() : (e.page.url() || '');
      if (u.includes('workbench.html')) { workbench = e.page; break; }
    }
    if (!workbench && entries.length) workbench = entries[0].page;
    if (!firstWorkbench && workbench) firstWorkbench = workbench;
    const sameHandle = firstWorkbench && workbench === firstWorkbench;

    // Does evaluate() still work on the workbench page?
    let frames = -1;
    let btnCount = -1;
    let evalMs = -1;
    let evalErr = '';
    if (workbench) {
      const e0 = Date.now();
      try {
        frames = workbench.frames().length;
        btnCount = await workbench.evaluate(() => document.querySelectorAll('button, [role="button"]').length);
      } catch (err) {
        evalErr = err.message.slice(0, 60);
        evalFailures++;
      }
      evalMs = Date.now() - e0;
    }

    // Leaked click-cooldown entries would grow without bound.
    let cooldownSize = -1;
    if (workbench && !evalErr) {
      try {
        cooldownSize = await workbench.evaluate(() => window.__autoAcceptClicks ? window.__autoAcceptClicks.size : -1);
      } catch {}
    }

    const mem = process.memoryUsage();
    console.log(
      `[${ts()}] t=${String(tick).padStart(3)} ` +
      `conn=${browser.isConnected()} ` +
      `targets=${targets.length}(${JSON.stringify(byType)}) ` +
      `attached=${entries.length} ` +
      `sameHandle=${sameHandle} ` +
      `frames=${frames} btns=${btnCount} cooldown=${cooldownSize} ` +
      `attachMs=${attachMs} evalMs=${evalMs} evalFails=${evalFailures} ` +
      `rss=${Math.round(mem.rss / 1048576)}MB` +
      (evalErr ? ` ERR=${evalErr}` : '')
    );

    await new Promise(r => setTimeout(r, TICK_MS));
  }

  console.log('\n--- summary ---');
  console.log(`evaluate() failures: ${evalFailures}`);
  console.log(`still connected: ${browser.isConnected()}`);
  browser.disconnect();
})().catch(e => { console.error('Fatal:', e.message); process.exit(1); });
