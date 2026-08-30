#!/usr/bin/env node
'use strict';

// Measures how long one full poll cycle takes, split by target, to see whether
// per-poll target attachment is starving the loop.

const puppeteer = require('puppeteer-core');
const CDP_PORT = process.env.CDP_PORT || 9222;

(async () => {
  const browser = await puppeteer.connect({
    browserURL: `http://127.0.0.1:${CDP_PORT}`,
    defaultViewport: null,
  });

  for (let round = 1; round <= 3; round++) {
    const t0 = Date.now();

    const seen = new Set();
    const entries = [];
    for (const page of await browser.pages()) { seen.add(page); entries.push({ page, target: null }); }

    const tAttach0 = Date.now();
    for (const target of browser.targets()) {
      const type = target.type();
      if (type !== 'page' && type !== 'webview' && type !== 'background_page') continue;
      try {
        const p = await target.page();
        if (p && !seen.has(p)) { seen.add(p); entries.push({ page: p, target }); }
      } catch {}
    }
    const attachMs = Date.now() - tAttach0;

    let frameCount = 0;
    const tEval0 = Date.now();
    for (const { page, target } of entries) {
      try {
        for (const frame of page.frames()) {
          frameCount++;
          await frame.evaluate(() => document.querySelectorAll('button').length).catch(() => 0);
        }
      } catch {}
    }
    const evalMs = Date.now() - tEval0;

    console.log(`round ${round}: total=${Date.now() - t0}ms attach=${attachMs}ms eval=${evalMs}ms ` +
                `targets=${entries.length} frames=${frameCount}`);
  }

  browser.disconnect();
})().catch(e => { console.error('Fatal:', e.message); process.exit(1); });
