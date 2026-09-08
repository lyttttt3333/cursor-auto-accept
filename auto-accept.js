#!/usr/bin/env node
'use strict';

const puppeteer = require('puppeteer-core');
const tgRemote = require('./telegram-remote');
const slackRemote = require('./slack-remote');

const CDP_PORT = process.env.CDP_PORT || 9222;
const POLL_MS  = parseInt(process.env.POLL_MS, 10) || 300;
const RECONNECT_MS = 3000;
// Cursor opens/closes canvas + preview webviews constantly; logging each one
// buries the actual click events. Set VERBOSE_TARGETS=1 to debug attachment.
const VERBOSE_TARGETS = process.env.VERBOSE_TARGETS === '1';
// Periodic proof-of-life so a silent failure is visible in the log.
const HEARTBEAT_MS = process.env.HEARTBEAT_MS === '0'
  ? 0
  : (parseInt(process.env.HEARTBEAT_MS, 10) || 300000);
const DEAD_POLLS_BEFORE_RECONNECT =
  parseInt(process.env.DEAD_POLLS_BEFORE_RECONNECT, 10) || 20;
// Repeat warnings for the same unknown element back off up to this interval.
const NOTIFY_MAX_BACKOFF_MS =
  parseInt(process.env.NOTIFY_MAX_BACKOFF_MS, 10) || 1800000;
// Forget a label once it has not reappeared for this long.
const NOTIFY_FORGET_MS =
  parseInt(process.env.NOTIFY_FORGET_MS, 10) || 3600000;
// Per-frame evaluate deadline. Puppeteer's 30s default lets one wedged webview
// stall every poll; approval buttons need a far tighter loop than that.
const EVAL_TIMEOUT_MS =
  parseInt(process.env.EVAL_TIMEOUT_MS, 10) || 2000;

// --- Notification config (set via env vars) ---
// Telegram: TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID
// WeChat (via WeCom webhook): WECOM_WEBHOOK_URL
// WeChat (via PushPlus): PUSHPLUS_TOKEN
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const TELEGRAM_CHAT_ID   = process.env.TELEGRAM_CHAT_ID || '';
const WECOM_WEBHOOK_URL  = process.env.WECOM_WEBHOOK_URL || '';
const PUSHPLUS_TOKEN      = process.env.PUSHPLUS_TOKEN || '';
const NOTIFY_COOLDOWN_MS  = parseInt(process.env.NOTIFY_COOLDOWN_MS, 10) || 30000;

let lastNotifyTime = 0;

function ts() {
  return new Date().toLocaleTimeString();
}

function log(msg)  { console.log(`[${ts()}] ${msg}`); }
function warn(msg) { console.warn(`[${ts()}] ⚠  ${msg}`); }

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function notifyEnabled() {
  return !!(TELEGRAM_BOT_TOKEN && TELEGRAM_CHAT_ID) ||
         !!WECOM_WEBHOOK_URL ||
         !!PUSHPLUS_TOKEN;
}

async function sendNotification(title, body) {
  const now = Date.now();
  if (now - lastNotifyTime < NOTIFY_COOLDOWN_MS) return;
  lastNotifyTime = now;

  const message = `🔔 ${title}\n${body}\n\n⏰ ${new Date().toLocaleString()}`;
  log(`📨  Sending notification: ${title}`);

  // Telegram
  if (TELEGRAM_BOT_TOKEN && TELEGRAM_CHAT_ID) {
    try {
      const url = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`;
      await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: TELEGRAM_CHAT_ID,
          text: message,
          parse_mode: 'HTML',
        }),
      });
    } catch (e) {
      warn(`Telegram notify failed: ${e.message}`);
    }
  }

  // WeCom (企业微信) webhook
  if (WECOM_WEBHOOK_URL) {
    try {
      await fetch(WECOM_WEBHOOK_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          msgtype: 'text',
          text: { content: message },
        }),
      });
    } catch (e) {
      warn(`WeCom notify failed: ${e.message}`);
    }
  }

  // PushPlus (微信推送)
  if (PUSHPLUS_TOKEN) {
    try {
      await fetch('https://www.pushplus.plus/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token: PUSHPLUS_TOKEN,
          title,
          content: body,
        }),
      });
    } catch (e) {
      warn(`PushPlus notify failed: ${e.message}`);
    }
  }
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

// Frames that stop responding (short-lived webviews, crashed renderers) would
// otherwise block the whole poll for puppeteer's 30s default, one frame at a
// time. Race every evaluate against a short deadline instead.
function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timeout:${label}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function findAndClickInFrame(frame) {
  try {
    if (frame.isDetached && frame.isDetached()) {
      return { clicked: [], unknown: [], ok: false };
    }
    const clicked = await withTimeout(frame.evaluate(() => {
      const results = [];
      const unknown = [];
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
        'proceed', 'yes', 'confirm',
      ]);
      const BL = new Set([
        'skip', 'undo file', 'undo all', 'undo', 'reject', 'cancel',
        'deny', 'no', 'review', 'new agent', 'browse marketplace', 'stop',
      ]);
      // Not approval controls: IDE housekeeping prompts that linger in the
      // notification area and would otherwise be reported as unknown forever.
      const NOISE = new Set([
        'cursor_test', 'outline', 'timeline', 'cursor tab',
        'never show again', "install 'code'", "install 'cursor'",
        "install 'code' command", "install 'cursor' command",
        'install', 'dismiss', 'later', 'not now', 'remind me later',
        'source control', 'explorer', 'extensions', 'search',
        'show all commands', 'open settings', 'manage', 'more actions...',
      ]);
      const NOISE_PREFIXES = [
        "install '", 'install "', 'never show', 'don\'t show',
        'do not show', 'remind me',
      ];

      function tag(el) { return (el || '').tagName?.toLowerCase(); }

      // ALREADY only dedupes within one evaluate() call, so a button that
      // survives its click gets re-clicked every poll. Keep the cooldown on
      // window (not on the element) so it also survives React re-rendering
      // the node with identical attributes.
      const COOLDOWN_MS = 5000;
      if (!window.__autoAcceptClicks) window.__autoAcceptClicks = new Map();
      const CLICKS = window.__autoAcceptClicks;
      const now = Date.now();
      for (const [k, t] of CLICKS) {
        if (now - t > 60000) CLICKS.delete(k);
      }

      // Cursor class strings run past 1100 chars and share long prefixes, so
      // truncating collapsed dozens of distinct buttons onto one signature.
      // Hash the full class instead to keep the key short but discriminating.
      function hash(str) {
        let h = 5381;
        for (let i = 0; i < str.length; i++) h = ((h * 33) ^ str.charCodeAt(i)) >>> 0;
        return h.toString(36);
      }

      // Many Cursor buttons share an identical class and empty text (icon
      // buttons), so class+text alone still collapses ~47 of them together.
      // Add a DOM path so siblings stay distinct.
      function domPath(el) {
        const parts = [];
        let node = el;
        for (let depth = 0; node && node.parentElement && depth < 6; depth++) {
          const parent = node.parentElement;
          parts.push(Array.prototype.indexOf.call(parent.children, node));
          node = parent;
        }
        return parts.join('.');
      }

      function signature(el) {
        const text = (el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 40);
        const cls = (el.className || '').toString();
        return `${tag(el)}|${hash(cls)}|${text}|${domPath(el)}`;
      }

      function tryClick(el, label) {
        const key = `${tag(el)}:${el.className}`;
        if (ALREADY.has(key)) return;
        ALREADY.add(key);

        const sig = signature(el);
        const last = CLICKS.get(sig);
        if (last && now - last < COOLDOWN_MS) return;

        CLICKS.set(sig, now);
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

      // === Strategy 7: Detect popups/dialogs needing manual action ===
      // Scan overlays, dialogs, quick-input, notifications for unknown buttons
      const popupSelectors = [
        '.ui-shell-tool-call__approval-row',
        '[class*="approval"]',
        '[class*="dialog"]',
        '[class*="modal"]',
        '[class*="overlay"]',
        '.quick-input-widget.show-file-icons',
        '[class*="notification-toast"]',
        '.monaco-dialog-box',
      ];
      for (const sel of popupSelectors) {
        const containers = document.querySelectorAll(sel);
        for (const container of containers) {
          if (container.offsetParent === null && !container.classList.contains('show-file-icons')) continue;
          const btns = container.querySelectorAll('button, [role="button"], a.monaco-button');
          for (const btn of btns) {
            if (btn.offsetParent === null) continue;
            const text = clean(btn.textContent || '');
            if (!text || text.length > 40) continue;
            if (WL.has(text) || BL.has(text) || NOISE.has(text)) continue;
            // Wording varies ("Install 'code'" vs "Install 'code' command"),
            // so also drop anything starting with a known-noise phrase.
            if (NOISE_PREFIXES.some(p => text.startsWith(p))) continue;
            unknown.push(btn.textContent.trim());
          }
        }
      }

      // Also detect the mode-switch banner (Cursor-specific)
      const switchBanners = document.querySelectorAll(
        '[class*="switch-mode"], [class*="mode-switch"], [class*="SwitchMode"]'
      );
      for (const el of switchBanners) {
        if (el.offsetParent === null) continue;
        const text = (el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 60);
        if (text) unknown.push('Mode Switch: ' + text);
      }

      return { clicked: results, unknown };
    }), EVAL_TIMEOUT_MS, 'evaluate');
    return { ...(clicked || { clicked: [], unknown: [] }), ok: true };
  } catch {
    // Distinguish "scanned successfully" from "could not reach this frame";
    // the caller uses ok to decide whether the connection is still usable.
    return { clicked: [], unknown: [], ok: false };
  }
}

const _recentlyNotified = new Map(); // label -> timestamp

// browser.pages() only returns top-level page targets. Cursor renders extra UI
// (secondary windows, embedded webviews) in targets that pages() omits, so
// enumerate targets directly and attach to every one that exposes a page.
async function collectPages(browser) {
  const seen = new Set();
  const out = [];

  const push = (page, target) => {
    if (!page || seen.has(page)) return;
    seen.add(page);
    out.push({ page, target });
  };

  try {
    for (const page of await browser.pages()) push(page, null);
  } catch {
    // fall through to target enumeration
  }

  let targets = [];
  try { targets = browser.targets(); } catch { targets = []; }

  for (const target of targets) {
    const type = target.type();
    if (type !== 'page' && type !== 'webview' && type !== 'background_page') continue;
    try {
      // Attaching to a wedged target can hang just like evaluate() does.
      push(await withTimeout(target.page(), EVAL_TIMEOUT_MS, 'attach'), target);
    } catch {
      // target may be detached, unattachable, or unresponsive
    }
  }

  return out;
}

// Short, stable label so logs say which window a click came from.
function windowLabel(target, index) {
  if (!target) return `win${index}`;
  const url = target.url() || '';
  const type = target.type();
  if (url.includes('workbench.html')) return `win${index}:workbench`;
  if (!url || url === 'about:blank') return `win${index}:${type}`;
  try {
    return `win${index}:${type}:${new URL(url).host || url.slice(0, 24)}`;
  } catch {
    return `win${index}:${type}`;
  }
}

async function pollAllPages(browser) {
  let totalClicked = 0;
  let scannedFrames = 0;
  const allUnknown = [];
  const entries = await collectPages(browser);

  for (const [i, { page, target }] of entries.entries()) {
    const where = windowLabel(target, i);
    try {
      if (page.isClosed && page.isClosed()) continue;
      for (const frame of page.frames()) {
        const { clicked, unknown, ok } = await findAndClickInFrame(frame);
        // Count only frames we could actually execute in. Counting every
        // frame we merely enumerated meant a fully unresponsive renderer
        // still looked healthy, so the dead-connection reconnect never fired.
        if (ok) scannedFrames++;
        for (const label of clicked) {
          log(`✅  Auto-clicked: "${label}"  [${where}]`);
          totalClicked++;
        }
        if (unknown?.length) {
          allUnknown.push(...unknown);
        }
      }
    } catch {
      // page may have been closed mid-scan
    }
  }

  if (allUnknown.length > 0) {
    const uniqueLabels = [...new Set(allUnknown)];
    const now = Date.now();

    // A dismissible-but-ignored notification (e.g. "Install 'code' command")
    // stays in the DOM indefinitely. With a flat 30s window it re-warned every
    // poll cycle forever. Back off geometrically per label instead, so a
    // genuinely new element is still reported promptly while a standing one
    // fades out.
    const newLabels = uniqueLabels.filter(l => {
      const rec = _recentlyNotified.get(l);
      if (!rec) return true;
      return (now - rec.at) > rec.wait;
    });

    if (newLabels.length > 0) {
      for (const l of newLabels) {
        const prev = _recentlyNotified.get(l);
        const wait = prev
          ? Math.min(prev.wait * 4, NOTIFY_MAX_BACKOFF_MS)
          : 30000;
        _recentlyNotified.set(l, { at: now, wait });
      }
      // Labels embed volatile text (file names, diff counts), so drop entries
      // that have not recurred for a while to keep the map bounded.
      for (const [label, rec] of _recentlyNotified) {
        if (now - rec.at > NOTIFY_FORGET_MS) _recentlyNotified.delete(label);
      }
      warn(`Unknown element(s) detected: ${newLabels.join(', ')}`);

      if (slackRemote.enabled()) {
        await slackRemote.notifyBlocked(
          `🔔 *Unknown element detected*\n${newLabels.join(', ')}\nSend \`ss\` to screenshot, \`click <text>\` to click.`,
          newLabels
        );
      } else if (tgRemote.enabled()) {
        await tgRemote.notifyBlocked(
          `Unknown element(s): <b>${newLabels.join(', ')}</b>\nReply with text or tap a button below.`,
          newLabels
        );
      } else if (notifyEnabled()) {
        await sendNotification(
          'Cursor: Unknown element detected',
          `Element(s): ${newLabels.join(', ')}\nManual action may be needed.`
        );
      }
    }
  }

  return { totalClicked, scannedFrames };
}

async function run() {
  log('Cursor Auto-Accept starting...');
  log(`CDP port: ${CDP_PORT}  |  Poll interval: ${POLL_MS}ms`);
  if (tgRemote.enabled()) {
    log('🤖  Telegram remote control enabled (two-way: screenshot + reply)');
  }
  if (slackRemote.enabled()) {
    log('💬  Slack remote control enabled (two-way: screenshot + reply)');
  }
  if (notifyEnabled()) {
    const channels = [];
    if (TELEGRAM_BOT_TOKEN && TELEGRAM_CHAT_ID) channels.push('Telegram');
    if (WECOM_WEBHOOK_URL) channels.push('WeCom');
    if (PUSHPLUS_TOKEN) channels.push('PushPlus');
    log(`📨  Notifications enabled: ${channels.join(', ')} (cooldown: ${NOTIFY_COOLDOWN_MS / 1000}s)`);
  } else {
    log('📨  Notifications disabled (set TELEGRAM_*, WECOM_*, or PUSHPLUS_* env vars to enable)');
  }
  const STUCK_TIMEOUT_MS = parseInt(process.env.STUCK_TIMEOUT_MS, 10) || 15000;
  if (slackRemote.enabled() || tgRemote.enabled()) {
    log(`⏳  Stuck detection: notify after ${STUCK_TIMEOUT_MS / 1000}s idle with visible buttons`);
  }
  log('Press Ctrl+C to stop.\n');

  let browser = null;
  let running = true;
  let lifetime = 0;
  let lastClickTime = Date.now();
  let stuckNotified = false;
  let deadPolls = 0;
  let lastHeartbeat = Date.now();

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
      // Only the connect() call may report "cannot reach". Post-connect setup
      // used to sit in this try too, so any failure there printed a bogus
      // "Cannot reach Cursor" right after "Connected".
      try {
        browser = await puppeteer.connect({
          browserURL: `http://127.0.0.1:${CDP_PORT}`,
          defaultViewport: null,
        });
      } catch {
        warn(
          `Cannot reach Cursor on port ${CDP_PORT}. ` +
          `Make sure Cursor is running with --remote-debugging-port=${CDP_PORT}`
        );
        browser = null;
        await sleep(RECONNECT_MS);
        continue;
      }

      try {
        const initial = await collectPages(browser);
        log('🔗  Connected to Cursor via CDP');
        log(`🪟  Watching ${initial.length} window(s)/webview(s)`);
        log('Monitoring for Run / Accept / Keep buttons...\n');

        // Windows opened after connect are picked up automatically by
        // collectPages(); these handlers only log, and Cursor churns through
        // short-lived canvas/preview webviews, so keep them quiet by default.
        if (VERBOSE_TARGETS) {
          browser.on('targetcreated', async (target) => {
            const type = target.type();
            if (type !== 'page' && type !== 'webview') return;
            try {
              if (await target.page()) log(`🪟  New ${type} attached: ${target.url().slice(0, 60)}`);
            } catch {}
          });
          browser.on('targetdestroyed', (target) => {
            const type = target.type();
            if (type === 'page' || type === 'webview') log(`🪟  ${type} closed`);
          });
        }

        // Prefer the real workbench window for screenshots / remote control.
        const pageGetter = async () => {
          try {
            const entries = await collectPages(browser);
            if (entries.length === 0) return null;
            const main = entries.find(e => (e.target?.url() || '').includes('workbench.html'));
            return (main || entries[0]).page;
          } catch { return null; }
        };
        tgRemote.start(pageGetter);
        slackRemote.start(pageGetter);

        browser.on('disconnected', () => {
          warn('Lost connection to Cursor. Will retry...');
          browser = null;
          deadPolls = 0;
        });
      } catch (err) {
        warn(`Connected, but setup failed: ${err.message}. Retrying...`);
        try { browser.disconnect(); } catch {}
        browser = null;
        await sleep(RECONNECT_MS);
        continue;
      }
    }

    try {
      const { totalClicked: clicked, scannedFrames } = await pollAllPages(browser);
      lifetime += clicked;

      // isConnected() stays true even when every renderer we had attached is
      // gone (window reload, renderer crash, workbench navigation). Without
      // this check the loop spins forever against dead handles and the script
      // looks alive while silently doing nothing -- the "needs a restart" case.
      if (scannedFrames === 0) {
        deadPolls++;
        if (deadPolls >= DEAD_POLLS_BEFORE_RECONNECT) {
          warn(`No live frames for ${deadPolls} polls; forcing reconnect.`);
          try { browser.disconnect(); } catch {}
          browser = null;
          deadPolls = 0;
          await sleep(RECONNECT_MS);
          continue;
        }
      } else {
        deadPolls = 0;
      }

      if (clicked > 0) {
        lastClickTime = Date.now();
        stuckNotified = false;
      }

      if (HEARTBEAT_MS > 0 && Date.now() - lastHeartbeat >= HEARTBEAT_MS) {
        lastHeartbeat = Date.now();
        log(`💓  alive | frames=${scannedFrames} clicks=${lifetime}`);
      }

      // Stuck detection
      const idleMs = Date.now() - lastClickTime;
      if (idleMs > STUCK_TIMEOUT_MS && !stuckNotified) {
        const entries = await collectPages(browser);
        const stuckInfo = [];
        for (const [i, { page, target }] of entries.entries()) {
          const where = windowLabel(target, i);
          const found = await withTimeout(page.evaluate(() => {
            // Only elements that represent a real pending decision. A bare
            // `button.ui-button` matches the whole toolbar (Update, Terminal,
            // Files, model picker...), which is always present and made the
            // stuck detector fire constantly.
            const selectors = [
              '.ui-shell-tool-call__approval-row button',
              '[class*="approval-row"] button',
              'button.hoverButton.partialHoverButton',
              '.monaco-dialog-box button',
              '.monaco-dialog-box a.monaco-button',
              '[class*="switch-mode"]',
            ];
            const ACTIONABLE = new Set([
              'run', 'run command', 'keep file', 'keep all', 'accept',
              'accept all', 'allow', 'approve', 'continue', 'proceed',
              'yes', 'confirm', 'ok', 'save all & run', 'skip', 'always run',
              'reject', 'cancel', 'deny',
            ]);

            const found = [];
            const seen = new Set();
            for (const sel of selectors) {
              for (const el of document.querySelectorAll(sel)) {
                if (el.offsetParent === null) continue;
                const text = (el.textContent || '').trim().replace(/\s+/g, ' ');
                if (!text || text.length >= 50) continue;
                const norm = text.toLowerCase();
                const actionable = ACTIONABLE.has(norm) ||
                                   sel.includes('approval-row') ||
                                   sel.includes('partialHoverButton') ||
                                   sel.includes('switch-mode');
                if (!actionable) continue;
                if (seen.has(text)) continue;
                seen.add(text);
                found.push(text);
              }
            }
            return found;
          }), EVAL_TIMEOUT_MS, 'stuck-scan').catch(() => []);

          for (const text of found) stuckInfo.push(`${text} [${where}]`);
        }

        if (stuckInfo.length === 0) {
          // Nothing is actually waiting on us; treat this as activity so the
          // next genuine block re-arms instead of staying latched.
          lastClickTime = Date.now();
        } else {
          stuckNotified = true;
          const btnList = stuckInfo.slice(0, 8).join(', ');
          warn(`Agent appears stuck — visible buttons: ${btnList}`);
          const msg = `⏳ Agent may be stuck (idle ${Math.round(idleMs / 1000)}s)\n` +
            `Visible buttons: ${btnList}\n` +
            'Send `ss` to screenshot, or `click <text>` to unblock.';
          if (slackRemote.enabled()) {
            await slackRemote.notifyBlocked(msg, stuckInfo.slice(0, 8));
          } else if (tgRemote.enabled()) {
            await tgRemote.notifyBlocked(msg, stuckInfo.slice(0, 8));
          }
        }
      }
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
