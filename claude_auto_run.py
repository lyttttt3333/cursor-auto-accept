#!/usr/bin/env python3
"""
Safer Claude Code auto-approve wrapper for tmux sessions.

Design goals:
1. Keep the original script untouched.
2. Use an isolated session prefix / runtime dir by default.
3. Use a small state machine instead of TTL-based re-approval.
4. Refuse to approve when the normal Claude composer is already visible.
5. Monitor panes under one configurable prefix, not every tmux session.

==========================================================================
Debugging guide — lessons learned while bringing this daemon up
==========================================================================

Prerequisites / environment setup
----------------------------------
1. Set ~/.claude/settings.json BEFORE launching any Claude session:

       { "viewMode": "focus" }

   "viewMode" accepts "default" | "verbose" | "focus".
   "focus" prevents the "Showing detailed transcript (Ctrl+O to toggle)"
   block from auto-expanding.  Without this, long tool output (e.g. a C++
   build log) fills the entire tmux pane, pushes the "● Bash(...)" header
   off-screen, and the daemon can no longer find the pending-tool pattern.
   The result is an apparent hang — the daemon loops on C-o collapses
   forever.

2. The daemon reads the tmux pane via `tmux capture-pane`.  Unicode-heavy
   UI (spinners ✽✢✶·, prompts ❯●) can cause garbled captures when the
   terminal redraws mid-capture.  This is cosmetic — it affects log
   signatures but not matching logic.  It is worse in VS Code / Cursor
   integrated terminals due to column-width mismatches for wide chars.

Bugs that were found and fixed (in chronological order)
-------------------------------------------------------
Bug 1 — find_last_row truncated to _row  (line ~402 at the time)
    Symptom : daemon crashes on first menu-style approval, all subsequent
              approvals stop.
    Cause   : `find_last_row(...)` was accidentally truncated to `_row(...)`,
              producing a NameError.
    Fix     : restore the full function name.
    How to spot: any NameError / traceback in approve-debug.log.

Bug 2 — find_plain_prompt_row only matched bare "❯"
    Symptom : daemon sends C-o (expand_collapsed) while the user is typing
              in the Claude composer line — interrupts user input.
    Cause   : the veto guard `find_plain_prompt_row` compared
              `normalized == "❯"` exactly; when the user had typed text
              (e.g. "❯ hello") it did not match, so the veto never fired.
    Fix     : also match `normalized.startswith("❯ ")` and `"> "`.
    How to spot: look for `expand_collapsed` or `collapse_detailed` firing
              when the log signature contains "❯ <user text>".

Bug 3 — full 2 s cooldown after C-o blocks the next real approval
    Symptom : after the daemon sends C-o to collapse the transcript, the
              next genuine Yes/No approval prompt sits idle for ~2 s.
    Cause   : `last_action_at` is shared across all action types; the
              general 2 s cooldown applied even though the previous action
              was a harmless C-o toggle.
    Fix     : when previous action was a C-o toggle, reduce the required
              cooldown to `poll_interval * 2` (~0.8 s).
    How to spot: look for long `cooldown remaining=...` stretches in the
              log right after a `send_key='C-o'` entry.

Bug 4 — long tool output pushes "● Bash(...)" off the cursor window
    Symptom : daemon never collapses the detailed transcript; the screen
              is filled with build output and the "Showing detailed
              transcript · ctrl+o to toggle" line is at the very bottom,
              but the "● Bash(...)" header is hundreds of lines above —
              outside the 18-line cursor window.
    Cause   : `detect_detailed_prompt` and `detect_collapsed_prompt` only
              scanned `window_near_cursor` (18 lines above + 6 below).
    Fix     : for toggle actions (collapse/expand), scan the full pane
              (`trim_empty_tail(lines)`) instead of the cursor window.
    How to spot: look for long stretches where the log shows no candidate
              detected at all, while the tmux pane clearly shows a
              "ctrl+o to toggle" footer.

Bug 5 — collapse_detailed ↔ expand_collapsed infinite loop
    Symptom : daemon endlessly alternates between collapsing and expanding
              the transcript every ~4 s.  Real approvals eventually go
              through in the gaps, but with multi-second delays.
    Cause   : after C-o collapses the transcript, the collapsed view shows
              lines like "Read 1 file (ctrl+o to expand)" and historical
              "● Bash(...)" entries.  `detect_collapsed_prompt` saw both
              COLLAPSED_RE and PENDING_TOOL_RE match and concluded a
              pending approval was hidden — sent C-o to "expand" it, which
              toggled back to the detailed view.  Cycle repeats.
    Fix     : two guards added to `detect_collapsed_prompt`:
              (a) COLLAPSED_APPROVAL_RE — only match "ctrl+o to expand"
                  when it appears alone on its line (not as part of
                  "+41 lines (ctrl+o to expand)" or "Read 1 file (ctrl+o
                  to expand)" which are truncated output, not approvals).
              (b) WORKING_RE — if Claude is actively thinking (Stewing /
                  Thinking / Generating), no approval can be pending, so
                  skip expand_collapsed entirely.
    How to spot: look for rapid alternation of `collapse_detailed` and
              `expand_collapsed` in the log, each followed by
              `toggle_cooldown` entries.

Bug 6 — composer_visible veto blocks ALL approvals
    Symptom : daemon logs endless `veto reason=composer_visible:menu_approve`
              lines.  No approval ever goes through.  Completely stuck.
    Cause   : Claude Code always shows a `❯` composer line at the bottom of
              the UI (between `───` separator lines), even while Claude is
              actively running.  `find_plain_prompt_row` returns this `❯` as
              the "last prompt row", which is below the menu's `match_row`,
              so the `composer_visible` veto fires on every poll.
    Fix     : detect `ACTIVE_SESSION_RE` ("esc to interrupt") in the window.
              When present, Claude is running and the `❯` is non-interactive
              UI chrome — skip the composer_visible veto entirely.
    How to spot: look for unbroken runs of
              `veto reason=composer_visible:menu_approve` in the log.
              If the count exceeds ~10 consecutive entries, this bug is
              almost certainly the cause.

Bug 7 — "Do you want to create X?" not detected as approval prompt
    Symptom : daemon completely ignores "create file" approval prompts.
              No log entries at all for the stuck pane (no pending, no
              veto — just silence).
    Cause   : QUESTION_RE only matched "do you want to proceed" (the
              Bash/tool permission format).  Claude Code uses different
              wording for file creation ("Do you want to create X?") and
              file edits ("Do you want to make this edit to X?").
              The "create" variant had no match in QUESTION_RE or TOOL_RE,
              so `detect_menu_prompt` returned None.
    Fix     : broaden QUESTION_RE from "do you want to proceed" to
              "do you want to " (with trailing space).  This catches all
              variants: proceed, create, make this edit, overwrite, etc.
    How to spot: if a pane shows a real approval menu (with ❯ 1. Yes)
              but the log has ZERO entries (not even veto) for that pane
              after the menu appeared, the detector is failing to match.
              Run `tmux capture-pane -t %N -p | tail -10` to see the
              exact wording and check it against QUESTION_RE / TOOL_RE.

General debugging workflow
--------------------------
1. Start the daemon:  python3 claude_auto_run.py daemon_start
2. Tail the log:      tail -f ~/.runtime/claude-v2-auto/approve-debug.log
3. Key log patterns:
   - "pending"      → candidate detected, waiting for stability polls
   - "approve"      → stability confirmed, about to send key
   - "send_key"     → key sent to tmux pane
   - "clear_active" → screen changed after key sent, action succeeded
   - "cooldown"     → action throttled, waiting for cooldown to expire
   - "toggle_cooldown" → C-o toggle throttled (4 s interval)
   - "veto"         → action blocked (e.g. composer visible, slash picker)
4. If stuck, capture the tmux pane manually to see what the daemon sees:
       tmux capture-pane -t %0 -p | tail -30
5. Common false-positive triggers:
   - "● Bash(...)" in transcript history (not a pending approval)
   - "+N lines (ctrl+o to expand)" (truncated output, not collapsed approval)
   - Claude spinner (✽✢✶·) + "Stewing" (thinking, no approval pending)
"""

from __future__ import annotations

import argparse
import os
import re
import shlex
import shutil
import signal
import subprocess
import sys
import time
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path


DEFAULT_SESSION_PREFIX = "claude-v2-auto"
DEFAULT_POLL_INTERVAL = 0.4
DEFAULT_COOLDOWN = 2.0
DEFAULT_STABILITY_POLLS = 2
DEFAULT_CONTEXT_LINES = 18
DEFAULT_FOLLOW_LINES = 6
DEFAULT_SIGNATURE_BEFORE = 8
DEFAULT_SIGNATURE_AFTER = 4
TRANSCRIPT_TOGGLE_INTERVAL = 4.0


APPROVAL_RE = re.compile(
    r"\b("
    r"yes\b|"
    r"yes,|"
    r"allow\b|"
    r"approve\b|"
    r"accept\b|"
    r"continue\b|"
    r"run the tool and continue|"
    r"yes, i trust this folder|"
    r"yes, continue|"
    r"yes, continue anyway|"
    r"yes, just this once|"
    r"yes, and don't ask"
    r")",
    re.IGNORECASE,
)
DENIAL_RE = re.compile(
    r"\b("
    r"no\b|"
    r"deny\b|"
    r"decline\b|"
    r"cancel\b|"
    r"go back\b|"
    r"no, exit|"
    r"no, and tell"
    r")",
    re.IGNORECASE,
)
QUESTION_RE = re.compile(
    r"("
    r"do you want to |"
    r"permission rule|"
    r"requires confirmation|"
    r"would you like to|"
    r"trust this folder|"
    r"trust this project|"
    r"allow claude to|"
    r"approve app tool call|"
    r"allow this host|"
    r"press enter to"
    r")",
    re.IGNORECASE,
)
YN_RE = re.compile(
    r"("
    r"allow|permit|approve|accept|confirm|grant|continue|proceed|"
    r"overwrite|replace|delete|remove|create|run|execute|install|trust"
    r").*?\[y/n\]",
    re.IGNORECASE,
)
PRESS_ENTER_RE = re.compile(
    r"press enter to (approve|continue|confirm|proceed)",
    re.IGNORECASE,
)
TOOL_RE = re.compile(
    r"\b("
    r"bash|webfetch|read|write|edit|taskcreate|taskupdate|toolsearch|"
    r"agent|search|permission|execute|run"
    r")\b",
    re.IGNORECASE,
)
BUTTON_ALLOW_RE = re.compile(r"\ballow\b", re.IGNORECASE)
BUTTON_DENY_RE = re.compile(r"\bdeny\b", re.IGNORECASE)
COLLAPSED_RE = re.compile(r"ctrl\+o to expand", re.IGNORECASE)
# A genuine collapsed approval prompt shows "ctrl+o to expand" alone on its line.
# Truncated tool output looks like "+41 lines (ctrl+o to expand)" or
# "Read 1 file (ctrl+o to expand)" — these have leading text and should NOT
# trigger expand_collapsed (they are already-completed tool results, not pending approvals).
COLLAPSED_APPROVAL_RE = re.compile(r"(?m)^\s*ctrl\+o to expand\s*$", re.IGNORECASE)
DETAILED_RE = re.compile(r"showing detailed transcript.*ctrl\+o to toggle", re.IGNORECASE)
# Claude actively working: no approval can be pending while Claude is thinking.
# Spinner chars (✽ ✢ ✶ ·) appear next to "Stewing" / "Thinking" / "Generating" / "Ruminating".
WORKING_RE = re.compile(r"\b(Stewing|Thinking|Generating|Ruminating)\b", re.IGNORECASE)
# "esc to interrupt" appears at the bottom of the Claude Code UI when Claude is
# running.  In this state the ❯ composer line is always visible but NOT
# interactive — the user cannot type there.  The composer_visible veto must be
# skipped when this indicator is present.
ACTIVE_SESSION_RE = re.compile(r"esc to interrupt", re.IGNORECASE)
PENDING_TOOL_RE = re.compile(
    r"^\s*●\s*(bash|webfetch|read|write|edit|taskcreate|taskupdate|toolsearch|search|agent)\b",
    re.IGNORECASE,
)
SLASH_PICKER_RE = re.compile(r"^\s*(?:❯\s*)?/[a-z][-a-z]+\s{2,}")


def normalize_line(line: str) -> str:
    line = line.replace("\xa0", " ")
    line = re.sub(r"\s+", " ", line)
    return line.strip()


def build_runtime_dir(session_prefix: str, explicit: str | None) -> Path:
    if explicit:
        return Path(explicit).expanduser().resolve()
    return (Path.home() / ".runtime" / session_prefix).resolve()


@dataclass
class Config:
    session_prefix: str
    runtime_dir: Path
    poll_interval: float
    cooldown: float
    stability_polls: int
    context_lines: int
    follow_lines: int
    keep_dead_session: bool

    @property
    def log_path(self) -> Path:
        return self.runtime_dir / "approve-debug.log"

    @property
    def pid_path(self) -> Path:
        return self.runtime_dir / "approver-daemon.pid"


@dataclass
class PaneInfo:
    session_name: str
    pane_id: str
    cursor_x: int
    cursor_y: int
    pane_width: int
    pane_height: int
    pane_dead: bool


@dataclass
class PromptCandidate:
    name: str
    action_kind: str
    action_value: str
    signature: str
    match_row: int
    snippet: str


class SessionState:
    def __init__(self) -> None:
        self.pending_signature: str | None = None
        self.pending_count = 0
        self.active_signature: str | None = None
        self.last_action_at = 0.0
        self.last_action_kind: str | None = None
        self.last_transcript_toggle_at = 0.0


class TmuxClient:
    def __init__(self, config: Config):
        self.config = config

    def log(self, message: str) -> None:
        ts = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        try:
            self.config.runtime_dir.mkdir(parents=True, exist_ok=True)
            with self.config.log_path.open("a", encoding="utf-8") as handle:
                handle.write(f"[{ts}] {message}\n")
        except OSError:
            pass

    def run(self, *args: str, timeout: float = 5.0) -> tuple[int, str]:
        try:
            result = subprocess.run(
                ["tmux", *args],
                capture_output=True,
                text=True,
                timeout=timeout,
            )
            return result.returncode, result.stdout
        except subprocess.TimeoutExpired:
            return -1, ""
        except Exception as exc:  # pragma: no cover - defensive logging
            self.log(f"tmux_error args={args!r} error={exc}")
            return -1, ""

    def list_panes(self) -> list[PaneInfo]:
        rc, out = self.run(
            "list-panes",
            "-a",
            "-F",
            "#{session_name}\t#{pane_id}\t#{cursor_x}\t#{cursor_y}\t"
            "#{pane_width}\t#{pane_height}\t#{pane_dead}",
        )
        if rc != 0:
            return []

        panes: list[PaneInfo] = []
        for raw in out.splitlines():
            parts = raw.split("\t")
            if len(parts) != 7:
                continue
            session_name = parts[0].strip()
            if not session_name.startswith(self.config.session_prefix):
                continue
            try:
                panes.append(
                    PaneInfo(
                        session_name=session_name,
                        pane_id=parts[1].strip(),
                        cursor_x=int(parts[2]),
                        cursor_y=int(parts[3]),
                        pane_width=int(parts[4]),
                        pane_height=int(parts[5]),
                        pane_dead=(parts[6].strip() == "1"),
                    )
                )
            except ValueError:
                continue
        return panes

    def capture_pane(self, pane_id: str) -> list[str]:
        rc, out = self.run("capture-pane", "-t", pane_id, "-p", "-J")
        if rc != 0:
            return []
        return out.splitlines()

    def send_key(self, pane_id: str, key: str) -> None:
        self.run("send-keys", "-t", pane_id, key)
        self.log(f"[{pane_id}] send_key={key!r}")

    def send_literal(self, pane_id: str, text: str) -> None:
        self.run("send-keys", "-t", pane_id, "-l", text)
        self.log(f"[{pane_id}] send_literal={text!r}")

    def session_exists(self, session_name: str) -> bool:
        rc, _ = self.run("has-session", "-t", session_name)
        return rc == 0

    def new_session(self, session_name: str, command: str, cols: int, lines: int) -> bool:
        rc, _ = self.run(
            "new-session",
            "-d",
            "-s",
            session_name,
            "-x",
            str(cols),
            "-y",
            str(lines),
            command,
        )
        if rc != 0:
            return False
        self.run(
            "set-option",
            "-t",
            session_name,
            "remain-on-exit",
            "on" if self.config.keep_dead_session else "off",
        )
        return True

    def attach(self, session_name: str) -> None:
        subprocess.run(["tmux", "attach-session", "-t", session_name])


def trim_empty_tail(lines: list[str]) -> list[str]:
    trimmed = list(lines)
    while trimmed and not normalize_line(trimmed[-1]):
        trimmed.pop()
    return trimmed


def window_near_cursor(lines: list[str], pane: PaneInfo, config: Config) -> list[str]:
    if not lines:
        return []
    start = max(0, pane.cursor_y - config.context_lines + 1)
    end = min(len(lines), pane.cursor_y + config.follow_lines + 1)
    return lines[start:end]


def detect_slash_picker(lines: list[str]) -> bool:
    count = 0
    for raw in lines[-15:]:
        if SLASH_PICKER_RE.match(raw):
            count += 1
    return count >= 2


def find_plain_prompt_row(lines: list[str]) -> int | None:
    prompt_row = None
    for idx, line in enumerate(lines):
        normalized = normalize_line(line)
        if normalized == "❯" or normalized == ">" or normalized.startswith("❯ ") or normalized.startswith("> "):
            prompt_row = idx
    return prompt_row


def build_signature(
    lines: list[str],
    center_row: int,
    before: int = DEFAULT_SIGNATURE_BEFORE,
    after: int = DEFAULT_SIGNATURE_AFTER,
) -> str:
    context = lines[max(0, center_row - before): min(len(lines), center_row + after + 1)]
    parts = [normalize_line(line) for line in context if normalize_line(line)]
    return " || ".join(parts)


def find_last_row(lines: list[str], regex: re.Pattern[str], upto: int | None = None) -> int | None:
    if upto is None:
        upto = len(lines) - 1
    for idx in range(min(upto, len(lines) - 1), -1, -1):
        if regex.search(normalize_line(lines[idx])):
            return idx
    return None


def is_selected_option(raw: str) -> bool:
    normalized = normalize_line(raw)
    if normalized in {"❯", ">"}:
        return False
    return "❯" in raw or re.search(r"(^|\s)>\s*", raw) is not None


def contains_prompt_signals(lines: list[str]) -> bool:
    normalized = [normalize_line(line) for line in lines]
    joined = "\n".join(normalized)

    has_yes_no = (
        any(APPROVAL_RE.search(line) for line in normalized)
        and any(DENIAL_RE.search(line) for line in normalized)
    )
    has_allow_deny = BUTTON_ALLOW_RE.search(joined) and BUTTON_DENY_RE.search(joined)
    has_question_or_tool = QUESTION_RE.search(joined) or TOOL_RE.search(joined)
    has_selected_approval = any(
        is_selected_option(raw) and APPROVAL_RE.search(normalize_line(raw))
        for raw in lines
    )
    has_yn = YN_RE.search(joined)
    has_press_enter = PRESS_ENTER_RE.search(joined)
    has_collapsed = COLLAPSED_RE.search(joined) and any(PENDING_TOOL_RE.search(line) for line in lines)

    return bool(
        (has_yes_no and has_question_or_tool)
        or (has_allow_deny and has_question_or_tool)
        or (has_selected_approval and has_question_or_tool)
        or has_yn
        or has_press_enter
        or has_collapsed
    )


def detect_menu_prompt(lines: list[str]) -> PromptCandidate | None:
    normalized = [normalize_line(line) for line in lines]
    joined = "\n".join(normalized)

    has_question_or_tool = bool(QUESTION_RE.search(joined) or TOOL_RE.search(joined))
    if not has_question_or_tool:
        return None

    selected_rows = [
        idx
        for idx, raw in enumerate(lines)
        if is_selected_option(raw)
    ]
    approval_rows = [idx for idx, line in enumerate(normalized) if APPROVAL_RE.search(line)]
    denial_rows = [idx for idx, line in enumerate(normalized) if DENIAL_RE.search(line)]
    has_allow_deny = bool(BUTTON_ALLOW_RE.search(joined) and BUTTON_DENY_RE.search(joined))
    selected_approval_rows = [idx for idx in approval_rows if idx in selected_rows]
    if (not approval_rows or not denial_rows) and not has_allow_deny and not selected_approval_rows:
        return None

    match_row = None
    if selected_approval_rows:
        match_row = selected_approval_rows[0]
    if match_row is None:
        if approval_rows:
            match_row = approval_rows[0]
        elif has_allow_deny:
            match_row = find_last_row(lines, BUTTON_ALLOW_RE) or 0
        else:
            return None

    question_row = find_last_row(lines, QUESTION_RE, upto=match_row)
    tool_row = find_last_row(lines, TOOL_RE, upto=match_row)
    anchor_row = max(
        row for row in (question_row, tool_row, match_row)
        if row is not None
    )
    signature = build_signature(lines, anchor_row)
    if not signature:
        return None

    snippet = " | ".join(
        part for part in normalized[max(0, anchor_row - 2): min(len(normalized), match_row + 5)] if part
    )
    return PromptCandidate(
        name="menu_approve",
        action_kind="key",
        action_value="Enter",
        signature=signature,
        match_row=match_row,
        snippet=snippet[-240:],
    )


def detect_yn_prompt(lines: list[str]) -> PromptCandidate | None:
    normalized = [normalize_line(line) for line in lines]
    for idx, line in enumerate(normalized):
        if YN_RE.search(line):
            signature = build_signature(lines, idx)
            if not signature:
                continue
            snippet = " | ".join(part for part in normalized[max(0, idx - 1): idx + 3] if part)
            return PromptCandidate(
                name="yn_prompt",
                action_kind="literal",
                action_value="y",
                signature=signature,
                match_row=idx,
                snippet=snippet[-240:],
            )
    return None


def detect_press_enter_prompt(lines: list[str]) -> PromptCandidate | None:
    normalized = [normalize_line(line) for line in lines]
    for idx, line in enumerate(normalized):
        if PRESS_ENTER_RE.search(line):
            signature = build_signature(lines, idx)
            if not signature:
                continue
            snippet = " | ".join(part for part in normalized[max(0, idx - 1): idx + 3] if part)
            return PromptCandidate(
                name="press_enter",
                action_kind="key",
                action_value="Enter",
                signature=signature,
                match_row=idx,
                snippet=snippet[-240:],
            )
    return None


def detect_collapsed_prompt(lines: list[str]) -> PromptCandidate | None:
    normalized = [normalize_line(line) for line in lines]
    joined = "\n".join(normalized)

    # Only trigger if "ctrl+o to expand" appears alone on its own line.
    # Lines like "+41 lines (ctrl+o to expand)" or "Read 1 file (ctrl+o to expand)"
    # are truncated tool *output*, not a collapsed pending-approval prompt.
    if not COLLAPSED_APPROVAL_RE.search(joined):
        return None

    # If Claude is actively thinking/working there is no pending approval to uncover.
    if WORKING_RE.search(joined):
        return None

    tool_rows = [idx for idx, raw in enumerate(lines) if PENDING_TOOL_RE.search(raw)]
    if not tool_rows:
        return None

    collapsed_row = find_last_row(lines, COLLAPSED_RE)
    match_row = collapsed_row if collapsed_row is not None else tool_rows[-1]
    signature = build_signature(lines, match_row, before=6, after=2)
    if not signature:
        return None

    snippet = " | ".join(part for part in normalized[max(0, match_row - 2): match_row + 3] if part)
    return PromptCandidate(
        name="expand_collapsed",
        action_kind="key",
        action_value="C-o",
        signature=signature,
        match_row=match_row,
        snippet=snippet[-240:],
    )


def detect_detailed_prompt(lines: list[str]) -> PromptCandidate | None:
    normalized = [normalize_line(line) for line in lines]
    joined = "\n".join(normalized)
    if not DETAILED_RE.search(joined):
        return None

    tool_rows = [idx for idx, raw in enumerate(lines) if PENDING_TOOL_RE.search(raw)]
    if not tool_rows:
        return None

    detailed_row = find_last_row(lines, DETAILED_RE)
    match_row = detailed_row if detailed_row is not None else len(lines) - 1
    signature = build_signature(lines, match_row, before=6, after=1)
    if not signature:
        return None

    snippet = " | ".join(part for part in normalized[max(0, match_row - 2): match_row + 2] if part)
    return PromptCandidate(
        name="collapse_detailed",
        action_kind="key",
        action_value="C-o",
        signature=signature,
        match_row=match_row,
        snippet=snippet[-240:],
    )


def detect_candidate(lines: list[str], pane: PaneInfo, config: Config) -> tuple[PromptCandidate | None, str | None, bool]:
    window = window_near_cursor(lines, pane, config)
    trimmed = trim_empty_tail(window)
    if not trimmed:
        return None, None, False

    if detect_slash_picker(trimmed):
        return None, "slash_picker", contains_prompt_signals(trimmed)

    # Check whether Claude is actively running — "esc to interrupt" visible at
    # the bottom means the ❯ composer line is always shown but NOT interactive.
    # In that case the composer_visible veto must be skipped.
    window_text = "\n".join(window)
    claude_active = bool(ACTIVE_SESSION_RE.search(window_text))

    for detector in (detect_yn_prompt, detect_press_enter_prompt, detect_menu_prompt):
        candidate = detector(trimmed)
        if candidate is None:
            continue
        if not claude_active:
            plain_prompt_row = find_plain_prompt_row(window)
            if plain_prompt_row is not None and candidate.match_row < plain_prompt_row:
                return None, f"composer_visible:{candidate.name}", True
        return candidate, None, True

    # For toggle actions, scan the full pane so long outputs don't hide the tool header
    full_trimmed = trim_empty_tail(lines)
    detailed = detect_detailed_prompt(full_trimmed)
    if detailed is not None:
        plain_prompt_row = find_plain_prompt_row(full_trimmed)
        if plain_prompt_row is None or detailed.match_row < plain_prompt_row:
            return detailed, None, True

    collapsed = detect_collapsed_prompt(full_trimmed)
    if collapsed is not None:
        return collapsed, None, True

    return None, None, contains_prompt_signals(trimmed)


def approve_candidate(tmux: TmuxClient, pane: PaneInfo, candidate: PromptCandidate) -> None:
    if candidate.action_kind == "literal":
        tmux.send_literal(pane.pane_id, candidate.action_value)
        time.sleep(0.12)
        tmux.send_key(pane.pane_id, "Enter")
    else:
        tmux.send_key(pane.pane_id, candidate.action_value)


def candidate_cooldown(candidate: PromptCandidate, config: Config) -> float:
    if candidate.action_value == "C-o":
        return min(config.poll_interval, 0.4)
    return config.cooldown


def candidate_stability(candidate: PromptCandidate, config: Config) -> int:
    if candidate.action_value == "C-o":
        return 1
    return config.stability_polls


def daemon_loop(config: Config) -> None:
    tmux = TmuxClient(config)
    tmux.log(f"daemon_start pid={os.getpid()} prefix={config.session_prefix}")
    config.runtime_dir.mkdir(parents=True, exist_ok=True)
    config.pid_path.write_text(str(os.getpid()), encoding="utf-8")

    running = True

    def _handle_signal(signum, _frame):
        nonlocal running
        tmux.log(f"daemon_signal signum={signum}")
        running = False

    signal.signal(signal.SIGTERM, _handle_signal)
    signal.signal(signal.SIGINT, _handle_signal)
    signal.signal(signal.SIGHUP, signal.SIG_IGN)

    states: dict[str, SessionState] = {}
    idle_started_at: float | None = None

    try:
        while running:
            panes = tmux.list_panes()
            if not panes:
                if idle_started_at is None:
                    idle_started_at = time.monotonic()
                elif time.monotonic() - idle_started_at > 120:
                    tmux.log("daemon_exit no_matching_panes_for_120s")
                    break
            else:
                idle_started_at = None

            visible_pane_ids = {pane.pane_id for pane in panes}
            for pane_id in list(states):
                if pane_id not in visible_pane_ids:
                    states.pop(pane_id, None)
                    tmux.log(f"pane_removed pane={pane_id}")

            for pane in panes:
                if pane.pane_dead:
                    continue

                state = states.setdefault(pane.pane_id, SessionState())
                lines = tmux.capture_pane(pane.pane_id)
                if not lines:
                    if state.active_signature is not None:
                        tmux.log(f"[{pane.pane_id}] clear_active empty_capture sig={state.active_signature!r}")
                        state.active_signature = None
                        state.last_action_kind = None
                    state.pending_signature = None
                    state.pending_count = 0
                    continue

                candidate, veto, prompt_signals_present = detect_candidate(lines, pane, config)
                now = time.monotonic()

                if candidate is None:
                    if veto:
                        tmux.log(f"[{pane.pane_id}] veto reason={veto}")
                    if state.active_signature is not None and not prompt_signals_present:
                        tmux.log(f"[{pane.pane_id}] clear_active sig={state.active_signature!r}")
                        state.active_signature = None
                        state.last_action_kind = None
                    state.pending_signature = None
                    state.pending_count = 0
                    continue

                if state.active_signature == candidate.signature:
                    tmux.log(f"[{pane.pane_id}] skip_active sig={candidate.signature!r}")
                    state.pending_signature = None
                    state.pending_count = 0
                    continue

                required_cooldown = candidate_cooldown(candidate, config)
                # After a C-o toggle, real approvals shouldn't wait the full 2s cooldown
                if (
                    candidate.action_value != "C-o"
                    and state.last_action_kind in ("expand_collapsed", "collapse_detailed")
                ):
                    required_cooldown = min(required_cooldown, config.poll_interval * 2)
                if now - state.last_action_at < required_cooldown:
                    tmux.log(
                        f"[{pane.pane_id}] cooldown sig={candidate.signature!r} "
                        f"remaining={required_cooldown - (now - state.last_action_at):.2f}"
                    )
                    continue

                if (
                    candidate.action_value == "C-o"
                    and now - state.last_transcript_toggle_at < TRANSCRIPT_TOGGLE_INTERVAL
                ):
                    tmux.log(
                        f"[{pane.pane_id}] toggle_cooldown sig={candidate.signature!r} "
                        f"remaining={TRANSCRIPT_TOGGLE_INTERVAL - (now - state.last_transcript_toggle_at):.2f}"
                    )
                    continue

                required_stability = candidate_stability(candidate, config)
                if state.pending_signature == candidate.signature:
                    state.pending_count += 1
                else:
                    state.pending_signature = candidate.signature
                    state.pending_count = 1
                    tmux.log(
                        f"[{pane.pane_id}] pending name={candidate.name} "
                        f"sig={candidate.signature!r} need={required_stability}"
                    )
                    continue

                if state.pending_count < required_stability:
                    continue

                tmux.log(
                    f"[{pane.pane_id}] approve name={candidate.name} "
                    f"sig={candidate.signature!r} snippet={candidate.snippet}"
                )
                approve_candidate(tmux, pane, candidate)
                state.last_action_at = time.monotonic()
                if candidate.action_value == "C-o":
                    state.last_transcript_toggle_at = state.last_action_at
                state.active_signature = candidate.signature
                state.last_action_kind = candidate.name
                state.pending_signature = None
                state.pending_count = 0

            time.sleep(config.poll_interval)
    finally:
        try:
            if config.pid_path.exists():
                config.pid_path.unlink()
        except OSError:
            pass
        tmux.log("daemon_stop")


def is_daemon_alive(config: Config) -> bool:
    try:
        pid = int(config.pid_path.read_text(encoding="utf-8").strip())
        os.kill(pid, 0)
        return True
    except (FileNotFoundError, ValueError, ProcessLookupError, PermissionError):
        return False


def start_daemon(config: Config) -> bool:
    if is_daemon_alive(config):
        return True

    config.runtime_dir.mkdir(parents=True, exist_ok=True)
    try:
        config.pid_path.unlink()
    except OSError:
        pass

    command = [
        sys.executable,
        str(Path(__file__).resolve()),
        "--daemon",
        "--session-prefix",
        config.session_prefix,
        "--runtime-dir",
        str(config.runtime_dir),
        "--poll-interval",
        str(config.poll_interval),
        "--cooldown",
        str(config.cooldown),
        "--stability-polls",
        str(config.stability_polls),
        "--context-lines",
        str(config.context_lines),
        "--follow-lines",
        str(config.follow_lines),
    ]

    with open(os.devnull, "rb") as devnull_in, open(os.devnull, "ab") as devnull_out:
        subprocess.Popen(
            command,
            stdin=devnull_in,
            stdout=devnull_out,
            stderr=devnull_out,
            start_new_session=True,
            close_fds=True,
        )

    deadline = time.monotonic() + 5.0
    while time.monotonic() < deadline:
        if is_daemon_alive(config):
            return True
        time.sleep(0.1)
    return False


def stop_daemon(config: Config) -> None:
    try:
        pid = int(config.pid_path.read_text(encoding="utf-8").strip())
    except (FileNotFoundError, ValueError):
        return

    try:
        os.kill(pid, signal.SIGTERM)
    except ProcessLookupError:
        pass

    deadline = time.monotonic() + 5.0
    while time.monotonic() < deadline:
        if not is_daemon_alive(config):
            break
        time.sleep(0.1)

    try:
        config.pid_path.unlink()
    except OSError:
        pass


def list_matching_sessions(config: Config) -> list[str]:
    tmux = TmuxClient(config)
    sessions = sorted({pane.session_name for pane in tmux.list_panes()})
    return sessions


def parse_version_tuple(name: str) -> tuple[int, ...]:
    try:
        return tuple(int(part) for part in name.split("."))
    except ValueError:
        return ()


def normalize_candidate_path(path: Path) -> Path | None:
    expanded = path.expanduser()
    try:
        resolved = expanded.resolve(strict=True)
    except FileNotFoundError:
        return None
    if not resolved.is_file() or not os.access(resolved, os.X_OK):
        return None
    return resolved


def probe_claude_binary(path: Path, timeout: float = 5.0) -> bool:
    try:
        result = subprocess.run(
            [str(path), "--version"],
            capture_output=True,
            text=True,
            timeout=timeout,
        )
    except (OSError, subprocess.SubprocessError):
        return False
    output = (result.stdout or "") + (result.stderr or "")
    return result.returncode == 0 and "Claude Code" in output


def iter_claude_candidates(explicit: str | None = None) -> list[Path]:
    seen: set[str] = set()
    candidates: list[Path] = []

    def add(path: Path) -> None:
        normalized = normalize_candidate_path(path)
        if normalized is None:
            return
        key = str(normalized)
        if key in seen:
            return
        seen.add(key)
        candidates.append(normalized)

    if explicit:
        add(Path(explicit))

    versions_dir = Path.home() / ".local" / "share" / "claude" / "versions"
    if versions_dir.is_dir():
        version_paths = sorted(
            (path for path in versions_dir.iterdir() if path.is_file()),
            key=lambda path: parse_version_tuple(path.name),
            reverse=True,
        )
        for path in version_paths:
            add(path)

    claude = shutil.which("claude")
    if claude:
        add(Path(claude))

    add(Path.home() / ".local" / "bin" / "claude")
    return candidates


def find_claude(explicit: str | None = None) -> str | None:
    for candidate in iter_claude_candidates(explicit):
        if probe_claude_binary(candidate):
            return str(candidate)
    return None


def unique_session_name(config: Config) -> str:
    return f"{config.session_prefix}-{os.getpid()}"


def run_launcher(config: Config, claude_args: list[str], claude_binary: str | None = None) -> int:
    if not shutil.which("tmux"):
        print("Error: tmux is required", file=sys.stderr)
        return 1

    claude_cmd = find_claude(claude_binary)
    if not claude_cmd:
        if claude_binary:
            print(f"Error: no healthy Claude binary found for {claude_binary}", file=sys.stderr)
        else:
            print("Error: no healthy Claude binary found", file=sys.stderr)
        return 1

    session_name = unique_session_name(config)
    command = claude_cmd
    if claude_args:
        command = claude_cmd + " " + " ".join(shlex.quote(arg) for arg in claude_args)

    try:
        cols, lines = os.get_terminal_size()
    except OSError:
        cols, lines = 120, 40

    tmux = TmuxClient(config)
    if not tmux.new_session(session_name, command, cols, lines):
        print("Error: failed to create tmux session", file=sys.stderr)
        return 1

    if not start_daemon(config):
        print("Error: failed to start daemon", file=sys.stderr)
        return 1

    print(f"Claude Code running in tmux session: {session_name}")
    print(f"Session prefix: {config.session_prefix}")
    print(f"Claude binary: {claude_cmd}")
    print(f"Runtime dir: {config.runtime_dir}")
    print(f"Log path: {config.log_path}")
    print(f"Detach with Ctrl-b d, reattach with: tmux attach -t {session_name}")
    print()

    try:
        tmux.attach(session_name)
    except KeyboardInterrupt:
        pass
    finally:
        if tmux.session_exists(session_name):
            print(f"Session still running: tmux attach -t {session_name}")
    return 0


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Safer Claude tmux auto-approve wrapper")
    parser.add_argument("--daemon", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--start-daemon", action="store_true", help="Start daemon only")
    parser.add_argument("--stop-daemon", action="store_true", help="Stop daemon")
    parser.add_argument("--status", action="store_true", help="Show daemon status")
    parser.add_argument("--session-prefix", default=DEFAULT_SESSION_PREFIX, help="tmux session prefix to monitor")
    parser.add_argument("--runtime-dir", help="Runtime directory for pid/log files")
    parser.add_argument("--claude-binary", help="Explicit Claude binary path to launch")
    parser.add_argument("--poll-interval", type=float, default=DEFAULT_POLL_INTERVAL, help="Daemon poll interval in seconds")
    parser.add_argument("--cooldown", type=float, default=DEFAULT_COOLDOWN, help="Cooldown after an approval")
    parser.add_argument("--stability-polls", type=int, default=DEFAULT_STABILITY_POLLS, help="Consecutive detections required before approval")
    parser.add_argument("--context-lines", type=int, default=DEFAULT_CONTEXT_LINES, help="Lines above cursor to inspect")
    parser.add_argument("--follow-lines", type=int, default=DEFAULT_FOLLOW_LINES, help="Lines below cursor to inspect")
    parser.add_argument(
        "--keep-dead-session",
        action="store_true",
        help="Keep tmux session open after Claude exits (disabled by default)",
    )
    parser.add_argument("claude_args", nargs="*", help="Arguments passed to claude")
    return parser.parse_args()


def build_config(args: argparse.Namespace) -> Config:
    runtime_dir = build_runtime_dir(args.session_prefix, args.runtime_dir)
    return Config(
        session_prefix=args.session_prefix,
        runtime_dir=runtime_dir,
        poll_interval=args.poll_interval,
        cooldown=args.cooldown,
        stability_polls=max(1, args.stability_polls),
        context_lines=max(4, args.context_lines),
        follow_lines=max(0, args.follow_lines),
        keep_dead_session=args.keep_dead_session,
    )


def main() -> int:
    args = parse_args()
    config = build_config(args)

    if args.daemon:
        daemon_loop(config)
        return 0

    if args.stop_daemon:
        stop_daemon(config)
        print("Daemon stopped")
        return 0

    if args.start_daemon:
        ok = start_daemon(config)
        print(f"Daemon: {'running' if ok else 'failed to start'}")
        return 0 if ok else 1

    if args.status:
        print(f"Daemon: {'running' if is_daemon_alive(config) else 'not running'}")
        print(f"Active sessions: {list_matching_sessions(config) or 'none'}")
        print(f"Runtime dir: {config.runtime_dir}")
        return 0

    return run_launcher(config, args.claude_args, args.claude_binary)


if __name__ == "__main__":
    raise SystemExit(main())



