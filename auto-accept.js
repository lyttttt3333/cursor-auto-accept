#!/usr/bin/env node
'use strict';

const puppeteer = require('puppeteer-core');

const CDP_PORT = process.env.CDP_PORT || 9222;
const POLL_MS  = parseInt(process.env.POLL_MS, 10) || 300;
const RECONNECT_MS = 3000;

function ts() {
  return new Date().toLocaleTimeString();
}

function log(msg)  { console.log(`[${ts()}] ${msg}`); }
function warn(msg) { console.warn(`[${ts()}] ⚠  ${msg}`); }

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// Strip keyboard-shortcut hints like ⏎ Esc ⌘Y ⌘N from button text
function cleanButtonText(raw) {
  return raw
    .replace(/[\u23CE\u21B5\u238B\u2318\u2325\u21E7\u2303]/g, '') // ⏎ ↵ ⎋ ⌘ ⌥ ⇧ ⌃
    .replace(/Esc$/i, '')
    .replace(/[⌘⌥⇧⌃][A-Z]$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

async function findAndClickInFrame(frame) {
  try {
    const clicked = await frame.evaluate(() => {
      const results = [];
      const ALREADY = new Set();

      function clean(raw) {
        return raw
          .replace(/[\u23CE\u21B5\u238B\u2318\u2325\u21E7\u2303]/g, '')
          .replace(/Esc$/i, '')
          .replace(/[⌘⌥⇧⌃][A-Z]$/g, '')
          .replace(/\s+/g, ' ')
          .trim()
          .toLowerCase();
      }

      const WL = new Set([
        'run', 'keep file', 'keep all', 'accept', 'allow', 'approve',
        'run command', 'save all & run', 'accept all', 'continue',
        'proceed', 'yes', 'confirm', 'ok',
      ]);
      const BL = new Set([
        'skip', 'undo file', 'undo all', 'undo', 'reject', 'cancel',
        'deny', 'no', 'review', 'new agent', 'browse marketplace', 'stop',
      ]);

      function tag(el) { return (el || '').tagName?.toLowerCase(); }

      function tryClick(el, label) {
        const key = `${tag(el)}:${el.className}`;
        if (ALREADY.has(key)) return;
        ALREADY.add(key);
        el.click();
        results.push(label);
      }

      // === Strategy 1: Shell tool-call approval (Run button) ===
      // <button class="ui-button"> inside .ui-shell-tool-call__approval-row
      const approvalRows = document.querySelectorAll(
        '.ui-shell-tool-call__approval-row, .ui-shell-tool-call__approval-row-right'
      );
      for (const row of approvalRows) {
        const btns = row.querySelectorAll('button.ui-button');
        for (const btn of btns) {
          if (btn.offsetParent === null) continue;
          if (btn.classList.contains('ui-shell-tool-call__skip-btn')) continue;
          const text = clean(btn.textContent || '');
          if (BL.has(text)) continue;
          tryClick(btn, `Run (shell: ${text})`);
        }
      }

      // === Strategy 2: Any <button class="ui-button"> with whitelisted text ===
      const uiButtons = document.querySelectorAll('button.ui-button');
      for (const btn of uiButtons) {
        if (btn.offsetParent === null) continue;
        if (btn.classList.contains('ui-shell-tool-call__skip-btn')) continue;
        const text = clean(btn.textContent || '');
        if (BL.has(text)) continue;
        if (WL.has(text)) {
          tryClick(btn, text);
        }
      }

      // === Strategy 3: Inline-edit accept (⌘Y / partialHoverButton) ===
      const partials = document.querySelectorAll(
        'button.hoverButton.partialHoverButton'
      );
      for (const btn of partials) {
        if (btn.classList.contains('secondary-button')) continue;
        if (btn.offsetParent === null) continue;
        tryClick(btn, 'Accept Edit (⌘Y)');
      }

      // === Strategy 4: <span class="truncate"> text buttons (Keep File, etc.) ===
      const spans = document.querySelectorAll('span.truncate');
      for (const span of spans) {
        const text = clean(span.textContent || '');
        if (!text) continue;
        if (BL.has(text)) continue;
        if (!WL.has(text)) continue;
        const clickable = span.closest(
          'button, a, [role="button"], .action-label, div[class*="cursor-pointer"]'
        ) || span.parentElement;
        if (!clickable || clickable.offsetParent === null) continue;
        tryClick(clickable, text);
      }

      // === Strategy 5: Monaco dialog buttons (OK, Accept, Allow) ===
      const monacoBtns = document.querySelectorAll(
        'a.monaco-button.monaco-text-button, button.monaco-button'
      );
      for (const btn of monacoBtns) {
        if (btn.offsetParent === null) continue;
        const text = clean(btn.textContent || '');
        if (BL.has(text)) continue;
        if (WL.has(text)) {
          tryClick(btn, text);
        }
      }

      // === Strategy 6: Generic fallback — any visible button with WL text ===
      const allBtns = document.querySelectorAll('button, [role="button"]');
      for (const btn of allBtns) {
        if (btn.offsetParent === null || btn.disabled) continue;
        if (btn.classList.contains('partialHoverButton')) continue;
        if (btn.classList.contains('ui-shell-tool-call__skip-btn')) continue;
        const text = clean(btn.textContent || '');
        if (!text || text.length > 30) continue;
        if (BL.has(text)) continue;
        if (WL.has(text)) {
          tryClick(btn, text);
        }
      }

      return results;
    });
    return clicked || [];
  } catch {
    return [];
  }
}

async function pollAllPages(browser) {
  let total = 0;
  const pages = await browser.pages();

  for (const page of pages) {
    try {
      for (const frame of page.frames()) {
        const clicked = await findAndClickInFrame(frame);
        for (const label of clicked) {
          log(`✅  Auto-clicked: "${label}"`);
          total++;
        }
      }
    } catch {
      // page may have been closed mid-scan
    }
  }
  return total;
}

async function run() {
  log('Cursor Auto-Accept starting...');
  log(`CDP port: ${CDP_PORT}  |  Poll interval: ${POLL_MS}ms`);
  log('Press Ctrl+C to stop.\n');

  let browser = null;
  let running = true;
  let lifetime = 0;

  process.on('SIGINT', () => {
    log(`\nStopping. Total auto-clicks this session: ${lifetime}`);
    running = false;
    if (browser) {
      try { browser.disconnect(); } catch {}
    }
    process.exit(0);
  });

  while (running) {
    if (!browser || !browser.isConnected()) {
      try {
        browser = await puppeteer.connect({
          browserURL: `http://127.0.0.1:${CDP_PORT}`,
        });
        log('🔗  Connected to Cursor via CDP');
        log('Monitoring for Run / Accept / Keep buttons...\n');

        browser.on('disconnected', () => {
          warn('Lost connection to Cursor. Will retry...');
          browser = null;
        });
      } catch {
        warn(
          `Cannot reach Cursor on port ${CDP_PORT}. ` +
          `Make sure Cursor is running with --remote-debugging-port=${CDP_PORT}`
        );
        await sleep(RECONNECT_MS);
        continue;
      }
    }

    try {
      lifetime += await pollAllPages(browser);
    } catch {
      // will reconnect on next loop
    }

    await sleep(POLL_MS);
  }
}

run().catch(err => {
  console.error('Fatal:', err);
  process.exit(1);
});
