#!/usr/bin/env node
'use strict';

// Compares what browser.pages() sees against the full target list, to measure
// how much UI the current polling loop is structurally blind to.

const puppeteer = require('puppeteer-core');
const CDP_PORT = process.env.CDP_PORT || 9222;

(async () => {
  const browser = await puppeteer.connect({
    browserURL: `http://127.0.0.1:${CDP_PORT}`,
    defaultViewport: null,
  });

  const pages = await browser.pages();
  const targets = browser.targets();

  console.log(`browser.pages()   -> ${pages.length}`);
  console.log(`browser.targets() -> ${targets.length}`);
  console.log('');

  for (const t of targets) {
    let reachable = 'NO';
    try {
      const p = await t.page();
      if (p) reachable = pages.includes(p) ? 'yes (in pages())' : 'yes (MISSED by pages())';
    } catch { reachable = 'attach failed'; }
    console.log(`  type=${t.type().padEnd(8)} reachable=${reachable.padEnd(24)} url=${t.url().slice(0, 60)}`);
  }

  browser.disconnect();
})().catch(e => { console.error('Fatal:', e.message); process.exit(1); });
