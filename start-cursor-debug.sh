#!/usr/bin/env bash
# Launch Cursor with Chrome DevTools Protocol debugging enabled on port 9222.
# After Cursor opens, run `npm start` in another terminal to begin auto-accepting.

PORT="${CDP_PORT:-9222}"
CURSOR_BIN="/Applications/Cursor.app/Contents/MacOS/Cursor"

if [ ! -f "$CURSOR_BIN" ]; then
  echo "Error: Cursor not found at $CURSOR_BIN"
  exit 1
fi

echo "Starting Cursor with --remote-debugging-port=$PORT ..."
exec "$CURSOR_BIN" --remote-debugging-port="$PORT"
