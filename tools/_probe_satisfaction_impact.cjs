// 只读复算：各调整类型归因损失折支 / 当月订单支数 = 对当月日订单满足率的影响百分点
const { chromium } = require('playwright-core');
const http = require('http');
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const PORT = 8901;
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
  await page.goto(`http://127.0.0.1:${PORT}/rdc-dashboard.html`, { waitUntil: 'domcontentloaded', timeout: 120000 });
  await page.fill('#login-user', 'admin').catch(() => {});
  await page.fill('#login-pass', 'admin123').catch(() => {});
  await page.click('#login-page button').catch(() => {});
  await page.waitForFunction(() => typeof dataStore !== 'undefined' && dataStore && dataStore.loaded === true, { timeout: 180000 });
  await page.evaluate(() => { if (typeof navigateTo === 'function') navigateTo('adjust-track'); });
  await page.waitForTimeout(2500);

  const out = await page.evaluate(() => {
    const res = { fields: null, months: [] };
    const od = dataStore.orderDetail || [];
    if (od.length) res.fields = Object.keys(od[0]);
    const adjMonths = [...new Set((dataStore.adjustRecords || []).map(r => String(r.date || '').slice(0, 7)))].filter(m => /^\d{4}-\d{2}$/.test(m)).sort();
    for (const m of adjMonths) {
      window._adjState.month = m;
      window._adjCache = null;
      const c = buildAdjComputed();
      if (!c) continue;
      const agg = {};
      c.list.forEach(r => {
        const t = r.adjType || '未填写';
        if (!agg[t]) agg[t] = { lossBoxes: 0, lossPcs: 0, n: 0, cut: 0 };
        if (r.cut > 0 && r.status === '已完成') {
          agg[t].lossBoxes += r.lossBoxes;
          agg[t].lossPcs += r.lossBoxes * (r.spec > 0 ? r.spec : 1);
          agg[t].n += 1;
        }
      });
      const ord = od.filter(d => d.dateStr && d.dateStr.slice(0, 7) === m);
      const ordQty = ord.reduce((s, d) => s + (d.orderQty || 0), 0);
      let ordQtyWd = 0;
      try { ordQtyWd = ord.filter(d => typeof isWorkday === 'function' ? isWorkday(d.dateStr) : true).reduce((s, d) => s + (d.orderQty || 0), 0); } catch (e) { ordQtyWd = -1; }
      const rows = Object.keys(agg).map(t => ({
        type: t, n: agg[t].n, lossBoxes: Math.round(agg[t].lossBoxes), lossPcs: Math.round(agg[t].lossPcs),
        impactAll: ordQty > 0 ? +(agg[t].lossPcs / ordQty * 100).toFixed(3) : null,
        impactWd: ordQtyWd > 0 ? +(agg[t].lossPcs / ordQtyWd * 100).toFixed(3) : null
      })).sort((a, b) => b.lossPcs - a.lossPcs);
      res.months.push({ month: m, ordQty, ordQtyWd, ordRows: ord.length, totalLossPcs: rows.reduce((s, r) => s + r.lossPcs, 0), rows });
    }
    window._adjState.month = 'all'; window._adjCache = null;
    return res;
  });
  console.log('orderDetail 字段:', JSON.stringify(out.fields));
  out.months.forEach(o => {
    console.log('\n==== ' + o.month + ' ==== 当月订单支数(全)=' + o.ordQty + ' (工作日)=' + o.ordQtyWd + ' 订单行=' + o.ordRows + ' 归因损失合计=' + o.totalLossPcs + '支');
    o.rows.forEach(r => console.log('  ' + r.type.padEnd(12) + ' n=' + String(r.n).padStart(3) + ' 损失=' + String(r.lossBoxes).padStart(6) + '箱/' + String(r.lossPcs).padStart(7) + '支  影响(全)=' + r.impactAll + '%  影响(工作日)=' + r.impactWd + '%'));
  });
  await browser.close(); await new Promise(r => server.close(r));
})().catch(e => { console.error(e); process.exit(1); });
