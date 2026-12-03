// v596 验证：历史销售覆盖口径下，击穿顺延(v595)不得生效，天津必须随 d×D 变小。
// 修复前(bug)：hist 口径六仓 [惠州392, 天津17516, 武汉849, 成都1259, 常州1450, 嘉兴2331] —— 唯独天津仍是未来DP
// 修复后(exp)：hist 口径天津 reqCover≈d×7≈11921、rop 显著小于 17516、piercedShift=false、窗口回到今天起
//              future 口径天津仍 rop=17516 / reqCover=11240 / piercedShift=true（v595 不回退）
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
    const read = function (basis) {
      st.basis = basis;
      return st.data.whs.map(function (w) {
        const r = samsRopAt(w, st.coverW || 1, st);
        return {
          name: w.name.replace('山姆-', '').replace('FDC', ''),
          basis: r.reqBasis, d: Math.round(r.d), reqCover: Math.round(r.reqCover), rop: Math.round(r.rop),
          shift: !!r.piercedShift, win: r.fut && r.fut.ok ? r.fut.startStr + '~' + r.fut.endStr : ''
        };
      });
    };
    const hist = read('hist');
    const future = read('plan');
    return { bv: (typeof BUILD_VERSION !== 'undefined') ? BUILD_VERSION : null, hist, future };
  });

  console.log('BUILD_VERSION =', snap.bv);
  console.log('--- 历史销售覆盖（hist）---'); console.table(snap.hist);
  console.log('--- 未来计划（plan）---'); console.table(snap.future);
  console.log('运行时错误 =', errs.length, errs.slice(0, 3));

  const htj = snap.hist.find(r => r.name === '天津');
  const ftj = snap.future.find(r => r.name === '天津');
  const ok = snap.bv === 596
    && htj.basis === 'hist' && !htj.shift && htj.reqCover < 7000 && htj.rop < 10000 && htj.win === '12/3~12/9'
    && ftj.basis === 'future' && ftj.shift && ftj.reqCover === 11240 && ftj.rop === 17516 && ftj.win === '12/7~12/13'
    && snap.hist.every(r => r.basis === 'hist' && !r.shift)
    && errs.length === 0;
  console.log(ok ? '\n✅ PASS: hist 口径天津随 d×D 变小，future 口径 v595 顺延保持' : '\n❌ FAIL');
  await browser.close();
  server.close();
  process.exit(ok ? 0 : 1);
})().catch(e => { console.error(e); process.exit(1); });
