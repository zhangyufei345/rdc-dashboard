// 只读诊断：增量分析(加量避缺)按调整原因分组的避缺效率 + 对满足率影响预览
// 不写任何数据，纯读 window._upAdjCache
const { chromium } = require('playwright-core');
const http = require('http');
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const PORT = 8923;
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
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 120000 });
  await page.fill('#login-user', 'admin').catch(() => {});
  await page.fill('#login-pass', 'admin123').catch(() => {});
  await page.click('#login-page button').catch(() => {});
  await page.waitForFunction(() => typeof dataStore !== 'undefined' && dataStore && dataStore.loaded === true, null, { timeout: 180000 });
  // 进增量分析 TAB，设 11 月
  await page.evaluate(() => {
    if (typeof navigateTo === 'function') navigateTo('adjust-track');
    window._adjView = 'up';
    window._adjState.month = '2026-11';
    if (typeof renderAdjustTrack === 'function') renderAdjustTrack();
  });
  await page.waitForFunction(() => !!(window._upAdjCache && window._upAdjCache.list && window._upAdjCache.list.length), null, { timeout: 30000 }).catch(() => {});
  await page.waitForFunction(() => document.body.innerText.indexOf('避缺效率') >= 0, null, { timeout: 30000 }).catch(() => {});
  // 轮询等 _upAdjCache 与 DOM 显示的避缺总箱一致（_revLoad 回调会重建缓存）
  await page.waitForFunction(() => {
    const c = window._upAdjCache;
    if (!c || !c.list) return false;
    const sum = c.list.reduce((s,x)=>s+(Number(x.longAvoidBox)||0),0);
    return Math.abs(sum - 2317.7) < 1 || document.body.innerText.indexOf('2,317.7') >= 0;
  }, null, { timeout: 30000 }).catch(() => {});
  await page.waitForTimeout(500);

  const out = await page.evaluate(() => {
    // 缓存可能被 _revLoad 回调重建，取"DOM 显示的避缺总箱"对应的最新缓存
    const c = window._upAdjCache;
    if (!c || !c.list) return { err: 'no cache' };
    const month = '2026-11';
    const list = c.list; // 已按补货日筛月份 + RDC 筛选（all）
    const _sumCheck = +list.reduce((s,x)=>s+(Number(x.longAvoidBox)||0),0).toFixed(1);
    // 分母：当月订单支数（含双休，与减量对满足率影响同源）
    let denom = 0;
    (dataStore.orderDetail || []).forEach(d => { if (d.dateStr && d.dateStr.slice(0, 7) === month) denom += (d.orderQty || 0); });
    // 分组：按调整原因 adjType
    const groups = {};
    list.forEach(x => {
      const tp = String(x.adjType || '').trim() || '未填写';
      if (!groups[tp]) groups[tp] = { cnt: 0, incAll: 0, incEntered: 0, enteredCnt: 0, avoidBox: 0, avoidPcs: 0, cq: 0 };
      const g = groups[tp];
      g.cnt++;
      const inc = Number(x.incBox) || 0;
      g.incAll += inc;
      const entered = x.status !== '未到货';
      if (entered && tp !== '凑起运量') { g.incEntered += inc; g.enteredCnt++; }
      if (tp === '凑起运量') g.cq += inc;
      const av = Number(x.longAvoidBox) || 0;
      if (av > 0) { g.avoidBox += av; g.avoidPcs += av * (Number(x.spec) || 1); }
    });
    const rows = Object.keys(groups).map(tp => {
      const g = groups[tp];
      return {
        reason: tp, cnt: g.cnt, enteredCnt: g.enteredCnt,
        incEnteredBox: +g.incEntered.toFixed(1), avoidBox: +g.avoidBox.toFixed(1),
        eff: g.incEntered > 0 ? +(g.avoidBox / g.incEntered * 100).toFixed(1) : null,
        impactPct: denom > 0 ? +(g.avoidPcs / denom * 100).toFixed(4) : null,
        cqBox: +g.cq.toFixed(1)
      };
    }).sort((a, b) => b.avoidBox - a.avoidBox || b.incEnteredBox - a.incEnteredBox);
    const totalEntered = rows.reduce((s, r) => s + r.incEnteredBox, 0);
    const totalAvoid = rows.reduce((s, r) => s + r.avoidBox, 0);
    const totalPcs = rows.reduce((s, r) => s + (r.impactPct || 0) * denom / 100, 0);
    return { month, listCnt: list.length, sumListLA: _sumCheck, denom: Math.round(denom), rows,
      total: { incEnteredBox: +totalEntered.toFixed(1), avoidBox: +totalAvoid.toFixed(1),
        eff: totalEntered > 0 ? +(totalAvoid / totalEntered * 100).toFixed(1) : null,
        impactPct: denom > 0 ? +(totalPcs / denom * 100).toFixed(4) : null } };
  });
  console.log(JSON.stringify(out, null, 2));
  console.log('ERRORS:', errs.length, errs.slice(0, 3));
  await browser.close();
  server.close();
})();
