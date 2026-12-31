/*
 * Local demo: static panel server + dependency-free MQTT/WS test broker +
 * a simulated device.  All credentials are generated at runtime (random
 * password) and printed to the console; nothing is hardcoded in the panel.
 *
 *   node tests/demo.mjs
 *   node tests/demo.mjs --port 4173 --device my-device
 *
 * Open the printed http://127.0.0.1:<port>/ URL and fill in the printed
 * Broker URL, username, password and device id.  This is a simulation for
 * trying the UI; it does not touch real hardware.
 */
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { startStaticServer } from './serve.mjs';
import { MiniBroker } from './mini-broker.mjs';

const require = createRequire(import.meta.url);
const Core = require('../core.js');

function parseArgs(argv) {
  const options = { port: 4173, deviceId: 'demo-device' };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--port' && argv[i + 1]) { options.port = Number(argv[i + 1]); i += 1; }
    else if (argv[i].startsWith('--port=')) { options.port = Number(argv[i].slice('--port='.length)); }
    else if (argv[i] === '--device' && argv[i + 1]) { options.deviceId = argv[i + 1]; i += 1; }
    else if (argv[i].startsWith('--device=')) { options.deviceId = argv[i].slice('--device='.length); }
  }
  if (!Number.isInteger(options.port) || options.port < 0 || options.port > 65535) options.port = 4173;
  if (!Core.isValidDeviceId(options.deviceId)) options.deviceId = 'demo-device';
  return options;
}

function pad2(n) {
  return n < 10 ? '0' + n : String(n);
}

function stamp() {
  const d = new Date();
  return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const username = 'operator';
  const password = crypto.randomBytes(12).toString('base64url');
  const deviceId = args.deviceId;
  const prefix = `rpb/v1/${deviceId}`;
  const broker = new MiniBroker({ username, password });
  await broker.listen(0);
  const panel = await startStaticServer({ port: args.port });

  let state = {
    v: 1,
    online: true,
    ready: true,
    calibrated: true,
    force_off_enabled: true,
    fw: 'demo-sim-1.0.0',
  };
  let config = {
    v: 1,
    rev: 3,
    rest_deg: 90,
    press_deg: 110,
    tap_hold_ms: 250,
    long_hold_ms: 4000,
  };
  let busy = false;
  broker.setRetained(prefix + '/state', state);
  broker.setRetained(prefix + '/config', config);

  const deviceLog = (text) => console.log('[模拟设备 ' + stamp() + '] ' + text);

  function publishState(patch) {
    state = { ...state, ...patch };
    broker.publish(prefix + '/state', state, { retain: true });
    deviceLog('state → ' + JSON.stringify(state));
  }

  function emitEvent(id, stage, reason) {
    const event = { v: 1, id, stage };
    if (reason) event.reason = reason;
    broker.publish(prefix + '/event', event);
    deviceLog('event → ' + stage + (reason ? '（' + reason + '）' : '') + ' id=' + id.slice(0, 8) + '…');
  }

  function after(ms, fn) {
    return setTimeout(fn, ms);
  }

  function handleCommand(message) {
    const id = typeof message.id === 'string' ? message.id : null;
    if (!id) return;
    after(150, () => {
      if (message.v !== 1 || typeof message.action !== 'string' || typeof message.exp !== 'number' ||
          !['tap', 'force_off'].includes(message.action)) {
        emitEvent(id, 'accepted');
        after(200, () => emitEvent(id, 'rejected', 'invalid_request'));
        return;
      }
      if (message.exp <= Math.floor(Date.now() / 1000)) {
        emitEvent(id, 'accepted');
        after(200, () => emitEvent(id, 'rejected', 'expired'));
        return;
      }
      if (busy) {
        emitEvent(id, 'accepted');
        after(200, () => emitEvent(id, 'rejected', 'busy'));
        return;
      }
      if (!state.calibrated) {
        emitEvent(id, 'accepted');
        after(200, () => emitEvent(id, 'rejected', 'uncalibrated'));
        return;
      }
      if (!state.ready) {
        emitEvent(id, 'accepted');
        after(200, () => emitEvent(id, 'rejected', 'not_ready'));
        return;
      }
      if (message.action === 'force_off' && !state.force_off_enabled) {
        emitEvent(id, 'accepted');
        after(200, () => emitEvent(id, 'rejected', 'unsupported_action'));
        return;
      }
      emitEvent(id, 'accepted');
      busy = true;
      if (message.action === 'force_off') publishState({ ready: false });
      const holdMs = message.action === 'force_off'
        ? (Number.isInteger(config.long_hold_ms) ? config.long_hold_ms : 6000)
        : (Number.isInteger(config.tap_hold_ms) ? config.tap_hold_ms : 250);
      deviceLog('模拟执行 ' + message.action + '，保持 ' + holdMs + ' ms…');
      after(holdMs + 250, () => {
        busy = false;
        if (message.action === 'force_off') publishState({ ready: true });
        emitEvent(id, 'done');
      });
    });
  }

  function handleConfigSet(message) {
    const id = typeof message.id === 'string' ? message.id : null;
    if (!id) return;
    after(150, () => {
      emitEvent(id, 'accepted');
      after(350, () => {
        if (message.v !== 1) { emitEvent(id, 'rejected', 'invalid_request'); return; }
        if (message.base_rev !== config.rev) { emitEvent(id, 'rejected', 'stale_revision'); return; }
        const includeLong = Object.prototype.hasOwnProperty.call(message, 'long_hold_ms');
        const check = Core.validateConfigInput({
          rest_deg: message.rest_deg,
          press_deg: message.press_deg,
          tap_hold_ms: message.tap_hold_ms,
          ...(includeLong ? { long_hold_ms: message.long_hold_ms } : {}),
        }, { includeLongHold: includeLong });
        if (!check.ok) { emitEvent(id, 'rejected', 'invalid_settings'); return; }
        if (includeLong && !state.force_off_enabled) { emitEvent(id, 'rejected', 'invalid_settings'); return; }
        config = {
          v: 1,
          rev: (config.rev + 1) >>> 0,
          ...check.values,
          ...(Object.prototype.hasOwnProperty.call(config, 'long_hold_ms') && !includeLong
            ? { long_hold_ms: config.long_hold_ms }
            : {}),
        };
        broker.publish(prefix + '/config', config, { retain: true });
        deviceLog('config → ' + JSON.stringify(config));
        emitEvent(id, 'done');
      });
    });
  }

  broker.on('client-publish', (entry) => {
    if (entry.topic === prefix + '/cmd') handleCommand(entry.json || {});
    else if (entry.topic === prefix + '/config/set') handleConfigSet(entry.json || {});
  });

  console.log('');
  console.log('=== 电源键远程控制页 · 本地模拟演示 ===');
  console.log('在浏览器打开： ' + panel.url);
  console.log('Broker WSS 地址： ' + broker.url + '   （仅本机测试使用 ws://）');
  console.log('操作员用户名：   ' + username);
  console.log('操作员密码：     ' + password + '   （每次启动随机生成，仅本次有效）');
  console.log('设备 ID：        ' + deviceId);
  console.log('');
  console.log('这是一个模拟设备和测试用 Broker；不会操作真实电脑。按 Ctrl+C 停止。');
  console.log('');

  const shutdown = async () => {
    try { await broker.close(); } catch (error) { /* ignore */ }
    try { await panel.close(); } catch (error) { /* ignore */ }
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
