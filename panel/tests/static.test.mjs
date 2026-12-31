// Static/asset integrity checks.  Run with: node --test tests/static.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const read = (relative) => fs.readFile(path.join(ROOT, relative), 'utf8');

const MQTT_SHA256 = 'c73b6adefa3f04e50f779a02c8b472d206f5387cd6244a55b71052e9e9134a5e';

test('index.html loads only local scripts/styles and declares no external resources', async () => {
  const html = await read('index.html');
  assert.equal(/https?:\/\//i.test(html), false, 'index.html 不应出现外部 http(s) 地址');
  assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(html), false, '不应有内联脚本');
  assert.equal(/<style[\s>]/i.test(html), false, '不应有内联样式块');
  assert.equal(/\sstyle="/i.test(html), false, '不应有内联 style 属性');
  const scripts = [...html.matchAll(/<script[^>]*\bsrc="([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(scripts, ['vendor/mqtt.min.js', 'core.js', 'app.js']);
  const styles = [...html.matchAll(/<link[^>]*rel="stylesheet"[^>]*href="([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(styles, ['styles.css']);
  assert.match(html, /<html lang="zh-CN">/);
  assert.match(html, /name="viewport"/);
  assert.match(html, /http-equiv="Content-Security-Policy"/);
  assert.match(html, /connect-src ws: wss:/);
  assert.match(html, /worker-src 'self' blob:/);
  assert.match(html, /object-src 'none'/);
  assert.match(html, /base-uri 'none'/);
  assert.match(html, /form-action 'none'/);
});

test('index.html contains the safety copy, hidden force-off button and password input', async () => {
  const html = await read('index.html');
  assert.match(html, /这只是“点按电源键”，不是电脑状态开关/);
  assert.match(html, /结果未知，请先检查电脑/);
  assert.match(html, /保存并应用/);
  assert.match(html, /初始校准/);
  assert.match(html, /网页校准步骤/);
  assert.match(html, /脱开电脑/);
  assert.match(html, /假按钮/);
  assert.match(html, /点按会真实触发电脑电源键/);
  assert.match(html, /id="calibration-guide"[^>]*\bhidden\b/);
  assert.match(html, /我已检查电脑，确认结束未决操作/);
  assert.match(html, /id="btn-force-off"[^>]*\bhidden\b/);
  assert.match(html, /id="password"[^>]*type="password"/);
  assert.match(html, /id="btn-tap"[^>]*\bdisabled\b/);
  assert.match(html, /<noscript>/);
  assert.match(html, /不含密码/);
});

test('broker address, username, password and device id have no hardcoded defaults in page source', async () => {
  const files = ['index.html', 'app.js', 'core.js'];
  for (const file of files) {
    const source = await read(file);
    // Actual broker endpoints in documentation use a reserved example domain;
    // no endpoint should appear in runtime source/html.
    const endpoints = source.match(/wss?:\/\/[A-Za-z0-9][A-Za-z0-9.-]*/g) || [];
    assert.deepEqual(endpoints, [], `${file} 不应写死 Broker 地址：${endpoints.join(', ')}`);
    // Chinese strings are user-facing validation messages; an ASCII-only
    // literal would look like a real default credential and is rejected.
    assert.equal(/password\s*[:=]\s*['"](?![^'"]*[\u4e00-\u9fff])[^'"]+['"]/.test(source), false, `${file} 不应写死密码`);
    assert.equal(/deviceId\s*[:=]\s*['"](?![^'"]*[\u4e00-\u9fff])[^'"]+['"]/.test(source), false, `${file} 不应写死设备 ID`);
    assert.equal(/username\s*[:=]\s*['"](?![^'"]*[\u4e00-\u9fff])[^'"]+['"]/.test(source), false, `${file} 不应写死用户名`);
  }
  const html = await read('index.html');
  // Range sliders need a numeric initial value; text/url/password/number
  // inputs must not carry hard-coded connection defaults.
  assert.equal(/<input(?![^>]*type="range")[^>]*\svalue="[^"]*"/.test(html), false, '非滑块输入框不应带硬编码默认值');
  assert.match(html, /placeholder="wss:\/\/你的域名:8084\/mqtt"/, '仅允许非真实占位提示');
});

test('styles.css uses only local/built-in resources', async () => {
  const css = await read('styles.css');
  assert.equal(/@import/i.test(css), false);
  assert.equal(/url\s*\(/i.test(css), false, '不应引用外部或内联资源 URL');
  assert.equal(/https?:\/\//i.test(css), false);
  assert.equal(/@font-face/i.test(css), false, '不使用外部字体');
  assert.match(css, /prefers-reduced-motion/);
  assert.match(css, /@media \(min-width: 640px\)/);
});

test('iOS-style redesign: bottom tab navigation, sliders/steppers, test entry and light/dark tokens', async () => {
  const html = await read('index.html');
  assert.match(html, /<meta name="color-scheme" content="light dark">/);
  assert.match(html, /name="theme-color" content="#F2F2F7" media="\(prefers-color-scheme: light\)"/);
  assert.match(html, /name="theme-color" content="#000000" media="\(prefers-color-scheme: dark\)"/);
  assert.match(html, /<nav class="tabbar" aria-label="主导航">/);
  assert.match(html, /id="tabbar" role="tablist"/);
  assert.equal((html.match(/role="tab"/g) || []).length, 3);
  assert.equal((html.match(/role="tabpanel"/g) || []).length, 3);
  for (const [tab, panel] of [['tab-control', 'panel-control'], ['tab-calibration', 'panel-calibration'], ['tab-connection', 'panel-connection']]) {
    assert.match(html, new RegExp(`id="${tab}"[^>]*role="tab"[^>]*aria-controls="${panel}"`));
    assert.match(html, new RegExp(`id="${panel}"[^>]*role="tabpanel"[^>]*aria-labelledby="${tab}"`));
  }
  assert.match(html, /id="tab-connection"[^>]*aria-selected="true"[^>]*tabindex="0"/, '无保存设置时静态初始页应为连接标签');
  assert.match(html, /id="tab-control"[^>]*aria-selected="false"[^>]*tabindex="-1"/);
  for (const label of ['控制', '校准', '连接']) assert.match(html, new RegExp(`<span class="tab-label">${label}</span>`));
  // Main touch-friendly controls and calibration controls.
  assert.match(html, /id="btn-tap" class="tap-button" disabled/);
  assert.match(html, /id="btn-tap"[\s\S]*?点按电源键/);
  assert.match(html, /id="btn-tap"[\s\S]*?不会切换开关机状态/);
  assert.match(html, /id="control-empty"[^>]*hidden/);
  assert.match(html, /id="btn-go-connect"[^>]*data-goto-tab="connection"/);
  assert.match(html, /id="btn-go-calibrate"[^>]*data-goto-tab="calibration"/);
  assert.match(html, /id="calibration-badge"/);
  assert.match(html, /id="live-summary"/);
  assert.match(html, /id="calibration-test-card"/);
  assert.match(html, /id="btn-test-tap"[^>]*disabled/);
  assert.match(html, /id="btn-goto-control"[^>]*data-goto-tab="control"/);
  const sliders = [
    ['slider-rest', '0', '180', '0.5', '静止角度滑块'],
    ['slider-press', '0', '180', '0.5', '按压角度滑块'],
    ['slider-tap', '50', '2000', '1', '点按保持时间滑块'],
    ['slider-long', '4000', '10000', '1', '长按保持时间滑块'],
  ];
  for (const [id, min, max, step, label] of sliders) {
    const tag = html.match(new RegExp(`<input[^>]*id="${id}"[^>]*>`));
    assert.ok(tag, `缺少滑块 ${id}`);
    assert.match(tag[0], /type="range"/);
    assert.match(tag[0], new RegExp(`min="${min}"`));
    assert.match(tag[0], new RegExp(`max="${max}"`));
    assert.match(tag[0], new RegExp(`step="${step}"`));
    assert.match(tag[0], new RegExp(`aria-label="${label}"`));
  }
  for (const id of ['cfg-rest', 'cfg-press', 'cfg-tap', 'cfg-long']) {
    assert.match(html, new RegExp(`<label for="${id}"`), `缺少 ${id} 的可访问 label`);
  }
  for (const id of ['btn-rest-dec', 'btn-rest-inc', 'btn-press-dec', 'btn-press-inc', 'btn-tap-dec', 'btn-tap-inc', 'btn-long-dec', 'btn-long-inc']) {
    assert.match(html, new RegExp(`id="${id}"[^>]*aria-label="[^"]+"`), `缺少 ${id} 的 aria-label`);
  }
  assert.match(html, /id="travel-diff"/);
  assert.match(html, /id="btn-save-config" class="btn btn-primary btn-block btn-large" disabled/);
  assert.match(html, /id="btn-goto-control"/);

  const css = await read('styles.css');
  assert.match(css, /@media \(prefers-color-scheme: dark\)/);
  assert.match(css, /-apple-system/);
  assert.match(css, /"SF Pro Text"/);
  assert.match(css, /"PingFang SC"/);
  assert.match(css, /--bg:\s*#f2f2f7/i);
  assert.match(css, /--card:\s*#ffffff/i);
  assert.match(css, /--blue:\s*#007aff/i);
  assert.match(css, /--green:\s*#34c759/i);
  assert.match(css, /--orange:\s*#ff9500/i);
  assert.match(css, /--red:\s*#ff3b30/i);
  assert.match(css, /--bg:\s*#000000/i);
  assert.match(css, /--card:\s*#1c1c1e/i);
  assert.match(css, /--blue:\s*#0a84ff/i);
  assert.match(css, /\.tabbar\s*\{[\s\S]*?position:\s*fixed/);
  assert.match(css, /\.tabbar\s*\{[\s\S]*?backdrop-filter:\s*saturate\(180%\) blur\(24px\)/);
  assert.match(css, /\.tabbar\s*\{[\s\S]*?env\(safe-area-inset-bottom/);
  assert.match(css, /\.tab-btn\s*\{[\s\S]*?min-height:\s*56px/);
  assert.match(css, /\.btn\s*\{[\s\S]*?min-height:\s*44px/);
  assert.match(css, /\.stepper\s*\{[\s\S]*?width:\s*44px;[\s\S]*?height:\s*44px/);
  assert.match(css, /\.tap-button\s*\{[\s\S]*?min-height:\s*142px/);
  assert.match(css, /:focus-visible/);
  assert.match(css, /prefers-reduced-motion/);

  const app = await read('app.js');
  assert.match(app, /var TAB_NAMES = \['control', 'calibration', 'connection'\]/);
  assert.match(app, /function applyTabUi/);
  assert.match(app, /function switchTab/);
  assert.match(app, /S\.activeTab = S\.settings \? 'control' : 'connection'/);
  assert.match(app, /state\.calibrated === false \? 'calibration' : 'control'/);
  assert.match(app, /function controlEmptyState/);
  assert.match(app, /function testHintText/);
  assert.match(app, /function updateTravelDiff/);
  assert.match(app, /function updateLiveSummary/);
  assert.match(app, /function handleSliderInput/);
  assert.match(app, /function handleStepperClick/);
  assert.match(app, /btnTestTap\.addEventListener\('click', handleTapClick\)/);
  assert.match(app, /el\.btnTestTap\.disabled = !tapOk/);
  assert.match(app, /data-goto-tab/);
  assert.match(app, /event\.key === 'ArrowRight'/);
  assert.match(app, /event\.key === 'Home'/);
  assert.match(app, /event\.key === 'End'/);
  assert.match(app, /metaSlider|slider\.addEventListener\('input'/);
  assert.match(app, /btnTestTap: \$|btnTestTap/);
  assert.equal(/innerHTML/.test(app), false);
  const shots = await read('tests/screenshots.mjs');
  assert.match(shots, /setColorScheme\('dark'\)/);
  assert.match(shots, /light-connection\.png/);
  assert.match(shots, /dark-connection\.png/);
  assert.match(shots, /light-calibration-uncalibrated\.png/);
  assert.match(shots, /dark-calibration-uncalibrated\.png/);
  assert.match(shots, /light-control-ready\.png/);
  assert.match(shots, /dark-control-ready\.png/);
});

test('app.js has no alert/confirm/prompt, no innerHTML sinks, and keeps safety-critical settings', async () => {
  const app = await read('app.js');
  assert.equal(/\bwindow\.alert\s*\(/.test(app), false);
  assert.equal(/\bwindow\.confirm\s*\(/.test(app), false);
  assert.equal(/\bwindow\.prompt\s*\(/.test(app), false);
  assert.equal(/(?<![A-Za-z0-9_$])alert\s*\(/.test(app), false, '不使用 alert()');
  assert.equal(/(?<![A-Za-z0-9_$])confirm\s*\(/.test(app), false, '不使用 confirm()');
  assert.equal(/\.innerHTML\b/.test(app), false, '不使用 innerHTML 渲染动态数据');
  assert.equal(/insertAdjacentHTML|document\.write\s*\(/.test(app), false);
  assert.match(app, /window\.crypto\.randomUUID\(\)/);
  assert.match(app, /reconnectPeriod: 0/);
  assert.match(app, /resubscribe: false/);
  assert.match(app, /queueQoSZero: false/);
  assert.match(app, /rejectUnauthorized: true/);
  assert.match(app, /protocolVersion: 4/);
  assert.match(app, /clean: true/);
  assert.match(app, /qos: 1, retain: false/);
  assert.match(app, /client\.subscribe\(wanted, \{ qos: 1 \}/);
  assert.match(app, /client\.end\(true\)/);
  assert.match(app, /结果未知，请先检查电脑/);
  assert.match(app, /function enterUnresolved/);
  assert.match(app, /function acknowledgeUnresolved/);
  assert.match(app, /function newOperationId/);
  assert.match(app, /function handleConfirmUnresolvedClick/);
  // Web calibration: editing is no longer gated on calibrated/ready, while
  // actions still require ready + calibrated.
  assert.match(app, /function saveButtonLabel/);
  assert.match(app, /保存并完成初始校准/);
  assert.match(app, /function includeLongHoldNow/);
  assert.match(app, /Core\.includeLongHoldInPayload\(S\.deviceState, S\.config\)/);
  assert.match(app, /el\.calibrationGuide\.hidden = !uncalibrated/);
  assert.match(app, /function canEditNow\(\) \{[\s\S]*?S\.deviceState\.online === true/);
  assert.match(app, /function deviceActionable\(\) \{[\s\S]*?S\.deviceState\.ready === true && S\.deviceState\.calibrated === true/);
  assert.match(app, /设备尚未校准，动作按钮已禁用/);
  assert.match(app, /点击“保存并完成初始校准”才会发送/);
  assert.match(app, /首次保存只发送 rest_deg、press_deg、tap_hold_ms（不带 long_hold_ms）/);
  assert.equal(/if \(!S\.deviceState\.calibrated\) return '设备尚未校准，已禁用参数修改/.test(app), false);
  assert.equal(/if \(!S\.deviceState\.ready\) return '设备尚未就绪，已禁用参数修改/.test(app), false);
  // No automatic resend: the only publish call takes a freshly built payload.
  assert.equal((app.match(/\.client\.publish\(/g) || []).length, 1, '只有一个发布调用点');
});

test('core.js fixes the protocol constants and keeps the safety validation rules', async () => {
  const core = await read('core.js');
  assert.match(core, /var COMMAND_TTL_SECONDS = 30;/);
  assert.match(core, /minAngleSeparation: 1\.0/);
  assert.match(core, /step: 0\.5/);
  assert.match(core, /tapHoldMs: Object\.freeze\(\{ min: 50, max: 2000 \}\)/);
  assert.match(core, /longHoldMs: Object\.freeze\(\{ min: 4000, max: 10000 \}\)/);
  assert.match(core, /TOPIC_ROOT = 'rpb\/v1'/);
  assert.match(core, /publishMs: 8000/);
  assert.match(core, /acceptMs: 10000/);
  assert.match(core, /resultMs: 20000/);
  assert.match(core, /function includeLongHoldInPayload\(state, config\)/);
  assert.match(core, /state\.calibrated === true/);
  assert.match(core, /includeLongHoldInPayload: includeLongHoldInPayload/);
  const executable = core.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.equal(/localStorage|sessionStorage|document\.|window\./.test(executable), false, 'core.js 应保持与 DOM/存储无关');
});

test('vendored MQTT.js is pinned, complete and accompanied by its MIT license', async () => {
  const buffer = await fs.readFile(path.join(ROOT, 'vendor', 'mqtt.min.js'));
  assert.equal(buffer.length, 348086);
  assert.equal(createHash('sha256').update(buffer).digest('hex'), MQTT_SHA256);
  const text = buffer.toString('utf8');
  assert.match(text, /var mqtt=\(\(\)=>\{/);
  const license = await read('vendor/mqtt.LICENSE.md');
  assert.match(license, /The MIT License \(MIT\)/);
  assert.match(license, /MQTT\.js contributors/);
  const vendorReadme = await read('vendor/README.md');
  assert.match(vendorReadme, /5\.18\.1/);
  assert.match(vendorReadme, new RegExp(MQTT_SHA256));
});

test('README and .gitignore document deployment, broker ACL and temp artifacts', async () => {
  const readme = await read('README.md');
  assert.match(readme, /HTTPS 静态托管/);
  assert.match(readme, /WSS/);
  assert.match(readme, /ACL/);
  assert.match(readme, /加密|TLS/);
  assert.match(readme, /tests\/\.tmp/);
  assert.match(readme, /三标签|底部标签/);
  assert.match(readme, /浅色/);
  assert.match(readme, /深色/);
  assert.match(readme, /screenshots\.mjs/);
  assert.match(readme, /23 个步骤/);
  assert.match(readme, /39 通过/);
  const gitignore = await read('.gitignore');
  assert.match(gitignore, /tests\/\.tmp\//);
  assert.match(gitignore, /tests\/artifacts\//);
});

test('test scripts are dependency-free and no temporary artifacts are committed', async () => {
  const pkg = path.join(ROOT, 'package.json');
  assert.equal(await fs.access(pkg).then(() => true, () => false), false, '静态页面不需要 package.json/构建');
  const e2e = await read('tests/e2e.mjs');
  assert.match(e2e, /from '\.\/mini-broker\.mjs'/);
  const demo = await read('tests/demo.mjs');
  assert.match(demo, /crypto\.randomBytes/);
  assert.equal(/const password = '[^']+'/.test(demo), false, '演示密码应在运行时随机生成');
  const tmpItems = await fs.readdir(path.join(ROOT, 'tests', '.tmp')).catch(() => []);
  assert.deepEqual(tmpItems, [], '测试临时目录 tests/.tmp 应在交付前清空/删除');
});
