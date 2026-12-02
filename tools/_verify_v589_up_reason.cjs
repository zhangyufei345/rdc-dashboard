// v589 验证：增量分析「按调整原因归因表」出现且数值与复算一致；不选月则不显示影响列
const { chromium } = require('playwright-core');
const http = require('http'); const fs = require('fs'); const path = require('path');
const ROOT = path.resolve(__dirname, '..'); const PORT = 8927;
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.css': 'text/css' };
const server = http.createServer((q, s) => {
  let p = decodeURIComponent(q.url.split('?')[0]); if (p === '/') p = '/index.html';
  const fp = path.join(ROOT, p);
  if (!fs.existsSync(fp)) { s.writeHead(404); s.end('nf'); return; }
  s.writeHead(200, { 'Content-Type': MIME[path.extname(fp)] || 'application/octet-stream' });
  fs.createReadStream(fp).pipe(s);
});
(async () => {
  await new Promise(r => server.listen(PORT, r));
  const exe = 'C:/Users/zhangyufei1/AppData/Local/ms-playwright/chromium-1234/chrome-win64/chrome.exe';
  const browser = await chromium.launch({ headless: true, executablePath: fs.existsSync(exe) ? exe : undefined, args: ['--no-sandbox'] });
  const ctx = await browser.newContext(); const page = await ctx.newPage();
  const errs = []; page.on('pageerror', e => errs.push(String(e.message)));
  const url = `http://127.0.0.1:${PORT}/rdc-dashboard.html`;
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 120000 });
  await page.fill('#login-user', 'admin').catch(() => {});
  await page.fill('#login-pass', 'admin123').catch(() => {});
  await page.click('#login-page button').catch(() => {});
  await page.waitForFunction(() => typeof dataStore !== 'undefined' && dataStore && dataStore.loaded === true, null, { timeout: 180000 });
  await page.waitForTimeout(4000);
  const enter = async (month) => {
    await page.evaluate((m) => {
      if (typeof navigateTo === 'function') navigateTo('adjust-track');
      window._adjView = 'up'; window._adjState.month = m;
      if (typeof renderAdjustTrack === 'function') renderAdjustTrack();
    }, month);
    await page.waitForFunction(() => document.body.innerText.indexOf('按调整原因归因') >= 0, null, { timeout: 30000 }).catch(() => {});
    if (month === '2026-11') await page.waitForFunction(() => document.body.innerText.indexOf('2,317.7') >= 0, null, { timeout: 30000 }).catch(() => {});
    await page.waitForTimeout(1200);
  };
  const read = () => page.evaluate(() => {
    const t = [...document.querySelectorAll('table')].find(x => /调整原因/.test(x.textContent) && /避缺效率/.test(x.textContent) && /对满足率影响|按调整原因/.test(x.textContent));
    if (!t) return null;
    const heads = [...t.querySelectorAll('thead th')].map(h => h.textContent.replace(/\s+/g, ' ').trim());
    const rows = [...t.querySelectorAll('tbody tr')].map(tr => [...tr.querySelectorAll('td')].map(td => td.textContent.replace(/\s+/g, ' ').trim()));
    return { heads, rows };
  });

  // 场景 A：选 11 月 → 影响列出现
  await enter('2026-11');
  const a = await read();
  const bv = await page.evaluate(() => (typeof BUILD_VERSION !== 'undefined') ? BUILD_VERSION : null);
  console.log('BUILD_VERSION:', bv);
  console.log('A heads:', JSON.stringify(a && a.heads));
  console.log('A rows:', JSON.stringify(a && a.rows));

  // 场景 B：本页全部月份 + 全局也 all → 影响列消失
  await page.evaluate(() => { if (typeof filters !== 'undefined') filters.dataMonth = 'all'; });
  await enter('all');
  const b = await read();
  console.log('B heads:', JSON.stringify(b && b.heads));

  // 断言
  let pass = true;
  if (bv !== 589) { console.log('FAIL build'); pass = false; }
  if (!a || !a.heads.some(h => /对满足率影响/.test(h))) { console.log('FAIL A 影响列缺失'); pass = false; }
  if (a) {
    const total = a.rows.find(r => r[0] === '合计');
    if (!total || !/2317\.7/.test(total.join(' '))) { console.log('FAIL A 合计避缺2317.7'); pass = false; }
    if (!total || !/28\.2%/.test(total.join(' '))) { console.log('FAIL A 合计效率28.2'); pass = false; }
    if (!total || !/1\.933%/.test(total.join(' '))) { console.log('FAIL A 合计影响1.933'); pass = false; }
    const other = a.rows.find(r => /^其他$/.test(r[0]));
    if (!other || !/2051\.7/.test(other.join(' '))) { console.log('FAIL A 其他2051.7'); pass = false; }
    if (!other || !/32\.1%/.test(other.join(' '))) { console.log('FAIL A 其他效率32.1%'); pass = false; }
    if (!other || !/1\.614%/.test(other.join(' '))) { console.log('FAIL A 其他影响1.614'); pass = false; }
  }
  if (b && b.heads.some(h => /对满足率影响/.test(h))) { console.log('FAIL B 不应有影响列'); pass = false; }
  if (errs.length) { console.log('FAIL 运行时错误', errs.slice(0, 3)); pass = false; }
  console.log(pass ? '✅ PASS' : '❌ FAIL');
  await browser.close(); server.close();
})();
