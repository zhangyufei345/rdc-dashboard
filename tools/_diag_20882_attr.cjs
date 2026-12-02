// 诊断：20882 六神 华南 11 月为何归因「需重点排查」而非「计划口径变动」
// 只读真机运行态，不改任何数据。
const { chromium } = require('playwright-core');
const http = require('http');
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const PORT = 8921;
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
  await page.waitForTimeout(6000);

  // 进缺货四象限页，切到 11 月
  await page.evaluate(() => { if (typeof navigateTo === 'function') navigateTo('shortage'); });
  await page.waitForTimeout(1200);
  await page.evaluate(() => { window.ensureDemandMerged && window.ensureDemandMerged(); window.ensureDpHistory && window.ensureDpHistory(); });
  await page.waitForTimeout(2500);

  const out = await page.evaluate(() => {
    const r = {};
    r.BUILD_VERSION = (typeof BUILD_VERSION !== 'undefined') ? BUILD_VERSION : null;
    // 1) demand 合并后的 20882 华南 11 月
    const inv = (typeof dataStore !== 'undefined' && dataStore.inventory) || {};
    r.plan_11 = inv.planBySkuRdc && inv.planBySkuRdc['20882'] && inv.planBySkuRdc['20882']['华南RDC'] && inv.planBySkuRdc['20882']['华南RDC']['2026-11'];
    r.ship_11 = inv.actualShipBySkuRdc && inv.actualShipBySkuRdc['20882'] && inv.actualShipBySkuRdc['20882']['华南RDC'] && inv.actualShipBySkuRdc['20882']['华南RDC']['2026-11'];
    // 2) 销售进度聚合
    const sp = (typeof buildPlanSkuAgg === 'function') ? buildPlanSkuAgg('2026-11') : {};
    const k = '20882|华南RDC';
    r.sp = sp[k] ? { plan: sp[k].plan, shipped: sp[k].shipped, comp: sp[k].comp, dev: sp[k].dev, status: sp[k].status } : null;
    r.tp = window._planSkuAggTimeProg;
    // 2b) 促销装&新品判定（v582：促销装本应剥离为 P，不参与 A1~E）
    const pnf = (typeof getPromoNewFlag === 'function') ? getPromoNewFlag() : {};
    r.promoFlag_20882 = !!(pnf['20882'] || pnf['020882']);
    r.promoFlag_count = Object.keys(pnf).length;
    // 2c) data.json 分仓需求里 20882 的供应链品类
    const _dem = (typeof dataStore !== 'undefined' && dataStore.rawSheets && dataStore.rawSheets['分仓需求']) || null;
    if (_dem && _dem[0]) {
      const ci = _dem[0].indexOf('供应链品类'), si = _dem[0].indexOf('产品 Code');
      const cats = new Set();
      for (let i = 1; i < _dem.length; i++) if (String(_dem[i][si] || '').trim().replace(/^0+/, '') === '20882') cats.add(String(_dem[i][ci] || ''));
      r.cats_20882 = [...cats];
    } else r.cats_20882 = 'NO_RAWSHEETS';
    // 3) DP 切片
    r.dpHist = window._dpHist && window._dpHist.months && window._dpHist.months['2026-11'] && window._dpHist.months['2026-11'][k];
    // 4) D 判据逐条件（传当前 shipped 口径与销售进度 shipped 各一次）
    const shipForEv = (r.sp && r.sp.shipped) || r.ship_11 || 0;
    r.dpRev_sp = (typeof _dpRevEvidence === 'function') ? _dpRevEvidence('20882', '华南RDC', '2026-11', shipForEv) : 'NO_FN';
    // D 判据逐条件展开（按源码 _dpRevEvidence L11135-11175 同款复算）
    const rec = window._dpHist && window._dpHist.months && window._dpHist.months['2026-11'] && window._dpHist.months['2026-11']['20882|华南RDC'];
    if (rec && rec.revs && rec.revs.length >= 2) {
      const revs = rec.revs, fs = rec.fs || null;
      const planFinal = revs[revs.length - 1][1];
      let planLow = revs[0][1], planLowDate = revs[0][0];
      if (fs) for (let i2 = 0; i2 < revs.length; i2++) { if (revs[i2][0] <= fs) { planLow = revs[i2][1]; planLowDate = revs[i2][0]; } else break; }
      r.Dcond = {
        fs: fs, planLow: planLow, planLowDate: planLowDate, planFinal: planFinal,
        ship: shipForEv,
        cond1_upgraded: planFinal > planLow,
        compLow: +(shipForEv / planLow).toFixed(4),
        cond2_low达标: (shipForEv / planLow) >= 1,
        compEnd: +(shipForEv / planFinal).toFixed(4),
        cond3_end滞后: (shipForEv / planFinal) < 1
      };
    }
    // 5) 归因结果
    if (typeof buildHiAttribution === 'function') {
      const hi = [{ sku: '20882', rdc: '华南RDC', shortQty: 1, shortDayCnt: 3, severity: 0.6 }];
      const at = buildHiAttribution(hi, '2026-11');
      r.attr = at.results && at.results[0] ? { type: at.results[0].type, spComp: at.results[0].spComp, planRev: at.results[0].planRev } : null;
    }
    return r;
  });
  console.log(JSON.stringify(out, null, 2));
  console.log('ERRORS:', errs.length, errs.slice(0, 3));
  await browser.close();
  server.close();
})();
