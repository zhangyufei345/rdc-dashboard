// v586 验证：「对满足率影响」列月份跟随本页「全部月份」下拉优先
const { chromium } = require('playwright-core');
const http = require('http');
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const PORT = 8906;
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
  const page = await browser.newPage();
  const errs = [];
  page.on('pageerror', e => errs.push(String(e.message)));
  await page.goto(`http://127.0.0.1:${PORT}/rdc-dashboard.html`, { waitUntil: 'domcontentloaded', timeout: 120000 });
  await page.fill('#login-user', 'admin').catch(() => {});
  await page.fill('#login-pass', 'admin123').catch(() => {});
  await page.click('#login-page button').catch(() => {});
  await page.waitForFunction(() => typeof dataStore !== 'undefined' && dataStore && dataStore.loaded === true, { timeout: 180000 });
  await page.evaluate(() => { if (typeof navigateTo === 'function') navigateTo('adjust-track'); });
  await page.waitForTimeout(2500);

  const read = () => page.evaluate(() => {
    const t = [...document.querySelectorAll('table')].find(x => /扣减条数/.test(x.textContent) && /归因损失/.test(x.textContent));
    if (!t) return null;
    const heads = [...t.querySelectorAll('thead th')].map(h => h.textContent.replace(/\s+/g, ' ').trim());
    const idx = heads.findIndex(h => /对满足率影响/.test(h));
    return { head: idx >= 0 ? heads[idx] : null, idx, global: (typeof filters !== 'undefined' ? filters.dataMonth : '?'), local: window._adjState ? window._adjState.month : '?' };
  });
  const bv = await page.evaluate(() => (typeof BUILD_VERSION !== 'undefined' ? BUILD_VERSION : null));
  console.log('BUILD_VERSION:', bv);

  // 场景A：本页下拉选 2026-11（顶部全局仍是 12）→ 表头应显示 11 月
  await page.evaluate(() => { window._adjState.month = '2026-11'; if (typeof renderAdjustTrack === 'function') renderAdjustTrack(); });
  await page.waitForTimeout(1500);
  const a = await read();
  console.log('[A 本页=11 全局=12] 表头:', a && a.head, '| idx:', a && a.idx);
  console.log('  判定:', a && /2026-11/.test(a.head || '') ? '✅ PASS' : '❌ FAIL');

  // 场景B：本页回到「全部月份」，顶部全局仍是 12 → 表头应回退显示 12 月
  await page.evaluate(() => { window._adjState.month = 'all'; if (typeof renderAdjustTrack === 'function') renderAdjustTrack(); });
  await page.waitForTimeout(1500);
  const b = await read();
  console.log('[B 本页=all 全局=12] 表头:', b && b.head, '| idx:', b && b.idx);
  console.log('  判定:', b && /2026-12/.test(b.head || '') ? '✅ PASS' : '❌ FAIL');

  // 场景C：本页全部 + 全局全部 → 列消失
  await page.evaluate(() => { if (typeof filters !== 'undefined') { filters.dataMonth = 'all'; window._monthUserLocked = true; } if (typeof renderAdjustTrack === 'function') renderAdjustTrack(); });
  await page.waitForTimeout(1500);
  const c = await read();
  console.log('[C 本页=all 全局=all] idx:', c && c.idx, '（应为 -1）');
  console.log('  判定:', c && c.idx === -1 ? '✅ PASS' : '❌ FAIL');

  // 场景D：全局切 2026-10（走真实 onGlobalMonthChange），本页 all → 表头应显示 10 月
  await page.evaluate(() => { if (typeof onGlobalMonthChange === 'function') onGlobalMonthChange('2026-10'); });
  await page.waitForFunction(() => {
    const t = [...document.querySelectorAll('table')].find(x => /扣减条数/.test(x.textContent) && /归因损失/.test(x.textContent));
    const th = t ? [...t.querySelectorAll('thead th')].find(h => /对满足率影响/.test(h.textContent)) : null;
    return th && /2026-10/.test(th.textContent);
  }, null, { timeout: 10000 }).catch(() => {});
  await page.waitForTimeout(600);
  const d = await read();
  console.log('[D 全局下拉切10 本页=all] 表头:', d && d.head);
  console.log('  判定:', d && /2026-10/.test(d.head || '') ? '✅ PASS' : '❌ FAIL');

  console.log('\n运行时错误:', errs.length, errs.slice(0, 3));
  const pass = bv === 586 && a && /2026-11/.test(a.head || '') && b && /2026-12/.test(b.head || '') && c && c.idx === -1 && d && /2026-10/.test(d.head || '') && errs.length === 0;
  console.log('总判定:', pass ? '✅ PASS' : '❌ FAIL');
  await browser.close();
  await new Promise(r => server.close(r));
})().catch(e => { console.error(e); process.exit(1); });
