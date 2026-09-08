#!/usr/bin/env node
'use strict';

// Checks whether a real approval row exists in the CDP-attached window, and
// where the literal approval words live (real control vs. quoted chat text).

const puppeteer = require('puppeteer-core');
const CDP_PORT = process.env.CDP_PORT || 9222;

(async () => {
  const browser = await puppeteer.connect({
    browserURL: `http://127.0.0.1:${CDP_PORT}`,
    defaultViewport: null,
  });

  const page = (await browser.pages())[0];
  const r = await page.evaluate(() => {
    const res = {};

    res.approvalRows = document.querySelectorAll('.ui-shell-tool-call__approval-row').length;
    res.approvalRowsAny = document.querySelectorAll('[class*="approval-row"]').length;
    res.skipBtns = document.querySelectorAll('.ui-shell-tool-call__skip-btn').length;

    // Where does the word "Always Run" actually live?
    const hosts = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let n;
    while ((n = walker.nextNode())) {
      const t = (n.nodeValue || '').trim();
      if (!/always run|pending approval/i.test(t)) continue;
      const el = n.parentElement;
      hosts.push({
        text: t.slice(0, 70),
        parentTag: el?.tagName?.toLowerCase(),
        parentCls: (el?.className || '').toString().slice(0, 110),
        clickableAncestor: !!el?.closest('button, [role="button"]'),
        visible: el?.offsetParent !== null,
      });
    }
    res.hosts = hosts;

    // Any button whose text is exactly an approval verb, visible or not.
    const verbs = ['run', 'skip', 'always run', 'accept', 'keep'];
    const found = [];
    for (const el of document.querySelectorAll('button, [role="button"]')) {
      const t = (el.textContent || '').trim().replace(/\s+/g, ' ').toLowerCase();
      if (verbs.includes(t)) {
        found.push({ text: t, visible: el.offsetParent !== null, cls: (el.className || '').toString().slice(0, 90) });
      }
    }
    res.verbButtons = found;

    return res;
  });

  console.log(JSON.stringify(r, null, 2));
  browser.disconnect();
})().catch(e => { console.error('Fatal:', e.message); process.exit(1); });
