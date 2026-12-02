// v590 验证：减量分析剔除 4 个增量专属原因；归因表合计行逐列与明细行求和一致；11月/无月份场景正常。
const { chromium } = require('playwright-core');
const http = require('http');
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const PORT = 8929;
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.css': 'text/css' };
const server = http.createServer((q, s) => {
  let p = decodeURIComponent(q.url.split('?')[0]);
  if (p === '/') p = '/index.html';
  const fp = path.join(ROOT, p);
  if (!fs.existsSync(fp)) { s.writeHead(404); s.end('nf'); return; }
  s.writeHead(200, { 'Content-Type': MIME[path.extname(fp)] || 'application/octet-stream' });
  fs.createReadStream(fp).pipe(s);
});

const REMOVED = ['库存覆盖天数≤5天', '库存覆盖天数≤5天；', '凑起运量', '指定批号发货'];
const num = (v) => {
  const s = String(v == null ? '' : v).replace(/,/g, '').replace('%', '').replace(/—/g, '').trim();
  const n = Number(s);
  return Number.isFinite(n) ? n : 0;
};
// B象限(条/箱) 列显示形如「144 / 16,695」，取斜杠后的箱数
const numB = (v) => num(String(v == null ? '' : v).split('/').slice(-1)[0]);
const close = (a, b, eps) => Math.abs(a - b) <= (eps == null ? 0.06 : eps);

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
  await page.waitForTimeout(3000);

  const enter = async (month, view) => {
    await page.evaluate(([m, v]) => {
      if (typeof navigateTo === 'function') navigateTo('adjust-track');
      window._adjView = v;
      window._adjState.month = m;
      window._adjState.type = 'all';
      window._adjState.short = 'all';
      window._adjJumpDetail = false;
      if (typeof renderAdjustTrack === 'function') renderAdjustTrack();
    }, [month, view]);
    await page.waitForFunction(() => document.body.innerText.indexOf('按调整类型归因') >= 0, null, { timeout: 30000 }).catch(() => {});
    await page.waitForTimeout(1200);
  };
  const read = () => page.evaluate((removed) => {
    const t = [...document.querySelectorAll('table')].find(x =>
      /调整类型/.test(x.textContent) && /归因损失\(箱\)/.test(x.textContent) && /B象限\(条\/箱\)/.test(x.textContent));
    if (!t) return null;
    const heads = [...t.querySelectorAll('thead th')].map(h => h.textContent.replace(/\s+/g, ' ').trim());
    const rows = [...t.querySelectorAll('tbody tr')].map(tr => [...tr.querySelectorAll('td')].map(td => td.textContent.replace(/\s+/g, ' ').trim()));
    const sel = [...document.querySelectorAll('select')].find(x => [...x.options].some(o => o.value === '全部调整类型'));
    const raw = dataStore.adjustRecords || [];
    const down = (typeof _downAdjRecords === 'function') ? _downAdjRecords() : [];
    const rawRemoved = {};
    removed.forEach(x => { rawRemoved[x] = raw.filter(r => r && r.adjType === x).length; });
    const downRemoved = {};
    removed.forEach(x => { downRemoved[x] = down.filter(r => r && r.adjType === x).length; });
    // 与归因表逐列同源的未舍入合计（DOM 行值经 _adjFmtNum 四舍五入，逐行相加会有尾差）
    const rawTotals = { cuts: 0, cutBoxes: 0, done: 0, shortCnt: 0, shortBoxes: 0, lossBoxes: 0, bCnt: 0, bBoxes: 0 };
    const computed = (typeof buildAdjComputed === 'function') ? buildAdjComputed() : null;
    const diag = {
      stateMonth: window._adjState && window._adjState.month,
      cacheSig: window._adjCache && window._adjCache.sig,
      computedLen: computed ? computed.list.length : null,
      computedRemoved: computed ? removed.reduce((s, x) => s + computed.list.filter(r => r && r.adjType === x).length, 0) : null
    };
    if (computed) {
      _adjTypeList(computed.list).forEach(tp => {
        const g = computed.list.filter(r => (r.adjType || '未填写') === tp);
        const gCuts = g.filter(r => r.cut > 0);
        const gDone = gCuts.filter(r => r.status === '已完成');
        const gShort = gDone.filter(r => r.shortBoxes > 0);
        const bItems = gDone.filter(r => r.quadrant === 'B');
        rawTotals.cuts += gCuts.length;
        rawTotals.cutBoxes += gCuts.reduce((s, r) => s + r.cut, 0);
        rawTotals.done += gDone.length;
        rawTotals.shortCnt += gShort.length;
        rawTotals.shortBoxes += gShort.reduce((s, r) => s + r.shortBoxes, 0);
        rawTotals.lossBoxes += gDone.reduce((s, r) => s + r.lossBoxes, 0);
        rawTotals.bCnt += bItems.length;
        rawTotals.bBoxes += bItems.reduce((s, r) => s + r.cut, 0);
      });
    }
    return {
      bv: (typeof BUILD_VERSION !== 'undefined') ? BUILD_VERSION : null,
      heads, rows,
      typeOptions: sel ? [...sel.options].map(o => o.value) : [],
      rawLen: raw.length,
      downLen: down.length,
      rawRemoved,
      downRemoved,
      rawTotals,
      diag,
      loading: /⏳计算中/.test(t.textContent)
    };
  }, REMOVED);

  await enter('all', 'down');
  const a = await read();
  console.log('BUILD_VERSION:', a && a.bv);
  console.log('A raw/down:', a && a.rawLen, '/', a && a.downLen);
  console.log('A diag:', JSON.stringify(a && a.diag));
  console.log('A rawRemoved:', JSON.stringify(a && a.rawRemoved));
  console.log('A downRemoved:', JSON.stringify(a && a.downRemoved));
  console.log('A heads:', JSON.stringify(a && a.heads));
  console.log('A rows:', JSON.stringify(a && a.rows));

  await enter('2026-11', 'down');
  await page.waitForFunction(() => {
    const t = [...document.querySelectorAll('table')].find(x => /调整类型/.test(x.textContent) && /归因损失\(箱\)/.test(x.textContent));
    return !!t && !/⏳计算中/.test(t.textContent);
  }, null, { timeout: 30000 }).catch(() => {});
  const n = await read();
  console.log('N heads:', JSON.stringify(n && n.heads));
  console.log('N rows:', JSON.stringify(n && n.rows));

  await page.evaluate(() => { if (typeof filters !== 'undefined') filters.dataMonth = 'all'; });
  await enter('all', 'down');
  const b = await read();
  console.log('B heads:', JSON.stringify(b && b.heads));

  let pass = true;
  const check = (ok, msg) => { if (!ok) { console.log('FAIL ' + msg); pass = false; } };
  check(a && a.bv === 590, 'BUILD_VERSION=590');
  check(a && a.downLen === a.rawLen - 75, '减量记录剔除75条');
  check(a && Object.values(a.downRemoved).every(v => v === 0), '剔除原因不在减量记录');
  check(a && !a.rows.some(r => REMOVED.some(x => r[0] === x)), 'A 归因表无4个增量原因');
  check(a && !a.typeOptions.some(x => REMOVED.includes(x)), 'A 类型下拉无4个增量原因');
  check(a && a.rows.some(r => r[0] === '合计'), 'A 合计行存在');
  check(n && !n.rows.some(r => REMOVED.some(x => r[0] === x)), 'N 归因表无4个增量原因');
  check(n && n.rows.some(r => r[0] === '合计'), 'N 合计行存在');
  check(n && n.heads.some(h => /对满足率影响/.test(h)), 'N 11月影响列存在');
  check(b && !b.heads.some(h => /对满足率影响/.test(h)), 'B 无月份时影响列消失');

  // 合计行逐列对账：用 DOM 明细行求和，不依赖后台缓存
  [['A', a], ['N', n]].forEach(([label, snap]) => {
    if (!snap) return;
    const total = snap.rows.find(r => r[0] === '合计');
    const body = snap.rows.filter(r => r[0] !== '合计');
    const idx = {};
    [['cuts', /^扣减条数$/], ['cutBoxes', /^扣减量\(箱\)$/], ['done', /^已走完$/], ['shortCnt', /^缺货条数$/], ['shortBoxes', /^缺货量\(箱\)$/], ['lossBoxes', /^归因损失\(箱\)$/], ['impact', /对满足率影响/], ['bBoxes', /^B象限\(条\/箱\)$/]].forEach(([k, re]) => {
      idx[k] = snap.heads.findIndex(h => re.test(h));
    });
    const fields = ['cuts', 'cutBoxes', 'done', 'shortCnt', 'shortBoxes', 'lossBoxes', 'bBoxes'];
    fields.forEach(k => {
      if (idx[k] < 0) { check(false, label + ' 缺列 ' + k); return; }
      const got = k === 'bBoxes' ? numB(total[idx[k]]) : num(total[idx[k]]);
      const sum = body.reduce((s, r) => s + (k === 'bBoxes' ? numB(r[idx[k]]) : num(r[idx[k]])), 0);
      // DOM 各行经 _adjFmtNum 四舍五入，合计按未舍入原值求和；箱数类按行数给 0.5/行 的显示尾差容差。
      const eps = (k === 'cutBoxes' || k === 'shortBoxes' || k === 'lossBoxes' || k === 'bBoxes') ? 0.6 * body.length + 0.11 : 0.11;
      check(close(got, sum, eps), `${label} 合计 ${k}: got=${got} detail sum=${sum}`);
      console.log(`${label} total ${k}: ${got} / detail sum ${sum}`);
    });
    if (idx.impact >= 0) {
      const sum = body.reduce((s, r) => s + num(r[idx.impact]), 0);
      const got = num(total[idx.impact]);
      check(close(got, sum, 0.02), `${label} 合计 impact: got=${got} detail sum=${sum}`);
      console.log(`${label} total impact: ${got}% / detail sum ${sum}%`);
    }
  });

  check(errs.length === 0, '运行时错误 ' + JSON.stringify(errs.slice(0, 3)));
  console.log(pass ? '✅ PASS' : '❌ FAIL');
  await browser.close();
  server.close();
  process.exit(pass ? 0 : 1);
})();
