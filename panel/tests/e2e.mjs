/*
 * End-to-end test for the panel, using a real headless Chrome/Edge and the
 * dependency-free MQTT/WS test broker in tests/mini-broker.mjs.
 *
 *   node tests/e2e.mjs
 *   node tests/e2e.mjs --keep-artifacts     # keep screenshots in tests/.tmp/artifacts
 *   set RPB_BROWSER=C:\path\to\chrome.exe   # optional browser override
 *
 * The page's real default timeouts (8s publish / 10s accept / 20s result) are
 * shortened via window.RPB_TEST_TIMEOUTS for the timeout scenarios.  Nothing
 * else about the safety logic is changed.
 */
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { startStaticServer } from './serve.mjs';
import { MiniBroker } from './mini-broker.mjs';
import { launchBrowser, sleep, TMP_ROOT } from './browser.mjs';

const require = createRequire(import.meta.url);
const Core = require('../core.js');

const ARGS = new Set(process.argv.slice(2));
const KEEP_ARTIFACTS = ARGS.has('--keep-artifacts');
const ARTIFACT_DIR = path.join(TMP_ROOT, 'artifacts');
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TEST_TIMEOUTS = { publishMs: 1200, acceptMs: 1200, resultMs: 2500, connectMs: 5000, subscribeMs: 5000 };

const user = 'operator-e2e';
const password = 'E2ePass-' + randomBytes(12).toString('base64url');
const wrongPassword = 'WrongPass-' + randomBytes(9).toString('base64url');
const deviceId = 'dev-e2e-01';
const topics = Core.buildTopics(deviceId);
const prefix = topics.prefix;
const stateTopic = topics.state;
const configTopic = topics.config;
const eventTopic = topics.event;
const cmdTopic = topics.cmd;
const configSetTopic = topics.configSet;

const broker = new MiniBroker({ username: user, password });
let server;
let browser;
let page;
let currentConfig;
const ids = [];
const stepResults = [];

function freshState(overrides = {}) {
  return {
    v: 1,
    online: true,
    ready: true,
    calibrated: true,
    force_off_enabled: true,
    fw: 'e2e-fw-1.0.0',
    ...overrides,
  };
}

function publishState(overrides = {}) {
  const value = freshState(overrides);
  broker.publish(stateTopic, value, { retain: true });
  return value;
}

function setConfig(overrides = {}) {
  currentConfig = { ...currentConfig, ...overrides, v: 1 };
  broker.publish(configTopic, currentConfig, { retain: true });
  return currentConfig;
}

function sendEvent(id, stage, reason) {
  const event = { v: 1, id, stage };
  if (reason) event.reason = reason;
  broker.publish(eventTopic, event);
}

function clientPublishCount(topic) {
  return broker.clientPublishes.filter((entry) => entry.topic === topic).length;
}

async function waitForCmdPublish(afterIndex, timeoutMs = 2000) {
  return broker.waitForClientPublish({
    afterIndex,
    predicate: (entry) => entry.topic === cmdTopic,
    timeoutMs,
  });
}

async function waitForConfigPublish(afterIndex, timeoutMs = 2000) {
  return broker.waitForClientPublish({
    afterIndex,
    predicate: (entry) => entry.topic === configSetTopic,
    timeoutMs,
  });
}

async function waitReadyConnected(label = '连接并收到设备状态/配置') {
  return page.waitForSnapshot(
    (s) => s.connection === 'connected' && s.subscribed && s.deviceState && s.config,
    { label, timeout: 8000 }
  );
}

async function goTab(name) {
  await page.click(`#tab-${name}`);
  await page.waitForSnapshot((s) => s.activeTab === name, { label: '切换到 ' + name + ' 标签' });
  await sleep(40);
}

async function dialogOpen() {
  return page.evaluate('document.getElementById("confirm-dialog").open === true');
}

async function screenshot(name, options = {}) {
  await fs.mkdir(ARTIFACT_DIR, { recursive: true });
  await page.screenshot(path.join(ARTIFACT_DIR, name), options);
}

let currentStep = '';
async function step(name, fn) {
  currentStep = name;
  const started = Date.now();
  try {
    await fn();
    const ms = Date.now() - started;
    stepResults.push({ name, ok: true, ms });
    console.log(`  ✓ ${name} (${ms} ms)`);
  } catch (error) {
    stepResults.push({ name, ok: false, ms: Date.now() - started, error });
    console.log(`  ✗ ${name}`);
    throw error;
  }
}

async function run() {
  console.log('启动测试 Broker、静态服务器与无头浏览器…');
  broker.setRetained(stateTopic, freshState());
  currentConfig = { v: 1, rev: 4, rest_deg: 90, press_deg: 110, tap_hold_ms: 250, long_hold_ms: 4000 };
  broker.setRetained(configTopic, currentConfig);
  await broker.listen(0);
  server = await startStaticServer({ port: 0 });
  const origin = new URL(server.url).origin;
  browser = await launchBrowser({ width: 390, height: 844 });
  page = browser.page;
  await page.init({ testTimeouts: TEST_TIMEOUTS });
  await page.goto(server.url);
  console.log(`页面：${server.url}；Broker：${broker.url}；设备：${deviceId}`);
  console.log(`浏览器：${browser.browserPath}`);
  console.log('');

  await step('初始页面与三标签导航：无外部资源、边界说明、空状态/去连接、键盘可切换、操作禁用', async () => {
    let snap = await page.snapshot();
    assert.equal(snap.ready, true);
    assert.equal(snap.connection, 'disconnected');
    assert.equal(snap.pending, null);
    assert.equal(snap.activeTab, 'connection', '无保存设置时应进入连接页');
    assert.equal(snap.flags.canTap, false);
    assert.equal(snap.flags.canForceOff, false);
    assert.equal(snap.flags.canEdit, false);
    assert.equal(snap.flags.forceOffVisible, false);
    assert.equal(await page.isHidden('#unresolved-card'), true);
    assert.equal(await page.isHidden('#panel-connection'), false);
    assert.equal(await page.isHidden('#panel-control'), true);
    assert.equal(await page.isHidden('#panel-calibration'), true);
    for (const selector of ['#broker-url', '#username', '#password', '#device-id']) {
      assert.equal(await page.isDisabled(selector), false, selector + ' 在未连接时应可编辑');
    }
    assert.equal(await page.evaluate('document.getElementById("password").type'), 'password');
    const tabInfo = await page.evaluate(`(() => Array.from(document.querySelectorAll('[role="tab"]')).map((tab) => ({
      id: tab.id,
      role: tab.getAttribute('role'),
      selected: tab.getAttribute('aria-selected'),
      controls: tab.getAttribute('aria-controls'),
      tabIndex: tab.tabIndex,
      height: Math.round(tab.getBoundingClientRect().height),
    })))()`);
    assert.deepEqual(tabInfo.map((tab) => tab.id), ['tab-control', 'tab-calibration', 'tab-connection']);
    assert.ok(tabInfo.every((tab) => tab.role === 'tab'));
    assert.deepEqual(tabInfo.map((tab) => tab.controls), ['panel-control', 'panel-calibration', 'panel-connection']);
    assert.deepEqual(tabInfo.map((tab) => tab.selected), ['false', 'false', 'true']);
    assert.deepEqual(tabInfo.map((tab) => tab.tabIndex), [-1, -1, 0]);
    assert.ok(tabInfo.every((tab) => tab.height >= 44), '每个底部标签触摸目标应 ≥ 44px');
    const scripts = await page.evaluate('Array.from(document.scripts).map(s => s.src)');
    assert.deepEqual(scripts, [origin + '/vendor/mqtt.min.js', origin + '/core.js', origin + '/app.js']);
    const styles = await page.evaluate('Array.from(document.querySelectorAll("link[rel=stylesheet]")).map(l => l.href)');
    assert.deepEqual(styles, [origin + '/styles.css']);
    const external = page.requests.filter((r) => {
      if (r.url.startsWith('data:')) return false;
      if (r.url.startsWith(origin + '/') || r.url === origin) return false;
      if (r.url.startsWith('ws://') || r.url.startsWith('wss://')) return false;
      return true;
    });
    assert.deepEqual(external, [], '页面不应请求外部脚本/样式/字体');
    const csp = await page.evaluate('document.querySelector("meta[http-equiv=\\"Content-Security-Policy\\"]").content');
    assert.match(csp, /script-src 'self'/);
    assert.match(csp, /connect-src ws: wss:/);
    assert.match(csp, /object-src 'none'/);

    // Control tab: boundary explanation, empty state with 去连接, disabled actions.
    await goTab('control');
    snap = await page.snapshot();
    assert.equal(snap.activeTab, 'control');
    assert.equal(await page.isHidden('#panel-control'), false);
    assert.equal(await page.isHidden('#panel-connection'), true);
    const boundary = await page.text('.callout-boundary');
    assert.match(boundary, /不是电脑状态开关/);
    assert.match(boundary, /电源键/);
    assert.equal(await page.isHidden('#control-empty'), false);
    assert.equal(await page.text('#control-empty-title'), '尚未连接设备');
    assert.match(await page.text('#control-empty-text'), /连接页/);
    assert.equal(await page.isHidden('#btn-go-connect'), false);
    assert.equal(await page.isHidden('#btn-go-calibrate'), true);
    assert.equal(await page.isHidden('#btn-tap'), false);
    assert.equal(await page.isDisabled('#btn-tap'), true);
    assert.equal(await page.isHidden('#btn-force-off'), true);
    assert.equal(await page.isDisabled('#btn-force-off'), true);
    for (const selector of ['#cfg-rest', '#cfg-press', '#cfg-tap', '#cfg-long']) {
      assert.equal(await page.isDisabled(selector), true, selector);
    }
    await page.click('#btn-tap', { allowDisabled: true });
    await sleep(120);
    assert.equal(broker.clientPublishes.length, 0, '未连接时禁用点按');

    // Empty-state "去连接" button routes to the connection tab.
    await page.click('#btn-go-connect');
    await page.waitForSnapshot((s) => s.activeTab === 'connection', { label: '空状态按钮去连接' });

    // Keyboard tab navigation: ArrowLeft / Home / End / ArrowRight.
    await page.evaluate('document.getElementById("tab-connection").focus()');
    await page.pressKey('ArrowLeft', 'ArrowLeft');
    await page.waitForSnapshot((s) => s.activeTab === 'calibration', { label: 'ArrowLeft → 校准' });
    assert.equal(await page.evaluate('document.activeElement && document.activeElement.id'), 'tab-calibration');
    await page.pressKey('ArrowLeft', 'ArrowLeft');
    await page.waitForSnapshot((s) => s.activeTab === 'control', { label: 'ArrowLeft → 控制' });
    assert.equal(await page.evaluate('document.activeElement && document.activeElement.id'), 'tab-control');
    await page.pressKey('End', 'End');
    await page.waitForSnapshot((s) => s.activeTab === 'connection', { label: 'End → 连接' });
    await page.pressKey('Home', 'Home');
    await page.waitForSnapshot((s) => s.activeTab === 'control', { label: 'Home → 控制' });
    await page.pressKey('ArrowRight', 'ArrowRight');
    await page.waitForSnapshot((s) => s.activeTab === 'calibration', { label: 'ArrowRight → 校准' });
    await goTab('connection');
    await screenshot('01-initial.png', { fullPage: true });
  });

  await step('连接表单校验：空值与不安全的 ws:// 外网地址在页面说明，且不尝试连接', async () => {
    await page.click('#btn-connect');
    let snap = await page.snapshot();
    assert.match(snap.ui.settingsError, /请输入 Broker WSS 地址/);
    assert.match(snap.ui.settingsError, /请输入操作员用户名/);
    assert.match(snap.ui.settingsError, /请输入操作员密码/);
    assert.match(snap.ui.settingsError, /请输入设备 ID/);
    assert.equal(broker.connectLog.length, 0);
    assert.equal(snap.connection, 'disconnected');

    await page.setValue('#broker-url', 'ws://mqtt.example.com/mqtt');
    await page.setValue('#username', user);
    await page.setValue('#password', password);
    await page.setValue('#device-id', deviceId);
    await page.click('#btn-connect');
    snap = await page.snapshot();
    assert.match(snap.ui.settingsError, /必须使用 wss:\/\//);
    assert.equal(broker.connectLog.length, 0);
    assert.equal(snap.connection, 'disconnected');

    await page.setValue('#device-id', 'bad/id');
    await page.setValue('#broker-url', broker.url);
    await page.click('#btn-connect');
    snap = await page.snapshot();
    assert.match(snap.ui.settingsError, /设备 ID 不能包含/);
    assert.equal(broker.connectLog.length, 0);
  });

  await step('认证失败：明确提示且不自动重试；修正密码后连接并订阅 state/config/event（QoS 1）', async () => {
    await page.setValue('#device-id', deviceId);
    await page.setValue('#username', user);
    await page.setValue('#password', wrongPassword);
    await page.click('#btn-connect');
    await page.waitForSnapshot((s) => s.connection === 'error', { label: '认证失败状态', timeout: 8000 });
    let snap = await page.snapshot();
    assert.match(snap.ui.connectError, /认证失败/);
    assert.equal(broker.authFailures.length, 1);
    assert.equal(broker.connectLog.length, 0);
    assert.match(await page.text('#connect-error'), /认证失败/);
    const stored = JSON.parse(await page.storageGet('rpb.panel.settings.v1'));
    assert.equal(stored.wsUrl, broker.url);
    assert.equal(stored.username, user);
    assert.equal(stored.deviceId, deviceId);
    assert.equal(stored.password, wrongPassword, '连接信息按需求保存在 localStorage（密码仅在输入框掩码显示）');
    await sleep(700);
    assert.equal(broker.authFailures.length, 1, '认证失败后不应自动重试');
    assert.equal((await page.snapshot()).connection, 'error', '认证失败后保持断开，不自动重连');
    assert.equal((await page.bodyText()).includes(wrongPassword), false);
    assert.equal((await page.evaluate('document.documentElement.outerHTML')).includes(wrongPassword), false);
    assert.equal((await page.snapshot()).logs.some((entry) => entry.text.includes(wrongPassword)), false);

    await page.setValue('#password', password);
    await page.click('#btn-connect');
    snap = await waitReadyConnected();
    await page.waitForSnapshot((s) => s.activeTab === 'control', { label: '已就绪设备连接后自动进入控制页' });
    snap = await page.snapshot();
    assert.equal(broker.connectLog.length, 1);
    assert.equal(broker.connectLog[0].username, user);
    assert.equal(broker.connectLog[0].hasPassword, true);
    assert.equal(broker.connectLog[0].clean, true);
    assert.deepEqual(
      broker.subscribeLog.map((entry) => entry.topic).sort(),
      [stateTopic, configTopic, eventTopic].sort()
    );
    assert.ok(broker.subscribeLog.every((entry) => entry.qos === 1), '订阅必须为 QoS 1');
    assert.equal(snap.deviceState.online, true);
    assert.equal(snap.deviceState.ready, true);
    assert.equal(snap.deviceState.calibrated, true);
    assert.equal(snap.deviceState.force_off_enabled, true);
    assert.equal(snap.deviceState.fw, 'e2e-fw-1.0.0');
    assert.equal(snap.config.rev, 4);
    assert.match(await page.text('#stat-firmware'), /e2e-fw-1\.0\.0/);
    assert.equal(await page.text('#stat-online'), '在线');
    assert.equal(await page.text('#stat-ready'), '是');
    assert.equal(await page.text('#stat-calibrated'), '是');
    assert.equal(await page.text('#stat-force'), '可用');
    assert.equal(await page.isHidden('#control-empty'), true);
    assert.equal(await page.isHidden('#btn-force-off'), false);
    assert.equal(await page.isDisabled('#btn-tap'), false);
    assert.equal(snap.flags.canTap, true);
    assert.equal(snap.flags.canEdit, true);
    assert.equal(snap.flags.canSave, false);

    // Calibration tab: calibrated state shows values, long-hold field and test entry.
    await goTab('calibration');
    assert.equal(await page.isHidden('#calibration-guide'), true);
    assert.equal(await page.isHidden('#calibrated-note'), false);
    assert.equal(await page.text('#calibration-badge'), '已校准');
    assert.equal(await page.isDisabled('#cfg-rest'), false);
    assert.equal(await page.isDisabled('#cfg-press'), false);
    assert.equal(await page.isDisabled('#cfg-tap'), false);
    assert.equal(await page.isDisabled('#cfg-long'), false);
    assert.equal(await page.isHidden('#field-long'), false);
    assert.equal(await page.value('#cfg-rest'), '90');
    assert.equal(await page.value('#cfg-press'), '110');
    assert.equal(await page.value('#cfg-tap'), '250');
    assert.equal(await page.value('#cfg-long'), '4000');
    assert.match(await page.text('#config-current'), /rev 4/);
    assert.match(await page.text('#config-current'), /静止 90°/);
    assert.match(await page.text('#config-current'), /按压 110°/);
    assert.match(await page.text('#config-current'), /长按 4000 ms/);
    assert.equal(await page.text('#btn-save-config'), '保存并应用');
    assert.equal(await page.isDisabled('#btn-test-tap'), false, '已就绪时校准页测试入口应启用');
    assert.equal(await page.isHidden('#calibration-test-card'), false);
    assert.equal(await page.text('#live-rest'), '90°');
    assert.equal(await page.text('#live-press'), '110°');
    assert.equal(await page.text('#live-diff'), '20.0°');
    assert.equal(await page.text('#live-tap'), '250 ms');

    // Connection tab: fields locked, disconnect visible, connect hidden while connected.
    await goTab('connection');
    assert.equal(await page.isDisabled('#broker-url'), true);
    assert.equal(await page.isDisabled('#username'), true);
    assert.equal(await page.isDisabled('#password'), true);
    assert.equal(await page.isDisabled('#device-id'), true);
    assert.equal(await page.isHidden('#btn-connect'), true);
    assert.equal(await page.isHidden('#btn-disconnect'), false);
    await goTab('control');

    const body = await page.bodyText();
    const html = await page.evaluate('document.documentElement.outerHTML');
    const logsText = (await page.snapshot()).logs.map((entry) => entry.text).join('\n');
    for (const secret of [password, wrongPassword]) {
      assert.equal(body.includes(secret), false, '页面可见文本不得包含密码');
      assert.equal(html.includes(secret), false, '页面 HTML 不得包含密码');
      assert.equal(logsText.includes(secret), false, '日志不得包含密码');
    }
    assert.equal(await page.storageGet('rpb.panel.pending.v1'), null);
    await screenshot('02-connected.png', { fullPage: true });
  });

  await step('点按：单个 UUID、exp=now+30、QoS 1 不保留；accepted 后仍锁定，done 后解锁且不重发', async () => {
    const before = broker.clientPublishes.length;
    const clickedAt = Date.now();
    await page.click('#btn-tap');
    const pub = await waitForCmdPublish(before);
    const receivedAt = Date.now();
    assert.equal(pub.retain, false, 'cmd 不得保留');
    assert.equal(pub.qos, 1);
    assert.deepEqual(Object.keys(pub.json), ['v', 'id', 'action', 'exp']);
    assert.equal(pub.json.v, 1);
    assert.equal(pub.json.action, 'tap');
    assert.match(pub.json.id, UUID_RE);
    assert.ok(pub.json.exp >= Math.floor(clickedAt / 1000) + 29 && pub.json.exp <= Math.floor(receivedAt / 1000) + 31, 'exp 必须约为当前 Unix 秒 + 30');
    ids.push(pub.json.id);

    let snap = await page.snapshot();
    assert.ok(snap.pending, '发送后应立即存在 pending');
    assert.equal(snap.pending.id, pub.json.id);
    assert.equal(snap.pending.kind, 'cmd');
    assert.equal(snap.pending.action, 'tap');
    assert.ok(['publishing', 'waiting_accept'].includes(snap.pending.stage), snap.pending.stage);
    assert.equal(snap.flags.canTap, false);
    assert.equal(snap.flags.canEdit, false);
    assert.equal(await page.isDisabled('#btn-tap'), true);
    assert.equal(await page.isDisabled('#btn-force-off'), true);
    assert.equal(await page.isDisabled('#cfg-rest'), true);
    assert.equal(await page.isHidden('#pending-card'), false);
    assert.match(await page.text('#pending-title'), /操作进行中/);
    assert.equal(await page.text('#pending-id'), pub.json.id);
    const storedPending = JSON.parse(await page.storageGet('rpb.panel.pending.v1'));
    assert.equal(storedPending.id, pub.json.id);
    assert.equal(storedPending.payload.exp, pub.json.exp);

    await sleep(150);
    assert.equal(broker.clientPublishes.length, before + 1, '未收到结果前不得重发');

    sendEvent(pub.json.id, 'accepted');
    snap = await page.waitForSnapshot((s) => s.pending && s.pending.stage === 'accepted', { label: 'accepted 状态' });
    assert.equal(snap.flags.canTap, false, 'accepted 后仍需等待 done/rejected/unknown');
    assert.equal(await page.isDisabled('#btn-tap'), true);
    assert.equal(await page.isDisabled('#cfg-rest'), true);
    assert.equal(snap.pending.id, pub.json.id);
    await screenshot('03-pending.png', { fullPage: false });

    sendEvent(pub.json.id, 'done');
    snap = await page.waitForSnapshot(
      (s) => s.pending === null && s.lastResult && s.lastResult.status === 'done' && s.lastResult.id === pub.json.id,
      { label: 'done 结果' }
    );
    assert.equal(await page.storageGet('rpb.panel.pending.v1'), null);
    assert.equal(await page.isHidden('#pending-card'), true);
    assert.equal(await page.isHidden('#unresolved-card'), true);
    assert.equal(snap.flags.canTap, true);
    assert.equal(snap.flags.canEdit, true);
    assert.equal(await page.isDisabled('#btn-tap'), false);
    assert.equal(await page.isDisabled('#cfg-rest'), false);
    assert.match(snap.ui.resultTitle, /点按指令已完成/);
    assert.match(snap.ui.resultDetail, /不代表电脑的开机或关机状态/);
    await sleep(300);
    assert.equal(broker.clientPublishes.length, before + 1, 'done 后不得自动重发');
    assert.equal(clientPublishCount(cmdTopic), 1);
    assert.equal(clientPublishCount(configSetTopic), 0);
  });

  await step('rejected：明确结束、显示原因、解除锁定；新操作使用新 ID', async () => {
    const before = broker.clientPublishes.length;
    const previousId = ids[ids.length - 1];
    await page.click('#btn-tap');
    const pub = await waitForCmdPublish(before);
    assert.notEqual(pub.json.id, previousId, '每次操作必须生成新的 UUID');
    ids.push(pub.json.id);
    sendEvent(pub.json.id, 'accepted');
    await page.waitForSnapshot((s) => s.pending && s.pending.stage === 'accepted', { label: 'accepted' });
    sendEvent(pub.json.id, 'rejected', 'busy');
    const snap = await page.waitForSnapshot(
      (s) => s.pending === null && s.lastResult && s.lastResult.status === 'rejected' && s.lastResult.id === pub.json.id,
      { label: 'rejected 结果' }
    );
    assert.equal(snap.lastResult.reason, 'busy');
    assert.match(snap.ui.resultTitle, /点按电源键被设备拒绝/);
    assert.match(snap.ui.resultDetail, /设备忙（busy）/);
    assert.equal(await page.isHidden('#unresolved-card'), true, 'rejected 是明确结果，不应进入结果未知锁定');
    assert.equal(snap.flags.canTap, true);
    assert.equal(snap.flags.canEdit, true);
    assert.equal(await page.storageGet('rpb.panel.pending.v1'), null);
    await sleep(250);
    assert.equal(broker.clientPublishes.length, before + 1);
  });

  await step('强制关机：按钮仅在启用时显示；取消不发送，二次确认后发送 force_off 并等待 done', async () => {
    assert.equal(await page.isHidden('#btn-force-off'), false);
    const before = broker.clientPublishes.length;
    await page.click('#btn-force-off');
    assert.equal(await dialogOpen(), true);
    assert.match(await page.text('#dialog-title'), /确认强制关机/);
    const dialogText = await page.text('#dialog-body');
    assert.match(dialogText, /长按电源键约 4 秒/);
    assert.match(dialogText, /不是电脑状态开关/);
    await page.click('#dialog-cancel');
    assert.equal(await dialogOpen(), false);
    assert.equal(broker.clientPublishes.length, before, '取消确认不得发送');
    assert.equal((await page.snapshot()).pending, null);

    await page.click('#btn-force-off');
    await page.click('#dialog-confirm');
    const pub = await waitForCmdPublish(before);
    assert.equal(pub.retain, false);
    assert.equal(pub.qos, 1);
    assert.deepEqual(Object.keys(pub.json), ['v', 'id', 'action', 'exp']);
    assert.equal(pub.json.action, 'force_off');
    assert.match(pub.json.id, UUID_RE);
    ids.push(pub.json.id);
    let snap = await page.snapshot();
    assert.equal(snap.pending.id, pub.json.id);
    assert.equal(snap.flags.canTap, false);
    assert.equal(await page.isDisabled('#btn-force-off'), true);
    sendEvent(pub.json.id, 'accepted');
    await page.waitForSnapshot((s) => s.pending && s.pending.stage === 'accepted');
    sendEvent(pub.json.id, 'done');
    snap = await page.waitForSnapshot(
      (s) => s.pending === null && s.lastResult && s.lastResult.status === 'done' && s.lastResult.id === pub.json.id
    );
    assert.match(snap.ui.resultTitle, /强制关机指令已完成/);
    assert.equal(snap.flags.canTap, true);
    await sleep(250);
    assert.equal(broker.clientPublishes.length, before + 1);
  });

  await step('unknown：显示“结果未知，请先检查电脑”、持久化 pending、停止连接且不自动重连/重发；重连与迟到 done 均不解除锁定；人工确认后才恢复', async () => {
    const before = broker.clientPublishes.length;
    const connectsBefore = broker.connectLog.length;
    await page.click('#btn-tap');
    const pub = await waitForCmdPublish(before);
    const id = pub.json.id;
    ids.push(id);
    sendEvent(id, 'accepted');
    await page.waitForSnapshot((s) => s.pending && s.pending.stage === 'accepted', { label: 'accepted' });
    sendEvent(id, 'unknown', 'busy');
    let snap = await page.waitForSnapshot((s) => s.flags.unresolved === true, { label: 'unknown 锁定' });
    assert.equal(snap.pending.id, id);
    assert.equal(snap.pending.stage, 'unresolved');
    assert.equal(snap.pending.unresolvedReason, 'unknown_event');
    assert.equal(snap.pending.deviceReason, 'busy');
    assert.equal(await page.text('#unresolved-title'), '结果未知，请先检查电脑');
    assert.equal(await page.isHidden('#unresolved-card'), false);
    assert.equal(await page.isHidden('#pending-card'), true);
    assert.equal(snap.connection, 'disconnected');
    assert.equal(snap.flags.canTap, false);
    assert.equal(snap.flags.canEdit, false);
    assert.equal(await page.isDisabled('#btn-tap'), true);
    assert.equal(await page.isDisabled('#btn-force-off'), true);
    assert.equal(await page.isDisabled('#cfg-rest'), true);
    assert.match(snap.ui.resultTitle, /结果未知，请先检查电脑/);
    assert.match(snap.ui.resultDetail, /设备忙/);
    const stored = JSON.parse(await page.storageGet('rpb.panel.pending.v1'));
    assert.equal(stored.id, id);
    assert.equal(stored.stage, 'unresolved');
    assert.equal(stored.unresolvedReason, 'unknown_event');
    await screenshot('04-unresolved.png', { fullPage: false });

    await sleep(900);
    assert.equal((await page.snapshot()).connection, 'disconnected', '未决后不得自动重连');
    assert.equal(broker.connectLog.length, connectsBefore, '未决后不得自动重连');
    assert.equal(broker.clientPublishes.length, before + 1, '未决后不得自动重发');
    await page.click('#btn-tap', { allowDisabled: true });
    await sleep(150);
    assert.equal(broker.clientPublishes.length, before + 1, '禁用按钮点击不得发送');

    // Allow reconnecting to inspect state, but the gate must stay.
    await page.click('#btn-connect');
    snap = await waitReadyConnected('未决期间重新连接');
    assert.equal(broker.connectLog.length, connectsBefore + 1);
    assert.equal(snap.flags.unresolved, true);
    assert.equal(snap.flags.canTap, false);
    assert.equal(await page.isHidden('#unresolved-card'), false);
    assert.match(await page.text('#unresolved-conn'), /已重新连接/);
    await sleep(400);
    assert.equal(broker.clientPublishes.length, before + 1, '重连不得重发未决操作');

    // A late done event must NOT auto-clear the gate.
    sendEvent(id, 'done');
    snap = await page.waitForSnapshot((s) => s.pending && s.pending.lateEvent && s.pending.lateEvent.stage === 'done', { label: '迟到事件' });
    assert.equal(snap.flags.unresolved, true);
    assert.equal(snap.flags.canTap, false);
    assert.equal(await page.isHidden('#unresolved-card'), false);
    assert.match(await page.text('#unresolved-late'), /done/);
    assert.equal(broker.clientPublishes.length, before + 1, '迟到事件不得触发新操作');
    await screenshot('05-unresolved-returned.png', { fullPage: false });

    // Cancel first, then confirm.
    await page.click('#btn-confirm-unresolved');
    assert.equal(await dialogOpen(), true);
    assert.match(await page.text('#dialog-title'), /确认已检查电脑/);
    assert.match(await page.text('#dialog-body'), /不会重发指令/);
    await page.click('#dialog-cancel');
    assert.equal(await dialogOpen(), false);
    assert.equal((await page.snapshot()).flags.unresolved, true, '取消确认后仍锁定');
    await page.click('#btn-confirm-unresolved');
    await page.click('#dialog-confirm');
    snap = await page.waitForSnapshot(
      (s) => s.pending === null && s.lastResult && s.lastResult.status === 'acknowledged' && s.flags.unresolved === false,
      { label: '人工确认后恢复' }
    );
    assert.equal(await page.isHidden('#unresolved-card'), true);
    assert.equal(await page.storageGet('rpb.panel.pending.v1'), null);
    assert.match(snap.ui.resultTitle, /已人工确认结束未决操作/);
    assert.equal(snap.flags.canTap, true);
    assert.equal(snap.flags.canEdit, true);
    await sleep(250);
    assert.equal(broker.clientPublishes.length, before + 1, '人工确认不得发送任何指令');
  });

  await step('未保存草稿 vs 新设备配置：不静默覆盖；可载入设备配置或保留草稿；保存前不发送', async () => {
    const before = broker.clientPublishes.length;
    await goTab('calibration');
    await page.setValue('#cfg-tap', '777');
    let snap = await page.waitForSnapshot((s) => s.draft && s.draft.values.tap_hold_ms === '777');
    assert.equal(snap.config.rev, 4);
    assert.equal(snap.flags.canSave, true);
    assert.equal(await page.isHidden('#config-dirty-tag'), false);
    assert.equal(await page.value('#cfg-long'), '4000');

    setConfig({ rev: 5, tap_hold_ms: 300, long_hold_ms: 5000 });
    snap = await page.waitForSnapshot((s) => s.config && s.config.rev === 5 && s.draft && s.draft.conflict === true, { label: '草稿冲突' });
    assert.equal(await page.value('#cfg-tap'), '777', '草稿输入不得被静默覆盖');
    assert.equal(await page.value('#cfg-long'), '4000', '草稿中的长按值不得被静默覆盖');
    assert.equal(await page.value('#cfg-rest'), '90');
    assert.equal(await page.value('#cfg-press'), '110');
    assert.equal(await page.isHidden('#conflict-box'), false);
    assert.match(await page.text('#conflict-text'), /rev 5/);
    assert.match(await page.text('#conflict-text'), /rev 4/);
    assert.match(await page.text('#config-current'), /rev 5/);
    assert.match(await page.text('#config-current'), /300 ms/);
    assert.equal(snap.flags.canSave, false);
    assert.equal(await page.isDisabled('#btn-save-config'), true);
    assert.equal(await page.isHidden('#config-dirty-tag'), false);
    assert.match(await page.text('#config-dirty-tag'), /冲突/);
    await screenshot('06-draft-conflict.png', { fullPage: true });

    // Load device config (discard draft).
    await page.click('#btn-load-device');
    assert.equal(await dialogOpen(), true);
    await page.click('#dialog-confirm');
    snap = await page.waitForSnapshot((s) => s.draft === null && s.config.rev === 5);
    assert.equal(await page.value('#cfg-tap'), '300');
    assert.equal(await page.value('#cfg-long'), '5000');
    assert.equal(await page.isHidden('#conflict-box'), true);
    assert.equal(await page.isDisabled('#btn-save-config'), true);

    // Another conflict; keep draft explicitly.
    await page.setValue('#cfg-tap', '888');
    setConfig({ rev: 6, tap_hold_ms: 350, long_hold_ms: 4500 });
    snap = await page.waitForSnapshot((s) => s.config.rev === 6 && s.draft && s.draft.conflict === true);
    assert.equal(await page.value('#cfg-tap'), '888');
    await page.click('#btn-keep-draft');
    assert.equal(await dialogOpen(), true);
    assert.match(await page.text('#dialog-title'), /保留草稿并覆盖/);
    assert.match(await page.text('#dialog-body'), /rev 6/);
    await page.click('#dialog-confirm');
    snap = await page.waitForSnapshot((s) => s.draft && s.draft.conflict === false && s.draft.baseRev === 6);
    assert.equal(await page.isHidden('#conflict-box'), true);
    assert.equal(snap.flags.canSave, true);
    assert.equal(await page.value('#cfg-tap'), '888');

    // Discard the explicit draft.
    await page.click('#btn-discard-draft');
    assert.equal(await dialogOpen(), true);
    await page.click('#dialog-confirm');
    snap = await page.waitForSnapshot((s) => s.draft === null);
    assert.equal(await page.value('#cfg-tap'), '350');
    assert.equal(await page.value('#cfg-long'), '4500');
    assert.equal(await page.isDisabled('#btn-save-config'), true);
    assert.equal(broker.clientPublishes.length, before, '草稿操作不应发送 config/set');
  });

  await step('校准控件：滑块与数字同步、−/+ 微调、实时摘要/行程差与校验联动，全程不发送', async () => {
    const before = broker.clientPublishes.length;
    let snap = await page.snapshot();
    assert.equal(snap.activeTab, 'calibration');
    assert.equal(snap.draft, null);
    assert.equal(await page.value('#slider-rest'), '90');
    assert.equal(await page.value('#slider-press'), '110');
    assert.equal(await page.value('#slider-tap'), '350');
    assert.equal(await page.value('#slider-long'), '4500');

    // Range -> number input and live summary/travel difference.
    await page.setRange('#slider-rest', '91.5');
    snap = await page.waitForSnapshot((s) => s.draft && s.draft.values.rest_deg === '91.5');
    assert.equal(await page.value('#cfg-rest'), '91.5');
    assert.equal(await page.value('#slider-rest'), '91.5');
    assert.equal(snap.flags.canSave, true);
    assert.equal(await page.text('#live-rest'), '91.5°');
    assert.equal(await page.text('#live-diff'), '18.5°');
    assert.equal(await page.text('#travel-diff'), '18.5°');
    assert.equal(await page.text('#travel-diff-state'), '合格');

    // Stepper buttons: ±0.5° for angles, with slider and number kept in sync.
    await page.click('#btn-rest-inc');
    snap = await page.waitForSnapshot((s) => s.draft && s.draft.values.rest_deg === '92');
    assert.equal(await page.value('#cfg-rest'), '92');
    assert.equal(await page.value('#slider-rest'), '92');
    await page.click('#btn-rest-dec');
    await page.click('#btn-rest-dec');
    snap = await page.waitForSnapshot((s) => s.draft && s.draft.values.rest_deg === '91');
    assert.equal(await page.value('#cfg-rest'), '91');
    assert.equal(await page.value('#slider-rest'), '91');

    // Number -> range sync.
    await page.setValue('#cfg-press', '120.5');
    snap = await page.waitForSnapshot((s) => s.draft && s.draft.values.press_deg === '120.5');
    assert.equal(await page.value('#slider-press'), '120.5');
    assert.equal(await page.text('#live-diff'), '29.5°');

    // Typing an out-of-range angle clamps the slider while the number keeps the
    // raw value, shows the validation error and disables saving.
    await page.setValue('#cfg-rest', '200.5');
    snap = await page.waitForSnapshot((s) => s.draft && s.draft.values.rest_deg === '200.5');
    assert.equal(await page.value('#slider-rest'), '180');
    assert.equal(await page.isHidden('#err-rest'), false);
    assert.match(await page.text('#err-rest'), /0–180/);
    assert.equal(snap.flags.canSave, false);
    assert.equal(await page.isDisabled('#btn-save-config'), true);

    // Tap-hold slider / stepper (±10 ms).
    await page.setRange('#slider-tap', '1000');
    snap = await page.waitForSnapshot((s) => s.draft && s.draft.values.tap_hold_ms === '1000');
    assert.equal(await page.value('#cfg-tap'), '1000');
    assert.equal(await page.value('#slider-tap'), '1000');
    assert.equal(await page.text('#live-tap'), '1000 ms');
    await page.click('#btn-tap-inc');
    snap = await page.waitForSnapshot((s) => s.draft && s.draft.values.tap_hold_ms === '1010');
    assert.equal(await page.value('#cfg-tap'), '1010');
    assert.equal(await page.value('#slider-tap'), '1010');
    await page.click('#btn-tap-dec');

    // Optional long-hold slider / stepper (visible & editable once calibrated + force-off enabled).
    assert.equal(await page.isHidden('#field-long'), false);
    await page.setRange('#slider-long', '5000');
    snap = await page.waitForSnapshot((s) => s.draft && s.draft.values.long_hold_ms === '5000');
    assert.equal(await page.value('#cfg-long'), '5000');
    assert.equal(await page.value('#slider-long'), '5000');
    await page.click('#btn-long-inc');
    await page.waitForSnapshot((s) => s.draft && s.draft.values.long_hold_ms === '5100');
    assert.equal(await page.value('#cfg-long'), '5100');

    // Angle separation warning is reflected in the live metric too.
    await page.setValue('#cfg-rest', '100');
    await page.setValue('#cfg-press', '100.5');
    snap = await page.waitForSnapshot((s) => s.draft && s.draft.values.press_deg === '100.5');
    assert.match(await page.text('#err-rest'), /至少相差 1\.0°/);
    assert.equal(await page.text('#travel-diff-state'), '需 ≥ 1.0°');
    assert.equal(snap.flags.canSave, false);
    assert.equal(broker.clientPublishes.length, before, '滑块/微调/校验过程不得发送 config/set');

    // Discard draft; sliders, numbers and summary return to the device config.
    await page.click('#btn-discard-draft');
    assert.equal(await dialogOpen(), true);
    await page.click('#dialog-confirm');
    snap = await page.waitForSnapshot((s) => s.draft === null);
    assert.equal(await page.value('#cfg-rest'), '90');
    assert.equal(await page.value('#cfg-press'), '110');
    assert.equal(await page.value('#cfg-tap'), '350');
    assert.equal(await page.value('#cfg-long'), '4500');
    assert.equal(await page.value('#slider-rest'), '90');
    assert.equal(await page.value('#slider-press'), '110');
    assert.equal(await page.value('#slider-tap'), '350');
    assert.equal(await page.value('#slider-long'), '4500');
    assert.equal(await page.text('#live-diff'), '20.0°');
  });

  await step('参数校验：范围、0.5° 步进、角度间距、整数与长按范围均在页面说明且不发送', async () => {
    const before = broker.clientPublishes.length;

    await page.setValue('#cfg-rest', '200');
    let snap = await page.waitForSnapshot((s) => s.draft && s.draft.values.rest_deg === '200');
    assert.equal(await page.isHidden('#err-rest'), false);
    assert.match(await page.text('#err-rest'), /0–180/);
    assert.equal(snap.flags.canSave, false);
    assert.equal(await page.isDisabled('#btn-save-config'), true);
    assert.match(await page.text('#config-summary-error'), /校验未通过|静止角度/);

    await page.setValue('#cfg-rest', '90.25');
    snap = await page.snapshot();
    assert.match(await page.text('#err-rest'), /0\.5°/);
    assert.equal(snap.flags.canSave, false);

    await page.setValue('#cfg-rest', '100');
    await page.setValue('#cfg-press', '100.5');
    snap = await page.snapshot();
    assert.match(await page.text('#err-rest'), /至少相差 1\.0°/);
    assert.match(await page.text('#err-press'), /至少相差 1\.0°/);
    assert.match(await page.text('#config-summary-error'), /至少相差 1\.0°/);
    assert.equal(snap.flags.canSave, false);

    await page.setValue('#cfg-rest', '90');
    await page.setValue('#cfg-press', '110');
    await page.setValue('#cfg-tap', '49');
    snap = await page.snapshot();
    assert.match(await page.text('#err-tap'), /50–2000/);
    assert.equal(snap.flags.canSave, false);
    assert.equal(await page.isDisabled('#btn-save-config'), true);

    await page.setValue('#cfg-tap', '250.5');
    snap = await page.snapshot();
    assert.match(await page.text('#err-tap'), /整数/);
    assert.equal(snap.flags.canSave, false);

    await page.setValue('#cfg-long', '3000');
    snap = await page.snapshot();
    assert.match(await page.text('#err-long'), /4000–10000/);
    assert.equal(snap.flags.canSave, false);

    // Valid values with a rest-angle change.
    await page.setValue('#cfg-rest', '95');
    await page.setValue('#cfg-press', '110');
    await page.setValue('#cfg-tap', '500');
    await page.setValue('#cfg-long', '4500');
    snap = await page.waitForSnapshot((s) => s.flags.canSave === true);
    for (const selector of ['#err-rest', '#err-press', '#err-tap', '#err-long', '#config-summary-error']) {
      assert.equal(await page.isHidden(selector), true, selector);
    }
    assert.equal(await page.isDisabled('#btn-save-config'), false);
    assert.equal(broker.clientPublishes.length, before, '输入/校验过程不得发送');
    await screenshot('07-validation-ok.png', { fullPage: true });
  });

  await step('修改静止角度需二次确认；确认后发送完整 config/set（base_rev、exp、UUID），accepted→新配置→done 后更新', async () => {
    const before = broker.clientPublishes.length;
    await page.click('#btn-save-config');
    assert.equal(await dialogOpen(), true);
    assert.match(await page.text('#dialog-title'), /确认修改静止角度/);
    const dialogText = await page.text('#dialog-body');
    assert.match(dialogText, /90°/);
    assert.match(dialogText, /95°/);
    await screenshot('08-rest-confirm.png', { fullPage: true });
    await page.click('#dialog-cancel');
    assert.equal(await dialogOpen(), false);
    assert.equal(broker.clientPublishes.length, before, '取消二次确认不得发送');
    assert.equal((await page.snapshot()).draft.values.rest_deg, '95');
    assert.equal((await page.snapshot()).pending, null);

    await page.click('#btn-save-config');
    assert.equal(await dialogOpen(), true);
    await page.click('#dialog-confirm');
    const pub = await waitForConfigPublish(before);
    assert.equal(pub.retain, false, 'config/set 不得保留');
    assert.equal(pub.qos, 1);
    assert.deepEqual(Object.keys(pub.json), ['v', 'id', 'exp', 'base_rev', 'rest_deg', 'press_deg', 'tap_hold_ms', 'long_hold_ms']);
    assert.equal(pub.json.v, 1);
    assert.equal(pub.json.base_rev, 6);
    assert.equal(pub.json.rest_deg, 95);
    assert.equal(pub.json.press_deg, 110);
    assert.equal(pub.json.tap_hold_ms, 500);
    assert.equal(pub.json.long_hold_ms, 4500);
    assert.match(pub.json.id, UUID_RE);
    assert.ok(!ids.includes(pub.json.id), '参数保存必须生成新的 UUID');
    ids.push(pub.json.id);
    const nowSec = Math.floor(Date.now() / 1000);
    assert.ok(pub.json.exp >= nowSec + 28 && pub.json.exp <= nowSec + 32, 'exp 约为当前 Unix 秒 + 30');

    let snap = await page.snapshot();
    assert.ok(snap.pending);
    assert.equal(snap.pending.kind, 'config');
    assert.equal(snap.pending.id, pub.json.id);
    assert.equal(snap.pending.stage === 'publishing' || snap.pending.stage === 'waiting_accept', true);
    assert.equal(snap.pending.payload.base_rev, 6);
    assert.equal(snap.draft, null);
    assert.equal(snap.flags.canTap, false, '未决参数保存期间禁用动作');
    assert.equal(snap.flags.canEdit, false);
    assert.equal(await page.isDisabled('#btn-tap'), true);
    assert.equal(await page.isDisabled('#btn-force-off'), true);
    assert.equal(await page.isDisabled('#cfg-rest'), true);
    assert.equal(await page.isDisabled('#btn-save-config'), true);
    assert.equal(await page.isDisabled('#btn-discard-draft'), true);

    sendEvent(pub.json.id, 'accepted');
    await page.waitForSnapshot((s) => s.pending && s.pending.stage === 'accepted', { label: '配置 accepted' });
    currentConfig = { v: 1, rev: 7, rest_deg: 95, press_deg: 110, tap_hold_ms: 500, long_hold_ms: 4500 };
    broker.publish(configTopic, currentConfig, { retain: true });
    await page.waitForSnapshot((s) => s.config && s.config.rev === 7);
    snap = await page.snapshot();
    assert.equal(snap.pending.kind, 'config', '结果返回前仍锁定');
    assert.equal(await page.isDisabled('#cfg-rest'), true);
    assert.ok(!snap.lastResult || snap.lastResult.id !== pub.json.id, '尚未收到该配置操作的最终结果；最近结果仍显示上一次结果');
    sendEvent(pub.json.id, 'done');
    snap = await page.waitForSnapshot(
      (s) => s.pending === null && s.lastResult && s.lastResult.status === 'done' && s.lastResult.kind === 'config' && s.lastResult.id === pub.json.id,
      { label: '配置 done' }
    );
    assert.match(snap.ui.resultTitle, /参数已保存并应用/);
    assert.equal(snap.syncWaiting, false);
    assert.equal(snap.flags.canTap, true);
    assert.equal(snap.flags.canEdit, true);
    assert.equal(snap.flags.canSave, false);
    assert.equal(await page.value('#cfg-rest'), '95');
    assert.equal(await page.value('#cfg-press'), '110');
    assert.equal(await page.value('#cfg-tap'), '500');
    assert.equal(await page.value('#cfg-long'), '4500');
    assert.equal(await page.isHidden('#config-dirty-tag'), true);
    assert.equal(await page.isDisabled('#btn-save-config'), true);
    assert.equal(await page.storageGet('rpb.panel.pending.v1'), null);
    await sleep(250);
    assert.equal(broker.clientPublishes.length, before + 1);
  });

  await step('config/set 被 rejected：明确结束、恢复草稿可重试，不进入结果未知锁定，也不自动重发', async () => {
    const before = broker.clientPublishes.length;
    await page.setValue('#cfg-tap', '600');
    assert.equal((await page.snapshot()).flags.canSave, true);
    await page.click('#btn-save-config');
    assert.equal(await dialogOpen(), false, '仅改点按保持时间不需要静止角度确认');
    const pub = await waitForConfigPublish(before);
    assert.equal(pub.retain, false);
    assert.equal(pub.json.base_rev, 7);
    assert.equal(pub.json.rest_deg, 95);
    assert.equal(pub.json.tap_hold_ms, 600);
    assert.equal(pub.json.long_hold_ms, 4500);
    assert.match(pub.json.id, UUID_RE);
    ids.push(pub.json.id);
    sendEvent(pub.json.id, 'accepted');
    await page.waitForSnapshot((s) => s.pending && s.pending.stage === 'accepted');
    sendEvent(pub.json.id, 'rejected', 'stale_revision');
    const snap = await page.waitForSnapshot(
      (s) => s.pending === null && s.lastResult && s.lastResult.status === 'rejected' && s.lastResult.kind === 'config' && s.lastResult.id === pub.json.id,
      { label: '配置 rejected' }
    );
    assert.equal(snap.lastResult.reason, 'stale_revision');
    assert.match(snap.ui.resultTitle, /参数保存被设备拒绝/);
    assert.match(snap.ui.resultDetail, /配置版本与设备不一致/);
    assert.equal(await page.isHidden('#unresolved-card'), true);
    assert.ok(snap.draft);
    assert.equal(snap.draft.values.tap_hold_ms, '600');
    assert.equal(snap.draft.baseRev, 7);
    assert.equal(snap.draft.conflict, false);
    assert.equal(await page.value('#cfg-tap'), '600');
    assert.equal(snap.flags.canEdit, true);
    assert.equal(snap.flags.canSave, true);
    assert.equal(await page.isDisabled('#btn-save-config'), false);
    assert.equal(await page.storageGet('rpb.panel.pending.v1'), null);

    await page.click('#btn-discard-draft');
    assert.equal(await dialogOpen(), true);
    await page.click('#dialog-confirm');
    await page.waitForSnapshot((s) => s.draft === null);
    assert.equal(await page.value('#cfg-tap'), '500');
    assert.equal((await page.snapshot()).flags.canSave, false);
    await sleep(250);
    assert.equal(broker.clientPublishes.length, before + 1, 'rejected 后不得自动重试');
  });

  await step('发布阶段断线：立即标记结果未知并停止连接；不自动重连/重发；人工确认并手动重连', async () => {
    const before = broker.clientPublishes.length;
    const connectsBefore = broker.connectLog.length;
    await goTab('control');
    broker.failNextPublish = 'drop';
    await page.click('#btn-tap');
    const pub = await waitForCmdPublish(before);
    ids.push(pub.json.id);
    const snap = await page.waitForSnapshot((s) => s.flags.unresolved === true, { label: '发布失败/断线锁定', timeout: 5000 });
    assert.ok(['publish_failed', 'connection_lost'].includes(snap.pending.unresolvedReason), snap.pending.unresolvedReason);
    assert.equal(await page.text('#unresolved-title'), '结果未知，请先检查电脑');
    assert.equal(snap.connection, 'disconnected');
    assert.equal(snap.flags.canTap, false);
    assert.equal(snap.flags.canEdit, false);
    assert.equal(await page.isDisabled('#btn-tap'), true);
    assert.equal(await page.isDisabled('#cfg-rest'), true);
    assert.equal(await page.storageGet('rpb.panel.pending.v1') !== null, true);
    await sleep(700);
    assert.equal(broker.connectLog.length, connectsBefore, '断线后不得自动重连');
    assert.equal(broker.clientPublishes.length, before + 1, '断线后不得自动重发');
    await page.click('#btn-confirm-unresolved');
    await page.click('#dialog-confirm');
    await page.waitForSnapshot((s) => s.pending === null && s.lastResult && s.lastResult.status === 'acknowledged' && s.flags.unresolved === false);
    assert.equal(await page.isHidden('#unresolved-card'), true);
    assert.equal(broker.clientPublishes.length, before + 1, '确认不得发送');
    await goTab('connection');
    await page.click('#btn-connect');
    await waitReadyConnected('发布失败确认后重连');
    await page.waitForSnapshot((s) => s.activeTab === 'control', { label: '重连后回到控制页' });
    assert.equal(broker.connectLog.length, connectsBefore + 1);
    assert.equal(broker.clientPublishes.length, before + 1, '重连不得补发旧操作');
    assert.equal((await page.snapshot()).flags.canTap, true);
    await screenshot('09-after-publish-failure-reconnect.png', { fullPage: false });
  });

  await step('等待 accepted 超时：结果未知并停止连接，持久化未决记录；不自动重发；确认重连后可继续', async () => {
    const before = broker.clientPublishes.length;
    const connectsBefore = broker.connectLog.length;
    await goTab('control');
    await page.click('#btn-tap');
    const pub = await waitForCmdPublish(before);
    ids.push(pub.json.id);
    const snap = await page.waitForSnapshot((s) => s.flags.unresolved === true, { label: 'accepted 超时', timeout: 5000 });
    assert.equal(snap.pending.unresolvedReason, 'accept_timeout');
    assert.equal(await page.text('#unresolved-title'), '结果未知，请先检查电脑');
    assert.match(await page.text('#unresolved-desc'), /没有在限定时间内确认接受/);
    assert.equal(snap.connection, 'disconnected');
    assert.equal(snap.flags.canTap, false);
    assert.equal(await page.isHidden('#unresolved-card'), false);
    const stored = JSON.parse(await page.storageGet('rpb.panel.pending.v1'));
    assert.equal(stored.id, pub.json.id);
    assert.equal(stored.unresolvedReason, 'accept_timeout');
    await sleep(500);
    assert.equal(broker.clientPublishes.length, before + 1, '超时后不得重发或换 ID 重试');
    assert.equal(broker.connectLog.length, connectsBefore, '超时后不得自动重连');
    await page.click('#btn-confirm-unresolved');
    await page.click('#dialog-confirm');
    await page.waitForSnapshot((s) => s.pending === null && s.flags.unresolved === false);
    await goTab('connection');
    await page.click('#btn-connect');
    await waitReadyConnected('accepted 超时确认后重连');
    await page.waitForSnapshot((s) => s.activeTab === 'control', { label: '超时确认重连后回到控制页' });
    assert.equal(broker.clientPublishes.length, before + 1);
    assert.equal((await page.snapshot()).flags.canTap, true);
  });

  await step('accepted 后等待最终结果超时：结果未知、停止连接、不自动换 ID 重发；确认重连', async () => {
    const before = broker.clientPublishes.length;
    await goTab('control');
    await page.click('#btn-tap');
    const pub = await waitForCmdPublish(before);
    ids.push(pub.json.id);
    sendEvent(pub.json.id, 'accepted');
    await page.waitForSnapshot((s) => s.pending && s.pending.stage === 'accepted', { label: 'accepted' });
    const snap = await page.waitForSnapshot((s) => s.flags.unresolved === true, { label: 'result 超时', timeout: 6000 });
    assert.equal(snap.pending.unresolvedReason, 'result_timeout');
    assert.equal(await page.text('#unresolved-title'), '结果未知，请先检查电脑');
    assert.match(await page.text('#unresolved-desc'), /没有在限定时间内报告最终结果/);
    assert.equal(snap.connection, 'disconnected');
    assert.equal(snap.flags.canTap, false);
    assert.equal(await page.isHidden('#unresolved-card'), false);
    assert.ok(JSON.parse(await page.storageGet('rpb.panel.pending.v1')).stage === 'unresolved');
    await sleep(500);
    assert.equal(broker.clientPublishes.length, before + 1, '超时后不得重发/换 ID');
    await page.click('#btn-confirm-unresolved');
    await page.click('#dialog-confirm');
    await page.waitForSnapshot((s) => s.pending === null && s.flags.unresolved === false);
    await goTab('connection');
    await page.click('#btn-connect');
    await waitReadyConnected('result 超时确认后重连');
    await page.waitForSnapshot((s) => s.activeTab === 'control', { label: '结果超时确认重连后回到控制页' });
    assert.equal(broker.clientPublishes.length, before + 1);
    assert.equal((await page.snapshot()).flags.canTap, true);
  });

  await step('刷新页面：active pending 持久化 → 重新加载后仍锁定并要求确认；不自动连接、不自动重发；确认后新操作使用新 ID', async () => {
    const before = broker.clientPublishes.length;
    const connectsBefore = broker.connectLog.length;
    await page.click('#btn-tap');
    const pub = await waitForCmdPublish(before);
    const id = pub.json.id;
    ids.push(id);
    sendEvent(id, 'accepted');
    await page.waitForSnapshot((s) => s.pending && s.pending.stage === 'accepted', { label: 'accepted' });
    const storedBefore = JSON.parse(await page.storageGet('rpb.panel.pending.v1'));
    assert.equal(storedBefore.id, id);
    assert.equal(storedBefore.stage, 'accepted');

    await page.reload();
    let snap = await page.waitForSnapshot((s) => s.ready === true, { label: '刷新完成' });
    assert.ok(snap.pending, '刷新后必须恢复未决记录');
    assert.equal(snap.pending.id, id);
    assert.equal(snap.pending.stage, 'unresolved');
    assert.equal(snap.pending.unresolvedReason, 'reload');
    assert.equal(snap.connection, 'disconnected');
    assert.equal(snap.activeTab, 'control', '有保存设置但未连接时应进入控制页');
    assert.equal(await page.isHidden('#control-empty'), true, '有未决锁定时由全局未决卡片占据，普通空状态隐藏');
    assert.equal(snap.hasSettings, true);
    assert.equal(snap.settings.deviceId, deviceId);
    assert.equal(await page.value('#broker-url'), broker.url);
    assert.equal(await page.value('#username'), user);
    assert.equal(await page.value('#password'), password);
    assert.equal(await page.value('#device-id'), deviceId);
    assert.equal(await page.text('#unresolved-title'), '结果未知，请先检查电脑');
    assert.equal(await page.isHidden('#unresolved-card'), false);
    assert.equal(snap.flags.canTap, false);
    assert.equal(snap.flags.canEdit, false);
    assert.equal(await page.isDisabled('#btn-tap'), true);
    assert.equal(await page.isDisabled('#cfg-rest'), true);
    assert.match(snap.ui.resultTitle, /结果未知，请先检查电脑/);
    assert.equal(broker.connectLog.length, connectsBefore, '刷新后不得自动连接');
    await sleep(800);
    assert.equal(broker.clientPublishes.length, before + 1, '刷新后不得自动重发');
    assert.equal(broker.connectLog.length, connectsBefore, '刷新后不得自动连接');

    await goTab('connection');
    await page.click('#btn-connect');
    snap = await waitReadyConnected('刷新后重连');
    await page.waitForSnapshot((s) => s.activeTab === 'control', { label: '刷新后重连回到控制页' });
    assert.equal(broker.connectLog.length, connectsBefore + 1);
    assert.equal(snap.flags.unresolved, true);
    assert.equal(snap.flags.canTap, false);
    assert.equal(await page.isHidden('#unresolved-card'), false);
    await sleep(400);
    assert.equal(broker.clientPublishes.length, before + 1, '重连不得重发旧操作');

    sendEvent(id, 'done');
    snap = await page.waitForSnapshot((s) => s.pending && s.pending.lateEvent && s.pending.lateEvent.stage === 'done', { label: '刷新后的迟到事件' });
    assert.equal(snap.flags.unresolved, true, '刷新后即使收到 done，也必须先人工确认');
    assert.equal(await page.isHidden('#unresolved-card'), false);
    assert.equal(broker.clientPublishes.length, before + 1);

    await page.click('#btn-confirm-unresolved');
    await page.click('#dialog-confirm');
    snap = await page.waitForSnapshot(
      (s) => s.pending === null && s.lastResult && s.lastResult.status === 'acknowledged' && s.flags.unresolved === false
    );
    assert.equal(await page.storageGet('rpb.panel.pending.v1'), null);
    assert.equal(snap.flags.canTap, true);
    assert.equal(broker.clientPublishes.length, before + 1);

    // Saved settings + not connected + no pending: reload lands on 控制 and
    // shows the "去连接" empty state; reconnecting must not replay the old op.
    await page.reload();
    snap = await page.waitForSnapshot((s) => s.ready === true, { label: '无未决时刷新完成' });
    assert.equal(snap.activeTab, 'control', '有保存设置但未连接时仍进入控制页');
    assert.equal(snap.connection, 'disconnected');
    assert.equal(snap.hasSettings, true);
    assert.equal(snap.pending, null);
    assert.equal(await page.isHidden('#unresolved-card'), true);
    assert.equal(await page.isHidden('#control-empty'), false, '有保存设置但未连接时控制页显示去连接空状态');
    assert.equal(await page.text('#control-empty-title'), '尚未连接设备');
    assert.equal(await page.isHidden('#btn-go-connect'), false);
    await page.click('#btn-go-connect');
    await page.waitForSnapshot((s) => s.activeTab === 'connection', { label: '控制页空状态去连接' });
    await page.click('#btn-connect');
    await waitReadyConnected('无未决时刷新后重连');
    await page.waitForSnapshot((s) => s.activeTab === 'control', { label: '无未决时刷新重连回到控制页' });
    assert.equal(broker.clientPublishes.length, before + 1, '刷新/重连不得重发已确认的旧操作');

    await page.click('#btn-tap');
    const pub2 = await waitForCmdPublish(before + 1);
    assert.notEqual(pub2.json.id, id, '确认后的新操作必须使用新的 UUID');
    ids.push(pub2.json.id);
    sendEvent(pub2.json.id, 'accepted');
    await page.waitForSnapshot((s) => s.pending && s.pending.stage === 'accepted');
    sendEvent(pub2.json.id, 'done');
    await page.waitForSnapshot(
      (s) => s.pending === null && s.lastResult && s.lastResult.status === 'done' && s.lastResult.id === pub2.json.id
    );
    assert.equal(broker.clientPublishes.length, before + 2);
  });

  await step('设备状态门控：未就绪/未校准仍禁用动作但允许改参；离线禁用改参；force_off 按钮仅随 force_off_enabled 显示', async () => {
    let snap = await page.snapshot();
    assert.equal(snap.flags.canTap, true);
    assert.equal(snap.activeTab, 'control');
    const before = broker.clientPublishes.length;

    publishState({ ready: false });
    snap = await page.waitForSnapshot((s) => s.deviceState && s.deviceState.ready === false, { label: 'ready=false' });
    assert.equal(await page.text('#stat-ready'), '否');
    assert.equal(snap.flags.canTap, false);
    assert.equal(snap.flags.canForceOff, false);
    // Web calibration: not ready/uncalibrated no longer blocks parameter edits.
    assert.equal(snap.flags.canEdit, true, '未就绪时允许改参（设备可能以 busy/cooldown 拒绝）');
    assert.equal(await page.isDisabled('#btn-tap'), true);
    assert.equal(await page.isDisabled('#btn-force-off'), true);
    assert.equal(await page.isHidden('#control-empty'), false);
    assert.equal(await page.text('#control-empty-title'), '设备暂时未就绪');
    assert.equal(await page.isHidden('#btn-go-connect'), true);
    assert.equal(await page.isHidden('#btn-go-calibrate'), true);
    assert.match(snap.ui.actionHint, /未就绪/);
    await page.click('#btn-tap', { allowDisabled: true });
    await page.click('#btn-force-off', { allowDisabled: true });
    await sleep(200);
    assert.equal(broker.clientPublishes.length, before, '未就绪时禁用操作');

    await goTab('calibration');
    assert.equal(await page.isDisabled('#cfg-rest'), false);
    assert.equal(await page.isDisabled('#cfg-press'), false);
    assert.equal(await page.isDisabled('#cfg-tap'), false);
    assert.equal(await page.isDisabled('#cfg-long'), false, '已校准、启用强制关机时 long_hold 可编辑');
    assert.equal(await page.isDisabled('#btn-save-config'), true);
    assert.doesNotMatch(snap.ui.configHint, /未就绪|已禁用参数修改/);
    assert.equal(await page.isHidden('#field-long'), false);
    assert.equal(await page.isHidden('#calibration-guide'), true);

    publishState({ ready: true, calibrated: false });
    snap = await page.waitForSnapshot((s) => s.deviceState && s.deviceState.calibrated === false && s.deviceState.ready === true, { label: 'calibrated=false' });
    await goTab('control');
    assert.equal(await page.text('#stat-calibrated'), '否');
    assert.match(snap.ui.actionHint, /未校准/);
    assert.equal(snap.flags.canEdit, true, '未校准但在线时允许改参/初始校准');
    assert.equal(snap.flags.canTap, false);
    assert.equal(snap.flags.canForceOff, false);
    assert.equal(await page.isDisabled('#btn-force-off'), true);
    assert.equal(await page.isHidden('#btn-force-off'), false, 'force_off_enabled=true 时按钮仍显示但禁用');
    assert.equal(await page.isDisabled('#btn-tap'), true);
    assert.equal(await page.isHidden('#control-empty'), false);
    assert.equal(await page.text('#control-empty-title'), '还没有完成初始校准');
    assert.equal(await page.isHidden('#btn-go-calibrate'), false);
    assert.equal(await page.isHidden('#btn-go-connect'), true);
    await goTab('calibration');
    assert.match(snap.ui.configHint, /初始校准/);
    assert.equal(await page.isDisabled('#cfg-rest'), false);
    assert.equal(await page.isHidden('#field-long'), false, '长按字段显示条件保持不变（force_off_enabled 且 config 含 long_hold_ms）');
    assert.equal(await page.isDisabled('#cfg-long'), true, '未校准时长按字段仅显示、不可编辑');
    assert.equal(snap.flags.showLongHold, true);
    assert.equal(snap.flags.includeLongHold, false, '未校准初始保存不发送 long_hold_ms');
    assert.equal(await page.isHidden('#calibration-guide'), false);
    assert.equal(await page.text('#btn-save-config'), '保存并完成初始校准');
    assert.match(snap.ui.configHint, /保存并完成初始校准/);

    publishState({ online: false, ready: false, calibrated: true });
    snap = await page.waitForSnapshot((s) => s.deviceState && s.deviceState.online === false, { label: 'online=false' });
    assert.match(snap.ui.configHint, /离线/);
    assert.equal(snap.flags.canTap, false);
    assert.equal(snap.flags.canEdit, false);
    assert.equal(await page.isDisabled('#cfg-rest'), true);
    assert.equal(await page.isHidden('#calibration-guide'), true);
    await goTab('control');
    assert.equal(await page.text('#stat-online'), '离线');
    assert.match(snap.ui.actionHint, /离线/);
    assert.equal(await page.isDisabled('#btn-tap'), true);
    assert.equal(await page.text('#control-empty-title'), '设备离线');
    assert.equal(await page.isHidden('#btn-go-connect'), true);
    assert.equal(await page.isHidden('#btn-go-calibrate'), true);

    publishState({ online: true, ready: true, calibrated: true, force_off_enabled: false });
    snap = await page.waitForSnapshot(
      (s) => s.deviceState && s.deviceState.online === true && s.deviceState.ready === true && s.deviceState.calibrated === true && s.deviceState.force_off_enabled === false,
      { label: 'force_off_enabled=false' }
    );
    assert.equal(await page.isHidden('#btn-force-off'), true, 'force_off 按钮必须仅在 force_off_enabled=true 时显示');
    assert.equal(await page.isHidden('#field-long'), true, '未启用强制关机时隐藏长按字段');
    assert.equal(await page.isHidden('#calibration-guide'), true);
    assert.equal(await page.text('#btn-save-config'), '保存并应用');
    assert.equal(snap.flags.canTap, true);
    assert.equal(snap.flags.canEdit, true);
    assert.equal(snap.flags.canForceOff, false);
    assert.equal(snap.flags.showLongHold, false);
    assert.equal(snap.flags.includeLongHold, false);
    assert.equal(await page.isDisabled('#cfg-rest'), false);
    assert.equal(await page.isHidden('#control-empty'), true);
    assert.equal(await page.isDisabled('#btn-tap'), false);
    assert.match(await page.text('#config-current'), /长按 4500 ms/, '设备当前配置仍应显示设备上报的长按值');
  });

  await step('未启用强制关机时保存参数：config/set 不含 long_hold_ms；base_rev 正确；应用后更新', async () => {
    const before = broker.clientPublishes.length;
    await goTab('calibration');
    await page.setValue('#cfg-tap', '700');
    let snap = await page.snapshot();
    assert.equal(snap.flags.canSave, true);
    assert.equal('long_hold_ms' in snap.draft.values, false, '隐藏的长按字段不得进入草稿');
    assert.equal(await page.isHidden('#field-long'), true);
    await page.click('#btn-save-config');
    assert.equal(await dialogOpen(), false, '未改静止角度不需要二次确认');
    const pub = await waitForConfigPublish(before);
    assert.deepEqual(Object.keys(pub.json), ['v', 'id', 'exp', 'base_rev', 'rest_deg', 'press_deg', 'tap_hold_ms']);
    assert.equal('long_hold_ms' in pub.json, false, 'force_off 未启用时不得发送 long_hold_ms');
    assert.equal(pub.json.base_rev, 7);
    assert.equal(pub.json.rest_deg, 95);
    assert.equal(pub.json.press_deg, 110);
    assert.equal(pub.json.tap_hold_ms, 700);
    assert.equal(pub.retain, false);
    assert.equal(pub.qos, 1);
    assert.match(pub.json.id, UUID_RE);
    ids.push(pub.json.id);

    sendEvent(pub.json.id, 'accepted');
    await page.waitForSnapshot((s) => s.pending && s.pending.stage === 'accepted');
    currentConfig = { v: 1, rev: 8, rest_deg: 95, press_deg: 110, tap_hold_ms: 700, long_hold_ms: 4500 };
    broker.publish(configTopic, currentConfig, { retain: true });
    await page.waitForSnapshot((s) => s.config && s.config.rev === 8);
    sendEvent(pub.json.id, 'done');
    snap = await page.waitForSnapshot(
      (s) => s.pending === null && s.lastResult && s.lastResult.status === 'done' && s.lastResult.kind === 'config' && s.lastResult.id === pub.json.id
    );
    assert.equal(snap.syncWaiting, false);
    assert.equal(snap.flags.canEdit, true);
    assert.equal(await page.value('#cfg-tap'), '700');
    assert.equal(await page.isHidden('#field-long'), true);
    assert.equal(await page.isHidden('#conflict-box'), true);
    assert.match(await page.text('#config-current'), /rev 8/);
    assert.match(await page.text('#config-current'), /长按 4500 ms/);
    assert.equal(await page.isDisabled('#btn-save-config'), true);

    publishState({ force_off_enabled: true });
    snap = await page.waitForSnapshot((s) => s.deviceState && s.deviceState.force_off_enabled === true);
    assert.equal(await page.isHidden('#field-long'), false);
    assert.equal(await page.value('#cfg-long'), '4500');
    await goTab('control');
    assert.equal(await page.isHidden('#btn-force-off'), false);
    assert.equal(snap.flags.canTap, true);
  });

  await step('等待中手动断开：先弹确认；取消保持连接；确认后标记“结果未知”并停止，重连不重发', async () => {
    const before = broker.clientPublishes.length;
    const connectsBefore = broker.connectLog.length;
    await goTab('control');
    await page.click('#btn-tap');
    const pub = await waitForCmdPublish(before);
    const id = pub.json.id;
    ids.push(id);
    sendEvent(id, 'accepted');
    await page.waitForSnapshot((s) => s.pending && s.pending.stage === 'accepted', { label: 'accepted' });
    await goTab('connection');
    await page.click('#btn-disconnect');
    assert.equal(await dialogOpen(), true);
    assert.match(await page.text('#dialog-title'), /操作尚未结束/);
    await page.click('#dialog-cancel');
    assert.equal(await dialogOpen(), false);
    let snap = await page.snapshot();
    assert.equal(snap.connection, 'connected');
    assert.ok(snap.pending);
    assert.equal(snap.pending.stage, 'accepted');
    await sleep(250);
    assert.equal(broker.clientPublishes.length, before + 1);

    await page.click('#btn-disconnect');
    await page.click('#dialog-confirm');
    snap = await page.waitForSnapshot((s) => s.flags.unresolved === true, { label: '手动断开锁定' });
    assert.equal(snap.pending.unresolvedReason, 'user_disconnect');
    assert.equal(await page.text('#unresolved-title'), '结果未知，请先检查电脑');
    assert.equal(snap.connection, 'disconnected');
    assert.equal(await page.isHidden('#unresolved-card'), false);
    assert.equal(await page.isDisabled('#btn-tap'), true);
    await sleep(400);
    assert.equal(broker.clientPublishes.length, before + 1, '断开后不得重发');
    assert.equal(broker.connectLog.length, connectsBefore, '断开后不得自动重连');
    await page.click('#btn-confirm-unresolved');
    await page.click('#dialog-confirm');
    await page.waitForSnapshot((s) => s.pending === null && s.lastResult && s.lastResult.status === 'acknowledged' && s.flags.unresolved === false);
    assert.equal(await page.isHidden('#unresolved-card'), true);
    await goTab('connection');
    await page.click('#btn-connect');
    await waitReadyConnected('手动断开确认后重连');
    await page.waitForSnapshot((s) => s.activeTab === 'control', { label: '手动断开确认重连后回到控制页' });
    assert.equal(broker.clientPublishes.length, before + 1);
    assert.equal((await page.snapshot()).flags.canTap, true);
  });

  await step('断开连接保留本机配置且不自动重连；清除本机配置需确认，清除后表单清空、localStorage 配置删除', async () => {
    let snap = await page.snapshot();
    assert.equal(snap.flags.canTap, true);
    await goTab('connection');
    await page.click('#btn-disconnect');
    await page.waitForSnapshot((s) => s.connection === 'disconnected', { label: '手动断开' });
    snap = await page.snapshot();
    assert.equal(snap.deviceState, null);
    assert.equal(snap.config, null);
    assert.equal(snap.flags.canTap, false);
    assert.equal(snap.flags.canEdit, false);
    assert.ok(await page.storageGet('rpb.panel.settings.v1'), '手动断开不应删除本机连接配置');
    assert.equal(await page.isHidden('#btn-connect'), false);
    assert.equal(await page.isHidden('#btn-disconnect'), true);
    assert.equal(await page.isDisabled('#broker-url'), false);
    assert.equal(await page.isHidden('#panel-connection'), false);
    assert.equal(await page.isHidden('#panel-control'), true);
    const connectsBefore = broker.connectLog.length;
    await sleep(600);
    assert.equal(broker.connectLog.length, connectsBefore, '手动断开后不得自动重连');

    await page.click('#btn-connect');
    await waitReadyConnected('断开后重连');
    await page.waitForSnapshot((s) => s.activeTab === 'control', { label: '断开后重连回到控制页' });
    assert.equal(broker.connectLog.length, connectsBefore + 1);

    // Clear: cancel first.
    await goTab('connection');
    await page.click('#btn-clear');
    assert.equal(await dialogOpen(), true);
    assert.match(await page.text('#dialog-title'), /清除本机连接配置/);
    assert.match(await page.text('#dialog-body'), /localStorage|本机保存/);
    await page.click('#dialog-cancel');
    assert.equal(await dialogOpen(), false);
    snap = await page.snapshot();
    assert.equal(snap.hasSettings, true);
    assert.equal(snap.connection, 'connected');
    assert.equal(await page.isHidden('#btn-connect'), true);

    // Clear: confirm.
    await page.click('#btn-clear');
    await page.click('#dialog-confirm');
    snap = await page.waitForSnapshot((s) => s.hasSettings === false && s.connection === 'disconnected', { label: '清除配置' });
    assert.equal(snap.activeTab, 'connection', '清除配置后无保存设置，应回到连接页');
    assert.equal(await page.storageGet('rpb.panel.settings.v1'), null);
    assert.equal(await page.value('#broker-url'), '');
    assert.equal(await page.value('#username'), '');
    assert.equal(await page.value('#password'), '');
    assert.equal(await page.value('#device-id'), '');
    assert.equal(await page.isDisabled('#broker-url'), false);
    assert.equal(await page.isHidden('#btn-connect'), false);
    assert.equal(snap.flags.canTap, false);
    assert.equal(snap.flags.canEdit, false);
    assert.equal(await page.isHidden('#unresolved-card'), true);
    assert.ok(snap.lastResult, '最近结果保留');
    assert.equal(snap.connection, 'disconnected');
    await sleep(500);
    assert.equal(broker.connectLog.length, connectsBefore + 1, '清除配置后不得自动重连');
    await screenshot('10-cleared.png', { fullPage: true });
  });

  await step('全程检查：密码不泄露、操作 ID 唯一、无外部请求、无未预期控制台错误、无残留 pending/settings', async () => {
    const snap = await page.snapshot();
    const body = await page.bodyText();
    const html = await page.evaluate('document.documentElement.outerHTML');
    const snapshotText = JSON.stringify(snap);
    const logsText = snap.logs.map((entry) => entry.text).join('\n');
    for (const secret of [password, wrongPassword]) {
      assert.equal(body.includes(secret), false, '页面可见文本不得包含密码');
      assert.equal(html.includes(secret), false, '页面 HTML 不得包含密码');
      assert.equal(snapshotText.includes(secret), false, '调试快照不得包含密码');
      assert.equal(logsText.includes(secret), false, '日志不得包含密码');
    }
    assert.equal(new Set(ids).size, ids.length, '所有操作 ID 必须唯一');
    assert.ok(ids.length >= 12, '应覆盖足够多的操作，实际 ' + ids.length);
    assert.ok(ids.every((id) => UUID_RE.test(id)));
    const externalRequests = page.requests.filter((r) => {
      if (!/^https?:\/\//.test(r.url)) return false;
      return !(r.url === origin || r.url.startsWith(origin + '/'));
    });
    assert.deepEqual(externalRequests, [], '不得请求外部资源');
    assert.ok(page.webSockets.length > 0);
    assert.ok(page.webSockets.every((url) => url === broker.url), '只允许连接配置的 Broker：' + JSON.stringify(page.webSockets));
    assert.deepEqual(page.consoleErrors, [], '浏览器控制台不应有 error');
    assert.deepEqual(page.exceptions, [], '页面不应有未捕获异常');
    assert.deepEqual(page.jsDialogs.filter((entry) => entry.type !== 'beforeunload'), [], '页面不应使用 alert/confirm/prompt 打断');
    const errorLogs = page.logEntries.filter((entry) => entry.level === 'error');
    assert.deepEqual(errorLogs, [], '浏览器日志不应有 error 级条目');
    assert.deepEqual(page.loadingFailed.filter((entry) => entry.type !== 'WebSocket'), [], '静态资源加载不应失败');
    assert.equal(await page.storageGet('rpb.panel.pending.v1'), null);
    assert.equal(await page.storageGet('rpb.panel.settings.v1'), null);
    const last = JSON.parse(await page.storageGet('rpb.panel.lastResult.v1'));
    assert.ok(last && last.id && last.kind);
    assert.equal(snap.pending, null);
    assert.equal(snap.flags.unresolved, false);
    assert.equal(snap.flags.canTap, false);
    assert.match(body, /已人工确认结束未决操作/);
    assert.equal(snap.hasSettings, false);
    assert.ok(logsText.includes('结果未知，请先检查电脑'), '日志应记录结果未知警告');
  });

  await step('未校准设备：显示初始校准提示；在线可编辑/保存、离线禁止、点按仍禁用；首次 config/set base_rev=0 且不带 long_hold_ms；保存成功并就绪后启用点按', async () => {
    const beforePubs = broker.clientPublishes.length;
    // Uncalibrated device: rev may be 0.  Keep force_off_enabled/long_hold_ms
    // present to prove the display condition is unchanged while the first
    // save must still omit long_hold_ms.
    publishState({ online: true, ready: false, calibrated: false, force_off_enabled: true, fw: 'e2e-fw-cal-1.0' });
    currentConfig = { v: 1, rev: 0, rest_deg: 90, press_deg: 110, tap_hold_ms: 250, long_hold_ms: 4000 };
    broker.publish(configTopic, currentConfig, { retain: true });

    let snap = await page.snapshot();
    assert.equal(snap.hasSettings, false, '上一阶段已清除本机配置');
    await page.setValue('#broker-url', broker.url);
    await page.setValue('#username', user);
    await page.setValue('#password', password);
    await page.setValue('#device-id', deviceId);
    await page.click('#btn-connect');
    snap = await waitReadyConnected('连接未校准设备');
    await page.waitForSnapshot(
      (s) => s.activeTab === 'calibration' && s.connection === 'connected' && s.deviceState && s.config,
      { label: '未校准设备首次连接后自动进入校准页' }
    );
    snap = await page.snapshot();
    assert.equal(snap.activeTab, 'calibration', '未校准设备首次连接后应自动进入校准页');
    assert.equal(snap.deviceState.online, true);
    assert.equal(snap.deviceState.ready, false);
    assert.equal(snap.deviceState.calibrated, false);
    assert.equal(snap.deviceState.force_off_enabled, true);
    assert.equal(snap.config.rev, 0, '未校准设备的 config 可能为 rev=0');
    assert.equal(snap.config.rest_deg, 90);
    assert.equal(snap.config.long_hold_ms, 4000);

    // Control tab for an uncalibrated device: empty state with 开始校准, actions disabled.
    await goTab('control');
    assert.equal(await page.text('#stat-calibrated'), '否');
    assert.equal(await page.text('#stat-ready'), '否');
    assert.equal(await page.text('#stat-online'), '在线');
    assert.equal(await page.isHidden('#control-empty'), false);
    assert.equal(await page.text('#control-empty-title'), '还没有完成初始校准');
    assert.match(await page.text('#control-empty-text'), /静止角度/);
    assert.equal(await page.isHidden('#btn-go-calibrate'), false);
    assert.equal(await page.isHidden('#btn-go-connect'), true);
    assert.equal(await page.isDisabled('#btn-tap'), true);
    assert.equal(await page.isHidden('#btn-force-off'), false, 'force_off_enabled=true 时按钮可见');
    assert.equal(await page.isDisabled('#btn-force-off'), true, '未校准/未就绪时强制关机按钮禁用');
    assert.match(await page.text('#action-hint'), /未校准/);
    await page.click('#btn-tap', { allowDisabled: true });
    await page.click('#btn-force-off', { allowDisabled: true });
    await sleep(200);
    assert.equal(broker.clientPublishes.length, beforePubs, '未校准设备禁用点按与强制关机');
    await page.click('#btn-go-calibrate');
    await page.waitForSnapshot((s) => s.activeTab === 'calibration', { label: '开始校准按钮进入校准页' });
    snap = await page.snapshot();

    assert.equal(await page.isHidden('#calibration-guide'), false, '未校准时应明显显示初始校准提示');
    const guide = await page.text('#calibration-guide');
    assert.match(guide, /初始校准/);
    assert.match(guide, /网页校准步骤/);
    assert.match(guide, /脱开电脑/);
    assert.match(guide, /假按钮/);
    assert.match(guide, /点按会真实触发电脑电源键/);
    assert.match(guide, /确认机械安全后再点按测试/);
    assert.equal(snap.flags.canEdit, true, '未校准但在线时允许编辑参数');
    assert.equal(snap.flags.canTap, false, '未校准仍禁用点按');
    assert.equal(snap.flags.canForceOff, false, '未校准仍禁用强制关机');
    assert.equal(snap.flags.canSave, false, '尚无草稿');
    assert.equal(snap.flags.showLongHold, true, '长按字段显示条件保持（force_off_enabled 且 config 含 long_hold_ms）');
    assert.equal(snap.flags.includeLongHold, false, '未校准首次保存不得包含 long_hold_ms');
    assert.equal(await page.isHidden('#calibration-badge'), false);
    assert.equal(await page.text('#calibration-badge'), '初始校准');
    assert.equal(snap.ui.stepRest, 'active');
    assert.match(await page.text('#step-rest'), /静止位/);
    assert.equal(await page.isDisabled('#btn-test-tap'), true, '未校准时测试入口禁用');
    assert.match(await page.text('#test-hint'), /初始校准/);
    assert.equal(await page.isDisabled('#cfg-rest'), false);
    assert.equal(await page.isDisabled('#cfg-press'), false);
    assert.equal(await page.isDisabled('#cfg-tap'), false);
    assert.equal(await page.isHidden('#field-long'), false);
    assert.equal(await page.isDisabled('#cfg-long'), true, '未校准时 long_hold 字段仅显示、不可编辑');
    assert.match(await page.text('#hint-long'), /初始校准完成前/);
    assert.equal(await page.text('#btn-save-config'), '保存并完成初始校准');
    assert.match(snap.ui.actionHint, /未校准/);
    assert.match(snap.ui.configHint, /初始校准/);
    assert.match(snap.ui.configHint, /保存并完成初始校准/);
    assert.equal(await page.value('#cfg-rest'), '90');
    assert.equal(await page.value('#cfg-tap'), '250');
    assert.equal(await page.value('#cfg-long'), '4000');
    await screenshot('11-initial-calibration.png', { fullPage: true });

    // Offline still blocks parameter edits even for an uncalibrated device.
    publishState({ online: false, ready: false, calibrated: false, force_off_enabled: true });
    snap = await page.waitForSnapshot((s) => s.deviceState && s.deviceState.online === false, { label: '未校准设备离线' });
    assert.equal(snap.flags.canEdit, false, '离线时禁止改参');
    assert.equal(snap.flags.canTap, false);
    assert.equal(await page.isDisabled('#cfg-rest'), true);
    assert.equal(await page.isDisabled('#cfg-press'), true);
    assert.equal(await page.isDisabled('#cfg-tap'), true);
    assert.equal(await page.isDisabled('#btn-save-config'), true);
    assert.match(snap.ui.actionHint, /离线/);
    assert.match(snap.ui.configHint, /离线/);
    assert.equal(await page.isHidden('#calibration-guide'), false, '仍显示未校准提示');
    await goTab('control');
    assert.equal(await page.isHidden('#control-empty'), false);
    assert.equal(await page.text('#control-empty-title'), '设备离线');
    assert.equal(await page.isDisabled('#btn-tap'), true);
    await page.click('#btn-tap', { allowDisabled: true });
    await sleep(150);
    assert.equal(broker.clientPublishes.length, beforePubs, '离线时禁用操作');
    await goTab('calibration');
    publishState({ online: true, ready: false, calibrated: false, force_off_enabled: true });
    snap = await page.waitForSnapshot((s) => s.deviceState && s.deviceState.online === true && s.deviceState.calibrated === false && s.deviceState.ready === false, { label: '未校准设备重新在线' });
    assert.equal(snap.flags.canEdit, true, '重新在线后允许初始校准');
    assert.equal(await page.isDisabled('#cfg-rest'), false);

    // Edit rest + tap hold; first save needs rest confirmation and must omit long_hold_ms.
    await page.setValue('#cfg-rest', '95');
    await page.setValue('#cfg-tap', '300');
    snap = await page.waitForSnapshot((s) => s.draft && s.draft.values.rest_deg === '95' && s.draft.values.tap_hold_ms === '300' && s.flags.canSave === true, { label: '初始校准草稿' });
    assert.equal('long_hold_ms' in snap.draft.values, false, '未校准草稿不包含 long_hold_ms');
    assert.equal(snap.draft.baseRev, 0);
    assert.equal(await page.text('#btn-save-config'), '保存并完成初始校准');
    assert.match(snap.ui.configHint, /初始校准/);
    await page.click('#btn-save-config');
    assert.equal(await dialogOpen(), true);
    assert.match(await page.text('#dialog-title'), /确认修改静止角度并开始初始校准/);
    const initDialog = await page.text('#dialog-body');
    assert.match(initDialog, /启用舵机/);
    assert.match(initDialog, /脱开电脑|假按钮/);
    await page.click('#dialog-cancel');
    assert.equal(await dialogOpen(), false);
    assert.equal(broker.clientPublishes.length, beforePubs, '取消初始校准确认不得发送');
    assert.equal((await page.snapshot()).draft.values.rest_deg, '95');
    assert.equal((await page.snapshot()).flags.canSave, true);

    await page.click('#btn-save-config');
    assert.equal(await dialogOpen(), true);
    await page.click('#dialog-confirm');
    const pub = await waitForConfigPublish(beforePubs);
    assert.equal(pub.retain, false);
    assert.equal(pub.qos, 1);
    assert.deepEqual(Object.keys(pub.json), ['v', 'id', 'exp', 'base_rev', 'rest_deg', 'press_deg', 'tap_hold_ms'], '未校准首次保存不得带 long_hold_ms');
    assert.equal(pub.json.v, 1);
    assert.equal(pub.json.base_rev, 0, 'base_rev 必须使用最新设备 config.rev（0）');
    assert.equal(pub.json.rest_deg, 95);
    assert.equal(pub.json.press_deg, 110);
    assert.equal(pub.json.tap_hold_ms, 300);
    assert.equal('long_hold_ms' in pub.json, false);
    assert.match(pub.json.id, UUID_RE);
    assert.ok(!ids.includes(pub.json.id), '初始校准保存必须生成新的 UUID');
    ids.push(pub.json.id);
    snap = await page.snapshot();
    assert.ok(snap.pending);
    assert.equal(snap.pending.kind, 'config');
    assert.equal(snap.pending.stage === 'publishing' || snap.pending.stage === 'waiting_accept', true);
    assert.equal(snap.pending.payload.base_rev, 0);
    assert.equal(snap.flags.canEdit, false, '未决参数保存期间仍禁止改参');
    assert.equal(snap.flags.canTap, false);
    assert.equal(await page.isDisabled('#cfg-rest'), true);
    assert.equal(await page.isDisabled('#cfg-tap'), true);
    assert.equal(await page.isDisabled('#btn-save-config'), true);
    assert.equal(await page.isDisabled('#btn-test-tap'), true, '未决参数保存期间测试入口同样禁用');
    assert.match(snap.ui.pendingTitle, /初始校准|保存并完成初始校准/);

    sendEvent(pub.json.id, 'accepted');
    await page.waitForSnapshot((s) => s.pending && s.pending.stage === 'accepted', { label: '初始校准 accepted' });
    currentConfig = { v: 1, rev: 1, rest_deg: 95, press_deg: 110, tap_hold_ms: 300, long_hold_ms: 4000 };
    broker.publish(configTopic, currentConfig, { retain: true });
    publishState({ online: true, ready: true, calibrated: true, force_off_enabled: true });
    snap = await page.waitForSnapshot(
      (s) => s.deviceState && s.deviceState.calibrated === true && s.deviceState.ready === true && s.config && s.config.rev === 1,
      { label: '初始校准后的设备状态' }
    );
    assert.ok(snap.pending, 'done 之前即使收到 calibrated/ready 也不能点按');
    assert.equal(snap.flags.canTap, false);
    assert.equal(await page.isDisabled('#btn-tap'), true);
    assert.equal(await page.isDisabled('#btn-test-tap'), true, 'done 之前校准页测试入口也不可用');
    assert.equal(await page.isHidden('#calibration-guide'), true, '设备报告已校准后隐藏初始校准提示');
    assert.equal(await page.text('#btn-save-config'), '保存并应用');
    assert.equal(await page.isHidden('#calibrated-note'), false);
    assert.equal(await page.text('#calibration-badge'), '已校准');

    sendEvent(pub.json.id, 'done');
    snap = await page.waitForSnapshot(
      (s) => s.pending === null && s.lastResult && s.lastResult.status === 'done' && s.lastResult.kind === 'config' && s.lastResult.id === pub.json.id,
      { label: '初始校准 done' }
    );
    assert.equal(snap.syncWaiting, false);
    assert.equal(snap.flags.canTap, true, '首次保存成功且设备就绪后应启用点按');
    assert.equal(snap.flags.canForceOff, true);
    assert.equal(snap.flags.canEdit, true);
    assert.equal(snap.flags.showLongHold, true);
    assert.equal(snap.flags.includeLongHold, true, '校准后长按参数可随 config/set 发送');
    assert.equal(snap.deviceState.calibrated, true);
    assert.equal(snap.deviceState.ready, true);
    assert.equal(await page.isDisabled('#btn-test-tap'), false, '初始校准完成且就绪后测试入口启用');
    assert.match(await page.text('#test-hint'), /真实触发电脑电源键/);
    assert.equal(await page.isDisabled('#cfg-long'), false);
    assert.equal(await page.isDisabled('#cfg-rest'), false);
    assert.equal(await page.isHidden('#calibration-guide'), true);
    assert.equal(await page.text('#btn-save-config'), '保存并应用');
    assert.equal(await page.value('#cfg-rest'), '95');
    assert.equal(await page.value('#cfg-tap'), '300');
    assert.equal(await page.value('#cfg-long'), '4000');
    assert.equal(await page.storageGet('rpb.panel.pending.v1'), null);
    assert.equal(broker.clientPublishes.length, beforePubs + 1);

    // Control page reflects the calibrated/ready state and enables the main button.
    await goTab('control');
    assert.equal(await page.text('#stat-calibrated'), '是');
    assert.equal(await page.text('#stat-ready'), '是');
    assert.equal(await page.isHidden('#control-empty'), true);
    assert.equal(await page.isDisabled('#btn-tap'), false);
    assert.equal(await page.isDisabled('#btn-force-off'), false);
    assert.equal(await page.isHidden('#btn-force-off'), false);
    assert.match(await page.text('#action-hint'), /设备已就绪/);
    await screenshot('12-calibrated.png', { fullPage: true });

    // The newly calibrated device can now be tested from the calibration
    // page's test entry; it sends the existing tap action only.
    await goTab('calibration');
    const beforeTap = broker.clientPublishes.length;
    await page.click('#btn-test-tap');
    const tapPub = await waitForCmdPublish(beforeTap);
    assert.equal(tapPub.json.action, 'tap');
    assert.match(tapPub.json.id, UUID_RE);
    ids.push(tapPub.json.id);
    assert.equal(await page.isDisabled('#btn-test-tap'), true, '测试操作进行中时测试入口禁用，防止重复');
    assert.equal(await page.isDisabled('#btn-tap'), true, '测试操作进行中时主点按按钮也禁用');
    const pendingAfterTest = await page.snapshot();
    assert.equal(pendingAfterTest.pending.kind, 'cmd');
    assert.equal(pendingAfterTest.flags.canTap, false);
    sendEvent(tapPub.json.id, 'accepted');
    await page.waitForSnapshot((s) => s.pending && s.pending.stage === 'accepted', { label: '校准后点按 accepted' });
    sendEvent(tapPub.json.id, 'done');
    snap = await page.waitForSnapshot(
      (s) => s.pending === null && s.lastResult && s.lastResult.status === 'done' && s.lastResult.kind === 'cmd' && s.lastResult.id === tapPub.json.id,
      { label: '校准后点按 done' }
    );
    assert.equal(snap.flags.canTap, true);
    assert.equal(await page.isDisabled('#btn-test-tap'), false);
    assert.equal(snap.ui.stepTest, 'done', '完成一次测试后进度第 3 步应标记完成');
    assert.equal(snap.activeTab, 'calibration');
    assert.equal(broker.clientPublishes.length, beforePubs + 2);
  });

  await step('校准后后续调参：按最新 rev 保存并包含 long_hold_ms；清理本机配置；最终安全/清理检查', async () => {
    const before = broker.clientPublishes.length;
    await page.setValue('#cfg-long', '4200');
    await page.setValue('#cfg-tap', '350');
    let snap = await page.waitForSnapshot((s) => s.draft && s.draft.values.long_hold_ms === '4200' && s.draft.values.tap_hold_ms === '350' && s.flags.canSave === true, { label: '校准后调参草稿' });
    assert.equal(snap.flags.includeLongHold, true);
    assert.equal(await page.text('#btn-save-config'), '保存并应用');
    await page.click('#btn-save-config');
    assert.equal(await dialogOpen(), false, '仅改长按/点按保持时间不需要静止角度确认');
    const pub = await waitForConfigPublish(before);
    assert.deepEqual(Object.keys(pub.json), ['v', 'id', 'exp', 'base_rev', 'rest_deg', 'press_deg', 'tap_hold_ms', 'long_hold_ms']);
    assert.equal(pub.json.base_rev, 1, '后续保存使用最新设备 rev');
    assert.equal(pub.json.rest_deg, 95);
    assert.equal(pub.json.press_deg, 110);
    assert.equal(pub.json.tap_hold_ms, 350);
    assert.equal(pub.json.long_hold_ms, 4200);
    assert.equal(pub.retain, false);
    assert.equal(pub.qos, 1);
    assert.match(pub.json.id, UUID_RE);
    ids.push(pub.json.id);
    sendEvent(pub.json.id, 'accepted');
    await page.waitForSnapshot((s) => s.pending && s.pending.stage === 'accepted', { label: '校准后调参 accepted' });
    currentConfig = { v: 1, rev: 2, rest_deg: 95, press_deg: 110, tap_hold_ms: 350, long_hold_ms: 4200 };
    broker.publish(configTopic, currentConfig, { retain: true });
    sendEvent(pub.json.id, 'done');
    snap = await page.waitForSnapshot(
      (s) => s.pending === null && s.lastResult && s.lastResult.status === 'done' && s.lastResult.kind === 'config' && s.lastResult.id === pub.json.id,
      { label: '校准后调参 done' }
    );
    assert.equal(snap.syncWaiting, false);
    assert.equal(await page.value('#cfg-long'), '4200');
    assert.equal(await page.value('#cfg-tap'), '350');
    assert.equal(await page.text('#btn-save-config'), '保存并应用');
    assert.equal(await page.isDisabled('#btn-save-config'), true);
    assert.match(await page.text('#config-current'), /rev 2/);
    assert.equal(broker.clientPublishes.length, before + 1);

    // Clear local settings; pending/settings must be gone, last result shown.
    await goTab('connection');
    await page.click('#btn-clear');
    assert.equal(await dialogOpen(), true);
    await page.click('#dialog-confirm');
    snap = await page.waitForSnapshot((s) => s.hasSettings === false && s.connection === 'disconnected', { label: '校准阶段后清除配置' });
    assert.equal(await page.storageGet('rpb.panel.pending.v1'), null);
    assert.equal(await page.storageGet('rpb.panel.settings.v1'), null);
    assert.equal(snap.flags.canTap, false);
    assert.equal(snap.flags.canEdit, false);
    assert.equal(snap.activeTab, 'connection', '清除配置后无保存设置应回到连接页');
    assert.equal(await page.isHidden('#panel-connection'), false);
    assert.equal(await page.isHidden('#btn-connect'), false);
    assert.equal(await page.isHidden('#panel-control'), true);

    // Final cross-phase checks.
    const body = await page.bodyText();
    const html = await page.evaluate('document.documentElement.outerHTML');
    const snapshotText = JSON.stringify(snap);
    const logsText = snap.logs.map((entry) => entry.text).join('\n');
    for (const secret of [password, wrongPassword]) {
      assert.equal(body.includes(secret), false, '页面可见文本不得包含密码');
      assert.equal(html.includes(secret), false, '页面 HTML 不得包含密码');
      assert.equal(snapshotText.includes(secret), false, '调试快照不得包含密码');
      assert.equal(logsText.includes(secret), false, '日志不得包含密码');
    }
    assert.equal(new Set(ids).size, ids.length, '所有操作 ID 必须唯一');
    assert.ok(ids.length >= 16, '应覆盖足够多的操作（含校准阶段），实际 ' + ids.length);
    assert.ok(ids.every((id) => UUID_RE.test(id)));
    const externalRequests = page.requests.filter((r) => {
      if (!/^https?:\/\//.test(r.url)) return false;
      return !(r.url === origin || r.url.startsWith(origin + '/'));
    });
    assert.deepEqual(externalRequests, [], '不得请求外部资源');
    assert.ok(page.webSockets.every((url) => url === broker.url), '只允许连接配置的 Broker');
    assert.deepEqual(page.consoleErrors, [], '浏览器控制台不应有 error');
    assert.deepEqual(page.exceptions, [], '页面不应有未捕获异常');
    assert.deepEqual(page.jsDialogs.filter((entry) => entry.type !== 'beforeunload'), [], '页面不应使用 alert/confirm/prompt 打断');
    assert.deepEqual(page.logEntries.filter((entry) => entry.level === 'error'), [], '浏览器日志不应有 error 级条目');
    assert.equal(await page.storageGet('rpb.panel.pending.v1'), null);
    assert.equal(await page.storageGet('rpb.panel.settings.v1'), null);
    assert.equal(snap.pending, null);
    assert.equal(snap.flags.unresolved, false);
    assert.equal(snap.hasSettings, false);
    assert.equal(snap.ui.calibrationGuideVisible, false);
    assert.ok(logsText.includes('结果未知，请先检查电脑'), '原有未决警告日志仍保留');
    await screenshot('13-final.png', { fullPage: true });
  });
}

let failed = false;
let fatalError = null;
try {
  await run();
} catch (error) {
  failed = true;
  fatalError = error;
  console.error('');
  console.error(`✗ 失败步骤：${currentStep}`);
  console.error(error && error.stack ? error.stack : String(error));
  try {
    if (page) {
      const snap = await page.snapshot();
      console.error('--- 页面快照（用于排查）---');
      console.error(JSON.stringify({ connection: snap.connection, pending: snap.pending, draft: snap.draft, lastResult: snap.lastResult, flags: snap.flags, ui: snap.ui }, null, 2));
      console.error('--- 最近日志 ---');
      console.error(snap.logs.slice(-18).map((entry) => `${entry.tone}: ${entry.text}`).join('\n'));
      console.error('--- 控制台错误 / 异常 / 日志 error ---');
      console.error(JSON.stringify({ consoleErrors: page.consoleErrors, exceptions: page.exceptions, errorLogs: page.logEntries.filter((entry) => entry.level === 'error') }, null, 2));
      await fs.mkdir(ARTIFACT_DIR, { recursive: true });
      await page.screenshot(path.join(ARTIFACT_DIR, 'failure.png'), { fullPage: true }).catch(() => {});
    }
  } catch (debugError) {
    console.error('（无法收集排查快照：' + debugError.message + '）');
  }
} finally {
  try { if (browser) await browser.close(); } catch (error) { console.error('关闭浏览器失败：' + error.message); }
  try { await broker.close(); } catch (error) { /* ignore */ }
  try { if (server) await server.close(); } catch (error) { /* ignore */ }
  if (!KEEP_ARTIFACTS) {
    await fs.rm(TMP_ROOT, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }).catch(() => {});
  }
}

const passed = stepResults.filter((entry) => entry.ok).length;
const failedCount = stepResults.filter((entry) => !entry.ok).length;
console.log('');
console.log(`结果：${passed} 通过，${failedCount} 失败${failed ? '（测试中止）' : ''}`);
if (KEEP_ARTIFACTS) console.log(`截图保留在：${ARTIFACT_DIR}`);
if (failed) {
  console.error('失败原因：' + (fatalError && fatalError.message ? fatalError.message : String(fatalError)));
  process.exit(1);
}
console.log('全部 E2E 检查通过。');
