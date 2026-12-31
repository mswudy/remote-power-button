// Unit tests for panel/core.js.  Run with: node --test tests/unit.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';

const require = createRequire(import.meta.url);
const Core = require('../core.js');

const UUID_A = '123e4567-e89b-42d3-a456-426614174000';
const UUID_B = 'f47ac10b-58cc-4372-a567-0e02b2c3d479';

function valid(raw, includeLongHold = false) {
  return Core.validateConfigInput(raw, { includeLongHold });
}

test('topics follow the fixed rpb/v1/<deviceId> layout', () => {
  assert.deepEqual(Core.buildTopics('dev-1'), {
    prefix: 'rpb/v1/dev-1',
    state: 'rpb/v1/dev-1/state',
    config: 'rpb/v1/dev-1/config',
    event: 'rpb/v1/dev-1/event',
    cmd: 'rpb/v1/dev-1/cmd',
    configSet: 'rpb/v1/dev-1/config/set',
  });
  assert.equal(Core.buildTopics('rpb-aa-bb').prefix, 'rpb/v1/rpb-aa-bb');
  assert.throws(() => Core.buildTopics('bad/id'), /invalid device id/);
  assert.throws(() => Core.buildTopics(''), /invalid device id/);
});

test('device id validation matches firmware ASCII letters, digits, dash and underscore', () => {
  for (const good of ['dev1', 'rpb-a1b2c3', 'desk-power-01', 'A_1-z', 'x'.repeat(32)]) {
    assert.equal(Core.isValidDeviceId(good), true, good);
  }
  for (const bad of ['', ' ', 'a b', 'a/b', 'a+b', 'a#b', 'a\nb', '.', '..', 'rpb:aa:bb', '设备-1', 'a.b_c', 'x'.repeat(33), ' dev', 'dev ', null, 42]) {
    assert.equal(Core.isValidDeviceId(bad), false, String(bad));
  }
});

test('broker URL validation requires WSS except for loopback ws testing', () => {
  assert.equal(Core.validateBrokerUrl('wss://broker.example.com:8084/mqtt').ok, true);
  assert.equal(Core.validateBrokerUrl('  wss://broker.example.com/mqtt  ').ok, true);
  assert.equal(Core.validateBrokerUrl('ws://127.0.0.1:8083/mqtt').ok, true);
  assert.equal(Core.validateBrokerUrl('ws://localhost:8083/mqtt').ok, true);
  assert.equal(Core.validateBrokerUrl('ws://[::1]:8083/mqtt').ok, true);
  assert.equal(Core.validateBrokerUrl('ws://192.168.1.10:8083/mqtt').ok, false);
  assert.equal(Core.validateBrokerUrl('ws://broker.example.com/mqtt').ok, false);
  assert.equal(Core.validateBrokerUrl('https://broker.example.com/mqtt').ok, false);
  assert.equal(Core.validateBrokerUrl('wss://user:pass@broker.example.com/mqtt').ok, false);
  assert.equal(Core.validateBrokerUrl('ws://user:pass@localhost/mqtt').ok, false);
  assert.equal(Core.validateBrokerUrl('').ok, false);
  assert.equal(Core.validateBrokerUrl('not a url').ok, false);
  assert.equal(Core.validateBrokerUrl('ftp://broker.example.com/mqtt').ok, false);
  assert.equal(Core.validateBrokerUrl('wss://broker.example.com:8084/mqtt?x=1#frag').ok, true);
  assert.match(Core.validateBrokerUrl('ws://broker.example.com/mqtt').error, /wss:\/\//);
});

test('settings validation keeps the password verbatim and trims identifiers', () => {
  const checks = Core.validateSettingsInput({
    wsUrl: '  wss://broker.example.com:8084/mqtt ',
    username: ' operator ',
    password: ' p@ss word ',
    deviceId: ' dev-1 ',
  });
  assert.equal(checks.ok, true);
  assert.deepEqual(checks.settings, {
    wsUrl: 'wss://broker.example.com:8084/mqtt',
    username: 'operator',
    password: ' p@ss word ',
    deviceId: 'dev-1',
  });
});

test('settings validation reports every missing/invalid field', () => {
  const checks = Core.validateSettingsInput({ wsUrl: 'http://x', username: '', password: '', deviceId: 'a/b' });
  assert.equal(checks.ok, false);
  assert.deepEqual(Object.keys(checks.errors).sort(), ['deviceId', 'password', 'username', 'wsUrl']);
  assert.match(checks.errors.deviceId, /设备 ID/);
});

test('stored settings sanitisation ignores malformed data', () => {
  assert.equal(Core.sanitizeStoredSettings(null), null);
  assert.equal(Core.sanitizeStoredSettings({}), null);
  const s = Core.sanitizeStoredSettings({ wsUrl: 'wss://x/mqtt', username: 7, password: 'secret', deviceId: 'd' });
  assert.deepEqual(s, { wsUrl: 'wss://x/mqtt', username: '', password: 'secret', deviceId: 'd' });
});

test('config validation accepts valid three- and four-field values', () => {
  const three = valid({ rest_deg: '90', press_deg: '110', tap_hold_ms: '200' });
  assert.equal(three.ok, true);
  assert.deepEqual(three.values, { rest_deg: 90, press_deg: 110, tap_hold_ms: 200 });

  const four = valid({ rest_deg: 0, press_deg: 180, tap_hold_ms: 2000, long_hold_ms: 4000 }, true);
  assert.equal(four.ok, true);
  assert.deepEqual(four.values, { rest_deg: 0, press_deg: 180, tap_hold_ms: 2000, long_hold_ms: 4000 });

  const fractional = valid({ rest_deg: '90.5', press_deg: '110.5', tap_hold_ms: '50', long_hold_ms: '10000' }, true);
  assert.equal(fractional.ok, true);
  assert.deepEqual(fractional.values, { rest_deg: 90.5, press_deg: 110.5, tap_hold_ms: 50, long_hold_ms: 10000 });

  // long_hold_ms is ignored entirely when the field is not applicable.
  const ignoredLong = valid({ rest_deg: '90', press_deg: '110', tap_hold_ms: '200', long_hold_ms: '1' }, false);
  assert.equal(ignoredLong.ok, true);
  assert.equal('long_hold_ms' in ignoredLong.values, false);
});

test('angle validation enforces range, 0.5 step and 1.0 degree separation', () => {
  assert.match(valid({ rest_deg: '180.5', press_deg: '110', tap_hold_ms: '200' }).fieldErrors.rest_deg, /0–180/);
  assert.match(valid({ rest_deg: '-0.5', press_deg: '110', tap_hold_ms: '200' }).fieldErrors.rest_deg, /0–180/);
  assert.match(valid({ rest_deg: '190', press_deg: '110', tap_hold_ms: '200' }).fieldErrors.rest_deg, /0–180/);
  const step = valid({ rest_deg: '90.25', press_deg: '110', tap_hold_ms: '200' });
  assert.equal(step.ok, false);
  assert.match(step.fieldErrors.rest_deg, /0\.5°/);
  const sep = valid({ rest_deg: '100', press_deg: '100.5', tap_hold_ms: '200' });
  assert.equal(sep.ok, false);
  assert.match(sep.fieldErrors.rest_deg, /至少相差 1\.0°/);
  assert.match(sep.fieldErrors.press_deg, /至少相差 1\.0°/);
  assert.match(sep.summary, /至少相差 1\.0°/);
  // Exactly 1.0 degree apart is allowed.
  assert.equal(valid({ rest_deg: '100', press_deg: '101', tap_hold_ms: '200' }).ok, true);
  // Values are normalised.
  assert.equal(valid({ rest_deg: '90.50', press_deg: '110.0', tap_hold_ms: '200' }).values.rest_deg, 90.5);
});

test('timing validation enforces integer ranges', () => {
  const badTap = ['49', '2001', '200.5', '-1', 'abc', '', '  ', '1e2', 'Infinity'];
  for (const value of badTap) {
    const result = valid({ rest_deg: '90', press_deg: '110', tap_hold_ms: value });
    assert.equal(result.ok, false, value);
    assert.ok(result.fieldErrors.tap_hold_ms, value);
  }
  const badLong = ['3999', '10001', '6000.5', '0', '', 'nine thousand'];
  for (const value of badLong) {
    const result = valid({ rest_deg: '90', press_deg: '110', tap_hold_ms: '200', long_hold_ms: value }, true);
    assert.equal(result.ok, false, value);
    assert.ok(result.fieldErrors.long_hold_ms, value);
  }
  assert.equal(valid({ rest_deg: '90', press_deg: '110', tap_hold_ms: ' 200 ', long_hold_ms: ' 6000 ' }, true).ok, true);
});

test('missing required fields produce a validation summary and no values', () => {
  const result = valid({});
  assert.equal(result.ok, false);
  assert.equal(result.values.rest_deg, undefined);
  assert.ok(result.fieldErrors.rest_deg);
  assert.ok(result.fieldErrors.press_deg);
  assert.ok(result.fieldErrors.tap_hold_ms);
  assert.ok(result.summary.length > 0);
  const withLong = valid({ rest_deg: '90', press_deg: '110', tap_hold_ms: '200' }, true);
  assert.equal(withLong.ok, false);
  assert.ok(withLong.fieldErrors.long_hold_ms);
});

test('sameConfigValues compares all device fields including optional long hold', () => {
  const a = { rest_deg: 90, press_deg: 110, tap_hold_ms: 200 };
  const b = { rest_deg: 90, press_deg: 110, tap_hold_ms: 200, long_hold_ms: 6000 };
  const c = { rest_deg: 90, press_deg: 110, tap_hold_ms: 200, long_hold_ms: 5000 };
  assert.equal(Core.sameConfigValues(a, { ...a }), true);
  assert.equal(Core.sameConfigValues(a, b), false);
  assert.equal(Core.sameConfigValues(b, c), false);
  assert.equal(Core.sameConfigValues(a, { ...a, rev: 9 }), true);
  assert.equal(Core.sameConfigValues(null, a), false);
});

test('configMatchesSubmitted ignores long_hold_ms only when it was not submitted', () => {
  const config = { rev: 3, rest_deg: 90, press_deg: 110, tap_hold_ms: 200, long_hold_ms: 6000 };
  assert.equal(Core.configMatchesSubmitted(config, { rest_deg: 90, press_deg: 110, tap_hold_ms: 200 }), true);
  assert.equal(Core.configMatchesSubmitted(config, { rest_deg: 90, press_deg: 110, tap_hold_ms: 200, long_hold_ms: 6000 }), true);
  assert.equal(Core.configMatchesSubmitted(config, { rest_deg: 90, press_deg: 110, tap_hold_ms: 200, long_hold_ms: 5000 }), false);
  const noLong = { rev: 4, rest_deg: 90, press_deg: 110, tap_hold_ms: 200 };
  assert.equal(Core.configMatchesSubmitted(noLong, { rest_deg: 90, press_deg: 110, tap_hold_ms: 200, long_hold_ms: 6000 }), false);
  assert.equal(Core.configMatchesSubmitted(noLong, { rest_deg: 90, press_deg: 110, tap_hold_ms: 200 }), true);
});

test('long-hold field visibility requires force-off enabled and config long_hold_ms', () => {
  const enabled = { force_off_enabled: true };
  const disabled = { force_off_enabled: false };
  assert.equal(Core.showLongHoldField(enabled, { long_hold_ms: 6000 }), true);
  assert.equal(Core.showLongHoldField(disabled, { long_hold_ms: 6000 }), false);
  assert.equal(Core.showLongHoldField(enabled, { rest_deg: 90 }), false);
  assert.equal(Core.showLongHoldField(null, { long_hold_ms: 6000 }), false);
  assert.equal(Core.showLongHoldField(enabled, null), false);
});

test('long-hold payload inclusion additionally requires calibrated=true (initial calibration sends only three fields)', () => {
  const configWithLong = { rest_deg: 90, press_deg: 110, tap_hold_ms: 200, long_hold_ms: 6000 };
  const configWithoutLong = { rest_deg: 90, press_deg: 110, tap_hold_ms: 200 };
  // Display condition: force_off_enabled + config long_hold_ms.
  assert.equal(Core.showLongHoldField({ force_off_enabled: true, calibrated: false }, configWithLong), true);
  // Send condition: also calibrated.  An uncalibrated device never receives long_hold_ms.
  assert.equal(Core.includeLongHoldInPayload({ force_off_enabled: true, calibrated: false }, configWithLong), false);
  assert.equal(Core.includeLongHoldInPayload({ force_off_enabled: true, calibrated: true }, configWithLong), true);
  assert.equal(Core.includeLongHoldInPayload({ force_off_enabled: false, calibrated: true }, configWithLong), false);
  assert.equal(Core.includeLongHoldInPayload({ force_off_enabled: true, calibrated: true }, configWithoutLong), false);
  assert.equal(Core.includeLongHoldInPayload(null, configWithLong), false);
  assert.equal(Core.includeLongHoldInPayload({ force_off_enabled: true, calibrated: true }, null), false);
  // Initial calibration: three-field payload with base_rev 0 is valid.
  const initial = Core.buildConfigPayload({
    id: UUID_A, nowMs: 1700000000000, baseRev: 0,
    values: { rest_deg: 95, press_deg: 110, tap_hold_ms: 300 },
    includeLongHold: Core.includeLongHoldInPayload({ force_off_enabled: true, calibrated: false }, configWithLong),
  });
  assert.deepEqual(initial, {
    v: 1, id: UUID_A, exp: 1700000030, base_rev: 0,
    rest_deg: 95, press_deg: 110, tap_hold_ms: 300,
  });
});

test('raw value helpers preserve optional long hold', () => {
  const config = { rev: 1, rest_deg: 90.5, press_deg: 110, tap_hold_ms: 200, long_hold_ms: 6000 };
  assert.deepEqual(Core.rawValuesFromConfig(config, true), {
    rest_deg: '90.5', press_deg: '110', tap_hold_ms: '200', long_hold_ms: '6000',
  });
  assert.deepEqual(Core.rawValuesFromConfig(config, false), { rest_deg: '90.5', press_deg: '110', tap_hold_ms: '200' });
  assert.deepEqual(Core.valuesFromConfig(config), { rest_deg: 90.5, press_deg: 110, tap_hold_ms: 200, long_hold_ms: 6000 });
  assert.deepEqual(Core.rawValuesFromValues({ rest_deg: 90, press_deg: 110, tap_hold_ms: 200, long_hold_ms: 6000 }, false), {
    rest_deg: '90', press_deg: '110', tap_hold_ms: '200',
  });
});

test('cmd payload matches the fixed protocol and uses exp = now + 30s', () => {
  const now = 1700000000000;
  assert.deepEqual(Core.buildCmdPayload('tap', UUID_A, now), { v: 1, id: UUID_A, action: 'tap', exp: 1700000030 });
  assert.deepEqual(Core.buildCmdPayload('force_off', UUID_B, now), { v: 1, id: UUID_B, action: 'force_off', exp: 1700000030 });
  assert.deepEqual(Object.keys(Core.buildCmdPayload('tap', UUID_A, now)), ['v', 'id', 'action', 'exp']);
  assert.equal(Core.buildCmdPayload('tap', UUID_A, now + 1999).exp, 1700000031);
  assert.throws(() => Core.buildCmdPayload('reboot', UUID_A, now), /invalid action/);
  assert.throws(() => Core.buildCmdPayload('tap', 'not-a-uuid', now), /invalid operation id/);
  assert.throws(() => Core.buildCmdPayload('tap', '123e4567-e89b-12d3-a456-426614174000', now), /invalid operation id/);
});

test('config payload matches the fixed protocol and only includes supported keys', () => {
  const now = 1700000000000;
  const three = Core.buildConfigPayload({
    id: UUID_A, nowMs: now, baseRev: 7,
    values: { rest_deg: 95, press_deg: 110, tap_hold_ms: 500 },
    includeLongHold: false,
  });
  assert.deepEqual(three, {
    v: 1, id: UUID_A, exp: 1700000030, base_rev: 7,
    rest_deg: 95, press_deg: 110, tap_hold_ms: 500,
  });
  assert.deepEqual(Object.keys(three), ['v', 'id', 'exp', 'base_rev', 'rest_deg', 'press_deg', 'tap_hold_ms']);

  const four = Core.buildConfigPayload({
    id: UUID_B, nowMs: now, baseRev: 8,
    values: { rest_deg: 95, press_deg: 110, tap_hold_ms: 500, long_hold_ms: 7000 },
    includeLongHold: true,
  });
  assert.deepEqual(four, {
    v: 1, id: UUID_B, exp: 1700000030, base_rev: 8,
    rest_deg: 95, press_deg: 110, tap_hold_ms: 500, long_hold_ms: 7000,
  });
  assert.equal('long_hold_ms' in Core.buildConfigPayload({
    id: UUID_B, nowMs: now, baseRev: 8,
    values: { rest_deg: 95, press_deg: 110, tap_hold_ms: 500, long_hold_ms: 7000 },
    includeLongHold: false,
  }), false);

  assert.throws(() => Core.buildConfigPayload({
    id: UUID_A, nowMs: now, baseRev: -1,
    values: { rest_deg: 95, press_deg: 110, tap_hold_ms: 500 },
  }), /invalid base revision/);
  assert.throws(() => Core.buildConfigPayload({
    id: UUID_A, nowMs: now, baseRev: 1.5,
    values: { rest_deg: 95, press_deg: 110, tap_hold_ms: 500 },
  }), /invalid base revision/);
  assert.throws(() => Core.buildConfigPayload({
    id: UUID_A, nowMs: now, baseRev: 1,
    values: { rest_deg: 95, press_deg: 95.5, tap_hold_ms: 500 },
  }), /invalid config values/);
});

test('UUID validation is strict about v4 shape for generated IDs', () => {
  assert.equal(Core.isValidUuid(UUID_A), true);
  assert.equal(Core.isValidUuid(randomUUID()), true);
  assert.equal(Core.isValidUuid(UUID_A.toUpperCase()), true);
  assert.equal(Core.isValidUuid('123e4567-e89b-12d3-a456-426614174000'), false);
  assert.equal(Core.isValidUuid('123e4567e89b42d3a456426614174000'), false);
  assert.equal(Core.isValidUuid(''), false);
});

test('parseState normalises flags and fails closed on unknown versions', () => {
  const good = Core.parseState(JSON.stringify({
    v: 1, online: true, ready: true, calibrated: true, force_off_enabled: true, fw: '1.2.3',
  }));
  assert.equal(good.ok, true);
  assert.deepEqual(good.value, {
    v: 1, online: true, ready: true, calibrated: true, force_off_enabled: true, fw: '1.2.3',
  });
  const sparse = Core.parseState({ v: 1, online: true, fw: 42 });
  assert.equal(sparse.ok, true);
  assert.equal(sparse.value.ready, false);
  assert.equal(sparse.value.calibrated, false);
  assert.equal(sparse.value.force_off_enabled, false);
  assert.equal(sparse.value.fw, '未知');
  assert.equal(Core.parseState('{"v":2,"online":true}').ok, false);
  assert.equal(Core.parseState('not json').ok, false);
  assert.equal(Core.parseState('[]').ok, false);
  assert.equal(Core.parseState('{"v":1,"online":true,"fw":"' + 'x'.repeat(200) + '"}').value.fw.length, 80);
});

test('parseConfig validates values, rev and optional long_hold_ms', () => {
  const good = Core.parseConfig(JSON.stringify({
    v: 1, rev: 12, rest_deg: 90, press_deg: 110, tap_hold_ms: 200, long_hold_ms: 6000,
  }));
  assert.equal(good.ok, true);
  assert.deepEqual(good.value, { v: 1, rev: 12, rest_deg: 90, press_deg: 110, tap_hold_ms: 200, long_hold_ms: 6000 });

  const noLong = Core.parseConfig('{"v":1,"rev":0,"rest_deg":0,"press_deg":180,"tap_hold_ms":50}');
  assert.equal(noLong.ok, true);
  assert.equal('long_hold_ms' in noLong.value, false);
  const nullLong = Core.parseConfig('{"v":1,"rev":0,"rest_deg":0,"press_deg":180,"tap_hold_ms":50,"long_hold_ms":null}');
  assert.equal(nullLong.ok, true);
  assert.equal('long_hold_ms' in nullLong.value, false);

  // long_hold_ms may be present even when force-off is disabled; parsing does
  // not depend on state.  The UI decides whether it is editable.
  assert.equal(Core.parseConfig('{"v":1,"rev":0,"rest_deg":0,"press_deg":180,"tap_hold_ms":50,"long_hold_ms":4000}').ok, true);

  assert.equal(Core.parseConfig('{"v":1,"rev":1,"rest_deg":90.25,"press_deg":110,"tap_hold_ms":200}').ok, false);
  assert.equal(Core.parseConfig('{"v":1,"rev":1,"rest_deg":100,"press_deg":100.5,"tap_hold_ms":200}').ok, false);
  assert.equal(Core.parseConfig('{"v":1,"rev":1,"rest_deg":90,"press_deg":110,"tap_hold_ms":20}').ok, false);
  assert.equal(Core.parseConfig('{"v":1,"rev":1,"rest_deg":90,"press_deg":110,"tap_hold_ms":200,"long_hold_ms":3000}').ok, false);
  assert.equal(Core.parseConfig('{"v":1,"rev":-1,"rest_deg":90,"press_deg":110,"tap_hold_ms":200}').ok, false);
  assert.equal(Core.parseConfig('{"v":1,"rev":1.5,"rest_deg":90,"press_deg":110,"tap_hold_ms":200}').ok, false);
  assert.equal(Core.parseConfig('{"v":2,"rev":1,"rest_deg":90,"press_deg":110,"tap_hold_ms":200}').ok, false);
  assert.equal(Core.parseConfig('{"v":1,"rev":1,"rest_deg":"90","press_deg":110,"tap_hold_ms":200}').ok, false);
  assert.equal(Core.parseConfig('garbage').ok, false);
});

test('parseEvent accepts the four stages and ignores malformed events', () => {
  for (const stage of ['accepted', 'done', 'rejected', 'unknown']) {
    const parsed = Core.parseEvent(JSON.stringify({ v: 1, id: UUID_A, stage, reason: 'busy' }));
    assert.equal(parsed.ok, true, stage);
    assert.equal(parsed.value.stage, stage);
    assert.equal(parsed.value.reason, 'busy');
    assert.equal(parsed.value.id, UUID_A);
  }
  assert.equal(Core.parseEvent('{"v":1,"id":"x","stage":"done"}').value.reason, '');
  assert.equal(Core.parseEvent('{"v":1,"id":"x","stage":"done","reason":5}').value.reason, '');
  assert.equal(Core.parseEvent('{"v":1,"id":"x","stage":"started"}').ok, false);
  assert.equal(Core.parseEvent('{"v":1,"stage":"done"}').ok, false);
  assert.equal(Core.parseEvent('{"v":1,"id":"","stage":"done"}').ok, false);
  assert.equal(Core.parseEvent('{"v":2,"id":"x","stage":"done"}').ok, false);
  assert.equal(Core.parseEvent('bad').ok, false);
  assert.equal(Core.parseEvent('{"v":1,"id":"' + 'x'.repeat(129) + '","stage":"done"}').ok, false);
});

test('builders round-trip through the parsers', () => {
  const now = 1712345678901;
  const cmd = Core.buildCmdPayload('tap', randomUUID(), now);
  const cmdEvent = Core.buildCmdPayload('force_off', randomUUID(), now);
  assert.equal(Core.parseState(JSON.stringify({ v: 1, online: true, ready: true, calibrated: true, force_off_enabled: true, fw: 'x' })).ok, true);
  assert.equal(JSON.parse(JSON.stringify(cmd)).exp, Math.floor(now / 1000) + 30);
  assert.equal(JSON.parse(JSON.stringify(cmdEvent)).action, 'force_off');
  const config = Core.buildConfigPayload({
    id: randomUUID(), nowMs: now, baseRev: 42,
    values: valid({ rest_deg: '90.5', press_deg: '110', tap_hold_ms: '250', long_hold_ms: '6500' }, true).values,
    includeLongHold: true,
  });
  const parsedBack = Core.parseConfig(JSON.stringify({ ...config, rev: config.base_rev }));
  assert.equal(parsedBack.ok, true);
  assert.equal(parsedBack.value.long_hold_ms, 6500);
});

test('restorePending turns every persisted record into an unresolved gate', () => {
  assert.deepEqual(Core.restorePending(null), { pending: null, corrupted: false });
  assert.deepEqual(Core.restorePending(''), { pending: null, corrupted: false });

  const active = {
    v: 1, id: UUID_A, kind: 'cmd', action: 'tap', deviceId: 'dev-1',
    topicPrefix: 'rpb/v1/dev-1', payload: { v: 1, id: UUID_A, action: 'tap', exp: 1700000030 },
    stage: 'accepted', createdAt: 1700000000000, exp: 1700000030,
  };
  const restoredActive = Core.restorePending(JSON.stringify(active));
  assert.equal(restoredActive.corrupted, false);
  assert.equal(restoredActive.pending.stage, 'unresolved');
  assert.equal(restoredActive.pending.unresolvedReason, 'reload');
  assert.equal(restoredActive.pending.id, UUID_A);
  assert.equal(restoredActive.pending.kind, 'cmd');
  assert.equal(restoredActive.pending.action, 'tap');
  assert.equal(restoredActive.pending.deviceId, 'dev-1');
  assert.equal(Core.pendingIsUnresolved(restoredActive.pending), true);
  assert.equal(Core.pendingIsActive(restoredActive.pending), false);

  const unresolved = {
    ...active, kind: 'config', action: null, stage: 'unresolved',
    unresolvedReason: 'result_timeout', deviceReason: 'busy', unresolvedAt: 1700000005000,
    lateEvent: { stage: 'done', reason: '', at: 1700000006000 },
  };
  const restoredUnresolved = Core.restorePending(JSON.stringify(unresolved));
  assert.equal(restoredUnresolved.pending.unresolvedReason, 'result_timeout');
  assert.equal(restoredUnresolved.pending.deviceReason, 'busy');
  assert.deepEqual(restoredUnresolved.pending.lateEvent, { stage: 'done', reason: '', at: 1700000006000 });

  const fromActiveProfile = { ...active, kind: 'config', action: 'tap', baseRev: 3, values: { rest_deg: 90 }, raw: { rest_deg: '90' } };
  assert.equal(Core.restorePending(fromActiveProfile).pending.kind, 'config');
  assert.equal(Core.restorePending(fromActiveProfile).pending.baseRev, 3);
});

test('restorePending fails closed for corrupt or unknown-shape records', () => {
  for (const raw of ['{bad json', '42', '[]', '{}', '{"id":"x","kind":"weird"}', '{"id":"","kind":"cmd"}']) {
    const result = Core.restorePending(raw);
    assert.equal(result.corrupted, true, raw);
    assert.equal(result.pending.stage, 'unresolved', raw);
    assert.equal(result.pending.unresolvedReason, 'corrupt', raw);
    assert.equal(Core.pendingIsUnresolved(result.pending), true, raw);
  }
});

test('last-result persistence only accepts known shapes', () => {
  const base = { kind: 'cmd', action: 'tap', status: 'done', reason: '', generatedReason: '', at: 1700000000000, id: UUID_A };
  for (const status of ['done', 'rejected', 'unknown', 'acknowledged']) {
    assert.equal(Core.normalizeLastResult({ ...base, status }).status, status);
  }
  assert.equal(Core.normalizeLastResult('not json'), null);
  assert.equal(Core.normalizeLastResult('{"kind":"cmd","status":"weird"}'), null);
  assert.equal(Core.normalizeLastResult({ ...base, kind: 'other' }), null);
  assert.equal(Core.normalizeLastResult({ ...base, action: 'reboot' }), null);
  assert.equal(Core.normalizeLastResult({ ...base, action: null, kind: 'config' }).action, null);
  assert.equal(Core.normalizeLastResult({ ...base, reason: 7, at: 'x' }).reason, '');
  assert.equal(Core.normalizeLastResult({ ...base, reason: 7, at: 'x' }).at, 0);
});

test('pending stage helpers distinguish active and unresolved states', () => {
  for (const stage of ['publishing', 'waiting_accept', 'accepted']) {
    assert.equal(Core.pendingIsActive({ stage }), true, stage);
    assert.equal(Core.pendingIsUnresolved({ stage }), false, stage);
  }
  assert.equal(Core.pendingIsActive({ stage: 'unresolved' }), false);
  assert.equal(Core.pendingIsUnresolved({ stage: 'unresolved' }), true);
  assert.equal(Core.pendingIsActive(null), false);
  assert.equal(Core.pendingIsUnresolved(undefined), false);
});

test('timeouts default to 8s publish / 10s accept / 20s result and accept bounded overrides', () => {
  assert.equal(Core.TIMEOUTS.publishMs, 8000);
  assert.equal(Core.TIMEOUTS.acceptMs, 10000);
  assert.equal(Core.TIMEOUTS.resultMs, 20000);
  assert.deepEqual(Core.resolveTimeouts(null), { connectMs: 12000, subscribeMs: 10000, publishMs: 8000, acceptMs: 10000, resultMs: 20000 });
  assert.deepEqual(Core.resolveTimeouts({ publishMs: 400, acceptMs: 500, resultMs: 600, nope: 1, connectMs: 10 }), {
    connectMs: 12000, subscribeMs: 10000, publishMs: 400, acceptMs: 500, resultMs: 600,
  });
  assert.equal(Core.resolveTimeouts({ publishMs: '400' }).publishMs, 8000);
  assert.equal(Core.resolveTimeouts({ publishMs: Infinity }).publishMs, 8000);
});

test('reason descriptions expose the raw code and handle unknown values', () => {
  assert.equal(Core.describeReason('busy'), '设备忙（busy）');
  assert.equal(Core.describeReason('stale_revision'), '配置版本与设备不一致（stale_revision）');
  assert.equal(Core.describeReason('result_timeout'), '等待最终结果超时（result_timeout）');
  assert.equal(Core.describeReason('some_new_code'), 'some_new_code');
  assert.equal(Core.describeReason(''), '');
  assert.equal(Core.describeReason(null), '');
});

test('core exposes no hardcoded broker endpoint or credentials', () => {
  const source = JSON.stringify(Core);
  assert.equal(/wss?:\/\/(?!example)/.test(source), false);
  assert.equal(/password\s*[:=]\s*['"][^'"]+['"]/.test(source), false);
});
