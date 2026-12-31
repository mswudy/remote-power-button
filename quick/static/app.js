"use strict";

const $ = (selector) => document.querySelector(selector);

const STAGE_TEXT = {
  awaiting_accept: "等待设备接收",
  accepted: "设备已接收，执行中",
  unresolved: "结果未知",
};

const EVENT_STAGE_TEXT = {
  accepted: "设备已接收",
  done: "完成",
  rejected: "已拒绝",
  unknown: "结果未知",
};

const REASON_TEXT = {
  busy: "设备正忙",
  cooldown: "设备冷却中，请稍后再试",
  uncalibrated: "设备尚未校准",
  not_ready: "设备尚未就绪",
  expired: "命令已过期",
  time_invalid: "设备时间尚未同步",
  journal_fault: "设备命令日志故障",
  storage_error: "设备存储错误",
  mqtt_disconnected: "后台与设备服务连接中断",
  device_offline: "设备离线",
  not_calibrated: "设备尚未校准",
  device_not_ready: "设备尚未就绪",
  action_in_progress: "已有操作正在进行",
  unresolved: "结果未知，请先检查电脑",
  config_unavailable: "尚未收到设备参数",
  publish_failed: "命令发送失败",
  broker_disconnected: "MQTT 连接中断，操作结果未知",
  device_unknown: "设备报告结果未知",
  service_restart: "后台服务重启，上次操作结果未知",
  pending_file_corrupt: "未决操作记录异常，请先确认电脑",
  timeout_awaiting_accept: "等待设备接收超时，结果未知",
  timeout_accepted: "等待设备完成超时，结果未知",
  state_persist_failed: "无法保存操作状态，未发送命令",
  invalid_rest_deg: "静止角度需为 0–180°，步进 0.5°",
  invalid_press_deg: "按压角度需为 0–180°，步进 0.5°",
  invalid_tap_hold_ms: "点按保持需为 50–2000 的整数毫秒",
  angle_separation: "静止与按压角度至少相差 1°",
  invalid_request: "请求格式无效",
  invalid_json: "请求格式无效",
  forbidden: "请求被拒绝",
  no_unresolved_action: "当前没有未决操作",
  request_failed: "请求失败，请稍后重试",
};

const state = {
  snapshot: null,
  tab: "control",
  dirty: false,
  draftBaseRev: null,
  pendingSaveBaseRev: null,
  formInitialized: false,
  lastRenderedConfigRev: null,
  inFlight: false,
  refreshing: false,
  fetchError: false,
  modalPayload: null,
  modalFocus: null,
  noticeTimer: null,
  pollTimer: null,
};

const el = {
  connPill: $("#conn-pill"),
  notice: $("#global-notice"),
  tabs: [$("#tab-control"), $("#tab-debug")],
  panels: [$("#panel-control"), $("#panel-debug")],
  ctlOnline: $("#ctl-online"),
  ctlReady: $("#ctl-ready"),
  ctlCalibrated: $("#ctl-calibrated"),
  ctlFw: $("#ctl-fw"),
  controlMessage: $("#control-message"),
  tapButton: $("#tap-button"),
  tapSubtitle: $("#tap-subtitle"),
  ackControl: $("#ack-button-control"),
  ackDebug: $("#ack-button-debug"),
  debugMeta: $("#debug-meta"),
  dbgMqtt: $("#dbg-mqtt"),
  dbgSub: $("#dbg-sub"),
  dbgFw: $("#dbg-fw"),
  dbgState: $("#dbg-state"),
  dbgEvent: $("#dbg-event"),
  dbgPending: $("#dbg-pending"),
  dbgResult: $("#dbg-result"),
  rawJson: $("#raw-json"),
  cfgRev: $("#cfg-rev"),
  configForm: $("#config-form"),
  restInput: $("#rest-deg"),
  pressInput: $("#press-deg"),
  holdInput: $("#tap-hold-ms"),
  formError: $("#form-error"),
  cfgMessage: $("#cfg-message"),
  saveConfig: $("#save-config"),
  reloadConfig: $("#reload-config"),
  testTap: $("#test-tap"),
  modal: $("#modal"),
  modalText: $("#modal-text"),
  modalCancel: $("#modal-cancel"),
  modalConfirm: $("#modal-confirm"),
};

function reasonText(reason) {
  if (!reason) return "";
  return REASON_TEXT[reason] || reason;
}

function fmtTime(ms) {
  if (!ms) return "";
  try {
    return new Date(ms).toLocaleTimeString("zh-CN", { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
  } catch (e) {
    return "";
  }
}

function angleString(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return "";
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

function resultText(result) {
  if (!result) return "";
  const kind = result.kind === "config" ? "校准参数" : "点按";
  const time = fmtTime(result.at_ms);
  let text;
  if (result.status === "done") text = `${kind}成功`;
  else if (result.status === "rejected") text = `${kind}被设备拒绝：${reasonText(result.reason) || "未说明原因"}`;
  else if (result.status === "acknowledged") text = `已人工确认，未决操作已结束`;
  else text = `${kind}：${result.status || "未知"}`;
  return time ? `${text}（${time}）` : text;
}

function pendingText(pending) {
  if (!pending) return "";
  const kind = pending.kind === "config" ? "校准参数" : "点按";
  if (pending.stage === "unresolved") {
    return `${kind}结果未知，请先检查电脑或设备；确认后点击下方按钮结束未决操作。`;
  }
  if (pending.stage === "accepted") {
    return pending.kind === "config" ? "设备已接收，正在应用校准参数…" : "设备已接收，正在执行点按…";
  }
  return pending.kind === "config" ? "正在保存校准参数，等待设备接收…" : "正在发送点按命令，等待设备接收…";
}

function pendingDebugText(pending) {
  if (!pending) return "无";
  const kind = pending.kind === "config" ? "参数保存" : "点按";
  const stage = STAGE_TEXT[pending.stage] || pending.stage || "未知";
  const reason = pending.reason ? `（${reasonText(pending.reason)}）` : "";
  return `${kind} · ${stage}${reason}`;
}

function eventText(event) {
  if (!event) return "—";
  const stage = EVENT_STAGE_TEXT[event.stage] || event.stage || "未知事件";
  const reason = event.reason ? `（${reasonText(event.reason)}）` : "";
  const time = fmtTime(event.at_ms);
  return `${stage}${reason}${time ? ` · ${time}` : ""}`;
}

function setPill(text, cls) {
  el.connPill.textContent = text;
  el.connPill.className = `pill ${cls}`;
}

function showNotice(text) {
  if (!text) return;
  el.notice.textContent = text;
  el.notice.hidden = false;
  clearTimeout(state.noticeTimer);
  state.noticeTimer = setTimeout(() => {
    el.notice.hidden = true;
  }, 6000);
}

function hideNotice() {
  clearTimeout(state.noticeTimer);
  el.notice.hidden = true;
}

async function api(path, options = {}) {
  let response;
  try {
    response = await fetch(path, { cache: "no-store", ...options });
  } catch (error) {
    throw new Error("网络请求失败，请检查网络");
  }
  if (response.status === 401) {
    throw new Error("登录状态已失效，请刷新页面重新登录");
  }
  let data = null;
  try {
    data = await response.json();
  } catch (error) {
    data = null;
  }
  if (!response.ok && !(data && typeof data === "object" && "ok" in data)) {
    throw new Error(`HTTP ${response.status}`);
  }
  return { status: response.status, data: data || {} };
}

function isInputFocused() {
  const active = document.activeElement;
  return active === el.restInput || active === el.pressInput || active === el.holdInput;
}

function populateForm(cfg) {
  if (!cfg) return;
  el.restInput.value = angleString(cfg.rest_deg);
  el.pressInput.value = angleString(cfg.press_deg);
  el.holdInput.value = String(cfg.tap_hold_ms);
  state.formInitialized = true;
  state.lastRenderedConfigRev = cfg.rev;
  state.draftBaseRev = cfg.rev;
}

function syncDraftAndSaveState(snapshot) {
  const cfg = snapshot.config;
  if (!cfg) return;
  if (state.pendingSaveBaseRev !== null) {
    const pending = snapshot.pending;
    const result = snapshot.last_result;
    if (!pending && result && result.kind === "config") {
      if (result.status === "acknowledged") {
        state.pendingSaveBaseRev = null;
        state.dirty = false;
        state.formInitialized = false;
        hideFormError();
      } else if (result.status === "rejected") {
        // Keep the user's draft so it can be corrected and retried.
        state.pendingSaveBaseRev = null;
      } else if (result.status === "done" && cfg.rev !== state.pendingSaveBaseRev) {
        state.pendingSaveBaseRev = null;
        state.dirty = false;
        state.formInitialized = false;
        hideFormError();
      }
    }
  }
  if (!state.dirty && !state.pendingSaveBaseRev && !isInputFocused()) {
    if (!state.formInitialized || state.lastRenderedConfigRev !== cfg.rev) {
      populateForm(cfg);
    }
  }
}

function hideFormError() {
  el.formError.textContent = "";
  el.formError.hidden = true;
  el.restInput.removeAttribute("aria-invalid");
  el.pressInput.removeAttribute("aria-invalid");
  el.holdInput.removeAttribute("aria-invalid");
}

function showFormError(code) {
  el.formError.textContent = reasonText(code);
  el.formError.hidden = false;
}

function renderService(snapshot) {
  if (!snapshot) {
    setPill(state.fetchError ? "无法连接后台" : "连接中", state.fetchError ? "pill-err" : "pill-warn");
    return;
  }
  const svc = snapshot.service;
  if (svc.mqtt_connected && svc.subscribed) setPill("已连接", "pill-ok");
  else if (svc.mqtt_connected) setPill("正在订阅…", "pill-warn");
  else setPill("后台连接中", "pill-err");
}

function setStatus(node, text, cls = "") {
  node.textContent = text;
  node.className = cls;
}

function renderControl(snapshot) {
  const pending = snapshot ? snapshot.pending : null;
  const unresolved = !!(pending && pending.stage === "unresolved");
  const ackDisabled = state.inFlight || !unresolved;
  el.ackControl.hidden = !unresolved;
  el.ackDebug.hidden = !unresolved;
  el.ackControl.disabled = ackDisabled;
  el.ackDebug.disabled = ackDisabled;

  if (!snapshot) {
    setStatus(el.ctlOnline, "—");
    setStatus(el.ctlReady, "—");
    setStatus(el.ctlCalibrated, "—");
    setStatus(el.ctlFw, "—");
    el.controlMessage.textContent = state.fetchError ? "无法连接服务后台，请稍后重试。" : "正在读取状态…";
    el.controlMessage.className = `message${state.fetchError ? " is-error" : ""}`;
    el.tapButton.disabled = true;
    el.tapSubtitle.textContent = state.fetchError ? "无法连接服务后台" : "正在连接后台…";
    return;
  }

  const device = snapshot.device;
  const seen = !!device.state_seen;
  const online = !!device.online;
  const ready = !!device.ready;
  const calibrated = !!device.calibrated;
  setStatus(el.ctlOnline, !seen ? "等待状态" : online ? "在线" : "离线", !seen ? "warn" : online ? "ok" : "bad");
  setStatus(el.ctlReady, !seen ? "—" : ready ? "是" : "否", seen ? (ready ? "ok" : "warn") : "");
  setStatus(el.ctlCalibrated, !seen ? "—" : calibrated ? "是" : "否", seen ? (calibrated ? "ok" : "bad") : "");
  setStatus(el.ctlFw, device.fw || "—");

  let message = "";
  let messageClass = "";
  if (pending) {
    message = pendingText(pending);
    messageClass = pending.stage === "unresolved" ? "is-error" : "";
  } else if (!snapshot.service.mqtt_connected || !snapshot.service.subscribed) {
    message = "服务后台正在连接设备服务…";
  } else if (!seen) {
    message = "等待设备上报状态…";
  } else if (!online) {
    message = "设备离线，请检查 ESP32、后台服务和供电。";
    messageClass = "is-error";
  } else if (!calibrated) {
    message = "设备尚未校准，请到“调试”页检查参数。";
    messageClass = "is-error";
  } else if (!ready) {
    message = "设备尚未就绪，请稍后再试。";
  } else if (snapshot.last_result) {
    message = resultText(snapshot.last_result);
    messageClass = snapshot.last_result.status === "done" ? "is-ok" : snapshot.last_result.status === "rejected" ? "is-error" : "";
  } else {
    message = "设备已就绪，可以直接点按。";
    messageClass = "is-ok";
  }
  el.controlMessage.textContent = message;
  el.controlMessage.className = `message ${messageClass}`;

  let subtitle;
  if (state.inFlight) subtitle = "正在发送请求…";
  else if (unresolved) subtitle = "请先检查电脑，再结束未决操作";
  else if (!snapshot.can_tap) subtitle = reasonText(snapshot.block_reason) || "当前不可用";
  else subtitle = "真实触发一次物理短按";
  el.tapSubtitle.textContent = subtitle;
  el.tapButton.disabled = state.inFlight || !snapshot.can_tap;
}

function renderDebug(snapshot) {
  if (!snapshot) {
    for (const node of [el.dbgMqtt, el.dbgSub, el.dbgFw, el.dbgState, el.dbgEvent, el.dbgPending, el.dbgResult]) {
      node.textContent = "—";
    }
    el.rawJson.textContent = "—";
    el.cfgRev.textContent = "";
    return;
  }
  const svc = snapshot.service;
  const device = snapshot.device;
  el.dbgMqtt.textContent = svc.mqtt_connected ? "已连接" : "未连接";
  el.dbgSub.textContent = svc.subscribed ? "已订阅 state/config/event" : "未完成订阅";
  el.dbgFw.textContent = device.fw || "—";
  el.dbgState.textContent = device.state_seen
    ? `在线：${device.online ? "是" : "否"} / 就绪：${device.ready ? "是" : "否"} / 已校准：${device.calibrated ? "是" : "否"}`
    : "尚未收到状态";
  el.dbgEvent.textContent = eventText(snapshot.last_event);
  el.dbgPending.textContent = pendingDebugText(snapshot.pending);
  el.dbgResult.textContent = snapshot.last_result ? resultText(snapshot.last_result) : "—";
  el.rawJson.textContent = JSON.stringify(snapshot, null, 2);
  el.cfgRev.textContent = snapshot.config ? `rev ${snapshot.config.rev}` : "等待设备参数";
  el.debugMeta.textContent = state.fetchError ? "页面与服务后台的连接异常" : "";
}

function readAngleInput(input) {
  const raw = input.value.trim();
  if (raw === "") return { code: "invalid_angle" };
  const value = Number(raw);
  if (!Number.isFinite(value)) return { code: "invalid_angle" };
  const tenths = value * 10;
  const rounded = Math.round(tenths);
  if (Math.abs(tenths - rounded) > 1e-6 || rounded < 0 || rounded > 1800 || rounded % 5 !== 0) {
    return { code: "invalid_angle" };
  }
  return { value: rounded / 10, tenths: rounded };
}

function readConfigForm() {
  const rest = readAngleInput(el.restInput);
  if ("code" in rest) return { error: "invalid_rest_deg", focus: el.restInput };
  const press = readAngleInput(el.pressInput);
  if ("code" in press) return { error: "invalid_press_deg", focus: el.pressInput };
  const rawHold = el.holdInput.value.trim();
  if (!/^\d+$/.test(rawHold)) return { error: "invalid_tap_hold_ms", focus: el.holdInput };
  const hold = Number(rawHold);
  if (!Number.isInteger(hold) || hold < 50 || hold > 2000) {
    return { error: "invalid_tap_hold_ms", focus: el.holdInput };
  }
  if (Math.abs(rest.tenths - press.tenths) < 10) {
    return { error: "angle_separation", focus: el.pressInput };
  }
  return {
    payload: { rest_deg: rest.value, press_deg: press.value, tap_hold_ms: hold },
    rest,
    press,
    hold,
  };
}

function renderForm(snapshot) {
  if (!snapshot) {
    el.saveConfig.disabled = true;
    el.reloadConfig.disabled = true;
    el.testTap.disabled = true;
    el.restInput.disabled = true;
    el.pressInput.disabled = true;
    el.holdInput.disabled = true;
    el.cfgMessage.textContent = state.fetchError ? "无法连接服务后台。" : "等待状态…";
    el.cfgMessage.className = `message${state.fetchError ? " is-error" : ""}`;
    return;
  }
  const cfg = snapshot.config;
  const pending = snapshot.pending;
  const waitingSave = state.pendingSaveBaseRev !== null;
  const conflict = !!(state.dirty && cfg && !waitingSave && state.draftBaseRev !== null && state.draftBaseRev !== cfg.rev);
  const busy = !!pending || state.inFlight || waitingSave;
  const fieldsDisabled = busy || !cfg;
  el.restInput.disabled = fieldsDisabled;
  el.pressInput.disabled = fieldsDisabled;
  el.holdInput.disabled = fieldsDisabled;
  el.reloadConfig.disabled = busy || !cfg;
  el.saveConfig.disabled = !(state.dirty && cfg && snapshot.can_config && !busy && !conflict);
  el.testTap.disabled = state.inFlight || !snapshot.can_tap;

  let text = "";
  let cls = "";
  if (pending) {
    text = pendingText(pending);
    cls = pending.stage === "unresolved" ? " is-error" : "";
  } else if (waitingSave) {
    text = "参数已发送，等待设备上报新配置…";
  } else if (!cfg) {
    text = "等待设备上报参数…";
  } else if (!snapshot.can_config && state.dirty) {
    text = `当前无法保存：${reasonText(snapshot.config_block_reason) || "设备未就绪"}`;
    cls = " is-error";
  } else if (conflict) {
    text = "设备参数已在别处变化，请先点击“重新载入设备参数”再修改。";
    cls = " is-error";
  } else if (state.dirty) {
    text = "有未保存的修改。保存前请确认机械安全。";
  } else {
    text = "当前显示的是设备已保存的参数。";
  }
  el.cfgMessage.textContent = text;
  el.cfgMessage.className = `message${cls}`;
}

function render() {
  const snapshot = state.snapshot;
  renderService(snapshot);
  renderControl(snapshot);
  if (snapshot) syncDraftAndSaveState(snapshot);
  renderDebug(snapshot);
  renderForm(snapshot);
  // Re-render the control message/subtitle after syncDraft may have cleared a
  // pending config save.
  if (snapshot) renderControl(snapshot);
}

function activateTab(name) {
  state.tab = name === "debug" ? "debug" : "control";
  el.tabs.forEach((tab, index) => {
    const active = (index === 0 && state.tab === "control") || (index === 1 && state.tab === "debug");
    tab.classList.toggle("is-active", active);
    tab.setAttribute("aria-selected", active ? "true" : "false");
    tab.tabIndex = active ? 0 : -1;
  });
  el.panels.forEach((panel, index) => {
    panel.hidden = !((index === 0 && state.tab === "control") || (index === 1 && state.tab === "debug"));
  });
  if (state.tab === "debug" && state.snapshot && state.snapshot.config && !state.dirty) {
    populateForm(state.snapshot.config);
  }
  render();
}

async function refresh() {
  if (state.refreshing) return;
  state.refreshing = true;
  try {
    const { data } = await api("/api/status");
    state.snapshot = data;
    state.fetchError = false;
  } catch (error) {
    state.snapshot = null;
    state.fetchError = true;
  } finally {
    state.refreshing = false;
    render();
    scheduleNextPoll();
  }
}

function computePollDelay() {
  const pending = state.snapshot && state.snapshot.pending;
  if (state.inFlight) return 250;
  if (pending && pending.stage !== "unresolved") return 350;
  if (state.fetchError) return 1500;
  if (document.hidden) return 10000;
  return 2500;
}

function scheduleNextPoll(delay) {
  if (state.pollTimer) {
    clearTimeout(state.pollTimer);
    state.pollTimer = null;
  }
  const nextDelay = typeof delay === "number" ? delay : computePollDelay();
  state.pollTimer = setTimeout(() => {
    state.pollTimer = null;
    refresh();
  }, nextDelay);
}

function readInitialSnapshot() {
  const node = document.getElementById("initial-status");
  if (!node) return null;
  try {
    const value = JSON.parse(node.textContent || "");
    return value && typeof value === "object" ? value : null;
  } catch (error) {
    return null;
  }
}

async function sendTap() {
  if (state.inFlight) return;
  state.inFlight = true;
  render();
  try {
    const { data } = await api("/api/tap", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-RPB-Action": "1" },
      body: "{}",
    });
    if (data.snapshot) state.snapshot = data.snapshot;
    if (data.ok) hideNotice();
    else showNotice(reasonText(data.error) || "无法发送点按");
  } catch (error) {
    showNotice(error.message || "请求失败");
  } finally {
    state.inFlight = false;
    render();
    scheduleNextPoll();
  }
}

async function acknowledge() {
  if (state.inFlight) return;
  state.inFlight = true;
  render();
  try {
    const { data } = await api("/api/ack", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-RPB-Action": "1" },
      body: "{}",
    });
    if (data.snapshot) state.snapshot = data.snapshot;
    if (data.ok) hideNotice();
    else showNotice(reasonText(data.error) || "无法结束未决操作");
  } catch (error) {
    showNotice(error.message || "请求失败");
  } finally {
    state.inFlight = false;
    render();
    scheduleNextPoll();
  }
}

function openModal(payload, summary) {
  state.modalPayload = payload;
  state.modalFocus = document.activeElement;
  el.modalText.textContent = summary;
  el.modal.hidden = false;
  el.modalCancel.focus();
}

function closeModal(restoreFocus = true) {
  el.modal.hidden = true;
  state.modalPayload = null;
  if (restoreFocus && state.modalFocus && typeof state.modalFocus.focus === "function") {
    state.modalFocus.focus();
  }
  state.modalFocus = null;
}

async function sendConfig(payload) {
  if (state.inFlight) return;
  const baseRev = state.draftBaseRev;
  state.inFlight = true;
  hideNotice();
  el.saveConfig.disabled = true;
  try {
    const { data } = await api("/api/config", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-RPB-Action": "1" },
      body: JSON.stringify(payload),
    });
    if (data.snapshot) state.snapshot = data.snapshot;
    if (data.ok) {
      state.pendingSaveBaseRev = baseRev;
      hideFormError();
      hideNotice();
    } else {
      showNotice(reasonText(data.error) || "保存失败");
    }
  } catch (error) {
    showNotice(error.message || "保存请求失败");
  } finally {
    state.inFlight = false;
    render();
    scheduleNextPoll();
  }
}

function markDirty() {
  if (!state.dirty) {
    state.dirty = true;
    state.draftBaseRev = state.snapshot && state.snapshot.config ? state.snapshot.config.rev : null;
  }
  hideFormError();
  renderForm(state.snapshot);
}

el.tabControl = el.tabs[0];
el.tabDebug = el.tabs[1];
el.tabControl.addEventListener("click", () => activateTab("control"));
el.tabDebug.addEventListener("click", () => activateTab("debug"));
el.tapButton.addEventListener("click", sendTap);
el.testTap.addEventListener("click", sendTap);
el.ackControl.addEventListener("click", acknowledge);
el.ackDebug.addEventListener("click", acknowledge);
el.reloadConfig.addEventListener("click", () => {
  if (!state.snapshot || !state.snapshot.config) return;
  state.dirty = false;
  state.pendingSaveBaseRev = null;
  state.formInitialized = false;
  hideFormError();
  populateForm(state.snapshot.config);
  render();
});
for (const input of [el.restInput, el.pressInput, el.holdInput]) {
  input.addEventListener("input", markDirty);
}
el.configForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const snapshot = state.snapshot;
  if (!snapshot || !el.saveConfig || el.saveConfig.disabled) return;
  const parsed = readConfigForm();
  if (parsed.error) {
    showFormError(parsed.error);
    if (parsed.focus) parsed.focus.focus();
    return;
  }
  const cfg = snapshot.config;
  if (!cfg) {
    showFormError("config_unavailable");
    return;
  }
  if (String(parsed.payload.rest_deg) === String(cfg.rest_deg) &&
      String(parsed.payload.press_deg) === String(cfg.press_deg) &&
      parsed.payload.tap_hold_ms === cfg.tap_hold_ms) {
    showFormError("参数没有变化");
    return;
  }
  const summary = `将把校准参数从 静止 ${angleString(cfg.rest_deg)}° / 按压 ${angleString(cfg.press_deg)}° / 保持 ${cfg.tap_hold_ms}ms 改为 静止 ${angleString(parsed.payload.rest_deg)}° / 按压 ${angleString(parsed.payload.press_deg)}° / 保持 ${parsed.payload.tap_hold_ms}ms。保存后会真实写入 ESP32，并可能转动舵机；请确认机械安全后再继续。`;
  openModal(parsed.payload, summary);
});
el.modalCancel.addEventListener("click", () => closeModal());
el.modalConfirm.addEventListener("click", () => {
  const payload = state.modalPayload;
  if (!payload) {
    closeModal();
    return;
  }
  const cfg = state.snapshot && state.snapshot.config;
  if (!state.snapshot || !state.snapshot.can_config || !cfg || state.draftBaseRev !== cfg.rev || state.inFlight) {
    closeModal();
    showNotice("设备状态或参数已变化，请重新载入后再保存。");
    return;
  }
  closeModal(false);
  sendConfig(payload);
});
el.modal.addEventListener("keydown", (event) => {
  if (event.key === "Escape") closeModal();
});
document.addEventListener("keydown", (event) => {
  if (!el.modal.hidden) return;
  if (state.tab === "control" && event.key === "ArrowRight") {
    event.preventDefault();
    el.tabDebug.focus();
    activateTab("debug");
  } else if (state.tab === "debug" && event.key === "ArrowLeft") {
    event.preventDefault();
    el.tabControl.focus();
    activateTab("control");
  }
});
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) {
    if (state.pollTimer) {
      clearTimeout(state.pollTimer);
      state.pollTimer = null;
    }
    refresh();
  } else {
    scheduleNextPoll(10000);
  }
});

activateTab("control");
const initialSnapshot = readInitialSnapshot();
if (initialSnapshot) {
  state.snapshot = initialSnapshot;
  state.fetchError = false;
  render();
  scheduleNextPoll(1500);
} else {
  refresh();
}
