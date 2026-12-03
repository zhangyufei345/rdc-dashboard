// v595 验证：本周需求击穿 → 覆盖窗口顺延下周一。
// 基线(v594)：天津 rop=3024 / reqCover=1940 / ded=6712 / 未来 12/3~12/9
// 期望(v595)：天津窗口跳到 12/7~12/13，reqCover≈11240，ded=0，piercedShift=true，rop 显著提高
// 未击穿仓（惠州/武汉/成都/常州/嘉兴）rop、reqCover 必须与 v594 基线逐位一致
const { chromium } = require('playwright-core');
const http = require('http');
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const PORT = 8939;
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.css': 'text/css' };
const server = http.createServer((q, s) => {
  let p = decodeURIComponent(q.url.split('?')[0]);
  if (p === '/') p = '/index.html';
  const fp = path.join(ROOT, p);
  if (!fs.existsSync(fp)) { s.writeHead(404); s.end('nf'); return; }
  s.writeHead(200, { 'Content-Type': MIME[path.extname(fp)] || 'application/octet-stream' });
  fs.createReadStream(fp).pipe(s);
});

// v594 基线（本轮真机实测）
const BASE = {
  '惠州': { rop: 8316, reqCover: 4926 },
  '天津': { rop: 3024, reqCover: 1940 },
  '武汉': { rop: 2991, reqCover: 1762 },
  '成都': { rop: 3880, reqCover: 2256 },
  '常州': { rop: 5245, reqCover: 3235 },
  '嘉兴': { rop: 16014, reqCover: 9531 }
};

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

  const snap = await page.evaluate(() => {
    const st = window._samsState;
    const rows = st.data.whs.map(function (w) {
      const r = samsRopAt(w, st.coverW || 1, st);
      return {
        name: w.name.replace('山姆-', '').replace('FDC', ''),
        rop: Math.round(r.rop), reqCover: Math.round(r.reqCover), ded: Math.round(r.ded),
        piercedShift: !!r.piercedShift,
        window: r.fut && r.fut.ok ? (r.fut.startStr + '~' + r.fut.endStr) : '',
        weekActual: Math.round(r.weekActual), weekDp: r.weekDp == null ? null : Math.round(r.weekDp)
      };
    });
    return {
      bv: (typeof BUILD_VERSION !== 'undefined') ? BUILD_VERSION : null,
      rows,
      cardHasShift: document.body.innerText.indexOf('本周击穿·窗口顺延下周一') >= 0,
      windowInCard: document.body.innerText.indexOf('12/7~12/13') >= 0
    };
  });

  console.log('BUILD_VERSION =', snap.bv);
  console.table(snap.rows);
  console.log('卡片含顺延说明?', snap.cardHasShift, '| 卡片含 12/7~12/13?', snap.windowInCard);
  console.log('运行时错误 =', errs.length, errs.slice(0, 3));

  const tj = snap.rows.find(r => r.name === '天津');
  const unchanged = snap.rows.filter(r => r.name !== '天津').every(r => {
    const b = BASE[r.name];
    return b && Math.abs(r.rop - b.rop) <= 1 && Math.abs(r.reqCover - b.reqCover) <= 1 && !r.piercedShift;
  });
  const ok = snap.bv === 595
    && tj && tj.piercedShift && tj.ded === 0
    && tj.window === '12/7~12/13'
    && tj.reqCover > 10000 && tj.rop > 3024
    && unchanged
    && snap.cardHasShift && snap.windowInCard
    && errs.length === 0;
  console.log(ok ? '\n✅ PASS: 天津窗口顺延下周一且预警线提高，其余未击穿仓逐位不变' : '\n❌ FAIL: unchanged=' + unchanged);
  await browser.close();
  server.close();
  process.exit(ok ? 0 : 1);
})().catch(e => { console.error(e); process.exit(1); });
