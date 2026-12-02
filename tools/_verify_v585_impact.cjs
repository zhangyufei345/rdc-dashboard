// v585 真机验证：补货调整跟踪「按调整类型归因」表「对满足率影响」列
const { chromium } = require('playwright-core');
const http = require('http');
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const PORT = 8904;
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

  const readTable = () => page.evaluate(() => {
    const tables = [...document.querySelectorAll('table')];
    const t = tables.find(x => /扣减条数/.test(x.textContent) && /归因损失/.test(x.textContent));
    if (!t) return null;
    const heads = [...t.querySelectorAll('thead th')].map(h => h.textContent.replace(/\s+/g, ' ').trim());
    const rows = [...t.querySelectorAll('tbody tr')].map(r => [...r.querySelectorAll('td')].map(td => td.textContent.replace(/\s+/g, ' ').trim()));
    return { heads, rows, idx: heads.findIndex(h => /对满足率影响/.test(h)) };
  });

  // 场景1：默认全局月份（最新月 2026-12）
  const s1 = await readTable();
  const bv = await page.evaluate(() => (typeof BUILD_VERSION !== 'undefined' ? BUILD_VERSION : null));
  console.log('BUILD_VERSION:', bv);
  console.log('[场景1 默认全局月] 表头:', JSON.stringify(s1 && s1.heads));
  console.log('[场景1] 影响列索引:', s1 && s1.idx, '| 样例行:', s1 && s1.idx >= 0 ? JSON.stringify(s1.rows[0]) : '(无)');

  // 设全局月份为有数据的月 2026-10（11月订单缺失，10月有数据）
  await page.evaluate(() => { if (typeof filters !== 'undefined') { filters.dataMonth = '2026-10'; window._monthUserLocked = true; } if (typeof renderAdjustTrack === 'function') renderAdjustTrack(); });
  await page.waitForTimeout(2000);
  const s2 = await readTable();
  console.log('\n[场景2 全局月=2026-10] 表头:', JSON.stringify(s2 && s2.heads));
  console.log('[场景2] 影响列索引:', s2 && s2.idx);
  if (s2 && s2.idx >= 0) s2.rows.slice(0, 8).forEach(r => console.log('   ' + r[0] + ' → 影响=' + r[s2.idx]));

  // 场景3：全局月份=all → 该列不显示
  await page.evaluate(() => { if (typeof filters !== 'undefined') filters.dataMonth = 'all'; if (typeof renderAdjustTrack === 'function') renderAdjustTrack(); });
  await page.waitForTimeout(2000);
  const s3 = await readTable();
  console.log('\n[场景3 全局月=all] 影响列索引:', s3 && s3.idx, '| 表头列数:', s3 && s3.heads.length, '| 表头:', JSON.stringify(s3 && s3.heads));

  console.log('\n运行时错误:', errs.length, errs.slice(0, 3));
  const pass = bv === 585 && s2 && s2.idx >= 0 && s3 && s3.idx === -1 && errs.length === 0;
  console.log('判定:', pass ? '✅ PASS' : '❌ FAIL');
  await browser.close();
  await new Promise(r => server.close(r));
})().catch(e => { console.error(e); process.exit(1); });
