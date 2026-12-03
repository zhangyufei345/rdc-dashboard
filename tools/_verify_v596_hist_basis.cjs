// v597 综合验证（原 v596 脚本升级）：B 方案双口径 + 补填订单 + 击穿顺延解绑
//   v596 旧断言：hist 天津 reqCover<7000 / rop<10000 / !shift（已作废——B 方案已修重复扣减）
//   v597 期望：
//     ① hist 六仓 reqCover == d×D（不再扣本周已发生），天津 reqCover≈11921、rop≈d×D+ss（SS 不二次缩小）
//     ② 击穿顺延与 reqBasis 解绑：hist 天津 piercedShift=true、窗口 12/7~12/13，但需求仍是历史 d×D（不偷用 DP）
//     ③ future 天津保持 v595/v597：reqCover=11240 / rop=17516 / shift=true / 窗口 12/7~12/13
//     ④ 天津填 5000 当天订单：hist 从 d×D 扣→≈6921；future 从下周 DP 扣→≈6240；两口径 ded 均=5000
const { chromium } = require('playwright-core');
const http = require('http');
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const PORT = 8943;
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.css': 'text/css' };
const server = http.createServer((q, s) => {
  let p = decodeURIComponent(q.url.split('?')[0]);
  if (p === '/') p = '/index.html';
  const fp = path.join(ROOT, p);
  if (!fs.existsSync(fp)) { s.writeHead(404); s.end('nf'); return; }
  s.writeHead(200, { 'Content-Type': MIME[path.extname(fp)] || 'application/octet-stream' });
  fs.createReadStream(fp).pipe(s);
});

(async () => {
  await new Promise(r => server.listen(PORT, r));
  const exe = 'C:/Users/zhangyufei1/AppData/Local/ms-playwright/chromium-1234/chrome-win64/chrome.exe';
  const browser = await chromium.launch({ headless: true, executablePath: fs.existsSync(exe) ? exe : undefined, args: ['--no-sandbox'] });
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const errs = [];
  page.on('pageerror', e => errs.push(String(e.message)));
  await page.goto(`http://127.0.0.1:${PORT}/rdc-dashboard.html`, { waitUntil: 'domcontentloaded', timeout: 120000 });
  await page.fill('#login-user', 'admin').catch(() => {});
  await page.fill('#login-pass', 'admin123').catch(() => {});
  await page.click('#login-page button').catch(() => {});
  await page.waitForFunction(() => typeof dataStore !== 'undefined' && dataStore && dataStore.loaded === true, null, { timeout: 180000 });
  await page.evaluate(() => { if (typeof navigateTo === 'function') navigateTo('sams-fc'); });
  await page.waitForFunction(() => !!(window._samsState && window._samsState.data && window._samsState.data.whs && window._samsState.data.whs.length), null, { timeout: 120000 });
  await page.waitForTimeout(1200);

  const snap = await page.evaluate(() => {
    const st = window._samsState;
    const read = function (basis, tjDayOrder) {
      st.basis = basis;
      st.dayOrder = {};
      if (tjDayOrder > 0) {
        st.data.whs.forEach(function (w) {
          if (w.name.replace('山姆-', '').replace('FDC', '') === '天津') {
            st.dayOrder[samsWhShort(w.name)] = tjDayOrder;
          }
        });
      }
      return st.data.whs.map(function (w) {
        const r = samsRopAt(w, st.coverW || 1, st);
        return {
          name: w.name.replace('山姆-', '').replace('FDC', ''),
          basis: r.reqBasis, d: r.d, D: r.D, histDemand: Math.round(r.d * r.D),
          reqCover: Math.round(r.reqCover), rop: Math.round(r.rop), ded: Math.round(r.ded),
          shift: !!r.piercedShift,
          win: r.fut && r.fut.ok ? r.fut.startStr + '~' + r.fut.endStr : ''
        };
      });
    };
    return {
      bv: (typeof BUILD_VERSION !== 'undefined') ? BUILD_VERSION : null,
      hist: read('hist', 0),
      future: read('plan', 0),
      hist5k: read('hist', 5000),
      future5k: read('plan', 5000)
    };
  });

  console.log('BUILD_VERSION =', snap.bv);
  console.log('--- 历史销售覆盖（hist，不填单）---'); console.table(snap.hist);
  console.log('--- 未来计划（plan，不填单）---'); console.table(snap.future);
  console.log('--- 天津填 5000 箱 ---');
  [['hist', snap.hist5k.find(r => r.name === '天津')], ['plan', snap.future5k.find(r => r.name === '天津')]]
    .forEach(function (pair) { console.log(pair[0], JSON.stringify(pair[1])); });
  // 全页签回归：逐个 navigateTo，捕获任何同步渲染异常
  const tabs = await page.evaluate(() => Array.from(document.querySelectorAll('.menu-item[data-page]'))
    .map(function (el) { return el.getAttribute('data-page'); }));
  console.log('页签回归（' + tabs.length + ' 个）...');
  for (const t of tabs) {
    const before = errs.length;
    await page.evaluate(function (pg) { if (typeof navigateTo === 'function') navigateTo(pg); }, t);
    await page.waitForTimeout(120);
    if (errs.length > before) console.log('  ❌ ' + t + ': ' + errs.slice(before).join(' | '));
  }
  console.log('页签回归后运行时错误 =', errs.length);

  const htj = snap.hist.find(r => r.name === '天津');
  const ftj = snap.future.find(r => r.name === '天津');
  const h5 = snap.hist5k.find(r => r.name === '天津');
  const f5 = snap.future5k.find(r => r.name === '天津');
  const near = (a, b, tol) => Math.abs(a - b) <= (tol == null ? 2 : tol);
  const ok = snap.bv >= 597
    && snap.hist.every(r => r.basis === 'hist' && near(r.reqCover, r.histDemand))
    && htj.shift && htj.win === '12/7~12/13' && htj.reqCover > 11000
    && ftj.basis === 'future' && ftj.shift && ftj.reqCover === 11240 && ftj.rop === 17516 && ftj.win === '12/7~12/13'
    && h5.ded === 5000 && near(h5.reqCover, htj.histDemand - 5000)
    && f5.ded === 5000 && near(f5.reqCover, 11240 - 5000)
    && errs.length === 0;
  console.log(ok
    ? '\n✅ PASS: B 方案生效——hist 不重复扣本周已发生、击穿顺延解绑、两口径补填订单均从新窗口需求扣减'
    : '\n❌ FAIL');
  await browser.close();
  server.close();
  process.exit(ok ? 0 : 1);
})().catch(e => { console.error(e); process.exit(1); });
