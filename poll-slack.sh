#!/usr/bin/env bash
# Poll Slack channel for the latest user message (not from bot).
# Usage: ./poll-slack.sh
# Returns the text of the most recent non-bot message, or empty if none.
#
# Env vars required: SLACK_BOT_TOKEN, SLACK_CHANNEL_ID

TOKEN="${SLACK_BOT_TOKEN}"
CHANNEL="${SLACK_CHANNEL_ID}"

if [ -z "$TOKEN" ] || [ -z "$CHANNEL" ]; then
  echo "Error: SLACK_BOT_TOKEN and SLACK_CHANNEL_ID must be set"
  exit 1
fi

curl -s -X POST https://slack.com/api/conversations.history \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d "{\"channel\":\"$CHANNEL\",\"limit\":5}" \
  | python3 -c '
import json, sys
data = json.load(sys.stdin)
if not data.get("ok"):
    print(f"Error: {data.get('error')}", file=sys.stderr)
    sys.exit(1)
for msg in data.get("messages", []):
    if not msg.get("bot_id") and msg.get("text"):
        print(msg["text"])
        break
'
