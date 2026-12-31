/*
 * remote-power-button panel - UI, MQTT wiring and safety state machine.
 *
 * Safety contract (see README.md):
 *  - A command/config operation gets exactly one crypto.randomUUID() and
 *    exp = now + 30s.  It is persisted as "pending" before it is published.
 *  - Any loss of certainty (disconnect, publish failure, timeout, event
 *    "unknown") moves the pending record to "unresolved", tears down the
 *    MQTT connection so MQTT.js cannot flush an inflight publish on reconnect,
 *    and requires an explicit user confirmation before new operations.
 *  - Nothing is ever resent automatically, with the same ID or a new one.
 *  - No automatic reconnect: reconnect is a manual action and always creates
 *    a fresh MQTT client, discarding the old inflight queue.
 */
(function () {
  'use strict';

  var Core = (typeof window !== 'undefined') ? window.RPBCore : null;
  var bootErrorEl = document.getElementById('boot-error');
  if (!Core) {
    if (bootErrorEl) bootErrorEl.hidden = false;
    return;
  }

  function $(id) {
    return document.getElementById(id);
  }

  var el = {
    connPill: $('conn-pill'),
    connText: $('conn-text'),
    pageAlert: $('page-alert'),
    envWarning: $('env-warning'),

    unresolvedCard: $('unresolved-card'),
    unresolvedTitle: $('unresolved-title'),
    unresolvedDesc: $('unresolved-desc'),
    unresolvedLate: $('unresolved-late'),
    unresolvedConn: $('unresolved-conn'),
    btnConfirmUnresolved: $('btn-confirm-unresolved'),

    tabbar: $('tabbar'),
    tabs: {
      control: $('tab-control'),
      calibration: $('tab-calibration'),
      connection: $('tab-connection'),
    },
    panels: {
      control: $('panel-control'),
      calibration: $('panel-calibration'),
      connection: $('panel-connection'),
    },

    pendingCard: $('pending-card'),
    pendingTitle: $('pending-title'),
    pendingStage: $('pending-stage'),
    pendingDetail: $('pending-detail'),
    pendingTarget: $('pending-target'),
    pendingId: $('pending-id'),

    settingsForm: $('settings-form'),
    brokerUrl: $('broker-url'),
    username: $('username'),
    password: $('password'),
    deviceId: $('device-id'),
    settingsError: $('settings-error'),
    connectError: $('connect-error'),
    btnConnect: $('btn-connect'),
    btnDisconnect: $('btn-disconnect'),
    btnClear: $('btn-clear'),
    connMeta: $('conn-meta'),

    stateUpdated: $('state-updated'),
    statOnline: $('stat-online'),
    statReady: $('stat-ready'),
    statCalibrated: $('stat-calibrated'),
    statForce: $('stat-force'),
    statFirmware: $('stat-firmware'),

    btnTap: $('btn-tap'),
    btnForceOff: $('btn-force-off'),
    forceSub: $('force-sub'),
    actionHint: $('action-hint'),
    controlEmpty: $('control-empty'),
    controlEmptyTitle: $('control-empty-title'),
    controlEmptyText: $('control-empty-text'),
    btnGoConnect: $('btn-go-connect'),
    btnGoCalibrate: $('btn-go-calibrate'),

    resultTime: $('result-time'),
    resultEmpty: $('result-empty'),
    resultBody: $('result-body'),
    resultTitleLine: $('result-title-line'),
    resultDetail: $('result-detail'),
    resultMeta: $('result-meta'),

    configCurrent: $('config-current'),
    calibrationBadge: $('calibration-badge'),
    calibrationStatusNote: $('calibration-status-note'),
    calibratedNote: $('calibrated-note'),
    stepRest: $('step-rest'),
    stepPress: $('step-press'),
    stepTest: $('step-test'),
    calibrationGuide: $('calibration-guide'),
    configDirtyTag: $('config-dirty-tag'),
    conflictBox: $('conflict-box'),
    conflictText: $('conflict-text'),
    btnLoadDevice: $('btn-load-device'),
    btnKeepDraft: $('btn-keep-draft'),
    configForm: $('config-form'),
    cfgRest: $('cfg-rest'),
    cfgPress: $('cfg-press'),
    cfgTap: $('cfg-tap'),
    cfgLong: $('cfg-long'),
    fieldLong: $('field-long'),
    errRest: $('err-rest'),
    errPress: $('err-press'),
    errTap: $('err-tap'),
    errLong: $('err-long'),
    configSummaryError: $('config-summary-error'),
    btnSaveConfig: $('btn-save-config'),
    btnDiscardDraft: $('btn-discard-draft'),
    configHint: $('config-hint'),
    hintLong: $('hint-long'),
    sliderRest: $('slider-rest'),
    sliderPress: $('slider-press'),
    sliderTap: $('slider-tap'),
    sliderLong: $('slider-long'),
    btnRestDec: $('btn-rest-dec'),
    btnRestInc: $('btn-rest-inc'),
    btnPressDec: $('btn-press-dec'),
    btnPressInc: $('btn-press-inc'),
    btnTapDec: $('btn-tap-dec'),
    btnTapInc: $('btn-tap-inc'),
    btnLongDec: $('btn-long-dec'),
    btnLongInc: $('btn-long-inc'),
    travelDiff: $('travel-diff'),
    travelDiffState: $('travel-diff-state'),
    liveRest: $('live-rest'),
    livePress: $('live-press'),
    liveDiff: $('live-diff'),
    liveTap: $('live-tap'),
    btnTestTap: $('btn-test-tap'),
    btnGotoControl: $('btn-goto-control'),
    testHint: $('test-hint'),

    logList: $('log-list'),
    btnClearLog: $('btn-clear-log'),

    dialog: $('confirm-dialog'),
    dialogTitle: $('dialog-title'),
    dialogBody: $('dialog-body'),
    dialogCancel: $('dialog-cancel'),
    dialogConfirm: $('dialog-confirm'),

    bootError: $('boot-error'),
  };

  // Test-only timeout overrides injected before app.js runs.  They can only
  // shorten/lengthen the waiting periods (50ms..120s); they never bypass the
  // unresolved gate or enable automatic resend.
  var timeouts = Core.resolveTimeouts(window.RPB_TEST_TIMEOUTS);
  var STORAGE = Core.STORAGE_KEYS;

  var S = {
    settings: null,
    activeTab: 'connection', // control | calibration | connection
    routeAfterConnect: false,
    connection: 'disconnected', // disconnected | connecting | subscribing | connected | error
    subscribed: false,
    session: null,
    deviceState: null,
    stateAt: 0,
    config: null,
    configAt: 0,
    draft: null, // { values:{...raw strings}, baseRev, basedOn, dirty, conflict }
    pending: null,
    syncWaiting: null, // { baseRev, values, since }
    lastResult: null,
    logs: [],
    storageOk: true,
    capabilityOk: true,
    alert: null, // { tone, text }
    settingsError: null,
    connectError: null,
    dialog: null,
    pendingTimer: null,
    initialized: false,
  };

  // ---------------------------------------------------------------------------
  // Small utilities
  // ---------------------------------------------------------------------------

  function nowMs() {
    return Date.now();
  }

  function hasOwn(obj, key) {
    return !!obj && Object.prototype.hasOwnProperty.call(obj, key);
  }

  function shortId(id) {
    var text = String(id == null ? '' : id);
    return text.length > 12 ? text.slice(0, 8) + '…' : text;
  }

  function pad2(n) {
    return n < 10 ? '0' + n : String(n);
  }

  function formatTime(ts) {
    var d = new Date(ts);
    if (!isFinite(d.getTime())) return '—';
    var now = new Date();
    var sameDay = d.getFullYear() === now.getFullYear() &&
      d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
    var datePart = sameDay ? '' : pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ';
    return datePart + pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
  }

  function formatSeconds(ms) {
    var seconds = Number((ms / 1000).toFixed(2));
    return String(seconds);
  }

  function formatDeg(value) {
    return String(value) + '°';
  }

  function actionLabel(action) {
    if (action === 'force_off') return '强制关机';
    if (action === 'tap') return '点按电源键';
    return '操作';
  }

  function pendingDisplayName(pending) {
    if (!pending) return '未决操作';
    if (pending.kind === 'config') {
      return (S.deviceState && S.deviceState.calibrated === false)
        ? '保存并完成初始校准'
        : '保存并应用参数';
    }
    if (pending.kind === 'cmd') return actionLabel(pending.action);
    return '未决操作';
  }

  function mqttAvailable() {
    return typeof window.mqtt !== 'undefined' && window.mqtt &&
      typeof window.mqtt.connect === 'function';
  }

  // ---------------------------------------------------------------------------
  // Tabs (控制 / 校准 / 连接) and calibration controls
  // ---------------------------------------------------------------------------

  var TAB_NAMES = ['control', 'calibration', 'connection'];

  var CONFIG_FIELDS = {
    rest_deg: {
      input: el.cfgRest, slider: el.sliderRest, dec: el.btnRestDec, inc: el.btnRestInc,
      min: 0, max: 180, step: 0.5, nudge: 0.5,
    },
    press_deg: {
      input: el.cfgPress, slider: el.sliderPress, dec: el.btnPressDec, inc: el.btnPressInc,
      min: 0, max: 180, step: 0.5, nudge: 0.5,
    },
    tap_hold_ms: {
      input: el.cfgTap, slider: el.sliderTap, dec: el.btnTapDec, inc: el.btnTapInc,
      min: 50, max: 2000, step: 1, nudge: 10,
    },
    long_hold_ms: {
      input: el.cfgLong, slider: el.sliderLong, dec: el.btnLongDec, inc: el.btnLongInc,
      min: 4000, max: 10000, step: 1, nudge: 100,
    },
  };

  function applyTabUi() {
    TAB_NAMES.forEach(function (name) {
      var selected = S.activeTab === name;
      var tab = el.tabs[name];
      var panel = el.panels[name];
      if (!tab || !panel) return;
      tab.setAttribute('aria-selected', selected ? 'true' : 'false');
      tab.tabIndex = selected ? 0 : -1;
      panel.hidden = !selected;
    });
  }

  function switchTab(name, options) {
    if (!el.panels || !el.panels[name]) return;
    options = options || {};
    var changed = S.activeTab !== name;
    S.activeTab = name;
    applyTabUi();
    if (changed && options.scroll !== false) {
      try { window.scrollTo(0, 0); } catch (error) { /* ignore */ }
    }
    if (S.initialized) render();
  }

  function formatNumericValue(field, value) {
    if (field === 'rest_deg' || field === 'press_deg') {
      return String(Math.round(value * 10) / 10);
    }
    return String(Math.round(value));
  }

  function normalizeNumeric(field, value) {
    var meta = CONFIG_FIELDS[field];
    if (!meta) return null;
    var number = Number(value);
    if (!isFinite(number)) return null;
    number = Math.round(number / meta.step) * meta.step;
    number = Math.min(meta.max, Math.max(meta.min, number));
    if (field === 'rest_deg' || field === 'press_deg') return Math.round(number * 10) / 10;
    return Math.round(number);
  }

  function syncSliderFromInput(field) {
    var meta = CONFIG_FIELDS[field];
    if (!meta) return;
    var raw = meta.input.value;
    if (raw === null || raw === undefined || String(raw).trim() === '') return;
    var number = Number(raw);
    if (!isFinite(number)) return;
    number = Math.min(meta.max, Math.max(meta.min, number));
    number = Math.round(number / meta.step) * meta.step;
    meta.slider.value = formatNumericValue(field, number);
  }

  function handleSliderInput(field) {
    if (!canEditNow()) return;
    if (field === 'long_hold_ms' && !includeLongHoldNow()) return;
    var meta = CONFIG_FIELDS[field];
    if (!meta) return;
    meta.input.value = meta.slider.value;
    handleConfigInput();
  }

  function handleStepperClick(field, direction) {
    if (!canEditNow()) return;
    if (field === 'long_hold_ms' && !includeLongHoldNow()) return;
    var meta = CONFIG_FIELDS[field];
    if (!meta) return;
    var raw = meta.input.value;
    var current = (raw !== null && raw !== undefined && String(raw).trim() !== '') ? Number(raw) : NaN;
    if (!isFinite(current)) {
      current = (S.config && hasOwn(S.config, field)) ? Number(S.config[field]) : meta.min;
    }
    var next = normalizeNumeric(field, current + (direction < 0 ? -meta.nudge : meta.nudge));
    if (next === null) return;
    meta.input.value = formatNumericValue(field, next);
    handleConfigInput();
  }

  function numericOrNull(value) {
    if (value === null || value === undefined) return null;
    var text = String(value).trim();
    if (text === '') return null;
    var number = Number(text);
    return isFinite(number) ? number : null;
  }

  function updateTravelDiff(source) {
    if (!el.travelDiff || !el.travelDiffState) return;
    var restValue = source && hasOwn(source, 'rest_deg') ? source.rest_deg : el.cfgRest.value;
    var pressValue = source && hasOwn(source, 'press_deg') ? source.press_deg : el.cfgPress.value;
    var rest = numericOrNull(restValue);
    var press = numericOrNull(pressValue);
    if (rest === null || press === null) {
      el.travelDiff.textContent = '—';
      el.travelDiffState.textContent = '无法计算';
      el.travelDiffState.setAttribute('data-tone', 'neutral');
      return;
    }
    var diff = Math.abs(press - rest);
    el.travelDiff.textContent = diff.toFixed(1) + '°';
    if (diff >= 1.0 - 1e-9) {
      el.travelDiffState.textContent = '合格';
      el.travelDiffState.setAttribute('data-tone', 'ok');
    } else {
      el.travelDiffState.textContent = '需 ≥ 1.0°';
      el.travelDiffState.setAttribute('data-tone', 'bad');
    }
  }

  function updateLiveSummary(source) {
    if (!el.liveRest) return;
    var restValue = source && hasOwn(source, 'rest_deg') ? source.rest_deg : el.cfgRest.value;
    var pressValue = source && hasOwn(source, 'press_deg') ? source.press_deg : el.cfgPress.value;
    var tapValue = source && hasOwn(source, 'tap_hold_ms') ? source.tap_hold_ms : el.cfgTap.value;
    var rest = numericOrNull(restValue);
    var press = numericOrNull(pressValue);
    var tap = numericOrNull(tapValue);
    el.liveRest.textContent = rest === null ? '—' : formatDeg(rest);
    el.livePress.textContent = press === null ? '—' : formatDeg(press);
    el.liveDiff.textContent = (rest === null || press === null) ? '—' : Math.abs(press - rest).toFixed(1) + '°';
    el.liveTap.textContent = tap === null ? '—' : String(tap) + ' ms';
  }

  function setStep(node, state, index) {
    if (!node) return;
    node.setAttribute('data-state', state);
    node.setAttribute('aria-current', state === 'active' ? 'step' : 'false');
    var number = node.querySelector('.step-number');
    if (number) number.textContent = state === 'done' ? '✓' : String(index);
  }

  function testHintText() {
    if (S.pending && Core.pendingIsUnresolved(S.pending)) return '结果未知，请先检查电脑并确认未决操作后再测试。';
    if (S.pending) return '有操作尚未结束，请等待结果；不要重复点击。';
    if (!S.deviceState) return '连接设备并等待状态上报后，可在这里测试点按。';
    if (!S.deviceState.online) return '设备离线，暂时不能测试。';
    if (!S.deviceState.calibrated) return '完成初始校准并等待设备进入就绪后，再点按测试。';
    if (!S.deviceState.ready) return '设备尚未就绪，请稍候再测试。';
    var reason = actionBlockReason();
    if (reason) return reason;
    return '机械安全已确认后，点按会真实触发电脑电源键一次；每次测试都会生成新的操作 ID。';
  }

  function controlEmptyState() {
    if (S.pending) return null; // global pending / unresolved cards cover this state
    var conn = S.connection;
    if (conn === 'error') {
      return {
        title: '连接失败',
        text: S.connectError || '无法连接 Broker。请到连接页检查地址、账号与网络后重试。',
        action: 'connection',
      };
    }
    if (conn === 'connecting') {
      return { title: '正在连接…', text: '正在连接 Broker，请稍候。', action: null };
    }
    if (conn === 'subscribing') {
      return { title: '正在读取设备状态…', text: '已连接 Broker，正在订阅设备主题。', action: null };
    }
    if (conn !== 'connected' || !S.subscribed) {
      return {
        title: '尚未连接设备',
        text: '先到连接页填写 Broker 与操作员信息，连接成功后即可点按电源键。',
        action: 'connection',
      };
    }
    var st = S.deviceState;
    if (!st) {
      return { title: '等待设备状态…', text: '已连接 Broker，正在等待设备上报状态。', action: null };
    }
    if (!st.online) {
      return {
        title: '设备离线',
        text: '设备当前不在线（state.online=false）。请检查设备电源与网络；Broker 连接本身正常。',
        action: null,
      };
    }
    if (!st.calibrated) {
      return {
        title: '还没有完成初始校准',
        text: '先到校准页设置静止角度与按压角度并保存；设备启用舵机并进入就绪后，就可以点按测试。',
        action: 'calibration',
      };
    }
    if (!st.ready) {
      return {
        title: '设备暂时未就绪',
        text: '设备可能正在执行上一次动作或处于冷却中。请稍候；参数仍可在校准页尝试保存，但设备可能拒绝。',
        action: null,
      };
    }
    return null;
  }

  function probeStorage() {
    try {
      window.localStorage.setItem(STORAGE.probe, '1');
      var value = window.localStorage.getItem(STORAGE.probe);
      window.localStorage.removeItem(STORAGE.probe);
      return value === '1';
    } catch (error) {
      return false;
    }
  }

  function storageGet(key) {
    try {
      return { ok: true, value: window.localStorage.getItem(key) };
    } catch (error) {
      return { ok: false, value: null };
    }
  }

  function storageSet(key, value) {
    try {
      window.localStorage.setItem(key, value);
      return true;
    } catch (error) {
      return false;
    }
  }

  function storageRemove(key) {
    try {
      window.localStorage.removeItem(key);
      return true;
    } catch (error) {
      return false;
    }
  }

  function safeBrokerDisplay(rawUrl) {
    try {
      var url = new URL(String(rawUrl));
      return url.protocol + '//' + url.host + (url.pathname && url.pathname !== '/' ? url.pathname : '');
    } catch (error) {
      return '（Broker 地址）';
    }
  }

  // Never let a password (or anything derived from one) reach the page/log.
  // The panel itself never logs credentials; this is an additional guard in
  // case an error message ever echoes user input.
  function redact(value) {
    var text = value == null ? '' : String(value);
    var secrets = [];
    if (S.settings && typeof S.settings.password === 'string' && S.settings.password.length >= 3) {
      secrets.push(S.settings.password);
    }
    if (el.password && typeof el.password.value === 'string' && el.password.value.length >= 3) {
      secrets.push(el.password.value);
    }
    for (var i = 0; i < secrets.length; i++) {
      if (secrets[i] && text.indexOf(secrets[i]) !== -1) {
        text = text.split(secrets[i]).join('••••••');
      }
    }
    return text;
  }

  function log(text, tone) {
    var entry = {
      at: nowMs(),
      text: redact(String(text == null ? '' : text)).slice(0, 600),
      tone: tone || 'info',
    };
    S.logs.push(entry);
    if (S.logs.length > 200) S.logs.splice(0, S.logs.length - 200);
    if (S.initialized) renderLogs();
  }

  function showAlert(text) {
    S.alert = { tone: 'danger', text: String(text) };
  }

  // ---------------------------------------------------------------------------
  // Readiness / capability rules
  // ---------------------------------------------------------------------------

  function deviceActionable() {
    return !!(S.session && S.connection === 'connected' && S.subscribed &&
      S.deviceState && S.deviceState.online === true &&
      S.deviceState.ready === true && S.deviceState.calibrated === true);
  }

  function canTapNow() {
    return S.capabilityOk && S.storageOk && deviceActionable() && !S.pending;
  }

  function canForceOffNow() {
    return canTapNow() && !!S.deviceState && S.deviceState.force_off_enabled === true;
  }

  function canEditNow() {
    // Parameter / calibration editing is allowed whenever the device is
    // online and no local operation is pending - including when the device is
    // not calibrated or not ready yet.  Firmware accepts the first config/set
    // as initial calibration and may reject with busy/cooldown/storage_error
    // (handled like any other rejection).  Actions remain gated by
    // deviceActionable() (online + ready + calibrated).
    return !!(S.capabilityOk && S.storageOk && S.session && S.connection === 'connected' &&
      S.subscribed && S.deviceState && S.deviceState.online === true && !S.pending &&
      S.config && !S.syncWaiting);
  }

  function showLongHoldNow() {
    // Display condition (kept as before): force-off enabled + device config has
    // long_hold_ms.
    return Core.showLongHoldField(S.deviceState, S.config);
  }

  function includeLongHoldNow() {
    // Send condition: additionally requires calibrated === true.  The first
    // initial-calibration save never carries long_hold_ms.
    return Core.includeLongHoldInPayload(S.deviceState, S.config);
  }

  function saveButtonLabel() {
    return (S.deviceState && S.deviceState.calibrated === false)
      ? '保存并完成初始校准'
      : '保存并应用';
  }

  function editBlockReason() {
    if (!S.capabilityOk) return '当前页面无法生成安全操作 ID（需要 HTTPS 或 localhost），已禁用参数修改。';
    if (!S.storageOk) return '浏览器本地存储不可用，无法可靠保存未决记录，已禁用参数修改。';
    if (S.pending && Core.pendingIsUnresolved(S.pending)) return '结果未知，请先检查电脑并确认未决操作后再修改参数。';
    if (S.pending) return '有操作尚未结束，暂不可修改参数；请等待结果或先确认未决操作。';
    if (S.connection === 'connecting') return '正在连接 Broker…';
    if (S.connection === 'subscribing') return '已连接，正在订阅主题…';
    if (S.connection === 'error') return '连接失败，请修正连接信息后重试，再修改参数。';
    if (S.connection !== 'connected' || !S.subscribed) return '请先连接 MQTT Broker 并等待订阅完成，再修改参数。';
    if (!S.deviceState) return '等待设备上报状态…';
    if (!S.deviceState.online) return '设备离线，已禁用参数修改。';
    if (!S.config) return '等待设备上报当前配置…';
    if (S.syncWaiting) return '配置已应用，正在等待设备同步最新配置；同步完成前暂不可继续修改。';
    return '';
  }

  function actionBlockReason() {
    if (!S.capabilityOk) return '当前页面无法生成安全操作 ID（需要 HTTPS 或 localhost），已禁用操作。';
    if (!S.storageOk) return '浏览器本地存储不可用，无法可靠记录未决操作，已禁用操作。';
    if (S.pending && Core.pendingIsUnresolved(S.pending)) return '结果未知，请先检查电脑并确认未决操作后再继续。';
    if (S.pending) return '有操作尚未结束，请等待结果；不要重复点击。';
    if (S.connection === 'connecting') return '正在连接 Broker…';
    if (S.connection === 'subscribing') return '已连接，正在订阅主题…';
    if (S.connection === 'error') return '连接失败，请修正连接信息后重试。';
    if (S.connection !== 'connected' || !S.subscribed) return '请先连接 MQTT Broker 并等待订阅完成。';
    if (!S.deviceState) return '已连接，等待设备上报状态…';
    if (!S.deviceState.online) return '设备离线（state.online=false），无法操作。';
    if (!S.deviceState.calibrated) {
      return '设备尚未校准，动作按钮已禁用。请先在下方“设备参数与校准”完成“初始校准”并保存成功；设备进入就绪后再点按。';
    }
    if (!S.deviceState.ready) {
      return '设备尚未就绪（可能正忙/冷却中），动作按钮已禁用；参数修改仍可尝试保存在下方，设备可能以 busy/cooldown 拒绝。';
    }
    return '';
  }

  // ---------------------------------------------------------------------------
  // Draft helpers
  // ---------------------------------------------------------------------------

  function readConfigInputs() {
    var raw = {
      rest_deg: el.cfgRest.value,
      press_deg: el.cfgPress.value,
      tap_hold_ms: el.cfgTap.value,
    };
    if (includeLongHoldNow()) raw.long_hold_ms = el.cfgLong.value;
    return raw;
  }

  // Draft values as they should be validated/sent: if the long-hold field
  // became visible (and sendable) after the draft was created, fall back to
  // the device's current long_hold_ms; if it is hidden / not sendable (e.g.
  // uncalibrated initial calibration), it is omitted from the payload.
  function effectiveDraftValues() {
    if (!S.draft) return null;
    var values = Object.assign({}, S.draft.values);
    var includeLong = includeLongHoldNow();
    if (includeLong && !hasOwn(values, 'long_hold_ms') && S.config && hasOwn(S.config, 'long_hold_ms')) {
      values.long_hold_ms = String(S.config.long_hold_ms);
    }
    if (!includeLong) delete values.long_hold_ms;
    return values;
  }

  function syncDraftFromInputs() {
    if (!S.config) return;
    var raw = readConfigInputs();
    if (!S.draft) {
      S.draft = {
        baseRev: S.config.rev,
        basedOn: Core.valuesFromConfig(S.config),
        values: raw,
        dirty: true,
        conflict: false,
      };
    } else {
      S.draft.values = raw;
      S.draft.dirty = true;
    }
  }

  function currentValidation() {
    if (!S.draft || !canEditNow()) return null;
    return Core.validateConfigInput(effectiveDraftValues(), { includeLongHold: includeLongHoldNow() });
  }

  function canSaveNow() {
    if (!canEditNow() || !S.draft || !S.config || S.draft.conflict) return false;
    var validation = currentValidation();
    if (!validation || !validation.ok) return false;
    return !Core.configMatchesSubmitted(S.config, validation.values);
  }

  // ---------------------------------------------------------------------------
  // Persistence of settings / pending / last result
  // ---------------------------------------------------------------------------

  function persistSettings() {
    if (!S.settings) return true;
    var ok = storageSet(STORAGE.settings, JSON.stringify(S.settings));
    if (!ok) S.storageOk = false;
    return ok;
  }

  function persistPending() {
    if (!S.pending) {
      var removed = storageRemove(STORAGE.pending);
      if (!removed) {
        S.storageOk = false;
        showAlert('无法清除本地未决记录，请检查浏览器存储设置。');
      }
      return removed;
    }
    var ok = storageSet(STORAGE.pending, JSON.stringify(S.pending));
    if (!ok) {
      S.storageOk = false;
      showAlert('无法把未决操作写入本地存储；为避免丢失记录，相关操作已停止。请检查浏览器隐私/存储设置。');
    }
    return ok;
  }

  function persistLastResult() {
    if (!S.lastResult) {
      storageRemove(STORAGE.lastResult);
      return;
    }
    storageSet(STORAGE.lastResult, JSON.stringify(S.lastResult));
  }

  function ensureStorageForOperation() {
    var ok = probeStorage();
    S.storageOk = ok;
    if (!ok) {
      showAlert('浏览器本地存储不可用，无法可靠保存未决记录，未发送操作。');
    }
    return ok;
  }

  function loadLocalState() {
    S.storageOk = probeStorage();
    S.settings = null;
    S.pending = null;
    S.lastResult = null;
    if (!S.storageOk) {
      log('浏览器本地存储不可用，连接信息与未决记录无法持久化。', 'bad');
      return;
    }

    var rawSettings = storageGet(STORAGE.settings);
    if (rawSettings.ok && rawSettings.value) {
      try {
        var parsed = JSON.parse(rawSettings.value);
        var sanitized = Core.sanitizeStoredSettings(parsed);
        if (sanitized) {
          S.settings = sanitized;
          fillSettingsForm(sanitized);
        }
      } catch (error) {
        log('本机保存的连接配置无法解析，已忽略。', 'warn');
      }
    }

    var rawPending = storageGet(STORAGE.pending);
    if (rawPending.ok && rawPending.value !== null && rawPending.value !== '') {
      var restored = Core.restorePending(rawPending.value);
      if (restored.pending) {
        S.pending = restored.pending;
        if (S.pending.kind !== 'unknown') {
          S.lastResult = {
            kind: S.pending.kind === 'config' ? 'config' : 'cmd',
            action: S.pending.action || null,
            status: 'unknown',
            reason: S.pending.deviceReason || S.pending.unresolvedReason,
            generatedReason: S.pending.unresolvedReason,
            at: S.pending.unresolvedAt || nowMs(),
            id: S.pending.id,
          };
          persistLastResult();
        }
        log(restored.corrupted
          ? '发现损坏的未决记录，已进入未决锁定；请先检查电脑并确认。'
          : '发现上次未决的操作；请先检查电脑，并明确确认后才能继续。', 'warn');
      }
    } else {
      var rawResult = storageGet(STORAGE.lastResult);
      if (rawResult.ok && rawResult.value) {
        try {
          S.lastResult = Core.normalizeLastResult(rawResult.value);
        } catch (error) {
          S.lastResult = null;
        }
      }
    }

    if (S.settings) {
      log('已载入本机连接配置（密码已隐藏）：' + safeBrokerDisplay(S.settings.wsUrl) + '，设备 ' + S.settings.deviceId + '。');
    }
  }

  function fillSettingsForm(settings) {
    el.brokerUrl.value = settings ? settings.wsUrl || '' : '';
    el.username.value = settings ? settings.username || '' : '';
    el.password.value = settings ? settings.password || '' : '';
    el.deviceId.value = settings ? settings.deviceId || '' : '';
  }

  // ---------------------------------------------------------------------------
  // MQTT connection lifecycle
  // ---------------------------------------------------------------------------

  function makeClientId() {
    var bytes = new Uint8Array(6);
    try {
      window.crypto.getRandomValues(bytes);
    } catch (error) {
      // Extremely old browser: fall back to Math.random for the MQTT client id
      // only.  Operation IDs still strictly require crypto.randomUUID().
      for (var i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
    }
    var hex = '';
    for (var j = 0; j < bytes.length; j++) hex += pad2(bytes[j].toString(16));
    return 'rpb-panel-' + hex;
  }

  function mapMqttError(error) {
    var raw = error && error.message ? String(error.message) : '';
    var code = null;
    if (error && typeof error.code === 'number') code = error.code;
    else if (error && error.connack && typeof error.connack.returnCode === 'number') code = error.connack.returnCode;
    var message;
    if (code === 4) message = '认证失败：用户名或密码不正确。';
    else if (code === 5) message = '认证失败：用户名或密码错误，或该账号无权连接（请检查 Broker ACL）。';
    else if (code === 2) message = 'Broker 拒绝了客户端标识。';
    else if (code === 3) message = 'Broker 服务不可用。';
    else if (code === 1) message = 'MQTT 协议版本不被 Broker 接受。';
    else if (/bad username or password/i.test(raw)) message = '认证失败：用户名或密码不正确。';
    else if (/not authorized|unauthorized/i.test(raw)) message = '认证失败：该账号无权连接（请检查 Broker ACL）。';
    else if (/timeout|timed out/i.test(raw)) message = '连接超时：请检查 Broker 地址、网络与 WSS/TLS 配置。';
    else if (/certificate|self[- ]signed|\btls\b|\bssl\b/i.test(raw)) message = 'TLS 证书校验失败：请检查证书链、域名与系统时间。';
    else if (/websocket|socket|network|ECONN|ENOTFOUND/i.test(raw)) message = '无法连接到 Broker：请检查 WSS 地址、端口、网络与 TLS 配置。';
    else message = '连接失败' + (raw ? '：' + redact(raw) : '。');
    return { message: message, code: code, raw: raw };
  }

  function teardownSession(options) {
    options = options || {};
    var session = S.session;
    S.session = null;
    if (session) {
      if (session.connectTimer) { clearTimeout(session.connectTimer); session.connectTimer = null; }
      if (session.subscribeTimer) { clearTimeout(session.subscribeTimer); session.subscribeTimer = null; }
      try { session.client.removeAllListeners(); } catch (error) { /* ignore */ }
      try { session.client.end(true); } catch (error) { /* ignore */ }
    }
    S.subscribed = false;
    S.connection = 'disconnected';
    S.routeAfterConnect = false;
    if (options.clearDevice !== false) {
      S.deviceState = null;
      S.stateAt = 0;
      S.config = null;
      S.configAt = 0;
      S.syncWaiting = null;
    }
    if (options.dismissDialog) dismissDialog();
  }

  function connect() {
    teardownSession({ clearDevice: true, dismissDialog: true });
    var settings = S.settings;
    if (!settings) return;
    if (!mqttAvailable()) {
      S.connection = 'error';
      S.connectError = 'MQTT 客户端库未加载（vendor/mqtt.min.js），无法连接 Broker。';
      log(S.connectError, 'bad');
      render();
      return;
    }
    var topics;
    try {
      topics = Core.buildTopics(settings.deviceId);
    } catch (error) {
      S.connection = 'error';
      S.connectError = '设备 ID 无效，无法构造主题。';
      render();
      return;
    }

    S.connection = 'connecting';
    S.subscribed = false;
    S.connectError = null;
    S.settingsError = null;
    S.alert = null;

    var client;
    try {
      client = window.mqtt.connect(settings.wsUrl, {
        clientId: makeClientId(),
        username: settings.username,
        password: settings.password,
        clean: true,
        protocolVersion: 4,
        keepalive: 30,
        connectTimeout: timeouts.connectMs,
        reconnectPeriod: 0,
        resubscribe: false,
        queueQoSZero: false,
        rejectUnauthorized: true,
      });
    } catch (error) {
      var info = mapMqttError(error);
      S.connection = 'error';
      S.connectError = info.message;
      log('连接失败：' + info.message, 'bad');
      render();
      return;
    }

    var session = {
      client: client,
      topics: topics,
      subscribed: false,
      errorMessage: '',
      connectTimer: null,
      subscribeTimer: null,
    };
    S.session = session;
    S.routeAfterConnect = true;
    log('正在连接 Broker：' + safeBrokerDisplay(settings.wsUrl) + '（设备 ' + settings.deviceId + '）' +
      (Core.pendingIsUnresolved(S.pending) ? '。注意：仅重新连接以查看状态，不会重发未决操作。' : '。'));

    session.connectTimer = setTimeout(function () {
      if (S.session !== session) return;
      if (S.connection === 'connecting') {
        failSession(session, '连接超时：请检查 Broker 地址、网络与 WSS/TLS 配置。');
      }
    }, timeouts.connectMs + 500);

    client.on('connect', function () {
      if (S.session !== session) return;
      if (session.connectTimer) { clearTimeout(session.connectTimer); session.connectTimer = null; }
      S.connection = 'subscribing';
      log('已连接 Broker，正在订阅 state / config / event（QoS 1）…');
      render();

      session.subscribeTimer = setTimeout(function () {
        if (S.session !== session) return;
        if (!S.subscribed) failSession(session, '订阅超时：Broker 没有在限定时间内确认订阅。');
      }, timeouts.subscribeMs);

      var wanted = [topics.state, topics.config, topics.event];
      try {
        client.subscribe(wanted, { qos: 1 }, function (err, granted) {
          if (S.session !== session) return;
          if (session.subscribeTimer) { clearTimeout(session.subscribeTimer); session.subscribeTimer = null; }
          if (err) {
            failSession(session, '订阅失败：' + redact(String(err.message || err)) + '（请检查 Broker ACL 是否允许订阅 state、config、event）');
            return;
          }
          var list = Array.isArray(granted) ? granted : [];
          var bad = [];
          wanted.forEach(function (topic) {
            var match = null;
            for (var i = 0; i < list.length; i++) {
              if (list[i] && list[i].topic === topic) { match = list[i]; break; }
            }
            if (!match || match.qos === 128 || match.qos === undefined || match.qos === null || match.qos > 1) {
              bad.push(topic);
            }
          });
          if (bad.length) {
            failSession(session, 'Broker 拒绝或未确认订阅：' + bad.join('、') + '（请检查 ACL 是否允许订阅这三类主题）');
            return;
          }
          session.subscribed = true;
          S.subscribed = true;
          S.connection = 'connected';
          S.connectError = null;
          log('订阅成功：state、config、event（QoS 1）。', 'ok');
          render();
        });
      } catch (error) {
        failSession(session, '订阅失败：' + redact(String(error.message || error)));
      }
    });

    client.on('message', function (topic, payload) {
      if (S.session !== session) return;
      handleMessage(session, topic, payload);
    });

    client.on('error', function (error) {
      if (S.session !== session) return;
      var info = mapMqttError(error);
      session.errorMessage = info.message;
      log('连接错误：' + info.message + (info.raw && info.raw !== info.message ? '（' + redact(info.raw) + '）' : ''), 'bad');
      if (Core.pendingIsActive(S.pending)) {
        enterUnresolved('connection_lost');
        return;
      }
      teardownSession({ clearDevice: true, dismissDialog: false });
      S.connection = 'error';
      S.connectError = info.message;
      render();
    });

    client.on('close', function () {
      if (S.session !== session) return;
      var active = Core.pendingIsActive(S.pending);
      var errMsg = session.errorMessage;
      teardownSession({ clearDevice: true, dismissDialog: false });
      if (active) {
        enterUnresolved('connection_lost');
        return;
      }
      S.connection = errMsg ? 'error' : 'disconnected';
      S.connectError = errMsg || '连接已断开（Broker 关闭了连接或网络中断），请重新连接。';
      log(S.connectError, 'warn');
      render();
    });

    render();
  }

  function failSession(session, message) {
    if (S.session !== session) return;
    session.errorMessage = message;
    if (Core.pendingIsActive(S.pending)) {
      enterUnresolved('connection_lost');
      return;
    }
    teardownSession({ clearDevice: true, dismissDialog: false });
    S.connection = 'error';
    S.connectError = message;
    log(message, 'bad');
    render();
  }

  // ---------------------------------------------------------------------------
  // Incoming MQTT messages
  // ---------------------------------------------------------------------------

  function decodePayload(payload) {
    if (typeof payload === 'string') return payload;
    if (typeof TextDecoder !== 'undefined') {
      return new TextDecoder('utf-8', { fatal: false }).decode(payload);
    }
    return String(payload);
  }

  function handleMessage(session, topic, payload) {
    if (S.session !== session) return;
    var text;
    try {
      if (payload === null || payload === undefined) return;
      text = decodePayload(payload);
    } catch (error) {
      log('收到无法解码的消息，已忽略。', 'warn');
      return;
    }
    if (text.length > 8192) {
      log('收到过大的消息（超过 8192 字符），已忽略。', 'warn');
      return;
    }
    if (topic === session.topics.state) {
      var stateResult = Core.parseState(text);
      if (!stateResult.ok) {
        log('忽略无效的 state 消息：' + stateResult.error, 'warn');
        return;
      }
      handleState(stateResult.value);
    } else if (topic === session.topics.config) {
      var configResult = Core.parseConfig(text);
      if (!configResult.ok) {
        log('忽略无效的 config 消息：' + configResult.error + '（保留上一份配置）', 'warn');
        return;
      }
      handleConfig(configResult.value);
    } else if (topic === session.topics.event) {
      var eventResult = Core.parseEvent(text);
      if (!eventResult.ok) {
        log('忽略无效的 event 消息：' + eventResult.error, 'warn');
        return;
      }
      handleEvent(eventResult.value);
    }
    // Any other topic is ignored; the client only subscribes to the three
    // topics above, and a broker could deliver extra messages for wildcard
    // subscriptions (not used here).
  }

  function handleState(state) {
    dismissDialog();
    S.deviceState = state;
    S.stateAt = nowMs();
    log('设备状态：在线=' + (state.online ? '是' : '否') +
      '，就绪=' + (state.ready ? '是' : '否') +
      '，已校准=' + (state.calibrated ? '是' : '否') +
      '，强制关机=' + (state.force_off_enabled ? '可用' : '不可用') +
      '，固件=' + state.fw + '。');
    // First state after a manual connect decides the landing tab:
    // uncalibrated -> 校准; calibrated (or ready) -> 控制.  Never steal focus
    // while an unresolved gate is active.
    if (S.routeAfterConnect) {
      S.routeAfterConnect = false;
      var target = Core.pendingIsUnresolved(S.pending)
        ? 'control'
        : (state.calibrated === false ? 'calibration' : 'control');
      if (S.activeTab !== target) {
        S.activeTab = target;
        try { window.scrollTo(0, 0); } catch (error) { /* ignore */ }
      }
    }
    render();
  }

  function handleConfig(config) {
    dismissDialog();
    S.config = config;
    S.configAt = nowMs();
    var prev = S.syncWaiting;
    if (prev) {
      S.syncWaiting = null;
      log('已收到设备同步的最新配置（rev ' + config.rev + '）。', 'ok');
    }
    if (S.pending && S.pending.kind === 'config' && Core.pendingIsActive(S.pending)) {
      S.pending.configArrivedDuringPending = true;
      persistPending();
      S.draft = null;
      log('收到设备配置：rev ' + config.rev + '（参数操作仍在等待结果）。');
    } else if (S.draft && S.draft.dirty) {
      var conflict = config.rev !== S.draft.baseRev || !Core.sameConfigValues(config, S.draft.basedOn);
      if (conflict) {
        if (!S.draft.conflict) {
          log('设备配置已更新（草稿基于 rev ' + S.draft.baseRev + '，设备当前 rev ' + config.rev + '）；已原样保留未保存草稿，未静默覆盖。', 'warn');
        }
        S.draft.conflict = true;
      } else {
        log('收到设备配置：rev ' + config.rev + '（本地未保存草稿仍保留）。');
      }
    } else {
      S.draft = null;
      log('收到设备配置：rev ' + config.rev + '，静止 ' + formatDeg(config.rest_deg) +
        '，按压 ' + formatDeg(config.press_deg) + '，点按 ' + config.tap_hold_ms + ' ms' +
        (hasOwn(config, 'long_hold_ms') ? '，长按 ' + config.long_hold_ms + ' ms' : '') + '。');
    }
    render();
  }

  function handleEvent(event) {
    var pending = S.pending;
    if (!pending || pending.id !== event.id) {
      log('忽略与当前未决操作不匹配的事件：' + event.stage +
        (event.reason ? '（' + Core.describeReason(event.reason) + '）' : '') +
        '，ID ' + shortId(event.id) + '。');
      return;
    }

    if (pending.stage === 'unresolved') {
      pending.lateEvent = { stage: event.stage, reason: event.reason || '', at: nowMs() };
      persistPending();
      log('收到未决操作的后续事件 ' + event.stage +
        (event.reason ? '（' + Core.describeReason(event.reason) + '）' : '') +
        '；仍需你检查电脑并明确确认，不会自动解除锁定。', 'warn');
      render();
      return;
    }

    if (event.stage === 'accepted') {
      if (pending.stage === 'accepted') {
        log('收到重复的 accepted 事件，已忽略。');
        return;
      }
      dismissDialog();
      clearPendingTimer();
      pending.stage = 'accepted';
      pending.acceptedAt = nowMs();
      pending.publishDeadline = null;
      pending.acceptDeadline = null;
      pending.resultDeadline = pending.acceptedAt + timeouts.resultMs;
      persistPending();
      armPendingTimer();
      log('设备已接受操作，等待执行结果…', 'ok');
      render();
      return;
    }

    // Terminal stages: done | rejected | unknown.  They are accepted from any
    // active stage so a missing "accepted" event cannot strand a known result.
    dismissDialog();
    var wasConfig = pending.kind === 'config';
    var baseRev = pending.baseRev;
    var submittedValues = pending.values;
    var basedOn = pending.basedOn;
    var rawValues = pending.raw;
    var configArrived = pending.configArrivedDuringPending === true;
    var action = pending.action || null;

    if (event.stage === 'done') {
      clearPendingTimer();
      finishPending();
      S.lastResult = {
        kind: wasConfig ? 'config' : 'cmd',
        action: action,
        status: 'done',
        reason: event.reason || '',
        generatedReason: '',
        at: nowMs(),
        id: event.id,
      };
      persistLastResult();
      S.alert = null;
      log((wasConfig ? '参数已保存并应用' : '操作已完成') + '（ID ' + shortId(event.id) + '）。', 'ok');
      if (wasConfig && !configArrived) {
        if (!S.config || !Core.configMatchesSubmitted(S.config, submittedValues)) {
          S.syncWaiting = { baseRev: baseRev, values: submittedValues, since: nowMs() };
          log('等待设备同步最新配置；收到后即可继续修改。', 'warn');
        }
      }
      render();
      return;
    }

    if (event.stage === 'rejected') {
      clearPendingTimer();
      finishPending();
      S.lastResult = {
        kind: wasConfig ? 'config' : 'cmd',
        action: action,
        status: 'rejected',
        reason: event.reason || '',
        generatedReason: '',
        at: nowMs(),
        id: event.id,
      };
      persistLastResult();
      if (wasConfig && S.config && rawValues) {
        S.draft = {
          baseRev: baseRev,
          basedOn: basedOn || Core.valuesFromConfig(S.config),
          values: Object.assign({}, rawValues),
          dirty: true,
          conflict: S.config.rev !== baseRev || !Core.sameConfigValues(S.config, basedOn),
        };
        log('设备拒绝了参数修改；草稿已保留，可在修正后重试（会生成新的操作 ID）。', 'warn');
      }
      log('设备拒绝了操作：' + (event.reason ? Core.describeReason(event.reason) : '未提供原因') + '。', 'warn');
      render();
      return;
    }

    // event.stage === 'unknown'
    enterUnresolved('unknown_event', { deviceReason: event.reason || '' });
  }

  // ---------------------------------------------------------------------------
  // Pending-operation timers and transitions
  // ---------------------------------------------------------------------------

  function clearPendingTimer() {
    if (S.pendingTimer) {
      clearTimeout(S.pendingTimer);
      S.pendingTimer = null;
    }
  }

  function armPendingTimer() {
    clearPendingTimer();
    var pending = S.pending;
    if (!pending || pending.stage === 'unresolved') return;
    var deadlines = [];
    if (pending.stage === 'publishing' && pending.publishDeadline) deadlines.push(pending.publishDeadline);
    if (pending.stage === 'waiting_accept' && pending.acceptDeadline) deadlines.push(pending.acceptDeadline);
    if (pending.stage === 'accepted' && pending.resultDeadline) deadlines.push(pending.resultDeadline);
    if (!deadlines.length) return;
    var next = Math.min.apply(null, deadlines);
    var delay = Math.max(0, next - nowMs()) + 15;
    S.pendingTimer = setTimeout(checkPendingTimeouts, delay);
  }

  function checkPendingTimeouts() {
    S.pendingTimer = null;
    var pending = S.pending;
    if (!pending || pending.stage === 'unresolved') return;
    var now = nowMs();
    if (pending.stage === 'publishing' && pending.publishDeadline && now >= pending.publishDeadline) {
      enterUnresolved('publish_timeout');
      return;
    }
    if (pending.stage === 'waiting_accept' && pending.acceptDeadline && now >= pending.acceptDeadline) {
      enterUnresolved('accept_timeout');
      return;
    }
    if (pending.stage === 'accepted' && pending.resultDeadline && now >= pending.resultDeadline) {
      enterUnresolved('result_timeout');
      return;
    }
    armPendingTimer();
  }

  function finishPending() {
    clearPendingTimer();
    S.pending = null;
    persistPending();
  }

  function enterUnresolved(reason, extra) {
    if (!S.pending || S.pending.stage === 'unresolved') return;
    var pending = S.pending;
    extra = extra || {};
    clearPendingTimer();
    pending.stage = 'unresolved';
    pending.unresolvedReason = reason || 'unknown';
    pending.unresolvedAt = nowMs();
    pending.unresolvedDetail = extra.detail ? Core.cleanText(redact(extra.detail), 300) : '';
    pending.deviceReason = extra.deviceReason ? Core.cleanText(extra.deviceReason, 200) : '';
    pending.lateEvent = pending.lateEvent || null;
    S.lastResult = {
      kind: pending.kind === 'config' ? 'config' : 'cmd',
      action: pending.action || null,
      status: 'unknown',
      reason: pending.deviceReason || pending.unresolvedReason,
      generatedReason: pending.unresolvedReason,
      at: pending.unresolvedAt,
      id: pending.id,
    };
    persistLastResult();
    persistPending();
    dismissDialog();
    log('结果未知，请先检查电脑（' + Core.describeReason(pending.unresolvedReason) + '）。已停止连接，不会自动重发。', 'bad');
    // Tear the connection down immediately.  With auto-reconnect disabled and
    // a fresh client used for every manual reconnect, MQTT.js cannot flush an
    // inflight QoS1 publish behind our back.
    teardownSession({ clearDevice: true, dismissDialog: false });
    S.connection = 'disconnected';
    S.connectError = null;
    S.alert = null;
    if (S.activeTab !== 'control') {
      S.activeTab = 'control';
      try { window.scrollTo(0, 0); } catch (error) { /* ignore */ }
    }
    render();
  }

  function acknowledgeUnresolved() {
    if (!Core.pendingIsUnresolved(S.pending)) {
      render();
      return;
    }
    var pending = S.pending;
    var wasConfig = pending.kind === 'config';
    var reason = pending.deviceReason || pending.unresolvedReason;
    var generated = pending.unresolvedReason;
    var id = pending.id;
    var action = pending.action || null;
    clearPendingTimer();
    S.pending = null;
    persistPending();
    if (wasConfig) {
      // The submitted draft is dropped on purpose: after an unknown result the
      // form must reflect the device's current config again (or stay empty until
      // the latest config is received), never silently re-apply old inputs.
      S.draft = null;
      S.syncWaiting = null;
    }
    S.lastResult = {
      kind: wasConfig ? 'config' : 'cmd',
      action: action,
      status: 'acknowledged',
      reason: reason,
      generatedReason: generated,
      at: nowMs(),
      id: id,
    };
    persistLastResult();
    S.alert = null;
    log('已人工确认结束未决操作（ID ' + shortId(id) + '）；未重发指令，未生成新 ID 代发。', 'warn');
    render();
  }

  // ---------------------------------------------------------------------------
  // Starting operations
  // ---------------------------------------------------------------------------

  function newOperationId() {
    if (!S.capabilityOk || typeof window.crypto === 'undefined' || typeof window.crypto.randomUUID !== 'function') {
      return null;
    }
    try {
      var id = window.crypto.randomUUID();
      return Core.isValidUuid(id) ? id : null;
    } catch (error) {
      return null;
    }
  }

  function startOperation(kind, payload, extra) {
    if (!ensureStorageForOperation()) {
      render();
      return false;
    }
    if (kind === 'cmd' && payload.action === 'force_off' && !canForceOffNow()) {
      showAlert('设备状态已变化，未发送强制关机。');
      render();
      return false;
    }
    if (kind === 'cmd' && !canTapNow()) {
      showAlert('设备状态已变化，未发送操作。');
      render();
      return false;
    }
    if (kind === 'config' && !canEditNow()) {
      showAlert('设备状态已变化，未发送参数。');
      render();
      return false;
    }
    var session = S.session;
    if (!session || S.connection !== 'connected' || !S.subscribed) {
      showAlert('连接尚未就绪，未发送操作。');
      render();
      return false;
    }
    var topic = kind === 'config' ? session.topics.configSet : session.topics.cmd;
    var pending = {
      v: Core.PROTOCOL_VERSION,
      id: payload.id,
      kind: kind,
      action: kind === 'cmd' ? payload.action : null,
      deviceId: S.settings.deviceId,
      topicPrefix: session.topics.prefix,
      payload: payload,
      stage: 'publishing',
      createdAt: nowMs(),
      exp: payload.exp,
      publishDeadline: nowMs() + timeouts.publishMs,
      configArrivedDuringPending: false,
    };
    if (kind === 'config') {
      pending.baseRev = extra.baseRev;
      pending.values = extra.values;
      pending.raw = extra.raw;
      pending.basedOn = extra.basedOn;
    }

    S.pending = pending;
    S.alert = null;
    if (!persistPending()) {
      S.pending = null;
      // Do not leave a half-written record behind.
      storageRemove(STORAGE.pending);
      render();
      return false;
    }
    if (kind === 'config') {
      // The draft has become a submitted operation; the form now follows the
      // device config again while inputs stay disabled by the pending state.
      S.draft = null;
      S.syncWaiting = null;
    }
    log(kind === 'config'
      ? '正在保存参数（操作 ID ' + shortId(payload.id) + '）…'
      : '正在发送“' + actionLabel(payload.action) + '”（操作 ID ' + shortId(payload.id) + '）…');
    armPendingTimer();
    render();

    try {
      session.client.publish(topic, JSON.stringify(payload), { qos: 1, retain: false }, function (err) {
        if (S.session !== session) return;
        if (S.pending !== pending) return;
        if (pending.stage === 'unresolved') return;
        if (err) {
          enterUnresolved('publish_failed', { detail: redact(String(err.message || err)) });
          return;
        }
        if (pending.stage !== 'publishing') return; // accepted may have raced ahead
        pending.stage = 'waiting_accept';
        pending.publishDeadline = null;
        pending.acceptDeadline = nowMs() + timeouts.acceptMs;
        pending.publishAckedAt = nowMs();
        persistPending();
        armPendingTimer();
        log('Broker 已确认收到发布，等待设备接受…');
        render();
      });
    } catch (error) {
      enterUnresolved('publish_failed', { detail: redact(String(error.message || error)) });
    }
    return true;
  }

  function handleTapClick() {
    if (!canTapNow()) {
      render();
      return;
    }
    var id = newOperationId();
    if (!id) {
      showAlert('无法生成安全操作 ID（需要 HTTPS 或 localhost，且浏览器需支持 crypto.randomUUID）。未发送操作。');
      render();
      return;
    }
    var payload;
    try {
      payload = Core.buildCmdPayload('tap', id, nowMs());
    } catch (error) {
      showAlert('无法构造点按指令，未发送操作。');
      render();
      return;
    }
    startOperation('cmd', payload);
  }

  function sendForceOff() {
    if (!canForceOffNow()) {
      showAlert('设备状态已变化（强制关机不可用或设备未就绪），未发送操作。');
      render();
      return;
    }
    var id = newOperationId();
    if (!id) {
      showAlert('无法生成安全操作 ID（需要 HTTPS 或 localhost）。未发送操作。');
      render();
      return;
    }
    var payload;
    try {
      payload = Core.buildCmdPayload('force_off', id, nowMs());
    } catch (error) {
      showAlert('无法构造强制关机指令，未发送操作。');
      render();
      return;
    }
    startOperation('cmd', payload);
  }

  function handleForceOffClick() {
    if (!canForceOffNow()) {
      render();
      return;
    }
    var longHold = S.config && hasOwn(S.config, 'long_hold_ms') ? S.config.long_hold_ms : null;
    var duration = longHold ? '约 ' + formatSeconds(longHold) + ' 秒' : '一段时间';
    openConfirm({
      title: '确认强制关机？',
      lines: [
        '即将向设备发送“强制关机”指令：模拟长按电源键' + duration + '。',
        '本页只是操作电源键，不是电脑状态开关；效果取决于电脑当前状态与系统设置。',
      ],
      warning: '请确认你确实要在电脑上执行强制关机。',
      note: '仅在你已检查电脑状态后确认。',
      confirmLabel: '确认发送强制关机',
      tone: 'danger',
      onConfirm: sendForceOff,
    });
  }

  function handleSaveClick(event) {
    if (event) event.preventDefault();
    if (!canEditNow()) {
      render();
      return;
    }
    if (!S.config) {
      showAlert('尚未收到设备当前配置，无法保存。');
      render();
      return;
    }
    if (!S.draft) {
      var rawNow = readConfigInputs();
      var quick = Core.validateConfigInput(rawNow, { includeLongHold: includeLongHoldNow() });
      if (quick.ok && !Core.configMatchesSubmitted(S.config, quick.values)) {
        S.draft = {
          baseRev: S.config.rev,
          basedOn: Core.valuesFromConfig(S.config),
          values: rawNow,
          dirty: true,
          conflict: false,
        };
      } else {
        showAlert('还没有修改参数。');
        render();
        return;
      }
    } else {
      syncDraftFromInputs();
    }
    if (S.draft.conflict) {
      showAlert('设备配置已更新，请先处理配置冲突后再保存。');
      render();
      return;
    }
    var includeLong = includeLongHoldNow();
    var validation = Core.validateConfigInput(effectiveDraftValues(), { includeLongHold: includeLong });
    if (!validation.ok) {
      render();
      return;
    }
    if (Core.configMatchesSubmitted(S.config, validation.values)) {
      showAlert('参数没有变化，无需保存。');
      render();
      return;
    }

    var baseRev = S.draft.baseRev;
    var basedOn = S.draft.basedOn;
    var restChanged = validation.values.rest_deg !== S.config.rest_deg;

    function doSend() {
      if (!canEditNow() || !S.config || !S.draft || S.draft.conflict) {
        showAlert('设备状态或配置已变化，未发送参数；请重新检查后保存。');
        render();
        return;
      }
      if (S.config.rev !== baseRev || !Core.sameConfigValues(S.config, basedOn)) {
        S.draft.conflict = true;
        showAlert('设备配置在此期间已更新，未发送参数；请先处理配置冲突。');
        render();
        return;
      }
      var includeLongNow = includeLongHoldNow();
      if (includeLongNow !== includeLong) {
        showAlert('设备的校准状态或强制关机能力已变化，未发送参数；请重新点击“' + saveButtonLabel() + '”。');
        render();
        return;
      }
      syncDraftFromInputs();
      var finalRaw = effectiveDraftValues();
      var finalValidation = Core.validateConfigInput(finalRaw, { includeLongHold: includeLongNow });
      if (!finalValidation.ok) {
        showAlert('参数校验未通过，未发送；请修正后重试。');
        render();
        return;
      }
      if (Core.configMatchesSubmitted(S.config, finalValidation.values)) {
        showAlert('参数没有变化，无需保存。');
        render();
        return;
      }
      var id = newOperationId();
      if (!id) {
        showAlert('无法生成安全操作 ID（需要 HTTPS 或 localhost）。未发送参数。');
        render();
        return;
      }
      var payload;
      try {
        payload = Core.buildConfigPayload({
          id: id,
          nowMs: nowMs(),
          baseRev: baseRev,
          values: finalValidation.values,
          includeLongHold: includeLongNow,
        });
      } catch (error) {
        showAlert('无法构造参数保存指令，未发送。');
        render();
        return;
      }
      startOperation('config', payload, {
        baseRev: baseRev,
        values: finalValidation.values,
        raw: finalRaw,
        basedOn: basedOn,
      });
    }

    if (restChanged) {
      var uncalibrated = !!(S.deviceState && S.deviceState.calibrated === false);
      var saveLabel = saveButtonLabel();
      openConfirm({
        title: uncalibrated ? '确认修改静止角度并开始初始校准？' : '确认修改静止角度？',
        lines: [
          '静止角度将从 ' + formatDeg(S.config.rest_deg) + ' 改为 ' + formatDeg(validation.values.rest_deg) + '。',
          uncalibrated
            ? '其余参数也会一并保存，用于完成初始校准。'
            : '其余参数也会一并保存并应用到设备。',
          uncalibrated
            ? '首次保存会启用舵机并转到新的静止位；请先确认舵机已脱开电脑或使用假按钮，且活动范围内没有障碍。'
            : '保存后设备会按新参数动作，请确认设备活动范围内没有障碍。',
        ],
        warning: uncalibrated ? '修改静止角度需要二次确认；初始校准会启用舵机。' : '修改静止角度需要二次确认。',
        confirmLabel: uncalibrated ? '确认保存并完成初始校准' : ('确认' + saveLabel),
        tone: 'primary',
        onConfirm: doSend,
      });
    } else {
      doSend();
    }
  }

  function handleConfigInput() {
    if (!canEditNow() || !S.config) {
      render();
      return;
    }
    var raw = readConfigInputs();
    if (!S.draft) {
      S.draft = {
        baseRev: S.config.rev,
        basedOn: Core.valuesFromConfig(S.config),
        values: raw,
        dirty: true,
        conflict: false,
      };
    } else {
      S.draft.values = raw;
      S.draft.dirty = true;
    }
    S.alert = null;
    render();
  }

  // ---------------------------------------------------------------------------
  // Connection / settings handlers
  // ---------------------------------------------------------------------------

  function clearSettingsInvalid() {
    [el.brokerUrl, el.username, el.password, el.deviceId].forEach(function (input) {
      input.removeAttribute('aria-invalid');
    });
  }

  function markSettingsInvalid(errors) {
    var map = { wsUrl: el.brokerUrl, username: el.username, password: el.password, deviceId: el.deviceId };
    var first = null;
    Object.keys(map).forEach(function (key) {
      if (errors[key]) {
        map[key].setAttribute('aria-invalid', 'true');
        if (!first) first = map[key];
      } else {
        map[key].removeAttribute('aria-invalid');
      }
    });
    if (first) {
      try { first.focus(); } catch (error) { /* ignore */ }
    }
  }

  function handleConnectClick(event) {
    if (event) event.preventDefault();
    if (S.connection === 'connecting' || S.connection === 'subscribing' || S.connection === 'connected') {
      return;
    }
    var raw = {
      wsUrl: el.brokerUrl.value,
      username: el.username.value,
      password: el.password.value,
      deviceId: el.deviceId.value,
    };
    var check = Core.validateSettingsInput(raw);
    if (!check.ok) {
      S.settingsError = Object.keys(check.errors).map(function (key) { return check.errors[key]; }).join('\n');
      S.connectError = null;
      markSettingsInvalid(check.errors);
      render();
      return;
    }
    clearSettingsInvalid();
    S.settingsError = null;
    S.connectError = null;
    S.alert = null;
    S.settings = check.settings;
    var persisted = persistSettings();
    if (!persisted) {
      S.storageOk = false;
      showAlert('无法把连接配置写入 localStorage；未决记录也无法持久化，发送操作已被禁用。请检查浏览器隐私/存储设置。');
    }
    connect();
  }

  function handleDisconnectClick() {
    if (S.connection === 'connecting' || S.connection === 'subscribing') {
      var activeDuringConnect = Core.pendingIsActive(S.pending);
      teardownSession({ clearDevice: true, dismissDialog: true });
      S.connection = 'disconnected';
      S.connectError = null;
      log('已取消连接。', 'warn');
      if (activeDuringConnect) enterUnresolved('user_disconnect');
      else render();
      return;
    }
    if (S.connection !== 'connected') {
      render();
      return;
    }
    if (Core.pendingIsActive(S.pending)) {
      openConfirm({
        title: '操作尚未结束，仍要断开？',
        lines: [
          '当前操作还没有收到最终结果。断开后，它会变为“结果未知，请先检查电脑”。',
          '你必须先确认电脑的实际状态，才能结束未决记录并进行新的操作；页面不会自动重发该操作。',
        ],
        warning: '断开连接会让本次操作的结果变为未知。',
        confirmLabel: '断开并标记为结果未知',
        tone: 'danger',
        onConfirm: function () { enterUnresolved('user_disconnect'); },
      });
      return;
    }
    teardownSession({ clearDevice: true, dismissDialog: true });
    S.connection = 'disconnected';
    S.connectError = null;
    log('已断开与 Broker 的连接。', 'warn');
    render();
  }

  function clearLocalConfig() {
    var active = Core.pendingIsActive(S.pending);
    if (active) {
      enterUnresolved('config_cleared');
    } else {
      teardownSession({ clearDevice: true, dismissDialog: true });
      S.connection = 'disconnected';
      S.connectError = null;
      S.syncWaiting = null;
    }
    var pendingRemains = !!S.pending;
    S.settings = null;
    S.draft = null;
    S.syncWaiting = null;
    S.deviceState = null;
    S.stateAt = 0;
    S.config = null;
    S.configAt = 0;
    S.settingsError = null;
    S.connectError = null;
    S.alert = null;
    clearSettingsInvalid();
    fillSettingsForm(null);
    var removed = storageRemove(STORAGE.settings);
    if (!removed) {
      showAlert('无法清除 localStorage 中的连接配置，请检查浏览器设置后手动清除。');
      log('清除连接配置失败：localStorage 不可用。', 'bad');
    }
    S.connection = 'disconnected';
    S.routeAfterConnect = false;
    if (S.activeTab !== 'connection') {
      S.activeTab = 'connection';
      try { window.scrollTo(0, 0); } catch (error) { /* ignore */ }
    }
    log('已清除本机连接配置（Broker 地址、用户名、密码、设备 ID）。' +
      (pendingRemains ? '未决操作记录仍保留，仍需你先确认已检查电脑。' : ''), 'warn');
    render();
  }

  function handleClearClick() {
    var active = Core.pendingIsActive(S.pending);
    var unresolved = Core.pendingIsUnresolved(S.pending);
    var lines = [
      '将清除本机保存的 Broker 地址、用户名、密码、设备 ID，并断开当前连接。',
    ];
    if (active) {
      lines.push('当前有操作尚未结束：清除后会被标记为“结果未知，请先检查电脑”，你必须先确认电脑实际状态才能继续。');
    } else if (unresolved) {
      lines.push('当前有未决操作：清除连接配置不会清除该未决记录，你仍需先确认已检查电脑才能进行新操作。');
    }
    lines.push('未决操作记录与最近结果不会因此删除。');
    openConfirm({
      title: '清除本机连接配置？',
      lines: lines,
      warning: (active || unresolved) ? '未决记录仍会保留，需要你明确确认后才能继续。' : '',
      confirmLabel: '清除本机配置',
      tone: 'danger',
      onConfirm: clearLocalConfig,
    });
  }

  function handleConfirmUnresolvedClick() {
    if (!Core.pendingIsUnresolved(S.pending)) return;
    var pending = S.pending;
    openConfirm({
      title: '确认已检查电脑？',
      lines: [
        '操作“' + pendingDisplayName(pending) + '”（设备 ' + (pending.deviceId || '未知') + '）的结果未知，请先检查电脑。',
        '请到电脑前确认它当前的实际状态。此确认不会重发指令，也不会向设备发送任何消息；它只会结束本地未决记录。',
        '确认后如需再次操作，会生成新的操作 ID。',
      ],
      warning: '只有在你已经确认电脑实际状态后，才结束此未决记录。',
      confirmLabel: '我已检查电脑，结束未决操作',
      cancelLabel: '暂不确认',
      tone: 'danger',
      onConfirm: acknowledgeUnresolved,
    });
  }

  // ---------------------------------------------------------------------------
  // Draft conflict / discard flows
  // ---------------------------------------------------------------------------

  function handleDiscardDraftClick() {
    if (!S.draft) return;
    var target = S.config ? '恢复为设备当前配置（rev ' + S.config.rev + '）' : '清空输入框';
    openConfirm({
      title: '放弃未保存的修改？',
      lines: ['输入框将' + target + '；此操作只影响本地草稿，不会发送任何指令。'],
      warning: '本地未保存的修改将丢失。',
      confirmLabel: '放弃修改',
      tone: 'danger',
      onConfirm: function () {
        S.draft = null;
        S.alert = null;
        log('已放弃本地未保存的参数草稿。');
        render();
      },
    });
  }

  function handleLoadDeviceClick() {
    if (!S.config) return;
    openConfirm({
      title: '载入设备最新配置？',
      lines: ['将放弃本地未保存的草稿，并把输入框恢复为设备当前配置（rev ' + S.config.rev + '）。', '不会发送任何指令。'],
      warning: '本地草稿将被丢弃。',
      confirmLabel: '载入设备配置',
      tone: 'danger',
      onConfirm: function () {
        S.draft = null;
        S.alert = null;
        log('已载入设备最新配置（rev ' + (S.config ? S.config.rev : '?') + '），放弃本地草稿。');
        render();
      },
    });
  }

  function handleKeepDraftClick() {
    if (!S.config) return;
    openConfirm({
      title: '保留草稿并覆盖较新的设备配置？',
      lines: [
        '你的草稿将改为基于设备最新版本 rev ' + S.config.rev + '；之后点击“' + saveButtonLabel() + '”会用草稿覆盖设备上较新的设置。',
        '如果草稿修改了静止角度，保存时仍会再次确认。',
      ],
      warning: '设备端较新的修改将被你的草稿覆盖。',
      confirmLabel: '保留草稿',
      tone: 'warn',
      onConfirm: function () {
        if (S.draft && S.config) {
          S.draft.baseRev = S.config.rev;
          S.draft.basedOn = Core.valuesFromConfig(S.config);
          S.draft.conflict = false;
          S.alert = null;
          log('已保留草稿，并以设备最新配置版本 rev ' + S.config.rev + ' 为基准。', 'warn');
          render();
        }
      },
    });
  }

  // ---------------------------------------------------------------------------
  // Accessible confirmation dialog
  // ---------------------------------------------------------------------------

  function openConfirm(options) {
    S.dialog = options;
    el.dialogTitle.textContent = redact(options.title || '请确认');
    while (el.dialogBody.firstChild) el.dialogBody.removeChild(el.dialogBody.firstChild);
    (options.lines || []).forEach(function (line) {
      var p = document.createElement('p');
      p.textContent = redact(line);
      el.dialogBody.appendChild(p);
    });
    if (options.warning) {
      var w = document.createElement('p');
      w.className = 'dialog-warning';
      w.textContent = redact(options.warning);
      el.dialogBody.appendChild(w);
    }
    if (options.note) {
      var n = document.createElement('p');
      n.className = 'dialog-note';
      n.textContent = redact(options.note);
      el.dialogBody.appendChild(n);
    }
    el.dialogConfirm.textContent = options.confirmLabel || '确认';
    el.dialogCancel.textContent = options.cancelLabel || '取消';
    el.dialogConfirm.className = 'btn ' + (options.tone === 'danger' ? 'btn-danger' : options.tone === 'warn' ? 'btn-warn' : 'btn-primary');
    if (!el.dialog.open) {
      try { el.dialog.showModal(); } catch (error) { /* older browser without <dialog> */ }
    }
    // Safer default: focus Cancel.  The user must deliberately move to Confirm.
    try { el.dialogCancel.focus(); } catch (error) { /* ignore */ }
  }

  function dismissDialog() {
    S.dialog = null;
    if (el.dialog && el.dialog.open) {
      try { el.dialog.close(); } catch (error) { /* ignore */ }
    }
  }

  function onDialogConfirm() {
    var dialog = S.dialog;
    if (!dialog) return;
    dismissDialog();
    try {
      if (typeof dialog.onConfirm === 'function') dialog.onConfirm();
    } catch (error) {
      log('确认处理出错：' + redact(String((error && error.message) || error)), 'bad');
      showAlert('操作处理出错，未发送任何指令。');
      render();
    }
  }

  // ---------------------------------------------------------------------------
  // Rendering
  // ---------------------------------------------------------------------------

  function setStat(node, text, tone) {
    node.textContent = text;
    if (tone) node.setAttribute('data-tone', tone);
    else node.setAttribute('data-tone', 'neutral');
  }

  function setInputValue(input, value) {
    if (input.value !== value) input.value = value;
  }

  function unresolvedDetail(pending) {
    var reason = pending.unresolvedReason || 'unknown';
    var deviceReason = pending.deviceReason || '';
    var base;
    switch (reason) {
      case 'publish_failed':
        base = '指令发布失败，Broker 没有确认收到。';
        break;
      case 'publish_timeout':
        base = '在限定时间内没有收到 Broker 对发布的确认。';
        break;
      case 'accept_timeout':
        base = '指令已发布，但设备没有在限定时间内确认接受。';
        break;
      case 'result_timeout':
        base = '设备已接受指令，但没有在限定时间内报告最终结果。';
        break;
      case 'connection_lost':
        base = '等待结果期间与 Broker 的连接断开。';
        break;
      case 'user_disconnect':
        base = '你在等待结果期间断开了连接。';
        break;
      case 'reload':
        base = '页面被刷新或重新打开时，上一次操作还没有得到最终结果。';
        break;
      case 'unknown_event':
        base = '设备在该操作的事件里报告了 unknown' + (deviceReason ? '（' + Core.describeReason(deviceReason) + '）' : '') + '。';
        break;
      case 'config_cleared':
        base = '操作尚未结束时，你清除了连接配置。';
        break;
      case 'storage_failure':
        base = '无法把未决记录写入本地存储。';
        break;
      case 'corrupt':
        base = '本地保存的未决记录已损坏，无法判断上一次操作是否完成。';
        break;
      default:
        base = '没有收到可靠的最终结果' + (deviceReason ? '（' + Core.describeReason(deviceReason) + '）' : '') + '。';
    }
    if (pending.unresolvedDetail && pending.unresolvedDetail !== base) {
      base += '（补充：' + pending.unresolvedDetail + '）';
    }
    return base;
  }

  function stageText(pending) {
    if (pending.stage === 'publishing') return '正在发布到 Broker，等待确认…';
    if (pending.stage === 'waiting_accept') return '已发布，等待设备接受…';
    if (pending.stage === 'accepted') return '设备已接受，等待执行结果…';
    return '';
  }

  function eventStageLabel(stage) {
    if (stage === 'accepted') return 'accepted（已接受）';
    if (stage === 'done') return 'done（已完成）';
    if (stage === 'rejected') return 'rejected（已拒绝）';
    if (stage === 'unknown') return 'unknown（结果未知）';
    return String(stage || '');
  }

  function resultView(result) {
    var name = result.kind === 'config' ? '参数保存' : actionLabel(result.action);
    var isConfig = result.kind === 'config';
    var baseMeta = '操作 ID：' + (result.id || '—');
    if (result.status === 'done') {
      var title;
      var detail;
      if (isConfig) {
        title = '参数已保存并应用';
        detail = '设备已应用新的参数配置。';
      } else if (result.action === 'force_off') {
        title = '强制关机指令已完成';
        detail = '设备已执行长按电源键操作。请以电脑实际状态为准。';
      } else {
        title = '点按指令已完成';
        detail = '设备已接受并完成这次点按。它只代表按键动作已执行，不代表电脑的开机或关机状态。';
      }
      return { title: title, tone: 'ok', detail: detail, meta: baseMeta };
    }
    if (result.status === 'rejected') {
      var reasonText = result.reason ? Core.describeReason(result.reason) : '设备未提供原因';
      return {
        title: name + '被设备拒绝',
        tone: 'bad',
        detail: '设备没有执行这次操作。原因：' + reasonText + '。',
        meta: baseMeta,
      };
    }
    if (result.status === 'acknowledged') {
      var original = result.generatedReason || result.reason;
      return {
        title: '已人工确认结束未决操作',
        tone: 'warn',
        detail: '你已确认检查过电脑；该操作没有被重发，未决记录已结束。原未决原因：' +
          (original ? Core.describeReason(original) : '未知') + '。',
        meta: baseMeta,
      };
    }
    // unknown
    var pseudo = {
      unresolvedReason: result.generatedReason || result.reason || 'unknown',
      deviceReason: result.generatedReason ? (result.reason || '') : '',
      unresolvedDetail: '',
    };
    return {
      title: '结果未知，请先检查电脑',
      tone: 'warn',
      detail: unresolvedDetail(pseudo) + ' 页面不会自动重发；请检查电脑实际状态，并确认未决操作后再继续。',
      meta: baseMeta,
    };
  }

  function renderLogs() {
    while (el.logList.firstChild) el.logList.removeChild(el.logList.firstChild);
    if (!S.logs.length) {
      var empty = document.createElement('li');
      empty.className = 'log-empty';
      empty.textContent = '暂无日志。';
      el.logList.appendChild(empty);
      return;
    }
    S.logs.forEach(function (entry) {
      var li = document.createElement('li');
      li.className = 'log-item';
      li.setAttribute('data-tone', entry.tone || 'info');
      var time = document.createElement('span');
      time.className = 'log-time';
      time.textContent = formatTime(entry.at);
      var text = document.createElement('span');
      text.className = 'log-text';
      text.textContent = entry.text;
      li.appendChild(time);
      li.appendChild(text);
      el.logList.appendChild(li);
    });
    el.logList.scrollTop = el.logList.scrollHeight;
  }

  function renderInputsAndValidation(showLong) {
    var source = {};
    if (S.draft) source = effectiveDraftValues();
    else if (S.config) source = Core.rawValuesFromConfig(S.config, showLong);
    else source = {};
    setInputValue(el.cfgRest, hasOwn(source, 'rest_deg') ? String(source.rest_deg) : '');
    setInputValue(el.cfgPress, hasOwn(source, 'press_deg') ? String(source.press_deg) : '');
    setInputValue(el.cfgTap, hasOwn(source, 'tap_hold_ms') ? String(source.tap_hold_ms) : '');
    if (showLong) {
      // While uncalibrated the field is visible (display condition unchanged)
      // but not editable/sendable; show the device's current value.
      var longValue = hasOwn(source, 'long_hold_ms')
        ? String(source.long_hold_ms)
        : (S.config && hasOwn(S.config, 'long_hold_ms') ? String(S.config.long_hold_ms) : '');
      setInputValue(el.cfgLong, longValue);
    }

    Object.keys(CONFIG_FIELDS).forEach(function (field) {
      syncSliderFromInput(field);
    });
    updateTravelDiff(source);
    updateLiveSummary(source);

    var validation = currentValidation();
    var includeLong = includeLongHoldNow();
    var errors = validation ? validation.fieldErrors : {};
    var map = [
      { key: 'rest_deg', input: el.cfgRest, error: el.errRest, visible: true },
      { key: 'press_deg', input: el.cfgPress, error: el.errPress, visible: true },
      { key: 'tap_hold_ms', input: el.cfgTap, error: el.errTap, visible: true },
      { key: 'long_hold_ms', input: el.cfgLong, error: el.errLong, visible: showLong && includeLong },
    ];
    map.forEach(function (item) {
      var message = item.visible && errors[item.key] ? errors[item.key] : '';
      item.error.textContent = message;
      item.error.hidden = !message;
      if (message) item.input.setAttribute('aria-invalid', 'true');
      else item.input.removeAttribute('aria-invalid');
    });

    var summary = validation && !validation.ok && S.draft ? (validation.summary || '参数校验未通过，请修正后再保存。') : '';
    el.configSummaryError.textContent = summary;
    el.configSummaryError.hidden = !summary;
    return validation;
  }

  function renderCalibrationProgress() {
    var st = S.deviceState;
    var calibrated = !!(st && st.calibrated === true);
    var uncalibrated = !!(st && st.calibrated === false);
    var testDone = !!(S.lastResult && S.lastResult.kind === 'cmd' &&
      S.lastResult.action === 'tap' && S.lastResult.status === 'done');

    if (!st) {
      el.calibrationBadge.textContent = '等待设备';
      el.calibrationBadge.className = 'badge badge-neutral';
      el.calibrationStatusNote.textContent = '连接设备后，可在这里完成初始校准或继续调参。';
      setStep(el.stepRest, 'pending', 1);
      setStep(el.stepPress, 'pending', 2);
      setStep(el.stepTest, 'pending', 3);
    } else if (!st.online) {
      el.calibrationBadge.textContent = calibrated ? '已校准' : '初始校准';
      el.calibrationBadge.className = calibrated ? 'badge badge-ok' : 'badge badge-warn';
      el.calibrationStatusNote.textContent = calibrated
        ? '设备离线；重新上线后才能编辑参数或点按测试。'
        : '设备离线；重新上线后才能编辑参数或开始初始校准。';
      setStep(el.stepRest, calibrated ? 'done' : 'active', 1);
      setStep(el.stepPress, calibrated ? 'done' : 'pending', 2);
      setStep(el.stepTest, 'pending', 3);
    } else if (uncalibrated) {
      el.calibrationBadge.textContent = '初始校准';
      el.calibrationBadge.className = 'badge badge-warn';
      el.calibrationStatusNote.textContent = '设备尚未校准。先设置静止位与按压位并保存；首次保存会启用舵机并转到静止位，确认机械安全后再测试。';
      setStep(el.stepRest, 'active', 1);
      setStep(el.stepPress, 'pending', 2);
      setStep(el.stepTest, 'pending', 3);
    } else if (!st.ready) {
      el.calibrationBadge.textContent = '已校准';
      el.calibrationBadge.className = 'badge badge-ok';
      el.calibrationStatusNote.textContent = '已校准，但设备尚未就绪（可能正忙或冷却中）。就绪后可点按测试；参数仍可尝试保存，设备可能拒绝。';
      setStep(el.stepRest, 'done', 1);
      setStep(el.stepPress, 'done', 2);
      setStep(el.stepTest, 'pending', 3);
    } else {
      el.calibrationBadge.textContent = '已校准';
      el.calibrationBadge.className = 'badge badge-ok';
      el.calibrationStatusNote.textContent = testDone
        ? '已校准、就绪，并已完成一次点按测试。可继续微调参数或再次测试。'
        : '已校准并就绪。机械安全确认后，可在下方测试一次点按。';
      setStep(el.stepRest, 'done', 1);
      setStep(el.stepPress, 'done', 2);
      setStep(el.stepTest, testDone ? 'done' : 'active', 3);
    }

    el.calibrationGuide.hidden = !uncalibrated;
    el.calibratedNote.hidden = !calibrated;
  }

  function render() {
    // ----- connection pill
    var conn = S.connection;
    var pillTone = 'neutral';
    var pillText = '未连接';
    if (conn === 'connecting') { pillTone = 'warn'; pillText = '连接中…'; }
    else if (conn === 'subscribing') { pillTone = 'warn'; pillText = '已连接 · 订阅中'; }
    else if (conn === 'connected') { pillTone = 'ok'; pillText = '已连接'; }
    else if (conn === 'error') { pillTone = 'danger'; pillText = '连接失败'; }
    el.connPill.className = 'pill pill-' + pillTone;
    el.connText.textContent = pillText;

    // ----- environment warnings
    var warnings = [];
    if (!S.capabilityOk) warnings.push('当前页面无法生成安全操作 ID（需要 HTTPS 或 localhost 安全上下文）。已禁用所有发送操作。');
    if (!S.storageOk) warnings.push('浏览器本地存储不可用：连接信息与未决记录无法持久化，已禁用发送操作。');
    if (!mqttAvailable()) warnings.push('MQTT 客户端库未加载（vendor/mqtt.min.js），无法连接 Broker。');
    if (S.pending && S.pending.stage === 'unresolved' && S.pending.unresolvedReason === 'corrupt') {
      warnings.push('发现损坏的未决记录，已进入未决锁定状态。');
    }
    el.envWarning.textContent = warnings.join(' ');
    el.envWarning.hidden = warnings.length === 0;

    // ----- page alert
    if (S.alert) {
      el.pageAlert.textContent = redact(S.alert.text);
      el.pageAlert.hidden = false;
    } else {
      el.pageAlert.textContent = '';
      el.pageAlert.hidden = true;
    }

    // ----- settings form
    var settingsLocked = conn === 'connecting' || conn === 'subscribing' || conn === 'connected';
    [el.brokerUrl, el.username, el.password, el.deviceId].forEach(function (input) {
      input.disabled = settingsLocked;
    });
    el.btnConnect.hidden = conn === 'connecting' || conn === 'subscribing' || conn === 'connected';
    el.btnConnect.disabled = conn === 'connecting';
    el.btnConnect.textContent = conn === 'error' ? '重新连接' : '连接并订阅';
    el.btnDisconnect.hidden = !(conn === 'connecting' || conn === 'subscribing' || conn === 'connected');
    el.btnDisconnect.textContent = (conn === 'connecting' || conn === 'subscribing') ? '取消连接' : '断开连接';
    el.btnClear.disabled = false;

    el.settingsError.textContent = S.settingsError || '';
    el.settingsError.hidden = !S.settingsError;
    el.connectError.textContent = S.connectError || '';
    el.connectError.hidden = !S.connectError;

    if (S.settings) {
      el.connMeta.hidden = false;
      el.connMeta.textContent = '目标：' + safeBrokerDisplay(S.settings.wsUrl) + ' · 设备：' + S.settings.deviceId +
        '。连接信息仅保存在本机浏览器，不会上传到其他服务器。';
    } else {
      el.connMeta.hidden = true;
      el.connMeta.textContent = '';
    }

    // ----- device state
    var st = S.deviceState;
    var calibrated = !!(st && st.calibrated === true);
    var uncalibrated = !!(st && st.calibrated === false);
    setStat(el.statOnline, st ? (st.online ? '在线' : '离线') : '未知', st ? (st.online ? 'ok' : 'bad') : 'neutral');
    setStat(el.statReady, st ? (st.ready ? '是' : '否') : '未知', st ? (st.ready ? 'ok' : 'bad') : 'neutral');
    setStat(el.statCalibrated, st ? (st.calibrated ? '是' : '否') : '未知', st ? (st.calibrated ? 'ok' : 'bad') : 'neutral');
    setStat(el.statForce, st ? (st.force_off_enabled ? '可用' : '不可用') : '未知', st ? (st.force_off_enabled ? 'ok' : 'neutral') : 'neutral');
    setStat(el.statFirmware, st ? (st.fw || '未知') : '未知', 'plain');
    el.stateUpdated.textContent = S.stateAt ? '更新于 ' + formatTime(S.stateAt) : '未收到状态';
    el.stateUpdated.className = S.stateAt ? 'tag tag-ok' : 'tag';

    // ----- flags
    var tapOk = canTapNow();
    var forceOk = canForceOffNow();
    var editOk = canEditNow();
    var showLong = showLongHoldNow();
    var includeLong = includeLongHoldNow();

    // ----- control-page empty state (not connected / uncalibrated / not ready / error)
    var emptyState = controlEmptyState();
    el.controlEmpty.hidden = !emptyState;
    if (emptyState) {
      el.controlEmptyTitle.textContent = emptyState.title;
      el.controlEmptyText.textContent = emptyState.text;
      el.btnGoConnect.hidden = emptyState.action !== 'connection';
      el.btnGoCalibrate.hidden = emptyState.action !== 'calibration';
    }

    // ----- pending / unresolved cards
    var active = Core.pendingIsActive(S.pending);
    var unresolved = Core.pendingIsUnresolved(S.pending);
    el.pendingCard.hidden = !active;
    el.unresolvedCard.hidden = !unresolved;

    if (unresolved) {
      var pending = S.pending;
      el.unresolvedDesc.textContent = '“' + pendingDisplayName(pending) + '”（设备 ' + (pending.deviceId || '未知') + '）的结果未知，请先检查电脑。' +
        unresolvedDetail(pending) + ' 页面不会自动重发，也不会换一个新的操作 ID 自动重试。请在确认电脑实际状态后，点击下方按钮结束未决记录。';
      if (pending.lateEvent) {
        el.unresolvedLate.hidden = false;
        el.unresolvedLate.textContent = '之后收到设备事件：' + eventStageLabel(pending.lateEvent.stage) +
          (pending.lateEvent.reason ? '，原因：' + Core.describeReason(pending.lateEvent.reason) : '') +
          '。按安全规则，仍须由你检查电脑并手动确认；确认前不会解除锁定。';
      } else {
        el.unresolvedLate.hidden = true;
        el.unresolvedLate.textContent = '';
      }
      el.unresolvedConn.hidden = false;
      el.unresolvedConn.textContent = S.connection === 'connected'
        ? '你已重新连接，订阅也已恢复；但该操作仍需你确认后才能继续。可以先查看上方设备状态与当前配置。'
        : '当前未连接。你可以点击“重新连接”查看设备状态，确认电脑后再结束未决记录；重新连接不会重发该操作。';
    } else if (active) {
      var p = S.pending;
      el.pendingTitle.textContent = '操作进行中：' + pendingDisplayName(p);
      el.pendingStage.textContent = stageText(p);
      el.pendingDetail.textContent = p.kind === 'config'
        ? '正在把参数修改发送到设备；收到设备结果前不会解除编辑锁定。'
        : '正在向设备发送“' + actionLabel(p.action) + '”指令；在收到设备结果前请勿重复点击。';
      el.pendingTarget.textContent = p.deviceId;
      el.pendingId.textContent = p.id;
    }

    // ----- actions
    el.btnTap.disabled = !tapOk;
    el.btnForceOff.hidden = !(st && st.force_off_enabled === true);
    el.btnForceOff.disabled = !forceOk;
    if (st && st.force_off_enabled === true) {
      var longMs = (S.config && hasOwn(S.config, 'long_hold_ms')) ? S.config.long_hold_ms : null;
      el.forceSub.textContent = longMs ? '长按电源键约 ' + formatSeconds(longMs) + ' 秒' : '长按电源键';
    } else {
      el.forceSub.textContent = '长按电源键';
    }
    var blockReason = actionBlockReason();
    if (blockReason) {
      el.actionHint.textContent = blockReason;
    } else if (st && !st.force_off_enabled) {
      el.actionHint.textContent = '设备已就绪，可以点按电源键（当前设备未启用强制关机）。';
    } else {
      el.actionHint.textContent = '设备已就绪，可以点按电源键；强制关机按钮仅在设备启用时显示，并需要二次确认。';
    }
    el.btnTestTap.disabled = !tapOk;
    el.testHint.textContent = testHintText();

    // ----- last result
    if (S.lastResult) {
      var view = resultView(S.lastResult);
      el.resultEmpty.hidden = true;
      el.resultBody.hidden = false;
      el.resultTime.hidden = false;
      el.resultTime.textContent = S.lastResult.at ? formatTime(S.lastResult.at) : '';
      el.resultTitleLine.textContent = view.title;
      el.resultTitleLine.setAttribute('data-tone', view.tone);
      el.resultDetail.textContent = view.detail;
      el.resultMeta.textContent = view.meta;
    } else {
      el.resultEmpty.hidden = false;
      el.resultBody.hidden = true;
      el.resultTime.hidden = true;
      el.resultTime.textContent = '';
    }

    // ----- config current
    if (S.config) {
      var current = 'rev ' + S.config.rev +
        ' · 静止 ' + formatDeg(S.config.rest_deg) +
        ' · 按压 ' + formatDeg(S.config.press_deg) +
        ' · 点按 ' + S.config.tap_hold_ms + ' ms' +
        (hasOwn(S.config, 'long_hold_ms') ? ' · 长按 ' + S.config.long_hold_ms + ' ms' : '') +
        (S.syncWaiting ? '（等待设备同步）' : '');
      el.configCurrent.textContent = current;
    } else if (S.connection === 'connected' || S.connection === 'subscribing') {
      el.configCurrent.textContent = '等待设备上报…';
    } else if (S.draft) {
      el.configCurrent.textContent = '未连接；下方显示的是本地草稿，不是设备当前配置';
    } else {
      el.configCurrent.textContent = '未连接，暂无设备配置';
    }

    // ----- config draft / conflict
    var conflict = !!(S.draft && S.draft.conflict && S.config);
    el.conflictBox.hidden = !conflict;
    if (conflict) {
      var oldRev = S.draft.baseRev;
      var newRev = S.config.rev;
      if (oldRev === newRev) {
        el.conflictText.textContent = '设备上报的配置内容发生了变化（rev 仍为 ' + newRev + '），你的草稿没有自动覆盖输入框。' +
          '载入设备最新配置会放弃草稿；保留草稿则会在保存时覆盖设备端的这份新配置。';
      } else {
        el.conflictText.textContent = '设备当前配置已更新到 rev ' + newRev + '（你的草稿基于 rev ' + oldRev + '）。' +
          '输入框中的草稿已原样保留，没有被静默覆盖。载入设备最新配置会放弃草稿；保留草稿则会以最新 rev 为基准，保存时覆盖设备端较新的设置。';
      }
    }
    if (S.draft) {
      el.configDirtyTag.hidden = false;
      el.configDirtyTag.textContent = conflict ? '草稿冲突' : '有未保存修改';
      el.configDirtyTag.className = conflict ? 'tag tag-danger' : 'tag tag-warn';
    } else {
      el.configDirtyTag.hidden = true;
      el.configDirtyTag.textContent = '';
    }

    // ----- config inputs / validation
    renderCalibrationProgress();
    el.fieldLong.hidden = !showLong;
    el.hintLong.textContent = (showLong && !calibrated)
      ? '初始校准完成前，长按参数仅显示、不发送，也不能编辑；完成校准后才能随参数保存。'
      : '4000–10000 ms 的整数；仅当设备启用强制关机且上报长按参数时显示并发送。';
    el.cfgRest.disabled = !editOk;
    el.sliderRest.disabled = !editOk;
    el.btnRestDec.disabled = !editOk;
    el.btnRestInc.disabled = !editOk;
    el.cfgPress.disabled = !editOk;
    el.sliderPress.disabled = !editOk;
    el.btnPressDec.disabled = !editOk;
    el.btnPressInc.disabled = !editOk;
    el.cfgTap.disabled = !editOk;
    el.sliderTap.disabled = !editOk;
    el.btnTapDec.disabled = !editOk;
    el.btnTapInc.disabled = !editOk;
    var longEnabled = editOk && showLong && includeLong;
    el.cfgLong.disabled = !longEnabled;
    el.sliderLong.disabled = !longEnabled;
    el.btnLongDec.disabled = !longEnabled;
    el.btnLongInc.disabled = !longEnabled;
    var validation = renderInputsAndValidation(showLong);

    el.btnSaveConfig.textContent = saveButtonLabel();
    el.btnSaveConfig.disabled = !canSaveNow();
    el.btnDiscardDraft.disabled = !S.draft;

    var editReason = editBlockReason();
    var configHint = '';
    if (editReason) {
      configHint = editReason;
    } else if (S.draft && S.draft.conflict) {
      configHint = '请先处理配置冲突，再保存草稿。';
    } else if (S.draft && validation && !validation.ok) {
      configHint = '参数校验未通过，请修正后再保存。';
    } else if (S.draft) {
      var currentVals = Core.valuesFromConfig(S.config);
      var changesRest = validation && validation.ok ? validation.values.rest_deg !== S.config.rest_deg : false;
      var saveLabelDraft = saveButtonLabel();
      if (!canSaveNow()) {
        configHint = '参数没有变化。';
      } else {
        configHint = '有未保存修改；点击“' + saveLabelDraft + '”后才会发送' +
          (changesRest ? '，并会二次确认静止角度' : '') + '。' +
          (uncalibrated ? '初始校准保存成功后，设备会启用舵机并转到新的静止位。' : '') +
          (currentVals && hasOwn(currentVals, 'long_hold_ms') && !showLong ? '长按参数当前不可编辑，保存时不会修改它。' : '') +
          (showLong && !includeLong ? ' 初始校准完成前，长按参数不会发送。' : '');
      }
    } else {
      configHint = uncalibrated
        ? '初始校准：调整“静止角度”和“按压角度”后，点击“保存并完成初始校准”才会发送；首次保存只发送 rest_deg、press_deg、tap_hold_ms（不带 long_hold_ms），修改静止角度仍会二次确认。保存成功后设备会启用舵机并转到新的静止位。'
        : '修改输入框后点击“保存并应用”才会发送；修改静止角度会要求二次确认。';
    }
    el.configHint.textContent = configHint;

    applyTabUi();
    renderLogs();
  }

  // ---------------------------------------------------------------------------
  // Event binding / initialisation
  // ---------------------------------------------------------------------------

  function bindEvents() {
    el.settingsForm.addEventListener('submit', handleConnectClick);
    el.btnDisconnect.addEventListener('click', handleDisconnectClick);
    el.btnClear.addEventListener('click', handleClearClick);
    el.btnConfirmUnresolved.addEventListener('click', handleConfirmUnresolvedClick);

    TAB_NAMES.forEach(function (name) {
      var tab = el.tabs[name];
      if (!tab) return;
      tab.addEventListener('click', function () { switchTab(name); });
    });
    if (el.tabbar) {
      el.tabbar.addEventListener('keydown', function (event) {
        var current = TAB_NAMES.indexOf(S.activeTab);
        if (current === -1) return;
        var next = current;
        if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = (current + 1) % TAB_NAMES.length;
        else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = (current - 1 + TAB_NAMES.length) % TAB_NAMES.length;
        else if (event.key === 'Home') next = 0;
        else if (event.key === 'End') next = TAB_NAMES.length - 1;
        else return;
        event.preventDefault();
        var targetName = TAB_NAMES[next];
        switchTab(targetName);
        try { el.tabs[targetName].focus(); } catch (error) { /* ignore */ }
      });
    }
    Array.prototype.forEach.call(document.querySelectorAll('[data-goto-tab]'), function (button) {
      button.addEventListener('click', function () {
        switchTab(button.getAttribute('data-goto-tab'));
      });
    });

    el.btnTap.addEventListener('click', handleTapClick);
    el.btnForceOff.addEventListener('click', handleForceOffClick);
    el.btnTestTap.addEventListener('click', handleTapClick);

    el.configForm.addEventListener('submit', handleSaveClick);
    el.btnDiscardDraft.addEventListener('click', handleDiscardDraftClick);
    el.btnLoadDevice.addEventListener('click', handleLoadDeviceClick);
    el.btnKeepDraft.addEventListener('click', handleKeepDraftClick);
    [el.cfgRest, el.cfgPress, el.cfgTap, el.cfgLong].forEach(function (input) {
      input.addEventListener('input', handleConfigInput);
    });
    Object.keys(CONFIG_FIELDS).forEach(function (field) {
      var meta = CONFIG_FIELDS[field];
      if (!meta || !meta.slider) return;
      meta.slider.addEventListener('input', function () { handleSliderInput(field); });
      if (meta.dec) meta.dec.addEventListener('click', function () { handleStepperClick(field, -1); });
      if (meta.inc) meta.inc.addEventListener('click', function () { handleStepperClick(field, 1); });
    });

    el.btnClearLog.addEventListener('click', function () {
      S.logs = [];
      renderLogs();
    });

    el.dialogCancel.addEventListener('click', dismissDialog);
    el.dialogConfirm.addEventListener('click', onDialogConfirm);
    el.dialog.addEventListener('cancel', function () {
      S.dialog = null;
    });
    el.dialog.addEventListener('close', function () {
      // The close event is queued asynchronously.  If a new confirmation was
      // opened before it fires, do not clear the new dialog's handler.
      if (!el.dialog.open) S.dialog = null;
    });
    el.dialog.addEventListener('click', function (event) {
      // Clicking the backdrop (the dialog element itself, outside its content)
      // cancels, matching common modal expectations.
      if (event.target === el.dialog) dismissDialog();
    });

    window.addEventListener('beforeunload', function (event) {
      if (Core.pendingIsActive(S.pending)) {
        event.preventDefault();
        event.returnValue = '';
        return '';
      }
      return undefined;
    });

    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible' && Core.pendingIsActive(S.pending)) {
        checkPendingTimeouts();
      }
    });
  }

  function getSnapshot() {
    var pending = null;
    if (S.pending) {
      pending = {
        id: S.pending.id,
        kind: S.pending.kind,
        action: S.pending.action || null,
        stage: S.pending.stage,
        deviceId: S.pending.deviceId,
        topicPrefix: S.pending.topicPrefix,
        payload: S.pending.payload || null,
        unresolvedReason: S.pending.unresolvedReason || '',
        unresolvedDetail: S.pending.unresolvedDetail || '',
        deviceReason: S.pending.deviceReason || '',
        lateEvent: S.pending.lateEvent || null,
        baseRev: S.pending.baseRev,
        values: S.pending.values || null,
        raw: S.pending.raw || null,
        createdAt: S.pending.createdAt || 0,
        exp: S.pending.exp || 0,
        publishDeadline: S.pending.publishDeadline || null,
        acceptDeadline: S.pending.acceptDeadline || null,
        resultDeadline: S.pending.resultDeadline || null,
      };
    }
    return {
      ready: S.initialized,
      activeTab: S.activeTab,
      connection: S.connection,
      subscribed: S.subscribed,
      hasSettings: !!S.settings,
      settings: S.settings ? { wsUrl: S.settings.wsUrl, username: S.settings.username, deviceId: S.settings.deviceId } : null,
      deviceState: S.deviceState ? Object.assign({}, S.deviceState) : null,
      config: S.config ? Object.assign({}, S.config) : null,
      pending: pending,
      draft: S.draft ? {
        values: Object.assign({}, S.draft.values),
        baseRev: S.draft.baseRev,
        basedOn: S.draft.basedOn ? Object.assign({}, S.draft.basedOn) : null,
        dirty: S.draft.dirty,
        conflict: S.draft.conflict,
      } : null,
      syncWaiting: !!S.syncWaiting,
      lastResult: S.lastResult ? Object.assign({}, S.lastResult) : null,
      flags: {
        canTap: canTapNow(),
        canForceOff: canForceOffNow(),
        canEdit: canEditNow(),
        canSave: canSaveNow(),
        showLongHold: showLongHoldNow(),
        includeLongHold: includeLongHoldNow(),
        calibrated: !!(S.deviceState && S.deviceState.calibrated === true),
        ready: !!(S.deviceState && S.deviceState.ready === true),
        forceOffVisible: !!(S.deviceState && S.deviceState.force_off_enabled === true),
        unresolved: Core.pendingIsUnresolved(S.pending),
        testTapEnabled: !el.btnTestTap.disabled,
        controlEmptyVisible: !el.controlEmpty.hidden,
      },
      alert: S.alert ? Object.assign({}, S.alert) : null,
      storageOk: S.storageOk,
      capabilityOk: S.capabilityOk,
      timeouts: Object.assign({}, timeouts),
      ui: {
        connText: el.connText.textContent,
        unresolvedTitle: el.unresolvedCard.hidden ? null : el.unresolvedTitle.textContent,
        unresolvedDesc: el.unresolvedDesc.textContent,
        pendingTitle: el.pendingCard.hidden ? null : el.pendingTitle.textContent,
        pendingStage: el.pendingStage.textContent,
        actionHint: el.actionHint.textContent,
        controlEmptyTitle: el.controlEmpty.hidden ? null : el.controlEmptyTitle.textContent,
        controlEmptyText: el.controlEmpty.hidden ? '' : el.controlEmptyText.textContent,
        testHint: el.testHint.textContent,
        configHint: el.configHint.textContent,
        resultTitle: S.lastResult ? el.resultTitleLine.textContent : null,
        resultDetail: S.lastResult ? el.resultDetail.textContent : null,
        configCurrent: el.configCurrent.textContent,
        saveButtonLabel: el.btnSaveConfig.textContent,
        calibrationGuideVisible: !el.calibrationGuide.hidden,
        calibrationBadge: el.calibrationBadge.textContent,
        calibrationStatusNote: el.calibrationStatusNote.textContent,
        travelDiff: el.travelDiff.textContent,
        travelDiffState: el.travelDiffState.textContent,
        stepRest: el.stepRest.getAttribute('data-state'),
        stepPress: el.stepPress.getAttribute('data-state'),
        stepTest: el.stepTest.getAttribute('data-state'),
        longHint: el.hintLong.textContent,
        conflictVisible: !el.conflictBox.hidden,
        settingsError: el.settingsError.hidden ? '' : el.settingsError.textContent,
        connectError: el.connectError.hidden ? '' : el.connectError.textContent,
        pageAlert: el.pageAlert.hidden ? '' : el.pageAlert.textContent,
      },
      logs: S.logs.map(function (entry) { return { at: entry.at, text: entry.text, tone: entry.tone }; }),
    };
  }

  function init() {
    S.capabilityOk = typeof window.crypto !== 'undefined' &&
      typeof window.crypto.randomUUID === 'function' &&
      window.isSecureContext !== false;
    loadLocalState();
    // Saved settings, not yet connected -> land on 控制 and offer "去连接".
    // No saved settings -> land on 连接.  Never auto-connect.
    S.activeTab = S.settings ? 'control' : 'connection';
    bindEvents();
    log('页面已加载。连接信息与未决记录只保存在本机浏览器；密码不会显示在页面或日志中。');
    S.initialized = true;
    render();
    window.RPB = {
      version: '1.0.0',
      ready: true,
      getSnapshot: getSnapshot,
    };
  }

  try {
    init();
  } catch (error) {
    if (el.bootError) el.bootError.hidden = false;
    try {
      if (window.console && typeof window.console.error === 'function') {
        window.console.error('RPB panel initialisation failed', error);
      }
    } catch (ignored) { /* ignore */ }
  }
})();
