/*
 * Minimal Chrome/Edge DevTools Protocol driver for E2E tests.  No npm
 * dependencies: it uses Node's built-in fetch and WebSocket (Node >= 22) and
 * the locally installed Chrome or Edge.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import fssync from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const TMP_ROOT = path.join(HERE, '.tmp');

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function findBrowser() {
  const candidates = [
    process.env.RPB_BROWSER,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fssync.existsSync(candidate)) return candidate;
  }
  throw new Error('未找到 Chrome/Edge。请设置环境变量 RPB_BROWSER 指向浏览器可执行文件。');
}

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.handlers = new Map();
    ws.addEventListener('message', (event) => {
      let message;
      try { message = JSON.parse(String(event.data)); } catch (error) { return; }
      if (message.id !== undefined) {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        if (message.error) pending.reject(new Error(message.error.message + (message.error.data ? ' ' + message.error.data : '')));
        else pending.resolve(message.result);
      } else if (message.method) {
        const list = this.handlers.get(message.method);
        if (list) {
          for (const fn of [...list]) {
            try { fn(message.params); } catch (error) { /* listener error */ }
          }
        }
      }
    });
    ws.addEventListener('close', () => {
      for (const pending of this.pending.values()) pending.reject(new Error('CDP connection closed'));
      this.pending.clear();
    });
  }

  static async connect(url, timeoutMs = 10000) {
    const ws = new WebSocket(url);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP websocket open timeout')), timeoutMs);
      ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('CDP websocket error')); }, { once: true });
    });
    return new CDP(ws);
  }

  send(method, params = {}) {
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  on(method, handler) {
    if (!this.handlers.has(method)) this.handlers.set(method, []);
    this.handlers.get(method).push(handler);
  }

  once(method, timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
      const list = this.handlers.get(method) || [];
      const handler = (params) => {
        clearTimeout(timer);
        const index = list.indexOf(handler);
        if (index >= 0) list.splice(index, 1);
        resolve(params);
      };
      list.push(handler);
      this.handlers.set(method, list);
      const timer = setTimeout(() => {
        const index = list.indexOf(handler);
        if (index >= 0) list.splice(index, 1);
        reject(new Error('等待事件超时：' + method));
      }, timeoutMs);
    });
  }

  close() {
    try { this.ws.close(); } catch (error) { /* ignore */ }
  }
}

export async function launchBrowser(options = {}) {
  const browserPath = options.executablePath || findBrowser();
  const width = options.width || 390;
  const height = options.height || 844;
  await fs.mkdir(TMP_ROOT, { recursive: true });
  const profileDir = await fs.mkdtemp(path.join(TMP_ROOT, 'profile-'));
  const args = [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-sync',
    '--disable-default-apps',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--metrics-recording-only',
    '--mute-audio',
    '--hide-scrollbars',
    '--no-service-autorun',
    '--password-store=basic',
    '--use-mock-keychain',
    '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`,
    `--window-size=${width},${height}`,
    'about:blank',
  ];
  const child = spawn(browserPath, args, { stdio: 'ignore', windowsHide: true });
  let exitInfo = null;
  child.once('exit', (code, signal) => { exitInfo = { code, signal }; });

  const portFile = path.join(profileDir, 'DevToolsActivePort');
  const started = Date.now();
  let port = null;
  let browserWsPath = '';
  while (Date.now() - started < 20000) {
    if (fssync.existsSync(portFile)) {
      const text = await fs.readFile(portFile, 'utf8').catch(() => '');
      const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      if (lines[0]) {
        port = Number(lines[0]);
        browserWsPath = lines[1] || '';
        break;
      }
    }
    await sleep(100);
  }
  if (!port) {
    // On Windows the initial chrome.exe process can hand off to a new
    // browser process and exit with code 0, so a child exit alone is not
    // fatal; only a missing DevToolsActivePort is.
    try { child.kill(); } catch (error) { /* ignore */ }
    throw new Error('等待浏览器 DevTools 端口超时。' + (exitInfo ? '（启动进程退出：' + JSON.stringify(exitInfo) + '）' : ''));
  }

  let target = null;
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`);
      const list = await response.json();
      target = list.find((item) => item.type === 'page' && item.webSocketDebuggerUrl);
      if (target) break;
    } catch (error) { /* not ready */ }
    await sleep(100);
  }
  if (!target) {
    try { child.kill(); } catch (error) { /* ignore */ }
    throw new Error('未找到可连接的浏览器页面目标。');
  }
  const cdp = await CDP.connect(target.webSocketDebuggerUrl);
  const page = new BrowserPage(cdp, { width, height });

  async function close() {
    // Politely close the whole browser via the browser-level DevTools
    // endpoint.  Avoid taskkill /T on Windows: Chrome's launcher process is
    // not necessarily the browser process, and killing a stale tree can hit
    // unrelated processes.
    if (browserWsPath) {
      try {
        const ws = new WebSocket(`ws://127.0.0.1:${port}${browserWsPath}`);
        await new Promise((resolve) => {
          let finished = false;
          const finish = () => {
            if (finished) return;
            finished = true;
            resolve();
          };
          const timer = setTimeout(finish, 2000);
          ws.addEventListener('open', () => {
            try { ws.send(JSON.stringify({ id: 1, method: 'Browser.close' })); } catch (error) { finish(); }
            setTimeout(finish, 300);
          }, { once: true });
          ws.addEventListener('error', () => { clearTimeout(timer); finish(); }, { once: true });
          ws.addEventListener('close', () => { clearTimeout(timer); finish(); }, { once: true });
        });
      } catch (error) { /* ignore */ }
    }
    try { cdp.close(); } catch (error) { /* ignore */ }
    try { child.kill(); } catch (error) { /* ignore */ }
    // Wait until the DevTools HTTP endpoint is gone (browser really closed).
    const waitStart = Date.now();
    while (Date.now() - waitStart < 5000) {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/json/version`);
        if (!response.ok) break;
      } catch (error) {
        break;
      }
      await sleep(100);
    }
    await fs.rm(profileDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 }).catch(() => {});
  }

  return { cdp, page, child, port, profileDir, browserPath, close };
}

export class BrowserPage {
  constructor(cdp, options = {}) {
    this.cdp = cdp;
    this.width = options.width || 390;
    this.height = options.height || 844;
    this.consoleErrors = [];
    this.consoleMessages = [];
    this.exceptions = [];
    this.logEntries = [];
    this.requests = [];
    this.webSockets = [];
    this.loadingFailed = [];
    this.jsDialogs = [];
    this.initialised = false;
  }

  async init(options = {}) {
    if (this.initialised) return;
    this.initialised = true;
    const cdp = this.cdp;
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Network.enable');
    await cdp.send('Log.enable');
    cdp.on('Runtime.consoleAPICalled', (params) => {
      const text = (params.args || []).map((arg) => arg.value !== undefined ? String(arg.value) : (arg.description || '')).join(' ');
      this.consoleMessages.push({ type: params.type, text });
      if (params.type === 'error' || params.type === 'assert') this.consoleErrors.push(text);
    });
    cdp.on('Runtime.exceptionThrown', (params) => {
      const details = params.exceptionDetails || {};
      this.exceptions.push(details.exception && details.exception.description ? details.exception.description : (details.text || 'exception'));
    });
    cdp.on('Log.entryAdded', (params) => {
      const entry = params.entry || {};
      this.logEntries.push({ level: entry.level, text: entry.text, url: entry.url || '' });
    });
    cdp.on('Network.requestWillBeSent', (params) => {
      this.requests.push({ url: params.request.url, type: params.type, method: params.request.method });
    });
    cdp.on('Network.webSocketCreated', (params) => {
      this.webSockets.push(params.url);
    });
    cdp.on('Network.loadingFailed', (params) => {
      this.loadingFailed.push({ errorText: params.errorText, requestId: params.requestId, type: params.type });
    });
    cdp.on('Page.javascriptDialogOpening', (params) => {
      this.jsDialogs.push({ type: params.type, message: params.message });
      // The panel's only native browser dialog is its optional beforeunload
      // safety prompt.  Accept that one for the reload test; anything else
      // (alert/confirm/prompt) would be unexpected and is recorded then
      // dismissed so tests can fail on it.
      this.cdp.send('Page.handleJavaScriptDialog', { accept: params.type === 'beforeunload' }).catch(() => {});
    });
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: this.width,
      height: this.height,
      deviceScaleFactor: 2,
      mobile: true,
      screenWidth: this.width,
      screenHeight: this.height,
    });
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
    if (options.testTimeouts) {
      await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `window.RPB_TEST_TIMEOUTS = ${JSON.stringify(options.testTimeouts)};`,
      });
    }
  }

  async evaluate(expression) {
    const response = await this.cdp.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    if (response.exceptionDetails) {
      const details = response.exceptionDetails;
      throw new Error('页面求值异常：' + (details.exception && details.exception.description ? details.exception.description : details.text));
    }
    return response.result ? response.result.value : undefined;
  }

  async waitFor(fn, options = {}) {
    const timeout = options.timeout || 6000;
    const interval = options.interval || 25;
    const label = options.label || '条件';
    const started = Date.now();
    let lastError = null;
    let lastValue;
    while (Date.now() - started < timeout) {
      try {
        lastValue = await fn();
        if (lastValue) return lastValue;
      } catch (error) {
        lastError = error;
      }
      await sleep(interval);
    }
    throw new Error('等待超时：' + label + (lastError ? '；最后错误：' + lastError.message : '') + '；最后值：' + JSON.stringify(lastValue));
  }

  async snapshot() {
    return this.evaluate('window.RPB.getSnapshot()');
  }

  async waitForSnapshot(predicate, options = {}) {
    return this.waitFor(async () => {
      const snapshot = await this.snapshot();
      return predicate(snapshot) ? snapshot : false;
    }, { timeout: options.timeout || 6000, interval: 25, label: options.label || '页面状态' });
  }

  async goto(url, options = {}) {
    // Wait for the load event instead of hammering Runtime.evaluate while the
    // navigation is committing.  (Repeated evaluation during navigation was
    // observed to race with the new document's execution context in headless
    // Chrome; the load event guarantees the classic scripts have run.)
    const loaded = this.cdp.once('Page.loadEventFired', options.timeout || 10000).catch(() => null);
    await this.cdp.send('Page.navigate', { url });
    await loaded;
    await this.waitFor(async () => {
      return await this.evaluate('!!(window.RPB && window.RPB.ready === true && typeof window.RPB.getSnapshot === "function")');
    }, { timeout: options.timeout || 10000, label: '页面加载完成' });
  }

  async reload(options = {}) {
    const loaded = this.cdp.once('Page.loadEventFired', options.timeout || 10000).catch(() => null);
    await this.cdp.send('Page.reload', { ignoreCache: true });
    await loaded;
    await this.waitFor(async () => {
      return await this.evaluate('!!(window.RPB && window.RPB.ready === true && typeof window.RPB.getSnapshot === "function")');
    }, { timeout: options.timeout || 10000, label: '页面重新加载完成' });
  }

  async click(selector, options = {}) {
    const result = await this.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return 'missing';
      if (el.disabled && !${options.allowDisabled === true}) return 'disabled';
      el.click();
      return 'clicked';
    })()`);
    if (result === 'missing') throw new Error('找不到元素：' + selector);
    if (result === 'disabled') throw new Error('元素被禁用：' + selector);
  }

  async setValue(selector, value) {
    const result = await this.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return 'missing';
      if (el.disabled) return 'disabled';
      el.focus();
      el.value = ${JSON.stringify(String(value))};
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return 'set';
    })()`);
    if (result === 'missing') throw new Error('找不到输入框：' + selector);
    if (result === 'disabled') throw new Error('输入框被禁用：' + selector);
  }

  async setRange(selector, value) {
    const result = await this.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return 'missing';
      if (el.disabled) return 'disabled';
      el.focus();
      el.value = ${JSON.stringify(String(value))};
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return 'set';
    })()`);
    if (result === 'missing') throw new Error('找不到滑块：' + selector);
    if (result === 'disabled') throw new Error('滑块被禁用：' + selector);
  }

  async value(selector) {
    return this.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      return el ? el.value : null;
    })()`);
  }

  async text(selector) {
    return this.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      return el ? (el.innerText || el.textContent || '') : null;
    })()`);
  }

  async isHidden(selector) {
    return this.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      // Walk ancestors: controls inside an inactive tab panel or a hidden
      // field are not visible to the user.
      let node = el;
      while (node && node.nodeType === 1) {
        if (node.hidden) return true;
        const style = getComputedStyle(node);
        if (style.display === 'none' || style.visibility === 'hidden') return true;
        node = node.parentElement;
      }
      return false;
    })()`);
  }

  async isDisabled(selector) {
    return this.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      return el ? !!el.disabled : null;
    })()`);
  }

  async bodyText() {
    return this.evaluate('document.body.innerText');
  }

  async storageGet(key) {
    return this.evaluate(`window.localStorage.getItem(${JSON.stringify(key)})`);
  }

  async storageClear() {
    await this.evaluate('window.localStorage.clear()');
  }

  async pressKey(key, code = key) {
    await this.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code });
    await this.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code });
  }

  async screenshot(filePath, options = {}) {
    let params = { format: 'png', fromSurface: true, captureBeyondViewport: false };
    if (options.fullPage) {
      const metrics = await this.cdp.send('Page.getLayoutMetrics');
      const content = metrics.cssContentSize || metrics.contentSize;
      params = {
        format: 'png',
        fromSurface: true,
        captureBeyondViewport: true,
        clip: { x: 0, y: 0, width: Math.ceil(content.width), height: Math.min(Math.ceil(content.height), 7000), scale: 1 },
      };
    }
    const result = await this.cdp.send('Page.captureScreenshot', params);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, Buffer.from(result.data, 'base64'));
    return filePath;
  }

  async scrollTo(selector) {
    await this.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (el) el.scrollIntoView({ block: 'center' });
      return true;
    })()`);
    await sleep(120);
  }

  async setColorScheme(scheme) {
    await this.cdp.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-color-scheme', value: scheme }],
    });
    await sleep(120);
  }

  async layoutInfo() {
    return this.evaluate(`(() => {
      const visiblePanel = Array.from(document.querySelectorAll('.tab-panel')).find((p) => !p.hidden);
      const nav = document.querySelector('.tabbar').getBoundingClientRect();
      const tabs = Array.from(document.querySelectorAll('[role="tab"]')).map((tab) => {
        const box = tab.getBoundingClientRect();
        return { id: tab.id, selected: tab.getAttribute('aria-selected'), width: box.width, height: box.height };
      });
      return {
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight,
        scrollWidth: document.documentElement.scrollWidth,
        bodyScrollWidth: document.body.scrollWidth,
        scrollHeight: document.documentElement.scrollHeight,
        visiblePanel: visiblePanel ? visiblePanel.id : null,
        nav: { top: nav.top, bottom: nav.bottom, height: nav.height },
        tabs,
        colorScheme: getComputedStyle(document.documentElement).colorScheme,
        bodyBg: getComputedStyle(document.body).backgroundColor,
      };
    })()`);
  }
}

export default launchBrowser;
