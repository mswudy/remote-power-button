# Vendored dependency

## MQTT.js 5.18.1 (fixed version)

- File: `mqtt.min.js` (browser IIFE bundle; exposes `window.mqtt`)
- Version: **5.18.1** (pinned; not fetched at runtime)
- Upstream: <https://github.com/mqttjs/MQTT.js>
- Downloaded from: `https://unpkg.com/mqtt@5.18.1/dist/mqtt.min.js`
- Size: 348086 bytes
- SHA-256: `c73b6adefa3f04e50f779a02c8b472d206f5387cd6244a55b71052e9e9134a5e`
- License: MIT — see `mqtt.LICENSE.md` (the `LICENSE.md` published with mqtt@5.18.1)

The browser bundle contains code from MQTT.js' upstream dependencies (for
example `mqtt-packet`, streams and `worker-timers`); those components remain
under their own licenses and copyrights.

The panel's CSP allows `worker-src 'self' blob:` because MQTT.js'
`worker-timers` creates a blob worker for accurate timers when the browser
supports it. The blob is created by the vendored MQTT.js bundle itself; no
remote code is loaded. If the worker cannot be created, MQTT.js falls back to
standard timers.

To update MQTT.js, pin a new version, replace `mqtt.min.js` and
`mqtt.LICENSE.md`, update this file and the checksum in README/tests, and
re-run the E2E suite (`node tests/e2e.mjs`).
