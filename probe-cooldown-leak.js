#!/usr/bin/env node
'use strict';

// Reproduces the cooldown map's behaviour to check whether a long-lived
// session can permanently suppress clicks on a recurring button signature.

const puppeteer = require('puppeteer-core');
const CDP_PORT = process.env.CDP_PORT || 9222;

(async () => {
  const browser = await puppeteer.connect({
    browserURL: `http://127.0.0.1:${CDP_PORT}`,
    defaultViewport: null,
  });

  const pages = await browser.pages();
  const page = pages[0];

  const r = await page.evaluate(() => {
    const out = {};

    // How the cooldown map currently looks in this renderer.
    const m = window.__autoAcceptClicks;
    out.exists = !!m;
    out.size = m ? m.size : 0;
    out.entries = m ? [...m.entries()].slice(0, 10).map(([k, v]) => ({
      key: k.slice(0, 70),
      ageMs: Date.now() - v,
    })) : [];

    // Critical question: does the renderer keep `window` across navigations?
    out.navEntries = performance.getEntriesByType('navigation').length;
    out.docReady = document.readyState;

    // Approximate how many distinct approval-button signatures exist.
    const sigs = new Set();
    for (const el of document.querySelectorAll('button, [role="button"]')) {
      const text = (el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 40);
      if (!text) continue;
      sigs.add(`${el.tagName.toLowerCase()}|${(el.className || '').toString().slice(0, 80)}|${text}`);
    }
    out.distinctSignatures = sigs.size;

    return out;
  });

  console.log(JSON.stringify(r, null, 2));
  browser.disconnect();
})().catch(e => { console.error('Fatal:', e.message); process.exit(1); });
