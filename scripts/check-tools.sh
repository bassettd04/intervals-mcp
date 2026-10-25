#!/bin/bash
# Lists the tools the live MCP server offers, and create_workout's sport options.
# Usage: bash scripts/check-tools.sh   (asks for your full connector URL, hidden)
read -rsp "Paste your full connector URL: " U && echo
H=(-H "Content-Type: application/json" -H "Accept: application/json, text/event-stream")
SID=$(curl -s -D - -o /dev/null "${H[@]}" "$U" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"check","version":"1"}}}' \
  | grep -i '^mcp-session-id' | awk '{print $2}' | tr -d '\r')
[ -z "$SID" ] && { echo "No session: check the URL"; exit 1; }
curl -s "${H[@]}" -H "mcp-session-id: $SID" "$U" -d '{"jsonrpc":"2.0","method":"notifications/initialized"}' >/dev/null
curl -s "${H[@]}" -H "mcp-session-id: $SID" "$U" -d '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' \
  | sed -n 's/^data: //p' | python3 -I -c '
import json, sys
tools = json.load(sys.stdin)["result"]["tools"]
print("Tools:", ", ".join(t["name"] for t in tools))
c = next(t for t in tools if t["name"] == "create_workout")
print("Sports:", ", ".join(c["inputSchema"]["properties"]["sport"]["enum"]))'
