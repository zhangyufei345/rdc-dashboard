// v594 验证：山姆周度需求按自然周(mweeks/planM)算，跨月周不再拆成单日段。
// 修复前：惠州预警线 0 / 需求覆盖 0（11/30 单日 10291 当日均，本周实绩把未来 7 天扣穿）。
// 修复后：11/30~12/6 自然周 DP=15084÷7=2155/天，未来 7 天需求足以覆盖本周实绩 7134 → 预警线 >0。
const { chromium } = require('playwright-core');
const http = require('http');
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const PORT = 8936;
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
  await page.waitForFunction(() => document.body.innerText.indexOf('本周已发生') >= 0, null, { timeout: 60000 }).catch(() => {});
  await page.waitForTimeout(1500);

  // 直接调用 samsRopAt 拿六仓逐项指标，避免 DOM 文本对拍歧义
  const snap = await page.evaluate(() => {
    const st = window._samsState;
    const out = [];
    st.data.whs.forEach(function (w) {
      try {
        const r = samsRopAt(w, st.coverW || 1, st);
        out.push({
          name: w.name.replace('山姆-', '').replace('FDC', ''),
          rop: Math.round(r.rop),
          reqCover: Math.round(r.reqCover),
          ssFinal: Math.round(r.ssFinal),
          weekActual: Math.round(r.weekActual),
          weekDp: r.weekDp == null ? null : Math.round(r.weekDp),
          ded: Math.round(r.ded),
          cars: r.nCar
        });
      } catch (e) { out.push({ name: w.name, error: String(e.message) }); }
    });
    return {
      bv: (typeof BUILD_VERSION !== 'undefined') ? BUILD_VERSION : null,
      weeks: (st.data.mweeks || []).slice(-4).map(function (m) { return { short: m.short, days: m.days, ok: m.ok, running: m.running }; }),
      rows: out,
      occ: [...document.body.innerText.matchAll(/本周已发生\s*([\d,]+)/g)].map(m => Number(m[1].replace(/,/g, ''))),
      badOld: /49,938|64,554|18,270/.test(document.body.innerText)
    };
  });

  console.log('BUILD_VERSION =', snap.bv);
  console.log('末尾自然周 =', JSON.stringify(snap.weeks));
  console.table(snap.rows);
  console.log('页面本周已发生 =', snap.occ, '| 旧外推值仍在?', snap.badOld);
  console.log('运行时错误 =', errs.length, errs.slice(0, 3));

  const hz = snap.rows.find(r => r.name.indexOf('惠州') >= 0);
  const wh = snap.rows.find(r => r.name.indexOf('武汉') >= 0);
  const ok = snap.bv === 594
    && hz && hz.rop > 0 && hz.reqCover > 0
    && wh && wh.rop > 0
    && !snap.badOld
    && snap.rows.every(r => !r.error)
    && errs.length === 0;
  console.log(ok ? '\n✅ PASS: 自然周口径生效，惠州/武汉预警线不再为 0' : '\n❌ FAIL');
  await browser.close();
  server.close();
  process.exit(ok ? 0 : 1);
})().catch(e => { console.error(e); process.exit(1); });
