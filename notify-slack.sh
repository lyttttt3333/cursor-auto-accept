#!/usr/bin/env bash
# Send a message to Slack. Called by AI agent when it needs human attention.
# Usage: ./notify-slack.sh "Your message here"
#
# Env vars required: SLACK_BOT_TOKEN, SLACK_CHANNEL_ID

TOKEN="${SLACK_BOT_TOKEN}"
CHANNEL="${SLACK_CHANNEL_ID}"
MSG="${1:-🔔 Cursor agent needs your attention}"

if [ -z "$TOKEN" ] || [ -z "$CHANNEL" ]; then
  echo "Error: SLACK_BOT_TOKEN and SLACK_CHANNEL_ID must be set"
  exit 1
fi

curl -s -X POST https://slack.com/api/chat.postMessage \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d "{\"channel\":\"$CHANNEL\",\"text\":$(printf '%s' "$MSG" | python3 -c 'import json,sys; print(json.dumps(sys.stdin.read()))')}" \
  | python3 -c 'import json,sys; r=json.load(sys.stdin); print("✅ Sent" if r.get("ok") else f"❌ {r.get(\"error\")}")'
