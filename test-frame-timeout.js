#!/usr/bin/env node
'use strict';

// Verifies the two behaviours that let a wedged renderer go unnoticed:
// (1) a hanging frame must not stall the poll for puppeteer's 30s default,
// (2) frames that never execute must not count towards scannedFrames,
//     otherwise the dead-connection reconnect never triggers.

const EVAL_TIMEOUT_MS = 2000;
const DEAD_POLLS_BEFORE_RECONNECT = 20;

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timeout:${label}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function scanFrame(frame) {
  try {
    if (frame.detached) return { ok: false };
    await withTimeout(frame.evaluate(), EVAL_TIMEOUT_MS, 'evaluate');
    return { ok: true };
  } catch {
    return { ok: false };
  }
}

const healthy = { detached: false, evaluate: () => Promise.resolve(42) };
const wedged = { detached: false, evaluate: () => new Promise(() => {}) };
const detached = { detached: true, evaluate: () => Promise.resolve(0) };

(async () => {
  let pass = true;

  // 1. A wedged frame resolves at the deadline, not 30s later.
  const t0 = Date.now();
  const r = await scanFrame(wedged);
  const elapsed = Date.now() - t0;
  const timely = elapsed < EVAL_TIMEOUT_MS + 500 && r.ok === false;
  console.log(`wedged frame: ${elapsed}ms ok=${r.ok} -> ${timely ? 'PASS' : 'FAIL'}`);
  if (!timely) pass = false;

  // 2. Mixed set: only healthy frames count.
  const frames = [healthy, wedged, detached, healthy];
  const c0 = Date.now();
  let scanned = 0;
  for (const f of frames) {
    const res = await scanFrame(f);
    if (res.ok) scanned++;
  }
  const cycleMs = Date.now() - c0;
  const counted = scanned === 2;
  console.log(`mixed frames: scanned=${scanned}/4 in ${cycleMs}ms -> ${counted ? 'PASS' : 'FAIL'}`);
  if (!counted) pass = false;

  // 3. All frames wedged => scannedFrames stays 0 => reconnect fires.
  let deadPolls = 0;
  let reconnected = false;
  for (let poll = 0; poll < 25; poll++) {
    let ok = 0;
    for (const f of [wedged, wedged]) {
      const res = await scanFrame(f);
      if (res.ok) ok++;
    }
    if (ok === 0) {
      deadPolls++;
      if (deadPolls >= DEAD_POLLS_BEFORE_RECONNECT) { reconnected = true; break; }
    } else {
      deadPolls = 0;
    }
  }
  console.log(`all-wedged: reconnect triggered=${reconnected} -> ${reconnected ? 'PASS' : 'FAIL'}`);
  if (!reconnected) pass = false;

  // 4. The old accounting (count before evaluate) would never reconnect.
  let oldScanned = 0;
  for (const f of [wedged, wedged]) { oldScanned++; await scanFrame(f); }
  const oldWouldHang = oldScanned > 0;
  console.log(`old accounting would report healthy: ${oldWouldHang} (that was the bug)`);

  console.log(`\n${pass ? 'PASS' : 'FAIL'}`);
  process.exit(pass ? 0 : 1);
})();
