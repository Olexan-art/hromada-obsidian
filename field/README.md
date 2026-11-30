# Field tests

Two real Obsidian windows ("Desktop" and "Laptop"), each in its own container, plus a relay, driven over the DevTools
protocol - no one at the keyboard. They pair with a code, then go through the scenarios: edits both ways, a burst of
saves (one trash copy), a conflict while apart (keep the other), restoring from the sync trash, a mass deletion (paused,
the safe button first), a relay between two networks with nothing in common, and the plugin turned off and on at once.
Screenshots of the window alone (a demo vault, fictional computer names) land in `field/out/`.

```sh
npm run build -- --minify
docker build -t hromada-field:obsidian-1.15.1 field
node field/run.mjs            # all scenarios, exit code 1 on any failure
node field/run.mjs --keep     # leave the containers up afterwards (DevTools on 127.0.0.1:9301 and :9302)
node field/run.mjs --only=pair,relay
```
