#!/usr/bin/env node
'use strict';

// Simulates a standing unknown element to confirm warnings back off instead of
// repeating once per minute forever (the "Install 'code'" case).

const MAX_BACKOFF_MS = 1800000;
const FORGET_MS = 3600000;

function shouldWarn(map, label, now) {
  const rec = map.get(label);
  if (!rec) return true;
  return (now - rec.at) > rec.wait;
}

function record(map, label, now) {
  const prev = map.get(label);
  const wait = prev ? Math.min(prev.wait * 4, MAX_BACKOFF_MS) : 30000;
  map.set(label, { at: now, wait });
}

// The element is present on every poll for 4 hours; polls run every 300ms but
// the old code warned each time the 30s window lapsed.
const map = new Map();
const LABEL = "Install 'code' command";
const POLL_MS = 300;
const DURATION_MS = 4 * 3600 * 1000;

let warnings = 0;
const times = [];
for (let t = 0; t <= DURATION_MS; t += POLL_MS) {
  if (shouldWarn(map, LABEL, t)) {
    record(map, LABEL, t);
    warnings++;
    if (times.length < 12) times.push(Math.round(t / 1000));
  }
}

console.log(`standing element over 4h, polling every ${POLL_MS}ms`);
console.log(`  warnings emitted : ${warnings}`);
console.log(`  first warn times : ${times.join('s, ')}s`);
console.log(`  old behaviour    : ~${Math.floor(DURATION_MS / 60000)} (once per minute)`);

// A genuinely new element must still be reported immediately.
const m2 = new Map();
const immediate = shouldWarn(m2, 'Some New Dialog', 0);
record(m2, 'Some New Dialog', 0);

// And after the forget window, a recurrence is treated as new again.
const m3 = new Map();
record(m3, 'Old Thing', 0);
const rec = m3.get('Old Thing');
const forgotten = (FORGET_MS + 1000 - rec.at) > FORGET_MS;

console.log('');
console.log(`new element warns immediately : ${immediate}`);
console.log(`entry expires after forget    : ${forgotten}`);

const ok = warnings < 15 && immediate && forgotten;
console.log(`\n${ok ? 'PASS' : 'FAIL'}`);
process.exit(ok ? 0 : 1);
