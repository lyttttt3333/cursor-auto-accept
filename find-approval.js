#!/usr/bin/env node
'use strict';

// Searches every CDP target (pages AND webviews/workers) for approval UI text,
// to determine whether the visible Pending-approval dialog is reachable at all.

const puppeteer = require('puppeteer-core');

const CDP_PORT = process.env.CDP_PORT || 9222;
const NEEDLES = ['pending approval', 'auto-review', 'always run', 'skip', 'run command'];

(async () => {
  const browser = await puppeteer.connect({
    browserURL: `http://127.0.0.1:${CDP_PORT}`,
    defaultViewport: null,
  });

  const targets = browser.targets();
  console.log(`total targets: ${targets.length}\n`);

  for (const t of targets) {
    console.log(`[target] type=${t.type()} url=${t.url().slice(0, 90)}`);
    let ctx = null;
    try {
      ctx = await t.page();
      if (!ctx) { console.log('   -> no page handle (worker/other)\n'); continue; }
    } catch (e) {
      console.log(`   -> cannot attach: ${e.message}\n`);
      continue;
    }

    for (const frame of ctx.frames()) {
      let hit;
      try {
        hit = await frame.evaluate((needles) => {
          const body = (document.body?.innerText || '').toLowerCase();
          const found = needles.filter(n => body.includes(n));
          if (found.length === 0) return null;

          const btns = [];
          for (const el of document.querySelectorAll('button, [role="button"], a.monaco-button, div[class*="button"]')) {
            if (el.offsetParent === null) continue;
            const text = (el.textContent || '').trim().replace(/\s+/g, ' ');
            if (!text || text.length > 40) continue;
            btns.push(`<${el.tagName.toLowerCase()}> "${text}" class=${(el.className||'').toString().slice(0,90)}`);
          }
          return { found, btns };
        }, NEEDLES);
      } catch { continue; }

      if (hit) {
        console.log(`   *** MATCH in frame ${frame.url().slice(0, 70)}`);
        console.log(`   needles: ${hit.found.join(', ')}`);
        for (const b of hit.btns) console.log(`      ${b}`);
      }
    }
    console.log('');
  }

  browser.disconnect();
})().catch(e => { console.error('Fatal:', e.message); process.exit(1); });
