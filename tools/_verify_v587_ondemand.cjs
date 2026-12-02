// v587 验证：IDB 缓存路径首屏选 11 月，「对满足率影响」列按需补月后立即显示数值（不再等后台10秒）
const { chromium } = require('playwright-core');
const http = require('http');
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const PORT = 8915;
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.css': 'text/css' };
const server = http.createServer((req, res) => {
  let p = decodeURIComponent(req.url.split('?')[0]); if (p === '/') p = '/index.html';
  const fp = path.join(ROOT, p);
  if (!fs.existsSync(fp)) { res.writeHead(404); res.end('nf'); return; }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(fp)] || 'application/octet-stream' });
  fs.createReadStream(fp).pipe(res);
});
(async () => {
  await new Promise(r => server.listen(PORT, r));
  const exe = 'C:/Users/zhangyufei1/AppData/Local/ms-playwright/chromium-1234/chrome-win64/chrome.exe';
  const browser = await chromium.launch({ headless: true, executablePath: fs.existsSync(exe) ? exe : undefined, args: ['--no-sandbox'] });
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const errs = [];
  page.on('pageerror', e => errs.push(String(e.message)));
  const url = `http://127.0.0.1:${PORT}/rdc-dashboard.html`;
  const login = async () => {
    await page.fill('#login-user', 'admin').catch(() => {});
    await page.fill('#login-pass', 'admin123').catch(() => {});
    await page.click('#login-page button').catch(() => {});
    await page.waitForFunction(() => typeof dataStore !== 'undefined' && dataStore && dataStore.loaded === true, { timeout: 180000 });
  };
  // 首载建立缓存
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 120000 });
  await login();
  await page.waitForTimeout(6000);
  const bv = await page.evaluate(() => (typeof BUILD_VERSION !== 'undefined' ? BUILD_VERSION : null));
  console.log('BUILD_VERSION:', bv);

  // reload 走缓存路径
  await page.reload({ waitUntil: 'domcontentloaded' });
  await login();
  await page.evaluate(() => { if (typeof navigateTo === 'function') navigateTo('adjust-track'); });
  await page.waitForTimeout(1200);
  // 立刻选 11 月（此时缓存路径下 11 月订单可能还没回填）
  const t0 = Date.now();
  await page.evaluate(() => { window._adjState.month = '2026-11'; if (typeof renderAdjustTrack === 'function') renderAdjustTrack(); });
  await page.waitForTimeout(300);
  const read = () => page.evaluate(() => {
    const t = [...document.querySelectorAll('table')].find(x => /扣减条数/.test(x.textContent) && /归因损失/.test(x.textContent));
    if (!t) return null;
    const heads = [...t.querySelectorAll('thead th')].map(h => h.textContent.replace(/\s+/g, ' ').trim());
    const idx = heads.findIndex(h => /对满足率影响/.test(h));
    const first = t.querySelector('tbody tr');
    const val = first && idx >= 0 ? [...first.querySelectorAll('td')][idx].textContent.trim() : null;
    return { head: idx >= 0 ? heads[idx] : null, val, n11: (dataStore.orderDetail || []).filter(d => String(d.dateStr || '').slice(0, 7) === '2026-11').length };
  });
  const early = await read();
  console.log('选11月后 0.3s:', JSON.stringify(early), '(可能⏳或已算好)');
  // 等按需补月完成（最多 8 秒）
  await page.waitForFunction(() => {
    const t = [...document.querySelectorAll('table')].find(x => /扣减条数/.test(x.textContent) && /归因损失/.test(x.textContent));
    const th = t ? [...t.querySelectorAll('thead th')].find(h => /对满足率影响/.test(h.textContent)) : null;
    const first = t ? t.querySelector('tbody tr') : null;
    const val = first && th ? [...first.querySelectorAll('td')][[...t.querySelectorAll('thead th')].indexOf(th)].textContent.trim() : '';
    return /%/.test(val);
  }, null, { timeout: 8000 }).catch(() => {});
  const elapsed = Date.now() - t0;
  const final = await read();
  console.log('补月完成后 (' + elapsed + 'ms):', JSON.stringify(final));
  console.log('运行时错误:', errs.length, errs.slice(0, 3));
  const pass = bv === 587 && final && /2026-11/.test(final.head || '') && /%/.test(final.val || '') && final.n11 > 0 && errs.length === 0;
  console.log('判定:', pass ? '✅ PASS' : '❌ FAIL');
  await browser.close();
  await new Promise(r => server.close(r));
})().catch(e => { console.error(e); process.exit(1); });
