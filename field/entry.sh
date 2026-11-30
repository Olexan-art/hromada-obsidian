#!/bin/sh
# Starts Obsidian on a virtual screen with the vault at /home/demo/Field Notes open, and its DevTools port on 9223.
# ROLE=relay runs a hromada relay instead.
set -e
if [ "$ROLE" = "relay" ]; then exec hromada relay --port 41819 --token "${RELAY_TOKEN:-field-test-token-0001}"; fi
VAULT="/home/demo/Field Notes"
if [ ! -d "$VAULT" ] && [ -d /seed ]; then cp -r /seed "$VAULT"; fi
mkdir -p "$HOME/.config/obsidian"
cat > "$HOME/.config/obsidian/obsidian.json" <<JSON
{"vaults":{"f1e1d0a0b0c0d0e0":{"path":"$VAULT","ts":1767225600000,"open":true}},"frame":"hidden"}
JSON
Xvfb :99 -screen 0 1280x800x24 -nolisten tcp >/tmp/xvfb.log 2>&1 &
export DISPLAY=:99
sleep 1
node /proxy.js >/tmp/proxy.log 2>&1 &
exec /opt/Obsidian/obsidian --no-sandbox --disable-gpu --remote-debugging-port=9222 --remote-allow-origins=* "obsidian://open?path=$VAULT" >/tmp/obsidian.log 2>&1
