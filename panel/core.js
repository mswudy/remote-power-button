/*
 * remote-power-button panel - protocol / validation / persistence helpers.
 *
 * This file is deliberately DOM-free and MQTT-free so it can be unit-tested
 * with Node and reused by app.js without a build step.  It is loaded as a
 * classic script in the browser (window.RPBCore) and as CommonJS in tests.
 */
(function (root, factory) {
  'use strict';
  var api = factory();
  if (typeof module === 'object' && module && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.RPBCore = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var PROTOCOL_VERSION = 1;
  var TOPIC_ROOT = 'rpb/v1';

  // Ranges are fixed by the MQTT protocol description.  The 1.0 degree
  // minimum separation matches firmware validateSettings()/validateUpdate().
  var RANGES = Object.freeze({
    angle: Object.freeze({ min: 0, max: 180, step: 0.5 }),
    tapHoldMs: Object.freeze({ min: 50, max: 2000 }),
    longHoldMs: Object.freeze({ min: 4000, max: 10000 }),
    minAngleSeparation: 1.0,
  });

  var COMMAND_TTL_SECONDS = 30;

  // How long the page waits before declaring an operation "result unknown".
  var TIMEOUTS = Object.freeze({
    connectMs: 12000,
    subscribeMs: 10000,
    publishMs: 8000,
    acceptMs: 10000,
    resultMs: 20000,
  });

  var STORAGE_KEYS = Object.freeze({
    settings: 'rpb.panel.settings.v1',
    pending: 'rpb.panel.pending.v1',
    lastResult: 'rpb.panel.lastResult.v1',
    probe: 'rpb.panel.__probe__',
  });

  var EVENT_STAGES = Object.freeze(['accepted', 'done', 'rejected', 'unknown']);
  var ACTIVE_PENDING_STAGES = Object.freeze(['publishing', 'waiting_accept', 'accepted']);

  var UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  var ANGLE_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;
  var INTEGER_RE = /^\d+$/;

  var REASON_LABELS = Object.freeze({
    // Reasons produced by the firmware.
    none: '无',
    busy: '设备忙',
    cooldown: '设备冷却中',
    uncalibrated: '设备未校准',
    not_ready: '设备未就绪',
    expired: '命令已过期',
    time_invalid: '设备时间无效',
    stale_revision: '配置版本与设备不一致',
    unsupported_action: '设备不支持该操作',
    invalid_settings: '参数无效',
    storage_error: '设备存储错误',
    local_edit_pending: '设备有本地未保存修改',
    capacity: '设备队列已满',
    invalid_request: '请求无效',
    retained: '保留了旧记录',
    malformed: '报文格式错误',
    unsupported_field: '包含设备不支持的字段',
    unknown: '未知原因',
    // Reasons produced by this page.
    publish_failed: '指令发布失败',
    publish_timeout: '等待 Broker 确认发布超时',
    accept_timeout: '等待设备接受超时',
    result_timeout: '等待最终结果超时',
    connection_lost: '等待结果期间连接断开',
    user_disconnect: '等待结果期间手动断开连接',
    reload: '页面刷新或重新打开时，上一次操作尚未得到最终结果',
    unknown_event: '设备报告该操作结果为 unknown',
    config_cleared: '操作未结束时清除了连接配置',
    storage_failure: '无法写入本地未决记录',
    corrupt: '本地未决记录损坏，无法判断上一次操作是否完成',
  });

  function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }

  function own(obj, key) {
    return Object.prototype.hasOwnProperty.call(obj, key);
  }

  function finiteNumber(value) {
    return typeof value === 'number' && isFinite(value);
  }

  function cleanText(value, maxLength) {
    var text = value == null ? '' : String(value);
    var limit = maxLength || 200;
    if (text.length > limit) {
      return text.slice(0, limit);
    }
    return text;
  }

  // ---------------------------------------------------------------------------
  // Topics and identifiers
  // ---------------------------------------------------------------------------

  function isValidDeviceId(deviceId) {
    if (typeof deviceId !== 'string') return false;
    // Must match the firmware's compile-time device-id validation: ASCII
    // letters/digits, '-' and '_', 1..32 characters. A looser browser check
    // would let the page connect with a topic prefix the device refuses.
    return /^[A-Za-z0-9_-]{1,32}$/.test(deviceId);
  }

  function buildTopics(deviceId) {
    if (!isValidDeviceId(deviceId)) {
      throw new Error('invalid device id');
    }
    var prefix = TOPIC_ROOT + '/' + deviceId;
    return {
      prefix: prefix,
      state: prefix + '/state',
      config: prefix + '/config',
      event: prefix + '/event',
      cmd: prefix + '/cmd',
      configSet: prefix + '/config/set',
    };
  }

  function isValidUuid(value) {
    return typeof value === 'string' && UUID_RE.test(value);
  }

  // ---------------------------------------------------------------------------
  // Connection settings validation (credentials are never hardcoded here)
  // ---------------------------------------------------------------------------

  function isLoopbackHost(hostname) {
    return hostname === 'localhost' || hostname === '127.0.0.1' ||
      hostname === '::1' || hostname === '[::1]';
  }

  function validateBrokerUrl(raw) {
    var text = raw == null ? '' : String(raw).trim();
    if (!text) {
      return { ok: false, error: '请输入 Broker WSS 地址。' };
    }
    if (text.length > 2048) {
      return { ok: false, error: 'Broker 地址过长。' };
    }
    var url;
    try {
      url = new URL(text);
    } catch (error) {
      return { ok: false, error: 'Broker 地址格式无效，应以 wss:// 或 ws://（仅本机测试）开头并包含主机名。' };
    }
    if (url.protocol !== 'wss:' && url.protocol !== 'ws:') {
      return { ok: false, error: 'Broker 地址必须以 wss:// 开头（仅本机测试允许 ws://）。' };
    }
    if (url.username || url.password) {
      return { ok: false, error: '请不要把用户名或密码写进 Broker 地址；请填写在下方输入框。' };
    }
    if (!url.hostname) {
      return { ok: false, error: 'Broker 地址缺少主机名。' };
    }
    if (url.protocol === 'ws:' && !isLoopbackHost(url.hostname)) {
      return { ok: false, error: '除本机（localhost / 127.0.0.1）测试外，必须使用 wss:// 加密连接。' };
    }
    return { ok: true, normalized: text, url: url };
  }

  function validateSettingsInput(raw) {
    raw = isPlainObject(raw) ? raw : {};
    var errors = {};
    var wsUrl = raw.wsUrl == null ? '' : String(raw.wsUrl).trim();
    var username = raw.username == null ? '' : String(raw.username).trim();
    // Passwords are used verbatim: leading/trailing spaces are significant.
    var password = raw.password == null ? '' : String(raw.password);
    var deviceId = raw.deviceId == null ? '' : String(raw.deviceId).trim();

    var urlCheck = validateBrokerUrl(wsUrl);
    if (!urlCheck.ok) errors.wsUrl = urlCheck.error;

    if (!username) {
      errors.username = '请输入操作员用户名。';
    } else if (username.length > 256) {
      errors.username = '操作员用户名过长（最多 256 个字符）。';
    }

    if (!password) {
      errors.password = '请输入操作员密码。';
    } else if (password.length > 1024) {
      errors.password = '操作员密码过长（最多 1024 个字符）。';
    }

    if (!deviceId) {
      errors.deviceId = '请输入设备 ID。';
    } else if (!isValidDeviceId(deviceId)) {
      errors.deviceId = '设备 ID 不能包含空格、/、+、# 或其他特殊字符；只能使用字母、数字、短横线 - 和下划线 _，且最长 32 个字符。';
    }

    return {
      ok: Object.keys(errors).length === 0,
      errors: errors,
      settings: {
        wsUrl: wsUrl,
        username: username,
        password: password,
        deviceId: deviceId,
      },
    };
  }

  function sanitizeStoredSettings(raw) {
    if (!isPlainObject(raw)) return null;
    var settings = {
      wsUrl: typeof raw.wsUrl === 'string' ? raw.wsUrl : '',
      username: typeof raw.username === 'string' ? raw.username : '',
      password: typeof raw.password === 'string' ? raw.password : '',
      deviceId: typeof raw.deviceId === 'string' ? raw.deviceId : '',
    };
    return settings.wsUrl || settings.username || settings.deviceId ? settings : null;
  }

  // ---------------------------------------------------------------------------
  // Parameter validation / payload builders
  // ---------------------------------------------------------------------------

  function parseAngle(raw, label) {
    var text = typeof raw === 'number' ? String(raw) : raw;
    if (typeof text !== 'string') {
      return { ok: false, error: '请输入有效的' + label + '。' };
    }
    text = text.trim();
    if (!text) {
      return { ok: false, error: '请输入' + label + '。' };
    }
    if (!ANGLE_RE.test(text)) {
      return { ok: false, error: '请输入有效的' + label + '（数字，0.5° 步进）。' };
    }
    var value = Number(text);
    if (!finiteNumber(value)) {
      return { ok: false, error: '请输入有效的' + label + '。' };
    }
    if (value < RANGES.angle.min || value > RANGES.angle.max) {
      return { ok: false, error: label + '需在 ' + RANGES.angle.min + '–' + RANGES.angle.max + '° 之间。' };
    }
    var doubled = value * 2;
    if (Math.abs(doubled - Math.round(doubled)) > 1e-9) {
      return { ok: false, error: label + '必须以 0.5° 为步进。' };
    }
    // Normalise floating point noise (e.g. 90.50000000000001 -> 90.5).
    return { ok: true, value: Math.round(value * 10) / 10 };
  }

  function parseIntegerField(raw, label, min, max) {
    var text = typeof raw === 'number' ? String(raw) : raw;
    if (typeof text !== 'string') {
      return { ok: false, error: '请输入' + label + '。' };
    }
    text = text.trim();
    if (!text) {
      return { ok: false, error: '请输入' + label + '。' };
    }
    if (!INTEGER_RE.test(text)) {
      return { ok: false, error: label + '需为整数（单位 ms）。' };
    }
    var value = Number(text);
    if (!finiteNumber(value) || !Number.isSafeInteger(value)) {
      return { ok: false, error: '请输入有效的' + label + '。' };
    }
    if (value < min || value > max) {
      return { ok: false, error: label + '需为 ' + min + '–' + max + ' ms 的整数。' };
    }
    return { ok: true, value: value };
  }

  /**
   * Validate the editable parameters.
   *
   * raw: {rest_deg, press_deg, tap_hold_ms, long_hold_ms?} as strings/numbers.
   * options.includeLongHold: true only when force_off_enabled is true and the
   * device config advertises long_hold_ms; otherwise the field is omitted from
   * the payload entirely (firmware rejects long_hold_ms when force-off is off).
   */
  function validateConfigInput(raw, options) {
    raw = isPlainObject(raw) ? raw : {};
    options = isPlainObject(options) ? options : {};
    var includeLongHold = options.includeLongHold === true;
    var fieldErrors = {};
    var values = {};
    var summary = [];

    var rest = parseAngle(raw.rest_deg, '静止角度');
    if (rest.ok) values.rest_deg = rest.value;
    else fieldErrors.rest_deg = rest.error;

    var press = parseAngle(raw.press_deg, '按压角度');
    if (press.ok) values.press_deg = press.value;
    else fieldErrors.press_deg = press.error;

    if (rest.ok && press.ok &&
        Math.abs(rest.value - press.value) < RANGES.minAngleSeparation - 1e-9) {
      fieldErrors.rest_deg = '静止角度与按压角度至少相差 ' + RANGES.minAngleSeparation.toFixed(1) + '°。';
      fieldErrors.press_deg = '按压角度与静止角度至少相差 ' + RANGES.minAngleSeparation.toFixed(1) + '°。';
      summary.push('静止角度与按压角度至少相差 ' + RANGES.minAngleSeparation.toFixed(1) + '°。');
    }

    var tap = parseIntegerField(raw.tap_hold_ms, '点按保持时间', RANGES.tapHoldMs.min, RANGES.tapHoldMs.max);
    if (tap.ok) values.tap_hold_ms = tap.value;
    else fieldErrors.tap_hold_ms = tap.error;

    if (includeLongHold) {
      var longHold = parseIntegerField(raw.long_hold_ms, '长按保持时间', RANGES.longHoldMs.min, RANGES.longHoldMs.max);
      if (longHold.ok) values.long_hold_ms = longHold.value;
      else fieldErrors.long_hold_ms = longHold.error;
    }

    // Keep a stable summary when only the separation rule failed.
    if (summary.length === 0 && Object.keys(fieldErrors).length > 0) {
      summary.push('参数校验未通过，请修正下方标出的问题后再保存。');
    }

    return {
      ok: Object.keys(fieldErrors).length === 0,
      values: values,
      fieldErrors: fieldErrors,
      summary: summary[0] || '',
    };
  }

  function valuesFromConfig(config) {
    if (!isPlainObject(config)) return null;
    var values = {
      rest_deg: config.rest_deg,
      press_deg: config.press_deg,
      tap_hold_ms: config.tap_hold_ms,
    };
    if (own(config, 'long_hold_ms')) values.long_hold_ms = config.long_hold_ms;
    return values;
  }

  function rawValuesFromValues(values, includeLongHold) {
    values = isPlainObject(values) ? values : {};
    var raw = {};
    if (own(values, 'rest_deg')) raw.rest_deg = String(values.rest_deg);
    if (own(values, 'press_deg')) raw.press_deg = String(values.press_deg);
    if (own(values, 'tap_hold_ms')) raw.tap_hold_ms = String(values.tap_hold_ms);
    if (includeLongHold !== false && own(values, 'long_hold_ms')) {
      raw.long_hold_ms = String(values.long_hold_ms);
    }
    return raw;
  }

  function rawValuesFromConfig(config, includeLongHold) {
    if (!isPlainObject(config)) return null;
    var raw = {
      rest_deg: String(config.rest_deg),
      press_deg: String(config.press_deg),
      tap_hold_ms: String(config.tap_hold_ms),
    };
    if (includeLongHold !== false && own(config, 'long_hold_ms')) {
      raw.long_hold_ms = String(config.long_hold_ms);
    }
    return raw;
  }

  /**
   * The long-hold field is only editable when force-off is enabled AND the
   * device advertises long_hold_ms.  Sending long_hold_ms when force-off is
   * disabled is rejected by firmware (long_hold_unsupported).
   *
   * This is the DISPLAY condition.  Sending has the additional requirement
   * that the device is already calibrated: the first config/set on an
   * uncalibrated device must contain only rest_deg, press_deg and
   * tap_hold_ms.  Use includeLongHoldInPayload() for the send decision.
   */
  function showLongHoldField(state, config) {
    return !!(state && state.force_off_enabled === true && config && own(config, 'long_hold_ms'));
  }

  /**
   * Whether long_hold_ms may be included in a config/set payload.
   * Firmware only accepts long_hold_ms when force-off is enabled, and the
   * first (initial-calibration) save on an uncalibrated device must not carry
   * it even if an unusual device reported force_off_enabled=true early.
   */
  function includeLongHoldInPayload(state, config) {
    return !!(state && state.calibrated === true &&
      state.force_off_enabled === true && config && own(config, 'long_hold_ms'));
  }

  function sameConfigValues(a, b) {
    if (!isPlainObject(a) || !isPlainObject(b)) return false;
    if (a.rest_deg !== b.rest_deg || a.press_deg !== b.press_deg || a.tap_hold_ms !== b.tap_hold_ms) {
      return false;
    }
    var aHas = own(a, 'long_hold_ms');
    var bHas = own(b, 'long_hold_ms');
    if (aHas !== bHas) return false;
    if (aHas && a.long_hold_ms !== b.long_hold_ms) return false;
    return true;
  }

  // Compare the fields that were actually submitted (long_hold_ms is optional
  // in config/set and may be absent from the submitted values).
  function configMatchesSubmitted(config, submittedValues) {
    if (!isPlainObject(config) || !isPlainObject(submittedValues)) return false;
    if (config.rest_deg !== submittedValues.rest_deg ||
        config.press_deg !== submittedValues.press_deg ||
        config.tap_hold_ms !== submittedValues.tap_hold_ms) {
      return false;
    }
    if (own(submittedValues, 'long_hold_ms')) {
      return own(config, 'long_hold_ms') && config.long_hold_ms === submittedValues.long_hold_ms;
    }
    return true;
  }

  function buildCmdPayload(action, id, nowMs) {
    if (action !== 'tap' && action !== 'force_off') {
      throw new Error('invalid action');
    }
    if (!isValidUuid(id)) {
      throw new Error('invalid operation id');
    }
    var now = finiteNumber(nowMs) ? nowMs : Date.now();
    return {
      v: PROTOCOL_VERSION,
      id: id,
      action: action,
      exp: Math.floor(now / 1000) + COMMAND_TTL_SECONDS,
    };
  }

  function buildConfigPayload(options) {
    options = isPlainObject(options) ? options : {};
    var id = options.id;
    var nowMs = finiteNumber(options.nowMs) ? options.nowMs : Date.now();
    var baseRev = options.baseRev;
    var includeLongHold = options.includeLongHold === true;
    if (!isValidUuid(id)) {
      throw new Error('invalid operation id');
    }
    if (!Number.isSafeInteger(baseRev) || baseRev < 0 || baseRev > 0xFFFFFFFF) {
      throw new Error('invalid base revision');
    }
    var validation = validateConfigInput(options.values, { includeLongHold: includeLongHold });
    if (!validation.ok) {
      throw new Error('invalid config values');
    }
    var payload = {
      v: PROTOCOL_VERSION,
      id: id,
      exp: Math.floor(nowMs / 1000) + COMMAND_TTL_SECONDS,
      base_rev: baseRev,
      rest_deg: validation.values.rest_deg,
      press_deg: validation.values.press_deg,
      tap_hold_ms: validation.values.tap_hold_ms,
    };
    if (includeLongHold) {
      payload.long_hold_ms = validation.values.long_hold_ms;
    }
    return payload;
  }

  // ---------------------------------------------------------------------------
  // Parsing incoming MQTT JSON messages
  // ---------------------------------------------------------------------------

  function parseJsonObject(text, maxLength) {
    var raw = text;
    if (typeof raw !== 'string') {
      if (typeof Buffer !== 'undefined' && Buffer.isBuffer && Buffer.isBuffer(raw)) {
        raw = raw.toString('utf8');
      } else if (raw && typeof raw.toString === 'function') {
        raw = raw.toString();
      } else {
        return { ok: false, error: '消息不是文本' };
      }
    }
    if (raw.length === 0) return { ok: false, error: '消息为空' };
    if (raw.length > (maxLength || 8192)) return { ok: false, error: '消息过大' };
    var parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      return { ok: false, error: 'JSON 解析失败' };
    }
    if (!isPlainObject(parsed)) return { ok: false, error: '消息不是 JSON 对象' };
    return { ok: true, value: parsed };
  }

  function parseState(input) {
    var parsed = typeof input === 'string' ? parseJsonObject(input, 4096) : { ok: true, value: input };
    if (!parsed.ok || !isPlainObject(parsed.value)) {
      return { ok: false, error: 'state 消息格式无效' };
    }
    var obj = parsed.value;
    if (obj.v !== PROTOCOL_VERSION) {
      return { ok: false, error: 'state 协议版本不支持' };
    }
    // Unknown/missing booleans are treated as false: this can only disable
    // controls, never enable them.
    return {
      ok: true,
      value: {
        v: PROTOCOL_VERSION,
        online: obj.online === true,
        ready: obj.ready === true,
        calibrated: obj.calibrated === true,
        force_off_enabled: obj.force_off_enabled === true,
        fw: typeof obj.fw === 'string' ? cleanText(obj.fw, 80) : '未知',
      },
    };
  }

  function parseConfig(input) {
    var parsed = typeof input === 'string' ? parseJsonObject(input, 4096) : { ok: true, value: input };
    if (!parsed.ok || !isPlainObject(parsed.value)) {
      return { ok: false, error: 'config 消息格式无效' };
    }
    var obj = parsed.value;
    if (obj.v !== PROTOCOL_VERSION) {
      return { ok: false, error: 'config 协议版本不支持' };
    }
    if (!Number.isSafeInteger(obj.rev) || obj.rev < 0 || obj.rev > 0xFFFFFFFF) {
      return { ok: false, error: 'config 的 rev 无效' };
    }
    var hasLongHold = own(obj, 'long_hold_ms') && obj.long_hold_ms !== null && obj.long_hold_ms !== undefined;
    // Wire config values are JSON numbers.  Numeric strings are accepted by the
    // form-input validator, but must not be silently accepted from the device
    // (firmware's readDegrees/readU16Range also require JSON numbers).
    if (typeof obj.rest_deg !== 'number' || typeof obj.press_deg !== 'number' ||
        typeof obj.tap_hold_ms !== 'number' ||
        (hasLongHold && typeof obj.long_hold_ms !== 'number')) {
      return { ok: false, error: 'config 的参数字段类型无效' };
    }
    var rawForValidation = {
      rest_deg: obj.rest_deg,
      press_deg: obj.press_deg,
      tap_hold_ms: obj.tap_hold_ms,
    };
    if (hasLongHold) rawForValidation.long_hold_ms = obj.long_hold_ms;
    var validation = validateConfigInput(rawForValidation, { includeLongHold: hasLongHold });
    if (!validation.ok) {
      return { ok: false, error: 'config 参数不合法' };
    }
    var value = {
      v: PROTOCOL_VERSION,
      rev: obj.rev,
      rest_deg: validation.values.rest_deg,
      press_deg: validation.values.press_deg,
      tap_hold_ms: validation.values.tap_hold_ms,
    };
    if (hasLongHold) value.long_hold_ms = validation.values.long_hold_ms;
    return { ok: true, value: value };
  }

  function parseEvent(input) {
    var parsed = typeof input === 'string' ? parseJsonObject(input, 4096) : { ok: true, value: input };
    if (!parsed.ok || !isPlainObject(parsed.value)) {
      return { ok: false, error: 'event 消息格式无效' };
    }
    var obj = parsed.value;
    if (obj.v !== PROTOCOL_VERSION) {
      return { ok: false, error: 'event 协议版本不支持' };
    }
    if (typeof obj.id !== 'string' || obj.id.length < 1 || obj.id.length > 128) {
      return { ok: false, error: 'event 的 id 无效' };
    }
    if (EVENT_STAGES.indexOf(obj.stage) === -1) {
      return { ok: false, error: 'event 的 stage 无效' };
    }
    return {
      ok: true,
      value: {
        v: PROTOCOL_VERSION,
        id: obj.id,
        stage: obj.stage,
        reason: typeof obj.reason === 'string' ? cleanText(obj.reason, 200) : '',
      },
    };
  }

  // ---------------------------------------------------------------------------
  // Pending-operation persistence helpers
  // ---------------------------------------------------------------------------

  function pendingIsActive(pending) {
    return !!pending && ACTIVE_PENDING_STAGES.indexOf(pending.stage) !== -1;
  }

  function pendingIsUnresolved(pending) {
    return !!pending && pending.stage === 'unresolved';
  }

  function corruptPending() {
    return {
      v: PROTOCOL_VERSION,
      id: '(记录损坏)',
      kind: 'unknown',
      action: null,
      deviceId: '未知',
      topicPrefix: '',
      payload: null,
      stage: 'unresolved',
      createdAt: 0,
      exp: 0,
      unresolvedReason: 'corrupt',
      unresolvedDetail: '',
      deviceReason: '',
      unresolvedAt: 0,
      lateEvent: null,
    };
  }

  function normalizeLateEvent(raw) {
    if (!isPlainObject(raw)) return null;
    if (EVENT_STAGES.indexOf(raw.stage) === -1) return null;
    return {
      stage: raw.stage,
      reason: typeof raw.reason === 'string' ? cleanText(raw.reason, 200) : '',
      at: finiteNumber(raw.at) ? raw.at : 0,
    };
  }

  /**
   * Restore a pending record from localStorage.
   *
   * Any persisted record - even one that was "accepted" when the page closed -
   * is restored as unresolved, because time passed and the page cannot know
   * whether the device finished.  The caller must require an explicit user
   * confirmation before allowing new operations.  A present-but-corrupt record
   * is also restored as an unresolved gate rather than being silently dropped.
   *
   * Returns { pending, corrupted }.
   */
  function restorePending(input) {
    if (input === null || input === undefined || input === '') {
      return { pending: null, corrupted: false };
    }
    var raw = input;
    if (typeof raw === 'string') {
      try {
        raw = JSON.parse(raw);
      } catch (error) {
        return { pending: corruptPending(), corrupted: true };
      }
    }
    if (raw === null || raw === undefined) {
      return { pending: null, corrupted: false };
    }
    if (!isPlainObject(raw) || typeof raw.id !== 'string' || raw.id.length < 1 || raw.id.length > 128 ||
        (raw.kind !== 'cmd' && raw.kind !== 'config')) {
      return { pending: corruptPending(), corrupted: true };
    }
    var wasUnresolved = raw.stage === 'unresolved';
    var unresolvedReason = wasUnresolved && typeof raw.unresolvedReason === 'string' && raw.unresolvedReason
      ? cleanText(raw.unresolvedReason, 60)
      : 'reload';
    var pending = {
      v: PROTOCOL_VERSION,
      id: raw.id,
      kind: raw.kind,
      action: raw.action === 'tap' || raw.action === 'force_off' ? raw.action : null,
      deviceId: typeof raw.deviceId === 'string' ? cleanText(raw.deviceId, 128) : '未知',
      topicPrefix: typeof raw.topicPrefix === 'string' ? cleanText(raw.topicPrefix, 160) : '',
      payload: isPlainObject(raw.payload) ? raw.payload : null,
      stage: 'unresolved',
      createdAt: finiteNumber(raw.createdAt) ? raw.createdAt : 0,
      exp: finiteNumber(raw.exp) ? raw.exp : 0,
      baseRev: finiteNumber(raw.baseRev) ? raw.baseRev : null,
      values: isPlainObject(raw.values) ? raw.values : null,
      raw: isPlainObject(raw.raw) ? raw.raw : null,
      basedOn: isPlainObject(raw.basedOn) ? raw.basedOn : null,
      unresolvedReason: unresolvedReason,
      unresolvedDetail: typeof raw.unresolvedDetail === 'string' ? cleanText(raw.unresolvedDetail, 300) : '',
      deviceReason: typeof raw.deviceReason === 'string' ? cleanText(raw.deviceReason, 200) : '',
      unresolvedAt: finiteNumber(raw.unresolvedAt) ? raw.unresolvedAt : 0,
      lateEvent: normalizeLateEvent(raw.lateEvent),
    };
    return { pending: pending, corrupted: false };
  }

  function normalizeLastResult(input) {
    var raw = input;
    if (typeof raw === 'string') {
      try {
        raw = JSON.parse(raw);
      } catch (error) {
        return null;
      }
    }
    if (!isPlainObject(raw)) return null;
    if (raw.kind !== 'cmd' && raw.kind !== 'config') return null;
    if (raw.action !== null && raw.action !== undefined &&
        raw.action !== 'tap' && raw.action !== 'force_off') return null;
    var statuses = ['done', 'rejected', 'unknown', 'acknowledged'];
    if (statuses.indexOf(raw.status) === -1) return null;
    return {
      kind: raw.kind,
      action: raw.action === 'tap' || raw.action === 'force_off' ? raw.action : null,
      status: raw.status,
      reason: typeof raw.reason === 'string' ? cleanText(raw.reason, 200) : '',
      generatedReason: typeof raw.generatedReason === 'string' ? cleanText(raw.generatedReason, 80) : '',
      at: finiteNumber(raw.at) ? raw.at : 0,
      id: typeof raw.id === 'string' ? cleanText(raw.id, 128) : '',
    };
  }

  function resolveTimeouts(overrides) {
    var result = {
      connectMs: TIMEOUTS.connectMs,
      subscribeMs: TIMEOUTS.subscribeMs,
      publishMs: TIMEOUTS.publishMs,
      acceptMs: TIMEOUTS.acceptMs,
      resultMs: TIMEOUTS.resultMs,
    };
    if (!isPlainObject(overrides)) return result;
    var keys = ['connectMs', 'subscribeMs', 'publishMs', 'acceptMs', 'resultMs'];
    for (var i = 0; i < keys.length; i++) {
      var key = keys[i];
      var value = overrides[key];
      if (finiteNumber(value) && value >= 50 && value <= 120000) {
        result[key] = Math.floor(value);
      }
    }
    return result;
  }

  function describeReason(reason) {
    if (reason === null || reason === undefined || reason === '') return '';
    var key = String(reason).slice(0, 120);
    var label = own(REASON_LABELS, key) ? REASON_LABELS[key] : null;
    if (label && label !== key) {
      return label + '（' + key + '）';
    }
    return label || key;
  }

  return Object.freeze({
    PROTOCOL_VERSION: PROTOCOL_VERSION,
    TOPIC_ROOT: TOPIC_ROOT,
    RANGES: RANGES,
    COMMAND_TTL_SECONDS: COMMAND_TTL_SECONDS,
    TIMEOUTS: TIMEOUTS,
    STORAGE_KEYS: STORAGE_KEYS,
    EVENT_STAGES: EVENT_STAGES,
    isValidDeviceId: isValidDeviceId,
    buildTopics: buildTopics,
    isValidUuid: isValidUuid,
    validateBrokerUrl: validateBrokerUrl,
    validateSettingsInput: validateSettingsInput,
    sanitizeStoredSettings: sanitizeStoredSettings,
    validateConfigInput: validateConfigInput,
    valuesFromConfig: valuesFromConfig,
    rawValuesFromValues: rawValuesFromValues,
    rawValuesFromConfig: rawValuesFromConfig,
    showLongHoldField: showLongHoldField,
    includeLongHoldInPayload: includeLongHoldInPayload,
    sameConfigValues: sameConfigValues,
    configMatchesSubmitted: configMatchesSubmitted,
    buildCmdPayload: buildCmdPayload,
    buildConfigPayload: buildConfigPayload,
    parseState: parseState,
    parseConfig: parseConfig,
    parseEvent: parseEvent,
    pendingIsActive: pendingIsActive,
    pendingIsUnresolved: pendingIsUnresolved,
    restorePending: restorePending,
    normalizeLastResult: normalizeLastResult,
    resolveTimeouts: resolveTimeouts,
    describeReason: describeReason,
    cleanText: cleanText,
  });
});
