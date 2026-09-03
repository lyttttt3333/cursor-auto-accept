#!/usr/bin/env node
'use strict';

// Distinguishes "frame exists" from "frame can still run JS". The watcher
// counted the former, so a renderer that stopped accepting evaluate() still
// looked healthy and never tripped the dead-connection reconnect.

const puppeteer = require('puppeteer-core');
const CDP_PORT = process.env.CDP_PORT || 9222;
const DURATION_MS = parseInt(process.env.DURATION_MS, 10) || 60000;
const TICK_MS = parseInt(process.env.TICK_MS, 10) || 5000;

function ts() { return new Date().toLocaleTimeString(); }

(async () => {
  const browser = await puppeteer.connect({
    browserURL: `http://127.0.0.1:${CDP_PORT}`,
    defaultViewport: null,
  });

  const start = Date.now();
  let tick = 0;
  let totalFrames = 0;
  let totalOk = 0;
  let totalFail = 0;
  const errorKinds = new Map();

  while (Date.now() - start < DURATION_MS) {
    tick++;

    const seen = new Set();
    const pages = [];
    try {
      for (const p of await browser.pages()) { seen.add(p); pages.push(p); }
    } catch {}
    for (const t of browser.targets()) {
      const ty = t.type();
      if (ty !== 'page' && ty !== 'webview' && ty !== 'background_page') continue;
      try {
        const p = await t.page();
        if (p && !seen.has(p)) { seen.add(p); pages.push(p); }
      } catch {}
    }

    let frames = 0;
    let ok = 0;
    let fail = 0;

    for (const page of pages) {
      let frameList = [];
      try { frameList = page.frames(); } catch { continue; }
      for (const frame of frameList) {
        frames++;
        try {
          await frame.evaluate(() => document.querySelectorAll('button').length);
          ok++;
        } catch (e) {
          fail++;
          const kind = e.message.split('\n')[0].slice(0, 50);
          errorKinds.set(kind, (errorKinds.get(kind) || 0) + 1);
        }
      }
    }

    totalFrames += frames;
    totalOk += ok;
    totalFail += fail;

    console.log(
      `[${ts()}] t=${String(tick).padStart(3)} ` +
      `pages=${pages.length} frames=${frames} evalOK=${ok} evalFAIL=${fail} ` +
      `conn=${browser.isConnected()}`
    );

    await new Promise(r => setTimeout(r, TICK_MS));
  }

  console.log('\n--- summary ---');
  console.log(`frames counted : ${totalFrames}`);
  console.log(`evaluate ok    : ${totalOk}`);
  console.log(`evaluate fail  : ${totalFail}`);
  if (errorKinds.size) {
    console.log('error kinds:');
    for (const [k, v] of errorKinds) console.log(`  ${v}x ${k}`);
  }
  console.log(`\nNOTE: the watcher increments scannedFrames before evaluate(),`);
  console.log(`so ${totalFrames} frames would report healthy even with ${totalFail} failures.`);

  browser.disconnect();
})().catch(e => { console.error('Fatal:', e.message); process.exit(1); });
