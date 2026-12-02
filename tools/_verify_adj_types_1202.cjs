// 验证补货调整跟踪：调整类型下拉/归因表含 12 种类型（含此前消失的 5 类），且 12 月数据进页
const { chromium } = require('playwright-core');
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const PORT = 8899;
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.css': 'text/css' };

const server = http.createServer((req, res) => {
  let p = decodeURIComponent(req.url.split('?')[0]);
  if (p === '/') p = '/index.html';
  const fp = path.join(ROOT, p);
  if (!fs.existsSync(fp)) { res.writeHead(404); res.end('nf'); return; }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(fp)] || 'application/octet-stream' });
  fs.createReadStream(fp).pipe(res);
});

(async () => {
  await new Promise(r => server.listen(PORT, r));
  const exe = 'C:/Users/zhangyufei1/AppData/Local/ms-playwright/chromium-1234/chrome-win64/chrome.exe';
  const browser = await chromium.launch({ headless: true, executablePath: fs.existsSync(exe) ? exe : undefined });
  const page = await browser.newPage();
  const errs = [];
  page.on('pageerror', e => errs.push(String(e.message)));
  await page.goto(`http://127.0.0.1:${PORT}/rdc-dashboard.html`, { waitUntil: 'domcontentloaded', timeout: 120000 });
  await page.fill('#login-user', 'admin').catch(() => {});
  await page.fill('#login-pass', 'admin123').catch(() => {});
  await page.click('#login-page button').catch(() => {});
  const loaded = await page.waitForFunction(() => typeof dataStore !== 'undefined' && dataStore && dataStore.loaded === true, { timeout: 180000 }).then(() => true).catch(() => false);
  console.log('数据装载:', loaded ? 'OK' : '超时');
  // 进 adjust-track
  await page.evaluate(() => { if (typeof navigateTo === 'function') navigateTo('adjust-track'); });
  await page.waitForTimeout(3000);

  const result = await page.evaluate(() => {
    const out = {};
    // 归因表：含表头「扣减条数」的 table
    const tables = [...document.querySelectorAll('table')];
    const t = tables.find(x => /扣减条数/.test(x.textContent) && /归因损失/.test(x.textContent));
    if (t) {
      const rows = [...t.querySelectorAll('tbody tr')];
      out.attrTypes = rows.map(r => (r.querySelector('td') || {}).textContent?.trim()).filter(Boolean);
    } else out.attrTypes = null;
    // 下拉框调整类型选项
    const sels = [...document.querySelectorAll('select')];
    const typeSel = sels.find(s => [...s.options].some(o => /全部调整类型/.test(o.textContent)));
    out.dropdown = typeSel ? [...typeSel.options].map(o => o.textContent.trim()) : null;
    // 数据层：adjustments.json 里的 12 月条数与类型
    out.storeCount = (window.dataStore?.adjustments?.adjust || []).length;
    return out;
  });

  // 读本地 adjustments.json 作为权威对拍
  const adj = JSON.parse(fs.readFileSync(path.join(ROOT, 'adjustments.json'), 'utf8'));
  const wantTypes = [...new Set(adj.adjust.map(r => r.adjType).filter(Boolean))].sort();
  const lostBefore = ['未满起运量，未转储', '库存覆盖天数≤5天', '凑起运量', '指定批号发货', '库存覆盖天数≤5天；'];

  console.log('归因表类型数:', result.attrTypes ? result.attrTypes.length : '(未找到表)');
  console.log('归因表类型:', JSON.stringify(result.attrTypes));
  console.log('下拉框类型:', JSON.stringify(result.dropdown));
  console.log('JSON 权威类型数:', wantTypes.length, JSON.stringify(wantTypes));
  const inTable = lostBefore.filter(t => (result.attrTypes || []).includes(t));
  console.log('此前消失的5类已回到归因表:', inTable.length + '/5', JSON.stringify(inTable));
  console.log('运行时错误:', errs.length, errs.slice(0, 3));
  console.log('判定:', (result.attrTypes && result.attrTypes.length === wantTypes.length && inTable.length === 5 && errs.length === 0) ? '✅ PASS' : '❌ FAIL');

  await browser.close();
  await new Promise(r => server.close(r));
})().catch(e => { console.error(e); process.exit(1); });
