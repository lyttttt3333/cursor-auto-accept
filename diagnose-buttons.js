#!/usr/bin/env node
'use strict';

// Dumps every visible clickable element Cursor is currently rendering, so we can
// see exactly which selector/text an unclicked approval button actually uses.

const puppeteer = require('puppeteer-core');

const CDP_PORT = process.env.CDP_PORT || 9222;

(async () => {
  const browser = await puppeteer.connect({
    browserURL: `http://127.0.0.1:${CDP_PORT}`,
    defaultViewport: null,
  });

  const pages = await browser.pages();
  console.log(`pages: ${pages.length}`);

  for (const [pi, page] of pages.entries()) {
    let title = '';
    try { title = await page.title(); } catch {}
    console.log(`\n=== page[${pi}] ${title} :: ${page.url().slice(0, 100)}`);

    for (const [fi, frame] of page.frames().entries()) {
      let dump;
      try {
        dump = await frame.evaluate(() => {
          const out = [];
          const els = document.querySelectorAll('button, [role="button"], a.monaco-button, .action-label');
          for (const el of els) {
            if (el.offsetParent === null) continue;
            const text = (el.textContent || '').trim().replace(/\s+/g, ' ');
            if (!text || text.length > 60) continue;
            out.push({
              tag: el.tagName.toLowerCase(),
              cls: (el.className || '').toString().slice(0, 120),
              text,
              disabled: !!el.disabled,
              aria: el.getAttribute('aria-label') || '',
            });
          }

          // Anything that looks like an approval container, regardless of button match.
          const containers = [];
          const sels = [
            '[class*="approval"]', '[class*="tool-call"]', '[class*="pending"]',
            '[class*="auto-review"]', '[class*="autoReview"]', '[class*="smart-mode"]',
          ];
          for (const s of sels) {
            for (const c of document.querySelectorAll(s)) {
              if (c.offsetParent === null) continue;
              containers.push({
                sel: s,
                cls: (c.className || '').toString().slice(0, 140),
                text: (c.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 120),
              });
            }
          }
          return { out, containers };
        });
      } catch (e) {
        continue;
      }

      if (dump.out.length === 0 && dump.containers.length === 0) continue;
      console.log(`  --- frame[${fi}] ${frame.url().slice(0, 80)}`);
      for (const b of dump.out) {
        console.log(`    <${b.tag}> "${b.text}" | class=${b.cls} | disabled=${b.disabled} | aria=${b.aria}`);
      }
      for (const c of dump.containers) {
        console.log(`    [container ${c.sel}] class=${c.cls}\n        text="${c.text}"`);
      }
    }
  }

  browser.disconnect();
})().catch(e => { console.error('Fatal:', e.message); process.exit(1); });
