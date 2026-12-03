// v593 验证：山姆跨月进行中周实绩禁止按单日外推。
// 修复前：惠州 7134×7=49938 / 天津 9222×7=64554 / 武汉 2610×7=18270
// 修复后：应为源表真实观测 7134 / 9222 / 2610（12/1~6 段未导出，按 0 计）
const { chromium } = require('playwright-core');
const http = require('http');
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const PORT = 8934;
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

  const snap = await page.evaluate(() => {
    const text = document.body.innerText;
    // 卡片文案：本周已发生 7,134 ＝ 7,134，上限本周 DP 15,084 → 实扣 7,134 箱
    const occ = [...text.matchAll(/本周已发生\s*([\d,]+)/g)].map(m => Number(m[1].replace(/,/g, '')));
    const dp = [...text.matchAll(/上限本周\s*DP\s*([\d,]+)/g)].map(m => Number(m[1].replace(/,/g, '')));
    const over = [...text.matchAll(/超出本周\s*DP\s*的\s*([\d,]+)\s*箱作废/g)].map(m => Number(m[1].replace(/,/g, '')));
    const st = window._samsState;
    const lastWeek = st.data.mweeks.filter(w => w.running).map(w => w.short);
    return {
      bv: (typeof BUILD_VERSION !== 'undefined') ? BUILD_VERSION : null,
      occ, dp, over,
      lastWeek,
      hasOldBad: /49,938|64,554|18,270/.test(text),
      sample: text.slice(text.indexOf('本周已发生') - 120, text.indexOf('本周已发生') + 220)
    };
  });

  console.log('BUILD_VERSION =', snap.bv);
  console.log('进行中的周 =', snap.lastWeek);
  console.log('本周已发生 =', snap.occ);
  console.log('上限本周DP =', snap.dp);
  console.log('超出作废 =', snap.over);
  console.log('旧外推值仍在?', snap.hasOldBad);
  console.log('样例:', snap.sample.replace(/\n/g, ' | '));
  console.log('运行时错误 =', errs.length, errs.slice(0, 3));

  const expect = [7134, 9222, 2610];
  const ok = snap.bv === 593
    && expect.every(v => snap.occ.includes(v))
    && !snap.occ.some(v => [49938, 64554, 18270].includes(v))
    && snap.occ.length >= 3
    && errs.length === 0;
  console.log(ok ? '\n✅ PASS: 本周已发生为真实观测值，未再按单日外推 7 倍' : '\n❌ FAIL');
  await browser.close();
  server.close();
  process.exit(ok ? 0 : 1);
})().catch(e => { console.error(e); process.exit(1); });
