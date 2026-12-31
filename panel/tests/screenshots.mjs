/*
 * Visual check helper: captures 390x844 screenshots in light and dark mode for
 * the three main states (connection, uncalibrated calibration, ready control).
 *
 *   node tests/screenshots.mjs              # screenshots -> tests/.tmp/screenshots, removed afterwards
 *   node tests/screenshots.mjs --keep       # keep screenshots for manual review
 *
 * Uses only the local test broker / static server / headless Chrome harness;
 * it never touches the long-running 4173 server or any real broker.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { startStaticServer } from './serve.mjs';
import { MiniBroker } from './mini-broker.mjs';
import { launchBrowser, sleep, TMP_ROOT } from './browser.mjs';

const KEEP = process.argv.includes('--keep') || process.argv.includes('--keep-artifacts');
const OUT = path.join(TMP_ROOT, 'screenshots');

async function main() {
  const username = 'operator-shot';
  const password = 'Shot-' + randomBytes(10).toString('base64url');
  const deviceId = 'desk-power-01';
  const prefix = `rpb/v1/${deviceId}`;
  const broker = new MiniBroker({ username, password });
  await broker.listen(0);
  const uncalibratedState = {
    v: 1, online: true, ready: false, calibrated: false, force_off_enabled: false, fw: 'shot-fw-1.0',
  };
  const initialConfig = { v: 1, rev: 0, rest_deg: 90, press_deg: 110, tap_hold_ms: 250 };
  broker.setRetained(`${prefix}/state`, uncalibratedState);
  broker.setRetained(`${prefix}/config`, initialConfig);
  const server = await startStaticServer({ port: 0 });
  const browser = await launchBrowser({ width: 390, height: 844 });
  const page = browser.page;
  const checks = [];
  await fs.mkdir(OUT, { recursive: true });

  async function shot(name, options = {}) {
    await page.evaluate('window.scrollTo(0, 0)');
    await sleep(80);
    await page.screenshot(path.join(OUT, name), options);
  }

  async function verifyLayout(label) {
    const info = await page.layoutInfo();
    assert.ok(info.scrollWidth <= info.innerWidth + 1, `${label}: 页面不应横向溢出 (${info.scrollWidth} > ${info.innerWidth})`);
    assert.equal(info.tabs.length, 3, `${label}: 应有 3 个标签`);
    for (const tab of info.tabs) {
      assert.ok(tab.height >= 44, `${label}: 标签 ${tab.id} 高度应 ≥ 44px，实际 ${tab.height}`);
    }
    assert.ok(info.nav.top < info.innerHeight && info.nav.bottom <= info.innerHeight + 1, `${label}: 底部导航应固定在视口底部`);
    assert.equal(info.visiblePanel, `panel-${info.tabs.find((tab) => tab.selected === 'true').id.replace('tab-', '')}`, `${label}: 可见面板应与选中标签一致`);
    if (label.startsWith('dark')) {
      assert.equal(info.bodyBg, 'rgb(0, 0, 0)', `${label}: 深色模式页面背景应为 #000`);
    } else {
      assert.equal(info.bodyBg, 'rgb(242, 242, 247)', `${label}: 浅色模式页面背景应为 #F2F2F7`);
    }
    checks.push({ label, ...info });
    return info;
  }

  try {
    await page.init({ testTimeouts: { publishMs: 1500, acceptMs: 1500, resultMs: 2500, connectMs: 5000, subscribeMs: 5000 } });
    await page.goto(server.url);
    await page.setColorScheme('light');

    // 1) Connection page, no saved settings (light + dark).
    let snap = await page.waitForSnapshot((s) => s.ready === true);
    assert.equal(snap.activeTab, 'connection', '无保存设置时应进入连接页');
    await verifyLayout('light-connection');
    await shot('light-connection.png');
    await shot('light-connection-full.png', { fullPage: true });
    await page.setColorScheme('dark');
    await verifyLayout('dark-connection');
    await shot('dark-connection.png');
    await page.setColorScheme('light');

    // 2) Connect to the uncalibrated device.  First successful connection must
    // auto-route to the calibration tab.
    await page.setValue('#broker-url', broker.url);
    await page.setValue('#username', username);
    await page.setValue('#password', password);
    await page.setValue('#device-id', deviceId);
    await page.click('#btn-connect');
    snap = await page.waitForSnapshot(
      (s) => s.connection === 'connected' && s.subscribed && s.deviceState && s.config && s.activeTab === 'calibration',
      { label: '未校准设备首次连接后自动进入校准页', timeout: 8000 }
    );
    assert.equal(snap.ui.calibrationGuideVisible, true);
    assert.equal(snap.ui.saveButtonLabel, '保存并完成初始校准');
    assert.equal(snap.ui.calibrationBadge, '初始校准');
    assert.equal(snap.flags.canTap, false);
    await page.waitForSnapshot((s) => s.ui.stepRest === 'active');
    await verifyLayout('light-calibration-uncalibrated');
    await shot('light-calibration-uncalibrated.png');
    await shot('light-calibration-uncalibrated-full.png', { fullPage: true });
    await page.setColorScheme('dark');
    await verifyLayout('dark-calibration-uncalibrated');
    await shot('dark-calibration-uncalibrated.png');
    await page.setColorScheme('light');

    // 3) Simulate firmware completing initial calibration, then show the
    // ready control page.
    const calibratedConfig = { v: 1, rev: 1, rest_deg: 90, press_deg: 110, tap_hold_ms: 250 };
    broker.publish(`${prefix}/config`, calibratedConfig, { retain: true });
    broker.publish(`${prefix}/state`, {
      v: 1, online: true, ready: true, calibrated: true, force_off_enabled: false, fw: 'shot-fw-1.0',
    }, { retain: true });
    snap = await page.waitForSnapshot(
      (s) => s.deviceState && s.deviceState.calibrated === true && s.deviceState.ready === true && s.config && s.config.rev === 1,
      { label: '设备进入已校准/就绪状态' }
    );
    await page.click('#tab-control');
    await page.waitForSnapshot((s) => s.activeTab === 'control');
    await page.waitForSnapshot((s) => s.flags.canTap === true && s.ui.controlEmptyTitle === null, { label: '控制页就绪' });
    await verifyLayout('light-control-ready');
    await shot('light-control-ready.png');
    await shot('light-control-ready-full.png', { fullPage: true });
    await page.setColorScheme('dark');
    await verifyLayout('dark-control-ready');
    await shot('dark-control-ready.png');
    await page.setColorScheme('light');

    // 4) A couple of compact sanity checks for UI structure and dark tokens.
    const tabInfo = await page.evaluate(`(() => ({
      roles: Array.from(document.querySelectorAll('[role="tab"]')).map((tab) => tab.getAttribute('role')),
      controls: Array.from(document.querySelectorAll('[role="tab"]')).map((tab) => tab.getAttribute('aria-controls')),
      panels: Array.from(document.querySelectorAll('[role="tabpanel"]')).map((panel) => panel.id),
      sliders: ['slider-rest','slider-press','slider-tap'].map((id) => { const el = document.getElementById(id); return { id, type: el.type, min: el.min, max: el.max, step: el.step }; }),
    }))()`);
    assert.deepEqual(tabInfo.roles, ['tab', 'tab', 'tab']);
    assert.deepEqual(tabInfo.controls, ['panel-control', 'panel-calibration', 'panel-connection']);
    assert.deepEqual(tabInfo.panels, ['panel-control', 'panel-calibration', 'panel-connection']);
    assert.deepEqual(tabInfo.sliders, [
      { id: 'slider-rest', type: 'range', min: '0', max: '180', step: '0.5' },
      { id: 'slider-press', type: 'range', min: '0', max: '180', step: '0.5' },
      { id: 'slider-tap', type: 'range', min: '50', max: '2000', step: '1' },
    ]);
    const controlHeights = await page.evaluate(`(() => ['btn-tap','tab-control','tab-calibration','tab-connection'].map((id) => ({ id, height: Math.round(document.getElementById(id).getBoundingClientRect().height) })))()`);
    for (const target of controlHeights) {
      assert.ok(target.height >= 44, `${target.id} 触摸目标应 ≥ 44px，实际 ${target.height}`);
    }
    await page.click('#tab-calibration');
    await page.waitForSnapshot((s) => s.activeTab === 'calibration');
    const calibrationHeights = await page.evaluate(`(() => ['btn-save-config','btn-test-tap','btn-rest-dec','btn-rest-inc','btn-tap-dec','btn-tap-inc','cfg-rest','cfg-tap','slider-rest','slider-tap'].map((id) => ({ id, height: Math.round(document.getElementById(id).getBoundingClientRect().height) })))()`);
    for (const target of calibrationHeights) {
      assert.ok(target.height >= 44, `${target.id} 触摸目标应 ≥ 44px，实际 ${target.height}`);
    }

    console.log('截图完成（390×844 CSS px，2x DPR）：');
    for (const item of checks) {
      console.log(`  ${item.label}: active=${item.visiblePanel} scrollWidth=${item.scrollWidth}/${item.innerWidth} navTop=${Math.round(item.nav.top)} tabs=${item.tabs.map((t) => t.id.replace('tab-', '') + ':' + Math.round(t.height)).join(',')} scheme=${item.colorScheme}`);
    }
    console.log(`输出目录：${OUT}`);
    console.log('视觉/布局检查通过；已生成浅色与深色的连接页、未校准校准页、就绪控制页截图。');
  } finally {
    try { await browser.close(); } catch (error) { console.error('关闭浏览器失败：' + error.message); }
    try { await broker.close(); } catch (error) { /* ignore */ }
    try { await server.close(); } catch (error) { /* ignore */ }
    if (!KEEP) {
      await fs.rm(TMP_ROOT, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }).catch(() => {});
    }
  }
}

main().catch((error) => {
  console.error(error && error.stack ? error.stack : String(error));
  process.exit(1);
});
