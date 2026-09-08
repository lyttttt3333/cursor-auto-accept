#!/usr/bin/env node
'use strict';

// Compares the old truncating signature against the hashed one to confirm
// distinct buttons no longer collapse onto a shared cooldown key.

const puppeteer = require('puppeteer-core');
const CDP_PORT = process.env.CDP_PORT || 9222;

(async () => {
  const browser = await puppeteer.connect({
    browserURL: `http://127.0.0.1:${CDP_PORT}`,
    defaultViewport: null,
  });

  const page = (await browser.pages())[0];
  const r = await page.evaluate(() => {
    function hash(str) {
      let h = 5381;
      for (let i = 0; i < str.length; i++) h = ((h * 33) ^ str.charCodeAt(i)) >>> 0;
      return h.toString(36);
    }

    const els = [...document.querySelectorAll('button, [role="button"]')];
    const oldSigs = new Map();
    const newSigs = new Map();
    let maxClassLen = 0;

    for (const el of els) {
      const cls = (el.className || '').toString();
      maxClassLen = Math.max(maxClassLen, cls.length);
      const text = (el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 40);
      const tag = el.tagName.toLowerCase();

      const domPath = (node) => {
        const parts = [];
        for (let depth = 0; node && node.parentElement && depth < 6; depth++) {
          const parent = node.parentElement;
          parts.push(Array.prototype.indexOf.call(parent.children, node));
          node = parent;
        }
        return parts.join('.');
      };

      const oldSig = `${tag}|${cls.slice(0, 80)}|${text}`;
      const newSig = `${tag}|${hash(cls)}|${text}|${domPath(el)}`;

      oldSigs.set(oldSig, (oldSigs.get(oldSig) || 0) + 1);
      newSigs.set(newSig, (newSigs.get(newSig) || 0) + 1);
    }

    const countCollisions = (m) => [...m.values()].filter(v => v > 1).length;
    const worst = (m) => Math.max(0, ...m.values());

    return {
      maxClassLen,
      totalButtons: els.length,
      old: { distinct: oldSigs.size, collisionGroups: countCollisions(oldSigs), worstGroup: worst(oldSigs) },
      new: { distinct: newSigs.size, collisionGroups: countCollisions(newSigs), worstGroup: worst(newSigs) },
    };
  });

  console.log(JSON.stringify(r, null, 2));
  browser.disconnect();
})().catch(e => { console.error('Fatal:', e.message); process.exit(1); });
